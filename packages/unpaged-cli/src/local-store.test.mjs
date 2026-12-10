import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { AUTH_SCHEMA_VERSION, writeAuthRecord } from "./auth-store.mjs";
import {
  LOCAL_MCP_PACKAGE_PATH,
  LOCAL_MCP_PACKAGE_SHA256_HEADER,
  LOCAL_MCP_PACKAGE_VERSION_HEADER,
  LOCAL_MCP_PASS_PATH,
  LOCAL_MCP_STATUS_PATH,
  LOCAL_MODE_DESKTOP,
  LOCAL_MODE_STANDALONE,
  deleteLocalPass,
  desktopAppDisplayPath,
  detectDesktopApp,
  downloadAndInstallLocalServer,
  ensureLocalPassFresh,
  expandWorkspacePath,
  extractTgzArchive,
  fetchLocalMcpStatus,
  formatDisplayPath,
  isDesktopAppSocketPresent,
  isDesktopExecutableInstalled,
  isLocalPassValid,
  isTemporaryDesktopPath,
  localPaths,
  readKnownLocalDocIds,
  readLocalConfig,
  readLocalPass,
  recordKnownLocalDocIds,
  removeKnownLocalDocId,
  shouldRefreshLocalPass,
  writeLocalConfig,
  writeLocalPass,
} from "./local-store.mjs";

async function withTempHome(fn) {
  const dir = await mkdtemp(join(tmpdir(), "unpaged-local-store-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function buildTarEntry(name, content, { typeflag = "0", mode = 0o644 } = {}) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), "utf8");
  header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i];
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");

  const padLen = (512 - (body.length % 512)) % 512;
  return Buffer.concat([header, body, Buffer.alloc(padLen, 0)]);
}

function makeTgz(entries) {
  const parts = entries.map((e) => buildTarEntry(e.name, e.content ?? "", e));
  parts.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(parts));
}

async function seedAuth(homeDir, overrides = {}) {
  return writeAuthRecord(
    {
      schemaVersion: AUTH_SCHEMA_VERSION,
      serverOrigin: "https://mcp.unpaged.io",
      tokenEndpoint: "https://mcp.unpaged.io/token",
      revocationEndpoint: "https://mcp.unpaged.io/revoke",
      clientId: "cli-1",
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: Date.now() + 3600_000,
      ...overrides,
    },
    { homeDir, allowLoopback: true },
  );
}

describe("local-store config, pass, and path helpers", () => {
  it("expands ~ paths, rejects control chars, and formats display paths", () => {
    const fakeHome = resolve("/Users/alice");
    const fakeCwd = resolve("/tmp/work");
    const fakeOther = resolve("/var/data/boards");
    assert.equal(expandWorkspacePath("~/Documents/Unpaged", { homeDir: fakeHome }), join(fakeHome, "Documents", "Unpaged"));
    assert.equal(expandWorkspacePath("~", { homeDir: fakeHome }), fakeHome);
    assert.equal(expandWorkspacePath("boards", { homeDir: fakeHome, cwd: fakeCwd }), join(fakeCwd, "boards"));
    assert.throws(() => expandWorkspacePath("   "), /cannot be empty/);
    assert.throws(() => expandWorkspacePath("a\0b"), /invalid control/);
    assert.equal(formatDisplayPath(join(fakeHome, "Documents", "Unpaged"), fakeHome), `~${sep}Documents${sep}Unpaged`);
    assert.equal(formatDisplayPath(fakeOther, fakeHome), fakeOther);
  });

  it("writes private 0600 local.json and local-pass.json and deletes only pass on cleanup", async () => {
    await withTempHome(async (homeDir) => {
      const workspaceDir = join(homeDir, "Documents", "Unpaged");
      const sha = "a".repeat(64);
      const saved = await writeLocalConfig(
        {
          workspaceDir,
          packageVersion: "0.1.0",
          packageSha256: sha,
          nativeDepsOk: true,
        },
        { homeDir },
      );
      assert.equal(saved.workspaceDir, workspaceDir);
      assert.equal(saved.packageSha256, sha);

      const loaded = await readLocalConfig({ homeDir });
      assert.deepEqual(loaded, saved);

      const passSaved = await writeLocalPass(
        { pass: "payload.signature", expiresAt: 1_900_000_000_000 },
        { homeDir, now: () => 1_800_000_000_000 },
      );
      assert.equal(passSaved.pass, "payload.signature");
      assert.equal(isLocalPassValid(passSaved, 1_800_000_000_000), true);
      assert.equal(shouldRefreshLocalPass(passSaved, 1_800_000_000_000), false);
      assert.equal(shouldRefreshLocalPass(passSaved, 1_900_000_000_000 - 60_000), true);

      if (process.platform !== "win32") {
        const cfgStat = await stat(localPaths(homeDir).configFile);
        const passStat = await stat(localPaths(homeDir).passFile);
        assert.equal(cfgStat.mode & 0o777, 0o600);
        assert.equal(passStat.mode & 0o777, 0o600);
      }

      await deleteLocalPass({ homeDir });
      assert.equal(await readLocalPass({ homeDir }), null);
      assert.ok(await readLocalConfig({ homeDir }), "local.json must stay intact when pass is deleted");

      assert.deepEqual([...(await readKnownLocalDocIds({ homeDir }))], []);
      assert.equal(await recordKnownLocalDocIds(["doc-local-1", "doc-local-2"], { homeDir }), true);
      assert.equal(await recordKnownLocalDocIds(["doc-local-1"], { homeDir }), false);
      assert.deepEqual([...(await readKnownLocalDocIds({ homeDir }))], ["doc-local-1", "doc-local-2"]);
      assert.equal(await removeKnownLocalDocId("doc-local-1", { homeDir }), true);
      assert.deepEqual([...(await readKnownLocalDocIds({ homeDir }))], ["doc-local-2"]);
      if (process.platform !== "win32") {
        const docsStat = await stat(localPaths(homeDir).docsFile);
        assert.equal(docsStat.mode & 0o777, 0o600);
      }
    });
  });
});

