import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { createPrStatusTracker } from "../../monitors/pr-status.mjs";
import {
  deriveRepoName,
  parseAsBuiltNodeTitle,
  parsePlanDocumentSnapshot,
  parseStageFromStatusText,
  selectRepoPlanView,
  upsertPlanEntry,
} from "./plan-state-core.mjs";
import {
  availableArchitectureActions,
  describeArchitectureStatus,
  extractAsBuiltCreation,
  extractStatusStageFromToolArgs,
  shownArchitectureState,
  verdictFromDocument,
} from "./panel-core.mjs";
import { createCopilotStore } from "./store.mjs";
import { createUnpagedCopilotController } from "./copilot-core.mjs";
import { createCopilotPanelServer, injectAssetTokenParams } from "./panel-server.mjs";

const DOC_PLAN = "11111111-2222-3333-4444-555555555555";
const DOC_ARCH = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const DOC_OTHER = "99999999-8888-7777-6666-555555555555";
const NODE_AS_BUILT = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
const KEY_1 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq";

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "unpaged-copilot-panel-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function initFakeGitRepo(repoDir, { branch = "feat/side-panel", origin = "https://github.com/acme/shop.git" } = {}) {
  await mkdir(join(repoDir, ".git", "refs", "remotes", "origin"), { recursive: true });
  await writeFile(join(repoDir, ".git", "HEAD"), `ref: refs/heads/${branch}\n`, "utf8");
  await writeFile(join(repoDir, ".git", "refs", "remotes", "origin", "HEAD"), "ref: refs/remotes/origin/main\n", "utf8");
  await writeFile(join(repoDir, ".git", "config"), `[remote "origin"]\n\turl = ${origin}\n`, "utf8");
}

function makeMint(documentId = DOC_PLAN, keyId = "key_one", documentTitle = "Sprint Plan") {
  return {
    pollUrl: "https://mcp.unpaged.io/events/poll",
    key: KEY_1,
    documentId,
    keyId,
    documentTitle,
  };
}

test("plan-state-core derives repo names across worktrees and parses plan snapshots, stages, and as-built titles", () => {
  assert.equal(deriveRepoName("/tmp/wt/my-feature", "/Users/dev/unpaged/.git"), "unpaged");
  assert.equal(deriveRepoName("/tmp/wt/my-feature", "/Users/dev/unpaged/.bare"), "unpaged");
  assert.equal(deriveRepoName("/Users/dev/shop.git", "/Users/dev/shop.git"), "shop");

  assert.equal(parseStageFromStatusText("**Status:** 📋 PROPOSED"), "proposed");
  assert.equal(parseStageFromStatusText("**Status:** 🚀 EXECUTING"), "executing");
  assert.equal(parseStageFromStatusText("**Status:** ✅ BUILT"), "built");
  assert.equal(parseStageFromStatusText("Regular paragraph mentioning BUILT"), null);

  assert.deepEqual(parseAsBuiltNodeTitle("📐 As built · 2026-12-02"), { date: "2026-12-02", partial: false });
  assert.deepEqual(parseAsBuiltNodeTitle("📐 As built · 2026-12-02 (partial) (2)"), { date: "2026-12-02", partial: true });
  assert.equal(parseAsBuiltNodeTitle("Phase 1 — Build"), null);

  const snap = parsePlanDocumentSnapshot(DOC_PLAN, {
    id: DOC_PLAN,
    title: "Copilot Side Panel",
    rootNodeId: "node_root",
    nodes: [
      {
        id: "node_root",
        title: "Overview",
        elements: [{ properties: { text: "**Status:** 🚀 EXECUTING" } }],
      },
      {
        id: NODE_AS_BUILT,
        title: "📐 As built · 2026-12-02 (partial)",
        elements: [],
      },
    ],
  });
  assert.deepEqual(snap, {
    documentId: DOC_PLAN,
    title: "Copilot Side Panel",
    stage: "partial",
    asBuiltNodeId: NODE_AS_BUILT,
    asBuiltDate: "2026-12-02",
  });

  // Pending plan drafted on main promotes onto a new feature branch.
  const store1 = upsertPlanEntry(
    null,
    { documentId: DOC_PLAN, title: "Draft Plan", branch: "main", isDefaultBranch: true, stage: "proposed" },
    "2026-12-02T10:00:00.000Z"
  );
  const viewMain = selectRepoPlanView(store1, {
    branch: "main",
    isDefaultBranch: true,
    nowMs: Date.parse("2026-12-02T11:00:00.000Z"),
  });
  assert.equal(viewMain.pendingOnDefault, true);
  assert.equal(viewMain.current?.documentId, DOC_PLAN);

  const viewFeature = selectRepoPlanView(store1, {
    branch: "feat/new-branch",
    isDefaultBranch: false,
    nowMs: Date.parse("2026-12-02T11:00:00.000Z"),
  });
  assert.equal(viewFeature.promotedFromPending, true);
  assert.equal(viewFeature.current?.documentId, DOC_PLAN);
});

