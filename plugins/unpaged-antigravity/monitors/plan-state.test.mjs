import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerLockedSession } from "./auto-architecture-store.mjs";
import {
  MAX_RECENT_PLANS_PER_REPO,
  deriveRepoName,
  extractKeysStoreDocumentId,
  normalizePlanEntry,
  parseStageFromStatusText,
  planActionPrompt,
  selectRepoPlanView,
  upsertPlanEntry,
} from "./plan-state-core.mjs";
import {
  readListenerBinding,
  readRepoPlanStatus,
  resolveGitRepoContext,
  resolvePendingPrCaptures,
  upsertRepoPlan,
  writeListenerBinding,
} from "./plan-state.mjs";
import { writeSidecarRuntime } from "./panel-listener.mjs";
import { handlePostToolState } from "./post-tool-state.mjs";

const PLANS_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "plans.mjs");
const DOC_1 = "11111111-2222-3333-4444-555555555555";
const DOC_2 = "22222222-3333-4444-5555-666666666666";
const NODE_AB = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "unpaged-agy-plan-state-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("plan-state-core parses status stamps, extracts keys.mjs store ids, caps recent plans, and builds safe prompts", () => {
  assert.equal(parseStageFromStatusText("**Status:** 📋 PROPOSED"), "proposed");
  assert.equal(parseStageFromStatusText("**Status:** 🚀 EXECUTING"), "executing");
  assert.equal(parseStageFromStatusText("**Status:** ✅ BUILT"), "built");
  assert.equal(parseStageFromStatusText("Random text with EXECUTING inside"), null);

  assert.equal(
    extractKeysStoreDocumentId(`node "/path/monitors/keys.mjs" store ${DOC_1} <<'EOF'\n{}\nEOF`),
    DOC_1
  );
  assert.equal(extractKeysStoreDocumentId(`node keys.mjs check ${DOC_1}`), null);

  let store = null;
  for (let i = 0; i < MAX_RECENT_PLANS_PER_REPO + 5; i++) {
    const id = `doc-${String(i).padStart(8, "0")}`;
    store = upsertPlanEntry(
      store,
      { documentId: id, title: `Plan ${i}`, branch: `feat/p-${i}`, stage: "proposed" },
      new Date(Date.parse("2026-11-01T00:00:00Z") + i * 60_000).toISOString()
    );
  }
  assert.equal(store.entries.length, MAX_RECENT_PLANS_PER_REPO);
  assert.equal(store.entries[0].documentId, `doc-${String(MAX_RECENT_PLANS_PER_REPO + 4).padStart(8, "0")}`);

  const createPrompt = planActionPrompt("create", { repoName: "unpaged", repoRoot: "/tmp/repo", branch: "feat/x" });
  assert.ok(createPrompt.includes("visual-plan"));
  const asBuiltPrompt = planActionPrompt("as-built", { repoName: "unpaged", documentId: DOC_1 });
  assert.ok(asBuiltPrompt.includes(DOC_1));
  const syncPrompt = planActionPrompt("sync", { repoName: "unpaged", documentId: DOC_1 });
  assert.ok(syncPrompt.includes("document_get"));
});

