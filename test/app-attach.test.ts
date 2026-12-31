import React from 'react'
import { test, expect, vi } from 'vitest'
import { showCaret, tick, typeText, waitFor } from './helpers.ts'
import { render as inkRender } from 'ink-testing-library'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { App } from '../src/app.ts'
import { makePersistRoster } from '../src/roster-store.ts'
import { STATE_HEADERS, isolatingDeps, live, makeDeps, pressUntil, project, render, stripAnsi } from './app-helpers.ts'

// --- #49 / #60 / #59 / #47: the selection must survive the fold, and the roster must not act on
// bytes it has no business reading ---

// ink-testing-library's stdout reports 100 columns and no rows, so App falls back to whatever the
// runner's terminal is. Defining `rows` and emitting `resize` is what drives useWindowSize — the
// only way to make `maxRows` (and therefore the fold) deterministic from a test.
const setRows = (stdout: any, rows: number) => {
  Object.defineProperty(stdout, 'rows', { value: rows, configurable: true })
  stdout.emit('resize')
}

test('a ! dispatch that fails while a session is attached is reported on detach', async () => {
  const deps = makeDeps()
  let fail: (e: Error) => void = () => {}
  deps.client.runShell = vi.fn(() => Promise.resolve({ running: new Promise((_, reject) => { fail = reject }) }))
  let detach: any
  const onAction = vi.fn((a: any) => (a.type === 'enter' ? new Promise((r) => { detach = r }) : undefined))
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, '!npm test')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('dispatched into'))
  await pressUntil(stdin, '\r', () => detach)
  await waitFor(() => lastFrame() === '')
  // Long enough attached for a notice shown at once to have expired unseen.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    fail(new Error('socket hang up'))
    await vi.advanceTimersByTimeAsync(10_000)
  } finally {
    vi.useRealTimers()
  }
  detach({ detached: true, sessionId: 's1', worktree: '/x/alpha' })
  await waitFor(() => lastFrame().includes('shell job failed after it started: ! npm test'))
})

// #59: `if (backgrounded) setBackgrounded(null)` ran before every other branch, so any byte in the
// post-resume quiet window — a fragment of the child's terminal-query answers, a mouse report —
// destroyed the Esc-undo. Unlike clearing the input, that one is not recoverable.
//
// The window is widened through the resumeQuietMs prop: at the production 50ms, Ink's re-render
// after a detach regularly outlasted it on a loaded machine and every attempt missed. The press
// storm only runs in the first half of the window, so it cannot straddle the edge; a resume that
// renders too late for that is retried. Retrying can only make the assertion easier to fail.
const QUIET_MS = 1000
const pressInsideWindow = async (stdin: any, key: string, resumed: number) => {
  let sent = 0
  // A storm of presses, not one: Node can drop the first stdin chunk written after useInput
  // re-activates (see pressUntil), and a dropped byte would pass on the unfixed code by never
  // reaching the handler at all.
  for (; sent < 10 && Date.now() - resumed < QUIET_MS / 2; sent++) {
    stdin.write(key)
    await new Promise((r) => setTimeout(r, 5))
  }
  await tick() // let the handler see every press before the frame is read
  return sent > 0
}

// --- #44: a `fleetview bg` dispatch from another terminal must reach an already-running TUI ---

// The TUI reads roster.json once at mount and holds membership in React state from then on, so a
// bg append was invisible until restart — the session streamed fine in browse, the member row just
// never appeared. These drive the real makePersistRoster over a real file, because `reload` and the
// op-based write are two halves of the same contract.
const rosterFileDeps = (sessions: any[]) => {
  const deps = makeDeps()
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-roster-'))
  const file = join(dir, 'roster.json')
  const initial = { groupBy: 'state' as const, sessions, collapsed: [] }
  writeFileSync(file, JSON.stringify(initial, null, 2))
  deps.roster = initial
  deps.persistRoster = makePersistRoster({ file })
  deps.projectPollMs = 30 // the roster sync rides the project poll; these tests should not wait its default for it
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      { id: 's1', title: 'fix tests', time: { updated: Date.now() } },
      { id: 'bg1', title: 'bg dispatch', time: { updated: Date.now() } },
    ]),
  )
  const writeExternally = (next: any[]) =>
    writeFileSync(file, JSON.stringify({ ...initial, sessions: next }, null, 2))
  return { deps, file, writeExternally }
}

// --- agent-view parity: the moved-to-background notice and Esc-returns ---

test('detaching shows "Your conversation moved to the background" with that row selected, cleared by the next key', async () => {
  const deps = makeDeps()
  let detach: any
  const onAction = vi.fn((a: any) => (a.type === 'enter' ? new Promise((r) => { detach = r }) : undefined))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\r') // empty input → attach
  await waitFor(() => lastFrame() === '')
  detach({ detached: true, sessionId: 's1', worktree: '/x/alpha' })
  await waitFor(() => lastFrame().includes('Your conversation moved to the background'))
  expect(lastFrame()).toContain('fix tests') // the roster is back, detached row underneath the notice
  // any keypress — here ↓ — dismisses the notice
  await pressUntil(stdin, '\x1B[B', () => !lastFrame().includes('Your conversation moved to the background'))
})

