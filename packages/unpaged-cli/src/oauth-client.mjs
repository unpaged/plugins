// OAuth 2.1 PKCE + Dynamic Client Registration login and token revocation for
// Unpaged's hosted MCP server (`https://mcp.unpaged.io`).
//
// Zero external dependencies; requires Node.js 22+. Never logs or prints
// access tokens, refresh tokens, or authorization codes.

import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { homedir, hostname } from "node:os";
import { createInterface } from "node:readline/promises";
import {
  AUTH_SCHEMA_VERSION,
  DEFAULT_SERVER_ORIGIN,
  deleteAuthRecord,
  normalizeAllowedEndpoint,
  normalizeAllowedOrigin,
  readAuthRecord,
  withAuthLock,
  writeAuthRecord,
} from "./auth-store.mjs";

const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 15 * 1000;

export function base64Url(buffer) {
  return Buffer.from(buffer)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function generatePkce() {
  const codeVerifier = base64Url(randomBytes(32));
  const codeChallenge = base64Url(createHash("sha256").update(codeVerifier).digest());
  const state = randomBytes(24).toString("hex");
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
    state,
  };
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs = HTTP_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverOAuthMetadata(
  serverOrigin = DEFAULT_SERVER_ORIGIN,
  { fetchImpl = globalThis.fetch, allowLoopback = false } = {},
) {
  const origin = normalizeAllowedOrigin(serverOrigin, { allowLoopback });
  if (!origin) {
    throw new Error(`Unsupported Unpaged server origin: ${serverOrigin}`);
  }

  const defaults = {
    issuer: origin,
    authorizationEndpoint: `${origin}/authorize`,
    tokenEndpoint: `${origin}/token`,
    registrationEndpoint: `${origin}/register`,
    revocationEndpoint: `${origin}/revoke`,
  };

  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      `${origin}/.well-known/oauth-authorization-server`,
      { method: "GET", headers: { Accept: "application/json" } },
    );
    if (!res.ok) return defaults;
    const meta = await res.json();
    return {
      issuer: origin,
      authorizationEndpoint:
        normalizeAllowedEndpoint(meta?.authorization_endpoint, origin) ?? defaults.authorizationEndpoint,
      tokenEndpoint: normalizeAllowedEndpoint(meta?.token_endpoint, origin) ?? defaults.tokenEndpoint,
      registrationEndpoint:
        normalizeAllowedEndpoint(meta?.registration_endpoint, origin) ?? defaults.registrationEndpoint,
      revocationEndpoint:
        normalizeAllowedEndpoint(meta?.revocation_endpoint, origin) ?? defaults.revocationEndpoint,
    };
  } catch {
    return defaults;
  }
}

export async function registerOAuthClient({
  registrationEndpoint,
  redirectUri,
  clientName = `Unpaged CLI on ${hostname().split(".")[0]}`,
  fetchImpl = globalThis.fetch,
}) {
  const res = await fetchWithTimeout(fetchImpl, registrationEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });

  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok || typeof payload?.client_id !== "string" || !payload.client_id.trim()) {
    const detail = payload?.error_description || payload?.error || `HTTP ${res.status}`;
    throw new Error(`OAuth client registration failed: ${detail}`);
  }

  return {
    clientId: payload.client_id.trim(),
  };
}

export async function exchangeAuthorizationCode({
  tokenEndpoint,
  clientId,
  code,
  codeVerifier,
  redirectUri,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
}) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    client_id: clientId,
  });

  const res = await fetchWithTimeout(fetchImpl, tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
  });

  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const detail = payload?.error_description || payload?.error || `HTTP ${res.status}`;
    throw new Error(`OAuth token exchange failed: ${detail}`);
  }

  const accessToken = typeof payload?.access_token === "string" ? payload.access_token.trim() : "";
  const refreshToken = typeof payload?.refresh_token === "string" ? payload.refresh_token.trim() : "";
  const expiresInSec =
    typeof payload?.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? payload.expires_in
      : 3600;

  if (!accessToken || !refreshToken) {
    throw new Error("OAuth token exchange returned an incomplete token response");
  }

  return {
    accessToken,
    refreshToken,
    expiresAt: now() + expiresInSec * 1000,
    scope: typeof payload?.scope === "string" && payload.scope.trim() ? payload.scope.trim() : undefined,
  };
}

