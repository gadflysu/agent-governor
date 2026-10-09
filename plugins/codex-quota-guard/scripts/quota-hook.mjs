#!/usr/bin/env node

import { promises as fs, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const MAX_INPUT_BYTES = 1_048_576;
const HOOK_ATTEMPT_TIMEOUT_MS = 3_000;
const SCRIPT_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const DEFAULT_RUNTIME = `${SCRIPT_DIRECTORY}/../skills/codex-quota-guard/scripts/quota-guard.mjs`;
const CONTROL_VERBS = ["status", "wait", "deactivate"];

export function isPreToolUse(payload) {
  return payload && typeof payload === "object" && !Array.isArray(payload)
    && payload.hook_event_name === "PreToolUse";
}

function sessionId(payload) {
  if (!isPreToolUse(payload) || typeof payload.session_id !== "string") return null;
  const value = payload.session_id.trim();
  return value === "" ? null : value;
}

export function isExactGuardControlCommand(payload, runtimePath = null) {
  if (payload?.tool_name !== "Bash" || !payload.tool_input || typeof payload.tool_input !== "object") return false;
  const command = payload.tool_input.command;
  if (typeof command !== "string" || command.length === 0) return false;
  if (typeof runtimePath !== "string" || runtimePath.length === 0) return false;
  if (!isAbsolute(runtimePath)) return false;
  try {
    if (realpathSync(runtimePath) !== runtimePath) return false;
  } catch {
    return false;
  }
  // Do not turn a path supplied through configuration into shell syntax. The
  // allowlist is only meaningful for paths that are safe in the exact forms
  // below; unusual paths remain denied rather than being re-quoted loosely.
  if (!/^[A-Za-z0-9._/ :@+=,-]+$/.test(runtimePath)) return false;
  const quotedPath = JSON.stringify(runtimePath);
  const pathForms = runtimePath.includes(" ") ? [quotedPath] : [runtimePath, quotedPath];
  return ["node", process.execPath].some(executable =>
    pathForms.some(path =>
      CONTROL_VERBS.some(verb => command === `${executable} ${path} ${verb}`)));
}

export async function resolveRuntime(environment = process.env) {
  const configured = typeof environment.CODEX_QUOTA_GUARD_RUNTIME === "string"
    && environment.CODEX_QUOTA_GUARD_RUNTIME.trim() !== ""
    ? environment.CODEX_QUOTA_GUARD_RUNTIME.trim()
    : DEFAULT_RUNTIME;
  const resolved = resolve(configured);
  try {
    const canonical = await fs.realpath(resolved);
    const metadata = await fs.stat(canonical);
    return metadata.isFile() ? canonical : null;
  } catch {
    return null;
  }
}

async function loadRuntime(environment) {
  const runtimePath = await resolveRuntime(environment);
  if (!runtimePath) return null;
  try {
    const runtime = await import(pathToFileURL(runtimePath).href);
    if (typeof runtime.isSessionActive !== "function"
      || typeof runtime.readQuota !== "function"
      || typeof runtime.claimBoundary !== "function") return null;
    return { runtime, runtimePath };
  } catch {
    return null;
  }
}

function runtimeOptions(environment) {
  const options = {};
  if (typeof environment.CODEX_QUOTA_GUARD_STATE_FILE === "string"
      && environment.CODEX_QUOTA_GUARD_STATE_FILE.trim() !== "") {
    options.stateFile = environment.CODEX_QUOTA_GUARD_STATE_FILE.trim();
  }
  if (typeof environment.CODEX_QUOTA_GUARD_LOCK_DIRECTORY === "string"
      && environment.CODEX_QUOTA_GUARD_LOCK_DIRECTORY.trim() !== "") {
    options.lockDirectory = environment.CODEX_QUOTA_GUARD_LOCK_DIRECTORY.trim();
  }
  return options;
}

function safeDiagnostic(observation) {
  const diagnostic = Array.isArray(observation?.diagnostics)
    ? observation.diagnostics.find(value => typeof value === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(value))
    : null;
  return diagnostic ?? "QUOTA_UNKNOWN";
}

function decisionOutput(permissionDecision, reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision,
      permissionDecisionReason: reason,
    },
  };
}

export async function handlePayload(payload, environment = process.env) {
  const id = sessionId(payload);
  if (!id) return null;
  const loaded = await loadRuntime(environment);
  if (!loaded) return null;
  const options = runtimeOptions(environment);
  let activation;
  try {
    // The payload identity is the only activation selector. Never let ambient
    // Codex IDs or flags turn ordinary sessions into trusted hook sessions.
    activation = await loaded.runtime.isSessionActive(id, options);
  } catch {
    return null;
  }
  if (!activation || activation.active !== true || activation.session?.id !== id) return null;
  let observation;
  try {
    observation = await loaded.runtime.readQuota({
      ...options,
      policy: activation.policy ?? activation.session.policy,
      maxRetries: 1,
      timeoutMs: HOOK_ATTEMPT_TIMEOUT_MS,
    });
  } catch {
    return null;
  }
  if (!observation || typeof observation !== "object" || typeof observation.blocked !== "boolean") return null;
  if (!observation.blocked) return null;
  // The host continues an exact guard command when the hook emits no decision.
  // An allow decision is reserved for hooks that rewrite tool input.
  if (isExactGuardControlCommand(payload, loaded.runtimePath)) return null;
  try {
    await loaded.runtime.claimBoundary(observation, options);
  } catch {
    return null;
  }
  return decisionOutput("deny", `quota_guard: ${safeDiagnostic(observation)}`);
}

export async function processInput(input, environment = process.env, write = () => {}) {
  const text = typeof input === "string" ? input : String(input ?? "");
  if (Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES) return;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || Buffer.byteLength(line, "utf8") > MAX_INPUT_BYTES) continue;
    let payload;
    try { payload = JSON.parse(line); } catch { continue; }
    try {
      const output = await handlePayload(payload, environment);
      if (output) write(`${JSON.stringify(output)}\n`);
    } catch {
      // Hook failures must not block the host or write non-protocol diagnostics.
    }
  }
}

export async function runHook(environment = process.env, output = process.stdout, input = process.stdin) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim() || Buffer.byteLength(line, "utf8") > MAX_INPUT_BYTES) continue;
    let payload;
    try { payload = JSON.parse(line); } catch { continue; }
    try {
      const decision = await handlePayload(payload, environment);
      if (decision) output.write(`${JSON.stringify(decision)}\n`);
    } catch {
      // Keep malformed input, unavailable runtimes, and runtime errors fail-open.
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runHook();
}
