// Tests of the listener mod's arming, delivery and stopping, run against the
// engine with the world beneath the mod answered by the test's own hooks.
import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine, Plugin } from 'claude-code/testing'
import { DOCUMENT, KEY, POLL_URL, SECOND, THIRD, THREAD, frame, page, storedKeyFor, unpagedServer, until, world } from './test-world'
import type { World } from './test-world'

const STORED = storedKeyFor(DOCUMENT)
const OLD_KEY = { pollUrl: POLL_URL, key: KEY, documentId: DOCUMENT, keyId: 'key-old', title: 'Plan canvas' }

describe('listen_arm', () => {
  test("mints a key under this machine's label, keeps it in the plugin's store, polls with it in a header, and answers after the first poll", async ($, on) => {
    const w = world(on)
    const answer = await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT, title: 'Plan canvas' } as never)
    const text = JSON.stringify(answer)
    expect(text).toContain('Listening on Plan canvas')
    expect(text).toContain('connected')
    expect(text).not.toContain(KEY)
    expect(w.calls.mcp).toEqual([{ tool: 'agent_listener_key_create', args: { documentId: DOCUMENT, label: 'claude-code on testbox' } }])
    expect(w.store.get(STORED)).toEqual(expect.objectContaining({ key: KEY, keyId: 'key-1', documentId: DOCUMENT, cwd: '/repo' }))
    expect(w.calls.fetch).toEqual([{ url: POLL_URL, authorization: `Bearer ${KEY}` }])
    expect(w.calls.armed).toEqual([expect.objectContaining({ documentId: DOCUMENT, keyId: 'key-1', title: 'Plan canvas', state: 'connected', unread: 0 })])
    expect(w.calls.submits).toEqual([])
  })

  test('labels its key from uname -n where there is no hostname program', async ($, on) => {
    const w = world(on, { noHostname: true })
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    expect(w.calls.mcp[0]?.args).toEqual({ documentId: DOCUMENT, label: 'claude-code on linuxbox' })
    expect(w.calls.process.map(c => c.argv)).toEqual([['hostname'], ['uname', '-n']])
  })

  test('runs no Node and writes no file: the only program it starts is hostname, once', async ($, on) => {
    const w = world(on, { pages: [page(), { status: 401 }] })
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: SECOND } as never)
    await w.clock.advance(30_000)
    await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: SECOND } as never)
    await $.tool.call({ tool: 'mcp__unpaged__listen_status' } as never)
    expect(w.calls.process.map(c => c.argv)).toEqual([['hostname']])
    expect(w.files.size).toBe(0)
  })

  test('the plugin grants itself no permission: its own tools are left to the permission rules', async ($, on) => {
    const w = world(on)
    for (const tool of ['mcp__unpaged__listen_arm', 'mcp__unpaged__listen_stop', 'mcp__unpaged__listen_status']) {
      expect(await $.tool.check({ tool, input: { documentId: DOCUMENT } })).toEqual({ decision: 'ask' })
    }
    expect(w.calls.checks).toEqual(['mcp__unpaged__listen_arm', 'mcp__unpaged__listen_stop', 'mcp__unpaged__listen_status'])
  })

  test('a refused mint arms nothing', async ($, on) => {
    const w = world(on, { mintError: true })
    const answer = await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    expect(JSON.stringify(answer)).toContain('Push is not armed')
    expect(w.calls.fetch).toEqual([])
    expect(w.store.has(STORED)).toBe(false)
    expect(w.calls.armed).toEqual([])
  })

  test('two arms of one canvas at once mint one key', async ($, on) => {
    const w = world(on)
    const [first, second] = await Promise.all([
      $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never),
      $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never),
    ])
    expect(w.calls.mcp.filter(c => c.tool === 'agent_listener_key_create')).toHaveLength(1)
    expect(w.calls.fetch).toHaveLength(1)
    expect([first, second].map(a => JSON.stringify(a)).filter(t => t.includes('Already listening'))).toHaveLength(1)
  })

  test('a second arm of the same canvas does not mint again', async ($, on) => {
    const w = world(on)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    const again = await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    expect(JSON.stringify(again)).toContain('Already listening')
    expect(w.calls.mcp.filter(c => c.tool === 'agent_listener_key_create')).toHaveLength(1)
  })

  test('re-arming replaces the key an earlier session stored and revokes that key', async ($, on) => {
    const w = world(on)
    w.store.set(STORED, OLD_KEY)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    const tools = w.calls.mcp.map(c => `${c.tool}:${c.args.keyId ?? ''}`)
    expect(tools).toEqual(['agent_listener_key_create:', 'agent_listener_key_revoke:key-old'])
    expect(w.calls.armed[0]).toEqual(expect.objectContaining({ keyId: 'key-1' }))
    expect(w.store.get(STORED)).toEqual(expect.objectContaining({ keyId: 'key-1' }))
    expect(w.calls.toasts).toEqual([])
  })

  test('a 401 on the new key leaves the older key an arm could not revoke for the stop to revoke', async ($, on) => {
    const settings = { revokeRefused: true, pages: [page(), { status: 401 }] }
    const w = world(on, settings)
    w.store.set(STORED, OLD_KEY)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    await until(() => w.calls.toasts.length > 0)
    await w.clock.advance(30_000)
    await w.clock.advance(50)
    expect(w.calls.armed[0]).toEqual(expect.objectContaining({ state: 'stopped', reason: 'http-401' }))
    settings.revokeRefused = false
    const answer = await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never)
    expect(JSON.stringify(answer)).toContain('key revoked')
    expect(w.calls.mcp.filter(c => c.tool === 'agent_listener_key_revoke').map(c => c.args.keyId)).toEqual(['key-old', 'key-old'])
  })

  test('a refused revoke of the key an arm replaced is said, and the next stop revokes it with the new one', async ($, on) => {
    const settings = { revokeRefused: true }
    const w = world(on, settings)
    w.store.set(STORED, OLD_KEY)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    await until(() => w.calls.toasts.length > 0)
    expect(w.calls.toasts).toEqual([
      'Listening on Plan canvas with a new key; the key it replaced (key-old) is still live, though shut out of polling: ask Claude to revoke listener key key-old, or revoke it in Unpaged. Listening goes on.',
    ])
    expect(w.calls.armed[0]).toEqual(expect.objectContaining({ keyId: 'key-1' }))
    settings.revokeRefused = false
    const answer = await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never)
    expect(JSON.stringify(answer)).toContain('key revoked')
    expect(w.calls.mcp.filter(c => c.tool === 'agent_listener_key_revoke').map(c => c.args.keyId)).toEqual(['key-old', 'key-1', 'key-old'])
    expect(w.store.has(STORED)).toBe(false)
  })
})

