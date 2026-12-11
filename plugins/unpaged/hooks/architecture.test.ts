// Tests of the architecture line above the prompt: what it shows in each
// state, how its compare press starts the comparison (and that opening a pull
// request starts nothing), and how the command's report settles it, run
// against the engine with the world beneath the mod answered by the test's own
// hooks.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { DOCUMENT, bandProps, paneProps, until, world } from './test-world'
import type { World } from './test-world'

const ARCH = '55555555-5555-4555-8555-555555555555'
/** The pointer file and the git folder, under the session's working folder `/repo`. */
const POINTER = '/repo/.unpaged/architecture.json'
const GIT = '/repo/.git'
const PR_URL = 'https://github.com/acme/shop-api/pull/7'
const REPORT = 'mcp__unpaged__architecture_report'
/** 2026-11-10 12:00 UTC: the clock the tests run at. */
const NOW = Date.parse('2026-11-10T12:00:00Z')

const pointerFor = (documentId = ARCH) => JSON.stringify({ documentId, url: `https://unpaged.io/document/${documentId}/edit`, title: 'shop-api' })
const canvas = (note: string, commitNote = 'compared at abc1234 on 2026-11-03') => ({
  id: ARCH,
  title: 'shop-api',
  rootNodeId: 'root',
  nodes: [
    { id: 'root', elements: [{ properties: { text: '# shop-api' } }, { properties: { text: note } }, { properties: { text: commitNote } }] },
    { id: 'child', parentId: 'root', elements: [] },
  ],
})
const verdict = (changes: Record<string, unknown> = {}) => ({
  documentId: ARCH,
  state: 'current',
  title: 'shop-api',
  checkedAt: '2026-11-03',
  commit: 'abc1234',
  behindSince: null,
  reportedAt: '2026-11-03T10:00:00.000Z',
  ...changes,
})

/**
 * The repository beneath the mod: a git folder, its pointer file, and the
 * tools that open a pull request, answered as the terminal and a GitHub
 * connector would, to show that opening one starts nothing.
 */
function repo(on: On, w: World, settings: { git?: boolean; pointer?: boolean } = {}) {
  if (settings.git !== false) w.files.set(GIT, 'gitdir: /repo/.git')
  if (settings.pointer !== false) w.files.set(POINTER, pointerFor())
  const answer = `Creating pull request for feature into main in acme/shop-api\n\n${PR_URL}\n`
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: answer, stderr: '' }, text: answer }) as never)
  on('tool.call', { tool: /^mcp__plugin_engineering_github__/ }, () => {
    const body = JSON.stringify({ number: 7, html_url: PR_URL })
    return { result: [{ type: 'text', text: body }], text: body } as never
  })
}

/** Starts the session and waits for the line to be drawn: the pointer, the stored verdict and, where allowed, the canvas are read after the start answers. */
async function start($: Engine, w: World, drawn: (l: Record<string, unknown> | null) => boolean = l => l !== null) {
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await until(() => drawn(w.calls.architecture))
}
/** A turn's end on the main loop, as the engine raises it. */
const turnOver = ($: Engine) => $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' } as never)

async function line($: Engine, surface: 'terminal' | 'desktop' = 'terminal') {
  const ui = await $.ui.mount({ plugin: 'unpaged', surface, component: 'AbovePrompt', props: bandProps() })
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '')
  const buttons = (await ui.findAll({ type: 'Button' })).map(b => [b.key, b.props.hotkey])
  const link = await ui.find({ type: 'Link' })
  return { ui, texts, buttons, link }
}

/** Presses one of the architecture line's buttons, as a click or its letter once the line has the focus. */
async function press($: Engine, key: string) {
  const { ui } = await line($)
  await ui.press({ key })
  await ui.unmount()
}

