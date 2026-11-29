import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
import { KEY_DIR_RELATIVE, PANEL_PROTOCOL_PREAMBLE } from "./listen-core.mjs";
import { acquireMonitorOwnership } from "./ownership.mjs";
import {
  createPanelListenerManager,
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

    await writeSidecarRuntime({ homeDir: home, pid: process.pid, port: 43210 });
    const runtime = await readSidecarRuntime({ homeDir: home });
    assert.equal(runtime?.pid, process.pid);
    assert.equal(runtime?.port, 43210);
    assert.equal(JSON.stringify(runtime).includes("token"), false);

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

      // Verify keys.mjs alive and desktop-host recognize live panel-v1 ownership.
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      const aliveRes = await execFileAsync(process.execPath, [KEYS_SCRIPT, "alive", DOC_1], { env, encoding: "utf8" });
      assert.equal(aliveRes.stdout.trim(), "monitor:connected");

      const hostRes = await execFileAsync(process.execPath, [KEYS_SCRIPT, "desktop-host", DOC_1], { env, encoding: "utf8" });
      assert.equal(hostRes.stdout.trim(), "desktop-host:connected");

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
