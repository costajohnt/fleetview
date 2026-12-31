import React from 'react'
import { test, expect, vi } from 'vitest'
import { tick, typeText, waitFor } from './helpers.ts'
import { App } from '../src/app.ts'
import { STATE_HEADERS, isolatingDeps, makeDeps, pressUntil, project, render, sectionBody, withVocab } from './app-helpers.ts'

const withProviders = (deps: any) => {
  deps.client.providers = vi.fn(() =>
    Promise.resolve({ providers: [{ id: 'anthropic', models: { 'claude-haiku': {}, 'claude-opus': {} } }] }),
  )
  return deps
}

// --- v4 Wave B: abort ---

test('main: ^x on a running session calls abortSession, roster membership unchanged', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'busy' } } })
  await tick()
  stdin.write('\x18')
  await waitFor(() => deps.client.abortSession.mock.calls.length > 0)
  expect(deps.client.abortSession).toHaveBeenCalledWith('s1', '/x/alpha')
  expect(deps.client.deleteSession).not.toHaveBeenCalled()
  expect(deps.persistRoster).not.toHaveBeenCalled() // no roster mutation on stop
  expect(lastFrame()).toContain('fix tests') // row stays
})

// I3: a session blocked on a pending permission (waiting, not busy/running) must still be
// abortable from the roster — it was previously stuck server-side with no fleetview-side stop path.
test('I3: ^x on a waiting session calls abortSession', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p1', permission: 'bash' } })
  await tick()
  stdin.write('\x18')
  await waitFor(() => deps.client.abortSession.mock.calls.length > 0)
  expect(deps.client.abortSession).toHaveBeenCalledWith('s1', '/x/alpha')
})

// M4: a session whose "waiting" comes only from the ?-heuristic (idle underneath, no real pending
// permission/question) won't get a session.status SSE event from a stop — nothing else would
// clear the heuristic, so a successful abort must clear it locally, leaving waiting immediately.
test('M4: successful stop on a heuristic-waiting session clears the heuristic — row leaves waiting immediately', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'busy' } } })
  onEvent('/x/alpha', { type: 'message.updated', properties: { sessionID: 's1', info: { id: 'm1', role: 'assistant' } } })
  onEvent('/x/alpha', {
    type: 'message.part.updated',
    properties: { sessionID: 's1', part: { type: 'text', messageID: 'm1', text: 'Should I proceed?' } },
  })
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'idle' } } })
  await waitFor(() => sectionBody(lastFrame(), 'Needs input').includes('fix tests')) // heuristic engaged, row under needs input
  stdin.write('\x18')
  await waitFor(() => deps.client.abortSession.mock.calls.length > 0)
  expect(deps.client.abortSession).toHaveBeenCalledWith('s1', '/x/alpha')
  // The notice reads stopped, not completed — the user stopped it, no result. It lands while the
  // row is still held in needs input by the pending second ^x (#15).
  await waitFor(() => lastFrame().includes('stopped'))
  // The header text always shows now (empty categories keep their placeholder), so the proof the
  // row left waiting is that needs input falls back to its placeholder once the arm lapses.
  await waitFor(() => sectionBody(lastFrame(), 'Needs input').includes('a session is asking you something'), 5000)
})

test('main: ^x on an idle session still stops it, and arms the delete', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x18')
  await waitFor(() => deps.client.abortSession.mock.calls.length > 0)
  await waitFor(() => lastFrame().includes('^x again to delete')) // offered once the stop settles
})

test('main: abortSession failure flags the project offline, same as other CRUD', async () => {
  const deps = makeDeps()
  deps.client.abortSession = vi.fn(() => Promise.reject(new Error('down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  await waitFor(() => lastFrame().includes('fix tests'))
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'busy' } } })
  stdin.write('\x18')
  // offline is a row shape now, not a word: the project can't answer, so the glyph says so
  await waitFor(() => lastFrame().includes('∙'))
})

// --- v4 Wave B: footer + error badge ---

test('main footer names the empty-input verbs', async () => {
  const deps = makeDeps()
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('⏎ attach'))
  expect(lastFrame()).toContain('space peek')
})

test('a failed session renders red and lands in the completed group', async () => {
  const deps = makeDeps()
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'busy' } } })
  onEvent('/x/alpha', { type: 'session.error', properties: { sessionID: 's1', error: { name: 'X' } } })
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'idle' } } })
  // ink strips colour outside a TTY, so the visible proof here is placement: a failed session
  // joins `completed`, per "Completed collects finished, failed, and stopped sessions together".
  // That it derives as `error` rather than `done` is covered directly in session-store.test.ts.
  await waitFor(() => lastFrame().includes('Completed'))
})

// --- Phase 2: agent-view grouping ---

// #15: the stop the first ^x performs would otherwise re-sort the row into completed while the
// confirming press is still pending, leaving the user to hunt it down the board.
test('a first ^x holds the row in its section until the arm lapses, then lets it fall into completed', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, stopArmMs: 1000, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'busy' } } })
  // sectionBody keys off the first line holding the label, which for these two is the header's
  // summary count ("1 working · 0 completed") — match the section header line itself instead.
  const sectionOf = (title: string) => {
    const lines = lastFrame().split('\n')
    const row = lines.findIndex((l) => l.includes(title))
    const headers = lines.map((l, i) => [l.trim(), i] as const).filter(([l]) => STATE_HEADERS.includes(l))
    return headers.filter(([, i]) => i < row).at(-1)?.[0]
  }
  await waitFor(() => sectionOf('fix tests') === 'Working')
  stdin.write('\x18')
  await waitFor(() => deps.client.abortSession.mock.calls.length > 0)
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'idle' } } }) // what the server reports once the abort lands
  // Wait for the stop to have actually landed — that is the moment the row would otherwise be
  // re-sorted, and asserting any earlier proves nothing.
  await waitFor(() => lastFrame().includes('stopped "fix tests"'))
  expect(sectionOf('fix tests')).toBe('Working') // held where it was, not re-sorted under the cursor
  await waitFor(() => sectionOf('fix tests') === 'Completed', 5000) // arm lapsed, row settles
}, 10000) // the arm window is real time (1s here via stopArmMs), so keep headroom over the default timeout

