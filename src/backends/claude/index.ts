// Claude Code as a Backend (see types.ts). The process-backed family: there is no server, so a
// session is one detached `claude -p` run whose stdout fleetview captures, and everything the roster
// shows is read back out of that capture or out of Claude Code's own transcripts. Wire shapes and
// the reasoning behind each choice below are in docs/specs/2026-07-25-claude-backend-wire.md,
// verified against claude 2.1.220.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ProcessBackend, BackendEventHandlers, EventSubscription, SessionRef } from '../../types.ts'
import { claudeNormaliser, normaliseClaudeSessions } from './normalise.ts'
import { configDir, childEnv, openPrivateAppend } from '../../registry.ts'
import { atomicWrite } from '../../paths.ts'
import { encodeProjectDir, listTranscripts, projectsDir, readTranscriptMessages, TAIL_WINDOW } from './projects.ts'
import { emptyRunState, emptyTranscriptState, parseStreamChunk, reduceRun, type ClaudeRunState } from './stream.ts'
import { isLiveRun, maybeRun, psInfo, sameRun, stillThere, STILL_WORKING, unsureRun, type PidInfo } from '../ps.ts'
import { reapRunLogs } from '../run-logs.ts'
import { newTailCursor, tailFile, type TailCursor } from '../tail.ts'
import { assertSessionId } from '../session-id.ts'

// Every flag is a "fleetview can't", stated rather than inherited. No fork() or shell() either:
// `claude --resume --fork-session` exists but nothing here drives it yet, and there is no shell
// surface. No respondPermission()/respondQuestion(): a headless run can't be answered mid-flight;
// denials are reported after the fact.
const CAPABILITIES = {
  rename: false, // no CLI surface for renaming a stored session (-n only names one at start)
  delete: false, // would mean unlinking a transcript out of ~/.claude/projects, which is Claude Code state
  savedReplies: false,
  serverDispatch: false,
} as const

// How long between reads of a run log. There is no stream to block on, so this is the whole of the
// backend's latency, and it is a local file stat: 500ms costs nothing and keeps a row within half a
// second of the truth.
const POLL_MS = 500
// How often the dead-pid sweep may ask ps about one working run.
const SWEEP_MS = 5_000

// What fleetview records for a session it dispatched, next to the log. The pid is the only handle
// abort() has, and the directory is what lets events() find this run's log from a directory alone.
type RunMeta = { id: string; directory: string; pid: number | null; startedAt: number }

