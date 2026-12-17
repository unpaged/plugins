# unpaged-cli

Install, sign in once, and update [Unpaged](https://unpaged.io) plugins across Claude Code, Google Antigravity, OpenAI Codex, and GitHub Copilot.

## Usage

```sh
# Sign in once in your browser and install Unpaged into all detected coding agents
npx unpaged-cli

# Update all installed Unpaged plugins (keeps your shared sign-in intact)
npx unpaged-cli update

# Sign in or re-sign in once for every agent
npx unpaged-cli login

# Check sign-in status and detected agents
npx unpaged-cli status

# Revoke your shared sign-in and remove ~/.unpaged/auth.json
npx unpaged-cli logout
```

### Options

- `--only claude,antigravity,codex,copilot` — target specific coding agents
- `--local-dir <path>` — folder for local `.unpaged` whiteboards (when Local files are active on your account)
- `--no-local` — skip local whiteboards setup during `install` or `update`
- `-y, --yes` — skip interactive confirmation prompts
- `--no-browser` — print the authorization URL instead of opening a browser (for SSH/remote sessions)
- `--force-login` — start a fresh browser sign-in even if already signed in
- `--json` — print machine-readable JSON for `status`

## How installation, shared sign-in, and local whiteboards work

`npx unpaged-cli` completes one standard OAuth 2.1 PKCE sign-in against `https://mcp.unpaged.io` and saves the credential privately at `~/.unpaged/auth.json` (mode `0600`). Each Unpaged plugin bundles a zero-dependency local `stdio` MCP bridge that reads that file, serializes token refreshes under `~/.unpaged/auth.lock`, and forwards online whiteboard tool calls to `https://mcp.unpaged.io/mcp`.

If **Local files** are enabled on your Unpaged account, `npx unpaged-cli` sets up local `.unpaged` whiteboards automatically through the same single Unpaged MCP connection (accounts without Local files see no local prompts or downloads):

- **With Unpaged for Mac installed** (`/Applications/Unpaged.app` or `~/Applications/Unpaged.app`): `npx unpaged-cli` routes local whiteboard calls directly to the Mac app's built-in helper — no extra server download, no native drawing library install, and no duplicate folder prompt. If you subscribe and install Unpaged for Mac later, the agent connection picks it up automatically on the next session without needing to re-run `npx unpaged-cli`. Agents edit open whiteboards live inside Unpaged for Mac under its 30-day offline license (pass `--local-dir <path>` to pin the standalone folder helper instead; running `npx unpaged-cli` interactively later offers to switch back to Unpaged for Mac).
- **Without the Mac app** (Chrome or Edge **Local files**, Windows, or Linux): `npx unpaged-cli` lets you confirm or choose one local folder, downloads the local whiteboards helper into `~/.unpaged/local-server/`, and stores a signed 12-hour offline pass at `~/.unpaged/local-pass.json` (mode `0600`). Open files in Unpaged from **Local files → Open file**. While online, the helper refreshes the 12-hour pass quietly; offline it keeps working until expiry, and if access ends or you run `npx unpaged-cli logout`, your `.unpaged` files stay untouched on disk.

When an agent CLI (`claude`, `agy`, `codex`, `copilot`, or a CLI bundled inside Claude Desktop / ChatGPT / Codex on macOS or Linux) is found, `npx unpaged-cli` uses that official CLI to install and update the plugin (falling back to direct disk installation automatically if a desktop-bundled CLI fails). If no CLI binary is installed for Claude Code, Antigravity, Codex, or GitHub Copilot (for example, desktop-only installs on Windows, macOS, or Linux), `npx unpaged-cli` detects the installed desktop app or config directory (`~/.claude`, `~/.gemini/config`, `~/.codex`, or `~/.copilot` / `$COPILOT_HOME`) and installs or updates the plugin directly on disk (Codex remains macOS and Linux only). Agents that are neither installed nor configured are left untouched.

Requires Node.js 22+ (Node.js 24+ on macOS or Linux for the Codex preview plugin). Behind a corporate HTTP/HTTPS proxy (`HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`, optional `NODE_EXTRA_CA_CERTS`), use Node.js 22.21+ or 24.5+ — `unpaged-cli` and every bundled MCP bridge enable `NODE_USE_ENV_PROXY=1` automatically.

## License

MIT © Graph Knowledge SRL
