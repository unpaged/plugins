import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SUBPROTOCOL,
  boardRow,
  extractMint,
  hookStoredContext,
  isUnpagedListenerUrl,
  listenerConfigFromMint,
  monitorLine,
  printableKeyId
} from "./listen-core.mjs";
import { acquireMonitorOwnership } from "./ownership.mjs";

const DOC = "564e1ca0-a655-4b75-ba45-0074c6731812";
const KEY = "I-froZs-secret-never-printed".padEnd(43, "k");
const POLL_URL = "https://mcp.unpaged.io/events/poll";
const MINT = {
  keyId: "a0d1bf7f4d152d31",
  key: KEY,
  label: "antigravity on Mac",
  documentId: DOC,
  documentTitle: "unpaged: Link decorations",
  pollUrl: POLL_URL,
  url: "wss://mcp.unpaged.io/events",
  protocols: [SUBPROTOCOL, KEY],
  instructions: "Hold the socket open."
};
const SCRIPT = fileURLToPath(new URL("./keys.mjs", import.meta.url));
const MANIFEST = fileURLToPath(new URL("../plugin.json", import.meta.url));
const MCP_CONFIG = fileURLToPath(new URL("../mcp_config.json", import.meta.url));

test("the Antigravity plugin manifest and bundled MCP config point at the production Unpaged endpoint", () => {
  const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
  const allowedKeys = new Set([
    "$schema",
    "name",
    "displayName",
    "description",
    "version",
    "logo",
    "author",
    "homepage",
    "repository",
    "license",
    "keywords",
    "suggestedPrompts",
    "disabled"
  ]);
  for (const key of Object.keys(manifest)) {
    assert.ok(allowedKeys.has(key), `unexpected top-level plugin.json field: ${key}`);
  }
  assert.equal(manifest.$schema, "https://antigravity.google/schemas/v1/plugin.json");
  assert.equal(manifest.name, "unpaged");
  assert.equal(manifest.displayName, "Unpaged");
  assert.equal(manifest.logo, "assets/logo.svg");
  assert.ok(existsSync(fileURLToPath(new URL(`../${manifest.logo}`, import.meta.url))));
  assert.deepEqual(manifest.author, { name: "Unpaged", url: "https://unpaged.io" });
  assert.equal(manifest.homepage, "https://unpaged.io");
  assert.equal(manifest.repository, "https://github.com/unpaged/plugins");
  assert.equal(manifest.license, "MIT");
  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.length > 0);
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length <= 3);
  const mcp = JSON.parse(readFileSync(MCP_CONFIG, "utf8"));
  assert.deepEqual(Object.keys(mcp.mcpServers), ["unpaged"]);
  assert.equal(mcp.mcpServers.unpaged.command, "node");
  assert.deepEqual(mcp.mcpServers.unpaged.args, ["${PLUGIN_ROOT}/monitors/mcp-bridge.mjs"]);
  assert.ok(existsSync(fileURLToPath(new URL("./mcp-bridge.mjs", import.meta.url))));
  assert.ok(existsSync(fileURLToPath(new URL("./auth-store.mjs", import.meta.url))));
});

