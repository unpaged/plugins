#!/usr/bin/env node
// Antigravity SessionStart hook for the Unpaged Architecture plugin.
// Completely silent ({}) outside git repositories, when no pointer exists,
// when the canvas is current or unchecked on this machine, or during an active
// run. Emits one zero-token user-only banner + side-panel pill ONLY when the
// architecture canvas is behind, stale (> 90 days), or unreachable (lost).
// Never touches network, never throws non-zero, and never blocks session start.

import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { formatAttentionMarkdown } from "./architecture-core.mjs";
import { findRepositoryRoot, readRepositoryStatus } from "./architecture.mjs";
import { hardenWindowsCurrentDirectoryLookup } from "./auto-architecture-git.mjs";
import { spawnDetachedAutoCheck } from "./post-command-check.mjs";
import { readCachedPluginUpdate } from "./update-check.mjs";

hardenWindowsCurrentDirectoryLookup();

const INSTALLED_VERSION = (() => {
  try {
    const parsed = JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8"));
    return typeof parsed?.version === "string" ? parsed.version : "0.11.1";
  } catch {
    return "0.11.1";
  }
})();

function readStdin() {
  return new Promise((resolvePromise) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      text += chunk;
    });
    process.stdin.on("end", () => resolvePromise(text));
    process.stdin.on("error", () => resolvePromise(text));
  });
}

function normalizeCandidatePath(entry) {
  if (typeof entry !== "string") return null;
  const trimmed = entry.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  return trimmed;
}

export async function buildSessionStartOutput(
  input,
  {
    homeDir = homedir(),
    now = () => Date.now(),
    findRoot = findRepositoryRoot,
    readStatus = (repoRoot) => readRepositoryStatus(repoRoot, { homeDir, now }),
    readUpdate = () =>
      readCachedPluginUpdate({
        pluginKey: "unpaged-antigravity",
        currentVersion: INSTALLED_VERSION,
        homeDir,
        now,
      }),
    onOptedInRepo = null,
  } = {}
) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }

  const candidates = [];
  if (Array.isArray(input.workspacePaths)) {
    for (const entry of input.workspacePaths) {
      const clean = normalizeCandidatePath(entry);
      if (clean) candidates.push(clean);
    }
  }
  const cwd = normalizeCandidatePath(input.cwd);
  if (cwd) candidates.push(cwd);

  const seenRoots = new Set();
  const statuses = [];

  for (const candidate of candidates) {
    try {
      const root = await findRoot(candidate);
      if (!root || seenRoots.has(root)) continue;
      seenRoots.add(root);
      const status = await readStatus(root);
      if (status) {
        statuses.push(status);
        if (
          typeof onOptedInRepo === "function" &&
          status.auto?.autoUpdate &&
          !status.auto?.running &&
          !status.auto?.error
        ) {
          onOptedInRepo(root, status);
        }
      }
    } catch {
      // Fail open on any unreadable workspace path.
    }
  }

  const parts = [];
  const archMarkdown = statuses.length > 0 ? formatAttentionMarkdown(statuses, now()) : "";
  if (archMarkdown) parts.push(archMarkdown);

  try {
    const cachedUpdate = typeof readUpdate === "function" ? await readUpdate() : null;
    if (cachedUpdate?.updateAvailable && cachedUpdate.latestVersion) {
      parts.push(
        `Unpaged plugin update available (v${cachedUpdate.currentVersion} → v${cachedUpdate.latestVersion}) — open [Unpaged](sidecar://unpaged/architecture/) to update or run \`npx unpaged-cli update\`.`
      );
    }
  } catch {
    // Fail silent on unreadable cache.
  }

  if (parts.length === 0) return {};

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: {
            user_markdown: parts.join("\n\n"),
          },
        },
      },
    ],
  };
}

async function main() {
  try {
    const raw = process.stdin.isTTY ? "" : await readStdin();
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    const out = await buildSessionStartOutput(parsed, {
      onOptedInRepo: (repoRoot) => spawnDetachedAutoCheck(repoRoot),
    });
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  main();
}
