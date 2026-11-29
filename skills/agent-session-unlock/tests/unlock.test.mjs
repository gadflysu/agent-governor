import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  assessSafety,
  checkParentLiveness,
  isValidSessionId,
  detectSession,
  getProcessInfo,
  getAllActiveLocks,
  findAgyTranscript,
  findCodexRollout,
  cmdUnlock,
  cmdCleanOrphans,
  cmdInspect,
  main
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

function createLockedSessionAdapter({ agent = 'agy', lockCode = 1, lockOutput = 'p12345\nntest-session.lock', spawn } = {}) {
  const transcript = JSON.stringify({
    type: agent === 'agy' ? 'PLANNER_RESPONSE' : 'task_complete',
    status: 'DONE',
    created_at: '2026-10-09T09:00:00.000Z',
    timestamp: '2026-10-09T09:00:00.000Z'
  });
  return createMockAdapter({
    nowTime: Date.parse('2026-10-09T09:10:00.000Z'),
    fs: {
      existsSync: () => true,
      readdirSync: (dir) => dir.includes('sessions')
        ? ['rollout-test-session.jsonl']
        : ['test-session.lock', 'released-session.lock'],
      statSync: () => ({ size: Buffer.byteLength(transcript) }),
      openSync: () => 1,
      readSync: (_fd, buffer) => buffer.write(transcript),
      closeSync: () => {}
    },
    spawn: (cmd, args) => {
      const result = spawn?.(cmd, args);
      if (result !== undefined) return result;
      if (cmd === 'lsof') {
        return { ok: lockCode === 0, code: lockCode, stdout: lockOutput, stderr: lockCode > 1 ? 'lsof failed' : '' };
      }
      if (cmd === 'ps' && args[1].startsWith('pid=')) {
        return { ok: true, code: 0, stdout: `12345 1 12345 12345 ttys001 Ss Fri Oct 9 09:00:00 2026 ${agent}`, stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    }
  });
}

test('AGY and Codex session platform detection', () => {
  const mock = createMockAdapter({
    fs: {
      existsSync: (p) => {
        if (p === path.join('/presence', 'agy-123.lock')) return true;
        if (p === path.join('/locks', 'codex-456.lock')) return true;
        return false;
      }
    }
  });

  assert.equal(detectSession('agy-123', { agyPresenceDir: '/presence', codexLockDir: '/locks' }, mock), 'agy');
  assert.equal(detectSession('codex-456', { agyPresenceDir: '/presence', codexLockDir: '/locks' }, mock), 'codex');
});

test('list reports an active session when lsof also encounters a released lock', () => {
  const mock = createMockAdapter({
    fs: {
      existsSync: (p) => p.includes('presence'),
      readdirSync: () => ['active-session.lock', 'released-session.lock']
    },
    spawn: (cmd) => cmd === 'lsof'
      ? { ok: false, code: 1, stdout: 'p6207\ncagy\nf115\nnactive-session.lock', stderr: '' }
      : { ok: true, code: 0, stdout: '', stderr: '' }
  });

  main(['list', '--agent', 'agy', '--json'], mock);

  const sessions = JSON.parse(mock._state.logs[0]);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionId, 'active-session');
  assert.equal(sessions[0].pid, 6207);
});

for (const agent of ['agy', 'codex']) {
  for (const command of ['list', 'inspect', 'plan', 'unlock']) {
    test(`${command} retains ${agent} lock ownership from partial lsof results`, () => {
      const mock = createLockedSessionAdapter({ agent });
      const argv = command === 'list' ? [command] : [command, 'test-session'];
      main([...argv, '--agent', agent, '--json', '--dry-run'], mock);

      assert.equal(mock._state.exitCode, null);
      if (command === 'unlock') {
        assert.ok(mock._state.logs.some(line => line.includes('[DRY-RUN] Would send SIGTERM to verified PID 12345')));
        assert.deepEqual(mock._state.killed, []);
      } else {
        const report = JSON.parse(mock._state.logs[0]);
        if (command === 'list') {
          assert.deepEqual(report.map(({ sessionId, pid }) => ({ sessionId, pid })), [{ sessionId: 'test-session', pid: 12345 }]);
        } else if (command === 'inspect') {
          assert.equal(report.isLocked, true);
          assert.equal(report.holder.pid, 12345);
        } else {
          assert.equal(report.targetPid, 12345);
        }
      }
    });

    test(`${command} treats empty lsof code 1 output as unlocked for ${agent}`, () => {
      const mock = createLockedSessionAdapter({ agent, lockOutput: '' });
      const argv = command === 'list' ? [command] : [command, 'test-session'];
      main([...argv, '--agent', agent, '--json'], mock);

      assert.equal(mock._state.exitCode, null);
      if (command === 'unlock') {
        assert.ok(mock._state.logs.some(line => line.includes('already unlocked')));
      } else {
        const report = JSON.parse(mock._state.logs[0]);
        if (command === 'list') assert.deepEqual(report, []);
        else if (command === 'inspect') assert.equal(report.isLocked, false);
        else assert.equal(report.status, 'UNLOCKED');
      }
      assert.deepEqual(mock._state.killed, []);
    });

    test(`${command} fails closed on lsof errors for ${agent} even with force`, () => {
      const mock = createLockedSessionAdapter({ agent, lockCode: 2 });
      const argv = command === 'list' ? [command] : [command, 'test-session'];
      main([...argv, '--agent', agent, '--json', '--force'], mock);

      assert.equal(mock._state.exitCode, 1);
      assert.ok(mock._state.errors.some(line => line.includes('lsof failed')));
      assert.deepEqual(mock._state.killed, []);
    });
  }
}

test('Fail-Closed: ps observation failure returns UNKNOWN_STATE and denies kill on both platforms', () => {
  const procInfo = { exists: null, state: 'UNKNOWN', error: 'ps: Permission denied' };
  const logInfo = { state: 'KNOWN', isTerminal: true, idleSeconds: 500, lastStatus: 'DONE' };

  const agySafety = assessSafety(procInfo, logInfo, 'agy');
  assert.equal(agySafety.status, 'UNKNOWN_STATE');
  assert.equal(agySafety.safeToKill, false);
  assert.equal(agySafety.canForce, false);

  const codexSafety = assessSafety(procInfo, logInfo, 'codex');
  assert.equal(codexSafety.status, 'UNKNOWN_STATE');
  assert.equal(codexSafety.safeToKill, false);
  assert.equal(codexSafety.canForce, false);
});

test('Anti-PID-reuse: cmdUnlock aborts if start time drifts prior to signal', () => {
  let psCallCount = 0;
  const sampleRollout = JSON.stringify({ type: 'task_complete', timestamp: '2026-10-09T09:00:00.000Z' });
  const mock = createMockAdapter({
    fs: {
      existsSync: () => true,
      readdirSync: (dir) => {
        if (dir.includes('sessions')) return ['rollout-2026-10-09-test-session.jsonl'];
        return ['test-session.lock'];
      },
      statSync: () => ({ size: Buffer.byteLength(sampleRollout) }),
      openSync: () => 1,
      readSync: (fd, buf) => {
        buf.write(sampleRollout);
        return Buffer.byteLength(sampleRollout);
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
        const startTime = psCallCount === 1 ? 'Fri  9 Oct 09:00:00 2026' : 'Fri  9 Oct 09:50:00 2026';
        return {
          ok: true,
          code: 0,
          stdout: `12345 1 12345 12345 ttys001 Ss ${startTime} codex`,
          stderr: ''
        };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    }
  });

  cmdUnlock('test-session', { force: true, agent: 'codex' }, mock);

  assert.equal(mock._state.exitCode, 1);
  assert.equal(mock._state.killed.length, 0);
  assert.ok(mock._state.errors.some(e => e.includes('Process identity drift detected')));
});

test('clean-orphans cleans up both AGY and Codex dead-parent helpers', () => {
  const mock = createMockAdapter({
    spawn: (cmd) => {
      if (cmd === 'ps') {
        return {
          ok: true,
          code: 0,
          stdout: [
            '1001 9991 node /opt/homebrew/bin/okx-trade-mcp', // Unrelated or alive
            '2001 9992 codex-code-mode-host',               // Codex helper, dead parent
            '2002 9993 agy --dangerously-skip-permissions', // AGY helper, dead parent
            '2003 1 @playwright/mcp'                        // PPID 1 daemon (must skip)
          ].join('\n'),
          stderr: ''
        };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    },
    kill: (pid, sig) => {
      if (sig === 0) {
        if (pid === 9992 || pid === 9993) {
          const err = new Error('ESRCH');
          err.code = 'ESRCH';
          throw err;
        }
        return;
      }
      if (sig === 'SIGTERM') {
        mock._state.killed.push({ pid, sig });
      }
    }
  });

  cmdCleanOrphans({}, mock);

  assert.deepEqual(mock._state.killed, [
    { pid: 2001, sig: 'SIGTERM' },
    { pid: 2002, sig: 'SIGTERM' }
  ]);
});

test('Session ID injection validation', () => {
  assert.equal(isValidSessionId('01a11e45-13a9-78b2-912f-cd4c4dffbbf1'), true);
  assert.equal(isValidSessionId('f216c767-2786-4dff-bb38-796f2cf76fb4'), true);
  assert.equal(isValidSessionId('evil; rm -rf /'), false);

  const mock = createMockAdapter();
  cmdInspect('bad;id', {}, mock);
  assert.equal(mock._state.exitCode, 1);
  assert.ok(mock._state.errors.some(e => e.includes('Invalid session ID format')));
});

test('CLI prints help when invoked through a symlink', (t) => {
  const tempDir = fs.mkdtempSync(new URL('./entrypoint-', import.meta.url));
  const symlink = path.join(tempDir, 'unlock.mjs');
  t.after(() => {
    fs.unlinkSync(symlink);
    fs.rmdirSync(tempDir);
  });
  fs.symlinkSync(fileURLToPath(new URL('../scripts/unlock.mjs', import.meta.url)), symlink);

  const result = spawnSync(process.execPath, [symlink, '--help'], { encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /agent-session-unlock - Safe inspection, planning/);
});

test('CLI prints help through an installation-style skill directory symlink', (t) => {
  const tempDir = fs.mkdtempSync(new URL('./installation-', import.meta.url));
  const symlink = path.join(tempDir, 'agent-session-unlock');
  t.after(() => {
    fs.unlinkSync(symlink);
    fs.rmdirSync(tempDir);
  });
  fs.symlinkSync(fileURLToPath(new URL('../', import.meta.url)), symlink, 'dir');

  const result = spawnSync(process.execPath, [path.join(symlink, 'scripts', 'unlock.mjs'), '--help'], { encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /agent-session-unlock - Safe inspection, planning/);
});

test('CLI prints help through a relative direct entrypoint', () => {
  const skillDir = fileURLToPath(new URL('../', import.meta.url));
  const result = spawnSync(process.execPath, ['scripts/unlock.mjs', '--help'], { cwd: skillDir, encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /agent-session-unlock - Safe inspection, planning/);
});

test('importing the CLI does not dispatch commands', () => {
  const moduleUrl = new URL('../scripts/unlock.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(moduleUrl)})`], { encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});
