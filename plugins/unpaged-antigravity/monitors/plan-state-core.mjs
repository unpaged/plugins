// Pure helpers for persistent visual-plan tracking and conversation-bound
// listener bindings in the Unpaged Antigravity plugin. Zero node:fs or timer
// imports so unit tests, CLI scripts, hooks, and the sidecar share one source
// of truth.
import { isDocumentId } from "./listen-core.mjs";
import {
  PR_URL_PATTERN,
  isPlanRecordFresh,
  parseGitHeadBranch,
} from "./pr-preview-core.mjs";

export const PLAN_STATUS_DIR_RELATIVE = ".gemini/unpaged/plan-status";
export const LISTENER_BINDINGS_DIR_RELATIVE = ".gemini/unpaged/listener-bindings";
export const PLAN_STAGES = Object.freeze(["proposed", "executing", "partial", "built"]);
export const MAX_RECENT_PLANS_PER_REPO = 20;
export const MAX_PLAN_STATE_BYTES = 64 * 1024;
export const PENDING_PROMOTION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export function sanitizeText(value, maxLen = 180) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen)
    .trim();
}

export function sanitizePath(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\r\n\t\x00-\x1f\x7f`]+/g, "").trim();
}

export function isConversationId(value) {
  return typeof value === "string" && SAFE_CONVERSATION_ID.test(value.trim());
}

export function validIsoDay(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!DAY_SHAPE.test(trimmed)) return null;
  const ms = Date.parse(`${trimmed}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === trimmed ? trimmed : null;
}

export function validIsoTimestamp(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function sanitizePrUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /[\s"'<>\\]/.test(trimmed)) return null;
  if (!PR_URL_PATTERN.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (!/\/pull\/\d+(?:\/)?$/.test(parsed.pathname)) return null;
    return `${parsed.origin}${parsed.pathname.replace(/\/$/, "")}`;
  } catch {
    return null;
  }
}

export function planBoardUrl(documentId) {
  return isDocumentId(documentId) ? `https://unpaged.io/document/${documentId}/edit` : null;
}

export function asBuiltBoardUrl(documentId, asBuiltNodeId) {
  if (!isDocumentId(documentId) || !isDocumentId(asBuiltNodeId)) return null;
  return `https://unpaged.io/document/${documentId}/edit?nodeId=${encodeURIComponent(asBuiltNodeId)}`;
}

/**
 * Extracts a plan lifecycle stage from a root status stamp text such as
 * `**Status:** 📋 PROPOSED`, `**Status:** 🚀 EXECUTING`, or `**Status:** ✅ BUILT`.
 */
export function parseStageFromStatusText(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!/^\*{0,2}status:\*{0,2}\s+/i.test(trimmed)) return null;
  if (/\bEXECUTING\b/i.test(trimmed)) return "executing";
  if (/\bBUILT\b/i.test(trimmed)) return "built";
  if (/\bPROPOSED\b/i.test(trimmed)) return "proposed";
  return null;
}

export function validBranchName(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  return parseGitHeadBranch(`ref: refs/heads/${value.trim()}`);
}

export function normalizePlanEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!isDocumentId(raw.documentId)) return null;
  const title = sanitizeText(raw.title || "", 180);
  const branch = validBranchName(raw.branch);
  const stage = typeof raw.stage === "string" && PLAN_STAGES.includes(raw.stage.trim().toLowerCase())
    ? raw.stage.trim().toLowerCase()
    : "proposed";
  const openTasks =
    Number.isSafeInteger(raw.openTasks) && raw.openTasks >= 0
      ? raw.openTasks
      : null;
  const asBuiltNodeId = isDocumentId(raw.asBuiltNodeId) ? raw.asBuiltNodeId : null;
  const asBuiltDate = validIsoDay(raw.asBuiltDate);
  const prUrl = sanitizePrUrl(raw.prUrl);
  let prNumber =
    Number.isSafeInteger(raw.prNumber) && raw.prNumber > 0
      ? raw.prNumber
      : null;
  if (!prNumber && prUrl) {
    const match = prUrl.match(/\/pull\/(\d+)$/);
    if (match) prNumber = Number(match[1]);
  }
  const prAttachedAt = validIsoTimestamp(raw.prAttachedAt);
  const updatedAt = validIsoTimestamp(raw.updatedAt) || new Date(0).toISOString();
  const createdAt = validIsoTimestamp(raw.createdAt) || updatedAt;
  return {
    documentId: raw.documentId,
    title,
    branch,
    stage,
    openTasks: stage === "partial" ? openTasks : null,
    asBuiltNodeId,
    asBuiltDate,
    prNumber,
    prUrl,
    prAttachedAt,
    createdAt,
    updatedAt,
  };
}

