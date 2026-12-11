import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  evaluateLiveCanvasSync,
  extractDocumentVerdict,
  filterChangedFiles,
  filterSkipPatterns,
  isLockStale,
  isPeerClaimFresh,
  isRetryBackoffActive,
  matchesSkipPattern,
  parsePointerFile,
  parseUpdatingClaim,
  shouldTriggerCheckForCommand,
  validBranchName,
} from "./auto-architecture-core.mjs";
import {
  acquireCanvasLock,
  consumeFollowUp,
  getOrCreateMachineId,
  queueFollowUp,
  readCanvasLock,
  readSharedState,
  refreshCanvasLock,
  releaseCanvasLock,
  setAutoUpdatePreference,
  sharedArchitecturePaths,
} from "./auto-architecture-store.mjs";
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  buildGitSpawnSpec,
  createCleanCheckout,
  nonInteractiveGitEnv,
  quietRemoteFetch,
  resolveDefaultBranch,
  resolveGitExecutable,
  resolveTaskkillPath,
  sweepOrphanWorktrees,
} from "./auto-architecture-git.mjs";
import {
  buildDetachedCheckSpawnOptions,
  checkNodeRuntimeSupport,
  parseNodeMajorVersion,
  runAutoArchitectureSync,
} from "./auto-architecture-sync.mjs";
import { createLiveCanvasFetcher } from "./auto-architecture-mcp.mjs";

const DOC_1 = "21655eba-fa32-4a7d-8249-4ee28c8f1157";
const CORE_PATH = fileURLToPath(new URL("./auto-architecture-core.mjs", import.meta.url));
const SYNC_CLI_PATH = fileURLToPath(new URL("./auto-architecture-sync.mjs", import.meta.url));

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "unpaged-auto-arch-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Dev",
      GIT_AUTHOR_EMAIL: "dev@example.test",
      GIT_COMMITTER_NAME: "Test Dev",
      GIT_COMMITTER_EMAIL: "dev@example.test",
    },
  }).trim();
}

async function setupBareOriginAndClone(dir) {
  const originDir = join(dir, "origin.git");
  const seedDir = join(dir, "seed");
  const cloneDir = join(dir, "clone");
  await mkdir(originDir, { recursive: true });
  await mkdir(seedDir, { recursive: true });
  git(originDir, "init", "--bare", "--initial-branch=main");
  git(seedDir, "init", "-b", "main");
  await mkdir(join(seedDir, ".unpaged"), { recursive: true });
  await mkdir(join(seedDir, "src"), { recursive: true });
  await writeFile(
    join(seedDir, POINTER_RELATIVE),
    JSON.stringify({
      documentId: DOC_1,
      title: "demo-app",
      skip: ["**/*.spec.*", "**/package-lock.json", "**/dist/**"],
    }),
    "utf8"
  );
  await writeFile(join(seedDir, "src", "server.ts"), "export const v = 1;\n", "utf8");
  git(seedDir, "add", ".");
  git(seedDir, "commit", "-m", "initial architecture baseline");
  git(seedDir, "remote", "add", "origin", originDir);
  git(seedDir, "push", "-u", "origin", "main");
  const baseCommit = git(seedDir, "rev-parse", "HEAD");

  execFileSync("git", ["clone", "--quiet", originDir, cloneDir], { encoding: "utf8" });
  return { originDir, seedDir, cloneDir, baseCommit };
}

test("auto-architecture-core.mjs uses zero Node globals or node: imports", async () => {
  const src = await readFile(CORE_PATH, "utf8");
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.equal(/\bfrom\s+["']node:/.test(codeOnly), false);
  assert.equal(/\b(Buffer|process|setTimeout|setInterval)\b/.test(codeOnly), false);
});

test("pure pointer, branch, skip-pattern, and command trigger validation enforce strict shapes", () => {
  const parsed = parsePointerFile(
    JSON.stringify({
      documentId: DOC_1,
      title: "  shop-api  ",
      skip: ["**/*.spec.*", "dist/**", "bad;rm -rf /", "a b/*.ts"],
    })
  );
  assert.deepEqual(parsed.skip, ["**/*.spec.*", "dist/**"]);
  assert.deepEqual(parsed.rejectedSkip, ["bad;rm -rf /", "a b/*.ts"]);
  assert.equal(parsed.title, "shop-api");

  assert.equal(validBranchName("main"), "main");
  assert.equal(validBranchName("release/v2"), "release/v2");
  assert.equal(validBranchName("-flag"), null);
  assert.equal(validBranchName("a..b"), null);
  assert.equal(validBranchName("main;whoami"), null);

  assert.equal(matchesSkipPattern("app.spec.ts", "**/*.spec.*"), true);
  assert.equal(matchesSkipPattern("src/auth/login.spec.ts", "**/*.spec.*"), true);
  assert.equal(matchesSkipPattern("src/auth/login.ts", "**/*.spec.*"), false);
  assert.deepEqual(
    filterChangedFiles(["app.spec.ts", "src/a.test.js", "src/api.ts", "dist/out.js"], [
      "**/*.spec.*",
      "**/*.test.*",
      "**/dist/**",
    ]),
    ["src/api.ts"]
  );
  assert.deepEqual(filterSkipPatterns(["ok/*.ts", "$(id)"]).accepted, ["ok/*.ts"]);

  assert.equal(shouldTriggerCheckForCommand("git pull --rebase"), true);
  assert.equal(shouldTriggerCheckForCommand("gh pr merge 42 --merge"), true);
  assert.equal(shouldTriggerCheckForCommand("git -C /repo fetch origin"), true);
  assert.equal(shouldTriggerCheckForCommand("gh pr create --title 'feat'"), false);
  assert.equal(shouldTriggerCheckForCommand("gh pr create --dry-run"), false);
  assert.equal(shouldTriggerCheckForCommand("git status"), false);
});

test("computeCoalesceWindow bundles rapid commits within 2-3 minutes without starving", () => {
  const t0 = Date.parse("2026-11-28T10:00:00Z");
  const c1 = "1111111111111111111111111111111111111111";
  const c2 = "2222222222222222222222222222222222222222";
  const c3 = "3333333333333333333333333333333333333333";

  const w1 = computeCoalesceWindow({ targetCommit: c1, nowMs: t0 });
  assert.equal(w1.readyToRun, false);
  assert.equal(w1.waitMs, DEFAULT_COALESCE_MS);
  assert.equal(w1.pending.commitCount, 1);

  // Same commit 60s later does not reset timer.
  const w1Same = computeCoalesceWindow({ existingPending: w1.pending, targetCommit: c1, nowMs: t0 + 60_000 });
  assert.equal(w1Same.readyToRun, false);
  assert.equal(w1Same.pending.commitCount, 1);
  assert.equal(w1Same.pending.readyAt, w1.pending.readyAt);

  // Second commit at +40s extends window up to min(first+3m, now+2m).
  const w2 = computeCoalesceWindow({ existingPending: w1.pending, targetCommit: c2, nowMs: t0 + 40_000 });
  assert.equal(w2.readyToRun, false);
  assert.equal(w2.pending.commitCount, 2);
  assert.equal(Date.parse(w2.pending.readyAt), Math.min(t0 + MAX_COALESCE_MS, t0 + 40_000 + EXTEND_COALESCE_MS));

  // Third commit at +100s hits the 3-minute hard cap so continuous merges cannot starve forever.
  const w3 = computeCoalesceWindow({ existingPending: w2.pending, targetCommit: c3, nowMs: t0 + 100_000 });
  assert.equal(w3.readyToRun, false);
  assert.equal(w3.pending.commitCount, 3);
  assert.equal(Date.parse(w3.pending.readyAt), t0 + MAX_COALESCE_MS);

  // At t0 + 3 minutes, the bundled window is ready to run.
  const ready = computeCoalesceWindow({ existingPending: w3.pending, targetCommit: c3, nowMs: t0 + MAX_COALESCE_MS });
  assert.equal(ready.readyToRun, true);
  assert.equal(ready.pending.targetCommit, c3);
});

test("classifyBackgroundError separates transient retries from actionable attention states by error origin", () => {
  assert.equal(classifyBackgroundError({ source: "unpaged_mcp", status: 401, message: "Unauthorized" }).kind, "actionable");
  assert.equal(classifyBackgroundError({ source: "unpaged_mcp", status: 401, message: "Unauthorized" }).code, "auth_expired");
  assert.equal(classifyBackgroundError("HTTP 401 Unauthorized: token expired").code, "auth_expired");
  assert.equal(classifyBackgroundError("403 Forbidden: viewer cannot edit canvas").code, "access_denied");
  assert.equal(classifyBackgroundError("404 Document not found").code, "canvas_deleted");

  // Model API, git, and filesystem errors MUST NEVER be misclassified as Unpaged errors!
  const claudeOAuth401 = classifyBackgroundError(
    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired"}}'
  );
  assert.equal(claudeOAuth401.kind, "transient");
  assert.equal(claudeOAuth401.code, "worker_failed");

  const modelApiTagged = classifyBackgroundError({
    source: "model_api",
    apiErrorStatus: 401,
    apiErrorType: "authentication_error",
    message: "401 Unauthorized: OAuth token has expired",
  });
  assert.equal(modelApiTagged.kind, "transient");
  assert.equal(modelApiTagged.code, "worker_failed");

  const gitDoesNotExist = classifyBackgroundError(
    "git worktree add failed: fatal: '/tmp/wt/demo' does not exist"
  );
  assert.equal(gitDoesNotExist.kind, "transient");
  assert.equal(gitDoesNotExist.code, "worker_failed");

  const fsEacces = classifyBackgroundError(
    "EACCES: permission denied, mkdir '/home/dev/.unpaged/architecture/worktrees'"
  );
  assert.equal(fsEacces.kind, "transient");
  assert.equal(fsEacces.code, "worker_failed");

  const rateLimit = classifyBackgroundError("429 Too Many Requests: rate limit exceeded");
  assert.equal(rateLimit.kind, "transient");
  assert.equal(rateLimit.code, "rate_limited");
  const offline = classifyBackgroundError("getaddrinfo ENOTFOUND mcp.unpaged.io");
  assert.equal(offline.kind, "transient");
  assert.equal(offline.code, "offline");

  const t0 = Date.parse("2026-11-28T10:00:00Z");
  const retry1 = computeTransientRetryAt(1, t0);
  const retry2 = computeTransientRetryAt(2, t0);
  assert.ok(Date.parse(retry2) > Date.parse(retry1));
  assert.equal(isRetryBackoffActive({ kind: "transient", retryAfter: retry1 }, t0 + 1000), true);
  assert.equal(isRetryBackoffActive({ kind: "transient", retryAfter: retry1 }, Date.parse(retry1)), false);
});

test("decideUpdateStrategy and live-canvas sync handle trivial, incremental, large, and rewritten history", () => {
  assert.equal(
    decideUpdateStrategy({ baseCommit: "aaaaaaa", baseIsAncestorOfTarget: true, changedFiles: [] }).strategy,
    "skip_trivial"
  );
  assert.equal(
    decideUpdateStrategy({
      baseCommit: "aaaaaaa",
      baseIsAncestorOfTarget: true,
      changedFiles: ["src/a.ts"],
      totalChangedLines: 20,
    }).strategy,
    "stage1_diff"
  );
  assert.equal(
    decideUpdateStrategy({ baseCommit: "aaaaaaa", baseIsAncestorOfTarget: false, changedFiles: [] }).strategy,
    "stage2_full_fallback"
  );
  assert.equal(
    decideUpdateStrategy({
      baseCommit: "aaaaaaa",
      baseIsAncestorOfTarget: true,
      changedFiles: Array.from({ length: 100 }, (_, i) => `src/f${i}.ts`),
      totalChangedLines: 500,
    }).strategy,
    "stage2_full_fallback"
  );

  const liveVerdict = extractDocumentVerdict(DOC_1, {
    id: DOC_1,
    title: "demo",
    rootNodeId: "r",
    nodes: [
      {
        id: "r",
        elements: [
          { properties: { text: "**Checked:** 2026-11-28" } },
          { properties: { text: "compared at 8f3a1c2 (base 3d19a0e) on 2026-11-28" } },
        ],
      },
    ],
  });
  assert.equal(liveVerdict.commit, "8f3a1c2");
  assert.equal(liveVerdict.mergeBase, "3d19a0e");
  assert.equal(liveVerdict.legacyStyle, true);
  assert.equal(
    extractDocumentVerdict(DOC_1, {
      id: DOC_1,
      title: "warm",
      rootNodeId: "r",
      nodes: [{ id: "r", backgroundColor: "#f6efe3", elements: [{ properties: { text: "**Checked:** 2026-11-28" } }] }],
    })?.legacyStyle,
    false
  );
  assert.equal(
    evaluateLiveCanvasSync({ liveVerdict, targetCommit: "8f3a1c2999999999999999999999999999999999" }).alreadySynced,
    true
  );
  assert.equal(
    evaluateLiveCanvasSync({ liveVerdict, targetCommit: "deadbeef00000000000000000000000000000000", isTargetCovered: true })
      .alreadySynced,
    true
  );
});

test("shared lock enforces single owner across concurrent racers, recovers stale locks, and honors token ownership", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const t0 = Date.parse("2026-11-28T10:00:00Z");

    // 5 concurrent racers: exactly one acquires.
    const attempts = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        acquireCanvasLock(DOC_1, {
          owner: i % 2 === 0 ? "claude-code" : "antigravity",
          repoRoot: `/repo/wt-${i}`,
          targetCommit: "aaaaaaa",
          homeDir,
          now: () => t0,
          pid: process.pid,
        })
      )
    );
    const winners = attempts.filter((a) => a.acquired);
    assert.equal(winners.length, 1);

    const { locksDir } = sharedArchitecturePaths(homeDir);
    if (process.platform !== "win32") {
      const st = await stat(join(locksDir, `${DOC_1}.json`));
      assert.equal(st.mode & 0o777, 0o600);
    }

    // Wrong token cannot refresh or release.
    assert.equal(await refreshCanvasLock(DOC_1, "00000000deadbeef", { stage: "stage2" }, { homeDir }), null);
    assert.equal(await releaseCanvasLock(DOC_1, "00000000deadbeef", { homeDir }), false);

    // Dead PID makes lock stale -> next caller recovers it atomically.
    const deadCheck = await readCanvasLock(DOC_1, { homeDir, now: () => t0 + 1000, isPidAlive: () => false });
    assert.equal(deadCheck.locked, false);
    assert.equal(deadCheck.stale, true);
    assert.equal(isLockStale(winners[0].lock, { nowMs: t0 + 1000, isPidAlive: () => false }), true);

    const recovered = await acquireCanvasLock(DOC_1, {
      owner: "antigravity",
      repoRoot: "/repo/wt-b",
      targetCommit: "bbbbbbb",
      homeDir,
      now: () => t0 + 5000,
      pid: process.pid,
      isPidAlive: () => false,
    });
    assert.equal(recovered.acquired, true);
    assert.equal(recovered.recoveredStale, true);

    // Follow-up queue consumes atomically once.
    await queueFollowUp(DOC_1, { targetCommit: "ccccccc", repoRoot: "/repo/wt-c", requestedBy: "claude-code" }, { homeDir });
    const f1 = await consumeFollowUp(DOC_1, { homeDir });
    const f2 = await consumeFollowUp(DOC_1, { homeDir });
    assert.equal(f1?.targetCommit, "ccccccc");
    assert.equal(f2, null);

    assert.equal(await releaseCanvasLock(DOC_1, recovered.lock.token, { homeDir }), true);
  });
});

