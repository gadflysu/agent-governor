#!/usr/bin/env node

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_STOP_AT_REMAINING = 3;
const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_GRACE_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_MAX_FRAME_BYTES = 1_048_576;
const DEFAULT_MAX_BUFFER_BYTES = 4 * 1_048_576;
const DEFAULT_MAX_STDERR_BYTES = 8_192;
const DEFAULT_STALE_LOCK_MS = 5 * 60_000;
const DEFAULT_SESSION_STALE_MS = 24 * 60 * 60_000;
const MAX_IDENTITY_LENGTH = 256;
const MAX_SESSION_RECORDS = 16;
const SAFE_PLAN_TYPES = new Set(["free", "plus", "pro", "team", "enterprise", "business", "unknown"]);
const SAFE_WINDOW_NAMES = new Set(["primary", "secondary", "weekly"]);
const SAFE_REACHED_TYPES = new Set(["primary", "secondary", "weekly"]);

export class QuotaGuardError extends Error {
  constructor(code, message = code, cause) {
    super(message);
    this.name = "QuotaGuardError";
    this.code = code;
    if (cause) this.cause = cause;
  }
}

function safeError(code, cause) {
  const error = new QuotaGuardError(code);
  if (cause && typeof cause === "object" && cause.code === code) return cause;
  return error;
}

function appServerCloseError(stderr) {
  const stateRuntimeFailure = /failed to initialize (?:sqlite )?state runtime/i.test(stderr);
  const permissionFailure = /operation not permitted|permission denied|read-only file system|\bEACCES\b|\bEPERM\b/i.test(stderr);
  return safeError(stateRuntimeFailure && permissionFailure ? "APP_SERVER_PERMISSION_REQUIRED" : "QUERY_FAILED");
}

function requiresHostPermission(observation) {
  return observation?.diagnostics?.includes("APP_SERVER_PERMISSION_REQUIRED") === true;
}

async function sleepWithSignal(milliseconds, sleep, signal) {
  if (!sleep && !signal) { await new Promise((resolve) => setTimeout(resolve, milliseconds)); return true; }
  if (!sleep && signal) {
    if (signal.aborted) return false;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(true); }, milliseconds);
      const abort = () => { clearTimeout(timer); resolve(false); };
      signal.addEventListener("abort", abort, { once: true });
    });
  }
  if (!signal) { await sleep(milliseconds); return true; }
  if (signal.aborted) return false;
  let abort;
  const interrupted = new Promise((resolve) => { abort = () => resolve(false); signal.addEventListener("abort", abort, { once: true }); });
  const completed = Promise.resolve(sleep(milliseconds)).then(() => true);
  const result = await Promise.race([completed, interrupted]);
  signal.removeEventListener("abort", abort);
  return result;
}

function requeryDelay(options, attempt) {
  if (options.requeryBackoff?.length) return options.requeryBackoff[Math.min(attempt, options.requeryBackoff.length - 1)];
  if (options.retryBaseMs !== undefined) return Math.min(options.retryMaxMs ?? 2_000, options.retryBaseMs * 2 ** attempt);
  return [1_000, 2_000, 4_000, 8_000, 10_000][Math.min(attempt, 4)];
}

function numericPercent(value, name) {
  if (typeof value !== "string" || !/^(?:[1-9]|[1-9][0-9])%?$/.test(value)) {
    throw new QuotaGuardError("INVALID_THRESHOLD", `${name} must be an integer from 1 through 99`);
  }
  return Number(value.replace(/%$/, ""));
}

export function parsePolicy(args = []) {
  let stopAtRemaining;
  let allowUse;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const equals = /^(--stop-at-remaining|--allow-use)=(.*)$/.exec(argument);
    if (equals) {
      const name = equals[1];
      const value = numericPercent(equals[2], name);
      if (name === "--stop-at-remaining") {
        if (stopAtRemaining !== undefined) throw new QuotaGuardError("INVALID_THRESHOLD", "duplicate threshold");
        stopAtRemaining = value;
      } else {
        if (allowUse !== undefined) throw new QuotaGuardError("INVALID_THRESHOLD", "duplicate allowance");
        allowUse = value;
      }
      continue;
    }
    if (argument === "--stop-at-remaining" || argument === "--allow-use") {
      if (index + 1 >= args.length || args[index + 1].startsWith("--")) {
        throw new QuotaGuardError("INVALID_THRESHOLD", `${argument} requires a value`);
      }
      const value = numericPercent(args[++index], argument);
      if (argument === "--stop-at-remaining") {
        if (stopAtRemaining !== undefined) throw new QuotaGuardError("INVALID_THRESHOLD", "duplicate threshold");
        stopAtRemaining = value;
      } else {
        if (allowUse !== undefined) throw new QuotaGuardError("INVALID_THRESHOLD", "duplicate allowance");
        allowUse = value;
      }
    }
  }
  if (stopAtRemaining !== undefined && allowUse !== undefined) {
    throw new QuotaGuardError("INVALID_THRESHOLD", "threshold policies conflict");
  }
  if (allowUse !== undefined) {
    return { kind: "remaining", stopAtRemaining: 100 - allowUse, allowUse };
  }
  return { kind: "remaining", stopAtRemaining: stopAtRemaining ?? DEFAULT_STOP_AT_REMAINING };
}

function finiteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

function asTimestamp(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value > 10_000_000_000 ? value : value * 1000;
  if (typeof value === "string" && value.trim() !== "") {
    const number = Number(value);
    if (Number.isFinite(number)) return number > 10_000_000_000 ? number : number * 1000;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function getFirst(object, names) {
  if (!object || typeof object !== "object") return undefined;
  for (const name of names) if (Object.prototype.hasOwnProperty.call(object, name)) return object[name];
  return undefined;
}

function windowEntries(rateLimits) {
  if (!rateLimits || typeof rateLimits !== "object") return [];
  const entries = [];
  if (Array.isArray(rateLimits)) {
    for (const [index, value] of rateLimits.entries()) {
      if (value && typeof value === "object") entries.push([value.name ?? `window-${index + 1}`, value]);
    }
    return entries;
  }
  for (const [name, value] of Object.entries(rateLimits)) {
    if (value && typeof value === "object" && !Array.isArray(value)
        && (/^(primary|secondary|weekly)$/i.test(name)
          || ["windowDurationMins", "usedPercent", "remainingPercent", "resetsAt", "resetAt"].some((field) => field in value))) {
      entries.push([name, value]);
    }
  }
  if (Array.isArray(rateLimits.windows)) {
    for (const [index, value] of rateLimits.windows.entries()) {
      if (value && typeof value === "object") entries.push([value.name ?? `window-${index + 1}`, value]);
    }
  }
  return entries;
}

function extractRateLimits(payload) {
  if (!payload || typeof payload !== "object") return null;
  const result = payload.result && typeof payload.result === "object" ? payload.result : payload;
  return result.rateLimitsByLimitId?.codex ?? result.rateLimits ?? result.rate_limits ?? result.quota ?? result;
}

function canonicalWindowName(name, source, index) {
  const duration = finiteNumber(source?.windowDurationMins);
  if (duration === 300) return "primary";
  if (duration === 10080) return "secondary";
  const candidate = String(name).toLowerCase();
  return SAFE_WINDOW_NAMES.has(candidate) ? candidate : `window-${index + 1}`;
}

export function normalizeQuota(payload, options = {}) {
  const now = options.now ?? Date.now();
  const policy = options.policy ?? parsePolicy([]);
  const rateLimits = extractRateLimits(payload);
  if (!rateLimits || typeof rateLimits !== "object") {
    return { ok: false, checkedAt: now, plan: null, windows: [], blocked: true, diagnostics: ["QUOTA_UNKNOWN"] };
  }
  const result = payload.result && typeof payload.result === "object" ? payload.result : payload;
  const reachedType = getFirst(rateLimits, ["rateLimitReachedType", "rate_limit_reached_type"]);
  const spendControlReached = rateLimits.spendControlReached === true || rateLimits.spend_control_reached === true;
  const topLevelSpendControl = result.spendControl === true || result.spend_control === true || result.blocked === true || spendControlReached;
  const safeReachedType = typeof reachedType === "string" && SAFE_REACHED_TYPES.has(reachedType.toLowerCase()) ? reachedType.toLowerCase() : null;
  const windows = [];
  for (const [index, [name, source]] of windowEntries(rateLimits).entries()) {
    const used = finiteNumber(getFirst(source, ["usedPercent", "used_percent", "utilizationPercent", "utilization"]));
    let remaining = finiteNumber(getFirst(source, ["remainingPercent", "remaining_percent"]));
    if (remaining === null && used !== null) remaining = 100 - used;
    if (remaining !== null && (remaining < 0 || remaining > 100)) remaining = null;
    const resetAt = asTimestamp(getFirst(source, ["resetAt", "reset_at", "resetTime", "reset_time", "resetsAt"]));
    const exhausted = source.exhausted === true || source.exhausted === "true" || source.isExhausted === true || source.limitReached === true || source.status === "exhausted";
    const spendControl = source.spendControl === true || source.spend_control === true || source.status === "blocked";
    const canonicalName = canonicalWindowName(name, source, index);
    const reachedWindow = safeReachedType !== null
      && (/secondary|weekly/i.test(safeReachedType) ? /secondary|weekly/i.test(canonicalName) : /primary/i.test(canonicalName));
    const blocking = exhausted || spendControl || remaining === null || remaining <= policy.stopAtRemaining || reachedWindow;
    windows.push({
      name: canonicalName,
      windowDurationMins: finiteNumber(source.windowDurationMins),
      remainingPercent: remaining,
      resetAt,
      blocking,
      diagnosticCode: exhausted || reachedWindow ? "QUOTA_EXHAUSTED" : spendControl ? "QUOTA_SPEND_CONTROL" : remaining === null ? "QUOTA_UNKNOWN" : remaining <= policy.stopAtRemaining ? "QUOTA_THRESHOLD" : null,
    });
  }
  if (topLevelSpendControl) {
    windows.push({ name: "account", remainingPercent: null, resetAt: null, blocking: true, diagnosticCode: "QUOTA_SPEND_CONTROL" });
  }
  if (safeReachedType !== null && !windows.some((window) => window.diagnosticCode === "QUOTA_EXHAUSTED")) {
    windows.push({ name: "rate-limit", remainingPercent: null, resetAt: null, blocking: true, diagnosticCode: "QUOTA_EXHAUSTED" });
  }
  if (windows.length === 0) {
    return { ok: false, checkedAt: now, plan: null, windows: [], blocked: true, diagnostics: ["QUOTA_UNKNOWN"] };
  }
  const diagnostics = [...new Set(windows.filter((window) => window.diagnosticCode).map((window) => window.diagnosticCode))];
  const planValue = getFirst(rateLimits, ["planType", "plan_type"]) ?? result.plan;
  const plan = typeof planValue === "string" && SAFE_PLAN_TYPES.has(planValue.toLowerCase()) ? planValue.toLowerCase() : null;
  const primary = windows.find((window) => window.windowDurationMins === 300 || window.name === "primary");
  const weekly = windows.find((window) => window.windowDurationMins === 10080 || /secondary|weekly/i.test(window.name));
  return {
    ok: true,
    checkedAt: now,
    plan,
    rateLimitReachedType: safeReachedType,
    spendControlReached,
    remainingPercent: primary?.remainingPercent ?? null,
    resetsAt: primary?.resetAt ?? null,
    weeklyRemainingPercent: weekly?.remainingPercent ?? null,
    weeklyResetsAt: weekly?.resetAt ?? null,
    windows,
    blocked: windows.some((window) => window.blocking),
    diagnostics,
  };
}

export class JsonRpcFrameParser {
  constructor(options = {}) {
    this.buffer = Buffer.alloc(0);
    this.frames = [];
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  }

  push(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    this.buffer = Buffer.concat([this.buffer, incoming]);
    if (this.buffer.byteLength > this.maxBufferBytes) throw safeError("FRAME_TOO_LARGE");
    for (;;) {
      const headerEnd = this.buffer.indexOf(Buffer.from("\r\n\r\n"));
      if (headerEnd >= 0) {
        const headers = this.buffer.subarray(0, headerEnd).toString("utf8").split("\r\n");
        const lengthHeader = headers.find((line) => /^content-length\s*:/i.test(line));
        if (!lengthHeader) throw safeError("MALFORMED_FRAME");
        const length = Number(lengthHeader.replace(/^content-length\s*:/i, "").trim());
        if (!Number.isInteger(length) || length < 0 || length > this.maxFrameBytes) throw safeError("MALFORMED_FRAME");
        const bodyStart = headerEnd + 4;
        if (this.buffer.byteLength - bodyStart < length) break;
        const body = this.buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
        this.buffer = this.buffer.subarray(bodyStart + length);
        try { this.frames.push(JSON.parse(body)); } catch { throw safeError("MALFORMED_FRAME"); }
        continue;
      }
      const newline = this.buffer.indexOf(0x0a);
      if (newline < 0) break;
      if (newline > this.maxFrameBytes) throw safeError("FRAME_TOO_LARGE");
      const line = this.buffer.subarray(0, newline).toString("utf8").replace(/\r$/, "").trim();
      this.buffer = this.buffer.subarray(newline + 1);
      if (!line) continue;
      try { this.frames.push(JSON.parse(line)); } catch { throw safeError("MALFORMED_FRAME"); }
    }
    const partialHeader = /content-length\s*:/i.test(this.buffer.toString("utf8"));
    if (partialHeader && this.buffer.byteLength > this.maxFrameBytes + 256) throw safeError("FRAME_TOO_LARGE");
    if (!partialHeader && this.buffer.byteLength > this.maxFrameBytes) throw safeError("FRAME_TOO_LARGE");
    return this.take();
  }

  take() {
    const frames = this.frames;
    this.frames = [];
    return frames;
  }

  end() {
    if (this.buffer.toString("utf8").trim() !== "") throw safeError("MALFORMED_FRAME");
    return this.take();
  }
}

function rpcFrame(request) {
  const body = JSON.stringify(request);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

function rpcLine(request) {
  return `${JSON.stringify(request)}\n`;
}

export function createAppServerTransport(options = {}) {
  const command = options.command ?? "codex";
  const commandArgs = options.commandArgs ?? ["app-server", "--stdio"];
  const spawnImpl = options.spawn ?? spawn;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return ({ signal } = {}) => new Promise((resolve, reject) => {
    const child = spawnImpl(command, commandArgs, { stdio: ["pipe", "pipe", "pipe"] });
    const parser = new JsonRpcFrameParser(options);
    let settled = false;
    let sentRateLimitsRequest = false;
    let stderr = Buffer.alloc(0);
    let timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
      if (!child.killed) child.kill();
    };
    timer = setTimeout(() => finish(safeError("QUERY_TIMEOUT")), timeoutMs);
    const abort = () => finish(safeError("QUERY_ABORTED"));
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout?.on("data", (chunk) => {
      try {
        for (const message of parser.push(chunk)) {
          if (message && message.id === 1) {
            if (message.error) finish(safeError("INITIALIZE_FAILED"));
            else {
              try {
                child.stdin.write(rpcLine({ jsonrpc: "2.0", method: "initialized", params: {} }));
                child.stdin.write(rpcLine({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: {} }));
                sentRateLimitsRequest = true;
              } catch (error) { finish(safeError("APP_SERVER_UNAVAILABLE", error)); }
            }
          } else if (message && message.id === 2 && sentRateLimitsRequest) {
            if (message.error) finish(safeError("QUERY_FAILED"));
            else finish(null, message.result);
          }
        }
      } catch (error) { finish(error.code ? error : safeError("MALFORMED_FRAME")); }
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.byteLength >= (options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES)) return;
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const remaining = (options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES) - stderr.byteLength;
      stderr = Buffer.concat([stderr, incoming.subarray(0, remaining)]);
    });
    child.on("error", (error) => finish(safeError("APP_SERVER_UNAVAILABLE", error)));
    child.on("close", () => { if (!settled) finish(appServerCloseError(stderr.toString("utf8"))); });
    try {
      child.stdin.write(rpcLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "codex-quota-guard", version: "0.1.0" } } }));
    } catch (error) { finish(safeError("APP_SERVER_UNAVAILABLE", error)); }
  });
}

