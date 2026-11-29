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
  extractKeysStoreDocumentId,
  parseStageFromStatusText,
  planActionPrompt,
  selectRepoPlanView,
  upsertPlanEntry,
} from "./plan-state-core.mjs";
import {
  readListenerBinding,
  readRepoPlanStatus,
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