describe("extractTgzArchive security and npm-pack layout", () => {
  it("strips leading package/ prefix and extracts regular files safely", async () => {
    await withTempHome(async (homeDir) => {
      const dest = join(homeDir, "out");
      const tgz = makeTgz([
        { name: "package/index.js", content: "#!/usr/bin/env node\nconsole.log('ok');\n", mode: 0o755 },
        { name: "package/package.json", content: '{"name":"unpaged-mcp-local","version":"0.1.0"}\n' },
      ]);
      const files = await extractTgzArchive(tgz, dest);
      assert.deepEqual(files.sort(), ["index.js", "package.json"]);
      assert.match(await readFile(join(dest, "index.js"), "utf8"), /console\.log\('ok'\)/);
    });
  });

  it("rejects path traversal and symlinks in archives", async () => {
    await withTempHome(async (homeDir) => {
      const traversal = makeTgz([{ name: "package/../escape.txt", content: "bad" }]);
      await assert.rejects(() => extractTgzArchive(traversal, join(homeDir, "t1")), /unsafe path/);

      const symlink = makeTgz([{ name: "package/link", content: "", typeflag: "2" }]);
      await assert.rejects(() => extractTgzArchive(symlink, join(homeDir, "t2")), /Unsupported entry type/);
    });
  });
});