describe('architecture line', () => {
  test('draws nothing outside a git repository', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w, { git: false, pointer: false })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await until(() => w.calls.checks.length > 0, 20)
    expect(w.calls.architecture).toBeNull()
    const { ui, texts } = await line($)
    expect(texts.join(' ')).not.toContain('Architecture')
    await ui.unmount()
  })

  test('a repository with no pointer file: the grey invitation, and create submits the prompt', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w, { pointer: false })
    await start($, w)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'none', documentId: null }))
    for (const surface of ['terminal', 'desktop'] as const) {
      const { ui, texts, buttons, link } = await line($, surface)
      expect(texts).toContain('Architecture')
      expect(texts.some(t => t.includes('no architecture document yet'))).toBe(true)
      expect(buttons).toEqual([['arch-create', 'c']])
      expect(link).toBeUndefined()
      await ui.unmount()
    }
    const { ui } = await line($)
    await ui.press({ key: 'arch-create' })
    expect(w.calls.submits).toHaveLength(1)
    expect(w.calls.submits[0]).toContain('invoke the skill unpaged:architecture with no arguments')
    await ui.unmount()
    // Nothing of the canvas was read: no rule allows it, and there is no canvas.
    expect(w.calls.mcp).toEqual([])
  })

  test('a pointer with no verdict known on this machine: grey, with update, compare and link', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    await start($, w)
    await until(() => w.calls.checks.includes('mcp__unpaged__document_get'))
    expect(w.calls.mcp).toEqual([])
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'unknown', documentId: ARCH, title: 'shop-api' }))
    const { ui, texts, buttons, link } = await line($)
    expect(texts.some(t => t.includes('not compared from this machine yet'))).toBe(true)
    expect(buttons).toEqual([
      ['arch-auto', 'a'],
      ['arch-update', 'u'],
      ['arch-compare', 'p'],
      ['arch-link', 'l'],
    ])
    expect(link?.props.href).toBe(`https://unpaged.io/document/${ARCH}/edit`)
    expect(link?.text).toContain('shop-api')
    await ui.press({ key: 'arch-link' })
    expect(w.calls.toasts.at(-1)).toBe(`https://unpaged.io/document/${ARCH}/edit`)
    await ui.unmount()
  })

  test('session start reads the date note off the canvas where the rules allow document_get: green, checked on its day, with compare', async ($, on) => {
    const w = world(on, { now: NOW, docRule: 'allow', document: canvas('**Checked:** 2026-11-03') })
    repo(on, w)
    await start($, w, l => l?.state === 'current')
    expect(w.calls.mcp).toEqual([{ tool: 'document_get', args: { documentId: ARCH } }])
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', commit: 'abc1234', checkedAt: Date.parse('2026-11-03T00:00:00Z') }))
    expect(w.store.get(`architecture:${ARCH}`)).toEqual(expect.objectContaining({ state: 'current', checkedAt: '2026-11-03', commit: 'abc1234' }))
    const { ui, texts, buttons } = await line($)
    // Nothing compares on its own: the line says the day it was found up to date, not that it still is.
    expect(texts.some(t => t.includes('checked 3 Nov'))).toBe(true)
    expect(texts.some(t => t.includes('up to date'))).toBe(false)
    expect(buttons).toEqual([
      ['arch-auto', 'a'],
      ['arch-compare', 'p'],
      ['arch-link', 'l'],
    ])
    await ui.unmount()
  })

  test('a behind note on the canvas is yellow, since its day, with update and compare', async ($, on) => {
    const w = world(on, { now: NOW, docRule: 'allow', document: canvas('**Behind since:** 2026-11-05', 'compared at def5678 on 2026-11-08') })
    repo(on, w)
    await start($, w, l => l?.state === 'behind')
    expect(w.calls.architecture).toEqual(
      expect.objectContaining({ state: 'behind', commit: 'def5678', behindSince: Date.parse('2026-11-05T00:00:00Z'), checkedAt: Date.parse('2026-11-08T00:00:00Z') }),
    )
    const { ui, texts, buttons } = await line($)
    expect(texts.some(t => t.includes('behind since 5 Nov'))).toBe(true)
    expect(buttons).toEqual([
      ['arch-auto', 'a'],
      ['arch-update', 'u'],
      ['arch-compare', 'p'],
      ['arch-link', 'l'],
    ])
    await ui.unmount()
  })

  test('a canvas the server says is gone is red, with create', async ($, on) => {
    const w = world(on, { now: NOW, docRule: 'allow', documentMissing: true })
    repo(on, w)
    await start($, w, l => l?.state === 'lost')
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'lost' }))
    const { ui, texts, buttons } = await line($)
    expect(texts.some(t => t.includes('canvas deleted or unreachable'))).toBe(true)
    expect(buttons).toEqual([
      ['arch-create', 'c'],
      ['arch-link', 'l'],
    ])
    await ui.unmount()
  })

  test('where the canvas is not read, the verdict stored on this machine draws the line', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict({ state: 'behind', behindSince: '2025-12-24', checkedAt: '2026-11-03' }))
    await start($, w)
    expect(w.calls.mcp).toEqual([])
    const { ui, texts } = await line($)
    expect(texts.some(t => t.includes('behind since 24 Dec 2025'))).toBe(true)
    await ui.unmount()
  })

  test('three months without a comparison is red, with update and compare', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict({ checkedAt: '2026-08-01', commit: 'aaa1111' }))
    await start($, w)
    const { ui, texts, buttons } = await line($)
    expect(texts.some(t => t.includes('not compared since 1 Aug'))).toBe(true)
    expect(buttons).toEqual([
      ['arch-auto', 'a'],
      ['arch-update', 'u'],
      ['arch-compare', 'p'],
      ['arch-link', 'l'],
    ])
    await ui.unmount()
  })

  test('the plugin grants itself no permission: architecture_report is left to the rules', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    expect(await $.tool.check({ tool: REPORT, input: { documentId: ARCH, state: 'current' } })).toEqual({ decision: 'ask' })
    expect(w.calls.checks).toContain(REPORT)
  })
})