test("plans.mjs keeps persistent branch & recent plans across PR spend and sibling git worktrees", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const mainRepo = join(dir, "repo-main");
    const worktreeRepo = join(dir, "repo-wt");
    const wtGitDir = join(mainRepo, ".git", "worktrees", "wt1");

    await mkdir(join(mainRepo, ".git", "refs", "remotes", "origin"), { recursive: true });
    await writeFile(join(mainRepo, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    await writeFile(
      join(mainRepo, ".git", "refs", "remotes", "origin", "HEAD"),
      "ref: refs/remotes/origin/main\n",
      "utf8"
    );

    await mkdir(wtGitDir, { recursive: true });
    await mkdir(worktreeRepo, { recursive: true });
    await writeFile(join(worktreeRepo, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");
    await writeFile(join(wtGitDir, "commondir"), "../..\n", "utf8");
    await writeFile(join(wtGitDir, "HEAD"), "ref: refs/heads/feat/panel\n", "utf8");

    const env = { ...process.env, HOME: home, USERPROFILE: home };

    // 1. Draft a plan on main -> pending-branch promotion works onto feature branch.
    const recMain = spawnSync(process.execPath, [PLANS_SCRIPT, "record", DOC_1], {
      cwd: mainRepo,
      env,
      input: JSON.stringify({ title: "Unified panel plan", stage: "proposed" }),
      encoding: "utf8",
    });
    assert.equal(recMain.status, 0);
    assert.equal(recMain.stdout.trim(), "recorded pending-branch");

    const wtViewPromoted = await readRepoPlanStatus(worktreeRepo, { homeDir: home });
    assert.equal(wtViewPromoted.branch, "feat/panel");
    assert.equal(wtViewPromoted.current?.documentId, DOC_1);
    assert.equal(wtViewPromoted.current?.title, "Unified panel plan");
    assert.equal(wtViewPromoted.promotedFromPending, true);

    // 2. Record a second plan directly on feat/panel, advance to executing -> pr-attached -> built.
    const recWt = spawnSync(process.execPath, [PLANS_SCRIPT, "record", DOC_2], {
      cwd: worktreeRepo,
      env,
      input: JSON.stringify({ title: "Panel v2", stage: "proposed" }),
      encoding: "utf8",
    });
    assert.equal(recWt.status, 0);
    assert.equal(recWt.stdout.trim(), "recorded feat/panel");

    // Spending the PR candidate via `check` must NOT erase persistent plan status.
    const chk = spawnSync(process.execPath, [PLANS_SCRIPT, "check"], {
      cwd: worktreeRepo,
      env,
      encoding: "utf8",
    });
    assert.equal(chk.stdout.trim(), `plan ${DOC_2}`);

    const prRes = spawnSync(process.execPath, [PLANS_SCRIPT, "status", DOC_2, "pr-attached"], {
      cwd: worktreeRepo,
      env,
      input: JSON.stringify({ prNumber: 64, prUrl: "https://github.com/unpaged/plugins/pull/64" }),
      encoding: "utf8",
    });
    assert.equal(prRes.status, 0);
    assert.equal(prRes.stdout.trim(), "updated pr-attached");

    const builtRes = spawnSync(process.execPath, [PLANS_SCRIPT, "status", DOC_2, "built"], {
      cwd: worktreeRepo,
      env,
      input: JSON.stringify({ asBuiltNodeId: NODE_AB, asBuiltDate: "2026-11-29" }),
      encoding: "utf8",
    });
    assert.equal(builtRes.status, 0);
    assert.equal(builtRes.stdout.trim(), "updated built");

    const wtStatus = await readRepoPlanStatus(worktreeRepo, { homeDir: home });
    assert.equal(wtStatus.current?.documentId, DOC_2);
    assert.equal(wtStatus.current?.title, "Panel v2");
    assert.equal(wtStatus.current?.stage, "built");
    assert.equal(wtStatus.current?.prNumber, 64);
    assert.equal(wtStatus.current?.prUrl, "https://github.com/unpaged/plugins/pull/64");
    assert.equal(wtStatus.current?.asBuiltNodeId, NODE_AB);
    assert.equal(wtStatus.current?.asBuiltDate, "2026-11-29");
    assert.ok(wtStatus.current?.asBuiltUrl?.includes(`nodeId=${NODE_AB}`));

    // Sibling main checkout sees DOC_2 in Recent plans!
    const mainStatus = await readRepoPlanStatus(mainRepo, { homeDir: home });
    assert.equal(mainStatus.isDefaultBranch, true);
    assert.equal(mainStatus.current?.documentId, DOC_1);
    assert.equal(mainStatus.pendingOnDefault, true);
    assert.equal(mainStatus.recent.length, 1);
    assert.equal(mainStatus.recent[0].documentId, DOC_2);

    // Check mode 0600 on plan-status files.
    if (process.platform !== "win32") {
      const statusDir = join(home, ".gemini", "unpaged", "plan-status");
      const files = await readdir(statusDir);
      assert.equal(files.length, 1);
      const st = await stat(join(statusDir, files[0]));
      assert.equal(st.mode & 0o777, 0o600);
    }
  });
});

test("post-tool-state captures Unpaged status stamp edits and keys.mjs store bindings, and skips locked workers", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    await writeFile(join(repo, ".git", "HEAD"), "ref: refs/heads/feat/hook-test\n", "utf8");

    await upsertRepoPlan(
      repo,
      { documentId: DOC_1, title: "Hook plan", stage: "proposed" },
      { homeDir: home }
    );

    // 1. element_update stamping EXECUTING flips local stage automatically.
    const r1 = await handlePostToolState(
      {
        conversationId: "conv-123",
        cwd: repo,
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "unpaged_unpaged",
            ToolName: "element_update",
            Arguments: {
              documentId: DOC_1,
              changes: { properties: { text: "**Status:** 🚀 EXECUTING" } },
            },
          },
        },
      },
      { homeDir: home }
    );
    assert.deepEqual(r1, { action: "plan-stage", documentId: DOC_1, stage: "executing" });
    const afterExec = await readRepoPlanStatus(repo, { homeDir: home });
    assert.equal(afterExec.current?.stage, "executing");

    // 2. keys.mjs store captures conversationId binding.
    const r2 = await handlePostToolState(
      {
        conversationId: "conv-123",
        cwd: repo,
        toolCall: {
          name: "run_command",
          args: {
            CommandLine: `node "/tmp/monitors/keys.mjs" store ${DOC_1} <<'EOF'\n{}\nEOF`,
          },
        },
      },
      { homeDir: home }
    );
    assert.deepEqual(r2, { action: "binding", documentId: DOC_1, conversationId: "conv-123" });
    const binding = await readListenerBinding(DOC_1, { homeDir: home });
    assert.equal(binding?.conversationId, "conv-123");
    assert.equal(binding?.requested, true);
    assert.ok(binding?.commonRepoId);

    // 3. Errored tool calls do nothing.
    const rErr = await handlePostToolState(
      {
        conversationId: "conv-999",
        cwd: repo,
        error: "exit status 1",
        toolCall: {
          name: "run_command",
          args: { CommandLine: `node keys.mjs store ${DOC_1}` },
        },
      },
      { homeDir: home }
    );
    assert.deepEqual(rErr, { action: "noop" });
    assert.equal((await readListenerBinding(DOC_1, { homeDir: home }))?.conversationId, "conv-123");

    // 4. Locked background auto-architecture worker sessions are ignored.
    await registerLockedSession(
      "locked-worker-1",
      {
        documentId: DOC_1,
        worktreePath: repo,
      },
      { homeDir: home }
    );
    const rLocked = await handlePostToolState(
      {
        conversationId: "locked-worker-1",
        cwd: repo,
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "unpaged_unpaged",
            ToolName: "element_update",
            Arguments: {
              documentId: DOC_1,
              changes: { properties: { text: "**Status:** ✅ BUILT" } },
            },
          },
        },
      },
      { homeDir: home }
    );
    assert.deepEqual(rLocked, { action: "noop" });
    assert.equal((await readRepoPlanStatus(repo, { homeDir: home })).current?.stage, "executing");

    // 5. Partial stage keeps openTasks; transitioning to built clears openTasks.
    await upsertRepoPlan(
      repo,
      { documentId: DOC_1, stage: "partial", openTasks: 3, asBuiltNodeId: NODE_AB, asBuiltDate: "2026-11-29" },
      { homeDir: home }
    );
    assert.equal((await readRepoPlanStatus(repo, { homeDir: home })).current?.openTasks, 3);
    await upsertRepoPlan(repo, { documentId: DOC_1, stage: "built" }, { homeDir: home });
    assert.equal((await readRepoPlanStatus(repo, { homeDir: home })).current?.openTasks, null);

    // 6. Pending plan older than 24h is not promoted onto feature branches, but stays in recent.
    const viewOld = selectRepoPlanView(
      {
        version: 1,
        entries: [
          {
            documentId: DOC_2,
            title: "Old pending",
            branch: null,
            stage: "proposed",
            updatedAt: "2026-11-01T00:00:00Z",
          },
        ],
      },
      { branch: "feat/new", isDefaultBranch: false, nowMs: Date.parse("2026-11-29T00:00:00Z") }
    );
    assert.equal(viewOld.current, null);
    assert.equal(viewOld.recent.length, 1);

    // 7. writeListenerBinding preserves existing title when not overwritten.
    await writeListenerBinding({ documentId: DOC_1, title: "Canvas Title" }, { homeDir: home });
    await writeListenerBinding({ documentId: DOC_1, requested: false }, { homeDir: home });
    const updatedBinding = await readListenerBinding(DOC_1, { homeDir: home });
    assert.equal(updatedBinding?.title, "Canvas Title");
    assert.equal(updatedBinding?.requested, false);

    // 8. CLI sessions (`antigravity-cli` or mismatched LS address) never request Desktop sidecar binding.
    await writeSidecarRuntime({
      homeDir: home,
      pid: process.pid,
      port: 43211,
      appDataDir: "/tmp/ag-desktop",
      lsAddress: "127.0.0.1:49002",
    });
    const rCli = await handlePostToolState(
      {
        conversationId: "conv-cli-1",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: `node keys.mjs store ${DOC_2}` } },
      },
      {
        homeDir: home,
        env: { ANTIGRAVITY_APP_DATA_DIR: "/tmp/antigravity-cli" },
      }
    );
    assert.deepEqual(rCli, { action: "noop" });
    assert.equal(await readListenerBinding(DOC_2, { homeDir: home }), null);

    const rWrongLs = await handlePostToolState(
      {
        conversationId: "conv-cli-2",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: `node keys.mjs store ${DOC_2}` } },
      },
      {
        homeDir: home,
        env: { ANTIGRAVITY_APP_DATA_DIR: "/tmp/ag-desktop", ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:59999" },
      }
    );
    assert.deepEqual(rWrongLs, { action: "noop" });
    assert.equal(await readListenerBinding(DOC_2, { homeDir: home }), null);
  });
});

