// The architecture line, its pure part: what the pointer file, the date note,
// a verdict and shared Auto-update state mean, how the line reads in each
// state, and the prompts the plugin submits. Nothing here touches $:
// register.ts holds the hooks and the module's state, since the engine follows
// $ inside one file only.

import { isDocumentId } from '../monitors/listen-core.mjs'
import type { ArchitectureLight } from '../types'

export const boardUrlFor = (documentId: string) => `https://unpaged.io/document/${documentId}/edit`
export const text = (value: unknown) => (typeof value === 'string' ? value : '')

/** Where a repository names its architecture canvas, relative to the working folder. */
export const POINTER_PATH = '.unpaged/architecture.json'
/** The date note on the root canvas while the canvas is up to date: `**Checked:** YYYY-MM-DD`. */
export const CHECKED_PREFIX = '**Checked:**'
/** The date note while the canvas is behind: `**Behind since:** YYYY-MM-DD`. */
export const BEHIND_PREFIX = '**Behind since:**'
/** The small text beneath the date note: `compared at <commit> (base <merge base>) on YYYY-MM-DD`; the first word is the commit, the day comes last. */
export const COMMIT_PREFIX = 'compared at '
/** A canvas not compared for this long is red. */
export const STALE_AFTER_MS = 90 * 24 * 60 * 60 * 1000
export const BLINK_MS = 600
/** The prompt goes out once the press that started it has been answered. */
export const SUBMIT_DELAY_MS = 50
/** The verdict the mod stores on this machine, one entry per canvas. */
export const STORED = 'architecture:'
export const storedVerdictFor = (documentId: string) => `${STORED}${documentId}`
/** Per-canvas Auto-update opt-in and consent state kept in the plugin store (mirrored to ~/.unpaged/architecture/). */
export const STORED_AUTO = 'architecture-auto:'
export const storedAutoFor = (documentId: string) => `${STORED_AUTO}${documentId}`

export const STATES = ['current', 'behind', 'lost'] as const
export type VerdictState = (typeof STATES)[number]
export const isVerdictState = (value: unknown): value is VerdictState => (STATES as readonly unknown[]).includes(value)

/** What the pointer file says: the canvas id, checked, and a title for the line. Its address is never taken from the file: the line links by the id. */
export type Pointer = { documentId: string; title: string | null }

/** A git commit as the notes and the report name it: 7 to 40 lowercase hex characters, nothing else reaches a command. */
export const isCommit = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{7,40}$/.test(value)

/** What the last comparison found, as the command reported it and the mod keeps it on this machine. */
export type Verdict = {
  documentId: string
  state: VerdictState
  title: string | null
  /** YYYY-MM-DD, the day of the last comparison. */
  checkedAt: string | null
  commit: string | null
  /** Optional merge base with the default branch, from `(base <sha>)` on the canvas commit note. */
  mergeBase?: string | null
  /** YYYY-MM-DD, the day the canvas fell behind. */
  behindSince: string | null
  /** True when the root canvas uses pre-Warm-Paper styling. */
  legacyStyle?: boolean
  reportedAt: string
}

/** Local machine Auto-update preference & live shared lock snapshot for one canvas. */
export type AutoSnapshot = {
  autoUpdate: boolean
  autoConsented: boolean
  defaultBranch: string
  running: boolean
  owner: string | null
  stage: string | null
  attentionMessage: string | null
}

export const DEFAULT_AUTO: AutoSnapshot = {
  autoUpdate: false,
  autoConsented: false,
  defaultBranch: 'main',
  running: false,
  owner: null,
  stage: null,
  attentionMessage: null,
}

/** GitHub MCP PR merge tools that advance the default branch on remote. */
export const GITHUB_PR_MERGE_TOOL = /^mcp__[^_].*__(merge_pull_request|github_merge_pull_request)$/i

/** What the agent reads after the compare press: the comparison is the command's Compare section, run in its own turn. */
export const COMPARE_PROMPT =
  'The person pressed "compare" on the architecture line above the prompt (the unpaged plugin). Compare the repository\'s architecture document with the code now: invoke the skill unpaged:architecture with the arguments "compare" and follow its Compare section to the end: it runs the comparison in a separate helper with a clean slate, marks the canvas, never rewrites a card, and ends by reporting with architecture_report, which settles the blinking line above the prompt.'