function retryDelay(attempt, options) {
  const base = options.retryBaseMs ?? 100;
  const cap = options.retryMaxMs ?? 2_000;
  return Math.min(cap, base * 2 ** attempt);
}

export async function readQuota(options = {}) {
  const transport = options.transport ?? createAppServerTransport(options);
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  let lastError;
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    if (options.signal?.aborted) return { ok: false, checkedAt: options.now?.() ?? Date.now(), plan: null, windows: [], blocked: true, diagnostics: ["QUERY_ABORTED"] };
    try {
      const payload = await transport({ signal: options.signal });
      return normalizeQuota(payload, { now: options.now?.() ?? Date.now(), policy: options.policy });
    } catch (error) {
      lastError = error;
      if (error?.code === "APP_SERVER_PERMISSION_REQUIRED") break;
      if (attempt + 1 < maxRetries) await sleep(retryDelay(attempt, options));
    }
  }
  return { ok: false, checkedAt: options.now?.() ?? Date.now(), plan: null, windows: [], blocked: true, diagnostics: [lastError?.code ?? "QUERY_FAILED"] };
}

export function adaptivePollDelay(observation, options = {}) {
  const base = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  if (!observation?.ok || observation.blocked) return Math.min(options.retryMaxMs ?? 2_000, Math.max(250, Math.floor(base / 4)));
  const nearest = observation.windows.reduce((minimum, window) => {
    if (window.remainingPercent === null) return minimum;
    return Math.min(minimum, window.remainingPercent);
  }, 100);
  if (nearest <= 10) return Math.max(250, Math.floor(base / 4));
  if (nearest <= 25) return Math.max(500, Math.floor(base / 2));
  return base;
}

