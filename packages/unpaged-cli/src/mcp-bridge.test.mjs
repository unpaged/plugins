import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const BRIDGE_BIN_PATH = fileURLToPath(new URL("./mcp-bridge.mjs", import.meta.url));
import {
  AUTH_REFRESH_TIMEOUT_MS,
  AUTH_SCHEMA_VERSION,
  LOCK_WAIT_TIMEOUT_MS,
  authPaths,
  readAuthRecord,
  writeAuthRecord,
} from "./auth-store.mjs";
import {
  LOCAL_MCP_PASS_PATH,
  LOCAL_MODE_DESKTOP,
  isDesktopAppSocketPresent,
  localPaths,
  readLocalPass,
  writeLocalConfig,
  writeLocalPass,
} from "./local-store.mjs";
import {
  LOGIN_REQUIRED_MESSAGE,
  STANDBY_LOGIN_TOOL,
  createMcpBridge,
  readSseJsonRpcMessages,
  serveStdio,
} from "./mcp-bridge.mjs";

async function withTempHome(fn) {
  const dir = await mkdtemp(join(tmpdir(), "unpaged-bridge-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function startMockMcpServer({ onRequest } = {}) {
  let sessionCounter = 0;
  const activeSessions = new Set();
  const requests = [];
  let validAccessToken = "access-1";
  let validRefreshToken = "refresh-1";
  let expireNextSession = false;

  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");

      if (url.pathname === "/token" && req.method === "POST") {
        const params = new URLSearchParams(bodyStr);
        if (params.get("refresh_token") === validRefreshToken) {
          validAccessToken = "access-2";
          validRefreshToken = "refresh-2";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: validAccessToken,
              refresh_token: validRefreshToken,
              expires_in: 3600,
              token_type: "bearer",
            }),
          );
          return;
        }
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }

      if (url.pathname === "/mcp") {
        const authHeader = req.headers.authorization;
        if (authHeader !== `Bearer ${validAccessToken}`) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_token" }));
          return;
        }

        const reqSessionId = req.headers["mcp-session-id"] || null;
        if (req.method === "DELETE") {
          requests.push({ method: "DELETE", sessionId: reqSessionId });
          if (reqSessionId) activeSessions.delete(reqSessionId);
          res.writeHead(200);
          res.end();
          return;
        }

        const rpc = JSON.parse(bodyStr);
        requests.push({ method: rpc.method, sessionId: reqSessionId, params: rpc.params });

        if (onRequest && onRequest(req, res, rpc, { activeSessions })) {
          return;
        }

        if (rpc.method === "initialize") {
          const newSessionId = `sess-${++sessionCounter}`;
          activeSessions.add(newSessionId);
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Mcp-Session-Id": newSessionId,
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                protocolVersion: rpc.params?.protocolVersion ?? "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "unpaged-remote", version: "1.0.0" },
              },
            }),
          );
          return;
        }

        if (expireNextSession) {
          expireNextSession = false;
          activeSessions.delete(reqSessionId);
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Session unavailable" }));
          return;
        }

        if (!reqSessionId || !activeSessions.has(reqSessionId)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Session unavailable" }));
          return;
        }

        if (rpc.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }

        if (rpc.method === "tools/list") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Mcp-Session-Id": reqSessionId,
          });
          const payload = JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: [{ name: "document_list", description: "List docs" }, { name: "node_picture", description: "Render PNG" }] },
          });
          res.write(`event: message\ndata: ${payload}\n\n`);
          res.end();
          return;
        }

        if (rpc.method === "tools/call" && rpc.params?.name === "node_picture") {
          const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Mcp-Session-Id": reqSessionId,
          });
          const frame = `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [
                { type: "text", text: "Picture of Overview" },
                { type: "image", mimeType: "image/png", data: fakePng },
              ],
            },
          })}\n\n`;
          // Split across two chunks mid-frame to test SSE buffering.
          res.write(frame.slice(0, 40));
          res.write(frame.slice(40));
          res.end();
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": reqSessionId });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [{ type: "text", text: `ok:${rpc.params?.name ?? rpc.method}` }] },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    invalidateAccessToken: (nextValid = "access-2") => {
      validAccessToken = nextValid;
    },
    revokeAll: () => {
      validAccessToken = "none";
      validRefreshToken = "none";
    },
    triggerSessionExpiryOnce: () => {
      expireNextSession = true;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe("mcp-bridge SSE parsing", () => {
  it("parses chunked multi-byte UTF-8 SSE frames", async () => {
    const message = { jsonrpc: "2.0", id: 1, result: { text: "Canvas · 📋" } };
    const raw = Buffer.from(`: keepalive\n\ndata: ${JSON.stringify(message)}\n\n`, "utf8");
    const chunks = [];
    for (let i = 0; i < raw.length; i += 3) {
      chunks.push(raw.subarray(i, i + 3));
    }
    const received = [];
    await readSseJsonRpcMessages(chunks, async (msg) => received.push(msg));
    assert.deepEqual(received, [message]);
  });
});

describe("mcp-bridge end-to-end stdio and auth lifecycle", () => {
  it("proxies initialize, SSE tools/list, binary node_picture, 401 refresh retry, 404 session re-init, and DELETE on EOF", async () => {
    const mock = await startMockMcpServer();
    try {
      await withTempHome(async (homeDir) => {
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "cli-1",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Date.now() + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );

        const emitted = [];
        const bridge = createMcpBridge({
          homeDir,
          allowLoopback: true,
          detectDesktopAppImpl: async () => null,
          emit: async (msg) => emitted.push(msg),
        });

        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "claude-code", version: "2.1.0" },
          },
        });
        assert.equal(emitted[0].result.serverInfo.name, "unpaged-remote");
        assert.equal(emitted[0].result.capabilities.tools.listChanged, true);
        assert.equal(mock.requests[0].params.clientInfo.name, "claude-code");

        await bridge.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
        await bridge.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        assert.equal(emitted[1].result.tools.length, 2);

        // Force server-side 401 -> bridge must refresh under lock and retry once transparently.
        mock.invalidateAccessToken("access-other-until-refresh");
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "node_picture", arguments: {} },
        });
        assert.equal(emitted[2].id, 3);
        assert.equal(emitted[2].result.content[1].type, "image");
        assert.equal(emitted[2].result.content[1].mimeType, "image/png");

        // Force 404 Session unavailable -> bridge must re-initialize preserving clientInfo and replay once.
        mock.triggerSessionExpiryOnce();
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "document_list", arguments: {} },
        });
        assert.equal(emitted[3].id, 4);
        assert.equal(emitted[3].result.content[0].text, "ok:document_list");
        const initRequests = mock.requests.filter((r) => r.method === "initialize");
        assert.equal(initRequests.length, 2);
        assert.equal(initRequests[1].params.clientInfo.name, "claude-code");

        await bridge.shutdown();
        const deletes = mock.requests.filter((r) => r.method === "DELETE");
        assert.equal(deletes.length, 1);
      });
    } finally {
      await mock.close();
    }
  });

  it("enters standby quietly when auth.json is missing, guides user to npx unpaged-cli login, and upgrades seamlessly after login", async () => {
    const mock = await startMockMcpServer();
    try {
      await withTempHome(async (homeDir) => {
        const emitted = [];
        const bridge = createMcpBridge({
          homeDir,
          allowLoopback: true,
          detectDesktopAppImpl: async () => null,
          emit: async (msg) => emitted.push(msg),
        });

        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "antigravity", version: "1.0" } },
        });
        assert.equal(emitted[0].result.serverInfo.name, "unpaged-bridge");
        assert.match(emitted[0].result.instructions, /unpaged_login_status/);
        assert.match(emitted[0].result.instructions, /npx unpaged-cli login/);

        await bridge.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        assert.deepEqual(
          emitted[1].result.tools.map((t) => t.name),
          [STANDBY_LOGIN_TOOL.name],
        );

        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "document_list", arguments: {} },
        });
        assert.equal(emitted[2].result.isError, true);
        assert.equal(emitted[2].result.content[0].text, LOGIN_REQUIRED_MESSAGE);

        // User runs `npx unpaged-cli login` in another terminal -> auth.json now exists!
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "cli-2",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Date.now() + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );

        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: STANDBY_LOGIN_TOOL.name, arguments: {} },
        });
        assert.equal(emitted[3].method, "notifications/tools/list_changed");
        assert.equal(emitted[4].id, 4);
        assert.match(emitted[4].result.content[0].text, /Signed in to Unpaged/);

        await bridge.handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/list" });
        assert.equal(emitted[5].result.tools.length, 2);

        // Server revokes both access and refresh tokens -> bridge surfaces login required cleanly.
        mock.revokeAll();
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "document_list", arguments: {} },
        });
        assert.equal(emitted[6].result.isError, true);
        assert.equal(emitted[6].result.content[0].text, LOGIN_REQUIRED_MESSAGE);
      });
    } finally {
      await mock.close();
    }
  });

  it("re-initializes cleanly when auth.json switches to a new client/account mid-session", async () => {
    const mock = await startMockMcpServer();
    try {
      await withTempHome(async (homeDir) => {
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "account-a",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Date.now() + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );

        const emitted = [];
        const bridge = createMcpBridge({
          homeDir,
          allowLoopback: true,
          detectDesktopAppImpl: async () => null,
          emit: async (msg) => emitted.push(msg),
        });

        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "codex", version: "1.0" } },
        });
        const firstSession = bridge.getState().sessionId;
        assert.ok(firstSession);

        // Simulate `npx unpaged-cli logout && npx unpaged-cli login` with a new client registration.
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "account-b",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Date.now() + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );

        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "document_list", arguments: {} },
        });
        assert.equal(emitted[1].result.content[0].text, "ok:document_list");
        assert.notEqual(bridge.getState().sessionId, firstSession);
      });
    } finally {
      await mock.close();
    }
  });

  it("frames newline-delimited JSON over stdio streams cleanly", async () => {
    await withTempHome(async (homeDir) => {
      const input = new PassThrough();
      const output = new PassThrough();
      let collected = "";
      output.on("data", (d) => (collected += d.toString("utf8")));

      const serving = serveStdio({ input, output, homeDir, allowLoopback: true, detectDesktopAppImpl: async () => null });
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
      input.write("not-json\n");
      input.end();
      await serving;

      const lines = collected.trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(lines[0], { jsonrpc: "2.0", id: 1, result: {} });
      assert.equal(lines[1].error.code, -32700);
    });
  });

  it("dispatches tool calls concurrently after initialize and answers ping immediately", async () => {
    const mock = await startMockMcpServer();
    try {
      await withTempHome(async (homeDir) => {
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "cli-conc",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Date.now() + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );

        let concurrent = 0;
        let maxConcurrent = 0;
        const slowFetch = async (url, init) => {
          const parsedBody = init?.body ? JSON.parse(init.body) : null;
          if (parsedBody?.method === "tools/call") {
            concurrent++;
            maxConcurrent = Math.max(maxConcurrent, concurrent);
            await new Promise((r) => setTimeout(r, 140));
            concurrent--;
          }
          return globalThis.fetch(url, init);
        };

        const input = new PassThrough();
        const output = new PassThrough();
        const replies = [];
        let buf = "";
        output.on("data", (d) => {
          buf += d.toString("utf8");
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) replies.push(JSON.parse(line));
          }
        });

        const serving = serveStdio({ input, output, homeDir, allowLoopback: true, fetchImpl: slowFetch, detectDesktopAppImpl: async () => null });
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "document_list", arguments: {} } })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "document_list", arguments: {} } })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" })}\n`);
        input.end();
        await serving;

        assert.equal(maxConcurrent, 2, "both tools/call requests must overlap in flight");
        const ids = replies.map((r) => r.id);
        assert.ok(ids.indexOf(4) < ids.indexOf(2) && ids.indexOf(4) < ids.indexOf(3), "ping answers ahead of slow tool calls");
      });
    } finally {
      await mock.close();
    }
  });

  it("stays alive without crashing when auth.lock times out and keeps lock wait longer than refresh timeout", async () => {
    assert.ok(LOCK_WAIT_TIMEOUT_MS > AUTH_REFRESH_TIMEOUT_MS);
    await withTempHome(async (homeDir) => {
      await writeAuthRecord(
        {
          schemaVersion: AUTH_SCHEMA_VERSION,
          serverOrigin: "http://127.0.0.1:1",
          tokenEndpoint: "http://127.0.0.1:1/token",
          revocationEndpoint: "http://127.0.0.1:1/revoke",
          clientId: "cli-lock",
          accessToken: "expired-access",
          refreshToken: "refresh-1",
          expiresAt: Date.now() - 10_000,
        },
        { homeDir, allowLoopback: true },
      );

      // Hold a live lock owned by this process so ensureFreshAuth hits lock timeout.
      const { lockFile } = authPaths(homeDir);
      await writeFile(
        lockFile,
        JSON.stringify({ pid: process.pid, host: hostname(), createdAt: Date.now(), token: "held" }),
        "utf8",
      );

      const input = new PassThrough();
      const output = new PassThrough();
      let collected = "";
      output.on("data", (d) => (collected += d.toString("utf8")));

      const serving = serveStdio({
        input,
        output,
        homeDir,
        allowLoopback: true,
        lockTimeoutMs: 120,
        detectDesktopAppImpl: async () => null,
      });
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);
      input.end();
      await serving;

      const replies = collected.trim().split("\n").map((line) => JSON.parse(line));
      assert.ok(replies.some((r) => r.id === 1 && r.result?.serverInfo?.name === "unpaged-bridge"));
      assert.ok(replies.some((r) => r.id === 2 && r.result && Object.keys(r.result).length === 0));
    });
  });

  it("never refreshes or rotates the shared refresh token during EOF shutdown", async () => {
    const mock = await startMockMcpServer();
    try {
      await withTempHome(async (homeDir) => {
        let nowMs = Date.parse("2026-12-01T10:00:00Z");
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "cli-shutdown",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: nowMs + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );

        let tokenRefreshCalls = 0;
        const trackingFetch = async (url, init) => {
          if (String(url).endsWith("/token")) tokenRefreshCalls++;
          return globalThis.fetch(url, init);
        };

        const bridge = createMcpBridge({
          homeDir,
          allowLoopback: true,
          now: () => nowMs,
          fetchImpl: trackingFetch,
          detectDesktopAppImpl: async () => null,
          emit: async () => {},
        });

        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {} },
        });
        assert.ok(bridge.getState().sessionId);

        // Advance clock past access-token expiry (idle session > 1h) before EOF shutdown.
        nowMs += 2 * 3600_000;
        await bridge.shutdown();

        assert.equal(tokenRefreshCalls, 0, "shutdown() must not rotate refresh token");
        assert.equal(
          mock.requests.filter((r) => r.method === "DELETE").length,
          0,
          "shutdown() skips DELETE when stored access token is expired",
        );
      });
    } finally {
      await mock.close();
    }
  });

  it("answers initialize cleanly when started with scheme-less or malformed proxy env vars", async () => {
    for (const proxyEnv of [
      { HTTP_PROXY: "proxy.example:3128" },
      { HTTPS_PROXY: "proxy.example:8443", HTTP_PROXY: "http://bad.example/path" },
      { HTTP_PROXY: ":::garbage:::" },
    ]) {
      await withTempHome(async (homeDir) => {
        const env = {
          PATH: process.env.PATH,
          HOME: homeDir,
          USERPROFILE: homeDir,
          ...proxyEnv,
        };
        if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;

        const { code, stdout, stderr } = await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [BRIDGE_BIN_PATH], {
            env,
            stdio: ["pipe", "pipe", "pipe"],
          });
          let out = "";
          let err = "";
          child.stdout.on("data", (d) => (out += d.toString("utf8")));
          child.stderr.on("data", (d) => (err += d.toString("utf8")));
          child.on("error", reject);
          child.on("exit", (exitCode) => resolve({ code: exitCode, stdout: out, stderr: err }));
          child.stdin.end(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: { protocolVersion: "2025-03-26", capabilities: {} },
            })}\n`,
          );
        });

        assert.equal(code, 0, `bridge exited ${code}, stderr: ${stderr}`);
        const lines = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
        assert.equal(lines.length, 1);
        assert.equal(lines[0].id, 1);
        assert.equal(lines[0].result.serverInfo.name, "unpaged-bridge");
      });
    }
  });

  it("routes bridge HTTPS traffic through a scheme-less HTTPS_PROXY via CONNECT", async (t) => {
    const [major, minor] = process.versions.node.split(".").map(Number);
    const supportsEnvProxy =
      major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21);
    if (!supportsEnvProxy) {
      t.skip(`Node ${process.versions.node} does not support NODE_USE_ENV_PROXY`);
      return;
    }

    const connectTargets = [];
    const proxyServer = createServer((_req, res) => {
      res.writeHead(502, { Connection: "close" });
      res.end("Mock proxy rejects non-CONNECT");
    });
    proxyServer.on("connect", (req, socket) => {
      connectTargets.push(req.url);
      socket.end("HTTP/1.1 502 MockProxySawConnect\r\n\r\n");
    });
    await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    const port = proxyServer.address().port;

    try {
      await withTempHome(async (homeDir) => {
        await writeAuthRecord(
          {
            version: AUTH_SCHEMA_VERSION,
            serverOrigin: "https://mcp.unpaged.io",
            clientId: "cid",
            accessToken: "valid-token",
            refreshToken: "rt",
            expiresAt: Date.now() + 3600_000,
          },
          { homeDir },
        );

        const env = {
          PATH: process.env.PATH,
          HOME: homeDir,
          USERPROFILE: homeDir,
          HTTPS_PROXY: `127.0.0.1:${port}`,
          HTTP_PROXY: "http://bad.example:8080/path",
        };
        if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;

        const { code, stdout, stderr } = await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [BRIDGE_BIN_PATH], {
            env,
            stdio: ["pipe", "pipe", "pipe"],
          });
          let out = "";
          let err = "";
          child.stdout.on("data", (d) => (out += d.toString("utf8")));
          child.stderr.on("data", (d) => (err += d.toString("utf8")));
          child.on("error", reject);
          child.on("exit", (exitCode) => resolve({ code: exitCode, stdout: out, stderr: err }));
          child.stdin.end(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: { protocolVersion: "2025-03-26", capabilities: {} },
            })}\n`,
          );
        });

        assert.equal(code, 0, `bridge exited ${code}, stderr: ${stderr}`);
        assert.ok(
          connectTargets.includes("mcp.unpaged.io:443"),
          `expected proxy CONNECT for mcp.unpaged.io:443, got: ${JSON.stringify(connectTargets)}`,
        );
        const lines = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
        assert.equal(lines.length, 1);
        assert.equal(lines[0].id, 1);
      });
    } finally {
      proxyServer.closeAllConnections?.();
      await new Promise((resolve) => proxyServer.close(resolve));
    }
  });
});