test("nonInteractiveGitEnv disables terminal prompts and enforces BatchMode=yes for SSH", () => {
  const env = nonInteractiveGitEnv({ PATH: "/usr/bin" });
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GCM_INTERACTIVE, "never");
  assert.equal(env.GIT_ASKPASS, "");
  assert.equal(env.SSH_ASKPASS, "");
  assert.match(env.GIT_SSH_COMMAND, /BatchMode=yes/);

  const custom = nonInteractiveGitEnv({ GIT_SSH_COMMAND: "ssh -i ~/.ssh/custom_key" });
  assert.match(custom.GIT_SSH_COMMAND, /-i ~\/\.ssh\/custom_key.*BatchMode=yes/);
});

test("end-to-end Phase 1: GitHub PR merge detected on dirty feature branch, coalesced, skip-filtered, isolated in temp worktree, and cleaned up", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { seedDir, cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    let clockMs = Date.parse("2026-11-28T10:00:00Z");
    const now = () => clockMs;

    // 1. Before opt-in: auto-update stays completely off (zero fetch, zero AI).
    const beforeOptIn = await runAutoArchitectureSync(cloneDir, { homeDir, now, immediate: true });
    assert.equal(beforeOptIn.outcome, "auto_update_off");

    // Opt in and record baseline commit.
    await setAutoUpdatePreference(DOC_1, { enabled: true, consentedBy: "antigravity", title: "demo-app" }, { homeDir, now });
    await runAutoArchitectureSync(cloneDir, {
      homeDir,
      now,
      immediate: true,
      runWorker: async () => ({
        outcome: "holds",
        summary: "Baseline",
        verdict: { state: "current", checkedAt: "2026-11-28", commit: baseCommit.slice(0, 7), mergeBase: baseCommit.slice(0, 7) },
      }),
    });

    // Engineer switches cloneDir to a dirty feature branch with uncommitted + untracked files.
    git(cloneDir, "checkout", "-b", "feat/billing-export");
    await writeFile(join(cloneDir, "src", "server.ts"), "export const dirtyFeature = true;\n", "utf8");
    await writeFile(join(cloneDir, "UNSAVED_SECRET.txt"), "do-not-leak\n", "utf8");

    // 2. Test-only commit lands on origin/main -> quiet fetch sees it, skip filter settles at ZERO AI cost.
    await writeFile(join(seedDir, "src", "server.spec.ts"), "test('ok', () => {});\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "test: add unit test only");
    git(seedDir, "push", "--quiet", "origin", "main");

    let workerCalls = 0;
    const trivialRes = await runAutoArchitectureSync(cloneDir, {
      homeDir,
      now,
      immediate: true,
      runWorker: async () => {
        workerCalls += 1;
        return { outcome: "updated" };
      },
    });
    assert.equal(trivialRes.outcome, "skipped_trivial");
    assert.equal(trivialRes.zeroAiCost, true);
    assert.equal(workerCalls, 0);

    // 3. Three rapid architectural commits land on origin/main -> coalesce within 2-3 minutes into ONE run.
    for (let i = 1; i <= 3; i++) {
      await writeFile(join(seedDir, "src", `webhook-${i}.ts`), `export const step = ${i};\n`, "utf8");
      git(seedDir, "add", ".");
      git(seedDir, "commit", "-m", `feat: add webhook part ${i}`);
      git(seedDir, "push", "--quiet", "origin", "main");

      clockMs += 30_000;
      const coalescing = await runAutoArchitectureSync(cloneDir, {
        homeDir,
        now,
        runWorker: async () => {
          workerCalls += 1;
          return { outcome: "updated" };
        },
      });
      assert.equal(coalescing.outcome, "coalescing");
      assert.equal(coalescing.commitCount, i);
      assert.equal(workerCalls, 0);
    }

    // Advance clock past the 3-minute ceiling -> fires ONE run inside a clean detached temp worktree!
    clockMs += 180_000;
    let inspectedWorktreePath = null;
    let seenDirtyFileInWorktree = true;
    let seenServerTextInWorktree = "";
    let seenChangedFiles = [];

    const runRes = await runAutoArchitectureSync(cloneDir, {
      homeDir,
      now,
      runWorker: async (ctx) => {
        workerCalls += 1;
        inspectedWorktreePath = ctx.worktreePath;
        assert.equal(ctx.usedTempWorktree, true);
        assert.ok(!ctx.worktreePath.startsWith(cloneDir), "temp worktree must live outside repo checkout");
        seenServerTextInWorktree = await readFile(join(ctx.worktreePath, "src", "server.ts"), "utf8");
        try {
          await access(join(ctx.worktreePath, "UNSAVED_SECRET.txt"));
          seenDirtyFileInWorktree = true;
        } catch {
          seenDirtyFileInWorktree = false;
        }
        seenChangedFiles = ctx.diff.changedFiles;
        return {
          outcome: "updated",
          summary: "Added Webhook Queue",
          verdict: {
            state: "current",
            checkedAt: "2026-11-28",
            commit: ctx.shortTargetCommit,
            mergeBase: ctx.shortTargetCommit,
          },
        };
      },
    });

    assert.equal(runRes.outcome, "updated");
    assert.equal(workerCalls, 1);
    assert.equal(seenDirtyFileInWorktree, false);
    assert.equal(seenServerTextInWorktree, "export const v = 1;\n");
    assert.deepEqual(seenChangedFiles.sort(), ["src/webhook-1.ts", "src/webhook-2.ts", "src/webhook-3.ts"]);

    // Verify dirty feature branch remained completely untouched!
    assert.equal(git(cloneDir, "symbolic-ref", "--short", "HEAD"), "feat/billing-export");
    assert.equal(await readFile(join(cloneDir, "src", "server.ts"), "utf8"), "export const dirtyFeature = true;\n");
    assert.equal(await readFile(join(cloneDir, "UNSAVED_SECRET.txt"), "utf8"), "do-not-leak\n");

    // Verify temporary worktree was cleaned up and `git worktree list` is clean!
    await assert.rejects(() => access(inspectedWorktreePath));
    const wtList = git(cloneDir, "worktree", "list", "--porcelain");
    assert.equal(wtList.includes(inspectedWorktreePath), false);
  });
});

test("teammate live canvas check short-circuits at zero AI cost, and concurrent tool lock queues immediate follow-up for new PR", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { seedDir, cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    const worktree2 = join(dir, "clone-wt2");
    git(cloneDir, "worktree", "add", "-b", "feat/second", worktree2, "HEAD");

    let clockMs = Date.parse("2026-11-28T11:00:00Z");
    const now = () => clockMs;
    await setAutoUpdatePreference(DOC_1, { enabled: true, consentedBy: "claude-code", title: "demo-app" }, { homeDir, now });

    // Seed baseline state at baseCommit.
    await runAutoArchitectureSync(cloneDir, {
      homeDir,
      now,
      immediate: true,
      fetchLiveCanvas: async () => ({
        document: {
          id: DOC_1,
          title: "demo-app",
          rootNodeId: "r",
          nodes: [
            {
              id: "r",
              elements: [
                { properties: { text: "**Checked:** 2026-11-28" } },
                { properties: { text: `compared at ${baseCommit.slice(0, 7)} (base ${baseCommit.slice(0, 7)}) on 2026-11-28` } },
              ],
            },
          ],
        },
      }),
    });

    // PR #1 lands, and Ana (teammate) already updated the live Unpaged canvas -> zero AI cost short-circuit!
    await writeFile(join(seedDir, "src", "teammate.ts"), "export const byAna = 1;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: teammate PR");
    git(seedDir, "push", "--quiet", "origin", "main");
    const anaCommit = git(seedDir, "rev-parse", "HEAD");

    let aiCalls = 0;
    const teamRes = await runAutoArchitectureSync(cloneDir, {
      homeDir,
      now,
      immediate: true,
      fetchLiveCanvas: async () => ({
        document: {
          id: DOC_1,
          title: "demo-app",
          rootNodeId: "r",
          nodes: [
            {
              id: "r",
              elements: [
                { properties: { text: "**Checked:** 2026-11-28" } },
                { properties: { text: `compared at ${anaCommit.slice(0, 7)} (base ${anaCommit.slice(0, 7)}) on 2026-11-28` } },
              ],
            },
          ],
        },
      }),
      runWorker: async () => {
        aiCalls += 1;
        return { outcome: "updated" };
      },
    });
    assert.equal(teamRes.outcome, "teammate_synced");
    assert.equal(teamRes.zeroAiCost, true);
    assert.equal(aiCalls, 0);

    // PR #2 lands (Claude starts running). While Claude holds the lock, PR #3 lands and Antigravity in worktree2 notices!
    await writeFile(join(seedDir, "src", "pr2.ts"), "export const pr2 = true;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: PR #2");
    git(seedDir, "push", "--quiet", "origin", "main");

    const workerRuns = [];
    const claudeRun = await runAutoArchitectureSync(cloneDir, {
      homeDir,
      owner: "claude-code",
      now,
      immediate: true,
      runWorker: async (ctx) => {
        workerRuns.push({ files: [...ctx.diff.changedFiles], commit: ctx.shortTargetCommit });
        if (workerRuns.length === 1) {
          // While Claude holds the lock for PR #2, PR #3 merges and Antigravity checks from worktree2!
          await writeFile(join(seedDir, "src", "pr3.ts"), "export const pr3 = true;\n", "utf8");
          git(seedDir, "add", ".");
          git(seedDir, "commit", "-m", "feat: PR #3");
          git(seedDir, "push", "--quiet", "origin", "main");

          const agyDuringLock = await runAutoArchitectureSync(worktree2, {
            homeDir,
            owner: "antigravity",
            now,
            runWorker: async () => {
              throw new Error("Antigravity must not run overlapping worker while Claude holds lock");
            },
          });
          assert.equal(agyDuringLock.outcome, "locked");
          assert.equal(agyDuringLock.followUpQueued, true);
        }
        return {
          outcome: "updated",
          summary: `Updated ${ctx.shortTargetCommit}`,
          verdict: { state: "current", checkedAt: "2026-11-28", commit: ctx.shortTargetCommit, mergeBase: ctx.shortTargetCommit },
        };
      },
    });

    assert.equal(claudeRun.outcome, "updated");
    assert.equal(claudeRun.followUpRan, true);
    assert.equal(claudeRun.followUpResult.outcome, "updated");
    // Run 1 saw ONLY PR #2; immediate follow-up saw ONLY PR #3!
    assert.deepEqual(workerRuns[0].files, ["src/pr2.ts"]);
    assert.deepEqual(workerRuns[1].files, ["src/pr3.ts"]);

    const finalState = await readSharedState(DOC_1, { homeDir });
    assert.equal(finalState.lastCheckedDefaultCommit, git(seedDir, "rev-parse", "HEAD"));
  });
});

test("sweepOrphanWorktrees removes temporary worktrees left behind by crashed processes", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    // Simulate a crashed process that created a temp worktree and never ran cleanup().
    const leaked = await createCleanCheckout(cloneDir, baseCommit, {
      documentId: DOC_1,
      homeDir,
      forceTempWorktree: true,
      pid: 999_999,
    });
    assert.equal(leaked.isTemp, true);
    await access(leaked.path);

    const swept = await sweepOrphanWorktrees({ homeDir, isPidAlive: () => false });
    assert.equal(swept.swept, 1);
    await assert.rejects(() => access(leaked.path));
    const wtList = git(cloneDir, "worktree", "list", "--porcelain");
    assert.equal(wtList.includes(leaked.path), false);
  });
});

test("quietRemoteFetch skips gracefully without throwing when origin is unreachable", async () => {
  await withTempDir(async (dir) => {
    const { cloneDir } = await setupBareOriginAndClone(dir);
    git(cloneDir, "remote", "set-url", "origin", join(dir, "does-not-exist.git"));
    const res = await quietRemoteFetch(cloneDir);
    assert.equal(res.ok, true);
    assert.equal(res.fetched, false);
    assert.equal(res.offlineOrAuthSkipped, true);
    assert.ok(res.targetCommit);
  });
});

test("history rewrite (unreachable previous commit after force-push) falls back to stage2_full_fallback", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { seedDir, cloneDir } = await setupBareOriginAndClone(dir);
    const now = () => Date.parse("2026-11-28T12:00:00Z");
    await setAutoUpdatePreference(DOC_1, { enabled: true, consentedBy: "antigravity", title: "demo-app" }, { homeDir, now });

    // Record a previously checked commit that no longer exists in main's history (e.g. rebased/force-pushed).
    const orphanSha = "deadbeef1234567890abcdef1234567890abcdef";
    await runAutoArchitectureSync(cloneDir, {
      homeDir,
      now,
      immediate: true,
      runWorker: async () => ({
        outcome: "holds",
        verdict: { state: "current", checkedAt: "2026-11-28", commit: orphanSha.slice(0, 7) },
      }),
    });
    // Now push a new commit on origin/main and overwrite shared state's lastCheckedDefaultCommit with orphanSha.
    const { writeSharedState } = await import("./auto-architecture-store.mjs");
    const cur = await readSharedState(DOC_1, { homeDir });
    await writeSharedState(
      DOC_1,
      {
        ...cur,
        lastCheckedDefaultCommit: orphanSha,
        verdict: { ...cur.verdict, commit: orphanSha.slice(0, 7), mergeBase: null },
      },
      { homeDir, now }
    );
    await writeFile(join(seedDir, "src", "rewritten.ts"), "export const rewritten = true;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: rewritten history");
    git(seedDir, "push", "--quiet", "origin", "main");

    let seenStrategy = null;
    let seenReason = null;
    const res = await runAutoArchitectureSync(cloneDir, {
      homeDir,
      now,
      immediate: true,
      runWorker: async (ctx) => {
        seenStrategy = ctx.strategy;
        seenReason = ctx.strategyReason;
        return { outcome: "updated" };
      },
    });
    assert.equal(res.outcome, "updated");
    assert.equal(seenStrategy, "stage2_full_fallback");
    assert.equal(seenReason, "history_rewritten");
  });
});