function defaultStateDir() {
  const stateHome = process.env.XDG_STATE_HOME;
  return stateHome && isAbsolute(stateHome) ? join(stateHome, "codex-quota-guard") : join(homedir(), ".local", "state", "codex-quota-guard");
}

export class AtomicStateStore {
  constructor(file = join(defaultStateDir(), "state.json"), fsImpl = fs) { this.file = file; this.fs = fsImpl; }
  async read() {
    try { return JSON.parse(await this.fs.readFile(this.file, "utf8")); }
    catch (error) { if (error.code === "ENOENT" || error instanceof SyntaxError) return null; throw safeError("STATE_UNAVAILABLE"); }
  }
  async write(value) {
    await this.fs.mkdir(dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try { await this.fs.writeFile(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600 }); await this.fs.rename(temporary, this.file); }
    catch (error) { try { await this.fs.unlink(temporary); } catch {} throw safeError("STATE_UNAVAILABLE"); }
  }
}

function sessionMap(state) {
  const sessions = state?.sessions && typeof state.sessions === "object" && !Array.isArray(state.sessions)
    ? { ...state.sessions } : {};
  // Read old state written by the single-session implementation and migrate it
  // on the next activation/deactivation without dropping the boundary state.
  if (state?.session && typeof state.session.id === "string" && !sessions[state.session.id]) sessions[state.session.id] = state.session;
  return sessions;
}

