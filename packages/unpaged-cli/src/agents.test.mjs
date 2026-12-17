import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import {
  AGENT_SPECS,
  ANTIGRAVITY_PLUGIN_URL,
  applyAgentAction,
  detectAgents,
  findBinary,
  findBundledBinary,
  parseOnlyList,
} from "./agents.mjs";
import { createArchiveCache, parseTarArchive } from "./direct-install.mjs";

function writeOctal(buf, start, length, value) {
  buf.write(value.toString(8).padStart(length - 1, "0"), start, length - 1, "ascii");
  buf[start + length - 1] = 0;
}

function makeSimpleArchive({ name, version, pathPrefix }) {
  const manifest = JSON.stringify({ name, version });
  const content = Buffer.from(manifest, "utf8");
  const fullPath = `plugins-main/${pathPrefix}`;
  const hdr = Buffer.alloc(512, 0);
  hdr.write(fullPath, 0, Buffer.byteLength(fullPath), "utf8");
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
  const rem = content.length % 512;
  const pad = rem ? Buffer.alloc(512 - rem, 0) : Buffer.alloc(0);
  const tarBuf = Buffer.concat([hdr, content, pad, Buffer.alloc(1024, 0)]);
  return { tarBuf, tgzBuf: gzipSync(tarBuf) };
}

