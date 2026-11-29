// Persistent repository-scoped visual plan store and conversation-bound
// listener bindings for the Unpaged Antigravity plugin.
// Files live under ~/.gemini/unpaged/plan-status/ and
// ~/.gemini/unpaged/listener-bindings/ (mode 0600 in mode 0700 dirs, written
// atomically via tmp + rename) and never hold credentials or write inside git
// working trees.

import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isDocumentId, KEY_DIR_RELATIVE, keyFileFor, parseListenerConfig } from "./listen-core.mjs";
import {
  LISTENER_BINDINGS_DIR_RELATIVE,
  MAX_PLAN_STATE_BYTES,
  PLAN_STATUS_DIR_RELATIVE,
  normalizeListenerBinding,
  normalizeRepoPlanStore,
  selectRepoPlanView,
  upsertPlanEntry,
} from "./plan-state-core.mjs";
import {
  isDefaultBranchName,
  parseGitHeadBranch,
  parseOriginHeadBranch,
  resolveCommonGitDir,
  resolveGitDirPointer,
} from "./pr-preview-core.mjs";

export function canonicalPath(pathStr) {
  const resolved = resolve(String(pathStr || ""));
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function commonRepoHash(commonGitDir) {
  return createHash("sha256").update(canonicalPath(commonGitDir)).digest("hex");
}

async function readOriginDefaultBranch(gitDir, commonGitDir, fs) {
  const candidates = [join(gitDir, "refs", "remotes", "origin", "HEAD")];
  if (commonGitDir && commonGitDir !== gitDir) {
    candidates.push(join(commonGitDir, "refs", "remotes", "origin", "HEAD"));
  }
  for (const candidate of candidates) {
    try {
      const parsed = parseOriginHeadBranch(await fs.readFile(candidate, "utf8"));
      if (parsed) return parsed;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

/**
 * Resolves the git repository root, canonical common git directory (shared
 * across sibling worktrees), current branch, and default branch.
 */
export async function resolveGitRepoContext(startDir, fs = { readFile, stat }) {
  if (typeof startDir !== "string" || !startDir.trim()) return null;
  let folder = resolve(startDir);
  for (let depth = 0; depth < 64; depth++) {
    const dotGit = join(folder, ".git");
    try {
      const info = await fs.stat(dotGit);
      let gitDir = null;
      if (info.isDirectory()) {
        gitDir = dotGit;
      } else if (info.isFile()) {
        gitDir = resolveGitDirPointer(await fs.readFile(dotGit, "utf8"), folder);
      }
      if (!gitDir) return null;
      const canonicalGitDir = canonicalPath(gitDir);
      let commonGitDir = canonicalGitDir;
      try {
        const commonRaw = await fs.readFile(join(gitDir, "commondir"), "utf8");
        const resolvedCommon = resolveCommonGitDir(commonRaw, gitDir);
        if (resolvedCommon) commonGitDir = canonicalPath(resolvedCommon);
      } catch {
        // Regular .git directory has no commondir file.
      }
      const headRaw = await fs.readFile(join(gitDir, "HEAD"), "utf8");
      const branch = parseGitHeadBranch(headRaw);
      const defaultBranch = await readOriginDefaultBranch(gitDir, commonGitDir, fs);
      const repoTopLevel = canonicalPath(folder);
      return {
        repoTopLevel,
        repoName: basename(repoTopLevel),
        gitDir: canonicalGitDir,
        commonGitDir,
        commonRepoId: commonGitDir,
        branch,
        defaultBranch,
        isDefaultBranch: branch ? isDefaultBranchName(branch, defaultBranch) : false,
      };
    } catch {
      // Keep walking upward.
    }
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
  return null;
}

async function writeAtomicJson(rootDir, targetDir, filePath, value) {
  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, filePath);
}

function planStatusFileFor(commonGitDir, homeDir) {
  const dir = join(homeDir, PLAN_STATUS_DIR_RELATIVE);
  return {
    rootDir: join(homeDir, ".gemini", "unpaged"),
    dir,
    filePath: join(dir, `${commonRepoHash(commonGitDir)}.json`),
  };
}

export async function readRepoPlanStore(commonGitDir, { homeDir = homedir() } = {}) {
  if (typeof commonGitDir !== "string" || !commonGitDir.trim()) return null;
  const { filePath } = planStatusFileFor(commonGitDir, homeDir);
  try {
    const raw = await readFile(filePath, "utf8");
    if (!raw || Buffer.byteLength(raw, "utf8") > MAX_PLAN_STATE_BYTES) return null;
    return normalizeRepoPlanStore(raw);
  } catch {
    return null;
  }
}

export async function upsertRepoPlan(
  targetDir,
  patch,
  { homeDir = homedir(), now = () => Date.now() } = {}
) {
  if (!patch || !isDocumentId(patch.documentId)) return null;
  const ctx = await resolveGitRepoContext(targetDir);
  if (!ctx) return null;
  const currentStore = await readRepoPlanStore(ctx.commonGitDir, { homeDir });
  const nowIso = new Date(now()).toISOString();
  const nextStore = upsertPlanEntry(
    currentStore,
    {
      ...patch,
      commonRepoId: ctx.commonRepoId,
      branch: patch.branch !== undefined ? patch.branch : ctx.branch,
      isDefaultBranch:
        patch.isDefaultBranch !== undefined
          ? patch.isDefaultBranch
          : !ctx.branch || ctx.isDefaultBranch,
    },
    nowIso
  );
  const { rootDir, dir, filePath } = planStatusFileFor(ctx.commonGitDir, homeDir);
  await writeAtomicJson(rootDir, dir, filePath, nextStore);
  return {
    ctx,
    store: nextStore,
    entry: nextStore.entries.find((e) => e.documentId === patch.documentId) || null,
  };
}

/**
 * Updates an existing plan record by documentId across local repo stores,
 * falling back to upserting into `cwd`'s repo if not found yet.
 */
export async function updatePlanByDocumentId(
  documentId,
  patch,
  { homeDir = homedir(), cwd = null, now = () => Date.now() } = {}
) {
  if (!isDocumentId(documentId)) return null;
  const nowIso = new Date(now()).toISOString();
  const dir = join(homeDir, PLAN_STATUS_DIR_RELATIVE);
  const rootDir = join(homeDir, ".gemini", "unpaged");
  let names = [];
  try {
    names = await readdir(dir);
  } catch {
    names = [];
  }
  const cwdCtx = cwd ? await resolveGitRepoContext(cwd).catch(() => null) : null;
  let updated = null;

  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const filePath = join(dir, name);
    try {
      const raw = await readFile(filePath, "utf8");
      if (!raw || Buffer.byteLength(raw, "utf8") > MAX_PLAN_STATE_BYTES) continue;
      const store = normalizeRepoPlanStore(raw);
      if (!store) continue;
      const found = store.entries.find((e) => e.documentId === documentId);
      if (!found) continue;
      const matchesCwdRepo = cwdCtx && store.commonRepoId === cwdCtx.commonRepoId;
      const nextStore = upsertPlanEntry(
        store,
        {
          ...patch,
          documentId,
          branch:
            patch.branch !== undefined
              ? patch.branch
              : matchesCwdRepo && cwdCtx.branch && !cwdCtx.isDefaultBranch
                ? cwdCtx.branch
                : found.branch,
          isDefaultBranch:
            patch.isDefaultBranch !== undefined
              ? patch.isDefaultBranch
              : matchesCwdRepo
                ? !cwdCtx.branch || cwdCtx.isDefaultBranch
                : found.branch === null,
        },
        nowIso
      );
      await writeAtomicJson(rootDir, dir, filePath, nextStore);
      updated = nextStore.entries.find((e) => e.documentId === documentId) || null;
      break;
    } catch {
      // Skip unreadable store files.
    }
  }

  if (updated) return updated;
  if (cwdCtx) {
    const res = await upsertRepoPlan(cwdCtx.repoTopLevel, { ...patch, documentId }, { homeDir, now });
    return res?.entry ?? null;
  }
  return null;
}

export async function readRepoPlanStatus(
  targetDir,
  { homeDir = homedir(), now = () => Date.now() } = {}
) {
  const ctx = await resolveGitRepoContext(targetDir);
  if (!ctx) {
    return {
      isGitRepo: false,
      repoTopLevel: null,
      commonRepoId: null,
      branch: null,
      defaultBranch: null,
      isDefaultBranch: false,
      current: null,
      promotedFromPending: false,
      pendingOnDefault: false,
      recent: [],
    };
  }
  const store = await readRepoPlanStore(ctx.commonGitDir, { homeDir });
  const view = selectRepoPlanView(store, {
    branch: ctx.branch,
    isDefaultBranch: ctx.isDefaultBranch,
    nowMs: now(),
  });
  return {
    isGitRepo: true,
    repoTopLevel: ctx.repoTopLevel,
    commonRepoId: ctx.commonRepoId,
    branch: ctx.branch,
    defaultBranch: ctx.defaultBranch,
    isDefaultBranch: ctx.isDefaultBranch,
    ...view,
  };
}

function bindingFileFor(documentId, homeDir) {
  if (!isDocumentId(documentId)) return null;
  const dir = join(homeDir, LISTENER_BINDINGS_DIR_RELATIVE);
  return {
    rootDir: join(homeDir, ".gemini", "unpaged"),
    dir,
    filePath: join(dir, `${documentId}.json`),
  };
}

export async function readListenerBinding(documentId, { homeDir = homedir() } = {}) {
  const target = bindingFileFor(documentId, homeDir);
  if (!target) return null;
  try {
    const raw = await readFile(target.filePath, "utf8");
    if (!raw || Buffer.byteLength(raw, "utf8") > MAX_PLAN_STATE_BYTES) return null;
    const parsed = normalizeListenerBinding(raw);
    return parsed && parsed.documentId === documentId ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeListenerBinding(
  binding,
  { homeDir = homedir(), now = () => Date.now() } = {}
) {
  if (!binding || !isDocumentId(binding.documentId)) return null;
  const target = bindingFileFor(binding.documentId, homeDir);
  if (!target) return null;
  const existing = await readListenerBinding(binding.documentId, { homeDir });
  const nowIso = new Date(now()).toISOString();

  // Opportunistically pull non-secret metadata (title/cwd) from stored key file
  // when caller did not supply one. Never read or copy the key secret.
  let fallbackTitle = "";
  let fallbackCwd = null;
  if (!binding.title || !binding.cwd) {
    const keyFile = keyFileFor(join(homeDir, KEY_DIR_RELATIVE), binding.documentId);
    if (keyFile) {
      try {
        const cfg = parseListenerConfig(await readFile(keyFile, "utf8"));
        if (cfg && cfg.documentId === binding.documentId) {
          fallbackTitle = cfg.title || "";
          fallbackCwd = cfg.cwd || null;
        }
      } catch {
        // Ignore missing or unreadable key file.
      }
    }
  }

  const resolvedCwd = binding.cwd || existing?.cwd || fallbackCwd || null;
  let commonRepoId = binding.commonRepoId || existing?.commonRepoId || null;
  if (!commonRepoId && resolvedCwd) {
    const ctx = await resolveGitRepoContext(resolvedCwd).catch(() => null);
    if (ctx) commonRepoId = ctx.commonRepoId;
  }

  const normalized = normalizeListenerBinding({
    documentId: binding.documentId,
    conversationId:
      binding.conversationId !== undefined
        ? binding.conversationId
        : existing?.conversationId ?? null,
    cwd: resolvedCwd,
    commonRepoId,
    title: binding.title || existing?.title || fallbackTitle,
    armedAt: binding.armedAt || existing?.armedAt || nowIso,
    requested: binding.requested !== undefined ? binding.requested : existing?.requested ?? false,
    requestedAt:
      binding.requested === true
        ? binding.requestedAt || nowIso
        : binding.requested === false
          ? null
          : existing?.requestedAt ?? null,
    sidecarPid:
      binding.sidecarPid !== undefined ? binding.sidecarPid : existing?.sidecarPid ?? null,
  });
  if (!normalized) return null;
  await writeAtomicJson(target.rootDir, target.dir, target.filePath, normalized);
  return normalized;
}

export async function clearListenerBindingRequest(
  documentId,
  { homeDir = homedir(), now = () => Date.now() } = {}
) {
  const existing = await readListenerBinding(documentId, { homeDir });
  if (!existing) return null;
  return writeListenerBinding(
    { ...existing, requested: false, requestedAt: null },
    { homeDir, now }
  );
}

export async function removeListenerBinding(documentId, { homeDir = homedir() } = {}) {
  const target = bindingFileFor(documentId, homeDir);
  if (!target) return;
  await rm(target.filePath, { force: true }).catch(() => {});
}

export async function listListenerBindings({ homeDir = homedir() } = {}) {
  const dir = join(homeDir, LISTENER_BINDINGS_DIR_RELATIVE);
  let names = [];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const items = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const docId = name.slice(0, -".json".length);
    const binding = await readListenerBinding(docId, { homeDir });
    if (binding) items.push(binding);
  }
  return items;
}