export function createClaudeBackend({
  home = homedir(),
  runDir = join(configDir(), 'claude-runs'),
  spawnImpl = spawn,
  killImpl = process.kill.bind(process) as (pid: number, signal?: NodeJS.Signals | 0) => void,
  psImpl = psInfo,
  now = Date.now,
  // Injected the way connectEvents takes idleMs: a test that has to prove what happens *between*
  // two polls can't do it against a half-second interval without sleeping for one.
  pollMs = POLL_MS,
}: {
  home?: string
  runDir?: string
  spawnImpl?: typeof spawn
  killImpl?: (pid: number, signal?: NodeJS.Signals | 0) => void
  psImpl?: (pid: number) => PidInfo
  now?: () => number
  pollMs?: number
} = {}): ProcessBackend {
  const logPath = (id: string) => join(runDir, `${id}.jsonl`)
  const metaPath = (id: string) => join(runDir, `${id}.json`)

  // Rewritten by run() (a resume records the new child's pid), and run() refreshes the cache
  // itself (another fleetview's resume rewrites it too: freshMeta below), so a successful read is
  // cached — without it every poll re-reads and re-parses every run fleetview has ever dispatched,
  // forever, and the run dir only grows. A failed read isn't cached: the meta of a run being
  // dispatched right now appears a moment later.
  const metaCache = new Map<string, RunMeta>()
  const readMeta = (id: string): RunMeta | null => {
    const cached = metaCache.get(id)
    if (cached) return cached
    try {
      const parsed = JSON.parse(readFileSync(metaPath(id), 'utf8'))
      if (typeof parsed?.id !== 'string' || typeof parsed?.directory !== 'string') return null
      metaCache.set(id, parsed)
      return parsed
    } catch {
      return null // absent (a discovered session fleetview never dispatched) or torn; both mean "no pid"
    }
  }

  // For the decisions that act on a pid (prompt, attach, abort, the dead-pid sweep): another
  // fleetview's resume rewrites meta.json, and only this process's run() refreshes the cache, so
  // those read the file. The poll loop only needs `directory`, which never changes, and stays cached.
  const freshMeta = (id: string): RunMeta | null => {
    metaCache.delete(id)
    return readMeta(id)
  }

  // The pair is keyed off the log (run-logs.ts): a reaped run's meta and cache entry go with it.
  function reap() {
    for (const id of reapRunLogs(runDir, now())) {
      rmSync(metaPath(id), { force: true })
      metaCache.delete(id)
    }
  }

  // A read descriptor on a private file holding `text`, already unlinked. A file rather than a pipe:
  // a prompt larger than the pipe's buffer would be cut off if fleetview quit before claude read it.
  function openPrompt(id: string, text: string) {
    const file = join(runDir, `${id}.${randomUUID()}.prompt`)
    try {
      writeFileSync(file, text, { mode: 0o600, flag: 'wx' })
      return openSync(file, 'r')
    } finally {
      rmSync(file, { force: true })
    }
  }

  // Both dispatch and prompt spawn the same way: detached, stdout and stderr onto one appended log,
  // and no handle kept. `claude` is not a daemon — it runs, writes and exits — so nothing waits on
  // it, and the log is the only record that it happened.
  //
  // The prompt goes in on stdin, not argv (#359): `ps` shows argv to every local user. `claude -p`
  // with no positional reads it from there, and a leading `-` is plain text (verified on 2.1.358).
  function run(argv: string[], id: string, directory: string, stdinText: string) {
    // 0o700/0o600 like every other file fleetview writes: the log holds the prompt, the paths and
    // whatever the session printed, so it must not be world-readable (openPrivateAppend re-tightens
    // a pre-existing dir and file, and refuses a symlinked log).
    const fd = openPrivateAppend(runDir, logPath(id))
    // env without the opencode server password, and without this process's Claude Code session
    // markers: a dispatched agent runs attacker-influenced prompts, and that credential would hand
    // it ungated shell on the server; the markers make the child think it is a nested run of
    // fleetview's own session (see childEnv).
    const promptFd = openPrompt(id, stdinText)
    const child = spawnImpl('claude', argv, { cwd: directory, detached: true, stdio: [promptFd, fd, fd], env: childEnv() })
    closeSync(promptFd)
    // An async spawn failure (ENOENT for a missing claude) would otherwise be an unhandled error
    // event that crashes out-of-band. Writing a synthetic failed `result` into the log instead means
    // events() tails it like any other terminal line and the row goes `failed` through the normal
    // path, rather than sitting on `working` forever because nothing ever wrote to its log. Same
    // shape stream.ts reads as a failure (is_error + non-success subtype), keyed to the session so
    // the normaliser can attribute it.
    // Written at most once per spawn: 'error' and 'exit' can both fire for the same child, and two
    // terminal lines in one log is a contradiction the fold would have to arbitrate.
    let wroteSynthetic = false
    const appendSyntheticResult = () => {
      if (wroteSynthetic) return
      wroteSynthetic = true
      try {
        appendFileSync(logPath(id), `${JSON.stringify({ type: 'result', is_error: true, subtype: 'error_during_execution', session_id: id })}\n`)
      } catch {
        // the log is gone; the session is unreadable either way
      }
    }
    child.on('error', appendSyntheticResult)
    // 'error' covers only a *spawn* failure (ENOENT/EACCES on the exec). A spawn that succeeds and
    // then exits non-zero — an unknown flag, an older CLI refusing --agent/--model/--session-id, an
    // auth or config error — writes plain text that parseStreamChunk drops, so no `result` is ever
    // folded and the row renders `idle`: indistinguishable from a session created and never used.
    // The child is detached and unref'd, so this listener costs nothing.
    child.on('exit', (code) => {
      if (code !== 0) appendSyntheticResult()
    })
    child.unref()
    // The child duplicated the descriptor; the parent's copy is dead weight and would leak one fd
    // per dispatch (server-manager.ts hit the same thing).
    try {
      closeSync(fd)
    } catch {
      // already closed, or never valid
    }
    const meta: RunMeta = { id, directory, pid: child.pid ?? null, startedAt: now() }
    // atomicWrite, not a plain write: readMeta runs on every poll, and a concurrent read landing
    // mid-write got torn JSON → null → the session looked never-dispatched. Its rename is atomic, so a
    // reader sees either the old meta or the new one, never half, and its fsync means a crash can't
    // leave a truncated one.
    atomicWrite(metaPath(id), JSON.stringify(meta, null, 2))
    // A resume rewrites the meta with the new child's pid, so the cache entry from the first run
    // must go with it — abort() reading the old pid would signal a dead group and leave the live
    // resume running.
    metaCache.set(id, meta)
    return meta
  }

  return {
    name: 'claude',
    capabilities: CAPABILITIES,

    // Claude Code's own transcripts, not fleetview's run dir: a session fleetview dispatched writes
    // one too, so reading both would mean deduplicating two views of the same session for no gain.
    listSessions: async (directory, idPrefix) => listTranscripts(directory, { home, idPrefix }),

    // #233: peek and `fleetview logs` read the same transcript, mapped to opencode's message shape.
    listMessages: (id, directory) => readTranscriptMessages(id, directory, { home }),

    async dispatch({ prompt, directory, agent, model }) {
      // fleetview mints the id instead of parsing it out of the init event. The alternative is
      // holding a detached child open to read its first line before dispatch() can return a ref —
      // a read loop with a timeout, and a window where fleetview owns a process it cannot name.
      const id = randomUUID()
      // Spelled with '=' because that is the form the spike ran; --verbose is not optional, the
      // CLI refuses --output-format=stream-json under --print without it.
      const argv = ['-p', '--output-format=stream-json', '--verbose', '--session-id', id]
      if (model) argv.push('--model', model)
      if (agent) argv.push('--agent', agent)
      // The prompt is delivered via stdin (#359) instead of as a positional argument, so it does
      // not appear in `ps aux` output visible to all local users.
      run(argv, id, directory, prompt)
      reap()
      return { id, directory }
    },

    // Resume is scoped by cwd: the same id from a sibling directory fails with "No conversation
    // found" before any API call, so `directory` here is load-bearing rather than a label.
    // The text is delivered via stdin (#359) for the same reason as dispatch: argv is world-readable
    // in `ps aux`, stdin is not.
    // Refused while the recorded run is still alive (M15): a second resume would race the first on
    // one transcript and overwrite the meta pid abort() needs.
    prompt: async (id, text, directory) => {
      assertSessionId(id) // before the meta read, which builds a path from it
      if (isLiveRun(freshMeta(id)?.pid, id, psImpl)) throw new Error(STILL_WORKING)
      return run(['--resume', id, '-p', '--output-format=stream-json', '--verbose'], id, directory, text)
    },

    // Same subscription contract as opencode's, satisfied by polling rather than by a socket:
    // stop() ends the loop, done resolves when the loop has actually finished.
    //
    // Two sources. A run fleetview dispatched is tailed from the stream fleetview captured, which is
    // complete — including the `result` event that says how it ended. A session discovered from
    // ~/.claude/projects is tailed from Claude Code's transcript, whose `assistant` records carry
    // message.content in the same shape, so last-output is real rather than inferred. What the
    // transcript has no record of is completion, which is why such a session is seeded 'idle' by
    // emptyTranscriptState rather than 'working' — see stream.ts.
    events({ directory }: { directory: string }, { onEvent, onOnline }: BackendEventHandlers): EventSubscription {
      let stopped = false
      let wake: (() => void) | undefined
      // One tail cursor per file (see tail.ts), so each poll reads only what was appended.
      const cursors = new Map<string, TailCursor>()
      // Accumulated run state across polls — used by the dead-pid check below to detect runs that
      // still read 'working' after the process has exited (e.g. SIGKILL, OOM, machine reboot).
      // Lives here rather than in the while loop so it persists between polls and prevents
      // re-writing the synthetic result on every subsequent cycle.
      const runFolded = new Map<string, ClaudeRunState>()
      // When the sweep last ran ps for a run: psInfo is a synchronous fork, so once per SWEEP_MS per
      // working run, not once per poll.
      const sweptAt = new Map<string, number>()

      // Reads whatever has been appended to `file` since the last call and hands each parsed line to
      // onEvent. Keyed separately from the path so a run log and a transcript can never share a
      // cursor, though in practice only one of the two is ever tailed for a given session.
      function tail(key: string, file: string, source: 'run' | 'transcript') {
        const first = !cursors.has(key)
        let cursor = cursors.get(key) ?? newTailCursor()
        // #235: a transcript seen for the first time is read from its last TAIL_WINDOW only. Its
        // lines can only ever give the row its last output (a transcript has no init or result to
        // move the status; see stream.ts), and parsing every line of every transcript whole was most
        // of a 35s `ls`. The window opens mid-line; that cut line is not JSON and is skipped.
        if (first && source === 'transcript') {
          try {
            cursor.offset = Math.max(0, statSync(file).size - TAIL_WINDOW)
          } catch {
            // gone or unreadable: tailFile below reports it the same way it always has
          }
        }
        const windowed = first && cursor.offset > 0
        cursors.set(key, cursor)
        let r = tailFile(cursor, file)
        // null: meta written, log not yet — the next poll will find it. Empty text: nothing
        // appended (a bare reset already cleared the cursor; there is nothing to parse).
        // A window that read nothing is forgotten, so the next poll windows again and still gets
        // the whole-read fallback below.
        if (!r?.text) {
          if (windowed) cursors.delete(key)
          return
        }
        let { events, rest } = parseStreamChunk(cursor.rest + r.text)
        // No assistant text in the window means the last output is further back: read it all.
        if (windowed && !r.reset && !reduceRun(events, emptyTranscriptState()).lastOutput) {
          cursor = newTailCursor()
          cursors.set(key, cursor)
          r = tailFile(cursor, file)
          if (!r?.text) return
          ;({ events, rest } = parseStreamChunk(cursor.rest + r.text))
        }
        cursor.rest = rest
        // Raw objects, unnormalised, exactly as opencode hands over its raw SSE payloads — per
        // types.ts the shape is the backend's own and the roster reads it through per-backend
        // normalisation. A transcript line is tagged so the normaliser seeds it 'idle' (a transcript
        // has no `result`, so seeding 'working' would strand it there); a run's lines are untagged
        // and seed 'working' as before.
        for (const e of events) onEvent(directory, source === 'transcript' ? { ...(e as Record<string, unknown>), __source: 'transcript' } : e)
        // Accumulate the folded run state across polls so the dead-pid check below can compare
        // against the full picture rather than just this poll's new lines.
        if (source === 'run') {
          const runId = key.slice('run:'.length)
          // A reset re-reads the log from the top (tail.ts), so the old fold must go with it.
          const prev = (r.reset ? undefined : runFolded.get(runId)) ?? emptyRunState()
          runFolded.set(runId, reduceRun(events, prev))
        }
      }

      const done = (async () => {
        // There is no server to be offline from — the CLI is local and either present or not — so
        // the directory is online for as long as anyone is subscribed, and onOffline never fires.
        onOnline?.(directory)
        while (!stopped) {
          let names: string[] = []
          try {
            names = readdirSync(runDir)
          } catch {
            // no run dir yet: nothing has been dispatched. Keep polling; one may be.
          }
          // Ids fleetview dispatched, so the transcript pass below can skip them: a dispatched
          // session has both a captured stream and a transcript, and tailing both would deliver
          // every assistant message twice.
          const dispatched = new Set<string>()
          // Every key this poll tailed. A cursor whose file is no longer visible — its run log
          // reaped after KEEP_RUNS_MS, its transcript deleted — pins an offset, a decoder and a
          // partial-line string forever; in a long-lived TUI that is a slow leak, so anything not
          // seen this poll is dropped. A file that comes back starts from a fresh cursor, which is
          // what a new file needs anyway.
          const live = new Set<string>()
          for (const name of names) {
            if (!name.endsWith('.json')) continue
            const id = name.slice(0, -'.json'.length)
            const meta = readMeta(id)
            if (meta?.directory !== directory) continue
            dispatched.add(id)
            live.add(`run:${id}`)
            tail(`run:${id}`, logPath(id), 'run')
          }
          for (const t of listTranscripts(directory, { home })) {
            if (dispatched.has(t.id)) continue
            live.add(`transcript:${t.id}`)
            tail(`transcript:${t.id}`, join(projectsDir(home), encodeProjectDir(directory), `${t.id}.jsonl`), 'transcript')
          }
          for (const key of cursors.keys()) {
            if (live.has(key)) continue
            cursors.delete(key)
            runFolded.delete(key.slice('run:'.length))
            sweptAt.delete(key.slice('run:'.length))
          }
          // Dead-pid detection: covers runs whose process was killed by a signal (SIGKILL, OOM,
          // machine reboot) when no exit listener is present — i.e. fleetview restarted or a
          // different instance is reading a run it did not dispatch. For every run still showing
          // 'working' after all tailing, check whether the recorded pid is actually alive. If ps
          // confirms the pid is gone (null, not 'unavailable'), write a synthetic result once and
          // mark the in-memory state as failed so subsequent polls do not re-append.
          const at = now()
          for (const id of dispatched) {
            const state = runFolded.get(id)
            if (!state || state.status !== 'working') continue
            if (at - (sweptAt.get(id) ?? -Infinity) < SWEEP_MS) continue
            sweptAt.set(id, at)
            // From disk (freshMeta): a cached finished pid would read as dead while another
            // instance's resume is live.
            const meta = freshMeta(id)
            if (!meta) continue
            // No pid: the spawn itself failed, so there is no process to find either.
            const info = meta.pid ? psImpl(meta.pid) : null
            // ps can't say, or the pid is alive and still this run: leave it. A live pid counts as
            // recycled (after a reboot, say) only when its argv does not name the run AND it started
            // well after this run did: ps can truncate or a process can retitle its argv, and a
            // failure line in a live run's log is worse than a row left working.
            if (info === 'unavailable') continue
            if (sameRun(info, id) || maybeRun(info, meta.startedAt)) continue
            // Process confirmed dead but log still shows working: write a synthetic result once.
            runFolded.set(id, { ...state, status: 'failed' })
            try {
              // Leading newline: a run killed mid-write leaves a partial last line, and this one
              // would otherwise join it into one unparseable line. Blank lines are skipped.
              appendFileSync(logPath(id), `\n${JSON.stringify({ type: 'result', is_error: true, subtype: 'error_during_execution', session_id: id })}\n`)
            } catch {
              // the log is gone; the session is unreadable either way
            }
          }
          if (stopped) break
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, pollMs)
            // stop() resolves the sleep instead of waiting it out, so done settles promptly on
            // unmount rather than up to a poll interval later.
            wake = () => {
              clearTimeout(timer)
              resolve()
            }
          })
          wake = undefined
        }
      })()

      return {
        done,
        stop: () => {
          stopped = true
          wake?.()
        },
      }
    },

    // cwd is the caller's job (cli.ts already passes `cwd: target.worktree` to the pty host), and it
    // has to be the session's directory or --resume won't find the session at all. The id is
    // re-asserted here because it becomes argv: discovery already refuses malformed ids, but this is
    // the last line before a spawn and a thrown name beats a spawned flag (session-id.ts).
    // Refused while the recorded run is alive, for the same reason prompt() is (M15): an interactive
    // --resume beside the headless run is a second writer on one transcript.
    attach: ({ id }: SessionRef) => {
      assertSessionId(id)
      if (isLiveRun(freshMeta(id)?.pid, id, psImpl)) throw new Error(STILL_WORKING)
      // childEnv: no server password, no Claude Code session markers (see childEnv). Detaching
      // kills the interactive child, so it does not survive a detach.
      return { argv: ['claude', '--resume', id], env: childEnv(), survivesDetach: false }
    },

    // Negative signal, so the whole process group goes: `detached: true` made the child a group
    // leader, and killing the pid alone would leave its tool subprocesses (a running test suite, a
    // build) orphaned and still writing.
    abort: async (id) => {
      const meta = freshMeta(id)
      if (!meta?.pid || meta.pid <= 1) return { aborted: false } // -1 would signal everything
      const group = -meta.pid
      const left = () => stillThere([group], killImpl)
      // The meta outlives the run by up to KEEP_RUNS_MS, so this pid can be weeks stale and the OS
      // may have handed it to an unrelated process — which the group signal below would kill. A
      // live pid is only trusted when it still looks like this run (sameRun in ps.ts).
      const info = psImpl(meta.pid)
      // The leader is gone, but a tool process it left behind keeps the group alive. Such a group is
      // reported and not signalled: it is probably this run's, and a stale id could be another's.
      if (info === null) return { aborted: false, left }
      if (!sameRun(info, id)) {
        if (maybeRun(info, meta.startedAt)) throw unsureRun(meta.pid)
        return { aborted: false }
      }
      try {
        killImpl(group, 0) // a signal that would be refused throws here, before anything is recorded
        // A SIGTERM'd `claude -p` writes no `result` (verified: exit 143, nothing after init), and the
        // exit listener that writes one lives only in the fleetview that spawned the run. So the stop
        // writes its own terminal line, before the kill so it is the first result and wins over the
        // spawner's synthetic failure. On a run that had already finished, the run's own result is
        // already first and this line is ignored by the fold.
        try {
          appendFileSync(logPath(id), `\n${JSON.stringify({ type: 'result', is_error: true, subtype: 'aborted', session_id: id })}\n`)
        } catch {
          // the log is gone; the session is unreadable either way
        }
        killImpl(group, 'SIGTERM')
        return { aborted: true, left }
      } catch (e) {
        // ESRCH: the run already finished. Aborting a finished session is a no-op, not a failure.
        // Anything else (EPERM) is a run that is still going, and the callers must hear so.
        if ((e as NodeJS.ErrnoException)?.code !== 'ESRCH') throw e
        return { aborted: false }
      }
    },

    // Not silent no-ops: the roster is supposed to hide these behind the capability flags, and a
    // caller that got here anyway has a bug that a resolved promise would hide.
    rename: async () => {
      throw new Error('claude cannot rename a session: the CLI has no surface for it (capabilities.rename is false)')
    },
    delete: async () => {
      throw new Error('claude cannot delete a session: it would mean unlinking a transcript out of ~/.claude/projects, which is Claude Code state')
    },
    // The translation into the store's vocabulary lives in ./normalise.ts, on top of the shared
    // vocabulary machinery in ../normalise.ts; the contract is what puts it on this adapter (H3).
    normaliseSessions: normaliseClaudeSessions,
    createNormaliser: claudeNormaliser,
  }
}
