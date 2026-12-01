// Non-blocking, TTL-cached GitHub pull request status and check-rollup tracker
// for the unified Unpaged Antigravity side panel. Invokes the user's local `gh`
// CLI strictly via execFile (never shell: true, GH_PROMPT_DISABLED=1), fails
// silently when `gh` is absent, unauthenticated, or offline, and holds zero
// GitHub credentials itself.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildCliSpawnPlan } from "./auto-architecture-worker.mjs";
import { normalizePrStatus, parsePrUrlInfo } from "./pr-status-core.mjs";

const GH_JSON_FIELDS = "number,url,state,isDraft,createdAt,updatedAt,statusCheckRollup";
const GH_BRANCH_LIST_JSON_FIELDS = `${GH_JSON_FIELDS},headRepositoryOwner`;
const GH_TIMEOUT_MS = 12 * 1000;
const GH_MAX_BUFFER = 2 * 1024 * 1024;
const DEFAULT_OPEN_TTL_MS = 30 * 1000;
const DEFAULT_CLOSED_TTL_MS = 5 * 60 * 1000;
const DEFAULT_BRANCH_LIST_TTL_MS = 45 * 1000;
const DEFAULT_ERROR_BACKOFF_MS = 60 * 1000;
const DEFAULT_UNAVAILABLE_BACKOFF_MS = 5 * 60 * 1000;
const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_MAX_CACHE_ENTRIES = 120;

const UNAVAILABLE_ERROR_PATTERN =
  /not logged into any github|gh auth login|authentication failed|http 401|bad credentials|enoent/i;
const NON_GITHUB_REMOTE_PATTERN =
  /none of the git remotes configured for this repository point to a known github host/i;

export function resolveGhExecutable({
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
  existsFn = existsSync,
} = {}) {
  if (platform !== "win32") {
    const pathDirs = String(env?.PATH || "").split(":").filter(Boolean);
    const inPath = pathDirs.some((dir) => existsFn(join(dir, "gh")));
    if (!inPath) {
      const found = [
        "/opt/homebrew/bin/gh",
        "/usr/local/bin/gh",
        join(homeDir, ".local", "bin", "gh"),
      ].find((candidate) => existsFn(candidate));
      if (found) return found;
    }
  }
  return "gh";
}

