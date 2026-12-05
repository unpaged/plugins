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
- `-y, --yes` — skip the confirmation prompt
- `--no-browser` — print the authorization URL instead of opening a browser (for SSH/remote sessions)
- `--force-login` — start a fresh browser sign-in even if already signed in
- `--json` — print machine-readable JSON for `status`

## How installation and shared sign-in work

`npx unpaged-cli` completes one standard OAuth 2.1 PKCE sign-in against `https://mcp.unpaged.io` and saves the credential privately at `~/.unpaged/auth.json` (mode `0600`). Each Unpaged plugin bundles a zero-dependency local `stdio` MCP bridge that reads that file, serializes token refreshes under `~/.unpaged/auth.lock`, and forwards all tool calls to `https://mcp.unpaged.io/mcp`.

When an agent CLI (`claude`, `agy`, `codex`, `copilot`, or a CLI bundled inside Claude Desktop / ChatGPT / Codex on macOS or Linux) is found, `npx unpaged-cli` uses that official CLI to install and update the plugin. If no CLI binary is installed for Antigravity, Claude Code, or Codex (for example, desktop-only installs on Windows, macOS, or Linux), `npx unpaged-cli` detects the installed desktop app or config directory (`~/.gemini/config`, `~/.claude`, or `~/.codex`) and installs or updates the plugin directly on disk (Codex remains macOS and Linux only). Agents that are neither installed nor configured are left untouched.

Requires Node.js 22+ (Node.js 24+ on macOS or Linux for the Codex preview plugin). Behind a corporate HTTP/HTTPS proxy (`HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`, optional `NODE_EXTRA_CA_CERTS`), use Node.js 22.21+ or 24.5+ — `unpaged-cli` and every bundled MCP bridge enable `NODE_USE_ENV_PROXY=1` automatically.

## License

MIT © Graph Knowledge SRL
