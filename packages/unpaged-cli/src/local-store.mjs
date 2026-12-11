// Shared private Local files configuration, 12-hour offline pass store, and
// authenticated local MCP server archive downloader under ~/.unpaged/.
//
// Used by `unpaged-cli` (install/update/status/logout) and the bundled stdio
// MCP bridge (`mcp-bridge.mjs`). Zero external dependencies; requires Node 22+.
// Never touches files inside the user's chosen local whiteboards folder except
// creating the folder itself when requested during setup.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  DEFAULT_SERVER_ORIGIN,
  UNPAGED_DIR_RELATIVE,
  ensureFreshAuth,
  normalizeAllowedOrigin,
  withAuthLock,
} from "./auth-store.mjs";

export const LOCAL_CONFIG_FILE_NAME = "local.json";
export const LOCAL_PASS_FILE_NAME = "local-pass.json";
export const LOCAL_DOCS_FILE_NAME = "local-docs.json";
export const LOCAL_SERVER_DIR_NAME = "local-server";
export const LOCAL_SERVER_ENTRY_NAME = "index.js";

export const LOCAL_CONFIG_SCHEMA_VERSION = 1;
export const LOCAL_PASS_SCHEMA_VERSION = 1;
export const LOCAL_DOCS_SCHEMA_VERSION = 1;
export const MAX_KNOWN_LOCAL_DOC_IDS = 5000;
export const LOCAL_DOCS_MAX_BYTES = 512 * 1024;

export const LOCAL_MODE_DESKTOP = "desktop";
export const LOCAL_MODE_STANDALONE = "standalone";
export const DESKTOP_APP_BUNDLE_ID = "io.unpaged.desktop";

export const LOCAL_MCP_STATUS_PATH = "/local-mcp/status";
export const LOCAL_MCP_PASS_PATH = "/local-mcp/pass";
export const LOCAL_MCP_PACKAGE_PATH = "/local-mcp/package.tgz";
export const LOCAL_MCP_PACKAGE_VERSION_HEADER = "x-unpaged-package-version";
export const LOCAL_MCP_PACKAGE_SHA256_HEADER = "x-unpaged-package-sha256";

export const LOCAL_PASS_REFRESH_MARGIN_MS = 4 * 60 * 60 * 1000;
export const LOCAL_CONFIG_MAX_BYTES = 16 * 1024;
export const LOCAL_PASS_MAX_BYTES = 16 * 1024;
export const LOCAL_ARCHIVE_MAX_BYTES = 32 * 1024 * 1024;
export const LOCAL_EXTRACT_MAX_BYTES = 64 * 1024 * 1024;
export const LOCAL_HTTP_TIMEOUT_MS = 15 * 1000;
export const LOCAL_DOWNLOAD_TIMEOUT_MS = 120 * 1000;
export const LOCAL_NPM_INSTALL_TIMEOUT_MS = 180 * 1000;
export const DESKTOP_SOCKET_PROBE_TIMEOUT_MS = 500;

const WINDOWS_RETRYABLE_FS_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

