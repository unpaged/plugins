// Once-a-day update checker for Unpaged plugins (Node.js runtime).
// Caches the latest known plugin version in ~/.unpaged/update-check.json for
// 24 hours, uses a short fetch timeout, fails completely silently offline, and
// never overwrites installed plugin files automatically.

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  PLUGIN_MANIFEST_URLS,
  UPDATE_CHECK_TTL_MS,
  UPDATE_FETCH_TIMEOUT_MS,
  compareSemver,
  extractManifestVersion,
  formatUpdateNotice,
  isCacheFresh,
  isNewerVersion,
  normalizeSemver,
  normalizeUpdateCache,
  parseSemver,
} from "./update-check-core.mjs";

export {
  PLUGIN_MANIFEST_URLS,
  UPDATE_CHECK_TTL_MS,
  UPDATE_FETCH_TIMEOUT_MS,
  compareSemver,
  extractManifestVersion,
  formatUpdateNotice,
  isCacheFresh,
  isNewerVersion,
  normalizeSemver,
  normalizeUpdateCache,
  parseSemver,
};

export function getUpdateCachePath(homeDir = homedir()) {
  return join(homeDir, ".unpaged", "update-check.json");
}

export async function readUpdateCache({ homeDir = homedir() } = {}) {
  try {
    const raw = await readFile(getUpdateCachePath(homeDir), "utf8");
    return normalizeUpdateCache(raw);
  } catch {
    return normalizeUpdateCache(null);
  }
}

export async function writeUpdateCache(cache, { homeDir = homedir() } = {}) {
  const normalized = normalizeUpdateCache(cache);
  const filePath = getUpdateCachePath(homeDir);
  const dir = dirname(filePath);
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700).catch(() => {});
    await writeFile(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => {});
    await rename(tmpPath, filePath);
  } catch {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

export async function clearPluginUpdateCache(pluginKey, { homeDir = homedir(), latestVersion = null, now = () => Date.now() } = {}) {
  if (!Object.hasOwn(PLUGIN_MANIFEST_URLS, pluginKey)) return;
  const cache = await readUpdateCache({ homeDir });
  const normalizedVersion = latestVersion ? normalizeSemver(latestVersion) : null;
  if (normalizedVersion) {
    cache.plugins[pluginKey] = { latestVersion: normalizedVersion, checkedAt: now() };
  } else {
    delete cache.plugins[pluginKey];
  }
  await writeUpdateCache(cache, { homeDir });
}

function buildResult({ pluginKey, currentVersion, latestVersion, checkedAt, fromCache, checked, command }) {
  const updateAvailable = Boolean(latestVersion && isNewerVersion(latestVersion, currentVersion));
  return {
    pluginKey,
    checked,
    fromCache,
    currentVersion,
    latestVersion: latestVersion ?? null,
    checkedAt: checkedAt ?? null,
    updateAvailable,
    notice: updateAvailable
      ? formatUpdateNotice({ currentVersion, latestVersion, command })
      : null,
  };
}

export async function readCachedPluginUpdate({
  pluginKey,
  currentVersion,
  homeDir = homedir(),
  now = () => Date.now(),
  ttlMs = UPDATE_CHECK_TTL_MS,
  command = "npx unpaged-cli update",
} = {}) {
  const cur = normalizeSemver(currentVersion);
  if (!cur || !Object.hasOwn(PLUGIN_MANIFEST_URLS, pluginKey)) {
    return buildResult({
      pluginKey,
      currentVersion: cur ?? String(currentVersion ?? ""),
      latestVersion: null,
      checkedAt: null,
      fromCache: false,
      checked: false,
      command,
    });
  }
  const cache = await readUpdateCache({ homeDir });
  const entry = cache.plugins[pluginKey] ?? null;
  const fresh = isCacheFresh(entry, now(), ttlMs);
  return {
    ...buildResult({
      pluginKey,
      currentVersion: cur,
      latestVersion: entry?.latestVersion ?? null,
      checkedAt: entry?.checkedAt ?? null,
      fromCache: Boolean(entry),
      checked: fresh,
      command,
    }),
    fresh,
  };
}

export async function checkForPluginUpdate({
  pluginKey,
  currentVersion,
  homeDir = homedir(),
  now = () => Date.now(),
  fetchImpl = globalThis.fetch,
  ttlMs = UPDATE_CHECK_TTL_MS,
  timeoutMs = UPDATE_FETCH_TIMEOUT_MS,
  force = false,
  signal = null,
  command = "npx unpaged-cli update",
} = {}) {
  const cur = normalizeSemver(currentVersion);
  const manifestUrl = Object.hasOwn(PLUGIN_MANIFEST_URLS, pluginKey)
    ? PLUGIN_MANIFEST_URLS[pluginKey]
    : null;
  if (!cur || !manifestUrl) {
    return buildResult({
      pluginKey,
      currentVersion: cur ?? String(currentVersion ?? ""),
      latestVersion: null,
      checkedAt: null,
      fromCache: false,
      checked: false,
      command,
    });
  }

  const nowMs = now();
  const cache = await readUpdateCache({ homeDir });
  const existing = cache.plugins[pluginKey] ?? null;

  if (!force && isCacheFresh(existing, nowMs, ttlMs)) {
    return buildResult({
      pluginKey,
      currentVersion: cur,
      latestVersion: existing.latestVersion,
      checkedAt: existing.checkedAt,
      fromCache: true,
      checked: true,
      command,
    });
  }

  if (typeof fetchImpl !== "function") {
    return buildResult({
      pluginKey,
      currentVersion: cur,
      latestVersion: existing?.latestVersion ?? null,
      checkedAt: existing?.checkedAt ?? null,
      fromCache: Boolean(existing),
      checked: false,
      command,
    });
  }

  try {
    if (signal?.aborted) {
      return buildResult({
        pluginKey,
        currentVersion: cur,
        latestVersion: existing?.latestVersion ?? null,
        checkedAt: existing?.checkedAt ?? null,
        fromCache: Boolean(existing),
        checked: false,
        command,
      });
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    let response;
    try {
      response = await fetchImpl(manifestUrl, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "unpaged-plugin-update-check",
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    }

    if (!response || !response.ok || signal?.aborted) {
      return buildResult({
        pluginKey,
        currentVersion: cur,
        latestVersion: existing?.latestVersion ?? null,
        checkedAt: existing?.checkedAt ?? null,
        fromCache: Boolean(existing),
        checked: false,
        command,
      });
    }

    const bodyText = await response.text();
    const latestVersion = extractManifestVersion(bodyText);
    if (!latestVersion || signal?.aborted) {
      return buildResult({
        pluginKey,
        currentVersion: cur,
        latestVersion: existing?.latestVersion ?? null,
        checkedAt: existing?.checkedAt ?? null,
        fromCache: Boolean(existing),
        checked: false,
        command,
      });
    }

    cache.plugins[pluginKey] = { latestVersion, checkedAt: nowMs };
    await writeUpdateCache(cache, { homeDir });

    return buildResult({
      pluginKey,
      currentVersion: cur,
      latestVersion,
      checkedAt: nowMs,
      fromCache: false,
      checked: true,
      command,
    });
  } catch {
    return buildResult({
      pluginKey,
      currentVersion: cur,
      latestVersion: existing?.latestVersion ?? null,
      checkedAt: existing?.checkedAt ?? null,
      fromCache: Boolean(existing),
      checked: false,
      command,
    });
  }
}
