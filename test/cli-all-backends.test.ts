import { test, expect, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listSessions, runAdd, runAnswer, runAttach, runLogs, runRm, runStatus, runStop, runWatch } from '../src/commands.ts'
import { withFileLockIfFree } from '../src/paths.ts'
import { loadSeen } from '../src/seen-store.ts'
import { createClaudeBackend } from '../src/backends/claude/index.ts'
import { encodeProjectDir } from '../src/backends/claude/projects.ts'
import { createLocalWorktree } from '../src/worktree.ts'
import { OPENCODE_MISSING } from '../src/backends/opencode/server-manager.ts'
import { noteOpencodeApi } from '../src/backends/opencode/client.ts'
import { listIn, SERVER_FILE } from './helpers.ts'

// M10: the shell commands see every backend, not only opencode. claude is the real adapter over a
// fake ~/.claude (so discovery is the same code the roster runs); opencode is a fake client.
const CLAUDE_ID = 'c1a0de00-0000-4000-8000-000000000001'
const server = { host: '127.0.0.1', port: 4900 }
// What the real ensureServer's probe records; the fake one below probes nothing.
noteOpencodeApi('http://127.0.0.1:4900', 1)

function setup({ opencodeUp = true, opencodeSessions = [{ id: 'ses_open1', title: 'opencode work', time: { created: 1, updated: 3000 } }] as any[], beta = '/x/beta' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'fleetview-all-home-'))
  const runDir = mkdtempSync(join(tmpdir(), 'fleetview-all-runs-'))
  const rosterFile = join(mkdtempSync(join(tmpdir(), 'fleetview-all-roster-')), 'roster.json')
  // /x/beta is known only from the roster, which is how a claude-only directory is found.
  writeFileSync(rosterFile, JSON.stringify({ groupBy: 'state', collapsed: [], sessions: [{ worktree: beta, id: CLAUDE_ID, addedAt: 1, backend: 'claude' }] }))
  const transcriptDir = join(home, '.claude', 'projects', encodeProjectDir(beta))
  mkdirSync(transcriptDir, { recursive: true })
  writeFileSync(
    join(transcriptDir, `${CLAUDE_ID}.jsonl`),
    `${JSON.stringify({ type: 'user', cwd: beta, sessionId: CLAUDE_ID, timestamp: '2026-10-01T00:00:00Z', message: { role: 'user', content: 'fix the flaky test' } })}\n`,
  )
  const killImpl = vi.fn()
  const claude = createClaudeBackend({ home, runDir, killImpl, psImpl: () => ({ startedAt: 0, command: `claude --resume ${CLAUDE_ID}` }) })
  const client = {
    listProjects: vi.fn(() => Promise.resolve([{ id: 'a', worktree: '/x/alpha' }])),
    listSessions: vi.fn((dir: string) => Promise.resolve(dir === '/x/alpha' ? opencodeSessions : [])),
    sessionStatus: vi.fn(() => Promise.resolve({ ses_open1: { type: 'busy' } })),
    listPermissions: vi.fn(() => Promise.resolve([])),
    listQuestions: vi.fn(() => Promise.resolve([])),
    abortSession: vi.fn(() => Promise.resolve(true)),
    deleteSession: vi.fn(() => Promise.resolve(true)),
    listMessages: vi.fn(() => Promise.resolve([])),
  }
  const out: string[] = []
  const errs: string[] = []
  const codes: number[] = []
  const ensureServer = vi.fn(() => Promise.resolve(opencodeUp ? { ok: true, server } : { ok: false, server, reason: OPENCODE_MISSING }))
  const deps = {
    ensureServer,
    serverFile: '/tmp/does-not-exist-server.json',
    createClient: () => client as any,
    backends: { claude },
    rosterFile,
    log: (m: string) => out.push(m),
    error: (m: string) => errs.push(m),
    setExitCode: (c: number) => codes.push(c),
  }
  const lsDeps = {
    createClient: deps.createClient,
    loadSeenImpl: () => ({}),
    seenFile: () => '/tmp/does-not-exist-seen.json',
    rosterFile: () => rosterFile,
    backends: deps.backends,
    log: deps.log,
    error: deps.error,
    setExitCode: deps.setExitCode,
  }
  return { client, claude, killImpl, runDir, rosterFile, out, errs, codes, deps, lsDeps, ensureServer, transcriptDir }
}