test("panel-core parses architecture verdicts, computes shown states, and extracts MCP stage/as-built events", () => {
  const doc = {
    id: DOC_ARCH,
    title: "shop architecture",
    rootNodeId: "root",
    nodes: [
      {
        id: "root",
        elements: [
          { properties: { text: "**Behind since:** 2026-11-28" } },
          { properties: { text: "compared at abcdef12 on 2026-12-01" } },
        ],
      },
    ],
  };
  const verdict = verdictFromDocument(DOC_ARCH, { textResultForLlm: JSON.stringify(doc) });
  assert.deepEqual(verdict, {
    documentId: DOC_ARCH,
    state: "behind",
    title: "shop architecture",
    checkedAt: "2026-12-01",
    commit: "abcdef12",
    behindSince: "2026-11-28",
    legacyStyle: true,
  });
  assert.equal(
    verdictFromDocument(DOC_ARCH, {
      id: DOC_ARCH,
      rootNodeId: "root",
      nodes: [{ id: "root", backgroundColor: "#f6efe3", elements: [{ properties: { text: "**Checked:** 2026-12-01" } }] }],
    })?.legacyStyle,
    false
  );
  assert.match(describeArchitectureStatus({ shown: "comparing", activeRun: { action: "redraw" } }).headline, /Redrawing in Warm Paper/i);

  const nowMs = Date.parse("2026-12-02T12:00:00.000Z");
  const shownBehind = shownArchitectureState({ documentId: DOC_ARCH }, verdict, null, nowMs);
  assert.equal(shownBehind, "behind");
  assert.deepEqual(availableArchitectureActions(shownBehind), ["update", "compare"]);
  const behindDesc = describeArchitectureStatus({ shown: shownBehind, verdict }, nowMs);
  assert.match(behindDesc.headline, /behind/i);

  const staleVerdict = { ...verdict, state: "current", checkedAt: "2026-01-01", behindSince: null };
  assert.equal(shownArchitectureState({ documentId: DOC_ARCH }, staleVerdict, null, nowMs), "stale");

  assert.deepEqual(
    extractStatusStageFromToolArgs("element_update", {
      documentId: DOC_PLAN,
      changes: { properties: { text: "**Status:** 🚀 EXECUTING" } },
    }),
    { documentId: DOC_PLAN, stage: "executing" }
  );
  assert.deepEqual(
    extractAsBuiltCreation(
      "node_create_with_elements",
      { documentId: DOC_PLAN, title: "📐 As built · 2026-12-02 (partial)" },
      { textResultForLlm: JSON.stringify({ id: NODE_AS_BUILT, title: "📐 As built · 2026-12-02 (partial)" }) }
    ),
    { documentId: DOC_PLAN, asBuiltNodeId: NODE_AS_BUILT, asBuiltDate: "2026-12-02", partial: true }
  );
});

