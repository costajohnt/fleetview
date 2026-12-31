import { hasSession } from './roster-store.ts'
import { DEFAULT_BACKEND, isProcessBackend } from './backends/index.ts'
import { allProjectDirectories, displayProject, rememberSandboxes } from './worktree.ts'
import { byBranch } from './pull-requests.ts'
import { applyProcessListing, seedDirectory, streamProcessBackend } from './seeding.ts'
import { asNumber, asString, isRecord } from './types.ts'
import type { AppAction, Backend, EventSubscription, ListedSession, OpencodeEvent, ProcessBackend, Project, PullRequest, SeedChain, SeedOptions, SeedOutcome, ServerRef, StreamProject } from './types.ts'
import { listedKey, type SeenMap } from './seen-store.ts'
import type { SessionStore } from './session-store.ts'
import type { RosterClient } from './backends/opencode/client.ts'
import { ownershipKnown } from './backends/opencode/request.ts'
import type { Roster, RosterOp, RosterSession } from './roster-store.ts'
import type { connectEvents } from './backends/opencode/event-mux.ts'
import { noteExit } from './paths.ts'

// undici's "fetch failed" keeps the useful part (ECONNREFUSED, ENOTFOUND) on `cause`.
export const errorText = (e: unknown) => {
  if (!(e instanceof Error)) return String(e)
  const cause = isRecord(e.cause) ? asString(e.cause.code) ?? asString(e.cause.message) : undefined
  return cause ? `${e.message} (${cause})` : e.message
}

// repoll keeps stale (vanished) projects in place — only union in what's fresh, never drop.
// `time` is a project row's own wire field, so the sort reads it the way every other payload is
// read: narrowed, and treated as "no timestamp" when it isn't the number it is meant to be.
const projectUpdatedAt = (p: Project) => (isRecord(p.time) ? asNumber(p.time.updated) ?? 0 : 0)
const sortProjects = (list: Project[]) => [...list].sort((a, b) => projectUpdatedAt(b) - projectUpdatedAt(a))
// `prev` itself when the merge changes nothing, so an idle tick does not re-render all of App (#252).
// Compared as JSON: a project row is a plain wire record, and each tick parses a fresh copy.
export const mergeProjects = (prev: Project[], fresh: Project[]) => {
  const freshKeys = new Set(fresh.map((p) => p.worktree))
  const next = sortProjects([...fresh, ...prev.filter((p) => !freshKeys.has(p.worktree))])
  return JSON.stringify(next) === JSON.stringify(prev) ? prev : next
}

// How often the projects already streaming are re-listed and re-reconciled. The stream is the live
// source for them; this pass only heals what it dropped (a lost status frame, a session retired
// elsewhere), and it costs a listing plus the status/permission/question reads per worktree — so it
// runs at the old 30s cadence while the cheap tick above it stays at a couple of seconds.
export const RESYNC_MS = 30_000
// How many `gh` or `git` processes a pull-request refresh runs at a time.
const PR_PROCESSES = 8
// `stopped` ends it between batches, with whatever has answered.
const inBatches = async <T>(dirs: string[], run: (dir: string) => Promise<T>, stopped: () => boolean): Promise<T[]> => {
  const out: T[] = []
  for (let i = 0; i < dirs.length && !stopped(); i += PR_PROCESSES) out.push(...(await Promise.all(dirs.slice(i, i + PR_PROCESSES).map(run))))
  return out
}
// How long recovery may run before the server-down banner goes up without waiting for its answer.
export const SLOW_RECOVERY_MS = 1000

// Pull requests, keyed the way they are looked up: branch to pull requests, plus the branch each
// project directory is on. `reasons` maps repository directory to why THAT repository has no data,
// shown in peek rather than as a notice, so one repo's failure is never pinned on another.
export type PullRequestIndex = { byBranch: Map<string, PullRequest[]>; branches: Map<string, string>; reasons: Map<string, string> }

// Everything discovery owns. A fresh object (and fresh sets) on every change, never mutated in
// place, so App reads it the way it reads the session store: subscribe, re-render, read.
export type DiscoverySnapshot = {
  projects: Project[]
  offlineProjects: ReadonlySet<string>
  pullRequests: PullRequestIndex
  // Worktrees that successfully listed their sessions this process lifetime.
  seededProjectKeys: ReadonlySet<string>
  // The same for the process backends: listedKey of each directory one has listed.
  processListed: ReadonlySet<string>
  // Worktrees whose last opencode listing stopped at the page cap: a session absent from it may exist.
  cutShort: ReadonlySet<string>
  // Worktrees already handed to seedAndStream: the poll's new-vs-repeat gate, and (#43) the
  // just-dispatched window the ghost arm must not judge.
  knownWorktrees: ReadonlySet<string>
  // #43: a `client.listProjects()` round has completed. The second ghost arm's only evidence; an
  // unreachable server never completes one, so F1's offline protection survives.
  projectsListed: boolean
  // False until the first round has seeded what it found (or failed): until then an empty roster
  // means "not looked yet", and App draws a loading line instead of the empty-state hint.
  listed: boolean
  // null while the server answers; otherwise why it does not, for the banner.
  serverDown: { reason?: string } | null
}

