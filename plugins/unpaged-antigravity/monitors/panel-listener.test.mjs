import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
import { KEY_DIR_RELATIVE, PANEL_PROTOCOL_PREAMBLE, STATUS_DIR_RELATIVE } from "./listen-core.mjs";
import { runMonitor } from "./listen.mjs";
import { acquireMonitorOwnership } from "./ownership.mjs";
import {
  createPanelListenerManager,
  isChatUnavailableFailure,
  listenArmPrompt,
  listenRevokePrompt,
  readSidecarRuntime,
  removeSidecarRuntime,
  writeSidecarRuntime,
} from "./panel-listener.mjs";
import { writeListenerBinding } from "./plan-state.mjs";

const KEYS_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "keys.mjs");
const DOC_1 = "11111111-2222-3333-4444-555555555555";
const DOC_2 = "22222222-3333-4444-5555-666666666666";
const KEY_1 = "A".repeat(43);
const KEY_2 = "B".repeat(43);

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "unpaged-agy-panel-listener-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedStoredKey(homeDir, documentId, { key = KEY_1, keyId = "key-1", title = "Plan A", cwd = null } = {}) {
  const keyDir = join(homeDir, KEY_DIR_RELATIVE);
  await mkdir(keyDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(keyDir, `${documentId}.json`),
    JSON.stringify({
      pollUrl: "https://mcp.unpaged.io/events/poll",
      key,
      documentId,
      keyId,
      title,
      cwd,
      createdAt: "2026-11-29T10:00:00.000Z",
    }),
    { mode: 0o600 }
  );
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

test("panel-listener delivers batched @agent events to owning chat, passes keys.mjs alive/desktop-host, stops silently, and never leaks secrets", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    await writeFile(join(repo, ".git", "HEAD"), "ref: refs/heads/feat/live\n", "utf8");
    await seedStoredKey(home, DOC_1, { title: "Live Plan", cwd: repo });

    const delivered = [];
    let pollCount = 0;
    const manager = createPanelListenerManager({
      homeDir: home,
      agentApi: {
        async sendMessage(conversationId, message) {
          delivered.push({ conversationId, message });
          return { success: true };
        },
      },
      poll: async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return {
            events: [
              {
                type: "agent-inbox-event",
                id: "evt-1",
                reason: "mention",
                documentId: DOC_1,
                threadId: "thr-1",
                resolved: false,
                authorName: "Ilie",
                authorRole: "owner",
                textPreview: "@agent tighten Phase 2",
              },
            ],
            nextCursor: "cur-1",
          };
        }
        return { events: [], nextCursor: "cur-1" };
      },
      pollIntervalMs: 50,
      idlePollIntervalMs: 50,
      batchFlushDelayMs: 10,
      replyingHoldMs: 5000,
    });

    await writeSidecarRuntime({
      homeDir: home,
      pid: process.pid,
      port: 43210,
      appDataDir: "/tmp/ag-desktop",
      lsAddress: "127.0.0.1:49001",
    });
    const runtime = await readSidecarRuntime({ homeDir: home });
    assert.equal(runtime?.pid, process.pid);
    assert.equal(runtime?.port, 43210);
    assert.equal(JSON.stringify(runtime).includes("token"), false);
    assert.equal(JSON.stringify(runtime).includes("49001"), false);

    try {
      const started = await manager.start(DOC_1, {
        conversationId: "conv-owner-1",
        cwd: repo,
        title: "Live Plan",
      });
      assert.equal(started.ok, true);

      assert.equal(
        await waitFor(() => delivered.length === 1),
        true,
        "expected @agent event to be delivered to owning conversation"
      );
      assert.equal(delivered[0].conversationId, "conv-owner-1");
      assert.ok(delivered[0].message.startsWith(PANEL_PROTOCOL_PREAMBLE));
      assert.ok(delivered[0].message.includes('"id":"evt-1"'));
      assert.equal(delivered[0].message.includes(KEY_1), false);

      // Verify keys.mjs alive and desktop-host recognize live panel-v1 ownership for the matching conversation.
      const baseEnv = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        ANTIGRAVITY_APP_DATA_DIR: "/tmp/ag-desktop",
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:49001",
        ANTIGRAVITY_CONVERSATION_ID: "conv-owner-1",
        UNPAGED_DESKTOP_HOST_WAIT_MS: "250",
      };
      const aliveRes = await execFileAsync(process.execPath, [KEYS_SCRIPT, "alive", DOC_1], { env: baseEnv, encoding: "utf8" });
      assert.equal(aliveRes.stdout.trim(), "monitor:connected");

      const hostRes = await execFileAsync(process.execPath, [KEYS_SCRIPT, "desktop-host", DOC_1], { env: baseEnv, encoding: "utf8" });
      assert.equal(hostRes.stdout.trim(), "desktop-host:connected");

      // A different conversation must NOT be told desktop-host:connected.
      const wrongConvRes = await execFileAsync(process.execPath, [KEYS_SCRIPT, "desktop-host", DOC_1], {
        env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: "conv-other-chat" },
        encoding: "utf8",
      });
      assert.equal(wrongConvRes.stdout.trim(), "desktop-host:timeout");

      // Strict --this-chat mode fails closed (desktop-host:unverified) when ANTIGRAVITY_CONVERSATION_ID is unset
      // or mismatches, and prints desktop-host:connected only for the matching conversation.
      const envWithoutConv = { ...baseEnv };
      delete envWithoutConv.ANTIGRAVITY_CONVERSATION_ID;
      const strictUnsetRes = await execFileAsync(process.execPath, [KEYS_SCRIPT, "desktop-host", DOC_1, "--this-chat"], {
        env: envWithoutConv,
        encoding: "utf8",
      });
      assert.equal(strictUnsetRes.stdout.trim(), "desktop-host:unverified");

      const strictOtherRes = await execFileAsync(process.execPath, [KEYS_SCRIPT, "desktop-host", DOC_1, "--this-chat"], {
        env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: "conv-other-chat" },
        encoding: "utf8",
      });
      assert.equal(strictOtherRes.stdout.trim(), "desktop-host:unverified");

      const strictMatchRes = await execFileAsync(process.execPath, [KEYS_SCRIPT, "desktop-host", DOC_1, "--this-chat"], {
        env: baseEnv,
        encoding: "utf8",
      });
      assert.equal(strictMatchRes.stdout.trim(), "desktop-host:connected");

      // Terminal `agy` CLI (antigravity-cli appDataDir or missing LS address) must fall back (desktop-host:absent).
      const cliRes = await execFileAsync(process.execPath, [KEYS_SCRIPT, "desktop-host", DOC_1], {
        env: { ...baseEnv, ANTIGRAVITY_APP_DATA_DIR: "/tmp/antigravity-cli", ANTIGRAVITY_LS_ADDRESS: "" },
        encoding: "utf8",
      });
      assert.equal(cliRes.stdout.trim(), "desktop-host:absent");

      // Different key stored on disk (mismatched configHash) must NOT report desktop-host:connected.
      await seedStoredKey(home, DOC_1, { key: KEY_2, keyId: "key-2", title: "Live Plan", cwd: repo });
      const wrongKeyRes = await execFileAsync(process.execPath, [KEYS_SCRIPT, "desktop-host", DOC_1], {
        env: baseEnv,
        encoding: "utf8",
      });
      assert.equal(wrongKeyRes.stdout.trim(), "desktop-host:timeout");
      await seedStoredKey(home, DOC_1, { key: KEY_1, keyId: "key-1", title: "Live Plan", cwd: repo });

      // Snapshot contains live state and NEVER contains raw key or pollUrl.
      const snap = await manager.getSnapshot({ currentConversationId: "conv-owner-1" });
      assert.equal(snap.active.length, 1);
      assert.equal(snap.active[0].unread, 1);
      assert.equal(snap.active[0].replying, true);
      assert.equal(snap.active[0].matchesCurrentChat, true);
      assert.equal(JSON.stringify(snap).includes(KEY_1), false);
      assert.equal(JSON.stringify(snap).includes("events/poll"), false);

      // Instant silent stop keeps key on disk for one-click resume.
      await manager.stop(DOC_1);
      assert.equal(manager.activeCount(), 0);
      await access(join(home, KEY_DIR_RELATIVE, `${DOC_1}.json`));

      // Missing key returns needsMint prompt instead of erroring.
      const missingRes = await manager.start(DOC_2, { conversationId: "conv-owner-1", title: "Unkeyed" });
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.needsMint, true);
      assert.ok(missingRes.prompt.includes(DOC_2));
    } finally {
      await manager.stopAll();
      await removeSidecarRuntime({ homeDir: home, pid: process.pid });
    }
  });
});

