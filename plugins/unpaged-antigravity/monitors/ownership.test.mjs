import assert from "node:assert/strict";
import test from "node:test";
import { createConnection, createServer } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHmac, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  acquireMonitorOwnership,
  ownershipPorts,
  probeMonitorOwnership,
  stopMonitorOwnership,
} from "./ownership.mjs";
import { STATUS_DIR_RELATIVE } from "./listen-core.mjs";

const DOCUMENT = "11111111-1111-4111-8111-111111111111";
const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate) {
  for (let i = 0; i < 400; i++) { if (predicate()) return; await pause(); }
  assert.fail("condition timed out");
}
async function occupy(port = 0, onSocket = (socket) => socket.destroy()) {
  const server = createServer(onSocket);
  server.listen({ host: "127.0.0.1", port, exclusive: true });
  await once(server, "listening");
  return server;
}
const close = (server) => new Promise((resolve) => server.close(resolve));
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "unpaged-agy-owner-"));
  const guards = await Promise.all(Array.from({ length: 5 }, () => occupy()));
  const ports = guards.map((server) => server.address().port);
  await Promise.all(guards.map(close));
  const owners = [];
  const claim = async (options = {}) => {
    const owner = await acquireMonitorOwnership({ home, documentId: DOCUMENT, ports, timeoutMs: 1000, onTakeover: () => {}, ...options });
    if (owner) owners.push(owner);
    return owner;
  };
  t.after(async () => { for (const owner of owners) await owner.release(); await rm(home, { recursive: true, force: true }); });
  return { home, ports, claim, path: join(home, STATUS_DIR_RELATIVE, "ownership", `${DOCUMENT}.json`) };
}

test("five unique deterministic ports keep separate scopes independent", () => {
  const ports = ownershipPorts("scope-one");
  assert.equal(new Set(ports).size, 5);
  assert.deepEqual(ownershipPorts("scope-one"), ports);
  assert.notDeepEqual(ownershipPorts("scope-two"), ports);
  assert.ok(ports.every((port) => port >= 20000 && port < 60000));
});

test("two unrelated occupied candidates still allow one quorum owner", async (t) => {
  const f = await fixture(t);
  const blockers = await Promise.all(f.ports.slice(0, 2).map((port) => occupy(port)));
  t.after(() => Promise.all(blockers.map(close)));
  const owner = await f.claim();
  assert.ok(owner);
  const record = JSON.parse(await readFile(f.path, "utf8"));
  assert.equal(record.port, f.ports[2]);
  assert.equal(record.capability.length, 64);
  await owner.release();
  assert.equal(JSON.parse(await readFile(f.path, "utf8")).capability, record.capability, "release never removes a possibly replaced owner record");
});

test("concurrent starts cannot pass a paused owner's unpublished quorum", async (t) => {
  const f = await fixture(t);
  let publish;
  let publishing = false;
  let first;
  let takeovers = 0;
  const firstClaim = f.claim({ beforePublish: async () => { publishing = true; await new Promise((resolve) => { publish = resolve; }); },
    onTakeover: () => { takeovers++; void first.release(); } });
  await until(() => publishing);
  let secondEntered = false;
  const secondClaim = f.claim({ beforePublish: () => { secondEntered = true; } });
  await pause(80);
  assert.equal(secondEntered, false, "a missing owner file cannot create a fallback owner");
  publish();
  first = await firstClaim;
  assert.ok(await secondClaim);
  assert.equal(takeovers >= 1, true);
  assert.equal(secondEntered, true);
});

test("three concurrent starts converge with only one active owner", async (t) => {
  const f = await fixture(t);
  let active = 0;
  let maximum = 0;
  const controllers = Array.from({ length: 3 }, () => new AbortController());
  const runs = controllers.map(async (controller) => {
    const owner = await f.claim({ signal: controller.signal, onTakeover: () => controller.abort() });
    if (!owner) return;
    active++;
    maximum = Math.max(maximum, active);
    if (!controller.signal.aborted) await new Promise((resolve) => controller.signal.addEventListener("abort", resolve, { once: true }));
    active--;
    await owner.release();
  });
  await until(() => active === 1);
  await pause(180);
  assert.equal(maximum, 1);
  assert.equal(active, 1);
  for (const controller of controllers) controller.abort();
  await Promise.all(runs);
});

test("wrong private capability cannot stop or bypass a live quorum", async (t) => {
  const f = await fixture(t);
  let stopped = 0;
  const owner = await f.claim({ onTakeover: () => { stopped++; } });
  const original = await readFile(f.path, "utf8");
  await writeFile(f.path, JSON.stringify({ ...JSON.parse(original), capability: "0".repeat(64) }), { mode: 0o600 });
  const refused = await f.claim({ timeoutMs: 120 });
  assert.equal(refused, null);
  assert.equal(stopped, 0);
  await writeFile(f.path, original);
  await owner.release();
  assert.ok(await f.claim(), "a stale private record cannot block free kernel locks");
});