export function buildAuthorizeUrl({
  authorizationEndpoint,
  clientId,
  redirectUri,
  codeChallenge,
  state,
}) {
  const url = new URL(authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  return url.href;
}

export function parseCallbackInput(rawInput, expectedState) {
  const trimmed = typeof rawInput === "string" ? rawInput.trim() : "";
  if (!trimmed) {
    throw new Error("Empty callback URL");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Paste the full redirect URL from your browser address bar");
  }
  const error = parsed.searchParams.get("error");
  if (error) {
    const description = parsed.searchParams.get("error_description");
    throw new Error(description ? `Sign-in refused: ${description}` : `Sign-in refused: ${error}`);
  }
  const state = parsed.searchParams.get("state");
  if (!safeEqual(state, expectedState)) {
    throw new Error("Sign-in state mismatch — start login again");
  }
  const code = parsed.searchParams.get("code");
  if (!code || !code.trim()) {
    throw new Error("Redirect URL did not contain an authorization code");
  }
  return code.trim();
}

export function openUrlInBrowser(url, { platform = process.platform, execFileImpl = execFile } = {}) {
  return new Promise((resolve) => {
    let command;
    let args;
    if (platform === "darwin") {
      command = "open";
      args = [url];
    } else if (platform === "win32") {
      // rundll32 avoids cmd.exe interpreting '&' query separators as shell operators.
      command = "rundll32.exe";
      args = ["url.dll,FileProtocolHandler", url];
    } else {
      command = "xdg-open";
      args = [url];
    }
    try {
      const child = execFileImpl(command, args, { windowsHide: true }, (error) => {
        resolve(!error);
      });
      child?.unref?.();
    } catch {
      resolve(false);
    }
  });
}

function callbackHtml(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f6efe3; color: #3b2a1e; margin: 0; padding: 48px 24px; }
    main { max-width: 480px; margin: 0 auto; background: #fffaf1; border: 1px solid #ded0ba; border-radius: 12px; padding: 28px 32px; }
    h1 { font-size: 20px; margin: 0 0 10px; }
    p { font-size: 15px; line-height: 1.5; margin: 0; color: #4a3a2d; }
  </style>
</head>
<body>
  <main>
    <h1>${title}</h1>
    <p>${body}</p>
  </main>
</body>
</html>`;
}

export function startLoopbackCallbackServer({ expectedState, host = "127.0.0.1" }) {
  let resolveCode;
  let rejectCode;
  let settled = false;

  const codePromise = new Promise((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");

    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method not allowed");
      return;
    }

    const requestUrl = new URL(req.url || "/", `http://${host}`);
    if (requestUrl.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }

    if (settled) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(callbackHtml("Already completed", "You can close this tab and return to your terminal."));
      return;
    }

    const error = requestUrl.searchParams.get("error");
    if (error) {
      settled = true;
      const description = requestUrl.searchParams.get("error_description");
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        callbackHtml(
          "Sign-in cancelled",
          "Unpaged sign-in did not complete. Return to your terminal to try again.",
        ),
      );
      rejectCode(new Error(description ? `Sign-in refused: ${description}` : `Sign-in refused: ${error}`));
      return;
    }

    const state = requestUrl.searchParams.get("state");
    const code = requestUrl.searchParams.get("code");
    if (!safeEqual(state, expectedState) || !code || !code.trim()) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        callbackHtml(
          "Invalid sign-in response",
          "The sign-in state did not match. Return to your terminal and run login again.",
        ),
      );
      return;
    }

    settled = true;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      callbackHtml(
        "Signed in to Unpaged",
        "You can close this tab and return to your terminal.",
      ),
    );
    resolveCode(code.trim());
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not bind loopback callback port"));
        return;
      }
      resolve({
        redirectUri: `http://${host}:${address.port}/callback`,
        waitForCode: () => codePromise,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

async function defaultPromptLine(promptText, { signal } = {}) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(promptText, signal ? { signal } : undefined);
  } finally {
    rl.close();
  }
}

/**
 * Runs the complete single-browser OAuth 2.1 PKCE login flow and stores the
 * resulting credential atomically in `~/.unpaged/auth.json`.
 */
