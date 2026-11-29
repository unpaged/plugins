// Deterministic, non-interactive git operations and isolated temporary worktree
// lifecycle for hands-off automatic architecture sync.
// Security invariants:
// - Always executes git directly (never shell: true), resolves Windows
//   executables strictly from PATH/SystemRoot (never CWD), and sets
//   NoDefaultCurrentDirectoryInExePath on Windows.
// - Disables interactive credential and SSH prompts on every remote check.
// - Validates commit SHAs, branch names, and skip patterns before argv use.
// - Creates temporary checkouts strictly outside the user's repository in a
//   mode-0700 directory with core.hooksPath pointed at an empty directory.

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, win32 as win32Path } from "node:path";
import {
  MAX_PATCH_PREVIEW_CHARS,
  WORKTREE_MAX_AGE_MS,
  filterChangedFiles,
  filterSkipPatterns,
  validBranchName,
  validCommit,
} from "./auto-architecture-core.mjs";
import {
  isProcessAlive,
  sharedArchitecturePaths,
  writeAtomicPrivateJson,
} from "./auto-architecture-store.mjs";

const DEFAULT_GIT_TIMEOUT_MS = 15_000;
export const DEFAULT_FETCH_TIMEOUT_MS = 3 * 60 * 1000;
const WORKTREE_ADD_TIMEOUT_MS = 60_000;
const DEFAULT_GIT_MAX_BUFFER = 8 * 1024 * 1024;
const DEFAULT_SSH_NON_INTERACTIVE = "ssh -o BatchMode=yes -o ConnectTimeout=10";
const CORE_SSH_CACHE_TTL_MS = 30_000;
const CORE_SSH_CACHE_MAX = 64;
const DEFAULT_WIN32_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const EXIT_GRACE_MS = 250;
const coreSshCommandCache = new Map();
const coreSshInFlight = new Map();
const win32GitPathCache = new Map();

export function getEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== "object") return "";
  if (typeof env[key] === "string") return env[key];
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && typeof v === "string") {
      return v;
    }
  }
  return "";
}

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isBatchExtension(filePath) {
  return /\.(?:cmd|bat)$/i.test(String(filePath || "").trim());
}

/**
 * Sets `NoDefaultCurrentDirectoryInExePath=1` on Windows so neither libuv's
 * bare-name lookup nor `cmd.exe` searches the current working directory before
 * `PATH`. Inherited by child processes.
 */
export function hardenWindowsCurrentDirectoryLookup({
  env = process.env,
  platform = process.platform,
} = {}) {
  if (platform === "win32" && env && typeof env === "object") {
    env.NoDefaultCurrentDirectoryInExePath = "1";
  }
  return env;
}

/**
 * Returns a shallow env copy carrying `NoDefaultCurrentDirectoryInExePath=1`
 * on Windows so child spawns and `cmd.exe` shims never execute binaries from
 * the repository checkout or temp worktree.
 */
export function withSafeWindowsSpawnEnv(baseEnv = process.env, { platform = process.platform } = {}) {
  const env = baseEnv && typeof baseEnv === "object" ? { ...baseEnv } : {};
  if (platform === "win32") {
    env.NoDefaultCurrentDirectoryInExePath = "1";
  }
  return env;
}

/**
 * Resolves a command on Windows strictly from `PATH` + `PATHEXT` (or explicit
 * path), NEVER from the current working directory. Returns `{ file, isBatch,
 * found, isBareName }` so callers can route `.cmd`/`.bat` shims safely and
 * refuse missing bare commands without falling back to CWD lookup.
 */