// #126: the row you were last inside renders bold, and the marker outlives the `backgrounded` undo
// window — the notice dies on the next keypress, the bold stays for the process lifetime. Raw
// (unstripped) frames on purpose: FORCE_COLOR=3 makes the bold escape the assertable contract.
test('the last-attached row renders bold after detach, surviving the notice dismissal', async () => {
  const deps = makeDeps()
  let detach: any
  const onAction = vi.fn((a: any) => (a.type === 'enter' ? new Promise((r) => { detach = r }) : undefined))
  const instance = (inkRender as any)(React.createElement(App, { ...deps, onAction }))
  live.push(instance)
  const raw = () => instance.lastFrame() ?? ''
  const plain = () => stripAnsi(raw())
  const titleLine = () => raw().split('\n').find((l: string) => stripAnsi(l).includes('fix tests')) ?? ''
  await waitFor(() => plain().includes('fix tests'))
  expect(titleLine()).not.toContain('\x1b[1m') // never attached yet — nothing bold
  instance.stdin.write('\r') // empty input → attach
  await waitFor(() => plain() === '')
  detach({ detached: true, sessionId: 's1', worktree: '/x/alpha' })
  await waitFor(() => plain().includes('moved to the background'))
  await pressUntil(instance.stdin, '\x1B[B', () => !plain().includes('moved to the background'))
  expect(titleLine()).toContain('\x1b[1m')
})

// Regression: row keys are namespaced by the live grouping (`state:*` by default), so selecting
// the detached row via a `${worktree}:${id}` key silently selected nothing and navigation fell
// back to the FIRST session — `→` after a detach attached the wrong session when several existed.
test('with several sessions, the detached row is the one selected afterwards', async () => {
  const deps = makeDeps()
  deps.client.listSessions = vi.fn(() => Promise.resolve([
    { id: 's1', title: 'fix tests', time: { updated: Date.now() } },
    { id: 's2', title: 'other work', time: { updated: Date.now() - 1000 } },
  ]))
  deps.roster = { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 's1', addedAt: 1 }, { worktree: '/x/alpha', id: 's2', addedAt: 2 }] }
  let detach: any
  const onAction = vi.fn((a: any) => (a.type === 'enter' ? new Promise((r) => { detach = r }) : undefined))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('other work'))
  stdin.write('\x1B[B') // step onto s2's row (s1 is first)
  await tick()
  stdin.write('\r')
  await waitFor(() => lastFrame() === '')
  const attachedTo = (onAction.mock.calls as any).at(-1)[0].sessionId
  detach({ detached: true, sessionId: attachedTo, worktree: '/x/alpha' })
  await waitFor(() => lastFrame().includes('moved to the background'))
  // → attaches the selected row: must be the session just left
  await pressUntil(stdin, '\x1B[C', () => onAction.mock.calls.filter((c: any) => c[0].type === 'enter').length === 2)
  expect((onAction.mock.calls as any).at(-1)[0]).toMatchObject({ type: 'enter', sessionId: attachedTo })
})

// The undo window is exactly one interaction wide: any key dismisses the backgrounded state whole,
// so an Esc AFTER that must quit like it always did, not re-open a conversation from minutes ago.
test('Esc after an intervening key exits instead of re-attaching', async () => {
  const deps = makeDeps()
  let detach: any
  const onAction = vi.fn((a: any) => (a.type === 'enter' ? new Promise((r) => { detach = r }) : undefined))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\r')
  await waitFor(() => lastFrame() === '')
  detach({ detached: true, sessionId: 's1', worktree: '/x/alpha' })
  await waitFor(() => lastFrame().includes('moved to the background'))
  // any interaction spends the undo window
  await pressUntil(stdin, '\x1B[B', () => !lastFrame().includes('moved to the background'))
  await pressUntil(stdin, '\x1B', () => onAction.mock.calls.some((c: any) => c[0].type === 'quit'))
  expect(onAction.mock.calls.filter((c: any) => c[0].type === 'enter').length).toBe(1)
})

test('after backgrounding, the final Esc re-opens that conversation instead of exiting', async () => {
  const deps = makeDeps()
  let detach: any
  const onAction = vi.fn((a: any) => (a.type === 'enter' ? new Promise((r) => { detach = r }) : undefined))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\r')
  await waitFor(() => lastFrame() === '')
  detach({ detached: true, sessionId: 's1', worktree: '/x/alpha' })
  await waitFor(() => lastFrame().includes('moved to the background'))
  // the Esc that would have exited; repeats are harmless — once the re-attach lands the app is
  // attached (input inactive) and further Escs go nowhere
  await pressUntil(stdin, '\x1B', () => onAction.mock.calls.filter((c: any) => c[0].type === 'enter').length === 2)
  expect(onAction).not.toHaveBeenCalledWith({ type: 'quit' })
  expect((onAction.mock.calls as any).at(-1)[0]).toMatchObject({ type: 'enter', sessionId: 's1', worktree: '/x/alpha' })
  // And the state is spent: detach again without the flag, then Esc must exit as it always did.
  detach(undefined) // plain exit, not a detach — no new backgrounded state
  await waitFor(() => lastFrame().includes('fix tests'))
  await pressUntil(stdin, '\x1B', () => onAction.mock.calls.some((c: any) => c[0].type === 'quit'))
})

// --- #34: ghost roster members (the session is gone server-side) ---

