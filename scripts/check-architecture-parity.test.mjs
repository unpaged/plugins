import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SHARED_AUTO_ARCH_FILES, checkArchitectureParity } from "./check-architecture-parity.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("check-architecture-parity", () => {
  it("passes on the real repository", async () => {
    const summary = await checkArchitectureParity();
    assert.equal(summary.monitorFilesChecked, SHARED_AUTO_ARCH_FILES.length);
    assert.ok(summary.agyMarkdownFilesChecked >= 6);
  });

  it("fails on monitor drift, missing Warm Paper tokens, oversized skill files, or stale shortcut hints", async () => {
    const dir = await mkdtemp(join(tmpdir(), "unpaged-arch-parity-test-"));
    try {
      await cp(join(REPO_ROOT, "plugins"), join(dir, "plugins"), { recursive: true });
      assert.ok((await checkArchitectureParity(dir)).monitorFilesChecked === SHARED_AUTO_ARCH_FILES.length);

      await writeFile(join(dir, "plugins/unpaged/monitors/auto-architecture-mcp.mjs"), "// drifted\n", "utf8");
      await assert.rejects(() => checkArchitectureParity(dir), /differs from/);

      await cp(join(REPO_ROOT, "plugins/unpaged-antigravity/monitors/auto-architecture-mcp.mjs"), join(dir, "plugins/unpaged/monitors/auto-architecture-mcp.mjs"));
      await writeFile(join(dir, "plugins/unpaged/commands/visual-plan.md"), "Press 1–N · Backspace for overview\n", "utf8");
      await assert.rejects(() => checkArchitectureParity(dir), /Backspace for overview/);

      await cp(join(REPO_ROOT, "plugins/unpaged/commands/visual-plan.md"), join(dir, "plugins/unpaged/commands/visual-plan.md"));
      await writeFile(join(dir, "plugins/unpaged-antigravity/skills/architecture/references/sync.md"), "x".repeat(25_000), "utf8");
      await assert.rejects(() => checkArchitectureParity(dir), /must be < 24000/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