test("controller tracks plan stages, PRs with gh status, listeners, architecture runs, and /unpaged-panel end-to-end", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "shop");
    await initFakeGitRepo(repo);
    await mkdir(join(repo, ".unpaged"), { recursive: true });
    await writeFile(
      join(repo, ".unpaged", "architecture.json"),
      JSON.stringify({ documentId: DOC_ARCH, title: "shop architecture" }),
      "utf8"
    );

    const store = createCopilotStore({ copilotHome: join(dir, "copilot"), pid: 7777 });
    let clock = Date.parse("2026-12-02T12:00:00.000Z");
    const prompts = [];
    const logs = [];
    const revokedKeys = [];
    let panelOpens = 0;

    const prTracker = createPrStatusTracker({
      now: () => clock,
      execGh: async (args) => {
        if (args[1] === "list") {
          return {
            ok: true,
            data: [
              {
                number: 42,
                url: "https://github.com/acme/shop/pull/42",
                state: "OPEN",
                isDraft: false,
                createdAt: "2026-12-02T11:30:00.000Z",
                updatedAt: "2026-12-02T11:55:00.000Z",
                headRepositoryOwner: { login: "acme" },
                statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
              },
            ],
          };
        }
        return {
          ok: true,
          data: {
            number: 99,
            url: "https://github.com/acme/lib/pull/99",
            state: "OPEN",
            isDraft: true,
            createdAt: "2026-12-02T11:40:00.000Z",
            updatedAt: "2026-12-02T11:55:00.000Z",
            statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: "" }],
          },
        };
      },
    });

    const controller = createUnpagedCopilotController({
      store,
      now: () => clock,
      getCwd: async () => repo,
      prTracker,
      pluginVersion: "1.24.1",
      openPanel: async () => {
        panelOpens += 1;
        return true;
      },
      log: async (msg) => logs.push(msg),
      sendPrompt: async (p) => prompts.push(p),
      executeTool: async (name, args) => {
        if (name.endsWith("agent_listener_key_create")) {
          return { resultType: "success", textResultForLlm: JSON.stringify(makeMint(args.documentId, "key_one")) };
        }
        if (name.endsWith("agent_listener_key_revoke")) {
          revokedKeys.push(args.keyId);
          return { resultType: "success", textResultForLlm: "{}" };
        }
        if (name.endsWith("document_get") && args.documentId === DOC_ARCH) {
          return {
            resultType: "success",
            textResultForLlm: JSON.stringify({
              id: DOC_ARCH,
              title: "shop architecture",
              rootNodeId: "root",
              nodes: [
                {
                  id: "root",
                  elements: [
                    { properties: { text: "**Checked:** 2026-12-02" } },
                    { properties: { text: "compared at 1234567 on 2026-12-02" } },
                  ],
                },
              ],
            }),
          };
        }
        return { resultType: "success", textResultForLlm: "{}" };
      },
      poll: async (_cfg, _opts) => ({ ok: true, status: 200, events: [] }),
      sleep: (_ms, signal) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", resolve, { once: true });
        }),
    });

    try {
      // 1. Visual plan creation + listen_arm auto-opens the panel once.
      await controller.hooks.onPostToolUse({
        toolName: "unpaged-document_create",
        toolArgs: { folderId: "visual-plans", title: "Side Panel Plan" },
        toolResult: { resultType: "success", textResultForLlm: JSON.stringify({ id: DOC_PLAN, title: "Side Panel Plan" }) },
        workingDirectory: repo,
      });
      const armTool = controller.tools.find((t) => t.name === "mcp__unpaged__listen_arm");
      await armTool.handler({ documentId: DOC_PLAN, title: "Side Panel Plan", plan: true });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(panelOpens, 1);

      // 2. Passive element_update on an unrelated canvas does NOT create a fake visual plan.
      await controller.hooks.onPostToolUse({
        toolName: "unpaged-element_update",
        toolArgs: { documentId: DOC_OTHER, changes: { properties: { text: "**Status:** 🚀 EXECUTING" } } },
        toolResult: { resultType: "success" },
        workingDirectory: repo,
      });

      // 3. Stage flip to EXECUTING + partial as-built node + cross-repo PR creation.
      await controller.hooks.onPostToolUse({
        toolName: "unpaged-element_update",
        toolArgs: { documentId: DOC_PLAN, changes: { properties: { text: "**Status:** 🚀 EXECUTING" } } },
        toolResult: { resultType: "success" },
        workingDirectory: repo,
      });
      await controller.hooks.onPostToolUse({
        toolName: "unpaged-node_create_with_elements",
        toolArgs: { documentId: DOC_PLAN, title: "📐 As built · 2026-12-02 (partial)" },
        toolResult: { resultType: "success", textResultForLlm: JSON.stringify({ id: NODE_AS_BUILT }) },
        workingDirectory: repo,
      });
      await controller.hooks.onPostToolUse({
        toolName: "bash",
        toolArgs: { command: 'gh pr create --title "Add lib support" --body "Body"' },
        toolResult: { resultType: "success", textResultForLlm: "https://github.com/acme/lib/pull/99\n" },
        workingDirectory: repo,
      });

      // Kick PR tracker and wait for background gh fetch to settle.
      await controller.getPanelSnapshot();
      await prTracker.whenIdle();
      const snap = await controller.getPanelSnapshot();

      assert.equal(snap.repo?.repoName, "shop");
      assert.equal(snap.repo?.branch, "feat/side-panel");
      assert.equal(snap.repo?.plan?.current?.documentId, DOC_PLAN);
      assert.equal(snap.repo?.plan?.current?.stage, "partial");
      assert.equal(snap.repo?.plan?.current?.asBuiltNodeId, NODE_AS_BUILT);
      assert.equal(snap.repo?.plan?.prs?.length, 2);
      const pr99 = snap.repo.plan.prs.find((p) => p.number === 99);
      const pr42 = snap.repo.plan.prs.find((p) => p.number === 42);
      assert.equal(pr99?.isCrossRepo, true);
      assert.equal(pr99?.state, "draft");
      assert.equal(pr99?.checks?.state, "running");
      assert.equal(pr42?.isCrossRepo, false);
      assert.equal(pr42?.state, "open");
      assert.equal(pr42?.checks?.state, "passing");

      assert.equal(snap.listening.active.length, 1);
      assert.equal(snap.listening.active[0].documentId, DOC_PLAN);
      assert.equal(snap.listening.active[0].state, "connected");

      // 4. Architecture direct zero-token sync via document_get settles from unknown -> current (with legacyStyle detected).
      assert.equal(snap.repo.architecture.shown, "unknown");
      const syncRes = await controller.runArchitectureAction("sync");
      assert.equal(syncRes.syncedDirectly, true);
      const afterSync = await controller.getPanelSnapshot();
      assert.equal(afterSync.repo.architecture.shown, "current");
      assert.equal(afterSync.repo.architecture.color, "green");
      assert.equal(afterSync.repo.architecture.legacyStyle, true);

      // 5. Architecture redraw clears legacyStyle once architecture_report runs.
      await controller.runArchitectureAction("redraw");
      assert.match((await controller.getPanelSnapshot()).repo.architecture.headline, /Redrawing in Warm Paper/i);
      assert.ok(prompts.some((p) => p.includes("/unpaged:architecture redraw")));
      clock += 10_000;
      controller.onSessionIdle();

      // 6. Architecture compare sends prompt, shows comparing, rejects concurrent run, settles on idle after grace period.
      await controller.runArchitectureAction("compare");
      assert.equal((await controller.getPanelSnapshot()).repo.architecture.shown, "comparing");
      assert.ok(prompts.some((p) => p.includes("/unpaged:architecture compare")));
      await assert.rejects(() => controller.runArchitectureAction("update"), (err) => err?.status === 409);

      // Early idle within grace period keeps comparing; idle after grace clears it.
      controller.onSessionIdle();
      assert.equal((await controller.getPanelSnapshot()).repo.architecture.shown, "comparing");
      clock += 10_000;
      controller.onSessionIdle();
      assert.equal((await controller.getPanelSnapshot()).repo.architecture.shown, "current");

      // 6. Panel dismiss prevents auto-reopen; explicit /unpaged-panel re-opens it.
      controller.setPanelOpen(true, "unpaged-panel");
      controller.setPanelOpen(false, "unpaged-panel");
      const reportTool = controller.tools.find((t) => t.name === "mcp__unpaged__architecture_report");
      await reportTool.handler({ documentId: DOC_ARCH, state: "current", checkedAt: "2026-12-02" });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(panelOpens, 1);

      const panelCmd = controller.commands.find((c) => c.name === "unpaged-panel");
      await panelCmd.handler({ args: "" });
      assert.equal(panelOpens, 2);

      // 7. Stop listener from controller revokes key and removes active entry.
      await controller.stop(DOC_PLAN);
      assert.deepEqual(revokedKeys, ["key_one"]);
      assert.equal((await controller.getPanelSnapshot()).listening.active.length, 0);
    } finally {
      controller.shutdown();
      prTracker.close();
    }
  });
});

