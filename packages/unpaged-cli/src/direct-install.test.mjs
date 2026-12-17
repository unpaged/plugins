import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import {
  createArchiveCache,
  fetchPluginsArchive,
  inspectAntigravityDisk,
  inspectClaudeDisk,
  inspectCodexDisk,
  inspectCopilotDisk,
  installAntigravityDirect,
  installClaudeDirect,
  installCodexDirect,
  installCopilotDirect,
  parseCodexConfigState,
  parseJsonc,
  parseTarArchive,
  replaceDirectorySafely,
  upsertCodexConfigToml,
  writeFileAtomic,
} from "./direct-install.mjs";

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "unpaged-direct-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function writeOctal(buf, start, length, value) {
  const str = value.toString(8).padStart(length - 1, "0");
  buf.write(str, start, length - 1, "ascii");
  buf[start + length - 1] = 0;
}

function buildTarHeader({ name, mode = 0o644, size = 0, type = "0", prefix = "" }) {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(name, 0, Math.min(Buffer.byteLength(name), 100), "utf8");
  writeOctal(hdr, 100, 8, mode);
  writeOctal(hdr, 108, 8, 0);
  writeOctal(hdr, 116, 8, 0);
  writeOctal(hdr, 124, 12, size);
  writeOctal(hdr, 136, 12, 1_700_000_000);
  hdr.fill(0x20, 148, 156);
  hdr[156] = type.charCodeAt(0);
  hdr.write("ustar", 257, 5, "ascii");
  hdr.write("00", 263, 2, "ascii");
  if (prefix) {
    hdr.write(prefix, 345, Math.min(Buffer.byteLength(prefix), 155), "utf8");
  }
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  writeOctal(hdr, 148, 7, sum);
  hdr[155] = 0x20;
  return hdr;
}

function buildPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let total = Buffer.byteLength(body, "utf8") + String(Buffer.byteLength(body, "utf8")).length;
  while (true) {
    const candidate = `${total}${body}`;
    const actual = Buffer.byteLength(candidate, "utf8");
    if (actual === total) return Buffer.from(candidate, "utf8");
    total = actual;
  }
}

function buildTarBuffer(entries) {
  const blocks = [];
  for (const entry of entries) {
    const content = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content ?? "", "utf8");
    const header = buildTarHeader({
      name: entry.name,
      mode: entry.mode ?? (entry.type === "5" ? 0o755 : 0o644),
      size: content.length,
      type: entry.type ?? "0",
      prefix: entry.prefix ?? "",
    });
    blocks.push(header);
    if (content.length > 0) {
      blocks.push(content);
      const rem = content.length % 512;
      if (rem !== 0) {
        blocks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

function makeStandardPluginEntries({
  root = "plugins-main",
  commitSha = "a".repeat(40),
  agyVersion = "0.12.0",
  claudeVersion = "1.25.0",
  codexVersion = "0.15.1",
} = {}) {
  const entries = [
    {
      name: "pax_global_header",
      type: "g",
      content: buildPaxRecord("comment", commitSha),
    },
    { name: `${root}/`, type: "5" },
    {
      name: `${root}/README.md`,
      content: "# Unpaged Plugins\n",
    },
    {
      name: `${root}/plugins/unpaged-antigravity/plugin.json`,
      content: JSON.stringify({ name: "unpaged", version: agyVersion }),
    },
    {
      name: `${root}/plugins/unpaged-antigravity/monitors/run.sh`,
      mode: 0o755,
      content: "#!/bin/sh\necho ok\n",
    },
    {
      name: `${root}/plugins/unpaged/.claude-plugin/plugin.json`,
      content: JSON.stringify({ name: "unpaged", version: claudeVersion }),
    },
    {
      name: `${root}/plugins/unpaged/hooks/hooks.json`,
      content: JSON.stringify({ hooks: {} }),
    },
    {
      name: `${root}/plugins/unpaged-codex/.codex-plugin/plugin.json`,
      content: JSON.stringify({ name: "unpaged-codex", version: codexVersion }),
    },
    {
      name: `${root}/plugins/unpaged-codex/runtime/cli.mjs`,
      mode: 0o755,
      content: "export const ok = true;\n",
    },
  ];
  return entries;
}

describe("tarball parsing and archive fetch", () => {
  it("parses pax_global_header SHA, USTAR prefix, PAX extended path/size, and GNU long names", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const paxData = Buffer.concat([
      buildPaxRecord("path", "plugins-main/deep/pax-renamed-file.txt"),
      buildPaxRecord("size", "11"),
    ]);
    const tarBuf = buildTarBuffer([
      { name: "pax_global_header", type: "g", content: buildPaxRecord("comment", sha) },
      { name: "plugins-main/", type: "5" },
      { name: "ustar.json", prefix: "plugins-main/sub/dir", content: '{"ok":true}' },
      { name: "PaxHeader/ignored", type: "x", content: paxData },
      { name: "ignored", type: "0", content: "hello-world" },
      { name: "././@LongLink", type: "L", content: Buffer.from("plugins-main/very/long/gnu/name.txt\0", "utf8") },
      { name: "truncated-name", type: "0", content: "gnu-long" },
    ]);

    const archive = parseTarArchive(tarBuf);
    assert.equal(archive.commitSha, sha);
    assert.deepEqual(archive.readJsonFile("sub/dir/ustar.json"), { ok: true });
    const paxFile = archive.entries.find((e) => e.path === "deep/pax-renamed-file.txt");
    assert.equal(paxFile?.content.toString("utf8"), "hello-world");
    const gnuFile = archive.entries.find((e) => e.path === "very/long/gnu/name.txt");
    assert.equal(gnuFile?.content.toString("utf8"), "gnu-long");
  });

  it("rejects traversal paths, symlinks, hardlinks, devices, and oversized archives", () => {
    for (const bad of [
      [{ name: "plugins-main/../escape.txt", content: "x" }],
      [{ name: "/etc/passwd", content: "x" }],
      [{ name: "plugins-main/C:\\bad.txt", content: "x" }],
      [{ name: "plugins-main/C:bad.txt", content: "x" }],
      [{ name: "plugins-main/link", type: "2", content: "" }],
      [{ name: "plugins-main/hardlink", type: "1", content: "" }],
      [{ name: "plugins-main/dev", type: "3", content: "" }],
    ]) {
      assert.throws(() => parseTarArchive(buildTarBuffer(bad)));
    }

    const valid = buildTarBuffer([
      { name: "plugins-main/a.txt", content: "123456" },
      { name: "plugins-main/b.txt", content: "123456" },
    ]);
    assert.throws(() => parseTarArchive(valid, { maxExtractedBytes: 10 }), /maximum unpacked size/);
    assert.throws(() => parseTarArchive(valid, { maxFiles: 1 }), /too many files/);
  });

  it("fetches and caches compressed archives and handles HTTP or size errors", async () => {
    const tgz = gzipSync(buildTarBuffer(makeStandardPluginEntries()));
    let calls = 0;
    const getArchive = createArchiveCache(() =>
      fetchPluginsArchive({
        fetchImpl: async () => {
          calls++;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-length": String(tgz.length) }),
            arrayBuffer: async () => tgz,
          };
        },
      }),
    );

    const [a1, a2] = await Promise.all([getArchive(), getArchive()]);
    assert.equal(calls, 1);
    assert.equal(a1, a2);
    assert.equal(a1.readJsonFile("plugins/unpaged/.claude-plugin/plugin.json").version, "1.25.0");

    await assert.rejects(
      () =>
        fetchPluginsArchive({
          fetchImpl: async () => ({ ok: false, status: 503 }),
        }),
      /HTTP 503/,
    );
    await assert.rejects(
      () =>
        fetchPluginsArchive({
          maxCompressedBytes: 10,
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            headers: new Headers({ "content-length": String(tgz.length) }),
            arrayBuffer: async () => tgz,
          }),
        }),
      /maximum download size/,
    );
  });
});