describe('delivery', () => {
  test('each poll with new events is one toast per event and one submitted prompt, the preamble first', async ($, on) => {
    const w = world(on, { pages: [page(), page([frame('e1'), frame('e2', 'second')], 'c2'), page([frame('e2')])] })
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT, title: 'Plan canvas' } as never)
    expect(w.calls.fetch).toHaveLength(1)
    await w.clock.advance(30_000)
    expect(w.calls.fetch).toHaveLength(2)
    expect(w.calls.toasts).toEqual(['Ilie @agent on Plan canvas: hello @agent', 'Ilie @agent on Plan canvas: second'])
    await w.clock.advance(50)
    expect(w.calls.submits).toHaveLength(1)
    const lines = w.calls.submits[0].split('\n')
    expect(lines[0]).toContain('Unpaged @agent event')
    expect(lines.slice(1, 3).map(l => JSON.parse(l).id)).toEqual(['e1', 'e2'])
    // Both comments are in one thread: one "On it…" answers them, and one line says so.
    expect(w.calls.mcp.filter(c => c.tool === 'comment_reply')).toHaveLength(1)
    expect(lines.slice(3)).toEqual([expect.stringContaining('already replied "On it…"')])
    expect(w.calls.submits[0]).not.toContain(KEY)
    expect(w.calls.armed[0]).toEqual(expect.objectContaining({ unread: 2 }))
    // The replay of e2 on the next page is not delivered again.
    await w.clock.advance(30_000)
    expect(w.calls.fetch).toHaveLength(3)
    await w.clock.advance(50)
    expect(w.calls.submits).toHaveLength(1)
  })

  test("a page's cadence headers set when the next poll goes out; a page without them restores thirty seconds", async ($, on) => {
    const fast = { ...page(), headers: { 'unpaged-poll-interval': '10', 'unpaged-idle-poll-interval': '20' } }
    const w = world(on, { pages: [fast, page()] })
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    expect(w.calls.fetch).toHaveLength(1)
    await w.clock.advance(10_000)
    expect(w.calls.fetch).toHaveLength(2)
    await w.clock.advance(29_000)
    expect(w.calls.fetch).toHaveLength(2)
    await w.clock.advance(1_000)
    expect(w.calls.fetch).toHaveLength(3)
  })

  test('HTTP 401 forgets the stored key, stops the loop and tells the model push is off', async ($, on) => {
    const w = world(on, { pages: [page(), { status: 401 }] })
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    await w.clock.advance(30_000)
    await w.clock.advance(50)
    expect(w.store.has(STORED)).toBe(false)
    expect(w.calls.submits).toHaveLength(1)
    expect(w.calls.submits[0]).toContain('revoked')
    expect(w.calls.armed[0]).toEqual(expect.objectContaining({ state: 'stopped', reason: 'http-401' }))
    await w.clock.advance(60_000)
    expect(w.calls.fetch).toHaveLength(2)
  })

  test('a poll that never answers is given up at the deadline and retried', async ($, on) => {
    const clock = mock.clock(on, { now: 1_000_000 })
    mock.store(on)
    on('session.cwd', () => ({ value: '/repo' }))
    on('session.id', () => ({ value: 'session-1' }))
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'testbox\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
    on('mcp.connect', () => ({ value: { isConnected: true, server: 'unpaged' } }))
    on('tool.check', () => ({ decision: 'allow' }))
    on('mcp.call', () => ({
      value: { content: [{ type: 'text', text: JSON.stringify({ pollUrl: POLL_URL, key: KEY, documentId: DOCUMENT, keyId: 'key-1', title: 'Plan canvas' }) }], isError: false },
    }))
    on('ui.toast', () => ({ value: undefined }))
    on('prompt.submit', (_$, e) => ({ text: e.text }))
    let fetches = 0
    on('http.fetch', () => {
      fetches += 1
      return new Promise(() => {}) as never
    })
    const started = $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    await clock.advance(8_000)
    expect(JSON.stringify(await started)).toContain('first poll pending')
    expect(fetches).toBe(1)
    await clock.advance(7_000)
    await clock.advance(30_000)
    expect(fetches).toBe(2)
  })
})

describe('"On it…"', () => {
  const replies = (w: World) => w.calls.mcp.filter(c => c.tool === 'comment_reply')
  const deliver = async (w: World, submits = 1) => {
    await w.clock.advance(30_000)
    await w.clock.advance(50)
    await until(() => w.calls.submits.length >= submits)
  }

  test('an @agent comment gets "On it…" on its thread before the turn starts, and the turn is told so', async ($, on) => {
    const w = world(on, { pages: [page(), page([frame('e1')])] })
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    await deliver(w)
    expect(replies(w)).toEqual([{ tool: 'comment_reply', args: { documentId: DOCUMENT, threadId: THREAD, text: 'On it…' } }])
    expect(w.calls.checks).toEqual(['mcp__unpaged__agent_listener_key_create', 'mcp__unpaged__comment_reply'])
    expect(w.calls.submitsAtReply).toEqual([0])
    const lines = w.calls.submits[0].split('\n')
    expect(JSON.parse(lines[1]).id).toBe('e1')
    expect(lines.at(-1)).toBe(`The unpaged plugin already replied "On it…" on thread ${THREAD}; do not post another, and it is not your answer.`)
  })

  test('a reply in a thread the agent took part in gets no "On it…"', async ($, on) => {
    const w = world(on, { pages: [page(), page([frame('r1', 'thanks', DOCUMENT, 'reply')])] })
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    await deliver(w)
    expect(replies(w)).toEqual([])
    expect(w.calls.submits[0].split('\n')).toHaveLength(2)
  })

  test('an event replayed to a new listener is not answered twice', async ($, on) => {
    const w = world(on, { pages: [page(), page([frame('e1')]), page(), page([frame('e1')])] })
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    await deliver(w)
    await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    await deliver(w, 2)
    expect(replies(w)).toHaveLength(1)
    expect(w.calls.submits[1]).toContain(`already replied "On it…" on thread ${THREAD}`)
  })

  test('a refused reply tells the agent to post it', async ($, on) => {
    const w = world(on, { pages: [page(), page([frame('e1')])], ack: 'refused' })
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    await deliver(w)
    expect(replies(w)).toHaveLength(1)
    expect(w.calls.submits[0].split('\n').at(-1)).toBe(`The unpaged plugin could not reply "On it…" on thread ${THREAD}; post it there yourself first.`)
  })

  for (const rule of ['ask', 'deny'] as const) {
    test(`where the permission rules ${rule === 'ask' ? 'would ask' : 'refuse'}, the plugin posts nothing and the turn tells the agent to post it, at once`, async ($, on) => {
      const w = world(on, { pages: [page(), page([frame('e1')])], replyRule: rule })
      await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
      await deliver(w)
      expect(replies(w)).toEqual([])
      expect(w.calls.submits[0].split('\n').at(-1)).toBe(
        `The unpaged plugin leaves "On it…" on thread ${THREAD} to you (your permission rules do not let it reply on its own); post it there yourself first.`,
      )
    })
  }

  test('a reply that does not answer holds the turn five seconds, then the turn starts without posting another', async ($, on) => {
    const w = world(on, { pages: [page(), page([frame('e1')])], ack: 'hang' })
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    await w.clock.advance(30_000)
    await w.clock.advance(50)
    await until(() => false, 20)
    expect(w.calls.submits).toEqual([])
    await w.clock.advance(5_000)
    await until(() => w.calls.submits.length > 0)
    expect(w.calls.submits[0].split('\n').at(-1)).toBe(`The unpaged plugin is replying "On it…" on thread ${THREAD}; do not post another, and it is not your answer.`)
  })
})

