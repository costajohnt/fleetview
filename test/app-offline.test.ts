import React from 'react'
import { test, expect, vi } from 'vitest'
import { tick, waitFor } from './helpers.ts'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { App } from '../src/app.ts'
import { errorText } from '../src/use-discovery.ts'
import { OPENCODE_MISSING } from '../src/backends/opencode/server-manager.ts'
import { headerRows } from '../src/ui/header.ts'
import { makeDeps, project, render, server } from './app-helpers.ts'

test('n does nothing when there are zero projects', async () => {
  const deps = makeDeps()
  deps.client.listProjects = vi.fn(() => Promise.resolve([]))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await tick()
  stdin.write('n')
  await tick()
  expect(lastFrame()).not.toContain('New session')
})

test('browse: zero-session project still appears with its header', async () => {
  const deps = makeDeps()
  deps.client.listSessions = vi.fn(() => Promise.resolve([]))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await tick()
  stdin.write('\x02')
  await waitFor(() => lastFrame().split('\n').some((l) => l.trim().replace(/^\u276f /, '').startsWith('alpha')))
})

test('seed retry: a failed first attempt does not orphan the project — next repoll retries it (F1)', async () => {
  const deps = makeDeps()
  deps.client.listSessions = vi
    .fn()
    .mockRejectedValueOnce(new Error('boom'))
    .mockResolvedValue([{ id: 's1', title: 'fix tests', time: { updated: Date.now() } }])
  const { stdin, lastFrame, unmount } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 15 }),
  )
  try {
    await tick()
    stdin.write('\x02')
    await waitFor(() => lastFrame().includes('fix tests')) // initial render lands before any repoll interval can fire
    await waitFor(() => lastFrame().includes('fix tests')) // retried on next repoll, not skipped forever
    // At least, not exactly: the 15ms repoll keeps firing while the assertions run, and each pass
    // may legitimately re-list (periodic reconciliation). Exactly-2 raced that timer and flaked on
    // loaded CI runners — the property is "retried rather than orphaned", which is ≥2.
    expect(deps.client.listSessions.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(deps.connectEventsImpl).toHaveBeenCalledWith(
      { ...server, directory: '/x/alpha' },
      expect.objectContaining({ onEvent: expect.any(Function) }),
    )
  } finally {
    unmount()
  }
})

test('repoll recovers from a dead server: shows a banner then clears it once healthy again (F4)', async () => {
  const deps = makeDeps()
  let listProjectsFailing = false
  deps.client.listProjects = vi.fn(() =>
    listProjectsFailing ? Promise.reject(new Error('down')) : Promise.resolve([project]),
  )
  deps.ensureServerImpl = vi.fn(() => Promise.resolve({ ok: false, server, reason: 'still down' })) // every repoll-triggered recovery attempt fails
  const { lastFrame, unmount } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 10 }),
  )
  try {
    await waitFor(() => lastFrame().includes('fix tests')) // the initial seed has landed (a fixed tick raced it under load)
    listProjectsFailing = true // next repoll tick fails, driving the recovery attempt
    await waitFor(() => lastFrame().includes('opencode server unreachable (') && lastFrame().includes('will keep retrying'))
    expect(deps.ensureServerImpl.mock.calls.length).toBeGreaterThanOrEqual(1)
    // Never handed App's own `server`: on opencode 2.x that is the service's record, and recovery
    // from it spawned a private server on the service's port under the service's password.
    expect(deps.ensureServerImpl.mock.calls.every((c: unknown[]) => c.length === 0)).toBe(true)
    listProjectsFailing = false // recovery: the next repoll tick succeeds again (via listProjects, not ensureServerImpl)
    await waitFor(() => !lastFrame().includes('will keep retrying'))
  } finally {
    unmount() // always stop the interval, even on assertion failure, so it can't bleed into later tests
  }
})

