// HTTP server for the unified Unpaged auxiliary side-pane panel.
// Binds strictly to 127.0.0.1, requires X-Sidecar-Token (or ?token=) on all
// POST requests (fails closed when no token is configured), serves panel assets
// plus Antigravity's /preload.js bridge, implements /_sidecar/* via execFile
// (never shell: true), delegates architecture status/runs to monitors/architecture.mjs,
// reads persistent visual-plan state from monitors/plan-state.mjs, and hosts
// continuous receive-only @agent canvas polling via monitors/panel-listener.mjs.
// Holds zero Unpaged OAuth tokens.

import { execFile } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  RUN_ACTIONS,
  RUN_IDLE_SETTLE_MS,
  RUN_START_GRACE_MS,
  validConversationId,
} from "../../monitors/architecture-core.mjs";
import {
  canonicalPath,
  clearRunState,
  findRepositoryRoot,
  readRepositoryStatus,
  recordRunStart,
  runKeyForCanvas,
  runKeyForRepo,
} from "../../monitors/architecture.mjs";
import { PERIODIC_CHECK_MS } from "../../monitors/auto-architecture-core.mjs";
import {
  hardenWindowsCurrentDirectoryLookup,
  isPartialSparseClone,
  resolveWindowsExecutable,
  withSafeWindowsSpawnEnv,
} from "../../monitors/auto-architecture-git.mjs";

hardenWindowsCurrentDirectoryLookup();
import {
  setAutoUpdatePreference,
  updateSharedState,
} from "../../monitors/auto-architecture-store.mjs";
import {
  readRepoPointer,
  runAutoArchitectureSync,
} from "../../monitors/auto-architecture-sync.mjs";
import { createLiveCanvasFetcher } from "../../monitors/auto-architecture-mcp.mjs";
import {
  buildCliSpawnPlan,
  createTwoStageWorker,
} from "../../monitors/auto-architecture-worker.mjs";
import { isDocumentId } from "../../monitors/listen-core.mjs";
import {
  createPanelListenerManager,
  listenRevokePrompt,
  removeSidecarRuntime,
  writeSidecarRuntime,
} from "../../monitors/panel-listener.mjs";
import {
  isConversationId,
  planActionPrompt,
} from "../../monitors/plan-state-core.mjs";
import {
  readRepoPlanStatus,
  resolveGitRepoContext,
  resolvePendingPrCaptures,
} from "../../monitors/plan-state.mjs";
import { mergePullRequests } from "../../monitors/pr-status-core.mjs";
import { createPrStatusTracker } from "../../monitors/pr-status.mjs";
import {
  checkForPluginUpdate,
  clearPluginUpdateCache,
  isNewerVersion,
  readCachedPluginUpdate,
} from "../../monitors/update-check.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIND_HOST = "127.0.0.1";
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const AGENTAPI_TIMEOUT_MS = 15 * 1000;
const AGENTAPI_MAX_BUFFER = 4 * 1024 * 1024;
const PLUGIN_UPDATE_TIMEOUT_MS = 120 * 1000;
const UPDATE_RETRY_BACKOFF_MS = 5 * 60 * 1000;
const SAFE_ID_SHAPE = /^[A-Za-z0-9_.:-]{1,128}$/;

export const ANTIGRAVITY_PLUGIN_INSTALL_URL =
  "https://github.com/unpaged/plugins/tree/main/plugins/unpaged-antigravity";

function loadInstalledPluginVersion() {
  try {
    const manifestPath = join(__dirname, "..", "..", "plugin.json");
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    return typeof parsed?.version === "string" ? parsed.version : "0.13.1";
  } catch {
    return "0.13.1";
  }
}

export function buildPluginUpdateSpawnPlan({
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
  isFileFn,
} = {}) {
  let agyCandidate = "agy";
  if (platform !== "win32") {
    const pathDirs = String(env?.PATH || "").split(":").filter(Boolean);
    const inPath = pathDirs.some((dir) => existsSync(join(dir, "agy")));
    if (!inPath) {
      const found = [join(homeDir, ".local", "bin", "agy"), "/usr/local/bin/agy"].find((candidate) =>
        existsSync(candidate)
      );
      if (found) agyCandidate = found;
    }
  }
  return buildCliSpawnPlan(
    agyCandidate,
    ["plugin", "install", ANTIGRAVITY_PLUGIN_INSTALL_URL],
    {
      cwd: tmpdir(),
      env,
      platform,
      ...(typeof isFileFn === "function" ? { isFileFn } : {}),
    }
  );
}