export const UPDATE_PROMPT =
  'The person pressed "update" on the architecture line above the prompt (the unpaged plugin). Update the repository\'s architecture document now: invoke the skill unpaged:architecture with the arguments "update" and follow its Update section to the end; it ends by reporting with architecture_report, which settles the line.'
export const WARM_PAPER_BG = '#f6efe3'
export const isLegacyCanvasStyle = (root: { backgroundColor?: unknown } | null | undefined) =>
  !root || typeof root.backgroundColor !== 'string' || root.backgroundColor.trim().toLowerCase() !== WARM_PAPER_BG

export const CREATE_PROMPT =
  'The person pressed "create" on the architecture line above the prompt (the unpaged plugin). Create the repository\'s architecture document now: invoke the skill unpaged:architecture with no arguments and follow its Create section to the end. Where the pointer file already names a canvas, this press is not the yes that Create step 1 asks for before it draws a new canvas or overwrites the pointer: say what you found, and ask first.'
export const REDRAW_PROMPT =
  'The person asked to redraw the repository\'s architecture document in Warm Paper. Run the skill unpaged:architecture with the argument "redraw" and follow its Redraw section to the end; it ends with architecture_report, which settles the line.'

/** A `YYYY-MM-DD` value as given, else null. */
export const day = (value: unknown) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? value.trim() : null)