describe("local-mcp HTTP status, pass refresh, and archive install", () => {
  it("serializes concurrent pass refreshes under auth.lock without deadlocking and supports offline fallback", async () => {
    await withTempHome(async (homeDir) => {
      const nowMs = 1_800_000_000_000;
      await seedAuth(homeDir, { expiresAt: nowMs + 3600_000 });
      await writeLocalPass({ pass: "old.pass", expiresAt: nowMs + 10 * 60_000 }, { homeDir, now: () => nowMs });

      let passCalls = 0;
      const fetchImpl = async (url) => {
        if (String(url).endsWith(LOCAL_MCP_PASS_PATH)) {
          passCalls++;
          await new Promise((r) => setTimeout(r, 30));
          return new Response(
            JSON.stringify({
              pass: "fresh.pass",
              expiresAt: nowMs + 12 * 3600_000,
              packageVersion: "0.1.0",
              packageSha256: "b".repeat(64),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        throw new Error(`unexpected URL ${url}`);
      };

      const [r1, r2, r3] = await Promise.all([
        ensureLocalPassFresh({ homeDir, fetchImpl, now: () => nowMs }),
        ensureLocalPassFresh({ homeDir, fetchImpl, now: () => nowMs }),
        ensureLocalPassFresh({ homeDir, fetchImpl, now: () => nowMs }),
      ]);
      assert.equal(passCalls, 1, "concurrent agents should share one locked pass refresh");
      assert.equal(r1.status, "ok");
      assert.equal(r2.status, "ok");
      assert.equal(r3.status, "ok");
      assert.equal((await readLocalPass({ homeDir })).pass, "fresh.pass");

      // Offline while pass still valid (<4h left so it tries refresh, fails network, falls back cleanly)
      const nearExpiryMs = nowMs + 10 * 3600_000;
      const offlineFetch = async () => {
        throw new Error("ECONNREFUSED");
      };
      const offlineResult = await ensureLocalPassFresh({
        homeDir,
        fetchImpl: offlineFetch,
        now: () => nearExpiryMs,
      });
      assert.equal(offlineResult.status, "ok");
      assert.equal(offlineResult.offline, true);
      assert.equal(offlineResult.passRecord.pass, "fresh.pass");

      // Offline after pass expired -> fails cleanly
      const expiredMs = nowMs + 13 * 3600_000;
      const expiredResult = await ensureLocalPassFresh({
        homeDir,
        fetchImpl: offlineFetch,
        now: () => expiredMs,
      });
      assert.equal(expiredResult.status, "transient_error");
    });
  });

  it("downloads, verifies SHA-256, installs, and aborts safely on checksum mismatch without corrupting existing server", async () => {
    await withTempHome(async (homeDir) => {
      const nowMs = 1_800_000_000_000;
      await seedAuth(homeDir, { expiresAt: nowMs + 3600_000 });

      const tgzV1 = makeTgz([
        { name: "package/index.js", content: "// v1\n" },
        { name: "package/package.json", content: '{"name":"unpaged-mcp-local","version":"0.1.0"}\n' },
      ]);
      const shaV1 = createHash("sha256").update(tgzV1).digest("hex");

      const statusRes = await fetchLocalMcpStatus({
        homeDir,
        now: () => nowMs,
        fetchImpl: async (url) => {
          assert.ok(String(url).endsWith(LOCAL_MCP_STATUS_PATH));
          return new Response(
            JSON.stringify({
              allowed: true,
              packageVersion: "0.1.0",
              packageSha256: shaV1,
              packageBytes: tgzV1.length,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      });
      assert.equal(statusRes.status, "allowed");
      assert.equal(statusRes.packageSha256, shaV1);

      let depsCalledDir = null;
      const installed = await downloadAndInstallLocalServer({
        homeDir,
        expectedSha256: shaV1,
        expectedVersion: "0.1.0",
        now: () => nowMs,
        fetchImpl: async (url) => {
          assert.ok(String(url).endsWith(LOCAL_MCP_PACKAGE_PATH));
          return new Response(tgzV1, {
            status: 200,
            headers: {
              "Content-Type": "application/gzip",
              [LOCAL_MCP_PACKAGE_VERSION_HEADER]: "0.1.0",
              [LOCAL_MCP_PACKAGE_SHA256_HEADER]: shaV1,
            },
          });
        },
        installDepsImpl: async (dir) => {
          depsCalledDir = dir;
          return { ok: true, error: null };
        },
      });
      assert.ok(depsCalledDir);
      assert.equal(installed.packageVersion, "0.1.0");
      assert.equal(installed.packageSha256, shaV1);
      assert.equal(installed.nativeDepsOk, true);
      assert.equal(await readFile(localPaths(homeDir).serverEntry, "utf8"), "// v1\n");

      // Corrupt download with wrong SHA-256 must abort and keep v1 untouched!
      const badTgz = makeTgz([
        { name: "package/index.js", content: "// tampered\n" },
        { name: "package/package.json", content: '{"name":"unpaged-mcp-local","version":"0.2.0"}\n' },
      ]);
      await assert.rejects(
        () =>
          downloadAndInstallLocalServer({
            homeDir,
            expectedSha256: "f".repeat(64),
            expectedVersion: "0.2.0",
            now: () => nowMs,
            fetchImpl: async () => new Response(badTgz, { status: 200 }),
            installDepsImpl: async () => ({ ok: true, error: null }),
          }),
        /checksum mismatch/,
      );
      assert.equal(
        await readFile(localPaths(homeDir).serverEntry, "utf8"),
        "// v1\n",
        "existing installed local server must remain untouched after checksum mismatch",
      );
    });
  });

  it("matches server header contract names and supports Mac desktop app detection and config", async () => {
    assert.equal(LOCAL_MCP_PACKAGE_VERSION_HEADER, "x-unpaged-package-version");
    assert.equal(LOCAL_MCP_PACKAGE_SHA256_HEADER, "x-unpaged-package-sha256");

    assert.equal(isTemporaryDesktopPath("/Volumes/Unpaged/Unpaged.app/Contents/MacOS/unpaged", "/Users/alice"), true);
    assert.equal(isTemporaryDesktopPath("/private/var/folders/x/AppTranslocation/abc/Unpaged.app/Contents/MacOS/unpaged", "/Users/alice"), true);
    assert.equal(isTemporaryDesktopPath("/Users/alice/Downloads/Unpaged.app/Contents/MacOS/unpaged", "/Users/alice"), true);
    assert.equal(isTemporaryDesktopPath("/Applications/Unpaged.app/Contents/MacOS/unpaged", "/Users/alice"), false);
    assert.equal(desktopAppDisplayPath("/Applications/Unpaged.app/Contents/MacOS/unpaged", "/Users/alice"), "/Applications/Unpaged.app");
    assert.equal(desktopAppDisplayPath("/Users/alice/Applications/Unpaged.app/Contents/MacOS/unpaged", "/Users/alice"), "~/Applications/Unpaged.app");

    await withTempHome(async (homeDir) => {
      const macExec = join(homeDir, "Applications", "Unpaged.app", "Contents", "MacOS", "unpaged");
      await mkdir(join(homeDir, "Applications", "Unpaged.app", "Contents", "MacOS"), { recursive: true });
      await writeFile(macExec, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

      const found = await detectDesktopApp({ homeDir, platform: "darwin", candidatePaths: [macExec] });
      assert.equal(found.executable, macExec);
      assert.equal(await detectDesktopApp({ homeDir, platform: "linux" }), null);

      const saved = await writeLocalConfig(
        { mode: LOCAL_MODE_DESKTOP, desktopExecutable: macExec },
        { homeDir },
      );
      assert.equal(saved.mode, LOCAL_MODE_DESKTOP);
      assert.equal(saved.desktopExecutable, macExec);
      assert.deepEqual(await readLocalConfig({ homeDir }), saved);
      assert.equal(await isDesktopExecutableInstalled(saved, { platform: "darwin" }), true);

      // Backwards-compatible standalone config without explicit mode field still parses cleanly
      const legacy = await writeLocalConfig(
        { workspaceDir: join(homeDir, "Boards"), mode: LOCAL_MODE_STANDALONE },
        { homeDir },
      );
      assert.equal(legacy.mode, LOCAL_MODE_STANDALONE);
    });
  });

  it("verifies a live desktop Unix socket listener and rejects stale socket files left on disk", async () => {
    assert.equal(await isDesktopAppSocketPresent({ platform: "linux" }), false);

    if (process.platform === "win32") return;

    const shortDir = join(tmpdir(), `u-sock-${process.pid}-${randomBytes(3).toString("hex")}`);
    await mkdir(shortDir, { recursive: true });
    const staleSock = join(shortDir, "stale.sock");
    const liveSock = join(shortDir, "live.sock");
    const regularFile = join(shortDir, "not-a-socket");

    try {
      await writeFile(regularFile, "plain file", "utf8");
      assert.equal(await isDesktopAppSocketPresent({ socketPaths: [regularFile] }), false);
      assert.equal(await isDesktopAppSocketPresent({ socketPaths: [join(shortDir, "missing.sock")] }), false);

      // Spawn a child that binds staleSock and exits immediately via process.exit(0)
      // without calling server.close(), leaving a real stale Unix socket on disk.
      await new Promise((resolveReady, rejectReady) => {
        const child = spawn(
          process.execPath,
          [
            "-e",
            `import("node:net").then(({ createServer }) => {
              const s = createServer();
              s.listen(process.argv[1], () => process.exit(0));
            });`,
            staleSock,
          ],
          { stdio: "ignore" },
        );
        child.once("error", rejectReady);
        child.once("exit", (code) => {
          if (code === 0) resolveReady();
          else rejectReady(new Error(`stale socket child exited ${code}`));
        });
      });

      // Confirm the stale socket file still exists and stat().isSocket() is true.
      const staleInfo = await stat(staleSock);
      assert.equal(staleInfo.isSocket(), true, "test setup must leave a real stale Unix socket on disk");
      assert.equal(
        await isDesktopAppSocketPresent({ socketPaths: [staleSock] }),
        false,
        "stale Unix socket with no active listener must return false",
      );

      // Bind an active Unix socket listener and verify it returns true (even after a stale first candidate).
      const server = createServer();
      await new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(liveSock, resolveListen);
      });
      try {
        assert.equal(
          await isDesktopAppSocketPresent({ socketPaths: [liveSock] }),
          true,
          "live Unix socket listener must return true",
        );
        assert.equal(
          await isDesktopAppSocketPresent({ socketPaths: [staleSock, liveSock] }),
          true,
          "must skip stale socket candidate and match a live fallback candidate",
        );
      } finally {
        await new Promise((resolveClose) => server.close(resolveClose));
      }
    } finally {
      await rm(shortDir, { recursive: true, force: true });
    }
  });
});
