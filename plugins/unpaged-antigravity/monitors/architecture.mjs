#!/usr/bin/env node
// Local architecture-verdict and active-run store for the Unpaged Antigravity
// plugin. Provides both shared async functions (used by session-start.mjs and
// the sidecar server) and plain CLI verbs for the architecture skill:
//
//   node architecture.mjs status [path]
//   node architecture.mjs report [path]             (verdict JSON on stdin)
//   node architecture.mjs report-document [path] [filePath]
//   node architecture.mjs start-run <action> [path]
//   node architecture.mjs clear-run [path]
//
// Files live under ~/.gemini/unpaged/architecture/ (mode 0600, atomic
// tmp + rename) and never write inside the repository working tree.

import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  POINTER_RELATIVE,
  RUN_ACTIONS,
  RUN_DIR_RELATIVE,
  VERDICT_DIR_RELATIVE,
  VERIFIED_RUN_MAX_MS,
  actionPrompt,
  availableActions,
  boardUrlFor,
  describeStatus,
  isRunActive,
  isRunInOtherSession,
  lightColor,
  needsAttention,
  normalizeRunRecord,
  normalizeVerdict,
  parseArchitecturePointer,
  shownState,
  validConversationId,
  verdictFromDocument,
} from "./architecture-core.mjs";
import { isDocumentId } from "./listen-core.mjs";
import {
  extractDocumentVerdict,
  validCommit,
} from "./auto-architecture-core.mjs";
import {
  hardenWindowsCurrentDirectoryLookup,
  isPartialSparseClone,
  resolveMergeBaseWithDefault,
} from "./auto-architecture-git.mjs";
import {
  readCanvasLock,
  readSharedState,
  updateSharedState,
} from "./auto-architecture-store.mjs";
import { deriveRepoName } from "./plan-state-core.mjs";
import { resolveCommonGitDir, resolveGitDirPointer } from "./pr-preview-core.mjs";

hardenWindowsCurrentDirectoryLookup();

const MAX_POINTER_BYTES = 256 * 1024;
const MAX_VERDICT_BYTES = 64 * 1024;
const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;

function say(line) {
  process.stdout.write(`${line}\n`);
}

function readStdin() {
  return new Promise((resolvePromise) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      text += chunk;
    });
    process.stdin.on("end", () => resolvePromise(text));
    process.stdin.on("error", () => resolvePromise(text));
  });
}

export function canonicalPath(pathStr) {
  const resolved = resolve(String(pathStr || ""));
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function runKeyForRepo(repoRoot) {
  return createHash("sha256").update(canonicalPath(repoRoot)).digest("hex");
}

export function runKeyForCanvas(documentId) {
  return isDocumentId(documentId) ? `doc-${String(documentId).trim()}` : null;
}

async function readPointerBestEffort(repoRoot, fs) {
  if (!fs || typeof fs.readFile !== "function") return null;
  try {
    const rawPointer = await fs.readFile(join(repoRoot, POINTER_RELATIVE), "utf8");
    if (Buffer.byteLength(rawPointer, "utf8") > MAX_POINTER_BYTES) return null;
    return parseArchitecturePointer(rawPointer);
  } catch {
    return null;
  }
}

async function removeRunFileIfOwned(
  filePath,
  { fs, expectedConversationId = null, expectedStartedAt = null } = {}
) {
  if (!fs || typeof fs.rm !== "function") return false;
  const cleanExpected = validConversationId(expectedConversationId);
  const cleanStartedAt = typeof expectedStartedAt === "string" && expectedStartedAt.trim() ? expectedStartedAt.trim() : null;
  if ((cleanExpected || cleanStartedAt) && typeof fs.readFile === "function") {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      if (Buffer.byteLength(raw, "utf8") <= MAX_VERDICT_BYTES) {
        const parsed = normalizeRunRecord(raw);
        if (cleanExpected && parsed && parsed.conversationId !== cleanExpected) {
          return false;
        }
        if (cleanStartedAt && parsed && parsed.startedAt !== cleanStartedAt) {
          return false;
        }
      }
    } catch (error) {
      if (error?.code === "ENOENT") return false;
    }
  }
  await fs.rm(filePath, { force: true }).catch(() => {});
  return true;
}

