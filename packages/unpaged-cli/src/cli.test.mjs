import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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
import {
  LOCAL_MCP_PACKAGE_PATH,
  LOCAL_MCP_PACKAGE_SHA256_HEADER,
  LOCAL_MCP_PACKAGE_VERSION_HEADER,
  LOCAL_MCP_PASS_PATH,
  LOCAL_MCP_STATUS_PATH,
  LOCAL_MODE_DESKTOP,
  LOCAL_MODE_STANDALONE,
  localPaths,
  readLocalConfig,
  readLocalPass,
  writeLocalConfig,
  writeLocalPass,
} from "./local-store.mjs";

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
      options: {
        yes: false,
        noBrowser: false,
        forceLogin: false,
        json: false,
        help: false,
        version: false,
        only: null,
        localDir: null,
        noLocal: false,
      },
    });
    const parsed = parseCliArgs(["update", "--only=claude,agy", "-y", "--local-dir", "~/Boards"]);
    assert.equal(parsed.command, "update");
    assert.equal(parsed.options.yes, true);
    assert.equal(parsed.options.localDir, "~/Boards");
    assert.deepEqual(parsed.options.only, ["claude", "antigravity"]);
    assert.equal(parseCliArgs(["--no-local"]).options.noLocal, true);
    assert.equal(parseCliArgs(["--local-dir=/tmp/boards"]).options.localDir, "/tmp/boards");
    assert.throws(() => parseCliArgs(["--local-dir"]), /--local-dir requires/);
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
        fetchImpl: async () => new Response(JSON.stringify({ allowed: false, reason: "unavailable" }), { status: 200 }),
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
        detectDesktopAppImpl: async () => null,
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
      assert.match(
        io.getErr(),
        /Skipped GitHub Copilot: not found \(no CLI, desktop app, or config folder detected\)\./,
      );
    });
  });

  it("installs, reports status, and updates Claude, Antigravity, Codex, and Copilot directly without CLIs while leaving unconfigured agents untouched", async () => {
    const buildTestTgz = ({ agyVersion, claudeVersion, codexVersion }) => {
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
        {
          path: "plugins-main/plugins/unpaged-codex/.codex-plugin/plugin.json",
          content: JSON.stringify({ name: "unpaged-codex", version: codexVersion }),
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
      await mkdir(join(homeDir, ".copilot"), { recursive: true });

      let tgz = buildTestTgz({ agyVersion: "0.12.0", claudeVersion: "1.25.0", codexVersion: "0.16.4" });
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
      assert.match(installIo.getOut(), /Installed Unpaged plugin for GitHub Copilot/);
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
      assert.equal(byId.copilot.installMode, "direct");
      assert.equal(byId.copilot.installed, true);
      assert.equal(byId.copilot.version, "1.25.0");

      // Now add ~/.codex and verify install + update across all four agents without any CLI on PATH.
      await mkdir(join(homeDir, ".codex"), { recursive: true });
      tgz = buildTestTgz({ agyVersion: "0.12.1", claudeVersion: "1.26.0", codexVersion: "0.16.5" });
      const allFourIo = makeIo();
      const allFourCode = await runCli(["--yes"], {
        stdout: allFourIo.stdout,
        stderr: allFourIo.stderr,
        homeDir,
        env: { PATH: "" },
        platform: "linux",
        nodeMajor: 24,
        loginImpl: async () => ({ auth: { accessToken: "t" }, browserOpened: true }),
        fetchImpl,
      });
      assert.equal(allFourCode, 0);
      assert.equal(fetchCalls, 2);
      assert.match(allFourIo.getOut(), /Updated Unpaged plugin for Claude Code/);
      assert.match(allFourIo.getOut(), /Updated Unpaged plugin for Antigravity/);
      assert.match(allFourIo.getOut(), /Installed Unpaged plugin for Codex/);
      assert.match(allFourIo.getOut(), /Updated Unpaged plugin for GitHub Copilot/);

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
      assert.equal(fetchCalls, 3);
      assert.match(updateIo.getOut(), /Updated Unpaged plugin for Claude Code/);
      assert.match(updateIo.getOut(), /Updated Unpaged plugin for Antigravity/);
      assert.match(updateIo.getOut(), /Updated Unpaged plugin for Codex/);
      assert.match(updateIo.getOut(), /Updated Unpaged plugin for GitHub Copilot/);
      const updatedManifest = JSON.parse(
        await readFile(join(homeDir, ".gemini", "config", "plugins", "unpaged", "plugin.json"), "utf8"),
      );
      assert.equal(updatedManifest.version, "0.12.1");
      const updatedCopilotManifest = JSON.parse(
        await readFile(
          join(homeDir, ".copilot", "installed-plugins", "unpaged", "unpaged", ".claude-plugin", "plugin.json"),
          "utf8",
        ),
      );
      assert.equal(updatedCopilotManifest.version, "1.26.0");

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

  it("sets up local whiteboards automatically when account is permitted, skips silently when unpermitted, updates on SHA change, and clears pass on lapse or logout without touching user files", async () => {
    const buildTar = (name, text) => {
      const body = Buffer.from(text, "utf8");
      const header = Buffer.alloc(512, 0);
      header.write(name, 0, Math.min(100, name.length), "utf8");
      header.write("0000755\0", 100, 8, "ascii");
      header.write("0000000\0", 108, 8, "ascii");
      header.write("0000000\0", 116, 8, "ascii");
      header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
      header.write("00000000000\0", 136, 12, "ascii");
      header.fill(0x20, 148, 156);
      header.write("0", 156, 1, "ascii");
      header.write("ustar\0", 257, 6, "ascii");
      header.write("00", 263, 2, "ascii");
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += header[i];
      header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
      const pad = (512 - (body.length % 512)) % 512;
      return Buffer.concat([header, body, Buffer.alloc(pad, 0)]);
    };
    const makeArchive = (version) =>
      gzipSync(
        Buffer.concat([
          buildTar("package/index.js", `// local-server ${version}\n`),
          buildTar("package/package.json", JSON.stringify({ name: "unpaged-mcp-local", version })),
          Buffer.alloc(1024, 0),
        ]),
      );

    await withTempHome(async (homeDir) => {
      const nowMs = 1_800_000_000_000;
      await writeAuthRecord(
        {
          schemaVersion: AUTH_SCHEMA_VERSION,
          serverOrigin: "https://mcp.unpaged.io",
          tokenEndpoint: "https://mcp.unpaged.io/token",
          revocationEndpoint: "https://mcp.unpaged.io/revoke",
          clientId: "cli-1",
          accessToken: "tok",
          refreshToken: "ref",
          expiresAt: nowMs + 3600_000,
        },
        { homeDir },
      );

      const claudeOnly = async () => [
        { id: "claude", label: "Claude Code", detected: true, supported: true, unsupportedReason: null, binaryPath: "/bin/claude", installed: true, version: "1.24.0" },
      ];
      const okAgent = async (agent, action) => ({ id: agent.id, label: agent.label, action, ok: true, postInstallNote: null });

      // 1. Unpermitted user -> zero local prompts, zero local output, no local.json created
      const unpermIo = makeIo();
      let prompted = false;
      const unpermCode = await runCli([], {
        stdout: unpermIo.stdout,
        stderr: unpermIo.stderr,
        isTTY: true,
        homeDir,
        now: () => nowMs,
        fetchImpl: async () => new Response(JSON.stringify({ allowed: false, reason: "unavailable" }), { status: 200 }),
        detectAgentsImpl: claudeOnly,
        applyAgentActionImpl: okAgent,
        confirmPrompt: async (q) => {
          if (/Local whiteboards/i.test(q)) prompted = true;
          return "y";
        },
      });
      assert.equal(unpermCode, 0);
      assert.equal(prompted, false);
      assert.doesNotMatch(unpermIo.getOut(), /Local whiteboards/);
      assert.equal(await readLocalConfig({ homeDir }), null);

      // 2. Permitted first run -> prompts for folder, downloads archive, verifies SHA, saves pass & config
      const archiveV1 = makeArchive("0.1.0");
      const shaV1 = createHash("sha256").update(archiveV1).digest("hex");
      const chosenFolder = join(homeDir, "MyBoards");
      let archiveDownloads = 0;

      const makePermittedFetch = (version, archiveBuf, sha) => async (url) => {
        const href = String(url);
        if (href.endsWith(LOCAL_MCP_STATUS_PATH)) {
          return new Response(
            JSON.stringify({ allowed: true, packageVersion: version, packageSha256: sha, packageBytes: archiveBuf.length }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (href.endsWith(LOCAL_MCP_PACKAGE_PATH)) {
          archiveDownloads++;
          return new Response(archiveBuf, {
            status: 200,
            headers: {
              "Content-Type": "application/gzip",
              [LOCAL_MCP_PACKAGE_VERSION_HEADER]: version,
              [LOCAL_MCP_PACKAGE_SHA256_HEADER]: sha,
            },
          });
        }
        if (href.endsWith(LOCAL_MCP_PASS_PATH)) {
          return new Response(
            JSON.stringify({ pass: `pass-${version}.sig`, expiresAt: nowMs + 12 * 3600_000, packageVersion: version, packageSha256: sha }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        throw new Error(`unexpected fetch ${href}`);
      };

      const firstIo = makeIo();
      const firstCode = await runCli([], {
        stdout: firstIo.stdout,
        stderr: firstIo.stderr,
        isTTY: true,
        homeDir,
        now: () => nowMs,
        fetchImpl: makePermittedFetch("0.1.0", archiveV1, shaV1),
        detectAgentsImpl: claudeOnly,
        applyAgentActionImpl: okAgent,
        detectDesktopAppImpl: async () => null,
        installLocalDepsImpl: async () => ({ ok: true, error: null }),
        confirmPrompt: async (q) => (/Local whiteboards/i.test(q) ? "~/MyBoards" : "y"),
      });
      assert.equal(firstCode, 0);
      assert.equal(archiveDownloads, 1);
      assert.match(firstIo.getOut(), /Local whiteboards ready in ~[/\\]MyBoards/);
      assert.match(firstIo.getOut(), /Local files -> Open file/);
      assert.equal((await stat(chosenFolder)).isDirectory(), true);
      const cfg1 = await readLocalConfig({ homeDir });
      assert.equal(cfg1.workspaceDir, chosenFolder);
      assert.equal(cfg1.packageSha256, shaV1);
      assert.equal((await readLocalPass({ homeDir })).pass, "pass-0.1.0.sig");

      // Drop a real user whiteboard in chosenFolder to verify we NEVER touch it
      const userBoard = join(chosenFolder, "Architecture.unpaged");
      await writeFile(userBoard, "keep-me-forever", "utf8");

      // 3. Re-run with same SHA -> keeps folder on Enter, skips re-download
      const rerunIo = makeIo();
      const rerunCode = await runCli([], {
        stdout: rerunIo.stdout,
        stderr: rerunIo.stderr,
        isTTY: true,
        homeDir,
        now: () => nowMs,
        fetchImpl: makePermittedFetch("0.1.0", archiveV1, shaV1),
        detectAgentsImpl: claudeOnly,
        applyAgentActionImpl: okAgent,
        detectDesktopAppImpl: async () => null,
        installLocalDepsImpl: async () => ({ ok: true, error: null }),
        confirmPrompt: async (q) => (/Local whiteboards/i.test(q) ? "" : "y"),
      });
      assert.equal(rerunCode, 0);
      assert.equal(archiveDownloads, 1, "unchanged SHA should not re-download archive");
      assert.equal((await readLocalConfig({ homeDir })).workspaceDir, chosenFolder);

      // 4. `update` when server ships a new SHA -> downloads v0.2.0 and upgrades local-server
      const archiveV2 = makeArchive("0.2.0");
      const shaV2 = createHash("sha256").update(archiveV2).digest("hex");
      const updIo = makeIo();
      const updCode = await runCli(["update", "--yes"], {
        stdout: updIo.stdout,
        stderr: updIo.stderr,
        homeDir,
        now: () => nowMs,
        fetchImpl: makePermittedFetch("0.2.0", archiveV2, shaV2),
        detectAgentsImpl: claudeOnly,
        applyAgentActionImpl: okAgent,
        detectDesktopAppImpl: async () => null,
        installLocalDepsImpl: async () => ({ ok: true, error: null }),
      });
      assert.equal(updCode, 0);
      assert.equal(archiveDownloads, 2);
      assert.equal((await readLocalConfig({ homeDir })).packageVersion, "0.2.0");
      assert.match(await readFile(localPaths(homeDir).serverEntry, "utf8"), /0\.2\.0/);

      // 5. `status` (human and --json) reports local folder and valid pass
      const stJsonIo = makeIo();
      assert.equal(
        await runCli(["status", "--json"], {
          stdout: stJsonIo.stdout,
          stderr: stJsonIo.stderr,
          homeDir,
          now: () => nowMs,
          detectAgentsImpl: claudeOnly,
        }),
        0,
      );
      const stJson = JSON.parse(stJsonIo.getOut());
      assert.equal(stJson.local.configured, true);
      assert.equal(stJson.local.workspaceDir, chosenFolder);
      assert.equal(stJson.local.serverInstalled, true);
      assert.equal(stJson.local.passStatus, "valid");

      const stHumanIo = makeIo();
      assert.equal(
        await runCli(["status"], {
          stdout: stHumanIo.stdout,
          stderr: stHumanIo.stderr,
          homeDir,
          now: () => nowMs,
          detectAgentsImpl: claudeOnly,
        }),
        0,
      );
      assert.match(stHumanIo.getOut(), /Local whiteboards: ready in ~[/\\]MyBoards/);

      // 6. Lapsed permission on `update` drops pass but leaves user's .unpaged files untouched
      const lapsedIo = makeIo();
      const lapsedCode = await runCli(["update", "--yes"], {
        stdout: lapsedIo.stdout,
        stderr: lapsedIo.stderr,
        homeDir,
        now: () => nowMs,
        fetchImpl: async () => new Response(JSON.stringify({ allowed: false, reason: "unavailable" }), { status: 200 }),
        detectAgentsImpl: claudeOnly,
        applyAgentActionImpl: okAgent,
      });
      assert.equal(lapsedCode, 0);
      assert.equal(await readLocalPass({ homeDir }), null);
      assert.match(lapsedIo.getOut(), /left untouched/);
      assert.equal(await readFile(userBoard, "utf8"), "keep-me-forever");

      // 7. `logout` clears pass and leaves user's whiteboards untouched
      await writeLocalPass({ pass: "temp.sig", expiresAt: nowMs + 3600_000 }, { homeDir, now: () => nowMs });
      const logoutIo = makeIo();
      assert.equal(
        await runCli(["logout"], {
          stdout: logoutIo.stdout,
          stderr: logoutIo.stderr,
          homeDir,
          logoutImpl: async () => ({ hadAuth: true, revokedOnServer: true }),
        }),
        0,
      );
      assert.equal(await readLocalPass({ homeDir }), null);
      assert.equal(await readFile(userBoard, "utf8"), "keep-me-forever");
    });
  });

  it("prefers installed Unpaged for Mac without downloading standalone helper, switches cleanly on update, and honors explicit --local-dir override", async () => {
    await withTempHome(async (homeDir) => {
      const nowMs = 1_800_000_000_000;
      const macExec = join(homeDir, "Applications", "Unpaged.app", "Contents", "MacOS", "unpaged");
      await mkdir(join(homeDir, "Applications", "Unpaged.app", "Contents", "MacOS"), { recursive: true });
      await writeFile(macExec, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

      await writeAuthRecord(
        {
          schemaVersion: AUTH_SCHEMA_VERSION,
          serverOrigin: "https://mcp.unpaged.io",
          tokenEndpoint: "https://mcp.unpaged.io/token",
          revocationEndpoint: "https://mcp.unpaged.io/revoke",
          clientId: "cli-1",
          accessToken: "tok",
          refreshToken: "ref",
          expiresAt: nowMs + 3600_000,
        },
        { homeDir },
      );

      const claudeOnly = async () => [
        { id: "claude", label: "Claude Code", detected: true, supported: true, unsupportedReason: null, binaryPath: "/bin/claude", installed: true, version: "1.24.0" },
      ];
      const okAgent = async (agent, action) => ({ id: agent.id, label: agent.label, action, ok: true, postInstallNote: null });
      const desktopFound = async () => ({ executable: macExec, appPath: join(homeDir, "Applications", "Unpaged.app") });
      const sha = "c".repeat(64);
      let downloaded = 0;
      let passFetched = 0;
      const statusOnlyFetch = async (url) => {
        const href = String(url);
        if (href.endsWith(LOCAL_MCP_STATUS_PATH)) {
          return new Response(JSON.stringify({ allowed: true, packageVersion: "0.1.0", packageSha256: sha, packageBytes: 100 }), { status: 200 });
        }
        if (href.endsWith(LOCAL_MCP_PASS_PATH)) {
          passFetched++;
          return new Response(JSON.stringify({ pass: "standalone.pass", expiresAt: nowMs + 12 * 3600_000 }), { status: 200 });
        }
        throw new Error(`unexpected fetch ${href}`);
      };

      // 1. Permitted Mac user with Unpaged.app installed -> skips download, folder prompt, and pass mint
      let folderPrompted = false;
      const io1 = makeIo();
      const code1 = await runCli([], {
        stdout: io1.stdout,
        stderr: io1.stderr,
        isTTY: true,
        homeDir,
        platform: "darwin",
        now: () => nowMs,
        fetchImpl: statusOnlyFetch,
        detectAgentsImpl: claudeOnly,
        applyAgentActionImpl: okAgent,
        detectDesktopAppImpl: desktopFound,
        installLocalServerImpl: async () => {
          downloaded++;
          throw new Error("should not download standalone archive when Mac app is installed");
        },
        confirmPrompt: async (q) => {
          if (/Local whiteboards/i.test(q)) folderPrompted = true;
          return "y";
        },
      });
      assert.equal(code1, 0);
      assert.equal(folderPrompted, false);
      assert.equal(downloaded, 0);
      assert.equal(passFetched, 0);
      assert.match(io1.getOut(), /Local whiteboards ready via Unpaged for Mac/);
      const cfg1 = await readLocalConfig({ homeDir });
      assert.equal(cfg1.mode, LOCAL_MODE_DESKTOP);
      assert.equal(cfg1.desktopExecutable, macExec);

      // 2. status (human & --json) reports desktop mode
      const stJsonIo = makeIo();
      assert.equal(
        await runCli(["status", "--json"], {
          stdout: stJsonIo.stdout,
          stderr: stJsonIo.stderr,
          homeDir,
          platform: "darwin",
          now: () => nowMs,
          detectAgentsImpl: claudeOnly,
        }),
        0,
      );
      const stJson = JSON.parse(stJsonIo.getOut());
      assert.equal(stJson.local.mode, LOCAL_MODE_DESKTOP);
      assert.equal(stJson.local.desktopInstalled, true);
      assert.equal(stJson.local.passStatus, "managed-by-app");

      const stHumanIo = makeIo();
      assert.equal(
        await runCli(["status"], {
          stdout: stHumanIo.stdout,
          stderr: stHumanIo.stderr,
          homeDir,
          platform: "darwin",
          now: () => nowMs,
          detectAgentsImpl: claudeOnly,
        }),
        0,
      );
      assert.match(stHumanIo.getOut(), /Local whiteboards: ready via Unpaged for Mac/);

      // 3. Explicit --local-dir opts into standalone mode (preferStandalone: true) and update preserves it
      const customFolder = join(homeDir, "ExplicitStandalone");
      const io2 = makeIo();
      const code2 = await runCli(["--yes", "--local-dir", customFolder], {
        stdout: io2.stdout,
        stderr: io2.stderr,
        homeDir,
        platform: "darwin",
        now: () => nowMs,
        fetchImpl: statusOnlyFetch,
        detectAgentsImpl: claudeOnly,
        applyAgentActionImpl: okAgent,
        detectDesktopAppImpl: desktopFound,
        installLocalServerImpl: async () => {
          downloaded++;
          await mkdir(localPaths(homeDir).serverDir, { recursive: true });
          await writeFile(localPaths(homeDir).serverEntry, "// ok\n");
          return { serverDir: localPaths(homeDir).serverDir, packageVersion: "0.1.0", packageSha256: sha, nativeDepsOk: true, nativeDepsError: null };
        },
      });
      assert.equal(code2, 0);
      assert.equal(downloaded, 1);
      assert.equal(passFetched, 1);
      const cfg2 = await readLocalConfig({ homeDir });
      assert.equal(cfg2.mode, LOCAL_MODE_STANDALONE);
      assert.equal(cfg2.preferStandalone, true);

      // Both `update --yes` and plain `npx unpaged-cli --yes` respect explicit --local-dir pin
      const io3 = makeIo();
      const code3 = await runCli(["update", "--yes"], {
        stdout: io3.stdout,
        stderr: io3.stderr,
        homeDir,
        platform: "darwin",
        now: () => nowMs,
        fetchImpl: statusOnlyFetch,
        detectAgentsImpl: claudeOnly,
        applyAgentActionImpl: okAgent,
        detectDesktopAppImpl: desktopFound,
      });
      assert.equal(code3, 0);
      assert.equal((await readLocalConfig({ homeDir })).mode, LOCAL_MODE_STANDALONE);

      const io3b = makeIo();
      const code3b = await runCli(["--yes"], {
        stdout: io3b.stdout,
        stderr: io3b.stderr,
        homeDir,
        platform: "darwin",
        now: () => nowMs,
        fetchImpl: statusOnlyFetch,
        detectAgentsImpl: claudeOnly,
        applyAgentActionImpl: okAgent,
        detectDesktopAppImpl: desktopFound,
      });
      assert.equal(code3b, 0);
      assert.equal((await readLocalConfig({ homeDir })).mode, LOCAL_MODE_STANDALONE);
      assert.equal((await readLocalConfig({ homeDir })).workspaceDir, customFolder);

      // Interactive `npx unpaged-cli` offers to switch back from a `--local-dir` pin to Unpaged for Mac (default No)
      const io3Keep = makeIo();
      const code3Keep = await runCli([], {
        stdout: io3Keep.stdout,
        stderr: io3Keep.stderr,
        isTTY: true,
        homeDir,
        platform: "darwin",
        now: () => nowMs,
        fetchImpl: statusOnlyFetch,
        detectAgentsImpl: claudeOnly,
        applyAgentActionImpl: okAgent,
        detectDesktopAppImpl: desktopFound,
        confirmPrompt: async (q) => (/Switch local whiteboards/i.test(q) ? "" : ""),
      });
      assert.equal(code3Keep, 0);
      assert.equal((await readLocalConfig({ homeDir })).mode, LOCAL_MODE_STANDALONE);

      const io3Switch = makeIo();
      const code3Switch = await runCli([], {
        stdout: io3Switch.stdout,
        stderr: io3Switch.stderr,
        isTTY: true,
        homeDir,
        platform: "darwin",
        now: () => nowMs,
        fetchImpl: statusOnlyFetch,
        detectAgentsImpl: claudeOnly,
        applyAgentActionImpl: okAgent,
        detectDesktopAppImpl: desktopFound,
        confirmPrompt: async (q) => (/Switch local whiteboards/i.test(q) ? "y" : ""),
      });
      assert.equal(code3Switch, 0);
      assert.match(io3Switch.getOut(), /Switched local whiteboards to Unpaged for Mac/);
      assert.equal((await readLocalConfig({ homeDir })).mode, LOCAL_MODE_DESKTOP);
      assert.equal(await readLocalPass({ homeDir }), null);

      // 4. Switching from regular standalone (no preferStandalone) to Mac app drops old pass and keeps user files untouched
      const userBoard = join(customFolder, "Keep.unpaged");
      await writeFile(userBoard, "precious", "utf8");
      await writeLocalConfig(
        { mode: LOCAL_MODE_STANDALONE, workspaceDir: customFolder, packageVersion: "0.1.0", packageSha256: sha },
        { homeDir },
      );
      const io4 = makeIo();
      const code4 = await runCli(["update", "--yes"], {
        stdout: io4.stdout,
        stderr: io4.stderr,
        homeDir,
        platform: "darwin",
        now: () => nowMs,
        fetchImpl: statusOnlyFetch,
        detectAgentsImpl: claudeOnly,
        applyAgentActionImpl: okAgent,
        detectDesktopAppImpl: desktopFound,
      });
      assert.equal(code4, 0);
      assert.match(io4.getOut(), /Switched local whiteboards to Unpaged for Mac/);
      assert.equal((await readLocalConfig({ homeDir })).mode, LOCAL_MODE_DESKTOP);
      assert.equal(await readLocalPass({ homeDir }), null);
      assert.equal(await readFile(userBoard, "utf8"), "precious");

      // 5. status auto-detects Unpaged for Mac even with no local.json on disk
      await rm(localPaths(homeDir).configFile, { force: true });
      const autoStatusJsonIo = makeIo();
      const autoStatusCode = await runCli(["status", "--json"], {
        stdout: autoStatusJsonIo.stdout,
        stderr: autoStatusJsonIo.stderr,
        homeDir,
        platform: "darwin",
        now: () => nowMs,
        detectAgentsImpl: claudeOnly,
        detectDesktopAppImpl: desktopFound,
      });
      assert.equal(autoStatusCode, 0);
      const autoJson = JSON.parse(autoStatusJsonIo.getOut());
      assert.equal(autoJson.local.configured, true);
      assert.equal(autoJson.local.autoDetected, true);
      assert.equal(autoJson.local.mode, LOCAL_MODE_DESKTOP);
      assert.equal(autoJson.local.desktopInstalled, true);
      assert.equal(autoJson.local.passStatus, "managed-by-app");

      const autoStatusHumanIo = makeIo();
      await runCli(["status"], {
        stdout: autoStatusHumanIo.stdout,
        stderr: autoStatusHumanIo.stderr,
        homeDir,
        platform: "darwin",
        now: () => nowMs,
        detectAgentsImpl: claudeOnly,
        detectDesktopAppImpl: desktopFound,
      });
      assert.match(autoStatusHumanIo.getOut(), /ready via Unpaged for Mac.*auto-detected/);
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
