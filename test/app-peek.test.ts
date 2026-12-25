import React from 'react'
import { test, expect, vi } from 'vitest'
import { tick, waitFor } from './helpers.ts'
import { App } from '../src/app.ts'
import { deferred, makeDeps, pressUntil, render, sectionBody } from './app-helpers.ts'

test('space opens peek: loading then content (text parts only — reasoning excluded); roster chords stay inactive while open', async () => {
  const deps = makeDeps()
  const gate = deferred()
  deps.client.listMessages = vi.fn(() => gate.promise)
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // a space before the row exists peeks nothing
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('loading…'))
  expect(deps.client.listMessages).toHaveBeenCalledWith('s1', '/x/alpha')

  stdin.write('\x18') // ^x belongs to the roster; while peek is open it must not stop anything
  await tick()
  expect(deps.client.abortSession).not.toHaveBeenCalled()

  gate.resolve([
    { info: { role: 'user' }, parts: [{ type: 'text', text: 'say hi' }] },
    {
      info: { role: 'assistant' },
      parts: [
        { type: 'step-start' },
        { type: 'reasoning', text: 'thinking about it, must not render' },
        { type: 'text', text: 'Hi there' },
        { type: 'step-finish' },
      ],
    },
  ])
  await waitFor(() => lastFrame().includes('Hi there'))
  const frame = lastFrame()
  expect(frame).toContain('fix tests') // title line
  expect(frame).toContain('alpha') // dim worktree
  expect(frame).toContain('you:')
  expect(frame).toContain('opencode:')
  expect(frame).toContain('say hi')
  expect(frame).not.toContain('thinking about it')
  expect(frame).toContain('→ attach · ← back')
})

test('esc closes peek and restores the list', async () => {
  const deps = makeDeps()
  deps.client.listMessages = vi.fn(() => Promise.resolve([]))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('no messages yet'))
  stdin.write('\x1B') // esc
  await waitFor(() => lastFrame().includes('^b browse')) // main footer only — distinct from peek's footer
  expect(lastFrame()).not.toContain('← back')
})

test('up arrow while peeking re-peeks the neighbor session', async () => {
  const deps = makeDeps()
  deps.roster = {
    groupBy: 'state',
    sessions: [
      { worktree: '/x/alpha', id: 's1', addedAt: 1 },
      { worktree: '/x/alpha', id: 's2', addedAt: 2 },
    ],
  }
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      { id: 's1', title: 'first', time: { updated: Date.now() } },
      { id: 's2', title: 'second', time: { updated: Date.now() - 1 } },
    ]),
  )
  deps.client.listMessages = vi.fn((id) =>
    Promise.resolve([
      { info: { role: 'assistant' }, parts: [{ type: 'text', text: id === 's1' ? 'first content' : 'second content' }] },
    ]),
  )
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('second')) // #168: wait for the row, not a fixed tick
  stdin.write('\x1B[B') // down arrow → select s2
  await tick()
  stdin.write(' ') // open peek on s2
  await waitFor(() => lastFrame().includes('second content'))
  stdin.write('\x1B[A') // up arrow while peeking → re-peek neighbor s1
  await waitFor(() => lastFrame().includes('first content'))
  expect(deps.client.listMessages).toHaveBeenCalledWith('s1', '/x/alpha')
  expect(lastFrame()).not.toContain('second content')
})

test('peek down arrow steps relative to the peeked row, not row 0', async () => {
  // Discriminates the old flat/keyOf bug: with selection resolving to 0 in state grouping, peeking
  // the middle of three and pressing down re-peeked the same row instead of advancing to the next.
  const deps = makeDeps()
  deps.roster = {
    groupBy: 'state',
    sessions: [
      { worktree: '/x/alpha', id: 's1', addedAt: 1 },
      { worktree: '/x/alpha', id: 's2', addedAt: 2 },
      { worktree: '/x/alpha', id: 's3', addedAt: 3 },
    ],
  }
  const now = Date.now()
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      { id: 's1', title: 'first', time: { updated: now } },
      { id: 's2', title: 'second', time: { updated: now - 1 } },
      { id: 's3', title: 'third', time: { updated: now - 2 } },
    ]),
  )
  deps.client.listMessages = vi.fn((id) =>
    Promise.resolve([
      {
        info: { role: 'assistant' },
        parts: [{ type: 'text', text: `${id} content` }],
      },
    ]),
  )
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('third')) // #168: wait for the row, not a fixed tick
  stdin.write('\x1B[B') // down → s2
  await tick()
  stdin.write('\x1B[B') // down → s3
  await tick()
  stdin.write('\x1B[A') // up → back to s2
  await tick()
  stdin.write(' ') // peek s2 (the middle row)
  await waitFor(() => lastFrame().includes('s2 content'))
  stdin.write('\x1B[B') // down while peeking → must advance to s3, not stay on s2
  await waitFor(() => lastFrame().includes('s3 content'))
  expect(deps.client.listMessages).toHaveBeenCalledWith('s3', '/x/alpha')
  expect(lastFrame()).not.toContain('s2 content')
})

