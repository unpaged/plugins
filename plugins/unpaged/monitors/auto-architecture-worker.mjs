// Locked-down two-stage background runners for Claude Code (`claude -p`),
// Antigravity CLI (`agy --input-format stream-json`), and Antigravity Desktop
// (`ConversationService` with automatic archival + fail-closed PreToolUse lock-down).
// Every runner executes strictly against the isolated temporary default-branch
// worktree, delivers prompts off-argv where supported (preventing E2BIG and `ps`
// exposure), enforces single-canvas `documentId` boundaries, and never injects
// turns into the engineer's active coding conversation.

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDocumentId } from "./listen-core.mjs";
import { localTodayIso } from "./auto-architecture-core.mjs";
import {
  getEnvCaseInsensitive,
  hardenWindowsCurrentDirectoryLookup,
  resolveTaskkillPath,
  resolveWindowsExecutable,
  withSafeWindowsSpawnEnv,
} from "./auto-architecture-git.mjs";
import {
  markLockedSessionCancelled,
  registerLockedSession,
  sharedArchitecturePaths,
  unregisterLockedSession,
} from "./auto-architecture-store.mjs";
import {
  DESKTOP_MAX_PATCH_PREVIEW_CHARS,
  DESKTOP_MAX_PROMPT_CHARS,
  buildAgyWorkerArgs,
  buildClaudeLockedSettings,
  buildClaudeWorkerArgs,
  buildStage1Prompt,
  buildStage2Prompt,
  capPromptForDesktopArgv,
  extractAgyStreamResult,
  extractLastAssistantTextFromTranscript,
  formatAgyStreamPrompt,
  formatAutoLockPromptHeader,
  parseStage1Result,
  parseStage2Result,
} from "./auto-architecture-worker-core.mjs";

hardenWindowsCurrentDirectoryLookup();

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = dirname(__dirname);
const GUARD_SCRIPT_PATH = join(__dirname, "auto-lock-guard.mjs");
const BRIDGE_SCRIPT_PATH = join(__dirname, "mcp-bridge.mjs");
const DEFAULT_UNPAGED_MCP_CONFIG = Object.freeze({
  mcpServers: {
    unpaged: {
      type: "stdio",
      command: "node",
      args: [BRIDGE_SCRIPT_PATH],
      env: {
        NODE_USE_ENV_PROXY: "1",
      },
    },
  },
});

const STAGE1_TIMEOUT_MS = 5 * 60 * 1000;
const STAGE2_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_CLI_BUFFER = 16 * 1024 * 1024;
const DESKTOP_POLL_INTERVAL_MS = 2_000;
const KILL_ESCALATION_MS = 2_000;
const EXIT_GRACE_MS = 250;

const JSON_FILE_FLAGS = new Set(["--settings", "--mcp-config"]);

/**
 * Resolves a CLI command on Windows across PATH and PATHEXT so npm/pnpm/yarn
 * `.cmd`/`.bat` shims (such as `claude.cmd`) are discovered and routed cleanly
 * while native `.exe` binaries stay direct, shell-free spawns.
 */
export function resolveWindowsCommand(
  file,
  env = process.env,
  { platform = process.platform, isFileFn } = {}
) {
  const resolved = resolveWindowsExecutable(file, env, {
    platform,
    ...(typeof isFileFn === "function" ? { isFileFn } : {}),
  });
  return { file: resolved.file, isBatch: resolved.isBatch };
}

/**
 * Quotes a single command or argument for `cmd.exe /d /s /c "<cmdLine>"` with
 * `windowsVerbatimArguments: true`. Rejects CR/LF/NUL, wraps in double quotes
 * (protecting spaces, commas, parentheses, and `& | < > ^`), and breaks `%`
 * and `!` variable expansion without altering what `CommandLineToArgvW` reads.
 */
