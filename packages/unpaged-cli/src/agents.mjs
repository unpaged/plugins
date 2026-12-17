// Official CLI adapters and direct desktop/config fallback installers for
// detecting, installing, and updating Unpaged plugins across Claude Code,
// Google Antigravity, OpenAI Codex, and GitHub Copilot.
//
// Prefers each tool's official CLI (including desktop-bundled CLI binaries)
// and falls back to direct disk installation when an agent's desktop app or
// config directory is present without a CLI binary. Zero external
// dependencies; requires Node.js 22+.

import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import {
  createArchiveCache,
  fetchPluginsArchive,
  inspectAntigravityDisk,
  inspectClaudeDisk,
  inspectCodexDisk,
  inspectCopilotDisk,
  installAntigravityDirect,
  installClaudeDirect,
  installCodexDirect,
  installCopilotDirect,
} from "./direct-install.mjs";

export const UNPAGED_MARKETPLACE_REPO = "unpaged/plugins";
export const UNPAGED_MARKETPLACE_NAME = "unpaged";
export const ANTIGRAVITY_PLUGIN_URL =
  "https://github.com/unpaged/plugins/tree/main/plugins/unpaged-antigravity";

export const AGENT_IDS = ["claude", "antigravity", "codex", "copilot"];

const COMMAND_TIMEOUT_MS = 120 * 1000;
const INSPECT_TIMEOUT_MS = 15 * 1000;

function getEnvVar(env, name) {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(env ?? {})) {
    if (k.toLowerCase() === target && typeof v === "string") {
      return v;
    }
  }
  return "";
}

function getLocalAppData(home, env, joinPath) {
  return getEnvVar(env, "LOCALAPPDATA").trim() || joinPath(home, "AppData", "Local");
}

function getRoamingAppData(home, env, joinPath) {
  return getEnvVar(env, "APPDATA").trim() || joinPath(home, "AppData", "Roaming");
}

function getProgramFiles(env) {
  return getEnvVar(env, "ProgramFiles").trim() || "C:\\Program Files";
}

function getXdgConfigHome(home, env, joinPath) {
  return getEnvVar(env, "XDG_CONFIG_HOME").trim() || joinPath(home, ".config");
}

function getXdgDataHome(home, env, joinPath) {
  return getEnvVar(env, "XDG_DATA_HOME").trim() || joinPath(home, ".local", "share");
}

