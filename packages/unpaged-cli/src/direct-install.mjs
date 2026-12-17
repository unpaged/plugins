// Direct disk installation and inspection for Unpaged plugins across
// Antigravity, Claude Code, Codex, and GitHub Copilot when an agent's CLI
// binary is not installed on the machine (for example desktop-only installs
// on Windows, macOS, or Linux). Zero external dependencies; requires
// Node.js 22+.

import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { compareSemver, parseSemver } from "./update-check-core.mjs";

export const PLUGINS_ARCHIVE_URL =
  "https://github.com/unpaged/plugins/archive/refs/heads/main.tar.gz";
export const UNPAGED_MARKETPLACE_REPO = "unpaged/plugins";
export const UNPAGED_GIT_URL = "https://github.com/unpaged/plugins.git";

const DEFAULT_FETCH_TIMEOUT_MS = 30 * 1000;
const DEFAULT_MAX_COMPRESSED_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_EXTRACTED_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5000;
const WINDOWS_RETRYABLE_FS_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const SAFE_VERSION_RE = /^[0-9A-Za-z._-]+$/;

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

async function retryableRename(src, dst, renameFn = rename) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await renameFn(src, dst);
      return;
    } catch (error) {
      if (!WINDOWS_RETRYABLE_FS_CODES.has(error?.code) || attempt === 5) {
        throw error;
      }
      await sleep(25 * (attempt + 1));
    }
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizePluginVersion(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "." || trimmed.includes("..") || !SAFE_VERSION_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function getEnvVar(env, name) {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(env ?? {})) {
    if (k.toLowerCase() === target && typeof v === "string") {
      return v;
    }
  }
  return "";
}

export function getClaudeConfigDir(homeDir = homedir(), env = process.env) {
  const custom = getEnvVar(env, "CLAUDE_CONFIG_DIR").trim();
  return custom || join(homeDir, ".claude");
}

export function getCodexHomeDir(homeDir = homedir(), env = process.env) {
  const custom = getEnvVar(env, "CODEX_HOME").trim();
  return custom || join(homeDir, ".codex");
}

export function getCopilotHomeDir(homeDir = homedir(), env = process.env) {
  const custom = getEnvVar(env, "COPILOT_HOME").trim();
  return custom || join(homeDir, ".copilot");
}

function readTarString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul < 0 ? length : nul).toString("utf8");
}

function readTarNumber(buf, start, length) {
  if (length > 0 && (buf[start] & 0x80) !== 0) {
    // GNU base-256 numeric encoding (non-negative sizes/modes).
    if ((buf[start] & 0x40) !== 0) {
      throw new Error("Unsupported negative numeric field in plugins archive.");
    }
    let value = 0;
    for (let i = 1; i < length; i++) {
      value = value * 256 + buf[start + i];
    }
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error("Invalid numeric field in plugins archive.");
    }
    return value;
  }
  const text = readTarString(buf, start, length).trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new Error("Invalid octal numeric field in plugins archive.");
  }
  const parsed = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("Invalid numeric field in plugins archive.");
  }
  return parsed;
}

function parsePaxRecords(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const space = buf.indexOf(0x20, pos);
    if (space <= pos) break;
    const lenStr = buf.subarray(pos, space).toString("ascii");
    if (!/^\d+$/.test(lenStr)) break;
    const len = Number.parseInt(lenStr, 10);
    if (!Number.isSafeInteger(len) || len <= 0 || pos + len > buf.length) break;
    const record = buf.subarray(space + 1, pos + len).toString("utf8").replace(/\n$/, "");
    const eq = record.indexOf("=");
    if (eq > 0) {
      out[record.slice(0, eq)] = record.slice(eq + 1);
    }
    pos += len;
  }
  return out;
}

function sanitizeArchivePath(rawPath, typeflag) {
  const raw = String(rawPath ?? "");
  if (
    raw.includes("\0") ||
    raw.includes("\\") ||
    raw.startsWith("/") ||
    /^[a-zA-Z]:/.test(raw)
  ) {
    throw new Error(`Refused unsafe path in plugins archive: ${rawPath}`);
  }
  let normalized = raw.replace(/^(\.\/)+/, "");
  if (typeflag === "5") {
    normalized = normalized.replace(/\/+$/, "");
    if (!normalized || normalized === ".") {
      return { skip: true, segments: [] };
    }
  } else if (!normalized || normalized.endsWith("/")) {
    throw new Error(`Refused invalid file path in plugins archive: ${rawPath}`);
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes(":")) {
      throw new Error(`Refused unsafe path in plugins archive: ${rawPath}`);
    }
  }
  return { skip: false, segments };
}

/**
 * Parses an uncompressed POSIX/USTAR tar buffer (including PAX global/extended
 * headers and GNU long-name entries) into `{ commitSha, entries, readJsonFile }`.
 * Strips the single top-level root directory (e.g. `plugins-main/`).
 */
export function parseTarArchive(
  tarBuf,
  { maxExtractedBytes = DEFAULT_MAX_EXTRACTED_BYTES, maxFiles = DEFAULT_MAX_FILES } = {},
) {
  if (!Buffer.isBuffer(tarBuf)) {
    throw new Error("Expected tar buffer");
  }
  let offset = 0;
  let totalBytes = 0;
  let totalHeaders = 0;
  let commitSha = null;
  let rootSegment = null;
  let paxOverrides = null;
  let gnuLongName = null;
  const entries = [];
  const entriesByPath = new Map();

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

    totalHeaders++;
    if (totalHeaders > maxFiles * 4) {
      throw new Error("Plugins archive contains too many entries.");
    }

    const name = readTarString(header, 0, 100);
    const mode = readTarNumber(header, 100, 8);
    let size = readTarNumber(header, 124, 12);
    const rawType = header[156];
    const typeflag = rawType === 0 ? "0" : String.fromCharCode(rawType);
    const prefix = readTarString(header, 345, 155);

    if (paxOverrides && Object.hasOwn(paxOverrides, "size")) {
      const paxSize = Number(paxOverrides.size);
      if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
        throw new Error("Invalid PAX size in plugins archive.");
      }
      size = paxSize;
    }

    const dataStart = offset + 512;
    const paddedSize = Math.ceil(size / 512) * 512;
    if (dataStart + size > tarBuf.length) {
      throw new Error("Truncated plugins archive.");
    }
    const content = tarBuf.subarray(dataStart, dataStart + size);
    offset = dataStart + paddedSize;

    if (typeflag === "g") {
      const globalPax = parsePaxRecords(content);
      if (typeof globalPax.comment === "string") {
        const candidateSha = globalPax.comment.trim().toLowerCase();
        if (/^[0-9a-f]{40}$/.test(candidateSha)) {
          commitSha = candidateSha;
        }
      }
      continue;
    }
    if (typeflag === "x") {
      paxOverrides = parsePaxRecords(content);
      continue;
    }
    if (typeflag === "L") {
      gnuLongName = readTarString(content, 0, content.length);
      continue;
    }

    const entryPath = gnuLongName ?? paxOverrides?.path ?? (prefix ? `${prefix}/${name}` : name);
    paxOverrides = null;
    gnuLongName = null;

    if (typeflag !== "0" && typeflag !== "5") {
      throw new Error(`Unsupported entry type "${typeflag}" in plugins archive.`);
    }

    const parsedPath = sanitizeArchivePath(entryPath, typeflag);
    if (parsedPath.skip) continue;

    const { segments } = parsedPath;
    if (rootSegment === null) {
      rootSegment = segments[0];
    } else if (segments[0] !== rootSegment) {
      throw new Error(`Unexpected top-level path "${segments[0]}" in plugins archive.`);
    }

    if (typeflag === "5") {
      continue;
    }

    if (segments.length < 2) {
      throw new Error(`Unexpected root-level file "${segments[0]}" in plugins archive.`);
    }

    const relPath = segments.slice(1).join("/");
    if (entries.length >= maxFiles) {
      throw new Error("Plugins archive contains too many files.");
    }
    totalBytes += size;
    if (totalBytes > maxExtractedBytes) {
      throw new Error("Plugins archive exceeds maximum unpacked size.");
    }

    const record = { path: relPath, mode, content };
    entries.push(record);
    entriesByPath.set(relPath, record);
  }

  return {
    commitSha,
    entries,
    readJsonFile(relPath) {
      const record = entriesByPath.get(relPath);
      if (!record) {
        throw new Error(`Missing "${relPath}" in plugins archive.`);
      }
      try {
        return JSON.parse(record.content.toString("utf8"));
      } catch (error) {
        throw new Error(`Invalid JSON in "${relPath}": ${error?.message ?? "parse failed"}`);
      }
    },
  };
}