describe('stop', () => {
  test('stopping a canvas this session holds no key for says there is none left, not that a revoke was refused', async ($, on) => {
    const w = world(on)
    const answer = await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never)
    expect(JSON.stringify(answer)).toContain('no key left to revoke here')
    expect(JSON.stringify(answer)).not.toContain('key not revoked')
    expect(w.calls.mcp).toEqual([])
  })

  test('a key whose revoke was refused is revoked by the next stop of its canvas', async ($, on) => {
    const settings = { revokeRefused: true }
    const w = world(on, settings)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    const refused = await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never)
    expect(JSON.stringify(refused)).toContain('key not revoked')
    expect(w.calls.armed).toEqual([])
    expect(w.store.has(STORED)).toBe(true)
    settings.revokeRefused = false
    const again = await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never)
    expect(JSON.stringify(again)).toContain('key revoked')
    expect(w.calls.mcp.filter(c => c.tool === 'agent_listener_key_revoke').map(c => c.args.keyId)).toEqual(['key-1', 'key-1'])
    expect(w.store.has(STORED)).toBe(false)
  })

  test('stops the loop, revokes the key by its id and forgets the stored key', async ($, on) => {
    const w = world(on)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    const answer = await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never)
    expect(JSON.stringify(answer)).toContain('key revoked')
    expect(JSON.stringify(answer)).not.toContain('Revoke it now')
    expect(w.calls.checks).toContain('mcp__unpaged__agent_listener_key_revoke')
    expect(w.calls.mcp.at(-1)).toEqual({ tool: 'agent_listener_key_revoke', args: { keyId: 'key-1' } })
    expect(w.store.has(STORED)).toBe(false)
    expect(w.calls.armed).toEqual([])
    await w.clock.advance(60_000)
    expect(w.calls.fetch).toHaveLength(1)
  })

  test('stop leaves a stored key that another session replaced meanwhile', async ($, on) => {
    const w = world(on)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    // Another session re-armed the canvas: the store now holds a newer key.
    const newer = { pollUrl: POLL_URL, key: 'n'.repeat(43), documentId: DOCUMENT, keyId: 'key-newer', title: 'Plan canvas' }
    w.store.set(STORED, newer)
    const answer = await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never)
    expect(JSON.stringify(answer)).toContain('key revoked')
    expect(w.calls.mcp.at(-1)).toEqual({ tool: 'agent_listener_key_revoke', args: { keyId: 'key-1' } })
    expect(w.store.get(STORED)).toEqual(newer)
  })

  test('a 401 leaves a stored key that another session replaced meanwhile', async ($, on) => {
    const w = world(on, { pages: [page(), { status: 401 }] })
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    const newer = { pollUrl: POLL_URL, key: 'n'.repeat(43), documentId: DOCUMENT, keyId: 'key-newer', title: 'Plan canvas' }
    w.store.set(STORED, newer)
    await w.clock.advance(30_000)
    await w.clock.advance(50)
    expect(w.calls.submits[0]).toContain('a newer key for this canvas is already stored by another session')
    expect(w.store.get(STORED)).toEqual(newer)
  })

  test('status names what this session listens to and the stored keys', async ($, on) => {
    world(on)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT, title: 'Plan canvas' } as never)
    const answer = JSON.stringify(await $.tool.call({ tool: 'mcp__unpaged__listen_status' } as never))
    expect(answer).toContain('Plan canvas')
    expect(answer).toContain('connected')
    expect(answer).toContain('key-1')
    expect(answer).not.toContain(KEY)
    expect(answer).toContain("This machine's key label: claude-code on testbox")
  })

  test('status marks each stored key this folder or other folder, by the folder that armed it', async ($, on) => {
    const w = world(on)
    w.store.set(storedKeyFor(SECOND), { pollUrl: POLL_URL, key: KEY, documentId: SECOND, keyId: 'key-elsewhere', title: 'Elsewhere', cwd: '/other' })
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT, title: 'Plan canvas' } as never)
    const answer = JSON.stringify(await $.tool.call({ tool: 'mcp__unpaged__listen_status' } as never))
    expect(answer).toContain(`(${DOCUMENT}): this folder, key key-1`)
    expect(answer).toContain(`Elsewhere (${SECOND}): other folder, key key-elsewhere`)
  })

  test('a refused revoke names the key id, and a revoke the agent makes itself forgets the key', async ($, on) => {
    const w = world(on, { revokeRefused: true })
    unpagedServer(on)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT, title: 'Plan canvas' } as never)
    const stopped = JSON.stringify(await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never))
    expect(stopped).toContain('key not revoked')
    expect(stopped).toContain('keyId key-1')
    expect(JSON.stringify(await $.tool.call({ tool: 'mcp__unpaged__listen_status' } as never))).toContain(`Keys this session could not revoke:\\n${DOCUMENT} (${DOCUMENT}): keyId key-1`)
    await $.tool.call({ tool: 'mcp__plugin_unpaged_unpaged__agent_listener_key_revoke', keyId: 'key-1' } as never)
    expect(w.store.has(STORED)).toBe(false)
    expect(JSON.stringify(await $.tool.call({ tool: 'mcp__unpaged__listen_status' } as never))).toContain('Keys this session could not revoke:\\nnone')
    // The next stop has nothing left to revoke.
    const again = JSON.stringify(await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never))
    expect(again).toContain('no key left to revoke here')
  })

  test('a revoke of a stored key that the server refuses keeps it', async ($, on) => {
    const w = world(on)
    unpagedServer(on, { refuse: ['agent_listener_key_revoke'] })
    w.store.set(STORED, OLD_KEY)
    await $.tool.call({ tool: 'mcp__plugin_unpaged_unpaged__agent_listener_key_revoke', keyId: 'key-old' } as never)
    expect(w.store.has(STORED)).toBe(true)
  })

  test('a revoke the agent makes of a stored key from an earlier session forgets it', async ($, on) => {
    const w = world(on)
    unpagedServer(on)
    w.store.set(STORED, OLD_KEY)
    await $.tool.call({ tool: 'mcp__plugin_unpaged_unpaged__agent_listener_key_revoke', keyId: 'key-other' } as never)
    expect(w.store.has(STORED)).toBe(true)
    await $.tool.call({ tool: 'mcp__plugin_unpaged_unpaged__agent_listener_key_revoke', keyId: 'key-old' } as never)
    expect(w.store.has(STORED)).toBe(false)
  })
})