test('stale peek response is discarded once a second session is selected (latest-wins)', async () => {
  const deps = makeDeps()
  deps.roster = {
    groupBy: 'state',
    sessions: [
      { worktree: '/x/alpha', id: 's1', addedAt: 1 },
      { worktree: '/x/alpha', id: 's2', addedAt: 2 },
    ],
  }
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      { id: 's1', title: 'first', time: { updated: Date.now() } },
      { id: 's2', title: 'second', time: { updated: Date.now() - 1 } },
    ]),
  )
  const gate1 = deferred()
  const gate2 = deferred()
  deps.client.listMessages = vi.fn((id) => (id === 's1' ? gate1.promise : gate2.promise))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('second')) // #168: wait for the row, not a fixed tick
  stdin.write(' ') // peek s1 — fetch in flight
  await waitFor(() => lastFrame().includes('loading…'))
  stdin.write('\x1B[B') // move to s2 before s1's fetch resolves — supersedes it
  await tick()

  gate1.resolve([{ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'STALE first' }] }])
  await tick()
  expect(lastFrame()).not.toContain('STALE first') // discarded — superseded fetch never renders

  gate2.resolve([{ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'fresh second' }] }])
  await waitFor(() => lastFrame().includes('fresh second'))
  expect(lastFrame()).not.toContain('STALE first') // and still not, now that peek has rendered since
})

test('peek fetch failure shows a peek-local error line and the app stays responsive', async () => {
  const deps = makeDeps()
  deps.client.listMessages = vi.fn(() => Promise.reject(new Error('down')))
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write(' ')
  await waitFor(() => lastFrame().includes("couldn't load messages"))
  expect(lastFrame()).not.toContain('offline') // peek errors are peek-local, not project-offline
  stdin.write('\x1B') // esc — app must still be responsive
  await waitFor(() => lastFrame().includes('^b browse')) // main footer only — distinct from peek's footer
  stdin.write('\x1B')
  await waitFor(() => onAction.mock.calls.some((c: any) => c[0].type === 'quit'))
  expect(onAction).toHaveBeenCalledWith({ type: 'quit' })
})

test('enter while peeking attaches the peeked session', async () => {
  const deps = makeDeps()
  deps.client.listMessages = vi.fn(() =>
    Promise.resolve([{ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'hi' }] }]),
  )
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('opencode:'))
  stdin.write('\r')
  await waitFor(() => onAction.mock.calls.length > 0) // #222: the attach starts after the commit that hides the roster
  expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ type: 'enter', sessionId: 's1', worktree: '/x/alpha' }))
})

test('I1: a hanging delete does not resurrect a session removed from the roster during the in-flight window (audit r2)', async () => {
  const deps = makeDeps()
  deps.roster = {
    groupBy: 'state',
    sessions: [
      { worktree: '/x/alpha', id: 'a', addedAt: 1 },
      { worktree: '/x/alpha', id: 'c', addedAt: 2 },
    ],
  }
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      { id: 'a', title: 'session A', time: { updated: 100 } },
      { id: 'c', title: 'session C', time: { updated: 200 } },
    ]),
  )
  const gate = deferred()
  deps.client.deleteSession = vi.fn(() => gate.promise)
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('session A') && lastFrame().includes('session C'))
  // both idle → sorted by updatedAt desc: session C (200) first, session A (100) second
  expect(lastFrame()).toContain('session A')
  expect(lastFrame()).toContain('session C')

  stdin.write('\x1B[B') // down arrow: select session A
  await tick()
  stdin.write('\x18')
  await tick()
  stdin.write('\x18') // delete session A — deleteSession hangs on gate.promise
  await waitFor(() => !lastFrame().includes('session A')) // optimistically removed already

  // while A's delete is still in flight, remove session C from the roster only (^o, no delete)
  expect(lastFrame()).toContain('session C')
  stdin.write('\x0f')
  await waitFor(() => !lastFrame().includes('session C'))
  expect(deps.persistRoster).toHaveBeenLastCalledWith(expect.objectContaining({ sessions: [] }), expect.any(Array))

  gate.reject(new Error('down')) // A's delete fails → restore A only
  await waitFor(() => lastFrame().includes('session A')) // restored
  expect(lastFrame()).not.toContain('session C') // must NOT be resurrected by the stale-state bug
  expect(deps.persistRoster).toHaveBeenLastCalledWith(
    expect.objectContaining({ sessions: [expect.objectContaining({ worktree: '/x/alpha', id: 'a' })] }), expect.any(Array)
  )
})

test('session with zero messages shows "no messages yet"', async () => {
  const deps = makeDeps()
  deps.client.listMessages = vi.fn(() => Promise.resolve([]))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('no messages yet'))
})

