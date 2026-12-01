// Pure helpers for persistent visual-plan tracking and conversation-bound
// listener bindings in the Unpaged Antigravity plugin. Zero node:fs or timer
// imports so unit tests, CLI scripts, hooks, and the sidecar share one source
// of truth.
import { isDocumentId } from "./listen-core.mjs";
import {
  isPlanRecordFresh,
  parseGitHeadBranch,
} from "./pr-preview-core.mjs";
import {
  MAX_PRS_PER_PLAN,
  parsePrUrlInfo,
} from "./pr-status-core.mjs";

export const PLAN_STATUS_DIR_RELATIVE = ".gemini/unpaged/plan-status";
export const LISTENER_BINDINGS_DIR_RELATIVE = ".gemini/unpaged/listener-bindings";
export const PLAN_STAGES = Object.freeze(["proposed", "executing", "partial", "built"]);
export const MAX_RECENT_PLANS_PER_REPO = 20;
export const MAX_BRANCH_PR_BUCKETS = 20;
export const MAX_PENDING_PR_CAPTURES = 10;
export const PENDING_PR_CAPTURE_TTL_MS = 5 * 60 * 1000;
export const MAX_PLAN_STATE_BYTES = 128 * 1024;
export const PENDING_PROMOTION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

function pathSegments(pathStr) {
  if (typeof pathStr !== "string" || !pathStr.trim()) return [];
  return pathStr
    .trim()
    .replace(/[\\/]+$/, "")
    .split(/[\\/]+/)
    .filter((seg) => seg && seg !== "." && seg !== ".." && !/^[A-Za-z]:$/.test(seg));
}

/**
 * Derives the display repository name from `commonGitDir` (so linked git
 * worktrees show the repository name rather than the worktree folder name),
 * falling back to `repoTopLevel`.
 */
export function deriveRepoName(repoTopLevel, commonGitDir = null) {
  const commonParts = pathSegments(commonGitDir);
  if (commonParts.length > 0) {
    const commonBase = commonParts[commonParts.length - 1];
    if (commonBase.startsWith(".")) {
      if (commonParts.length >= 2) {
        return commonParts[commonParts.length - 2];
      }
    } else {
      return commonBase.endsWith(".git") && commonBase.length > 4
        ? commonBase.slice(0, -4)
        : commonBase;
    }
  }
  const topParts = pathSegments(repoTopLevel);
  return topParts.length > 0 ? topParts[topParts.length - 1] : "";
}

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
  return parsePrUrlInfo(value)?.url ?? null;
}

export function normalizePrRecord(raw, fallbackAddedAt = null) {
  const rawUrl = typeof raw === "string" ? raw : raw?.url;
  const info = parsePrUrlInfo(rawUrl);
  if (!info) return null;
  const addedAt =
    validIsoTimestamp(typeof raw === "object" && raw ? raw.addedAt : null) ||
    validIsoTimestamp(fallbackAddedAt) ||
    null;
  return {
    number: info.number,
    url: info.url,
    repoSlug: info.repoSlug,
    repoName: info.repoName,
    addedAt,
  };
}

export function mergePrRecords(existingList, incomingList, fallbackAddedAt = null) {
  const byKey = new Map();
  const order = [];
  const addItem = (raw, fallbackTs) => {
    const rec = normalizePrRecord(raw, fallbackTs);
    if (!rec) return;
    const key = rec.url.toLowerCase();
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, rec);
      order.push(key);
    } else if (!prev.addedAt && rec.addedAt) {
      byKey.set(key, { ...prev, addedAt: rec.addedAt });
    }
  };
  if (Array.isArray(existingList)) {
    for (const item of existingList) addItem(item, null);
  }
  if (Array.isArray(incomingList)) {
    for (const item of incomingList) addItem(item, fallbackAddedAt);
  }
  const merged = order.map((key) => byKey.get(key));
  return merged.length > MAX_PRS_PER_PLAN
    ? merged.slice(merged.length - MAX_PRS_PER_PLAN)
    : merged;
}

