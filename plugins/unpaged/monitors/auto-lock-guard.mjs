#!/usr/bin/env node
// PreToolUse hook enforcing strict read-only + single-canvas lock-down for
// background auto-architecture workers across Antigravity Desktop, `agy`,
// and `claude -p --restricted --settings`.
//
// Normal interactive conversations are left untouched:
// - Antigravity interactive chats return {"decision":"allow"}.
// - Claude Code interactive sessions return {} (never answers "allow").
// Locked background runs fail CLOSED on corrupt, expired, cancelled, or
// missing policy records and deny any out-of-worktree read, non-allowlisted
// tool, or Unpaged MCP call targeting a different documentId.

import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeLockedSession } from "./auto-architecture-core.mjs";
import { hardenWindowsCurrentDirectoryLookup } from "./auto-architecture-git.mjs";
import { inspectLockedSession } from "./auto-architecture-store.mjs";
import {
  AGY_READ_TOOLS,
  CLAUDE_READ_TOOLS,
  UNPAGED_MCP_SERVERS,
  evaluateLockedToolCall,
  extractAllFileToolPaths,
  extractAutoLockToken,
} from "./auto-architecture-worker-core.mjs";

hardenWindowsCurrentDirectoryLookup();

const MAX_POLICY_BYTES = 64 * 1024;
const SAFE_BRAIN_CONV_ID = /^[A-Za-z0-9_-]{1,128}$/;

function buildAntigravityExtraReadRoots({
  homeDir,
  env = process.env,
  conversationId = "",
  resolvePath = resolveCanonicalPath,
} = {}) {
  const roots = [];
  const baseDirs = new Set();
  if (typeof env?.ANTIGRAVITY_APP_DATA_DIR === "string" && env.ANTIGRAVITY_APP_DATA_DIR.trim()) {
    baseDirs.add(env.ANTIGRAVITY_APP_DATA_DIR.trim());
  }
  if (typeof homeDir === "string" && homeDir.trim()) {
    baseDirs.add(join(homeDir, ".gemini", "antigravity"));
    baseDirs.add(join(homeDir, ".gemini", "antigravity-cli"));
  }
  for (const baseDir of baseDirs) {
    for (const serverName of UNPAGED_MCP_SERVERS) {
      roots.push(resolvePath(join(baseDir, "mcp", serverName)));
    }
    if (
      typeof conversationId === "string" &&
      SAFE_BRAIN_CONV_ID.test(conversationId) &&
      !conversationId.startsWith("run-")
    ) {
      roots.push(resolvePath(join(baseDir, "brain", conversationId, ".system_generated", "steps")));
    }
  }
  return roots;
}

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

function isClaudeHookInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  return (
    input.hook_event_name === "PreToolUse" ||
    (typeof input.tool_name === "string" && !input.toolCall)
  );
}

function formatDeny(claudeMode, reason) {
  if (claudeMode) {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    };
  }
  return { decision: "deny", reason };
}

async function readPolicyFile(policyFilePath, { now = () => Date.now() } = {}) {
  if (typeof policyFilePath !== "string" || !policyFilePath.trim()) {
    return { status: "corrupt", session: null };
  }
  try {
    const raw = await readFile(policyFilePath.trim(), "utf8");
    if (!raw || Buffer.byteLength(raw, "utf8") > MAX_POLICY_BYTES) {
      return { status: "corrupt", session: null };
    }
    const record = normalizeLockedSession(raw);
    if (!record) return { status: "corrupt", session: null };
    if (record.cancelled) return { status: "cancelled", session: null };
    if (now() >= Date.parse(record.expiresAt)) return { status: "expired", session: null };
    return { status: "locked", session: record };
  } catch {
    return { status: "corrupt", session: null };
  }
}