export function defaultExecGh(
  args,
  {
    cwd = tmpdir(),
    env = process.env,
    homeDir = homedir(),
    platform = process.platform,
    signal = undefined,
    timeoutMs = GH_TIMEOUT_MS,
  } = {}
) {
  return new Promise((resolvePromise) => {
    const ghBin = resolveGhExecutable({ env, homeDir, platform });
    const mergedEnv = { ...env, GH_PROMPT_DISABLED: "1" };
    const plan = buildCliSpawnPlan(ghBin, args, {
      cwd: cwd || tmpdir(),
      env: mergedEnv,
      platform,
    });
    if (plan.notFound) {
      resolvePromise({ ok: false, unavailable: true, error: "gh CLI not found" });
      return;
    }

    execFile(
      plan.command,
      plan.args,
      {
        cwd: plan.options.cwd,
        encoding: "utf8",
        env: plan.options.env,
        timeout: timeoutMs,
        maxBuffer: GH_MAX_BUFFER,
        windowsHide: true,
        ...(signal ? { signal } : {}),
        ...(plan.options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (error, stdout, stderr) => {
        try {
          plan.cleanup?.();
        } catch {
          // Best-effort cleanup.
        }
        if (error) {
          const code = typeof error.code === "string" ? error.code : "";
          const combined = `${code} ${stderr || ""} ${error.message || ""}`.trim();
          const unavailable =
            code === "ENOENT" || UNAVAILABLE_ERROR_PATTERN.test(combined);
          const nonGithubRemote = NON_GITHUB_REMOTE_PATTERN.test(combined);
          resolvePromise({
            ok: false,
            unavailable,
            nonGithubRemote,
            aborted: Boolean(error.name === "AbortError" || signal?.aborted),
            error: combined.slice(0, 200),
          });
          return;
        }
        const trimmed = typeof stdout === "string" ? stdout.trim() : "";
        if (!trimmed) {
          resolvePromise({ ok: false, unavailable: false, error: "empty gh output" });
          return;
        }
        try {
          resolvePromise({ ok: true, data: JSON.parse(trimmed) });
        } catch {
          resolvePromise({ ok: false, unavailable: false, error: "invalid gh JSON" });
        }
      }
    );
  });
}

function parseMinFreshMs(minFreshAt) {
  if (typeof minFreshAt === "number" && Number.isFinite(minFreshAt)) return minFreshAt;
  if (typeof minFreshAt === "string" && minFreshAt.trim()) {
    const ms = Date.parse(minFreshAt);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

export function createPrStatusTracker({
  execGh = defaultExecGh,
  now = () => Date.now(),
  openTtlMs = DEFAULT_OPEN_TTL_MS,
  closedTtlMs = DEFAULT_CLOSED_TTL_MS,
  branchListTtlMs = DEFAULT_BRANCH_LIST_TTL_MS,
  errorBackoffMs = DEFAULT_ERROR_BACKOFF_MS,
  unavailableBackoffMs = DEFAULT_UNAVAILABLE_BACKOFF_MS,
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES,
  enabled = true,
} = {}) {
  const urlCache = new Map();
  const branchCache = new Map();
  const inFlightUrls = new Set();
  const inFlightBranches = new Set();
  const pendingQueue = [];
  const activeControllers = new Set();
  const idleWaiters = new Set();

  let runningCount = 0;
  let ghUnavailableUntil = 0;
  let closed = false;

  function pruneMap(map) {
    while (map.size > maxCacheEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  function notifyIfIdle() {
    if (runningCount === 0 && pendingQueue.length === 0 && idleWaiters.size > 0) {
      for (const resolve of [...idleWaiters]) {
        idleWaiters.delete(resolve);
        resolve();
      }
    }
  }

  function pumpQueue() {
    if (closed) return;
    while (runningCount < maxConcurrent && pendingQueue.length > 0) {
      const job = pendingQueue.shift();
      runningCount += 1;
      const controller = new AbortController();
      activeControllers.add(controller);
      Promise.resolve()
        .then(() => job(controller.signal))
        .catch(() => {})
        .finally(() => {
          activeControllers.delete(controller);
          runningCount -= 1;
          pumpQueue();
          notifyIfIdle();
        });
    }
  }

  function enqueue(job) {
    if (closed || !enabled) return;
    pendingQueue.push(job);
    pumpQueue();
  }

  function isUrlFresh(entry, nowMs, minFreshMs) {
    if (!entry) return false;
    if (entry.fetchedAt < minFreshMs) return false;
    if (entry.error) {
      return nowMs - entry.fetchedAt < errorBackoffMs;
    }
    const ttl =
      entry.status?.state === "merged" || entry.status?.state === "closed"
        ? closedTtlMs
        : openTtlMs;
    return nowMs - entry.fetchedAt < ttl;
  }

  function isBranchFresh(entry, nowMs, minFreshMs) {
    if (!entry) return false;
    if (entry.fetchedAt < minFreshMs) return false;
    const ttl = entry.nonGithubRemote
      ? unavailableBackoffMs
      : entry.error
        ? errorBackoffMs
        : branchListTtlMs;
    return nowMs - entry.fetchedAt < ttl;
  }

  function scheduleUrlFetch(canonicalUrl, lowerKey) {
    if (closed || !enabled || inFlightUrls.has(lowerKey)) return;
    if (now() < ghUnavailableUntil) return;
    inFlightUrls.add(lowerKey);
    enqueue(async (signal) => {
      try {
        const res = await execGh(["pr", "view", canonicalUrl, "--json", GH_JSON_FIELDS], {
          signal,
        });
        if (closed || res?.aborted) return;
        const fetchedAt = now();
        if (res?.ok && res.data) {
          const normalized = normalizePrStatus(res.data);
          if (normalized) {
            urlCache.set(lowerKey, { status: normalized, fetchedAt, error: false });
            pruneMap(urlCache);
            return;
          }
        }
        if (res?.unavailable) {
          ghUnavailableUntil = fetchedAt + unavailableBackoffMs;
        }
        const prev = urlCache.get(lowerKey);
        urlCache.set(lowerKey, { status: prev?.status ?? null, fetchedAt, error: true });
        pruneMap(urlCache);
      } finally {
        inFlightUrls.delete(lowerKey);
      }
    });
  }

  function scheduleBranchFetch(repoRoot, branch, originSlug, cacheKey) {
    if (closed || !enabled || inFlightBranches.has(cacheKey)) return;
    if (now() < ghUnavailableUntil) return;
    const expectedOwner =
      typeof originSlug === "string" && originSlug.includes("/")
        ? originSlug.split("/")[0].trim().toLowerCase()
        : "";
    if (!expectedOwner) return;
    inFlightBranches.add(cacheKey);
    enqueue(async (signal) => {
      try {
        const res = await execGh(
          ["pr", "list", "--head", branch, "--state", "all", "--limit", "10", "--json", GH_BRANCH_LIST_JSON_FIELDS],
          { cwd: repoRoot, signal }
        );
        if (closed || res?.aborted) return;
        const fetchedAt = now();
        if (res?.ok && Array.isArray(res.data)) {
          const items = [];
          for (const raw of res.data) {
            const headOwner =
              typeof raw?.headRepositoryOwner?.login === "string"
                ? raw.headRepositoryOwner.login.trim().toLowerCase()
                : "";
            if (!headOwner || headOwner !== expectedOwner) continue;
            const normalized = normalizePrStatus(raw);
            if (!normalized) continue;
            items.push(normalized);
            urlCache.set(normalized.url.toLowerCase(), {
              status: normalized,
              fetchedAt,
              error: false,
            });
          }
          pruneMap(urlCache);
          branchCache.set(cacheKey, { items, fetchedAt, error: false });
          pruneMap(branchCache);
          return;
        }
        if (res?.unavailable) {
          ghUnavailableUntil = fetchedAt + unavailableBackoffMs;
        }
        const prev = branchCache.get(cacheKey);
        branchCache.set(cacheKey, {
          items: prev?.items ?? [],
          fetchedAt,
          error: true,
          nonGithubRemote: Boolean(res?.nonGithubRemote),
        });
        pruneMap(branchCache);
      } finally {
        inFlightBranches.delete(cacheKey);
      }
    });
  }

  return {
    getBranchPrs({
      repoRoot = null,
      branch = null,
      isDefaultBranch = false,
      originSlug = null,
      minFreshAt = null,
    } = {}) {
      if (!enabled || closed || isDefaultBranch || !repoRoot || !branch || !originSlug) {
        return [];
      }
      const cleanSlug = String(originSlug).trim().toLowerCase();
      if (!cleanSlug.includes("/")) return [];
      const cacheKey = `${repoRoot}\n${branch}\n${cleanSlug}`;
      const nowMs = now();
      const minFreshMs = parseMinFreshMs(minFreshAt);
      const cached = branchCache.get(cacheKey);
      if (!isBranchFresh(cached, nowMs, minFreshMs)) {
        scheduleBranchFetch(repoRoot, branch, cleanSlug, cacheKey);
      }
      return cached?.items ? [...cached.items] : [];
    },

    getPrSnapshot(urls, { minFreshAt = null } = {}) {
      const snapshot = new Map();
      if (!Array.isArray(urls) || urls.length === 0) return snapshot;
      const nowMs = now();
      const minFreshMs = parseMinFreshMs(minFreshAt);
      const seen = new Set();
      for (const rawUrl of urls) {
        const info = parsePrUrlInfo(rawUrl);
        if (!info) continue;
        const lowerKey = info.url.toLowerCase();
        if (seen.has(lowerKey)) continue;
        seen.add(lowerKey);
        const cached = urlCache.get(lowerKey);
        if (cached?.status) {
          snapshot.set(lowerKey, cached.status);
        }
        if (enabled && !closed && !isUrlFresh(cached, nowMs, minFreshMs)) {
          scheduleUrlFetch(info.url, lowerKey);
        }
      }
      return snapshot;
    },

    invalidateRepo(repoRoot) {
      if (!repoRoot) return;
      const prefix = `${repoRoot}\n`;
      for (const key of [...branchCache.keys()]) {
        if (key.startsWith(prefix)) branchCache.delete(key);
      }
      for (const [key, entry] of [...urlCache.entries()]) {
        urlCache.set(key, { ...entry, fetchedAt: 0 });
      }
      ghUnavailableUntil = 0;
    },

    whenIdle() {
      if (runningCount === 0 && pendingQueue.length === 0) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        idleWaiters.add(resolve);
      });
    },

    close() {
      closed = true;
      pendingQueue.length = 0;
      for (const controller of [...activeControllers]) {
        try {
          controller.abort();
        } catch {
          // Ignore abort failures.
        }
      }
      activeControllers.clear();
      notifyIfIdle();
    },
  };
}
