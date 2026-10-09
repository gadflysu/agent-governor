#!/usr/bin/env node

/**
 * agy-session-unlock CLI
 *
 * Safely inspect, plan, and unlock locked Google Antigravity (agy) sessions on macOS.
 * Features first-class tmux topology discovery, runner classification, and safe signal escalation.
 * Zero external dependencies (native Node.js ESM).
 */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const AGY_DIR = path.join(HOME, '.gemini', 'antigravity-cli');
const PRESENCE_DIR = path.join(AGY_DIR, 'presence');
const BRAIN_DIR = path.join(AGY_DIR, 'brain');
const DEFAULT_IDLE_THRESHOLD_SEC = 120; // 2 minutes

// Helpers for safe execution
function runCmd(cmd, options = {}) {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...options }).trim();
  } catch (err) {
    if (options.throwOnError) throw err;
    return err.stdout ? String(err.stdout).trim() : '';
  }
}

// Synchronous sleep helper without spawning external processes
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Check if a process is truly alive and not a zombie
function isProcessAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const stat = runCmd(`ps -o stat= -p ${pid} 2>/dev/null`);
  if (!stat || stat.startsWith('Z')) return false;
  return true;
}

// Discover all active tmux panes and map TTY / pane PID to tmux targets (session:window.pane)
function getTmuxPanes() {
  const paneMap = new Map();
  const raw = runCmd('tmux list-panes -a -F "#{pane_pid} #{pane_tty} #{session_name}:#{window_index}.#{pane_index}" 2>/dev/null');
  if (!raw) return paneMap;

  for (const line of raw.split('\n')) {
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
  return paneMap;
}

// Parse lsof output for lock files in ~/.gemini/antigravity-cli/presence
function getActiveLocks() {
  if (!fs.existsSync(PRESENCE_DIR)) return new Map();

  const lockFiles = fs.readdirSync(PRESENCE_DIR)
    .filter(f => f.endsWith('.lock'))
    .map(f => path.join(PRESENCE_DIR, f));

  if (lockFiles.length === 0) return new Map();

  const lockMap = new Map();
  const raw = runCmd(`lsof -F pcfn ${lockFiles.map(f => `"${f}"`).join(' ')} 2>/dev/null`);
  if (!raw) return lockMap;

  let currentPid = null;
  let currentCmd = null;
  let currentFd = null;

  for (const line of raw.split('\n')) {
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
      const lockPath = val;
      if (currentPid && lockPath.endsWith('.lock')) {
        if (!lockMap.has(lockPath)) {
          lockMap.set(lockPath, []);
        }
        lockMap.get(lockPath).push({
          pid: currentPid,
          command: currentCmd,
          fd: currentFd
        });
      }
    }
  }

  return lockMap;
}

// Get process details and semantic runner classification (with tmux awareness)
function getProcessInfo(pid, tmuxPanes = null) {
  if (!pid || isNaN(pid)) return null;
  if (!tmuxPanes) tmuxPanes = getTmuxPanes();

  const out = runCmd(`ps -o pid,ppid,pgid,tpgid,tty,stat,command -p ${pid} 2>/dev/null`);
  const lines = out.split('\n');
  if (lines.length < 2) return null;

  const match = lines[1].trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
  if (!match) return null;

  const [, p, ppid, pgid, tpgid, tty, stat, command] = match;
  const numPid = parseInt(p, 10);
  const numPpid = parseInt(ppid, 10);

  // Check parent command
  let parentCmd = '';
  if (numPpid > 1) {
    parentCmd = runCmd(`ps -o command= -p ${numPpid} 2>/dev/null`);
  }

  // Trace ancestor chain for precise environment classification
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
      const pInfo = runCmd(`ps -o ppid=,command= -p ${currP} 2>/dev/null`);
      if (!pInfo) break;
      const [nextPpidStr, ...cmdParts] = pInfo.trim().split(/\s+/);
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

  // Find child processes (MCP servers, Python helpers, subprocesses)
  const children = [];
  const childPidsRaw = runCmd(`pgrep -P ${numPid} 2>/dev/null`);
  if (childPidsRaw) {
    for (const cpidStr of childPidsRaw.split('\n')) {
      const cpid = parseInt(cpidStr.trim(), 10);
      if (cpid) {
        const cCmd = runCmd(`ps -o command= -p ${cpid} 2>/dev/null`);
        children.push({ pid: cpid, command: cCmd });
      }
    }
  }

  return {
    pid: numPid,
    ppid: numPpid,
    parentCmd,
    pgid: parseInt(pgid, 10),
    tpgid: parseInt(tpgid, 10),
    tty,
    stat,
    command,
    runner,
    tmuxTarget,
    children
  };
}

