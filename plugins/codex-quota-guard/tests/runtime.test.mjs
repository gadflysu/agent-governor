import assert from "node:assert/strict";
import { spawn as spawnChild } from "node:child_process";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { EventEmitter } from "node:events";

import {
  AtomicStateStore,
  GuardLock,
  JsonRpcFrameParser,
  activateSession,
  _internal,
  claimBoundary,
  claimWaiter,
  clearWaiter,
  createAppServerTransport,
  deactivateSession,
  getActiveSession,
  isSessionActive,
  normalizeQuota,
  parseCli,
  parsePolicy,
  readQuota,
  runCli,
  waitForReset,
} from "../skills/codex-quota-guard/scripts/quota-guard.mjs";

const payload = (usedPercent, resetAt = 1000) => ({ result: { rateLimits: { primary: { usedPercent, resetAt } } } });

test("policy defaults, threshold boundaries, allowance mapping, and conflicts", () => {
  assert.equal(parsePolicy([]).stopAtRemaining, 3);
  assert.equal(parsePolicy(["--stop-at-remaining", "1"]).stopAtRemaining, 1);
  assert.equal(parsePolicy(["--stop-at-remaining=99%"]).stopAtRemaining, 99);
  assert.equal(parsePolicy(["--allow-use", "20"]).stopAtRemaining, 80);
  for (const value of ["0", "100", "-1", "NaN", "Infinity", "", "1x", "01", "01%", "1.0", "1e1", "+4", "0x4", " 4", "4 ", "4 %"]) {
    assert.throws(() => parsePolicy(["--stop-at-remaining", value]), { code: "INVALID_THRESHOLD" });
  }
  assert.equal(parsePolicy(["--allow-use=20%"]).stopAtRemaining, 80);
  assert.throws(() => parsePolicy(["--stop-at-remaining", "3", "--allow-use", "20"]), { code: "INVALID_THRESHOLD" });
});

test("normalization blocks at or below the configured line and checks all windows", () => {
  const policy = parsePolicy(["--stop-at-remaining", "4"]);
  assert.equal(normalizeQuota(payload(95), { policy, now: 123 }).blocked, false);
  const boundary = normalizeQuota(payload(96), { policy, now: 123 });
  assert.equal(boundary.blocked, true);
  assert.deepEqual(boundary.diagnostics, ["QUOTA_THRESHOLD"]);
  const weekly = normalizeQuota({ result: { rateLimits: { primary: { usedPercent: 5 }, weekly: { usedPercent: 98 } } } }, { now: 123 });
  assert.equal(weekly.blocked, true);
  assert.equal(weekly.windows.find((window) => window.name === "weekly").diagnosticCode, "QUOTA_THRESHOLD");
  assert.equal(normalizeQuota({ result: { rateLimits: { primary: {} } } }, { now: 123 }).diagnostics[0], "QUOTA_UNKNOWN");
  assert.equal(normalizeQuota({ result: { spendControl: true } }, { now: 123 }).diagnostics[0], "QUOTA_SPEND_CONTROL");
});

test("normalizes the real rateLimitsByLimitId codex response fixture", () => {
  const fixture = {
    result: { rateLimitsByLimitId: { codex: {
      primary: { windowDurationMins: 300, usedPercent: 96, resetsAt: 1_700_000_000 },
      secondary: { windowDurationMins: 10080, usedPercent: 12, resetsAt: 1_700_100_000 },
      planType: "pro", rateLimitReachedType: null, spendControlReached: false,
    } } },
  };
  const result = normalizeQuota(fixture, { policy: parsePolicy(["--stop-at-remaining", "4"]), now: 123 });
  assert.equal(result.plan, "pro");
  assert.equal(result.windows.find((window) => window.name === "primary").windowDurationMins, 300);
  assert.equal(result.windows.find((window) => window.name === "secondary").remainingPercent, 88);
  assert.equal(result.blocked, true);
  assert.deepEqual(result.diagnostics, ["QUOTA_THRESHOLD"]);
});