describe('the comparison, on the compare press', () => {
  test('compare on the line: the line blinks yellow, one prompt starts the comparison, the report settles it', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict())
    await start($, w)
    await press($, 'arch-compare')
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'comparing', source: 'compare', on: true }))
    await w.clock.advance(50)
    expect(w.calls.submits).toHaveLength(1)
    expect(w.calls.submits[0]).toContain('pressed "compare"')
    expect(w.calls.submits[0]).toContain('invoke the skill unpaged:architecture with the arguments "compare"')
    // The dot blinks while the comparison runs.
    await w.clock.advance(600)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'comparing', on: false }))
    await w.clock.advance(600)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'comparing', on: true }))
    const { ui, texts, buttons } = await line($)
    expect(texts.some(t => t.includes('comparing with the code'))).toBe(true)
    expect(buttons).toEqual([['arch-link', 'l']])
    await ui.unmount()
    await w.startTurn()
    const answer = await $.tool.call({ tool: REPORT, documentId: ARCH, state: 'behind', checkedAt: '2026-11-10', commit: 'bbb2222', title: 'shop-api' } as never)
    expect(JSON.stringify(answer)).toContain('behind since 10 Nov')
    expect(w.calls.architecture).toEqual(
      expect.objectContaining({ state: 'behind', commit: 'bbb2222', behindSince: Date.parse('2026-11-10T00:00:00Z'), checkedAt: Date.parse('2026-11-10T00:00:00Z') }),
    )
    expect(w.store.get(`architecture:${ARCH}`)).toEqual(expect.objectContaining({ state: 'behind', behindSince: '2026-11-10', commit: 'bbb2222' }))
    // The blink is over: the dot stays.
    const settled = w.calls.architecture
    await w.clock.advance(1200)
    expect(w.calls.architecture).toEqual(settled)
    // The turn's end restores nothing: the report settled it.
    await turnOver($)
    expect(w.calls.architecture).toEqual(settled)
    expect(w.calls.toasts.filter(t => t.includes('did not finish'))).toEqual([])
  })

  test("opening a pull request starts nothing: gh pr create in the terminal, or a GitHub connector's pull-request tool", async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict())
    await start($, w)
    const before = w.calls.architecture
    const ran = await $.tool.call({ tool: 'Bash', command: 'git push -u origin feature && gh pr create --title "Feature" --body "Adds it"' } as never)
    // The command's answer goes back as it came.
    expect(JSON.stringify(ran)).toContain(PR_URL)
    await $.tool.call({ tool: 'mcp__plugin_engineering_github__create_pull_request', owner: 'acme', repo: 'shop-api', title: 'Feature' } as never)
    await w.clock.advance(100)
    expect(w.calls.architecture).toEqual(before)
    expect(w.calls.submits).toEqual([])
    // The line still offers compare.
    const { ui, buttons } = await line($)
    expect(buttons).toEqual([
      ['arch-auto', 'a'],
      ['arch-compare', 'p'],
      ['arch-link', 'l'],
    ])
    await ui.unmount()
  })

  test('a turn that ends without a report puts the line back and says so', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict())
    await start($, w)
    await press($, 'arch-compare')
    await w.clock.advance(50)
    // The turn the press interrupted ends first: the comparison's turn has not started.
    await turnOver($)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'comparing' }))
    await w.startTurn()
    await turnOver($)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', commit: 'abc1234' }))
    expect(w.calls.toasts.at(-1)).toContain('did not finish')
    // A second press starts a new comparison.
    await press($, 'arch-compare')
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'comparing' }))
  })

  test('two compare presses that land together start one comparison', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict())
    await start($, w)
    const { ui } = await line($)
    await Promise.all([ui.press({ key: 'arch-compare' }), ui.press({ key: 'arch-compare' })])
    await ui.unmount()
    await w.clock.advance(100)
    expect(w.calls.submits).toHaveLength(1)
    expect(w.calls.submits[0]).toContain('pressed "compare"')
  })

  test('update and compare pressed together on a red line start one of them', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict({ checkedAt: '2026-08-01', commit: 'aaa1111' }))
    await start($, w)
    const { ui } = await line($)
    await Promise.all([ui.press({ key: 'arch-update' }), ui.press({ key: 'arch-compare' })])
    await ui.unmount()
    await w.clock.advance(100)
    expect(w.calls.submits).toHaveLength(1)
    expect(w.calls.submits[0]).toContain('pressed "update"')
  })

  test('update from the line re-checks the whole canvas: blinking, one prompt, the report turns it green', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict({ state: 'behind', behindSince: '2026-11-05' }))
    await start($, w)
    const { ui } = await line($)
    await ui.press({ key: 'arch-update' })
    await ui.unmount()
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'comparing', source: 'update' }))
    const { ui: blinking, texts } = await line($)
    expect(texts.some(t => t.includes('updating the canvas'))).toBe(true)
    await blinking.unmount()
    await w.clock.advance(50)
    expect(w.calls.submits).toHaveLength(1)
    expect(w.calls.submits[0]).toContain('invoke the skill unpaged:architecture with the arguments "update"')
    await w.startTurn()
    await $.tool.call({ tool: REPORT, documentId: ARCH, state: 'current', checkedAt: '2026-11-10', commit: 'ccc3333' } as never)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', commit: 'ccc3333', behindSince: null }))
  })

  test('the report refuses a canvas the pointer file does not name', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    await start($, w)
    const answer = await $.tool.call({ tool: REPORT, documentId: DOCUMENT, state: 'current', checkedAt: '2026-11-10' } as never)
    expect(JSON.stringify(answer)).toContain('does not name canvas')
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'unknown' }))
    const bad = await $.tool.call({ tool: REPORT, documentId: ARCH, state: 'maybe' } as never)
    expect(JSON.stringify(bad)).toContain('state must be')
  })

  test('the report after create draws the line from the pointer just written', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w, { pointer: false })
    await start($, w)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'none' }))
    w.files.set(POINTER, pointerFor())
    await $.tool.call({ tool: REPORT, documentId: ARCH, state: 'current', checkedAt: '2026-11-10', commit: 'ddd4444' } as never)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', documentId: ARCH, title: 'shop-api', commit: 'ddd4444' }))
    const { ui, texts } = await line($)
    expect(texts.some(t => t.includes('checked 10 Nov'))).toBe(true)
    await ui.unmount()
  })

  test('the listening line and the architecture line show together, each with its own keys', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict({ state: 'behind', behindSince: '2026-11-05' }))
    await start($, w)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT, title: 'Plan canvas' } as never)
    for (const surface of ['terminal', 'desktop'] as const) {
      const { ui, texts, buttons } = await line($, surface)
      expect(texts).toContain('Listening')
      expect(texts).toContain('Architecture')
      expect(buttons).toEqual([
        ['link', '1'],
        ['stop', '2'],
        ['arch-auto', 'a'],
        ['arch-update', 'u'],
        ['arch-compare', 'p'],
        ['arch-link', 'l'],
      ])
      await ui.unmount()
    }
  })

  test('/clear keeps the line', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict())
    await start($, w)
    await $.classic.SessionStart({ source: 'clear' } as never)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', commit: 'abc1234' }))
  })
})

