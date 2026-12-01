// Official CLI adapters for detecting, installing, and updating Unpaged plugins
// across Claude Code, Google Antigravity, OpenAI Codex, and GitHub Copilot.
//
// Always delegates to each tool's official CLI — never hand-edits agent config
// files. Zero external dependencies; requires Node.js 22+.

import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export const UNPAGED_MARKETPLACE_REPO = "unpaged/plugins";
export const UNPAGED_MARKETPLACE_NAME = "unpaged";
export const ANTIGRAVITY_PLUGIN_URL =
  "https://github.com/unpaged/plugins/tree/main/plugins/unpaged-antigravity";

export const AGENT_IDS = ["claude", "antigravity", "codex", "copilot"];

const COMMAND_TIMEOUT_MS = 120 * 1000;
const INSPECT_TIMEOUT_MS = 15 * 1000;

export const AGENT_SPECS = Object.freeze({
  claude: {
    id: "claude",
    label: "Claude Code",
    aliases: ["claude", "claude-code"],
    binary: "claude",
    extraDirs: (home, joinPath) => [joinPath(home, ".local", "bin"), joinPath(home, ".claude", "local")],
    pluginName: "unpaged",
    installSteps: [
      {
        label: "add marketplace",
        args: ["plugin", "marketplace", "add", UNPAGED_MARKETPLACE_REPO],
        allowAlreadyPresent: true,
      },
      {
        label: "install plugin",
        args: ["plugin", "install", `unpaged@${UNPAGED_MARKETPLACE_NAME}`],
      },
    ],
    updateSteps: [
      {
        label: "refresh marketplace",
        args: ["plugin", "marketplace", "update", UNPAGED_MARKETPLACE_NAME],
        fallbackArgs: ["plugin", "marketplace", "add", UNPAGED_MARKETPLACE_REPO],
      },
      {
        label: "update plugin",
        args: ["plugin", "update", `unpaged@${UNPAGED_MARKETPLACE_NAME}`],
        fallbackArgs: ["plugin", "install", `unpaged@${UNPAGED_MARKETPLACE_NAME}`],
      },
    ],
    inspectArgs: ["plugin", "list", "--json"],
    parseInstalled: (stdout) => parseJsonPluginList(stdout, (item) => {
      const id = String(item?.id ?? "");
      const name = String(item?.name ?? "");
      return id === "unpaged@unpaged" || name === "unpaged";
    }),
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity",
    aliases: ["antigravity", "agy"],
    binary: "agy",
    extraDirs: (home, joinPath, platform) =>
      platform === "win32"
        ? [joinPath(home, ".local", "bin")]
        : [joinPath(home, ".local", "bin"), "/usr/local/bin"],
    pluginName: "unpaged",
    installSteps: [
      {
        label: "install plugin",
        args: ["plugin", "install", ANTIGRAVITY_PLUGIN_URL],
      },
    ],
    updateSteps: [
      {
        label: "reinstall latest plugin",
        args: ["plugin", "install", ANTIGRAVITY_PLUGIN_URL],
      },
    ],
    inspectArgs: ["plugin", "list", "--json"],
    parseInstalled: (stdout) => parseJsonPluginList(stdout, (item) => String(item?.name ?? "") === "unpaged"),
  },
  codex: {
    id: "codex",
    label: "Codex",
    aliases: ["codex"],
    binary: "codex",
    extraDirs: (home, joinPath) => [joinPath(home, ".local", "bin")],
    pluginName: "unpaged-codex",
    checkSupport: ({ platform, nodeMajor }) => {
      if (platform === "win32") {
        return { supported: false, reason: "Codex plugin currently supports macOS and Linux only" };
      }
      if (nodeMajor < 24) {
        return { supported: false, reason: `Codex plugin requires Node.js 24+ (found Node ${nodeMajor})` };
      }
      return { supported: true };
    },
    installSteps: [
      {
        label: "add marketplace",
        args: ["plugin", "marketplace", "add", UNPAGED_MARKETPLACE_REPO],
        allowAlreadyPresent: true,
      },
      {
        label: "install plugin",
        args: ["plugin", "add", `unpaged-codex@${UNPAGED_MARKETPLACE_NAME}`],
      },
    ],
    updateSteps: [
      {
        label: "upgrade marketplace",
        args: ["plugin", "marketplace", "upgrade", UNPAGED_MARKETPLACE_NAME],
        fallbackArgs: ["plugin", "marketplace", "add", UNPAGED_MARKETPLACE_REPO],
      },
      {
        label: "update plugin",
        args: ["plugin", "add", `unpaged-codex@${UNPAGED_MARKETPLACE_NAME}`],
      },
    ],
    inspectArgs: ["plugin", "list", "--marketplace", UNPAGED_MARKETPLACE_NAME, "--json"],
    parseInstalled: (stdout) => parseJsonPluginList(stdout, (item) => {
      if (item?.installed === false) return false;
      const id = String(item?.pluginId ?? item?.id ?? "");
      const name = String(item?.name ?? "");
      return name === "unpaged-codex" || id === "unpaged-codex@unpaged";
    }),
    postInstallNote:
      'Codex: run "codex", open "/hooks", and approve the Unpaged SessionStart hook once.',
  },
  copilot: {
    id: "copilot",
    label: "GitHub Copilot",
    aliases: ["copilot", "github-copilot"],
    binary: "copilot",
    extraDirs: (home, joinPath) => [joinPath(home, ".local", "bin")],
    pluginName: "unpaged",
    installSteps: [
      {
        label: "add marketplace",
        args: ["plugin", "marketplace", "add", UNPAGED_MARKETPLACE_REPO],
        allowAlreadyPresent: true,
      },
      {
        label: "install plugin",
        args: ["plugin", "install", `unpaged@${UNPAGED_MARKETPLACE_NAME}`],
      },
    ],
    updateSteps: [
      {
        label: "refresh marketplace",
        args: ["plugin", "marketplace", "update", UNPAGED_MARKETPLACE_NAME],
        fallbackArgs: ["plugin", "marketplace", "add", UNPAGED_MARKETPLACE_REPO],
      },
      {
        label: "update plugin",
        args: ["plugin", "update", `unpaged@${UNPAGED_MARKETPLACE_NAME}`],
        fallbackArgs: ["plugin", "install", `unpaged@${UNPAGED_MARKETPLACE_NAME}`],
      },
    ],
    inspectArgs: ["plugin", "list"],
    parseInstalled: (stdout) => {
      const match = String(stdout ?? "").match(/\bunpaged(?:@unpaged)?\b(?:[^\n]*?\b(\d+\.\d+\.\d+)\b)?/i);
      if (!match) return { installed: false, version: null };
      return { installed: true, version: match[1] ?? null };
    },
  },
});