test("panel-listener stops with chat-unavailable when owning conversation is gone and never hijacks another chat", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    await seedStoredKey(home, DOC_1, { title: "Orphaned Plan" });

    const manager = createPanelListenerManager({
      homeDir: home,
      agentApi: {
        async sendMessage() {
          return { error: "Conversation not found" };
        },
      },
      poll: async () => ({
        events: [
          {
            type: "agent-inbox-event",
            id: "evt-dead",
            reason: "mention",
            documentId: DOC_1,
            threadId: "thr-dead",
            resolved: false,
            authorName: "Ilie",
            authorRole: "owner",
            textPreview: "@agent ping",
          },
        ],
        nextCursor: "cur-dead",
      }),
      pollIntervalMs: 50,
      batchFlushDelayMs: 10,
    });

    try {
      await manager.start(DOC_1, { conversationId: "conv-deleted" });
      assert.equal(
        await waitFor(async () => {
          const snap = await manager.getSnapshot();
          return snap.active.some((c) => c.documentId === DOC_1 && c.state === "stopped" && c.reason === "chat-unavailable");
        }),
        true
      );
      assert.equal(manager.activeCount(), 0);
    } finally {
      await manager.stopAll();
    }
  });
});

test("panel-listener handles HTTP 401 retirement, HTTP 409 supersession, ownership takeover, and ignores stale bindings across restarts", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    await seedStoredKey(home, DOC_1, { key: KEY_1, title: "Revoked Plan" });
    await seedStoredKey(home, DOC_2, { key: KEY_2, title: "Superseded Plan" });

    // Seed a stale binding from BEFORE boot and a fresh binding AFTER boot.
    const bootMs = Date.parse("2026-11-29T18:00:00.000Z");
    await writeListenerBinding(
      {
        documentId: DOC_1,
        conversationId: "conv-old",
        requested: true,
        requestedAt: "2026-11-29T17:00:00.000Z",
      },
      { homeDir: home }
    );

    const manager = createPanelListenerManager({
      homeDir: home,
      startedAtMs: bootMs,
      agentApi: { async sendMessage() { return { success: true }; } },
      poll: async (cfg) => {
        if (cfg.documentId === DOC_1) return { terminal: 401 };
        return { terminal: 409 };
      },
      pollIntervalMs: 50,
    });

    try {
      // Stale pre-boot binding must NOT auto-start on restart.
      const autoStartedStale = await manager.syncRequestedBindings();
      assert.deepEqual(autoStartedStale, []);
      assert.equal(manager.activeCount(), 0);

      // Fresh post-boot binding starts automatically.
      await writeListenerBinding(
        {
          documentId: DOC_1,
          conversationId: "conv-fresh",
          requested: true,
          requestedAt: "2026-11-29T18:00:05.000Z",
        },
        { homeDir: home }
      );
      const autoStartedFresh = await manager.syncRequestedBindings();
      assert.deepEqual(autoStartedFresh, [DOC_1]);

      // HTTP 401 retires DOC_1 key file and surfaces attention row.
      assert.equal(
        await waitFor(async () => {
          const snap = await manager.getSnapshot();
          return snap.active.some((c) => c.documentId === DOC_1 && c.reason === "http-401");
        }),
        true
      );
      await assert.rejects(access(join(home, KEY_DIR_RELATIVE, `${DOC_1}.json`)));

      // HTTP 409 stops DOC_2 without deleting its key file.
      await manager.start(DOC_2, { conversationId: "conv-fresh" });
      assert.equal(
        await waitFor(async () => {
          const snap = await manager.getSnapshot();
          return snap.active.some((c) => c.documentId === DOC_2 && c.reason === "http-409");
        }),
        true
      );
      const stillThere = JSON.parse(await readFile(join(home, KEY_DIR_RELATIVE, `${DOC_2}.json`), "utf8"));
      assert.equal(stillThere.key, KEY_2);
    } finally {
      await manager.stopAll();
    }

    // Ownership handoff: another listener acquiring DOC_2's quorum stops the panel listener cleanly.
    const manager2 = createPanelListenerManager({
      homeDir: home,
      agentApi: { async sendMessage() { return { success: true }; } },
      poll: async () => ({ events: [], nextCursor: null }),
      pollIntervalMs: 100,
    });
    let externalOwner = null;
    try {
      await manager2.start(DOC_2, { conversationId: "conv-handoff" });
      assert.equal(
        await waitFor(async () => {
          const snap = await manager2.getSnapshot();
          return snap.active.some((c) => c.documentId === DOC_2 && c.state === "connected");
        }),
        true
      );
      externalOwner = await acquireMonitorOwnership({
        home,
        documentId: DOC_2,
        onTakeover: () => {},
      });
      assert.ok(externalOwner);
      assert.equal(
        await waitFor(() => manager2.activeCount() === 0),
        true,
        "panel listener should yield when another local listener takes ownership"
      );
    } finally {
      await externalOwner?.release().catch(() => {});
      await manager2.stopAll();
    }
  });
});

