import { test, expect } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { psInfo, sameRun } from '../src/backends/ps.ts'
import { waitFor } from './helpers.ts'

// The one place the real `ps` invocation runs in the suite: every backend abort test injects a fake
// psImpl, so without this the lstart parse and the format string would ship with zero runnable
// check. CI runs on ubuntu and macos, which are the two ps dialects fleetview supports.
test('psInfo reads the live start time and command of a real process', () => {
  const info = psInfo(process.pid)
  expect(info).not.toBe('unavailable')
  expect(info).not.toBeNull()
  const { startedAt, command } = info as Exclude<typeof info, 'unavailable' | null>
  // This very node process: it started when it started, give or take lstart's one-second
  // resolution against however long the suite has been running.
  expect(command).toContain('node')
  expect(Math.abs(startedAt - (Date.now() - process.uptime() * 1000))).toBeLessThan(5_000)
})

// A ps that exists but rejects the option string (busybox has neither -o nor lstart) exits
// non-zero exactly like one reporting a dead pid — the tiebreak is signal 0 against the pid, and a
// live pid must come back 'unavailable' (kill anyway), never null (refuse forever).
test('psInfo reports unavailable, not dead, when ps cannot answer about a live pid', () => {
  const stubDir = mkdtempSync(join(tmpdir(), 'fleetview-ps-stub-'))
  writeFileSync(join(stubDir, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const path = process.env.PATH
  process.env.PATH = stubDir
  try {
    expect(psInfo(process.pid)).toBe('unavailable')
    // The same broken ps asked about a pid that is genuinely gone: the tiebreak fails too → dead.
    expect(psInfo(2 ** 22 + 7)).toBeNull()
  } finally {
    process.env.PATH = path
  }
})

// kill(2) wildcards: 0 signals the caller's own process group and -1 everything signalable — a
// corrupt meta or planted lock must read as dead, never reach the tiebreak probe or a SIGTERM.
test('psInfo refuses non-positive pids as dead', () => {
  expect(psInfo(0)).toBeNull()
  expect(psInfo(-1)).toBeNull()
  expect(psInfo(1.5)).toBeNull()
})

test('psInfo reports a dead pid as null, not unavailable', () => {
  // pid 1 always exists but is never ours to see fail; an absurdly high pid never exists. macOS ps
  // rejects it loudly (to the stderr psInfo drops), Linux ps just finds nothing — both exit
  // non-zero, which is the "no such process" answer.
  expect(psInfo(2 ** 22 + 7)).toBeNull()
})

// The parent (sleep, after the exec) never reaps its child, as a hung fleetview would not.
test('psInfo reports a zombie as dead: it has exited, only its parent has not noticed', async () => {
  const parent = spawn('bash', ['-c', 'sleep 0.2 & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    const pid = Number(await new Promise<string>((resolve) => parent.stdout!.once('data', (d) => resolve(String(d)))))
    await waitFor(() => psInfo(pid) === null)
  } finally {
    parent.kill('SIGKILL')
  }
})

// Claude's argv can hold anything a user typed, and a run read as dead loses its worktree.
test('psInfo does not take "<defunct>" in the arguments for a zombie', async () => {
  const child = spawn('bash', ['-c', 'while :; do sleep 0.05; done', 'why is it <defunct>'], { stdio: 'ignore' })
  try {
    await waitFor(() => (psInfo(child.pid!) as { command?: string })?.command?.endsWith('<defunct>'))
  } finally {
    child.kill('SIGKILL')
  }
})

// The abort guard both process-backed backends share: only argv naming the session is accepted as
// identity; unverifiable ('unavailable') passes, finished (null) and mismatched argv refuse.
test('sameRun accepts only a live process whose argv carries the id, or an unverifiable ps', () => {
  expect(sameRun({ startedAt: 0, command: 'claude --resume abc-123 -p' }, 'abc-123')).toBe(true)
  expect(sameRun({ startedAt: 0, command: 'claude --resume other-id -p' }, 'abc-123')).toBe(false)
  expect(sameRun({ startedAt: 0, command: '' }, 'abc-123')).toBe(false) // ps answered but shows no argv
  expect(sameRun(null, 'abc-123')).toBe(false) // the run already finished
  expect(sameRun('unavailable', 'abc-123')).toBe(true) // unverifiable is not verified-stale
})

// #281: BSD ps cuts the command to $COLUMNS without -ww, and the session id sits at the end of a
// long argv, so a live run read as "not this run".
test('psInfo reads the whole argv even when COLUMNS is narrow', async () => {
  const { spawn } = await import('node:child_process')
  const marker = `session-${'x'.repeat(200)}-end`
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)', marker], { stdio: 'ignore' })
  const before = process.env.COLUMNS
  process.env.COLUMNS = '40'
  try {
    await new Promise((r) => setTimeout(r, 200))
    const info = psInfo(child.pid!)
    expect((info as { command: string }).command).toContain(marker)
  } finally {
    if (before === undefined) delete process.env.COLUMNS
    else process.env.COLUMNS = before
    child.kill()
  }
})
