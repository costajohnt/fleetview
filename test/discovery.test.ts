// #260: discovery is a plain controller with a subscribable snapshot, so its state (the seeded and
// known sets the ghost rows read, the offline set, the projects) notifies on change instead of
// living in refs App only happens to read on some other re-render.
import { test, expect, vi } from 'vitest'
import { createDiscovery } from '../src/use-discovery.ts'
import { createStore } from '../src/session-store.ts'
import { listIn, tick, waitFor } from './helpers.ts'

const project = { id: 'a-1', worktree: '/x/alpha', vcs: 'git', time: { created: 1, updated: 1000 } }

const options = (over: Record<string, unknown> = {}) => {
  const conns: { stop: ReturnType<typeof vi.fn> }[] = []
  const opts: any = {
    serverReady: false,
    client: {
      listProjects: vi.fn(async () => [project]),
      listSessions: vi.fn(async () => []),
      sessionStatus: vi.fn(async () => ({})),
      listPermissions: vi.fn(async () => []),
      listQuestions: vi.fn(async () => []),
    },
    store: createStore(),
    server: { host: '127.0.0.1', port: 4900 },
    connectEventsImpl: vi.fn(() => {
      const conn = { stop: vi.fn(), done: Promise.resolve() }
      conns.push(conn)
      return conn
    }),
    onAction: vi.fn(),
    exit: vi.fn(),
    projectPollMs: 20,
    prPollMs: 60_000,
    resyncMs: 60_000,
    initialBackend: 'opencode',
    backendRegistry: { opencode: {} },
    fetchPullRequestsImpl: vi.fn(async () => ({ prs: [], reason: null })),
    branchOfImpl: async () => null,
    roster: () => ({ groupBy: 'state', sessions: [] }),
    replaceRoster: vi.fn(),
    onSessionDeleted: vi.fn(),
    ...over,
  }
  return { opts, conns }
}

test('streamProject publishes the known and seeded sets as new snapshots, and streams once', async () => {
  const { opts, conns } = options()
  const d = createDiscovery(opts)
  const before = d.snapshot()
  const notified = vi.fn()
  d.subscribe(notified)
  await d.streamProject('/x/new')
  const after = d.snapshot()
  expect(after.knownWorktrees.has('/x/new')).toBe(true)
  expect(after.seededProjectKeys.has('/x/new')).toBe(true)
  // Never mutated in place: a reader holding the old snapshot sees the old sets.
  expect(before.knownWorktrees.has('/x/new')).toBe(false)
  expect(notified).toHaveBeenCalled()
  await d.streamProject('/x/new')
  expect(opts.connectEventsImpl).toHaveBeenCalledTimes(1)
  d.stop()
  expect(conns[0].stop).toHaveBeenCalled()
})

test('setOffline and noteSeeded notify only when they change something', () => {
  const d = createDiscovery(options().opts)
  const notified = vi.fn()
  const unsubscribe = d.subscribe(notified)
  d.setOffline('/x/alpha', false)
  expect(notified).not.toHaveBeenCalled()
  d.setOffline('/x/alpha', true)
  d.setOffline('/x/alpha', true)
  expect(notified).toHaveBeenCalledTimes(1)
  expect(d.snapshot().offlineProjects.has('/x/alpha')).toBe(true)
  d.noteSeeded('/x/alpha')
  d.noteSeeded('/x/alpha')
  expect(notified).toHaveBeenCalledTimes(2)
  unsubscribe()
  d.setOffline('/x/alpha', false)
  expect(notified).toHaveBeenCalledTimes(2)
})

test('the poll fills the snapshot, then an idle tick notifies nobody', async () => {
  const { opts } = options({ serverReady: true })
  const d = createDiscovery(opts)
  const notified = vi.fn()
  d.subscribe(notified)
  d.start()
  await waitFor(() => d.snapshot().listed && d.snapshot().seededProjectKeys.has('/x/alpha'))
  const snap = d.snapshot()
  expect(snap.projectsListed).toBe(true)
  expect(snap.projects.map((p) => p.worktree)).toEqual(['/x/alpha'])
  expect(snap.serverDown).toBeNull()
  await waitFor(() => opts.client.listProjects.mock.calls.length >= 3)
  await tick()
  const settled = notified.mock.calls.length
  const calls = opts.client.listProjects.mock.calls.length
  await waitFor(() => opts.client.listProjects.mock.calls.length >= calls + 2)
  expect(notified).toHaveBeenCalledTimes(settled)
  d.stop()
})

