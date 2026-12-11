(() => {
"use strict";

// Frontend controller for the unified Unpaged side-pane panel.
// Security invariant: never assign innerHTML with dynamic data — build all UI
// nodes via createElement + textContent and validate canvas links against
// https://unpaged.io/.

const VISIBLE_POLL_MS = 2500;
const RUNNING_POLL_MS = 1500;
const ERROR_POLL_BASE_MS = 3000;
const ERROR_POLL_MAX_MS = 30000;
const WORKSPACE_TIMEOUT_MS = 2000;

const appEl = document.getElementById("app");
const consentDialog = document.getElementById("consent-dialog");
const consentEyebrow = document.getElementById("consent-eyebrow");

let workspaceUris = [];
let repos = [];
let topListening = { active: [], inactiveForRepo: [], otherActiveCount: 0 };
let pluginUpdate = null;
let pendingUpdateConfirm = null;
let dismissedUpdateBanner = false;
let selectedRepoRoot = null;
let lastError = null;
let pollError = null;
let consecutivePollErrors = 0;
let refreshQueued = false;
let pendingAction = null;
let pendingAutoToggle = false;
let consentTargetRepo = null;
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
  const activeArch = repos.some((r) => r.shown === "comparing");
  const activeListen = (topListening?.active || []).some(
    (c) => c.replying || c.state === "connecting" || c.state === "reconnecting"
  );
  return activeArch || activeListen ? RUNNING_POLL_MS : VISIBLE_POLL_MS;
}

const supportsNativeSwitch = "switch" in HTMLInputElement.prototype;

if (consentDialog && !("closedBy" in HTMLDialogElement.prototype)) {
  const outside = (event, dialog) => {
    const r = dialog.getBoundingClientRect();
    return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
  };
  let pressedOutside = false;
  consentDialog.addEventListener("pointerdown", (event) => {
    pressedOutside = outside(event, consentDialog);
  });
  consentDialog.addEventListener("pointerup", (event) => {
    if (pressedOutside && outside(event, consentDialog)) {
      consentDialog.close("cancel");
    }
  });
}

if (consentDialog) {
  consentDialog.addEventListener("close", () => {
    const target = consentTargetRepo;
    consentTargetRepo = null;
    if (consentDialog.returnValue === "enable" && target) {
      void toggleAutoUpdate(target, true);
    } else {
      renderPanel(true);
    }
  });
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
  if (action === "compare" && (shown === "behind" || shown === "stale" || shown === "attention")) {
    return "Compare again";
  }
  return buttonLabel(action);
}

function autoSubLabel(repo) {
  const auto = repo.auto || {};
  if (auto.running) {
    return "Running quiet background check…";
  }
  if (auto.error) {
    return "Paused — action needed";
  }
  if (auto.autoUpdate) {
    return "On · updates silently in background";
  }
  return "Off · turn on for silent background updates";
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
    if (item.reason === "chat-unavailable") return { text: "Chat unavailable — click Listen to resume", tone: "red" };
    if (item.reason === "http-401") return { text: "Key revoked or expired — click Listen to re-arm", tone: "red" };
    if (item.reason === "http-409") return { text: "Superseded by a newer listener key", tone: "amber" };
    return { text: "Stopped", tone: "red" };
  }
  if (item.state === "connecting") return { text: "Connecting…", tone: "muted" };
  if (item.state === "reconnecting") return { text: "Reconnecting…", tone: "amber" };
  if (item.externalCli) {
    const repoSuffix = item.inCurrentRepo ? "" : " · another repo";
    return { text: `Listening in terminal${repoSuffix}`, tone: "muted" };
  }
  const fresh = item.unread > 0 ? `${item.unread} new` : "no new comments";
  const prefix = item.replying ? `${fresh} · replying…` : `Listening · ${fresh}`;
  const repoSuffix = item.inCurrentRepo ? "" : " · another repo";
  return { text: `${prefix}${repoSuffix}`, tone: "muted" };
}

function currentRepo() {
  if (!repos.length) return null;
  if (selectedRepoRoot) {
    const match = repos.find((r) => r.repoRoot === selectedRepoRoot);
    if (match) return match;
  }
  selectedRepoRoot = repos[0].repoRoot;
  return repos[0];
}

function activeListeningState(repo) {
  return repo?.listening || topListening || { active: [], inactiveForRepo: [], otherActiveCount: 0 };
}

