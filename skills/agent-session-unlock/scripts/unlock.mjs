#!/usr/bin/env node

/**
 * agent-session-unlock CLI
 *
 * Safely inspect, plan, and unlock locked AI agent sessions (Google Antigravity & OpenAI Codex) on macOS.
 * Features first-class tmux topology discovery, multi-agent runner classification,
 * anti-PID-reuse verification, and strict fail-closed safety guarantees.
 * Zero external dependencies (native Node.js ESM).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const AGY_DIR = path.join(HOME, '.gemini', 'antigravity-cli');
const AGY_PRESENCE_DIR = path.join(AGY_DIR, 'presence');
const AGY_BRAIN_DIR = path.join(AGY_DIR, 'brain');

const CODEX_DIR = path.join(HOME, '.codex');
const CODEX_LOCK_DIR = path.join(CODEX_DIR, 'thread-writer-locks');
const CODEX_SESSIONS_DIR = path.join(CODEX_DIR, 'sessions');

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

// Validate session ID format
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
    if (res.code === 1) {
      return { exists: false, state: 'NOT_FOUND', error: null };
    }
    return { exists: null, state: 'UNKNOWN', error: res.stderr || res.error?.message || `ps exited with code ${res.code}` };
  }

  const line = res.stdout.split('\n')[0]?.trim();
  if (!line) {
    return { exists: false, state: 'NOT_FOUND', error: null };
  }

  const match = line.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/);
  if (!match) {
    return { exists: null, state: 'UNKNOWN', error: `Unparseable ps line: ${line}` };
  }

  const [, p, ppid, pgid, tpgid, tty, stat, lstart, command] = match;
  const numPid = parseInt(p, 10);
  const numPpid = parseInt(ppid, 10);

  let parentCmd = '';
  if (numPpid > 1) {
    const parentRes = adapter.spawn('ps', ['-o', 'command=', '-p', String(numPpid)]);
    if (parentRes.ok) {
      parentCmd = parentRes.stdout;
    }
  }

  let runner = 'CLI_STANDALONE';
  let tmuxTarget = null;
  const cleanTty = tty.replace(/^\/dev\//, '');

  if (command.includes('/Applications/ChatGPT.app/Contents/Resources/codex') || command.includes('CodexCLI.app')) {
    runner = 'CHATGPT_GUI';
  } else if (tmuxPanes.has(cleanTty)) {
    runner = 'TMUX_MANAGED';
    tmuxTarget = tmuxPanes.get(cleanTty).target;
  } else if (tmuxPanes.has(`pid:${numPpid}`)) {
    runner = 'TMUX_MANAGED';
    tmuxTarget = tmuxPanes.get(`pid:${numPpid}`).target;
  } else if (!tty || tty === '?' || tty === '??') {
    runner = 'BACKGROUND_DAEMON';
  } else {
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
      } else if (cStr.includes('ChatGPT.app')) {
        runner = 'CHATGPT_GUI';
        break;
      }
      currP = parseInt(nextPpidStr, 10);
      depth++;
    }
  }

  if (runner === 'CLI_STANDALONE') {
    if ((command.includes('antigravity') || command.includes('antigravi')) && !command.includes('agy')) {
      runner = 'ANTIGRAVITY_IDE';
    } else if (command.includes('ChatGPT')) {
      runner = 'CHATGPT_GUI';
    }
  }

  const children = [];
  const childRes = adapter.spawn('pgrep', ['-P', String(numPid)]);
  if (childRes.ok && childRes.stdout) {
    for (const cpidStr of childRes.stdout.split('\n')) {
      const cpid = parseInt(cpidStr.trim(), 10);
      if (cpid) {
        const childRes = adapter.spawn('ps', ['-o', 'pid=,ppid=,lstart=,command=', '-p', String(cpid)]);
        const identity = childRes.ok && childRes.stdout.trim().match(/^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/);
        children.push({
          pid: cpid,
          ppid: identity && Number(identity[1]) === cpid ? Number(identity[2]) : null,
          startTime: identity && Number(identity[1]) === cpid ? identity[3] : null,
          command: identity && Number(identity[1]) === cpid ? identity[4] : 'unknown'
        });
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

// Parse active locks for a directory using lsof
export function getActiveLocksForDir(lockDir, adapter = systemAdapter) {
  if (!adapter.fs.existsSync(lockDir)) {
    return { lockMap: new Map(), state: 'KNOWN_EMPTY', error: null };
  }

  let lockFiles;
  try {
    lockFiles = adapter.fs.readdirSync(lockDir)
      .filter(f => f.endsWith('.lock') && f !== '.coordination.lock')
      .map(f => path.join(lockDir, f));
  } catch (err) {
    return { lockMap: new Map(), state: 'UNKNOWN_ERROR', error: err.message };
  }

  if (lockFiles.length === 0) {
    return { lockMap: new Map(), state: 'KNOWN_EMPTY', error: null };
  }

  const lockMap = new Map();
  const res = adapter.spawn('lsof', ['-F', 'pcfn', ...lockFiles]);

  // lsof still reports open files when other requested files are not open (code 1).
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
        const resolvedPath = path.isAbsolute(rawPath) ? rawPath : path.join(lockDir, path.basename(rawPath));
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

  return { lockMap, state: lockMap.size > 0 ? 'KNOWN_VALUE' : 'KNOWN_EMPTY', error: null };
}

// Retrieve active locks across both AGY and Codex
export function getAllActiveLocks(options = {}, adapter = systemAdapter) {
  const result = {
    agy: new Map(),
    codex: new Map(),
    error: null
  };

  const checkAgy = !options.agent || options.agent === 'agy' || options.agent === 'all';
  const checkCodex = !options.agent || options.agent === 'codex' || options.agent === 'all';

  if (checkAgy) {
    const agyLocks = getActiveLocksForDir(options.agyPresenceDir || AGY_PRESENCE_DIR, adapter);
    if (agyLocks.state === 'UNKNOWN_ERROR') {
      result.error = `AGY locks query failed: ${agyLocks.error}`;
      return result;
    }
    result.agy = agyLocks.lockMap;
  }

  if (checkCodex) {
    const codexLocks = getActiveLocksForDir(options.codexLockDir || CODEX_LOCK_DIR, adapter);
    if (codexLocks.state === 'UNKNOWN_ERROR') {
      result.error = `Codex locks query failed: ${codexLocks.error}`;
      return result;
    }
    result.codex = codexLocks.lockMap;
  }

  return result;
}

// Inspect transcript for AGY session
export function findAgyTranscript(sessionId, brainDir = AGY_BRAIN_DIR, adapter = systemAdapter) {
  if (!isValidSessionId(sessionId)) return { state: 'INVALID_ID', path: null };

  const directPath = path.join(brainDir, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  let transcriptPath = null;

  if (adapter.fs.existsSync(directPath)) {
    transcriptPath = directPath;
  } else if (adapter.fs.existsSync(brainDir)) {
    try {
      const entries = adapter.fs.readdirSync(brainDir, { withFileTypes: true });
      for (const entry of entries) {
        const isDir = typeof entry === 'object' && entry.isDirectory ? entry.isDirectory() : typeof entry === 'string';
        const name = typeof entry === 'object' && entry.name ? entry.name : String(entry);
        if (isDir && name.includes(sessionId)) {
          const candidate = path.join(brainDir, name, '.system_generated', 'logs', 'transcript.jsonl');
          if (adapter.fs.existsSync(candidate)) {
            transcriptPath = candidate;
            break;
          }
        }
      }
    } catch {}
  }

  if (!transcriptPath) return { state: 'NOT_FOUND', path: null };

  try {
    const stat = adapter.fs.statSync(transcriptPath);
    const bufferSize = Math.min(stat.size, 32768);
    const fd = adapter.fs.openSync(transcriptPath, 'r');
    const buffer = Buffer.alloc(bufferSize);
    adapter.fs.readSync(fd, buffer, 0, bufferSize, Math.max(0, stat.size - bufferSize));
    adapter.fs.closeSync(fd);

    const lines = buffer.toString('utf8').trim().split('\n').filter(Boolean);
    if (lines.length === 0) return { state: 'EMPTY', path: transcriptPath, sizeBytes: stat.size };

    let latestValidEntry = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && typeof parsed === 'object') {
          latestValidEntry = parsed;
          break;
        }
      } catch {}
    }

    if (!latestValidEntry) return { state: 'CORRUPTED', path: transcriptPath, sizeBytes: stat.size };

    const lastEvent = latestValidEntry.type || 'unknown';
    const lastStatus = latestValidEntry.status || (lastEvent === 'USER_INPUT' ? 'WAITING_FOR_AGENT' : 'IN_PROGRESS');
    const lastEventTime = latestValidEntry.created_at ? new Date(latestValidEntry.created_at).getTime() : null;
    const lastMessageText = latestValidEntry.content ? String(latestValidEntry.content).slice(0, 150).replace(/\n/g, ' ') : null;
    const idleSeconds = lastEventTime ? Math.max(0, Math.floor((adapter.now() - lastEventTime) / 1000)) : null;
    const isTerminal = latestValidEntry.status === 'DONE' || latestValidEntry.status === 'ERROR';

    return {
      platform: 'agy',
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
    return { platform: 'agy', state: 'ERROR', path: transcriptPath, error: err.message };
  }
}

// Inspect rollout JSONL for Codex session
export function findCodexRollout(sessionId, sessionsDir = CODEX_SESSIONS_DIR, adapter = systemAdapter) {
  if (!isValidSessionId(sessionId)) return { state: 'INVALID_ID', path: null };
  if (!adapter.fs.existsSync(sessionsDir)) return { state: 'NOT_FOUND', path: null };

  let rolloutPath = null;
  // Node native recursive traversal without shell
  function searchDir(dir, depth = 0) {
    if (depth > 5) return;
    try {
      const entries = adapter.fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const isDir = typeof entry === 'object' && entry.isDirectory ? entry.isDirectory() : false;
        const isFile = typeof entry === 'object' && entry.isFile ? entry.isFile() : typeof entry === 'string';
        const name = typeof entry === 'object' && entry.name ? entry.name : String(entry);
        const full = path.join(dir, name);
        if (isDir) {
          searchDir(full, depth + 1);
          if (rolloutPath) return;
        } else if (isFile && name.includes(sessionId) && name.endsWith('.jsonl')) {
          rolloutPath = full;
          return;
        }
      }
    } catch {}
  }

  searchDir(sessionsDir);
  if (!rolloutPath) return { state: 'NOT_FOUND', path: null };

  try {
    const stat = adapter.fs.statSync(rolloutPath);
    const bufferSize = Math.min(stat.size, 32768);
    const fd = adapter.fs.openSync(rolloutPath, 'r');
    const buffer = Buffer.alloc(bufferSize);
    adapter.fs.readSync(fd, buffer, 0, bufferSize, Math.max(0, stat.size - bufferSize));
    adapter.fs.closeSync(fd);

    const lines = buffer.toString('utf8').trim().split('\n').filter(Boolean);
    if (lines.length === 0) return { state: 'EMPTY', path: rolloutPath, sizeBytes: stat.size };

    let lastEvent = null;
    let lastStatus = null;
    let lastEventTime = null;
    let lastMessageText = null;
    let isTerminal = false;

    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && typeof parsed === 'object') {
          if (!lastEvent && parsed.type) {
            lastEvent = parsed.type === 'event_msg' ? (parsed.payload?.type || parsed.type) : parsed.type;
          }
          if (!lastEventTime && parsed.timestamp) {
            lastEventTime = new Date(parsed.timestamp).getTime();
          }
          if (!lastMessageText) {
            const content = parsed.payload?.item?.content || parsed.payload?.content;
            if (Array.isArray(content)) {
              const txt = content.find(c => c.type === 'Text' || c.type === 'text')?.text;
              if (txt) lastMessageText = txt.slice(0, 150).replace(/\n/g, ' ');
            } else if (typeof content === 'string') {
              lastMessageText = content.slice(0, 150).replace(/\n/g, ' ');
            }
          }
          if (lastEvent && lastEventTime) break;
        }
      } catch {}
    }

    if (lastEvent) {
      isTerminal = ['task_complete', 'item_completed', 'turn_aborted'].includes(lastEvent);
      lastStatus = isTerminal ? 'DONE' : 'IN_PROGRESS';
    }

    const idleSeconds = lastEventTime ? Math.max(0, Math.floor((adapter.now() - lastEventTime) / 1000)) : null;

    return {
      platform: 'codex',
      state: 'KNOWN',
      path: rolloutPath,
      sizeBytes: stat.size,
      lastEvent: lastEvent || 'unknown',
      lastStatus: lastStatus || 'unknown',
      isTerminal,
      lastEventTime: lastEventTime ? new Date(lastEventTime).toISOString() : null,
      idleSeconds,
      lastMessageText
    };
  } catch (err) {
    return { platform: 'codex', state: 'ERROR', path: rolloutPath, error: err.message };
  }
}

// Auto-detect session platform
export function detectSession(sessionId, options = {}, adapter = systemAdapter) {
  if (options.agent === 'agy') return 'agy';
  if (options.agent === 'codex') return 'codex';

  const agyPresence = options.agyPresenceDir || AGY_PRESENCE_DIR;
  const codexLock = options.codexLockDir || CODEX_LOCK_DIR;

  const agyLockPath = path.join(agyPresence, `${sessionId}.lock`);
  const codexLockPath = path.join(codexLock, `${sessionId}.lock`);

  if (adapter.fs.existsSync(agyLockPath)) return 'agy';
  if (adapter.fs.existsSync(codexLockPath)) return 'codex';

  // Check transcript/rollout existence
  const agyTranscript = findAgyTranscript(sessionId, options.agyBrainDir || AGY_BRAIN_DIR, adapter);
  if (agyTranscript.state === 'KNOWN') return 'agy';

  const codexRollout = findCodexRollout(sessionId, options.codexSessionsDir || CODEX_SESSIONS_DIR, adapter);
  if (codexRollout.state === 'KNOWN') return 'codex';

  return 'unknown';
}

// Unified fail-closed safety assessment
export function assessSafety(procInfo, logInfo, platform = 'unknown') {
  if (!procInfo || procInfo.state === 'NOT_FOUND') {
    return {
      status: 'UNLOCKED',
      safeToKill: true,
      canForce: false,
      reason: 'No live process is holding the lock.'
    };
  }

  if (procInfo.state === 'UNKNOWN' || procInfo.exists === null) {
    return {
      status: 'UNKNOWN_STATE',
      safeToKill: false,
      canForce: false, // Strict: --force CANNOT bypass unknown observation failures
      reason: `Process observation failed: ${procInfo.error || 'Unable to inspect process details via ps'}. Signals prohibited.`
    };
  }

  if (procInfo.runner === 'ANTIGRAVITY_IDE' || procInfo.runner === 'CHATGPT_GUI') {
    return {
      status: 'GUI_SUPERVISED',
      safeToKill: false,
      canForce: true,
      reason: `Managed by ${procInfo.runner === 'CHATGPT_GUI' ? 'ChatGPT.app' : 'Antigravity IDE'}. Close application window or confirm termination with --force.`
    };
  }

  if (!logInfo || logInfo.state !== 'KNOWN') {
    return {
      status: 'UNKNOWN_STATE',
      safeToKill: false,
      canForce: false, // Strict: --force CANNOT bypass missing/corrupted logs
      reason: `Session log is missing or unreadable (${logInfo?.state || 'NOT_FOUND'}). Cannot verify execution state.`
    };
  }

  const idleSec = logInfo.idleSeconds ?? 0;
  if (logInfo.isTerminal && idleSec >= DEFAULT_IDLE_THRESHOLD_SEC) {
    return {
      status: 'SAFE_IDLE',
      safeToKill: true,
      canForce: false,
      reason: `Turn completed ('${logInfo.lastEvent || logInfo.lastStatus}') and has been idle for ${Math.floor(idleSec / 60)}m ${idleSec % 60}s. Safe for graceful termination.`
    };
  }

  return {
    status: 'IN_FLIGHT',
    safeToKill: false,
    canForce: true,
    reason: `Session may be actively executing (Event: '${logInfo.lastEvent}', Status: '${logInfo.lastStatus}', idle: ${idleSec}s). User confirmation required.`
  };
}

// --- Commands ---

export function cmdList(options = {}, adapter = systemAdapter) {
  const locks = getAllActiveLocks(options, adapter);
  if (locks.error) {
    adapter.error(`Error querying active locks: ${locks.error}`);
    adapter.exit(1);
    return;
  }

  const tmux = getTmuxPanes(adapter);
  const results = [];

  // AGY locks
  for (const [lockPath, holders] of locks.agy.entries()) {
    const sessionId = path.basename(lockPath, '.lock');
    const logInfo = findAgyTranscript(sessionId, options.agyBrainDir || AGY_BRAIN_DIR, adapter);
    for (const h of holders) {
      const proc = getProcessInfo(h.pid, tmux.paneMap, adapter);
      const safety = assessSafety(proc, logInfo, 'agy');
      results.push({
        agent: 'AGY',
        sessionId,
        pid: h.pid,
        command: proc.exists ? proc.command : h.command,
        tty: proc.exists ? proc.tty : '?',
        runner: proc.exists ? proc.runner : 'UNKNOWN',
        tmuxTarget: proc.exists ? proc.tmuxTarget : null,
        idleSeconds: logInfo.state === 'KNOWN' ? logInfo.idleSeconds : null,
        lastStatus: logInfo.state === 'KNOWN' ? (logInfo.lastStatus || logInfo.lastEvent) : 'unknown',
        safetyStatus: safety.status,
        safeToKill: safety.safeToKill
      });
    }
  }

  // Codex locks
  for (const [lockPath, holders] of locks.codex.entries()) {
    const sessionId = path.basename(lockPath, '.lock');
    const logInfo = findCodexRollout(sessionId, options.codexSessionsDir || CODEX_SESSIONS_DIR, adapter);
    for (const h of holders) {
      const proc = getProcessInfo(h.pid, tmux.paneMap, adapter);
      const safety = assessSafety(proc, logInfo, 'codex');
      results.push({
        agent: 'CODEX',
        sessionId,
        pid: h.pid,
        command: proc.exists ? proc.command : h.command,
        tty: proc.exists ? proc.tty : '?',
        runner: proc.exists ? proc.runner : 'UNKNOWN',
        tmuxTarget: proc.exists ? proc.tmuxTarget : null,
        idleSeconds: logInfo.state === 'KNOWN' ? logInfo.idleSeconds : null,
        lastStatus: logInfo.state === 'KNOWN' ? (logInfo.lastStatus || logInfo.lastEvent) : 'unknown',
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
    adapter.log('No locked agent sessions found (Codex / Antigravity).');
    return;
  }

  adapter.log(`\nActive Agent Session Locks (${results.length}):\n`);
  adapter.log('AGENT | SESSION ID                           | PID   | TTY      | RUNNER          | TMUX TARGET            | IDLE    | STATUS  | SAFETY');
  adapter.log('------+--------------------------------------+-------+----------+-----------------+------------------------+---------+---------+------------');
  for (const r of results) {
    const agt = r.agent.padEnd(5);
    const sId = r.sessionId.padEnd(36);
    const pid = String(r.pid).padEnd(5);
    const tty = (r.tty || '?').padEnd(8);
    const runner = r.runner.padEnd(15);
    const tmuxTarget = (r.tmuxTarget || '-').padEnd(22);
    const idle = r.idleSeconds !== null ? `${Math.floor(r.idleSeconds / 60)}m${r.idleSeconds % 60}s`.padEnd(7) : 'N/A    ';
    const status = (r.lastStatus || 'unknown').slice(0, 7).padEnd(7);
    const safety = r.safetyStatus.padEnd(12);
    adapter.log(`${agt} | ${sId} | ${pid} | ${tty} | ${runner} | ${tmuxTarget} | ${idle} | ${status} | ${safety}`);
  }
  adapter.log('');
}

export function cmdInspect(sessionId, options = {}, adapter = systemAdapter) {
  if (!isValidSessionId(sessionId)) {
    adapter.error('Error: Invalid session ID format.');
    adapter.exit(1);
    return;
  }

  const platform = detectSession(sessionId, options, adapter);
  const lockDir = platform === 'agy' ? (options.agyPresenceDir || AGY_PRESENCE_DIR) : (options.codexLockDir || CODEX_LOCK_DIR);
  const lockPath = path.join(lockDir, `${sessionId}.lock`);

  const locks = getActiveLocksForDir(lockDir, adapter);
  if (locks.state === 'UNKNOWN_ERROR') {
    adapter.error(`Error querying active locks: ${locks.error}`);
    adapter.exit(1);
    return;
  }

  const tmux = getTmuxPanes(adapter);
  const holders = locks.lockMap.get(lockPath) || [];
  const holder = holders[0] || null;
  const proc = holder ? getProcessInfo(holder.pid, tmux.paneMap, adapter) : null;

  const logInfo = platform === 'agy'
    ? findAgyTranscript(sessionId, options.agyBrainDir || AGY_BRAIN_DIR, adapter)
    : findCodexRollout(sessionId, options.codexSessionsDir || CODEX_SESSIONS_DIR, adapter);

  const safety = assessSafety(proc, logInfo, platform);

  const report = {
    sessionId,
    platform: platform.toUpperCase(),
    lockPath,
    isLocked: Boolean(holder),
    holder: holder ? {
      pid: holder.pid,
      fd: holder.fd,
      ...proc
    } : null,
    log: logInfo,
    safety,
    resumeCommand: platform === 'agy' ? `agy --conversation ${sessionId}` : `codex resume ${sessionId}`
  };

  if (options.json) {
    adapter.log(JSON.stringify(report, null, 2));
    return;
  }

  adapter.log(`\n=== Inspection Report for Session: ${sessionId} [${platform.toUpperCase()}] ===\n`);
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

  if (logInfo && logInfo.state === 'KNOWN') {
    adapter.log(`\nSession Log: ${logInfo.path} (${(logInfo.sizeBytes / 1024).toFixed(1)} KB)`);
    adapter.log(`Last Status: ${logInfo.lastStatus} (${logInfo.lastEvent}) at ${logInfo.lastEventTime || 'unknown'}`);
    if (logInfo.idleSeconds !== null) {
      adapter.log(`Idle Time:   ${Math.floor(logInfo.idleSeconds / 60)}m ${logInfo.idleSeconds % 60}s`);
    }
    if (logInfo.lastMessageText) {
      adapter.log(`Last Text:   "${logInfo.lastMessageText}..."`);
    }
  } else if (logInfo) {
    adapter.log(`\nSession Log: State [${logInfo.state}] (${logInfo.path || 'none'})`);
  }

  adapter.log(`\nSafety Status: [${safety.status}]`);
  adapter.log(`Assessment:    ${safety.reason}`);
  adapter.log(`Safe to Term:  ${safety.safeToKill ? 'YES (Graceful SIGTERM)' : 'NO / CONFIRMATION REQUIRED'}`);
  adapter.log(`Resume Hint:   ${report.resumeCommand}\n`);
}

export function cmdPlan(sessionId, options = {}, adapter = systemAdapter) {
  if (!isValidSessionId(sessionId)) {
    adapter.error('Error: Invalid session ID format.');
    adapter.exit(1);
    return;
  }

  const platform = detectSession(sessionId, options, adapter);
  const lockDir = platform === 'agy' ? (options.agyPresenceDir || AGY_PRESENCE_DIR) : (options.codexLockDir || CODEX_LOCK_DIR);
  const lockPath = path.join(lockDir, `${sessionId}.lock`);

  const locks = getActiveLocksForDir(lockDir, adapter);
  if (locks.state === 'UNKNOWN_ERROR') {
    adapter.error(`Error querying active locks: ${locks.error}`);
    adapter.exit(1);
    return;
  }

  const tmux = getTmuxPanes(adapter);
  const holders = locks.lockMap.get(lockPath) || [];

  if (holders.length === 0) {
    if (options.json) {
      adapter.log(JSON.stringify({ sessionId, platform: platform.toUpperCase(), status: 'UNLOCKED', action: 'none' }, null, 2));
      return;
    }
    adapter.log(`Session ${sessionId} [${platform.toUpperCase()}] is not locked. No action needed.`);
    return;
  }

  const holder = holders[0];
  const proc = getProcessInfo(holder.pid, tmux.paneMap, adapter);
  const logInfo = platform === 'agy'
    ? findAgyTranscript(sessionId, options.agyBrainDir || AGY_BRAIN_DIR, adapter)
    : findCodexRollout(sessionId, options.codexSessionsDir || CODEX_SESSIONS_DIR, adapter);

  const safety = assessSafety(proc, logInfo, platform);
  const resumeCmd = platform === 'agy' ? `agy --conversation ${sessionId}` : `codex resume ${sessionId}`;

  const plan = {
    sessionId,
    platform: platform.toUpperCase(),
    lockPath,
    targetPid: holder.pid,
    runner: proc.exists ? proc.runner : 'UNKNOWN',
    tmuxTarget: proc.exists ? proc.tmuxTarget : null,
    childPids: proc.exists ? proc.children.map(c => c.pid) : [],
    safetyStatus: safety.status,
    requiresConfirmation: !safety.safeToKill,
    canForce: safety.canForce,
    resumeCommand: resumeCmd,
    steps: [
      `1. Pre-signal Verification: Re-verify PID ${holder.pid} holds ${lockPath} and verify process identity (start time & binary)`,
      `2. Send SIGTERM to PID ${holder.pid} (graceful exit, releasing locks and SQLite WAL buffers)`,
      `3. Wait grace period for orderly shutdown`,
      proc.exists && proc.children.length ? `4. Re-verify identity and terminate lingering child processes: ${proc.children.map(c => c.pid).join(', ')}` : null,
      `5. Re-verify lock release via lsof`,
      `6. Confirm resume readiness: '${resumeCmd}'`
    ].filter(Boolean)
  };

  if (options.json) {
    adapter.log(JSON.stringify(plan, null, 2));
    return;
  }

  adapter.log(`\n=== Proposed Unlock Plan for Session: ${sessionId} [${plan.platform}] ===\n`);
  adapter.log(`Target Process: PID ${plan.targetPid} (${proc.exists ? proc.command : 'agent'}) on ${proc.exists ? proc.tty : '?'}`);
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

  let timeoutSec = 3;
  if (options.timeout !== undefined) {
    timeoutSec = parseInt(options.timeout, 10);
    if (isNaN(timeoutSec) || timeoutSec <= 0 || timeoutSec > 300) {
      adapter.error('Error: --timeout must be a positive integer between 1 and 300 seconds.');
      adapter.exit(1);
      return;
    }
  }

  const platform = detectSession(sessionId, options, adapter);
  const lockDir = platform === 'agy' ? (options.agyPresenceDir || AGY_PRESENCE_DIR) : (options.codexLockDir || CODEX_LOCK_DIR);
  const lockPath = path.join(lockDir, `${sessionId}.lock`);

  const initialLocks = getActiveLocksForDir(lockDir, adapter);
  if (initialLocks.state === 'UNKNOWN_ERROR') {
    adapter.error(`[ABORTED] Fail-Closed: Cannot query lock status: ${initialLocks.error}`);
    adapter.exit(1);
    return;
  }

  const holders = initialLocks.lockMap.get(lockPath) || [];
  if (holders.length === 0) {
    adapter.log(`Session ${sessionId} [${platform.toUpperCase()}] is already unlocked.`);
    return;
  }

  const holder = holders[0];
  const proc = getProcessInfo(holder.pid, null, adapter);
  const logInfo = platform === 'agy'
    ? findAgyTranscript(sessionId, options.agyBrainDir || AGY_BRAIN_DIR, adapter)
    : findCodexRollout(sessionId, options.codexSessionsDir || CODEX_SESSIONS_DIR, adapter);

  const safety = assessSafety(proc, logInfo, platform);
  const resumeCmd = platform === 'agy' ? `agy --conversation ${sessionId}` : `codex resume ${sessionId}`;

  // Strict Fail-Closed Check 1: UNKNOWN_STATE can NEVER be bypassed by --force
  if (safety.status === 'UNKNOWN_STATE') {
    adapter.error(`\n[ABORTED] Fail-Closed: Safety assessment returned [UNKNOWN_STATE]: ${safety.reason}`);
    adapter.error(`Automated termination is prohibited when system state is unverifiable.`);
    adapter.error(`Note: --force cannot override observation failures.`);
    adapter.exit(1);
    return;
  }

  // Strict Fail-Closed Check 2: Confirmation required for active or GUI sessions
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

  // Pre-signal Verification Gate
  const precheckLocks = getActiveLocksForDir(lockDir, adapter);
  const precheckHolders = precheckLocks.lockMap.get(lockPath) || [];
  if (!precheckHolders.some(h => h.pid === holder.pid)) {
    adapter.error(`[ABORTED] Lock ownership changed immediately prior to signal. Target PID ${holder.pid} no longer holds lock.`);
    adapter.exit(1);
    return;
  }

  const liveProc = getProcessInfo(holder.pid, null, adapter);
  if (!liveProc.exists || liveProc.pid !== holder.pid || liveProc.startTime !== proc.startTime || liveProc.command !== proc.command) {
    adapter.error(`[ABORTED] Process identity drift detected for PID ${holder.pid}. Start time or command changed, or process died.`);
    adapter.exit(1);
    return;
  }

  adapter.log(`\nInitiating graceful unlock for ${platform.toUpperCase()} session ${sessionId}...`);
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

  // Step 3: Check children & clean up
  if (proc.children && proc.children.length > 0) {
    for (const child of proc.children) {
      if (!child.startTime || child.ppid !== holder.pid) {
        adapter.warn(`[WARNING] Skipped child PID ${child.pid}: initial identity could not be verified.`);
        continue;
      }
      const liveChild = getProcessInfo(child.pid, new Map(), adapter);
      const parentMatches = liveChild.ppid === child.ppid ||
        (liveChild.ppid === 1 && checkParentLiveness(holder.pid, adapter).dead);
      if (!liveChild.exists || liveChild.pid !== child.pid ||
          liveChild.startTime !== child.startTime || liveChild.command !== child.command ||
          !parentMatches ||
          liveChild.stat.startsWith('Z')) {
        adapter.warn(`[WARNING] Skipped child PID ${child.pid}: identity changed or could not be verified.`);
        continue;
      }
      try {
        adapter.kill(child.pid, 'SIGTERM');
        adapter.log(`-> Cleaned child process PID ${child.pid}`);
      } catch {}
    }
  }

  // Step 4: Fallback SIGKILL if forced and still alive
  if (isAlive) {
    if (options.force) {
      const killProc = getProcessInfo(holder.pid, null, adapter);
      if (killProc.exists && killProc.pid === holder.pid && killProc.startTime === proc.startTime && killProc.command === proc.command) {
        adapter.log(`-> Process did not exit within ${timeoutSec}s. Sending SIGKILL (--force)...`);
        try {
          adapter.kill(holder.pid, 'SIGKILL');
        } catch (err) {
          adapter.error(`Failed to send SIGKILL: ${err.message}`);
        }
      } else {
        adapter.warn(`[WARNING] PID ${holder.pid} replaced or missing prior to SIGKILL. Aborted.`);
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
    adapter.log(`\n[SUCCESS] Session ${sessionId} [${platform.toUpperCase()}] is now unlocked!`);
    adapter.log(`To resume, run:\n  ${resumeCmd}\n`);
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

    const isHelper = cmd.includes('agy --dangerously-skip-permissions') ||
                     cmd.includes('agy models') ||
                     cmd.includes('antigravity_helper') ||
                     cmd.includes('codex-code-mode-host') ||
                     cmd.includes('@oai/cua-repl') ||
                     cmd.includes('node_repl') ||
                     cmd.includes('@playwright/mcp');

    if (isHelper) {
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
    adapter.log('No orphaned agent helper processes found.');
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

  adapter.log(`\nFound ${provenOrphans.length} proven orphaned agent process(es):`);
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
agent-session-unlock - Safe inspection, planning, and unlocking for Antigravity & Codex sessions

Usage:
  unlock.mjs list [--agent <agy|codex|all>] [--json]
  unlock.mjs inspect <session-id> [--agent <agy|codex>] [--json]
  unlock.mjs plan <session-id> [--agent <agy|codex>] [--json]
  unlock.mjs unlock <session-id> [--agent <agy|codex>] [--force] [--timeout <sec>] [--dry-run]
  unlock.mjs clean-orphans [--dry-run] [--json]

Subcommands:
  list             List all currently locked sessions with owner PIDs, tmux coordinates, and safety state
  inspect <id>     Deep inspection of a session's lock, process tree, tmux window, and log state
  plan <id>        Formulate a structured unlock plan without modifying any process
  unlock <id>      Gracefully terminate the locking process, clean children, and release lock
  clean-orphans    Detect and terminate proven helper processes with dead parents (ESRCH)

Options:
  --agent <name>   Target agent platform ('agy', 'codex', or 'all'; auto-detected if omitted)
  --json           Output structured JSON
  --force          Allow terminating in-flight or GUI supervisor processes / fallback to SIGKILL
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
    timeout: subArgs.find((_, i) => subArgs[i - 1] === '--timeout'),
    agent: subArgs.find((_, i) => subArgs[i - 1] === '--agent')
  };

  const positional = subArgs.filter(a => !a.startsWith('--') &&
    (!flags.timeout || a !== flags.timeout) &&
    (!flags.agent || a !== flags.agent));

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

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return fileURLToPath(import.meta.url) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
  }
}

if (isDirectInvocation()) {
  main(process.argv.slice(2), systemAdapter);
}
