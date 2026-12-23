import React from 'react'
import { test, expect, vi } from 'vitest'
import { tick, typeText, waitFor } from './helpers.ts'
import { App } from '../src/app.ts'
import { OPENCODE_MISSING } from '../src/backends/opencode/server-manager.ts'
import { ownershipLost, ownershipVerified } from '../src/backends/opencode/request.ts'
import { makeDeps, pressUntil, project, render, server } from './app-helpers.ts'

// Deflake: this used to await a fixed 20ms tick() before asserting — under load the discovery
// chain (listProjects → listSessions → connectEvents → seedLiveState) can take longer than that,
// making the test flaky. waitFor polls the actual rendered condition instead of a wall-clock guess.
test('discovery populates groups: listProjects + per-project listSessions seed the roster', async () => {
  const deps = makeDeps()
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  expect(deps.client.listProjects).toHaveBeenCalled()
  expect(deps.client.listSessions).toHaveBeenCalledWith('/x/alpha')
  expect(deps.connectEventsImpl).toHaveBeenCalledWith(
    { ...server, directory: '/x/alpha' },
    expect.objectContaining({ onEvent: expect.any(Function) }),
  )
  const frame = lastFrame()
  expect(frame).toContain('fix tests')
  expect(frame).not.toContain('alpha') // state grouping never names the directory
})

test('server unreachable renders only the restart message', async () => {
  const deps = makeDeps()
  deps.serverReady = false
  deps.serverFailReason = 'server did not become healthy'
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await tick()
  const frame = lastFrame()
  expect(frame).toContain('opencode server unreachable — restart fleetview')
  expect(frame).toContain('server did not become healthy')
  expect(frame).not.toContain('move')
  expect(deps.client.listProjects).not.toHaveBeenCalled()
})

// M6: a missing opencode CLI is not fixed by a restart, so it gets its own headline. cli.ts only
// leaves the roster on this screen when claude and copilot are missing too (M7), so it names all three.
test('opencode missing leads with the install message, not the restart one', async () => {
  const deps = makeDeps()
  deps.serverReady = false
  deps.serverFailReason = OPENCODE_MISSING
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await tick()
  const frame = lastFrame().replace(/\s+/g, ' ')
  expect(frame).toContain('fleetview needs at least one of opencode, claude or copilot on your PATH. Install one (opencode from https://opencode.ai) and run fleetview again.')
  expect(frame).not.toContain('restart fleetview')
  expect(deps.client.listProjects).not.toHaveBeenCalled()
})

test('repoll discovers a new project and seeds + streams it (browse view)', async () => {
  const deps = makeDeps()
  const beta = { id: 'b-1', worktree: '/x/beta', vcs: 'git', time: { created: 1, updated: 2000 } }
  deps.client.listProjects = vi
    .fn()
    .mockResolvedValueOnce([project])
    .mockResolvedValue([project, beta])
  const { stdin, lastFrame, unmount } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 15 }),
  )
  try {
    await waitFor(() => lastFrame().includes('fix tests'))
    stdin.write('\x02') // browse shows every discovered project regardless of roster membership
    await waitFor(() => lastFrame().includes('beta')) // repoll discovered + seeded + rendered it
    expect(deps.client.listSessions).toHaveBeenCalledWith('/x/beta')
    await waitFor(() => deps.client.sessionStatus.mock.calls.some((c: any) => c[0] === '/x/beta'))
    expect(deps.client.listPermissions).toHaveBeenCalledWith('/x/beta')
    expect(deps.connectEventsImpl).toHaveBeenCalledWith(
      { ...server, directory: '/x/beta' },
      expect.objectContaining({ onEvent: expect.any(Function) }),
    )
  } finally {
    unmount() // stop the 15ms repoll interval — it would otherwise fire for the rest of the suite
  }
})

test('lists sessions on start; Enter emits enter action with worktree', async () => {
  const deps = makeDeps()
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\r')
  await waitFor(() => onAction.mock.calls.length > 0) // #222: the attach starts after the commit that hides the roster
  expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ type: 'enter', sessionId: 's1', worktree: '/x/alpha' }))
})

