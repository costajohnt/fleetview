import React from 'react'
import { test, expect, vi, afterEach, onTestFinished } from 'vitest'
import { listIn, tick, typeText, waitFor } from './helpers.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createLocalWorktree, gitKindOf, localWorktreeRoot } from '../src/worktree.ts'
import { App } from '../src/app.ts'
import { launchDirectory } from '../src/dispatch-target.ts'
import { createOpencodeBackend } from '../src/backends/opencode/index.ts'
import { createClaudeBackend } from '../src/backends/claude/index.ts'
import { encodeProjectDir } from '../src/backends/claude/projects.ts'
import { claudeNormaliser, normaliseClaudeSessions } from '../src/backends/claude/normalise.ts'
import { copilotNormaliser, normaliseCopilotSessions } from '../src/backends/copilot/normalise.ts'
import { endRun, STILL_WORKING, unsureRun } from '../src/backends/ps.ts'
import { headerRows } from '../src/ui/header.ts'
import { deferred, isolatingDeps, makeDeps, pressUntil, project, render, sectionBody, server, withVocab } from './app-helpers.ts'

// #204: alt+enter attached before the warning branch, so a dispatch that fell back to the checkout
// said nothing at all. The warning now waits for the return to the roster; a flash made while
// attached would expire behind the session unseen.
const detached = { detached: true, sessionId: 's9', worktree: '/x/alpha' }

const openPr = (number: any) => ({ number, url: `https://github.com/o/r/pull/${number}`, state: 'OPEN', isDraft: false, headRefName: 'opencode/x', statusCheckRollup: [], reviewDecision: '' })

// ---------------------------------------------------------------------------
// Multi-backend: dispatch routing, roster normalisation, capability gating.
// Every test here builds an explicit registry — App's default is opencode alone, which is what keeps
// every test above describing a single-backend roster.

// A stand-in adapter. `handlers` is captured so a test can push an event the way the real poller
// would, without a process, a log file or a timer.
function fakeBackend(name: string, capabilities: any = {}, sessions: any[] = []) {
  const captured: any = { handlers: null, stop: vi.fn() }
  const listSessions = vi.fn(async (_dir: string) => sessions)
  return {
    name,
    capabilities: { rename: false, delete: false, ...capabilities },
    captured,
    listSessions,
    listSessionsIn: listIn(listSessions),
    dispatch: vi.fn(async ({ directory }: any) => ({ id: `${name}-9`, directory })),
    prompt: vi.fn(async () => ({})),
    events: vi.fn((_target: any, handlers: any) => {
      captured.handlers = handlers
      return { done: Promise.resolve(), stop: captured.stop }
    }),
    attach: ({ id }: any) => ({ argv: [name, '--resume', id], env: {}, survivesDetach: false }),
    // One run to stop, which is gone once it has been signalled.
    abort: vi.fn(async () => ({ aborted: false })).mockResolvedValueOnce({ aborted: true }),
    rename: vi.fn(async () => {
      throw new Error(`${name} cannot rename`)
    }),
    delete: vi.fn(async () => {
      throw new Error(`${name} cannot delete`)
    }),
    // The real normalisers, reached the way the roster reaches them now (Backend contract, #83):
    // the events these tests push are real claude/copilot wire shapes, so the fake must translate
    // them the way the real adapter would.
    normaliseSessions: (rows: any[] | null | undefined) =>
      name === 'claude' ? normaliseClaudeSessions(rows) : name === 'copilot' ? normaliseCopilotSessions(rows) : rows ?? [],
    createNormaliser: () => (name === 'claude' ? claudeNormaliser() : name === 'copilot' ? copilotNormaliser() : (e: unknown) => [e]),
  }
}

// The real opencode adapter over the test's fake client: App routes opencode rows through the
// adapter now (H2), and the adapter is a plain mapping onto OpencodeClient, so the calls that land
// on `deps.client` are exactly the ones the old direct-client wiring made.
const opencodeStub = (deps: any) => createOpencodeBackend({ server, client: deps.client })

// A claude transcript listing, in the shape backends/claude/projects.ts returns.
const claudeRow = (id = 'c1', title = 'claude work') => ({ id, title, directory: '/x/alpha', updatedAt: Date.now() })

// --- M9: claude/copilot dispatches get a worktree fleetview makes itself, in real git repositories ---

// A real repository as the only project, and XDG_DATA_HOME pointed at a temp dir so the worktrees
// land somewhere disposable. Restored after each test by the afterEach below.
const prevDataHome = process.env.XDG_DATA_HOME
afterEach(() => {
  if (prevDataHome === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = prevDataHome
})
const localRepoDeps = (repo = mkdtempSync(join(tmpdir(), 'fleetview-app-repo-'))) => {
  const g = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })
  g('init', '-q', '-b', 'main')
  g('config', 'user.email', 't@t')
  g('config', 'user.name', 't')
  writeFileSync(join(repo, 'a.txt'), 'hello\n')
  g('add', '-A')
  g('commit', '-qm', 'init')
  process.env.XDG_DATA_HOME = mkdtempSync(join(tmpdir(), 'fleetview-app-data-'))
  const deps = makeDeps()
  deps.client.listProjects = vi.fn(() => Promise.resolve([{ id: 'r', worktree: repo, vcs: 'git', time: { created: 1, updated: 1 } }]))
  deps.client.listSessions = vi.fn(() => Promise.resolve([]))
  deps.roster = { groupBy: 'state', sessions: [] }
  return { deps, repo, root: localWorktreeRoot() }
}
const gitOut = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()

// A member left by an earlier dispatch: the worktree exists, the roster names its repo.
const localMember = async (repo: string, root: string, sessions = [{ id: 'c1', title: 'claude work' }]) => {
  const wt = createLocalWorktree(repo, 'claude work', root)
  const claude = fakeBackend('claude')
  ;(claude.listSessions as any).mockImplementation(async (dir: string) => (dir === wt ? sessions.map((s) => ({ ...s, directory: wt, updatedAt: Date.now() })) : []))
  return { wt, claude, members: sessions.map((s) => ({ worktree: wt, id: s.id, addedAt: 1, backend: 'claude', repo })) }
}

// The worktree exists but no session was ever created in it, so nothing in the UI could reach it:
// the sandbox is hidden from browse and `@repo`, and removeWorktreeFor only runs on session delete.
// It is empty by construction, so it goes without a safety check.
test('a dispatch whose session creation fails removes the worktree it just made', async () => {
  const { deps, wt } = isolatingDeps()
  deps.client.createSession = vi.fn(() => Promise.reject(new Error('POST /session → 500')))
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'fix the thing')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('dispatch failed'))
  expect(deps.client.removeWorktree).toHaveBeenCalledWith(wt, '/x/alpha')
  // The failure names what happened, and the offline flag lands on the repository the user chose,
  // not on the directory that was just deleted (a hidden sandbox key nothing renders).
  expect(lastFrame()).toContain('worktree removed')
  stdin.write('\x02')
  await waitFor(() => lastFrame().includes('offline'))
})

// Once the session exists the worktree is its directory, and removing it would strand the session.
test('a dispatch whose prompt fails after the session exists keeps the worktree', async () => {
  const { deps } = isolatingDeps()
  deps.client.promptAsync = vi.fn(() => Promise.reject(new Error('POST /prompt_async → 500')))
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'fix the thing')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('session created, prompt not sent'))
  expect(deps.client.removeWorktree).not.toHaveBeenCalled()
})

// GET /experimental/worktree answers with objects, not directory strings — so a repository that
// already has one worktree is the ordinary case, not an edge one. Passing the objects straight into
// worktreeName threw into the silent isolation catch, and every dispatch after the first ran in the
// shared checkout with only a "not isolated" flash.
test('a repository that already has worktrees still isolates, and avoids the taken name', async () => {
  const { deps, wt } = isolatingDeps()
  deps.client.listWorktrees = vi.fn(() =>
    Promise.resolve([{ name: 'fix-the-thing', branch: 'opencode/fix-the-thing', directory: '/wt/alpha/fix-the-thing' }]),
  )
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'fix the thing')
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.createWorktree).toHaveBeenCalledWith('fix-the-thing-2', '/x/alpha')
  expect(deps.client.createSession).toHaveBeenCalledWith(expect.anything(), wt)
  expect(lastFrame()).not.toContain('not isolated')
})

// M14: the dispatch path (streamProjectRef after createWorktree) and the discovery poll can both
// hand the same worktree to seedAndStream. Without the in-function guard the second run's
// conns.set orphaned the first connection's stop(), which then reconnected and double-delivered
// events until process exit. Here discovery streams the worktree first; the dispatch must reuse it.
test('a worktree already streamed is not seeded a second time by the dispatch path', async () => {
  const { deps, wt } = isolatingDeps()
  const wtConns = () => deps.connectEventsImpl.mock.calls.filter((c: any[]) => c[0].directory === wt).length
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await waitFor(() => wtConns() === 1) // discovery already opened the worktree's event stream
  await typeText(stdin, lastFrame, 'fix the thing')
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(wtConns()).toBe(1) // one live stream, not a second one with an unreachable stop()
})

test('isolate=false dispatches into the checkout, no worktree, and says so (#88)', async () => {
  const { deps } = isolatingDeps()
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn(), isolate: false }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'fix the thing')
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  // no worktree made; the session runs in the repository itself
  expect(deps.client.createWorktree).not.toHaveBeenCalled()
  expect(deps.client.createSession).toHaveBeenCalledWith(expect.anything(), '/x/alpha')
  expect(deps.client.promptAsync).toHaveBeenCalledWith('s9', 'fix the thing', '/x/alpha')
  await waitFor(() => lastFrame().includes('isolation off, it edits the checkout'))
})

// "Skips the worktree when the working directory is not a git repository."
test('a project that is not a git repository is dispatched into directly', async () => {
  const { deps } = isolatingDeps()
  deps.client.listProjects = vi.fn(() => Promise.resolve([{ ...project, vcs: undefined, sandboxes: [] }]))
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('take a note')
  await tick() // the input state must flush, or Enter sees an empty input and attaches instead
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.createWorktree).not.toHaveBeenCalled()
  expect(deps.client.createSession).toHaveBeenCalledWith(expect.anything(), '/x/alpha')
})

// Isolation is a safety measure, not a precondition: an older server that has no worktree endpoint
// must not cost the user the dispatch.
test('a worktree the server refuses to create falls back to the repository, and says so', async () => {
  const { deps } = isolatingDeps()
  deps.client.createWorktree = vi.fn(() => Promise.reject(new Error('404')))
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('fix the thing')
  await tick() // the input state must flush, or Enter sees an empty input and attaches instead
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.createSession).toHaveBeenCalledWith(expect.anything(), '/x/alpha')
  // Said in the confirmation itself: a separate notice would be replaced by it milliseconds later.
  await waitFor(() => lastFrame().includes('not isolated'))
})

// #192: the fallback note said nothing about why, so a server too old for worktrees read the same as
// one naming a directory fleetview refused. The reason rides the confirmation (one short, control-
// free line) and lands whole in dispatch-debug.ndjson.
test('#192: an isolation failure names its reason in the confirmation and the dispatch debug log', async () => {
  const { deps } = isolatingDeps()
  const marker = `m${Date.now()}`
  deps.client.createWorktree = vi.fn(() =>
    Promise.reject(new Error(`refusing worktree, not a new\x1b]0;evil\x07 worktree of /x/alpha:\n/srv/${marker}/${'z'.repeat(200)}`)),
  )
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('fix the thing')
  await tick() // the input state must flush, or Enter sees an empty input and attaches instead
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('not isolated (worktree failed: refusing worktree, not a new'))
  expect(lastFrame()).not.toContain('z'.repeat(80)) // shortened, the full text is in the log
  const logged = readFileSync(join(process.env.FLEETVIEW_STATE_DIR!, 'dispatch-debug.ndjson'), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l)).find((l) => l.event === 'isolation-failed' && l.reason.includes(marker))
  expect(logged).toMatchObject({ target: '/x/alpha' })
  expect(logged.reason).toContain(`not a new]0;evil worktree of /x/alpha: /srv/${marker}/`) // control bytes and newline gone
})

