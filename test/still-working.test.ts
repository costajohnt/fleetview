import { test, expect, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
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
  // Simulate a run dispatched by a previous fleetview: meta exists, log has only the init line.
  writeFileSync(
    join(runDir, `${id}.json`),
    JSON.stringify({ id, directory: '/repo/alpha', pid: 9999, startedAt: Date.now() }),
    { mode: 0o600 },
  )
  writeFileSync(
    join(runDir, `${id}.jsonl`),
    JSON.stringify({ type: 'system', subtype: 'init', session_id: id }) + '\n',
    { mode: 0o600 },
  )
  // pid 9999 is dead: psImpl returns null (confirmed dead, not 'unavailable').
  const psImpl = (_pid: number) => null as any
  const b = createClaudeBackend({ runDir, home: tmp(), spawnImpl: vi.fn() as any, psImpl, pollMs: 20 })
  const sub = b.events({ directory: '/repo/alpha' }, { onEvent: () => {} })
  // Allow at most a few poll cycles for the dead-pid detection to fire.
  await new Promise<void>((r) => setTimeout(r, 100))
  sub.stop()
  await sub.done
  const log = readFileSync(join(runDir, `${id}.jsonl`), 'utf8')
  const lines = log.trim().split('\n').filter(Boolean)
  const last = JSON.parse(lines[lines.length - 1])
  expect(last.type).toBe('result')
  expect(last.is_error).toBe(true)
})

// A run a previous fleetview dispatched: meta on disk (pid 9999), log holding only init. The clock
// moves 10s per read, so every poll is past the sweep's throttle. `during` runs between polls.
// Returns the result lines in the log afterwards.
async function sweepRun(ps: (pid: number, id: string) => any, during?: (runDir: string, id: string) => void) {
  const runDir = join(tmp(), 'runs')
  mkdirSync(runDir, { recursive: true })
  const id = randomUUID()
  writeFileSync(join(runDir, `${id}.json`), JSON.stringify({ id, directory: '/repo/alpha', pid: 9999, startedAt: Date.now() }), { mode: 0o600 })
  writeFileSync(join(runDir, `${id}.jsonl`), JSON.stringify({ type: 'system', subtype: 'init', session_id: id }) + '\n', { mode: 0o600 })
  let clock = 0
  const b = createClaudeBackend({ runDir, home: tmp(), spawnImpl: vi.fn() as any, psImpl: (pid: number) => ps(pid, id), pollMs: 10, now: () => (clock += 10_000) })
  const sub = b.events({ directory: '/repo/alpha' }, { onEvent: () => {} })
  await new Promise<void>((r) => setTimeout(r, 60))
  during?.(runDir, id)
  await new Promise<void>((r) => setTimeout(r, 100))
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

// #337: what has to be true before a run's worktree may go. `alive` is what attach() reports.
const run = (alive: () => boolean, abort: () => Promise<unknown>) => ({
  abort: vi.fn(abort),
  attach: vi.fn(() => {
    if (alive()) throw new Error(STILL_WORKING)
    return { argv: [], env: {}, survivesDetach: false }
  }),
})

test('endRun waits for a stopped run to exit, and signals it once', async () => {
  let checks = 0
  const b = run(() => ++checks < 3, async () => ({ aborted: checks === 0 }))
  expect(await endRun(b, 'x', '/repo')).toBe(true)
  expect(checks).toBe(3)
  expect(b.abort).toHaveBeenCalledTimes(2) // the stop, then the check that nothing is left
})

test('endRun gives up on a run that ignores the stop', async () => {
  await expect(endRun(run(() => true, async () => ({ aborted: true })), 'x', '/repo', 300)).rejects.toThrow('has not exited yet')
})

test('endRun does not take "nothing signalled" for "nothing running"', async () => {
  await expect(endRun(run(() => true, async () => ({ aborted: false })), 'x', '/repo')).rejects.toThrow('could not be stopped')
  expect(await endRun(run(() => false, async () => ({ aborted: false })), 'x', '/repo')).toBe(false)
})

// Without a usable ps, attach() never refuses; only abort() can see that the process is gone.
test('endRun keeps asking abort when attach cannot tell', async () => {
  let left = 2
  expect(await endRun(run(() => false, async () => ({ aborted: left-- > 0 })), 'x', '/repo')).toBe(true)
  left = Infinity
  await expect(endRun(run(() => false, async () => ({ aborted: left-- > 0 })), 'x', '/repo', 300)).rejects.toThrow('has not exited yet')
})
