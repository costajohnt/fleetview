// The on-disk mechanics every state store shares (registry, roster-store, seen-store, pr-cache, the
// claude run meta): how a file is written, read back, set aside when damaged, and locked. Extracted
// from the copies each carried — a fix to how fleetview handles a state file must land once.
import { randomUUID } from 'node:crypto'
import { openSync, writeFileSync, writeSync, fsyncSync, closeSync, mkdirSync, chmodSync, fchmodSync, renameSync, readFileSync, statSync, linkSync, unlinkSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

// Where the watermarks and the exit log live. One definition, because the override env vars are
// part of the contract and a second spelling of them drifts.
export const stateDir = () => process.env.FLEETVIEW_STATE_DIR ?? join(homedir(), '.local', 'state', 'fleetview')

const defaultExitLogFile = () => join(stateDir(), 'exit.log')

// Why fleetview went away, for the times stderr cannot say so: a dropped SSH session HUPs the
// process with the tty already gone, so the only place the reason can survive is disk. Best effort
// by design — a crash path that throws while reporting a crash reports nothing at all.
// ponytail: appends and never rotates. Signals, crashes, server notices and failed polls (each
// distinct one once, use-discovery's logOnce) write here, one short line each.
export function noteExit(reason: string, file = defaultExitLogFile(), now = () => new Date()) {
  try {
    appendPrivate(file, `${now().toISOString()} pid ${process.pid} ${reason}\n`)
  } catch {}
}

// One line through openPrivateAppend: no following a planted symlink, perms re-tightened each time.
export function appendPrivate(file: string, text: string) {
  const fd = openPrivateAppend(dirname(file), file)
  try {
    writeSync(fd, text)
  } finally {
    closeSync(fd)
  }
}

// Opens an append-mode log the way the state writers already write their files: private, and private
// again on every open. `mode` on mkdir/open only applies when they create, so a pre-existing dir or
// log kept whatever perms it had — these logs receive prompts and repository paths, so both are
// re-tightened each time. O_NOFOLLOW makes a symlink planted at the log path an ELOOP instead of an
// append-through into an arbitrary file (the same reason fix-pty-permissions opens before it chmods).
// Shared by the claude/copilot run logs and the opencode server log; the chmods are best-effort for
// the same reason saveServer's is — a dir we cannot chmod is no reason to lose the log write itself.
export function openPrivateAppend(dir: string, file: string): number {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {}
  // O_NOFOLLOW is 0 on Windows (the constant does not exist there); those hosts keep plain append.
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600)
  try {
    fchmodSync(fd, 0o600)
  } catch {}
  return fd
}

// mkdir-chmod-tmp-rename-0600, the way every state file is written:
// - mkdir's `mode` only applies when it creates the dir, so a pre-existing one keeps whatever perms
//   it had — re-tighten on every write. Best-effort: a dir we can't chmod is no reason to fail the
//   write, and the 0o600 file mode still applies.
// - writeFileSync's `mode` is likewise only honored when the file doesn't exist, so overwriting in
//   place left a pre-existing file stuck on whatever perms it was first created with. Renaming a
//   fresh 0o600 tmp file over it fixes perms on every write and gets write-atomicity as a side
//   effect: a concurrent reader sees either the old file or the new one, never half.
// - The tmp name is per-pid: two fleetview instances must not share a tmp inode.
export function atomicWrite(file: string, data: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  try {
    chmodSync(dirname(file), 0o700)
  } catch {}
  const tmp = `${file}.${process.pid}.tmp`
  // fsync the tmp file's data before the rename, so a crash can't leave a truncated roster.json that
  // loadRoster then throws on. writeFileSync alone returns once the data is in the page cache, not on
  // disk. mode 0o600 for the same perms-on-every-write reason as the rename below.
  const fd = openSync(tmp, 'w', 0o600)
  try {
    writeFileSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, file)
}

// Moves an unreadable file out of the way instead of overwriting it, so nothing is silently lost and
// the evidence survives for anyone who wants to look. Best-effort: if it can't be renamed, carrying
// on with empty state still beats refusing to start.
export function setAside(file: string) {
  try {
    renameSync(file, `${file}.corrupt`)
  } catch {}
}

