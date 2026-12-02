// Local loopback HTTP server for the GitHub Copilot desktop Unpaged side panel.
// Binds strictly to 127.0.0.1 on an ephemeral port, requires a per-session
// 256-bit secret token on every route (failing closed with 401), enforces a
// strict same-origin CSP with no-referrer, and delegates every state read and
// action directly to the in-process Copilot session controller. Holds zero
// Unpaged OAuth tokens or listener secrets.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDocumentId } from "../../monitors/listen-core.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ASSET_DIR = join(__dirname, "panel");
const BIND_HOST = "127.0.0.1";
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const PANEL_CSP =
  "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'";
const FORBIDDEN_UPDATE_PARAMS = ["url", "command", "cmd", "args", "argv", "target", "package"];

function summarizeUnrevokedStops(stopResults) {
  const entries = [];
  for (const item of stopResults) {
    if (!item || !Array.isArray(item.left) || item.left.length === 0) continue;
    entries.push({
      documentId: item.documentId || null,
      title: item.title || item.documentId || "canvas",
      keyIds: item.left,
      denied: Array.isArray(item.denied) ? item.denied : [],
    });
  }
  if (entries.length === 0) return { unrevoked: [], warning: null };
  const parts = entries.map((entry) => {
    const denied = entry.denied.length > 0;
    const action = denied
      ? "permission rules deny revoking it; revoke it in Unpaged or lift that rule"
      : `ask Copilot to stop listening to ${entry.title} or revoke it in Unpaged`;
    return `${entry.title}: listener stopped, but key ${entry.keyIds.join(", ")} is still live (${action}).`;
  });
  return { unrevoked: entries, warning: parts.join(" ") };
}

function sendJson(res, status, payload, { closeAfter = false, req = null } = {}) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
  if (closeAfter) {
    headers.Connection = "close";
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload), () => {
    if (closeAfter && req && !req.destroyed) {
      req.destroy();
    }
  });
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolvePromise, rejectPromise) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        const err = new Error("Payload Too Large");
        err.status = 413;
        rejectPromise(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const err = new Error("JSON object body required");
          err.status = 400;
          rejectPromise(err);
          return;
        }
        resolvePromise(parsed);
      } catch {
        const err = new Error("Invalid JSON");
        err.status = 400;
        rejectPromise(err);
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });
  });
}

