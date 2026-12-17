# Changelog

All notable changes to the Unpaged plugins. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Unprefixed versions refer to `plugins/unpaged/.claude-plugin/plugin.json`; Codex entries name their package and use `plugins/unpaged-codex/.codex-plugin/plugin.json`; Antigravity entries name their package and use `plugins/unpaged-antigravity/plugin.json`; CLI entries use `packages/unpaged-cli/package.json`.

## [unpaged-cli 0.4.0] - 2026-12-17

### Added

- **Direct disk installation for GitHub Copilot without the `copilot` CLI (`packages/unpaged-cli`):**
  - Detects GitHub Copilot desktop app installations and `~/.copilot` (`$COPILOT_HOME`) across macOS, Windows, and Linux when no `copilot` binary is on `PATH`.
  - Extracts `plugins/unpaged` into `<copilotHome>/installed-plugins/unpaged/unpaged` and atomically updates `<copilotHome>/config.json` (JSONC-safe, preserving leading comments, existing plugins, `installed_at`, and explicit disabled state) and `<copilotHome>/settings.json` (`extraKnownMarketplaces.unpaged` and `enabledPlugins["unpaged@unpaged"]`), with full `status` and `update` support.

### Fixed

- **Resilient CLI-less desktop detection and bundled-CLI fallback across all four agents (`packages/unpaged-cli`):**
  - Falls back to direct disk installation automatically when a desktop-bundled Claude or Codex CLI binary fails (for example when `git` is absent), and falls back to disk inspection when a bundled CLI's inspection call fails.
  - Expands macOS and Windows desktop discovery for Claude, Codex (`CodexCLI.app`, `~/Library/Application Support/Codex`, `com.openai.codex`), and Antigravity (`~/Library/Application Support/Antigravity`), and prunes stale Codex cached version directories on direct updates.

## [1.27.1] - 2026-12-11

### Fixed

- **Recover Copilot side-panel polling after refresh errors (`plugins/unpaged`):**
  - Keeps scheduling `/api/status` refreshes with exponential backoff (`3s` up to `30s`) after failed polls instead of freezing polling permanently, clears the poll error banner once a refresh succeeds while preserving action errors, and retries immediately on window focus when recovering from an error.

## [unpaged-antigravity 0.14.1] - 2026-12-11

### Fixed

- **Recover side-panel polling after refresh errors and clean up stale redraw runs (`plugins/unpaged-antigravity`):**
  - Keeps scheduling `/api/status` refreshes with exponential backoff (`3s` up to `30s`) after failed polls instead of freezing polling permanently, clears the poll error banner once a refresh succeeds while preserving action errors, and retries immediately on window focus when recovering from an error.
  - Cleans up prior-canvas run files belonging to the same repository in `saveVerdictForRepo` and `clearRunState` when `redraw` (or `create`) switches `.unpaged/architecture.json` to a new canvas ID.

## [1.27.0] - 2026-12-11

### Added

- **Warm Paper architecture documents and opt-in `redraw` (`plugins/unpaged`):**
  - Redesigned `/unpaged:architecture` around the Warm Paper design system (`#f6efe3` backdrop, elevated `#fffaf1` cards with `#ddd0ba` offset shadows, `Outfit`/`Inter` typography, semantic sage/amber/crimson stripes with explicit C4 eyebrows, Unpaged Blue (`#1d4ed8` portal borders and `Next →` pills) reserved for clickable portals, and a clean separation between the System Map, `1..9` portals strip, Top System Rules, and Key & Shortcuts dock).
  - Adapts depth automatically across small repos, multi-part apps, and monorepos; adds `/unpaged:architecture redraw` (plus **Redraw** / **Redraw in Warm Paper** in the Copilot side panel) to upgrade older flat-white or folder-drawn canvases cleanly without losing human notes or teammate access without warning.

### Changed

- **Anti-rot 4-tier architecture updates, consolidated changelog, and live OAuth pre-check (`plugins/unpaged`):**
  - Updated `/unpaged:architecture update` and background Auto-update (`monitors/auto-architecture-worker-core.mjs`, `monitors/auto-architecture-sync.mjs`) to preserve legacy flat-white styling on routine updates, check attached bound connector labels when cards change, retire removed items without pinning `Retired` on deleted elements (pinning surviving child/parent canvas titles instead), and consolidate routine rewrites and removals with brief old wording (escaping verbatim `@agent` as `[at]agent`) into a single rolling changelog thread on the root date note.
  - Added fail-open live `document_get` pre-checks (`monitors/auto-architecture-mcp.mjs`, reading/refreshing `~/.unpaged/auth.json` under `~/.unpaged/auth.lock` only for opted-in background Auto-update runs) so teammate-synced canvases skip spawning `claude -p` at zero usage, while preserving `legacyStyle` across background verdicts and CLI `record-verdict` / `enable` (`--legacy-style`).
  - Updated shortcut hints in `/unpaged:visual-plan` to `1–N jump · Cmd/Ctrl+O map · Cmd/Ctrl+F find · Cmd/Ctrl+Enter present` and added parity checks across plugins.

## [unpaged-antigravity 0.14.0] - 2026-12-11

### Added

- **Warm Paper architecture documents and **Redraw in Warm Paper** (`plugins/unpaged-antigravity`):**
  - Redesigned the `architecture` skill (`SKILL.md` and modular `references/`) with the Warm Paper visual system, separated Overview system map and `1..9` portal dock, adaptive repo-size tiers, and `/unpaged:architecture redraw`.
  - Surfaces legacy flat-white detection (`legacyStyle`) and a one-click **Redraw in Warm Paper** action in the unified **Unpaged** side panel and `architecture` command replies.

### Changed

- **Anti-rot 4-tier updates, rolling root changelog, and live background pre-checks (`plugins/unpaged-antigravity`):**
  - Updated `architecture update` and mirrored `monitors/auto-architecture-*` modules so routine updates preserve legacy styling, check bound connector labels on modified cards, pin `Retired` only on surviving titles, and consolidate routine rewrites/removals (with brief old wording and `[at]agent` escaping) in the root date note changelog thread.
  - Added fail-open live `document_get` pre-checks (`monitors/auto-architecture-mcp.mjs`) for opted-in background Auto-update runs, preserved `legacyStyle` across shared verdicts and Antigravity mirrors, updated `visual-plan` shortcut hints, and added `scripts/check-architecture-parity.mjs` verification.

## [unpaged-codex 0.16.4] - 2026-12-11

### Changed

- **Update canvas shortcut hints (`plugins/unpaged-codex`):**
  - Aligned the bottom scaffolding dock shortcut hint in `skills/visual-plan/SKILL.md` to `1–N jump · Cmd/Ctrl+O map · Cmd/Ctrl+F find · Cmd/Ctrl+Enter present`.

## [1.26.3] - 2026-12-11

### Fixed

- **Stop local whiteboard listing from launching a closed Unpaged for Mac (`plugins/unpaged`):**
  - Bundles the updated `mcp-bridge.mjs` so `document_list({ local: true })` never cold-launches Unpaged for Mac when the app is closed (returning a clear message instead), while explicit local creates and edits still open it. Clarifies `document_list` and `document_create` tool descriptions so agents only pass `local: true` when explicitly asked.

## [unpaged-antigravity 0.13.3] - 2026-12-11

### Fixed

- **Stop local whiteboard listing from launching a closed Unpaged for Mac (`plugins/unpaged-antigravity`):**
  - Bundles the updated `mcp-bridge.mjs` so lazy tool descriptions on `document_list` and `document_create` state that online whiteboards are the default and `document_list({ local: true })` never launches a closed Unpaged for Mac.

## [unpaged-codex 0.16.3] - 2026-12-11

### Fixed

- **Stop local whiteboard listing from launching a closed Unpaged for Mac (`plugins/unpaged-codex`):**
  - Bundles the updated `mcp-bridge.mjs` so `document_list({ local: true })` never launches a closed Unpaged for Mac and clarifies `document_list` and `document_create` descriptions.

## [unpaged-cli 0.3.2] - 2026-12-11

### Fixed

- **Never cold-launch Unpaged for Mac on `document_list({ local: true })` (`packages/unpaged-cli`):**
  - `mcp-bridge.mjs` now checks whether Unpaged for Mac is already running before forwarding `document_list({ local: true })`, returning an informative message instead of launching the app when closed, while keeping cold-launch for explicit `document_create({ local: true })` and edits to known local whiteboards. Tightens `document_list` and `document_create` descriptions directly in tool schemas so agents do not pass `local: true` speculatively.

## [1.26.2] - 2026-12-10

### Fixed

- **Stop stale `agent.sock` files from launching Unpaged for Mac (`plugins/unpaged`):**
  - Bundles the updated `local-store.mjs` connect probe so a leftover `~/Library/Application Support/io.unpaged.desktop/agent.sock` file no longer causes the MCP bridge to spawn `unpaged --mcp` and cold-launch Unpaged for Mac during unseen cloud whiteboard lookups or offline `tools/list`.

## [unpaged-antigravity 0.13.2] - 2026-12-10

### Fixed

- **Stop stale `agent.sock` files from launching Unpaged for Mac (`plugins/unpaged-antigravity`):**
  - Bundles the updated `local-store.mjs` connect probe so a leftover `agent.sock` file no longer causes the MCP bridge (including background architecture auto-update runs) to cold-launch Unpaged for Mac when looking up unseen cloud whiteboards.

## [unpaged-codex 0.16.2] - 2026-12-10

### Fixed

- **Stop stale `agent.sock` files from launching Unpaged for Mac (`plugins/unpaged-codex`):**
  - Bundles the updated `local-store.mjs` connect probe so a leftover `agent.sock` file no longer cold-launches Unpaged for Mac during unseen cloud whiteboard lookups or offline `tools/list`.

## [unpaged-cli 0.3.1] - 2026-12-10

### Fixed

- **Verify live Mac app listener before probing (`packages/unpaged-cli`):**
  - `isDesktopAppSocketPresent` now runs a bounded Unix socket connect probe (500 ms timeout) instead of relying only on `stat().isSocket()`, so a stale `agent.sock` left behind after Unpaged for Mac exits or crashes returns `false` (`ECONNREFUSED`) instead of triggering a cold launch of Unpaged for Mac.

## [1.26.1] - 2026-12-06

### Changed

- **Interactive diagram hover-focus guidance (`plugins/unpaged`):**
  - Updates `/unpaged:architecture`, `/unpaged:visual-plan`, and the Stage 2 Auto-update worker prompt (`monitors/auto-architecture-worker-core.mjs`) to explain Unpaged's interactive hover focus (hovering a connected card or connector dims unrelated elements and highlights incoming amber and outgoing animated blue connections), instruct agents to connect components and flow steps with bound `connector` elements (explicit `endMarker: "none"` for undirected ties, since omitted `endMarker` defaults to `"arrow"`), group multi-piece component cards, and keep section titles, date notes, scaffolding docks, and backdrop zone frames ungrouped and unconnected.

## [unpaged-antigravity 0.13.1] - 2026-12-06

### Changed

- **Interactive diagram hover-focus guidance (`plugins/unpaged-antigravity`):**
  - Updates `architecture` (`references/create.md`, `references/compare-and-update.md`), `visual-plan`, and the Stage 2 Auto-update worker prompt (`monitors/auto-architecture-worker-core.mjs`) to explain interactive hover focus, instruct agents to use bound directional `connector`s (explicit `endMarker: "none"` for undirected ties), group multi-piece component cards, and keep section titles, date notes, scaffolding docks, and backdrop zone frames ungrouped and unconnected.

## [unpaged-codex 0.16.1] - 2026-12-06

### Changed

