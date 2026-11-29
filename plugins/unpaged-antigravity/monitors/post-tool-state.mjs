#!/usr/bin/env node
// Lightweight Antigravity PostToolUse hook for the unified Unpaged side panel.
// Captures:
//   1. Plan status stamp edits (`**Status:** 🚀 EXECUTING` / `✅ BUILT` / `📋 PROPOSED`)
//      made through Unpaged's `element_update` or `batch_update_elements` tools.
//   2. Conversation bindings whenever `keys.mjs store <documentId>` succeeds,
//      so the desktop side panel knows which conversation owns each armed canvas.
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
import { updatePlanByDocumentId, writeListenerBinding } from "./plan-state.mjs";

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
    return { action: "noop" };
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
