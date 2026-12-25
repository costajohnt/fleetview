import { test, expect } from 'vitest'
import { mkdtempSync, writeFileSync, readdirSync, mkdirSync, rmdirSync, existsSync, rmSync, utimesSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadRoster, saveRoster, hasSession, makePersistRoster, diffRoster, applyRosterOps, commitRosterOps, withMember, withoutMember } from '../src/roster-store.ts'
import type { Roster } from '../src/roster-store.ts'
import { waitFor } from './helpers.ts'

const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'fleetview-roster-')), 'roster.json')

test('loadRoster returns default shape when file missing', () => {
  expect(loadRoster(tmpFile())).toEqual({ groupBy: 'state', sessions: [], collapsed: [] })
})

test('saveRoster + loadRoster roundtrip', () => {
  const file = tmpFile()
  const roster: any = { groupBy: 'state', sessions: [{ worktree: '/x', id: 's1', addedAt: 100 }], collapsed: ['state:idle'] }
  saveRoster(file, roster)
  expect(loadRoster(file)).toEqual(roster)
})

// A roster.json written before groups could be collapsed still loads, and gains the field.
test('a roster from before collapsing is read as having nothing collapsed', () => {
  const file = tmpFile()
  saveRoster(file, { groupBy: 'project', sessions: [{ worktree: '/x', id: 's1', addedAt: 1 }] } as any)
  expect(loadRoster(file)).toEqual({
    groupBy: 'project',
    sessions: [{ worktree: '/x', id: 's1', addedAt: 1 }],
    collapsed: [],
  })
})

test('a collapsed list of the wrong shape is tolerated as nothing collapsed', () => {
  const file = tmpFile()
  saveRoster(file, { groupBy: 'state', sessions: [], collapsed: { nope: true } } as any)
  expect(loadRoster(file).collapsed).toEqual([])
  saveRoster(file, { groupBy: 'state', sessions: [], collapsed: ['ok', 7, null] } as any)
  expect(loadRoster(file).collapsed).toEqual(['ok'])
})

test('loadRoster returns default roster on corrupt JSON and sets aside the bad file', () => {
  const file = tmpFile()
  writeFileSync(file, '{ truncated')
  expect(loadRoster(file)).toEqual({ groupBy: 'state', sessions: [], collapsed: [] })
  // The bad file must have been renamed aside so nothing is silently discarded.
  expect(existsSync(file)).toBe(false)
  expect(existsSync(`${file}.corrupt`)).toBe(true)
})

test('saveRoster writes atomically: no leftover .tmp, content roundtrips', () => {
  const file = tmpFile()
  const roster: any = { groupBy: 'state', sessions: [{ worktree: '/x', id: 's1', addedAt: 100 }], collapsed: [] }
  saveRoster(file, roster)
  expect(loadRoster(file)).toEqual(roster)
  const leftovers = readdirSync(join(file, '..')).filter((f) => f.endsWith('.tmp'))
  expect(leftovers).toEqual([])
})

test.each([
  ['null', 'null'],
  ['an array', '[]'],
  ['a string', '"x"'],
])('loadRoster of %s parses to default shape', (_label, contents) => {
  const file = tmpFile()
  writeFileSync(file, contents)
  expect(loadRoster(file)).toEqual({ groupBy: 'state', sessions: [], collapsed: [] })
})

test('hasSession checks membership by worktree+id', () => {
  const roster: any = { groupBy: 'state', sessions: [{ worktree: '/x', id: 's1', addedAt: 1 }] }
  expect(hasSession(roster, '/x', 's1')).toBe(true)
  expect(hasSession(roster, '/x', 's2')).toBe(false)
  expect(hasSession(roster, '/y', 's1')).toBe(false)
})

test.each([
  ['{}', '{}'],
  ['sessions not an array', '{"sessions":{}}'],
])('loadRoster of %s parses to default shape (M1)', (_label, contents) => {
  const file = tmpFile()
  writeFileSync(file, contents)
  expect(loadRoster(file)).toEqual({ groupBy: 'state', sessions: [], collapsed: [] })
})