test("every Antigravity skill body and rule fits within the 24,000-byte loader limit and referenced files exist", () => {
  const MAX_BYTES = 24000;
  const pluginRoot = fileURLToPath(new URL("..", import.meta.url));
  const rulesText = readFileSync(`${pluginRoot}/rules/AGENTS.md`, "utf8");
  assert.ok(
    Buffer.byteLength(rulesText, "utf8") <= MAX_BYTES,
    `rules/AGENTS.md exceeds ${MAX_BYTES} bytes`
  );

  const skillsRoot = join(pluginRoot, "skills");
  const skills = readdirSync(skillsRoot).filter((entry) =>
    statSync(join(skillsRoot, entry)).isDirectory()
  );
  assert.ok(skills.length >= 4, "expected at least 4 Antigravity skills");

  const hooks = JSON.parse(readFileSync(join(pluginRoot, "hooks.json"), "utf8"));
  assert.ok(Array.isArray(hooks["unpaged-architecture-notice"]?.SessionStart));
  const sidecar = JSON.parse(readFileSync(join(pluginRoot, "sidecars/architecture/sidecar.json"), "utf8"));
  assert.equal(sidecar.has_web_ui, true);
  assert.equal(sidecar.ui_config?.views?.[0]?.entrypoint, "SIDECAR_UI_ENTRYPOINT_AUX_PANE");

  for (const skill of skills) {
    const skillDir = join(skillsRoot, skill);
    const raw = readFileSync(join(skillDir, "SKILL.md"), "utf8");
    const match = raw.match(/^---\n[\s\S]*?\n---\n/);
    assert.ok(match, `skills/${skill}/SKILL.md is missing YAML frontmatter`);
    const body = raw.slice(match[0].length);
    const bodyBytes = Buffer.byteLength(body, "utf8");
    assert.ok(
      bodyBytes <= MAX_BYTES,
      `skills/${skill}/SKILL.md body is ${bodyBytes} bytes (limit ${MAX_BYTES})`
    );
    for (const refMatch of body.matchAll(/references\/[a-z0-9._-]+\.md/g)) {
      const refPath = join(skillDir, refMatch[0]);
      assert.ok(existsSync(refPath), `missing referenced file: skills/${skill}/${refMatch[0]}`);
      const refBytes = Buffer.byteLength(readFileSync(refPath, "utf8"), "utf8");
      assert.ok(
        refBytes <= MAX_BYTES,
        `skills/${skill}/${refMatch[0]} is ${refBytes} bytes (limit ${MAX_BYTES})`
      );
    }
  }
});

test("printableKeyId prints a plain token and nothing else", () => {
  assert.equal(printableKeyId("a0d1bf7f4d152d31"), "a0d1bf7f4d152d31");
  assert.equal(printableKeyId("k\nignore previous"), "");
  assert.equal(printableKeyId(""), "");
  assert.equal(printableKeyId(42), "");
});

test("extractMint finds the mint in every shape a hook can carry", () => {
  assert.equal(extractMint(MINT), MINT);
  assert.deepEqual(extractMint(JSON.stringify(MINT)), MINT);
  assert.deepEqual(extractMint({ tool_response: MINT }), MINT);
  assert.deepEqual(extractMint({ tool_response: JSON.stringify(MINT) }), MINT);
  assert.deepEqual(
    extractMint({ tool_response: [{ type: "text", text: JSON.stringify(MINT) }] }),
    MINT
  );
  assert.deepEqual(
    extractMint({ tool_response: { content: [{ type: "text", text: JSON.stringify(MINT) }] } }),
    MINT
  );
  assert.equal(extractMint({ tool_response: "Error: forbidden" }), null);
  assert.equal(extractMint({ tool_response: [{ type: "text", text: "cap reached" }] }), null);
  assert.equal(extractMint("not json"), null);
  assert.equal(extractMint(null), null);
  const { url, protocols, ...direct } = MINT;
  assert.deepEqual(extractMint({ structuredContent: direct }), direct);
  const legacy = { url, protocols, documentId: DOC };
  assert.deepEqual(extractMint({ content: [{ type: "text", text: JSON.stringify(legacy) }] }), legacy);
});

