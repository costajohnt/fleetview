import { randomUUID } from 'node:crypto'
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import type { ServerRef } from './types.ts'
import { atomicWrite, fleetviewDir } from './paths.ts'

// Exported so a second consumer of the config dir doesn't become a second copy of the env-override
// logic (roster-store.ts is one), and because the config dir is no longer only server.json's
// parent: the process-backed backends keep a per-session log under it. Read at call time, not
// module load: the tests set FLEETVIEW_CONFIG_DIR per case.
export const configDir = () => (process.env.FLEETVIEW_CONFIG_DIR ?? process.env.ROOST_CONFIG_DIR) ?? fleetviewDir(join(homedir(), '.config'))

export const defaultServerFile = () => join(configDir(), 'server.json')

// M1: the password fleetview mints for the server it spawns lives in process.env, because the
// opencode child and `opencode attach` are meant to inherit it. Nothing else is: a dispatched agent
// (claude/copilot) and the FLEETVIEW_NOTIFY_CMD hook are prompt-injectable, and that credential is
// ungated shell over loopback through POST /session/:id/shell — the exact route the mint closes.
// Lives here rather than in an opencode module so the process-backed backends and the notify hook
// can reach it without importing across backend families.
// Not a boundary against your own user: server.json holds the password in plaintext (SECURITY.md).
export const envWithoutServerPassword = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  // opencode 2.x reads OPENCODE_PASSWORD first and treats both names as secret; so does this.
  const { OPENCODE_SERVER_PASSWORD, OPENCODE_PASSWORD, ...rest } = env
  return rest
}

// Per-session markers Claude Code stamps on its own children (its own MCP-server scrub list keeps
// the same kind of denylist). Inheriting them makes fleetview's child believe it is a nested run of
// the session fleetview was launched from: an interactive `claude --resume` then suppresses
// transcript persistence — the very file this repo's claude backend reads — and a proxied
// WebFetch/WebSearch is attributed to the parent session.
//
// An explicit list, deliberately not a /^CLAUDE(CODE)?_/ regex: CLAUDE_CONFIG_DIR,
// CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_USE_VERTEX and CLAUDE_CODE_MAX_OUTPUT_TOKENS are legitimate
// user configuration, and blanket-stripping them would break every Bedrock/Vertex user — a worse
// bug than the one being fixed. Data, so adding a name later is one line.
const SESSION_MARKERS = [
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_JOB_DIR',
  'CLAUDE_CODE_TASK_LIST_ID',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_INVOKED_SKILLS',
  'AI_AGENT',
  'TRACEPARENT',
]

// The env a process-backed child (claude/copilot) should get: no server password, no inherited
// session identity. Used by both spawn families and by the attach path in cli.ts — opencode's
// attach is excluded there, because `opencode attach` authenticates with that very password.
export const childEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  const rest = envWithoutServerPassword(env)
  for (const key of SESSION_MARKERS) delete rest[key]
  return rest
}

// Moved to paths.ts so paths.ts's own logs can use it without an import cycle; re-exported for its callers.
export { openPrivateAppend } from './paths.ts'

// Local rather than shared with seen-store: a five-line best-effort rename is cheaper than either
// a cross-import between two unrelated stores or a new module to hold one function.
function setAside(file: string) {
  try {
    renameSync(file, `${file}.corrupt`)
  } catch {
    // nothing to do; the caller falls back to discovery either way
  }
}

export function loadServer(file: string): ServerRef | null {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return null // no server yet
  }
  // server.json is a pointer fleetview writes and can always rebuild: cli.ts falls back to the default
  // host/port and re-spawns or re-discovers a server. Refusing to start over a damaged pointer made
  // the user hand-delete a file to recover something fleetview fixes itself. The bad file is set aside
  // rather than discarded, so nothing is lost silently.
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    setAside(file)
    return null
  }
  // A port no server can listen on can never come healthy, and the fallback walk from it is nonsense
  // (port 0 walks 1..10), so it is as damaged as a missing one.
  if (typeof parsed?.host !== 'string' || !Number.isInteger(parsed?.port) || parsed.port < 1 || parsed.port > 65535) {
    setAside(file)
    return null
  }
  // The host drives `opencode serve --hostname` and every request URL. A planted or stale server.json
  // (including a legacy ~/.config/roost one) with a non-loopback host would bind the RCE-capable
  // server to the network, silently turning the localhost-only threat model into a LAN one. Reject
  // anything that isn't loopback and fall back to the default, which fleetview rebuilds.
  // #273: `localhost` is not accepted either. It resolves to one address family, and another local
  // user could bind the other; reading it as 127.0.0.1 would show the password to that listener.
  if (!LOOPBACK_HOSTS.has(parsed.host)) {
    setAside(file)
    return null
  }
  return parsed
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1'])

// A record that is already gone is the outcome wanted; any other failure is the caller's to report.
export function forgetServer(file: string) {
  try {
    unlinkSync(file)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}

export function saveServer(file: string, server: ServerRef) {
  // atomicWrite's dir re-tightening matters here (F6): server.json now holds the spawned server's
  // generated password, so this dir being 0700 is load-bearing.
  atomicWrite(file, JSON.stringify({ ...server, pid: server.pid ?? null }, null, 2))
}

// #213 F4: serialises "find no server, spawn one, record it" across fleetview processes. Whoever
// creates `${file}.lock` holds it; `waited` tells the caller another process may have recorded a
// server meanwhile. A spawn window (20 polls per port, up to 11 ports) has no useful fixed bound, so
// the holder touches the lock while it works and a lock untouched for SERVER_LOCK_STALE_MS is a dead
// holder's (crash, SIGKILL, reboot) and is broken. A lock that cannot be made at all (no dir, a
// filesystem error) leaves the caller going ahead unlocked, the pre-#213 behaviour.
// ponytail: like roster-store's lock, three waiters racing one stale lock can briefly both hold it.
const SERVER_LOCK_STALE_MS = 15_000
export async function withServerLock<T>(file: string, fn: (waited: boolean) => Promise<T>, onWait?: () => void): Promise<T> {
  const lock = `${file}.lock`
  let fd: number | null = null
  let waited = false
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    for (;;) {
      try {
        fd = openSync(lock, 'wx', 0o600)
        break
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') break
      }
      if (!waited) onWait?.()
      waited = true
      if (lockAge(lock) > SERVER_LOCK_STALE_MS) breakStaleLock(lock)
      else await new Promise((r) => setTimeout(r, 100))
    }
  } catch {
    // no dir to lock in: unlocked, as above
  }
  const beat = fd === null ? undefined : setInterval(() => { try { utimesSync(lock, new Date(), new Date()) } catch {} }, SERVER_LOCK_STALE_MS / 3)
  beat?.unref()
  try {
    return await fn(waited)
  } finally {
    clearInterval(beat)
    if (fd !== null) {
      try { closeSync(fd) } catch {}
      try { unlinkSync(lock) } catch {}
    }
  }
}

function lockAge(lock: string) {
  try {
    return Date.now() - statSync(lock).mtimeMs
  } catch {
    return 0 // gone or moved since the open failed: not stale, just retry
  }
}

// Renamed aside rather than unlinked: two waiters that both saw it stale could otherwise each
// unlink, the second deleting the fresh lock the first had just taken (same as roster-store).
function breakStaleLock(lock: string) {
  const aside = `${lock}.stale.${randomUUID()}`
  try {
    renameSync(lock, aside)
    if (lockAge(aside) <= SERVER_LOCK_STALE_MS) try { linkSync(aside, lock) } catch {}
    unlinkSync(aside)
  } catch {}
}