export function localPaths(homeDir = homedir()) {
  const rootDir = join(homeDir, UNPAGED_DIR_RELATIVE);
  const serverDir = join(rootDir, LOCAL_SERVER_DIR_NAME);
  return {
    rootDir,
    configFile: join(rootDir, LOCAL_CONFIG_FILE_NAME),
    passFile: join(rootDir, LOCAL_PASS_FILE_NAME),
    docsFile: join(rootDir, LOCAL_DOCS_FILE_NAME),
    serverDir,
    serverEntry: join(serverDir, LOCAL_SERVER_ENTRY_NAME),
    defaultWorkspaceDir: join(homeDir, "Documents", "Unpaged"),
  };
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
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

async function writePrivateJsonAtomic(filePath, payload) {
  await ensurePrivateDir(dirname(filePath));
  const tmp = `${filePath}.${process.pid}-${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        await chmod(tmp, 0o600);
      } catch {
        // Best effort.
      }
    }
    await atomicRename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Resolves a user-entered folder path (expanding a leading `~` or `~/` to
 * `homeDir`) into a clean absolute path. Rejects empty values and NUL bytes.
 */
export function expandWorkspacePath(rawInput, { homeDir = homedir(), cwd = process.cwd() } = {}) {
  if (typeof rawInput !== "string") {
    throw new Error("Local whiteboards folder path must be a string.");
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Local whiteboards folder path cannot be empty.");
  }
  if (trimmed.includes("\0") || /[\r\n]/.test(trimmed)) {
    throw new Error("Local whiteboards folder path contains invalid control characters.");
  }
  if (trimmed === "~") {
    return resolve(homeDir);
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homeDir, trimmed.slice(2));
  }
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);
}

export function formatDisplayPath(absPath, homeDir = homedir()) {
  if (typeof absPath !== "string" || !absPath) return "";
  const normalizedHome = resolve(homeDir);
  const normalizedPath = resolve(absPath);
  if (normalizedPath === normalizedHome) return "~";
  if (normalizedPath.startsWith(`${normalizedHome}/`) || normalizedPath.startsWith(`${normalizedHome}\\`)) {
    return `~${normalizedPath.slice(normalizedHome.length)}`;
  }
  return normalizedPath;
}

export function defaultDesktopCandidatePaths(homeDir = homedir()) {
  return [
    "/Applications/Unpaged.app/Contents/MacOS/unpaged",
    join(homeDir, "Applications", "Unpaged.app", "Contents", "MacOS", "unpaged"),
  ];
}

function normalizeMacPath(filePath) {
  const slashes = String(filePath).replace(/\\/g, "/");
  return slashes.startsWith("/")
    ? posix.normalize(slashes)
    : posix.normalize(resolve(filePath).replace(/\\/g, "/"));
}

export function isTemporaryDesktopPath(filePath, homeDir = homedir()) {
  if (typeof filePath !== "string" || !filePath) return true;
  const normalized = normalizeMacPath(filePath);
  const downloadsDir = posix.join(normalizeMacPath(homeDir), "Downloads");
  return (
    normalized.startsWith("/Volumes/") ||
    normalized.includes("/AppTranslocation/") ||
    normalized === downloadsDir ||
    normalized.startsWith(`${downloadsDir}/`)
  );
}

export function desktopAppDisplayPath(executable, homeDir = homedir()) {
  if (typeof executable !== "string" || !executable) return "";
  const normalized = normalizeMacPath(executable);
  const suffix = "/Contents/MacOS/unpaged";
  const bundlePath = normalized.endsWith(suffix)
    ? normalized.slice(0, -suffix.length)
    : normalized;
  const normalizedHome = normalizeMacPath(homeDir);
  if (bundlePath === normalizedHome) return "~";
  if (bundlePath.startsWith(`${normalizedHome}/`)) {
    return `~${bundlePath.slice(normalizedHome.length)}`;
  }
  return bundlePath;
}

async function isExecutableRegularFile(filePath) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Detects an installed copy of Unpaged for Mac in `/Applications` or
 * `~/Applications` (ignoring temporary mount/Downloads locations). Returns
 * `{ executable, appPath }` or `null`.
 */
export async function detectDesktopApp({
  homeDir = homedir(),
  platform = process.platform,
  candidatePaths = null,
} = {}) {
  if (!candidatePaths && platform !== "darwin") {
    return null;
  }
  const candidates = candidatePaths ?? defaultDesktopCandidatePaths(homeDir);
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "string") continue;
    if (!candidatePaths && isTemporaryDesktopPath(candidate, homeDir)) continue;
    if (await isExecutableRegularFile(candidate)) {
      const normalized = resolve(candidate);
      const macNormalized = normalizeMacPath(normalized);
      const suffix = "/Contents/MacOS/unpaged";
      return {
        executable: normalized,
        appPath: macNormalized.endsWith(suffix)
          ? normalized.slice(0, -suffix.length)
          : normalized,
      };
    }
  }
  return null;
}

export async function isDesktopExecutableInstalled(config) {
  if (!config || config.mode !== LOCAL_MODE_DESKTOP || typeof config.desktopExecutable !== "string") {
    return false;
  }
  return isExecutableRegularFile(config.desktopExecutable);
}

function probeUnixSocket(sockPath, timeoutMs = DESKTOP_SOCKET_PROBE_TIMEOUT_MS) {
  return new Promise((resolveProbe) => {
    let settled = false;
    let socket = null;
    const finish = (live) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket) {
        socket.destroy();
      }
      resolveProbe(live);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    try {
      socket = createConnection({ path: sockPath });
    } catch {
      finish(false);
      return;
    }
    socket.once("connect", () => finish(true));
    socket.on("error", () => finish(false));
    socket.once("close", () => finish(false));
  });
}

/**
 * Returns true if the Unpaged Mac desktop app's Unix agent socket has a live
 * listener, meaning the app is currently running and can answer without being
 * cold-launched. A stale socket file left behind on disk after exit or crash
 * fails the connect probe (ECONNREFUSED) and returns false.
 */
export async function isDesktopAppSocketPresent({
  homeDir = homedir(),
  platform = process.platform,
  socketPaths = null,
  timeoutMs = DESKTOP_SOCKET_PROBE_TIMEOUT_MS,
  probeSocketImpl = probeUnixSocket,
} = {}) {
  if (!socketPaths && platform !== "darwin") return false;
  const candidates = socketPaths ?? [
    join(homeDir, "Library", "Application Support", DESKTOP_APP_BUNDLE_ID, "agent.sock"),
    join(tmpdir(), DESKTOP_APP_BUNDLE_ID, "agent.sock"),
  ];
  for (const sockPath of candidates) {
    try {
      const info = await stat(sockPath);
      if (!info.isSocket()) continue;
      if (await probeSocketImpl(sockPath, timeoutMs)) return true;
    } catch {
      // Missing, stale, or inaccessible.
    }
  }
  return false;
}

export function parseLocalConfig(raw, { allowLoopback = false } = {}) {
  let data;
  try {
    data = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (data.schemaVersion !== LOCAL_CONFIG_SCHEMA_VERSION) return null;

  const mode = data.mode === undefined ? LOCAL_MODE_STANDALONE : data.mode;
  if (mode !== LOCAL_MODE_DESKTOP && mode !== LOCAL_MODE_STANDALONE) return null;

  const serverOrigin =
    data.serverOrigin === undefined
      ? DEFAULT_SERVER_ORIGIN
      : normalizeAllowedOrigin(data.serverOrigin, { allowLoopback });
  if (!serverOrigin) return null;

  if (mode === LOCAL_MODE_DESKTOP) {
    if (
      typeof data.desktopExecutable !== "string" ||
      !data.desktopExecutable.trim() ||
      data.desktopExecutable.includes("\0")
    ) {
      return null;
    }
    const record = {
      schemaVersion: LOCAL_CONFIG_SCHEMA_VERSION,
      mode: LOCAL_MODE_DESKTOP,
      desktopExecutable: data.desktopExecutable.trim(),
      serverOrigin,
      updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : new Date(0).toISOString(),
    };
    if (typeof data.workspaceDir === "string" && data.workspaceDir.trim() && !data.workspaceDir.includes("\0")) {
      record.workspaceDir = data.workspaceDir.trim();
    }
    if (typeof data.serverDir === "string" && data.serverDir.trim() && !data.serverDir.includes("\0")) {
      record.serverDir = data.serverDir.trim();
    }
    return record;
  }

  if (typeof data.workspaceDir !== "string" || !data.workspaceDir.trim() || data.workspaceDir.includes("\0")) {
    return null;
  }
  if (typeof data.serverDir !== "string" || !data.serverDir.trim() || data.serverDir.includes("\0")) {
    return null;
  }

  const record = {
    schemaVersion: LOCAL_CONFIG_SCHEMA_VERSION,
    mode: LOCAL_MODE_STANDALONE,
    workspaceDir: data.workspaceDir.trim(),
    serverDir: data.serverDir.trim(),
    serverOrigin,
    updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : new Date(0).toISOString(),
  };
  if (typeof data.packageVersion === "string" && data.packageVersion.trim()) {
    record.packageVersion = data.packageVersion.trim();
  }
  if (typeof data.packageSha256 === "string" && SHA256_HEX_PATTERN.test(data.packageSha256.trim())) {
    record.packageSha256 = data.packageSha256.trim();
  }
  if (typeof data.nativeDepsOk === "boolean") {
    record.nativeDepsOk = data.nativeDepsOk;
  }
  if (typeof data.preferStandalone === "boolean") {
    record.preferStandalone = data.preferStandalone;
  }
  return record;
}

export async function readLocalConfig({ homeDir = homedir(), allowLoopback = false } = {}) {
  const { configFile } = localPaths(homeDir);
  let raw;
  try {
    raw = await readFile(configFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (Buffer.byteLength(raw, "utf8") > LOCAL_CONFIG_MAX_BYTES) return null;
  return parseLocalConfig(raw, { allowLoopback });
}

export async function writeLocalConfig(record, { homeDir = homedir(), allowLoopback = false } = {}) {
  const { configFile, serverDir } = localPaths(homeDir);
  const mode = record.mode ?? LOCAL_MODE_STANDALONE;
  const normalized = parseLocalConfig(
    {
      schemaVersion: LOCAL_CONFIG_SCHEMA_VERSION,
      mode,
      ...(mode === LOCAL_MODE_STANDALONE ? { serverDir } : {}),
      serverOrigin: DEFAULT_SERVER_ORIGIN,
      ...record,
      updatedAt: record.updatedAt ?? new Date().toISOString(),
    },
    { allowLoopback },
  );
  if (!normalized) {
    throw new Error("Invalid local whiteboards configuration.");
  }
  await writePrivateJsonAtomic(configFile, normalized);
  return normalized;
}

export function parseLocalPass(raw) {
  let data;
  try {
    data = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (data.schemaVersion !== LOCAL_PASS_SCHEMA_VERSION) return null;
  if (typeof data.pass !== "string" || !data.pass.trim()) return null;
  if (typeof data.expiresAt !== "number" || !Number.isFinite(data.expiresAt) || data.expiresAt <= 0) {
    return null;
  }
  return {
    schemaVersion: LOCAL_PASS_SCHEMA_VERSION,
    pass: data.pass.trim(),
    expiresAt: data.expiresAt,
    fetchedAt: typeof data.fetchedAt === "string" ? data.fetchedAt : new Date(0).toISOString(),
  };
}

export async function readLocalPass({ homeDir = homedir() } = {}) {
  const { passFile } = localPaths(homeDir);
  let raw;
  try {
    raw = await readFile(passFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (Buffer.byteLength(raw, "utf8") > LOCAL_PASS_MAX_BYTES) return null;
  return parseLocalPass(raw);
}

export async function writeLocalPass(record, { homeDir = homedir(), now = () => Date.now() } = {}) {
  const normalized = parseLocalPass({
    schemaVersion: LOCAL_PASS_SCHEMA_VERSION,
    ...record,
    fetchedAt: record.fetchedAt ?? new Date(now()).toISOString(),
  });
  if (!normalized) {
    throw new Error("Invalid local offline pass record.");
  }
  const { passFile } = localPaths(homeDir);
  await writePrivateJsonAtomic(passFile, normalized);
  return normalized;
}

/**
 * Deletes `~/.unpaged/local-pass.json` only. Never touches `~/.unpaged/local.json`
 * or any file inside the user's whiteboards folder.
 */
export async function deleteLocalPass({ homeDir = homedir() } = {}) {
  const { passFile } = localPaths(homeDir);
  try {
    await rm(passFile, { force: true });
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Reads the persisted set of known local whiteboard IDs (`~/.unpaged/local-docs.json`,
 * mode `0600`). Stores only opaque document IDs (never titles or contents) so a
 * fresh bridge process routes follow-up calls offline and fails closed instead of
 * leaking local IDs to `mcp.unpaged.io`.
 */
export async function readKnownLocalDocIds({ homeDir = homedir() } = {}) {
  const { docsFile } = localPaths(homeDir);
  let raw;
  try {
    raw = await readFile(docsFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return new Set();
    return new Set();
  }
  if (Buffer.byteLength(raw, "utf8") > LOCAL_DOCS_MAX_BYTES) return new Set();
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== LOCAL_DOCS_SCHEMA_VERSION) {
      return new Set();
    }
    if (!Array.isArray(parsed.ids)) return new Set();
    const out = new Set();
    for (const id of parsed.ids) {
      if (typeof id === "string" && id.trim() && id.length <= 256) {
        out.add(id.trim());
        if (out.size >= MAX_KNOWN_LOCAL_DOC_IDS) break;
      }
    }
    return out;
  } catch {
    return new Set();
  }
}

export async function recordKnownLocalDocIds(ids, { homeDir = homedir() } = {}) {
  const incoming = [];
  for (const id of ids ?? []) {
    if (typeof id === "string" && id.trim() && id.length <= 256) {
      incoming.push(id.trim());
    }
  }
  if (incoming.length === 0) return false;
  const existing = await readKnownLocalDocIds({ homeDir });
  let changed = false;
  for (const id of incoming) {
    if (!existing.has(id)) {
      existing.add(id);
      changed = true;
    }
  }
  if (!changed) return false;
  const list = [...existing].slice(-MAX_KNOWN_LOCAL_DOC_IDS);
  const { docsFile } = localPaths(homeDir);
  await writePrivateJsonAtomic(docsFile, {
    schemaVersion: LOCAL_DOCS_SCHEMA_VERSION,
    ids: list,
  });
  return true;
}

export async function removeKnownLocalDocId(id, { homeDir = homedir() } = {}) {
  if (typeof id !== "string" || !id.trim()) return false;
  const existing = await readKnownLocalDocIds({ homeDir });
  if (!existing.delete(id.trim())) return false;
  const { docsFile } = localPaths(homeDir);
  await writePrivateJsonAtomic(docsFile, {
    schemaVersion: LOCAL_DOCS_SCHEMA_VERSION,
    ids: [...existing],
  });
  return true;
}

export function isLocalPassValid(passRecord, nowMs = Date.now()) {
  return Boolean(passRecord && typeof passRecord.pass === "string" && passRecord.pass.length > 0 && passRecord.expiresAt > nowMs);
}

export function shouldRefreshLocalPass(
  passRecord,
  nowMs = Date.now(),
  marginMs = LOCAL_PASS_REFRESH_MARGIN_MS,
) {
  if (!isLocalPassValid(passRecord, nowMs)) return true;
  return passRecord.expiresAt <= nowMs + marginMs;
}

export async function isLocalServerInstalled({ homeDir = homedir(), config = null } = {}) {
  const paths = localPaths(homeDir);
  const entry = config?.serverDir ? join(config.serverDir, LOCAL_SERVER_ENTRY_NAME) : paths.serverEntry;
  try {
    const info = await stat(entry);
    return info.isFile();
  } catch {
    return false;
  }
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function authorizedLocalFetch({
  path,
  method = "GET",
  accept = "application/json",
  homeDir = homedir(),
  serverOrigin = null,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  allowLoopback = false,
  timeoutMs = LOCAL_HTTP_TIMEOUT_MS,
  lockTimeoutMs = undefined,
}) {
  const authOpts = {
    homeDir,
    fetchImpl,
    now,
    allowLoopback,
    ...(lockTimeoutMs !== undefined ? { lockTimeoutMs } : {}),
  };
  let authResult = await ensureFreshAuth(authOpts);
  if (authResult.status === "missing" || authResult.status === "expired") {
    return { kind: "auth_required", reason: authResult.status };
  }
  if (authResult.status === "transient_error") {
    return { kind: "transient_error", reason: authResult.reason };
  }

  let origin = normalizeAllowedOrigin(serverOrigin ?? authResult.auth.serverOrigin, { allowLoopback });
  if (!origin) {
    return { kind: "transient_error", reason: "disallowed_origin" };
  }

  let response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      `${origin}${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${authResult.auth.accessToken}`,
          Accept: accept,
        },
      },
      timeoutMs,
    );
  } catch (error) {
    return {
      kind: "transient_error",
      reason: error?.name === "AbortError" ? "request_timeout" : "network_error",
    };
  }

  if (response.status === 401) {
    await response.body?.cancel?.().catch(() => undefined);
    authResult = await ensureFreshAuth({
      ...authOpts,
      forceRefresh: true,
      failedAccessToken: authResult.auth.accessToken,
    });
    if (authResult.status === "missing" || authResult.status === "expired") {
      return { kind: "auth_required", reason: authResult.status };
    }
    if (authResult.status === "transient_error") {
      return { kind: "transient_error", reason: authResult.reason };
    }
    origin = normalizeAllowedOrigin(serverOrigin ?? authResult.auth.serverOrigin, { allowLoopback });
    if (!origin) {
      return { kind: "transient_error", reason: "disallowed_origin" };
    }
    try {
      response = await fetchWithTimeout(
        fetchImpl,
        `${origin}${path}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${authResult.auth.accessToken}`,
            Accept: accept,
          },
        },
        timeoutMs,
      );
    } catch (error) {
      return {
        kind: "transient_error",
        reason: error?.name === "AbortError" ? "request_timeout" : "network_error",
      };
    }
    if (response.status === 401) {
      await response.body?.cancel?.().catch(() => undefined);
      return { kind: "auth_required", reason: "rejected_after_refresh" };
    }
  }

  return { kind: "http", response, origin };
}

/**
 * Checks whether Local files MCP support is permitted for the signed-in account.
 */
export async function fetchLocalMcpStatus({
  homeDir = homedir(),
  serverOrigin = null,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  allowLoopback = false,
  timeoutMs = LOCAL_HTTP_TIMEOUT_MS,
  lockTimeoutMs = undefined,
} = {}) {
  const req = await authorizedLocalFetch({
    path: LOCAL_MCP_STATUS_PATH,
    method: "GET",
    homeDir,
    serverOrigin,
    fetchImpl,
    now,
    allowLoopback,
    timeoutMs,
    lockTimeoutMs,
  });
  if (req.kind !== "http") {
    return { status: req.kind, reason: req.reason };
  }
  const { response, origin } = req;
  if (response.status === 404 || response.status === 405) {
    await response.body?.cancel?.().catch(() => undefined);
    return { status: "not_supported" };
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => undefined);
    return { status: "transient_error", reason: `http_${response.status}` };
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    return { status: "transient_error", reason: "invalid_status_json" };
  }
  if (payload?.allowed === true) {
    const packageVersion = typeof payload.packageVersion === "string" ? payload.packageVersion.trim() : "";
    const packageSha256 = typeof payload.packageSha256 === "string" ? payload.packageSha256.trim() : "";
    const packageBytes = typeof payload.packageBytes === "number" ? payload.packageBytes : 0;
    if (!packageVersion || !SHA256_HEX_PATTERN.test(packageSha256)) {
      return { status: "transient_error", reason: "malformed_status_payload" };
    }
    return {
      status: "allowed",
      packageVersion,
      packageSha256,
      packageBytes,
      serverOrigin: origin,
    };
  }
  if (payload?.allowed === false) {
    return {
      status: "denied",
      reason: typeof payload.reason === "string" ? payload.reason : "unavailable",
    };
  }
  return { status: "transient_error", reason: "malformed_status_payload" };
}

async function postPassWithAccessToken({ origin, accessToken, fetchImpl, timeoutMs }) {
  let response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      `${origin}${LOCAL_MCP_PASS_PATH}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
        },
      },
      timeoutMs,
    );
  } catch (error) {
    return {
      status: "transient_error",
      reason: error?.name === "AbortError" ? "request_timeout" : "network_error",
    };
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (response.status === 401) {
    return { status: "unauthorized" };
  }
  if (response.status === 403) {
    return {
      status: "denied",
      reason: typeof payload?.reason === "string" ? payload.reason : "unavailable",
    };
  }
  if (response.status === 503) {
    return {
      status: payload?.reason === "not-set-up" ? "denied" : "transient_error",
      reason: typeof payload?.reason === "string" ? payload.reason : "http_503",
    };
  }
  if (!response.ok) {
    return { status: "transient_error", reason: `http_${response.status}` };
  }
  if (
    typeof payload?.pass !== "string" ||
    !payload.pass.trim() ||
    typeof payload?.expiresAt !== "number" ||
    !Number.isFinite(payload.expiresAt)
  ) {
    return { status: "transient_error", reason: "malformed_pass_response" };
  }
  return {
    status: "ok",
    pass: payload.pass.trim(),
    expiresAt: payload.expiresAt,
    packageVersion: typeof payload.packageVersion === "string" ? payload.packageVersion.trim() : null,
    packageSha256: typeof payload.packageSha256 === "string" ? payload.packageSha256.trim() : null,
  };
}