test("panel-listener clears unread and replying once replyingHoldMs passes after delivery", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    await seedStoredKey(home, DOC_1, { title: "Burst Plan" });
    let delivered = 0;
    let calls = 0;
    const manager = createPanelListenerManager({
      homeDir: home,
      agentApi: {
        async sendMessage() {
          delivered += 1;
          return { success: true };
        },
      },
      poll: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            events: [
              {
                type: "agent-inbox-event",
                id: "evt-clear-1",
                reason: "mention",
                documentId: DOC_1,
                threadId: "thr-clear",
                resolved: false,
                authorName: "Ilie",
                authorRole: "owner",
                textPreview: "@agent check",
              },
            ],
            nextCursor: "cur-clear",
          };
        }
        return { events: [], nextCursor: "cur-clear" };
      },
      pollIntervalMs: 50,
      batchFlushDelayMs: 10,
      replyingHoldMs: 60,
    });
    try {
      await manager.start(DOC_1, { conversationId: "conv-clear" });
      assert.equal(await waitFor(() => delivered === 1), true);
      assert.equal(
        await waitFor(async () => {
          const snap = await manager.getSnapshot();
          const row = snap.active.find((c) => c.documentId === DOC_1);
          return Boolean(row && row.replying === false && row.unread === 0);
        }),
        true,
        "expected unread and replying to reset after replyingHoldMs"
      );
    } finally {
      await manager.stopAll();
    }
  });
});