// #225: a server refusal's 60 characters went on the method, path and JSON envelope; the notice
// shows the status and the body's own message (request.ts `detail`); the log keeps the whole line.
test('#225: an isolation refusal shows the server message, not the request line', async () => {
  const { deps } = isolatingDeps()
  deps.client.createWorktree = vi.fn(() =>
    Promise.reject(Object.assign(new Error('POST /experimental/worktree → 400: fatal: no source branch'), { status: 400, detail: 'fatal: no source branch' })),
  )
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'fix the thing')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('not isolated (worktree failed: 400: fatal: no source branch)'))
})
test.each([
  ['a refused worktree', {}, detached, 'not isolated (worktree failed: 404)'],
  ['isolation off', { isolate: false }, detached, 'isolation off, it edits the checkout'],
  // An attach that fails still leaves the dispatched session running: both lines are said.
  ['a failed attach', {}, { message: 'attach broke' }, 'attach broke; dispatched into alpha — not isolated'],
])('#204: dispatch-then-attach with %s shows the warning on return', async (_, props, settled, warning) => {
  const { deps } = isolatingDeps()
  deps.client.createWorktree = vi.fn(() => Promise.reject(new Error('404')))
  let detach: any
  const onAction = vi.fn((a: any) => (a.type === 'enter' ? new Promise((r) => { detach = r }) : undefined))
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction, ...props }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('fix the thing')
  await tick() // the input state must flush, or Enter sees an empty input and attaches instead
  stdin.write('\x1B\r') // alt+enter: dispatch and attach
  await waitFor(() => lastFrame() === '' && detach)
  detach(settled)
  await waitFor(() => lastFrame().includes(warning))
  expect(lastFrame()).toContain('dispatched into alpha')
})

// #222: a dispatch awaits before it attaches, so the child used to start before Ink had released
// the terminal, and Ink's late setRawMode(false) left the attached session cooked: ^z echoed
// instead of detaching. The fake host does what pty-host does: raw now and again on the next tick.
test.each([
  ['alt+enter after a dispatch', 'fix the thing', '\x1B\r'],
  ['enter on a row', '', '\r'],
])('#222: %s leaves the attached terminal raw', async (_, typed, key) => {
  const deps = makeDeps()
  let raw: boolean | undefined
  const setRaw = (on: boolean) => { raw = on }
  const onAction = vi.fn((a: any) => {
    if (a.type !== 'enter') return undefined
    setRaw(true)
    setImmediate(() => setRaw(true))
    return new Promise(() => {})
  })
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction }))
  ;(stdin as any).setRawMode = setRaw
  await waitFor(() => lastFrame().includes('fix tests'))
  if (typed) {
    stdin.write(typed)
    await tick() // the input state must flush, or Enter sees an empty input and attaches instead
  }
  stdin.write(key)
  await waitFor(() => onAction.mock.calls.some(([a]) => a.type === 'enter'))
  await tick()
  await tick()
  expect(raw).toBe(true)
})

// "Ctrl+X twice removes the worktree and uncommitted changes."
test('deleting an isolated session removes its worktree when nothing would be lost', async () => {
  const { deps, wt } = isolatingDeps()
  deps.roster = { groupBy: 'state', sessions: [{ worktree: wt, id: 's9', addedAt: 1 }] }
  const { lastFrame, stdin } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      worktreeSafetyImpl: () => ({ removable: true, dirty: true, unpushed: false, reason: null }),
    }),
  )
  await waitFor(() => lastFrame().includes('in the worktree'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('again to delete')) // #281: the delete arms once the stop settles
  stdin.write('\x18')
  await waitFor(() => deps.client.removeWorktree.mock.calls.length > 0)
  expect(deps.client.deleteSession).toHaveBeenCalledWith('s9', wt)
  expect(deps.client.removeWorktree).toHaveBeenCalledWith(wt, '/x/alpha')
})

// "Neither removes a worktree with unpushed commits — it is kept with the session row." The session
// still goes; the work does not.
test('deleting an isolated session keeps a worktree holding commits, and says why', async () => {
  const { deps, wt } = isolatingDeps()
  deps.roster = { groupBy: 'state', sessions: [{ worktree: wt, id: 's9', addedAt: 1 }] }
  const { lastFrame, stdin } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      worktreeSafetyImpl: () => ({ removable: false, dirty: false, unpushed: true, reason: '2 unpushed commits' }),
    }),
  )
  await waitFor(() => lastFrame().includes('in the worktree'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('again to delete')) // #281: the delete arms once the stop settles
  stdin.write('\x18')
  await waitFor(() => deps.client.deleteSession.mock.calls.length > 0)
  await waitFor(() => lastFrame().includes('2 unpushed commits'))
  expect(deps.client.removeWorktree).not.toHaveBeenCalled()
})

// Two sessions share the worktree, so removing the directory would pull it out from under the
// survivor. Note this test does NOT discriminate the fix that prompted it: counting "more than one
// left" also passes here, because the render closure still holds both rows. It diverges only if
// React re-renders during the delete's await, which a test cannot force — excluding the deleted id
// is correct under either ordering, and that is the point of the change rather than something this
// case proves.
test('a worktree with another session left in it is never removed', async () => {
  const { deps, wt } = isolatingDeps()
  deps.client.listSessions = vi.fn((dir) =>
    Promise.resolve(
      dir === wt
        ? [
            { id: 's9', title: 'in the worktree', time: { updated: Date.now() } },
            { id: 's10', title: 'also in there', time: { updated: Date.now() - 1 } },
          ]
        : [],
    ),
  )
  deps.roster = {
    groupBy: 'state',
    sessions: [
      { worktree: wt, id: 's9', addedAt: 1 },
      { worktree: wt, id: 's10', addedAt: 2 },
    ],
  }
  const { lastFrame, stdin } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      worktreeSafetyImpl: () => ({ removable: true, dirty: false, unpushed: false, reason: null }),
    }),
  )
  await waitFor(() => lastFrame().includes('in the worktree'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('again to delete')) // #281: the delete arms once the stop settles
  stdin.write('\x18')
  await waitFor(() => deps.client.deleteSession.mock.calls.length > 0)
  await tick()
  expect(deps.client.removeWorktree).not.toHaveBeenCalled()
})

test('a session on a branch with an open pull request carries it into the view', async () => {
  // One gh call per repository, never per session: the assertion on `calls` is the affordability
  // claim the whole design rests on, so it is asserted rather than assumed.
  const calls: any[] = []
  const fetchPullRequestsImpl = async (dir: any) => {
    calls.push(dir)
    return {
      prs: [{ number: 77, url: 'https://github.com/o/r/pull/77', state: 'OPEN', isDraft: false, headRefName: 'opencode/fix', statusCheckRollup: [], reviewDecision: '' }],
      reason: null,
    }
  }
  const deps = makeDeps()
  const { lastFrame, stdin } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      fetchPullRequestsImpl,
      branchOfImpl: async () => 'opencode/fix',
    }),
  )
  // No #N on rows and no count in the header — peek is where the decoration surfaces.
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('#77'))
  // The repository, not each of its sessions and not its worktrees.
  expect(new Set(calls).size).toBe(calls.length)
})

test('a matching branch name in another repository does not lend its pull request label', async () => {
  // Branch names are not unique across repositories — every repo dependabot touches has the same
  // formulaic branch — so the PR map must be keyed by repository + branch, never bare branch.
  const beta = { id: 'b-1', worktree: '/x/beta', vcs: 'git', time: { created: 1, updated: 1000 } }
  const deps = makeDeps()
  deps.client.listProjects = vi.fn(() => Promise.resolve([project, beta]))
  deps.client.listSessions = vi.fn((dir) =>
    Promise.resolve([{ id: 's1', title: dir === '/x/alpha' ? 'alpha row' : 'beta row', time: { updated: Date.now() } }]),
  )
  deps.roster = {
    groupBy: 'state',
    sessions: [
      { worktree: '/x/alpha', id: 's1', addedAt: 1 },
      { worktree: '/x/beta', id: 's1', addedAt: 2 },
    ],
  }
  const { lastFrame, stdin } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      // Both repositories sit on the same branch name; only alpha has a pull request on it.
      branchOfImpl: async () => 'dependabot/github_actions/actions/checkout-7',
      fetchPullRequestsImpl: async (dir: any) =>
        dir === '/x/alpha'
          ? {
              prs: [{ number: 7, url: 'https://github.com/o/alpha/pull/7', state: 'OPEN', isDraft: false, headRefName: 'dependabot/github_actions/actions/checkout-7', statusCheckRollup: [], reviewDecision: '' }],
              reason: null,
            }
          : { prs: [], reason: null },
    }),
  )
  // Peek is the observable now: alpha's session carries #7, its beta twin must not.
  await waitFor(() => lastFrame().includes('alpha row'))
  stdin.write(' ') // peek the selected session
  await waitFor(() => lastFrame().includes('#7') || lastFrame().includes('no pull requests') || lastFrame().includes('beta row'))
  const alphaPeeked = lastFrame().includes('#7')
  stdin.write('\x1B[B') // re-peek the neighbour
  await tick()
  const other = lastFrame()
  // Whichever order the rows came in, exactly one of the two peeks shows the pull request.
  expect(alphaPeeked !== other.includes('#7')).toBe(true)
})

test('peeking a session with an open pull request shows it in the peek panel', async () => {
  // Regression guard for the peek call site's `prs: prsFor(peekTarget.projectKey)` decoration —
  // only the Peek component's own unit test covered this rendering; nothing at the app level
  // proved the app actually wires a target's PRs through to peek, so a future edit could silently
  // revert the call site to a plain `store.get(...)` and no app test would catch it.
  const deps = makeDeps()
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      fetchPullRequestsImpl: async () => ({
        prs: [{ number: 77, url: 'https://github.com/o/r/pull/77', state: 'OPEN', isDraft: false, headRefName: 'opencode/fix', statusCheckRollup: [], reviewDecision: '' }],
        reason: null,
      }),
      branchOfImpl: async () => 'opencode/fix',
    }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write(' ') // open peek on s1 (default selection)
  await waitFor(() => lastFrame().includes('#77')) // peek is where the number lives now
  expect(lastFrame()).toContain('https://github.com/o/r/pull/77')
})

test('gh being unavailable leaves the roster exactly as it was', async () => {
  const deps = makeDeps()
  const { lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      fetchPullRequestsImpl: async () => ({ prs: [], reason: 'gh is not installed' }),
      branchOfImpl: async () => 'opencode/fix',
    }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))
  await tick()
  const frame = lastFrame()
  expect(frame).not.toContain('#77')
  expect(frame).not.toContain('gh is not installed') // no startup nag; peek carries the reason
})

test('an open pull request adds no group and no count — the row sits with its status', async () => {
  const deps = makeDeps()
  const { lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      fetchPullRequestsImpl: async () => ({ prs: [openPr(5)], reason: null }),
      branchOfImpl: async () => 'opencode/x',
    }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))
  await tick()
  expect(lastFrame()).not.toContain('ready for review')
})

