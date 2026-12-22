import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite, readJsonState, setAside, withFileLock } from './paths.ts'
import { configDir } from './registry.ts'

export const defaultRosterFile = () => join(configDir(), 'roster.json')

export type RosterSession = { worktree: string; id: string; [key: string]: unknown }
export type Roster = { groupBy: 'state' | 'project'; sessions: RosterSession[]; collapsed: string[]; [key: string]: unknown }

const defaultRoster = (): Roster => ({ groupBy: 'state', sessions: [], collapsed: [] })

// The roster in `raw`, or null when it is unreadable: bad JSON, or not a roster at all. Pure, so
// each caller chooses its answer — loadRoster and a persist set the file aside, reload never does.
function parseRoster(raw: string): Roster | null {
  try {
    return strictRoster(JSON.parse(raw))
  } catch {
    return null
  }
}

// The normalisation: a file that is not a roster at all (not an object, `sessions` missing or not an
// array) is null rather than an empty roster, and is set aside like bad JSON. A running TUI cannot
// tell "this file says nobody is in the roster" from "this file says nothing", and treating the
// second as the first replaces every member it holds. Takes parsed JSON.
function strictRoster(value: unknown): Roster | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const parsed = value as Record<string, unknown>
  // sessions must be an array or every roster consumer (App's flattenGroups etc.) throws at
  // render.
  if (!Array.isArray(parsed.sessions)) return null
  if (parsed.groupBy !== 'state' && parsed.groupBy !== 'project') parsed.groupBy = 'state'
  // Which groups are collapsed, persisted so a folded-away group stays folded across restarts.
  // Tolerated like `sessions`: anything that isn't an array of strings is treated as none rather
  // than throwing at render.
  parsed.collapsed = Array.isArray(parsed.collapsed) ? parsed.collapsed.filter((k: unknown) => typeof k === 'string') : []
  return parsed as unknown as Roster
}

// The roster as a running TUI should adopt it, or null for "no usable answer": the file is missing,
// unparseable or not a roster. Never sets anything aside — an unreadable roster is not news, and the
// next persist repairs the file from what this instance holds. Throws only on a read error that is
// not ENOENT, as loadRoster does.
function readRosterStrict(file: string): Roster | null {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return null
  }
  return parseRoster(raw)
}

// A corrupt roster no longer stops fleetview starting; it is set aside and starts empty, as every
// state file does (readJsonState).
export const loadRoster = (file: string): Roster => readJsonState(file, strictRoster) ?? defaultRoster()

export function saveRoster(file: string, roster: Roster) {
  atomicWrite(file, JSON.stringify(roster, null, 2))
}

export function hasSession(roster: Roster, worktree: string, id: string) {
  return roster.sessions.some((s) => s.worktree === worktree && s.id === id)
}

// Pure roster-mutation helpers mirroring addSession/removeSession semantics — without the file IO,
// because App only persists via its `persistRoster` callback and needs the updated object back to
// update local render state too.
export const withMember = (roster: Roster, worktree: string, id: string, extra: Record<string, unknown> = {}): Roster =>
  hasSession(roster, worktree, id)
    ? roster
    : { ...roster, sessions: [...roster.sessions, { worktree, id, addedAt: Date.now(), ...extra }] }

export const withoutMember = (roster: Roster, worktree: string, id: string): Roster => ({
  ...roster,
  sessions: roster.sessions.filter((s) => !(s.worktree === worktree && s.id === id)),
})

// Same `worktree:id` identity the session store keys on, and unambiguous for the reason
// makePersistSeen documents: session ids never contain ':', so no two members share a key.
const memberKey = (m: { worktree: string; id: string }) => `${m.worktree}:${m.id}`

// Roster persistence is by operation, not by snapshot. Every writer of roster.json — each running
// TUI, and `fleetview bg` / `add` / `rm` — applies exactly the change it made to a fresh read of the
// file under the lock, and writes nothing else. A pin of s2 never touches s1's bytes.
//
// History, because each step was a real bug: App used to rewrite the whole file from the snapshot
// it loaded at mount, so a `fleetview bg` append from another terminal vanished on the next pin
// (#70). The fix merged the snapshot onto a fresh read, but still let this instance's whole
// in-memory object win for every member it held — so a stale copy of a member another instance had
// just pinned, re-ranked or re-prompted was written back over the newer one, and a member another
// instance had removed was appended back because this one still held it. Neither can happen when a
// writer only ever states what it changed: a patch of a member that is no longer on disk is
// dropped, not resurrected, and fields it did not change are never written.
export type RosterOp =
  | { op: 'add'; member: RosterSession }
  | { op: 'remove'; worktree: string; id: string }
  // Only the fields that changed. `unset` lists fields the change deleted.
  | { op: 'patch'; worktree: string; id: string; set: Record<string, unknown>; unset: string[] }
  // A top-level field (groupBy, collapsed) — set only when this change was to it.
  | { op: 'view'; set: Record<string, unknown> }