test("panel-listener requeues failed sends with backoff, ignores collaborator words in execFile error.message, and chunks oversized bursts", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    await seedStoredKey(home, DOC_1, { title: "Retry & Chunk Plan" });

    // Unit check on failure classifier: argv echo containing collaborator words is NOT chat-unavailable.
    assert.equal(
      isChatUnavailableFailure({
        error: `Command failed: agentapi send-message conv-1 ${PANEL_PROTOCOL_PREAMBLE}\n{"textPreview":"@agent the deleted-user flow still 404s"}`,
        stderr: "",
      }),
      false
    );
    assert.equal(
      isChatUnavailableFailure({
        error: "Command failed: agentapi send-message conv-1 ...",
        stderr: "Error: conversation not found",
      }),
      true
    );
    assert.equal(isChatUnavailableFailure({ code: "ENOENT", error: "spawn agentapi ENOENT" }), true);

    const delivered = [];
    let attempts = 0;
    let pollCalls = 0;
    const manager = createPanelListenerManager({
      homeDir: home,
      agentApi: {
        async sendMessage(conversationId, message) {
          attempts += 1;
          if (attempts === 1) {
            // Simulates execFile failure echoing collaborator comment containing "deleted".
            return {
              error: `Command failed: agentapi send-message ${conversationId} ${message}`,
              stderr: "",
            };
          }
          delivered.push(message);
          return { success: true };
        },
      },
      poll: async () => {
        pollCalls += 1;
        if (pollCalls === 1) {
          return {
            events: [
              {
                type: "agent-inbox-event",
                id: "evt-retry-1",
                reason: "mention",
                documentId: DOC_1,
                threadId: "thr-1",
                resolved: false,
                authorName: "Alice",
                authorRole: "editor",
                textPreview: "@agent the deleted-user flow still 404s",
              },
              {
                type: "agent-inbox-event",
                id: "evt-chunk-2",
                reason: "mention",
                documentId: DOC_1,
                threadId: "thr-2",
                resolved: false,
                authorName: "Bob",
                authorRole: "editor",
                textPreview: `@agent second item ${"x".repeat(420)}`,
              },
              {
                type: "agent-inbox-event",
                id: "evt-chunk-3",
                reason: "mention",
                documentId: DOC_1,
                threadId: "thr-3",
                resolved: false,
                authorName: "Cara",
                authorRole: "editor",
                textPreview: `@agent third item ${"y".repeat(420)}`,
              },
            ],
            nextCursor: "cur-retry-1",
          };
        }
        return { events: [], nextCursor: "cur-retry-1" };
      },
      pollIntervalMs: 50,
      batchFlushDelayMs: 10,
      deliveryRetryBaseMs: 25,
      deliveryRetryMaxMs: 50,
      maxBatchMessageChars: PANEL_PROTOCOL_PREAMBLE.length + 700,
      replyingHoldMs: 40,
    });

    try {
      await manager.start(DOC_1, { conversationId: "conv-retry" });
      assert.equal(
        await waitFor(() => delivered.join("\n").includes("evt-chunk-3")),
        true,
        "expected retried first chunk and subsequent chunks to all be delivered"
      );
      assert.ok(attempts >= 3, "expected at least 1 retry plus chunked sends");
      assert.ok(delivered.length >= 2, "expected burst to split across bounded messages");
      const allDelivered = delivered.join("\n");
      assert.ok(allDelivered.includes('"id":"evt-retry-1"'));
      assert.ok(allDelivered.includes('"id":"evt-chunk-2"'));
      assert.ok(allDelivered.includes('"id":"evt-chunk-3"'));
      assert.equal(
        await waitFor(async () => {
          const snap = await manager.getSnapshot();
          const row = snap.active.find((c) => c.documentId === DOC_1);
          return Boolean(row && row.state === "connected" && row.replying === false && row.unread === 0);
        }),
        true,
        "expected listener to remain connected and clear replying/unread after retry succeeds"
      );
    } finally {
      await manager.stopAll();
    }
  });
});