test('a waiting session with an open pull request stays under needs input — no review group', async () => {
  // fleetview deliberately has no `Ready for review` section (folded into the status groups);
  // the open PR surfaces as the header's count and in peek, and the session sits wherever its
  // status puts it.
  const deps = makeDeps()
  deps.client.listPermissions = vi.fn(() => Promise.resolve([{ id: 'p1', sessionID: 's1', permission: 'bash' }]))
  const { lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      fetchPullRequestsImpl: async () => ({ prs: [openPr(5)], reason: null }),
      branchOfImpl: async () => 'opencode/x',
    }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))
  await waitFor(() => lastFrame().includes('1 awaiting input'))
  const lines = lastFrame().split('\n')
  const rows = lines.map((l, i) => (l.includes('fix tests') ? i : -1)).filter((i) => i >= 0)
  expect(rows.length).toBe(1)
  const waitingAt = lines.findIndex((l) => l.includes('Needs input'))
  const workingAt = lines.findIndex((l) => l.includes('Working') && !l.includes('0 working'))
  expect(rows[0]).toBeGreaterThan(waitingAt)
  expect(rows[0]).toBeLessThan(workingAt)
  expect(lastFrame()).not.toContain('ready for review') // no group, no count — peek carries the PR
})

test('a finished shell job cleans itself up after the TTL; a fresh one stays', async () => {
  const { expiredShellJobs, SHELL_JOB_TTL_MS } = await import('../src/use-shell-job-expiry.ts')
  const now = 1_000_000_000
  const roster = {
    groupBy: 'state',
    sessions: [
      { worktree: '/x/a', id: 'job-old', addedAt: 1, shell: true },
      { worktree: '/x/a', id: 'job-new', addedAt: 2, shell: true },
      { worktree: '/x/a', id: 'chat', addedAt: 3 },
      { worktree: '/x/a', id: 'unseeded-job', addedAt: 4, shell: true },
    ],
  }
  const sessionsById = new Map([
    ['/x/a:job-old', { status: 'idle', updatedAt: now - SHELL_JOB_TTL_MS - 1 }],
    ['/x/a:job-new', { status: 'idle', updatedAt: now - 1000 }],
    ['/x/a:chat', { status: 'idle', updatedAt: now - SHELL_JOB_TTL_MS - 1 }],
    // unseeded-job deliberately absent: not yet in the store must mean left alone
  ])
  expect(expiredShellJobs(roster, sessionsById, now).map((m: any) => m.id)).toEqual(['job-old'])
  // Still running is never cleaned regardless of age.
  sessionsById.set('/x/a:job-old', { status: 'running', updatedAt: now - SHELL_JOB_TTL_MS * 10 })
  expect(expiredShellJobs(roster, sessionsById, now)).toEqual([])
})

test('#112.2: a finished shell job whose store row has updatedAt=0 falls back to addedAt, not insta-reaped', async () => {
  const { expiredShellJobs, SHELL_JOB_TTL_MS } = await import('../src/use-shell-job-expiry.ts')
  const now = 1_000_000_000
  const roster = {
    groupBy: 'state',
    sessions: [
      { worktree: '/x/a', id: 'fresh-no-time', addedAt: now - 1000, shell: true },
      { worktree: '/x/a', id: 'old-no-time', addedAt: now - SHELL_JOB_TTL_MS - 1, shell: true },
    ],
  }
  // updatedAt=0 is what a listing that returned no server time defaults to (session-store.ts).
  const sessionsById = new Map([
    ['/x/a:fresh-no-time', { status: 'idle', updatedAt: 0 }],
    ['/x/a:old-no-time', { status: 'idle', updatedAt: 0 }],
  ])
  // Fresh job survives (the real 5-minute window runs from addedAt); a genuinely old one still ages out.
  expect(expiredShellJobs(roster, sessionsById, now).map((m: any) => m.id)).toEqual(['old-no-time'])
})

test('/fork copies the selected session and sends the argument as the fork prompt', async () => {
  const deps = makeDeps()
  deps.client.forkSession = vi.fn(() => Promise.resolve({ id: 'ses_forked' }))
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, '/fork try the other approach')
  stdin.write('\r')
  await waitFor(() => deps.client.forkSession.mock.calls.length > 0)
  expect(deps.client.forkSession).toHaveBeenCalledWith('s1', '/x/alpha')
  await waitFor(() => deps.client.promptAsync.mock.calls.some((c: any) => c[0] === 'ses_forked'))
  expect(deps.client.promptAsync).toHaveBeenCalledWith('ses_forked', 'try the other approach', '/x/alpha')
  expect(deps.persistRoster).toHaveBeenCalledWith(
    expect.objectContaining({ sessions: expect.arrayContaining([expect.objectContaining({ id: 'ses_forked' })]) }), expect.any(Array)
  )
})

test('/fork expands pasted text placeholders and preserves newlines in the fork prompt', async () => {
  const deps = makeDeps()
  deps.client.forkSession = vi.fn(() => Promise.resolve({ id: 'ses_forked' }))
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  const pasted = 'line 1\nline 2\nline 3\nline 4'
  stdin.write('/fork look: ')
  await tick()
  stdin.write(pasted)
  await waitFor(() => lastFrame().includes('[Pasted text #1]'))
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.some((c: any) => c[0] === 'ses_forked'))
  expect(deps.client.promptAsync).toHaveBeenCalledWith('ses_forked', `look: ${pasted}`, '/x/alpha')
  expect(deps.persistRoster).toHaveBeenCalledWith(
    expect.objectContaining({
      sessions: expect.arrayContaining([expect.objectContaining({ id: 'ses_forked', prompt: `look: ${pasted}` })]),
    }),
    expect.any(Array),
  )
})

test('^t pins the selected session: pinned group on top, bold name, ^t again unpins', async () => {
  const deps = makeDeps()
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  expect(lastFrame()).not.toContain('Pinned') // empty pinned group renders nothing
  stdin.write('\x14') // ^t
  await waitFor(() => lastFrame().includes('Pinned'))
  const lines = lastFrame().split('\n').slice(headerRows(80))
  const pinnedAt = lines.findIndex((l) => l.includes('Pinned'))
  const rowAt = lines.findIndex((l) => l.includes('fix tests'))
  const waitingAt = lines.findIndex((l) => l.includes('Needs input'))
  expect(pinnedAt).toBeGreaterThanOrEqual(0)
  expect(rowAt).toBeGreaterThan(pinnedAt)
  expect(rowAt).toBeLessThan(waitingAt) // pinned sits above the status groups
  expect(lastFrame().split('\n').filter((l) => l.includes('fix tests')).length).toBe(1) // partition holds
  // Only the pin is written: one patch of s1's `pinned`, nothing about any other member.
  expect(deps.persistRoster).toHaveBeenCalledWith(
    expect.objectContaining({ sessions: expect.arrayContaining([expect.objectContaining({ id: 's1', pinned: true })]) }),
    [{ op: 'patch', worktree: '/x/alpha', id: 's1', set: { pinned: true }, unset: [] }],
  )
  stdin.write('\x14') // ^t again — unpin
  await waitFor(() => !lastFrame().includes('Pinned'))
})

test('shift+down moves the selected row within its group and the order persists as ranks', async () => {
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
      { id: 's1', title: 'first row', time: { updated: 2000 } },
      { id: 's2', title: 'second row', time: { updated: 1000 } },
    ]),
  )
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('second row'))
  const order = () => {
    const lines = lastFrame().split('\n')
    return lines.findIndex((l) => l.includes('first row')) - lines.findIndex((l) => l.includes('second row'))
  }
  expect(order()).toBeLessThan(0) // recency: first row (newer) above second row
  stdin.write('\x1B[1;2B') // shift+down: move "first row" below "second row"
  await waitFor(() => order() > 0)
  expect(deps.persistRoster).toHaveBeenCalledWith(
    expect.objectContaining({
      sessions: expect.arrayContaining([
        expect.objectContaining({ id: 's1', rank: 1 }),
        expect.objectContaining({ id: 's2', rank: 0 }),
      ]),
    }),
    // A reorder writes rank and only rank.
    [
      { op: 'patch', worktree: '/x/alpha', id: 's1', set: { rank: 1 }, unset: [] },
      { op: 'patch', worktree: '/x/alpha', id: 's2', set: { rank: 0 }, unset: [] },
    ],
  )
  // The selection rides along with the row it moved (#18: selection is a session, not a slot), so
  // undoing the move is shift+↑ on the same row — and that proves a second reorder over rows that
  // already carry ranks works.
  stdin.write('\x1B[1;2A')
  await waitFor(() => order() < 0)
})

// --- #73: what a failed delete restores, and what ^x claims ---

// L9: the rollback used to rebuild the member from (worktree, id), which mints a bare one — so a
// delete that failed silently unpinned the row, forgot it was a shell job (breaking the 5-minute
// auto-clean) and lost the dispatch prompt the URL filter reads.
test('a failed delete restores the member it removed, not a bare one', async () => {
  const deps = makeDeps()
  const member = { worktree: '/x/alpha', id: 's1', addedAt: 1, pinned: true, shell: true, prompt: 'run the suite', rank: 3 }
  deps.roster = { groupBy: 'state', sessions: [member] }
  deps.client.deleteSession = vi.fn(() => Promise.reject(new Error('down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x18')
  await tick()
  stdin.write('\x18') // second press deletes; the delete fails
  await waitFor(() => lastFrame().includes('delete failed'))
  expect(deps.persistRoster).toHaveBeenLastCalledWith(expect.objectContaining({ sessions: [member] }), expect.any(Array))
})

// L12: the notice used to say `stopped "<title>"` before the abort had been sent, and never
// corrected itself when it threw — a session that is still running read as stopped.
test('^x reports the stop only once it happened, and says so when it fails', async () => {
  const deps = makeDeps()
  const gate = deferred()
  deps.client.abortSession = vi.fn(() => gate.promise)
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('stopping "fix tests"'))
  expect(lastFrame()).not.toContain('stopped "fix tests"') // nothing has stopped yet
  // #281: no delete offer, and no delete, until the stop is known to have happened.
  expect(lastFrame()).not.toContain('^x again to delete')
  stdin.write('\x18')
  await waitFor(() => deps.client.abortSession.mock.calls.length === 2)
  expect(deps.client.deleteSession).not.toHaveBeenCalled()
  gate.resolve({})
  await waitFor(() => lastFrame().includes('stopped "fix tests"'))
})

test('^x on a session whose abort fails says it could not stop it', async () => {
  const deps = makeDeps()
  deps.client.abortSession = vi.fn(() => Promise.reject(new Error('down')))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes(`couldn't stop "fix tests"`))
  expect(lastFrame()).not.toContain('stopped "fix tests"')
  // #281: a stop that threw leaves no delete armed.
  expect(lastFrame()).not.toContain('^x again to delete')
  stdin.write('\x18')
  await waitFor(() => deps.client.abortSession.mock.calls.length === 2)
  expect(deps.client.deleteSession).not.toHaveBeenCalled()
})

// L10: the header counts the fleet, not the rows currently drawn — a filter that hides a blocked
// session used to drop `1 awaiting input` to zero while the roster beside it still listed it.
test('the header count survives a filter that hides the blocked session', async () => {
  const deps = makeDeps()
  deps.client.listQuestions = vi.fn(() =>
    Promise.resolve([{ id: 'q1', sessionID: 's1', questions: [{ question: 'proceed?', header: 'proceed', options: [] }] }]),
  )
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('1 awaiting input'))
  stdin.write('s:working') // a filter the blocked session cannot match
  await waitFor(() => !sectionBody(lastFrame(), 'Needs input').includes('fix tests'))
  expect(lastFrame()).toContain('1 awaiting input') // still true of the fleet
})

