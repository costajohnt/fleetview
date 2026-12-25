import { test, expect, vi } from 'vitest'
import { waitForExpect } from './helpers.ts'
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, readdirSync, renameSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeBackend } from '../src/backends/claude/index.ts'
import { createStore } from '../src/session-store.ts'
import { emptyTranscriptState, reduceRun } from '../src/backends/claude/stream.ts'

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), `fleetview-claude-${prefix}-`))

// The child is never real: these tests are about the argv, the cwd and the files fleetview writes
// around the run, and a real `claude` here would mean a live model call in the suite.
const fakeSpawn = () => {
  const calls: any[] = []
  const impl: any = (command: string, argv: string[], options: any) => {
    // Read at spawn, as claude would: the descriptor is closed right after.
    const stdin = readFileSync(options.stdio[0], 'utf8')
    calls.push({ command, argv, options, stdin })
    return { pid: 4242, on: vi.fn(), unref: vi.fn() }
  }
  impl.calls = calls
  return impl
}

// `home` is always a fresh tmp dir, never the real one: events() now reads ~/.claude/projects for
// discovered sessions, and a test that inherited the developer's home would see their sessions.
const backend = (over: any = {}) => {
  const runDir = over.runDir ?? join(tmp('runs'), 'claude-runs')
  const spawnImpl = over.spawnImpl ?? fakeSpawn()
  const home = over.home ?? tmp('home')
  // A pid that always looks like the run it was recorded for — argv included, since abort now
  // requires the session id in the command line — so abort tests exercise the signal path rather
  // than the refusal (which has its own tests below). The last spawn's argv is what a real ps
  // would show for the pid the last run recorded.
  const psImpl = over.psImpl ?? (() => ({ startedAt: Date.now(), command: `claude ${(spawnImpl.calls.at(-1)?.argv ?? []).join(' ')}` }))
  return { runDir, spawnImpl, home, b: createClaudeBackend({ runDir, spawnImpl, home, psImpl, ...over }) }
}

