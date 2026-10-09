#!/usr/bin/env node

import { promises as fs } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));

export const canonicalRoot = resolve(scriptDirectory, "../skills/codex-quota-guard");
export const mirrorRoot = resolve(scriptDirectory, "../plugins/codex-quota-guard/skills/codex-quota-guard");

async function walk(root, directory = root, entries = new Map()) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const absolute = resolve(directory, entry.name);
    const path = relative(root, absolute);
    const metadata = await fs.lstat(absolute);
    const type = entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "unsupported";
    entries.set(path, { absolute, mode: metadata.mode & 0o777, type });
    if (entry.isDirectory()) await walk(root, absolute, entries);
  }
  return entries;
}

export async function verifySync() {
  const [canonical, mirror] = await Promise.all([walk(canonicalRoot), walk(mirrorRoot)]);
  const paths = [...new Set([...canonical.keys(), ...mirror.keys()])].sort();
  const errors = [];

  for (const path of paths) {
    const source = canonical.get(path);
    const copy = mirror.get(path);
    if (!source) { errors.push(`extra mirror path: ${path}`); continue; }
    if (!copy) { errors.push(`missing mirror path: ${path}`); continue; }
    if (source.type !== copy.type) { errors.push(`type mismatch: ${path}`); continue; }
    if (source.type === "unsupported") { errors.push(`unsupported path type: ${path}`); continue; }
    if (source.mode !== copy.mode) errors.push(`mode mismatch: ${path}`);
    if (source.type === "file") {
      const [sourceBytes, copyBytes] = await Promise.all([
        fs.readFile(source.absolute),
        fs.readFile(copy.absolute),
      ]);
      if (!sourceBytes.equals(copyBytes)) errors.push(`content mismatch: ${path}`);
    }
  }

  return errors;
}

async function main() {
  const errors = await verifySync();
  if (errors.length) {
    process.stderr.write(`${errors.join("\n")}\n`);
    return 1;
  }
  process.stdout.write(`PASS: plugin skill mirror matches ${canonicalRoot}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