// A process backend that lists nothing unless told to.
const fakeClaude = (list: (dir: string) => unknown = () => []) => ({
  name: 'claude',
  listSessionsIn: vi.fn(listIn(list)),
  events: vi.fn(() => ({ done: Promise.resolve(), stop: vi.fn() })),
  normaliseSessions: (rows: any) => rows ?? [],
  createNormaliser: () => () => [],
})

// #343, and the rule the #43 ghost check rests on: a completed listProjects is evidence that a
// member's worktree is gone, so the member's own directory has to be listed first.
test('each tick lists projects and member worktrees in one call, before listProjects', async () => {
  const claude = fakeClaude()
  const sessions = [{ worktree: '/x/wt', id: 'c1', backend: 'claude' }, { worktree: '/x/other', id: 's1' }]
  const { opts } = options({
    serverReady: true,
    backendRegistry: { opencode: {}, claude },
    roster: () => ({ groupBy: 'state', sessions }),
  })
  const order: string[] = []
  opts.client.listProjects.mockImplementation(async () => (order.push('projects'), [project]))
  const list = claude.listSessionsIn.getMockImplementation()!
  claude.listSessionsIn.mockImplementation(async (dirs) => (order.push(dirs.join()), list(dirs)))
  const d = createDiscovery(opts)
  d.start()
  await waitFor(() => opts.client.listProjects.mock.calls.length >= 3)
  d.stop()
  // The first round finds /x/alpha, so it alone takes a second call.
  expect(order.slice(0, 7)).toEqual(['/x/wt', 'projects', '/x/alpha', '/x/alpha,/x/wt', 'projects', '/x/alpha,/x/wt', 'projects'])
})

// #340: a member is judged by its own backend's listing of its directory, so one that joins a
// directory already listed must wait for the next listing rather than be judged on the last.
test('a member another process adds is unjudged until its backend lists the directory again', async () => {
  let live: any[] = []
  const claude = fakeClaude(() => live)
  let disk: any = null
  const persistRoster = Object.assign(vi.fn(), { reload: () => disk })
  let current: any = { groupBy: 'state', sessions: [] }
  const { opts } = options({ serverReady: true, initialBackend: 'claude', backendRegistry: { opencode: {}, claude }, persistRoster, roster: () => current })
  const atHandover: boolean[] = []
  opts.replaceRoster = vi.fn((next: any) => {
    current = next
    disk = null
    atHandover.push(d.snapshot().processListed.has('claude:/x/alpha'))
  })
  const d = createDiscovery(opts)
  d.start()
  await waitFor(() => d.snapshot().processListed.has('claude:/x/alpha'))
  live = [{ id: 'c1', title: 'live' }]
  disk = { groupBy: 'state', collapsed: [], sessions: [{ worktree: '/x/alpha', id: 'c1', backend: 'claude' }, { worktree: '/x/alpha', id: 'dead', backend: 'claude' }] }
  await waitFor(() => atHandover.length > 0)
  await waitFor(() => d.snapshot().processListed.has('claude:/x/alpha'))
  d.stop()
  expect(atHandover).toEqual([false])
  expect(opts.store.get('/x/alpha', 'c1')?.origin).toBe('claude')
  expect(opts.store.get('/x/alpha', 'dead')).toBe(undefined) // no blank row standing in for it
})

// A process backend's events make records, and a record is not restored from seen.json.
test.each(['listing', 'listing and events', 'listing and a replayed run'])('a stop remembered in seen.json is restored on a claude row known from its %s', async (source) => {
  const claude: any = fakeClaude(() => [{ id: 'c1', title: 'x', time: { updated: 5 } }])
  const status = (type: string) => ({ type: 'session.status', properties: { sessionID: 'c1', status: { type } } })
  const aborted = { type: 'session.error', properties: { sessionID: 'c1', error: { name: 'MessageAbortedError' } } }
  claude.createNormaliser = () => () => (source.endsWith('run') ? [status('busy'), status('idle'), aborted] : [status('idle')])
  claude.events = vi.fn(({ directory }: any, { onEvent }: any) => {
    if (source !== 'listing') onEvent(directory, {})
    return { done: Promise.resolve(), stop: vi.fn() }
  })
  const seen = { '/x/alpha:c1': { updated: 9, hasRun: true, stopped: true, origin: 'claude' } }
  const { opts } = options({ serverReady: true, projectPollMs: 60_000, seen, initialBackend: 'claude', backendRegistry: { claude }, cwd: '/x/alpha' })
  const d = createDiscovery(opts)
  d.start()
  await waitFor(() => opts.store.get('/x/alpha', 'c1'))
  d.stop()
  expect(opts.store.get('/x/alpha', 'c1')).toMatchObject({ status: 'stopped', updatedAt: 5 })
})