// Field values are JSON, so JSON equality is the right "did this change" test (collapsed is an array).
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)

// The ops that turn `before` into `after`. App derives each mutation's ops this way, inside
// updateRoster, from the two states it already holds — so the ~14 updaters across the hooks stay
// plain (prev) => next functions and still persist only what they changed. A reorder that writes
// rank on several members becomes one rank-only patch per member it moved.
export function diffRoster(before: Roster, after: Roster): RosterOp[] {
  const ops: RosterOp[] = []
  const was = new Map(before.sessions.map((m) => [memberKey(m), m]))
  const now = new Set(after.sessions.map(memberKey))
  for (const m of before.sessions) if (!now.has(memberKey(m))) ops.push({ op: 'remove', worktree: m.worktree, id: m.id })
  for (const m of after.sessions) {
    const old = was.get(memberKey(m))
    if (!old) {
      ops.push({ op: 'add', member: m })
      continue
    }
    if (old === m) continue
    const set: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(m)) if (!(k in old) || !same(old[k], v)) set[k] = v
    const unset = Object.keys(old).filter((k) => !(k in m))
    if (Object.keys(set).length || unset.length) ops.push({ op: 'patch', worktree: m.worktree, id: m.id, set, unset })
  }
  const view: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(after)) if (k !== 'sessions' && !same(before[k], v)) view[k] = v
  if (Object.keys(view).length) ops.push({ op: 'view', set: view })
  return ops
}

// Pure: `roster` with `ops` applied, in order. An add of a member already present is a no-op
// (withMember's semantics — two instances adding the same session make one row), and a patch or
// remove of a member that is not there is a no-op too: someone else removed it, and their removal
// stands.
export function applyRosterOps<R extends { sessions: RosterSession[] }>(roster: R, ops: RosterOp[]): R {
  let sessions = roster.sessions
  let top: Record<string, unknown> = {}
  for (const o of ops) {
    if (o.op === 'add') {
      if (!sessions.some((m) => memberKey(m) === memberKey(o.member))) sessions = [...sessions, o.member]
    } else if (o.op === 'remove') {
      if (sessions.some((m) => memberKey(m) === memberKey(o))) sessions = sessions.filter((m) => memberKey(m) !== memberKey(o))
    } else if (o.op === 'patch') {
      if (!sessions.some((m) => memberKey(m) === memberKey(o))) continue
      sessions = sessions.map((m) => {
        if (memberKey(m) !== memberKey(o)) return m
        const next: RosterSession = { ...m, ...o.set }
        for (const k of o.unset) delete next[k]
        return next
      })
    } else {
      top = { ...top, ...o.set }
    }
  }
  return { ...roster, ...top, sessions }
}

// The one write path for roster.json: lock, read the file as it is now, apply `ops`, write. Used by
// the TUI's persist and by the CLI writers alike, so neither can clobber the other. `fallback` is
// what to write when the file is unreadable (bad JSON): the caller's whole roster, which restores a
// valid file instead of reducing it to just this op's member; without one (the CLI) the corrupt
// file is set aside and the ops apply to an empty roster, as loadRoster would. `load`/`save` are
// seams for the CLI commands' injected fakes, loose in the roster shape for the same reason those
// are. Returns whether anything changed — a write that would change nothing (an add of a member
// already there, a remove of one already gone) is skipped.
type RosterIO = {
  fallback?: Roster
  load?(file: string): { sessions: RosterSession[] }
  save?(file: string, roster: { sessions: RosterSession[] }): unknown
}
export function commitRosterOps(file: string, ops: RosterOp[], io: RosterIO = {}): boolean {
  return withFileLock(file, () => writeRosterOps(file, ops, io))
}

// commitRosterOps without the lock, for a caller already holding it (the lock is not reentrant).
function writeRosterOps(file: string, ops: RosterOp[], { fallback, load, save = saveRoster }: RosterIO): boolean {
  const read = load ? { roster: load(file), repaired: false } : readForWrite(file, fallback)
  const next = applyRosterOps(read.roster, ops)
  if (!read.repaired && next.sessions === read.roster.sessions && !ops.some((o) => o.op === 'view')) return false
  save(file, next)
  return true
}

// loadRoster for a writer: a missing or unreadable file yields `fallback` when one is given, so
// persist restores everything this instance knows rather than just one op's member. Unreadable
// content (bad JSON, or not a roster) is set aside first. `repaired` says the file must be written
// even if the ops change nothing.
// Without a `fallback` (the CLI writers) nothing is known beyond the file: a missing one is an
// empty roster, and an unreadable one is set aside and starts empty, as loadRoster would.
function readForWrite(file: string, fallback?: Roster): { roster: Roster; repaired: boolean } {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return fallback ? { roster: fallback, repaired: true } : { roster: defaultRoster(), repaired: false }
  }
  const parsed = parseRoster(raw)
  if (parsed) return { roster: parsed, repaired: false }
  setAside(file)
  // The ops are already in `fallback` (it is the state they produced), and re-applying them is a
  // no-op: an add finds its member, a remove finds it gone, a patch sets what is already set.
  return { roster: fallback ?? defaultRoster(), repaired: true }
}

