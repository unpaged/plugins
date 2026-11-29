// Panel-hosted continuous @agent comment listener manager for the Unpaged
// Antigravity desktop sidecar. Reuses monitors/listen-loop.mjs, poll.mjs, and
// ownership.mjs so polling cadence, dedupe, 3-of-5 loopback ownership handoff,
// HTTP 401 key retirement, and HTTP 409 supersession share one tested engine.
//
// Security boundaries:
// - Contacts ONLY https://*.unpaged.io/events/poll (validated via isUnpagedListenerUrl)
//   using per-canvas receive-only listener keys on disk.
// - Never exposes key material or poll URLs in snapshots, logs, or prompts.
// - Never auto-resumes canvases armed before this sidecar process started.
// - Never routes comments to an unrelated chat if the owning conversation is gone.

import { createHash, randomBytes } from "node:crypto";
import { link, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  KEY_DIR_RELATIVE,
  PANEL_PROTOCOL_PREAMBLE,
  PROTOCOL_PREAMBLE,
  SIDECAR_RUNTIME_FILE_RELATIVE,
  STATUS_DIR_RELATIVE,
  isDocumentId,
  isUnpagedListenerUrl,
  keyFileFor,
  monitorStatus,
  parseListenerConfig,
  retireKeyFile,
} from "./listen-core.mjs";
import { LOCAL_SUPERSEDED, runListener } from "./listen-loop.mjs";
import {
  acquireMonitorOwnership,
  probeMonitorOwnership,
  stopMonitorOwnership,
} from "./ownership.mjs";
import {
  isConversationId,
  planBoardUrl,
  sanitizeText,
} from "./plan-state-core.mjs";
import {
  clearListenerBindingRequest,
  listListenerBindings,
  readListenerBinding,
  resolveGitRepoContext,
  writeListenerBinding,
} from "./plan-state.mjs";
import { validCursor } from "./poll-core.mjs";
import { pollInbox } from "./poll.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const STARTUP_JITTER_MS = 5_000;
const BATCH_FLUSH_DELAY_MS = 50;
const DEFAULT_REPLYING_HOLD_MS = 20_000;
const STOP_TEARDOWN_TIMEOUT_MS = 3_000;
// Must exceed app.mjs AGENTAPI_TIMEOUT_MS (15 s) so a replacement listener waits out a hung send drain.
export const OWNERSHIP_ACQUIRE_TIMEOUT_MS = 20_000;
export const MAX_BATCH_MESSAGE_CHARS = 16_000;
const DEFAULT_DELIVERY_RETRY_BASE_MS = 1_000;
const DEFAULT_DELIVERY_RETRY_MAX_MS = 15_000;
const DEFAULT_MAX_DELIVERY_FAILURES = 4;
const CHAT_UNAVAILABLE_PATTERN =
  /\b(not found|unknown conversation|invalid conversation|deleted|archived|does not exist|unavailable|enoent)\b/i;
const SPAWN_ENOENT_PATTERN = /^spawn\b[^\n]*\bENOENT\b/i;

export function configHashFor(config) {
  return createHash("sha256").update(`${config.pollUrl}\n${config.key}`).digest("hex");
}

export function hashLsAddress(address) {
  if (typeof address !== "string" || !address.trim()) return null;
  return createHash("sha256").update(address.trim()).digest("hex");
}

export function isCliAppDataDir(appDataDir) {
  if (typeof appDataDir !== "string" || !appDataDir.trim()) return false;
  return /(?:^|[\\/])antigravity-cli[\\/]?$/i.test(appDataDir.trim());
}

/**
 * Classifies a failed `agentApi.sendMessage` call as permanent `chat-unavailable`.
 * Crucially NEVER scans Node `execFile`'s `"Command failed: <cmd> <argv>"` error
 * message, because that echoes collaborator-written comment text passed as an argv.
 */
export function isChatUnavailableFailure(res, err = null) {
  const code = res?.code ?? err?.code;
  if (code === "ENOENT") return true;
  const errText =
    typeof res?.error === "string"
      ? res.error
      : err?.message
        ? String(err.message)
        : "";
  if (SPAWN_ENOENT_PATTERN.test(errText)) return true;

  const stderrText =
    typeof res?.stderr === "string"
      ? res.stderr.trim()
      : typeof err?.stderr === "string"
        ? err.stderr.trim()
        : "";
  if (stderrText) {
    return CHAT_UNAVAILABLE_PATTERN.test(stderrText);
  }
  if (!errText) return false;
  if (errText.startsWith("Command failed:") || errText.includes(PANEL_PROTOCOL_PREAMBLE)) {
    return false;
  }
  return CHAT_UNAVAILABLE_PATTERN.test(errText);
}