// #264: one corrupt-file policy for every state file. Parseable JSON that is not a roster is set
// aside like bad JSON, not kept in place and read as empty.
test.each([
  ['null', 'null'],
  ['an array', '[]'],
  ['{}', '{}'],
  ['sessions not an array', '{"sessions":{}}'],
])('loadRoster sets aside %s, the same as bad JSON (#264)', (_label, contents) => {
  const file = tmpFile()
  writeFileSync(file, contents)
  loadRoster(file)
  expect(existsSync(`${file}.corrupt`)).toBe(true)
  expect(existsSync(file)).toBe(false)
})

test('loadRoster falls back to groupBy "state" on an invalid groupBy value (M1)', () => {
  const file = tmpFile()
  writeFileSync(file, '{"groupBy":"bogus","sessions":[]}')
  expect(loadRoster(file)).toEqual({ groupBy: 'state', sessions: [], collapsed: [] })
  expect(existsSync(`${file}.corrupt`)).toBe(false) // a roster with a bad field is normalised, not set aside
})


// #70: the interactive App rewrote roster.json from a snapshot loaded at mount, so a `fleetview bg`
// append from another terminal vanished on the next pin/collapse/TTL-clean write. Persistence is now
// by operation: each change writes only what it changed, onto a fresh read under the lock.
const member = (id: any, extra: any = {}) => ({ worktree: '/x', id, addedAt: 1, ...extra })
const rosterOf = (...sessions: any[]): any => ({ groupBy: 'state', sessions, collapsed: [] })

// One running instance, the way App drives makePersistRoster: state loaded at mount, each change an
// updater whose ops are diffed from the two states, and `sync` applying reload authoritatively to
// the members (view fields stay this instance's) as use-discovery's syncRoster does.
const instance = (file: string) => {
  const persist = makePersistRoster({ file })
  let state: Roster = loadRoster(file)
  return {
    persist,
    get state() { return state },
    change(fn: (r: Roster) => Roster) {
      const next = fn(state)
      persist(next, diffRoster(state, next))
      state = next
    },
    sync() {
      const disk = persist.reload()
      if (disk) state = { ...state, sessions: disk.sessions }
    },
  }
}
const patchMember = (id: string, extra: Record<string, unknown>) => (r: Roster): Roster => ({
  ...r,
  sessions: r.sessions.map((m) => (m.id === id ? { ...m, ...extra } : m)),
})
const ids = (file: string) => loadRoster(file).sessions.map((s) => s.id)

test('diffRoster states only what changed', () => {
  const before = rosterOf(member('a'), member('b', { pinned: true, prompt: 'p' }))
  expect(diffRoster(before, before)).toEqual([])
  expect(diffRoster(before, patchMember('a', { pinned: true })(before))).toEqual([
    { op: 'patch', worktree: '/x', id: 'a', set: { pinned: true }, unset: [] },
  ])
  const { prompt, ...bare } = before.sessions[1]
  expect(diffRoster(before, rosterOf(member('a'), bare))).toEqual([{ op: 'patch', worktree: '/x', id: 'b', set: {}, unset: ['prompt'] }])
  expect(diffRoster(before, rosterOf(member('b', { pinned: true, prompt: 'p' }), member('c')))).toEqual([
    { op: 'remove', worktree: '/x', id: 'a' },
    { op: 'add', member: member('c') },
  ])
  expect(diffRoster(before, { ...before, collapsed: ['state:idle'] })).toEqual([{ op: 'view', set: { collapsed: ['state:idle'] } }])
})

test('applyRosterOps never resurrects: a patch or remove of a missing member is a no-op', () => {
  const r = rosterOf(member('a'))
  const out = applyRosterOps(r, [
    { op: 'patch', worktree: '/x', id: 'gone', set: { pinned: true }, unset: [] },
    { op: 'remove', worktree: '/x', id: 'gone' },
    { op: 'add', member: member('a', { pinned: true }) }, // already present: withMember's no-op
  ])
  expect(out.sessions).toEqual([member('a')])
})

