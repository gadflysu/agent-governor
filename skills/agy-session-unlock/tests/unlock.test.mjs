import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  assessSafety,
  checkParentLiveness,
  isValidSessionId,
  getProcessInfo,
  getActiveLocks,
  findTranscript,
  cmdUnlock,
  cmdCleanOrphans,
  cmdInspect
} from '../scripts/unlock.mjs';

function createMockAdapter(overrides = {}) {
  const state = {
    exitCode: null,
    killed: [],
    logs: [],
    errors: [],
    warns: [],
    nowTime: 1000000000000,
    spawns: [],
    ...overrides
  };

  return {
    spawn: overrides.spawn || ((cmd, args) => {
      state.spawns.push({ cmd, args });
      return { ok: true, code: 0, stdout: '', stderr: '', error: null };
    }),
    fs: overrides.fs || {
      existsSync: () => false,
      readdirSync: () => [],
      statSync: () => ({ size: 0 }),
      openSync: () => 1,
      readSync: () => 0,
      closeSync: () => {}
    },
    kill: overrides.kill || ((pid, sig) => {
      state.killed.push({ pid, sig });
    }),
    sleep: overrides.sleep || (() => {}),
    now: () => state.nowTime,
    exit: (code) => {
      state.exitCode = code;
    },
    log: (msg) => state.logs.push(msg),
    warn: (msg) => state.warns.push(msg),
    error: (msg) => state.errors.push(msg),
    _state: state
  };
}

test('Defect 1: ps observation failure returns UNKNOWN_STATE and denies kill', () => {
  const procInfo = { exists: null, state: 'UNKNOWN', error: 'ps: Permission denied' };
  const transcriptInfo = { state: 'KNOWN', isTerminal: true, idleSeconds: 500, lastStatus: 'DONE' };
  const safety = assessSafety(procInfo, transcriptInfo);

  assert.equal(safety.status, 'UNKNOWN_STATE');
  assert.equal(safety.safeToKill, false);
  assert.equal(safety.canForce, false);
  assert.match(safety.reason, /Process observation failed/);
});

