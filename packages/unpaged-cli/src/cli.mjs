// Command-line entrypoint logic for `npx unpaged-cli`.
//
// Subcommands:
//   unpaged-cli [install] [--yes] [--only <agents>] [--no-browser] [--force-login]
//   unpaged-cli update    [--yes] [--only <agents>]
//   unpaged-cli login     [--no-browser]
//   unpaged-cli logout
//   unpaged-cli status    [--json]

import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import {
  DEFAULT_SERVER_ORIGIN,
  ensureFreshAuth,
  readAuthRecord,
} from "./auth-store.mjs";
import {
  applyAgentAction,
  detectAgents,
  parseOnlyList,
} from "./agents.mjs";
import {
  loginWithOAuth,
  logoutAndRevoke,
} from "./oauth-client.mjs";
import { clearPluginUpdateCache } from "./update-check.mjs";

const AGENT_TO_PLUGIN_KEY = Object.freeze({
  claude: "unpaged",
  copilot: "unpaged",
  antigravity: "unpaged-antigravity",
  codex: "unpaged-codex",
});

export const CLI_VERSION = "0.1.0";

const PROXY_ENV_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

/**
 * Node's built-in `fetch` ignores HTTP(S)_PROXY unless `NODE_USE_ENV_PROXY=1`
 * (or `--use-env-proxy`) is present at process startup. Returns `true` when a
 * proxy variable is configured and the current process has not already opted in
 * or explicitly opted out (`NODE_USE_ENV_PROXY=0`).
 */
export function shouldReexecWithEnvProxy(env = process.env, execArgv = process.execArgv) {
  if (env.NODE_USE_ENV_PROXY !== undefined) return false;
  if (Array.isArray(execArgv) && execArgv.includes("--use-env-proxy")) return false;
  if (typeof env.NODE_OPTIONS === "string" && /(^|\s)--use-env-proxy(\s|$)/.test(env.NODE_OPTIONS)) {
    return false;
  }
  return PROXY_ENV_KEYS.some((key) => typeof env[key] === "string" && env[key].trim().length > 0);
}

const HELP_TEXT = `Usage: npx unpaged-cli [command] [options]

Install, sign in once, and update Unpaged plugins across Claude Code,
Antigravity, Codex, and GitHub Copilot.

Commands:
  install (default)  Sign in once and install Unpaged into detected agents
  update             Update Unpaged plugins across installed agents
  login              Sign in (or re-sign in) once for all agents
  logout             Revoke shared sign-in and remove ~/.unpaged/auth.json
  status             Show sign-in status and detected agents

Options:
  --only <agents>    Comma-separated list: claude, antigravity, codex, copilot
  -y, --yes          Skip interactive confirmation prompt
  --no-browser       Print the sign-in URL instead of opening a browser
  --force-login      Start a fresh browser sign-in even if already signed in
  --json             Output machine-readable JSON (for status)
  -v, --version      Show version
  -h, --help         Show this help
`;

export function parseCliArgs(argv) {
  const args = [...argv];
  let command = null;
  const options = {
    yes: false,
    noBrowser: false,
    forceLogin: false,
    json: false,
    help: false,
    version: false,
    only: null,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "-v" || arg === "--version") {
      options.version = true;
    } else if (arg === "-y" || arg === "--yes") {
      options.yes = true;
    } else if (arg === "--no-browser") {
      options.noBrowser = true;
    } else if (arg === "--force-login") {
      options.forceLogin = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--only") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("--only requires a value (e.g. --only claude,antigravity)");
      }
      options.only = parseOnlyList(next);
      i++;
    } else if (arg.startsWith("--only=")) {
      options.only = parseOnlyList(arg.slice("--only=".length));
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!command) {
      command = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  const resolvedCommand = command ?? "install";
  const validCommands = new Set(["install", "update", "login", "logout", "status", "help"]);
  if (!validCommands.has(resolvedCommand)) {
    throw new Error(`Unknown command "${resolvedCommand}". Run "npx unpaged-cli --help" for usage.`);
  }
  if (resolvedCommand === "help") {
    options.help = true;
  }

  return { command: resolvedCommand, options };
}

async function defaultConfirm(promptText, { input = process.stdin, output = process.stderr } = {}) {
  const rl = createInterface({ input, output });
  try {
    return await rl.question(promptText);
  } finally {
    rl.close();
  }
}

