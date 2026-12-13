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

function createChildCleanupAdapter({ before = {}, after = {}, parentSurvives = false, parentProbeError, agent = 'agy' } = {}) {
  let parentSignalled = false;
  const originalChild = { startTime: 'Fri Oct 9 09:00:01 2026', ppid: 12345, command: 'node helper.mjs', ...before };
  const currentChild = { ...originalChild, ...after };
  const mock = createLockedSessionAdapter({
    agent,
    spawn: (cmd, args) => {
      if (cmd === 'lsof' && parentSignalled) {
        return { ok: false, code: 1, stdout: '', stderr: '' };
      }
      if (cmd === 'pgrep') {
        return { ok: true, code: 0, stdout: args[1] === '12345' ? '2001' : '', stderr: '' };
      }
      if (cmd === 'ps' && args.at(-1) === '2001') {
        const child = parentSignalled ? currentChild : originalChild;
        if (child.observation) return child.observation;
        let stdout = child.command;
        if (args[1] === 'stat=') stdout = child.stat || 'S';
        else if (args[1] === 'pid=,ppid=,lstart=,command=') stdout = `2001 ${child.ppid} ${child.startTime} ${child.command}`;
        else if (args[1].startsWith('pid=')) stdout = `2001 ${child.ppid} 12345 12345 ttys001 ${child.stat || 'S'} ${child.startTime} ${child.command}`;
        return { ok: true, code: 0, stdout, stderr: '' };
      }
      if (cmd === 'ps' && args[1] === 'stat=') {
        return { ok: true, code: 0, stdout: 'S', stderr: '' };
      }
    }
  });
  mock.kill = (pid, sig) => {
    if (sig === 0) {
      if (pid === 12345 && parentSignalled && parentProbeError) {
        throw Object.assign(new Error(parentProbeError), { code: parentProbeError });
      }
      if (pid === 12345 && parentSignalled && !parentSurvives) {
        throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
      }
      return;
    }
    mock._state.killed.push({ pid, sig });
    if (pid === 12345 && sig === 'SIGTERM') parentSignalled = true;
  };
  mock.sleep = (ms) => { mock._state.nowTime += ms; };
  return mock;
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

test('unlock skips a child PID reused during the parent shutdown grace period', () => {
  const mock = createChildCleanupAdapter({ after: { startTime: 'Fri Oct 9 09:10:01 2026' } });

  cmdUnlock('test-session', { agent: 'agy', force: true }, mock);

  assert.deepEqual(mock._state.killed, [{ pid: 12345, sig: 'SIGTERM' }]);
  assert.ok(mock._state.warns.some(line => line.includes('2001')));
  assert.equal(mock._state.exitCode, 0);
});

test('unlock skips a child whose executable changes before cleanup', () => {
  const mock = createChildCleanupAdapter({ after: { command: 'node unrelated-job.mjs' } });

  cmdUnlock('test-session', { agent: 'agy', force: true }, mock);

  assert.deepEqual(mock._state.killed, [{ pid: 12345, sig: 'SIGTERM' }]);
  assert.ok(mock._state.warns.some(line => line.includes('2001')));
});

test('unlock skips a PID that no longer belongs to the target at initial child inspection', () => {
  const mock = createChildCleanupAdapter({ before: { ppid: 9999 } });

  cmdUnlock('test-session', { agent: 'agy', force: true }, mock);

  assert.deepEqual(mock._state.killed, [{ pid: 12345, sig: 'SIGTERM' }]);
  assert.ok(mock._state.warns.some(line => line.includes('2001')));
});

test('unlock skips a child transferred to an unrelated parent before cleanup', () => {
  const mock = createChildCleanupAdapter({ after: { ppid: 9999 } });

  cmdUnlock('test-session', { agent: 'agy', force: true }, mock);

  assert.deepEqual(mock._state.killed, [{ pid: 12345, sig: 'SIGTERM' }]);
  assert.ok(mock._state.warns.some(line => line.includes('2001')));
});

test('unlock cleans an unchanged child adopted by init after its parent exits', () => {
  const mock = createChildCleanupAdapter({ after: { ppid: 1 } });

  cmdUnlock('test-session', { agent: 'agy' }, mock);

  assert.deepEqual(mock._state.killed, [{ pid: 12345, sig: 'SIGTERM' }, { pid: 2001, sig: 'SIGTERM' }]);
  assert.equal(mock._state.exitCode, 0);
});

test('unlock reports skipped cleanup when a child cannot be observed even with force', () => {
  const mock = createChildCleanupAdapter({ after: { observation: { ok: false, code: 2, stdout: '', stderr: 'ps: Permission denied' } } });

  cmdUnlock('test-session', { agent: 'agy', force: true }, mock);

  assert.deepEqual(mock._state.killed, [{ pid: 12345, sig: 'SIGTERM' }]);
  assert.ok(mock._state.warns.some(line => line.includes('2001')));
});

test('unlock requires proven parent exit before cleaning a child adopted by init', () => {
  const mock = createChildCleanupAdapter({ after: { ppid: 1 }, parentSurvives: true, parentProbeError: 'EPERM' });

  cmdUnlock('test-session', { agent: 'agy', force: true }, mock);

  assert.deepEqual(mock._state.killed, [{ pid: 12345, sig: 'SIGTERM' }]);
  assert.ok(mock._state.warns.some(line => line.includes('2001')));
});

for (const agent of ['agy', 'codex']) {
  for (const [description, scenario] of [
    ['initial observation fails', { before: { observation: { ok: false, code: 2, stdout: '', stderr: 'ps: Permission denied' } } }],
    ['initial observation is malformed', { before: { startTime: 'unparseable' } }],
    ['initial observation returns a different PID', { before: { observation: { ok: true, code: 0, stdout: '2002 12345 Fri Oct 9 09:00:01 2026 node helper.mjs', stderr: '' } } }],
    ['child disappears before cleanup', { after: { observation: { ok: false, code: 1, stdout: '', stderr: '' } } }],
    ['cleanup observation is malformed', { after: { startTime: 'unparseable' } }],
    ['child becomes a zombie', { after: { stat: 'Z' } }],
    ['child moves to init while original parent remains alive', { after: { ppid: 1 }, parentSurvives: true }]
  ]) {
    test(`${agent} unlock skips unsafe child cleanup when ${description}`, () => {
      const mock = createChildCleanupAdapter({ agent, ...scenario });

      cmdUnlock('test-session', { agent, timeout: '1' }, mock);

      assert.deepEqual(mock._state.killed, [{ pid: 12345, sig: 'SIGTERM' }]);
      assert.ok(mock._state.warns.some(line => line.includes('2001')));
    });
  }

  test(`${agent} unlock still cleans a verified child while its original parent remains alive`, () => {
    const mock = createChildCleanupAdapter({ agent, parentSurvives: true });

    cmdUnlock('test-session', { agent, timeout: '1' }, mock);

    assert.deepEqual(mock._state.killed, [{ pid: 12345, sig: 'SIGTERM' }, { pid: 2001, sig: 'SIGTERM' }]);
    assert.equal(mock._state.exitCode, 0);
  });

  test(`${agent} unlock dry-run leaves parent and child untouched`, () => {
    const mock = createChildCleanupAdapter({ agent });

    cmdUnlock('test-session', { agent, dryRun: true }, mock);

    assert.deepEqual(mock._state.killed, []);
    assert.ok(mock._state.logs.some(line => line.includes('[DRY-RUN]')));
  });
}

test('Anti-PID-reuse: cmdUnlock aborts if command drifts within the same startTime prior to SIGTERM', () => {
  let psCallCount = 0;
  const mock = createLockedSessionAdapter({
    agent: 'codex',
    spawn: (cmd, args) => {
      if (cmd === 'ps' && args[1].startsWith('pid=')) {
        psCallCount++;
        const command = psCallCount === 1 ? 'codex' : 'unrelated-process';
        return {
          ok: true,
          code: 0,
          stdout: `12345 1 12345 12345 ttys001 Ss Fri Oct 9 09:00:00 2026 ${command}`,
          stderr: ''
        };
      }
      return undefined;
    }
  });

  cmdUnlock('test-session', { force: true, agent: 'codex' }, mock);

  assert.equal(mock._state.exitCode, 1);
  assert.equal(mock._state.killed.length, 0);
  assert.ok(mock._state.errors.some(e => e.includes('Process identity drift detected')));
});

test('unlock refuses SIGKILL when the holder command changes during the grace period', () => {
  let parentSignalled = false;
  let commandDrifted = false;
  const mock = createLockedSessionAdapter({
    agent: 'codex',
    lockCode: 0,
    spawn: (cmd, args) => {
      if (cmd === 'ps' && args[1].startsWith('pid=')) {
        const command = commandDrifted ? 'unrelated-process' : 'codex';
        return {
          ok: true,
          code: 0,
          stdout: `12345 1 12345 12345 ttys001 Ss Fri Oct 9 09:00:00 2026 ${command}`,
          stderr: ''
        };
      }
      if (cmd === 'ps' && args[1] === 'stat=') {
        return { ok: true, code: 0, stdout: 'S', stderr: '' };
      }
      return undefined;
    }
  });
  mock.kill = (pid, sig) => {
    if (sig === 0) return;
    mock._state.killed.push({ pid, sig });
    if (sig === 'SIGTERM') parentSignalled = true;
  };
  mock.sleep = (ms) => {
    mock._state.nowTime += ms;
    if (parentSignalled) commandDrifted = true;
  };

  cmdUnlock('test-session', { force: true, timeout: 1, agent: 'codex' }, mock);

  assert.deepEqual(mock._state.killed, [{ pid: 12345, sig: 'SIGTERM' }]);
  assert.ok(mock._state.warns.some(line => line.includes('prior to SIGKILL')));
  assert.equal(mock._state.exitCode, 1);
});
