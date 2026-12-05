#!/usr/bin/env node
// Verifies (or with --sync, copies) byte-for-byte parity between the canonical
// shared OAuth store and stdio MCP bridge under packages/unpaged-cli/src/ and
// the bundled copies inside plugins/unpaged, plugins/unpaged-antigravity, and
// plugins/unpaged-codex.

import { chmod, copyFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

export const BRIDGE_FILES = [
  "auth-store.mjs",
  "local-store.mjs",
  "mcp-bridge.mjs",
  "update-check-core.mjs",
  "update-check.mjs",
];

export const TARGET_DIRS = [
  "plugins/unpaged/monitors",
  "plugins/unpaged-antigravity/monitors",
  "plugins/unpaged-codex/runtime",
];

export async function syncBridgeFiles(root = REPO_ROOT) {
  const copied = [];
  for (const relTargetDir of TARGET_DIRS) {
    const absTargetDir = join(root, relTargetDir);
    await mkdir(absTargetDir, { recursive: true });
    for (const file of BRIDGE_FILES) {
      const src = join(root, "packages/unpaged-cli/src", file);
      const dest = join(absTargetDir, file);
      await copyFile(src, dest);
      if (process.platform !== "win32" && file === "mcp-bridge.mjs") {
        await chmod(dest, 0o755);
      }
      copied.push(join(relTargetDir, file));
    }
  }
  return copied;
}

export async function checkBridgeParity(root = REPO_ROOT) {
  const mismatches = [];
  for (const file of BRIDGE_FILES) {
    const srcRel = join("packages/unpaged-cli/src", file);
    const expected = await readFile(join(root, srcRel));
    for (const relTargetDir of TARGET_DIRS) {
      const targetRel = join(relTargetDir, file);
      let actual;
      try {
        actual = await readFile(join(root, targetRel));
      } catch (error) {
        mismatches.push(`${targetRel} (missing: ${error?.code ?? "read_failed"})`);
        continue;
      }
      if (!expected.equals(actual)) {
        mismatches.push(`${targetRel} differs from ${srcRel}`);
      }
    }
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Bundled MCP bridge parity check failed:\n- ${mismatches.join("\n- ")}\nRun: node scripts/check-bridge-parity.mjs --sync`,
    );
  }
  return TARGET_DIRS.length * BRIDGE_FILES.length;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const doSync = process.argv.includes("--sync");
  try {
    if (doSync) {
      const copied = await syncBridgeFiles();
      process.stdout.write(`Synced ${copied.length} bridge files.\n`);
    } else {
      const checked = await checkBridgeParity();
      process.stdout.write(`Bridge parity ok (${checked} bundled files match canonical source).\n`);
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
