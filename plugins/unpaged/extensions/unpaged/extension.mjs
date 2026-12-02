// GitHub Copilot session extension for the Unpaged plugin.
// Stdout belongs to the Copilot JSON-RPC channel — never write to stdout here.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as copilotSdk from "@github/copilot-sdk/extension";
import { buildCliSpawnPlan } from "../../monitors/auto-architecture-worker.mjs";
import { pollInbox } from "../../monitors/poll.mjs";
import { createPrStatusTracker } from "../../monitors/pr-status.mjs";
import {
  checkForPluginUpdate,
  clearPluginUpdateCache,
  readCachedPluginUpdate,
} from "../../monitors/update-check.mjs";
import { createCopilotStore } from "./store.mjs";
import { createUnpagedCopilotController } from "./copilot-core.mjs";
import { createCopilotPanelServer } from "./panel-server.mjs";

const PANEL_CANVAS_ID = "unpaged";
const PANEL_INSTANCE_ID = "unpaged-panel";
const PLUGIN_UPDATE_TIMEOUT_MS = 120 * 1000;
const PLUGIN_UPDATE_MAX_BUFFER = 4 * 1024 * 1024;

const planApprovedContextPath = fileURLToPath(new URL("../../hooks/plan-approved-context.json", import.meta.url));
const pluginManifestPath = fileURLToPath(new URL("../../.claude-plugin/plugin.json", import.meta.url));
const plansScriptPath = fileURLToPath(new URL("../../monitors/plans.mjs", import.meta.url));

