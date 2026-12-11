# Architecture document visual system & content design (Antigravity reference)

Apply this Warm Paper design system on every new architecture document (`create` and `redraw`) so the entire document reads in five seconds at 100% zoom, powers interactive hover focus across every diagram and flow, and stays visually clean over time.

## 1. Warm Paper palette & typography

- **Canvas:** set `backgroundColor: "#f6efe3"` on `rootNodeId` and every child canvas. Default size is **`1920×1080`** so every topology, flow, and model canvas reads whole at 100% zoom without scrolling. Only large structured reference tables (`Decisions`, `Access`, `Start here`) may expand vertically up to `1620px`.
- **Typography:**
  - `Outfit, sans-serif` (`fontWeight: 700`): canvas titles (`28`–`30` on root, `24`–`26` on children) and card titles (`16`–`18`).
  - `Inter, sans-serif`: uppercase eyebrows (`11`–`12`, `fontWeight: 700`), claim prose (`13`–`14`), file paths/metadata (`11`–`12`), tables (`13`), and bottom key/hints (`12`).
- **Three neutral surface tiers (~70% of canvas area):**
  - **Backdrop:** `#f6efe3`.
  - **Elevated cards & tables:** `#fffaf1` fill, `#ded0ba` `1px` border (`strokeWidth: 1`), `cornerRadius: 12`. Add an offset shadow `rectangle` (`+2, +4`, `fillColor: "#ddd0ba"`, `strokeColor: "#ddd0ba"`, `strokeWidth: 0`, `opacity: 0.65`, `cornerRadius: 12`) immediately before the card in creation order.
  - **Recessed zones, date-note pill, metadata & bottom dock:** `#efe6d6` fill, `#cbb99f` `1px` border (`strokeWidth: 1`).
- **Inks:** primary headings and table text `#3b2a1e`; body prose `#4a3a2d`; eyebrows, metadata, and grounding file paths `#786554`.
- **Strict Markdown & element safety rules:**
  - Every `rectangle` and basic shape (`ellipse`, `diamond`, `hexagon`, `triangle`, `block-arrow`) **must set both `fillColor` and `strokeColor`**, even shadow rectangles with `strokeWidth: 0`.
  - On `text` elements, `fillColor` is the **text colour** (there is no background fill).
  - **Never** use `#`/`##` Markdown headings inside `text` elements (they flatten to unbolded paragraphs) — style headings explicitly with `Outfit, sans-serif` + `fontSize` + `fontWeight: 700`.
  - **Never** use `uml-note` sticky notes, decorative emoji (which render black-and-white or tofu boxes in `node_picture`), or unescaped leading `2. ` lines (CommonMark renumbers ordered lists to `1.` — use `02` in outlined squares or `2\. `).

## 2. Four functional semantic roles (colorblind-safe with eyebrows)

Always pair colour cues with explicit uppercase C4 eyebrows (`Inter` `11` bold):

1. **Owned runtime / process (`[RUNTIME · <tech>]`):** `#fffaf1` elevated card + `#cbb99f` border.
2. **Data store / queue (`[STORE · <engine>]`):** `#f4f9f5` sage tint + `#c3decb` border + `4px` inset `#2f7d57` left bar (`strokeWidth: 0`, `strokeColor: "#2f7d57"`).
3. **External actor / third-party system (`[ACTOR]` / `[EXTERNAL]`):** `#efe6d6` recessed fill + `#b5a48e` border (never rely on dashed rectangle borders — `rectangle` supports solid borders only).
4. **System rules, constraints & failure exits:** `#fdf6ea` amber tint + `#e6cfa8` border + `4px` inset `#c26a1b` left bar (`#9a4e10` eyebrow ink). Use `#b91c1c` crimson left bar strictly for hard prohibitions or error/conflict exits in flows.
5. **Clickable navigation (Unpaged Blue):** `#1d4ed8` stroke (`strokeWidth: 2` primary portals; `#93b4f5` `strokeWidth: 1.5` secondary portals; `#e6effc` pill fill + `#1d4ed8` text for `Next →` buttons). **Every blue-bordered card opens a canvas; non-clickable system cards never wear blue borders.**

## 3. Home canvas (`Overview`) layout (`1920×1080`)

Lay out `Overview` with generous margins (`x: 60..1860`, `≥35%` open paper, `≥28px` between cards, `≥44px` between zones):

1. **Header (`y: 36..108`):**
   - Left: `<REPO> · ARCHITECTURE OVERVIEW` eyebrow + `Outfit` `28–30` bold title + concise one-line plain-English summary of what the product does.
   - Right (`x: 1320..1760`, leaving clear breathing room left of the top-right `Find` pill): recessed Warm Paper pill (`#efe6d6`, `#cbb99f` stroke `1`, `cornerRadius: 14`, ungrouped) holding the two verbatim date-note `text` elements (`**Checked:** YYYY-MM-DD` in `#3b2a1e` `18px`, and `compared at <sha> (base <sha>) on YYYY-MM-DD` in `#786554` `12px`).
2. **Separated System Map (`y: 128..640`, no blue borders here):**
   - Group components into **2–4 deployment/trust zones** (e.g. *Clients*, *Compute & Services*, *Data & External*), leaving **15–20% empty growth margin** inside each zone for future additions.
   - Cap macro-containers on Root at **5–9 cards** (hard max 12). Keep each card's prose to **≤2–3 crisp lines (≤25 words)** plus a muted grounding path/tech line where helpful.
   - Wire every runtime interaction with bound `connector` elements (`startElementId`, `endElementId`, facing edge anchors, `startMarker: "none"`, `endMarker: "arrow"` — or `endMarker: "none"` for undirected relations; solid `#8c7a66` for synchronous/direct calls, dashed `#a39382` for async/events/background jobs).
   - Label arrows with concise **`<verb> · <mechanism>`** (`≤18–20` chars, never vague `"uses"` or `"talks to"`), keeping `≥140px` gaps between connected boxes so labels never collide.