test("clean main checkout still uses an isolated detached temp worktree so gitignored .env files never leak", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { seedDir, cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    // Add .gitignore + gitignored .env directly inside the clean main checkout!
    await writeFile(join(seedDir, ".gitignore"), ".env\n", "utf8");
    git(seedDir, "add", ".gitignore");
    git(seedDir, "commit", "-m", "chore: ignore env files");
    git(seedDir, "push", "--quiet", "origin", "main");
    git(cloneDir, "pull", "--quiet", "origin", "main");
    await writeFile(join(cloneDir, ".env"), "SECRET_KEY=super-secret-value\n", "utf8");

    // Verify cloneDir looks clean to `git status --porcelain` AND is at origin/main HEAD.
    assert.equal(git(cloneDir, "status", "--porcelain", "--untracked-files=normal"), "");

    const now = () => Date.parse("2026-11-29T10:00:00Z");
    await setAutoUpdatePreference(
      DOC_1,
      {
        enabled: true,
        consentedBy: "create",
        title: "demo-app",
        verdict: { state: "current", checkedAt: "2026-11-29", commit: baseCommit.slice(0, 7) },
        lastCheckedDefaultCommit: baseCommit,
      },
      { homeDir, now }
    );

    let workerCwd = null;
    let sawEnvInWorker = true;
    const res = await runAutoArchitectureSync(cloneDir, {
      homeDir,
      now,
      immediate: true,
      runWorker: async (ctx) => {
        workerCwd = ctx.worktreePath;
        assert.equal(ctx.usedTempWorktree, true, "must ALWAYS isolate in a detached temp worktree");
        assert.notEqual(ctx.worktreePath, cloneDir);
        try {
          await access(join(ctx.worktreePath, ".env"));
          sawEnvInWorker = true;
        } catch {
          sawEnvInWorker = false;
        }
        return { outcome: "holds", verdict: { state: "current", checkedAt: "2026-11-29", commit: ctx.shortTargetCommit } };
      },
    });
    assert.equal(res.outcome, "holds");
    assert.equal(sawEnvInWorker, false, "gitignored .env MUST NOT exist inside worker checkout");
    await assert.rejects(() => access(workerCwd), "temp worktree must be removed after run");
    // Original .env in user's checkout stays untouched!
    assert.equal(await readFile(join(cloneDir, ".env"), "utf8"), "SECRET_KEY=super-secret-value\n");
  });
});

test("CLI enable --commit seeds baseline so first check is zero AI cost and subsequent diffs run Stage 1 (not whole-canvas Stage 2)", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { seedDir, cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };

    // 1. Enable with --commit from Create -> first check at same commit is already_up_to_date (zero AI cost).
    const enableRes = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "enable", cloneDir, "--by", "create", "--commit", baseCommit.slice(0, 7), "--checked-at", "2026-11-29", "--state", "current"],
      { env, encoding: "utf8" }
    );
    assert.equal(enableRes.status, 0, enableRes.stderr);

    const firstCheck = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "check", cloneDir, "--immediate", "--prepare-only"],
      { env, encoding: "utf8" }
    );
    assert.equal(firstCheck.status, 0, firstCheck.stderr);
    const firstJson = JSON.parse(firstCheck.stdout);
    assert.equal(firstJson.outcome, "already_up_to_date");
    assert.equal(firstJson.zeroAiCost, true);

    // 2. Small commit lands -> prepares stage1_diff (NOT stage2_full_fallback) in an isolated temp worktree.
    await writeFile(join(seedDir, "src", "feature.ts"), "export const feat = 1;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: small change");
    git(seedDir, "push", "--quiet", "origin", "main");
    const c2 = git(seedDir, "rev-parse", "HEAD");

    const secondCheck = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "check", cloneDir, "--immediate", "--prepare-only"],
      { env, encoding: "utf8" }
    );
    assert.equal(secondCheck.status, 0, secondCheck.stderr);
    const secondJson = JSON.parse(secondCheck.stdout);
    assert.equal(secondJson.outcome, "prepared");
    assert.equal(secondJson.strategy, "stage1_diff");
    assert.equal(secondJson.usedTempWorktree, true);

    // 3. record-verdict seeds c2 so the next check is again already_up_to_date!
    const recordRes = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "record-verdict", cloneDir, "--state", "current", "--commit", c2.slice(0, 7), "--checked-at", "2026-11-29"],
      { env, encoding: "utf8" }
    );
    assert.equal(recordRes.status, 0, recordRes.stderr);
    const thirdCheck = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "check", cloneDir, "--immediate", "--prepare-only"],
      { env, encoding: "utf8" }
    );
    assert.equal(JSON.parse(thirdCheck.stdout).outcome, "already_up_to_date");

    // 4. Fresh clone enabling without a prior verdict uses lightweight stage1_discover (not stage2_full_fallback).
    const freshHome = join(dir, "fresh-home");
    const freshEnv = { ...process.env, HOME: freshHome, USERPROFILE: freshHome };
    assert.equal(
      spawnSync(process.execPath, [SYNC_CLI_PATH, "enable", cloneDir, "--by", "user"], { env: freshEnv, encoding: "utf8" }).status,
      0
    );
    const discoverCheck = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "check", cloneDir, "--immediate", "--prepare-only"],
      { env: freshEnv, encoding: "utf8" }
    );
    assert.equal(discoverCheck.status, 0, discoverCheck.stderr);
    const discoverJson = JSON.parse(discoverCheck.stdout);
    assert.equal(discoverJson.outcome, "prepared");
    assert.equal(discoverJson.strategy, "stage1_discover");
    assert.equal(discoverJson.strategyReason, "discover_live_canvas");
  });
});

test("feature-branch Create/enable seed keeps true merge-base so squash-merge onto main runs incremental Stage 1 (not history_rewritten)", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { seedDir, cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };

    // Engineer branches off main, creates the architecture canvas on a feature branch commit.
    git(cloneDir, "checkout", "-b", "feat/arch-work");
    await writeFile(join(cloneDir, "src", "branch-work.ts"), "export const branchWork = 1;\n", "utf8");
    git(cloneDir, "add", ".");
    git(cloneDir, "commit", "-m", "feat: work on feature branch");
    const featCommit = git(cloneDir, "rev-parse", "HEAD");

    const enableRes = spawnSync(
      process.execPath,
      [
        SYNC_CLI_PATH,
        "enable",
        cloneDir,
        "--by",
        "create",
        "--state",
        "current",
        "--commit",
        featCommit.slice(0, 7),
        "--checked-at",
        "2026-11-29",
      ],
      { env, encoding: "utf8" }
    );
    assert.equal(enableRes.status, 0, enableRes.stderr);
    const savedAfterEnable = await readSharedState(DOC_1, { homeDir });
    assert.equal(savedAfterEnable?.verdict?.commit, featCommit.slice(0, 7));
    assert.equal(savedAfterEnable?.verdict?.mergeBase, baseCommit, "must record true merge-base with default branch");
    assert.equal(savedAfterEnable?.lastCheckedDefaultCommit, null, "must NOT seed lastCheckedDefaultCommit with a feature-branch SHA");

    // Simulate a GitHub squash-merge of the feature branch onto main (feature SHA is NOT an ancestor of main!).
    git(cloneDir, "checkout", "main");
    git(cloneDir, "branch", "-D", "feat/arch-work");
    await writeFile(join(seedDir, "src", "branch-work.ts"), "export const branchWork = 1;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: squash-merged PR (#42)");
    git(seedDir, "push", "--quiet", "origin", "main");

    const checkRes = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "check", cloneDir, "--immediate", "--prepare-only"],
      { env, encoding: "utf8" }
    );
    assert.equal(checkRes.status, 0, checkRes.stderr);
    const checkJson = JSON.parse(checkRes.stdout);
    assert.equal(checkJson.outcome, "prepared");
    assert.equal(checkJson.strategy, "stage1_diff", "squash-merge must fall back to mergeBase for incremental Stage 1, not stage2_full_fallback");
    assert.equal(checkJson.diff.startCommit, baseCommit);

    // Explicit --merge-base also works even when --commit is an unknown deleted remote feature SHA.
    const homeDir2 = join(dir, "home-explicit-base");
    const env2 = { ...process.env, HOME: homeDir2, USERPROFILE: homeDir2 };
    const enableWithBase = spawnSync(
      process.execPath,
      [
        SYNC_CLI_PATH,
        "enable",
        cloneDir,
        "--by",
        "user",
        "--state",
        "current",
        "--commit",
        "deadbee",
        "--merge-base",
        baseCommit.slice(0, 7),
        "--checked-at",
        "2026-11-29",
      ],
      { env: env2, encoding: "utf8" }
    );
    assert.equal(enableWithBase.status, 0, enableWithBase.stderr);
    const checkRes2 = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "check", cloneDir, "--immediate", "--prepare-only"],
      { env: env2, encoding: "utf8" }
    );
    assert.equal(checkRes2.status, 0, checkRes2.stderr);
    assert.equal(JSON.parse(checkRes2.stdout).strategy, "stage1_diff");
  });
});

test("CLI record-verdict preserves actionable and transient errors by default and clears only with --clear-error", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
    const now = () => Date.parse("2026-11-29T12:00:00Z");

    await setAutoUpdatePreference(DOC_1, { enabled: true, title: "demo-app" }, { homeDir, now });
    const { updateSharedState } = await import("./auto-architecture-store.mjs");
    await updateSharedState(
      DOC_1,
      (cur) => ({
        ...cur,
        error: {
          kind: "actionable",
          code: "auth_expired",
          message: "Sign in to Unpaged to resume auto-update.",
          at: new Date(now()).toISOString(),
          retryAfter: null,
          consecutiveFailures: 1,
        },
      }),
      { homeDir, now }
    );

    // Without --clear-error: actionable pause MUST be preserved!
    const keepActionable = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "record-verdict", cloneDir, "--state", "current", "--commit", baseCommit.slice(0, 7), "--checked-at", "2026-11-29"],
      { env, encoding: "utf8" }
    );
    assert.equal(keepActionable.status, 0, keepActionable.stderr);
    const afterPlain = await readSharedState(DOC_1, { homeDir });
    assert.equal(afterPlain?.error?.kind, "actionable");
    assert.equal(afterPlain?.error?.code, "auth_expired");

    // Transient retryAfter backoff MUST also be preserved without --clear-error!
    await updateSharedState(
      DOC_1,
      (cur) => ({
        ...cur,
        error: {
          kind: "transient",
          code: "rate_limited",
          message: "429 rate limit",
          at: new Date(now()).toISOString(),
          retryAfter: new Date(now() + 30 * 60_000).toISOString(),
          consecutiveFailures: 3,
        },
      }),
      { homeDir, now }
    );
    const keepTransient = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "record-verdict", cloneDir, "--state", "current", "--commit", baseCommit.slice(0, 7), "--checked-at", "2026-11-29"],
      { env, encoding: "utf8" }
    );
    assert.equal(keepTransient.status, 0, keepTransient.stderr);
    const afterTransient = await readSharedState(DOC_1, { homeDir });
    assert.equal(afterTransient?.error?.kind, "transient");
    assert.equal(afterTransient?.error?.consecutiveFailures, 3);

    // With --clear-error (real manual Compare/Update report): error clears cleanly!
    const cleared = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "record-verdict", cloneDir, "--state", "current", "--commit", baseCommit.slice(0, 7), "--checked-at", "2026-11-29", "--clear-error"],
      { env, encoding: "utf8" }
    );
    assert.equal(cleared.status, 0, cleared.stderr);
    const afterClear = await readSharedState(DOC_1, { homeDir });
    assert.equal(afterClear?.error, null);
  });
});

test("non-standard default branch (develop) with missing origin/HEAD never treats checked-out feature branch as default", async () => {
  await withTempDir(async (dir) => {
    // Case 1: origin's HEAD points to develop, local origin/HEAD is missing, checked out on feature/secret.
    const home1 = join(dir, "home1");
    const env1 = { ...process.env, HOME: home1, USERPROFILE: home1 };
    const bare1 = join(dir, "origin-develop.git");
    const repo1 = join(dir, "repo-develop");
    await mkdir(bare1, { recursive: true });
    await mkdir(join(repo1, ".unpaged"), { recursive: true });
    await mkdir(join(repo1, "src"), { recursive: true });
    git(bare1, "init", "--bare", "--initial-branch=develop");
    git(repo1, "init", "--initial-branch=develop");
    await writeFile(join(repo1, ".unpaged", "architecture.json"), JSON.stringify({ documentId: DOC_1, title: "dev-app" }), "utf8");
    await writeFile(join(repo1, "src", "index.ts"), "export const v = 1;\n", "utf8");
    git(repo1, "add", ".");
    git(repo1, "commit", "-m", "initial on develop");
    git(repo1, "remote", "add", "origin", bare1);
    git(repo1, "push", "-u", "origin", "develop");
    const developHead = git(repo1, "rev-parse", "HEAD");

    // Enable on develop, then switch to feature/secret with unmerged work.
    assert.equal(
      spawnSync(process.execPath, [SYNC_CLI_PATH, "enable", repo1, "--by", "consent", "--state", "current", "--commit", developHead.slice(0, 7)], {
        env: env1,
        encoding: "utf8",
      }).status,
      0
    );
    git(repo1, "checkout", "-b", "feature/secret");
    await writeFile(join(repo1, "src", "unreleased.ts"), "export const secret = true;\n", "utf8");
    git(repo1, "add", ".");
    git(repo1, "commit", "-m", "wip: unmerged secret feature");
    const featureHead = git(repo1, "rev-parse", "HEAD");

    // check --prepare-only must target develop (already_up_to_date), NEVER feature/secret!
    const check1 = spawnSync(process.execPath, [SYNC_CLI_PATH, "check", repo1, "--prepare-only", "--immediate"], {
      env: env1,
      encoding: "utf8",
    });
    assert.equal(check1.status, 0, check1.stderr);
    const check1Json = JSON.parse(check1.stdout);
    assert.equal(check1Json.outcome, "already_up_to_date");
    assert.equal(check1Json.targetCommit, developHead);
    const state1 = await readSharedState(DOC_1, { homeDir: home1 });
    assert.equal(state1?.defaultBranch, "develop");

    // record-verdict while checked out on feature/secret must record defaultBranch=develop and mergeBase=developHead.
    assert.equal(
      spawnSync(
        process.execPath,
        [SYNC_CLI_PATH, "record-verdict", repo1, "--state", "current", "--commit", featureHead.slice(0, 7)],
        { env: env1, encoding: "utf8" }
      ).status,
      0
    );
    const state1After = await readSharedState(DOC_1, { homeDir: home1 });
    assert.equal(state1After?.defaultBranch, "develop");
    assert.equal(state1After?.verdict?.mergeBase, developHead);

    // Case 2: origin has unborn HEAD (no develop symref) and no main/master/trunk -> must return no_default_branch!
    const home2 = join(dir, "home2");
    const env2 = { ...process.env, HOME: home2, USERPROFILE: home2 };
    const bare2 = join(dir, "origin-unborn.git");
    const repo2 = join(dir, "repo-unborn");
    await mkdir(bare2, { recursive: true });
    await mkdir(join(repo2, ".unpaged"), { recursive: true });
    await mkdir(join(repo2, "src"), { recursive: true });
    git(bare2, "init", "--bare", "--initial-branch=unborn-default");
    git(repo2, "init", "--initial-branch=develop");
    await writeFile(join(repo2, ".unpaged", "architecture.json"), JSON.stringify({ documentId: DOC_1, title: "unborn-app" }), "utf8");
    await writeFile(join(repo2, "src", "index.ts"), "export const v = 1;\n", "utf8");
    git(repo2, "add", ".");
    git(repo2, "commit", "-m", "initial on develop");
    git(repo2, "remote", "add", "origin", bare2);
    git(repo2, "push", "-u", "origin", "develop");
    git(repo2, "checkout", "-b", "feature/secret");
    await writeFile(join(repo2, "src", "unreleased.ts"), "export const secret = true;\n", "utf8");
    git(repo2, "add", ".");
    git(repo2, "commit", "-m", "wip: unmerged secret feature");
    const feature2Head = git(repo2, "rev-parse", "HEAD");

    assert.equal(
      spawnSync(process.execPath, [SYNC_CLI_PATH, "enable", repo2, "--by", "consent", "--state", "current", "--commit", feature2Head.slice(0, 7)], {
        env: env2,
        encoding: "utf8",
      }).status,
      0
    );
    const check2 = spawnSync(process.execPath, [SYNC_CLI_PATH, "check", repo2, "--prepare-only", "--immediate"], {
      env: env2,
      encoding: "utf8",
    });
    assert.equal(check2.status, 0, check2.stderr);
    const check2Json = JSON.parse(check2.stdout);
    assert.equal(check2Json.outcome, "no_default_branch");
    const state2 = await readSharedState(DOC_1, { homeDir: home2 });
    assert.notEqual(state2?.defaultBranch, "feature/secret");

    // Case 3: local-only repo (no origin) with single branch develop resolves develop,
    // but once a second branch feature/secret exists, resolveDefaultBranch refuses to guess.
    const localOnly = join(dir, "repo-local-only");
    await mkdir(join(localOnly, "src"), { recursive: true });
    git(localOnly, "init", "--initial-branch=develop");
    await writeFile(join(localOnly, "src", "index.ts"), "export const v = 1;\n", "utf8");
    git(localOnly, "add", ".");
    git(localOnly, "commit", "-m", "initial");
    const soleInfo = await resolveDefaultBranch(localOnly);
    assert.equal(soleInfo?.branchName, "develop");

    git(localOnly, "checkout", "-b", "feature/secret");
    const ambiguousInfo = await resolveDefaultBranch(localOnly);
    assert.equal(ambiguousInfo, null, "must not guess checked-out feature branch when multiple local branches exist");
  });
});

