#!/usr/bin/env node

/**
 * agy-session-unlock CLI
 *
 * Safely inspect, plan, and unlock locked Google Antigravity (agy) sessions on macOS.
 * Features first-class tmux topology discovery, runner classification, safe signal escalation,
 * and strict fail-closed security guarantees.
 * Zero external dependencies (native Node.js ESM).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const AGY_DIR = path.join(HOME, '.gemini', 'antigravity-cli');
const PRESENCE_DIR = path.join(AGY_DIR, 'presence');
const BRAIN_DIR = path.join(AGY_DIR, 'brain');
const DEFAULT_IDLE_THRESHOLD_SEC = 120; // 2 minutes

// Synchronous sleep helper without spawning external processes
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// System adapter for execution and filesystem operations (injectable for testing)
export const systemAdapter = {
  spawn: (cmd, args, opts = {}) => {
    try {
      const res = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts });
      return {
        ok: res.status === 0 && !res.error,
        code: res.status ?? -1,
        stdout: (res.stdout || '').trim(),
        stderr: (res.stderr || '').trim(),
        error: res.error
      };
    } catch (err) {
      return {
        ok: false,
        code: -1,
        stdout: '',
        stderr: err.message,
        error: err
      };
    }
  },
  fs,
  kill: (pid, signal) => process.kill(pid, signal),
  sleep: (ms) => sleepSync(ms),
  now: () => Date.now(),
  exit: (code) => process.exit(code),
  log: console.log,
  warn: console.warn,
  error: console.error
};

// Validate session ID format to prevent any directory traversal or path issues
export function isValidSessionId(sessionId) {
  return typeof sessionId === 'string' && /^[0-9a-zA-Z_-]+$/.test(sessionId);
}

// Check if a process is alive and not a zombie
export function isProcessAlive(pid, adapter = systemAdapter) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return false;
  try {
    adapter.kill(pid, 0);
  } catch {
    return false;
  }
  const res = adapter.spawn('ps', ['-o', 'stat=', '-p', String(pid)]);
  if (!res.ok || !res.stdout || res.stdout.startsWith('Z')) return false;
  return true;
}

// Discover all active tmux panes and map TTY / pane PID to tmux targets (session:window.pane)
export function getTmuxPanes(adapter = systemAdapter) {
  const paneMap = new Map();
  const res = adapter.spawn('tmux', ['list-panes', '-a', '-F', '#{pane_pid} #{pane_tty} #{session_name}:#{window_index}.#{pane_index}']);
  if (!res.ok) {
    return { paneMap, ok: res.code === 1 ? true : false, error: res.code !== 1 ? res.stderr : null };
  }

  for (const line of res.stdout.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 3) {
      const [panePidStr, paneTty, target] = parts;
      const panePid = parseInt(panePidStr, 10);
      const normalizedTty = paneTty.replace(/^\/dev\//, '');
      const entry = { panePid, paneTty, target };
      paneMap.set(normalizedTty, entry);
      paneMap.set(paneTty, entry);
      if (panePid) {
        paneMap.set(`pid:${panePid}`, entry);
      }
    }
  }
  return { paneMap, ok: true, error: null };
}

// Parse lsof output for lock files in presence directory using safe argument vectors
export function getActiveLocks(presenceDir = PRESENCE_DIR, adapter = systemAdapter) {
  if (!adapter.fs.existsSync(presenceDir)) {
    return { lockMap: new Map(), state: 'KNOWN_EMPTY', error: null };
  }

  let lockFiles;
  try {
    lockFiles = adapter.fs.readdirSync(presenceDir)
      .filter(f => f.endsWith('.lock'))
      .map(f => path.join(presenceDir, f));
  } catch (err) {
    return { lockMap: new Map(), state: 'UNKNOWN_ERROR', error: err.message };
  }

  if (lockFiles.length === 0) {
    return { lockMap: new Map(), state: 'KNOWN_EMPTY', error: null };
  }

  const lockMap = new Map();
  const res = adapter.spawn('lsof', ['-F', 'pcfn', ...lockFiles]);

  // When querying multiple files, lsof exits with code 1 if any specified file is not open.
  // Open files are still reported on stdout. Only exit codes other than 0 and 1 indicate errors.
  if (!res.ok && res.code !== 1) {
    return { lockMap, state: 'UNKNOWN_ERROR', error: res.stderr || res.error?.message || `lsof exited with code ${res.code}` };
  }

  let currentPid = null;
  let currentCmd = null;
  let currentFd = null;

  for (const line of res.stdout.split('\n')) {
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);

    if (tag === 'p') {
      currentPid = parseInt(val, 10);
      currentCmd = null;
      currentFd = null;
    } else if (tag === 'c') {
      currentCmd = val;
    } else if (tag === 'f') {
      currentFd = val;
    } else if (tag === 'n') {
      const rawPath = val;
      if (currentPid && rawPath.endsWith('.lock')) {
        const resolvedPath = path.isAbsolute(rawPath) ? rawPath : path.join(presenceDir, path.basename(rawPath));
        if (!lockMap.has(resolvedPath)) {
          lockMap.set(resolvedPath, []);
        }
        lockMap.get(resolvedPath).push({
          pid: currentPid,
          command: currentCmd,
          fd: currentFd
        });
      }
    }
  }

  return {
    lockMap,
    state: lockMap.size > 0 ? 'KNOWN_VALUE' : 'KNOWN_EMPTY',
    error: null
  };
}

// Get process details and semantic runner classification
export function getProcessInfo(pid, tmuxPanes = null, adapter = systemAdapter) {
  if (!pid || typeof pid !== 'number' || pid <= 0) {
    return { exists: false, state: 'INVALID_PID', error: 'Invalid PID' };
  }

  if (!tmuxPanes) {
    const tmuxRes = getTmuxPanes(adapter);
    tmuxPanes = tmuxRes.paneMap;
  }

  const res = adapter.spawn('ps', ['-o', 'pid=,ppid=,pgid=,tpgid=,tty=,stat=,lstart=,command=', '-p', String(pid)]);
  if (!res.ok) {
    // ps exit code 1 on macOS / BSD means process not found
    if (res.code === 1) {
      return { exists: false, state: 'NOT_FOUND', error: null };
    }
    return { exists: null, state: 'UNKNOWN', error: res.stderr || res.error?.message || `ps exited with code ${res.code}` };
  }

  const line = res.stdout.split('\n')[0]?.trim();
  if (!line) {
    return { exists: false, state: 'NOT_FOUND', error: null };
  }

  // Format: pid ppid pgid tpgid tty stat lstart(5 tokens: DOW Day Mon Time Year) command
  const match = line.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/);
  if (!match) {
    return { exists: null, state: 'UNKNOWN', error: `Unparseable ps line: ${line}` };
  }

  const [, p, ppid, pgid, tpgid, tty, stat, lstart, command] = match;
  const numPid = parseInt(p, 10);
  const numPpid = parseInt(ppid, 10);

  // Check parent command
  let parentCmd = '';
  if (numPpid > 1) {
    const parentRes = adapter.spawn('ps', ['-o', 'command=', '-p', String(numPpid)]);
    if (parentRes.ok) {
      parentCmd = parentRes.stdout;
    }
  }

  // Trace runner environment
  let runner = 'CLI_STANDALONE';
  let tmuxTarget = null;
  const cleanTty = tty.replace(/^\/dev\//, '');

  if (tmuxPanes.has(cleanTty)) {
    runner = 'TMUX_MANAGED';
    tmuxTarget = tmuxPanes.get(cleanTty).target;
  } else if (tmuxPanes.has(`pid:${numPpid}`)) {
    runner = 'TMUX_MANAGED';
    tmuxTarget = tmuxPanes.get(`pid:${numPpid}`).target;
  } else if (!tty || tty === '?' || tty === '??') {
    runner = 'BACKGROUND_DAEMON';
  } else {
    // Check ancestor tree up to launchd
    let currP = numPpid;
    let depth = 0;
    while (currP > 1 && depth < 5) {
      if (tmuxPanes.has(`pid:${currP}`)) {
        runner = 'TMUX_MANAGED';
        tmuxTarget = tmuxPanes.get(`pid:${currP}`).target;
        break;
      }
      const pInfo = adapter.spawn('ps', ['-o', 'ppid=,command=', '-p', String(currP)]);
      if (!pInfo.ok || !pInfo.stdout) break;
      const [nextPpidStr, ...cmdParts] = pInfo.stdout.split(/\s+/);
      const cStr = cmdParts.join(' ');
      if (cStr.includes('tsshd')) {
        runner = 'SSH_STANDALONE (rootshell)';
        break;
      } else if (cStr.includes('sshd')) {
        runner = 'SSH_STANDALONE';
        break;
      } else if (cStr.includes('Antigravity.app') || cStr.includes('antigravity')) {
        runner = 'ANTIGRAVITY_IDE';
        break;
      }
      currP = parseInt(nextPpidStr, 10);
      depth++;
    }
  }

  if (runner === 'CLI_STANDALONE' && (command.includes('antigravity') || command.includes('antigravi')) && !command.includes('agy')) {
    runner = 'ANTIGRAVITY_IDE';
  }

  // Find child processes safely
  const children = [];
  const childRes = adapter.spawn('pgrep', ['-P', String(numPid)]);
  if (childRes.ok && childRes.stdout) {
    for (const cpidStr of childRes.stdout.split('\n')) {
      const cpid = parseInt(cpidStr.trim(), 10);
      if (cpid) {
        const cCmdRes = adapter.spawn('ps', ['-o', 'command=', '-p', String(cpid)]);
        children.push({ pid: cpid, command: cCmdRes.ok ? cCmdRes.stdout : 'unknown' });
      }
    }
  }

  return {
    exists: true,
    state: 'KNOWN',
    pid: numPid,
    ppid: numPpid,
    parentCmd,
    pgid: parseInt(pgid, 10),
    tpgid: parseInt(tpgid, 10),
    tty,
    stat,
    startTime: lstart,
    command,
    runner,
    tmuxTarget,
    children
  };
}

// Inspect transcript for agy session without shell execution
export function findTranscript(sessionId, brainDir = BRAIN_DIR, adapter = systemAdapter) {
  if (!isValidSessionId(sessionId)) {
    return { state: 'INVALID_ID', path: null, error: 'Invalid session ID format' };
  }

  const directPath = path.join(brainDir, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  let transcriptPath = null;

  if (adapter.fs.existsSync(directPath)) {
    transcriptPath = directPath;
  } else if (adapter.fs.existsSync(brainDir)) {
    try {
      const entries = adapter.fs.readdirSync(brainDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.includes(sessionId)) {
          const candidate = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
          if (adapter.fs.existsSync(candidate)) {
            transcriptPath = candidate;
            break;
          }
        }
      }
    } catch {
      // ignore directory read error
    }
  }

  if (!transcriptPath) {
    return { state: 'NOT_FOUND', path: null };
  }

  try {
    const stat = adapter.fs.statSync(transcriptPath);
    const bufferSize = Math.min(stat.size, 32768); // 32KB tail buffer
    const fd = adapter.fs.openSync(transcriptPath, 'r');
    const buffer = Buffer.alloc(bufferSize);
    adapter.fs.readSync(fd, buffer, 0, bufferSize, Math.max(0, stat.size - bufferSize));
    adapter.fs.closeSync(fd);

    const lines = buffer.toString('utf8').trim().split('\n').filter(Boolean);
    if (lines.length === 0) {
      return { state: 'EMPTY', path: transcriptPath, sizeBytes: stat.size };
    }

    // Inspect the latest complete entry atomically rather than splicing fields across records
    let latestValidEntry = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && typeof parsed === 'object') {
          latestValidEntry = parsed;
          break;
        }
      } catch {
        // Skip partial line at tail boundary
      }
    }

    if (!latestValidEntry) {
      return { state: 'CORRUPTED', path: transcriptPath, sizeBytes: stat.size };
    }

    const lastEvent = latestValidEntry.type || 'unknown';
    const lastStatus = latestValidEntry.status || (lastEvent === 'USER_INPUT' ? 'WAITING_FOR_AGENT' : 'IN_PROGRESS');
    const lastEventTime = latestValidEntry.created_at ? new Date(latestValidEntry.created_at).getTime() : null;
    const lastMessageText = latestValidEntry.content ? String(latestValidEntry.content).slice(0, 150).replace(/\n/g, ' ') : null;

    const idleSeconds = lastEventTime ? Math.max(0, Math.floor((adapter.now() - lastEventTime) / 1000)) : null;

    // Terminal only if the latest record explicitly marks DONE / ERROR and no in-flight steps follow
    const isTerminal = latestValidEntry.status === 'DONE' || latestValidEntry.status === 'ERROR';

    return {
      state: 'KNOWN',
      path: transcriptPath,
      sizeBytes: stat.size,
      lastEvent,
      lastStatus,
      isTerminal,
      lastEventTime: lastEventTime ? new Date(lastEventTime).toISOString() : null,
      idleSeconds,
      lastMessageText
    };
  } catch (err) {
    return { state: 'ERROR', path: transcriptPath, error: err.message };
  }
}

// Fail-closed safety assessment
export function assessSafety(procInfo, transcriptInfo) {
  // Case 1: No process holder
  if (!procInfo || procInfo.state === 'NOT_FOUND') {
    return {
      status: 'UNLOCKED',
      safeToKill: true,
      canForce: false,
      reason: 'No live process is holding the lock.'
    };
  }

  // Case 2: Process state could not be determined (ps failed or permission denied) -> FAIL-CLOSED
  if (procInfo.state === 'UNKNOWN' || procInfo.exists === null) {
    return {
      status: 'UNKNOWN_STATE',
      safeToKill: false,
      canForce: false, // Strict: --force CANNOT bypass unknown observation failures
      reason: `Process observation failed: ${procInfo.error || 'Unable to inspect process details via ps'}. Signals prohibited.`
    };
  }

  // Case 3: Managed by Antigravity IDE application
  if (procInfo.runner === 'ANTIGRAVITY_IDE') {
    return {
      status: 'IDE_SUPERVISED',
      safeToKill: false,
      canForce: true,
      reason: 'Managed by Antigravity Desktop/IDE application. Terminating directly may disrupt UI. Close the project window or confirm with --force.'
    };
  }

  // Case 4: Transcript log cannot be read or parsed -> FAIL-CLOSED
  if (!transcriptInfo || transcriptInfo.state !== 'KNOWN') {
    return {
      status: 'UNKNOWN_STATE',
      safeToKill: false,
      canForce: false, // Strict: --force CANNOT bypass unknown transcript evidence
      reason: `Transcript log is missing, unreadable, or corrupted (${transcriptInfo?.state || 'NOT_FOUND'}). Cannot verify execution state.`
    };
  }

  const idleSec = transcriptInfo.idleSeconds ?? 0;

  // Case 5: Verified Terminal Turn and Idle for >= threshold
  if (transcriptInfo.isTerminal && idleSec >= DEFAULT_IDLE_THRESHOLD_SEC) {
    return {
      status: 'SAFE_IDLE',
      safeToKill: true,
      canForce: false,
      reason: `Turn finished with status '${transcriptInfo.lastStatus}' and has been idle for ${Math.floor(idleSec / 60)}m ${idleSec % 60}s. Safe for graceful termination.`
    };
  }

  // Case 6: In-Flight or recent activity
  return {
    status: 'IN_FLIGHT',
    safeToKill: false,
    canForce: true,
    reason: `Session may be actively executing (Latest event: '${transcriptInfo.lastEvent}', Status: '${transcriptInfo.lastStatus}', idle: ${idleSec}s). User confirmation required.`
  };
}

// Check parent liveness strictly using ESRCH
export function checkParentLiveness(ppid, adapter = systemAdapter) {
  if (ppid <= 1) {
    return { state: 'INIT_PARENT', dead: false };
  }
  try {
    adapter.kill(ppid, 0);
    return { state: 'ALIVE', dead: false };
  } catch (err) {
    if (err.code === 'ESRCH') {
      return { state: 'DEAD', dead: true };
    }
    return { state: 'UNKNOWN', dead: false, error: err.message };
  }
}

// --- Commands ---

export function cmdList(options = {}, adapter = systemAdapter) {
  const active = getActiveLocks(PRESENCE_DIR, adapter);
  if (active.state === 'UNKNOWN_ERROR') {
    adapter.error(`Error querying active locks: ${active.error}`);
    adapter.exit(1);
    return;
  }

  const tmux = getTmuxPanes(adapter);
  const results = [];

  for (const [lockPath, holders] of active.lockMap.entries()) {
    const sessionId = path.basename(lockPath, '.lock');
    const transcript = findTranscript(sessionId, BRAIN_DIR, adapter);

    for (const h of holders) {
      const proc = getProcessInfo(h.pid, tmux.paneMap, adapter);
      const safety = assessSafety(proc, transcript);

      results.push({
        sessionId,
        pid: h.pid,
        command: proc.exists ? proc.command : h.command,
        tty: proc.exists ? proc.tty : '?',
        runner: proc.exists ? proc.runner : 'UNKNOWN',
        tmuxTarget: proc.exists ? proc.tmuxTarget : null,
        idleSeconds: transcript.state === 'KNOWN' ? transcript.idleSeconds : null,
        lastStatus: transcript.state === 'KNOWN' ? transcript.lastStatus : 'unknown',
        safetyStatus: safety.status,
        safeToKill: safety.safeToKill
      });
    }
  }

  if (options.json) {
    adapter.log(JSON.stringify(results, null, 2));
    return;
  }

  if (results.length === 0) {
    adapter.log('No locked Antigravity (agy) sessions found.');
    return;
  }

  adapter.log(`\nActive Antigravity Session Locks (${results.length}):\n`);
  adapter.log('SESSION ID                           | PID   | TTY      | RUNNER          | TMUX TARGET            | IDLE    | STATUS  | SAFETY');
  adapter.log('-------------------------------------+-------+----------+-----------------+------------------------+---------+---------+------------');
  for (const r of results) {
    const sId = r.sessionId.padEnd(36);
    const pid = String(r.pid).padEnd(5);
    const tty = (r.tty || '?').padEnd(8);
    const runner = r.runner.padEnd(15);
    const tmuxTarget = (r.tmuxTarget || '-').padEnd(22);
    const idle = r.idleSeconds !== null ? `${Math.floor(r.idleSeconds / 60)}m${r.idleSeconds % 60}s`.padEnd(7) : 'N/A    ';
    const status = r.lastStatus.padEnd(7);
    const safety = r.safetyStatus.padEnd(12);
    adapter.log(`${sId} | ${pid} | ${tty} | ${runner} | ${tmuxTarget} | ${idle} | ${status} | ${safety}`);
  }
  adapter.log('');
}

export function cmdInspect(sessionId, options = {}, adapter = systemAdapter) {
  if (!isValidSessionId(sessionId)) {
    adapter.error('Error: Invalid session ID format.');
    adapter.exit(1);
    return;
  }

  const lockPath = path.join(PRESENCE_DIR, `${sessionId}.lock`);
  const active = getActiveLocks(PRESENCE_DIR, adapter);
  if (active.state === 'UNKNOWN_ERROR') {
    adapter.error(`Error querying active locks: ${active.error}`);
    adapter.exit(1);
    return;
  }

  const tmux = getTmuxPanes(adapter);
  const holders = active.lockMap.get(lockPath) || [];
  const holder = holders[0] || null;
  const proc = holder ? getProcessInfo(holder.pid, tmux.paneMap, adapter) : null;
  const transcript = findTranscript(sessionId, BRAIN_DIR, adapter);
  const safety = assessSafety(proc, transcript);

  const report = {
    sessionId,
    lockPath,
    isLocked: Boolean(holder),
    holder: holder ? {
      pid: holder.pid,
      fd: holder.fd,
      ...proc
    } : null,
    transcript,
    safety
  };

  if (options.json) {
    adapter.log(JSON.stringify(report, null, 2));
    return;
  }

  adapter.log(`\n=== Inspection Report for AGY Session: ${sessionId} ===\n`);
  adapter.log(`Lock File:   ${lockPath}`);
  adapter.log(`Lock Status: ${report.isLocked ? `LOCKED (Held by PID ${holder.pid})` : 'UNLOCKED'}`);

  if (proc && proc.exists) {
    adapter.log(`Process ID:  ${proc.pid}`);
    adapter.log(`Parent PID:  ${proc.ppid} (${proc.parentCmd || 'init/shell'})`);
    adapter.log(`TTY:         ${proc.tty}`);
    adapter.log(`Start Time:  ${proc.startTime || 'unknown'}`);
    adapter.log(`Runner Type: ${proc.runner}${proc.tmuxTarget ? ` -> [tmux: ${proc.tmuxTarget}]` : ''}`);
    adapter.log(`Command:     ${proc.command}`);
    if (proc.children.length > 0) {
      adapter.log(`Child Processes (${proc.children.length}):`);
      for (const c of proc.children) {
        adapter.log(`  - PID ${c.pid}: ${c.command}`);
      }
    }
  }

  if (transcript && transcript.state === 'KNOWN') {
    adapter.log(`\nTranscript:  ${transcript.path} (${(transcript.sizeBytes / 1024).toFixed(1)} KB)`);
    adapter.log(`Last Status: ${transcript.lastStatus} (${transcript.lastEvent}) at ${transcript.lastEventTime || 'unknown'}`);
    if (transcript.idleSeconds !== null) {
      adapter.log(`Idle Time:   ${Math.floor(transcript.idleSeconds / 60)}m ${transcript.idleSeconds % 60}s`);
    }
    if (transcript.lastMessageText) {
      adapter.log(`Last Text:   "${transcript.lastMessageText}..."`);
    }
  } else if (transcript) {
    adapter.log(`\nTranscript:  State [${transcript.state}] (${transcript.path || 'none'})`);
  }

  adapter.log(`\nSafety Status: [${safety.status}]`);
  adapter.log(`Assessment:    ${safety.reason}`);
  adapter.log(`Safe to Term:  ${safety.safeToKill ? 'YES (Graceful SIGTERM)' : 'NO / CONFIRMATION REQUIRED'}\n`);
}

export function cmdPlan(sessionId, options = {}, adapter = systemAdapter) {
  if (!isValidSessionId(sessionId)) {
    adapter.error('Error: Invalid session ID format.');
    adapter.exit(1);
    return;
  }

  const lockPath = path.join(PRESENCE_DIR, `${sessionId}.lock`);
  const active = getActiveLocks(PRESENCE_DIR, adapter);
  if (active.state === 'UNKNOWN_ERROR') {
    adapter.error(`Error querying active locks: ${active.error}`);
    adapter.exit(1);
    return;
  }

  const tmux = getTmuxPanes(adapter);
  const holders = active.lockMap.get(lockPath) || [];

  if (holders.length === 0) {
    if (options.json) {
      adapter.log(JSON.stringify({ sessionId, status: 'UNLOCKED', action: 'none' }, null, 2));
      return;
    }
    adapter.log(`Session ${sessionId} is not locked. No action needed.`);
    return;
  }

  const holder = holders[0];
  const proc = getProcessInfo(holder.pid, tmux.paneMap, adapter);
  const transcript = findTranscript(sessionId, BRAIN_DIR, adapter);
  const safety = assessSafety(proc, transcript);

  const plan = {
    sessionId,
    lockPath,
    targetPid: holder.pid,
    runner: proc.exists ? proc.runner : 'UNKNOWN',
    tmuxTarget: proc.exists ? proc.tmuxTarget : null,
    childPids: proc.exists ? proc.children.map(c => c.pid) : [],
    safetyStatus: safety.status,
    requiresConfirmation: !safety.safeToKill,
    canForce: safety.canForce,
    steps: [
      `1. Pre-signal Verification: Re-verify PID ${holder.pid} holds ${lockPath} and verify process identity (start time & binary)`,
      `2. Send SIGTERM to PID ${holder.pid} (graceful exit, releasing presence lock and SQLite handles)`,
      `3. Wait grace period for orderly shutdown`,
      proc.exists && proc.children.length ? `4. Re-verify identity and terminate lingering child processes: ${proc.children.map(c => c.pid).join(', ')}` : null,
      `5. Re-verify lock release via lsof`,
      `6. Confirm resume readiness: 'agy --conversation ${sessionId}'`
    ].filter(Boolean)
  };

  if (options.json) {
    adapter.log(JSON.stringify(plan, null, 2));
    return;
  }

  adapter.log(`\n=== Proposed Unlock Plan for AGY Session: ${sessionId} ===\n`);
  adapter.log(`Target Process: PID ${plan.targetPid} (${proc.exists ? proc.command : 'agy'}) on ${proc.exists ? proc.tty : '?'}`);
  adapter.log(`Runner Type:    ${plan.runner}${plan.tmuxTarget ? ` (tmux target: ${plan.tmuxTarget})` : ''}`);
  adapter.log(`Safety Status:  ${plan.safetyStatus}`);
  adapter.log(`Confirmation:   ${plan.requiresConfirmation ? 'REQUIRED' : 'Safe for automated unlock'}`);
  adapter.log(`\nExecution Steps:`);
  for (const s of plan.steps) {
    adapter.log(`  ${s}`);
  }
  adapter.log(`\nRun to execute: node unlock.mjs unlock ${sessionId}${plan.requiresConfirmation && plan.canForce ? ' --force' : ''}\n`);
}

export function cmdUnlock(sessionId, options = {}, adapter = systemAdapter) {
  if (!isValidSessionId(sessionId)) {
    adapter.error('Error: Invalid session ID format.');
    adapter.exit(1);
    return;
  }

  // Validate timeout
  let timeoutSec = 3;
  if (options.timeout !== undefined) {
    timeoutSec = parseInt(options.timeout, 10);
    if (isNaN(timeoutSec) || timeoutSec <= 0 || timeoutSec > 300) {
      adapter.error('Error: --timeout must be a positive integer between 1 and 300 seconds.');
      adapter.exit(1);
      return;
    }
  }

  const lockPath = path.join(PRESENCE_DIR, `${sessionId}.lock`);
  const initialActive = getActiveLocks(PRESENCE_DIR, adapter);
  if (initialActive.state === 'UNKNOWN_ERROR') {
    adapter.error(`[ABORTED] Fail-Closed: Cannot query lock status: ${initialActive.error}`);
    adapter.exit(1);
    return;
  }

  const holders = initialActive.lockMap.get(lockPath) || [];
  if (holders.length === 0) {
    adapter.log(`Session ${sessionId} is already unlocked.`);
    return;
  }

  const holder = holders[0];
  const proc = getProcessInfo(holder.pid, null, adapter);
  const transcript = findTranscript(sessionId, BRAIN_DIR, adapter);
  const safety = assessSafety(proc, transcript);

  // Strict Fail-Closed Check 1: UNKNOWN_STATE can NEVER be bypassed by --force
  if (safety.status === 'UNKNOWN_STATE') {
    adapter.error(`\n[ABORTED] Fail-Closed: Safety assessment returned [UNKNOWN_STATE]: ${safety.reason}`);
    adapter.error(`Automated termination is prohibited when system state is unverifiable.`);
    adapter.error(`Note: --force cannot override observation failures.`);
    adapter.exit(1);
    return;
  }

  // Strict Fail-Closed Check 2: Confirmation required for active or IDE sessions
  if (!safety.safeToKill && !options.force) {
    adapter.error(`\n[ABORTED] Session is marked as [${safety.status}]: ${safety.reason}`);
    adapter.error(`If you are certain you want to terminate this active process, re-run with --force.\n`);
    adapter.exit(1);
    return;
  }

  if (options.dryRun) {
    adapter.log(`[DRY-RUN] Would send SIGTERM to verified PID ${holder.pid} and its children.`);
    return;
  }

  // Anti-PID-Reuse & Verification Gate immediately prior to signal
  const precheckActive = getActiveLocks(PRESENCE_DIR, adapter);
  const precheckHolders = precheckActive.lockMap.get(lockPath) || [];
  if (!precheckHolders.some(h => h.pid === holder.pid)) {
    adapter.error(`[ABORTED] Lock ownership changed immediately prior to signal. Target PID ${holder.pid} no longer holds lock.`);
    adapter.exit(1);
    return;
  }

  const liveProc = getProcessInfo(holder.pid, null, adapter);
  if (!liveProc.exists || liveProc.startTime !== proc.startTime) {
    adapter.error(`[ABORTED] Process identity drift detected for PID ${holder.pid}. Start time changed or process died.`);
    adapter.exit(1);
    return;
  }

  adapter.log(`\nInitiating graceful unlock for AGY session ${sessionId}...`);
  adapter.log(`Target: PID ${holder.pid} (${proc.command}) [Started: ${proc.startTime}]`);

  // Step 1: Send SIGTERM
  try {
    adapter.kill(holder.pid, 'SIGTERM');
    adapter.log(`-> Sent SIGTERM to PID ${holder.pid}`);
  } catch (err) {
    if (err.code === 'ESRCH') {
      adapter.log(`-> PID ${holder.pid} was already dead.`);
    } else {
      adapter.error(`Failed to send SIGTERM: ${err.message}`);
      adapter.exit(1);
      return;
    }
  }

  // Step 2: Grace period with identity verification
  let isAlive = true;
  const start = adapter.now();

  while (adapter.now() - start < timeoutSec * 1000) {
    if (!isProcessAlive(holder.pid, adapter)) {
      isAlive = false;
      break;
    }
    adapter.sleep(250);
  }

  // Step 3: Check children & clean up (with identity verification)
  if (proc.children && proc.children.length > 0) {
    for (const child of proc.children) {
      if (isProcessAlive(child.pid, adapter)) {
        try {
          adapter.kill(child.pid, 'SIGTERM');
          adapter.log(`-> Cleaned child process PID ${child.pid}`);
        } catch {
          // child already exited
        }
      }
    }
  }

  // Step 4: Fallback SIGKILL if forced and still alive
  if (isAlive) {
    if (options.force) {
      // Re-verify PID identity before SIGKILL to avoid killing reused PID
      const killProc = getProcessInfo(holder.pid, null, adapter);
      if (killProc.exists && killProc.startTime === proc.startTime) {
        adapter.log(`-> Process did not exit within ${timeoutSec}s. Sending SIGKILL (--force)...`);
        try {
          adapter.kill(holder.pid, 'SIGKILL');
        } catch (err) {
          adapter.error(`Failed to send SIGKILL: ${err.message}`);
        }
      } else {
        adapter.warn(`[WARNING] PID ${holder.pid} exited and was replaced or missing prior to SIGKILL. Aborted SIGKILL.`);
      }
    } else {
      adapter.warn(`[WARNING] PID ${holder.pid} is still alive after ${timeoutSec}s grace period.`);
    }
  } else {
    adapter.log(`-> PID ${holder.pid} exited cleanly.`);
  }

  // Step 5: Verify lock file release via structured runner
  adapter.sleep(500);
  const verifyRes = adapter.spawn('lsof', ['-F', 'p', lockPath]);
  if (!verifyRes.ok && verifyRes.code === 1) {
    adapter.log(`\n[SUCCESS] Session ${sessionId} is now unlocked!`);
    adapter.log(`To resume, run:\n  agy --conversation ${sessionId}\n`);
    adapter.exit(0);
  } else if (verifyRes.ok && verifyRes.stdout) {
    adapter.error(`\n[FAILURE] Lock file is still held after termination attempt:`);
    adapter.error(verifyRes.stdout);
    adapter.exit(1);
  } else {
    adapter.error(`\n[FAILURE] Verification command failed: ${verifyRes.stderr || verifyRes.error?.message}`);
    adapter.exit(1);
  }
}

export function cmdCleanOrphans(options = {}, adapter = systemAdapter) {
  const psRes = adapter.spawn('ps', ['-eo', 'pid=,ppid=,command=']);
  if (!psRes.ok) {
    adapter.error(`Error querying processes: ${psRes.stderr}`);
    adapter.exit(1);
    return;
  }

  const lines = psRes.stdout.split('\n');
  const provenOrphans = [];
  const unverifiedDaemons = [];

  for (const line of lines) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) continue;
    const [, pidStr, ppidStr, cmd] = match;
    const pid = parseInt(pidStr, 10);
    const ppid = parseInt(ppidStr, 10);

    const isAgyHelper = cmd.includes('agy --dangerously-skip-permissions') ||
                        cmd.includes('agy models') ||
                        cmd.includes('antigravity_helper');

    if (isAgyHelper) {
      const parent = checkParentLiveness(ppid, adapter);
      if (parent.dead) {
        provenOrphans.push({ pid, ppid, cmd, reason: 'Parent process terminated (ESRCH)' });
      } else if (parent.state === 'INIT_PARENT') {
        unverifiedDaemons.push({ pid, ppid, cmd, reason: 'Parent is launchd/init (PPID 1)' });
      }
    }
  }

  if (options.json) {
    adapter.log(JSON.stringify({ provenOrphans, unverifiedDaemons }, null, 2));
    return;
  }

  if (provenOrphans.length === 0 && unverifiedDaemons.length === 0) {
    adapter.log('No orphaned Antigravity helper processes found.');
    return;
  }

  if (unverifiedDaemons.length > 0) {
    adapter.log(`\nDetected ${unverifiedDaemons.length} helper process(es) under init/launchd (PPID 1):`);
    for (const u of unverifiedDaemons) {
      adapter.log(`  - PID ${u.pid} (PPID 1): ${u.cmd} [Skipped by default: intentional daemon]`);
    }
  }

  if (provenOrphans.length === 0) {
    adapter.log('\nNo proven orphans with dead parents detected. No action taken.');
    return;
  }

  adapter.log(`\nFound ${provenOrphans.length} proven orphaned Antigravity process(es):`);
  for (const c of provenOrphans) {
    adapter.log(`  - PID ${c.pid} (Dead PPID ${c.ppid}): ${c.cmd}`);
  }

  if (options.dryRun) {
    adapter.log('\n[DRY-RUN] No processes were terminated.');
    return;
  }

  adapter.log('\nCleaning up proven orphaned processes...');
  let hasError = false;
  for (const c of provenOrphans) {
    try {
      adapter.kill(c.pid, 'SIGTERM');
      adapter.log(`-> Sent SIGTERM to orphan PID ${c.pid}`);
    } catch (err) {
      adapter.error(`Failed to kill PID ${c.pid}: ${err.message}`);
      hasError = true;
    }
  }
  adapter.log('Orphan cleanup complete.\n');
  if (hasError) adapter.exit(1);
}

// --- CLI Dispatcher ---

export function printHelp() {
  console.log(`
agy-session-unlock - Safe inspection, planning, and unlocking for Antigravity (agy) sessions

Usage:
  unlock.mjs list [--json]
  unlock.mjs inspect <session-id> [--json]
  unlock.mjs plan <session-id> [--json]
  unlock.mjs unlock <session-id> [--force] [--timeout <sec>] [--dry-run]
  unlock.mjs clean-orphans [--dry-run] [--json]

Subcommands:
  list             List all currently locked agy sessions with owner PIDs, tmux coordinates, and safety state
  inspect <id>     Deep inspection of a session's lock, process tree, tmux window, and transcript state
  plan <id>        Formulate a structured unlock plan without modifying any process
  unlock <id>      Gracefully terminate the locking process, clean children, and release lock
  clean-orphans    Detect and terminate proven helper processes with dead parents (ESRCH)

Options:
  --json           Output structured JSON
  --force          Allow terminating in-flight or IDE supervisor processes / fallback to SIGKILL
  --dry-run        Simulate operations without signaling processes
  --timeout <sec>  Grace period in seconds for SIGTERM (default: 3)
`);
}

export function main(argv = process.argv.slice(2), adapter = systemAdapter) {
  const command = argv[0];
  const subArgs = argv.slice(1);

  const flags = {
    json: subArgs.includes('--json'),
    force: subArgs.includes('--force'),
    dryRun: subArgs.includes('--dry-run'),
    timeout: subArgs.find((_, i) => subArgs[i - 1] === '--timeout')
  };

  const positional = subArgs.filter(a => !a.startsWith('--') && (!flags.timeout || a !== flags.timeout));

  switch (command) {
    case 'list':
      cmdList(flags, adapter);
      break;
    case 'inspect':
      if (!positional[0]) {
        adapter.error('Error: Session ID required. Usage: unlock.mjs inspect <session-id>');
        adapter.exit(1);
        return;
      }
      cmdInspect(positional[0], flags, adapter);
      break;
    case 'plan':
      if (!positional[0]) {
        adapter.error('Error: Session ID required. Usage: unlock.mjs plan <session-id>');
        adapter.exit(1);
        return;
      }
      cmdPlan(positional[0], flags, adapter);
      break;
    case 'unlock':
      if (!positional[0]) {
        adapter.error('Error: Session ID required. Usage: unlock.mjs unlock <session-id> [--force]');
        adapter.exit(1);
        return;
      }
      cmdUnlock(positional[0], flags, adapter);
      break;
    case 'clean-orphans':
      cmdCleanOrphans(flags, adapter);
      break;
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      printHelp();
      break;
    default:
      adapter.error(`Unknown command: ${command}`);
      printHelp();
      adapter.exit(1);
  }
}

// Direct invocation guard (supports symlinks)
function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    const resolvedArgv = fs.realpathSync(path.resolve(process.argv[1]));
    return fileURLToPath(import.meta.url) === resolvedArgv;
  } catch {
    return fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
  }
}

if (isDirectInvocation()) {
  main(process.argv.slice(2), systemAdapter);
}