test('stopping a session moves it under completed without losing the selection (second ^x still lands)', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('Completed')) // the row changed groups under the cursor
  stdin.write('\x18')
  await waitFor(() => deps.client.deleteSession.mock.calls.length > 0)
  expect(deps.client.deleteSession).toHaveBeenCalledWith('s1', '/x/alpha')
})

test('the selection follows a session that changes state group, so a late second ^x targets it and not another running session', async () => {
  const deps = makeDeps()
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      { id: 's1', title: 'sleep 300 quietly', time: { updated: 2000 } },
      { id: 's2', title: 'sleep 301 command', time: { updated: 1000 } },
    ]),
  )
  deps.roster = {
    groupBy: 'state',
    sessions: [
      { worktree: '/x/alpha', id: 's1', addedAt: 1 },
      { worktree: '/x/alpha', id: 's2', addedAt: 1 },
    ],
  }
  // The rows run only by stream events; this fixture's server reports nothing running, so a
  // reconcile tick inside the 2s arm window would (correctly) settle s2. Selection is the subject.
  deps.projectPollMs = 60_000
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  // Which section a row is under — the frame's header summary line also contains every category
  // word, so sectionBody() can't be used here (same reason as the arm-hold test above).
  const sectionOf = (title: string) => {
    const lines = lastFrame().split('\n')
    const row = lines.findIndex((l) => l.includes(title))
    const headers = lines.map((l, i) => [l.trim(), i] as const).filter(([l]) => STATE_HEADERS.includes(l))
    return headers.filter(([, i]) => i < row).at(-1)?.[0]
  }
  // Both running, s1 above s2 (more recent) — so s1 is the default selection and s2 is what the
  // old first-session fallback would jump to once s1 left `working`.
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'busy' } } })
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's2', status: { type: 'busy' } } })
  await waitFor(() => sectionOf('sleep 301 command') === 'Working' && sectionOf('sleep 300 quietly') === 'Working')
  // ^x until it lands: Node can drop the first stdin chunk (see pressUntil). Re-pressing is safe
  // while nothing is armed — an unarmed press only ever arms and stops.
  await pressUntil(stdin, '\x18', () => deps.client.abortSession.mock.calls.length > 0)
  expect(deps.client.abortSession).toHaveBeenCalledWith('s1', '/x/alpha')
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'idle' } } })
  // Let the 2s arm window lapse: s1 is released into `completed`, which renames its row key.
  await waitFor(() => sectionOf('sleep 300 quietly') === 'Completed', 5000)
  const beforeSecond = deps.client.abortSession.mock.calls.length
  stdin.write('\x18') // second ^x, too late to confirm the delete — it must re-target s1, not s2
  await waitFor(() => deps.client.abortSession.mock.calls.length > beforeSecond || deps.client.deleteSession.mock.calls.length > 0)
  // Whatever the late press did (re-arm or delete), it did it to the session that was selected.
  // Only the calls this press made: the first ^x's abort on s1 would make an every() over all of
  // abortSession's calls hold no matter where the late press went, and an empty list holds vacuously.
  const late = [...deps.client.abortSession.mock.calls.slice(beforeSecond), ...deps.client.deleteSession.mock.calls]
  expect(late.length).toBeGreaterThan(0)
  expect(late.every((c: any[]) => c[0] === 's1')).toBe(true)
  expect(sectionOf('sleep 301 command')).toBe('Working') // the other session is untouched
}, 15000) // the 2s arm window is real time

test('@agent dispatches the session as that subagent and keeps it out of the prompt', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await waitFor(() => deps.client.listAgents.mock.calls.length > 0)
  stdin.write('@reviewer look at the diff')
  await waitFor(() => lastFrame().includes('@reviewer look at the diff█'))
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.createSession).toHaveBeenCalledWith({ agent: 'reviewer', model: null }, '/x/alpha')
  expect(deps.client.promptAsync).toHaveBeenCalledWith('s9', 'look at the diff', '/x/alpha')
})

test("opencode's internal agents are not offered as targets", async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.listAgents.mock.calls.length > 0)
  stdin.write('@')
  await waitFor(() => lastFrame().includes('@build'))
  expect(lastFrame()).toContain('@reviewer')
  expect(lastFrame()).not.toContain('@title') // opencode uses `title` to name sessions
})

test('tab applies the highlighted suggestion', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.listAgents.mock.calls.length > 0)
  stdin.write('@rev')
  await waitFor(() => lastFrame().includes('@reviewer'))
  stdin.write('\t')
  await waitFor(() => lastFrame().includes('@reviewer █'))
})

test('! dispatches a shell job instead of prompting a model', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('!npm test')
  await waitFor(() => lastFrame().includes('!npm test█'))
  stdin.write('\r')
  await waitFor(() => deps.client.runShell.mock.calls.length > 0)
  expect(deps.client.runShell).toHaveBeenCalledWith('s9', 'npm test', '/x/alpha', 'build')
  expect(deps.client.promptAsync).not.toHaveBeenCalled()
})

test('a ! dispatch whose command fails after it started is reported', async () => {
  const deps = withVocab(makeDeps())
  let fail: (e: Error) => void = () => {}
  deps.client.runShell = vi.fn(() => Promise.resolve({ running: new Promise((_, reject) => { fail = reject }) }))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('!npm test')
  await waitFor(() => lastFrame().includes('!npm test█'))
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('dispatched into'))
  fail(new Error('socket hang up'))
  await waitFor(() => lastFrame().includes('shell job failed after it started: ! npm test'))
})

// The `!` branch used to pass `agent ?? 'build'` while the prompt branch fell back to the launch
// --agent default, so a `fleetview --agent reviewer` run silently sent shell jobs as build.
test('! dispatch falls back to the launch --agent default like the prompt branch', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), initialAgent: 'reviewer' }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('!npm test')
  await waitFor(() => lastFrame().includes('!npm test█'))
  stdin.write('\r')
  await waitFor(() => deps.client.runShell.mock.calls.length > 0)
  expect(deps.client.runShell).toHaveBeenCalledWith('s9', 'npm test', '/x/alpha', 'reviewer')
})