test("nonInteractiveGitEnv and remote git operations preserve user core.sshCommand and GIT_SSH", async () => {
  // Unit checks for SSH precedence and BatchMode injection.
  const defEnv = nonInteractiveGitEnv({});
  assert.match(defEnv.GIT_SSH_COMMAND, /^ssh -o BatchMode=yes/);

  const absSsh = nonInteractiveGitEnv({ GIT_SSH_COMMAND: "/usr/bin/ssh -i ~/.ssh/id_work" });
  assert.equal(absSsh.GIT_SSH_COMMAND, "/usr/bin/ssh -i ~/.ssh/id_work -o BatchMode=yes");

  const winSsh = nonInteractiveGitEnv({}, { coreSshCommand: "C:/Windows/System32/OpenSSH/ssh.exe" });
  assert.equal(winSsh.GIT_SSH_COMMAND, "C:/Windows/System32/OpenSSH/ssh.exe -o BatchMode=yes");

  const customCore = nonInteractiveGitEnv({}, { coreSshCommand: "/tmp/work-ssh" });
  assert.equal(customCore.GIT_SSH_COMMAND, undefined, "custom core.sshCommand wrapper must not be hidden by GIT_SSH_COMMAND");

  const gitSshOnly = nonInteractiveGitEnv({ GIT_SSH: "plink.exe" });
  assert.equal(gitSshOnly.GIT_SSH_COMMAND, undefined, "GIT_SSH must not be hidden by GIT_SSH_COMMAND");
  assert.equal(gitSshOnly.GIT_SSH, "plink.exe");

  // End-to-end check with a real core.sshCommand remote (develop default branch, missing origin/HEAD).
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const bareDir = join(dir, "origin-ssh.git");
    const teammateDir = join(dir, "teammate");
    const repoDir = join(dir, "work-repo");
    const fakeSshScript = join(dir, "work-ssh.mjs");
    await mkdir(bareDir, { recursive: true });
    await mkdir(join(repoDir, ".unpaged"), { recursive: true });
    await mkdir(join(repoDir, "src"), { recursive: true });

    // Cross-platform fake SSH wrapper: ignores host/flags and executes git's remote command locally.
    await writeFile(
      fakeSshScript,
      'import { execSync } from "node:child_process";\nconst cmd = process.argv[process.argv.length - 1];\nexecSync(cmd, { stdio: "inherit" });\n',
      "utf8"
    );
    const sshCmd = `"${process.execPath.replace(/\\/g, "/")}" "${fakeSshScript.replace(/\\/g, "/")}"`;

    git(bareDir, "init", "--bare", "--initial-branch=develop");
    git(repoDir, "init", "--initial-branch=develop");
    git(repoDir, "config", "core.sshCommand", sshCmd);
    await writeFile(join(repoDir, ".unpaged", "architecture.json"), JSON.stringify({ documentId: DOC_1, title: "ssh-app" }), "utf8");
    await writeFile(join(repoDir, "src", "index.ts"), "export const v = 1;\n", "utf8");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "initial commit");
    git(repoDir, "remote", "add", "origin", `work-host:${bareDir.replace(/\\/g, "/")}`);
    git(repoDir, "push", "-u", "origin", "develop");
    const initialHead = git(repoDir, "rev-parse", "HEAD");

    const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
    delete env.GIT_SSH_COMMAND;
    delete env.GIT_SSH;

    // 1. enable resolves develop through core.sshCommand (even with origin/HEAD missing).
    const enableRes = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "enable", repoDir, "--by", "consent", "--state", "current", "--commit", initialHead.slice(0, 7)],
      { env, encoding: "utf8" }
    );
    assert.equal(enableRes.status, 0, enableRes.stderr);
    const stateAfterEnable = await readSharedState(DOC_1, { homeDir });
    assert.equal(stateAfterEnable?.defaultBranch, "develop");

    // 2. Teammate pushes a new commit directly to bare origin -> check must fetch it via core.sshCommand!
    git(dir, "clone", "--quiet", bareDir, teammateDir);
    await writeFile(join(teammateDir, "src", "teammate-ssh.ts"), "export const remotePush = true;\n", "utf8");
    git(teammateDir, "add", ".");
    git(teammateDir, "commit", "-m", "feat: teammate push over custom SSH");
    git(teammateDir, "push", "--quiet", "origin", "develop");
    const teammateHead = git(teammateDir, "rev-parse", "HEAD");

    const checkRes = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "check", repoDir, "--prepare-only", "--immediate"],
      { env, encoding: "utf8" }
    );
    assert.equal(checkRes.status, 0, checkRes.stderr);
    const checkJson = JSON.parse(checkRes.stdout);
    assert.equal(checkJson.outcome, "prepared");
    assert.equal(checkJson.strategy, "stage1_diff");
    assert.equal(checkJson.targetCommit, teammateHead);
    assert.deepEqual(checkJson.diff.changedFiles, ["src/teammate-ssh.ts"]);

    // 3. When only GIT_SSH is configured (no core.sshCommand), quietRemoteFetch still runs GIT_SSH.
    if (process.platform !== "win32") {
      git(repoDir, "config", "--unset", "core.sshCommand");
      const gitSshBin = join(dir, "fake-git-ssh.sh");
      await writeFile(gitSshBin, '#!/bin/sh\nshift\nexec sh -c "$1"\n', "utf8");
      await chmod(gitSshBin, 0o755);

      await writeFile(join(teammateDir, "src", "teammate-git-ssh.ts"), "export const viaGitSsh = true;\n", "utf8");
      git(teammateDir, "add", ".");
      git(teammateDir, "commit", "-m", "feat: push via GIT_SSH");
      git(teammateDir, "push", "--quiet", "origin", "develop");
      const head3 = git(teammateDir, "rev-parse", "HEAD");

      const prevGitSsh = process.env.GIT_SSH;
      const prevGitSshCmd = process.env.GIT_SSH_COMMAND;
      process.env.GIT_SSH = gitSshBin;
      delete process.env.GIT_SSH_COMMAND;
      try {
        const fetched3 = await quietRemoteFetch(repoDir);
        assert.equal(fetched3.ok, true);
        assert.equal(fetched3.fetched, true);
        assert.equal(fetched3.branchName, "develop");
        assert.equal(fetched3.targetCommit, head3);
      } finally {
        if (prevGitSsh === undefined) delete process.env.GIT_SSH;
        else process.env.GIT_SSH = prevGitSsh;
        if (prevGitSshCmd === undefined) delete process.env.GIT_SSH_COMMAND;
        else process.env.GIT_SSH_COMMAND = prevGitSshCmd;
      }
    }
  });
});

test("blobless partial clones retry transient git diff failures instead of skipping commits and apply core.sshCommand to diff/worktree", async () => {
  await withTempDir(async (dir) => {
    const bareDir = join(dir, "partial-origin.git");
    const seedDir = join(dir, "seed");
    await mkdir(bareDir, { recursive: true });
    await mkdir(join(seedDir, ".unpaged"), { recursive: true });
    await mkdir(join(seedDir, "src"), { recursive: true });

    git(bareDir, "init", "--bare", "--initial-branch=main");
    const bareGitConfig = (...cfgArgs) =>
      execFileSync("git", ["--git-dir", bareDir, "config", ...cfgArgs], {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
    bareGitConfig("uploadpack.allowFilter", "true");
    bareGitConfig("uploadpack.allowAnySHA1InWant", "true");

    git(seedDir, "init", "--initial-branch=main");
    await writeFile(join(seedDir, ".unpaged", "architecture.json"), JSON.stringify({ documentId: DOC_1, title: "partial-app" }), "utf8");
    await writeFile(join(seedDir, "src", "index.ts"), "export const v = 1;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "initial commit");
    git(seedDir, "remote", "add", "origin", bareDir);
    git(seedDir, "push", "-u", "origin", "main");
    const initialHead = git(seedDir, "rev-parse", "HEAD");

    // 1. Offline blobless partial clone: failed `git diff --numstat` must NOT settle as `skipped_trivial`!
    const home1 = join(dir, "home-offline");
    const env1 = { ...process.env, HOME: home1, USERPROFILE: home1 };
    const partialOffline = join(dir, "partial-offline");
    const fileUrl = `file://${bareDir.replace(/\\/g, "/")}`;
    git(dir, "clone", "--quiet", "--filter=blob:none", fileUrl, partialOffline);

    assert.equal(
      spawnSync(
        process.execPath,
        [SYNC_CLI_PATH, "enable", partialOffline, "--by", "consent", "--state", "current", "--commit", initialHead.slice(0, 7)],
        { env: env1, encoding: "utf8" }
      ).status,
      0
    );

    // Teammate pushes src/payments.ts; background fetch brings commits/trees only; remote then goes unreachable.
    await writeFile(join(seedDir, "src", "payments.ts"), "export function charge() { return 1; }\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: add payments service");
    git(seedDir, "push", "--quiet", "origin", "main");
    const paymentsHead = git(seedDir, "rev-parse", "HEAD");

    git(partialOffline, "fetch", "--quiet", "origin");
    git(partialOffline, "remote", "set-url", "origin", `file://${join(dir, "unreachable.git").replace(/\\/g, "/")}`);

    const offlineCheck = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "check", partialOffline, "--prepare-only", "--immediate"],
      { env: env1, encoding: "utf8" }
    );
    assert.equal(offlineCheck.status, 1, "failed diff must exit non-zero (transient_error), not settle silently");
    const offlineJson = JSON.parse(offlineCheck.stdout);
    assert.equal(offlineJson.outcome, "transient_error");
    assert.equal(offlineJson.error?.kind, "transient");
    const stateWhileOffline = await readSharedState(DOC_1, { homeDir: home1 });
    assert.equal(stateWhileOffline?.lastCheckedDefaultCommit, initialHead, "must NOT mark teammate commit as checked");

    // Reconnect remote -> next check succeeds cleanly with stage1_diff covering src/payments.ts!
    git(partialOffline, "remote", "set-url", "origin", fileUrl);
    const reconnectedCheck = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "check", partialOffline, "--prepare-only", "--immediate"],
      { env: env1, encoding: "utf8" }
    );
    assert.equal(reconnectedCheck.status, 0, reconnectedCheck.stderr);
    const reconnectedJson = JSON.parse(reconnectedCheck.stdout);
    assert.equal(reconnectedJson.outcome, "prepared");
    assert.equal(reconnectedJson.strategy, "stage1_diff");
    assert.equal(reconnectedJson.targetCommit, paymentsHead);
    assert.deepEqual(reconnectedJson.diff.changedFiles, ["src/payments.ts"]);

    // 2. Online blobless partial clone over custom `core.sshCommand`: diff AND worktree add both fetch blobs!
    const home2 = join(dir, "home-ssh-partial");
    const env2 = { ...process.env, HOME: home2, USERPROFILE: home2 };
    delete env2.GIT_SSH_COMMAND;
    delete env2.GIT_SSH;
    const fakeSshScript = join(dir, "partial-ssh.mjs");
    await writeFile(
      fakeSshScript,
      'import { execSync } from "node:child_process";\nconst cmd = process.argv[process.argv.length - 1];\nexecSync(cmd, { stdio: "inherit" });\n',
      "utf8"
    );
    const sshCmd = `"${process.execPath.replace(/\\/g, "/")}" "${fakeSshScript.replace(/\\/g, "/")}"`;
    const partialSsh = join(dir, "partial-ssh");
    git(dir, "-c", `core.sshCommand=${sshCmd}`, "clone", "--quiet", "--filter=blob:none", `work-host:${bareDir.replace(/\\/g, "/")}`, partialSsh);
    git(partialSsh, "config", "core.sshCommand", sshCmd);

    assert.equal(
      spawnSync(
        process.execPath,
        [SYNC_CLI_PATH, "enable", partialSsh, "--by", "consent", "--state", "current", "--commit", paymentsHead.slice(0, 7)],
        { env: env2, encoding: "utf8" }
      ).status,
      0
    );

    await writeFile(join(seedDir, "src", "b.ts"), "export const b = 2;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: add b module");
    git(seedDir, "push", "--quiet", "origin", "main");
    const bHead = git(seedDir, "rev-parse", "HEAD");

    const sshPartialCheck = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "check", partialSsh, "--prepare-only", "--immediate"],
      { env: env2, encoding: "utf8" }
    );
    assert.equal(sshPartialCheck.status, 0, sshPartialCheck.stderr);
    const sshPartialJson = JSON.parse(sshPartialCheck.stdout);
    assert.equal(sshPartialJson.outcome, "prepared");
    assert.equal(sshPartialJson.strategy, "stage1_diff");
    assert.equal(sshPartialJson.usedTempWorktree, true);
    assert.equal(sshPartialJson.targetCommit, bHead);
    assert.deepEqual(sshPartialJson.diff.changedFiles, ["src/b.ts"]);
  });
});