export function quoteForCmdExe(arg) {
  const str = String(arg ?? "");
  if (/[\r\n\0]/.test(str)) {
    throw new Error("Cannot pass CR, LF, or NUL in Windows batch arguments");
  }
  const escaped = str
    .replace(/(\\*)"/g, '$1$1"\\^""')
    .replace(/(\\+)$/, "$1$1")
    .replace(/(\\*)(%|!)/g, '$1$1"^$2"');
  return `"${escaped}"`;
}

/**
 * Moves inline JSON `--settings` / `--mcp-config` arguments into private
 * mode-0600 temp files before invoking a Windows `.cmd`/`.bat` shim so no JSON
 * quotes or braces cross `cmd.exe` argument parsing.
 */
export function materializeBatchJsonArgs(args, { tempDirPrefix = "unpaged-cli-args-" } = {}) {
  const list = Array.isArray(args) ? args : [];
  let tempDir = null;
  let nextArgs = null;
  for (let i = 0; i < list.length - 1; i++) {
    const flag = list[i];
    const value = list[i + 1];
    if (!JSON_FILE_FLAGS.has(flag) || typeof value !== "string" || !value.trim().startsWith("{")) {
      continue;
    }
    if (!tempDir) {
      tempDir = mkdtempSync(join(tmpdir(), tempDirPrefix));
      nextArgs = [...list];
    }
    const label = flag.replace(/^--+/, "").replace(/[^a-z0-9-]/gi, "");
    const filePath = join(tempDir, `${label}-${i}.json`);
    writeFileSync(filePath, value, { encoding: "utf8", mode: 0o600 });
    nextArgs[i + 1] = filePath;
    i += 1;
  }
  if (!tempDir) {
    return { args: list, cleanup: () => {} };
  }
  return {
    args: nextArgs,
    cleanup: () => {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    },
  };
}

export function killChildTree(
  child,
  sig = "SIGTERM",
  { platform = process.platform, execFileFn = execFile, env = process.env, isFileFn } = {}
) {
  if (!child || !child.pid) return;
  if (platform === "win32") {
    const taskkillBin = resolveTaskkillPath(env, {
      platform,
      ...(typeof isFileFn === "function" ? { isFileFn } : {}),
    });
    let fallbackCalled = false;
    const fallbackKill = () => {
      if (fallbackCalled) return;
      fallbackCalled = true;
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    };
    try {
      execFileFn(
        taskkillBin,
        ["/PID", String(child.pid), "/T", "/F"],
        {
          cwd: tmpdir(),
          env: withSafeWindowsSpawnEnv(env, { platform }),
          windowsHide: true,
        },
        () => fallbackKill()
      );
    } catch {
      fallbackKill();
    }
    return;
  }
  try {
    process.kill(-child.pid, sig);
    return;
  } catch {
    // Fall back to direct child kill.
  }
  try {
    child.kill(sig);
  } catch {
    // Already exited.
  }
}

export function buildCliSpawnOptions({ cwd, env = process.env, platform = process.platform } = {}) {
  return {
    cwd,
    env: withSafeWindowsSpawnEnv(env, { platform }),
    stdio: ["pipe", "pipe", "pipe"],
    detached: platform !== "win32",
    windowsHide: true,
  };
}

export function buildCliSpawnPlan(
  file,
  args,
  {
    cwd,
    env = process.env,
    platform = process.platform,
    isFileFn,
    materializeJsonArgs = null,
  } = {}
) {
  const safeEnv = withSafeWindowsSpawnEnv(env, { platform });
  const resolved = resolveWindowsExecutable(file, safeEnv, {
    platform,
    ...(typeof isFileFn === "function" ? { isFileFn } : {}),
  });
  const baseOptions = buildCliSpawnOptions({ cwd, env: safeEnv, platform });
  if (platform === "win32" && !resolved.found && resolved.isBareName) {
    return {
      command: resolved.file,
      args,
      options: baseOptions,
      isBatch: false,
      notFound: true,
      resolvedFile: resolved.file,
      cleanup: () => {},
    };
  }
  if (!resolved.isBatch) {
    return {
      command: resolved.file,
      args,
      options: baseOptions,
      isBatch: false,
      notFound: false,
      resolvedFile: resolved.file,
      cleanup: () => {},
    };
  }
  const materialized =
    typeof materializeJsonArgs === "function" ? materializeJsonArgs(args) : { args, cleanup: () => {} };
  const cmdLine = [resolved.file, ...materialized.args].map(quoteForCmdExe).join(" ");
  const comspec = getEnvCaseInsensitive(safeEnv, "ComSpec") || "cmd.exe";
  return {
    command: comspec,
    args: ["/d", "/s", "/c", `"${cmdLine}"`],
    options: {
      ...baseOptions,
      windowsVerbatimArguments: true,
    },
    isBatch: true,
    notFound: false,
    resolvedFile: resolved.file,
    cleanup: materialized.cleanup,
  };
}

export function defaultSpawnCli(file, args, options = {}) {
  const {
    cwd,
    env,
    timeout = 0,
    stdinText = null,
    signal = null,
    maxBuffer = MAX_CLI_BUFFER,
    exitGraceMs = EXIT_GRACE_MS,
    killFn = killChildTree,
  } = options;
  return new Promise((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise({
        ok: false,
        code: 1,
        timedOut: false,
        aborted: true,
        stdout: "",
        stderr: "aborted",
      });
      return;
    }

    let plan = null;
    try {
      plan = buildCliSpawnPlan(file, args, {
        cwd,
        env,
        materializeJsonArgs: materializeBatchJsonArgs,
      });
    } catch (error) {
      plan?.cleanup?.();
      resolvePromise({
        ok: false,
        code: 1,
        timedOut: false,
        aborted: false,
        stdout: "",
        stderr: error?.message || String(error),
      });
      return;
    }

    if (plan.notFound) {
      plan.cleanup();
      resolvePromise({
        ok: false,
        code: "ENOENT",
        timedOut: false,
        aborted: false,
        stdout: "",
        stderr: `spawn ${file} ENOENT`,
      });
      return;
    }

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timeoutTimer = null;
    let killTimer = null;
    let exitGraceTimer = null;

    const child = spawn(plan.command, plan.args, plan.options);

    function terminate(reason) {
      if (reason === "timeout") timedOut = true;
      if (reason === "abort") aborted = true;
      killFn(child, "SIGTERM", { env: plan.options.env });
      if (!killTimer && process.platform !== "win32") {
        killTimer = setTimeout(() => killFn(child, "SIGKILL", { env: plan.options.env }), KILL_ESCALATION_MS);
        if (typeof killTimer.unref === "function") killTimer.unref();
      }
    }

    function cleanupListeners() {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }

    function finish(result) {
      if (settled) return;
      settled = true;
      cleanupListeners();
      try {
        plan.cleanup();
      } catch {
        // Ignore temp file cleanup failures.
      }
      resolvePromise(result);
    }

    const onAbort = () => terminate("abort");
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeout > 0) {
      timeoutTimer = setTimeout(() => terminate("timeout"), timeout);
      if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      const len = Buffer.byteLength(chunk, "utf8");
      if (stdoutBytes + len <= maxBuffer) {
        stdout += chunk;
        stdoutBytes += len;
      }
    });
    child.stderr?.on("data", (chunk) => {
      const len = Buffer.byteLength(chunk, "utf8");
      if (stderrBytes + len <= maxBuffer) {
        stderr += chunk;
        stderrBytes += len;
      }
    });

    child.on("error", (error) => {
      finish({
        ok: false,
        code: error?.code === "ENOENT" ? "ENOENT" : typeof error?.code === "number" ? error.code : 1,
        timedOut,
        aborted,
        stdout,
        stderr: stderr || error?.message || String(error),
      });
    });

    child.on("exit", (code, sig) => {
      if (!timedOut && !aborted) return;
      if (exitGraceTimer) return;
      exitGraceTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        finish({
          ok: false,
          code: code ?? (sig ? 1 : 1),
          timedOut,
          aborted,
          stdout,
          stderr,
        });
      }, exitGraceMs);
      if (typeof exitGraceTimer.unref === "function") exitGraceTimer.unref();
    });

    child.on("close", (code, sig) => {
      const ok = !timedOut && !aborted && code === 0;
      finish({
        ok,
        code: code ?? (sig ? 1 : 0),
        timedOut,
        aborted,
        stdout,
        stderr,
      });
    });

    if (child.stdin) {
      child.stdin.on("error", () => {});
      if (typeof stdinText === "string" && stdinText.length > 0) {
        child.stdin.end(stdinText, "utf8");
      } else {
        child.stdin.end();
      }
    }
  });
}