// --- v4 Wave B: mount/reconnect seeding ---

test('mount seeds live status + pending permissions per project via sessionStatus/listPermissions', async () => {
  const deps = makeDeps()
  deps.client.sessionStatus = vi.fn(() => Promise.resolve({ s1: { type: 'busy' } }))
  deps.client.listPermissions = vi.fn(() => Promise.resolve([{ id: 'p1', sessionID: 's1', permission: 'bash' }]))
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.sessionStatus.mock.calls.length > 0 && deps.client.listPermissions.mock.calls.length > 0)
  expect(deps.client.sessionStatus).toHaveBeenCalledWith('/x/alpha')
  expect(deps.client.listPermissions).toHaveBeenCalledWith('/x/alpha')
  await waitFor(() => lastFrame().includes('needs input')) // seeded pending permission → waiting badge, pre-SSE
})

// I1: GET /question mount seed — a question already pending at launch/reconnect must render
// waiting before any SSE question.asked event would otherwise report it.
test('I1: mount seeds pending questions via listQuestions — seeded question shows waiting at mount', async () => {
  const deps = makeDeps()
  deps.client.listQuestions = vi.fn(() => Promise.resolve([{ id: 'q1', sessionID: 's1', questions: [{ question: 'proceed?', header: 'proceed', options: [] }] }]))
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.listQuestions.mock.calls.length > 0)
  expect(deps.client.listQuestions).toHaveBeenCalledWith('/x/alpha')
  await waitFor(() => lastFrame().includes('needs input'))
})

test('seeding tolerates sessionStatus/listPermissions failures — fleetview stays responsive', async () => {
  const deps = makeDeps()
  deps.client.sessionStatus = vi.fn(() => Promise.reject(new Error('down')))
  deps.client.listPermissions = vi.fn(() => Promise.reject(new Error('down')))
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
})

// I2: connectEvents must NOT wait for the live-state seed to settle — it connects immediately
// after listSessions, and seedLiveState runs fire-and-forget alongside it. This is the r2 ordering
// reverted: waiting on the seed before connecting just delays the stream for no benefit once the
// seq-watermark (seedMark) makes a seed that resolves after live events have already landed safe
// (event-fresh entries survive the replace instead of being wrongly deleted as "stale").
test('I2: connectEvents connects immediately on the launch path, without waiting for seedLiveState to settle', async () => {
  const deps = makeDeps()
  let resolveStatus: any
  deps.client.sessionStatus = vi.fn(() => new Promise((r) => { resolveStatus = r }))
  render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.sessionStatus.mock.calls.length > 0 && deps.connectEventsImpl.mock.calls.length > 0)
  expect(deps.client.sessionStatus).toHaveBeenCalledWith('/x/alpha')
  expect(deps.connectEventsImpl).toHaveBeenCalled() // connects without waiting on the still-pending seed
  resolveStatus({}) // let the seed settle so it doesn't leak into later tests
  await tick()
})

// I2: the seq-watermark's whole point — a permission applied live (via SSE) while the mount
// seed's listPermissions GET is still in flight must survive that seed landing, even though the
// seed's own (now-stale) snapshot doesn't include it. Without the watermark this is exactly the
// missed-waiting race: the seed's authoritative-replace would delete it as "stale".
test('I2: a permission applied live while the mount seed is still in flight survives the reseed', async () => {
  const deps = makeDeps()
  const gate = deferred()
  deps.client.listPermissions = vi.fn(() => gate.promise)
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.listPermissions.mock.calls.length > 0)
  expect(deps.client.listPermissions).toHaveBeenCalledWith('/x/alpha') // seed in flight, gated
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash' } })
  await waitFor(() => lastFrame().includes('needs input')) // event-fresh permission applied
  gate.resolve([]) // the seed's stale snapshot (captured before the live event) doesn't include p1
  await waitFor(() => lastFrame().includes('needs input')) // must survive — it's event-fresh (__seq >= mark), not stale
})

test('onOnline reconnect resync also reseeds session status + permissions', async () => {
  const deps = makeDeps()
  render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  // #168: the initial seed must have run before the counts are cleared, or its own late calls
  // would satisfy the assertions below without the resync ever happening.
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0 && deps.client.listPermissions.mock.calls.length > 0)
  deps.client.sessionStatus.mockClear()
  deps.client.listPermissions.mockClear()
  const onOnline = deps.connectEventsImpl.mock.calls[0][1].onOnline
  onOnline('/x/alpha')
  await waitFor(() => deps.client.sessionStatus.mock.calls.length > 0 && deps.client.listPermissions.mock.calls.length > 0)
  expect(deps.client.sessionStatus).toHaveBeenCalledWith('/x/alpha')
  expect(deps.client.listPermissions).toHaveBeenCalledWith('/x/alpha')
})