// The running TUI's side of roster.json. `persist(next, ops)` writes `ops` (what one updateRoster
// call changed) through commitRosterOps; `next` is the state App now holds, used only to rebuild an
// unreadable file. `reload()` reads the file back — and is authoritative: once every writer writes
// only what it changed, the file is the truth, so App replaces its members with it (other
// instances' additions, removals and field edits alike). #44: this is also the only channel a
// `fleetview bg` dispatch from another terminal has into an already-running TUI.
// `reload` is hung off the persist callback rather than made a separate export so App needs no
// roster-file prop to reach the file cli.ts already chose — a persistRoster stub without it, as
// most tests pass, simply has no external sync.
export type PersistRoster = ((next: Roster, ops: RosterOp[]) => void) & {
  // The roster as it is on disk RIGHT NOW (with any of this instance's ops that failed to write laid
  // on top), or null when the file has not changed since this callback last read or wrote it, and
  // on any read error — an unreadable roster is not news.
  reload: () => Roster | null
}

export function makePersistRoster({ file }: { file: string }): PersistRoster {
  // inode too, not just mtime+size: every write is an atomic rename onto a fresh inode, so two writes
  // landing in one mtime tick with the same length still read as a change.
  const stamp = () => {
    try {
      const s = statSync(file)
      return `${s.ino}:${s.mtimeMs}:${s.size}`
    } catch {
      return '' // missing/unreadable: no stamp to compare, and reload answers null for it
    }
  }
  let lastStamp = stamp()
  // The roster this instance last read from or wrote to the file: what to put back if the file goes
  // missing or unreadable, so that damage is repaired when it is noticed rather than at this
  // instance's next change (a CLI `add` landing in between would otherwise leave only its member).
  let known: Roster | null = null
  try {
    known = readRosterStrict(file)
  } catch {}
  // Ops whose write failed (a disk hiccup). They are retried ahead of the next change and laid over
  // every reload meanwhile, so a removal the user made is neither lost nor undone by a re-read
  // before it reaches disk — the one piece of this instance's state the file can't yet answer for.
  let pending: RosterOp[] = []
  const persist = (next: Roster, ops: RosterOp[]) => {
    pending = [...pending, ...ops]
    if (pending.length === 0) return
    withFileLock(file, () => {
      // Someone else wrote since we last read: their change reaches the file through this write, but
      // not this instance's state — so the write is left unstamped and the next reload re-reads it
      // (M12). Stamping it as seen would make that reload answer "unchanged" and lose their change.
      const foreign = stamp() !== lastStamp
      writeRosterOps(file, pending, { fallback: next })
      pending = []
      known = next
      if (!foreign) lastStamp = stamp()
    })
  }
  persist.reload = () => {
    const now = stamp()
    if (now === lastStamp) return null
    lastStamp = now
    // Missing, unparseable or not a roster is null, not an empty roster: reload is authoritative, so
    // an empty answer would drop every member this instance holds, and loadRoster would also set the
    // file aside, leaving the next persist nothing to repair from. The in-memory roster is the better
    // answer here, and persist rebuilds the file from it.
    let disk: Roster | null
    try {
      disk = readRosterStrict(file)
    } catch {
      return null
    }
    if (!disk) {
      restore()
      return null
    }
    known = pending.length ? applyRosterOps(disk, pending) : disk
    return known
  }
  // The file is missing or unusable: write back what this instance knows (plus any unwritten ops)
  // now. Under the lock, readForWrite re-checks the file, so a valid roster another writer has
  // just put there is left alone; unreadable content is set aside, as persist does.
  const restore = () => {
    const base = known
    if (!base) return
    try {
      withFileLock(file, () => {
        const next = pending.length ? applyRosterOps(base, pending) : base
        // Still the damaged file reload stamped: what lands now is this instance's own write, so it
        // is stamped as seen. Otherwise a deleted file leaves lastStamp at '' and a second deletion
        // before the next poll reads as unchanged and is never restored.
        // Changed since: another writer got here first. Left unstamped, so the next reload reads
        // the file once and adopts what is there.
        const untouched = stamp() === lastStamp
        // false: that writer's valid roster was left alone.
        if (writeRosterOps(file, pending, { fallback: next })) known = next
        pending = []
        if (untouched) lastStamp = stamp()
      })
    } catch {}
  }
  return persist
}
