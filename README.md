# Unpaged plugins for Claude Code, GitHub Copilot, Codex, and Antigravity

Claude Code, GitHub Copilot, Codex, and Google Antigravity plugins by [Unpaged](https://unpaged.io) — the whiteboard where humans and agents work on the same canvas.

[![Watch the 45-second split-screen demo on the Unpaged blog](docs/images/visual-plans-demo-poster.png)](https://unpaged.io/blog/review-your-coding-agents-plan)

Watch the 45-second demo and read the full walkthrough on the Unpaged blog: [Review your coding agent's plan before it writes the code](https://unpaged.io/blog/review-your-coding-agents-plan) · Explore a live visual plan with no account required: [Public API rate limiting example](https://unpaged.io/share/f93886b9-50cc-4815-9577-271501f816d6).

## Quick install (all coding agents, one sign-in)

Install Unpaged across Claude Code, Google Antigravity, OpenAI Codex, and GitHub Copilot with one command and a single shared browser sign-in (requires Node.js 22+; Node.js 24+ on macOS or Linux for Codex):

```sh
npx unpaged-cli
```

It signs you in once (storing the credential privately at `~/.unpaged/auth.json`, mode `0600`), detects which coding agents are installed, and installs the Unpaged plugin into each one using each tool's official CLI — or directly on disk when Claude Code, Antigravity, Codex, or GitHub Copilot is installed as a desktop app or config directory without a standalone terminal CLI (Windows, macOS, and Linux; Codex remains macOS and Linux only). If **Local files** are enabled on your Unpaged account, `npx unpaged-cli` also sets up local `.unpaged` whiteboards automatically through the same single Unpaged MCP connection — routing directly to **Unpaged for Mac** when installed (live in-app edits, 30-day offline license, no extra downloads) or setting up one local folder for Chrome/Edge **Local files**, Windows, and Linux (accounts without Local files see no local prompts). Update every installed Unpaged plugin anytime without signing in again:

```sh
npx unpaged-cli update
```

Manage your shared sign-in with `npx unpaged-cli login`, `npx unpaged-cli status`, or `npx unpaged-cli logout`.

## Install for Claude Code

```
/plugin marketplace add unpaged/plugins
/plugin install unpaged@unpaged
```

## Install for GitHub Copilot

In a chat in the **GitHub Copilot desktop app** or **Copilot CLI**:

```
/plugin marketplace add unpaged/plugins
/plugin install unpaged@unpaged
```

Or from a terminal with the Copilot CLI:

```sh
copilot plugin marketplace add unpaged/plugins && copilot plugin install unpaged@unpaged
```

On first use (if you did not install with `npx unpaged-cli`), sign in once in a terminal with `npx unpaged-cli login` (requires Node.js 22+ on `PATH`; shared across all coding agents). Then run `/unpaged:visual-plan`, `/unpaged:as-built`, `/unpaged:architecture`, or `/unpaged:listen`. In the GitHub Copilot desktop app, open the **Unpaged** right-side panel from Copilot's panel menu or with `/unpaged-panel` to see the current branch's visual plan and pull requests, active comment listeners with stop buttons, and repository architecture status with compare and update buttons.

## Install for Google Antigravity

Install [Unpaged for Google Antigravity](plugins/unpaged-antigravity/README.md) with the `agy` CLI (requires Node.js 22+ on `PATH`):

```sh
agy plugin install https://github.com/unpaged/plugins/tree/main/plugins/unpaged-antigravity
npx unpaged-cli login
```

Sign in once with `npx unpaged-cli login` (shared across Antigravity, Claude Code, Codex, and GitHub Copilot). Then use the unified **Unpaged** side panel (or chat) to create and track visual plans (`visual-plan`), listen quietly for `@agent` canvas comments (`listen`), keep your repo's architecture canvas synced (`architecture`), or compile an as-built record (`as-built`).

## Install for Codex — preview

The experimental [Unpaged for Codex](plugins/unpaged-codex/README.md) package
adds visual plans, same-task comment review, implementation Decision logs, and
as-built canvases. It requires macOS or Linux, Node.js 24+ available to Codex's
hooks and local MCP servers. Version 0.5.0 uses a bundled local review
tool to perform setup and launch detached receivers on the host. It requires
native task/workspace metadata plus the public `queue` and `hooks/list` APIs;
those source contracts were verified in Codex `0.155.0-alpha.9.2`. Missing
metadata blocks listening. Installed Ubuntu polling and human-comment wakeup
passed on pre-release build `fddbe96`, with one canvas edit and one agent reply verified.
The user confirmed event completion, but the canvas write call had no result
for at least 3 h 17 min for an unexplained reason; the reply came about 3 h 29 min
after the comment. Completion timeliness, an update to the released 0.5.0, plan lifecycle and
recovery remain unverified; 0.5.0 was released on 2026-10-06 with those checks
still open. Rendering remains usable.

Use a supported Codex CLI:

```sh
codex plugin marketplace add unpaged/plugins
codex plugin add unpaged-codex@unpaged
npx unpaged-cli login
```

Complete Unpaged sign-in once with `npx unpaged-cli login` (shared across Codex, Claude Code, Antigravity, and GitHub Copilot); plugin installation alone does not complete this step. Then start Codex, open `/hooks`, and review and trust the
Unpaged plugin's **SessionStart** hook before listening. Keep the hook enabled,
then invoke `visual-plan` in a fresh task. Desktop users can instead use the
[hook settings](plugins/unpaged-codex/README.md#hook-approval-before-listening).
The repository package includes its direct MCP connection; no personal
registration ID or artifact build is required.

The agent checks setup through the bundled local `unpaged_review` server's
`review` tool before creating a listener key. If that tool is absent after an
update, follow the [bounded plugin refresh](plugins/unpaged-codex/README.md#missing-local-review-tool-after-an-update)
and rediscover it. This is update recovery, not a fresh-install requirement. Do
not use SQLite file grants or repeated reinstalls as the normal setup flow. A
ready setup check confirms hook configuration; it does not prove listening or recovery.

**Installation smoke passed; full workflow pending:** a [fresh CLI trial](docs/codex-repository-install-trial-2026-09-20.md)
installed the GitHub package and discovered its bundled server as not signed in.
A later user-reported fresh Ubuntu installation of 0.4.0 confirmed that the
explicit login command is required. The user confirmed sign-in and native hook
trust; a screenshot showed `visual-plan` and `review-plan` loading. A PROPOSED
canvas and Decision log were independently verified. Native sandbox failures in the 0.4.0 CLI flow
blocked listener setup. With a 0.5.0 pre-release build, the user subsequently confirmed
local-tool discovery, `info` and a ready `doctor` result in the same task after
a plugin enable-switch refresh. The installed pre-release build `fddbe96` then polled
successfully and woke that same task on a real human comment. Remote readback
verified one requested monthly-review note and one agent reply, with the canvas
still PROPOSED. The user confirmed successful event completion before VM
shutdown; the durable receipt was not independently read. The plan lifecycle,
an update to the released 0.5.0 with its native instructions and restart
recovery remain unverified for that trial. Delivery took 26.4 seconds and wakeup
28.3 seconds; the later canvas write call remained unanswered for at least
3 h 17 min for an unestablished reason, and the reply arrived about 3 h 29 min
after the comment.
Those delivery timings do not establish timely completion of feedback handling.
The successful [earlier pilot](docs/codex-installed-trial-2026-09-19.md)
used a different registered-connection artifact. The [readiness runbook](docs/codex-connection-readiness.md)
keeps those results and the remaining release gates separate.

## Plugins

| Plugin | What it does |
| --- | --- |
| [unpaged](plugins/unpaged) | Renders Claude Code and GitHub Copilot plans as visual canvases on Unpaged via `/unpaged:visual-plan`. Review the plan on the canvas, comment on the pieces (`@agent` comments are delivered automatically to the session that made it), and watch the canvas flip to *executing* when you approve. Attaches a **Can view** invite link and preview picture to the branch's GitHub pull request, and when the code is done, `/unpaged:as-built` writes the record of what shipped and why — every decision with its reason, a reviewer's reading order — as a canvas nested under the plan and refreshes the pull request preview. `/unpaged:architecture` draws the repository's architecture document from its code, supports opt-in hands-off **Auto-update** on the default branch in a locked-down background run (turned on automatically when you create a new canvas, or via `a: auto on` on the line above the prompt with a one-time safety approval for existing team repos), and keeps manual `compare` and `update` available anytime. |
| [unpaged-antigravity](plugins/unpaged-antigravity) | Visual plans (`visual-plan`), architecture documents with a native auxiliary side-pane status panel, opt-in hands-off **Auto-update** on the default branch (locked-down background worker + one-time safety consent), and attention-only `SessionStart` notice (`architecture`), **Can view** pull request invite links and previews, reactive `@agent` comment push (`listen`), implementation Decision logs (`rules/AGENTS.md`), and as-built canvases (`as-built`) for Google Antigravity (`agy`). |
| [unpaged-codex](plugins/unpaged-codex) (preview) | Visual plans, same-task comment review, Decision logs and as-built canvases in Codex. Repository installation passed; Ubuntu sign-in and hook trust are user-confirmed, and a PROPOSED canvas with Decision log was verified. Local-tool setup is user-confirmed. On installed 0.5.0 pre-release build `fddbe96`, polling and a real human-comment wakeup passed; remote readback verified one requested edit and one agent reply, with the canvas still PROPOSED. Event completion is user-confirmed, but the write call remained unanswered for at least 3 h 17 min for an unexplained reason. Completion timeliness, plan lifecycle, an update to the released 0.5.0 with native instructions and restart recovery remain unverified. |

## Support

- Bugs and ideas: [GitHub issues](https://github.com/unpaged/plugins/issues)
- Chat: [Unpaged on Discord](https://discord.gg/K8TR7cUGX)
- Versions: [CHANGELOG](CHANGELOG.md)

## License

[MIT](LICENSE) © Graph Knowledge SRL
