import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  writeAuthRecord,
} from "./auth-store.mjs";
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

      const serving = serveStdio({ input, output, homeDir, allowLoopback: true });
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

        const serving = serveStdio({ input, output, homeDir, allowLoopback: true, fetchImpl: slowFetch });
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