test('makePersistRoster keeps a member another process added since mount (#70)', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('existing')))
  const tui = instance(file)
  commitRosterOps(file, [{ op: 'add', member: member('from-bg') }]) // `fleetview bg` in another terminal
  tui.change(patchMember('existing', { pinned: true })) // a pin in the running instance
  expect(loadRoster(file).sessions).toEqual([member('existing', { pinned: true }), member('from-bg')])
})

test('makePersistRoster keeps a member this instance deleted deleted', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('a'), member('b')))
  const tui = instance(file)
  tui.change((r) => withoutMember(r, '/x', 'b')) // ^x removed b
  expect(ids(file)).toEqual(['a'])
  tui.change(patchMember('a', { pinned: true })) // and a later write must not resurrect it
  expect(ids(file)).toEqual(['a'])
})

test('makePersistRoster never deletes a foreign addition on later writes (#70)', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('existing')))
  const tui = instance(file)
  commitRosterOps(file, [{ op: 'add', member: member('from-bg') }])
  tui.change(patchMember('existing', { pinned: true }))
  tui.change(patchMember('existing', { pinned: false }))
  expect(ids(file)).toEqual(['existing', 'from-bg'])
})

// #177: a member synced in through reload, then removed here, must leave the file.
test('makePersistRoster removes a member synced in by reload when this instance drops it (#177)', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('existing')))
  const tui = instance(file)
  commitRosterOps(file, [{ op: 'add', member: member('from-bg') }])
  tui.sync()
  expect(tui.state.sessions.map((m) => m.id)).toEqual(['existing', 'from-bg'])
  tui.change((r) => withoutMember(r, '/x', 'from-bg')) // ^x
  expect(ids(file)).toEqual(['existing'])
  tui.sync()
  expect(tui.state.sessions.map((m) => m.id)).toEqual(['existing']) // and no sync brings it back
})

// A roster.json that is gone, torn or not a roster says nothing about who is in the fleet. reload is
// authoritative for a readable file, so it must answer "no news" here: answering an empty roster
// would drop every member the running instance holds. It also writes the running roster back right
// away, so a CLI writer that lands before this instance's next change finds the roster, not nothing.
const damages: Array<[string, (file: string) => void]> = [
  ['invalid JSON', (file) => writeFileSync(file, '{"groupBy": "state", "sessions": [')],
  ['a deleted file', (file) => rmSync(file)],
  ['a file that is not a roster', (file) => writeFileSync(file, '{"sessions": {}}')],
]
for (const [what, damage] of damages) {
  test(`a running roster survives ${what}: reload is no news and restores the file at once`, () => {
    const file = tmpFile()
    saveRoster(file, rosterOf(member('s1'), member('s2'), member('s3')))
    const tui = instance(file)
    damage(file)
    expect(tui.persist.reload()).toBeNull()
    expect(ids(file)).toEqual(['s1', 's2', 's3']) // repaired without waiting for a change
    tui.sync()
    expect(tui.state.sessions.map((m) => m.id)).toEqual(['s1', 's2', 's3'])
    tui.change((r) => withMember(r, '/x', 's4'))
    expect(ids(file)).toEqual(['s1', 's2', 's3', 's4'])
    tui.sync()
    expect(tui.state.sessions.map((m) => m.id)).toEqual(['s1', 's2', 's3', 's4'])
  })

  // Reviewer's case: the damage is noticed (a poll tick) before a `fleetview add` from another
  // terminal, so the add lands on a restored roster instead of replacing the fleet with one member.
  test(`a CLI add after ${what} keeps the running roster`, () => {
    const file = tmpFile()
    saveRoster(file, rosterOf(member('s1'), member('s2'), member('s3')))
    const tui = instance(file)
    damage(file)
    tui.sync() // the next poll tick
    commitRosterOps(file, [{ op: 'add', member: member('s4') }])
    expect(ids(file)).toEqual(['s1', 's2', 's3', 's4'])
    tui.sync()
    expect(tui.state.sessions.map((m) => m.id)).toEqual(['s1', 's2', 's3', 's4'])
  })
}