test('@backend routes the dispatch to that backend, never to the opencode client', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude')
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), claude } }),
  )
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  await typeText(stdin, lastFrame, '@claude fix the tests')
  stdin.write('\r')
  await waitFor(() => claude.dispatch.mock.calls.length > 0)
  expect(claude.dispatch).toHaveBeenCalledWith({ prompt: 'fix the tests', directory: '/x/alpha', agent: undefined, model: undefined })
  // The whole point of the separate path: opencode's dispatch machinery is not touched at all.
  expect(deps.client.createSession).not.toHaveBeenCalled()
})

// #386: only opencode's own listing says anything about opencode's sessions in the directory.
test('a claude dispatch does not make a live opencode member there read as gone', async () => {
  const deps = makeDeps()
  deps.roster = { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 's1', addedAt: 1, prompt: 'opencode work' }] }
  deps.client.listSessions = vi.fn(() => Promise.reject(new Error('down')))
  const claude = fakeBackend('claude', {}, [claudeRow('claude-9', 'do a thing')])
  const frames: string[] = []
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), claude }, initialBackend: 'claude', projectPollMs: 60_000 }),
  )
  await waitFor(() => deps.client.listSessions.mock.calls.length > 0)
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => claude.dispatch.mock.calls.length > 0)
  await waitFor(() => (frames.push(lastFrame()), deps.persistSeen.mock.calls.length > 0), 3000)
  expect(frames.some((f) => f.includes('∙ opencode work'))).toBe(false)
  expect(deps.persistSeen.mock.lastCall![1]).not.toContain('/x/alpha')
})

// Audit 2026-11-07 H1: a process backend's headless run can't be attached to while it works, so
// alt+enter must not attach (it would be refused) and must not leave the selection on the old row,
// where the "^x to stop it" advice would stop the wrong session. It selects the new row instead.
test('alt+enter on a claude dispatch selects the new row instead of attaching', async () => {
  const deps = withVocab(makeDeps())
  const claude = fakeBackend('claude', {}, [claudeRow('claude-9', 'do a thing')])
  const onAction = vi.fn()
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction, backends: { opencode: opencodeStub(deps), claude }, initialBackend: 'claude' }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('do a thing')
  await waitFor(() => lastFrame().includes('do a thing█'))
  stdin.write('\x1B\r') // alt+enter: dispatch and attach
  await waitFor(() => lastFrame().includes('attach when it finishes'))
  expect(onAction.mock.calls.some((c: any) => c[0].type === 'enter')).toBe(false)
  // empty input + Enter acts on the selected row: the one just dispatched, not s1
  await pressUntil(stdin, '\r', () => onAction.mock.calls.some((c: any) => c[0].type === 'enter'))
  expect((onAction.mock.calls as any).at(-1)[0]).toMatchObject({ type: 'enter', sessionId: 'claude-9' })
})

test('an unprefixed dispatch still goes to opencode when a second backend is merely available', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude')
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), claude } }),
  )
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => deps.client.createSession.mock.calls.length > 0)
  expect(claude.dispatch).not.toHaveBeenCalled()
})

test('--backend claude makes an unprefixed dispatch land on claude', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude')
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
    }),
  )
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => claude.dispatch.mock.calls.length > 0)
  expect(deps.client.createSession).not.toHaveBeenCalled()
})

test('a `!` shell job is refused on a backend with no shell surface', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude')
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
    }),
  )
  await waitFor(() => lastFrame().includes('fix tests')) // #168: wait for the row, not a fixed tick
  await typeText(stdin, lastFrame, '!npm test')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('shell jobs run on opencode'))
  expect(claude.dispatch).not.toHaveBeenCalled()
})

test('a pure-opencode roster never streams another backend', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude', {}, [claudeRow()])
  render(React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), claude } }))
  // the stream connects at the end of seedAndStream, and the other-backend loop runs right after it
  await waitFor(() => deps.connectEventsImpl.mock.calls.length > 0)
  await tick()
  expect(claude.events).not.toHaveBeenCalled()
  expect(claude.listSessions).not.toHaveBeenCalled()
})

test('claude sessions discovered in a shown directory join the roster with live status', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude', {}, [claudeRow('c1', 'claude work')])
  const { lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
      // Browse shows every discovered session, member or not — the roster's main view is memberships.
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'c1', addedAt: 1 }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  // A raw stream-json line, normalised into the store's vocabulary and folded into the row.
  claude.captured.handlers.onEvent('/x/alpha', {
    type: 'assistant',
    session_id: 'c1',
    message: { content: [{ type: 'text', text: 'ran the suite' }] },
  })
  await waitFor(() => lastFrame().includes('ran the suite'))
})

// #280: a run that ends while the server is down has no known end. The first good poll must not
// close it with the outage as its duration; the row falls back to its age.
test('a run that ends during a server outage reports its age, not the outage as a duration', async () => {
  const deps = makeDeps()
  const created = Date.now() - 10 * 60_000
  let down = false
  let busy = true
  deps.client.listSessions = vi.fn(() => Promise.resolve([{ id: 's1', title: 'fix tests', time: { created, updated: Date.now() } }]))
  deps.client.listProjects = vi.fn(() => (down ? Promise.reject(new Error('ECONNREFUSED')) : Promise.resolve([project])))
  deps.client.sessionStatus = vi.fn(() => Promise.resolve(busy ? { s1: { type: 'busy' } } : {}))
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 20 }))
  await waitFor(() => lastFrame().includes('1 working'))
  down = true
  await new Promise((r) => setTimeout(r, 1_100)) // a run that ended at least a second into the outage
  busy = false
  down = false
  await waitFor(() => !lastFrame().includes('1 working'))
  await tick()
  expect(lastFrame()).toContain('10m')
  expect(lastFrame()).not.toMatch(/\b\d+s\b/)
})

// The restart path: the only thing saying c1 is claude's is the persisted membership. If that seed
// skips store.noteOrigin, the store never learns the row's origin and opencode's periodic
// seedStatuses(closeRuns) sweep — which never lists c1 — marks the running row idle.
test('a claude row restored from the roster survives the opencode status sweep', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude', {}, [claudeRow('c1', 'transcript work')])
  const { lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'c1', addedAt: 1, backend: 'claude' }], collapsed: [] },
      projectPollMs: 20,
    }),
  )
  await waitFor(() => lastFrame().includes('transcript work'))
  claude.captured.handlers.onEvent('/x/alpha', { type: 'system', subtype: 'init', session_id: 'c1' })
  await waitFor(() => lastFrame().includes('1 working')) // the header count, not the group legend
  await new Promise((r) => setTimeout(r, 120)) // several poll ticks, each sweeping /x/alpha
  expect(lastFrame()).toContain('1 working')
})

// #261: answering goes through the row's own adapter, so a backend that implements
// respondPermission gets the answer by its own request id, and the opencode client never sees it.
test('peek answers a permission through the owning backend, never the opencode client', async () => {
  const deps = makeDeps()
  const fourth: any = { ...fakeBackend('fourth', {}, [claudeRow('f1', 'fourth work')]), respondPermission: vi.fn(async () => ({})) }
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), fourth },
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'f1', addedAt: 1, backend: 'fourth' }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('fourth work'))
  fourth.captured.handlers.onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 'f1', id: 'pf', permission: 'bash' } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('⚠ permission'))
  stdin.write('d')
  await waitFor(() => fourth.respondPermission.mock.calls.length > 0)
  expect(fourth.respondPermission).toHaveBeenCalledWith('pf', 'reject', '/x/alpha')
  expect(deps.client.respondPermission).not.toHaveBeenCalled()
})

// #322: opencode's GET /permission and /question cannot know another backend's requests, so a
// failed answer on such a row re-applies the request instead of reconciling it away.
test('a failed answer on a non-opencode row brings the permission back, without an opencode reconcile', async () => {
  const deps = makeDeps()
  const fourth: any = { ...fakeBackend('fourth', {}, [claudeRow('f1', 'fourth work')]), respondPermission: vi.fn(async () => { throw new Error('down') }) }
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), fourth },
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'f1', addedAt: 1, backend: 'fourth' }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('fourth work'))
  fourth.captured.handlers.onEvent('/x/alpha', { type: 'permission.asked', properties: { sessionID: 'f1', id: 'pf', permission: 'bash' } })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('⚠ permission'))
  stdin.write('d')
  await waitFor(() => lastFrame().includes("couldn't answer permission"))
  // opencode's (empty) GET /permission "succeeding" used to leave it cleared.
  await waitFor(() => lastFrame().includes('⚠ permission: bash'))
})

test('a failed answer on a non-opencode row brings the question back', async () => {
  const deps = makeDeps()
  const fourth: any = { ...fakeBackend('fourth', {}, [claudeRow('f1', 'fourth work')]), respondQuestion: vi.fn(async () => { throw new Error('down') }) }
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), fourth },
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'f1', addedAt: 1, backend: 'fourth' }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('fourth work'))
  fourth.captured.handlers.onEvent('/x/alpha', {
    type: 'question.asked',
    properties: { sessionID: 'f1', id: 'qf', questions: [{ question: 'go on?', header: 'go', options: [{ label: 'yes', description: '' }] }] },
  })
  await tick()
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('1. yes'))
  stdin.write('1')
  await waitFor(() => lastFrame().includes("couldn't answer question"))
  await waitFor(() => lastFrame().includes('1. yes'))
  expect(fourth.respondQuestion).toHaveBeenCalledWith('qf', [['yes']], '/x/alpha')
})

test('rows carry a backend tag only once a second backend has sessions', async () => {
  const deps = makeDeps()
  // Titled so the tag is the only place the word 'claude' can come from.
  const claude = fakeBackend('claude', {}, [claudeRow('c1', 'transcript work')])
  const { lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
      roster: {
        groupBy: 'state',
        sessions: [
          { worktree: '/x/alpha', id: 's1', addedAt: 1 },
          { worktree: '/x/alpha', id: 'c1', addedAt: 2 },
        ],
        collapsed: [],
      },
    }),
  )
  await waitFor(() => lastFrame().includes('transcript work'))
  const claudeLine = lastFrame().split('\n').find((l) => l.includes('transcript work')) ?? ''
  const opencodeLine = lastFrame().split('\n').find((l) => l.includes('fix tests')) ?? ''
  expect(claudeLine).toContain('claude')
  expect(opencodeLine).toContain('opencode')
})

test('an opencode-only roster renders no backend tag at all', async () => {
  const deps = makeDeps()
  const { lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), claude: fakeBackend('claude') } }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))
  expect(lastFrame().split('\n').find((l) => l.includes('fix tests'))).not.toContain('opencode')
})

// M13/#187: the peek gate is the adapter's own listMessages, not "is there an adapter" — what it renders for a
// backend without a wire transcript, and that it never asks the opencode server about a foreign id.
test('peeking a row whose backend has no message API says so instead of fetching', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude', {}, [claudeRow('c1', 'claude work')])
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'c1', addedAt: 1, backend: 'claude' }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  stdin.write(' ') // open peek on the claude row
  await waitFor(() => lastFrame().includes('no transcript over the wire'))
  expect(deps.client.listMessages).not.toHaveBeenCalled()
})