// The one corrupt-file policy for every state file: missing is null; unparseable JSON, or JSON that
// `validate` rejects (returns null for), is set aside and null. A read error other than ENOENT is
// thrown — a file we may not read is not damaged, and setting it aside would hide that. Every one of
// these files is state fleetview rebuilds, so a damaged one must never stop it starting.
export function readJsonState<T>(file: string, validate: (value: unknown) => T | null): T | null {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return null
  }
  let value: T | null = null
  try {
    value = validate(JSON.parse(raw))
  } catch {}
  if (value === null) setAside(file)
  return value
}

// A validator for readJsonState: a JSON object, not null or an array.
export const plainObject = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null

// How long ago the lock was last touched, or null when it is gone (released, or moved by another
// waiter) since the open that found it.
export function lockAge(lock: string): number | null {
  try {
    return Date.now() - statSync(lock).mtimeMs
  } catch {
    return null
  }
}

// Breaks a crashed holder's lock. Renamed aside rather than check-then-unlink: two waiters that both
// saw it stale could otherwise each unlink, the second deleting the fresh lock the first had just
// created. rename is atomic, so only one waiter moves any given lock; the one that moved it re-checks
// what it actually took and puts back a fresh lock it raced onto (link fails rather than clobbering
// if the path is taken again). Returns whether it moved anything.
export function breakStaleLock(lock: string, staleMs: number): boolean {
  const aside = `${lock}.stale.${randomUUID()}`
  try {
    renameSync(lock, aside)
  } catch {
    return false
  }
  try {
    if ((lockAge(aside) ?? Infinity) <= staleMs) linkSync(aside, lock)
  } catch {}
  try {
    unlinkSync(aside)
  } catch {}
  return true
}

// #106: a read-modify-write is not atomic — two processes (a TUI and a `fleetview bg`) that both
// read before either saves each write back a file missing the other's change, so one is lost. An
// exclusive lockfile serialises the read-modify-write across processes: whoever creates
// `${file}.lock` (open 'wx' — fails if it exists) holds it for one write. A lock older than
// STALE_LOCK_MS is a crashed holder's leftover and is broken.
// ponytail: a blocking wait (Atomics.wait, so waiters yield the CPU instead of spinning), since the
// state writers are synchronous anyway; best-effort — if locking can't be had (foreign error, or the
// wait outlives a stale holder) the write falls through unlocked rather than throwing, keeping the
// pre-#106 behaviour as the floor. The server lock (registry.ts) is the async sibling: its holder
// spans a server spawn, so it waits with timers and heartbeats, and shares breakStaleLock.
const STALE_LOCK_MS = 5000
const sleepCell = new Int32Array(new SharedArrayBuffer(4))
const sleepMs = (ms: number) => Atomics.wait(sleepCell, 0, 0, ms)
export function withFileLock<T>(file: string, fn: () => T): T {
  return lockedRun(file, fn, true) as T
}

// For a writer whose data is disposable (seen.json) and which runs on the render thread: when the
// lock is held by a live holder, skip rather than wait. The wait above is synchronous and can last
// until a crashed holder's lock goes stale — a frozen UI, to protect a file that is rebuilt by
// watching. Returns whether `fn` ran.
export function withFileLockIfFree(file: string, fn: () => void): boolean {
  return lockedRun(file, fn, false) !== LOCK_BUSY
}

const LOCK_BUSY = Symbol('lock busy')
function lockedRun<T>(file: string, fn: () => T, wait: boolean): T | typeof LOCK_BUSY {
  const lock = `${file}.lock`
  let fd: number | null = null
  // Waited out until a live holder would have gone stale (plus a margin to notice it), not a fixed
  // count: a holder starved past the old ~1s budget is still a live holder, and writing unlocked
  // under it loses an append (M5).
  const deadline = Date.now() + STALE_LOCK_MS + 1000
  while (Date.now() < deadline) {
    try {
      fd = openSync(lock, 'wx')
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') break // undirectory/permission — give up, write unlocked
    }
    const age = lockAge(lock)
    if (age !== null && age > STALE_LOCK_MS && breakStaleLock(lock, STALE_LOCK_MS)) continue
    if (age !== null && age <= STALE_LOCK_MS && !wait) return LOCK_BUSY // a live holder
    sleepMs(10)
  }
  try {
    return fn()
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch {}
      try { unlinkSync(lock) } catch {}
    }
  }
}