test("a stale record pointing at an unrelated service never authorizes a stop request", async (t) => {
  const f = await fixture(t);
  const old = await f.claim();
  const record = JSON.parse(await readFile(f.path, "utf8"));
  await old.release();
  const messages = [];
  const foreign = await occupy(record.port, (socket) => socket.on("data", (data) => {
    messages.push(JSON.parse(data.toString().trim()));
    socket.write(`${JSON.stringify({ scope: record.scope, proof: "0".repeat(64) })}\n`);
  }));
  t.after(() => close(foreign));
  assert.ok(await f.claim());
  assert.deepEqual(messages.map((message) => message.op), ["hello"]);
  assert.equal(JSON.stringify(messages).includes(record.capability), false);
});

test("a crashed process releases its kernel quorum while its owner record remains recoverable", async (t) => {
  const f = await fixture(t);
  const module = new URL("./ownership.mjs", import.meta.url).href;
  const code = `import { acquireMonitorOwnership } from ${JSON.stringify(module)};
    const owner = await acquireMonitorOwnership({home:process.argv[1],documentId:process.argv[2],ports:JSON.parse(process.argv[3]),onTakeover:()=>{}});
    if (!owner) process.exit(2);
    process.stdout.write("ready\\n");`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, f.home, DOCUMENT, JSON.stringify(f.ports)], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const output = await once(child.stdout, "data");
  assert.equal(output[0].toString(), "ready\n");
  const original = await readFile(f.path, "utf8");
  child.kill("SIGKILL");
  await once(child, "exit");
  assert.equal(await readFile(f.path, "utf8"), original);
  assert.ok(await f.claim());
});

test("the public ownership probe authenticates the current owner without requesting shutdown", async (t) => {
  const f = await fixture(t);
  let stopped = false;
  const owner = await acquireMonitorOwnership({ home: f.home, documentId: DOCUMENT, onTakeover: () => { stopped = true; } });
  t.after(() => owner?.release());
  assert.deepEqual(await probeMonitorOwnership({ home: f.home, documentId: DOCUMENT }), { pid: process.pid, ownerId: owner.ownerId });
  assert.equal(stopped, false);
  await owner.release();
  assert.equal(await probeMonitorOwnership({ home: f.home, documentId: DOCUMENT }), null);
});

test("POSIX owner records require private permissions for both probing and takeover", { skip: process.platform === "win32" }, async (t) => {
  const f = await fixture(t);
  let stopped = 0;
  const owner = await acquireMonitorOwnership({ home: f.home, documentId: DOCUMENT, onTakeover: () => { stopped++; } });
  t.after(() => owner?.release());
  assert.ok(owner);
  await chmod(f.path, 0o600);
  assert.deepEqual(await probeMonitorOwnership({ home: f.home, documentId: DOCUMENT }), { pid: process.pid, ownerId: owner.ownerId });
  for (const mode of [0o640, 0o644]) {
    await chmod(f.path, mode);
    assert.equal(await probeMonitorOwnership({ home: f.home, documentId: DOCUMENT }), null);
    assert.equal(await acquireMonitorOwnership({ home: f.home, documentId: DOCUMENT, timeoutMs: 120, onTakeover: () => {} }), null);
    assert.equal(stopped, 0, "a group/other-readable capability must not authorize shutdown");
  }
  await chmod(f.path, 0o600);
  assert.deepEqual(await probeMonitorOwnership({ home: f.home, documentId: DOCUMENT }), { pid: process.pid, ownerId: owner.ownerId });
});

test("controlled win32 permissions allow authenticated probe and takeover without trusting mode bits", async (t) => {
  const f = await fixture(t);
  let stopped = 0;
  const owner = await acquireMonitorOwnership({ home: f.home, documentId: DOCUMENT, onTakeover: () => { stopped++; void owner.release(); } });
  t.after(() => owner?.release());
  assert.ok(owner);
  const original = await readFile(f.path, "utf8");
  await chmod(f.path, 0o666);
  assert.deepEqual(await probeMonitorOwnership({ home: f.home, documentId: DOCUMENT, platform: "win32" }), { pid: process.pid, ownerId: owner.ownerId });
  await writeFile(f.path, JSON.stringify({ ...JSON.parse(original), capability: "0".repeat(64) }));
  assert.equal(await probeMonitorOwnership({ home: f.home, documentId: DOCUMENT, platform: "win32" }), null);
  assert.equal(await acquireMonitorOwnership({ home: f.home, documentId: DOCUMENT, platform: "win32", timeoutMs: 120, onTakeover: () => {} }), null);
  assert.equal(stopped, 0, "the Windows permission branch still requires the private capability proof");
  await writeFile(f.path, original);
  const replacement = await acquireMonitorOwnership({ home: f.home, documentId: DOCUMENT, platform: "win32", onTakeover: () => {} });
  t.after(() => replacement?.release());
  assert.ok(replacement);
  assert.equal(stopped, 1);
  assert.notEqual(replacement.ownerId, owner.ownerId);
  assert.deepEqual(await probeMonitorOwnership({ home: f.home, documentId: DOCUMENT, platform: "win32" }), { pid: process.pid, ownerId: replacement.ownerId });
});

