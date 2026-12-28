import { test, expect, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { waitFor } from './helpers.ts'
import { createClaudeBackend } from '../src/backends/claude/index.ts'
import { createCopilotBackend } from '../src/backends/copilot/index.ts'
import { endRun, STILL_WORKING } from '../src/backends/ps.ts'

const tmp = () => mkdtempSync(join(tmpdir(), 'fleetview-still-working-'))
const child = (pid: number) => ({ pid, on: vi.fn(), unref: vi.fn() })

// M15: a follow-up while the recorded run is alive used to spawn a second concurrent --resume,
// overwriting the pid abort needs. It is refused now, and allowed once the run is gone.
test('claude refuses a follow-up while the recorded run is alive, and allows it once it ended', async () => {
  let alive = true
  const spawnImpl = vi.fn(() => child(4242)) as any
  const psImpl = (pid: number) => (alive && pid === 4242 ? { startedAt: Date.now(), command: `claude --session-id ${id}` } : null)
  const b = createClaudeBackend({ runDir: join(tmp(), 'runs'), home: tmp(), spawnImpl, psImpl })
  const { id } = await b.dispatch({ prompt: 'go', directory: '/repo/alpha' })
  await expect(b.prompt(id, 'more', '/repo/alpha')).rejects.toThrow(/still working/)
  expect(spawnImpl).toHaveBeenCalledTimes(1)
  alive = false
  await b.prompt(id, 'more', '/repo/alpha')
  expect(spawnImpl).toHaveBeenCalledTimes(2)
})

test('claude does not refuse when ps cannot tell (unavailable)', async () => {
  const spawnImpl = vi.fn(() => child(4242)) as any
  const b = createClaudeBackend({ runDir: join(tmp(), 'runs'), home: tmp(), spawnImpl, psImpl: () => 'unavailable' as const })
  const { id } = await b.dispatch({ prompt: 'go', directory: '/repo/alpha' })
  await b.prompt(id, 'more', '/repo/alpha')
  expect(spawnImpl).toHaveBeenCalledTimes(2)
})

test('copilot refuses a follow-up while its own run is alive', async () => {
  let alive = true
  const spawnImpl = vi.fn(() => child(4242)) as any
  const psImpl = (pid: number) => (alive && pid === 4242 ? { startedAt: Date.now(), command: 'copilot --session-id session-1' } : null)
  const b = createCopilotBackend({ spawnImpl, psImpl, stateDir: tmp(), logDir: tmp(), randomUUIDImpl: () => 'session-1', pollMs: 5 })
  await b.dispatch({ prompt: 'go', directory: '/repo/alpha' })
  await expect(b.prompt('session-1', 'more', '/repo/alpha')).rejects.toThrow(/still working/)
  alive = false
  await b.prompt('session-1', 'more', '/repo/alpha')
  expect(spawnImpl).toHaveBeenCalledTimes(2)
})

test('copilot refuses a follow-up while another process holds the session lock', async () => {
  const stateDir = tmp()
  mkdirSync(join(stateDir, 'other-1'), { recursive: true })
  writeFileSync(join(stateDir, 'other-1', 'inuse.777.lock'), '777')
  const spawnImpl = vi.fn(() => child(4242)) as any
  const psImpl = (pid: number) => (pid === 777 ? { startedAt: Date.now(), command: 'copilot --resume=other-1' } : null)
  const b = createCopilotBackend({ spawnImpl, psImpl, stateDir, logDir: tmp(), pollMs: 5 })
  await expect(b.prompt('other-1', 'more', '/repo/alpha')).rejects.toThrow(/still working/)
  expect(spawnImpl).not.toHaveBeenCalled()
})

// H1 (audit 2026-11-07): dispatch-and-attach, Enter on the fresh row and `fleetview attach` all
// spawned an interactive --resume beside the still-running headless run. attach() now refuses the
// same way prompt() does, and spells the argv again once the run has ended.
test('claude refuses to attach while the recorded run is alive, and allows it once it ended', async () => {
  let alive = true
  const spawnImpl = vi.fn(() => child(4242)) as any
  const psImpl = (pid: number) => (alive && pid === 4242 ? { startedAt: Date.now(), command: `claude --session-id ${id}` } : null)
  const b = createClaudeBackend({ runDir: join(tmp(), 'runs'), home: tmp(), spawnImpl, psImpl })
  const { id } = await b.dispatch({ prompt: 'go', directory: '/repo/alpha' })
  expect(() => b.attach({ id, directory: '/repo/alpha' })).toThrow(STILL_WORKING)
  alive = false
  expect(b.attach({ id, directory: '/repo/alpha' }).argv).toEqual(['claude', '--resume', id])
})

test('copilot refuses to attach while its own run or another lock holder is alive', async () => {
  let alive = true
  const stateDir = tmp()
  const spawnImpl = vi.fn(() => child(4242)) as any
  const psImpl = (pid: number) => {
    if (pid === 4242 && alive) return { startedAt: Date.now(), command: 'copilot --session-id session-1' }
    if (pid === 777) return { startedAt: Date.now(), command: 'copilot --resume=other-1' }
    return null
  }
  const b = createCopilotBackend({ spawnImpl, psImpl, stateDir, logDir: tmp(), randomUUIDImpl: () => 'session-1', pollMs: 5 })
  await b.dispatch({ prompt: 'go', directory: '/repo/alpha' })
  expect(() => b.attach({ id: 'session-1', directory: '/repo/alpha' })).toThrow(STILL_WORKING)
  alive = false
  expect(b.attach({ id: 'session-1', directory: '/repo/alpha' }).argv).toEqual(['copilot', '-C', '/repo/alpha', '--resume=session-1'])
  mkdirSync(join(stateDir, 'other-1'), { recursive: true })
  writeFileSync(join(stateDir, 'other-1', 'inuse.777.lock'), '777')
  expect(() => b.attach({ id: 'other-1', directory: '/repo/alpha' })).toThrow(STILL_WORKING)
})

// Fix 1: exit code null (SIGKILL / OOM) must trigger appendSyntheticResult. The old guard was
// `if (code)` which treats null as falsy, so signal-killed runs never got a terminal line.
test('claude writes synthetic result when child is killed by a signal (exit code null)', async () => {
  const runDir = join(tmp(), 'runs')
  let exitCallback: ((code: number | null) => void) | undefined
  const mockChild = {
    pid: 4242,
    on: vi.fn((event: string, cb: unknown) => {
      if (event === 'exit') exitCallback = cb as (code: number | null) => void
    }),
    unref: vi.fn(),
  }
  const spawnImpl = vi.fn(() => mockChild) as any
  const b = createClaudeBackend({ runDir, home: tmp(), spawnImpl, psImpl: () => null })
  const { id } = await b.dispatch({ prompt: 'go', directory: '/repo/alpha' })
  expect(exitCallback).toBeDefined()
  // Simulate SIGKILL: the Node exit event fires with code=null when the process was signaled.
  exitCallback!(null)
  const log = readFileSync(join(runDir, `${id}.jsonl`), 'utf8')
  const lines = log.trim().split('\n').filter(Boolean)
  const last = JSON.parse(lines[lines.length - 1])
  expect(last.type).toBe('result')
  expect(last.is_error).toBe(true)
})

// Fix 2: when fleetview restarts (or a different instance reads a dispatched run), there is no
// child process and no exit listener. The events() polling loop must detect that the run log still
// reads 'working' but the recorded pid is dead and write a synthetic terminal line.
test('claude events() appends synthetic result for a run that shows working but has a dead pid', async () => {
  const runDir = join(tmp(), 'runs')
  mkdirSync(runDir, { recursive: true })
  const id = randomUUID()
  // Simulate a run dispatched by a previous fleetview: meta exists, log has only the init line and the
  // start of one the kill cut short, which must not swallow the result (#351).
  writeFileSync(
    join(runDir, `${id}.json`),
    JSON.stringify({ id, directory: '/repo/alpha', pid: 9999, startedAt: Date.now() }),
    { mode: 0o600 },
  )
  writeFileSync(
    join(runDir, `${id}.jsonl`),
    JSON.stringify({ type: 'system', subtype: 'init', session_id: id }) + '\n{"type":"assis',
    { mode: 0o600 },
  )
  // pid 9999 is dead: psImpl returns null (confirmed dead, not 'unavailable').
  const psImpl = (_pid: number) => null as any
  const b = createClaudeBackend({ runDir, home: tmp(), spawnImpl: vi.fn() as any, psImpl, pollMs: 20 })
  const sub = b.events({ directory: '/repo/alpha' }, { onEvent: () => {} })
  await waitFor(() => readFileSync(join(runDir, `${id}.jsonl`), 'utf8').includes('"result"'))
  sub.stop()
  await sub.done
  const log = readFileSync(join(runDir, `${id}.jsonl`), 'utf8')
  const lines = log.trim().split('\n').filter(Boolean)
  const last = JSON.parse(lines[lines.length - 1])
  expect(last.type).toBe('result')
  expect(last.is_error).toBe(true)
})

// A run a previous fleetview dispatched: meta on disk (pid 9999), log holding only init. The clock
// moves `step` per read, 10s by default, so every poll is past the sweep's throttle. `during` runs once
// ps has been asked, and ten more polls follow. Returns the result lines in the log afterwards.
async function sweepRun(ps: (pid: number, id: string) => any, during?: (runDir: string, id: string) => void, step = 10_000) {
  const runDir = join(tmp(), 'runs')
  mkdirSync(runDir, { recursive: true })
  const id = randomUUID()
  writeFileSync(join(runDir, `${id}.json`), JSON.stringify({ id, directory: '/repo/alpha', pid: 9999, startedAt: Date.now() }), { mode: 0o600 })
  writeFileSync(join(runDir, `${id}.jsonl`), JSON.stringify({ type: 'system', subtype: 'init', session_id: id }) + '\n', { mode: 0o600 })
  let polls = 0 // the sweep reads the clock once per poll
  const psImpl = vi.fn((pid: number) => ps(pid, id))
  const b = createClaudeBackend({ runDir, home: tmp(), spawnImpl: vi.fn() as any, psImpl, pollMs: 1, now: () => ++polls * step })
  const sub = b.events({ directory: '/repo/alpha' }, { onEvent: () => {} })
  await waitFor(() => psImpl.mock.calls.length > 0)
  during?.(runDir, id)
  const seen = polls
  await waitFor(() => polls >= seen + 10)
  sub.stop()
  await sub.done
  return readFileSync(join(runDir, `${id}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'result')
}

test('the dead-pid sweep writes exactly one result across many polls (#258)', async () => {
  expect(await sweepRun(() => null)).toHaveLength(1)
})

test('a recycled pid (alive, another program, started well after the run) is a dead run (#258)', async () => {
  expect(await sweepRun(() => ({ startedAt: Date.now() + 60_000, command: '/usr/bin/some-daemon' }))).toHaveLength(1)
})

// ps can truncate argv, and a process can retitle itself: a pid that started with the run is the run.
test('a live pid that started with the run is left alone even when its argv does not name it (#258)', async () => {
  expect(await sweepRun(() => ({ startedAt: Date.now(), command: 'claude' }))).toHaveLength(0)
})

test('the sweep leaves a run alone while ps cannot say, or the pid is still this run (#258)', async () => {
  expect(await sweepRun(() => 'unavailable')).toHaveLength(0)
  expect(await sweepRun((_pid, id) => ({ startedAt: 1, command: `claude -p --session-id ${id}` }))).toHaveLength(0)
})

// #351: ps is a synchronous fork on the render thread, so not one per poll.
test('the sweep asks ps about a run once per window, not once per poll', async () => {
  const ps = vi.fn(() => 'unavailable')
  await sweepRun(ps, undefined, 1)
  expect(ps).toHaveBeenCalledTimes(1)
})

// Another instance resumed the session: meta.json now names a new live pid and the log has a fresh
// init. This instance cached the old pid, which has since exited; the sweep must read the new one.
test('the sweep reads the pid from disk, not a cached one another instance replaced (#258)', async () => {
  let resumed = false
  const results = await sweepRun(
    (pid, id) => (pid === (resumed ? 7777 : 9999) ? { startedAt: 1, command: `claude --resume ${id}` } : null),
    (runDir, id) => {
      writeFileSync(join(runDir, `${id}.json`), JSON.stringify({ id, directory: '/repo/alpha', pid: 7777, startedAt: Date.now() }), { mode: 0o600 })
      resumed = true
    },
  )
  expect(results).toHaveLength(0)
})

// #259 item 6: another fleetview resumed this session, so meta.json names a new, live pid. This
// instance cached the first run's pid at dispatch; attach and prompt must see the live one.
test('claude attach and prompt read the pid another instance wrote, not the cached one', async () => {
  const runDir = join(tmp(), 'runs')
  let sessionId = ''
  const psImpl = (pid: number) => (pid === 9999 ? { startedAt: Date.now(), command: `claude --resume ${sessionId}` } : null)
  const b = createClaudeBackend({ runDir, home: tmp(), spawnImpl: vi.fn(() => child(4242)) as any, psImpl })
  const { id } = await b.dispatch({ prompt: 'go', directory: '/repo/alpha' })
  sessionId = id
  writeFileSync(join(runDir, `${id}.json`), JSON.stringify({ id, directory: '/repo/alpha', pid: 9999, startedAt: 0 }), { mode: 0o600 })
  expect(() => b.attach({ id, directory: '/repo/alpha' })).toThrow(STILL_WORKING)
  await expect(b.prompt(id, 'more', '/repo/alpha')).rejects.toThrow(STILL_WORKING)
})

// #337: what has to be true before a run's worktree may go. `left` is what still exists of the run.
test('endRun waits until nothing of the run is left, then asks once more', async () => {
  const left = vi.fn(() => (left.mock.calls.length < 4 ? [42] : []))
  const abort = vi.fn(async () => (abort.mock.calls.length === 1 ? { aborted: true, left } : { aborted: false }))
  const onWait = vi.fn()
  expect(await endRun({ abort }, 'x', '/repo', { onWait })).toBe(true)
  expect(abort).toHaveBeenCalledTimes(2)
  expect(left).toHaveBeenCalledTimes(4)
  expect(onWait).toHaveBeenCalled()
})

test('endRun waits for what an earlier stop left before it asks for itself', async () => {
  let left = [42]
  const abort = vi.fn(async () => ({ aborted: false }))
  const onWait = () => {
    expect(abort).not.toHaveBeenCalled()
    left = []
  }
  expect(await endRun({ abort }, 'x', '/repo', { left: () => left, onWait })).toBe(true)
  expect(abort).toHaveBeenCalledTimes(1)
  await expect(endRun({ abort }, 'x', '/repo', { left: () => [42], waitMs: 0 })).rejects.toThrow('pid 42 still running')
})

test('endRun gives up on a run that ignores the stop, naming what is left', async () => {
  const ignoring = (pids: number[]) => endRun({ abort: async () => ({ aborted: true, left: () => pids }) }, 'x', '/repo', { waitMs: 0 })
  await expect(ignoring([42])).rejects.toThrow(/^pid 42 still running$/)
  await expect(ignoring([42, 43, 44, 45])).rejects.toThrow(/^pid 42, 43 \+2 still running$/)
})

test('endRun passes on why a run could not be stopped, and says when there was none', async () => {
  await expect(endRun({ abort: () => Promise.reject(new Error('kill EPERM')) }, 'x', '/repo')).rejects.toThrow('kill EPERM')
  expect(await endRun({ abort: async () => ({ aborted: false }) }, 'x', '/repo')).toBe(false)
})

// The run it could stop is gone; the other process on the session's lock may still be using the worktree.
test('endRun reports an unsure process only once the run it signalled is gone', async () => {
  const stateDir = tmp()
  mkdirSync(join(stateDir, 'two'))
  for (const pid of [4000001, 4000002]) writeFileSync(join(stateDir, 'two', `inuse.${pid}.lock`), '')
  let live = true
  const killImpl = vi.fn(() => { live = false })
  const psImpl = (pid: number) => (pid === 4000002 ? { startedAt: 0, command: 'copilot' } : live ? { startedAt: 0, command: 'copilot --resume=two' } : null)
  const b = createCopilotBackend({ stateDir, logDir: tmp(), killImpl, psImpl })
  await expect(endRun(b, 'two', '/repo/alpha')).rejects.toThrow('pid 4000002 may be its run')
  expect(killImpl.mock.calls).toEqual([[4000001, 'SIGTERM']])
})

// No usable ps: the pid can't be verified, so it gets one signal and only its existence is watched.
test('a stop without ps sends one SIGTERM, records one stop, and waits for the leader', async () => {
  const runDir = join(tmp(), 'runs')
  const run = spawn('bash', ['-c', "trap 'sleep 0.6; exit 0' TERM; echo ready; while :; do sleep 0.05; done"], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  await new Promise((r) => run.stdout!.once('data', r))
  const killImpl = vi.fn((pid: number, signal?: NodeJS.Signals | 0) => void process.kill(pid, signal))
  const b = createClaudeBackend({ runDir, home: tmp(), spawnImpl: vi.fn(() => child(run.pid!)) as any, killImpl })
  const { id } = await b.dispatch({ prompt: 'go', directory: '/repo/alpha' })
  vi.stubEnv('PATH', tmp())
  try {
    expect(await endRun(b, id, '/repo/alpha')).toBe(true)
  } finally {
    vi.unstubAllEnvs()
  }
  expect(run.exitCode).toBe(0) // it had exited by the time endRun said so
  expect(killImpl.mock.calls.filter((c) => c[1] === 'SIGTERM')).toEqual([[-run.pid!, 'SIGTERM']])
  expect(readFileSync(join(runDir, `${id}.jsonl`), 'utf8').match(/aborted/g)).toHaveLength(1)
})

// A resume whose spawn failed records no pid; its row read `working` until the log was reaped.
test('the sweep ends a working run that never had a pid', async () => {
  const results = await sweepRun(
    () => ({ startedAt: 1, command: 'claude' }),
    (runDir, id) => writeFileSync(join(runDir, `${id}.json`), JSON.stringify({ id, directory: '/repo/alpha', pid: null, startedAt: Date.now() }), { mode: 0o600 }),
  )
  expect(results).toHaveLength(1)
})