test('--json lists every backend, each row naming its backend', async () => {
  const h = setup()
  await listSessions({ command: 'ls', json: true, all: true }, h.ensureServer, SERVER_FILE, h.lsDeps)
  const rows = JSON.parse(h.out.join('\n'))
  expect(rows.map((r: any) => [r.id, r.backend])).toEqual([
    ['ses_open1', 'opencode'],
    [CLAUDE_ID, 'claude'],
  ])
  expect(rows[1]).toMatchObject({ name: 'fix the flaky test', cwd: '/x/beta', kind: 'background' })
  expect(h.errs).toEqual([])
})

// #186: on 2.x one active-map answer serves every project, cut with the listing ls just made.
test('ls asks a server-wide status snapshot once instead of each project\'s status', async () => {
  const h = setup()
  const statusOf = vi.fn(() => Promise.resolve({ ses_open1: { type: 'busy' } } as any))
  ;(h.client as any).statusSnapshot = vi.fn(() => Promise.resolve(statusOf))
  await listSessions({ command: 'ls', json: true, all: true }, h.ensureServer, SERVER_FILE, h.lsDeps)
  expect(h.client.sessionStatus).not.toHaveBeenCalled()
  expect(statusOf).toHaveBeenCalledWith('/x/alpha', expect.arrayContaining([expect.objectContaining({ id: 'ses_open1' })]))
  expect(JSON.parse(h.out.join('\n')).find((r: any) => r.id === 'ses_open1')).toMatchObject({ state: 'working' })
})

test('without opencode, --json still lists claude sessions and says why on stderr only', async () => {
  const h = setup({ opencodeUp: false })
  await listSessions({ command: 'ls', json: true, all: true }, h.ensureServer, SERVER_FILE, h.lsDeps)
  expect(JSON.parse(h.out.join('\n')).map((r: any) => r.id)).toEqual([CLAUDE_ID])
  expect(h.errs).toEqual(['fleetview: opencode is not installed; showing claude sessions only'])
  expect(h.codes).toEqual([])
  expect(h.client.listProjects).not.toHaveBeenCalled()
})

test('with no other backend, opencode missing is still an error', async () => {
  const h = setup({ opencodeUp: false })
  await listSessions({ command: 'ls', json: true }, h.ensureServer, SERVER_FILE, { ...h.lsDeps, backends: {} })
  expect(h.errs).toEqual([OPENCODE_MISSING])
  expect(h.codes).toEqual([1])
  expect(h.out).toEqual([])
})

// #187 characterization: a process backend's session known only from its events (not yet in its
// listing) is still that backend's row, because the event stream tags it before the store sees it.
test('--json names the backend of a session that only its event stream has reported', async () => {
  const h = setup()
  const events = vi.fn((target: { directory: string }, handlers: any) => {
    if (target.directory === '/x/beta') handlers.onEvent(target.directory, { raw: true })
    return { done: Promise.resolve(), stop: () => {} }
  })
  const fake = {
    ...h.claude,
    events,
    createNormaliser: () => () => [{ type: 'session.status' as const, properties: { sessionID: 'evt-only', status: { type: 'busy' as const } } }],
    listSessionsIn: listIn(() => []),
  }
  await listSessions({ command: 'ls', json: true, all: true }, h.ensureServer, SERVER_FILE, { ...h.lsDeps, backends: { claude: fake } })
  const row = JSON.parse(h.out.join('\n')).find((r: any) => r.id === 'evt-only')
  expect(row).toMatchObject({ backend: 'claude' })
})