- **Interactive diagram hover-focus guidance (`plugins/unpaged-codex`):**
  - Updates `visual-plan` to explain interactive hover focus, instruct agents to use bound directional `connector`s (explicit `endMarker: "none"` for undirected ties), group multi-piece component cards, and keep section headers, scaffolding docks, and backdrop zone frames ungrouped and unconnected.

## [unpaged-cli 0.3.0] - 2026-12-05

### Added

- **Local `.unpaged` whiteboards setup and unified MCP routing (`packages/unpaged-cli`):**
  - After shared sign-in, `npx unpaged-cli` checks Local files permission (`GET /local-mcp/status`). Unpermitted accounts see no local prompts or downloads.
  - When **Unpaged for Mac** (`/Applications/Unpaged.app` or `~/Applications/Unpaged.app`) is installed, routes local whiteboard calls directly to `unpaged --mcp` (live on-screen edits, open passphrase-protected whiteboards, 30-day offline license, zero extra downloads or duplicate folder prompt; explicit `--local-dir <path>` pins standalone folder mode across both `install` and `update`).
  - When Unpaged for Mac is absent (Chrome/Edge **Local files**, Windows, Linux) or `--local-dir` is given, confirms or sets one local folder, downloads and SHA-256-verifies the private local MCP helper into `~/.unpaged/local-server/`, installs public drawing dependencies, and saves a signed 12-hour offline pass at `~/.unpaged/local-pass.json` (mode `0600`).
  - Updates `mcp-bridge.mjs` to route web and local `.unpaged` whiteboards through the single `unpaged` MCP connection (`local: true` on `document_create` / `document_list`, `fileName` on `image_import`, persisted `~/.unpaged/local-docs.json` ID index so local IDs never fall through to cloud, hard-blocking cloud-only tools on local IDs, automatic Mac app detection when installed later without re-running `npx unpaged-cli`, lazy desktop startup, and 60-second probe backoff).

## [1.26.0] - 2026-12-05

### Added

- **Local `.unpaged` whiteboards via the unified MCP bridge (`plugins/unpaged`):**
  - Bundles the updated `mcp-bridge.mjs` + `local-store.mjs` for Claude Code and GitHub Copilot so permitted accounts can create and edit offline `.unpaged` whiteboards alongside online whiteboards through the single `unpaged` connection (preferring Unpaged for Mac when installed, falling back to the standalone local helper).
  - Updates `/unpaged:visual-plan`, `/unpaged:as-built`, `/unpaged:architecture`, and `/unpaged:listen` guidance for offline `.unpaged` whiteboards, and skips `@agent` listener offers, auto-arming, and branch-plan PR tracking on local whiteboard results in `hooks/register.ts` and `extensions/unpaged/copilot-core.mjs`.

## [unpaged-antigravity 0.13.0] - 2026-12-05

### Added

- **Local `.unpaged` whiteboards via the unified MCP bridge (`plugins/unpaged-antigravity`):**
  - Bundles the updated `mcp-bridge.mjs` + `local-store.mjs` and updates `visual-plan`, `as-built`, `architecture`, and `listen` skill guidance for local `.unpaged` whiteboards (preferring Unpaged for Mac when installed, falling back to the standalone local helper).

## [unpaged-codex 0.16.0] - 2026-12-05

### Added

- **Local `.unpaged` whiteboards via the unified MCP bridge (`plugins/unpaged-codex`):**
  - Bundles the updated `mcp-bridge.mjs` + `local-store.mjs` and updates `visual-plan`, `as-built`, and `review-plan` skill guidance for local `.unpaged` whiteboards (preferring Unpaged for Mac when installed, falling back to the standalone local helper).

## [unpaged-cli 0.2.0] - 2026-12-05

### Added

- **Direct plugin installation and bundled desktop CLI discovery (`packages/unpaged-cli`):**
  - Detects installed desktop apps and config directories across Windows, macOS, and Linux when standalone agent CLIs (`claude`, `agy`, `codex`) are not on `PATH`, while leaving unconfigured agents untouched.
  - Discovers CLIs bundled inside Claude Desktop (`claude-code/<ver>/...`) and ChatGPT/Codex desktop bundles on macOS and Linux, and filters out the Windows Store `Microsoft\WindowsApps\Claude.exe` GUI alias from CLI lookup.
  - Adds zero-dependency GitHub archive download (`https://github.com/unpaged/plugins/archive/refs/heads/main.tar.gz`) and atomic on-disk install/update (`src/direct-install.mjs`) for Antigravity, Claude Code, and Codex (macOS and Linux only for Codex), following symlinked configs, skipping Antigravity Marketplace-managed directories cleanly on update, and preserving disabled plugin preferences across updates.

## [1.25.0] - 2026-12-02

### Added

- **Unified Unpaged side panel for the GitHub Copilot desktop app (`plugins/unpaged`):**
  - Registers an experimental Copilot desktop Canvas panel (`extensions/unpaged/extension.mjs`, `panel-server.mjs`, `panel/panel.html`, `panel.css`, `panel.js`) served lazily on `127.0.0.1` with a per-session 256-bit secret token, strict same-origin CSP, and `Referrer-Policy: no-referrer`, degrading cleanly in terminal Copilot CLI sessions and older SDK builds without Canvas support.
  - Adds the `/unpaged-panel` slash command (zero model turn) and gently opens the panel once when a visual plan is armed or architecture status is reported (respecting dismissal for the rest of the session).
  - Tracks repository-scoped visual plans across sibling worktrees under `~/.copilot/unpaged/plan-status/` (capturing `PROPOSED` / `EXECUTING` / `Partially built` / `BUILT` stage updates, as-built child nodes, and all session/branch PRs with live Open/Draft/Merged/Closed and CI check-rollup badges via non-blocking read-only `gh` CLI), shows live `@agent` comment listeners with instant **Stop** / **Stop all** and **Previously armed** controls (surfacing still-live keys when revocation is refused or fails), shows repository architecture status with **Compare with code**, **Update canvas**, **Create architecture canvas**, and zero-token **Sync status** controls, and includes an explicit **Update** banner button (running only the fixed `copilot plugin marketplace update unpaged` and `copilot plugin update unpaged@unpaged` CLI commands on click, never automatically).

## [unpaged-antigravity 0.12.0] - 2026-12-02

### Added

- **Dedicated branch row, multi-PR session tracking, and live GitHub PR status + checks in the Unpaged side panel (`plugins/unpaged-antigravity`):**
  - **Clear repository header and full-width branch row (`monitors/plan-state-core.mjs`, `monitors/plan-state.mjs`, `monitors/architecture.mjs`, `sidecars/architecture/panel.js`, `panel.css`):** Resolves the real repository name from git's common git directory in linked worktrees (instead of repeating the worktree folder name), keeps **UNPAGED** and the repository badge/switcher on the top row, and renders the current branch on its own full-width row underneath with a leading git-branch symbol and hover title/reveal.
  - **Automatic multi-PR and cross-repo capture (`monitors/plan-state-core.mjs`, `monitors/plan-state.mjs`, `monitors/plans.mjs`, `monitors/post-tool-state.mjs`, `hooks.json`, `rules/AGENTS.md`):** Replaces the single PR slot per plan with a deduplicated PR list (`prs`, keeping backward-compatible `prNumber`/`prUrl` fields), captures every pull request created via `gh pr create` (excluding `--dry-run`) or GitHub MCP PR tools (including multiple PRs on the same branch, PRs opened without a visual plan, and PRs opened in other repositories during the session, with deferred local transcript resolution when `PostToolUse` fires before flush), and adds `plans.mjs add-pr <prUrl>`.
  - **Live GitHub PR state and check-rollup indicators (`monitors/pr-status-core.mjs`, `monitors/pr-status.mjs`, `sidecars/architecture/app.mjs`, `panel.js`, `panel.css`):** Adds a non-blocking, TTL-cached read-only `gh` CLI tracker (`GH_PROMPT_DISABLED=1`, probing Homebrew/local `gh` paths on macOS/Linux, backing off silently when `gh` is absent, signed out, or offline) that merges branch-discovered PRs (`gh pr list --head <branch>`) with session-recorded PRs (`gh pr view`) and renders **Draft** / **Open** / **Merged** / **Closed** pills plus **Passed** / **Running** / **Failing** check badges (with detailed check counts on hover) next to each PR link.

## [unpaged-cli 0.1.1] - 2026-12-01

### Changed

- **Release metadata & OIDC Trusted Publishing validation (`packages/unpaged-cli`):**
  - Bumps `unpaged-cli` to `0.1.1` (alongside `unpaged 1.24.1`, `unpaged-antigravity 0.11.1`, and `unpaged-codex 0.15.1`) to validate automated GitHub Actions OIDC publishing on npm and exercise live plugin update notifications, and documents the Node.js proxy floor (**22.21+ or 24.5+**, **24.5+** for Codex) across the upgrade notes below.

## [1.24.1] - 2026-12-01

### Changed

- **Patch release (`plugins/unpaged`):**
  - Bumps plugin version to `1.24.1` and documents the corporate HTTP/HTTPS proxy Node.js requirement (**Node.js 22.21+ or 24.5+**) in the upgrade notes below.

## [unpaged-antigravity 0.11.1] - 2026-12-01

### Changed

- **Patch release (`plugins/unpaged-antigravity`):**
  - Bumps plugin version to `0.11.1` and documents the corporate HTTP/HTTPS proxy Node.js requirement (**Node.js 22.21+ or 24.5+**) in the upgrade notes below.

## [unpaged-codex 0.15.1] - 2026-12-01

### Changed

- **Patch release (`plugins/unpaged-codex`):**
  - Bumps plugin version to `0.15.1` and documents the corporate HTTP/HTTPS proxy Node.js requirement (**Node.js 24.5+**) in the upgrade notes below.

## [unpaged-cli 0.1.0] - 2026-12-01

### Added

- **One-command installer, shared browser sign-in, and cross-agent updater (`packages/unpaged-cli`):**
  - `npx unpaged-cli` runs a single OAuth 2.1 PKCE + Dynamic Client Registration browser sign-in against `https://mcp.unpaged.io`, stores the shared credential privately at `~/.unpaged/auth.json` (mode `0600`, inside mode-`0700` `~/.unpaged/`), detects installed coding agents (`claude`, `agy`, `codex`, `copilot`), and installs Unpaged into each one via its official CLI.
  - Supports `npx unpaged-cli update` (updates all installed Unpaged plugins while preserving `~/.unpaged/auth.json`), `npx unpaged-cli login` (`--no-browser` supported), `npx unpaged-cli logout` (revokes the token remotely and removes local credentials), and `npx unpaged-cli status` (`--json` supported).
  - Adds cross-process refresh locking (`~/.unpaged/auth.lock`) around Unpaged's atomic rotating refresh tokens and a zero-dependency local `stdio` MCP bridge (`mcp-bridge.mjs`) supporting concurrent JSON-RPC requests, SSE streaming, binary `node_picture` pass-through, `401` refresh retry, `404` session recovery, account-switch session reset, corporate `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` support on Node.js 22.21+ or 24.5+ (with scheme-less proxy normalization), and unauthenticated standby without auto-opening browser tabs.

## [1.24.0] - 2026-12-01

### Changed

- **Bundled shared-login local `stdio` MCP bridge (`plugins/unpaged`):**
  - Replaces the remote HTTP `.mcp.json` entry with the bundled zero-dependency `monitors/mcp-bridge.mjs` + `monitors/auth-store.mjs` so Claude Code and GitHub Copilot share a single browser sign-in (`~/.unpaged/auth.json`) with Antigravity and Codex.
  - **Upgrade note:** existing users upgrading from pre-1.24.0 need **Node.js 22+ on `PATH`** (**22.21+ or 24.5+** behind an HTTP/HTTPS proxy, so the bridge and `unpaged-cli` honor `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`) and must run `npx unpaged-cli login` once in a terminal — previous host-stored HTTP OAuth sessions from `/mcp` or **Customize → Installed → Sign in** do not carry over. Commands and README privacy/requirements/troubleshooting docs are updated accordingly.

