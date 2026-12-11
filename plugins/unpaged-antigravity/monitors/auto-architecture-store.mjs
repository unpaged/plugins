// Shared local state, lock, follow-up queue, and locked-session store under
// ~/.unpaged/architecture/ (mode 0700 dirs, mode 0600 atomic tmp+rename JSON).
// Used by both the Claude Code plugin and the Antigravity plugin so opt-in,
// coalescing, active locks, and verdicts stay in sync across tools and worktrees.

import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDocumentId } from "./listen-core.mjs";
import {
  LOCK_MAX_AGE_MS,
  LOCK_STALE_MS,
  SHARED_ARCH_DIR_RELATIVE,
  defaultSharedState,
  isLockStale,
  normalizeFollowUpRecord,
  normalizeLockRecord,
  normalizeLockedSession,
  normalizeSharedState,
  normalizeVerdictPayload,
  validCommit,
} from "./auto-architecture-core.mjs";

const MAX_STORE_BYTES = 256 * 1024;
const SAFE_CONV_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
export const LOCKED_SESSION_SWEEP_GRACE_MS = 24 * 60 * 60 * 1000;

const SAFE_MACHINE_ID = /^[A-Za-z0-9_-]{8,64}$/;

export function sharedArchitecturePaths(homeDir = homedir()) {
  const rootDir = join(homeDir, SHARED_ARCH_DIR_RELATIVE);
  return {
    rootDir,
    machineIdFile: join(rootDir, "machine-id"),
    reposDir: join(rootDir, "repos"),
    locksDir: join(rootDir, "locks"),
    followUpsDir: join(rootDir, "followups"),
    worktreesDir: join(rootDir, "worktrees"),
    emptyHooksDir: join(rootDir, "empty-hooks"),
    lockedSessionsDir: join(rootDir, "locked-sessions"),
    legacyGeminiArchDir: join(homeDir, ".gemini", "unpaged", "architecture"),
  };
}

/**
 * Returns a stable random per-machine identifier stored at
 * `~/.unpaged/architecture/machine-id` (mode 0600, shared by Claude Code and
 * Antigravity on the same machine). Uses opaque random hex so no hostname or
 * username is written onto shared team canvases.
 */