test('typing a prompt and pressing Enter dispatches createSession + promptAsync with directory', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r') // input holds text → dispatch, not attach
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  // no title: opencode names it. agent/model ride along, unset unless @agent or /model said so.
  expect(deps.client.createSession).toHaveBeenCalledWith({ agent: undefined, model: null }, '/x/alpha')
  expect(deps.client.promptAsync).toHaveBeenCalledWith('s9', 'do a thing', '/x/alpha')
})

test('a malformed id from createSession is refused: no prompt, no roster membership (#274)', async () => {
  const deps = makeDeps()
  deps.client.createSession = vi.fn(() => Promise.resolve({ id: '-x\x1b[2J' }))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('dispatch refused: the server returned a malformed session id'))
  expect(lastFrame()).not.toContain('offline')
  expect(deps.client.promptAsync).not.toHaveBeenCalled()
  expect(JSON.stringify(deps.persistRoster?.mock?.calls ?? [])).not.toContain('-x')
})

test('launch --model / --agent seed the dispatch model and default agent (#87)', async () => {
  const deps = makeDeps()
  const model = { providerID: 'anthropic', id: 'claude-opus-5' }
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), initialModel: model, initialAgent: 'reviewer' }),
  )
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => deps.client.createSession.mock.calls.length > 0)
  expect(deps.client.createSession).toHaveBeenCalledWith({ agent: 'reviewer', model }, '/x/alpha')
})

test('an @agent prefix overrides the launch --agent default (#87)', async () => {
  const deps = makeDeps()
  deps.client.listAgents = vi.fn(() => Promise.resolve([{ name: 'build' }, { name: 'reviewer' }]))
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), initialAgent: 'build' }),
  )
  await waitFor(() => deps.client.listAgents.mock.calls.length > 0)
  stdin.write('@reviewer look at the diff')
  await waitFor(() => lastFrame().includes('@reviewer look at the diff█'))
  stdin.write('\r')
  await waitFor(() => deps.client.createSession.mock.calls.length > 0)
  expect(deps.client.createSession).toHaveBeenCalledWith({ agent: 'reviewer', model: null }, '/x/alpha')
})

test('the header shows the launch --model instead of "default model" (#87)', async () => {
  const deps = makeDeps()
  const { lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), initialModel: { providerID: 'anthropic', id: 'claude-opus-5' } }),
  )
  await waitFor(() => lastFrame().includes('anthropic/claude-opus-5'))
  expect(lastFrame()).not.toContain('default model')
})

test('dispatch auto-adds the new session to the roster and persists before promptAsync', async () => {
  const deps = makeDeps()
  const order: any[] = []
  deps.client.createSession = vi.fn(() => {
    order.push('createSession')
    return Promise.resolve({ id: 's9' })
  })
  deps.persistRoster = vi.fn((r: any) => order.push(`persistRoster:${r.sessions.map((s: any) => s.id).join(',')}`))
  deps.client.promptAsync = vi.fn(() => {
    order.push('promptAsync')
    return Promise.resolve({})
  })
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => order.length >= 3)
  expect(order[0]).toBe('createSession')
  expect(order[1]).toContain('persistRoster')
  expect(order[1]).toContain('s9')
  expect(order[2]).toBe('promptAsync') // membership persisted BEFORE promptAsync — dispatch counts even if the prompt fails
})

test('dispatch selects the new session, so Enter attaches to it', async () => {
  const deps = makeDeps()
  deps.client.listSessions = vi.fn(() => Promise.resolve([
    { id: 's1', title: 'fix tests', time: { updated: Date.now() } },
    { id: 's9', title: 'do a thing', time: { updated: Date.now() } },
  ]))
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('dispatched into'))
  // empty input + Enter attaches the selected row — it must be the session just dispatched,
  // not whatever was under the cursor before
  await pressUntil(stdin, '\r', () => onAction.mock.calls.some((c: any) => c[0].type === 'enter'))
  expect((onAction.mock.calls as any).at(-1)[0]).toMatchObject({ type: 'enter', sessionId: 's9' })
})

