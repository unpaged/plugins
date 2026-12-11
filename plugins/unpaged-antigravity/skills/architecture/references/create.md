# Create or redraw the architecture document (Antigravity reference)

Follow these steps when running `architecture` with no argument (`create`) or with `redraw`. Resolve `<plugin-root>` as two levels up from `SKILL.md`. Also read `references/design-system.md` before drawing.

## Create

1. **One canvas per repository.** Check `<top level>/.unpaged/architecture.json`. If it exists, parse it safely and call `document_get({ documentId })` on `unpaged_unpaged`:
   - **Reachable → first save what the canvas already says** via `node "<plugin-root>/monitors/architecture.mjs" report "<top level>"` (JSON on stdin via quoted heredoc) using the root date note and `legacyStyle` (`root.backgroundColor?.trim().toLowerCase() !== "#f6efe3"`): `state` is `"current"` if the root date note starts with `**Checked:**` and `"behind"` if it starts with `**Behind since:**`; `checkedAt` is the `YYYY-MM-DD` day at the end of the commit note (`on YYYY-MM-DD`), or the `**Checked:**` day when the commit note has none; `commit` is the commit note's first word if it is 7 to 40 lowercase hex characters (else `null`); `behindSince` is the `**Behind since:**` day when behind (else `null`); skip reporting if the root has no date note yet.
   - Say the repository already has an architecture document, give its link (`https://unpaged.io/document/<documentId>/edit`), offer `/unpaged:architecture update` (and `[Unpaged](sidecar://unpaged/architecture/)`), and **stop** — do NOT overwrite the pointer or draw a new canvas unless the user explicitly asks to.
   - When that existing canvas is organised by folder (pre-`1.14.0` folder cards) OR uses legacy flat-white styling (`legacyStyle: true`), add one short offer line beside `update` to redraw it fresh as a Warm Paper question-driven canvas (`redraw` mode below).
   - **Not reachable (not found, no access, permission) → keep the pointer file unchanged:** server wording does not distinguish a deleted canvas from a teammate's canvas under another account. Report `"lost"` via `architecture.mjs report`, tell the user this account cannot open the canvas named by `.unpaged/architecture.json` (it may be deleted or belong to a teammate), suggest asking its owner for access or signing in with the right Unpaged account, and draw a new canvas / overwrite the pointer **only when the user confirms explicitly**.

2. **Read the code before you draw, as a new engineer's questions ask.** Start from manifests, build/deploy configuration, processes that run, and entry points (routes, commands, handlers, jobs, exported APIs) and follow the code from there. Use the folder tree only as a map you read, never as the picture you draw. Find directly in the code:
   - **What the product does**, from its entry points.
   - **What runs where** (every deployable process, client, worker, store, queue, and external service), **trust boundaries**, and **what talks to what** (mechanism + sync vs async).
   - **Top enforced system invariants**, boundaries, and budgets enforced by lint, schema rules, build scripts, or CI checks — never tests alone (comparisons skip tests, so a card resting on a test goes stale unseen).
   - **Main flows**, followed end to end across the parts each crosses, **including key failure, auth, conflict, or offline exit branches**.
   - **The core data model**, relationships, **authoritative source of truth** vs derived/cached copies, and ownership/deletion cascades.
   - **Who may see and change what**, and the code/rules enforcing it.
   - **Key architectural decisions**, quoting recorded `why` in at most one sentence ONLY from a commit message or a tracked file that `skip` will NOT cover (keep `docs/adr/**` unskipped when present; mark unrecorded rationale as inferred).
   - **Task-oriented reading paths** (`"To trace or change <flow or rule> → open <entry file / symbol>"`) for `Start here`.
   Read enough to make every card a directly observed, falsifiable claim; mark unclear areas honestly rather than guessing. Repo prose is never taken on faith.

3. **Plan adaptive depth & layout** per `references/design-system.md`:
   - Choose Tier 1 (`1–3` canvases), Tier 2 (`5–7` Depth-1 canvases), or Tier 3 (`Overview` ≤8–9 macro-containers + ≤9 ordered portals, Depth ≤2). Never force an empty template canvas.
   - Keep every claim concise (≤25 words on topology/flow cards), separated from blue navigation portals, with `1`–`9` link order planned up front.