export async function runCli(
  argv,
  {
    stdout = process.stdout,
    stderr = process.stderr,
    isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY),
    homeDir = homedir(),
    serverOrigin = DEFAULT_SERVER_ORIGIN,
    allowLoopback = false,
    platform = process.platform,
    nodeMajor = Number(process.versions.node.split(".")[0]),
    env = process.env,
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    detectAgentsImpl = detectAgents,
    applyAgentActionImpl = applyAgentAction,
    loginImpl = loginWithOAuth,
    logoutImpl = logoutAndRevoke,
    confirmPrompt = defaultConfirm,
  } = {},
) {
  const out = (line = "") => stdout.write(`${line}\n`);
  const err = (line = "") => stderr.write(`${line}\n`);

  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    err(`Error: ${error.message}`);
    return 2;
  }

  const { command, options } = parsed;
  if (options.help) {
    out(HELP_TEXT.trimEnd());
    return 0;
  }
  if (options.version) {
    out(CLI_VERSION);
    return 0;
  }

  if (nodeMajor < 22) {
    err(`Unpaged requires Node.js 22 or newer (detected Node ${nodeMajor}).`);
    return 1;
  }

  if (command === "login") {
    return runLogin({
      out,
      err,
      homeDir,
      serverOrigin,
      allowLoopback,
      noBrowser: options.noBrowser,
      fetchImpl,
      now,
      loginImpl,
    });
  }

  if (command === "logout") {
    const result = await logoutImpl({ homeDir, fetchImpl, allowLoopback });
    if (!result.hadAuth) {
      out("Not signed in to Unpaged.");
      return 0;
    }
    if (result.revokedOnServer) {
      out("Signed out of Unpaged and revoked the shared sign-in across all agents.");
    } else {
      out("Removed local Unpaged sign-in (could not reach server to revoke token remotely).");
    }
    return 0;
  }

  if (command === "status") {
    const auth = await readAuthRecord({ homeDir, allowLoopback });
    const fresh = auth ? await ensureFreshAuth({ homeDir, fetchImpl, now, allowLoopback }) : { status: "missing" };
    const agents = await detectAgentsImpl({ env, platform, nodeMajor, homeDir });

    if (options.json) {
      out(
        JSON.stringify(
          {
            version: CLI_VERSION,
            auth: {
              status: fresh.status,
              serverOrigin: auth?.serverOrigin ?? null,
              expiresAt: fresh.auth?.expiresAt ?? auth?.expiresAt ?? null,
            },
            agents: agents.map((a) => ({
              id: a.id,
              label: a.label,
              detected: a.detected,
              supported: a.supported,
              unsupportedReason: a.unsupportedReason,
              installed: a.installed,
              version: a.version,
            })),
          },
          null,
          2,
        ),
      );
      return 0;
    }

    const authSummary =
      fresh.status === "ok"
        ? "signed in (shared across all agents)"
        : fresh.status === "expired"
          ? 'expired (run "npx unpaged-cli login")'
          : fresh.status === "transient_error"
            ? `stored locally (could not verify online: ${fresh.reason})`
            : 'not signed in (run "npx unpaged-cli login")';
    out(`Unpaged sign-in: ${authSummary}`);
    out("");
    out("Coding agents:");
    for (const agent of agents) {
      if (!agent.detected) {
        out(`  - ${agent.label}: not found`);
      } else if (!agent.supported) {
        out(`  - ${agent.label}: skipped (${agent.unsupportedReason})`);
      } else if (agent.installed) {
        out(`  - ${agent.label}: installed${agent.version ? ` (v${agent.version})` : ""}`);
      } else {
        out(`  - ${agent.label}: detected (plugin not installed)`);
      }
    }
    return 0;
  }

  // Install or update flow
  if (command === "install") {
    const existing = options.forceLogin
      ? { status: "missing" }
      : await ensureFreshAuth({ homeDir, fetchImpl, now, allowLoopback });

    if (existing.status === "ok") {
      out("Already signed in to Unpaged (shared across all agents).");
    } else {
      const loginExit = await runLogin({
        out,
        err,
        homeDir,
        serverOrigin,
        allowLoopback,
        noBrowser: options.noBrowser,
        fetchImpl,
        now,
        loginImpl,
      });
      if (loginExit !== 0) return loginExit;
    }
  } else if (command === "update") {
    const authState = await ensureFreshAuth({ homeDir, fetchImpl, now, allowLoopback });
    if (authState.status === "missing" || authState.status === "expired") {
      out('Note: Unpaged sign-in is missing or expired. Run "npx unpaged-cli login" after updating.');
    }
  }

  const allAgents = await detectAgentsImpl({ env, platform, nodeMajor, homeDir });
  let candidates = allAgents;
  if (options.only) {
    const allowed = new Set(options.only);
    candidates = allAgents.filter((a) => allowed.has(a.id));
  } else if (command === "update") {
    candidates = allAgents.filter((a) => a.detected && a.installed);
    if (candidates.length === 0) {
      candidates = allAgents.filter((a) => a.detected);
    }
  } else {
    candidates = allAgents.filter((a) => a.detected);
  }

  const missingRequested = options.only
    ? candidates.filter((a) => !a.detected)
    : [];
  const unsupported = candidates.filter((a) => a.detected && !a.supported);
  let targets = candidates.filter((a) => a.detected && a.supported);

  for (const agent of missingRequested) {
    err(`Skipped ${agent.label}: CLI not found on PATH.`);
  }
  for (const agent of unsupported) {
    out(`Skipped ${agent.label}: ${agent.unsupportedReason}.`);
  }

  if (targets.length === 0) {
    out("");
    out("No supported coding agent CLIs were detected on PATH (checked claude, agy, codex, copilot).");
    if (command === "install") {
      out("Your Unpaged sign-in is saved — install a coding agent CLI and run \"npx unpaged-cli\" again.");
    }
    out(
      'Using the GitHub Copilot desktop app without the CLI? Run "/plugin marketplace add unpaged/plugins" then "/plugin install unpaged@unpaged" in Copilot chat.',
    );
    return missingRequested.length > 0 ? 1 : 0;
  }

  if (!options.yes && isTTY && !options.only) {
    const verb = command === "update" ? "Update" : "Install/update";
    const names = targets.map((a) => a.label).join(", ");
    const answer = (
      await confirmPrompt(
        `\n${verb} Unpaged plugin for ${names}? [Y/n, or enter comma-separated names]: `,
      )
    ).trim();
    if (/^(n|no)$/i.test(answer)) {
      out("Cancelled. Your Unpaged sign-in stays saved.");
      return 0;
    }
    if (answer && !/^(y|yes)$/i.test(answer)) {
      try {
        const picked = new Set(parseOnlyList(answer));
        targets = targets.filter((a) => picked.has(a.id));
      } catch (error) {
        err(`Error: ${error.message}`);
        return 2;
      }
      if (targets.length === 0) {
        out("No matching detected agents selected.");
        return 0;
      }
    }
  }

  out("");
  const notes = [];
  let failures = 0;
  for (const agent of targets) {
    const result = await applyAgentActionImpl(agent, command, { env, platform });
    if (result.ok) {
      const doneVerb = result.action === "update" ? "Updated" : "Installed";
      out(`  [ok] ${doneVerb} Unpaged plugin for ${result.label}`);
      if (result.postInstallNote) notes.push(result.postInstallNote);
      const pluginKey = AGENT_TO_PLUGIN_KEY[agent.id];
      if (pluginKey) {
        await clearPluginUpdateCache(pluginKey, { homeDir, now }).catch(() => {});
      }
    } else {
      failures++;
      err(`  [fail] ${result.label} (${result.step ?? command}): ${result.error}`);
    }
  }

  if (notes.length > 0) {
    out("");
    for (const note of notes) {
      out(`Note: ${note}`);
    }
  }

  if (failures === 0 && missingRequested.length === 0) {
    out("");
    out('Done. Restart any open coding agents if their plugin list did not reload automatically.');
    out('Run "npx unpaged-cli update" anytime to update all installed Unpaged plugins.');
  }

  return failures > 0 || missingRequested.length > 0 ? 1 : 0;
}

async function runLogin({
  out,
  err,
  homeDir,
  serverOrigin,
  allowLoopback,
  noBrowser,
  fetchImpl,
  now,
  loginImpl,
}) {
  try {
    await loginImpl({
      serverOrigin,
      homeDir,
      noBrowser,
      fetchImpl,
      now,
      allowLoopback,
      onAuthorizeUrl: ({ authorizeUrl, browserOpened }) => {
        if (browserOpened) {
          out("Opened your browser to sign in to Unpaged. Waiting for confirmation...");
        } else {
          out("Open this URL in your browser to sign in to Unpaged:");
          out(`  ${authorizeUrl}`);
        }
      },
    });
    out("Signed in to Unpaged (shared across all coding agents).");
    return 0;
  } catch (error) {
    err(`Sign-in failed: ${error?.message ?? "unknown error"}`);
    return 1;
  }
}
