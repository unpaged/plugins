#!/usr/bin/env node
// Shared trigger, coalescing, locking, clean-checkout, and follow-up pipeline
// for hands-off automatic architecture updates across Claude Code and Antigravity.
//
// CLI verbs:
//   node auto-architecture-sync.mjs check [path] [--immediate] [--owner <name>] [--prepare-only]
//   node auto-architecture-sync.mjs enable [path] [--by <name>]
//   node auto-architecture-sync.mjs disable [path]
//   node auto-architecture-sync.mjs status [path]
//   node auto-architecture-sync.mjs sweep

import { access, readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_COALESCE_MS,
  EXTEND_COALESCE_MS,
  MAX_COALESCE_MS,
  POINTER_RELATIVE,
  classifyBackgroundError,
  computeCoalesceWindow,
  computeTransientRetryAt,
  decideUpdateStrategy,
  defaultSharedState,
  evaluateLiveCanvasSync,
  extractDocumentVerdict,
  isRetryBackoffActive,
  localTodayIso,
  parsePointerFile,
} from "./auto-architecture-core.mjs";
import {
  acquireCanvasLock,
  consumeFollowUp,
  isProcessAlive,
  mirrorLegacyGeminiVerdict,
  queueFollowUp,
  readCanvasLock,
  readSharedState,
  refreshCanvasLock,
  releaseCanvasLock,
  setAutoUpdatePreference,
  sweepStaleLockedSessions,
  updateSharedState,
} from "./auto-architecture-store.mjs";
import {
  computeDeterministicDiff,
  createCleanCheckout,
  isCommitAncestor,
  quietRemoteFetch,
  runGit,
  sweepOrphanWorktrees,
} from "./auto-architecture-git.mjs";
import { createTwoStageWorker } from "./auto-architecture-worker.mjs";

const MAX_POINTER_BYTES = 256 * 1024;
const HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_FOLLOW_UPS = 3;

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
  if (!immediate && isRetryBackoffActive(state.error, nowMs)) {
    return {
      ok: true,
      outcome: "backoff_waiting",
      documentId,
      repoRoot,
      retryAfter: state.error.retryAfter,
      state,
    };
  }

  const fetched = await quietFetchFn(repoRoot, { gitRunner, skipRemote: skipRemoteFetch });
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
    if (state.pending) {
      await updateSharedState(
        documentId,
        (cur) => ({ ...cur, pending: null, defaultBranch: fetched.branchName || cur.defaultBranch }),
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
  let result;

  try {
    heartbeatTimer = setInterval(() => {
      void refreshCanvasLock(documentId, lockToken, {}, { homeDir, now, pid }).catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);
    if (typeof heartbeatTimer.unref === "function") {
      heartbeatTimer.unref();
    }

    // Re-read shared state after acquiring lock in case another process finished right before us.
    const freshState =
      (await readSharedState(documentId, { homeDir })) ??
      defaultSharedState(documentId, { title: pointer.title || basename(repoRoot) });

    if (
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
        const liveRes = await fetchLiveCanvas(documentId);
        if (liveRes && liveRes.error) {
          throw liveRes.error;
        }
        liveCanvasDoc = liveRes?.document ?? liveRes ?? null;
        liveVerdict = liveCanvasDoc ? extractDocumentVerdict(documentId, liveCanvasDoc) : null;
      }

      if (liveVerdict?.commit) {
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
              error: null,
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

        const hasDateNote = liveCanvasDoc ? Boolean(liveVerdict) : Boolean(baseCommit);
        const strategyDecision = decideUpdateStrategy({
          baseCommit,
          baseIsAncestorOfTarget: diff.baseIsAncestorOfTarget,
          sameCommit: diff.sameCommit,
          changedFiles: diff.changedFiles,
          totalChangedLines: diff.totalChangedLines,
          hasDateNote,
        });

        if (strategyDecision.strategy === "already_current" || strategyDecision.strategy === "skip_trivial") {
          const today = localTodayIso(now());
          const existingVerdict = liveVerdict || freshState.verdict;
          const nextVerdict = existingVerdict
            ? {
                ...existingVerdict,
                commit: shortTarget,
                checkedAt: today,
                reportedAt: new Date(now()).toISOString(),
              }
            : {
                state: "current",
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
              error: null,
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
            } else {
              const workerResult = await runWorker({
                documentId,
                repoRoot,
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
                updateStage: async (stage) => {
                  await refreshCanvasLock(documentId, lockToken, { stage }, { homeDir, now, pid });
                },
              });

              if (workerResult?.error) {
                throw workerResult.error;
              }

              const today = localTodayIso(now());
              const reportedVerdict = workerResult?.verdict
                ? {
                    ...workerResult.verdict,
                    title: workerResult.verdict.title || pointer.title || freshState.title || basename(repoRoot),
                    reportedAt: new Date(now()).toISOString(),
                  }
                : {
                    state: "current",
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
                  error: null,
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
          } finally {
            await checkout.cleanup();
          }
        }
      }
    }
  } catch (err) {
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
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    await releaseCanvasLock(documentId, lockToken, { homeDir }).catch(() => {});
  }

  // Task 6: Immediate follow-up on lock release if default branch moved while we held the lock.
  const followUp = await consumeFollowUp(documentId, { homeDir, pid });
  if (
    followUp &&
    followUp.targetCommit !== targetCommit &&
    _followUpDepth < MAX_FOLLOW_UPS &&
    result?.outcome !== "actionable_error"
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
    else if (arg === "--owner" || arg === "--by") {
      flags.owner = argv[++i] || "plugin";
    } else if (arg === "--runner") {
      flags.runner = argv[++i] || "auto";
    } else if (!arg.startsWith("-")) {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

async function runCli() {
  const [verb, ...rest] = process.argv.slice(2);
  const { positionals, flags } = parseCliFlags(rest);
  const target = resolve(positionals[0] || process.cwd());

  switch (verb) {
    case "check": {
      const runWorker = flags.prepareOnly
        ? null
        : createTwoStageWorker({ runtime: flags.runner || "auto" });
      const res = await runAutoArchitectureSync(target, {
        owner: flags.owner || "cli",
        immediate: Boolean(flags.immediate),
        retryActionable: Boolean(flags.retry),
        skipRemoteFetch: Boolean(flags.skipRemote),
        runWorker,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return res.ok ? 0 : 1;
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
      const saved = await setAutoUpdatePreference(pointer.documentId, {
        enabled: true,
        consentedBy: flags.owner || "cli",
        title: pointer.title || basename(repoRoot),
        clearError: true,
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
        "usage: auto-architecture-sync.mjs check [path] [--immediate] [--owner <name>] [--retry] | enable [path] | disable [path] | status [path] | sweep\n"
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