// A run fleetview dispatched: meta plus a captured stream that has started and not finished.
const startRun = (runDir: string) => {
  writeFileSync(join(runDir, `${CLAUDE_ID}.json`), JSON.stringify({ id: CLAUDE_ID, directory: '/x/beta', pid: 4242, startedAt: 1 }))
  writeFileSync(join(runDir, `${CLAUDE_ID}.jsonl`), `${JSON.stringify({ type: 'system', subtype: 'init', cwd: '/x/beta', session_id: CLAUDE_ID })}\n`)
}

test('a running claude session reads working in ls, through the same event fold the roster uses', async () => {
  const h = setup({ opencodeUp: false })
  startRun(h.runDir)
  await listSessions({ command: 'ls', json: true }, h.ensureServer, SERVER_FILE, h.lsDeps)
  expect(JSON.parse(h.out.join('\n'))).toMatchObject([{ id: CLAUDE_ID, backend: 'claude', state: 'working' }])
})

test('status counts claude sessions too', async () => {
  const h = setup({ opencodeUp: false })
  startRun(h.runDir)
  await runStatus({ command: 'status' }, { ...h.deps, loadSeenImpl: () => ({}), seenFile: () => '/tmp/does-not-exist-seen.json' })
  expect(h.out).toEqual(['0 awaiting input · 1 working · 0 completed'])
})

test('an id prefix matching sessions on two backends lists both and acts on neither', async () => {
  // An opencode id sharing the claude session's first characters.
  const h = setup({ opencodeSessions: [{ id: 'c1a0de00-other', title: 'x', time: { created: 1, updated: 1 } }] })
  await runStop({ command: 'stop', id: 'c1a0de00' }, h.deps)
  expect(h.errs).toEqual([
    ['c1a0de00 matches 2 sessions — use more of the id:', '  c1a0de00-other  /x/alpha', `  ${CLAUDE_ID}  /x/beta  (claude)`].join('\n'),
  ])
  expect(h.codes).toEqual([1])
  expect(h.client.abortSession).not.toHaveBeenCalled()
  expect(h.killImpl).not.toHaveBeenCalled()
})

test('an opencode id still resolves to opencode with claude in the mix', async () => {
  const h = setup()
  await runStop({ command: 'stop', id: 'ses_open' }, h.deps)
  expect(h.client.abortSession).toHaveBeenCalledWith('ses_open1', '/x/alpha')
  expect(h.out).toEqual(['stopped ses_open1'])
})

// #176: the CLI stop records the stop where the TUI's ^x does, so `ls` reads it as stopped.
test('stop on a running opencode session records it as stopped for ls', async () => {
  const h = setup()
  const seenFile = join(mkdtempSync(join(tmpdir(), 'fleetview-all-seen-')), 'seen.json')
  let locked = false
  const loadSeenImpl = (file: string) => {
    locked = !withFileLockIfFree(file, () => {}) // read and written under the lock the TUI's own save takes
    return loadSeen(file)
  }
  await runStop({ command: 'stop', id: 'ses_open1' }, { ...h.deps, seenFile: () => seenFile, loadSeenImpl })
  expect(locked).toBe(true)
  expect(h.out).toEqual(['stopped ses_open1'])
  expect(JSON.parse(readFileSync(seenFile, 'utf8'))['/x/alpha:ses_open1']).toMatchObject({ hasRun: true, stopped: true })
  h.client.sessionStatus = vi.fn(() => Promise.resolve({} as any)) // what the server says once the abort lands
  // ...and the interrupted turn's abort error bumps time.updated just after the abort returned.
  h.client.listSessions = vi.fn((dir: string) => Promise.resolve(dir === '/x/alpha' ? [{ id: 'ses_open1', title: 'opencode work', time: { created: 1, updated: Date.now() + 50 } }] : []))
  await listSessions({ command: 'ls', json: true, all: true }, h.ensureServer, SERVER_FILE, { ...h.lsDeps, seenFile: () => seenFile, loadSeenImpl: undefined as any })
  expect(JSON.parse(h.out.slice(1).join('\n')).find((r: any) => r.id === 'ses_open1').state).toBe('stopped')
})