test('typing a filter narrows the list instead of dispatching', async () => {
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
      { id: 's1', title: 'the busy one', time: { updated: 2 } },
      { id: 's2', title: 'the idle one', time: { updated: 1 } },
    ]),
  )
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'busy' } } })
  await waitFor(() => lastFrame().includes('the idle one'))
  stdin.write('s:working')
  await waitFor(() => !lastFrame().includes('the idle one'))
  expect(lastFrame()).toContain('the busy one')
  expect(lastFrame()).toContain('filtering')
  stdin.write('\r') // Enter must not dispatch while filtering
  await tick()
  expect(deps.client.createSession).not.toHaveBeenCalled()
})

// Agent view's filter mode: once the input is a filter, ↑/↓ pick among the rows it narrowed to
// rather than moving the caret. Rename (^r) opens on the selected row, which shows which one it is.
test('while a filter is typed, ↓ moves the selection among the filtered rows', async () => {
  const deps = makeDeps()
  deps.roster = {
    groupBy: 'state',
    sessions: [
      { worktree: '/x/alpha', id: 's1', addedAt: 1 },
      { worktree: '/x/alpha', id: 's2', addedAt: 2 },
      { worktree: '/x/alpha', id: 's3', addedAt: 3 },
    ],
  }
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      { id: 's1', title: 'busy one', time: { updated: 3 } },
      { id: 's2', title: 'busy two', time: { updated: 2 } },
      { id: 's3', title: 'the idle one', time: { updated: 1 } },
    ]),
  )
  // Busy from the status seed itself, not from events: an event can lose the race with the seed's
  // own (idle) answer under load, and a filter that then matches nothing leaves rename no row.
  deps.client.sessionStatus = vi.fn(() => Promise.resolve({ s1: { type: 'busy' }, s2: { type: 'busy' } }))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('the idle one') && lastFrame().includes('busy two'))
  stdin.write('s:working')
  await waitFor(() => !lastFrame().includes('the idle one') && lastFrame().includes('busy one') && lastFrame().includes('busy two'))
  const renamed = async () => {
    stdin.write('\x12') // ^r opens rename on the selected row
    await waitFor(() => /Rename: busy (one|two)/.test(lastFrame()))
    const title = /Rename: (busy (?:one|two))/.exec(lastFrame())![1]
    stdin.write('\x1B') // esc cancels rename; the filter stays
    await waitFor(() => !lastFrame().includes('Rename:'))
    return title
  }
  const before = await renamed()
  stdin.write(before === 'busy one' ? '\x1B[B' : '\x1B[A') // toward the other filtered row
  await tick()
  expect(await renamed()).not.toBe(before)
  expect(lastFrame()).toContain('s:working█') // the caret never moved
})

test('/model sets the dispatch model for later sessions and shows it in the header', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  expect(lastFrame()).toContain('default model')
  stdin.write('/model anthropic/claude-haiku')
  await waitFor(() => lastFrame().includes('/model anthropic/claude-haiku█'))
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('anthropic/claude-haiku'))
  stdin.write('now do a thing')
  await waitFor(() => lastFrame().includes('now do a thing█'))
  stdin.write('\r')
  await waitFor(() => deps.client.createSession.mock.calls.length > 0)
  expect(deps.client.createSession).toHaveBeenCalledWith(
    { agent: undefined, model: { providerID: 'anthropic', id: 'claude-haiku' } },
    '/x/alpha',
  )
})

test('/exit quits', async () => {
  const deps = withVocab(makeDeps())
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('/exit')
  await waitFor(() => lastFrame().includes('/exit█'))
  stdin.write('\r')
  await waitFor(() => onAction.mock.calls.length > 0)
  expect(onAction).toHaveBeenCalledWith({ type: 'quit' })
})

test('an unknown /command is sent to a new session as its first prompt', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('/review the parser change')
  await waitFor(() => lastFrame().includes('/review the parser change█'))
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.promptAsync).toHaveBeenCalledWith('s9', '/review the parser change', '/x/alpha')
})

// --- Phase 6: attaching in place ---

test('attaching keeps fleetview mounted and stops it reading the keyboard until detach', async () => {
  const deps = makeDeps()
  let detach: any
  const onAction = vi.fn((a: any) => (a.type === 'enter' ? new Promise((r) => { detach = r }) : undefined))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\r') // empty input → attach
  await waitFor(() => lastFrame() === '') // fleetview draws nothing while the child owns the terminal
  stdin.write('typing at the attached session')
  await tick()
  expect(lastFrame()).toBe('') // those keys belong to opencode, not to the dispatch input
  detach()
  await waitFor(() => lastFrame().includes('fix tests')) // straight back to a live roster
})

// The 30s re-sync would leave the roster stale for the moment the user comes back to it, so a return
// from an attach asks for one on the next tick — once, not on every tick after.
test('coming back from an attach re-syncs the streaming projects once, ahead of resyncMs', async () => {
  const deps = makeDeps()
  let detach: any
  const onAction = vi.fn((a: any) => (a.type === 'enter' ? new Promise((r) => { detach = r }) : undefined))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction, projectPollMs: 20, resyncMs: 60_000 }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\r')
  await waitFor(() => lastFrame() === '')
  const polls = deps.client.listProjects.mock.calls.length
  await waitFor(() => deps.client.listProjects.mock.calls.length > polls + 3) // ticks keep running while attached
  expect(deps.client.listSessions).toHaveBeenCalledTimes(1) // the launch seed; nothing re-synced yet
  detach()
  await waitFor(() => deps.client.listSessions.mock.calls.length === 2)
  const after = deps.client.listProjects.mock.calls.length
  await waitFor(() => deps.client.listProjects.mock.calls.length > after + 3)
  expect(deps.client.listSessions).toHaveBeenCalledTimes(2) // one re-sync, then back to the 60s clock
})