// A valid roster another writer put in place between the damage and the restore is left alone.
test('the restore does not overwrite a roster another writer has already put back', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('s1'), member('s2')))
  const tui = instance(file)
  rmSync(file)
  commitRosterOps(file, [{ op: 'add', member: member('other') }]) // a CLI add creates a fresh file first
  expect(tui.persist.reload()?.sessions.map((m) => m.id)).toEqual(['other'])
})

// A restore of a deleted file must leave the file stamped as seen. Unstamped, lastStamp stays at the
// missing file's '' and a second deletion before the next poll has read the restored file looks
// unchanged: nothing is restored, and a CLI add then leaves only its own member.
test('a roster.json deleted twice in a row is restored both times', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('s1'), member('s2'), member('s3')))
  const tui = instance(file)
  rmSync(file)
  tui.sync()
  expect(ids(file)).toEqual(['s1', 's2', 's3'])
  rmSync(file)
  tui.sync()
  expect(existsSync(file)).toBe(true)
  expect(ids(file)).toEqual(['s1', 's2', 's3'])
  commitRosterOps(file, [{ op: 'add', member: member('s4') }])
  tui.sync()
  expect(tui.state.sessions.map((m) => m.id)).toEqual(['s1', 's2', 's3', 's4'])
})

// #360: what goes back is what this instance last wrote or read, not the roster it mounted with.
test.each<[string, (file: string, tui: ReturnType<typeof instance>) => void]>([
  ['a change of its own', (_file, tui) => tui.change((r) => withMember(r, '/x', 'late'))],
  ["another writer's change it has read", (file, tui) => {
    commitRosterOps(file, [{ op: 'add', member: member('late') }])
    tui.sync()
  }],
])('a roster.json deleted after %s is restored with it', (_what, change) => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('s1')))
  const tui = instance(file)
  change(file, tui)
  expect(ids(file)).toEqual(['s1', 'late'])
  rmSync(file)
  tui.sync()
  expect(ids(file)).toEqual(['s1', 'late'])
})

test('a change that adds nothing still restores a deleted roster.json from the running roster', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('s1'), member('s2')))
  const tui = instance(file)
  rmSync(file)
  tui.change(patchMember('s1', { pinned: true }))
  expect(loadRoster(file).sessions).toEqual([member('s1', { pinned: true }), member('s2')])
})

// The CLI writers hold no roster of their own, so a missing or unreadable file is all there is.
test('commitRosterOps without a fallback still starts from an empty roster when the file is gone', () => {
  const file = tmpFile()
  expect(commitRosterOps(file, [{ op: 'add', member: member('a') }])).toBe(true)
  expect(ids(file)).toEqual(['a'])
})

test('makePersistRoster writes this instance\'s field edits', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('a'), member('b')))
  const tui = instance(file)
  tui.change((r) => ({ ...r, sessions: [member('a', { rank: 1, pinned: true }), member('b', { rank: 0 })] }))
  expect(loadRoster(file).sessions).toEqual([member('a', { rank: 1, pinned: true }), member('b', { rank: 0 })])
})

test('makePersistRoster keeps concurrent additions from two instances', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('existing')))
  const one = instance(file)
  const two = instance(file)
  one.change((r) => withMember(r, '/x', 'from-one'))
  two.change((r) => withMember(r, '/x', 'from-two'))
  expect(ids(file)).toEqual(['existing', 'from-one', 'from-two'])
})

// --- two instances on one file: neither clobbers the other, each sees the other after a reload ---

// Bug 1: the merge let this instance's whole in-memory object win for every member it held, so B's
// stale unpinned s1 was written over A's pin when B pinned s2.
test('two instances: pins of different members both survive, in either order', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('s1'), member('s2')))
  const a = instance(file)
  const b = instance(file)
  a.change(patchMember('s1', { pinned: true }))
  b.change(patchMember('s2', { pinned: true })) // b still holds s1 unpinned
  expect(loadRoster(file).sessions).toEqual([member('s1', { pinned: true }), member('s2', { pinned: true })])
  b.change(patchMember('s2', { pinned: false }))
  a.change(patchMember('s1', { pinned: false }))
  a.change(patchMember('s1', { pinned: true })) // a still holds s2 pinned; must not re-pin it
  expect(loadRoster(file).sessions).toEqual([member('s1', { pinned: true }), member('s2', { pinned: false })])
})