test('^r on a row whose backend cannot rename says so instead of opening the dialog', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude', {}, [claudeRow('c1', 'claude work')])
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'c1', addedAt: 1 }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  stdin.write('\x12') // ^r
  await waitFor(() => lastFrame().includes("claude can't rename a session"))
  expect(lastFrame()).not.toContain('Rename:')
})

test('/fork on a row whose backend cannot fork says so instead of calling forkSession', async () => {
  const deps = makeDeps()
  deps.client.forkSession = vi.fn(() => Promise.resolve({ id: 'f1' }))
  const claude = fakeBackend('claude', {}, [claudeRow('c1', 'claude work')])
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'c1', addedAt: 1 }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  await typeText(stdin, lastFrame, '/fork')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes("claude can't fork a session"))
  expect(deps.client.forkSession).not.toHaveBeenCalled()
})

// #187: fork, the reply prompt after it, and the peek transcript go through the row's own adapter.
// An adapter that has them must never have its session ids sent to the opencode server.
test("/fork and peek on a non-opencode row that can fork and read messages use that row's adapter", async () => {
  const deps = makeDeps()
  const claude = {
    ...fakeBackend('claude', {}, [claudeRow('c1', 'claude work')]),
    fork: vi.fn(async () => ({ id: 'c2' })),
    listMessages: vi.fn(async () => [{ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'from the claude adapter' }] }]),
  }
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'c1', addedAt: 1, backend: 'claude' }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  await typeText(stdin, lastFrame, '/fork go on')
  stdin.write('\r')
  await waitFor(() => claude.prompt.mock.calls.length > 0)
  expect(claude.fork).toHaveBeenCalledWith('c1', '/x/alpha')
  expect(claude.prompt).toHaveBeenCalledWith('c2', 'go on', '/x/alpha')
  // the fork is claude's row, not an opencode one, so a restart routes it back to the claude adapter
  await waitFor(() => deps.persistRoster.mock.calls.some(([r]: any) => r.sessions.some((m: any) => m.id === 'c2' && m.backend === 'claude')))
  expect(deps.client.forkSession).not.toHaveBeenCalled()
  expect(deps.client.promptAsync).not.toHaveBeenCalled()
  stdin.write(' ') // peek the selected claude row
  await waitFor(() => lastFrame().includes('from the claude adapter'))
  expect(deps.client.listMessages).not.toHaveBeenCalled()
})

// #322: the server-style paths go through the adapter that owns the row, never App's opencode client.
test("/fork relists through the forking adapter's own listServerSessions, and tags the fork with it", async () => {
  const deps = makeDeps()
  const claude = {
    ...fakeBackend('claude', {}, [claudeRow('c1', 'claude work')]),
    fork: vi.fn(async () => ({ id: 'c2' })),
    listServerSessions: vi.fn(async () => [claudeRow('c1', 'claude work'), claudeRow('c2', 'the fork')]),
  }
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'c1', addedAt: 1, backend: 'claude' }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  await typeText(stdin, lastFrame, '/fork')
  stdin.write('\r')
  await waitFor(() => claude.listServerSessions.mock.calls.length > 0)
  expect(claude.listServerSessions).toHaveBeenCalledWith('/x/alpha')
  await waitFor(() => lastFrame().includes('forked → c2'))
  await waitFor(() => deps.persistRoster.mock.calls.some(([r]: any) => r.sessions.some((m: any) => m.id === 'c2' && m.backend === 'claude')))
})

// The listsForks flag became the adapter's listServerSessions; opencode's is GET /session, so its
// fork is relisted from the server and its membership stays untagged (absent means opencode).
test('/fork on a backend declaring listsForks relists the server instead of tagging the fork', async () => {
  const deps = makeDeps()
  // claude is registered (and the launch default) but has no rows, so the fork is opencode's.
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), claude: fakeBackend('claude') }, initialBackend: 'claude' }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))
  deps.client.listSessions.mockClear()
  await typeText(stdin, lastFrame, '/fork')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('forked → s10'))
  await waitFor(() => deps.client.listSessions.mock.calls.some((c: any) => c[0] === '/x/alpha'))
  const members = (deps.persistRoster.mock.calls as any).findLast(([r]: any) => r.sessions.some((m: any) => m.id === 's10'))[0].sessions
  expect(members.find((m: any) => m.id === 's10')).not.toHaveProperty('backend')
})

test('a dispatch to a backend declaring serverDispatch takes the server route, `!` included', async () => {
  const deps = makeDeps()
  // The route's client is the one the adapter exposes, so a declaring backend brings its own.
  const claude = { ...fakeBackend('claude', { serverDispatch: true }), serverClient: deps.client }
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), claude }, initialBackend: 'claude' }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, '!npm test')
  stdin.write('\r')
  await waitFor(() => deps.client.runShell.mock.calls.length > 0)
  expect(deps.client.createSession).toHaveBeenCalled()
  expect(claude.dispatch).not.toHaveBeenCalled()
  expect(lastFrame()).not.toContain('shell jobs run on opencode')
})

test('a failed peek reply is saved only when the backend declares savedReplies', async () => {
  for (const savedReplies of [true, false]) {
    const deps = makeDeps()
    deps.client.promptAsync = vi.fn(() => Promise.reject(new Error('down')))
    const base = opencodeStub(deps)
    const srv = { ...base, name: 'srv', capabilities: { ...base.capabilities, savedReplies } }
    const { stdin, lastFrame, unmount } = render(React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: srv } }))
    await waitFor(() => lastFrame().includes('fix tests'))
    stdin.write(' ')
    await waitFor(() => lastFrame().includes('reply · ! runs a shell command'))
    stdin.write('try again')
    await tick()
    stdin.write('\r')
    await waitFor(() => lastFrame().includes(savedReplies ? "couldn't send — saved" : "couldn't send — srv refused the resume"))
    unmount()
  }
})

// #322: a queued reply is re-sent through the adapter of the row it was typed on, never through
// the opencode client.
test("a saved reply on a non-opencode backend is re-sent through that backend's own prompt()", async () => {
  const deps = makeDeps()
  let fail = true
  const claude = {
    ...fakeBackend('claude', { savedReplies: true }, [claudeRow('c1', 'claude work')]),
    prompt: vi.fn(async (..._args: any[]) => {
      if (fail) throw new Error('down')
      return {}
    }),
  }
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      projectPollMs: 40,
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'c1', addedAt: 1, backend: 'claude' }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  stdin.write(' ')
  await waitFor(() => lastFrame().includes('reply · ! runs a shell command'))
  stdin.write('try again')
  await tick()
  stdin.write('\r')
  await waitFor(() => lastFrame().includes("couldn't send — saved"))
  fail = false
  await waitFor(() => claude.prompt.mock.calls.length > 1, 4000)
  expect(claude.prompt.mock.calls.at(-1)).toEqual(['c1', 'try again', '/x/alpha'])
  expect(deps.client.promptAsync).not.toHaveBeenCalled()
})

// #233: the real claude adapter over a fake ~/.claude: peek on a claude row shows its transcript,
// labelled as claude's, without asking the opencode server about a claude id.
test("peek on a claude row shows the session's transcript", async () => {
  const deps = makeDeps()
  const home = mkdtempSync(join(tmpdir(), 'fleetview-peek-claude-'))
  const id = 'c1a0de00-0000-4000-8000-000000000233'
  const dir = join(home, '.claude', 'projects', encodeProjectDir('/x/alpha'))
  mkdirSync(dir, { recursive: true })
  const records = [
    { type: 'user', cwd: '/x/alpha', timestamp: '2026-10-01T00:00:00Z', message: { role: 'user', content: 'tidy the parser' } },
    { type: 'assistant', cwd: '/x/alpha', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'parser tidied' }] } },
  ]
  writeFileSync(join(dir, `${id}.jsonl`), records.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const claude = createClaudeBackend({ home, runDir: mkdtempSync(join(tmpdir(), 'fleetview-peek-runs-')) })
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id, addedAt: 1, backend: 'claude' }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('tidy the parser'))
  stdin.write(' ') // open peek on the claude row
  await waitFor(() => lastFrame().includes('parser tidied'))
  expect(lastFrame()).toContain('claude:')
  expect(lastFrame()).not.toContain('no transcript over the wire')
  expect(deps.client.listMessages).not.toHaveBeenCalled()
})

test('^x stops a claude row through its own adapter, not the opencode client', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude', {}, [claudeRow('c1', 'claude work')])
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'c1', addedAt: 1 }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  stdin.write('\x18') // ^x
  await waitFor(() => claude.abort.mock.calls.length > 0)
  expect(deps.client.abortSession).not.toHaveBeenCalled()
})

// #360: a claude signal that was refused says nothing about the opencode server.
test('^x on a claude row that cannot be stopped keeps the project online', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude', {}, [claudeRow('c1', 'claude work')])
  claude.abort = vi.fn(() => Promise.reject(new Error('kill EPERM')))
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'c1', addedAt: 1 }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes(`couldn't stop "claude work"`))
  stdin.write('\x02') // browse shows the offline flag on the project header, and the row that is no member
  await waitFor(() => lastFrame().includes('fix tests'))
  expect(lastFrame()).not.toContain('offline')
})

test("^x^x on a row whose backend cannot delete says so, keeps the project online, and never calls delete", async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude', {}, [claudeRow('c1', 'claude work')]) // capabilities.delete false by default
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'c1', addedAt: 1 }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  stdin.write('\x18') // first press: arms and stops (abort still works)
  await waitFor(() => claude.abort.mock.calls.length > 0)
  stdin.write('\x18') // second press: would delete
  await waitFor(() => lastFrame().includes("claude can't delete a session"))
  expect(claude.delete).not.toHaveBeenCalled()
  // The whole point of the gate: a backend that can't delete must not flag the project offline,
  // which would blank the opencode rows sharing the directory.
  expect(lastFrame()).not.toContain('offline')
})

test('attaching a claude row tells the host which backend to launch', async () => {
  const deps = makeDeps()
  const onAction = vi.fn(() => new Promise(() => {})) // never settles: the roster stays attached
  const claude = fakeBackend('claude', {}, [claudeRow('c1', 'claude work')])
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction,
      backends: { opencode: opencodeStub(deps), claude },
      initialBackend: 'claude',
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'c1', addedAt: 1 }], collapsed: [] },
    }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  stdin.write('\r') // empty input → attach the selected row
  await waitFor(() => onAction.mock.calls.length > 0)
  expect((onAction.mock.calls as any)[0][0]).toMatchObject({ sessionId: 'c1', worktree: '/x/alpha', backend: 'claude' })
})

test('@claude into a git repository runs in a fresh worktree, streamed and remembered with its repo', async () => {
  const { deps, repo, root } = localRepoDeps()
  const claude = fakeBackend('claude')
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), claude } }))
  await waitFor(() => deps.client.listProjects.mock.calls.length > 0)
  await tick()
  await typeText(stdin, lastFrame, '@claude fix the tests')
  stdin.write('\r')
  await waitFor(() => claude.dispatch.mock.calls.length > 0)
  const { directory } = (claude.dispatch.mock.calls as any)[0][0]
  expect(directory.startsWith(root)).toBe(true)
  expect(gitKindOf(directory)).toBe('worktree')
  expect(gitOut(directory, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('fleetview/fix-the-tests')
  // Streaming was asked for the worktree itself, which no project record names.
  expect(claude.events).toHaveBeenCalledWith({ directory }, expect.anything())
  await waitFor(() => lastFrame().includes(`dispatched into ${basename(repo)} on claude`))
  expect(lastFrame()).not.toContain('edits the checkout')
  expect(deps.persistRoster).toHaveBeenCalledWith(
    expect.objectContaining({ sessions: [expect.objectContaining({ worktree: directory, id: 'claude-9', backend: 'claude', repo })] }), expect.any(Array)
  )
})