// M2: seedLiveState calls for one worktree are chained through a per-worktree promise, so a
// second seed triggered while the first is still in flight (mount's initial seed still gated on
// sessionStatus here) must not issue its own GETs until the first one settles.
test('M2: two seeds for the same worktree are serialized — the second seed does not GET until the first resolves', async () => {
  const deps = makeDeps()
  const gate = deferred()
  deps.client.sessionStatus = vi.fn(() => gate.promise)
  render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.sessionStatus.mock.calls.length >= 1) // mount's seed, gated in flight
  expect(deps.client.sessionStatus).toHaveBeenCalledTimes(1)

  const onOnline = deps.connectEventsImpl.mock.calls[0][1].onOnline
  onOnline('/x/alpha') // second seed for the same worktree, triggered while the first is still pending
  await waitFor(() => deps.client.listSessions.mock.calls.length >= 2) // onOnline's own resync listSessions ran

  await tick() // give an (incorrect) unserialized second GET a chance to fire
  expect(deps.client.sessionStatus).toHaveBeenCalledTimes(1) // still just the first — queued, not concurrent

  gate.resolve({})
  await waitFor(() => deps.client.sessionStatus.mock.calls.length >= 2) // first resolved, queued second now runs
})

// --- v4 Wave B: peek inline permission answer ---

test('peek: pending permission banner renders (id fallback); y answers the oldest via respondPermission(once) and optimistically clears', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash' } })
  await tick()
  stdin.write(' ') // open peek on s1
  await waitFor(() => lastFrame().includes('⚠ permission'))
  expect(lastFrame()).toContain('⚠ permission: bash') // real schema: labeled by `permission`, not id
  expect(lastFrame()).toContain('y allow · d deny') // no scope reported, so no `a` (#253)
  stdin.write('y')
  await waitFor(() => deps.client.respondPermission.mock.calls.length > 0)
  expect(deps.client.respondPermission).toHaveBeenCalledWith('p1', 'once', '/x/alpha')
  expect(lastFrame()).not.toContain('⚠ permission') // optimistic clear, no need to wait on the network call
})

test('peek: a answers "always"', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash', always: ['bash*'] } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('a always (bash*)'))
  stdin.write('a')
  await waitFor(() => deps.client.respondPermission.mock.calls.length > 0)
  expect(deps.client.respondPermission).toHaveBeenCalledWith('p1', 'always', '/x/alpha')
})

test('peek: d answers "reject"', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash' } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('⚠ permission'))
  stdin.write('d')
  await waitFor(() => deps.client.respondPermission.mock.calls.length > 0)
  expect(deps.client.respondPermission).toHaveBeenCalledWith('p1', 'reject', '/x/alpha')
})

// #253: a request peek cannot show in full is never approved from peek; deny still works.
test('peek: y and a do nothing when the permission label does not fit; d still denies', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  const patterns = [Array.from({ length: 200 }, (_, i) => `echo ${i}`).join('\n')]
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash', patterns } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('⚠ permission'))
  expect(lastFrame()).toContain('→ attach to review · d deny')
  stdin.write('y')
  stdin.write('a')
  await waitFor(() => lastFrame().includes('request not fully shown: → to attach, d to deny')) // says why
  expect(deps.client.respondPermission).not.toHaveBeenCalled()
  expect(lastFrame()).toContain('⚠ permission') // still pending, and the keys typed nothing
  expect(lastFrame()).not.toContain('> y')
  stdin.write('d')
  await waitFor(() => deps.client.respondPermission.mock.calls.length > 0)
  expect(deps.client.respondPermission).toHaveBeenCalledWith('p1', 'reject', '/x/alpha')
})

// #253: the fit Peek recorded belongs to one request; a newer one that does not fit is not approved.
test('peek: after a short p1 is answered, a long p2 does not take y', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash', patterns: ['ls'] } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('y allow'))
  stdin.write('y')
  await waitFor(() => deps.client.respondPermission.mock.calls.length === 1)
  const patterns = [Array.from({ length: 200 }, (_, i) => `echo ${i}`).join('\n')]
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p2', permission: 'bash', patterns } })
  stdin.write('y')
  await waitFor(() => lastFrame().includes('→ attach to review'))
  stdin.write('y')
  await tick()
  expect(deps.client.respondPermission).toHaveBeenCalledTimes(1)
  expect(deps.client.respondPermission).toHaveBeenCalledWith('p1', 'once', '/x/alpha')
})

// #253: a scope that does not fit its row withdraws `a` only.
test('peek: a does nothing when the scope it saves does not fit; y still allows once', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash', patterns: ['ls'], always: ['x'.repeat(300)] } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('⚠ permission'))
  expect(lastFrame()).toContain('y allow · → attach to review what a saves · d deny')
  stdin.write('a')
  await tick()
  expect(deps.client.respondPermission).not.toHaveBeenCalled()
  stdin.write('y')
  await waitFor(() => deps.client.respondPermission.mock.calls.length > 0)
  expect(deps.client.respondPermission).toHaveBeenCalledWith('p1', 'once', '/x/alpha')
})

