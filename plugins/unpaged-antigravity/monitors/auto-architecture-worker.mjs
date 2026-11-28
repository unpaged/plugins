// Locked-down two-stage background runners for Claude Code (`claude -p`),
// Antigravity CLI (`agy -p`), and Antigravity Desktop (`ConversationService`
// with automatic archival + PreToolUse session lock-down).
// Every runner executes strictly against the clean default-branch checkout and
// never injects turns into the engineer's active coding conversation.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { localTodayIso } from "./auto-architecture-core.mjs";
import {
  registerLockedSession,
  unregisterLockedSession,
} from "./auto-architecture-store.mjs";
import {
  buildAgyWorkerArgs,
  buildClaudeWorkerArgs,
  buildStage1Prompt,
  buildStage2Prompt,
  parseStage1Result,
  parseStage2Result,
} from "./auto-architecture-worker-core.mjs";

const STAGE1_TIMEOUT_MS = 5 * 60 * 1000;
const STAGE2_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_CLI_BUFFER = 16 * 1024 * 1024;
const DESKTOP_POLL_INTERVAL_MS = 2_000;

function defaultExecFile(file, args, options) {
  return new Promise((resolvePromise) => {
    execFile(file, args, { encoding: "utf8", maxBuffer: MAX_CLI_BUFFER, ...options }, (error, stdout, stderr) => {
      if (error) {
        resolvePromise({
          ok: false,
          code: error.code === "ENOENT" ? "ENOENT" : typeof error.code === "number" ? error.code : 1,
          timedOut: Boolean(error.killed),
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : error.message || "",
        });
        return;
      }
      resolvePromise({
        ok: true,
        code: 0,
        timedOut: false,
        stdout: typeof stdout === "string" ? stdout : "",
        stderr: typeof stderr === "string" ? stderr : "",
      });
    });
  });
}

function extractCliFailureMessage(res, binaryName) {
  if (res.code === "ENOENT") {
    return `${binaryName} CLI not found (ENOENT: runner unavailable)`;
  }
  if (res.timedOut) {
    return `${binaryName} background worker timed out`;
  }
  const stdoutTrim = (res.stdout || "").trim();
  if (stdoutTrim) {
    try {
      const parsed = JSON.parse(stdoutTrim);
      if (parsed?.error) return String(parsed.error);
      if (parsed?.is_error && parsed?.result) return String(parsed.result);
    } catch {
      // Fall through to stderr/stdout snippet.
    }
  }
  return (res.stderr || stdoutTrim || `${binaryName} exited with code ${res.code}`).slice(0, 400);
}

/**
 * Runs a locked-down headless Claude Code worker (`claude -p --restricted ...`)
 * pointed strictly at `worktreePath` with zero shell or local-edit tools.
 */
export async function runClaudeHeadless({
  stage = "stage1",
  prompt,
  worktreePath,
  model = null,
  timeoutMs = stage === "stage2" ? STAGE2_TIMEOUT_MS : STAGE1_TIMEOUT_MS,
  claudeBin = process.env.UNPAGED_CLAUDE_BIN || "claude",
  execFn = defaultExecFile,
  env = process.env,
} = {}) {
  const args = buildClaudeWorkerArgs({ stage, prompt, model });
  const res = await execFn(claudeBin, args, {
    cwd: worktreePath,
    timeout: timeoutMs,
    env: { ...env, UNPAGED_AUTO_ARCH_WORKER: "1" },
  });
  if (!res.ok) {
    return { ok: false, error: new Error(extractCliFailureMessage(res, "claude")), raw: res.stdout };
  }
  // Check if Claude JSON envelope itself reports is_error.
  try {
    const envJson = JSON.parse((res.stdout || "").trim());
    if (envJson?.is_error) {
      return { ok: false, error: new Error(String(envJson.result || envJson.error || "claude worker error")), raw: res.stdout };
    }
  } catch {
    // Non-JSON text output handled by structured parser downstream.
  }
  return { ok: true, raw: res.stdout };
}

/**
 * Runs a locked-down headless Antigravity CLI worker (`agy -p --settings ...`)
 * with command(*), write_file(*), read_url(*), and execute_url(*) denied.
 */