// A member whose session no longer exists used to render no row at all: the state groups partition
// `allMembers`, which only holds members whose sessions are in the store. Nothing on screen, ↑/↓
// could never land on it, ^x could never remove it, and it survived every restart.
test('#34: a member whose session is gone renders a selectable row and ^x drops the membership', async () => {
  const deps = makeDeps()
  deps.roster = { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'g1', addedAt: 1, prompt: 'phantom dispatch' }] }
  deps.client.listSessions = vi.fn(() => Promise.resolve([])) // seeds successfully, and the session is not there
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  // The stored prompt stands in for the title, behind the `∙` "nothing is behind this" glyph.
  await waitFor(() => lastFrame().includes('∙ phantom dispatch'))
  // Under `completed` — the section for rows nothing more is going to happen to. Compared by line
  // order rather than sectionBody, whose first `completed` match is the header's count line.
  const lines = lastFrame().split('\n')
  expect(lines.findIndex((l) => l.includes('phantom dispatch'))).toBeGreaterThan(
    lines.findIndex((l) => l.trim() === 'Completed'),
  )
  stdin.write('\x18') // one press: there is no server call to confirm, only a membership to drop
  await waitFor(() => !lastFrame().includes('phantom dispatch'))
  expect(deps.persistRoster).toHaveBeenCalledWith(expect.objectContaining({ sessions: [] }), expect.any(Array))
  // Nothing was asked of the server: there is no session to abort, delete, or clean a worktree for.
  expect(deps.client.abortSession).not.toHaveBeenCalled()
  expect(deps.client.deleteSession).not.toHaveBeenCalled()
})

// #386: a 2.x listing that stops at the page cap leaves out old sessions that still exist.
test('a member missing from a listing that was cut short is not shown as gone, and keeps its seen entry', async () => {
  const deps = makeDeps()
  deps.roster = { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'old1', addedAt: 1, prompt: 'an old session' }, { worktree: '/x/alpha', id: 's1', addedAt: 2 }] }
  let truncated = true
  deps.client.listSessions = vi.fn(() => Promise.resolve(Object.assign([{ id: 's1', title: 'fix tests', time: { updated: Date.now() } }], truncated ? { truncated } : {})))
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 40, resyncMs: 40 }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await waitFor(() => deps.persistSeen.mock.calls.length > 0, 3000)
  expect(lastFrame()).not.toContain('an old session')
  expect(deps.persistSeen.mock.lastCall![1]).not.toContain('/x/alpha')
  // The next full listing does say so.
  truncated = false
  await waitFor(() => lastFrame().includes('∙ an old session'), 3000)
})

// F1's offline protection is load-bearing and the ghost row must not weaken it: a project whose
// stream is down has members that are coming back, and eating them on a dropped connection would
// be far worse than the bug being fixed.
test('#34: a member of an OFFLINE project is not treated as a ghost', async () => {
  const deps = makeDeps()
  deps.roster = { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'g1', addedAt: 1, prompt: 'phantom dispatch' }] }
  deps.client.listSessions = vi.fn(() => Promise.resolve([]))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('phantom dispatch'))
  // The project's stream drops. The member is now indistinguishable from one that is merely
  // unreachable, so the ghost row goes away rather than offering to delete a live membership.
  deps.connectEventsImpl.mock.calls[0][1].onOffline('/x/alpha')
  await waitFor(() => !lastFrame().includes('phantom dispatch'))
  // And ^x with nothing selected must not have removed it behind the scenes either.
  stdin.write('\x18')
  await tick()
  stdin.write('z') // keys are handled in order, so once this one shows the ^x has been too
  await waitFor(() => lastFrame().includes('z█'))
  expect(deps.persistRoster).not.toHaveBeenCalled()
})

// --- #43: the residual half of #34 — the worktree itself is gone, not just the session ---

// #34's qualification requires the member's worktree to have listed successfully this run, which a
// DELETED per-session worktree never does: it is in no project record, so seedAndStream is never
// called for it. Its members rendered nothing anywhere, could not be selected, could not be
// removed, and survived every restart (there was a live one in John's own roster.json).
test('#43: a member whose worktree is in no project record renders a ghost row and ^x drops it', async () => {
  const deps = makeDeps()
  deps.roster = {
    groupBy: 'state',
    sessions: [{ worktree: '/wt/alpha/deleted', id: 'v1', addedAt: 1, prompt: 'dispatch into a deleted worktree' }],
  }
  // listProjects only ever answers with /x/alpha, so /wt/alpha/deleted is never seeded at all.
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('∙ dispatch into a deleted worktree'))
  expect(deps.client.listSessions).not.toHaveBeenCalledWith('/wt/alpha/deleted')
  // The only row on screen, so it is the selection; one press, because there is nothing behind it
  // to confirm a delete against.
  stdin.write('\x18')
  await waitFor(() => !lastFrame().includes('dispatch into a deleted worktree'))
  expect(deps.persistRoster).toHaveBeenCalledWith(expect.objectContaining({ sessions: [] }), expect.any(Array))
  expect(deps.client.deleteSession).not.toHaveBeenCalled()
})

// The new arm must not weaken F1 either: offline is still "unreachable", never "gone".
test('#43: a member of an OFFLINE project is not ghosted by the no-project-record arm', async () => {
  const deps = makeDeps()
  deps.roster = {
    groupBy: 'state',
    sessions: [{ worktree: '/wt/alpha/deleted', id: 'v1', addedAt: 1, prompt: 'dispatch into a deleted worktree' }],
  }
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('dispatch into a deleted worktree'))
  // onOffline is keyed by directory, so a flag can land on this worktree however it was reached.
  // Once it does, the member is merely unreachable again and the exit is withdrawn rather than
  // offering to delete a membership that is coming back.
  deps.connectEventsImpl.mock.calls[0][1].onOffline('/wt/alpha/deleted')
  await waitFor(() => !lastFrame().includes('dispatch into a deleted worktree'))
  stdin.write('\x18')
  await tick()
  stdin.write('z') // keys are handled in order, so once this one shows the ^x has been too
  await waitFor(() => lastFrame().includes('z█'))
  expect(deps.persistRoster).not.toHaveBeenCalled()
})

