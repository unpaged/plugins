// Pure helpers for hands-off automatic architecture sync shared between the
// Claude Code plugin and the Antigravity plugin. Zero node:* imports, zero
// timers, zero Buffer — web-standard JS only so the Claude Code mod, Node
// scripts, Antigravity sidecar, and unit tests share one source of truth.
import { isDocumentId } from "./listen-core.mjs";

export const POINTER_RELATIVE = ".unpaged/architecture.json";
export const SHARED_ARCH_DIR_RELATIVE = ".unpaged/architecture";

export const DEFAULT_COALESCE_MS = 150_000; // 2.5 minutes
export const EXTEND_COALESCE_MS = 120_000; // 2 minutes on subsequent commits
export const MAX_COALESCE_MS = 180_000; // 3 minutes hard ceiling from first commit
export const PERIODIC_CHECK_MS = 5 * 60 * 1000;
export const LOCK_STALE_MS = 2 * 60 * 1000;
export const LOCK_MAX_AGE_MS = 30 * 60 * 1000;
export const WORKTREE_MAX_AGE_MS = 35 * 60 * 1000;
export const LARGE_DIFF_FILE_LIMIT = 80;
export const LARGE_DIFF_LINE_LIMIT = 4000;
export const MAX_PATCH_PREVIEW_CHARS = 80_000;

export const TRANSIENT_BACKOFF_MS = Object.freeze([
  60_000,
  3 * 60_000,
  10 * 60_000,
  30 * 60_000,
]);
export const FETCH_TIMEOUT_BACKOFF_MS = Object.freeze([
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
]);

export const DEFAULT_SKIP_PATTERNS = Object.freeze([
  "**/*.spec.*",
  "**/*.test.*",
  "**/__tests__/**",
  "**/*.snap",
  "**/*.lock",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/dist/**",
  "**/build/**",
  "**/coverage/**",
  "**/*.generated.*",
  "**/*.min.*",
]);

export const CHECKED_PREFIX = "**Checked:**";
export const BEHIND_PREFIX = "**Behind since:**";
export const COMMIT_PREFIX = "compared at ";
export const WARM_PAPER_BG = "#f6efe3";

export function isLegacyCanvasStyle(root) {
  if (!root || typeof root !== "object") return false;
  return typeof root.backgroundColor !== "string" || root.backgroundColor.trim().toLowerCase() !== WARM_PAPER_BG;
}

export const LOCK_STAGES = Object.freeze(["preparing", "stage1", "stage2"]);
export const VERDICT_STATES = Object.freeze(["current", "behind", "lost"]);
export const ERROR_KINDS = Object.freeze(["transient", "actionable"]);
export const ACTIONABLE_ERROR_CODES = Object.freeze([
  "auth_expired",
  "access_denied",
  "canvas_deleted",
  "cli_unavailable",
  "partial_sparse_clone",
]);
export const TRANSIENT_ERROR_CODES = Object.freeze([
  "offline",
  "network",
  "rate_limited",
  "timeout",
  "git_fetch_timeout",
  "server_error",
  "worker_failed",
]);

