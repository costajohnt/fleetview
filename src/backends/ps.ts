// What ps knows about a live pid: when it started and what command line it is running. Both
// process-backed backends persist a pid past the life of the run it named (claude's run meta for up
// to thirty days, copilot's inuse lock across a crash), and the OS is free to hand that pid to an
// unrelated process — so before either backend group-SIGTERMs a stored pid, it asks whether the
// process still looks like the run the pid was recorded for.
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ProcessBackend } from '../types.ts'

// null = the pid does not exist (ps exited non-zero): the run already finished.
// 'unavailable' = ps itself is missing or does not speak this dialect (busybox has neither -o nor
// lstart): the caller cannot verify, which is not the same as verified-stale — refusing here would
// make every abort on such a host a silent no-op forever.
export type PidInfo = { startedAt: number; command: string } | 'unavailable' | null

export function psInfo(pid: number): PidInfo {
  // Non-positive pids are kill(2) wildcards (0 = own process group, -1 = everything signalable),
  // and a corrupt meta or lock is exactly where such a value would come from. Dead, not
  // 'unavailable': the caller must refuse to signal, not fall through to doing so. This chokepoint
  // covers every backend; the tiebreak probe below would otherwise run process.kill(0|-1, 0).
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  let out: string
  try {
    // lstart is a fixed five-token asctime date; command (the full argv, not the 15-char comm)
    // follows and may contain spaces. LC_ALL=C pins the month name to what Date.parse reads.
    // stderr is dropped: ps complains there about pids it rejects, and that would leak into
    // fleetview's alt-screen.
    // -ww: BSD ps cuts the command to $COLUMNS otherwise, and sameRun needs the session id, which
    // sits at the end of a long argv. procps and macOS both accept it.
    out = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'stat=,lstart=,command='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    // There may be no ps on the PATH at all, and ps exits non-zero (with no error code) both for a
    // dead pid and for options it does not speak (busybox rejects -o lstart the same way it reports
    // an absent pid). Signal 0 is the tiebreak:
    // a pid that demonstrably exists means the dialect, not the process, is what failed — without
    // this, every abort on such a host would read as "already finished" forever. EPERM counts as
    // exists: it is someone's process, just not ours to signal.
    try {
      process.kill(pid, 0)
      return 'unavailable'
    } catch (killErr) {
      return (killErr as NodeJS.ErrnoException)?.code === 'EPERM' ? 'unavailable' : null
    }
  }
  const [stat, ...tokens] = out.trim().split(/\s+/)
  if (stat.startsWith('Z')) return null // a zombie has exited; only its parent has yet to notice
  if (tokens.length < 6) return 'unavailable' // a ps that ignored the format string
  const startedAt = Date.parse(tokens.slice(0, 5).join(' '))
  if (!Number.isFinite(startedAt)) return 'unavailable'
  return { startedAt, command: tokens.slice(5).join(' ') }
}

// Whether a stored pid still looks like the run it was recorded for, i.e. whether abort() may
// signal it. Both process-backed backends persist a pid past the life of the run that named it, so
// the OS may have recycled it onto an unrelated process — which the group signal would kill.
//
// The argv carrying the session's id is the only accepted identity: every run is spawned with
// --session-id <id> or --resume(=)<id>, so a live run always shows it, where the old fallback (any
// claude/copilot-or-node born within a minute of the recorded time) accepted a whole class of
// processes and reopened the recycled-pid kill through that window. "No id in argv" is therefore
// refused rather than guessed at — including a ps that answered but cannot show argv. null (the
// run already finished) refuses too; 'unavailable' (no usable ps at all) passes, because
// unverifiable is not verified-stale, and refusing would make every abort on such a host a silent
// no-op forever.
export const sameRun = (info: PidInfo, id: string): boolean => info !== null && (info === 'unavailable' || info.command.includes(id))

// M15: a follow-up to a process-backed session is a second `--resume` spawn, and two of them on one
// session are two writers on one transcript with the first run un-abortable (its pid is overwritten).
// prompt() refuses while the recorded run is demonstrably alive. Stricter than sameRun on purpose:
// 'unavailable' must not refuse, or a host without a usable ps could never send a follow-up again.
export const STILL_WORKING = 'still working — wait for it to finish, or ^x to stop it'
export const isLiveRun = (pid: number | null | undefined, id: string, psImpl: (pid: number) => PidInfo): boolean => {
  if (!pid) return false
  const info = psImpl(pid)
  return info !== 'unavailable' && sameRun(info, id)
}

// A process that started well after its pid was recorded is another program on a recycled pid. One
// that did not may be the run after all, whatever its argv says: ps can truncate argv, a process can
// retitle itself, and a copilot started by hand never names its session. The minute is for clock steps.
export const maybeRun = (info: PidInfo, recordedAt: number, slackMs = 60_000): boolean =>
  info !== null && info !== 'unavailable' && info.startedAt <= recordedAt + slackMs
// Not signalled, since it may be somebody else's, and not called finished either.
export const unsureRun = (pid: number) => new Error(`pid ${pid} may be its run; end it if so`)

// Every live process and its parent; empty when ps can't say. Zombies have exited.
const psParents = () => {
  let out = ''
  try {
    out = execFileSync('ps', ['-axo', 'pid=,ppid=,stat='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {}
  return new Map([...out.matchAll(/^\s*(\d+)\s+(\d+)\s+[^Z\s]/gm)].map(([, pid, ppid]) => [Number(pid), Number(ppid)]))
}

// Asked before a run is signalled, for abort()'s `left`: its leader and everything under it, by
// pid, because Claude Code gives its tools process groups of their own. Once the leader is gone
// that link is lost: what the run left behind is known only through the `left` of the stop that
// ended it. A pid reused during the wait is only waited for, never signalled. Without ps, the
// leader is all there is to watch.
export function runProcesses(leader: number): () => number[] {
  const pids = new Set([leader])
  const parents = psParents()
  // A Set's loop also visits what is added during it, which is what walks down the tree.
  for (const parent of pids) for (const [pid, ppid] of parents) if (ppid === parent) pids.add(pid)
  return () => {
    const live = psParents()
    return [...pids].filter((pid) => (live.size ? live.has(pid) : psInfo(pid) !== null))
  }
}

// Stops a process-backed run and waits until its processes are gone, so that its worktree can go.
// Resolves to whether there was a run to stop; throws, with the reason, when one may still be live.
export async function endRun(
  backend: Pick<ProcessBackend, 'abort'>,
  id: string,
  directory: string,
  // `left`: from a stop the caller already made, waited for like this one's own.
  { left, onWait, waitMs = 5000 }: { left?: () => number[]; onWait?: () => void; waitMs?: number } = {},
): Promise<boolean> {
  const deadline = Date.now() + waitMs
  for (let stopped = left !== undefined; ; stopped = true) {
    for (let pids = left?.() ?? []; pids.length; pids = left?.() ?? []) {
      if (Date.now() >= deadline) throw new Error(`pid ${pids.slice(0, 2).join(', ')}${pids.length > 2 ? ` +${pids.length - 2}` : ''} still running`)
      onWait?.()
      await sleep(200)
    }
    // Asked again once a stopped run is gone: another process may hold the session too.
    const run = await backend.abort(id, directory)
    if (!run.aborted) return stopped
    left = run.left
  }
}
