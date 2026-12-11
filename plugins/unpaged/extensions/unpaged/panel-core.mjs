// Pure helpers for the GitHub Copilot Unpaged side panel: architecture status
// presentation, canvas document parsing, and MCP tool event extraction.
// Zero node:fs or timer imports so unit tests, controller, and panel server
// share one source of truth.
import { isDocumentId } from "../../monitors/listen-core.mjs";
import { parseAsBuiltNodeTitle, parseStageFromStatusText, sanitizeText } from "./plan-state-core.mjs";

export const RUN_ACTIONS = Object.freeze(["compare", "update", "create", "redraw", "sync"]);
export const WARM_PAPER_BG = "#f6efe3";

export function isLegacyCanvasStyle(root) {
  if (!root || typeof root !== "object") return false;
  return typeof root.backgroundColor !== "string" || root.backgroundColor.trim().toLowerCase() !== WARM_PAPER_BG;
}
export const STALE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;
export const RUN_TIMEOUT_MS = 15 * 60 * 1000;
export const SYNC_TIMEOUT_MS = 2 * 60 * 1000;
export const RUN_IDLE_GRACE_MS = 5 * 1000;

export const CHECKED_PREFIX = "**Checked:**";
export const BEHIND_PREFIX = "**Behind since:**";
export const COMMIT_PREFIX = "compared at ";

const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const COMMIT_SHAPE = /^[0-9a-f]{7,40}$/;
const MONTHS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);