test('the attach action carries the on-screen row order for Alt+1..9', async () => {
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
      { id: 's1', title: 'first', time: { updated: 2 } },
      { id: 's2', title: 'second', time: { updated: 1 } },
    ]),
  )
  const onAction = vi.fn(() => new Promise(() => {}))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('second'))
  stdin.write('\r')
  await waitFor(() => onAction.mock.calls.length > 0)
  expect((onAction.mock.calls as any)[0][0].siblings).toEqual([
    { id: 's1', projectKey: '/x/alpha' },
    { id: 's2', projectKey: '/x/alpha' },
  ])
})

test('a dispatch says which directory it landed in', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  // @nowhere matches no repo, so it stays in the prompt and the target falls back — the notice is
  // the only thing that tells you where the session actually went.
  stdin.write('@nowhere do a thing')
  await waitFor(() => lastFrame().includes('@nowhere do a thing█'))
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('dispatched into alpha'))
  expect(deps.client.promptAsync).toHaveBeenCalledWith('s9', '@nowhere do a thing', '/x/alpha')
})

test('tab on an empty input opens the target list', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.listAgents.mock.calls.length > 0)
  stdin.write('\t')
  await waitFor(() => lastFrame().includes('@reviewer'))
  expect(lastFrame()).toContain('@build')
})

test('an attach that failed without drawing says why instead of flashing a blank screen', async () => {
  const deps = makeDeps()
  const onAction = vi.fn((a) =>
    a.type === 'enter' ? Promise.resolve({ message: "couldn't attach: /x/alpha no longer exists" }) : undefined,
  )
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('no longer exists'))
  expect(lastFrame()).toContain('fix tests') // and the roster is back
})

test('a failed dispatch keeps the prompt so it can be retried, not retyped', async () => {
  const deps = withVocab(makeDeps())
  deps.client.createSession = vi.fn(() => Promise.reject(new Error('server down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('a long prompt worth keeping')
  await waitFor(() => lastFrame().includes('a long prompt worth keeping█'))
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('dispatch failed'))
  expect(lastFrame()).toContain('a long prompt worth keeping█')
})

test('a malformed /model reports how to fix it and leaves the line intact', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('/model haiku')
  await waitFor(() => lastFrame().includes('/model haiku█'))
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('use /model'))
  expect(lastFrame()).toContain('/model haiku█')
})

test('tab with no suggestion to apply does not type a literal tab', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('plain text')
  await waitFor(() => lastFrame().includes('plain text█'))
  stdin.write('\t')
  await tick()
  expect(lastFrame()).toContain('plain text█')
})

test('arrows on an empty (skeleton-only) list do not crash and keep the skeleton', async () => {
  const deps = makeDeps()
  deps.roster = { groupBy: 'state', sessions: [] }
  deps.client.listSessions = vi.fn(() => Promise.resolve([]))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('a session is asking you something'))
  stdin.write('\x1B[B')
  stdin.write('\x1B[A')
  await tick()
  expect(lastFrame()).toContain('a session is asking you something')
})

test('/model rejects a model the server does not have, rather than poisoning later dispatches', async () => {
  const deps = withProviders(withVocab(makeDeps()))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.providers.mock.calls.length > 0)
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('/model anthropic/claude-typo')
  await waitFor(() => lastFrame().includes('claude-typo█'))
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('has no model claude-typo'))
  expect(lastFrame()).toContain('default model') // header unchanged
})

test('/model rejects an unknown provider', async () => {
  const deps = withProviders(withVocab(makeDeps()))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.providers.mock.calls.length > 0)
  stdin.write('/model nope/whatever')
  await waitFor(() => lastFrame().includes('nope/whatever█'))
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('no such provider: nope'))
})

test('/model accepts a real model, and an unreachable provider list never blocks it', async () => {
  const deps = withProviders(withVocab(makeDeps()))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.providers.mock.calls.length > 0)
  stdin.write('/model anthropic/claude-opus')
  await waitFor(() => lastFrame().includes('claude-opus█'))
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('dispatch model: anthropic/claude-opus'))

  const offline = withVocab(makeDeps())
  offline.client.providers = vi.fn(() => Promise.reject(new Error('down')))
  const second = render(React.createElement(App, { ...offline, onAction: vi.fn() }))
  await waitFor(() => second.lastFrame().includes('fix tests'))
  second.stdin.write('/model anything/goes')
  await waitFor(() => second.lastFrame().includes('anything/goes█'))
  second.stdin.write('\r')
  await waitFor(() => second.lastFrame().includes('dispatch model: anything/goes'))
})

// A paste arrives as a single chunk, newline and all. Without folding it the prompt would carry
// raw control bytes straight into a model call.
// Newlines used to be folded into spaces because the prompt was one line. `^j` made it multi-line,
// so a short paste now keeps its shape all the way to the model — the layout of a numbered list or
// a stack trace is part of what was meant.
test('a short multi-line paste keeps its newline, and the prompt arrives with it intact', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('first line\nsecond line')
  await waitFor(() => lastFrame().includes('second line█'))
  // drawn as two rows, not one folded row
  expect(lastFrame()).toContain('first line')
  expect(lastFrame()).not.toContain('first line second line')
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.promptAsync).toHaveBeenCalledWith('s9', 'first line\nsecond line', '/x/alpha')
})

// Control characters other than newline still have no business in a prompt.
test('other control characters are still stripped from a paste', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('clean\u0007text')
  await waitFor(() => lastFrame().includes('cleantext█'))
})

// "Pasted text over 800 characters or more than two lines collapses to a [Pasted text #N]
// placeholder" — and the model still receives what was pasted, not the placeholder.
test('a long paste collapses to a placeholder and is restored on dispatch', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  const wall = 'x'.repeat(900)
  stdin.write('review this: ')
  await tick()
  stdin.write(wall)
  await waitFor(() => lastFrame().includes('[Pasted text #1]'))
  expect(lastFrame()).not.toContain('xxxxxxxxxx')
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.promptAsync).toHaveBeenCalledWith('s9', `review this: ${wall}`, '/x/alpha')
})

