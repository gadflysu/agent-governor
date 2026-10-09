import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { isExactGuardControlCommand, resolveRuntime } from "../scripts/quota-hook.mjs";

const root = new URL("..", import.meta.url);
const hookPath = new URL("scripts/quota-hook.mjs", root);
const hooksConfigPath = new URL("hooks/hooks.json", root);

async function makeRuntime({ blocked, policy = { kind: "remaining", stopAtRemaining: 3 } } = {}) {
  const directory = await fs.mkdtemp(join(tmpdir(), "codex-quota-hook-"));
  const runtimePath = join(directory, "quota-guard.mjs");
  const statePath = join(directory, "state.json");
  const claimPath = join(directory, "claim.json");
  const observationPath = join(directory, "observation.json");
  await fs.writeFile(runtimePath, `
import { promises as fs } from "node:fs";
const blocked = ${JSON.stringify(Boolean(blocked))};
const claimPath = ${JSON.stringify(claimPath)};
const observationPath = ${JSON.stringify(observationPath)};
export async function isSessionActive(id, options = {}) {
  try {
    const state = JSON.parse(await fs.readFile(options.stateFile, "utf8"));
    const session = state.sessions?.[id];
    if (session?.id === id) return { active: true, session, policy: session.policy };
  } catch {}
  return { active: false, diagnostics: ["SESSION_NOT_ACTIVE"] };
}
export async function readQuota(options = {}) {
  await fs.writeFile(observationPath, JSON.stringify({ policy: options.policy, maxRetries: options.maxRetries, timeoutMs: options.timeoutMs }));
  return { ok: true, checkedAt: 1, plan: "test", windows: [], blocked, diagnostics: blocked ? ["QUOTA_THRESHOLD"] : [] };
}
export async function claimBoundary(observation) {
  try {
    await fs.writeFile(claimPath, JSON.stringify({ observation, winner: true }), { flag: "wx" });
    return { winner: true, state: { active: true, kind: "boundary", observation } };
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return { winner: false, state: { active: true, kind: "boundary", observation } };
  }
}
`);
  return { directory, runtimePath, statePath, claimPath, observationPath, policy };
}

async function activate(runtime, sessionId, policy = runtime.policy) {
  const module = await import(new URL("../skills/codex-quota-guard/scripts/quota-guard.mjs", import.meta.url));
  return module.activateSession(sessionId, {
    stateFile: runtime.statePath,
    lockDirectory: join(runtime.directory, "lock"),
    policy,
  });
}

async function runHook(input, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath.pathname], { env: { ...process.env, ...env } });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", chunk => stdout.push(chunk));
    child.stderr.on("data", chunk => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error(`hook exited with ${code}: ${Buffer.concat(stderr).toString()}`));
      resolve({ stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() });
    });
    child.stdin.end(`${typeof input === "string" ? input : JSON.stringify(input)}\n`);
  });
}

function hookEnv(runtime) {
  return {
    CODEX_QUOTA_GUARD_RUNTIME: runtime.runtimePath,
    CODEX_QUOTA_GUARD_STATE_FILE: runtime.statePath,
    CODEX_QUOTA_GUARD_LOCK_DIRECTORY: join(runtime.directory, "lock"),
  };
}

function payload(overrides = {}) {
  return {
    hook_event_name: "PreToolUse",
    session_id: "session-active",
    turn_id: "turn-1",
    tool_name: "Bash",
    tool_use_id: "tool-1",
    tool_input: { command: "echo ok" },
    ...overrides,
  };
}

test("inactive sessions are a no-op even when inherited IDs and flags exist", async () => {
  const runtime = await makeRuntime({ blocked: true });
  const result = await runHook(payload(), {
    ...hookEnv(runtime),
    CODEX_SESSION_ID: "session-active",
    CODEX_THREAD_ID: "session-active",
    CODEX_QUOTA_GUARD_ACTIVE: "1",
  });
  assert.equal(result.stdout, "");
});