test("provider-controlled plan, names, and signals are reduced to safe canonical values", () => {
  const hostile = "Bearer secret-account-token@example.invalid";
  const result = normalizeQuota({ result: { rateLimitsByLimitId: { codex: {
    [hostile]: { windowDurationMins: 300, usedPercent: 10, resetsAt: 1_700_000_000, name: hostile },
    planType: hostile, rateLimitReachedType: hostile, spendControlReached: false,
  } } } }, { now: 123 });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(hostile), false);
  assert.equal(result.plan, null);
  assert.equal(result.windows[0].name, "primary");
  assert.equal(result.rateLimitReachedType, null);
  assert.equal(result.blocked, false);
});

test("provider text cannot enter persisted boundary state", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "quota-guard-redaction-state-"));
  try {
    const hostile = "Bearer secret-account-token@example.invalid";
    const observation = normalizeQuota({ result: { rateLimitsByLimitId: { codex: {
      [hostile]: { windowDurationMins: 300, usedPercent: 98, resetsAt: 1_700_000_000 }, planType: hostile,
    } } } });
    const store = new AtomicStateStore(join(root, "state.json"));
    await claimBoundary(observation, { store, lock: new GuardLock(join(root, "lock")) });
    assert.equal((await fs.readFile(join(root, "state.json"), "utf8")).includes(hostile), false);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("transport emits JSONL initialize, initialized, and quota request in order", async () => {
  const child = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  child.stdout = new EventEmitter();
  const writes = [];
  child.stdin = {
    destroyed: false,
    writableEnded: false,
    on() {},
    write(value) {
      writes.push(JSON.parse(value));
      if (writes.length === 1) queueMicrotask(() => child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })}\n`));
      if (writes.length === 3) queueMicrotask(() => child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: 2, result: { rateLimitsByLimitId: { codex: { primary: { windowDurationMins: 300, usedPercent: 10, resetsAt: 1_700_000_000 }, planType: "pro" } } } })}\n`));
    },
  };
  const transport = createAppServerTransport({ spawn: () => child, timeoutMs: 500 });
  const raw = await transport();
  assert.deepEqual(writes.map((message) => [message.id ?? null, message.method]), [[1, "initialize"], [null, "initialized"], [2, "account/rateLimits/read"]]);
  assert.equal(raw.rateLimitsByLimitId.codex.primary.usedPercent, 10);
});

function closingAppServer({ stderr = "", response } = {}) {
  const child = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    write() {
      queueMicrotask(() => {
        if (stderr) child.stderr.emit("data", stderr);
        if (response) child.stdout.emit("data", `${JSON.stringify(response)}\n`);
        child.emit("close", 1);
      });
    },
  };
  return child;
}

test("App Server SQLite permission failures return a safe actionable diagnostic", async () => {
  const secretPath = "/Users/private/.codex/state.sqlite";
  let spawns = 0;
  const observation = await readQuota({
    maxRetries: 3,
    spawn: () => {
      spawns += 1;
      return closingAppServer({
        stderr: `Error: failed to initialize sqlite state runtime at ${secretPath}: Operation not permitted`,
      });
    },
  });
  assert.equal(spawns, 1);
  assert.deepEqual(observation.diagnostics, ["APP_SERVER_PERMISSION_REQUIRED"]);
  assert.equal(JSON.stringify(observation).includes(secretPath), false);
  assert.equal(JSON.stringify(observation).includes("Operation not permitted"), false);
});

test("unknown early App Server exits remain generic query failures", async () => {
  const observation = await readQuota({
    maxRetries: 1,
    spawn: () => closingAppServer({ stderr: "unexpected internal crash" }),
  });
  assert.deepEqual(observation.diagnostics, ["QUERY_FAILED"]);
});