test('stop on an opencode session with no run open does not relabel its result as stopped', async () => {
  const h = setup()
  h.client.sessionStatus = vi.fn(() => Promise.resolve({} as any))
  const seenFile = join(mkdtempSync(join(tmpdir(), 'fleetview-all-seen-')), 'seen.json')
  await runStop({ command: 'stop', id: 'ses_open1' }, { ...h.deps, seenFile: () => seenFile })
  expect(h.client.abortSession).toHaveBeenCalled()
  expect(h.out).toEqual(['nothing running to stop on ses_open1'])
  expect(() => readFileSync(seenFile, 'utf8')).toThrow() // nothing written
})

test('stop says so when it could not read the status first or could not record the stop', async () => {
  const unread = setup()
  unread.client.sessionStatus = vi.fn(() => Promise.reject(new Error('503')))
  const saveSeenImpl = vi.fn()
  await runStop({ command: 'stop', id: 'ses_open1' }, { ...unread.deps, saveSeenImpl })
  expect(unread.out).toEqual(['stopped ses_open1'])
  expect(unread.errs[0]).toMatch(/couldn't read ses_open1's status/)
  expect(saveSeenImpl).not.toHaveBeenCalled()

  const unwritable = setup()
  await runStop({ command: 'stop', id: 'ses_open1' }, { ...unwritable.deps, loadSeenImpl: () => ({}), saveSeenImpl: () => { throw new Error('EROFS') } })
  expect(unwritable.out).toEqual(['stopped ses_open1'])
  expect(unwritable.errs[0]).toMatch(/couldn't record the stop .*EROFS/)
  expect(unwritable.codes).toEqual([1])
})

test('stop reports an abort the server refused instead of throwing', async () => {
  const h = setup()
  h.client.abortSession = vi.fn(() => Promise.reject(new Error('POST /session/ses_open1/abort → 500: boom')))
  await runStop({ command: 'stop', id: 'ses_open1' }, h.deps)
  expect(h.errs).toEqual(["couldn't stop ses_open1: POST /session/ses_open1/abort → 500: boom"])
  expect(h.codes).toEqual([1])
})

test('stop on a claude session signals its run through the claude adapter', async () => {
  const h = setup({ opencodeUp: false })
  startRun(h.runDir)
  const saveSeenImpl = vi.fn()
  await runStop({ command: 'stop', id: CLAUDE_ID.slice(0, 8) }, { ...h.deps, saveSeenImpl })
  // Owned by claude, so an opencode-only roster does not prune the stop (#354).
  expect(saveSeenImpl.mock.calls[0][1][`/x/beta:${CLAUDE_ID}`]).toMatchObject({ stopped: true, origin: 'claude' })
  expect(h.killImpl).toHaveBeenCalledWith(-4242, 'SIGTERM')
  expect(h.out).toEqual([`stopped ${CLAUDE_ID}`])
})

// `ls` builds a fresh store, so the stop has to come back from seen.json through claude's real events.
test('ls shows a claude session stopped earlier as stopped, not done', async () => {
  const h = setup({ opencodeUp: false })
  const seen = { [`/x/beta:${CLAUDE_ID}`]: { updated: Date.now() + 60_000, hasRun: true, stopped: true, origin: 'claude' } }
  await listSessions({ command: 'ls', json: true, all: true }, h.ensureServer, SERVER_FILE, { ...h.lsDeps, loadSeenImpl: () => seen })
  expect(JSON.parse(h.out.join('\n'))[0]).toMatchObject({ id: CLAUDE_ID, state: 'stopped' })
})

test('stop on a claude session with nothing running says so rather than "stopped"', async () => {
  const h = setup({ opencodeUp: false })
  await runStop({ command: 'stop', id: CLAUDE_ID }, h.deps)
  expect(h.killImpl).not.toHaveBeenCalled()
  expect(h.out).toEqual([`nothing running to stop on ${CLAUDE_ID}`])
})

test('rm on a claude session refuses, because claude cannot delete one, and leaves the roster alone', async () => {
  const h = setup()
  const before = readFileSync(h.rosterFile, 'utf8')
  await runRm({ command: 'rm', id: CLAUDE_ID }, h.deps)
  expect(h.errs).toEqual([`claude cannot delete a session (its CLI has no way to); fleetview stop ${CLAUDE_ID} ends a running one`])
  expect(h.codes).toEqual([1])
  expect(h.client.deleteSession).not.toHaveBeenCalled()
  expect(readFileSync(h.rosterFile, 'utf8')).toBe(before)
})

// A claude dispatch fleetview isolated in a local worktree: rm forgets the row and takes the worktree
// with it, under the same guards as ^x^x.
function localWorktreeRoster(h: ReturnType<typeof setup>, extra: object[] = [], beta = '/x/beta') {
  writeFileSync(
    h.rosterFile,
    JSON.stringify({ groupBy: 'state', collapsed: [], sessions: [{ worktree: beta, id: CLAUDE_ID, addedAt: 1, backend: 'claude', repo: '/x/repo' }, ...extra] }),
  )
}

test('rm on a claude session in a local worktree forgets it and removes a clean worktree', async () => {
  const h = setup()
  localWorktreeRoster(h)
  const removeLocalWorktreeImpl = vi.fn()
  const worktreeSafetyImpl = vi.fn(() => ({ removable: true, reason: null }))
  await runRm({ command: 'rm', id: CLAUDE_ID }, { ...h.deps, isLocalWorktreeImpl: () => true, removeLocalWorktreeImpl, worktreeSafetyImpl })
  expect(worktreeSafetyImpl).toHaveBeenCalledWith('/x/beta', '/x/repo')
  expect(removeLocalWorktreeImpl).toHaveBeenCalledWith('/x/beta', '/x/repo')
  expect(h.out).toEqual([`removed ${CLAUDE_ID} and its worktree`])
  expect(h.codes).toEqual([])
  expect(JSON.parse(readFileSync(h.rosterFile, 'utf8')).sessions).toEqual([])
})

test('rm on a claude session in a local worktree keeps a worktree with work in it', async () => {
  const h = setup()
  localWorktreeRoster(h)
  const removeLocalWorktreeImpl = vi.fn()
  await runRm(
    { command: 'rm', id: CLAUDE_ID },
    { ...h.deps, isLocalWorktreeImpl: () => true, removeLocalWorktreeImpl, worktreeSafetyImpl: () => ({ removable: false, reason: 'uncommitted changes' }) },
  )
  expect(removeLocalWorktreeImpl).not.toHaveBeenCalled()
  expect(h.out).toEqual([`removed ${CLAUDE_ID} — kept its worktree (uncommitted changes): /x/beta`])
})

// The path includes the repository's directory name, which whoever made the repository chose.
test('rm on a claude session strips control characters from the worktree path it prints', async () => {
  const beta = '/x/\x1b]8;;http:evil\x07beta'
  const h = setup({ beta })
  localWorktreeRoster(h, [], beta)
  await runRm({ command: 'rm', id: CLAUDE_ID }, { ...h.deps, isLocalWorktreeImpl: () => true, worktreeSafetyImpl: () => ({ removable: false, reason: 'uncommitted changes' }) })
  expect(h.out).toEqual([`removed ${CLAUDE_ID} — kept its worktree (uncommitted changes): /x/]8;;http:evilbeta`])
})

test('rm on a claude session in a local worktree keeps it while another session uses it', async () => {
  const h = setup()
  localWorktreeRoster(h, [{ worktree: '/x/beta', id: 'c1a0de00-0000-4000-8000-000000000002', addedAt: 2, backend: 'claude', repo: '/x/repo' }])
  const removeLocalWorktreeImpl = vi.fn()
  await runRm({ command: 'rm', id: CLAUDE_ID }, { ...h.deps, isLocalWorktreeImpl: () => true, removeLocalWorktreeImpl, worktreeSafetyImpl: () => ({ removable: true, reason: null }) })
  expect(removeLocalWorktreeImpl).not.toHaveBeenCalled()
  expect(h.out).toEqual([`removed ${CLAUDE_ID} — kept its worktree (1 other session still uses it): /x/beta`])
})

test('attach on a claude session runs claude --resume in its directory without the server password', async () => {
  const h = setup({ opencodeUp: false })
  const spawnSyncImpl = vi.fn(() => ({}) as any)
  vi.stubEnv('OPENCODE_SERVER_PASSWORD', 'secret-for-test')
  try {
    await runAttach({ command: 'attach', id: CLAUDE_ID }, { ...h.deps, spawnSyncImpl })
  } finally {
    vi.unstubAllEnvs()
  }
  const [command, argv, options] = spawnSyncImpl.mock.calls[0] as any
  expect([command, ...argv]).toEqual(['claude', '--resume', CLAUDE_ID])
  expect(options.cwd).toBe('/x/beta')
  expect(options.env.OPENCODE_SERVER_PASSWORD).toBe(undefined)
})

// H1 (audit 2026-11-07): the recorded headless run is alive (setup's psImpl says so), so a second
// interactive --resume would be a second writer on the session.
test('attach on a claude session refuses while its headless run is still working', async () => {
  const h = setup({ opencodeUp: false })
  writeFileSync(join(h.runDir, `${CLAUDE_ID}.json`), JSON.stringify({ id: CLAUDE_ID, directory: '/x/beta', pid: 4242, startedAt: 1 }))
  const spawnSyncImpl = vi.fn(() => ({}) as any)
  await runAttach({ command: 'attach', id: CLAUDE_ID }, { ...h.deps, spawnSyncImpl })
  expect(spawnSyncImpl).not.toHaveBeenCalled()
  expect(h.errs.at(-1)).toMatch(/still working/)
  expect(h.codes).toEqual([1])
})

// #233: the claude transcript is read through the adapter's listMessages, labelled as claude's.
test('logs on a claude session prints its transcript', async () => {
  const h = setup()
  appendFileSync(
    join(h.transcriptDir, `${CLAUDE_ID}.jsonl`),
    `${JSON.stringify({ type: 'assistant', cwd: '/x/beta', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'fixed it' }] } })}\n`,
  )
  await runLogs({ command: 'logs', id: CLAUDE_ID }, h.deps)
  expect(h.out).toEqual(['you: fix the flaky test', 'claude: fixed it'])
  expect(h.errs).toEqual([])
  expect(h.codes).toEqual([])
})

// #235: the id is handed to the backend's listing, so claude can read the one transcript it names
// rather than every transcript in every directory it looks in.
test('resolving an id hands it to each backend listing as a prefix', async () => {
  const h = setup()
  const listSessionsIn = vi.fn(h.claude.listSessionsIn)
  await runLogs({ command: 'logs', id: CLAUDE_ID.slice(0, 8) }, { ...h.deps, backends: { claude: { ...h.claude, listSessionsIn } } })
  expect(listSessionsIn.mock.calls.length).toBeGreaterThan(0)
  expect(listSessionsIn.mock.calls.every((c) => c[1] === CLAUDE_ID.slice(0, 8))).toBe(true)
  expect(h.out).toEqual(['you: fix the flaky test'])
})

test('logs on a session whose backend has no transcript reader points at attach', async () => {
  const h = setup()
  await runLogs({ command: 'logs', id: CLAUDE_ID }, { ...h.deps, backends: { claude: { ...h.claude, listMessages: undefined } } })
  expect(h.errs).toEqual([`claude sessions have no transcript fleetview can read; fleetview attach ${CLAUDE_ID} to read it`])
  expect(h.codes).toEqual([1])
})

// #179: opencode logs and attach report failure through the exit status.
test('logs on an opencode session exits 1 when the transcript cannot be read', async () => {
  const h = setup()
  h.client.listMessages = vi.fn(() => Promise.reject(new Error('GET /session/ses_open1/message → 500')))
  await runLogs({ command: 'logs', id: 'ses_open1' }, h.deps)
  expect(h.errs).toEqual(['couldn\'t read messages for ses_open1: GET /session/ses_open1/message → 500'])
  expect(h.codes).toEqual([1])
  expect(h.out).toEqual([])
})

test('logs on an opencode session prints the transcript and exits 0', async () => {
  const h = setup()
  h.client.listMessages = vi.fn(() => Promise.resolve([{ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'all green' }] }] as any))
  await runLogs({ command: 'logs', id: 'ses_open1' }, h.deps)
  expect(h.out).toEqual(['opencode: all green'])
  expect(h.codes).toEqual([])
})