### Added

- **Quiet once-a-day update notice (`plugins/unpaged`):**
  - Checks `https://raw.githubusercontent.com/unpaged/plugins/main/plugins/unpaged/.claude-plugin/plugin.json` at most once per 24 hours (cached in `~/.unpaged/update-check.json` and Claude Code's plugin store, failing silently offline and spending zero model tokens) and surfaces a single startup toast in Claude Code or ephemeral log line in GitHub Copilot pointing to `npx unpaged-cli update`.

## [unpaged-antigravity 0.11.0] - 2026-12-01

### Changed

- **Bundled shared-login local `stdio` MCP bridge (`plugins/unpaged-antigravity`):**
  - Switches `mcp_config.json` and background Auto-update worker MCP config to `${PLUGIN_ROOT}/monitors/mcp-bridge.mjs` sharing `~/.unpaged/auth.json`. Existing users upgrading from earlier versions need **Node.js 22+ on `PATH`** (**22.21+ or 24.5+** behind an HTTP/HTTPS proxy) and run `npx unpaged-cli login` once in a terminal.

### Added

- **Daily update check and one-click side-panel Update button (`plugins/unpaged-antigravity`):**
  - Checks `https://raw.githubusercontent.com/unpaged/plugins/main/plugins/unpaged-antigravity/plugin.json` at most once per 24 hours (`~/.unpaged/update-check.json`, fails silently offline), shows an **Update available** banner with an **Update** button in the Unpaged side panel (plus a zero-network cached line in `SessionStart`), warns before proceeding if a live canvas listener or background architecture update is running, runs only the fixed `agy plugin install https://github.com/unpaged/plugins/tree/main/plugins/unpaged-antigravity` command (using `buildCliSpawnPlan` for Windows `.cmd` shims), and preserves `~/.unpaged/auth.json`.

## [unpaged-codex 0.15.0] - 2026-12-01

### Changed

- **Bundled shared-login local `stdio` MCP bridge (`plugins/unpaged-codex`):**
  - Switches `.mcp.json` to `runtime/mcp-bridge.mjs` sharing `~/.unpaged/auth.json` across all coding agents. Existing users upgrading from earlier versions need **Node.js 24+** (**24.5+** behind an HTTP/HTTPS proxy) and run `npx unpaged-cli login` once instead of `codex mcp login unpaged`.

### Added

- **Quiet once-a-day `SessionStart` update notice (`plugins/unpaged-codex`):**
  - Checks `https://raw.githubusercontent.com/unpaged/plugins/main/plugins/unpaged-codex/.codex-plugin/plugin.json` at most once per 24 hours on `SessionStart` (`source: "startup"` only, cached in `~/.unpaged/update-check.json`, fails silently offline without creating `reviews.sqlite`) and emits a single user-facing `systemMessage` pointing to `npx unpaged-cli update`.

## [unpaged-antigravity 0.10.1] - 2026-11-29

### Fixed

- **Allow stopping terminal-hosted canvas listeners from the Unpaged side panel (`plugins/unpaged-antigravity`):**
  - Renders **Stop** (aligned flush-right under **Stop all**, plus a quiet **Take over** link to move listening into the current chat) on `Listening in terminal` rows in the **Canvas listening** section, counts terminal listeners toward **Stop all**, keeps **Dismiss** on stopped attention rows from shutting down a live terminal listener hidden behind the dismissed row, and surfaces an error banner if a listener fails to stop.
  - Adds an authenticated loopback `shutdown` op and `stopMonitorOwnership` helper (`monitors/ownership.mjs`, `monitors/listen.mjs`, `monitors/listen-loop.mjs`) so stopping an external `listen.mjs` process persists `cursor` and `seen`, exits with `panel-stopped` and a clear do-not-rearm notice for the waking session (falling back to HMAC-verified `SIGTERM` on POSIX or authenticated `stop` on Windows for already-running older `listen.mjs` processes, with matching terminal-stop rules in `rules/AGENTS.md` and skills), verifies live HMAC ownership before displaying terminal listeners, and keeps sidecar shutdown (`app.close()`) limited to panel-hosted listeners while `/api/listen/stop` (`all: true` or single `documentId`) stops external listeners too.

## [unpaged-antigravity 0.10.0] - 2026-11-29

### Added

- **Unified Unpaged side panel with visual plan status and panel-hosted `@agent` canvas listening (`plugins/unpaged-antigravity`):**
  - **Persistent visual plan store and hooks (`monitors/plan-state-core.mjs`, `monitors/plan-state.mjs`, `monitors/post-tool-state.mjs`, `monitors/plans.mjs`):** Persists repository and branch visual plan records (title, `Proposed` / `Executing` / `Partially built` / `Built` stage, open-task count, latest as-built node link, pull request number/URL, and capped 20-plan repo history shared across sibling git worktrees) under `~/.gemini/unpaged/plan-status/` without wiping UI state when `plans.mjs check` spends a PR preview candidate. A lightweight `PostToolUse` hook automatically captures `**Status:**` stamp edits (`element_update` / `batch_update_elements`) and `keys.mjs store` / `arm-desktop` conversation bindings while skipping locked background auto-architecture workers.
  - **Panel-hosted desktop `@agent` listener (`monitors/panel-listener.mjs`, `monitors/keys.mjs`):** Runs the shared `monitors/listen-loop.mjs` continuous polling loop inside Antigravity Desktop's sidecar using board-bound receive-only listener keys and the 3-of-5 loopback ownership quorum (`transport: "panel-v1"`), delivering batched `@agent` comments directly to the owning conversation with zero lingering shell commands or re-arming steps, instant silent **Stop** / **Stop all**, optional chat-driven **Revoke**, red `chat-unavailable` stop handling when the owning chat is gone, no auto-resume across Antigravity restarts, and seamless fallback to `monitors/listen.mjs --once` in terminal `agy` CLI sessions (`keys.mjs desktop-host`).
  - **Unified Unpaged auxiliary side panel (`sidecars/architecture/`):** Renames the panel title to **Unpaged** (keeping `sidecars/architecture` folder ID so `sidecar://unpaged/architecture/` pills stay valid) and stacks three compact sections — **Visual plan** (current branch + pending promotion + collapsed **Recent plans** drawer), **Canvas listening** (active lights + collapsed **Previously armed** drawer), and **Architecture** (preserving Auto-update, consent dialog, and manual actions) — folding empty sections down to one quiet line in both light and dark host themes.

## [unpaged-antigravity 0.9.3] - 2026-11-29

### Fixed

- **Share manual architecture run state across sessions and worktrees and check live chat liveness (`plugins/unpaged-antigravity`):**
  - Keys in-flight manual `Update`, `Compare`, and `Sync status` runs by canvas `documentId` (`doc-<documentId>.json`, falling back to checkout path only before a pointer exists) and records the starting `conversationId`, so other open sessions and git worktrees pointing at the same canvas immediately show the pulsing busy state with disabled buttons and note that the run is in another chat.
  - Serializes `/api/start-run` per canvas key and returns HTTP `409` if a run is already active, guards `/api/clear-run` rollbacks by `conversationId`, and checks live parent and child subagent `runState` via Antigravity's `ConversationService` (`GetConversation` + `ListConversations`) with startup and handoff grace windows so long updates stay active past 15 minutes while cancelled or stopped chats unlock automatically within seconds (keeping the 15-minute fallback only when `ConversationService` is unavailable).
  - Clears stale `lastOutcome` and `lastSummary` error text when saving a manual verdict and suppresses error summaries under a green `current` status.

## [1.23.2] - 2026-11-29

### Fixed

- **Hardened shared background Auto-update worker and lock-down guard (`plugins/unpaged`):** Keeps shared `monitors/auto-architecture-worker*.mjs` and `monitors/auto-lock-guard.mjs` in sync with `unpaged-antigravity 0.9.2`, including case/separator-folded checking of every present file-path and MCP argument key in `auto-lock-guard.mjs`, inline `CreateConversation` turn startup with pre-registered lock tokens, fail-closed handling for never-started turns and HTTP 5xx `CreateConversation` failures, and Antigravity 2.0 `PLANNER_RESPONSE` transcript parsing.

## [unpaged-antigravity 0.9.2] - 2026-11-29

### Fixed

- **Antigravity Desktop background Auto-update turns now start, stay locked down, and parse native transcripts (`plugins/unpaged-antigravity`):**
  - Starts background conversations directly via `CreateConversation` with an inline prompt (replacing the `agentapi send-message` follow-up that stayed unread on empty idle conversations) while pre-registering a random per-run lock token in `~/.unpaged/architecture/locked-sessions/` and embedding `[unpaged-auto-lock:<token>]` at the start of the prompt so `PreToolUse` enforces lock-down with zero race before `conversationId` arrives; fails closed on never-started turns past `idleGraceMs` and on `CreateConversation` network or 5xx errors.
  - Checks every present path-like and MCP argument key using case/separator-folded matching in `auto-lock-guard.mjs` (preventing multi-key or variant-cased path escapes), permits read-only single-file reads of Unpaged's own MCP schemas and the background conversation's own offloaded step outputs, and keeps `auto_approve` for allowlisted background calls while leaving normal interactive chats at `allow`.
  - Parses Antigravity 2.0 `PLANNER_RESPONSE` entries from `transcript_full.jsonl` / `transcript.jsonl` (ignoring `GENERIC` tool outputs) with a short post-run flush grace period.

## [1.23.1] - 2026-11-29

### Changed

- **Manual `/unpaged:architecture update` now adds missing cards, table rows, and nested canvases (`plugins/unpaged`):** Aligns manual `update` with background **Auto-update** so missing pieces identified by the whole-canvas helper (`MISSING`) are verified directly in code and drawn in place (table rows, cards, notes, connectors, or nested canvases within the 9-link-box cap, preserving human layout and notes, pinning an open `Added` comment, reusing open update threads on the same element instead of stacking duplicate pins, and checking visuals with `node_picture`). Completing the additions resets the root date note to `**Checked:** <today>` and turns the status line green; the canvas stays `behind` only if an item cannot be placed.

## [unpaged-antigravity 0.9.1] - 2026-11-29

### Changed

- **Manual `architecture update` adds missing pieces (`plugins/unpaged-antigravity`):** Aligns the Antigravity `architecture` skill (`SKILL.md`, `references/compare-and-update.md`) and side-panel **Update canvas** prompt (`monitors/architecture-core.mjs`) with `1.23.1` and background **Auto-update**, drawing missing cards, table rows, and nested canvases with open `Added` comments, checking visuals with `node_picture`, and resetting the canvas and side panel to current (`**Checked:** <today>`) once placed.

## [1.23.0] - 2026-11-29

### Added

- **Hands-off automatic architecture sync (`plugins/unpaged`):**
  - **Shared trigger, coalescing, locking, and clean detached worktree (`monitors/auto-architecture-{core,store,git,sync}.mjs`):** Tracks new commits on the repository's default branch via non-interactive `git fetch`, bundles rapid commits in a 2–3 minute coalescing window, coordinates a single active run per canvas across Claude Code, Antigravity, and multiple worktrees via mode-`0600` shared state and lock files under `~/.unpaged/architecture/` (30-minute lock ceiling, stale-lock recovery, `SIGTERM`/`SIGINT` cleanup, and immediate follow-up when another commit lands while locked), short-circuits at zero AI cost when local verdicts or a live canvas check show the commit is already covered or when only skipped files changed, and always isolates the worker in a clean detached temporary worktree (`-c core.hooksPath=<empty-hooks-dir> -c filter.lfs.smudge= -c filter.lfs.process= -c filter.lfs.required=false -c submodule.recurse=false`, keeping gitignored files like `.env`, concurrent user edits, and multi-GB Git LFS blobs out of the worktree, removed immediately on exit with orphan sweeping).
  - **Locked-down two-stage background worker (`monitors/auto-architecture-worker-{core,}.mjs`, `monitors/auto-lock-guard.mjs`):** Launched detached outside the engineer's active coding chat (`claude -p --restricted --permission-mode dontAsk --permission-prompts none --no-session-persistence --tools Read,Glob,Grep`) with prompts piped on stdin (no `E2BIG` or `ps` diff exposure) and an ephemeral `--settings` `PreToolUse` deny guard (`monitors/auto-lock-guard.mjs`, never answering `allow` and leaving `hooks/hooks.json` free of `PreToolUse` entries) confining reads to the canonical temporary worktree and Unpaged MCP calls to that single repository `documentId`. Stage 1 discovers unknown canvas bases and triages incremental diffs quickly so routine commits and already-synced canvases avoid Stage 2; Stage 2 coordinates across teammates' machines by atomically stamping `[updating to <commit> since <time> by <machine id>]` on the root commit note (`expectedRevision`, using an opaque per-machine ID stored at `~/.unpaged/architecture/machine-id` mode `0600` so the same machine recovers from its own leftover claim while other machines yield for up to 30 minutes), autonomously updates outdated cards, redraws changed flows, adds major new components/nested canvases while preserving human layout and notes, reuses open auto-update comment threads (never resolving threads), maintains one running overview summary thread, and runs bounded `node_picture` layout verification (at most twice per canvas). Falls back to whole-canvas Stage 2 on rewritten history, missing date notes, or large diffs.
  - **Controls, opt-in, quiet cross-tool status UI, and manual Compare/Update coordination:** Creating a new architecture canvas (`autoEnable: true`) turns **Auto-update** on automatically for this machine (seeding the baseline commit so the first check does not re-run Stage 2); existing team repositories stay opted out until you press `a: auto on` on the Architecture line and confirm the one-time four-point safety boundary (verifying Node.js 22+ is available on `PATH` and that the checkout is not a blobless sparse clone such as `scalar clone` or `git clone --filter=blob:none --sparse`, where Auto-update refuses cleanly without downloading blobs outside the cone while manual Compare/Update stay available). Mirrors active locks across Claude Code and Antigravity as blinking yellow, keeps routine successes and transient retries (offline, network blips, rate limits, local git/fs/model-API errors) silent, surfaces red attention states only while Auto-update is on for actionable Unpaged errors (expired sign-in, lost canvas access, deleted canvas) or a missing runner CLI with `r: retry` (turning Auto-update off clears the attention state and aborts any in-progress run). Manual `compare` (`p`) and `update` (`u`) stay available alongside Auto-update and now coordinate via the shared root commit-note claim: both read the UTC clock (`date -u`, or culture-invariant PowerShell on Windows) and stop and ask if the commit note carries an update claim under 30 minutes old, `compare` guards its final commit-note write with `expectedRevision`, and `update` marks the root commit note with `[updating to <commit> since <time> by manual]` while rewriting (cleared on completion).

## [unpaged-antigravity 0.9.0] - 2026-11-29

### Added

- **Hands-off automatic architecture sync (`plugins/unpaged-antigravity`):** Shares the same trigger, coalescing, locking, always-isolated clean detached temporary worktree (with empty `core.hooksPath` and Git LFS/submodule/custom checkout filters disabled; does not run in blobless sparse clones such as `scalar clone` or `git clone --filter=blob:none --sparse`), cross-machine root commit-note claim (`[updating to <commit> since <time> by <machine id>]` using `~/.unpaged/architecture/machine-id`), and two-stage background worker (`monitors/auto-architecture-*.mjs`, `monitors/auto-lock-guard.mjs`) as `1.23.0`, adding the **Auto-update on `main`** toggle switch and one-time four-point safety consent dialog to the **Unpaged Architecture** side panel (`sidecars/architecture/`), `PostToolUse` (`run_command`) and `SessionStart` detached triggers, `agy --input-format stream-json --output-format stream-json` stdin execution, fail-closed Antigravity Desktop `ConversationService` lock-down (cancelling/deleting timed-out runs and denying expired or cancelled session records in `auto-lock-guard.mjs`), and manual Compare/Update coordination (reading the UTC clock via `date -u` or culture-invariant PowerShell on Windows, stopping and asking on a `<30 min` update claim, guarding Compare's commit-note update with `expectedRevision`, and stamping `[updating to <commit> since <time> by manual]` during manual Update).

## [1.22.0] - 2026-11-28

### Added

- **Visual plans show the coding app and model that made them.** When the session drafted the plan, `/unpaged:visual-plan` now places a quiet recessed `Planned by:` pill next to the `Status:` pill in the Overview header naming the coding app (`Claude Code` or `GitHub Copilot`) and the human-readable name of the model that drafted it (falling back to the app name alone if the model is unknown or hidden by a model switch, never guessing). For a passed or pasted plan that the session did not draft, it records the author only if the user states one and otherwise leaves the pill out. Because it is its own separate element, status transitions to `EXECUTING` and `BUILT` never overwrite it, so unimplemented plans keep showing which app and model to return to.

## [unpaged-antigravity 0.8.0] - 2026-11-28

### Added

- `skills/visual-plan` places a quiet recessed `Planned by:` pill next to `Status:` in the Overview header naming `Antigravity` and the human-readable model name that made the plan, as in 1.22.0.

## [unpaged-codex 0.14.0] - 2026-11-28

### Added

- `skills/visual-plan` places a quiet recessed `Planned by:` pill next to `Status:` in the Overview header naming `Codex` and the human-readable model name that made the plan, kept separate from `statusElementIds` so `planDigest` hashes it and lifecycle updates never overwrite it, as in 1.22.0.

## [1.21.0] - 2026-11-28

### Changed

- **Pull requests carry a Can view team link again, not a public link.** Reverts 1.20.0's public-link switch so opening a pull request on a branch with a visual plan, or running `/unpaged:visual-plan` or `/unpaged:as-built` while a pull request is open, calls `document_join_link` with `role: "viewer"` and puts `/join/<token>` and `/join/<token>/preview.png` into the bounded `<!-- unpaged-plan:start -->` section instead of making the plan public with `document_update` (keeping private-repository plans private). Anyone who opens the link signs in with a verified account, joins with **Can view** access, and takes a collaborator seat (up to 5 on Free, 50 on Premium); revoking the link in Share stops new joins while existing collaborators keep access until removed there. `/unpaged:visual-plan` and `/unpaged:as-built` still attach only a plan that is about the open pull request. `monitors/plans.mjs splice` requires `/join/<token>` (and optional matching `/join/<token>/preview.png`) and refuses `/share/<documentId>` public links; an existing `<!-- unpaged-plan:start -->` section written by 1.20.0 is replaced in place on the next update, while any plan 1.20.0 already made public stays public until turned off under **Share → Public link**.

## [unpaged-antigravity 0.7.0] - 2026-11-28

### Changed

- `skills/visual-plan`, `skills/as-built` and `rules/AGENTS.md` revert, as in 1.21.0, to attaching a **Can view** team link (`document_join_link` with `role: "viewer"`) instead of making the plan public as 0.6.0 did; `monitors/plans.mjs splice` requires `/join/<token>` again.

## [unpaged-codex 0.13.0] - 2026-11-28

### Changed

- `skills/visual-plan` and `skills/as-built` revert, as in 1.21.0, to attaching a **Can view** team link (`document_join_link` with `role: "viewer"`) instead of making the plan public as 0.12.0 did; `runtime/pr-preview.mjs splice` and the local `pr_splice` operation require `/join/<token>` again.

## [1.20.0] - 2026-11-25

### Changed

- **Pull requests carry the plan's public link, not a team link.** A reviewer who was signed out met the Log in page behind the **Can view** team link, needed an account with a confirmed address, and took one of the plan owner's collaborator places. When a pull request is open or opened on a branch with a visual plan, the agent now makes the plan public (`document_update` with `isPublic: true`, which also redraws the preview picture), puts `/share/<documentId>` and `/share/<documentId>/preview.png` in the bounded `<!-- unpaged-plan:start -->` section, and tells you the plan is public and that **Share → Public link** turns it off. This applies on private repositories too: anyone who has the link can read the plan without an account, a signed-in person can copy it, and a search engine may list it once the link is on a public page. `monitors/plans.mjs splice` takes the public link alone, derives the picture link from it, and refuses a `/join/<token>` team link. `/unpaged:visual-plan` and `/unpaged:as-built` attach, and make public, only a plan that is about the open pull request. For such a plan `/unpaged:as-built` keeps it public while a pull request is open: the record it writes is part of the plan, and a plan whose public link you turned off, or one an earlier version shared through a team link, is made public again, which the agent says. A section an earlier version wrote is replaced in place the next time `/unpaged:visual-plan` or `/unpaged:as-built` updates the pull request; team links earlier versions made stay as they are until you revoke them in the Share dialog. If the plan cannot be made public (for example, only its owner can), nothing is attached and the agent says why. If the plan was made public and attaching then failed, the agent still tells you the plan is public.

## [unpaged-antigravity 0.6.0] - 2026-11-25

### Changed

- `skills/visual-plan`, `skills/as-built` and `rules/AGENTS.md` make the plan public and attach its public link to the pull request as in 1.20.0; `monitors/plans.mjs splice` refuses a team link.

## [unpaged-codex 0.12.0] - 2026-11-25

### Changed

- `skills/visual-plan` and `skills/as-built` make the plan public and attach its public link to the pull request as in 1.20.0; `runtime/pr-preview.mjs splice` and the local `pr_splice` operation refuse a team link.

## [unpaged-antigravity 0.5.0] - 2026-11-25

### Added

- **Architecture document sync (`skills/architecture/`):** Create, compare, and update repository architecture canvases on Unpaged (`create`, `compare`, and `update` modes split across `SKILL.md`, `references/create.md`, and `references/compare-and-update.md` under Antigravity's 24,000-byte loader limit), backed by a pure state module (`monitors/architecture-core.mjs`) and mode-`0600` local verdict/run CLI (`monitors/architecture.mjs`).
- **Native auxiliary side-pane panel (`sidecars/architecture/`):** Theme-aware UI panel showing the repository's green/yellow/red/grey architecture status light (pulsing yellow while a run is active) with elapsed time since the canvas fell behind or was checked, canvas link, multi-repo workspace switcher, and one-click **Compare**, **Update**, **Create**, and **Sync status** actions (backed by the deterministic `monitors/architecture.mjs report-document` parser) that run in your currently open chat without spawning background chats or sidebar projects.
- **Attention-only `SessionStart` notice (`hooks.json`, `monitors/session-start.mjs`):** Zero-token user-only banner with a one-click `[Unpaged Architecture](sidecar://unpaged/architecture/)` pill shown at session start only when the repo's architecture canvas is behind, stale (> 90 days), or unreachable, staying silent when current or unchecked.

## [unpaged-antigravity 0.4.1] - 2026-11-19

### Fixed

- Moved the `visual-plan` mock-picture rules and post-render PR-preview / `@agent` listener instructions into on-demand reference files (`skills/visual-plan/references/mocks.md` and `skills/visual-plan/references/listener-and-pr.md`) so `skills/visual-plan/SKILL.md` stays comfortably below Antigravity's 24,000-byte loader ceiling and passes `agy plugin validate --strict` without truncating the listener-arming steps. Added `$schema`, `license`, and `keywords` to `plugins/unpaged-antigravity/plugin.json` and enforced the 24,000-byte limit in tests and CI.

## [1.19.0] - 2026-11-19

### Changed

- **Warm Paper design and guided navigation for `/unpaged:visual-plan` and `/unpaged:as-built`.** Plan and as-built canvases now use Unpaged's Warm Paper palette (`#f6efe3` backdrop, `#fffaf1` elevated cards, `#efe6d6` bottom scaffolding dock, `Outfit` headings and `Inter` body/tables, with blue reserved for clickable cards, sage for outcomes/exit criteria, and amber for risks/open decisions — retiring `uml-note` sticky notes and decorative emoji). Overviews lead with *What this is about* and *What it wants to achieve* cards above grouped clickable phase cards created in strict `1`–`9` link order; every inner canvas adds grouped `Next →` / `← Prev` walking pills and a plain-English `content` summary; Decision log and as-built tables set proportional `columnWidths` (retrying without them on older servers); and `/unpaged:as-built` detects phase canvases by their task checklists and stamps outcomes on both grouped phase cards and legacy single-rectangle phase boxes.

## [unpaged-antigravity 0.4.0] - 2026-11-19

### Changed

- `skills/visual-plan/SKILL.md` and `skills/as-built/SKILL.md` adopt the Warm Paper design, guided navigation, proportional `columnWidths`, and grouped phase-card outcome stamping as in 1.19.0.

## [unpaged-codex 0.11.0] - 2026-11-19

### Changed

- `skills/visual-plan/SKILL.md` and `skills/as-built/SKILL.md` adopt the Warm Paper design, guided navigation (creating child phase canvases before adding their walking pills), proportional `columnWidths`, and grouped phase-card outcome stamping as in 1.19.0.

## [1.18.0] - 2026-11-17

### Added

- **Mocks on visual plans.** When the session already has mocks for the plan — picture files (PNG, JPEG, WebP, GIF), `https` links to pictures, HTML mock pages (one screenshot per screen, taken only once an upload link was granted, looked at before upload and deleted after), or a mocks canvas on Unpaged (linked once, since its pictures cannot be copied) — `/unpaged:visual-plan` adds them to the plan's document (`image_import`, or `image_upload_link_create` and its upload command for a file) and places each, in its own `batch_create_elements` after the phase canvas exists, on the canvas of the phase that builds the screen it shows, beside the checklist with a caption; a small single-phase plan puts them on the root, off the Decision log row. The agent never makes a mock, never searches the disk or repository for one, and adds no task for one. Mocks are best-effort: when the server offers no picture tools or refuses for the account (Premium, the day's limit, the whiteboard's picture limit and the like), the plan is drawn without them and the reply gives the reason in one sentence; a picture that fails is left out and named. The README says that mocks need Premium and what is sent where.

## [unpaged-antigravity 0.3.0] - 2026-11-17

### Added

- `skills/visual-plan/SKILL.md` puts the session's existing mocks on the phase canvases as in 1.18.0, re-running the upload command or a headless browser once with `BypassSandbox: true` when Standard Sandbox Mode blocks it. The README says that mocks need Premium and what is sent where.

## [unpaged-codex 0.10.0] - 2026-11-17

### Added

- `skills/visual-plan/SKILL.md` puts the task's existing mocks on the phase canvases as in 1.18.0, asking for sandbox escalation for the upload command and a headless browser, and saying that the upload only stores the picture while placing it stays a remote MCP write. The README says what is sent where.

## [1.17.0] - 2026-11-16

### Added

- **Pull request invite links and previews for visual plans.** `/unpaged:visual-plan` records the plan canvas for the current git repository and branch in the plugin's private store (`$.store` in Claude Code, `~/.copilot/unpaged/plans/` in GitHub Copilot, and `~/.claude/unpaged/plans/` via `monitors/plans.mjs` on the Monitor path, mode `0600`, never writing into the git working tree). When a pull request is already open on the branch during `/unpaged:visual-plan` or `/unpaged:as-built`, or when the session opens a pull request later (`gh pr create`, excluding `--dry-run`, or a GitHub pull-request creation tool), the agent calls `document_join_link` with `role: "viewer"` and splices a bounded `<!-- unpaged-plan:start --> ... <!-- unpaged-plan:end -->` section containing a clickable preview picture (`?v=<unix-seconds>` cache-buster) and a **Can view** link into the pull request description while preserving surrounding PR text. Opening a pull request still submits no separate prompt and starts no architecture comparison.

## [unpaged-antigravity 0.2.0] - 2026-11-16

### Added

- Added branch-scoped visual-plan tracking (`monitors/plans.mjs` and `monitors/pr-preview-core.mjs` under `~/.gemini/unpaged/plans/`, mode `0600`), open-PR preview attachment/refresh in `skills/visual-plan/SKILL.md` and `skills/as-built/SKILL.md`, and `gh pr create` preview attachment in `rules/AGENTS.md`, matching the bounded `<!-- unpaged-plan:start -->` **Can view** format of `plugins/unpaged`.

## [unpaged-codex 0.9.0] - 2026-11-16

### Added

- Added host-side `plan_record`, `plan_lookup`, and `pr_splice` operations to the bundled local `unpaged_review` server (`runtime/pr-preview.mjs`, `runtime/cli.mjs`, `runtime/control.mjs`, `runtime/mcp.mjs`) storing branch plans privately under `${CODEX_HOME:-~/.codex}/unpaged/plans/` (mode `0600`) without altering `hooks/hooks.json` or existing Hook Trust, and updated `visual-plan` and `as-built` skills to attach and refresh **Can view** pull request invite links and previews.

## [1.16.0] - 2026-11-15

### Changed

- The architecture comparison runs only when you ask for it. Opening a pull request no longer starts it: before, every `gh pr create` (or a GitHub connector's pull-request tool) in a session with `.unpaged/architecture.json` had the plugin submit its own prompt and start a comparison turn in that session, in Claude Code and in GitHub Copilot. In Claude Code the line above the prompt now has a `p: compare` button whenever the repository names a canvas (green, yellow, or red after three months without a comparison, and while nothing was compared from this machine yet); pressing it starts the same comparison, blinking until its report settles the line. Anywhere, `/unpaged:architecture compare` runs it too, and the command's hint lists it. A comparison still judges every change since the last compared commit, so nothing goes unjudged however many pull requests went in between. Since nothing re-checks on its own, the green line reads `checked <day>` instead of `up to date · checked <day>`, and GitHub Copilot's status at session start does the same and, unless the canvas is deleted or unreachable, names `/unpaged:architecture compare`. The comparison's *Behind since* thread opens with `Behind since <day>:`, no longer naming a pull request. The plugin no longer hooks `Bash` or a GitHub connector's pull-request tool, and reads no shell command.

## [1.15.0] - 2026-11-12

### Added

- **GitHub Copilot support (desktop app and Copilot CLI)** via a bundled session extension at `plugins/unpaged/extensions/unpaged/` (`extension.mjs`, `copilot-core.mjs`, `store.mjs`). Installing `unpaged@unpaged` in GitHub Copilot now discovers and starts the extension automatically alongside the four `/unpaged:*` commands and the bundled Unpaged MCP server:
  - Registers `mcp__unpaged__listen_arm`, `mcp__unpaged__listen_stop`, `mcp__unpaged__listen_status`, `mcp__unpaged__architecture_report`, and the no-turn `/unpaged-listen` slash command.
  - Mints per-canvas listener keys labelled `copilot on <host>`, scrubs all fields of the `agent_listener_key_create` result in `onPostToolUse` (`textResultForLlm`, `sessionLog`, `contents`) so key material never enters the conversation or session log, stores keys under `~/.copilot/unpaged/listeners/<documentId>.json` (mode `0600`, atomic `tmp` + `rename`), revokes replaced keys, and polls `GET https://mcp.unpaged.io/events/poll` in-session using the shared `monitors/listen-loop.mjs` and `monitors/poll.mjs` modules.
  - Injects the `hooks/plan-approved-context.json` execution and Decision-log prompt when `exit_plan_mode` succeeds, offers listening once when a canvas is created or edited, stops listening when an armed canvas is deleted, and triggers the `/unpaged:architecture` comparison prompt after `gh pr create` (excluding `--dry-run`) or a GitHub MCP pull-request tool when `.unpaged/architecture.json` is present.

## [1.14.1] - 2026-11-11

### Fixed

- The GitHub Copilot app loads all four commands (`/unpaged:visual-plan`, `/unpaged:as-built`, `/unpaged:architecture`, `/unpaged:listen`) when the plugin is installed there ([#48](https://github.com/unpaged/plugins/pull/48)). Their `argument-hint` is now a quoted string: Copilot reads a command's header as strict YAML, where a value starting with `[` is a list, so it rejected `listen` and `visual-plan` ("argument-hint must be a string") and could not read the headers of `architecture` and `as-built` at all. Without the commands, a request for a visual plan got a one-page canvas instead of the plan format. The hints read the same in Claude Code. CI now reads every command header as strict YAML and fails one that does not parse or has a value that is not a string.

## [1.14.0] - 2026-11-05

### Changed

- `/unpaged:architecture` draws the document for an engineer who is new to the repository, organised by that engineer's questions — what the product does, what runs where and what talks to what, the main flows step by step, the model, who may see and change what, the decisions and constraints behind the code, where to start reading — each question on a canvas beneath the overview, never by folder: no card is about a folder, none lists what a folder holds, and a folder or file name is at most a short line under a card that already says what the part does ([#47](https://github.com/unpaged/plugins/pull/47)). 1.13.0's instructions started from the folder tree and labelled every box with where it lives, so the document came out as a folder index. The comparison after a pull request and `update` judge the new kinds of claims too: a flow's steps and their order, what the model holds, who may do what, a decision's constraint in the code, that the check enforcing a rule, a boundary or a budget still does (a loosened or removed check flags the card), and that a file, folder or identifier a card names is where it says (a rename flags the card). `update` redraws a flow canvas whose steps were added, removed, moved or handed to another part, with columns for the parts the flow crosses now, keeping its old steps in one open comment on its title and answering any open thread on an old step card or a removed column with where its step went, since rewriting its cards cannot say that. A decision's reason is quoted in at most one sentence, only from a commit message or from a comment, a check's message or a decision record in a file git tracks that the skip list leaves in (never from a file `.gitignore` covers), and a change to that comment or record flags the card. When the code has something no card claims (a new role, a new thing in the model, a new entry point), `update` cannot draw it: it names what the canvas lacks in the *Behind since* thread and its reply, leaves the line yellow, and the line turns green only once someone has drawn it and run `update` again; 1.13.1 reported the canvas current regardless. A document drawn by 1.13 keeps its shape: `update` checks its claims but does not reorganise it. To have it drawn by questions, run `/unpaged:architecture`, which notices the shape and offers to draw a new canvas; on your yes it rewrites `.unpaged/architecture.json`, and the old canvas stays in your library with one open comment on its date note naming the new canvas; share the new canvas with everyone who opens the old one before you commit the pointer file.
## [unpaged-antigravity 0.1.2] - 2026-11-05

### Added

- Bundled the Unpaged mark at `plugins/unpaged-antigravity/assets/logo.svg`, added Marketplace manifest fields (`logo`, `author`, `homepage`, `repository`) to `plugins/unpaged-antigravity/plugin.json`, and documented the Antigravity Desktop App install path without the `agy` CLI in `plugins/unpaged-antigravity/README.md`.

## [1.13.1] - 2026-11-04

### Fixed

- The hook that draws the line above the prompt draws the architecture line itself, with the surface's drawing elements destructured where it resolves them, as it draws the listening line; the helper now only says what the line should show ([#45](https://github.com/unpaged/plugins/pull/45)). 1.13.0 stored the element table in a variable and handed it to the helper, and the plugin directory's reader stopped at that line, which blocked its check before the policy review ran. Nothing changes on screen.

## [unpaged-antigravity 0.1.1] - 2026-11-04

### Fixed

- The `as-built` skill runs its `keys.mjs alive` check with `BypassSandbox: true` whenever this conversation's `listen.mjs --once` task was started with it ([#44](https://github.com/unpaged/plugins/pull/44)). Sandboxed, the check read a connected listener as `monitor:absent` where Standard Sandbox Mode blocks `~/.gemini/unpaged`, and the skill told the user push was not armed while the conversation was listening.

## [1.13.0] - 2026-11-03

### Added

- **The repository's architecture document, kept in step with the code** ([#43](https://github.com/unpaged/plugins/pull/43)). `/unpaged:architecture` reads the code and draws its architecture as a canvas in an *Architecture* folder of your library, the structure the agent decides from what the code is; every card is a claim about the code. It writes a small pointer file at the repository's top level, `.unpaged/architecture.json` (the canvas id and a skip list for tests and generated files), to commit with the code, and a date note on the canvas (`**Checked:** <day>`, with the commit beneath). From then on, right after the session opens a pull request (`gh pr create`, or a GitHub connector's pull-request tool, once the answer carries the pull request's address), the plugin starts a comparison in a turn of its own: a separate helper with a clean slate judges, claim by claim, whether the change alters what the canvas says, over everything since the last compared commit. Every claim holds → the date note moves to today. Some do not → the note reads `**Behind since:** <day>` and one comment thread on the canvas names the flagged cards; no card is rewritten. `/unpaged:architecture update` re-checks the whole canvas against today's code, rewrites what no longer holds, leaves one open comment per changed card quoting what it said before, and resets the date note.
- **A line above the prompt for the architecture document**, beside the listening line: `● Architecture  <canvas>  ·  up to date  ·  checked 3 Nov  l: link` in green; yellow with `u: update` once it is behind, blinking while a comparison runs; red when the canvas is deleted or unreachable, or was not compared for three months; and in a git repository without a pointer file, a grey `no architecture document yet  c: create`. The canvas's name is its link. At session start the line is drawn from the pointer file and the verdict the plugin kept on this machine, then from the canvas's date note where your permission rules allow the plugin's own `document_get` ([Permissions](plugins/unpaged/README.md#permissions)); with neither, it says *not compared from this machine yet* until the next comparison. The plugin's new `architecture_report` tool is what the command settles the line with.

## [unpaged-antigravity 0.1.0] - 2026-10-29

### Added

- Unpaged for Google Antigravity (`plugins/unpaged-antigravity`) ([#42](https://github.com/unpaged/plugins/pull/42)): `plugin.json` manifest, bundled Unpaged MCP server (`mcp_config.json`), session rules (`rules/AGENTS.md`), the `visual-plan`, `as-built` and `listen` skills, and the `~/.gemini/unpaged` polling listener (`monitors/listen.mjs --once <documentId>` and `monitors/keys.mjs`) that exits on the first new `@agent` comment batch to trigger Antigravity's reactive background-task wakeup while persisting poll cursor and seen event IDs across wakeups.

## [1.12.0] - 2026-10-26

### Changed

- **The canvas's name is its link** ([#40](https://github.com/unpaged/plugins/pull/40)). On the line above the prompt and in its pane, the canvas's name opens the canvas in your browser when you click it. A terminal that draws no links shows the address after the name, cut to fit, so `1: open` becomes `1: link`, which shows the whole address in a message, and the pane's *open* buttons become *link* buttons. The plugin no longer starts `open` or `xdg-open`; `2` still stops listening. Opening a canvas no longer clears its count of new comments: the reply turn does.
- The README says outright which tool input the plugin changes (the key mint's `label`), which calls it answers in place of a tool (its own three tools, and the key mint), and why the listener key is no `user_config` option, and the `hostname` and `uname -n` calls are written whole in the code, as the Claude plugin directory's review asked.

## [1.11.0] - 2026-10-26

### Changed

- **Stopping a listener revokes its key with no permission rule** ([#39](https://github.com/unpaged/plugins/pull/39)). When you ask Claude to stop listening and your rules do not allow the plugin's own revoke, which auto mode refuses, the plugin no longer tries and then reports the key still live: it stops listening and has the agent revoke the key by its id in the same turn, where auto mode sees your request, and forgets the key once it is revoked. A key id names a key; it is not the key. Where a rule denies `agent_listener_key_revoke`, `listen_stop` says the key stays live instead of asking for a revoke the rule refuses. With the rules in the README's *Permissions* section the plugin revokes on its own, as before.
- `2: stop`, its pane, *stop all*, deleting a canvas and `/unpaged-listen stop` still make the plugin's own revoke, which the default mode asks you about. When it is refused or fails, the toast or the command's answer names the key id and says to ask Claude to stop listening to the canvas, or to revoke the key in Unpaged, instead of naming `/unpaged:listen revoke`.

## [1.10.0] - 2026-10-26

### Changed

- **Listening needs no permission rule** ([#38](https://github.com/unpaged/plugins/pull/38)). Auto mode refuses a key mint the plugin starts on its own unless a rule allows it, since no request of yours stands behind it, so on a fresh install nothing listened, not even when you asked. Where your rules do not allow the plugin's mint, it no longer tries: the agent offers to listen when it hands a canvas back, and on a yes, or when you ask it to listen, creates the key in its own turn, where auto mode sees your request. The plugin takes the key from that answer and listens, and the key never shows in the conversation. With the rules in the README's *Permissions* section, every canvas the session creates or changes is still listened to on its own.
- **Listening needs no Node.** The listener inside Claude Code keeps its keys in the plugin's own store, a file Claude Code keeps for the plugin (mode 600), and runs no Node, so it works on a machine without it (a fresh Windows machine has none). Keys stored in `~/.claude/unpaged/listeners/` stay there for the Monitor that older Claude Code runs; the mod mints a fresh key in every session, as before. Its status file is gone.
- A key the agent mints is labelled `claude-code on <host>` by the plugin, whatever label the agent chose, so `/unpaged:listen revoke all` finds it. The host comes from `hostname`, or `uname -n` where there is none.
- A rule that denies `agent_listener_key_create` turns listening off: no offer, and `listen_arm` says why instead of asking the agent for a mint the rule refuses.
- Where auto mode refuses the plugin's own revoke (no rule allows it), `/unpaged:listen revoke` has the agent revoke the key in its own turn, and the plugin forgets a key the agent revoked. Where the agent made the mint, it also revokes, in the same turn, the older key a re-arm replaces, so keys do not pile up toward the 20-key cap. `listen_status` prints this machine's key label and the keys the session could not revoke, and `listen_stop` names the ones it could not, so the agent can find them without Node. The plugin's messages no longer say a stop revokes the key.
- `/unpaged:listen` with no argument lists the canvases the plugin stores keys for, this folder's first, through `listen_status`, and arms the ones you pick; the key-file helpers it ran before need Node and never see the plugin's keys.
- `/unpaged-listen arm`, when the mint is refused, says to ask Claude to listen to the canvas instead.

### Removed

- The `PostToolUse` hook that ran `monitors/keys.mjs hook` after every `agent_listener_key_create`: it ran Node on every mint. On older Claude Code (the Monitor path) the agent stores the mint with `keys.mjs store`, the step the commands already named as the fallback.

## [1.9.0] - 2026-10-13

### Changed

- The plugin grants itself no permission, as the Claude plugin directory requires ([#37](https://github.com/unpaged/plugins/pull/37)). Its mod no longer answers *allow* for its own `listen_arm`, `listen_stop` and `listen_status` tools, and the two `PreToolUse` hooks that allowed `agent_listener_key_create`, `agent_listener_key_revoke` and the *On it…* `comment_reply` are gone (`hooks/allow-key-calls.json`, `monitors/ack-hook.mjs`). Those calls now go through your own permission rules, like the agent's: in the default mode Claude Code asks before the plugin starts or stops a listener, auto mode's classifier decides, and a headless session refuses what no rule allows. The README's new *Permissions* section lists the rules that let it listen without asking.
- Stopping a listener from the line above the prompt, its pane, *stop all*, or by deleting the canvas, now says in a toast when the key's revoke was refused or failed, so a key left live is never silent; `/unpaged-listen stop` and `listen_stop` already said so in their answers. In that session the next stop of the canvas revokes it; in a later one, or after the plugin reloads, `/unpaged:listen revoke <documentId>` revokes it through the server's key list, matched by the key file the refused stop left. Until now that stop found no key to revoke. Clearing a canvas whose key the server already rejected (HTTP 401) no longer asks to revoke that dead key. Re-arming a canvas whose older key's revoke is refused says so too, and stopping the canvas in the same session revokes that older key with the new one; after that session, `/unpaged:listen revoke all` or Unpaged does. Until now the older key stayed on the account with no word of it; the new key already shuts it out of polling.
- When a call is refused for want of a permission, `/unpaged:listen` says what is still true for that verb: an arm points at the allow rules, a refused stop says the canvas is still listened to or its key still live, a refused status says it could not be read.
- The mod posts *On it…* on an @agent comment only where your rules already allow `comment_reply`. It asks them first, a check that runs nothing and opens no dialog; otherwise the reply turn starts at once and tells the agent to post *On it…* itself.
- The README says what the plugin runs, reads and sends: the programs it starts, the tools it calls itself, the host it polls, what it sends there, what it reads, the prompts it submits, each event it hooks and the one credential it keeps.

### Added

- The plugin's icon, and `privacyPolicyUrl` in `plugin.json`.

### Fixed

- The listener helpers the mod imports no longer touch Node's `process`, which a mod does not have: the Node scripts pass their own process id to `retireKeyFile` and `monitorStatus`.

## [1.8.0] - 2026-10-09

### Changed

- The listener polls at the interval the Unpaged server names ([#36](https://github.com/unpaged/plugins/pull/36)). Each successful poll carries two headers, the seconds until the next poll and until the next one after an idle hour, and the listener follows the latest ones from 5 to 60 seconds; a missing or other value keeps its own 30 and 60 seconds. The server sends 30 and 60, so nothing changes yet: a later change of interval needs a server release, not a plugin release. Older plugins ignore the headers.

## [unpaged-codex 0.8.0] - 2026-10-09

### Changed

- The receiver polls at the interval the Unpaged server names, as in Unpaged for Claude Code 1.8.0 ([#36](https://github.com/unpaged/plugins/pull/36)): it follows the headers of the latest successful poll from 5 to 60 seconds and otherwise keeps its own 30 and 60 seconds.

## [1.7.1] - 2026-10-08

### Fixed

- Arming a canvas by hand works again ([#35](https://github.com/unpaged/plugins/pull/35)). In 1.6.0 and 1.7.0, `/unpaged-listen arm` and the `listen_arm` tool, which `/unpaged:visual-plan` uses to listen to the canvas it creates, answered *Not minted: this session already listens to …* and armed nothing. The plugin's own request for the key reached the check that refuses keys the agent mints by hand, and that check refused it. The check now lets the plugin's own request through; a key the agent or another plugin mints by hand for a canvas the session listens to is still refused. Canvases armed on their own after a create or a change kept working.

## [1.7.0] - 2026-10-08

### Added

- An @agent comment gets the reply *On it…* on its thread the moment it reaches the session, before the agent starts on it, so the person who wrote it sees it was picked up ([#34](https://github.com/unpaged/plugins/pull/34)). On a Claude Code that runs plugin mods the plugin posts it itself; the agent's turn waits up to five seconds for it and is told whether it went out, and posts it itself when the server refused it. Two @agent comments in one thread on one poll get one *On it…*, and an event a re-armed listener receives again is not answered twice. A human's reply in a thread the agent already answered gets none. On the Monitor path the agent posts it, as the protocol line now says. The protocol line and the plugin's note both tell the agent that *On it…* is never the answer, so a comment still gets one until an agent reply other than *On it…* follows it, and a comment another session already answered is not answered again. The plugin's hook allows a `comment_reply` on the Unpaged server only when its text is exactly *On it…*; every other reply goes through your own rules.

## [unpaged-codex 0.7.0] - 2026-10-08

### Added

- The Unpaged for Codex review instructions have the agent reply *On it…* on the thread of an @agent comment once it has claimed the event and read the thread open, before it changes the board ([#34](https://github.com/unpaged/plugins/pull/34)). Once per event; never for a reply, a resolved or skipped thread, or on recovery. It is never the completion reply or recovery evidence, in the skill and in the native instructions alike.

## [1.6.0] - 2026-10-07

### Added

- On a Claude Code that runs plugin mods, the session listens to every canvas it creates or changes through the Unpaged tools, a plan or not ([#33](https://github.com/unpaged/plugins/pull/33)). `document_create`, `template_clone` and the element, node, table, checklist and batch tools arm the canvas the moment the call succeeds, without holding up the call's answer, and the line above the prompt shows it. That happens once per canvas per session: after a stop, a takeover by another session or a refused mint, later changes leave the canvas alone until it is armed by hand. Reading, commenting, renaming, filing and sharing arm nothing. Deleting a canvas through the Unpaged tools stops listening to it and revokes its key, and a key the agent mints by hand for a canvas the session already listens to is refused by the plugin instead of replacing that listener.

### Fixed

- Starting and stopping a listener no longer waits on a permission prompt or auto mode's check ([#33](https://github.com/unpaged/plugins/pull/33)): the plugin's hook allows its two listener-key tools, `agent_listener_key_create` and `agent_listener_key_revoke`, on the Unpaged server. Before, with neither on the allow list, auto mode and headless sessions refused them: listening did not start, and a stop left its key live until it expired. The agent's own calls of those two tools are allowed too; a deny rule you wrote for them still wins.

## [1.5.0] - 2026-10-06

### Changed

- `/unpaged:visual-plan` and `/unpaged:as-built` tell the agent to look at every canvas it drew before handing the link back ([#32](https://github.com/unpaged/plugins/pull/32)): `node_picture` (Unpaged v0.117.0, the server's PNG of a canvas, whole or a region) replaces guessing at the layout — overlaps, text cut off at an edge, clipped table cells and notes are fixed through MCP and checked again, at most twice per canvas. On an older server without the tool the step is skipped and the reply says so.

## [unpaged-codex 0.6.0] - 2026-10-06

### Changed

- The Unpaged for Codex plan, as-built and review instructions use `node_picture` as rendered QA, with the read-only browser view as the fallback only when the tool is missing ([#32](https://github.com/unpaged/plugins/pull/32)).

## [unpaged-codex 0.5.0] - 2026-10-06

### Changed

- The Unpaged for Codex plan and as-built instructions tell the agent to give every rectangle, and any other basic shape, a fill colour and an outline colour ([#29](https://github.com/unpaged/plugins/pull/29)). The Unpaged server is about to refuse a basic shape created without both; the instruction is safe on the current server too.
- Unpaged for Codex 0.5.0 ([#25](https://github.com/unpaged/plugins/pull/25)): local review operations move to the bundled `unpaged_review` stdio MCP server's `review` tool. Native per-call metadata supplies task and workspace identity; the tool accepts no caller task, executable or path overrides and fails closed when required metadata is absent.
- Native tool discovery keeps its advertised argument schema compact and supplies digest, arm, event and lifecycle inputs in the server instructions. This avoids Codex erasing the previous oversized schema and removes the need to read a skill file just to discover those inputs; strict per-operation runtime validation is unchanged.
- Setup inspection and detached-worker launch run on the host through that tool, avoiding nested native storage initialization and worker ownership checks inside Linux agent-command sandboxes. The SessionStart recovery hook, polling protocol, keys, bindings and receipt semantics remain unchanged. The installed Ubuntu pre-release build `fddbe962` passed worker survival, advancing 30-second polls and a real human comment waking its idle task. The requested edit and single reply were independently read back, and the user confirmed event completion. Delivery took 26.4 seconds and wakeup 28.3 seconds, but the canvas write call remained unanswered for at least 3 h 17 min for an unestablished reason and the reply arrived about 3 h 29 min after the comment. Timely completion, pickup of the released 0.5.0, visibility of its native instructions and automatic restart recovery remain unverified; 0.5.0 is released with those checks still open.
- Installation guidance requires `codex mcp login unpaged` after plugin installation, then native SessionStart hook approval. For a missing local tool after an update on desktop build 26.915.31945, one plugin enable-switch off/on refresh updates the existing task. Same-task local-tool setup, listening and eventual comment handling passed with the evidence and unexplained wait for the call result above on the installed Ubuntu pre-release build; timely completion, pickup of the released 0.5.0 and recovery remain pending. Normal setup no longer asks for native SQLite file grants or repeated restarts/reinstalls.
- The setup helper recognizes the verified native SQLite initialization diagnostic without exposing private paths or stderr. The historical Ubuntu 0.4.0 trial remains partial: sign-in and hook trust are user-confirmed, canvas creation was independently verified, and listener setup was blocked.

## [1.4.1] - 2026-10-05

### Changed

- `/unpaged:visual-plan` and `/unpaged:as-built` tell the agent to give every rectangle, and any other basic shape, a fill colour and an outline colour ([#29](https://github.com/unpaged/plugins/pull/29)). The Unpaged server is about to refuse a basic shape created without both; the instruction is safe on the current server too.

## [1.4.0] - 2026-10-02

### Added

- On a Claude Code that runs plugin mods, the listener lives inside Claude Code. Arming mints a fresh key, stores it, revokes the key it replaces and polls on the host's HTTP client; each new @agent comment is a toast and one submitted prompt per poll starts the reply turn. A line above the prompt shows the canvas, its state and the count of new comments, with `1: open` and `2: stop` (a pane past one canvas). Three tools (`listen_arm`, `listen_stop`, `listen_status`) and the no-turn command `/unpaged-listen` share one code path; `/unpaged:visual-plan` and `/unpaged:listen` use them when present and keep the Monitor path otherwise. `/clear` and `/resume` keep listening.
- The receive loop and the poll contract moved into Node-free modules (`monitors/listen-loop.mjs`, `monitors/poll-core.mjs`) shared by the Monitor script and the mod; `keys.mjs retire <documentId> [keyId]` retires a key file after HTTP 401 or a stop only if it still holds the key being retired (matched on the loaded config given on stdin, the Monitor's own rule, or on a keyId), and `keys.mjs status <documentId>` writes the in-session listener's status file tmp + rename at mode 600; `keys.mjs alive` reads that file as connected while its last poll is fresh. The Monitor path is unchanged.

## [1.3.0] - 2026-09-21

### Changed

- The Claude Code Monitor now receives review feedback through short authenticated HTTPS polls instead of a held WebSocket. Polls run every 30 seconds, rising to 60 seconds after an idle hour, and return to normal after new feedback.
- Existing board keys migrate to the polling endpoint without reminting. Keys stay in private files and Authorization headers; bounded cursor pagination and event-ID deduplication preserve the existing event stdout format.
- Successful empty polls count as connected. Invalid/revoked keys (401) and newer-key takeover (409) stop; rate limiting, temporary service failures and network failures retry the same key.
- A second Monitor for the same canvas on the same machine takes over after the earlier Monitor stops polling and drains its output; the displaced session receives a notice that it stopped listening. A pre-1.3 Monitor does not participate in local ownership: end it through Claude Code before arming the canvas from the updated session.
- Installation and command guidance now describe polling intervals and the staged server/client rollout. WebSocket-era release notes below remain historical.

## [unpaged-codex 0.4.0] - 2026-09-21

### Changed

- The Codex receiver uses authenticated `GET /events/poll` requests with the existing listener key in the Authorization header. It polls every 30 seconds, or every 60 seconds after an hour without a new event. Transient failures retry the same key with bounded backoff; invalid/revoked keys (401) and a newer key for the same canvas (409) stop the receiver.
- Status records the last successful authenticated poll, including empty responses, and the last newly received event. Healthy intervals between polls remain connected; transport failures and restarts retain the existing reconciliation requirement.
- Existing bindings gain polling fields without replacing their key, task, plan phase, digests or receipts. Recovery can gracefully hand over a verified local socket receiver before starting its polling replacement. Retained helpers remain available to queued work; installation alone does not migrate a running process.
- Node 24 remains the minimum supported runtime. Historical installed socket trials do not establish polling recovery or update behavior; a native installed polling trial remains required.

## [1.2.0] - 2026-09-12

Push arms in auto mode with no permission rule to add.

### Changed

- **The listener key is stored by a plugin hook.** A `PostToolUse` hook on `agent_listener_key_create` writes `~/.claude/unpaged/listeners/<documentId>.json` (mode 600, tmp + rename) the moment the mint returns and tells the session it did, so the model never handles the key in a shell command. If no hook ran (an older Claude Code), the command falls back to `keys.mjs store <documentId>` with the mint on stdin.
- **Every key-file step is one call of the plugin's own script**, `monitors/keys.mjs` (`check`, `list`, `alive`, `forget`, `store`, `hook`), instead of an inline `node -e` one-liner chained with `mv`, `echo` and `hostname`. Auto mode classifies every inline interpreter call and blocked those; a named plugin script with a verb and an id is a plain, narrow command that needs no allow rule. No path prints key material.
- **`${CLAUDE_PLUGIN_ROOT}`** names the plugin's scripts in both commands; the walk over `~/.claude/plugins` that picked the newest cached copy is replaced by an `ls` fallback for an unexpanded placeholder (newest match, not highest version), and the `ws` Monitor fallback the walk guarded is gone (the key would have travelled in the Monitor call).
- **The hook stores only what Unpaged minted.** Its matcher fires for the Unpaged MCP server names only (`mcp__plugin_unpaged_unpaged__…`, `mcp__unpaged…__…`), a mint whose `documentId` is not the one the tool was called for is refused, and a stored `url` must be `wss://` on an `unpaged.io` host — `listen.mjs` sends the key in the subprotocol list, so a mint can never redirect it to another host or downgrade the transport. `list` rows strip tabs and newlines from server-supplied cells, so a canvas title cannot truncate or inject a row.
- CI syntax-checks `listen.mjs`, `keys.mjs` and `listen-core.mjs` one by one (`node --check` reads only its first path); its behaviour is covered by `keys.test.mjs` (hook input shapes, file mode, v1 retirement, `forget` safety).
- README: how push works, the troubleshooting rows for auto mode and for Monitor-less builds, and Privacy: what the second hook does.


## [1.1.0] - 2026-09-11

The why, kept while the code is written, and the record of what shipped.

### Added

- **Decision log on every plan canvas.** `/unpaged:visual-plan` adds a `📝 Decision log` node (a five-column table with only its header row — When, Decision, Why, Alternative rejected, Plan item — a rule note, and a link box on the root). While the plan is implemented, the session appends one row per deviation from the plan, dropped or added task, or choice a reviewer would later ask "why" about, at the moment of the choice, naming the alternative it rejected. Rows are never rewritten; at 20 rows a second table continues beneath.
- **`/unpaged:as-built`** compiles the as-built record of an implemented plan as a dated, frozen canvas nested under the plan canvas: a plan delta (every task ✅ done / 🔀 changed / ⛔ dropped with its stated reason / ⏳ open, plus ➕ added work, each with its why; a task an earlier record carries as done keeps that outcome, so a later round is judged only on what was still open), the decisions with their provenance, a Reviewer guide canvas (reading order, seams and risks, test map) and — only when a runtime flow changed — a Data flow canvas with a before/after Mermaid diagram. Every why says where it comes from: `📝 recorded` (a Decision log row), `🔍 reconstructed` (inferred from the diff and labelled so) or `not recorded`; a reconstructed reason is never presented as a recorded one. Inputs: the session's plan canvas or a `documentId`, and the current branch's range since the default branch or an explicit `base..head`; the pull request goes on the stamp when `gh` finds one. Only read-only git and `gh` commands run.
- **The plan is stamped when it is built:** the root's status becomes `✅ BUILT`, phase boxes get ✅ / 🔀 / ⛔, done tasks are ticked. A run with open plan tasks writes a *(partial)* record, ticks what is done and leaves the stamp alone — BUILT is stamped once, when nothing of the plan is left. Records are never edited; a re-run adds `📐 As built · <date> (2)`.
- CI: every `commands/*.md` must open with frontmatter that carries a `description`.

### Changed

- The plan-approved hook context, after stamping EXECUTING, tells the session to keep the Decision log for as long as it implements the plan (and to skip logging on a canvas rendered by an older plugin, which has no log node). The render prompt says what to do when the plan is approved in chat rather than in plan mode, where no hook fires: stamp EXECUTING and keep the log itself.
- README: the as-built record (what it holds, recorded vs reconstructed, immutability, partial records), a Use step 4, two command rows, two troubleshooting rows, and Privacy: what `/unpaged:as-built` sends — file paths, commit subjects, diff summaries and the agent's description of the change, never file contents beyond a quoted identifier.
- Descriptions in `plugin.json` and `marketplace.json` mention the Decision log and the as-built record.

## [1.0.1] - 2026-09-08

Directory submission prep, metadata only: no behaviour change.

### Added

- `plugin.json`: `homepage`, `repository`, `license`, `keywords`; `marketplace.json`: a description (the one `claude plugin validate` warning, so `--strict` passes on both manifests).
- README: privacy policy and terms links under Privacy, a verified contact channel under Support — both asked for by the Software Directory Policy.
- `docs/directory-submission.md`: the community marketplace form answers, disclosures, and the three working prompts.

## [1.0.0] - 2026-09-08

First stable release. The fresh-machine test (clean Ubuntu VM, free Unpaged account) passed on every item — cold install, OAuth, first-command render, folder filing, push, approval stamp, `listen` status/arm/revoke, takeover, key rejection and the stale-cache locator — and the fixes below are what fell out of it, plus the ones the first Claude reviews of this repo found in them; they went through 23 rounds of automated review before merging. 0.5.2 was merged but never tagged; its changes ship here.

### Fixed

- Auto mode: its classifier refuses the listener-key mint and the key-file writes, so push could never arm there and the session only said "Push isn't armed". Both commands now stop on that refusal and tell the user the one-time manual-mode route (`/unpaged:listen arm <documentId>`) or the allow rules to add; the README has a troubleshooting row for it. A key minted right before a refused file write is revoked on the spot, and a half-written `<documentId>.json.tmp` is removed, so auto mode cannot accumulate keys without files toward the 20-key cap.
- The 4401 exit line names the real causes (the key was revoked in another session or in Unpaged) instead of leaving the model to guess at server behaviour, and it says what happened to the key file. A session never mints a new key because of a 4401 (every cause is a deliberate revoke): it says push is off for that canvas and that `/unpaged:listen arm <documentId>` turns it back on. Before, a revoke was undone by a re-mint seconds later, and a re-arm could mint over another session's newer key file. A later `/unpaged:visual-plan` arms only the canvas it creates, and the line and the README row say so instead of offering it as a remedy.
- `/unpaged:visual-plan` retries a single create call that a classifier refused while its siblings succeeded — the per-phase node creates are the usual case — instead of reporting a half-built canvas.
- Key files outlive a server that cannot be reached. In 0.5.1, `/unpaged:listen status` (and `arm`) read a failed or refused `agent_listener_keys_list` as "every key is dead" and could delete every listener key file on the machine while the keys stayed live on the server; `revoke` had the same shape. Now no command retires a key file on a list that did not come back: `status` reports liveness as unknown, `arm` still arms with the stored key (the socket authenticates with the key, not the MCP session), and `revoke` deletes only files whose own revoke call returned success. A key file that stores no `keyId` (older layout) is kept and reported as unverified everywhere.

### Changed

- `/unpaged:listen revoke` is reworked. A key counts as this machine's if its label matches the host **or** its `keyId` is named by a key file under `~/.claude/unpaged/listeners/` (the label is only the hostname at arming time and can drift; the tradeoff is a `~/.claude` shared or synced between machines, where a revoke here also revokes there). After revoking, the command re-lists the server's keys and deletes key files by that list, not by what it attempted: a file whose key is still live because its revoke was refused or failed is kept, and that canvas is reported as still live, since only the server-side revoke stops a running listener. The full `~/.claude/unpaged/listeners/*.json*` sweep (tmp and retiring leftovers included) runs only when nothing was kept. The lister helper now prints each file's `keyId` (an identifier, never the key) so no step reads a key file.
- The spoken lines say canvas, not board: the render reply calls the link a canvas and a fresh draft canvas, "approving the plan will stamp the canvas EXECUTING", "Another session was listening to this canvas", and the revoke reply says "push is off until" the user re-arms.
- README: demo clip (release assets), screenshots, a new live example canvas, and troubleshooting rows for auto mode and for the 4401 line that says "a newer key for this canvas is already stored by another session".
- `/unpaged:visual-plan` prompt: `fillColor` on a text element is the text colour — the render used to come out white-on-white when the model read it as a background.

## [0.5.1] - 2026-09-06

### Changed

- Repository moved to `unpaged/plugins`; install with `/plugin marketplace add unpaged/plugins` then `/plugin install unpaged@unpaged` ([#6](https://github.com/unpaged/plugins/pull/6)).
- User-facing copy spells the product **Unpaged** and says canvas or whiteboard throughout ([#6](https://github.com/unpaged/plugins/pull/6)).
- MIT license, this changelog, and a CI workflow (`node --test` + manifest checks).
- README: requirements (Claude Code Monitor tool, Node ≥ 22), a command table, troubleshooting, privacy and support sections; slash-command descriptions and the listener's stop lines say canvas.

## [0.5.0] - 2026-09-03

### Added

- Every plan is filed in the reserved **Visual plans** folder of your Unpaged library: `/unpaged:visual-plan` creates the canvas with `folderId: "visual-plans"`, which the server creates on demand ([#4](https://github.com/unpaged/plugins/pull/4)).

### Changed

- Filing is best-effort and never blocks a render: an older server that rejects the argument gets a retry without it; a `folderWarning` is mentioned in the reply and the canvas is still delivered.

## [0.4.0] - 2026-09-03

### Changed

- **One listener per canvas, armed only by the session that asks** ([#3](https://github.com/unpaged/plugins/pull/3)). Keys live in `~/.claude/unpaged/listeners/<documentId>.json` (mode 600) and `monitors/listen.mjs <documentId>` listens to one canvas as a session Monitor.
- Nothing reconnects between sessions: `/unpaged:visual-plan` arms the canvas it just created; `/unpaged:listen` lists the canvases armed from the current folder and arms your pick, with `arm <documentId>`, `status` and `revoke <documentId|all>`.
- A second session on the same canvas takes over; the older listener stops. The v1 single-key file is moved aside on first run, never deleted.

## [0.3.0] - 2026-09-02

### Added

- **Push listener**: `@agent` comments on a canvas reach the session that made it without polling ([#2](https://github.com/unpaged/plugins/pull/2)). `/unpaged:visual-plan` mints a receive-only listener key through the Unpaged MCP server and holds the canvas's events socket open with Claude Code's Monitor tool.
- `monitors/listen.mjs`: plain Node ≥ 22, no dependencies, reconnects with backoff.
- `/unpaged:listen` with `status`, repair and `revoke`.
- Sweep protocol and injection guard in the command prompt: comments are acted on only with Unpaged tools, on that document; a viewer's request gets an answer, not a change.

## [0.2.1] - 2026-08-28

### Added

- First release of the plugin ([#1](https://github.com/unpaged/plugins/pull/1)): marketplace `unpaged` with plugin `unpaged`, bundled Unpaged MCP server (`.mcp.json`), `/unpaged:visual-plan` (renders the conversation's plan, passed text, or drafts a plan for a named feature), and a PostToolUse hook on `ExitPlanMode` that stamps the canvas 🚀 EXECUTING when the plan is approved.

[Unreleased]: https://github.com/unpaged/plugins/compare/v1.16.0...HEAD
[1.16.0]: https://github.com/unpaged/plugins/compare/v1.15.0...v1.16.0
[1.15.0]: https://github.com/unpaged/plugins/compare/v1.14.1...v1.15.0
[1.14.1]: https://github.com/unpaged/plugins/compare/v1.14.0...v1.14.1
[1.14.0]: https://github.com/unpaged/plugins/compare/v1.13.1...v1.14.0
[1.13.1]: https://github.com/unpaged/plugins/compare/v1.13.0...v1.13.1
[1.13.0]: https://github.com/unpaged/plugins/compare/v1.12.0...v1.13.0
[unpaged-antigravity 0.1.1]: https://github.com/unpaged/plugins/pull/44
[unpaged-antigravity 0.1.0]: https://github.com/unpaged/plugins/pull/42
[1.12.0]: https://github.com/unpaged/plugins/releases/tag/v1.12.0
[1.11.0]: https://github.com/unpaged/plugins/releases/tag/v1.11.0
[1.10.0]: https://github.com/unpaged/plugins/releases/tag/v1.10.0
[1.9.0]: https://github.com/unpaged/plugins/releases/tag/v1.9.0
[1.8.0]: https://github.com/unpaged/plugins/releases/tag/v1.8.0
[unpaged-codex 0.8.0]: https://github.com/unpaged/plugins/releases/tag/codex-v0.8.0
[1.7.1]: https://github.com/unpaged/plugins/releases/tag/v1.7.1
[1.7.0]: https://github.com/unpaged/plugins/releases/tag/v1.7.0
[unpaged-codex 0.7.0]: https://github.com/unpaged/plugins/releases/tag/codex-v0.7.0
[1.6.0]: https://github.com/unpaged/plugins/releases/tag/v1.6.0
[1.5.0]: https://github.com/unpaged/plugins/releases/tag/v1.5.0
[unpaged-codex 0.6.0]: https://github.com/unpaged/plugins/releases/tag/codex-v0.6.0
[unpaged-codex 0.5.0]: https://github.com/unpaged/plugins/releases/tag/codex-v0.5.0
[1.4.1]: https://github.com/unpaged/plugins/releases/tag/v1.4.1
[1.4.0]: https://github.com/unpaged/plugins/releases/tag/v1.4.0
[1.3.0]: https://github.com/unpaged/plugins/releases/tag/v1.3.0
[unpaged-codex 0.4.0]: https://github.com/unpaged/plugins/pull/23
[1.2.0]: https://github.com/unpaged/plugins/pull/20
[1.1.0]: https://github.com/unpaged/plugins/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/unpaged/plugins/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/unpaged/plugins/compare/v0.5.1...v1.0.0
[0.5.1]: https://github.com/unpaged/plugins/releases/tag/v0.5.1
[0.5.0]: https://github.com/unpaged/plugins/pull/4
[0.4.0]: https://github.com/unpaged/plugins/pull/3
[0.3.0]: https://github.com/unpaged/plugins/pull/2
[0.2.1]: https://github.com/unpaged/plugins/pull/1