test("malformed local control messages cannot crash or stop the owner", async (t) => {
  const f = await fixture(t);
  let stopped = false;
  const owner = await f.claim({ onTakeover: () => { stopped = true; } });
  const record = JSON.parse(await readFile(f.path, "utf8"));
  for (const payload of ["null", "[]", "42", "not-json"]) {
    const socket = createConnection({ host: "127.0.0.1", port: record.port });
    const closed = once(socket, "close");
    await once(socket, "connect");
    socket.write(`${payload}\n`);
    await closed;
  }
  assert.equal(stopped, false);
  await owner.release();
  const foreign = await occupy(record.port, (socket) => socket.on("data", () => socket.write("null\n")));
  t.after(() => close(foreign));
  assert.ok(await f.claim(), "invalid server replies are treated as unrelated occupied ports");
});

test("malformed array capabilities are ignored without contacting a foreign service", async (t) => {
  const f = await fixture(t);
  const old = await f.claim();
  const record = JSON.parse(await readFile(f.path, "utf8"));
  await old.release();
  await writeFile(f.path, JSON.stringify({ ...record, capability: [record.capability] }), { mode: 0o600 });
  let contacted = false;
  const foreign = await occupy(record.port, (socket) => { contacted = true; socket.end("{}\n"); });
  t.after(() => close(foreign));
  assert.ok(await f.claim());
  assert.equal(contacted, false);
});

test("controlled EACCES and EADDRNOTAVAIL bind failures skip candidates and retain the quorum requirement", async (t) => {
  const f = await fixture(t);
  const attempted = [];
  const failures = new Map([[f.ports[0], "EACCES"], [f.ports[1], "EADDRNOTAVAIL"]]);
  const owner = await f.claim({ createServer(listener) {
    const server = createServer(listener);
    const listen = server.listen;
    server.listen = function (options) {
      attempted.push(options.port);
      const code = failures.get(options.port);
      if (code) { queueMicrotask(() => server.emit("error", Object.assign(new Error(code), { code }))); return server; }
      return listen.call(server, options);
    };
    return server;
  } });
  assert.ok(owner);
  assert.deepEqual(attempted, f.ports);
  assert.equal(JSON.parse(await readFile(f.path, "utf8")).port, f.ports[2]);
});

test("stopMonitorOwnership uses authenticated shutdown without invoking onTakeover and honors expectedOwnerId", async (t) => {
  const f = await fixture(t);
  let takeovers = 0;
  let shutdowns = 0;
  let owner;
  owner = await f.claim({
    onTakeover: () => { takeovers += 1; },
    onShutdown: () => {
      shutdowns += 1;
      void owner.release();
    },
  });
  assert.ok(owner);

  // Wrong expectedOwnerId must leave the live owner untouched.
  const mismatched = await stopMonitorOwnership({
    home: f.home,
    documentId: DOCUMENT,
    ports: f.ports,
    expectedOwnerId: "0".repeat(64),
    timeoutMs: 500,
  });
  assert.equal(mismatched, false);
  assert.equal(shutdowns, 0);
  assert.equal(takeovers, 0);
  assert.deepEqual(
    await probeMonitorOwnership({ home: f.home, documentId: DOCUMENT, ports: f.ports }),
    { pid: process.pid, ownerId: owner.ownerId }
  );

  // Matching expectedOwnerId shuts down silently and waits for ports to close.
  const stopped = await stopMonitorOwnership({
    home: f.home,
    documentId: DOCUMENT,
    ports: f.ports,
    expectedOwnerId: owner.ownerId,
    timeoutMs: 1000,
  });
  assert.equal(stopped, true);
  assert.equal(shutdowns, 1);
  assert.equal(takeovers, 0);
  assert.equal(await probeMonitorOwnership({ home: f.home, documentId: DOCUMENT, ports: f.ports }), null);
});