function wait(ms, signal) {
  return new Promise((resolveWait) => {
    if (signal?.aborted) {
      resolveWait();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolveWait();
    };
    const timer = setTimeout(done, ms);
    if (typeof timer.unref === "function") timer.unref();
    signal?.addEventListener("abort", done, { once: true });
  });
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function writeAtomicJson(filePath, value) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, filePath);
}

export async function writeSidecarRuntime({
  homeDir = homedir(),
  pid = process.pid,
  port = 0,
  startedAtMs = Date.now(),
  appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR || "",
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || "",
} = {}) {
  const filePath = join(homeDir, SIDECAR_RUNTIME_FILE_RELATIVE);
  const cleanAppDataDir = typeof appDataDir === "string" && appDataDir.trim() ? appDataDir.trim() : null;
  const payload = {
    pid,
    port,
    transport: "panel-v1",
    startedAt: new Date(startedAtMs).toISOString(),
    appDataDir: cleanAppDataDir,
    lsAddressHash: hashLsAddress(lsAddress),
  };
  await writeAtomicJson(filePath, payload);
  return payload;
}

export async function readSidecarRuntime({ homeDir = homedir() } = {}) {
  const filePath = join(homeDir, SIDECAR_RUNTIME_FILE_RELATIVE);
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid <= 0
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      port: Number.isSafeInteger(parsed.port) ? parsed.port : 0,
      transport: parsed.transport === "panel-v1" ? "panel-v1" : "unknown",
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : null,
      appDataDir: typeof parsed.appDataDir === "string" && parsed.appDataDir.trim() ? parsed.appDataDir.trim() : null,
      lsAddressHash:
        typeof parsed.lsAddressHash === "string" && /^[0-9a-f]{64}$/i.test(parsed.lsAddressHash)
          ? parsed.lsAddressHash.toLowerCase()
          : null,
    };
  } catch {
    return null;
  }
}