function computeSignature() {
  return JSON.stringify({
    workspaceUris,
    repos,
    topListening,
    pluginUpdate,
    pendingUpdateConfirm,
    dismissedUpdateBanner,
    selectedRepoRoot,
    lastError,
    pollError,
    pendingAction,
    pendingAutoToggle,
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
      el("span", "update-banner-sub", "Reload Antigravity if changes do not appear right away. Your Unpaged sign-in stays saved.")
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
    text.appendChild(el("strong", "update-banner-title", "Update while work is running?"));
    text.appendChild(
      el(
        "span",
        "update-banner-sub",
        `${pendingUpdateConfirm.warning} Updating may restart this panel — your Unpaged sign-in stays saved.`
      )
    );
    banner.appendChild(text);
    const actions = el("div", "update-banner-actions");
    const confirmBtn = el("button", "btn btn-amber btn-compact", "Update anyway");
    confirmBtn.type = "button";
    confirmBtn.disabled = pendingAction !== null || pendingAutoToggle;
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
  updateBtn.disabled = Boolean(pluginUpdate.updating) || pendingAction !== null || pendingAutoToggle;
  updateBtn.addEventListener("click", () => handlePluginUpdate(false));
  row.appendChild(updateBtn);
  banner.appendChild(row);
  return banner;
}

function renderEmpty(title, subtitle) {
  clearElement(appEl);
  const stack = el("div", "panel-stack");
  const updateBanner = buildPluginUpdateBanner();
  if (updateBanner) {
    stack.appendChild(updateBanner);
  }
  const card = el("section", "panel-card");
  const header = el("header", "panel-header");
  header.appendChild(el("span", "eyebrow", "UNPAGED"));
  card.appendChild(header);

  const body = el("div", "empty-state");
  body.appendChild(el("h2", "status-headline", title));
  body.appendChild(el("p", "status-detail", subtitle));
  card.appendChild(body);
  stack.appendChild(card);

  const listening = topListening || { active: [], inactiveForRepo: [] };
  if (listening.active.length > 0) {
    stack.appendChild(buildListeningSection(null, listening));
  }
  const bannerError = visibleError();
  if (bannerError) {
    stack.appendChild(el("p", "error-banner", bannerError));
  }
  appEl.appendChild(stack);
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

function buildVisualPlanSection(repo, listening) {
  const card = el("section", "panel-card");
  const planState = repo.plan || {
    branch: null,
    isDefaultBranch: false,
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
    createBtn.disabled = pendingAction !== null || pendingAutoToggle;
    createBtn.addEventListener("click", () => handlePlanAction(repo, "create"));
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
    asBuiltBtn.disabled = pendingAction !== null || pendingAutoToggle;
    asBuiltBtn.addEventListener("click", () => handlePlanAction(repo, "as-built", current.documentId));
    btnRow.appendChild(asBuiltBtn);

    const alreadyListening = (listening.active || []).some(
      (item) => item.documentId === current.documentId && item.state !== "stopped"
    );
    if (!alreadyListening) {
      const listenBtn = el(
        "button",
        "btn btn-secondary btn-compact",
        pendingAction === `listen:${current.documentId}` ? "Starting…" : "Listen"
      );
      listenBtn.type = "button";
      listenBtn.disabled = pendingAction !== null || pendingAutoToggle;
      listenBtn.addEventListener("click", () =>
        handleListenStart(repo, current.documentId, current.title || "Visual plan")
      );
      btnRow.appendChild(listenBtn);
    }

    const syncBtn = el(
      "button",
      "btn-link btn-link-muted",
      pendingAction === "plan:sync" ? "Syncing…" : "Sync"
    );
    syncBtn.type = "button";
    syncBtn.disabled = pendingAction !== null || pendingAutoToggle;
    syncBtn.addEventListener("click", () => handlePlanAction(repo, "sync", current.documentId));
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

function buildListeningSection(repo, listening) {
  const card = el("section", "panel-card");
  const activeItems = Array.isArray(listening?.active) ? listening.active : [];
  const inactiveItems = Array.isArray(listening?.inactiveForRepo) ? listening.inactiveForRepo : [];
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
    stopAllBtn.disabled = pendingAction !== null || pendingAutoToggle;
    stopAllBtn.addEventListener("click", () => handleListenStop(repo, null, true));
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
        resumeBtn.disabled = pendingAction !== null || pendingAutoToggle;
        resumeBtn.addEventListener("click", () =>
          handleListenStart(repo, item.documentId, item.title || "")
        );
        actions.appendChild(resumeBtn);
        const dismissBtn = el("button", "btn-link btn-link-muted", "Dismiss");
        dismissBtn.type = "button";
        dismissBtn.disabled = pendingAction !== null || pendingAutoToggle;
        dismissBtn.addEventListener("click", () =>
          handleListenStop(repo, item.documentId, false, { dismiss: true })
        );
        actions.appendChild(dismissBtn);
      } else if (item.externalCli) {
        const takeOverBtn = el(
          "button",
          "btn-link btn-link-muted",
          pendingAction === `listen:${item.documentId}` ? "Starting…" : "Take over"
        );
        takeOverBtn.type = "button";
        takeOverBtn.title = "Move listening from the terminal into this chat";
        takeOverBtn.disabled = pendingAction !== null || pendingAutoToggle;
        takeOverBtn.addEventListener("click", () =>
          handleListenStart(repo, item.documentId, item.title || "")
        );
        actions.appendChild(takeOverBtn);
        const stopBtn = el(
          "button",
          "btn btn-secondary btn-compact",
          pendingAction === `stop:${item.documentId}` ? "Stopping…" : "Stop"
        );
        stopBtn.type = "button";
        stopBtn.disabled = pendingAction !== null || pendingAutoToggle;
        stopBtn.addEventListener("click", () => handleListenStop(repo, item.documentId, false));
        actions.appendChild(stopBtn);
      } else {
        const stopBtn = el(
          "button",
          "btn btn-secondary btn-compact",
          pendingAction === `stop:${item.documentId}` ? "Stopping…" : "Stop"
        );
        stopBtn.type = "button";
        stopBtn.disabled = pendingAction !== null || pendingAutoToggle;
        stopBtn.addEventListener("click", () => handleListenStop(repo, item.documentId, false));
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
      listenBtn.disabled = pendingAction !== null || pendingAutoToggle;
      listenBtn.addEventListener("click", () =>
        handleListenStart(repo, item.documentId, item.title || "")
      );
      actions.appendChild(listenBtn);

      const revokeBtn = el(
        "button",
        "btn-link btn-link-muted",
        pendingAction === `revoke:${item.documentId}` ? "Revoking…" : "Revoke"
      );
      revokeBtn.type = "button";
      revokeBtn.disabled = pendingAction !== null || pendingAutoToggle;
      revokeBtn.addEventListener("click", () =>
        handleListenRevoke(repo, item.documentId, item.title || "")
      );
      actions.appendChild(revokeBtn);

      row.appendChild(actions);
      list.appendChild(row);
    }
    details.appendChild(list);
    card.appendChild(details);
  }

  return card;
}

function buildArchitectureSection(repo) {
  const card = el("section", `panel-card state-${repo.shown}`);

  const header = el("header", "panel-header");
  header.appendChild(el("span", "eyebrow", "ARCHITECTURE"));
  card.appendChild(header);

  const statusRow = el("div", "status-row");
  const dotWrap = el("span", "dot-wrap");
  dotWrap.appendChild(el("span", `status-dot dot-${repo.color}${repo.shown === "comparing" ? " pulsing" : ""}`));
  statusRow.appendChild(dotWrap);

  const statusText = el("div", "status-text");
  statusText.appendChild(el("h2", `status-headline tone-${repo.color}`, repo.headline));
  statusText.appendChild(el("p", "status-detail", repo.detail));
  statusRow.appendChild(statusText);
  card.appendChild(statusRow);

  if (repo.documentId && isSafeBoardUrl(repo.boardUrl)) {
    const canvasRow = el("div", `canvas-row tone-surface-${repo.color}`);
    canvasRow.appendChild(el("span", "canvas-title", repo.title || repo.repoName));
    const link = el("a", "canvas-link", "Open canvas ↗");
    link.href = repo.boardUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    canvasRow.appendChild(link);
    card.appendChild(canvasRow);
  }

  if (repo.documentId && repo.shown !== "none") {
    const auto = repo.auto || {};
    const branch = auto.defaultBranch || "main";
    const autoRow = el("div", "auto-row");
    const label = el("label", "auto-label");
    label.htmlFor = "auto-update-switch";
    label.appendChild(el("span", "auto-title", `Auto-update on ${branch}`));
    label.appendChild(el("span", "auto-sub", autoSubLabel(repo)));

    const toggle = document.createElement("input");
    toggle.id = "auto-update-switch";
    toggle.type = "checkbox";
    toggle.setAttribute("switch", "");
    if (!supportsNativeSwitch) {
      toggle.className = "switch-fallback";
      toggle.setAttribute("role", "switch");
    }
    toggle.checked = Boolean(auto.autoUpdate);
    toggle.disabled = pendingAutoToggle;
    toggle.addEventListener("change", () => {
      if (toggle.checked && !auto.consented && consentDialog?.showModal) {
        toggle.checked = false;
        consentTargetRepo = repo;
        if (consentEyebrow) {
          consentEyebrow.textContent = `ONE-TIME SETUP · ${repo.repoName}`;
        }
        consentDialog.returnValue = "";
        consentDialog.showModal();
        return;
      }
      void toggleAutoUpdate(repo, toggle.checked);
    });

    autoRow.appendChild(label);
    autoRow.appendChild(toggle);
    card.appendChild(autoRow);
  }

  if (repo.shown === "attention" && repo.auto?.error) {
    const banner = el("div", "attention-banner");
    banner.appendChild(el("p", "attention-text", repo.auto.error.message || "Auto-update needs attention."));
    const retryBtn = el("button", "btn btn-attention", pendingAction === "retry-auto" ? "Retrying…" : "Retry auto-update");
    retryBtn.type = "button";
    retryBtn.disabled = pendingAction !== null || pendingAutoToggle;
    retryBtn.addEventListener("click", () => handleRetryAuto(repo));
    banner.appendChild(retryBtn);
    card.appendChild(banner);
  }

  const actionsWrap = el("div", "actions");
  if (repo.shown === "comparing") {
    const busyBtn = el("button", "btn btn-disabled", repo.headline);
    busyBtn.type = "button";
    busyBtn.disabled = true;
    actionsWrap.appendChild(busyBtn);
  } else {
    (repo.actions || []).forEach((action, idx) => {
      const isPrimary = idx === 0;
      const label = isPrimary ? buttonLabel(action) : secondaryButtonLabel(action, repo.shown);
      const toneClass =
        isPrimary && (repo.shown === "behind" || repo.shown === "stale")
          ? "btn btn-amber"
          : isPrimary
            ? "btn btn-primary"
            : "btn btn-secondary";
      const btn = el("button", toneClass, pendingAction === action ? "Starting…" : label);
      btn.type = "button";
      btn.disabled = pendingAction !== null || pendingAutoToggle;
      btn.addEventListener("click", () => handleAction(repo, action));
      actionsWrap.appendChild(btn);
    });
  }
  card.appendChild(actionsWrap);

  if (
    repo.legacyStyle === true &&
    repo.documentId &&
    repo.shown !== "comparing" &&
    repo.shown !== "lost" &&
    repo.shown !== "none"
  ) {
    const redrawRow = el("div", "legacy-redraw-row");
    redrawRow.appendChild(el("span", "legacy-redraw-note", "Older flat-white canvas"));
    const redrawBtn = el(
      "button",
      "btn-link",
      pendingAction === "redraw" ? "Starting…" : "Redraw in Warm Paper"
    );
    redrawBtn.type = "button";
    redrawBtn.disabled = pendingAction !== null || pendingAutoToggle;
    redrawBtn.addEventListener("click", () => handleAction(repo, "redraw"));
    redrawRow.appendChild(redrawBtn);
    card.appendChild(redrawRow);
  }

  if (repo.documentId && repo.shown !== "comparing" && repo.shown !== "none") {
    const syncRow = el("div", "sync-retry-row");
    const syncBtn = el("button", "btn-link", pendingAction === "sync" ? "Starting…" : "Sync status");
    syncBtn.type = "button";
    syncBtn.disabled = pendingAction !== null;
    syncBtn.addEventListener("click", () => handleAction(repo, "sync"));
    syncRow.appendChild(syncBtn);
    card.appendChild(syncRow);
  }

  const footerText =
    repo.shown === "comparing" && repo.auto?.running && !repo.activeRun
      ? "Running quietly in the background without touching your active chat."
      : repo.shown === "comparing" && repo.activeRunInOtherSession
        ? "Settles automatically once that chat finishes."
        : repo.shown === "comparing"
          ? "Settles automatically once the open chat finishes."
          : repo.shown === "none"
            ? "Reads the code and draws a new canvas in your open chat. Auto-update turns on automatically."
            : repo.auto?.autoUpdate
              ? "Background updates track the default branch silently. Manual actions run in your open chat."
              : "Runs in your currently open chat.";
  card.appendChild(el("footer", "panel-footer", footerText));
  return card;
}

function renderPanel(force = false) {
  const sig = computeSignature();
  if (!force && sig === lastRenderSignature) return;
  lastRenderSignature = sig;

  if (!workspaceUris.length) {
    renderEmpty("No project open", "Open a git repository in Antigravity to view visual plans, canvas listeners, and architecture status.");
    return;
  }
  const repo = currentRepo();
  if (!repo) {
    renderEmpty("No git repository found", "Open a folder inside a git repository to track visual plans and architecture documents.");
    return;
  }

  clearElement(appEl);
  const stack = el("div", "panel-stack");

  const heading = el("header", "panel-heading");
  const topbar = el("div", "panel-topbar");
  topbar.appendChild(el("span", "eyebrow", "UNPAGED"));
  const meta = el("div", "topbar-meta");
  if (repos.length > 1) {
    const nameCounts = new Map();
    for (const item of repos) {
      nameCounts.set(item.repoName, (nameCounts.get(item.repoName) || 0) + 1);
    }
    const select = el("select", "repo-select");
    select.setAttribute("aria-label", "Select repository");
    select.title = `Repository: ${repo.repoName}`;
    repos.forEach((item, index) => {
      const option = document.createElement("option");
      option.value = item.repoRoot;
      const hasDupName = (nameCounts.get(item.repoName) || 0) > 1;
      option.textContent =
        hasDupName && item.plan?.branch
          ? `${item.repoName} · ${item.plan.branch}`
          : `${item.repoName} (${index + 1}/${repos.length})`;
      if (item.repoRoot === repo.repoRoot) option.selected = true;
      select.appendChild(option);
    });
    select.addEventListener("change", (event) => {
      selectedRepoRoot = event.target.value;
      lastError = null;
      renderPanel(true);
    });
    meta.appendChild(select);
  } else {
    const repoBadge = el("span", "repo-badge", repo.repoName);
    repoBadge.title = `Repository: ${repo.repoName}`;
    meta.appendChild(repoBadge);
  }
  topbar.appendChild(meta);
  heading.appendChild(topbar);

  if (repo.plan?.branch) {
    const branchBar = el("div", "panel-branchbar");
    branchBar.title = `Branch: ${repo.plan.branch}`;
    const branchIcon = el("span", "branch-icon");
    branchIcon.setAttribute("aria-hidden", "true");
    branchBar.appendChild(branchIcon);
    const branchName = el("span", "branch-name");
    branchName.setAttribute("aria-label", `Branch: ${repo.plan.branch}`);
    branchName.appendChild(el("span", "", repo.plan.branch));
    branchBar.appendChild(branchName);
    heading.appendChild(branchBar);
  }

  stack.appendChild(heading);

  const updateBanner = buildPluginUpdateBanner();
  if (updateBanner) {
    stack.appendChild(updateBanner);
  }

  const listening = activeListeningState(repo);
  stack.appendChild(buildVisualPlanSection(repo, listening));
  stack.appendChild(buildListeningSection(repo, listening));
  stack.appendChild(buildArchitectureSection(repo));

  const bannerError = visibleError();
  if (bannerError) {
    stack.appendChild(el("p", "error-banner", bannerError));
  }

  appEl.appendChild(stack);
}

async function sidecarFetch(path, body) {
  const fetcher = window.sidecar?.fetch || ((u, opts) => fetch(u, opts));
  const payload =
    body && typeof body === "object" && !Array.isArray(body)
      ? {
          conversationId: window.sidecar?.conversationId || "",
          ...body,
        }
      : body;
  const res = await fetcher(path, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    let errData = null;
    try {
      errData = await res.json();
      if (errData?.error) msg = errData.error;
    } catch {
      // Keep status message.
    }
    const err = new Error(msg);
    err.status = res.status;
    err.data = errData;
    throw err;
  }
  return res.json();
}

function applyListeningUpdate(repo, listening) {
  if (!listening) return;
  topListening = listening;
  if (repo) {
    repos = repos.map((item) => (item.repoRoot === repo.repoRoot ? { ...item, listening } : item));
  }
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
    const data = await sidecarFetch("/api/status", {
      workspaceUris,
      conversationId: window.sidecar?.conversationId || "",
    });
    repos = Array.isArray(data?.repos) ? data.repos : [];
    if (data?.listening) {
      topListening = data.listening;
    }
    if (data?.pluginUpdate) {
      pluginUpdate = data.pluginUpdate;
    }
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
    const res = await sidecarFetch("/api/plugin/update", { force: Boolean(force) });
    if (res?.pluginUpdate) {
      pluginUpdate = res.pluginUpdate;
    }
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
        warning: error.data.warning || "Active background work is running.",
      };
    } else {
      if (error?.data?.pluginUpdate) {
        pluginUpdate = error.data.pluginUpdate;
      } else if (pluginUpdate) {
        pluginUpdate = {
          ...pluginUpdate,
          updating: false,
          error: error?.message || "Could not update the Unpaged plugin.",
        };
      }
    }
  } finally {
    pendingAction = null;
    renderPanel(true);
  }
}