test('repoll recovery via ensureServerImpl with the SAME port clears the banner immediately (audit r2)', async () => {
  const deps = makeDeps()
  // listProjects stays failing for the whole test — the only path back to a clear banner
  // here is the ensureServerImpl same-port branch, not a listProjects success.
  deps.client.listProjects = vi.fn(() => Promise.reject(new Error('down')))
  let recovered = false
  deps.ensureServerImpl = vi.fn(() =>
    Promise.resolve(recovered ? { ok: true, server } : { ok: false, server, reason: 'still down' }),
  )
  const onAction = vi.fn()
  const { lastFrame, unmount } = render(
    React.createElement(App, { ...deps, onAction, projectPollMs: 10 }),
  )
  try {
    await waitFor(() => lastFrame().includes('will keep retrying'))
    recovered = true // ensureServerImpl now reports the SAME port healthy again
    await waitFor(() => !lastFrame().includes('will keep retrying'))
    expect(onAction).not.toHaveBeenCalledWith({ type: 'reconnect' })
  } finally {
    unmount()
  }
})

test('repoll recovery via ensureServerImpl on a DIFFERENT port dispatches reconnect instead of live surgery (audit r2)', async () => {
  const deps = makeDeps()
  let listProjectsFailing = false
  deps.client.listProjects = vi.fn(() =>
    listProjectsFailing ? Promise.reject(new Error('down')) : Promise.resolve([project]),
  )
  deps.ensureServerImpl = vi.fn(() => Promise.resolve({ ok: true, server: { ...server, port: 4901 } }))
  const onAction = vi.fn()
  const { lastFrame, unmount } = render(
    React.createElement(App, { ...deps, onAction, projectPollMs: 10 }),
  )
  try {
    await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
    listProjectsFailing = true
    await waitFor(() => onAction.mock.calls.some((c: any) => c[0].type === 'reconnect'))
  } finally {
    unmount()
  }
})

// #279: the banner says why, and says it while recovery is still running.
test('the server-down banner names the failure, before recovery returns and after it fails', async () => {
  const deps = makeDeps()
  deps.client.listProjects = vi.fn(() => Promise.reject(new Error('connect ECONNREFUSED')))
  let fail: (r: unknown) => void = () => {}
  deps.ensureServerImpl = vi.fn(() => new Promise((r) => (fail = r)))
  const { lastFrame, unmount } = render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 10 }))
  try {
    await waitFor(() => lastFrame().includes('opencode server unreachable (connect ECONNREFUSED)'))
    fail({ ok: false, server, reason: 'server did not become healthy' })
    await waitFor(() => lastFrame().includes('opencode server unreachable (server did not become healthy)'))
  } finally {
    unmount()
  }
})

test('a recovery that finds no opencode CLI says so instead of promising a retry', async () => {
  const deps = makeDeps()
  deps.client.listProjects = vi.fn(() => Promise.reject(new Error('down')))
  deps.ensureServerImpl = vi.fn(() => Promise.resolve({ ok: false, server, reason: OPENCODE_MISSING }))
  const { lastFrame, unmount } = render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 10 }))
  try {
    await waitFor(() => lastFrame().includes('fleetview needs the opencode CLI'))
    expect(lastFrame()).not.toContain('will keep retrying')
  } finally {
    unmount()
  }
})

test('a recovery that throws shows its message and writes it to the exit log', async () => {
  const deps = makeDeps()
  deps.client.listProjects = vi.fn(() => Promise.reject(new Error('down')))
  deps.ensureServerImpl = vi.fn(() => Promise.reject(new Error('EACCES: server.json unreadable 279')))
  const { lastFrame, unmount } = render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 10 }))
  try {
    await waitFor(() => lastFrame().includes('(EACCES: server.json unreadable 279)'))
    const log = readFileSync(join(process.env.FLEETVIEW_STATE_DIR!, 'exit.log'), 'utf8')
    expect(log.match(/server recovery failed: EACCES: server.json unreadable 279/g)).toHaveLength(1) // once, not every tick
  } finally {
    unmount()
  }
})

test('a tick that throws while the server is healthy is logged once, though its numbers vary', async () => {
  const deps = makeDeps()
  let n = 0
  deps.client.listProjects = vi.fn(() => Promise.reject(new Error(`GET /project → 500: tick 279x ${n++}`)))
  deps.ensureServerImpl = vi.fn(() => Promise.resolve({ ok: true, server }))
  const { unmount } = render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 10 }))
  const file = join(process.env.FLEETVIEW_STATE_DIR!, 'exit.log')
  const lines = () => (existsSync(file) ? readFileSync(file, 'utf8').match(/poll failed with the server healthy: GET \/project → 500: tick 279x/g) ?? [] : [])
  try {
    await waitFor(() => n > 5 && lines().length > 0)
    expect(lines()).toHaveLength(1)
  } finally {
    unmount()
  }
})