function makeTaggedError(message, { source = "worker_cli", code = null, status = null, apiErrorStatus = null, apiErrorType = null } = {}) {
  const err = new Error(message);
  if (source) err.source = source;
  if (code) err.code = code;
  if (Number.isFinite(status)) err.status = status;
  if (Number.isFinite(apiErrorStatus)) err.apiErrorStatus = apiErrorStatus;
  if (apiErrorType) err.apiErrorType = apiErrorType;
  return err;
}

function extractCliFailureError(res, binaryName) {
  if (res.code === "ENOENT") {
    return makeTaggedError(`${binaryName} CLI not found (ENOENT: runner unavailable)`, {
      source: "worker_cli",
      code: "cli_unavailable",
    });
  }
  if (res.timedOut) {
    return makeTaggedError(`${binaryName} background worker timed out`, {
      source: "worker_cli",
      code: "timeout",
    });
  }
  if (res.aborted) {
    return makeTaggedError(`${binaryName} background worker aborted`, {
      source: "worker_cli",
      code: "timeout",
    });
  }
  const stdoutTrim = (res.stdout || "").trim();
  if (stdoutTrim) {
    // Try Agy stream-json envelope first, then plain JSON envelope.
    const streamResult = binaryName === "agy" ? extractAgyStreamResult(stdoutTrim) : null;
    if (streamResult && streamResult.error) {
      return makeTaggedError(String(streamResult.error), { source: "model_api" });
    }
    try {
      const parsed = JSON.parse(stdoutTrim);
      const apiStatus = Number.isFinite(Number(parsed?.api_error_status)) ? Number(parsed.api_error_status) : null;
      const apiType = typeof parsed?.api_error_type === "string" ? parsed.api_error_type : null;
      if (parsed?.error) {
        return makeTaggedError(String(parsed.error), {
          source: apiStatus !== null || apiType ? "model_api" : "worker_cli",
          apiErrorStatus: apiStatus,
          apiErrorType: apiType,
        });
      }
      if (parsed?.is_error && parsed?.result) {
        return makeTaggedError(String(parsed.result), {
          source: apiStatus !== null || apiType ? "model_api" : "worker_cli",
          apiErrorStatus: apiStatus,
          apiErrorType: apiType,
        });
      }
    } catch {
      // Fall through to stderr/stdout snippet.
    }
  }
  const snippet = (res.stderr || stdoutTrim || `${binaryName} exited with code ${res.code}`).slice(0, 400);
  const isModelApi = /\b(?:api error:\s*\d+|authentication_error|invalid_api_key|anthropic)\b/i.test(snippet);
  return makeTaggedError(snippet, { source: isModelApi ? "model_api" : "worker_cli" });
}

async function createEphemeralPolicy({ documentId, worktreePath, stage, timeoutMs, homeDir }) {
  if (!isDocumentId(documentId) || !worktreePath) return null;
  const policyId = `policy-${process.pid}-${randomBytes(6).toString("hex")}`;
  await registerLockedSession(
    policyId,
    { documentId, worktreePath, stage, ttlMs: timeoutMs + 60_000 },
    { homeDir }
  );
  const { lockedSessionsDir } = sharedArchitecturePaths(homeDir);
  return {
    policyId,
    policyPath: join(lockedSessionsDir, `${policyId}.json`),
  };
}

/**
 * Runs a locked-down headless Claude Code worker (`claude -p --restricted ...`)
 * pointed strictly at the isolated `worktreePath` with zero shell or local-edit
 * tools, prompt piped via stdin (zero argv exposure / E2BIG), and an ephemeral
 * `--settings` `PreToolUse` guard enforcing exact single-canvas `documentId`
 * and canonical worktree read confinement.
 */
export async function runClaudeHeadless({
  stage = "stage1",
  prompt,
  documentId = null,
  worktreePath,
  model = null,
  pluginDir = undefined,
  mcpConfig = undefined,
  timeoutMs = stage === "stage2" ? STAGE2_TIMEOUT_MS : STAGE1_TIMEOUT_MS,
  claudeBin = process.env.UNPAGED_CLAUDE_BIN || "claude",
  guardScriptPath = GUARD_SCRIPT_PATH,
  nodeBin = process.execPath || "node",
  homeDir = homedir(),
  execFn = defaultSpawnCli,
  signal = null,
  env = process.env,
} = {}) {
  if (typeof prompt !== "string" || !prompt.trim()) {
    return { ok: false, error: makeTaggedError("prompt is required", { source: "worker_cli" }), raw: "" };
  }
  if (execFn === defaultSpawnCli && !isDocumentId(documentId)) {
    return {
      ok: false,
      error: makeTaggedError("Valid documentId is required to enforce single-canvas lock-down", { source: "worker_cli" }),
      raw: "",
    };
  }

  let policy = null;
  let settings = null;
  if (isDocumentId(documentId) && worktreePath) {
    policy = await createEphemeralPolicy({ documentId, worktreePath, stage, timeoutMs, homeDir });
    settings = buildClaudeLockedSettings({ guardScriptPath, nodeBin });
  }

  // `--restricted` ignores user `enabledPlugins`, so explicitly load this
  // plugin directory (when running from the Claude Code plugin) or fall back
  // to an explicit Unpaged stdio MCP bridge config so the worker has Unpaged tools.
  let effectivePluginDir = pluginDir;
  let effectiveMcpConfig = mcpConfig;
  if (effectivePluginDir === undefined && effectiveMcpConfig === undefined) {
    if (existsSync(join(DEFAULT_PLUGIN_ROOT, ".claude-plugin", "plugin.json"))) {
      effectivePluginDir = DEFAULT_PLUGIN_ROOT;
    } else {
      effectiveMcpConfig = DEFAULT_UNPAGED_MCP_CONFIG;
    }
  }

  const args = buildClaudeWorkerArgs({
    stage,
    model,
    settings,
    pluginDir: effectivePluginDir,
    mcpConfig: effectiveMcpConfig,
  });
  const childEnv = {
    ...env,
    UNPAGED_AUTO_ARCH_WORKER: "1",
    ...(policy ? { UNPAGED_AUTO_LOCK_POLICY_FILE: policy.policyPath } : {}),
  };

  try {
    const res = await execFn(claudeBin, args, {
      cwd: worktreePath,
      timeout: timeoutMs,
      env: childEnv,
      stdinText: prompt,
      signal,
    });
    if (!res.ok) {
      return { ok: false, error: extractCliFailureError(res, "claude"), raw: res.stdout };
    }
    try {
      const envJson = JSON.parse((res.stdout || "").trim());
      if (envJson?.is_error) {
        const apiStatus = Number.isFinite(Number(envJson.api_error_status)) ? Number(envJson.api_error_status) : null;
        const apiType = typeof envJson.api_error_type === "string" ? envJson.api_error_type : null;
        return {
          ok: false,
          error: makeTaggedError(String(envJson.result || envJson.error || "claude worker error"), {
            source: apiStatus !== null || apiType ? "model_api" : "worker_cli",
            apiErrorStatus: apiStatus,
            apiErrorType: apiType,
          }),
          raw: res.stdout,
        };
      }
    } catch {
      // Non-JSON text output handled by structured parser downstream.
    }
    return { ok: true, raw: res.stdout };
  } finally {
    if (policy) {
      await unregisterLockedSession(policy.policyId, { homeDir }).catch(() => {});
    }
  }
}

