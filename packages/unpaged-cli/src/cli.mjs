// Command-line entrypoint logic for `npx unpaged-cli`.
//
// Subcommands:
//   unpaged-cli [install] [--yes] [--only <agents>] [--local-dir <path>] [--no-local] [--no-browser] [--force-login]
//   unpaged-cli update    [--yes] [--only <agents>] [--local-dir <path>] [--no-local]
//   unpaged-cli login     [--no-browser]
//   unpaged-cli logout
//   unpaged-cli status    [--json]

import { mkdir, stat } from "node:fs/promises";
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
  createArchiveCache,
  fetchPluginsArchive,
} from "./direct-install.mjs";
import {
  LOCAL_MODE_DESKTOP,
  LOCAL_MODE_STANDALONE,
  defaultInstallLocalDeps,
  deleteLocalPass,
  desktopAppDisplayPath,
  detectDesktopApp,
  downloadAndInstallLocalServer,
  ensureLocalPassFresh,
  expandWorkspacePath,
  fetchLocalMcpStatus,
  formatDisplayPath,
  isDesktopExecutableInstalled,
  isLocalPassValid,
  isLocalServerInstalled,
  localPaths,
  readLocalConfig,
  readLocalPass,
  writeLocalConfig,
} from "./local-store.mjs";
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