// A server that answers with an error is not unreachable: recovery finds it healthy at once, and
// the banner must not flash up every tick in between.
test('a persistent HTTP error with a healthy recovery never shows the unreachable banner', async () => {
  const deps = makeDeps()
  let n = 0
  deps.client.listProjects = vi.fn(() => (n++, Promise.reject(Object.assign(new Error('GET /project → 500: boom'), { status: 500 }))))
  // Not instant: a banner put up at once would be on screen for these 50ms.
  deps.ensureServerImpl = vi.fn(() => new Promise((r) => setTimeout(() => r({ ok: true, server }), 50)))
  const { lastFrame, unmount } = render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 10 }))
  let shown = false
  const watch = setInterval(() => (shown ||= lastFrame().includes('unreachable')), 5)
  try {
    await waitFor(() => n > 10)
    await new Promise((r) => setTimeout(r, 1500)) // past the slow-recovery delay
    expect(shown).toBe(false)
  } finally {
    clearInterval(watch)
    unmount()
  }
})

test('server-manager lines reach the notice line, including ones queued before mount', async () => {
  const deps = makeDeps()
  const notices = { show: null as ((m: string) => void) | null, queued: ['fleetview: moved to its own server 279'] }
  const { lastFrame, unmount } = render(React.createElement(App, { ...deps, notices, onAction: vi.fn() }))
  try {
    await waitFor(() => lastFrame().includes('moved to its own server 279'))
    expect(lastFrame()).not.toContain('fleetview: moved')
    expect(notices.queued).toEqual([])
    // Two in one pass are shown together: the second must not replace the first.
    notices.show!('fleetview: first warning 279. With a long tail nobody can read on one row.')
    notices.show!('fleetview: second warning 279')
    await waitFor(() => lastFrame().includes('second warning 279'))
    expect(lastFrame()).toContain('first warning 279. (more in exit.log); second warning 279')
    expect(lastFrame()).not.toContain('long tail')
  } finally {
    unmount()
  }
  expect(notices.show).toBeNull() // an unmounted roster queues again
})

test('a server-manager line that arrives while attached is shown on detach', async () => {
  const deps = makeDeps()
  const notices = { show: null as ((m: string) => void) | null, queued: [] as string[] }
  let detach: any
  const onAction = vi.fn((a: any) => (a.type === 'enter' ? new Promise((r) => { detach = r }) : undefined))
  const { lastFrame, stdin, unmount } = render(React.createElement(App, { ...deps, notices, onAction }))
  try {
    await waitFor(() => lastFrame().includes('fix tests'))
    stdin.write('\r')
    await waitFor(() => lastFrame() === '' && detach)
    notices.show!('fleetview: said while attached 279')
    await new Promise((r) => setTimeout(r, 50))
    detach({ detached: true, sessionId: 's1', worktree: '/x/alpha' })
    await waitFor(() => lastFrame().includes('said while attached 279'))
  } finally {
    unmount()
  }
})

// #279 item 5: recovery found a server on another port while attached; the remount waits for the
// detach, and the roster seen in between must not call the server unreachable.
test('a remount deferred by an attach runs after detach without an unreachable banner', async () => {
  const deps = makeDeps()
  let failing = false
  deps.client.listProjects = vi.fn(() => (failing ? Promise.reject(new Error('down')) : Promise.resolve([project])))
  deps.ensureServerImpl = vi.fn(() => Promise.resolve({ ok: true, server: { ...server, port: 4901 } }))
  let detach: any
  const onAction = vi.fn((a: any) => (a.type === 'enter' ? new Promise((r) => { detach = r }) : undefined))
  const { lastFrame, stdin, unmount } = render(React.createElement(App, { ...deps, onAction, projectPollMs: 10 }))
  let shown = false
  const watch = setInterval(() => (shown ||= lastFrame().includes('unreachable')), 2)
  try {
    await waitFor(() => lastFrame().includes('fix tests'))
    stdin.write('\r')
    await waitFor(() => lastFrame() === '' && detach)
    failing = true
    await waitFor(() => deps.ensureServerImpl.mock.calls.length > 0)
    await new Promise((r) => setTimeout(r, 50))
    expect(onAction).not.toHaveBeenCalledWith({ type: 'reconnect' }) // not while the pty owns the terminal
    detach({ detached: true, sessionId: 's1', worktree: '/x/alpha' })
    await waitFor(() => onAction.mock.calls.some((c: any) => c[0].type === 'reconnect'))
    expect(shown).toBe(false)
  } finally {
    clearInterval(watch)
    unmount()
  }
})