test('text with more than two lines collapses too, and the same paste keeps its number', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('a\nb\nc\nd')
  await waitFor(() => lastFrame().includes('[Pasted text #1]'))
  await tick()
  stdin.write('a\nb\nc\nd') // the same attachment, not a second one
  await waitFor(() => lastFrame().includes('[Pasted text #1][Pasted text #1]'))
  expect(lastFrame()).not.toContain('#2')
})

// "Ctrl+J inserts a newline in the dispatch input" rather than dispatching.
test('^j adds a line to the prompt instead of sending it', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('line one')
  await tick()
  stdin.write('\n') // ^j
  await tick()
  stdin.write('line two')
  await waitFor(() => lastFrame().includes('line two█'))
  expect(deps.client.createSession).not.toHaveBeenCalled()
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.promptAsync).toHaveBeenCalledWith('s9', 'line one\nline two', '/x/alpha')
})

// Shift+Enter is a newline, as in opencode's own prompt. It arrives as its own key only under the
// kitty keyboard protocol the gate turns on (`\x1b[13;2u`); Alt+Enter in the same spelling still
// dispatches and attaches.
test('shift+enter adds a line to the prompt; kitty-spelled alt+enter still dispatches and attaches', async () => {
  const deps = withVocab(makeDeps())
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('line one')
  await tick()
  stdin.write('\x1b[13;2u') // shift+enter
  await tick()
  stdin.write('line two')
  await waitFor(() => lastFrame().includes('line two█'))
  expect(deps.client.createSession).not.toHaveBeenCalled()
  stdin.write('\x1b[13;3u') // alt+enter
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.promptAsync).toHaveBeenCalledWith('s9', 'line one\nline two', '/x/alpha')
  await waitFor(() => onAction.mock.calls.some(([a]) => a.type === 'enter'))
})

// Agent view: with text in the prompt ↑/↓ move the caret between its lines; only an empty prompt
// gives them to the roster.
test('↑ in a multi-line prompt moves the caret up a line instead of changing the selection', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('one')
  await tick()
  stdin.write('\x1b[13;2u') // shift+enter
  await tick()
  stdin.write('two')
  await tick()
  stdin.write('\x1b[A') // ↑: column 3 on line two → end of line one
  await tick()
  await typeText(stdin, lastFrame, 'X')
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.promptAsync).toHaveBeenCalledWith('s9', 'oneX\ntwo', '/x/alpha')
})

// "Ctrl+G opens the dispatch prompt in $VISUAL or $EDITOR." The host owns the terminal handover.
test('^g hands the prompt to the host editor and takes back what it returns', async () => {
  const deps = withVocab(makeDeps())
  const onAction = vi.fn((a) => (a.type === 'edit' ? Promise.resolve(`${a.text} and more`) : undefined))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('rough draft')
  await tick()
  stdin.write('\x07') // ^g
  await waitFor(() => lastFrame().includes('rough draft and more'))
  expect(onAction).toHaveBeenCalledWith({ type: 'edit', text: 'rough draft' })
})

// This is the wiring the parser test could not see: dispatch-parse's applyFilter takes an
// agent accessor, and App used to omit it, so `a:<name>` matched nothing and blanked the roster.
test('a: filters by the session agent through the real App wiring', async () => {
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
      { id: 's1', title: 'the reviewer one', agent: 'reviewer', time: { updated: 2 } },
      { id: 's2', title: 'the build one', agent: 'build', time: { updated: 1 } },
    ]),
  )
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('the build one'))
  stdin.write('a:rev')
  await waitFor(() => !lastFrame().includes('the build one'))
  expect(lastFrame()).toContain('the reviewer one')
})

test('a: on sessions with no recorded agent narrows to nothing rather than crashing', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('a:build') // fixture sessions carry no agent field
  await waitFor(() => !lastFrame().includes('fix tests'))
  expect(lastFrame()).toContain('filtering')
})

// --- round 4: async and lifecycle ---

// The guard read `attached` from the render closure that created `dispatch` — the one render where
// it is still false — so it could never fire for the race it was written for.
test('a dispatch+attach that resolves after a manual attach does not attach on top of it', async () => {
  const deps = withVocab(makeDeps())
  let releaseCreate: any
  deps.client.createSession = vi.fn(() => new Promise((r) => { releaseCreate = () => r({ id: 's9' }) }))
  const enters: any[] = []
  const onAction = vi.fn((a) => {
    if (a.type !== 'enter') return undefined
    enters.push(a.sessionId)
    return new Promise(() => {}) // an attachment that stays live
  })
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))

  stdin.write('do a thing')
  await waitFor(() => lastFrame().includes('do a thing█'))
  stdin.write('\x1B\r') // alt+enter: dispatch and attach
  await tick()
  stdin.write('\r') // meanwhile, attach to the selected row by hand
  await waitFor(() => enters.length === 1)

  releaseCreate()
  await tick()
  await tick()
  expect(enters).toEqual(['s1']) // and not a second attach for s9
})

test('a failed dispatch does not overwrite a prompt typed while it was in flight', async () => {
  const deps = withVocab(makeDeps())
  let failCreate: any
  deps.client.createSession = vi.fn(() => new Promise((_, reject) => { failCreate = () => reject(new Error('down')) }))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('the first prompt')
  await waitFor(() => lastFrame().includes('the first prompt█'))
  stdin.write('\r')
  await waitFor(() => !lastFrame().includes('the first prompt█'))
  stdin.write('a second prompt')
  await waitFor(() => lastFrame().includes('a second prompt█'))
  failCreate()
  await waitFor(() => lastFrame().includes('dispatch failed'))
  expect(lastFrame()).toContain('a second prompt█') // what the user is typing wins
  expect(lastFrame()).not.toContain('the first prompt')
})

test('help paging clamps at the last page so ↑ responds immediately', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('?')
  await waitFor(() => lastFrame().includes('Shortcuts'))
  for (let i = 0; i < 8; i++) stdin.write('\x1B[B') // press past the end
  await tick()
  const atEnd = lastFrame()
  stdin.write('\x1B[A') // one press back must move
  await waitFor(() => lastFrame() !== atEnd)
})