test('attach on an opencode session passes the child exit status through', async () => {
  for (const [result, codes] of [[{ status: 0, signal: null }, []], [{ status: 1, signal: null }, [1]], [{ status: null, signal: 'SIGKILL' }, [1]]] as const) {
    const h = setup()
    const spawnSyncImpl = vi.fn(() => result as any)
    await runAttach({ command: 'attach', id: 'ses_open1' }, { ...h.deps, spawnSyncImpl })
    expect(spawnSyncImpl).toHaveBeenCalled()
    expect(h.codes).toEqual(codes)
  }
})

// #176 addendum: a turn the user stopped reads as stopped in logs, not as an error (1.x and 2.x names).
test('logs shows a user abort as stopped rather than an error', async () => {
  const h = setup()
  h.client.listMessages = vi.fn(() =>
    Promise.resolve([
      { info: { role: 'assistant', error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } }, parts: [] },
      { info: { role: 'assistant', error: { name: 'aborted', data: { message: 'Step interrupted' } } }, parts: [] },
      { info: { role: 'assistant', error: { name: 'APIError', data: { message: 'overloaded' } } }, parts: [] },
    ] as any),
  )
  await runLogs({ command: 'logs', id: 'ses_open1' }, h.deps)
  expect(h.out).toEqual(['stopped', 'stopped', 'error: APIError: overloaded'])
})

