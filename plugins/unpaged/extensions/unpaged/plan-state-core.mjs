// Pure helpers for repository-scoped visual-plan tracking in the GitHub Copilot
// Unpaged side panel. Zero node:fs or timer imports so unit tests, store,
// controller, and the panel server share one source of truth.
import { isDocumentId } from "../../monitors/listen-core.mjs";
import {
  isPlanRecordFresh,
  parseGitHeadBranch,
} from "../../monitors/pr-preview-core.mjs";
import {
  MAX_PRS_PER_PLAN,
  parsePrUrlInfo,
} from "../../monitors/pr-status-core.mjs";

export const PLAN_STAGES = Object.freeze(["proposed", "executing", "partial", "built"]);
export const MAX_RECENT_PLANS_PER_REPO = 20;
export const MAX_BRANCH_PR_BUCKETS = 20;
export const MAX_PLAN_STATE_BYTES = 128 * 1024;
export const PENDING_PROMOTION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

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

export function validBranchName(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  return parseGitHeadBranch(`ref: refs/heads/${value.trim()}`);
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

function emptyRepoPlanStore(commonRepoId = "") {
  return {
    version: 1,
    commonRepoId: sanitizePath(commonRepoId),
    entries: [],
    branchPrs: {},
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

/**
 * Parses an as-built child node title such as `📐 As built · 2026-12-02` or
 * `📐 As built · 2026-12-02 (partial) (2)` into its date and partial flag.
 */
export function parseAsBuiltNodeTitle(title) {
  if (typeof title !== "string") return null;
  const trimmed = title.trim();
  if (!/^(?:📐\s*)?as[\s-]+built\b/i.test(trimmed)) return null;
  const dateMatch = trimmed.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  const date = dateMatch ? validIsoDay(dateMatch[1]) : null;
  const partial = /\(\s*partial\s*\)/i.test(trimmed);
  return { date, partial };
}

/**
 * Extracts a plan's title, lifecycle stage, and latest as-built child node from
 * an Unpaged `document_get` response payload.
 */
export function parsePlanDocumentSnapshot(documentId, value) {
  if (!isDocumentId(documentId)) return null;
  let doc;
  try {
    doc = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  if (typeof doc.id === "string" && doc.id.trim() && doc.id.trim() !== documentId) return null;

  const nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
  const root =
    nodes.find((n) => n && n.id === doc.rootNodeId) ??
    nodes.find((n) => n && !n.parentId && !n.parentNodeId) ??
    nodes[0] ??
    null;

  let stage = null;
  if (root && Array.isArray(root.elements)) {
    for (const element of root.elements) {
      const text = element?.properties?.text;
      const parsed = parseStageFromStatusText(text);
      if (parsed) {
        stage = parsed;
        break;
      }
    }
  }

  let latestAsBuilt = null;
  for (const node of nodes) {
    if (!node || typeof node !== "object" || !isDocumentId(node.id)) continue;
    const nodeTitle = typeof node.title === "string" ? node.title : "";
    const parsed = parseAsBuiltNodeTitle(nodeTitle);
    if (!parsed) continue;
    const sortDate = parsed.date || "";
    if (!latestAsBuilt || sortDate >= latestAsBuilt.sortDate) {
      latestAsBuilt = {
        nodeId: node.id,
        date: parsed.date,
        partial: parsed.partial,
        sortDate,
      };
    }
  }

  if (!stage && latestAsBuilt) {
    stage = latestAsBuilt.partial ? "partial" : "built";
  } else if (stage !== "built" && latestAsBuilt?.partial) {
    stage = "partial";
  }

  const title = typeof doc.title === "string" ? sanitizeText(doc.title, 180) : "";
  return {
    documentId,
    title: title || null,
    stage,
    asBuiltNodeId: latestAsBuilt?.nodeId ?? null,
    asBuiltDate: latestAsBuilt?.date ?? null,
  };
}

export function normalizePlanEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!isDocumentId(raw.documentId)) return null;
  const title = sanitizeText(raw.title || "", 180);
  const branch = validBranchName(raw.branch);
  const stage =
    typeof raw.stage === "string" && PLAN_STAGES.includes(raw.stage.trim().toLowerCase())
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

  return {
    version: 1,
    commonRepoId: sanitizePath(parsed.commonRepoId || ""),
    entries,
    branchPrs,
    prInvalidatedAt: validIsoTimestamp(parsed.prInvalidatedAt),
  };
}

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

  let resolvedBranch = existing?.branch ?? null;
  if (incomingBranch && !patch.isDefaultBranch) {
    resolvedBranch = incomingBranch;
  } else if (!existing && patch.isDefaultBranch) {
    resolvedBranch = null;
  }

  const nextStage = incomingStage ?? existing?.stage ?? "proposed";
  const nextOpenTasks =
    nextStage === "partial"
      ? Number.isSafeInteger(patch.openTasks) && patch.openTasks >= 0
        ? patch.openTasks
        : existing?.openTasks ?? null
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

export function removePlanFromStore(store, documentId) {
  const base = normalizeRepoPlanStore(store) || emptyRepoPlanStore();
  if (!isDocumentId(documentId)) return base;
  const nextEntries = base.entries.filter((e) => e.documentId !== documentId);
  if (nextEntries.length === base.entries.length) return base;
  return normalizeRepoPlanStore({
    ...base,
    entries: nextEntries,
  });
}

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

export function copilotPlanActionPrompt(
  action,
  { repoName = "", branch = null, documentId = null } = {}
) {
  const cleanName = sanitizeText(repoName, 120).replace(/["`]+/g, "");
  const cleanBranch = validBranchName(branch);
  const target = `${cleanName ? `repository "${cleanName}"` : "this repository"}${cleanBranch ? ` on branch \`${cleanBranch}\`` : ""}`;

  if (action === "create") {
    return `The user clicked Create visual plan in the Unpaged side panel for ${target}. Run \`/unpaged:visual-plan\` now to render this session's current plan (or ask what feature to plan if none exists in this chat yet) and arm comment listening.`;
  }
  if (action === "as-built") {
    const idClause = isDocumentId(documentId) ? ` ${documentId}` : "";
    return `The user clicked Compile as-built in the Unpaged side panel for ${target}. Run \`/unpaged:as-built${idClause}\` now to compile the dated as-built record and update the plan canvas status when complete.`;
  }
  if (action === "sync") {
    if (!isDocumentId(documentId)) {
      throw new Error("Plan sync requires a valid documentId");
    }
    return `The user clicked Sync in the Unpaged side panel for ${target} (canvas ${documentId}). Read ONLY Unpaged's \`document_get\` MCP tool with \`{"documentId": "${documentId}"}\` without editing the canvas or running git, and reply in one short sentence summarizing its title and status.`;
  }
  throw new Error(`Unsupported plan action: ${String(action)}`);
}