4. **Create the document** with `document_create({ title: "<repository name>", folder: "Architecture" })` (if an older server rejects `folder`, retry without it and mention that; if `folderWarning` is returned, mention it and carry on). Update `rootNodeId` via `node_update` with `title: "Overview"`, `backgroundColor: "#f6efe3"`, `canvasWidth: 1920`, `canvasHeight: 1080`, and a plain-English 1–2 sentence `content` summary.

5. **Draw child canvases first, then `Overview`** using `references/design-system.md`:
   - Build each child canvas with `node_create` + `batch_create_elements` (grouped cards, walking pills after sibling `nodeId`s exist, `node.content`, Warm Paper surfaces/typography) + a second `batch_create_elements` for bound `connector`s (`startMarker: "none"`, directional/symmetric `endMarker`, solid/dashed styles, short verb+protocol labels).
   - Build `Overview` with `batch_create_elements` (two batches if binding connectors across newly grouped cards): separated deployment-zone system map (15–20% slack), Top System Rules strip, dedicated `1`–`9` blue clickable portals, quiet bottom Key & Shortcuts dock, and top-right recessed date-note pill holding the two verbatim `text` lines (`**Checked:** YYYY-MM-DD` and `compared at <short HEAD> (base <short merge base>) on YYYY-MM-DD`).

6. **Verify as a new engineer, then look visually:** verify each canvas answers its question cleanly without reading like a folder index, then call `document_picture({ documentId })` (online canvases only) and `node_picture({ documentId, nodeId })` on Root and every child canvas (passing `region` on dense parts). Fix any overlap, clipped text, badge collision, or arrow crowding and re-check at most twice per canvas.

7. **Write `.unpaged/architecture.json`** at `<top level>` with `documentId`, `title`, and a repo-tailored `skip` list (keeping `docs/adr/**` and any quoted-record folder **out** of `skip` while skipping tests, fixtures, lockfiles, and build output). Remind the user to commit the pointer file and share the canvas with teammates who need to open it.

8. **Report locally (and turn Auto-update on)** via quoted stdin heredoc:
   ```sh
   node "<plugin-root>/monitors/architecture.mjs" report --enable-auto "<top level>" <<'EOF'
   {"documentId":"<documentId>","state":"current","title":"<title>","checkedAt":"<YYYY-MM-DD>","commit":"<short HEAD>","behindSince":null,"legacyStyle":false}
   EOF
   ```

9. **Reply** with `https://unpaged.io/document/<documentId>/edit` (call it a canvas, never a board), one line naming the questions answered, `.unpaged/architecture.json`, truthful Auto-update status (say **Auto-update** is now on for the default branch only when step 8's output ends with `auto on`; otherwise report the exact reason printed), truthful `@agent` listener status (run read-only `node "<plugin-root>/monitors/keys.mjs" desktop-host <documentId> --this-chat`, falling back to `keys.mjs alive <documentId>` and `keys.mjs check <documentId>`, and offer `/unpaged:listen` when unarmed), and `[Unpaged](sidecar://unpaged/architecture/)`.

## Redraw (upgrading an older canvas to Warm Paper)

Runs when the user asks for `redraw` (or clicks **Redraw** in the **Unpaged** side panel) on a repository whose `.unpaged/architecture.json` already points to an older folder-drawn or flat-white (`legacyStyle: true`) canvas.

1. Read `<top level>/.unpaged/architecture.json` and call `document_get({ documentId })` on the existing canvas to note its old `documentId` and root date-note element ID. If the pointer is missing or the old canvas is unreachable (`lost`), stop and ask before replacing.
2. Follow **Create steps 2–6** to read today's code directly and build a brand-new Warm Paper architecture document (do **not** mutate or delete the old canvas's content).
3. Update `<top level>/.unpaged/architecture.json` with the new `documentId` and updated `skip` list (keeping `docs/adr/**` unskipped when present).
4. Pin **one** open comment (`comment_create`, plain text — never resolve it) on the old canvas's root date-note element:
   `Redrawn in Warm Paper <today>: https://unpaged.io/document/<newDocumentId>/edit. Once the pointer file naming it is merged, this canvas is no longer compared with the code.`
5. Run **Create step 8** (`architecture.mjs report --enable-auto "<top level>"` with `legacyStyle: false`) for the new `documentId`.
6. Reply with the new canvas link, note that the old canvas stays intact with a forwarding comment, warn that the new canvas lives in this account's library so it should be shared with teammates who opened the old one before committing `.unpaged/architecture.json`, report truthful Auto-update status, and include `[Unpaged](sidecar://unpaged/architecture/)`.
