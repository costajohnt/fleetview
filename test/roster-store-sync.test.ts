import { test, expect, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadRoster, saveRoster } from '../src/roster-store.ts'
import { withFileLock } from '../src/paths.ts'

const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'fleetview-roster-sync-')), 'roster.json')

// L10: a stale lock is moved aside atomically and the holder proceeds; nothing is left behind.
test('a stale lock is broken and leaves no lock or aside file', () => {
  const file = tmpFile()
  saveRoster(file, { groupBy: 'state', sessions: [], collapsed: [] })
  writeFileSync(`${file}.lock`, '')
  const old = (Date.now() - 60_000) / 1000
  utimesSync(`${file}.lock`, old, old)
  // #185: broken on sight, not waited out — pinned as "never slept" rather than a wall-clock bound.
  const sleep = vi.spyOn(Atomics, 'wait')
  try {
    expect(withFileLock(file, () => 'ran')).toBe('ran')
    expect(sleep).not.toHaveBeenCalled()
  } finally {
    sleep.mockRestore()
  }
  expect(readdirSync(join(file, '..')).filter((f) => f.includes('.lock'))).toEqual([])
  expect(loadRoster(file).sessions).toEqual([])
})

// #270: a live holder that outlasts the deadline (stale threshold + margin) is not waited on
// forever: the write falls through unlocked and the holder's lock is left alone. The lock's mtime
// is in the future so it never looks stale, and Date.now steps 1s per call so the ~6s deadline
// passes in a few iterations. If the waiter never gives up, the fake holder releases after 200
// clock reads, so a missing deadline shows up as the waiter taking the lock rather than a hang.
test('a lock held past the deadline falls through to an unlocked write, leaving the holder\'s lock', () => {
  const file = tmpFile()
  const lock = `${file}.lock`
  writeFileSync(lock, 'holder')
  const future = (Date.now() + 3_600_000) / 1000
  utimesSync(lock, future, future)
  let t = Date.now()
  let reads = 0
  const now = vi.spyOn(Date, 'now').mockImplementation(() => {
    if (++reads === 200) rmSync(lock)
    return (t += 1000)
  })
  const sleep = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
  try {
    expect(withFileLock(file, () => readFileSync(lock, 'utf8'))).toBe('holder')
    expect(sleep).toHaveBeenCalled()
  } finally {
    now.mockRestore()
    sleep.mockRestore()
  }
  expect(readFileSync(lock, 'utf8')).toBe('holder')
})