/**
 * Ensures `~/.unpaged/local-pass.json` holds a fresh 12-hour offline pass,
 * refreshing it online via `POST /local-mcp/pass` serialized under
 * `~/.unpaged/auth.lock` (never nesting `ensureFreshAuth` inside the lock so
 * concurrent agents cannot deadlock).
 *
 * When the network is unreachable and the stored pass is still valid, returns
 * `{ status: "ok", passRecord, refreshed: false, offline: true }` so offline
 * local whiteboard work continues without interruption until expiry.
 */
export async function ensureLocalPassFresh({
  homeDir = homedir(),
  serverOrigin = null,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  allowLoopback = false,
  force = false,
  marginMs = LOCAL_PASS_REFRESH_MARGIN_MS,
  timeoutMs = LOCAL_HTTP_TIMEOUT_MS,
  lockTimeoutMs = undefined,
} = {}) {
  const existing = await readLocalPass({ homeDir });
  if (!force && !shouldRefreshLocalPass(existing, now(), marginMs)) {
    return { status: "ok", passRecord: existing, refreshed: false };
  }

  const fallbackOffline = (reason) => {
    if (!force && isLocalPassValid(existing, now())) {
      return { status: "ok", passRecord: existing, refreshed: false, offline: true, reason };
    }
    return null;
  };

  const authOpts = {
    homeDir,
    fetchImpl,
    now,
    allowLoopback,
    ...(lockTimeoutMs !== undefined ? { lockTimeoutMs } : {}),
  };
  let authResult = await ensureFreshAuth(authOpts);
  if (authResult.status === "missing" || authResult.status === "expired") {
    return fallbackOffline(authResult.status) ?? { status: "auth_required", reason: authResult.status };
  }
  if (authResult.status === "transient_error") {
    return fallbackOffline(authResult.reason) ?? { status: "transient_error", reason: authResult.reason };
  }

  const lockOpts = {
    homeDir,
    now,
    ...(lockTimeoutMs !== undefined ? { timeoutMs: lockTimeoutMs } : {}),
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    const origin = normalizeAllowedOrigin(serverOrigin ?? authResult.auth.serverOrigin, { allowLoopback });
    if (!origin) {
      return fallbackOffline("disallowed_origin") ?? { status: "transient_error", reason: "disallowed_origin" };
    }

    let lockedOutcome;
    try {
      lockedOutcome = await withAuthLock(async () => {
        const current = await readLocalPass({ homeDir });
        if (!force && !shouldRefreshLocalPass(current, now(), marginMs)) {
          return { status: "ok", passRecord: current, refreshed: false, reusedPeerRefresh: true };
        }
        const minted = await postPassWithAccessToken({
          origin,
          accessToken: authResult.auth.accessToken,
          fetchImpl,
          timeoutMs,
        });
        if (minted.status !== "ok") {
          return minted;
        }
        const saved = await writeLocalPass(
          { pass: minted.pass, expiresAt: minted.expiresAt },
          { homeDir, now },
        );
        return {
          status: "ok",
          passRecord: saved,
          refreshed: true,
          packageVersion: minted.packageVersion,
          packageSha256: minted.packageSha256,
        };
      }, lockOpts);
    } catch {
      return fallbackOffline("pass_lock_error") ?? { status: "transient_error", reason: "pass_lock_error" };
    }

    if (lockedOutcome.status === "unauthorized" && attempt === 0) {
      // Release lock first (already released above), force-refresh OAuth token, then retry once.
      authResult = await ensureFreshAuth({
        ...authOpts,
        forceRefresh: true,
        failedAccessToken: authResult.auth.accessToken,
      });
      if (authResult.status === "missing" || authResult.status === "expired") {
        return fallbackOffline(authResult.status) ?? { status: "auth_required", reason: authResult.status };
      }
      if (authResult.status === "transient_error") {
        return fallbackOffline(authResult.reason) ?? { status: "transient_error", reason: authResult.reason };
      }
      continue;
    }

    if (lockedOutcome.status === "ok") {
      return lockedOutcome;
    }
    if (lockedOutcome.status === "unauthorized") {
      return fallbackOffline("rejected_after_refresh") ?? { status: "auth_required", reason: "rejected_after_refresh" };
    }
    if (lockedOutcome.status === "denied") {
      return lockedOutcome;
    }
    return fallbackOffline(lockedOutcome.reason) ?? lockedOutcome;
  }

  return fallbackOffline("refresh_failed") ?? { status: "transient_error", reason: "refresh_failed" };
}