export function normalizeRepoPlanStore(raw) {
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const byDoc = new Map();
  const list = Array.isArray(parsed.entries) ? parsed.entries : [];
  for (const item of list) {
    const entry = normalizePlanEntry(item);
    if (!entry) continue;
    const prev = byDoc.get(entry.documentId);
    if (!prev || Date.parse(entry.updatedAt) >= Date.parse(prev.updatedAt)) {
      byDoc.set(entry.documentId, entry);
    }
  }
  const entries = [...byDoc.values()]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, MAX_RECENT_PLANS_PER_REPO);
  return {
    version: 1,
    commonRepoId: sanitizePath(parsed.commonRepoId || ""),
    entries,
  };
}

/**
 * Merges a partial plan update into the repository store without losing
 * previously recorded fields (title, branch, as-built link, PR link).
 */
export function upsertPlanEntry(store, patch, nowIso = new Date().toISOString()) {
  if (!patch || typeof patch !== "object" || !isDocumentId(patch.documentId)) {
    return store && Array.isArray(store.entries)
      ? store
      : { version: 1, commonRepoId: "", entries: [] };
  }
  const normalizedNow = validIsoTimestamp(nowIso) || new Date().toISOString();
  const base = normalizeRepoPlanStore(store) || {
    version: 1,
    commonRepoId: sanitizePath(patch.commonRepoId || ""),
    entries: [],
  };
  const existing = base.entries.find((e) => e.documentId === patch.documentId) || null;
  const incomingTitle = typeof patch.title === "string" ? sanitizeText(patch.title, 180) : "";
  const incomingBranch = validBranchName(patch.branch);
  const incomingStage =
    typeof patch.stage === "string" && PLAN_STAGES.includes(patch.stage.trim().toLowerCase())
      ? patch.stage.trim().toLowerCase()
      : null;

  // Resolve branch: keep an explicit feature branch, or promote a pending entry
  // (`branch: null`) onto the caller's feature branch once created.
  let resolvedBranch = existing?.branch ?? null;
  if (incomingBranch && !patch.isDefaultBranch) {
    resolvedBranch = incomingBranch;
  } else if (!existing && patch.isDefaultBranch) {
    resolvedBranch = null;
  }

  const nextStage = incomingStage ?? existing?.stage ?? "proposed";
  const nextOpenTasks =
    nextStage === "partial"
      ? (Number.isSafeInteger(patch.openTasks) && patch.openTasks >= 0
          ? patch.openTasks
          : existing?.openTasks ?? null)
      : null;
  const nextAsBuiltNodeId = isDocumentId(patch.asBuiltNodeId)
    ? patch.asBuiltNodeId
    : existing?.asBuiltNodeId ?? null;
  const nextAsBuiltDate = validIsoDay(patch.asBuiltDate) ?? existing?.asBuiltDate ?? null;
  const nextPrUrl = sanitizePrUrl(patch.prUrl) ?? existing?.prUrl ?? null;
  let nextPrNumber =
    Number.isSafeInteger(patch.prNumber) && patch.prNumber > 0
      ? patch.prNumber
      : existing?.prNumber ?? null;
  if (!nextPrNumber && nextPrUrl) {
    const match = nextPrUrl.match(/\/pull\/(\d+)$/);
    if (match) nextPrNumber = Number(match[1]);
  }
  const nextPrAttachedAt =
    validIsoTimestamp(patch.prAttachedAt) ??
    (patch.prUrl || patch.prNumber ? normalizedNow : existing?.prAttachedAt ?? null);

  const merged = normalizePlanEntry({
    documentId: patch.documentId,
    title: incomingTitle || existing?.title || "",
    branch: resolvedBranch,
    stage: nextStage,
    openTasks: nextOpenTasks,
    asBuiltNodeId: nextAsBuiltNodeId,
    asBuiltDate: nextAsBuiltDate,
    prNumber: nextPrNumber,
    prUrl: nextPrUrl,
    prAttachedAt: nextPrAttachedAt,
    createdAt: existing?.createdAt || normalizedNow,
    updatedAt: normalizedNow,
  });

  const rest = base.entries.filter((e) => e.documentId !== patch.documentId);
  const nextEntries = [merged, ...rest]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, MAX_RECENT_PLANS_PER_REPO);

  return {
    version: 1,
    commonRepoId: base.commonRepoId || sanitizePath(patch.commonRepoId || ""),
    entries: nextEntries,
  };
}

function decoratePlanForView(entry) {
  if (!entry) return null;
  return {
    ...entry,
    boardUrl: planBoardUrl(entry.documentId),
    asBuiltUrl: asBuiltBoardUrl(entry.documentId, entry.asBuiltNodeId),
  };
}

/**
 * Selects the current branch's plan (promoting a fresh pending plan drafted on
 * the default branch when the feature branch has none yet) plus the collapsed
 * list of recent plans from other branches in the same repository.
 */