test("deriveRepoName resolves real repo name for linked worktrees and migrates legacy single-PR entries", async () => {
  assert.equal(
    deriveRepoName(
      "/Users/ilie/.gemini/antigravity/worktrees/unpaged/one_click_plugin_installer",
      "/Users/ilie/workspace/unpaged/.git"
    ),
    "unpaged"
  );
  assert.equal(
    deriveRepoName("C:\\worktrees\\feat-x", "C:\\repos\\unpaged\\.git"),
    "unpaged"
  );
  assert.equal(
    deriveRepoName("/Users/dev/project/feature-x", "/Users/dev/project/.bare"),
    "project"
  );
  assert.equal(deriveRepoName("/tmp/wt", "/srv/unpaged.git"), "unpaged");
  assert.equal(deriveRepoName("/tmp/standalone", null), "standalone");

  const migrated = normalizePlanEntry({
    documentId: DOC_1,
    title: "Legacy plan",
    branch: "one_click_plugin_installer",
    stage: "executing",
    prNumber: 1153,
    prUrl: "https://github.com/iliedanila/unpaged/pull/1153",
    prAttachedAt: "2026-12-01T18:28:08.086Z",
    updatedAt: "2026-12-01T18:28:08.086Z",
  });
  assert.equal(migrated?.prs.length, 1);
  assert.equal(migrated?.prs[0].number, 1153);
  assert.equal(migrated?.prs[0].repoSlug, "iliedanila/unpaged");

  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const mainRepo = join(dir, "unpaged");
    const wtRepo = join(dir, "one_click_plugin_installer");
    const wtGitDir = join(mainRepo, ".git", "worktrees", "one_click_plugin_installer");

    await mkdir(join(mainRepo, ".git", "refs", "remotes", "origin"), { recursive: true });
    await writeFile(join(mainRepo, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    await writeFile(
      join(mainRepo, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:iliedanila/unpaged.git\n',
      "utf8"
    );
    await mkdir(wtGitDir, { recursive: true });
    await mkdir(wtRepo, { recursive: true });
    await writeFile(join(wtRepo, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");
    await writeFile(join(wtGitDir, "commondir"), "../..\n", "utf8");
    await writeFile(join(wtGitDir, "HEAD"), "ref: refs/heads/one_click_plugin_installer\n", "utf8");

    const ctx = await resolveGitRepoContext(wtRepo);
    assert.equal(ctx?.repoName, "unpaged");
    assert.equal(ctx?.originSlug, "iliedanila/unpaged");
    assert.equal(ctx?.branch, "one_click_plugin_installer");

    const env = { ...process.env, HOME: home, USERPROFILE: home };
    spawnSync(process.execPath, [PLANS_SCRIPT, "record", DOC_1], {
      cwd: wtRepo,
      env,
      input: JSON.stringify({ title: "One-command installer", stage: "executing" }),
      encoding: "utf8",
    });
    spawnSync(process.execPath, [PLANS_SCRIPT, "status", DOC_1, "pr-attached"], {
      cwd: wtRepo,
      env,
      input: JSON.stringify({ prNumber: 1153, prUrl: "https://github.com/iliedanila/unpaged/pull/1153" }),
      encoding: "utf8",
    });
    const addSecond = spawnSync(
      process.execPath,
      [PLANS_SCRIPT, "add-pr", "https://github.com/unpaged/plugins/pull/68"],
      { cwd: wtRepo, env, encoding: "utf8" }
    );
    assert.equal(addSecond.status, 0);
    assert.equal(addSecond.stdout.trim(), "recorded-pr 1");

    const status = await readRepoPlanStatus(wtRepo, { homeDir: home });
    assert.equal(status.repoName, "unpaged");
    assert.equal(status.originSlug, "iliedanila/unpaged");
    assert.deepEqual(
      status.prs.map((p) => `${p.repoSlug}#${p.number}`),
      ["iliedanila/unpaged#1153", "unpaged/plugins#68"]
    );
    assert.equal(status.current?.prs.length, 2);
  });
});

test("post-tool-state captures multi-PR and cross-repo PRs from direct output, transcript, and deferred flush", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const mainRepo = join(dir, "unpaged");
    const otherRepo = join(dir, "unpaged-claude-plugins");
    await mkdir(join(mainRepo, ".git"), { recursive: true });
    await writeFile(join(mainRepo, ".git", "HEAD"), "ref: refs/heads/feat/multi-pr\n", "utf8");
    await writeFile(
      join(mainRepo, ".git", "config"),
      '[remote "origin"]\n\turl = https://github.com/iliedanila/unpaged.git\n',
      "utf8"
    );
    await mkdir(join(otherRepo, ".git"), { recursive: true });
    await writeFile(join(otherRepo, ".git", "HEAD"), "ref: refs/heads/feat/plugin-part\n", "utf8");

    await upsertRepoPlan(
      mainRepo,
      { documentId: DOC_1, title: "Multi-PR plan", stage: "executing" },
      { homeDir: home }
    );

    // 1. Direct response capture on same-repo gh pr create.
    const r1 = await handlePostToolState(
      {
        conversationId: "conv-1",
        workspacePaths: [mainRepo],
        cwd: mainRepo,
        toolCall: {
          name: "run_command",
          args: { CommandLine: "gh pr create --title 'Main change' --body 'body'" },
        },
        toolResponse: "https://github.com/iliedanila/unpaged/pull/1153\n",
      },
      { homeDir: home }
    );
    assert.equal(r1.action, "pr-captured");

    // 2. Cross-repo PR opened from otherRepo via transcript.jsonl step match records onto mainRepo session!
    const transcriptPath = join(dir, "transcript.jsonl");
    await writeFile(
      transcriptPath,
      JSON.stringify({
        step_index: 42,
        type: "GENERIC",
        content: "Command exited with code 0.\nhttps://github.com/unpaged/plugins/pull/68\n",
      }) + "\n",
      "utf8"
    );
    const r2 = await handlePostToolState(
      {
        conversationId: "conv-1",
        workspacePaths: [mainRepo],
        cwd: mainRepo,
        transcriptPath,
        stepIdx: 42,
        toolCall: {
          name: "run_command",
          args: { CommandLine: "cd ../unpaged-claude-plugins && gh pr create --fill", Cwd: otherRepo },
        },
      },
      { homeDir: home }
    );
    assert.equal(r2.action, "pr-captured");
    assert.deepEqual(r2.prUrls, ["https://github.com/unpaged/plugins/pull/68"]);

    // 3. Unflushed transcript step queues deferred capture and resolves once flushed.
    const rQueued = await handlePostToolState(
      {
        conversationId: "conv-1",
        workspacePaths: [mainRepo],
        cwd: mainRepo,
        transcriptPath,
        stepIdx: 55,
        toolCall: {
          name: "run_command",
          args: { CommandLine: "gh pr create --fill" },
        },
      },
      { homeDir: home }
    );
    assert.deepEqual(rQueued, { action: "pr-capture-queued", stepIdx: 55 });

    // Append step 55 with truncated_fields and write full output to transcript_full.jsonl.
    await writeFile(
      transcriptPath,
      JSON.stringify({ step_index: 42, type: "GENERIC", content: "old" }) +
        "\n" +
        JSON.stringify({ step_index: 55, type: "GENERIC", content: "truncated...", truncated_fields: ["content"] }) +
        "\n",
      "utf8"
    );
    await writeFile(
      join(dir, "transcript_full.jsonl"),
      JSON.stringify({
        step_index: 55,
        type: "GENERIC",
        content: "Creating pull request...\n\nhttps://github.com/unpaged/plugins/pull/69\n",
      }) + "\n",
      "utf8"
    );
    const resolved = await resolvePendingPrCaptures(mainRepo, { homeDir: home });
    assert.equal(resolved.resolved, 1);
    assert.deepEqual(resolved.addedUrls, ["https://github.com/unpaged/plugins/pull/69"]);

    // 4. --dry-run is ignored.
    const rDry = await handlePostToolState(
      {
        conversationId: "conv-1",
        workspacePaths: [mainRepo],
        cwd: mainRepo,
        toolCall: {
          name: "run_command",
          args: { CommandLine: "gh pr create --dry-run --fill" },
        },
        toolResponse: "https://github.com/iliedanila/unpaged/pull/9999\n",
      },
      { homeDir: home }
    );
    assert.deepEqual(rDry, { action: "noop" });

    // 5. GitHub MCP PR creation tool captures only html_url, never PR URLs mentioned in body.
    const rMcp = await handlePostToolState(
      {
        conversationId: "conv-1",
        workspacePaths: [mainRepo],
        cwd: mainRepo,
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "github", ToolName: "create_pull_request", Arguments: {} },
        },
        toolResponse: {
          html_url: "https://github.com/iliedanila/unpaged/pull/1156",
          body: "Follow-up to https://github.com/iliedanila/unpaged/pull/17 and https://github.com/acme/lib/pull/5",
        },
      },
      { homeDir: home }
    );
    assert.equal(rMcp.action, "pr-captured");
    assert.deepEqual(rMcp.prUrls, ["https://github.com/iliedanila/unpaged/pull/1156"]);

    // 6. gh pr merge bumps prInvalidatedAt.
    const mergeNow = Date.parse("2026-12-02T01:00:00Z");
    const rMerge = await handlePostToolState(
      {
        conversationId: "conv-1",
        workspacePaths: [mainRepo],
        cwd: mainRepo,
        toolCall: {
          name: "run_command",
          args: { CommandLine: "gh pr merge 1153 --merge" },
        },
      },
      { homeDir: home, now: () => mergeNow }
    );
    assert.deepEqual(rMerge, { action: "pr-invalidated" });

    const finalView = await readRepoPlanStatus(mainRepo, { homeDir: home });
    assert.deepEqual(
      finalView.prs.map((p) => `${p.repoSlug}#${p.number}`),
      [
        "iliedanila/unpaged#1153",
        "unpaged/plugins#68",
        "unpaged/plugins#69",
        "iliedanila/unpaged#1156",
      ]
    );
    assert.equal(finalView.prInvalidatedAt, "2026-12-02T01:00:00.000Z");
  });
});