export const GIT_OR_PR_COMMAND =
  /(?:^|[\s;&|(`])(?:git\s+(?:(?:-C|-c)\s+\S+\s+)*(?:pull|merge|push|fetch|rebase|cherry-pick|commit|reset)\b|gh\s+pr\s+merge\b)/;

const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const COMMIT_SHAPE = /^[0-9a-f]{7,40}$/;
const SKIP_PATTERN_SHAPE = /^[A-Za-z0-9._\-\/*?\[\]!@+]+$/;
const OWNER_SHAPE = /^[A-Za-z0-9._-]{1,64}$/;
const TOKEN_SHAPE = /^[0-9a-f]{8,128}$/;

export function validDay(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!DAY_SHAPE.test(trimmed)) return null;
  const ms = Date.parse(`${trimmed}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === trimmed ? trimmed : null;
}

export function validCommit(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return COMMIT_SHAPE.test(trimmed) ? trimmed : null;
}

export function validIsoTimestamp(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function validBranchName(value) {
  if (typeof value !== "string") return null;
  const branch = value.trim();
  if (
    !branch ||
    branch.length > 200 ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    branch.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock")) ||
    !/^[A-Za-z0-9._\/+-]+$/.test(branch)
  ) {
    return null;
  }
  return branch;
}

export function filterSkipPatterns(list) {
  const accepted = [];
  const rejected = [];
  if (!Array.isArray(list)) return { accepted, rejected };
  for (const entry of list) {
    if (typeof entry === "string" && entry.length > 0 && entry.length <= 200 && SKIP_PATTERN_SHAPE.test(entry)) {
      accepted.push(entry);
    } else if (entry !== undefined && entry !== null) {
      rejected.push(String(entry));
    }
  }
  return { accepted, rejected };
}

export function parsePointerFile(raw) {
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (!isDocumentId(parsed.documentId)) return null;
  const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim().slice(0, 160) : null;
  const hasExplicitSkip = Array.isArray(parsed.skip);
  const { accepted, rejected } = hasExplicitSkip
    ? filterSkipPatterns(parsed.skip)
    : { accepted: [...DEFAULT_SKIP_PATTERNS], rejected: [] };
  return {
    documentId: String(parsed.documentId),
    title,
    skip: accepted,
    rejectedSkip: rejected,
    hasExplicitSkip,
  };
}

function escapeRegexChar(ch) {
  return ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(pattern) {
  let re = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          // `**/` matches zero or more directories.
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else {
      re += escapeRegexChar(ch);
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re);
}

/**
 * Pure POSIX-path glob match used alongside git pathspec exclusions so tests
 * and fallback paths apply the exact same skip list deterministically.
 */
export function matchesSkipPattern(filePath, pattern) {
  if (typeof filePath !== "string" || typeof pattern !== "string") return false;
  if (!SKIP_PATTERN_SHAPE.test(pattern)) return false;
  const cleanPath = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleanPath) return false;
  const cleanPattern = pattern.replace(/^\/+/, "");
  try {
    return globToRegExp(cleanPattern).test(cleanPath);
  } catch {
    return false;
  }
}

export function filterChangedFiles(files, skipPatterns) {
  if (!Array.isArray(files)) return [];
  const { accepted } = filterSkipPatterns(skipPatterns);
  if (accepted.length === 0) {
    return files.filter((f) => typeof f === "string" && f.trim().length > 0);
  }
  return files.filter((file) => {
    if (typeof file !== "string" || !file.trim()) return false;
    return !accepted.some((pattern) => matchesSkipPattern(file, pattern));
  });
}

export function defaultSharedState(documentId, { title = null, defaultBranch = null } = {}) {
  return {
    version: 1,
    documentId,
    title: typeof title === "string" && title.trim() ? title.trim().slice(0, 160) : null,
    autoUpdate: false,
    consentedAt: null,
    consentedBy: null,
    defaultBranch: validBranchName(defaultBranch),
    lastSeenDefaultCommit: null,
    lastCheckedDefaultCommit: null,
    lastCheckedAt: null,
    lastOutcome: null,
    lastSummary: null,
    verdict: null,
    pending: null,
    error: null,
    updatedAt: null,
  };
}

export function normalizeVerdictPayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const state = typeof raw.state === "string" ? raw.state.trim() : "";
  if (!VERDICT_STATES.includes(state)) return null;
  const checkedAt = validDay(raw.checkedAt);
  const behindSince = state === "behind" ? (validDay(raw.behindSince) ?? checkedAt) : null;
  return {
    state,
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim().slice(0, 160) : null,
    checkedAt,
    commit: validCommit(raw.commit),
    mergeBase: validCommit(raw.mergeBase),
    behindSince,
    legacyStyle: raw.legacyStyle === true,
    reportedAt: validIsoTimestamp(raw.reportedAt) ?? "",
  };
}

export function normalizePendingWindow(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const targetCommit = validCommit(raw.targetCommit);
  const firstSeenAt = validIsoTimestamp(raw.firstSeenAt);
  const readyAt = validIsoTimestamp(raw.readyAt);
  if (!targetCommit || !firstSeenAt || !readyAt) return null;
  const commitCount = Number.isInteger(raw.commitCount) && raw.commitCount > 0 ? raw.commitCount : 1;
  const repoRoot = typeof raw.repoRoot === "string" && raw.repoRoot.trim() ? raw.repoRoot.trim() : null;
  return {
    targetCommit,
    firstSeenAt,
    readyAt,
    repoRoot,
    commitCount,
  };
}

export function normalizeErrorRecord(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
  if (!ERROR_KINDS.includes(kind)) return null;
  const code = typeof raw.code === "string" ? raw.code.trim() : "";
  const allowedCodes = kind === "actionable" ? ACTIONABLE_ERROR_CODES : TRANSIENT_ERROR_CODES;
  if (!allowedCodes.includes(code)) return null;
  const message =
    typeof raw.message === "string" && raw.message.trim()
      ? raw.message.replace(/[\r\n\t]+/g, " ").trim().slice(0, 280)
      : "Background architecture check failed.";
  const at = validIsoTimestamp(raw.at);
  if (!at) return null;
  const consecutiveFailures =
    Number.isInteger(raw.consecutiveFailures) && raw.consecutiveFailures > 0 ? raw.consecutiveFailures : 1;
  return {
    kind,
    code,
    message,
    at,
    retryAfter: kind === "transient" ? validIsoTimestamp(raw.retryAfter) : null,
    consecutiveFailures,
  };
}

export function normalizeSharedState(raw, expectedDocumentId = null) {
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const documentId = typeof parsed.documentId === "string" ? parsed.documentId.trim() : "";
  if (!isDocumentId(documentId)) return null;
  if (expectedDocumentId && documentId !== expectedDocumentId) return null;
  const consentedAt = validIsoTimestamp(parsed.consentedAt);
  const consentedBy =
    typeof parsed.consentedBy === "string" && OWNER_SHAPE.test(parsed.consentedBy.trim())
      ? parsed.consentedBy.trim()
      : null;
  return {
    version: 1,
    documentId,
    title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim().slice(0, 160) : null,
    autoUpdate: parsed.autoUpdate === true && Boolean(consentedAt),
    consentedAt,
    consentedBy,
    defaultBranch: validBranchName(parsed.defaultBranch),
    lastSeenDefaultCommit: validCommit(parsed.lastSeenDefaultCommit),
    lastCheckedDefaultCommit: validCommit(parsed.lastCheckedDefaultCommit),
    lastCheckedAt: validIsoTimestamp(parsed.lastCheckedAt),
    lastOutcome:
      typeof parsed.lastOutcome === "string" && parsed.lastOutcome.trim()
        ? parsed.lastOutcome.trim().slice(0, 64)
        : null,
    lastSummary:
      typeof parsed.lastSummary === "string" && parsed.lastSummary.trim()
        ? parsed.lastSummary.replace(/[\r\n\t]+/g, " ").trim().slice(0, 240)
        : null,
    verdict: normalizeVerdictPayload(parsed.verdict),
    pending: normalizePendingWindow(parsed.pending),
    error: normalizeErrorRecord(parsed.error),
    updatedAt: validIsoTimestamp(parsed.updatedAt),
  };
}

export function normalizeLockRecord(raw, expectedDocumentId = null) {
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const documentId = typeof parsed.documentId === "string" ? parsed.documentId.trim() : "";
  if (!isDocumentId(documentId)) return null;
  if (expectedDocumentId && documentId !== expectedDocumentId) return null;
  const pid = Number(parsed.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
  if (!TOKEN_SHAPE.test(token)) return null;
  const owner = typeof parsed.owner === "string" && OWNER_SHAPE.test(parsed.owner.trim()) ? parsed.owner.trim() : "plugin";
  const stage = typeof parsed.stage === "string" && LOCK_STAGES.includes(parsed.stage.trim()) ? parsed.stage.trim() : "preparing";
  const startedAt = validIsoTimestamp(parsed.startedAt);
  const heartbeatAt = validIsoTimestamp(parsed.heartbeatAt) ?? startedAt;
  if (!startedAt || !heartbeatAt) return null;
  return {
    documentId,
    owner,
    pid,
    token,
    repoRoot: typeof parsed.repoRoot === "string" && parsed.repoRoot.trim() ? parsed.repoRoot.trim() : null,
    targetCommit: validCommit(parsed.targetCommit),
    stage,
    startedAt,
    heartbeatAt,
  };
}

export function isLockStale(
  lock,
  { nowMs = Date.now(), isPidAlive = null, staleMs = LOCK_STALE_MS, maxAgeMs = LOCK_MAX_AGE_MS } = {}
) {
  if (!lock) return true;
  if (typeof isPidAlive === "function" && !isPidAlive(lock.pid)) {
    return true;
  }
  const startedMs = Date.parse(lock.startedAt);
  const heartbeatMs = Date.parse(lock.heartbeatAt);
  if (!Number.isFinite(startedMs) || !Number.isFinite(heartbeatMs)) return true;
  if (nowMs - heartbeatMs >= staleMs) return true;
  if (nowMs - startedMs >= maxAgeMs) return true;
  return false;
}

export function normalizeFollowUpRecord(raw, expectedDocumentId = null) {
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const documentId = typeof parsed.documentId === "string" ? parsed.documentId.trim() : "";
  if (!isDocumentId(documentId)) return null;
  if (expectedDocumentId && documentId !== expectedDocumentId) return null;
  const targetCommit = validCommit(parsed.targetCommit);
  const requestedAt = validIsoTimestamp(parsed.requestedAt);
  if (!targetCommit || !requestedAt) return null;
  return {
    documentId,
    targetCommit,
    repoRoot: typeof parsed.repoRoot === "string" && parsed.repoRoot.trim() ? parsed.repoRoot.trim() : null,
    requestedBy:
      typeof parsed.requestedBy === "string" && OWNER_SHAPE.test(parsed.requestedBy.trim())
        ? parsed.requestedBy.trim()
        : "plugin",
    requestedAt,
  };
}

export function normalizeLockedSession(raw, expectedConversationId = null) {
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const conversationId = typeof parsed.conversationId === "string" ? parsed.conversationId.trim() : "";
  if (!conversationId || !/^[A-Za-z0-9_.:-]{1,128}$/.test(conversationId)) return null;
  if (expectedConversationId && conversationId !== expectedConversationId) return null;
  const documentId = typeof parsed.documentId === "string" ? parsed.documentId.trim() : "";
  if (!isDocumentId(documentId)) return null;
  const worktreePath = typeof parsed.worktreePath === "string" && parsed.worktreePath.trim() ? parsed.worktreePath.trim() : null;
  if (!worktreePath) return null;
  const stage = parsed.stage === "stage2" ? "stage2" : "stage1";
  const expiresAt = validIsoTimestamp(parsed.expiresAt);
  if (!expiresAt) return null;
  return {
    conversationId,
    documentId,
    worktreePath,
    stage,
    expiresAt,
    cancelled: parsed.cancelled === true,
    cancelledAt: parsed.cancelled === true ? validIsoTimestamp(parsed.cancelledAt) : null,
  };
}

/**
 * Computes the 2–3 minute coalescing window for rapid default-branch commits.
 * A first commit waits `coalesceMs` (default 2.5m). Additional commits arriving
 * during the window extend `readyAt` by `extendMs` (2m), capped strictly at
 * `firstSeenAt + maxMs` (3m) so continuous activity never starves indefinitely.
 */
export function computeCoalesceWindow({
  existingPending = null,
  targetCommit,
  repoRoot = null,
  nowMs = Date.now(),
  coalesceMs = DEFAULT_COALESCE_MS,
  extendMs = EXTEND_COALESCE_MS,
  maxMs = MAX_COALESCE_MS,
} = {}) {
  const cleanCommit = validCommit(targetCommit);
  if (!cleanCommit) {
    return { pending: null, readyToRun: false, waitMs: 0 };
  }
  const existing = normalizePendingWindow(existingPending);
  if (!existing) {
    const readyMs = nowMs + Math.max(0, coalesceMs);
    const pending = {
      targetCommit: cleanCommit,
      firstSeenAt: new Date(nowMs).toISOString(),
      readyAt: new Date(readyMs).toISOString(),
      repoRoot: repoRoot || null,
      commitCount: 1,
    };
    return { pending, readyToRun: nowMs >= readyMs, waitMs: Math.max(0, readyMs - nowMs) };
  }

  const firstMs = Date.parse(existing.firstSeenAt);
  const existingReadyMs = Date.parse(existing.readyAt);
  if (existing.targetCommit === cleanCommit) {
    const readyToRun = nowMs >= existingReadyMs;
    const pending = repoRoot && !existing.repoRoot ? { ...existing, repoRoot } : existing;
    return { pending, readyToRun, waitMs: Math.max(0, existingReadyMs - nowMs) };
  }

  // A new commit landed on the default branch while the previous burst was still coalescing.
  const capMs = firstMs + Math.max(coalesceMs, maxMs);
  const extendedMs = Math.min(capMs, Math.max(existingReadyMs, nowMs + Math.max(0, extendMs)));
  const pending = {
    targetCommit: cleanCommit,
    firstSeenAt: existing.firstSeenAt,
    readyAt: new Date(extendedMs).toISOString(),
    repoRoot: repoRoot || existing.repoRoot || null,
    commitCount: existing.commitCount + 1,
  };
  return { pending, readyToRun: nowMs >= extendedMs, waitMs: Math.max(0, extendedMs - nowMs) };
}

export function computeTransientRetryAt(consecutiveFailures, nowMs = Date.now(), schedule = TRANSIENT_BACKOFF_MS) {
  const count = Math.max(1, Math.floor(Number(consecutiveFailures) || 1));
  const delays = Array.isArray(schedule) && schedule.length > 0 ? schedule : TRANSIENT_BACKOFF_MS;
  const idx = Math.min(count - 1, delays.length - 1);
  return new Date(nowMs + delays[idx]).toISOString();
}

export function isRetryBackoffActive(errorRecord, nowMs = Date.now()) {
  if (!errorRecord || errorRecord.kind !== "transient" || !errorRecord.retryAfter) return false;
  const retryMs = Date.parse(errorRecord.retryAfter);
  return Number.isFinite(retryMs) && nowMs < retryMs;
}

const FS_ERROR_CODES = new Set([
  "EACCES",
  "EPERM",
  "ENOENT",
  "ENOSPC",
  "EROFS",
  "EISDIR",
  "ENOTDIR",
  "EEXIST",
  "EBUSY",
  "EMFILE",
  "ENFILE",
]);

function inferErrorSource(input, codeHint, rawMessage) {
  const explicit =
    typeof input === "object" && input && typeof input.source === "string"
      ? input.source.trim().toLowerCase()
      : "";
  if (explicit) return explicit;
  if (
    typeof input === "object" &&
    input &&
    (Number.isFinite(Number(input.apiErrorStatus)) || typeof input.apiErrorType === "string")
  ) {
    return "model_api";
  }
  if (/^\s*git\b|\bgit\s+(?:worktree|fetch|diff|log|rev-parse|merge-base|status)\b/i.test(rawMessage)) {
    return "git";
  }
  if (
    codeHint !== "ENOENT" &&
    (FS_ERROR_CODES.has(codeHint.toUpperCase()) ||
      /\b(?:EACCES|EPERM|ENOSPC|EROFS|EISDIR|ENOTDIR)\b|,\s*(?:mkdir|open|unlink|rename|stat|rmdir|lstat|scandir)\b/i.test(
        rawMessage
      ))
  ) {
    return "fs";
  }
  if (
    !/\bunpaged\b|\bmcp\b/i.test(rawMessage) &&
    /\b(?:api error:\s*\d+|authentication_error|invalid_api_key|oauth token has expired|claude code.*login|anthropic)\b/i.test(
      rawMessage
    )
  ) {
    return "model_api";
  }
  return "unknown";
}

/**
 * Classifies background sync errors by origin (`git`, `fs`, `model_api`,
 * `worker_cli`, `unpaged_mcp`) into transient (retry silently on next check)
 * versus actionable (flip status light red with one clear fix).
 */
export function classifyBackgroundError(input) {
  const rawMessage =
    typeof input === "string"
      ? input
      : typeof input?.message === "string"
        ? input.message
        : typeof input?.error === "string"
          ? input.error
          : String(input || "");
  const codeHint = typeof input === "object" && input && typeof input.code === "string" ? input.code.trim() : "";
  const status = typeof input === "object" && input && Number.isFinite(Number(input.status)) ? Number(input.status) : null;
  const source = inferErrorSource(input, codeHint, rawMessage);
  const combined = `${codeHint} ${rawMessage}`.toLowerCase();

  // CLI binary missing is always actionable regardless of source.
  if (
    codeHint === "cli_unavailable" ||
    /\b(enoent.*(?:claude|agy)|command not found.*(?:claude|agy)|(?:claude|agy)\s+cli\s+not\s+found|runner unavailable)\b/i.test(
      combined
    )
  ) {
    return {
      kind: "actionable",
      code: "cli_unavailable",
      message: "Background architecture runner is unavailable in this environment. Run manual Update or install the CLI.",
      actionLabel: "Update canvas",
    };
  }

  // Blobless/partial sparse clone (e.g. `scalar clone` / `git clone --filter=blob:none --sparse`)
  // would trigger lazy downloads of every blob outside the sparse cone on a full temp checkout.
  if (codeHint === "partial_sparse_clone") {
    return {
      kind: "actionable",
      code: "partial_sparse_clone",
      message: "Auto-update needs a full clone (paused in blobless sparse clone to avoid downloading the whole repository).",
      actionLabel: "Update canvas",
    };
  }

  // Local git or filesystem failures are NEVER Unpaged auth/access/canvas errors.
  if (source === "git" || source === "fs") {
    if (/\b(enotfound|eai_again|enetunreach|ehostunreach|could not resolve host|dns)\b/i.test(combined)) {
      return {
        kind: "transient",
        code: "offline",
        message: "Offline; will retry quietly when back online.",
        actionLabel: null,
      };
    }
    if (/\b(etimedout|timed? ?out|deadline exceeded|abort)\b/i.test(combined)) {
      return {
        kind: "transient",
        code: "timeout",
        message: "Background check timed out; will retry quietly on the next check.",
        actionLabel: null,
      };
    }
    return {
      kind: "transient",
      code: "worker_failed",
      message:
        source === "git"
          ? "Local git check did not complete; will retry quietly on the next check."
          : "Local file-system check did not complete; will retry quietly on the next check.",
      actionLabel: null,
    };
  }

  // Unpaged-specific actionable errors: only from Unpaged MCP (or explicit unpaged hints,
  // never from model_api / worker_cli failures unless Unpaged is explicitly implicated).
  const allowUnpagedActionable =
    source === "unpaged_mcp" ||
    codeHint === "auth_expired" ||
    codeHint === "access_denied" ||
    codeHint === "canvas_deleted" ||
    (source === "unknown" && !/\b(?:api error:\s*\d+|authentication_error|git\s+|mkdir|eacces|eperm)\b/i.test(combined)) ||
    (source === "worker_cli" && /\b(unpaged|document_get|canvas not found|document not found|sign in to unpaged)\b/i.test(combined));

  if (allowUnpagedActionable) {
    if (
      codeHint === "auth_expired" ||
      (source === "unpaged_mcp" && status === 401) ||
      (source !== "model_api" &&
        /\b(401|unauthorized|unauthenticated|authentication required|auth expired|token expired|invalid_token|sign in to unpaged|not signed in|mcp.*not authenticated)\b/i.test(
          combined
        ))
    ) {
      return {
        kind: "actionable",
        code: "auth_expired",
        message: "Your Unpaged sign-in expired. Sign in to resume automatic background updates.",
        actionLabel: "Sign in to Unpaged",
      };
    }

    if (
      codeHint === "access_denied" ||
      (source === "unpaged_mcp" && status === 403) ||
      /\b(403|forbidden|edit access|read-only|viewer cannot|lack[s]? access|cannot edit)\b/i.test(combined) ||
      (source === "unpaged_mcp" && /\bpermission denied\b/i.test(combined))
    ) {
      return {
        kind: "actionable",
        code: "access_denied",
        message: "This Unpaged account cannot edit the architecture canvas. Ask its owner for edit access or switch accounts.",
        actionLabel: "Check canvas access",
      };
    }

    if (
      codeHint === "canvas_deleted" ||
      (source === "unpaged_mcp" && status === 404) ||
      /\b(404|document not found|canvas not found|no such document)\b/i.test(combined) ||
      (source === "unpaged_mcp" && /\b(does not exist|deleted)\b/i.test(combined))
    ) {
      return {
        kind: "actionable",
        code: "canvas_deleted",
        message: "The architecture canvas was deleted or cannot be found. Check the pointer file or create a new canvas.",
        actionLabel: "Create architecture canvas",
      };
    }
  }

  if (
    codeHint === "rate_limited" ||
    status === 429 ||
    /\b(429|rate.?limit|quota|too many requests|overloaded|capacity|resource_exhausted)\b/i.test(combined)
  ) {
    return {
      kind: "transient",
      code: "rate_limited",
      message: "Temporarily rate-limited; will retry quietly on the next check.",
      actionLabel: null,
    };
  }

  if (
    codeHint === "offline" ||
    /\b(enotfound|eai_again|enetunreach|ehostunreach|offline|could not resolve host|dns)\b/i.test(combined)
  ) {
    return {
      kind: "transient",
      code: "offline",
      message: "Offline; will retry quietly when back online.",
      actionLabel: null,
    };
  }

  if (
    codeHint === "timeout" ||
    /\b(etimedout|timed? ?out|deadline exceeded|abort)\b/i.test(combined)
  ) {
    return {
      kind: "transient",
      code: "timeout",
      message: "Background check timed out; will retry quietly on the next check.",
      actionLabel: null,
    };
  }

  if (
    codeHint === "network" ||
    (status !== null && status >= 500) ||
    /\b(econnrefused|econnreset|epipe|fetch failed|network|socket hang up|502|503|504|500)\b/i.test(combined)
  ) {
    return {
      kind: "transient",
      code: status !== null && status >= 500 ? "server_error" : "network",
      message: "Temporary network or server error; will retry quietly on the next check.",
      actionLabel: null,
    };
  }

  return {
    kind: "transient",
    code: "worker_failed",
    message: "Background check did not complete; will retry quietly on the next check.",
    actionLabel: null,
  };
}

export const PEER_CLAIM_MAX_AGE_MS = LOCK_MAX_AGE_MS;

/**
 * Parses an optional cross-machine in-flight update claim written into the
 * root commit note (`compared at <sha> (base <base>) [updating to <target> since <iso>] on <day>`).
 * Placing the claim before `on <day>` keeps every existing commit-note parser
 * (`verdictFromDocument` and `extractDocumentVerdict`) 100% compatible.
 */
export function parseUpdatingClaim(text) {
  if (typeof text !== "string") return null;
  const match = text.match(
    /\[updating\s+to\s+([0-9a-f]{7,40})\s+since\s+([^\s\]]+)(?:\s+by\s+([A-Za-z0-9_-]{4,64}))?\]/i
  );
  if (!match) return null;
  const targetCommit = validCommit(match[1]);
  const claimedAt = validIsoTimestamp(match[2].trim());
  if (!targetCommit || !claimedAt) return null;
  const machineId = typeof match[3] === "string" && match[3].trim() ? match[3].trim() : null;
  return { targetCommit, claimedAt, machineId };
}

export function isPeerClaimFresh(claim, nowMs = Date.now(), maxAgeOrOpts = PEER_CLAIM_MAX_AGE_MS) {
  if (!claim || typeof claim !== "object") return false;
  const opts =
    typeof maxAgeOrOpts === "number"
      ? { maxAgeMs: maxAgeOrOpts, ownMachineId: null }
      : {
          maxAgeMs: maxAgeOrOpts?.maxAgeMs ?? PEER_CLAIM_MAX_AGE_MS,
          ownMachineId: maxAgeOrOpts?.ownMachineId ?? null,
        };
  // A run only checks this while holding this machine's local canvas lock, so a
  // claim stamped with this machine's own id is always a leftover from an
  // earlier run on this machine that failed or was interrupted.
  if (opts.ownMachineId && claim.machineId && claim.machineId === opts.ownMachineId) {
    return false;
  }
  const claimedMs = Date.parse(claim.claimedAt || "");
  if (!Number.isFinite(claimedMs)) return false;
  const age = nowMs - claimedMs;
  // Allow up to 2 minutes of small clock skew between teammates' machines.
  return age >= -2 * 60 * 1000 && age < opts.maxAgeMs;
}

/**
 * Extracts the root architecture verdict (including short commit and merge base)
 * from a raw `document_get` payload.
 */
export function extractDocumentVerdict(documentId, value) {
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
    nodes[0];
  if (!root || typeof root !== "object") return null;

  let state = null;
  let noteDay = null;
  let commitDay = null;
  let behindSince = null;
  let commit = null;
  let mergeBase = null;
  let updatingClaim = null;
  for (const element of Array.isArray(root.elements) ? root.elements : []) {
    const content = typeof element?.properties?.text === "string" ? element.properties.text.trim() : "";
    if (content.startsWith(CHECKED_PREFIX)) {
      if (state !== "behind") state = "current";
      noteDay = validDay(content.slice(CHECKED_PREFIX.length)) ?? noteDay;
    } else if (content.startsWith(BEHIND_PREFIX)) {
      state = "behind";
      behindSince = validDay(content.slice(BEHIND_PREFIX.length)) ?? behindSince;
    } else if (content.startsWith(COMMIT_PREFIX)) {
      const rest = content.slice(COMMIT_PREFIX.length).trim();
      const sha = rest.split(/\s+/)[0];
      commit = validCommit(sha) ?? commit;
      const baseMatch = rest.match(/\(base\s+([0-9a-f]{7,40})\)/);
      mergeBase = validCommit(baseMatch?.[1]) ?? mergeBase;
      updatingClaim = parseUpdatingClaim(rest) ?? updatingClaim;
      commitDay = validDay(rest.match(/\bon\s+(\d{4}-\d{2}-\d{2})\s*$/)?.[1]) ?? commitDay;
    }
  }
  if (!state) return null;

  const checkedAt = commitDay ?? noteDay ?? null;
  const resolvedBehindSince = state === "behind" ? (behindSince ?? checkedAt) : null;
  const title = typeof doc.title === "string" && doc.title.trim() ? doc.title.trim() : null;
  return {
    documentId,
    state,
    title,
    checkedAt,
    commit,
    mergeBase,
    behindSince: resolvedBehindSince,
    legacyStyle: isLegacyCanvasStyle(root),
    ...(updatingClaim ? { updatingClaim } : {}),
  };
}

/**
 * Decides whether a live Unpaged canvas commit note already covers `targetCommit`
 * (for example, when a teammate already auto-updated the canvas for the same PR).
 */
export function evaluateLiveCanvasSync({ liveVerdict, targetCommit, isTargetCovered = false } = {}) {
  const cleanTarget = validCommit(targetCommit);
  if (!liveVerdict || !cleanTarget || !liveVerdict.commit) {
    return { alreadySynced: false, verdict: liveVerdict || null };
  }
  const samePrefix =
    liveVerdict.commit === cleanTarget ||
    cleanTarget.startsWith(liveVerdict.commit) ||
    liveVerdict.commit.startsWith(cleanTarget);
  if (samePrefix || isTargetCovered === true) {
    return { alreadySynced: true, verdict: liveVerdict };
  }
  return { alreadySynced: false, verdict: liveVerdict };
}

/**
 * Decides the Phase 1/Phase 2 execution strategy after computing the deterministic
 * diff from the last checked commit to the target default-branch commit.
 */
export function decideUpdateStrategy({
  baseCommit = null,
  baseIsAncestorOfTarget = false,
  sameCommit = false,
  changedFiles = [],
  totalChangedLines = 0,
  hasDateNote = true,
  liveCanvasKnown = true,
  largeFileLimit = LARGE_DIFF_FILE_LIMIT,
  largeLineLimit = LARGE_DIFF_LINE_LIMIT,
} = {}) {
  if (sameCommit) {
    return { strategy: "already_current", reason: "same_commit" };
  }
  if (!baseCommit && !liveCanvasKnown) {
    return { strategy: "stage1_discover", reason: "discover_live_canvas" };
  }
  if (!hasDateNote) {
    return { strategy: "stage2_full_fallback", reason: "no_date_note" };
  }
  if (!baseCommit || !baseIsAncestorOfTarget) {
    return { strategy: "stage2_full_fallback", reason: "history_rewritten" };
  }
  const fileCount = Array.isArray(changedFiles) ? changedFiles.length : 0;
  if (fileCount === 0) {
    return { strategy: "skip_trivial", reason: "all_changes_skipped" };
  }
  if (fileCount > largeFileLimit || totalChangedLines > largeLineLimit) {
    return { strategy: "stage2_full_fallback", reason: "large_diff" };
  }
  return { strategy: "stage1_diff", reason: "incremental" };
}

export function shouldTriggerCheckForCommand(commandText) {
  if (typeof commandText !== "string" || !commandText.trim()) return false;
  if (/--dry-run\b/.test(commandText)) return false;
  return GIT_OR_PR_COMMAND.test(commandText);
}

export function localTodayIso(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