// Inspect transcript for agy session
function findTranscript(sessionId) {
  const directPath = path.join(BRAIN_DIR, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  let transcriptPath = null;

  if (fs.existsSync(directPath)) {
    transcriptPath = directPath;
  } else {
    const raw = runCmd(`find "${BRAIN_DIR}" -name "*${sessionId}*" -type d 2>/dev/null | head -n 1`);
    if (raw && fs.existsSync(raw)) {
      const candidate = path.join(raw, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(candidate)) transcriptPath = candidate;
    }
  }

  if (!transcriptPath) return null;

  const stat = fs.statSync(transcriptPath);
  const bufferSize = Math.min(stat.size, 16384); // 16KB
  const fd = fs.openSync(transcriptPath, 'r');
  const buffer = Buffer.alloc(bufferSize);
  fs.readSync(fd, buffer, 0, bufferSize, Math.max(0, stat.size - bufferSize));
  fs.closeSync(fd);

  const lines = buffer.toString('utf8').trim().split('\n').filter(Boolean);
  let lastEvent = null;
  let lastStatus = null;
  let lastEventTime = null;
  let lastMessageText = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (!lastEvent && parsed.type) {
        lastEvent = parsed.type;
      }
      if (!lastStatus && parsed.status) {
        lastStatus = parsed.status;
      }
      if (!lastEventTime && parsed.created_at) {
        lastEventTime = new Date(parsed.created_at).getTime();
      }
      if (!lastMessageText && parsed.content) {
        lastMessageText = parsed.content.slice(0, 150).replace(/\n/g, ' ');
      }
      if (lastEvent && lastStatus && lastEventTime) break;
    } catch {
      // ignore partial line parse
    }
  }

  const idleSeconds = lastEventTime ? Math.max(0, Math.floor((Date.now() - lastEventTime) / 1000)) : null;

  return {
    path: transcriptPath,
    sizeBytes: stat.size,
    lastEvent: lastEvent || 'unknown',
    lastStatus: lastStatus || 'unknown',
    lastEventTime: lastEventTime ? new Date(lastEventTime).toISOString() : null,
    idleSeconds,
    lastMessageText
  };
}

// Compute safety assessment
function assessSafety(procInfo, transcriptInfo) {
  if (!procInfo) {
    return { status: 'UNLOCKED', safeToKill: true, reason: 'No process is holding the lock.' };
  }

  if (procInfo.runner === 'ANTIGRAVITY_IDE') {
    return {
      status: 'IDE_SUPERVISED',
      safeToKill: false,
      reason: 'Managed by Antigravity Desktop/IDE application. Terminating directly may disrupt the UI. Close the project window or confirm IDE shutdown.'
    };
  }

  if (!transcriptInfo) {
    return {
      status: 'UNKNOWN_STATE',
      safeToKill: false,
      reason: 'Transcript log could not be read; cannot determine if turn is in flight.'
    };
  }

  const idleSec = transcriptInfo.idleSeconds ?? 0;
  const isTerminal = transcriptInfo.lastStatus === 'DONE' || transcriptInfo.lastEvent === 'PLANNER_RESPONSE';

  if (isTerminal && idleSec >= DEFAULT_IDLE_THRESHOLD_SEC) {
    return {
      status: 'SAFE_IDLE',
      safeToKill: true,
      reason: `Turn finished with status '${transcriptInfo.lastStatus}' and has been idle for ${Math.floor(idleSec / 60)}m ${idleSec % 60}s. Safe for graceful termination.`
    };
  }

  return {
    status: 'IN_FLIGHT',
    safeToKill: false,
    reason: `Session may be actively executing (Status: '${transcriptInfo.lastStatus}', idle: ${idleSec}s). User confirmation recommended.`
  };
}

// --- Commands ---

