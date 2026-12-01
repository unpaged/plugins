import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AUTH_SCHEMA_VERSION,
  authPaths,
  deleteAuthRecord,
  ensureFreshAuth,
  normalizeAllowedEndpoint,
  normalizeAllowedOrigin,
  readAuthRecord,
  withAuthLock,
  writeAuthRecord,
} from "./auth-store.mjs";

const AUTH_STORE_URL = pathToFileURL(fileURLToPath(new URL("./auth-store.mjs", import.meta.url))).href;

async function withTempHome(fn) {
  const dir = await mkdtemp(join(tmpdir(), "unpaged-auth-store-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeRecord(overrides = {}) {
  return {
    schemaVersion: AUTH_SCHEMA_VERSION,
    serverOrigin: "https://mcp.unpaged.io",
    tokenEndpoint: "https://mcp.unpaged.io/token",
    revocationEndpoint: "https://mcp.unpaged.io/revoke",
    clientId: "client-123",
    accessToken: "access-1",
    refreshToken: "refresh-1",
    expiresAt: Date.now() + 3600_000,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("auth-store origin validation", () => {
  it("allows https://unpaged.io and subdomains and rejects untrusted hosts", () => {
    assert.equal(normalizeAllowedOrigin("https://mcp.unpaged.io/mcp"), "https://mcp.unpaged.io");
    assert.equal(normalizeAllowedOrigin("https://unpaged.io"), "https://unpaged.io");
    assert.equal(normalizeAllowedOrigin("http://mcp.unpaged.io"), null);
    assert.equal(normalizeAllowedOrigin("https://unpaged.io.attacker.example"), null);
    assert.equal(normalizeAllowedOrigin("https://user:pass@mcp.unpaged.io"), null);
    assert.equal(normalizeAllowedOrigin("http://127.0.0.1:4321"), null);
    assert.equal(normalizeAllowedOrigin("http://127.0.0.1:4321", { allowLoopback: true }), "http://127.0.0.1:4321");
    assert.equal(
      normalizeAllowedEndpoint("https://evil.example/token", "https://mcp.unpaged.io"),
      null,
    );
    assert.equal(
      normalizeAllowedEndpoint("https://mcp.unpaged.io/token", "https://mcp.unpaged.io"),
      "https://mcp.unpaged.io/token",
    );
  });
});

describe("auth-store persistence and permissions", () => {
  it("writes auth.json atomically with mode 0600 inside mode 0700 ~/.unpaged and deletes cleanly", async () => {
    await withTempHome(async (homeDir) => {
      assert.equal(await readAuthRecord({ homeDir }), null);

      const saved = await writeAuthRecord(makeRecord(), { homeDir });
      assert.equal(saved.clientId, "client-123");

      const { rootDir, authFile } = authPaths(homeDir);
      if (process.platform !== "win32") {
        const dirMode = (await stat(rootDir)).mode & 0o777;
        const fileMode = (await stat(authFile)).mode & 0o777;
        assert.equal(dirMode, 0o700);
        assert.equal(fileMode, 0o600);
      }

      const loaded = await readAuthRecord({ homeDir });
      assert.deepEqual(loaded, saved);

      assert.equal(await deleteAuthRecord({ homeDir }), true);
      assert.equal(await readAuthRecord({ homeDir }), null);
    });
  });

  it("rejects tampered auth.json pointing to an untrusted server origin", async () => {
    await withTempHome(async (homeDir) => {
      await writeAuthRecord(makeRecord(), { homeDir });
      const { authFile } = authPaths(homeDir);
      const tampered = makeRecord({
        serverOrigin: "https://evil.example",
        tokenEndpoint: "https://evil.example/token",
        revocationEndpoint: "https://evil.example/revoke",
      });
      await writeFile(authFile, JSON.stringify(tampered), "utf8");
      assert.equal(await readAuthRecord({ homeDir }), null);
    });
  });
});

describe("auth-store lock and refresh rotation", () => {
  it("reclaims a stale lock left behind by a crashed process", async () => {
    await withTempHome(async (homeDir) => {
      const { rootDir, lockFile } = authPaths(homeDir);
      await writeAuthRecord(makeRecord(), { homeDir });
      await writeFile(
        lockFile,
        JSON.stringify({ pid: 999999, host: "other-host", createdAt: Date.now() - 60_000, token: "old" }),
        "utf8",
      );
      const ran = await withAuthLock(async () => "acquired", {
        homeDir,
        staleMs: 1000,
        timeoutMs: 3000,
      });
      assert.equal(ran, "acquired");
      await assert.rejects(() => readFile(lockFile, "utf8"), { code: "ENOENT" });
      assert.ok(rootDir);
    });
  });

  it("returns expired on invalid_grant without deleting auth.json or retrying in a loop", async () => {
    await withTempHome(async (homeDir) => {
      const nowMs = 1_700_000_000_000;
      await writeAuthRecord(makeRecord({ expiresAt: nowMs - 1000 }), { homeDir });
      let calls = 0;
      const fetchImpl = async () => {
        calls++;
        return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Invalid refresh token" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      };

      const res = await ensureFreshAuth({ homeDir, fetchImpl, now: () => nowMs });
      assert.equal(res.status, "expired");
      assert.equal(res.reason, "invalid_grant");
      assert.equal(calls, 1);
      assert.notEqual(await readAuthRecord({ homeDir }), null);
    });
  });

  it("serializes two separate Node processes refreshing the same expired token against atomic rotation", async () => {
    await withTempHome(async (homeDir) => {
      let currentRefresh = "refresh-v1";
      let tokenCalls = 0;

      const server = createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", async () => {
          const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
          tokenCalls++;
          // Simulate slow network rotation so both child processes overlap.
          await new Promise((r) => setTimeout(r, 150));
          if (params.get("refresh_token") !== currentRefresh) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          currentRefresh = "refresh-v2";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "access-v2",
              refresh_token: "refresh-v2",
              expires_in: 3600,
              token_type: "bearer",
            }),
          );
        });
      });

      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      const origin = `http://127.0.0.1:${port}`;

      try {
        await writeAuthRecord(
          makeRecord({
            serverOrigin: origin,
            tokenEndpoint: `${origin}/token`,
            revocationEndpoint: `${origin}/revoke`,
            accessToken: "access-v1",
            refreshToken: "refresh-v1",
            expiresAt: Date.now() - 5000,
          }),
          { homeDir, allowLoopback: true },
        );

        const workerScript = `
          import { ensureFreshAuth } from ${JSON.stringify(AUTH_STORE_URL)};
          const res = await ensureFreshAuth({ homeDir: process.env.TEST_HOME, allowLoopback: true });
          process.stdout.write(JSON.stringify({ status: res.status, accessToken: res.auth?.accessToken, refreshed: res.refreshed, reused: res.reusedPeerRefresh }));
        `;

        const runWorker = () =>
          new Promise((resolve, reject) => {
            const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript], {
              env: { ...process.env, TEST_HOME: homeDir },
              stdio: ["ignore", "pipe", "pipe"],
            });
            let out = "";
            let err = "";
            child.stdout.on("data", (d) => (out += d.toString()));
            child.stderr.on("data", (d) => (err += d.toString()));
            child.on("close", (code) => {
              if (code !== 0) reject(new Error(`worker exit ${code}: ${err}`));
              else resolve(JSON.parse(out));
            });
          });

        const [a, b] = await Promise.all([runWorker(), runWorker()]);
        assert.equal(a.status, "ok");
        assert.equal(b.status, "ok");
        assert.equal(a.accessToken, "access-v2");
        assert.equal(b.accessToken, "access-v2");
        assert.equal(tokenCalls, 1, "only one process should hit /token under lock");
        assert.equal([a.refreshed, b.refreshed].filter(Boolean).length, 1);
        assert.equal([a.reused, b.reused].filter(Boolean).length, 1);

        const finalRecord = await readAuthRecord({ homeDir, allowLoopback: true });
        assert.equal(finalRecord.refreshToken, "refresh-v2");
        assert.equal(finalRecord.accessToken, "access-v2");
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });
});