test('an arrow-key move while the dispatch is in flight wins over the auto-select', async () => {
  const deps = makeDeps()
  deps.client.listSessions = vi.fn(() => Promise.resolve([
    { id: 's1', title: 'fix tests', time: { updated: Date.now() } },
    { id: 's2', title: 'other work', time: { updated: Date.now() - 1000 } },
    // s9 sorts below s2: its roster row appears mid-dispatch (membership lands before promptAsync),
    // and the single ↓ below must step onto s2, not onto the new row.
    { id: 's9', title: 'do a thing', time: { updated: Date.now() - 5000 } },
  ]))
  deps.roster = { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 's1', addedAt: 1 }, { worktree: '/x/alpha', id: 's2', addedAt: 2 }] }
  let release: any
  deps.client.promptAsync = vi.fn(() => new Promise((r) => { release = r }))
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('other work'))
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r') // dispatch, now held open inside promptAsync
  await waitFor(() => !!release)
  stdin.write('\x1B[B') // user steps onto s2 while the dispatch is still in flight
  await tick()
  release({})
  await waitFor(() => lastFrame().includes('dispatched into'))
  // Enter attaches the row the user walked to, not the just-dispatched session
  await pressUntil(stdin, '\r', () => onAction.mock.calls.some((c: any) => c[0].type === 'enter'))
  expect((onAction.mock.calls as any).at(-1)[0]).toMatchObject({ type: 'enter', sessionId: 's2' })
})

test('dispatch membership survives a promptAsync failure', async () => {
  const deps = makeDeps()
  deps.client.promptAsync = vi.fn(() => Promise.reject(new Error('down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => deps.persistRoster.mock.calls.some((c: any) => c[0].sessions.some((s: any) => s.id === 's9')))
  expect(deps.persistRoster).toHaveBeenCalledWith(
    expect.objectContaining({
      sessions: expect.arrayContaining([expect.objectContaining({ worktree: '/x/alpha', id: 's9' })]),
    }), expect.any(Array)
  )
})

test('browse: ^x twice deletes selected session (stop, then delete)', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write('\x02')
  await tick()
  stdin.write('\x18')
  await tick()
  stdin.write('\x18')
  await waitFor(() => deps.client.deleteSession.mock.calls.length > 0)
  expect(deps.client.deleteSession).toHaveBeenCalledWith('s1', '/x/alpha')
})

test('browse: ^x twice also prunes the ghost roster membership + persists (F1)', async () => {
  const deps = makeDeps() // s1 starts as a roster member (default fixture)
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write('\x02')
  await tick()
  stdin.write('\x18')
  await tick()
  stdin.write('\x18')
  await waitFor(() => deps.client.deleteSession.mock.calls.length > 0 && deps.persistRoster.mock.calls.some((c: any) => c[0].sessions.length === 0))
  expect(deps.client.deleteSession).toHaveBeenCalledWith('s1', '/x/alpha')
  expect(deps.persistRoster).toHaveBeenCalledWith(expect.objectContaining({ sessions: [] }), expect.any(Array))
})

test('main: ^o removes from roster only — session NOT deleted or stopped', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x0f')
  // the removal has landed before the absence of a delete/stop is worth anything
  await waitFor(() => deps.persistRoster.mock.calls.some((c: any) => c[0].sessions.length === 0))
  await waitFor(() => lastFrame().includes('a session is asking you something'))
  expect(deps.client.deleteSession).not.toHaveBeenCalled()
  expect(deps.client.abortSession).not.toHaveBeenCalled()
  expect(lastFrame()).toContain('a session is asking you something')
})

test('main: ^x twice removes from roster AND deletes the session', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write('\x18')
  await tick()
  stdin.write('\x18')
  await waitFor(() => deps.client.deleteSession.mock.calls.length > 0 && deps.persistRoster.mock.calls.some((c: any) => c[0].sessions.length === 0))
  expect(deps.client.deleteSession).toHaveBeenCalledWith('s1', '/x/alpha')
  expect(deps.persistRoster).toHaveBeenCalledWith(expect.objectContaining({ sessions: [] }), expect.any(Array))
})