test("JSON-RPC rate-limit method errors remain query failures", async () => {
  const child = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  let writes = 0;
  child.stdin = {
    write() {
      writes += 1;
      if (writes === 1) queueMicrotask(() => child.stdout.emit("data", `${JSON.stringify({ id: 1, result: {} })}\n`));
      if (writes === 3) queueMicrotask(() => child.stdout.emit("data", `${JSON.stringify({ id: 2, error: { code: -1, message: "provider secret" } })}\n`));
    },
  };
  const observation = await readQuota({ maxRetries: 1, spawn: () => child });
  assert.deepEqual(observation.diagnostics, ["QUERY_FAILED"]);
  assert.equal(JSON.stringify(observation).includes("provider secret"), false);
});

test("App Server spawn errors and query timeouts retain distinct diagnostics", async () => {
  const unavailableChild = closingAppServer();
  unavailableChild.stdin.write = () => queueMicrotask(() => unavailableChild.emit("error", new Error("private spawn detail")));
  const unavailable = await readQuota({ maxRetries: 1, spawn: () => unavailableChild });
  assert.deepEqual(unavailable.diagnostics, ["APP_SERVER_UNAVAILABLE"]);
  assert.equal(JSON.stringify(unavailable).includes("private spawn detail"), false);

  const timeoutChild = closingAppServer();
  timeoutChild.stdin.write = () => {};
  const timedOut = await readQuota({ maxRetries: 1, timeoutMs: 1, spawn: () => timeoutChild });
  assert.deepEqual(timedOut.diagnostics, ["QUERY_TIMEOUT"]);
});

