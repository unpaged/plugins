import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ANTIGRAVITY_PLUGIN_URL,
  applyAgentAction,
  detectAgents,
  findBinary,
  parseOnlyList,
} from "./agents.mjs";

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

  it("resolves Windows PATHEXT suffixes cleanly", async () => {
    const found = await findBinary("claude", {
      platform: "win32",
      env: { Path: "C:\\tools;C:\\bin", PATHEXT: ".EXE;.CMD" },
      extraDirs: [],
      isExecutable: async (p) => p === "C:\\bin/claude.cmd" || p === "C:\\bin\\claude.cmd",
    });
    assert.ok(found && found.endsWith("claude.cmd"));
  });

  it("detects installed plugins and marks Codex unsupported on Windows or Node < 24", async () => {
    const calls = [];
    const agents = await detectAgents({
      platform: "win32",
      nodeMajor: 22,
      homeDir: "/home/tester",
      findBinaryImpl: async (name) => (name === "claude" || name === "codex" || name === "agy" ? `/bin/${name}` : null),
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
});