test("detached background check spawn options set windowsHide: true, use a neutral cwd, and harden Windows CWD lookup", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const opts = buildDetachedCheckSpawnOptions("/tmp/untrusted-repo", {
      homeDir,
      platform: "win32",
      env: { PATH: "C:\\Program Files\\Git\\cmd" },
    });
    assert.equal(opts.detached, true);
    assert.equal(opts.stdio, "ignore");
    assert.equal(opts.windowsHide, true);
    assert.notEqual(opts.cwd, "/tmp/untrusted-repo", "detached check must never inherit the checkout as cwd");
    assert.equal(opts.cwd, sharedArchitecturePaths(homeDir).rootDir);
    assert.equal(opts.env.NoDefaultCurrentDirectoryInExePath, "1");

    // git and taskkill resolve to absolute Windows paths (never bare CWD names) and carry NoDefaultCurrentDirectoryInExePath=1.
    const gitExe = "C:\\Program Files\\Git\\cmd\\git.exe";
    const taskkillExe = "C:\\Windows\\System32\\taskkill.exe";
    const winEnv = {
      PATH: "C:\\Program Files\\Git\\cmd;C:\\Windows\\System32",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      SystemRoot: "C:\\Windows",
    };
    const resolvedGit = resolveGitExecutable(winEnv, {
      platform: "win32",
      isFileFn: (p) => p.toLowerCase() === gitExe.toLowerCase(),
    });
    assert.equal(resolvedGit, gitExe);
    assert.equal(
      resolveGitExecutable({ PATH: "C:\\empty", PATHEXT: ".EXE" }, { platform: "win32", isFileFn: () => false }),
      null,
      "missing git on PATH must not fall back to bare git (which searches CWD on Windows)"
    );
    assert.equal(
      resolveTaskkillPath(winEnv, {
        platform: "win32",
        isFileFn: (p) => p.toLowerCase() === taskkillExe.toLowerCase(),
      }),
      taskkillExe
    );

    const gitSpec = buildGitSpawnSpec("C:\\untrusted-repo", ["status"], {
      env: winEnv,
      platform: "win32",
      isFileFn: (p) => p.toLowerCase() === gitExe.toLowerCase(),
      neutralCwd: "C:\\Temp",
    });
    assert.equal(gitSpec.command, gitExe);
    assert.equal(gitSpec.options.cwd, "C:\\Temp");
    assert.equal(gitSpec.options.env.NoDefaultCurrentDirectoryInExePath, "1");
    assert.equal(nonInteractiveGitEnv(winEnv, { platform: "win32" }).NoDefaultCurrentDirectoryInExePath, "1");
  });
});

test("cross-machine updating claim keeps commit note parseable, prevents duplicate teammate Stage 2 runs, and lets a machine recover from its own leftover claim", async () => {
  const legacyNote = "compared at 13d3fb2 (base 13d3fb2) [updating to a69da80 since 2026-11-29T00:10:00.000Z] on 2026-11-28";
  const parsedLegacy = parseUpdatingClaim(legacyNote);
  assert.deepEqual(parsedLegacy, { targetCommit: "a69da80", claimedAt: "2026-11-29T00:10:00.000Z", machineId: null });
  assert.equal(isPeerClaimFresh(parsedLegacy, Date.parse("2026-11-29T00:25:00.000Z")), true);
  assert.equal(isPeerClaimFresh(parsedLegacy, Date.parse("2026-11-29T00:45:00.000Z")), false);

  const claimNote = "compared at 13d3fb2 (base 13d3fb2) [updating to a69da80 since 2026-11-29T00:10:00.000Z by deadbeefcafebabe] on 2026-11-28";
  const parsedClaim = parseUpdatingClaim(claimNote);
  assert.deepEqual(parsedClaim, {
    targetCommit: "a69da80",
    claimedAt: "2026-11-29T00:10:00.000Z",
    machineId: "deadbeefcafebabe",
  });
  assert.equal(isPeerClaimFresh(parsedClaim, Date.parse("2026-11-29T00:25:00.000Z"), { ownMachineId: "0123456789abcdef" }), true);
  assert.equal(isPeerClaimFresh(parsedClaim, Date.parse("2026-11-29T00:25:00.000Z"), { ownMachineId: "deadbeefcafebabe" }), false);

  const manualClaim = parseUpdatingClaim(
    "compared at 13d3fb2 (base 13d3fb2) [updating to a69da80 since 2026-11-29T00:10:00.000Z by manual] on 2026-11-28"
  );
  assert.deepEqual(manualClaim, {
    targetCommit: "a69da80",
    claimedAt: "2026-11-29T00:10:00.000Z",
    machineId: "manual",
  });
  assert.equal(isPeerClaimFresh(manualClaim, Date.parse("2026-11-29T00:25:00.000Z"), { ownMachineId: "0123456789abcdef" }), true);

  const liveVerdict = extractDocumentVerdict(DOC_1, {
    id: DOC_1,
    title: "team-app",
    rootNodeId: "r",
    nodes: [
      {
        id: "r",
        elements: [
          { properties: { text: "**Checked:** 2026-11-28" } },
          { properties: { text: claimNote } },
        ],
      },
    ],
  });
  assert.equal(liveVerdict?.commit, "13d3fb2");
  assert.equal(liveVerdict?.mergeBase, "13d3fb2");
  assert.equal(liveVerdict?.checkedAt, "2026-11-28");
  assert.deepEqual(liveVerdict?.updatingClaim, parsedClaim);

  // Two machines (separate HOMEs + clones): while Ana's claim is fresh, Ben yields with peer_updating
  // without marking the commit checked; Ben's OWN leftover claim recovers immediately after a failed Stage 2.
  await withTempDir(async (dir) => {
    const benHome = join(dir, "ben-home");
    const benMachineId = await getOrCreateMachineId({ homeDir: benHome });
    assert.match(benMachineId, /^[0-9a-f]{16}$/);
    assert.equal(await getOrCreateMachineId({ homeDir: benHome }), benMachineId, "machineId must persist stably");
    if (process.platform !== "win32") {
      const idStat = await stat(sharedArchitecturePaths(benHome).machineIdFile);
      assert.equal(idStat.mode & 0o777, 0o600);
    }

    const { seedDir, cloneDir: benClone, baseCommit } = await setupBareOriginAndClone(dir);
    let clockMs = Date.parse("2026-11-29T00:15:00.000Z");
    const now = () => clockMs;
    await setAutoUpdatePreference(
      DOC_1,
      {
        enabled: true,
        consentedBy: "consent",
        title: "demo-app",
        verdict: { state: "current", checkedAt: "2026-11-28", commit: baseCommit.slice(0, 7) },
        lastCheckedDefaultCommit: baseCommit,
      },
      { homeDir: benHome, now }
    );

    await writeFile(join(seedDir, "src", "webhook.ts"), "export const webhook = true;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: add webhook queue");
    git(seedDir, "push", "--quiet", "origin", "main");
    const mergeHead = git(seedDir, "rev-parse", "HEAD");

    // 1. Live canvas shows Ana's fresh claim -> Ben yields at zero AI cost, keeps baseCommit as lastCheckedDefaultCommit.
    let benWorkerCalls = 0;
    const whileAnaClaimed = await runAutoArchitectureSync(benClone, {
      homeDir: benHome,
      now,
      immediate: true,
      fetchLiveCanvas: async () => ({
        document: {
          id: DOC_1,
          title: "demo-app",
          rootNodeId: "r",
          nodes: [
            {
              id: "r",
              elements: [
                { properties: { text: "**Checked:** 2026-11-28" } },
                {
                  properties: {
                    text: `compared at ${baseCommit.slice(0, 7)} (base ${baseCommit.slice(0, 7)}) [updating to ${mergeHead.slice(0, 7)} since 2026-11-29T00:14:00.000Z by deadbeefcafebabe] on 2026-11-28`,
                  },
                },
              ],
            },
          ],
        },
      }),
      runWorker: async () => {
        benWorkerCalls += 1;
        return { outcome: "updated" };
      },
    });
    assert.equal(whileAnaClaimed.outcome, "peer_updating");
    assert.equal(whileAnaClaimed.zeroAiCost, true);
    assert.equal(benWorkerCalls, 0);
    const benStateDuring = await readSharedState(DOC_1, { homeDir: benHome });
    assert.equal(benStateDuring?.lastCheckedDefaultCommit, baseCommit, "must NOT mark commit checked while peer is updating");

    // 1b. A manual update's fresh claim ("by manual") also makes Auto-update yield instead of colliding.
    const whileManualClaimed = await runAutoArchitectureSync(benClone, {
      homeDir: benHome,
      now,
      immediate: true,
      fetchLiveCanvas: async () => ({
        document: {
          id: DOC_1,
          title: "demo-app",
          rootNodeId: "r",
          nodes: [
            {
              id: "r",
              elements: [
                { properties: { text: "**Checked:** 2026-11-28" } },
                {
                  properties: {
                    text: `compared at ${baseCommit.slice(0, 7)} (base ${baseCommit.slice(0, 7)}) [updating to ${mergeHead.slice(0, 7)} since 2026-11-29T00:14:00.000Z by manual] on 2026-11-28`,
                  },
                },
              ],
            },
          ],
        },
      }),
      runWorker: async () => {
        benWorkerCalls += 1;
        return { outcome: "updated" };
      },
    });
    assert.equal(whileManualClaimed.outcome, "peer_updating");
    assert.equal(benWorkerCalls, 0);

    // 2. Worker-returned peer_updating (e.g. CONFLICT when claiming) also keeps baseCommit unchecked.
    const conflictRun = await runAutoArchitectureSync(benClone, {
      homeDir: benHome,
      now,
      immediate: true,
      runWorker: async () => ({ outcome: "peer_updating", summary: "Peer won expectedRevision claim" }),
    });
    assert.equal(conflictRun.outcome, "peer_updating");
    const benStateAfterConflict = await readSharedState(DOC_1, { homeDir: benHome });
    assert.equal(benStateAfterConflict?.lastCheckedDefaultCommit, baseCommit);

    // 2b. Single-machine failure recovery: Ben's own Stage 2 fails after writing its own machineId claim;
    // 5 minutes later on the SAME HOME (well inside 30 min), Ben ignores its own leftover marker and succeeds.
    const seenMachineIds = [];
    const failedOwnRun = await runAutoArchitectureSync(benClone, {
      homeDir: benHome,
      now,
      immediate: true,
      runWorker: async (ctx) => {
        seenMachineIds.push(ctx.machineId);
        return { outcome: "error", error: { code: "transient_error", message: "API 529 overloaded", source: "ai_runtime" } };
      },
    });
    assert.equal(failedOwnRun.outcome, "transient_error");
    assert.equal(seenMachineIds[0], benMachineId);

    clockMs = Date.parse("2026-11-29T00:20:00.000Z"); // only 5 minutes later (< 30m TTL!)
    let retryWorkerRan = false;
    const ownRecovery = await runAutoArchitectureSync(benClone, {
      homeDir: benHome,
      now,
      immediate: true,
      force: true,
      fetchLiveCanvas: async () => ({
        document: {
          id: DOC_1,
          title: "demo-app",
          rootNodeId: "r",
          nodes: [
            {
              id: "r",
              elements: [
                { properties: { text: "**Checked:** 2026-11-28" } },
                {
                  properties: {
                    text: `compared at ${baseCommit.slice(0, 7)} (base ${baseCommit.slice(0, 7)}) [updating to ${mergeHead.slice(0, 7)} since 2026-11-29T00:15:00.000Z by ${benMachineId}] on 2026-11-28`,
                  },
                },
              ],
            },
          ],
        },
      }),
      runWorker: async (ctx) => {
        retryWorkerRan = true;
        assert.equal(ctx.machineId, benMachineId);
        return {
          outcome: "updated",
          verdict: { state: "current", checkedAt: "2026-11-29", commit: ctx.shortTargetCommit, mergeBase: ctx.shortTargetCommit },
        };
      },
    });
    assert.equal(retryWorkerRan, true, "same machine must not block itself on its own leftover claim");
    assert.equal(ownRecovery.outcome, "updated");

    // 3. Stale peer claim (>30m old after another machine crashed) also lets Ben take over on a new commit!
    await writeFile(join(seedDir, "src", "billing.ts"), "export const billing = true;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: add billing service");
    git(seedDir, "push", "--quiet", "origin", "main");
    const mergeHead2 = git(seedDir, "rev-parse", "HEAD");

    clockMs = Date.parse("2026-11-29T01:05:00.000Z");
    const staleTakeover = await runAutoArchitectureSync(benClone, {
      homeDir: benHome,
      now,
      immediate: true,
      fetchLiveCanvas: async () => ({
        document: {
          id: DOC_1,
          title: "demo-app",
          rootNodeId: "r",
          nodes: [
            {
              id: "r",
              elements: [
                { properties: { text: "**Checked:** 2026-11-29" } },
                {
                  properties: {
                    text: `compared at ${mergeHead.slice(0, 7)} (base ${mergeHead.slice(0, 7)}) [updating to ${mergeHead2.slice(0, 7)} since 2026-11-29T00:25:00.000Z by deadbeefcafebabe] on 2026-11-29`,
                  },
                },
              ],
            },
          ],
        },
      }),
      runWorker: async (ctx) => ({
        outcome: "updated",
        verdict: { state: "current", checkedAt: "2026-11-29", commit: ctx.shortTargetCommit, mergeBase: ctx.shortTargetCommit },
      }),
    });
    assert.equal(staleTakeover.outcome, "updated");
    const benStateAfterTakeover = await readSharedState(DOC_1, { homeDir: benHome });
    assert.equal(benStateAfterTakeover?.lastCheckedDefaultCommit, mergeHead2);
  });
});

test("createCleanCheckout skips Git LFS smudge/process filters and keeps committed pointer files", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const repoDir = join(dir, "lfs-repo");
    await mkdir(join(repoDir, "assets"), { recursive: true });
    git(repoDir, "init", "--initial-branch=main");
    const pointerText = "version https://git-lfs.github.com/spec/v1\noid sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nsize 1073741824\n";
    await writeFile(join(repoDir, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n", "utf8");
    await writeFile(join(repoDir, "assets", "weights.bin"), pointerText, "utf8");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "feat: add lfs pointer fixture");
    const headSha = git(repoDir, "rev-parse", "HEAD");

    // Configure failing repository-level LFS filters (simulating git-lfs smudge/process without requiring git-lfs installed).
    const failCmd = `"${process.execPath.replace(/\\/g, "/")}" -e "process.exit(1)"`;
    git(repoDir, "config", "filter.lfs.smudge", failCmd);
    git(repoDir, "config", "filter.lfs.process", failCmd);
    git(repoDir, "config", "filter.lfs.required", "true");

    const checkout = await createCleanCheckout(repoDir, headSha, {
      homeDir,
      documentId: DOC_1,
    });
    try {
      assert.equal(checkout.isTemp, true);
      const checkedOut = await readFile(join(checkout.path, "assets", "weights.bin"), "utf8");
      assert.equal(checkedOut, pointerText, "temporary worktree must retain the committed LFS pointer text");
    } finally {
      await checkout.cleanup();
    }
  });
});

