#!/usr/bin/env node

import { promises as fs } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { canonicalRoot, mirrorRoot, verifySync } from "./verify-codex-quota-guard-sync.mjs";

async function copyTree(sourceRoot, sourceDirectory = sourceRoot) {
  for (const entry of await fs.readdir(sourceDirectory, { withFileTypes: true })) {
    const source = resolve(sourceDirectory, entry.name);
    const path = relative(sourceRoot, source);
    const destination = resolve(mirrorRoot, path);
    const metadata = await fs.lstat(source);

    if (entry.isDirectory()) {
      await fs.mkdir(destination, { recursive: true, mode: metadata.mode & 0o777 });
      await fs.chmod(destination, metadata.mode & 0o777);
      await copyTree(sourceRoot, source);
      continue;
    }
    if (!entry.isFile()) throw new Error(`unsupported canonical path type: ${path}`);
    await fs.mkdir(dirname(destination), { recursive: true });
    await fs.copyFile(source, destination);
    await fs.chmod(destination, metadata.mode & 0o777);
  }
}

process.stdout.write(`Canonical: ${canonicalRoot}\nMirror: ${mirrorRoot}\n`);
await fs.mkdir(mirrorRoot, { recursive: true });
await copyTree(canonicalRoot);

const errors = await verifySync();
if (errors.length) {
  process.stderr.write(`${errors.join("\n")}\n`);
  process.stderr.write("Sync copied canonical files but did not delete stale mirror paths.\n");
  process.exitCode = 2;
} else {
  process.stdout.write("PASS: plugin skill mirror synchronized\n");
}
