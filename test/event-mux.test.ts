import { beforeEach, test, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { connectEvents } from '../src/backends/opencode/event-mux.ts'
import { createV2Translator } from '../src/backends/opencode/event-v2.ts'
import { parseSseChunk } from '../src/backends/opencode/sse.ts'
import { resetOpencodeApiMemo } from '../src/backends/opencode/client.ts'
import { waitForExpect } from './helpers.ts'

// Tests here reuse base URLs, and the API-version answer is memoised per URL module-wide.
beforeEach(resetOpencodeApiMemo)

test('parseSseChunk yields JSON payloads from data: lines, keeps partial tail', () => {
  const { events, rest } = parseSseChunk('data: {"type":"session.status"}\n\ndata: {"ty')
  expect(events).toEqual([{ type: 'session.status' }])
  expect(rest).toBe('data: {"ty')
})

test('parseSseChunk frames CRLF line endings (proxied/spec-compliant server)', () => {
  const { events, rest } = parseSseChunk('data: {"type":"a"}\r\n\r\ndata: {"type":"b"}\r\n\r\ndata: {"ty')
  expect(events).toEqual([{ type: 'a' }, { type: 'b' }])
  expect(rest).toBe('data: {"ty')
})

test('parseSseChunk skips malformed JSON without throwing', () => {
  const { events } = parseSseChunk('data: {nope}\n\ndata: {"type":"ok"}\n\n')
  expect(events).toEqual([{ type: 'ok' }])
})

test('connectEvents streams events to onEvent with directory', async () => {
  const chunks = ['data: {"type":"server.connected"}\n\n', 'data: {"type":"session.status","properties":{"sessionID":"s1","status":{"type":"busy"}}}\n\n']
  const body = (async function* () { for (const c of chunks) yield new TextEncoder().encode(c) })()
  const fetchImpl = vi.fn(() => Promise.resolve({ ok: true, body })) as any
  const onEvent = vi.fn()
  const conn = connectEvents({ host: '127.0.0.1', port: 4801, directory: '/repos/repoA' }, { fetchImpl, onEvent, onOffline: vi.fn(), onOnline: vi.fn(), reconnect: false })
  await conn.done
  expect(onEvent).toHaveBeenCalledWith('/repos/repoA', { type: 'server.connected' })
  expect(onEvent).toHaveBeenCalledWith('/repos/repoA', expect.objectContaining({ type: 'session.status' }))
})

test('connectEvents reports offline on connect failure', async () => {
  const fetchImpl = vi.fn(() => Promise.reject(new Error('ECONNREFUSED')))
  const onOffline = vi.fn()
  const conn = connectEvents({ host: '127.0.0.1', port: 4801, directory: '/repos/repoA' }, { fetchImpl, onEvent: vi.fn(), onOffline, onOnline: vi.fn(), reconnect: false })
  await conn.done
  expect(onOffline).toHaveBeenCalledWith('/repos/repoA')
})

test('fetchImpl receives the directory-scoped event URL and an abort signal', async () => {
  const fetchImpl = vi.fn(() => Promise.reject(new Error('nope')))
  const conn = connectEvents({ host: 'h', port: 1, directory: '/repos/r' }, { fetchImpl, onEvent: vi.fn(), onOffline: vi.fn(), onOnline: vi.fn(), reconnect: false })
  await conn.done
  expect(fetchImpl).toHaveBeenCalledWith('http://h:1/event?directory=%2Frepos%2Fr', expect.objectContaining({ signal: expect.any(AbortSignal) }))
})

test('multi-byte UTF-8 split across chunks decodes correctly', async () => {
  const bytes = new TextEncoder().encode('data: {"type":"café"}\n\n')
  const splitAt = bytes.length - 5 // splits inside the multi-byte é
  const body = (async function* () { yield bytes.slice(0, splitAt); yield bytes.slice(splitAt) })()
  const fetchImpl = vi.fn(() => Promise.resolve({ ok: true, body })) as any
  const onEvent = vi.fn()
  const conn = connectEvents({ host: 'h', port: 1, directory: '/repos/r' }, { fetchImpl, onEvent, onOffline: vi.fn(), onOnline: vi.fn(), reconnect: false })
  await conn.done
  expect(onEvent).toHaveBeenCalledWith('/repos/r', { type: 'café' })
})

// Deterministic rather than timed: the old form measured performance.now() around stop() and
// asserted "< 500ms", which is a wall-clock guess that a loaded machine can lose. Under frozen fake
// timers, `done` settling at all proves the abort woke the backoff — a stop that waited for the
// 1000ms timer could never resolve here, because that timer is never advanced.
test('stop() during backoff resolves done without waiting out the backoff, and makes no further attempts', async () => {
  vi.useFakeTimers()
  try {
    let calls = 0
    // Counts stream attempts only: each attempt first asks /api/info, which is down too and so never memoised.
    const fetchImpl = vi.fn((url: any) => { if (String(url).includes('/event')) calls++; return Promise.reject(new Error('down')) })
    const conn = connectEvents({ host: 'h', port: 1, directory: '/repos/r' }, { fetchImpl, onEvent: vi.fn(), onOffline: vi.fn(), onOnline: vi.fn(), reconnect: true })
    await vi.advanceTimersByTimeAsync(0) // first attempt fails and enters backoff; no time passes
    conn.stop()
    await conn.done
    expect(calls).toBe(1)
    expect(vi.getTimerCount()).toBe(0) // the backoff timer was cleared, not left pending
  } finally {
    vi.useRealTimers()
  }
})

// A half-open connection (laptop sleep, VPN flap) delivers no bytes and no error, so without a
// deadline the read sits there until undici's implicit ~300s bodyTimeout with the project frozen.
test('a stream that goes silent trips the idle deadline instead of waiting forever', async () => {
  const encode = (s: string) => new TextEncoder().encode(s)
  const body = (async function* () {
    yield encode('data: {"type":"server.connected"}\n\n')
    await new Promise(() => {}) // half-open: never another byte, never an error
  })()
  const fetchImpl = vi.fn(() => Promise.resolve({ ok: true, body })) as any
  const onEvent = vi.fn()
  const onOffline = vi.fn()
  const conn = connectEvents(
    { host: 'h', port: 1, directory: '/repos/r' },
    { fetchImpl, onEvent, onOffline, onOnline: vi.fn(), reconnect: false, idleMs: 5 },
  )
  await conn.done // would hang without the deadline
  expect(onEvent).toHaveBeenCalledWith('/repos/r', { type: 'server.connected' })
  expect(onOffline).toHaveBeenCalledWith('/repos/r') // takes the existing reconnect path, not a new one
})

test('the idle deadline is re-armed by every chunk, so a slow but live stream survives it', async () => {
  vi.useFakeTimers()
  try {
    const encode = (s: string) => new TextEncoder().encode(s)
    let release: any
    const body = (async function* () {
      yield encode('data: {"type":"a"}\n\n')
      await new Promise((r) => { release = r })
      yield encode('data: {"type":"b"}\n\n')
      await new Promise(() => {})
    })()
    const fetchImpl = vi.fn(() => Promise.resolve({ ok: true, body })) as any
    const onEvent = vi.fn()
    const onOffline = vi.fn()
    const conn = connectEvents(
      { host: 'h', port: 1, directory: '/repos/r' },
      { fetchImpl, onEvent, onOffline, onOnline: vi.fn(), reconnect: false, idleMs: 1000 },
    )
    await vi.advanceTimersByTimeAsync(900) // quiet, but inside the deadline
    release()
    await vi.advanceTimersByTimeAsync(900) // 1800ms connected, only 900ms since the last chunk
    expect(onEvent).toHaveBeenCalledTimes(2)
    expect(onOffline).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200) // now 1100ms of silence — the deadline fires
    await conn.done
    expect(onOffline).toHaveBeenCalledWith('/repos/r')
  } finally {
    vi.useRealTimers()
  }
})