describe('arming on its own', () => {
  const UNPAGED = 'mcp__plugin_unpaged_unpaged__'
  const mints = (w: ReturnType<typeof world>) => w.calls.mcp.filter(c => c.tool === 'agent_listener_key_create')
  const edit = ($: Engine, documentId = DOCUMENT) =>
    $.tool.call({ tool: `${UNPAGED}batch_create_elements`, documentId, nodeId: 'root', elements: [] } as never)
  /** Gives work a hook left running a moment to show itself, for a check that nothing happened. */
  const quiet = () => until(() => false, 20)

  test('a canvas made with document_create is armed once the call answers, without waiting for its first poll', async ($, on) => {
    const w = world(on, { hangPolls: true })
    unpagedServer(on)
    const answer = await $.tool.call({ tool: `${UNPAGED}document_create`, title: 'Owl detective' } as never)
    expect(JSON.stringify(answer)).toContain(SECOND)
    expect(JSON.stringify(answer)).not.toContain('agent_listener_key_create')
    await until(() => w.calls.fetch.length > 0)
    expect(mints(w).map(c => c.args.documentId)).toEqual([SECOND])
    expect(w.calls.fetch).toEqual([{ url: POLL_URL, authorization: `Bearer ${KEY}` }])
    expect(w.calls.armed).toEqual([expect.objectContaining({ documentId: SECOND, title: 'Owl detective', state: 'connecting' })])
  })

  test('a canvas made with template_clone is armed, read from the tool record when the model reads a file pointer', async ($, on) => {
    const w = world(on)
    unpagedServer(on, { cloneText: 'Output too large (120KB). Full output saved to: /tmp/clone.txt' })
    await $.tool.call({ tool: `${UNPAGED}template_clone`, templateId: 'tpl-1' } as never)
    await until(() => w.calls.armed[0]?.state === 'connected')
    expect(w.calls.armed).toEqual([expect.objectContaining({ documentId: THIRD, title: 'From the gallery', state: 'connected' })])
  })

  test('a change to an existing canvas arms it once, under the title the mint names', async ($, on) => {
    const w = world(on)
    unpagedServer(on)
    await edit($)
    await until(() => w.calls.armed[0]?.state === 'connected')
    await $.tool.call({ tool: `${UNPAGED}element_update`, documentId: DOCUMENT, nodeId: 'root', elementId: 'e1', updates: {} } as never)
    await quiet()
    expect(mints(w)).toHaveLength(1)
    expect(w.calls.armed).toEqual([expect.objectContaining({ documentId: DOCUMENT, title: 'Plan canvas', state: 'connected' })])
  })

  test('the connector name of the server arms too', async ($, on) => {
    const w = world(on)
    unpagedServer(on)
    await $.tool.call({ tool: 'mcp__unpaged__document_create', title: 'Owl detective' } as never)
    await until(() => w.calls.armed.length > 0)
    expect(mints(w).map(c => c.args.documentId)).toEqual([SECOND])
  })

  test('a refused call, a read, and a change to the document record arm nothing', async ($, on) => {
    const w = world(on)
    const called = unpagedServer(on, { refuse: ['document_create'] })
    await $.tool.call({ tool: `${UNPAGED}document_create`, title: 'Refused' } as never)
    await $.tool.call({ tool: `${UNPAGED}document_get`, documentId: DOCUMENT } as never)
    await $.tool.call({ tool: `${UNPAGED}node_picture`, documentId: DOCUMENT, nodeId: 'root' } as never)
    await $.tool.call({ tool: `${UNPAGED}document_update`, documentId: DOCUMENT, folder: 'Owls' } as never)
    await quiet()
    expect(called).toEqual(['document_create', 'document_get', 'node_picture', 'document_update'])
    expect(mints(w)).toEqual([])
    expect(w.calls.armed).toEqual([])
  })

  test('a canvas stopped by hand stays stopped through later changes, and listen_arm still arms it', async ($, on) => {
    const w = world(on)
    unpagedServer(on)
    await edit($)
    await until(() => w.calls.armed[0]?.state === 'connected')
    await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never)
    await edit($)
    await quiet()
    expect(mints(w)).toHaveLength(1)
    expect(w.calls.armed).toEqual([])
    const again = await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    expect(JSON.stringify(again)).toContain('Listening on')
    expect(mints(w)).toHaveLength(2)
  })

  test('the record of armed canvases is written again after /clear, so a stopped canvas stays stopped', async ($, on) => {
    const w = world(on)
    unpagedServer(on)
    await edit($)
    await until(() => w.calls.armed[0]?.state === 'connected')
    await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never)
    w.calls.armedOnce = []
    await $.classic.SessionStart({ source: 'clear' } as never)
    expect(w.calls.armedOnce).toEqual([DOCUMENT])
    await edit($)
    await quiet()
    expect(mints(w)).toHaveLength(1)
  })

  test('a canvas another session took over is not taken back by the next change', async ($, on) => {
    const w = world(on, { pages: [page(), { status: 409 }] })
    unpagedServer(on)
    await edit($)
    await until(() => w.calls.armed[0]?.state === 'connected')
    await w.clock.advance(30_000)
    await until(() => w.calls.armed[0]?.state === 'stopped')
    await edit($)
    await quiet()
    expect(mints(w)).toHaveLength(1)
    expect(w.calls.armed).toEqual([expect.objectContaining({ documentId: DOCUMENT, state: 'stopped' })])
  })

  test('a refused mint is one toast, and the next change does not mint again', async ($, on) => {
    const w = world(on, { mintError: true })
    unpagedServer(on)
    await edit($)
    await until(() => w.calls.toasts.length > 0)
    await edit($)
    await quiet()
    expect(mints(w)).toHaveLength(1)
    expect(w.calls.toasts).toEqual([expect.stringContaining(`Not listening to ${DOCUMENT}`)])
    expect(w.calls.armed).toEqual([])
  })

  test('deleting a canvas the session listens to stops listening and revokes its key', async ($, on) => {
    const w = world(on)
    unpagedServer(on)
    await $.tool.call({ tool: `${UNPAGED}document_create`, title: 'Scratch' } as never)
    await until(() => w.calls.armed[0]?.state === 'connected')
    await $.tool.call({ tool: `${UNPAGED}document_delete`, documentId: SECOND } as never)
    await until(() => w.calls.armed.length === 0)
    expect(w.calls.armed).toEqual([])
    expect(w.calls.mcp.at(-1)).toEqual({ tool: 'agent_listener_key_revoke', args: { keyId: 'key-22222222' } })
  })

  test('deleting a canvas whose revoke is refused says its key is still live', async ($, on) => {
    const w = world(on, { revokeRefused: true })
    unpagedServer(on)
    await $.tool.call({ tool: `${UNPAGED}document_create`, title: 'Scratch' } as never)
    await until(() => w.calls.armed[0]?.state === 'connected')
    await $.tool.call({ tool: `${UNPAGED}document_delete`, documentId: SECOND } as never)
    await until(() => w.calls.armed.length === 0 && w.calls.toasts.length > 0)
    expect(w.calls.toasts).toEqual(['Stopped listening to Scratch; its key is still live (keyId key-22222222): ask Claude to stop listening to Scratch, or revoke it in Unpaged.'])
  })

  test('a delete answers without waiting for the revoke of its key', async ($, on) => {
    const w = world(on, { hangRevoke: true })
    unpagedServer(on)
    await $.tool.call({ tool: `${UNPAGED}document_create`, title: 'Scratch' } as never)
    await until(() => w.calls.armed[0]?.state === 'connected')
    const answer = await $.tool.call({ tool: `${UNPAGED}document_delete`, documentId: SECOND } as never)
    expect(JSON.stringify(answer)).toContain('ok')
    await until(() => w.calls.mcp.some(c => c.tool === 'agent_listener_key_revoke'))
    expect(w.calls.mcp.at(-1)).toEqual({ tool: 'agent_listener_key_revoke', args: { keyId: 'key-22222222' } })
  })

  test('a canvas deleted while its key is being minted is stopped once the mint lands', async ($, on) => {
    const w = world(on, { holdMint: true })
    unpagedServer(on)
    await $.tool.call({ tool: `${UNPAGED}document_create`, title: 'Scratch' } as never)
    await until(() => mints(w).length === 1)
    await $.tool.call({ tool: `${UNPAGED}document_delete`, documentId: SECOND } as never)
    w.releaseMint()
    await until(() => w.calls.mcp.some(c => c.tool === 'agent_listener_key_revoke') && w.calls.armed.length === 0)
    expect(w.calls.mcp.at(-1)).toEqual({ tool: 'agent_listener_key_revoke', args: { keyId: 'key-22222222' } })
    expect(w.calls.armed).toEqual([])
  })

  test('a key minted by hand for a canvas the session listens to is answered by the plugin, not the server', async ($, on) => {
    const w = world(on)
    const called = unpagedServer(on)
    await edit($)
    await until(() => w.calls.armed[0]?.state === 'connected')
    const answer = await $.tool.call({ tool: `${UNPAGED}agent_listener_key_create`, documentId: DOCUMENT } as never)
    expect(JSON.stringify(answer)).toContain('Not minted: this session already listens to Plan canvas')
    expect(called).toEqual(['batch_create_elements'])
    expect(mints(w)).toHaveLength(1)
    expect([...w.store.keys()]).toEqual([STORED])
  })

  test('a key minted by hand for a canvas the session does not listen to goes to the server, and the plugin listens with it', async ($, on) => {
    const w = world(on)
    const called = unpagedServer(on)
    const answer = await $.tool.call({ tool: `${UNPAGED}agent_listener_key_create`, documentId: SECOND } as never)
    expect(called).toEqual(['agent_listener_key_create'])
    expect(JSON.stringify(answer)).toContain('Listening on By hand')
    expect(JSON.stringify(answer)).not.toContain(KEY)
    expect(mints(w)).toEqual([])
  })

  // Another plugin minting by hand: its call reaches the mod's hooks under its
  // own name, as the model's does under the engine's. The mod's own mint is a
  // tool call under the mod's name in a session; here the world answers it as
  // `mcp.call`, so it never reaches the guard. An inline plugin loads on its
  // own, so it spells the tool name out.
  const handMinter: Plugin = {
    name: 'hand-minter',
    register: on => {
      on('command.run', { command: 'hand-mint' }, async ($, e) => ({
        text: JSON.stringify(await $.tool.call({ tool: 'mcp__plugin_unpaged_unpaged__agent_listener_key_create', documentId: e.args } as never)),
      }))
    },
  }

  test('/unpaged-listen arm mints its key, and a key another plugin mints meanwhile is answered by the plugin', { plugins: [handMinter] }, async ($, on) => {
    const w = world(on, { holdMint: true })
    const called = unpagedServer(on)
    const arming = $.command.run({ command: 'unpaged-listen', args: `arm ${DOCUMENT}` } as never)
    await until(() => mints(w).length === 1)
    const byHand = await $.command.run({ command: 'hand-mint', args: DOCUMENT } as never)
    expect(byHand.text).toContain(`Not minted: this session already listens to ${DOCUMENT}`)
    w.releaseMint()
    expect((await arming).text).toContain('Listening on Plan canvas')
    expect(called).toEqual([])
    expect(mints(w)).toHaveLength(1)
  })
})