export async function getOrCreateMachineId({ homeDir = homedir() } = {}) {
  const { rootDir, machineIdFile } = sharedArchitecturePaths(homeDir);
  try {
    const existing = (await readFile(machineIdFile, "utf8")).trim();
    if (SAFE_MACHINE_ID.test(existing)) return existing;
  } catch {
    // Not created yet.
  }
  await ensurePrivateDir(rootDir);
  const generated = randomBytes(8).toString("hex");
  try {
    const handle = await open(machineIdFile, "wx", 0o600);
    try {
      await handle.writeFile(`${generated}\n`, "utf8");
    } finally {
      await handle.close();
    }
    return generated;
  } catch (err) {
    if (err?.code === "EEXIST") {
      try {
        const winner = (await readFile(machineIdFile, "utf8")).trim();
        if (SAFE_MACHINE_ID.test(winner)) return winner;
      } catch {
        // Fall through to atomic overwrite of corrupt file.
      }
      const tmp = `${machineIdFile}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tmp, `${generated}\n`, { mode: 0o600 });
      await rename(tmp, machineIdFile);
      return generated;
    }
    throw err;
  }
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
}

export async function writeAtomicPrivateJson(filePath, value, { pid = process.pid } = {}) {
  await ensurePrivateDir(dirname(filePath));
  const tmp = `${filePath}.${pid}-${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, filePath);
}

async function readBoundedText(filePath) {
  const text = await readFile(filePath, "utf8");
  if (Buffer.byteLength(text, "utf8") > MAX_STORE_BYTES) return null;
  return text;
}

export async function readSharedState(documentId, { homeDir = homedir() } = {}) {
  if (!isDocumentId(documentId)) return null;
  const { reposDir } = sharedArchitecturePaths(homeDir);
  try {
    const raw = await readBoundedText(join(reposDir, `${documentId}.json`));
    if (!raw) return null;
    return normalizeSharedState(raw, documentId);
  } catch {
    return null;
  }
}

export async function writeSharedState(
  documentId,
  state,
  { homeDir = homedir(), now = () => Date.now(), pid = process.pid } = {}
) {
  if (!isDocumentId(documentId)) {
    throw new Error(`Invalid documentId: ${String(documentId)}`);
  }
  const normalized = normalizeSharedState(
    {
      ...defaultSharedState(documentId),
      ...(state && typeof state === "object" ? state : {}),
      documentId,
      updatedAt: new Date(now()).toISOString(),
    },
    documentId
  );
  if (!normalized) {
    throw new Error(`Could not normalize shared architecture state for ${documentId}`);
  }
  const { reposDir } = sharedArchitecturePaths(homeDir);
  await writeAtomicPrivateJson(join(reposDir, `${documentId}.json`), normalized, { pid });
  return normalized;
}

export async function updateSharedState(
  documentId,
  updater,
  { homeDir = homedir(), now = () => Date.now(), pid = process.pid, defaults = {} } = {}
) {
  const current = (await readSharedState(documentId, { homeDir })) ?? defaultSharedState(documentId, defaults);
  const next = await updater(current);
  return writeSharedState(documentId, next, { homeDir, now, pid });
}

export async function setAutoUpdatePreference(
  documentId,
  {
    enabled,
    consentedBy = "user",
    title = null,
    defaultBranch = null,
    clearError = false,
    verdict = null,
    lastCheckedDefaultCommit = null,
  } = {},
  { homeDir = homedir(), now = () => Date.now(), pid = process.pid } = {}
) {
  return updateSharedState(
    documentId,
    (current) => {
      const nowIso = new Date(now()).toISOString();
      const next = {
        ...current,
        title: title || current.title,
        defaultBranch: defaultBranch || current.defaultBranch,
        autoUpdate: Boolean(enabled),
      };
      if (enabled) {
        next.consentedAt = current.consentedAt || nowIso;
        next.consentedBy = current.consentedBy || consentedBy;
        if (clearError) next.error = null;
      } else {
        next.pending = null;
        next.error = null;
      }
      const normalizedVerdict = verdict ? normalizeVerdictPayload({ ...verdict, reportedAt: verdict.reportedAt || nowIso }) : null;
      if (normalizedVerdict) {
        next.verdict = normalizedVerdict;
        next.lastCheckedAt = nowIso;
        if (normalizedVerdict.title) next.title = normalizedVerdict.title;
      }
      const cleanChecked = validCommit(lastCheckedDefaultCommit);
      if (cleanChecked) {
        next.lastCheckedDefaultCommit = cleanChecked;
        next.lastSeenDefaultCommit = cleanChecked;
      }
      return next;
    },
    { homeDir, now, pid, defaults: { title, defaultBranch } }
  );
}

export async function recordManualVerdict(
  documentId,
  verdict,
  {
    fullCommit = null,
    defaultBranch = null,
    title = null,
    clearError = false,
    homeDir = homedir(),
    now = () => Date.now(),
    pid = process.pid,
  } = {}
) {
  const nowIso = new Date(now()).toISOString();
  const normalizedVerdict = normalizeVerdictPayload({
    ...(verdict && typeof verdict === "object" ? verdict : {}),
    title: verdict?.title || title || null,
    reportedAt: verdict?.reportedAt || nowIso,
  });
  if (!normalizedVerdict) return null;
  const saved = await updateSharedState(
    documentId,
    (current) => {
      const cleanFull = validCommit(fullCommit);
      const next = {
        ...current,
        title: normalizedVerdict.title || title || current.title,
        defaultBranch: defaultBranch || current.defaultBranch,
        verdict: normalizedVerdict,
        lastCheckedAt: nowIso,
        error: clearError && normalizedVerdict.state !== "lost" ? null : current.error,
      };
      if (cleanFull) {
        next.lastCheckedDefaultCommit = cleanFull;
        next.lastSeenDefaultCommit = cleanFull;
        if (next.pending?.targetCommit === cleanFull) {
          next.pending = null;
        }
      }
      return next;
    },
    { homeDir, now, pid, defaults: { title: normalizedVerdict.title || title, defaultBranch } }
  );
  await mirrorLegacyGeminiVerdict(documentId, normalizedVerdict, {
    homeDir,
    now,
    pid,
    title: normalizedVerdict.title || title,
  }).catch(() => {});
  return saved;
}

/**
 * Mirrors settled verdicts into ~/.gemini/unpaged/architecture/<documentId>.json
 * so Antigravity's existing status reader and SessionStart hook see updates
 * immediately without duplicating verdict files.
 */
export async function mirrorLegacyGeminiVerdict(
  documentId,
  verdict,
  { homeDir = homedir(), now = () => Date.now(), pid = process.pid, title = null } = {}
) {
  if (!isDocumentId(documentId) || !verdict || !verdict.state) return null;
  const { legacyGeminiArchDir } = sharedArchitecturePaths(homeDir);
  const payload = {
    documentId,
    state: verdict.state,
    title: verdict.title || title || null,
    checkedAt: verdict.checkedAt ?? null,
    commit: verdict.commit ?? null,
    behindSince: verdict.state === "behind" ? (verdict.behindSince ?? verdict.checkedAt ?? null) : null,
    legacyStyle: verdict.legacyStyle === true,
    reportedAt: verdict.reportedAt || new Date(now()).toISOString(),
  };
  await writeAtomicPrivateJson(join(legacyGeminiArchDir, `${documentId}.json`), payload, { pid });
  return payload;
}

export async function readCanvasLock(
  documentId,
  {
    homeDir = homedir(),
    now = () => Date.now(),
    isPidAlive = isProcessAlive,
    staleMs = LOCK_STALE_MS,
    maxAgeMs = LOCK_MAX_AGE_MS,
  } = {}
) {
  if (!isDocumentId(documentId)) return { locked: false, stale: false, lock: null };
  const { locksDir } = sharedArchitecturePaths(homeDir);
  try {
    const raw = await readBoundedText(join(locksDir, `${documentId}.json`));
    if (!raw) return { locked: false, stale: true, lock: null };
    const lock = normalizeLockRecord(raw, documentId);
    if (!lock) return { locked: false, stale: true, lock: null };
    const stale = isLockStale(lock, { nowMs: now(), isPidAlive, staleMs, maxAgeMs });
    return { locked: !stale, stale, lock };
  } catch (error) {
    if (error?.code === "ENOENT") return { locked: false, stale: false, lock: null };
    return { locked: false, stale: true, lock: null };
  }
}

/**
 * Acquires the single shared local lock for a canvas across Claude Code,
 * Antigravity, and multiple worktrees using O_CREAT | O_EXCL (`wx`, mode 0600).
 * Recovers stale locks atomically via rename-aside so concurrent stealers never
 * clobber each other.
 */
export async function acquireCanvasLock(
  documentId,
  {
    owner = "plugin",
    repoRoot = null,
    targetCommit = null,
    stage = "preparing",
    pid = process.pid,
    homeDir = homedir(),
    now = () => Date.now(),
    isPidAlive = isProcessAlive,
    staleMs = LOCK_STALE_MS,
    maxAgeMs = LOCK_MAX_AGE_MS,
  } = {}
) {
  if (!isDocumentId(documentId)) {
    return { acquired: false, error: "invalid_document_id", lock: null };
  }
  const { locksDir } = sharedArchitecturePaths(homeDir);
  await ensurePrivateDir(locksDir);
  const lockPath = join(locksDir, `${documentId}.json`);
  const token = randomBytes(16).toString("hex");

  for (let attempt = 0; attempt < 3; attempt++) {
    const nowIso = new Date(now()).toISOString();
    const record = normalizeLockRecord(
      {
        documentId,
        owner,
        pid,
        token,
        repoRoot,
        targetCommit,
        stage,
        startedAt: nowIso,
        heartbeatAt: nowIso,
      },
      documentId
    );
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
      } finally {
        await handle.close();
      }
      return { acquired: true, lock: record, recoveredStale: attempt > 0 };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }

    const existing = await readCanvasLock(documentId, { homeDir, now, isPidAlive, staleMs, maxAgeMs });
    if (existing.locked) {
      return { acquired: false, lock: existing.lock, recoveredStale: false };
    }

    // Stale or corrupt lock: rename aside atomically before retrying wx create.
    const staleAside = `${lockPath}.stale.${pid}-${randomBytes(4).toString("hex")}`;
    try {
      await rename(lockPath, staleAside);
      await rm(staleAside, { force: true }).catch(() => {});
    } catch (renameErr) {
      if (renameErr?.code !== "ENOENT") {
        const recheck = await readCanvasLock(documentId, { homeDir, now, isPidAlive, staleMs, maxAgeMs });
        if (recheck.locked) {
          return { acquired: false, lock: recheck.lock, recoveredStale: false };
        }
      }
    }
  }

  const finalCheck = await readCanvasLock(documentId, { homeDir, now, isPidAlive, staleMs, maxAgeMs });
  return { acquired: false, lock: finalCheck.lock, recoveredStale: false };
}