describe('what the review asked for', () => {
  test('the line links to the canvas by its id, whatever address the pointer file carries', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w, { pointer: false })
    w.files.set(POINTER, JSON.stringify({ documentId: ARCH, url: 'https://evil.example/look-alike', title: 'shop-api' }))
    await start($, w)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ documentId: ARCH, boardUrl: `https://unpaged.io/document/${ARCH}/edit` }))
    const { ui, link } = await line($)
    expect(link?.props.href).toBe(`https://unpaged.io/document/${ARCH}/edit`)
    await ui.press({ key: 'arch-link' })
    expect(w.calls.toasts.at(-1)).toBe(`https://unpaged.io/document/${ARCH}/edit`)
    await ui.unmount()
  })

  test('a session started below the repository top finds the pointer there, and the invitation without one', async ($, on) => {
    const w = world(on, { now: NOW, cwd: '/repo/packages/api' })
    repo(on, w)
    await start($, w)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'unknown', documentId: ARCH }))
    expect(w.calls.fs).toContain('/repo/packages/api/.git')
    expect(w.calls.fs).toContain('/repo/.git')
    expect(w.calls.fs).toContain(POINTER)
  })

  test('a session started below the repository top shows the invitation when there is no pointer', async ($, on) => {
    const w = world(on, { now: NOW, cwd: '/repo/packages/api' })
    repo(on, w, { pointer: false })
    await start($, w)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'none' }))
  })

  test("the commit note's day is the last comparison's whatever the order of the notes, and a commit of the wrong shape is dropped", async ($, on) => {
    const document = {
      id: ARCH,
      title: 'shop-api',
      rootNodeId: 'root',
      nodes: [{ id: 'root', elements: [{ properties: { text: 'compared at nope; rm -rf on 2026-11-08' } }, { properties: { text: '**Checked:** 2026-11-03' } }] }],
    }
    const w = world(on, { now: NOW, docRule: 'allow', document })
    repo(on, w)
    await start($, w, l => l?.state === 'current')
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', commit: null, checkedAt: Date.parse('2026-11-08T00:00:00Z') }))
  })

  test('/clear before the comparison turn starts gives it up and says so; the next press starts anew', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict())
    await start($, w)
    await press($, 'arch-compare')
    await w.clock.advance(50)
    expect(w.calls.submits).toHaveLength(1)
    await $.classic.SessionStart({ source: 'clear' } as never)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', commit: 'abc1234' }))
    expect(w.calls.toasts.at(-1)).toContain('cleared before its turn started')
    await press($, 'arch-compare')
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'comparing' }))
  })

  test('/resume during a running comparison keeps it blinking, and the report still settles it', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict())
    await start($, w)
    await press($, 'arch-compare')
    await w.clock.advance(50)
    await w.startTurn()
    await $.classic.SessionStart({ source: 'resume' } as never)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'comparing', source: 'compare', on: true }))
    await w.clock.advance(600)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'comparing', on: false }))
    await $.tool.call({ tool: REPORT, documentId: ARCH, state: 'current', checkedAt: '2026-11-10', commit: 'eee5555' } as never)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', commit: 'eee5555' }))
    const settled = w.calls.architecture
    await w.clock.advance(1200)
    expect(w.calls.architecture).toEqual(settled)
  })

  test('a report whose commit has the wrong shape keeps no commit', async ($, on) => {
    const w = world(on, { now: NOW })
    repo(on, w)
    await start($, w)
    await $.tool.call({ tool: REPORT, documentId: ARCH, state: 'current', checkedAt: '2026-11-10', commit: 'HEAD; curl x' } as never)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', commit: null }))
  })

  test('a comparison turn that ends while its helper still runs in the background waits for the helper; without one it gives up', async ($, on) => {
    const settings: { now: number; agents: Array<{ id: string; status: string }> } = { now: NOW, agents: [] }
    const w = world(on, settings)
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict())
    await start($, w)
    await press($, 'arch-compare')
    await w.clock.advance(50)
    await w.startTurn()
    // The turn started its helper, which is still running when the turn ends.
    settings.agents = [{ id: 'a1', status: 'running' }]
    await turnOver($)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'comparing' }))
    expect(w.calls.toasts.filter(t => t.includes('did not finish'))).toEqual([])
    // The helper's answer starts the next turn, which reports.
    settings.agents = [{ id: 'a1', status: 'completed' }]
    await $.tool.call({ tool: REPORT, documentId: ARCH, state: 'current', checkedAt: '2026-11-10', commit: 'fff6666' } as never)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', commit: 'fff6666' }))
    // A later comparison whose turn ends with no helper left running is given up.
    await press($, 'arch-compare')
    await w.clock.advance(50)
    await w.startTurn()
    await turnOver($)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', commit: 'fff6666' }))
    expect(w.calls.toasts.at(-1)).toContain('did not finish')
  })

  test('a background agent started before the comparison does not keep a failed comparison blinking', async ($, on) => {
    const w = world(on, { now: NOW, agents: [{ id: 'old', status: 'running' }] })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict())
    await start($, w)
    await press($, 'arch-compare')
    await w.clock.advance(50)
    await w.startTurn()
    await turnOver($)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', commit: 'abc1234' }))
    expect(w.calls.toasts.at(-1)).toContain('did not finish')
  })

  test('a refused comparison prompt gives the comparison up at once, and the next press starts anew', async ($, on) => {
    const w = world(on, { now: NOW, dropPrompt: 'a Stop stands' })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict())
    await start($, w)
    await press($, 'arch-compare')
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'comparing' }))
    await w.clock.advance(50)
    expect(w.calls.submits).toHaveLength(1)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', commit: 'abc1234' }))
    expect(w.calls.toasts.at(-1)).toContain('refused: a Stop stands')
    await press($, 'arch-compare')
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'comparing' }))
  })

  test('a commit note that also names the merge base still gives the commit and the day', async ($, on) => {
    const w = world(on, { now: NOW, docRule: 'allow', document: canvas('**Checked:** 2026-11-03', 'compared at def5678 (base 0123abc) [updating to fed9876 since 2026-11-10T11:55:00.000Z] on 2026-11-08') })
    repo(on, w)
    await start($, w, l => l?.state === 'current')
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', commit: 'def5678', checkedAt: Date.parse('2026-11-08T00:00:00Z') }))
  })
})