// A Claude Code transcript, in the shape 2.1.220 writes: one record per line, `cwd` on the
// user/assistant records, assistant content in the same shape the stream uses.
function transcript(home: string, directory: string, id: string, records: unknown[]) {
  const dir = join(home, '.claude', 'projects', directory.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${id}.jsonl`)
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return file
}

test('claude declares what it cannot do rather than inheriting opencode’s answers', () => {
  // fork is the interesting absence: `claude --resume --fork-session` works, but the adapter has no
  // fork() to reach it, so the absence describes fleetview, not the CLI.
  const { b } = backend()
  expect(b.capabilities).toEqual({ rename: false, delete: false, savedReplies: false, serverDispatch: false })
  expect([b.fork, b.shell, b.respondPermission, b.respondQuestion]).toEqual([undefined, undefined, undefined, undefined])
  expect(b.name).toBe('claude')
})

test('dispatch spawns a detached headless run in the target directory, with an id it minted itself', async () => {
  const { b, spawnImpl, runDir } = backend()
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha', model: 'haiku', agent: 'build' })
  const [call] = spawnImpl.calls
  expect(call.command).toBe('claude')
  // The prompt is delivered via stdin, not argv (#359), so argv carries only flags.
  expect(call.argv).toEqual(['-p', '--output-format=stream-json', '--verbose', '--session-id', ref.id, '--model', 'haiku', '--agent', 'build'])
  expect(call.options.cwd).toBe('/repo/alpha')
  expect(call.options.detached).toBe(true)
  expect(ref.directory).toBe('/repo/alpha')
  // The id is known before the process is: no waiting on the init event to name the session.
  expect(ref.id).toMatch(/^[0-9a-f-]{36}$/)
  expect(readdirSync(runDir).sort()).toEqual([`${ref.id}.json`, `${ref.id}.jsonl`])
})

// #359: the prompt must not appear in ps output, which shows all argv of running processes.
// All local users can read argv via `ps aux`, so a prompt in argv leaks user intent to the machine.
// The fix: pass the prompt via stdin, not argv; stdin is not visible in ps.
test('dispatch passes the prompt via stdin, not argv, so it does not appear in ps output', async () => {
  const { b, spawnImpl } = backend()
  await b.dispatch({ prompt: 'secret prompt text', directory: '/repo/alpha' })
  const [call] = spawnImpl.calls
  expect(call.argv.join(' ')).not.toContain('secret prompt text')
  expect(call.stdin).toBe('secret prompt text')
})

test('a follow-up prompt also passes text via stdin, not argv', async () => {
  const { b, spawnImpl } = backend()
  await b.prompt('aaaa-1111', 'secret follow-up', '/repo/alpha')
  expect(spawnImpl.calls[0].argv.join(' ')).not.toContain('secret follow-up')
  expect(spawnImpl.calls[0].stdin).toBe('secret follow-up')
})

// M1: a dispatched agent runs attacker-influenced prompts, and the opencode server password is
// ungated shell over loopback (POST /session/:id/shell) for anything that holds it.
test('a dispatched run does not inherit the opencode server password', async () => {
  vi.stubEnv('OPENCODE_SERVER_PASSWORD', 'minted-for-the-server')
  try {
    const { b, spawnImpl } = backend()
    await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
    expect(spawnImpl.calls[0].options.env).toBeDefined()
    expect(spawnImpl.calls[0].options.env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
    expect(spawnImpl.calls[0].options.env.PATH).toBe(process.env.PATH) // the rest of the environment is intact
  } finally {
    vi.unstubAllEnvs()
  }
})

test('the run is recorded with its pid and directory so abort and events can find it', async () => {
  const { b, runDir } = backend({ now: () => 1_700_000_000_000 })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  expect(JSON.parse(readFileSync(join(runDir, `${ref.id}.json`), 'utf8'))).toEqual({
    id: ref.id,
    directory: '/repo/alpha',
    pid: 4242,
    startedAt: 1_700_000_000_000,
  })
})

// Both streams onto one appended fd: a spawn failure ends up in the same file as the run it failed
// to start, and the parser skips the line that isn't JSON.
test('stdout and stderr both go to the session log, appended', async () => {
  const { b, spawnImpl, runDir } = backend()
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  const [, out, err] = spawnImpl.calls[0].options.stdio
  expect(spawnImpl.calls[0].options.stdio[0]).not.toBe(out)
  expect(out).toBe(err)
  expect(typeof out).toBe('number')
  expect(readdirSync(runDir)).toContain(`${ref.id}.jsonl`)
})

// A spawn that never starts (ENOENT for a missing claude) fires an async 'error' event and writes
// nothing. Without a synthetic terminal line the row would say `working` forever; here the backend
// writes a failed `result` into the log, which events() tails like any other line.
test('a spawn failure writes a failed result to the log, so the row can leave working', async () => {
  const spawnImpl: any = () => ({
    pid: undefined,
    on: (event: string, cb: () => void) => {
      if (event === 'error') cb()
    },
    unref: vi.fn(),
  })
  const runDir = join(tmp('runs'), 'claude-runs')
  const b = createClaudeBackend({ runDir, spawnImpl, home: tmp('home') })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  const lines = readFileSync(join(runDir, `${ref.id}.jsonl`), 'utf8').trim().split('\n')
  expect(JSON.parse(lines.at(-1)!)).toEqual({ type: 'result', is_error: true, subtype: 'error_during_execution', session_id: ref.id })
})

// The gap 'error' does not cover: the spawn succeeded and the CLI itself rejected the run — an
// unknown flag, an older CLI refusing --agent/--model/--session-id, an auth failure. It exits
// non-zero having written plain text, which parseStreamChunk drops, so without an exit handler no
// `result` is ever folded and the row renders `idle`: indistinguishable from a session created and
// never used.
test('a run that exits non-zero writes a failed result, and a clean exit writes nothing', async () => {
  const spawnFor = (code: number | null) => (): any => ({
    pid: 4242,
    on: (event: string, cb: (arg: any) => void) => {
      if (event === 'exit') cb(code)
    },
    unref: vi.fn(),
  })
  const failedDir = join(tmp('runs'), 'claude-runs')
  const failed = await createClaudeBackend({ runDir: failedDir, spawnImpl: spawnFor(1), home: tmp('home') }).dispatch({ prompt: 'go', directory: '/repo/alpha' })
  const lines = readFileSync(join(failedDir, `${failed.id}.jsonl`), 'utf8').trim().split('\n')
  expect(JSON.parse(lines.at(-1)!)).toEqual({ type: 'result', is_error: true, subtype: 'error_during_execution', session_id: failed.id })

  // A run that exits 0 reported its own outcome in the stream; a synthetic line here would
  // contradict it.
  const okDir = join(tmp('runs'), 'claude-runs')
  const ok = await createClaudeBackend({ runDir: okDir, spawnImpl: spawnFor(0), home: tmp('home') }).dispatch({ prompt: 'go', directory: '/repo/alpha' })
  expect(readFileSync(join(okDir, `${ok.id}.jsonl`), 'utf8')).toBe('')
})

// 'error' and 'exit' can both fire for the same child (a spawn failure is reported as an error and
// then an exit), and two terminal lines in one log is a contradiction the fold would have to
// arbitrate.
test('error and exit together write exactly one synthetic result', async () => {
  const spawnImpl: any = () => ({
    pid: undefined,
    on: (event: string, cb: (arg: any) => void) => {
      if (event === 'error') cb(new Error('spawn claude ENOENT'))
      if (event === 'exit') cb(127)
    },
    unref: vi.fn(),
  })
  const runDir = join(tmp('runs'), 'claude-runs')
  const ref = await createClaudeBackend({ runDir, spawnImpl, home: tmp('home') }).dispatch({ prompt: 'go', directory: '/repo/alpha' })
  const lines = readFileSync(join(runDir, `${ref.id}.jsonl`), 'utf8').trim().split('\n')
  expect(lines).toHaveLength(1)
})

// Resume is scoped by cwd — the same id from a sibling directory fails with "No conversation found"
// before any API call — so the follow-up has to be spawned in the session's own directory.
test('a follow-up prompt resumes the session in its own directory', async () => {
  const { b, spawnImpl } = backend()
  await b.prompt('aaaa-1111', 'now run the tests', '/repo/alpha')
  // The text rides via stdin (#359), not argv.
  expect(spawnImpl.calls[0].argv).toEqual(['--resume', 'aaaa-1111', '-p', '--output-format=stream-json', '--verbose'])
  expect(spawnImpl.calls[0].options.cwd).toBe('/repo/alpha')
})

test('attach hands back the interactive resume command', () => {
  vi.stubEnv('OPENCODE_SERVER_PASSWORD', 'secret')
  vi.stubEnv('CLAUDE_CODE_CHILD_SESSION', '1')
  try {
    const spec = backend().b.attach({ id: 'aaaa-1111', directory: '/repo/alpha' })
    expect(spec.argv).toEqual(['claude', '--resume', 'aaaa-1111'])
    // #50: no server password, and no session marker (it turns transcript saving off in the child).
    expect(spec.env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
    expect(spec.env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined()
    expect(spec.survivesDetach).toBe(false)
  } finally {
    vi.unstubAllEnvs()
  }
})

// Negative pid: `detached: true` made the run a process group leader, and a session's tool
// subprocesses have to die with it.
test('abort signals the run’s whole process group', async () => {
  const killImpl = vi.fn()
  const { b } = backend({ killImpl })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  expect(await b.abort(ref.id, '/repo/alpha')).toMatchObject({ aborted: true })
  expect(killImpl).toHaveBeenCalledWith(-4242, 'SIGTERM')
})

// What a row reads once a run's log has been folded through the same normaliser and store the
// roster uses.
const rowAfter = (b: any, runDir: string, id: string) => {
  const store = createStore()
  const normalise = b.createNormaliser()
  const lines = readFileSync(join(runDir, `${id}.jsonl`), 'utf8').split('\n').filter(Boolean)
  for (const line of lines) for (const e of normalise(JSON.parse(line))) store.apply('/repo/alpha', e)
  return store.byProject()[0]?.sessions[0]
}
const initLine = (id: string) => `${JSON.stringify({ type: 'system', subtype: 'init', session_id: id })}\n`

// A SIGTERM'd `claude -p` writes no `result` line (verified: exit 143, stream ends at init). The
// exit listener that writes one lives only in the fleetview that spawned the run, so a stop from
// any other fleetview (a restarted roster, a second instance) left a log with no terminal line and
// the row read `working` until the log was reaped.
test('a stop from a fleetview that did not spawn the run ends the row stopped', async () => {
  const { b: spawner, runDir } = backend()
  const ref = await spawner.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  appendFileSync(join(runDir, `${ref.id}.jsonl`), initLine(ref.id))
  const killImpl = vi.fn()
  const psImpl = () => ({ startedAt: Date.now(), command: `claude -p --session-id ${ref.id}` })
  const { b: other } = backend({ runDir, killImpl, psImpl })
  expect(await other.abort(ref.id, '/repo/alpha')).toMatchObject({ aborted: true })
  expect(killImpl).toHaveBeenCalledWith(-4242, 'SIGTERM')
  expect(rowAfter(other, runDir, ref.id)?.status).toBe('stopped')
})

// The spawning process also sees the child exit 143 and writes its synthetic failure. A stop the
// user asked for is not a failure (#21): the abort's own line comes first and wins.
test('a stop from the spawning fleetview ends the row stopped, not failed', async () => {
  const listeners: Record<string, (code: number | null) => void> = {}
  const spawnImpl: any = (command: string, argv: string[], options: any) => {
    spawnImpl.calls.push({ command, argv, options })
    return { pid: 4242, on: (name: string, fn: any) => (listeners[name] = fn), unref: vi.fn() }
  }
  spawnImpl.calls = []
  const { b, runDir } = backend({ spawnImpl, killImpl: vi.fn() })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  appendFileSync(join(runDir, `${ref.id}.jsonl`), initLine(ref.id))
  expect(await b.abort(ref.id, '/repo/alpha')).toMatchObject({ aborted: true })
  listeners.exit?.(143)
  expect(rowAfter(b, runDir, ref.id)?.status).toBe('stopped')
})

// A refused abort must not leave a terminal line behind: the run is still going.
test('an abort that signals nothing writes nothing into the log', async () => {
  const { b, runDir } = backend({ killImpl: vi.fn(), psImpl: () => null })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  appendFileSync(join(runDir, `${ref.id}.jsonl`), initLine(ref.id))
  expect(await b.abort(ref.id, '/repo/alpha')).toMatchObject({ aborted: false })
  expect(readFileSync(join(runDir, `${ref.id}.jsonl`), 'utf8')).toBe(initLine(ref.id))
})

// The regression this pins: abort() read the meta through a cache that a resume never refreshed,
// so it signalled the first run's dead group and the live resume survived the abort.
test('abort after a follow-up prompt signals the new run, not the first one', async () => {
  const live = new Set<number>()
  const killImpl = vi.fn((pid: number) => live.delete(-pid)) // the stopped run is gone, so a follow-up is allowed
  const pids = [100, 200]
  const spawnImpl: any = (command: string, argv: string[], options: any) => {
    spawnImpl.calls.push({ command, argv, options })
    live.add(pids[spawnImpl.calls.length - 1])
    return { pid: pids[spawnImpl.calls.length - 1], on: vi.fn(), unref: vi.fn() }
  }
  spawnImpl.calls = []
  const psImpl = (pid: number) => (live.has(pid) ? { startedAt: Date.now(), command: `claude ${spawnImpl.calls.at(-1).argv.join(' ')}` } : null)
  const { b } = backend({ killImpl, spawnImpl, psImpl })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  expect(await b.abort(ref.id, '/repo/alpha')).toMatchObject({ aborted: true }) // primes the cache
  await b.prompt(ref.id, 'now run the tests', '/repo/alpha')
  expect(await b.abort(ref.id, '/repo/alpha')).toMatchObject({ aborted: true })
  expect(killImpl).toHaveBeenLastCalledWith(-200, 'SIGTERM')
})

test('aborting a run that already finished is a no-op, not a failure', async () => {
  const killImpl = vi.fn(() => {
    throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
  })
  const { b } = backend({ killImpl })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  expect(await b.abort(ref.id, '/repo/alpha')).toEqual({ aborted: false })
})

// #337: a refused signal means the run is still going; reading it as "nothing to stop" let ^x^x and
// rm take its worktree.
test('a signal refused with EPERM rejects instead of reading as nothing to stop', async () => {
  const killImpl = vi.fn(() => {
    throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
  })
  const { b, runDir } = backend({ killImpl })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  await expect(b.abort(ref.id, '/repo/alpha')).rejects.toThrow('EPERM')
  expect(readFileSync(join(runDir, `${ref.id}.jsonl`), 'utf8')).toBe('') // or the row would read stopped while the run goes on
})

// The leader can exit on the signal while a tool process it started ignores it. What is left is asked
// of the group, without signalling it, on that stop and on every later one.
test('a run whose leader is gone still reports the group it left behind', async () => {
  let leader = true
  let child = true
  const killImpl = vi.fn((_pid: number, signal?: any) => {
    if (signal === 0 && !leader && !child) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
  })
  let id = ''
  const { b } = backend({ killImpl, psImpl: () => (leader ? { startedAt: Date.now(), command: `claude --session-id ${id}` } : null) })
  id = (await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })).id
  const first = await b.abort(id, '/repo/alpha')
  leader = false
  expect(first.left?.()).toEqual([-4242])
  const second = await b.abort(id, '/repo/alpha')
  expect(second).toMatchObject({ aborted: false })
  expect(second.left?.()).toEqual([-4242])
  child = false
  expect(second.left?.()).toEqual([])
  expect(killImpl.mock.calls.filter((c) => c[1] === 'SIGTERM')).toHaveLength(1)
})

// The old fallback accepted any claude-or-node born within a minute of the meta, which reopened the
// recycled-pid group-kill through that window — a right-class process with no session id in its
// argv is now unverifiable and refused, whatever the clock says.
test('abort refuses a claude born at the recorded moment when its argv does not name the session', async () => {
  const killImpl = vi.fn()
  const { b } = backend({ killImpl, now: () => 1_700_000_000_000, psImpl: () => ({ startedAt: 1_700_000_000_000, command: 'claude' }) })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  await expect(b.abort(ref.id, '/repo/alpha')).rejects.toThrow('pid 4242 may be it') // not signalled, not called finished
  expect(killImpl).not.toHaveBeenCalled()
})

// The meta outlives the run by up to thirty days, so its pid can have been handed to an unrelated
// process — abort must refuse to signal a pid that no longer looks like this run.
test('abort refuses a pid that was recycled by another process', async () => {
  const killImpl = vi.fn()
  // Right name, wrong birth: a fresh claude that happens to occupy the old pid.
  const { b } = backend({ killImpl, now: () => 1_700_000_000_000, psImpl: () => ({ startedAt: 1_700_000_000_000 + 3 * 60 * 60 * 1000, command: 'claude' }) })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  expect(await b.abort(ref.id, '/repo/alpha')).toEqual({ aborted: false })
  expect(killImpl).not.toHaveBeenCalled()
})

test('abort refuses a pid whose process is not a claude', async () => {
  const killImpl = vi.fn()
  const { b } = backend({ killImpl, psImpl: () => ({ startedAt: Date.now() + 60_000, command: 'Safari' }) })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  expect(await b.abort(ref.id, '/repo/alpha')).toEqual({ aborted: false })
  expect(killImpl).not.toHaveBeenCalled()
})

// The strongest identity a pid can offer: its argv carries this session's id, so it is this run
// whatever the clock says (a resume started outside fleetview is still the right thing to signal).
test('abort trusts a pid whose argv names the session, even with a stale meta clock', async () => {
  const killImpl = vi.fn()
  let sessionId = 'not yet dispatched'
  const { b } = backend({ killImpl, psImpl: () => ({ startedAt: Date.now() + 3 * 60 * 60 * 1000, command: `claude -p --session-id ${sessionId}` }) })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  sessionId = ref.id
  expect(await b.abort(ref.id, '/repo/alpha')).toMatchObject({ aborted: true })
  expect(killImpl).toHaveBeenCalledWith(-4242, 'SIGTERM')
})

// No usable ps is not evidence of staleness — refusing would make every abort on such a host a
// silent no-op forever, so the guard steps aside instead.
test('abort still signals when ps cannot answer', async () => {
  const killImpl = vi.fn()
  const { b } = backend({ killImpl, psImpl: () => 'unavailable' })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  expect(await b.abort(ref.id, '/repo/alpha')).toMatchObject({ aborted: true })
  expect(killImpl).toHaveBeenCalledWith(-4242, 'SIGTERM')
})

test('abort of a run whose pid is gone is a no-op without ever signalling', async () => {
  const killImpl = vi.fn()
  const { b } = backend({ killImpl, psImpl: () => null })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  expect(await b.abort(ref.id, '/repo/alpha')).toMatchObject({ aborted: false })
  expect(killImpl).not.toHaveBeenCalled()
})

test('aborting a session fleetview never dispatched reports that it did nothing', async () => {
  const killImpl = vi.fn()
  const { b } = backend({ killImpl })
  expect(await b.abort('discovered-elsewhere', '/repo/alpha')).toEqual({ aborted: false })
  expect(killImpl).not.toHaveBeenCalled()
})

// The run dir gains a pair of files per dispatch and nothing else ever removes them, so without
// this a heavy user's events() poll ends up doing a readdir over every session they have ever
// dispatched, twice a second, forever.
test('dispatch reaps runs whose logs have gone cold, and leaves recent ones', async () => {
  const day = 24 * 60 * 60 * 1000
  const runDir = join(tmp('runs'), 'claude-runs')
  const clock = { t: 1_700_000_000_000 }
  const { b } = backend({ runDir, now: () => clock.t })
  const stale = await b.dispatch({ prompt: 'old work', directory: '/repo/alpha' })
  clock.t += 29 * day
  const recent = await b.dispatch({ prompt: 'newer work', directory: '/repo/alpha' })
  // mtime is what decides, not the recorded start: a run resumed last week is live work whatever
  // day its first prompt was sent.
  const old = (clock.t - 40 * day) / 1000
  utimesSync(join(runDir, `${stale.id}.jsonl`), old, old)
  clock.t += 2 * day
  const trigger = await b.dispatch({ prompt: 'triggers the sweep', directory: '/repo/alpha' })
  expect(readdirSync(runDir).sort()).toEqual([`${recent.id}.json`, `${recent.id}.jsonl`, `${trigger.id}.json`, `${trigger.id}.jsonl`].sort())
})

// Hidden behind capability flags in the roster, but a caller that got here anyway has a bug that a
// resolved promise would hide.
test('rename and delete refuse loudly', async () => {
  const { b } = backend()
  await expect(b.rename('aaaa-1111', 'alpha', '/repo/alpha')).rejects.toThrow(/cannot rename/)
  await expect(b.delete('aaaa-1111', '/repo/alpha')).rejects.toThrow(/cannot delete/)
})

test('listSessions reads Claude Code’s own transcripts, so sessions fleetview never started show up', async () => {
  const { b, home } = backend()
  transcript(home, '/repo/alpha', 'aaaa-1111', [{ type: 'user', cwd: '/repo/alpha', entrypoint: 'cli' }])
  expect(await b.listSessions('/repo/alpha')).toMatchObject([{ id: 'aaaa-1111', directory: '/repo/alpha' }])
})

// The subscription contract opencode's events() satisfies with a socket, satisfied here by tailing
// the log fleetview captured: onEvent per stream-json object, stop() ends the reader, done resolves.
test('events tails a dispatched run’s log, emitting only what was appended since the last poll', async () => {
  const { b, runDir } = backend()
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  const log = join(runDir, `${ref.id}.jsonl`)
  const onEvent = vi.fn()
  const onOnline = vi.fn()
  const sub = b.events({ directory: '/repo/alpha' }, { onEvent, onOnline })
  try {
    appendFileSync(log, JSON.stringify({ type: 'system', subtype: 'init', session_id: ref.id }) + '\n')
    await waitForExpect(() => expect(onEvent).toHaveBeenCalledTimes(1))
    expect(onEvent).toHaveBeenCalledWith('/repo/alpha', { type: 'system', subtype: 'init', session_id: ref.id })
    // Written in two pieces so the poll that reads the first half has to buffer the partial line.
    appendFileSync(log, '{"type":"assistant","mess')
    appendFileSync(log, 'age":{"content":[{"type":"text","text":"hello"}]}}\n')
    await waitForExpect(() => expect(onEvent).toHaveBeenCalledTimes(2))
    expect(onEvent).toHaveBeenLastCalledWith('/repo/alpha', { type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }] } })
  } finally {
    sub.stop()
    await sub.done
  }
  // No server to be offline from, so the directory is online for as long as anyone is subscribed.
  expect(onOnline).toHaveBeenCalledWith('/repo/alpha')
})

// A poll reads to wherever the file happens to end, which is regularly mid-character once the
// session prints anything but ASCII — an em dash, an arrow, a box-drawing frame from a test runner.
test('a multi-byte character split across two polls survives', async () => {
  const pollMs = 20
  const { b, runDir } = backend({ pollMs })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  const log = join(runDir, `${ref.id}.jsonl`)
  const line = Buffer.from(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'done — 3 tests → green' }] } }) + '\n', 'utf8')
  const split = line.indexOf(Buffer.from('—', 'utf8')) + 1 // mid em dash
  const onEvent = vi.fn()
  const sub = b.events({ directory: '/repo/alpha' }, { onEvent })
  try {
    // A complete line first, so its event proves the reader is polling and caught up.
    appendFileSync(log, JSON.stringify({ type: 'system', subtype: 'marker' }) + '\n')
    await waitForExpect(() => expect(onEvent).toHaveBeenCalledTimes(1))
    appendFileSync(log, line.subarray(0, split))
    // Long enough for several polls: the halves have to land in separate reads, or the decoder is
    // never asked the question this test exists for.
    await new Promise((r) => setTimeout(r, pollMs * 5))
    appendFileSync(log, line.subarray(split))
    await waitForExpect(() => expect(onEvent).toHaveBeenCalledTimes(2))
    expect(onEvent.mock.calls.at(-1)?.[1]).toEqual({ type: 'assistant', message: { content: [{ type: 'text', text: 'done — 3 tests → green' }] } })
  } finally {
    sub.stop()
    await sub.done
  }
})

// Compaction rewrites a transcript wholesale, and a rewrite is usually shorter than what it
// replaced. Holding the old offset froze that session's tail forever — nothing it printed after a
// compaction was ever read again.
test('a file rewritten shorter is re-read from the start rather than going silent', async () => {
  const pollMs = 20
  const { b, runDir } = backend({ pollMs })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  const log = join(runDir, `${ref.id}.jsonl`)
  const onEvent = vi.fn()
  const sub = b.events({ directory: '/repo/alpha' }, { onEvent })
  try {
    appendFileSync(log, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'a long first answer that the rewrite will replace' }] } }) + '\n')
    await waitForExpect(() => expect(onEvent).toHaveBeenCalledTimes(1))
    writeFileSync(log, JSON.stringify({ type: 'system', subtype: 'compacted' }) + '\n')
    await waitForExpect(() => expect(onEvent).toHaveBeenLastCalledWith('/repo/alpha', { type: 'system', subtype: 'compacted' }))
    appendFileSync(log, JSON.stringify({ type: 'result', subtype: 'success', session_id: ref.id }) + '\n')
    await waitForExpect(() => expect(onEvent).toHaveBeenLastCalledWith('/repo/alpha', { type: 'result', subtype: 'success', session_id: ref.id }))
  } finally {
    sub.stop()
    await sub.done
  }
})

// M5: the rewrite need not be shorter. A rewritten transcript delivered by rename-over — write a
// temp file, rename it onto the path — is a different inode at whatever size it likes, and one that
// lands equal-or-larger sails past `size < offset`. The tail then reads from an offset that means
// nothing in the new file: the first line of the rewrite is never seen, and what it does read starts
// mid-line.
test('a file replaced by a LARGER rename-over is re-read from the start, not from the stale offset', async () => {
  const pollMs = 20
  const { b, runDir } = backend({ pollMs })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  const log = join(runDir, `${ref.id}.jsonl`)
  const onEvent = vi.fn()
  const sub = b.events({ directory: '/repo/alpha' }, { onEvent })
  try {
    appendFileSync(log, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'the answer the rewrite replaces' }] } }) + '\n')
    await waitForExpect(() => expect(onEvent).toHaveBeenCalledTimes(1))
    // Padded so the replacement is comfortably larger than what it replaces.
    const rewritten = { type: 'system', subtype: 'rewritten', pad: 'x'.repeat(500) }
    writeFileSync(`${log}.new`, JSON.stringify(rewritten) + '\n')
    renameSync(`${log}.new`, log)
    // The first line of the new file is only reachable from offset 0 — reading it at all is the
    // proof the cursor reset, and it is what a stale offset would have skipped.
    await waitForExpect(() => expect(onEvent).toHaveBeenLastCalledWith('/repo/alpha', rewritten))
    expect(onEvent).toHaveBeenCalledTimes(2) // nothing decoded from the middle of a line in between
  } finally {
    sub.stop()
    await sub.done
  }
})

test('events ignores runs belonging to another directory', async () => {
  const { b, runDir } = backend()
  const alpha = await b.dispatch({ prompt: 'a', directory: '/repo/alpha' })
  const beta = await b.dispatch({ prompt: 'b', directory: '/repo/beta' })
  appendFileSync(join(runDir, `${beta.id}.jsonl`), JSON.stringify({ type: 'result', subtype: 'success', session_id: beta.id }) + '\n')
  appendFileSync(join(runDir, `${alpha.id}.jsonl`), JSON.stringify({ type: 'result', subtype: 'success', session_id: alpha.id }) + '\n')
  const onEvent = vi.fn()
  const sub = b.events({ directory: '/repo/alpha' }, { onEvent })
  try {
    await waitForExpect(() => expect(onEvent).toHaveBeenCalled())
    expect(onEvent.mock.calls.map(([, e]: any) => e.session_id)).toEqual([alpha.id])
  } finally {
    sub.stop()
    await sub.done
  }
})

// A session started by hand in a terminal has no captured stream, but its transcript's assistant
// records carry message.content in the same shape, so its output is real rather than inferred.
test('events tails a discovered session’s transcript, so a hand-started session is not silent', async () => {
  const pollMs = 20
  const { b, home } = backend({ pollMs })
  const file = transcript(home, '/repo/alpha', 'aaaa-1111', [{ type: 'user', cwd: '/repo/alpha', entrypoint: 'cli', message: { role: 'user', content: 'run the tests' } }])
  const onEvent = vi.fn()
  const sub = b.events({ directory: '/repo/alpha' }, { onEvent })
  try {
    await waitForExpect(() => expect(onEvent).toHaveBeenCalledTimes(1))
    appendFileSync(file, JSON.stringify({ type: 'assistant', cwd: '/repo/alpha', message: { content: [{ type: 'text', text: '17 passed' }] } }) + '\n')
    await waitForExpect(() => expect(onEvent).toHaveBeenCalledTimes(2))
    // Tagged so the normaliser seeds it 'idle' rather than 'working': a transcript has no `result`,
    // so a session read out of one can never move off its seed (run lines above are untagged).
    expect(onEvent.mock.calls.at(-1)?.[1]).toMatchObject({ type: 'assistant', __source: 'transcript', message: { content: [{ type: 'text', text: '17 passed' }] } })
  } finally {
    sub.stop()
    await sub.done
  }
})

// A dispatched session writes both a captured stream and a transcript. Tailing both would deliver
// every assistant message twice.
test('a dispatched session is tailed from its captured stream only, never twice', async () => {
  const pollMs = 20
  const { b, runDir, home } = backend({ pollMs })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  transcript(home, '/repo/alpha', ref.id, [{ type: 'assistant', cwd: '/repo/alpha', message: { content: [{ type: 'text', text: 'hello' }] } }])
  appendFileSync(join(runDir, `${ref.id}.jsonl`), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }] } }) + '\n')
  const onEvent = vi.fn()
  const sub = b.events({ directory: '/repo/alpha' }, { onEvent })
  try {
    await waitForExpect(() => expect(onEvent).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, pollMs * 5)) // give a duplicate every chance to arrive
    expect(onEvent).toHaveBeenCalledTimes(1)
  } finally {
    sub.stop()
    await sub.done
  }
})

// Nothing has been dispatched yet, so the run dir doesn't exist. A reader that threw on that would
// take down every roster that mounted before its first claude session.
test('events survives an absent run directory and picks up a run that appears later', async () => {
  const runDir = join(tmp('runs'), 'never-created')
  const spawnImpl = fakeSpawn()
  const b = createClaudeBackend({ runDir, spawnImpl, home: tmp('home') })
  const onEvent = vi.fn()
  const sub = b.events({ directory: '/repo/alpha' }, { onEvent })
  try {
    const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
    appendFileSync(join(runDir, `${ref.id}.jsonl`), JSON.stringify({ type: 'result', subtype: 'success' }) + '\n')
    await waitForExpect(() => expect(onEvent).toHaveBeenCalledWith('/repo/alpha', { type: 'result', subtype: 'success' }))
  } finally {
    sub.stop()
    await sub.done
  }
})

// The id becomes argv on attach, so a malformed one is refused with a throw rather than handed to
// a spawn — discovery filters these quietly, but attach is the last line before the child.
test('attach refuses a session id with flag syntax or control bytes', () => {
  const { b } = backend()
  expect(() => b.attach({ id: '--fork-session', directory: '/repo/alpha' })).toThrow(/malformed session id/)
  expect(() => b.attach({ id: `ok${String.fromCharCode(27)}[2Jbad`, directory: '/repo/alpha' })).toThrow(/malformed session id/)
})

// prompt() spawns `claude --resume <id> …`, same argv edge as attach: a leading-dash id would parse
// as a flag, so it is asserted before the spawn rather than handed to it.
test('prompt refuses a session id with flag syntax', async () => {
  const { b, spawnImpl } = backend()
  await expect(b.prompt('--fork-session', 'go', '/repo/alpha')).rejects.toThrow(/malformed session id/)
  expect(spawnImpl.calls.length).toBe(0)
})

// mode on open only applies when it creates, so a pre-existing (or pre-loosened) run log kept its
// perms while receiving prompts and repo paths — every open re-tightens the file and its dir now.
test('a pre-existing run log is re-tightened to 0600 on the next run', async () => {
  const { b, runDir } = backend({ psImpl: () => null }) // the first run has finished
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  const log = join(runDir, `${ref.id}.jsonl`)
  const { chmodSync, statSync } = await import('node:fs')
  chmodSync(log, 0o644)
  chmodSync(runDir, 0o755)
  await b.prompt(ref.id, 'again', '/repo/alpha')
  expect(statSync(log).mode & 0o777).toBe(0o600)
  expect(statSync(runDir).mode & 0o777).toBe(0o700)
})

// The cursors map gains an entry per session ever tailed, and reap/deletion is the only thing that
// removes a session's files — so without pruning a long-lived subscription pins an offset, a decoder
// and a partial-line string per session forever. The proof pruning happened is behavioral: the log
// keeps its inode throughout, so only a dropped cursor explains a re-read from offset zero.
test('a cursor whose session vanished is pruned, so the log is re-read from the start when it returns', async () => {
  const pollMs = 20
  const { b, runDir } = backend({ pollMs })
  const ref = await b.dispatch({ prompt: 'fix the flake', directory: '/repo/alpha' })
  const log = join(runDir, `${ref.id}.jsonl`)
  const meta = join(runDir, `${ref.id}.json`)
  const onEvent = vi.fn()
  const sub = b.events({ directory: '/repo/alpha' }, { onEvent })
  try {
    appendFileSync(log, JSON.stringify({ type: 'system', subtype: 'init', session_id: ref.id }) + '\n')
    await waitForExpect(() => expect(onEvent).toHaveBeenCalledTimes(1))
    // The meta is what makes the run visible to the poll; hiding it simulates a reaped run. The log
    // itself stays put, so its inode and size never change — a surviving cursor would resume at the
    // old offset and stay silent forever.
    renameSync(meta, `${meta}.hidden`)
    await new Promise((r) => setTimeout(r, pollMs * 5)) // several polls with the session invisible
    renameSync(`${meta}.hidden`, meta)
    // The same line again is only reachable from offset zero: a fresh cursor, which is the prune.
    await waitForExpect(() => expect(onEvent).toHaveBeenCalledTimes(2))
    expect(onEvent).toHaveBeenLastCalledWith('/repo/alpha', { type: 'system', subtype: 'init', session_id: ref.id })
  } finally {
    sub.stop()
    await sub.done
  }
})

// #235: a transcript seen for the first time is read from its tail, not whole. Pinned on both
// sides of the window: the last assistant text near the end, and one so far back that only a
// whole read finds it.
test('#235 a large transcript’s last output is its last assistant text, however far back it is', async () => {
  const { b, home } = backend({ pollMs: 20 })
  const d = '/repo/alpha'
  const say = (text: string) => ({ type: 'assistant', cwd: d, sessionId: 'aaaa-1111', message: { content: [{ type: 'text', text }] } })
  const toolOnly = (id: string) => ({ type: 'assistant', cwd: d, sessionId: id, message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'y'.repeat(100_000) } }] } })
  transcript(home, d, 'aaaa-1111', [say('early'), ...Array.from({ length: 30 }, () => toolOnly('aaaa-1111')), say('the latest reply'), toolOnly('aaaa-1111')])
  transcript(home, d, 'bbbb-2222', [
    { ...say('the only reply'), sessionId: 'bbbb-2222' },
    ...Array.from({ length: 30 }, () => toolOnly('bbbb-2222')),
  ])
  const onEvent = vi.fn()
  const sub = b.events({ directory: d }, { onEvent })
  try {
    await waitForExpect(() => expect(new Set(onEvent.mock.calls.map(([, e]) => e.sessionId))).toEqual(new Set(['aaaa-1111', 'bbbb-2222'])))
  } finally {
    sub.stop()
    await sub.done
  }
  const last = (id: string) => reduceRun(onEvent.mock.calls.map(([, e]) => e).filter((e) => e.sessionId === id), emptyTranscriptState())
  expect([last('aaaa-1111'), last('bbbb-2222')].map((s) => [s.status, s.lastOutput])).toEqual([
    ['idle', 'the latest reply'],
    ['idle', 'the only reply'],
  ])
})