test('two instances: a reorder writes only rank and leaves the other\'s pin and prompt alone', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('s1'), member('s2'), member('s3')))
  const a = instance(file)
  const b = instance(file)
  a.change(patchMember('s1', { pinned: true, prompt: 'fix it' }))
  // Shift+↓ in b: the rank materialised on every member of the group, s1 included
  b.change((r) => ({ ...r, sessions: r.sessions.map((m) => ({ ...m, rank: { s1: 1, s2: 0, s3: 2 }[m.id] })) }))
  expect(loadRoster(file).sessions).toEqual([
    member('s1', { pinned: true, prompt: 'fix it', rank: 1 }),
    member('s2', { rank: 0 }),
    member('s3', { rank: 2 }),
  ])
})

// Bug 2: reload was additions-only, so B never learned of A's removal, and B's next write appended
// the member back because it was in B's snapshot and not on disk.
test('two instances: a removal in one is not resurrected by the other\'s next write', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('s1'), member('s2')))
  const a = instance(file)
  const b = instance(file)
  a.change((r) => withoutMember(r, '/x', 's1')) // ^x in a
  b.change(patchMember('s2', { pinned: true })) // b still holds s1
  b.change(patchMember('s1', { pinned: true })) // even an edit of s1 itself must not bring it back
  expect(loadRoster(file).sessions).toEqual([member('s2', { pinned: true })])
})

test('two instances: each sees the other\'s additions, removals and field edits after a reload', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('s1'), member('s2')))
  const a = instance(file)
  const b = instance(file)
  a.change((r) => withMember(r, '/x', 's3'))
  a.change((r) => withoutMember(r, '/x', 's1'))
  a.change(patchMember('s2', { pinned: true, rank: 0 }))
  b.sync()
  expect(b.state.sessions).toEqual([member('s2', { pinned: true, rank: 0 }), expect.objectContaining({ id: 's3' })])
  b.change(patchMember('s3', { prompt: 'from b' }))
  b.change((r) => withoutMember(r, '/x', 's2'))
  a.sync()
  expect(a.state.sessions).toEqual([expect.objectContaining({ id: 's3', prompt: 'from b' })])
  expect(a.state).toEqual({ ...b.state })
})

// Bug 3: every write rewrote groupBy/collapsed from its own snapshot, so a pin in one terminal
// reverted the grouping another had just chosen.
test('two instances: a member change in one does not rewrite the other\'s groupBy/collapsed', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('s1')))
  const a = instance(file)
  const b = instance(file)
  a.change((r) => ({ ...r, groupBy: 'project', collapsed: ['project:/x'] }))
  b.change(patchMember('s1', { pinned: true }))
  expect(loadRoster(file)).toEqual({ groupBy: 'project', collapsed: ['project:/x'], sessions: [member('s1', { pinned: true })] })
  // View state stays each terminal's own while it runs: a sync brings members, not a grouping.
  b.sync()
  expect(b.state.groupBy).toBe('state')
})

test('two instances: when both change groupBy, the last writer wins', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf())
  const one = instance(file)
  const two = instance(file)
  one.change((r) => ({ ...r, groupBy: 'project', collapsed: ['project:/x'] }))
  two.change((r) => ({ ...r, groupBy: 'project' })) // already 'project' on disk, 'state' here
  two.change((r) => ({ ...r, groupBy: 'state' }))
  expect(loadRoster(file)).toEqual({ groupBy: 'state', sessions: [], collapsed: ['project:/x'] })
})