// The projects poll is the evidence, so with no successful round there is no ghost: a server that
// never answers must leave every membership exactly where it is.
test('#43: no member is ghosted before a successful listProjects round', async () => {
  const deps = makeDeps()
  deps.roster = {
    groupBy: 'state',
    sessions: [{ worktree: '/wt/alpha/deleted', id: 'v1', addedAt: 1, prompt: 'dispatch into a deleted worktree' }],
  }
  deps.client.listProjects = vi.fn(() => Promise.reject(new Error('down')))
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.ensureServerImpl.mock.calls.length > 0) // the failed round reached its catch
  await tick()
  expect(lastFrame()).not.toContain('dispatch into a deleted worktree')
})

// The just-dispatched window: a worktree minted moments ago is legitimately in no project record
// yet, and ghosting its brand-new member would be a far worse bug than the one being fixed. The
// guard is that the dispatch hands the worktree to seedAndStream (knownWorktrees) before the
// session — and so the membership — exists at all.
test('#43: a session dispatched into a not-yet-published worktree is never ghosted', async () => {
  const { deps, wt } = isolatingDeps()
  // The repository alone: the worktree createWorktree just minted is not a project row yet, which
  // is exactly the state every dispatch leaves behind for up to one poll interval.
  deps.client.listProjects = vi.fn(() => Promise.resolve([{ ...project, sandboxes: [] }]))
  deps.projectPollMs = 30 // several polls run inside this test, all of them without the worktree
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'fix the thing')
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.createSession).toHaveBeenCalledWith(expect.anything(), wt)
  await waitFor(() => lastFrame().includes('in the worktree'))
  await new Promise((r) => setTimeout(r, 100)) // let a few poll ticks go by without it
  // A live row, not the `∙` glyph the ghost synthesises, and not the stored prompt standing in for
  // a title — the session behind it is real and streaming.
  expect(lastFrame()).toContain('in the worktree')
  expect(lastFrame()).not.toContain('∙ fix the thing')
})

// --- #35: space on a group header ---

// The peek branch requires a selected session; on a header there is none, so the space used to
// fall through to the text handler and silently type a leading space into the dispatch input.
test('#35: space on a selected header collapses it instead of typing into the input', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x1B[A') // up from the only session row onto its `completed` header
  await waitFor(() => lastFrame().includes('▾ expanded'))
  stdin.write(' ')
  // Collapsed, which is only reachable if the space was read as the header verb.
  await waitFor(() => lastFrame().includes('▸ collapsed'))
  expect(lastFrame()).not.toContain('fix tests')
  // The input is still empty: Enter on a header with an empty input toggles the collapse back. A
  // space that had landed in the input would have made this a dispatch instead.
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('fix tests'))
  expect(deps.client.createSession).not.toHaveBeenCalled()
})

// The other half of the strict qualification: a project whose worktree has never been listed
// successfully this run can't tell "gone" from "never seen", so its members stay put too.
test('#34: a member of a project that never seeded is not treated as a ghost', async () => {
  const deps = makeDeps()
  deps.roster = { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'g1', addedAt: 1, prompt: 'phantom dispatch' }] }
  deps.client.listSessions = vi.fn(() => Promise.reject(new Error('down')))
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.client.listSessions.mock.calls.length > 0)
  await tick()
  expect(lastFrame()).not.toContain('phantom dispatch')
})