function pruneSessions(sessions, now, staleMs) {
  for (const [id, session] of Object.entries(sessions)) {
    const activatedAt = Number(session?.activatedAt);
    if (!/^[A-Za-z0-9._:-]{1,256}$/.test(id) || !Number.isFinite(activatedAt) || now - activatedAt > staleMs) delete sessions[id];
  }
  const ids = Object.keys(sessions);
  ids.sort((left, right) => Number(sessions[right].lastSeenAt ?? sessions[right].activatedAt) - Number(sessions[left].lastSeenAt ?? sessions[left].activatedAt));
  for (const id of ids.slice(MAX_SESSION_RECORDS)) delete sessions[id];
  return sessions;
}

function identityFrom(value, environment = process.env) {
  const explicit = typeof value === "string" ? value.trim() : value?.identity ?? value?.sessionId ?? value?.session_id ?? value?.threadId ?? value?.thread_id;
  const session = typeof value === "object" && value ? value.sessionId ?? value.session_id : null;
  const thread = typeof value === "object" && value ? value.threadId ?? value.thread_id : null;
  const candidates = [explicit, session, thread].filter((item) => typeof item === "string" && item.trim() !== "");
  if (candidates.length === 0 && environment) {
    for (const key of ["CODEX_SESSION_ID", "CODEX_THREAD_ID"]) {
      if (typeof environment[key] === "string" && environment[key].trim() !== "") candidates.push(environment[key]);
    }
  }
  const unique = [...new Set(candidates.map((item) => item.trim()))];
  if (unique.length !== 1 || unique[0].length > MAX_IDENTITY_LENGTH || !/^[A-Za-z0-9._:-]+$/.test(unique[0])) {
    throw new QuotaGuardError("INVALID_SESSION_ID", "session identity is missing or ambiguous");
  }
  return unique[0];
}

export async function getActiveSession(options = {}) {
  const store = options.store ?? new AtomicStateStore(options.stateFile);
  const state = await store.read();
  const now = options.now?.() ?? Date.now();
  const sessions = pruneSessions(sessionMap(state), now, options.sessionStaleMs ?? DEFAULT_SESSION_STALE_MS);
  const id = options.identity ?? null;
  if (id) {
    const session = sessions[id];
    if (!session) return null;
    const activatedAt = Number(session.activatedAt);
    return { id, policy: session.policy, activatedAt, lastSeenAt: Number(session.lastSeenAt) || activatedAt };
  }
  const active = Object.values(sessions).map((session) => ({ id: session.id, policy: session.policy, activatedAt: Number(session.activatedAt), lastSeenAt: Number(session.lastSeenAt) || Number(session.activatedAt) }));
  return active.length === 0 ? null : active.length === 1 ? active[0] : active;
}

export async function isSessionActive(value, options = {}) {
  let id;
  try { id = identityFrom(value, options.environment ?? process.env); } catch { return { active: false, diagnostics: ["INVALID_SESSION_ID"] }; }
  const session = await getActiveSession({ ...options, identity: id });
  return session && session.id === id ? { active: true, session, policy: session.policy } : { active: false, diagnostics: ["SESSION_NOT_ACTIVE"] };
}

async function updateSession(value, options, active) {
  const store = options.store ?? new AtomicStateStore(options.stateFile);
  const lock = options.lock ?? new GuardLock(options.lockDirectory);
  const id = identityFrom(value, options.environment ?? process.env);
  if (!(await lock.acquire())) throw new QuotaGuardError("LOCK_BUSY");
  try {
    const state = (await store.read()) ?? {};
    const clock = options.clock ?? (() => Date.now());
    const timestamp = clock();
    const sessions = pruneSessions(sessionMap(state), timestamp, options.sessionStaleMs ?? DEFAULT_SESSION_STALE_MS);
    if (active) {
      const policy = options.policy ?? parsePolicy(options.policyArgs ?? []);
      sessions[id] = { id, policy, activatedAt: timestamp, lastSeenAt: timestamp };
      pruneSessions(sessions, timestamp, options.sessionStaleMs ?? DEFAULT_SESSION_STALE_MS);
      const next = { ...state, sessions };
      delete next.session;
      await store.write(next);
      return { active: true, id, policy };
    }
    delete sessions[id];
    const next = { ...state, sessions };
    delete next.session;
    await store.write(next);
    return { active: false, id };
  } finally { await lock.release(); }
}