export const CLI_VERSION = "0.3.2";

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
  --local-dir <path> Folder for local .unpaged whiteboards (when enabled on your account)
  --no-local         Skip local whiteboards setup during install or update
  -y, --yes          Skip interactive confirmation prompts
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
    localDir: null,
    noLocal: false,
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
    } else if (arg === "--no-local") {
      options.noLocal = true;
    } else if (arg === "--local-dir") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("--local-dir requires a folder path (e.g. --local-dir ~/Documents/Unpaged)");
      }
      options.localDir = next;
      i++;
    } else if (arg.startsWith("--local-dir=")) {
      const val = arg.slice("--local-dir=".length);
      if (!val.trim()) {
        throw new Error("--local-dir requires a folder path (e.g. --local-dir ~/Documents/Unpaged)");
      }
      options.localDir = val;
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
    cwd = process.cwd(),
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
    detectDesktopAppImpl = detectDesktopApp,
    installLocalDepsImpl = defaultInstallLocalDeps,
    installLocalServerImpl = downloadAndInstallLocalServer,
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
    if (loginExit === 0) {
      await refreshExistingLocalPassAfterLogin({
        homeDir,
        fetchImpl,
        now,
        allowLoopback,
      });
    }
    return loginExit;
  }

  if (command === "logout") {
    const result = await logoutImpl({ homeDir, fetchImpl, allowLoopback });
    await deleteLocalPass({ homeDir }).catch(() => false);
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
    const localConfig = await readLocalConfig({ homeDir, allowLoopback });
    const localPass = await readLocalPass({ homeDir });
    const configuredDesktop = localConfig?.mode === LOCAL_MODE_DESKTOP;
    let desktopInstalled = configuredDesktop
      ? await isDesktopExecutableInstalled(localConfig, { platform })
      : false;
    let effectiveDesktopExecutable = configuredDesktop ? localConfig.desktopExecutable : null;
    let autoDetectedDesktop = false;
    if (!desktopInstalled && (!localConfig || configuredDesktop)) {
      const detected = await detectDesktopAppImpl({ homeDir, platform }).catch(() => null);
      if (detected && (configuredDesktop || !localPass)) {
        desktopInstalled = true;
        effectiveDesktopExecutable = detected.executable;
        autoDetectedDesktop = !configuredDesktop;
      }
    }
    const isDesktopMode = configuredDesktop || autoDetectedDesktop;
    const serverInstalled = isDesktopMode
      ? false
      : await isLocalServerInstalled({ homeDir, config: localConfig });
    const nowMs = now();
    const passStatus = isDesktopMode
      ? "managed-by-app"
      : !localPass
        ? "missing"
        : isLocalPassValid(localPass, nowMs)
          ? "valid"
          : "expired";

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
            local: {
              configured: Boolean(localConfig) || autoDetectedDesktop,
              autoDetected: autoDetectedDesktop,
              mode: isDesktopMode ? LOCAL_MODE_DESKTOP : (localConfig?.mode ?? null),
              desktopExecutable: effectiveDesktopExecutable,
              desktopInstalled,
              workspaceDir: localConfig?.workspaceDir ?? null,
              serverInstalled,
              packageVersion: localConfig?.packageVersion ?? null,
              passStatus,
              passExpiresAt: isDesktopMode ? null : (localPass?.expiresAt ?? null),
            },
            agents: agents.map((a) => ({
              id: a.id,
              label: a.label,
              detected: a.detected,
              installMode: a.installMode ?? null,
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
    if (localConfig || localPass || autoDetectedDesktop) {
      let localDetail;
      if (isDesktopMode) {
        const appDisplay = desktopAppDisplayPath(effectiveDesktopExecutable, homeDir);
        localDetail = desktopInstalled
          ? `ready via Unpaged for Mac (${appDisplay})${autoDetectedDesktop ? " (auto-detected)" : ""}`
          : `Unpaged for Mac not found at ${appDisplay} — reinstall it or run "npx unpaged-cli"`;
      } else {
        const folderDisplay = localConfig ? formatDisplayPath(localConfig.workspaceDir, homeDir) : "(no folder configured)";
        if (!serverInstalled) {
          localDetail = `${folderDisplay} (helper not installed — run "npx unpaged-cli")`;
        } else if (passStatus === "valid") {
          const versionTag = localConfig?.packageVersion ? `v${localConfig.packageVersion}, ` : "";
          localDetail = `ready in ${folderDisplay} (${versionTag}offline pass valid until ${new Date(localPass.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})`;
        } else if (passStatus === "expired") {
          localDetail = `${folderDisplay} (offline pass expired — run "npx unpaged-cli" to refresh)`;
        } else {
          localDetail = `${folderDisplay} (offline pass missing — run "npx unpaged-cli")`;
        }
      }
      out(`Local whiteboards: ${localDetail}`);
    }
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
    const reason =
      agent.id === "copilot"
        ? "CLI not found on PATH."
        : "not found (no CLI, desktop app, or config folder detected).";
    err(`Skipped ${agent.label}: ${reason}`);
  }
  for (const agent of unsupported) {
    out(`Skipped ${agent.label}: ${agent.unsupportedReason}.`);
  }

  if (targets.length === 0) {
    out("");
    out("No supported coding agents were detected (checked Claude Code, Antigravity, Codex, and GitHub Copilot).");
    if (command === "install") {
      out('Your Unpaged sign-in is saved — install or open a coding agent and run "npx unpaged-cli" again.');
    }
    out(
      'Using the GitHub Copilot desktop app without the CLI? Run "/plugin marketplace add unpaged/plugins" then "/plugin install unpaged@unpaged" in Copilot chat.',
    );
    const localResult = await setupLocalWhiteboards({
      command,
      options,
      isTTY,
      homeDir,
      cwd,
      allowLoopback,
      fetchImpl,
      now,
      confirmPrompt,
      detectDesktopAppImpl,
      installLocalDepsImpl,
      installLocalServerImpl,
      env,
      platform,
      out,
      err,
    });
    if (localResult.notes.length > 0) {
      out("");
      for (const note of localResult.notes) {
        out(`Note: ${note}`);
      }
    }
    return missingRequested.length > 0 || !localResult.ok ? 1 : 0;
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
  const getArchive = createArchiveCache(() => fetchPluginsArchive({ fetchImpl }));
  for (const agent of targets) {
    const result = await applyAgentActionImpl(agent, command, {
      env,
      platform,
      homeDir,
      getArchive,
      fetchImpl,
      now,
    });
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

  const localResult = await setupLocalWhiteboards({
    command,
    options,
    isTTY,
    homeDir,
    cwd,
    allowLoopback,
    fetchImpl,
    now,
    confirmPrompt,
    detectDesktopAppImpl,
    installLocalDepsImpl,
    installLocalServerImpl,
    env,
    platform,
    out,
    err,
  });
  if (!localResult.ok) {
    failures++;
  }
  for (const note of localResult.notes) {
    notes.push(note);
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

async function refreshExistingLocalPassAfterLogin({ homeDir, fetchImpl, now, allowLoopback }) {
  const existingConfig = await readLocalConfig({ homeDir, allowLoopback }).catch(() => null);
  if (!existingConfig || existingConfig.mode === LOCAL_MODE_DESKTOP) return;
  const passOutcome = await ensureLocalPassFresh({
    homeDir,
    fetchImpl,
    now,
    allowLoopback,
    force: true,
  }).catch(() => null);
  if (
    passOutcome?.status === "denied" &&
    (passOutcome.reason === "unavailable" || passOutcome.reason === "unverified")
  ) {
    await deleteLocalPass({ homeDir }).catch(() => false);
  }
}

async function setupLocalWhiteboards({
  command,
  options,
  isTTY,
  homeDir,
  cwd,
  allowLoopback,
  fetchImpl,
  now,
  confirmPrompt,
  detectDesktopAppImpl,
  installLocalDepsImpl,
  installLocalServerImpl,
  env,
  platform,
  out,
  err,
}) {
  const notes = [];
  if (options.noLocal) {
    return { ok: true, notes };
  }

  const existingConfig = await readLocalConfig({ homeDir, allowLoopback }).catch(() => null);
  const existingPass = await readLocalPass({ homeDir }).catch(() => null);

  const status = await fetchLocalMcpStatus({
    homeDir,
    fetchImpl,
    now,
    allowLoopback,
  });

  if (status.status === "auth_required" || status.status === "not_supported") {
    return { ok: true, notes };
  }

  if (status.status === "transient_error") {
    if (existingConfig) {
      notes.push("Could not check Local files status online; kept existing local whiteboards setup.");
    }
    return { ok: true, notes };
  }

  if (status.status === "denied") {
    const permissionEnded = status.reason === "unavailable" || status.reason === "unverified";
    if (permissionEnded && existingPass) {
      await deleteLocalPass({ homeDir }).catch(() => false);
      if (existingConfig?.workspaceDir) {
        out("");
        out(
          `Local files are no longer active on this account; removed the offline pass. Your existing .unpaged files in ${formatDisplayPath(existingConfig.workspaceDir, homeDir)} were left untouched.`,
        );
      }
    } else if (options.localDir) {
      notes.push("Local files are not available on this account yet, so --local-dir was skipped.");
    }
    return { ok: true, notes };
  }

  if (status.status !== "allowed") {
    return { ok: true, notes };
  }

  // Prefer the installed Unpaged Mac desktop app when available, unless the
  // user explicitly opted into a standalone folder via `--local-dir` (now or
  // previously). On an interactive `install` run when pinned to a folder, offer
  // an explicit prompt (default No) to switch back to Unpaged for Mac.
  const desktopApp = await detectDesktopAppImpl({ homeDir, platform }).catch(() => null);
  let keepExplicitStandalone = existingConfig?.preferStandalone === true;
  if (
    desktopApp &&
    !options.localDir &&
    keepExplicitStandalone &&
    command === "install" &&
    isTTY &&
    !options.yes &&
    existingConfig?.workspaceDir
  ) {
    const appDisplay = desktopAppDisplayPath(desktopApp.executable, homeDir);
    const folderDisplay = formatDisplayPath(existingConfig.workspaceDir, homeDir);
    const answer = (
      await confirmPrompt(
        `\nUnpaged for Mac is installed (${appDisplay}). Switch local whiteboards from ${folderDisplay} to Unpaged for Mac? [y/N]: `,
      )
    ).trim();
    if (/^y(es)?$/i.test(answer)) {
      keepExplicitStandalone = false;
    }
  }
  if (desktopApp && !options.localDir && !keepExplicitStandalone) {
    await deleteLocalPass({ homeDir }).catch(() => false);
    await writeLocalConfig(
      {
        mode: LOCAL_MODE_DESKTOP,
        desktopExecutable: desktopApp.executable,
        serverOrigin: status.serverOrigin,
        updatedAt: new Date(now()).toISOString(),
      },
      { homeDir, allowLoopback },
    );
    const appDisplay = desktopAppDisplayPath(desktopApp.executable, homeDir);
    if (existingConfig?.mode === LOCAL_MODE_STANDALONE && existingConfig.workspaceDir) {
      out(`  [ok] Switched local whiteboards to Unpaged for Mac (${appDisplay})`);
      out(
        `  Your existing .unpaged files in ${formatDisplayPath(existingConfig.workspaceDir, homeDir)} were left untouched.`,
      );
    } else {
      out(`  [ok] Local whiteboards ready via Unpaged for Mac (${appDisplay})`);
      out("  Coding agents will edit whiteboards directly inside the Unpaged Mac app.");
    }
    return { ok: true, notes };
  }

  const { defaultWorkspaceDir, serverDir: defaultServerDir } = localPaths(homeDir);
  const existingStandaloneConfig =
    existingConfig?.mode === LOCAL_MODE_STANDALONE ? existingConfig : null;
  const defaultDir = existingStandaloneConfig?.workspaceDir ?? defaultWorkspaceDir;
  let workspaceDir;

  try {
    if (options.localDir) {
      workspaceDir = expandWorkspacePath(options.localDir, { homeDir, cwd });
    } else if (isTTY && !options.yes && (command === "install" || !existingStandaloneConfig)) {
      const displayDefault = formatDisplayPath(defaultDir, homeDir);
      const promptText = existingStandaloneConfig
        ? `\nLocal whiteboards folder [${displayDefault}] (Enter to keep, or enter a new folder path): `
        : `\nLocal whiteboards are enabled on your Unpaged account.\nFolder for local .unpaged files [${displayDefault}] (Enter to accept, enter a path, or "skip"): `;
      const answer = (await confirmPrompt(promptText)).trim();
      if (!existingStandaloneConfig && /^(skip|none|n|no)$/i.test(answer)) {
        out('Skipped local whiteboards setup. Run "npx unpaged-cli" again anytime to enable it.');
        return { ok: true, notes };
      }
      workspaceDir = answer ? expandWorkspacePath(answer, { homeDir, cwd }) : defaultDir;
    } else {
      workspaceDir = defaultDir;
    }
  } catch (error) {
    err(`  [fail] Local whiteboards folder: ${error?.message ?? "invalid path"}`);
    return { ok: false, notes };
  }

  try {
    let dirStat = null;
    try {
      dirStat = await stat(workspaceDir);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (dirStat && !dirStat.isDirectory()) {
      err(`  [fail] Local whiteboards folder (${workspaceDir}): path exists and is not a folder.`);
      return { ok: false, notes };
    }
    if (!dirStat) {
      await mkdir(workspaceDir, { recursive: true });
    }
  } catch (error) {
    err(`  [fail] Local whiteboards folder (${workspaceDir}): ${error?.message ?? "could not create folder"}`);
    return { ok: false, notes };
  }

  const installed = await isLocalServerInstalled({ homeDir, config: existingStandaloneConfig });
  const needsInstall =
    !installed ||
    existingStandaloneConfig?.packageSha256 !== status.packageSha256 ||
    existingStandaloneConfig?.nativeDepsOk === false;

  let serverDir = existingStandaloneConfig?.serverDir ?? defaultServerDir;
  let packageVersion = existingStandaloneConfig?.packageVersion ?? status.packageVersion;
  let packageSha256 = existingStandaloneConfig?.packageSha256 ?? status.packageSha256;
  let nativeDepsOk = existingStandaloneConfig?.nativeDepsOk ?? true;

  if (needsInstall) {
    out("");
    out(`Downloading Unpaged local whiteboards helper (v${status.packageVersion})...`);
    try {
      const installResult = await installLocalServerImpl({
        homeDir,
        expectedSha256: status.packageSha256,
        expectedVersion: status.packageVersion,
        serverOrigin: status.serverOrigin,
        fetchImpl,
        now,
        allowLoopback,
        installDepsImpl: installLocalDepsImpl,
        env,
        platform,
      });
      serverDir = installResult.serverDir;
      packageVersion = installResult.packageVersion;
      packageSha256 = installResult.packageSha256;
      nativeDepsOk = installResult.nativeDepsOk;
      if (!installResult.nativeDepsOk) {
        notes.push(
          `Local whiteboards work, but picture rendering libraries could not be installed (${installResult.nativeDepsError}). Run "npx unpaged-cli update" later to retry.`,
        );
      }
    } catch (error) {
      err(`  [fail] Local whiteboards helper: ${error?.message ?? "install failed"}`);
      return { ok: false, notes };
    }
  }

  const passOutcome = await ensureLocalPassFresh({
    homeDir,
    serverOrigin: status.serverOrigin,
    fetchImpl,
    now,
    allowLoopback,
    force: true,
  });
  if (passOutcome.status !== "ok") {
    err(`  [fail] Local whiteboards pass: could not obtain offline pass (${passOutcome.reason ?? passOutcome.status})`);
    return { ok: false, notes };
  }

  const preferStandalone = Boolean(options.localDir && desktopApp) || keepExplicitStandalone;
  await writeLocalConfig(
    {
      mode: LOCAL_MODE_STANDALONE,
      workspaceDir,
      serverDir,
      packageVersion,
      packageSha256,
      serverOrigin: status.serverOrigin,
      nativeDepsOk,
      ...(preferStandalone ? { preferStandalone: true } : {}),
      updatedAt: new Date(now()).toISOString(),
    },
    { homeDir, allowLoopback },
  );

  out(`  [ok] Local whiteboards ready in ${formatDisplayPath(workspaceDir, homeDir)}`);
  if (!existingStandaloneConfig || existingStandaloneConfig.workspaceDir !== workspaceDir) {
    out("  Open them in Unpaged anytime from Local files -> Open file.");
  }
  return { ok: true, notes };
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