async function writeFakeLocalServer(homeDir) {
  const { serverDir, serverEntry } = localPaths(homeDir);
  await mkdir(serverDir, { recursive: true });
  const script = `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const wsIdx = args.indexOf("--workspace");
const passIdx = args.indexOf("--pass-file");
const workspace = wsIdx >= 0 ? args[wsIdx + 1] : "";
const passFile = passIdx >= 0 ? args[passIdx + 1] : "";
const docs = new Map([["local-existing-1", { id: "local-existing-1", title: "Existing Local", file: "Existing Local.unpaged" }]]);
let counter = 1;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function readPass() {
  try {
    const raw = JSON.parse(readFileSync(passFile, "utf8"));
    return raw.pass || "";
  } catch {
    return "";
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    if (!msg.params || typeof msg.params.capabilities !== "object" || !msg.params.clientInfo?.name || !msg.params.clientInfo?.version) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "missing capabilities or clientInfo" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "unpaged-local-fake", version: "0.1.0" },
      },
    });
    return;
  }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "document_create", description: "Create local doc", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } },
          { name: "document_list", description: "List local docs", inputSchema: { type: "object", properties: {} } },
          { name: "element_create", description: "Create shape", inputSchema: { type: "object", properties: { documentId: { type: "string" } } } },
        ],
      },
    });
    return;
  }
  if (msg.method === "resources/read") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { contents: [{ uri: msg.params.uri, text: JSON.stringify({ workspace, pass: readPass() }) }] },
    });
    return;
  }
  if (msg.method === "tools/call") {
    const { name, arguments: a = {} } = msg.params || {};
    if (name === "document_create") {
      const id = "local-doc-" + counter++;
      const doc = { id, title: a.title, rootNodeId: "root-" + id, file: a.title + ".unpaged", receivedKeys: Object.keys(a).sort(), workspace, passSeen: readPass() };
      docs.set(id, doc);
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(doc) }] } });
      return;
    }
    if (name === "document_list") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ documents: [...docs.values()], skippedFiles: { locked: [], unreadable: [], duplicates: [] }, workspace }) }] },
      });
      return;
    }
    if (name === "document_get") {
      const doc = docs.get(a.documentId);
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ ...doc, workspace }) }] } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: JSON.stringify({ localTool: name, args: a, workspace, passSeen: readPass() }) }] },
    });
  }
});
`;
  await writeFile(serverEntry, script, { mode: 0o700 });
  return serverEntry;
}