// #49: `navRows` is built from the *rendered* groups, so a completed row folded into `… N more`
// was in neither the key lookup nor the identity re-resolution added for #18 — the selection
// silently fell back to the first session on screen (a running one) and the next key acted on
// that. The first ^x is not gated by the two-press arm, so it aborted a session the user never
// selected. One row less of terminal is all it takes.
test('#49: a selected completed row that would fold away stays selected, and ^x targets it', async () => {
  const deps = makeDeps()
  const now = Date.now()
  deps.client.listSessions = vi.fn(() =>
    Promise.resolve([
      ...Array.from({ length: 3 }, (_, i) => ({ id: `r${i}`, title: `running job ${i}`, time: { updated: now - i } })),
      ...Array.from({ length: 6 }, (_, i) => ({ id: `c${i}`, title: `finished job ${i}`, time: { updated: now - 1000 - i * 10 } })),
    ]),
  )
  deps.roster = {
    groupBy: 'state',
    sessions: [
      ...Array.from({ length: 3 }, (_, i) => ({ worktree: '/x/alpha', id: `r${i}`, addedAt: i })),
      ...Array.from({ length: 6 }, (_, i) => ({ worktree: '/x/alpha', id: `c${i}`, addedAt: 10 + i })),
    ],
  }
  const { stdin, lastFrame, stdout } = render(React.createElement(App, { ...deps, onAction: vi.fn() })) as any
  await tick() // let useWindowSize's resize listener mount before driving the terminal size
  setRows(stdout, 40) // roomy: nothing folds yet
  await waitFor(() => lastFrame().includes('finished job 5'))
  const onEvent = deps.connectEventsImpl.mock.calls[0][1].onEvent
  for (let i = 0; i < 3; i++) onEvent('/x/alpha', { type: 'session.status', properties: { sessionID: `r${i}`, status: { type: 'busy' } } })
  // sectionBody() can't be used here: the header summary line also contains every category word.
  const sectionOf = (title: string) => {
    const lines: string[] = lastFrame().split('\n')
    const row = lines.findIndex((l) => l.includes(title))
    const headers = lines.map((l, i) => [l.trim(), i] as const).filter(([l]) => STATE_HEADERS.includes(l))
    return headers.filter(([, i]) => i < row).at(-1)?.[0]
  }
  await waitFor(() => sectionOf('running job 0') === 'Working' && sectionOf('finished job 5') === 'Completed')
  // ↓ clamps at the last nav row, which is the oldest completed session — no need to count rows or
  // read the highlight out of the ANSI. Extra presses are idempotent at the clamp.
  for (let i = 0; i < 20; i++) {
    stdin.write('\x1B[B')
    await tick()
  }
  // Shrink one row at a time until the list first stops fitting, rather than computing chromeRows
  // here — that arithmetic is the thing under test, not the test's job to reproduce.
  const allShown = () => Array.from({ length: 6 }, (_, i) => `finished job ${i}`).every((t) => lastFrame().includes(t))
  for (let rows = 40; rows > 8 && allShown(); rows--) {
    setRows(stdout, rows - 1)
    await tick()
  }
  expect(allShown()).toBe(false) // a completed row no longer fits
  expect(lastFrame()).toContain('finished job 5') // ...and it is not the selected one
  expect(lastFrame()).toMatch(/… \d+ more/) // the row that went is folded away, not scrolled off
  await pressUntil(stdin, '\x18', () => deps.client.abortSession.mock.calls.length > 0)
  expect(deps.client.abortSession).toHaveBeenCalledWith('c5', '/x/alpha')
}, 20000)

// #60: Ink (7 and 8) turns one stdin read into several key events and dispatches them all in a single
// synchronous pass, but `isActive: false` only lands on the next render — so `→` and `^X` typed
// fast enough to coalesce (key repeat, paste, or a render stalling the loop) both reached the
// roster and the ^X stopped the very row being attached to.
test('#60: → and ^X in one stdin read attach the row without aborting it', async () => {
  const deps = makeDeps()
  const onAction = vi.fn((a: any) => (a.type === 'enter' ? new Promise(() => {}) : undefined))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  // One write, two keys. Retried because Node can drop a stdin chunk wholesale (see pressUntil) —
  // a dropped chunk delivers neither key, so the retry cannot mask the bug.
  await pressUntil(stdin, '\x1B[C\x18', () => onAction.mock.calls.some((c: any) => c[0].type === 'enter'))
  await tick()
  expect(deps.client.abortSession).not.toHaveBeenCalled()
  expect(onAction.mock.calls.filter((c: any) => c[0].type === 'enter')).toHaveLength(1)
})
test('#59: a byte inside the post-resume quiet window does not dismiss the background notice', async () => {
  const deps = makeDeps()
  let detach: any
  const onAction = vi.fn((a: any) => (a.type === 'enter' ? new Promise((r) => { detach = r }) : undefined))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction, resumeQuietMs: QUIET_MS }))
  await waitFor(() => lastFrame().includes('fix tests'))
  const gone = () => !lastFrame().includes('moved to the background')
  let landed = false
  for (let attempt = 0; attempt < 8 && !landed; attempt++) {
    await pressUntil(stdin, '\r', () => Boolean(detach)) // empty input → attach
    await waitFor(() => lastFrame() === '')
    const settle = detach
    detach = undefined
    const resumed = Date.now()
    settle({ detached: true, sessionId: 's1', worktree: '/x/alpha' })
    await waitFor(() => !gone(), 3000, 1)
    if (!(await pressInsideWindow(stdin, '\x1B[B', resumed))) {
      await pressUntil(stdin, '\x1B[B', gone, 5000) // missed the window — spend the notice and retry
      continue
    }
    expect(lastFrame()).toContain('moved to the background')
    landed = true
    // Once the window has lapsed the notice dismisses exactly as it always did.
    await pressUntil(stdin, '\x1B[B', gone, 5000)
  }
  expect(landed, 'no press landed inside the quiet window').toBe(true)
}, 30000)

// #47: ^G hands the terminal to $EDITOR through a blocking spawnSync, so Ink never suspends and
// never drains — bytes the editor leaves unread arrive as roster keystrokes. A bare ESC among them
// hit `if (!empty) return setInput('')` and wiped the prompt that had just been edited, after the
// temp file backing it was already deleted. The quiet-window guard now covers the whole branch.
test('#47: Escape inside the post-resume quiet window does not clear the just-edited prompt', async () => {
  const deps = makeDeps()
  let finishEdit: any
  const onAction = vi.fn((a: any) => (a.type === 'edit' ? new Promise((r) => { finishEdit = r }) : undefined))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction, resumeQuietMs: QUIET_MS }))
  await waitFor(() => lastFrame().includes('fix tests'))
  const cleared = () => !lastFrame().includes('edited prompt text')
  let landed = false
  for (let attempt = 0; attempt < 8 && !landed; attempt++) {
    await pressUntil(stdin, '\x07', () => Boolean(finishEdit)) // ^G
    const settle = finishEdit
    finishEdit = undefined
    const resumed = Date.now()
    settle('edited prompt text')
    await waitFor(() => !cleared(), 3000, 1)
    if (!(await pressInsideWindow(stdin, '\x1B', resumed))) {
      await pressUntil(stdin, '\x1B', cleared, 5000) // missed the window — clear it and retry
      continue
    }
    expect(lastFrame()).toContain('edited prompt text')
    landed = true
  }
  expect(landed, 'no press landed inside the quiet window').toBe(true)
  expect(onAction).not.toHaveBeenCalledWith({ type: 'quit' })
  // And after the window a typed Escape clears it, so the guard is a delay and not a new dead key.
  await pressUntil(stdin, '\x1B', cleared, 5000)
}, 30000)