test("panel HTTP server enforces token auth, strict CSP, payload limits, and wires every panel endpoint", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "shop");
    await initFakeGitRepo(repo, { branch: "feat/ui-panel" });

    const store = createCopilotStore({ copilotHome: join(dir, "copilot"), pid: 8888 });
    const prompts = [];
    let updateRan = 0;

    const controller = createUnpagedCopilotController({
      store,
      getCwd: async () => repo,
      pluginVersion: "1.24.0",
      readCachedUpdate: async () => ({ latestVersion: "1.25.0", fresh: true }),
      runPluginUpdate: async () => {
        updateRan += 1;
        return { ok: true };
      },
      sendPrompt: async (p) => prompts.push(p),
      executeTool: async (name, args) => {
        if (name.endsWith("agent_listener_key_create")) {
          return { resultType: "success", textResultForLlm: JSON.stringify(makeMint(args.documentId, "key_srv")) };
        }
        if (name.endsWith("agent_listener_key_revoke")) {
          return { resultType: "success", textResultForLlm: "{}" };
        }
        return { resultType: "success", textResultForLlm: "{}" };
      },
      poll: async () => ({ ok: true, status: 200, events: [] }),
      sleep: (_ms, signal) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", resolve, { once: true });
        }),
    });

    const panelServer = createCopilotPanelServer({ controller, token: "secret-test-token-123456" });
    try {
      const [s1, s2] = await Promise.all([panelServer.ensureStarted(), panelServer.ensureStarted()]);
      assert.equal(s1.port, s2.port);
      const base = `http://127.0.0.1:${s1.port}`;

      // Missing or invalid token fails closed with 401 on every route.
      assert.equal((await fetch(`${base}/`)).status, 401);
      assert.equal((await fetch(`${base}/panel.js`)).status, 401);
      assert.equal((await fetch(`${base}/api/status`)).status, 401);
      assert.equal(
        (await fetch(`${base}/api/status`, { headers: { "X-Unpaged-Token": "wrong-token" } })).status,
        401
      );

      // Authenticated HTML injects token into static asset links and sets strict CSP + security headers.
      const htmlRes = await fetch(s1.url);
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers.get("content-security-policy") || "", /default-src 'self'/);
      assert.equal(htmlRes.headers.get("referrer-policy"), "no-referrer");
      assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
      const html = await htmlRes.text();
      assert.ok(html.includes('/panel.css?token=secret-test-token-123456'));
      assert.ok(html.includes('/panel.js?token=secret-test-token-123456'));

      assert.equal((await fetch(`${base}/panel.css?token=secret-test-token-123456`)).status, 200);
      assert.equal((await fetch(`${base}/panel.js?token=secret-test-token-123456`)).status, 200);

      const authHeaders = {
        "Content-Type": "application/json",
        "X-Unpaged-Token": "secret-test-token-123456",
      };

      // GET /api/status returns repo + listening + pluginUpdate.
      const statusRes = await fetch(`${base}/api/status`, { headers: authHeaders });
      assert.equal(statusRes.status, 200);
      const statusData = await statusRes.json();
      assert.equal(statusData.repo?.repoName, "shop");
      assert.equal(statusData.repo?.branch, "feat/ui-panel");
      assert.equal(statusData.pluginUpdate?.updateAvailable, true);

      // POST /api/listen/start arms a listener and returns updated snapshot.
      const startRes = await fetch(`${base}/api/listen/start`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ documentId: DOC_PLAN, title: "Server Plan" }),
      });
      assert.equal(startRes.status, 200);
      const startData = await startRes.json();
      assert.equal(startData.snapshot.listening.active.length, 1);

      // POST /api/plugin/update rejects forbidden parameters and asks for confirmation while listening.
      const badUpdate = await fetch(`${base}/api/plugin/update`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ command: "rm -rf /" }),
      });
      assert.equal(badUpdate.status, 400);

      const warnUpdate = await fetch(`${base}/api/plugin/update`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(warnUpdate.status, 409);
      const warnData = await warnUpdate.json();
      assert.equal(warnData.needsConfirm, true);
      assert.equal(updateRan, 0);

      const forceUpdate = await fetch(`${base}/api/plugin/update`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ force: true }),
      });
      assert.equal(forceUpdate.status, 200);
      assert.equal(updateRan, 1);

      // POST /api/listen/stop stops the active listener cleanly.
      const stopRes = await fetch(`${base}/api/listen/stop`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ documentId: DOC_PLAN }),
      });
      assert.equal(stopRes.status, 200);
      assert.equal((await stopRes.json()).snapshot.listening.active.length, 0);

      // POST /api/plan/action and /api/architecture/action trigger prompts in the session.
      const planRes = await fetch(`${base}/api/plan/action`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ action: "create" }),
      });
      assert.equal(planRes.status, 200);
      assert.ok(prompts.some((p) => p.includes("/unpaged:visual-plan")));

      const archRes = await fetch(`${base}/api/architecture/action`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ action: "create" }),
      });
      assert.equal(archRes.status, 200);
      assert.ok(prompts.some((p) => p.includes("/unpaged:architecture")));

      // Rejects malformed JSON and invalid documentId.
      const badJson = await fetch(`${base}/api/listen/start`, {
        method: "POST",
        headers: authHeaders,
        body: "{bad",
      });
      assert.equal(badJson.status, 400);

      const badDoc = await fetch(`${base}/api/listen/start`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ documentId: "../etc/passwd" }),
      });
      assert.equal(badDoc.status, 400);

      // Utility test for injectAssetTokenParams.
      assert.equal(
        injectAssetTokenParams('<link href="/panel.css"><a href="//evil.test/x"></a>', "abc"),
        '<link href="/panel.css?token=abc"><a href="//evil.test/x"></a>'
      );
    } finally {
      controller.shutdown();
      await panelServer.close();
    }
  });
});