export type DiscoveryOptions = {
  serverReady: boolean
  // The launch directory. Without opencode there is no project list, so this and the roster's own
  // member directories are the projects (M7).
  cwd?: string
  client: RosterClient
  store: SessionStore
  seen?: SeenMap
  server: ServerRef
  connectEventsImpl: typeof connectEvents
  ensureServerImpl?: () => Promise<{ ok: boolean; server: ServerRef; reason?: string }>
  onAction: (action: AppAction) => unknown
  exit: () => void
  projectPollMs: number
  // How often the pull-request labels are re-fetched, on the projects tick but far less often.
  prPollMs: number
  // How often the already-streaming projects are re-listed and re-reconciled; the tick between
  // those passes still discovers new projects, re-reads the roster and lists claude/copilot.
  resyncMs: number
  initialBackend: string
  backendRegistry: Record<string, Backend>
  fetchPullRequestsImpl: (dir: string) => Promise<{ prs: PullRequest[]; reason: string | null }>
  branchOfImpl: (dir: string) => Promise<string | null>
  persistRoster?: ((roster: Roster, ops: RosterOp[]) => void) & { reload?: () => Roster | null }
  // App's roster: read at call time, and replaced (ref and state together) by the cross-instance sync.
  roster: () => Roster
  replaceRoster: (roster: Roster) => void
  // Run at the start of every opencode tick: peek's saved replies get another go.
  flushSavedReplies?: () => void
  // App-side roster removal (updateRoster + withoutMember): explicit delete evidence from the
  // stream is the only path allowed to prune members — see the onEvent handler below.
  onSessionDeleted: (directory: string, id: string) => void
  // True while a pty child owns the terminal; a fallback-port remount waits for it to hand back.
  attachedRef?: { current: boolean }
}

export type Discovery = {
  // Seeds once and starts the poll (when the server is ready). Idempotent.
  start: () => void
  // Stops the poll and every stream. The controller is spent afterwards.
  stop: () => void
  subscribe: (fn: () => void) => () => void
  snapshot: () => DiscoverySnapshot
  // The per-worktree seed chain: every live-state seed for a worktree runs through it, so two never
  // overlap outside the watermark protocol (M2). The peek failure paths reconcile through it.
  reconcile: SeedChain
  // The next tick re-syncs the streaming projects now, not at resyncMs.
  resyncNow: () => void
  // Starts streaming a directory a dispatch just made, without waiting for the next poll.
  streamProject: StreamProject
  // Starts streaming a backend that wasn't active (an `@backend` dispatch). `directory` is a
  // worktree the dispatch just made locally: in no project record yet, or ever.
  activateBackend: (name: string, directory?: string) => Promise<void>
  // A dispatch's own evidence: the directory listed fine, or failed and is offline.
  noteSeeded: (worktree: string, list?: ListedSession[] & { truncated?: boolean }) => void
  setOffline: (worktree: string, offline: boolean) => void
}

const withAdded = (s: ReadonlySet<string>, item: string) => (s.has(item) ? s : new Set(s).add(item))
const withDeleted = (s: ReadonlySet<string>, item: string) => {
  if (!s.has(item)) return s
  const next = new Set(s)
  next.delete(item)
  return next
}