test('peek: multiple pending permissions show "(+N more)" and answer oldest first', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash' } })
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p2', permission: 'edit' } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('(+1 more)'))
  stdin.write('y')
  await waitFor(() => deps.client.respondPermission.mock.calls.length > 0 && lastFrame().includes('⚠ permission: edit'))
  expect(deps.client.respondPermission).toHaveBeenCalledWith('p1', 'once', '/x/alpha')
  expect(lastFrame()).toContain('⚠ permission: edit') // still one left, but no "(+N more)" now
  expect(lastFrame()).not.toContain('more')
})

test('peek: respondPermission failure shows a peek-local error line, no offline flag', async () => {
  const deps = makeDeps()
  deps.client.respondPermission = vi.fn(() => Promise.reject(new Error('down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash' } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('⚠ permission'))
  stdin.write('y')
  await waitFor(() => lastFrame().includes("couldn't answer permission"))
  expect(lastFrame()).not.toContain('offline')
})

// I1: a failed respondPermission whose reconcile fetch (listPermissions) ALSO fails (server
// unreachable — the original I3 case) falls back to a blind re-add, preserving pre-I1 behavior.
test('I1: respondPermission failure + listPermissions failure (server unreachable) falls back to a blind re-add — banner and keys return', async () => {
  const deps = makeDeps()
  deps.client.respondPermission = vi.fn(() => Promise.reject(new Error('down')))
  deps.client.listPermissions = vi.fn(() => Promise.reject(new Error('down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash' } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('⚠ permission'))
  stdin.write('y')
  await waitFor(() => lastFrame().includes("couldn't answer permission"))
  expect(lastFrame()).toContain('⚠ permission: bash') // rolled back, not left cleared
  stdin.write('y') // keys still active — retrying should behave exactly as the first attempt did
  await waitFor(() => deps.client.respondPermission.mock.calls.length >= 2)
  expect(deps.client.respondPermission).toHaveBeenCalledTimes(2)
})

// I1: a failed respondPermission whose reconcile fetch succeeds and confirms the permission is
// STILL pending server-side (genuine transient failure, not a concurrent answer) — the reconcile
// re-seeds it, same visible effect as the old blind re-add.
test('I1: respondPermission failure + listPermissions confirms the entry is still pending — reconcile re-seeds it, banner returns', async () => {
  const deps = makeDeps()
  deps.client.respondPermission = vi.fn(() => Promise.reject(new Error('down')))
  deps.client.listPermissions = vi.fn(() => Promise.resolve([{ id: 'p1', sessionID: 's1', permission: 'bash' }]))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash' } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('⚠ permission'))
  stdin.write('y')
  await waitFor(() => lastFrame().includes("couldn't answer permission"))
  await waitFor(() => lastFrame().includes('⚠ permission: bash')) // reconcile re-seeded it, not left cleared
})

// I1: the core fix — a failed respondPermission whose reconcile fetch succeeds but the entry is
// GONE from the fresh list means it was already answered elsewhere (concurrent answer from an
// attached terminal, or a duplicate POST from a double keypress). Must NOT blindly re-add it —
// that would resurrect a dead permission and leave the row phantom-waiting forever.
test('I1: respondPermission failure + listPermissions omits the entry (already answered elsewhere) — no re-add, no phantom waiting', async () => {
  const deps = makeDeps()
  deps.client.respondPermission = vi.fn(() => Promise.reject(new Error('down')))
  deps.client.listPermissions = vi.fn(() => Promise.resolve([])) // entry already answered/expired
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash' } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('⚠ permission'))
  stdin.write('y')
  await waitFor(() => lastFrame().includes("couldn't answer permission"))
  await waitFor(() => deps.client.listPermissions.mock.calls.length > 1) // mount seed + the reconcile
  await tick()
  expect(lastFrame()).not.toContain('⚠ permission') // reconcile confirmed it's gone — no re-add
  stdin.write('\x1B[D') // back to roster — row must not be stuck "waiting"
  await waitFor(() => sectionBody(lastFrame(), 'needs input').includes('a session is asking you something'))
  expect(sectionBody(lastFrame(), 'needs input')).toContain('a session is asking you something') // not stuck under needs input
})

// I1: the reconcile's listPermissions GET must capture its own seedMark() BEFORE issuing the GET
// (mirroring seedLiveState), same as any other reseed — otherwise the reconcile omits the mark,
// defaults to Infinity, and deletes a permission that arrived live (via SSE) while the reconcile
// GET was still in flight — the exact race the watermark exists to prevent.
test('I1: a permission added via SSE after the reconcile mark survives the reconcile-reseed that lacks it', async () => {
  const deps = makeDeps()
  deps.client.respondPermission = vi.fn(() => Promise.reject(new Error('down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash' } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('⚠ permission'))
  const gate = deferred()
  deps.client.listPermissions = vi.fn(() => gate.promise) // reconcile GET, gated — mark must be captured before this call
  stdin.write('y') // respondPermission fails → reconcile fires
  await waitFor(() => lastFrame().includes("couldn't answer permission"))
  // a second permission arrives live while the reconcile GET is still in flight — event-fresh, must survive
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p2', permission: 'edit' } })
  await waitFor(() => lastFrame().includes('⚠ permission: edit'))
  gate.resolve([]) // the reconcile's stale snapshot predates p2 (and shows p1 as already answered elsewhere)
  await waitFor(() => lastFrame().includes('⚠ permission: edit')) // must survive the reconcile-reseed, not be deleted as "stale"
})

// M6: peekError must be keyed to the session it was raised for — a reply that fails after the
// user has already navigated away must not paint its error onto the newly-peeked session.
test('M6: respondPermission failure for s1 lands after navigating to s2 — s2 shows no error', async () => {
  const deps = makeDeps()
  deps.roster = {
    groupBy: 'state',
    sessions: [
      { worktree: '/x/alpha', id: 's1', addedAt: 1 },
      { worktree: '/x/alpha', id: 's2', addedAt: 2 },
    ],
  }
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      { id: 's1', title: 'first', time: { updated: Date.now() } },
      { id: 's2', title: 'second', time: { updated: Date.now() - 1 } },
    ]),
  )
  const gate = deferred()
  deps.client.respondPermission = vi.fn(() => gate.promise)
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash' } })
  await tick()
  stdin.write(' ') // peek s1
  await waitFor(() => lastFrame().includes('⚠ permission'))
  stdin.write('y') // fires respondPermission for s1 — left pending on `gate`
  await tick()
  stdin.write('\x1B[B') // navigate to s2 before the reply settles
  await waitFor(() => lastFrame().includes('second'))
  const seeds = deps.client.listPermissions.mock.calls.length
  gate.reject(new Error('down'))
  await waitFor(() => deps.client.listPermissions.mock.calls.length > seeds) // the failure ran its reconcile
  await tick()
  expect(lastFrame()).not.toContain("couldn't answer permission") // error belongs to s1, not s2
  stdin.write('\x1B[A') // back to s1 — error was raised before this nav, so it's still cleared (nav resets it)
  await tick()
  expect(lastFrame()).not.toContain("couldn't answer permission")
})