test('errorText names the cause undici hides behind "fetch failed"', () => {
  expect(errorText(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }))).toBe('fetch failed (ECONNREFUSED)')
  expect(errorText(new Error('plain'))).toBe('plain')
})

test('dispatch targets the selected row\'s project, so a repoll reorder cannot redirect it (F1)', async () => {
  const deps = makeDeps()
  // beta is newer than alpha, so once discovered it sorts ahead of alpha and becomes the
  // most-recently-updated project — the fallback pickTarget would choose if nothing were selected.
  const beta = { id: 'b-1', worktree: '/x/beta', vcs: 'git', time: { created: 1, updated: 2000 } }
  // gate discovery on a flag so the repoll can't win the race before the prompt is typed
  let discoverBeta = false
  deps.client.listProjects = vi.fn(() => Promise.resolve(discoverBeta ? [beta, project] : [project]))
  deps.client.listSessions = vi.fn((worktree) =>
    Promise.resolve(worktree === '/x/beta' ? [] : [{ id: 's1', title: 'fix tests' }]),
  )
  const { stdin, lastFrame, unmount } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 15 }),
  )
  try {
    await waitFor(() => lastFrame().includes('fix tests')) // initial roster rendered, s1 selected
    discoverBeta = true
    stdin.write('do a thing')
    await waitFor(() => lastFrame().includes('do a thing'))
    // beta must actually have arrived before dispatching, or the assertion proves nothing
    await waitFor(() => deps.client.listSessions.mock.calls.some((c: any) => c[0] === '/x/beta'))
    stdin.write('\r')
    await waitFor(() => deps.client.createSession.mock.calls.length >= 1)
    // the selected row belongs to alpha, so alpha wins over the newer beta
    // no title: opencode names it. agent/model ride along, unset unless @agent or /model said so.
  expect(deps.client.createSession).toHaveBeenCalledWith({ agent: undefined, model: null }, '/x/alpha')
  } finally {
    unmount()
  }
})

// Supersedes F5 ("worktree / renders its own name as the group header"): opencode's synthetic
// `global` project is no longer a group at all, so there is no header to name.
test('the synthetic global project (worktree "/") is neither a browse group nor an @repo target (#25)', async () => {
  const deps = makeDeps()
  const rootProject = { id: 'global', worktree: '/', vcs: 'git', time: { created: 1, updated: 1 } }
  deps.client.listProjects = vi.fn(() => Promise.resolve([rootProject, project]))
  deps.client.listSessions = vi.fn(() => Promise.resolve([]))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), cwd: '/x/alpha' }))
  await waitFor(() => deps.client.listProjects.mock.calls.length > 0)
  stdin.write('\x02')
  await waitFor(() => lastFrame().includes('alpha')) // browse rendered, with the real repo in it
  // Header rows carry padding and, when selected, a right-edge tail — normalise before matching.
  expect(
    lastFrame()
      .split('\n')
      .some((l) => ['/', '/ ▾ expanded'].includes(l.replace(/\s+/g, ' ').trim())),
  ).toBe(false)
})

// #22: the worktree of a session deleted with ^x^x vanishes from its repository's `sandboxes` while
// its own project record survives the merge (vanished projects are kept on purpose, so an OFFLINE
// project keeps its rows). Sticky sandbox classification is what stops it being promoted to a repo.
test('a deleted session worktree never becomes a browse group or an @repo completion (#22)', async () => {
  const deps = makeDeps()
  let deleted = false
  const alpha = (sandboxes: string[]) => ({ ...project, sandboxes })
  deps.client.listProjects = vi.fn(() =>
    Promise.resolve(deleted ? [alpha([])] : [alpha(['/x/wt/sleepy'])]),
  )
  deps.client.listSessions = vi.fn(() => Promise.resolve([]))
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), cwd: '/x/alpha', projectPollMs: 15 }),
  )
  await waitFor(() => deps.client.listSessions.mock.calls.some((c: any) => c[0] === '/x/wt/sleepy'))
  deleted = true
  const polls = deps.client.listProjects.mock.calls.length
  await waitFor(() => deps.client.listProjects.mock.calls.length > polls + 1)
  stdin.write('\x02')
  await waitFor(() => lastFrame().includes('alpha'))
  expect(lastFrame()).not.toContain('sleepy') // no group of its own, empty or otherwise
  stdin.write('\x02') // back out of browse
  stdin.write('@sleep')
  await waitFor(() => lastFrame().includes('@sleep'))
  expect(lastFrame()).not.toContain('sleepy') // and not offered as a dispatch target
})