export function injectAssetTokenParams(html, tokenParam) {
  if (typeof html !== "string" || !tokenParam) return html;
  const query = `token=${encodeURIComponent(tokenParam)}`;
  return html.replace(/\b(href|src)=(["'])(\/[^"'\s>]*)\2/g, (full, attr, quote, path) => {
    if (path.startsWith("//")) return full;
    const [beforeHash, ...hashParts] = path.split("#");
    const hash = hashParts.length > 0 ? `#${hashParts.join("#")}` : "";
    const sep = beforeHash.includes("?") ? "&" : "?";
    return `${attr}=${quote}${beforeHash}${sep}${query}${hash}${quote}`;
  });
}

export function createCopilotPanelServer({
  controller,
  token = randomBytes(32).toString("hex"),
  port = 0,
  assetDir = DEFAULT_ASSET_DIR,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
} = {}) {
  if (!controller || typeof controller.getPanelSnapshot !== "function") {
    throw new Error("invalid_copilot_panel_controller");
  }

  const panelHtml = readFileSync(join(assetDir, "panel.html"), "utf8");
  const panelCss = readFileSync(join(assetDir, "panel.css"), "utf8");
  const panelJs = readFileSync(join(assetDir, "panel.js"), "utf8");

  const staticPages = new Map([
    ["/", { body: panelHtml, contentType: "text/html; charset=utf-8", isHtml: true }],
    ["/index.html", { body: panelHtml, contentType: "text/html; charset=utf-8", isHtml: true }],
    ["/panel.css", { body: panelCss, contentType: "text/css; charset=utf-8", isHtml: false }],
    ["/panel.js", { body: panelJs, contentType: "application/javascript; charset=utf-8", isHtml: false }],
  ]);

  const cleanToken = typeof token === "string" ? token.trim() : "";
  const expectedTokenBuf = cleanToken ? Buffer.from(cleanToken, "utf8") : null;

  function extractProvidedToken(req, url) {
    const header = req.headers["x-unpaged-token"];
    const headerToken = typeof header === "string" ? header.trim() : "";
    const queryToken = url.searchParams.get("token")?.trim() || "";
    return headerToken || queryToken;
  }

  function validateToken(req, url) {
    if (!expectedTokenBuf) return false;
    const provided = extractProvidedToken(req, url);
    if (!provided) return false;
    const providedBuf = Buffer.from(provided, "utf8");
    if (providedBuf.length !== expectedTokenBuf.length) return false;
    return timingSafeEqual(providedBuf, expectedTokenBuf);
  }

  let boundPort = null;
  let startPromise = null;
  let closed = false;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${BIND_HOST}:${boundPort || port || 80}`);

    if (!validateToken(req, url)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      if (url.pathname === "/api/status") {
        if (req.method === "HEAD") {
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          });
          res.end();
          return;
        }
        try {
          const snapshot = await controller.getPanelSnapshot();
          sendJson(res, 200, snapshot);
        } catch (error) {
          sendJson(res, 500, { error: error?.message || "Could not read Unpaged status." });
        }
        return;
      }

      const asset = staticPages.get(url.pathname);
      if (!asset) {
        res.writeHead(404, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        res.end(req.method === "HEAD" ? undefined : "Not found");
        return;
      }

      const body =
        req.method === "GET" && asset.isHtml
          ? injectAssetTokenParams(asset.body, cleanToken)
          : asset.body;
      const headers = {
        "Content-Type": asset.contentType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      };
      if (asset.isHtml) {
        headers["Content-Security-Policy"] = PANEL_CSP;
      }
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method Not Allowed" });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req, maxBodyBytes);
    } catch (error) {
      const status = error?.status || 400;
      sendJson(res, status, { error: error?.message || "Invalid request" }, { closeAfter: status === 413, req });
      return;
    }

    try {
      switch (url.pathname) {
        case "/api/plan/action": {
          const action = typeof body.action === "string" ? body.action.trim() : "";
          const documentId = isDocumentId(body.documentId) ? body.documentId : null;
          const result = await controller.runPlanAction(action, { documentId });
          const snapshot = await controller.getPanelSnapshot();
          sendJson(res, 200, { ...result, snapshot });
          return;
        }
        case "/api/listen/start": {
          const documentId = typeof body.documentId === "string" ? body.documentId.trim() : "";
          if (!isDocumentId(documentId)) {
            sendJson(res, 400, { error: "Invalid documentId" });
            return;
          }
          const title = typeof body.title === "string" ? body.title.trim() : null;
          const result = await controller.arm(documentId, title);
          const snapshot = await controller.getPanelSnapshot();
          sendJson(res, 200, { ok: true, already: Boolean(result?.already), snapshot });
          return;
        }
        case "/api/listen/stop": {
          let stopResults = [];
          if (body.all === true) {
            stopResults = await controller.stopAll();
          } else {
            const documentId = typeof body.documentId === "string" ? body.documentId.trim() : "";
            if (!isDocumentId(documentId)) {
              sendJson(res, 400, { error: "Invalid documentId" });
              return;
            }
            const resStop = await controller.stop(documentId, { dismissOnly: body.dismiss === true });
            stopResults = [{ documentId, ...resStop }];
          }
          const { unrevoked, warning } = summarizeUnrevokedStops(stopResults);
          const snapshot = await controller.getPanelSnapshot();
          sendJson(res, 200, {
            ok: true,
            ...(unrevoked.length > 0 ? { unrevoked, warning } : {}),
            snapshot,
          });
          return;
        }
        case "/api/listen/revoke": {
          const documentId = typeof body.documentId === "string" ? body.documentId.trim() : "";
          if (!isDocumentId(documentId)) {
            sendJson(res, 400, { error: "Invalid documentId" });
            return;
          }
          const result = await controller.revokeStored(documentId);
          const snapshot = await controller.getPanelSnapshot();
          if (result?.ok === false) {
            const status = Array.isArray(result.denied) && result.denied.length > 0 ? 403 : 500;
            sendJson(res, status, { ...result, snapshot });
            return;
          }
          sendJson(res, 200, { ...result, snapshot });
          return;
        }
        case "/api/architecture/action": {
          const action = typeof body.action === "string" ? body.action.trim() : "";
          try {
            const result = await controller.runArchitectureAction(action);
            const snapshot = await controller.getPanelSnapshot();
            sendJson(res, 200, { ...result, snapshot });
          } catch (error) {
            const status = error?.status || 500;
            const snapshot = await controller.getPanelSnapshot().catch(() => null);
            sendJson(res, status, {
              error: error?.message || "Could not start architecture action.",
              ...(error?.alreadyRunning ? { alreadyRunning: true } : {}),
              ...(snapshot ? { snapshot } : {}),
            });
          }
          return;
        }
        case "/api/plugin/update": {
          for (const forbidden of FORBIDDEN_UPDATE_PARAMS) {
            if (Object.hasOwn(body, forbidden)) {
              sendJson(res, 400, { error: "Unexpected parameter" });
              return;
            }
          }
          const result = await controller.triggerPluginUpdate({ force: body.force === true });
          const { status = 200, ...payload } = result || {};
          sendJson(res, status, payload);
          return;
        }
        default:
          sendJson(res, 404, { error: "Not found" });
      }
    } catch (error) {
      const status = error?.status || 500;
      sendJson(res, status, { error: error?.message || "Internal server error" });
    }
  });

  function ensureStarted() {
    if (closed) {
      return Promise.reject(new Error("panel_server_closed"));
    }
    if (boundPort !== null) {
      return Promise.resolve({
        port: boundPort,
        token: cleanToken,
        url: `http://${BIND_HOST}:${boundPort}/?token=${encodeURIComponent(cleanToken)}`,
      });
    }
    if (startPromise) return startPromise;
    startPromise = new Promise((resolvePromise, rejectPromise) => {
      const onError = (err) => {
        startPromise = null;
        rejectPromise(err);
      };
      server.once("error", onError);
      server.listen(port, BIND_HOST, () => {
        server.removeListener("error", onError);
        const addr = server.address();
        boundPort = addr && typeof addr === "object" ? addr.port : port;
        resolvePromise({
          port: boundPort,
          token: cleanToken,
          url: `http://${BIND_HOST}:${boundPort}/?token=${encodeURIComponent(cleanToken)}`,
        });
      });
    });
    return startPromise;
  }

  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    const wasListening = boundPort !== null || startPromise !== null;
    boundPort = null;
    startPromise = null;
    if (!wasListening) return Promise.resolve();
    return new Promise((resolvePromise) => {
      server.close(() => resolvePromise());
    });
  }

  return {
    server,
    token: cleanToken,
    ensureStarted,
    close,
  };
}