describe('where the permission rules keep the plugin from minting on its own', () => {
  const UNPAGED = 'mcp__plugin_unpaged_unpaged__'
  const mints = (w: World) => w.calls.mcp.filter(c => c.tool === 'agent_listener_key_create')
  const offers = (answer: unknown) => JSON.stringify(answer).split('offer that in one short question').length - 1
  const agentMint = ($: Engine, documentId = DOCUMENT, label?: string) =>
    $.tool.call({ tool: `${UNPAGED}agent_listener_key_create`, documentId, ...(label ? { label } : {}) } as never)

  test('a new canvas is not armed: its answer tells the agent to offer listening, and only once', async ($, on) => {
    const w = world(on, { keyRule: 'ask' })
    unpagedServer(on)
    const created = await $.tool.call({ tool: `${UNPAGED}document_create`, title: 'Owl detective' } as never)
    expect(offers(created)).toBe(1)
    expect(JSON.stringify(created)).toContain(`call agent_listener_key_create with documentId ${SECOND}`)
    expect(JSON.stringify(created)).toContain('Owl detective')
    const changed = await $.tool.call({ tool: `${UNPAGED}batch_create_elements`, documentId: SECOND, nodeId: 'root', elements: [] } as never)
    expect(offers(changed)).toBe(0)
    await until(() => false, 20)
    expect(mints(w)).toEqual([])
    expect(w.calls.fetch).toEqual([])
    expect(w.calls.armed).toEqual([])
  })

  test('listen_arm mints nothing itself and asks the agent to', async ($, on) => {
    const w = world(on, { keyRule: 'ask' })
    const answer = await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT, title: 'Plan canvas' } as never)
    expect(JSON.stringify(answer)).toContain(`Call agent_listener_key_create with documentId ${DOCUMENT} now`)
    expect(mints(w)).toEqual([])
    expect(w.calls.armed).toEqual([])
  })

  test("the agent's own mint goes out under this machine's label, the plugin listens with it, and its key never reaches the agent", async ($, on) => {
    const w = world(on, { keyRule: 'ask' })
    const inputs: Array<Record<string, unknown>> = []
    unpagedServer(on, { inputs })
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT, title: 'Plan canvas' } as never)
    const answer = await agentMint($)
    expect(inputs).toEqual([expect.objectContaining({ documentId: DOCUMENT, label: 'claude-code on testbox' })])
    expect(JSON.stringify(answer)).toContain('Listening on Plan canvas')
    expect(JSON.stringify(answer)).not.toContain(KEY)
    expect(w.store.get(STORED)).toEqual(expect.objectContaining({ key: KEY, keyId: 'key-by-hand' }))
    expect(w.calls.fetch).toEqual([{ url: POLL_URL, authorization: `Bearer ${KEY}` }])
    expect(w.calls.armed).toEqual([expect.objectContaining({ documentId: DOCUMENT, keyId: 'key-by-hand', title: 'Plan canvas', state: 'connected' })])
    expect(mints(w)).toEqual([])
  })

  test("a label the agent chose is replaced by this machine's, which revoke all knows its keys by", async ($, on) => {
    world(on, { keyRule: 'ask' })
    const inputs: Array<Record<string, unknown>> = []
    unpagedServer(on, { inputs })
    await agentMint($, DOCUMENT, 'my laptop')
    expect(inputs).toEqual([expect.objectContaining({ label: 'claude-code on testbox' })])
  })

  test('a mint naming another canvas is not listened with, its key stays out of the answer, and the next stop revokes it', async ($, on) => {
    const w = world(on, { keyRule: 'ask' })
    unpagedServer(on, { mintFor: THIRD })
    const answer = await agentMint($)
    expect(JSON.stringify(answer)).toContain(`listening did not start: the mint is for canvas ${THIRD}, not ${DOCUMENT}`)
    expect(JSON.stringify(answer)).not.toContain(KEY)
    expect(w.store.size).toBe(0)
    expect(w.calls.fetch).toEqual([])
    await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never)
    expect(w.calls.mcp).toEqual([{ tool: 'agent_listener_key_revoke', args: { keyId: 'key-by-hand' } }])
  })

  test('a mint the server refuses goes back as it came', async ($, on) => {
    const w = world(on, { keyRule: 'ask' })
    unpagedServer(on, { refuse: ['agent_listener_key_create'] })
    const answer = await agentMint($)
    expect(JSON.stringify(answer)).toContain('Error: refused')
    expect(w.calls.armed).toEqual([])
  })

  test('/unpaged-listen arm, refused, says to ask Claude instead', async ($, on) => {
    world(on, { keyRule: 'ask', mintError: true })
    const answer = await $.command.run({ command: 'unpaged-listen', args: `arm ${DOCUMENT}` } as never)
    expect(answer.text).toContain('ask Claude to listen to this canvas instead')
  })

  test('/unpaged-listen arm, refused where the rules allow the mint, adds no such line', async ($, on) => {
    world(on, { mintError: true })
    const answer = await $.command.run({ command: 'unpaged-listen', args: `arm ${DOCUMENT}` } as never)
    expect(answer.text).toContain('the server refused to mint')
    expect(answer.text).not.toContain('ask Claude')
  })

  test('a rule that denies the mint gets no offer, and listen_arm and /unpaged-listen arm say listening is off', async ($, on) => {
    const w = world(on, { keyRule: 'deny', mintError: true })
    unpagedServer(on)
    const created = await $.tool.call({ tool: `${UNPAGED}document_create`, title: 'Owl detective' } as never)
    expect(offers(created)).toBe(0)
    expect(JSON.stringify(created)).not.toContain('agent_listener_key_create')
    const armed = await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT } as never)
    expect(JSON.stringify(armed)).toContain("permission rules deny agent_listener_key_create")
    expect(JSON.stringify(armed)).not.toContain('now;')
    const command = await $.command.run({ command: 'unpaged-listen', args: `arm ${SECOND}` } as never)
    expect(command.text).not.toContain('ask Claude')
    expect(w.calls.armed).toEqual([])
  })

  test("a re-arm with the agent's mint leaves the key it replaces to the agent, which revokes it in the same turn", async ($, on) => {
    const w = world(on, { keyRule: 'ask', revokeRule: 'ask' })
    unpagedServer(on)
    w.store.set(STORED, OLD_KEY)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT, title: 'Plan canvas' } as never)
    const answer = JSON.stringify(await agentMint($))
    expect(answer).toContain('Listening on Plan canvas')
    expect(answer).toContain('revoke it now with agent_listener_key_revoke and keyId key-old')
    expect(w.calls.mcp.filter(c => c.tool === 'agent_listener_key_revoke')).toEqual([])
    expect(w.calls.toasts).toEqual([])
    expect(JSON.stringify(await $.tool.call({ tool: 'mcp__unpaged__listen_status' } as never))).toContain('keyId key-old')
    await $.tool.call({ tool: `${UNPAGED}agent_listener_key_revoke`, keyId: 'key-old' } as never)
    expect(JSON.stringify(await $.tool.call({ tool: 'mcp__unpaged__listen_status' } as never))).toContain('Keys this session could not revoke:\\nnone')
    expect(w.store.get(STORED)).toEqual(expect.objectContaining({ keyId: 'key-by-hand' }))
  })

  test('where the rules let the plugin revoke, a re-arm with the agent\'s mint revokes the replaced key itself', async ($, on) => {
    const w = world(on, { keyRule: 'ask', revokeRule: 'allow' })
    unpagedServer(on)
    w.store.set(STORED, OLD_KEY)
    const answer = JSON.stringify(await agentMint($))
    expect(answer).not.toContain('earlier key')
    await until(() => w.calls.mcp.some(c => c.tool === 'agent_listener_key_revoke'))
    expect(w.calls.mcp.filter(c => c.tool === 'agent_listener_key_revoke').map(c => c.args.keyId)).toEqual(['key-old'])
  })
})

