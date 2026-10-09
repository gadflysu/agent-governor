import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = resolve(pluginRoot, "../..");

test("repository marketplace exposes this complete plugin exactly once", async () => {
  const marketplace = JSON.parse(await fs.readFile(resolve(repositoryRoot, ".agents/plugins/marketplace.json"), "utf8"));
  const manifest = JSON.parse(await fs.readFile(resolve(pluginRoot, ".codex-plugin/plugin.json"), "utf8"));
  const entries = marketplace.plugins.filter((entry) => entry.name === manifest.name);

  assert.equal(marketplace.name, "agent-governor");
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0], {
    name: "codex-quota-guard",
    source: { source: "local", path: "./plugins/codex-quota-guard" },
    policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
    category: "Productivity",
  });
  assert.equal(resolve(repositoryRoot, entries[0].source.path), pluginRoot);
  assert.equal((await fs.stat(resolve(pluginRoot, "skills/codex-quota-guard/SKILL.md"))).isFile(), true);
});