test('#44: a member appended to roster.json externally appears on the next sync tick', async () => {
  const { deps, writeExternally } = rosterFileDeps([{ worktree: '/x/alpha', id: 's1', addedAt: 1, pinned: true, rank: 3 }])
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  // bg1's session is in the store and streaming; it is only the membership that is missing.
  expect(lastFrame()).not.toContain('bg dispatch')
  writeExternally([
    { worktree: '/x/alpha', id: 's1', addedAt: 1, pinned: true, rank: 3 },
    { worktree: '/x/alpha', id: 'bg1', addedAt: 2, prompt: 'from another terminal' },
  ])
  await waitFor(() => lastFrame().includes('bg dispatch'))
  // And s1 is still pinned (its own group, above the status sections), as the file says.
  const lines = lastFrame().split('\n')
  expect(lines.findIndex((l) => l.includes('fix tests'))).toBeGreaterThan(
    lines.findIndex((l) => l.trim() === 'Pinned'),
  )
})

// The other half. Removals used to be deliberately not synced, which is exactly how they got
// undone: this instance still held the member, and its next write appended it back to the file.
// Every writer now writes only what it changed, so the file is the truth and a removal elsewhere
// leaves this TUI too.
test('#44: a member REMOVED from roster.json by another instance leaves the running TUI', async () => {
  const { deps, file, writeExternally } = rosterFileDeps([{ worktree: '/x/alpha', id: 's1', addedAt: 1 }])
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  writeExternally([
    { worktree: '/x/alpha', id: 's1', addedAt: 1 },
    { worktree: '/x/alpha', id: 'bg1', addedAt: 2 },
  ])
  await waitFor(() => lastFrame().includes('bg dispatch'))
  writeExternally([{ worktree: '/x/alpha', id: 'bg1', addedAt: 2 }]) // the other instance drops s1
  await waitFor(() => !lastFrame().includes('fix tests'))
  expect(lastFrame()).toContain('bg dispatch')
  // And this instance's next change does not write s1 back.
  stdin.write('\x14') // ^T pins the selected (only) row
  await waitFor(() => JSON.parse(readFileSync(file, 'utf8')).sessions[0]?.pinned === true)
  expect(JSON.parse(readFileSync(file, 'utf8')).sessions.map((m: any) => m.id)).toEqual(['bg1'])
})

test('two running instances: a pin in each survives, and each shows the other\'s', async () => {
  const sessions = [
    { worktree: '/x/alpha', id: 's1', addedAt: 1 },
    { worktree: '/x/alpha', id: 'bg1', addedAt: 2 },
  ]
  const a = rosterFileDeps(sessions)
  const b = makeDeps()
  b.roster = a.deps.roster
  b.client.listSessions = a.deps.client.listSessions
  b.persistRoster = makePersistRoster({ file: a.file })
  b.projectPollMs = 60_000 // B stays stale until we let it look
  const ra = render(React.createElement(App, { ...a.deps, onAction: vi.fn() }))
  const rb = render(React.createElement(App, { ...b, onAction: vi.fn() }))
  await waitFor(() => ra.lastFrame().includes('bg dispatch') && rb.lastFrame().includes('bg dispatch'))
  const onDisk = () => JSON.parse(readFileSync(a.file, 'utf8')).sessions
  ra.stdin.write('\x14') // ^T in A on its selected row
  await waitFor(() => onDisk().some((m: any) => m.pinned))
  const pinnedByA = onDisk().find((m: any) => m.pinned).id
  rb.stdin.write('\x1B[B') // B moves to the other row...
  await tick()
  rb.stdin.write('\x14') // ...and pins it
  await waitFor(() => onDisk().some((m: any) => m.id !== pinnedByA && m.pinned))
  expect(onDisk().map((m: any) => [m.id, Boolean(m.pinned)]).sort()).toEqual([['bg1', true], ['s1', true]])
  // A syncs on its own tick and shows both rows pinned: both under the pinned header.
  await waitFor(() => {
    const lines = ra.lastFrame().split('\n')
    const header = lines.findIndex((l) => l.trim() === 'Pinned')
    const next = lines.findIndex((l, i) => i > header && /^\s*\S/.test(l) && !l.includes('fix tests') && !l.includes('bg dispatch'))
    const rows = ['fix tests', 'bg dispatch'].map((t) => lines.findIndex((l) => l.includes(t)))
    return header >= 0 && rows.every((i) => i > header && (next < 0 || i < next))
  })
  ra.unmount()
  rb.unmount()
})

// #177: a member the sync brought in was never in makePersistRoster's `prev`, so removing it here
// read as a foreign addition: the merge kept it on disk and the next poll tick synced it back.
test('#177: a member synced in from roster.json stays removed after ^o', async () => {
  const { deps, file, writeExternally } = rosterFileDeps([])
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await tick()
  writeExternally([{ worktree: '/x/alpha', id: 'bg1', addedAt: 2 }])
  await waitFor(() => lastFrame().includes('bg dispatch'))
  stdin.write('\x0f')
  await waitFor(() => !JSON.parse(readFileSync(file, 'utf8')).sessions.length)
  await new Promise((r) => setTimeout(r, 150)) // several poll ticks: the sync must not bring it back
  expect(JSON.parse(readFileSync(file, 'utf8')).sessions).toEqual([])
  expect(lastFrame()).not.toContain('bg dispatch')
})