async function sendPromptToChat(prompt) {
  if (!window.sidecar?.conversationId || !window.sidecar?.agent?.sendMessage) {
    throw new Error("Open a chat in this repository first, then click again.");
  }
  const sendResult = await window.sidecar.agent.sendMessage(prompt);
  if (sendResult && typeof sendResult === "object" && sendResult.error) {
    throw new Error(String(sendResult.error));
  }
}

async function handlePlanAction(repo, action, documentId = null) {
  if (pendingAction) return;
  if (!window.sidecar?.conversationId || !window.sidecar?.agent?.sendMessage) {
    lastError = "Open a chat in this repository first, then click again.";
    renderPanel(true);
    return;
  }
  pendingAction = `plan:${action}`;
  lastError = null;
  renderPanel(true);
  try {
    const res = await sidecarFetch("/api/plan/action", {
      repoRoot: repo.repoRoot,
      action,
      documentId,
      workspaceUris,
    });
    if (!res?.prompt) {
      throw new Error("Missing action prompt from sidecar server.");
    }
    await sendPromptToChat(res.prompt);
    resetPollBackoff();
    scheduleNextPoll();
  } catch (error) {
    lastError = error?.message || "Could not send plan action to the chat.";
  } finally {
    pendingAction = null;
    renderPanel(true);
  }
}