test("only the exact payload session_id selects persisted activation", async () => {
  const runtime = await makeRuntime({ blocked: true });
  await activate(runtime, "session-active", { kind: "remaining", stopAtRemaining: 7 });
  const result = await runHook(payload({ session_id: "other-session", sessionId: "session-active" }), hookEnv(runtime));
  assert.equal(result.stdout, "");
});

test("independently activated sessions retain separate canonical policies", async () => {
  const runtime = await makeRuntime({ blocked: false });
  const firstPolicy = { kind: "remaining", stopAtRemaining: 7 };
  const secondPolicy = { kind: "remaining", stopAtRemaining: 11 };
  await activate(runtime, "session-one", firstPolicy);
  await activate(runtime, "session-two", secondPolicy);
  const state = JSON.parse(await fs.readFile(runtime.statePath, "utf8"));
  assert.deepEqual(state.sessions["session-one"].policy, firstPolicy);
  assert.deepEqual(state.sessions["session-two"].policy, secondPolicy);

  const first = await runHook(payload({ session_id: "session-one" }), hookEnv(runtime));
  assert.equal(first.stdout, "");
  assert.deepEqual(JSON.parse(await fs.readFile(runtime.observationPath, "utf8")).policy, firstPolicy);
  const second = await runHook(payload({ session_id: "session-two" }), hookEnv(runtime));
  assert.equal(second.stdout, "");
  assert.deepEqual(JSON.parse(await fs.readFile(runtime.observationPath, "utf8")).policy, secondPolicy);
});

test("active usable quota emits no protocol output and applies stored policy", async () => {
  const runtime = await makeRuntime({ blocked: false });
  const policy = { kind: "remaining", stopAtRemaining: 7 };
  await activate(runtime, "session-active", policy);
  const result = await runHook(payload(), hookEnv(runtime));
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(await fs.readFile(runtime.observationPath, "utf8")), {
    policy,
    maxRetries: 1,
    timeoutMs: 3000,
  });
});

test("active blocked quota denies new work", async () => {
  const runtime = await makeRuntime({ blocked: true });
  await activate(runtime, "session-active");
  const result = await runHook(payload(), hookEnv(runtime));
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.hookSpecificOutput, {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: "quota_guard: QUOTA_THRESHOLD",
  });
});

test("exact guard control commands continue with no hook output at the boundary", async () => {
  const runtime = await makeRuntime({ blocked: true });
  await activate(runtime, "session-active");
  assert.equal(isExactGuardControlCommand(payload({ tool_input: { command: "codex-quota-guard wait" } }), runtime.runtimePath), false);
  const canonicalRuntime = await resolveRuntime(hookEnv(runtime));
  assert.ok(canonicalRuntime);
  for (const command of [
    `node ${canonicalRuntime} status`,
    `node ${JSON.stringify(canonicalRuntime)} wait`,
    `${process.execPath} ${canonicalRuntime} deactivate`,
    `${process.execPath} ${JSON.stringify(canonicalRuntime)} status`,
  ]) {
    const result = await runHook(payload({ tool_input: { command } }), hookEnv(runtime));
    assert.equal(result.stdout, "", command);
  }
  for (const command of [
    "codex-quota-guard wait",
    "codex-quota-guard status --once",
    "codex-quota-guard wait --grace-ms=1",
    "codex-quota-guard deactivate --state-file=/tmp/state",
    "codex-quota-guard status && touch /tmp/should-not-run",
    "codex-quota-guard status; evil",
    "codex-quota-guard status-extra",
    "codex-quota-guard wait $(evil)",
    "codex-quota-guard deactivate\n evil",
  ]) {
    const result = await runHook(payload({ tool_input: { command } }), hookEnv(runtime));
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, "deny", command);
  }
});

