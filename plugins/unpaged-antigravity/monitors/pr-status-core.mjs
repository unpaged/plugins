// Pure helpers for GitHub pull request URL parsing, check-rollup aggregation,
// session/branch PR merging, and command detection. Zero node:* or timer
// imports so unit tests, hooks, CLI scripts, and the sidecar share one source
// of truth.
import { DRY_RUN_HEADER, PR_CREATE_COMMAND } from "./pr-preview-core.mjs";

export const MAX_PRS_PER_PLAN = 20;
export const DISCOVERED_CLOSED_PR_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const PLAN_PR_CLOCK_SKEW_MS = 5 * 60 * 1000;

const PR_URL_GLOBAL = /https:\/\/[^\s"'<>)\]]+\/pull\/[1-9]\d*/g;
const SAFE_HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;
const SAFE_PR_PATH = /^\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d{0,9})\/?$/;
const DRY_RUN_FLAG = /(?:^|[\s=])--dry-run(?:=\S+)?(?=$|[\s;&|)`"'])/;
const PR_STATE_COMMAND = /(?:^|[\s;&|(`])gh\s+pr\s+(?:merge|close|reopen|ready|edit)\b/;

const FAILING_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "CANCELLED",
]);
const PASSING_CONCLUSIONS = new Set([
  "SUCCESS",
  "NEUTRAL",
  "SKIPPED",
  "STALE",
]);

