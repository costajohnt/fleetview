// GitHub Copilot CLI as a Backend (see types.ts). Process-backed: there is no server, so a session
// is one detached `copilot -p …` run whose JSONL output fleetview captures, plus whatever copilot
// leaves under ~/.copilot/session-state. Every flag and event shape below was measured against
// 1.0.75 — docs/specs/2026-07-25-copilot-backend-wire.md records what was run and what came back.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ProcessBackend } from '../../types.ts'
import { copilotNormaliser, normaliseCopilotSessions } from './normalise.ts'
import { configDir, childEnv, openPrivateAppend } from '../../registry.ts'
import { foldEvents, initialRun, parseJsonlChunk, type CopilotStatus, type RunState } from './events.ts'
import { listSessions, listSessionsIn, locks, sessionStateDir } from './sessions.ts'
import { isLiveRun, maybeRun, psInfo, sameRun, stillThere, STILL_WORKING, unsureRun, type PidInfo } from '../ps.ts'
import { reapRunLogs } from '../run-logs.ts'
import { newTailCursor, tailFile, type TailCursor } from '../tail.ts'
import { assertSessionId } from '../session-id.ts'

// Measured, not aspirational — each `false` is a thing the CLI cannot do, not a thing left unbuilt.
// No respondPermission()/respondQuestion() is the load-bearing absence: a headless run that lacks a
// permission fails the tool with `code: "denied"`, tells nobody, and still exits 0. There is no
// request to surface and no channel to answer it on, so a roster offering to approve something
// would be lying. No fork() (no fork/branch/clone anywhere in `copilot --help`), listMessages() (the
// transcript is a file in copilot's state dir, not a wire API peek can fetch) or shell() either.
const CAPABILITIES = {
  rename: false, // -n/--name titles a session at creation; nothing renames one after
  delete: false, // the CLI has no surface for removing a stored session
  savedReplies: false,
  serverDispatch: false,
} as const

// How often events() re-reads the sessions in a directory. Every tick is a directory listing and a
// short read per session off local disk, so this is cheap — but it is the whole status latency of a
// process-backed backend, and a roster that takes five seconds to notice a session finished reads as
// broken. Injectable so tests don't wait on a real clock.
const POLL_MS = 1500
// How often one live lock's holder may be looked up with ps.
const HOLDER_MS = 10_000

const logDirFor = () => join(configDir(), 'copilot')

// Non-interactive mode's fixed argv. `--allow-all-tools` is what the CLI's own help calls "required
// for non-interactive mode", and without it a dispatched session can read and answer but not act —
// see the denial trace in the wire doc. Deliberately not `--allow-all`/`--yolo`, which would also
// mean --allow-all-paths and --allow-all-urls and drop the path sandbox for a backgrounded agent.
const HEADLESS = ['--output-format', 'json', '--no-color', '--allow-all-tools']