export async function runAgyHeadless({
  stage = "stage1",
  prompt,
  worktreePath,
  model = null,
  timeoutMs = stage === "stage2" ? STAGE2_TIMEOUT_MS : STAGE1_TIMEOUT_MS,
  agyBin = process.env.UNPAGED_AGY_BIN || "agy",
  execFn = defaultExecFile,
  env = process.env,
} = {}) {
  const timeoutFlag = `${Math.max(1, Math.ceil(timeoutMs / 60_000))}m`;
  const args = buildAgyWorkerArgs({ stage, prompt, worktreePath, model, timeout: timeoutFlag });
  const res = await execFn(agyBin, args, {
    cwd: worktreePath,
    timeout: timeoutMs + 15_000,
    env: { ...env, UNPAGED_AUTO_ARCH_WORKER: "1" },
  });
  if (!res.ok) {
    return { ok: false, error: new Error(extractCliFailureMessage(res, "agy")), raw: res.stdout };
  }
  try {
    const envJson = JSON.parse((res.stdout || "").trim());
    if (envJson?.status && envJson.status !== "SUCCESS") {
      return {
        ok: false,
        error: new Error(String(envJson.error || `agy worker ended with status ${envJson.status}`)),
        raw: res.stdout,
      };
    }
  } catch {
    // Parsed downstream.
  }
  return { ok: true, raw: res.stdout };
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
    throw new Error(`ConversationService/${method} HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return text.trim() ? JSON.parse(text) : {};
}

async function defaultSendDesktopMessage(conversationId, message, { projectId = "", execFn = defaultExecFile, env = process.env } = {}) {
  const exe = env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  const file = exe || "agentapi";
  const isDirectAgentApi = !exe || basename(exe).toLowerCase().startsWith("agentapi");
  const args = isDirectAgentApi
    ? ["send-message", conversationId, message]
    : ["agentapi", "send-message", conversationId, message];
  const childEnv = { ...env };
  if (projectId) childEnv.ANTIGRAVITY_PROJECT_ID = projectId;
  const res = await execFn(file, args, { env: childEnv, timeout: 30_000 });
  if (!res.ok) {
    throw new Error(`agentapi send-message failed: ${res.stderr || res.stdout || res.code}`);
  }
  return res.stdout;
}

async function readLastAssistantResponseFromTranscript(conversationId, { appDataDir, homeDir = homedir() } = {}) {
  const baseDir = appDataDir || join(homeDir, ".gemini", "antigravity");
  const transcriptPath = join(baseDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
  try {
    const raw = await readFile(transcriptPath, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const entry = JSON.parse(lines[i]);
        const role = String(entry?.role || entry?.type || "").toLowerCase();
        if (role === "assistant" || role === "model") {
          const content =
            typeof entry.content === "string"
              ? entry.content
              : Array.isArray(entry.content)
                ? entry.content.map((p) => (typeof p === "string" ? p : p?.text || "")).join("\n")
                : typeof entry.text === "string"
                  ? entry.text
                  : "";
          if (content.trim()) return content;
        }
      } catch {
        // Ignore malformed transcript line.
      }
    }
  } catch {
    // Transcript may not be readable in all hosts; caller falls back cleanly.
  }
  return "";
}

/**
 * Runs a locked-down background conversation in the Antigravity Desktop App:
 * 1. Creates an idle conversation with no initial prompt.
 * 2. Registers its `conversationId` in `~/.unpaged/architecture/locked-sessions/`
 *    so the `PreToolUse` hook enforces read-only + single-canvas bounds with zero race.
 * 3. Sends the prompt via `agentapi send-message`.
 * 4. Polls `GetConversation` until `RUN_STATE_IDLE` (or timeout).
 * 5. In `finally`, auto-archives the conversation (`annotations.archived = true`)
 *    and removes the locked-session entry.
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
  fetchFn = fetch,
  sendMessageFn = defaultSendDesktopMessage,
  readTranscriptFn = readLastAssistantResponseFromTranscript,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  env = process.env,
} = {}) {
  if (!lsAddress || !csrfToken) {
    return { ok: false, error: new Error("Antigravity Desktop ConversationService unavailable (runner unavailable)") };
  }

  let conversationId = null;
  try {
    const createBody = {
      title: String(title || "Unpaged Architecture Auto-update").slice(0, 120),
      model: stage === "stage1" ? "flash" : "pro",
      tags: ["unpaged-auto-architecture"],
    };
    if (projectId) createBody.projectId = projectId;

    const created = await callConversationService({
      lsAddress,
      csrfToken,
      method: "CreateConversation",
      body: createBody,
      fetchFn,
    });
    conversationId = created?.conversation?.id || created?.id || null;
    if (!conversationId) {
      return { ok: false, error: new Error("CreateConversation returned no conversation id") };
    }

    // Register lock-down record BEFORE sending the prompt (zero PreToolUse race!).
    await registerLockedSession(
      conversationId,
      { documentId, worktreePath, stage, ttlMs: timeoutMs + 60_000 },
      { homeDir, now }
    );

    await sendMessageFn(conversationId, prompt, { projectId, env });
    const sendCompletedAt = now();

    const deadline = sendCompletedAt + timeoutMs;
    let sawRunning = false;
    let lastState = null;
    while (now() < deadline) {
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
        continue;
      }
      if (runState === "RUN_STATE_IDLE") {
        const transcriptText = await readTranscriptFn(conversationId, { appDataDir, homeDir });
        if (sawRunning || transcriptText.trim() || now() - sendCompletedAt >= idleGraceMs) {
          return {
            ok: true,
            conversationId,
            raw: transcriptText || String(lastState?.summary || ""),
          };
        }
      }
      if (runState === "RUN_STATE_CANCELLING") {
        return { ok: false, conversationId, error: new Error("Background architecture conversation was cancelled") };
      }
    }
    return { ok: false, conversationId, error: new Error("Background architecture conversation timed out") };
  } catch (err) {
    return { ok: false, conversationId, error: err instanceof Error ? err : new Error(String(err)) };
  } finally {
    if (conversationId) {
      await callConversationService({
        lsAddress,
        csrfToken,
        method: "UpdateConversation",
        body: { conversationId, annotations: { archived: true } },
        fetchFn,
      }).catch(() => {});
      await unregisterLockedSession(conversationId, { homeDir }).catch(() => {});
    }
  }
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
  execFn = defaultExecFile,
  fetchFn = fetch,
  sendMessageFn = defaultSendDesktopMessage,
  readTranscriptFn = readLastAssistantResponseFromTranscript,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  env = process.env,
} = {}) {
  async function invokeStage({ stage, prompt, documentId, worktreePath, title }) {
    const chosen =
      runtime !== "auto"
        ? runtime
        : env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN && !env.UNPAGED_PREFER_AGY_CLI
          ? "antigravity-desktop"
          : "claude";

    if (chosen === "claude") {
      return runClaudeHeadless({
        stage,
        prompt,
        worktreePath,
        model: stage === "stage1" ? claudeModelStage1 : claudeModelStage2,
        execFn,
        env,
      });
    }
    if (chosen === "agy") {
      return runAgyHeadless({
        stage,
        prompt,
        worktreePath,
        model: stage === "stage1" ? agyModelStage1 : agyModelStage2,
        execFn,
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
        sendMessageFn,
        readTranscriptFn,
        sleepFn,
        now,
        env,
      });
      if (!desktopRes.ok && /ConversationService unavailable/i.test(desktopRes.error?.message || "")) {
        return runAgyHeadless({
          stage,
          prompt,
          worktreePath,
          model: stage === "stage1" ? agyModelStage1 : agyModelStage2,
          execFn,
          env,
        });
      }
      return desktopRes;
    }
    return { ok: false, error: new Error(`Unsupported background worker runtime: ${chosen}`) };
  }

  return async function runTwoStageWorker(ctx) {
    const today = localTodayIso(now());
    const repoTitle = ctx.pointer?.title || basename(ctx.repoRoot || "repository");
    let stage1Reason = "";

    if (ctx.strategy === "stage1_diff") {
      const s1Prompt = buildStage1Prompt({
        documentId: ctx.documentId,
        worktreePath: ctx.worktreePath,
        defaultBranch: ctx.defaultBranch || "main",
        shortTargetCommit: ctx.shortTargetCommit,
        today,
        diff: ctx.diff,
        skipPatterns: ctx.pointer?.skip || [],
      });
      const s1Run = await invokeStage({
        stage: "stage1",
        prompt: s1Prompt,
        documentId: ctx.documentId,
        worktreePath: ctx.worktreePath,
        title: `Auto-check · ${repoTitle}`,
      });
      if (!s1Run.ok) {
        return { error: s1Run.error };
      }
      const parsed1 = parseStage1Result(s1Run.raw, {
        fallbackCommit: ctx.shortTargetCommit,
        fallbackDay: today,
      });
      if (!parsed1) {
        return { error: new Error("Stage 1 worker returned malformed triage result") };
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

      // verdict === "needs_update": escalate to Stage 2.
      stage1Reason = parsed1.reason || parsed1.summary || "Architectural claims shifted";
      if (typeof ctx.updateStage === "function") {
        await ctx.updateStage("stage2");
      }
    }

    const s2Mode = ctx.strategy === "stage2_full_fallback" ? "whole_canvas" : "incremental";
    const s2Prompt = buildStage2Prompt({
      documentId: ctx.documentId,
      worktreePath: ctx.worktreePath,
      defaultBranch: ctx.defaultBranch || "main",
      shortTargetCommit: ctx.shortTargetCommit,
      today,
      mode: s2Mode,
      diff: ctx.diff,
      stage1Reason,
      skipPatterns: ctx.pointer?.skip || [],
    });

    const s2Run = await invokeStage({
      stage: "stage2",
      prompt: s2Prompt,
      documentId: ctx.documentId,
      worktreePath: ctx.worktreePath,
      title: `Auto-update · ${repoTitle}`,
    });
    if (!s2Run.ok) {
      return { error: s2Run.error };
    }

    const parsed2 = parseStage2Result(s2Run.raw, {
      fallbackCommit: ctx.shortTargetCommit,
      fallbackDay: today,
    });
    if (!parsed2) {
      return { error: new Error("Stage 2 worker returned malformed update result") };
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