// #263: add, answer and watch resolve ids through the same all-backend lookup as attach/logs/stop/rm.
test('add adopts a claude session, recording its backend', async () => {
  const h = setup({ opencodeUp: false })
  writeFileSync(h.rosterFile, JSON.stringify({ groupBy: 'state', collapsed: [], sessions: [] }))
  await runAdd({ command: 'add', id: CLAUDE_ID.slice(0, 8), cwd: '/x/beta' }, h.deps)
  expect(h.out).toEqual([`added ${CLAUDE_ID}`])
  expect(JSON.parse(readFileSync(h.rosterFile, 'utf8')).sessions).toEqual([
    expect.objectContaining({ worktree: '/x/beta', id: CLAUDE_ID, backend: 'claude' }),
  ])
})

// #340: opencode never lists a worktree fleetview made, so the membership has to name its repository,
// or the row has no group and `fleetview rm` keeps the worktree.
test('add of a claude session in a fleetview-made worktree records the repository', async () => {
  const h = setup({ opencodeUp: false })
  writeFileSync(h.rosterFile, JSON.stringify({ groupBy: 'state', collapsed: [], sessions: [] }))
  vi.stubEnv('XDG_DATA_HOME', realpathSync(mkdtempSync(join(tmpdir(), 'fleetview-all-data-'))))
  try {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'fleetview-all-repo-')))
    const g = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' })
    g('init', '-q', '-b', 'main')
    g('commit', '-q', '--allow-empty', '-m', 'init')
    const wt = createLocalWorktree(repo, 'fix it')
    const claude = { ...h.claude, listSessionsIn: listIn((dir) => (dir === wt ? [{ id: 'wt-session' }] : [])) }
    await runAdd({ command: 'add', id: 'wt-session', cwd: wt }, { ...h.deps, backends: { claude } })
    expect(h.out).toEqual(['added wt-session'])
    expect(JSON.parse(readFileSync(h.rosterFile, 'utf8')).sessions).toEqual([expect.objectContaining({ worktree: wt, id: 'wt-session', backend: 'claude', repo })])
  } finally {
    vi.unstubAllEnvs()
  }
})