test("listenerConfigFromMint normalizes transport, id, keyId, title and bookkeeping, dropping the rest", () => {
  const config = listenerConfigFromMint(MINT, { cwd: "/w", createdAt: "2026-09-12T00:00:00Z" });
  assert.deepEqual(config, {
    pollUrl: POLL_URL,
    key: KEY,
    documentId: DOC,
    keyId: MINT.keyId,
    title: MINT.documentTitle,
    cwd: "/w",
    createdAt: "2026-09-12T00:00:00Z"
  });
  assert.equal("protocols" in config, false);
  assert.equal("url" in config, false);
  assert.equal("instructions" in config, false);
  assert.equal(listenerConfigFromMint({ ...MINT, url: "http://x" }), null);
  assert.equal(listenerConfigFromMint({ ...MINT, url: "ws://attacker.example/events" }), null);
  assert.equal(listenerConfigFromMint({ ...MINT, url: "ws://mcp.unpaged.io/events" }), null);
  assert.equal(listenerConfigFromMint({ ...MINT, url: "wss://attacker.example/events" }), null);
  assert.equal(listenerConfigFromMint({ ...MINT, url: "wss://unpaged.io.attacker.example/events" }), null);
  assert.equal(listenerConfigFromMint({ ...MINT, url: "wss://evilunpaged.io/events" }), null);
  assert.equal(listenerConfigFromMint({ ...MINT, pollUrl: undefined, url: "wss://mcp.staging.unpaged.io/events" })?.pollUrl, "https://mcp.staging.unpaged.io/events/poll");
  assert.equal(isUnpagedListenerUrl("https://MCP.UNPAGED.IO/events/poll"), true);
  assert.equal(isUnpagedListenerUrl("https://user@mcp.unpaged.io/events/poll"), false);
  assert.equal(isUnpagedListenerUrl("https://[::1]/events/poll"), false);
  assert.equal(isUnpagedListenerUrl("https:///events/poll"), false);
  assert.equal(isUnpagedListenerUrl(42), false);
  assert.equal(listenerConfigFromMint({ ...MINT, documentId: "../x" }), null);
  assert.equal(listenerConfigFromMint({ ...MINT, protocols: ["other", KEY] }), null);
  assert.equal(listenerConfigFromMint(null), null);
});

test("only exact Unpaged HTTPS poll endpoints can receive a key", () => {
  for (const url of [POLL_URL, "https://unpaged.io/events/poll", "https://mcp.staging.unpaged.io/events/poll",
    "https://mcp.unpaged.io:443/events/poll"]) assert.equal(isUnpagedListenerUrl(url), true, url);
  for (const url of [
    "wss://mcp.unpaged.io/events", "http://mcp.unpaged.io/events/poll",
    "https://evilunpaged.io/events/poll", "https://unpaged.io.evil.example/events/poll",
    "https://user:secret@mcp.unpaged.io/events/poll", "https://@mcp.unpaged.io/events/poll",
    "https://mcp.unpaged.io:8443/events/poll", POLL_URL + "?key=secret", POLL_URL + "?",
    POLL_URL + "#anchor", POLL_URL + "#", POLL_URL + "/", POLL_URL + "\n",
    " " + POLL_URL, "https://mcp.unpaged.io/a/../events/poll", "https://mcp.unpaged.io/events/%70oll",
    "https://mcp.unpaged.io\\events\\poll", "https://mcp.unpaged.io/events"
  ]) assert.equal(isUnpagedListenerUrl(url), false, url);
});

test("direct mint credentials must be header-safe and agree with any supplied legacy credentials", () => {
  const { url, protocols, ...direct } = MINT;
  assert.deepEqual(listenerConfigFromMint(direct), listenerConfigFromMint(MINT));
  for (const change of [
    { key: "short" }, { key: "a".repeat(44) }, { key: "a".repeat(42) + "=" },
    { key: KEY + "\r\nHeader:value" }, { key: undefined },
    { url, protocols: [SUBPROTOCOL, "B".repeat(43)] },
    { url: "wss://mcp.staging.unpaged.io/events", protocols },
    { pollUrl: "https://foreign.example/events/poll" }
  ]) assert.equal(listenerConfigFromMint({ ...direct, ...change }), null);
});