export function defaultRunPluginUpdate({ env = process.env, homeDir = homedir(), platform = process.platform } = {}) {
  return new Promise((resolvePromise) => {
    const plan = buildPluginUpdateSpawnPlan({ env, homeDir, platform });
    if (plan.notFound) {
      resolvePromise({ ok: false, error: "Antigravity CLI (agy) not found on PATH." });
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
        maxBuffer: AGENTAPI_MAX_BUFFER,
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

const FALLBACK_PRELOAD_JS = `// Fallback preload stub outside Antigravity
(function() {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token');
  const conversationId = params.get('conversationId') || '';
  function secureFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set('Content-Type', 'application/json');
    if (token) headers.set('X-Sidecar-Token', token);
    return fetch(url, { ...options, headers });
  }
  window.sidecar = {
    conversationId,
    fetch: secureFetch,
    getWorkspaceUris: async () => [],
    onWorkspaceChange: () => () => {},
    agent: {
      sendMessage: async () => ({ error: 'Antigravity host bridge unavailable' }),
      startConversation: async () => ({ error: 'Antigravity host bridge unavailable' }),
      getConversationMetadata: async () => ({})
    },
    ui: { toggleAuxPane() {}, toggleConversation() {}, addArtifactComment() {} },
    auth: { requestCredentialRefresh() {} }
  };
})();
`;

export function loadPreloadScript({ appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR, homeDir = homedir() } = {}) {
  const candidates = [];
  if (typeof appDataDir === "string" && appDataDir.trim()) {
    candidates.push(join(appDataDir.trim(), "lib", "node_modules", "sidecar_sdk", "preload.js"));
  }
  candidates.push(join(homeDir, ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "preload.js"));
  for (const path of candidates) {
    try {
      if (existsSync(path)) {
        const text = readFileSync(path, "utf8");
        if (text) return text;
      }
    } catch {
      // Try next location.
    }
  }
  return FALLBACK_PRELOAD_JS;
}

function defaultExecAgentApi(args, { projectId } = {}) {
  return new Promise((resolvePromise) => {
    const env = withSafeWindowsSpawnEnv(process.env);
    if (typeof projectId === "string" && projectId.trim()) {
      env.ANTIGRAVITY_PROJECT_ID = projectId.trim();
    }
    const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
    const rawFile = exe || "agentapi";
    const resolved = resolveWindowsExecutable(rawFile, env);
    if (process.platform === "win32" && !resolved.found && resolved.isBareName) {
      resolvePromise({ error: `spawn ${rawFile} ENOENT` });
      return;
    }
    const isDirectAgentApi = !exe || basename(exe).toLowerCase().startsWith("agentapi");
    const execArgs = isDirectAgentApi ? args : ["agentapi", ...args];

    execFile(
      resolved.file,
      execArgs,
      { cwd: tmpdir(), encoding: "utf8", env, timeout: AGENTAPI_TIMEOUT_MS, maxBuffer: AGENTAPI_MAX_BUFFER, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          resolvePromise({
            error: error.message,
            code: typeof error.code === "string" || typeof error.code === "number" ? error.code : undefined,
            stderr: stderr ? String(stderr) : undefined,
          });
          return;
        }
        const trimmed = stdout ? String(stdout).trim() : "";
        if (!trimmed) {
          resolvePromise({ success: true });
          return;
        }
        try {
          resolvePromise(JSON.parse(trimmed));
        } catch {
          resolvePromise({ success: true, raw: trimmed });
        }
      }
    );
  });
}

function sanitizeArgTitle(title) {
  if (typeof title !== "string") return "";
  const clean = title.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim().slice(0, 120).trim();
  return !clean || clean.startsWith("-") ? "" : clean;
}

export function createDefaultAgentApi(execFn = defaultExecAgentApi) {
  return {
    async sendMessage(conversationId, message, { title, projectId } = {}) {
      if (!SAFE_ID_SHAPE.test(String(conversationId || ""))) {
        return { error: "invalid conversationId" };
      }
      if (typeof message !== "string" || !message.trim()) {
        return { error: "message must be a non-empty string" };
      }
      const args = ["send-message"];
      const cleanTitle = sanitizeArgTitle(title);
      if (cleanTitle) {
        args.push("--title", cleanTitle);
      }
      args.push(conversationId, message);
      return execFn(args, { projectId });
    },
    async startConversation(message, { model = "flash", title, projectId } = {}) {
      if (typeof message !== "string" || !message.trim()) {
        return { error: "message must be a non-empty string" };
      }
      const cleanModel = typeof model === "string" && SAFE_ID_SHAPE.test(model) ? model : "flash";
      const args = ["new-conversation", "--model", cleanModel];
      const cleanTitle = sanitizeArgTitle(title);
      if (cleanTitle) {
        args.push("--title", cleanTitle);
      }
      args.push("--", message);
      return execFn(args, { projectId });
    },
    async getConversationMetadata(conversationId) {
      if (!SAFE_ID_SHAPE.test(String(conversationId || ""))) {
        return { error: "invalid conversationId" };
      }
      return execFn(["get-conversation-metadata", conversationId]);
    },
  };
}

export function parseFileWorkspaceUris(workspaceUris) {
  if (!Array.isArray(workspaceUris)) return [];
  const paths = [];
  for (const raw of workspaceUris) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("file://")) {
      try {
        paths.push(fileURLToPath(trimmed));
      } catch {
        // Ignore malformed file URIs.
      }
    }
  }
  return paths;
}

async function resolveWorkspaceRepoRoots(workspaceUris) {
  const folderPaths = parseFileWorkspaceUris(workspaceUris);
  const seen = new Set();
  const roots = [];
  for (const folderPath of folderPaths) {
    const repoRoot = await findRepositoryRoot(folderPath);
    if (repoRoot && !seen.has(repoRoot)) {
      seen.add(repoRoot);
      roots.push(repoRoot);
    }
  }
  return roots;
}

function sendJson(res, status, payload, { closeAfter = false, req = null } = {}) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (closeAfter) {
    headers.Connection = "close";
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload), () => {
    if (closeAfter && req && !req.destroyed) {
      req.destroy();
    }
  });
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolvePromise, rejectPromise) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        const err = new Error("Payload Too Large");
        err.status = 413;
        rejectPromise(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const err = new Error("JSON object body required");
          err.status = 400;
          rejectPromise(err);
          return;
        }
        resolvePromise(parsed);
      } catch {
        const err = new Error("Invalid JSON");
        err.status = 400;
        rejectPromise(err);
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });
  });
}