test('dispatch is refused and keeps the prompt when every project directory is gone (#22, #102)', async () => {
  const deps = makeDeps()
  deps.dirExistsImpl = () => false
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.listProjects.mock.calls.length > 0)
  stdin.write('say hi')
  await waitFor(() => lastFrame().includes('say hi'))
  stdin.write('\r')
  // pickTarget skipped every stale project, so the message names the situation, not a dead path
  await waitFor(() => lastFrame().includes('no valid projects available'))
  expect(deps.client.createSession).not.toHaveBeenCalled()
  expect(lastFrame()).toContain('say hi') // the prompt is still there to retarget
})

test('esc quits from the unreachable screen (F6)', async () => {
  const deps = makeDeps()
  deps.serverReady = false
  deps.serverFailReason = 'opencode not installed — see https://opencode.ai'
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('(esc to quit)'))
  stdin.write('\x1B')
  await waitFor(() => onAction.mock.calls.some((c: any) => c[0].type === 'quit'))
  expect(onAction).toHaveBeenCalledWith({ type: 'quit' })
})

// --- roster membership / state grouping / browse (v3 Task 3) ---

test('membership filtering: non-member session is invisible in main, visible in browse', async () => {
  const deps = makeDeps()
  deps.roster = { groupBy: 'state', sessions: [] } // s1 not a member
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  // s1 is in the store once the stream connects (setSessions runs first); only then is its
  // absence from main the filter at work rather than discovery not having finished
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  await tick()
  expect(lastFrame()).not.toContain('fix tests')
  expect(lastFrame()).toContain('a session is asking you something')
  stdin.write('\x02')
  await waitFor(() => lastFrame().includes('fix tests'))
})

test('space in browse adds a non-member session to the roster and marks it; space again removes it', async () => {
  const deps = makeDeps()
  deps.roster = { groupBy: 'state', sessions: [] }
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0) // #168: the seed has landed (its rows are browse-only, not in the main view)
  stdin.write('\x02')
  await waitFor(() => lastFrame().includes('fix tests')) // browse is showing the row
  expect(lastFrame()).not.toContain('[roster]')
  stdin.write('\x0f')
  await waitFor(() => deps.persistRoster.mock.calls.length > 0 && lastFrame().includes('[roster]'))
  expect(deps.persistRoster).toHaveBeenCalledWith(
    expect.objectContaining({ sessions: [expect.objectContaining({ worktree: '/x/alpha', id: 's1' })] }), expect.any(Array)
  )
  expect(lastFrame()).toContain('[roster]')
  stdin.write('\x0f')
  await waitFor(() => deps.persistRoster.mock.lastCall?.[0].sessions.length === 0)
  expect(deps.persistRoster).toHaveBeenLastCalledWith(expect.objectContaining({ sessions: [] }), expect.any(Array))
  expect(lastFrame()).not.toContain('[roster]')
})

test('s toggles main groupBy between state and project, persists, and switches rendering', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  expect(lastFrame().split('\n').some((l) => l.trim().replace(/^\u276f /, '').startsWith('alpha'))).toBe(false) // state mode: no project header
  stdin.write('\x13')
  await waitFor(() => deps.persistRoster.mock.calls.some((c: any) => c[0].groupBy === 'project') && lastFrame().split('\n').some((l) => l.trim().replace(/^\u276f /, '').startsWith('alpha')))
  expect(deps.persistRoster).toHaveBeenCalledWith(expect.objectContaining({ groupBy: 'project' }), [{ op: 'view', set: { groupBy: 'project' } }])
  expect(lastFrame().split('\n').some((l) => l.trim().replace(/^\u276f /, '').startsWith('alpha'))).toBe(true) // project mode: v2-style project header
  stdin.write('\x13')
  await waitFor(() => deps.persistRoster.mock.lastCall?.[0].groupBy === 'state')
  expect(deps.persistRoster).toHaveBeenLastCalledWith(expect.objectContaining({ groupBy: 'state' }), expect.any(Array))
})

