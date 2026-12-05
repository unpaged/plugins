import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import {
  AUTH_SCHEMA_VERSION,
  buildProxyReexecEnv,
  normalizeProxyUrl,
  writeAuthRecord,
} from "./auth-store.mjs";
import { CLI_VERSION, parseCliArgs, runCli } from "./cli.mjs";

const execFileAsync = promisify(execFile);
const CLI_BIN_PATH = fileURLToPath(new URL("../bin/unpaged-cli.mjs", import.meta.url));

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
      assert.match(io.getErr(), /Skipped GitHub Copilot: CLI not found on PATH/);
    });
  });

  it("installs, reports status, and updates Antigravity and Claude directly without CLIs while leaving unconfigured Codex untouched", async () => {
    const buildTestTgz = ({ agyVersion, claudeVersion }) => {
      const writeOctal = (buf, start, length, value) => {
        buf.write(value.toString(8).padStart(length - 1, "0"), start, length - 1, "ascii");
        buf[start + length - 1] = 0;
      };
      const files = [
        {
          path: "plugins-main/plugins/unpaged-antigravity/plugin.json",
          content: JSON.stringify({ name: "unpaged", version: agyVersion }),
        },
        {
          path: "plugins-main/plugins/unpaged/.claude-plugin/plugin.json",
          content: JSON.stringify({ name: "unpaged", version: claudeVersion }),
        },
        {
          path: "plugins-main/plugins/unpaged/README.md",
          content: "# Unpaged\n",
        },
      ];
      const blocks = [];
      for (const f of files) {
        const content = Buffer.from(f.content, "utf8");
        const hdr = Buffer.alloc(512, 0);
        hdr.write(f.path, 0, Buffer.byteLength(f.path), "utf8");
        writeOctal(hdr, 100, 8, 0o644);
        writeOctal(hdr, 108, 8, 0);
        writeOctal(hdr, 116, 8, 0);
        writeOctal(hdr, 124, 12, content.length);
        writeOctal(hdr, 136, 12, 1_700_000_000);
        hdr.fill(0x20, 148, 156);
        hdr[156] = "0".charCodeAt(0);
        hdr.write("ustar", 257, 5, "ascii");
        hdr.write("00", 263, 2, "ascii");
        let sum = 0;
        for (let i = 0; i < 512; i++) sum += hdr[i];
        writeOctal(hdr, 148, 7, sum);
        hdr[155] = 0x20;
        blocks.push(hdr, content);
        const rem = content.length % 512;
        if (rem) blocks.push(Buffer.alloc(512 - rem, 0));
      }
      blocks.push(Buffer.alloc(1024, 0));
      return gzipSync(Buffer.concat(blocks));
    };

    await withTempHome(async (homeDir) => {
      await mkdir(join(homeDir, ".gemini", "config"), { recursive: true });
      await mkdir(join(homeDir, ".claude"), { recursive: true });

      let tgz = buildTestTgz({ agyVersion: "0.12.0", claudeVersion: "1.25.0" });
      let fetchCalls = 0;
      const fetchImpl = async () => {
        fetchCalls++;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-length": String(tgz.length) }),
          arrayBuffer: async () => tgz,
        };
      };

      const installIo = makeIo();
      const installCode = await runCli(["--yes"], {
        stdout: installIo.stdout,
        stderr: installIo.stderr,
        homeDir,
        env: { PATH: "" },
        platform: "linux",
        nodeMajor: 24,
        loginImpl: async () => ({ auth: { accessToken: "t" }, browserOpened: true }),
        fetchImpl,
      });

      assert.equal(installCode, 0);
      assert.equal(fetchCalls, 1, "should share one downloaded archive across agents");
      assert.match(installIo.getOut(), /Installed Unpaged plugin for Claude Code/);
      assert.match(installIo.getOut(), /Installed Unpaged plugin for Antigravity/);
      await assert.rejects(() => lstat(join(homeDir, ".codex")));

      const statusIo = makeIo();
      const statusCode = await runCli(["status", "--json"], {
        stdout: statusIo.stdout,
        stderr: statusIo.stderr,
        homeDir,
        env: { PATH: "" },
        platform: "linux",
        nodeMajor: 24,
      });
      assert.equal(statusCode, 0);
      const statusJson = JSON.parse(statusIo.getOut());
      const byId = Object.fromEntries(statusJson.agents.map((a) => [a.id, a]));
      assert.equal(byId.antigravity.installMode, "direct");
      assert.equal(byId.antigravity.installed, true);
      assert.equal(byId.antigravity.version, "0.12.0");
      assert.equal(byId.claude.installMode, "direct");
      assert.equal(byId.claude.installed, true);
      assert.equal(byId.claude.version, "1.25.0");
      assert.equal(byId.codex.detected, false);
      assert.equal(byId.copilot.detected, false);

      // Update picks up newer version without re-logging in.
      tgz = buildTestTgz({ agyVersion: "0.12.1", claudeVersion: "1.26.0" });
      const updateIo = makeIo();
      const updateCode = await runCli(["update", "--yes"], {
        stdout: updateIo.stdout,
        stderr: updateIo.stderr,
        homeDir,
        env: { PATH: "" },
        platform: "linux",
        nodeMajor: 24,
        fetchImpl,
      });
      assert.equal(updateCode, 0);
      assert.equal(fetchCalls, 2);
      assert.match(updateIo.getOut(), /Updated Unpaged plugin for Claude Code/);
      assert.match(updateIo.getOut(), /Updated Unpaged plugin for Antigravity/);
      const updatedManifest = JSON.parse(
        await readFile(join(homeDir, ".gemini", "config", "plugins", "unpaged", "plugin.json"), "utf8"),
      );
      assert.equal(updatedManifest.version, "0.12.1");

      // Missing requested direct-capable agent reports descriptive skip message.
      const missingDirectIo = makeIo();
      const missingDirectCode = await runCli(["update", "--only=antigravity", "--yes"], {
        stdout: missingDirectIo.stdout,
        stderr: missingDirectIo.stderr,
        homeDir: join(homeDir, "empty-home"),
        env: { PATH: "" },
        platform: "linux",
        nodeMajor: 24,
      });
      assert.equal(missingDirectCode, 1);
      assert.match(
        missingDirectIo.getErr(),
        /Skipped Antigravity: not found \(no CLI, desktop app, or config folder detected\)\./,
      );

      // Antigravity installed from Marketplace under a hash folder is skipped cleanly with exit 0 on update.
      const marketplaceHome = join(homeDir, "marketplace-home");
      await mkdir(join(marketplaceHome, ".gemini", "config", "plugins", "-1870732469773246571"), {
        recursive: true,
      });
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        join(marketplaceHome, ".gemini", "config", "plugins", "-1870732469773246571", "plugin.json"),
        JSON.stringify({ name: "unpaged", version: "0.11.0" }),
      );
      const mpUpdateIo = makeIo();
      const mpUpdateCode = await runCli(["update", "--yes"], {
        stdout: mpUpdateIo.stdout,
        stderr: mpUpdateIo.stderr,
        homeDir: marketplaceHome,
        env: { PATH: "" },
        platform: "linux",
        nodeMajor: 24,
      });
      assert.equal(mpUpdateCode, 0);
      assert.match(
        mpUpdateIo.getOut(),
        /Skipped Antigravity: installed through Antigravity Customizations \("-1870732469773246571"\)/,
      );
    });
  });
});