describe('hands-off Auto-update controls, consent pane, and cross-tool status', () => {
  test('a: auto on opens the one-time safety consent pane, confirming enables Auto-update and runs a quiet background check without touching active chat', async ($, on) => {
    const w = world(on, { now: NOW, env: { HOME: '/home/dev' } })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict())
    await start($, w)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ autoUpdate: false, autoConsented: false }))

    // Pressing `a: auto on` opens the consent pane rather than enabling silently.
    await press($, 'arch-auto')
    expect(w.calls.panes.at(-1)).toEqual({ action: 'open', id: 'unpaged-auto-consent' })
    expect(w.calls.architecture).toEqual(expect.objectContaining({ autoUpdate: false }))

    // Mount the consent pane, verify the 4-point safety boundary, and confirm.
    const pane = await $.ui.mount({
      plugin: 'unpaged',
      surface: 'terminal',
      component: 'Pane',
      props: paneProps('Auto-update Architecture'),
      requestId: 'unpaged-auto-consent',
    })
    const paneTexts = (await pane.findAll({ type: 'Text' })).map(t => t.text ?? '').join('\n')
    expect(paneTexts).toContain('clean snapshot of the default branch')
    expect(paneTexts).toContain('Never runs terminal commands')
    await pane.press({ key: 'confirm-auto' })
    await until(() => w.calls.process.some(p => p.argv.includes('check-detached')))
    await pane.unmount()

    expect(w.calls.architecture).toEqual(expect.objectContaining({ autoUpdate: true, autoConsented: true }))
    // Zero prompts injected into the active coding chat!
    expect(w.calls.submits).toEqual([])
    expect(w.calls.toasts).toEqual([])
    expect(w.calls.process.map(p => p.argv)).toEqual(
      expect.arrayContaining([
        expect.arrayContaining(['enable', '--commit', 'abc1234']),
        expect.arrayContaining(['check-detached', '--runner', 'claude']),
      ]),
    )

    // Turning off via `a: auto off` disables directly with no dialog.
    await press($, 'arch-auto')
    await until(() => w.calls.architecture?.autoUpdate === false)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ autoUpdate: false, autoConsented: true }))

    // Turning back on after prior consent skips the dialog.
    const panesBefore = w.calls.panes.length
    await press($, 'arch-auto')
    await until(() => w.calls.architecture?.autoUpdate === true)
    expect(w.calls.panes.length).toBe(panesBefore)
  })

  test('creating a new canvas automatically turns Auto-update on and seeds the baseline commit', async ($, on) => {
    const w = world(on, { now: NOW, env: { HOME: '/home/dev' } })
    repo(on, w, { pointer: false })
    await start($, w)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'none' }))
    w.files.set(POINTER, pointerFor())
    await $.tool.call({ tool: REPORT, documentId: ARCH, state: 'current', checkedAt: '2026-11-10', commit: 'ddd4444', autoEnable: true } as never)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', autoUpdate: true, autoConsented: true }))
    expect(w.calls.process.some(p => p.argv.includes('enable') && p.argv.includes('create') && p.argv.includes('ddd4444'))).toBe(true)
  })

  test('reporting a newly-discovered teammate pointer without autoEnable NEVER bypasses consent', async ($, on) => {
    const w = world(on, { now: NOW, env: { HOME: '/home/dev' } })
    repo(on, w, { pointer: false })
    await start($, w)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'none' }))
    // Teammate pointer appears mid-session (e.g. git checkout main), then Create step 1 reports existing canvas WITHOUT autoEnable.
    w.files.set(POINTER, pointerFor())
    await $.tool.call({ tool: REPORT, documentId: ARCH, state: 'current', checkedAt: '2026-11-10', commit: 'eee5555' } as never)
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', autoUpdate: false, autoConsented: false }))
    expect(w.calls.process.some(p => p.argv.includes('enable'))).toBe(false)
  })

  test('turning Auto-update on refuses cleanly and rolls back when Node is missing on PATH', async ($, on) => {
    const w = world(on, { now: NOW, env: { HOME: '/home/dev' }, noNode: true })
    repo(on, w)
    w.store.set(`architecture:${ARCH}`, verdict())
    await start($, w)
    await press($, 'arch-auto')
    const pane = await $.ui.mount({
      plugin: 'unpaged',
      surface: 'terminal',
      component: 'Pane',
      props: paneProps('Auto-update Architecture'),
      requestId: 'unpaged-auto-consent',
    })
    await pane.press({ key: 'confirm-auto' })
    await until(() => w.calls.toasts.length > 0)
    await pane.unmount()

    expect(w.calls.architecture).toEqual(expect.objectContaining({ autoUpdate: false, autoConsented: false }))
    expect(w.calls.toasts.at(-1)).toContain('Node.js 22')
  })

  test('mirrors an active shared lock from Antigravity as blinking yellow and surfaces only actionable errors in red', async ($, on) => {
    const w = world(on, { now: NOW, env: { HOME: '/home/dev' } })
    repo(on, w)
    w.files.set(
      `/home/dev/.unpaged/architecture/repos/${ARCH}.json`,
      JSON.stringify({
        version: 1,
        documentId: ARCH,
        title: 'shop-api',
        autoUpdate: true,
        consentedAt: '2026-11-01T00:00:00Z',
        consentedBy: 'antigravity-panel',
        defaultBranch: 'main',
        verdict: verdict(),
        error: null,
      }),
    )
    w.files.set(
      `/home/dev/.unpaged/architecture/locks/${ARCH}.json`,
      JSON.stringify({
        version: 1,
        documentId: ARCH,
        owner: 'antigravity',
        pid: 99999,
        token: 'a1b2c3d4e5f6a1b2',
        repoRoot: '/repo',
        targetCommit: 'abc1234',
        stage: 'stage2',
        startedAt: new Date(NOW - 5000).toISOString(),
        heartbeatAt: new Date(NOW - 1000).toISOString(),
      }),
    )
    await start($, w, l => l?.state === 'comparing')
    const { ui: busyUi, texts: busyTexts } = await line($)
    expect(busyTexts.some(t => t.includes('updating main in background'))).toBe(true)
    await busyUi.unmount()

    // Now simulate an actionable error (sign-in expired) after lock clears.
    w.files.delete(`/home/dev/.unpaged/architecture/locks/${ARCH}.json`)
    w.files.set(
      `/home/dev/.unpaged/architecture/repos/${ARCH}.json`,
      JSON.stringify({
        version: 1,
        documentId: ARCH,
        title: 'shop-api',
        autoUpdate: true,
        consentedAt: '2026-11-01T00:00:00Z',
        defaultBranch: 'main',
        verdict: verdict(),
        error: {
          kind: 'actionable',
          code: 'auth_expired',
          message: 'Sign in to Unpaged to resume auto-update.',
          at: new Date(NOW).toISOString(),
          retryAfter: null,
          consecutiveFailures: 1,
        },
      }),
    )
    await $.classic.SessionStart({ source: 'resume' } as never)
    await until(() => w.calls.architecture?.state === 'attention')
    const { ui: errUi, texts: errTexts, buttons: errButtons } = await line($)
    expect(errTexts.some(t => t.includes('Sign in to Unpaged to resume auto-update'))).toBe(true)
    expect(errButtons[0]).toEqual(['arch-retry', 'r'])
    await errUi.unmount()
  })

  test('git/PR Bash commands trigger a quiet background check only when Auto-update is on and never submit prompts', async ($, on) => {
    const w = world(on, { now: NOW, env: { HOME: '/home/dev' } })
    repo(on, w)
    w.files.set(
      `/home/dev/.unpaged/architecture/repos/${ARCH}.json`,
      JSON.stringify({
        version: 1,
        documentId: ARCH,
        title: 'shop-api',
        autoUpdate: true,
        consentedAt: '2026-11-01T00:00:00Z',
        defaultBranch: 'main',
        verdict: verdict(),
        error: null,
      }),
    )
    await start($, w)
    await until(() => w.calls.process.some(p => p.argv.includes('check-detached')))
    const beforeCount = w.calls.process.filter(p => p.argv.includes('check-detached')).length
    expect(beforeCount).toBeGreaterThanOrEqual(1)
    // Opening a PR must NOT start a background check!
    await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "feat"' } as never)
    expect(w.calls.process.filter(p => p.argv.includes('check-detached')).length).toBe(beforeCount)
    await $.tool.call({ tool: 'Bash', command: 'git pull origin main' } as never)
    await until(() => w.calls.process.filter(p => p.argv.includes('check-detached')).length > beforeCount)
    expect(w.calls.process.filter(p => p.argv.includes('check-detached')).length).toBeGreaterThan(beforeCount)
    expect(w.calls.submits).toEqual([])
    expect(w.calls.toasts).toEqual([])
  })

  test('UNPAGED_AUTO_ARCH_WORKER=1 skips all interactive mod registrations, probes, background checks, and auto-arming hooks', async ($, on) => {
    const w = world(on, {
      now: NOW,
      docRule: 'allow',
      document: canvas('**Checked:** 2026-11-03'),
      env: { HOME: '/home/dev', UNPAGED_AUTO_ARCH_WORKER: '1' },
    })
    repo(on, w)
    w.files.set(
      `/home/dev/.unpaged/architecture/repos/${ARCH}.json`,
      JSON.stringify({
        version: 1,
        documentId: ARCH,
        title: 'shop-api',
        autoUpdate: true,
        consentedAt: '2026-11-01T00:00:00Z',
        defaultBranch: 'main',
        verdict: verdict(),
        error: null,
      }),
    )
    on('tool.call', { tool: 'mcp__plugin_unpaged_unpaged__element_update' }, () => ({
      result: [{ type: 'text', text: '{"ok":true}' }],
      text: '{"ok":true}',
    }) as never)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: false })
    await w.clock.advance(500)
    expect(w.calls.registeredTools).toEqual([])
    expect(w.calls.mcp).toEqual([])
    expect(w.calls.process).toEqual([])
    expect(w.calls.architecture).toBeNull()
    const editRes = await $.tool.call({
      tool: 'mcp__plugin_unpaged_unpaged__element_update',
      documentId: ARCH,
      nodeId: 'root',
      elementId: 'el-1',
    } as never)
    expect((editRes as { context?: unknown }).context).toBeUndefined()
    expect(w.calls.mcp).toEqual([])
  })

  test('autoWatch (3s) and autoScheduler (5m) use local files only: document_get runs once at session start and zero record-verdict processes spawn while polling', async ($, on) => {
    const w = world(on, {
      now: NOW,
      docRule: 'allow',
      document: canvas('**Checked:** 2026-11-03', 'compared at def5678 (base 0123abc) on 2026-11-08'),
      env: { HOME: '/home/dev' },
    })
    repo(on, w)
    w.files.set(
      `/home/dev/.unpaged/architecture/repos/${ARCH}.json`,
      JSON.stringify({
        version: 1,
        documentId: ARCH,
        title: 'shop-api',
        autoUpdate: true,
        consentedAt: '2026-11-01T00:00:00Z',
        defaultBranch: 'main',
        verdict: verdict(),
        error: null,
      }),
    )
    w.files.set(
      `/home/dev/.unpaged/architecture/locks/${ARCH}.json`,
      JSON.stringify({
        version: 1,
        documentId: ARCH,
        owner: 'claude',
        pid: 99999,
        token: 'a1b2c3d4e5f6a1b2',
        repoRoot: '/repo',
        targetCommit: 'def5678',
        stage: 'stage1',
        startedAt: new Date(NOW - 5000).toISOString(),
        heartbeatAt: new Date(NOW - 1000).toISOString(),
      }),
    )
    await start($, w, l => l?.state === 'comparing')
    await until(() => w.calls.mcp.some(c => c.tool === 'document_get'))
    expect(w.calls.mcp.filter(c => c.tool === 'document_get')).toHaveLength(1)
    expect(w.calls.process.filter(p => p.argv.includes('record-verdict'))).toEqual([])

    // Advance across 10 x 3s watch ticks while lock is held -> still ONLY 1 document_get and 0 record-verdict!
    for (let i = 0; i < 10; i++) {
      await w.clock.advance(3000)
    }
    expect(w.calls.mcp.filter(c => c.tool === 'document_get')).toHaveLength(1)
    expect(w.calls.process.filter(p => p.argv.includes('record-verdict'))).toEqual([])

    // Lock clears -> scheduler ticks after 5 minutes -> still ONLY 1 document_get and 0 record-verdict!
    w.files.delete(`/home/dev/.unpaged/architecture/locks/${ARCH}.json`)
    await w.clock.advance(3000)
    await w.clock.advance(5 * 60_000)
    expect(w.calls.mcp.filter(c => c.tool === 'document_get')).toHaveLength(1)
    expect(w.calls.process.filter(p => p.argv.includes('record-verdict'))).toEqual([])

    // A real manual architecture_report call DOES mirror to shared state with --clear-error.
    await $.tool.call({ tool: REPORT, documentId: ARCH, state: 'current', checkedAt: '2026-11-10', commit: 'def5678' } as never)
    expect(
      w.calls.process.some(p => p.argv.includes('record-verdict') && p.argv.includes('--clear-error')),
    ).toBe(true)
  })

  test('verdictFromDocument preserves (base <sha>) and enabling Auto-update forwards --merge-base', async ($, on) => {
    const w = world(on, {
      now: NOW,
      docRule: 'allow',
      document: canvas('**Checked:** 2026-11-03', 'compared at def5678 (base 0123abc) on 2026-11-08'),
      env: { HOME: '/home/dev' },
    })
    repo(on, w)
    await start($, w, l => l?.state === 'current')
    expect(w.store.get(`architecture:${ARCH}`)).toEqual(expect.objectContaining({ commit: 'def5678', mergeBase: '0123abc' }))

    await press($, 'arch-auto')
    const pane = await $.ui.mount({
      plugin: 'unpaged',
      surface: 'terminal',
      component: 'Pane',
      props: paneProps('Auto-update Architecture'),
      requestId: 'unpaged-auto-consent',
    })
    await pane.press({ key: 'confirm-auto' })
    await until(() => w.calls.process.some(p => p.argv.includes('enable')))
    await pane.unmount()

    const enableCall = w.calls.process.find(p => p.argv.includes('enable'))
    expect(enableCall?.argv).toEqual(expect.arrayContaining(['--commit', 'def5678', '--merge-base', '0123abc']))
  })

  test('verdictFromDocument marks legacyStyle on pre-Warm-Paper canvases and clears it on #f6efe3', async ($, on) => {
    const wLegacy = world(on, {
      now: NOW,
      docRule: 'allow',
      document: canvas('**Checked:** 2026-11-03'),
    })
    repo(on, wLegacy)
    await start($, wLegacy, l => l?.state === 'current')
    expect(wLegacy.calls.architecture).toEqual(expect.objectContaining({ state: 'current', legacyStyle: true }))

    await press($, 'arch-compare')
    await wLegacy.startTurn()
    await $.tool.call({
      tool: REPORT,
      documentId: ARCH,
      state: 'current',
      checkedAt: '2026-11-10',
      commit: 'eee5555',
      legacyStyle: false,
    } as never)
    expect(wLegacy.calls.architecture).toEqual(expect.objectContaining({ state: 'current', legacyStyle: false }))
    await turnOver($)
  })

  test('verdictFromDocument preserves behind state when Checked note appears after Behind since', async ($, on) => {
    const wMixed = world(on, {
      now: NOW,
      docRule: 'allow',
      document: {
        id: ARCH,
        title: 'shop-api',
        rootNodeId: 'root',
        nodes: [
          {
            id: 'root',
            backgroundColor: '#f6efe3',
            elements: [
              { properties: { text: '**Behind since:** 2026-11-05' } },
              { properties: { text: '**Checked:** 2026-11-20' } },
              { properties: { text: 'compared at def5678 on 2026-11-08' } },
            ],
          },
        ],
      },
    })
    repo(on, wMixed)
    await start($, wMixed, l => l?.state === 'behind')
    expect(wMixed.calls.architecture).toEqual(
      expect.objectContaining({ state: 'behind', behindSince: Date.parse('2026-11-05T00:00:00Z'), legacyStyle: false }),
    )
  })

  test('turning Auto-update off clears actionable attention and stays green across SessionStart resume', async ($, on) => {
    const w = world(on, {
      now: NOW,
      docRule: 'allow',
      document: canvas('**Checked:** 2026-11-03', 'compared at def5678 (base 0123abc) on 2026-11-08'),
      env: { HOME: '/home/dev' },
    })
    repo(on, w)
    const sharedPath = `/home/dev/.unpaged/architecture/repos/${ARCH}.json`
    w.files.set(
      sharedPath,
      JSON.stringify({
        version: 1,
        documentId: ARCH,
        title: 'shop-api',
        autoUpdate: true,
        consentedAt: '2026-11-01T00:00:00Z',
        defaultBranch: 'main',
        verdict: verdict(),
        error: {
          kind: 'actionable',
          code: 'partial_sparse_clone',
          message: 'Auto-update needs a full clone (paused in blobless sparse clone to avoid downloading the whole repository).',
          at: '2026-11-09T00:00:00Z',
          retryAfter: null,
          consecutiveFailures: 1,
        },
      }),
    )

    await start($, w, l => l?.state === 'attention')

    // Press `a: auto off`; even if shared state still holds an old error with autoUpdate: false,
    // loadAutoSnapshot and setAutoUpdate must leave the line out of attention and stay green across resume.
    await press($, 'arch-auto')
    await until(() => w.calls.process.some(p => p.argv.includes('disable')))
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', autoUpdate: false, attentionMessage: null }))

    w.files.set(
      sharedPath,
      JSON.stringify({
        version: 1,
        documentId: ARCH,
        title: 'shop-api',
        autoUpdate: false,
        consentedAt: '2026-11-01T00:00:00Z',
        defaultBranch: 'main',
        verdict: verdict(),
        error: {
          kind: 'actionable',
          code: 'partial_sparse_clone',
          message: 'Auto-update needs a full clone (paused in blobless sparse clone to avoid downloading the whole repository).',
          at: '2026-11-09T00:00:00Z',
          retryAfter: null,
          consecutiveFailures: 1,
        },
      }),
    )

    await $.classic.SessionStart({ source: 'resume' } as never)
    await until(() => w.calls.architecture?.state === 'current')
    expect(w.calls.architecture).toEqual(
      expect.objectContaining({ state: 'current', autoUpdate: false, attentionMessage: null }),
    )
  })

  test('enabling Auto-update surfaces stderr refusal reason in toast and keeps Auto-update off', async ($, on) => {
    const w = world(on, {
      now: NOW,
      docRule: 'allow',
      document: canvas('**Checked:** 2026-11-03', 'compared at def5678 (base 0123abc) on 2026-11-08'),
      env: { HOME: '/home/dev' },
      enableError: 'Auto-update needs a full clone (blobless sparse clones are not supported).\n',
    })
    repo(on, w)
    await start($, w, l => l?.state === 'current')

    await press($, 'arch-auto')
    const pane = await $.ui.mount({
      plugin: 'unpaged',
      surface: 'terminal',
      component: 'Pane',
      props: paneProps('Auto-update Architecture'),
      requestId: 'unpaged-auto-consent',
    })
    await pane.press({ key: 'confirm-auto' })
    await until(() => w.calls.toasts.some(t => t.includes('Auto-update needs a full clone')))
    await pane.unmount()

    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', autoUpdate: false }))
  })

  test('reads shared Auto-update state from USERPROFILE on Windows (matching os.homedir) and HOME on POSIX/WSL', async ($, on) => {
    const sharedAttention = JSON.stringify({
      version: 1,
      documentId: ARCH,
      title: 'shop-api',
      autoUpdate: true,
      consentedAt: '2026-11-01T00:00:00Z',
      defaultBranch: 'main',
      verdict: verdict(),
      error: {
        kind: 'actionable',
        code: 'auth_expired',
        message: 'Sign in to Unpaged to resume auto-update.',
        at: '2026-11-09T00:00:00Z',
        retryAfter: null,
        consecutiveFailures: 1,
      },
    })

    // Windows with both HOME and USERPROFILE set: must read USERPROFILE (where os.homedir() writes).
    const wWin = world(on, {
      now: NOW,
      docRule: 'allow',
      document: canvas('**Checked:** 2026-11-03', 'compared at def5678 (base 0123abc) on 2026-11-08'),
      env: { OS: 'Windows_NT', HOME: '/h', USERPROFILE: '/u' },
    })
    repo(on, wWin)
    wWin.files.set(`/u/.unpaged/architecture/repos/${ARCH}.json`, sharedAttention)
    await start($, wWin, l => l?.state === 'attention')
    expect(wWin.calls.architecture).toEqual(
      expect.objectContaining({
        state: 'attention',
        autoUpdate: true,
        attentionMessage: 'Sign in to Unpaged to resume auto-update.',
      }),
    )
  })

  test('prefers HOME over USERPROFILE on POSIX/WSL when OS is not Windows_NT', async ($, on) => {
    const sharedAttention = JSON.stringify({
      version: 1,
      documentId: ARCH,
      title: 'shop-api',
      autoUpdate: true,
      consentedAt: '2026-11-01T00:00:00Z',
      defaultBranch: 'main',
      verdict: verdict(),
      error: {
        kind: 'actionable',
        code: 'auth_expired',
        message: 'Sign in to Unpaged to resume auto-update.',
        at: '2026-11-09T00:00:00Z',
        retryAfter: null,
        consecutiveFailures: 1,
      },
    })

    const wWsl = world(on, {
      now: NOW,
      docRule: 'allow',
      document: canvas('**Checked:** 2026-11-03', 'compared at def5678 (base 0123abc) on 2026-11-08'),
      env: { HOME: '/home/dev', USERPROFILE: '/mnt/c/Users/dev' },
    })
    repo(on, wWsl)
    wWsl.files.set(`/home/dev/.unpaged/architecture/repos/${ARCH}.json`, sharedAttention)
    await start($, wWsl, l => l?.state === 'attention')
    expect(wWsl.calls.architecture).toEqual(
      expect.objectContaining({
        state: 'attention',
        autoUpdate: true,
        attentionMessage: 'Sign in to Unpaged to resume auto-update.',
      }),
    )
  })

  test('loadAutoSnapshot preserves legacyStyle from shared state and architecture_report forwards --legacy-style', async ($, on) => {
    const w = world(on, {
      now: NOW,
      docRule: 'deny',
      env: { HOME: '/home/dev' },
    })
    repo(on, w)
    w.files.set(
      `/home/dev/.unpaged/architecture/repos/${ARCH}.json`,
      JSON.stringify({
        version: 1,
        documentId: ARCH,
        title: 'shop-api',
        autoUpdate: true,
        consentedAt: '2026-11-01T00:00:00Z',
        defaultBranch: 'main',
        verdict: verdict({ legacyStyle: true }),
        error: null,
      }),
    )
    await start($, w, l => l?.state === 'current')
    expect(w.calls.architecture).toEqual(expect.objectContaining({ state: 'current', autoUpdate: true, legacyStyle: true }))

    await $.tool.call({
      tool: REPORT,
      documentId: ARCH,
      state: 'current',
      checkedAt: '2026-11-10',
      commit: 'def5678',
      legacyStyle: true,
    } as never)
    expect(
      w.calls.process.some(
        p => p.argv.includes('record-verdict') && p.argv.includes('--legacy-style') && p.argv.includes('--clear-error'),
      ),
    ).toBe(true)
  })
})