// The discovery controller: project polling, per-worktree seeding and SSE streams, the
// non-opencode backend discovery loop, pull-request refresh, and the external-roster sync. Plain
// objects, no React: App creates one, starts it on mount, stops it on unmount, and reads its
// snapshot; dispatch and peek call its entry points directly.
export function createDiscovery({
  serverReady,
  cwd,
  client,
  store,
  seen,
  server,
  connectEventsImpl,
  ensureServerImpl,
  onAction,
  exit,
  projectPollMs,
  prPollMs,
  resyncMs,
  initialBackend,
  backendRegistry,
  fetchPullRequestsImpl,
  branchOfImpl,
  persistRoster,
  roster,
  replaceRoster,
  flushSavedReplies = () => {},
  onSessionDeleted,
  attachedRef,
}: DiscoveryOptions): Discovery {
  let state: DiscoverySnapshot = {
    projects: [],
    offlineProjects: new Set(),
    pullRequests: { byBranch: new Map(), branches: new Map(), reasons: new Map() },
    seededProjectKeys: new Set(),
    cutShort: new Set(),
    processListed: new Set(),
    knownWorktrees: new Set(),
    projectsListed: false,
    listed: false,
    serverDown: null,
  }
  const listeners = new Set<() => void>()
  // Notifies only when something actually changed, so an idle tick re-renders nothing (#252).
  const update = (patch: Partial<DiscoverySnapshot>) => {
    if ((Object.keys(patch) as (keyof DiscoverySnapshot)[]).every((k) => state[k] === patch[k])) return
    state = { ...state, ...patch }
    for (const fn of [...listeners]) fn()
  }
  const noteSeeded = (w: string, list?: ListedSession[] & { truncated?: boolean }) =>
    update({ seededProjectKeys: withAdded(state.seededProjectKeys, w), cutShort: list?.truncated ? withAdded(state.cutShort, w) : withDeleted(state.cutShort, w) })
  const noteKnown = (w: string) => update({ knownWorktrees: withAdded(state.knownWorktrees, w) })
  const forgetKnown = (w: string) => update({ knownWorktrees: withDeleted(state.knownWorktrees, w) })
  const setOffline = (w: string, offline: boolean) =>
    update({ offlineProjects: offline ? withAdded(state.offlineProjects, w) : withDeleted(state.offlineProjects, w) })
  // `reason` is shown on the banner; a call without one keeps the reason already there.
  const setServerDown = (down: boolean, reason?: string) => {
    const prev = state.serverDown
    update({ serverDown: !down ? null : prev && (reason === undefined || reason === prev.reason) ? prev : { reason: reason ?? prev?.reason } })
  }

  const conns = new Map<string, EventSubscription>() // worktree -> stream handle, for stop()
  let started = false
  let cancelled = false
  let polling = false
  let prsInFlight = false
  let prsAt = -Infinity // the first tick fetches; later ones wait out prPollMs
  let resyncAt = -Infinity // the first tick resyncs; later ones wait out resyncMs
  // A tick threw (server down) since the last resync. Then the gap since that resync is the
  // outage, not one interval, and a run that went absent in it has no duration worth reporting.
  let tickFailedSinceResync = false
  // When a tick last threw. A seed queued on a healthy resync can land its status answer after an
  // outage that began while it was out; it only closes runs if no tick failed since it started.
  let tickFailedAt = -Infinity
  // Worktrees whose periodic seed has not settled. chainSeed is not awaited by the tick, so
  // without this a listing slower than the poll queues another one every tick and the chain only
  // grows. Only the periodic pass checks it: mount, reconnect and peek still chain, because each
  // of those carries a reason the in-flight seed may not cover.
  const periodicSeeds = new Set<string>()
  // A flag on the clock, not a second pass: the next tick (a couple of seconds away) does the
  // same additive, chained re-sync it would have done at resyncMs, so it keeps every guard the
  // periodic one has — a worktree whose previous seed has not settled is still skipped.
  const resyncNow = () => {
    resyncAt = -Infinity
  }
  let pendingReconnect = false
  // exit.log never rotates, so a failure that repeats every tick is written once until it changes.
  // Keyed with the digits blanked, so a status, port or count that varies (or two failures that
  // alternate) is still one line; cleared when full so a long session can log a new one later.
  const logged = new Set<string>()
  const logOnce = (line: string) => {
    const key = line.replace(/\d+/g, '#')
    if (logged.has(key)) return
    if (logged.size >= 32) logged.clear()
    logged.add(key)
    noteExit(line)
  }
  let intervalId: ReturnType<typeof setInterval> | undefined

  // Live-state reconciliation: GET /session/status + GET /permission + GET /question catch a
  // session mid-run or a permission/question already pending at fleetview launch/reconnect that a
  // fresh SSE stream wouldn't otherwise report until its next change. Best-effort — failures
  // never block seeding.
  // I2: statuses seed FIRST and are awaited before permissions+questions seed — session.status's
  // idle-clear must land ahead of the fresh pending seed, not race it, or a handler-style
  // clear could wipe an entry the authoritative reseed was about to (re)add. The __seq mark is
  // captured BEFORE issuing the GETs (the very first line) and passed to both seeds — it lets
  // seedPermissions/seedQuestions tell a pre-seed entry (safe to drop if the fresh list lacks it)
  // from one that landed live while these GETs were still in flight (must survive the replace).
  // That watermark is what makes it safe to connect the SSE stream before this seed lands (below).
  // Reports each list separately. A single combined flag conflated three independent requests:
  // a peek path that only cares whether `/question` succeeded would see failure because
  // `/session/status` timed out, and blind-re-add a question the fresh list had correctly
  // dropped — resurrecting a request the server has already accepted an answer for, which is
  // exactly what the fallback exists to avoid.
  // `additive: true` is the periodic pass's form of the pending seed. The default replace is
  // *authoritative* — an entry missing from the response is dropped — which is right when
  // reconnecting after missing events, but wrong to repeat on a timer: if `GET /permission` ever
  // omitted a genuinely pending request, a rare reconnect-only drop would become a recurring one.
  // So the timer used to seed statuses only. That left a real hole: a lost `session.status` frame
  // self-heals within one poll, but a lost `permission.asked`/`question.asked` frame had no
  // recovery path at all, and the row sat rendering "working" with a blocked run behind it and no
  // token spend until the user restarted. Systematic rather than rare, because opencode's event
  // stream is per-directory and a dispatched session runs in its own git worktree — statuses for
  // those still refresh (the poll hits GET /session/status per worktree), permissions and
  // questions had no equivalent. The additive mode only ADDS what the store is missing and never
  // deletes, so the timer can run it without the omission risk, and the authoritative replace
  // stays exactly where it was: mount, reconnect, and the peek reconcile paths.
  const seedLiveState = async (worktree: string, { pending = true, additive = false, closeRuns = false, relist = false, shared }: SeedOptions = {}): Promise<SeedOutcome> => {
    const startedAt = Date.now()
    // Before anything else, because `setSessions` is the only thing that learns which sessions are
    // subagents, and every seed below can otherwise mint a row for one. A subagent spawned since
    // the last listing is unknown, so its first `session.status` creates a record; this is what
    // closes that window on the poll interval instead of leaving it open until the next reconnect
    // or dispatch. It also retires a session that has vanished from the listing — deleted from
    // opencode's own TUI, or by a `session.deleted` the stream was down for — with one exception
    // fleetview cannot close: a record it has never listed, which is indistinguishable from a
    // session created since the last listing (the row a dispatch has this instant created).
    let listed: ListedSession[] | undefined
    if (relist) {
      try {
        const list = await client.listSessions(worktree)
        listed = list
        if (cancelled) return { permissions: false, questions: false }
        noteSeeded(worktree, list)
        // The one reconcileListing caller, because it is the one chainSeed serializes per worktree —
        // so a stale listing can never land after a newer one and delete what the newer one just
        // saw. Every other listing goes through setSessions, which never retires.
        store.reconcileListing(worktree, list, seen, { owner: 'opencode' })
      } catch {
        // A failed relist is not worth flagging the project offline for — the stream is the
        // authority on that, and the next tick tries again.
      }
    }
    // A shared status answer was fetched after its own watermark, which is the one that holds it.
    return seedDirectory(store, client, worktree, {
      mark: shared?.mark,
      statusOf: shared?.statusOf,
      listed,
      pending,
      additive,
      closeRuns: closeRuns && tickFailedAt < startedAt,
    })
  }

  // M2: per-worktree promise chain — mount/onOnline/repoll/reconcile all route seedLiveState
  // calls through this, so two seeds for the same worktree never overlap outside the watermark
  // protocol above. Also eliminates the startup double-fetch: mount's initial seed and the first
  // onOnline resync now run sequentially instead of both firing their GETs concurrently.
  const seedChains = new Map<string, Promise<SeedOutcome>>()
  const chainSeed: SeedChain = (w, options) => {
    const failed = { permissions: false, questions: false }
    const next = (seedChains.get(w) ?? Promise.resolve()).then(() => seedLiveState(w, options)).catch(() => failed)
    seedChains.set(w, next)
    return next
  }
  // Exposed as `reconcile` so the peek reconcile paths use the same chain. They used to call
  // seedMark() and seedPermissions/seedQuestions directly, which is exactly the overlap the chain
  // prevents: a reconnect's older snapshot could land after a newer one and re-insert a permission
  // the server had already accepted an answer for.

  const seedAndStream = async (worktree: string) => {
    // M14: idempotency lives here, not at callers — the dispatch path and a poll tick can both
    // reach this for the same worktree (the poll awaits gh calls before computing newOnes), and
    // a second run's `conns.set` would orphan the first connection's stop() so it
    // reconnects and double-delivers forever. knownWorktrees covers the in-flight window (it is
    // added below and deleted on failure, so retries still work); conns covers established ones.
    if (conns.has(worktree) || state.knownWorktrees.has(worktree)) return
    noteKnown(worktree)
    try {
      const sessions = await client.listSessions(worktree)
      if (cancelled) return
      noteSeeded(worktree, sessions)
      store.setSessions(worktree, sessions, seen)
      const conn = connectEventsImpl(
        { ...server, directory: worktree },
        {
          onEvent: (directory, e: OpencodeEvent) => {
            store.apply(directory, e)
            // Explicit delete evidence only — never prune members merely absent from a listing;
            // offline projects must keep members (F1).
            const id = e.type === 'session.deleted' ? e.properties?.info?.id : undefined
            if (id && hasSession(roster(), directory, id)) {
              onSessionDeleted(directory, id)
            }
          },
          onOffline: (directory) => {
            setOffline(directory, true)
            // #216: a lost stream withholds the password until a probe re-checks the server; the
            // poll's recovery path is that probe, so run it now rather than up to an interval later.
            if (!ownershipKnown(`http://${server.host}:${server.port}`)) void refresh()
          },
          onOnline: (directory) => {
            setOffline(directory, false)
            // project's stream just came back: re-seed in case we missed events while offline.
            // fire-and-forget — a racing failure re-flags it offline via other paths.
            client
              .listSessions(directory)
              .then((list) => {
                noteSeeded(directory, list)
                store.setSessions(directory, list, seen)
                chainSeed(directory)
              })
              .catch(() => {})
          },
        },
      )
      if (cancelled) return conn.stop()
      conns.set(worktree, conn)
      // I2: fire-and-forget, not awaited — the stream is already connecting above, and the
      // seq-watermark inside seedLiveState makes a seed that resolves after live events have
      // already landed safe (event-fresh entries survive the replace instead of being deleted).
      // M2: routed through chainSeed, not called directly — serializes against any other
      // pending seed for this worktree (e.g. a fast onOnline flap right after mount).
      chainSeed(worktree)
    } catch {
      if (!cancelled) {
        setOffline(worktree, true)
        forgetKnown(worktree) // let the next repoll retry it fully, not skip it forever
      }
    }
  }

  // Backends other than opencode, streamed only once something has asked for them: the launch
  // default (--backend / FLEETVIEW_BACKEND), a roster membership left by a previous run, or an
  // `@backend` dispatch. A pure-opencode user never activates one, so nothing here ever runs for
  // them — no extra polling, and no other tool's sessions in their roster.
  // Without opencode (M7) the registry holds no opencode adapter, and every backend it does hold
  // is active from the start: they are the whole roster now, not an opt-in beside opencode.
  const hasOpencode = Boolean(backendRegistry[DEFAULT_BACKEND])
  const activeBackends = new Set<string>(hasOpencode ? [DEFAULT_BACKEND, initialBackend] : Object.keys(backendRegistry))
  // A roster membership, left by a previous run or added by another process, activates its backend.
  // `backend` is a member field the roster file carries, so it is read like every other one:
  // narrowed first. Absent (or anything but a name) means opencode, which is the default.
  const adoptMembers = (sessions: RosterSession[]) => {
    for (const m of sessions) {
      const memberBackend = asString(m.backend)
      if (!memberBackend || memberBackend === DEFAULT_BACKEND) continue
      activeBackends.add(memberBackend)
      // Without this the row is untagged in the store, and so swept as opencode's by the three
      // seeds the moment its project comes online.
      store.noteOrigin(m.worktree, m.id, memberBackend)
    }
  }
  const backendConns = new Map<string, EventSubscription>() // `${name}:${worktree}` → subscription, for stop()

  // Connect (once) and re-list (every call) one backend in one directory. Listing every time is
  // what makes discovery keep up: a process-backed backend has no event for "a session you have
  // never seen exists", so the periodic listing is the only way one started outside fleetview —
  // or by a previous fleetview run — ever appears.
  const connectBackend = (name: string, backend: ProcessBackend, worktree: string) => {
    const key = `${name}:${worktree}`
    if (backendConns.has(key)) return
    const conn = streamProcessBackend(store, name, backend, worktree)
    if (cancelled) conn.stop()
    else backendConns.set(key, conn)
  }
  // Every directory in one call, never one call each: copilot's state is machine-wide files, so a
  // listing per directory read every session on the machine N times (#252, #343).
  const streamBackendIn = async (name: string, dirs: string[]) => {
    // opencode has its own path above: it lists over the client and streams through the shared mux.
    const backend = backendRegistry[name]
    if (!isProcessBackend(backend)) return
    try {
      const byDir = await backend.listSessionsIn(dirs)
      if (cancelled) return
      // Before the first subscription: the store restores what seen.json remembers (a stop, an error)
      // only onto a session it has no record of, and events make records. Again after it, because
      // replayed events stamp rows with the time of the replay.
      const apply = () => dirs.forEach((d) => applyProcessListing(store, name, d, backend.normaliseSessions(byDir.get(d)), seen))
      apply()
      const unconnected = dirs.filter((d) => !backendConns.has(`${name}:${d}`))
      for (const d of unconnected) connectBackend(name, backend, d)
      if (unconnected.length) apply()
      update({ processListed: dirs.reduce((s, d) => withAdded(s, listedKey(d, name)), state.processListed) })
    } catch {
      // A CLI that isn't installed, or a state directory that doesn't exist. Both are "no sessions
      // here", and neither is worth flagging the project offline for.
      if (!cancelled) for (const d of dirs) connectBackend(name, backend, d)
    }
  }
  // For the dispatch path: `@claude fix the tests` has to start streaming claude before the row
  // it just created can ever update.
  // `directory` is a worktree the dispatch just made locally: in no project record yet, or ever.
  const activateBackend = async (name: string, directory?: string) => {
    activeBackends.add(name)
    const dirs = new Set(state.knownWorktrees)
    if (directory) dirs.add(directory)
    await streamBackendIn(name, [...dirs])
  }

  const refreshPullRequests = async (fresh: Project[]) => {
    // claude/copilot members too: a worktree fleetview made for one is in no project record, and its
    // membership names the repository (#342).
    const members = roster().sessions.filter((m) => isProcessBackend(backendRegistry[asString(m.backend) ?? DEFAULT_BACKEND]))
    const dirs = [...new Set([...fresh, ...members].map((d) => d.worktree))]
    // One call per repository, never per worktree: a worktree shares its repository's remote, so
    // asking it the same question again would double the subprocesses for identical answers.
    const parentsNow = rememberSandboxes(new Map(), fresh, members)
    const repoDirs = [...new Set(dirs.map((dir) => displayProject(parentsNow, dir)))]
    const results = await inBatches(repoDirs, fetchPullRequestsImpl, () => cancelled)
    if (cancelled) return
    // Keyed by repository dir + branch, not bare branch: branch names are not unique across
    // repositories (every repo dependabot touches has a `dependabot/github_actions/...` branch),
    // and a bare-branch key let a session wear another repository's pull request label.
    const merged = new Map<string, PullRequest[]>()
    repoDirs.forEach((dir, i) => {
      for (const [branch, list] of byBranch(results[i].prs)) merged.set(`${dir} ${branch}`, list)
    })
    // Reasons are scoped per repository, not collapsed to one global string: `repoDirs` and
    // `results` are index-aligned (one `gh` call per repo dir), so zip them into a map and keep
    // only the repos that actually failed. This is what lets peek show a session its OWN repo's
    // reason instead of a different repo's.
    const reasons = new Map<string, string>()
    repoDirs.forEach((dir, i) => {
      const reason = results[i].reason
      if (reason) reasons.set(dir, reason)
    })
    // Branches are read for every directory including worktrees, because a session's key is the
    // branch of the directory it actually runs in, not of the repository that owns it.
    const branches = new Map<string, string>()
    await inBatches(dirs, async (dir) => {
      const branch = await branchOfImpl(dir)
      if (branch) branches.set(dir, branch)
    }, () => cancelled)
    if (cancelled) return
    // A new object even when nothing changed: without opencode this re-render is what moves the row
    // ages and `waiting Ns` along on an idle roster (#354).
    update({ pullRequests: { byBranch: merged, branches, reasons } })
  }
  // Pull requests refresh on the tick that already re-lists projects: no second timer and no
  // TTL bookkeeping. A poll is unavoidable rather than a shortcut — the label's colour encodes
  // CI state, and checks go green while the session sits idle, so no session event could ever
  // turn a row green.
  // Never awaited, and throttled to prPollMs: the tick itself is a few local requests and
  // runs every couple of seconds, but `gh pr list` is a GitHub API call per repository —
  // seconds each, and billed against the user's GitHub rate limit, which their agents'
  // own gh calls share. Awaiting it here once held every session's first seed behind it, so
  // launch drew an empty roster until GitHub answered, for a label only peek shows.
  // `prsInFlight` keeps one round of gh calls outstanding at a time.
  const pollPullRequests = (fresh: Project[]) => {
    if (prsInFlight || Date.now() - prsAt < prPollMs) return
    prsInFlight = true
    prsAt = Date.now()
    void refreshPullRequests(fresh)
      .catch(() => {})
      .finally(() => {
        prsInFlight = false
      })
  }

  // Cross-instance roster sync. Every writer of roster.json writes only what it changed (see
  // roster-store), so the file is the truth: other instances' additions (#44: a `fleetview bg`
  // from another terminal), removals (another TUI's ^x) and field edits (a pin, a rank, a prompt)
  // all replace this instance's members. It used to be additions-only, which is how a removal
  // elsewhere got written straight back by this instance's next change.
  //
  // Membership only: groupBy and collapsed stay this terminal's view while it runs (written to the
  // file when changed, so they carry to the next launch) — flipping another terminal's grouping
  // under its cursor would be the surprise, not the fix.
  //
  // Nothing is persisted here, and nothing needs adopting: these members are on disk already, and
  // a later ^x of one is an op like any other.
  //
  // Runs on the project poll (every couple of seconds), before its listProjects: #43 ghosts a
  // member whose worktree is in no project record once a listing has completed, which is only
  // fair if that listing ran AFTER the member became known. One sync point keeps that ordering
  // unconditional, with no second timer needing to hold anything back.
  const syncRoster = () => {
    // null when unchanged, unreadable, or not wired (tests)
    const disk = persistRoster?.reload?.()
    if (!disk) return
    const sessions = disk.sessions
    const current = roster()
    if (JSON.stringify(sessions) === JSON.stringify(current.sessions)) return
    // Before App sees them: a member whose backend nothing lists would never get a row (#340), and one
    // in a directory listed before it was known must not be judged gone on that older listing.
    adoptMembers(sessions)
    const added = sessions.filter((m) => !hasSession(current, m.worktree, m.id))
    update({ processListed: added.reduce((s, m) => withDeleted(s, listedKey(m.worktree, asString(m.backend))), state.processListed) })
    // App's replaceRoster moves its ref first, as everywhere else (F1): updateRoster writes through
    // the ref, and a call site that fires before the state flush must see these members.
    replaceRoster({ ...current, sessions })
  }

  const refreshProjects = async () => {
    if (polling) return
    // A fallback-port remount deferred by an attach (below) runs on the first poll after detach.
    if (pendingReconnect && !attachedRef?.current) {
      onAction({ type: 'reconnect' })
      return exit()
    }
    polling = true
    flushSavedReplies() // anything queued by a failed peek reply gets another go
    // Before listProjects, not after: #43 ghosts a member whose worktree is in no project record,
    // and the listing is only fair evidence if it ran AFTER the member became known. Reading the
    // roster first makes that ordering unconditional.
    syncRoster()
    try {
      // Discovery for the process-backed backends rides the same tick: the directories fleetview
      // already shows are exactly the ones worth asking claude/copilot about, so a session started
      // outside fleetview in one of them joins the roster on the next poll. No-op when no backend
      // beyond opencode is active, which is the default.
      // Plus each backend's own members' directories: a worktree fleetview made itself
      // (use-dispatch) is in no project record, so only its membership names it. Before
      // listProjects, so the #43 ghost arm never judges one of these rows before its own listing
      // has landed.
      // Awaited only when there is a directory: a bare await would push listProjects past the mount tick.
      const already = new Set(state.projects.map((p) => p.worktree))
      for (const name of activeBackends) {
        const dirs = new Set([...already, ...roster().sessions.filter((m) => m.backend === name).map((m) => m.worktree)])
        if (name !== DEFAULT_BACKEND && dirs.size) await streamBackendIn(name, [...dirs])
      }
      if (cancelled) return
      // Sandboxes included: a worktree is not reliably published as a project row of its own, and
      // a session fleetview never streams is a row that never updates.
      const fresh = allProjectDirectories(await client.listProjects())
      if (cancelled) return
      setServerDown(false)
      // #43: a completed round is the ghost arm's only evidence
      update({ projectsListed: true, projects: mergeProjects(state.projects, fresh) })
      pollPullRequests(fresh)
      const newOnes = fresh.filter((p) => !state.knownWorktrees.has(p.worktree))
      await Promise.all(newOnes.map((p) => seedAndStream(p.worktree)))
      // Rows exist now; PR labels and the backend/status passes below only refine them.
      update({ listed: true })
      // The process backends, for the directories this round just discovered.
      const added = fresh.map((p) => p.worktree).filter((w) => !already.has(w))
      if (added.length) for (const name of activeBackends) await streamBackendIn(name, added)
      // Re-reconcile the projects already streaming. Without this the only reconciliation paths
      // were first sight and a stream that dropped and came back — so a single lost
      // `session.status` frame on a healthy connection left a row animating "working" forever,
      // with no way back short of restarting fleetview. The seed is chained and watermarked, so a
      // periodic pass is safe; it just makes the state self-healing on the poll interval.
      // One status answer for the whole tick where the server has one (2.x's active map is
      // server-wide), rather than the same map fetched once per worktree (#186). Its watermark is
      // taken here, before the map is fetched, and every worktree's seed on it uses that one.
      //
      // Only every resyncMs, not every tick: it is a listing plus three reads per worktree, and
      // a listing makes the store notify and seen.json rewrite. The tick itself stays cheap.
      if (Date.now() - resyncAt < resyncMs) return
      resyncAt = Date.now()
      const closeRuns = !tickFailedSinceResync
      tickFailedSinceResync = false
      const statusOf = await client.statusSnapshot?.().catch(() => null)
      if (cancelled) return
      const shared = statusOf ? { mark: store.seedMark(), statusOf } : undefined
      for (const p of fresh) {
        // Skipped while the previous periodic seed for this worktree is still running: it will
        // land the same listing, and queueing behind it is what builds the backlog.
        if (!newOnes.includes(p) && state.seededProjectKeys.has(p.worktree) && !periodicSeeds.has(p.worktree)) {
          periodicSeeds.add(p.worktree)
          // A healthy poll: a session that has gone absent finished within the last interval, so
          // its run span can be closed (unless a tick failed since the last one: see closeRuns). The reconnect path deliberately does not pass this — the
          // stream may have been down for an hour and the run may have ended at the start of it.
          // `additive`, not the default replace: the pending lists are refreshed by adding what
          // the server reports and the store lacks — a permission.asked/question.asked frame the
          // stream dropped — and never by deleting. See seedLiveState for why the authoritative
          // form must not run on a timer.
          void chainSeed(p.worktree, { additive: true, closeRuns, relist: true, shared }).finally(() => periodicSeeds.delete(p.worktree))
        }
      }
    } catch (e) {
      tickFailedSinceResync = true
      tickFailedAt = Date.now()
      const failure = errorText(e)
      // A failed round has looked too: the server-down banner, not a loading line, explains it.
      if (!cancelled) update({ listed: true })
      // Up while recovery is still running (it can walk ports for many seconds), but not at once:
      // a tick can throw with the server healthy (an HTTP 500, a backend listing), and a recovery
      // that finds it healthy within the second must not flash "unreachable" every tick.
      const early = setTimeout(() => {
        if (!cancelled) setServerDown(true, failure)
      }, SLOW_RECOVERY_MS)
      // transient listProjects failure — try to recover the server itself before the next poll tick
      try {
        // A caller that wired no recovery (a test harness) has nothing to try — the server stays
        // flagged down, which is exactly where calling a missing impl already landed.
        // No argument: `server` may be the opencode service's record, which is not fleetview's to
        // respawn from or to save (see AppProps.ensureServerImpl).
        let r: Awaited<ReturnType<NonNullable<typeof ensureServerImpl>>> | null
        try {
          r = ensureServerImpl ? await ensureServerImpl() : null
        } finally {
          clearTimeout(early)
        }
        if (cancelled) return
        if (!r?.ok) {
          setServerDown(true, r?.reason ?? failure)
        } else if (r.server.port === server.port) {
          setServerDown(false) // same port came back healthy — streams self-recover
          // The server is fine, so the tick failed for some other reason. Kept, not lost every 2s.
          logOnce(`poll failed with the server healthy: ${failure}`)
        } else if (attachedRef?.current) {
          // Remounting Ink now would fight the pty child that owns the terminal. server.json
          // already names the new port; remount on the first poll after the user detaches. A server
          // was found, so the roster seen on detach must not say "unreachable" until then (#279).
          pendingReconnect = true
          setServerDown(false)
        } else {
          // ensureServer fell back to a different port and already persisted it to server.json —
          // remount on it rather than performing live client/stream surgery here.
          onAction({ type: 'reconnect' })
          exit()
        }
      } catch (e2) {
        // Recovery itself threw (an unreadable server.json, say): not a server state, so logged too.
        logOnce(`server recovery failed: ${errorText(e2)}`)
        if (!cancelled) setServerDown(true, errorText(e2))
      }
    } finally {
      polling = false
    }
  }

  // M7: the no-opencode poll. The directories are the launch directory plus every directory the
  // roster has a member in (and any a dispatch added); each is listed by every active backend on
  // the same tick and interval the opencode path uses. No listProjects, no ensureServer, no
  // server-down banner: there is no server to be down.
  const refreshLocal = async () => {
    if (polling) return
    polling = true
    syncRoster()
    try {
      const dirs = [...new Set([...(cwd ? [cwd] : []), ...roster().sessions.map((m) => m.worktree), ...state.knownWorktrees])]
      for (const d of dirs) noteKnown(d)
      update({ projects: mergeProjects(state.projects, dirs.map((worktree) => ({ id: worktree, worktree }))) })
      // Not `dirs`: opencode's members have no rows here, and a directory once seen stays listed.
      pollPullRequests(cwd ? [{ id: cwd, worktree: cwd }] : [])
      for (const name of activeBackends) await streamBackendIn(name, dirs)
    } finally {
      if (!cancelled) update({ listed: true })
      polling = false
    }
  }
  // Without opencode a dispatch that made a directory of its own (a worktree) hands it over here,
  // as it does to seedAndStream on opencode.
  const streamLocal = async (w: string) => {
    noteKnown(w)
    await Promise.all([...activeBackends].map((name) => streamBackendIn(name, [w])))
  }
  const refresh = hasOpencode ? refreshProjects : refreshLocal

  return {
    start: () => {
      if (started || cancelled) return
      started = true
      adoptMembers(roster().sessions)
      if (!serverReady) return
      ;(async () => {
        await refresh()
        if (cancelled) return
        intervalId = setInterval(refresh, projectPollMs)
      })()
    },
    stop: () => {
      cancelled = true
      if (intervalId) clearInterval(intervalId)
      conns.forEach((c) => c.stop())
      conns.clear()
      backendConns.forEach((c) => c.stop())
      backendConns.clear()
    },
    subscribe: (fn) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    snapshot: () => state,
    reconcile: chainSeed,
    resyncNow,
    streamProject: hasOpencode ? seedAndStream : streamLocal,
    activateBackend,
    noteSeeded,
    setOffline,
  }
}