test('FLEETVIEW_NO_ISOLATE (isolate=false) sends a claude dispatch into the checkout and says so', async () => {
  const { deps, repo } = localRepoDeps()
  const claude = fakeBackend('claude')
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), isolate: false, backends: { opencode: opencodeStub(deps), claude } }))
  await waitFor(() => deps.client.listProjects.mock.calls.length > 0)
  await tick()
  await typeText(stdin, lastFrame, '@claude fix the tests')
  stdin.write('\r')
  await waitFor(() => claude.dispatch.mock.calls.length > 0)
  expect((claude.dispatch.mock.calls as any)[0][0].directory).toBe(repo)
  await waitFor(() => lastFrame().includes('isolation off, it edits the checkout'))
})

test('a failed claude dispatch removes the worktree it made and hands the prompt back', async () => {
  const { deps, repo, root } = localRepoDeps()
  const claude = fakeBackend('claude')
  claude.dispatch.mockImplementation(async () => {
    throw new Error('spawn claude ENOENT')
  })
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), claude } }))
  await waitFor(() => deps.client.listProjects.mock.calls.length > 0)
  await tick()
  await typeText(stdin, lastFrame, '@claude fix the tests')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('claude dispatch failed'))
  const { directory } = (claude.dispatch.mock.calls as any)[0][0]
  expect(directory.startsWith(root)).toBe(true)
  expect(existsSync(directory)).toBe(false)
  expect(gitOut(repo, 'branch', '--list', 'fleetview/*')).toBe('')
  expect(lastFrame()).toContain('@claude fix the tests')
})

// #187 characterization: dispatch behaviours the single-dispatch refactor had to keep, each pinned
// against the pre-refactor code as well.
test('a dispatch onto a backend the registry does not hold is refused by name', async () => {
  const deps = makeDeps()
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps) }, initialBackend: 'claude' }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('no claude backend'))
  expect(deps.client.createSession).not.toHaveBeenCalled()
})

test('with no project at all, each route says so in its own words', async () => {
  for (const [initialBackend, said] of [['opencode', 'no opencode projects discovered yet'], ['claude', 'no projects discovered yet']]) {
    const deps = makeDeps()
    deps.client.listProjects = vi.fn(() => Promise.resolve([]))
    deps.roster = { groupBy: 'state', sessions: [] }
    const claude = fakeBackend('claude')
    const { stdin, lastFrame, unmount } = render(
      React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), claude }, initialBackend }),
    )
    await waitFor(() => deps.client.listProjects.mock.calls.length > 0)
    await tick()
    await typeText(stdin, lastFrame, 'do a thing')
    stdin.write('\r')
    await waitFor(() => lastFrame().includes(said))
    expect(lastFrame()).toContain('do a thing') // refused before the input is cleared
    expect(claude.dispatch).not.toHaveBeenCalled()
    expect(deps.client.createSession).not.toHaveBeenCalled()
    unmount()
  }
})

// A fresh opencode (or a repository it has never seen) used to leave a bare dispatch nowhere to go:
// the launch directory only counted once opencode listed it, so this flashed "no opencode projects
// discovered yet" until the user ran plain `opencode` there first. opencode registers a directory on
// its first session, so the launch repository is a valid target as it is.
test('launched inside a git repository opencode has never seen, a dispatch runs there instead of refusing', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'fleetview-launch-repo-'))
  execFileSync('git', ['-C', repo, 'init', '-q'], { stdio: 'ignore' })
  const cwd = join(repo, 'src')
  mkdirSync(cwd)
  const deps = makeDeps()
  deps.client.listProjects = vi.fn(() => Promise.resolve([]))
  deps.client.listSessions = vi.fn(() => Promise.resolve([]))
  deps.client.createWorktree = vi.fn(() => Promise.resolve({ name: 'do-a-thing', directory: '/wt/do-a-thing' }))
  deps.roster = { groupBy: 'state', sessions: [] }
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), cwd, launchDir: launchDirectory(cwd) }),
  )
  await waitFor(() => deps.client.listProjects.mock.calls.length > 0)
  await tick()
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(lastFrame()).not.toContain('no opencode projects discovered yet')
  // The repository root, as opencode keys it, and isolated like any known repository would be.
  expect(deps.client.createWorktree).toHaveBeenCalledWith('do-a-thing', repo)
  expect(deps.client.createSession).toHaveBeenCalledWith({ agent: undefined, model: null }, '/wt/do-a-thing')
  await waitFor(() => lastFrame().includes(`dispatched into ${basename(repo)}`))
})

// Not isolated (FLEETVIEW_NO_ISOLATE), nothing streams the launch directory yet: no project row has
// named it, and the poll is up to an interval away. The dispatch has to start that stream itself.
test('a dispatch into an unlisted launch directory streams it straight away', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'fleetview-launch-repo-'))
  execFileSync('git', ['-C', repo, 'init', '-q'], { stdio: 'ignore' })
  const deps = makeDeps()
  deps.client.listProjects = vi.fn(() => Promise.resolve([]))
  deps.client.listSessions = vi.fn(() => Promise.resolve([]))
  deps.roster = { groupBy: 'state', sessions: [] }
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), cwd: repo, launchDir: launchDirectory(repo), isolate: false }),
  )
  await waitFor(() => deps.client.listProjects.mock.calls.length > 0)
  await tick()
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(deps.client.createSession).toHaveBeenCalledWith({ agent: undefined, model: null }, repo)
  expect(deps.connectEventsImpl).toHaveBeenCalledWith({ ...server, directory: repo }, expect.objectContaining({ onEvent: expect.any(Function) }))
})

test('a relist that fails after an opencode dispatch reports a stale list, not a failed dispatch', async () => {
  const deps = makeDeps()
  const list = deps.client.listSessions
  deps.client.listSessions = vi.fn((dir: string) => (deps.client.promptAsync.mock.calls.length ? Promise.reject(new Error('GET /session → 500')) : list(dir)))
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('session started, but the project list is stale'))
  expect(lastFrame()).not.toContain('do a thing█') // the prompt is not handed back for a second dispatch
})

test('a relist that fails after a claude dispatch reports a stale list and flags nothing offline', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude')
  claude.listSessions.mockImplementation(async () => {
    if (claude.dispatch.mock.calls.length) throw new Error('unreadable state dir')
    return []
  })
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), claude }, initialBackend: 'claude' }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('session started, but the project list is stale'))
  stdin.write('\x02')
  await waitFor(() => lastFrame().includes('alpha'))
  expect(lastFrame()).not.toContain('offline')
})

test('a failed claude dispatch hands the prompt back without flagging the project offline', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude')
  claude.dispatch.mockImplementation(async () => {
    throw new Error('spawn claude ENOENT')
  })
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), claude }, initialBackend: 'claude' }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'do a thing')
  stdin.write('\r')
  await waitFor(() => lastFrame().includes('claude dispatch failed'))
  expect(lastFrame()).toContain('do a thing')
  stdin.write('\x02')
  await waitFor(() => lastFrame().includes('alpha'))
  expect(lastFrame()).not.toContain('offline')
})

test('a stream failure on a worktree that was made still dispatches into it, with no isolation warning', async () => {
  const { deps, wt } = isolatingDeps()
  const list = deps.client.listSessions
  let failed = false
  deps.client.listSessions = vi.fn((dir: string) => {
    // the first listing of the new worktree is the dispatch's own stream seed
    if (dir === wt && !failed) {
      failed = true
      return Promise.reject(new Error('GET /session → 500'))
    }
    return list(dir)
  })
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('fix tests'))
  await typeText(stdin, lastFrame, 'fix the thing')
  stdin.write('\r')
  await waitFor(() => deps.client.promptAsync.mock.calls.length > 0)
  expect(failed).toBe(true)
  expect(deps.client.createSession).toHaveBeenCalledWith(expect.anything(), wt)
  await waitFor(() => lastFrame().includes('dispatched into alpha'))
  expect(lastFrame()).not.toContain('not isolated')
})

test('a local worktree that cannot be made sends a claude dispatch into the checkout, with the reason', async () => {
  const { deps, repo, root } = localRepoDeps()
  // A file where the worktree root should be: `git worktree add` cannot create anything under it.
  mkdirSync(join(root, '..'), { recursive: true })
  writeFileSync(root, 'not a directory')
  const claude = fakeBackend('claude')
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), claude } }))
  await waitFor(() => deps.client.listProjects.mock.calls.length > 0)
  await tick()
  await typeText(stdin, lastFrame, '@claude fix the tests')
  stdin.write('\r')
  await waitFor(() => claude.dispatch.mock.calls.length > 0)
  expect((claude.dispatch.mock.calls as any)[0][0].directory).toBe(repo)
  await waitFor(() => lastFrame().includes(`dispatched into ${basename(repo)} on claude — not isolated (worktree failed:`))
})

test('a claude row in a local worktree groups under its repository, not the worktree', async () => {
  const { deps, repo, root } = localRepoDeps()
  const { wt, claude, members } = await localMember(repo, root)
  const { lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), roster: { groupBy: 'project', sessions: members, collapsed: [] }, backends: { opencode: opencodeStub(deps), claude } }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  expect(lastFrame()).toContain(basename(repo))
  expect(lastFrame()).not.toContain(basename(join(wt, '..')))
})

test('^x^x on a claude row in its own clean worktree drops the row and removes the worktree and branch', async () => {
  const { deps, repo, root } = localRepoDeps()
  const { wt, claude, members } = await localMember(repo, root)
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), roster: { groupBy: 'state', sessions: members, collapsed: [] }, backends: { opencode: opencodeStub(deps), claude } }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  stdin.write('\x18')
  await waitFor(() => claude.abort.mock.calls.length > 0)
  stdin.write('\x18')
  await waitFor(() => !existsSync(wt))
  expect(gitOut(repo, 'branch', '--list', 'fleetview/*')).toBe('')
  expect(claude.delete).not.toHaveBeenCalled() // the transcript is the CLI's; only the worktree goes
  await waitFor(() => !lastFrame().includes('claude work'))
})

test('^x^x keeps a local worktree holding uncommitted work, and says why', async () => {
  const { deps, repo, root } = localRepoDeps()
  const { wt, claude, members } = await localMember(repo, root)
  writeFileSync(join(wt, 'a.txt'), 'edited by the agent\n')
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), roster: { groupBy: 'state', sessions: members, collapsed: [] }, backends: { opencode: opencodeStub(deps), claude } }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  stdin.write('\x18')
  await waitFor(() => claude.abort.mock.calls.length > 0)
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('kept the worktree — uncommitted changes'))
  expect(existsSync(join(wt, 'a.txt'))).toBe(true)
})

test('^x^x keeps a local worktree another session still runs in', async () => {
  const { deps, repo, root } = localRepoDeps()
  const { wt, claude, members } = await localMember(repo, root, [
    { id: 'c1', title: 'claude work' },
    { id: 'c2', title: 'sibling work' },
  ])
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), roster: { groupBy: 'state', sessions: members, collapsed: [] }, backends: { opencode: opencodeStub(deps), claude } }),
  )
  await waitFor(() => lastFrame().includes('claude work') && lastFrame().includes('sibling work'))
  stdin.write('\x18')
  await waitFor(() => claude.abort.mock.calls.length > 0)
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('sibling work') && !lastFrame().includes('claude work'))
  await tick()
  expect(existsSync(wt)).toBe(true)
})