test('peek: y/a/d are inert when there is no pending permission', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('opencode:') || lastFrame().includes('no messages yet') || lastFrame().includes('loading'))
  stdin.write('y')
  await tick()
  expect(deps.client.respondPermission).not.toHaveBeenCalled()
})

// --- M8: question banner in peek (read-only) ---

test('M8: peek renders a question banner for a pending question, with a +N more suffix when there are several', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'question.asked', properties: { sessionID: 's1', id: 'q1', questions: [{ question: 'proceed?', header: 'proceed', options: [] }] } })
  await tick()
  stdin.write(' ') // open peek on s1
  await waitFor(() => lastFrame().includes('? question'))
  expect(lastFrame()).toContain('? question: proceed?')
  expect(lastFrame()).toContain('type a reply and press ⏎') // no predefined choices on this one
  onEvent('/x/alpha', { type: 'question.asked', properties: { sessionID: 's1', id: 'q2', questions: [{ question: 'or this?', header: 'or', options: [] }] } })
  await waitFor(() => lastFrame().includes('(+1 more)'))
})

// y/a/d answer permissions only. With a question pending and no permission, they are just text
// for the reply input — they must never fire a permission reply.
test('y/a/d never answer a question: with no permission pending they are reply text', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'question.asked', properties: { sessionID: 's1', id: 'q1', questions: [{ question: 'proceed?', header: 'proceed', options: [] }] } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('? question'))
  stdin.write('y')
  stdin.write('a')
  stdin.write('d')
  await waitFor(() => lastFrame().includes('yad█'))
  expect(deps.client.respondPermission).not.toHaveBeenCalled()
})

test('a number key answers the oldest pending question with that option label', async () => {
  const deps = makeDeps()
  deps.client.respondQuestion = vi.fn(() => Promise.resolve({}))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', {
    type: 'question.asked',
    properties: {
      sessionID: 's1',
      id: 'q1',
      questions: [
        {
          question: 'rebase or merge?',
          header: 'strategy',
          options: [
            { label: 'rebase', description: '' },
            { label: 'merge', description: '' },
          ],
        },
      ],
    },
  })
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('2. merge'))
  stdin.write('2')
  await waitFor(() => deps.client.respondQuestion.mock.calls.length > 0)
  expect(deps.client.respondQuestion).toHaveBeenCalledWith('q1', [['merge']], '/x/alpha')
  await waitFor(() => !lastFrame().includes('? question')) // optimistically cleared
})

