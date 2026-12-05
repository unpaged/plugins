// Shared private OAuth credential store and cross-process refresh lock under
// ~/.unpaged/ (directory mode 0700, atomic auth.json mode 0600).
//
// Used by the `unpaged-cli` installer/login command and the bundled stdio MCP
// bridge across Claude Code, Antigravity, Codex, and GitHub Copilot.
// Zero external dependencies; requires Node.js 22+.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_SERVER_ORIGIN = "https://mcp.unpaged.io";
export const DEFAULT_MCP_URL = `${DEFAULT_SERVER_ORIGIN}/mcp`;
export const UNPAGED_DIR_RELATIVE = ".unpaged";
export const AUTH_FILE_NAME = "auth.json";
export const AUTH_LOCK_NAME = "auth.lock";
export const AUTH_SCHEMA_VERSION = 1;

export const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60 * 1000;
export const LOCK_STALE_MS = 35 * 1000;
export const LOCK_WAIT_TIMEOUT_MS = 25 * 1000;
export const MAX_AUTH_FILE_BYTES = 64 * 1024;
export const AUTH_REFRESH_TIMEOUT_MS = 15 * 1000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const WINDOWS_RETRYABLE_FS_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

export function authPaths(homeDir = homedir()) {
  const rootDir = join(homeDir, UNPAGED_DIR_RELATIVE);
  return {
    rootDir,
    authFile: join(rootDir, AUTH_FILE_NAME),
    lockFile: join(rootDir, AUTH_LOCK_NAME),
  };
}

/**
 * Validates that a credential's server origin is an Unpaged HTTPS host
 * (`https://unpaged.io` or `https://*.unpaged.io`). Tests may pass an explicit
 * `allowLoopback: true` option for local mock servers.
 */
export function normalizeAllowedOrigin(rawUrl, { allowLoopback = false } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "https:" && (host === "unpaged.io" || host.endsWith(".unpaged.io"))) {
    return parsed.origin;
  }
  if (allowLoopback && parsed.protocol === "http:" && LOOPBACK_HOSTS.has(host)) {
    return parsed.origin;
  }
  return null;
}

export function normalizeAllowedEndpoint(rawUrl, expectedOrigin) {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || !expectedOrigin) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.origin !== expectedOrigin) return null;
  return parsed.href;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function ensurePrivateDir(dirPath) {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      await chmod(dirPath, 0o700);
    } catch {
      // Best effort on filesystems that ignore POSIX modes.
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function atomicRename(tmpPath, destPath) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await rename(tmpPath, destPath);
      return;
    } catch (error) {
      if (!WINDOWS_RETRYABLE_FS_CODES.has(error?.code) || attempt === 5) {
        throw error;
      }
      await sleep(25 * (attempt + 1));
    }
  }
}