test("heredoc commit with apostrophe still attaches visual plan PR preview and records PR, and refused/denied revokes surface clearly without wasting chat turns", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "shop");
    await initFakeGitRepo(repo, { branch: "feat/heredoc-fix" });
    const store = createCopilotStore({ copilotHome: join(dir, "copilot"), pid: 9999 });
    const prompts = [];
    let revokeMode = "denied";

    const controller = createUnpagedCopilotController({
      store,
      getCwd: async () => repo,
      sendPrompt: async (p) => prompts.push(p),
      executeTool: async (name, args) => {
        if (name.endsWith("agent_listener_key_create")) {
          return { resultType: "success", textResultForLlm: JSON.stringify(makeMint(args.documentId, "key_live")) };
        }
        if (name.endsWith("agent_listener_key_revoke")) {
          return { resultType: revokeMode };
        }
        return { resultType: "success", textResultForLlm: "{}" };
      },
      poll: async () => ({ ok: true, status: 200, events: [] }),
      sleep: (_ms, signal) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", resolve, { once: true });
        }),
    });

    const panelServer = createCopilotPanelServer({ controller, token: "revoke-test-token" });
    try {
      const { port } = await panelServer.ensureStarted();
      const base = `http://127.0.0.1:${port}`;
      const authHeaders = {
        "Content-Type": "application/json",
        "X-Unpaged-Token": "revoke-test-token",
      };

      // 1. Visual plan + chained heredoc commit containing an apostrophe + gh pr create.
      await controller.hooks.onPostToolUse({
        toolName: "unpaged-document_create",
        toolArgs: { folderId: "visual-plans", title: "Heredoc Plan" },
        toolResult: { resultType: "success", textResultForLlm: JSON.stringify({ id: DOC_PLAN, title: "Heredoc Plan" }) },
        workingDirectory: repo,
      });
      const prOut = await controller.hooks.onPostToolUse({
        toolName: "bash",
        toolArgs: {
          command:
            'git commit -m "$(cat <<\'EOF\'\nDon\'t crash on empty plan\nEOF\n)" && git push -u origin HEAD && gh pr create --title "Fix crash" --body "Body"',
        },
        toolResult: {
          resultType: "success",
          textResultForLlm: "https://github.com/acme/shop/pull/55\n",
        },
        workingDirectory: repo,
      });
      assert.ok(prOut?.additionalContext?.includes(DOC_PLAN));
      assert.ok(prOut?.additionalContext?.includes("https://github.com/acme/shop/pull/55"));
      const snapAfterPr = await controller.getPanelSnapshot();
      assert.equal(snapAfterPr.repo?.plan?.prs?.length, 1);
      assert.equal(snapAfterPr.repo?.plan?.prs?.[0]?.number, 55);

      // 2. Arm listener, then stop via /api/listen/stop when revoke is denied: warning surfaces key_live!
      await controller.arm(DOC_PLAN, "Heredoc Plan");
      const stopRes = await fetch(`${base}/api/listen/stop`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ documentId: DOC_PLAN }),
      });
      assert.equal(stopRes.status, 200);
      const stopData = await stopRes.json();
      assert.equal(stopData.unrevoked?.length, 1);
      assert.deepEqual(stopData.unrevoked[0].keyIds, ["key_live"]);
      assert.deepEqual(stopData.unrevoked[0].denied, ["key_live"]);
      assert.match(stopData.warning || "", /key_live/);
      assert.match(stopData.warning || "", /permission rules deny/i);

      // 3. /api/listen/revoke when permission rules deny MUST NOT send a chat prompt and returns 403.
      const deniedRevoke = await fetch(`${base}/api/listen/revoke`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ documentId: DOC_PLAN }),
      });
      assert.equal(deniedRevoke.status, 403);
      const deniedData = await deniedRevoke.json();
      assert.equal(deniedData.ok, false);
      assert.deepEqual(deniedData.denied, ["key_live"]);
      assert.equal(prompts.length, 0);

      // 4. When rejected (user declined extension prompt, not denied by rule), /api/listen/revoke delegates to chat.
      revokeMode = "rejected";
      const rejectedRevoke = await fetch(`${base}/api/listen/revoke`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ documentId: DOC_PLAN }),
      });
      assert.equal(rejectedRevoke.status, 200);
      const rejectedData = await rejectedRevoke.json();
      assert.equal(rejectedData.delegatedToChat, true);
      assert.equal(prompts.length, 1);
      assert.ok(prompts[0].includes("/unpaged:listen revoke"));
    } finally {
      controller.shutdown();
      await panelServer.close();
    }
  });
});

