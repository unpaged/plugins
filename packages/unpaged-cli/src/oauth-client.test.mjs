import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readAuthRecord } from "./auth-store.mjs";
import {
  base64Url,
  generatePkce,
  loginWithOAuth,
  logoutAndRevoke,
  parseCallbackInput,
} from "./oauth-client.mjs";

async function withTempHome(fn) {
  const dir = await mkdtemp(join(tmpdir(), "unpaged-oauth-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function startMockOAuthServer() {
  const state = {
    registeredClients: [],
    issuedCodes: new Map(),
    revokedTokens: [],
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const { port } = server.address();
      const origin = `http://127.0.0.1:${port}`;

      if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
            revocation_endpoint: `${origin}/revoke`,
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/register") {
        const meta = JSON.parse(bodyStr);
        assert.equal(meta.token_endpoint_auth_method, "none");
        const clientId = `client-${state.registeredClients.length + 1}`;
        state.registeredClients.push({ clientId, ...meta });
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ client_id: clientId, redirect_uris: meta.redirect_uris }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/token") {
        const params = new URLSearchParams(bodyStr);
        assert.equal(params.get("grant_type"), "authorization_code");
        const code = params.get("code");
        const expected = state.issuedCodes.get(code);
        assert.ok(expected, "unknown auth code");
        assert.equal(params.get("client_id"), expected.clientId);
        assert.equal(params.get("redirect_uri"), expected.redirectUri);
        const computedChallenge = base64Url(createHash("sha256").update(params.get("code_verifier")).digest());
        assert.equal(computedChallenge, expected.codeChallenge);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "jwt-access-1",
            refresh_token: "opaque-refresh-1",
            expires_in: 3600,
            token_type: "bearer",
            scope: "unpaged",
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/revoke") {
        const params = new URLSearchParams(bodyStr);
        state.revokedTokens.push({
          token: params.get("token"),
          clientId: params.get("client_id"),
          hint: params.get("token_type_hint"),
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe("oauth-client PKCE + DCR + loopback login and logout", () => {
  it("generates S256 PKCE verifier matching challenge", () => {
    const pkce = generatePkce();
    assert.equal(pkce.codeChallengeMethod, "S256");
    const recomputed = base64Url(createHash("sha256").update(pkce.codeVerifier).digest());
    assert.equal(recomputed, pkce.codeChallenge);
    assert.ok(pkce.state.length >= 32);
  });

  it("rejects mismatched state in manual callback input", () => {
    assert.throws(
      () => parseCallbackInput("http://127.0.0.1:9999/callback?code=abc&state=wrong", "expected"),
      /state mismatch/i,
    );
    assert.equal(
      parseCallbackInput("http://127.0.0.1:9999/callback?code=abc123&state=expected", "expected"),
      "abc123",
    );
  });

  it("completes browser loopback login, stores auth.json, and revokes on logout", async () => {
    const mock = await startMockOAuthServer();
    try {
      await withTempHome(async (homeDir) => {
        const result = await loginWithOAuth({
          serverOrigin: mock.origin,
          homeDir,
          allowLoopback: true,
          openBrowser: async (authorizeUrl) => {
            const parsed = new URL(authorizeUrl);
            const code = "auth-code-001";
            mock.state.issuedCodes.set(code, {
              clientId: parsed.searchParams.get("client_id"),
              redirectUri: parsed.searchParams.get("redirect_uri"),
              codeChallenge: parsed.searchParams.get("code_challenge"),
            });
            const cb = new URL(parsed.searchParams.get("redirect_uri"));
            cb.searchParams.set("code", code);
            cb.searchParams.set("state", parsed.searchParams.get("state"));
            // Send wrong state first to verify loopback ignores bad state without completing.
            const badCb = new URL(parsed.searchParams.get("redirect_uri"));
            badCb.searchParams.set("code", "bad");
            badCb.searchParams.set("state", "wrong-state");
            const badRes = await fetch(badCb.href);
            assert.equal(badRes.status, 400);

            const okRes = await fetch(cb.href);
            assert.equal(okRes.status, 200);
            return true;
          },
        });

        assert.equal(result.browserOpened, true);
        assert.equal(result.auth.accessToken, "jwt-access-1");
        assert.equal(result.auth.refreshToken, "opaque-refresh-1");

        const persisted = await readAuthRecord({ homeDir, allowLoopback: true });
        assert.equal(persisted.clientId, "client-1");

        const logout = await logoutAndRevoke({ homeDir, allowLoopback: true });
        assert.deepEqual(logout, { hadAuth: true, revokedOnServer: true });
        assert.equal(mock.state.revokedTokens.length, 1);
        assert.equal(mock.state.revokedTokens[0].token, "opaque-refresh-1");
        assert.equal(await readAuthRecord({ homeDir, allowLoopback: true }), null);
      });
    } finally {
      await mock.close();
    }
  });

  it("supports --no-browser login by pasting the redirect URL", async () => {
    const mock = await startMockOAuthServer();
    try {
      await withTempHome(async (homeDir) => {
        let capturedAuthorizeUrl = null;
        const result = await loginWithOAuth({
          serverOrigin: mock.origin,
          homeDir,
          allowLoopback: true,
          noBrowser: true,
          onAuthorizeUrl: ({ authorizeUrl, browserOpened }) => {
            capturedAuthorizeUrl = authorizeUrl;
            assert.equal(browserOpened, false);
          },
          promptLine: async () => {
            const parsed = new URL(capturedAuthorizeUrl);
            const code = "manual-code-002";
            mock.state.issuedCodes.set(code, {
              clientId: parsed.searchParams.get("client_id"),
              redirectUri: parsed.searchParams.get("redirect_uri"),
              codeChallenge: parsed.searchParams.get("code_challenge"),
            });
            const cb = new URL(parsed.searchParams.get("redirect_uri"));
            cb.searchParams.set("code", code);
            cb.searchParams.set("state", parsed.searchParams.get("state"));
            return cb.href;
          },
        });

        assert.equal(result.browserOpened, false);
        assert.equal(result.auth.accessToken, "jwt-access-1");
      });
    } finally {
      await mock.close();
    }
  });
});