test("panel-listener preserves cursor and seen across chat-unavailable stop and never overwrites live owner on ownership-unavailable", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    await seedStoredKey(home, DOC_1, { title: "Cursor Safety Plan" });

    // Server replays old-1 and old-2 when cursor is null, and returns new-3 at cursor c1.
    let failOnNew = true;
    const deliveredChatA = [];
    const pollFn = async (_cfg, { cursor }) => {
      if (cursor === null) {
        return {
          events: [
            { type: "agent-inbox-event", id: "old-1", reason: "mention", documentId: DOC_1, threadId: "t1", resolved: false, authorName: "Ilie", authorRole: "owner", textPreview: "@agent one" },
            { type: "agent-inbox-event", id: "old-2", reason: "mention", documentId: DOC_1, threadId: "t2", resolved: false, authorName: "Ilie", authorRole: "owner", textPreview: "@agent two" },
          ],
          nextCursor: "c1",
        };
      }
      if (cursor === "c1") {
        return {
          events: [
            { type: "agent-inbox-event", id: "new-3", reason: "mention", documentId: DOC_1, threadId: "t3", resolved: false, authorName: "Ilie", authorRole: "owner", textPreview: "@agent three" },
          ],
          nextCursor: "c2",
        };
      }
      return { events: [], nextCursor: "c2" };
    };

    const manager = createPanelListenerManager({
      homeDir: home,
      agentApi: {
        async sendMessage(conversationId, message) {
          if (conversationId === "conv-a" && failOnNew && message.includes("new-3")) {
            return { error: "Command failed: agentapi ...", stderr: "Conversation not found" };
          }
          deliveredChatA.push({ conversationId, message });
          return { success: true };
        },
      },
      poll: pollFn,
      pollIntervalMs: 50,
      batchFlushDelayMs: 10,
      replyingHoldMs: 5000,
    });

    try {
      await manager.start(DOC_1, { conversationId: "conv-a" });
      assert.equal(
        await waitFor(async () => {
          const snap = await manager.getSnapshot();
          return snap.active.some((c) => c.documentId === DOC_1 && c.reason === "chat-unavailable");
        }),
        true
      );
      const statusAfterStop = JSON.parse(
        await readFile(join(home, STATUS_DIR_RELATIVE, `${DOC_1}.json`), "utf8")
      );
      assert.equal(statusAfterStop.reason, "chat-unavailable");
      assert.equal(statusAfterStop.cursor, "c1");
      assert.deepEqual(statusAfterStop.seen, ["old-1", "old-2"]);

      // Resuming in conv-b must NOT replay old-1/old-2 and MUST deliver new-3.
      failOnNew = false;
      await manager.start(DOC_1, { conversationId: "conv-b" });
      assert.equal(
        await waitFor(() => deliveredChatA.some((d) => d.conversationId === "conv-b" && d.message.includes("new-3"))),
        true,
        "expected conv-b to receive undelivered new-3"
      );
      const convBMessages = deliveredChatA.filter((d) => d.conversationId === "conv-b").map((d) => d.message).join("\n");
      assert.equal(convBMessages.includes("old-1"), false, "old-1 must not be replayed");
      assert.equal(convBMessages.includes("old-2"), false, "old-2 must not be replayed");
    } finally {
      await manager.stopAll();
    }

    // ownership-unavailable must NOT overwrite an existing owner's status file.
    const statusPath = join(home, STATUS_DIR_RELATIVE, `${DOC_1}.json`);
    const sentinel = { documentId: DOC_1, pid: 999999, state: "connected", cursor: "live-owner-cursor", seen: ["live-1"] };
    await writeFile(statusPath, JSON.stringify(sentinel), { mode: 0o600 });
    const managerNoOwner = createPanelListenerManager({
      homeDir: home,
      acquireOwnership: async () => null,
      agentApi: { async sendMessage() { return { success: true }; } },
      poll: async () => ({ events: [], nextCursor: null }),
    });
    try {
      await managerNoOwner.start(DOC_1, { conversationId: "conv-blocked" });
      assert.equal(
        await waitFor(async () => {
          const snap = await managerNoOwner.getSnapshot();
          return snap.active.some((c) => c.documentId === DOC_1 && c.reason === "ownership-unavailable");
        }),
        true
      );
      const preserved = JSON.parse(await readFile(statusPath, "utf8"));
      assert.equal(preserved.cursor, "live-owner-cursor");
      assert.deepEqual(preserved.seen, ["live-1"]);
    } finally {
      await managerNoOwner.stopAll();
    }
  });
});

test("listenArmPrompt and listenRevokePrompt never include collaborator-editable canvas titles", () => {
  const armPrompt = listenArmPrompt(DOC_1);
  const revokePrompt = listenRevokePrompt(DOC_1);
  assert.ok(armPrompt.includes(DOC_1));
  assert.ok(revokePrompt.includes(DOC_1));
  assert.equal(armPrompt.includes('"'), false);
  assert.equal(revokePrompt.includes('"'), false);
});

test("panel-listener preserves pre-event cursor when a slow send overlaps a poll and fails, and persists delivered cursor when a slow send succeeds during Stop", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    await seedStoredKey(home, DOC_1, { title: "Slow Send Plan" });

    // Case 1: send hangs past the next poll's reportStatus("connected") and fails all retries.
    // The saved cursor must stay at null so a second chat still receives e1.
    let pollCount = 0;
    const pollFn = async (_cfg, { cursor }) => {
      pollCount += 1;
      if (cursor === null) {
        return {
          events: [
            {
              type: "agent-inbox-event",
              id: "e-slow-1",
              reason: "mention",
              documentId: DOC_1,
              threadId: "t-slow-1",
              resolved: false,
              authorName: "Ilie",
              authorRole: "owner",
              textPreview: "@agent slow delivery test",
            },
          ],
          nextCursor: "c-slow-1",
        };
      }
      return { events: [], nextCursor: "c-slow-1" };
    };

    const delivered = [];
    let failMode = "hang-fail";
    let convBStarted = false;
    const manager = createPanelListenerManager({
      homeDir: home,
      agentApi: {
        async sendMessage(conversationId, message) {
          if (failMode === "hang-fail") {
            await new Promise((r) => setTimeout(r, 120));
            return { error: "Command failed: agentapi timeout", stderr: "" };
          }
          if (failMode === "hang-succeed") {
            if (conversationId === "conv-slow-b") convBStarted = true;
            await new Promise((r) => setTimeout(r, 120));
            delivered.push({ conversationId, message });
            return { success: true };
          }
          delivered.push({ conversationId, message });
          return { success: true };
        },
      },
      poll: pollFn,
      pollIntervalMs: 60,
      batchFlushDelayMs: 10,
      deliveryRetryBaseMs: 15,
      deliveryRetryMaxMs: 30,
      maxDeliveryFailures: 2,
    });

    try {
      await manager.start(DOC_1, { conversationId: "conv-slow-a" });
      assert.equal(
        await waitFor(async () => {
          const snap = await manager.getSnapshot();
          return snap.active.some((c) => c.documentId === DOC_1 && c.reason === "chat-unavailable");
        }),
        true,
        "expected listener to stop with chat-unavailable after repeated hanging failures"
      );
      assert.ok(pollCount >= 2, "expected at least one overlapping poll while send was hanging");
      const statusAfterFail = JSON.parse(
        await readFile(join(home, STATUS_DIR_RELATIVE, `${DOC_1}.json`), "utf8")
      );
      assert.equal(statusAfterFail.cursor, null);
      assert.deepEqual(statusAfterFail.seen, []);

      // Resuming in conv-slow-b with a slow send that SUCCEEDS while Stop is clicked:
      // e-slow-1 must be delivered once and persisted so a third chat never replays it.
      failMode = "hang-succeed";
      await manager.start(DOC_1, { conversationId: "conv-slow-b" });
      assert.equal(await waitFor(() => convBStarted), true, "expected conv-slow-b send to start");
      await manager.stop(DOC_1);

      assert.equal(
        delivered.filter((d) => d.conversationId === "conv-slow-b" && d.message.includes("e-slow-1")).length,
        1,
        "expected conv-slow-b to finish delivering e-slow-1"
      );
      const statusAfterStop = JSON.parse(
        await readFile(join(home, STATUS_DIR_RELATIVE, `${DOC_1}.json`), "utf8")
      );
      assert.equal(statusAfterStop.cursor, "c-slow-1");
      assert.deepEqual(statusAfterStop.seen, ["e-slow-1"]);

      // Third Listen must NOT deliver e-slow-1 a second time.
      failMode = "succeed";
      await manager.start(DOC_1, { conversationId: "conv-slow-c" });
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        delivered.filter((d) => d.conversationId === "conv-slow-c").length,
        0,
        "conv-slow-c must not receive already-delivered e-slow-1"
      );
    } finally {
      await manager.stopAll();
    }
  });
});