// #337: forgetting a row leaves its process alone, so a group delete stops each run first, and a run
// that may still be live keeps both its row and its worktree. Finished and opencode rows still go.
test('^x^x on a group stops its running claude rows, and keeps the one it could not stop', async () => {
  const { deps, repo, root } = localRepoDeps()
  const wts = Object.fromEntries(['stuck', 'busy', 'done'].map((id) => [id, createLocalWorktree(repo, id, root)]))
  const claude = fakeBackend('claude')
  ;(claude.listSessions as any).mockImplementation(async (dir: string) =>
    Object.entries(wts).filter(([, wt]) => wt === dir).map(([id, wt]) => ({ id, title: `${id} work`, directory: wt, updatedAt: Date.now() })),
  )
  const live = new Set(['stuck', 'busy'])
  const order: string[] = []
  ;(claude.abort as any).mockReset().mockImplementation(async (id: string) => {
    order.push(`abort ${id} ${existsSync(wts[id])}`)
    if (id === 'stuck') throw new Error('kill EPERM')
    return { aborted: live.delete(id) }
  })
  deps.client.listSessions = vi.fn((dir: string) => Promise.resolve(dir === repo ? [{ id: 's1', title: 'opencode work', time: { updated: Date.now() } }] : []))
  const persisted = () => deps.persistRoster.mock.calls.at(-1)?.[0].sessions.map((m: any) => m.id)
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      roster: {
        groupBy: 'project',
        sessions: [...Object.entries(wts).map(([id, wt]) => ({ worktree: wt, id, addedAt: 1, backend: 'claude', repo })), { worktree: repo, id: 's1', addedAt: 1 }],
        collapsed: [],
      },
      backends: { opencode: opencodeStub(deps), claude },
    }),
  )
  await waitFor(() => ['stuck work', 'busy work', 'done work', 'opencode work'].every((t) => lastFrame().includes(t)))
  await pressUntil(stdin, '\x1B[A', () => lastFrame().includes('▾ expanded'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('again to delete 4 sessions'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('kept "stuck work" and its worktree: kill EPERM'))
  expect(order).toContain('abort busy true') // stopped while its worktree was still there
  expect(existsSync(wts.stuck)).toBe(true)
  expect(existsSync(wts.busy)).toBe(false)
  expect(existsSync(wts.done)).toBe(false)
  expect(deps.client.deleteSession).toHaveBeenCalledWith('s1', repo)
  expect(persisted()).toEqual(['stuck'])
})

// The adapter throws when a process may be the run, so "nothing to stop" is an answer: a row left
// reading as running with no process behind it must not be stuck in the roster for good.
test('a row that reads as running with nothing to stop can be removed, by itself and with its group', async () => {
  for (const grouped of [false, true]) {
    const { deps, repo, root } = localRepoDeps()
    const { wt, claude, members } = await localMember(repo, root)
    ;(claude.abort as any).mockReset().mockResolvedValue({ aborted: false })
    const { stdin, lastFrame, unmount } = render(
      React.createElement(App, { ...deps, onAction: vi.fn(), roster: { groupBy: 'state', sessions: members, collapsed: [] }, backends: { opencode: opencodeStub(deps), claude } }),
    )
    await waitFor(() => lastFrame().includes('claude work') && claude.captured.handlers)
    claude.captured.handlers.onEvent(wt, { type: 'system', subtype: 'init', session_id: 'c1' })
    await waitFor(() => lastFrame().includes('1 working'))
    if (grouped) await pressUntil(stdin, '\x1B[A', () => lastFrame().includes('▾ expanded'))
    stdin.write('\x18')
    await waitFor(() => lastFrame().includes('again to delete'))
    stdin.write('\x18')
    await waitFor(() => !existsSync(wt))
    await waitFor(() => !lastFrame().includes('claude work'))
    unmount()
  }
})

test('^x on a run the backend could not tell for sure names the process and offers no delete', async () => {
  const { deps, repo, root } = localRepoDeps()
  const { claude, members } = await localMember(repo, root)
  ;(claude.abort as any).mockReset().mockRejectedValue(unsureRun(777))
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), roster: { groupBy: 'state', sessions: members, collapsed: [] }, backends: { opencode: opencodeStub(deps), claude } }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes(`couldn't stop "claude work": pid 777 may be its run; end it if so`))
  expect(lastFrame()).not.toContain('again to delete')
})

// The delete waits for the run to exit. Meanwhile it says so, takes no second ^x, and a session that
// turns up in the worktree counts when the wait is over.
test('^x^x that waits for a run to exit says so, ignores more ^x, and sees a session started meanwhile', async () => {
  const { deps, repo, root } = localRepoDeps()
  const { wt, claude, members } = await localMember(repo, root)
  let left = [42]
  ;(claude.abort as any).mockReset().mockImplementation(async () => ({ aborted: left.length > 0, left: () => left }))
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), roster: { groupBy: 'state', sessions: members, collapsed: [] }, backends: { opencode: opencodeStub(deps), claude } }),
  )
  await waitFor(() => lastFrame().includes('claude work') && claude.captured.handlers)
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('again to delete'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('stopping "claude work"'))
  stdin.write('\x18')
  await tick()
  stdin.write('\x18')
  await tick()
  expect(claude.abort).toHaveBeenCalledTimes(1) // still waiting for what the first press signalled
  claude.captured.handlers.onEvent(wt, { type: 'system', subtype: 'init', session_id: 'c2' })
  await tick()
  left = []
  await waitFor(() => !lastFrame().includes('claude work'))
  await new Promise((r) => setTimeout(r, 100))
  expect(existsSync(wt)).toBe(true)
})

// The stop was sent on the first press, but the run is still there on the second.
test('^x^x on a claude row whose run can no longer be stopped keeps the row and its worktree', async () => {
  const { deps, repo, root } = localRepoDeps()
  const { wt, claude, members } = await localMember(repo, root)
  ;(claude.abort as any).mockReset().mockResolvedValueOnce({ aborted: true }).mockRejectedValue(new Error('kill EPERM'))
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), roster: { groupBy: 'state', sessions: members, collapsed: [] }, backends: { opencode: opencodeStub(deps), claude } }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('again to delete'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('kept "claude work" and its worktree'))
  expect(existsSync(wt)).toBe(true)
  expect(deps.persistRoster).not.toHaveBeenCalledWith(expect.objectContaining({ sessions: [] }), expect.anything())
})

// #348: worktreeSafety says yes here so that only the isolated-worktree check stands in the way.
test('deleting an ordinary session never asks for the checkout to be removed', async () => {
  const deps = makeDeps()
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn(), worktreeSafetyImpl: () => ({ removable: true, reason: null }) }))
  await waitFor(() => lastFrame().includes('fix tests'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('again to delete'))
  stdin.write('\x18')
  await waitFor(() => deps.client.deleteSession.mock.calls.length > 0)
  await tick()
  expect(deps.client.removeWorktree).not.toHaveBeenCalled()
})

// #349: the session whose delete failed still exists, so it keeps its row and the shared worktree.
test('^x^x on a group where one delete fails keeps that row and the worktree it shares', async () => {
  const { deps, wt } = isolatingDeps()
  deps.client.listSessions = vi.fn((dir: string) =>
    Promise.resolve(dir === wt ? [{ id: 's9', title: 'first', time: { updated: Date.now() } }, { id: 's10', title: 'second', time: { updated: Date.now() - 1000 } }] : []),
  )
  deps.client.deleteSession = vi.fn((id: string) => (id === 's9' ? Promise.reject(new Error('down')) : Promise.resolve({})))
  const failing = { worktree: wt, id: 's9', addedAt: 1, prompt: 'the first one' }
  deps.roster = { groupBy: 'state', sessions: [failing, { worktree: wt, id: 's10', addedAt: 2 }], collapsed: [] }
  const { lastFrame, stdin } = render(React.createElement(App, { ...deps, onAction: vi.fn(), worktreeSafetyImpl: () => ({ removable: true, reason: null }) }))
  await waitFor(() => lastFrame().includes('first') && lastFrame().includes('second'))
  await pressUntil(stdin, '\x1B[A', () => lastFrame().includes('▾ expanded'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('again to delete 2 sessions'))
  stdin.write('\x18')
  await waitFor(() => deps.client.deleteSession.mock.calls.length === 2)
  expect(deps.client.deleteSession.mock.calls.map((c: any[]) => c[0])).toEqual(['s9', 's10'])
  await waitFor(() => !lastFrame().includes('second'))
  await tick()
  expect(deps.persistRoster.mock.calls.at(-1)?.[0].sessions).toEqual([failing])
  expect(deps.client.removeWorktree).not.toHaveBeenCalled()
})

// The notice is one line: at 100 columns, with a long title, it must still end with the reason.
test('why a run was kept fits the notice line', async () => {
  const title = 'a title of thirty characters..'
  const reasons = [unsureRun(4194304).message, await endRun({ abort: async () => ({ aborted: true, left: () => [4194301, 4194302, 4194303] }) }, 'x', '/', { waitMs: 0 }).catch((e) => e.message)]
  for (const reason of reasons) {
    const { deps, repo, root } = localRepoDeps()
    const { claude, members } = await localMember(repo, root, [{ id: 'c1', title }])
    ;(claude.abort as any).mockReset().mockResolvedValueOnce({ aborted: true }).mockRejectedValue(new Error(reason))
    const { stdin, lastFrame, unmount } = render(
      React.createElement(App, { ...deps, onAction: vi.fn(), roster: { groupBy: 'state', sessions: members, collapsed: [] }, backends: { opencode: opencodeStub(deps), claude } }),
    )
    await waitFor(() => lastFrame().includes(title))
    stdin.write('\x18')
    await waitFor(() => lastFrame().includes('again to delete'))
    stdin.write('\x18')
    await waitFor(() => lastFrame().includes(`kept "${title}" and its worktree: ${reason}`))
    unmount()
  }
})

// The sibling has no row at all: its CLI has not written it, and it is too new to be judged gone.
test('^x^x keeps a local worktree another member was just dispatched into, before its CLI lists it', async () => {
  const { deps, repo, root } = localRepoDeps()
  const { wt, claude, members } = await localMember(repo, root)
  const { stdin, lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      roster: { groupBy: 'state', sessions: [...members, { worktree: wt, id: 'c2', addedAt: Date.now(), backend: 'claude', repo, prompt: 'just sent' }], collapsed: [] },
      backends: { opencode: opencodeStub(deps), claude } as any,
    }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  expect(lastFrame()).not.toContain('just sent')
  stdin.write('\x18')
  await waitFor(() => claude.abort.mock.calls.length > 0)
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('kept the worktree — 1 other session still uses it'))
  expect(existsSync(wt)).toBe(true)
})

// A ghost's membership is the only way back to the worktree fleetview made for it.
const ghostIn = async (over: { member?: Record<string, unknown>; attach?: () => never } = {}) => {
  const { deps, repo, root } = localRepoDeps()
  const { wt, claude, members } = await localMember(repo, root, [])
  if (over.attach) claude.attach = over.attach
  const ghost = { worktree: wt, id: 'dead', addedAt: 1, backend: 'claude', repo, prompt: 'dead work', ...over.member }
  const view = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), roster: { groupBy: 'state', sessions: [...members, ghost], collapsed: [] }, backends: { opencode: opencodeStub(deps), claude } as any }),
  )
  await waitFor(() => view.lastFrame().includes('∙ dead work'))
  return { ...view, wt, repo }
}