describe("proxy startup environment handling", () => {
  it("normalizes scheme-less proxy values and rejects unsupported or malformed URLs", () => {
    assert.equal(normalizeProxyUrl("http://proxy.corp:8080"), "http://proxy.corp:8080");
    assert.equal(normalizeProxyUrl("https://proxy.corp:8443/"), "https://proxy.corp:8443/");
    assert.equal(normalizeProxyUrl("proxy.corp:3128"), "http://proxy.corp:3128");
    assert.equal(normalizeProxyUrl("user:pass@proxy.corp:3128"), "http://user:pass@proxy.corp:3128");
    assert.equal(normalizeProxyUrl("[::1]:8080"), "http://[::1]:8080");
    assert.equal(normalizeProxyUrl("   "), null);
    assert.equal(normalizeProxyUrl("socks5://proxy.corp:1080"), null);
    assert.equal(normalizeProxyUrl("http://proxy.corp:8080/path"), null);
    assert.equal(normalizeProxyUrl("http://proxy.corp:8080?q=1"), null);
    assert.equal(normalizeProxyUrl("http://proxy.corp:8080#frag"), null);
    assert.equal(normalizeProxyUrl(":::garbage:::"), null);
  });

  it("builds a sanitized NODE_USE_ENV_PROXY=1 child env only when a valid HTTP(S) proxy is present", () => {
    assert.equal(buildProxyReexecEnv({}, []), null);
    assert.equal(buildProxyReexecEnv({ HTTPS_PROXY: "   " }, []), null);
    assert.equal(buildProxyReexecEnv({ HTTP_PROXY: "socks5://proxy:1080" }, []), null);
    assert.equal(buildProxyReexecEnv({ HTTP_PROXY: ":::bad:::" }, []), null);
    assert.equal(
      buildProxyReexecEnv({ HTTPS_PROXY: "http://proxy:8080", NODE_USE_ENV_PROXY: "1" }, []),
      null,
    );
    assert.equal(
      buildProxyReexecEnv({ HTTPS_PROXY: "http://proxy:8080", NODE_USE_ENV_PROXY: "0" }, []),
      null,
    );
    assert.equal(
      buildProxyReexecEnv({ HTTPS_PROXY: "http://proxy:8080" }, ["--use-env-proxy"]),
      null,
    );
    assert.equal(
      buildProxyReexecEnv(
        { HTTPS_PROXY: "http://proxy:8080", NODE_OPTIONS: "--use-env-proxy" },
        [],
      ),
      null,
    );

    const cleaned = buildProxyReexecEnv(
      {
        HTTPS_PROXY: "proxy.corp:8443",
        HTTP_PROXY: "http://bad.example:8080/path",
        http_proxy: "proxy.corp:3128",
        NO_PROXY: "localhost,127.0.0.1",
      },
      [],
    );
    assert.ok(cleaned);
    assert.equal(cleaned.NODE_USE_ENV_PROXY, "1");
    assert.equal(cleaned.HTTPS_PROXY, "http://proxy.corp:8443");
    assert.equal(cleaned.http_proxy, "http://proxy.corp:3128");
    assert.equal("HTTP_PROXY" in cleaned, false);
    assert.equal(cleaned.NO_PROXY, "localhost,127.0.0.1");
  });

  it("runs bin/unpaged-cli.mjs --version cleanly with scheme-less and malformed proxy vars", async () => {
    for (const proxyEnv of [
      { HTTP_PROXY: "proxy.example:3128" },
      { HTTPS_PROXY: "proxy.example:8443", HTTP_PROXY: "http://bad.example/path" },
      { HTTP_PROXY: ":::garbage:::" },
    ]) {
      const env = { PATH: process.env.PATH, ...proxyEnv };
      if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
      const { stdout } = await execFileAsync(process.execPath, [CLI_BIN_PATH, "--version"], {
        env,
        timeout: 10_000,
      });
      assert.equal(stdout.trim(), CLI_VERSION);
    }
  });

  it("normalizes scheme-less HTTPS_PROXY and routes login through it via CONNECT", async (t) => {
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
        const env = {
          PATH: process.env.PATH,
          HOME: homeDir,
          USERPROFILE: homeDir,
          // Scheme-less HTTPS_PROXY plus a malformed HTTP_PROXY that would
          // crash Node if passed directly without normalization/dropping.
          HTTPS_PROXY: `127.0.0.1:${port}`,
          HTTP_PROXY: "http://bad.example:8080/path",
        };
        if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
        let failed = false;
        try {
          await execFileAsync(process.execPath, [CLI_BIN_PATH, "login", "--no-browser"], {
            env,
            timeout: 10_000,
          });
        } catch (err) {
          failed = true;
          assert.equal(err.code, 1);
        }
        assert.equal(failed, true, "login should fail cleanly when the mock proxy rejects CONNECT");
        assert.ok(
          connectTargets.includes("mcp.unpaged.io:443"),
          `expected proxy CONNECT for mcp.unpaged.io:443, got: ${JSON.stringify(connectTargets)}`,
        );
      });
    } finally {
      proxyServer.closeAllConnections?.();
      await new Promise((resolve) => proxyServer.close(resolve));
    }
  });
});