// A failed save must not lose the change, nor let a re-read undo it before it reaches disk.
test('makePersistRoster retries a removal whose save failed instead of resurrecting it', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('a'), member('b')))
  const tui = instance(file)
  const tmp = `${file}.${process.pid}.tmp`
  mkdirSync(tmp) // saveRoster's tmp write lands on a directory and throws
  expect(() => tui.change((r) => withoutMember(r, '/x', 'b'))).toThrow() // ^x removed b, but nothing reached disk
  expect(existsSync(`${file}.lock`)).toBe(false) // or the next write waits until the lock goes stale
  writeFileSync(file, JSON.stringify(rosterOf(member('a'), member('b'), member('c')))) // someone else adds c meanwhile
  tui.sync()
  expect(tui.state.sessions.map((m) => m.id)).toEqual(['a', 'c']) // the pending removal holds across a sync
  rmdirSync(tmp)
  tui.change(patchMember('a', { pinned: true })) // the next change carries the retry
  expect(loadRoster(file).sessions).toEqual([member('a', { pinned: true }), member('c')])
})

// M12: a write that carried someone else's change must not be stamped as seen, or the next reload
// answers "unchanged" and that change reaches the file but never this instance's state.
test('a persist that carried a foreign change leaves it for the next reload to surface', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('mine')))
  const tui = instance(file)
  commitRosterOps(file, [{ op: 'add', member: member('bg') }])
  tui.change(patchMember('mine', { pinned: true }))
  expect(tui.persist.reload()?.sessions.map((m) => m.id)).toEqual(['mine', 'bg'])
})

test('a persist with nothing foreign is stamped as seen', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('mine')))
  const tui = instance(file)
  tui.change((r) => ({ ...r, collapsed: ['state:completed'] }))
  expect(tui.persist.reload()).toBeNull()
})

