// Local state for the GitHub Copilot session extension: per-canvas listener
// keys, architecture verdicts, feature-branch PR-preview pointers, and
// repository-scoped visual-plan status under <copilotHome>/unpaged/
// (mode 0700 dirs, mode 0600 files written via tmp + rename), plus reading
// .unpaged/architecture.json at the git repository root.
// Never writes to stdout.
import { realpathSync } from "node:fs";
import { access, link, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  isDocumentId,
  isUnpagedListenerUrl,
  keyFileFor,
  parseListenerConfig,
  retireKeyFile,
} from "../../monitors/listen-core.mjs";
import {
  BRANCH_PLAN_MAX_AGE_MS,
  isDefaultBranchName,
  isPlanRecordFresh,
  normalizePlanRecord,
  parseGitHeadBranch,
  parseGitHubRepoSlug,
  parseOriginHeadBranch,
  parseOriginRemoteUrl,
  planStoreKey,
  resolveCommonGitDir,
  resolveGitDirPointer,
} from "../../monitors/pr-preview-core.mjs";
import {
  MAX_PLAN_STATE_BYTES,
  bumpPrInvalidationInStore,
  deriveRepoName,
  normalizeRepoPlanStore,
  recordPrInStore,
  removePlanFromStore,
  selectRepoPlanView,
  upsertPlanEntry,
} from "./plan-state-core.mjs";

export const POINTER_RELATIVE = join(".unpaged", "architecture.json");
const VERDICT_STATES = new Set(["current", "behind", "lost"]);
const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const COMMIT_SHAPE = /^[0-9a-f]{7,40}$/;
const MAX_GIT_CONFIG_BYTES = 256 * 1024;

function validDay(value) {
  return typeof value === "string" && DAY_SHAPE.test(value.trim()) ? value.trim() : null;
}

function validCommit(value) {
  return typeof value === "string" && COMMIT_SHAPE.test(value.trim()) ? value.trim() : null;
}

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

export function parseArchitecturePointer(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !isDocumentId(parsed.documentId)) {
      return null;
    }
    return {
      documentId: String(parsed.documentId),
      title: typeof parsed.title === "string" && parsed.title ? parsed.title : null,
    };
  } catch {
    return null;
  }
}