describe("agents parsing and discovery", () => {
  it("resolves agent aliases and rejects unknown names", () => {
    assert.deepEqual(parseOnlyList("claude-code,agy,codex,github-copilot"), [
      "claude",
      "antigravity",
      "codex",
      "copilot",
    ]);
    assert.deepEqual(parseOnlyList("claude,claude"), ["claude"]);
    assert.throws(() => parseOnlyList("cursor"), /Unknown agent/);
  });

  it("resolves Windows PATHEXT suffixes cleanly and skips WindowsApps Claude GUI alias", async () => {
    const found = await findBinary("claude", {
      platform: "win32",
      env: { Path: "C:\\tools;C:\\bin", PATHEXT: ".EXE;.CMD" },
      extraDirs: [],
      isExecutable: async (p) => p === "C:\\bin/claude.cmd" || p === "C:\\bin\\claude.cmd",
    });
    assert.ok(found && found.endsWith("claude.cmd"));

    const skippedAlias = await findBinary("claude", {
      platform: "win32",
      env: {
        Path: "C:\\Users\\t\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Users\\t\\.local\\bin",
        PATHEXT: ".EXE",
      },
      extraDirs: [],
      isExecutable: async (p) =>
        p.toLowerCase().endsWith("\\microsoft\\windowsapps\\claude.exe") ||
        p.toLowerCase().endsWith("\\.local\\bin\\claude.exe"),
      isValidBinary: AGENT_SPECS.claude.isValidBinary,
    });
    assert.equal(skippedAlias, "C:\\Users\\t\\.local\\bin\\claude.exe");

    const onlyGuiAlias = await findBinary("claude", {
      platform: "win32",
      env: { Path: "C:\\Users\\t\\AppData\\Local\\Microsoft\\WindowsApps", PATHEXT: ".EXE" },
      extraDirs: [],
      isExecutable: async () => true,
      isValidBinary: AGENT_SPECS.claude.isValidBinary,
    });
    assert.equal(onlyGuiAlias, null);
  });

  it("discovers bundled desktop CLIs for Claude and Codex across platforms", async () => {
    const fakeDirs = {
      "/Users/t/Library/Application Support/Claude/claude-code": ["2.1.99", "2.1.334"],
      "/Users/t/Library/Application Support/Claude/claude-code/2.1.334": ["abc123"],
    };
    const claudeDarwin = await findBundledBinary("claude", {
      homeDir: "/Users/t",
      platform: "darwin",
      readdirImpl: async (dir) =>
        (fakeDirs[dir] ?? []).map((name) => ({ name, isDirectory: () => true })),
      isExecutable: async (p) =>
        p === "/Users/t/Library/Application Support/Claude/claude-code/2.1.334/abc123/claude.app/Contents/MacOS/claude",
    });
    assert.equal(
      claudeDarwin,
      "/Users/t/Library/Application Support/Claude/claude-code/2.1.334/abc123/claude.app/Contents/MacOS/claude",
    );

    const claudeWin = await findBundledBinary("claude", {
      homeDir: "C:\\Users\\t",
      env: { APPDATA: "C:\\Users\\t\\AppData\\Roaming" },
      platform: "win32",
      readdirImpl: async (dir) => {
        if (dir === "C:\\Users\\t\\AppData\\Roaming\\Claude\\claude-code") {
          return [{ name: "2.1.300", isDirectory: () => true }];
        }
        return [];
      },
      isExecutable: async (p) =>
        p === "C:\\Users\\t\\AppData\\Roaming\\Claude\\claude-code\\2.1.300\\claude.exe",
    });
    assert.equal(claudeWin, "C:\\Users\\t\\AppData\\Roaming\\Claude\\claude-code\\2.1.300\\claude.exe");

    const codexDarwin = await findBundledBinary("codex", {
      homeDir: "/Users/t",
      platform: "darwin",
      isExecutable: async (p) => p === "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    });
    assert.equal(codexDarwin, "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex");

    const codexAppBundle = await findBundledBinary("codex", {
      homeDir: "/Users/t",
      platform: "darwin",
      isExecutable: async (p) =>
        p === "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    });
    assert.equal(
      codexAppBundle,
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    );
  });

  it("detects installed plugins and marks Codex unsupported on Windows or Node < 24", async () => {
    const calls = [];
    const agents = await detectAgents({
      platform: "win32",
      nodeMajor: 22,
      homeDir: "/home/tester",
      findBinaryImpl: async (name) => (name === "claude" || name === "codex" || name === "agy" ? `/bin/${name}` : null),
      findBundledBinaryImpl: async () => null,
      pathExistsImpl: async () => false,
      runCommand: async (bin, args) => {
        calls.push([bin, args]);
        if (bin.endsWith("claude")) {
          return { ok: true, code: 0, stdout: JSON.stringify([{ id: "unpaged@unpaged", version: "1.24.0" }]), stderr: "" };
        }
        if (bin.endsWith("agy")) {
          return { ok: true, code: 0, stdout: JSON.stringify([{ name: "unpaged", version: "0.11.0" }]), stderr: "" };
        }
        return { ok: false, code: 1, stdout: "", stderr: "" };
      },
    });

    const byId = Object.fromEntries(agents.map((a) => [a.id, a]));
    assert.equal(byId.claude.detected, true);
    assert.equal(byId.claude.installMode, "cli");
    assert.equal(byId.claude.installed, true);
    assert.equal(byId.claude.version, "1.24.0");
    assert.equal(byId.antigravity.installed, true);
    assert.equal(byId.antigravity.version, "0.11.0");
    assert.equal(byId.codex.detected, true);
    assert.equal(byId.codex.supported, false);
    assert.match(byId.codex.unsupportedReason, /macOS and Linux/);
    assert.equal(byId.copilot.detected, false);
  });

  it("inspects Codex using --marketplace unpaged --json and parses pluginId", async () => {
    const calls = [];
    const agents = await detectAgents({
      platform: "darwin",
      nodeMajor: 24,
      homeDir: "/Users/tester",
      findBinaryImpl: async (name) => (name === "codex" ? "/opt/homebrew/bin/codex" : null),
      findBundledBinaryImpl: async () => null,
      pathExistsImpl: async () => false,
      runCommand: async (bin, args) => {
        calls.push([bin, args]);
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            installed: [
              { pluginId: "unpaged-codex@unpaged", name: "unpaged-codex", version: "0.15.0", installed: true },
            ],
            available: [],
          }),
          stderr: "",
        };
      },
    });
    assert.deepEqual(calls, [["/opt/homebrew/bin/codex", ["plugin", "list", "--marketplace", "unpaged", "--json"]]]);
    const codex = agents.find((a) => a.id === "codex");
    assert.equal(codex.installed, true);
    assert.equal(codex.version, "0.15.0");
  });

  it("detects Antigravity, Claude, Codex, and Copilot in direct mode only when desktop app or config folder exists", async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), "unpaged-detect-direct-"));
    try {
      await mkdir(join(tmpHome, ".gemini", "config", "plugins", "unpaged"), { recursive: true });
      await writeFile(
        join(tmpHome, ".gemini", "config", "plugins", "unpaged", "plugin.json"),
        JSON.stringify({ name: "unpaged", version: "0.12.0" }),
      );

      const presentSet = new Set([
        "C:\\Users\\t\\AppData\\Local\\Programs\\Antigravity",
        "C:\\Users\\t\\AppData\\Local\\Microsoft\\WindowsApps\\Claude.exe",
        "C:\\Users\\t\\.codex",
        "C:\\Users\\t\\AppData\\Local\\Programs\\GitHub Copilot",
      ]);

      const winAgents = await detectAgents({
        platform: "win32",
        nodeMajor: 24,
        homeDir: tmpHome,
        env: { LOCALAPPDATA: "C:\\Users\\t\\AppData\\Local", CODEX_HOME: "C:\\Users\\t\\.codex" },
        findBinaryImpl: async () => null,
        findBundledBinaryImpl: async () => null,
        pathExistsImpl: async (p) =>
          presentSet.has(p) || p === win32.join(tmpHome, ".gemini", "config"),
      });

      const winById = Object.fromEntries(winAgents.map((a) => [a.id, a]));
      assert.equal(winById.antigravity.detected, true);
      assert.equal(winById.antigravity.installMode, "direct");
      assert.equal(winById.antigravity.installed, true);
      assert.equal(winById.antigravity.version, "0.12.0");

      assert.equal(winById.claude.detected, true);
      assert.equal(winById.claude.installMode, "direct");
      assert.equal(winById.claude.supported, true);
      assert.equal(winById.claude.installed, false);

      assert.equal(winById.codex.detected, true);
      assert.equal(winById.codex.installMode, "direct");
      assert.equal(winById.codex.supported, false);

      assert.equal(winById.copilot.detected, true);
      assert.equal(winById.copilot.installMode, "direct");
      assert.equal(winById.copilot.supported, true);
      assert.equal(winById.copilot.installed, false);

      // macOS GitHub Copilot.app detected without CLI.
      const macCopilotAgents = await detectAgents({
        platform: "darwin",
        nodeMajor: 24,
        homeDir: tmpHome,
        findBinaryImpl: async () => null,
        findBundledBinaryImpl: async () => null,
        pathExistsImpl: async (p) => p === "/Applications/GitHub Copilot.app",
      });
      const macCopilot = macCopilotAgents.find((a) => a.id === "copilot");
      assert.equal(macCopilot.detected, true);
      assert.equal(macCopilot.installMode, "direct");
      assert.equal(macCopilot.supported, true);

      // Nothing present -> nothing detected.
      const noneAgents = await detectAgents({
        platform: "linux",
        nodeMajor: 24,
        homeDir: "/home/nobody",
        findBinaryImpl: async () => null,
        findBundledBinaryImpl: async () => null,
        pathExistsImpl: async () => false,
      });
      assert.equal(noneAgents.every((a) => !a.detected), true);

      // Codex on Linux with ~/.codex present is supported in direct mode.
      const linuxCodexAgents = await detectAgents({
        platform: "linux",
        nodeMajor: 24,
        homeDir: "/home/dev",
        findBinaryImpl: async () => null,
        findBundledBinaryImpl: async () => null,
        pathExistsImpl: async (p) => p === "/home/dev/.codex",
      });
      const linuxCodex = linuxCodexAgents.find((a) => a.id === "codex");
      assert.equal(linuxCodex.detected, true);
      assert.equal(linuxCodex.installMode, "direct");
      assert.equal(linuxCodex.supported, true);

      // Antigravity installed via Marketplace under a hash folder is reported unsupported in direct mode so update skips it cleanly.
      const mpHome = join(tmpHome, "marketplace-home");
      await mkdir(join(mpHome, ".gemini", "config", "plugins", "-1870732469773246571"), { recursive: true });
      await writeFile(
        join(mpHome, ".gemini", "config", "plugins", "-1870732469773246571", "plugin.json"),
        JSON.stringify({ name: "unpaged", version: "0.11.0" }),
      );
      const mpAgents = await detectAgents({
        platform: "win32",
        nodeMajor: 24,
        homeDir: mpHome,
        findBinaryImpl: async () => null,
        findBundledBinaryImpl: async () => null,
        pathExistsImpl: async (p) => p === win32.join(mpHome, ".gemini", "config"),
      });
      const mpAgy = mpAgents.find((a) => a.id === "antigravity");
      assert.equal(mpAgy.detected, true);
      assert.equal(mpAgy.installMode, "direct");
      assert.equal(mpAgy.installed, true);
      assert.equal(mpAgy.version, "0.11.0");
      assert.equal(mpAgy.supported, false);
      assert.match(mpAgy.unsupportedReason, /Antigravity Customizations.*-1870732469773246571/);
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
  });
});

