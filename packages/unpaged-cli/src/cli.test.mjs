import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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
        installLocalDepsImpl: async () => ({ ok: true, error: null }),
        confirmPrompt: async (q) => (/Local whiteboards/i.test(q) ? "~/MyBoards" : "y"),
      });
      assert.equal(firstCode, 0);
      assert.equal(archiveDownloads, 1);
      assert.match(firstIo.getOut(), /Local whiteboards ready in ~\/MyBoards/);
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
      assert.match(stHumanIo.getOut(), /Local whiteboards: ready in ~\/MyBoards/);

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
