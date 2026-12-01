#!/usr/bin/env node
// Lightweight Antigravity PostToolUse hook for the unified Unpaged side panel.
// Captures:
//   1. Plan status stamp edits (`**Status:** 🚀 EXECUTING` / `✅ BUILT` / `📋 PROPOSED`)
//      made through Unpaged's `element_update` or `batch_update_elements` tools.
//   2. Conversation bindings whenever `keys.mjs store <documentId>` succeeds,
//      so the desktop side panel knows which conversation owns each armed canvas.
//   3. GitHub pull requests created during the session (`gh pr create` without
//      `--dry-run` or GitHub MCP PR-creation tools), including multiple PRs and
//      PRs opened in other repositories, plus PR state-change cache invalidation.
// Skips locked background auto-architecture workers, never touches the network,
// never reads key secrets, never blocks, and always outputs `{}`.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { hardenWindowsCurrentDirectoryLookup } from "./auto-architecture-git.mjs";
import { inspectLockedSession } from "./auto-architecture-store.mjs";
import { extractAutoLockToken } from "./auto-architecture-worker-core.mjs";
import { isDocumentId } from "./listen-core.mjs";
import { hashLsAddress, isCliAppDataDir, readSidecarRuntime } from "./panel-listener.mjs";
import {
  extractKeysStoreDocumentId,
  isConversationId,
  parseStageFromStatusText,
} from "./plan-state-core.mjs";
import {
  bumpRepoPrInvalidation,
  extractPrUrlsFromTranscript,
  recordPendingPrCapture,
  recordRepoPullRequests,
  resolveGitRepoContext,
  updatePlanByDocumentId,
  writeListenerBinding,
} from "./plan-state.mjs";
import { GITHUB_PR_CREATE_TOOL } from "./pr-preview-core.mjs";
import {
  extractPrUrlsFromText,
  isPrCreateCommand,
  isPrStateChangingCommand,
  parsePrUrlInfo,
} from "./pr-status-core.mjs";

hardenWindowsCurrentDirectoryLookup();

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

function firstWorkingPath(input, toolArgs) {
  const candidates = [
    normalizeCandidatePath(toolArgs?.Cwd),
    normalizeCandidatePath(input?.cwd),
    ...(Array.isArray(input?.workspacePaths)
      ? input.workspacePaths.map(normalizeCandidatePath)
      : []),
  ];
  return candidates.find(Boolean) || null;
}

