import React, { useEffect, useMemo, useState, useCallback, useRef } from 'react'
import { basename } from 'node:path'
import { existsSync } from 'node:fs'
import { Box, Text, useInput, useApp, useStdout, useWindowSize } from 'ink'
import { createStore, FINISHED_STATUSES } from './session-store.ts'
import { EMPTY, atEnd, type TextCursor } from './text-cursor.ts'
import { connectEvents } from './backends/opencode/event-mux.ts'
import { createOpencodeBackend } from './backends/opencode/index.ts'
import { DEFAULT_BACKEND, NO_AGENT_CLI, resolveBackend } from './backends/index.ts'
import { OPENCODE_MISSING } from './backends/opencode/server-manager.ts'
import { stripControl, truncateGraphemes } from './text-utils.ts'
import { diffRoster, withMember, withoutMember, type Roster as RosterType, type RosterOp } from './roster-store.ts'
import { Roster, flattenGroups, navigableRows } from './ui/roster.ts'
import { DispatchInput, inputRows, INPUT_BOX_ROWS } from './ui/dispatch-input.ts'
import { Header, headerRows } from './ui/header.ts'
import { useTerminalSignals } from './use-terminal-signals.ts'
import { Help, helpLines, helpPage } from './ui/help.ts'
import { Peek, type PermissionFit } from './ui/peek.ts'
import { RenameInput } from './ui/rename-input.ts'
import { usePeek } from './use-peek.ts'
import { createDiscovery, RESYNC_MS } from './use-discovery.ts'
import { useDispatch } from './use-dispatch.ts'
import { useRosterKeys, RESUME_QUIET_MS } from './use-roster-keys.ts'
import { useSlashCommands } from './use-slash-commands.ts'
import { useShellJobExpiry } from './use-shell-job-expiry.ts'
import { useMouse } from './use-mouse.ts'
import { STATE_GROUPS, isProtectedFromFold, foldCompleted } from './state-groups.ts'
import { fleetRows } from './fleet-rows.ts'
import { useStopDelete, type StopArm } from './use-stop-delete.ts'
import { pickTarget, repoChoices, defaultProjectFromEnv } from './dispatch-target.ts'
import { parseInput, suggestFor, applyFilter } from './dispatch-parse.ts'
import { isSandbox, localWorktreeRepo, worktreeSafety, mergeBackCommand } from './worktree.ts'
import { fetchPullRequests, branchOf } from './pull-requests.ts'
import { PR_POLL_MS } from './pr-cache.ts'
import { theme } from './ui/theme.ts'
import { StatusBadge, usePulse } from './ui/status-badge.ts'
import { asString, httpStatus, isRecord, isThenable } from './types.ts'
import type { AppAction, AttachSibling, AttachTarget, Backend, BackendCapabilities, ModelPair, PullRequest, ServerRef } from './types.ts'
import type { SeenMap } from './seen-store.ts'
import type { SessionStore } from './session-store.ts'
import type { RosterClient, AgentInfo, CommandInfo, ProviderInfo } from './backends/opencode/client.ts'
import type { RosterSession } from './ui/view-types.ts'

type RosterState = RosterType

const VISIBLE_PER_PROJECT = 10

// A server-manager line for the one-row notice: its first sentence, without the CLI's prefix.
export const firstSentence = (message: string) => {
  const text = message.replace(/^fleetview: /, '')
  const cut = /^(.+?[.;])\s/.exec(text)
  return cut ? `${cut[1]} (more in exit.log)` : text
}

// opencode's own machinery, not things a user dispatches: `title` names sessions, `summary` and
// `compaction` handle context. Offering them as @targets would just be noise.
const INTERNAL_AGENTS = new Set(['compaction', 'summary', 'title'])