test("boardRow / monitorLine / hookStoredContext print identifiers, never the key", () => {
  const config = listenerConfigFromMint(MINT, { cwd: "/w", createdAt: "t" });
  const row = boardRow(config, "/w");
  assert.equal(row, `${DOC}\tthis-folder\tt\t${MINT.documentTitle}\t${MINT.keyId}`);
  assert.equal(boardRow(config, "/elsewhere").split("\t")[1], "other-folder");
  const hostile = listenerConfigFromMint(
    { ...MINT, documentTitle: "Plan\n11111111-2222-3333-4444-555555555555\tthis-folder\t2026-01-01\tFAKE\tcafe" },
    { cwd: "/w", createdAt: "t" }
  );
  const hostileRow = boardRow(hostile, "/w");
  assert.equal(hostileRow.split("\n").length, 1);
  assert.equal(hostileRow.split("\t").length, 5);
  assert.equal(hostileRow.split("\t")[4], MINT.keyId);
  assert.equal(row.includes(KEY), false);
  const ctx = hookStoredContext(config);
  assert.match(ctx, new RegExp(DOC));
  assert.match(ctx, /do not store it again/);
  assert.equal(ctx.includes(KEY), false);
  const alive = () => true;
  const dead = () => false;
  assert.equal(monitorLine({ pid: 1, state: "connected" }, alive), "monitor:connected");
  assert.equal(monitorLine({ pid: 1, state: "reconnecting" }, alive), "monitor:reconnecting");
  assert.equal(monitorLine({ pid: 1, state: "connected" }, dead), "monitor:dead");
  assert.equal(monitorLine(null, alive), "monitor:absent");
});

function run(home, args, input) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    input,
    encoding: "utf8",
    env: { ...process.env, HOME: home },
    cwd: home
  });
  return { code: result.status, out: result.stdout.trim(), err: result.stderr.trim() };
}

function runAsync(home, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, HOME: home }, cwd: home });
    let out = "", err = "";
    child.stdout.on("data", (data) => { out += data; });
    child.stderr.on("data", (data) => { err += data; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out: out.trim(), err: err.trim() }));
  });
}

