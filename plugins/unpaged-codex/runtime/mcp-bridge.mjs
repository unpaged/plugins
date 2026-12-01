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

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_MCP_URL,
  buildProxyReexecEnv,
  ensureFreshAuth,
  normalizeAllowedOrigin,
  readAuthRecord,
  reexecWithEnv,
} from "./auth-store.mjs";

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
  lockTimeoutMs = undefined,
  emit = async () => {},
} = {}) {
  let sessionId = null;
  let sessionClientId = null;
  let remoteInitialized = false;
  let standbyMode = false;
  let lastInitializeParams = null;
  let reinitPromise = null;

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

  function decorateInitializeResult(result) {
    const base = isPlainObject(result) ? { ...result } : {};
    const capabilities = isPlainObject(base.capabilities) ? { ...base.capabilities } : {};
    const toolsCap = isPlainObject(capabilities.tools) ? { ...capabilities.tools } : {};
    capabilities.tools = { ...toolsCap, listChanged: true };
    return { ...base, capabilities };
  }

  function standbyInitializeResult(params) {
    const requestedVersion = params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
      ? requestedVersion
      : SUPPORTED_PROTOCOL_VERSIONS.at(-1);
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
      instructions: STANDBY_INSTRUCTIONS,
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

  async function forwardWithSessionRetry(message) {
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
      await emit(outMessage);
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

      const sent = await sendAuthorized(message, { useSessionId: false });
      if (sent.kind === "http" && sent.response.status >= 200 && sent.response.status < 300) {
        sessionId = sent.response.sessionId;
        sessionClientId = sent.clientId;
        remoteInitialized = true;
        standbyMode = false;
        const reply = sent.response.messages.find((m) => m.id === id);
        if (reply && isPlainObject(reply.result)) {
          await emit({ ...reply, result: decorateInitializeResult(reply.result) });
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
          await emit({ jsonrpc: "2.0", id, result: standbyInitializeResult(params) });
        }
        return;
      }

      // Transient network error on startup: stay alive in standby rather than
      // crashing the agent's stdio server, and surface connectivity on tool calls.
      standbyMode = true;
      if (hasId(message)) {
        await emit({ jsonrpc: "2.0", id, result: standbyInitializeResult(params) });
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
      const sessionState = await ensureRemoteSession();
      if (sessionState.kind === "auth_required") {
        standbyMode = true;
        if (hasId(message)) {
          await emit({ jsonrpc: "2.0", id, result: { tools: [STANDBY_LOGIN_TOOL] } });
        }
        return;
      }
      if (sessionState.kind !== "ok") {
        await replyTransientError(message, sessionState.reason);
        return;
      }
      standbyMode = false;
      await forwardWithSessionRetry(message);
      return;
    }

    if (method === "tools/call" && params?.name === STANDBY_LOGIN_TOOL.name) {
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
    getState: () => ({ sessionId, remoteInitialized, standbyMode }),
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
  lockTimeoutMs = undefined,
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
    lockTimeoutMs,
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