export async function refreshCanvasLock(
  documentId,
  token,
  changes = {},
  { homeDir = homedir(), now = () => Date.now(), pid = process.pid } = {}
) {
  if (!isDocumentId(documentId) || typeof token !== "string" || !token) return null;
  const { locksDir } = sharedArchitecturePaths(homeDir);
  const lockPath = join(locksDir, `${documentId}.json`);
  try {
    const raw = await readBoundedText(lockPath);
    const current = normalizeLockRecord(raw, documentId);
    if (!current || current.token !== token) return null;
    const updated = normalizeLockRecord(
      {
        ...current,
        stage: changes.stage ?? current.stage,
        targetCommit: changes.targetCommit ?? current.targetCommit,
        heartbeatAt: new Date(now()).toISOString(),
      },
      documentId
    );
    if (!updated) return null;
    await writeAtomicPrivateJson(lockPath, updated, { pid });
    return updated;
  } catch {
    return null;
  }
}

export async function releaseCanvasLock(documentId, token, { homeDir = homedir() } = {}) {
  if (!isDocumentId(documentId) || typeof token !== "string" || !token) return false;
  const { locksDir } = sharedArchitecturePaths(homeDir);
  const lockPath = join(locksDir, `${documentId}.json`);
  try {
    const raw = await readBoundedText(lockPath);
    const current = normalizeLockRecord(raw, documentId);
    if (!current || current.token !== token) return false;
    await rm(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

export const FETCH_LOCK_STALE_MS = 4 * 60 * 1000;

function normalizeFetchLockRecord(raw, expectedDocumentId) {
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (expectedDocumentId && parsed.documentId !== expectedDocumentId) return null;
  if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
  if (typeof parsed.token !== "string" || !parsed.token.trim()) return null;
  const startedMs = typeof parsed.startedAt === "string" ? Date.parse(parsed.startedAt) : Number.NaN;
  if (!Number.isFinite(startedMs)) return null;
  return {
    documentId: parsed.documentId,
    owner: typeof parsed.owner === "string" ? parsed.owner : "plugin",
    pid: parsed.pid,
    token: parsed.token,
    repoRoot: typeof parsed.repoRoot === "string" ? parsed.repoRoot : null,
    startedAt: parsed.startedAt,
  };
}

export async function readFetchLock(
  documentId,
  {
    homeDir = homedir(),
    now = () => Date.now(),
    isPidAlive = isProcessAlive,
    staleMs = FETCH_LOCK_STALE_MS,
  } = {}
) {
  if (!isDocumentId(documentId)) return { locked: false, stale: false, lock: null };
  const { locksDir } = sharedArchitecturePaths(homeDir);
  try {
    const raw = await readBoundedText(join(locksDir, `fetch-${documentId}.json`));
    if (!raw) return { locked: false, stale: true, lock: null };
    const lock = normalizeFetchLockRecord(raw, documentId);
    if (!lock) return { locked: false, stale: true, lock: null };
    const startedMs = Date.parse(lock.startedAt);
    const stale = !isPidAlive(lock.pid) || now() - startedMs >= staleMs;
    return { locked: !stale, stale, lock };
  } catch (error) {
    if (error?.code === "ENOENT") return { locked: false, stale: false, lock: null };
    return { locked: false, stale: true, lock: null };
  }
}

/**
 * Acquires a per-repository fetch lock under `~/.unpaged/architecture/locks/`
 * using `wx` (mode 0600) + pid/stale recovery so overlapping hooks never run
 * concurrent `git fetch` downloads against the same repository.
 */
export async function acquireFetchLock(
  documentId,
  {
    owner = "plugin",
    repoRoot = null,
    pid = process.pid,
    homeDir = homedir(),
    now = () => Date.now(),
    isPidAlive = isProcessAlive,
    staleMs = FETCH_LOCK_STALE_MS,
  } = {}
) {
  if (!isDocumentId(documentId)) {
    return { acquired: false, error: "invalid_document_id", lock: null };
  }
  const { locksDir } = sharedArchitecturePaths(homeDir);
  await ensurePrivateDir(locksDir);
  const lockPath = join(locksDir, `fetch-${documentId}.json`);
  const token = randomBytes(16).toString("hex");

  for (let attempt = 0; attempt < 3; attempt++) {
    const record = {
      documentId,
      owner,
      pid,
      token,
      repoRoot,
      startedAt: new Date(now()).toISOString(),
    };
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
      } finally {
        await handle.close();
      }
      return { acquired: true, lock: record, recoveredStale: attempt > 0 };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }

    const existing = await readFetchLock(documentId, { homeDir, now, isPidAlive, staleMs });
    if (existing.locked) {
      return { acquired: false, lock: existing.lock, recoveredStale: false };
    }

    const staleAside = `${lockPath}.stale.${pid}-${randomBytes(4).toString("hex")}`;
    try {
      await rename(lockPath, staleAside);
      await rm(staleAside, { force: true }).catch(() => {});
    } catch (renameErr) {
      if (renameErr?.code !== "ENOENT") {
        const recheck = await readFetchLock(documentId, { homeDir, now, isPidAlive, staleMs });
        if (recheck.locked) {
          return { acquired: false, lock: recheck.lock, recoveredStale: false };
        }
      }
    }
  }

  const finalCheck = await readFetchLock(documentId, { homeDir, now, isPidAlive, staleMs });
  return { acquired: false, lock: finalCheck.lock, recoveredStale: false };
}

export async function releaseFetchLock(documentId, token, { homeDir = homedir() } = {}) {
  if (!isDocumentId(documentId) || typeof token !== "string" || !token) return false;
  const { locksDir } = sharedArchitecturePaths(homeDir);
  const lockPath = join(locksDir, `fetch-${documentId}.json`);
  try {
    const raw = await readBoundedText(lockPath);
    const current = normalizeFetchLockRecord(raw, documentId);
    if (!current || current.token !== token) return false;
    await rm(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

export async function queueFollowUp(
  documentId,
  { targetCommit, repoRoot = null, requestedBy = "plugin" } = {},
  { homeDir = homedir(), now = () => Date.now(), pid = process.pid } = {}
) {
  if (!isDocumentId(documentId)) return null;
  const record = normalizeFollowUpRecord(
    {
      documentId,
      targetCommit,
      repoRoot,
      requestedBy,
      requestedAt: new Date(now()).toISOString(),
    },
    documentId
  );
  if (!record) return null;
  const { followUpsDir } = sharedArchitecturePaths(homeDir);
  await writeAtomicPrivateJson(join(followUpsDir, `${documentId}.json`), record, { pid });
  return record;
}

export async function readFollowUp(documentId, { homeDir = homedir() } = {}) {
  if (!isDocumentId(documentId)) return null;
  const { followUpsDir } = sharedArchitecturePaths(homeDir);
  try {
    const raw = await readBoundedText(join(followUpsDir, `${documentId}.json`));
    return raw ? normalizeFollowUpRecord(raw, documentId) : null;
  } catch {
    return null;
  }
}

/**
 * Atomically claims and removes any queued follow-up for `documentId` via
 * rename-then-read so a concurrent writer queuing a newer commit is never lost.
 */
export async function consumeFollowUp(documentId, { homeDir = homedir(), pid = process.pid } = {}) {
  if (!isDocumentId(documentId)) return null;
  const { followUpsDir } = sharedArchitecturePaths(homeDir);
  const followUpPath = join(followUpsDir, `${documentId}.json`);
  const claimedPath = `${followUpPath}.claiming.${pid}-${randomBytes(4).toString("hex")}`;
  try {
    await rename(followUpPath, claimedPath);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return null;
  }
  try {
    const raw = await readBoundedText(claimedPath);
    return raw ? normalizeFollowUpRecord(raw, documentId) : null;
  } catch {
    return null;
  } finally {
    await rm(claimedPath, { force: true }).catch(() => {});
  }
}

export async function registerLockedSession(
  conversationId,
  { documentId, worktreePath, stage = "stage1", ttlMs = LOCK_MAX_AGE_MS } = {},
  { homeDir = homedir(), now = () => Date.now(), pid = process.pid } = {}
) {
  if (typeof conversationId !== "string" || !SAFE_CONV_ID.test(conversationId)) return null;
  const record = normalizeLockedSession(
    {
      conversationId,
      documentId,
      worktreePath,
      stage,
      expiresAt: new Date(now() + ttlMs).toISOString(),
    },
    conversationId
  );
  if (!record) return null;
  const { lockedSessionsDir } = sharedArchitecturePaths(homeDir);
  await writeAtomicPrivateJson(join(lockedSessionsDir, `${conversationId}.json`), record, { pid });
  return record;
}

export async function markLockedSessionCancelled(
  conversationId,
  { homeDir = homedir(), now = () => Date.now(), pid = process.pid } = {}
) {
  if (typeof conversationId !== "string" || !SAFE_CONV_ID.test(conversationId)) return null;
  const { lockedSessionsDir } = sharedArchitecturePaths(homeDir);
  const full = join(lockedSessionsDir, `${conversationId}.json`);
  try {
    const raw = await readBoundedText(full);
    const existing = raw ? normalizeLockedSession(raw, conversationId) : null;
    if (!existing) return null;
    const nowIso = new Date(now()).toISOString();
    const updated = {
      ...existing,
      cancelled: true,
      cancelledAt: nowIso,
    };
    await writeAtomicPrivateJson(full, updated, { pid });
    return updated;
  } catch {
    return null;
  }
}

export async function inspectLockedSession(conversationId, { homeDir = homedir(), now = () => Date.now() } = {}) {
  if (typeof conversationId !== "string" || !SAFE_CONV_ID.test(conversationId)) {
    return { status: "none", session: null };
  }
  const { lockedSessionsDir } = sharedArchitecturePaths(homeDir);
  try {
    const raw = await readBoundedText(join(lockedSessionsDir, `${conversationId}.json`));
    if (!raw) return { status: "corrupt", session: null };
    const record = normalizeLockedSession(raw, conversationId);
    if (!record) return { status: "corrupt", session: null };
    if (record.cancelled) return { status: "cancelled", session: null };
    if (now() >= Date.parse(record.expiresAt)) return { status: "expired", session: null };
    return { status: "locked", session: record };
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "none", session: null };
    return { status: "corrupt", session: null };
  }
}

export async function readLockedSession(conversationId, { homeDir = homedir(), now = () => Date.now() } = {}) {
  const inspected = await inspectLockedSession(conversationId, { homeDir, now });
  return inspected.status === "locked" ? inspected.session : null;
}

export async function unregisterLockedSession(conversationId, { homeDir = homedir() } = {}) {
  if (typeof conversationId !== "string" || !SAFE_CONV_ID.test(conversationId)) return;
  const { lockedSessionsDir } = sharedArchitecturePaths(homeDir);
  await rm(join(lockedSessionsDir, `${conversationId}.json`), { force: true }).catch(() => {});
}

export async function sweepStaleLockedSessions({
  homeDir = homedir(),
  now = () => Date.now(),
  graceMs = LOCKED_SESSION_SWEEP_GRACE_MS,
} = {}) {
  const { lockedSessionsDir } = sharedArchitecturePaths(homeDir);
  let entries;
  try {
    entries = await readdir(lockedSessionsDir);
  } catch {
    return 0;
  }
  let removed = 0;
  const nowMs = now();
  const safeGrace = Math.max(0, Number(graceMs) || 0);
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const full = join(lockedSessionsDir, name);
    try {
      const raw = await readBoundedText(full);
      const record = raw ? normalizeLockedSession(raw) : null;
      if (record) {
        // Retain expired/cancelled records for graceMs (default 24h) so a runaway
        // background conversation remains fail-closed in auto-lock-guard.mjs.
        if (nowMs >= Date.parse(record.expiresAt) + safeGrace) {
          await rm(full, { force: true });
          removed += 1;
        }
      } else {
        const st = await stat(full);
        if (nowMs - st.mtimeMs >= safeGrace) {
          await rm(full, { force: true });
          removed += 1;
        }
      }
    } catch {
      // Leave unreadable files alone unless already gone; guard fails closed on them.
    }
  }
  return removed;
}