export function activateSession(value, options = {}) { return updateSession(value, options, true); }
export function deactivateSession(value, options = {}) { return updateSession(value, options, false); }
export const checkSessionActive = isSessionActive;
export const readSession = getActiveSession;

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readProcessStartTime(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (typeof options.readProcessStartTime === "function") {
    const value = options.readProcessStartTime(pid);
    return typeof value === "string" && value.trim() !== "" ? value.trim().replace(/\s+/g, " ") : null;
  }
  try {
    const output = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const normalized = output.trim().replace(/\s+/g, " ");
    return normalized || null;
  } catch {
    return null;
  }
}

function waiterIsLive(waiter, options = {}) {
  if (!waiter || !pidIsAlive(waiter.pid)) return false;
  if (typeof waiter.startTime === "string" && waiter.startTime !== "") {
    const currentStartTime = readProcessStartTime(waiter.pid, options);
    // Reclaim only when process identity is affirmatively proven to differ;
    // restricted sandboxes may block `ps`, in which case fall back to kill(pid, 0).
    if (currentStartTime !== null && currentStartTime !== waiter.startTime) return false;
  }
  return true;
}

export class GuardLock {
  constructor(directory = join(defaultStateDir(), "lock"), options = {}) {
    this.directory = directory;
    this.fs = options.fs ?? fs;
    this.clock = options.clock ?? (() => Date.now());
    this.staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    this.owned = false;
  }
  async acquire() {
    await this.fs.mkdir(dirname(this.directory), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.fs.mkdir(this.directory);
        await this.fs.writeFile(join(this.directory, "owner.json"), JSON.stringify({ pid: process.pid, acquiredAt: this.clock(), token: randomUUID() }), { mode: 0o600 });
        this.owned = true;
        return true;
      } catch (error) {
        if (error.code !== "EEXIST") throw safeError("LOCK_UNAVAILABLE");
        let owner;
        try { owner = JSON.parse(await this.fs.readFile(join(this.directory, "owner.json"), "utf8")); } catch { owner = null; }
        let missingOwnerIsStale = false;
        if (!owner) {
          try {
            const stat = await this.fs.stat(this.directory);
            missingOwnerIsStale = this.clock() - stat.mtimeMs > this.staleLockMs;
          } catch { missingOwnerIsStale = false; }
        }
        const acquiredAt = Number(owner?.acquiredAt);
        const stale = missingOwnerIsStale || Boolean(owner && (!pidIsAlive(owner.pid) || !Number.isFinite(acquiredAt) || this.clock() - acquiredAt > this.staleLockMs));
        if (!stale) return false;
        try { await this.fs.rm(this.directory, { recursive: true, force: true }); } catch { return false; }
      }
    }
    return false;
  }
  async release() {
    if (!this.owned) return;
    this.owned = false;
    try { await this.fs.rm(this.directory, { recursive: true, force: true }); } catch {}
  }
}

export async function claimBoundary(observation, options = {}) {
  const store = options.store ?? new AtomicStateStore(options.stateFile);
  const lock = options.lock ?? new GuardLock(options.lockDirectory);
  const acquired = await lock.acquire();
  if (!acquired) return { winner: false, state: await store.read() };
  try {
    const current = await store.read();
    const clock = options.clock ?? (() => Date.now());
    const stateIsFresh = current?.active && current.kind === "boundary"
      && !current.finishedAt
      && Number.isFinite(Number(current.triggeredAt))
      && clock() - Number(current.triggeredAt) >= 0
      && clock() - Number(current.triggeredAt) <= (options.staleStateMs ?? DEFAULT_STALE_LOCK_MS);
    if (stateIsFresh) return { winner: false, state: current };
    const state = { ...(current ?? {}), active: true, kind: "boundary", triggeredAt: clock(), finishedAt: null, diagnostics: observation?.diagnostics ?? ["QUOTA_UNKNOWN"], observation };
    await store.write(state);
    return { winner: true, state };
  } finally { await lock.release(); }
}

export async function claimWaiter(options = {}) {
  const store = options.store ?? new AtomicStateStore(options.stateFile);
  const lock = options.lock ?? new GuardLock(options.lockDirectory);
  if (!(await lock.acquire())) return { winner: false, state: await store.read() };
  try {
    const current = await store.read();
    const clock = options.clock ?? (() => Date.now());
    const currentFresh = current?.active && current.kind === "boundary" && !current.finishedAt
      && Number.isFinite(Number(current.triggeredAt))
      && clock() - Number(current.triggeredAt) >= 0
      && clock() - Number(current.triggeredAt) <= (options.staleStateMs ?? DEFAULT_STALE_LOCK_MS);
    if (!currentFresh && !options.observation) return { winner: false, state: current };
    const base = currentFresh ? current : { ...(current ?? {}), active: true, kind: "boundary", triggeredAt: clock(), finishedAt: null, diagnostics: options.observation?.diagnostics ?? ["QUOTA_UNKNOWN"], observation: options.observation };
    // Reset waits can span hours or days; a live owner must not expire by age.
    if (waiterIsLive(base.waiter, options)) return { winner: false, state: base };
    const ownershipToken = randomUUID();
    const startTime = readProcessStartTime(process.pid, options);
    const state = {
      ...base,
      waiter: {
        pid: process.pid,
        claimedAt: clock(),
        ownershipToken,
        ...(startTime ? { startTime } : {}),
      },
    };
    await store.write(state);
    return { winner: true, ownershipToken, state };
  } finally { await lock.release(); }
}