export const AGENT_SPECS = Object.freeze({
  claude: {
    id: "claude",
    label: "Claude Code",
    aliases: ["claude", "claude-code"],
    binary: "claude",
    extraDirs: (home, joinPath) => [joinPath(home, ".local", "bin"), joinPath(home, ".claude", "local")],
    // The MSIX Claude Desktop app registers a WindowsApps\Claude.exe GUI alias
    // on PATH that launches the desktop window instead of acting as the CLI.
    isValidBinary: (candidate, platform) =>
      platform !== "win32" || !/[/\\]microsoft[/\\]windowsapps[/\\]claude\.exe$/i.test(candidate),
    presencePaths: (home, env, platform, joinPath) => {
      const configDir = getEnvVar(env, "CLAUDE_CONFIG_DIR").trim() || joinPath(home, ".claude");
      const paths = [configDir];
      if (platform === "darwin") {
        paths.push(
          "/Applications/Claude.app",
          joinPath(home, "Applications", "Claude.app"),
          joinPath(home, "Library", "Application Support", "Claude"),
        );
      } else if (platform === "win32") {
        const local = getLocalAppData(home, env, joinPath);
        const roaming = getRoamingAppData(home, env, joinPath);
        paths.push(
          joinPath(roaming, "Claude"),
          joinPath(local, "AnthropicClaude"),
          joinPath(local, "Programs", "Claude"),
          joinPath(local, "Microsoft", "WindowsApps", "Claude.exe"),
        );
      } else {
        paths.push(joinPath(getXdgConfigHome(home, env, joinPath), "Claude"));
      }
      return paths;
    },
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
    inspectDisk: ({ homeDir, env }) => inspectClaudeDisk({ homeDir, env }),
    directInstall: ({ homeDir, env, platform, getArchive, now }) =>
      installClaudeDirect({ homeDir, env, platform, getArchive, now }),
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
    presencePaths: (home, env, platform, joinPath) => {
      const paths = [
        joinPath(home, ".gemini", "config"),
        joinPath(home, ".gemini", "antigravity"),
      ];
      if (platform === "darwin") {
        paths.push(
          "/Applications/Antigravity.app",
          joinPath(home, "Applications", "Antigravity.app"),
          "/Applications/Antigravity IDE.app",
          joinPath(home, "Applications", "Antigravity IDE.app"),
          joinPath(home, "Library", "Application Support", "Antigravity"),
          joinPath(home, "Library", "Application Support", "Antigravity IDE"),
        );
      } else if (platform === "win32") {
        const local = getLocalAppData(home, env, joinPath);
        const roaming = getRoamingAppData(home, env, joinPath);
        const programFiles = getProgramFiles(env);
        paths.push(
          joinPath(local, "Programs", "Antigravity"),
          joinPath(local, "Antigravity"),
          joinPath(roaming, "Antigravity"),
          joinPath(programFiles, "Antigravity"),
        );
      } else {
        paths.push(
          joinPath(getXdgConfigHome(home, env, joinPath), "Antigravity"),
          joinPath(getXdgDataHome(home, env, joinPath), "antigravity"),
          "/opt/Antigravity",
          "/usr/share/antigravity",
        );
      }
      return paths;
    },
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
    inspectDisk: ({ homeDir }) => inspectAntigravityDisk({ homeDir }),
    directInstall: ({ homeDir, platform, getArchive }) =>
      installAntigravityDirect({ homeDir, platform, getArchive }),
  },
  codex: {
    id: "codex",
    label: "Codex",
    aliases: ["codex"],
    binary: "codex",
    extraDirs: (home, joinPath) => [joinPath(home, ".local", "bin")],
    presencePaths: (home, env, platform, joinPath) => {
      const codexHome = getEnvVar(env, "CODEX_HOME").trim() || joinPath(home, ".codex");
      const paths = [codexHome];
      if (platform === "darwin") {
        paths.push(
          "/Applications/Codex.app",
          joinPath(home, "Applications", "Codex.app"),
          "/Applications/ChatGPT.app/Contents/Resources/codex-cli",
          joinPath(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli"),
          joinPath(home, "Library", "Application Support", "Codex"),
          joinPath(home, "Library", "Application Support", "com.openai.codex"),
        );
      } else if (platform === "win32") {
        const local = getLocalAppData(home, env, joinPath);
        const roaming = getRoamingAppData(home, env, joinPath);
        paths.push(
          joinPath(local, "Programs", "Codex"),
          joinPath(local, "Codex"),
          joinPath(roaming, "Codex"),
        );
      } else {
        paths.push(
          joinPath(getXdgConfigHome(home, env, joinPath), "Codex"),
          "/opt/Codex",
          "/usr/lib/codex",
        );
      }
      return paths;
    },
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
    inspectDisk: ({ homeDir, env }) => inspectCodexDisk({ homeDir, env }),
    directInstall: ({ homeDir, env, platform, getArchive }) =>
      installCodexDirect({ homeDir, env, platform, getArchive }),
    postInstallNote:
      'Codex: open Settings -> Hooks -> From Plugins -> Unpaged for Codex and click Trust (or run "codex" and open "/hooks").',
  },
  copilot: {
    id: "copilot",
    label: "GitHub Copilot",
    aliases: ["copilot", "github-copilot"],
    binary: "copilot",
    extraDirs: (home, joinPath) => [joinPath(home, ".local", "bin")],
    presencePaths: (home, env, platform, joinPath) => {
      const copilotHome = getEnvVar(env, "COPILOT_HOME").trim() || joinPath(home, ".copilot");
      const paths = [copilotHome];
      if (platform === "darwin") {
        paths.push(
          "/Applications/GitHub Copilot.app",
          joinPath(home, "Applications", "GitHub Copilot.app"),
          joinPath(home, "Library", "Application Support", "com.github.githubapp"),
        );
      } else if (platform === "win32") {
        const local = getLocalAppData(home, env, joinPath);
        const roaming = getRoamingAppData(home, env, joinPath);
        const programFiles = getProgramFiles(env);
        paths.push(
          joinPath(local, "Programs", "GitHub Copilot"),
          joinPath(local, "GitHub Copilot"),
          joinPath(roaming, "GitHub Copilot"),
          joinPath(local, "com.github.githubapp"),
          joinPath(roaming, "com.github.githubapp"),
          joinPath(programFiles, "GitHub Copilot"),
        );
      } else {
        paths.push(
          joinPath(getXdgConfigHome(home, env, joinPath), "GitHub Copilot"),
          joinPath(getXdgConfigHome(home, env, joinPath), "copilot"),
          joinPath(getXdgDataHome(home, env, joinPath), "copilot"),
          "/opt/GitHub Copilot",
        );
      }
      return paths;
    },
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
    inspectDisk: ({ homeDir, env }) => inspectCopilotDisk({ homeDir, env }),
    directInstall: ({ homeDir, env, platform, getArchive, now }) =>
      installCopilotDirect({ homeDir, env, platform, getArchive, now }),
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

async function defaultPathExists(targetPath) {
  try {
    await access(targetPath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function getPathValue(env) {
  return getEnvVar(env, "PATH");
}

function getWindowsExts(env) {
  const raw = getEnvVar(env, "PATHEXT").trim();
  if (raw) {
    return raw
      .split(";")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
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
    isValidBinary = () => true,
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
      if ((await isExecutable(candidate, platform)) && isValidBinary(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

function compareVersionNamesDesc(a, b) {
  const partsA = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const partsB = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  const max = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < max; i++) {
    const va = partsA[i] ?? 0;
    const vb = partsB[i] ?? 0;
    if (va !== vb) return vb - va;
  }
  return b.localeCompare(a);
}

export async function findBundledBinary(
  id,
  {
    homeDir = homedir(),
    env = process.env,
    platform = process.platform,
    isExecutable = isExecutableFile,
    readdirImpl = readdir,
  } = {},
) {
  const joinPath = platform === "win32" ? win32.join : posix.join;
  const isAbs = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;

  if (id === "claude") {
    const claudeAppData =
      platform === "darwin"
        ? joinPath(homeDir, "Library", "Application Support", "Claude")
        : platform === "win32"
          ? joinPath(getRoamingAppData(homeDir, env, joinPath), "Claude")
          : joinPath(getXdgConfigHome(homeDir, env, joinPath), "Claude");
    for (const bundleSubdir of ["claude-code", "claude-code-fixed"]) {
      const claudeCodeDir = joinPath(claudeAppData, bundleSubdir);

      let versionEntries;
      try {
        versionEntries = await readdirImpl(claudeCodeDir, { withFileTypes: true });
      } catch {
        continue;
      }

      const versionDirs = versionEntries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(compareVersionNamesDesc);

      for (const ver of versionDirs) {
        const verDir = joinPath(claudeCodeDir, ver);
        try {
          const children = await readdirImpl(verDir, { withFileTypes: true });
          const subDirs = children
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .sort();
          for (const sub of subDirs) {
            const nestedCandidate =
              platform === "darwin"
                ? joinPath(verDir, sub, "claude.app", "Contents", "MacOS", "claude")
                : platform === "win32"
                  ? joinPath(verDir, sub, "claude.exe")
                  : joinPath(verDir, sub, "claude");
            if (await isExecutable(nestedCandidate, platform)) {
              return nestedCandidate;
            }
          }
        } catch {
          // Check direct binary below if reading subdirectories failed.
        }

        const directCandidate = joinPath(verDir, platform === "win32" ? "claude.exe" : "claude");
        if (await isExecutable(directCandidate, platform)) {
          return directCandidate;
        }
      }
    }
    return null;
  }

  if (id === "codex") {
    const candidates = [];
    const customPath = getEnvVar(env, "UNPAGED_CODEX_PATH").trim();
    if (customPath && isAbs(customPath)) {
      candidates.push(customPath);
    }
    if (platform === "darwin") {
      candidates.push(
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
        "/Applications/ChatGPT.app/Contents/Resources/codex",
        "/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex",
        "/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
        "/Applications/Codex.app/Contents/Resources/codex",
        joinPath(
          homeDir,
          "Applications",
          "ChatGPT.app",
          "Contents",
          "Resources",
          "codex-cli",
          "bin",
          "codex",
        ),
        joinPath(
          homeDir,
          "Applications",
          "ChatGPT.app",
          "Contents",
          "Resources",
          "codex-cli",
          "CodexCLI.app",
          "Contents",
          "MacOS",
          "codex",
        ),
        joinPath(
          homeDir,
          "Applications",
          "Codex.app",
          "Contents",
          "Resources",
          "codex-cli",
          "bin",
          "codex",
        ),
        joinPath(
          homeDir,
          "Applications",
          "Codex.app",
          "Contents",
          "Resources",
          "codex-cli",
          "CodexCLI.app",
          "Contents",
          "MacOS",
          "codex",
        ),
        joinPath(homeDir, "Applications", "Codex.app", "Contents", "Resources", "codex"),
      );
    } else if (platform !== "win32") {
      candidates.push(
        "/usr/lib/chatgpt/resources/codex",
        "/usr/lib/codex/resources/codex",
        "/opt/Codex/resources/codex",
      );
    }

    for (const candidate of candidates) {
      if (await isExecutable(candidate, platform)) {
        return candidate;
      }
    }
    return null;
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
  findBundledBinaryImpl = findBundledBinary,
  pathExistsImpl = defaultPathExists,
  runCommand = defaultRunCommand,
} = {}) {
  const joinPath = platform === "win32" ? win32.join : posix.join;
  return Promise.all(
    AGENT_IDS.map(async (id) => {
      const spec = AGENT_SPECS[id];
      let binaryPath = await findBinaryImpl(spec.binary, {
        env,
        platform,
        homeDir,
        extraDirs: spec.extraDirs(homeDir, joinPath, platform),
        ...(spec.isValidBinary ? { isValidBinary: spec.isValidBinary } : {}),
      });
      let binarySource = binaryPath ? "path" : null;
      if (!binaryPath && typeof findBundledBinaryImpl === "function") {
        binaryPath = await findBundledBinaryImpl(id, { homeDir, env, platform });
        if (binaryPath) {
          binarySource = "bundled";
        }
      }

      const support = spec.checkSupport ? spec.checkSupport({ platform, nodeMajor }) : { supported: true };

      if (binaryPath) {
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
          } else if (binarySource === "bundled" && spec.inspectDisk) {
            const diskInspected = await spec.inspectDisk({ homeDir, env, platform });
            installed = diskInspected.installed;
            version = diskInspected.version;
          }
        }

        return {
          id,
          label: spec.label,
          detected: true,
          installMode: "cli",
          binarySource,
          supported: support.supported,
          unsupportedReason: support.supported ? null : support.reason,
          binaryPath,
          detectedPath: binaryPath,
          installed,
          version,
        };
      }

      if (spec.presencePaths && typeof pathExistsImpl === "function") {
        let matchedPath = null;
        for (const candidate of spec.presencePaths(homeDir, env, platform, joinPath)) {
          if (await pathExistsImpl(candidate)) {
            matchedPath = candidate;
            break;
          }
        }
        if (matchedPath) {
          let installed = false;
          let version = null;
          let effectiveSupport = support;
          if (effectiveSupport.supported && spec.inspectDisk) {
            const inspected = await spec.inspectDisk({ homeDir, env, platform });
            installed = inspected.installed;
            version = inspected.version;
            if (
              id === "antigravity" &&
              inspected.installed &&
              inspected.dirName &&
              inspected.dirName !== "unpaged"
            ) {
              effectiveSupport = {
                supported: false,
                reason: `installed through Antigravity Customizations ("${inspected.dirName}") — update it there`,
              };
            }
          }
          return {
            id,
            label: spec.label,
            detected: true,
            installMode: "direct",
            binarySource: null,
            supported: effectiveSupport.supported,
            unsupportedReason: effectiveSupport.supported ? null : effectiveSupport.reason,
            binaryPath: null,
            detectedPath: matchedPath,
            installed,
            version,
          };
        }
      }

      return {
        id,
        label: spec.label,
        detected: false,
        installMode: null,
        binarySource: null,
        supported: true,
        unsupportedReason: null,
        binaryPath: null,
        detectedPath: null,
        installed: false,
        version: null,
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
  {
    runCommand = defaultRunCommand,
    env = process.env,
    platform = process.platform,
    homeDir = homedir(),
    getArchive = null,
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
  } = {},
) {
  const spec = AGENT_SPECS[agentInfo.id];
  if (!spec) {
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

  const runDirectInstall = async () => {
    const archiveGetter = getArchive ?? createArchiveCache(() => fetchPluginsArchive({ fetchImpl }));
    try {
      const outcome = await spec.directInstall({
        homeDir,
        env,
        platform,
        getArchive: archiveGetter,
        now,
      });
      return {
        id: agentInfo.id,
        label: agentInfo.label,
        action: effectiveAction,
        ok: true,
        postInstallNote: outcome?.postInstallNote ?? spec.postInstallNote ?? null,
      };
    } catch (error) {
      return {
        id: agentInfo.id,
        label: agentInfo.label,
        action: effectiveAction,
        ok: false,
        step: "direct install",
        error: error?.message || "Direct plugin installation failed",
      };
    }
  };

  if (agentInfo.binaryPath) {
    const steps = effectiveAction === "update" ? spec.updateSteps : spec.installSteps;
    let cliFailure = null;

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
        cliFailure = {
          id: agentInfo.id,
          label: agentInfo.label,
          action: effectiveAction,
          ok: false,
          step: step.label,
          error: summarizeFailure(res),
        };
        break;
      }
    }

    if (!cliFailure) {
      return {
        id: agentInfo.id,
        label: agentInfo.label,
        action: effectiveAction,
        ok: true,
        postInstallNote: spec.postInstallNote ?? null,
      };
    }

    // When a desktop-bundled CLI binary (not a user-installed CLI on PATH)
    // fails — for example because git is absent or the bundled binary cannot
    // run standalone — fall back seamlessly to direct disk installation.
    if (agentInfo.binarySource === "bundled" && spec.directInstall) {
      const directResult = await runDirectInstall();
      if (directResult.ok) {
        return directResult;
      }
      return {
        ...directResult,
        error: `${cliFailure.error}; direct install fallback failed: ${directResult.error}`,
      };
    }

    return cliFailure;
  }

  if (spec.directInstall && (agentInfo.installMode === "direct" || agentInfo.detected)) {
    return runDirectInstall();
  }

  return { id: agentInfo.id, label: agentInfo.label, ok: false, error: "CLI binary not found" };
}
