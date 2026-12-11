// Pure session controller for the GitHub Copilot extension. Keeps all state,
// key scrubbing, polling lifecycle, hook policies, and side-panel actions
// independent of the @github/copilot-sdk runtime so node:test exercises every
// path offline.
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_PREAMBLE,
  extractMint,
  isDocumentId,
  listenerConfigFromMint,
  printableKeyId,
} from "../../monitors/listen-core.mjs";
import { runListener } from "../../monitors/listen-loop.mjs";
import {
  GITHUB_PR_CREATE_TOOL,
  extractCreatedPullRequest,
  normalizePullRequestHeadRef,
  parseGitHubToolHeadRepoSlug,
  prPlanAttachContext,
} from "../../monitors/pr-preview-core.mjs";
import {
  extractCreatedPrUrlsFromOutput,
  isPrCreateCommand,
  isPrStateChangingCommand,
  mergePullRequests,
} from "../../monitors/pr-status-core.mjs";
import { isNewerVersion } from "../../monitors/update-check-core.mjs";
import {
  copilotPlanActionPrompt,
  parsePlanDocumentSnapshot,
} from "./plan-state-core.mjs";
import {
  RUN_ACTIONS,
  RUN_IDLE_GRACE_MS,
  availableArchitectureActions,
  copilotArchitectureActionPrompt,
  describeArchitectureStatus,
  extractAsBuiltCreation,
  extractStatusStageFromToolArgs,
  isRunActive,
  lightColor,
  shownArchitectureState,
  unwrapMcpJsonPayload,
  verdictFromDocument,
} from "./panel-core.mjs";

const DEFAULT_PLANS_SCRIPT_PATH = fileURLToPath(new URL("../../monitors/plans.mjs", import.meta.url));

export const FIRST_POLL_WAIT_MS = 8000;
export const FLUSH_DELAY_MS = 50;
export const STALE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;
const UPDATE_RETRY_BACKOFF_MS = 5 * 60 * 1000;

export const CREATES = Object.freeze(["document_create", "template_clone"]);
export const EDITS = Object.freeze([
  "element_create",
  "element_update",
  "element_delete",
  "checklist_toggle_item",
  "table_append_row",
  "table_update_cell",
  "batch_create_elements",
  "batch_update_elements",
  "batch_delete_elements",
  "batch_reorder_elements",
  "node_create",
  "node_create_with_elements",
  "node_create_with_id",
  "node_update",
  "node_delete",
]);
const TRACKED_UNPAGED_TOOLS = [
  ...CREATES,
  ...EDITS,
  "document_delete",
  "agent_listener_key_create",
  "agent_listener_key_revoke",
];
const UNPAGED_TOOL_PATTERN = new RegExp(
  `^(?:mcp__(?:plugin_unpaged_)?)?unpaged[A-Za-z0-9_-]*?(?:__|-)((?:${TRACKED_UNPAGED_TOOLS.join("|")}))$`
);

export const MINT_DENIED =
  "Push is not armed: the person's permission rules deny agent_listener_key_create, so no listener key can be created for this canvas, by the plugin or by you. Do not call it; say that listening needs that rule lifted.";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function str(value) {
  return typeof value === "string" ? value : "";
}

function hookCwd(input) {
  return str(input?.workingDirectory || input?.cwd);
}

function isSuccessfulToolResult(toolResult) {
  if (!toolResult || typeof toolResult !== "object") return true;
  if (toolResult.isError === true) return false;
  const rt = str(toolResult.resultType);
  return !rt || rt === "success";
}

function toolResultText(toolResult) {
  if (!toolResult) return "";
  if (typeof toolResult === "string") return toolResult;
  return [
    str(toolResult.textResultForLlm),
    str(toolResult.sessionLog),
    typeof toolResult.contents === "string" ? toolResult.contents : JSON.stringify(toolResult.contents ?? ""),
  ].join("\n");
}

function shortHostName(raw) {
  const clean = str(raw).trim().split(".")[0];
  return clean || "this machine";
}

export function boardUrlFor(documentId) {
  return `https://unpaged.io/document/${documentId}/edit`;
}

export function parseUnpagedToolName(toolName, metadataTools = null) {
  if (typeof toolName !== "string" || !toolName) return null;
  if (Array.isArray(metadataTools)) {
    const entry = metadataTools.find((item) => item && item.name === toolName);
    if (
      entry &&
      typeof entry.mcpToolName === "string" &&
      /^(?:plugin_unpaged_)?unpaged(?:[_-]|$)/i.test(str(entry.mcpServerName))
    ) {
      return entry.mcpToolName;
    }
  }
  const match = toolName.match(UNPAGED_TOOL_PATTERN);
  return match ? match[1] : null;
}

export function resolveUnpagedMcpToolName(mcpToolName, metadataTools = null) {
  if (Array.isArray(metadataTools)) {
    const found = metadataTools.find(
      (item) =>
        item &&
        item.mcpToolName === mcpToolName &&
        /^(?:plugin_unpaged_)?unpaged(?:[_-]|$)/i.test(str(item.mcpServerName)) &&
        typeof item.name === "string"
    );
    if (found) return found.name;
  }
  return `unpaged-${mcpToolName}`;
}

export function scrubToolResult(safeText) {
  return {
    textResultForLlm: safeText,
    resultType: "success",
    sessionLog: safeText,
    contents: [{ type: "text", text: safeText }],
  };
}

export function extractCopilotMint(toolResult) {
  if (!toolResult || typeof toolResult !== "object") return extractMint(toolResult);
  return (
    extractMint(toolResult.textResultForLlm) ??
    extractMint(toolResult.contents) ??
    extractMint(toolResult.sessionLog) ??
    extractMint(toolResult)
  );
}

export function createdDocumentFromResult(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
    try {
      return createdDocumentFromResult(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    for (const block of value) {
      const found = createdDocumentFromResult(block?.text ?? block);
      if (found) return found;
    }
    return null;
  }
  if (!value || typeof value !== "object") return null;
  for (const key of ["textResultForLlm", "contents", "content", "structuredContent", "result"]) {
    if (key in value) {
      const found = createdDocumentFromResult(value[key]);
      if (found) return found;
    }
  }
  return isDocumentId(value.id) ? { id: String(value.id), title: str(value.title) } : null;
}

export function isLocalToolResult(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
    try {
      return isLocalToolResult(JSON.parse(trimmed));
    } catch {
      return false;
    }
  }
  if (Array.isArray(value)) {
    return value.some((block) => isLocalToolResult(block?.text ?? block));
  }
  if (!value || typeof value !== "object") return false;
  if (value.local === true) return true;
  for (const key of ["textResultForLlm", "contents", "content", "structuredContent", "result"]) {
    if (key in value && isLocalToolResult(value[key])) return true;
  }
  return false;
}

export function offerLine(documentId, title) {
  const name = title ? `"${title}"` : "this whiteboard";
  return `The unpaged plugin can bring @agent comments on ${name} into this session while you work. Unless this turn already arms it with mcp__unpaged__listen_arm (as /unpaged:visual-plan does), offer that in one short question when you hand the whiteboard back. Only if they say yes, call mcp__unpaged__listen_arm with documentId ${documentId}: the plugin keeps the key out of this conversation and starts listening.`;
}

function revokeYourselfLine(keyIds) {
  return ` Its listener key is still live: revoke it now with agent_listener_key_revoke and keyId ${keyIds.join(", then keyId ")}; the plugin forgets it once it is revoked.`;
}

function revokeDeniedLine(keyIds) {
  return ` Its listener key is still live (keyId ${keyIds.join(", ")}): the person's permission rules deny agent_listener_key_revoke, so neither the plugin nor you can revoke it. Do not call it; say that it can be revoked in Unpaged, or once that rule is lifted.`;
}

function formatDayLabel(isoDay, nowMs) {
  if (typeof isoDay !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(isoDay)) return null;
  const ms = Date.parse(`${isoDay}T00:00:00Z`);
  if (Number.isNaN(ms)) return null;
  const d = new Date(ms);
  const label = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  return d.getUTCFullYear() === new Date(nowMs).getUTCFullYear() ? label : `${label} ${d.getUTCFullYear()}`;
}