function normalizePendingPrCapture(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const transcriptPath = sanitizePath(raw.transcriptPath || "");
  if (!transcriptPath || !transcriptPath.endsWith(".jsonl")) return null;
  if (!Number.isSafeInteger(raw.stepIdx) || raw.stepIdx < 0) return null;
  const createdAt = validIsoTimestamp(raw.createdAt);
  if (!createdAt) return null;
  return {
    transcriptPath,
    stepIdx: raw.stepIdx,
    branch: validBranchName(raw.branch),
    isDefaultBranch: Boolean(raw.isDefaultBranch),
    documentId: isDocumentId(raw.documentId) ? raw.documentId : null,
    createdAt,
  };
}

function emptyRepoPlanStore(commonRepoId = "") {
  return {
    version: 1,
    commonRepoId: sanitizePath(commonRepoId),
    entries: [],
    branchPrs: {},
    pendingPrCaptures: [],
    prInvalidatedAt: null,
  };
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
  const updatedAt = validIsoTimestamp(raw.updatedAt) || new Date(0).toISOString();
  const createdAt = validIsoTimestamp(raw.createdAt) || updatedAt;
  const legacyPrUrl = sanitizePrUrl(raw.prUrl);
  const legacyPrAttachedAt = validIsoTimestamp(raw.prAttachedAt);
  const legacySeed = legacyPrUrl
    ? [{ url: legacyPrUrl, addedAt: legacyPrAttachedAt || updatedAt }]
    : [];
  const prs = mergePrRecords(Array.isArray(raw.prs) ? raw.prs : [], legacySeed, legacyPrAttachedAt || updatedAt);
  const latestPr = prs.length > 0 ? prs[prs.length - 1] : null;
  const prUrl = latestPr?.url ?? null;
  const prNumber =
    latestPr?.number ??
    (Number.isSafeInteger(raw.prNumber) && raw.prNumber > 0 ? raw.prNumber : null);
  const prAttachedAt = legacyPrAttachedAt ?? latestPr?.addedAt ?? null;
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
    prs,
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

  const rawBranchPrs =
    parsed.branchPrs && typeof parsed.branchPrs === "object" && !Array.isArray(parsed.branchPrs)
      ? parsed.branchPrs
      : {};
  const branchBuckets = [];
  for (const [rawBranch, items] of Object.entries(rawBranchPrs)) {
    const cleanBranch = validBranchName(rawBranch);
    if (!cleanBranch || !Array.isArray(items)) continue;
    const merged = mergePrRecords([], items, null);
    if (merged.length === 0) continue;
    const latestMs = merged.reduce((max, item) => {
      const ts = item.addedAt ? Date.parse(item.addedAt) : 0;
      return Number.isFinite(ts) && ts > max ? ts : max;
    }, 0);
    branchBuckets.push({ branch: cleanBranch, items: merged, latestMs });
  }
  branchBuckets.sort((a, b) => b.latestMs - a.latestMs);
  const branchPrs = {};
  for (const bucket of branchBuckets.slice(0, MAX_BRANCH_PR_BUCKETS)) {
    branchPrs[bucket.branch] = bucket.items;
  }

  const pendingSeen = new Set();
  const pendingPrCaptures = [];
  if (Array.isArray(parsed.pendingPrCaptures)) {
    for (const item of parsed.pendingPrCaptures) {
      const clean = normalizePendingPrCapture(item);
      if (!clean) continue;
      const key = `${clean.transcriptPath}\n${clean.stepIdx}`;
      if (pendingSeen.has(key)) continue;
      pendingSeen.add(key);
      pendingPrCaptures.push(clean);
    }
  }
  pendingPrCaptures.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  return {
    version: 1,
    commonRepoId: sanitizePath(parsed.commonRepoId || ""),
    entries,
    branchPrs,
    pendingPrCaptures: pendingPrCaptures.slice(0, MAX_PENDING_PR_CAPTURES),
    prInvalidatedAt: validIsoTimestamp(parsed.prInvalidatedAt),
  };
}