export function resolveWindowsExecutable(
  file,
  env = process.env,
  { platform = process.platform, isFileFn = isRegularFile } = {}
) {
  if (platform !== "win32" || typeof file !== "string" || !file.trim()) {
    return { file, isBatch: false, found: true, isBareName: false };
  }
  const raw = file.trim();
  const pathextRaw = getEnvCaseInsensitive(env, "PATHEXT") || DEFAULT_WIN32_PATHEXT;
  const pathext = pathextRaw
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean)
    .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`).toLowerCase());
  const effectivePathext = pathext.length > 0 ? pathext : [".com", ".exe", ".bat", ".cmd"];
  const lowerRaw = raw.toLowerCase();
  const hasKnownExt = effectivePathext.some((ext) => lowerRaw.endsWith(ext));

  if (/[\\/]/.test(raw) || /^[A-Za-z]:/.test(raw)) {
    if (hasKnownExt) {
      return { file: raw, isBatch: isBatchExtension(raw), found: isFileFn(raw), isBareName: false };
    }
    if (isFileFn(raw)) {
      return { file: raw, isBatch: isBatchExtension(raw), found: true, isBareName: false };
    }
    for (const ext of effectivePathext) {
      const candidate = `${raw}${ext}`;
      if (isFileFn(candidate)) {
        return { file: candidate, isBatch: isBatchExtension(candidate), found: true, isBareName: false };
      }
    }
    return { file: raw, isBatch: isBatchExtension(raw), found: false, isBareName: false };
  }

  const pathRaw = getEnvCaseInsensitive(env, "PATH");
  const pathDirs = pathRaw
    .split(";")
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  const suffixes = hasKnownExt ? [""] : effectivePathext;
  for (const dir of pathDirs) {
    for (const ext of suffixes) {
      const candidate = win32Path.join(dir, `${raw}${ext}`);
      if (isFileFn(candidate)) {
        return { file: candidate, isBatch: isBatchExtension(candidate), found: true, isBareName: true };
      }
    }
  }

  return { file: raw, isBatch: isBatchExtension(raw), found: false, isBareName: true };
}

/**
 * Resolves `git` to an absolute path on Windows using `PATH` + `PATHEXT` (never
 * CWD). Returns `null` when `git` is not found on `PATH` on Windows so callers
 * fail with `ENOENT` instead of spawning a bare `git` from the checkout.
 */
export function resolveGitExecutable(
  env = process.env,
  { platform = process.platform, isFileFn = isRegularFile } = {}
) {
  if (platform !== "win32") return "git";
  const cacheable = isFileFn === isRegularFile;
  const cacheKey = cacheable
    ? `${getEnvCaseInsensitive(env, "PATH")}\0${getEnvCaseInsensitive(env, "PATHEXT")}`
    : "";
  if (cacheable && win32GitPathCache.has(cacheKey)) {
    const cached = win32GitPathCache.get(cacheKey);
    if (cached && isRegularFile(cached)) return cached;
    win32GitPathCache.delete(cacheKey);
  }
  const resolved = resolveWindowsExecutable("git", env, { platform, isFileFn });
  if (!resolved.found) return null;
  if (cacheable) {
    if (win32GitPathCache.size >= 16) win32GitPathCache.clear();
    win32GitPathCache.set(cacheKey, resolved.file);
  }
  return resolved.file;
}

/**
 * Resolves `taskkill.exe` on Windows, preferring `%SystemRoot%\System32\taskkill.exe`
 * so a repository checkout or poisoned `PATH` can never hijack tree termination.
 */
export function resolveTaskkillPath(
  env = process.env,
  { platform = process.platform, isFileFn = isRegularFile } = {}
) {
  if (platform !== "win32") return "taskkill";
  const systemRoot =
    getEnvCaseInsensitive(env, "SystemRoot") ||
    getEnvCaseInsensitive(env, "windir") ||
    "C:\\Windows";
  const systemTaskkill = win32Path.join(systemRoot, "System32", "taskkill.exe");
  if (isFileFn(systemTaskkill)) {
    return systemTaskkill;
  }
  const onPath = resolveWindowsExecutable("taskkill", env, { platform, isFileFn });
  if (onPath.found) {
    return onPath.file;
  }
  return systemTaskkill;
}

function isSshExecutable(command) {
  const trimmed = typeof command === "string" ? command.trim() : "";
  if (!trimmed) return false;
  const quoted = trimmed.match(/^"([^"]+)"|^'([^']+)'/);
  const exe = quoted ? (quoted[1] ?? quoted[2]) : trimmed.split(/\s+/)[0];
  return /(?:^|[\\/])ssh(?:\.exe)?$/i.test(exe);
}

/**
 * Builds a non-interactive git environment while preserving Git's own SSH
 * precedence (`GIT_SSH_COMMAND` > `core.sshCommand` > `GIT_SSH` > default
 * `ssh`). Only appends `-o BatchMode=yes` when the resolved executable is
 * OpenSSH (`ssh`, an absolute path to `ssh`, or `ssh.exe`), and never sets
 * `GIT_SSH_COMMAND` over a custom `core.sshCommand` script or `GIT_SSH`.
 */
export function nonInteractiveGitEnv(
  baseEnv = process.env,
  { coreSshCommand = null, platform = process.platform } = {}
) {
  const env = withSafeWindowsSpawnEnv(baseEnv, { platform });
  env.GIT_TERMINAL_PROMPT = "0";
  env.GCM_INTERACTIVE = "never";
  env.GIT_ASKPASS = "";
  env.SSH_ASKPASS = "";

  const existingCmd = typeof env.GIT_SSH_COMMAND === "string" ? env.GIT_SSH_COMMAND.trim() : "";
  const repoCoreCmd = typeof coreSshCommand === "string" ? coreSshCommand.trim() : "";
  const existingGitSsh = typeof env.GIT_SSH === "string" ? env.GIT_SSH.trim() : "";

  if (existingCmd) {
    if (isSshExecutable(existingCmd) && !/\bBatchMode=yes\b/i.test(existingCmd)) {
      env.GIT_SSH_COMMAND = `${existingCmd} -o BatchMode=yes`;
    }
  } else if (repoCoreCmd) {
    if (isSshExecutable(repoCoreCmd) && !/\bBatchMode=yes\b/i.test(repoCoreCmd)) {
      env.GIT_SSH_COMMAND = `${repoCoreCmd} -o BatchMode=yes`;
    }
  } else if (existingGitSsh) {
    // Respect GIT_SSH (e.g. plink.exe / custom wrapper) without overriding it.
  } else {
    env.GIT_SSH_COMMAND = DEFAULT_SSH_NON_INTERACTIVE;
  }
  return env;
}

const GIT_KILL_ESCALATION_MS = 1_500;

function killGitTree(child, sig = "SIGTERM", { env = process.env, platform = process.platform } = {}) {
  if (!child || !child.pid) return;
  if (platform === "win32") {
    const taskkillBin = resolveTaskkillPath(env, { platform });
    execFile(
      taskkillBin,
      ["/PID", String(child.pid), "/T", "/F"],
      {
        cwd: tmpdir(),
        env: withSafeWindowsSpawnEnv(env, { platform }),
        windowsHide: true,
      },
      () => {
        try {
          child.kill();
        } catch {
          // Already exited.
        }
      }
    );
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

export function buildGitSpawnSpec(
  repoRoot,
  args,
  { env = process.env, platform = process.platform, isFileFn = isRegularFile, neutralCwd = tmpdir() } = {}
) {
  const safeEnv = withSafeWindowsSpawnEnv(env, { platform });
  const command = resolveGitExecutable(safeEnv, { platform, isFileFn });
  return {
    command,
    args: ["-C", repoRoot, ...args],
    options: {
      cwd: neutralCwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: platform !== "win32",
      windowsHide: true,
      env: safeEnv,
    },
  };
}

function execGitRaw(
  repoRoot,
  args,
  {
    timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
    maxBuffer = DEFAULT_GIT_MAX_BUFFER,
    env = process.env,
  } = {}
) {
  return new Promise((resolvePromise) => {
    const spec = buildGitSpawnSpec(repoRoot, args, { env });
    if (!spec.command) {
      resolvePromise({
        ok: false,
        code: "ENOENT",
        timedOut: false,
        stdout: "",
        stderr: "git executable not found on PATH",
      });
      return;
    }

    let settled = false;
    let timedOut = false;
    let maxBufferExceeded = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timeoutTimer = null;
    let killTimer = null;
    let exitGraceTimer = null;

    const child = spawn(spec.command, spec.args, spec.options);

    function terminate(reason) {
      if (reason === "timeout") timedOut = true;
      if (reason === "maxBuffer") maxBufferExceeded = true;
      killGitTree(child, "SIGTERM", { env: spec.options.env });
      if (!killTimer && process.platform !== "win32") {
        killTimer = setTimeout(() => killGitTree(child, "SIGKILL", { env: spec.options.env }), GIT_KILL_ESCALATION_MS);
        if (typeof killTimer.unref === "function") killTimer.unref();
      }
    }

    function decodeChunks(chunks) {
      return chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : "";
    }

    function finish(result) {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      resolvePromise(result);
    }

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => terminate("timeout"), timeoutMs);
      if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();
    }

    child.on("exit", (code, sig) => {
      if (!timedOut && !maxBufferExceeded) return;
      if (exitGraceTimer) return;
      exitGraceTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        const stdout = decodeChunks(stdoutChunks);
        const stderr = decodeChunks(stderrChunks);
        finish({
          ok: false,
          code: timedOut ? "ETIMEDOUT" : code ?? (sig ? 1 : 1),
          timedOut,
          stdout,
          stderr: stderr || (timedOut ? `git timed out after ${timeoutMs}ms` : maxBufferExceeded ? "git output exceeded maxBuffer" : ""),
        });
      }, EXIT_GRACE_MS);
      if (typeof exitGraceTimer.unref === "function") exitGraceTimer.unref();
    });

    child.stdout?.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > maxBuffer) {
        terminate("maxBuffer");
        return;
      }
      stdoutChunks.push(buf);
    });

    child.stderr?.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrBytes += buf.length;
      if (stderrBytes > maxBuffer) {
        terminate("maxBuffer");
        return;
      }
      stderrChunks.push(buf);
    });

    child.on("error", (error) => {
      const stdout = decodeChunks(stdoutChunks);
      const stderr = decodeChunks(stderrChunks);
      finish({
        ok: false,
        code: typeof error.code === "number" ? error.code : 1,
        timedOut,
        stdout,
        stderr: stderr || error.message || "",
      });
    });

    child.on("close", (code, signal) => {
      const stdout = decodeChunks(stdoutChunks);
      const stderr = decodeChunks(stderrChunks);
      const ok = !timedOut && !maxBufferExceeded && code === 0 && !signal;
      finish({
        ok,
        code: typeof code === "number" ? code : 1,
        timedOut,
        stdout,
        stderr: maxBufferExceeded && !stderr ? "maxBuffer exceeded" : stderr,
      });
    });
  });
}

async function readGitConfigMtimeMs(repoRoot) {
  try {
    const st = await stat(join(repoRoot, ".git", "config"));
    return st.mtimeMs;
  } catch {
    return null;
  }
}

async function resolveCoreSshCommand(repoRoot, { env = process.env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const cleanRoot = resolve(String(repoRoot || ""));
  const configMtimeMs = await readGitConfigMtimeMs(cleanRoot);
  const cacheKey = `${cleanRoot}\0${env.HOME || ""}\0${env.GIT_CONFIG_GLOBAL || ""}\0${configMtimeMs ?? ""}`;
  const nowMs = Date.now();
  const cached = coreSshCommandCache.get(cacheKey);
  if (cached && nowMs - cached.at < CORE_SSH_CACHE_TTL_MS) {
    return cached.value;
  }
  const existingFlight = coreSshInFlight.get(cacheKey);
  if (existingFlight) return existingFlight;

  const lookup = execGitRaw(repoRoot, ["config", "--get", "core.sshCommand"], {
    env: nonInteractiveGitEnv(env),
    timeoutMs: Math.min(timeoutMs, 5_000),
    maxBuffer: 64 * 1024,
  })
    .then((cfg) => {
      const value = cfg.ok && cfg.stdout.trim() ? cfg.stdout.trim() : null;
      if (coreSshCommandCache.size >= CORE_SSH_CACHE_MAX) {
        const oldestKey = coreSshCommandCache.keys().next().value;
        if (oldestKey !== undefined) coreSshCommandCache.delete(oldestKey);
      }
      coreSshCommandCache.set(cacheKey, { value, at: Date.now() });
      return value;
    })
    .finally(() => {
      coreSshInFlight.delete(cacheKey);
    });
  coreSshInFlight.set(cacheKey, lookup);
  return lookup;
}

export async function runGit(
  repoRoot,
  args,
  {
    timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
    maxBuffer = DEFAULT_GIT_MAX_BUFFER,
    env = process.env,
  } = {}
) {
  // Read `core.sshCommand` for every git command whenever `GIT_SSH_COMMAND` is
  // unset: in blobless partial clones (`--filter=blob:none`), `git diff` and
  // `git worktree add` also download missing blobs over the repository's SSH
  // transport. Cached per repoRoot + config mtime so a check pays at most once.
  let coreSshCommand = null;
  if (!(typeof env.GIT_SSH_COMMAND === "string" && env.GIT_SSH_COMMAND.trim())) {
    coreSshCommand = await resolveCoreSshCommand(repoRoot, { env, timeoutMs });
  }
  return execGitRaw(repoRoot, args, {
    env: nonInteractiveGitEnv(env, { coreSshCommand }),
    timeoutMs,
    maxBuffer,
  });
}

function parseRemoteHeadSymref(stdout) {
  if (typeof stdout !== "string" || !stdout.trim()) return null;
  let branchName = null;
  let hasHeadCommit = false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const symMatch = line.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD$/);
    if (symMatch) {
      branchName = validBranchName(symMatch[1]);
      continue;
    }
    if (/^[0-9a-f]{40,64}\s+HEAD$/i.test(line)) {
      hasHeadCommit = true;
    }
  }
  return branchName && hasHeadCommit ? branchName : null;
}

export async function resolveDefaultBranch(
  repoRoot,
  { gitRunner = runGit, allowRemote = true, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}
) {
  const hasOrigin = (await gitRunner(repoRoot, ["remote", "get-url", "origin"])).ok;
  const originHead = await gitRunner(repoRoot, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (originHead.ok) {
    const rawRef = originHead.stdout.trim();
    const prefix = "refs/remotes/origin/";
    if (rawRef.startsWith(prefix)) {
      const branchName = validBranchName(rawRef.slice(prefix.length));
      if (branchName) {
        return {
          hasOrigin,
          remoteName: "origin",
          branchName,
          remoteRef: `refs/remotes/origin/${branchName}`,
          localRef: `refs/heads/${branchName}`,
          targetRef: `refs/remotes/origin/${branchName}`,
        };
      }
    }
  }

  for (const candidate of ["main", "master", "trunk"]) {
    if (hasOrigin) {
      const remoteRef = `refs/remotes/origin/${candidate}`;
      if ((await gitRunner(repoRoot, ["rev-parse", "--verify", "--quiet", remoteRef])).ok) {
        return {
          hasOrigin: true,
          remoteName: "origin",
          branchName: candidate,
          remoteRef,
          localRef: `refs/heads/${candidate}`,
          targetRef: remoteRef,
        };
      }
    }
    const localRef = `refs/heads/${candidate}`;
    if ((await gitRunner(repoRoot, ["rev-parse", "--verify", "--quiet", localRef])).ok) {
      return {
        hasOrigin,
        remoteName: hasOrigin ? "origin" : null,
        branchName: candidate,
        remoteRef: hasOrigin ? `refs/remotes/origin/${candidate}` : null,
        localRef,
        targetRef: localRef,
      };
    }
  }

  // With `origin` but no local `origin/HEAD` (e.g. locally initialized repos with
  // a non-standard default branch such as `develop`), ask the remote directly
  // using the non-interactive env + timeout rather than guessing HEAD.
  if (hasOrigin && allowRemote) {
    const lsRemote = await gitRunner(repoRoot, ["ls-remote", "--symref", "origin", "HEAD"], { timeoutMs });
    const remoteBranch = lsRemote.ok ? parseRemoteHeadSymref(lsRemote.stdout) : null;
    if (remoteBranch) {
      const remoteRef = `refs/remotes/origin/${remoteBranch}`;
      return {
        hasOrigin: true,
        remoteName: "origin",
        branchName: remoteBranch,
        remoteRef,
        localRef: `refs/heads/${remoteBranch}`,
        targetRef: remoteRef,
      };
    }
  }

  // Without `origin`, only treat a non-standard branch as the default branch
  // when it is the repository's sole local branch. Never fall back to whatever
  // feature branch happens to be checked out.
  if (!hasOrigin) {
    const refsRes = await gitRunner(repoRoot, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
    if (refsRes.ok) {
      const branches = refsRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (branches.length === 1) {
        const soleBranch = validBranchName(branches[0]);
        if (soleBranch) {
          return {
            hasOrigin: false,
            remoteName: null,
            branchName: soleBranch,
            remoteRef: null,
            localRef: `refs/heads/${soleBranch}`,
            targetRef: `refs/heads/${soleBranch}`,
          };
        }
      }
    }
  }

  return null;
}

/**
 * Performs a quiet, non-interactive fetch of the default branch so merges on
 * GitHub are seen even before the engineer pulls locally. Never prompts for
 * credentials or SSH passphrases; skips silently when offline or unauthenticated.
 */
export async function quietRemoteFetch(
  repoRoot,
  {
    gitRunner = runGit,
    timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
    fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    skipRemote = false,
  } = {}
) {
  let info = await resolveDefaultBranch(repoRoot, {
    gitRunner,
    allowRemote: !skipRemote,
    timeoutMs,
  });
  let fetched = false;
  let offlineOrAuthSkipped = false;
  let fetchTimedOut = false;

  if (!skipRemote && info?.hasOrigin && info.branchName) {
    const refspec = `+refs/heads/${info.branchName}:refs/remotes/origin/${info.branchName}`;
    // Use --no-recurse-submodules so background checks contact only `origin`
    // (never submodule remotes), --no-write-fetch-head (Git 2.29+) so they
    // never overwrite the engineer's .git/FETCH_HEAD, and a dedicated multi-
    // minute timeout so slow links or large packs finish instead of leaking
    // tmp_pack_* files every tick. Fall back once without --no-write-fetch-head
    // on Git < 2.29 (exit 129).
    let fetchRes = await gitRunner(
      repoRoot,
      ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "origin", refspec],
      { timeoutMs: fetchTimeoutMs }
    );
    if (
      !fetchRes.ok &&
      !fetchRes.timedOut &&
      (fetchRes.code === 129 || /unknown option|no-write-fetch-head/i.test(fetchRes.stderr || ""))
    ) {
      fetchRes = await gitRunner(
        repoRoot,
        ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "origin", refspec],
        { timeoutMs: fetchTimeoutMs }
      );
    }
    if (fetchRes.ok) {
      fetched = true;
      // Refresh resolution in case origin/HEAD or origin/<branch> just appeared.
      const refreshed = await resolveDefaultBranch(repoRoot, {
        gitRunner,
        allowRemote: false,
        timeoutMs,
      });
      if (refreshed) info = refreshed;
    } else {
      offlineOrAuthSkipped = true;
      if (fetchRes.timedOut) {
        fetchTimedOut = true;
      }
    }
  }

  if (!info) {
    return {
      ok: false,
      fetched,
      offlineOrAuthSkipped,
      fetchTimedOut,
      branchName: null,
      targetRef: null,
      targetCommit: null,
      shortTargetCommit: null,
    };
  }

  // Prefer the remote tracking ref if present and newer/valid, else local ref.
  let chosenRef = info.targetRef;
  let fullRev = await gitRunner(repoRoot, ["rev-parse", "--verify", "--quiet", `${chosenRef}^{commit}`]);
  if (!fullRev.ok && info.localRef && info.localRef !== chosenRef) {
    chosenRef = info.localRef;
    fullRev = await gitRunner(repoRoot, ["rev-parse", "--verify", "--quiet", `${chosenRef}^{commit}`]);
  }
  // If local default branch has commits ahead of origin/<branch> (e.g. local-only repo or unpushed commit on main),
  // prefer whichever is a descendant when both exist and remote was not ahead.
  if (fullRev.ok && info.remoteRef && info.localRef && chosenRef === info.remoteRef) {
    const localRev = await gitRunner(repoRoot, ["rev-parse", "--verify", "--quiet", `${info.localRef}^{commit}`]);
    if (localRev.ok) {
      const remoteSha = validCommit(fullRev.stdout.trim());
      const localSha = validCommit(localRev.stdout.trim());
      if (remoteSha && localSha && remoteSha !== localSha && offlineOrAuthSkipped) {
        const remoteIsAncestorOfLocal = await isCommitAncestor(repoRoot, remoteSha, localSha, { gitRunner });
        if (remoteIsAncestorOfLocal) {
          chosenRef = info.localRef;
          fullRev = localRev;
        }
      }
    }
  }

  const targetCommit = fullRev.ok ? validCommit(fullRev.stdout.trim()) : null;
  if (!targetCommit) {
    return {
      ok: false,
      fetched,
      offlineOrAuthSkipped,
      fetchTimedOut,
      branchName: info.branchName,
      targetRef: chosenRef,
      targetCommit: null,
      shortTargetCommit: null,
    };
  }
  const shortRev = await gitRunner(repoRoot, ["rev-parse", "--short", targetCommit]);
  const shortTargetCommit = shortRev.ok ? validCommit(shortRev.stdout.trim()) ?? targetCommit.slice(0, 7) : targetCommit.slice(0, 7);

  return {
    ok: true,
    fetched,
    offlineOrAuthSkipped,
    fetchTimedOut,
    branchName: info.branchName,
    targetRef: chosenRef,
    targetCommit,
    shortTargetCommit,
  };
}

export async function isCommitAncestor(repoRoot, ancestor, descendant, { gitRunner = runGit } = {}) {
  const cleanA = validCommit(ancestor);
  const cleanB = validCommit(descendant);
  if (!cleanA || !cleanB) return false;
  const res = await gitRunner(repoRoot, ["merge-base", "--is-ancestor", cleanA, cleanB]);
  return res.ok;
}

export async function resolveFullCommit(repoRoot, commitish, { gitRunner = runGit } = {}) {
  const clean = validCommit(commitish);
  if (!clean) return null;
  const res = await gitRunner(repoRoot, ["rev-parse", "--verify", "--quiet", `${clean}^{commit}`]);
  return res.ok ? validCommit(res.stdout.trim()) : null;
}

/**
 * Resolves `commitish` against the repository's default branch ref to compute
 * its true merge base (`git merge-base <commit> <defaultRef>`) and whether the
 * commit itself already sits on the default branch. Preserves incremental diffs
 * when a canvas is drawn or compared on a feature branch that is later
 * squash-merged or rebased onto `main`.
 */
export async function resolveMergeBaseWithDefault(repoRoot, commitish, { gitRunner = runGit } = {}) {
  const fullCommit = await resolveFullCommit(repoRoot, commitish, { gitRunner });
  if (!fullCommit) return null;
  const branchInfo = await resolveDefaultBranch(repoRoot, { gitRunner, allowRemote: true, timeoutMs: 5_000 });
  if (!branchInfo) {
    return { fullCommit, mergeBase: null, isOnDefaultBranch: false, defaultBranch: null };
  }
  const refs = [branchInfo.targetRef, branchInfo.remoteRef, branchInfo.localRef].filter(Boolean);
  let defaultTip = null;
  for (const ref of refs) {
    const rev = await gitRunner(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (rev.ok) {
      defaultTip = validCommit(rev.stdout.trim());
      if (defaultTip) break;
    }
  }
  if (!defaultTip) {
    return { fullCommit, mergeBase: null, isOnDefaultBranch: false, defaultBranch: branchInfo.branchName };
  }
  const mbRes = await gitRunner(repoRoot, ["merge-base", fullCommit, defaultTip]);
  const mergeBase = mbRes.ok ? validCommit(mbRes.stdout.trim()) : null;
  const isOnDefaultBranch =
    fullCommit === defaultTip || (await isCommitAncestor(repoRoot, fullCommit, defaultTip, { gitRunner }));
  return {
    fullCommit,
    mergeBase,
    isOnDefaultBranch,
    defaultBranch: branchInfo.branchName,
  };
}

export async function inspectWorkspaceState(repoRoot, targetCommit, { gitRunner = runGit } = {}) {
  const cleanTarget = validCommit(targetCommit);
  const [headRes, branchRes, statusRes] = await Promise.all([
    gitRunner(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
    gitRunner(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    gitRunner(repoRoot, ["status", "--porcelain", "--untracked-files=normal"]),
  ]);
  const headCommit = headRes.ok ? validCommit(headRes.stdout.trim()) : null;
  const currentBranch = branchRes.ok ? validBranchName(branchRes.stdout.trim()) : null;
  const isDirty = statusRes.ok ? statusRes.stdout.trim().length > 0 : true;
  const isCleanAtTarget = Boolean(!isDirty && headCommit && cleanTarget && headCommit === cleanTarget);
  return {
    headCommit,
    currentBranch,
    isDirty,
    isCleanAtTarget,
  };
}

/**
 * Deterministically computes commit log, non-skipped changed files, line counts,
 * and bounded diff preview from the last checked commit to `targetCommit`.
 */
export async function computeDeterministicDiff(
  repoRoot,
  {
    baseCommit = null,
    baseMergeBase = null,
    targetCommit,
    skipPatterns = [],
    maxPatchChars = MAX_PATCH_PREVIEW_CHARS,
  } = {},
  { gitRunner = runGit } = {}
) {
  const fullTarget = await resolveFullCommit(repoRoot, targetCommit, { gitRunner });
  if (!fullTarget) {
    const err = new Error("git rev-parse failed: invalid_target_commit");
    err.source = "git";
    throw err;
  }
  const shortRes = await gitRunner(repoRoot, ["rev-parse", "--short", fullTarget]);
  const shortTargetCommit = shortRes.ok ? validCommit(shortRes.stdout.trim()) ?? fullTarget.slice(0, 7) : fullTarget.slice(0, 7);

  // Recent ancestors of targetCommit so downstream workers can check teammate ancestry without shell access.
  const revListRes = await gitRunner(repoRoot, ["rev-list", "--max-count=64", fullTarget]);
  const recentAncestors = revListRes.ok
    ? revListRes.stdout
        .split(/\r?\n/)
        .map((line) => validCommit(line))
        .filter(Boolean)
    : [fullTarget];

  // Determine the range start: noted commit first, else noted merge base — only if ancestor of targetCommit.
  let startCommit = null;
  let baseIsAncestorOfTarget = false;
  for (const candidate of [baseCommit, baseMergeBase]) {
    const clean = validCommit(candidate);
    if (!clean) continue;
    const fullCandidate = await resolveFullCommit(repoRoot, clean, { gitRunner });
    if (!fullCandidate) continue;
    if (await isCommitAncestor(repoRoot, fullCandidate, fullTarget, { gitRunner })) {
      startCommit = fullCandidate;
      baseIsAncestorOfTarget = true;
      break;
    }
  }

  const { accepted: checkedSkip, rejected: rejectedSkip } = filterSkipPatterns(skipPatterns);
  if (startCommit === fullTarget) {
    return {
      targetCommit: fullTarget,
      shortTargetCommit,
      startCommit,
      baseIsAncestorOfTarget: true,
      sameCommit: true,
      commits: [],
      changedFiles: [],
      totalChangedLines: 0,
      diffStatText: "",
      patchPreview: "",
      patchTruncated: false,
      checkedSkip,
      rejectedSkip,
      recentAncestors,
    };
  }

  if (!startCommit) {
    return {
      targetCommit: fullTarget,
      shortTargetCommit,
      startCommit: null,
      baseIsAncestorOfTarget: false,
      sameCommit: false,
      commits: [],
      changedFiles: [],
      totalChangedLines: 0,
      diffStatText: "",
      patchPreview: "",
      patchTruncated: false,
      checkedSkip,
      rejectedSkip,
      recentAncestors,
    };
  }

  const range = `${startCommit}..${fullTarget}`;
  const pathspecs = [":/", ...checkedSkip.map((p) => `:(top,exclude,glob)${p}`)];

  const [logRes, numstatRes, statRes] = await Promise.all([
    gitRunner(repoRoot, ["log", "--no-merges", "--format=%h\t%s", "-n", "100", range]),
    gitRunner(repoRoot, [
      "diff",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--submodule=short",
      "--numstat",
      "-z",
      range,
      "--",
      ...pathspecs,
    ]),
    gitRunner(repoRoot, [
      "diff",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--submodule=short",
      "--stat=120",
      range,
      "--",
      ...pathspecs,
    ]),
  ]);

  const commits = logRes.ok
    ? logRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const tab = line.indexOf("\t");
          if (tab < 0) return { sha: line.slice(0, 12), subject: "" };
          return { sha: line.slice(0, tab), subject: line.slice(tab + 1).slice(0, 160) };
        })
    : [];

  if (!numstatRes.ok) {
    const err = new Error(`git diff --numstat failed: ${numstatRes.stderr.trim() || numstatRes.code}`);
    err.source = "git";
    if (numstatRes.timedOut) err.code = "timeout";
    throw err;
  }

  const rawFiles = [];
  const lineCountsByFile = new Map();
  for (const record of numstatRes.stdout.split("\0")) {
    if (!record) continue;
    const parts = record.split("\t");
    if (parts.length < 3) continue;
    const added = Number.parseInt(parts[0], 10);
    const removed = Number.parseInt(parts[1], 10);
    const filePath = parts.slice(2).join("\t");
    if (!filePath) continue;
    rawFiles.push(filePath);
    const lines = (Number.isFinite(added) ? added : 0) + (Number.isFinite(removed) ? removed : 0);
    lineCountsByFile.set(filePath, lines);
  }
  // Apply JS glob filter as well so root-level patterns like **/*.spec.* behave identically across git versions.
  const changedFiles = filterChangedFiles(rawFiles, checkedSkip);
  let totalChangedLines = 0;
  for (const f of changedFiles) {
    totalChangedLines += lineCountsByFile.get(f) ?? 0;
  }

  let patchPreview = "";
  let patchTruncated = false;
  if (changedFiles.length > 0 && maxPatchChars > 0) {
    const patchRes = await gitRunner(repoRoot, [
      "diff",
      "--unified=2",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--submodule=short",
      range,
      "--",
      ...pathspecs,
    ]);
    if (patchRes.ok && patchRes.stdout) {
      if (patchRes.stdout.length > maxPatchChars) {
        patchPreview = `${patchRes.stdout.slice(0, maxPatchChars)}\n... [diff truncated at ${maxPatchChars} chars]`;
        patchTruncated = true;
      } else {
        patchPreview = patchRes.stdout;
      }
    }
  }

  return {
    targetCommit: fullTarget,
    shortTargetCommit,
    startCommit,
    baseIsAncestorOfTarget: true,
    sameCommit: false,
    commits,
    changedFiles,
    totalChangedLines,
    diffStatText: statRes.ok ? statRes.stdout.trim() : "",
    patchPreview,
    patchTruncated,
    checkedSkip,
    rejectedSkip,
    recentAncestors,
  };
}

function isPathStrictlyInside(parentDir, candidatePath) {
  const rel = relative(parentDir, candidatePath);
  return Boolean(rel && rel !== "." && !rel.startsWith("..") && !isAbsolute(rel));
}

async function canonicalizePathWithMissingLeaf(targetPath) {
  const abs = resolve(targetPath);
  try {
    return await realpath(abs);
  } catch {
    try {
      const parentReal = await realpath(dirname(abs));
      return join(parentReal, basename(abs));
    } catch {
      return abs;
    }
  }
}

/**
 * Removes ONLY this plugin's own `<git-common-dir>/worktrees/<id>` metadata
 * directory when `git worktree remove --force` fails (for example if the
 * temporary worktree directory was already deleted on disk). Never runs a
 * repository-wide `git worktree prune`, which would erase an engineer's own
 * linked worktrees whose folders are temporarily missing (e.g. unmounted drive).
 */
async function removeOwnedWorktreeAdminEntry(
  repoRoot,
  targetWorktreePath,
  worktreesDir,
  { gitRunner = runGit } = {}
) {
  if (!repoRoot || !targetWorktreePath || !worktreesDir) return false;
  const commonRes = await gitRunner(repoRoot, ["rev-parse", "--git-common-dir"]).catch(() => ({ ok: false }));
  if (!commonRes?.ok) return false;
  const rawCommon = (commonRes.stdout || "").trim();
  if (!rawCommon) return false;
  const adminWorktreesDir = join(resolve(repoRoot, rawCommon), "worktrees");

  let entries;
  try {
    entries = await readdir(adminWorktreesDir);
  } catch {
    return false;
  }

  const rawRoot = resolve(worktreesDir);
  const canonRoot = await realpath(rawRoot).catch(() => rawRoot);
  const rawTarget = resolve(targetWorktreePath);
  const canonTarget = await canonicalizePathWithMissingLeaf(rawTarget);
  const targetMatches = new Set([rawTarget, canonTarget]);

  let removedAny = false;
  for (const id of entries) {
    const entryDir = join(adminWorktreesDir, id);
    let rawGitdir;
    try {
      rawGitdir = (await readFile(join(entryDir, "gitdir"), "utf8")).trim();
    } catch {
      continue;
    }
    if (!rawGitdir) continue;
    const resolvedGitdir = resolve(entryDir, rawGitdir);
    const adminWtPath = basename(resolvedGitdir) === ".git" ? dirname(resolvedGitdir) : resolvedGitdir;
    const canonAdminWtPath = await canonicalizePathWithMissingLeaf(adminWtPath);

    const ownedByPlugin =
      isPathStrictlyInside(rawRoot, adminWtPath) || isPathStrictlyInside(canonRoot, canonAdminWtPath);
    if (!ownedByPlugin) continue;

    if (targetMatches.has(adminWtPath) || targetMatches.has(canonAdminWtPath)) {
      await rm(entryDir, { recursive: true, force: true }).catch(() => {});
      removedAny = true;
    }
  }
  return removedAny;
}

/**
 * Returns true when `repoRoot` is both a sparse checkout (`core.sparseCheckout=true`)
 * AND a partial/promisor clone (`extensions.partialClone` or any `remote.*.promisor=true`),
 * such as `scalar clone` or `git clone --filter=blob:none --sparse`. Full sparse checkouts
 * (all blobs already local) and non-sparse partial clones return false.
 */
export async function isPartialSparseClone(repoRoot, { gitRunner = runGit } = {}) {
  const sparseRes = await gitRunner(repoRoot, ["config", "--bool", "--get", "core.sparseCheckout"]).catch(() => ({
    ok: false,
    stdout: "",
  }));
  if (!sparseRes?.ok || sparseRes.stdout.trim() !== "true") {
    return false;
  }
  const [partialExtRes, promisorRes] = await Promise.all([
    gitRunner(repoRoot, ["config", "--get", "extensions.partialClone"]).catch(() => ({ ok: false, stdout: "" })),
    gitRunner(repoRoot, ["config", "--get-regexp", "^remote\\..*\\.promisor$"]).catch(() => ({ ok: false, stdout: "" })),
  ]);
  if (partialExtRes?.ok && partialExtRes.stdout.trim()) {
    return true;
  }
  if (promisorRes?.ok && promisorRes.stdout) {
    for (const line of promisorRes.stdout.split(/\r?\n/)) {
      if (/\s+true$/i.test(line.trim())) return true;
    }
  }
  return false;
}

async function listConfiguredFilterDrivers(repoRoot, { gitRunner = runGit } = {}) {
  const drivers = new Set(["lfs"]);
  const cfgRes = await gitRunner(repoRoot, [
    "config",
    "--name-only",
    "--get-regexp",
    "^filter\\..+\\.(smudge|process)$",
  ]).catch(() => ({ ok: false, stdout: "" }));
  if (cfgRes?.ok && typeof cfgRes.stdout === "string") {
    for (const rawLine of cfgRes.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      const match = line.match(/^filter\.(.+)\.(?:smudge|process)$/i);
      const name = match?.[1];
      if (name && /^[A-Za-z0-9._-]+$/.test(name)) {
        drivers.add(name);
      }
    }
  }
  return [...drivers];
}

/**
 * Prepares a clean snapshot at `targetCommit`. Always creates a detached
 * temporary worktree inside ~/.unpaged/architecture/worktrees/ (mode 0700,
 * outside the repository) with hooks and checkout/submodule filters disabled,
 * so gitignored files such as `.env`, decrypted filter outputs, multi-GB LFS
 * blobs, and concurrent edits in the user's live checkout are never exposed
 * to the background worker. Returns a cleanup function guaranteed to remove
 * only this temporary worktree's files and git admin entry without pruning any
 * of the engineer's own linked worktrees.
 */
export async function createCleanCheckout(
  repoRoot,
  targetCommit,
  {
    documentId = "canvas",
    homeDir = homedir(),
    pid = process.pid,
    now = () => Date.now(),
    gitRunner = runGit,
  } = {}
) {
  const fullTarget = await resolveFullCommit(repoRoot, targetCommit, { gitRunner });
  if (!fullTarget) {
    const err = new Error("git rev-parse failed: invalid_target_commit");
    err.source = "git";
    throw err;
  }

  if (await isPartialSparseClone(repoRoot, { gitRunner })) {
    const err = new Error("Auto-update needs a full clone (skipped in blobless sparse clone).");
    err.source = "git";
    err.code = "partial_sparse_clone";
    throw err;
  }

  const sparseCheck = await gitRunner(repoRoot, ["config", "--bool", "--get", "core.sparseCheckout"]).catch(() => ({
    ok: false,
    stdout: "",
  }));
  const isSparseCheckout = Boolean(sparseCheck?.ok && sparseCheck.stdout.trim() === "true");

  const { worktreesDir, emptyHooksDir } = sharedArchitecturePaths(homeDir);
  await mkdir(worktreesDir, { recursive: true, mode: 0o700 });
  await mkdir(emptyHooksDir, { recursive: true, mode: 0o700 });

  const safePrefix = String(documentId || "canvas").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12) || "canvas";
  const worktreeName = `${safePrefix}-${pid}-${randomBytes(4).toString("hex")}`;
  const worktreePath = join(worktreesDir, worktreeName);
  const metaPath = join(worktreesDir, `${worktreeName}.meta.json`);

  // Write metadata BEFORE creating the worktree so an abrupt kill mid-create is still swept.
  await writeAtomicPrivateJson(
    metaPath,
    {
      pid,
      repoRoot: resolve(repoRoot),
      worktreePath,
      documentId,
      targetCommit: fullTarget,
      createdAt: new Date(now()).toISOString(),
    },
    { pid }
  );

  const filterDrivers = await listConfiguredFilterDrivers(repoRoot, { gitRunner });
  const filterDisableArgs = [];
  for (const driver of filterDrivers) {
    filterDisableArgs.push(
      "-c",
      `filter.${driver}.smudge=`,
      "-c",
      `filter.${driver}.process=`,
      "-c",
      `filter.${driver}.required=false`
    );
  }

  const addRes = await gitRunner(
    repoRoot,
    [
      "-c",
      `core.hooksPath=${emptyHooksDir}`,
      ...filterDisableArgs,
      "-c",
      "submodule.recurse=false",
      "-c",
      "core.sparseCheckout=false",
      "-c",
      "core.fsmonitor=false",
      "worktree",
      "add",
      "--detach",
      "--quiet",
      worktreePath,
      fullTarget,
    ],
    {
      timeoutMs: WORKTREE_ADD_TIMEOUT_MS,
      ...(isSparseCheckout ? { env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } } : {}),
    }
  );
  if (!addRes.ok) {
    await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
    await removeOwnedWorktreeAdminEntry(repoRoot, worktreePath, worktreesDir, { gitRunner }).catch(() => {});
    await rm(metaPath, { force: true }).catch(() => {});
    const err = new Error(`git worktree add failed: ${addRes.stderr.trim() || addRes.code}`);
    err.source = "git";
    throw err;
  }

  let cleaned = false;
  async function cleanup() {
    if (cleaned) return;
    cleaned = true;
    const rmRes = await gitRunner(repoRoot, ["-c", "core.fsmonitor=false", "worktree", "remove", "--force", worktreePath]).catch(() => ({ ok: false }));
    await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
    if (!rmRes?.ok) {
      await removeOwnedWorktreeAdminEntry(repoRoot, worktreePath, worktreesDir, { gitRunner }).catch(() => {});
    }
    await rm(metaPath, { force: true }).catch(() => {});
  }

  return {
    path: worktreePath,
    isTemp: true,
    metaPath,
    cleanup,
  };
}

/**
 * Startup orphan sweep: removes temporary worktrees left behind by crashed or
 * force-killed background runs and cleans only this plugin's own git worktree
 * admin entries (never running a repository-wide `git worktree prune`).
 */
export async function sweepOrphanWorktrees({
  homeDir = homedir(),
  now = () => Date.now(),
  isPidAlive = isProcessAlive,
  maxAgeMs = WORKTREE_MAX_AGE_MS,
  gitRunner = runGit,
} = {}) {
  const { worktreesDir } = sharedArchitecturePaths(homeDir);
  let entries;
  try {
    entries = await readdir(worktreesDir);
  } catch {
    return { swept: 0 };
  }

  const nowMs = now();
  const knownDirs = new Set();
  let swept = 0;

  for (const name of entries) {
    if (!name.endsWith(".meta.json")) continue;
    const metaPath = join(worktreesDir, name);
    const dirName = name.slice(0, -".meta.json".length);
    knownDirs.add(dirName);
    let meta = null;
    try {
      meta = JSON.parse(await readFile(metaPath, "utf8"));
    } catch {
      meta = null;
    }
    const createdMs = meta?.createdAt ? Date.parse(meta.createdAt) : Number.NaN;
    const dead = !meta || !Number.isInteger(meta.pid) || !isPidAlive(meta.pid);
    const expired = !Number.isFinite(createdMs) || nowMs - createdMs >= maxAgeMs;
    if (!dead && !expired) continue;

    const wtPath = join(worktreesDir, dirName);
    if (typeof meta?.repoRoot === "string" && meta.repoRoot.trim()) {
      const rmRes = await gitRunner(meta.repoRoot, [
        "-c",
        "core.fsmonitor=false",
        "worktree",
        "remove",
        "--force",
        wtPath,
      ]).catch(() => ({ ok: false }));
      await rm(wtPath, { recursive: true, force: true }).catch(() => {});
      if (!rmRes?.ok) {
        await removeOwnedWorktreeAdminEntry(meta.repoRoot, wtPath, worktreesDir, { gitRunner }).catch(() => {});
      }
    } else {
      await rm(wtPath, { recursive: true, force: true }).catch(() => {});
    }
    await rm(metaPath, { force: true }).catch(() => {});
    swept += 1;
  }

  // Sweep stray directories lacking metadata once older than maxAgeMs.
  for (const name of entries) {
    if (name.endsWith(".meta.json") || knownDirs.has(name)) continue;
    const full = join(worktreesDir, name);
    try {
      const st = await stat(full);
      if (st.isDirectory() && nowMs - st.mtimeMs >= maxAgeMs) {
        await rm(full, { recursive: true, force: true }).catch(() => {});
        swept += 1;
      }
    } catch {
      // Ignore already-deleted entry.
    }
  }

  return { swept };
}
