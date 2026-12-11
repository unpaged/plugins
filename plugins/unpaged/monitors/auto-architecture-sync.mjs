#!/usr/bin/env node
// Shared trigger, coalescing, locking, clean-checkout, and follow-up pipeline
// for hands-off automatic architecture updates across Claude Code and Antigravity.
//
// CLI verbs:
//   node auto-architecture-sync.mjs check [path] [--immediate] [--owner <name>] [--runner <name>] [--retry] [--prepare-only]
//   node auto-architecture-sync.mjs check-detached [path] [--immediate] [--owner <name>] [--runner <name>] [--retry]
//   node auto-architecture-sync.mjs enable [path] [--by <name>] [--commit <sha>] [--merge-base <sha>] [--checked-at <day>] [--state <state>] [--behind-since <day>] [--title <title>] [--legacy-style]
//   node auto-architecture-sync.mjs disable [path]
//   node auto-architecture-sync.mjs record-verdict [path] --state <state> [--commit <sha>] [--merge-base <sha>] [--checked-at <day>] [--behind-since <day>] [--title <title>] [--legacy-style] [--clear-error]
//   node auto-architecture-sync.mjs status [path]
//   node auto-architecture-sync.mjs sweep

import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { mkdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_COALESCE_MS,
  EXTEND_COALESCE_MS,
  FETCH_TIMEOUT_BACKOFF_MS,
  MAX_COALESCE_MS,
  POINTER_RELATIVE,
  VERDICT_STATES,
  classifyBackgroundError,
  computeCoalesceWindow,
  computeTransientRetryAt,
  decideUpdateStrategy,
  defaultSharedState,
  evaluateLiveCanvasSync,
  extractDocumentVerdict,
  isPeerClaimFresh,
  isRetryBackoffActive,
  localTodayIso,
  parsePointerFile,
  validCommit,
  validDay,
} from "./auto-architecture-core.mjs";
import {
  acquireCanvasLock,
  acquireFetchLock,
  consumeFollowUp,
  getOrCreateMachineId,
  isProcessAlive,
  mirrorLegacyGeminiVerdict,
  queueFollowUp,
  readCanvasLock,
  readSharedState,
  recordManualVerdict,
  refreshCanvasLock,
  releaseCanvasLock,
  releaseFetchLock,
  setAutoUpdatePreference,
  sharedArchitecturePaths,
  sweepStaleLockedSessions,
  updateSharedState,
} from "./auto-architecture-store.mjs";
import {
  computeDeterministicDiff,
  createCleanCheckout,
  hardenWindowsCurrentDirectoryLookup,
  isCommitAncestor,
  isPartialSparseClone,
  quietRemoteFetch,
  resolveFullCommit,
  resolveMergeBaseWithDefault,
  runGit,
  sweepOrphanWorktrees,
  withSafeWindowsSpawnEnv,
} from "./auto-architecture-git.mjs";
import { createLiveCanvasFetcher } from "./auto-architecture-mcp.mjs";
import { createTwoStageWorker } from "./auto-architecture-worker.mjs";

const SELF_PATH = fileURLToPath(import.meta.url);

const MAX_POINTER_BYTES = 256 * 1024;
const HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_FOLLOW_UPS = 3;

export const MIN_NODE_MAJOR = 22;

export function parseNodeMajorVersion(version = process.versions.node) {
  const match = String(version || "").trim().match(/^v?(\d+)/);
  return match ? Number(match[1]) : 0;
}

export function checkNodeRuntimeSupport({
  nodeVersion = process.versions.node,
  hasAbortSignalAny = typeof AbortSignal?.any === "function",
} = {}) {
  const major = parseNodeMajorVersion(nodeVersion);
  if (major >= MIN_NODE_MAJOR && hasAbortSignalAny) {
    return { ok: true, major, nodeVersion: String(nodeVersion || "") };
  }
  const cleanVersion = String(nodeVersion || "unknown").replace(/^v/, "");
  return {
    ok: false,
    major,
    nodeVersion: cleanVersion,
    message: `Auto-update needs Node.js ${MIN_NODE_MAJOR} or newer on PATH (found v${cleanVersion}).`,
  };
}