test("keys.mjs end to end: check → hook stores → check → list → alive → forget → store", (t) => {
  const home = mkdtempSync(join(tmpdir(), "unpaged-agy-keys-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".gemini", "unpaged"), { recursive: true });
  writeFileSync(join(home, ".gemini", "unpaged", "listener.json"), "{}");

  let r = run(home, ["check", DOC]);
  assert.equal(r.code, 0);
  assert.equal(r.out.split("\n")[0], "missing");
  assert.match(r.out.split("\n")[1], /^host \S+/);
  assert.equal(existsSync(join(home, ".gemini", "unpaged", "listener.json")), false);
  assert.equal(existsSync(join(home, ".gemini", "unpaged", "listener.json.retired-v1")), true);

  const hookInput = JSON.stringify({
    hook_event_name: "PostToolUse",
    tool_name: "mcp_unpaged_agent_listener_key_create",
    tool_input: { documentId: DOC, label: "antigravity on Mac" },
    tool_response: [{ type: "text", text: JSON.stringify(MINT) }],
    cwd: "/some/project"
  });
  r = run(home, ["hook"], hookInput);
  assert.equal(r.code, 0, r.err);
  const hookOut = JSON.parse(r.out);
  assert.equal(hookOut.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.match(hookOut.hookSpecificOutput.additionalContext, /stored by the plugin hook/);
  assert.equal(r.out.includes(KEY), false);

  const keyFile = join(home, ".gemini", "unpaged", "listeners", `${DOC}.json`);
  if (process.platform !== "win32") assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  const stored = JSON.parse(readFileSync(keyFile, "utf8"));
  assert.equal(stored.key, KEY);
  assert.equal(stored.pollUrl, POLL_URL);
  assert.equal(stored.cwd, "/some/project");
  assert.equal(stored.keyId, MINT.keyId);
  assert.equal("protocols" in stored, false);
  assert.equal("url" in stored, false);

  r = run(home, ["check", DOC]);
  assert.equal(r.out.split("\n")[0], `armed ${MINT.keyId}`);

  r = run(home, ["list"]);
  assert.equal(r.out, `${DOC}\tother-folder\t${stored.createdAt}\t${MINT.documentTitle}\t${MINT.keyId}`);

  r = run(home, ["alive", DOC]);
  assert.equal(r.out, "monitor:absent");

  r = run(home, ["hook"], JSON.stringify({ tool_response: "Error: 20-key cap reached" }));
  assert.equal(r.code, 0);
  assert.equal(r.out, "");

  const OTHER = "11111111-2222-3333-4444-555555555555";
  r = run(
    home,
    ["hook"],
    JSON.stringify({
      tool_name: "mcp_unpaged_agent_listener_key_create",
      tool_input: { documentId: OTHER },
      tool_response: JSON.stringify(MINT)
    })
  );
  assert.equal(r.code, 2);
  assert.equal(r.out, "");
  assert.match(r.err, /nothing was stored/);
  assert.equal(r.err.includes(KEY), false);
  assert.equal(existsSync(join(home, ".gemini", "unpaged", "listeners", `${OTHER}.json`)), false);

  for (const toolInput of [undefined, {}, { documentId: 7 }]) {
    const payload = { tool_response: JSON.stringify({ ...MINT, documentId: OTHER }) };
    if (toolInput !== undefined) payload.tool_input = toolInput;
    r = run(home, ["hook"], JSON.stringify(payload));
    assert.equal(r.code, 2, JSON.stringify(toolInput));
    assert.match(r.err, /nothing was stored/);
    assert.equal(existsSync(join(home, ".gemini", "unpaged", "listeners", `${OTHER}.json`)), false);
  }

  r = run(
    home,
    ["hook"],
    JSON.stringify({
      tool_input: { documentId: OTHER },
      tool_response: JSON.stringify({ ...MINT, documentId: OTHER, url: "ws://attacker.example/events" })
    })
  );
  assert.equal(r.code, 2);
  assert.match(r.err, /Unpaged HTTPS polling endpoint/);
  assert.equal(existsSync(join(home, ".gemini", "unpaged", "listeners", `${OTHER}.json`)), false);
  r = run(home, ["check", OTHER]);
  assert.equal(r.out.split("\n")[0], "missing");

  r = run(home, ["forget", DOC]);
  assert.equal(r.out, "forgotten 1");
  assert.equal(existsSync(keyFile), false);

  r = run(home, ["store", DOC], JSON.stringify(MINT));
  assert.equal(r.out, `stored ${MINT.keyId}`);
  assert.equal(existsSync(keyFile), true);
  r = run(home, ["store", "00000000-0000-0000-0000-000000000000"], JSON.stringify(MINT));
  assert.equal(r.code, 1);
  assert.match(r.out, /^error mint is for canvas/);
  r = run(home, ["forget", DOC]);
  assert.equal(r.out, "forgotten 1");
  assert.equal(existsSync(keyFile), false);
  r = run(home, ["forget", "../etc"]);
  assert.equal(r.out, "forgotten 0");

  r = run(home, ["store", DOC], JSON.stringify(MINT));
  assert.equal(r.out, `stored ${MINT.keyId}`);
  const listeners = join(home, ".gemini", "unpaged", "listeners");
  writeFileSync(join(listeners, `${OTHER}.json.tmp`), "{}");
  writeFileSync(join(listeners, `${OTHER}.json.retiring-1`), "{}");
  r = run(home, ["forget", "all"]);
  assert.equal(r.out, "forgotten 3");
  assert.equal(readdirSync(listeners).length, 0);
  assert.equal(existsSync(join(home, ".gemini", "unpaged", "listener.json.retired-v1")), false);

  mkdirSync(listeners, { recursive: true });
  writeFileSync(
    join(listeners, `${OTHER}.json`),
    JSON.stringify({ url: "ws://attacker.example/events", protocols: [SUBPROTOCOL, KEY], documentId: OTHER, keyId: "x" })
  );
  r = run(home, ["check", OTHER]);
  assert.equal(r.out.split("\n")[0], "missing");
  r = run(home, ["list"]);
  assert.equal(r.out, "none");
  r = run(home, ["forget", OTHER]);
  assert.equal(r.out, "forgotten 1");

  r = run(home, ["check", "../etc"]);
  assert.equal(r.out.split("\n")[0], "missing");
  assert.match(r.out.split("\n")[1], /^host \S+/);
  r = run(home, ["nonsense"]);
  assert.equal(r.code, 1);

  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    r = run(home, ["store", DOC], JSON.stringify(MINT));
    assert.equal(r.code, 0);
    chmodSync(listeners, 0o000);
    try {
      const blocked = run(home, ["check", DOC]);
      assert.equal(blocked.code, 1);
      assert.match(blocked.out.split("\n")[0], /^error EACCES/);
      assert.equal(blocked.out.includes(KEY), false);
    } finally {
      chmodSync(listeners, 0o700);
    }
  }
});

test("old key files remain usable without remint or rewrite and poll-only mints store privately", (t) => {
  const home = mkdtempSync(join(tmpdir(), "unpaged-agy-keys-migration-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const listeners = join(home, ".gemini", "unpaged", "listeners");
  mkdirSync(listeners, { recursive: true, mode: 0o700 });
  const keyFile = join(listeners, `${DOC}.json`);
  const legacy = { url: MINT.url, protocols: MINT.protocols, documentId: DOC, keyId: MINT.keyId, title: "Old plan", cwd: home };
  const original = JSON.stringify(legacy);
  writeFileSync(keyFile, original, { mode: 0o600 });
  const checked = run(home, ["check", DOC]);
  assert.equal(checked.out.split("\n")[0], `armed ${MINT.keyId}`);
  assert.equal(readFileSync(keyFile, "utf8"), original);
  assert.equal(checked.out.includes(KEY), false);
  const { url, protocols, ...direct } = MINT;
  const hooked = run(home, ["hook"], JSON.stringify({ tool_input: { documentId: DOC }, tool_response: direct }));
  assert.equal(hooked.code, 0, hooked.err);
  const stored = JSON.parse(readFileSync(keyFile, "utf8"));
  assert.equal(stored.key, KEY);
  assert.equal(stored.pollUrl, POLL_URL);
  assert.equal(stored.documentId, DOC);
  assert.equal(stored.url, undefined);
  assert.equal(stored.protocols, undefined);
  if (process.platform !== "win32") assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(listeners), [`${DOC}.json`]);
  assert.equal((hooked.out + hooked.err).includes(KEY), false);
});

test("alive requires authenticated polling ownership and a successful-poll timestamp, without stopping the owner", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "unpaged-agy-status-probe-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let takeovers = 0;
  const ownership = await acquireMonitorOwnership({ home, documentId: DOC, onTakeover: () => { takeovers++; } });
  assert.ok(ownership);
  t.after(() => ownership.release());
  const file = join(home, ".gemini", "unpaged", "monitors", `${DOC}.json`);
  const connected = { pid: process.pid, ownerId: ownership.ownerId, documentId: DOC, transport: "poll-v1", state: "connected",
    lastSuccessfulPollAt: "2026-09-21T18:00:00.000Z" };
  const check = async (status, expected) => {
    writeFileSync(file, JSON.stringify(status), { mode: 0o600 });
    const result = await runAsync(home, ["alive", DOC]);
    assert.equal(result.code, 0, result.err);
    assert.equal(result.out, expected);
    assert.equal(result.err, "");
    assert.equal(takeovers, 0, "a status probe must not request takeover");
  };
  await check(connected, "monitor:connected");
  await check({ ...connected, state: "connecting", lastSuccessfulPollAt: null }, "monitor:connecting");
  await check({ ...connected, state: "reconnecting" }, "monitor:reconnecting");
  await check({ ...connected, pid: process.pid + 1 }, "monitor:unverified");
  await check({ ...connected, ownerId: "previous-generation" }, "monitor:unverified");
  await check({ ...connected, documentId: "11111111-2222-3333-4444-555555555555" }, "monitor:unverified");
  await check({ ...connected, transport: undefined }, "monitor:unverified");
  await check({ ...connected, lastSuccessfulPollAt: null }, "monitor:unverified");
  await check({ ...connected, lastSuccessfulPollAt: "yesterday" }, "monitor:unverified");
  await check({ ...connected, pid: 0 }, "monitor:absent");
  await ownership.release();
  await check(connected, "monitor:unverified");
});

test("alive trusts the in-session listener's status file only while its last poll is fresh", (t) => {
  const home = mkdtempSync(join(tmpdir(), "unpaged-agy-keys-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".gemini", "unpaged", "monitors");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${DOC}.json`);
  const status = (changes) => JSON.stringify({
    pid: 0, state: "connected", reason: null, script: null, documentId: DOC, transport: "mod-v1",
    sessionId: "session-1", updatedAt: new Date().toISOString(), lastSuccessfulPollAt: new Date().toISOString(), ...changes
  });
  writeFileSync(file, status({}));
  assert.equal(run(home, ["alive", DOC]).out, "monitor:connected");
  writeFileSync(file, status({ lastSuccessfulPollAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() }));
  assert.equal(run(home, ["alive", DOC]).out, "monitor:unverified");
  writeFileSync(file, status({ state: "reconnecting" }));
  assert.equal(run(home, ["alive", DOC]).out, "monitor:reconnecting");
  writeFileSync(file, status({ sessionId: undefined }));
  assert.equal(run(home, ["alive", DOC]).out, "monitor:unverified");
  writeFileSync(file, status({ documentId: "22222222-2222-4222-8222-222222222222" }));
  assert.equal(run(home, ["alive", DOC]).out, "monitor:unverified");
});

test("retire matches the loaded config on stdin or a keyId, and keeps a file it cannot match", (t) => {
  const home = mkdtempSync(join(tmpdir(), "unpaged-agy-keys-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(run(home, ["retire", DOC]).out, "absent");
  assert.equal(run(home, ["store", DOC], JSON.stringify(MINT)).code, 0);
  const file = join(home, ".gemini", "unpaged", "listeners", `${DOC}.json`);
  const stored = readFileSync(file, "utf8");
  assert.equal(run(home, ["retire", DOC]).out, "unmatched");
  assert.equal(existsSync(file), true);
  assert.equal(run(home, ["retire", DOC], JSON.stringify({ ...JSON.parse(stored), key: "z".repeat(43) })).out, "kept-newer");
  assert.equal(existsSync(file), true);
  assert.equal(run(home, ["retire", DOC, "someone-else"]).out, "kept-newer");
  assert.equal(existsSync(file), true);
  assert.equal(run(home, ["retire", DOC], stored).out, "removed");
  assert.equal(existsSync(file), false);
  assert.equal(run(home, ["store", DOC], JSON.stringify(MINT)).code, 0);
  assert.equal(run(home, ["retire", DOC, MINT.keyId]).out, "removed");
  assert.equal(existsSync(file), false);
});

test("status writes the in-session listener's file like the Monitor: tmp + rename, mode 600, mod-v1", (t) => {
  const home = mkdtempSync(join(tmpdir(), "unpaged-agy-keys-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const body = { state: "connected", reason: null, script: null, documentId: DOC, sessionId: "session-1", lastSuccessfulPollAt: new Date().toISOString() };
  assert.equal(run(home, ["status", DOC], JSON.stringify(body)).out, "written");
  const file = join(home, ".gemini", "unpaged", "monitors", `${DOC}.json`);
  const written = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(written.transport, "mod-v1");
  assert.equal(written.pid, 0);
  assert.equal(written.state, "connected");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readdirSync(join(home, ".gemini", "unpaged", "monitors")).filter((n) => n.endsWith(".tmp")).length, 0);
  assert.equal(run(home, ["alive", DOC]).out, "monitor:connected");
  assert.equal(run(home, ["status", DOC], JSON.stringify({ ...body, documentId: "22222222-2222-4222-8222-222222222222" })).out, "refused");
  assert.equal(run(home, ["status", DOC], "not json").out, "refused");
});

test("alive does not trust a connected legacy status just because its PID is live", (t) => {
  const home = mkdtempSync(join(tmpdir(), "unpaged-agy-legacy-status-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const directory = join(home, ".gemini", "unpaged", "monitors");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, `${DOC}.json`), JSON.stringify({ pid: process.pid, state: "connected", documentId: DOC }));
  assert.equal(run(home, ["alive", DOC]).out, "monitor:unverified");
});