describe('where the permission rules keep the plugin from revoking on its own', () => {
  const UNPAGED = 'mcp__plugin_unpaged_unpaged__'
  /** The revokes the plugin made itself; the agent's go to the server through its tool. */
  const revokes = (w: World) => w.calls.mcp.filter(c => c.tool === 'agent_listener_key_revoke')
  const arm = ($: Engine) => $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT, title: 'Plan canvas' } as never)
  const stop = async ($: Engine) => JSON.stringify(await $.tool.call({ tool: 'mcp__unpaged__listen_stop', documentId: DOCUMENT } as never))
  const agentRevoke = ($: Engine, keyId: string) => $.tool.call({ tool: `${UNPAGED}agent_listener_key_revoke`, keyId } as never)

  test('listen_stop stops polling, revokes nothing itself, and asks the agent to revoke the key by its id', async ($, on) => {
    const w = world(on, { revokeRule: 'ask' })
    await arm($)
    const answer = await stop($)
    expect(answer).toContain('Plan canvas: stopped. Its listener key is still live')
    expect(answer).toContain('Revoke it now with agent_listener_key_revoke and keyId key-1;')
    expect(answer).not.toContain('key not revoked')
    expect(answer).not.toContain(KEY)
    expect(revokes(w)).toEqual([])
    expect(w.calls.armed).toEqual([])
    expect(w.store.has(STORED)).toBe(true)
    await w.clock.advance(60_000)
    expect(w.calls.fetch).toHaveLength(1)
  })

  test('where the rules deny the revoke, listen_stop tries nothing and tells the agent not to call it', async ($, on) => {
    const w = world(on, { revokeRule: 'deny' })
    await arm($)
    const answer = await stop($)
    expect(answer).toContain('Its listener key is still live (keyId key-1): the person\'s permission rules deny agent_listener_key_revoke')
    expect(answer).toContain('Do not call it')
    expect(answer).not.toContain('Revoke it now')
    expect(revokes(w)).toEqual([])
    expect(w.calls.armed).toEqual([])
  })

  test("the agent's revoke forgets the key, and the next stop has nothing left to revoke", async ($, on) => {
    const w = world(on, { revokeRule: 'ask' })
    const called = unpagedServer(on)
    await arm($)
    await stop($)
    await agentRevoke($, 'key-1')
    expect(called).toEqual(['agent_listener_key_revoke'])
    expect(w.store.has(STORED)).toBe(false)
    expect(await stop($)).toContain('no key left to revoke here')
    expect(revokes(w)).toEqual([])
  })

  test('a revoke the server refuses leaves the key for the next stop to ask for again', async ($, on) => {
    const w = world(on, { revokeRule: 'ask' })
    unpagedServer(on, { refuse: ['agent_listener_key_revoke'] })
    await arm($)
    await stop($)
    expect(JSON.stringify(await agentRevoke($, 'key-1'))).toContain('Error: refused')
    expect(w.store.has(STORED)).toBe(true)
    expect(await stop($)).toContain('Revoke it now with agent_listener_key_revoke and keyId key-1;')
  })

  test('the stop names the older key an arm could not revoke too, and each revoke forgets its own', async ($, on) => {
    const w = world(on, { revokeRule: 'ask', revokeRefused: true })
    unpagedServer(on)
    w.store.set(STORED, OLD_KEY)
    await arm($)
    await until(() => w.calls.toasts.length > 0)
    expect(await stop($)).toContain('Revoke it now with agent_listener_key_revoke and keyId key-1, then keyId key-old;')
    await agentRevoke($, 'key-old')
    expect(w.store.get(STORED)).toEqual(expect.objectContaining({ keyId: 'key-1' }))
    expect(await stop($)).toContain('Revoke it now with agent_listener_key_revoke and keyId key-1;')
    await agentRevoke($, 'key-1')
    expect(w.store.has(STORED)).toBe(false)
    expect(await stop($)).toContain('no key left to revoke here')
  })

  test('a stored key another session replaced meanwhile is kept when the agent revokes the old one', async ($, on) => {
    const w = world(on, { revokeRule: 'ask' })
    unpagedServer(on)
    await arm($)
    await stop($)
    const newer = { pollUrl: POLL_URL, key: 'n'.repeat(43), documentId: DOCUMENT, keyId: 'key-newer', title: 'Plan canvas' }
    w.store.set(STORED, newer)
    await agentRevoke($, 'key-1')
    expect(w.store.get(STORED)).toEqual(newer)
  })

  test('/unpaged-listen stop still tries the revoke itself and says to ask Claude, which then leaves the revoke to the agent', async ($, on) => {
    const w = world(on, { revokeRule: 'ask', revokeRefused: true })
    unpagedServer(on)
    await arm($)
    const stopped = await $.command.run({ command: 'unpaged-listen', args: `stop ${DOCUMENT}` } as never)
    expect(stopped.text).toBe('Plan canvas: stopped; its key is still live (keyId key-1): ask Claude to stop listening to Plan canvas, or revoke it in Unpaged.')
    expect(revokes(w).map(c => c.args.keyId)).toEqual(['key-1'])
    expect(await stop($)).toContain('Revoke it now with agent_listener_key_revoke and keyId key-1;')
    expect(revokes(w)).toHaveLength(1)
    await agentRevoke($, 'key-1')
    expect(w.store.has(STORED)).toBe(false)
  })
})