/** The day a `YYYY-MM-DD` note names, at midnight UTC, or null. */
export function dayMs(iso: string | null) {
  if (!day(iso)) return null
  const ms = Date.parse(`${iso}T00:00:00Z`)
  return Number.isNaN(ms) ? null : ms
}

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `3 Nov`, with the year when it is not this year. */
export function dayLabel(ms: number, now: number) {
  const d = new Date(ms)
  const label = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`
  return d.getUTCFullYear() === new Date(now).getUTCFullYear() ? label : `${label} ${d.getUTCFullYear()}`
}

export function parsePointer(raw: string): Pointer | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object' || !isDocumentId(parsed.documentId)) return null
    return { documentId: String(parsed.documentId), title: text(parsed.title) || null }
  } catch {
    return null
  }
}

/**
 * The date note and the commit note on a canvas's root, from a document_get
 * answer: the verdict the last comparison left on the canvas, or null when the
 * root carries no date note (a canvas the command did not draw).
 */
export function verdictFromDocument(documentId: string, value: unknown, reportedAt: string): Verdict | null {
  let doc: { title?: unknown; rootNodeId?: unknown; nodes?: unknown }
  try {
    doc = (typeof value === 'string' ? JSON.parse(value) : value) as typeof doc
  } catch {
    return null
  }
  if (!doc || typeof doc !== 'object') return null
  type Node = { id?: unknown; parentId?: unknown; backgroundColor?: unknown; elements?: Array<{ properties?: { text?: unknown } }> }
  const nodes = (Array.isArray(doc.nodes) ? doc.nodes : []) as Node[]
  const root = nodes.find(n => n.id === doc.rootNodeId) ?? nodes.find(n => !n.parentId) ?? nodes[0]
  if (!root) return null
  let state: VerdictState | null = null
  let noteDay: string | null = null
  let commitDay: string | null = null
  let behindSince: string | null = null
  let commit: string | null = null
  let mergeBase: string | null = null
  for (const element of Array.isArray(root.elements) ? root.elements : []) {
    const content = text(element?.properties?.text).trim()
    if (content.startsWith(CHECKED_PREFIX)) {
      if (state !== 'behind') state = 'current'
      noteDay = day(content.slice(CHECKED_PREFIX.length)) ?? noteDay
    } else if (content.startsWith(BEHIND_PREFIX)) {
      state = 'behind'
      behindSince = day(content.slice(BEHIND_PREFIX.length))
    } else if (content.startsWith(COMMIT_PREFIX)) {
      // `compared at <commit> (base <merge base>) on <day>`: commit and optional merge base only in their shape, day at the end.
      const rest = content.slice(COMMIT_PREFIX.length).trim()
      const sha = rest.split(/\s+/)[0]
      commit = isCommit(sha) ? sha : null
      const baseMatch = rest.match(/\(base\s+([0-9a-f]{7,40})\)/)
      mergeBase = isCommit(baseMatch?.[1]) ? baseMatch[1] : null
      commitDay = day(rest.match(/\bon\s+(\d{4}-\d{2}-\d{2})\s*$/)?.[1])
    }
  }
  if (!state) return null
  // The commit note's day is the last comparison's, whatever the order of the notes; a canvas behind has no other.
  return {
    documentId,
    state,
    title: text(doc.title) || null,
    checkedAt: commitDay ?? noteDay,
    commit,
    ...(mergeBase ? { mergeBase } : {}),
    behindSince,
    legacyStyle: isLegacyCanvasStyle(root),
    reportedAt,
  }
}

export function lightFrom(found: Pointer, known: Verdict | null, auto: AutoSnapshot = DEFAULT_AUTO): ArchitectureLight {
  const baseState = known ? known.state : 'unknown'
  const state: ArchitectureLight['state'] = auto.running
    ? 'comparing'
    : auto.attentionMessage
      ? 'attention'
      : baseState
  return {
    documentId: found.documentId,
    title: known?.title || found.title || found.documentId,
    boardUrl: boardUrlFor(found.documentId),
    state,
    checkedAt: dayMs(known?.checkedAt ?? null),
    commit: known?.commit ?? null,
    behindSince: dayMs(known?.behindSince ?? null),
    source: auto.running ? 'auto' : null,
    on: true,
    autoUpdate: auto.autoUpdate,
    autoConsented: auto.autoConsented,
    defaultBranch: auto.defaultBranch || 'main',
    autoOwner: auto.running ? auto.owner : null,
    autoStage: auto.running ? auto.stage : null,
    attentionMessage: auto.attentionMessage,
    legacyStyle: known?.legacyStyle === true,
  }
}

export const NONE: ArchitectureLight = {
  documentId: null,
  title: null,
  boardUrl: null,
  state: 'none',
  checkedAt: null,
  commit: null,
  behindSince: null,
  source: null,
  on: true,
  autoUpdate: false,
  autoConsented: false,
  defaultBranch: 'main',
  autoOwner: null,
  autoStage: null,
  attentionMessage: null,
  legacyStyle: false,
}

export function describeLight(l: ArchitectureLight, now: number) {
  const shown = shownState(l, now)
  if (shown === 'none') return 'no architecture document yet'
  if (shown === 'comparing') {
    if (l.source === 'auto') {
      const branch = l.defaultBranch || 'main'
      const verb = l.autoStage === 'stage2' ? 'updating' : 'checking'
      return `${verb} ${branch} in background`
    }
    return l.source === 'update' ? 'updating the canvas' : 'comparing with the code'
  }
  if (shown === 'attention') {
    return l.attentionMessage || 'sign in to Unpaged to resume auto-update'
  }
  if (shown === 'lost') return 'canvas deleted or unreachable'
  const autoTag = l.autoUpdate ? ' · auto on' : ' · auto off'
  if (shown === 'unknown') return `not compared from this machine yet${autoTag}`
  if (shown === 'stale') return `not compared since ${l.checkedAt === null ? 'an unknown day' : dayLabel(l.checkedAt, now)}${autoTag}`
  if (shown === 'behind') return `behind since ${l.behindSince === null ? 'an unknown day' : dayLabel(l.behindSince, now)}${autoTag}`
  const base = l.checkedAt === null ? 'up to date when last compared' : `checked ${dayLabel(l.checkedAt, now)}`
  return `${base}${autoTag}`
}

/** The state the line draws: `stale` (red) for a canvas not compared for three months, else the state as it is. */
export function shownState(l: ArchitectureLight, now: number) {
  if (l.state === 'comparing' || l.state === 'attention' || l.state === 'lost' || l.state === 'none') {
    return l.state
  }
  const stale = (l.state === 'current' || l.state === 'behind') && l.checkedAt !== null && now - l.checkedAt > STALE_AFTER_MS
  return stale ? 'stale' : l.state
}

export function lightColor(shown: ReturnType<typeof shownState>) {
  if (shown === 'current') return 'green'
  if (shown === 'behind' || shown === 'comparing') return 'yellow'
  if (shown === 'lost' || shown === 'stale' || shown === 'attention') return 'red'
  return 'gray'
}