test("Copilot panel.js stays DOM-safe, renders Redraw for legacy canvases, and shows Sync status on any loaded canvas", async () => {
  const source = await readFile(new URL("./panel/panel.js", import.meta.url), "utf8");
  assert.equal(/\.innerHTML\s*=|\binsertAdjacentHTML\s*\(/.test(source), false);
  assert.ok(source.includes("Redraw in Warm Paper"));
  assert.ok(source.includes("arch.legacyStyle === true"));
  assert.ok(source.includes('arch.documentId && arch.shown !== "comparing" && arch.shown !== "none"'));
});

test("Copilot fallback Sync status prompt instructs agent to report legacyStyle when document_get is denied", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "shop");
    await initFakeGitRepo(repo, { branch: "feat/sync-fallback" });
    await mkdir(join(repo, ".unpaged"), { recursive: true });
    await writeFile(join(repo, ".unpaged", "architecture.json"), JSON.stringify({ documentId: DOC_ARCH, title: "shop architecture" }), "utf8");

    const store = createCopilotStore({ copilotHome: join(dir, "copilot"), pid: 9999 });
    const prompts = [];
    const controller = createUnpagedCopilotController({
      store,
      getCwd: async () => repo,
      sendPrompt: async (p) => prompts.push(p),
      executeTool: async (name) => {
        if (name.endsWith("document_get")) {
          return { resultType: "denied" };
        }
        return { resultType: "success", textResultForLlm: "{}" };
      },
      poll: async () => ({ ok: true, status: 200, events: [] }),
      sleep: (_ms, signal) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", resolve, { once: true });
        }),
    });

    try {
      const reportTool = controller.tools.find((t) => t.name === "mcp__unpaged__architecture_report");
      assert.equal(reportTool?.parameters?.properties?.legacyStyle?.description, "True when the root canvas uses pre-Warm-Paper styling");

      const res = await controller.runArchitectureAction("sync");
      assert.notEqual(res?.syncedDirectly, true);
      assert.equal(prompts.length, 1);
      assert.match(prompts[0], /legacyStyle/);
      assert.match(prompts[0], /#f6efe3/);

      await reportTool.handler({
        documentId: DOC_ARCH,
        state: "current",
        checkedAt: "2026-12-11",
        commit: "1234567",
        legacyStyle: true,
      });
      const snap = await controller.getPanelSnapshot();
      assert.equal(snap.repo.architecture.legacyStyle, true);
    } finally {
      controller.shutdown();
    }
  });
});