describe("replaceDirectorySafely", () => {
  it("installs, replaces, and rolls back original directory if swap rename fails", async () => {
    await withTempDir(async (dir) => {
      const target = join(dir, "plugin");
      await replaceDirectorySafely(target, async (stage) => {
        await writeFile(join(stage, "v.txt"), "v1", "utf8");
      });
      assert.equal(await readFile(join(target, "v.txt"), "utf8"), "v1");

      await replaceDirectorySafely(target, async (stage) => {
        await writeFile(join(stage, "v.txt"), "v2", "utf8");
      });
      assert.equal(await readFile(join(target, "v.txt"), "utf8"), "v2");

      let renameCount = 0;
      const { rename: realRename } = await import("node:fs/promises");
      await assert.rejects(
        () =>
          replaceDirectorySafely(
            target,
            async (stage) => {
              await writeFile(join(stage, "v.txt"), "v3", "utf8");
            },
            {
              renameImpl: async (src, dst) => {
                renameCount++;
                if (renameCount === 2) {
                  const err = new Error("Simulated EPERM");
                  err.code = "EPERM";
                  throw err;
                }
                return realRename(src, dst);
              },
            },
          ),
        /Simulated EPERM/,
      );

      assert.equal(await readFile(join(target, "v.txt"), "utf8"), "v2");
      const leftover = (await import("node:fs/promises")).readdir(dir);
      assert.deepEqual(await leftover, ["plugin"]);
    });
  });
});