export async function handlePreToolUse(
  input,
  {
    homeDir = homedir(),
    now = () => Date.now(),
    resolvePath = resolveCanonicalPath,
    env = process.env,
  } = {}
) {
  const claudeMode = isClaudeHookInput(input);
  const policyFile = typeof env?.UNPAGED_AUTO_LOCK_POLICY_FILE === "string"
    ? env.UNPAGED_AUTO_LOCK_POLICY_FILE.trim()
    : "";
  const isWorkerEnv = env?.UNPAGED_AUTO_ARCH_WORKER === "1" || Boolean(policyFile);

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return isWorkerEnv
      ? formatDeny(claudeMode, "Malformed PreToolUse payload in locked background architecture worker.")
      : claudeMode
        ? {}
        : { decision: "allow" };
  }

  let lockedSession = null;
  if (isWorkerEnv) {
    const inspected = await readPolicyFile(policyFile, { now });
    if (inspected.status !== "locked" || !inspected.session) {
      const detail =
        inspected.status === "expired"
          ? "Locked background architecture policy has expired; denying tool call safely."
          : inspected.status === "cancelled"
            ? "Locked background architecture run was cancelled; denying tool call safely."
            : "Locked background architecture policy is missing or unreadable; denying tool call safely.";
      return formatDeny(claudeMode, detail);
    }
    lockedSession = inspected.session;
  } else {
    if (claudeMode) {
      // Never intercept or answer allow for normal interactive Claude Code sessions.
      return {};
    }
    const conversationId = typeof input.conversationId === "string" ? input.conversationId.trim() : "";
    const promptLockToken = extractAutoLockToken(input.lastUserInput);
    if (!conversationId && !promptLockToken) {
      return { decision: "allow" };
    }
    const convInspected = conversationId
      ? await inspectLockedSession(conversationId, { homeDir, now })
      : { status: "none", session: null };
    const tokenInspected = promptLockToken
      ? await inspectLockedSession(promptLockToken, { homeDir, now })
      : { status: "none", session: null };

    for (const inspected of [convInspected, tokenInspected]) {
      if (inspected.status === "corrupt") {
        return formatDeny(
          false,
          "Locked background architecture session record is unreadable; denying tool call safely."
        );
      }
      if (inspected.status === "expired" || inspected.status === "cancelled") {
        return formatDeny(
          false,
          "Locked background architecture session has expired or been cancelled; denying tool call safely."
        );
      }
    }

    const activeInspected =
      convInspected.status === "locked" && convInspected.session
        ? convInspected
        : tokenInspected.status === "locked" && tokenInspected.session
          ? tokenInspected
          : null;
    if (!activeInspected) {
      // Not a background auto-architecture conversation — leave untouched.
      return { decision: "allow" };
    }
    lockedSession = activeInspected.session;
  }

  const toolName = claudeMode
    ? String(input.tool_name || "")
    : String(input.toolCall?.name || "");
  const toolArgs = claudeMode
    ? input.tool_input && typeof input.tool_input === "object"
      ? input.tool_input
      : {}
    : input.toolCall?.args && typeof input.toolCall.args === "object"
      ? input.toolCall.args
      : {};
  const rawCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : "";
  const canonicalCwd = rawCwd ? resolvePath(rawCwd) : "";

  const canonicalSession = {
    ...lockedSession,
    worktreePath: resolvePath(lockedSession.worktreePath),
  };

  let resolvedTargets = null;
  if (AGY_READ_TOOLS.includes(toolName) || CLAUDE_READ_TOOLS.includes(toolName)) {
    const { paths: rawTargets, invalid } = extractAllFileToolPaths(toolName, toolArgs);
    if (invalid) {
      return formatDeny(claudeMode, "Locked background architecture run received a malformed file path argument.");
    }
    if (rawTargets.length > 0) {
      // Resolve every present path key against hook cwd (or worktreePath) before canonicalizing
      // so multi-key mismatches (e.g. file_path inside worktree + AbsolutePath outside) always deny.
      const baseDir = rawCwd || lockedSession.worktreePath;
      resolvedTargets = rawTargets.map((rawTarget) => {
        const expanded =
          rawTarget.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawTarget)
            ? rawTarget
            : resolve(baseDir, rawTarget);
        return resolvePath(expanded);
      });
    } else if (toolName === "Glob" || toolName === "Grep") {
      resolvedTargets = canonicalCwd ? [canonicalCwd] : [];
    } else {
      resolvedTargets = [];
    }
  }

  const conversationId = typeof input.conversationId === "string" ? input.conversationId.trim() : "";
  const extraReadRoots = claudeMode
    ? []
    : buildAntigravityExtraReadRoots({ homeDir, env, conversationId, resolvePath });

  const evaluated = evaluateLockedToolCall({
    lockedSession: canonicalSession,
    toolName,
    toolArgs,
    resolvedPaths: resolvedTargets,
    cwd: canonicalCwd || null,
    extraReadRoots,
  });

  if (evaluated.decision === "deny") {
    return formatDeny(claudeMode, evaluated.reason);
  }
  if (claudeMode) {
    // On Claude Code, never answer "allow": --allowedTools handles approved tools,
    // while this hook solely denies violations of the single-canvas/worktree boundary.
    return {};
  }
  return evaluated;
}

async function main() {
  const isWorkerEnv =
    process.env.UNPAGED_AUTO_ARCH_WORKER === "1" ||
    Boolean(process.env.UNPAGED_AUTO_LOCK_POLICY_FILE?.trim());
  try {
    const raw = process.stdin.isTTY ? "" : await readStdin();
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    const out = await handlePreToolUse(parsed);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    if (isWorkerEnv) {
      const reason = "Locked background architecture guard failed closed.";
      process.stdout.write(
        `${JSON.stringify({
          decision: "deny",
          reason,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: reason,
          },
        })}\n`
      );
    } else {
      process.stdout.write('{"decision":"allow"}\n');
    }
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