export function selectRepoPlanView(
  store,
  { branch = null, isDefaultBranch = false, nowMs = Date.now() } = {}
) {
  const normalized = normalizeRepoPlanStore(store) || { version: 1, commonRepoId: "", entries: [] };
  const cleanBranch = validBranchName(branch);
  let current = null;
  let promotedFromPending = false;
  let pendingOnDefault = false;

  if (cleanBranch && !isDefaultBranch) {
    current = normalized.entries.find((e) => e.branch === cleanBranch) || null;
    if (!current) {
      const pending = normalized.entries.find(
        (e) =>
          e.branch === null &&
          isPlanRecordFresh(e.updatedAt, PENDING_PROMOTION_MAX_AGE_MS, nowMs)
      );
      if (pending) {
        current = pending;
        promotedFromPending = true;
      }
    }
  } else {
    const pending = normalized.entries.find(
      (e) =>
        e.branch === null &&
        isPlanRecordFresh(e.updatedAt, PENDING_PROMOTION_MAX_AGE_MS, nowMs)
    );
    if (pending) {
      current = pending;
      pendingOnDefault = true;
    }
  }

  const currentId = current?.documentId ?? null;
  const recent = normalized.entries
    .filter((e) => e.documentId !== currentId)
    .map(decoratePlanForView);

  return {
    branch: cleanBranch,
    isDefaultBranch: Boolean(isDefaultBranch),
    current: decoratePlanForView(current),
    promotedFromPending,
    pendingOnDefault,
    recent,
  };
}

export function normalizeListenerBinding(raw) {
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (!isDocumentId(parsed.documentId)) return null;
  const conversationId = isConversationId(parsed.conversationId)
    ? parsed.conversationId.trim()
    : null;
  const cwd = sanitizePath(parsed.cwd || "") || null;
  const commonRepoId = sanitizePath(parsed.commonRepoId || "") || null;
  const title = sanitizeText(parsed.title || "", 180);
  const armedAt = validIsoTimestamp(parsed.armedAt) || new Date(0).toISOString();
  const requested = Boolean(parsed.requested);
  const requestedAt = validIsoTimestamp(parsed.requestedAt);
  const sidecarPid =
    Number.isSafeInteger(parsed.sidecarPid) && parsed.sidecarPid > 0
      ? parsed.sidecarPid
      : null;
  return {
    documentId: parsed.documentId,
    conversationId,
    cwd,
    commonRepoId,
    title,
    armedAt,
    requested,
    requestedAt,
    sidecarPid,
  };
}

/**
 * Extracts `documentId` from a `keys.mjs store <documentId>` or
 * `keys.mjs arm-desktop <documentId>` command string. Returns null otherwise.
 */
export function extractKeysStoreDocumentId(commandLine) {
  if (typeof commandLine !== "string" || !commandLine) return null;
  const match = commandLine.match(
    /\bkeys\.mjs["']?\s+(?:store|arm-desktop)\s+["']?([A-Za-z0-9_-]{8,128})["']?(?:\s|$)/
  );
  if (!match) return null;
  return isDocumentId(match[1]) ? match[1] : null;
}

export function planActionPrompt(
  action,
  { repoName = "", repoRoot = "", branch = null, documentId = null } = {}
) {
  const cleanName = sanitizeText(repoName, 120).replace(/["`]+/g, "");
  const cleanRoot = sanitizePath(repoRoot);
  const cleanBranch = validBranchName(branch);
  const rootClause = cleanRoot ? ` at \`${cleanRoot}\`` : "";
  const branchClause = cleanBranch ? ` on branch \`${cleanBranch}\`` : "";
  const target = `${cleanName ? `repository "${cleanName}"` : "this repository"}${rootClause}${branchClause}`;

  if (action === "create") {
    return `The user clicked Create visual plan in the Unpaged side panel for ${target}. Run the \`visual-plan\` skill now to render this session's current plan (or ask what feature to plan if none exists in this chat yet), save its local status via \`monitors/plans.mjs record\`, and arm comment listening.`;
  }
  if (action === "as-built") {
    const idClause = isDocumentId(documentId) ? ` for canvas ${documentId}` : "";
    return `The user clicked Compile as-built in the Unpaged side panel for ${target}${idClause}. Run the \`as-built\` skill now${isDocumentId(documentId) ? ` with \`${documentId}\`` : ""} to compile the dated as-built record, stamp the plan if complete, and save the updated stage via \`monitors/plans.mjs status\`.`;
  }
  if (action === "sync") {
    if (!isDocumentId(documentId)) {
      throw new Error("Plan sync requires a valid documentId");
    }
    return `The user clicked Sync plan in the Unpaged side panel for ${target} (canvas ${documentId}). Read ONLY Unpaged's \`document_get\` MCP tool with \`{"documentId": "${documentId}"}\`, check its title, root \`Status:\` stamp, and latest \`As built\` child node without editing the canvas or running git, update local state with \`monitors/plans.mjs status ${documentId} <proposed|executing|partial|built>\`, and reply in one short sentence.`;
  }
  throw new Error(`Unsupported plan action: ${String(action)}`);
}
