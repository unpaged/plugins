// Lightweight read-only remote Unpaged MCP `document_get` fetcher used by
// background Auto-update (`fetchLiveCanvas`) to check the live canvas commit
// note before launching any AI worker. Fails open (`null`) when offline,
// unconfigured, or transiently unreachable, and returns tagged `unpaged_mcp`
// errors only on clear expired-auth, denied-access, or deleted-canvas answers.

import { homedir } from "node:os";
import {
  DEFAULT_MCP_URL,
  ensureFreshAuth,
  normalizeAllowedOrigin,
} from "./auth-store.mjs";
import { isDocumentId } from "./listen-core.mjs";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_TIMEOUT_MS = 10_000;
const DELETE_SESSION_TIMEOUT_MS = 1_500;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function taggedMcpError(message, code, status = null) {
  const err = new Error(message);
  err.source = "unpaged_mcp";
  if (code) err.code = code;
  if (Number.isInteger(status)) err.status = status;
  return err;
}

function resolveMcpEndpoint(serverOrigin, explicitMcpUrl, allowLoopback) {
  if (explicitMcpUrl) {
    const origin = normalizeAllowedOrigin(explicitMcpUrl, { allowLoopback });
    if (!origin) return null;
    return explicitMcpUrl;
  }
  const origin = normalizeAllowedOrigin(serverOrigin, { allowLoopback });
  return origin ? `${origin}/mcp` : DEFAULT_MCP_URL;
}

function parseSsePayloads(rawText) {
  const messages = [];
  let dataLines = [];
  const flush = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload || payload === "[DONE]") return;
    try {
      const parsed = JSON.parse(payload);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (isPlainObject(item)) messages.push(item);
        }
      } else if (isPlainObject(parsed)) {
        messages.push(parsed);
      }
    } catch {
      // Ignore malformed SSE event payload.
    }
  };
  for (const rawLine of String(rawText || "").split(/\r?\n/)) {
    if (rawLine === "") {
      flush();
      continue;
    }
    if (rawLine.startsWith(":")) continue;
    if (rawLine.startsWith("data:")) {
      const val = rawLine.slice(5);
      dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
    }
  }
  flush();
  return messages;
}

async function parseHttpRpcResponse(response) {
  const sessionId = response.headers?.get?.("mcp-session-id") || null;
  const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase();
  if (response.status === 202 || response.status === 204) {
    await response.body?.cancel?.().catch(() => {});
    return { status: response.status, sessionId, messages: [] };
  }
  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    return { status: response.status, sessionId, messages: [], errorText: errorText.slice(0, 500) };
  }
  const text = await response.text().catch(() => "");
  if (!text.trim()) {
    return { status: response.status, sessionId, messages: [] };
  }
  if (contentType.includes("text/event-stream")) {
    return { status: response.status, sessionId, messages: parseSsePayloads(text) };
  }
  try {
    const parsed = JSON.parse(text);
    const messages = Array.isArray(parsed)
      ? parsed.filter(isPlainObject)
      : isPlainObject(parsed)
        ? [parsed]
        : [];
    return { status: response.status, sessionId, messages };
  } catch {
    return { status: response.status, sessionId, messages: [] };
  }
}