test('main: ^x twice — deleteSession failure re-adds membership so the row reappears, not silently gone (F2)', async () => {
  const deps = makeDeps()
  deps.client.deleteSession = vi.fn(() => Promise.reject(new Error('down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x18')
  await tick()
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('fix tests')) // row reappeared instead of vanishing on failure
  await waitFor(() => lastFrame().includes('∙')) // the row's shape carries "can't answer" now
  expect(deps.persistRoster).toHaveBeenLastCalledWith(
    expect.objectContaining({
      sessions: expect.arrayContaining([expect.objectContaining({ worktree: '/x/alpha', id: 's1' })]),
    }), expect.any(Array)
  )
})

test('main: a single ^x stops without deleting, and says a second press would delete', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  // Wait for the row, not a fixed tick: under full-suite load the first render can take longer than
  // 20ms, and a ^x before the row exists selects nothing, so the wait below timed out.
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x18')
  await waitFor(() => deps.client.abortSession.mock.calls.length > 0 && lastFrame().includes('^x again to delete'))
  expect(deps.client.abortSession).toHaveBeenCalledWith('s1', '/x/alpha')
  expect(deps.client.deleteSession).not.toHaveBeenCalled()
  expect(deps.persistRoster).not.toHaveBeenCalled()
  expect(lastFrame()).toContain('^x again to delete')
  expect(lastFrame()).toContain('fix tests')
})

test('unmount before startup resolves leaks no connections', async () => {
  const deps = makeDeps()
  let resolveList: any
  deps.client.listProjects = vi.fn(() => new Promise((r) => { resolveList = r }))
  const { unmount } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  unmount()
  resolveList([project])
  await tick()
  expect(deps.connectEventsImpl).not.toHaveBeenCalled()
})

test('dispatch failure flags project offline instead of crashing', async () => {
  const deps = makeDeps()
  deps.client.createSession = vi.fn(() => Promise.reject(new Error('server down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await tick()
  stdin.write('\x02') // offline is flagged on the project header — visible in browse
  await tick()
  await waitFor(() => lastFrame().includes('offline'))
})

test('r renames selected session', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write('\x12')
  await tick()
  await typeText(stdin, lastFrame, ' v2')
  stdin.write('\r')
  await waitFor(() => deps.client.renameSession.mock.calls.length > 0)
  expect(deps.client.renameSession).toHaveBeenCalledWith('s1', 'fix tests v2', '/x/alpha')
})

// #112.3: a paste into the rename input must have C0 bytes / escape residue stripped, the same as
// the dispatch input, so they don't land verbatim in the title sent to the server.
test('#112.3: rename input strips control bytes and escape residue from a paste', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write('\x12')
  await tick()
  await typeText(stdin, lastFrame, ' v2\x00\x07\x1f', ' v2') // NUL, BEL, and a C0 unit-separator byte from a paste
  stdin.write('\r')
  await waitFor(() => deps.client.renameSession.mock.calls.length > 0)
  expect(deps.client.renameSession).toHaveBeenCalledWith('s1', 'fix tests v2', '/x/alpha')
})

// M3: backspace must remove a whole grapheme, not just the last UTF-16 code unit — a raw
// slice(0, -1) after a surrogate-pair emoji leaves a lone (unpaired) surrogate behind.
test('M3: backspace in the rename input after an emoji removes the whole emoji, not half of it', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write('\x12')
  await tick()
  await typeText(stdin, lastFrame, '🔥')
  stdin.write('\x7F') // backspace
  await waitFor(() => lastFrame().includes('Rename: fix tests█'))
  stdin.write('\r')
  await waitFor(() => deps.client.renameSession.mock.calls.length > 0)
  expect(deps.client.renameSession).toHaveBeenCalledWith('s1', 'fix tests', '/x/alpha')
  expect(deps.client.renameSession.mock.calls[0][1].isWellFormed()).toBe(true) // no lone surrogate left behind
})

