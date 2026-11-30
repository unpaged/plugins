// The receive loop shared by both hosts of a board's listener: the Monitor
// script (listen.mjs — Node's fetch, stdout) and the Claude Code mod (the
// host's fetch, a toast and a prompt). Node-free on purpose: no node:
// imports, no timers, no process — every boundary comes in through options,
// so the cadence, the HTTP rules and the dedupe are one tested body of code.
import { closePolicy, PROTOCOL_PREAMBLE, rejectedKeyLine } from "./listen-core.mjs";
import { POLL_TIMEOUT_MS, validCursor } from "./poll-core.mjs";

export const DEDUPE_LIMIT = 4096;
export const LOCAL_SUPERSEDED = "local-superseded";
export const PANEL_STOPPED = "panel-stopped";

function duration(value, fallback, maximum) {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result < 1 || result > maximum) throw new Error("listener_configuration_invalid");
  return result;
}

/**
 * Polls one board until the signal aborts, the server ends the key, or (when
 * `options.once === true`) a poll delivers at least one new unseen event.
 *
 * Required boundaries: `poll(config, { signal, cursor, timeoutMs })` resolves
 * `{ events, nextCursor }` or `{ terminal: 401 | 409 }` and rejects on any
 * retryable failure; `sleep(ms, signal)` resolves after `ms` or on abort;
 * `say(line)` delivers one line (the preamble once, then one JSON event per
 * line). Optional: `now()`, `reportStatus(state, reason, metadata)`,
 * `retireKey()` for HTTP 401, `signal`, `once`, `initialSeen`,
 * `initialCursor`, `initialLastEventAt`, and the cadence overrides.
 */
