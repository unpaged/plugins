#!/usr/bin/env node
// Verifies byte-for-byte parity between the shared auto-architecture modules
// in plugins/unpaged/monitors/ and plugins/unpaged-antigravity/monitors/,
// enforces the 24,000-byte Antigravity skill/reference loader cap, and checks
// shared Warm Paper / date-note / shortcut / anti-regression invariants across
// Antigravity, Claude Code, and Codex docs.

import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

export const SHARED_AUTO_ARCH_FILES = Object.freeze([
  "auto-architecture-core.mjs",
  "auto-architecture-git.mjs",
  "auto-architecture-mcp.mjs",
  "auto-architecture-store.mjs",
  "auto-architecture-sync.mjs",
  "auto-architecture-worker-core.mjs",
  "auto-architecture-worker.mjs",
  "auto-architecture-worker.test.mjs",
  "auto-architecture.test.mjs",
  "auto-lock-guard.mjs",
]);

export const MAX_AGY_LOADER_BYTES = 24_000;

export const REQUIRED_ARCH_DOC_TOKENS = Object.freeze([
  "#f6efe3",
  "**Checked:**",
  "**Behind since:**",
  "compared at ",
  "redraw",
  "[at]agent",
  "docs/adr/**",
]);

export const FORBIDDEN_DOC_TOKENS = Object.freeze([
  "(omit folderId)",
  "Backspace for overview",
  "G for map",
]);

async function collectMarkdownFiles(dirPath) {
  const entries = await readdir(dirPath, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectMarkdownFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(full);
    }
  }
  return files.sort();
}

export async function checkArchitectureParity(root = REPO_ROOT) {
  const errors = [];

  // 1. Byte-for-byte monitor parity.
  for (const file of SHARED_AUTO_ARCH_FILES) {
    const relA = join("plugins/unpaged/monitors", file);
    const relB = join("plugins/unpaged-antigravity/monitors", file);
    let bufA;
    let bufB;
    try {
      bufA = await readFile(join(root, relA));
    } catch (err) {
      errors.push(`${relA} (missing: ${err?.code ?? "read_failed"})`);
      continue;
    }
    try {
      bufB = await readFile(join(root, relB));
    } catch (err) {
      errors.push(`${relB} (missing: ${err?.code ?? "read_failed"})`);
      continue;
    }
    if (!bufA.equals(bufB)) {
      errors.push(`${relA} differs from ${relB}`);
    }
  }

  // 2. Antigravity architecture docs size limit + required shared contract tokens.
  const agyArchDir = join(root, "plugins/unpaged-antigravity/skills/architecture");
  let agyMdFiles = [];
  try {
    agyMdFiles = await collectMarkdownFiles(agyArchDir);
  } catch (err) {
    errors.push(`plugins/unpaged-antigravity/skills/architecture (unreadable: ${err?.code ?? "read_failed"})`);
  }
  if (agyMdFiles.length === 0) {
    errors.push("plugins/unpaged-antigravity/skills/architecture contains no markdown files");
  }

  let combinedAgyText = "";
  for (const absFile of agyMdFiles) {
    const content = await readFile(absFile, "utf8");
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes >= MAX_AGY_LOADER_BYTES) {
      errors.push(`${absFile} is ${bytes} bytes (must be < ${MAX_AGY_LOADER_BYTES})`);
    }
    combinedAgyText += `\n${content}`;
    for (const forbidden of FORBIDDEN_DOC_TOKENS) {
      if (content.includes(forbidden)) {
        errors.push(`${absFile} contains forbidden legacy token: ${forbidden}`);
      }
    }
  }

  // 3. Claude/Copilot architecture command contract + forbidden-token checks.
  const claudeArchPath = join(root, "plugins/unpaged/commands/architecture.md");
  let claudeArchText = "";
  try {
    claudeArchText = await readFile(claudeArchPath, "utf8");
  } catch (err) {
    errors.push(`plugins/unpaged/commands/architecture.md (missing: ${err?.code ?? "read_failed"})`);
  }

  if (combinedAgyText) {
    for (const token of REQUIRED_ARCH_DOC_TOKENS) {
      if (!combinedAgyText.includes(token)) {
        errors.push(`Antigravity architecture skill/references missing required token: ${token}`);
      }
    }
  }
  if (claudeArchText) {
    for (const token of REQUIRED_ARCH_DOC_TOKENS) {
      if (!claudeArchText.includes(token)) {
        errors.push(`plugins/unpaged/commands/architecture.md missing required token: ${token}`);
      }
    }
    for (const forbidden of FORBIDDEN_DOC_TOKENS) {
      if (claudeArchText.includes(forbidden)) {
        errors.push(`plugins/unpaged/commands/architecture.md contains forbidden legacy token: ${forbidden}`);
      }
    }
  }

  // 4. Visual-plan shortcut regression check across all 3 plugins.
  for (const rel of [
    "plugins/unpaged-antigravity/skills/visual-plan/SKILL.md",
    "plugins/unpaged/commands/visual-plan.md",
    "plugins/unpaged-codex/skills/visual-plan/SKILL.md",
  ]) {
    let text = "";
    try {
      text = await readFile(join(root, rel), "utf8");
    } catch (err) {
      errors.push(`${rel} (missing: ${err?.code ?? "read_failed"})`);
      continue;
    }
    for (const forbidden of FORBIDDEN_DOC_TOKENS) {
      if (text.includes(forbidden)) {
        errors.push(`${rel} contains forbidden legacy token: ${forbidden}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Architecture parity check failed:\n- ${errors.join("\n- ")}`);
  }

  return {
    monitorFilesChecked: SHARED_AUTO_ARCH_FILES.length,
    agyMarkdownFilesChecked: agyMdFiles.length,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const summary = await checkArchitectureParity();
    process.stdout.write(
      `Architecture parity ok (${summary.monitorFilesChecked} monitor files, ${summary.agyMarkdownFilesChecked} Antigravity docs).\n`
    );
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