/**
 * Merges a partial plan update into the repository store without losing
 * previously recorded fields (title, branch, as-built link, PR links).
 */
export function upsertPlanEntry(store, patch, nowIso = new Date().toISOString()) {
  if (!patch || typeof patch !== "object" || !isDocumentId(patch.documentId)) {
    return normalizeRepoPlanStore(store) || emptyRepoPlanStore();
  }
  const normalizedNow = validIsoTimestamp(nowIso) || new Date().toISOString();
  const base = normalizeRepoPlanStore(store) || emptyRepoPlanStore(patch.commonRepoId || "");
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

  const incomingPrs = [];
  if (Array.isArray(patch.prs)) {
    for (const item of patch.prs) incomingPrs.push(item);
  }
  const patchPrUrl = sanitizePrUrl(patch.prUrl);
  if (patchPrUrl) {
    incomingPrs.push({
      url: patchPrUrl,
      addedAt: validIsoTimestamp(patch.prAttachedAt) || normalizedNow,
    });
  }
  const branchBucket = resolvedBranch ? base.branchPrs[resolvedBranch] || [] : [];
  const nextPrs = mergePrRecords(
    mergePrRecords(existing?.prs || [], branchBucket, null),
    incomingPrs,
    normalizedNow
  );
  const latestPr = nextPrs.length > 0 ? nextPrs[nextPrs.length - 1] : null;
  const nextPrUrl = latestPr?.url ?? null;
  const nextPrNumber =
    latestPr?.number ??
    (Number.isSafeInteger(patch.prNumber) && patch.prNumber > 0
      ? patch.prNumber
      : existing?.prNumber ?? null);
  const nextPrAttachedAt =
    validIsoTimestamp(patch.prAttachedAt) ??
    (incomingPrs.length > 0 ? normalizedNow : existing?.prAttachedAt ?? latestPr?.addedAt ?? null);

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
    prs: nextPrs,
    createdAt: existing?.createdAt || normalizedNow,
    updatedAt: normalizedNow,
  });

  const rest = base.entries.filter((e) => e.documentId !== patch.documentId);
  const nextEntries = [merged, ...rest]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, MAX_RECENT_PLANS_PER_REPO);

  const nextBranchPrs = { ...base.branchPrs };
  if (resolvedBranch && nextPrs.length > 0) {
    nextBranchPrs[resolvedBranch] = mergePrRecords(nextBranchPrs[resolvedBranch] || [], nextPrs, normalizedNow);
  }

  return normalizeRepoPlanStore({
    ...base,
    commonRepoId: base.commonRepoId || sanitizePath(patch.commonRepoId || ""),
    entries: nextEntries,
    branchPrs: nextBranchPrs,
    prInvalidatedAt: incomingPrs.length > 0 ? normalizedNow : base.prInvalidatedAt,
  });
}

/**
 * Records one or more pull requests opened during a session onto the matching
 * visual plan entry (when one exists) and the branch's PR list, without
 * overwriting previously attached PRs.
 */