test('backoff sleep removes its abort listener when the timer elapses', async () => {
  vi.useFakeTimers()
  const fetchImpl = vi.fn(() => Promise.reject(new Error('down')))
  const conn = connectEvents({ host: 'h', port: 1, directory: '/repos/r' }, { fetchImpl, onEvent: vi.fn(), onOffline: vi.fn(), onOnline: vi.fn(), reconnect: true })
  await vi.advanceTimersByTimeAsync(0) // let the first failure reach its backoff before spies install
  const addSpy = vi.spyOn(AbortSignal.prototype, 'addEventListener')
  const removeSpy = vi.spyOn(AbortSignal.prototype, 'removeEventListener')
  await vi.advanceTimersByTimeAsync(1000) // cycle 1 backoff elapses
  await vi.advanceTimersByTimeAsync(2000) // cycle 2
  await vi.advanceTimersByTimeAsync(4000) // cycle 3
  const added = addSpy.mock.calls.filter(([type]) => type === 'abort').length
  const removed = removeSpy.mock.calls.filter(([type]) => type === 'abort').length
  expect(added).toBe(removed) // every elapsed timer removed its listener
  conn.stop()
  await conn.done
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// #184: 2.x's one server-wide stream, cut to a directory by v2Filter. The transcript is a live
// recording from opencode 2.3.2 (paths rewritten to /fv): sessions created in /fv/repo (mine), /fv
// (foreign) and /fv/repo-link (a symlink to repo), a rename and a `!` shell in mine, a rename of the
// foreign one, then all three deleted. Renames and deletes carry no location.
const transcript = readFileSync(join(import.meta.dirname, 'fixtures', 'opencode-2.3.2-events.sse'), 'utf8')
const MINE = 'ses_e09924833ffeym6fKgnk261ATw'
const FOREIGN = 'ses_e099247e8ffeDhdud5GOTg1DX2'

const v2Server = ({ listed = [] as string[], frames = transcript }: { listed?: string[]; frames?: string } = {}) => {
  const order: string[] = []
  const fetchImpl = vi.fn((url: string) => {
    const path = new URL(url).pathname
    order.push(path)
    const json = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
    if (path === '/api/info') return json({ version: '2.3.2', pid: 1 })
    if (path === '/api/session') return json({ data: listed.map((id) => ({ id, location: { directory: '/fv/repo' }, time: {} })) })
    if (path === '/api/event') {
      // Split mid-frame, as a socket would.
      const body = (async function* () { for (let i = 0; i < frames.length; i += 97) yield new TextEncoder().encode(frames.slice(i, i + 97)) })()
      return Promise.resolve({ ok: true, status: 200, body })
    }
    return Promise.reject(new Error(`unexpected ${path}`))
  })
  return { fetchImpl: fetchImpl as any, order }
}
const replay = async (directory: string, server = v2Server()) => {
  const events: any[] = []
  await connectEvents({ host: '127.0.0.1', port: 4802, directory }, { fetchImpl: server.fetchImpl, onEvent: (_d, e) => events.push(e), reconnect: false }).done
  return events
}
const sessionsIn = (events: any[]) => [...new Set(events.map((e) => e.properties?.sessionID ?? e.properties?.info?.id))]

test('2.x: the recorded stream reaches only its own directory, location-less renames and deletes included', async () => {
  const events = await replay('/fv/repo')
  expect(sessionsIn(events)).toEqual([MINE])
  expect(events).toContainEqual({ type: 'session.updated', properties: { info: { id: MINE, title: 'renamed', time: { updated: expect.any(Number) } } } })
  expect(events).toContainEqual({ type: 'message.updated', properties: { sessionID: MINE, info: { role: 'user' } } })
  expect(events.at(-1)).toEqual({ type: 'session.deleted', properties: { info: { id: MINE } } })
  // The foreign directory gets the foreign session and none of mine.
  expect(sessionsIn(await replay('/fv'))).toEqual([FOREIGN])
})

test('2.x: a roster directory spelled with a trailing slash still matches (2.x strips it)', async () => {
  expect(await replay('/fv/repo/')).toEqual(await replay('/fv/repo'))
})

test('2.x: the seed is listed after the stream opens, so a session made in between is not lost', async () => {
  const server = v2Server()
  await replay('/fv/repo', server)
  expect(server.order.indexOf('/api/event')).toBeLessThan(server.order.indexOf('/api/session'))
})

test('2.x: location-less frames pass for a listed session and drop for an unknown one; a nested form routes by its session', async () => {
  const frame = (o: object) => `data: ${JSON.stringify(o)}\n\n`
  const form = { id: 'frm_1', sessionID: 'ses_listed', title: 'Pick', fields: [{ key: 'q0', type: 'string', title: 'Fruit', options: [{ value: 'pear', label: 'pear' }] }] }
  const frames = [
    frame({ type: 'session.renamed', created: 5, data: { sessionID: 'ses_listed', title: 'kept' } }),
    frame({ type: 'session.renamed', created: 6, data: { sessionID: 'ses_unknown', title: 'dropped' } }),
    frame({ type: 'form.created', created: 7, data: { form } }),
    frame({ type: 'form.created', created: 8, data: { form: { ...form, id: 'frm_2', sessionID: 'ses_unknown' } } }),
  ].join('')
  const events = await replay('/fv/repo', v2Server({ listed: ['ses_listed'], frames }))
  expect(events.map((e) => e.type)).toEqual(['session.updated', 'question.asked'])
  expect(events[1].properties).toMatchObject({ id: 'frm_1', sessionID: 'ses_listed' })
})

test('2.x translator: the branches no recording reaches without a model', () => {
  const t = createV2Translator()
  const at = (type: string, data: object) => t({ type, created: 9, data })
  expect(at('permission.asked', { id: 'per_1', sessionID: 's', action: 'bash', resources: ['ls'] })).toEqual([{ type: 'permission.asked', properties: { id: 'per_1', sessionID: 's', permission: 'bash', patterns: ['ls'], metadata: undefined } }])
  t({ type: 'session.text.delta', data: { sessionID: 's', assistantMessageID: 'm', ordinal: 0, delta: 'Hel' } })
  expect(at('session.text.ended', { sessionID: 's', assistantMessageID: 'm', ordinal: 0, text: 'Hello' })).toEqual([{ type: 'message.part.updated', properties: { sessionID: 's', part: { type: 'text', id: 'm:0', text: 'Hello', messageID: 'm' } } }])
  // ended clears the accumulator: a later delta for the same part starts over
  expect(t({ type: 'session.text.delta', data: { sessionID: 's', assistantMessageID: 'm', ordinal: 0, delta: 'x' } })[0]).toMatchObject({ properties: { part: { text: 'x' } } })
  expect(at('form.cancelled', { sessionID: 's', id: 'frm_1' })).toEqual([{ type: 'question.rejected', properties: { sessionID: 's', requestID: 'frm_1' } }])
  expect(at('session.deleted', { sessionID: 's' })).toEqual([{ type: 'session.deleted', properties: { info: { id: 's' } } }])
  expect(at('session.inbox.enqueued', { sessionID: 's' })).toEqual([{ type: 'message.updated', properties: { sessionID: 's', info: { role: 'user' } } }, { type: 'session.updated', properties: { info: { id: 's', time: { updated: 9 } } } }])
  expect(at('session.step.started', { sessionID: 's', assistantMessageID: 'm2' })[0]).toEqual({ type: 'message.updated', properties: { sessionID: 's', info: { id: 'm2', role: 'assistant' } } })
  for (const type of ['session.step.ended', 'session.step.failed']) expect(at(type, { sessionID: 's' })).toEqual([{ type: 'session.updated', properties: { info: { id: 's', time: { updated: 9 } } } }])
})

test('2.x: a listing that fails after the stream opened releases the body and goes offline', async () => {
  const release = vi.fn(() => Promise.resolve({ done: true, value: undefined }))
  let sent = false
  const body = {
    [Symbol.asyncIterator]: () => ({
      next: () => (sent ? new Promise(() => {}) : ((sent = true), Promise.resolve({ done: false, value: new TextEncoder().encode('data: {"type":"server.connected","data":{}}\n\n') }))),
      return: release,
    }),
  }
  const fetchImpl = vi.fn((url: string) => {
    const path = new URL(url).pathname
    if (path === '/api/info') return Promise.resolve({ ok: true, json: () => Promise.resolve({ version: '2.3.2', pid: 1 }) })
    if (path === '/api/event') return Promise.resolve({ ok: true, status: 200, body })
    return Promise.reject(new Error('listing failed'))
  }) as any
  const onOffline = vi.fn()
  await connectEvents({ host: '127.0.0.1', port: 4803, directory: '/fv/repo' }, { fetchImpl, onEvent: vi.fn(), onOffline, reconnect: false }).done
  expect(release).toHaveBeenCalled()
  expect(onOffline).toHaveBeenCalledWith('/fv/repo')
})

test('2.x: stop() while the seed is being listed delivers nothing more', async () => {
  let listed!: (v: unknown) => void
  const fetchImpl = vi.fn((url: string) => {
    const path = new URL(url).pathname
    if (path === '/api/info') return Promise.resolve({ ok: true, json: () => Promise.resolve({ version: '2.3.2', pid: 1 }) })
    if (path === '/api/event') return Promise.resolve({ ok: true, status: 200, body: (async function* () { yield new TextEncoder().encode(transcript) })() })
    return new Promise((r) => { listed = r })
  }) as any
  const onEvent = vi.fn()
  const conn = connectEvents({ host: '127.0.0.1', port: 4804, directory: '/fv/repo' }, { fetchImpl, onEvent, reconnect: false })
  await waitForExpect(() => expect(listed).toBeDefined())
  conn.stop()
  listed({ ok: true, status: 200, text: () => Promise.resolve('{"data":[]}') })
  await conn.done
  expect(onEvent).not.toHaveBeenCalled()
})

// #186: after an unanswered probe, 1.x's /event on a 2.x server is its web app, answered 200.
test('a 200 that is not an event stream is not online', async () => {
  const fetchImpl = vi.fn((url: string) =>
    new URL(url).pathname === '/api/info'
      ? Promise.reject(new Error('timeout'))
      : Promise.resolve({ ok: true, status: 200, headers: { get: () => 'text/html; charset=utf-8' }, body: (async function* () { yield new TextEncoder().encode('<html>') })() }),
  ) as any
  const onOnline = vi.fn()
  const onOffline = vi.fn()
  await connectEvents({ host: '127.0.0.1', port: 4805, directory: '/fv/repo' }, { fetchImpl, onEvent: vi.fn(), onOnline, onOffline, reconnect: false }).done
  expect(onOnline).not.toHaveBeenCalled()
  expect(onOffline).toHaveBeenCalledWith('/fv/repo')
})

// #186: a stream that reconnects mid-step never sees that step's session.step.started.
test('2.x translator: text for an assistant message it never saw start announces the message first', () => {
  const t = createV2Translator()
  const delta = (d: string) => t({ type: 'session.text.delta', data: { sessionID: 's', assistantMessageID: 'm', ordinal: 0, delta: d } })
  expect(delta('Hel').map((e) => e.type)).toEqual(['message.updated', 'message.part.updated'])
  expect(delta('lo').map((e) => e.type)).toEqual(['message.part.updated'])
  expect(t({ type: 'session.step.started', created: 1, data: { sessionID: 's', assistantMessageID: 'm2' } }).map((e) => e.type)).toEqual(['message.updated', 'session.updated'])
  expect(t({ type: 'session.text.delta', data: { sessionID: 's', assistantMessageID: 'm2', ordinal: 0, delta: 'x' } }).map((e) => e.type)).toEqual(['message.part.updated'])
})

// #206: the recorded `!` shell in /fv/repo (echo hi) sends only session.shell.started and .ended.
test('2.x: a recorded shell job reads as busy then idle', async () => {
  const statuses = (await replay('/fv/repo')).filter((e) => e.type === 'session.status').map((e) => [e.properties.sessionID, e.properties.status.type])
  expect(statuses).toEqual([[MINE, 'busy'], [MINE, 'idle']])
})

// A shell may overlap a model execution on 2.x; idle (which clears pending permissions) waits for both.
test('2.x translator: a shell ending mid-execution, or an execution ending mid-shell, is not idle', () => {
  const t = createV2Translator()
  const status = (type: string) => t({ type, data: { sessionID: 's' } }).filter((e) => e.type === 'session.status').map((e: any) => e.properties.status.type)
  expect(status('session.execution.started')).toEqual(['busy'])
  expect(status('session.shell.started')).toEqual(['busy'])
  expect(status('session.shell.ended')).toEqual([])
  expect(status('session.execution.succeeded')).toEqual(['idle'])
  expect(status('session.shell.started')).toEqual(['busy'])
  expect(status('session.execution.started')).toEqual(['busy'])
  expect(status('session.execution.failed')).toEqual([])
  expect(status('session.shell.ended')).toEqual(['idle'])
  // an end the translator never saw start (a reconnect) is still idle
  expect(status('session.execution.succeeded')).toEqual(['idle'])
})

// #186: 2.x's stream is server-wide, so every directory on a server shares one connection, each
// still getting only its own slice.
test('2.x: two directories on one server share one /api/event connection', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const order: string[] = []
  const json = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  const fetchImpl = vi.fn((url: string) => {
    const { pathname, searchParams } = new URL(url)
    order.push(pathname)
    if (pathname === '/api/info') return json({ version: '2.3.2', pid: 1 })
    if (pathname === '/api/session') return json({ data: [] })
    if (pathname === '/api/event') {
      // Held until both directories have joined, then the whole recording.
      const body = (async function* () {
        await gate
        yield new TextEncoder().encode(transcript)
      })()
      return Promise.resolve({ ok: true, status: 200, body })
    }
    return Promise.reject(new Error(`unexpected ${pathname} ${searchParams}`))
  }) as any
  const got = new Map<string, any[]>([['/fv/repo', []], ['/fv', []]])
  const online: string[] = []
  const conns = [...got.keys()].map((directory) =>
    connectEvents({ host: '127.0.0.1', port: 4806, directory }, { fetchImpl, onEvent: (d, e) => got.get(d)!.push(e), onOnline: (d) => online.push(d), reconnect: false }),
  )
  await waitForExpect(() => expect(online.sort()).toEqual(['/fv', '/fv/repo']))
  release()
  await Promise.all(conns.map((c) => c.done))
  expect(order.filter((p) => p === '/api/event')).toHaveLength(1)
  expect(sessionsIn(got.get('/fv/repo')!)).toEqual([MINE])
  expect(sessionsIn(got.get('/fv')!)).toEqual([FOREIGN])
})

test('2.x: one directory stopping leaves the shared connection to the others', async () => {
  const conns: any[] = []
  const got: any[] = []
  const server = v2Server()
  conns.push(connectEvents({ host: '127.0.0.1', port: 4807, directory: '/fv' }, { fetchImpl: server.fetchImpl, onEvent: vi.fn(), reconnect: false }))
  conns[0].stop()
  conns.push(connectEvents({ host: '127.0.0.1', port: 4807, directory: '/fv/repo' }, { fetchImpl: server.fetchImpl, onEvent: (_d, e) => got.push(e), reconnect: false }))
  await Promise.all(conns.map((c) => c.done))
  expect(sessionsIn(got)).toEqual([MINE])
})

// A 2.x stream that stays open, sending whatever the test pushes.
const pushedStream = (listing: () => Promise<unknown>) => {
  let push!: (frame: object) => void
  const fetchImpl = vi.fn((url: string) => {
    const path = new URL(url).pathname
    const json = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
    if (path === '/api/info') return json({ version: '2.3.2', pid: 1 })
    if (path === '/api/session') return listing()
    const body = (async function* () {
      for (;;) yield new TextEncoder().encode(`data: ${JSON.stringify(await new Promise<object>((r) => (push = r)))}\n\n`)
    })()
    return Promise.resolve({ ok: true, status: 200, body })
  }) as any
  return { fetchImpl, push: (frame: object) => push(frame) }
}

test('2.x: a directory whose listing fails goes offline alone and retries on the same stream', async () => {
  let calls = 0
  const listing = () => (calls++ === 0 ? Promise.reject(new Error('listing failed')) : Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{"data":[]}') }))
  const { fetchImpl, push } = pushedStream(listing)
  const events: any[] = []
  const seen: string[] = []
  const conn = connectEvents(
    { host: '127.0.0.1', port: 4808, directory: '/fv/repo' },
    { fetchImpl, onEvent: (_d, e) => events.push(e), onOnline: () => seen.push('online'), onOffline: () => seen.push('offline'), reconnect: true },
  )
  await waitForExpect(() => expect(seen).toEqual(['online']))
  await waitForExpect(() => push({ type: 'server.connected', data: {} })) // first bytes: the seed is listed, and fails (waits for the body to be read)
  await waitForExpect(() => expect(seen).toEqual(['online', 'offline', 'online']))
  await waitForExpect(() => expect(calls).toBe(2))
  await waitForExpect(() => push({ type: 'session.renamed', created: 1, location: { directory: '/fv/repo' }, data: { sessionID: 'ses_x', title: 'after' } }))
  await waitForExpect(() => expect(events).toEqual([{ type: 'session.updated', properties: { info: { id: 'ses_x', title: 'after', time: { updated: 1 } } } }]))
  expect(fetchImpl.mock.calls.filter(([u]: [string]) => u.includes('/api/event'))).toHaveLength(1) // the stream itself never dropped
  conn.stop()
  await conn.done
})

test('2.x: when the shared stream drops, a one-shot subscriber finishes and a reconnecting one stays', async () => {
  const server = v2Server()
  const offline: string[] = []
  const once = connectEvents({ host: '127.0.0.1', port: 4809, directory: '/fv' }, { fetchImpl: server.fetchImpl, onEvent: vi.fn(), onOffline: (d) => offline.push(d), reconnect: false })
  const staying = connectEvents({ host: '127.0.0.1', port: 4809, directory: '/fv/repo' }, { fetchImpl: server.fetchImpl, onEvent: vi.fn(), onOffline: (d) => offline.push(d), reconnect: true })
  await once.done
  expect(offline.sort()).toEqual(['/fv', '/fv/repo'])
  let finished = false
  void staying.done.then(() => (finished = true))
  await new Promise((r) => setTimeout(r, 50))
  expect(finished).toBe(false)
  staying.stop()
  await staying.done
})