async function loadPluginVersion() {
  try {
    const parsed = JSON.parse(await readFile(pluginManifestPath, "utf8"));
    return typeof parsed?.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

async function loadPlanApprovedContext() {
  try {
    const parsed = JSON.parse(await readFile(planApprovedContextPath, "utf8"));
    return typeof parsed?.hookSpecificOutput?.additionalContext === "string"
      ? parsed.hookSpecificOutput.additionalContext
      : "";
  } catch {
    return "";
  }
}

function resolveCopilotCliCandidate({ env = process.env, homeDir = homedir(), platform = process.platform } = {}) {
  if (platform !== "win32") {
    const pathDirs = String(env?.PATH || "").split(":").filter(Boolean);
    const inPath = pathDirs.some((dir) => existsSync(join(dir, "copilot")));
    if (!inPath) {
      const found = [
        "/opt/homebrew/bin/copilot",
        "/usr/local/bin/copilot",
        join(homeDir, ".local", "bin", "copilot"),
      ].find((candidate) => existsSync(candidate));
      if (found) return found;
    }
  }
  return "copilot";
}

function execCopilotCliStep(candidate, args, { env = process.env, platform = process.platform } = {}) {
  return new Promise((resolvePromise) => {
    const plan = buildCliSpawnPlan(candidate, args, {
      cwd: tmpdir(),
      env,
      platform,
    });
    if (plan.notFound) {
      resolvePromise({
        ok: false,
        notFound: true,
        error: 'Copilot CLI not found on PATH. Run "/plugin update unpaged@unpaged" in Copilot chat.',
      });
      return;
    }
    execFile(
      plan.command,
      plan.args,
      {
        cwd: plan.options.cwd,
        encoding: "utf8",
        env: plan.options.env,
        timeout: PLUGIN_UPDATE_TIMEOUT_MS,
        maxBuffer: PLUGIN_UPDATE_MAX_BUFFER,
        windowsHide: true,
        ...(plan.options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (error, stdout, stderr) => {
        try {
          plan.cleanup?.();
        } catch {
          // Best-effort cleanup.
        }
        if (error) {
          if (error.code === "ENOENT") {
            resolvePromise({
              ok: false,
              notFound: true,
              error: 'Copilot CLI not found on PATH. Run "/plugin update unpaged@unpaged" in Copilot chat.',
            });
            return;
          }
          const combined = `${stderr || ""}\n${stdout || ""}\n${error.message || ""}`.trim();
          const firstLine = combined.split(/\r?\n/).find((line) => line.trim()) || "Plugin update failed.";
          resolvePromise({ ok: false, error: firstLine.slice(0, 240) });
          return;
        }
        resolvePromise({ ok: true });
      }
    );
  });
}

async function runCopilotPluginUpdate({ env = process.env, homeDir = homedir(), platform = process.platform } = {}) {
  const candidate = resolveCopilotCliCandidate({ env, homeDir, platform });
  const steps = [
    {
      args: ["plugin", "marketplace", "update", "unpaged"],
      fallbackArgs: ["plugin", "marketplace", "add", "unpaged/plugins"],
    },
    {
      args: ["plugin", "update", "unpaged@unpaged"],
      fallbackArgs: ["plugin", "install", "unpaged@unpaged"],
    },
  ];
  for (const step of steps) {
    let res = await execCopilotCliStep(candidate, step.args, { env, platform });
    if (!res.ok && !res.notFound && step.fallbackArgs) {
      res = await execCopilotCliStep(candidate, step.fallbackArgs, { env, platform });
    }
    if (!res.ok) return res;
  }
  return { ok: true };
}

let session = null;
let canvasRegistered = false;

const pluginVersion = await loadPluginVersion();
const prTracker = createPrStatusTracker();

const controller = createUnpagedCopilotController({
  executeTool: async (name, args) => {
    if (!session) throw new Error("session_not_ready");
    return session.rpc.tools.execute({ name, arguments: args });
  },
  listTools: async () => {
    if (!session) return null;
    let response = await session.rpc.tools.getCurrentMetadata();
    if (!response?.tools?.some((t) => t?.mcpServerName)) {
      await session.rpc.tools.initializeAndValidate({}).catch(() => {});
      response = await session.rpc.tools.getCurrentMetadata();
    }
    return response?.tools ?? null;
  },
  log: async (message, options) => {
    if (!session) return;
    await session.log(message, options);
  },
  sendPrompt: async (prompt) => {
    if (!session) throw new Error("session_not_ready");
    await session.send({ prompt });
  },
  getCwd: async () => process.cwd(),
  store: createCopilotStore(),
  poll: (config, settings) => pollInbox(config, settings),
  planApprovedContext: await loadPlanApprovedContext(),
  plansScriptPath,
  prTracker,
  pluginVersion,
  checkUpdate: pluginVersion
    ? () => checkForPluginUpdate({ pluginKey: "unpaged", currentVersion: pluginVersion })
    : null,
  readCachedUpdate: pluginVersion
    ? ({ currentVersion }) => readCachedPluginUpdate({ pluginKey: "unpaged", currentVersion })
    : null,
  clearUpdateCache: (latestVersion) =>
    clearPluginUpdateCache("unpaged", { latestVersion }),
  runPluginUpdate: () => runCopilotPluginUpdate(),
  openPanel: async () => {
    if (!canvasRegistered || !session?.rpc?.canvas?.open) {
      return false;
    }
    await session.rpc.canvas.open({
      canvasId: PANEL_CANVAS_ID,
      instanceId: PANEL_INSTANCE_ID,
    });
    return true;
  },
});

const panelServer = createCopilotPanelServer({ controller });

function cleanup() {
  controller.shutdown();
  prTracker.close();
  void panelServer.close().catch(() => {});
}

const hooks = {
  ...controller.hooks,
  onSessionEnd: async (input) => {
    await controller.hooks.onSessionEnd?.(input);
    cleanup();
  },
};

const baseJoinConfig = {
  tools: controller.tools,
  commands: controller.commands,
  hooks,
};

if (typeof copilotSdk.createCanvas === "function") {
  const unpagedCanvas = copilotSdk.createCanvas({
    id: PANEL_CANVAS_ID,
    displayName: "Unpaged",
    description:
      "Unpaged side panel showing the current branch's visual plan and pull requests, active @agent comment listeners with stop buttons, and repository architecture status with compare and update buttons.",
    actions: [
      {
        name: "get_status",
        description:
          "Return the current Unpaged visual plan, active canvas listeners, and architecture status for this session.",
        handler: async () => controller.getPanelSnapshot(),
      },
    ],
    open: async (ctx) => {
      if (ctx?.host?.capabilities?.canvases === false) {
        throw typeof copilotSdk.CanvasError === "function"
          ? new copilotSdk.CanvasError(
              "canvas_unsupported",
              "The Unpaged side panel requires the GitHub Copilot desktop app."
            )
          : new Error("The Unpaged side panel requires the GitHub Copilot desktop app.");
      }
      if (ctx?.session?.workingDirectory) {
        controller.setWorkingDirectory(ctx.session.workingDirectory);
      }
      const started = await panelServer.ensureStarted();
      controller.setPanelOpen(true, ctx?.instanceId || PANEL_INSTANCE_ID);
      return {
        url: started.url,
        title: "Unpaged",
        status: controller.getPanelShortStatus(),
      };
    },
    onClose: async (ctx) => {
      controller.setPanelOpen(false, ctx?.instanceId || PANEL_INSTANCE_ID);
    },
  });

  try {
    session = await copilotSdk.joinSession({
      ...baseJoinConfig,
      canvases: [unpagedCanvas],
    });
    canvasRegistered = true;
  } catch {
    session = await copilotSdk.joinSession(baseJoinConfig);
    canvasRegistered = false;
  }
} else {
  session = await copilotSdk.joinSession(baseJoinConfig);
}

if (typeof session?.on === "function") {
  session.on("session.idle", () => {
    controller.onSessionIdle();
  });
}

process.once("SIGTERM", cleanup);
process.once("SIGINT", cleanup);