async function handleListenStart(repo, documentId, title = "") {
  if (pendingAction) return;
  if (!window.sidecar?.conversationId) {
    lastError = "Open a chat in this repository first, then try again.";
    renderPanel(true);
    return;
  }
  pendingAction = `listen:${documentId}`;
  lastError = null;
  renderPanel(true);
  try {
    const res = await sidecarFetch("/api/listen/start", {
      documentId,
      title,
      conversationId: window.sidecar.conversationId,
      repoRoot: repo?.repoRoot || "",
      workspaceUris,
    });
    if (res?.listening) {
      applyListeningUpdate(repo, res.listening);
    }
    if (res?.needsMint && res?.prompt) {
      await sendPromptToChat(res.prompt);
    } else if (res?.error) {
      throw new Error(res.error);
    }
    resetPollBackoff();
    scheduleNextPoll();
  } catch (error) {
    lastError = error?.message || "Could not start canvas listening.";
  } finally {
    pendingAction = null;
    renderPanel(true);
  }
}

async function handleListenStop(repo, documentId, stopAll = false, { dismiss = false } = {}) {
  if (pendingAction) return;
  pendingAction = stopAll ? "listen:stop-all" : `stop:${documentId}`;
  lastError = null;
  renderPanel(true);
  try {
    const res = await sidecarFetch("/api/listen/stop", {
      ...(stopAll ? { all: true } : { documentId, ...(dismiss ? { dismiss: true } : {}) }),
      conversationId: window.sidecar?.conversationId || "",
      repoRoot: repo?.repoRoot || "",
      workspaceUris,
    });
    if (res?.listening) {
      applyListeningUpdate(repo, res.listening);
      if (!dismiss) {
        const activeAfter = Array.isArray(res.listening.active) ? res.listening.active : [];
        const stillRunning = stopAll
          ? activeAfter.some((item) => item.state !== "stopped")
          : activeAfter.some((item) => item.documentId === documentId && item.state !== "stopped");
        if (stillRunning) {
          lastError = stopAll
            ? "One or more listeners could not be stopped — try again or stop them from their terminal."
            : "Could not stop this listener — try again or stop it from its terminal.";
        }
      }
    }
    resetPollBackoff();
    scheduleNextPoll();
  } catch (error) {
    lastError = error?.message || "Could not stop canvas listening.";
  } finally {
    pendingAction = null;
    renderPanel(true);
  }
}