test("JSON-RPC parser handles split framed and JSONL messages with bounded errors", () => {
  const parser = new JsonRpcFrameParser({ maxFrameBytes: 200 });
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { plan: "é" } });
  const frame = `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  assert.deepEqual(parser.push(Buffer.from(frame.slice(0, 17))), []);
  assert.deepEqual(parser.push(Buffer.from(frame.slice(17))), [{ jsonrpc: "2.0", id: 1, result: { plan: "é" } }]);
  assert.deepEqual(parser.push('{"jsonrpc":"2.0","id":2}\n'), [{ jsonrpc: "2.0", id: 2 }]);
  assert.throws(() => new JsonRpcFrameParser().push("Content-Length: nope\r\n\r\n"), { code: "MALFORMED_FRAME" });
  assert.throws(() => new JsonRpcFrameParser({ maxFrameBytes: 4 }).push("Content-Length: 5\r\n\r\n"), { code: "MALFORMED_FRAME" });
});

test("failed quota reads retry with bounded backoff and return safe diagnostics", async () => {
  const sleeps = [];
  let calls = 0;
  const result = await readQuota({
    maxRetries: 3,
    retryBaseMs: 10,
    retryMaxMs: 15,
    sleep: async (ms) => sleeps.push(ms),
    transport: async () => { calls += 1; throw new Error("secret account token must not escape"); },
  });
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [10, 15]);
  assert.deepEqual(result.diagnostics, ["QUERY_FAILED"]);
  assert.equal(JSON.stringify(result).includes("secret"), false);
});

test("wait freezes the reset anchor, applies grace, and rechecks fresh quota", async () => {
  let clock = 0;
  const sleeps = [];
  let reads = 0;
  const result = await waitForReset({
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    graceMs: 10,
    observation: normalizeQuota(payload(98, 1), { now: 0 }),
    read: async () => { reads += 1; return reads === 1 ? normalizeQuota(payload(98, 1), { now: clock }) : normalizeQuota(payload(10, 2), { now: clock }); },
  });
  assert.equal(result.observation.blocked, false);
  assert.equal(result.waited, true);
  assert.equal(sleeps[0], 1010);
  assert.equal(reads, 2);
});

test("wait remains pending until the reset sleep completes", async () => {
  let clock = 0;
  let releaseSleep;
  let reads = 0;
  let settled = false;
  const sleepGate = new Promise((resolve) => { releaseSleep = resolve; });
  const pending = waitForReset({
    now: () => clock,
    graceMs: 0,
    observation: normalizeQuota(payload(98, 1), { now: 0 }),
    sleep: async () => sleepGate,
    read: async () => { reads += 1; return normalizeQuota(payload(10, 2), { now: clock }); },
  }).then((result) => { settled = true; return result; });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(reads, 0);

  clock = 1_000;
  releaseSleep();
  const result = await pending;
  assert.equal(result.observation.blocked, false);
  assert.equal(reads, 1);
});

test("permission diagnostics never enter reset-based waiting", async () => {
  let reads = 0;
  let sleeps = 0;
  const observation = {
    ok: false,
    blocked: true,
    checkedAt: 1,
    plan: null,
    windows: [],
    diagnostics: ["APP_SERVER_PERMISSION_REQUIRED"],
  };
  const result = await waitForReset({
    observation,
    read: async () => { reads += 1; return observation; },
    sleep: async () => { sleeps += 1; },
  });
  assert.equal(result.waited, false);
  assert.equal(result.remediationRequired, true);
  assert.equal(reads, 0);
  assert.equal(sleeps, 0);
});

test("a stale exhausted result uses short bounded requery instead of another full reset sleep", async () => {
  let clock = 0;
  const sleeps = [];
  let reads = 0;
  const result = await waitForReset({
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    graceMs: 0,
    retryBaseMs: 5,
    retryMaxMs: 8,
    observation: normalizeQuota(payload(98, 0.1), { now: 0 }),
    read: async () => {
      reads += 1;
      if (reads === 1) return normalizeQuota(payload(98, 0.1), { now: clock });
      return normalizeQuota(payload(10, 0.2), { now: clock });
    },
  });
  assert.equal(result.observation.blocked, false);
  assert.deepEqual(sleeps, [100, 5]);
});

test("a live waiter retains ownership across long reset waits", async (t) => {
  for (const elapsed of [6 * 60_000, 5 * 60 * 60_000, 7 * 24 * 60 * 60_000]) {
    await t.test(`after ${elapsed} ms`, async () => {
      const root = await fs.mkdtemp(join(tmpdir(), "quota-guard-live-waiter-"));
      try {
        const store = new AtomicStateStore(join(root, "state.json"));
        const lock = () => new GuardLock(join(root, "lock"));
        const observation = normalizeQuota(payload(98), { now: 0 });
        const first = await claimWaiter({ store, lock: lock(), observation, clock: () => 100 });
        assert.equal(first.winner, true);
        const original = await store.read();
        await claimBoundary(observation, { store, lock: lock(), clock: () => 100 + elapsed });
        const refreshed = await store.read();
        assert.deepEqual(refreshed.waiter, original.waiter);
        const contender = await claimWaiter({ store, lock: lock(), observation, clock: () => 100 + elapsed });
        assert.equal(contender.winner, false);
        assert.deepEqual(await store.read(), refreshed);
        assert.equal(await clearWaiter({ store, lock: lock(), ownershipToken: first.ownershipToken }), true);
        assert.equal((await store.read()).waiter, null);
      } finally { await fs.rm(root, { recursive: true, force: true }); }
    });
  }
});

test("claimWaiter detects PID reuse via start time and degrades safely when unavailable", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "quota-guard-pid-reuse-"));
  try {
    const store = new AtomicStateStore(join(root, "state.json"));
    const lock = () => new GuardLock(join(root, "lock"));
    const observation = normalizeQuota(payload(98), { now: 0 });
    const first = await claimWaiter({
      store,
      lock: lock(),
      observation,
      clock: () => 100,
      readProcessStartTime: () => "Mon Nov 30 08:00:00 2026",
    });
    assert.equal(first.winner, true);

    const sameProcess = await claimWaiter({
      store,
      lock: lock(),
      observation,
      clock: () => 200,
      readProcessStartTime: () => "Mon Nov 30 08:00:00 2026",
    });
    assert.equal(sameProcess.winner, false);

    const sandboxFallback = await claimWaiter({
      store,
      lock: lock(),
      observation,
      clock: () => 300,
      readProcessStartTime: () => null,
    });
    assert.equal(sandboxFallback.winner, false);

    const reused = await claimWaiter({
      store,
      lock: lock(),
      observation,
      clock: () => 400,
      readProcessStartTime: () => "Mon Nov 30 09:00:00 2026",
    });
    assert.equal(reused.winner, true);
    assert.notEqual(reused.ownershipToken, first.ownershipToken);
    assert.equal(await clearWaiter({ store, lock: lock(), ownershipToken: first.ownershipToken }), false);
    assert.equal(await clearWaiter({ store, lock: lock(), ownershipToken: reused.ownershipToken }), true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("waiter ownership tokens prevent an exited owner from clearing its replacement", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "quota-guard-waiter-token-"));
  try {
    const store = new AtomicStateStore(join(root, "state.json"));
    const lock = () => new GuardLock(join(root, "lock"));
    const observation = normalizeQuota(payload(98), { now: 0 });
    const first = await claimWaiter({ store, lock: lock(), observation, clock: () => 100 });
    const exitedPid = await new Promise((resolve, reject) => {
      const child = spawnChild(process.execPath, ["-e", ""], { stdio: "ignore" });
      child.once("error", reject);
      child.once("close", () => resolve(child.pid));
    });
    await store.write({ ...first.state, waiter: { ...first.state.waiter, pid: exitedPid } });
    const replacement = await claimWaiter({ store, lock: lock(), observation, clock: () => 101 });
    assert.equal(first.winner, true);
    assert.equal(replacement.winner, true);
    assert.notEqual(first.ownershipToken, replacement.ownershipToken);
    assert.equal(await clearWaiter({ store, lock: lock(), ownershipToken: first.ownershipToken }), false);
    assert.equal((await store.read()).waiter.ownershipToken, replacement.ownershipToken);
    assert.equal(await clearWaiter({ store, lock: lock(), ownershipToken: replacement.ownershipToken }), true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("lock contention has one winner and stale lock recovery is safe", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "quota-guard-test-"));
  try {
    const first = new GuardLock(join(root, "lock"));
    const second = new GuardLock(join(root, "lock"));
    assert.equal(await first.acquire(), true);
    assert.equal(await second.acquire(), false);
    await first.release();
    assert.equal(await second.acquire(), true);
    await second.release();

    await fs.mkdir(join(root, "stale"));
    await fs.writeFile(join(root, "stale", "owner.json"), JSON.stringify({ pid: 99999999, acquiredAt: 0 }));
    const recovered = new GuardLock(join(root, "stale"), { staleLockMs: 1 });
    assert.equal(await recovered.acquire(), true);
    await recovered.release();
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("atomic state survives replacement and boundary/waiter claims are single-winner", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "quota-guard-state-"));
  try {
    const store = new AtomicStateStore(join(root, "state.json"));
    const observation = normalizeQuota(payload(98), { now: 0 });
    const lock = () => new GuardLock(join(root, "lock"));
    const claims = await Promise.all([claimBoundary(observation, { store, lock: lock() }), claimBoundary(observation, { store, lock: lock() })]);
    assert.equal(claims.filter((claim) => claim.winner).length, 1);
    const waiters = await Promise.all([claimWaiter({ store, lock: lock() }), claimWaiter({ store, lock: lock() })]);
    assert.equal(waiters.filter((claim) => claim.winner).length, 1);
    assert.equal((await store.read()).waiter.pid, process.pid);
    const freshRoot = await fs.mkdtemp(join(tmpdir(), "quota-guard-fresh-"));
    try {
      const freshStore = new AtomicStateStore(join(freshRoot, "state.json"));
      const freshLock = new GuardLock(join(freshRoot, "lock"));
      const fresh = await claimWaiter({ store: freshStore, lock: freshLock, observation });
      assert.equal(fresh.winner, true);
      assert.equal(fresh.state.kind, "boundary");
    } finally { await fs.rm(freshRoot, { recursive: true, force: true }); }
    await store.write({ active: false, kind: "boundary", finishedAt: 1 });
    const restarted = await claimBoundary(observation, { store, lock: lock() });
    assert.equal(restarted.winner, true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("aborting a wait interrupts an unresolved sleep", async () => {
  const controller = new AbortController();
  const pendingSleep = waitForReset({
    signal: controller.signal,
    observation: normalizeQuota(payload(98, 1), { now: 0 }),
    read: async () => normalizeQuota(payload(98, 1), { now: 0 }),
    sleep: () => new Promise(() => {}),
    now: () => 0,
  });
  controller.abort();
  const result = await pendingSleep;
  assert.equal(result.interrupted, true);
});

test("session activation is explicit, exact-match, bounded, and deactivatable", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "quota-guard-session-"));
  try {
    const store = new AtomicStateStore(join(root, "state.json"));
    const lock = () => new GuardLock(join(root, "lock"));
    const environment = { CODEX_SESSION_ID: "session-env" };
    assert.equal((await isSessionActive({ session_id: "session-env" }, { store, environment, now: () => 100 })).active, false);
    const activated = await activateSession(undefined, { store, lock: lock(), environment, clock: () => 100, policy: parsePolicy([]) });
    assert.equal(activated.active, true);
    assert.equal((await isSessionActive({ session_id: "session-env" }, { store, now: () => 101 })).active, true);
    assert.equal((await isSessionActive({ session_id: "other" }, { store, now: () => 101 })).active, false);
    assert.equal((await getActiveSession({ store, now: () => 100 + 24 * 60 * 60_000 + 1 })), null);
    await deactivateSession("session-env", { store, lock: lock(), environment, clock: () => 200 });
    assert.equal((await isSessionActive("session-env", { store, now: () => 201 })).active, false);
    await assert.rejects(() => activateSession(undefined, { store, lock: lock(), environment: { CODEX_SESSION_ID: "a", CODEX_THREAD_ID: "b" } }), { code: "INVALID_SESSION_ID" });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("concurrent sessions coexist, deactivate independently, prune stale records, and stay bounded", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "quota-guard-session-map-"));
  try {
    const store = new AtomicStateStore(join(root, "state.json"));
    const lock = () => new GuardLock(join(root, "lock"));
    await activateSession("session-a", { store, lock: lock(), clock: () => 100, policy: parsePolicy(["--stop-at-remaining", "4"]) });
    await activateSession("session-b", { store, lock: lock(), clock: () => 101, policy: parsePolicy(["--stop-at-remaining", "7"]) });
    assert.equal((await isSessionActive("session-a", { store, now: () => 102 })).active, true);
    assert.equal((await isSessionActive("session-b", { store, now: () => 102 })).active, true);
    await deactivateSession("session-a", { store, lock: lock(), clock: () => 103 });
    assert.equal((await isSessionActive("session-a", { store, now: () => 104 })).active, false);
    assert.equal((await isSessionActive("session-b", { store, now: () => 104 })).active, true);

    await activateSession("stale", { store, lock: lock(), clock: () => 200, sessionStaleMs: 50, policy: parsePolicy([]) });
    await activateSession("fresh", { store, lock: lock(), clock: () => 300, sessionStaleMs: 50, policy: parsePolicy([]) });
    const afterPrune = await store.read();
    assert.equal(afterPrune.sessions.stale, undefined);
    assert.equal(afterPrune.sessions.fresh.id, "fresh");

    for (let index = 0; index < 20; index += 1) {
      await activateSession(`bounded-${index}`, { store, lock: lock(), clock: () => 1_000 + index, policy: parsePolicy([]) });
    }
    const bounded = await store.read();
    assert.equal(Object.keys(bounded.sessions).length, 16);
    assert.equal(bounded.sessions["bounded-19"].id, "bounded-19");
    assert.equal(bounded.sessions["bounded-0"], undefined);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("bare status and wait inherit the active session policy while explicit policy wins", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "quota-guard-policy-inherit-"));
  const stateFile = join(root, "state.json");
  const lockDirectory = join(root, "lock");
  const environment = { CODEX_SESSION_ID: "session-policy" };
  const raw = (usedPercent) => ({ result: { rateLimitsByLimitId: { codex: { primary: { windowDurationMins: 300, usedPercent, resetsAt: 0 }, planType: "pro" } } } });
  const originalWrite = process.stdout.write;
  try {
    const store = new AtomicStateStore(stateFile);
    const baseNow = Date.now();
    await activateSession(undefined, { store, lock: new GuardLock(lockDirectory), environment, clock: () => baseNow, policy: parsePolicy(["--stop-at-remaining", "4"]) });
    let output = "";
    process.stdout.write = (chunk) => { output += chunk; return true; };
    const statusCode = await runCli(["status"], { stateFile, lockDirectory, environment, now: () => baseNow + 1, transport: async () => raw(96), maxRetries: 1 });
    assert.equal(statusCode, 2);
    assert.equal(JSON.parse(output).blocked, true);
    output = "";
    const explicitCode = await runCli(["status", "--stop-at-remaining", "3"], { stateFile, lockDirectory, environment, now: () => baseNow + 2, transport: async () => raw(96), maxRetries: 1 });
    assert.equal(explicitCode, 0);
    assert.equal(JSON.parse(output).blocked, false);
    let reads = 0;
    output = "";
    const waitCode = await runCli(["wait"], { stateFile, lockDirectory, environment, now: () => baseNow + 3, graceMs: 0, transport: async () => raw(reads++ === 0 ? 96 : 95), maxRetries: 1 });
    assert.equal(waitCode, 0);
    assert.equal(reads, 2);
    assert.equal(JSON.parse(output).blocked, false);
  } finally {
    process.stdout.write = originalWrite;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("CLI parser rejects conflicting and malformed values without provider text", () => {
  assert.deepEqual(parseCli(["status", "--stop-at-remaining", "4"]).policy.stopAtRemaining, 4);
  assert.equal(parseCli(["status", "--stop-at-remaining=4"]).policy.stopAtRemaining, 4);
  assert.equal(parseCli(["status", "--allow-use=20"]).policy.stopAtRemaining, 80);
  assert.equal(parseCli(["status", "--allow-use=20"]).policyExplicit, true);
  assert.throws(() => parseCli(["wait", "--allow-use", "0"]), { code: "INVALID_THRESHOLD" });
  assert.throws(() => parseCli(["watch", "--stop-at-remaining", "4", "--allow-use", "5"]), { code: "INVALID_THRESHOLD" });
  assert.throws(() => parseCli(["status", "--unknown=token"]), { code: "INVALID_ARGUMENT" });
  assert.equal(_internal.rpcFrame({ id: 1 }).includes("Content-Length:"), true);
});

test("copied skill runtime executes through an absolute alias as a subprocess", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "quota-guard-skill-only-"));
  try {
    const alias = join(root, "quota-guard.mjs");
    const fakeBin = join(root, "bin");
    const fakeCodex = join(fakeBin, "codex");
    const fakeServer = join(root, "fake-codex.mjs");
    await fs.mkdir(fakeBin);
    await fs.symlink(join(process.cwd(), "skills/codex-quota-guard/scripts/quota-guard.mjs"), alias);
    await fs.writeFile(fakeServer, `
import { createInterface } from "node:readline";
const input = createInterface({ input: process.stdin });
input.on("line", line => {
  const request = JSON.parse(line);
  if (request.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + "\\n");
  if (request.id === 2) {
    process.stdout.write(JSON.stringify({ id: 2, result: { rateLimitsByLimitId: { codex: { primary: { windowDurationMins: 300, usedPercent: 10, resetsAt: 1900000000 }, planType: "pro" } } } }) + "\\n");
    input.close();
  }
});
`);
    await fs.writeFile(fakeCodex, `#!/bin/sh\nexec ${process.execPath} ${fakeServer}\n`, { mode: 0o755 });
    const result = await new Promise((resolve, reject) => {
      const child = spawnChild(process.execPath, [alias, "status", "--stop-at-remaining", "4"], { env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` } });
      const stdout = [];
      const stderr = [];
      child.stdout.on("data", chunk => stdout.push(chunk));
      child.stderr.on("data", chunk => stderr.push(chunk));
      child.on("error", reject);
      child.on("close", code => resolve({ code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }));
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.plan, "pro");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