function sessionWorkspacePaths(input, toolArgs) {
  const raw = Array.isArray(input?.workspacePaths) && input.workspacePaths.length > 0
    ? input.workspacePaths.map(normalizeCandidatePath).filter(Boolean)
    : [normalizeCandidatePath(input?.cwd), normalizeCandidatePath(toolArgs?.Cwd)].filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const p of raw) {
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

function extractDirectResponseText(input) {
  const candidates = [
    input?.toolResponse,
    input?.tool_response,
    input?.output,
    input?.result,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
    if (candidate && typeof candidate === "object") {
      try {
        const serialized = JSON.stringify(candidate);
        if (serialized && serialized !== "{}") return serialized;
      } catch {
        // Ignore non-serializable values.
      }
    }
  }
  return "";
}

function isGitHubPrCreateCall(toolName, toolArgs) {
  if (toolName === "call_mcp_tool") {
    const server = String(toolArgs?.ServerName || "");
    const inner = String(toolArgs?.ToolName || "").trim();
    if (!inner) return false;
    if (GITHUB_PR_CREATE_TOOL.test(inner)) return true;
    return /github/i.test(server) && /^(create_pull_request|open_pull_request|pull_request_create|create_pr)$/i.test(inner);
  }
  return typeof toolName === "string" && GITHUB_PR_CREATE_TOOL.test(toolName);
}

async function captureCreatedPullRequests(input, toolArgs, { homeDir, now }) {
  const workspaceDirs = sessionWorkspacePaths(input, toolArgs);
  if (workspaceDirs.length === 0) return { action: "noop" };

  let prUrls = extractPrUrlsFromText(extractDirectResponseText(input)).map((item) => item.url);
  const transcriptPath = normalizeCandidatePath(input?.transcriptPath);
  const stepIdx = Number.isSafeInteger(input?.stepIdx) && input.stepIdx >= 0 ? input.stepIdx : null;

  let foundStep = prUrls.length > 0;
  if (prUrls.length === 0 && transcriptPath && stepIdx !== null) {
    const extracted = await extractPrUrlsFromTranscript(transcriptPath, stepIdx);
    foundStep = extracted.foundStep;
    prUrls = extracted.prUrls;
  }

  if (prUrls.length > 0) {
    if (workspaceDirs.length === 1) {
      const saved = await recordRepoPullRequests(workspaceDirs[0], { prUrls }, { homeDir, now });
      return saved ? { action: "pr-captured", prUrls } : { action: "noop" };
    }

    // Multi-root workspace: route each PR to the matching open repo by origin slug,
    // falling back to the primary workspace folder (or input.cwd's workspace).
    const contexts = [];
    for (const dir of workspaceDirs) {
      const ctx = await resolveGitRepoContext(dir).catch(() => null);
      if (ctx) contexts.push({ dir, ctx });
    }
    if (contexts.length === 0) return { action: "noop" };

    const inputCwd = normalizeCandidatePath(input?.cwd);
    const cwdCtx = inputCwd ? await resolveGitRepoContext(inputCwd).catch(() => null) : null;
    const defaultTarget =
      (cwdCtx && contexts.find((c) => c.ctx.commonRepoId === cwdCtx.commonRepoId)?.dir) ||
      contexts[0].dir;

    const byDir = new Map();
    for (const url of prUrls) {
      const info = parsePrUrlInfo(url);
      const matched =
        info && contexts.find((c) => c.ctx.originSlug && c.ctx.originSlug === info.repoSlug);
      const targetDir = matched ? matched.dir : defaultTarget;
      const list = byDir.get(targetDir) || [];
      list.push(url);
      byDir.set(targetDir, list);
    }
    let anySaved = false;
    for (const [dir, urls] of byDir.entries()) {
      const saved = await recordRepoPullRequests(dir, { prUrls: urls }, { homeDir, now });
      if (saved) anySaved = true;
    }
    return anySaved ? { action: "pr-captured", prUrls } : { action: "noop" };
  }

  // Transcript step not flushed yet: queue a short-lived local capture for the sidecar.
  if (!foundStep && transcriptPath && stepIdx !== null) {
    const inputCwd = normalizeCandidatePath(input?.cwd);
    let targetDir = workspaceDirs[0];
    if (workspaceDirs.length > 1 && inputCwd) {
      const cwdCtx = await resolveGitRepoContext(inputCwd).catch(() => null);
      if (cwdCtx) {
        for (const dir of workspaceDirs) {
          const ctx = await resolveGitRepoContext(dir).catch(() => null);
          if (ctx && ctx.commonRepoId === cwdCtx.commonRepoId) {
            targetDir = dir;
            break;
          }
        }
      }
    }
    const queued = await recordPendingPrCapture(
      targetDir,
      { transcriptPath, stepIdx },
      { homeDir, now }
    );
    return queued ? { action: "pr-capture-queued", stepIdx } : { action: "noop" };
  }

  return { action: "noop" };
}

function isUnpagedServerName(serverName) {
  return typeof serverName === "string" && /unpaged/i.test(serverName);
}

function extractMcpUnpagedCall(toolName, toolArgs) {
  if (toolName === "call_mcp_tool") {
    if (!isUnpagedServerName(toolArgs?.ServerName)) return null;
    const innerName = typeof toolArgs?.ToolName === "string" ? toolArgs.ToolName.trim() : "";
    const innerArgs =
      toolArgs?.Arguments && typeof toolArgs.Arguments === "object" && !Array.isArray(toolArgs.Arguments)
        ? toolArgs.Arguments
        : {};
    return innerName ? { tool: innerName, args: innerArgs } : null;
  }
  if (typeof toolName === "string" && /(?:^|__|-)(element_update|batch_update_elements)$/.test(toolName)) {
    if (toolName.includes("__") && !/unpaged/i.test(toolName)) return null;
    const clean = toolName.endsWith("batch_update_elements")
      ? "batch_update_elements"
      : "element_update";
    return { tool: clean, args: toolArgs || {} };
  }
  return null;
}

function extractStatusUpdateFromUnpagedCall(mcpCall) {
  if (!mcpCall || !mcpCall.args || !isDocumentId(mcpCall.args.documentId)) return null;
  if (mcpCall.tool === "element_update") {
    const text = mcpCall.args?.changes?.properties?.text;
    const stage = parseStageFromStatusText(text);
    return stage ? { documentId: mcpCall.args.documentId, stage } : null;
  }
  if (mcpCall.tool === "batch_update_elements" && Array.isArray(mcpCall.args.updates)) {
    for (const item of mcpCall.args.updates) {
      const text = item?.properties?.text ?? item?.changes?.properties?.text;
      const stage = parseStageFromStatusText(text);
      if (stage) {
        return { documentId: mcpCall.args.documentId, stage };
      }
    }
  }
  return null;
}

export async function handlePostToolState(
  input,
  {
    homeDir = homedir(),
    now = () => Date.now(),
    env = process.env,
  } = {}
) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { action: "noop" };
  }
  if (input.error) {
    return { action: "noop" };
  }
  if (env?.UNPAGED_AUTO_ARCH_WORKER === "1" || Boolean(env?.UNPAGED_AUTO_LOCK_POLICY_FILE?.trim())) {
    return { action: "noop" };
  }

  const conversationId = isConversationId(input.conversationId)
    ? input.conversationId.trim()
    : "";
  const promptLockToken = extractAutoLockToken(input.lastUserInput);
  for (const lockKey of [conversationId, promptLockToken]) {
    if (!lockKey) continue;
    const locked = await inspectLockedSession(lockKey, { homeDir, now }).catch(() => null);
    if (locked && locked.status !== "none") {
      return { action: "noop" };
    }
  }

  const toolName = typeof input.toolCall?.name === "string" ? input.toolCall.name.trim() : "";
  const toolArgs =
    input.toolCall?.args && typeof input.toolCall.args === "object" && !Array.isArray(input.toolCall.args)
      ? input.toolCall.args
      : {};
  const cwd = firstWorkingPath(input, toolArgs);

  if (toolName === "run_command") {
    const cmd = String(toolArgs.CommandLine || toolArgs.command || "");
    const documentId = extractKeysStoreDocumentId(cmd);
    if (documentId && conversationId) {
      // Never route terminal `agy` CLI sessions through a separately open Desktop sidecar.
      const envAppData = typeof env?.ANTIGRAVITY_APP_DATA_DIR === "string" ? env.ANTIGRAVITY_APP_DATA_DIR.trim() : "";
      if (isCliAppDataDir(envAppData)) {
        return { action: "noop" };
      }
      const runtime = await readSidecarRuntime({ homeDir }).catch(() => null);
      if (runtime) {
        const envLsHash = hashLsAddress(env?.ANTIGRAVITY_LS_ADDRESS || "");
        if (runtime.lsAddressHash && envLsHash !== runtime.lsAddressHash) {
          return { action: "noop" };
        }
        if (runtime.appDataDir && envAppData && runtime.appDataDir !== envAppData) {
          return { action: "noop" };
        }
      }
      const binding = await writeListenerBinding(
        {
          documentId,
          conversationId,
          cwd,
          requested: true,
        },
        { homeDir, now }
      );
      return binding ? { action: "binding", documentId, conversationId } : { action: "noop" };
    }
    if (isPrCreateCommand(cmd)) {
      return captureCreatedPullRequests(input, toolArgs, { homeDir, now });
    }
    if (isPrStateChangingCommand(cmd)) {
      const workspaceDirs = sessionWorkspacePaths(input, toolArgs);
      let bumped = false;
      for (const dir of workspaceDirs) {
        const res = await bumpRepoPrInvalidation(dir, { homeDir, now }).catch(() => null);
        if (res) bumped = true;
      }
      return bumped ? { action: "pr-invalidated" } : { action: "noop" };
    }
    return { action: "noop" };
  }

  if (isGitHubPrCreateCall(toolName, toolArgs)) {
    return captureCreatedPullRequests(input, toolArgs, { homeDir, now });
  }

  const mcpCall = extractMcpUnpagedCall(toolName, toolArgs);
  const statusUpdate = extractStatusUpdateFromUnpagedCall(mcpCall);
  if (statusUpdate) {
    const updated = await updatePlanByDocumentId(
      statusUpdate.documentId,
      { stage: statusUpdate.stage },
      { homeDir, cwd, now }
    );
    return updated
      ? { action: "plan-stage", documentId: statusUpdate.documentId, stage: statusUpdate.stage }
      : { action: "noop" };
  }

  return { action: "noop" };
}

async function main() {
  try {
    const raw = process.stdin.isTTY ? "" : await readStdin();
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    await handlePostToolState(parsed);
  } catch {
    // Fail open — never block interactive turns.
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