async function readResponseWithLimit(response, maxBytes) {
  const headerLength = response.headers?.get?.("content-length");
  if (headerLength !== null && headerLength !== undefined && /^\d+$/.test(String(headerLength).trim())) {
    if (Number(headerLength) > maxBytes) {
      throw new Error("Plugins archive exceeds maximum download size.");
    }
  }

  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("Plugins archive exceeds maximum download size.");
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks, total);
  }

  if (response.body && typeof response.body[Symbol.asyncIterator] === "function") {
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      const buf = Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        throw new Error("Plugins archive exceeds maximum download size.");
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total);
  }

  if (typeof response.arrayBuffer === "function") {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error("Plugins archive exceeds maximum download size.");
    }
    return buf;
  }

  throw new Error("Plugins archive response did not provide a readable body.");
}

export async function fetchPluginsArchive({
  archiveUrl = PLUGINS_ARCHIVE_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  maxCompressedBytes = DEFAULT_MAX_COMPRESSED_BYTES,
  maxExtractedBytes = DEFAULT_MAX_EXTRACTED_BYTES,
  maxFiles = DEFAULT_MAX_FILES,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Fetch implementation is unavailable.");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  let compressed;
  try {
    const response = await fetchImpl(archiveUrl, {
      method: "GET",
      headers: {
        "User-Agent": "unpaged-cli",
        Accept: "application/gzip, application/octet-stream, */*",
      },
      signal: controller.signal,
    });
    if (!response || !response.ok) {
      throw new Error(
        `Failed to download Unpaged plugins archive (HTTP ${response?.status ?? "unknown"})`,
      );
    }
    compressed = await readResponseWithLimit(response, maxCompressedBytes);
  } finally {
    clearTimeout(timer);
  }

  let tarBuf;
  try {
    tarBuf = gunzipSync(compressed, { maxOutputLength: maxExtractedBytes + 1024 * 1024 });
  } catch (error) {
    if (error?.code === "ERR_BUFFER_TOO_LARGE") {
      throw new Error("Plugins archive exceeds maximum unpacked size.");
    }
    throw new Error(`Could not decompress plugins archive: ${error?.message ?? "invalid gzip"}`);
  }

  return parseTarArchive(tarBuf, { maxExtractedBytes, maxFiles });
}

export function createArchiveCache(loader) {
  let promise = null;
  return () => {
    if (!promise) {
      promise = Promise.resolve()
        .then(() => loader())
        .catch((error) => {
          promise = null;
          throw error;
        });
    }
    return promise;
  };
}

/**
 * Stages a directory via `populateFn(stageDir)` next to `targetDir`, then
 * atomically swaps it into place using a backup directory so partial writes
 * never corrupt an existing install and rollback works across Windows/POSIX.
 */
export async function replaceDirectorySafely(
  targetDir,
  populateFn,
  { renameImpl = retryableRename } = {},
) {
  const resolvedTarget = resolve(targetDir);
  const parentDir = dirname(resolvedTarget);
  await mkdir(parentDir, { recursive: true, mode: 0o700 });

  const stageDir = await mkdtemp(join(parentDir, ".unpaged-stage-"));
  let backupDir = null;
  try {
    await populateFn(stageDir);

    let exists = true;
    try {
      await lstat(resolvedTarget);
    } catch (error) {
      if (error?.code === "ENOENT") {
        exists = false;
      } else {
        throw error;
      }
    }

    if (!exists) {
      await renameImpl(stageDir, resolvedTarget);
      return;
    }

    backupDir = join(
      parentDir,
      `.unpaged-backup-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`,
    );
    await renameImpl(resolvedTarget, backupDir);
    try {
      await renameImpl(stageDir, resolvedTarget);
    } catch (swapError) {
      await renameImpl(backupDir, resolvedTarget).catch(() => {});
      throw swapError;
    }
    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function extractSubtreeToDir(
  archive,
  subtreePrefix,
  destDir,
  { platform = process.platform } = {},
) {
  const cleanPrefix = String(subtreePrefix ?? "").replace(/^\/+|\/+$/g, "");
  const prefixWithSlash = cleanPrefix ? `${cleanPrefix}/` : "";
  const resolvedDest = resolve(destDir);
  let count = 0;

  for (const entry of archive.entries) {
    let rel = entry.path;
    if (prefixWithSlash) {
      if (!entry.path.startsWith(prefixWithSlash)) continue;
      rel = entry.path.slice(prefixWithSlash.length);
    }
    if (!rel) continue;

    const absTarget = resolve(resolvedDest, rel);
    if (!absTarget.startsWith(`${resolvedDest}${sep}`)) {
      throw new Error(`Refused path outside destination: ${rel}`);
    }

    await mkdir(dirname(absTarget), { recursive: true, mode: 0o700 });
    const fileMode = (entry.mode & 0o100) !== 0 ? 0o700 : 0o600;
    await writeFile(absTarget, entry.content, { mode: fileMode });
    if (platform !== "win32") {
      await chmod(absTarget, fileMode).catch(() => {});
    }
    count++;
  }

  if (count === 0) {
    throw new Error(`No files found in archive for "${cleanPrefix || "<root>"}"`);
  }
  return count;
}

async function resolveWriteTarget(filePath) {
  let current = resolve(filePath);
  const visited = new Set();
  for (let hop = 0; hop < 16; hop++) {
    let st;
    try {
      st = await lstat(current);
    } catch (error) {
      if (error?.code === "ENOENT") return current;
      throw error;
    }
    if (!st.isSymbolicLink()) return current;

    try {
      return await realpath(current);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }

    if (visited.has(current)) {
      throw new Error(`Circular symlink encountered for "${filePath}"`);
    }
    visited.add(current);
    const linkTarget = await readlink(current);
    current = resolve(dirname(current), linkTarget);
  }
  throw new Error(`Too many symlink hops for "${filePath}"`);
}

export async function writeFileAtomic(
  filePath,
  content,
  { platform = process.platform, defaultMode = 0o600 } = {},
) {
  const resolvedPath = await resolveWriteTarget(filePath);
  const dir = dirname(resolvedPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });

  let mode = defaultMode;
  try {
    const existingStat = await stat(resolvedPath);
    mode = existingStat.mode & 0o777;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const tmpPath = join(dir, `.unpaged-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    await writeFile(tmpPath, content, { mode });
    if (platform !== "win32") {
      await chmod(tmpPath, mode).catch(() => {});
    }
    await retryableRename(tmpPath, resolvedPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function readStrictJsonObject(filePath, label) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Cannot update ${label} (${filePath}): invalid JSON (${error?.message ?? "parse error"})`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Cannot update ${label} (${filePath}): expected a JSON object`);
  }
  return parsed;
}

/**
 * Strips single-line (`//`), block (`/* ... *\/`), and trailing commas from
 * JSONC while leaving string literals untouched. Fails closed on unterminated
 * block comments so corrupt files are never overwritten.
 */
export function parseJsonc(rawText) {
  const text = String(rawText ?? "").replace(/^\uFEFF/, "");
  let stripped = "";
  let i = 0;
  let inString = false;

  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      stripped += ch;
      if (ch === "\\") {
        if (i + 1 < text.length) {
          stripped += text[i + 1];
          i += 2;
          continue;
        }
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      stripped += ch;
      i++;
      continue;
    }

    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
      continue;
    }

    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) {
        throw new Error("unterminated block comment");
      }
      stripped += " ";
      i = end + 2;
      continue;
    }

    stripped += ch;
    i++;
  }

  // Remove trailing commas before `}` or `]` outside strings.
  let cleaned = "";
  inString = false;
  for (let j = 0; j < stripped.length; j++) {
    const ch = stripped[j];
    if (inString) {
      cleaned += ch;
      if (ch === "\\" && j + 1 < stripped.length) {
        cleaned += stripped[j + 1];
        j++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < stripped.length && /\s/.test(stripped[k])) k++;
      if (stripped[k] === "}" || stripped[k] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }

  return JSON.parse(cleaned);
}

function extractLeadingJsoncComments(rawText) {
  const text = String(rawText ?? "").replace(/^\uFEFF/, "");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const headerLines = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("//")) {
      headerLines.push(line);
      continue;
    }
    break;
  }
  while (headerLines.length > 0 && headerLines.at(-1).trim() === "") {
    headerLines.pop();
  }
  return headerLines.length > 0 ? `${headerLines.join(eol)}${eol}` : "";
}

function hasBodyJsoncOnlySyntax(rawText, leadingComments) {
  const withoutBom = String(rawText ?? "").replace(/^\uFEFF/, "");
  const body = leadingComments && withoutBom.startsWith(leadingComments)
    ? withoutBom.slice(leadingComments.length)
    : withoutBom;
  try {
    JSON.parse(body);
    return false;
  } catch {
    return true;
  }
}

async function readJsoncObject(filePath, label) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let parsed;
  try {
    parsed = parseJsonc(raw);
  } catch (error) {
    throw new Error(`Cannot update ${label} (${filePath}): invalid JSON (${error?.message ?? "parse error"})`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Cannot update ${label} (${filePath}): expected a JSON object`);
  }
  const leadingComments = extractLeadingJsoncComments(raw);
  return {
    data: parsed,
    leadingComments,
    hasBodyCommentsOrTrailingCommas: hasBodyJsoncOnlySyntax(raw, leadingComments),
  };
}

function computeSubtreeSha256(archive, subtreePrefix) {
  const cleanPrefix = String(subtreePrefix ?? "").replace(/^\/+|\/+$/g, "");
  const prefixWithSlash = cleanPrefix ? `${cleanPrefix}/` : "";
  const matched = [];
  for (const entry of archive.entries) {
    let rel = entry.path;
    if (prefixWithSlash) {
      if (!entry.path.startsWith(prefixWithSlash)) continue;
      rel = entry.path.slice(prefixWithSlash.length);
    }
    if (!rel) continue;
    matched.push({ rel, content: entry.content });
  }
  matched.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash("sha256");
  for (const item of matched) {
    hash.update(item.rel, "utf8");
    hash.update("\0");
    hash.update(item.content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

// ---------------------------------------------------------------------------
// Antigravity
// ---------------------------------------------------------------------------

export async function inspectAntigravityDisk({ homeDir = homedir() } = {}) {
  const pluginsDir = join(homeDir, ".gemini", "config", "plugins");
  let entries;
  try {
    entries = await readdir(pluginsDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { installed: false, version: null, dirName: null };
    }
    throw error;
  }

  const dirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => (a === "unpaged" ? -1 : b === "unpaged" ? 1 : a.localeCompare(b)));

  for (const dirName of dirs) {
    const manifestPath = join(pluginsDir, dirName, "plugin.json");
    try {
      const raw = await readFile(manifestPath, "utf8");
      const manifest = JSON.parse(raw);
      if (isPlainObject(manifest) && manifest.name === "unpaged") {
        const version =
          typeof manifest.version === "string" && manifest.version.trim()
            ? manifest.version.trim()
            : null;
        return { installed: true, version, dirName };
      }
    } catch {
      // Ignore directories without valid strict-JSON plugin.json (including third-party JSONC).
    }
  }
  return { installed: false, version: null, dirName: null };
}

export async function installAntigravityDirect({
  homeDir = homedir(),
  getArchive,
  platform = process.platform,
} = {}) {
  const existing = await inspectAntigravityDisk({ homeDir });
  if (existing.installed && existing.dirName && existing.dirName !== "unpaged") {
    throw new Error(
      `Unpaged is already installed in Antigravity under "${existing.dirName}". Update or remove it in Antigravity Customizations to avoid duplicate plugins.`,
    );
  }

  const archive = await getArchive();
  const manifest = archive.readJsonFile("plugins/unpaged-antigravity/plugin.json");
  if (!isPlainObject(manifest) || manifest.name !== "unpaged") {
    throw new Error("Invalid Antigravity plugin manifest in plugins archive.");
  }

  const targetDir = join(homeDir, ".gemini", "config", "plugins", "unpaged");
  await replaceDirectorySafely(targetDir, async (stageDir) => {
    await extractSubtreeToDir(archive, "plugins/unpaged-antigravity", stageDir, { platform });
  });

  let postInstallNote = null;
  try {
    const configRaw = await readFile(join(homeDir, ".gemini", "config", "config.json"), "utf8");
    const config = parseJsonc(configRaw);
    if (config?.plugins?.unpaged?.enabled === false) {
      postInstallNote =
        "Antigravity: Unpaged is currently disabled in Customizations; enable it there to activate.";
    }
  } catch {
    // config.json may not exist yet or may contain non-strict formatting; never touch or fail on it.
  }

  return {
    version: typeof manifest.version === "string" ? manifest.version.trim() : null,
    postInstallNote,
  };
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

export async function inspectClaudeDisk({ homeDir = homedir(), env = process.env } = {}) {
  const claudeDir = getClaudeConfigDir(homeDir, env);
  const installedPath = join(claudeDir, "plugins", "installed_plugins.json");
  let data;
  try {
    data = JSON.parse(await readFile(installedPath, "utf8"));
  } catch {
    return { installed: false, version: null };
  }
  if (!isPlainObject(data) || data.version !== 2 || !isPlainObject(data.plugins)) {
    return { installed: false, version: null };
  }
  const entries = data.plugins["unpaged@unpaged"];
  if (!Array.isArray(entries) || entries.length === 0) {
    return { installed: false, version: null };
  }
  const entry =
    entries.find((e) => isPlainObject(e) && e.scope === "user") ??
    entries.find((e) => isPlainObject(e));
  if (!entry || typeof entry.installPath !== "string" || !entry.installPath.trim()) {
    return { installed: false, version: null };
  }
  try {
    const st = await stat(entry.installPath);
    if (!st.isDirectory()) return { installed: false, version: null };
  } catch {
    return { installed: false, version: null };
  }
  const version =
    typeof entry.version === "string" && entry.version.trim() ? entry.version.trim() : null;
  return { installed: true, version };
}

export async function installClaudeDirect({
  homeDir = homedir(),
  env = process.env,
  getArchive,
  now = () => Date.now(),
  platform = process.platform,
} = {}) {
  const claudeDir = getClaudeConfigDir(homeDir, env);
  const pluginsDir = join(claudeDir, "plugins");
  const settingsPath = join(claudeDir, "settings.json");
  const installedPluginsPath = join(pluginsDir, "installed_plugins.json");
  const knownMarketplacesPath = join(pluginsDir, "known_marketplaces.json");

  // Validate existing configuration files before mutating anything on disk.
  const existingSettings = await readStrictJsonObject(settingsPath, "Claude settings.json");
  if (existingSettings) {
    if (
      existingSettings.enabledPlugins !== undefined &&
      !isPlainObject(existingSettings.enabledPlugins)
    ) {
      throw new Error(`Cannot update Claude settings.json (${settingsPath}): enabledPlugins is not an object`);
    }
    if (
      existingSettings.extraKnownMarketplaces !== undefined &&
      !isPlainObject(existingSettings.extraKnownMarketplaces)
    ) {
      throw new Error(
        `Cannot update Claude settings.json (${settingsPath}): extraKnownMarketplaces is not an object`,
      );
    }
  }

  const existingInstalled = await readStrictJsonObject(
    installedPluginsPath,
    "Claude installed_plugins.json",
  );
  if (existingInstalled) {
    if (existingInstalled.version !== 2) {
      throw new Error(
        `Cannot update Claude installed_plugins.json (${installedPluginsPath}): unsupported version ${String(existingInstalled.version)}`,
      );
    }
    if (existingInstalled.plugins !== undefined && !isPlainObject(existingInstalled.plugins)) {
      throw new Error(
        `Cannot update Claude installed_plugins.json (${installedPluginsPath}): plugins is not an object`,
      );
    }
  }

  const existingMarketplaces = await readStrictJsonObject(
    knownMarketplacesPath,
    "Claude known_marketplaces.json",
  );

  const archive = await getArchive();
  const manifest = archive.readJsonFile("plugins/unpaged/.claude-plugin/plugin.json");
  const version = normalizePluginVersion(manifest?.version);
  if (!isPlainObject(manifest) || manifest.name !== "unpaged" || !version) {
    throw new Error("Invalid Claude plugin manifest or version in plugins archive.");
  }

  const marketplaceDir = join(pluginsDir, "marketplaces", "unpaged");
  const cacheDir = join(pluginsDir, "cache", "unpaged", "unpaged", version);

  await replaceDirectorySafely(marketplaceDir, async (stageDir) => {
    await extractSubtreeToDir(archive, "", stageDir, { platform });
  });
  await replaceDirectorySafely(cacheDir, async (stageDir) => {
    await extractSubtreeToDir(archive, "plugins/unpaged", stageDir, { platform });
  });

  const nowIso = new Date(now()).toISOString();

  const nextMarketplaces = {
    ...(existingMarketplaces ?? {}),
    unpaged: {
      source: {
        source: "github",
        repo: UNPAGED_MARKETPLACE_REPO,
      },
      installLocation: marketplaceDir,
      lastUpdated: nowIso,
    },
  };

  const prevPluginEntries = existingInstalled?.plugins?.["unpaged@unpaged"];
  if (prevPluginEntries !== undefined && !Array.isArray(prevPluginEntries)) {
    throw new Error(
      `Cannot update Claude installed_plugins.json (${installedPluginsPath}): unpaged@unpaged entry is not an array`,
    );
  }
  const prevEntriesList = prevPluginEntries ?? [];
  const prevUserEntry = prevEntriesList.find((e) => isPlainObject(e) && e.scope === "user");
  const nonUserEntries = prevEntriesList.filter((e) => isPlainObject(e) && e.scope !== "user");
  const scopedOnly = !prevUserEntry && nonUserEntries.length > 0;
  const installedAt =
    typeof prevUserEntry?.installedAt === "string" && prevUserEntry.installedAt.trim()
      ? prevUserEntry.installedAt
      : nowIso;

  const userEntry = {
    scope: "user",
    installPath: cacheDir,
    version,
    installedAt,
    lastUpdated: nowIso,
    ...(archive.commitSha ? { gitCommitSha: archive.commitSha } : {}),
  };

  const updatedEntries = scopedOnly
    ? nonUserEntries.map((entry) => {
        const nextEntry = {
          ...entry,
          installPath: cacheDir,
          version,
          lastUpdated: nowIso,
        };
        if (archive.commitSha) {
          nextEntry.gitCommitSha = archive.commitSha;
        } else {
          delete nextEntry.gitCommitSha;
        }
        return nextEntry;
      })
    : [userEntry, ...nonUserEntries];

  const nextInstalled = {
    version: 2,
    ...(existingInstalled ?? {}),
    plugins: {
      ...(existingInstalled?.plugins ?? {}),
      "unpaged@unpaged": updatedEntries,
    },
  };

  await writeFileAtomic(knownMarketplacesPath, `${JSON.stringify(nextMarketplaces, null, 2)}\n`, {
    platform,
    defaultMode: 0o600,
  });
  await writeFileAtomic(installedPluginsPath, `${JSON.stringify(nextInstalled, null, 2)}\n`, {
    platform,
    defaultMode: 0o600,
  });

  if (scopedOnly) {
    return { version, postInstallNote: null };
  }

  const wasDisabled = existingSettings?.enabledPlugins?.["unpaged@unpaged"] === false;
  const nextSettings = {
    ...(existingSettings ?? {}),
    enabledPlugins: {
      ...(existingSettings?.enabledPlugins ?? {}),
      "unpaged@unpaged": !wasDisabled,
    },
    extraKnownMarketplaces: {
      ...(existingSettings?.extraKnownMarketplaces ?? {}),
      unpaged: {
        source: {
          source: "github",
          repo: UNPAGED_MARKETPLACE_REPO,
        },
      },
    },
  };

  await writeFileAtomic(settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`, {
    platform,
    defaultMode: 0o600,
  });

  return {
    version,
    postInstallNote: wasDisabled
      ? 'Claude Code: Unpaged is currently disabled; enable it with "/plugin" to activate.'
      : null,
  };
}

// ---------------------------------------------------------------------------
// Codex TOML helpers & direct install
// ---------------------------------------------------------------------------

function parseTomlKeySegments(rawExpr) {
  const s = rawExpr.trim();
  const segments = [];
  let i = 0;

  while (i < s.length) {
    while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
    if (i >= s.length) break;

    if (s[i] === '"') {
      i++;
      let key = "";
      let closed = false;
      while (i < s.length) {
        const ch = s[i];
        if (ch === "\\") {
          i++;
          if (i >= s.length) return null;
          const esc = s[i];
          if (esc === "n") key += "\n";
          else if (esc === "t") key += "\t";
          else if (esc === "r") key += "\r";
          else if (esc === '"') key += '"';
          else if (esc === "\\") key += "\\";
          else if (esc === "b") key += "\b";
          else if (esc === "f") key += "\f";
          else if (esc === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 1, i + 5))) {
            key += String.fromCodePoint(Number.parseInt(s.slice(i + 1, i + 5), 16));
            i += 4;
          } else if (esc === "U" && /^[0-9a-fA-F]{8}$/.test(s.slice(i + 1, i + 9))) {
            key += String.fromCodePoint(Number.parseInt(s.slice(i + 1, i + 9), 16));
            i += 8;
          } else {
            return null;
          }
          i++;
        } else if (ch === '"') {
          closed = true;
          i++;
          break;
        } else {
          key += ch;
          i++;
        }
      }
      if (!closed) return null;
      segments.push(key);
    } else if (s[i] === "'") {
      i++;
      const start = i;
      while (i < s.length && s[i] !== "'") i++;
      if (i >= s.length) return null;
      segments.push(s.slice(start, i));
      i++;
    } else {
      const start = i;
      while (i < s.length && /[A-Za-z0-9_-]/.test(s[i])) i++;
      if (i === start) return null;
      segments.push(s.slice(start, i));
    }

    while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
    if (i < s.length) {
      if (s[i] !== ".") return null;
      i++;
      while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
      if (i >= s.length) return null;
    }
  }

  return segments.length > 0 ? segments : null;
}