export async function clearWaiter(options = {}) {
  const store = options.store ?? new AtomicStateStore(options.stateFile);
  const lock = options.lock ?? new GuardLock(options.lockDirectory);
  if (!(await lock.acquire())) return false;
  try {
    const current = await store.read();
    const ownershipToken = options.ownershipToken ?? options.waiterToken;
    if (!current?.waiter || typeof ownershipToken !== "string" || current.waiter.ownershipToken !== ownershipToken || Number(current.waiter.pid) !== process.pid) return false;
    const state = { ...current, active: false, waiter: null, finishedAt: Date.now(), releasedAt: Date.now() };
    await store.write(state);
    return true;
  } finally { await lock.release(); }
}

export function installSignalCleanup(cleanup, processImpl = process) {
  let handled = false;
  const handler = () => {
    if (handled) return;
    handled = true;
    try { cleanup?.(); } catch {}
  };
  processImpl.once("SIGINT", handler);
  processImpl.once("SIGTERM", handler);
  return () => {
    processImpl.removeListener("SIGINT", handler);
    processImpl.removeListener("SIGTERM", handler);
  };
}

export async function waitForReset(options = {}) {
  const read = options.read ?? (() => readQuota(options));
  const sleep = options.sleep;
  const now = options.now ?? (() => Date.now());
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const maxWaitMs = options.maxWaitMs ?? Infinity;
  const started = now();
  const sleepBounded = async (milliseconds) => {
    if (milliseconds <= 0) return true;
    return sleepWithSignal(milliseconds, sleep, options.signal);
  };
  let observation = options.observation ?? await read();
  if (!observation.blocked) return { observation, waited: false };
  if (requiresHostPermission(observation)) return { observation, waited: false, remediationRequired: true };
  // This deadline is intentionally immutable. A delayed provider response must
  // never move an already-reached reset into the next full quota window.
  const frozenDeadline = resetAnchor(observation, now(), graceMs);
  let requeryAttempt = 0;
  for (;;) {
    if (now() - started > maxWaitMs) return { observation, waited: true, timedOut: true };
    if (options.signal?.aborted) return { observation, waited: true, interrupted: true };
    const delay = frozenDeadline === null ? requeryDelay(options, requeryAttempt) : Math.max(0, frozenDeadline - now());
    if (!(await sleepBounded(Math.min(delay, options.maxSleepMs ?? delay)))) return { observation, waited: true, interrupted: true };
    observation = await read();
    if (!observation.blocked) return { observation, waited: true };
    if (requiresHostPermission(observation)) return { observation, waited: true, remediationRequired: true };
    if (frozenDeadline !== null && now() < frozenDeadline) continue;
    if (!(await sleepBounded(requeryDelay(options, requeryAttempt++)))) return { observation, waited: true, interrupted: true };
  }
}

function resetAnchor(observation, current, graceMs) {
  const resets = (observation?.windows ?? []).filter((window) => window.blocking && window.resetAt !== null).map((window) => window.resetAt + graceMs);
  return resets.length ? Math.max(current, ...resets) : null;
}

export function parseCli(args) {
  const command = args[0] && !args[0].startsWith("-") ? args.shift() : "status";
  if (!["status", "watch", "wait", "activate", "deactivate"].includes(command)) throw new QuotaGuardError("INVALID_ARGUMENT", "unknown command");
  const policyExplicit = args.some((argument) => argument === "--stop-at-remaining" || argument === "--allow-use" || argument.startsWith("--stop-at-remaining=") || argument.startsWith("--allow-use="));
  const policy = parsePolicy(args);
  const options = { command, policyExplicit };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--once") { options.once = true; continue; }
    if (/^--(?:stop-at-remaining|allow-use)=/.test(argument)) continue;
    const match = /^(--interval-ms|--grace-ms|--max-retries|--timeout-ms|--state-file|--lock-directory|--identity|--session-id|--thread-id)=(.*)$/.exec(argument);
    if (match) { options[match[1].slice(2).replaceAll("-", "_")] = match[2]; continue; }
    if (argument.startsWith("--")) {
      if (["--stop-at-remaining", "--allow-use"].includes(argument)) { index += 1; continue; }
      if (["--identity", "--session-id", "--thread-id"].includes(argument)) {
        if (index + 1 >= args.length || args[index + 1].startsWith("--")) throw new QuotaGuardError("INVALID_SESSION_ID", "session identity is missing or ambiguous");
        options[argument.slice(2).replaceAll("-", "_")] = args[++index];
        continue;
      }
      throw new QuotaGuardError("INVALID_ARGUMENT", "unknown option");
    }
    throw new QuotaGuardError("INVALID_ARGUMENT", "unexpected argument");
  }
  for (const key of ["interval_ms", "grace_ms", "max_retries", "timeout_ms"]) {
    if (options[key] !== undefined) { const value = Number(options[key]); if (!Number.isFinite(value) || value < 0) throw new QuotaGuardError("INVALID_ARGUMENT", "invalid option value"); options[key] = value; }
  }
  options.policy = policy;
  return options;
}