test('add of an opencode session with claude in the mix records no backend', async () => {
  const h = setup()
  await runAdd({ command: 'add', id: 'ses_open1' }, h.deps)
  expect(h.out).toEqual(['added ses_open1'])
  const added = JSON.parse(readFileSync(h.rosterFile, 'utf8')).sessions.find((m: any) => m.id === 'ses_open1')
  expect(added).toEqual(expect.objectContaining({ worktree: '/x/alpha' }))
  expect(added.backend).toBe(undefined)
})

test('answer and watch name the backend they cannot act on instead of reporting no match', async () => {
  for (const [what, run] of [
    ['answered', (deps: any) => runAnswer({ command: 'answer', id: CLAUDE_ID, reply: 'y' }, deps)],
    ['watched', (deps: any) => runWatch({ command: 'watch', id: CLAUDE_ID }, deps)],
  ] as const) {
    const h = setup()
    await run(h.deps)
    expect(h.errs).toEqual([`claude sessions can't be ${what} from the shell; fleetview attach ${CLAUDE_ID} to reach it`])
    expect(h.codes).toEqual([1])
  }
})

test('the same id prefix is ambiguous to add as it is to stop', async () => {
  const h = setup({ opencodeSessions: [{ id: 'c1a0de00-other', title: 'x', time: { created: 1, updated: 1 } }] })
  const before = readFileSync(h.rosterFile, 'utf8')
  await runAdd({ command: 'add', id: 'c1a0de00' }, h.deps)
  expect(h.errs[0]).toMatch(/^c1a0de00 matches 2 sessions/)
  expect(h.codes).toEqual([1])
  expect(readFileSync(h.rosterFile, 'utf8')).toBe(before)
})