test('Defect 2: cmdUnlock aborts if process identity drifts prior to signal (anti-PID-reuse)', () => {
  let psCallCount = 0;
  const sampleTranscript = JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-10-09T09:00:00.000Z' });
  const mock = createMockAdapter({
    fs: {
      existsSync: () => true,
      readdirSync: () => ['test-session.lock'],
      statSync: () => ({ size: Buffer.byteLength(sampleTranscript) }),
      openSync: () => 1,
      readSync: (fd, buf) => {
        buf.write(sampleTranscript);
        return Buffer.byteLength(sampleTranscript);
      },
      closeSync: () => {}
    },
    now: () => new Date('2026-10-09T09:10:00.000Z').getTime(),
    spawn: (cmd, args) => {
      if (cmd === 'lsof') {
        return { ok: true, code: 0, stdout: 'p12345\nntest-session.lock', stderr: '' };
      }
      if (cmd === 'ps') {
        psCallCount++;
        // First check: process started at Time A. Second check (prior to signal): process died & was replaced at Time B
        const startTime = psCallCount === 1 ? 'Fri  9 Oct 09:00:00 2026' : 'Fri  9 Oct 09:50:00 2026';
        return {
          ok: true,
          code: 0,
          stdout: `12345 1 12345 12345 ttys001 Ss ${startTime} agy`,
          stderr: ''
        };
      }
      if (cmd === 'tmux') return { ok: true, code: 0, stdout: '', stderr: '' };
      if (cmd === 'pgrep') return { ok: false, code: 1, stdout: '', stderr: '' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    }
  });

  cmdUnlock('test-session', { force: true }, mock);

  assert.equal(mock._state.exitCode, 1);
  assert.equal(mock._state.killed.length, 0, 'No signal should be sent when identity drift is detected');
  assert.ok(mock._state.errors.some(e => e.includes('Process identity drift detected')));
});

test('Defect 3: clean-orphans distinguishes ESRCH from EPERM and does not kill PPID 1 daemons', () => {
  // Test ESRCH (parent is truly dead)
  const esrchAdapter = createMockAdapter({
    kill: () => {
      const err = new Error('No such process');
      err.code = 'ESRCH';
      throw err;
    }
  });
  const resDead = checkParentLiveness(999, esrchAdapter);
  assert.equal(resDead.dead, true);
  assert.equal(resDead.state, 'DEAD');

  // Test EPERM (parent is alive but unprivileged/system)
  const epermAdapter = createMockAdapter({
    kill: () => {
      const err = new Error('Operation not permitted');
      err.code = 'EPERM';
      throw err;
    }
  });
  const resAlive = checkParentLiveness(999, epermAdapter);
  assert.equal(resAlive.dead, false);
  assert.equal(resAlive.state, 'UNKNOWN');

  // Test PPID 1
  const resInit = checkParentLiveness(1, esrchAdapter);
  assert.equal(resInit.dead, false);
  assert.equal(resInit.state, 'INIT_PARENT');

  // Test cmdCleanOrphans skips PPID 1
  const orphanMock = createMockAdapter({
    spawn: (cmd) => {
      if (cmd === 'ps') {
        return {
          ok: true,
          code: 0,
          stdout: '5001 1 agy --dangerously-skip-permissions\n5002 9999 agy models',
          stderr: ''
        };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    },
    kill: (pid, sig) => {
      if (sig === 0 && pid === 9999) {
        const err = new Error('No such process');
        err.code = 'ESRCH';
        throw err;
      }
      if (sig === 'SIGTERM') {
        orphanMock._state.killed.push({ pid, sig });
      }
    }
  });

  cmdCleanOrphans({}, orphanMock);
  // Only PID 5002 (parent 9999 dead via ESRCH) should be killed, PID 5001 (PPID 1) must be preserved
  assert.deepEqual(orphanMock._state.killed, [{ pid: 5002, sig: 'SIGTERM' }]);
});

test('Defect 4: Transcript parsing rejects false SAFE_IDLE when subsequent active events occur', () => {
  const sampleTranscript = [
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-10-09T09:00:00.000Z' }),
    JSON.stringify({ type: 'USER_INPUT', content: 'new question', created_at: '2026-10-09T09:50:00.000Z' })
  ].join('\n');

  const mock = createMockAdapter({
    fs: {
      existsSync: () => true,
      statSync: () => ({ size: Buffer.byteLength(sampleTranscript) }),
      openSync: () => 1,
      readSync: (fd, buf) => {
        buf.write(sampleTranscript);
        return Buffer.byteLength(sampleTranscript);
      },
      closeSync: () => {}
    },
    now: () => new Date('2026-10-09T09:55:00.000Z').getTime()
  });

  const transcript = findTranscript('session-123', '/mock/brain', mock);
  assert.equal(transcript.state, 'KNOWN');
  assert.equal(transcript.isTerminal, false);
  assert.equal(transcript.lastStatus, 'WAITING_FOR_AGENT');

  const proc = { exists: true, state: 'KNOWN', runner: 'CLI_STANDALONE' };
  const safety = assessSafety(proc, transcript);
  assert.equal(safety.status, 'IN_FLIGHT');
  assert.equal(safety.safeToKill, false);
});

test('Defect 5: --force strictly cannot bypass UNKNOWN_STATE observation failure', () => {
  const mock = createMockAdapter({
    fs: {
      existsSync: () => true,
      readdirSync: () => ['test-session.lock']
    },
    spawn: (cmd) => {
      if (cmd === 'lsof') {
        return { ok: true, code: 0, stdout: 'p12345\nntest-session.lock', stderr: '' };
      }
      if (cmd === 'ps') {
        // ps fails with permission error
        return { ok: false, code: 13, stdout: '', stderr: 'ps: Operation not permitted' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    }
  });

  cmdUnlock('test-session', { force: true }, mock);

  assert.equal(mock._state.exitCode, 1);
  assert.equal(mock._state.killed.length, 0);
  assert.ok(mock._state.errors.some(e => e.includes('Fail-Closed: Safety assessment returned [UNKNOWN_STATE]')));
});

test('Defect 6: lsof failure propagates error and does not falsely claim UNLOCKED', () => {
  const mock = createMockAdapter({
    fs: {
      existsSync: () => true,
      readdirSync: () => ['test-session.lock']
    },
    spawn: (cmd) => {
      if (cmd === 'lsof') {
        return { ok: false, code: 2, stdout: '', stderr: 'lsof: unexpected system error' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    }
  });

  const res = getActiveLocks('/presence', mock);
  assert.equal(res.state, 'UNKNOWN_ERROR');
  assert.match(res.error, /unexpected system error/);
});

test('Defect 7: Session ID is validated against injection attacks', () => {
  assert.equal(isValidSessionId('f216c767-2786-4dff-bb38-796f2cf76fb4'), true);
  assert.equal(isValidSessionId('session_123'), true);
  assert.equal(isValidSessionId('session; rm -rf /'), false);
  assert.equal(isValidSessionId('../../../etc/passwd'), false);

  const mock = createMockAdapter();
  cmdInspect('bad;id', {}, mock);
  assert.equal(mock._state.exitCode, 1);
  assert.ok(mock._state.errors.some(e => e.includes('Invalid session ID format')));
});

test('Defect 8: Bounded timeout validation and failure exit code', () => {
  const mockBadTimeout = createMockAdapter({
    fs: { existsSync: () => false }
  });
  cmdUnlock('valid-session', { timeout: '-5' }, mockBadTimeout);
  assert.equal(mockBadTimeout._state.exitCode, 1);
  assert.ok(mockBadTimeout._state.errors.some(e => e.includes('--timeout must be a positive integer')));

  const mockNaNTimeout = createMockAdapter({
    fs: { existsSync: () => false }
  });
  cmdUnlock('valid-session', { timeout: 'not-a-number' }, mockNaNTimeout);
  assert.equal(mockNaNTimeout._state.exitCode, 1);
});

test('Defect 9: lsof exit code 1 with stdout parses active locks and does not falsely claim UNLOCKED', () => {
  const mock = createMockAdapter({
    fs: {
      existsSync: () => true,
      readdirSync: () => ['test-session.lock', 'unlocked-session.lock']
    },
    spawn: (cmd) => {
      if (cmd === 'lsof') {
        // When multiple files are queried and only some are open, lsof returns exit code 1
        return { ok: false, code: 1, stdout: 'p9999\nctest\nf12\nntest-session.lock', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    }
  });

  const res = getActiveLocks('/presence', mock);
  assert.equal(res.state, 'KNOWN_VALUE');
  assert.equal(res.lockMap.size, 1);
  const holders = res.lockMap.get('/presence/test-session.lock');
  assert.ok(holders);
  assert.equal(holders[0].pid, 9999);
});

test('Defect 10: Direct invocation guard executes main when invoked via symlink', () => {
  const scriptReal = path.resolve('skills/agy-session-unlock/scripts/unlock.mjs');
  const tempSymlink = path.join(os.tmpdir(), `test-symlink-unlock-${Date.now()}.mjs`);
  try {
    fs.symlinkSync(scriptReal, tempSymlink);
    const res = spawnSync(process.execPath, [tempSymlink, '--help'], { encoding: 'utf8' });
    assert.equal(res.status, 0);
    assert.ok(res.stdout.includes('agy-session-unlock - Safe inspection, planning'));
  } finally {
    try { fs.unlinkSync(tempSymlink); } catch {}
  }
});

test('Defect 11: getProcessInfo parses single-digit and double-digit day lstart without failure', () => {
  const mockSingleDigit = createMockAdapter({
    spawn: (cmd) => {
      if (cmd === 'ps') {
        return { ok: true, code: 0, stdout: '1234 1 1234 1234 ttys001 Ss Fri  9 Oct 09:43:33 2026 agy', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    }
  });
  const info1 = getProcessInfo(1234, new Map(), mockSingleDigit);
  assert.equal(info1.exists, true);
  assert.equal(info1.pid, 1234);
  assert.equal(info1.startTime, 'Fri  9 Oct 09:43:33 2026');

  const mockDoubleDigit = createMockAdapter({
    spawn: (cmd) => {
      if (cmd === 'ps') {
        return { ok: true, code: 0, stdout: '1234 1 1234 1234 ttys001 Ss Fri 19 Oct 09:43:33 2026 agy', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    }
  });
  const info2 = getProcessInfo(1234, new Map(), mockDoubleDigit);
  assert.equal(info2.exists, true);
  assert.equal(info2.pid, 1234);
  assert.equal(info2.startTime, 'Fri 19 Oct 09:43:33 2026');
});

test('Defect 12: cmdInspect accurately reports LOCKED when lock holder is found', () => {
  const sampleTranscript = JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-10-09T09:00:00.000Z' });
  const mock = createMockAdapter({
    fs: {
      existsSync: () => true,
      readdirSync: () => ['test-session.lock'],
      statSync: () => ({ size: Buffer.byteLength(sampleTranscript) }),
      openSync: () => 1,
      readSync: (fd, buf) => {
        buf.write(sampleTranscript);
        return Buffer.byteLength(sampleTranscript);
      },
      closeSync: () => {}
    },
    now: () => new Date('2026-10-09T09:10:00.000Z').getTime(),
    spawn: (cmd) => {
      if (cmd === 'lsof') {
        const expectedLockPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'presence', 'test-session.lock');
        return { ok: false, code: 1, stdout: `p6207\ncagy\nf115\nn${expectedLockPath}`, stderr: '' };
      }
      if (cmd === 'ps') {
        return { ok: true, code: 0, stdout: '6207 1 6207 6207 ttys022 Ss Fri  9 Oct 09:43:33 2026 agy', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    }
  });

  cmdInspect('test-session', {}, mock);
  assert.ok(mock._state.logs.some(l => l.includes('Lock Status: LOCKED (Held by PID 6207)')));
  assert.ok(!mock._state.logs.some(l => l.includes('Lock Status: UNLOCKED')));
});

test('Defect 13: getActiveLocks returns KNOWN_EMPTY when lsof stdout is empty on code 1', () => {
  const mock = createMockAdapter({
    fs: {
      existsSync: () => true,
      readdirSync: () => ['test-session.lock']
    },
    spawn: (cmd) => {
      if (cmd === 'lsof') {
        return { ok: false, code: 1, stdout: '', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    }
  });

  const res = getActiveLocks('/presence', mock);
  assert.equal(res.state, 'KNOWN_EMPTY');
  assert.equal(res.lockMap.size, 0);
});