function splitTopLevelTomlLine(line) {
  let i = 0;
  let quote = null;
  let depth = 0;
  while (i < line.length) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else {
      if (ch === '"') quote = '"';
      else if (ch === "'") quote = "'";
      else if (ch === "#") {
        return { code: line.slice(0, i), comment: line.slice(i) };
      } else if (ch === "[" || ch === "{") {
        depth++;
      } else if (ch === "]" || ch === "}") {
        if (depth > 0) depth--;
      }
    }
    i++;
  }
  return { code: line, comment: "" };
}

function findUnquotedEquals(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else {
      if (ch === '"') quote = '"';
      else if (ch === "'") quote = "'";
      else if (ch === "#") return -1;
      else if (ch === "=") return i;
    }
  }
  return -1;
}

function findClosingTableBracket(line) {
  const isArrayTable = line.startsWith("[[");
  let i = isArrayTable ? 2 : 1;
  let quote = null;
  while (i < line.length) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else {
      if (ch === '"') quote = '"';
      else if (ch === "'") quote = "'";
      else if (ch === "#") return null;
      else if (ch === "]") {
        if (isArrayTable) {
          if (line[i + 1] !== "]") return null;
          const rest = line.slice(i + 2).trim();
          if (rest && !rest.startsWith("#")) return null;
          return {
            isArrayTable: true,
            headerBody: line.slice(2, i),
          };
        }
        const rest = line.slice(i + 1).trim();
        if (rest && !rest.startsWith("#")) return null;
        return {
          isArrayTable: false,
          headerBody: line.slice(1, i),
        };
      }
    }
    i++;
  }
  return null;
}