test("panel-listener delivers once across re-Listen exceeding stopTeardownTimeoutMs and across listen.mjs takeover during a slow send", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    await seedStoredKey(home, DOC_1, { title: "Handoff Plan" });

    // Case 1: Re-Listen for another chat while chat A's send exceeds stopTeardownTimeoutMs.
    const deliveredReListen = [];
    const pollForReListen = async (_cfg, { cursor }) => {
      if (cursor === null) {
        return {
          events: [
            {
              type: "agent-inbox-event",
              id: "e-handoff-1",
              reason: "mention",
              documentId: DOC_1,
              threadId: "t-h1",
              resolved: false,
              authorName: "Ilie",
              authorRole: "owner",
              textPreview: "@agent handoff one",
            },
          ],
          nextCursor: "c-h1",
        };
      }
      return { events: [], nextCursor: "c-h1" };
    };

    let chatASendStarted = false;
    const observedTimeouts = [];
    const manager1 = createPanelListenerManager({
      homeDir: home,
      acquireOwnership: (opts) => {
        observedTimeouts.push(opts.timeoutMs);
        return acquireMonitorOwnership(opts);
      },
      agentApi: {
        async sendMessage(conversationId, message) {
          if (conversationId === "conv-handoff-a") {
            chatASendStarted = true;
            await new Promise((r) => setTimeout(r, 200));
          }
          deliveredReListen.push({ conversationId, message });
          return { success: true };
        },
      },
      poll: pollForReListen,
      pollIntervalMs: 50,
      batchFlushDelayMs: 10,
      stopTeardownTimeoutMs: 50,
    });

    try {
      await manager1.start(DOC_1, { conversationId: "conv-handoff-a" });
      assert.equal(await waitFor(() => chatASendStarted), true, "expected chat A send to start");
      // Replace chat A with chat B while chat A's 200 ms send is still in flight (> 50 ms stopTeardownTimeoutMs).
      await manager1.start(DOC_1, { conversationId: "conv-handoff-b" });
      assert.equal(
        await waitFor(() =>
          deliveredReListen.some((d) => d.conversationId === "conv-handoff-a" && d.message.includes("e-handoff-1"))
        ),
        true
      );
      assert.equal(
        await waitFor(async () => {
          const snap = await manager1.getSnapshot();
          return snap.active.some(
            (c) => c.documentId === DOC_1 && c.conversationId === "conv-handoff-b" && c.state === "connected"
          );
        }),
        true,
        "expected chat B to acquire ownership and connect once chat A finishes draining"
      );
      assert.ok(
        observedTimeouts.length >= 2 && observedTimeouts.every((ms) => ms >= 20_000),
        "panel ownership acquire timeout must exceed AGENTAPI_TIMEOUT_MS (15 s)"
      );
      assert.equal(
        deliveredReListen.filter((d) => d.message.includes("e-handoff-1")).length,
        1,
        "e-handoff-1 must be delivered exactly once across slow re-Listen"
      );
    } finally {
      await manager1.stopAll();
    }

    // Case 2: listen.mjs runMonitor (once: true) takes over while panel has a slow successful send in flight.
    await seedStoredKey(home, DOC_2, { key: KEY_2, keyId: "key-2", title: "Takeover Plan" });
    const panelDelivered = [];
    const cliLines = [];
    const pollForTakeover = async (_cfg, { cursor }) => {
      if (cursor === null) {
        return {
          events: [
            {
              type: "agent-inbox-event",
              id: "e-takeover-1",
              reason: "mention",
              documentId: DOC_2,
              threadId: "t-tk1",
              resolved: false,
              authorName: "Ilie",
              authorRole: "owner",
              textPreview: "@agent takeover one",
            },
          ],
          nextCursor: "c-tk1",
        };
      }
      return { events: [], nextCursor: "c-tk1" };
    };

    let panelTakeoverSendStarted = false;
    const manager2 = createPanelListenerManager({
      homeDir: home,
      agentApi: {
        async sendMessage(conversationId, message) {
          panelTakeoverSendStarted = true;
          await new Promise((r) => setTimeout(r, 220));
          panelDelivered.push({ conversationId, message });
          return { success: true };
        },
      },
      poll: pollForTakeover,
      pollIntervalMs: 50,
      batchFlushDelayMs: 10,
    });

    const cliController = new AbortController();
    let cliPollCount = 0;
    let cliObservedTimeout = null;
    try {
      await manager2.start(DOC_2, { conversationId: "conv-tk-panel" });
      assert.equal(await waitFor(() => panelTakeoverSendStarted), true, "expected panel takeover send to start");

      const monitorPromise = runMonitor(DOC_2, {
        home,
        once: true,
        signal: cliController.signal,
        pollIntervalMs: 50,
        acquireOwnership: (opts) => {
          cliObservedTimeout = opts.timeoutMs;
          return acquireMonitorOwnership(opts);
        },
        poll: async (cfg, opts) => {
          cliPollCount += 1;
          const res = await pollForTakeover(cfg, opts);
          if (cliPollCount >= 2) {
            cliController.abort("done-checking");
          }
          return res;
        },
        say: async (line) => {
          cliLines.push(line);
        },
      });

      await monitorPromise;
      assert.ok(
        cliObservedTimeout >= 20_000,
        "listen.mjs ownership acquire timeout must exceed AGENTAPI_TIMEOUT_MS (15 s)"
      );
      assert.equal(
        panelDelivered.filter((d) => d.message.includes("e-takeover-1")).length,
        1,
        "panel should complete delivering e-takeover-1 once"
      );
      assert.equal(
        cliLines.some((line) => line.includes("e-takeover-1")),
        false,
        "listen.mjs takeover must not replay e-takeover-1 already delivered by panel"
      );
    } finally {
      cliController.abort("cleanup");
      await manager2.stopAll();
    }
  });
});

