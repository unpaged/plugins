# Sync architecture status (Antigravity reference)

Read-only status sync, run in the currently open chat when the user clicks **Sync status** in the **Unpaged** side panel. Never edit the canvas, never post comments, never run `git`, and never read repository source files other than `.unpaged/architecture.json`. Resolve `<plugin-root>` as two levels up from `SKILL.md`.

1. **Read the pointer.** Read `<top level>/.unpaged/architecture.json` and extract `documentId`. If missing or invalid (malformed JSON or invalid id), run `node "<plugin-root>/monitors/architecture.mjs" clear-run "<top level>"` (retry once with `BypassSandbox: true` if `~/.gemini/unpaged` hits `EACCES`/`EPERM`), reply in one short sentence, and stop.

2. **Fetch the canvas (`document_get`).** Call ONLY Unpaged's `document_get` MCP tool (server `unpaged_unpaged`, or whichever connected Unpaged MCP server provides `document_get`) with `{"documentId": "<documentId>"}`.
   - If the `unpaged` tool is missing, returns a sign-in or authentication error, or fails with a transient network/server error → run `node "<plugin-root>/monitors/architecture.mjs" clear-run "<top level>"` (do **not** save `"lost"`), tell the user in one short sentence that Unpaged sign-in or connectivity is needed to sync the status, and stop.
   - If Unpaged explicitly confirms the canvas is not found or this account lacks access → save `"lost"` locally via `node "<plugin-root>/monitors/architecture.mjs" report "<top level>" <<'EOF'` (`{"documentId":"<documentId>","state":"lost","title":"<pointer title>","checkedAt":null,"commit":null,"behindSince":null}`), reply in one short sentence, and stop.

3. **Parse and save deterministically (`report-document`).**
   - If Antigravity saved `document_get`'s output to a file `<outputFile>`, run:
     `node "<plugin-root>/monitors/architecture.mjs" report-document "<top level>" "<outputFile>"`
     (retrying once with `BypassSandbox: true` if `~/.gemini/unpaged` hits `EACCES` or `EPERM`). Do not read or paginate through `<outputFile>` first.
   - If `document_get` returned inline JSON instead of a file path, pipe it via a quoted heredoc to `node "<plugin-root>/monitors/architecture.mjs" report-document "<top level>" <<'EOF' ... EOF` (or pass the 7-field verdict JSON including `legacyStyle` to `report "<top level>"`).

4. **Reply** in one short sentence with the synced status (or that the canvas has no architecture date note yet if `report-document` printed `no-date-note`), and include `[Unpaged](sidecar://unpaged/architecture/)` if the side panel is not already open.