function advanceMultilineState(line, state) {
  let i = 0;
  let { stringMode, bracketDepth } = state;

  while (i < line.length) {
    if (stringMode === '"""') {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        // Consume up to two additional quotes allowed at the end of a """ string.
        i += 3;
        while (i < line.length && line[i] === '"') i++;
        stringMode = null;
        continue;
      }
      i++;
      continue;
    }
    if (stringMode === "'''") {
      if (line.startsWith("'''", i)) {
        i += 3;
        while (i < line.length && line[i] === "'") i++;
        stringMode = null;
        continue;
      }
      i++;
      continue;
    }

    const ch = line[i];
    if (ch === "#") {
      break;
    }
    if (line.startsWith('"""', i)) {
      stringMode = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      stringMode = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < line.length) {
        if (line[i] === "\\") {
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < line.length) {
        if (line[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "[" || ch === "{") {
      bracketDepth++;
    } else if ((ch === "]" || ch === "}") && bracketDepth > 0) {
      bracketDepth--;
    }
    i++;
  }

  return { stringMode, bracketDepth };
}

function samePath(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function scanCodexToml(tomlText) {
  const eol = tomlText.includes("\r\n") ? "\r\n" : "\n";
  const lines = tomlText.length === 0 ? [] : tomlText.split(/\r?\n/);

  const sections = [];
  let currentSection = {
    path: [],
    isArrayTable: false,
    headerLine: -1,
    endLine: lines.length,
    assignments: [],
  };
  sections.push(currentSection);

  let state = { stringMode: null, bracketDepth: 0 };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const atTopLevel = state.stringMode === null && state.bracketDepth === 0;

    if (atTopLevel) {
      const trimmed = line.replace(/^[ \t]+/, "");
      if (trimmed.length > 0 && !trimmed.startsWith("#")) {
        if (trimmed.startsWith("[")) {
          const header = findClosingTableBracket(trimmed);
          if (!header) {
            throw new Error(`Invalid TOML table header on line ${idx + 1}`);
          }
          const path = parseTomlKeySegments(header.headerBody);
          if (!path) {
            throw new Error(`Invalid TOML table key on line ${idx + 1}`);
          }
          currentSection.endLine = idx;
          currentSection = {
            path,
            isArrayTable: header.isArrayTable,
            headerLine: idx,
            endLine: lines.length,
            assignments: [],
          };
          sections.push(currentSection);
          continue;
        }

        const eqIdx = findUnquotedEquals(line);
        if (eqIdx > 0) {
          const keyExpr = line.slice(0, eqIdx);
          const keyPath = parseTomlKeySegments(keyExpr);
          if (keyPath) {
            const { code } = splitTopLevelTomlLine(line.slice(eqIdx + 1));
            currentSection.assignments.push({
              line: idx,
              keyPath,
              rawValue: code.trim(),
            });
          }
        }
      }
    }

    state = advanceMultilineState(line, state);
  }

  if (state.stringMode !== null || state.bracketDepth !== 0) {
    throw new Error("Unterminated multiline string or container in Codex config.toml");
  }

  return { eol, lines, sections };
}

function findCodexConflicts(sections) {
  for (const section of sections) {
    if (section.path.length === 0) {
      for (const a of section.assignments) {
        if (
          a.keyPath[0] === "marketplaces" &&
          (a.keyPath.length === 1 || a.keyPath[1] === "unpaged")
        ) {
          return `conflicting root key "${a.keyPath.join(".")}" on line ${a.line + 1}`;
        }
        if (
          a.keyPath[0] === "plugins" &&
          (a.keyPath.length === 1 || a.keyPath[1] === "unpaged-codex@unpaged")
        ) {
          return `conflicting root key "${a.keyPath.join(".")}" on line ${a.line + 1}`;
        }
      }
    } else if (samePath(section.path, ["marketplaces"])) {
      for (const a of section.assignments) {
        if (a.keyPath[0] === "unpaged") {
          return `conflicting "${a.keyPath.join(".")}" entry under [marketplaces] on line ${a.line + 1}`;
        }
      }
    } else if (samePath(section.path, ["plugins"])) {
      for (const a of section.assignments) {
        if (a.keyPath[0] === "unpaged-codex@unpaged") {
          return `conflicting "${a.keyPath.join(".")}" entry under [plugins] on line ${a.line + 1}`;
        }
      }
    }
  }
  return null;
}

export function parseCodexConfigState(tomlText) {
  try {
    const { sections } = scanCodexToml(String(tomlText ?? ""));
    const conflictReason = findCodexConflicts(sections);
    const marketplaceSection = sections.find(
      (s) => !s.isArrayTable && samePath(s.path, ["marketplaces", "unpaged"]),
    );
    const pluginSection = sections.find(
      (s) => !s.isArrayTable && samePath(s.path, ["plugins", "unpaged-codex@unpaged"]),
    );

    let pluginEnabled = null;
    if (pluginSection) {
      const enabledAssign = pluginSection.assignments.find((a) => samePath(a.keyPath, ["enabled"]));
      if (enabledAssign) {
        if (enabledAssign.rawValue === "true") pluginEnabled = true;
        else if (enabledAssign.rawValue === "false") pluginEnabled = false;
      }
    }

    return {
      valid: true,
      hasMarketplace: Boolean(marketplaceSection),
      hasPlugin: Boolean(pluginSection),
      pluginEnabled,
      hasConflict: Boolean(conflictReason),
      conflictReason,
    };
  } catch (error) {
    return {
      valid: false,
      hasMarketplace: false,
      hasPlugin: false,
      pluginEnabled: null,
      hasConflict: false,
      conflictReason: error?.message ?? "invalid TOML",
    };
  }
}

function replaceAssignmentValue(line, keyName, valueToml) {
  const eqIdx = findUnquotedEquals(line);
  if (eqIdx < 0) return `${keyName} = ${valueToml}`;
  const { comment } = splitTopLevelTomlLine(line.slice(eqIdx + 1));
  const suffix = comment ? ` ${comment}` : "";
  return `${line.slice(0, eqIdx + 1)} ${valueToml}${suffix}`;
}

function sectionInsertIndex(lines, section) {
  let insertAt = section.endLine;
  while (insertAt > section.headerLine + 1 && lines[insertAt - 1].trim() === "") {
    insertAt--;
  }
  return insertAt;
}

export function upsertCodexConfigToml(tomlText = "") {
  const raw = String(tomlText ?? "");
  const { eol, lines, sections } = scanCodexToml(raw);
  const conflictReason = findCodexConflicts(sections);
  if (conflictReason) {
    throw new Error(`Cannot update Codex config.toml: ${conflictReason}`);
  }

  const marketplaceMatches = sections.filter(
    (s) => !s.isArrayTable && samePath(s.path, ["marketplaces", "unpaged"]),
  );
  if (marketplaceMatches.length > 1) {
    throw new Error("Cannot update Codex config.toml: duplicate [marketplaces.unpaged] sections");
  }
  const pluginMatches = sections.filter(
    (s) => !s.isArrayTable && samePath(s.path, ["plugins", "unpaged-codex@unpaged"]),
  );
  if (pluginMatches.length > 1) {
    throw new Error(
      'Cannot update Codex config.toml: duplicate [plugins."unpaged-codex@unpaged"] sections',
    );
  }

  const ops = [];
  const marketplaceSec = marketplaceMatches[0] ?? null;
  if (marketplaceSec) {
    const sourceTypeAssign = marketplaceSec.assignments.find((a) =>
      samePath(a.keyPath, ["source_type"]),
    );
    const sourceAssign = marketplaceSec.assignments.find((a) => samePath(a.keyPath, ["source"]));
    if (sourceTypeAssign) {
      ops.push({
        type: "replace",
        line: sourceTypeAssign.line,
        text: replaceAssignmentValue(lines[sourceTypeAssign.line], "source_type", '"git"'),
      });
    }
    if (sourceAssign) {
      ops.push({
        type: "replace",
        line: sourceAssign.line,
        text: replaceAssignmentValue(lines[sourceAssign.line], "source", `"${UNPAGED_GIT_URL}"`),
      });
    }
    const missing = [];
    if (!sourceTypeAssign) missing.push('source_type = "git"');
    if (!sourceAssign) missing.push(`source = "${UNPAGED_GIT_URL}"`);
    if (missing.length > 0) {
      ops.push({
        type: "insert",
        line: sectionInsertIndex(lines, marketplaceSec),
        lines: missing,
      });
    }
  }

  const pluginSec = pluginMatches[0] ?? null;
  if (pluginSec) {
    const enabledAssign = pluginSec.assignments.find((a) => samePath(a.keyPath, ["enabled"]));
    if (enabledAssign) {
      if (enabledAssign.rawValue !== "false") {
        ops.push({
          type: "replace",
          line: enabledAssign.line,
          text: replaceAssignmentValue(lines[enabledAssign.line], "enabled", "true"),
        });
      }
    } else {
      ops.push({
        type: "insert",
        line: sectionInsertIndex(lines, pluginSec),
        lines: ["enabled = true"],
      });
    }
  }

  const nextLines = [...lines];
  // Remove a trailing empty split line when raw ends with newline so insertions stay clean.
  const hadTrailingNewline = raw.length === 0 || raw.endsWith("\n");
  if (raw.length > 0 && hadTrailingNewline && nextLines.at(-1) === "") {
    nextLines.pop();
  }

  for (const op of ops) {
    if (op.type === "replace") {
      nextLines[op.line] = op.text;
    }
  }
  const inserts = ops
    .filter((op) => op.type === "insert")
    .sort((a, b) => b.line - a.line);
  for (const ins of inserts) {
    nextLines.splice(ins.line, 0, ...ins.lines);
  }

  const appendBlock = (blockLines) => {
    if (nextLines.length > 0 && nextLines.at(-1).trim() !== "") {
      nextLines.push("");
    }
    nextLines.push(...blockLines);
  };

  if (!marketplaceSec) {
    appendBlock([
      "[marketplaces.unpaged]",
      'source_type = "git"',
      `source = "${UNPAGED_GIT_URL}"`,
    ]);
  }
  if (!pluginSec) {
    appendBlock(['[plugins."unpaged-codex@unpaged"]', "enabled = true"]);
  }

  return nextLines.length === 0 ? "" : `${nextLines.join(eol)}${eol}`;
}

export async function inspectCodexDisk({ homeDir = homedir(), env = process.env } = {}) {
  const codexHome = getCodexHomeDir(homeDir, env);
  let tomlRaw;
  try {
    tomlRaw = await readFile(join(codexHome, "config.toml"), "utf8");
  } catch {
    return { installed: false, version: null };
  }

  const state = parseCodexConfigState(tomlRaw);
  if (!state.valid || !state.hasPlugin || state.pluginEnabled === false) {
    return { installed: false, version: null };
  }

  const pluginCacheRoot = join(codexHome, "plugins", "cache", "unpaged", "unpaged-codex");
  let entries;
  try {
    entries = await readdir(pluginCacheRoot, { withFileTypes: true });
  } catch {
    return { installed: false, version: null };
  }

  const semverDirs = [];
  const otherDirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = join(pluginCacheRoot, entry.name, ".codex-plugin", "plugin.json");
    let manifest;
    try {
      manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    } catch {
      continue;
    }
    if (!isPlainObject(manifest) || manifest.name !== "unpaged-codex") continue;
    const manifestVersion =
      typeof manifest.version === "string" && manifest.version.trim()
        ? manifest.version.trim()
        : null;
    if (parseSemver(entry.name)) {
      semverDirs.push({ dir: entry.name, version: manifestVersion ?? entry.name });
    } else {
      otherDirs.push({ dir: entry.name, version: manifestVersion });
    }
  }

  if (semverDirs.length > 0) {
    semverDirs.sort((a, b) => compareSemver(b.dir, a.dir));
    return { installed: true, version: semverDirs[0].version };
  }
  if (otherDirs.length > 0) {
    return { installed: true, version: otherDirs[0].version };
  }
  return { installed: false, version: null };
}

export async function installCodexDirect({
  homeDir = homedir(),
  env = process.env,
  getArchive,
  platform = process.platform,
} = {}) {
  const codexHome = getCodexHomeDir(homeDir, env);
  const configPath = join(codexHome, "config.toml");

  let existingToml = "";
  try {
    existingToml = await readFile(configPath, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  // Validate and compute updated config.toml before extracting files.
  const prevState = parseCodexConfigState(existingToml);
  const wasDisabled = prevState.hasPlugin && prevState.pluginEnabled === false;
  const nextToml = upsertCodexConfigToml(existingToml);

  const archive = await getArchive();
  const manifest = archive.readJsonFile("plugins/unpaged-codex/.codex-plugin/plugin.json");
  const version = normalizePluginVersion(manifest?.version);
  if (!isPlainObject(manifest) || manifest.name !== "unpaged-codex" || !version) {
    throw new Error("Invalid Codex plugin manifest or version in plugins archive.");
  }

  const cacheRoot = join(codexHome, "plugins", "cache", "unpaged", "unpaged-codex");
  const cacheDir = join(cacheRoot, version);
  const marketplaceDir = join(codexHome, ".tmp", "marketplaces", "unpaged");

  await replaceDirectorySafely(cacheDir, async (stageDir) => {
    await extractSubtreeToDir(archive, "plugins/unpaged-codex", stageDir, { platform });
  });

  // Prune older sibling version caches so Codex always sees one active version.
  try {
    const cachedEntries = await readdir(cacheRoot, { withFileTypes: true });
    for (const entry of cachedEntries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === version || entry.name.startsWith(".unpaged-")) continue;
      await rm(join(cacheRoot, entry.name), { recursive: true, force: true }).catch(() => {});
    }
  } catch {
    // Best-effort cleanup; the new version is already installed.
  }

  await replaceDirectorySafely(marketplaceDir, async (stageDir) => {
    await extractSubtreeToDir(archive, "", stageDir, { platform });
    const installMeta = {
      source_type: "git",
      source: UNPAGED_GIT_URL,
      ref_name: null,
      sparse_paths: [],
      revision: archive.commitSha ?? null,
    };
    await writeFile(join(stageDir, ".codex-marketplace-install.json"), JSON.stringify(installMeta, null, 2), {
      mode: 0o600,
    });
    if (platform !== "win32") {
      await chmod(join(stageDir, ".codex-marketplace-install.json"), 0o600).catch(() => {});
    }
  });

  await writeFileAtomic(configPath, nextToml, { platform, defaultMode: 0o600 });

  return {
    version,
    postInstallNote: wasDisabled
      ? "Codex: Unpaged for Codex is currently disabled; enable it in Settings -> Plugins (or config.toml), then trust the Unpaged SessionStart hook under Settings -> Hooks."
      : 'Codex: open Settings -> Hooks -> From Plugins -> Unpaged for Codex and click Trust (or run "codex" and open "/hooks").',
  };
}

// ---------------------------------------------------------------------------
// GitHub Copilot
// ---------------------------------------------------------------------------

function isUnpagedCopilotEntry(entry) {
  return (
    isPlainObject(entry) &&
    entry.name === "unpaged" &&
    (entry.marketplace === "unpaged" || entry.marketplace === UNPAGED_MARKETPLACE_REPO)
  );
}

function upsertCopilotPluginList(existingList, nextEntry) {
  const list = Array.isArray(existingList) ? existingList : [];
  let replaced = false;
  const out = [];
  for (const item of list) {
    if (isUnpagedCopilotEntry(item)) {
      if (!replaced) {
        out.push(nextEntry);
        replaced = true;
      }
      continue;
    }
    out.push(item);
  }
  if (!replaced) {
    out.push(nextEntry);
  }
  return out;
}

export async function inspectCopilotDisk({ homeDir = homedir(), env = process.env } = {}) {
  const copilotHome = getCopilotHomeDir(homeDir, env);
  const configPath = join(copilotHome, "config.json");
  let configData = null;
  try {
    const configFile = await readJsoncObject(configPath, "Copilot config.json");
    configData = configFile?.data ?? null;
  } catch {
    return { installed: false, version: null };
  }

  const primaryList = Array.isArray(configData?.installedPlugins) ? configData.installedPlugins : [];
  const legacyList = Array.isArray(configData?.installed_plugins) ? configData.installed_plugins : [];
  const entry =
    primaryList.find(isUnpagedCopilotEntry) ??
    legacyList.find(isUnpagedCopilotEntry) ??
    null;

  if (!entry) {
    return { installed: false, version: null };
  }

  const candidateDir =
    typeof entry.cache_path === "string" && entry.cache_path.trim()
      ? entry.cache_path.trim()
      : join(copilotHome, "installed-plugins", "unpaged", "unpaged");

  let manifest;
  try {
    const st = await stat(candidateDir);
    if (!st.isDirectory()) return { installed: false, version: null };
    manifest = JSON.parse(await readFile(join(candidateDir, ".claude-plugin", "plugin.json"), "utf8"));
  } catch {
    return { installed: false, version: null };
  }

  if (!isPlainObject(manifest) || manifest.name !== "unpaged") {
    return { installed: false, version: null };
  }

  const diskVersion =
    typeof manifest.version === "string" && manifest.version.trim() ? manifest.version.trim() : null;
  const configVersion =
    typeof entry.version === "string" && entry.version.trim() ? entry.version.trim() : null;
  return { installed: true, version: diskVersion ?? configVersion };
}

export async function installCopilotDirect({
  homeDir = homedir(),
  env = process.env,
  getArchive,
  now = () => Date.now(),
  platform = process.platform,
} = {}) {
  const copilotHome = getCopilotHomeDir(homeDir, env);
  const pluginDir = join(copilotHome, "installed-plugins", "unpaged", "unpaged");
  const configPath = join(copilotHome, "config.json");
  const settingsPath = join(copilotHome, "settings.json");

  // Validate existing configuration files before mutating anything on disk.
  const existingConfigFile = await readJsoncObject(configPath, "Copilot config.json");
  const existingConfig = existingConfigFile?.data ?? null;
  if (existingConfig) {
    if (existingConfig.installedPlugins !== undefined && !Array.isArray(existingConfig.installedPlugins)) {
      throw new Error(`Cannot update Copilot config.json (${configPath}): installedPlugins is not an array`);
    }
    if (existingConfig.installed_plugins !== undefined && !Array.isArray(existingConfig.installed_plugins)) {
      throw new Error(`Cannot update Copilot config.json (${configPath}): installed_plugins is not an array`);
    }
  }

  const existingSettingsFile = await readJsoncObject(settingsPath, "Copilot settings.json");
  const existingSettings = existingSettingsFile?.data ?? null;
  if (existingSettings) {
    if (existingSettings.enabledPlugins !== undefined && !isPlainObject(existingSettings.enabledPlugins)) {
      throw new Error(`Cannot update Copilot settings.json (${settingsPath}): enabledPlugins is not an object`);
    }
    if (
      existingSettings.extraKnownMarketplaces !== undefined &&
      !isPlainObject(existingSettings.extraKnownMarketplaces)
    ) {
      throw new Error(
        `Cannot update Copilot settings.json (${settingsPath}): extraKnownMarketplaces is not an object`,
      );
    }
  }

  const existingPrimary = Array.isArray(existingConfig?.installedPlugins)
    ? existingConfig.installedPlugins.find(isUnpagedCopilotEntry)
    : null;
  const existingLegacy = Array.isArray(existingConfig?.installed_plugins)
    ? existingConfig.installed_plugins.find(isUnpagedCopilotEntry)
    : null;
  const existingEntry = existingPrimary ?? existingLegacy ?? null;

  // Keep config.json and settings.json enablement flags independent so
  // re-enabling in one file is never reverted by a stale false in the other.
  const entryEnabled = existingEntry ? existingEntry.enabled !== false : true;
  const existingSettingsFlag = existingSettings?.enabledPlugins?.["unpaged@unpaged"];
  const settingsEnabled =
    typeof existingSettingsFlag === "boolean" ? existingSettingsFlag : entryEnabled;
  const wasDisabled = !entryEnabled || !settingsEnabled;

  const existingMarketplace = existingSettings?.extraKnownMarketplaces?.unpaged;
  const settingsAlreadyMatch =
    Boolean(existingSettings) &&
    isPlainObject(existingMarketplace) &&
    isPlainObject(existingMarketplace.source) &&
    existingMarketplace.source.source === "github" &&
    existingMarketplace.source.repo === UNPAGED_MARKETPLACE_REPO &&
    existingSettingsFlag === settingsEnabled;

  if (!settingsAlreadyMatch && existingSettingsFile?.hasBodyCommentsOrTrailingCommas) {
    throw new Error(
      `Cannot update Copilot settings.json (${settingsPath}): file contains inline comments or trailing commas outside the leading header; remove them or add extraKnownMarketplaces.unpaged and enabledPlugins["unpaged@unpaged"] manually`,
    );
  }

  const archive = await getArchive();
  const manifest = archive.readJsonFile("plugins/unpaged/.claude-plugin/plugin.json");
  const version = normalizePluginVersion(manifest?.version);
  if (!isPlainObject(manifest) || manifest.name !== "unpaged" || !version) {
    throw new Error("Invalid Copilot plugin manifest or version in plugins archive.");
  }

  await replaceDirectorySafely(pluginDir, async (stageDir) => {
    await extractSubtreeToDir(archive, "plugins/unpaged", stageDir, { platform });
  });

  const nowIso = new Date(now()).toISOString();
  const sourceSha = computeSubtreeSha256(archive, "plugins/unpaged");

  const installedAt =
    typeof existingEntry?.installed_at === "string" && existingEntry.installed_at.trim()
      ? existingEntry.installed_at
      : nowIso;

  const nextEntry = {
    ...(existingEntry ?? {}),
    name: "unpaged",
    marketplace: "unpaged",
    version,
    installed_at: installedAt,
    cache_path: pluginDir,
    source_sha: sourceSha,
    enabled: entryEnabled,
  };

  const nextConfig = {
    ...(existingConfig ?? {}),
    installedPlugins: upsertCopilotPluginList(existingConfig?.installedPlugins, nextEntry),
    ...(Array.isArray(existingConfig?.installed_plugins)
      ? { installed_plugins: upsertCopilotPluginList(existingConfig.installed_plugins, nextEntry) }
      : {}),
  };

  const configPrefix = existingConfigFile?.leadingComments ?? "";

  await writeFileAtomic(configPath, `${configPrefix}${JSON.stringify(nextConfig, null, 2)}\n`, {
    platform,
    defaultMode: 0o600,
  });

  if (!settingsAlreadyMatch) {
    const nextSettings = {
      ...(existingSettings ?? {}),
      extraKnownMarketplaces: {
        ...(existingSettings?.extraKnownMarketplaces ?? {}),
        unpaged: {
          source: {
            source: "github",
            repo: UNPAGED_MARKETPLACE_REPO,
          },
        },
      },
      enabledPlugins: {
        ...(existingSettings?.enabledPlugins ?? {}),
        "unpaged@unpaged": settingsEnabled,
      },
    };
    const settingsPrefix = existingSettingsFile?.leadingComments ?? "";
    await writeFileAtomic(settingsPath, `${settingsPrefix}${JSON.stringify(nextSettings, null, 2)}\n`, {
      platform,
      defaultMode: 0o600,
    });
  }

  return {
    version,
    postInstallNote: wasDisabled
      ? 'GitHub Copilot: Unpaged is currently disabled; enable it in Copilot plugin settings (or with "/plugin") to activate.'
      : null,
  };
}