function cmdList(options = {}) {
  const activeLocks = getActiveLocks();
  const tmuxPanes = getTmuxPanes();
  const results = [];

  for (const [lockPath, holders] of activeLocks.entries()) {
    const sessionId = path.basename(lockPath, '.lock');
    const transcript = findTranscript(sessionId);

    for (const h of holders) {
      const proc = getProcessInfo(h.pid, tmuxPanes);
      const safety = assessSafety(proc, transcript);

      results.push({
        sessionId,
        pid: h.pid,
        command: proc?.command || h.command,
        tty: proc?.tty || '?',
        runner: proc?.runner || 'UNKNOWN',
        tmuxTarget: proc?.tmuxTarget || null,
        idleSeconds: transcript?.idleSeconds ?? null,
        lastStatus: transcript?.lastStatus ?? 'unknown',
        safetyStatus: safety.status,
        safeToKill: safety.safeToKill
      });
    }
  }

  if (options.json) {
    console.log(JSON.stringify(results, null, 2));
    return;
  }

  if (results.length === 0) {
    console.log('No locked Antigravity (agy) sessions found.');
    return;
  }

  console.log(`\nActive Antigravity Session Locks (${results.length}):\n`);
  console.log('SESSION ID                           | PID   | TTY      | RUNNER          | TMUX TARGET            | IDLE    | STATUS  | SAFETY');
  console.log('-------------------------------------+-------+----------+-----------------+------------------------+---------+---------+------------');
  for (const r of results) {
    const sId = r.sessionId.padEnd(36);
    const pid = String(r.pid).padEnd(5);
    const tty = (r.tty || '?').padEnd(8);
    const runner = r.runner.padEnd(15);
    const tmux = (r.tmuxTarget || '-').padEnd(22);
    const idle = r.idleSeconds !== null ? `${Math.floor(r.idleSeconds / 60)}m${r.idleSeconds % 60}s`.padEnd(7) : 'N/A    ';
    const status = r.lastStatus.padEnd(7);
    const safety = r.safetyStatus.padEnd(12);
    console.log(`${sId} | ${pid} | ${tty} | ${runner} | ${tmux} | ${idle} | ${status} | ${safety}`);
  }
  console.log('');
}

function cmdInspect(sessionId, options = {}) {
  const lockPath = path.join(PRESENCE_DIR, `${sessionId}.lock`);
  const activeLocks = getActiveLocks();
  const tmuxPanes = getTmuxPanes();
  const holders = activeLocks.get(lockPath) || [];

  const holder = holders[0] || null;
  const proc = holder ? getProcessInfo(holder.pid, tmuxPanes) : null;
  const transcript = findTranscript(sessionId);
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
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`\n=== Inspection Report for AGY Session: ${sessionId} ===\n`);
  console.log(`Lock File:   ${lockPath}`);
  console.log(`Lock Status: ${report.isLocked ? `LOCKED (Held by PID ${holder.pid})` : 'UNLOCKED'}`);

  if (proc) {
    console.log(`Process ID:  ${proc.pid}`);
    console.log(`Parent PID:  ${proc.ppid} (${proc.parentCmd || 'init/shell'})`);
    console.log(`TTY:         ${proc.tty}`);
    console.log(`Runner Type: ${proc.runner}${proc.tmuxTarget ? ` -> [tmux: ${proc.tmuxTarget}]` : ''}`);
    console.log(`Command:     ${proc.command}`);
    if (proc.children.length > 0) {
      console.log(`Child Processes (${proc.children.length}):`);
      for (const c of proc.children) {
        console.log(`  - PID ${c.pid}: ${c.command}`);
      }
    }
  }

  if (transcript) {
    console.log(`\nTranscript:  ${transcript.path} (${(transcript.sizeBytes / 1024).toFixed(1)} KB)`);
    console.log(`Last Status: ${transcript.lastStatus} (${transcript.lastEvent}) at ${transcript.lastEventTime || 'unknown'}`);
    if (transcript.idleSeconds !== null) {
      console.log(`Idle Time:   ${Math.floor(transcript.idleSeconds / 60)}m ${transcript.idleSeconds % 60}s`);
    }
    if (transcript.lastMessageText) {
      console.log(`Last Text:   "${transcript.lastMessageText}..."`);
    }
  }

  console.log(`\nSafety Status: [${safety.status}]`);
  console.log(`Assessment:    ${safety.reason}`);
  console.log(`Safe to Term:  ${safety.safeToKill ? 'YES (Graceful SIGTERM)' : 'NO / CONFIRMATION REQUIRED'}\n`);
}