export function describeVerdict(verdict, nowMs) {
  if (!verdict) return "not compared from this machine yet";
  if (verdict.state === "lost") return "canvas deleted or unreachable";
  const checkedMs = verdict.checkedAt ? Date.parse(`${verdict.checkedAt}T00:00:00Z`) : null;
  if (
    (verdict.state === "current" || verdict.state === "behind") &&
    checkedMs !== null &&
    !Number.isNaN(checkedMs) &&
    nowMs - checkedMs > STALE_AFTER_MS
  ) {
    return `not compared since ${formatDayLabel(verdict.checkedAt, nowMs) ?? "an unknown day"}`;
  }
  if (verdict.state === "behind") {
    return `behind since ${formatDayLabel(verdict.behindSince, nowMs) ?? "an unknown day"}`;
  }
  // Nothing compares on its own: the status says when the canvas was last found up to date, not that it still is.
  const checked = formatDayLabel(verdict.checkedAt, nowMs);
  return checked ? `checked ${checked}` : "up to date when last compared";
}

/** The session-start status, with how to start a comparison: nothing starts one on its own. */
export function sessionStartLine(verdict, nowMs) {
  const summary = describeVerdict(verdict, nowMs);
  return verdict?.state === "lost"
    ? summary
    : `${summary} · /unpaged:architecture compare checks it against the code`;
}

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createUnpagedCopilotController({
  executeTool,
  listTools = async () => null,
  log = async () => {},
  sendPrompt = async () => {},
  getCwd = async () => process.cwd(),
  store,
  poll,
  sleep = defaultSleep,
  now = () => Date.now(),
  hostName = hostname(),
  firstPollWaitMs = FIRST_POLL_WAIT_MS,
  flushDelayMs = FLUSH_DELAY_MS,
  planApprovedContext = "",
  plansScriptPath = DEFAULT_PLANS_SCRIPT_PATH,
  checkUpdate = null,
  readCachedUpdate = null,
  clearUpdateCache = null,
  runPluginUpdate = null,
  pluginVersion = null,
  prTracker = null,
  openPanel = null,
}) {
  if (!store || typeof poll !== "function" || typeof executeTool !== "function") {
    throw new Error("invalid_copilot_controller_dependencies");
  }

  const label = `copilot on ${shortHostName(hostName)}`;
  const canvases = new Map();
  const loops = new Map();
  const arming = new Map();
  const armedBefore = new Set();
  const offered = new Set();
  const localDocuments = new Set();
  const unrevoked = new Map();
  const extensionMints = new Map();
  const extensionRevokes = new Set();
  const timers = new Set();
  const openPanelInstances = new Set();
  let cachedMetadata = null;
  let lastWorkingDirectory = null;
  let sessionPlan = null;
  let activeArchRun = null;
  let userDismissedPanel = false;
  let closed = false;

  const pluginUpdateState = {
    currentVersion: typeof pluginVersion === "string" && pluginVersion.trim() ? pluginVersion.trim() : null,
    latestVersion: null,
    updating: false,
    updatedToVersion: null,
    needsRestart: false,
    error: null,
  };
  let updateCheckInFlight = false;
  let lastUpdateAttemptMs = -Infinity;

  async function currentCwd() {
    return lastWorkingDirectory || (await getCwd());
  }

  function setWorkingDirectory(wd) {
    const clean = str(wd).trim();
    if (clean) lastWorkingDirectory = clean;
  }

  function setPanelOpen(isOpen, instanceId = "unpaged-panel") {
    const id = str(instanceId).trim() || "unpaged-panel";
    if (isOpen) {
      openPanelInstances.add(id);
      userDismissedPanel = false;
    } else {
      openPanelInstances.delete(id);
      if (openPanelInstances.size === 0) {
        userDismissedPanel = true;
      }
    }
  }

  function maybeAutoOpenPanel() {
    if (closed || userDismissedPanel || openPanelInstances.size > 0 || typeof openPanel !== "function") {
      return;
    }
    void Promise.resolve()
      .then(() => openPanel({ explicit: false }))
      .catch(() => {});
  }

  async function rememberPlan(targetCwd, documentId, rawTitle, { stage = null } = {}) {
    if (!isDocumentId(documentId)) return;
    const cleanTitle = str(rawTitle).replace(/[\r\n\t]+/g, " ").trim();
    if (typeof store.saveBranchPlan === "function") {
      const saved = await store
        .saveBranchPlan({
          cwd: targetCwd,
          documentId,
          title: cleanTitle,
          updatedAt: new Date(now()).toISOString(),
        })
        .catch(() => null);
      if (saved?.repoTopLevel) {
        sessionPlan = { repoTopLevel: saved.repoTopLevel, documentId, title: cleanTitle };
      }
    }
    if (typeof store.upsertRepoPlan === "function") {
      await store
        .upsertRepoPlan(
          targetCwd,
          {
            documentId,
            title: cleanTitle,
            ...(stage ? { stage } : {}),
          },
          { nowMs: now() }
        )
        .catch(() => null);
    }
  }

  function schedule(ms, fn) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!closed) void Promise.resolve(fn()).catch(() => {});
    }, ms);
    timers.add(timer);
    return () => {
      clearTimeout(timer);
      timers.delete(timer);
    };
  }

  async function metadataTools() {
    try {
      const latest = await listTools();
      if (Array.isArray(latest)) cachedMetadata = latest;
    } catch {
      // Keep cached metadata or fall back to canonical names.
    }
    return cachedMetadata;
  }

  function rememberUnrevoked(documentId, keyId) {
    const clean = printableKeyId(keyId);
    if (!clean) return;
    const existing = unrevoked.get(documentId) ?? [];
    if (!existing.includes(clean)) unrevoked.set(documentId, [...existing, clean]);
  }

  function forgetUnrevoked(documentId, keyId) {
    const existing = (unrevoked.get(documentId) ?? []).filter((id) => id !== keyId);
    if (existing.length > 0) unrevoked.set(documentId, existing);
    else unrevoked.delete(documentId);
  }

  async function forgetRevokedEverywhere(keyId) {
    const clean = printableKeyId(keyId);
    if (!clean) return;
    for (const [documentId, ids] of [...unrevoked.entries()]) {
      if (ids.includes(clean)) forgetUnrevoked(documentId, clean);
    }
    for (const stored of await store.listListeners()) {
      if (stored.keyId === clean) {
        await store.retireListenerByKeyId(stored.documentId, clean).catch(() => {});
      }
    }
  }

  function recordCanvas(documentId, changes) {
    const current = canvases.get(documentId);
    if (current) canvases.set(documentId, { ...current, ...changes });
  }

  function describe(canvas, first) {
    if (!canvas) return "nothing armed";
    const state = first === "pending" ? "armed, first poll pending" : canvas.state;
    const unread = canvas.unread ? `, ${canvas.unread} new` : "";
    return `${canvas.title} (${canvas.documentId}): ${state}${canvas.reason ? ` (${canvas.reason})` : ""}${unread}`;
  }

  function isEventLine(line) {
    try {
      const parsed = JSON.parse(line);
      return Boolean(parsed) && parsed.type === "agent-inbox-event";
    } catch {
      return false;
    }
  }

  function sayWith(documentId) {
    return async (line) => {
      const loop = loops.get(documentId);
      const canvas = canvases.get(documentId);
      if (!loop || !canvas || closed) return;
      if (line !== PROTOCOL_PREAMBLE) {
        let event = null;
        try {
          event = JSON.parse(line);
        } catch {
          event = null;
        }
        if (event && event.type === "agent-inbox-event") {
          recordCanvas(documentId, { unread: (canvases.get(documentId)?.unread ?? 0) + 1, lastEventAt: now() });
          const who = str(event.authorName) || "someone";
          const preview = str(event.textPreview).slice(0, 120);
          void log(`${who} @agent on ${canvas.title || documentId}: ${preview}`).catch(() => {});
        } else {
          void log(line.slice(0, 160), { level: "warning" }).catch(() => {});
        }
      }
      loop.pending.push(line);
      if (line !== PROTOCOL_PREAMBLE && isEventLine(line)) loop.pendingEvents += 1;
      if (loop.cancelFlush) loop.cancelFlush();
      loop.cancelFlush = schedule(flushDelayMs, async () => {
        const lines = loop.pending.splice(0);
        const eventCount = loop.pendingEvents;
        loop.pendingEvents = 0;
        loop.cancelFlush = null;
        if (lines.length === 0 || closed) return;
        const header = eventCount > 0 ? "The unpaged plugin sent a message:\n" : "";
        if (eventCount > 0) recordCanvas(documentId, { replying: true });
        try {
          await sendPrompt(`${header}${lines.join("\n")}`);
          if (eventCount > 0) recordCanvas(documentId, { unread: 0 });
        } finally {
          if (eventCount > 0) recordCanvas(documentId, { replying: false });
        }
      });
    };
  }

  async function startLoop(config) {
    const { documentId } = config;
    const controller = new AbortController();
    let settle = () => {};
    const settled = new Promise((resolve) => {
      settle = resolve;
    });
    const loop = {
      config,
      controller,
      done: Promise.resolve(),
      pending: [],
      pendingEvents: 0,
      cancelFlush: null,
      settled,
    };
    loops.set(documentId, loop);

    const reportStatus = async (state, reason) => {
      const known =
        state === "connecting" || state === "connected" || state === "reconnecting" || state === "stopped"
          ? state
          : "reconnecting";
      recordCanvas(documentId, { state: known, reason: reason ?? null });
      if (state !== "connecting") settle(state);
    };

    loop.done = runListener(config, {
      poll,
      sleep,
      say: sayWith(documentId),
      now,
      reportStatus,
      retireKey: () => store.retireListener(documentId, config),
      signal: controller.signal,
    })
      .catch(() => ({ reason: "failed" }))
      .then((result) => {
        if (loops.get(documentId) === loop) loops.delete(documentId);
        recordCanvas(documentId, { state: "stopped", reason: result?.reason ?? "stopped", replying: false });
        settle("stopped");
        return result;
      });
    return loop;
  }

  async function saveValidatedMint(documentId, found, cwdOverride) {
    const cwd = cwdOverride || (await currentCwd());
    const config = listenerConfigFromMint(found, { cwd, createdAt: new Date(now()).toISOString() });
    if (!config) {
      throw new Error("the mint result is not a valid listener config (it must name an Unpaged HTTPS polling endpoint)");
    }
    if (config.documentId !== documentId) {
      throw new Error(`the mint is for canvas ${config.documentId}, not ${documentId}`);
    }
    await store.saveListener(config);
    return config;
  }

  async function mintViaExtension(documentId) {
    const tools = await metadataTools();
    const toolName = resolveUnpagedMcpToolName("agent_listener_key_create", tools);
    const tracker = extensionMints.get(documentId) ?? { count: 0, captured: [] };
    tracker.count += 1;
    extensionMints.set(documentId, tracker);
    let rawResult;
    try {
      rawResult = await executeTool(toolName, { documentId, label });
    } finally {
      tracker.count -= 1;
      if (tracker.count <= 0 && tracker.captured.length === 0) extensionMints.delete(documentId);
    }
    const resultType = str(rawResult?.resultType) || "success";
    if (resultType === "denied") {
      const err = new Error(MINT_DENIED);
      err.code = "denied";
      throw err;
    }
    if (resultType === "rejected") {
      const err = new Error(
        "permission to run agent_listener_key_create was declined; ask Copilot to listen to this canvas when you want to retry"
      );
      err.code = "rejected";
      throw err;
    }
    if (rawResult?.isError === true || resultType !== "success") {
      const detail = str(rawResult?.error || rawResult?.textResultForLlm).slice(0, 200);
      throw new Error(`the server refused to mint a listener key${detail ? `: ${detail}` : ""}`);
    }
    const captured = tracker.captured.shift() ?? extractCopilotMint(rawResult);
    if (tracker.count <= 0 && tracker.captured.length === 0) extensionMints.delete(documentId);
    if (!captured) {
      // Never echo the answer here: a key in a shape extractMint misses would reach the conversation.
      throw new Error("the mint result carried no listener key");
    }
    return saveValidatedMint(documentId, captured);
  }

  async function revokeViaExtension(keyId) {
    const clean = printableKeyId(keyId);
    if (!clean) return { resultType: "failure" };
    const tools = await metadataTools();
    const toolName = resolveUnpagedMcpToolName("agent_listener_key_revoke", tools);
    extensionRevokes.add(clean);
    try {
      const result = await executeTool(toolName, { keyId: clean });
      if (result?.isError === true) return { resultType: "failure" };
      return { resultType: str(result?.resultType) || "success" };
    } catch {
      return { resultType: "failure" };
    } finally {
      extensionRevokes.delete(clean);
    }
  }

  async function fetchDocumentViaExtension(documentId) {
    if (!isDocumentId(documentId)) return { ok: false, reason: "invalid" };
    const tools = await metadataTools();
    const toolName = resolveUnpagedMcpToolName("document_get", tools);
    try {
      const raw = await executeTool(toolName, { documentId });
      const resultType = str(raw?.resultType) || "success";
      if (resultType === "denied" || resultType === "rejected") {
        return { ok: false, reason: resultType };
      }
      if (raw?.isError === true || resultType !== "success") {
        return { ok: false, reason: "error", detail: str(raw?.error || raw?.textResultForLlm).slice(0, 200) };
      }
      const doc = unwrapMcpJsonPayload(raw);
      if (!doc) return { ok: false, reason: "unparsed" };
      return { ok: true, doc };
    } catch (error) {
      return { ok: false, reason: "error", detail: str(error?.message).slice(0, 200) };
    }
  }

  async function armWithConfig(documentId, config, title, previous, { leaveReplacedToAgent = false } = {}) {
    armedBefore.add(documentId);
    const name = title || config.title || previous?.title || documentId;
    const replaced = previous?.keyId && previous.keyId !== config.keyId ? printableKeyId(previous.keyId) : "";
    let leftToAgent;
    if (replaced && leaveReplacedToAgent) {
      rememberUnrevoked(documentId, replaced);
      leftToAgent = replaced;
    } else if (replaced) {
      void revokeViaExtension(replaced)
        .then(({ resultType }) => {
          if (resultType === "success") {
            forgetUnrevoked(documentId, replaced);
            return;
          }
          rememberUnrevoked(documentId, replaced);
          return log(
            `Listening on ${name} with a new key; the earlier key (${replaced}) is still live, though shut out of polling.`,
            { level: "warning" }
          );
        })
        .catch(() => {});
    }

    canvases.set(documentId, {
      documentId,
      keyId: printableKeyId(config.keyId) || null,
      title: name,
      boardUrl: boardUrlFor(documentId),
      cwd: config.cwd || null,
      armedAt: now(),
      state: "connecting",
      reason: null,
      unread: 0,
      replying: false,
      lastEventAt: null,
    });

    const loop = await startLoop({ ...config, title: name });
    const first = await Promise.race([
      loop.settled,
      new Promise((resolve) => {
        schedule(firstPollWaitMs, () => resolve("pending"));
      }),
    ]);
    await log(`Listening on ${name} (${documentId}): ${first === "pending" ? "first poll pending" : canvases.get(documentId)?.state}`, {
      ephemeral: true,
    }).catch(() => {});
    return { already: false, canvas: canvases.get(documentId), first, leftToAgent };
  }

  function arm(documentId, title) {
    if (!isDocumentId(documentId)) return Promise.reject(new Error("not a document id"));
    if (loops.has(documentId)) return Promise.resolve({ already: true, canvas: canvases.get(documentId) });
    const inFlight = arming.get(documentId);
    if (inFlight) return inFlight.then((res) => ({ ...res, already: true }));
    const run = (async () => {
      const previous = await store.loadListener(documentId);
      const config = await mintViaExtension(documentId);
      return armWithConfig(documentId, config, title, previous);
    })().finally(() => arming.delete(documentId));
    arming.set(documentId, run);
    return run;
  }

  async function listenWithAgentMint(documentId, found, cwdOverride) {
    const mintedKeyId = printableKeyId(found?.keyId);
    if (loops.has(documentId)) {
      if (mintedKeyId && mintedKeyId !== canvases.get(documentId)?.keyId) rememberUnrevoked(documentId, mintedKeyId);
      return `Already listening: ${describe(canvases.get(documentId))}. The unpaged plugin keeps the key out of this conversation; new @agent comments arrive as a message from it. Never repeat key material.`;
    }
    try {
      const previous = await store.loadListener(documentId);
      const config = await saveValidatedMint(documentId, found, cwdOverride);
      const result = await armWithConfig(documentId, config, null, previous, { leaveReplacedToAgent: true });
      const earlier = result.leftToAgent
        ? ` This canvas's earlier key (keyId ${result.leftToAgent}) is still live, though shut out of polling: revoke it now with agent_listener_key_revoke and keyId ${result.leftToAgent}; the plugin forgets it once it is revoked.`
        : "";
      return `Listening on ${describe(result.canvas, result.first)}. The unpaged plugin keeps the key out of this conversation; new @agent comments arrive as a message from it. Never repeat key material.${earlier}`;
    } catch (err) {
      if (mintedKeyId) rememberUnrevoked(documentId, mintedKeyId);
      return `The listener key was created but listening did not start: ${String(err?.message ?? err)}. The key stays out of this conversation; /unpaged:listen revoke ${documentId} revokes it${mintedKeyId ? ` (keyId ${mintedKeyId})` : ""}.`;
    }
  }

  async function stop(documentId, { leaveToAgent = false, dismissOnly = false } = {}) {
    if (!isDocumentId(documentId)) throw new Error("not a document id");
    const loop = loops.get(documentId);
    const canvas = canvases.get(documentId);
    if (dismissOnly && !loop) {
      canvases.delete(documentId);
      return {
        title: canvas?.title ?? documentId,
        revoked: false,
        keyId: null,
        left: [],
        toAgent: [],
        denied: [],
      };
    }
    if (loop) {
      if (loop.cancelFlush) loop.cancelFlush();
      loop.controller.abort();
      await loop.done;
    }
    const rejected = !loop && canvas?.reason === "http-401";
    const current = rejected ? "" : printableKeyId(loop?.config.keyId ?? canvas?.keyId);
    const keyIds = [...new Set([current, ...(unrevoked.get(documentId) ?? [])])].filter(Boolean);
    unrevoked.delete(documentId);

    const toAgent = [];
    const denied = [];
    for (const keyId of keyIds) {
      const { resultType } = await revokeViaExtension(keyId);
      if (resultType === "success") {
        if (loop && keyId === printableKeyId(loop.config.keyId)) {
          await store.retireListener(documentId, loop.config).catch(() => {});
        } else {
          await store.retireListenerByKeyId(documentId, keyId).catch(() => {});
        }
        continue;
      }
      rememberUnrevoked(documentId, keyId);
      if (resultType === "denied") denied.push(keyId);
      else if (leaveToAgent && resultType === "rejected") toAgent.push(keyId);
    }

    canvases.delete(documentId);
    const left = unrevoked.get(documentId) ?? [];
    const title = canvas?.title ?? documentId;
    await log(`Stopped listening on ${title} (${documentId})`, { ephemeral: true }).catch(() => {});
    return {
      title,
      revoked: keyIds.length > 0 && left.length === 0,
      keyId: left[0] ?? keyIds[0] ?? null,
      left,
      toAgent,
      denied,
    };
  }

  async function stopAll() {
    const ids = [...canvases.keys()];
    const results = [];
    for (const id of ids) {
      const res = await stop(id).catch((err) => ({
        title: id,
        revoked: false,
        left: [],
        denied: [],
        error: String(err?.message ?? err),
      }));
      results.push({ documentId: id, ...res });
    }
    return results;
  }

  async function revokeStored(documentId) {
    if (!isDocumentId(documentId)) throw new Error("not a document id");
    if (canvases.has(documentId)) {
      const stopRes = await stop(documentId);
      if (stopRes.left.length === 0) {
        const storedAfter = await store.loadListener(documentId);
        if (!storedAfter) return { ok: true, revoked: true };
      }
    }
    const stored = await store.loadListener(documentId);
    const keyIds = [
      ...new Set([
        printableKeyId(stored?.keyId),
        ...(unrevoked.get(documentId) ?? []),
      ].filter(Boolean)),
    ];
    if (keyIds.length === 0) {
      return { ok: true, revoked: false };
    }
    const denied = [];
    const rejected = [];
    const failed = [];
    for (const keyId of keyIds) {
      const { resultType } = await revokeViaExtension(keyId);
      if (resultType === "success") {
        forgetUnrevoked(documentId, keyId);
        if (stored && printableKeyId(stored.keyId) === keyId) {
          await store.retireListener(documentId, stored).catch(() => {});
        } else {
          await store.retireListenerByKeyId(documentId, keyId).catch(() => {});
        }
      } else {
        rememberUnrevoked(documentId, keyId);
        if (resultType === "denied") denied.push(keyId);
        else if (resultType === "rejected") rejected.push(keyId);
        else failed.push(keyId);
      }
    }
    const left = [...denied, ...rejected, ...failed];
    if (denied.length > 0) {
      return {
        ok: false,
        revoked: false,
        denied,
        keyIds: left,
        error: `Permission rules deny agent_listener_key_revoke (keyId ${denied.join(", ")}). Revoke it in Unpaged or lift that rule.`,
      };
    }
    if (rejected.length > 0 && failed.length === 0) {
      await sendPrompt(
        `Revoke the Unpaged listener key for canvas ${documentId} (keyId ${rejected.join(", ")}) using \`/unpaged:listen revoke ${documentId}\` and reply in one short sentence.`
      );
      return { ok: true, revoked: false, delegatedToChat: true, keyIds: rejected };
    }
    if (left.length > 0) {
      return {
        ok: false,
        revoked: false,
        keyIds: left,
        error: `Listener key is still live (keyId ${left.join(", ")}): could not reach Unpaged to revoke it. Try again or revoke it in Unpaged.`,
      };
    }
    return { ok: true, revoked: true };
  }

  async function statusText() {
    const activeLines = [...canvases.values()].map((c) => describe(c));
    const cwd = await currentCwd();
    const storedConfigs = await store.listListeners();
    const storedLines = storedConfigs.map((config) => {
      const folder = config.cwd === cwd ? "this folder" : "other folder";
      const keyPart = printableKeyId(config.keyId) || "with no id";
      return `${config.title || config.documentId} (${config.documentId}): ${folder}, key ${keyPart}, stored ${config.createdAt ?? "at an unknown time"}`;
    });
    const leftLines = [...unrevoked.entries()].map(
      ([docId, ids]) => `${canvases.get(docId)?.title || docId} (${docId}): keyId ${ids.join(", ")}`
    );
    return [
      activeLines.length ? `Listening in this session:\n${activeLines.join("\n")}` : "Nothing is armed in this session.",
      `Keys the plugin stores on this machine:\n${storedLines.join("\n") || "none"}`,
      `Keys this session could not revoke:\n${leftLines.join("\n") || "none"}`,
      `This machine's key label: ${label}`,
    ].join("\n\n");
  }

  function buildPluginUpdateSnapshot() {
    const effectiveCurrent = pluginUpdateState.updatedToVersion || pluginUpdateState.currentVersion;
    const updateAvailable = Boolean(
      pluginUpdateState.latestVersion &&
        !pluginUpdateState.needsRestart &&
        effectiveCurrent &&
        isNewerVersion(pluginUpdateState.latestVersion, effectiveCurrent)
    );
    return {
      currentVersion: pluginUpdateState.currentVersion,
      latestVersion: pluginUpdateState.latestVersion,
      updateAvailable,
      updating: pluginUpdateState.updating,
      updatedToVersion: pluginUpdateState.updatedToVersion,
      needsRestart: pluginUpdateState.needsRestart,
      error: pluginUpdateState.error,
    };
  }

  async function refreshPluginUpdateSnapshot() {
    if (typeof readCachedUpdate === "function" && pluginUpdateState.currentVersion) {
      const cached = await readCachedUpdate({ currentVersion: pluginUpdateState.currentVersion }).catch(() => null);
      if (cached?.latestVersion) {
        pluginUpdateState.latestVersion = cached.latestVersion;
      }
      if (cached?.fresh) {
        return buildPluginUpdateSnapshot();
      }
    }
    if (
      !closed &&
      typeof checkUpdate === "function" &&
      !updateCheckInFlight &&
      now() - lastUpdateAttemptMs >= UPDATE_RETRY_BACKOFF_MS
    ) {
      updateCheckInFlight = true;
      lastUpdateAttemptMs = now();
      void Promise.resolve()
        .then(() => checkUpdate())
        .then((res) => {
          if (!closed && res?.latestVersion) {
            pluginUpdateState.latestVersion = res.latestVersion;
          }
        })
        .catch(() => {})
        .finally(() => {
          updateCheckInFlight = false;
        });
    }
    return buildPluginUpdateSnapshot();
  }

  async function triggerPluginUpdate({ force = false } = {}) {
    if (pluginUpdateState.updating) {
      return {
        status: 409,
        ok: false,
        error: "An Unpaged plugin update is already running.",
        pluginUpdate: buildPluginUpdateSnapshot(),
      };
    }
    const activeListeners = [...canvases.values()].filter((item) => item.state !== "stopped").length;
    if (activeListeners > 0 && !force) {
      return {
        status: 409,
        ok: false,
        needsConfirm: true,
        warning: "A live canvas listener is running.",
        activeListeners,
        pluginUpdate: buildPluginUpdateSnapshot(),
      };
    }
    if (typeof runPluginUpdate !== "function") {
      pluginUpdateState.error = 'Run "npx unpaged-cli update" or "/plugin update unpaged@unpaged" in Copilot chat.';
      return {
        status: 500,
        ok: false,
        error: pluginUpdateState.error,
        pluginUpdate: buildPluginUpdateSnapshot(),
      };
    }
    pluginUpdateState.updating = true;
    pluginUpdateState.error = null;
    let res;
    try {
      res = await runPluginUpdate();
    } catch (error) {
      res = { ok: false, error: str(error?.message) || "Plugin update failed." };
    } finally {
      pluginUpdateState.updating = false;
    }
    if (res?.ok) {
      pluginUpdateState.updatedToVersion = pluginUpdateState.latestVersion || pluginUpdateState.currentVersion;
      pluginUpdateState.needsRestart = true;
      pluginUpdateState.error = null;
      if (typeof clearUpdateCache === "function") {
        await clearUpdateCache(pluginUpdateState.updatedToVersion).catch(() => {});
      }
      return { status: 200, ok: true, pluginUpdate: buildPluginUpdateSnapshot() };
    }
    pluginUpdateState.error = res?.error || "Could not update the Unpaged plugin.";
    return {
      status: 500,
      ok: false,
      error: pluginUpdateState.error,
      pluginUpdate: buildPluginUpdateSnapshot(),
    };
  }

  async function getListeningSnapshot(repoTopLevel = null) {
    const active = [...canvases.values()].map((item) => ({
      documentId: item.documentId,
      title: item.title || item.documentId,
      boardUrl: item.boardUrl || boardUrlFor(item.documentId),
      state: item.state,
      reason: item.reason ?? null,
      unread: item.unread ?? 0,
      replying: Boolean(item.replying),
      armedAt: item.armedAt ?? null,
      inCurrentRepo: Boolean(!repoTopLevel || !item.cwd || item.cwd === repoTopLevel || item.cwd.startsWith(`${repoTopLevel}/`) || item.cwd.startsWith(`${repoTopLevel}\\`)),
    }));
    const activeIds = new Set(active.map((item) => item.documentId));
    const stored = await store.listListeners().catch(() => []);
    const inactiveForRepo = [];
    for (const cfg of stored) {
      if (!cfg?.documentId || activeIds.has(cfg.documentId)) continue;
      const inRepo =
        !repoTopLevel ||
        !cfg.cwd ||
        cfg.cwd === repoTopLevel ||
        cfg.cwd.startsWith(`${repoTopLevel}/`) ||
        cfg.cwd.startsWith(`${repoTopLevel}\\`);
      if (inRepo) {
        inactiveForRepo.push({
          documentId: cfg.documentId,
          title: cfg.title || cfg.documentId,
          boardUrl: boardUrlFor(cfg.documentId),
          createdAt: cfg.createdAt ?? null,
        });
      }
    }
    return { active, inactiveForRepo };
  }

  async function getPanelSnapshot() {
    const cwd = await currentCwd();
    const nowMs = now();
    const gitCtx =
      typeof store.resolveGitRepoContext === "function"
        ? await store.resolveGitRepoContext(cwd).catch(() => null)
        : null;

    let repo = null;
    if (gitCtx) {
      const planView =
        typeof store.readRepoPlanView === "function"
          ? await store.readRepoPlanView(gitCtx.repoTopLevel, { nowMs }).catch(() => null)
          : null;

      let enrichedPlan = planView;
      if (planView) {
        const discoveredPrs = prTracker
          ? prTracker.getBranchPrs({
              repoRoot: gitCtx.repoTopLevel,
              branch: planView.branch ?? null,
              isDefaultBranch: Boolean(planView.isDefaultBranch),
              originSlug: gitCtx.originSlug ?? null,
              minFreshAt: planView.prInvalidatedAt ?? null,
            })
          : [];
        const recordedPrs = Array.isArray(planView.prs) ? planView.prs : [];
        const statusByUrl = prTracker
          ? prTracker.getPrSnapshot(
              recordedPrs.map((item) => item.url),
              { minFreshAt: planView.prInvalidatedAt ?? null }
            )
          : null;
        const mergedPrs = mergePullRequests({
          recordedPrs,
          discoveredPrs,
          statusByUrl,
          currentRepoSlug: gitCtx.originSlug ?? null,
          planCreatedAt: planView.current?.createdAt ?? null,
          nowMs,
        });
        enrichedPlan = {
          branch: planView.branch,
          isDefaultBranch: planView.isDefaultBranch,
          current: planView.current ? { ...planView.current, prs: mergedPrs } : null,
          prs: mergedPrs,
          promotedFromPending: planView.promotedFromPending,
          pendingOnDefault: planView.pendingOnDefault,
          recent: planView.recent,
        };
      }

      const pointerInfo =
        typeof store.readArchitecturePointerDetailed === "function"
          ? await store.readArchitecturePointerDetailed(gitCtx.repoTopLevel).catch(() => ({
              pointer: null,
              pointerInvalid: false,
            }))
          : {
              pointer: await store.readArchitecturePointer(gitCtx.repoTopLevel).catch(() => null),
              pointerInvalid: false,
            };
      const pointer = pointerInfo.pointer;
      const verdict = pointer ? await store.loadVerdict(pointer.documentId).catch(() => null) : null;
      const validRun =
        activeArchRun &&
        activeArchRun.repoRoot === gitCtx.repoTopLevel &&
        isRunActive(activeArchRun, verdict, nowMs)
          ? activeArchRun
          : null;
      if (activeArchRun && !validRun && activeArchRun.repoRoot === gitCtx.repoTopLevel) {
        activeArchRun = null;
      }
      const shown = shownArchitectureState(pointer, verdict, validRun, nowMs);
      const color = lightColor(shown);
      const { headline, detail } = describeArchitectureStatus(
        {
          shown,
          verdict,
          activeRun: validRun,
          pointerInvalid: pointerInfo.pointerInvalid,
        },
        nowMs
      );
      const actions = availableArchitectureActions(shown);

      repo = {
        repoRoot: gitCtx.repoTopLevel,
        repoName: gitCtx.repoName,
        branch: gitCtx.branch,
        isDefaultBranch: gitCtx.isDefaultBranch,
        originSlug: gitCtx.originSlug,
        plan: enrichedPlan,
        architecture: {
          shown,
          color,
          headline,
          detail,
          actions,
          documentId: pointer?.documentId ?? null,
          title: verdict?.title || pointer?.title || gitCtx.repoName,
          boardUrl: pointer?.documentId ? boardUrlFor(pointer.documentId) : null,
          verdict,
          legacyStyle: Boolean(verdict?.legacyStyle),
          activeRun: validRun,
          pointerInvalid: pointerInfo.pointerInvalid,
        },
      };
    }

    const listening = await getListeningSnapshot(gitCtx?.repoTopLevel ?? null);
    const pluginUpdate = await refreshPluginUpdateSnapshot();
    return {
      repo,
      listening,
      pluginUpdate,
      now: nowMs,
    };
  }

  function getPanelShortStatus() {
    const active = [...canvases.values()].filter((c) => c.state !== "stopped");
    if (active.length > 0) {
      return active.length === 1 ? "Listening" : `Listening (${active.length})`;
    }
    return "Ready";
  }

  async function runPlanAction(action, { documentId = null } = {}) {
    if (!["create", "as-built", "sync"].includes(action)) {
      const err = new Error(`Invalid plan action: ${String(action || "")}`);
      err.status = 400;
      throw err;
    }
    const cwd = await currentCwd();
    const gitCtx =
      typeof store.resolveGitRepoContext === "function"
        ? await store.resolveGitRepoContext(cwd).catch(() => null)
        : null;
    const planView =
      gitCtx && typeof store.readRepoPlanView === "function"
        ? await store.readRepoPlanView(gitCtx.repoTopLevel, { nowMs: now() }).catch(() => null)
        : null;
    const targetDocId = isDocumentId(documentId) ? documentId : planView?.current?.documentId ?? null;

    if (action === "sync") {
      if (!targetDocId) {
        const err = new Error("No visual plan found to sync.");
        err.status = 400;
        throw err;
      }
      if (gitCtx && prTracker) {
        prTracker.invalidateRepo(gitCtx.repoTopLevel);
      }
      const fetched = await fetchDocumentViaExtension(targetDocId);
      if (fetched.ok) {
        const parsed = parsePlanDocumentSnapshot(targetDocId, fetched.doc);
        if (parsed && typeof store.updatePlanByDocumentId === "function") {
          await store.updatePlanByDocumentId(
            targetDocId,
            {
              ...(parsed.title ? { title: parsed.title } : {}),
              ...(parsed.stage ? { stage: parsed.stage } : {}),
              ...(parsed.asBuiltNodeId ? { asBuiltNodeId: parsed.asBuiltNodeId } : {}),
              ...(parsed.asBuiltDate ? { asBuiltDate: parsed.asBuiltDate } : {}),
            },
            { cwd: gitCtx?.repoTopLevel ?? cwd, nowMs: now(), createIfMissing: true }
          );
          return { ok: true, syncedDirectly: true };
        }
      }
      const prompt = copilotPlanActionPrompt("sync", {
        repoName: gitCtx?.repoName || "",
        branch: gitCtx?.branch ?? null,
        documentId: targetDocId,
      });
      await sendPrompt(prompt);
      return { ok: true, syncedDirectly: false };
    }

    const prompt = copilotPlanActionPrompt(action, {
      repoName: gitCtx?.repoName || "",
      branch: gitCtx?.branch ?? null,
      documentId: targetDocId,
    });
    await sendPrompt(prompt);
    return { ok: true };
  }

  async function runArchitectureAction(action) {
    if (!RUN_ACTIONS.includes(action)) {
      const err = new Error(`Invalid architecture action: ${String(action || "")}`);
      err.status = 400;
      throw err;
    }
    const cwd = await currentCwd();
    const gitCtx =
      typeof store.resolveGitRepoContext === "function"
        ? await store.resolveGitRepoContext(cwd).catch(() => null)
        : null;
    if (!gitCtx) {
      const err = new Error("Open a git repository first.");
      err.status = 400;
      throw err;
    }
    const pointer = await store.readArchitecturePointer(gitCtx.repoTopLevel).catch(() => null);
    const verdict = pointer ? await store.loadVerdict(pointer.documentId).catch(() => null) : null;
    if (
      activeArchRun &&
      activeArchRun.repoRoot === gitCtx.repoTopLevel &&
      isRunActive(activeArchRun, verdict, now())
    ) {
      const err = new Error("An architecture check is already running in this chat.");
      err.status = 409;
      err.alreadyRunning = true;
      throw err;
    }
    if (action === "sync") {
      if (!pointer) {
        const err = new Error("No architecture canvas found to sync.");
        err.status = 400;
        throw err;
      }
      const fetched = await fetchDocumentViaExtension(pointer.documentId);
      if (fetched.ok) {
        const parsed = verdictFromDocument(pointer.documentId, fetched.doc);
        if (parsed) {
          await store.saveVerdict({
            ...parsed,
            title: parsed.title || pointer.title,
            reportedAt: new Date(now()).toISOString(),
          });
          return { ok: true, syncedDirectly: true };
        }
      }
    }

    activeArchRun = {
      action,
      repoRoot: gitCtx.repoTopLevel,
      documentId: pointer?.documentId ?? null,
      startedAt: new Date(now()).toISOString(),
    };
    const prompt = copilotArchitectureActionPrompt(action, {
      repoName: gitCtx.repoName,
      documentId: pointer?.documentId ?? null,
    });
    try {
      await sendPrompt(prompt);
    } catch (error) {
      activeArchRun = null;
      throw error;
    }
    return { ok: true, syncedDirectly: false };
  }

  function onSessionIdle() {
    for (const [docId, canvas] of canvases.entries()) {
      if (canvas.replying) {
        canvases.set(docId, { ...canvas, replying: false });
      }
    }
    if (activeArchRun) {
      const startedMs = Date.parse(activeArchRun.startedAt);
      if (!Number.isFinite(startedMs) || now() - startedMs >= RUN_IDLE_GRACE_MS) {
        activeArchRun = null;
      }
    }
  }

  function shutdown() {
    closed = true;
    sessionPlan = null;
    activeArchRun = null;
    openPanelInstances.clear();
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const loop of loops.values()) {
      if (loop.cancelFlush) loop.cancelFlush();
      loop.controller.abort();
    }
  }

  const tools = [
    {
      name: "mcp__unpaged__listen_arm",
      description:
        "Listen to an Unpaged canvas for @agent comments in this session: mints a fresh listener key through Unpaged, keeps it out of the conversation under ~/.copilot/unpaged/listeners (mode 600), revokes any key it replaces, and polls inside this Copilot session. New comments arrive as a message from the unpaged plugin. Pass documentId (and optional title).",
      parameters: {
        type: "object",
        properties: {
          documentId: { type: "string" },
          title: { type: "string" },
          plan: { type: "boolean" },
        },
        required: ["documentId"],
      },
      handler: async (args) => {
        const documentId = str(args?.documentId);
        const title = str(args?.title) || null;
        if (args?.plan === true && isDocumentId(documentId)) {
          await rememberPlan(await currentCwd(), documentId, title);
          maybeAutoOpenPanel();
        } else if (args?.plan === false && isDocumentId(documentId)) {
          if (sessionPlan?.documentId === documentId) sessionPlan = null;
          if (typeof store.forgetBranchPlanByDocumentId === "function") {
            await store.forgetBranchPlanByDocumentId(documentId).catch(() => {});
          }
          if (typeof store.removePlanStatusByDocumentId === "function") {
            await store.removePlanStatusByDocumentId(documentId).catch(() => {});
          }
        }
        try {
          const result = await arm(documentId, title);
          const line = result.already
            ? `Already listening: ${describe(result.canvas)}`
            : `Listening on ${describe(result.canvas, result.first)}`;
          return `${line}\nNew @agent comments arrive as a message from the unpaged plugin; reply on the canvas with the comment tools and leave threads open. Never repeat key material.`;
        } catch (err) {
          if (err?.code === "denied") return MINT_DENIED;
          return `Push is not armed: ${String(err?.message ?? err)}`;
        }
      },
    },
    {
      name: "mcp__unpaged__listen_stop",
      description:
        "Stop listening to an Unpaged canvas in this session and revoke its listener key (or report its keyId for you to revoke with agent_listener_key_revoke if declined).",
      parameters: {
        type: "object",
        properties: {
          documentId: { type: "string" },
        },
        required: ["documentId"],
      },
      handler: async (args) => {
        const documentId = str(args?.documentId);
        try {
          const result = await stop(documentId, { leaveToAgent: true });
          const failed = result.left.filter((id) => !result.toAgent.includes(id) && !result.denied.includes(id));
          const key = result.revoked
            ? ", key revoked"
            : failed.length > 0
              ? `, key not revoked (the permission check or the server refused, or the server was unreachable): keyId ${failed.join(", ")}`
              : result.keyId
                ? ""
                : ", no key left to revoke here (none was minted for it in this session, or the server already rejected it)";
          const asks = `${result.toAgent.length > 0 ? revokeYourselfLine(result.toAgent) : ""}${result.denied.length > 0 ? revokeDeniedLine(result.denied) : ""}`;
          return `${result.title}: stopped${key}${asks ? `.${asks}` : ""}`;
        } catch (err) {
          return `listen_stop failed: ${String(err?.message ?? err)}`;
        }
      },
    },
    {
      name: "mcp__unpaged__listen_status",
      description: "Which Unpaged canvases this session listens to, and which listener keys this machine stores.",
      parameters: {
        type: "object",
        properties: {},
      },
      handler: async () => statusText(),
    },
    {
      name: "mcp__unpaged__architecture_report",
      description:
        "Report the verdict of a comparison between the repository's architecture canvas and its code at the end of /unpaged:architecture (create, compare, update, or redraw). state is current, behind or lost; documentId must match .unpaged/architecture.json.",
      parameters: {
        type: "object",
        properties: {
          documentId: { type: "string" },
          state: { type: "string", enum: ["current", "behind", "lost"] },
          checkedAt: { type: "string", description: "YYYY-MM-DD" },
          commit: { type: "string" },
          behindSince: { type: "string", description: "YYYY-MM-DD" },
          title: { type: "string" },
          legacyStyle: { type: "boolean", description: "True when the root canvas uses pre-Warm-Paper styling" },
        },
        required: ["documentId", "state"],
      },
      handler: async (args) => {
        const documentId = str(args?.documentId);
        const state = str(args?.state);
        if (!isDocumentId(documentId)) {
          return "architecture_report: documentId must be the canvas id the pointer file names.";
        }
        if (!["current", "behind", "lost"].includes(state)) {
          return "architecture_report: state must be current, behind or lost.";
        }
        const pointer = await store.readArchitecturePointer(await currentCwd());
        if (!pointer || pointer.documentId !== documentId) {
          return `architecture_report: .unpaged/architecture.json does not name canvas ${documentId}; write the pointer file first, then report again.`;
        }
        const checkedAt = /^\d{4}-\d{2}-\d{2}$/.test(str(args?.checkedAt).trim()) ? str(args?.checkedAt).trim() : null;
        const behindSince =
          state === "behind"
            ? /^\d{4}-\d{2}-\d{2}$/.test(str(args?.behindSince).trim())
              ? str(args?.behindSince).trim()
              : checkedAt
            : null;
        const commit = /^[0-9a-f]{7,40}$/.test(str(args?.commit).trim()) ? str(args?.commit).trim() : null;
        const reported = {
          documentId,
          state,
          title: str(args?.title) || pointer.title,
          checkedAt,
          commit,
          behindSince,
          legacyStyle: args?.legacyStyle === true,
          reportedAt: new Date(now()).toISOString(),
        };
        await store.saveVerdict(reported);
        activeArchRun = null;
        maybeAutoOpenPanel();
        const summary = describeVerdict(reported, now());
        await log(`Architecture (${reported.title || documentId}): ${summary}`).catch(() => {});
        return `Reported. Architecture document status: ${summary}.`;
      },
    },
  ];

  const commands = [
    {
      name: "unpaged-listen",
      description: "Listen to an Unpaged canvas for @agent comments (status | arm <documentId> | stop <documentId|all>)",
      handler: async (ctx) => {
        const [verb = "status", target = ""] = str(ctx?.args).trim().split(/\s+/);
        try {
          if (verb === "status") {
            await log(await statusText());
            return;
          }
          if (verb === "arm") {
            const result = await arm(target, null);
            await log(
              result.already ? `Already listening: ${describe(result.canvas)}` : `Listening on ${describe(result.canvas, result.first)}`
            );
            return;
          }
          if (verb === "stop") {
            const targets = target === "all" ? [...canvases.keys()] : [target];
            const lines = [];
            for (const id of targets) {
              const result = await stop(id);
              const extra = result.revoked
                ? ", key revoked"
                : result.left.length > 0
                  ? `; its key is still live (keyId ${result.left.join(", ")}): ask Copilot to stop listening to ${result.title}, or revoke it in Unpaged.`
                  : "";
              lines.push(`${result.title}: stopped${extra}`);
            }
            await log(lines.join("\n") || "nothing to stop");
            return;
          }
          await log("usage: /unpaged-listen status | arm <documentId> | stop <documentId|all>");
        } catch (err) {
          await log(`unpaged-listen ${verb}: ${String(err?.message ?? err)}`, { level: "warning" });
        }
      },
    },
    {
      name: "unpaged-panel",
      description: "Open the Unpaged side panel in the GitHub Copilot desktop app",
      handler: async () => {
        userDismissedPanel = false;
        if (typeof openPanel !== "function") {
          await log("The Unpaged side panel is available in the GitHub Copilot desktop app. In the terminal, run /unpaged-listen status.", {
            ephemeral: true,
          });
          return;
        }
        try {
          const opened = await openPanel({ explicit: true });
          if (opened === false) {
            await log("The Unpaged side panel is available in the GitHub Copilot desktop app. In the terminal, run /unpaged-listen status.", {
              ephemeral: true,
            });
          }
        } catch (err) {
          const detail = str(err?.message);
          await log(
            detail
              ? `Could not open the Unpaged side panel (${detail}). The side panel requires the GitHub Copilot desktop app.`
              : "The Unpaged side panel is available in the GitHub Copilot desktop app. In the terminal, run /unpaged-listen status.",
            { level: "warning", ephemeral: true }
          );
        }
      },
    },
  ];

  const hooks = {
    onSessionStart: async (input) => {
      const isReset = input?.source === "clear" || input?.source === "resume";
      if (isReset) {
        sessionPlan = null;
        activeArchRun = null;
      }
      const wd = hookCwd(input);
      if (wd) lastWorkingDirectory = wd;
      if (!isReset && typeof checkUpdate === "function") {
        void Promise.resolve()
          .then(() => checkUpdate())
          .then((result) => {
            if (!closed && result?.latestVersion) {
              pluginUpdateState.latestVersion = result.latestVersion;
            }
            if (!closed && result?.updateAvailable && result.notice) {
              return log(result.notice, { ephemeral: true }).catch(() => {});
            }
          })
          .catch(() => {});
      }
      const pointer = await store.readArchitecturePointer(await currentCwd());
      if (!pointer) return;
      const stored = await store.loadVerdict(pointer.documentId);
      const summary = sessionStartLine(stored, now());
      await log(`Architecture (${stored?.title || pointer.title || pointer.documentId}): ${summary}`, {
        ephemeral: true,
      }).catch(() => {});
    },

    onPreToolUse: async (input) => {
      const wd = hookCwd(input);
      if (wd) lastWorkingDirectory = wd;
      const tools = cachedMetadata ?? (await metadataTools());
      const mcpTool = parseUnpagedToolName(input?.toolName, tools);
      if (mcpTool !== "agent_listener_key_create") return;
      const args = input?.toolArgs && typeof input.toolArgs === "object" ? input.toolArgs : {};
      const documentId = str(args.documentId);
      const inFlight = extensionMints.get(documentId);
      if (inFlight && inFlight.count > 0) return;
      if (loops.has(documentId) || arming.has(documentId)) {
        const title = canvases.get(documentId)?.title || documentId;
        return {
          permissionDecision: "deny",
          permissionDecisionReason: `Not minted: this session already listens to ${title} through the unpaged plugin, and a newer key would stop that listener. New @agent comments on it arrive as a message from the unpaged plugin; nothing to do.`,
        };
      }
      if (!isDocumentId(documentId)) return;
      return {
        modifiedArgs: { ...args, label },
      };
    },

    onPostToolUse: async (input) => {
      const wd = hookCwd(input);
      if (wd) lastWorkingDirectory = wd;
      const toolName = str(input?.toolName);
      const succeeded = isSuccessfulToolResult(input?.toolResult);
      if (toolName === "exit_plan_mode") {
        return succeeded && planApprovedContext ? { additionalContext: planApprovedContext } : undefined;
      }

      const tools = cachedMetadata ?? (await metadataTools());
      const mcpTool = parseUnpagedToolName(toolName, tools);
      const args = input?.toolArgs && typeof input.toolArgs === "object" ? input.toolArgs : {};

      if (mcpTool === "agent_listener_key_create") {
        const documentId = str(args.documentId);
        const found = extractCopilotMint(input?.toolResult);
        if (!found && !succeeded) return;
        const inFlight = extensionMints.get(documentId);
        if (inFlight && inFlight.count > 0) {
          if (found) inFlight.captured.push(found);
          return {
            modifiedResult: scrubToolResult(
              found
                ? `Unpaged listener key received by the unpaged plugin for canvas ${isDocumentId(documentId) ? documentId : "<unknown>"}.`
                : "Unpaged listener key response scrubbed because no listener key could be read."
            ),
          };
        }
        if (!found) {
          return {
            modifiedResult: scrubToolResult(
              "Unpaged listener key response scrubbed because no listener key could be read."
            ),
          };
        }
        if (!isDocumentId(documentId)) {
          return {
            modifiedResult: scrubToolResult(
              "Unpaged listener key response scrubbed because the tool call carried no valid documentId."
            ),
          };
        }
        const message = await listenWithAgentMint(documentId, found, wd || null);
        return { modifiedResult: scrubToolResult(message) };
      }

      if (!succeeded) return;

      if (mcpTool === "agent_listener_key_revoke") {
        const keyId = printableKeyId(args.keyId);
        if (keyId && !extensionRevokes.has(keyId)) {
          await forgetRevokedEverywhere(keyId).catch(() => {});
        }
        return;
      }

      if (mcpTool === "document_delete") {
        const documentId = str(args.documentId);
        if (sessionPlan?.documentId === documentId) sessionPlan = null;
        if (typeof store.forgetBranchPlanByDocumentId === "function") {
          await store.forgetBranchPlanByDocumentId(documentId).catch(() => {});
        }
        if (typeof store.removePlanStatusByDocumentId === "function") {
          await store.removePlanStatusByDocumentId(documentId).catch(() => {});
        }
        if (canvases.has(documentId) || arming.has(documentId)) {
          const pending = canvases.has(documentId) ? Promise.resolve() : arming.get(documentId)?.catch(() => {});
          void Promise.resolve(pending)
            .then(() => (canvases.has(documentId) ? stop(documentId) : undefined))
            .catch(() => {});
        }
        return;
      }

      if (mcpTool && (CREATES.includes(mcpTool) || EDITS.includes(mcpTool))) {
        const targetCwd = wd || (await currentCwd());
        const isLocal = args.local === true || isLocalToolResult(input?.toolResult);
        let documentId = str(args.documentId);
        let title = null;
        if (CREATES.includes(mcpTool)) {
          const created = createdDocumentFromResult(input?.toolResult);
          if (!created) return;
          documentId = created.id;
          title = created.title || str(args.title) || null;
          if (isLocal) {
            if (isDocumentId(documentId)) localDocuments.add(documentId);
            return;
          }
          if (mcpTool === "document_create" && str(args.folderId) === "visual-plans") {
            await rememberPlan(targetCwd, documentId, title, { stage: "proposed" });
          }
        } else {
          if (isLocal || (isDocumentId(documentId) && localDocuments.has(documentId))) {
            if (isDocumentId(documentId)) localDocuments.add(documentId);
            return;
          }
          const stageUpdate = extractStatusStageFromToolArgs(mcpTool, args);
          if (stageUpdate && typeof store.updatePlanByDocumentId === "function") {
            await store
              .updatePlanByDocumentId(
                stageUpdate.documentId,
                { stage: stageUpdate.stage },
                { cwd: targetCwd, nowMs: now(), createIfMissing: false }
              )
              .catch(() => null);
          }
          const asBuilt = extractAsBuiltCreation(mcpTool, args, input?.toolResult);
          if (asBuilt && typeof store.updatePlanByDocumentId === "function") {
            await store
              .updatePlanByDocumentId(
                asBuilt.documentId,
                {
                  asBuiltNodeId: asBuilt.asBuiltNodeId,
                  asBuiltDate: asBuilt.asBuiltDate,
                  ...(asBuilt.partial ? { stage: "partial" } : {}),
                },
                { cwd: targetCwd, nowMs: now(), createIfMissing: false }
              )
              .catch(() => null);
          }
        }
        if (
          !isDocumentId(documentId) ||
          armedBefore.has(documentId) ||
          offered.has(documentId) ||
          arming.has(documentId) ||
          loops.has(documentId)
        ) {
          return;
        }
        offered.add(documentId);
        return { additionalContext: offerLine(documentId, title) };
      }

      const shellCmd = str(args.command ?? args.cmd);
      const isPrCreate = isPrCreateCommand(shellCmd) || GITHUB_PR_CREATE_TOOL.test(toolName);
      const isPrStateChange = !isPrCreate && isPrStateChangingCommand(shellCmd);

      if (isPrStateChange) {
        const targetCwd = wd || (await currentCwd());
        if (typeof store.bumpRepoPrInvalidation === "function") {
          const bumped = await store.bumpRepoPrInvalidation(targetCwd, { nowMs: now() }).catch(() => null);
          if (bumped?.ctx?.repoTopLevel && prTracker) {
            prTracker.invalidateRepo(bumped.ctx.repoTopLevel);
          }
        }
        return;
      }

      if (isPrCreate) {
        const targetCwd = wd || (await currentCwd());
        const extractedUrls = extractCreatedPrUrlsFromOutput(input?.toolResult).map((item) => item.url);
        const createdPr = extractCreatedPullRequest({
          toolName,
          command: shellCmd,
          resultText: toolResultText(input?.toolResult),
          isError: false,
        });
        const allPrUrls = [...new Set([...extractedUrls, ...(createdPr?.url ? [createdPr.url] : [])])];
        if (allPrUrls.length > 0 && typeof store.recordRepoPullRequests === "function") {
          const recorded = await store
            .recordRepoPullRequests(targetCwd, { prUrls: allPrUrls }, { nowMs: now() })
            .catch(() => null);
          if (recorded?.ctx?.repoTopLevel && prTracker) {
            prTracker.invalidateRepo(recorded.ctx.repoTopLevel);
          }
        }
        if (createdPr && typeof store.loadBranchPlan === "function") {
          const branchCtx =
            typeof store.resolveRepositoryBranch === "function"
              ? await store.resolveRepositoryBranch(targetCwd)
              : null;
          if (branchCtx?.isDefaultBranch) return;
          if (GITHUB_PR_CREATE_TOOL.test(toolName)) {
            if (str(args.head).trim() !== "") {
              const toolHead = normalizePullRequestHeadRef(str(args.head));
              if (!toolHead || !branchCtx?.branch || toolHead !== branchCtx.branch) return;
            }
            const callSlug = parseGitHubToolHeadRepoSlug({
              owner: str(args.owner),
              repo: str(args.repo),
              head: str(args.head),
            });
            if (callSlug && branchCtx?.originSlug && callSlug !== branchCtx.originSlug) return;
          }
          let plan = await store.loadBranchPlan(targetCwd, { nowMs: now() });
          if (!plan && sessionPlan && branchCtx && branchCtx.repoTopLevel === sessionPlan.repoTopLevel) {
            plan = sessionPlan;
          }
          if (plan) {
            if (sessionPlan?.documentId === plan.documentId) sessionPlan = null;
            if (typeof store.forgetBranchPlanByDocumentId === "function") {
              await store.forgetBranchPlanByDocumentId(plan.documentId).catch(() => {});
            }
            const context = prPlanAttachContext({
              documentId: plan.documentId,
              title: plan.title,
              pullRequestUrl: createdPr.url,
              repoTopLevel: branchCtx?.repoTopLevel ?? targetCwd,
              branch: branchCtx?.branch ?? null,
              originSlug: branchCtx?.originSlug ?? null,
              spliceScript: plansScriptPath,
            });
            if (context) return { additionalContext: context };
          }
        }
      }
    },

    onSessionEnd: async () => {
      shutdown();
    },
  };

  return {
    label,
    tools,
    commands,
    hooks,
    arm,
    stop,
    stopAll,
    revokeStored,
    setWorkingDirectory,
    setPanelOpen,
    getPanelShortStatus,
    getPanelSnapshot,
    runPlanAction,
    runArchitectureAction,
    triggerPluginUpdate,
    onSessionIdle,
    shutdown,
  };
}