describe("Antigravity direct install and disk inspection", () => {
  it("extracts unpaged-antigravity cleanly, preserves permissions, and detects disabled state", async () => {
    await withTempDir(async (homeDir) => {
      const archive = parseTarArchive(buildTarBuffer(makeStandardPluginEntries({ agyVersion: "0.12.0" })));
      const getArchive = async () => archive;

      const before = await inspectAntigravityDisk({ homeDir });
      assert.deepEqual(before, { installed: false, version: null, dirName: null });

      const configPath = join(homeDir, ".gemini", "config", "config.json");
      await mkdir(join(homeDir, ".gemini", "config"), { recursive: true });
      const originalConfig = JSON.stringify({ plugins: { unpaged: { enabled: false } }, userSettings: { theme: "dark" } });
      await writeFile(configPath, originalConfig, "utf8");

      const prevUmask = process.umask?.(0o077);
      let res;
      try {
        res = await installAntigravityDirect({ homeDir, getArchive });
      } finally {
        if (prevUmask !== undefined) process.umask?.(prevUmask);
      }

      assert.equal(res.version, "0.12.0");
      assert.match(res.postInstallNote, /disabled in Customizations/);
      assert.equal(await readFile(configPath, "utf8"), originalConfig);

      const inspected = await inspectAntigravityDisk({ homeDir });
      assert.deepEqual(inspected, { installed: true, version: "0.12.0", dirName: "unpaged" });

      if (process.platform !== "win32") {
        const shStat = await stat(join(homeDir, ".gemini", "config", "plugins", "unpaged", "monitors", "run.sh"));
        assert.equal(shStat.mode & 0o100, 0o100);
      }
    });
  });

  it("refuses to create a duplicate unpaged plugin if Marketplace version exists under another dir", async () => {
    await withTempDir(async (homeDir) => {
      const marketplaceDir = join(homeDir, ".gemini", "config", "plugins", "-1870732469773246571");
      await mkdir(marketplaceDir, { recursive: true });
      await writeFile(join(marketplaceDir, "plugin.json"), JSON.stringify({ name: "unpaged", version: "0.11.0" }));

      const archive = parseTarArchive(buildTarBuffer(makeStandardPluginEntries()));
      await assert.rejects(
        () => installAntigravityDirect({ homeDir, getArchive: async () => archive }),
        /-1870732469773246571/,
      );
      await assert.rejects(() => lstat(join(homeDir, ".gemini", "config", "plugins", "unpaged")));
    });
  });
});