test("stopMonitorOwnership legacy fallback authenticates before POSIX SIGTERM or Windows stop, and never signals unverified owners", async (t) => {
  const f = await fixture(t);
  const { createHash } = await import("node:crypto");
  const { realpath } = await import("node:fs/promises");
  const canonicalHome = await realpath(f.home);
  const scope = createHash("sha256")
    .update(JSON.stringify([canonicalHome, STATUS_DIR_RELATIVE, DOCUMENT]))
    .digest("hex");
  const capability = randomBytes(32).toString("hex");
  const hmac = (text) => createHmac("sha256", capability).update(text).digest("hex");

  // Helper that mimics a pre-0.10.1 control server (knows hello + stop, destroys socket on shutdown).
  async function startLegacyServer(port, onStop) {
    const sockets = new Set();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      let buf = "";
      let challenge = null;
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl < 0) return;
          const msg = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (!challenge) {
            challenge = msg.challenge;
            socket.write(`${JSON.stringify({ scope, proof: hmac(`server:${challenge}`) })}\n`);
          } else if (msg.op === "stop" && msg.proof === hmac(`stop:${challenge}`)) {
            socket.end(`${JSON.stringify({ stopping: true })}\n`);
            onStop();
            return;
          } else {
            socket.destroy();
            return;
          }
        }
      });
    });
    server.listen({ host: "127.0.0.1", port, exclusive: true });
    await once(server, "listening");
    const stopServer = () => new Promise((resolve) => {
      if (!server.listening) { resolve(); return; }
      server.close(() => resolve());
      for (const s of sockets) s.destroy();
    });
    return { server, stopServer };
  }

  const fakeRemotePid = process.pid + 100000;
  await mkdir(dirname(f.path), { recursive: true, mode: 0o700 });

  // 1. POSIX fallback: rejects shutdown, verifies HMAC via hello, sends SIGTERM to owner.pid.
  let legacyStopCalls = 0;
  const srv1 = await startLegacyServer(f.ports[0], () => { legacyStopCalls += 1; });
  t.after(() => srv1.stopServer());
  await writeFile(
    f.path,
    JSON.stringify({ version: 1, scope, port: f.ports[0], pid: fakeRemotePid, capability }),
    { mode: 0o600 }
  );
  const signals = [];
  const posixStopped = await stopMonitorOwnership({
    home: f.home,
    documentId: DOCUMENT,
    ports: f.ports,
    platform: "darwin",
    timeoutMs: 1000,
    signalProcess: (pid, sig) => {
      signals.push({ pid, sig });
      void srv1.stopServer();
    },
  });
  assert.equal(posixStopped, true);
  assert.deepEqual(signals, [{ pid: fakeRemotePid, sig: "SIGTERM" }]);
  assert.equal(legacyStopCalls, 0);

  // 2. Windows fallback: uses authenticated `stop` and never calls signalProcess.
  let winStopCalls = 0;
  let srv2;
  srv2 = await startLegacyServer(f.ports[1], () => {
    winStopCalls += 1;
    void srv2.stopServer();
  });
  t.after(() => srv2.stopServer());
  await writeFile(
    f.path,
    JSON.stringify({ version: 1, scope, port: f.ports[1], pid: fakeRemotePid, capability }),
    { mode: 0o600 }
  );
  const winSignals = [];
  const winStopped = await stopMonitorOwnership({
    home: f.home,
    documentId: DOCUMENT,
    ports: f.ports,
    platform: "win32",
    timeoutMs: 1000,
    signalProcess: (pid, sig) => { winSignals.push({ pid, sig }); },
  });
  assert.equal(winStopped, true);
  assert.equal(winStopCalls, 1);
  assert.deepEqual(winSignals, []);

  // 3. Unauthenticated/foreign port: never calls signalProcess even on POSIX.
  const foreignSockets = new Set();
  const foreign = await occupy(f.ports[2], (socket) => {
    foreignSockets.add(socket);
    socket.on("close", () => foreignSockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.resume();
    socket.end('{"scope":"wrong"}\n');
  });
  t.after(() => new Promise((resolve) => {
    if (!foreign.listening) { resolve(); return; }
    foreign.close(() => resolve());
    for (const s of foreignSockets) s.destroy();
  }));
  await writeFile(
    f.path,
    JSON.stringify({ version: 1, scope, port: f.ports[2], pid: fakeRemotePid, capability }),
    { mode: 0o600 }
  );
  const badSignals = [];
  const rejected = await stopMonitorOwnership({
    home: f.home,
    documentId: DOCUMENT,
    ports: f.ports,
    platform: "darwin",
    timeoutMs: 300,
    signalProcess: (pid, sig) => { badSignals.push({ pid, sig }); },
  });
  assert.equal(rejected, false);
  assert.deepEqual(badSignals, []);
});