test("control matching requires a canonical absolute runtime path", async () => {
  const runtime = await makeRuntime({ blocked: true });
  const relativeAlias = relative(process.cwd(), runtime.runtimePath);
  assert.equal(isExactGuardControlCommand(
    payload({ tool_input: { command: "node codex-quota-guard wait" } }),
    "codex-quota-guard",
  ), false);
  assert.equal(isExactGuardControlCommand(
    payload({ tool_input: { command: `node ${relativeAlias} wait` } }),
    relativeAlias,
  ), false);

  const symlinkPath = join(runtime.directory, "quota-guard-link.mjs");
  await fs.symlink(runtime.runtimePath, symlinkPath);
  assert.equal(isExactGuardControlCommand(
    payload({ tool_input: { command: `node ${symlinkPath} wait` } }),
    symlinkPath,
  ), false);

  const canonicalPath = await fs.realpath(runtime.runtimePath);
  assert.equal(isExactGuardControlCommand(
    payload({ tool_input: { command: `node ${canonicalPath} wait` } }),
    canonicalPath,
  ), true);
});

test("configured relative and symlink runtimes resolve to canonical absolute files", async () => {
  const runtime = await makeRuntime({ blocked: false });
  const symlinkPath = join(runtime.directory, "quota-guard-link.mjs");
  await fs.symlink(runtime.runtimePath, symlinkPath);
  const relativeAlias = relative(process.cwd(), symlinkPath);
  const canonical = await resolveRuntime({ CODEX_QUOTA_GUARD_RUNTIME: relativeAlias });
  assert.equal(canonical, await fs.realpath(runtime.runtimePath));
  assert.equal(canonical.startsWith("/"), true);
});

test("malformed input and malformed protocol records fail open", async () => {
  const runtime = await makeRuntime({ blocked: true });
  const result = await runHook(`not-json\n${JSON.stringify(null)}\n[]\n${JSON.stringify(payload({ session_id: "" }))}`, hookEnv(runtime));
  assert.equal(result.stdout, "");
});

test("missing canonical runtime fails open", async () => {
  const result = await runHook(payload(), {
    CODEX_QUOTA_GUARD_RUNTIME: join(tmpdir(), "missing-quota-runtime.mjs"),
    CODEX_QUOTA_GUARD_ACTIVE: "1",
    CODEX_SESSION_ID: "session-active",
  });
  assert.equal(result.stdout, "");
});

test("only one boundary claim wins across duplicate hook processes", async () => {
  const runtime = await makeRuntime({ blocked: true });
  await activate(runtime, "session-active");
  const [first, second] = await Promise.all([
    runHook(payload(), hookEnv(runtime)),
    runHook(payload(), hookEnv(runtime)),
  ]);
  assert.equal(JSON.parse(first.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(JSON.parse(second.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(JSON.parse(await fs.readFile(runtime.claimPath, "utf8")).winner, true);
});

test("only PreToolUse is considered and official payload fields are sufficient", async () => {
  const runtime = await makeRuntime({ blocked: true });
  await activate(runtime, "session-active");
  const postToolResult = await runHook(payload({ hook_event_name: "PostToolUse" }), hookEnv(runtime));
  assert.equal(postToolResult.stdout, "");
  const preToolResult = await runHook(payload(), hookEnv(runtime));
  assert.equal(JSON.parse(preToolResult.stdout).hookSpecificOutput.hookEventName, "PreToolUse");
});

test("hook config uses only the verified early event and a bounded timeout", async () => {
  const config = JSON.parse(await fs.readFile(hooksConfigPath, "utf8"));
  assert.deepEqual(Object.keys(config.hooks), ["PreToolUse"]);
  assert.equal(config.hooks.PreToolUse[0].matcher, ".*");
  assert.match(config.hooks.PreToolUse[0].hooks[0].command, /\$\{PLUGIN_ROOT\}\/scripts\/quota-hook\.mjs/);
  assert.equal(config.hooks.PreToolUse[0].hooks[0].timeout, 5);
});
