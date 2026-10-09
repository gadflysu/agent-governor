import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const skillRoot = resolve(pluginRoot, "skills/codex-quota-guard");

test("shipped skill keeps quota waiting model-silent until explicit child exit", async () => {
  const [skill, contract] = await Promise.all([
    fs.readFile(resolve(skillRoot, "SKILL.md"), "utf8"),
    fs.readFile(resolve(skillRoot, "references/behavior-contract.md"), "utf8"),
  ]);

  assert.match(skill, /No model polling, reasoning, dispatch, user response, or other model activity is permitted/);
  assert.match(skill, /loop on `write_stdin`/);
  assert.match(skill, /explicit `exit_code` and no `session_id`/);
  assert.match(skill, /never use `functions\.wait` as a model-driven polling loop/);
  assert.match(contract, /one unresolved host tool invocation/);
  assert.match(contract, /returning an outer continuation such as `cell_id` to the model violates this contract/);
});