export async function removeSidecarRuntime({ homeDir = homedir(), pid = process.pid } = {}) {
  const filePath = join(homeDir, SIDECAR_RUNTIME_FILE_RELATIVE);
  try {
    const current = await readSidecarRuntime({ homeDir });
    if (current && current.pid !== pid) return false;
    await rm(filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function listenArmPrompt(documentId) {
  if (!isDocumentId(documentId)) {
    throw new Error("listenArmPrompt requires a valid documentId");
  }
  return `The user clicked Listen in the Unpaged side panel for canvas ${documentId}. Run the \`listen\` skill's \`arm ${documentId}\` workflow now so a receive-only listener key is minted and stored, letting the Unpaged side panel take over listening automatically.`;
}

export function listenRevokePrompt(documentId) {
  if (!isDocumentId(documentId)) {
    throw new Error("listenRevokePrompt requires a valid documentId");
  }
  return `The user clicked Revoke key in the Unpaged side panel for canvas ${documentId}. Run the \`listen\` skill's \`revoke ${documentId}\` workflow now to revoke this machine's listener key on Unpaged and remove the retired local key file.`;
}

function isAttentionStopReason(reason) {
  return (
    reason === "http-401" ||
    reason === "http-409" ||
    reason === "chat-unavailable" ||
    reason === "ownership-unavailable"
  );
}

export function createPanelListenerManager({
  homeDir = homedir(),
  agentApi = null,
  poll = null,
  fetchFn = undefined,
  acquireOwnership = acquireMonitorOwnership,
  probeOwnership = probeMonitorOwnership,
  stopOwnership = stopMonitorOwnership,
  now = () => Date.now(),
  startedAtMs = null,
  pollIntervalMs = undefined,
  idlePollIntervalMs = undefined,
  idleAfterMs = undefined,
  retryBaseMs = undefined,
  maxRetryMs = undefined,
  replyingHoldMs = DEFAULT_REPLYING_HOLD_MS,
  batchFlushDelayMs = BATCH_FLUSH_DELAY_MS,
  maxBatchMessageChars = MAX_BATCH_MESSAGE_CHARS,
  deliveryRetryBaseMs = DEFAULT_DELIVERY_RETRY_BASE_MS,
  deliveryRetryMaxMs = DEFAULT_DELIVERY_RETRY_MAX_MS,
  maxDeliveryFailures = DEFAULT_MAX_DELIVERY_FAILURES,
  stopTeardownTimeoutMs = STOP_TEARDOWN_TIMEOUT_MS,
  ownershipTimeoutMs = OWNERSHIP_ACQUIRE_TIMEOUT_MS,
  onStateChange = null,
} = {}) {
  const bootMs = Number.isFinite(startedAtMs) ? startedAtMs : now();
  const active = new Map();
  const recentStopped = new Map();
  const starting = new Map();
  const cwdRepoCache = new Map();
  let syncInFlight = null;

  const keyDir = join(homeDir, KEY_DIR_RELATIVE);
  const statusDir = join(homeDir, STATUS_DIR_RELATIVE);

  const pollFn =
    typeof poll === "function"
      ? poll
      : (binding, settings) =>
          pollInbox(binding, {
            ...settings,
            ...(typeof fetchFn === "function" ? { fetch: fetchFn } : {}),
          });

  function notifyChange() {
    if (typeof onStateChange === "function") {
      try {
        onStateChange();
      } catch {
        // Best-effort listener notification.
      }
    }
  }

  async function resolveRepoIdForCwd(cwd) {
    if (typeof cwd !== "string" || !cwd.trim()) return null;
    if (cwdRepoCache.has(cwd)) return cwdRepoCache.get(cwd);
    const ctx = await resolveGitRepoContext(cwd).catch(() => null);
    const repoId = ctx?.commonRepoId ?? null;
    if (cwdRepoCache.size > 200) cwdRepoCache.clear();
    cwdRepoCache.set(cwd, repoId);
    return repoId;
  }

  async function loadStoredConfig(documentId) {
    const keyFile = keyFileFor(keyDir, documentId);
    if (!keyFile) return null;
    try {
      const config = parseListenerConfig(await readFile(keyFile, "utf8"));
      if (!config || config.documentId !== documentId || !isUnpagedListenerUrl(config.pollUrl)) {
        return null;
      }
      return { config, keyFile };
    } catch {
      return null;
    }
  }

  function publicSummary(entry, { commonRepoId = null, currentConversationId = null } = {}) {
    return {
      documentId: entry.documentId,
      title: entry.title || entry.documentId,
      boardUrl: planBoardUrl(entry.documentId),
      state: entry.state,
      reason: entry.reason ?? null,
      unread: entry.unread ?? 0,
      replying: Boolean(entry.replying),
      armedAt: entry.armedAt ?? null,
      lastSuccessfulPollAt: entry.lastSuccessfulPollAt ?? null,
      lastEventAt: entry.lastEventAt ?? null,
      conversationId: entry.conversationId ?? null,
      matchesCurrentChat: Boolean(
        currentConversationId &&
          entry.conversationId &&
          entry.conversationId === currentConversationId
      ),
      inCurrentRepo: Boolean(
        commonRepoId && entry.commonRepoId && entry.commonRepoId === commonRepoId
      ),
      externalCli: Boolean(entry.externalCli),
    };
  }

  async function stopEntry(documentId, { keepAttention = false, includeExternal = true } = {}) {
    const entry = active.get(documentId);
    if (!entry) {
      const hadAttention = recentStopped.has(documentId);
      if (!keepAttention) recentStopped.delete(documentId);
      let stoppedExternal = false;
      if (includeExternal) {
        const ext = await readExternalCliMonitor(documentId);
        if (ext) {
          stoppedExternal = await stopOwnership({
            home: homeDir,
            documentId,
            expectedOwnerId: ext.ownerId,
            timeoutMs: stopTeardownTimeoutMs,
          }).catch(() => false);
        }
      }
      await clearListenerBindingRequest(documentId, { homeDir, now }).catch(() => {});
      if (hadAttention || stoppedExternal) {
        notifyChange();
      }
      return stoppedExternal;
    }
    entry.manualStop = !keepAttention;
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = null;
    }
    if (entry.replyingTimer) {
      clearTimeout(entry.replyingTimer);
      entry.replyingTimer = null;
    }
    if (!entry.controller.signal.aborted) {
      entry.controller.abort("manual-stop");
    }
    await Promise.race([
      entry.done.catch(() => {}),
      wait(stopTeardownTimeoutMs),
    ]);
    if (active.get(documentId) === entry) {
      active.delete(documentId);
    }
    if (!keepAttention) {
      recentStopped.delete(documentId);
    }
    await clearListenerBindingRequest(documentId, { homeDir, now }).catch(() => {});
    notifyChange();
    return true;
  }

  async function startInternal(
    documentId,
    { conversationId = null, title = "", cwd = null, commonRepoId = null } = {}
  ) {
    if (!isDocumentId(documentId)) {
      return { ok: false, error: "Invalid documentId" };
    }
    const cleanConv = isConversationId(conversationId) ? conversationId.trim() : null;
    if (!cleanConv) {
      return { ok: false, error: "Open a chat in Antigravity before starting listening." };
    }

    const loaded = await loadStoredConfig(documentId);
    if (!loaded) {
      return {
        ok: false,
        needsMint: true,
        prompt: listenArmPrompt(documentId),
      };
    }
    const { config, keyFile } = loaded;
    const configHash = configHashFor(config);
    const existing = active.get(documentId);
    if (
      existing &&
      existing.configHash === configHash &&
      existing.conversationId === cleanConv &&
      !existing.controller.signal.aborted
    ) {
      await clearListenerBindingRequest(documentId, { homeDir, now }).catch(() => {});
      return { ok: true, already: true, canvas: publicSummary(existing) };
    }
    if (existing) {
      await stopEntry(documentId);
    }

    recentStopped.delete(documentId);
    const existingBinding = await readListenerBinding(documentId, { homeDir }).catch(() => null);
    const resolvedCwd = cwd || config.cwd || existingBinding?.cwd || null;
    const resolvedRepoId =
      commonRepoId || existingBinding?.commonRepoId || (await resolveRepoIdForCwd(resolvedCwd));
    const resolvedTitle = sanitizeText(title || config.title || existingBinding?.title || "", 180);
    const armedAtIso = new Date(now()).toISOString();

    await writeListenerBinding(
      {
        documentId,
        conversationId: cleanConv,
        cwd: resolvedCwd,
        commonRepoId: resolvedRepoId,
        title: resolvedTitle,
        armedAt: armedAtIso,
        requested: false,
        sidecarPid: process.pid,
      },
      { homeDir, now }
    ).catch(() => {});

    const statusFile = join(statusDir, `${documentId}.json`);
    const controller = new AbortController();
    const entry = {
      documentId,
      title: resolvedTitle || documentId,
      conversationId: cleanConv,
      cwd: resolvedCwd,
      commonRepoId: resolvedRepoId,
      configHash,
      controller,
      state: "connecting",
      reason: null,
      unread: 0,
      replying: false,
      armedAt: armedAtIso,
      lastSuccessfulPollAt: null,
      lastEventAt: null,
      pendingEvents: [],
      inFlightEvents: [],
      flushTimer: null,
      flushChain: Promise.resolve(),
      replyingTimer: null,
      consecutiveDeliveryFailures: 0,
      manualStop: false,
      supersededByServer: false,
      ownership: null,
      done: null,
    };

    let lastStatusMetadata = {
      lastSuccessfulPollAt: null,
      cursor: null,
      seen: [],
      lastEventAt: null,
    };
    let lastCleanCursor = null;

    const persistedStatusMetadata = (incoming = null) => {
      if (incoming && typeof incoming === "object") {
        lastStatusMetadata = {
          lastSuccessfulPollAt:
            incoming.lastSuccessfulPollAt ?? lastStatusMetadata.lastSuccessfulPollAt,
          cursor:
            incoming.cursor !== undefined ? incoming.cursor : lastStatusMetadata.cursor,
          seen: Array.isArray(incoming.seen) ? [...incoming.seen] : lastStatusMetadata.seen,
          lastEventAt: incoming.lastEventAt ?? lastStatusMetadata.lastEventAt,
        };
      }
      const undelivered = [...entry.inFlightEvents, ...entry.pendingEvents];
      if (undelivered.length === 0) {
        lastCleanCursor = lastStatusMetadata.cursor;
        return { ...lastStatusMetadata };
      }
      const pendingIds = new Set(undelivered.map((ev) => ev.id).filter(Boolean));
      return {
        ...lastStatusMetadata,
        cursor: lastCleanCursor,
        seen: lastStatusMetadata.seen.filter((id) => !pendingIds.has(id)),
      };
    };

    const writeStatusFile = async (state, reason, metadata = null) => {
      if (!entry.ownership || entry.supersededByServer) return;
      try {
        const persisted = persistedStatusMetadata(metadata);
        await writeAtomicJson(statusFile, {
          ...monitorStatus(state, reason, scriptPath, documentId, process.pid),
          transport: "panel-v1",
          ownerId: entry.ownership.ownerId ?? null,
          configHash: entry.configHash,
          conversationId: entry.conversationId,
          unread: entry.unread,
          replying: entry.replying,
          ...persisted,
        });
      } catch {
        // Advisory status file never interrupts polling.
      }
    };

    const scheduleReplyingClear = () => {
      if (entry.replyingTimer) clearTimeout(entry.replyingTimer);
      if (replyingHoldMs <= 0) {
        entry.replying = false;
        entry.unread = 0;
        notifyChange();
        return;
      }
      entry.replyingTimer = setTimeout(() => {
        entry.replyingTimer = null;
        if (entry.inFlightEvents.length > 0 || entry.pendingEvents.length > 0) return;
        if (entry.replying || entry.unread > 0) {
          entry.replying = false;
          entry.unread = 0;
          notifyChange();
        }
      }, replyingHoldMs);
      if (typeof entry.replyingTimer.unref === "function") entry.replyingTimer.unref();
    };

    const nextChunkFromPending = () => {
      if (entry.pendingEvents.length === 0) return [];
      const limit = Math.max(PANEL_PROTOCOL_PREAMBLE.length + 512, maxBatchMessageChars);
      let count = 0;
      let used = PANEL_PROTOCOL_PREAMBLE.length;
      while (count < entry.pendingEvents.length) {
        const nextLen = entry.pendingEvents[count].line.length + 1;
        if (count > 0 && used + nextLen > limit) break;
        used += nextLen;
        count += 1;
      }
      return entry.pendingEvents.splice(0, count);
    };

    const scheduleRetryFlush = () => {
      if (entry.flushTimer || controller.signal.aborted) return;
      const delay = Math.min(
        deliveryRetryMaxMs,
        Math.max(1, deliveryRetryBaseMs * 2 ** Math.max(0, entry.consecutiveDeliveryFailures - 1))
      );
      entry.flushTimer = setTimeout(() => {
        entry.flushTimer = null;
        void flushBatch();
      }, delay);
      if (typeof entry.flushTimer.unref === "function") entry.flushTimer.unref();
    };

    const runFlushStep = async () => {
      if (entry.flushTimer) {
        clearTimeout(entry.flushTimer);
        entry.flushTimer = null;
      }
      while (entry.pendingEvents.length > 0 && !controller.signal.aborted) {
        const chunk = nextChunkFromPending();
        const message = [PANEL_PROTOCOL_PREAMBLE, ...chunk.map((ev) => ev.line)].join("\n");
        if (!agentApi || typeof agentApi.sendMessage !== "function") {
          entry.pendingEvents.unshift(...chunk);
          entry.consecutiveDeliveryFailures += 1;
          entry.reason = "chat-unavailable";
          controller.abort("chat-unavailable");
          return;
        }
        entry.inFlightEvents = chunk;
        let res = null;
        let caughtErr = null;
        try {
          res = await agentApi.sendMessage(entry.conversationId, message);
        } catch (err) {
          caughtErr = err;
        }
        const failed = Boolean(caughtErr || (res && typeof res === "object" && res.error));
        if (!failed) {
          entry.inFlightEvents = [];
          entry.consecutiveDeliveryFailures = 0;
          if (entry.pendingEvents.length === 0) {
            lastCleanCursor = lastStatusMetadata.cursor;
            if (!controller.signal.aborted) {
              scheduleReplyingClear();
            }
          }
          // Safe while entry.ownership holds the 3-of-5 quorum (including during LOCAL_SUPERSEDED
          // drain before ownership is released in finally), so the replacement reads our delivered state.
          const safeToPersist =
            !entry.supersededByServer &&
            (entry.state === "connected" ||
              (entry.state === "stopped" && entry.reason !== "http-409"));
          if (safeToPersist && (entry.pendingEvents.length === 0 || controller.signal.aborted)) {
            await writeStatusFile(entry.state, entry.reason);
          }
          continue;
        }
        // Re-queue undelivered events BEFORE clearing inFlightEvents so there is never an unprotected gap.
        entry.pendingEvents.unshift(...chunk);
        entry.inFlightEvents = [];
        entry.consecutiveDeliveryFailures += 1;
        if (
          isChatUnavailableFailure(res, caughtErr) ||
          entry.consecutiveDeliveryFailures >= maxDeliveryFailures
        ) {
          entry.reason = "chat-unavailable";
          controller.abort("chat-unavailable");
          return;
        }
        scheduleRetryFlush();
        return;
      }
    };

    const flushBatch = () => {
      entry.flushChain = entry.flushChain.then(runFlushStep, runFlushStep);
      return entry.flushChain;
    };

    const say = async (line) => {
      if (controller.signal.aborted) return;
      if (line === PROTOCOL_PREAMBLE || line === PANEL_PROTOCOL_PREAMBLE) return;
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch {
        parsed = null;
      }
      if (!parsed || parsed.type !== "agent-inbox-event") {
        return;
      }
      entry.unread += 1;
      entry.replying = true;
      entry.lastEventAt = new Date(now()).toISOString();
      entry.pendingEvents.push({
        id: typeof parsed.id === "string" ? parsed.id : "",
        line,
      });
      notifyChange();
      if (!entry.flushTimer) {
        entry.flushTimer = setTimeout(() => {
          entry.flushTimer = null;
          void flushBatch();
        }, batchFlushDelayMs);
        if (typeof entry.flushTimer.unref === "function") entry.flushTimer.unref();
      }
    };

    const onTakeover = () => {
      controller.abort(LOCAL_SUPERSEDED);
    };
    const onShutdown = () => {
      entry.manualStop = true;
      controller.abort();
    };

    active.set(documentId, entry);
    notifyChange();

    entry.done = (async () => {
      let ownership = null;
      let finalReason = "shutdown";
      try {
        ownership = await acquireOwnership({
          home: homeDir,
          documentId,
          signal: controller.signal,
          onTakeover,
          onShutdown,
          timeoutMs: ownershipTimeoutMs,
        });
        if (!ownership) {
          // Never write over the live owner's status file when ownership was not acquired.
          finalReason = "ownership-unavailable";
          entry.state = "stopped";
          entry.reason = finalReason;
          return { reason: finalReason };
        }
        entry.ownership = ownership;

        const latest = await loadStoredConfig(documentId);
        if (!latest) {
          finalReason = "not-armed";
          entry.state = "stopped";
          entry.reason = finalReason;
          await writeStatusFile("stopped", finalReason);
          return { reason: finalReason };
        }
        entry.configHash = configHashFor(latest.config);

        // Read prior cursor/seen AFTER acquiring ownership so any previous owner has finished
        // draining in-flight deliveries and writing its final status file.
        let initialCursor = undefined;
        let initialSeen = undefined;
        let initialLastEventAt = undefined;
        try {
          const prev = JSON.parse(await readFile(statusFile, "utf8"));
          if (prev && prev.documentId === documentId && prev.configHash === entry.configHash) {
            if (validCursor(prev.cursor ?? null)) initialCursor = prev.cursor ?? null;
            if (Array.isArray(prev.seen)) initialSeen = prev.seen;
            if (typeof prev.lastEventAt === "string" && Number.isFinite(Date.parse(prev.lastEventAt))) {
              initialLastEventAt = Date.parse(prev.lastEventAt);
              entry.lastEventAt = new Date(initialLastEventAt).toISOString();
            }
          }
        } catch {
          // Fresh monitor state.
        }
        lastStatusMetadata = {
          lastSuccessfulPollAt: null,
          cursor: initialCursor ?? null,
          seen: Array.isArray(initialSeen) ? [...initialSeen] : [],
          lastEventAt: entry.lastEventAt,
        };
        lastCleanCursor = initialCursor ?? null;

        const result = await runListener(latest.config, {
          poll: pollFn,
          sleep: wait,
          say,
          now,
          once: false,
          signal: controller.signal,
          initialCursor,
          initialSeen,
          initialLastEventAt,
          ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
          ...(idlePollIntervalMs !== undefined ? { idlePollIntervalMs } : {}),
          ...(idleAfterMs !== undefined ? { idleAfterMs } : {}),
          ...(retryBaseMs !== undefined ? { retryBaseMs } : {}),
          ...(maxRetryMs !== undefined ? { maxRetryMs } : {}),
          reportStatus: async (state, reason, metadata) => {
            entry.state = state;
            entry.reason = reason ?? null;
            if (metadata?.lastSuccessfulPollAt) {
              entry.lastSuccessfulPollAt = metadata.lastSuccessfulPollAt;
            }
            if (metadata?.lastEventAt) {
              entry.lastEventAt = metadata.lastEventAt;
            }
            await writeStatusFile(state, reason, metadata);
            notifyChange();
          },
          retireKey: () =>
            retireKeyFile({ rename, readFile, rm, link }, latest.keyFile, latest.config, process.pid),
        });
        if (result?.reason === "http-409") {
          entry.supersededByServer = true;
        }
        await flushBatch();
        finalReason =
          controller.signal.aborted && controller.signal.reason === "chat-unavailable"
            ? "chat-unavailable"
            : result?.reason || "shutdown";
        if (finalReason === "chat-unavailable") {
          entry.state = "stopped";
          entry.reason = "chat-unavailable";
          await writeStatusFile("stopped", "chat-unavailable");
        }
        return { reason: finalReason };
      } catch {
        finalReason =
          controller.signal.aborted && controller.signal.reason === "chat-unavailable"
            ? "chat-unavailable"
            : "poll-failed";
        entry.state = "stopped";
        entry.reason = finalReason;
        if (ownership) {
          await writeStatusFile("stopped", finalReason);
        }
        return { reason: finalReason };
      } finally {
        if (entry.flushTimer) {
          clearTimeout(entry.flushTimer);
          entry.flushTimer = null;
        }
        if (entry.replyingTimer) {
          clearTimeout(entry.replyingTimer);
          entry.replyingTimer = null;
        }
        entry.replying = false;
        entry.ownership = null;
        if (ownership) {
          await ownership.release().catch(() => {});
        }
        if (active.get(documentId) === entry) {
          active.delete(documentId);
        }
        if (!entry.manualStop && isAttentionStopReason(finalReason)) {
          recentStopped.set(documentId, {
            ...entry,
            state: "stopped",
            reason: finalReason,
            replying: false,
          });
        }
        notifyChange();
      }
    })();

    return { ok: true, already: false, canvas: publicSummary(entry) };
  }

  async function start(documentId, opts = {}) {
    if (!isDocumentId(documentId)) {
      return { ok: false, error: "Invalid documentId" };
    }
    const pending = starting.get(documentId);
    if (pending) {
      await pending.catch(() => {});
    }
    const run = startInternal(documentId, opts);
    starting.set(documentId, run);
    try {
      return await run;
    } finally {
      if (starting.get(documentId) === run) {
        starting.delete(documentId);
      }
    }
  }

  async function stop(documentId, { includeExternal, dismissOnly = false } = {}) {
    if (!isDocumentId(documentId)) return false;
    if (dismissOnly) {
      const hadAttention = recentStopped.delete(documentId);
      if (hadAttention) {
        await clearListenerBindingRequest(documentId, { homeDir, now }).catch(() => {});
        notifyChange();
      }
      return hadAttention;
    }
    const pending = starting.get(documentId);
    if (pending) {
      await pending.catch(() => {});
    }
    // Dismissing a stopped attention row must not stop a live terminal listener hidden behind it.
    const stopExternal =
      typeof includeExternal === "boolean" ? includeExternal : !recentStopped.has(documentId);
    return stopEntry(documentId, { includeExternal: stopExternal });
  }

  async function listExternalDocumentIds() {
    const ids = new Set();
    for (const dir of [keyDir, statusDir]) {
      let names = [];
      try {
        names = await readdir(dir);
      } catch {
        names = [];
      }
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const docId = name.slice(0, -".json".length);
        if (isDocumentId(docId) && !active.has(docId)) {
          ids.add(docId);
        }
      }
    }
    const live = [];
    for (const docId of ids) {
      if (await readExternalCliMonitor(docId)) {
        live.push(docId);
      }
    }
    return live;
  }

  async function stopAll({ includeExternal = false } = {}) {
    if (starting.size > 0) {
      await Promise.all([...starting.values()].map((p) => p.catch(() => {})));
    }
    const externalIds = includeExternal ? await listExternalDocumentIds() : [];
    const ids = [...new Set([...active.keys(), ...recentStopped.keys(), ...externalIds])];
    await Promise.all(ids.map((id) => stopEntry(id, { includeExternal })));
    return ids.length;
  }

  /**
   * Claims newly requested desktop listener bindings written AFTER this
   * sidecar booted. Ignores bindings from earlier Antigravity launches so
   * closing and reopening Antigravity never resumes old listeners unasked.
   */
  async function syncRequestedBindings() {
    if (syncInFlight) return syncInFlight;
    syncInFlight = (async () => {
      const bindings = await listListenerBindings({ homeDir });
      const started = [];
      for (const binding of bindings) {
        if (!binding.requested || !binding.conversationId) continue;
        const reqMs = Date.parse(binding.requestedAt || binding.armedAt);
        if (!Number.isFinite(reqMs) || reqMs < bootMs - STARTUP_JITTER_MS) {
          // Stale request from an earlier Antigravity launch — leave idle and clear request flag.
          await clearListenerBindingRequest(binding.documentId, { homeDir, now }).catch(() => {});
          continue;
        }
        const loaded = await loadStoredConfig(binding.documentId);
        if (!loaded) continue;
        await clearListenerBindingRequest(binding.documentId, { homeDir, now }).catch(() => {});
        const res = await start(binding.documentId, {
          conversationId: binding.conversationId,
          title: binding.title || loaded.config.title,
          cwd: binding.cwd || loaded.config.cwd,
          commonRepoId: binding.commonRepoId,
        });
        if (res.ok) started.push(binding.documentId);
      }
      return started;
    })();
    try {
      return await syncInFlight;
    } finally {
      syncInFlight = null;
    }
  }

  async function readExternalCliMonitor(documentId) {
    try {
      const parsed = JSON.parse(await readFile(join(statusDir, `${documentId}.json`), "utf8"));
      if (
        !parsed ||
        parsed.documentId !== documentId ||
        parsed.transport !== "poll-v1" ||
        parsed.state === "stopped" ||
        !isProcessAlive(parsed.pid)
      ) {
        return null;
      }
      const owner = await probeOwnership({ home: homeDir, documentId }).catch(() => null);
      if (!owner || owner.pid !== parsed.pid || owner.ownerId !== parsed.ownerId) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async function getSnapshot({ commonRepoId = null, currentConversationId = null } = {}) {
    const activeList = [];
    const shownIds = new Set();

    for (const entry of active.values()) {
      shownIds.add(entry.documentId);
      activeList.push(publicSummary(entry, { commonRepoId, currentConversationId }));
    }
    for (const entry of recentStopped.values()) {
      if (shownIds.has(entry.documentId)) continue;
      shownIds.add(entry.documentId);
      activeList.push(publicSummary(entry, { commonRepoId, currentConversationId }));
    }

    const inactiveForRepo = [];
    let keyFiles = [];
    try {
      keyFiles = await readdir(keyDir);
    } catch {
      keyFiles = [];
    }

    for (const name of keyFiles.sort()) {
      if (!name.endsWith(".json")) continue;
      const docId = name.slice(0, -".json".length);
      if (!isDocumentId(docId) || shownIds.has(docId)) continue;
      const loaded = await loadStoredConfig(docId);
      if (!loaded) continue;
      const { config } = loaded;
      const binding = await readListenerBinding(docId, { homeDir }).catch(() => null);
      const repoId = binding?.commonRepoId || (await resolveRepoIdForCwd(binding?.cwd || config.cwd));
      const inCurrentRepo = Boolean(commonRepoId && repoId && repoId === commonRepoId);

      // Surface any live external CLI monitor (`listen.mjs --once`) too.
      const ext = await readExternalCliMonitor(docId);
      if (ext) {
        shownIds.add(docId);
        activeList.push({
          documentId: docId,
          title: sanitizeText(config.title || binding?.title || "", 180) || docId,
          boardUrl: planBoardUrl(docId),
          state: ext.state || "connected",
          reason: ext.reason ?? null,
          unread: 0,
          replying: false,
          armedAt: config.createdAt || binding?.armedAt || null,
          lastSuccessfulPollAt: ext.lastSuccessfulPollAt ?? null,
          lastEventAt: ext.lastEventAt ?? null,
          conversationId: null,
          matchesCurrentChat: false,
          inCurrentRepo,
          externalCli: true,
        });
        continue;
      }

      if (inCurrentRepo) {
        inactiveForRepo.push({
          documentId: docId,
          title: sanitizeText(config.title || binding?.title || "", 180) || docId,
          boardUrl: planBoardUrl(docId),
          armedAt: binding?.armedAt || config.createdAt || null,
          keyId: config.keyId || null,
          hasStoredKey: true,
        });
      }
    }

    activeList.sort((a, b) => {
      if (a.inCurrentRepo !== b.inCurrentRepo) return a.inCurrentRepo ? -1 : 1;
      return Date.parse(b.armedAt || 0) - Date.parse(a.armedAt || 0);
    });
    inactiveForRepo.sort(
      (a, b) => Date.parse(b.armedAt || 0) - Date.parse(a.armedAt || 0)
    );

    const otherActiveCount = activeList.filter(
      (item) => item.state !== "stopped" && !item.inCurrentRepo
    ).length;

    return {
      active: activeList,
      inactiveForRepo,
      otherActiveCount,
    };
  }

  return {
    start,
    stop,
    stopAll,
    syncRequestedBindings,
    getSnapshot,
    activeCount: () => active.size,
  };
}
