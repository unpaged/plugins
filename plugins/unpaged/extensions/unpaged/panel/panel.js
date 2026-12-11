(() => {
"use strict";

// Frontend controller for the GitHub Copilot desktop Unpaged side panel.
// Security invariant: never assign innerHTML with dynamic data — build all UI
// nodes via createElement + textContent and validate canvas links against
// https://unpaged.io/ and PR links against strict https://.../pull/<n>.

const VISIBLE_POLL_MS = 2500;
const RUNNING_POLL_MS = 1200;
const ERROR_POLL_BASE_MS = 3000;
const ERROR_POLL_MAX_MS = 30000;

const appEl = document.getElementById("app");
const sessionToken = new URLSearchParams(window.location.search).get("token") || "";

let repo = null;
let listening = { active: [], inactiveForRepo: [] };
let pluginUpdate = null;
let pendingUpdateConfirm = null;
let dismissedUpdateBanner = false;
let lastError = null;
let pollError = null;
let consecutivePollErrors = 0;
let refreshQueued = false;
let pendingAction = null;
let recentPlansOpen = false;
let previousListenersOpen = false;
let pollTimer = null;
let refreshInFlight = false;
let lastRenderSignature = "";

function visibleError() {
  return lastError || pollError;
}

function resetPollBackoff() {
  consecutivePollErrors = 0;
  pollError = null;
}

function nextPollDelayMs() {
  if (consecutivePollErrors > 0) {
    return Math.min(ERROR_POLL_MAX_MS, ERROR_POLL_BASE_MS * Math.pow(2, Math.min(consecutivePollErrors - 1, 4)));
  }
  const activeArch = repo?.architecture?.shown === "comparing";
  const activeListen = (listening?.active || []).some(
    (c) => c.replying || c.state === "connecting" || c.state === "reconnecting"
  );
  return activeArch || activeListen ? RUNNING_POLL_MS : VISIBLE_POLL_MS;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (typeof text === "string") node.textContent = text;
  return node;
}

function isSafeBoardUrl(url) {
  return (
    typeof url === "string" &&
    /^https:\/\/unpaged\.io\/document\/[A-Za-z0-9_-]{8,128}\/edit(?:\?nodeId=[A-Za-z0-9_-]{8,128})?$/.test(url)
  );
}

function isSafePrUrl(url) {
  return typeof url === "string" && /^https:\/\/[^/\s"'<>]+\/[^/\s"'<>]+\/[^/\s"'<>]+\/pull\/\d+$/.test(url);
}

function clearElement(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function buttonLabel(action) {
  if (action === "compare") return "Compare with code";
  if (action === "update") return "Update canvas";
  if (action === "create") return "Create architecture canvas";
  if (action === "redraw") return "Redraw in Warm Paper";
  return action;
}

function secondaryButtonLabel(action, shown) {
  if (action === "compare" && (shown === "behind" || shown === "stale")) {
    return "Compare again";
  }
  return buttonLabel(action);
}

function stageLabel(plan) {
  if (!plan) return "";
  if (plan.stage === "executing") return "Executing";
  if (plan.stage === "built") return "Built";
  if (plan.stage === "partial") {
    return Number.isSafeInteger(plan.openTasks) && plan.openTasks > 0
      ? `Partially built · ${plan.openTasks} open`
      : "Partially built";
  }
  return "Proposed";
}

function stageDotColor(stage) {
  if (stage === "executing" || stage === "built") return "green";
  if (stage === "partial") return "yellow";
  return "blue";
}

function listenerDotClass(item) {
  if (item.state === "stopped") {
    return item.reason === "http-409" ? "dot-yellow" : "dot-red";
  }
  if (item.replying || item.state === "connecting" || item.state === "reconnecting") {
    return "dot-yellow pulsing";
  }
  return "dot-green";
}

function listenerStatusText(item) {
  if (item.state === "stopped") {
    if (item.reason === "http-401") return { text: "Key revoked or expired — click Listen to re-arm", tone: "red" };
    if (item.reason === "http-409") return { text: "Superseded by a newer listener key", tone: "amber" };
    return { text: "Stopped", tone: "red" };
  }
  if (item.state === "connecting") return { text: "Connecting…", tone: "muted" };
  if (item.state === "reconnecting") return { text: "Reconnecting…", tone: "amber" };
  const fresh = item.unread > 0 ? `${item.unread} new` : "no new comments";
  const prefix = item.replying ? `${fresh} · replying…` : `Listening · ${fresh}`;
  const repoSuffix = item.inCurrentRepo === false ? " · another repo" : "";
  return { text: `${prefix}${repoSuffix}`, tone: "muted" };
}

function prStateLabel(state) {
  if (state === "open") return "Open";
  if (state === "draft") return "Draft";
  if (state === "merged") return "Merged";
  if (state === "closed") return "Closed";
  return "";
}

function prChecksLabel(checks) {
  if (!checks || typeof checks !== "object") return "";
  if (checks.state === "passing") return "Passed";
  if (checks.state === "running") return "Running";
  if (checks.state === "failing") return "Failing";
  return "";
}

function prChecksTitle(checks) {
  if (!checks || typeof checks !== "object") return "";
  const total = Number.isSafeInteger(checks.total) ? checks.total : 0;
  const passed = Number.isSafeInteger(checks.passed) ? checks.passed : 0;
  const pending = Number.isSafeInteger(checks.pending) ? checks.pending : 0;
  const failed = Number.isSafeInteger(checks.failed) ? checks.failed : 0;
  if (checks.state === "passing") {
    return total === 1 ? "1 check passing" : `All ${total} checks passing`;
  }
  if (checks.state === "running") {
    const base = `${pending} of ${total} checks running`;
    return passed > 0 ? `${base} (${passed} passed)` : base;
  }
  if (checks.state === "failing") {
    const base = `${failed} of ${total} checks failing`;
    return pending > 0 ? `${base}, ${pending} running` : base;
  }
  return "";
}

function resolvePlanPullRequests(planState) {
  const rawList = Array.isArray(planState?.prs)
    ? planState.prs
    : Array.isArray(planState?.current?.prs)
      ? planState.current.prs
      : [];
  const valid = rawList.filter(
    (item) => item && isSafePrUrl(item.url) && Number.isSafeInteger(item.number) && item.number > 0
  );
  if (valid.length > 0) return valid;
  const current = planState?.current;
  if (current && isSafePrUrl(current.prUrl) && Number.isSafeInteger(current.prNumber) && current.prNumber > 0) {
    return [{ number: current.prNumber, url: current.prUrl, isCrossRepo: false, state: null, checks: null }];
  }
  return [];
}

function computeSignature() {
  return JSON.stringify({
    repo,
    listening,
    pluginUpdate,
    pendingUpdateConfirm,
    dismissedUpdateBanner,
    lastError,
    pollError,
    pendingAction,
    recentPlansOpen,
    previousListenersOpen,
  });
}

function buildPluginUpdateBanner() {
  if (!pluginUpdate) return null;
  const showBanner =
    pluginUpdate.updating ||
    Boolean(pluginUpdate.error) ||
    Boolean(pendingUpdateConfirm) ||
    (pluginUpdate.needsRestart && !dismissedUpdateBanner) ||
    Boolean(pluginUpdate.updateAvailable);
  if (!showBanner) return null;

  const tone = pluginUpdate.error
    ? "update-banner-error"
    : pluginUpdate.needsRestart
      ? "update-banner-done"
      : pendingUpdateConfirm
        ? "update-banner-warn"
        : "update-banner-info";
  const banner = el("section", `update-banner ${tone}`);

  if (pluginUpdate.needsRestart && !pluginUpdate.updating) {
    const row = el("div", "update-banner-row");
    const text = el("div", "update-banner-text");
    const ver = pluginUpdate.updatedToVersion ? `v${pluginUpdate.updatedToVersion}` : "latest version";
    text.appendChild(el("strong", "update-banner-title", `Updated to ${ver}`));
    text.appendChild(
      el("span", "update-banner-sub", "Restart Copilot if changes do not appear right away. Your Unpaged sign-in stays saved.")
    );
    row.appendChild(text);
    const dismissBtn = el("button", "btn-link btn-link-muted", "Dismiss");
    dismissBtn.type = "button";
    dismissBtn.addEventListener("click", () => {
      dismissedUpdateBanner = true;
      renderPanel(true);
    });
    row.appendChild(dismissBtn);
    banner.appendChild(row);
    return banner;
  }

  if (pendingUpdateConfirm && !pluginUpdate.updating) {
    const text = el("div", "update-banner-text");
    text.appendChild(el("strong", "update-banner-title", "Update while listening?"));
    text.appendChild(
      el(
        "span",
        "update-banner-sub",
        `${pendingUpdateConfirm.warning} Updating may interrupt active polling — your Unpaged sign-in stays saved.`
      )
    );
    banner.appendChild(text);
    const actions = el("div", "update-banner-actions");
    const confirmBtn = el("button", "btn btn-amber btn-compact", "Update anyway");
    confirmBtn.type = "button";
    confirmBtn.disabled = pendingAction !== null;
    confirmBtn.addEventListener("click", () => handlePluginUpdate(true));
    const cancelBtn = el("button", "btn btn-secondary btn-compact", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => {
      pendingUpdateConfirm = null;
      renderPanel(true);
    });
    actions.appendChild(confirmBtn);
    actions.appendChild(cancelBtn);
    banner.appendChild(actions);
    return banner;
  }

  const row = el("div", "update-banner-row");
  const text = el("div", "update-banner-text");
  if (pluginUpdate.updating) {
    text.appendChild(el("strong", "update-banner-title", "Updating Unpaged plugin…"));
    text.appendChild(el("span", "update-banner-sub", "Your Unpaged sign-in stays saved."));
  } else if (pluginUpdate.error) {
    text.appendChild(el("strong", "update-banner-title", "Plugin update failed"));
    text.appendChild(el("span", "update-banner-sub", `${pluginUpdate.error} Or run: npx unpaged-cli update`));
  } else {
    const versions =
      pluginUpdate.currentVersion && pluginUpdate.latestVersion
        ? `v${pluginUpdate.currentVersion} → v${pluginUpdate.latestVersion}`
        : "New version";
    text.appendChild(el("strong", "update-banner-title", `Update available · ${versions}`));
    text.appendChild(el("span", "update-banner-sub", "Keeps your shared Unpaged sign-in."));
  }
  row.appendChild(text);

  const btnLabel = pluginUpdate.updating ? "Updating…" : pluginUpdate.error ? "Retry" : "Update";
  const btnClass = pluginUpdate.error ? "btn btn-secondary btn-compact" : "btn btn-primary btn-compact";
  const updateBtn = el("button", btnClass, btnLabel);
  updateBtn.type = "button";
  updateBtn.disabled = Boolean(pluginUpdate.updating) || pendingAction !== null;
  updateBtn.addEventListener("click", () => handlePluginUpdate(false));
  row.appendChild(updateBtn);
  banner.appendChild(row);
  return banner;
}

function buildPrList(prs, folded = false) {
  if (!Array.isArray(prs) || prs.length === 0) return null;
  const list = el("div", folded ? "pr-list pr-list-folded" : "pr-list");
  list.setAttribute("role", "list");
  list.setAttribute("aria-label", "Pull requests");

  for (const pr of prs) {
    const row = el("div", "pr-row");
    row.setAttribute("role", "listitem");

    const label = pr.isCrossRepo && pr.repoName ? `${pr.repoName}#${pr.number} ↗` : `PR #${pr.number} ↗`;
    const link = el("a", "pr-link", label);
    link.href = pr.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.title = pr.repoSlug ? `${pr.repoSlug}#${pr.number}` : `Pull request #${pr.number}`;
    row.appendChild(link);

    const stateText = prStateLabel(pr.state);
    const showChecks =
      (pr.state === "open" || pr.state === "draft") &&
      pr.checks &&
      ["passing", "running", "failing"].includes(pr.checks.state);

    if (stateText || showChecks) {
      const badges = el("div", "pr-badges");
      if (stateText) {
        badges.appendChild(el("span", `pr-pill pr-state-${pr.state}`, stateText));
      }
      if (showChecks) {
        const summary = prChecksTitle(pr.checks);
        const checkPill = el("span", `pr-pill pr-checks-${pr.checks.state}`);
        if (summary) {
          checkPill.title = summary;
          checkPill.setAttribute("aria-label", summary);
        }
        const icon = el("span", `pr-check-icon pr-check-icon-${pr.checks.state}`);
        icon.setAttribute("aria-hidden", "true");
        checkPill.appendChild(icon);
        const text = el("span", "pr-check-label", prChecksLabel(pr.checks));
        text.setAttribute("aria-hidden", "true");
        checkPill.appendChild(text);
        badges.appendChild(checkPill);
      }
      row.appendChild(badges);
    }

    list.appendChild(row);
  }
  return list;
}

function buildVisualPlanSection(currentRepo, currentListening) {
  const card = el("section", "panel-card");
  const planState = currentRepo.plan || {
    branch: currentRepo.branch || null,
    isDefaultBranch: Boolean(currentRepo.isDefaultBranch),
    current: null,
    prs: [],
    promotedFromPending: false,
    pendingOnDefault: false,
    recent: [],
  };
  const current = planState.current;
  const recent = Array.isArray(planState.recent) ? planState.recent : [];
  const prs = resolvePlanPullRequests(planState);

  const header = el("header", "panel-header");
  header.appendChild(el("span", "eyebrow", "VISUAL PLAN"));
  if (current) {
    header.appendChild(el("span", `stage-pill stage-${current.stage}`, stageLabel(current)));
  }
  card.appendChild(header);

  if (!current) {
    const folded = el("div", "folded-row");
    const left = el("div", "folded-left");
    left.appendChild(el("span", "status-dot status-dot-sm dot-gray"));
    const label = planState.branch
      ? `No visual plan on ${planState.branch}`
      : "No visual plan on this checkout";
    left.appendChild(el("span", "folded-label", label));
    folded.appendChild(left);

    const createBtn = el(
      "button",
      "btn btn-secondary btn-compact",
      pendingAction === "plan:create" ? "Starting…" : "Create visual plan"
    );
    createBtn.type = "button";
    createBtn.disabled = pendingAction !== null;
    createBtn.addEventListener("click", () => handlePlanAction("create"));
    folded.appendChild(createBtn);
    card.appendChild(folded);

    const foldedPrList = buildPrList(prs, true);
    if (foldedPrList) {
      card.appendChild(foldedPrList);
    }
  } else {
    const body = el("div", "section-body");

    if (isSafeBoardUrl(current.boardUrl)) {
      const row = el("div", "canvas-row canvas-row-flush");
      row.appendChild(el("span", "canvas-title", current.title || "Visual plan"));
      const openLink = el("a", "canvas-link", "Open canvas ↗");
      openLink.href = current.boardUrl;
      openLink.target = "_blank";
      openLink.rel = "noopener noreferrer";
      row.appendChild(openLink);
      body.appendChild(row);
    }

    const hasAsBuilt = isSafeBoardUrl(current.asBuiltUrl);
    const pendingNote = planState.pendingOnDefault
      ? "Drafted on default branch · will follow your next branch"
      : planState.promotedFromPending
        ? "Carried over from default branch"
        : "";

    if (hasAsBuilt || pendingNote) {
      const meta = el("div", "meta-links");
      if (hasAsBuilt) {
        const abLink = el(
          "a",
          "canvas-link",
          current.asBuiltDate ? `As built · ${current.asBuiltDate} ↗` : "Open as-built ↗"
        );
        abLink.href = current.asBuiltUrl;
        abLink.target = "_blank";
        abLink.rel = "noopener noreferrer";
        meta.appendChild(abLink);
      }
      if (pendingNote) {
        meta.appendChild(el("span", "meta-note", pendingNote));
      }
      body.appendChild(meta);
    }

    const prList = buildPrList(prs, false);
    if (prList) {
      body.appendChild(prList);
    }

    const btnRow = el("div", "btn-row");
    const asBuiltLabel = current.stage === "built" ? "Add as-built update" : "Compile as-built";
    const asBuiltBtn = el(
      "button",
      current.stage === "built" ? "btn btn-secondary btn-compact btn-grow" : "btn btn-primary btn-compact btn-grow",
      pendingAction === "plan:as-built" ? "Starting…" : asBuiltLabel
    );
    asBuiltBtn.type = "button";
    asBuiltBtn.disabled = pendingAction !== null;
    asBuiltBtn.addEventListener("click", () => handlePlanAction("as-built", current.documentId));
    btnRow.appendChild(asBuiltBtn);

    const alreadyListening = (currentListening.active || []).some(
      (item) => item.documentId === current.documentId && item.state !== "stopped"
    );
    if (!alreadyListening) {
      const listenBtn = el(
        "button",
        "btn btn-secondary btn-compact",
        pendingAction === `listen:${current.documentId}` ? "Starting…" : "Listen"
      );
      listenBtn.type = "button";
      listenBtn.disabled = pendingAction !== null;
      listenBtn.addEventListener("click", () =>
        handleListenStart(current.documentId, current.title || "Visual plan")
      );
      btnRow.appendChild(listenBtn);
    }

    const syncBtn = el(
      "button",
      "btn-link btn-link-muted",
      pendingAction === "plan:sync" ? "Syncing…" : "Sync"
    );
    syncBtn.type = "button";
    syncBtn.disabled = pendingAction !== null;
    syncBtn.addEventListener("click", () => handlePlanAction("sync", current.documentId));
    btnRow.appendChild(syncBtn);

    body.appendChild(btnRow);
    card.appendChild(body);
  }

  if (recent.length > 0) {
    const details = document.createElement("details");
    details.className = "drawer";
    details.open = recentPlansOpen;
    details.addEventListener("toggle", () => {
      recentPlansOpen = details.open;
      lastRenderSignature = computeSignature();
    });

    const summary = document.createElement("summary");
    summary.textContent = `Recent plans (${recent.length})`;
    details.appendChild(summary);

    const list = el("div", "drawer-list");
    for (const item of recent) {
      const row = el("div", "drawer-item");
      const left = el("div", "drawer-item-left");
      left.appendChild(el("span", `status-dot status-dot-sm dot-${stageDotColor(item.stage)}`));

      const textWrap = el("div", "drawer-item-text");
      if (isSafeBoardUrl(item.boardUrl)) {
        const titleLink = el("a", "drawer-item-title", item.title || "Visual plan");
        titleLink.href = item.boardUrl;
        titleLink.target = "_blank";
        titleLink.rel = "noopener noreferrer";
        textWrap.appendChild(titleLink);
      } else {
        textWrap.appendChild(el("span", "drawer-item-title", item.title || "Visual plan"));
      }
      const subParts = [stageLabel(item)];
      if (item.branch) subParts.push(item.branch);
      textWrap.appendChild(el("span", "drawer-item-sub", subParts.join(" · ")));
      left.appendChild(textWrap);
      row.appendChild(left);

      if (isSafeBoardUrl(item.asBuiltUrl)) {
        const ab = el("a", "canvas-link", "As-built ↗");
        ab.href = item.asBuiltUrl;
        ab.target = "_blank";
        ab.rel = "noopener noreferrer";
        row.appendChild(ab);
      } else if (isSafeBoardUrl(item.boardUrl)) {
        const open = el("a", "canvas-link", "Open ↗");
        open.href = item.boardUrl;
        open.target = "_blank";
        open.rel = "noopener noreferrer";
        row.appendChild(open);
      }
      list.appendChild(row);
    }
    details.appendChild(list);
    card.appendChild(details);
  }

  return card;
}

function buildListeningSection(currentListening) {
  const card = el("section", "panel-card");
  const activeItems = Array.isArray(currentListening?.active) ? currentListening.active : [];
  const inactiveItems = Array.isArray(currentListening?.inactiveForRepo) ? currentListening.inactiveForRepo : [];
  const liveCount = activeItems.filter((item) => item.state !== "stopped").length;

  const header = el("header", "panel-header");
  header.appendChild(el("span", "eyebrow", "CANVAS LISTENING"));
  if (liveCount > 1) {
    const stopAllBtn = el(
      "button",
      "btn-link btn-link-muted",
      pendingAction === "listen:stop-all" ? "Stopping…" : "Stop all"
    );
    stopAllBtn.type = "button";
    stopAllBtn.disabled = pendingAction !== null;
    stopAllBtn.addEventListener("click", () => handleListenStop(null, true));
    header.appendChild(stopAllBtn);
  }
  card.appendChild(header);

  if (activeItems.length === 0) {
    const folded = el("div", "folded-row");
    const left = el("div", "folded-left");
    left.appendChild(el("span", "status-dot status-dot-sm dot-gray"));
    left.appendChild(el("span", "folded-label", "Not listening"));
    folded.appendChild(left);
    card.appendChild(folded);
  } else {
    const list = el("div", "listen-list");
    for (const item of activeItems) {
      const row = el("div", "listen-row");
      const main = el("div", "listen-main");
      const dotWrap = el("span", "dot-wrap");
      dotWrap.appendChild(el("span", `status-dot status-dot-sm ${listenerDotClass(item)}`));
      main.appendChild(dotWrap);

      const info = el("div", "listen-info");
      const titleLine = el("div", "listen-title-line");
      if (isSafeBoardUrl(item.boardUrl)) {
        const link = el("a", "listen-title", item.title || item.documentId);
        link.href = item.boardUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        titleLine.appendChild(link);
      } else {
        titleLine.appendChild(el("span", "listen-title", item.title || item.documentId));
      }
      info.appendChild(titleLine);

      const statusMeta = listenerStatusText(item);
      const subClass =
        statusMeta.tone === "red"
          ? "listen-sub listen-sub-red"
          : statusMeta.tone === "amber"
            ? "listen-sub listen-sub-amber"
            : "listen-sub";
      info.appendChild(el("div", subClass, statusMeta.text));
      main.appendChild(info);
      row.appendChild(main);

      const actions = el("div", "listen-actions");
      if (item.state === "stopped") {
        const resumeBtn = el(
          "button",
          "btn btn-secondary btn-compact",
          pendingAction === `listen:${item.documentId}` ? "Starting…" : "Listen"
        );
        resumeBtn.type = "button";
        resumeBtn.disabled = pendingAction !== null;
        resumeBtn.addEventListener("click", () => handleListenStart(item.documentId, item.title || ""));
        actions.appendChild(resumeBtn);

        const dismissBtn = el("button", "btn-link btn-link-muted", "Dismiss");
        dismissBtn.type = "button";
        dismissBtn.disabled = pendingAction !== null;
        dismissBtn.addEventListener("click", () => handleListenStop(item.documentId, false, { dismiss: true }));
        actions.appendChild(dismissBtn);
      } else {
        const stopBtn = el(
          "button",
          "btn btn-secondary btn-compact",
          pendingAction === `stop:${item.documentId}` ? "Stopping…" : "Stop"
        );
        stopBtn.type = "button";
        stopBtn.disabled = pendingAction !== null;
        stopBtn.addEventListener("click", () => handleListenStop(item.documentId, false));
        actions.appendChild(stopBtn);
      }
      row.appendChild(actions);
      list.appendChild(row);
    }
    card.appendChild(list);
  }

  if (inactiveItems.length > 0) {
    const details = document.createElement("details");
    details.className = "drawer";
    details.open = previousListenersOpen;
    details.addEventListener("toggle", () => {
      previousListenersOpen = details.open;
      lastRenderSignature = computeSignature();
    });

    const summary = document.createElement("summary");
    summary.textContent = `Previously armed (${inactiveItems.length})`;
    details.appendChild(summary);

    const list = el("div", "drawer-list");
    for (const item of inactiveItems) {
      const row = el("div", "drawer-item");
      const left = el("div", "drawer-item-left");
      left.appendChild(el("span", "status-dot status-dot-sm dot-gray"));

      const textWrap = el("div", "drawer-item-text");
      if (isSafeBoardUrl(item.boardUrl)) {
        const titleLink = el("a", "drawer-item-title", item.title || item.documentId);
        titleLink.href = item.boardUrl;
        titleLink.target = "_blank";
        titleLink.rel = "noopener noreferrer";
        textWrap.appendChild(titleLink);
      } else {
        textWrap.appendChild(el("span", "drawer-item-title", item.title || item.documentId));
      }
      left.appendChild(textWrap);
      row.appendChild(left);

      const actions = el("div", "listen-actions");
      const listenBtn = el(
        "button",
        "btn btn-secondary btn-compact",
        pendingAction === `listen:${item.documentId}` ? "Starting…" : "Listen"
      );
      listenBtn.type = "button";
      listenBtn.disabled = pendingAction !== null;
      listenBtn.addEventListener("click", () => handleListenStart(item.documentId, item.title || ""));
      actions.appendChild(listenBtn);

      const revokeBtn = el(
        "button",
        "btn-link btn-link-muted",
        pendingAction === `revoke:${item.documentId}` ? "Revoking…" : "Revoke"
      );
      revokeBtn.type = "button";
      revokeBtn.disabled = pendingAction !== null;
      revokeBtn.addEventListener("click", () => handleListenRevoke(item.documentId));
      actions.appendChild(revokeBtn);

      row.appendChild(actions);
      list.appendChild(row);
    }
    details.appendChild(list);
    card.appendChild(details);
  }

  return card;
}

function buildArchitectureSection(currentRepo) {
  const arch = currentRepo.architecture || {
    shown: "none",
    color: "gray",
    headline: "No architecture document yet",
    detail: "Draw an architecture canvas from the code.",
    actions: ["create"],
    documentId: null,
    title: currentRepo.repoName,
    boardUrl: null,
  };
  const card = el("section", `panel-card state-${arch.shown}`);

  const header = el("header", "panel-header");
  header.appendChild(el("span", "eyebrow", "ARCHITECTURE"));
  card.appendChild(header);

  const statusRow = el("div", "status-row");
  const dotWrap = el("span", "dot-wrap");
  dotWrap.appendChild(el("span", `status-dot dot-${arch.color}${arch.shown === "comparing" ? " pulsing" : ""}`));
  statusRow.appendChild(dotWrap);

  const statusText = el("div", "status-text");
  statusText.appendChild(el("h2", `status-headline tone-${arch.color}`, arch.headline));
  statusText.appendChild(el("p", "status-detail", arch.detail));
  statusRow.appendChild(statusText);
  card.appendChild(statusRow);

  if (arch.documentId && isSafeBoardUrl(arch.boardUrl)) {
    const canvasRow = el("div", `canvas-row tone-surface-${arch.color}`);
    canvasRow.appendChild(el("span", "canvas-title", arch.title || currentRepo.repoName));
    const link = el("a", "canvas-link", "Open canvas ↗");
    link.href = arch.boardUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    canvasRow.appendChild(link);
    card.appendChild(canvasRow);
  }

  const actionsWrap = el("div", "actions");
  if (arch.shown === "comparing") {
    const busyBtn = el("button", "btn btn-disabled", arch.headline);
    busyBtn.type = "button";
    busyBtn.disabled = true;
    actionsWrap.appendChild(busyBtn);
  } else {
    (arch.actions || []).forEach((action, idx) => {
      const isPrimary = idx === 0;
      const label = isPrimary ? buttonLabel(action) : secondaryButtonLabel(action, arch.shown);
      const toneClass =
        isPrimary && (arch.shown === "behind" || arch.shown === "stale")
          ? "btn btn-amber"
          : isPrimary
            ? "btn btn-primary"
            : "btn btn-secondary";
      const btn = el("button", toneClass, pendingAction === `arch:${action}` ? "Starting…" : label);
      btn.type = "button";
      btn.disabled = pendingAction !== null;
      btn.addEventListener("click", () => handleArchitectureAction(action));
      actionsWrap.appendChild(btn);
    });
  }
  card.appendChild(actionsWrap);

  if (
    arch.legacyStyle === true &&
    arch.documentId &&
    arch.shown !== "comparing" &&
    arch.shown !== "lost" &&
    arch.shown !== "none"
  ) {
    const redrawRow = el("div", "legacy-redraw-row");
    redrawRow.appendChild(el("span", "legacy-redraw-note", "Older flat-white canvas"));
    const redrawBtn = el(
      "button",
      "btn-link",
      pendingAction === "arch:redraw" ? "Starting…" : "Redraw in Warm Paper"
    );
    redrawBtn.type = "button";
    redrawBtn.disabled = pendingAction !== null;
    redrawBtn.addEventListener("click", () => handleArchitectureAction("redraw"));
    redrawRow.appendChild(redrawBtn);
    card.appendChild(redrawRow);
  }

  if (arch.documentId && arch.shown !== "comparing" && arch.shown !== "none") {
    const syncRow = el("div", "sync-retry-row");
    const syncBtn = el("button", "btn-link", pendingAction === "arch:sync" ? "Syncing…" : "Sync status");
    syncBtn.type = "button";
    syncBtn.disabled = pendingAction !== null;
    syncBtn.addEventListener("click", () => handleArchitectureAction("sync"));
    syncRow.appendChild(syncBtn);
    card.appendChild(syncRow);
  }

  const footerText =
    arch.shown === "comparing"
      ? "Settles automatically once this Copilot chat finishes."
      : arch.shown === "none"
        ? "Reads the code and draws a new architecture canvas in this Copilot chat."
        : "Runs in this Copilot chat.";
  card.appendChild(el("footer", "panel-footer", footerText));
  return card;
}

function renderEmpty(title, subtitle) {
  clearElement(appEl);
  const stack = el("div", "panel-stack");
  const updateBanner = buildPluginUpdateBanner();
  if (updateBanner) stack.appendChild(updateBanner);

  const card = el("section", "panel-card");
  const header = el("header", "panel-header");
  header.appendChild(el("span", "eyebrow", "UNPAGED"));
  card.appendChild(header);

  const body = el("div", "empty-state");
  body.appendChild(el("h2", "status-headline", title));
  body.appendChild(el("p", "status-detail", subtitle));
  card.appendChild(body);
  stack.appendChild(card);

  if ((listening?.active || []).length > 0 || (listening?.inactiveForRepo || []).length > 0) {
    stack.appendChild(buildListeningSection(listening));
  }
  const bannerError = visibleError();
  if (bannerError) {
    stack.appendChild(el("p", "error-banner", bannerError));
  }
  appEl.appendChild(stack);
}

function renderPanel(force = false) {
  const sig = computeSignature();
  if (!force && sig === lastRenderSignature) return;
  lastRenderSignature = sig;

  if (!repo) {
    renderEmpty(
      "No git repository found",
      "Open a folder inside a git repository in Copilot to track visual plans, canvas listeners, and architecture status."
    );
    return;
  }

  clearElement(appEl);
  const stack = el("div", "panel-stack");

  const heading = el("header", "panel-heading");
  const topbar = el("div", "panel-topbar");
  topbar.appendChild(el("span", "eyebrow", "UNPAGED"));
  const meta = el("div", "topbar-meta");
  const repoBadge = el("span", "repo-badge", repo.repoName);
  repoBadge.title = `Repository: ${repo.repoName}`;
  meta.appendChild(repoBadge);
  topbar.appendChild(meta);
  heading.appendChild(topbar);

  if (repo.branch) {
    const branchBar = el("div", "panel-branchbar");
    branchBar.title = `Branch: ${repo.branch}`;
    const branchIcon = el("span", "branch-icon");
    branchIcon.setAttribute("aria-hidden", "true");
    branchBar.appendChild(branchIcon);
    const branchName = el("span", "branch-name");
    branchName.setAttribute("aria-label", `Branch: ${repo.branch}`);
    branchName.appendChild(el("span", "", repo.branch));
    branchBar.appendChild(branchName);
    heading.appendChild(branchBar);
  }
  stack.appendChild(heading);

  const updateBanner = buildPluginUpdateBanner();
  if (updateBanner) stack.appendChild(updateBanner);

  stack.appendChild(buildVisualPlanSection(repo, listening));
  stack.appendChild(buildListeningSection(listening));
  stack.appendChild(buildArchitectureSection(repo));

  const bannerError = visibleError();
  if (bannerError) {
    stack.appendChild(el("p", "error-banner", bannerError));
  }
  appEl.appendChild(stack);
}

function applySnapshot(data) {
  if (!data || typeof data !== "object") return;
  repo = data.repo || null;
  if (data.listening) {
    listening = data.listening;
  }
  if (data.pluginUpdate) {
    pluginUpdate = data.pluginUpdate;
  }
}

async function apiRequest(path, { method = "GET", body = undefined } = {}) {
  const headers = {
    "X-Unpaged-Token": sessionToken,
  };
  const opts = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function refreshStatus({ forceQueue = false } = {}) {
  if (refreshInFlight) {
    if (forceQueue) refreshQueued = true;
    return;
  }
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  refreshInFlight = true;
  try {
    const data = await apiRequest("/api/status");
    applySnapshot(data);
    resetPollBackoff();
    renderPanel();
  } catch (error) {
    consecutivePollErrors += 1;
    pollError = error?.message || "Could not read Unpaged status.";
    renderPanel();
  } finally {
    refreshInFlight = false;
    if (refreshQueued) {
      refreshQueued = false;
      if (document.visibilityState !== "hidden") {
        void refreshStatus();
        return;
      }
    }
    scheduleNextPoll();
  }
}

async function handlePlanAction(action, documentId = null) {
  if (pendingAction) return;
  pendingAction = `plan:${action}`;
  lastError = null;
  renderPanel(true);
  try {
    const res = await apiRequest("/api/plan/action", {
      method: "POST",
      body: { action, ...(documentId ? { documentId } : {}) },
    });
    if (res?.snapshot) applySnapshot(res.snapshot);
    resetPollBackoff();
    scheduleNextPoll();
  } catch (error) {
    lastError = error?.message || "Could not start visual plan action.";
  } finally {
    pendingAction = null;
    renderPanel(true);
  }
}

async function handleListenStart(documentId, title = "") {
  if (pendingAction) return;
  pendingAction = `listen:${documentId}`;
  lastError = null;
  renderPanel(true);
  try {
    const res = await apiRequest("/api/listen/start", {
      method: "POST",
      body: { documentId, title },
    });
    if (res?.snapshot) applySnapshot(res.snapshot);
    resetPollBackoff();
    scheduleNextPoll();
  } catch (error) {
    lastError = error?.message || "Could not start canvas listening.";
  } finally {
    pendingAction = null;
    renderPanel(true);
  }
}

async function handleListenStop(documentId, stopAll = false, { dismiss = false } = {}) {
  if (pendingAction) return;
  pendingAction = stopAll ? "listen:stop-all" : `stop:${documentId}`;
  lastError = null;
  renderPanel(true);
  try {
    const res = await apiRequest("/api/listen/stop", {
      method: "POST",
      body: stopAll ? { all: true } : { documentId, ...(dismiss ? { dismiss: true } : {}) },
    });
    if (res?.snapshot) applySnapshot(res.snapshot);
    if (res?.warning) {
      lastError = res.warning;
    }
    resetPollBackoff();
    scheduleNextPoll();
  } catch (error) {
    if (error?.data?.snapshot) applySnapshot(error.data.snapshot);
    lastError = error?.message || "Could not stop canvas listening.";
  } finally {
    pendingAction = null;
    renderPanel(true);
  }
}

async function handleListenRevoke(documentId) {
  if (pendingAction) return;
  pendingAction = `revoke:${documentId}`;
  lastError = null;
  renderPanel(true);
  try {
    const res = await apiRequest("/api/listen/revoke", {
      method: "POST",
      body: { documentId },
    });
    if (res?.snapshot) applySnapshot(res.snapshot);
    if (res?.warning) {
      lastError = res.warning;
    }
    resetPollBackoff();
    scheduleNextPoll();
  } catch (error) {
    if (error?.data?.snapshot) applySnapshot(error.data.snapshot);
    lastError = error?.message || "Could not revoke listener key.";
  } finally {
    pendingAction = null;
    renderPanel(true);
  }
}

async function handleArchitectureAction(action) {
  if (pendingAction) return;
  pendingAction = `arch:${action}`;
  lastError = null;
  renderPanel(true);
  try {
    const res = await apiRequest("/api/architecture/action", {
      method: "POST",
      body: { action },
    });
    if (res?.snapshot) applySnapshot(res.snapshot);
    resetPollBackoff();
    scheduleNextPoll();
  } catch (error) {
    if (error?.data?.snapshot) applySnapshot(error.data.snapshot);
    if (!error?.data?.alreadyRunning) {
      lastError = error?.message || "Could not start architecture action.";
    } else {
      resetPollBackoff();
    }
    scheduleNextPoll();
  } finally {
    pendingAction = null;
    renderPanel(true);
  }
}

async function handlePluginUpdate(force = false) {
  if (pendingAction || pluginUpdate?.updating) return;
  pendingAction = "plugin:update";
  pendingUpdateConfirm = null;
  dismissedUpdateBanner = false;
  lastError = null;
  if (pluginUpdate) {
    pluginUpdate = { ...pluginUpdate, updating: true, error: null };
  }
  renderPanel(true);
  try {
    const res = await apiRequest("/api/plugin/update", {
      method: "POST",
      body: { force: Boolean(force) },
    });
    if (res?.pluginUpdate) pluginUpdate = res.pluginUpdate;
    resetPollBackoff();
    scheduleNextPoll();
  } catch (error) {
    if (error?.status === 409 && error?.data?.needsConfirm) {
      if (error.data.pluginUpdate) {
        pluginUpdate = error.data.pluginUpdate;
      } else if (pluginUpdate) {
        pluginUpdate = { ...pluginUpdate, updating: false };
      }
      pendingUpdateConfirm = {
        warning: error.data.warning || "Active listening is running.",
      };
    } else if (error?.data?.pluginUpdate) {
      pluginUpdate = error.data.pluginUpdate;
    } else if (pluginUpdate) {
      pluginUpdate = {
        ...pluginUpdate,
        updating: false,
        error: error?.message || "Could not update the Unpaged plugin.",
      };
    }
  } finally {
    pendingAction = null;
    renderPanel(true);
  }
}

function syncTheme() {
  const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
  document.documentElement.dataset.theme = prefersDark ? "dark" : "light";
}

function scheduleNextPoll() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (document.visibilityState === "hidden") return;
  const delay = nextPollDelayMs();
  pollTimer = setTimeout(() => {
    refreshStatus();
  }, delay);
}

async function init() {
  syncTheme();
  window.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener?.("change", () => {
    syncTheme();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      refreshStatus({ forceQueue: true });
    } else if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  });
  window.addEventListener("focus", () => {
    if (consecutivePollErrors > 0 && document.visibilityState !== "hidden") {
      refreshStatus({ forceQueue: true });
    }
  });
  await refreshStatus();
}

init();
})();