// #134: Option+Arrow moves the caret a word at a time, and the caret is a real position, not
// "the end of the text". Every sequence a macOS terminal can send for Option+Arrow is driven
// through Ink's own parser here, so the test proves the wiring and not just the word rule.
test('#134: Option+Arrow moves the caret by word in the dispatch input, plain arrows by character, and typing lands at the caret', async () => {
  const deps = makeDeps()
  const onAction = vi.fn()
  const { stdin, lastFrame, rawFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('fix the parser')
  await waitFor(() => lastFrame().includes('fix the parser█'))
  stdin.write('\x1B[1;3D') // ⌥← in xterm modifier form (iTerm2, Ghostty, kitty, WezTerm)
  await waitFor(() => showCaret(rawFrame()).includes('fix the [p]arser'))
  stdin.write('\x1Bb') // ⌥← as ESC b (Terminal.app / iTerm2 default)
  await waitFor(() => showCaret(rawFrame()).includes('fix [t]he parser'))
  stdin.write('\x1B\x1B[D') // ⌥← as ESC ESC [ D (Terminal.app "Option as Meta")
  await waitFor(() => showCaret(rawFrame()).includes('[f]ix the parser'))
  stdin.write('\x1B[1;3D') // at the start it stays put
  await tick()
  expect(showCaret(rawFrame())).toContain('[f]ix the parser')
  stdin.write('\x1B[1;3C') // ⌥→
  await waitFor(() => showCaret(rawFrame()).includes('fix [t]he parser'))
  stdin.write('\x1Bf') // ⌥→ as ESC f
  await waitFor(() => showCaret(rawFrame()).includes('fix the [p]arser'))
  stdin.write('\x1B[D') // plain ← steps one character
  await waitFor(() => showCaret(rawFrame()).includes('fix the[ ]parser'))
  stdin.write('\x1B[C') // plain → with text moves the caret; it does not attach
  await waitFor(() => showCaret(rawFrame()).includes('fix the [p]arser'))
  expect(onAction.mock.calls.filter((c: any) => c[0].type === 'enter')).toEqual([])
  stdin.write('old ')
  await waitFor(() => showCaret(rawFrame()).includes('fix the old [p]arser'))
  stdin.write('\x7f') // backspace removes the character before the caret
  await waitFor(() => showCaret(rawFrame()).includes('fix the old[p]arser'))
  stdin.write('\x1B[3~') // forward delete removes the character after it
  await waitFor(() => showCaret(rawFrame()).includes('fix the old[a]rser'))
  stdin.write('\x1B\x1B[C') // ⌥→ from the last word goes to the end
  await waitFor(() => lastFrame().includes('fix the oldarser█'))
  // Enter sends the text, not the caret.
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.promptAsync.mock.calls[0][1]).toBe('fix the oldarser')
})

test('#134: → on an empty input still attaches', async () => {
  const deps = makeDeps()
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await pressUntil(stdin, '\x1B[C', () => onAction.mock.calls.some((c: any) => c[0].type === 'enter'))
})

// ^a / ^e are the readline line keys in the dispatch prompt — and ^a no longer removes the selected
// row from the roster, which is what a reflexive press used to do mid-sentence.
test('^a / ^e move the dispatch caret to the start / end, and leave the roster alone', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('middle')
  await waitFor(() => lastFrame().includes('middle█'))
  stdin.write('\x01') // ^a
  await tick()
  stdin.write('start ')
  await tick()
  stdin.write('\x05') // ^e
  await tick()
  stdin.write(' end')
  await waitFor(() => lastFrame().includes('start middle end█'))
  expect(lastFrame()).toContain('fix tests') // the selected row is still on the roster
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.promptAsync.mock.calls[0][1]).toBe('start middle end')
})

test('^a / ^e move the caret in the rename dialog too', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x12') // ^r opens rename on s1, prefilled with its title
  await waitFor(() => lastFrame().includes('Rename: fix tests█'))
  stdin.write('\x01') // ^a
  await tick()
  stdin.write('please ')
  await tick()
  stdin.write('\x05') // ^e
  await tick()
  stdin.write(' now')
  await waitFor(() => lastFrame().includes('Rename: please fix tests now█'))
  stdin.write('\r')
  await waitFor(() => deps.client.renameSession.mock.calls.length > 0)
  expect(deps.client.renameSession.mock.calls[0][1]).toBe('please fix tests now')
})

test('#134: the rename dialog has the same caret and word motion', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame, rawFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x12') // ^r opens rename on s1, prefilled with its title
  await waitFor(() => lastFrame().includes('Rename: fix tests█'))
  stdin.write('\x1B[1;3D')
  await waitFor(() => showCaret(rawFrame()).includes('Rename: fix [t]ests'))
  stdin.write('the ')
  await waitFor(() => showCaret(rawFrame()).includes('Rename: fix the [t]ests'))
  stdin.write('\r')
  await waitFor(() => deps.client.renameSession.mock.calls.length > 0)
  expect(deps.client.renameSession.mock.calls[0][1]).toBe('fix the tests')
})