test('rename failure flags project offline instead of crashing', async () => {
  const deps = makeDeps()
  deps.client.renameSession = vi.fn(() => Promise.reject(new Error('down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write('\x12')
  await tick()
  await typeText(stdin, lastFrame, ' v2')
  stdin.write('\r')
  await tick()
  stdin.write('\x02') // offline is flagged on the project header — visible in browse
  await tick()
  await waitFor(() => lastFrame().includes('offline'))
})

test('browse: kill failure flags project offline instead of crashing', async () => {
  const deps = makeDeps()
  deps.client.deleteSession = vi.fn(() => Promise.reject(new Error('down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write('\x02')
  await tick()
  stdin.write('\x18')
  await tick()
  stdin.write('\x18')
  await tick()
  await waitFor(() => lastFrame().includes('offline'))
})

test('a succeeding CRUD call clears a sticky offline flag from an earlier failure', async () => {
  const deps = makeDeps()
  deps.client.deleteSession = vi.fn(() => Promise.reject(new Error('down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  stdin.write('\x02')
  await tick()
  stdin.write('\x18')
  await tick()
  stdin.write('\x18')
  await tick()
  await waitFor(() => lastFrame().includes('offline')) // deleteSession failure flagged it

  deps.client.renameSession = vi.fn(() => Promise.resolve({}))
  stdin.write('\x12')
  await tick()
  await typeText(stdin, lastFrame, ' v2')
  stdin.write('\r')
  await tick()
  await waitFor(() => !lastFrame().includes('offline')) // renameSession success on the same project clears it
})

test('reconnect (onOnline) re-syncs the session list', async () => {
  const deps = makeDeps()
  deps.client.listSessions = vi
    .fn()
    .mockResolvedValueOnce([{ id: 's1', title: 'fix tests', time: { updated: Date.now() } }])
    .mockResolvedValueOnce([{ id: 's1', title: 'renamed while offline', time: { updated: Date.now() } }])
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  const onOnline = deps.connectEventsImpl.mock.calls[0][1].onOnline
  onOnline('/x/alpha')
  await tick()
  await waitFor(() => lastFrame().includes('renamed while offline'))
})

// #216: a stream that drops with ownership lost withholds the password until a probe re-checks the
// server, so the probe (a poll round) runs right away, not up to projectPollMs later.
test('a stream drop with ownership lost re-probes the server immediately', async () => {
  const deps = makeDeps()
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 60_000 }))
  await waitFor(() => lastFrame().includes('fix tests'))
  const before = deps.client.listProjects.mock.calls.length
  const base = `http://${server.host}:${server.port}`
  ownershipLost(base)
  try {
    deps.connectEventsImpl.mock.calls[0][1].onOffline('/x/alpha')
    // The 60s poll cannot have fired: only the drop's own re-probe lists projects again.
    await waitFor(() => deps.client.listProjects.mock.calls.length > before)
  } finally {
    ownershipVerified(base) // module state: don't leak a lost origin into later tests
  }
})

test('session.deleted SSE event prunes roster membership and persists (explicit delete evidence, F1)', async () => {
  const deps = makeDeps() // s1 starts as a roster member (default fixture)
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'session.deleted', properties: { info: { id: 's1' } } })
  await waitFor(() => deps.persistRoster.mock.calls.some((c: any) => c[0].sessions.length === 0))
  expect(deps.persistRoster).toHaveBeenCalledWith(expect.objectContaining({ sessions: [] }), expect.any(Array))
})

test('killing the selected last row clamps selection; Enter targets the remaining session', async () => {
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
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('second')) // #168: wait for the row, not a fixed tick
  stdin.write('\x1B[B') // down arrow → select s2 (last row)
  await tick()
  stdin.write('\x0f') // main: remove s2 from roster (not a hard delete)
  await waitFor(() => !lastFrame().includes('second'))
  stdin.write('\r')
  await waitFor(() => onAction.mock.calls.length > 0)
  expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ type: 'enter', sessionId: 's1', worktree: '/x/alpha' }))
})