function readTarString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul < 0 ? length : nul).toString("utf8");
}

function readTarOctal(buf, start, length) {
  if (length > 0 && (buf[start] & 0x80) !== 0) {
    // GNU base-256 numeric encoding.
    let value = 0;
    for (let i = 1; i < length; i++) {
      value = value * 256 + buf[start + i];
    }
    return value;
  }
  const text = readTarString(buf, start, length).trim();
  if (!text) return 0;
  const parsed = Number.parseInt(text, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error("Invalid numeric field in local server archive.");
  }
  return parsed;
}

function parsePaxRecords(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const space = buf.indexOf(0x20, pos);
    if (space < 0) break;
    const len = Number.parseInt(buf.subarray(pos, space).toString("ascii"), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > buf.length) break;
    const record = buf.subarray(space + 1, pos + len).toString("utf8").replace(/\n$/, "");
    const eq = record.indexOf("=");
    if (eq > 0) {
      out[record.slice(0, eq)] = record.slice(eq + 1);
    }
    pos += len;
  }
  return out;
}

function sanitizeArchiveEntryPath(rawPath) {
  let normalized = String(rawPath ?? "").replace(/^\.\//, "");
  if (normalized.startsWith("package/")) {
    normalized = normalized.slice("package/".length);
  }
  if (!normalized || normalized.endsWith("/")) return null;
  if (
    normalized.includes("\0") ||
    normalized.includes("\\") ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    throw new Error(`Refused unsafe path in local server archive: ${rawPath}`);
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Refused unsafe path in local server archive: ${rawPath}`);
    }
  }
  return segments.join("/");
}

/**
 * Extracts a gzip-compressed tar archive (`npm pack` format) into `destDir`
 * using only Node built-ins. Strips the leading `package/` prefix, accepts
 * only regular files and directories, and rejects symlinks, path traversal,
 * and oversized archives.
 */
export async function extractTgzArchive(
  tgzBuffer,
  destDir,
  { maxExtractBytes = LOCAL_EXTRACT_MAX_BYTES, maxEntries = 2000 } = {},
) {
  const tarBuf = gunzipSync(tgzBuffer, { maxOutputLength: maxExtractBytes + 1024 * 1024 });
  await ensurePrivateDir(destDir);

  let offset = 0;
  let totalBytes = 0;
  let entryCount = 0;
  let paxOverrides = null;
  let gnuLongName = null;
  const extractedFiles = [];

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const name = readTarString(header, 0, 100);
    const mode = readTarOctal(header, 100, 8);
    let size = readTarOctal(header, 124, 12);
    const rawType = header[156];
    const typeflag = rawType === 0 ? "0" : String.fromCharCode(rawType);
    const prefix = readTarString(header, 345, 155);

    if (paxOverrides?.size) {
      const paxSize = Number(paxOverrides.size);
      if (Number.isFinite(paxSize) && paxSize >= 0) size = paxSize;
    }

    const dataStart = offset + 512;
    const paddedSize = Math.ceil(size / 512) * 512;
    if (dataStart + size > tarBuf.length) {
      throw new Error("Truncated local server archive.");
    }
    const content = tarBuf.subarray(dataStart, dataStart + size);
    offset = dataStart + paddedSize;

    if (typeflag === "x") {
      paxOverrides = parsePaxRecords(content);
      continue;
    }
    if (typeflag === "g") {
      continue;
    }
    if (typeflag === "L") {
      gnuLongName = readTarString(content, 0, content.length);
      continue;
    }

    const entryPath = gnuLongName ?? paxOverrides?.path ?? (prefix ? `${prefix}/${name}` : name);
    paxOverrides = null;
    gnuLongName = null;

    if (typeflag === "5") {
      continue;
    }
    if (typeflag !== "0") {
      throw new Error(`Unsupported entry type "${typeflag}" in local server archive.`);
    }

    const relPath = sanitizeArchiveEntryPath(entryPath);
    if (!relPath) continue;

    entryCount++;
    if (entryCount > maxEntries) {
      throw new Error("Local server archive contains too many entries.");
    }
    totalBytes += size;
    if (totalBytes > maxExtractBytes) {
      throw new Error("Local server archive exceeds maximum unpacked size.");
    }

    const absTarget = resolve(destDir, relPath);
    const resolvedDest = resolve(destDir);
    if (!absTarget.startsWith(`${resolvedDest}/`) && !absTarget.startsWith(`${resolvedDest}\\`)) {
      throw new Error(`Refused path outside destination: ${relPath}`);
    }
    await mkdir(dirname(absTarget), { recursive: true, mode: 0o700 });
    await writeFile(absTarget, content, { mode: (mode & 0o100) !== 0 || relPath === LOCAL_SERVER_ENTRY_NAME ? 0o700 : 0o600 });
    extractedFiles.push(relPath);
  }

  return extractedFiles;
}

export function defaultInstallLocalDeps(
  dirPath,
  { env = process.env, platform = process.platform, timeoutMs = LOCAL_NPM_INSTALL_TIMEOUT_MS } = {},
) {
  return new Promise((resolveInstall) => {
    const isWin = platform === "win32";
    const file = isWin ? env.ComSpec || "cmd.exe" : "npm";
    const args = isWin
      ? ["/d", "/s", "/c", "npm.cmd install --omit=dev --no-audit --no-fund"]
      : ["install", "--omit=dev", "--no-audit", "--no-fund"];

    execFile(
      file,
      args,
      {
        cwd: dirPath,
        env,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (error, _stdout, stderr) => {
        if (error) {
          const detail = (stderr || error.message || "npm install failed").trim().split("\n").slice(-3).join(" ");
          resolveInstall({ ok: false, error: detail.slice(0, 300) });
          return;
        }
        resolveInstall({ ok: true, error: null });
      },
    );
  });
}

/**
 * Downloads `GET /local-mcp/package.tgz`, verifies its SHA-256 against the
 * status digest and response header, unpacks into a staging directory, installs
 * public OS drawing libraries (`@napi-rs/canvas`, `sharp`, fonts), and swaps it
 * atomically into `~/.unpaged/local-server/`.
 */
export async function downloadAndInstallLocalServer({
  homeDir = homedir(),
  expectedSha256 = null,
  expectedVersion = null,
  serverOrigin = null,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  allowLoopback = false,
  installDepsImpl = defaultInstallLocalDeps,
  env = process.env,
  platform = process.platform,
  timeoutMs = LOCAL_DOWNLOAD_TIMEOUT_MS,
  lockTimeoutMs = undefined,
} = {}) {
  const req = await authorizedLocalFetch({
    path: LOCAL_MCP_PACKAGE_PATH,
    method: "GET",
    accept: "application/gzip, application/octet-stream",
    homeDir,
    serverOrigin,
    fetchImpl,
    now,
    allowLoopback,
    timeoutMs,
    lockTimeoutMs,
  });
  if (req.kind !== "http") {
    throw new Error(`Could not download the local whiteboards helper (${req.reason}).`);
  }
  const { response } = req;
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => undefined);
    throw new Error(`Local whiteboards helper download refused (HTTP ${response.status}).`);
  }

  const headerSha = response.headers.get(LOCAL_MCP_PACKAGE_SHA256_HEADER)?.trim() || null;
  const headerVersion = response.headers.get(LOCAL_MCP_PACKAGE_VERSION_HEADER)?.trim() || null;
  const archiveBuf = Buffer.from(await response.arrayBuffer());
  if (archiveBuf.length === 0 || archiveBuf.length > LOCAL_ARCHIVE_MAX_BYTES) {
    throw new Error("Downloaded local whiteboards archive has an invalid size.");
  }

  const actualSha256 = createHash("sha256").update(archiveBuf).digest("hex");
  if (expectedSha256 && actualSha256 !== expectedSha256) {
    throw new Error("Local whiteboards archive checksum mismatch — aborted without changing installed files.");
  }
  if (headerSha && actualSha256 !== headerSha) {
    throw new Error("Local whiteboards archive header checksum mismatch — aborted without changing installed files.");
  }

  const { rootDir, serverDir } = localPaths(homeDir);
  await ensurePrivateDir(rootDir);

  const suffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const stagingDir = join(rootDir, `.local-server-staging-${suffix}`);
  const backupDir = join(rootDir, `.local-server-backup-${suffix}`);

  try {
    const extracted = await extractTgzArchive(archiveBuf, stagingDir);
    if (!extracted.includes(LOCAL_SERVER_ENTRY_NAME) || !extracted.includes("package.json")) {
      throw new Error("Local whiteboards archive is missing required runtime files.");
    }

    const depsResult = await installDepsImpl(stagingDir, { env, platform });

    let hadExisting = false;
    try {
      await access(serverDir);
      hadExisting = true;
    } catch {
      hadExisting = false;
    }

    if (hadExisting) {
      await atomicRename(serverDir, backupDir);
    }
    try {
      await atomicRename(stagingDir, serverDir);
    } catch (swapError) {
      if (hadExisting) {
        await atomicRename(backupDir, serverDir).catch(() => undefined);
      }
      throw swapError;
    }
    if (hadExisting) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    }

    return {
      serverDir,
      packageVersion: headerVersion || expectedVersion || "unknown",
      packageSha256: actualSha256,
      nativeDepsOk: Boolean(depsResult?.ok),
      nativeDepsError: depsResult?.ok ? null : (depsResult?.error || "Could not install picture libraries"),
    };
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