function cmdPlan(sessionId, options = {}) {
  const lockPath = path.join(PRESENCE_DIR, `${sessionId}.lock`);
  const activeLocks = getActiveLocks();
  const tmuxPanes = getTmuxPanes();
  const holders = activeLocks.get(lockPath) || [];

  if (holders.length === 0) {
    if (options.json) {
      console.log(JSON.stringify({ sessionId, status: 'UNLOCKED', action: 'none' }, null, 2));
      return;
    }
    console.log(`Session ${sessionId} is not locked. No action needed.`);
    return;
  }

  const holder = holders[0];
  const proc = getProcessInfo(holder.pid, tmuxPanes);
  const transcript = findTranscript(sessionId);
  const safety = assessSafety(proc, transcript);

  const plan = {
    sessionId,
    lockPath,
    targetPid: holder.pid,
    runner: proc?.runner || 'UNKNOWN',
    tmuxTarget: proc?.tmuxTarget || null,
    childPids: proc?.children.map(c => c.pid) || [],
    safetyStatus: safety.status,
    requiresConfirmation: !safety.safeToKill,
    steps: [
      `1. Re-verify PID ${holder.pid} holds ${lockPath}`,
      `2. Send SIGTERM to PID ${holder.pid} (graceful exit, releasing presence lock and SQLite handles)`,
      `3. Wait 3 seconds grace period for orderly shutdown`,
      proc?.children.length ? `4. Terminate lingering child processes: ${proc.children.map(c => c.pid).join(', ')}` : null,
      `5. Verify lock release via lsof`,
      `6. Confirm resume readiness: 'agy --conversation ${sessionId}'`
    ].filter(Boolean)
  };

  if (options.json) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  console.log(`\n=== Proposed Unlock Plan for AGY Session: ${sessionId} ===\n`);
  console.log(`Target Process: PID ${plan.targetPid} (${proc?.command || 'agy'}) on ${proc?.tty || '?'}`);
  console.log(`Runner Type:    ${plan.runner}${plan.tmuxTarget ? ` (tmux target: ${plan.tmuxTarget})` : ''}`);
  console.log(`Safety Status:  ${plan.safetyStatus}`);
  console.log(`Confirmation:   ${plan.requiresConfirmation ? 'REQUIRED (Session is active or IDE managed)' : 'Safe for automated unlock'}`);
  console.log(`\nExecution Steps:`);
  for (const s of plan.steps) {
    console.log(`  ${s}`);
  }
  console.log(`\nRun to execute: node unlock.mjs unlock ${sessionId}${plan.requiresConfirmation ? ' --force' : ''}\n`);
}

function cmdUnlock(sessionId, options = {}) {
  const lockPath = path.join(PRESENCE_DIR, `${sessionId}.lock`);
  const activeLocks = getActiveLocks();
  const holders = activeLocks.get(lockPath) || [];

  if (holders.length === 0) {
    console.log(`Session ${sessionId} is already unlocked.`);
    return;
  }

  const holder = holders[0];
  const proc = getProcessInfo(holder.pid);
  const transcript = findTranscript(sessionId);
  const safety = assessSafety(proc, transcript);

  if (!safety.safeToKill && !options.force) {
    console.error(`\n[ABORTED] Session is marked as [${safety.status}]: ${safety.reason}`);
    console.error(`If you are certain you want to terminate this process, re-run with --force.\n`);
    process.exit(1);
  }

  if (options.dryRun) {
    console.log(`[DRY-RUN] Would send SIGTERM to PID ${holder.pid} and its children.`);
    return;
  }

  console.log(`\nInitiating graceful unlock for AGY session ${sessionId}...`);
  console.log(`Target: PID ${holder.pid} (${proc?.command || 'agy'})`);

  // Step 1: Send SIGTERM
  try {
    process.kill(holder.pid, 'SIGTERM');
    console.log(`-> Sent SIGTERM to PID ${holder.pid}`);
  } catch (err) {
    if (err.code === 'ESRCH') {
      console.log(`-> PID ${holder.pid} was already dead.`);
    } else {
      console.error(`Failed to send SIGTERM: ${err.message}`);
    }
  }

  // Step 2: Wait grace period
  const timeoutSec = options.timeout ? parseInt(options.timeout, 10) : 3;
  let isAlive = true;
  const start = Date.now();

  while (Date.now() - start < timeoutSec * 1000) {
    if (!isProcessAlive(holder.pid)) {
      isAlive = false;
      break;
    }
    sleepSync(250);
  }

  // Step 3: Check children & clean up
  if (proc?.children && proc.children.length > 0) {
    for (const child of proc.children) {
      if (isProcessAlive(child.pid)) {
        try {
          process.kill(child.pid, 'SIGTERM');
          console.log(`-> Cleaned child process PID ${child.pid}`);
        } catch {
          // already exited
        }
      }
    }
  }

  // Step 4: Fallback SIGKILL if forced and still alive
  if (isAlive) {
    if (options.force) {
      console.log(`-> Process did not exit within ${timeoutSec}s. Sending SIGKILL (--force)...`);
      try {
        process.kill(holder.pid, 'SIGKILL');
      } catch {}
    } else {
      console.warn(`[WARNING] PID ${holder.pid} is still alive after ${timeoutSec}s grace period.`);
    }
  } else {
    console.log(`-> PID ${holder.pid} exited cleanly.`);
  }

  // Step 5: Verify lock file release
  runCmd('sleep 0.5');
  const checkRaw = runCmd(`lsof "${lockPath}" 2>/dev/null`);
  if (!checkRaw) {
    console.log(`\n[SUCCESS] Session ${sessionId} is now unlocked!`);
    console.log(`To resume, run:\n  agy --conversation ${sessionId}\n`);
  } else {
    console.warn(`\n[CAUTION] Lock file is still held by:\n${checkRaw}\n`);
  }
}