// Without opencode its members have no rows, and each worktree of theirs cost a gh call per round.
test('without opencode, pull requests are asked only for cwd and claude members still on the roster', async () => {
  const claude = fakeClaude()
  const open = Array.from({ length: 40 }, (_, i) => ({ worktree: `/oc/${i}`, id: `s${i}` }))
  let sessions: any[] = [...open, { worktree: '/x/gone', id: 'c2', backend: 'claude' }]
  const rounds: string[][] = []
  const fetchPullRequestsImpl = vi.fn(async (dir: string) => {
    if (dir === '/x/alpha') rounds.push([])
    rounds.at(-1)!.push(dir)
    return { prs: [], reason: null }
  })
  const { opts } = options({ serverReady: true, initialBackend: 'claude', backendRegistry: { claude }, cwd: '/x/alpha', prPollMs: 0, roster: () => ({ groupBy: 'state', sessions }), fetchPullRequestsImpl })
  const d = createDiscovery(opts)
  d.start()
  await waitFor(() => rounds.length > 1)
  expect(rounds[0]).toEqual(['/x/alpha', '/x/gone'])
  sessions = open
  const before = rounds.length
  await waitFor(() => rounds.length > before + 2)
  d.stop()
  expect(rounds.at(-2)).toEqual(['/x/alpha'])
})

// #344: one git read per directory, on the render thread's timer: never all at once, and none lost.
test('a pull-request refresh runs gh and git a few at a time', async () => {
  const dirs = Array.from({ length: 30 }, (_, i) => `/x/p${i}`)
  const counted = <T>(answer: (dir: string) => T) => {
    let running = 0
    const probe = {
      peak: 0,
      run: async (dir: string) => {
        probe.peak = Math.max(probe.peak, ++running)
        await tick()
        running--
        return answer(dir)
      },
    }
    return probe
  }
  const git = counted((dir) => `b${dir}`)
  const gh = counted((dir) => ({ prs: [], reason: dir }))
  const { opts } = options({ serverReady: true, projectPollMs: 60_000, branchOfImpl: git.run, fetchPullRequestsImpl: gh.run })
  opts.client.listProjects.mockImplementation(async () => dirs.map((worktree) => ({ id: worktree, worktree })))
  const d = createDiscovery(opts)
  d.start()
  await waitFor(() => d.snapshot().pullRequests.branches.size > 0)
  d.stop()
  expect([...d.snapshot().pullRequests.branches]).toEqual(dirs.map((dir) => [dir, `b${dir}`]))
  expect([...d.snapshot().pullRequests.reasons]).toEqual(dirs.map((dir) => [dir, dir]))
  expect([gh.peak, git.peak]).toEqual([8, 8])
})

test('a stopped discovery starts no further gh calls', async () => {
  const dirs = Array.from({ length: 30 }, (_, i) => `/x/p${i}`)
  let release = () => {}
  const gate = new Promise<void>((r) => (release = r))
  const fetchPullRequestsImpl = vi.fn(async () => (await gate, { prs: [], reason: null }))
  const { opts } = options({ serverReady: true, projectPollMs: 60_000, fetchPullRequestsImpl })
  opts.client.listProjects.mockImplementation(async () => dirs.map((worktree) => ({ id: worktree, worktree })))
  const d = createDiscovery(opts)
  d.start()
  await waitFor(() => fetchPullRequestsImpl.mock.calls.length === 8)
  d.stop()
  release()
  await tick()
  expect(fetchPullRequestsImpl).toHaveBeenCalledTimes(8)
})

test('activateBackend lists the new backend in the directory the dispatch just made', async () => {
  const backend = fakeClaude()
  const d = createDiscovery(options({ backendRegistry: { claude: backend }, initialBackend: 'claude' }).opts)
  await d.activateBackend('claude', '/x/made')
  expect(backend.listSessionsIn).toHaveBeenCalledWith(['/x/made'])
  d.stop()
})