// The host wiring, plus the impls the test corpus injects in place of the real thing. `onAction`
// returns `unknown` because what a host hands back depends on the action (a promise for `enter` and
// `edit`, nothing for the rest) — the two call sites narrow it rather than the type guessing.
type AppProps = {
  server: ServerRef
  client: RosterClient
  connectEventsImpl?: typeof connectEvents
  // Recovery after a failed poll. Takes no server: the one App holds can be opencode's own service
  // record, and handing that back made ensureServer spawn a private server on the service's port
  // with the service's password and write both to server.json. The caller reads fleetview's own
  // record instead, as every other caller does.
  ensureServerImpl?: () => Promise<{ ok: boolean; server: ServerRef; reason?: string }>
  serverReady?: boolean
  serverFailReason?: string
  // The server manager's warnings and notices, which would otherwise print to stderr under the
  // alternate screen. Shown in the notice line; ones from before this App mounted wait in `queued`.
  notices?: { show: ((message: string) => void) | null; queued: string[] }
  onAction: (action: AppAction) => unknown
  seen?: SeenMap
  // Required, like persistRoster below: a roster mounted without them runs and never saves.
  // false: the save was skipped (another instance held the lock) and must be retried.
  persistSeen: (snapshot: SeenMap, liveProjectKeys: string[]) => boolean | void
  roster?: RosterState
  // Called with the roster App now holds and the ops that one change made (diffRoster) — the ops
  // are what reaches disk. `reload` is optional so any caller can pass a bare callback; only
  // makePersistRoster's carries it, and without it the cross-instance roster sync is simply off.
  persistRoster: ((roster: RosterState, ops: RosterOp[]) => void) & { reload?: () => RosterState | null }
  initialModel?: ModelPair | null
  initialAgent?: string | null
  backends?: Record<string, Backend>
  initialBackend?: string
  isolate?: boolean
  projectPollMs?: number
  prPollMs?: number
  resyncMs?: number
  stopArmMs?: number
  resumeQuietMs?: number
  fetchPullRequestsImpl?: (dir: string) => Promise<{ prs: PullRequest[]; reason: string | null }>
  branchOfImpl?: (dir: string) => Promise<string | null>
  cwd?: string
  launchDir?: string
  defaultProject?: string
  worktreeSafetyImpl?: (dir: string, parentDir: string | null | undefined) => { removable: boolean; reason?: string | null }
  dirExistsImpl?: (dir: string) => boolean
}
export function App({
  server,
  client,
  connectEventsImpl = connectEvents,
  ensureServerImpl,
  serverReady = true,
  serverFailReason,
  notices,
  onAction,
  seen,
  persistSeen,
  roster = { groupBy: 'state', sessions: [], collapsed: [] },
  persistRoster,
  // --model / --agent from the launch command. initialModel seeds the dispatch model (so the header
  // shows it, not "default model"); initialAgent is the default subagent for an unprefixed dispatch.
  initialModel = null,
  initialAgent = null,
  // The agent CLIs this roster can drive, and which one an unprefixed dispatch goes to. The default
  // is opencode alone rather than the full registry: a backend fleetview does not stream is a
  // backend that costs nothing, and a roster that started polling ~/.claude and ~/.copilot for
  // everyone would put other tools' sessions in front of a user who only asked for opencode.
  // cli.ts passes the whole registry; a non-opencode `initialBackend` (or an `@backend` dispatch) is
  // what activates one.
  backends,
  initialBackend = DEFAULT_BACKEND,
  // false (FLEETVIEW_NO_ISOLATE=1) dispatches into the checkout instead of a per-session worktree.
  isolate = true,
  // The local tick: projects, live-state reconcile, claude/copilot discovery, the roster re-read.
  // All local (the opencode server, files on disk), so it runs often enough that anything the
  // stream doesn't report — a project made outside fleetview, a session started in another
  // terminal — shows up within a couple of seconds. The costly part, re-listing every opencode
  // worktree already streaming, runs on resyncMs instead.
  projectPollMs = 2000,
  // GitHub, not local: `gh pr list` per repository, against the user's API rate limit.
  prPollMs = PR_POLL_MS,
  // How often the projects already streaming are re-listed and re-reconciled: the part of the
  // tick that costs a listing and three reads per worktree, so it runs at the old 30s cadence.
  resyncMs = RESYNC_MS,
  // The two-press ^x window (stop, then delete). A prop so a test can let it lapse without racing
  // real time (M4).
  stopArmMs = 2000,
  // The post-resume quiet window, a prop for the same reason: a test can widen it instead of racing 50ms of real time.
  resumeQuietMs = RESUME_QUIET_MS,
  fetchPullRequestsImpl = fetchPullRequests,
  branchOfImpl = branchOf,
  cwd = process.cwd(),
  // The launch directory as a dispatch target even before opencode lists it — launchDirectory()'s
  // answer, computed by cli.ts. Undefined (the default) keeps the old known-projects-only rule, which
  // is what every test that doesn't pass it relies on: process.cwd() there is this repository.
  launchDir,
  // #119: FLEETVIEW_DEFAULT_PROJECT, read here rather than deep in pickTarget so the environment is
  // touched once per mount and a test can pin a target without setting a variable on the process.
  defaultProject = defaultProjectFromEnv(),
  // Injected so the branch that decides whether deleting a session destroys committed work can be
  // tested without building a git repository per case. Defaults to the real thing.
  worktreeSafetyImpl = worktreeSafety,
  // Injected for the same reason: dispatch refuses a target directory that is gone (#22), and the
  // test corpus dispatches into paths that never existed on disk.
  dirExistsImpl = existsSync,
}: AppProps): React.ReactElement | null {
  const { exit } = useApp()
  const { stdout } = useStdout()
  // Terminal size has to come from the hook, not from `stdout.columns`/`stdout.rows` read during
  // render. Ink's own resize handler re-lays-out the last React output it has — it never re-invokes
  // the components — so a width read at render time stays at the old value and the frame keeps the
  // layout it had before the resize until some unrelated state change re-renders App. `useWindowSize`
  // subscribes to the stdout resize event (gated-stdout forwards the real terminal's) and re-renders
  // with the new size, which is the repaint that was missing.
  const { columns: termColumns, rows: termRows } = useWindowSize()
  const store = useMemo(() => createStore(), [])
  const [, force] = useState(0)
  // A caller that passes no registry gets the opencode adapter built off the client it already
  // handed over — so App behaves for every existing caller exactly as it did before backends were
  // selectable, with one backend and nothing to tag.
  const backendRegistry = useMemo(
    () => backends ?? { opencode: createOpencodeBackend({ server, client }) },
    [backends, server, client],
  )
  // M7: a registry without opencode means the CLI is not installed (cli.ts builds it that way), so
  // the roster runs on claude/copilot alone and every opencode-only surface says so instead of
  // calling a server that does not exist.
  const hasOpencode = Boolean(backendRegistry[DEFAULT_BACKEND])
  const needsOpencode = (what: string) => flash(`${what} needs opencode, which is not installed`, 4000)
  // Which backend a session belongs to, read from the one durable copy: the `origin` the store
  // keeps per record (M10). A parallel `${directory}:${id}` → name map used to live here and had
  // to be manually kept in step with store.noteOrigin — a desync (the map satisfied its dedup
  // guard, the store never learned) already happened once. Absent means opencode, which is what
  // makes an opencode-only roster carry no extra state at all.
  // A ghost has no record; its row carries the member's.
  const backendNameOf = (row: AttachTarget) => store.get(row.projectKey, row.id)?.origin ?? row.backend ?? DEFAULT_BACKEND
  // The adapter a row's keys and actions go through — opencode's included (H2). Its adapter verbs
  // are byte-for-byte the client calls the roster always made (backends/opencode/index.ts is a
  // mapping onto OpencodeClient and nothing more), so routing opencode rows through it changes no
  // call shape. Falls back to the default adapter when a row's backend can't be resolved: a missing
  // adapter must not make a row inert or silently hide keys that have always worked.
  const backendFor = (row: AttachTarget) => resolveBackend(backendRegistry, backendNameOf(row))
  const capabilitiesOf = (row: AttachTarget): BackendCapabilities => backendFor(row).capabilities
  // Selection is a session identity, not a row number: stopping a session moves it from `working`
  // to `completed` mid-keystroke, and an index would silently retarget the second Ctrl+X at
  // whatever slid into that slot. The index is derived from this on every render.
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  // ...but the key alone is not that identity: row keys are namespaced by the group they render in
  // (`state:running:<id>`), so the key of a session changes when the session changes state group.
  // This remembers which session the current selection means, so it can be re-resolved to whatever
  // key that session has now (#18).
  const selectedSessionRef = useRef<{ projectKey: string; id: string } | null>(null)
  // The selection as it was before a filter moved it to `match`, for when the filter is cleared.
  const beforeFilter = useRef<{ key: string | null; session: { projectKey: string; id: string } | null; match: string | null } | null>(null)
  const [view, setView] = useState('main') // main | browse
  // How many rows each browse project shows once its `… N more` line has been opened, in steps of
  // VISIBLE_PER_PROJECT (a project can hold thousands). Kept for as long as browse is open, so
  // toggling ^b away and back starts capped again.
  const [expandedCaps, setExpandedCaps] = useState<ReadonlyMap<string, number>>(new Map())
  useEffect(() => {
    if (view !== 'browse') setExpandedCaps((prev) => (prev.size ? new Map() : prev))
  }, [view])
  const [rosterState, setRosterState] = useState<RosterState>(roster)
  const [mode, setMode] = useState('roster') // roster | rename | peek | help
  // The dispatch input is always mounted in roster mode and owns every printable key. Enter,
  // space and `?` are disambiguated by whether it holds text, exactly as agent view does:
  // "Attach to the selected session, or dispatch if there's text in the input."
  // The dispatch prompt: text plus caret (#134). `input` is the string the rest of the app reads;
  // setInput keeps its old string contract (replace, or map the string) and parks the caret at the
  // end, so every caller that replaces the prompt whole (clear, tab-complete, $EDITOR) stays as
  // it was. Only the key handler edits at the caret, through setEdit.
  const [edit, setEdit] = useState<TextCursor>(EMPTY)
  const input = edit.text
  const setInput = useCallback(
    (value: string | ((current: string) => string)) =>
      setEdit((s) => atEnd(typeof value === 'function' ? value(s.text) : value)),
    [],
  )
  const [notice, setNotice] = useState<string | null>(null) // transient one-liner above the input (stop-arm, dispatch failure)
  // Ctrl+X is a two-stage destructive action ("Stop the session; press again within two seconds to
  // delete it"), so the arm has to survive re-renders without triggering them — a ref, not state.
  // `held` is where the row sat when it was armed (section key + sort time), so the stop the first
  // press performs doesn't reshuffle the row out from under the second one — see stateGroups.
  const stopArm = useRef<StopArm | null>(null) // the row/group a first ^x armed, and when — a second ^x within 2s of `at` deletes
  const deleting = useRef(new Set<string>()).current // rows (`worktree:id`) whose delete is under way
  // "Pasted text over 800 characters or more than two lines collapses to a [Pasted text #N]
  // placeholder." A wall of pasted text otherwise fills the prompt and pushes the roster off
  // screen; the placeholder keeps the input readable and the real text is restored on dispatch.
  const pastes = useRef<string[]>([])
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The row a dialog was opened on, captured at that moment; store churn must not retarget it.
  const [target, setTarget] = useState<RosterSession | null>(null)
  // True while a child PTY owns the terminal. Every input hook goes inactive so Ink releases
  // stdin, and the render collapses to nothing so a background status change can't repaint over
  // the attached session.
  const [attached, setAttached] = useState(false)
  const attachedRef = useRef(false) // read by closures of arbitrary age; see `attach`
  // When the last attachment handed the terminal back. An arrow key still in flight across that
  // handoff reaches Ink fragmented, and a fragmented arrow is a bare Escape — which on an empty
  // input is the quit key, so a detach with a key held could exit fleetview outright (#19).
  const resumedAt = useRef(0)
  // The session the user just backgrounded (detach chord, or the clean opencode-attach exit the
  // app_exit:left keybind produces). While set, the roster shows "Your conversation moved to the
  // background" above the list, and an Esc in that window undoes the switch by re-attaching —
  // agent view's "Press Esc to undo the switch and return to the conversation". Any other
  // interaction clears it whole: the undo is immediate-after-detach only, so Esc stays the quit
  // key the rest of the time and there is no stale ref to attach weeks later.
  const [backgrounded, setBackgrounded] = useState<{ id: string; projectKey: string; notice: boolean } | null>(null)
  // #126: the session the user was last inside, kept for the life of the process — the roster bolds
  // its row so the eye lands where you left off after a detach. Deliberately separate from
  // `backgrounded` above: that is the immediate-after-detach undo window, cleared by any
  // interaction, and its semantics must stay untouched. A ref, not state: it only ever changes
  // during an attach/detach cycle, which re-renders via `attached` anyway. Not persisted across
  // restarts — a stale bold weeks later is worse than none.
  const lastAttached = useRef<{ id: string; projectKey: string } | null>(null)
  // #204: notices held for the return to the roster, drained by the effect below `tell`. A list, so a
  // dispatch-then-attach that arrives while another session is attached still gets its say.
  const returnNotices = useRef<string[]>([])
  // #222: the attach waiting for Ink to let go of the terminal. See `attach`.
  const [attachStart, setAttachStart] = useState<{ start: () => void } | null>(null)
  // A selection request by identity, resolved against the live rows by the effect below.
  const [pendingSelect, setPendingSelect] = useState<{ id: string; projectKey: string } | null>(null)
  const [helpPageIndex, setHelpPageIndex] = useState(0)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [commands, setCommands] = useState<CommandInfo[]>([])
  // null = whatever the server would pick. `/model <name>` overrides it for this run only, which
  // is exactly agent view's rule: "This override lasts for the rest of the current run and doesn't
  // write to your settings file."
  const [dispatchModel, setDispatchModel] = useState<ModelPair | null>(initialModel)
  const [providers, setProviders] = useState<ProviderInfo[]>([])
  const rerender = useCallback(() => force((n) => n + 1), [])
  const knownSandboxes = useRef(new Map<string, string>()) // every worktree ever listed in a project's `sandboxes` -> its repo (#22)
  // onEvent below is captured once by the discovery controller, so it can't read fresh
  // rosterState from a render closure — this ref is the escape hatch (F1).
  const rosterRef = useRef(rosterState)
  useEffect(() => { rosterRef.current = rosterState }, [rosterState])
  // Discovery, streaming and the project poll: a controller created once, started on mount (below,
  // after usePeek) and stopped on unmount — see use-discovery.ts. App reads its snapshot the way it
  // reads the session store, and dispatch and peek call its entry points directly.
  // Its callbacks are created on the first render and only ever called after it, so the later
  // declarations they name (`flushSavedReplies`, `updateRoster`) exist by then.
  const [discovery] = useState(() =>
    createDiscovery({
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
      roster: () => rosterRef.current,
      replaceRoster: (next) => {
        rosterRef.current = next
        setRosterState(next)
      },
      flushSavedReplies: () => flushSavedReplies.current(),
      onSessionDeleted: (directory, id) => updateRoster((prev) => withoutMember(prev, directory, id)),
      attachedRef,
    }),
  )
  useEffect(() => discovery.subscribe(rerender), [discovery, rerender])
  const { offlineProjects, serverDown, projects, pullRequests, seededProjectKeys, cutShort, processListed, knownWorktrees, projectsListed, listed } = discovery.snapshot()

  useEffect(() => {
    if (!serverReady || !hasOpencode) return
    let cancelled = false
    Promise.resolve(client.listAgents?.() ?? [])
      .then((list) => !cancelled && setAgents((list ?? []).filter((a) => !INTERNAL_AGENTS.has(a.name))))
      .catch(() => {})
    Promise.resolve(client.listCommands?.() ?? [])
      .then((list) => !cancelled && setCommands(list ?? []))
      .catch(() => {})
    // Used to check /model against reality. Without it a typo sets a model that fails on every
    // later dispatch, reported as an offline project — a thoroughly misleading error.
    Promise.resolve(client.providers?.() ?? null)
      .then((r) => !cancelled && setProviders(r?.providers ?? []))
      .catch(() => {})
    return () => { cancelled = true }
  }, [client, serverReady, hasOpencode])

  useEffect(() => {
    const unsub = store.subscribe(rerender)
    return () => { unsub() }
  }, [store, rerender])
  // The store notifies on every streamed message part, and persisting is a synchronous
  // writeFileSync + renameSync over the whole file. Writing on each notify meant hundreds of
  // full-file rewrites per second during one streaming reply, with every other project's event
  // stream stalled behind them. Coalesce to at most one write per second, and flush on the way out
  // so nothing in the last second is lost.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    // A failed save must not escape the timer or the unmount cleanup that runs this: an uncaught
    // throw there exits the TUI over a full or read-only disk. Same rule as the roster save in
    // updateRoster. The watermarks stay in memory and the next change tries again; on the way out
    // there is no screen left to say so on.
    // Said once per run of failures, not once per flush: a disk that stays full would otherwise
    // put this line up every second while a session streams, over whatever notice or confirm
    // prompt was showing.
    let failing = false
    // What the last successful save wrote. A listing notifies on every tick even when nothing moved
    // (#252), and each save is an fsync and a rename: an identical payload is skipped.
    let written = ''
    // The last flush was skipped on a busy lock: the exit flush must try again even with no timer due.
    let skipped = false
    const flush = (leaving = false) => {
      timer = null
      try {
        const snapshot = store.snapshot()
        // Without opencode a seeded project is one a dispatch listed, which says nothing about
        // opencode's own sessions there. Nor does a listing cut short, for the sessions it left out.
        const { seededProjectKeys, cutShort, processListed } = discovery.snapshot()
        const keys = [...(hasOpencode ? [...seededProjectKeys].filter((k) => !cutShort.has(k)) : []), ...processListed]
        const payload = JSON.stringify([snapshot, keys])
        if (payload === written) return
        skipped = persistSeen(snapshot, keys) === false
        if (skipped) return
        written = payload
        failing = false
      } catch (err) {
        const why = (err as NodeJS.ErrnoException)?.code ?? (err instanceof Error ? err.message : String(err))
        if (!leaving && !failing) flash(`couldn't save seen state (${why}) — will retry on next change`)
        failing = true
      }
    }
    const unsubscribe = store.subscribe(() => {
      if (timer) return
      timer = setTimeout(() => flush(), 1000)
    })
    return () => {
      unsubscribe()
      if (timer) clearTimeout(timer)
      if (timer || skipped) flush(true)
    }
  }, [store, persistSeen])

  // Who is in the fleet and what row each member has — parents, PR decoration, ghosts, the
  // repository projects. Pure per-render derivation; see fleet-rows.ts.
  const { isMember, parents, repoOf, prsFor, byProjectSessions, byRepoSessions, allMembers, ghostMembers, showBackendTag, repoProjects } = fleetRows({
    store,
    rosterState,
    projects,
    pullRequests,
    offlineProjects,
    hasOpencode,
    knownSandboxes: knownSandboxes.current,
    seededProjectKeys,
    cutShort,
    processListed,
    knownWorktrees,
    projectsListed,
    hasBackend: (name) => Object.hasOwn(backendRegistry, name),
  })

  const browseGroupsWith = (cap: number) =>
    repoProjects.map((p) => {
      // Filters apply here too. The footer switched to "filtering" in browse while the list stayed
      // exactly as it was, which states something the view is not doing.
      const sessions = applyFilter(byRepoSessions.get(p.worktree) ?? [], activeFilter, agentOf, promptOf)
      const groupCap = cap === Infinity ? cap : (expandedCaps.get(p.worktree) ?? cap)
      return {
        projectKey: p.worktree,
        repoName: basename(p.worktree) || p.worktree,
        hidden: Math.max(0, sessions.length - groupCap),
        sessions: sessions.slice(0, groupCap),
        expandable: true,
      }
    })
  const browseGroups = () => browseGroupsWith(VISIBLE_PER_PROJECT)

  const projectKeys = repoProjects.map((p) => p.worktree).join('\n')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the joined worktrees, not the array identity
  // repoProjects, not projects: completing `@` to a worktree would dispatch into another session's
  // isolated copy, which is the one thing isolation exists to prevent.
  const repos = useMemo<{ name: string; worktree: string }[]>(
    () => repoChoices({ cwd, projects: repoProjects, dirExists: dirExistsImpl }),
    [cwd, projectKeys], // eslint-disable-line react-hooks/exhaustive-deps -- dirExistsImpl is a stable dep
  )
  const vocab = {
    agents: agents.map((a) => a.name),
    repos: repos.map((r) => r.name),
    commands: commands.map((c) => c.name),
    // Every backend fleetview holds an adapter for, not just the active ones: `@claude` is how a
    // backend BECOMES active, so gating the token on activity would make it unreachable.
    // opencode stays a token when it is not installed, so `@opencode …` flashes why instead of
    // sending the literal text to whatever the default backend is (M7).
    backends: hasOpencode ? Object.keys(backendRegistry) : [DEFAULT_BACKEND, ...Object.keys(backendRegistry)],
  }
  const parsed = parseInput(input, vocab)
  // None while filtering: `n:fix /mo` is a search, and Tab must not rewrite it.
  const suggestions = parsed.kind === 'filter' ? null : suggestFor(input, vocab)
  // "Type in the dispatch input to filter instead of dispatching" — the list narrows as you type,
  // and Enter has nothing to dispatch.
  const activeFilter = parsed.kind === 'filter' ? parsed.filter : null
  const agentOf = (s: RosterSession) => s.agent
  const promptOf = (s: RosterSession): string | undefined =>
    asString(rosterState.sessions.find((m) => m.worktree === s.projectKey && m.id === s.id)?.prompt)

  const stateGroups = () => {
    // #34: ghosts join here rather than in `allMembers`, which is deliberately "every member's
    // session" — the header counts, the notification snapshot and the tab title all read that and
    // must keep describing sessions that exist. This is the one view that has to show a membership
    // with nothing behind it, because it is the only one ^x can reach.
    const members = applyFilter([...allMembers, ...ghostMembers], activeFilter, agentOf, promptOf)
    // All groups are always returned, empty or not — the roster renders a "no items" placeholder
    // for an empty one, so the view keeps its shape. Assignment is first-match-wins so the groups
    // stay a partition and ↑/↓ never visits a session twice: a waiting session with an open pull
    // request is ready for review, because agent view puts that group higher.
    // #15: the first ^x stops the session, and a stopped session belongs in `completed` — but
    // moving it there while the confirming second press is still pending makes the user chase the
    // row down the board. While the arm is live the row keeps the section and sort position it had
    // when armed; by the time the arm lapses the row is either deleted or no longer armed.
    const held = stopArm.current?.held && Date.now() - stopArm.current.at < stopArmMs ? stopArm.current : null
    const isHeld = (s: RosterSession) => held?.key === `${s.projectKey}:${s.id}`
    const groupFor = (s: RosterSession) => (isHeld(s) ? held!.held!.group : STATE_GROUPS.find((g) => g.match(s))?.key)
    const sortTime = (s: RosterSession) => (isHeld(s) ? held!.held!.updatedAt : s.updatedAt ?? 0)
    return STATE_GROUPS.map((g) => ({
      projectKey: `state:${g.key}`,
      repoName: g.label,
      empty: g.key !== 'pinned', // status groups keep their placeholder shape; pinned only exists with members
      hint: g.hint, // shown under the section when it is empty

      sessions: members
        .filter((s) => groupFor(s) === g.key)
        // A manual rank (Shift+↑/↓) wins outright — the user placed the row there. Unranked rows
        // keep the old order: fold-protected rows first inside `completed` (the fold cuts from the
        // end, and a failure or a live pull request must survive it), then recency.
        .sort(
          (a, b) =>
            (a.rank ?? Infinity) - (b.rank ?? Infinity) ||
            (isProtectedFromFold(a) ? -1 : 0) - (isProtectedFromFold(b) ? -1 : 0) ||
            sortTime(b) - sortTime(a),
        ),
    })).filter((g) => g.sessions.length > 0 || g.empty)
  }

  const projectMemberGroups = () =>
    repoProjects
      .map((p) => ({
        projectKey: p.worktree,
        repoName: basename(p.worktree) || p.worktree,
        sessions: applyFilter(
          (byRepoSessions.get(p.worktree) ?? []).filter((s) => isMember(s.projectKey, s.id)),
          activeFilter,
          agentOf,
          promptOf,
        ),
      }))
      .filter((g) => g.sessions.length > 0)

  // Reserve what is actually drawn, not a guess. The old fixed -4 assumed one row each for header,
  // notice, input and hints — but the hints line wrapped to two at 80 columns, the notice was
  // therefore unreserved, and the suggestion list (up to 8 rows, opened by Tab) was never counted
  // at all. Every one of those made the frame taller than the terminal, which scrolls the top of
  // the roster out of the region Ink can repaint.
  //
  // Each of those components now truncates to one row per line, so counting lines is sound.
  const columns = termColumns
  // One name for "the moved-to-the-background line is on screen": chromeRows, the mouse y→row
  // mapping and the render condition must never disagree about this row, or clicks land one line
  // off (that bug shipped once).
  const backgroundedNoticeRows = backgrounded?.notice && mode !== 'peek' ? 1 : 0
  const chromeRows =
    headerRows(columns) +
    (notice ? 1 : 0) +
    backgroundedNoticeRows +
    (suggestions?.matches.length ?? 0) +
    // `^j` makes the prompt multi-line, so this is however many rows it draws — counted by the
    // component that draws them, not guessed at.
    inputRows(input) +
    // The dispatch box's border rows — drawn in every mode except peek, which swaps the box for a
    // one-row hint.
    (mode === 'peek' ? 0 : INPUT_BOX_ROWS) +
    1 + // hints
    (serverDown ? 1 : 0)
  const maxRows = Math.max(1, termRows - chromeRows)
  // A filter opens every group, so a match can't hide in a collapsed one; clearing it brings the
  // saved folding back.
  const collapsed = new Set(activeFilter ? [] : rosterState.collapsed ?? [])
  const groups =
    view === 'browse'
      ? browseGroups()
      : rosterState.groupBy === 'project'
        ? projectMemberGroups()
        : // #49: the fold must know what is selected, or it drops that row and the next key acts
          // on whatever the fallback below lands on — a running session the user never picked.
          foldCompleted(stateGroups(), maxRows, selectedSessionRef.current, collapsed)
  // The same groups without the fold/slice that fit them to the screen. deleteGroup ("^x on a header
  // deletes every session in the group") must act on all of them, not just the rows currently drawn:
  // the state view folds `completed` to `… N more` and browse caps each project at
  // VISIBLE_PER_PROJECT, so reading the rendered `groups` deleted only the on-screen subset. The
  // active filter is kept — deleting exactly what a filter shows is intended.
  const unfoldedGroups =
    view === 'browse'
      ? browseGroupsWith(Infinity)
      : rosterState.groupBy === 'project'
        ? projectMemberGroups()
        : stateGroups()
  const flat = flattenGroups(groups)
  // What ↑/↓ actually walks: group headers and sessions together, in screen order. Built from the
  // same helper the roster draws with, so navigation can never point at a row that isn't there.
  const navRows = navigableRows(groups, collapsed)
  const keyOf = (row: RosterSession) => `${row.projectKey}:${row.id}`
  const keyedIndex = navRows.findIndex((r) => r.key === selectedKey)
  // The key went stale — either the selected session moved groups (its key is namespaced by the
  // group, so stopping a running session renames its row out from under the selection) or the row
  // is really gone. Re-resolve by identity first: without this the selection silently jumps to the
  // first session in the list, and a second Ctrl+X lands on an unrelated running session (#18).
  const navIndex =
    keyedIndex >= 0
      ? keyedIndex
      : navRows.findIndex(
          (r) =>
            r.type === 'session' &&
            r.session.id === selectedSessionRef.current?.id &&
            r.session.projectKey === selectedSessionRef.current?.projectKey,
        )
  // Falls back to the first session rather than the first header: landing on a header at startup
  // would make Enter collapse a group when the user expected it to attach.
  const navSel = navIndex >= 0 ? navIndex : Math.max(0, navRows.findIndex((r) => r.type === 'session'))
  const navRow = navRows[navSel]
  // Remember what the selection currently *means*, including the implicit startup selection nobody
  // pressed a key for — that is the identity the lookup above re-resolves against on the render
  // where the key stops matching. A header selection records nothing: it is a group, not a session,
  // and must not be dragged onto a session row later.
  // #49: a blind fallback (navIndex < 0 — neither the key nor the identity was found) must NOT
  // write its guess back. Doing so destroyed the real selection permanently, so a row that came
  // back on a later render could never be recovered; keeping the old identity lets the next render
  // re-resolve it. The implicit startup selection is still recorded, because there is no identity
  // to lose then. Out of scope for #49: the collapsed-group and browse-cap paths still take this
  // fallback — only recovery is fixed there, not the drop itself.
  if (navRow && (navIndex >= 0 || !selectedSessionRef.current))
    selectedSessionRef.current = navRow.type === 'session' ? { projectKey: navRow.session.projectKey, id: navRow.session.id } : null
  // Write the re-resolved key back to state so everything keyed off `selectedKey` (peek's
  // selection-follow, the roster's highlight) stays in step with the identity resolution above.
  // Only fires when a session was actually re-found, so the plain fallback can't loop.
  const rekeyed = keyedIndex < 0 && navIndex >= 0 ? navRows[navIndex].key : null
  useEffect(() => {
    // Only over the key it was resolved from: a keypress since that render has moved the selection.
    if (rekeyed) setSelectedKey((key) => (key === selectedKey ? rekeyed : key))
  }, [rekeyed])

  // Resolve a by-identity selection request against whatever rows actually exist this render. The
  // requester (the detach handler) cannot build the key itself: keys are namespaced by the live
  // grouping (`state:*` by default, the worktree in project view).
  useEffect(() => {
    if (!pendingSelect) return
    const match = navRows.find((r) => r.type === 'session' && r.session.id === pendingSelect.id && r.session.projectKey === pendingSelect.projectKey)
    if (match) {
      setSelectedKey(match.key)
      return setPendingSelect(null)
    }
    // Not drawn. A row hidden inside a collapsed group gets its group opened, and the request
    // stays alive to resolve on the next render — "with that row already selected" (agent view)
    // means visibly selected. A session in no group at all is gone, and a visible-but-folded row
    // (the `… N more` cap) can't be landed on either way; both drop the request rather than pin
    // this effect forever.
    const holder = groups.find((g) => (g.sessions ?? []).some((x) => x.id === pendingSelect.id && x.projectKey === pendingSelect.projectKey))
    if (holder && collapsed.has(holder.projectKey)) return toggleCollapsed(holder.projectKey)
    setPendingSelect(null)
  }, [pendingSelect, navRows])
  // Typing a filter selects its first match, so ⏎ opens it; ↑/↓ from there pick another. Clearing
  // the filter puts the selection back, unless it was moved by hand or a match was opened.
  const filterText = activeFilter ? input.trim() : ''
  useEffect(() => {
    const before = beforeFilter.current
    if (!filterText) {
      beforeFilter.current = null
      if (!before || before.match !== selectedKey) return
      selectedSessionRef.current = before.session
      return setSelectedKey(before.key)
    }
    const first = navRows.find((r) => r.type === 'session' && !r.session.ghost)
    beforeFilter.current = { key: selectedKey, session: selectedSessionRef.current, ...before, match: first?.key ?? selectedKey }
    if (first) setSelectedKey(first.key)
  }, [filterText])
  const selectedHeader = navRow?.type === 'header' ? navRow.projectKey : null
  const selectedHidden = navRow?.type === 'hidden' ? navRow.projectKey : null
  const found = flat.findIndex((row) => keyOf(row) === selectedKey)
  // Falls back to the top row when the selected session is gone (deleted, filtered out by a view
  // switch, or never set), which is also what makes the first ↑/↓ after startup work.
  const sel = found >= 0 ? found : 0
  const current = navRow?.type === 'session' ? navRow.session : navRow ? undefined : flat[sel]
  const memberKeySet = new Set(rosterState.sessions.map((s) => `${s.worktree}:${s.id}`))
  // Keyed on rendered rows, not roster.sessions.length: a ghost-only roster (members whose
  // sessions no longer exist) must still show the hint rather than an inert blank screen (F1).
  // State grouping always draws its three-category skeleton (each with a "no items" placeholder),
  // so it is never "empty" — the single-line hint is only for project grouping and browse.
  const isMainEmpty = view === 'main' && flat.length === 0 && rosterState.groupBy !== 'state'
  // Before discovery's first round lands, no rows means "not looked yet". Drawn in place of both the
  // empty hint and the state skeleton, whose "no items" placeholders would otherwise read as a final
  // answer for the seconds a cold server takes to list. Any row that arrives early wins.
  const isLoading = !listed && flat.length === 0
  const loadingFrame = usePulse(isLoading)

  // Plain (non-updater) setState so the persist call runs synchronously in program order —
  // React's setState-updater form defers execution to reconciliation, which reordered
  // persistRoster after an awaited call site (e.g. promptAsync) rather than before it.
  // Reads rosterRef.current, not the render-closure `rosterState` — a call site resuming after
  // an await (dispatch auto-add, browse-x prune, d-failure restore) otherwise mutates a stale
  // snapshot and clobbers any roster change that landed during the in-flight window (I1).
  // Only what this change made is persisted: the ops are diffed from the two states here, so a pin
  // of one member writes that member's `pinned` and nothing else — never this instance's possibly
  // stale copy of members another instance has since edited or removed.
  const updateRoster = (updater: (prev: RosterState) => RosterState) => {
    const before = rosterRef.current
    const updated = updater(before)
    rosterRef.current = updated
    // A failed save must not throw through the Ink input handlers that call this (it would crash
    // the TUI over a disk hiccup). The in-memory update stands; persist keeps the ops and retries
    // them on the next change.
    try {
      persistRoster(updated, diffRoster(before, updated))
    } catch {
      flash("couldn't save roster — will retry on next change")
    }
    setRosterState(updated)
  }

  // Tab title and bell/notify-hook on session transitions — see use-terminal-signals.ts.
  useTerminalSignals({ stdout, serverReady, allMembers })

  // Transient one-liner above the input. Every caller replaces the previous timer rather than
  // stacking them, so a fast second notice can't be cleared early by the first one's timeout.
  const flash = useCallback((message: string, ms = 2000) => {
    setNotice(message)
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    noticeTimer.current = setTimeout(() => {
      setNotice(null)
      noticeTimer.current = null
    }, ms)
  }, [])
  useEffect(() => () => { if (noticeTimer.current) clearTimeout(noticeTimer.current) }, [])
  // For a line that must be seen: the notice line is only drawn on the roster, so a flash made behind
  // peek, help or an attached session would expire unseen. Those wait for the return.
  const modeRef = useRef(mode)
  modeRef.current = mode
  const tell = (line: string) => {
    if (attachedRef.current || modeRef.current !== 'roster') returnNotices.current.push(line)
    else flash(line, 6000)
  }
  useEffect(() => {
    if (mode === 'roster' && !attached && returnNotices.current.length) flash(returnNotices.current.splice(0).join('; '), 5000)
  }, [mode, attached])
  // A `!` command that opencode 1.x runs on our connection (ShellRun.running) and that then failed.
  // Not said for one the user stopped or deleted: deleting its session fails the call.
  const watchShell = (running: Promise<unknown> | undefined, projectKey: string, id: string, command: string, failed?: () => void) => {
    const onRoster = () => rosterRef.current.sessions.some((m) => m.worktree === projectKey && m.id === id)
    const wasOnRoster = onRoster()
    running?.catch(() => {
      const row = store.get(projectKey, id)
      if (!row || row.status === 'stopped' || deleting.has(`${projectKey}:${id}`) || (wasOnRoster && !onRoster())) return
      failed?.()
      tell(`shell job failed after it started: ! ${truncateGraphemes(stripControl(command).replace(/\s+/g, ' '), 40)}`)
    })
  }
  // Lines that land in one pass are buffered and shown together, or the second flash would replace
  // the first. Each is cut to its first sentence: the notice line is one row, and the host keeps the
  // whole text in exit.log.
  useEffect(() => {
    if (!notices) return
    const pending: string[] = []
    let timer: ReturnType<typeof setImmediate> | null = null
    const flush = () => {
      timer = null
      tell(pending.splice(0).map(firstSentence).join('; '))
    }
    const show = (message: string) => {
      pending.push(message)
      timer ??= setImmediate(flush)
    }
    notices.show = show
    notices.queued.splice(0).forEach(show)
    return () => {
      if (timer) clearImmediate(timer)
      notices.queued.push(...pending, ...returnNotices.current.splice(0)) // unshown: the next roster or the exit path gets them
      if (notices.show === show) notices.show = null
    }
  }, [])
  // The same line without a timeout, for work in flight: a dispatch says what it is doing until
  // its own confirmation or failure flash replaces it (or null clears it). A timer would blank it
  // mid-step on a slow worktree, which is exactly the silence it exists to fill.
  const progress = useCallback((message: string | null) => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    noticeTimer.current = null
    setNotice(message)
  }, [])

  // Attaching no longer ends fleetview. The host runs `opencode attach` in a child PTY and hands back
  // a promise that settles on detach, so this component stays mounted — streams included — and
  // only has to stop reading the keyboard while somebody else owns the terminal.
  //
  // `siblings` is what Alt+1..9 switches between: the rows as currently ordered on screen.
  // `returnNotice` is shown on return (#204): a dispatch-then-attach has its confirmation to give,
  // and a flash made now would expire unseen behind the attached session.
  const attach = (row: AttachTarget, returnNotice?: string) => {
    if (returnNotice) returnNotices.current.push(returnNotice)
    // Read through a ref, not the render closure. `dispatch` captures the `attach` of the render
    // where the keypress happened, and in that render `attached` is still false — so the state
    // value can never see an attachment that began while the dispatch was in flight, which is the
    // one case this guard exists for.
    if (attachedRef.current) return
    // #34: there is no session to hand the terminal over to. Say so and name the key that ends it,
    // rather than launching a CLI against an id the server has never heard of.
    if (row.ghost) return flash(`"${row.title}" is gone — ^x removes it from the roster`, 4000)
    const action: AppAction = {
      type: 'enter',
      sessionId: row.id,
      worktree: row.projectKey,
      // Which CLI to launch, on the action and on every sibling — Alt+1..9 can switch to a row from
      // a different backend, and re-running the previous argv there would resume nothing. Present
      // only when it isn't opencode: the host defaults to opencode for a target that names none, so
      // an opencode-only roster hands over exactly the payload it always did.
      ...(backendNameOf(row) === DEFAULT_BACKEND ? {} : { backend: backendNameOf(row) }),
      // #34: ghost rows are dropped from the sibling list — Alt+1..9 hands the host a session to
      // resume, and a session that no longer exists is not one. From navRows, not flat: flat still
      // carries rows inside collapsed groups, so Alt+N could land on a session that isn't on screen.
      siblings: navRows
        .flatMap((l) => (l.type === 'session' && !l.session.ghost ? [l.session] : []))
        .map((s): AttachSibling => ({ id: s.id, projectKey: s.projectKey, ...(asString(s.backend) ? { backend: asString(s.backend) } : {}) })),
    }
    // #222: the child is started only once `attached` has committed, from the effect below. Ink
    // releases raw mode when the last input hook goes inactive: in that commit's passive effects it
    // queues setRawMode(false) as a microtask, which the host's next-tick (setImmediate) re-assert
    // then overrides. A child started before that commit could lose the race. From a keypress Ink
    // commits at once, so it didn't; from a dispatch that awaited first (alt+enter) the commit came
    // after the re-assert, and the attached terminal stayed cooked: ^z echoed instead of detaching.
    attachedRef.current = true
    beforeFilter.current = null // the opened session stays selected
    setAttached(true)
    setAttachStart({ start: () => startAttach(row, action) })
  }
  const startAttach = (row: AttachTarget, action: AppAction) => {
    const done = onAction(action)
    if (isThenable(done)) {
      // Set on attach, not detach, so a hard exit of the attached PTY still leaves the marker.
      const previous = lastAttached.current
      lastAttached.current = { id: row.id, projectKey: row.projectKey }
      // `result` is the host's AttachOutcome, read through the same narrowing every other payload
      // gets: the host is injectable, so what settles here is not App's to assume.
      const back = (settled?: unknown) => {
        const result = isRecord(settled) ? settled : undefined
        resumedAt.current = Date.now()
        attachedRef.current = false
        setAttached(false)
        // Whatever happened in the attached session, the roster is about to be looked at: re-sync
        // on the next tick rather than whenever the 30s pass comes round.
        discovery.resyncNow()
        // A detach (not an exit) leaves a conversation running in the background: remember it,
        // select its row, and show the one-line notice above the list. The host reports which
        // session was current on detach — Alt+N may have switched away from `row`.
        if (result?.detached) {
          const left = { id: asString(result.sessionId) ?? row.id, projectKey: asString(result.worktree) ?? row.projectKey, notice: true }
          // Alt+1..9 may have switched sessions while attached — the row actually left wins (#126).
          lastAttached.current = { id: left.id, projectKey: left.projectKey }
          setBackgrounded(left)
          // Selection by identity, not by a precomputed key: row keys are namespaced by whatever
          // grouping is live (`state:waiting` in the default view, the worktree in project view),
          // so a `${worktree}:${id}` template only matches one of the two. The effect below
          // resolves the id against the real rows.
          setPendingSelect({ id: left.id, projectKey: left.projectKey })
        }
        // An attach that failed without drawing anything is otherwise indistinguishable from a
        // keypress that didn't register.
        const message = asString(result?.message)
        // A message without a detach is an attach that never happened (refused STILL_WORKING, a
        // launch failure, an instant silent death), so the row was never attached to.
        if (message && !result?.detached) lastAttached.current = previous
        // Joined, not either-or: an attach that failed still leaves the dispatched session running.
        if (message) returnNotices.current.unshift(message)
      }
      done.then(back, () => back())
      return
    }
    // No host (tests, or an older caller): fall back to the unmount-and-spawn behaviour.
    attachedRef.current = false
    setAttached(false)
    exit()
  }
  // Runs after the commit that set `attached`, once Ink has queued its raw-mode release.
  useEffect(() => {
    attachStart?.start()
  }, [attachStart])

  // Peek owns its own state, message fetch, reply/answer paths and key handling — see use-peek.ts.
  // Everything it needs from App is handed over explicitly; nothing reaches back the other way.
  // #253: Peek records which permission is oldest and whether it fit on screen; use-peek reads it
  // on y/a. Starts as not fitting, so nothing is approvable before Peek has drawn it.
  const permissionFit = useRef<PermissionFit>({ fits: false, always: false })
  const {
    peekTarget,
    peekMessages,
    peekReply,
    peekReplyCursor,
    peekPending,
    peekPendingQuestions,
    peekErrorMessage,
    savedReply,
    openPeek,
    flushSavedReplies,
  } = usePeek({
    store,
    // Peek answers permissions and questions and sends replies through the row's own adapter, which
    // also says (by lacking respondPermission/respondQuestion) when an answer can't be delivered.
    // Handed over as a function of a row, because peek's target changes under ↑/↓.
    backendFor,
    backendRegistry,
    navRows,
    selectedKey,
    setSelectedKey,
    attach,
    mode,
    setMode,
    rerender,
    reconcile: discovery.reconcile,
    serverReady,
    attached,
    permissionFit,
    watchShell,
    tell,
  })

  // #113.4: only for a finished session in its own worktree — a session still working has commits
  // coming, and an unisolated one has nothing to merge back from. #188: mergeBackCommand now asks
  // git whether there is anything to merge, so it runs only when what can change the answer does,
  // and the line joins the panel when git has answered.
  const peekStatus = peekTarget ? store.get(peekTarget.projectKey, peekTarget.id)?.status ?? '' : ''
  const peekParent = peekTarget && isSandbox(parents, peekTarget.projectKey) ? parents.get(peekTarget.projectKey) : undefined
  // With its directory, so a panel that has moved on never draws the last one's command.
  const [peekMergeBack, setPeekMergeBack] = useState<{ dir: string; line: string | null } | null>(null)
  useEffect(() => {
    const dir = peekTarget?.projectKey
    if (!dir || !peekParent || !FINISHED_STATUSES.has(peekStatus)) return
    let stale = false
    void branchOfImpl(dir).then((branch) => {
      if (!stale) setPeekMergeBack({ dir, line: mergeBackCommand(dir, peekParent, branch) })
    })
    return () => {
      stale = true
      setPeekMergeBack(null)
    }
  }, [peekTarget?.projectKey, peekParent, peekStatus])

  // After usePeek, as the discovery effect always was: the first tick flushes peek's saved replies.
  useEffect(() => {
    discovery.start()
    return () => discovery.stop()
  }, [discovery])

  // Extracted from the deleted two-stage Launcher. The prompt is the whole interaction now:
  // "Type a prompt in the input at the bottom of agent view and press Enter to start a new
  // background session."
  //
  // `shell` runs the text as a bash job in a fresh session instead of prompting a model, which is
  // agent view's `!` form: "the job appears as a row you can attach to, watch, and detach from".
  // Placeholders are a display convenience; the model must receive what was actually pasted.
  const expandPastes = (text: string) =>
    text.replace(/\[Pasted text #(\d+)\]/g, (whole: string, n: string) => pastes.current[Number(n) - 1] ?? whole)

  // Where a dispatch lands: the repository the user named, else whatever pickTarget decides. Shared
  // by every dispatch route so an `@repo` token means the same thing on every backend.
  const dispatchTarget = (repo?: string) => {
    const named = repo && repos.find((r) => r.name === repo)?.worktree
    // The repository the user asked for. `pickTarget` sees only repoProjects, so a bare dispatch
    // can never land in someone else's worktree.
    return (
      named ??
      pickTarget({
        cwd,
        // repoOf: launched from inside a session's worktree, a bare dispatch goes to its repository,
        // never into that session's working copy.
        launchDir: launchDir && repoOf(launchDir),
        projects: repoProjects,
        current: current && { ...current, projectKey: repoOf(current.projectKey) },
        groupBy: rosterState.groupBy,
        defaultProject,
        dirExists: dirExistsImpl,
      }) ?? undefined
    )
  }

  // The dispatch pair and its shared tail live in use-dispatch.ts — see the header there. The
  // hook runs per render, so `dispatch` closes over this render's input/model/projects exactly as
  // the inline functions did.
  const { dispatch } = useDispatch({
    store,
    seen,
    backendRegistry,
    initialAgent,
    initialBackend,
    dispatchModel,
    isolate,
    projects,
    parents,
    input,
    setInput,
    flash,
    progress,
    watchShell,
    attach,
    expandPastes,
    dispatchTarget,
    addMember: (worktree, id, extra) => updateRoster((prev) => withMember(prev, worktree, id, extra)),
    discovery,
    dirExistsImpl,
    // Post-dispatch auto-select: the hook lands the selection on the row it just created (so
    // Enter attaches to it), by identity because the row may render a poll later.
    selectedSessionRef,
    setSelectedKey,
  })

  // /exit, /quit, /fork and /model live in use-slash-commands.ts.
  const runSlashCommand = useSlashCommands({
    store,
    seen,
    hasOpencode,
    needsOpencode,
    current,
    backendFor,
    backendNameOf,
    providers,
    setDispatchModel,
    setInput,
    updateRoster,
    onAction,
    exit,
    flash,
  })

  // Routes whatever is in the input. Everything except `dispatch` and `shell` either changes the
  // view or does nothing, so this is where agent view's overloaded input stops being overloaded.
  const submit = ({ thenAttach = false } = {}) => {
    if (parsed.kind === 'empty') return current ? attach(current) : undefined
    // A filter is not a thing to dispatch — ⏎ opens the selected match.
    if (parsed.kind === 'filter') return current ? attach(current) : undefined
    if (parsed.kind === 'view-command') return runSlashCommand(parsed.command, expandPastes(parsed.args ?? ''))
    if (!hasOpencode && (parsed.kind === 'shell' || parsed.backend === DEFAULT_BACKEND)) {
      return needsOpencode(parsed.kind === 'shell' ? '! shell dispatch' : '@opencode')
    }
    if (parsed.kind === 'shell') return void dispatch(parsed.command ?? '', { thenAttach, shell: true })
    // A `/command` fleetview doesn't run itself is sent as the session's first prompt, which is what
    // agent view does with skills and user commands.
    const text = parsed.kind === 'command' ? input.trim() : parsed.prompt
    return void dispatch(text ?? '', { thenAttach, agent: parsed.agent, repo: parsed.repo, backend: parsed.backend })
  }

  // "Enter on a group header collapses it." Persisted, so a group folded away stays folded.
  const toggleCollapsed = (projectKey: string) =>
    updateRoster((prev) => {
      const list = prev.collapsed ?? []
      return {
        ...prev,
        collapsed: list.includes(projectKey) ? list.filter((k) => k !== projectKey) : [...list, projectKey],
      }
    })

  // Enter/space/click on a browse `… N more` line: reveal VISIBLE_PER_PROJECT more rows of that
  // project and select the first one revealed, so repeated Enter walks down the list and the marker
  // keeps counting what is still hidden.
  const expandHidden = (projectKey: string) => {
    const shown = expandedCaps.get(projectKey) ?? VISIBLE_PER_PROJECT
    const revealed = unfoldedGroups.find((g) => g.projectKey === projectKey)?.sessions[shown]
    setExpandedCaps((prev) => new Map(prev).set(projectKey, shown + VISIBLE_PER_PROJECT))
    if (revealed) setSelectedKey(`${projectKey}:${revealed.id}`)
  }

  // ^x — stop, then delete on a second press — lives in use-stop-delete.ts.
  const { deleteGroup, stopOrDelete, removeWorktreeFor } = useStopDelete({
    client,
    store,
    parents,
    unfoldedGroups,
    rosterRef,
    updateRoster,
    setOffline: discovery.setOffline,
    backendFor,
    capabilitiesOf,
    backendNameOf,
    worktreeSafetyImpl,
    stopArm,
    deleting,
    stopArmMs,
    rerender,
    flash,
    setNotice,
  })
  // Shell jobs reap themselves ~5 minutes after finishing — see use-shell-job-expiry.ts. The empty set
  // keeps a worktree another session shares without a notice: nobody pressed anything.
  useShellJobExpiry({ rosterState, byProjectSessions, client, store, projectPollMs, updateRoster, removeWorktreeFor: (dir, id) => removeWorktreeFor(dir, id, new Set()) })

  // The roster's keyboard lives in use-roster-keys.ts: a pure `rosterKey` decision plus the hook
  // that performs it. Everything it reads or drives is handed over here.
  useRosterKeys({
    active: mode === 'roster' && serverReady && !attached,
    resumeQuietMs,
    mode,
    attachedRef,
    setAttached,
    resumedAt,
    backgrounded,
    setBackgrounded,
    // useMouse is called below, after this hook, so the stdin tap keeps registering after the
    // roster's useInput exactly as it did inline; the call only happens on input, post-render.
    handleMouse: (ev) => handleMouse(ev),
    input,
    setInput,
    setEdit,
    pastes,
    current,
    selectedHeader,
    selectedHidden,
    navRows,
    navSel,
    unfoldedGroups,
    suggestions,
    filtering: parsed.kind === 'filter',
    view,
    setView,
    allMembers,
    // A worktree whose membership is gone names its own repository.
    repoOf: (dir) => (repoOf(dir) === dir ? localWorktreeRepo(dir) ?? dir : repoOf(dir)),
    setSelectedKey,
    updateRoster,
    capabilitiesOf,
    backendNameOf,
    setTarget,
    setMode,
    deleteGroup,
    stopOrDelete,
    toggleCollapsed,
    expandHidden,
    submit,
    attach,
    openPeek,
    onAction,
    exit,
    flash,
  })

  // Clicks, the wheel, and the Ink 8 stdin tap that delivers them — see use-mouse.ts.
  const handleMouse = useMouse({
    active: mode === 'roster' && serverReady && !attached,
    groups,
    offlineProjects,
    collapsed,
    navRows,
    navSel,
    navRow,
    maxRows,
    columns,
    backgroundedNoticeRows,
    setSelectedKey,
    toggleCollapsed,
    expandHidden,
    attach,
  })

  useInput(
    (ch, key) => {
      // Paging keys stay in help; anything else closes it, per "any key to close".
      // Clamp on the way up as well as down: letting the counter climb past the last page made ↑
      // look broken until it had been pressed as many times as ↓ had been over-pressed.
      const lastPage = helpPage(helpLines(), termRows, 0).pages - 1
      if (key.downArrow || key.pageDown || ch === ' ') return setHelpPageIndex((p) => Math.min(lastPage, p + 1))
      if (key.upArrow || key.pageUp) return setHelpPageIndex((p) => Math.max(0, p - 1))
      setHelpPageIndex(0)
      setMode('roster')
    },
    { isActive: mode === 'help' && !attached },
  )

  useInput(
    (input, key) => {
      // esc is the quit key everywhere now that bare letters belong to the dispatch input; `q`
      // stays accepted here because this screen has no input to type into.
      if (input === 'q' || key.escape) {
        onAction({ type: 'quit' })
        exit()
      }
    },
    { isActive: !serverReady && !attached },
  )

  // Nothing at all while attached: the child owns every cell of the terminal.
  if (attached) return null

  if (!serverReady) {
    // A missing opencode CLI is not something a restart fixes, so it is the headline on its own.
    // cli.ts only gets here with OPENCODE_MISSING when claude and copilot are missing too (M7).
    if (serverFailReason === OPENCODE_MISSING) {
      return React.createElement(
        Box,
        { flexDirection: 'column' },
        React.createElement(Text, null, NO_AGENT_CLI),
        React.createElement(Text, { dimColor: true }, '(esc to quit)'),
      )
    }
    return React.createElement(
      Box,
      { flexDirection: 'column' },
      React.createElement(Text, null, 'opencode server unreachable — restart fleetview'),
      React.createElement(Text, null, serverFailReason ?? 'server did not become healthy'),
      React.createElement(Text, { dimColor: true }, '(esc to quit)'),
    )
  }

  // Help is an overlay, so it gets the whole terminal — but bounded, because it is 30-odd rows
  // and a standard terminal is 24. `↓` pages it.
  if (mode === 'help') {
    return React.createElement(Help, { maxRows: termRows, columns, page: helpPageIndex })
  }

  if (mode === 'rename' && target) {
    return React.createElement(RenameInput, {
      initial: target.title ?? '',
      onCancel: () => {
        setMode('roster')
        setTarget(null)
      },
      onSubmit: async (title) => {
        setMode('roster')
        try {
          // Through the adapter, not raw client (H2): rename mode is capability-gated on entry, so
          // only a backend whose adapter can rename ever reaches this call.
          await backendFor(target).rename(target.id, title, target.projectKey)
          store.apply(target.projectKey, { type: 'session.updated', properties: { info: { id: target.id, title } } })
          discovery.setOffline(target.projectKey, false)
        } catch (e) {
          // Only an unreachable server makes the project "(offline)"; a server that answered with
          // an HTTP refusal is plainly online, and the rename just didn't happen.
          if (httpStatus(e) === undefined) discovery.setOffline(target.projectKey, true)
          flash("couldn't rename")
        } finally {
          setTarget(null)
        }
      },
    })
  }

  // Full-height frame: the input is pinned to the terminal's bottom row by a flexGrow spacer
  // after the roster, not by content happening to fill the screen. chromeRows above still guards
  // the other direction — content taller than the terminal breaks Ink's repaint region.
  return React.createElement(
    Box,
    { flexDirection: 'column', height: termRows },
    // allMembers, not the rendered rows: the header describes the fleet, so a filter that hides a
    // blocked session must not make the summary contradict the roster directly under it.
    React.createElement(Header, { sessions: allMembers, model: dispatchModel, cwd, columns, note: hasOpencode ? undefined : `${initialBackend} · opencode not installed` }),
    // One line above the list right after a detach, agent-view verbatim; the just-left session's
    // row is selected underneath it. Cleared by the next keypress or click.
    // wrap:'truncate' is load-bearing: chromeRows counts this as exactly one line, and a narrow
    // terminal wrapping it to two would push the frame past the row-reservation contract.
    backgroundedNoticeRows > 0
      ? React.createElement(Text, { dimColor: true, wrap: 'truncate' }, 'Your conversation moved to the background')
      : null,
    mode === 'peek' && peekTarget
      ? React.createElement(Peek, {
          // Re-read the live row so the header follows a rename — opencode names a session ~20s
          // in, and the snapshot taken when peek opened would keep showing the original prompt.
          // The store carries no `prs` field — only the `byProjectSessions` decoration below adds
          // it to roster rows — so the peek target needs the same `prsFor` decoration applied here,
          // or target.prs would silently stay undefined and no pull request line would ever render.
          target: { ...(store.get(peekTarget.projectKey, peekTarget.id) ?? peekTarget), prs: prsFor(peekTarget.projectKey) },
          messages: peekMessages,
          pending: peekPending,
          pendingQuestions: peekPendingQuestions,
          reply: peekReply,
          replyCursor: peekReplyCursor,
          savedReply,
          error: peekErrorMessage,
          maxRows,
          columns,
          // Scoped to the peek target's own repository: `reasons` is per-repo, and a session must
          // only ever see why ITS repo has no PR data, never why some other repo failed.
          prReason: pullRequests.reasons.get(repoOf(peekTarget.projectKey)) ?? null,
          mergeBack: peekMergeBack?.dir === peekTarget.projectKey ? peekMergeBack.line : null,
          // Drives the answer hints only — the banners still render, because "this session is
          // blocked on a permission" is true whether or not fleetview can answer it from here.
          canAnswer: Boolean(backendFor(peekTarget).respondPermission),
          backend: peekTarget.backend ?? backendNameOf(peekTarget),
          permissionFit,
        })
      : isLoading
        ? React.createElement(
            Box,
            null,
            React.createElement(StatusBadge, { status: 'running', frame: loadingFrame }),
            React.createElement(Text, { dimColor: true }, ' loading sessions…'),
          )
      : isMainEmpty
        ? React.createElement(Text, { dimColor: true }, 'no sessions yet — type a task below and press ⏎')
        : React.createElement(Roster, {
            groups,
            selected: sel,
            selectedKey: navRow?.key,
            collapsed,
            offlineProjects,
            maxRows,
            columns,
            // Grouped by project, the header names the directory rather than the state, so the
            // row has to say the state itself.
            showStateWord: view === 'main' && rosterState.groupBy === 'project',
            // Only once a second backend actually has sessions; an opencode-only roster renders
            // exactly the row it always did.
            showBackendTag,
            markMembers: view === 'browse' ? memberKeySet : undefined,
            // If the session no longer exists in the live rows, no row matches the key and nothing
            // renders bold — the clearing the issue asks for, with no bookkeeping.
            lastAttached: lastAttached.current ? `${lastAttached.current.projectKey}:${lastAttached.current.id}` : undefined,
          }),
    React.createElement(Box, { flexGrow: 1 }), // pushes the input to the terminal's bottom edge
    // The input stays mounted under the peek panel too: agent view's peek is an overlay on the
    // same screen, not a separate mode that hides the home row.
    mode === 'peek'
      ? React.createElement(
          Text,
          { dimColor: true },
          '↑↓ next/prev · ⏎ send, or attach when the reply is empty · → attach · ← back',
        )
      : React.createElement(DispatchInput, { value: input, cursor: edit.cursor, view, notice, kind: parsed.kind, attachable: ((parsed.kind === 'dispatch' && parsed.backend) || initialBackend) === DEFAULT_BACKEND, suggestions, columns, focused: mode === 'roster' }),
    serverDown
      ? React.createElement(
          Text,
          { color: theme.danger, wrap: 'truncate' },
          // A missing CLI is not something retrying fixes, so it is said on its own.
          serverDown.reason === OPENCODE_MISSING
            ? OPENCODE_MISSING
            : `opencode server unreachable${serverDown.reason ? ` (${stripControl(serverDown.reason).replace(/\s+/g, ' ')})` : ''} — will keep retrying; restart fleetview if this persists`,
        )
      : null,
  )
}