export function validDay(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!DAY_SHAPE.test(trimmed)) return null;
  const ms = Date.parse(`${trimmed}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === trimmed ? trimmed : null;
}

export function dayMs(isoDay) {
  const clean = validDay(isoDay);
  if (!clean) return null;
  return Date.parse(`${clean}T00:00:00Z`);
}

export function validCommit(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return COMMIT_SHAPE.test(trimmed) ? trimmed : null;
}

export function dayLabel(isoDay, nowMs = Date.now()) {
  const ms = dayMs(isoDay);
  if (ms === null) return null;
  const d = new Date(ms);
  const label = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  return d.getUTCFullYear() === new Date(nowMs).getUTCFullYear()
    ? label
    : `${label} ${d.getUTCFullYear()}`;
}

export function elapsedDays(isoDay, nowMs = Date.now()) {
  const ms = dayMs(isoDay);
  if (ms === null || !Number.isFinite(nowMs)) return null;
  const d = new Date(nowMs);
  const todayLocal = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.max(0, Math.floor((todayLocal - ms) / (24 * 60 * 60 * 1000)));
}

export function durationLabel(days) {
  if (typeof days !== "number" || !Number.isFinite(days) || days < 0) return null;
  const whole = Math.floor(days);
  if (whole === 0) return "today";
  if (whole === 1) return "1 day";
  if (whole < 30) return `${whole} days`;
  if (whole < 60) return `${Math.floor(whole / 7)} weeks`;
  if (whole < 365) return `${Math.min(11, Math.floor(whole / 30))} months`;
  const years = Math.floor(whole / 365);
  return years === 1 ? "1 year" : `${years} years`;
}

/**
 * Unwraps a Copilot MCP tool result (possibly nested in `textResultForLlm`,
 * `contents`, `content`, or JSON strings) into a plain parsed JSON object when
 * possible.
 */
export function unwrapMcpJsonPayload(value, depth = 0) {
  if (depth > 5 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
    try {
      return unwrapMcpJsonPayload(JSON.parse(trimmed), depth + 1);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    for (const block of value) {
      const found = unwrapMcpJsonPayload(block?.text ?? block, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== "object") return null;
  if (Array.isArray(value.nodes) || typeof value.rootNodeId === "string") {
    return value;
  }
  for (const key of ["structuredContent", "result", "node", "textResultForLlm", "contents", "content"]) {
    if (key in value) {
      const found = unwrapMcpJsonPayload(value[key], depth + 1);
      if (found) return found;
    }
  }
  if (typeof value.id === "string" || typeof value.nodeId === "string") {
    return value;
  }
  return null;
}

/**
 * Parses an architecture canvas's root date and commit notes from an Unpaged
 * `document_get` response.
 */
export function verdictFromDocument(documentId, value) {
  if (!isDocumentId(documentId)) return null;
  const doc = unwrapMcpJsonPayload(value);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  if (typeof doc.id === "string" && doc.id.trim() && doc.id.trim() !== documentId) return null;
  const nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
  const root =
    nodes.find((n) => n && n.id === doc.rootNodeId) ??
    nodes.find((n) => n && !n.parentId && !n.parentNodeId) ??
    nodes[0];
  if (!root || typeof root !== "object") return null;

  let state = null;
  let noteDay = null;
  let commitDay = null;
  let behindSince = null;
  let commit = null;
  for (const element of Array.isArray(root.elements) ? root.elements : []) {
    const content = typeof element?.properties?.text === "string" ? element.properties.text.trim() : "";
    if (content.startsWith(CHECKED_PREFIX)) {
      if (state !== "behind") state = "current";
      noteDay = validDay(content.slice(CHECKED_PREFIX.length)) ?? noteDay;
    } else if (content.startsWith(BEHIND_PREFIX)) {
      state = "behind";
      behindSince = validDay(content.slice(BEHIND_PREFIX.length)) ?? behindSince;
    } else if (content.startsWith(COMMIT_PREFIX)) {
      const rest = content.slice(COMMIT_PREFIX.length).trim();
      const sha = rest.split(/\s+/)[0];
      commit = validCommit(sha) ?? commit;
      commitDay = validDay(rest.match(/\bon\s+(\d{4}-\d{2}-\d{2})\s*$/)?.[1]) ?? commitDay;
    }
  }
  if (!state) return null;

  const checkedAt = commitDay ?? noteDay ?? null;
  const resolvedBehindSince = state === "behind" ? (behindSince ?? checkedAt) : null;
  const title = typeof doc.title === "string" && doc.title.trim() ? doc.title.trim() : null;
  return {
    documentId,
    state,
    title,
    checkedAt,
    commit,
    behindSince: resolvedBehindSince,
    legacyStyle: isLegacyCanvasStyle(root),
  };
}

export function isRunActive(runRecord, verdict, nowMs = Date.now()) {
  if (!runRecord) return false;
  const startedMs = Date.parse(runRecord.startedAt);
  if (!Number.isFinite(startedMs)) return false;
  if (verdict?.reportedAt) {
    const reportedMs = Date.parse(verdict.reportedAt);
    if (Number.isFinite(reportedMs) && reportedMs > startedMs) {
      return false;
    }
  }
  const timeoutMs = runRecord.action === "sync" ? SYNC_TIMEOUT_MS : RUN_TIMEOUT_MS;
  return nowMs - startedMs < timeoutMs;
}

export function shownArchitectureState(pointer, verdict, activeRun, nowMs = Date.now()) {
  if (isRunActive(activeRun, verdict, nowMs)) return "comparing";
  if (!pointer) return "none";
  if (!verdict) return "unknown";
  if (verdict.state === "lost") return "lost";
  const checked = dayMs(verdict.checkedAt);
  if ((verdict.state === "current" || verdict.state === "behind") && checked !== null && nowMs - checked > STALE_AFTER_MS) {
    return "stale";
  }
  if (verdict.state === "behind") return "behind";
  return "current";
}

export function lightColor(shown) {
  if (shown === "current") return "green";
  if (shown === "behind" || shown === "comparing") return "yellow";
  if (shown === "lost" || shown === "stale") return "red";
  return "gray";
}

export function describeArchitectureStatus({ shown = "none", verdict = null, activeRun = null, pointerInvalid = false } = {}, nowMs = Date.now()) {
  if (shown === "none") {
    return {
      headline: "No architecture document yet",
      detail: pointerInvalid
        ? "Pointer file is malformed; fix or recreate it."
        : "Draw an architecture canvas from the code.",
    };
  }
  if (shown === "comparing") {
    if (activeRun?.action === "sync") {
      return {
        headline: "Checking canvas status…",
        detail: "Reading the last check date from Unpaged.",
      };
    }
    if (activeRun?.action === "update") {
      return {
        headline: "Updating canvas…",
        detail: "Re-checking claims and updating cards in this Copilot chat.",
      };
    }
    if (activeRun?.action === "create") {
      return {
        headline: "Creating architecture canvas…",
        detail: "Reading the code and drawing the overview in this Copilot chat.",
      };
    }
    if (activeRun?.action === "redraw") {
      return {
        headline: "Redrawing in Warm Paper…",
        detail: "Drawing a fresh Warm Paper architecture canvas in this Copilot chat.",
      };
    }
    return {
      headline: "Comparing with code…",
      detail: "Running a clean-slate check in this Copilot chat.",
    };
  }
  if (shown === "unknown") {
    return {
      headline: "Not compared from this machine yet",
      detail: "Click Compare to check claims against today's code, or Sync status to read the canvas's existing date.",
    };
  }
  if (shown === "lost") {
    return {
      headline: "Canvas deleted or unreachable",
      detail: "Ask its owner for access or sign in with the right Unpaged account.",
    };
  }
  if (shown === "stale") {
    const checkedDay = verdict?.checkedAt ?? null;
    const label = dayLabel(checkedDay, nowMs);
    const days = elapsedDays(checkedDay, nowMs);
    const duration = durationLabel(days);
    if (duration && days > 0) {
      return {
        headline: `Not compared for ${duration}`,
        detail: label ? `Last checked ${label} — over three months ago.` : "Last checked over three months ago.",
      };
    }
    return {
      headline: `Not compared since ${label ?? "an unknown day"}`,
      detail: "Last checked over three months ago.",
    };
  }
  if (shown === "behind") {
    const sinceDay = verdict?.behindSince ?? verdict?.checkedAt ?? null;
    const label = dayLabel(sinceDay, nowMs);
    const days = elapsedDays(sinceDay, nowMs);
    const duration = durationLabel(days);
    const detail = label
      ? `Behind since ${label} · Code changed after the last check.`
      : "Code changed after the last architecture check.";
    if (days === 0) return { headline: "Behind since today", detail };
    if (duration) return { headline: `${duration} behind`, detail };
    return { headline: `Behind since ${label ?? "an unknown day"}`, detail };
  }
  const checkedDay = verdict?.checkedAt ?? null;
  const checked = dayLabel(checkedDay, nowMs);
  const days = elapsedDays(checkedDay, nowMs);
  const duration = durationLabel(days);
  const headline =
    days === 0
      ? "Checked today"
      : days === 1
        ? "Checked yesterday"
        : duration
          ? `Checked ${duration} ago`
          : checked
            ? `Checked ${checked}`
            : "Up to date when last compared";
  const detail = verdict?.commit
    ? `${checked ? `Up to date on ${checked}` : "Up to date"} at commit ${verdict.commit}`
    : checked
      ? `All checked claims held on ${checked}.`
      : "All checked claims held on last check.";
  return { headline, detail };
}

export function availableArchitectureActions(shown) {
  if (shown === "comparing") return [];
  if (shown === "none" || shown === "lost") return ["create"];
  if (shown === "behind" || shown === "stale") return ["update", "compare"];
  return ["compare", "update"];
}

export function copilotArchitectureActionPrompt(action, { repoName = "", documentId = null } = {}) {
  const cleanName = sanitizeText(repoName, 120).replace(/["`]+/g, "");
  const target = cleanName ? `repository "${cleanName}"` : "this repository";
  if (action === "compare") {
    return `The user clicked Compare with code in the Unpaged side panel for ${target}. Run \`/unpaged:architecture compare\` now and finish with \`mcp__unpaged__architecture_report\`.`;
  }
  if (action === "update") {
    return `The user clicked Update canvas in the Unpaged side panel for ${target}. Run \`/unpaged:architecture update\` now and finish with \`mcp__unpaged__architecture_report\`.`;
  }
  if (action === "create") {
    const existing = isDocumentId(documentId)
      ? ` Note: \`.unpaged/architecture.json\` already names canvas ${documentId}; check whether it is deleted or belongs to a teammate and ask before overwriting the pointer.`
      : "";
    return `The user clicked Create architecture canvas in the Unpaged side panel for ${target}. Run \`/unpaged:architecture\` now to read the code, draw the architecture canvas, write \`.unpaged/architecture.json\`, and finish with \`mcp__unpaged__architecture_report\`.${existing}`;
  }
  if (action === "redraw") {
    const docClause = isDocumentId(documentId) ? ` (replacing legacy canvas ${documentId})` : "";
    return `The user clicked Redraw in Warm Paper in the Unpaged side panel for ${target}${docClause}. Run \`/unpaged:architecture redraw\` now and finish with \`mcp__unpaged__architecture_report\`.`;
  }
  if (action === "sync") {
    const idClause = isDocumentId(documentId) ? ` (canvas ${documentId})` : "";
    return `The user clicked Sync status in the Unpaged side panel for ${target}${idClause}. Read ONLY Unpaged's \`document_get\` MCP tool with \`{"documentId": "${isDocumentId(documentId) ? documentId : "<documentId>"}"}\` without running git or editing the canvas, report its existing date note via \`mcp__unpaged__architecture_report\` (passing \`legacyStyle: true\` when the root node's \`backgroundColor\` trimmed and lowercased is not \`#f6efe3\`, else \`false\`), and reply in one short sentence.`;
  }
  throw new Error(`Unsupported architecture action: ${String(action)}`);
}