// A roster save that throws (full disk, unwritable config dir) used to propagate through
// updateRoster into the Ink input handler and crash the TUI over a disk hiccup.
test('a failing roster save flashes instead of crashing the input handler', async () => {
  const deps = makeDeps()
  deps.persistRoster = vi.fn(() => {
    throw new Error('disk full')
  })
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x13') // ^s → updateRoster → persist throws
  await waitFor(() => lastFrame().includes("couldn't save roster"))
  // the in-memory toggle still happened and the app is still alive
  expect(lastFrame().split('\n').some((l) => l.trim().replace(/^❯ /, '').startsWith('alpha'))).toBe(true)
})

test('empty roster in state grouping shows the three-category skeleton with placeholders', async () => {
  const deps = makeDeps()
  deps.roster = { groupBy: 'state', sessions: [] }
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('needs input'))
  const frame = lastFrame()
  expect(frame).toContain('working')
  expect(frame).toContain('completed')
  // every empty category shows its description, not a bare "no items" (#91.1)
  expect(frame).toContain('a session is asking you something')
  expect(frame).toContain('a session is running right now')
  expect(frame).toContain('finished, failed, or stopped sessions land here')
})

test('ghost-only roster (member session no longer exists anywhere) still shows the skeleton, not a blank screen (F1)', async () => {
  const deps = makeDeps()
  // 'ghost' is a roster member but never appears in listSessions — nothing to render for it.
  deps.roster = { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'ghost', addedAt: 1 }] }
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('a session is asking you something'))
})

test('state grouping orders needs input → working → completed with correct headers', async () => {
  const deps = makeDeps()
  deps.roster = {
    groupBy: 'state',
    sessions: [
      { worktree: '/x/alpha', id: 'sw', addedAt: 1 },
      { worktree: '/x/alpha', id: 'sr', addedAt: 2 },
      { worktree: '/x/alpha', id: 'sd', addedAt: 3 },
      { worktree: '/x/alpha', id: 'si', addedAt: 4 },
    ],
  }
  deps.seen = { '/x/alpha:sd': { updated: 3, hasRun: true } } // prewarm sd as done without needing a run event
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      { id: 'sw', title: 'waiting one', time: { updated: 1 } },
      { id: 'sr', title: 'running one', time: { updated: 2 } },
      { id: 'sd', title: 'done one', time: { updated: 3 } },
      { id: 'si', title: 'idle one', time: { updated: 4 } },
    ]),
  )
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), seen: deps.seen }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 'sw', id: 'p1' } })
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 'sr', status: { type: 'busy' } } })
  await tick()
  // Skip the header block: its summary count also says "working"/"completed", and this
  // test is about the order of the group headers below it. Height comes from headerRows so the
  // wordmark growing the header can't silently re-include the summary line.
  const frame = lastFrame().split('\n').slice(headerRows(80)).join('\n')
  const idx = ['needs input', 'working', 'completed'].map((label) => frame.indexOf(label))
  expect(idx.every((i) => i !== -1), `missing group header in:\n${frame}`).toBe(true)
  expect(idx).toEqual([...idx].sort((a, b) => a - b))
})

test('main footer lists the chords that fit; the rest live behind ?', async () => {
  const deps = makeDeps()
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('^b browse'))
  // ^s and ^r moved off the footer to keep it on one row; they are still in `?`.
  expect(lastFrame()).toContain('? help')
  expect(lastFrame()).not.toContain('^s group')
})

test('browse footer shows ^o add/remove and back hint', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write('\x02')
  await waitFor(() => lastFrame().includes('^o add/remove'))
  expect(lastFrame()).toContain('^b back')
})

test('esc in browse returns to main', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write('\x02')
  await waitFor(() => lastFrame().includes('^o add/remove'))
  stdin.write('\x1B')
  await waitFor(() => !lastFrame().includes('^o add/remove'))
  expect(lastFrame()).toContain('^b browse') // the main footer, not a blank frame
})
