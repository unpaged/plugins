#!/usr/bin/env node
// Zero-dependency stdio-to-Streamable-HTTP MCP bridge for Unpaged.
//
// Reads shared OAuth credentials from ~/.unpaged/auth.json (locked refresh
// rotation via auth-store.mjs) and forwards MCP JSON-RPC traffic to
// https://mcp.unpaged.io/mcp without changing tool names or server contracts.
//
// When credentials are missing, expired, or revoked, this bridge NEVER opens a
// browser tab on its own: it returns a plain message instructing the user to
// run `npx unpaged-cli login` once in a terminal, then picks up the fresh login
// automatically on the next call without restarting the agent.

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_MCP_URL,
  buildProxyReexecEnv,
  ensureFreshAuth,
  normalizeAllowedOrigin,
  readAuthRecord,
  reexecWithEnv,
} from "./auth-store.mjs";
import {
  LOCAL_MODE_DESKTOP,
  LOCAL_SERVER_ENTRY_NAME,
  desktopAppDisplayPath,
  detectDesktopApp,
  ensureLocalPassFresh,
  formatDisplayPath,
  isDesktopAppSocketPresent,
  isDesktopExecutableInstalled,
  isLocalPassValid,
  isLocalServerInstalled,
  localPaths,
  readKnownLocalDocIds,
  readLocalConfig,
  readLocalPass,
  recordKnownLocalDocIds,
  removeKnownLocalDocId,
} from "./local-store.mjs";

export const BRIDGE_VERSION = "0.1.0";
export const MAX_STDIN_MESSAGE_BYTES = 4 * 1024 * 1024;
export const REQUEST_TIMEOUT_MS = 120 * 1000;
export const SHUTDOWN_DELETE_TIMEOUT_MS = 1500;
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 5 * 1000;
export const SHUTDOWN_MIN_TOKEN_TTL_MS = 5 * 1000;

export const LOGIN_REQUIRED_MESSAGE =
  "Unpaged sign-in is missing or expired. Run `npx unpaged-cli login` in a terminal to sign in once for all agents, then try again.";

export const STANDBY_INSTRUCTIONS =
  "Unpaged sign-in was missing or expired at startup. Call `unpaged_login_status` first to check whether sign-in is now ready and load all Unpaged tools without restarting; if still not signed in, instruct the user to run `npx unpaged-cli login` once in a terminal for all agents, then call `unpaged_login_status` again.";

export const STANDBY_LOGIN_TOOL = {
  name: "unpaged_login_status",
  description:
    "Check whether Unpaged sign-in is ready. If not signed in, instruct the user to run `npx unpaged-cli login` in a terminal once for all agents, then call this tool again to load all Unpaged tools.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18"];
const LOCAL_INDEX_TTL_MS = 5 * 1000;
const LOCAL_PROBE_BACKOFF_MS = 60 * 1000;
const LOCAL_PASS_REFRESH_BACKOFF_MS = 5 * 60 * 1000;
const LOCAL_PASS_BEST_EFFORT_TIMEOUT_MS = 3 * 1000;
const LOCAL_CHILD_STOP_TIMEOUT_MS = 1000;
const DESKTOP_ACCESS_REFUSED_CODE = -32010;

/**
 * Document-scoped tools implemented by the offline local MCP server. Any other
 * tool invoked with a local document ID is hard-blocked so local IDs and
 * content never leave this computer.
 */
export const LOCAL_CAPABLE_DOC_TOOLS = new Set([
  "document_get",
  "document_update",
  "document_delete",
  "node_create",
  "node_create_with_id",
  "node_create_with_elements",
  "node_get",
  "node_list",
  "node_update",
  "node_delete",
  "element_create",
  "element_get",
  "element_list",
  "element_update",
  "element_delete",
  "table_update_cell",
  "table_append_row",
  "checklist_toggle_item",
  "batch_create_elements",
  "batch_update_elements",
  "batch_delete_elements",
  "batch_reorder_elements",
  "group_elements",
  "ungroup_elements",
  "node_picture",
  "image_import",
]);

function localInstructionsSuffix(localEnv) {
  const location = localEnv.displayLocation;
  const hostNote =
    localEnv.kind === LOCAL_MODE_DESKTOP
      ? ` Edits appear live inside Unpaged for Mac (${localEnv.displayApp}). Listing local whiteboards requires Unpaged for Mac to be open and will not launch it if closed.`
      : "";
  return (
    `\n\nLocal whiteboards: Online web whiteboards are the default. ` +
    `Pass \`local: true\` to \`document_create\` (omit \`folderId\`) or \`document_list\` ONLY when the user explicitly asks for a local whiteboard (an offline .unpaged file); never pass \`local: true\` speculatively when searching online whiteboards. ` +
    `Follow-up edits, \`node_picture\`, and \`image_import\` (\`fileName\`) on that document ID stay completely offline in ${location} and are never uploaded to Unpaged cloud.${hostNote} ` +
    `Cloud-only tools (sharing, join links, folders, templates, comments, listeners, \`document_picture\`) do not apply to local files.`
  );
}