test('browse caps to 10 most-recent sessions per project and shows hidden count', async () => {
  const deps = makeDeps()
  const now = Date.now() // captured once — calling Date.now() per iteration is flaky under load,
  // since real wall-clock drift between calls can exceed the 1ms-per-index spacing this test relies on.
  const sessions = Array.from({ length: 12 }, (_, i) => ({
    id: `s${i}`,
    title: `session ${i}`,
    time: { updated: now - i }, // s0 newest .. s11 oldest
  }))
  deps.client.listSessions = vi.fn(() => Promise.resolve(sessions))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.listSessions.mock.calls.length > 0)
  stdin.write('\x02')
  await waitFor(() => lastFrame().includes('… 2 more'))
  const frame = lastFrame()
  for (let i = 0; i < 10; i++) expect(frame).toContain(`session ${i}`)
  expect(frame).not.toContain('session 10')
  expect(frame).not.toContain('session 11')
  expect(frame).toContain('… 2 more')
})

// #252: an idle roster's listings notify on every tick; each save is an fsync and a rename, so a
// payload identical to the last one written is not written again.
test('an idle roster writes seen.json once, not on every tick', async () => {
  const deps = makeDeps()
  deps.client.listSessions = vi.fn(() => Promise.resolve([{ id: 's1', title: 'fix tests', time: { updated: 1_000 } }]))
  const persistSeen = vi.fn()
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), persistSeen, projectPollMs: 20 }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await waitFor(() => persistSeen.mock.calls.length > 0)
  await new Promise((r) => setTimeout(r, 2_500)) // two more flush windows of relisting
  expect(deps.client.listSessions.mock.calls.length).toBeGreaterThan(5)
  expect(persistSeen).toHaveBeenCalledTimes(1)
})

// #315: a save skipped on a busy lock (persistSeen answers false) is not recorded as written, so the
// identical payload is retried on the next tick, and again on the way out if it is still unsaved.
test('a seen.json save skipped on a busy lock is retried with the same payload', async () => {
  const deps = makeDeps()
  deps.client.listSessions = vi.fn(() => Promise.resolve([{ id: 's1', title: 'fix tests', time: { updated: 1_000 } }]))
  let busy = true
  const persistSeen = vi.fn(() => !busy)
  const { lastFrame, unmount } = render(React.createElement(App, { ...deps, onAction: vi.fn(), persistSeen, projectPollMs: 20 }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await waitFor(() => persistSeen.mock.calls.length >= 2) // retried though nothing changed
  busy = false
  const calls = persistSeen.mock.calls.length
  await waitFor(() => persistSeen.mock.calls.length > calls)
  await new Promise((r) => setTimeout(r, 1_500)) // written now: the idle ticks stop saving
  const settled = persistSeen.mock.calls.length
  unmount()
  expect(persistSeen).toHaveBeenCalledTimes(settled)
  expect(JSON.stringify(persistSeen.mock.calls.at(-1))).toBe(JSON.stringify(persistSeen.mock.calls[0]))
})

test('the exit flush retries a save the busy lock skipped', async () => {
  const deps = makeDeps()
  const persistSeen = vi.fn(() => false)
  const { lastFrame, unmount } = render(React.createElement(App, { ...deps, onAction: vi.fn(), persistSeen }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await waitFor(() => persistSeen.mock.calls.length > 0)
  const calls = persistSeen.mock.calls.length
  unmount()
  expect(persistSeen.mock.calls.length).toBe(calls + 1)
})

// The save runs on a timer, where a throw is an uncaught exception and cli.ts exits on those.
test('a seen.json save that fails shows a notice and leaves the roster up', async () => {
  const deps = makeDeps()
  const persistSeen = vi.fn(() => {
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
  })
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), persistSeen }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await waitFor(() => lastFrame().includes("couldn't save seen state (ENOSPC)")) // says why
  expect(persistSeen).toHaveBeenCalled()
  expect(lastFrame()).toContain('fix tests')
})

test('seen map prewarms done status on mount; persistSeen called with snapshot', async () => {
  const deps = makeDeps()
  deps.client.listSessions = vi.fn(() => Promise.resolve([{ id: 's1', title: 'fix tests', time: { updated: 0 } }]))
  const persistSeen = vi.fn()
  const seen = { '/x/alpha:s1': { updated: 0, hasRun: true } }
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), seen, persistSeen }))
  await waitFor(() => lastFrame().includes('completed'))
  await waitFor(() => persistSeen.mock.calls.length > 0)
  const snap = persistSeen.mock.calls.at(-1)![0]
  expect(snap['/x/alpha:s1']).toEqual({ updated: 0, hasRun: true, stopped: false })
})