export function createCopilotBackend({
  spawnImpl = spawn,
  randomUUIDImpl = randomUUID,
  killImpl = (pid: number, signal?: NodeJS.Signals | 0) => process.kill(pid, signal),
  psImpl = psInfo,
  stateDir = sessionStateDir(),
  logDir = logDirFor(),
  now = Date.now,
  pollMs = POLL_MS,
}: {
  spawnImpl?: typeof spawn
  randomUUIDImpl?: () => string
  killImpl?: (pid: number, signal?: NodeJS.Signals | 0) => void
  psImpl?: (pid: number) => PidInfo
  stateDir?: string
  logDir?: string
  now?: () => number
  pollMs?: number
} = {}): ProcessBackend {
  // Runs this fleetview started: the process group abort signals, and the directory events() needs
  // to place a session copilot has not written to disk yet. One entry per dispatch, not persisted —
  // after a restart the lock file under session-state is the better answer anyway, because it is the
  // pid copilot itself is holding the session with.
  const started = new Map<string, { pid: number; directory: string }>()

  // Every id run() ever spawned in this process, and never removed — unlike `started`, which abort
  // deletes from as its group-kill bookkeeping. events() keys its own-capture preference on this
  // set: keying on `started` meant an abort silently repointed the tail at copilot's transcript,
  // discarding the captured stderr and synthetic failure line for exactly the run most likely to
  // have died messily.
  const owned = new Set<string>()

  const logPath = (id: string) => join(logDir, `${id}.jsonl`)

  // 0o700/0o600 like every other fleetview state file: the log holds the prompt, the repository
  // paths, and whatever the session printed, so it must not be world-readable (openPrivateAppend
  // re-tightens a pre-existing dir and file, and refuses a symlinked log).
  const openLog = (id: string) => openPrivateAppend(logDir, logPath(id))

  // Both dispatch and prompt are the same spawn with a different session flag — copilot has no
  // notion of an existing-but-unprompted session, so "start" and "continue" differ only in whether
  // the uuid is being set or resumed.
  // The two session flags are not written the same way on purpose. `--session-id <id>` takes a
  // required value and is passed as two argv entries, which is the form the spike ran. `--resume`
  // declares its value as optional (`-r, --resume[=value]`), and an optional-value flag only sees a
  // value attached with `=` — space-separated, the id would be parsed as a stray argument and
  // copilot would open its session picker instead of resuming.
  //
  // Note: unlike the claude backend, the prompt is passed as a named flag (`-p <prompt>`) because
  // copilot has no stdin-based prompt path in its CLI. This means the prompt is visible in `ps aux`
  // on shared machines (#359). The claude backend avoids this by piping the prompt via stdin.
  function run(id: string, sessionArgs: string[], prompt: string, directory: string, extra: string[]) {
    const fd = openLog(id)
    try {
      const child = spawnImpl('copilot', [...sessionArgs, '-p', prompt, ...HEADLESS, ...extra], {
        cwd: directory,
        // detached makes the child a process group leader, which is the only reliable way to abort
        // it: `copilot` is a node wrapper that execs a native binary, and killing the wrapper alone
        // was verified to leave the native process running and the session still locked.
        detached: true,
        stdio: ['ignore', fd, fd],
        // Without the opencode server password: a dispatched agent runs attacker-influenced prompts,
        // and that credential would hand it ungated shell on the server (childEnv).
        env: childEnv(),
      })
      // An async spawn failure (ENOENT when copilot isn't installed) would otherwise be an unhandled
      // error event. Writing copilot's own terminal event into the log instead means the status
      // derivation reports `failed` through the same path as any other failed run, rather than
      // leaving a session that says `working` forever because nothing ever wrote to its log.
      child.on('error', () => {
        try {
          appendFileSync(logPath(id), `${JSON.stringify({ type: 'result', sessionId: id, exitCode: 127 })}\n`)
        } catch {
          // the log is gone; the session is unreadable either way
        }
      })
      child.unref()
      owned.add(id)
      if (child.pid === undefined) throw new Error(`copilot did not start for session ${id}`)
      started.set(id, { pid: child.pid, directory })
      return child.pid
    } finally {
      // The child duplicated the descriptor; the parent's copy is dead weight, and one leaks per
      // dispatch without this.
      try {
        closeSync(fd)
      } catch {
        // already closed, or never valid
      }
    }
  }

  // A run of this session is alive: the one this fleetview started, or whoever holds copilot's lock.
  const busy = (id: string) => isLiveRun(started.get(id)?.pid, id, psImpl) || locks(join(stateDir, id)).some((l) => isLiveRun(l.pid, id, psImpl))

  return {
    name: 'copilot',
    capabilities: CAPABILITIES,
    listSessions: async (directory) => listSessions(directory, stateDir),
    listSessionsIn: async (directories) => listSessionsIn(directories, stateDir),

    // fleetview mints the id rather than reading it back. In JSON mode copilot only announces the
    // session id on the run's final `result` line, so a dispatch that waited to learn it would block
    // until the session finished — which is the opposite of backgrounding. `--session-id` is
    // documented as setting the uuid for a new session, and was verified to do exactly that.
    async dispatch({ prompt, directory, agent, model }) {
      const id = randomUUIDImpl()
      const extra = [...(model ? ['--model', model] : []), ...(agent ? ['--agent', agent] : [])]
      run(id, ['--session-id', id], prompt, directory, extra)
      reapRunLogs(logDir, now())
      return { id, directory }
    },

    // Resume is a second spawn, not a message to a running process: verified that
    // `--resume=<id> -p …` continues the same session (it recalled the previous turn) and appends to
    // the same on-disk transcript rather than starting a new one.
    // Refused while a run of this session is still alive (M15) — the one this fleetview started, or
    // whoever holds copilot's session lock: a second resume is a second writer on one session.
    async prompt(id, text, directory) {
      assertSessionId(id) // before the lock read, which builds a path from it
      if (busy(id)) throw new Error(STILL_WORKING)
      return { id, pid: run(id, [`--resume=${assertSessionId(id)}`], text, directory, []) }
    },

    // Polling wearing a subscription's clothes: there is no stream to subscribe to. The
    // alternative wire — `copilot --acp`, a real bidirectional protocol — needs a
    // long-lived process per session and a protocol client, so it is a second backend family rather
    // than a flag (see the wire doc).
    events({ directory }, { onEvent, onOnline }) {
      // Copilot writes a session's state directory a moment after the process starts, and never at
      // all if the process could not start — so a roster built from disk alone would drop a
      // just-dispatched session, and drop a failed-to-spawn one permanently. Sessions fleetview
      // started are therefore carried until disk catches up, with `running` true because the only
      // thing that can say otherwise is their own log, which statusOf reads.
      // The lock is only removed by an orderly exit (SIGTERM included), so a SIGKILL or a crash
      // leaves one behind naming a pid that no longer runs — and a roster trusting the file alone
      // would show that session `working` forever. Signal 0 is the existence probe; EPERM still
      // means "exists", and anything else means the lock is stale.
      const aliveImpl = (pid: number) => stillThere([pid], killImpl).length > 0

      // Existing is not enough: after a crash the pid can belong to another program, and the session
      // would read `working` for as long as that one lives. Same identity rule as abort().
      const holders = new Map<string, { at: number; ours: boolean }>()
      const lockAlive = (id: string) =>
        locks(join(stateDir, id)).some(({ pid, mtimeMs }) => {
          if (!aliveImpl(pid)) return false
          const key = `${pid}:${mtimeMs}`
          let holder = holders.get(key)
          if (!holder || now() - holder.at >= HOLDER_MS) {
            const info = psImpl(pid)
            holder = { at: now(), ours: sameRun(info, id) || maybeRun(info, mtimeMs) }
            holders.set(key, holder)
          }
          return holder.ours
        })

      const visible = (dir: string) => {
        const disk = listSessions(dir, stateDir).map((s) => (s.running && !lockAlive(s.id) ? { ...s, running: false } : s))
        const onDisk = new Set(disk.map((s) => s.id))
        // Probed, not assumed: a run copilot rejected on argv exits non-zero without ever writing a
        // state directory, so it never reaches `onDisk` and never leaves `started` (only abort()
        // removes entries) — and `child.on('error')` never fires, because that is a *spawn* failure
        // only. Hardcoding `running: true` here left such a session claiming `working` forever.
        // Same probe the disk branch above runs through lockAlive; statusOf then reports `failed`,
        // which is exactly what its comment describes for "no terminal line and no live process".
        const pending = [...started]
          .filter(([id, s]) => s.directory === dir && !onDisk.has(id))
          .map(([id, s]) => ({ id, directory: dir, running: aliveImpl(s.pid) }))
        return [...disk, ...pending]
      }

      // Per session: a tail cursor over the log (see tail.ts) plus the folded run state, so each
      // tick reads only the bytes appended since the last one.
      const tails = new Map<string, { file: string; cursor: TailCursor; run: RunState; emitted: string }>()
      let announced = false

      const tick = () => {
        // Local disk with no server in front of it: there is no offline state to report, so
        // onOffline is never called and onOnline fires once, rather than leaving a caller that
        // gates on it waiting forever.
        if (!announced) {
          announced = true
          onOnline?.(directory)
        }
        const sessions = visible(directory)
        // A session's tail outliving the session pins a folded RunState, a decoder and a
        // partial-line string for the life of the subscription — a slow leak once runs are reaped
        // after KEEP_RUNS_MS. Anything not visible this tick is dropped; a session that comes back
        // re-folds from zero, which is what statusOf needs anyway.
        const seen = new Set(sessions.map((s) => s.id))
        for (const key of tails.keys()) if (!seen.has(key)) tails.delete(key)
        for (const session of sessions) {
          // fleetview's own capture is preferred for runs this process started, because it also
          // holds stderr and the synthetic failure line above. Only for those: the log dir is never
          // reaped, so after a restart a session's stale capture — frozen on some earlier run's
          // `result` — would otherwise outrank the live transcript forever, pinning a resumed
          // session's status to history. copilot's transcript is what makes every other session
          // readable at all; the fallback the other way covers a spawn failure, which has a capture
          // (with the synthetic result) but never a transcript.
          const own = logPath(session.id)
          const transcript = join(stateDir, session.id, 'events.jsonl')
          const file = owned.has(session.id) && existsSync(own) ? own : existsSync(transcript) ? transcript : own
          let tail = tails.get(session.id)
          if (!tail || tail.file !== file) {
            tail = { file, cursor: newTailCursor(), run: initialRun(), emitted: '' }
            tails.set(session.id, tail)
          }
          const chunk = tailFile(tail.cursor, tail.file)
          if (chunk === null) continue // no log yet: the run has not written its first line
          if (chunk.reset) {
            // The file shrank or is a different inode — copilot rotated, rewrote or renamed over it.
            // tailFile already zeroed the cursor; the folded state read out of the old file goes
            // with it, because re-folding from zero is the only way back to a correct state.
            tail.run = initialRun()
          }
          const { events, rest } = parseJsonlChunk(tail.cursor.rest + chunk.text)
          tail.cursor.rest = rest
          tail.run = foldEvents(tail.run, events)

          const status = statusOf(tail.run, session.running)
          // Emitting only on change keeps a quiet roster quiet: without this every session in the
          // directory would produce an event every tick forever. NUL separator written as
          // \u0000 escapes, not raw bytes: raw NULs make grep classify this whole file as binary.
          const signature = `${status}\u0000${tail.run.lastOutput}\u0000${tail.run.deniedTools}`
          if (signature === tail.emitted) continue
          tail.emitted = signature
          // Copilot-shaped, not opencode-shaped. The contract types events as `unknown` precisely so
          // each backend can report its own facts; normalising these into roster rows is the UI
          // wiring's job, and pre-bending them into another backend's payload here would hide which
          // fields are real.
          onEvent(directory, {
            type: 'copilot.session',
            sessionId: session.id,
            status,
            lastOutput: tail.run.lastOutput,
            deniedTools: tail.run.deniedTools,
            running: session.running,
          })
        }
      }

      let resolveDone!: () => void
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve
      })
      const timer = setInterval(tick, pollMs)
      timer.unref?.() // a poll timer must not be the reason the process stays alive
      tick() // first read now rather than one interval from now, so a fresh roster isn't blank
      return {
        done,
        stop: () => {
          clearInterval(timer)
          resolveDone()
        },
      }
    },

    // -C is applied as a chdir before anything else (verified: pointing it at a missing directory
    // fails with ENOENT from chdir and never reaches the model). Needed because the pty host's cwd
    // is fleetview's, not the session's, and a resume in the wrong repository is a resume in the
    // wrong repository whether or not it errors.
    // The id is re-asserted because it becomes argv: parseWorkspace already refuses separators at
    // discovery, but this is the last line before a spawn (session-id.ts).
    // Refused while a run is alive, like prompt(): attaching is a second writer on the session too.
    attach: ({ id, directory }) => {
      assertSessionId(id)
      if (busy(id)) throw new Error(STILL_WORKING)
      return { argv: ['copilot', '-C', directory, `--resume=${id}`], env: childEnv(), survivesDetach: false }
    },

    async abort(id) {
      const own = started.get(id)
      const run: number[] = []
      const unsure: number[] = []
      for (const { pid, mtimeMs } of locks(join(stateDir, id))) {
        const holder = psImpl(pid)
        if (sameRun(holder, id)) run.push(pid)
        else if (maybeRun(holder, mtimeMs)) unsure.push(pid)
      }
      // The pid is kept for as long as this process lives, and ^x on a row that finished hours ago
      // is how it gets removed — by then the pid may belong to something else, and the group signal
      // would kill that. So a live process at that pid must still name this session in its argv,
      // the check the lock path makes; one that does not falls through to the lock.
      // A pid with no process is still signalled: a process group id is not handed out again while
      // the group has members, so the signal reaches what is left of this run (the native binary
      // outliving its wrapper) or nothing at all.
      const info = own === undefined ? undefined : psImpl(own.pid)
      // `pid > 0` because psInfo also answers null for a non-positive pid, and -0 would signal our own group.
      if (own !== undefined && own.pid > 0 && (info === null || sameRun(info as PidInfo, id))) {
        // Negative pid = the whole group, which is what reaches both the node wrapper and the native
        // binary it execs. ESRCH here means the run exited between the identity check and the signal
        // — a no-op, not a failure, and throwing would be the one abort in three backends that can.
        try {
          killImpl(-own.pid, 'SIGTERM')
          // The pid is kept: signalled is not exited, and until it is gone attach() must still refuse.
          // The next abort that finds nothing there forgets it. The locks' holders are normally in
          // this group, so they are waited for and not signalled a second time.
          return { aborted: true, left: () => stillThere([-own.pid, ...run, ...unsure], killImpl) }
        } catch (e) {
          // EPERM or anything else is a real failure; the callers report it as one, and the pid is
          // kept so a retry still reaches this run rather than falling through to the lock.
          // Only a run that is over falls through: the session may have been resumed elsewhere since.
          if ((e as NodeJS.ErrnoException)?.code !== 'ESRCH') throw e
        }
      }
      started.delete(id) // a pid that is gone, or no longer looks like this run, is forgotten
      // Started by another fleetview run, or by the user directly. The lock names the native process
      // holding the session, and it is not a group leader — so it is signalled directly, which was
      // verified to end the run and remove the lock. A lock left behind by a crash names a pid that
      // is gone — or, worse, recycled — so before trusting it the pid has to still look like this
      // session's copilot: its argv names this session (a resume always carries `--resume=<id>`,
      // and the lock's own holder is that resume). Same guard as the claude backend's abort, and
      // the same reasons — sameRun in ps.ts holds them.
      const signalled = run.filter((pid) => {
        try {
          killImpl(pid, 'SIGTERM')
          return true
        } catch (e) {
          // Same rule as the group signal above: only ESRCH means there was nothing left to stop.
          if ((e as NodeJS.ErrnoException)?.code !== 'ESRCH') throw e
          return false
        }
      })
      if (signalled.length) return { aborted: true, left: () => stillThere([...signalled, ...unsure], killImpl) }
      if (unsure.length) throw unsureRun(unsure[0])
      return { aborted: false }
    },

    // The contract requires both, the CLI supports neither, and capabilities says so. Rejecting
    // rather than resolving is the difference between a key the UI hides and a key that looks like
    // it worked.
    async rename() {
      throw new Error('copilot cannot rename a session')
    },
    async delete() {
      throw new Error('copilot cannot delete a session')
    },
    // The translation into the store's vocabulary lives in ./normalise.ts, on top of the shared
    // vocabulary machinery in ../normalise.ts; the contract is what puts it on this adapter (H3).
    normaliseSessions: normaliseCopilotSessions,
    createNormaliser: copilotNormaliser,
  }
}

// The run's own terminal line wins where there is one — `result` in a captured stream,
// `session.shutdown` in a discovered transcript — it is written before the process exits, so
// deferring to the lock instead would report `working` for the moment between the two. Where there
// is neither, the lock is the only evidence — and a session with no terminal line and no live
// process crashed or was SIGKILLed, so calling that `completed` would put a green row on work that
// never happened.
function statusOf(run: RunState, running: boolean): CopilotStatus {
  if (run.exitCode !== null) return run.status
  return running ? 'working' : 'failed'
}