export function createCopilotStore({
  copilotHome = process.env.COPILOT_HOME || join(homedir(), ".copilot"),
  fs = { access, link, mkdir, readdir, readFile, rename, rm, stat, writeFile },
  pid = process.pid,
} = {}) {
  const rootDir = join(copilotHome, "unpaged");
  const keyDir = join(rootDir, "listeners");
  const verdictDir = join(rootDir, "architecture");
  const planDir = join(rootDir, "plans");
  const planStatusDir = join(rootDir, "plan-status");

  function planFileFor(repoTopLevel, branch) {
    const key = planStoreKey(repoTopLevel, branch);
    if (!key) return null;
    const hash = createHash("sha256").update(key).digest("hex");
    return join(planDir, `${hash}.json`);
  }

  function planStatusFileFor(commonGitDir) {
    return join(planStatusDir, `${commonRepoHash(commonGitDir)}.json`);
  }

  async function writeAtomicJson(dir, file, value) {
    await fs.mkdir(rootDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${pid}-${randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmp, file);
  }

  async function loadListener(documentId) {
    const file = keyFileFor(keyDir, documentId);
    if (!file) return null;
    try {
      const config = parseListenerConfig(await fs.readFile(file, "utf8"));
      return config && config.documentId === documentId && isUnpagedListenerUrl(config.pollUrl) ? config : null;
    } catch {
      return null;
    }
  }

  async function saveListener(config) {
    const file = keyFileFor(keyDir, config?.documentId);
    if (!file || !isUnpagedListenerUrl(config?.pollUrl)) {
      throw new Error("invalid_listener_config");
    }
    await writeAtomicJson(keyDir, file, config);
  }

  async function listListeners() {
    let names = [];
    try {
      names = await fs.readdir(keyDir);
    } catch {
      return [];
    }
    const items = [];
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue;
      const documentId = name.slice(0, -".json".length);
      const config = await loadListener(documentId);
      if (config) items.push(config);
    }
    return items;
  }

  async function retireListener(documentId, loadedConfig) {
    const file = keyFileFor(keyDir, documentId);
    if (!file || !loadedConfig) return "absent";
    return retireKeyFile(fs, file, loadedConfig, pid);
  }

  async function retireListenerByKeyId(documentId, keyId) {
    if (!keyId) return "absent";
    const current = await loadListener(documentId);
    if (!current) return "absent";
    if (current.keyId !== keyId) return "kept-newer";
    return retireListener(documentId, current);
  }

  async function loadVerdict(documentId) {
    const file = keyFileFor(verdictDir, documentId);
    if (!file) return null;
    try {
      const parsed = JSON.parse(await fs.readFile(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || parsed.documentId !== documentId || !VERDICT_STATES.has(parsed.state)) {
        return null;
      }
      return {
        documentId,
        state: parsed.state,
        title: typeof parsed.title === "string" && parsed.title ? parsed.title : null,
        checkedAt: validDay(parsed.checkedAt),
        commit: validCommit(parsed.commit),
        behindSince: validDay(parsed.behindSince),
        legacyStyle: parsed.legacyStyle === true,
        reportedAt: typeof parsed.reportedAt === "string" ? parsed.reportedAt : "",
      };
    } catch {
      return null;
    }
  }

  async function saveVerdict(verdict) {
    const file = keyFileFor(verdictDir, verdict?.documentId);
    if (!file || !VERDICT_STATES.has(verdict?.state)) {
      throw new Error("invalid_architecture_verdict");
    }
    await writeAtomicJson(verdictDir, file, verdict);
  }

  async function findRepositoryRoot(startDir) {
    if (typeof startDir !== "string" || !startDir) return null;
    let folder = resolve(startDir);
    for (let depth = 0; depth < 64; depth++) {
      try {
        await fs.access(join(folder, ".git"));
        return folder;
      } catch {
        // Keep walking upward.
      }
      const parent = dirname(folder);
      if (parent === folder) return null;
      folder = parent;
    }
    return null;
  }

  async function readArchitecturePointerDetailed(startDir) {
    const repoRoot = await findRepositoryRoot(startDir);
    if (!repoRoot) return { repoRoot: null, pointer: null, pointerInvalid: false };
    let raw;
    try {
      raw = await fs.readFile(join(repoRoot, POINTER_RELATIVE), "utf8");
    } catch {
      return { repoRoot, pointer: null, pointerInvalid: false };
    }
    const pointer = parseArchitecturePointer(raw);
    return { repoRoot, pointer, pointerInvalid: !pointer };
  }

  async function readArchitecturePointer(startDir) {
    const { pointer } = await readArchitecturePointerDetailed(startDir);
    return pointer;
  }

  async function readOriginDefaultBranch(gitDir, commonGitDir = null) {
    const candidates = [join(gitDir, "refs", "remotes", "origin", "HEAD")];
    if (commonGitDir && commonGitDir !== gitDir) {
      candidates.push(join(commonGitDir, "refs", "remotes", "origin", "HEAD"));
    } else {
      try {
        const commonRaw = await fs.readFile(join(gitDir, "commondir"), "utf8");
        const commonDir = resolveCommonGitDir(commonRaw, gitDir);
        if (commonDir && commonDir !== gitDir) {
          candidates.push(join(commonDir, "refs", "remotes", "origin", "HEAD"));
        }
      } catch {
        // Standard .git directory has no commondir file.
      }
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

  async function readOriginRepoSlug(gitDir, commonGitDir = null) {
    const candidates = [];
    if (commonGitDir) candidates.push(join(commonGitDir, "config"));
    if (gitDir && gitDir !== commonGitDir) candidates.push(join(gitDir, "config"));
    if (!commonGitDir) {
      try {
        const commonRaw = await fs.readFile(join(gitDir, "commondir"), "utf8");
        const commonDir = resolveCommonGitDir(commonRaw, gitDir);
        if (commonDir && commonDir !== gitDir) {
          candidates.unshift(join(commonDir, "config"));
        }
      } catch {
        // Standard .git directory has no commondir file.
      }
    }
    for (const candidate of candidates) {
      try {
        const raw = await fs.readFile(candidate, "utf8");
        if (!raw || Buffer.byteLength(raw, "utf8") > MAX_GIT_CONFIG_BYTES) continue;
        const slug = parseGitHubRepoSlug(parseOriginRemoteUrl(raw));
        if (slug) return slug;
      } catch {
        // Try next candidate.
      }
    }
    return null;
  }

  async function resolveGitRepoContext(startDir) {
    const repoRoot = await findRepositoryRoot(startDir);
    if (!repoRoot) return null;
    let gitDir = join(repoRoot, ".git");
    let headRaw = null;
    try {
      headRaw = await fs.readFile(join(gitDir, "HEAD"), "utf8");
    } catch {
      try {
        const dotGitRaw = await fs.readFile(gitDir, "utf8");
        const resolved = resolveGitDirPointer(dotGitRaw, repoRoot);
        if (resolved) {
          gitDir = resolved;
          headRaw = await fs.readFile(join(gitDir, "HEAD"), "utf8");
        }
      } catch {
        headRaw = null;
      }
    }
    const canonicalGitDir = canonicalPath(gitDir);
    let commonGitDir = canonicalGitDir;
    try {
      const commonRaw = await fs.readFile(join(gitDir, "commondir"), "utf8");
      const resolvedCommon = resolveCommonGitDir(commonRaw, gitDir);
      if (resolvedCommon) commonGitDir = canonicalPath(resolvedCommon);
    } catch {
      // Regular .git directory has no commondir file.
    }
    const originSlug = await readOriginRepoSlug(gitDir, commonGitDir);
    const branch = parseGitHeadBranch(headRaw);
    const defaultBranch = await readOriginDefaultBranch(gitDir, commonGitDir);
    return {
      repoTopLevel: repoRoot,
      repoName: deriveRepoName(repoRoot, commonGitDir) || basename(repoRoot),
      originSlug,
      gitDir: canonicalGitDir,
      commonGitDir,
      commonRepoId: commonGitDir,
      branch,
      defaultBranch,
      isDefaultBranch: branch ? isDefaultBranchName(branch, defaultBranch) : false,
    };
  }

  async function resolveRepositoryBranch(startDir) {
    const ctx = await resolveGitRepoContext(startDir);
    if (!ctx) return null;
    return {
      repoTopLevel: ctx.repoTopLevel,
      branch: ctx.branch,
      isDefaultBranch: ctx.isDefaultBranch,
      originSlug: ctx.originSlug,
    };
  }

  async function readRepoPlanStore(commonGitDir) {
    if (typeof commonGitDir !== "string" || !commonGitDir.trim()) return null;
    const file = planStatusFileFor(commonGitDir);
    try {
      const raw = await fs.readFile(file, "utf8");
      if (!raw || Buffer.byteLength(raw, "utf8") > MAX_PLAN_STATE_BYTES) return null;
      return normalizeRepoPlanStore(raw);
    } catch {
      return null;
    }
  }

  async function readRepoPlanView(startDir, { nowMs = Date.now() } = {}) {
    const ctx = await resolveGitRepoContext(startDir);
    if (!ctx) return null;
    const planStore = await readRepoPlanStore(ctx.commonGitDir);
    const view = selectRepoPlanView(planStore, {
      branch: ctx.branch,
      isDefaultBranch: ctx.isDefaultBranch,
      nowMs,
    });
    return {
      ...ctx,
      ...view,
    };
  }

  async function upsertRepoPlan(startDir, patch, { nowMs = Date.now() } = {}) {
    if (!patch || !isDocumentId(patch.documentId)) return null;
    const ctx = await resolveGitRepoContext(startDir);
    if (!ctx) return null;
    const currentStore = await readRepoPlanStore(ctx.commonGitDir);
    const nowIso = new Date(nowMs).toISOString();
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
    await writeAtomicJson(planStatusDir, planStatusFileFor(ctx.commonGitDir), nextStore);
    return {
      ctx,
      store: nextStore,
      entry: nextStore.entries.find((e) => e.documentId === patch.documentId) || null,
    };
  }

  async function updatePlanByDocumentId(
    documentId,
    patch,
    { cwd = null, nowMs = Date.now(), createIfMissing = true } = {}
  ) {
    if (!isDocumentId(documentId)) return null;
    const nowIso = new Date(nowMs).toISOString();
    let names = [];
    try {
      names = await fs.readdir(planStatusDir);
    } catch {
      names = [];
    }
    const cwdCtx = cwd ? await resolveGitRepoContext(cwd).catch(() => null) : null;
    let updated = null;

    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = join(planStatusDir, name);
      try {
        const raw = await fs.readFile(file, "utf8");
        if (!raw || Buffer.byteLength(raw, "utf8") > MAX_PLAN_STATE_BYTES) continue;
        const planStore = normalizeRepoPlanStore(raw);
        if (!planStore) continue;
        const found = planStore.entries.find((e) => e.documentId === documentId);
        if (!found) continue;
        const matchesCwdRepo = cwdCtx && planStore.commonRepoId === cwdCtx.commonRepoId;
        const nextStore = upsertPlanEntry(
          planStore,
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
                : matchesCwdRepo && cwdCtx.branch && !cwdCtx.isDefaultBranch
                  ? false
                  : found.branch === null,
          },
          nowIso
        );
        await writeAtomicJson(planStatusDir, file, nextStore);
        updated = nextStore.entries.find((e) => e.documentId === documentId) || null;
      } catch {
        // Keep unreadable or unrelated stores intact.
      }
    }

    if (!updated && createIfMissing && cwd) {
      const created = await upsertRepoPlan(cwd, { ...patch, documentId }, { nowMs });
      updated = created?.entry ?? null;
    }
    return updated;
  }

  async function removePlanStatusByDocumentId(documentId) {
    if (!isDocumentId(documentId)) return 0;
    let names = [];
    try {
      names = await fs.readdir(planStatusDir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = join(planStatusDir, name);
      try {
        const raw = await fs.readFile(file, "utf8");
        if (!raw || Buffer.byteLength(raw, "utf8") > MAX_PLAN_STATE_BYTES) continue;
        const planStore = normalizeRepoPlanStore(raw);
        if (!planStore || !planStore.entries.some((e) => e.documentId === documentId)) continue;
        const nextStore = removePlanFromStore(planStore, documentId);
        await writeAtomicJson(planStatusDir, file, nextStore);
        removed += 1;
      } catch {
        // Keep unreadable files intact.
      }
    }
    return removed;
  }

  async function recordRepoPullRequests(startDir, { prUrls = [], prs = [], documentId = null } = {}, { nowMs = Date.now() } = {}) {
    const ctx = await resolveGitRepoContext(startDir);
    if (!ctx) return null;
    const currentStore = await readRepoPlanStore(ctx.commonGitDir);
    const nowIso = new Date(nowMs).toISOString();
    const nextStore = recordPrInStore(
      currentStore,
      {
        commonRepoId: ctx.commonRepoId,
        branch: ctx.branch,
        isDefaultBranch: ctx.isDefaultBranch,
        documentId,
        prUrls,
        prs,
      },
      nowIso
    );
    await writeAtomicJson(planStatusDir, planStatusFileFor(ctx.commonGitDir), nextStore);
    return { ctx, store: nextStore };
  }

  async function bumpRepoPrInvalidation(startDir, { nowMs = Date.now() } = {}) {
    const ctx = await resolveGitRepoContext(startDir);
    if (!ctx) return null;
    const currentStore = await readRepoPlanStore(ctx.commonGitDir);
    const nextStore = bumpPrInvalidationInStore(
      currentStore,
      { commonRepoId: ctx.commonRepoId },
      new Date(nowMs).toISOString()
    );
    await writeAtomicJson(planStatusDir, planStatusFileFor(ctx.commonGitDir), nextStore);
    return { ctx, store: nextStore };
  }

  async function saveBranchPlan({ cwd, documentId, title = "", updatedAt = "" } = {}) {
    if (!isDocumentId(documentId)) return null;
    const branchCtx = await resolveRepositoryBranch(cwd);
    if (!branchCtx) return null;
    if (!branchCtx.branch || branchCtx.isDefaultBranch) {
      // Never persist a cross-session PR-preview plan record keyed to the default branch.
      return {
        persisted: false,
        documentId,
        title: typeof title === "string" ? title.replace(/[\r\n\t]+/g, " ").trim() : "",
        repoTopLevel: branchCtx.repoTopLevel,
        branch: branchCtx.branch,
      };
    }
    const record = normalizePlanRecord({
      documentId,
      title,
      repoTopLevel: branchCtx.repoTopLevel,
      branch: branchCtx.branch,
      updatedAt: updatedAt || new Date().toISOString(),
    });
    const file = record ? planFileFor(record.repoTopLevel, record.branch) : null;
    if (!record || !file) return null;
    await writeAtomicJson(planDir, file, record);
    return { ...record, persisted: true };
  }

  async function loadBranchPlan(cwd, { nowMs = Date.now() } = {}) {
    const branchCtx = await resolveRepositoryBranch(cwd);
    if (!branchCtx || !branchCtx.branch || branchCtx.isDefaultBranch) return null;
    const file = planFileFor(branchCtx.repoTopLevel, branchCtx.branch);
    if (!file) return null;
    try {
      const parsed = normalizePlanRecord(JSON.parse(await fs.readFile(file, "utf8")));
      if (
        !parsed ||
        parsed.repoTopLevel !== branchCtx.repoTopLevel ||
        parsed.branch !== branchCtx.branch
      ) {
        return null;
      }
      if (!isPlanRecordFresh(parsed.updatedAt, BRANCH_PLAN_MAX_AGE_MS, nowMs)) {
        await fs.rm(file, { force: true }).catch(() => {});
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async function forgetBranchPlanByDocumentId(documentId) {
    if (!isDocumentId(documentId)) return 0;
    let names = [];
    try {
      names = await fs.readdir(planDir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = join(planDir, name);
      try {
        const parsed = normalizePlanRecord(JSON.parse(await fs.readFile(file, "utf8")));
        if (parsed && parsed.documentId === documentId) {
          await fs.rm(file, { force: true });
          removed += 1;
        }
      } catch {
        // Keep unreadable or non-matching entries intact.
      }
    }
    return removed;
  }

  return {
    keyDir,
    verdictDir,
    planDir,
    planStatusDir,
    loadListener,
    saveListener,
    listListeners,
    retireListener,
    retireListenerByKeyId,
    loadVerdict,
    saveVerdict,
    findRepositoryRoot,
    readArchitecturePointer,
    readArchitecturePointerDetailed,
    resolveGitRepoContext,
    resolveRepositoryBranch,
    readRepoPlanStore,
    readRepoPlanView,
    upsertRepoPlan,
    updatePlanByDocumentId,
    removePlanStatusByDocumentId,
    recordRepoPullRequests,
    bumpRepoPrInvalidation,
    saveBranchPlan,
    loadBranchPlan,
    forgetBranchPlanByDocumentId,
  };
}