test.each([['its repository recorded', {}], ['no repository recorded', { repo: undefined }]])('^x on a gone claude member with %s takes its clean worktree with it', async (_, member) => {
  const { stdin, lastFrame, wt, repo } = await ghostIn({ member })
  stdin.write('\x18')
  await waitFor(() => !lastFrame().includes('∙ dead work'))
  await waitFor(() => !existsSync(wt))
  expect(gitOut(repo, 'branch', '--list', 'fleetview/*')).toBe('')
})

test('^x on a gone claude member keeps a worktree holding work, and says why', async () => {
  const { stdin, lastFrame, wt } = await ghostIn()
  writeFileSync(join(wt, 'a.txt'), 'edited by the agent\n')
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('kept the worktree — uncommitted changes'))
  expect(lastFrame()).not.toContain('∙ dead work')
  expect(existsSync(join(wt, 'a.txt'))).toBe(true)
})

// "gone" only means its CLI does not list it.
test('^x on a gone claude member whose run is still alive keeps the row and the worktree', async () => {
  const { stdin, lastFrame, wt } = await ghostIn({ attach: () => { throw new Error(STILL_WORKING) } })
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('and its worktree: its run is still going'))
  expect(lastFrame()).toContain('∙ dead work')
  expect(existsSync(wt)).toBe(true)
})

test('^x on a member of a backend fleetview lacks drops the row and keeps its worktree', async () => {
  const { stdin, lastFrame, wt } = await ghostIn({ member: { backend: 'nosuch' } })
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('kept the worktree — no nosuch backend'))
  expect(lastFrame()).not.toContain('∙ dead work')
  expect(existsSync(wt)).toBe(true)
})

test('^x^x on a group of gone members sharing a worktree takes the worktree with the last one', async () => {
  const { deps, repo, root } = localRepoDeps()
  const { wt, claude } = await localMember(repo, root, [])
  const sessions = ['d1', 'd2'].map((id) => ({ worktree: wt, id, addedAt: 1, backend: 'claude', repo, prompt: `dead ${id}` }))
  const { stdin, lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), roster: { groupBy: 'state', sessions, collapsed: [] }, backends: { opencode: opencodeStub(deps), claude } as any }),
  )
  await waitFor(() => lastFrame().includes('∙ dead d1') && lastFrame().includes('∙ dead d2'))
  await pressUntil(stdin, '\x1B[A', () => lastFrame().includes('▾ expanded')) // the group header
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('again to delete 2 sessions'))
  stdin.write('\x18')
  await waitFor(() => !existsSync(wt))
  expect(lastFrame()).not.toContain('kept the worktree')
})

// #340: `fleetview add`, or a dispatch that wasn't isolated, from another process. Nothing in this
// roster had asked for claude, so nothing listed it and the live session drew as gone.
test('a claude member another process adds is listed by claude', async () => {
  const deps = makeDeps()
  const claude = fakeBackend('claude')
  ;(claude.listSessions as any).mockImplementation(async (dir: string) => (dir === '/x/elsewhere' ? [{ ...claudeRow(), directory: dir }] : []))
  let disk: any = null
  deps.persistRoster = Object.assign(vi.fn(), { reload: () => disk })
  const { lastFrame } = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 20, backends: { opencode: opencodeStub(deps), claude } as any }),
  )
  await waitFor(() => lastFrame().includes('fix tests'))
  expect(claude.listSessions).not.toHaveBeenCalled()
  disk = { ...deps.roster, sessions: [...deps.roster.sessions, { worktree: '/x/elsewhere', id: 'c1', addedAt: 2, backend: 'claude' }] }
  await waitFor(() => lastFrame().includes('claude work'))
})

// #344: the branch lookup no longer blocks the render, so the merge-back line follows the panel in.
test('peek opens before git names the branch, then shows the merge-back command', async () => {
  const { deps, repo, root } = localRepoDeps()
  const { wt, claude, members } = await localMember(repo, root)
  execFileSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'work'])
  deps.roster = { groupBy: 'state', sessions: members }
  const branch = deferred() as any
  const { lastFrame, stdin } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      backends: { opencode: opencodeStub(deps), claude } as any,
      fetchPullRequestsImpl: async () => ({ prs: [], reason: null }),
      branchOfImpl: () => branch.promise,
    }),
  )
  await waitFor(() => lastFrame().includes('claude work'))
  stdin.write(' ') // once: a second press closes peek
  await waitFor(() => lastFrame().includes('reply'))
  expect(lastFrame()).not.toContain('merge back')
  branch.resolve('fleetview/claude-work')
  await waitFor(() => lastFrame().includes('merge back: git -C'))
})

// #342: the worktree is in no project record, and without opencode there are no project records.
test.each([['with', true], ['without', false]])('a claude session in a fleetview-made worktree gets its pull request label, %s opencode', async (_, withOpencode) => {
  const deps = makeDeps()
  const claude = fakeBackend('claude')
  ;(claude.listSessions as any).mockImplementation(async (dir: string) => (dir === '/data/wt' ? [{ ...claudeRow(), directory: dir }] : []))
  deps.roster = { groupBy: 'state', sessions: [{ worktree: '/data/wt', id: 'c1', addedAt: 1, backend: 'claude', repo: '/x/alpha' }] }
  const fetched: string[] = []
  const { lastFrame } = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      cwd: '/x/alpha',
      backends: { ...(withOpencode ? { opencode: opencodeStub(deps) } : {}), claude } as any,
      initialBackend: withOpencode ? 'opencode' : 'claude',
      fetchPullRequestsImpl: async (dir: string) => {
        fetched.push(dir)
        return { prs: [openPr(77)], reason: null }
      },
      branchOfImpl: async (dir: string) => (dir === '/data/wt' ? 'opencode/x' : 'main'),
    }),
  )
  await waitFor(() => lastFrame().split('\n').some((l) => l.includes('claude work') && l.includes('#77')))
  expect(fetched).toEqual(['/x/alpha']) // the repository once, never its worktree
})

// A member whose session its own backend no longer lists, or whose backend fleetview doesn't have, was
// drawn as a live idle row that nothing could ever call gone. Present at launch, or synced in later.
test.each([['at launch', false], ['from another process', true]])('dead claude members %s become gone, a live one never does', async (_, synced) => {
  const deps = makeDeps()
  const claude = fakeBackend('claude')
  ;(claude.listSessions as any).mockImplementation(async (dir: string) => {
    await tick() // slow enough for App to render the member before its listing lands
    return dir === '/x/alpha' ? [claudeRow('c1', 'live one')] : []
  })
  const member = (id: string, over = {}) => ({ worktree: '/x/alpha', id, addedAt: 1, backend: 'claude', prompt: `prompt ${id}`, ...over })
  const members = [
    member('c1'),
    member('dead'),
    member('bogus', { backend: 'nosuch' }),
    member('new', { addedAt: Date.now() }), // dispatched a moment ago: claude has yet to write it
  ]
  const full = { ...deps.roster, sessions: [...deps.roster.sessions, ...members] }
  let disk: any = null
  if (synced) deps.persistRoster = Object.assign(vi.fn(), { reload: () => disk })
  else deps.roster = full
  const instance: any = render(
    React.createElement(App, { ...deps, onAction: vi.fn(), projectPollMs: 20, backends: { opencode: opencodeStub(deps), claude } as any, initialBackend: 'claude' }),
  )
  await waitFor(() => instance.lastFrame().includes('fix tests'))
  const polls = claude.listSessions.mock.calls.length
  await waitFor(() => claude.listSessions.mock.calls.length > polls + 1) // claude has listed /x/alpha
  disk = full
  await waitFor(() => ['∙ prompt dead', '∙ prompt bogus', 'live one'].every((t) => instance.lastFrame().includes(t)))
  const all = instance.frames.join('\n')
  expect(all).not.toContain('prompt c1') // a ghost shows its prompt; the live row never did
  expect(all).not.toContain('prompt new')
})

// The line is drawn for the session it was worked out for, and only that one.
test('peek never shows one session the merge-back command of another', async () => {
  // Not under tmpdir(): macOS's is so long that the one-row line is cut before the branch name.
  const { deps, repo, root } = localRepoDeps(mkdtempSync('/tmp/fv-'))
  onTestFinished(() => rmSync(repo, { recursive: true, force: true }))
  const claude = fakeBackend('claude')
  const wts = ['one', 'two'].map((name) => {
    const wt = createLocalWorktree(repo, name, root)
    execFileSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', name])
    return wt
  })
  const now = Date.now()
  ;(claude.listSessions as any).mockImplementation(async (dir: string) =>
    wts.includes(dir) ? [{ id: `c${wts.indexOf(dir)}`, title: `work ${wts.indexOf(dir)}`, directory: dir, updatedAt: now - wts.indexOf(dir) * 1000 }] : [])
  deps.roster = { groupBy: 'state', sessions: wts.map((worktree, i) => ({ worktree, id: `c${i}`, addedAt: 1, backend: 'claude', repo })) }
  const branches = [deferred(), deferred(), deferred()] as any[]
  const asked: string[] = []
  const instance: any = render(
    React.createElement(App, {
      ...deps,
      onAction: vi.fn(),
      prPollMs: 1e9,
      backends: { opencode: opencodeStub(deps), claude } as any,
      fetchPullRequestsImpl: () => new Promise<never>(() => {}), // so only peek asks for a branch
      branchOfImpl: (dir: string) => branches[asked.push(dir) - 1].promise,
    }),
  )
  const { stdin, lastFrame } = instance
  // The peek panel's own title is what says whose panel a frame is.
  await waitFor(() => lastFrame().includes('work 0') && lastFrame().includes('work 1'))
  stdin.write(' ') // once: a second press closes peek
  await waitFor(() => asked.length === 1)
  branches[0].resolve('fleetview/one')
  await waitFor(() => lastFrame().includes("merge 'fleetview/one'"))
  const from = instance.frames.length
  stdin.write('\x1B[B')
  await waitFor(() => asked.length === 2)
  await tick()
  expect(instance.frames.slice(from).filter((f: string) => f.includes('merge back'))).toEqual([])
  // Back to the first before the second's git has answered: its late answer must not land here.
  stdin.write('\x1B[A')
  await waitFor(() => asked.length === 3)
  branches[2].resolve('fleetview/one')
  await waitFor(() => lastFrame().includes("merge 'fleetview/one'"))
  branches[1].resolve('fleetview/two')
  await tick()
  expect(lastFrame()).toContain("merge 'fleetview/one'")
  expect(asked).toEqual([wts[0], wts[1], wts[0]])
})

// #387: after a restart the dispatch prompt lives only on the roster member.
test('an unnamed copilot session shows its dispatch prompt, or its id when it has none', async () => {
  const deps = makeDeps()
  deps.roster = { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 'k1', addedAt: 1, backend: 'copilot', prompt: 'tidy the docs' }, { worktree: '/x/alpha', id: 'k2-by-hand', addedAt: 2, backend: 'copilot' }] }
  const row = (id: string) => ({ id, title: '', directory: '/x/alpha', running: false, time: { created: 1, updated: Date.now() } })
  const copilot = fakeBackend('copilot', {}, [row('k1'), row('k2-by-hand')])
  const { lastFrame } = render(React.createElement(App, { ...deps, onAction: vi.fn(), backends: { opencode: opencodeStub(deps), copilot } }))
  await waitFor(() => lastFrame().includes('tidy the docs') && lastFrame().includes('k2-by-hand'))
})
