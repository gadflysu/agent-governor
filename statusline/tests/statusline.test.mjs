import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const source = fileURLToPath(new URL('../statusline.sh', import.meta.url));
const ansi = /\x1b\[[0-9;]*m/g;

function usage(daily, monthly) {
  const today = spawnSync('date', ['+%Y-%m-%d'], { encoding: 'utf8' }).stdout.trim();
  return {
    CCUSAGE_STATUS: '0',
    CCUSAGE_JSON: JSON.stringify({ daily: [{ date: today, totalCost: daily }], totals: { totalCost: monthly } }),
  };
}

function fixture(t) {
  const root = mkdtempSync('/tmp/statusline-test-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const script = path.join(root, 'statusline.sh');
  mkdirSync(home);
  mkdirSync(bin);
  copyFileSync(source, script);
  writeFileSync(path.join(bin, 'npx'), '#!/bin/bash\nprintf "%s" "$CCUSAGE_JSON"\nexit "${CCUSAGE_STATUS:-1}"\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, TMPDIR: root, PATH: `${bin}:${process.env.PATH}`, LC_ALL: 'C' };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_') || ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS'].includes(key)) delete env[key];
  }
  const sessionId = path.basename(root);
  return {
    root, home, env, sessionId,
    run(payload = {}, overrides = {}) {
      const result = spawnSync('/bin/bash', [script, '--no-stack-with-default'], {
        cwd: root,
        env: { ...env, ...overrides },
        input: JSON.stringify({ session_id: sessionId, ...payload }),
        encoding: 'utf8',
        timeout: 15000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return { output: result.stdout.replace(ansi, '').trim(), stderr: result.stderr };
    },
  };
}

test('Apple Bash renders JSON fields across empty optional fields', (t) => {
  const f = fixture(t);
  const result = f.run({
    model: { display_name: 'Test' },
    context_window: { used_percentage: 22.47, context_window_size: 200000 },
    version: '1.2.3',
    agent_state: 'working',
    plan_tier: 'Pro',
    session_name: 'Named session',
  });
  assert.equal(result.stderr, '');
  assert.equal(result.output, `₵ 22% (200k) · Test · ₱ Pro · v1.2.3 · ₴ working · Named session (${f.sessionId})`);
});

test('Session IDs cannot read titles outside the annotation directory', (t) => {
  const f = fixture(t);
  const annotations = path.join(f.home, '.gemini/antigravity-cli/annotations');
  mkdirSync(annotations, { recursive: true });
  writeFileSync(path.join(annotations, '../outside.pbtxt'), 'title: "Private outside title"\n');
  const result = f.run({ session_id: '../outside' });
  assert.equal(result.output, '(../outside)');
  assert.equal(result.stderr, '');
});

test('Safe session IDs retain annotation fallback and upstream title precedence', (t) => {
  const f = fixture(t);
  const annotations = path.join(f.home, '.gemini/antigravity-cli/annotations');
  mkdirSync(annotations, { recursive: true });
  writeFileSync(path.join(annotations, `${f.sessionId}.pbtxt`), 'title: "Local title"\n');
  assert.equal(f.run().output, `Local title* (${f.sessionId})`);
  assert.equal(f.run({ conversation_title: 'Upstream title' }).output, `Upstream title (${f.sessionId})`);
});

test('A fresh HOME can cache successful usage and reuse it without ccusage', (t) => {
  const f = fixture(t);
  const payload = { cost: { total_cost_usd: 1.25 } };
  const first = f.run(payload, usage(4.5, 12));
  assert.equal(first.stderr, '');
  assert.equal(first.output, `$ 1.25 ($4.50 today) · (${f.sessionId})`);
  const cached = f.run(payload);
  assert.equal(cached.stderr, '');
  assert.equal(cached.output, first.output);
});

test('A failed usage refresh preserves prior costs and retries successfully', (t) => {
  const f = fixture(t);
  const payload = { cost: { total_cost_usd: 1.25 } };
  const original = f.run(payload, usage(4.5, 12));
  for (let i = 0; i < 9; i++) assert.equal(f.run(payload).output, original.output);
  const failed = f.run(payload, { ...usage(99, 99), CCUSAGE_STATUS: '1' });
  assert.equal(failed.stderr, '');
  assert.equal(failed.output, original.output);
  const recovered = f.run(payload, usage(6.75, 15));
  assert.equal(recovered.stderr, '');
  assert.equal(recovered.output, `$ 1.25 ($6.75 today) · (${f.sessionId})`);
});

test('An initial usage failure degrades quietly and the next invocation can recover', (t) => {
  const f = fixture(t);
  const payload = { cost: { total_cost_usd: 1.25 } };
  const failed = f.run(payload);
  assert.equal(failed.stderr, '');
  assert.equal(failed.output, `$ 1.25 · (${f.sessionId})`);
  assert.equal(f.run(payload, usage(4.5, 12)).output, `$ 1.25 ($4.50 today) · (${f.sessionId})`);
});

test('An incomplete usage response cannot replace previously displayed costs', (t) => {
  const f = fixture(t);
  const payload = { cost: { total_cost_usd: 1.25 } };
  const original = f.run(payload, usage(4.5, 12));
  for (let i = 0; i < 9; i++) f.run(payload);
  const malformed = f.run(payload, { CCUSAGE_STATUS: '0', CCUSAGE_JSON: '{}' });
  assert.equal(malformed.stderr, '');
  assert.equal(malformed.output, original.output);
});

test('A stale previous-day cache is not displayed as today when refresh fails', (t) => {
  const f = fixture(t);
  const cacheDir = path.join(f.home, '.cache');
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(path.join(cacheDir, 'ccusage'), '2000-01-01\n946684800\n4.50\n12.00\n0\nlive\n');
  const payload = { cost: { total_cost_usd: 1.25 } };
  const failed = f.run(payload, { ...usage(99, 99), CCUSAGE_STATUS: '1' });
  assert.equal(failed.stderr, '');
  assert.equal(failed.output, `$ 1.25 · (${f.sessionId})`);
  const recovered = f.run(payload, usage(6.75, 15));
  assert.equal(recovered.stderr, '');
  assert.equal(recovered.output, `$ 1.25 ($6.75 today) · (${f.sessionId})`);
});

test('Git merge state is displayed when invoked outside the payload repository', (t) => {
  const f = fixture(t);
  const repo = path.join(f.root, 'project');
  mkdirSync(repo);
  const git = (args, expectedStatus = 0) => {
    const result = spawnSync('git', [
      '-c', 'user.name=Statusline Test', '-c', 'user.email=statusline@example.com',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
      ...args,
    ], { cwd: repo, env: f.env, encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    assert.equal(result.status, expectedStatus, `${result.stdout}\n${result.stderr}`);
  };
  git(['init', '--initial-branch=main']);
  writeFileSync(path.join(repo, 'file.txt'), 'base\n');
  git(['add', 'file.txt']);
  git(['commit', '-m', 'Base']);
  git(['checkout', '-b', 'topic']);
  writeFileSync(path.join(repo, 'file.txt'), 'topic\n');
  git(['commit', '-am', 'Topic change']);
  git(['checkout', 'main']);
  writeFileSync(path.join(repo, 'file.txt'), 'main\n');
  git(['commit', '-am', 'Main change']);
  git(['merge', 'topic'], 1);
  const result = f.run({ workspace: { current_dir: repo } });
  assert.equal(result.stderr, '');
  assert.match(result.output, /^main merge ~1 · /);
});