test("quietRemoteFetch preserves engineer FETCH_HEAD and falls back cleanly on Git < 2.29", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { seedDir, cloneDir, baseCommit } = await setupBareOriginAndClone(dir);

    // Create a PR branch on origin and fetch it into the engineer's clone so FETCH_HEAD points to it.
    git(seedDir, "checkout", "-b", "pr-42");
    await writeFile(join(seedDir, "src", "pr42.ts"), "export const pr = 42;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: pr 42");
    git(seedDir, "push", "--quiet", "origin", "pr-42");
    const prHead = git(seedDir, "rev-parse", "HEAD");

    git(cloneDir, "fetch", "--quiet", "origin", "refs/heads/pr-42");
    const fetchHeadBefore = await readFile(join(cloneDir, ".git", "FETCH_HEAD"), "utf8");
    assert.ok(fetchHeadBefore.includes(prHead), "FETCH_HEAD must start on the engineer's fetched PR commit");

    // Teammate pushes a new commit to main.
    git(seedDir, "checkout", "main");
    await writeFile(join(seedDir, "src", "main-new.ts"), "export const mainNew = true;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: new commit on main");
    git(seedDir, "push", "--quiet", "origin", "main");
    const newMain = git(seedDir, "rev-parse", "HEAD");
    assert.notEqual(newMain, baseCommit);

    await setAutoUpdatePreference(
      DOC_1,
      { enabled: true, consentedBy: "consent", title: "demo-app", lastCheckedDefaultCommit: baseCommit },
      { homeDir }
    );

    const checkRes = await runAutoArchitectureSync(cloneDir, { homeDir, immediate: true });
    assert.equal(checkRes.outcome, "prepared");
    assert.equal(checkRes.targetCommit, newMain);
    assert.equal(git(cloneDir, "rev-parse", "refs/remotes/origin/main"), newMain);
    const fetchHeadAfter = await readFile(join(cloneDir, ".git", "FETCH_HEAD"), "utf8");
    assert.equal(fetchHeadAfter, fetchHeadBefore, "background check must NOT overwrite engineer FETCH_HEAD");

    // Verify Git < 2.29 fallback when --no-write-fetch-head exits 129.
    const fetchArgsSeen = [];
    const fallbackRes = await quietRemoteFetch(cloneDir, {
      gitRunner: async (_cwd, args) => {
        if (args[0] === "symbolic-ref") return { ok: true, code: 0, stdout: "refs/remotes/origin/main\n", stderr: "" };
        if (args[0] === "remote") return { ok: true, code: 0, stdout: "origin\n", stderr: "" };
        if (args[0] === "fetch") {
          fetchArgsSeen.push(args);
          if (args.includes("--no-write-fetch-head")) {
            return { ok: false, code: 129, stdout: "", stderr: "error: unknown option `no-write-fetch-head'" };
          }
          return { ok: true, code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "rev-parse" && args.includes("--short")) {
          return { ok: true, code: 0, stdout: `${newMain.slice(0, 7)}\n`, stderr: "" };
        }
        if (args[0] === "rev-parse") return { ok: true, code: 0, stdout: `${newMain}\n`, stderr: "" };
        return { ok: false, code: 1, stdout: "", stderr: "" };
      },
    });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.fetched, true);
    assert.equal(fetchArgsSeen.length, 2);
    assert.equal(fetchArgsSeen[0].includes("--no-recurse-submodules"), true);
    assert.equal(fetchArgsSeen[1].includes("--no-recurse-submodules"), true);
    assert.equal(fetchArgsSeen[0].includes("--no-write-fetch-head"), true);
    assert.equal(fetchArgsSeen[1].includes("--no-write-fetch-head"), false);
  });
});

test("background diff preview and temp checkout never run diff.external, textconv drivers, or custom smudge filters", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { seedDir, cloneDir } = await setupBareOriginAndClone(dir);

    // Commit a file tagged with a custom diff + filter driver (like git-crypt) in base.
    await writeFile(join(seedDir, ".gitattributes"), "*.secret diff=decrypt filter=decrypt\n", "utf8");
    await writeFile(join(seedDir, "config.secret"), "ENCRYPTED-1\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "chore: add encrypted config");
    git(seedDir, "push", "--quiet", "origin", "main");
    const baseCommit = git(seedDir, "rev-parse", "HEAD");
    git(cloneDir, "pull", "--quiet", "origin", "main");

    // Configure marker-writing scripts for textconv, custom smudge filter, and diff.external in the clone.
    const markerFile = join(dir, "driver-ran.log");
    const driverScript = join(dir, "driver.mjs");
    await writeFile(
      driverScript,
      [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(markerFile)}, process.argv.slice(2).join(" ") + "\\n");`,
        'process.stdout.write("PLAINTEXT-SECRET-DECRYPTED\\n");',
      ].join("\n"),
      "utf8"
    );
    const nodeCmd = `"${process.execPath.replace(/\\/g, "/")}" "${driverScript.replace(/\\/g, "/")}"`;
    git(cloneDir, "config", "diff.decrypt.textconv", `${nodeCmd} textconv`);
    git(cloneDir, "config", "filter.decrypt.smudge", `${nodeCmd} smudge`);
    git(cloneDir, "config", "diff.external", `${nodeCmd} extdiff`);

    // Teammate modifies both config.secret and src/b.ts on main.
    await writeFile(join(seedDir, "config.secret"), "ENCRYPTED-2\n", "utf8");
    await writeFile(join(seedDir, "src", "b.ts"), "export const b = 2;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: update config and b");
    git(seedDir, "push", "--quiet", "origin", "main");
    const newMain = git(seedDir, "rev-parse", "HEAD");

    await setAutoUpdatePreference(
      DOC_1,
      { enabled: true, consentedBy: "consent", title: "demo-app", lastCheckedDefaultCommit: baseCommit },
      { homeDir }
    );

    const prepRes = await runAutoArchitectureSync(cloneDir, { homeDir, immediate: true });
    assert.equal(prepRes.outcome, "prepared");
    assert.equal(prepRes.targetCommit, newMain);
    assert.ok(prepRes.diff.patchPreview.startsWith("diff --git "), "patch preview must stay a unified diff despite diff.external");
    assert.equal(prepRes.diff.patchPreview.includes("PLAINTEXT-SECRET-DECRYPTED"), false);

    // Also verify createCleanCheckout leaves encrypted file untouched (does not invoke filter.decrypt.smudge).
    const checkout = await createCleanCheckout(cloneDir, newMain, { homeDir, documentId: DOC_1 });
    try {
      const secretText = await readFile(join(checkout.path, "config.secret"), "utf8");
      assert.equal(secretText, "ENCRYPTED-2\n");
    } finally {
      await checkout.cleanup();
    }

    let markerExists = true;
    try {
      await access(markerFile);
    } catch {
      markerExists = false;
    }
    assert.equal(markerExists, false, "diff.external, textconv, and custom smudge drivers must NEVER execute");
  });
});

test("background git fetch uses --no-recurse-submodules and never fetches submodule remotes", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const subOrigin = join(dir, "sub-origin.git");
    const subSeed = join(dir, "sub-seed");
    const superOrigin = join(dir, "super-origin.git");
    const superSeed = join(dir, "super-seed");
    const superClone = join(dir, "super-clone");
    const gitCfg = join(dir, "gitconfig");
    await writeFile(gitCfg, "[protocol \"file\"]\n\tallow = always\n", "utf8");
    const fileProtoEnv = { ...process.env, HOME: homeDir, GIT_CONFIG_GLOBAL: gitCfg };
    const gitWithFileProto = (cwd, ...args) =>
      execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
        env: {
          ...fileProtoEnv,
          GIT_AUTHOR_NAME: "Test Dev",
          GIT_AUTHOR_EMAIL: "dev@example.test",
          GIT_COMMITTER_NAME: "Test Dev",
          GIT_COMMITTER_EMAIL: "dev@example.test",
        },
      }).trim();

    await mkdir(subOrigin, { recursive: true });
    await mkdir(subSeed, { recursive: true });
    await mkdir(superOrigin, { recursive: true });
    await mkdir(superSeed, { recursive: true });
    gitWithFileProto(subOrigin, "init", "--bare", "--initial-branch=main");
    gitWithFileProto(subSeed, "init", "--initial-branch=main");
    gitWithFileProto(subSeed, "remote", "add", "origin", subOrigin);
    await writeFile(join(subSeed, "lib.ts"), "export const v = 1;\n", "utf8");
    gitWithFileProto(subSeed, "add", ".");
    gitWithFileProto(subSeed, "commit", "-m", "chore: sub v1");
    gitWithFileProto(subSeed, "push", "--quiet", "-u", "origin", "main");
    const subCommit1 = gitWithFileProto(subSeed, "rev-parse", "HEAD");

    gitWithFileProto(superOrigin, "init", "--bare", "--initial-branch=main");
    gitWithFileProto(superSeed, "init", "--initial-branch=main");
    gitWithFileProto(superSeed, "remote", "add", "origin", superOrigin);
    await mkdir(join(superSeed, ".unpaged"), { recursive: true });
    await mkdir(join(superSeed, "src"), { recursive: true });
    await writeFile(
      join(superSeed, ".unpaged", "architecture.json"),
      JSON.stringify({ documentId: DOC_1, title: "sub-app", skip: [] }),
      "utf8"
    );
    await writeFile(join(superSeed, "src", "index.ts"), "export const app = 1;\n", "utf8");
    gitWithFileProto(superSeed, "submodule", "add", subOrigin, "vendor/lib");
    gitWithFileProto(superSeed, "add", ".");
    gitWithFileProto(superSeed, "commit", "-m", "chore: initial with submodule");
    gitWithFileProto(superSeed, "push", "--quiet", "-u", "origin", "main");
    const superBase = gitWithFileProto(superSeed, "rev-parse", "HEAD");

    gitWithFileProto(dir, "clone", "--quiet", "--recurse-submodules", superOrigin, superClone);
    const subInClone = join(superClone, "vendor", "lib");
    assert.equal(gitWithFileProto(subInClone, "rev-parse", "refs/remotes/origin/main"), subCommit1);

    // Teammate pushes a new commit to the submodule remote and bumps the submodule pointer on superproject main.
    await writeFile(join(subSeed, "lib.ts"), "export const v = 2;\n", "utf8");
    gitWithFileProto(subSeed, "add", ".");
    gitWithFileProto(subSeed, "commit", "-m", "feat: sub v2");
    gitWithFileProto(subSeed, "push", "--quiet", "origin", "main");
    const subCommit2 = gitWithFileProto(subSeed, "rev-parse", "HEAD");
    assert.notEqual(subCommit2, subCommit1);

    gitWithFileProto(join(superSeed, "vendor", "lib"), "pull", "--quiet", "origin", "main");
    await writeFile(join(superSeed, "src", "index.ts"), "export const app = 2;\n", "utf8");
    gitWithFileProto(superSeed, "add", "vendor/lib", "src/index.ts");
    gitWithFileProto(superSeed, "commit", "-m", "chore: bump submodule and app");
    gitWithFileProto(superSeed, "push", "--quiet", "origin", "main");
    const superHead2 = gitWithFileProto(superSeed, "rev-parse", "HEAD");

    await setAutoUpdatePreference(
      DOC_1,
      { enabled: true, consentedBy: "consent", title: "sub-app", lastCheckedDefaultCommit: superBase },
      { homeDir }
    );

    const cliCheck = spawnSync(
      process.execPath,
      [SYNC_CLI_PATH, "check", superClone, "--prepare-only", "--immediate"],
      { encoding: "utf8", env: fileProtoEnv }
    );
    assert.equal(cliCheck.status, 0, cliCheck.stderr);
    const checkJson = JSON.parse(cliCheck.stdout);
    assert.equal(checkJson.outcome, "prepared");
    assert.equal(checkJson.targetCommit, superHead2);
    assert.equal(gitWithFileProto(superClone, "rev-parse", "refs/remotes/origin/main"), superHead2);
    assert.equal(
      gitWithFileProto(subInClone, "rev-parse", "refs/remotes/origin/main"),
      subCommit1,
      "submodule's origin/main must remain untouched (background fetch must never contact submodule remotes)"
    );
  });
});

test("worktree cleanup and orphan sweep never prune an engineer's missing/unmounted linked worktree", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { cloneDir, baseCommit } = await setupBareOriginAndClone(dir);

    // Create an engineer's own linked worktree with a staged file, then move its folder away ("unplugged drive").
    const usbWorktree = join(dir, "feature-usb");
    const usbUnplugged = join(dir, "feature-usb-unplugged");
    git(cloneDir, "worktree", "add", "-b", "feature-usb", usbWorktree, "HEAD");
    await writeFile(join(usbWorktree, "src", "staged-usb.ts"), "export const staged = true;\n", "utf8");
    git(usbWorktree, "add", "src/staged-usb.ts");
    await rename(usbWorktree, usbUnplugged);

    // 1. Normal createCleanCheckout + cleanup() must remove only the plugin's own worktree.
    const checkout1 = await createCleanCheckout(cloneDir, baseCommit, { homeDir, documentId: DOC_1 });
    await checkout1.cleanup();

    // 2. Crashed orphan whose folder is gone (so `git worktree remove --force` fails and falls back to
    //    removeOwnedWorktreeAdminEntry) must remove ONLY the plugin's admin entry, never feature-usb's!
    const checkout2 = await createCleanCheckout(cloneDir, baseCommit, {
      homeDir,
      documentId: DOC_1,
      pid: 999999,
      now: () => Date.now() - 2 * 60 * 60 * 1000,
    });
    const orphanPath = checkout2.path;
    await rm(orphanPath, { recursive: true, force: true });
    const swept = await sweepOrphanWorktrees({ homeDir, isPidAlive: () => false });
    assert.equal(swept.swept, 1);

    // Plug the engineer's linked worktree back in: registration and staged changes must still be intact!
    await rename(usbUnplugged, usbWorktree);
    const worktreeList = git(cloneDir, "worktree", "list", "--porcelain");
    assert.ok(worktreeList.includes("branch refs/heads/feature-usb"), "engineer linked worktree must stay registered");
    assert.equal(worktreeList.includes(checkout1.path), false, "cleaned plugin worktree must be gone");
    assert.equal(worktreeList.includes(orphanPath), false, "swept plugin worktree admin entry must be gone");
    const usbStatus = git(usbWorktree, "status", "--porcelain");
    assert.ok(usbStatus.includes("A  src/staged-usb.ts"), "engineer staged changes in linked worktree must survive");
  });
});

test("turning Auto-update off aborts an in-progress run cleanly without recording a transient error", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { seedDir, cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    await setAutoUpdatePreference(
      DOC_1,
      { enabled: true, consentedBy: "consent", title: "demo-app", lastCheckedDefaultCommit: baseCommit },
      { homeDir }
    );

    await writeFile(join(seedDir, "src", "service.ts"), "export const service = 1;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: add service");
    git(seedDir, "push", "--quiet", "origin", "main");

    let abortedInsideWorker = false;
    const syncRes = await runAutoArchitectureSync(cloneDir, {
      homeDir,
      immediate: true,
      optOutCheckIntervalMs: 30,
      runWorker: async (ctx) => {
        await setAutoUpdatePreference(DOC_1, { enabled: false, title: "demo-app" }, { homeDir });
        await new Promise((resolvePromise) => {
          if (ctx.signal?.aborted) {
            abortedInsideWorker = true;
            resolvePromise();
            return;
          }
          ctx.signal?.addEventListener(
            "abort",
            () => {
              abortedInsideWorker = true;
              resolvePromise();
            },
            { once: true }
          );
          setTimeout(resolvePromise, 1500);
        });
        return { error: new Error("aborted") };
      },
    });

    assert.equal(abortedInsideWorker, true, "turning Auto-update off must abort the worker signal");
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.outcome, "stopped");
    const finalState = await readSharedState(DOC_1, { homeDir });
    assert.equal(finalState?.autoUpdate, false);
    assert.equal(finalState?.lastOutcome, "stopped");
    assert.equal(finalState?.error, null, "stopping on opt-out must NOT write a transient error record");
    const lockAfter = await readCanvasLock(DOC_1, { homeDir });
    assert.equal(lockAfter.locked, false, "lock must be released immediately");
  });
});

test("quietRemoteFetch uses a multi-minute fetch timeout, skips only remote fetch during backoff, and still processes local commits", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { seedDir, cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    let clockMs = Date.parse("2026-11-29T03:00:00.000Z");
    const now = () => clockMs;
    await setAutoUpdatePreference(
      DOC_1,
      { enabled: true, consentedBy: "consent", title: "demo-app", lastCheckedDefaultCommit: baseCommit },
      { homeDir, now }
    );

    let currentOriginRef = baseCommit;
    const fetchTimeoutsSeen = [];
    let shouldTimeOut = true;
    const stubGitRunner = async (_cwd, args, opts = {}) => {
      if (args[0] === "remote") return { ok: true, code: 0, stdout: "origin\n", stderr: "" };
      if (args[0] === "symbolic-ref") return { ok: true, code: 0, stdout: "refs/remotes/origin/main\n", stderr: "" };
      if (args[0] === "fetch") {
        fetchTimeoutsSeen.push(opts.timeoutMs);
        if (shouldTimeOut) {
          return { ok: false, code: 1, timedOut: true, stdout: "", stderr: "timed out" };
        }
        return { ok: true, code: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (args[0] === "rev-parse" && args.includes("--short")) {
        return { ok: true, code: 0, stdout: `${currentOriginRef.slice(0, 7)}\n`, stderr: "" };
      }
      if (args[0] === "rev-parse") return { ok: true, code: 0, stdout: `${currentOriginRef}\n`, stderr: "" };
      if (args[0] === "merge-base") return { ok: false, code: 1, stdout: "", stderr: "" };
      return { ok: false, code: 1, stdout: "", stderr: "" };
    };

    // 1. Timed-out fetch gets the multi-minute timeout and records a transient backoff instead of returning already_up_to_date.
    const first = await runAutoArchitectureSync(cloneDir, { homeDir, now, gitRunner: stubGitRunner });
    assert.equal(first.ok, false);
    assert.equal(first.outcome, "transient_error");
    assert.equal(first.error?.code, "git_fetch_timeout");
    assert.equal(fetchTimeoutsSeen.length, 1);
    assert.equal(fetchTimeoutsSeen[0], DEFAULT_FETCH_TIMEOUT_MS);
    assert.ok(fetchTimeoutsSeen[0] >= 120_000, "background git fetch timeout must allow multi-minute packs");

    // 2. A second check 5 minutes later (inside 15m backoff) skips remote fetch, uses local refs, and preserves the backoff record.
    clockMs += 5 * 60 * 1000;
    const second = await runAutoArchitectureSync(cloneDir, { homeDir, now, gitRunner: stubGitRunner });
    assert.equal(second.ok, true);
    assert.equal(second.outcome, "already_up_to_date");
    assert.equal(fetchTimeoutsSeen.length, 1, "must not re-run git fetch while timeout backoff is active");
    assert.equal(
      (await readSharedState(DOC_1, { homeDir }))?.error?.code,
      "git_fetch_timeout",
      "must keep git_fetch_timeout backoff until a remote fetch actually succeeds"
    );

    // 2b. Engineer's own `git fetch` advances local origin/main while backoff is active -> non-immediate check
    // skips background git fetch AND still targets the new local commit immediately (no 15-60m hold!).
    await writeFile(join(seedDir, "src", "pulled.ts"), "export const pulled = true;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: engineer pulled commit");
    git(seedDir, "push", "--quiet", "origin", "main");
    git(cloneDir, "fetch", "--quiet", "origin");
    currentOriginRef = git(cloneDir, "rev-parse", "refs/remotes/origin/main");

    clockMs += 60 * 1000;
    const localProgress = await runAutoArchitectureSync(cloneDir, { homeDir, now, gitRunner: stubGitRunner });
    assert.equal(localProgress.ok, true);
    assert.equal(localProgress.outcome, "coalescing");
    assert.equal(localProgress.targetCommit, currentOriginRef);
    assert.equal(fetchTimeoutsSeen.length, 1, "must still skip remote fetch while backoff is active");
    assert.equal((await readSharedState(DOC_1, { homeDir }))?.error?.code, "git_fetch_timeout");

    // 3. After the 15-minute backoff expires, fetch runs again, succeeds, and clears git_fetch_timeout.
    shouldTimeOut = false;
    currentOriginRef = baseCommit;
    clockMs += 11 * 60 * 1000;
    const third = await runAutoArchitectureSync(cloneDir, { homeDir, now, gitRunner: stubGitRunner });
    assert.equal(third.ok, true);
    assert.equal(third.outcome, "already_up_to_date");
    assert.equal(fetchTimeoutsSeen.length, 2);
    const settledState = await readSharedState(DOC_1, { homeDir });
    assert.equal(settledState?.error, null);
  });
});

test("per-repository fetch lock prevents overlapping checks from running duplicate git fetch downloads", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    await setAutoUpdatePreference(
      DOC_1,
      { enabled: true, consentedBy: "consent", title: "demo-app", lastCheckedDefaultCommit: baseCommit },
      { homeDir }
    );

    let fetchCalls = 0;
    let notifyFetchStarted;
    let releaseFetch;
    const fetchStarted = new Promise((r) => {
      notifyFetchStarted = r;
    });
    const fetchGate = new Promise((r) => {
      releaseFetch = r;
    });

    const slowFetchRunner = async (_cwd, args) => {
      if (args[0] === "remote") return { ok: true, code: 0, stdout: "origin\n", stderr: "" };
      if (args[0] === "symbolic-ref") return { ok: true, code: 0, stdout: "refs/remotes/origin/main\n", stderr: "" };
      if (args[0] === "fetch") {
        fetchCalls += 1;
        notifyFetchStarted();
        await fetchGate;
        return { ok: true, code: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (args[0] === "rev-parse" && args.includes("--short")) {
        return { ok: true, code: 0, stdout: `${baseCommit.slice(0, 7)}\n`, stderr: "" };
      }
      if (args[0] === "rev-parse") return { ok: true, code: 0, stdout: `${baseCommit}\n`, stderr: "" };
      return { ok: false, code: 1, stdout: "", stderr: "" };
    };

    // Start check #1; wait until it holds the per-repository fetch lock inside git fetch.
    const firstPromise = runAutoArchitectureSync(cloneDir, { homeDir, gitRunner: slowFetchRunner });
    await fetchStarted;
    assert.equal(fetchCalls, 1);

    // Start check #2 while check #1 is still fetching -> must skip git fetch and finish with local refs!
    const secondRes = await runAutoArchitectureSync(cloneDir, { homeDir, gitRunner: slowFetchRunner });
    assert.equal(secondRes.ok, true);
    assert.equal(secondRes.outcome, "already_up_to_date");
    assert.equal(fetchCalls, 1, "overlapping check must NOT start a second concurrent git fetch");

    releaseFetch();
    const firstRes = await firstPromise;
    assert.equal(firstRes.ok, true);
    assert.equal(firstRes.outcome, "already_up_to_date");
  });
});

test("blobless sparse clone (scalar layout) stops with actionable error without downloading blobs outside the cone", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const originDir = join(dir, "origin.git");
    const seedDir = join(dir, "seed");
    const sparsePartial = join(dir, "blobless-sparse");
    await mkdir(originDir, { recursive: true });
    await mkdir(seedDir, { recursive: true });

    git(originDir, "init", "--bare", "--initial-branch=main");
    git(dir, "--git-dir", originDir, "config", "uploadpack.allowFilter", "true");
    git(seedDir, "init", "--initial-branch=main");
    git(seedDir, "remote", "add", "origin", originDir);

    await mkdir(join(seedDir, ".unpaged"), { recursive: true });
    await mkdir(join(seedDir, "services", "api"), { recursive: true });
    await mkdir(join(seedDir, "services", "billing"), { recursive: true });
    await writeFile(join(seedDir, ".unpaged", "architecture.json"), JSON.stringify({ documentId: DOC_1, title: "mono" }), "utf8");
    await writeFile(join(seedDir, "services", "api", "index.ts"), "export const api = 1;\n", "utf8");
    for (let i = 0; i < 20; i++) {
      await writeFile(join(seedDir, "services", "billing", `ledger-${i}.ts`), `export const row${i} = "${"x".repeat(4096)}";\n`, "utf8");
    }
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "chore: initial monorepo");
    git(seedDir, "push", "--quiet", "-u", "origin", "main");
    const baseSha = git(seedDir, "rev-parse", "HEAD");

    const fileUrl = `file://${originDir.replace(/\\/g, "/")}`;
    git(dir, "clone", "--quiet", "--filter=blob:none", "--sparse", fileUrl, sparsePartial);
    git(sparsePartial, "sparse-checkout", "set", "services/api", ".unpaged");

    // Teammate modifies a file outside the engineer's cone.
    await writeFile(join(seedDir, "services", "billing", "ledger-0.ts"), `export const row0 = "${"y".repeat(4096)}";\n`, "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: update billing ledger");
    git(seedDir, "push", "--quiet", "origin", "main");

    await setAutoUpdatePreference(
      DOC_1,
      { enabled: true, consentedBy: "consent", title: "mono", lastCheckedDefaultCommit: baseSha },
      { homeDir }
    );

    const parseSizePack = (out) => {
      const m = out.match(/^size-pack:\s*(\d+)/m);
      return m ? Number(m[1]) : -1;
    };
    const sizePackBefore = parseSizePack(git(sparsePartial, "count-objects", "-v"));

    const res = await runAutoArchitectureSync(sparsePartial, { homeDir, immediate: true });
    assert.equal(res.ok, false);
    assert.equal(res.outcome, "actionable_error");
    assert.equal(res.error?.code, "partial_sparse_clone");
    assert.equal(res.error?.kind, "actionable");

    const sizePackAfter = parseSizePack(git(sparsePartial, "count-objects", "-v"));
    assert.equal(sizePackAfter, sizePackBefore, "must NOT download blobs outside the sparse cone into the user's repo");

    // Subsequent background checks stay quietly paused instead of retrying.
    const nextRes = await runAutoArchitectureSync(sparsePartial, { homeDir });
    assert.equal(nextRes.ok, true);
    assert.equal(nextRes.outcome, "paused_actionable_error");

    // Turning Auto-update off clears the actionable error record so the line does not stay red.
    await setAutoUpdatePreference(DOC_1, { enabled: false, title: "mono" }, { homeDir });
    const afterDisable = await readSharedState(DOC_1, { homeDir });
    assert.equal(afterDisable?.autoUpdate, false);
    assert.equal(afterDisable?.error, null);

    // CLI `enable` refuses a blobless sparse clone with a clear stderr message and keeps autoUpdate off.
    const enableAttempt = spawnSync(process.execPath, [SYNC_CLI_PATH, "enable", sparsePartial, "--by", "create"], {
      encoding: "utf8",
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
    });
    assert.equal(enableAttempt.status, 1);
    assert.match(enableAttempt.stderr, /Auto-update needs a full clone/i);
    assert.equal((await readSharedState(DOC_1, { homeDir }))?.autoUpdate, false);
  });
});

