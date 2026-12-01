import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { AUTH_SCHEMA_VERSION, writeAuthRecord } from "./auth-store.mjs";
import { CLI_VERSION, parseCliArgs, runCli } from "./cli.mjs";

async function withTempHome(fn) {
  const dir = await mkdtemp(join(tmpdir(), "unpaged-cli-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeIo() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (d) => (out += d.toString("utf8")));
  stderr.on("data", (d) => (err += d.toString("utf8")));
  return { stdout, stderr, getOut: () => out, getErr: () => err };
}

describe("cli argument parsing and version sync", () => {
  it("keeps CLI_VERSION synchronized with package.json", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(CLI_VERSION, pkg.version);
  });

  it("includes every runtime src module imported by bin/ and src/ in package.json files", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    const shipped = new Set(pkg.files);
    const queue = [new URL("../bin/unpaged-cli.mjs", import.meta.url)];
    const visited = new Set();
    while (queue.length > 0) {
      const currentUrl = queue.shift();
      if (visited.has(currentUrl.href)) continue;
      visited.add(currentUrl.href);
      const source = await readFile(currentUrl, "utf8");
      for (const match of source.matchAll(/from\s+["'](\.[^"']+\.mjs)["']/g)) {
        const targetUrl = new URL(match[1], currentUrl);
        const rel = targetUrl.pathname.split("/packages/unpaged-cli/")[1];
        assert.ok(rel, `Could not resolve relative package path for ${match[1]}`);
        assert.ok(
          shipped.has(rel) || shipped.has(`${rel.split("/")[0]}/`),
          `Missing runtime file "${rel}" in packages/unpaged-cli/package.json "files" array`,
        );
        queue.push(targetUrl);
      }
    }
  });

  it("parses default install, subcommands, and flags", () => {
    assert.deepEqual(parseCliArgs([]), {
      command: "install",
      options: { yes: false, noBrowser: false, forceLogin: false, json: false, help: false, version: false, only: null },
    });
    const parsed = parseCliArgs(["update", "--only=claude,agy", "-y"]);
    assert.equal(parsed.command, "update");
    assert.equal(parsed.options.yes, true);
    assert.deepEqual(parsed.options.only, ["claude", "antigravity"]);
    assert.throws(() => parseCliArgs(["unknown-cmd"]), /Unknown command/);
    assert.throws(() => parseCliArgs(["--bogus"]), /Unknown option/);
  });
});

