import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BRIDGE_FILES, checkBridgeParity, syncBridgeFiles } from "./check-bridge-parity.mjs";

describe("check-bridge-parity", () => {
  it("passes on the real repository", async () => {
    const count = await checkBridgeParity();
    assert.equal(count, 6);
  });

  it("detects drift and fixes it with syncBridgeFiles", async () => {
    const dir = await mkdtemp(join(tmpdir(), "unpaged-parity-test-"));
    try {
      await mkdir(join(dir, "packages/unpaged-cli/src"), { recursive: true });
      for (const file of BRIDGE_FILES) {
        await writeFile(join(dir, "packages/unpaged-cli/src", file), `// canonical ${file}\n`, "utf8");
      }
      await assert.rejects(() => checkBridgeParity(dir), /parity check failed/);
      await syncBridgeFiles(dir);
      assert.equal(await checkBridgeParity(dir), 6);

      await writeFile(join(dir, "plugins/unpaged/monitors/mcp-bridge.mjs"), "// drifted\n", "utf8");
      await assert.rejects(() => checkBridgeParity(dir), /differs from/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