async function handleListenRevoke(repo, documentId, title = "") {
  if (pendingAction) return;
  if (!window.sidecar?.conversationId || !window.sidecar?.agent?.sendMessage) {
    lastError = "Open a chat in this repository first to revoke the key on Unpaged.";
    renderPanel(true);
    return;
  }
  pendingAction = `revoke:${documentId}`;
  lastError = null;
  renderPanel(true);
  try {
    const res = await sidecarFetch("/api/listen/revoke", {
      documentId,
      title,
      conversationId: window.sidecar.conversationId,
      repoRoot: repo?.repoRoot || "",
      workspaceUris,
    });
    if (res?.listening) {
      applyListeningUpdate(repo, res.listening);
    }
    if (res?.prompt) {
      await sendPromptToChat(res.prompt);
    }
    resetPollBackoff();
    scheduleNextPoll();
  } catch (error) {
    lastError = error?.message || "Could not revoke listener key.";
  } finally {
    pendingAction = null;
    renderPanel(true);
  }
}

async function toggleAutoUpdate(repo, enabled) {
  if (pendingAutoToggle) return;
  pendingAutoToggle = true;
  lastError = null;
  renderPanel(true);
  try {
    const res = await sidecarFetch("/api/auto-update", {
      repoRoot: repo.repoRoot,
      enabled: Boolean(enabled),
      workspaceUris,
    });
    if (res?.status) {
      repos = repos.map((item) =>
        item.repoRoot === repo.repoRoot
          ? { ...res.status, plan: item.plan, listening: item.listening }
          : item
      );
    }
    resetPollBackoff();
    scheduleNextPoll();
  } catch (error) {
    lastError = error?.message || "Could not update Auto-update preference.";
  } finally {
    pendingAutoToggle = false;
    renderPanel(true);
  }
}