// #355: the reply carries one answer per question, so one key can't answer several.
test('a number key refuses a request that asks several questions and points to attach', async () => {
  const deps = makeDeps()
  deps.client.respondQuestion = vi.fn(() => Promise.resolve({}))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const ask = (question: string) => ({ question, header: 'h', options: [{ label: 'yes', description: '' }, { label: 'no', description: '' }] })
  deps.connectEventsImpl.mock.calls[0][1].onEvent('/x/alpha', { type: 'question.asked', properties: { sessionID: 's1', id: 'q1', questions: [ask('rebase?'), ask('push?')] } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('asks 2 questions at once: → to attach'))
  expect(lastFrame()).not.toContain('1. yes')
  stdin.write('1')
  await waitFor(() => lastFrame().includes('it asks 2 questions at once'))
  expect(deps.client.respondQuestion).not.toHaveBeenCalled()
  expect(lastFrame()).toContain('? question: rebase?')
})

// #355: a held or doubled key reaches peek after the next queued request is already the oldest.
// Advances Date.now by hand: each ignored press starts the second again, so a held key never gets through.
const repeatThenWait = async (stdin: any, key: string, answered: () => number) => {
  let now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  try {
    stdin.write(key)
    await vi.waitFor(() => expect(answered()).toBe(1))
    await tick()
    for (let i = 0; i < 3; i++) {
      now += 600
      stdin.write(key)
      await tick()
    }
    expect(answered()).toBe(1)
    now += 1000
    stdin.write(key)
    await vi.waitFor(() => expect(answered()).toBe(2))
  } finally {
    clock.mockRestore()
  }
}

test.each(['y', 'a'])('a repeated %s does not approve the next queued permission until it has been up a while', async (key) => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const ask = (id: string, patterns: string[]) =>
    deps.connectEventsImpl.mock.calls[0][1].onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id, permission: 'bash', patterns, always: ['x*'] } })
  const lines = (n: number) => [Array.from({ length: n }, (_, i) => `echo ${i}`).join('\n')]
  // The longest request peek can show here: one more row, such as an error line, would withdraw y/a.
  ask('p0', lines(60))
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('→ attach to review'))
  let fits = 60
  while (!lastFrame().includes('y allow')) {
    ask('p0', lines(--fits))
    await tick()
  }
  expect(fits).toBeGreaterThan(1)
  stdin.write('d')
  await waitFor(() => deps.client.respondPermission.mock.calls.length > 0 && !lastFrame().includes('⚠ permission'))
  deps.client.respondPermission.mockClear()
  stdin.write('\x1b') // reopened, so p1 is the request peek opens on
  await waitFor(() => !lastFrame().includes('> █ reply'))
  ask('p1', ['ls'])
  ask('p2', lines(fits))
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('(+1 more)'))
  await repeatThenWait(stdin, key, () => deps.client.respondPermission.mock.calls.length)
  expect(deps.client.respondPermission).toHaveBeenLastCalledWith('p2', key === 'y' ? 'once' : 'always', '/x/alpha')
})

test('a repeated number key does not answer the next queued question until it has been up a while', async () => {
  const deps = makeDeps()
  deps.client.respondQuestion = vi.fn(() => Promise.resolve({}))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  for (const id of ['q1', 'q2'])
    deps.connectEventsImpl.mock.calls[0][1].onEvent('/x/alpha', { type: 'question.asked', properties: { sessionID: 's1', id, questions: [{ question: id, header: 'h', options: [{ label: 'yes', description: '' }] }] } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('1. yes'))
  await repeatThenWait(stdin, '1', () => deps.client.respondQuestion.mock.calls.length)
  expect(deps.client.respondQuestion).toHaveBeenLastCalledWith('q2', [['yes']], '/x/alpha')
})

test('a ! reply whose command fails after it started is reported in peek', async () => {
  const deps = makeDeps()
  let fail: (e: Error) => void = () => {}
  deps.client.runShell = vi.fn(() => Promise.resolve({ running: new Promise((_, reject) => { fail = reject }) }))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('> █ reply'))
  stdin.write('!npm test')
  await waitFor(() => lastFrame().includes('!npm test█'))
  stdin.write('\r')
  await waitFor(() => deps.client.runShell.mock.calls.length > 0)
  await tick()
  fail(new Error('socket hang up'))
  await waitFor(() => lastFrame().includes('the shell command failed after it started'))
  stdin.write('\x1b')
  await waitFor(() => lastFrame().includes('shell job failed after it started: ! npm test'))
})