// Launch latency: rows must not wait on `gh pr list`, a network round trip per repository that
// used to sit between listProjects and the first seed, holding every row behind GitHub.
test('sessions render before the pull-request fetch settles, and a slow fetch is never doubled up', async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => (release = r))
  const calls: string[] = []
  const deps = makeDeps()
  const { lastFrame, stdin } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      projectPollMs: 20,
      prPollMs: 0, // due on every tick: only the in-flight guard can hold the second round back
      branchOfImpl: async () => 'opencode/fix',
      fetchPullRequestsImpl: async (dir: any) => {
        calls.push(dir)
        await gate
        return {
          prs: [{ number: 77, url: 'https://github.com/o/r/pull/77', state: 'OPEN', isDraft: false, headRefName: 'opencode/fix', statusCheckRollup: [], reviewDecision: '' }],
          reason: null,
        }
      },
    }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))
  // Several ticks pass with gh still out (the local tick kept going), and none of them starts a
  // second round.
  await waitFor(() => deps.client.listProjects.mock.calls.length > 6)
  expect(calls).toEqual(['/x/alpha'])
  release()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('#77'))
})

test('the local tick runs often, the pull-request fetch only every prPollMs', async () => {
  const calls: string[] = []
  const deps = makeDeps()
  render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      projectPollMs: 20,
      prPollMs: 60_000,
      fetchPullRequestsImpl: async (dir: any) => {
        calls.push(dir)
        return { prs: [], reason: null }
      },
    }),
  )
  await waitFor(() => deps.client.listProjects.mock.calls.length > 4)
  expect(calls).toEqual(['/x/alpha'])
})

test('already-streaming projects are re-listed every resyncMs, not on every tick', async () => {
  const deps = makeDeps()
  render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 20, resyncMs: 60_000 }))
  await waitFor(() => deps.client.listProjects.mock.calls.length > 6)
  // The first sight of the project lists it once to seed it; no tick since has listed it again.
  expect(deps.client.listSessions).toHaveBeenCalledTimes(1)
})

test('a listing slower than the poll does not queue a relist per tick, and none run after unmount', async () => {
  const deps = makeDeps()
  const SLOW_MS = 150
  const base = deps.client.listSessions
  let calls = 0
  deps.client.listSessions = vi.fn(async (...args: any[]) => {
    calls++
    // The first listing seeds the project; every one after it is a periodic relist that outruns the poll.
    if (calls > 1) await new Promise((r) => setTimeout(r, SLOW_MS))
    return (base as any)(...args)
  })
  const { unmount } = render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 10 }))
  await waitFor(() => calls > 1)
  await new Promise((r) => setTimeout(r, SLOW_MS * 4))
  // No count bound here: seeds are chained per worktree, so listings run one at a time with or without the guard; only the backlog differs, which the after-unmount check sees.
  unmount()
  const atUnmount = calls
  await new Promise((r) => setTimeout(r, SLOW_MS * 3))
  // Only the listing already in flight may finish; nothing was left queued behind it.
  expect(calls - atUnmount).toBeLessThanOrEqual(1)
})

test('launch shows a loading line, not an empty roster, until the first listing lands', async () => {
  let release: (v: any) => void = () => {}
  const deps = makeDeps()
  deps.client.listProjects = vi.fn(() => new Promise((r) => (release = r)))
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('loading sessions…'))
  // The state skeleton's placeholders would read as a final "nothing here".
  expect(lastFrame()).not.toContain('no items')
  release([project])
  await waitFor(() => lastFrame().includes('fix tests'))
  expect(lastFrame()).not.toContain('loading sessions…')
})

test('an empty first listing replaces the loading line with the empty state', async () => {
  const deps = makeDeps()
  deps.client.listProjects = vi.fn(() => Promise.resolve([]))
  deps.roster = { groupBy: 'project', sessions: [] }
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('no sessions yet'))
  expect(lastFrame()).not.toContain('loading sessions…')
})

test('a failed first listing does not leave the loading line up', async () => {
  const deps = makeDeps()
  deps.client.listProjects = vi.fn(() => Promise.reject(new Error('down')))
  deps.ensureServerImpl = vi.fn(() => Promise.resolve({ ok: false }))
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => deps.ensureServerImpl.mock.calls.length > 0)
  await waitFor(() => !lastFrame().includes('loading sessions…'))
})

test('a dispatch says what it is doing between Enter and the confirmation', async () => {
  const { deps, wt } = isolatingDeps()
  let makeWorktree: (v: any) => void = () => {}
  deps.client.createWorktree = vi.fn(() => new Promise((r) => (makeWorktree = r)))
  let makeSession: (v: any) => void = () => {}
  deps.client.createSession = vi.fn(() => new Promise((r) => (makeSession = r)))
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'fix the thing')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('dispatching into alpha — creating worktree…'))
  makeWorktree({ name: 'fix-the-thing', branch: 'opencode/fix-the-thing', directory: wt })
  await waitFor(() => lastFrame().includes('dispatching into alpha — starting session…'))
  makeSession({ id: 's9' })
  await waitFor(() => lastFrame().includes('dispatched into alpha'))
  expect(lastFrame()).not.toContain('dispatching')
})

test('a failed dispatch replaces the progress line with the failure', async () => {
  const deps = makeDeps()
  deps.client.createSession = vi.fn(() => Promise.reject(new Error('boom')))
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('dispatch failed'))
  expect(lastFrame()).not.toContain('dispatching into')
})