function extractToolText(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  return blocks
    .map((b) => (typeof b?.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function extractDocumentFromToolResult(result) {
  if (isPlainObject(result?.structuredContent)) {
    const sc = result.structuredContent;
    if (isPlainObject(sc.document)) return sc.document;
    if (Array.isArray(sc.nodes) || typeof sc.rootNodeId === "string" || typeof sc.id === "string") {
      return sc;
    }
  }
  const text = extractToolText(result);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (isPlainObject(parsed?.document)) return parsed.document;
    if (isPlainObject(parsed) && (Array.isArray(parsed.nodes) || typeof parsed.rootNodeId === "string" || typeof parsed.id === "string")) {
      return parsed;
    }
  } catch {
    // Not valid JSON content.
  }
  return null;
}

function classifyToolError(message, httpStatus = null) {
  const text = String(message || "");
  if (httpStatus === 401 || /\b(401|unauthorized|unauthenticated|authentication required|auth expired|token expired|sign in to unpaged)\b/i.test(text)) {
    return taggedMcpError("Your Unpaged sign-in expired. Sign in to resume automatic background updates.", "auth_expired", 401);
  }
  if (httpStatus === 403 || /\b(403|forbidden|permission denied|edit access|read-only|lack[s]? access|cannot edit|cannot view)\b/i.test(text)) {
    return taggedMcpError("This Unpaged account cannot access the architecture canvas.", "access_denied", 403);
  }
  if (httpStatus === 404 || /\b(404|not found|no such document|does not exist|deleted)\b/i.test(text)) {
    return taggedMcpError("The architecture canvas was deleted or cannot be found.", "canvas_deleted", 404);
  }
  return null;
}

/**
 * Creates a `fetchLiveCanvas(documentId)` callback backed by Unpaged's
 * shared OAuth credentials under `~/.unpaged/auth.json`.
 */
export function createLiveCanvasFetcher({
  homeDir = homedir(),
  fetchImpl = globalThis.fetch,
  mcpUrl = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  allowLoopback = false,
  now = () => Date.now(),
} = {}) {
  return async function fetchLiveCanvas(documentId) {
    if (!isDocumentId(documentId) || typeof fetchImpl !== "function") {
      return null;
    }

    const authOpts = { homeDir, fetchImpl, now, allowLoopback };
    let authResult;
    try {
      authResult = await ensureFreshAuth(authOpts);
    } catch {
      return null;
    }
    if (authResult.status === "missing" || authResult.status === "transient_error") {
      return null;
    }
    if (authResult.status === "expired") {
      return {
        error: taggedMcpError("Your Unpaged sign-in expired. Sign in to resume automatic background updates.", "auth_expired", 401),
      };
    }

    let sessionId = null;
    let currentAuth = authResult.auth;

    async function postRpc(payload, { includeSession = true, reqTimeoutMs = timeoutMs } = {}) {
      const endpoint = resolveMcpEndpoint(currentAuth?.serverOrigin, mcpUrl, allowLoopback);
      if (!endpoint) return { kind: "transient" };

      const sendOnce = async (token, useSession) => {
        const headers = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        };
        if (useSession && sessionId) {
          headers["Mcp-Session-Id"] = sessionId;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), reqTimeoutMs);
        try {
          const response = await fetchImpl(endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            signal: controller.signal,
          });
          return await parseHttpRpcResponse(response);
        } finally {
          clearTimeout(timer);
        }
      };

      const usedSession = Boolean(includeSession && sessionId);
      let http;
      try {
        http = await sendOnce(currentAuth.accessToken, includeSession);
      } catch {
        return { kind: "transient" };
      }

      if (http.status === 401) {
        let refreshed;
        try {
          refreshed = await ensureFreshAuth({
            ...authOpts,
            forceRefresh: true,
            failedAccessToken: currentAuth.accessToken,
          });
        } catch {
          return { kind: "transient" };
        }
        if (refreshed.status === "missing" || refreshed.status === "transient_error") {
          return { kind: "transient" };
        }
        if (refreshed.status === "expired") {
          return { error: classifyToolError("401 unauthorized", 401) };
        }
        currentAuth = refreshed.auth;
        try {
          http = await sendOnce(currentAuth.accessToken, includeSession);
        } catch {
          return { kind: "transient" };
        }
        if (http.status === 401) {
          return { error: classifyToolError("401 unauthorized", 401) };
        }
      }

      if (http.status === 404 || (http.status === 403 && usedSession)) {
        return { kind: "session_retry" };
      }
      if (http.status < 200 || http.status >= 300) {
        return { kind: "transient" };
      }
      if (http.sessionId) {
        sessionId = http.sessionId;
      }
      return { kind: "ok", messages: http.messages };
    }

    async function initializeSession() {
      sessionId = null;
      const initRes = await postRpc(
        {
          jsonrpc: "2.0",
          id: "auto-arch-init",
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "unpaged-auto-arch", version: "1.0.0" },
          },
        },
        { includeSession: false }
      );
      if (initRes.error) return { error: initRes.error };
      if (initRes.kind !== "ok") return null;

      if (sessionId) {
        await postRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, { includeSession: true }).catch(() => {});
      }
      return { kind: "ok" };
    }

    try {
      const init = await initializeSession();
      if (!init || init.error) return init ?? null;

      const callPayload = {
        jsonrpc: "2.0",
        id: "auto-arch-doc-get",
        method: "tools/call",
        params: {
          name: "document_get",
          arguments: { documentId },
        },
      };

      let callRes = await postRpc(callPayload, { includeSession: true });
      if (callRes.kind === "session_retry") {
        const reinit = await initializeSession();
        if (!reinit || reinit.error) return reinit ?? null;
        callRes = await postRpc(callPayload, { includeSession: true });
      }
      if (callRes.error) return { error: callRes.error };
      if (callRes.kind !== "ok") return null;

      const replyMsg =
        callRes.messages.find((m) => m.id === "auto-arch-doc-get") ??
        callRes.messages.find((m) => "result" in m || "error" in m);
      if (!replyMsg || replyMsg.error) return null;

      const result = replyMsg.result;
      if (result?.isError) {
        const mapped = classifyToolError(extractToolText(result));
        return mapped ? { error: mapped } : null;
      }

      const document = extractDocumentFromToolResult(result);
      return document ? { document } : null;
    } finally {
      if (sessionId && currentAuth?.accessToken) {
        const endpoint = resolveMcpEndpoint(currentAuth?.serverOrigin, mcpUrl, allowLoopback);
        if (endpoint) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), DELETE_SESSION_TIMEOUT_MS);
          try {
            await fetchImpl(endpoint, {
              method: "DELETE",
              headers: {
                Authorization: `Bearer ${currentAuth.accessToken}`,
                "Mcp-Session-Id": sessionId,
              },
              signal: controller.signal,
            }).catch(() => {});
          } finally {
            clearTimeout(timer);
          }
        }
      }
    }
  };
}
