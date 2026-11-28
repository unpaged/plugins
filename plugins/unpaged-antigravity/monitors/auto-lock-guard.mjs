#!/usr/bin/env node
// Antigravity PreToolUse hook enforcing strict read-only + single-canvas
// lock-down for registered background auto-architecture conversations.
// Normal interactive conversations return {"decision":"allow"} immediately
// without interfering with user rules.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectLockedSession } from "./auto-architecture-store.mjs";
import { AGY_READ_TOOLS, evaluateLockedToolCall } from "./auto-architecture-worker-core.mjs";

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

/**
 * Resolves symlinks even when the leaf path does not yet exist by walking up
 * to the deepest existing ancestor, running `realpathSync` there, and rejoining
 * the remaining relative segments. Prevents symlink-ancestor escapes.
 */
export function resolveCanonicalPath(pathStr) {
  if (typeof pathStr !== "string" || !pathStr.trim()) return "";
  let current = resolve(pathStr);
  const tail = [];
  for (let depth = 0; depth < 128; depth++) {
    try {
      const real = realpathSync(current);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return tail.length > 0 ? join(current, ...tail.reverse()) : current;
      }
      tail.push(basename(current));
      current = parent;
    }
  }
  return resolve(pathStr);
}

export async function handlePreToolUse(
  input,
  {
    homeDir = homedir(),
    now = () => Date.now(),
    resolvePath = resolveCanonicalPath,
  } = {}
) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { decision: "allow" };
  }
  const conversationId = typeof input.conversationId === "string" ? input.conversationId.trim() : "";
  if (!conversationId) {
    return { decision: "allow" };
  }
  const inspected = await inspectLockedSession(conversationId, { homeDir, now });
  if (inspected.status === "corrupt") {
    return {
      decision: "deny",
      reason: "Locked background architecture session record is unreadable; denying tool call safely.",
    };
  }
  if (inspected.status !== "locked" || !inspected.session) {
    // Not a background auto-architecture conversation — leave untouched.
    return { decision: "allow" };
  }
  const lockedSession = inspected.session;

  const toolName = String(input.toolCall?.name || "");
  const toolArgs = input.toolCall?.args && typeof input.toolCall.args === "object" ? input.toolCall.args : {};
  const canonicalSession = {
    ...lockedSession,
    worktreePath: resolvePath(lockedSession.worktreePath),
  };

  let resolvedTarget = null;
  if (AGY_READ_TOOLS.includes(toolName)) {
    const rawTarget = String(
      toolArgs.AbsolutePath ||
        toolArgs.Path ||
        toolArgs.File ||
        toolArgs.DirectoryPath ||
        toolArgs.SearchDirectory ||
        toolArgs.SearchPath ||
        toolArgs.path ||
        ""
    );
    resolvedTarget = rawTarget ? resolvePath(rawTarget) : "";
  }

  return evaluateLockedToolCall({
    lockedSession: canonicalSession,
    toolName,
    toolArgs,
    resolvedPath: resolvedTarget,
  });
}

async function main() {
  try {
    const raw = process.stdin.isTTY ? "" : await readStdin();
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    const out = await handlePreToolUse(parsed);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write('{"decision":"allow"}\n');
  }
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