async function handleRetryAuto(repo) {
  if (pendingAction) return;
  pendingAction = "retry-auto";
  lastError = null;
  renderPanel(true);
  try {
    const res = await sidecarFetch("/api/retry-auto", {
      repoRoot: repo.repoRoot,
      workspaceUris,
    });
    if (res?.status) {
      repos = repos.map((item) =>
        item.repoRoot === repo.repoRoot
          ? { ...res.status, plan: item.plan, listening: item.listening }
          : item
      );
    }
    resetPollBackoff();
    scheduleNextPoll();
  } catch (error) {
    lastError = error?.message || "Could not retry Auto-update.";
  } finally {
    pendingAction = null;
    renderPanel(true);
  }
}

async function handleAction(repo, action) {
  if (pendingAction) return;
  if (!window.sidecar?.conversationId || !window.sidecar?.agent?.sendMessage) {
    lastError = "Open a chat in this repository first, then click again.";
    renderPanel(true);
    return;
  }
  pendingAction = action;
  lastError = null;
  renderPanel(true);

  let startedRun = false;
  try {
    const started = await sidecarFetch("/api/start-run", {
      repoRoot: repo.repoRoot,
      action,
      workspaceUris,
    });
    startedRun = true;
    if (started?.status) {
      repos = repos.map((item) =>
        item.repoRoot === repo.repoRoot
          ? { ...started.status, plan: item.plan, listening: item.listening }
          : item
      );
      renderPanel(true);
    }

    const prompt = started?.prompt;
    if (!prompt) {
      throw new Error("Missing action prompt from sidecar server.");
    }

    await sendPromptToChat(prompt);
    resetPollBackoff();
    scheduleNextPoll();
  } catch (error) {
    if (error?.status === 409 && error?.data?.status) {
      repos = repos.map((item) =>
        item.repoRoot === repo.repoRoot
          ? { ...error.data.status, plan: item.plan, listening: item.listening }
          : item
      );
      lastError = null;
      resetPollBackoff();
      scheduleNextPoll();
    } else {
      lastError = error?.message || "Could not send action to the chat.";
      if (startedRun) {
        await sidecarFetch("/api/clear-run", {
          repoRoot: repo.repoRoot,
          workspaceUris,
        }).catch(() => {});
      }
      await refreshStatus();
    }
  } finally {
    pendingAction = null;
    renderPanel(true);
  }
}