describe("runCli flows", () => {
  it("runs single login and installs across all detected supported agents", async () => {
    await withTempHome(async (homeDir) => {
      const io = makeIo();
      let loginCalls = 0;
      const applied = [];

      const code = await runCli(["--yes"], {
        stdout: io.stdout,
        stderr: io.stderr,
        isTTY: false,
        homeDir,
        nodeMajor: 24,
        platform: "darwin",
        loginImpl: async ({ onAuthorizeUrl }) => {
          loginCalls++;
          onAuthorizeUrl({ authorizeUrl: "https://mcp.unpaged.io/authorize", browserOpened: true });
          return { auth: { accessToken: "secret-never-printed" }, browserOpened: true };
        },
        detectAgentsImpl: async () => [
          { id: "claude", label: "Claude Code", detected: true, supported: true, unsupportedReason: null, binaryPath: "/bin/claude", installed: false, version: null },
          { id: "antigravity", label: "Antigravity", detected: true, supported: true, unsupportedReason: null, binaryPath: "/bin/agy", installed: false, version: null },
          { id: "codex", label: "Codex", detected: true, supported: true, unsupportedReason: null, binaryPath: "/bin/codex", installed: false, version: null },
          { id: "copilot", label: "GitHub Copilot", detected: false, supported: true, unsupportedReason: null, binaryPath: null, installed: false, version: null },
        ],
        applyAgentActionImpl: async (agent, action) => {
          applied.push([agent.id, action]);
          return {
            id: agent.id,
            label: agent.label,
            action: "install",
            ok: true,
            postInstallNote: agent.id === "codex" ? 'Codex: open "/hooks"' : null,
          };
        },
      });

      assert.equal(code, 0);
      assert.equal(loginCalls, 1);
      assert.deepEqual(applied, [
        ["claude", "install"],
        ["antigravity", "install"],
        ["codex", "install"],
      ]);
      assert.match(io.getOut(), /Signed in to Unpaged/);
      assert.match(io.getOut(), /Installed Unpaged plugin for Claude Code/);
      assert.match(io.getOut(), /\/hooks/);
      assert.doesNotMatch(io.getOut(), /secret-never-printed/);
    });
  });

  it("updates installed agents without prompting to sign in again and preserves auth", async () => {
    await withTempHome(async (homeDir) => {
      await writeAuthRecord(
        {
          schemaVersion: AUTH_SCHEMA_VERSION,
          serverOrigin: "https://mcp.unpaged.io",
          tokenEndpoint: "https://mcp.unpaged.io/token",
          revocationEndpoint: "https://mcp.unpaged.io/revoke",
          clientId: "cli-1",
          accessToken: "tok",
          refreshToken: "ref",
          expiresAt: Date.now() + 3600_000,
        },
        { homeDir },
      );

      const io = makeIo();
      let loginCalls = 0;
      const applied = [];

      const code = await runCli(["update", "--yes"], {
        stdout: io.stdout,
        stderr: io.stderr,
        homeDir,
        nodeMajor: 24,
        platform: "darwin",
        loginImpl: async () => {
          loginCalls++;
          throw new Error("should not call login during update");
        },
        detectAgentsImpl: async () => [
          { id: "claude", label: "Claude Code", detected: true, supported: true, unsupportedReason: null, binaryPath: "/bin/claude", installed: true, version: "1.23.2" },
          { id: "antigravity", label: "Antigravity", detected: true, supported: true, unsupportedReason: null, binaryPath: "/bin/agy", installed: false, version: null },
        ],
        applyAgentActionImpl: async (agent, action) => {
          applied.push([agent.id, action]);
          return { id: agent.id, label: agent.label, action: "update", ok: true, postInstallNote: null };
        },
      });

      assert.equal(code, 0);
      assert.equal(loginCalls, 0);
      assert.deepEqual(applied, [["claude", "update"]]);
      assert.match(io.getOut(), /Updated Unpaged plugin for Claude Code/);
    });
  });

  it("supports status --json without exposing credentials and logout", async () => {
    await withTempHome(async (homeDir) => {
      await writeAuthRecord(
        {
          schemaVersion: AUTH_SCHEMA_VERSION,
          serverOrigin: "https://mcp.unpaged.io",
          tokenEndpoint: "https://mcp.unpaged.io/token",
          revocationEndpoint: "https://mcp.unpaged.io/revoke",
          clientId: "cli-1",
          accessToken: "super-secret-access",
          refreshToken: "super-secret-refresh",
          expiresAt: Date.now() + 3600_000,
        },
        { homeDir },
      );

      const statusIo = makeIo();
      const statusCode = await runCli(["status", "--json"], {
        stdout: statusIo.stdout,
        stderr: statusIo.stderr,
        homeDir,
        detectAgentsImpl: async () => [
          { id: "claude", label: "Claude Code", detected: true, supported: true, unsupportedReason: null, binaryPath: "/bin/claude", installed: true, version: "1.24.0" },
        ],
      });
      assert.equal(statusCode, 0);
      assert.doesNotMatch(statusIo.getOut(), /super-secret/);
      const parsed = JSON.parse(statusIo.getOut());
      assert.equal(parsed.auth.status, "ok");
      assert.equal(parsed.agents[0].version, "1.24.0");

      const logoutIo = makeIo();
      const logoutCode = await runCli(["logout"], {
        stdout: logoutIo.stdout,
        stderr: logoutIo.stderr,
        homeDir,
        logoutImpl: async () => ({ hadAuth: true, revokedOnServer: true }),
      });
      assert.equal(logoutCode, 0);
      assert.match(logoutIo.getOut(), /revoked the shared sign-in/);
    });
  });

  it("keeps shared login when no supported CLI is found on PATH", async () => {
    await withTempHome(async (homeDir) => {
      const io = makeIo();
      const code = await runCli(["--yes"], {
        stdout: io.stdout,
        stderr: io.stderr,
        homeDir,
        loginImpl: async () => ({ auth: { accessToken: "t" }, browserOpened: true }),
        detectAgentsImpl: async () => [
          { id: "claude", label: "Claude Code", detected: false, supported: true, unsupportedReason: null, binaryPath: null, installed: false, version: null },
        ],
      });
      assert.equal(code, 0);
      assert.match(io.getOut(), /Your Unpaged sign-in is saved/);
      assert.match(io.getOut(), /GitHub Copilot desktop/);
    });
  });

  it("refuses Node < 22 cleanly", async () => {
    const io = makeIo();
    const code = await runCli([], { stdout: io.stdout, stderr: io.stderr, nodeMajor: 20 });
    assert.equal(code, 1);
    assert.match(io.getErr(), /Node\.js 22 or newer/);
  });

  it("returns non-zero when --only includes a missing agent alongside a detected one", async () => {
    await withTempHome(async (homeDir) => {
      const io = makeIo();
      const code = await runCli(["update", "--only=claude,copilot", "--yes"], {
        stdout: io.stdout,
        stderr: io.stderr,
        homeDir,
        nodeMajor: 24,
        platform: "darwin",
        detectAgentsImpl: async () => [
          { id: "claude", label: "Claude Code", detected: true, supported: true, unsupportedReason: null, binaryPath: "/bin/claude", installed: true, version: "1.24.0" },
          { id: "copilot", label: "GitHub Copilot", detected: false, supported: true, unsupportedReason: null, binaryPath: null, installed: false, version: null },
        ],
        applyAgentActionImpl: async (agent) => ({ id: agent.id, label: agent.label, action: "update", ok: true, postInstallNote: null }),
      });
      assert.equal(code, 1);
      assert.match(io.getOut(), /Updated Unpaged plugin for Claude Code/);
      assert.match(io.getErr(), /Skipped GitHub Copilot/);
    });
  });
});