test('the peek header follows a rename instead of showing the prompt it opened with', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('reply'))
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'session.updated', properties: { info: { id: 's1', title: 'Named by opencode' } } })
  await waitFor(() => lastFrame().includes('Named by opencode'))
})


test('browse narrows with the same filter as the main view', async () => {
  const deps = withVocab(makeDeps())
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      { id: 's1', title: 'the busy one', time: { updated: 2 } },
      { id: 's2', title: 'the idle one', time: { updated: 1 } },
    ]),
  )
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'busy' } } })
  stdin.write('\x02') // browse
  await waitFor(() => lastFrame().includes('the idle one'))
  stdin.write('s:working')
  // the footer used to say "filtering" while browse showed everything
  await waitFor(() => !lastFrame().includes('the idle one'))
  expect(lastFrame()).toContain('the busy one')
})

// A combined success flag conflated three independent GETs: /session/status timing out made the
// question path re-add a question that /question had correctly reported as answered.
test('an unrelated endpoint failing does not resurrect an answered question', async () => {
  const deps = withVocab(makeDeps())
  deps.client.respondQuestion = vi.fn(() => Promise.reject(new Error('already answered elsewhere')))
  deps.client.sessionStatus = vi.fn(() => Promise.reject(new Error('timeout'))) // the unrelated one
  deps.client.listQuestions = vi.fn(() => Promise.resolve([])) // server says: nothing pending
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', {
    type: 'question.asked',
    properties: {
      sessionID: 's1',
      id: 'q1',
      questions: [{ question: 'go on?', header: 'go', options: [{ label: 'yes', description: '' }] }],
    },
  })
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('1. yes'))
  stdin.write('1')
  await waitFor(() => deps.client.respondQuestion.mock.calls.length > 0)
  await waitFor(() => deps.client.listQuestions.mock.calls.length > 1) // the reconcile ran
  await tick()
  expect(lastFrame()).not.toContain('? question') // stays answered
})

// The periodic pass refreshes the pending lists ADDITIVELY. Repeating the authoritative replace on
// a timer would turn any omission from GET /permission into a recurring dropped request rather than
// a rare one; adding what the store is missing carries no such risk, and it is the only recovery
// path for a `permission.asked` frame the stream dropped on an otherwise healthy connection.
test('the periodic reseed surfaces a permission whose permission.asked frame was never delivered', async () => {
  const deps = withVocab(makeDeps())
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 60 }))
  await waitFor(() => lastFrame().includes('fix tests'))
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  // The server must agree s1 is running. The fixture's default GET /session/status is `{}`, which
  // tells the 60ms poll s1 is idle — correctly overriding the older busy event — so '1 working'
  // only rendered when a frame happened to land before the next poll, and the wait below timed
  // out about half the time.
  deps.client.sessionStatus = vi.fn(() => Promise.resolve({ s1: { type: 'busy' } }))
  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 's1', status: { type: 'busy' } } })
  await waitFor(() => lastFrame().includes('1 working'))
  // it has been pending server-side all along — only its event went missing
  deps.client.listPermissions = vi.fn(() => Promise.resolve([{ id: 'p1', sessionID: 's1', permission: 'bash' }]))
  // Recovery costs a whole poll pass, and the pass is a chained sequence of awaited client calls
  // that chainSeed serialises per worktree.
  await waitFor(() => lastFrame().includes('1 awaiting input'))
})

test('the periodic reseed does not drop a pending request the server list omits', async () => {
  const deps = withVocab(makeDeps())
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 60 }))
  await waitFor(() => lastFrame().includes('fix tests'))
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'question.asked', properties: { sessionID: 's1', id: 'q9', questions: [] } })
  await waitFor(() => lastFrame().includes('1 awaiting input'))
  const questionCalls = () => deps.client.listQuestions.mock.calls.length
  const at = questionCalls()
  await waitFor(() => questionCalls() > at + 1, 15000) // two full poll passes over an empty GET /question; see the timeout note above
  expect(lastFrame()).toContain('1 awaiting input') // additive: it adds, it never sweeps
})

// #187 characterization: the permission half of the additive periodic reseed.
test('the periodic reseed does not drop a pending permission the server list omits', async () => {
  const deps = withVocab(makeDeps())
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 60 }))
  await waitFor(() => lastFrame().includes('fix tests'))
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 's1', id: 'p9', permission: 'bash' } })
  await waitFor(() => lastFrame().includes('1 awaiting input'))
  const permissionCalls = () => deps.client.listPermissions.mock.calls.length
  const at = permissionCalls()
  await waitFor(() => permissionCalls() > at + 1, 15000) // two full poll passes over an empty GET /permission
  expect(lastFrame()).toContain('1 awaiting input') // additive: it adds, it never sweeps
})

// #187 characterization: the question twin of I1's blind re-add. A failed answer whose reconcile
// cannot read /question either puts the question back rather than leaving it silently cleared.
test('respondQuestion failure + listQuestions failure falls back to a blind re-add', async () => {
  const deps = withVocab(makeDeps())
  deps.client.respondQuestion = vi.fn(() => Promise.reject(new Error('down')))
  deps.client.listQuestions = vi.fn(() => Promise.reject(new Error('down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  onEvent('/x/alpha', {
    type: 'question.asked',
    properties: { sessionID: 's1', id: 'q1', questions: [{ question: 'go on?', header: 'go', options: [{ label: 'yes', description: '' }] }] },
  })
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('1. yes'))
  stdin.write('1')
  await waitFor(() => lastFrame().includes("couldn't answer question"))
  await waitFor(() => lastFrame().includes('1. yes')) // rolled back, not left cleared
})

// "Clear the input; press twice to exit" — quitting on the first press lost the view for anyone
// reaching for Ctrl+C to dismiss something.
test('ctrl+c on an empty input warns before it quits', async () => {
  const deps = withVocab(makeDeps())
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x03')
  await waitFor(() => lastFrame().includes('press ^c again'))
  expect(onAction).not.toHaveBeenCalled()
  stdin.write('\x03')
  await waitFor(() => onAction.mock.calls.length > 0)
  expect(onAction).toHaveBeenCalledWith({ type: 'quit' })
})