function mountCopilotPanel(source, { initialFetchHandler } = {}) {
  function makeNode(tagName) {
    return {
      tagName: String(tagName || "div").toUpperCase(),
      className: "",
      textContent: "",
      children: [],
      style: { cssText: "", color: "", getPropertyValue: () => "" },
      dataset: {},
      attributes: {},
      listeners: {},
      checked: false,
      disabled: false,
      open: false,
      type: "",
      value: "",
      href: "",
      target: "",
      rel: "",
      title: "",
      id: "",
      htmlFor: "",
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      get firstChild() {
        return this.children[0] || null;
      },
      setAttribute(name, value) {
        this.attributes[name] = String(value);
      },
      getAttribute(name) {
        return this.attributes[name];
      },
      addEventListener(type, fn) {
        (this.listeners[type] ||= []).push(fn);
      },
      remove() {},
    };
  }

  function findAllNodes(root, predicate, out = []) {
    if (predicate(root)) out.push(root);
    for (const child of root.children || []) {
      findAllNodes(child, predicate, out);
    }
    return out;
  }

  const appEl = makeNode("main");
  const documentListeners = {};
  const windowListeners = {};
  const timers = new Map();
  let nextTimerId = 1;
  let visibilityState = "visible";
  let statusCalls = 0;

  let fetchImpl =
    initialFetchHandler ||
    (async () => ({
      ok: true,
      status: 200,
      async json() {
        return { repo: null };
      },
    }));

  const fakeDocument = {
    getElementById(id) {
      return id === "app" ? appEl : null;
    },
    createElement: makeNode,
    documentElement: makeNode("html"),
    get visibilityState() {
      return visibilityState;
    },
    set visibilityState(next) {
      visibilityState = next;
    },
    addEventListener(type, fn) {
      (documentListeners[type] ||= []).push(fn);
    },
  };

  const fakeWindow = {
    location: { search: "?token=secret-test-token" },
    addEventListener(type, fn) {
      (windowListeners[type] ||= []).push(fn);
    },
    matchMedia: () => ({ matches: true, addEventListener() {} }),
  };

  const sandbox = {
    window: fakeWindow,
    document: fakeDocument,
    URLSearchParams,
    fetch: async (path, opts) => {
      if (path === "/api/status") {
        statusCalls += 1;
      }
      return fetchImpl(path, opts, statusCalls);
    },
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { id, fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };

  vm.runInNewContext(source, sandbox);

  async function flush() {
    for (let i = 0; i < 12; i++) {
      await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  return {
    appEl,
    fakeDocument,
    getStatusCalls: () => statusCalls,
    setFetchHandler(fn) {
      fetchImpl = fn;
    },
    activeTimers() {
      return [...timers.values()].map(({ id, delay }) => ({ id, delay }));
    },
    async fireNextTimer() {
      const first = timers.values().next().value;
      assert.ok(first, "expected an active poll timer");
      timers.delete(first.id);
      first.fn();
      await flush();
      return first.delay;
    },
    async dispatchWindow(type, event = {}) {
      for (const fn of windowListeners[type] || []) {
        await fn(event);
      }
      await flush();
    },
    textContents() {
      return findAllNodes(appEl, (n) => typeof n.textContent === "string" && n.textContent.length > 0).map(
        (n) => ({ className: n.className, text: n.textContent })
      );
    },
    findButton(label) {
      return findAllNodes(appEl, (n) => n.tagName === "BUTTON" && n.textContent === label)[0] || null;
    },
    errorBannerText() {
      const banner = findAllNodes(appEl, (n) => n.className === "error-banner")[0];
      return banner ? banner.textContent : null;
    },
    flush,
  };
}

test("Copilot panel.js keeps retrying after 502 errors, clears banner on recovery, preserves action errors, and retries on focus", async () => {
  const source = await readFile(new URL("./panel/panel.js", import.meta.url), "utf8");
  const baseArch = {
    documentId: DOC_ARCH,
    title: "shop",
    boardUrl: `https://unpaged.io/document/${DOC_ARCH}/edit`,
    legacyStyle: false,
  };
  const comparingSnapshot = {
    repo: {
      repoRoot: "/tmp/shop",
      repoName: "shop",
      branch: "main",
      plan: { branch: "main", isDefaultBranch: true, current: null, recent: [], prs: [] },
      architecture: {
        ...baseArch,
        shown: "comparing",
        color: "yellow",
        headline: "Redrawing in Warm Paper…",
        detail: "Settles automatically once this Copilot chat finishes.",
        actions: [],
      },
    },
    listening: { active: [], inactiveForRepo: [] },
    pluginUpdate: null,
  };
  const currentSnapshot = {
    repo: {
      repoRoot: "/tmp/shop",
      repoName: "shop",
      branch: "main",
      plan: { branch: "main", isDefaultBranch: true, current: null, recent: [], prs: [] },
      architecture: {
        ...baseArch,
        shown: "current",
        color: "green",
        headline: "Checked today",
        detail: "Up to date on 11 Dec at commit 1234567",
        actions: ["compare", "update"],
      },
    },
    listening: { active: [], inactiveForRepo: [] },
    pluginUpdate: null,
  };

  let mode = "comparing";
  let actionMode = "ok";
  const panel = mountCopilotPanel(source, {
    initialFetchHandler: async (path) => {
      if (path === "/api/architecture/action") {
        if (actionMode === "500") {
          return {
            ok: false,
            status: 500,
            async json() {
              return { error: "Action boom" };
            },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return { snapshot: comparingSnapshot };
          },
        };
      }
      if (mode === "502") {
        return {
          ok: false,
          status: 502,
          async json() {
            throw new Error("not json");
          },
        };
      }
      const snapshot = mode === "comparing" ? comparingSnapshot : currentSnapshot;
      return {
        ok: true,
        status: 200,
        async json() {
          return snapshot;
        },
      };
    },
  });

  await panel.flush();
  assert.equal(panel.getStatusCalls(), 1);
  assert.ok(panel.textContents().some((n) => n.text === "Redrawing in Warm Paper…"));
  assert.equal(panel.errorBannerText(), null);
  assert.deepEqual(
    panel.activeTimers().map((t) => t.delay),
    [1200]
  );

  // Consecutive HTTP 502 responses schedule 3s -> 6s -> 12s -> 24s -> 30s backoff and display the error banner.
  mode = "502";
  for (const expectedDelay of [3000, 6000, 12000, 24000, 30000]) {
    await panel.fireNextTimer();
    assert.ok(panel.textContents().some((n) => n.text === "Redrawing in Warm Paper…"));
    assert.equal(panel.errorBannerText(), "Request failed (502)");
    assert.deepEqual(
      panel.activeTimers().map((t) => t.delay),
      [expectedDelay]
    );
  }

  // Recovery updates card to Checked today, clears 502 banner, and restores 2500ms polling.
  mode = "current";
  await panel.fireNextTimer();
  assert.ok(panel.textContents().some((n) => n.text === "Checked today"));
  assert.equal(panel.errorBannerText(), null);
  assert.deepEqual(
    panel.activeTimers().map((t) => t.delay),
    [2500]
  );

  // Action error from handleArchitectureAction (HTTP 500) survives a subsequent healthy /api/status poll.
  const compareBtn = panel.findButton("Compare with code");
  assert.ok(compareBtn);
  actionMode = "500";
  await compareBtn.listeners.click[0]();
  await panel.flush();
  assert.equal(panel.errorBannerText(), "Action boom");

  await panel.fireNextTimer();
  assert.equal(panel.errorBannerText(), "Action boom");

  // Hitting 502 schedules backoff; firing window focus retries immediately.
  mode = "502";
  await panel.fireNextTimer();
  assert.deepEqual(
    panel.activeTimers().map((t) => t.delay),
    [3000]
  );
  const callsBeforeFocus = panel.getStatusCalls();
  mode = "current";
  await panel.dispatchWindow("focus");
  assert.equal(panel.getStatusCalls(), callsBeforeFocus + 1);
  assert.deepEqual(
    panel.activeTimers().map((t) => t.delay),
    [2500]
  );
});