function combineAbortSignals(externalSignal, controller) {
  if (!externalSignal) {
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (typeof AbortSignal?.any === "function") {
    return { signal: AbortSignal.any([externalSignal, controller.signal]), cleanup: () => {} };
  }
  if (externalSignal.aborted) {
    if (!controller.signal.aborted) controller.abort(externalSignal.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onExternalAbort = () => {
    if (!controller.signal.aborted) controller.abort(externalSignal.reason);
  };
  externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => externalSignal.removeEventListener("abort", onExternalAbort),
  };
}

export async function findGitRoot(startDir) {
  if (typeof startDir !== "string" || !startDir.trim()) return null;
  let folder = resolve(startDir);
  for (let depth = 0; depth < 64; depth++) {
    try {
      await access(join(folder, ".git"));
      return folder;
    } catch {
      // Keep walking up.
    }
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
  return null;
}

export async function readRepoPointer(repoRoot) {
  try {
    const raw = await readFile(join(repoRoot, POINTER_RELATIVE), "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_POINTER_BYTES) return null;
    return parsePointerFile(raw);
  } catch {
    return null;
  }
}

async function isCommitAlreadyCovered(repoRoot, candidateCommit, targetCommit, { gitRunner = runGit } = {}) {
  if (!candidateCommit || !targetCommit) return false;
  if (
    candidateCommit === targetCommit ||
    targetCommit.startsWith(candidateCommit) ||
    candidateCommit.startsWith(targetCommit)
  ) {
    return true;
  }
  return isCommitAncestor(repoRoot, targetCommit, candidateCommit, { gitRunner });
}

/**
 * Runs one full Phase 1 (+ injected Phase 2 worker) auto-architecture check for
 * a repository. Handles opt-in gating, quiet remote fetch, 2–3 minute commit
 * coalescing, shared local locking, immediate follow-up on lock release, live
 * canvas short-circuiting, deterministic skip filtering, and clean temporary
 * detached worktree isolation.
 */
export async function runAutoArchitectureSync(
  targetPath,
  {
    homeDir = homedir(),
    owner = "plugin",
    immediate = false,
    ignoreOptIn = false,
    retryActionable = false,
    forceTempWorktree = false,
    skipRemoteFetch = false,
    coalesceMs = DEFAULT_COALESCE_MS,
    extendMs = EXTEND_COALESCE_MS,
    maxCoalesceMs = MAX_COALESCE_MS,
    now = () => Date.now(),
    pid = process.pid,
    isPidAlive = isProcessAlive,
    gitRunner = runGit,
    quietFetchFn = quietRemoteFetch,
    fetchLiveCanvas = null,
    runWorker = null,
    signal = null,
    heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
    optOutCheckIntervalMs = 2_000,
    _followUpDepth = 0,
  } = {}
) {
  if (_followUpDepth === 0) {
    await sweepOrphanWorktrees({ homeDir, now, isPidAlive, gitRunner }).catch(() => {});
    await sweepStaleLockedSessions({ homeDir, now }).catch(() => {});
  }

  const repoRoot = await findGitRoot(targetPath);
  if (!repoRoot) {
    return { ok: true, outcome: "not_a_git_repo" };
  }
  const pointer = await readRepoPointer(repoRoot);
  if (!pointer) {
    return { ok: true, outcome: "no_pointer", repoRoot };
  }

  const documentId = pointer.documentId;
  const state =
    (await readSharedState(documentId, { homeDir })) ??
    defaultSharedState(documentId, { title: pointer.title || basename(repoRoot) });

  if (!ignoreOptIn && !state.autoUpdate) {
    return { ok: true, outcome: "auto_update_off", documentId, repoRoot, state };
  }

  const nowMs = now();
  if (!retryActionable && state.error?.kind === "actionable") {
    return { ok: true, outcome: "paused_actionable_error", documentId, repoRoot, error: state.error, state };
  }
  const fetchBackoffActive =
    !immediate &&
    state.error?.code === "git_fetch_timeout" &&
    isRetryBackoffActive(state.error, nowMs);
  if (!immediate && !fetchBackoffActive && isRetryBackoffActive(state.error, nowMs)) {
    return {
      ok: true,
      outcome: "backoff_waiting",
      documentId,
      repoRoot,
      retryAfter: state.error.retryAfter,
      state,
    };
  }

  // In a blobless/partial sparse clone (e.g. `scalar clone`), stop before any
  // fetch, diff, or full temp checkout so we never download blobs outside the
  // engineer's sparse cone into their repository.
  if (await isPartialSparseClone(repoRoot, { gitRunner })) {
    const classified = classifyBackgroundError({ code: "partial_sparse_clone", source: "git" });
    const errorRecord = {
      kind: classified.kind,
      code: classified.code,
      message: classified.message,
      at: new Date(now()).toISOString(),
      retryAfter: null,
      consecutiveFailures: 1,
    };
    await updateSharedState(
      documentId,
      (cur) => ({
        ...cur,
        lastOutcome: "attention_needed",
        lastSummary: classified.message,
        error: errorRecord,
        pending: null,
      }),
      { homeDir, now, pid }
    ).catch(() => {});
    return {
      ok: false,
      outcome: "actionable_error",
      documentId,
      repoRoot,
      error: errorRecord,
    };
  }

  let fetched;
  if (skipRemoteFetch || fetchBackoffActive) {
    fetched = await quietFetchFn(repoRoot, { gitRunner, skipRemote: true });
  } else {
    const fetchLock = await acquireFetchLock(documentId, {
      owner,
      repoRoot,
      pid,
      homeDir,
      now,
      isPidAlive,
    });
    if (fetchLock.acquired) {
      try {
        fetched = await quietFetchFn(repoRoot, { gitRunner, skipRemote: false });
      } finally {
        await releaseFetchLock(documentId, fetchLock.lock.token, { homeDir }).catch(() => {});
      }
    } else {
      // Another live process is already fetching this repository; skip duplicate
      // remote download and proceed with the local refs.
      fetched = await quietFetchFn(repoRoot, { gitRunner, skipRemote: true });
    }
  }

  const keepSkippedFetchBackoff = (curError) =>
    !fetched.fetched && curError?.code === "git_fetch_timeout" ? curError : null;

  if (fetched.fetchTimedOut) {
    const prevFailures = state.error?.kind === "transient" ? state.error.consecutiveFailures : 0;
    const consecutiveFailures = prevFailures + 1;
    const errorRecord = {
      kind: "transient",
      code: "git_fetch_timeout",
      message: "Background git fetch timed out",
      at: new Date(now()).toISOString(),
      retryAfter: computeTransientRetryAt(consecutiveFailures, now(), FETCH_TIMEOUT_BACKOFF_MS),
      consecutiveFailures,
    };
    await updateSharedState(
      documentId,
      (cur) => ({
        ...cur,
        lastOutcome: "transient_retry",
        lastSummary: errorRecord.message,
        error: errorRecord,
      }),
      { homeDir, now, pid }
    ).catch(() => {});
    return {
      ok: false,
      outcome: "transient_error",
      documentId,
      repoRoot,
      fetched,
      error: errorRecord,
    };
  }
  if (!fetched.ok || !fetched.targetCommit) {
    return {
      ok: true,
      outcome: fetched.offlineOrAuthSkipped ? "offline_skipped" : "no_default_branch",
      documentId,
      repoRoot,
      fetched,
    };
  }

  const targetCommit = fetched.targetCommit;
  const shortTarget = fetched.shortTargetCommit || targetCommit.slice(0, 7);

  // Local short-circuit: already checked or verdict already covers targetCommit.
  const locallyCovered =
    (await isCommitAlreadyCovered(repoRoot, state.lastCheckedDefaultCommit, targetCommit, { gitRunner })) ||
    (await isCommitAlreadyCovered(repoRoot, state.verdict?.commit, targetCommit, { gitRunner }));
  if (locallyCovered) {
    if (state.pending || (fetched.fetched && state.error?.code === "git_fetch_timeout")) {
      await updateSharedState(
        documentId,
        (cur) => ({
          ...cur,
          pending: null,
          error: keepSkippedFetchBackoff(cur.error),
          defaultBranch: fetched.branchName || cur.defaultBranch,
        }),
        { homeDir, now, pid }
      );
    }
    return { ok: true, outcome: "already_up_to_date", zeroAiCost: true, documentId, repoRoot, targetCommit };
  }

  // If another tool/worktree already holds the shared lock for this canvas,
  // mirror the locked state and queue an immediate follow-up when a newer commit landed.
  const activeLock = await readCanvasLock(documentId, { homeDir, now, isPidAlive });
  if (activeLock.locked && activeLock.lock) {
    let followUpQueued = false;
    if (activeLock.lock.targetCommit !== targetCommit) {
      await queueFollowUp(
        documentId,
        { targetCommit, repoRoot, requestedBy: owner },
        { homeDir, now, pid }
      );
      followUpQueued = true;
    }
    return {
      ok: true,
      outcome: "locked",
      documentId,
      repoRoot,
      targetCommit,
      lock: activeLock.lock,
      followUpQueued,
    };
  }

  // Coalescing window (2–3 minutes) unless immediate (e.g. follow-up or explicit trigger).
  const coalesced = computeCoalesceWindow({
    existingPending: state.pending,
    targetCommit,
    repoRoot,
    nowMs,
    coalesceMs: immediate ? 0 : coalesceMs,
    extendMs: immediate ? 0 : extendMs,
    maxMs: immediate ? 0 : maxCoalesceMs,
  });

  await updateSharedState(
    documentId,
    (cur) => ({
      ...cur,
      title: pointer.title || cur.title || basename(repoRoot),
      defaultBranch: fetched.branchName || cur.defaultBranch,
      lastSeenDefaultCommit: targetCommit,
      pending: coalesced.pending,
    }),
    { homeDir, now, pid }
  );

  if (!immediate && !coalesced.readyToRun) {
    return {
      ok: true,
      outcome: "coalescing",
      documentId,
      repoRoot,
      targetCommit,
      readyAt: coalesced.pending?.readyAt ?? null,
      waitMs: coalesced.waitMs,
      commitCount: coalesced.pending?.commitCount ?? 1,
    };
  }

  // Shared local lock across Claude Code, Antigravity, and multiple worktrees.
  const lockAttempt = await acquireCanvasLock(documentId, {
    owner,
    repoRoot,
    targetCommit,
    stage: "preparing",
    pid,
    homeDir,
    now,
    isPidAlive,
  });
  if (!lockAttempt.acquired) {
    let followUpQueued = false;
    if (lockAttempt.lock && lockAttempt.lock.targetCommit !== targetCommit) {
      await queueFollowUp(
        documentId,
        { targetCommit, repoRoot, requestedBy: owner },
        { homeDir, now, pid }
      );
      followUpQueued = true;
    }
    return {
      ok: true,
      outcome: "locked",
      documentId,
      repoRoot,
      targetCommit,
      lock: lockAttempt.lock,
      followUpQueued,
    };
  }

  const lockToken = lockAttempt.lock.token;
  let heartbeatTimer = null;
  let optOutTimer = null;
  let runAbortController = null;
  let cleanupCombinedSignal = () => {};
  let stoppedByOptOut = false;
  let result;

  async function checkStillOptedIn() {
    if (ignoreOptIn) return true;
    const latest = await readSharedState(documentId, { homeDir }).catch(() => null);
    if (latest && latest.autoUpdate === false) {
      stoppedByOptOut = true;
      if (runAbortController && !runAbortController.signal.aborted) {
        runAbortController.abort(new Error("Auto-update turned off"));
      }
      return false;
    }
    return true;
  }

  async function recordStoppedByOptOut() {
    const stoppedSummary = "Stopped · Auto-update turned off";
    await updateSharedState(
      documentId,
      (cur) => ({
        ...cur,
        lastOutcome: "stopped",
        lastSummary: stoppedSummary,
        pending: cur.autoUpdate ? cur.pending : null,
      }),
      { homeDir, now, pid }
    ).catch(() => {});
    return {
      ok: true,
      outcome: "stopped",
      documentId,
      repoRoot,
      targetCommit,
      summary: stoppedSummary,
    };
  }

  try {
    runAbortController = new AbortController();
    const combinedSignal = combineAbortSignals(signal, runAbortController);
    const workerSignal = combinedSignal.signal;
    cleanupCombinedSignal = combinedSignal.cleanup;

    heartbeatTimer = setInterval(() => {
      void (async () => {
        if (!(await checkStillOptedIn())) return;
        await refreshCanvasLock(documentId, lockToken, {}, { homeDir, now, pid });
      })().catch(() => {});
    }, heartbeatIntervalMs);
    if (typeof heartbeatTimer.unref === "function") {
      heartbeatTimer.unref();
    }
    if (!ignoreOptIn && optOutCheckIntervalMs > 0 && optOutCheckIntervalMs < heartbeatIntervalMs) {
      optOutTimer = setInterval(() => {
        void checkStillOptedIn().catch(() => {});
      }, optOutCheckIntervalMs);
      if (typeof optOutTimer.unref === "function") {
        optOutTimer.unref();
      }
    }

    // Re-read shared state after acquiring lock in case another process finished or turned Auto-update off right before us.
    const freshState =
      (await readSharedState(documentId, { homeDir })) ??
      defaultSharedState(documentId, { title: pointer.title || basename(repoRoot) });
    const machineId = await getOrCreateMachineId({ homeDir });

    if (!ignoreOptIn && !freshState.autoUpdate) {
      stoppedByOptOut = true;
      result = await recordStoppedByOptOut();
    } else if (
      (await isCommitAlreadyCovered(repoRoot, freshState.lastCheckedDefaultCommit, targetCommit, { gitRunner })) ||
      (await isCommitAlreadyCovered(repoRoot, freshState.verdict?.commit, targetCommit, { gitRunner }))
    ) {
      await updateSharedState(
        documentId,
        (cur) => ({ ...cur, pending: cur.pending?.targetCommit === targetCommit ? null : cur.pending }),
        { homeDir, now, pid }
      );
      result = { ok: true, outcome: "already_up_to_date", zeroAiCost: true, documentId, repoRoot, targetCommit };
    } else {
      // Task 8: Read the live Unpaged canvas commit note before launching any AI worker.
      let liveCanvasDoc = null;
      let liveVerdict = null;
      if (typeof fetchLiveCanvas === "function") {
        let liveRes;
        try {
          liveRes = await fetchLiveCanvas(documentId);
        } catch (fetchErr) {
          if (fetchErr && typeof fetchErr === "object" && !fetchErr.source) {
            fetchErr.source = "unpaged_mcp";
          }
          throw fetchErr;
        }
        if (liveRes && liveRes.error) {
          const err = liveRes.error instanceof Error ? liveRes.error : new Error(String(liveRes.error));
          if (!err.source) err.source = "unpaged_mcp";
          throw err;
        }
        liveCanvasDoc = liveRes?.document ?? liveRes ?? null;
        liveVerdict = liveCanvasDoc ? extractDocumentVerdict(documentId, liveCanvasDoc) : null;
      }

      if (isPeerClaimFresh(liveVerdict?.updatingClaim, now(), { ownMachineId: machineId })) {
        const peerSummary =
          liveVerdict.updatingClaim.machineId === "manual"
            ? `A manual update is updating this canvas (${liveVerdict.updatingClaim.targetCommit}) · will re-check later`
            : `Another machine is updating this canvas (${liveVerdict.updatingClaim.targetCommit}) · will re-check later`;
        await updateSharedState(
          documentId,
          (cur) => ({
            ...cur,
            title: liveVerdict.title || pointer.title || cur.title || basename(repoRoot),
            defaultBranch: fetched.branchName || cur.defaultBranch,
            lastOutcome: "peer_updating",
            lastSummary: peerSummary,
          }),
          { homeDir, now, pid }
        );
        result = {
          ok: true,
          outcome: "peer_updating",
          zeroAiCost: true,
          documentId,
          repoRoot,
          targetCommit,
          peerClaim: liveVerdict.updatingClaim,
        };
      }

      if (!result && liveVerdict?.commit) {
        const covered = await isCommitAlreadyCovered(repoRoot, liveVerdict.commit, targetCommit, { gitRunner });
        const syncEval = evaluateLiveCanvasSync({
          liveVerdict,
          targetCommit,
          isTargetCovered: covered,
        });
        if (syncEval.alreadySynced) {
          const settledVerdict = {
            ...liveVerdict,
            title: liveVerdict.title || pointer.title || freshState.title || basename(repoRoot),
            reportedAt: new Date(now()).toISOString(),
          };
          await updateSharedState(
            documentId,
            (cur) => ({
              ...cur,
              title: settledVerdict.title,
              defaultBranch: fetched.branchName || cur.defaultBranch,
              lastSeenDefaultCommit: targetCommit,
              lastCheckedDefaultCommit: targetCommit,
              lastCheckedAt: new Date(now()).toISOString(),
              lastOutcome: "teammate_synced",
              lastSummary: `Already updated on canvas (${liveVerdict.commit}) · skipped at 0 usage`,
              verdict: settledVerdict,
              pending: cur.pending?.targetCommit === targetCommit ? null : cur.pending,
              error: keepSkippedFetchBackoff(cur.error),
            }),
            { homeDir, now, pid }
          );
          await mirrorLegacyGeminiVerdict(documentId, settledVerdict, {
            homeDir,
            now,
            pid,
            title: settledVerdict.title,
          });
          result = {
            ok: true,
            outcome: "teammate_synced",
            zeroAiCost: true,
            documentId,
            repoRoot,
            targetCommit,
            verdict: settledVerdict,
          };
        }
      }

      if (!result) {
        // Task 4: Compute deterministic commit log & filtered diff before any AI call.
        const baseCommit = liveVerdict?.commit ?? freshState.verdict?.commit ?? freshState.lastCheckedDefaultCommit;
        const baseMergeBase = liveVerdict?.mergeBase ?? freshState.verdict?.mergeBase ?? null;
        const diff = await computeDeterministicDiff(
          repoRoot,
          {
            baseCommit,
            baseMergeBase,
            targetCommit,
            skipPatterns: pointer.skip,
          },
          { gitRunner }
        );

        const liveCanvasKnown = liveCanvasDoc !== null;
        const hasDateNote = liveCanvasKnown ? Boolean(liveVerdict) : Boolean(baseCommit);
        const strategyDecision = decideUpdateStrategy({
          baseCommit,
          baseIsAncestorOfTarget: diff.baseIsAncestorOfTarget,
          sameCommit: diff.sameCommit,
          changedFiles: diff.changedFiles,
          totalChangedLines: diff.totalChangedLines,
          hasDateNote,
          liveCanvasKnown,
        });

        if (strategyDecision.strategy === "already_current" || strategyDecision.strategy === "skip_trivial") {
          const today = localTodayIso(now());
          const existingVerdict = liveVerdict || freshState.verdict;
          const preservedLegacyStyle =
            liveVerdict?.legacyStyle ?? freshState.verdict?.legacyStyle ?? false;
          const nextVerdict = existingVerdict
            ? {
                ...existingVerdict,
                legacyStyle: existingVerdict.legacyStyle ?? preservedLegacyStyle,
                commit: shortTarget,
                checkedAt: today,
                reportedAt: new Date(now()).toISOString(),
              }
            : {
                state: "current",
                legacyStyle: preservedLegacyStyle,
                title: pointer.title || freshState.title || basename(repoRoot),
                checkedAt: today,
                commit: shortTarget,
                mergeBase: shortTarget,
                behindSince: null,
                reportedAt: new Date(now()).toISOString(),
              };
          const outcome = strategyDecision.strategy === "already_current" ? "already_up_to_date" : "skipped_trivial";
          const summary =
            outcome === "skipped_trivial"
              ? `Changed only skipped files (${shortTarget}) · 0 usage`
              : `Already up to date at ${shortTarget}`;
          await updateSharedState(
            documentId,
            (cur) => ({
              ...cur,
              title: pointer.title || cur.title || basename(repoRoot),
              defaultBranch: fetched.branchName || cur.defaultBranch,
              lastSeenDefaultCommit: targetCommit,
              lastCheckedDefaultCommit: targetCommit,
              lastCheckedAt: new Date(now()).toISOString(),
              lastOutcome: outcome,
              lastSummary: summary,
              verdict: nextVerdict,
              pending: cur.pending?.targetCommit === targetCommit ? null : cur.pending,
              error: keepSkippedFetchBackoff(cur.error),
            }),
            { homeDir, now, pid }
          );
          await mirrorLegacyGeminiVerdict(documentId, nextVerdict, {
            homeDir,
            now,
            pid,
            title: nextVerdict.title,
          });
          result = {
            ok: true,
            outcome,
            zeroAiCost: true,
            documentId,
            repoRoot,
            targetCommit,
            shortTargetCommit: shortTarget,
            commits: diff.commits,
            verdict: nextVerdict,
          };
        } else {
          // Task 7: Prepare clean detached temporary worktree when on another branch or dirty.
          const checkout = await createCleanCheckout(repoRoot, targetCommit, {
            documentId,
            homeDir,
            forceTempWorktree,
            pid,
            now,
            gitRunner,
          });
          try {
            const initialStage = strategyDecision.strategy === "stage2_full_fallback" ? "stage2" : "stage1";
            await refreshCanvasLock(documentId, lockToken, { stage: initialStage, targetCommit }, { homeDir, now, pid });

            if (typeof runWorker !== "function") {
              result = {
                ok: true,
                outcome: "prepared",
                documentId,
                repoRoot,
                targetCommit,
                shortTargetCommit: shortTarget,
                strategy: strategyDecision.strategy,
                strategyReason: strategyDecision.reason,
                checkoutPath: checkout.path,
                usedTempWorktree: checkout.isTemp,
                diff,
              };
            } else if (!(await checkStillOptedIn())) {
              result = await recordStoppedByOptOut();
            } else {
              const workerResult = await runWorker({
                documentId,
                repoRoot,
                machineId,
                worktreePath: checkout.path,
                usedTempWorktree: checkout.isTemp,
                pointer,
                defaultBranch: fetched.branchName,
                targetCommit,
                shortTargetCommit: shortTarget,
                diff,
                strategy: strategyDecision.strategy,
                strategyReason: strategyDecision.reason,
                liveCanvasDoc,
                liveVerdict,
                signal: workerSignal,
                isOptedIn: checkStillOptedIn,
                computeDiffFromBase: async (discoveredBase, discoveredMergeBase = null) => {
                  const alreadyCovered = await isCommitAlreadyCovered(repoRoot, discoveredBase, targetCommit, {
                    gitRunner,
                  });
                  if (alreadyCovered) {
                    return {
                      alreadyCovered: true,
                      diff,
                      strategyDecision: { strategy: "already_current", reason: "same_commit" },
                    };
                  }
                  const computedDiff = await computeDeterministicDiff(
                    repoRoot,
                    {
                      baseCommit: discoveredBase,
                      baseMergeBase: discoveredMergeBase,
                      targetCommit,
                      skipPatterns: pointer.skip,
                    },
                    { gitRunner }
                  );
                  const computedStrategy = decideUpdateStrategy({
                    baseCommit: discoveredBase,
                    baseIsAncestorOfTarget: computedDiff.baseIsAncestorOfTarget,
                    sameCommit: computedDiff.sameCommit,
                    changedFiles: computedDiff.changedFiles,
                    totalChangedLines: computedDiff.totalChangedLines,
                    hasDateNote: true,
                    liveCanvasKnown: true,
                  });
                  return {
                    alreadyCovered: false,
                    diff: computedDiff,
                    strategyDecision: computedStrategy,
                  };
                },
                updateStage: async (stage) => {
                  await refreshCanvasLock(documentId, lockToken, { stage }, { homeDir, now, pid });
                },
              });

              if (workerResult?.outcome === "stopped" || stoppedByOptOut) {
                result = await recordStoppedByOptOut();
              } else if (workerResult?.error) {
                throw workerResult.error;
              } else if (workerResult?.outcome === "peer_updating") {
                const peerSummary =
                  workerResult.summary || "Another machine is currently updating this canvas · will re-check later";
                await updateSharedState(
                  documentId,
                  (cur) => ({
                    ...cur,
                    title: pointer.title || cur.title || basename(repoRoot),
                    defaultBranch: fetched.branchName || cur.defaultBranch,
                    lastOutcome: "peer_updating",
                    lastSummary: peerSummary,
                  }),
                  { homeDir, now, pid }
                );
                result = {
                  ok: true,
                  outcome: "peer_updating",
                  documentId,
                  repoRoot,
                  targetCommit,
                  shortTargetCommit: shortTarget,
                  usedTempWorktree: checkout.isTemp,
                  summary: peerSummary,
                  workerResult,
                };
              } else {
                const today = localTodayIso(now());
                const inheritedLegacyStyle =
                  workerResult?.verdict?.legacyStyle ??
                  liveVerdict?.legacyStyle ??
                  freshState.verdict?.legacyStyle ??
                  false;
                const reportedVerdict = workerResult?.verdict
                  ? {
                      ...workerResult.verdict,
                      legacyStyle: inheritedLegacyStyle,
                      title: workerResult.verdict.title || pointer.title || freshState.title || basename(repoRoot),
                      reportedAt: new Date(now()).toISOString(),
                    }
                  : {
                      state: "current",
                      legacyStyle: inheritedLegacyStyle,
                      title: pointer.title || freshState.title || basename(repoRoot),
                      checkedAt: today,
                      commit: shortTarget,
                      mergeBase: shortTarget,
                      behindSince: null,
                      reportedAt: new Date(now()).toISOString(),
                    };

                const outcome = workerResult?.outcome || "updated";
                const summary = workerResult?.summary || `Checked at ${shortTarget}`;
                await updateSharedState(
                  documentId,
                  (cur) => ({
                    ...cur,
                    title: reportedVerdict.title,
                    defaultBranch: fetched.branchName || cur.defaultBranch,
                    lastSeenDefaultCommit: targetCommit,
                    lastCheckedDefaultCommit: targetCommit,
                    lastCheckedAt: new Date(now()).toISOString(),
                    lastOutcome: outcome,
                    lastSummary: summary,
                    verdict: reportedVerdict,
                    pending: cur.pending?.targetCommit === targetCommit ? null : cur.pending,
                    error: keepSkippedFetchBackoff(cur.error),
                  }),
                  { homeDir, now, pid }
                );
                await mirrorLegacyGeminiVerdict(documentId, reportedVerdict, {
                  homeDir,
                  now,
                  pid,
                  title: reportedVerdict.title,
                });

                result = {
                  ok: true,
                  outcome,
                  documentId,
                  repoRoot,
                  targetCommit,
                  shortTargetCommit: shortTarget,
                  usedTempWorktree: checkout.isTemp,
                  summary,
                  verdict: reportedVerdict,
                  workerResult,
                };
              }
            }
          } finally {
            await checkout.cleanup();
          }
        }
      }
    }
  } catch (err) {
    if (stoppedByOptOut || !(await checkStillOptedIn())) {
      result = await recordStoppedByOptOut();
    } else {
      const classified = classifyBackgroundError(err);
      const prevFailures = state.error?.kind === "transient" ? state.error.consecutiveFailures : 0;
      const consecutiveFailures = classified.kind === "transient" ? prevFailures + 1 : 1;
      const errorRecord = {
        kind: classified.kind,
        code: classified.code,
        message: classified.message,
        at: new Date(now()).toISOString(),
        retryAfter: classified.kind === "transient" ? computeTransientRetryAt(consecutiveFailures, now()) : null,
        consecutiveFailures,
      };
      await updateSharedState(
        documentId,
        (cur) => ({
          ...cur,
          lastOutcome: classified.kind === "actionable" ? "attention_needed" : "transient_retry",
          lastSummary: classified.message,
          error: errorRecord,
          pending: classified.kind === "actionable" ? null : cur.pending,
        }),
        { homeDir, now, pid }
      ).catch(() => {});

      result = {
        ok: false,
        outcome: classified.kind === "actionable" ? "actionable_error" : "transient_error",
        documentId,
        repoRoot,
        targetCommit,
        error: errorRecord,
      };
    }
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (optOutTimer) clearInterval(optOutTimer);
    cleanupCombinedSignal();
    await releaseCanvasLock(documentId, lockToken, { homeDir }).catch(() => {});
  }

  // Task 6: Immediate follow-up on lock release if default branch moved while we held the lock.
  const followUp = await consumeFollowUp(documentId, { homeDir, pid });
  if (
    followUp &&
    followUp.targetCommit !== targetCommit &&
    _followUpDepth < MAX_FOLLOW_UPS &&
    result?.outcome !== "actionable_error" &&
    result?.outcome !== "peer_updating" &&
    result?.outcome !== "stopped"
  ) {
    const followUpResult = await runAutoArchitectureSync(followUp.repoRoot || repoRoot, {
      homeDir,
      owner,
      immediate: true,
      ignoreOptIn,
      retryActionable,
      forceTempWorktree,
      skipRemoteFetch,
      coalesceMs,
      extendMs,
      maxCoalesceMs,
      now,
      pid,
      isPidAlive,
      gitRunner,
      quietFetchFn,
      fetchLiveCanvas,
      runWorker,
      signal,
      _followUpDepth: _followUpDepth + 1,
    });
    return {
      ...result,
      followUpRan: true,
      followUpResult,
    };
  }

  return result;
}

function parseCliFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--immediate") flags.immediate = true;
    else if (arg === "--prepare-only") flags.prepareOnly = true;
    else if (arg === "--retry") flags.retry = true;
    else if (arg === "--skip-remote") flags.skipRemote = true;
    else if (arg === "--clear-error") flags.clearError = true;
    else if (arg === "--legacy-style") flags.legacyStyle = true;
    else if (arg === "--owner" || arg === "--by") {
      flags.owner = argv[++i] || "plugin";
    } else if (arg === "--runner") {
      flags.runner = argv[++i] || "auto";
    } else if (arg === "--commit") {
      flags.commit = argv[++i] || "";
    } else if (arg === "--merge-base") {
      flags.mergeBase = argv[++i] || "";
    } else if (arg === "--checked-at") {
      flags.checkedAt = argv[++i] || "";
    } else if (arg === "--state") {
      flags.state = argv[++i] || "";
    } else if (arg === "--behind-since") {
      flags.behindSince = argv[++i] || "";
    } else if (arg === "--title") {
      flags.title = argv[++i] || "";
    } else if (!arg.startsWith("-")) {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

async function resolveSeedVerdict(repoRoot, pointer, flags) {
  const cleanCommit = validCommit(flags.commit);
  const cleanMergeBaseFlag = validCommit(flags.mergeBase);
  const cleanState = VERDICT_STATES.includes(flags.state) ? flags.state : cleanCommit ? "current" : null;
  if (!cleanState) return { verdict: null, fullCommit: null, defaultBranch: null };
  const checkedAt = validDay(flags.checkedAt) ?? localTodayIso();
  const behindSince = cleanState === "behind" ? (validDay(flags.behindSince) ?? checkedAt) : null;
  const baseInfo = cleanCommit
    ? await resolveMergeBaseWithDefault(repoRoot, cleanCommit).catch(() => null)
    : null;
  const resolvedFlagBase = cleanMergeBaseFlag
    ? await resolveFullCommit(repoRoot, cleanMergeBaseFlag).catch(() => cleanMergeBaseFlag)
    : null;
  const mergeBase = resolvedFlagBase || baseInfo?.mergeBase || null;
  const verdict = {
    state: cleanState,
    title: (typeof flags.title === "string" && flags.title.trim()) || pointer.title || basename(repoRoot),
    checkedAt,
    commit: cleanCommit,
    mergeBase,
    behindSince,
    legacyStyle: Boolean(flags.legacyStyle),
  };
  return {
    verdict,
    fullCommit: baseInfo?.isOnDefaultBranch ? baseInfo.fullCommit : null,
    defaultBranch: baseInfo?.defaultBranch ?? null,
  };
}

export function ensureNeutralSpawnCwd({ homeDir = homedir() } = {}) {
  const { rootDir } = sharedArchitecturePaths(homeDir);
  try {
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    return rootDir;
  } catch {
    return tmpdir();
  }
}

export function buildDetachedCheckSpawnOptions(
  _target,
  { env = process.env, homeDir = homedir(), platform = process.platform } = {}
) {
  return {
    cwd: ensureNeutralSpawnCwd({ homeDir }),
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: withSafeWindowsSpawnEnv(env, { platform }),
  };
}

async function runCli() {
  hardenWindowsCurrentDirectoryLookup();
  const [verb, ...rest] = process.argv.slice(2);
  if (verb === "enable" || verb === "check" || verb === "check-detached") {
    const runtime = checkNodeRuntimeSupport();
    if (!runtime.ok) {
      process.stderr.write(`${runtime.message}\n`);
      return 1;
    }
  }
  const { positionals, flags } = parseCliFlags(rest);
  const target = resolve(positionals[0] || process.cwd());

  switch (verb) {
    case "check-detached": {
      const forwarded = [SELF_PATH, "check", target];
      if (flags.owner) forwarded.push("--owner", flags.owner);
      if (flags.runner) forwarded.push("--runner", flags.runner);
      if (flags.immediate) forwarded.push("--immediate");
      if (flags.retry) forwarded.push("--retry");
      if (flags.skipRemote) forwarded.push("--skip-remote");
      if (flags.prepareOnly) forwarded.push("--prepare-only");
      const child = spawn(process.execPath, forwarded, buildDetachedCheckSpawnOptions(target));
      child.unref();
      process.stdout.write(`${JSON.stringify({ spawned: true, pid: child.pid ?? null })}\n`);
      return 0;
    }
    case "check": {
      const controller = new AbortController();
      const onSignal = () => {
        if (!controller.signal.aborted) controller.abort();
      };
      process.once("SIGTERM", onSignal);
      process.once("SIGINT", onSignal);
      try {
        const runWorker = flags.prepareOnly
          ? null
          : createTwoStageWorker({ runtime: flags.runner || "auto" });
        const res = await runAutoArchitectureSync(target, {
          owner: flags.owner || "cli",
          immediate: Boolean(flags.immediate),
          retryActionable: Boolean(flags.retry),
          skipRemoteFetch: Boolean(flags.skipRemote),
          fetchLiveCanvas: flags.prepareOnly ? null : createLiveCanvasFetcher(),
          runWorker,
          signal: controller.signal,
        });
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        return res.ok ? 0 : 1;
      } finally {
        process.removeListener("SIGTERM", onSignal);
        process.removeListener("SIGINT", onSignal);
      }
    }
    case "enable": {
      const repoRoot = await findGitRoot(target);
      if (!repoRoot) {
        process.stderr.write("auto-architecture-sync enable: not inside a git repository\n");
        return 1;
      }
      const pointer = await readRepoPointer(repoRoot);
      if (!pointer) {
        process.stderr.write(`auto-architecture-sync enable: missing ${POINTER_RELATIVE}\n`);
        return 1;
      }
      if (await isPartialSparseClone(repoRoot)) {
        process.stderr.write(
          "Auto-update needs a full clone (blobless sparse clones such as scalar clone or git clone --filter=blob:none --sparse are not supported).\n"
        );
        return 1;
      }
      const { verdict, fullCommit, defaultBranch } = await resolveSeedVerdict(repoRoot, pointer, flags);
      const saved = await setAutoUpdatePreference(pointer.documentId, {
        enabled: true,
        consentedBy: flags.owner || "cli",
        title: (typeof flags.title === "string" && flags.title.trim()) || pointer.title || basename(repoRoot),
        defaultBranch,
        clearError: true,
        verdict,
        lastCheckedDefaultCommit: verdict?.state === "current" ? fullCommit : null,
      });
      process.stdout.write(`${JSON.stringify(saved, null, 2)}\n`);
      return 0;
    }
    case "record-verdict": {
      const repoRoot = await findGitRoot(target);
      if (!repoRoot) {
        process.stderr.write("auto-architecture-sync record-verdict: not inside a git repository\n");
        return 1;
      }
      const pointer = await readRepoPointer(repoRoot);
      if (!pointer) {
        process.stderr.write(`auto-architecture-sync record-verdict: missing ${POINTER_RELATIVE}\n`);
        return 1;
      }
      const { verdict, fullCommit, defaultBranch } = await resolveSeedVerdict(repoRoot, pointer, flags);
      if (!verdict) {
        process.stderr.write("auto-architecture-sync record-verdict: valid --state is required\n");
        return 1;
      }
      const saved = await recordManualVerdict(pointer.documentId, verdict, {
        fullCommit: verdict.state === "current" ? fullCommit : null,
        defaultBranch,
        title: verdict.title,
        clearError: Boolean(flags.clearError),
      });
      process.stdout.write(`${JSON.stringify(saved, null, 2)}\n`);
      return 0;
    }
    case "disable": {
      const repoRoot = await findGitRoot(target);
      if (!repoRoot) {
        process.stderr.write("auto-architecture-sync disable: not inside a git repository\n");
        return 1;
      }
      const pointer = await readRepoPointer(repoRoot);
      if (!pointer) {
        process.stderr.write(`auto-architecture-sync disable: missing ${POINTER_RELATIVE}\n`);
        return 1;
      }
      const saved = await setAutoUpdatePreference(pointer.documentId, {
        enabled: false,
        title: pointer.title || basename(repoRoot),
      });
      process.stdout.write(`${JSON.stringify(saved, null, 2)}\n`);
      return 0;
    }
    case "status": {
      const repoRoot = await findGitRoot(target);
      if (!repoRoot) {
        process.stdout.write(`${JSON.stringify({ isGitRepo: false })}\n`);
        return 0;
      }
      const pointer = await readRepoPointer(repoRoot);
      if (!pointer) {
        process.stdout.write(`${JSON.stringify({ isGitRepo: true, repoRoot, pointer: null })}\n`);
        return 0;
      }
      const [state, lockState] = await Promise.all([
        readSharedState(pointer.documentId),
        readCanvasLock(pointer.documentId),
      ]);
      process.stdout.write(
        `${JSON.stringify(
          {
            isGitRepo: true,
            repoRoot,
            pointer,
            state: state ?? defaultSharedState(pointer.documentId, { title: pointer.title || basename(repoRoot) }),
            lock: lockState,
          },
          null,
          2
        )}\n`
      );
      return 0;
    }
    case "sweep": {
      const wt = await sweepOrphanWorktrees();
      const sessions = await sweepStaleLockedSessions();
      process.stdout.write(`${JSON.stringify({ sweptWorktrees: wt.swept, sweptSessions: sessions })}\n`);
      return 0;
    }
    default:
      process.stderr.write(
        "usage: auto-architecture-sync.mjs check|check-detached [path] [--immediate] [--owner <name>] [--runner <name>] [--retry] | enable [path] [--by <name>] [--commit <sha>] [--merge-base <sha>] [--legacy-style] | disable [path] | record-verdict [path] --state <state> [--commit <sha>] [--merge-base <sha>] [--legacy-style] [--clear-error] | status [path] | sweep\n"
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
      process.stderr.write(`auto-architecture-sync.mjs: ${error?.message || String(error)}\n`);
      process.exitCode = 1;
    });
}