test('ctrl+c still just clears a non-empty input', async () => {
  const deps = withVocab(makeDeps())
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('some prompt')
  await waitFor(() => lastFrame().includes('some prompt█'))
  stdin.write('\x03')
  await waitFor(() => !lastFrame().includes('some prompt█'))
  expect(onAction).not.toHaveBeenCalled()
})

// A subagent spawned since the last listing is unknown to the store, so its first session.status
// mints a row that browse shows and ^o could adopt. listSessions is the only thing that learns
// what is a subagent, and it used to run only at first sight, on reconnect, and after a dispatch —
// so on a healthy stream that row stayed until fleetview was restarted. The project poll now relists.
test('the project poll relists sessions, so a subagent ghost is pruned within one interval', async () => {
  const deps = makeDeps()
  let onEvent: any
  deps.connectEventsImpl = vi.fn((_: any, handlers: any) => {
    onEvent = handlers.onEvent
    return { done: Promise.resolve(), stop: vi.fn() }
  })
  // the first listing does not know about the child; later ones do
  deps.client.listSessions = vi
    .fn()
    .mockResolvedValueOnce([{ id: 's1', title: 'fix tests', time: { updated: Date.now() } }])
    .mockResolvedValue([
      { id: 's1', title: 'fix tests', time: { updated: Date.now() } },
      { id: 'ses_sub', title: 'subagent', parentID: 's1' },
    ])
  // A deliberately slow poll: at 15ms the relist prunes the ghost before it can be observed at
  // all, which would make this pass without proving the row was ever there to prune.
  const { lastFrame, stdin } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 500 }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))

  onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: 'ses_sub', status: { type: 'busy' } } })
  stdin.write('\x02') // browse lists every session the store holds, member or not
  await waitFor(() => lastFrame().includes('ses_sub'))

  await waitFor(() => !lastFrame().includes('ses_sub'))
  expect(deps.client.listSessions.mock.calls.length).toBeGreaterThan(1)
})

// #186: on 2.x the poll takes one server-wide status answer per tick for every worktree, cut with
// the listing each worktree's seed just made, instead of asking each worktree's status.
test('the project poll seeds statuses from one shared snapshot per tick when the client has one', async () => {
  const deps = makeDeps()
  const beta = { ...project, id: 'b', worktree: '/x/beta' }
  deps.client.listProjects = vi.fn(() => Promise.resolve([project, beta]))
  const statusOf = vi.fn(() => Promise.resolve({}))
  deps.client.statusSnapshot = vi.fn(() => Promise.resolve(statusOf))
  render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 30 }))
  await waitFor(() => statusOf.mock.calls.length >= 2)
  const asked = statusOf.mock.calls.slice(0, 2) as unknown as [string, unknown[]][]
  expect(asked.map(([dir]) => dir).sort()).toEqual(['/x/alpha', '/x/beta'])
  for (const [, listed] of asked) expect(listed).toEqual([expect.objectContaining({ id: 's1' })])
  // One snapshot per tick, however many worktrees it served.
  expect(deps.client.statusSnapshot.mock.calls.length).toBeLessThanOrEqual(Math.ceil(statusOf.mock.calls.length / 2) + 1)
})

test('^x on a group header counts and deletes every session, not just the visible subset', async () => {
  // Browse caps each project at VISIBLE_PER_PROJECT (10) on screen. With 12 sessions the group
  // delete must still act on all 12: reading the rendered (capped) group deleted only 10. The count
  // is a size-independent discriminator — the cap is fixed regardless of terminal rows.
  const now = Date.now()
  const ids = Array.from({ length: 12 }, (_, i) => `s${i + 1}`)
  const deps = makeDeps()
  deps.roster = { groupBy: 'state', sessions: ids.map((id, i) => ({ worktree: '/x/alpha', id, addedAt: i + 1 })) }
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve(ids.map((id, i) => ({ id, title: `task ${id}`, time: { updated: now - i } }))),
  )
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('task s1'))
  stdin.write('\x02') // browse
  await waitFor(() => lastFrame().includes('alpha'))
  stdin.write('\x1B[A') // up onto the project group header
  await tick()
  stdin.write('\x18') // ^x arms the group delete
  await waitFor(() => lastFrame().includes('again to delete'))
  expect(lastFrame()).toContain('12 sessions') // the full group, not the capped 10
  stdin.write('\x18') // confirm
  await waitFor(() => deps.client.deleteSession.mock.calls.length === 12)
  expect(new Set(deps.client.deleteSession.mock.calls.map((c: any) => c[0]))).toEqual(new Set(ids))
})

test('browse: Enter on the `… N more` line reveals ten more at a time and recounts what is still hidden', async () => {
  const now = Date.now()
  const ids = Array.from({ length: 25 }, (_, i) => `s${i + 1}`)
  const deps = makeDeps()
  deps.roster = { groupBy: 'state', sessions: ids.map((id, i) => ({ worktree: '/x/alpha', id, addedAt: i + 1 })) }
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve(ids.map((id, i) => ({ id, title: `task ${id}`, time: { updated: now - i } }))),
  )
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('task s1'))
  stdin.write('\x02') // browse
  await waitFor(() => lastFrame().includes('… 15 more'))
  expect(lastFrame()).not.toContain('task s11')
  for (let i = 0; i < 10; i++) {
    stdin.write('\x1B[B') // down through the ten shown rows onto the marker
    await tick()
  }
  await waitFor(() => lastFrame().includes('show more'))
  stdin.write('\r')
  // The cursor lands on the first revealed row (s11); the viewport follows it.
  await waitFor(() => lastFrame().includes('task s17'))
  // Walk s11 → s20 → the marker, which now counts only what is still hidden.
  for (let i = 0; i < 10; i++) {
    stdin.write('\x1B[B')
    await tick()
  }
  await waitFor(() => lastFrame().includes('… 5 more'))
  await waitFor(() => lastFrame().includes('show more'))
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('task s25'))
  expect(lastFrame()).not.toMatch(/… \d+ more/) // the marker is gone once nothing is hidden
  // Leaving browse and coming back starts capped again.
  stdin.write('\x02')
  await waitFor(() => !lastFrame().includes('task s25'))
  stdin.write('\x02')
  await waitFor(() => lastFrame().includes('… 15 more'))
})