test('--json escapes the control bytes JSON.stringify leaves raw', async () => {
  const h = setup({ opencodeSessions: [{ id: 'ses_open1', title: 't', agent: 'build\u009b', time: { created: 1, updated: 3000 } }] })
  await listSessions({ command: 'ls', json: true, all: true }, h.ensureServer, SERVER_FILE, h.lsDeps)
  const text = h.out.join('\n')
  expect(text).not.toMatch(/[\x7f-\x9f]/)
  expect(JSON.parse(text).find((r: any) => r.id === 'ses_open1').agent).toBe('build\u009b')
})

// #387: a session started by hand in the worktree is on no roster, but it runs there all the same.
test('rm on a claude session in a local worktree keeps it while an unlisted-in-the-roster session is there', async () => {
  const h = setup()
  localWorktreeRoster(h)
  const removeLocalWorktreeImpl = vi.fn()
  const other = { id: 'c1a0de00-0000-4000-8000-000000000003', title: 'by hand', directory: '/x/beta', updatedAt: 1 }
  const listSessions = h.deps.backends.claude.listSessions
  const claude = { ...h.deps.backends.claude, listSessions: async (dir: string) => [...(await listSessions(dir)), ...(dir === '/x/beta' ? [other] : [])] } as any
  const rm = (backend: any) => runRm({ command: 'rm', id: CLAUDE_ID }, { ...h.deps, backends: { claude: backend }, isLocalWorktreeImpl: () => true, removeLocalWorktreeImpl, worktreeSafetyImpl: () => ({ removable: true, reason: null }) })
  await rm(claude)
  expect(removeLocalWorktreeImpl).not.toHaveBeenCalled()
  expect(h.out).toEqual([`removed ${CLAUDE_ID} — kept its worktree (1 other session still uses it): /x/beta`])
})