function output(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }

export async function runCli(argv = process.argv.slice(2), dependencies = {}) {
  let cli;
  try { cli = parseCli([...argv]); } catch (error) { output({ ok: false, diagnostics: [error.code ?? "INVALID_ARGUMENT"] }); return 2; }
  const { command: cliCommand, ...cliOptions } = cli;
  const options = { ...dependencies, ...cliOptions, cliCommand, now: dependencies.now, sleep: dependencies.sleep, policy: cli.policy, intervalMs: cli.interval_ms ?? dependencies.intervalMs, graceMs: cli.grace_ms ?? dependencies.graceMs, maxRetries: cli.max_retries ?? dependencies.maxRetries, timeoutMs: cli.timeout_ms ?? dependencies.timeoutMs, stateFile: cli.state_file ?? dependencies.stateFile, lockDirectory: cli.lock_directory ?? dependencies.lockDirectory };
  const identity = cli.identity ?? cli.session_id ?? cli.thread_id;
  const controller = dependencies.signal ? null : new AbortController();
  const signal = dependencies.signal ?? controller.signal;
  options.signal = signal;
  const removeSignalHandlers = installSignalCleanup(() => controller?.abort());
  let ownsWaiter = false;
  let waiterOwnershipToken = null;
  try {
    if (cli.command === "activate") { output(await activateSession(identity, { ...options, environment: dependencies.environment })); return 0; }
    if (cli.command === "deactivate") { output(await deactivateSession(identity, { ...options, environment: dependencies.environment })); return 0; }
    if (!cli.policyExplicit) {
      try {
        const policyIdentity = identity ?? identityFrom(undefined, dependencies.environment ?? process.env);
        const active = await getActiveSession({ ...options, identity: policyIdentity, environment: dependencies.environment });
        if (active && !Array.isArray(active) && active.policy) options.policy = active.policy;
      } catch {}
    }
    const read = dependencies.read ?? (() => readQuota(options));
    let observation = await read();
    if (cli.command === "status") { output(observation); return observation.blocked ? 2 : 0; }
    if (cli.command === "wait") {
      if (requiresHostPermission(observation)) { output(observation); return 2; }
      if (observation.blocked) {
        const waiterClaim = await claimWaiter({ ...options, signal, observation });
        if (!waiterClaim.winner) { output({ ok: false, diagnostics: ["WAIT_ALREADY_ACTIVE"] }); return 2; }
        ownsWaiter = true;
        waiterOwnershipToken = waiterClaim.ownershipToken;
      }
      const result = await waitForReset({ ...options, signal, observation, read });
      output(result.observation);
      return result.interrupted ? 130 : result.observation.blocked ? 2 : 0;
    }
    if (cli.once) { output(observation); return observation.blocked ? 2 : 0; }
    while (!observation.blocked) {
      if (signal.aborted) return 130;
      const didSleep = await sleepWithSignal(adaptivePollDelay(observation, options), options.sleep, signal);
      if (!didSleep) return 130;
      observation = await read();
    }
    if (requiresHostPermission(observation)) { output(observation); return 2; }
    const claim = await claimBoundary(observation, options);
    output({ ...observation, winner: claim.winner });
    return 2;
  } catch (error) {
    output({ ok: false, diagnostics: [error.code ?? "RUNTIME_FAILED"] });
    return 2;
  } finally {
    if (ownsWaiter) {
      try { await clearWaiter({ ...options, ownershipToken: waiterOwnershipToken }); } catch {}
    }
    removeSignalHandlers();
  }
}

export const _internal = { asTimestamp, resetAnchor, extractRateLimits, parseCli, rpcFrame, defaultStateDir, requiresHostPermission, MAX_SESSION_RECORDS, DEFAULT_GRACE_MS };

const entryPath = process.argv[1];
let entryUrl = null;
if (entryPath) {
  const resolvedEntry = resolve(entryPath);
  entryUrl = pathToFileURL(resolvedEntry).href;
  try { entryUrl = [entryUrl, pathToFileURL(realpathSync(resolvedEntry)).href]; } catch {}
}
if (entryUrl && (Array.isArray(entryUrl) ? entryUrl.includes(import.meta.url) : entryUrl === import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; }).catch(() => { process.exitCode = 2; });
}