test('a dispatch runs in its own worktree, and the row still says the repository', async () => {
  const { deps, wt } = isolatingDeps()
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))

  stdin.write('fix the thing')
  await tick() // the input state must flush, or Enter sees an empty input and attaches instead
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)

  expect(deps.client.createWorktree).toHaveBeenCalledWith('fix-the-thing', '/x/alpha')
  // every call for the session is scoped to the worktree, never the shared checkout
  expect(deps.client.createSession).toHaveBeenCalledWith(expect.anything(), wt)
  expect(deps.client.promptAsync).toHaveBeenCalledWith('s9', 'fix the thing', wt)
  // and the confirmation names the repository, not a hashed cache path
  await waitFor(() => lastFrame().includes('dispatched into alpha'))
  expect(lastFrame()).not.toContain('/wt/alpha')
})

test('no suggestions while the input is a name filter', async () => {
  const deps = withVocab(makeDeps())
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.listAgents.mock.calls.length > 0)
  stdin.write('@rev') // the vocabulary is loaded once this suggests
  await waitFor(() => lastFrame().includes('@reviewer'))
  stdin.write('\x1B')
  await waitFor(() => !lastFrame().includes('@rev'))
  stdin.write('n:fix @rev')
  await waitFor(() => lastFrame().includes('n:fix @rev'))
  expect(lastFrame()).toContain('filtering')
  expect(lastFrame()).not.toContain('@reviewer')
})

test('⏎ on a filter opens the first match, even inside a collapsed group', async () => {
  const deps = makeDeps()
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      { id: 's1', title: 'fix tests', time: { updated: Date.now() } },
      { id: 's2', title: 'login redirect', time: { updated: Date.now() - 1000 } },
    ]),
  )
  deps.roster = {
    groupBy: 'state',
    sessions: ['s1', 's2'].map((id) => ({ worktree: '/x/alpha', id, addedAt: 1 })),
    collapsed: ['state:completed'],
  }
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('collapsed'))
  await typeText(stdin, lastFrame, 'n:login')
  await waitFor(() => lastFrame().includes('login redirect'))
  stdin.write('\r')
  await waitFor(() => onAction.mock.calls.length > 0)
  expect(onAction.mock.calls[0][0]).toMatchObject({ type: 'enter', sessionId: 's2' })
  expect(deps.client.createSession).not.toHaveBeenCalled()
})

// Three sessions, the third selected by hand.
const thirdSelected = async (roster = {}) => {
  const deps = makeDeps()
  const now = Date.now()
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      { id: 's1', title: 'fix tests', time: { updated: now } },
      { id: 's2', title: 'login redirect', time: { updated: now - 1000 } },
      { id: 's3', title: 'write docs', time: { updated: now - 2000 } },
    ]),
  )
  deps.roster = { groupBy: 'state', sessions: ['s1', 's2', 's3'].map((id) => ({ worktree: '/x/alpha', id, addedAt: 1 })), collapsed: [], ...roster }
  const onAction = vi.fn()
  const view = render(React.createElement(App, { ...deps, onAction }))
  // The highlighted row is the only one drawn with a background colour.
  const selected = (title: string) => view.lastFrame().split('\n').some((l) => l.includes(title) && l.includes('\x1b[48;'))
  await waitFor(() => selected('fix tests'))
  // With a title, waits until that row is highlighted: a key sent sooner acts on the old selection.
  const press = async (key: string, title?: string) => {
    view.stdin.write(key)
    if (title) await waitFor(() => selected(title))
    else await new Promise((r) => setTimeout(r, 60))
  }
  const clearFilter = async (title: string) => {
    view.stdin.write('\x1B')
    await waitFor(() => !view.lastFrame().includes('filtering') && selected(title))
  }
  await press('\x1B[B', 'login redirect')
  await press('\x1B[B', 'write docs')
  const opened = async () => {
    await waitFor(() => onAction.mock.calls.length > 0)
    return onAction.mock.calls[0][0].sessionId
  }
  return { press, clearFilter, opened, onAction, lastFrame: view.lastFrame }
}

test.each([
  ['n:login', 'login redirect'],
  ['n:nothing', undefined], // no match, so no row to wait for
  ['s:idle', 'fix tests'],
  ['\x06', 'fix tests'],
])('clearing the filter %j selects the row that was selected before it', async (filter, match) => {
  const { press, clearFilter, opened } = await thirdSelected()
  await press(filter, match)
  await clearFilter('write docs')
  await press('\x1B[C')
  expect(await opened()).toBe('s3')
})

test('clearing a filter keeps a row picked with ↑/↓', async () => {
  const { press, clearFilter, opened } = await thirdSelected()
  await press('s:idle', 'fix tests')
  await press('\x1B[B', 'login redirect')
  await clearFilter('login redirect')
  await press('\x1B[C')
  expect(await opened()).toBe('s2')
})

test('a match opened from a filter stays selected once the filter is cleared', async () => {
  const { press, opened, onAction, lastFrame } = await thirdSelected()
  onAction.mockImplementation(() => Promise.resolve())
  await press('n:login', 'login redirect')
  await press('\r')
  expect(await opened()).toBe('s2')
  onAction.mockClear()
  // ^C clears the input; Esc would too, but is ignored right after a detach. Pressed again while the
  // filter is still there, because the first key after a detach can be dropped (see pressUntil). A
  // second apart, because ^C on an empty input quits when it comes twice.
  const cleared = () => lastFrame().includes('write docs') // the filter hides it, and the frame is empty while attached
  for (let i = 0; i < 10 && !cleared(); i++) {
    await press('\x03')
    await waitFor(cleared, 1000).catch(() => {})
  }
  expect(cleared()).toBe(true)
  await press('\x1B[C')
  expect(await opened()).toBe('s2')
})