test("execGitRaw decodes large multi-byte UTF-8 diffs across chunk boundaries without U+FFFD replacement characters", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { seedDir, cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    // Write a ~240 KB file of 3-byte CJK characters so stdout crosses multiple pipe chunks.
    const cjkLine = "// アーキテクチャ設計メモ：漢字テスト確認用コメント行\n";
    await writeFile(join(seedDir, "src", "cjk.ts"), cjkLine.repeat(3000), "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: add CJK comments 漢字");
    git(seedDir, "push", "--quiet", "origin", "main");
    await setAutoUpdatePreference(
      DOC_1,
      { enabled: true, consentedBy: "consent", title: "demo-app", lastCheckedDefaultCommit: baseCommit },
      { homeDir }
    );
    const prep = await runAutoArchitectureSync(cloneDir, { homeDir, immediate: true });
    assert.equal(prep.outcome, "prepared");
    assert.equal(prep.diff.patchPreview.includes("\uFFFD"), false, "UTF-8 output must never contain U+FFFD corruption");
    assert.ok(prep.diff.patchPreview.includes("アーキテクチャ設計メモ"));
  });
});

test("createCleanCheckout creates a full temp worktree from a sparse-checkout clone without modifying the user's sparse clone", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const originDir = join(dir, "origin.git");
    const seedDir = join(dir, "seed");
    const cloneDir = join(dir, "sparse-clone");
    await mkdir(originDir, { recursive: true });
    await mkdir(seedDir, { recursive: true });
    git(originDir, "init", "--bare", "--initial-branch=main");
    git(seedDir, "init", "--initial-branch=main");
    git(seedDir, "remote", "add", "origin", originDir);

    await mkdir(join(seedDir, ".unpaged"), { recursive: true });
    await mkdir(join(seedDir, "services", "api"), { recursive: true });
    await mkdir(join(seedDir, "services", "billing"), { recursive: true });
    await mkdir(join(seedDir, "web"), { recursive: true });
    await writeFile(join(seedDir, ".unpaged", "architecture.json"), JSON.stringify({ documentId: DOC_1, title: "mono" }), "utf8");
    await writeFile(join(seedDir, "services", "api", "index.ts"), "export const api = 1;\n", "utf8");
    await writeFile(join(seedDir, "services", "billing", "charge.ts"), "export const charge = 1;\n", "utf8");
    await writeFile(join(seedDir, "web", "app.tsx"), "export const App = () => null;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "chore: initial monorepo");
    git(seedDir, "push", "--quiet", "-u", "origin", "main");
    const headSha = git(seedDir, "rev-parse", "HEAD");

    git(dir, "clone", "--quiet", originDir, cloneDir);
    git(cloneDir, "sparse-checkout", "set", "services/api", ".unpaged");

    let cloneHasBilling = true;
    try {
      await access(join(cloneDir, "services", "billing", "charge.ts"));
    } catch {
      cloneHasBilling = false;
    }
    assert.equal(cloneHasBilling, false, "user clone should start sparse");

    const checkout = await createCleanCheckout(cloneDir, headSha, { homeDir, documentId: DOC_1 });
    try {
      const billingText = await readFile(join(checkout.path, "services", "billing", "charge.ts"), "utf8");
      const webText = await readFile(join(checkout.path, "web", "app.tsx"), "utf8");
      assert.ok(billingText.includes("charge = 1"), "temp worktree must contain services/billing files");
      assert.ok(webText.includes("App"), "temp worktree must contain web files");
    } finally {
      await checkout.cleanup();
    }

    // Verify user's own clone stayed sparse.
    let cloneHasBillingAfter = true;
    try {
      await access(join(cloneDir, "services", "billing", "charge.ts"));
    } catch {
      cloneHasBillingAfter = false;
    }
    assert.equal(cloneHasBillingAfter, false, "user's sparse checkout must remain untouched");
  });
});