export function injectHtmlTokenParams(html, tokenParam, conversationId = "") {
  if (typeof html !== "string" || !tokenParam) return html;
  const cleanConv =
    typeof conversationId === "string" && SAFE_ID_SHAPE.test(conversationId.trim())
      ? conversationId.trim()
      : "";
  const query = `token=${encodeURIComponent(tokenParam)}${
    cleanConv ? `&conversationId=${encodeURIComponent(cleanConv)}` : ""
  }`;
  return html.replace(/\b(href|src)=(["'])(\/[^"'\s>]*)\2/g, (full, attr, quote, path) => {
    if (path.startsWith("//")) return full;
    const [beforeHash, ...hashParts] = path.split("#");
    const hash = hashParts.length > 0 ? `#${hashParts.join("#")}` : "";
    const sep = beforeHash.includes("?") ? "&" : "?";
    return `${attr}=${quote}${beforeHash}${sep}${query}${hash}${quote}`;
  });
}

function applyCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Sidecar-Token");
}

function normalizeLsAddress(lsAddress) {
  const raw = String(lsAddress || "").trim();
  if (!raw) return "";
  return /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, "") : `http://${raw.replace(/\/+$/, "")}`;
}

export function createConversationLivenessChecker({
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || "",
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || "",
  fetchFn = fetch,
  now = () => Date.now(),
  cacheMs = 4000,
  timeoutMs = 8000,
} = {}) {
  const baseUrl = normalizeLsAddress(lsAddress);
  const cleanCsrf = typeof csrfToken === "string" ? csrfToken.trim() : "";
  if (!baseUrl || !cleanCsrf || typeof fetchFn !== "function") {
    return null;
  }

  const cache = new Map();
  const inflight = new Map();

  async function callConversationMethod(method, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(`${baseUrl}/product.v1.ConversationService/${method}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": cleanCsrf,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        const errorCode =
          errBody && typeof errBody === "object" && typeof errBody.code === "string"
            ? errBody.code.trim().toLowerCase()
            : "";
        return { ok: false, status: res.status, errorCode, data: null };
      }
      const data = await res.json().catch(() => null);
      return { ok: true, status: res.status, errorCode: "", data };
    } catch {
      return { ok: false, status: 0, errorCode: "", data: null };
    } finally {
      clearTimeout(timer);
    }
  }

  function setCache(key, value) {
    if (cache.size > 64) cache.clear();
    cache.set(key, { value, at: now() });
    return value;
  }

  async function probe(runRecord, convId, cacheKey) {
    const nowMs = now();
    const got = await callConversationMethod("GetConversation", { conversationId: convId });
    if (got.status === 404 && got.errorCode === "not_found") {
      return setCache(cacheKey, "ended");
    }
    if (!got.ok || !got.data || typeof got.data !== "object") {
      return null;
    }

    const conv = got.data.conversation || got.data;
    const runState = conv?.state?.runState || "";
    if (runState === "RUN_STATE_RUNNING" || runState === "RUN_STATE_CANCELLING") {
      return setCache(cacheKey, "running");
    }
    if (runState !== "RUN_STATE_IDLE") {
      return null;
    }

    const startedMs = Date.parse(runRecord?.startedAt || "");
    if (Number.isFinite(startedMs) && nowMs - startedMs < RUN_START_GRACE_MS) {
      return setCache(cacheKey, "running");
    }

    const parentUpdateMs = Date.parse(conv?.state?.updateTime || "");
    if (Number.isFinite(parentUpdateMs) && nowMs - parentUpdateMs < RUN_IDLE_SETTLE_MS) {
      return setCache(cacheKey, "running");
    }

    const listed = await callConversationMethod("ListConversations", {
      parentConversationId: convId,
      pageSize: 50,
    });
    if (!listed.ok || !listed.data || typeof listed.data !== "object") {
      return null;
    }
    const children = Array.isArray(listed.data.conversations) ? listed.data.conversations : [];
    for (const child of children) {
      const childState = child?.state?.runState || "";
      if (childState === "RUN_STATE_RUNNING" || childState === "RUN_STATE_CANCELLING") {
        return setCache(cacheKey, "running");
      }
    }

    const settleNowMs = now();
    let latestUpdateMs = Date.parse(conv?.state?.updateTime || "");
    for (const child of children) {
      const childUpdateMs = Date.parse(child?.state?.updateTime || "");
      if (Number.isFinite(childUpdateMs) && (!Number.isFinite(latestUpdateMs) || childUpdateMs > latestUpdateMs)) {
        latestUpdateMs = childUpdateMs;
      }
    }
    if (Number.isFinite(latestUpdateMs) && settleNowMs - latestUpdateMs < RUN_IDLE_SETTLE_MS) {
      return setCache(cacheKey, "running");
    }
    return setCache(cacheKey, "ended");
  }

  return function checkRunLiveness(runRecord) {
    const convId = validConversationId(runRecord?.conversationId);
    if (!convId) return Promise.resolve(null);
    const cacheKey = `${convId}:${runRecord?.startedAt || ""}`;
    const cached = cache.get(cacheKey);
    const nowMs = now();
    if (cached && nowMs - cached.at < cacheMs) {
      return Promise.resolve(cached.value);
    }
    const existing = inflight.get(cacheKey);
    if (existing) return existing;
    const p = probe(runRecord, convId, cacheKey);
    const cleanup = () => {
      if (inflight.get(cacheKey) === p) {
        inflight.delete(cacheKey);
      }
    };
    p.then(cleanup, cleanup);
    inflight.set(cacheKey, p);
    return p;
  };
}

export function createArchitectureSidecarServer({
  port = 0,
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || "",
  preloadJs = loadPreloadScript(),
  agentApi = createDefaultAgentApi(),
  homeDir = homedir(),
  now = () => Date.now(),
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  assetDir = __dirname,
  enableScheduler = true,
  schedulerIntervalMs = PERIODIC_CHECK_MS,
  triggerAutoSync = null,
  checkRunLiveness = undefined,
  panelListeners = null,
  enableListenerWatcher = true,
  listenerWatchIntervalMs = 1000,
  writeRuntimeFile = true,
  listenerOptions = {},
  pluginVersion = loadInstalledPluginVersion(),
  enableUpdateCheck = true,
  checkPluginUpdateFn = null,
  runPluginUpdateFn = defaultRunPluginUpdate,
  prStatusTracker = null,
  enablePrStatus = true,
  execGhFn = null,
} = {}) {
  const panelHtml = readFileSync(join(assetDir, "panel.html"), "utf8");
  const panelCss = readFileSync(join(assetDir, "panel.css"), "utf8");
  const panelJs = readFileSync(join(assetDir, "panel.js"), "utf8");

  const resolvedLivenessChecker =
    checkRunLiveness !== undefined ? checkRunLiveness : createConversationLivenessChecker({ now });

  const prTracker =
    prStatusTracker ||
    createPrStatusTracker({
      ...(typeof execGhFn === "function" ? { execGh: execGhFn } : {}),
      now,
      enabled: enablePrStatus,
    });

  const activeBackgroundRuns = new Set();
  const knownWorkspaceRoots = new Set();
  const startRunQueues = new Map();

  const pluginUpdateState = {
    currentVersion: pluginVersion,
    latestVersion: null,
    updating: false,
    updatedToVersion: null,
    needsRestart: false,
    error: null,
  };
  let updateCheckInFlight = false;
  let updateCheckPromise = null;
  let updateCheckController = null;
  let serverClosed = false;
  let lastUpdateAttemptMs = -Infinity;

  function buildPluginUpdateSnapshot() {
    const effectiveCurrent = pluginUpdateState.updatedToVersion || pluginUpdateState.currentVersion;
    const updateAvailable = Boolean(
      pluginUpdateState.latestVersion &&
        !pluginUpdateState.needsRestart &&
        isNewerVersion(pluginUpdateState.latestVersion, effectiveCurrent)
    );
    return {
      currentVersion: pluginUpdateState.currentVersion,
      latestVersion: pluginUpdateState.latestVersion,
      updateAvailable,
      updating: pluginUpdateState.updating,
      updatedToVersion: pluginUpdateState.updatedToVersion,
      needsRestart: pluginUpdateState.needsRestart,
      error: pluginUpdateState.error,
    };
  }

  async function refreshPluginUpdateStatus() {
    const cached = await readCachedPluginUpdate({
      pluginKey: "unpaged-antigravity",
      currentVersion: pluginUpdateState.currentVersion,
      homeDir,
      now,
    }).catch(() => null);
    if (cached?.latestVersion) {
      pluginUpdateState.latestVersion = cached.latestVersion;
    }
    if (
      serverClosed ||
      !enableUpdateCheck ||
      cached?.fresh ||
      updateCheckInFlight ||
      now() - lastUpdateAttemptMs < UPDATE_RETRY_BACKOFF_MS
    ) {
      return buildPluginUpdateSnapshot();
    }
    updateCheckInFlight = true;
    lastUpdateAttemptMs = now();
    const controller = new AbortController();
    updateCheckController = controller;
    const runCheck =
      typeof checkPluginUpdateFn === "function"
        ? () =>
            checkPluginUpdateFn({
              pluginKey: "unpaged-antigravity",
              currentVersion: pluginUpdateState.currentVersion,
              homeDir,
              now,
              signal: controller.signal,
            })
        : () =>
            checkForPluginUpdate({
              pluginKey: "unpaged-antigravity",
              currentVersion: pluginUpdateState.currentVersion,
              homeDir,
              now,
              signal: controller.signal,
            });
    updateCheckPromise = Promise.resolve()
      .then(runCheck)
      .then((res) => {
        if (!serverClosed && res?.latestVersion) {
          pluginUpdateState.latestVersion = res.latestVersion;
        }
      })
      .catch(() => {})
      .finally(() => {
        updateCheckInFlight = false;
        if (updateCheckController === controller) {
          updateCheckController = null;
        }
      });
    return buildPluginUpdateSnapshot();
  }

  function runSerializedStart(lockKey, task) {
    const prev = startRunQueues.get(lockKey) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    startRunQueues.set(lockKey, next);
    const cleanup = () => {
      if (startRunQueues.get(lockKey) === next) {
        startRunQueues.delete(lockKey);
      }
    };
    next.then(cleanup, cleanup);
    return next;
  }

  const listeners =
    panelListeners ||
    createPanelListenerManager({
      homeDir,
      agentApi,
      now,
      ...listenerOptions,
    });
  let listenerWatchTimer = null;

  function launchBackgroundSync(repoRoot, { immediate = false, retryActionable = false } = {}) {
    const key = canonicalPath(repoRoot);
    if (activeBackgroundRuns.has(key)) return;
    activeBackgroundRuns.add(key);
    const runner =
      typeof triggerAutoSync === "function"
        ? () => triggerAutoSync(repoRoot, { immediate, retryActionable, homeDir })
        : () =>
            runAutoArchitectureSync(repoRoot, {
              homeDir,
              owner: "antigravity",
              immediate,
              retryActionable,
              now,
              fetchLiveCanvas: createLiveCanvasFetcher({ homeDir }),
              runWorker: createTwoStageWorker({ runtime: "antigravity-desktop", homeDir }),
            });
    Promise.resolve()
      .then(runner)
      .catch(() => {})
      .finally(() => {
        activeBackgroundRuns.delete(key);
      });
  }

  let schedulerTimer = null;
  if (enableScheduler && schedulerIntervalMs > 0) {
    schedulerTimer = setInterval(() => {
      for (const root of [...knownWorkspaceRoots]) {
        launchBackgroundSync(root, { immediate: false });
      }
    }, schedulerIntervalMs);
    if (typeof schedulerTimer.unref === "function") {
      schedulerTimer.unref();
    }
  }

  const staticPages = new Map([
    ["/", { body: panelHtml, contentType: "text/html; charset=utf-8" }],
    ["/index.html", { body: panelHtml, contentType: "text/html; charset=utf-8" }],
    ["/panel.css", { body: panelCss, contentType: "text/css; charset=utf-8" }],
    ["/panel.js", { body: panelJs, contentType: "application/javascript; charset=utf-8" }],
    ["/preload.js", { body: preloadJs, contentType: "application/javascript; charset=utf-8" }],
  ]);

  const cleanToken = typeof token === "string" ? token.trim() : "";
  const expectedTokenBuf = cleanToken ? Buffer.from(cleanToken, "utf8") : null;

  function extractProvidedToken(req, url) {
    const header = req.headers["x-sidecar-token"];
    const headerToken = typeof header === "string" ? header.trim() : "";
    const queryToken = url.searchParams.get("token")?.trim() || "";
    return queryToken || headerToken;
  }

  function validateToken(req, url) {
    // Fail closed: without Antigravity's token, every POST route (new-conversation included) is open to any web page.
    if (!expectedTokenBuf) return false;
    const provided = extractProvidedToken(req, url);
    if (!provided) return false;
    const providedBuf = Buffer.from(provided, "utf8");
    if (providedBuf.length !== expectedTokenBuf.length) return false;
    return timingSafeEqual(providedBuf, expectedTokenBuf);
  }

  function findAuthorizedRepoRoot(rawRepoRoot, workspaceRoots) {
    if (typeof rawRepoRoot !== "string" || !rawRepoRoot.trim()) return null;
    const targetCanonical = canonicalPath(rawRepoRoot);
    return workspaceRoots.find((root) => canonicalPath(root) === targetCanonical) ?? null;
  }

  const server = createServer(async (req, res) => {
    applyCorsHeaders(res);
    const url = new URL(req.url || "/", `http://${BIND_HOST}:${port || 80}`);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      const asset = staticPages.get(url.pathname);
      if (!asset) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(req.method === "HEAD" ? undefined : "Not found");
        return;
      }
      let body = asset.body;
      if (
        req.method === "GET" &&
        asset.contentType.startsWith("text/html") &&
        expectedTokenBuf &&
        validateToken(req, url)
      ) {
        const verifiedToken = extractProvidedToken(req, url);
        const convId = url.searchParams.get("conversationId") || "";
        body = injectHtmlTokenParams(body, verifiedToken, convId);
      }
      res.writeHead(200, {
        "Content-Type": asset.contentType,
        "Cache-Control": "no-store",
      });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method Not Allowed" });
      return;
    }

    if (!validateToken(req, url)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req, maxBodyBytes);
    } catch (error) {
      const status = error?.status || 400;
      sendJson(res, status, { error: error?.message || "Invalid request" }, { closeAfter: status === 413, req });
      return;
    }

    try {
      switch (url.pathname) {
        case "/_sidecar/send-message": {
          const result = await agentApi.sendMessage(body.conversationId, body.message, {
            title: body.title,
            projectId: body.projectId,
          });
          sendJson(res, 200, result);
          return;
        }
        case "/_sidecar/new-conversation": {
          const result = await agentApi.startConversation(body.message, {
            model: body.model,
            title: body.title,
            projectId: body.projectId,
          });
          sendJson(res, 200, result);
          return;
        }
        case "/_sidecar/get-conversation-metadata": {
          const result = await agentApi.getConversationMetadata(body.conversationId);
          sendJson(res, 200, result);
          return;
        }
        case "/api/status": {
          await listeners.syncRequestedBindings().catch(() => {});
          const conversationId = validConversationId(body.conversationId);
          const currentConversationId = isConversationId(body.conversationId)
            ? body.conversationId.trim()
            : null;
          const roots = await resolveWorkspaceRepoRoots(body.workspaceUris);
          for (const root of roots) knownWorkspaceRoots.add(root);
          const repos = await Promise.all(
            roots.map(async (repoRoot) => {
              await resolvePendingPrCaptures(repoRoot, { homeDir, now }).catch(() => {});
              const [arch, plan] = await Promise.all([
                readRepositoryStatus(repoRoot, {
                  homeDir,
                  now,
                  conversationId,
                  checkRunLiveness: resolvedLivenessChecker,
                }),
                readRepoPlanStatus(repoRoot, { homeDir, now }),
              ]);
              const canonicalRoot = canonicalPath(repoRoot);
              const discoveredPrs = prTracker.getBranchPrs({
                repoRoot: canonicalRoot,
                branch: plan?.branch ?? null,
                isDefaultBranch: Boolean(plan?.isDefaultBranch),
                originSlug: plan?.originSlug ?? null,
                minFreshAt: plan?.prInvalidatedAt ?? null,
              });
              const recordedPrs = Array.isArray(plan?.prs) ? plan.prs : [];
              const statusByUrl = prTracker.getPrSnapshot(
                recordedPrs.map((item) => item.url),
                { minFreshAt: plan?.prInvalidatedAt ?? null }
              );
              const mergedPrs = mergePullRequests({
                recordedPrs,
                discoveredPrs,
                statusByUrl,
                currentRepoSlug: plan?.originSlug ?? null,
                planCreatedAt: plan?.current?.createdAt ?? null,
                nowMs: now(),
              });
              const enrichedPlan = plan
                ? {
                    ...plan,
                    prs: mergedPrs,
                    ...(plan.current ? { current: { ...plan.current, prs: mergedPrs } } : {}),
                  }
                : plan;
              const listening = await listeners.getSnapshot({
                commonRepoId: plan?.commonRepoId ?? null,
                currentConversationId,
              });
              return {
                ...arch,
                repoName: plan?.repoName || arch.repoName,
                plan: enrichedPlan,
                listening,
              };
            })
          );
          const listening =
            repos.length > 0
              ? repos[0].listening
              : await listeners.getSnapshot({ commonRepoId: null, currentConversationId });
          const pluginUpdate = await refreshPluginUpdateStatus();
          sendJson(res, 200, { repos, listening, pluginUpdate, now: now() });
          return;
        }
        case "/api/plugin/update": {
          // Strict fixed-command endpoint: never accept URLs, commands, or CLI args from the request.
          for (const forbidden of ["url", "command", "cmd", "args", "argv", "target", "package"]) {
            if (Object.hasOwn(body, forbidden)) {
              sendJson(res, 400, { error: "Unexpected parameter" });
              return;
            }
          }
          if (pluginUpdateState.updating) {
            sendJson(res, 409, {
              ok: false,
              error: "An Unpaged plugin update is already running.",
              pluginUpdate: buildPluginUpdateSnapshot(),
            });
            return;
          }
          const listeningSnap = await listeners.getSnapshot({ commonRepoId: null, currentConversationId: null });
          const activeListeners = (listeningSnap?.active || []).filter((item) => item.state !== "stopped").length;
          const activeAutoRuns = activeBackgroundRuns.size;
          if ((activeListeners > 0 || activeAutoRuns > 0) && body.force !== true) {
            const warning =
              activeListeners > 0 && activeAutoRuns > 0
                ? "A live canvas listener and a background architecture update are running."
                : activeListeners > 0
                  ? "A live canvas listener is running."
                  : "A background architecture update is running.";
            sendJson(res, 409, {
              ok: false,
              needsConfirm: true,
              warning,
              activeListeners,
              activeAutoRuns,
              pluginUpdate: buildPluginUpdateSnapshot(),
            });
            return;
          }
          pluginUpdateState.updating = true;
          pluginUpdateState.error = null;
          let result;
          try {
            result = await runPluginUpdateFn({ homeDir });
          } catch (error) {
            result = { ok: false, error: error?.message || "Plugin update failed." };
          } finally {
            pluginUpdateState.updating = false;
          }
          if (result?.ok) {
            pluginUpdateState.updatedToVersion =
              pluginUpdateState.latestVersion || pluginUpdateState.currentVersion;
            pluginUpdateState.needsRestart = true;
            pluginUpdateState.error = null;
            await clearPluginUpdateCache("unpaged-antigravity", {
              homeDir,
              latestVersion: pluginUpdateState.updatedToVersion,
              now,
            }).catch(() => {});
            sendJson(res, 200, { ok: true, pluginUpdate: buildPluginUpdateSnapshot() });
            return;
          }
          pluginUpdateState.error = result?.error || "Could not update the Unpaged plugin.";
          sendJson(res, 500, {
            ok: false,
            error: pluginUpdateState.error,
            pluginUpdate: buildPluginUpdateSnapshot(),
          });
          return;
        }
        case "/api/plan/action": {
          const action = typeof body.action === "string" ? body.action.trim() : "";
          if (!["create", "as-built", "sync"].includes(action)) {
            sendJson(res, 400, { error: `Invalid plan action: ${String(body.action || "")}` });
            return;
          }
          const roots = await resolveWorkspaceRepoRoots(body.workspaceUris);
          const authorizedRoot = findAuthorizedRepoRoot(body.repoRoot, roots);
          if (!authorizedRoot) {
            sendJson(res, 403, { error: "repoRoot must match an active workspace repository" });
            return;
          }
          const planStatus = await readRepoPlanStatus(authorizedRoot, { homeDir, now });
          const docId =
            isDocumentId(body.documentId)
              ? body.documentId
              : planStatus?.current?.documentId ?? null;
          if (action === "sync" && !docId) {
            sendJson(res, 400, { error: "No visual plan found to sync." });
            return;
          }
          if (action === "sync") {
            prTracker.invalidateRepo(canonicalPath(authorizedRoot));
          }
          const prompt = planActionPrompt(action, {
            repoName: planStatus?.repoName || basename(authorizedRoot),
            repoRoot: authorizedRoot,
            branch: planStatus?.branch ?? null,
            documentId: docId,
          });
          sendJson(res, 200, { ok: true, prompt });
          return;
        }
        case "/api/listen/start": {
          const documentId = typeof body.documentId === "string" ? body.documentId.trim() : "";
          if (!isDocumentId(documentId)) {
            sendJson(res, 400, { error: "Invalid documentId" });
            return;
          }
          const conversationId = isConversationId(body.conversationId)
            ? body.conversationId.trim()
            : null;
          if (!conversationId) {
            sendJson(res, 400, { error: "Open a chat in Antigravity before starting listening." });
            return;
          }
          const roots = await resolveWorkspaceRepoRoots(body.workspaceUris);
          const authorizedRoot = body.repoRoot
            ? findAuthorizedRepoRoot(body.repoRoot, roots)
            : roots[0] ?? null;
          if (body.repoRoot && !authorizedRoot) {
            sendJson(res, 403, { error: "repoRoot must match an active workspace repository" });
            return;
          }
          const gitCtx = authorizedRoot
            ? await resolveGitRepoContext(authorizedRoot).catch(() => null)
            : null;
          const result = await listeners.start(documentId, {
            conversationId,
            cwd: authorizedRoot,
            commonRepoId: gitCtx?.commonRepoId ?? null,
            title: typeof body.title === "string" ? body.title : "",
          });
          const listening = await listeners.getSnapshot({
            commonRepoId: gitCtx?.commonRepoId ?? null,
            currentConversationId: conversationId,
          });
          sendJson(res, 200, { ...result, listening });
          return;
        }
        case "/api/listen/stop": {
          const conversationId = isConversationId(body.conversationId)
            ? body.conversationId.trim()
            : null;
          const roots = await resolveWorkspaceRepoRoots(body.workspaceUris);
          const authorizedRoot = body.repoRoot
            ? findAuthorizedRepoRoot(body.repoRoot, roots)
            : roots[0] ?? null;
          if (body.repoRoot && !authorizedRoot) {
            sendJson(res, 403, { error: "repoRoot must match an active workspace repository" });
            return;
          }
          const gitCtx = authorizedRoot
            ? await resolveGitRepoContext(authorizedRoot).catch(() => null)
            : null;
          if (body.all === true) {
            await listeners.stopAll({ includeExternal: true });
          } else {
            const documentId = typeof body.documentId === "string" ? body.documentId.trim() : "";
            if (!isDocumentId(documentId)) {
              sendJson(res, 400, { error: "Invalid documentId" });
              return;
            }
            await listeners.stop(documentId, { dismissOnly: body.dismiss === true });
          }
          const listening = await listeners.getSnapshot({
            commonRepoId: gitCtx?.commonRepoId ?? null,
            currentConversationId: conversationId,
          });
          sendJson(res, 200, { ok: true, listening });
          return;
        }
        case "/api/listen/revoke": {
          const documentId = typeof body.documentId === "string" ? body.documentId.trim() : "";
          if (!isDocumentId(documentId)) {
            sendJson(res, 400, { error: "Invalid documentId" });
            return;
          }
          const conversationId = isConversationId(body.conversationId)
            ? body.conversationId.trim()
            : null;
          const roots = await resolveWorkspaceRepoRoots(body.workspaceUris);
          const authorizedRoot = body.repoRoot
            ? findAuthorizedRepoRoot(body.repoRoot, roots)
            : roots[0] ?? null;
          if (body.repoRoot && !authorizedRoot) {
            sendJson(res, 403, { error: "repoRoot must match an active workspace repository" });
            return;
          }
          const gitCtx = authorizedRoot
            ? await resolveGitRepoContext(authorizedRoot).catch(() => null)
            : null;
          await listeners.stop(documentId, { includeExternal: true });
          const prompt = listenRevokePrompt(documentId);
          const listening = await listeners.getSnapshot({
            commonRepoId: gitCtx?.commonRepoId ?? null,
            currentConversationId: conversationId,
          });
          sendJson(res, 200, { ok: true, prompt, listening });
          return;
        }
        case "/api/auto-update": {
          const conversationId = validConversationId(body.conversationId);
          const roots = await resolveWorkspaceRepoRoots(body.workspaceUris);
          const authorizedRoot = findAuthorizedRepoRoot(body.repoRoot, roots);
          if (!authorizedRoot) {
            sendJson(res, 403, { error: "repoRoot must match an active workspace repository" });
            return;
          }
          const pointer = await readRepoPointer(authorizedRoot);
          if (!pointer) {
            sendJson(res, 400, { error: "Create an architecture canvas before enabling Auto-update." });
            return;
          }
          const enabled = Boolean(body.enabled);
          if (enabled && (await isPartialSparseClone(authorizedRoot).catch(() => false))) {
            sendJson(res, 400, {
              error:
                "Auto-update needs a full clone (blobless sparse clones such as scalar clone or git clone --filter=blob:none --sparse are not supported).",
            });
            return;
          }
          await setAutoUpdatePreference(
            pointer.documentId,
            {
              enabled,
              consentedBy: "antigravity-panel",
              title: pointer.title || basename(authorizedRoot),
              clearError: enabled,
            },
            { homeDir, now }
          );
          knownWorkspaceRoots.add(authorizedRoot);
          if (enabled) {
            launchBackgroundSync(authorizedRoot, { immediate: true, retryActionable: true });
          }
          const status = await readRepositoryStatus(authorizedRoot, {
            homeDir,
            now,
            conversationId,
            checkRunLiveness: resolvedLivenessChecker,
          });
          sendJson(res, 200, { ok: true, status });
          return;
        }
        case "/api/retry-auto": {
          const conversationId = validConversationId(body.conversationId);
          const roots = await resolveWorkspaceRepoRoots(body.workspaceUris);
          const authorizedRoot = findAuthorizedRepoRoot(body.repoRoot, roots);
          if (!authorizedRoot) {
            sendJson(res, 403, { error: "repoRoot must match an active workspace repository" });
            return;
          }
          const pointer = await readRepoPointer(authorizedRoot);
          if (!pointer) {
            sendJson(res, 400, { error: "Missing architecture pointer file." });
            return;
          }
          await updateSharedState(
            pointer.documentId,
            (cur) => ({ ...cur, error: null }),
            { homeDir, now }
          );
          launchBackgroundSync(authorizedRoot, { immediate: true, retryActionable: true });
          const status = await readRepositoryStatus(authorizedRoot, {
            homeDir,
            now,
            conversationId,
            checkRunLiveness: resolvedLivenessChecker,
          });
          sendJson(res, 200, { ok: true, status });
          return;
        }
        case "/api/start-run": {
          const action = typeof body.action === "string" ? body.action.trim() : "";
          if (!RUN_ACTIONS.includes(action)) {
            sendJson(res, 400, { error: `Invalid action: ${String(body.action || "")}` });
            return;
          }
          const conversationId = validConversationId(body.conversationId);
          const roots = await resolveWorkspaceRepoRoots(body.workspaceUris);
          const authorizedRoot = findAuthorizedRepoRoot(body.repoRoot, roots);
          if (!authorizedRoot) {
            sendJson(res, 403, { error: "repoRoot must match an active workspace repository" });
            return;
          }
          const pointer = await readRepoPointer(authorizedRoot);
          const lockKey = pointer?.documentId
            ? runKeyForCanvas(pointer.documentId)
            : runKeyForRepo(authorizedRoot);
          const started = await runSerializedStart(lockKey, () =>
            recordRunStart(authorizedRoot, action, {
              homeDir,
              now,
              conversationId,
              rejectIfRunning: true,
              checkRunLiveness: resolvedLivenessChecker,
            })
          );
          if (!started.ok) {
            if (started.alreadyRunning) {
              sendJson(res, 409, {
                error: started.error,
                alreadyRunning: true,
                status: started.status,
              });
              return;
            }
            sendJson(res, 400, { error: started.error });
            return;
          }
          sendJson(res, 200, { ok: true, prompt: started.prompt, status: started.status });
          return;
        }
        case "/api/clear-run": {
          const conversationId = validConversationId(body.conversationId);
          const roots = await resolveWorkspaceRepoRoots(body.workspaceUris);
          const authorizedRoot = findAuthorizedRepoRoot(body.repoRoot, roots);
          if (!authorizedRoot) {
            sendJson(res, 403, { error: "repoRoot must match an active workspace repository" });
            return;
          }
          await clearRunState(authorizedRoot, { homeDir, conversationId });
          const status = await readRepositoryStatus(authorizedRoot, {
            homeDir,
            now,
            conversationId,
            checkRunLiveness: resolvedLivenessChecker,
          });
          sendJson(res, 200, { ok: true, status });
          return;
        }
        default:
          sendJson(res, 404, { error: "Not found" });
      }
    } catch (error) {
      sendJson(res, 500, { error: error?.message || "Internal server error" });
    }
  });

  return {
    server,
    listeners,
    prTracker,
    listen() {
      return new Promise((resolvePromise, rejectPromise) => {
        server.once("error", rejectPromise);
        server.listen(port, BIND_HOST, async () => {
          server.removeListener("error", rejectPromise);
          const addr = server.address();
          const boundPort = addr && typeof addr === "object" ? addr.port : port;
          if (writeRuntimeFile) {
            await writeSidecarRuntime({
              homeDir,
              pid: process.pid,
              port: boundPort,
              startedAtMs: now(),
            }).catch(() => {});
          }
          if (enableListenerWatcher && listenerWatchIntervalMs > 0) {
            listenerWatchTimer = setInterval(() => {
              void listeners.syncRequestedBindings().catch(() => {});
            }, listenerWatchIntervalMs);
            if (typeof listenerWatchTimer.unref === "function") {
              listenerWatchTimer.unref();
            }
          }
          resolvePromise(boundPort);
        });
      });
    },
    async close() {
      serverClosed = true;
      prTracker.close();
      if (updateCheckController) {
        updateCheckController.abort();
      }
      if (updateCheckPromise) {
        await updateCheckPromise.catch(() => {});
      }
      if (schedulerTimer) {
        clearInterval(schedulerTimer);
        schedulerTimer = null;
      }
      if (listenerWatchTimer) {
        clearInterval(listenerWatchTimer);
        listenerWatchTimer = null;
      }
      await listeners.stopAll().catch(() => {});
      if (writeRuntimeFile) {
        await removeSidecarRuntime({ homeDir, pid: process.pid }).catch(() => {});
      }
      return new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    },
  };
}