// #176: the first ^x stops, the second deletes. A first ^x on a finished row that is never confirmed
// must leave its result alone, not relabel it `stopped` (persisted, and outranking done).
test('a first ^x on a finished row does not relabel it stopped', async () => {
  const deps = makeDeps()
  deps.client.listSessions = vi.fn(() => Promise.resolve([{ id: 's1', title: 'fix tests', time: { updated: 0 } }]))
  const persistSeen = vi.fn()
  const seen = { '/x/alpha:s1': { updated: 0, hasRun: true } }
  const { stdin, lastFrame, unmount } = render(React.createElement(App, { ...deps, onAction: vi.fn(), seen, persistSeen }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('stopped "fix tests"')) // the abort itself went through
  unmount() // flushes the coalesced seen.json write
  expect(persistSeen.mock.calls.at(-1)![0]['/x/alpha:s1']).toMatchObject({ hasRun: true, stopped: false })
})

test('a first ^x on a running row still records the stop', async () => {
  const deps = makeDeps()
  const persistSeen = vi.fn()
  const { stdin, lastFrame, unmount } = render(React.createElement(App, { ...deps, onAction: vi.fn(), persistSeen }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'busy' } } })
  await waitFor(() => lastFrame().includes('1 working'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('stopped "fix tests"'))
  unmount()
  expect(persistSeen.mock.calls.at(-1)![0]['/x/alpha:s1']).toMatchObject({ stopped: true })
})

test('a mid-arm reorder cannot make the second ^x delete a different session than the one it armed', async () => {
  const deps = makeDeps()
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      { id: 's1', title: 'first', time: { updated: Date.now() } },
      { id: 's2', title: 'second', time: { updated: Date.now() - 500 } },
    ]),
  )
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0) // #168: the seed has landed (its rows are browse-only, not in the main view)
  stdin.write('\x02')
  await waitFor(() => lastFrame().includes('❯'))
  stdin.write('\x18') // arms the delete on s1 (top row)
  await waitFor(() => lastFrame().includes('"first"'))
  // SSE event marks s2 busy, bumping its updatedAt above s1 and reordering the roster — the
  // selection index now points at a different session than the one the arm was taken on.
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's2', status: { type: 'busy' } } })
  const rowOf = (title: string) => lastFrame().split('\n').findIndex((l) => l.includes(title) && !l.includes(`"${title}"`))
  await waitFor(() => rowOf('second') >= 0 && rowOf('second') < rowOf('first')) // the reorder has rendered
  stdin.write('\x18')
  // The arm is keyed on the session, not the row index — and since #18 the selection is too, so it
  // rides the reorder down with s1 and this second press confirms the delete on the session the
  // user actually armed. Either way s2, which merely slid into s1's old slot, is never touched.
  // Waited for first: on an empty call list the every() checks below would hold vacuously.
  await waitFor(() => deps.client.deleteSession.mock.calls.length > 0)
  expect(deps.client.deleteSession.mock.calls.every((c: any[]) => c[0] === 's1')).toBe(true)
  expect(deps.client.abortSession.mock.calls.every((c: any[]) => c[0] === 's1')).toBe(true)
})

test('rename dialog survives the target session being deleted mid-dialog via SSE; Esc returns to a responsive roster', async () => {
  const deps = makeDeps()
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests')) // ^r is a no-op until a row is selected
  stdin.write('\x12') // open rename on s1
  await waitFor(() => lastFrame().includes('Rename:'))
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'session.deleted', properties: { info: { id: 's1' } } })
  await tick()
  // flat is now empty, but the dialog must not freeze (fall through to an inert roster)
  expect(lastFrame()).toContain('Rename:')
  stdin.write('\x1B') // Esc
  await tick()
  stdin.write('\x1B')
  await tick()
  expect(onAction).toHaveBeenCalledWith({ type: 'quit' })
})