test("Node < 22 or missing AbortSignal.any refuses CLI enable/check without leaking a lock, while disable and programmatic fallback stay safe", async () => {
  assert.equal(parseNodeMajorVersion("22.14.0"), 22);
  assert.equal(parseNodeMajorVersion("v18.19.1"), 18);
  assert.equal(checkNodeRuntimeSupport({ nodeVersion: "22.0.0", hasAbortSignalAny: true }).ok, true);
  assert.equal(checkNodeRuntimeSupport({ nodeVersion: "18.19.1", hasAbortSignalAny: false }).ok, false);
  assert.match(
    checkNodeRuntimeSupport({ nodeVersion: "18.19.1", hasAbortSignalAny: false }).message,
    /Node\.js 22 or newer/i
  );

  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { seedDir, cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    await writeFile(join(seedDir, "src", "feature.ts"), "export const feature = 1;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: add feature");
    git(seedDir, "push", "--quiet", "origin", "main");

    // Preload script simulating Node 18 (where AbortSignal.any does not exist).
    const preloadPath = join(dir, "fake-node18.cjs");
    await writeFile(
      preloadPath,
      [
        'Object.defineProperty(process.versions, "node", { value: "18.19.1", configurable: true });',
        'Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true });',
      ].join("\n"),
      "utf8"
    );
    const oldNodeEnv = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      NODE_OPTIONS: `--require ${preloadPath}`,
    };

    // 1. CLI `enable` refuses cleanly and keeps autoUpdate off.
    const enableRes = spawnSync(process.execPath, [SYNC_CLI_PATH, "enable", cloneDir, "--by", "consent"], {
      encoding: "utf8",
      env: oldNodeEnv,
    });
    assert.equal(enableRes.status, 1);
    assert.match(enableRes.stderr, /Auto-update needs Node\.js 22 or newer on PATH \(found v18\.19\.1\)/);
    assert.equal((await readSharedState(DOC_1, { homeDir }))?.autoUpdate ?? false, false);

    // 2. Even if autoUpdate was already enabled in shared state (e.g. synced or after a Node downgrade),
    //    `check-detached` and `check` fail fast without creating or leaking any canvas lock file.
    await setAutoUpdatePreference(
      DOC_1,
      { enabled: true, consentedBy: "consent", title: "demo-app", lastCheckedDefaultCommit: baseCommit },
      { homeDir }
    );
    const detachedRes = spawnSync(process.execPath, [SYNC_CLI_PATH, "check-detached", cloneDir, "--immediate"], {
      encoding: "utf8",
      env: oldNodeEnv,
    });
    assert.equal(detachedRes.status, 1);
    assert.match(detachedRes.stderr, /Auto-update needs Node\.js 22 or newer on PATH/);

    const checkRes = spawnSync(process.execPath, [SYNC_CLI_PATH, "check", cloneDir, "--immediate", "--prepare-only"], {
      encoding: "utf8",
      env: oldNodeEnv,
    });
    assert.equal(checkRes.status, 1);
    assert.match(checkRes.stderr, /Auto-update needs Node\.js 22 or newer on PATH/);
    assert.equal((await readCanvasLock(DOC_1, { homeDir })).locked, false, "failed Node check must never leave a canvas lock");

    // 3. `disable` still succeeds on older Node so the user can turn Auto-update off cleanly.
    const disableRes = spawnSync(process.execPath, [SYNC_CLI_PATH, "disable", cloneDir], {
      encoding: "utf8",
      env: oldNodeEnv,
    });
    assert.equal(disableRes.status, 0, disableRes.stderr);
    assert.equal((await readSharedState(DOC_1, { homeDir }))?.autoUpdate, false);

    // 4. Programmatic runAutoArchitectureSync with external AbortSignal still works cleanly
    //    and releases its lock even if AbortSignal.any is unavailable.
    await setAutoUpdatePreference(
      DOC_1,
      { enabled: true, consentedBy: "consent", title: "demo-app", lastCheckedDefaultCommit: baseCommit },
      { homeDir }
    );
    const originalAny = AbortSignal.any;
    Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true });
    try {
      const controller = new AbortController();
      const prep = await runAutoArchitectureSync(cloneDir, {
        homeDir,
        immediate: true,
        signal: controller.signal,
      });
      assert.equal(prep.ok, true);
      assert.equal(prep.outcome, "prepared");
      assert.equal((await readCanvasLock(DOC_1, { homeDir })).locked, false, "canvas lock must be released");
    } finally {
      Object.defineProperty(AbortSignal, "any", { value: originalAny, configurable: true, writable: true });
    }
  });
});

test("shared auto-architecture modules stay byte-for-byte identical between Antigravity and Claude plugins", async () => {
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  const files = [
    "auto-architecture-core.mjs",
    "auto-architecture-mcp.mjs",
    "auto-architecture-store.mjs",
    "auto-architecture-git.mjs",
    "auto-architecture-sync.mjs",
    "auto-architecture-worker-core.mjs",
    "auto-architecture-worker.mjs",
    "auto-lock-guard.mjs",
  ];
  for (const name of files) {
    const a = await readFile(join(repoRoot, "plugins", "unpaged-antigravity", "monitors", name), "utf8");
    const b = await readFile(join(repoRoot, "plugins", "unpaged", "monitors", name), "utf8");
    assert.equal(a, b, `drift detected in ${name}`);
  }
});

test("createLiveCanvasFetcher fails open without auth, handles expired/404 errors, parses JSON/SSE document_get, and retries once after 401 refresh", async () => {
  await withTempDir(async (dir) => {
    let calls = 0;
    const missingFetcher = createLiveCanvasFetcher({
      homeDir: join(dir, "empty-home"),
      fetchImpl: async () => {
        calls += 1;
        throw new Error("should not call fetch");
      },
    });
    assert.equal(await missingFetcher(DOC_1), null);
    assert.equal(calls, 0);

    const homeDir = join(dir, "home");
    await mkdir(join(homeDir, ".unpaged"), { recursive: true });
    await writeFile(
      join(homeDir, ".unpaged", "auth.json"),
      JSON.stringify({
        schemaVersion: 1,
        serverOrigin: "https://mcp.unpaged.io",
        tokenEndpoint: "https://mcp.unpaged.io/oauth/token",
        clientId: "cid-1",
        accessToken: "tok-1",
        refreshToken: "ref-1",
        expiresAt: Date.now() + 3600_000,
      }),
      "utf8"
    );
    const seenOps = [];
    const sseFetcher = createLiveCanvasFetcher({
      homeDir,
      fetchImpl: async (_url, opts) => {
        seenOps.push({
          method: opts.method,
          session: opts.headers["Mcp-Session-Id"] || null,
          auth: opts.headers.Authorization,
        });
        if (opts.method === "DELETE") {
          return new Response("", { status: 204 });
        }
        const body = JSON.parse(opts.body);
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }),
            {
              status: 200,
              headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-99" },
            }
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response("", { status: 202 });
        }
        const sse = `data: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ id: DOC_1, title: "Demo", rootNodeId: "r", nodes: [] }),
              },
            ],
          },
        })}\n\n`;
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      },
    });
    const docRes = await sseFetcher(DOC_1);
    assert.equal(docRes?.document?.id, DOC_1);
    assert.equal(seenOps.some((op) => op.method === "DELETE" && op.session === "sess-99"), true);

    let docAttempts = 0;
    const refreshFetcher = createLiveCanvasFetcher({
      homeDir,
      fetchImpl: async (url, opts) => {
        if (String(url).includes("/oauth/token")) {
          return new Response(JSON.stringify({ access_token: "tok-2", refresh_token: "ref-2", expires_in: 3600 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (opts.method === "DELETE") return new Response("", { status: 204 });
        const body = JSON.parse(opts.body);
        if (body.method === "initialize") {
          if (opts.headers.Authorization === "Bearer tok-1") {
            return new Response("unauthorized", { status: 401 });
          }
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        docAttempts += 1;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { isError: true, content: [{ type: "text", text: "Document not found" }] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });
    const errRes = await refreshFetcher(DOC_1);
    assert.equal(docAttempts, 1);
    assert.equal(errRes?.error?.source, "unpaged_mcp");
    assert.equal(errRes?.error?.code, "canvas_deleted");

    await writeFile(
      join(homeDir, ".unpaged", "auth.json"),
      JSON.stringify({
        schemaVersion: 1,
        serverOrigin: "https://mcp.unpaged.io",
        tokenEndpoint: "https://mcp.unpaged.io/oauth/token",
        clientId: "cid-1",
        accessToken: "tok-old",
        refreshToken: "ref-bad",
        expiresAt: 1000,
      }),
      "utf8"
    );
    const expiredFetcher = createLiveCanvasFetcher({
      homeDir,
      fetchImpl: async (url) => {
        assert.ok(String(url).includes("/oauth/token"));
        return new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    const expiredRes = await expiredFetcher(DOC_1);
    assert.equal(expiredRes?.error?.code, "auth_expired");
    assert.equal(expiredRes?.error?.source, "unpaged_mcp");

    await writeFile(
      join(homeDir, ".unpaged", "auth.json"),
      JSON.stringify({
        schemaVersion: 1,
        serverOrigin: "https://mcp.unpaged.io",
        tokenEndpoint: "https://mcp.unpaged.io/oauth/token",
        clientId: "cid-1",
        accessToken: "tok-valid",
        refreshToken: "ref-valid",
        expiresAt: Date.now() + 3600_000,
      }),
      "utf8"
    );

    const init404Fetcher = createLiveCanvasFetcher({
      homeDir,
      fetchImpl: async () => new Response("not found", { status: 404 }),
    });
    assert.equal(await init404Fetcher(DOC_1), null, "HTTP 404 on initialize must fail open");

    const init403WafFetcher = createLiveCanvasFetcher({
      homeDir,
      fetchImpl: async () => new Response("<html>WAF blocked</html>", { status: 403 }),
    });
    assert.equal(await init403WafFetcher(DOC_1), null, "HTTP 403 WAF HTML on initialize must fail open");

    const rpcMethodNotFoundFetcher = createLiveCanvasFetcher({
      homeDir,
      fetchImpl: async (_url, opts) => {
        if (opts.method === "DELETE") return new Response("", { status: 204 });
        const body = JSON.parse(opts.body);
        if (body.method === "initialize") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
            status: 200,
            headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-1" },
          });
        }
        if (body.method === "notifications/initialized") return new Response("", { status: 202 });
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });
    assert.equal(
      await rpcMethodNotFoundFetcher(DOC_1),
      null,
      "JSON-RPC -32601 Method not found must fail open instead of pausing as canvas_deleted"
    );

    for (const staleStatus of [404, 403]) {
      let initCount = 0;
      let callCount = 0;
      const retryFetcher = createLiveCanvasFetcher({
        homeDir,
        fetchImpl: async (_url, opts) => {
          if (opts.method === "DELETE") return new Response("", { status: 204 });
          const body = JSON.parse(opts.body);
          if (body.method === "initialize") {
            initCount += 1;
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
              status: 200,
              headers: { "Content-Type": "application/json", "Mcp-Session-Id": `sess-${initCount}` },
            });
          }
          if (body.method === "notifications/initialized") return new Response("", { status: 202 });
          callCount += 1;
          if (callCount === 1) {
            return new Response(JSON.stringify({ error: { message: "Session not found" } }), {
              status: staleStatus,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: JSON.stringify({ id: DOC_1, title: "Demo", rootNodeId: "r", nodes: [] }) }] },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        },
      });
      const retried = await retryFetcher(DOC_1);
      assert.equal(initCount, 2, `tools/call HTTP ${staleStatus} must re-initialize once`);
      assert.equal(callCount, 2, `tools/call HTTP ${staleStatus} must replay once`);
      assert.equal(retried?.document?.id, DOC_1);

      const doubleFailFetcher = createLiveCanvasFetcher({
        homeDir,
        fetchImpl: async (_url, opts) => {
          if (opts.method === "DELETE") return new Response("", { status: 204 });
          const body = JSON.parse(opts.body);
          if (body.method === "initialize") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
              status: 200,
              headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-x" },
            });
          }
          if (body.method === "notifications/initialized") return new Response("", { status: 202 });
          return new Response(JSON.stringify({ error: { message: "Session not found" } }), {
            status: staleStatus,
            headers: { "Content-Type": "application/json" },
          });
        },
      });
      assert.equal(
        await doubleFailFetcher(DOC_1),
        null,
        `repeated HTTP ${staleStatus} after re-init must fail open`
      );
    }
  });
});

test("runAutoArchitectureSync preserves legacyStyle across background worker runs and Antigravity mirror", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const { seedDir, cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    const now = () => Date.parse("2026-12-11T10:00:00Z");

    await setAutoUpdatePreference(DOC_1, { enabled: true, consentedBy: "antigravity", title: "legacy-app" }, { homeDir, now });
    await writeFile(join(seedDir, "src", "service.ts"), "export const v = 2;\n", "utf8");
    git(seedDir, "add", ".");
    git(seedDir, "commit", "-m", "feat: update service");
    git(seedDir, "push", "--quiet", "origin", "main");
    const c2Short = git(seedDir, "rev-parse", "--short", "HEAD");

    const res = await runAutoArchitectureSync(cloneDir, {
      homeDir,
      now,
      immediate: true,
      fetchLiveCanvas: async () => ({
        id: DOC_1,
        title: "legacy-app",
        rootNodeId: "root",
        nodes: [
          {
            id: "root",
            backgroundColor: "#ffffff",
            elements: [
              { properties: { text: "**Checked:** 2026-12-10" } },
              { properties: { text: `compared at ${baseCommit.slice(0, 7)} (base ${baseCommit.slice(0, 7)}) on 2026-12-10` } },
            ],
          },
        ],
      }),
      runWorker: async () => ({
        outcome: "updated",
        summary: "Updated legacy card",
        verdict: {
          state: "current",
          checkedAt: "2026-12-11",
          commit: c2Short,
          mergeBase: c2Short,
        },
      }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.outcome, "updated");
    const shared = await readSharedState(DOC_1, { homeDir });
    assert.equal(shared?.verdict?.legacyStyle, true);
    const geminiPath = join(homeDir, ".gemini", "unpaged", "architecture", `${DOC_1}.json`);
    const gemini = JSON.parse(await readFile(geminiPath, "utf8"));
    assert.equal(gemini.legacyStyle, true);
  });
});

test("CLI record-verdict and enable preserve --legacy-style flag and default to false when omitted", async () => {
  await withTempDir(async (dir) => {
    const homeDir = join(dir, "home");
    const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
    const { cloneDir, baseCommit } = await setupBareOriginAndClone(dir);
    const shortCommit = baseCommit.slice(0, 7);

    const legacyRes = spawnSync(
      process.execPath,
      [
        SYNC_CLI_PATH,
        "record-verdict",
        cloneDir,
        "--state",
        "current",
        "--commit",
        shortCommit,
        "--checked-at",
        "2026-12-11",
        "--legacy-style",
      ],
      { env, encoding: "utf8" }
    );
    assert.equal(legacyRes.status, 0, legacyRes.stderr);
    const legacyShared = await readSharedState(DOC_1, { homeDir });
    assert.equal(legacyShared?.verdict?.legacyStyle, true);
    const geminiPath = join(homeDir, ".gemini", "unpaged", "architecture", `${DOC_1}.json`);
    assert.equal(JSON.parse(await readFile(geminiPath, "utf8")).legacyStyle, true);

    const warmRes = spawnSync(
      process.execPath,
      [
        SYNC_CLI_PATH,
        "record-verdict",
        cloneDir,
        "--state",
        "current",
        "--commit",
        shortCommit,
        "--checked-at",
        "2026-12-11",
      ],
      { env, encoding: "utf8" }
    );
    assert.equal(warmRes.status, 0, warmRes.stderr);
    const warmShared = await readSharedState(DOC_1, { homeDir });
    assert.equal(warmShared?.verdict?.legacyStyle, false);
    assert.equal(JSON.parse(await readFile(geminiPath, "utf8")).legacyStyle, false);
  });
});