function measureColorLuminance(cssColor) {
  if (typeof cssColor !== "string" || !cssColor.trim()) return null;
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none;";
  probe.style.color = cssColor.trim();
  if (!probe.style.color) return null;
  const mount = document.body || document.documentElement;
  mount.appendChild(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  const nums = (resolved.match(/[\d.]+/g) || []).map(Number);
  if (nums.length < 3 || nums.slice(0, 3).some((n) => !Number.isFinite(n))) return null;
  const scale = resolved.startsWith("color(") ? 1 : 255;
  const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function syncHostTheme(vars) {
  const root = document.documentElement;
  const bg = vars?.["--background"] || getComputedStyle(root).getPropertyValue("--background");
  const lum = measureColorLuminance(bg);
  if (lum !== null) {
    root.dataset.followHost = "true";
    root.dataset.theme = lum < 0.45 ? "dark" : "light";
    return;
  }
  delete root.dataset.followHost;
  const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
  root.dataset.theme = prefersDark ? "dark" : "light";
}

function extractWorkspaceUrisFromMetadata(data) {
  const meta =
    data?.response?.conversationMetadata?.metadata ||
    data?.response?.conversation_metadata?.metadata ||
    data?.metadata ||
    null;
  if (!meta || typeof meta !== "object") return [];
  const seen = new Set();
  const uris = [];
  const addUri = (raw) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      uris.push(trimmed);
    }
  };
  if (Array.isArray(meta.workspaceUris)) {
    for (const uri of meta.workspaceUris) addUri(uri);
  }
  if (Array.isArray(meta.workspaces)) {
    for (const ws of meta.workspaces) {
      addUri(ws?.gitRootAbsoluteUri || ws?.workspaceFolderAbsoluteUri);
    }
  }
  return uris;
}