3. **Top System Rules strip (`y: 660..750`):**
   - Compact full-width Warm Amber callout showing **3–5 non-negotiable system invariants** (what must never be broken by an engineer or coding agent) with explicit enforcement (`Nx lint`, `Firestore rules`, `boundary script`, `CI gate` — never tests alone).
4. **Dedicated Clickable Portals strip (`y: 774..940`):**
   - **Strictly separate from the system map above** so blue borders mean navigation only and all `1`–`9` shortcut slots stay available for deep-dive canvases.
   - Create portal cards in **exact `1`–`9` reading order** (never exceed 9 links on one canvas). Leave the **top-right `48×48` corner** of every linked card completely empty for Unpaged's live numbered blue badge.
5. **Quiet bottom Key & Shortcuts dock (`y: 966..1038`, width `≤1640` or left/center aligned clear of the bottom-right zoom bar):**
   - Recessed bar (`#efe6d6`, `#cbb99f` stroke `1`, `cornerRadius: 10`, ungrouped) displaying a 1-line **Key** (`Runtime · Store · External · Solid = sync · Dashed = async · Blue = opens canvas`) and verified shortcuts (`1–9 jump · Cmd/Ctrl+O map · Cmd/Ctrl+F find · Cmd/Ctrl+Enter present`).

## 4. Adaptive 3-tier repo depth & child canvas archetypes

Adapt depth strictly to the repository's real complexity — never generate empty or boilerplate canvases, and keep **hard max depth = 2**:

- **Tier 1 — Small repo (CLI / library / single process; 1–4 parts):** **1–3 canvases total.** Root holds Purpose, Module/Pipeline Topology, Top Rules, and a compact Start-Here codemap. Spawn `Flow · …` or `Decisions` only if Root would crowd `1920×1080`.
- **Tier 2 — Standard full-stack app / service (4–8 runtime parts):** **5–7 Depth-1 canvases:** `Overview` + only the questions the code raises (`Flow · …`, `Model · Core concepts`, `Access · Who may do what`, `Decisions & invariants`, `Start here · Codemap`).
- **Tier 3 — Large monorepo / multi-runtime platform:** `Overview` stays at **≤8–9 macro-containers** and **≤9 ordered portals**. Use Depth-2 child canvases selectively (e.g. a `Flows` or major-subsystem portal opening individual `Flow · …` canvases, or a C4 Level-3 component zoom framed inside an `INSIDE: <CONTAINER>` zone with ghosted external neighbor pills). Never go to Depth 3.

**Child canvas archetypes:**
- **Flow canvas:** Use horizontal **swimlane columns** matching exact runtime part names from Root. Each step card (`28×28` outlined square `01`, `02`, ... beside the claim card, grouped together) sits in the executing column. **Wire consecutive steps with bound directional `connector`s** (plus dashed/amber/crimson failure, auth, or conflict exit branches!) so hover focus illuminates every flow canvas.
- **Model canvas:** Show core entities with **authoritative source of truth**, derived/cached stores, and ownership/deletion cascades, joined by bound connectors.
- **Access, Decisions & Start Here canvases:** Use Warm Paper `table` elements (`x: 60, width: 1800`, `backgroundColor: "#fffaf1"`, `borderColor: "#d6c7b0"`, `textColor: "#3b2a1e"`, `fontFamily: "Inter, sans-serif"`, `fontSize: 13`, `textAlign: "left"`, `verticalAlign: "top"`, explicit proportional `columnWidths`, `≤20` rows; put tables at the bottom of their column/canvas so future `table_append_row` calls never collide). Start Here lists **task-oriented reading paths** (`"To trace or change <flow/rule> → open <entry file / symbol>"`), never directory listings.

## 5. Grouping, navigation & visual QA workflow

- **Important MCP rule for child canvases:** `node_create_with_elements` does **not** support `"group"`. When building any child canvas that has multi-piece diagram cards or grouped walking pills:
  1. Call `node_create({ documentId, parentNodeId, title, content, backgroundColor: "#f6efe3", canvasWidth: 1920, canvasHeight: 1080 })` first.
  2. Call `batch_create_elements` on that node with `"group"` labels on multi-piece cards (backdrop zone + card + left accent bar + eyebrow + heading + body + path; clickable portals put `isLink` and `linkTarget` on the main card `rectangle`). Leave canvas titles, date notes, zone frames, column headers, and docks **ungrouped and unconnected**.
  3. Call a second `batch_create_elements` on that node for bound `connector` elements using the returned card `rectangle` IDs (`startMarker: "none"`, `endMarker: "arrow"` or `"none"`).
- **Document navigation metadata:** Set a plain-English 1–2 sentence `content` description on Root and every child node. Add grouped top-right walking pills (`1: Next → <next>` in `#e6effc`/`#1d4ed8`, `2: ← <prev>` or `← Overview` in `#efe6d6`/`#cbb99f`, keeping each pill's top-right `48×48` corner clear) on every child canvas.
- **Visual QA (mandatory):** Call `document_picture({ documentId })` (online canvases) and `node_picture({ documentId, nodeId })` on Root and every child canvas (passing `region` to inspect dense zones or arrow gaps). Verify: zero overlaps, zero clipped text, empty `48×48` corners on linked cards, clear margin left of Find and bottom-right zoom bar, visible arrowheads without unwanted start-circle dots, and readable `100%` framing. Fix issues and re-check at most twice per canvas.
