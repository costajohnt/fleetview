import { test, expect, vi } from 'vitest'
import { mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadRoster, saveRoster, withRosterLock } from '../src/roster-store.ts'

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
    expect(withRosterLock(file, () => 'ran')).toBe('ran')
    expect(sleep).not.toHaveBeenCalled()
  } finally {
    sleep.mockRestore()
  }
  expect(readdirSync(join(file, '..')).filter((f) => f.includes('.lock'))).toEqual([])
  expect(loadRoster(file).sessions).toEqual([])
})