/**
 * Runs a locked-down headless Antigravity CLI worker (`agy --input-format
 * stream-json --output-format stream-json --settings ...`) with prompt piped
 * via NDJSON stdin, deny-overrides for shell/writes/web, and an active
 * `UNPAGED_AUTO_LOCK_POLICY_FILE` enforced by `auto-lock-guard.mjs`.
 */
export async function runAgyHeadless({
  stage = "stage1",
  prompt,
  documentId = null,
  worktreePath,
  model = null,
  timeoutMs = stage === "stage2" ? STAGE2_TIMEOUT_MS : STAGE1_TIMEOUT_MS,
  agyBin = process.env.UNPAGED_AGY_BIN || "agy",
  homeDir = homedir(),
  execFn = defaultSpawnCli,
  signal = null,
  env = process.env,
} = {}) {
  if (typeof prompt !== "string" || !prompt.trim()) {
    return { ok: false, error: makeTaggedError("prompt is required", { source: "worker_cli" }), raw: "" };
  }
  if (execFn === defaultSpawnCli && !isDocumentId(documentId)) {
    return {
      ok: false,
      error: makeTaggedError("Valid documentId is required to enforce single-canvas lock-down", { source: "worker_cli" }),
      raw: "",
    };
  }

  let policy = null;
  if (isDocumentId(documentId) && worktreePath) {
    policy = await createEphemeralPolicy({ documentId, worktreePath, stage, timeoutMs, homeDir });
  }

  const timeoutFlag = `${Math.max(1, Math.ceil(timeoutMs / 60_000))}m`;
  const args = buildAgyWorkerArgs({ stage, worktreePath, model, timeout: timeoutFlag });
  const stdinText = formatAgyStreamPrompt(prompt);
  const childEnv = {
    ...env,
    UNPAGED_AUTO_ARCH_WORKER: "1",
    ...(policy ? { UNPAGED_AUTO_LOCK_POLICY_FILE: policy.policyPath } : {}),
  };

  try {
    const res = await execFn(agyBin, args, {
      cwd: worktreePath,
      timeout: timeoutMs + 15_000,
      env: childEnv,
      stdinText,
      signal,
    });
    if (!res.ok) {
      return { ok: false, error: extractCliFailureError(res, "agy"), raw: res.stdout };
    }
    const streamRes = extractAgyStreamResult(res.stdout || "");
    if (streamRes) {
      if (streamRes.status && streamRes.status !== "SUCCESS") {
        return {
          ok: false,
          error: makeTaggedError(String(streamRes.error || `agy worker ended with status ${streamRes.status}`), {
            source: "model_api",
          }),
          raw: res.stdout,
        };
      }
      return { ok: true, raw: typeof streamRes.response === "string" ? streamRes.response : res.stdout };
    }
    return { ok: true, raw: res.stdout };
  } finally {
    if (policy) {
      await unregisterLockedSession(policy.policyId, { homeDir }).catch(() => {});
    }
  }
}