describe("applyAgentAction", () => {
  it("tolerates already-added marketplace during fresh install and runs official CLI steps", async () => {
    const ran = [];
    const res = await applyAgentAction(
      { id: "claude", label: "Claude Code", binaryPath: "/bin/claude", supported: true, installed: false },
      "install",
      {
        runCommand: async (bin, args) => {
          ran.push([bin, args]);
          if (args[2] === "add") {
            return { ok: false, code: 1, stdout: "", stderr: "Marketplace unpaged already exists" };
          }
          return { ok: true, code: 0, stdout: "ok", stderr: "" };
        },
      },
    );
    assert.equal(res.ok, true);
    assert.equal(res.action, "install");
    assert.deepEqual(ran, [
      ["/bin/claude", ["plugin", "marketplace", "add", "unpaged/plugins"]],
      ["/bin/claude", ["plugin", "install", "unpaged@unpaged"]],
    ]);
  });

  it("reinstalls from GitHub URL for Antigravity updates and emits Codex hook note", async () => {
    const ran = [];
    const agyRes = await applyAgentAction(
      { id: "antigravity", label: "Antigravity", binaryPath: "/bin/agy", supported: true, installed: true },
      "update",
      {
        runCommand: async (bin, args) => {
          ran.push([bin, args]);
          return { ok: true, code: 0, stdout: "ok", stderr: "" };
        },
      },
    );
    assert.equal(agyRes.ok, true);
    assert.deepEqual(ran[0], ["/bin/agy", ["plugin", "install", ANTIGRAVITY_PLUGIN_URL]]);

    const codexRes = await applyAgentAction(
      { id: "codex", label: "Codex", binaryPath: "/bin/codex", supported: true, installed: false },
      "install",
      {
        runCommand: async () => ({ ok: true, code: 0, stdout: "ok", stderr: "" }),
      },
    );
    assert.equal(codexRes.ok, true);
    assert.match(codexRes.postInstallNote, /\/hooks/);
  });

  it("installs directly when installMode is direct and rejects unsupported direct agents", async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), "unpaged-action-direct-"));
    try {
      const { tarBuf } = makeSimpleArchive({
        name: "unpaged",
        version: "0.12.0",
        pathPrefix: "plugins/unpaged-antigravity/plugin.json",
      });
      const archive = parseTarArchive(tarBuf);
      const getArchive = createArchiveCache(async () => archive);

      const agyRes = await applyAgentAction(
        {
          id: "antigravity",
          label: "Antigravity",
          detected: true,
          installMode: "direct",
          supported: true,
          binaryPath: null,
          installed: false,
        },
        "install",
        { homeDir: tmpHome, getArchive },
      );
      assert.equal(agyRes.ok, true);
      assert.equal(agyRes.action, "install");

      const unsupportedCodex = await applyAgentAction(
        {
          id: "codex",
          label: "Codex",
          detected: true,
          installMode: "direct",
          supported: false,
          unsupportedReason: "Codex plugin currently supports macOS and Linux only",
          binaryPath: null,
          installed: false,
        },
        "install",
        { homeDir: tmpHome, platform: "win32", getArchive },
      );
      assert.equal(unsupportedCodex.ok, false);
      assert.equal(unsupportedCodex.skipped, true);

      const failingDirect = await applyAgentAction(
        {
          id: "claude",
          label: "Claude Code",
          detected: true,
          installMode: "direct",
          supported: true,
          binaryPath: null,
          installed: false,
        },
        "install",
        {
          homeDir: tmpHome,
          getArchive: async () => {
            throw new Error("network down");
          },
        },
      );
      assert.equal(failingDirect.ok, false);
      assert.equal(failingDirect.step, "direct install");
      assert.match(failingDirect.error, /network down/);

      // When a desktop-bundled CLI binary fails (e.g. git missing), applyAgentAction falls back to direct install.
      const { tarBuf: claudeTar } = makeSimpleArchive({
        name: "unpaged",
        version: "1.27.1",
        pathPrefix: "plugins/unpaged/.claude-plugin/plugin.json",
      });
      const claudeArchive = parseTarArchive(claudeTar);
      const bundledFallbackRes = await applyAgentAction(
        {
          id: "claude",
          label: "Claude Code",
          detected: true,
          installMode: "cli",
          binarySource: "bundled",
          supported: true,
          binaryPath: "/Applications/Claude.app/bundled/claude",
          installed: false,
        },
        "install",
        {
          homeDir: tmpHome,
          runCommand: async () => ({ ok: false, code: 1, stdout: "", stderr: "git: command not found" }),
          getArchive: async () => claudeArchive,
        },
      );
      assert.equal(bundledFallbackRes.ok, true);
      assert.equal(bundledFallbackRes.action, "install");

      // When a desktop-bundled CLI fails to inspect, detectAgents falls back to disk inspection.
      const bundledDetect = await detectAgents({
        platform: "darwin",
        nodeMajor: 24,
        homeDir: tmpHome,
        findBinaryImpl: async () => null,
        findBundledBinaryImpl: async (id) => (id === "claude" ? "/Applications/Claude.app/bundled/claude" : null),
        pathExistsImpl: async () => false,
        runCommand: async () => ({ ok: false, code: 1, stdout: "", stderr: "failed" }),
      });
      const claudeBundled = bundledDetect.find((a) => a.id === "claude");
      assert.equal(claudeBundled.detected, true);
      assert.equal(claudeBundled.binarySource, "bundled");
      assert.equal(claudeBundled.installed, true);
      assert.equal(claudeBundled.version, "1.27.1");
    } finally {
      await rm(tmpHome, { recursive: true, force: true });
    }
  });
});