async function removeStaleRepoRunFiles(
  runDir,
  repoRoot,
  { fs, maxStartedAtMs = null, expectedConversationId = null } = {}
) {
  if (
    !fs ||
    typeof fs.readdir !== "function" ||
    typeof fs.readFile !== "function" ||
    typeof fs.rm !== "function"
  ) {
    return false;
  }
  let entries;
  try {
    entries = await fs.readdir(runDir);
  } catch {
    return false;
  }
  const canonicalRoot = canonicalPath(repoRoot);
  let removedAny = false;
  for (const name of entries) {
    if (typeof name !== "string" || !name.endsWith(".json")) continue;
    const filePath = join(runDir, name);
    let raw;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch {
      continue;
    }
    if (Buffer.byteLength(raw, "utf8") > MAX_VERDICT_BYTES) continue;
    const parsed = normalizeRunRecord(raw);
    if (!parsed || canonicalPath(parsed.repoRoot) !== canonicalRoot) continue;
    if (maxStartedAtMs !== null) {
      const startedMs = Date.parse(parsed.startedAt);
      if (!Number.isFinite(startedMs) || startedMs > maxStartedAtMs) continue;
    }
    const removed = await removeRunFileIfOwned(filePath, {
      fs,
      expectedConversationId,
      expectedStartedAt: parsed.startedAt,
    });
    if (removed) removedAny = true;
  }
  return removedAny;
}

async function readActiveRunForRepo({
  runDir,
  pointer,
  repoRoot,
  verdict,
  nowMs,
  fs,
  checkRunLiveness = null,
}) {
  const keys = [];
  const canvasKey = pointer ? runKeyForCanvas(pointer.documentId) : null;
  if (canvasKey) keys.push(canvasKey);
  keys.push(runKeyForRepo(repoRoot));
  for (const key of keys) {
    const filePath = join(runDir, `${key}.json`);
    let rawRun;
    try {
      rawRun = await fs.readFile(filePath, "utf8");
    } catch {
      continue;
    }
    if (Buffer.byteLength(rawRun, "utf8") > MAX_VERDICT_BYTES) continue;
    const parsedRun = normalizeRunRecord(rawRun);
    if (!parsedRun) continue;
    const startedMs = Date.parse(parsedRun.startedAt);
    if (!Number.isFinite(startedMs) || nowMs - startedMs >= VERIFIED_RUN_MAX_MS) continue;
    if (verdict?.reportedAt) {
      const reportedMs = Date.parse(verdict.reportedAt);
      if (Number.isFinite(reportedMs) && reportedMs > startedMs) continue;
    }
    let liveness = null;
    if (typeof checkRunLiveness === "function" && parsedRun.conversationId) {
      try {
        const probed = await checkRunLiveness(parsedRun);
        if (probed === "running" || probed === "ended") {
          liveness = probed;
        }
      } catch {
        liveness = null;
      }
    }
    if (liveness === "ended") {
      await removeRunFileIfOwned(filePath, {
        fs,
        expectedConversationId: parsedRun.conversationId,
        expectedStartedAt: parsedRun.startedAt,
      });
      continue;
    }
    if (isRunActive(parsedRun, verdict, nowMs, { liveness })) {
      return { activeRun: parsedRun, liveness };
    }
  }
  return { activeRun: null, liveness: null };
}