export async function runListener(config, options = {}) {
  const { poll, sleep, say } = options;
  if (typeof poll !== "function" || typeof sleep !== "function" || typeof say !== "function") {
    throw new Error("listener_configuration_invalid");
  }
  const intervalMs = duration(options.pollIntervalMs, 30000, 60000);
  const idleIntervalMs = duration(options.idlePollIntervalMs, 60000, 60000);
  const idleAfterMs = duration(options.idleAfterMs, 3600000, 3600000);
  const retryBaseMs = duration(options.retryBaseMs, 30000, 60000);
  const maxRetryMs = duration(options.maxRetryMs, 60000, 60000);
  const timeoutMs = duration(options.requestTimeoutMs, POLL_TIMEOUT_MS, POLL_TIMEOUT_MS);
  const dedupeLimit = duration(options.dedupeLimit, DEDUPE_LIMIT, DEDUPE_LIMIT);
  const once = options.once === true;
  const now = options.now ?? Date.now;
  const report = options.reportStatus ?? (async () => {});
  const retireKey = options.retireKey ?? (async () => "absent");
  const signal = options.signal;
  const seen = new Set();
  if (options.initialSeen) {
    for (const id of options.initialSeen) {
      if (typeof id === "string" && id.length > 0 && id.length <= 128) {
        seen.add(id);
        if (seen.size > dedupeLimit) seen.delete(seen.values().next().value);
      }
    }
  }
  let lastEventAt = Number.isFinite(options.initialLastEventAt) ? options.initialLastEventAt : now();
  let lastSuccessfulPollAt = null;
  let attempt = 0;
  let cursor = validCursor(options.initialCursor ?? null) ? (options.initialCursor ?? null) : null;
  let preambleSent = false;
  // The latest successful response's cadence; a value it leaves out falls back to the loop's own.
  let cadence = {};
  const interval = () => now() - lastEventAt >= idleAfterMs
    ? cadence.idleIntervalMs ?? idleIntervalMs
    : cadence.intervalMs ?? intervalMs;
  const stateMetadata = () => ({
    lastSuccessfulPollAt,
    cursor,
    seen: [...seen],
    lastEventAt: new Date(lastEventAt).toISOString()
  });
  const reportStatus = async (state, reason) => {
    if (!signal?.aborted) await report(state, reason, stateMetadata());
  };
  const finish = async () => {
    const reason =
      signal?.reason === LOCAL_SUPERSEDED
        ? LOCAL_SUPERSEDED
        : signal?.reason === PANEL_STOPPED
          ? PANEL_STOPPED
          : "shutdown";
    await report("stopped", reason, stateMetadata());
    if (reason === LOCAL_SUPERSEDED) {
      await say("Another local Monitor requested this canvas's Unpaged listener, so this session stops listening. Leave the stored key in place; do not mint another key. Use /unpaged:listen status to check the replacement.");
    } else if (reason === PANEL_STOPPED) {
      await say("The Unpaged side panel stopped listening on this canvas, so this session stops listening. Leave the stored key in place; do not re-arm listen.mjs or mint another key.");
    }
    return { reason };
  };
  if (signal?.aborted) {
    return signal.reason === LOCAL_SUPERSEDED || signal.reason === PANEL_STOPPED
      ? finish()
      : { reason: "shutdown" };
  }
  await reportStatus("connecting");
  while (!signal?.aborted) {
    let result;
    try {
      result = await poll(config, { signal, cursor, timeoutMs });
    } catch (error) {
      if (signal?.aborted) break;
      // An HTTP status or body from Unpaged (429, 503, a malformed page) proves the
      // request got through, so it retries like any listener. Only a first poll
      // that got no answer at all (sandbox, DNS, firewall) ends the run.
      const answered = ["poll_http_error", "poll_invalid_response", "poll_body_limit"].includes(error?.reason);
      if (once && lastSuccessfulPollAt === null && !answered) {
        await reportStatus("stopped", "poll-failed");
        if (!signal?.aborted) {
          await say(`Unpaged listener for canvas ${config.documentId} could not reach Unpaged on its first poll, so nothing is listening to it. If the sandbox blocks network, start listen.mjs --once ${config.documentId} again with BypassSandbox: true; otherwise tell the user push is off for this canvas.`);
        }
        return { reason: "poll-failed" };
      }
      await reportStatus("reconnecting", "poll-failed");
      await sleep(Math.min(maxRetryMs, Math.max(interval(), retryBaseMs * 2 ** Math.min(attempt++, 16))), signal);
      continue;
    }
    if (signal?.aborted) break;
    if (result.terminal) {
      const policy = closePolicy(result.terminal, config.documentId);
      let line = policy.line;
      if (policy.deleteKeyFile) {
        const outcome = await retireKey();
        line = rejectedKeyLine(outcome, config.documentId);
      }
      if (signal?.aborted) break;
      // A newer key's monitor owns this board's status. HTTP 409 never retires
      // credentials or writes a terminal status over that monitor.
      if (!policy.superseded) await reportStatus("stopped", `http-${result.terminal}`);
      if (!signal?.aborted && line) await say(line);
      return { reason: `http-${result.terminal}` };
    }
    lastSuccessfulPollAt = new Date(now()).toISOString();
    cadence = result.cadence ?? {};
    await reportStatus("connected");
    if (signal?.aborted) break;
    let emitted = 0;
    for (const event of result.events) {
      if (signal?.aborted) break;
      if (seen.has(event.id)) continue;
      if (!preambleSent) { preambleSent = true; await say(PROTOCOL_PREAMBLE); }
      if (signal?.aborted) break;
      await say(JSON.stringify(event));
      seen.add(event.id);
      if (seen.size > dedupeLimit) seen.delete(seen.values().next().value);
      lastEventAt = now();
      emitted++;
    }
    if (signal?.aborted) break;
    cursor = result.nextCursor;
    attempt = 0;
    if (once && emitted > 0 && !signal?.aborted) {
      await reportStatus("stopped", "events-delivered");
      return { reason: "events", nextCursor: cursor };
    }
    await sleep(interval(), signal);
  }
  // The local ownership gate remains held until the final status and any
  // supersession notice drain. Ordinary external shutdown stays silent.
  return finish();
}
