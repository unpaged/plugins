#!/usr/bin/env node
// Antigravity PostToolUse hook for run_command: triggers a quiet, non-blocking
// background default-branch architecture check after git/PR commands when the
// repository has Auto-update opted in. Returns {} immediately (<30 ms) and
// never blocks or modifies the user's active conversation.

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { shouldTriggerCheckForCommand } from "./auto-architecture-core.mjs";
import { hardenWindowsCurrentDirectoryLookup } from "./auto-architecture-git.mjs";
import { readCanvasLock, readSharedState } from "./auto-architecture-store.mjs";
import {
  buildDetachedCheckSpawnOptions,
  findGitRoot,
  readRepoPointer,
} from "./auto-architecture-sync.mjs";

hardenWindowsCurrentDirectoryLookup();

const __dirname = dirname(fileURLToPath(import.meta.url));
const SYNC_SCRIPT = join(__dirname, "auto-architecture-sync.mjs");

function readStdin() {
  return new Promise((resolvePromise) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      text += chunk;
    });
    process.stdin.on("end", () => resolvePromise(text));
    process.stdin.on("error", () => resolvePromise(text));
  });
}

function normalizeCandidatePath(entry) {
  if (typeof entry !== "string") return null;
  const trimmed = entry.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  return trimmed;
}

export function spawnDetachedAutoCheck(
  repoRoot,
  { owner = "antigravity", runner = "antigravity-desktop", spawnFn = spawn, homeDir = homedir() } = {}
) {
  try {
    const child = spawnFn(
      process.execPath,
      [SYNC_SCRIPT, "check", repoRoot, "--owner", owner, "--runner", runner],
      buildDetachedCheckSpawnOptions(repoRoot, { env: process.env, homeDir })
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function handlePostCommandHook(
  input,
  {
    homeDir = homedir(),
    now = () => Date.now(),
    spawnCheck = spawnDetachedAutoCheck,
  } = {}
) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { triggered: false };
  const args = input.toolCall?.args && typeof input.toolCall.args === "object" ? input.toolCall.args : {};
  const cmd = String(args.CommandLine || args.command || "");
  if (!cmd || !shouldTriggerCheckForCommand(cmd)) {
    return { triggered: false };
  }

  const candidates = [];
  const cwd = normalizeCandidatePath(args.Cwd || input.cwd);
  if (cwd) candidates.push(cwd);
  if (Array.isArray(input.workspacePaths)) {
    for (const p of input.workspacePaths) {
      const clean = normalizeCandidatePath(p);
      if (clean) candidates.push(clean);
    }
  }

  const seen = new Set();
  let triggered = false;
  for (const candidate of candidates) {
    const repoRoot = await findGitRoot(candidate).catch(() => null);
    if (!repoRoot || seen.has(repoRoot)) continue;
    seen.add(repoRoot);
    const pointer = await readRepoPointer(repoRoot).catch(() => null);
    if (!pointer) continue;
    const state = await readSharedState(pointer.documentId, { homeDir }).catch(() => null);
    if (!state?.autoUpdate) continue;
    if (state.error?.kind === "actionable") continue;
    const lock = await readCanvasLock(pointer.documentId, { homeDir, now }).catch(() => ({ locked: false }));
    if (lock.locked) continue;
    if (spawnCheck(repoRoot)) {
      triggered = true;
    }
  }
  return { triggered };
}

async function main() {
  try {
    const raw = process.stdin.isTTY ? "" : await readStdin();
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    await handlePostCommandHook(parsed);
  } catch {
    // Never block interactive shell turns.
  }
  process.stdout.write("{}\n");
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  main();
}