// #106: a read-modify-write is not atomic, so two processes that both read the roster before
// either saves each write back a file missing the other's append. The lockfile serialises
// the read-merge-write across processes. Driven through real child processes because a single JS
// thread runs each sync persist to completion — the race only exists between processes.
// #185: start-up jitter alone serialised the workers, so this passed with the lock removed. Each
// worker now loads, says it is ready, and blocks on a go file, so all eight persist at once.
const STORE = resolve(import.meta.dirname, '../src/roster-store.ts')
// How a worker writes: as the CLI does, or as a running TUI does (#347), whose write path is its own.
const CLI_WRITE = `commitRosterOps(file, [{ op: 'add', member: { worktree: '/x', id, addedAt: 1 } }])`
const TUI_WRITE = `persist(withMember(mounted, '/x', id), diffRoster(mounted, withMember(mounted, '/x', id)))`
const appendWorker = (dir: string, write = CLI_WRITE) => {
  const worker = join(dir, 'append.mjs')
  writeFileSync(
    worker,
    `import { existsSync, writeFileSync } from 'node:fs'
import { commitRosterOps, diffRoster, loadRoster, makePersistRoster, withMember } from ${JSON.stringify(STORE)}
const [file, id, ready, go] = process.argv.slice(2)
const persist = makePersistRoster({ file })
const mounted = loadRoster(file)
writeFileSync(ready, '')
const cell = new Int32Array(new SharedArrayBuffer(4))
const deadline = Date.now() + 30000 // a test that died before opening the barrier must not orphan us
while (go && !existsSync(go)) {
  if (Date.now() > deadline) process.exit(2)
  Atomics.wait(cell, 0, 0, 1)
}
${write}
`,
  )
  return worker
}
const runWorker = (worker: string, args: string[]) => {
  const c = spawn(process.execPath, [worker, ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  c.stderr.on('data', (d) => (stderr += d))
  const exited = new Promise<void>((res, rej) => {
    c.on('exit', (code) => (code === 0 ? res() : rej(new Error(`worker ${args[1]} exited ${code}: ${stderr}`))))
    c.on('error', rej)
  })
  exited.catch(() => {}) // observed by the test; this only keeps an early crash from going unhandled
  return { child: c, exited }
}

test.each([['CLI', CLI_WRITE], ['TUI', TUI_WRITE]])('#106: concurrent %s writes from separate processes all survive', async (_who, write) => {
  const file = tmpFile()
  const dir = join(file, '..')
  saveRoster(file, rosterOf(member('seed')))
  const worker = appendWorker(dir, write)
  const go = join(dir, 'go')
  const ids = Array.from({ length: 8 }, (_, i) => `p${i}`)
  const runs = ids.map((id) => runWorker(worker, [file, id, join(dir, `ready-${id}`), go]))
  const all = Promise.all(runs.map((r) => r.exited))
  try {
    let crashed: unknown
    all.catch((e) => (crashed = e))
    await waitFor(() => crashed || ids.every((id) => existsSync(join(dir, `ready-${id}`))))
    if (crashed) throw crashed
  } finally {
    writeFileSync(go, '') // never leave a worker spinning on a barrier that won't open
  }
  await all
  const got = loadRoster(file).sessions.map((s) => s.id).sort()
  expect(got).toEqual(['seed', ...ids].sort())
})

// #185: the wait path. A fresh lock is a live holder: the writer must block on it rather than
// write unlocked, and finish once the holder lets go.
test('#106: a persist waits out a live lock holder, then writes', async () => {
  const file = tmpFile()
  const dir = join(file, '..')
  saveRoster(file, rosterOf(member('seed')))
  writeFileSync(`${file}.lock`, '') // a live holder: fresh mtime, well inside STALE_LOCK_MS
  const ready = join(dir, 'ready')
  const run = runWorker(appendWorker(dir), [file, 'late', ready, ''])
  let exited = false
  let failure: unknown
  run.exited.then(() => (exited = true), (e) => ((exited = true), (failure = e)))
  try {
    // Refreshed on every poll, so however slow the worker is to start, the holder it meets is fresh.
    await waitFor(() => {
      const now = Date.now() / 1000
      utimesSync(`${file}.lock`, now, now)
      return exited || existsSync(ready)
    })
    await new Promise((r) => setTimeout(r, 300)) // a window for an unlocked write to show itself
    expect(failure).toBeUndefined()
    expect(exited).toBe(false)
  } catch (e) {
    run.child.kill()
    throw e
  }
  expect(loadRoster(file).sessions.map((s) => s.id)).toEqual(['seed'])
  rmSync(`${file}.lock`)
  await run.exited
  expect(loadRoster(file).sessions.map((s) => s.id)).toEqual(['seed', 'late'])
})

// #315: a valid roster another writer puts in place after reload saw the damage but before restore()
// gets the lock is left alone, and this instance must not take it as in sync with what it holds: the
// next reload adopts the file. A child holds the lock across that window, then writes and lets go.
test('a roster another writer puts back while the restore waits for the lock is adopted on the next reload', async () => {
  const file = tmpFile()
  const dir = join(file, '..')
  saveRoster(file, rosterOf(member('s1'), member('s2')))
  const tui = instance(file)
  rmSync(file)
  writeFileSync(`${file}.lock`, '') // held, as the other writer would
  const worker = join(dir, 'putback.mjs')
  writeFileSync(
    worker,
    `import { writeFileSync, unlinkSync } from 'node:fs'
import { saveRoster } from ${JSON.stringify(STORE)}
const [file, ready] = process.argv.slice(2)
writeFileSync(ready, '')
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500) // the parent reads, then blocks on the lock
saveRoster(file, { groupBy: 'state', sessions: [{ worktree: '/x', id: 'other', addedAt: 1 }], collapsed: [] })
unlinkSync(file + '.lock')
`,
  )
  const ready = join(dir, 'ready')
  const run = runWorker(worker, [file, ready])
  await waitFor(() => existsSync(ready))
  expect(tui.persist.reload()).toBeNull() // file missing at the read; restore waits out the child
  await run.exited
  expect(ids(file)).toEqual(['other']) // left alone
  tui.sync()
  expect(tui.state.sessions.map((m) => m.id)).toEqual(['other'])
})

// A file corrupted mid-run must not take the running instance down on its next keystroke; writing
// this instance's whole roster back restores something loadable, rather than just the one op.
test('makePersistRoster writes through a corrupt file rather than throwing', () => {
  const file = tmpFile()
  saveRoster(file, rosterOf(member('a')))
  const tui = instance(file)
  writeFileSync(file, 'not json')
  expect(() => tui.change((r) => withMember(r, '/x', 'b'))).not.toThrow()
  expect(ids(file)).toEqual(['a', 'b'])
  expect(existsSync(`${file}.corrupt`)).toBe(true)
})