function cmdCleanOrphans(options = {}) {
  const raw = runCmd('ps -eo pid,ppid,command');
  const lines = raw.split('\n');
  const candidates = [];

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
      let parentDead = (ppid === 1);
      if (!parentDead) {
        try {
          process.kill(ppid, 0);
        } catch {
          parentDead = true;
        }
      }

      if (parentDead) {
        candidates.push({ pid, ppid, cmd });
      }
    }
  }

  if (options.json) {
    console.log(JSON.stringify(candidates, null, 2));
    return;
  }

  if (candidates.length === 0) {
    console.log('No orphaned Antigravity helper processes found.');
    return;
  }

  console.log(`\nFound ${candidates.length} orphaned Antigravity process(es):`);
  for (const c of candidates) {
    console.log(`  - PID ${c.pid} (PPID ${c.ppid}): ${c.cmd}`);
  }

  if (options.dryRun) {
    console.log('\n[DRY-RUN] No processes were terminated.');
    return;
  }

  console.log('\nCleaning up orphaned processes...');
  for (const c of candidates) {
    try {
      process.kill(c.pid, 'SIGTERM');
      console.log(`-> Sent SIGTERM to orphan PID ${c.pid}`);
    } catch (err) {
      console.error(`Failed to kill PID ${c.pid}: ${err.message}`);
    }
  }
  console.log('Orphan cleanup complete.\n');
}

// --- CLI Dispatcher ---

function printHelp() {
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
  clean-orphans    Detect and terminate dangling helper processes with dead parents

Options:
  --json           Output structured JSON
  --force          Allow terminating in-flight or IDE supervisor processes / fallback to SIGKILL
  --dry-run        Simulate operations without signaling processes
  --timeout <sec>  Grace period in seconds for SIGTERM (default: 3)
`);
}

const args = process.argv.slice(2);
const command = args[0];
const subArgs = args.slice(1);

const flags = {
  json: subArgs.includes('--json'),
  force: subArgs.includes('--force'),
  dryRun: subArgs.includes('--dry-run'),
  timeout: subArgs.find((_, i) => subArgs[i - 1] === '--timeout')
};

const positional = subArgs.filter(a => !a.startsWith('--') && (!flags.timeout || a !== flags.timeout));

switch (command) {
  case 'list':
    cmdList(flags);
    break;
  case 'inspect':
    if (!positional[0]) {
      console.error('Error: Session ID required. Usage: unlock.mjs inspect <session-id>');
      process.exit(1);
    }
    cmdInspect(positional[0], flags);
    break;
  case 'plan':
    if (!positional[0]) {
      console.error('Error: Session ID required. Usage: unlock.mjs plan <session-id>');
      process.exit(1);
    }
    cmdPlan(positional[0], flags);
    break;
  case 'unlock':
    if (!positional[0]) {
      console.error('Error: Session ID required. Usage: unlock.mjs unlock <session-id> [--force]');
      process.exit(1);
    }
    cmdUnlock(positional[0], flags);
    break;
  case 'clean-orphans':
    cmdCleanOrphans(flags);
    break;
  case 'help':
  case '--help':
  case '-h':
  case undefined:
    printHelp();
    break;
  default:
    console.error(`Unknown command: ${command}`);
    printHelp();
    process.exit(1);
}