export async function findRepositoryRoot(startDir, fs = { access }) {
  if (typeof startDir !== "string" || !startDir.trim()) return null;
  let folder = resolve(startDir);
  for (let depth = 0; depth < 64; depth++) {
    try {
      await fs.access(join(folder, ".git"));
      return folder;
    } catch {
      // Keep walking upward until the root directory.
    }
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
  return null;
}

async function writeAtomicJson(rootDir, targetDir, filePath, value, { fs, pid }) {
  await fs.mkdir(rootDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${pid}-${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tmp, filePath);
}

function pathsFor(homeDir) {
  const unpagedRoot = join(homeDir, ".gemini", "unpaged");
  const verdictDir = join(homeDir, VERDICT_DIR_RELATIVE);
  const runDir = join(homeDir, RUN_DIR_RELATIVE);
  return { unpagedRoot, verdictDir, runDir };
}

async function resolveRepoDisplayName(repoRoot, fs) {
  if (!fs || typeof fs.readFile !== "function") {
    return basename(repoRoot);
  }
  try {
    const dotGitRaw = await fs.readFile(join(repoRoot, ".git"), "utf8");
    const gitDir = resolveGitDirPointer(dotGitRaw, repoRoot);
    if (gitDir) {
      try {
        const commonRaw = await fs.readFile(join(gitDir, "commondir"), "utf8");
        const resolvedCommon = resolveCommonGitDir(commonRaw, gitDir);
        if (resolvedCommon) {
          const derived = deriveRepoName(repoRoot, canonicalPath(resolvedCommon));
          if (derived) return derived;
        }
      } catch {
        // Submodule or synthetic gitdir without commondir: fall back to repoRoot basename.
      }
    }
  } catch {
    // Standard .git directory (EISDIR) or unreadable pointer: fall back to repoRoot basename.
  }
  return basename(repoRoot);
}

export async function readRepositoryStatus(
  targetPath,
  {
    homeDir = homedir(),
    fs = { access, readFile, rm },
    now = () => Date.now(),
    conversationId = null,
    checkRunLiveness = null,
  } = {}
) {
  const nowMs = now();
  const repoRoot = await findRepositoryRoot(targetPath, fs);
  if (!repoRoot) {
    return {
      isGitRepo: false,
      repoRoot: null,
      repoName: null,
      documentId: null,
      title: null,
      boardUrl: null,
      pointer: null,
      pointerInvalid: false,
      verdict: null,
      activeRun: null,
      auto: null,
      shown: "none",
      color: "gray",
      headline: "Not a git repository",
      detail: "Open a git repository to track its architecture document.",
      needsAttention: false,
      actions: [],
    };
  }

  const repoName = await resolveRepoDisplayName(repoRoot, fs);
  const { verdictDir, runDir } = pathsFor(homeDir);
  let pointer = null;
  let pointerInvalid = false;

  try {
    const rawPointer = await fs.readFile(join(repoRoot, POINTER_RELATIVE), "utf8");
    if (Buffer.byteLength(rawPointer, "utf8") > MAX_POINTER_BYTES) {
      pointerInvalid = true;
    } else {
      pointer = parseArchitecturePointer(rawPointer);
      if (!pointer) pointerInvalid = true;
    }
  } catch (error) {
    if (!error || error.code !== "ENOENT") {
      pointerInvalid = true;
    }
  }

  let verdict = null;
  let auto = null;
  if (pointer) {
    try {
      const rawVerdict = await fs.readFile(join(verdictDir, `${pointer.documentId}.json`), "utf8");
      if (Buffer.byteLength(rawVerdict, "utf8") <= MAX_VERDICT_BYTES) {
        verdict = normalizeVerdict(rawVerdict, pointer.documentId);
      }
    } catch {
      verdict = null;
    }

    const [sharedState, lockState] = await Promise.all([
      readSharedState(pointer.documentId, { homeDir }).catch(() => null),
      readCanvasLock(pointer.documentId, { homeDir, now }).catch(() => ({ locked: false, lock: null })),
    ]);

    if (sharedState?.verdict) {
      const sharedVerdict = normalizeVerdict(sharedState.verdict, pointer.documentId);
      if (sharedVerdict) {
        const legacyMs = verdict?.reportedAt ? Date.parse(verdict.reportedAt) : -1;
        const sharedMs = sharedVerdict.reportedAt ? Date.parse(sharedVerdict.reportedAt) : -1;
        if (!verdict || sharedMs >= legacyMs) {
          verdict = sharedVerdict;
        }
      }
    }

    auto = {
      autoUpdate: Boolean(sharedState?.autoUpdate),
      consented: Boolean(sharedState?.consentedAt),
      consentedAt: sharedState?.consentedAt ?? null,
      defaultBranch: sharedState?.defaultBranch || "main",
      running: Boolean(lockState?.locked),
      owner: lockState?.locked ? (lockState.lock?.owner ?? null) : null,
      stage: lockState?.locked ? (lockState.lock?.stage ?? null) : null,
      lastCheckedAt: sharedState?.lastCheckedAt ?? null,
      lastOutcome: sharedState?.lastOutcome ?? null,
      lastSummary: sharedState?.lastSummary ?? null,
      error: sharedState?.error?.kind === "actionable" ? sharedState.error : null,
    };
  }

  const { activeRun, liveness: activeRunLiveness } = await readActiveRunForRepo({
    runDir,
    pointer,
    repoRoot,
    verdict,
    nowMs,
    fs,
    checkRunLiveness,
  });
  const activeRunInOtherSession = activeRun
    ? isRunInOtherSession(
        { ...activeRun, repoRoot: canonicalPath(activeRun.repoRoot) },
        { repoRoot: canonicalPath(repoRoot), conversationId }
      )
    : false;

  const shown = shownState(pointer, verdict, activeRun, nowMs, auto, { liveness: activeRunLiveness });
  const title = verdict?.title || pointer?.title || repoName;
  const statusObj = {
    isGitRepo: true,
    repoRoot,
    repoName,
    documentId: pointer?.documentId ?? null,
    title,
    boardUrl: boardUrlFor(pointer?.documentId),
    pointer,
    pointerInvalid,
    verdict,
    legacyStyle: Boolean(verdict?.legacyStyle),
    activeRun,
    activeRunInOtherSession,
    auto,
    shown,
    color: lightColor(shown),
    needsAttention: needsAttention(shown),
    actions: availableActions(shown),
  };
  const described = describeStatus(statusObj, nowMs);
  return { ...statusObj, ...described };
}

export async function saveVerdictForRepo(
  targetPath,
  rawVerdict,
  {
    homeDir = homedir(),
    fs = { access, mkdir, readdir, readFile, rename, rm, writeFile },
    now = () => Date.now(),
    pid = process.pid,
    enableAuto = false,
    consentedBy = "create",
    clearError = true,
    mergeBase = null,
  } = {}
) {
  const repoRoot = await findRepositoryRoot(targetPath, fs);
  if (!repoRoot) {
    return { ok: false, error: "not inside a git repository" };
  }
  let pointerRaw;
  try {
    pointerRaw = await fs.readFile(join(repoRoot, POINTER_RELATIVE), "utf8");
  } catch {
    return { ok: false, error: `missing ${POINTER_RELATIVE}; write the pointer file before reporting` };
  }
  const pointer = parseArchitecturePointer(pointerRaw);
  if (!pointer) {
    return { ok: false, error: `invalid ${POINTER_RELATIVE}; expected valid documentId` };
  }
  const normalized = normalizeVerdict(rawVerdict, pointer.documentId);
  if (!normalized) {
    return {
      ok: false,
      error: `invalid verdict JSON or documentId mismatch (expected ${pointer.documentId})`,
    };
  }
  const saved = {
    ...normalized,
    title: normalized.title || pointer.title || (await resolveRepoDisplayName(repoRoot, fs)),
    reportedAt: new Date(now()).toISOString(),
  };
  const { unpagedRoot, verdictDir, runDir } = pathsFor(homeDir);
  await writeAtomicJson(unpagedRoot, verdictDir, join(verdictDir, `${pointer.documentId}.json`), saved, {
    fs,
    pid,
  });
  await fs.rm(join(runDir, `${runKeyForCanvas(pointer.documentId)}.json`), { force: true }).catch(() => {});
  await fs.rm(join(runDir, `${runKeyForRepo(repoRoot)}.json`), { force: true }).catch(() => {});
  await removeStaleRepoRunFiles(runDir, repoRoot, {
    fs,
    maxStartedAtMs: Date.parse(saved.reportedAt),
  });

  const baseInfo = saved.commit
    ? await resolveMergeBaseWithDefault(repoRoot, saved.commit).catch(() => null)
    : null;
  let parsedRawVerdict = rawVerdict;
  if (typeof rawVerdict === "string") {
    try {
      parsedRawVerdict = JSON.parse(rawVerdict);
    } catch {
      parsedRawVerdict = null;
    }
  }
  const rawMergeBase =
    parsedRawVerdict && typeof parsedRawVerdict === "object" && !Array.isArray(parsedRawVerdict)
      ? parsedRawVerdict.mergeBase
      : null;
  const resolvedMergeBase = validCommit(mergeBase) || validCommit(rawMergeBase) || baseInfo?.mergeBase || null;

  const canEnableAuto = enableAuto && !(await isPartialSparseClone(repoRoot).catch(() => false));

  // Mirror manual verdicts (and Create's automatic Auto-update opt-in) into
  // ~/.unpaged/architecture/repos/<documentId>.json so Claude Code and
  // Antigravity share the exact same state.
  await updateSharedState(
    pointer.documentId,
    (current) => {
      const nowIso = new Date(now()).toISOString();
      const clearManualRecovery = clearError && saved.state !== "lost";
      const next = {
        ...current,
        title: saved.title || current.title,
        defaultBranch: baseInfo?.defaultBranch || current.defaultBranch,
        verdict: {
          ...saved,
          mergeBase: resolvedMergeBase,
        },
        lastCheckedAt: nowIso,
        error: clearManualRecovery ? null : current.error,
        lastOutcome: clearManualRecovery ? null : current.lastOutcome,
        lastSummary: clearManualRecovery ? null : current.lastSummary,
      };
      if (saved.state === "current" && baseInfo?.isOnDefaultBranch && baseInfo.fullCommit) {
        next.lastCheckedDefaultCommit = baseInfo.fullCommit;
        next.lastSeenDefaultCommit = baseInfo.fullCommit;
      }
      if (canEnableAuto) {
        next.autoUpdate = true;
        next.consentedAt = current.consentedAt || nowIso;
        next.consentedBy = current.consentedBy || consentedBy;
        next.error = null;
      }
      return next;
    },
    { homeDir, now, pid, defaults: { title: saved.title, defaultBranch: baseInfo?.defaultBranch || null } }
  ).catch(() => {});

  return { ok: true, verdict: saved, repoRoot, autoEnabled: Boolean(canEnableAuto) };
}

export async function saveVerdictFromDocumentForRepo(
  targetPath,
  rawDocument,
  {
    homeDir = homedir(),
    fs = { access, mkdir, readFile, rename, rm, writeFile },
    now = () => Date.now(),
    pid = process.pid,
  } = {}
) {
  const repoRoot = await findRepositoryRoot(targetPath, fs);
  if (!repoRoot) {
    return { ok: false, error: "not inside a git repository" };
  }
  let pointerRaw;
  try {
    pointerRaw = await fs.readFile(join(repoRoot, POINTER_RELATIVE), "utf8");
  } catch {
    return { ok: false, error: `missing ${POINTER_RELATIVE}; write the pointer file before reporting` };
  }
  const pointer = parseArchitecturePointer(pointerRaw);
  if (!pointer) {
    return { ok: false, error: `invalid ${POINTER_RELATIVE}; expected valid documentId` };
  }
  let parsed;
  if (typeof rawDocument === "string") {
    if (Buffer.byteLength(rawDocument, "utf8") > MAX_DOCUMENT_BYTES) {
      return { ok: false, error: `document payload exceeds ${MAX_DOCUMENT_BYTES} bytes` };
    }
    try {
      parsed = JSON.parse(rawDocument);
    } catch {
      return { ok: false, error: "invalid document JSON" };
    }
  } else {
    parsed = rawDocument;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "invalid document JSON" };
  }
  if (typeof parsed.id === "string" && parsed.id.trim() && parsed.id.trim() !== pointer.documentId) {
    return { ok: false, error: `documentId mismatch (expected ${pointer.documentId})` };
  }
  const extracted = verdictFromDocument(pointer.documentId, parsed);
  if (!extracted) {
    await clearRunState(repoRoot, { homeDir, fs });
    return { ok: true, found: false, documentId: pointer.documentId, repoRoot };
  }
  const richExtracted = extractDocumentVerdict(pointer.documentId, parsed);
  const saved = await saveVerdictForRepo(repoRoot, extracted, {
    homeDir,
    fs,
    now,
    pid,
    clearError: false,
    mergeBase: richExtracted?.mergeBase ?? null,
  });
  if (!saved.ok) {
    return saved;
  }
  return { ok: true, found: true, verdict: saved.verdict, repoRoot };
}

export async function recordRunStart(
  targetPath,
  action,
  {
    homeDir = homedir(),
    fs = { access, mkdir, readFile, rename, rm, writeFile },
    now = () => Date.now(),
    pid = process.pid,
    conversationId = null,
    rejectIfRunning = false,
    checkRunLiveness = null,
  } = {}
) {
  const cleanAction = typeof action === "string" ? action.trim() : "";
  if (!RUN_ACTIONS.includes(cleanAction)) {
    return { ok: false, error: `invalid action: ${String(action)}` };
  }
  const repoRoot = await findRepositoryRoot(targetPath, fs);
  if (!repoRoot) {
    return { ok: false, error: "not inside a git repository" };
  }
  const cleanConversationId = validConversationId(conversationId);
  const before = await readRepositoryStatus(repoRoot, {
    homeDir,
    fs,
    now,
    conversationId: cleanConversationId,
    checkRunLiveness,
  });
  if (rejectIfRunning && before.shown === "comparing") {
    return {
      ok: false,
      alreadyRunning: true,
      status: before,
      error: "An architecture check or update is already running for this canvas.",
    };
  }
  const canonicalRoot = canonicalPath(repoRoot);
  const record = {
    action: cleanAction,
    repoRoot: canonicalRoot,
    startedAt: new Date(now()).toISOString(),
  };
  if (before.documentId) {
    record.documentId = before.documentId;
  }
  if (cleanConversationId) {
    record.conversationId = cleanConversationId;
  }
  const { unpagedRoot, runDir } = pathsFor(homeDir);
  const runKey = before.documentId ? runKeyForCanvas(before.documentId) : runKeyForRepo(canonicalRoot);
  await writeAtomicJson(unpagedRoot, runDir, join(runDir, `${runKey}.json`), record, {
    fs,
    pid,
  });
  const after = await readRepositoryStatus(repoRoot, {
    homeDir,
    fs,
    now,
    conversationId: cleanConversationId,
  });
  const prompt = actionPrompt(cleanAction, {
    repoName: before.repoName || basename(repoRoot),
    repoRoot: canonicalRoot,
    documentId: before.documentId,
  });
  return { ok: true, record, status: after, prompt };
}

export async function clearRunState(
  targetPath,
  {
    homeDir = homedir(),
    fs = { access, readdir, readFile, rm },
    conversationId = null,
  } = {}
) {
  const repoRoot = await findRepositoryRoot(targetPath, fs);
  if (!repoRoot) {
    return { ok: false, error: "not inside a git repository" };
  }
  const { runDir } = pathsFor(homeDir);
  const pointer = await readPointerBestEffort(repoRoot, fs);
  const keys = [];
  const canvasKey = pointer ? runKeyForCanvas(pointer.documentId) : null;
  if (canvasKey) keys.push(canvasKey);
  keys.push(runKeyForRepo(repoRoot));
  let cleared = false;
  for (const key of keys) {
    const removed = await removeRunFileIfOwned(join(runDir, `${key}.json`), {
      fs,
      expectedConversationId: conversationId,
    });
    if (removed) cleared = true;
  }
  const staleCleared = await removeStaleRepoRunFiles(runDir, repoRoot, {
    fs,
    expectedConversationId: conversationId,
  });
  if (staleCleared) cleared = true;
  return { ok: true, repoRoot, cleared };
}

async function runCli() {
  const [verb, first, second] = process.argv.slice(2);
  switch (verb) {
    case "status": {
      const target = resolve(first || process.cwd());
      const status = await readRepositoryStatus(target);
      say(JSON.stringify(status, null, 2));
      return 0;
    }
    case "report": {
      const rest = process.argv.slice(3);
      const enableAuto = rest.includes("--enable-auto");
      const targetArg = rest.find((a) => !a.startsWith("-"));
      const target = resolve(targetArg || process.cwd());
      const raw = await readStdin();
      const result = await saveVerdictForRepo(target, raw, { enableAuto });
      if (!result.ok) {
        process.stderr.write(`architecture.mjs report: ${result.error}\n`);
        return 1;
      }
      if (enableAuto) {
        const autoSuffix = result.autoEnabled
          ? " · auto on"
          : " · auto off (Auto-update needs a full clone; blobless sparse clones are not supported)";
        say(`reported ${result.verdict.state} ${result.verdict.documentId}${autoSuffix}`);
      } else {
        say(`reported ${result.verdict.state} ${result.verdict.documentId}`);
      }
      return 0;
    }
    case "report-document": {
      const target = resolve(first || process.cwd());
      let raw;
      if (second && second !== "-") {
        const docPath = resolve(second);
        let fileStat;
        try {
          fileStat = await stat(docPath);
        } catch (error) {
          process.stderr.write(`architecture.mjs report-document: ${error?.message || String(error)}\n`);
          return 1;
        }
        if (fileStat.size > MAX_DOCUMENT_BYTES) {
          process.stderr.write(`architecture.mjs report-document: file exceeds ${MAX_DOCUMENT_BYTES} bytes\n`);
          return 1;
        }
        raw = await readFile(docPath, "utf8");
      } else {
        raw = await readStdin();
      }
      const result = await saveVerdictFromDocumentForRepo(target, raw);
      if (!result.ok) {
        process.stderr.write(`architecture.mjs report-document: ${result.error}\n`);
        return 1;
      }
      if (!result.found) {
        say(`no-date-note ${result.documentId}`);
        return 0;
      }
      say(`reported ${result.verdict.state} ${result.verdict.documentId}`);
      return 0;
    }
    case "start-run": {
      const target = resolve(second || process.cwd());
      const result = await recordRunStart(target, first);
      if (!result.ok) {
        process.stderr.write(`architecture.mjs start-run: ${result.error}\n`);
        return 1;
      }
      say(`started ${result.record.action}`);
      return 0;
    }
    case "clear-run": {
      const target = resolve(first || process.cwd());
      const result = await clearRunState(target);
      if (!result.ok) {
        process.stderr.write(`architecture.mjs clear-run: ${result.error}\n`);
        return 1;
      }
      say("cleared");
      return 0;
    }
    default:
      process.stderr.write(
        "usage: architecture.mjs status [path] | report [path] | report-document [path] [filePath] | start-run <compare|update|create|redraw|sync> [path] | clear-run [path]\n"
      );
      return 1;
  }
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`architecture.mjs: ${error && error.message ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
