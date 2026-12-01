import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  UPDATE_CHECK_TTL_MS,
  checkForPluginUpdate,
  clearPluginUpdateCache,
  compareSemver,
  isNewerVersion,
  readCachedPluginUpdate,
} from "./update-check.mjs";

async function withTempHome(fn) {
  const dir = await mkdtemp(join(tmpdir(), "unpaged-update-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("semver comparison", () => {
  it("compares standard semver triples accurately and rejects invalid inputs", () => {
    assert.equal(compareSemver("1.25.0", "1.24.0"), 1);
    assert.equal(compareSemver("0.11.0", "0.11.0"), 0);
    assert.equal(compareSemver("0.10.9", "0.11.0"), -1);
    assert.equal(compareSemver("v2.0.0", "1.99.99"), 1);
    assert.equal(compareSemver("not-a-version", "1.0.0"), null);
    assert.equal(isNewerVersion("1.24.1", "1.24.0"), true);
    assert.equal(isNewerVersion("1.24.0", "1.24.0"), false);
  });
});

describe("once-a-day update checker", () => {
  it("fetches once, caches for 24h, and refreshes after TTL expires", async () => {
    await withTempHome(async (homeDir) => {
      let nowMs = Date.parse("2026-12-01T10:00:00Z");
      let fetchCount = 0;
      const fetchImpl = async () => {
        fetchCount++;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ name: "unpaged", version: fetchCount === 1 ? "1.25.0" : "1.26.0" }),
        };
      };

      const first = await checkForPluginUpdate({
        pluginKey: "unpaged",
        currentVersion: "1.24.0",
        homeDir,
        now: () => nowMs,
        fetchImpl,
      });
      assert.equal(fetchCount, 1);
      assert.equal(first.checked, true);
      assert.equal(first.fromCache, false);
      assert.equal(first.updateAvailable, true);
      assert.equal(first.latestVersion, "1.25.0");
      assert.match(first.notice, /v1\.24\.0 → v1\.25\.0/);
      assert.match(first.notice, /npx unpaged-cli update/);

      // Within 24h TTL: no second network call.
      nowMs += 60 * 60 * 1000;
      const cached = await checkForPluginUpdate({
        pluginKey: "unpaged",
        currentVersion: "1.24.0",
        homeDir,
        now: () => nowMs,
        fetchImpl,
      });
      assert.equal(fetchCount, 1);
      assert.equal(cached.fromCache, true);
      assert.equal(cached.updateAvailable, true);

      // After user updates locally, cached 1.25.0 is no longer newer.
      const afterLocalUpdate = await readCachedPluginUpdate({
        pluginKey: "unpaged",
        currentVersion: "1.25.0",
        homeDir,
        now: () => nowMs,
      });
      assert.equal(afterLocalUpdate.updateAvailable, false);
      assert.equal(afterLocalUpdate.notice, null);

      // Past 24h TTL: fetches again.
      nowMs += UPDATE_CHECK_TTL_MS;
      const refreshed = await checkForPluginUpdate({
        pluginKey: "unpaged",
        currentVersion: "1.25.0",
        homeDir,
        now: () => nowMs,
        fetchImpl,
      });
      assert.equal(fetchCount, 2);
      assert.equal(refreshed.latestVersion, "1.26.0");
      assert.equal(refreshed.updateAvailable, true);
    });
  });

  it("fails completely silently when offline or timed out", async () => {
    await withTempHome(async (homeDir) => {
      const res = await checkForPluginUpdate({
        pluginKey: "unpaged-codex",
        currentVersion: "0.15.0",
        homeDir,
        fetchImpl: async () => {
          throw new Error("ENOTFOUND raw.githubusercontent.com");
        },
      });
      assert.equal(res.checked, false);
      assert.equal(res.updateAvailable, false);
      assert.equal(res.notice, null);
    });
  });

  it("clears or resets a plugin's cached update entry", async () => {
    await withTempHome(async (homeDir) => {
      const nowMs = Date.parse("2026-12-01T10:00:00Z");
      await checkForPluginUpdate({
        pluginKey: "unpaged-antigravity",
        currentVersion: "0.11.0",
        homeDir,
        now: () => nowMs,
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ version: "0.12.0" }) }),
      });

      await clearPluginUpdateCache("unpaged-antigravity", { homeDir, latestVersion: "0.12.0", now: () => nowMs });
      const cached = await readCachedPluginUpdate({
        pluginKey: "unpaged-antigravity",
        currentVersion: "0.12.0",
        homeDir,
        now: () => nowMs,
      });
      assert.equal(cached.updateAvailable, false);
      assert.equal(cached.fresh, true);
    });
  });

  it("keeps Claude register.ts PLUGIN_VERSION in sync with plugins/unpaged/.claude-plugin/plugin.json", async () => {
    const manifest = JSON.parse(
      await readFile(new URL("../../../plugins/unpaged/.claude-plugin/plugin.json", import.meta.url), "utf8"),
    );
    const registerSrc = await readFile(
      new URL("../../../plugins/unpaged/hooks/register.ts", import.meta.url),
      "utf8",
    );
    const match = registerSrc.match(/const PLUGIN_VERSION\s*=\s*['"]([^'"]+)['"]/);
    assert.ok(match, "PLUGIN_VERSION constant missing in register.ts");
    assert.equal(match[1], manifest.version);
  });
});