async function callConversationService(
  { lsAddress, csrfToken, method, body, fetchFn = fetch }
) {
  const res = await fetchFn(`http://${lsAddress}/product.v1.ConversationService/${method}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": csrfToken,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = makeTaggedError(`ConversationService/${method} HTTP ${res.status}: ${text.slice(0, 200)}`, {
      source: "worker_cli",
      status: res.status,
    });
    throw err;
  }
  return text.trim() ? JSON.parse(text) : {};
}

const TRANSCRIPT_FLUSH_GRACE_MS = 4_000;

async function readLastAssistantResponseFromTranscript(conversationId, { appDataDir, homeDir = homedir() } = {}) {
  const baseDir = appDataDir || join(homeDir, ".gemini", "antigravity");
  const logsDir = join(baseDir, "brain", conversationId, ".system_generated", "logs");
  for (const fileName of ["transcript_full.jsonl", "transcript.jsonl"]) {
    try {
      const raw = await readFile(join(logsDir, fileName), "utf8");
      const text = extractLastAssistantTextFromTranscript(raw);
      if (text.trim()) return text;
    } catch {
      // Transcript may not be readable in all hosts; fall back cleanly.
    }
  }
  return "";
}

/**
 * Runs a locked-down background conversation in the Antigravity Desktop App:
 * 1. Pre-registers a random per-run lock token in `~/.unpaged/architecture/locked-sessions/`
 *    and embeds `[unpaged-auto-lock:<token>]` at the start of the initial prompt so the
 *    `PreToolUse` hook enforces read-only + single-canvas bounds with zero race even before
 *    `CreateConversation` returns `conversationId`.
 * 2. Starts the conversation directly via `CreateConversation` with `prompt: [{ text }]`
 *    (which starts an actual turn immediately instead of queuing an undelivered message on
 *    an idle conversation), then also binds `conversationId` in `locked-sessions/`.
 * 3. Polls `GetConversation` until `RUN_STATE_IDLE` (or timeout/abort), reading the last
 *    `PLANNER_RESPONSE` from `transcript_full.jsonl` / `transcript.jsonl`.
 * 4. In `finally`:
 *    - If confirmed idle: archives the conversation and unregisters both lock records.
 *    - If timed out, cancelled, or still running: marks BOTH lock records `cancelled`
 *      immediately (fail-closed!), requests deletion/archival, and ONLY removes them
 *      once the conversation is confirmed idle or deleted.
 */
export async function runAntigravityDesktopConversation({
  stage = "stage1",
  prompt,
  documentId,
  worktreePath,
  title = "Unpaged Architecture Auto-update",
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || "",
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || "",
  projectId = process.env.ANTIGRAVITY_PROJECT_ID || "",
  appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR || "",
  homeDir = homedir(),
  timeoutMs = stage === "stage2" ? STAGE2_TIMEOUT_MS : STAGE1_TIMEOUT_MS,
  pollIntervalMs = DESKTOP_POLL_INTERVAL_MS,
  idleGraceMs = 15_000,
  transcriptFlushGraceMs = TRANSCRIPT_FLUSH_GRACE_MS,
  fetchFn = fetch,
  readTranscriptFn = readLastAssistantResponseFromTranscript,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  signal = null,
} = {}) {
  if (!lsAddress || !csrfToken) {
    return {
      ok: false,
      error: makeTaggedError("Antigravity Desktop ConversationService unavailable (runner unavailable)", {
        source: "worker_cli",
        code: "cli_unavailable",
      }),
    };
  }
  if (typeof prompt !== "string" || !prompt.trim()) {
    return { ok: false, error: makeTaggedError("prompt is required", { source: "worker_cli" }) };
  }
  if (!isDocumentId(documentId) || !worktreePath) {
    return {
      ok: false,
      error: makeTaggedError("Valid documentId and worktreePath are required to enforce single-canvas lock-down", {
        source: "worker_cli",
      }),
    };
  }

  const lockToken = `run-${randomBytes(16).toString("hex")}`;
  let lockTokenRegistered = false;
  let conversationId = null;
  let createExplicitlyRejected = false;
  let sawRunning = false;
  let confirmedIdle = false;
  try {
    const header = formatAutoLockPromptHeader(lockToken);
    const boundedBody = capPromptForDesktopArgv(
      prompt,
      Math.max(1000, DESKTOP_MAX_PROMPT_CHARS - header.length)
    );
    const promptWithLock = `${header}${boundedBody}`;

    // Register lock-down token BEFORE CreateConversation so PreToolUse locks down the
    // conversation from its very first tool call with zero race!
    const tokenRecord = await registerLockedSession(
      lockToken,
      { documentId, worktreePath, stage, ttlMs: timeoutMs + 60_000 },
      { homeDir, now }
    );
    if (!tokenRecord) {
      return {
        ok: false,
        error: makeTaggedError("Failed to register locked background session record", { source: "worker_cli" }),
      };
    }
    lockTokenRegistered = true;

    const createBody = {
      title: String(title || "Unpaged Architecture Auto-update").slice(0, 120),
      model: stage === "stage1" ? "flash" : "pro",
      tags: ["unpaged-auto-architecture"],
      prompt: [{ text: promptWithLock }],
    };
    if (projectId) createBody.projectId = projectId;

    let created;
    try {
      created = await callConversationService({
        lsAddress,
        csrfToken,
        method: "CreateConversation",
        body: createBody,
        fetchFn,
      });
    } catch (err) {
      // Only a 4xx confirms the server refused the request before starting a turn.
      // A 5xx (Connect's internal, unknown, unavailable, deadline_exceeded) does not
      // prove the inline turn failed to start, so fail CLOSED in finally.
      if (Number.isFinite(err?.status) && err.status >= 400 && err.status < 500) {
        createExplicitlyRejected = true;
      }
      throw err;
    }
    conversationId = created?.conversation?.id || created?.id || null;
    if (!conversationId) {
      return { ok: false, error: makeTaggedError("CreateConversation returned no conversation id", { source: "worker_cli" }) };
    }

    // Also bind the concrete conversationId so later turns or truncated lastUserInput stay locked.
    await registerLockedSession(
      conversationId,
      { documentId, worktreePath, stage, ttlMs: timeoutMs + 60_000 },
      { homeDir, now }
    );
    const sendCompletedAt = now();

    const deadline = sendCompletedAt + timeoutMs;
    let idleAfterRunningAt = null;
    let lastState = null;
    while (now() < deadline) {
      if (signal?.aborted) {
        return {
          ok: false,
          conversationId,
          error: makeTaggedError("Background architecture conversation aborted", { source: "worker_cli", code: "timeout" }),
        };
      }
      await sleepFn(pollIntervalMs);
      const got = await callConversationService({
        lsAddress,
        csrfToken,
        method: "GetConversation",
        body: { conversationId },
        fetchFn,
      });
      const conv = got?.conversation || got;
      lastState = conv?.state || null;
      const runState = lastState?.runState || "";
      if (runState === "RUN_STATE_RUNNING") {
        sawRunning = true;
        idleAfterRunningAt = null;
        continue;
      }
      if (runState === "RUN_STATE_IDLE") {
        const transcriptText = await readTranscriptFn(conversationId, { appDataDir, homeDir });
        if (transcriptText.trim()) {
          confirmedIdle = true;
          return {
            ok: true,
            conversationId,
            raw: transcriptText,
          };
        }
        if (sawRunning) {
          if (idleAfterRunningAt === null) {
            idleAfterRunningAt = now();
          }
          if (now() - idleAfterRunningAt >= transcriptFlushGraceMs) {
            confirmedIdle = true;
            return {
              ok: true,
              conversationId,
              raw: String(lastState?.summary || ""),
            };
          }
        } else if (now() - sendCompletedAt >= idleGraceMs) {
          // Never observed RUNNING and no transcript arrived: the inline turn may still be queued.
          // Fail CLOSED (cancel + delete in finally) instead of unregistering lock records.
          return {
            ok: false,
            conversationId,
            error: makeTaggedError("Background architecture conversation never started", { source: "worker_cli" }),
          };
        }
      }
      if (runState === "RUN_STATE_CANCELLING") {
        return {
          ok: false,
          conversationId,
          error: makeTaggedError("Background architecture conversation was cancelled", { source: "worker_cli" }),
        };
      }
    }
    return {
      ok: false,
      conversationId,
      error: makeTaggedError("Background architecture conversation timed out", { source: "worker_cli", code: "timeout" }),
    };
  } catch (err) {
    const wrapped = err instanceof Error ? err : makeTaggedError(String(err), { source: "worker_cli" });
    return { ok: false, conversationId, error: wrapped };
  } finally {
    if (conversationId) {
      if (confirmedIdle) {
        await callConversationService({
          lsAddress,
          csrfToken,
          method: "UpdateConversation",
          body: { conversationId, annotations: { archived: true } },
          fetchFn,
        }).catch(() => {});
        await unregisterLockedSession(conversationId, { homeDir }).catch(() => {});
        if (lockTokenRegistered) {
          await unregisterLockedSession(lockToken, { homeDir }).catch(() => {});
        }
      } else {
        // Fail CLOSED immediately before any network call: even if the runaway
        // conversation continues invoking tools, auto-lock-guard.mjs denies them.
        if (lockTokenRegistered) {
          await markLockedSessionCancelled(lockToken, { homeDir, now }).catch(() => {});
        }
        await markLockedSessionCancelled(conversationId, { homeDir, now }).catch(() => {});
        await callConversationService({
          lsAddress,
          csrfToken,
          method: "UpdateConversation",
          body: { conversationId, annotations: { archived: true } },
          fetchFn,
        }).catch(() => {});
        let safeToUnregister = false;
        const deleted = await callConversationService({
          lsAddress,
          csrfToken,
          method: "DeleteConversation",
          body: { conversationId },
          fetchFn,
        })
          .then(() => true)
          .catch(() => false);
        try {
          const check = await callConversationService({
            lsAddress,
            csrfToken,
            method: "GetConversation",
            body: { conversationId },
            fetchFn,
          });
          const rs = check?.conversation?.state?.runState || check?.state?.runState || "";
          if (sawRunning && rs === "RUN_STATE_IDLE") {
            safeToUnregister = true;
          }
        } catch (err) {
          // 404 after DeleteConversation confirms the conversation is gone.
          if (deleted && err?.status === 404) {
            safeToUnregister = true;
          }
        }
        if (safeToUnregister) {
          await unregisterLockedSession(conversationId, { homeDir }).catch(() => {});
          if (lockTokenRegistered) {
            await unregisterLockedSession(lockToken, { homeDir }).catch(() => {});
          }
        }
      }
    } else if (lockTokenRegistered) {
      if (createExplicitlyRejected) {
        await unregisterLockedSession(lockToken, { homeDir }).catch(() => {});
      } else {
        // CreateConversation failed without an explicit 4xx rejection (e.g. network error,
        // timeout, or 5xx): fail CLOSED in case the server still started the turn.
        await markLockedSessionCancelled(lockToken, { homeDir, now }).catch(() => {});
      }
    }
  }
}

function errorFromStructuredVerdict(parsed) {
  const source = parsed?.errorSource || "unpaged_mcp";
  const code = parsed?.errorCode || null;
  const msg = parsed?.reason || parsed?.summary || "Unpaged MCP tool returned an error";
  return makeTaggedError(msg, { source, code });
}

function resolveWorkerRuntime(runtime, env = process.env) {
  return runtime !== "auto"
    ? runtime
    : env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN && !env.UNPAGED_PREFER_AGY_CLI
      ? "antigravity-desktop"
      : "claude";
}

/**
 * Selects the execution backend (`claude`, `agy`, or `antigravity-desktop`) and
 * builds a two-stage `runWorker(ctx)` callback for `runAutoArchitectureSync`.
 */
export function createTwoStageWorker({
  runtime = "auto",
  homeDir = homedir(),
  claudeModelStage1 = "haiku",
  claudeModelStage2 = null,
  agyModelStage1 = null,
  agyModelStage2 = null,
  desktopConfig = {},
  execFn = defaultSpawnCli,
  fetchFn = fetch,
  readTranscriptFn = readLastAssistantResponseFromTranscript,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  env = process.env,
} = {}) {
  const chosenRuntime = resolveWorkerRuntime(runtime, env);
  const desktopPromptLimits = chosenRuntime === "antigravity-desktop"
    ? {
        maxPatchChars: DESKTOP_MAX_PATCH_PREVIEW_CHARS,
        maxDiffStatChars: 2_500,
        maxFilesChars: 2_500,
        maxCommitsChars: 2_500,
      }
    : {};

  async function invokeStage({ stage, prompt, documentId, worktreePath, title, signal }) {
    const chosen = chosenRuntime;

    if (chosen === "claude") {
      return runClaudeHeadless({
        stage,
        prompt,
        documentId,
        worktreePath,
        model: stage === "stage1" ? claudeModelStage1 : claudeModelStage2,
        homeDir,
        execFn,
        signal,
        env,
      });
    }
    if (chosen === "agy") {
      return runAgyHeadless({
        stage,
        prompt,
        documentId,
        worktreePath,
        model: stage === "stage1" ? agyModelStage1 : agyModelStage2,
        homeDir,
        execFn,
        signal,
        env,
      });
    }
    if (chosen === "antigravity-desktop") {
      const desktopRes = await runAntigravityDesktopConversation({
        stage,
        prompt,
        documentId,
        worktreePath,
        title,
        lsAddress: desktopConfig.lsAddress ?? env.ANTIGRAVITY_LS_ADDRESS ?? "",
        csrfToken: desktopConfig.csrfToken ?? env.ANTIGRAVITY_CSRF_TOKEN ?? "",
        projectId: desktopConfig.projectId ?? env.ANTIGRAVITY_PROJECT_ID ?? "",
        appDataDir: desktopConfig.appDataDir ?? env.ANTIGRAVITY_APP_DATA_DIR ?? "",
        homeDir,
        fetchFn,
        readTranscriptFn,
        sleepFn,
        now,
        signal,
      });
      if (!desktopRes.ok && /ConversationService unavailable/i.test(desktopRes.error?.message || "")) {
        return runAgyHeadless({
          stage,
          prompt,
          documentId,
          worktreePath,
          model: stage === "stage1" ? agyModelStage1 : agyModelStage2,
          homeDir,
          execFn,
          signal,
          env,
        });
      }
      return desktopRes;
    }
    return {
      ok: false,
      error: makeTaggedError(`Unsupported background worker runtime: ${chosen}`, { source: "worker_cli" }),
    };
  }

  return async function runTwoStageWorker(ctx) {
    const nowMs = now();
    const today = localTodayIso(nowMs);
    const nowIso = new Date(nowMs).toISOString();
    const repoTitle = ctx.pointer?.title || basename(ctx.repoRoot || "repository");
    let activeStrategy = ctx.strategy;
    let activeDiff = ctx.diff;
    let stage1Reason = "";

    async function isOptedOut() {
      if (typeof ctx.isOptedIn === "function" && !(await ctx.isOptedIn())) return true;
      return false;
    }

    const stoppedOutcome = {
      outcome: "stopped",
      summary: "Stopped · Auto-update turned off",
    };

    if (await isOptedOut()) {
      return stoppedOutcome;
    }

    // When no local baseCommit was cached yet and live canvas wasn't pre-fetched,
    // use lightweight Stage 1 to inspect the canvas commit note first before
    // deciding whether a diff or whole-canvas Stage 2 is even needed.
    if (activeStrategy === "stage1_discover") {
      const discoverPrompt = buildStage1Prompt({
        documentId: ctx.documentId,
        worktreePath: ctx.worktreePath,
        defaultBranch: ctx.defaultBranch || "main",
        shortTargetCommit: ctx.shortTargetCommit,
        today,
        nowIso,
        machineId: ctx.machineId || null,
        mode: "discover",
        diff: activeDiff,
        skipPatterns: ctx.pointer?.skip || [],
        ...desktopPromptLimits,
      });
      const discoverRun = await invokeStage({
        stage: "stage1",
        prompt: discoverPrompt,
        documentId: ctx.documentId,
        worktreePath: ctx.worktreePath,
        title: `Auto-check · ${repoTitle}`,
        signal: ctx.signal,
      });
      if (!discoverRun.ok) {
        if (await isOptedOut()) return stoppedOutcome;
        return { error: discoverRun.error };
      }
      if (await isOptedOut()) return stoppedOutcome;
      const parsedDiscover = parseStage1Result(discoverRun.raw, {
        fallbackCommit: ctx.shortTargetCommit,
        fallbackDay: today,
      });
      if (!parsedDiscover) {
        return { error: makeTaggedError("Stage 1 discovery worker returned malformed result", { source: "worker_cli" }) };
      }
      if (parsedDiscover.verdict === "error") {
        return { error: errorFromStructuredVerdict(parsedDiscover) };
      }
      if (parsedDiscover.verdict === "claimed_by_peer") {
        return {
          outcome: "peer_updating",
          summary: parsedDiscover.summary || "Another machine is currently updating this canvas · will re-check later",
          stageRan: "stage1",
        };
      }
      if (parsedDiscover.verdict === "already_synced") {
        return {
          outcome: "teammate_synced",
          summary: parsedDiscover.summary || `Already updated on canvas (${parsedDiscover.commit || ctx.shortTargetCommit}) · 0 edits`,
          verdict: {
            state: parsedDiscover.state,
            checkedAt: parsedDiscover.checkedAt,
            commit: parsedDiscover.commit,
            mergeBase: parsedDiscover.commit,
            behindSince: parsedDiscover.behindSince,
          },
          stageRan: "stage1",
        };
      }
      if (parsedDiscover.verdict === "discovered_base" && parsedDiscover.canvasCommit && typeof ctx.computeDiffFromBase === "function") {
        const computed = await ctx.computeDiffFromBase(parsedDiscover.canvasCommit, parsedDiscover.canvasMergeBase);
        if (computed.alreadyCovered || computed.strategyDecision.strategy === "already_current") {
          return {
            outcome: "teammate_synced",
            summary: `Already updated on canvas (${parsedDiscover.canvasCommit}) · 0 edits`,
            verdict: {
              state: parsedDiscover.state,
              checkedAt: parsedDiscover.checkedAt || today,
              commit: parsedDiscover.canvasCommit,
              mergeBase: parsedDiscover.canvasMergeBase || parsedDiscover.canvasCommit,
              behindSince: parsedDiscover.behindSince,
            },
            stageRan: "stage1",
          };
        }
        if (computed.strategyDecision.strategy === "skip_trivial") {
          return {
            outcome: "skipped_trivial",
            summary: `Changed only skipped files (${ctx.shortTargetCommit})`,
            verdict: {
              state: parsedDiscover.state,
              checkedAt: today,
              commit: ctx.shortTargetCommit,
              mergeBase: ctx.shortTargetCommit,
              behindSince: parsedDiscover.behindSince,
            },
            stageRan: "stage1",
          };
        }
        activeDiff = computed.diff;
        activeStrategy = computed.strategyDecision.strategy;
      } else {
        // Missing date note or unresolved base -> fall back to whole-canvas Stage 2.
        stage1Reason = parsedDiscover.reason || "Canvas has no prior compared commit note";
        activeStrategy = "stage2_full_fallback";
        if (await isOptedOut()) return stoppedOutcome;
        if (typeof ctx.updateStage === "function") {
          await ctx.updateStage("stage2");
        }
      }
    }

    if (activeStrategy === "stage1_diff") {
      if (await isOptedOut()) return stoppedOutcome;
      const s1Prompt = buildStage1Prompt({
        documentId: ctx.documentId,
        worktreePath: ctx.worktreePath,
        defaultBranch: ctx.defaultBranch || "main",
        shortTargetCommit: ctx.shortTargetCommit,
        today,
        nowIso,
        machineId: ctx.machineId || null,
        mode: "diff",
        diff: activeDiff,
        skipPatterns: ctx.pointer?.skip || [],
        ...desktopPromptLimits,
      });
      const s1Run = await invokeStage({
        stage: "stage1",
        prompt: s1Prompt,
        documentId: ctx.documentId,
        worktreePath: ctx.worktreePath,
        title: `Auto-check · ${repoTitle}`,
        signal: ctx.signal,
      });
      if (!s1Run.ok) {
        if (await isOptedOut()) return stoppedOutcome;
        return { error: s1Run.error };
      }
      if (await isOptedOut()) return stoppedOutcome;
      const parsed1 = parseStage1Result(s1Run.raw, {
        fallbackCommit: ctx.shortTargetCommit,
        fallbackDay: today,
      });
      if (!parsed1) {
        return { error: makeTaggedError("Stage 1 worker returned malformed triage result", { source: "worker_cli" }) };
      }
      if (parsed1.verdict === "error") {
        return { error: errorFromStructuredVerdict(parsed1) };
      }
      if (parsed1.verdict === "claimed_by_peer") {
        return {
          outcome: "peer_updating",
          summary: parsed1.summary || "Another machine is currently updating this canvas · will re-check later",
          stageRan: "stage1",
        };
      }

      if (parsed1.verdict === "already_synced") {
        return {
          outcome: "teammate_synced",
          summary: parsed1.summary || `Already updated on canvas (${parsed1.commit || ctx.shortTargetCommit}) · 0 edits`,
          verdict: {
            state: parsed1.state,
            checkedAt: parsed1.checkedAt,
            commit: parsed1.commit,
            mergeBase: parsed1.commit,
            behindSince: parsed1.behindSince,
          },
          stageRan: "stage1",
        };
      }

      if (parsed1.verdict === "holds") {
        return {
          outcome: "holds",
          summary: parsed1.summary || `Checked ${ctx.shortTargetCommit} — all architectural claims hold`,
          verdict: {
            state: parsed1.state,
            checkedAt: parsed1.checkedAt,
            commit: parsed1.commit || ctx.shortTargetCommit,
            mergeBase: parsed1.commit || ctx.shortTargetCommit,
            behindSince: parsed1.behindSince,
          },
          stageRan: "stage1",
        };
      }

      // verdict === "needs_update": re-check opt-in before escalating to Stage 2.
      if (await isOptedOut()) return stoppedOutcome;
      stage1Reason = parsed1.reason || parsed1.summary || "Architectural claims shifted";
      if (typeof ctx.updateStage === "function") {
        await ctx.updateStage("stage2");
      }
    }

    if (await isOptedOut()) return stoppedOutcome;
    const s2Mode = activeStrategy === "stage2_full_fallback" ? "whole_canvas" : "incremental";
    const s2Prompt = buildStage2Prompt({
      documentId: ctx.documentId,
      worktreePath: ctx.worktreePath,
      defaultBranch: ctx.defaultBranch || "main",
      shortTargetCommit: ctx.shortTargetCommit,
      today,
      nowIso,
      machineId: ctx.machineId || null,
      mode: s2Mode,
      diff: activeDiff,
      stage1Reason,
      skipPatterns: ctx.pointer?.skip || [],
      ...desktopPromptLimits,
    });

    const s2Run = await invokeStage({
      stage: "stage2",
      prompt: s2Prompt,
      documentId: ctx.documentId,
      worktreePath: ctx.worktreePath,
      title: `Auto-update · ${repoTitle}`,
      signal: ctx.signal,
    });
    if (!s2Run.ok) {
      if (await isOptedOut()) return stoppedOutcome;
      return { error: s2Run.error };
    }

    const parsed2 = parseStage2Result(s2Run.raw, {
      fallbackCommit: ctx.shortTargetCommit,
      fallbackDay: today,
    });
    if (!parsed2) {
      return { error: makeTaggedError("Stage 2 worker returned malformed update result", { source: "worker_cli" }) };
    }
    if (parsed2.verdict === "error") {
      return { error: errorFromStructuredVerdict(parsed2) };
    }
    if (parsed2.verdict === "claimed_by_peer") {
      return {
        outcome: "peer_updating",
        summary: parsed2.summary || "Another machine is currently updating this canvas · will re-check later",
        stageRan: "stage2",
      };
    }

    const outcome =
      parsed2.verdict === "already_synced"
        ? "teammate_synced"
        : parsed2.verdict === "holds"
          ? "holds"
          : "updated";

    const countsSummary =
      outcome === "updated"
        ? `Updated ${ctx.shortTargetCommit} · ${parsed2.rewrittenCount} rewritten, ${parsed2.addedCount} added${parsed2.redrawnCount ? `, ${parsed2.redrawnCount} redrawn` : ""}`
        : parsed2.summary || `Checked ${ctx.shortTargetCommit}`;

    return {
      outcome,
      summary: parsed2.summary || countsSummary,
      verdict: {
        state: parsed2.state,
        checkedAt: parsed2.checkedAt,
        commit: parsed2.commit || ctx.shortTargetCommit,
        mergeBase: parsed2.commit || ctx.shortTargetCommit,
        behindSince: parsed2.behindSince,
      },
      stats: {
        rewrittenCount: parsed2.rewrittenCount,
        addedCount: parsed2.addedCount,
        redrawnCount: parsed2.redrawnCount,
        visualPasses: parsed2.visualPasses,
      },
      stageRan: "stage2",
    };
  };
}
