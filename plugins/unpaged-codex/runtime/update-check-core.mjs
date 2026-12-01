// Pure update-check helpers shared between Node plugins, unpaged-cli, and
// Claude Code's sandboxed mod runtime. Zero Node built-in imports.

export const UPDATE_CHECK_SCHEMA_VERSION = 1;
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_FETCH_TIMEOUT_MS = 4000;
export const UPDATE_CACHE_RELATIVE = ".unpaged/update-check.json";

export const PLUGIN_MANIFEST_URLS = Object.freeze({
  unpaged:
    "https://raw.githubusercontent.com/unpaged/plugins/main/plugins/unpaged/.claude-plugin/plugin.json",
  "unpaged-antigravity":
    "https://raw.githubusercontent.com/unpaged/plugins/main/plugins/unpaged-antigravity/plugin.json",
  "unpaged-codex":
    "https://raw.githubusercontent.com/unpaged/plugins/main/plugins/unpaged-codex/.codex-plugin/plugin.json",
});

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const MAX_CLOCK_SKEW_MS = 60 * 1000;

export function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const match = raw.trim().match(SEMVER_RE);
  if (!match) return null;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (parts.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  return parts;
}

export function normalizeSemver(raw) {
  const parts = parseSemver(raw);
  return parts ? `${parts[0]}.${parts[1]}.${parts[2]}` : null;
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function isNewerVersion(latest, current) {
  return compareSemver(latest, current) === 1;
}

export function extractManifestVersion(raw) {
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return normalizeSemver(parsed.version);
  } catch {
    return null;
  }
}

export function normalizeUpdateCache(raw) {
  const empty = { schemaVersion: UPDATE_CHECK_SCHEMA_VERSION, plugins: {} };
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
    const rawPlugins = parsed.plugins;
    if (!rawPlugins || typeof rawPlugins !== "object" || Array.isArray(rawPlugins)) return empty;
    const plugins = {};
    for (const key of Object.keys(PLUGIN_MANIFEST_URLS)) {
      const entry = rawPlugins[key];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const latestVersion = normalizeSemver(entry.latestVersion);
      const checkedAt =
        typeof entry.checkedAt === "number" && Number.isFinite(entry.checkedAt) && entry.checkedAt > 0
          ? entry.checkedAt
          : null;
      if (latestVersion && checkedAt !== null) {
        plugins[key] = { latestVersion, checkedAt };
      }
    }
    return { schemaVersion: UPDATE_CHECK_SCHEMA_VERSION, plugins };
  } catch {
    return empty;
  }
}

export function isCacheFresh(entry, nowMs, ttlMs = UPDATE_CHECK_TTL_MS) {
  if (!entry || typeof entry.checkedAt !== "number" || !Number.isFinite(entry.checkedAt)) {
    return false;
  }
  if (!normalizeSemver(entry.latestVersion)) return false;
  const age = nowMs - entry.checkedAt;
  return age >= -MAX_CLOCK_SKEW_MS && age < ttlMs;
}

export function formatUpdateNotice({
  currentVersion,
  latestVersion,
  command = "npx unpaged-cli update",
}) {
  const cur = normalizeSemver(currentVersion);
  const lat = normalizeSemver(latestVersion);
  if (cur && lat) {
    return `Unpaged plugin update available (v${cur} → v${lat}) — run ${command}`;
  }
  return `Unpaged plugin update available — run ${command}`;
}