export function parseAuthRecord(raw, { allowLoopback = false } = {}) {
  let data;
  try {
    data = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (data.schemaVersion !== AUTH_SCHEMA_VERSION) return null;

  const serverOrigin = normalizeAllowedOrigin(data.serverOrigin, { allowLoopback });
  if (!serverOrigin) return null;

  const tokenEndpoint = normalizeAllowedEndpoint(
    data.tokenEndpoint ?? `${serverOrigin}/token`,
    serverOrigin,
  );
  const revocationEndpoint = normalizeAllowedEndpoint(
    data.revocationEndpoint ?? `${serverOrigin}/revoke`,
    serverOrigin,
  );
  if (!tokenEndpoint || !revocationEndpoint) return null;

  if (typeof data.clientId !== "string" || !data.clientId.trim()) return null;
  if (typeof data.accessToken !== "string" || !data.accessToken.trim()) return null;
  if (typeof data.refreshToken !== "string" || !data.refreshToken.trim()) return null;
  if (typeof data.expiresAt !== "number" || !Number.isFinite(data.expiresAt)) return null;

  const record = {
    schemaVersion: AUTH_SCHEMA_VERSION,
    serverOrigin,
    tokenEndpoint,
    revocationEndpoint,
    clientId: data.clientId.trim(),
    accessToken: data.accessToken.trim(),
    refreshToken: data.refreshToken.trim(),
    expiresAt: data.expiresAt,
    updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : new Date(0).toISOString(),
  };
  if (typeof data.clientSecret === "string" && data.clientSecret.trim()) {
    record.clientSecret = data.clientSecret.trim();
  }
  if (typeof data.scope === "string" && data.scope.trim()) {
    record.scope = data.scope.trim();
  }
  if (typeof data.accountEmail === "string" && data.accountEmail.trim()) {
    record.accountEmail = data.accountEmail.trim();
  }
  return record;
}

export async function readAuthRecord({ homeDir = homedir(), allowLoopback = false } = {}) {
  const { authFile } = authPaths(homeDir);
  let raw;
  try {
    raw = await readFile(authFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_AUTH_FILE_BYTES) return null;
  return parseAuthRecord(raw, { allowLoopback });
}

export async function writeAuthRecord(record, { homeDir = homedir(), allowLoopback = false } = {}) {
  const normalized = parseAuthRecord(
    {
      schemaVersion: AUTH_SCHEMA_VERSION,
      ...record,
      updatedAt: record.updatedAt ?? new Date().toISOString(),
    },
    { allowLoopback },
  );
  if (!normalized) {
    throw new Error("Invalid auth record");
  }
  const { authFile } = authPaths(homeDir);
  await ensurePrivateDir(dirname(authFile));
  const tmp = `${authFile}.${process.pid}-${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        await chmod(tmp, 0o600);
      } catch {
        // Best effort.
      }
    }
    await atomicRename(tmp, authFile);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
  return normalized;
}

export async function deleteAuthRecord({ homeDir = homedir() } = {}) {
  const { authFile } = authPaths(homeDir);
  try {
    await rm(authFile, { force: true });
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function readLockMetadata(lockFile) {
  try {
    const raw = await readFile(lockFile, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

async function isUnparseableLockStale(lockFile, nowMs) {
  try {
    const info = await stat(lockFile);
    // Give a brand-new writer plenty of time to finish writing its metadata.
    return nowMs - info.mtimeMs > 2000;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    return false;
  }
}

function isLockRecordStale(meta, nowMs, staleMs, currentHost) {
  if (!meta) return false;
  const createdAt = typeof meta.createdAt === "number" ? meta.createdAt : 0;
  if (!Number.isFinite(createdAt) || nowMs - createdAt > staleMs) return true;
  if (
    meta.host === currentHost &&
    Number.isInteger(meta.pid) &&
    meta.pid > 0 &&
    nowMs - createdAt > 250 &&
    !isProcessAlive(meta.pid)
  ) {
    return true;
  }
  return false;
}

async function releaseLockIfOwned(lockFile, expectedToken) {
  const meta = await readLockMetadata(lockFile);
  if (meta && meta.token === expectedToken) {
    await rm(lockFile, { force: true }).catch(() => undefined);
  }
}

/**
 * Serializes credential mutations and token refreshes across processes using an
 * exclusive lock file at `~/.unpaged/auth.lock` with stale-lock recovery.
 */
export async function withAuthLock(
  fn,
  {
    homeDir = homedir(),
    timeoutMs = LOCK_WAIT_TIMEOUT_MS,
    staleMs = LOCK_STALE_MS,
    now = () => Date.now(),
    host = hostname(),
  } = {},
) {
  const { rootDir, lockFile } = authPaths(homeDir);
  await ensurePrivateDir(rootDir);

  const token = randomBytes(12).toString("hex");
  const deadline = now() + timeoutMs;

  let acquired = false;
  while (!acquired) {
    try {
      const handle = await open(lockFile, "wx", 0o600);
      try {
        const payload = JSON.stringify({
          pid: process.pid,
          host,
          createdAt: now(),
          token,
        });
        await handle.writeFile(`${payload}\n`, "utf8");
      } finally {
        await handle.close();
      }
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }

    const existing = await readLockMetadata(lockFile);
    const staleParsed = isLockRecordStale(existing, now(), staleMs, host);
    const staleCorrupt = !existing && (await isUnparseableLockStale(lockFile, now()));
    if (staleParsed || staleCorrupt) {
      // Short jitter + re-read before unlinking reduces race with another reclaimer.
      await sleep(15 + Math.floor(Math.random() * 25));
      const rechecked = await readLockMetadata(lockFile);
      if (
        (staleParsed && rechecked && rechecked.token === existing.token && isLockRecordStale(rechecked, now(), staleMs, host)) ||
        (staleCorrupt && !rechecked && (await isUnparseableLockStale(lockFile, now())))
      ) {
        await rm(lockFile, { force: true }).catch(() => undefined);
        continue;
      }
    }

    if (now() >= deadline) {
      throw new Error("Timed out waiting for Unpaged credential lock");
    }
    await sleep(40 + Math.floor(Math.random() * 40));
  }

  try {
    return await fn();
  } finally {
    await releaseLockIfOwned(lockFile, token);
  }
}

function isTokenFresh(auth, nowMs, marginMs) {
  return Boolean(auth && auth.accessToken && auth.expiresAt > nowMs + marginMs);
}

/**
 * Calls the OAuth `/token` endpoint to rotate the refresh token and obtain a
 * fresh access token. Never logs or throws credential values.
 */
export async function refreshAccessToken(
  auth,
  { fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = AUTH_REFRESH_TIMEOUT_MS, allowLoopback = false } = {},
) {
  const origin = normalizeAllowedOrigin(auth?.serverOrigin, { allowLoopback });
  const tokenEndpoint = normalizeAllowedEndpoint(auth?.tokenEndpoint, origin);
  if (!origin || !tokenEndpoint) {
    return { status: "expired", reason: "invalid_server_origin" };
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: auth.refreshToken,
    client_id: auth.clientId,
  });
  if (auth.clientSecret) {
    body.set("client_secret", auth.clientSecret);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      signal: controller.signal,
    });
  } catch (error) {
    return {
      status: "transient_error",
      reason: error?.name === "AbortError" ? "refresh_timeout" : "network_error",
    };
  } finally {
    clearTimeout(timer);
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (response.ok) {
    const accessToken = typeof payload?.access_token === "string" ? payload.access_token.trim() : "";
    const refreshToken =
      typeof payload?.refresh_token === "string" && payload.refresh_token.trim()
        ? payload.refresh_token.trim()
        : auth.refreshToken;
    const expiresInSec =
      typeof payload?.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0
        ? payload.expires_in
        : 3600;
    if (!accessToken) {
      return { status: "transient_error", reason: "malformed_token_response" };
    }
    return {
      status: "ok",
      auth: {
        ...auth,
        accessToken,
        refreshToken,
        expiresAt: now() + expiresInSec * 1000,
        scope: typeof payload?.scope === "string" && payload.scope.trim() ? payload.scope.trim() : auth.scope,
        updatedAt: new Date(now()).toISOString(),
      },
    };
  }

  const oauthError = typeof payload?.error === "string" ? payload.error : "";
  if (
    response.status === 400 ||
    response.status === 401 ||
    oauthError === "invalid_grant" ||
    oauthError === "invalid_client"
  ) {
    return {
      status: "expired",
      reason: oauthError || `http_${response.status}`,
    };
  }

  return {
    status: "transient_error",
    reason: oauthError || `http_${response.status}`,
  };
}

/**
 * Returns a fresh OAuth credential from `~/.unpaged/auth.json`.
 *
 * When a refresh is needed (expiring soon or forced after an HTTP 401), this
 * acquires `~/.unpaged/auth.lock` and re-reads `auth.json` before calling
 * `/token` so concurrent agents share the rotated successor token rather than
 * colliding on Unpaged's atomic refresh-token rotation.
 */
export async function ensureFreshAuth({
  homeDir = homedir(),
  forceRefresh = false,
  failedAccessToken = null,
  marginMs = ACCESS_TOKEN_REFRESH_MARGIN_MS,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  allowLoopback = false,
  refreshTimeoutMs = AUTH_REFRESH_TIMEOUT_MS,
  lockTimeoutMs = LOCK_WAIT_TIMEOUT_MS,
  lockStaleMs = LOCK_STALE_MS,
} = {}) {
  const initial = await readAuthRecord({ homeDir, allowLoopback });
  if (!initial) return { status: "missing" };

  if (!forceRefresh && isTokenFresh(initial, now(), marginMs)) {
    return { status: "ok", auth: initial, refreshed: false };
  }

  const initialRefreshToken = initial.refreshToken;
  const initialAccessToken = failedAccessToken || initial.accessToken;

  try {
    return await withAuthLock(
      async () => {
        const current = await readAuthRecord({ homeDir, allowLoopback });
        if (!current) return { status: "missing" };

        // Another process already rotated or replaced the credentials while we waited.
        const rotatedByPeer =
          current.refreshToken !== initialRefreshToken ||
          (current.accessToken !== initialAccessToken && isTokenFresh(current, now(), marginMs));
        if (rotatedByPeer && isTokenFresh(current, now(), marginMs)) {
          return { status: "ok", auth: current, refreshed: false, reusedPeerRefresh: true };
        }
        if (!forceRefresh && isTokenFresh(current, now(), marginMs)) {
          return { status: "ok", auth: current, refreshed: false };
        }

        const refreshed = await refreshAccessToken(current, {
          fetchImpl,
          now,
          timeoutMs: refreshTimeoutMs,
          allowLoopback,
        });
        if (refreshed.status !== "ok") {
          return refreshed;
        }

        const saved = await writeAuthRecord(refreshed.auth, { homeDir, allowLoopback });
        return { status: "ok", auth: saved, refreshed: true };
      },
      { homeDir, timeoutMs: lockTimeoutMs, staleMs: lockStaleMs, now },
    );
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : null;
    const message = typeof error?.message === "string" ? error.message : "";
    const reason = message.includes("credential lock")
      ? "credential_lock_timeout"
      : code
        ? `credential_store_${code.toLowerCase()}`
        : "credential_store_error";
    return { status: "transient_error", reason };
  }
}

const PROXY_ENV_NAMES = new Set(["HTTP_PROXY", "HTTPS_PROXY"]);

/**
 * Normalizes an HTTP_PROXY / HTTPS_PROXY value to a form Node's startup
 * `NODE_USE_ENV_PROXY=1` parser (undici `EnvHttpProxyAgent`) accepts without
 * throwing at process startup. Prefixes `http://` when no scheme is present
 * (matching curl/git/Go) and rejects unsupported protocols, non-root paths,
 * queries, hashes, or malformed URLs.
 */
export function normalizeProxyUrl(rawValue) {
  if (typeof rawValue !== "string") return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const candidate = hasScheme ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname &&
      parsed.pathname === "/" &&
      !parsed.search &&
      !parsed.hash
    ) {
      return candidate;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Computes a sanitized child environment with `NODE_USE_ENV_PROXY=1` when at
 * least one valid HTTP/HTTPS proxy variable is configured and the process has
 * not already opted in or explicitly opted out (`NODE_USE_ENV_PROXY=0`).
 * Invalid proxy entries are dropped so Node's startup parser cannot crash.
 * Returns `null` when no re-exec is needed.
 */
export function buildProxyReexecEnv(env = process.env, execArgv = process.execArgv) {
  if (Array.isArray(execArgv) && execArgv.includes("--use-env-proxy")) return null;
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === "NODE_USE_ENV_PROXY" && env[key] !== undefined) return null;
    if (
      upper === "NODE_OPTIONS" &&
      typeof env[key] === "string" &&
      /(^|\s)--use-env-proxy(\s|$)/.test(env[key])
    ) {
      return null;
    }
  }

  let hasAnyProxyVar = false;
  let hasValidProxy = false;
  const nextEnv = { ...env };
  for (const key of Object.keys(nextEnv)) {
    if (!PROXY_ENV_NAMES.has(key.toUpperCase())) continue;
    const raw = nextEnv[key];
    if (typeof raw !== "string" || !raw.trim()) {
      delete nextEnv[key];
      continue;
    }
    hasAnyProxyVar = true;
    const normalized = normalizeProxyUrl(raw);
    if (normalized) {
      nextEnv[key] = normalized;
      hasValidProxy = true;
    } else {
      delete nextEnv[key];
    }
  }

  if (!hasAnyProxyVar || !hasValidProxy) return null;
  nextEnv.NODE_USE_ENV_PROXY = "1";
  return nextEnv;
}

/**
 * Re-executes the current Node entrypoint with `childEnv` and `stdio: "inherit"`,
 * forwarding termination signals and exit status cleanly.
 */
export function reexecWithEnv(childEnv, { label = "unpaged" } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
      env: childEnv,
      stdio: "inherit",
    });
    const onSigTerm = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore if the child already exited.
      }
    };
    const onSigInt = () => {
      if (!process.stdin.isTTY) {
        try {
          child.kill("SIGINT");
        } catch {
          // Ignore if the child already exited.
        }
      }
    };
    process.on("SIGTERM", onSigTerm);
    process.on("SIGINT", onSigInt);
    const cleanup = () => {
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);
    };
    child.on("error", (err) => {
      cleanup();
      process.stderr.write(`${label}: failed to start with proxy support: ${err.message}\n`);
      process.exitCode = 1;
      resolve();
    });
    child.on("exit", (code, signal) => {
      cleanup();
      if (signal) {
        try {
          process.kill(process.pid, signal);
        } catch {
          process.exitCode = 1;
        }
      } else {
        process.exitCode = code ?? 1;
      }
      resolve();
    });
  });
}