describe("Claude Code direct install and disk inspection", () => {
  it("installs and updates marketplace, cache, installed_plugins, known_marketplaces, and settings while respecting CLAUDE_CONFIG_DIR", async () => {
    await withTempDir(async (dir) => {
      const homeDir = join(dir, "home");
      const customClaude = join(dir, "custom-claude");
      const env = { CLAUDE_CONFIG_DIR: customClaude };
      await mkdir(join(customClaude, "plugins"), { recursive: true });

      const priorSettings = {
        theme: "dark",
        enabledPlugins: { "other@official": true },
        extraKnownMarketplaces: { official: { source: { source: "github", repo: "org/repo" } } },
      };
      await writeFile(join(customClaude, "settings.json"), JSON.stringify(priorSettings, null, 2));
      await writeFile(
        join(customClaude, "plugins", "installed_plugins.json"),
        JSON.stringify({
          version: 2,
          plugins: {
            "other@official": [{ scope: "user", installPath: "/tmp/other", version: "1.0.0" }],
            "unpaged@unpaged": [
              {
                scope: "user",
                installPath: "/tmp/old",
                version: "1.20.0",
                installedAt: "2026-01-01T00:00:00.000Z",
              },
              {
                scope: "project",
                installPath: "/repo/.claude/unpaged",
                version: "1.19.0",
              },
            ],
          },
        }),
      );

      const archive = parseTarArchive(buildTarBuffer(makeStandardPluginEntries({ claudeVersion: "1.25.0" })));
      const fixedNow = () => Date.parse("2026-12-05T10:00:00.000Z");
      const result = await installClaudeDirect({
        homeDir,
        env,
        getArchive: async () => archive,
        now: fixedNow,
      });
      assert.equal(result.version, "1.25.0");

      const inspected = await inspectClaudeDisk({ homeDir, env });
      assert.deepEqual(inspected, { installed: true, version: "1.25.0" });

      const settings = JSON.parse(await readFile(join(customClaude, "settings.json"), "utf8"));
      assert.equal(settings.theme, "dark");
      assert.equal(settings.enabledPlugins["other@official"], true);
      assert.equal(settings.enabledPlugins["unpaged@unpaged"], true);
      assert.equal(settings.extraKnownMarketplaces.official.source.repo, "org/repo");
      assert.equal(settings.extraKnownMarketplaces.unpaged.source.repo, "unpaged/plugins");

      const installed = JSON.parse(await readFile(join(customClaude, "plugins", "installed_plugins.json"), "utf8"));
      assert.equal(installed.plugins["other@official"][0].version, "1.0.0");
      assert.equal(installed.plugins["unpaged@unpaged"].length, 2);
      assert.equal(installed.plugins["unpaged@unpaged"][0].installedAt, "2026-01-01T00:00:00.000Z");
      assert.equal(installed.plugins["unpaged@unpaged"][0].lastUpdated, "2026-12-05T10:00:00.000Z");
      assert.equal(installed.plugins["unpaged@unpaged"][0].gitCommitSha, "a".repeat(40));
      assert.equal(installed.plugins["unpaged@unpaged"][1].scope, "project");

      const known = JSON.parse(await readFile(join(customClaude, "plugins", "known_marketplaces.json"), "utf8"));
      assert.equal(known.unpaged.installLocation, join(customClaude, "plugins", "marketplaces", "unpaged"));
    });
  });

  it("fails closed on corrupt JSON or unsupported installed_plugins schema version", async () => {
    await withTempDir(async (homeDir) => {
      const pluginsDir = join(homeDir, ".claude", "plugins");
      await mkdir(pluginsDir, { recursive: true });
      await writeFile(join(homeDir, ".claude", "settings.json"), "{bad-json");

      const archive = parseTarArchive(buildTarBuffer(makeStandardPluginEntries()));
      await assert.rejects(
        () => installClaudeDirect({ homeDir, getArchive: async () => archive }),
        /invalid JSON/,
      );

      await writeFile(join(homeDir, ".claude", "settings.json"), "{}");
      await writeFile(join(pluginsDir, "installed_plugins.json"), JSON.stringify({ version: 3, plugins: {} }));
      await assert.rejects(
        () => installClaudeDirect({ homeDir, getArchive: async () => archive }),
        /unsupported version 3/,
      );
      await assert.rejects(() => lstat(join(pluginsDir, "marketplaces", "unpaged")));
    });
  });

  it("preserves explicit user disable across updates and returns a reminder note", async () => {
    await withTempDir(async (homeDir) => {
      await mkdir(join(homeDir, ".claude"), { recursive: true });
      await writeFile(
        join(homeDir, ".claude", "settings.json"),
        JSON.stringify({ enabledPlugins: { "unpaged@unpaged": false } }, null, 2),
      );
      const archive = parseTarArchive(buildTarBuffer(makeStandardPluginEntries({ claudeVersion: "1.25.0" })));
      const res = await installClaudeDirect({ homeDir, getArchive: async () => archive });
      assert.match(res.postInstallNote, /currently disabled/);

      const settings = JSON.parse(await readFile(join(homeDir, ".claude", "settings.json"), "utf8"));
      assert.equal(settings.enabledPlugins["unpaged@unpaged"], false);
    });
  });

  it("updates project/local-scoped installs in place without promoting them to global user scope", async () => {
    await withTempDir(async (homeDir) => {
      const pluginsDir = join(homeDir, ".claude", "plugins");
      await mkdir(pluginsDir, { recursive: true });
      await writeFile(
        join(pluginsDir, "installed_plugins.json"),
        JSON.stringify({
          version: 2,
          plugins: {
            "unpaged@unpaged": [
              {
                scope: "project",
                projectPath: "/tmp/some-repo",
                installPath: join(pluginsDir, "cache", "unpaged", "unpaged", "1.20.0"),
                version: "1.20.0",
                installedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          },
        }),
      );

      const archive = parseTarArchive(
        buildTarBuffer(makeStandardPluginEntries({ commitSha: "c".repeat(40), claudeVersion: "1.25.0" })),
      );
      const res = await installClaudeDirect({ homeDir, getArchive: async () => archive });
      assert.equal(res.version, "1.25.0");
      assert.equal(res.postInstallNote, null);

      const installed = JSON.parse(await readFile(join(pluginsDir, "installed_plugins.json"), "utf8"));
      assert.equal(installed.plugins["unpaged@unpaged"].length, 1);
      assert.equal(installed.plugins["unpaged@unpaged"][0].scope, "project");
      assert.equal(installed.plugins["unpaged@unpaged"][0].projectPath, "/tmp/some-repo");
      assert.equal(installed.plugins["unpaged@unpaged"][0].version, "1.25.0");
      assert.equal(installed.plugins["unpaged@unpaged"][0].gitCommitSha, "c".repeat(40));
      assert.equal(
        installed.plugins["unpaged@unpaged"][0].installPath,
        join(pluginsDir, "cache", "unpaged", "unpaged", "1.25.0"),
      );
      await assert.rejects(() => lstat(join(homeDir, ".claude", "settings.json")));
    });
  });
});

describe("Codex TOML editor, direct install, and disk inspection", () => {
  it("creates, preserves comments/multiline strings/CRLF/disabled state, inserts missing enabled, and rejects conflicts", () => {
    const fresh = upsertCodexConfigToml("");
    assert.match(fresh, /\[marketplaces\.unpaged\]/);
    assert.match(fresh, /source_type = "git"/);
    assert.match(fresh, /\[plugins\."unpaged-codex@unpaged"\]\nenabled = true/);
    assert.equal(upsertCodexConfigToml(fresh), fresh);

    const complex = [
      "# Top comment",
      'model = "gpt-5.4"',
      'prompt = """',
      "[marketplaces.unpaged]",
      '[plugins."unpaged-codex@unpaged"]',
      '"""',
      "arr = [",
      "[1, 2]",
      "]",
      "",
      "[marketplaces.'unpaged']",
      'source_type = "local"',
      "",
      "[plugins.'unpaged-codex@unpaged']",
      "enabled = false # keep note",
      "",
    ].join("\r\n");

    const updated = upsertCodexConfigToml(complex);
    assert.ok(updated.includes("\r\n"), "preserves CRLF line endings");
    assert.ok(updated.includes("# Top comment"));
    assert.ok(updated.includes('prompt = """\r\n[marketplaces.unpaged]\r\n[plugins."unpaged-codex@unpaged"]\r\n"""'));
    assert.ok(updated.includes('source = "https://github.com/unpaged/plugins.git"'));
    assert.ok(updated.includes('source_type = "git"'));
    assert.ok(updated.includes("enabled = false # keep note"));
    const state = parseCodexConfigState(updated);
    assert.equal(state.valid, true);
    assert.equal(state.hasMarketplace, true);
    assert.equal(state.hasPlugin, true);
    assert.equal(state.pluginEnabled, false);

    const missingEnabledKey = upsertCodexConfigToml('[plugins."unpaged-codex@unpaged"]\n');
    assert.match(missingEnabledKey, /\[plugins\."unpaged-codex@unpaged"\]\nenabled = true/);

    assert.throws(
      () => upsertCodexConfigToml('[marketplaces]\nunpaged = { source_type = "git" }\n'),
      /conflicting/,
    );
    assert.throws(
      () => upsertCodexConfigToml('[plugins]\n"unpaged-codex@unpaged" = { enabled = true }\n'),
      /conflicting/,
    );
    assert.throws(
      () => upsertCodexConfigToml('marketplaces.unpaged.source_type = "git"\n'),
      /conflicting root key/,
    );
  });

  it("extracts cache + marketplace metadata, picks highest semver, preserves disabled config, and respects CODEX_HOME", async () => {
    await withTempDir(async (dir) => {
      const homeDir = join(dir, "home");
      const codexHome = join(dir, "custom-codex");
      const env = { CODEX_HOME: codexHome };

      const archive = parseTarArchive(
        buildTarBuffer(makeStandardPluginEntries({ commitSha: "b".repeat(40), codexVersion: "0.15.1" })),
      );
      const res = await installCodexDirect({ homeDir, env, getArchive: async () => archive });
      assert.equal(res.version, "0.15.1");
      assert.match(res.postInstallNote, /\/hooks/);

      // Simulate an older version dir alongside 0.15.1 to verify highest-semver sorting.
      const oldDir = join(codexHome, "plugins", "cache", "unpaged", "unpaged-codex", "0.9.0", ".codex-plugin");
      await mkdir(oldDir, { recursive: true });
      await writeFile(join(oldDir, "plugin.json"), JSON.stringify({ name: "unpaged-codex", version: "0.9.0" }));

      const inspected = await inspectCodexDisk({ homeDir, env });
      assert.deepEqual(inspected, { installed: true, version: "0.15.1" });

      const meta = JSON.parse(
        await readFile(join(codexHome, ".tmp", "marketplaces", "unpaged", ".codex-marketplace-install.json"), "utf8"),
      );
      assert.equal(meta.revision, "b".repeat(40));
      assert.equal(meta.source, "https://github.com/unpaged/plugins.git");

      // Disabled in config.toml reports installed: false and stays disabled on update.
      await writeFile(join(codexHome, "config.toml"), '[plugins."unpaged-codex@unpaged"]\nenabled = false\n');
      assert.deepEqual(await inspectCodexDisk({ homeDir, env }), { installed: false, version: null });

      const disabledRes = await installCodexDirect({ homeDir, env, getArchive: async () => archive });
      assert.match(disabledRes.postInstallNote, /currently disabled/);
      const tomlAfter = await readFile(join(codexHome, "config.toml"), "utf8");
      assert.match(tomlAfter, /enabled = false/);
      assert.doesNotMatch(tomlAfter, /enabled = true/);
      // Older sibling version cache should have been pruned on update.
      await assert.rejects(() => lstat(join(codexHome, "plugins", "cache", "unpaged", "unpaged-codex", "0.9.0")));
    });
  });

  it("follows symlinked config files without replacing the symlink", async (t) => {
    await withTempDir(async (dir) => {
      const dotfilesDir = join(dir, "dotfiles");
      const codexHome = join(dir, "codex-home");
      const claudeDir = join(dir, "claude-dir");
      await mkdir(dotfilesDir, { recursive: true });
      await mkdir(codexHome, { recursive: true });
      await mkdir(claudeDir, { recursive: true });

      const realCodexConfig = join(dotfilesDir, "config.toml");
      const realClaudeSettings = join(dotfilesDir, "settings.json");
      await writeFile(realCodexConfig, 'model = "gpt-5.4"\n', "utf8");
      await writeFile(realClaudeSettings, JSON.stringify({ theme: "dark" }, null, 2), "utf8");

      const linkedCodexConfig = join(codexHome, "config.toml");
      const linkedClaudeSettings = join(claudeDir, "settings.json");
      const danglingLink = join(dir, "dangling.txt");
      const danglingTarget = join(dotfilesDir, "created-later.txt");

      try {
        await symlink(realCodexConfig, linkedCodexConfig);
        await symlink(realClaudeSettings, linkedClaudeSettings);
        await symlink(danglingTarget, danglingLink);
      } catch (error) {
        if (process.platform === "win32" && (error?.code === "EPERM" || error?.code === "EACCES")) {
          t.skip("Windows symlink creation requires Developer Mode or Administrator privilege");
          return;
        }
        throw error;
      }

      const archive = parseTarArchive(buildTarBuffer(makeStandardPluginEntries()));
      await installCodexDirect({ homeDir: dir, env: { CODEX_HOME: codexHome }, getArchive: async () => archive });
      await installClaudeDirect({ homeDir: dir, env: { CLAUDE_CONFIG_DIR: claudeDir }, getArchive: async () => archive });
      await writeFileAtomic(danglingLink, "written-via-dangling-link\n");

      assert.equal((await lstat(linkedCodexConfig)).isSymbolicLink(), true);
      assert.equal((await lstat(linkedClaudeSettings)).isSymbolicLink(), true);
      assert.equal((await lstat(danglingLink)).isSymbolicLink(), true);

      const updatedToml = await readFile(realCodexConfig, "utf8");
      assert.match(updatedToml, /model = "gpt-5\.4"/);
      assert.match(updatedToml, /\[plugins\."unpaged-codex@unpaged"\]/);

      const updatedSettings = JSON.parse(await readFile(realClaudeSettings, "utf8"));
      assert.equal(updatedSettings.theme, "dark");
      assert.equal(updatedSettings.enabledPlugins["unpaged@unpaged"], true);

      assert.equal(await readFile(danglingTarget, "utf8"), "written-via-dangling-link\n");
    });
  });
});

describe("GitHub Copilot JSONC handling, direct install, and disk inspection", () => {
  it("parses JSONC with comments, URLs inside strings, and trailing commas while failing closed on malformed input", () => {
    const parsed = parseJsonc(
      [
        "// User settings belong in settings.json.",
        "// Managed automatically.",
        "{",
        '  "url": "https://unpaged.io//keep/*not-a-comment*/",',
        "  /* block comment */",
        '  "items": [1, 2,],',
        "}",
      ].join("\n"),
    );
    assert.deepEqual(parsed, {
      url: "https://unpaged.io//keep/*not-a-comment*/",
      items: [1, 2],
    });
    assert.throws(() => parseJsonc('{"a": 1 /* unterminated'), /unterminated block comment/);
    assert.throws(() => parseJsonc('{"a": 1/*split*/2}'));
  });

  it("installs and updates Copilot directly, preserving JSONC comments, other plugins, disabled state, legacy installed_plugins, and COPILOT_HOME", async () => {
    await withTempDir(async (dir) => {
      const homeDir = join(dir, "home");
      const copilotHome = join(dir, "custom-copilot");
      const env = { COPILOT_HOME: copilotHome };
      await mkdir(copilotHome, { recursive: true });

      const header = [
        "// User settings belong in settings.json.",
        "// This file is managed automatically.",
      ].join("\n");
      await writeFile(
        join(copilotHome, "config.json"),
        `${header}\n${JSON.stringify(
          {
            firstLaunchAt: "2026-07-29T16:56:48.858Z",
            trustedFolders: ["/repo/a"],
            installedPlugins: [
              {
                name: "paddle",
                marketplace: "claude-community",
                installed_at: "2026-11-02T20:22:30.304Z",
                enabled: false,
                cache_path: "/tmp/paddle",
              },
              {
                name: "unpaged",
                marketplace: "unpaged",
                version: "1.14.0",
                installed_at: "2026-11-11T21:03:07.000Z",
                cache_path: join(copilotHome, "installed-plugins", "unpaged", "unpaged"),
                enabled: true,
              },
            ],
            installed_plugins: [
              {
                name: "unpaged",
                marketplace: "unpaged",
                version: "1.14.0",
                installed_at: "2026-11-11T21:03:07.000Z",
                cache_path: join(copilotHome, "installed-plugins", "unpaged", "unpaged"),
                enabled: true,
              },
            ],
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await writeFile(
        join(copilotHome, "settings.json"),
        JSON.stringify(
          {
            autoTier: "intelligence",
            extraKnownMarketplaces: {
              other: { source: { source: "github", repo: "org/other" } },
            },
            enabledPlugins: { "other@other": true },
          },
          null,
          2,
        ),
        "utf8",
      );

      // Before files are extracted, disk inspection reports not installed because cache_path does not exist.
      assert.deepEqual(await inspectCopilotDisk({ homeDir, env }), { installed: false, version: null });

      const archiveV1 = parseTarArchive(buildTarBuffer(makeStandardPluginEntries({ claudeVersion: "1.27.1" })));
      const fixedNow = () => Date.parse("2026-12-17T12:00:00.000Z");
      const res = await installCopilotDirect({
        homeDir,
        env,
        getArchive: async () => archiveV1,
        now: fixedNow,
      });
      assert.equal(res.version, "1.27.1");
      assert.equal(res.postInstallNote, null);

      assert.deepEqual(await inspectCopilotDisk({ homeDir, env }), { installed: true, version: "1.27.1" });

      const rawConfig = await readFile(join(copilotHome, "config.json"), "utf8");
      assert.ok(rawConfig.startsWith(`${header}\n`), "preserves leading JSONC comments in config.json");
      const config = parseJsonc(rawConfig);
      assert.equal(config.firstLaunchAt, "2026-07-29T16:56:48.858Z");
      assert.deepEqual(config.trustedFolders, ["/repo/a"]);
      assert.equal(config.installedPlugins.length, 2);
      assert.equal(config.installedPlugins[0].name, "paddle");
      const unpagedEntry = config.installedPlugins[1];
      assert.equal(unpagedEntry.name, "unpaged");
      assert.equal(unpagedEntry.marketplace, "unpaged");
      assert.equal(unpagedEntry.version, "1.27.1");
      assert.equal(unpagedEntry.installed_at, "2026-11-11T21:03:07.000Z");
      assert.equal(unpagedEntry.cache_path, join(copilotHome, "installed-plugins", "unpaged", "unpaged"));
      assert.match(unpagedEntry.source_sha, /^[0-9a-f]{64}$/);
      assert.equal(unpagedEntry.enabled, true);
      assert.equal(config.installed_plugins[0].version, "1.27.1");

      const settings = JSON.parse(await readFile(join(copilotHome, "settings.json"), "utf8"));
      assert.equal(settings.autoTier, "intelligence");
      assert.equal(settings.extraKnownMarketplaces.other.source.repo, "org/other");
      assert.equal(settings.extraKnownMarketplaces.unpaged.source.repo, "unpaged/plugins");
      assert.equal(settings.enabledPlugins["other@other"], true);
      assert.equal(settings.enabledPlugins["unpaged@unpaged"], true);

      // Explicit user disable in settings.json is preserved independently across updates and re-enabling sticks.
      settings.enabledPlugins["unpaged@unpaged"] = false;
      await writeFile(join(copilotHome, "settings.json"), JSON.stringify(settings, null, 2), "utf8");
      const archiveV2 = parseTarArchive(buildTarBuffer(makeStandardPluginEntries({ claudeVersion: "1.28.0" })));
      const disabledSettingsRes = await installCopilotDirect({
        homeDir,
        env,
        getArchive: async () => archiveV2,
        now: fixedNow,
      });
      assert.equal(disabledSettingsRes.version, "1.28.0");
      assert.match(disabledSettingsRes.postInstallNote, /currently disabled/);
      const cfgAfterSettingsDisable = parseJsonc(await readFile(join(copilotHome, "config.json"), "utf8"));
      const unpagedAfterSettingsDisable = cfgAfterSettingsDisable.installedPlugins.find((p) => p.name === "unpaged");
      assert.equal(unpagedAfterSettingsDisable.enabled, true, "does not clobber independent config.json flag");
      assert.equal(unpagedAfterSettingsDisable.version, "1.28.0");
      assert.notEqual(unpagedAfterSettingsDisable.source_sha, unpagedEntry.source_sha);
      const settingsAfterDisable = JSON.parse(await readFile(join(copilotHome, "settings.json"), "utf8"));
      assert.equal(settingsAfterDisable.enabledPlugins["unpaged@unpaged"], false);

      // Re-enabling only settings.json stays enabled on the next update.
      settingsAfterDisable.enabledPlugins["unpaged@unpaged"] = true;
      await writeFile(join(copilotHome, "settings.json"), JSON.stringify(settingsAfterDisable, null, 2), "utf8");
      const reenabledSettingsRes = await installCopilotDirect({
        homeDir,
        env,
        getArchive: async () => archiveV2,
        now: fixedNow,
      });
      assert.equal(reenabledSettingsRes.postInstallNote, null);
      assert.equal(
        JSON.parse(await readFile(join(copilotHome, "settings.json"), "utf8")).enabledPlugins["unpaged@unpaged"],
        true,
      );

      // Mirror case: disabling only config.json entry -> update -> re-enabling config.json entry stays enabled.
      cfgAfterSettingsDisable.installedPlugins.find((p) => p.name === "unpaged").enabled = false;
      await writeFile(
        join(copilotHome, "config.json"),
        `${header}\n${JSON.stringify(cfgAfterSettingsDisable, null, 2)}\n`,
        "utf8",
      );
      const disabledConfigRes = await installCopilotDirect({
        homeDir,
        env,
        getArchive: async () => archiveV2,
        now: fixedNow,
      });
      assert.match(disabledConfigRes.postInstallNote, /currently disabled/);
      assert.equal(
        parseJsonc(await readFile(join(copilotHome, "config.json"), "utf8")).installedPlugins.find(
          (p) => p.name === "unpaged",
        ).enabled,
        false,
      );
      assert.equal(
        JSON.parse(await readFile(join(copilotHome, "settings.json"), "utf8")).enabledPlugins["unpaged@unpaged"],
        true,
      );

      const cfgToReenable = parseJsonc(await readFile(join(copilotHome, "config.json"), "utf8"));
      cfgToReenable.installedPlugins.find((p) => p.name === "unpaged").enabled = true;
      await writeFile(
        join(copilotHome, "config.json"),
        `${header}\n${JSON.stringify(cfgToReenable, null, 2)}\n`,
        "utf8",
      );
      const reenabledConfigRes = await installCopilotDirect({
        homeDir,
        env,
        getArchive: async () => archiveV2,
        now: fixedNow,
      });
      assert.equal(reenabledConfigRes.postInstallNote, null);
      assert.equal(
        parseJsonc(await readFile(join(copilotHome, "config.json"), "utf8")).installedPlugins.find(
          (p) => p.name === "unpaged",
        ).enabled,
        true,
      );
    });
  });

  it("preserves user comments in settings.json when already configured and fails closed before extraction if comments block an update", async () => {
    await withTempDir(async (dir) => {
      const archive = parseTarArchive(buildTarBuffer(makeStandardPluginEntries({ claudeVersion: "1.27.1" })));

      // Already configured settings.json with inline JSONC comments is skipped untouched on update.
      const configuredHome = join(dir, "configured");
      await mkdir(join(configuredHome, ".copilot"), { recursive: true });
      const commentedSettings = [
        "{",
        "  // keep this pinned during evaluation",
        '  "autoTier": "intelligence", /* team default */',
        '  "extraKnownMarketplaces": {',
        '    "unpaged": { "source": { "source": "github", "repo": "unpaged/plugins" } },',
        "  },",
        '  "enabledPlugins": { "unpaged@unpaged": true },',
        "}",
        "",
      ].join("\n");
      const configuredSettingsPath = join(configuredHome, ".copilot", "settings.json");
      await writeFile(configuredSettingsPath, commentedSettings, "utf8");

      const res = await installCopilotDirect({
        homeDir: configuredHome,
        getArchive: async () => archive,
        now: () => Date.parse("2026-12-17T12:00:00.000Z"),
      });
      assert.equal(res.version, "1.27.1");
      assert.equal(await readFile(configuredSettingsPath, "utf8"), commentedSettings);

      // Unconfigured settings.json with inline body comments fails closed before extracting files.
      const unconfiguredHome = join(dir, "unconfigured");
      await mkdir(join(unconfiguredHome, ".copilot"), { recursive: true });
      const unconfiguredCommented = '{\n  // user preference\n  "autoTier": "intelligence"\n}\n';
      const unconfiguredSettingsPath = join(unconfiguredHome, ".copilot", "settings.json");
      await writeFile(unconfiguredSettingsPath, unconfiguredCommented, "utf8");

      await assert.rejects(
        () => installCopilotDirect({ homeDir: unconfiguredHome, getArchive: async () => archive }),
        /Cannot update Copilot settings\.json.*inline comments or trailing commas/,
      );
      assert.equal(await readFile(unconfiguredSettingsPath, "utf8"), unconfiguredCommented);
      await assert.rejects(() =>
        lstat(join(unconfiguredHome, ".copilot", "installed-plugins", "unpaged", "unpaged")),
      );
    });
  });

  it("installs fresh Copilot config and settings when absent and fails closed on corrupt config.json", async () => {
    await withTempDir(async (homeDir) => {
      const archive = parseTarArchive(buildTarBuffer(makeStandardPluginEntries({ claudeVersion: "1.27.1" })));
      const res = await installCopilotDirect({
        homeDir,
        getArchive: async () => archive,
        now: () => Date.parse("2026-12-17T12:00:00.000Z"),
      });
      assert.equal(res.version, "1.27.1");
      assert.deepEqual(await inspectCopilotDisk({ homeDir }), { installed: true, version: "1.27.1" });

      const corruptHome = join(homeDir, "corrupt");
      await mkdir(join(corruptHome, ".copilot"), { recursive: true });
      await writeFile(join(corruptHome, ".copilot", "config.json"), "{not valid", "utf8");
      await assert.rejects(
        () => installCopilotDirect({ homeDir: corruptHome, getArchive: async () => archive }),
        /invalid JSON/,
      );
      await assert.rejects(() => lstat(join(corruptHome, ".copilot", "installed-plugins", "unpaged", "unpaged")));
    });
  });

  it("follows symlinked Copilot config.json and settings.json without replacing symlinks", async (t) => {
    await withTempDir(async (dir) => {
      const dotfilesDir = join(dir, "dotfiles");
      const copilotHome = join(dir, "copilot-home");
      await mkdir(dotfilesDir, { recursive: true });
      await mkdir(copilotHome, { recursive: true });

      const realConfig = join(dotfilesDir, "config.json");
      const realSettings = join(dotfilesDir, "settings.json");
      await writeFile(realConfig, "// managed\n{}\n", "utf8");
      await writeFile(realSettings, JSON.stringify({ autoTier: "intelligence" }, null, 2), "utf8");

      const linkedConfig = join(copilotHome, "config.json");
      const linkedSettings = join(copilotHome, "settings.json");

      try {
        await symlink(realConfig, linkedConfig);
        await symlink(realSettings, linkedSettings);
      } catch (error) {
        if (process.platform === "win32" && (error?.code === "EPERM" || error?.code === "EACCES")) {
          t.skip("Windows symlink creation requires Developer Mode or Administrator privilege");
          return;
        }
        throw error;
      }

      const archive = parseTarArchive(buildTarBuffer(makeStandardPluginEntries({ claudeVersion: "1.27.1" })));
      await installCopilotDirect({ homeDir: dir, env: { COPILOT_HOME: copilotHome }, getArchive: async () => archive });

      assert.equal((await lstat(linkedConfig)).isSymbolicLink(), true);
      assert.equal((await lstat(linkedSettings)).isSymbolicLink(), true);
      const updatedConfigRaw = await readFile(realConfig, "utf8");
      assert.ok(updatedConfigRaw.startsWith("// managed\n"));
      assert.equal(parseJsonc(updatedConfigRaw).installedPlugins[0].version, "1.27.1");
      const updatedSettings = JSON.parse(await readFile(realSettings, "utf8"));
      assert.equal(updatedSettings.autoTier, "intelligence");
      assert.equal(updatedSettings.enabledPlugins["unpaged@unpaged"], true);
    });
  });
});