// Peek a session, run `!npm test` in it, and close peek: `fail` then ends the command on 1.x.
const startShellReply = async (deps = makeDeps(), browse = false) => {
  let fail: (e: Error) => void = () => {}
  deps.client.runShell = vi.fn(() => Promise.resolve({ running: new Promise((_, reject) => { fail = reject }) }))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  if (browse) {
    await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
    stdin.write('\x02')
  }
  await waitFor(() => lastFrame().includes('fix tests'))
  deps.connectEventsImpl.mock.calls[0][1].onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'busy' } } })
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('> █ reply'))
  stdin.write('!npm test')
  await waitFor(() => lastFrame().includes('!npm test█'))
  stdin.write('\r')
  await waitFor(() => deps.client.runShell.mock.calls.length > 0 && lastFrame().includes('> █ reply'))
  stdin.write('\x1b')
  await waitFor(() => !lastFrame().includes('> █ reply'))
  return { deps, stdin, lastFrame, fail: () => fail(new Error('socket hang up')) }
}

test('a ! reply that fails while another peek is open is reported once peek closes', async () => {
  const { stdin, lastFrame, fail } = await startShellReply()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('> █ reply'))
  fail()
  await tick()
  stdin.write('\x1b')
  await waitFor(() => lastFrame().includes('shell job failed after it started: ! npm test'))
})

test.each([
  ['stopped with ^x', async ({ deps, stdin, lastFrame }: any) => {
    stdin.write('\x18')
    await waitFor(() => lastFrame().includes('stopped "fix tests"'))
    // The server's idle after the abort is what settles the row as stopped.
    deps.connectEventsImpl.mock.calls[0][1].onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'idle' } } })
    await waitFor(() => !lastFrame().includes('1 working'))
  }],
  ['deleted with ^x^x, before the server has answered the delete', async ({ deps, stdin, lastFrame }: any) => {
    deps.client.deleteSession = vi.fn(() => new Promise(() => {}))
    stdin.write('\x18')
    await waitFor(() => lastFrame().includes('stopped "fix tests"'))
    stdin.write('\x18')
    await waitFor(() => deps.client.deleteSession.mock.calls.length > 0)
  }],
  ['deleted from elsewhere', async ({ deps, lastFrame }: any) => {
    deps.connectEventsImpl.mock.calls[0][1].onEvent('/x/alpha', { type: 'session.deleted', properties: { info: { id: 's1' } } })
    await waitFor(() => !lastFrame().includes('1 working'))
  }],
])('a ! command whose session the user ended raises no failure: %s', async (_name, end) => {
  const h = await startShellReply()
  await end(h)
  h.fail()
  for (let i = 0; i < 5; i++) await tick()
  expect(h.lastFrame()).not.toContain('failed after it started')
})

// The delete stops the session first, which ends the command while the row is still there; one found
// in browse is not on the roster, so leaving the roster can't be what tells the two apart.
test('a ! command ended by deleting its group in browse raises no failure', async () => {
  const deps = makeDeps()
  deps.roster.sessions = []
  const { stdin, lastFrame, fail } = await startShellReply(deps, true)
  let answer: (v: unknown) => void = () => {}
  deps.client.deleteSession = vi.fn(() => new Promise((resolve) => (answer = resolve)))
  await pressUntil(stdin, '\x1B[A', () => lastFrame().includes('▾ expanded'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('again to delete 1 session'))
  stdin.write('\x18')
  await waitFor(() => deps.client.deleteSession.mock.calls.length > 0)
  fail()
  for (let i = 0; i < 5; i++) await tick()
  expect(lastFrame()).not.toContain('failed after it started')
  answer({})
  await waitFor(() => !lastFrame().includes('fix tests'))
  expect(lastFrame()).not.toContain('failed after it started')
})

test('typing in peek and pressing ⏎ sends a follow-up prompt to that session', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('reply'))
  stdin.write('try the other branch')
  await waitFor(() => lastFrame().includes('try the other branch█'))
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.promptAsync).toHaveBeenCalledWith('s1', 'try the other branch', '/x/alpha')
})

test('a ! prefix in peek runs a shell command instead of prompting the model', async () => {
  const deps = makeDeps()
  deps.client.runShell = vi.fn(() => Promise.resolve({}))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('reply'))
  stdin.write('!git status')
  await waitFor(() => lastFrame().includes('!git status█'))
  stdin.write('\r')
  await waitFor(() => deps.client.runShell.mock.calls.length > 0)
  expect(deps.client.runShell).toHaveBeenCalledWith('s1', 'git status', '/x/alpha')
  expect(deps.client.promptAsync).not.toHaveBeenCalled()
})

test('esc clears a half-typed reply before it closes the panel', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('reply'))
  stdin.write('half typed')
  await waitFor(() => lastFrame().includes('half typed█'))
  stdin.write('\x1B')
  await waitFor(() => !lastFrame().includes('half typed'))
  expect(lastFrame()).toContain('reply') // still in peek
  stdin.write('\x1B')
  await waitFor(() => !lastFrame().includes('reply')) // now it closes
})