export async function loginWithOAuth({
  serverOrigin = DEFAULT_SERVER_ORIGIN,
  homeDir = homedir(),
  clientName = `Unpaged CLI on ${hostname().split(".")[0]}`,
  noBrowser = false,
  openBrowser = openUrlInBrowser,
  promptLine = defaultPromptLine,
  onAuthorizeUrl = null,
  timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  allowLoopback = false,
} = {}) {
  const metadata = await discoverOAuthMetadata(serverOrigin, { fetchImpl, allowLoopback });
  const pkce = generatePkce();
  const callbackServer = await startLoopbackCallbackServer({ expectedState: pkce.state });

  try {
    const { clientId } = await registerOAuthClient({
      registrationEndpoint: metadata.registrationEndpoint,
      redirectUri: callbackServer.redirectUri,
      clientName,
      fetchImpl,
    });

    const authorizeUrl = buildAuthorizeUrl({
      authorizationEndpoint: metadata.authorizationEndpoint,
      clientId,
      redirectUri: callbackServer.redirectUri,
      codeChallenge: pkce.codeChallenge,
      state: pkce.state,
    });

    let browserOpened = false;
    if (!noBrowser) {
      browserOpened = await openBrowser(authorizeUrl);
    }
    if (onAuthorizeUrl) {
      onAuthorizeUrl({ authorizeUrl, browserOpened, noBrowser });
    }

    let timer;
    const promptAbort = new AbortController();
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("Timed out waiting for Unpaged browser sign-in"));
      }, timeoutMs);
    });

    const racers = [callbackServer.waitForCode(), timeoutPromise];
    if (noBrowser && typeof promptLine === "function") {
      const promptPromise = Promise.resolve(
        promptLine("Paste the full redirect URL after signing in: ", { signal: promptAbort.signal }),
      ).then(
        (line) => parseCallbackInput(line, pkce.state),
        (err) => {
          if (promptAbort.signal.aborted) return new Promise(() => {});
          throw err;
        },
      );
      racers.push(promptPromise);
    }

    let code;
    try {
      code = await Promise.race(racers);
    } finally {
      clearTimeout(timer);
      promptAbort.abort();
    }

    const tokens = await exchangeAuthorizationCode({
      tokenEndpoint: metadata.tokenEndpoint,
      clientId,
      code,
      codeVerifier: pkce.codeVerifier,
      redirectUri: callbackServer.redirectUri,
      fetchImpl,
      now,
    });

    const saved = await withAuthLock(
      () =>
        writeAuthRecord(
          {
            schemaVersion: AUTH_SCHEMA_VERSION,
            serverOrigin: metadata.issuer,
            tokenEndpoint: metadata.tokenEndpoint,
            revocationEndpoint: metadata.revocationEndpoint,
            clientId,
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            expiresAt: tokens.expiresAt,
            scope: tokens.scope,
            updatedAt: new Date(now()).toISOString(),
          },
          { homeDir, allowLoopback },
        ),
      { homeDir, now },
    );

    return {
      auth: saved,
      browserOpened,
    };
  } finally {
    await callbackServer.close();
  }
}

/**
 * Revokes the stored refresh token on Unpaged's `/revoke` endpoint and deletes
 * `~/.unpaged/auth.json`. Always clears the local file even if the network
 * revoke call fails, and reports whether server revocation succeeded.
 */
export async function logoutAndRevoke({
  homeDir = homedir(),
  fetchImpl = globalThis.fetch,
  allowLoopback = false,
} = {}) {
  const existing = await readAuthRecord({ homeDir, allowLoopback });
  if (!existing) {
    return { hadAuth: false, revokedOnServer: false };
  }

  let revokedOnServer = false;
  const origin = normalizeAllowedOrigin(existing.serverOrigin, { allowLoopback });
  const revocationEndpoint = normalizeAllowedEndpoint(existing.revocationEndpoint, origin);

  if (revocationEndpoint) {
    try {
      const body = new URLSearchParams({
        token: existing.refreshToken,
        token_type_hint: "refresh_token",
        client_id: existing.clientId,
      });
      if (existing.clientSecret) {
        body.set("client_secret", existing.clientSecret);
      }
      const res = await fetchWithTimeout(fetchImpl, revocationEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: body.toString(),
      });
      revokedOnServer = res.ok;
    } catch {
      revokedOnServer = false;
    }
  }

  await withAuthLock(() => deleteAuthRecord({ homeDir }), { homeDir });
  return { hadAuth: true, revokedOnServer };
}