function validIso(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Validates and parses a strict HTTPS GitHub pull request URL into its
 * canonical components, or returns `null` when malformed or unsafe.
 */
export function parsePrUrlInfo(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s"'<>\\]/.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host.includes(".") || !SAFE_HOST.test(host)) return null;

  const match = parsed.pathname.match(SAFE_PR_PATH);
  if (!match) return null;
  const [, owner, repo, numStr] = match;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;

  const number = Number(numStr);
  if (!Number.isSafeInteger(number) || number <= 0) return null;

  const portSuffix = parsed.port ? `:${parsed.port}` : "";
  const url = `https://${host}${portSuffix}/${owner}/${repo}/pull/${number}`;
  return {
    url,
    host,
    owner,
    repo,
    repoSlug: `${owner.toLowerCase()}/${repo.toLowerCase()}`,
    repoName: repo,
    number,
  };
}

/**
 * Extracts all unique valid HTTPS pull request URLs from command or tool
 * output text, ignoring `gh pr create --dry-run` previews.
 */
export function extractPrUrlsFromText(text) {
  if (typeof text !== "string" || !text || DRY_RUN_HEADER.test(text)) {
    return [];
  }
  const seen = new Set();
  const results = [];
  for (const match of text.matchAll(PR_URL_GLOBAL)) {
    const info = parsePrUrlInfo(match[0]);
    if (!info) continue;
    const key = info.url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(info);
    if (results.length >= MAX_PRS_PER_PLAN) break;
  }
  return results;
}

function stripQuotedStrings(cmd) {
  return cmd
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

/**
 * Returns true when a shell command invokes `gh pr create` without `--dry-run`.
 */
export function isPrCreateCommand(cmd) {
  if (typeof cmd !== "string" || !cmd) return false;
  const unquoted = stripQuotedStrings(cmd);
  return PR_CREATE_COMMAND.test(unquoted) && !DRY_RUN_FLAG.test(unquoted);
}

/**
 * Returns true when a shell command may change an existing PR's GitHub state
 * (`merge`, `close`, `reopen`, `ready`, or `edit`).
 */
export function isPrStateChangingCommand(cmd) {
  if (typeof cmd !== "string" || !cmd) return false;
  return PR_STATE_COMMAND.test(cmd);
}

/**
 * Summarizes GitHub's `statusCheckRollup` array (covering both `CheckRun` and
 * `StatusContext` entries) into a compact state and counts.
 */
export function summarizeCheckRollup(rollup) {
  if (!Array.isArray(rollup) || rollup.length === 0) {
    return { state: "none", total: 0, passed: 0, pending: 0, failed: 0 };
  }
  let passed = 0;
  let pending = 0;
  let failed = 0;

  for (const item of rollup) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const typename = typeof item.__typename === "string" ? item.__typename : "";
    const isStatusContext =
      typename === "StatusContext" ||
      (typeof item.state === "string" && typeof item.status !== "string");

    if (isStatusContext) {
      const state = String(item.state || "").trim().toUpperCase();
      if (!state) continue;
      if (state === "FAILURE" || state === "ERROR") {
        failed += 1;
      } else if (state === "PENDING" || state === "EXPECTED") {
        pending += 1;
      } else if (state === "SUCCESS") {
        passed += 1;
      }
      continue;
    }

    const status = String(item.status || "").trim().toUpperCase();
    const conclusion = String(item.conclusion || "").trim().toUpperCase();
    if (!status && !conclusion) continue;

    if (status && status !== "COMPLETED") {
      pending += 1;
    } else if (FAILING_CONCLUSIONS.has(conclusion)) {
      failed += 1;
    } else if (PASSING_CONCLUSIONS.has(conclusion)) {
      passed += 1;
    } else {
      pending += 1;
    }
  }

  const total = passed + pending + failed;
  if (total === 0) {
    return { state: "none", total: 0, passed: 0, pending: 0, failed: 0 };
  }
  const state = failed > 0 ? "failing" : pending > 0 ? "running" : "passing";
  return { state, total, passed, pending, failed };
}

/**
 * Normalizes a GitHub CLI pull request JSON payload (`gh pr view` / `gh pr list`)
 * into a safe, compact status snapshot.
 */
export function normalizePrStatus(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const info = parsePrUrlInfo(raw.url);
  if (!info) return null;
  const rawState = typeof raw.state === "string" ? raw.state.trim().toUpperCase() : "";
  let state = null;
  if (rawState === "OPEN") {
    state = raw.isDraft === true ? "draft" : "open";
  } else if (rawState === "MERGED") {
    state = "merged";
  } else if (rawState === "CLOSED") {
    state = "closed";
  }
  if (!state) return null;

  return {
    number: info.number,
    url: info.url,
    repoSlug: info.repoSlug,
    repoName: info.repoName,
    state,
    checks: summarizeCheckRollup(raw.statusCheckRollup),
    createdAt: validIso(raw.createdAt),
    updatedAt: validIso(raw.updatedAt),
  };
}

function lookupStatus(statusByUrl, lowerUrl) {
  if (!statusByUrl) return null;
  if (statusByUrl instanceof Map) return statusByUrl.get(lowerUrl) || null;
  if (typeof statusByUrl === "object") return statusByUrl[lowerUrl] || null;
  return null;
}

/**
 * Merges session-recorded PRs with GitHub-discovered branch PRs and live
 * cached PR statuses into one deduplicated, ordered list for the side panel.
 */
export function mergePullRequests({
  recordedPrs = [],
  discoveredPrs = [],
  statusByUrl = null,
  currentRepoSlug = null,
  planCreatedAt = null,
  nowMs = Date.now(),
} = {}) {
  const cleanCurrentSlug =
    typeof currentRepoSlug === "string" && currentRepoSlug.trim()
      ? currentRepoSlug.trim().toLowerCase()
      : null;
  const planMs = typeof planCreatedAt === "string" ? Date.parse(planCreatedAt) : Number.NaN;

  const discoveredByKey = new Map();
  const normalizedDiscovered = [];
  if (Array.isArray(discoveredPrs)) {
    for (const raw of discoveredPrs) {
      const normalized =
        raw && typeof raw === "object" && typeof raw.state === "string" && ["open", "draft", "merged", "closed"].includes(raw.state)
          ? raw
          : normalizePrStatus(raw);
      if (!normalized) continue;
      const info = parsePrUrlInfo(normalized.url);
      if (!info) continue;
      const key = info.url.toLowerCase();
      if (!discoveredByKey.has(key)) {
        const cleanItem = {
          ...normalized,
          url: info.url,
          number: info.number,
          repoSlug: info.repoSlug,
          repoName: info.repoName,
        };
        discoveredByKey.set(key, cleanItem);
        normalizedDiscovered.push(cleanItem);
      }
    }
  }

  const ordered = [];
  const seen = new Set();

  if (Array.isArray(recordedPrs)) {
    for (const raw of recordedPrs) {
      const info = parsePrUrlInfo(typeof raw === "string" ? raw : raw?.url);
      if (!info) continue;
      const key = info.url.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const live = lookupStatus(statusByUrl, key) || discoveredByKey.get(key) || null;
      ordered.push({
        number: info.number,
        url: info.url,
        repoSlug: info.repoSlug,
        repoName: info.repoName,
        isCrossRepo: Boolean(cleanCurrentSlug && info.repoSlug !== cleanCurrentSlug),
        addedAt: validIso(raw?.addedAt),
        state: live?.state ?? null,
        checks: live?.checks ?? null,
      });
    }
  }

  const extraDiscovered = [];
  for (const item of normalizedDiscovered) {
    const key = item.url.toLowerCase();
    if (seen.has(key)) continue;
    const isActive = item.state === "open" || item.state === "draft";
    if (!isActive) {
      const ts = Date.parse(item.updatedAt || item.createdAt || "");
      if (!Number.isFinite(ts)) continue;
      if (Number.isFinite(planMs)) {
        if (ts < planMs - PLAN_PR_CLOCK_SKEW_MS) continue;
      } else {
        if (nowMs - ts > DISCOVERED_CLOSED_PR_MAX_AGE_MS || ts > nowMs + PLAN_PR_CLOCK_SKEW_MS) {
          continue;
        }
      }
    }
    extraDiscovered.push(item);
  }

  extraDiscovered.sort((a, b) => {
    const aMs = Date.parse(a.createdAt || a.updatedAt || "") || 0;
    const bMs = Date.parse(b.createdAt || b.updatedAt || "") || 0;
    if (aMs !== bMs) return aMs - bMs;
    return a.number - b.number;
  });

  for (const item of extraDiscovered) {
    if (ordered.length >= MAX_PRS_PER_PLAN) break;
    const key = item.url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const live = lookupStatus(statusByUrl, key) || item;
    ordered.push({
      number: item.number,
      url: item.url,
      repoSlug: item.repoSlug,
      repoName: item.repoName,
      isCrossRepo: Boolean(cleanCurrentSlug && item.repoSlug !== cleanCurrentSlug),
      addedAt: item.createdAt || item.updatedAt || null,
      state: live?.state ?? null,
      checks: live?.checks ?? null,
    });
  }

  return ordered.slice(0, MAX_PRS_PER_PLAN);
}