export function recordPrInStore(
  store,
  {
    commonRepoId = "",
    branch = null,
    isDefaultBranch = false,
    documentId = null,
    prUrls = [],
    prs = [],
  } = {},
  nowIso = new Date().toISOString()
) {
  const normalizedNow = validIsoTimestamp(nowIso) || new Date().toISOString();
  const base = normalizeRepoPlanStore(store) || emptyRepoPlanStore(commonRepoId);
  const incoming = mergePrRecords(
    [],
    [...(Array.isArray(prs) ? prs : []), ...(Array.isArray(prUrls) ? prUrls : [])],
    normalizedNow
  );
  if (incoming.length === 0) return base;

  const cleanBranch = validBranchName(branch);
  const nowMs = Date.parse(normalizedNow);
  let targetEntry = null;
  if (isDocumentId(documentId)) {
    targetEntry = base.entries.find((e) => e.documentId === documentId) || null;
  }
  if (!targetEntry && cleanBranch && !isDefaultBranch) {
    targetEntry = base.entries.find((e) => e.branch === cleanBranch) || null;
  }
  if (!targetEntry && isDefaultBranch) {
    targetEntry =
      base.entries.find(
        (e) =>
          e.branch === null &&
          isPlanRecordFresh(e.updatedAt, PENDING_PROMOTION_MAX_AGE_MS, nowMs)
      ) || null;
  }

  let next = base;
  if (targetEntry) {
    next = upsertPlanEntry(
      base,
      {
        documentId: targetEntry.documentId,
        commonRepoId: base.commonRepoId || commonRepoId,
        prs: incoming,
        prAttachedAt: normalizedNow,
      },
      normalizedNow
    );
  }

  const nextBranchPrs = { ...next.branchPrs };
  if (cleanBranch) {
    nextBranchPrs[cleanBranch] = mergePrRecords(nextBranchPrs[cleanBranch] || [], incoming, normalizedNow);
  }

  return normalizeRepoPlanStore({
    ...next,
    commonRepoId: next.commonRepoId || sanitizePath(commonRepoId),
    branchPrs: nextBranchPrs,
    prInvalidatedAt: normalizedNow,
  });
}

export function enqueuePendingPrCapture(
  store,
  { commonRepoId = "", transcriptPath, stepIdx, branch = null, isDefaultBranch = false, documentId = null } = {},
  nowIso = new Date().toISOString()
) {
  const normalizedNow = validIsoTimestamp(nowIso) || new Date().toISOString();
  const base = normalizeRepoPlanStore(store) || emptyRepoPlanStore(commonRepoId);
  const candidate = normalizePendingPrCapture({
    transcriptPath,
    stepIdx,
    branch,
    isDefaultBranch,
    documentId,
    createdAt: normalizedNow,
  });
  if (!candidate) return base;
  return normalizeRepoPlanStore({
    ...base,
    commonRepoId: base.commonRepoId || sanitizePath(commonRepoId),
    pendingPrCaptures: [candidate, ...base.pendingPrCaptures],
  });
}

export function bumpPrInvalidationInStore(
  store,
  { commonRepoId = "" } = {},
  nowIso = new Date().toISOString()
) {
  const normalizedNow = validIsoTimestamp(nowIso) || new Date().toISOString();
  const base = normalizeRepoPlanStore(store) || emptyRepoPlanStore(commonRepoId);
  return normalizeRepoPlanStore({
    ...base,
    commonRepoId: base.commonRepoId || sanitizePath(commonRepoId),
    prInvalidatedAt: normalizedNow,
  });
}

function decoratePlanForView(entry, mergedPrs = null) {
  if (!entry) return null;
  const prs = Array.isArray(mergedPrs) ? mergedPrs : entry.prs || [];
  const latestPr = prs.length > 0 ? prs[prs.length - 1] : null;
  return {
    ...entry,
    prs,
    prNumber: latestPr?.number ?? entry.prNumber ?? null,
    prUrl: latestPr?.url ?? entry.prUrl ?? null,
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
  const normalized = normalizeRepoPlanStore(store) || emptyRepoPlanStore();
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

  let branchBucket = [];
  if (cleanBranch && Array.isArray(normalized.branchPrs[cleanBranch])) {
    branchBucket = isDefaultBranch
      ? normalized.branchPrs[cleanBranch].filter((item) =>
          isPlanRecordFresh(item.addedAt, PENDING_PROMOTION_MAX_AGE_MS, nowMs)
        )
      : normalized.branchPrs[cleanBranch];
  }
  const prs = mergePrRecords(current?.prs || [], branchBucket, null);

  const currentId = current?.documentId ?? null;
  const recent = normalized.entries
    .filter((e) => e.documentId !== currentId)
    .map((e) => decoratePlanForView(e));

  return {
    branch: cleanBranch,
    isDefaultBranch: Boolean(isDefaultBranch),
    current: decoratePlanForView(current, prs),
    prs,
    prInvalidatedAt: normalized.prInvalidatedAt,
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