async function resolveInitialWorkspaceUris() {
  let uris = [];
  if (window.sidecar?.getWorkspaceUris) {
    let timerId = null;
    try {
      const result = await Promise.race([
        window.sidecar.getWorkspaceUris(),
        new Promise((resolveTimeout) => {
          timerId = setTimeout(() => resolveTimeout(null), WORKSPACE_TIMEOUT_MS);
        }),
      ]);
      if (Array.isArray(result)) {
        uris = result;
      }
    } catch {
      uris = [];
    } finally {
      if (timerId !== null) clearTimeout(timerId);
    }
  }
  if (!uris.length && window.sidecar?.conversationId && window.sidecar?.agent?.getConversationMetadata) {
    try {
      const metaRes = await window.sidecar.agent.getConversationMetadata(window.sidecar.conversationId);
      const fallback = extractWorkspaceUrisFromMetadata(metaRes);
      if (fallback.length) uris = fallback;
    } catch {
      // Keep empty list until the host pushes workspace URIs.
    }
  }
  return uris;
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
  syncHostTheme();
  window.addEventListener("message", (event) => {
    if (event.data?.type === "theme-change") {
      syncHostTheme(event.data.payload?.cssVariables);
    }
  });
  window.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener?.("change", () => {
    syncHostTheme();
  });

  renderEmpty("Loading Unpaged status…", "Checking workspace repositories.");

  let sawWorkspacePush = false;
  if (window.sidecar?.onWorkspaceChange) {
    window.sidecar.onWorkspaceChange((nextUris) => {
      sawWorkspacePush = true;
      workspaceUris = Array.isArray(nextUris) ? nextUris : [];
      refreshStatus({ forceQueue: true });
    });
  }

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

  const resolvedUris = await resolveInitialWorkspaceUris();
  if (!sawWorkspacePush || !workspaceUris.length) {
    workspaceUris = resolvedUris;
  }
  await refreshStatus();
}

init();
})();