function parseJsonPluginList(stdout, predicate) {
  try {
    const parsed = JSON.parse(String(stdout ?? "").trim());
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.plugins)
        ? parsed.plugins
        : Array.isArray(parsed?.installed)
          ? parsed.installed
          : [];
    const found = list.find(predicate);
    if (!found) return { installed: false, version: null };
    return {
      installed: true,
      version: typeof found.version === "string" && found.version.trim() ? found.version.trim() : null,
    };
  } catch {
    return { installed: false, version: null };
  }
}

export function resolveAgentId(token) {
  const normalized = String(token ?? "").trim().toLowerCase();
  if (!normalized) return null;
  for (const id of AGENT_IDS) {
    if (AGENT_SPECS[id].aliases.includes(normalized)) return id;
  }
  return null;
}

export function parseOnlyList(raw) {
  const parts = String(raw ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error("--only requires one or more agent names (claude, antigravity, codex, copilot)");
  }
  const result = [];
  const seen = new Set();
  for (const part of parts) {
    const id = resolveAgentId(part);
    if (!id) {
      throw new Error(`Unknown agent "${part}". Supported agents: claude, antigravity, codex, copilot`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

async function isExecutableFile(filePath, platform) {
  try {
    await access(filePath, platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getPathValue(env) {
  for (const [k, v] of Object.entries(env ?? {})) {
    if (k.toLowerCase() === "path" && typeof v === "string") return v;
  }
  return "";
}

function getWindowsExts(env) {
  for (const [k, v] of Object.entries(env ?? {})) {
    if (k.toLowerCase() === "pathext" && typeof v === "string" && v.trim()) {
      return v
        .split(";")
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean);
    }
  }
  return [".exe", ".cmd", ".bat", ".com"];
}

export async function findBinary(
  name,
  {
    env = process.env,
    platform = process.platform,
    homeDir = homedir(),
    extraDirs = [],
    isExecutable = isExecutableFile,
  } = {},
) {
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const joinPath = platform === "win32" ? win32.join : posix.join;
  const pathDirs = getPathValue(env)
    .split(pathDelimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  const dirs = [...new Set([...pathDirs, ...extraDirs])];
  const suffixes = platform === "win32" ? getWindowsExts(env) : [""];

  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const candidate = joinPath(dir, `${name}${suffix}`);
      if (await isExecutable(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

function quoteCmdArg(arg) {
  const s = String(arg ?? "");
  if (/[\r\n\0]/.test(s)) throw new Error("Invalid control character in CLI argument");
  return `"${s.replace(/(\\*)"/g, '$1$1"\\^""').replace(/(\\+)$/, "$1$1").replace(/(\\*)(%|!)/g, '$1$1"^$2"')}"`;
}

export function defaultRunCommand(
  binary,
  args,
  { timeoutMs = COMMAND_TIMEOUT_MS, env = process.env, platform = process.platform } = {},
) {
  return new Promise((resolve) => {
    const isWinBatch = platform === "win32" && /\.(cmd|bat)$/i.test(binary);
    const file = isWinBatch ? env.ComSpec || "cmd.exe" : binary;
    const spawnArgs = isWinBatch
      ? ["/d", "/s", "/c", `"${[quoteCmdArg(binary), ...args.map(quoteCmdArg)].join(" ")}"`]
      : args;

    execFile(
      file,
      spawnArgs,
      {
        env,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        windowsVerbatimArguments: isWinBatch,
      },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });
}

export async function detectAgents({
  env = process.env,
  platform = process.platform,
  nodeMajor = Number(process.versions.node.split(".")[0]),
  homeDir = homedir(),
  findBinaryImpl = findBinary,
  runCommand = defaultRunCommand,
} = {}) {
  const joinPath = platform === "win32" ? win32.join : posix.join;
  return Promise.all(
    AGENT_IDS.map(async (id) => {
      const spec = AGENT_SPECS[id];
      const binaryPath = await findBinaryImpl(spec.binary, {
        env,
        platform,
        homeDir,
        extraDirs: spec.extraDirs(homeDir, joinPath, platform),
      });
      if (!binaryPath) {
        return {
          id,
          label: spec.label,
          detected: false,
          supported: true,
          unsupportedReason: null,
          binaryPath: null,
          installed: false,
          version: null,
        };
      }

      const support = spec.checkSupport ? spec.checkSupport({ platform, nodeMajor }) : { supported: true };
      let installed = false;
      let version = null;
      if (support.supported && spec.inspectArgs) {
        const inspected = await runCommand(binaryPath, spec.inspectArgs, {
          timeoutMs: INSPECT_TIMEOUT_MS,
          env,
          platform,
        });
        if (inspected.ok) {
          const parsed = spec.parseInstalled(inspected.stdout);
          installed = parsed.installed;
          version = parsed.version;
        }
      }

      return {
        id,
        label: spec.label,
        detected: true,
        supported: support.supported,
        unsupportedReason: support.supported ? null : support.reason,
        binaryPath,
        installed,
        version,
      };
    }),
  );
}

function looksLikeAlreadyPresent(output) {
  return /already\s+(added|exists|configured|installed|registered)/i.test(output);
}

function summarizeFailure(res) {
  const combined = `${res.stderr || ""}\n${res.stdout || ""}`.trim();
  const firstLine = combined.split(/\r?\n/).find((line) => line.trim()) || `exit code ${res.code}`;
  return firstLine.slice(0, 240);
}

export async function applyAgentAction(
  agentInfo,
  action,
  { runCommand = defaultRunCommand, env = process.env, platform = process.platform } = {},
) {
  const spec = AGENT_SPECS[agentInfo.id];
  if (!spec || !agentInfo.binaryPath) {
    return { id: agentInfo.id, label: agentInfo.label, ok: false, error: "CLI binary not found" };
  }
  if (!agentInfo.supported) {
    return {
      id: agentInfo.id,
      label: agentInfo.label,
      ok: false,
      skipped: true,
      error: agentInfo.unsupportedReason || "Unsupported environment",
    };
  }

  const effectiveAction = action === "update" || agentInfo.installed ? "update" : "install";
  const steps = effectiveAction === "update" ? spec.updateSteps : spec.installSteps;

  for (const step of steps) {
    let res = await runCommand(agentInfo.binaryPath, step.args, { env, platform });
    if (!res.ok && step.allowAlreadyPresent && looksLikeAlreadyPresent(`${res.stderr}\n${res.stdout}`)) {
      continue;
    }
    if (!res.ok && step.fallbackArgs) {
      res = await runCommand(agentInfo.binaryPath, step.fallbackArgs, { env, platform });
      if (!res.ok && step.allowAlreadyPresent && looksLikeAlreadyPresent(`${res.stderr}\n${res.stdout}`)) {
        continue;
      }
    }
    if (!res.ok) {
      return {
        id: agentInfo.id,
        label: agentInfo.label,
        action: effectiveAction,
        ok: false,
        step: step.label,
        error: summarizeFailure(res),
      };
    }
  }

  return {
    id: agentInfo.id,
    label: agentInfo.label,
    action: effectiveAction,
    ok: true,
    postInstallNote: spec.postInstallNote ?? null,
  };
}