/**
 * Extracts a plan status stage update (`proposed` / `executing` / `built`) from
 * an Unpaged `element_update` or `batch_update_elements` MCP call.
 */
export function extractStatusStageFromToolArgs(mcpTool, args) {
  if (!args || typeof args !== "object" || !isDocumentId(args.documentId)) return null;
  if (mcpTool === "element_update") {
    const text = args?.changes?.properties?.text ?? args?.properties?.text;
    const stage = parseStageFromStatusText(text);
    return stage ? { documentId: args.documentId, stage } : null;
  }
  if (mcpTool === "batch_update_elements" && Array.isArray(args.updates)) {
    for (const item of args.updates) {
      const text = item?.properties?.text ?? item?.changes?.properties?.text;
      const stage = parseStageFromStatusText(text);
      if (stage) return { documentId: args.documentId, stage };
    }
  }
  return null;
}

/**
 * Extracts an as-built child node creation (`node_create` or
 * `node_create_with_elements`) from tool arguments and result payload.
 */
export function extractAsBuiltCreation(mcpTool, args, toolResult) {
  if (mcpTool !== "node_create" && mcpTool !== "node_create_with_elements" && mcpTool !== "node_create_with_id") {
    return null;
  }
  if (!args || typeof args !== "object" || !isDocumentId(args.documentId)) return null;
  const titleFromArgs = typeof args.title === "string" ? args.title : "";
  const parsedResult = unwrapMcpJsonPayload(toolResult);
  const titleFromResult = typeof parsedResult?.title === "string" ? parsedResult.title : "";
  const parsedTitle = parseAsBuiltNodeTitle(titleFromArgs || titleFromResult);
  if (!parsedTitle) return null;
  const nodeId = isDocumentId(parsedResult?.id)
    ? parsedResult.id
    : isDocumentId(parsedResult?.nodeId)
      ? parsedResult.nodeId
      : isDocumentId(args.nodeId)
        ? args.nodeId
        : null;
  if (!nodeId) return null;
  return {
    documentId: args.documentId,
    asBuiltNodeId: nodeId,
    asBuiltDate: parsedTitle.date,
    partial: parsedTitle.partial,
  };
}