function parseFirstJsonTextContent(result) {
  const firstText = Array.isArray(result?.content)
    ? result.content.find((item) => item?.type === "text" && typeof item.text === "string")?.text
    : null;
  if (!firstText) return null;
  try {
    const parsed = JSON.parse(firstText);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function enrichLocalJsonResult(result, extraFields) {
  if (!isPlainObject(result) || !Array.isArray(result.content)) return result;
  const idx = result.content.findIndex((item) => item?.type === "text" && typeof item.text === "string");
  if (idx < 0) return result;
  try {
    const parsed = JSON.parse(result.content[idx].text);
    if (!isPlainObject(parsed)) return result;
    const nextContent = [...result.content];
    nextContent[idx] = {
      ...nextContent[idx],
      text: JSON.stringify({ ...parsed, ...extraFields }, null, 2),
    };
    return { ...result, content: nextContent };
  } catch {
    return result;
  }
}

function offlineDesktopLazyTools(displayLocation) {
  return augmentToolsForLocal(
    [
      {
        name: "document_create",
        description: "Start a new Unpaged whiteboard.",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Whiteboard title" },
            canvasWidth: { type: "number", description: "Root node canvas width (default: 1920)" },
            canvasHeight: { type: "number", description: "Root node canvas height (default: 1080)" },
          },
          required: ["title"],
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      {
        name: "document_list",
        description: "List Unpaged whiteboards.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
    ],
    displayLocation,
    { isDesktop: true },
  );
}

function augmentToolsForLocal(tools, displayWorkspaceDir, { isDesktop = false } = {}) {
  if (!Array.isArray(tools)) return tools;
  const desktopCreateNote = isDesktop ? " (opens Unpaged for Mac if closed)" : "";
  const desktopListNote = isDesktop ? " (requires Unpaged for Mac to already be open; will not launch it)" : "";
  return tools.map((tool) => {
    if (!isPlainObject(tool)) return tool;
    if (tool.name === "document_create") {
      const schema = isPlainObject(tool.inputSchema) ? { ...tool.inputSchema } : { type: "object" };
      const props = isPlainObject(schema.properties) ? { ...schema.properties } : {};
      props.local = {
        type: "boolean",
        description: `Online web whiteboards are the default. Set to true ONLY when the user explicitly asks to create an offline .unpaged file in ${displayWorkspaceDir}${desktopCreateNote}. Omit or set false for a regular online whiteboard.`,
      };
      return {
        ...tool,
        description: `${tool.description ?? ""} Online whiteboards are the default; pass local: true ONLY when the user explicitly asks to save an offline .unpaged file in ${displayWorkspaceDir}${desktopCreateNote}.`.trim(),
        inputSchema: { ...schema, properties: props },
      };
    }
    if (tool.name === "document_list") {
      const schema = isPlainObject(tool.inputSchema) ? { ...tool.inputSchema } : { type: "object" };
      const props = isPlainObject(schema.properties) ? { ...schema.properties } : {};
      props.local = {
        type: "boolean",
        description: `Online web whiteboards are the default. Set to true ONLY when the user explicitly asks to list offline .unpaged files in ${displayWorkspaceDir}${desktopListNote}. Omit or set false for online whiteboards.`,
      };
      return {
        ...tool,
        description: `${tool.description ?? ""} Online whiteboards are the default; pass local: true ONLY when the user explicitly asks to list offline .unpaged files in ${displayWorkspaceDir}${desktopListNote}.`.trim(),
        inputSchema: { ...schema, properties: props },
      };
    }
    if (tool.name === "image_import") {
      const schema = isPlainObject(tool.inputSchema) ? { ...tool.inputSchema } : { type: "object" };
      const props = isPlainObject(schema.properties) ? { ...schema.properties } : {};
      if (!props.fileName) {
        props.fileName = {
          type: "string",
          description: `For local whiteboards only: name of a picture file (.png, .jpg, .jpeg, .webp, .gif) at the top of ${displayWorkspaceDir}.`,
        };
      }
      const required = Array.isArray(schema.required)
        ? schema.required.filter((field) => field !== "url")
        : schema.required;
      return {
        ...tool,
        inputSchema: {
          ...schema,
          properties: props,
          ...(required !== undefined ? { required } : {}),
        },
      };
    }
    return tool;
  });
}

function extractDocumentIdFromResourceUri(uri) {
  if (typeof uri !== "string") return null;
  const match = uri.match(/^unpaged:\/\/document\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

function createLocalChildManager({ spawnImpl = spawn, requestTimeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  let child = null;
  let runningKey = null;
  let initPromise = null;
  let nextInternalId = 1;
  const pending = new Map();
  let stdoutBuf = Buffer.alloc(0);
  let stderrTail = "";

  function failAllPending(error) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  function resetChild() {
    child = null;
    runningKey = null;
    initPromise = null;
    stdoutBuf = Buffer.alloc(0);
  }

  function sendRaw(payload) {
    if (!child || !child.stdin || child.stdin.destroyed) {
      throw new Error("Local whiteboards helper is not running.");
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  function rawRequest(method, params, timeoutMs = requestTimeoutMs) {
    const internalId = `local-${nextInternalId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(internalId);
        reject(new Error(`Local whiteboards helper timed out on ${method}.`));
      }, timeoutMs);
      pending.set(internalId, { resolve, reject, timer });
      try {
        sendRaw({ jsonrpc: "2.0", id: internalId, method, ...(params !== undefined ? { params } : {}) });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(internalId);
        reject(error);
      }
    });
  }

  async function stop() {
    const active = child;
    if (!active) return;
    resetChild();
    failAllPending(new Error("Local whiteboards helper stopped."));
    try {
      active.stdin?.end();
    } catch {
      // Ignore if stdin already closed.
    }
    await new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          active.kill("SIGTERM");
        } catch {
          // Ignore if already exited.
        }
        done();
      }, LOCAL_CHILD_STOP_TIMEOUT_MS);
      if (typeof killTimer.unref === "function") killTimer.unref();
      active.once("exit", done);
      if (active.exitCode !== null || active.signalCode !== null) {
        done();
      }
    });
  }

  async function ensureReady({ command, args, initParams }) {
    if (!command || !Array.isArray(args)) {
      throw new Error("Local whiteboards helper configuration is incomplete.");
    }
    const key = JSON.stringify([command, ...args]);
    if (child && runningKey === key && initPromise) {
      await initPromise;
      return;
    }
    if (child && runningKey !== key) {
      await stop();
    }
    if (initPromise && runningKey === key) {
      await initPromise;
      return;
    }

    stderrTail = "";
    const spawned = spawnImpl(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child = spawned;
    runningKey = key;

    spawned.stdout?.on("data", (chunk) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBuf = Buffer.concat([stdoutBuf, bytes]);
      while (true) {
        const nl = stdoutBuf.indexOf(10);
        if (nl < 0) break;
        const line = stdoutBuf.subarray(0, nl).toString("utf8").trim();
        stdoutBuf = stdoutBuf.subarray(nl + 1);
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (isPlainObject(parsed) && Object.hasOwn(parsed, "id") && pending.has(parsed.id)) {
          const entry = pending.get(parsed.id);
          pending.delete(parsed.id);
          clearTimeout(entry.timer);
          entry.resolve(parsed);
        }
      }
    });

    spawned.stderr?.on("data", (chunk) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-2048);
    });

    spawned.stdin?.on("error", () => {
      // EPIPE when the helper exits mid-write; the "exit" handler fails pending calls.
    });

    spawned.on("error", (error) => {
      if (child === spawned) resetChild();
      failAllPending(error);
    });

    spawned.on("exit", (code, signal) => {
      if (child === spawned) resetChild();
      const reason = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      const detail = stderrTail.trim();
      const lastLine = detail ? detail.split("\n").at(-1)?.trim() || "" : "";
      const isDirectDesktopHelperMsg =
        lastLine.startsWith("Unpaged isn't running") ||
        lastLine.startsWith("Unpaged didn't start in time");
      const err = new Error(
        isDirectDesktopHelperMsg
          ? lastLine
          : detail
            ? `Local whiteboards helper exited (${reason}): ${detail.split("\n").slice(-2).join(" ")}`
            : `Local whiteboards helper exited (${reason}).`,
      );
      if (isDirectDesktopHelperMsg) {
        err.directUserMessage = true;
      }
      failAllPending(err);
    });

    initPromise = (async () => {
      const handshakeParams = {
        protocolVersion:
          typeof initParams?.protocolVersion === "string" && initParams.protocolVersion
            ? initParams.protocolVersion
            : SUPPORTED_PROTOCOL_VERSIONS.at(-1),
        capabilities: isPlainObject(initParams?.capabilities) ? initParams.capabilities : {},
        clientInfo:
          isPlainObject(initParams?.clientInfo) &&
          typeof initParams.clientInfo.name === "string" &&
          typeof initParams.clientInfo.version === "string"
            ? initParams.clientInfo
            : { name: "unpaged-bridge", version: BRIDGE_VERSION },
      };
      const initReply = await rawRequest("initialize", handshakeParams);
      if (initReply?.error) {
        const err = new Error(initReply.error.message || "Local whiteboards helper rejected initialize.");
        if (initReply.error.code === DESKTOP_ACCESS_REFUSED_CODE) {
          err.directUserMessage = true;
        }
        throw err;
      }
      sendRaw({ jsonrpc: "2.0", method: "notifications/initialized" });
    })();

    try {
      await initPromise;
    } catch (error) {
      await stop();
      throw error;
    }
  }

  return {
    async call(config, method, params, initParams) {
      await ensureReady({ ...config, initParams });
      return rawRequest(method, params);
    },
    stop,
    isRunning: () => Boolean(child),
    getRunningKey: () => runningKey,
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasId(message) {
  return isPlainObject(message) && Object.hasOwn(message, "id") && message.id !== undefined;
}

function makeJsonRpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function makeToolErrorResult(id, text) {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      isError: true,
      content: [{ type: "text", text }],
    },
  };
}

function resolveMcpUrl(serverOrigin, explicitMcpUrl, allowLoopback) {
  if (explicitMcpUrl) {
    const origin = normalizeAllowedOrigin(explicitMcpUrl, { allowLoopback });
    if (!origin) throw new Error("Disallowed MCP endpoint origin");
    return explicitMcpUrl;
  }
  const origin = normalizeAllowedOrigin(serverOrigin, { allowLoopback });
  if (!origin) return DEFAULT_MCP_URL;
  return `${origin}/mcp`;
}

/**
 * Parses a Streamable HTTP `text/event-stream` response body into JSON-RPC
 * objects, handling arbitrary UTF-8 chunk splits and multi-line `data:` blocks.
 */
export async function readSseJsonRpcMessages(body, onMessage) {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let dataLines = [];

  const flushEvent = async () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload || payload === "[DONE]") return;
    const parsed = JSON.parse(payload);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (isPlainObject(item)) await onMessage(item);
      }
    } else if (isPlainObject(parsed)) {
      await onMessage(parsed);
    }
  };

  const processLines = async (finalChunk) => {
    while (true) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      let line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);

      if (line === "") {
        await flushEvent();
        continue;
      }
      if (line.startsWith(":")) continue;
      if (line.startsWith("data:")) {
        const value = line.slice(5);
        dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }
    if (finalChunk && buffer.length > 0) {
      let line = buffer;
      buffer = "";
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.startsWith("data:")) {
        const value = line.slice(5);
        dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }
    if (finalChunk) {
      await flushEvent();
    }
  };

  if (typeof body === "string") {
    buffer = body;
    await processLines(true);
    return;
  }

  for await (const chunk of body) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    await processLines(false);
  }
  buffer += decoder.decode();
  await processLines(true);
}

/**
 * Creates a stateful stdio-to-HTTP MCP bridge handler.
 *
 * `emit(message)` writes one JSON-RPC message back to the local agent over
 * stdout. The handler returns nothing; all replies and notifications go through
 * `emit` so streamed SSE responses forward cleanly.
 */
export function createMcpBridge({
  homeDir = homedir(),
  mcpUrl = null,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  allowLoopback = false,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  passRefreshTimeoutMs = LOCAL_PASS_BEST_EFFORT_TIMEOUT_MS,
  lockTimeoutMs = undefined,
  platform = process.platform,
  spawnImpl = spawn,
  detectDesktopAppImpl = detectDesktopApp,
  isDesktopSocketPresentImpl = isDesktopAppSocketPresent,
  emit = async () => {},
} = {}) {
  let sessionId = null;
  let sessionClientId = null;
  let remoteInitialized = false;
  let standbyMode = false;
  let lastInitializeParams = null;
  let reinitPromise = null;

  const localChild = createLocalChildManager({ spawnImpl, requestTimeoutMs });
  const localDocumentIds = new Set();
  const cloudDocumentIds = new Set();
  let persistedLocalDocIds = new Set();
  let persistedLocalDocsMtimeMs = -1;
  let lastLocalTargetKey = null;
  let localIndexSyncedAt = 0;
  let localProbeBackoffUntil = 0;
  let passRefreshBackoffUntil = 0;
  let servedLazyDesktopTools = false;

  async function isKnownPersistedLocalId(documentId) {
    if (typeof documentId !== "string" || !documentId) return false;
    const { docsFile } = localPaths(homeDir);
    try {
      const info = await stat(docsFile);
      if (info.mtimeMs !== persistedLocalDocsMtimeMs) {
        persistedLocalDocIds = await readKnownLocalDocIds({ homeDir });
        persistedLocalDocsMtimeMs = info.mtimeMs;
      }
    } catch {
      if (persistedLocalDocsMtimeMs !== 0) {
        persistedLocalDocIds = new Set();
        persistedLocalDocsMtimeMs = 0;
      }
    }
    return persistedLocalDocIds.has(documentId);
  }

  function makeDesktopLocalEnv(executable, config = null, autoDetected = false) {
    const displayApp = desktopAppDisplayPath(executable, homeDir);
    const targetKey = `desktop:${executable}`;
    if (lastLocalTargetKey && lastLocalTargetKey !== targetKey) {
      localDocumentIds.clear();
      localIndexSyncedAt = 0;
    }
    lastLocalTargetKey = targetKey;
    return {
      kind: LOCAL_MODE_DESKTOP,
      config,
      autoDetected,
      command: executable,
      args: ["--mcp"],
      displayApp,
      displayLocation: "your Unpaged Mac app's workspace folder",
    };
  }

  async function getActiveLocalEnv() {
    const config = await readLocalConfig({ homeDir, allowLoopback }).catch(() => null);
    if (!config) {
      // If the user installed Unpaged for Mac after their initial `npx unpaged-cli`
      // run (for example, after subscribing to Local files later), route local
      // whiteboard calls straight to the Mac app without requiring a second CLI
      // run. The Mac app enforces its own license and folder.
      const detected = await detectDesktopAppImpl({ homeDir, platform }).catch(() => null);
      if (detected) {
        return makeDesktopLocalEnv(detected.executable, null, true);
      }
      return null;
    }

    if (config.mode === LOCAL_MODE_DESKTOP) {
      const desktopPresent = await isDesktopExecutableInstalled(config, { platform });
      const displayApp = desktopAppDisplayPath(config.desktopExecutable, homeDir);
      if (!desktopPresent) {
        // Check if Unpaged for Mac moved between /Applications and ~/Applications.
        const relocated = await detectDesktopAppImpl({ homeDir, platform }).catch(() => null);
        if (relocated) {
          return makeDesktopLocalEnv(relocated.executable, config, true);
        }
        // If a previous standalone installation still exists alongside a
        // removed desktop app, fall back cleanly; otherwise return a clear
        // desktop_missing sentinel so explicit `local: true` calls explain why.
        if (config.workspaceDir && config.serverDir && (await isLocalServerInstalled({ homeDir, config }))) {
          const { passFile } = localPaths(homeDir);
          const serverEntry = join(config.serverDir, LOCAL_SERVER_ENTRY_NAME);
          const targetKey = `standalone:${config.workspaceDir}`;
          if (lastLocalTargetKey && lastLocalTargetKey !== targetKey) {
            localDocumentIds.clear();
            localIndexSyncedAt = 0;
          }
          lastLocalTargetKey = targetKey;
          return {
            kind: "standalone",
            config,
            command: process.execPath,
            args: [serverEntry, "--workspace", config.workspaceDir, "--pass-file", passFile],
            workspaceDir: config.workspaceDir,
            displayLocation: formatDisplayPath(config.workspaceDir, homeDir),
          };
        }
        return {
          kind: "desktop_missing",
          config,
          displayApp,
          displayLocation: `Unpaged for Mac (${displayApp})`,
        };
      }
      return makeDesktopLocalEnv(config.desktopExecutable, config, false);
    }

    const installed = await isLocalServerInstalled({ homeDir, config });
    if (!installed) {
      if (!config.preferStandalone) {
        const detected = await detectDesktopAppImpl({ homeDir, platform }).catch(() => null);
        if (detected) {
          return makeDesktopLocalEnv(detected.executable, config, true);
        }
      }
      return null;
    }
    const { passFile } = localPaths(homeDir);
    const serverEntry = join(config.serverDir, LOCAL_SERVER_ENTRY_NAME);
    const targetKey = `standalone:${config.workspaceDir}`;
    if (lastLocalTargetKey && lastLocalTargetKey !== targetKey) {
      localDocumentIds.clear();
      localIndexSyncedAt = 0;
    }
    lastLocalTargetKey = targetKey;
    return {
      kind: "standalone",
      config,
      command: process.execPath,
      args: [serverEntry, "--workspace", config.workspaceDir, "--pass-file", passFile],
      workspaceDir: config.workspaceDir,
      displayLocation: formatDisplayPath(config.workspaceDir, homeDir),
    };
  }

  function isRunnableLocalEnv(localEnv) {
    return Boolean(localEnv && (localEnv.kind === LOCAL_MODE_DESKTOP || localEnv.kind === "standalone"));
  }

  function localUnavailableMessage(localEnv) {
    if (localEnv?.kind === "desktop_missing") {
      return `Unpaged for Mac was not found at ${localEnv.displayApp}. Reinstall the Mac app or run \`npx unpaged-cli\` in a terminal to switch to browser Local files.`;
    }
    return "Local whiteboards are not set up on this computer yet. Run `npx unpaged-cli` in a terminal to enable local whiteboards (if Local files are active on your account), then try again.";
  }

  function passFailureMessage(outcome, localEnv) {
    const folder = localEnv.displayLocation;
    if (outcome.status === "denied") {
      if (outcome.reason === "unverified") {
        return `Local files need a verified email address on your Unpaged account. Your existing .unpaged files in ${folder} are untouched.`;
      }
      if (outcome.reason === "unavailable") {
        return `Local files are not active on your Unpaged account right now. Your existing .unpaged files in ${folder} are untouched.`;
      }
      return `Local files are not set up on the Unpaged server right now. Your existing .unpaged files in ${folder} are untouched.`;
    }
    if (outcome.status === "auth_required") {
      return `Your Unpaged sign-in or 12-hour local pass has expired. Run \`npx unpaged-cli\` in a terminal to sign in and refresh it, then try again. Your existing .unpaged files in ${folder} are untouched.`;
    }
    return `Your 12-hour offline pass for local whiteboards has expired and Unpaged could not be reached online. Reconnect and try again (or run \`npx unpaged-cli\`). Your existing .unpaged files in ${folder} are untouched.`;
  }

  async function ensurePassForLocalCall(localEnv) {
    if (localEnv.kind === LOCAL_MODE_DESKTOP) {
      // Unpaged for Mac enforces its own 30-day offline license inside the app.
      return { ok: true };
    }
    const currentNow = now();
    const onDisk = await readLocalPass({ homeDir }).catch(() => null);
    const hasValidOnDiskPass = isLocalPassValid(onDisk, currentNow);
    if (hasValidOnDiskPass && currentNow < passRefreshBackoffUntil) {
      return { ok: true };
    }
    const passOutcome = await ensureLocalPassFresh({
      homeDir,
      serverOrigin: localEnv.config.serverOrigin,
      fetchImpl,
      now,
      allowLoopback,
      ...(hasValidOnDiskPass ? { timeoutMs: passRefreshTimeoutMs } : {}),
      ...(lockTimeoutMs !== undefined ? { lockTimeoutMs } : {}),
    });
    if (passOutcome.status === "ok") {
      passRefreshBackoffUntil = passOutcome.offline ? now() + LOCAL_PASS_REFRESH_BACKOFF_MS : 0;
      return { ok: true };
    }
    return { ok: false, message: passFailureMessage(passOutcome, localEnv) };
  }

  function recordLocalIdsFromList(result) {
    const parsed = parseFirstJsonTextContent(result);
    if (!parsed || !Array.isArray(parsed.documents)) return;
    localDocumentIds.clear();
    const discovered = [];
    for (const doc of parsed.documents) {
      if (typeof doc?.id === "string" && doc.id) {
        localDocumentIds.add(doc.id);
        persistedLocalDocIds.add(doc.id);
        cloudDocumentIds.delete(doc.id);
        discovered.push(doc.id);
      }
    }
    localIndexSyncedAt = now();
    if (discovered.length > 0) {
      void recordKnownLocalDocIds(discovered, { homeDir }).catch(() => undefined);
    }
  }

  function recordCloudIdsFromReply(toolName, result, args = null) {
    if (result?.isError) return;
    if (typeof args?.documentId === "string" && args.documentId) {
      cloudDocumentIds.add(args.documentId);
      localDocumentIds.delete(args.documentId);
    }
    const parsed = parseFirstJsonTextContent(result);
    if (!parsed) return;
    if (toolName === "document_create" && typeof parsed.id === "string" && parsed.id) {
      cloudDocumentIds.add(parsed.id);
      localDocumentIds.delete(parsed.id);
    } else if (toolName === "document_list" && Array.isArray(parsed.documents)) {
      for (const doc of parsed.documents) {
        if (typeof doc?.id === "string" && doc.id) {
          cloudDocumentIds.add(doc.id);
          localDocumentIds.delete(doc.id);
        }
      }
    }
  }

  async function isDesktopAppRunning(localEnv) {
    const expectedKey =
      localEnv?.command && Array.isArray(localEnv?.args)
        ? JSON.stringify([localEnv.command, ...localEnv.args])
        : null;
    if (localChild.isRunning() && (!expectedKey || localChild.getRunningKey() === expectedKey)) {
      return true;
    }
    return isDesktopSocketPresentImpl({ homeDir, platform }).catch(() => false);
  }

  async function isLocalDocumentId(documentId, localEnv) {
    if (typeof documentId !== "string" || !documentId) return false;
    if (localDocumentIds.has(documentId)) return true;
    if (await isKnownPersistedLocalId(documentId)) {
      localDocumentIds.add(documentId);
      cloudDocumentIds.delete(documentId);
      return true;
    }
    if (!isRunnableLocalEnv(localEnv)) return false;
    if (cloudDocumentIds.has(documentId)) return false;
    const currentNow = now();
    if (currentNow < localProbeBackoffUntil) {
      return false;
    }
    if (currentNow - localIndexSyncedAt < LOCAL_INDEX_TTL_MS && localIndexSyncedAt > 0) {
      return false;
    }
    if (localEnv.kind === LOCAL_MODE_DESKTOP) {
      // Never cold-launch the Unpaged Mac desktop app just to probe an unknown
      // document ID (which may be a regular web whiteboard). Only probe if the
      // desktop helper is already connected or the app's socket has a live listener.
      if (!(await isDesktopAppRunning(localEnv))) {
        return false;
      }
    } else {
      // Standalone cache miss: only scan when an unexpired offline pass exists
      // so an expired local pass never breaks online web whiteboards.
      const onDisk = await readLocalPass({ homeDir }).catch(() => null);
      if (!isLocalPassValid(onDisk, currentNow)) {
        return false;
      }
    }
    try {
      const reply = await localChild.call(
        localEnv,
        "tools/call",
        { name: "document_list", arguments: {} },
        lastInitializeParams,
      );
      if (reply?.result && !reply.result.isError) {
        recordLocalIdsFromList(reply.result);
        localProbeBackoffUntil = 0;
        if (!localDocumentIds.has(documentId)) {
          cloudDocumentIds.add(documentId);
          return false;
        }
        return true;
      }
    } catch {
      // Back off failed/refused cache-miss probes (for example when Unpaged for
      // Mac is open on its activation screen) so subsequent web calls do not
      // repeatedly re-spawn the desktop helper.
      localProbeBackoffUntil = now() + LOCAL_PROBE_BACKOFF_MS;
      return false;
    }
    return localDocumentIds.has(documentId);
  }

  async function invokeLocalTool(message, localEnv, toolName, toolArgs) {
    const passCheck = await ensurePassForLocalCall(localEnv);
    if (!passCheck.ok) {
      if (hasId(message)) {
        await emit(makeToolErrorResult(message.id, passCheck.message));
      }
      return;
    }

    let reply;
    try {
      reply = await localChild.call(
        localEnv,
        "tools/call",
        { name: toolName, arguments: toolArgs },
        lastInitializeParams,
      );
    } catch (error) {
      if (hasId(message)) {
        const text = error?.directUserMessage
          ? error.message
          : `Local whiteboards helper failed: ${error?.message ?? "unknown error"}`;
        await emit(makeToolErrorResult(message.id, text));
      }
      return;
    }

    if (!hasId(message)) return;
    if (reply?.error) {
      await emit(makeJsonRpcError(message.id, reply.error.code ?? -32000, reply.error.message ?? "Local tool error"));
      return;
    }

    let result = reply?.result ?? { content: [] };
    if (!result.isError) {
      localProbeBackoffUntil = 0;
      const extraMeta =
        localEnv.kind === LOCAL_MODE_DESKTOP
          ? { local: true, host: "desktop", app: localEnv.displayApp }
          : { local: true, folder: localEnv.workspaceDir };
      if (toolName === "document_create") {
        const parsed = parseFirstJsonTextContent(result);
        if (typeof parsed?.id === "string" && parsed.id) {
          localDocumentIds.add(parsed.id);
          persistedLocalDocIds.add(parsed.id);
          cloudDocumentIds.delete(parsed.id);
          await recordKnownLocalDocIds([parsed.id], { homeDir }).catch(() => undefined);
        }
        result = enrichLocalJsonResult(result, extraMeta);
      } else if (toolName === "document_list") {
        recordLocalIdsFromList(result);
        result = enrichLocalJsonResult(result, extraMeta);
      } else if (toolName === "document_delete" && typeof toolArgs?.documentId === "string") {
        localDocumentIds.delete(toolArgs.documentId);
        persistedLocalDocIds.delete(toolArgs.documentId);
        await removeKnownLocalDocId(toolArgs.documentId, { homeDir }).catch(() => undefined);
        result = enrichLocalJsonResult(result, { local: true });
      } else {
        result = enrichLocalJsonResult(result, { local: true });
      }
    }

    await emit({ jsonrpc: "2.0", id: message.id, result });
    if (!result.isError && servedLazyDesktopTools && localChild.isRunning()) {
      servedLazyDesktopTools = false;
      await emit({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    }
  }

  function resetRemoteSession() {
    sessionId = null;
    sessionClientId = null;
    remoteInitialized = false;
  }

  async function postHttp({ url, accessToken, payload, currentSessionId, timeoutMs = requestTimeoutMs }) {
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (currentSessionId) {
      headers["Mcp-Session-Id"] = currentSessionId;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const responseSessionId = response.headers.get("mcp-session-id") || null;
      const contentType = (response.headers.get("content-type") || "").toLowerCase();

      if (response.status === 202 || response.status === 204) {
        await response.body?.cancel?.().catch(() => undefined);
        return { status: response.status, sessionId: responseSessionId, messages: [] };
      }

      if (!response.ok) {
        let errorText = "";
        try {
          errorText = await response.text();
        } catch {
          errorText = "";
        }
        return {
          status: response.status,
          sessionId: responseSessionId,
          messages: [],
          errorText: errorText.slice(0, 500),
        };
      }

      const messages = [];
      if (contentType.includes("text/event-stream")) {
        if (response.body) {
          await readSseJsonRpcMessages(response.body, async (msg) => {
            messages.push(msg);
          });
        } else {
          await readSseJsonRpcMessages(await response.text(), async (msg) => {
            messages.push(msg);
          });
        }
      } else {
        const text = await response.text();
        if (text.trim()) {
          const parsed = JSON.parse(text);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (isPlainObject(item)) messages.push(item);
            }
          } else if (isPlainObject(parsed)) {
            messages.push(parsed);
          }
        }
      }

      return { status: response.status, sessionId: responseSessionId, messages };
    } finally {
      clearTimeout(timer);
    }
  }

  async function sendAuthorized(payload, { useSessionId = true } = {}) {
    const authOpts = {
      homeDir,
      fetchImpl,
      now,
      allowLoopback,
      ...(lockTimeoutMs !== undefined ? { lockTimeoutMs } : {}),
    };
    let authResult = await ensureFreshAuth(authOpts);
    if (authResult.status === "missing" || authResult.status === "expired") {
      return { kind: "auth_required", reason: authResult.status };
    }
    if (authResult.status === "transient_error") {
      return { kind: "transient_error", reason: authResult.reason };
    }

    let url = resolveMcpUrl(authResult.auth.serverOrigin, mcpUrl, allowLoopback);
    let response;
    try {
      response = await postHttp({
        url,
        accessToken: authResult.auth.accessToken,
        payload,
        currentSessionId: useSessionId ? sessionId : null,
      });
    } catch (error) {
      return {
        kind: "transient_error",
        reason: error?.name === "AbortError" ? "request_timeout" : "network_error",
      };
    }

    // 401 happens in requireBearerAuth BEFORE the MCP handler executes the tool,
    // so retrying once after a locked refresh is safe.
    if (response.status === 401) {
      authResult = await ensureFreshAuth({
        ...authOpts,
        forceRefresh: true,
        failedAccessToken: authResult.auth.accessToken,
      });
      if (authResult.status === "missing" || authResult.status === "expired") {
        return { kind: "auth_required", reason: authResult.status };
      }
      if (authResult.status === "transient_error") {
        return { kind: "transient_error", reason: authResult.reason };
      }

      url = resolveMcpUrl(authResult.auth.serverOrigin, mcpUrl, allowLoopback);
      try {
        response = await postHttp({
          url,
          accessToken: authResult.auth.accessToken,
          payload,
          currentSessionId: useSessionId ? sessionId : null,
        });
      } catch (error) {
        return {
          kind: "transient_error",
          reason: error?.name === "AbortError" ? "request_timeout" : "network_error",
        };
      }
      if (response.status === 401) {
        return { kind: "auth_required", reason: "rejected_after_refresh" };
      }
    }

    return { kind: "http", response, clientId: authResult.auth.clientId };
  }

  async function ensureRemoteSession() {
    // If the user logged in again (possibly under a different Unpaged account),
    // drop the old session so we never send a stale session id to the server.
    if (remoteInitialized && sessionId) {
      const peek = await ensureFreshAuth({
        homeDir,
        fetchImpl,
        now,
        allowLoopback,
        ...(lockTimeoutMs !== undefined ? { lockTimeoutMs } : {}),
      });
      if (peek.status === "missing" || peek.status === "expired") {
        resetRemoteSession();
        return { kind: "auth_required", reason: peek.status };
      }
      if (peek.status === "transient_error") {
        return { kind: "transient_error", reason: peek.reason };
      }
      if (sessionClientId && peek.auth.clientId !== sessionClientId) {
        resetRemoteSession();
      } else {
        return { kind: "ok" };
      }
    }
    if (reinitPromise) {
      return reinitPromise;
    }

    reinitPromise = (async () => {
      const initParams = lastInitializeParams ?? {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.at(-1),
        capabilities: {},
        clientInfo: { name: "unpaged-cli", version: BRIDGE_VERSION },
      };

      const initResult = await sendAuthorized(
        {
          jsonrpc: "2.0",
          id: "unpaged-bridge-init",
          method: "initialize",
          params: initParams,
        },
        { useSessionId: false },
      );

      if (initResult.kind !== "http") {
        return initResult;
      }
      if (initResult.response.status < 200 || initResult.response.status >= 300) {
        return { kind: "transient_error", reason: `init_http_${initResult.response.status}` };
      }

      const serverInitMessage = initResult.response.messages.find((m) => m.id === "unpaged-bridge-init");
      if (serverInitMessage?.error) {
        return { kind: "transient_error", reason: "init_rejected" };
      }

      sessionId = initResult.response.sessionId;
      sessionClientId = initResult.clientId;
      remoteInitialized = true;

      // Best-effort notifications/initialized so the remote transport transitions cleanly.
      await sendAuthorized(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { useSessionId: true },
      );

      return { kind: "ok", initResultMessage: serverInitMessage ?? null };
    })();

    try {
      return await reinitPromise;
    } finally {
      reinitPromise = null;
    }
  }

  function decorateInitializeResult(result, localEnv = null) {
    const base = isPlainObject(result) ? { ...result } : {};
    const capabilities = isPlainObject(base.capabilities) ? { ...base.capabilities } : {};
    const toolsCap = isPlainObject(capabilities.tools) ? { ...capabilities.tools } : {};
    capabilities.tools = { ...toolsCap, listChanged: true };
    const decorated = { ...base, capabilities };
    if (isRunnableLocalEnv(localEnv)) {
      const existingInstructions = typeof decorated.instructions === "string" ? decorated.instructions : "";
      decorated.instructions = `${existingInstructions}${localInstructionsSuffix(localEnv)}`.trim();
    }
    return decorated;
  }

  function standbyInitializeResult(params, localEnv = null) {
    const requestedVersion = params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
      ? requestedVersion
      : SUPPORTED_PROTOCOL_VERSIONS.at(-1);
    const instructions = isRunnableLocalEnv(localEnv)
      ? `${STANDBY_INSTRUCTIONS}${localInstructionsSuffix(localEnv)}`
      : STANDBY_INSTRUCTIONS;
    return {
      protocolVersion,
      capabilities: {
        tools: { listChanged: true },
        resources: {},
      },
      serverInfo: {
        name: "unpaged-bridge",
        version: BRIDGE_VERSION,
      },
      instructions,
    };
  }

  async function replyAuthRequired(message) {
    if (!hasId(message)) return;
    if (message.method === "tools/call") {
      await emit(makeToolErrorResult(message.id, LOGIN_REQUIRED_MESSAGE));
      return;
    }
    await emit(makeJsonRpcError(message.id, -32001, LOGIN_REQUIRED_MESSAGE));
  }

  async function replyTransientError(message, reason) {
    if (!hasId(message)) return;
    const text = `Could not reach Unpaged (${reason}). Check your network connection and try again.`;
    if (message.method === "tools/call") {
      await emit(makeToolErrorResult(message.id, text));
      return;
    }
    await emit(makeJsonRpcError(message.id, -32000, text));
  }

  async function forwardWithSessionRetry(message, transformOutMessage = null) {
    const sessionState = await ensureRemoteSession();
    if (sessionState.kind === "auth_required") {
      await replyAuthRequired(message);
      return;
    }
    if (sessionState.kind !== "ok") {
      await replyTransientError(message, sessionState.reason);
      return;
    }
    if (standbyMode) {
      standbyMode = false;
      if (message.method !== "tools/list") {
        await emit({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      }
    }

    const usedSessionId = sessionId;
    let sent = await sendAuthorized(message, { useSessionId: true });
    if (sent.kind === "auth_required") {
      resetRemoteSession();
      await replyAuthRequired(message);
      return;
    }
    if (sent.kind !== "http") {
      await replyTransientError(message, sent.reason);
      return;
    }

    // 404 Session unavailable (or 403 session ownership mismatch after re-login)
    // rejects BEFORE running the tool handler; re-initialize once and replay safely.
    if (sent.response.status === 404 || (sent.response.status === 403 && usedSessionId)) {
      if (sessionId === usedSessionId) {
        resetRemoteSession();
      }
      const reinit = await ensureRemoteSession();
      if (reinit.kind === "auth_required") {
        await replyAuthRequired(message);
        return;
      }
      if (reinit.kind !== "ok") {
        await replyTransientError(message, reinit.reason);
        return;
      }
      sent = await sendAuthorized(message, { useSessionId: true });
      if (sent.kind === "auth_required") {
        resetRemoteSession();
        await replyAuthRequired(message);
        return;
      }
      if (sent.kind !== "http") {
        await replyTransientError(message, sent.reason);
        return;
      }
    }

    if (sent.response.sessionId) {
      sessionId = sent.response.sessionId;
    }

    if (sent.response.status < 200 || sent.response.status >= 300) {
      await replyTransientError(message, `http_${sent.response.status}`);
      return;
    }

    for (const outMessage of sent.response.messages) {
      if (
        message.method === "tools/call" &&
        outMessage.id === message.id &&
        isPlainObject(outMessage.result)
      ) {
        recordCloudIdsFromReply(message.params?.name, outMessage.result, message.params?.arguments);
      } else if (
        message.method === "resources/read" &&
        outMessage.id === message.id &&
        isPlainObject(outMessage.result)
      ) {
        const readDocId = extractDocumentIdFromResourceUri(message.params?.uri);
        if (readDocId) {
          cloudDocumentIds.add(readDocId);
          localDocumentIds.delete(readDocId);
        }
      }
      const finalMessage = transformOutMessage ? transformOutMessage(outMessage) : outMessage;
      await emit(finalMessage);
    }
  }

  async function handleMessage(message) {
    if (!isPlainObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      if (hasId(message)) {
        await emit(makeJsonRpcError(message.id, -32600, "Invalid Request"));
      }
      return;
    }

    const { method, id, params } = message;

    if (method === "ping") {
      if (hasId(message)) {
        await emit({ jsonrpc: "2.0", id, result: {} });
      }
      return;
    }

    if (method === "initialize") {
      lastInitializeParams = isPlainObject(params) ? params : {};
      resetRemoteSession();
      const localEnv = await getActiveLocalEnv();

      const sent = await sendAuthorized(message, { useSessionId: false });
      if (sent.kind === "http" && sent.response.status >= 200 && sent.response.status < 300) {
        sessionId = sent.response.sessionId;
        sessionClientId = sent.clientId;
        remoteInitialized = true;
        standbyMode = false;
        const reply = sent.response.messages.find((m) => m.id === id);
        if (reply && isPlainObject(reply.result)) {
          await emit({ ...reply, result: decorateInitializeResult(reply.result, localEnv) });
          for (const extra of sent.response.messages) {
            if (extra !== reply) await emit(extra);
          }
          return;
        }
        for (const outMessage of sent.response.messages) {
          await emit(outMessage);
        }
        return;
      }

      if (sent.kind === "auth_required") {
        standbyMode = true;
        if (hasId(message)) {
          await emit({ jsonrpc: "2.0", id, result: standbyInitializeResult(params, localEnv) });
        }
        return;
      }

      // Transient network error on startup: stay alive in standby rather than
      // crashing the agent's stdio server, and surface connectivity on tool calls
      // (while keeping offline local whiteboards ready if a valid local pass exists).
      standbyMode = true;
      if (hasId(message)) {
        await emit({ jsonrpc: "2.0", id, result: standbyInitializeResult(params, localEnv) });
      }
      return;
    }

    if (method === "notifications/initialized") {
      if (remoteInitialized && sessionId) {
        await sendAuthorized(message, { useSessionId: true }).catch(() => undefined);
      }
      return;
    }

    if (method === "tools/list") {
      const localEnv = await getActiveLocalEnv();
      const loadOfflineLocalTools = async () => {
        if (!isRunnableLocalEnv(localEnv)) return null;
        if (localEnv.kind === LOCAL_MODE_DESKTOP) {
          // Never cold-launch Unpaged for Mac during signed-out or offline
          // session-start tools/list. Query live tools only if the app is
          // already running; otherwise return static local entry-point schemas
          // so the Mac app starts lazily on the first explicit `local: true` create.
          if (!(await isDesktopAppRunning(localEnv))) {
            servedLazyDesktopTools = true;
            return offlineDesktopLazyTools(localEnv.displayLocation);
          }
          try {
            const localReply = await localChild.call(localEnv, "tools/list", {}, lastInitializeParams);
            if (Array.isArray(localReply?.result?.tools)) {
              servedLazyDesktopTools = false;
              return augmentToolsForLocal(localReply.result.tools, localEnv.displayLocation, { isDesktop: true });
            }
            servedLazyDesktopTools = true;
            return offlineDesktopLazyTools(localEnv.displayLocation);
          } catch {
            servedLazyDesktopTools = true;
            return offlineDesktopLazyTools(localEnv.displayLocation);
          }
        }
        const onDiskPass = await readLocalPass({ homeDir }).catch(() => null);
        if (!isLocalPassValid(onDiskPass, now())) return null;
        try {
          const localReply = await localChild.call(localEnv, "tools/list", {}, lastInitializeParams);
          return Array.isArray(localReply?.result?.tools)
            ? augmentToolsForLocal(localReply.result.tools, localEnv.displayLocation, { isDesktop: false })
            : null;
        } catch {
          return null;
        }
      };
      const sessionState = await ensureRemoteSession();
      if (sessionState.kind === "auth_required") {
        standbyMode = true;
        const localTools = await loadOfflineLocalTools();
        if (hasId(message)) {
          await emit({
            jsonrpc: "2.0",
            id,
            result: { tools: localTools ? [STANDBY_LOGIN_TOOL, ...localTools] : [STANDBY_LOGIN_TOOL] },
          });
        }
        return;
      }
      if (sessionState.kind !== "ok") {
        // Offline resilience: if Unpaged cloud cannot be reached but local mode
        // is ready (Mac desktop app or valid 12-hour offline pass), serve the
        // local tool list so local .unpaged files keep working completely offline.
        const localTools = await loadOfflineLocalTools();
        if (localTools) {
          if (hasId(message)) {
            await emit({ jsonrpc: "2.0", id, result: { tools: localTools } });
          }
          return;
        }
        await replyTransientError(message, sessionState.reason);
        return;
      }
      standbyMode = false;
      servedLazyDesktopTools = false;
      if (!isRunnableLocalEnv(localEnv)) {
        await forwardWithSessionRetry(message);
        return;
      }
      await forwardWithSessionRetry(message, (outMessage) => {
        if (outMessage.id === id && isPlainObject(outMessage.result) && Array.isArray(outMessage.result.tools)) {
          return {
            ...outMessage,
            result: {
              ...outMessage.result,
              tools: augmentToolsForLocal(outMessage.result.tools, localEnv.displayLocation, {
                isDesktop: localEnv.kind === LOCAL_MODE_DESKTOP,
              }),
            },
          };
        }
        return outMessage;
      });
      return;
    }

    if (method === "tools/call") {
      const toolName = typeof params?.name === "string" ? params.name : "";
      const rawArgs = isPlainObject(params?.arguments) ? params.arguments : {};

      if (toolName === STANDBY_LOGIN_TOOL.name) {
        const sessionState = await ensureRemoteSession();
        if (sessionState.kind === "auth_required") {
          await replyAuthRequired(message);
          return;
        }
        if (sessionState.kind !== "ok") {
          await replyTransientError(message, sessionState.reason);
          return;
        }
        const wasStandby = standbyMode;
        standbyMode = false;
        passRefreshBackoffUntil = 0;
        if (wasStandby) {
          await emit({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        }
        if (hasId(message)) {
          await emit({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: "Signed in to Unpaged. All Unpaged tools are now available.",
                },
              ],
            },
          });
        }
        return;
      }

      // 1. Explicit `local: true` on document_create / document_list: never leak to cloud.
      if (toolName === "document_create" && rawArgs.local === true) {
        const localEnv = await getActiveLocalEnv();
        if (!isRunnableLocalEnv(localEnv)) {
          if (hasId(message)) {
            await emit(makeToolErrorResult(id, localUnavailableMessage(localEnv)));
          }
          return;
        }
        const localArgs = { title: rawArgs.title };
        if (rawArgs.canvasWidth !== undefined) localArgs.canvasWidth = rawArgs.canvasWidth;
        if (rawArgs.canvasHeight !== undefined) localArgs.canvasHeight = rawArgs.canvasHeight;
        await invokeLocalTool(message, localEnv, "document_create", localArgs);
        return;
      }

      if (toolName === "document_list" && rawArgs.local === true) {
        const localEnv = await getActiveLocalEnv();
        if (!isRunnableLocalEnv(localEnv)) {
          if (hasId(message)) {
            await emit(makeToolErrorResult(id, localUnavailableMessage(localEnv)));
          }
          return;
        }
        if (localEnv.kind === LOCAL_MODE_DESKTOP && !(await isDesktopAppRunning(localEnv))) {
          if (hasId(message)) {
            await emit(
              makeToolErrorResult(
                id,
                `Unpaged for Mac (${localEnv.displayApp}) is not open, so local whiteboards were not listed. Open Unpaged for Mac to list local .unpaged files, or omit \`local\` to list online whiteboards.`,
              ),
            );
          }
          return;
        }
        await invokeLocalTool(message, localEnv, "document_list", {});
        return;
      }

      // Strip explicit `local: false` before forwarding to cloud so strict schemas accept it.
      let forwardMessage = message;
      if ((toolName === "document_create" || toolName === "document_list") && Object.hasOwn(rawArgs, "local")) {
        const cleanedArgs = { ...rawArgs };
        delete cleanedArgs.local;
        forwardMessage = {
          ...message,
          params: { ...params, arguments: cleanedArgs },
        };
      }

      // 2. image_import with `fileName` is strictly local-only.
      if (toolName === "image_import" && rawArgs.fileName !== undefined) {
        const localEnv = await getActiveLocalEnv();
        if (!isRunnableLocalEnv(localEnv)) {
          if (hasId(message)) {
            await emit(makeToolErrorResult(id, localUnavailableMessage(localEnv)));
          }
          return;
        }
        const docId = typeof rawArgs.documentId === "string" ? rawArgs.documentId : "";
        if (!(await isLocalDocumentId(docId, localEnv))) {
          if (hasId(message)) {
            await emit(
              makeToolErrorResult(
                id,
                "`fileName` only applies to local whiteboards; pass `url` to import an image into an online whiteboard.",
              ),
            );
          }
          return;
        }
        await invokeLocalTool(message, localEnv, "image_import", {
          documentId: docId,
          fileName: rawArgs.fileName,
        });
        return;
      }

      // 3. Any tool call carrying a documentId belonging to a local whiteboard routes strictly offline or hard-blocks.
      const documentId = typeof rawArgs.documentId === "string" ? rawArgs.documentId : null;
      if (documentId) {
        const localEnv = await getActiveLocalEnv();
        if (await isLocalDocumentId(documentId, localEnv)) {
          if (!isRunnableLocalEnv(localEnv)) {
            if (hasId(message)) {
              await emit(makeToolErrorResult(id, localUnavailableMessage(localEnv)));
            }
            return;
          }
          if (!LOCAL_CAPABLE_DOC_TOOLS.has(toolName)) {
            if (hasId(message)) {
              await emit(
                makeToolErrorResult(
                  id,
                  `\`${toolName}\` is only available for online Unpaged whiteboards, not local .unpaged files. Your local file in ${localEnv.displayLocation} stays completely offline.`,
                ),
              );
            }
            return;
          }
          if (toolName === "image_import" && rawArgs.url !== undefined) {
            if (hasId(message)) {
              await emit(
                makeToolErrorResult(
                  id,
                  `Local whiteboards stay offline and cannot import web URLs. Place the picture file in ${localEnv.displayLocation} and call \`image_import\` with \`fileName\` instead.`,
                ),
              );
            }
            return;
          }
          await invokeLocalTool(message, localEnv, toolName, rawArgs);
          return;
        }
      }

      await forwardWithSessionRetry(forwardMessage);
      return;
    }

    if (method === "resources/read") {
      const docId = extractDocumentIdFromResourceUri(params?.uri);
      if (docId) {
        const localEnv = await getActiveLocalEnv();
        if (await isLocalDocumentId(docId, localEnv)) {
          if (!isRunnableLocalEnv(localEnv)) {
            if (hasId(message)) {
              await emit(makeJsonRpcError(id, -32001, localUnavailableMessage(localEnv)));
            }
            return;
          }
          const passCheck = await ensurePassForLocalCall(localEnv);
          if (!passCheck.ok) {
            if (hasId(message)) {
              await emit(makeJsonRpcError(id, -32001, passCheck.message));
            }
            return;
          }
          try {
            const reply = await localChild.call(localEnv, "resources/read", params, lastInitializeParams);
            if (hasId(message)) {
              if (reply?.error) {
                await emit(makeJsonRpcError(id, reply.error.code ?? -32000, reply.error.message ?? "Local resource error"));
              } else {
                await emit({ jsonrpc: "2.0", id, result: reply?.result ?? { contents: [] } });
              }
            }
          } catch (error) {
            if (hasId(message)) {
              const text = error?.directUserMessage
                ? error.message
                : `Local whiteboards helper failed: ${error?.message ?? "unknown error"}`;
              await emit(makeJsonRpcError(id, -32000, text));
            }
          }
          return;
        }
      }
    }

    if (standbyMode && (method === "resources/list" || method === "prompts/list")) {
      const sessionState = await ensureRemoteSession();
      if (sessionState.kind === "auth_required") {
        if (hasId(message)) {
          const key = method === "resources/list" ? "resources" : "prompts";
          await emit({ jsonrpc: "2.0", id, result: { [key]: [] } });
        }
        return;
      }
      if (sessionState.kind === "ok") {
        standbyMode = false;
        await emit({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      }
    }

    await forwardWithSessionRetry(message);
  }

  async function shutdown() {
    await localChild.stop().catch(() => undefined);
    if (!remoteInitialized || !sessionId) return;
    const currentSessionId = sessionId;
    sessionId = null;
    remoteInitialized = false;

    // Never refresh or rotate the shared refresh token during EOF shutdown:
    // the client may send SIGTERM immediately after closing stdin, and an
    // interrupted rotation would invalidate ~/.unpaged/auth.json for every
    // other agent. Send the best-effort DELETE only if the stored access token
    // is already fresh.
    try {
      const record = await readAuthRecord({ homeDir, allowLoopback });
      if (!record?.accessToken || record.expiresAt <= now() + SHUTDOWN_MIN_TOKEN_TTL_MS) {
        return;
      }
      const url = resolveMcpUrl(record.serverOrigin, mcpUrl, allowLoopback);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), SHUTDOWN_DELETE_TIMEOUT_MS);
      try {
        await fetchImpl(url, {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${record.accessToken}`,
            "Mcp-Session-Id": currentSessionId,
          },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Best-effort remote session cleanup on stdio EOF.
    }
  }

  return {
    handleMessage,
    shutdown,
    replyTransientError,
    getState: () => ({
      sessionId,
      remoteInitialized,
      standbyMode,
      localChildRunning: localChild.isRunning(),
      localDocumentCount: localDocumentIds.size,
    }),
  };
}

/**
 * Runs the newline-delimited JSON-RPC stdio server loop. Serializes writes to
 * stdout so interleaved responses never corrupt JSON lines, sequences
 * `initialize`, and dispatches subsequent requests concurrently with per-request
 * error isolation so a transient lock or transport failure never kills the bridge.
 */
export async function serveStdio({
  input = process.stdin,
  output = process.stdout,
  homeDir = homedir(),
  mcpUrl = null,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  allowLoopback = false,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  passRefreshTimeoutMs = LOCAL_PASS_BEST_EFFORT_TIMEOUT_MS,
  lockTimeoutMs = undefined,
  platform = process.platform,
  detectDesktopAppImpl = detectDesktopApp,
  isDesktopSocketPresentImpl = isDesktopAppSocketPresent,
} = {}) {
  let writeChain = Promise.resolve();
  const emit = (message) => {
    if (message === null || message === undefined) return Promise.resolve();
    const line = `${JSON.stringify(message)}\n`;
    writeChain = writeChain.then(
      () =>
        new Promise((resolve, reject) => {
          output.write(line, (error) => (error ? reject(error) : resolve()));
        }),
    );
    return writeChain;
  };

  const bridge = createMcpBridge({
    homeDir,
    mcpUrl,
    fetchImpl,
    now,
    allowLoopback,
    requestTimeoutMs,
    passRefreshTimeoutMs,
    lockTimeoutMs,
    platform,
    detectDesktopAppImpl,
    isDesktopSocketPresentImpl,
    emit,
  });

  const inFlight = new Set();
  let initGate = Promise.resolve();

  const dispatchMessage = (parsed) => {
    const isInit = isPlainObject(parsed) && parsed.method === "initialize";
    const isPing = isPlainObject(parsed) && parsed.method === "ping";
    const run = async () => {
      try {
        if (!isInit && !isPing) {
          await initGate;
        }
        await bridge.handleMessage(parsed);
      } catch (error) {
        await bridge
          .replyTransientError(parsed, error?.message || "bridge_dispatch_error")
          .catch(() => undefined);
      }
    };

    const task = isInit ? (initGate = initGate.then(run)) : run();
    inFlight.add(task);
    task.finally(() => {
      inFlight.delete(task);
    });
  };

  let buffered = Buffer.alloc(0);
  let discarding = false;

  try {
    for await (const chunk of input) {
      let bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      while (bytes.length > 0) {
        const nl = bytes.indexOf(10);
        const part = nl < 0 ? bytes : bytes.subarray(0, nl);
        if (discarding || buffered.length + part.length > MAX_STDIN_MESSAGE_BYTES) {
          if (!discarding) {
            buffered = Buffer.alloc(0);
            await emit(makeJsonRpcError(null, -32600, "Message exceeds size limit"));
          }
          discarding = nl < 0;
          if (nl < 0) break;
          bytes = bytes.subarray(nl + 1);
          continue;
        }
        buffered = Buffer.concat([buffered, part]);
        if (nl < 0) break;
        bytes = bytes.subarray(nl + 1);

        const trimmed = buffered.toString("utf8").trim();
        buffered = Buffer.alloc(0);
        if (!trimmed) continue;

        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          await emit(makeJsonRpcError(null, -32700, "Parse error"));
          continue;
        }
        dispatchMessage(parsed);
      }
    }
  } finally {
    if (inFlight.size > 0) {
      let drainTimer = null;
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise((resolve) => {
          drainTimer = setTimeout(resolve, SHUTDOWN_DRAIN_TIMEOUT_MS);
          if (typeof drainTimer.unref === "function") drainTimer.unref();
        }),
      ]);
      if (drainTimer) clearTimeout(drainTimer);
    }
    await bridge.shutdown();
    await writeChain.catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const proxyEnv = buildProxyReexecEnv();
  if (proxyEnv) {
    await reexecWithEnv(proxyEnv, { label: "unpaged-mcp-bridge" });
  } else {
    process.umask?.(0o077);
    try {
      await serveStdio();
    } catch {
      process.stderr.write("unpaged-mcp-bridge: fatal transport error\n");
      process.exitCode = 1;
    }
  }
}