describe("mcp-bridge unified web + local routing", () => {
  it("keeps tools untouched when unconfigured and refuses local: true without touching cloud", async () => {
    const mock = await startMockMcpServer();
    try {
      await withTempHome(async (homeDir) => {
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "cli-1",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Date.now() + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );

        const emitted = [];
        const bridge = createMcpBridge({
          homeDir,
          allowLoopback: true,
          detectDesktopAppImpl: async () => null,
          emit: async (m) => emitted.push(m),
        });
        await bridge.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
        await bridge.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        assert.equal(emitted[1].result.tools[0].inputSchema, undefined, "unconfigured tools/list should be unmodified");

        const beforeCount = mock.requests.length;
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "document_create", arguments: { title: "Secret Local", local: true } },
        });
        assert.equal(emitted[2].result.isError, true);
        assert.match(emitted[2].result.content[0].text, /not set up on this computer/);
        assert.equal(mock.requests.length, beforeCount, "local: true must never fall through to cloud");
        await bridge.shutdown();
      });
    } finally {
      await mock.close();
    }
  });

  it("routes local creates, edits, pictures, resources, and cache-miss IDs strictly offline, hard-blocks cloud-only tools on local IDs, and keeps web working in the same session", async () => {
    let passMints = 0;
    let passAllowed = true;
    const nowRef = { value: 1_800_000_000_000 };
    const mock = await startMockMcpServer({
      onRequest: (req, res, rpc) => {
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": req.headers["mcp-session-id"] });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  { name: "document_create", description: "Create web whiteboard.", inputSchema: { type: "object", properties: { title: { type: "string" }, folderId: { type: "string" } }, required: ["title"] } },
                  { name: "document_list", description: "List web whiteboards.", inputSchema: { type: "object", properties: {} } },
                  { name: "image_import", description: "Import image.", inputSchema: { type: "object", properties: { documentId: { type: "string" }, url: { type: "string" } }, required: ["documentId", "url"] } },
                  { name: "element_create", description: "Create element.", inputSchema: { type: "object", properties: { documentId: { type: "string" } } } },
                ],
              },
            }),
          );
          return true;
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "document_create") {
          res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": req.headers["mcp-session-id"] });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: JSON.stringify({ id: "web-doc-1", title: rpc.params.arguments?.title, hadLocalKey: Object.hasOwn(rpc.params.arguments ?? {}, "local") }) }] },
            }),
          );
          return true;
        }
        return false;
      },
    });

    // Attach /local-mcp/pass handler via a wrapper fetchImpl so we observe pass refreshes too.
    const fetchWithPass = async (url, init) => {
      if (String(url).endsWith(LOCAL_MCP_PASS_PATH)) {
        passMints++;
        if (!passAllowed) {
          return new Response(JSON.stringify({ error: "unavailable", reason: "unavailable" }), { status: 403 });
        }
        return new Response(
          JSON.stringify({ pass: `refreshed-pass-${passMints}`, expiresAt: nowRef.value + 12 * 3600_000 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return globalThis.fetch(url, init);
    };

    try {
      await withTempHome(async (homeDir) => {
        const ws1 = join(homeDir, "Boards1");
        const ws2 = join(homeDir, "Boards2");
        await mkdir(ws1, { recursive: true });
        await mkdir(ws2, { recursive: true });
        await writeFakeLocalServer(homeDir);
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "cli-1",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: nowRef.value + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );
        await writeLocalConfig(
          { workspaceDir: ws1, serverOrigin: mock.origin, packageVersion: "0.1.0", packageSha256: "a".repeat(64) },
          { homeDir, allowLoopback: true },
        );
        // Seed pass with 2 hours remaining (<4h margin) to verify silent refresh on first local call
        await writeLocalPass({ pass: "initial-pass", expiresAt: nowRef.value + 2 * 3600_000 }, { homeDir, now: () => nowRef.value });

        const emitted = [];
        const bridge = createMcpBridge({
          homeDir,
          allowLoopback: true,
          fetchImpl: fetchWithPass,
          now: () => nowRef.value,
          emit: async (m) => emitted.push(m),
        });
        try {

        await bridge.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
        assert.match(emitted[0].result.instructions, /local: true/);

        await bridge.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        const toolsByName = Object.fromEntries(emitted[1].result.tools.map((t) => [t.name, t]));
        assert.equal(toolsByName.document_create.inputSchema.properties.local.type, "boolean");
        assert.equal(toolsByName.document_list.inputSchema.properties.local.type, "boolean");
        assert.equal(toolsByName.image_import.inputSchema.properties.fileName.type, "string");
        assert.deepEqual(toolsByName.image_import.inputSchema.required, ["documentId"]);
        assert.equal(toolsByName.element_create.inputSchema.properties.local, undefined);

        const cloudRequestsBeforeLocal = mock.requests.length;

        // 1. Create local whiteboard (strips local and folderId, refreshes pass silently)
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "document_create", arguments: { title: "Private Architecture", local: true, folderId: "ignored-cloud-folder" } },
        });
        assert.equal(passMints, 1);
        assert.equal((await readLocalPass({ homeDir })).pass, "refreshed-pass-1");
        const createdLocal = JSON.parse(emitted[2].result.content[0].text);
        assert.equal(createdLocal.id, "local-doc-1");
        assert.equal(createdLocal.local, true);
        assert.equal(createdLocal.folder, ws1);
        assert.deepEqual(createdLocal.receivedKeys, ["title"]);
        assert.equal(createdLocal.passSeen, "refreshed-pass-1");

        // 2. Follow-up edits, image_import(fileName), and resources/read stay offline
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "element_create", arguments: { documentId: "local-doc-1", type: "rectangle" } },
        });
        assert.equal(JSON.parse(emitted[3].result.content[0].text).localTool, "element_create");

        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "image_import", arguments: { documentId: "local-doc-1", fileName: "diagram.png" } },
        });
        assert.equal(JSON.parse(emitted[4].result.content[0].text).localTool, "image_import");

        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 6,
          method: "resources/read",
          params: { uri: "unpaged://document/local-doc-1" },
        });
        assert.equal(JSON.parse(emitted[5].result.contents[0].text).workspace, ws1);

        // 3. Hard-block cloud-only tools and web URL image_import on local ID
        for (const [reqId, name, args] of [
          [7, "document_share", { documentId: "local-doc-1" }],
          [8, "document_join_link", { documentId: "local-doc-1" }],
          [9, "comment_create", { documentId: "local-doc-1", text: "hi" }],
          [10, "agent_listener_key_create", { documentId: "local-doc-1" }],
          [11, "document_picture", { documentId: "local-doc-1" }],
          [12, "image_import", { documentId: "local-doc-1", url: "https://example.com/a.png" }],
        ]) {
          await bridge.handleMessage({ jsonrpc: "2.0", id: reqId, method: "tools/call", params: { name, arguments: args } });
          const reply = emitted.at(-1);
          assert.equal(reply.id, reqId);
          assert.equal(reply.result.isError, true, `${name} must be refused on local document`);
        }

        // 4. Cache-miss discovery for an existing local file not created in this session
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 13,
          method: "tools/call",
          params: { name: "document_get", arguments: { documentId: "local-existing-1" } },
        });
        assert.equal(JSON.parse(emitted.at(-1).result.content[0].text).title, "Existing Local");

        assert.equal(mock.requests.length, cloudRequestsBeforeLocal, "ZERO cloud HTTP calls may occur during local operations");

        // 5. Web whiteboards still work in the same session (and strip local: false)
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 14,
          method: "tools/call",
          params: { name: "document_create", arguments: { title: "Team Board", local: false } },
        });
        const createdWeb = JSON.parse(emitted.at(-1).result.content[0].text);
        assert.equal(createdWeb.id, "web-doc-1");
        assert.equal(createdWeb.hadLocalKey, false);

        // 6. Changing workspaceDir in local.json restarts child against the new folder
        await writeLocalConfig(
          { workspaceDir: ws2, serverOrigin: mock.origin, packageVersion: "0.1.0", packageSha256: "a".repeat(64) },
          { homeDir, allowLoopback: true },
        );
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 15,
          method: "tools/call",
          params: { name: "document_list", arguments: { local: true } },
        });
        assert.equal(JSON.parse(emitted.at(-1).result.content[0].text).workspace, ws2);

        // 7. Lapsed permission on refresh refuses local calls while leaving web whiteboards unaffected
        passAllowed = false;
        nowRef.value += 10 * 3600_000; // now < 4h left, triggers refresh -> 403 unavailable
        const cloudBeforeRefusal = mock.requests.length;
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 16,
          method: "tools/call",
          params: { name: "document_create", arguments: { title: "Blocked Local", local: true } },
        });
        assert.equal(emitted.at(-1).result.isError, true);
        assert.match(emitted.at(-1).result.content[0].text, /not active.*untouched/);
        assert.equal(mock.requests.length, cloudBeforeRefusal, "refused local call must never fall through to cloud");

        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 17,
          method: "tools/call",
          params: { name: "element_create", arguments: { documentId: "web-doc-1" } },
        });
        assert.equal(emitted.at(-1).result.isError, undefined, "web whiteboard must still succeed when local pass is refused");

        assert.equal(bridge.getState().localChildRunning, true);
        } finally {
          await bridge.shutdown();
        }
        assert.equal(bridge.getState().localChildRunning, false);
      });
    } finally {
      await mock.close();
    }
  });

  it("works completely offline from cold start while the 12-hour pass is valid, and fails closed once expired", async () => {
    await withTempHome(async (homeDir) => {
      const nowRef = { value: 1_800_000_000_000 };
      const ws = join(homeDir, "OfflineBoards");
      await mkdir(ws, { recursive: true });
      await writeFakeLocalServer(homeDir);
      await writeAuthRecord(
        {
          schemaVersion: AUTH_SCHEMA_VERSION,
          serverOrigin: "https://mcp.unpaged.io",
          tokenEndpoint: "https://mcp.unpaged.io/token",
          revocationEndpoint: "https://mcp.unpaged.io/revoke",
          clientId: "cli-1",
          accessToken: "access-1",
          refreshToken: "refresh-1",
          expiresAt: nowRef.value + 3600_000,
        },
        { homeDir },
      );
      await writeLocalConfig(
        { workspaceDir: ws, packageVersion: "0.1.0", packageSha256: "a".repeat(64) },
        { homeDir },
      );
      await writeLocalPass({ pass: "offline-valid-pass", expiresAt: nowRef.value + 6 * 3600_000 }, { homeDir, now: () => nowRef.value });

      const offlineFetch = async () => {
        throw new Error("ENETUNREACH");
      };
      const emitted = [];
      const bridge = createMcpBridge({
        homeDir,
        fetchImpl: offlineFetch,
        now: () => nowRef.value,
        emit: async (m) => emitted.push(m),
      });

      await bridge.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
      assert.match(emitted[0].result.instructions, /local: true/);

      await bridge.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const toolNames = emitted[1].result.tools.map((t) => t.name);
      assert.ok(toolNames.includes("document_create"));
      assert.ok(toolNames.includes("document_list"));

      await bridge.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "document_create", arguments: { title: "Flight Plan", local: true } },
      });
      assert.equal(JSON.parse(emitted[2].result.content[0].text).title, "Flight Plan");

      // Advance past expiry -> offline call fails closed cleanly
      nowRef.value += 7 * 3600_000;
      await bridge.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "document_list", arguments: { local: true } },
      });
      assert.equal(emitted[3].result.isError, true);
      assert.match(emitted[3].result.content[0].text, /12-hour offline pass.*expired.*untouched/);

      await bridge.shutdown();
    });
  });

  it("routes local calls through Unpaged for Mac (--mcp), avoids launching the Mac app for web whiteboards, surfaces -32010 license refusals cleanly, and works offline", async () => {
    const mock = await startMockMcpServer({
      onRequest: (req, res, rpc) => {
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": req.headers["mcp-session-id"] });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  { name: "document_create", description: "Create web whiteboard.", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } },
                  { name: "document_list", description: "List web whiteboards.", inputSchema: { type: "object", properties: {} } },
                  { name: "element_create", description: "Create element.", inputSchema: { type: "object", properties: { documentId: { type: "string" } } } },
                ],
              },
            }),
          );
          return true;
        }
        return false;
      },
    });

    try {
      await withTempHome(async (homeDir) => {
        const macDir = join(homeDir, "Applications", "Unpaged.app", "Contents", "MacOS");
        const macExec = join(macDir, "unpaged");
        await mkdir(macDir, { recursive: true });
        // Fake `unpaged --mcp` binary enforcing exact single `--mcp` arg and supporting license refusal toggle via flag file
        const refuseFlagFile = join(homeDir, "refuse-license.flag");
        const fakeMacScript = `#!${process.execPath}
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.length !== 3 || process.argv[2] !== "--mcp") {
  process.stderr.write("Unpaged --mcp takes no other arguments.\\n");
  process.exit(2);
}

const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (existsSync(${JSON.stringify(refuseFlagFile)})) {
    if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32010, message: "Unpaged isn't activated yet. Open Unpaged to activate your license." } });
    }
    process.exit(0);
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2025-03-26", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "unpaged-desktop", version: "0.1.0" } },
    });
    return;
  }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "document_create", description: "Create doc", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } },
          { name: "document_list", description: "List docs", inputSchema: { type: "object", properties: {} } },
          { name: "node_create", description: "Create node", inputSchema: { type: "object", properties: { documentId: { type: "string" } }, required: ["documentId"] } },
        ],
      },
    });
    return;
  }
  if (msg.method === "tools/call" && msg.params?.name === "document_list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: JSON.stringify({ documents: [{ id: "mac-doc-1", title: "Mac Live Plan", file: "Mac Live Plan.unpaged" }], skippedFiles: { locked: [], unreadable: [], duplicates: [] } }) }] },
    });
    return;
  }
  if (msg.method === "tools/call" && msg.params?.name === "document_create") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: JSON.stringify({ id: "mac-doc-1", title: msg.params.arguments.title, rootNodeId: "mac-root-1", file: msg.params.arguments.title + ".unpaged" }) }] },
    });
    return;
  }
  if (msg.method === "tools/call") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: JSON.stringify({ desktopTool: msg.params.name, args: msg.params.arguments }) }] },
    });
  }
});
`;
        await writeFile(macExec, fakeMacScript, { mode: 0o700 });
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "cli-1",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Date.now() + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );
        await writeLocalConfig(
          { mode: LOCAL_MODE_DESKTOP, desktopExecutable: macExec, serverOrigin: mock.origin },
          { homeDir, allowLoopback: true },
        );

        let passCalls = 0;
        const fetchSpy = async (url, init) => {
          if (String(url).endsWith(LOCAL_MCP_PASS_PATH)) {
            passCalls++;
            throw new Error("desktop mode must never request a 12-hour local pass");
          }
          return globalThis.fetch(url, init);
        };

        const spawnMacImpl = (cmd, args, opts) =>
          process.platform === "win32" && cmd === macExec
            ? spawn(process.execPath, [macExec, ...args], opts)
            : spawn(cmd, args, opts);

        const emitted = [];
        const bridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          fetchImpl: fetchSpy,
          spawnImpl: spawnMacImpl,
          isDesktopSocketPresentImpl: async () => false,
          emit: async (m) => emitted.push(m),
        });

        try {
          await bridge.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
          assert.match(emitted[0].result.instructions, /Unpaged for Mac/);
          assert.equal(bridge.getState().localChildRunning, false, "initialize must not launch Mac app");

          await bridge.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
          assert.equal(bridge.getState().localChildRunning, false, "online tools/list must not launch Mac app");

          // Calling a web document ID while Mac app is not running must NOT launch Mac app!
          await bridge.handleMessage({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "element_create", arguments: { documentId: "unseen-web-id" } },
          });
          assert.equal(bridge.getState().localChildRunning, false, "unseen web documentId must not cold-launch Mac app");
          assert.equal(emitted[2].result.content[0].text, "ok:element_create");

          const cloudBeforeLocal = mock.requests.length;

          // Creating a local whiteboard launches `unpaged --mcp` with ZERO cloud or pass HTTP calls
          await bridge.handleMessage({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "document_create", arguments: { title: "Mac Live Plan", local: true, folderId: "visual-plans" } },
          });
          assert.equal(bridge.getState().localChildRunning, true);
          const created = JSON.parse(emitted[3].result.content[0].text);
          assert.equal(created.id, "mac-doc-1");
          assert.equal(created.local, true);
          assert.equal(created.host, "desktop");
          assert.equal(created.folder, undefined);

          // Follow-up edit goes to Mac app; cloud-only tool is hard-blocked
          await bridge.handleMessage({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "element_create", arguments: { documentId: "mac-doc-1" } },
          });
          assert.equal(JSON.parse(emitted[4].result.content[0].text).desktopTool, "element_create");

          await bridge.handleMessage({
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: { name: "document_share", arguments: { documentId: "mac-doc-1" } },
          });
          assert.equal(emitted[5].result.isError, true);
          assert.equal(mock.requests.length, cloudBeforeLocal, "zero cloud requests during desktop local operations");
          assert.equal(passCalls, 0, "desktop mode never mints 12-hour passes");
        } finally {
          await bridge.shutdown();
        }

        // Offline desktop session works from cold start WITHOUT cold-launching Mac app on tools/list
        const offlineEmitted = [];
        const offlineBridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          spawnImpl: spawnMacImpl,
          isDesktopSocketPresentImpl: async () => false,
          fetchImpl: async () => {
            throw new Error("ENETUNREACH");
          },
          emit: async (m) => offlineEmitted.push(m),
        });
        try {
          await offlineBridge.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
          await offlineBridge.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
          assert.ok(offlineEmitted[1].result.tools.some((t) => t.name === "document_create"));
          assert.equal(offlineBridge.getState().localChildRunning, false, "offline tools/list must not cold-launch Mac app");

          // First local call launches Mac app and emits notifications/tools/list_changed so full edit tools load
          await offlineBridge.handleMessage({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "document_create", arguments: { title: "Offline Board", local: true } },
          });
          assert.equal(offlineBridge.getState().localChildRunning, true);
          assert.ok(
            offlineEmitted.some((m) => m.method === "notifications/tools/list_changed"),
            "must notify host to refresh tools/list after lazy desktop start",
          );
          await offlineBridge.handleMessage({ jsonrpc: "2.0", id: 4, method: "tools/list" });
          const refreshedTools = offlineEmitted.find((m) => m.id === 4).result.tools.map((t) => t.name);
          assert.ok(refreshedTools.includes("node_create"), "refreshed offline tools/list must include editing tools");
        } finally {
          await offlineBridge.shutdown();
        }

        // Fresh bridge with an already-running Mac app socket probes on cache miss and routes offline without touching cloud
        const cloudBeforeSocketProbe = mock.requests.length;
        const socketEmitted = [];
        const socketBridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          fetchImpl: fetchSpy,
          spawnImpl: spawnMacImpl,
          isDesktopSocketPresentImpl: async () => true,
          emit: async (m) => socketEmitted.push(m),
        });
        try {
          await socketBridge.handleMessage({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "element_create", arguments: { documentId: "mac-doc-1" } },
          });
          assert.equal(JSON.parse(socketEmitted[0].result.content[0].text).desktopTool, "element_create");
          assert.equal(mock.requests.length, cloudBeforeSocketProbe, "running Mac app cache-miss probe never calls cloud");
        } finally {
          await socketBridge.shutdown();
        }

        // Desktop -32010 license refusal surfaces cleanly verbatim without cloud fallthrough
        await writeFile(refuseFlagFile, "1", "utf8");
        const refusedEmitted = [];
        const refusedBridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          spawnImpl: spawnMacImpl,
          emit: async (m) => refusedEmitted.push(m),
        });
        try {
          await refusedBridge.handleMessage({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "document_create", arguments: { title: "Unlicensed", local: true } },
          });
          assert.equal(refusedEmitted[0].result.isError, true);
          assert.equal(
            refusedEmitted[0].result.content[0].text,
            "Unpaged isn't activated yet. Open Unpaged to activate your license.",
          );
        } finally {
          await refusedBridge.shutdown();
        }

        // Removed Mac app refuses local: true cleanly without leaking to cloud
        await rm(macExec, { force: true });
        const missingEmitted = [];
        const missingBridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          detectDesktopAppImpl: async () => null,
          emit: async (m) => missingEmitted.push(m),
        });
        try {
          await missingBridge.handleMessage({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "document_create", arguments: { title: "Missing App", local: true } },
          });
          assert.equal(missingEmitted[0].result.isError, true);
          assert.match(missingEmitted[0].result.content[0].text, /Unpaged for Mac was not found/);
        } finally {
          await missingBridge.shutdown();
        }
      });
    } finally {
      await mock.close();
    }
  });

  it("auto-detects Unpaged for Mac when installed after initial setup with no local.json, and cools down failed probes during web calls", async () => {
    const mock = await startMockMcpServer({
      onRequest: (req, res, rpc) => {
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": req.headers["mcp-session-id"] });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  { name: "document_create", description: "Create web doc.", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } },
                  { name: "document_list", description: "List web docs.", inputSchema: { type: "object", properties: {} } },
                  { name: "element_create", description: "Create element.", inputSchema: { type: "object", properties: { documentId: { type: "string" } } } },
                ],
              },
            }),
          );
          return true;
        }
        return false;
      },
    });
    try {
      await withTempHome(async (homeDir) => {
        const macDir = join(homeDir, "Applications/Unpaged.app/Contents/MacOS");
        const macExec = join(macDir, "unpaged");
        const refuseFlagFile = join(homeDir, "refuse-autodetect.flag");
        const spawnCountFile = join(homeDir, "spawn-count.txt");
        await mkdir(macDir, { recursive: true });
        const fakeMacScript = `#!${process.execPath}
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(spawnCountFile)}, "1\\n");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (existsSync(${JSON.stringify(refuseFlagFile)})) {
    if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32010, message: "Unpaged isn't activated yet. Open Unpaged to activate your license." } });
    }
    process.exit(0);
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "unpaged-desktop", version: "0.1.0" } } });
    return;
  }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "document_create", description: "Create doc", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } },
          { name: "document_list", description: "List docs", inputSchema: { type: "object", properties: {} } },
          { name: "node_create", description: "Create node", inputSchema: { type: "object", properties: { documentId: { type: "string" } }, required: ["documentId"] } },
        ],
      },
    });
    return;
  }
  if (msg.method === "tools/call" && msg.params?.name === "document_create") {
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ id: "auto-mac-1", title: msg.params.arguments.title, file: "Auto.unpaged" }) }] } });
    return;
  }
  if (msg.method === "tools/call") {
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ desktopTool: msg.params.name }) }] } });
  }
});
`;
        await writeFile(macExec, fakeMacScript, { mode: 0o700 });
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "cli-auto",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Date.now() + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );
        const spawnMacImpl = (cmd, args, opts) =>
          process.platform === "win32" && cmd === macExec
            ? spawn(process.execPath, [macExec, ...args], opts)
            : spawn(cmd, args, opts);

        // Deliberately NO local.json on disk (simulates initial `npx unpaged-cli` run before subscribing and installing Mac app)
        let nowMs = 1_800_000_000_000;
        const emitted = [];
        const bridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          now: () => nowMs,
          spawnImpl: spawnMacImpl,
          detectDesktopAppImpl: async () => ({ executable: macExec, appPath: join(homeDir, "Applications/Unpaged.app") }),
          isDesktopSocketPresentImpl: async () => false,
          emit: async (m) => emitted.push(m),
        });
        try {
          await bridge.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
          assert.match(emitted[0].result.instructions, /Unpaged for Mac/);
          assert.equal(bridge.getState().localChildRunning, false);

          await bridge.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
          const createTool = emitted[1].result.tools.find((t) => t.name === "document_create");
          assert.equal(createTool.inputSchema.properties.local.type, "boolean");

          const cloudBefore = mock.requests.length;
          await bridge.handleMessage({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "document_create", arguments: { title: "Installed Later", local: true } },
          });
          const created = JSON.parse(emitted[2].result.content[0].text);
          assert.equal(created.id, "auto-mac-1");
          assert.equal(created.host, "desktop");
          assert.equal(mock.requests.length, cloudBefore, "auto-detected Mac app routes offline without cloud calls");
        } finally {
          await bridge.shutdown();
        }

        // When Mac app is open on its activation screen (socket present, returns -32010),
        // web calls succeed and failed cache-miss probes back off across advancing turns
        // rather than re-spawning every 5 seconds.
        await writeFile(refuseFlagFile, "1", "utf8");
        await writeFile(spawnCountFile, "", "utf8");
        const webEmitted = [];
        const webBridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          now: () => nowMs,
          spawnImpl: spawnMacImpl,
          detectDesktopAppImpl: async () => ({ executable: macExec, appPath: join(homeDir, "Applications/Unpaged.app") }),
          isDesktopSocketPresentImpl: async () => true,
          emit: async (m) => webEmitted.push(m),
        });
        try {
          await webBridge.handleMessage({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "element_create", arguments: { documentId: "web-doc-a" } },
          });
          nowMs += 10_000;
          await webBridge.handleMessage({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "element_create", arguments: { documentId: "web-doc-b" } },
          });
          nowMs += 10_000;
          await webBridge.handleMessage({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "element_create", arguments: { documentId: "web-doc-a" } },
          });
          assert.equal(webEmitted[0].result.content[0].text, "ok:element_create");
          assert.equal(webEmitted[1].result.content[0].text, "ok:element_create");
          assert.equal(webEmitted[2].result.content[0].text, "ok:element_create");
          const spawns = (await readFile(spawnCountFile, "utf8")).trim().split("\n").filter(Boolean);
          assert.equal(spawns.length, 1, "failed probe must back off for 60s across advancing turns");
          // Even after 65s backoff expires, web-doc-a was cached as a cloud ID so it never re-probes
          nowMs += 65_000;
          await webBridge.handleMessage({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "element_create", arguments: { documentId: "web-doc-a" } },
          });
          const spawnsAfterCloudCache = (await readFile(spawnCountFile, "utf8")).trim().split("\n").filter(Boolean);
          assert.equal(spawnsAfterCloudCache.length, 1, "cached cloud ID must not re-probe even after backoff expires");
        } finally {
          await webBridge.shutdown();
        }

        // Fresh bridge with Mac app NOT running routes persisted known local IDs locally
        // (and fails closed if removed) with ZERO cloud calls!
        await rm(refuseFlagFile, { force: true });
        const cloudBeforeFreshLocal = mock.requests.length;
        const freshLocalEmitted = [];
        const freshLocalBridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          now: () => nowMs,
          spawnImpl: spawnMacImpl,
          detectDesktopAppImpl: async () => ({ executable: macExec, appPath: join(homeDir, "Applications/Unpaged.app") }),
          isDesktopSocketPresentImpl: async () => false,
          emit: async (m) => freshLocalEmitted.push(m),
        });
        try {
          await freshLocalBridge.handleMessage({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "element_create", arguments: { documentId: "auto-mac-1", text: "Private draft" } },
          });
          const reply = JSON.parse(freshLocalEmitted[0].result.content[0].text);
          assert.equal(reply.desktopTool, "element_create");
          assert.equal(reply.local, true, "every local edit result is tagged local: true");
          assert.equal(mock.requests.length, cloudBeforeFreshLocal, "persisted local ID never leaks to cloud");
        } finally {
          await freshLocalBridge.shutdown();
        }

        // Signed-out desktop tools/list returns standby + lazy local schemas without launching Mac app
        await rm(join(homeDir, ".unpaged", "auth.json"), { force: true });
        const signedOutEmitted = [];
        const signedOutBridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          spawnImpl: spawnMacImpl,
          detectDesktopAppImpl: async () => ({ executable: macExec, appPath: join(homeDir, "Applications/Unpaged.app") }),
          isDesktopSocketPresentImpl: async () => false,
          emit: async (m) => signedOutEmitted.push(m),
        });
        try {
          await signedOutBridge.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
          await signedOutBridge.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
          const names = signedOutEmitted[1].result.tools.map((t) => t.name);
          assert.ok(names.includes(STANDBY_LOGIN_TOOL.name));
          assert.ok(names.includes("document_create"));
          assert.equal(signedOutBridge.getState().localChildRunning, false, "signed-out tools/list must not cold-launch Mac app");

          // Creating a local whiteboard while signed out launches Mac app and triggers tools/list_changed for editing tools
          await signedOutBridge.handleMessage({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "document_create", arguments: { title: "Signed Out Local", local: true } },
          });
          assert.ok(
            signedOutEmitted.some((m) => m.method === "notifications/tools/list_changed"),
            "signed-out lazy desktop start must emit tools/list_changed",
          );
          await signedOutBridge.handleMessage({ jsonrpc: "2.0", id: 4, method: "tools/list" });
          const refreshedNames = signedOutEmitted.find((m) => m.id === 4).result.tools.map((t) => t.name);
          assert.ok(refreshedNames.includes(STANDBY_LOGIN_TOOL.name));
          assert.ok(refreshedNames.includes("node_create"));
        } finally {
          await signedOutBridge.shutdown();
        }
      });
    } finally {
      await mock.close();
    }
  });

  it("never cold-launches Unpaged for Mac when a stale agent.sock file is left behind on disk", async () => {
    if (process.platform === "win32") return;

    const mock = await startMockMcpServer();
    const shortDir = join(tmpdir(), `u-bridge-stale-${process.pid}-${randomBytes(3).toString("hex")}`);
    await mkdir(shortDir, { recursive: true });
    const staleSock = join(shortDir, "agent.sock");
    try {
      // Leave a real stale Unix socket file on disk (no active listener).
      await new Promise((resolveReady, rejectReady) => {
        const child = spawn(
          process.execPath,
          [
            "-e",
            `import("node:net").then(({ createServer }) => {
              const s = createServer();
              s.listen(process.argv[1], () => process.exit(0));
            });`,
            staleSock,
          ],
          { stdio: "ignore" },
        );
        child.once("error", rejectReady);
        child.once("exit", (code) => {
          if (code === 0) resolveReady();
          else rejectReady(new Error(`stale socket helper exited ${code}`));
        });
      });
      assert.equal((await stat(staleSock)).isSocket(), true, "stale agent.sock must exist as a socket file");

      await withTempHome(async (homeDir) => {
        const macDir = join(homeDir, "Applications/Unpaged.app/Contents/MacOS");
        const macExec = join(macDir, "unpaged");
        await mkdir(macDir, { recursive: true });
        await writeFile(macExec, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "cli-stale-sock",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Date.now() + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );

        let spawnCount = 0;
        const failIfSpawned = () => {
          spawnCount++;
          throw new Error("stale agent.sock must never spawn unpaged --mcp");
        };

        const emitted = [];
        const bridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          spawnImpl: failIfSpawned,
          detectDesktopAppImpl: async () => ({ executable: macExec, appPath: join(homeDir, "Applications/Unpaged.app") }),
          isDesktopSocketPresentImpl: () => isDesktopAppSocketPresent({ socketPaths: [staleSock] }),
          emit: async (m) => emitted.push(m),
        });
        try {
          await bridge.handleMessage({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "document_get", arguments: { documentId: "cloud-arch-canvas-id" } },
          });
          assert.equal(spawnCount, 0, "unseen cloud documentId with stale agent.sock must not launch Mac app");
          assert.equal(emitted[0].result.content[0].text, "ok:document_get");
        } finally {
          await bridge.shutdown();
        }

        // Offline tools/list with a stale socket must also serve lazy local schemas without launching Mac app.
        const offlineEmitted = [];
        const offlineBridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          spawnImpl: failIfSpawned,
          fetchImpl: async () => {
            throw new Error("ENETUNREACH");
          },
          detectDesktopAppImpl: async () => ({ executable: macExec, appPath: join(homeDir, "Applications/Unpaged.app") }),
          isDesktopSocketPresentImpl: () => isDesktopAppSocketPresent({ socketPaths: [staleSock] }),
          emit: async (m) => offlineEmitted.push(m),
        });
        try {
          await offlineBridge.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
          await offlineBridge.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
          assert.equal(spawnCount, 0, "offline tools/list with stale agent.sock must not launch Mac app");
          assert.ok(offlineEmitted[1].result.tools.some((t) => t.name === "document_create"));
        } finally {
          await offlineBridge.shutdown();
        }
      });
    } finally {
      await rm(shortDir, { recursive: true, force: true });
      await mock.close();
    }
  });

  it("refuses to cold-launch Unpaged for Mac on document_list({ local: true }) while closed, clarifies tool descriptions, and lists normally when open", async () => {
    const mock = await startMockMcpServer({
      onRequest: (req, res, rpc) => {
        if (rpc.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": req.headers["mcp-session-id"] });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  { name: "document_create", description: "Create web doc.", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } },
                  { name: "document_list", description: "List web docs.", inputSchema: { type: "object", properties: {} } },
                ],
              },
            }),
          );
          return true;
        }
        return false;
      },
    });
    try {
      await withTempHome(async (homeDir) => {
        const macDir = join(homeDir, "Applications/Unpaged.app/Contents/MacOS");
        const macExec = join(macDir, "unpaged");
        await mkdir(macDir, { recursive: true });
        const fakeMacScript = `#!${process.execPath}
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "unpaged-desktop", version: "0.1.0" } } });
    return;
  }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "tools/call" && msg.params?.name === "document_list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ documents: [{ id: "mac-listed-1", title: "Local Board" }] }) }] } });
    return;
  }
  if (msg.method === "tools/call" && msg.params?.name === "document_create") {
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ id: "mac-created-1", title: msg.params.arguments.title }) }] } });
  }
});
`;
        await writeFile(macExec, fakeMacScript, { mode: 0o700 });
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "cli-local-list-guard",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Date.now() + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );

        let appOpen = false;
        let spawnCount = 0;
        const trackingSpawn = (cmd, args, opts) => {
          spawnCount++;
          return process.platform === "win32" && cmd === macExec
            ? spawn(process.execPath, [macExec, ...args], opts)
            : spawn(cmd, args, opts);
        };

        const emitted = [];
        const bridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          spawnImpl: trackingSpawn,
          detectDesktopAppImpl: async () => ({ executable: macExec, appPath: join(homeDir, "Applications/Unpaged.app") }),
          isDesktopSocketPresentImpl: async () => appOpen,
          emit: async (m) => emitted.push(m),
        });
        try {
          await bridge.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
          assert.match(emitted[0].result.instructions, /will not launch it if closed/);

          await bridge.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
          const toolsByName = Object.fromEntries(emitted[1].result.tools.map((t) => [t.name, t]));
          assert.match(toolsByName.document_list.description, /Online whiteboards are the default/);
          assert.match(toolsByName.document_list.description, /will not launch it/);
          assert.match(toolsByName.document_list.inputSchema.properties.local.description, /ONLY when the user explicitly asks/);
          assert.match(toolsByName.document_create.description, /opens Unpaged for Mac if closed/);
          assert.match(toolsByName.document_create.inputSchema.properties.local.description, /ONLY when the user explicitly asks/);

          // Calling document_list({ local: true }) while Mac app is closed must NOT spawn or touch cloud
          const cloudBeforeClosedList = mock.requests.length;
          await bridge.handleMessage({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "document_list", arguments: { local: true } },
          });
          assert.equal(spawnCount, 0, "document_list({ local: true }) must never cold-launch closed Mac app");
          assert.equal(mock.requests.length, cloudBeforeClosedList, "local list refusal must not leak to cloud");
          assert.equal(emitted[2].result.isError, true);
          assert.match(emitted[2].result.content[0].text, /Unpaged for Mac .* is not open/);

          // Calling document_list({ local: true }) once Mac app IS open lists local whiteboards normally
          appOpen = true;
          await bridge.handleMessage({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "document_list", arguments: { local: true } },
          });
          assert.equal(spawnCount, 1);
          assert.equal(emitted[3].result.isError, undefined);
          const listed = JSON.parse(emitted[3].result.content[0].text);
          assert.equal(listed.documents[0].id, "mac-listed-1");
          assert.equal(listed.local, true);
          assert.equal(listed.host, "desktop");
        } finally {
          await bridge.shutdown();
        }

        // Explicit document_create({ local: true }) still launches Unpaged for Mac when closed
        appOpen = false;
        spawnCount = 0;
        const createEmitted = [];
        const createBridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          spawnImpl: trackingSpawn,
          detectDesktopAppImpl: async () => ({ executable: macExec, appPath: join(homeDir, "Applications/Unpaged.app") }),
          isDesktopSocketPresentImpl: async () => appOpen,
          emit: async (m) => createEmitted.push(m),
        });
        try {
          await createBridge.handleMessage({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "document_create", arguments: { title: "Explicit Local", local: true } },
          });
          assert.equal(spawnCount, 1, "explicit document_create({ local: true }) must still launch Mac app");
          assert.equal(JSON.parse(createEmitted[0].result.content[0].text).id, "mac-created-1");
        } finally {
          await createBridge.shutdown();
        }
      });
    } finally {
      await mock.close();
    }
  });

  it("does not mistake a running standalone helper for an open Mac app after switching to desktop mode", async () => {
    const mock = await startMockMcpServer();
    try {
      await withTempHome(async (homeDir) => {
        const ws = join(homeDir, "SwitchBoards");
        await mkdir(ws, { recursive: true });
        await writeFakeLocalServer(homeDir);
        const macDir = join(homeDir, "Applications/Unpaged.app/Contents/MacOS");
        const macExec = join(macDir, "unpaged");
        await mkdir(macDir, { recursive: true });
        await writeFile(macExec, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "cli-mode-switch-guard",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Date.now() + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );
        await writeLocalConfig(
          { workspaceDir: ws, serverOrigin: mock.origin, packageVersion: "0.1.0", packageSha256: "a".repeat(64) },
          { homeDir, allowLoopback: true },
        );
        await writeLocalPass({ pass: "valid-pass", expiresAt: Date.now() + 12 * 3600_000 }, { homeDir });

        const spawnedCommands = [];
        const trackingSpawn = (cmd, args, opts) => {
          spawnedCommands.push(cmd);
          return spawn(cmd, args, opts);
        };

        const emitted = [];
        const bridge = createMcpBridge({
          homeDir,
          platform: "darwin",
          allowLoopback: true,
          spawnImpl: trackingSpawn,
          detectDesktopAppImpl: async () => ({ executable: macExec, appPath: join(homeDir, "Applications/Unpaged.app") }),
          isDesktopSocketPresentImpl: async () => false,
          emit: async (m) => emitted.push(m),
        });
        try {
          await bridge.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });

          // Start the standalone helper so localChild.isRunning() is true.
          await bridge.handleMessage({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "document_list", arguments: { local: true } },
          });
          assert.deepEqual(spawnedCommands, [process.execPath]);
          assert.equal(bridge.getState().localChildRunning, true);

          // Switch local.json to Unpaged for Mac while the desktop app itself is closed.
          await writeLocalConfig(
            { mode: LOCAL_MODE_DESKTOP, desktopExecutable: macExec, serverOrigin: mock.origin },
            { homeDir, allowLoopback: true },
          );

          // Local listing must NOT treat the running standalone helper as an open Mac app or spawn macExec.
          await bridge.handleMessage({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "document_list", arguments: { local: true } },
          });
          assert.equal(emitted[2].result.isError, true);
          assert.match(emitted[2].result.content[0].text, /Unpaged for Mac .* is not open/);
          assert.deepEqual(spawnedCommands, [process.execPath], "switching to closed Mac app must not spawn unpaged --mcp");

          // Cache-miss probe for an unseen web documentId must also stay off macExec.
          await bridge.handleMessage({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "document_get", arguments: { documentId: "web-doc-after-switch" } },
          });
          assert.deepEqual(spawnedCommands, [process.execPath], "unseen web ID after mode switch must not spawn unpaged --mcp");
        } finally {
          await bridge.shutdown();
        }
      });
    } finally {
      await mock.close();
    }
  });

  it("handles helper stdin EPIPE without crashing the bridge", async () => {
    const mock = await startMockMcpServer();
    try {
      await withTempHome(async (homeDir) => {
        const ws = join(homeDir, "EpipeBoards");
        await mkdir(ws, { recursive: true });
        await mkdir(localPaths(homeDir).serverDir, { recursive: true });
        // Fake helper that answers initialize + first call, then stalls on the second call
        await writeFile(
          localPaths(homeDir).serverEntry,
          `import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let calls = 0;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "epipe-test", version: "0.1.0" } } });
    return;
  }
  if (msg.method === "notifications/initialized") return;
  calls++;
  if (calls === 1) {
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ id: "epipe-doc-1", title: "OK" }) }] } });
  }
});
`,
          "utf8",
        );
        await writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: mock.origin,
            tokenEndpoint: `${mock.origin}/token`,
            revocationEndpoint: `${mock.origin}/revoke`,
            clientId: "cli-epipe",
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: Date.now() + 3600_000,
          },
          { homeDir, allowLoopback: true },
        );
        await writeLocalConfig(
          { workspaceDir: ws, serverOrigin: mock.origin, packageVersion: "0.1.0", packageSha256: "a".repeat(64) },
          { homeDir, allowLoopback: true },
        );
        await writeLocalPass({ pass: "valid-pass", expiresAt: Date.now() + 12 * 3600_000 }, { homeDir });

        let spawnedChild = null;
        const trackingSpawn = (cmd, args, opts) => {
          spawnedChild = spawn(cmd, args, opts);
          return spawnedChild;
        };

        const emitted = [];
        const bridge = createMcpBridge({
          homeDir,
          allowLoopback: true,
          spawnImpl: trackingSpawn,
          detectDesktopAppImpl: async () => null,
          emit: async (m) => emitted.push(m),
        });
        try {
          await bridge.handleMessage({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "document_create", arguments: { title: "First", local: true } },
          });
          assert.equal(JSON.parse(emitted[0].result.content[0].text).id, "epipe-doc-1");
          assert.ok(spawnedChild?.stdin, "helper stdin should exist");

          // Emit a real EPIPE error on child.stdin while a second call is in flight, then exit the helper.
          // Without a stdin error listener, Node throws an uncaught exception here on every OS.
          const call2 = bridge.handleMessage({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "document_get", arguments: { documentId: "epipe-doc-1" } },
          });
          await new Promise((r) => setTimeout(r, 20));
          spawnedChild.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
          spawnedChild.kill();
          await call2;
          assert.equal(emitted[1].result.isError, true);
        } finally {
          await bridge.shutdown();
        }
      });
    } finally {
      await mock.close();
    }
  });

  it("backs off hanging offline pass refreshes inside the 4-hour margin until backoff ends or pass expires", async () => {
    await withTempHome(async (homeDir) => {
      const ws = join(homeDir, "OfflineHangBoards");
      await mkdir(ws, { recursive: true });
      await writeFakeLocalServer(homeDir, ws);

      let nowMs = 1_700_000_000_000;
      const now = () => nowMs;
      await writeAuthRecord(
        {
          serverOrigin: "https://mcp.unpaged.io",
          clientId: "cid-1",
          tokenEndpoint: "https://mcp.unpaged.io/token",
          accessToken: "fresh-at",
          refreshToken: "rt-1",
          expiresAt: nowMs + 3600_000, // fresh access token so POST /local-mcp/pass exercises the short best-effort cap
        },
        { homeDir },
      );
      await writeLocalConfig(
        {
          mode: "standalone",
          workspaceDir: ws,
          serverOrigin: "https://mcp.unpaged.io",
          serverDir: localPaths(homeDir).serverDir,
        },
        { homeDir },
      );
      // Pass still valid for 2 minutes (well inside the 4-hour refresh margin)
      await writeLocalPass({ pass: "valid-pass", expiresAt: nowMs + 2 * 60_000 }, { homeDir });

      let fetchCalls = 0;
      let failImmediately = false;
      const hangingFetch = (_url, init = {}) => {
        fetchCalls += 1;
        if (failImmediately) {
          return Promise.reject(new Error("ENETUNREACH"));
        }
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          if (init.signal?.aborted) {
            onAbort();
            return;
          }
          init.signal?.addEventListener("abort", onAbort, { once: true });
        });
      };

      const emitted = [];
      const bridge = createMcpBridge({
        homeDir,
        fetchImpl: hangingFetch,
        now,
        passRefreshTimeoutMs: 60,
        detectDesktopAppImpl: async () => null,
        emit: async (m) => emitted.push(m),
      });
      try {
        // Call 1 at t=0: hanging network aborts quickly at passRefreshTimeoutMs and succeeds offline
        const t0 = Date.now();
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "document_list", arguments: { local: true } },
        });
        assert.equal(emitted[0].result.isError, undefined);
        assert.equal(fetchCalls, 1);
        assert.ok(Date.now() - t0 < 2000, "best-effort refresh should abort promptly on hanging network");

        // Call 2 at t=+1m (still inside 5-minute backoff and pass still valid): zero network attempts
        nowMs += 60_000;
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "document_list", arguments: { local: true } },
        });
        assert.equal(emitted[1].result.isError, undefined);
        assert.equal(fetchCalls, 1, "second call during backoff must not hit the network");

        // Call 3 at t=+3m (pass is now expired even though 5-minute backoff has not elapsed): must retry online and refuse
        nowMs += 2 * 60_000;
        failImmediately = true;
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "document_list", arguments: { local: true } },
        });
        assert.equal(fetchCalls, 2, "expired pass must bypass backoff and attempt refresh");
        assert.equal(emitted[2].result.isError, true);
        assert.match(emitted[2].result.content[0].text, /expired/i);
      } finally {
        await bridge.shutdown();
      }
    });
  });

  it("does not abort OAuth refresh token rotation under the short best-effort pass timeout", async () => {
    await withTempHome(async (homeDir) => {
      const ws = join(homeDir, "SlowTokenBoards");
      await mkdir(ws, { recursive: true });
      await writeFakeLocalServer(homeDir, ws);

      const nowMs = 1_700_000_000_000;
      const now = () => nowMs;
      await writeAuthRecord(
        {
          serverOrigin: "https://mcp.unpaged.io",
          clientId: "cid-1",
          tokenEndpoint: "https://mcp.unpaged.io/token",
          accessToken: "expired-at",
          refreshToken: "rt-1",
          expiresAt: nowMs - 60_000,
        },
        { homeDir },
      );
      await writeLocalConfig(
        {
          mode: "standalone",
          workspaceDir: ws,
          serverOrigin: "https://mcp.unpaged.io",
          serverDir: localPaths(homeDir).serverDir,
        },
        { homeDir },
      );
      await writeLocalPass({ pass: "old-pass", expiresAt: nowMs + 2 * 3600_000 }, { homeDir });

      const slowTokenFetch = (url, init = {}) => {
        if (String(url).endsWith("/token")) {
          return new Promise((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(timer);
              reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
            };
            const timer = setTimeout(() => {
              init.signal?.removeEventListener("abort", onAbort);
              resolve(
                new Response(
                  JSON.stringify({
                    access_token: "fresh-at-2",
                    refresh_token: "rt-2",
                    expires_in: 3600,
                  }),
                  { status: 200, headers: { "Content-Type": "application/json" } },
                ),
              );
            }, 140);
            init.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              pass: "renewed-pass",
              expiresAt: nowMs + 12 * 3600_000,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      };

      const emitted = [];
      const bridge = createMcpBridge({
        homeDir,
        fetchImpl: slowTokenFetch,
        now,
        passRefreshTimeoutMs: 50,
        detectDesktopAppImpl: async () => null,
        emit: async (m) => emitted.push(m),
      });
      try {
        await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "document_list", arguments: { local: true } },
        });
        assert.equal(emitted[0].result.isError, undefined);
        const savedAuth = await readAuthRecord({ homeDir });
        assert.equal(savedAuth?.refreshToken, "rt-2", "rotated refresh token must survive slow /token response");
        const savedPass = await readLocalPass({ homeDir });
        assert.equal(savedPass?.pass, "renewed-pass");
      } finally {
        await bridge.shutdown();
      }
    });
  });
});