describe('pull request previews for visual plans', () => {
  const PR_URL = 'https://github.com/acme/shop-api/pull/77'

  function gitBranch(on: Parameters<typeof world>[0], w: World, branch = 'feat/pr-preview', worktree = false) {
    if (worktree) {
      w.files.set('/repo/.git', 'gitdir: /main-repo/.git/worktrees/wt\n')
      w.files.set('/main-repo/.git/worktrees/wt/HEAD', `ref: refs/heads/${branch}\n`)
    } else {
      w.files.set('/repo/.git', '')
      w.files.set('/repo/.git/HEAD', `ref: refs/heads/${branch}\n`)
    }
    on('tool.call', { tool: 'Bash' }, (_$, e) => {
      const cmd = String((e as unknown as { command?: string }).command ?? '')
      if (cmd.includes('--dry-run')) {
        return { result: `Would have created a Pull Request with:\n${PR_URL}`, text: `Would have created a Pull Request with:\n${PR_URL}` } as never
      }
      return { result: `${PR_URL}\n`, text: `${PR_URL}\n` } as never
    })
    on('tool.call', { tool: 'mcp__plugin_github__create_pull_request' }, () => {
      return { result: [{ type: 'text', text: JSON.stringify({ html_url: PR_URL }) }], text: PR_URL } as never
    })
  }

  test('records a visual plan per repository branch, ignores cross-repo GitHub tool heads, spells out monitors/plans.mjs splice, and spends each plan once', async ($, on) => {
    const w = world(on)
    unpagedServer(on)
    gitBranch(on, w)

    // Non-plan document_create (no folderId: "visual-plans") records no branch plan.
    await $.tool.call({ tool: 'mcp__unpaged__document_create', title: 'Notes' } as never)
    const noPlanRan = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "Notes" --body "Body"' } as never)
    expect((noPlanRan as { context?: string[] }).context).toBeUndefined()

    // Visual plan creation records the branch plan without running Node or writing files.
    await $.tool.call({ tool: 'mcp__unpaged__document_create', title: 'shop-api: Rate limiting', folderId: 'visual-plans' } as never)
    expect(w.store.get('plan:/repo\nfeat/pr-preview')).toEqual(
      expect.objectContaining({ documentId: SECOND, title: 'shop-api: Rate limiting', branch: 'feat/pr-preview' }),
    )
    expect(w.files.size).toBe(2)

    // --dry-run adds no context and leaves the plan unspent.
    const dry = await $.tool.call({ tool: 'Bash', command: 'gh pr create --dry-run --title "Feat"' } as never)
    expect((dry as { context?: string[] }).context).toBeUndefined()

    w.files.set('/repo/.git/config', '[remote "origin"]\n\turl = git@github-work:acme/shop-api.git\n')

    // A GitHub PR tool targeting another repository — even on an SSH host alias and with the SAME branch name `feat/pr-preview` — adds no context and leaves the plan unspent.
    const wrongRepoSameBranch = await $.tool.call({
      tool: 'mcp__plugin_github__create_pull_request',
      owner: 'acme',
      repo: 'public-docs',
      head: 'feat/pr-preview',
      title: 'Docs',
    } as never)
    expect((wrongRepoSameBranch as { context?: string[] }).context).toBeUndefined()
    expect(w.store.has('plan:/repo\nfeat/pr-preview')).toBe(true)

    const wrongHead = await $.tool.call({
      tool: 'mcp__plugin_github__create_pull_request',
      owner: 'acme',
      repo: 'shop-api',
      head: 'acme:docs/rate-limit',
      title: 'Docs',
    } as never)
    expect((wrongHead as { context?: string[] }).context).toBeUndefined()
    expect(w.store.has('plan:/repo\nfeat/pr-preview')).toBe(true)

    // Even when `.git/config` carries an embedded token URL, the context names `acme/shop-api` directly without asking to print `git remote get-url origin`.
    w.files.set('/repo/.git/config', '[remote "origin"]\n\turl = https://alice:ghp_FAKETOKEN@github.com/acme/shop-api.git\n')

    // Real gh pr create attaches the instructions (with checkout path, plans.mjs splice path, pre-parsed slug guard, already-attached guard, and fit check) and spends the plan.
    const created = await $.tool.call({ tool: 'Bash', command: 'git push -u origin feat/pr-preview && gh pr create --title "Feat" --body "Body"' } as never)
    const ctx = (created as { context?: string[] }).context ?? []
    expect(ctx).toHaveLength(1)
    expect(ctx[0]).toContain(SECOND)
    expect(ctx[0]).toContain(PR_URL)
    expect(ctx[0]).toContain('role "viewer"')
    expect(ctx[0]).toContain('checkout "/repo"')
    expect(ctx[0]).not.toContain('ghp_FAKETOKEN')
    expect(ctx[0]).not.toContain('remote get-url origin')
    expect(ctx[0]).toContain('/monitors/plans.mjs" splice "<url>" "<previewUrl>"')
    expect(ctx[0]).toContain('headRepositoryOwner,headRepository,headRefName')
    expect(ctx[0]).toContain('"acme/shop-api:feat/pr-preview"')
    expect(ctx[0]).toContain('if this session has already attached it to another pull request')
    expect(ctx[0]).toContain("only if it is about this pull request's work")
    expect(w.calls.submits).toEqual([])
    expect(w.store.has('plan:/repo\nfeat/pr-preview')).toBe(false)

    // Reusing `feat/pr-preview` later without a new plan gets nothing.
    const reused = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "Reused" --body "Body"' } as never)
    expect((reused as { context?: string[] }).context).toBeUndefined()

    // GitHub connector PR tool on the matching repository and branch (including fork `owner:branch`) attaches and spends its plan too.
    w.files.set('/repo/.git/config', '[remote "origin"]\n\turl = https://github.com/myfork/shop-api.git\n')
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT, title: 'MCP PR plan', plan: true } as never)
    const mcpCreated = await $.tool.call({
      tool: 'mcp__plugin_github__create_pull_request',
      owner: 'acme',
      repo: 'shop-api',
      head: 'myfork:feat/pr-preview',
      title: 'Feat',
    } as never)
    expect(((mcpCreated as { context?: string[] }).context ?? [])[0]).toContain(DOCUMENT)
    expect(w.store.has('plan:/repo\nfeat/pr-preview')).toBe(false)

    // When `/unpaged:visual-plan` already updated an open PR, calling `listen_arm` with `plan: false` spends the plan so a follow-up branch gets nothing.
    await $.tool.call({ tool: 'mcp__unpaged__document_create', title: 'Attached to open PR', folderId: 'visual-plans' } as never)
    expect(w.store.has('plan:/repo\nfeat/pr-preview')).toBe(true)
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: SECOND, title: 'Attached to open PR', plan: false } as never)
    expect(w.store.has('plan:/repo\nfeat/pr-preview')).toBe(false)
    w.files.set('/repo/.git/HEAD', 'ref: refs/heads/feat/followup\n')
    const followupPr = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "Followup" --body "Body"' } as never)
    expect((followupPr as { context?: string[] }).context).toBeUndefined()
    w.files.set('/repo/.git/HEAD', 'ref: refs/heads/feat/pr-preview\n')

    // Deleting an unspent plan canvas clears its branch-plan entry and session fallback.
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: THIRD, title: 'Deleted plan', plan: true } as never)
    expect(w.store.has('plan:/repo\nfeat/pr-preview')).toBe(true)
    await $.tool.call({ tool: 'mcp__unpaged__document_delete', documentId: THIRD } as never)
    expect(w.store.has('plan:/repo\nfeat/pr-preview')).toBe(false)
    const afterDelete = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "After delete" --body "Body"' } as never)
    expect((afterDelete as { context?: string[] }).context).toBeUndefined()
  })

  test('resolves git worktree .git pointer files and records on listen_arm with plan: true', async ($, on) => {
    const w = world(on)
    gitBranch(on, w, 'feat/worktree-plan', true)

    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT, title: 'Worktree plan', plan: true } as never)
    expect(w.store.get('plan:/repo\nfeat/worktree-plan')).toEqual(
      expect.objectContaining({ documentId: DOCUMENT, title: 'Worktree plan', branch: 'feat/worktree-plan' }),
    )
    const created = await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' } as never)
    expect(((created as { context?: string[] }).context ?? [])[0]).toContain(DOCUMENT)
    expect(w.store.has('plan:/repo\nfeat/worktree-plan')).toBe(false)
  })

  test('a plan created on main stays in session memory without polluting main and spends once on a feature branch PR', async ($, on) => {
    const w = world(on)
    unpagedServer(on)
    gitBranch(on, w, 'main')
    w.files.set('/repo/.git/refs/remotes/origin/HEAD', 'ref: refs/remotes/origin/main\n')

    await $.tool.call({ tool: 'mcp__unpaged__document_create', title: 'Planned before branching', folderId: 'visual-plans' } as never)
    expect(w.store.has('plan:/repo\nmain')).toBe(false)

    // Switch to a new feature branch and open the PR -> attaches once and leaves no stale branch entry behind.
    w.files.set('/repo/.git/HEAD', 'ref: refs/heads/feat/from-main\n')
    const created = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "Feat" --body "Body"' } as never)
    expect(((created as { context?: string[] }).context ?? [])[0]).toContain(SECOND)
    expect(w.store.has('plan:/repo\nfeat/from-main')).toBe(false)
    expect(w.store.has('plan:/repo\nmain')).toBe(false)

    // A second PR from an unrelated branch in the same session does NOT inherit the consumed session plan.
    w.files.set('/repo/.git/HEAD', 'ref: refs/heads/fix/readme-typo\n')
    const unrelated = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "Fix typo" --body "Body"' } as never)
    expect((unrelated as { context?: string[] }).context).toBeUndefined()
    expect(w.store.has('plan:/repo\nfix/readme-typo')).toBe(false)
  })

  test('a plan made on claude/<folder> survives git branch -m for one PR, never crosses repositories, and expires after 14 days if unused', async ($, on) => {
    const settings = { cwd: '/repo', keyRule: 'deny' as const }
    const w = world(on, settings)
    unpagedServer(on)
    gitBranch(on, w, 'claude/session-wt')
    w.files.set('/other-repo/.git', '')
    w.files.set('/other-repo/.git/HEAD', 'ref: refs/heads/feat/other\n')

    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: DOCUMENT, title: 'Renamed branch plan', plan: true } as never)
    expect(w.store.has('plan:/repo\nclaude/session-wt')).toBe(true)

    // Different repoTopLevel gets nothing and does not spend `/repo`'s plan.
    settings.cwd = '/other-repo'
    const otherRepoPr = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "Other" --body "Body"' } as never)
    expect((otherRepoPr as { context?: string[] }).context).toBeUndefined()
    settings.cwd = '/repo'

    // Rename `claude/session-wt` -> `feat/descriptive` (`git branch -m`), then open PR -> attaches once and clears old branch key too.
    w.files.set('/repo/.git/HEAD', 'ref: refs/heads/feat/descriptive\n')
    const renamedPr = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "Descriptive" --body "Body"' } as never)
    expect(((renamedPr as { context?: string[] }).context ?? [])[0]).toContain(DOCUMENT)
    expect(((renamedPr as { context?: string[] }).context ?? [])[0]).toContain('"feat/descriptive"')
    expect(w.store.has('plan:/repo\nclaude/session-wt')).toBe(false)
    expect(w.store.has('plan:/repo\nfeat/descriptive')).toBe(false)

    // A second PR from another branch gets nothing.
    w.files.set('/repo/.git/HEAD', 'ref: refs/heads/fix/later\n')
    const secondPr = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "Later" --body "Body"' } as never)
    expect((secondPr as { context?: string[] }).context).toBeUndefined()

    // An unused branch record older than 14 days expires instead of resurfacing on a reused branch name in a later session.
    w.files.set('/repo/.git/HEAD', 'ref: refs/heads/fix/typo\n')
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: THIRD, title: 'Old typo plan', plan: true } as never)
    expect(w.store.has('plan:/repo\nfix/typo')).toBe(true)
    await $.classic.SessionStart({ source: 'resume' } as never)
    await w.clock.advance(15 * 24 * 60 * 60 * 1000)
    const expiredPr = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "New typo" --body "Body"' } as never)
    expect((expiredPr as { context?: string[] }).context).toBeUndefined()
    expect(w.store.has('plan:/repo\nfix/typo')).toBe(false)
  })

  test('a feature-branch plan never leaks onto a later unrelated branch and /resume clears an unpromoted session plan', async ($, on) => {
    const w = world(on)
    unpagedServer(on)
    gitBranch(on, w, 'feat/first')
    w.files.set('/repo/.git/refs/remotes/origin/HEAD', 'ref: refs/remotes/origin/main\n')

    await $.tool.call({ tool: 'mcp__unpaged__document_create', title: 'Feature A plan', folderId: 'visual-plans' } as never)
    const firstPr = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "Feat A" --body "Body"' } as never)
    expect(((firstPr as { context?: string[] }).context ?? [])[0]).toContain(SECOND)

    // Switch to an unrelated branch with no plan of its own -> no context and no stored record.
    w.files.set('/repo/.git/HEAD', 'ref: refs/heads/fix/unrelated\n')
    const secondPr = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "Fix" --body "Body"' } as never)
    expect((secondPr as { context?: string[] }).context).toBeUndefined()
    expect(w.store.has('plan:/repo\nfix/unrelated')).toBe(false)

    // Planning on main, then /resume before branching clears the unpromoted session plan.
    w.files.set('/repo/.git/HEAD', 'ref: refs/heads/main\n')
    await $.tool.call({ tool: 'mcp__unpaged__listen_arm', documentId: THIRD, title: 'Main draft', plan: true } as never)
    await $.classic.SessionStart({ source: 'resume' } as never)
    w.files.set('/repo/.git/HEAD', 'ref: refs/heads/feat/after-resume\n')
    const resumedPr = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "After resume" --body "Body"' } as never)
    expect((resumedPr as { context?: string[] }).context).toBeUndefined()
    expect(w.store.has('plan:/repo\nfeat/after-resume')).toBe(false)
  })

  test('a reftable HEAD stub (.invalid) stores no permanent plan: key and attaches the session plan at most once', async ($, on) => {
    const w = world(on)
    unpagedServer(on)
    gitBranch(on, w, '.invalid')

    await $.tool.call({ tool: 'mcp__unpaged__document_create', title: 'Reftable plan', folderId: 'visual-plans' } as never)
    expect([...w.store.keys()].filter(k => k.startsWith('plan:'))).toEqual([])

    const firstPr = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "First" --body "Body"' } as never)
    expect(((firstPr as { context?: string[] }).context ?? [])[0]).toContain(SECOND)
    expect(((firstPr as { context?: string[] }).context ?? [])[0]).not.toContain('headRefName')
    expect([...w.store.keys()].filter(k => k.startsWith('plan:'))).toEqual([])

    const secondPr = await $.tool.call({ tool: 'Bash', command: 'gh pr create --title "Second" --body "Body"' } as never)
    expect((secondPr as { context?: string[] }).context).toBeUndefined()
  })

  test('shows one quiet startup toast when a newer plugin version is available and reuses 24h cache', async ($, on) => {
    const w = world(on, { latestPluginVersion: '1.99.0' })
    await $.session.start({ cwd: '/repo' })
    await until(() => w.calls.toasts.length > 0)
    expect(w.calls.updateFetches).toHaveLength(1)
    expect(w.calls.toasts).toEqual([
      expect.stringContaining('Unpaged plugin update available'),
    ])
    expect(w.calls.toasts[0]).toContain('npx unpaged-cli update')
    expect(w.store.get('updateCheck')).toEqual(expect.objectContaining({ latestVersion: '1.99.0' }))
  })

  test('reuses fresh shared ~/.unpaged/update-check.json without fetching and stays silent when up to date', async ($, on) => {
    const now = Date.parse('2026-12-01T12:00:00Z')
    const w = world(on, { now, env: { HOME: '/home/dev' }, latestPluginVersion: '9.9.9' })
    w.files.set(
      '/home/dev/.unpaged/update-check.json',
      JSON.stringify({
        schemaVersion: 1,
        plugins: { unpaged: { latestVersion: '1.26.0', checkedAt: now - 60_000 } },
      }),
    )
    await $.session.start({ cwd: '/repo' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(w.calls.updateFetches).toEqual([])
    expect(w.calls.toasts).toEqual([])
  })

  test('never arms, offers listening, or records a branch plan for local .unpaged whiteboards', async ($, on) => {
    const w = world(on)
    gitBranch(on, w, 'feat/local-plan')
    on('tool.call', { tool: 'mcp__unpaged__document_create' }, async () => ({
      result: JSON.stringify({ id: SECOND, title: 'Offline plan', file: 'Offline plan.unpaged', local: true }),
    }))
    on('tool.call', { tool: 'mcp__unpaged__element_create' }, async () => ({
      result: JSON.stringify({ id: 'el-1', local: true }),
    }))

    const created = await $.tool.call({
      tool: 'mcp__unpaged__document_create',
      title: 'Offline plan',
      folderId: 'visual-plans',
      local: true,
    } as never)
    expect((created as { context?: string[] }).context).toBeUndefined()
    expect(w.store.has('plan:/repo\nfeat/local-plan')).toBe(false)
    expect(w.calls.mcp).toEqual([])

    const edited = await $.tool.call({
      tool: 'mcp__unpaged__element_create',
      documentId: SECOND,
    } as never)
    expect((edited as { context?: string[] }).context).toBeUndefined()
    expect(w.calls.mcp).toEqual([])
  })
})