test("stop and stopAll({ includeExternal: true }) silently stop external listen.mjs monitors while default stopAll leaves them running", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    await mkdir(repo, { recursive: true });
    await seedStoredKey(home, DOC_1, { key: KEY_1, title: "Terminal Plan 1", cwd: repo });
    await seedStoredKey(home, DOC_2, { key: KEY_2, title: "Terminal Plan 2", cwd: repo });

    // Stale unowned poll-v1 status file (no ownership quorum) must NOT surface as live.
    const statusDir = join(home, STATUS_DIR_RELATIVE);
    await mkdir(statusDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(statusDir, `${DOC_1}.json`),
      JSON.stringify({
        documentId: DOC_1,
        transport: "poll-v1",
        pid: process.pid,
        ownerId: "deadbeef".repeat(8),
        state: "connected",
        lastSuccessfulPollAt: new Date().toISOString(),
      }),
      { mode: 0o600 }
    );

    const manager = createPanelListenerManager({
      homeDir: home,
      poll: async () => ({ events: [], nextCursor: "panel-c1" }),
      pollIntervalMs: 50,
    });

    const staleSnap = await manager.getSnapshot();
    assert.equal(staleSnap.active.length, 0, "unverified stale poll-v1 status file must not show as active");

    // Start two real external CLI monitors (listen.mjs runMonitor).
    const cli1Controller = new AbortController();
    const cli2Controller = new AbortController();
    const cli1Lines = [];
    const cli2Lines = [];
    let cli1Polled = false;
    let cli2Polled = false;

    const cli1Promise = runMonitor(DOC_1, {
      home,
      once: true,
      signal: cli1Controller.signal,
      pollIntervalMs: 50,
      poll: async () => {
        cli1Polled = true;
        return { events: [], nextCursor: "ext-cursor-1" };
      },
      say: async (line) => { cli1Lines.push(line); },
    });
    const cli2Promise = runMonitor(DOC_2, {
      home,
      once: true,
      signal: cli2Controller.signal,
      pollIntervalMs: 50,
      poll: async () => {
        cli2Polled = true;
        return { events: [], nextCursor: "ext-cursor-2" };
      },
      say: async (line) => { cli2Lines.push(line); },
    });

    try {
      assert.equal(await waitFor(() => cli1Polled && cli2Polled), true, "expected both external CLI monitors to poll");
      // Wait for status files to reflect connected state.
      assert.equal(
        await waitFor(async () => (await manager.getSnapshot()).active.length === 2),
        true,
        "expected both live external CLI monitors in snapshot"
      );

      const liveSnap = await manager.getSnapshot();
      assert.equal(liveSnap.active.length, 2);
      assert.ok(liveSnap.active.every((item) => item.externalCli === true));

      // Default stopAll() (used on sidecar close) must NOT kill external CLI listeners.
      await manager.stopAll();
      const afterDefaultStopAll = await manager.getSnapshot();
      assert.equal(
        afterDefaultStopAll.active.length,
        2,
        "default stopAll() for sidecar shutdown must leave external CLI listeners running"
      );

      // Stopping a single external CLI monitor shuts it down with a panel-stopped notice and preserves cursor.
      const stoppedOne = await manager.stop(DOC_1);
      assert.equal(stoppedOne, true);
      const cli1Result = await cli1Promise;
      assert.equal(cli1Result.reason, "panel-stopped");
      assert.equal(cli1Lines.length, 1, "panel stop must print one do-not-rearm notice for the waking session");
      assert.match(cli1Lines[0], /The Unpaged side panel stopped listening/);
      assert.match(cli1Lines[0], /do not re-arm/i);
      assert.equal(/Another local Monitor/.test(cli1Lines[0]), false);
      const status1 = JSON.parse(await readFile(join(statusDir, `${DOC_1}.json`), "utf8"));
      assert.equal(status1.state, "stopped");
      assert.equal(status1.reason, "panel-stopped");
      assert.equal(status1.cursor, "ext-cursor-1");

      const afterStopOne = await manager.getSnapshot();
      assert.equal(afterStopOne.active.length, 1);
      assert.equal(afterStopOne.active[0].documentId, DOC_2);

      // stopAll({ includeExternal: true }) (explicit Stop all) stops the remaining external listener cleanly.
      await manager.stopAll({ includeExternal: true });
      const cli2Result = await cli2Promise;
      assert.equal(cli2Result.reason, "panel-stopped");
      assert.equal(cli2Lines.length, 1);
      assert.match(cli2Lines[0], /The Unpaged side panel stopped listening/);
      const afterStopAllExternal = await manager.getSnapshot();
      assert.equal(afterStopAllExternal.active.length, 0);
    } finally {
      cli1Controller.abort();
      cli2Controller.abort();
      await Promise.allSettled([cli1Promise, cli2Promise]);
      await manager.stopAll({ includeExternal: true });
    }
  });
});

test("dismissing a recentStopped attention row leaves a live terminal listener hidden behind it running", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    await mkdir(repo, { recursive: true });
    await seedStoredKey(home, DOC_1, { key: KEY_1, title: "Shared Canvas", cwd: repo });

    const cliCtrl = new AbortController();
    let cliPolled = false;
    let cliExited = false;
    const cliLines = [];
    const cliPromise = runMonitor(DOC_1, {
      home,
      once: true,
      signal: cliCtrl.signal,
      pollIntervalMs: 50,
      poll: async () => {
        cliPolled = true;
        return { events: [], nextCursor: "ext-hidden-c1" };
      },
      say: async (line) => { cliLines.push(line); },
    }).finally(() => { cliExited = true; });

    // Force acquireOwnership to fail once so recentStopped records ownership-unavailable
    // while the live terminal listener keeps running for the same documentId.
    const manager = createPanelListenerManager({
      homeDir: home,
      acquireOwnership: async () => null,
      poll: async () => ({ events: [], nextCursor: "p1" }),
      pollIntervalMs: 50,
    });

    try {
      assert.equal(await waitFor(() => cliPolled), true, "expected terminal monitor to start polling");
      assert.equal(
        await waitFor(async () => (await manager.getSnapshot()).active.some((i) => i.externalCli)),
        true,
        "expected live terminal monitor before ownership-unavailable attempt"
      );

      await manager.start(DOC_1, { conversationId: "conv-dismiss-test", cwd: repo });
      assert.equal(
        await waitFor(async () => {
          const snap = await manager.getSnapshot();
          return snap.active.length === 1 && snap.active[0].state === "stopped" && snap.active[0].reason === "ownership-unavailable";
        }),
        true,
        "expected ownership-unavailable attention row to hide the live terminal row"
      );

      // Plain stop(DOC_1) when recentStopped is shown must only dismiss the attention row, NOT stop the terminal listener.
      await manager.stop(DOC_1);
      assert.equal(cliExited, false, "dismissing attention row must not stop the hidden terminal listener");
      const revealed = await manager.getSnapshot();
      assert.equal(revealed.active.length, 1);
      assert.equal(revealed.active[0].externalCli, true);
      assert.equal(revealed.active[0].state, "connected");

      // Explicit dismissOnly on a live external row must also leave it running.
      await manager.stop(DOC_1, { dismissOnly: true });
      assert.equal(cliExited, false);
      assert.equal((await manager.getSnapshot()).active.length, 1);

      // Now that the user actually sees the terminal row, Stop shuts it down cleanly.
      const stoppedNow = await manager.stop(DOC_1);
      assert.equal(stoppedNow, true);
      const res = await cliPromise;
      assert.equal(res.reason, "panel-stopped");
      assert.equal(cliLines.length, 1);
      assert.match(cliLines[0], /do not re-arm/i);
      assert.equal((await manager.getSnapshot()).active.length, 0);
    } finally {
      cliCtrl.abort();
      await Promise.allSettled([cliPromise]);
      await manager.stopAll({ includeExternal: true });
    }
  });
});
