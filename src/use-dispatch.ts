import { basename } from 'node:path'
import { existsSync } from 'node:fs'
import { isProcessBackend } from './backends/index.ts'
import { shouldIsolate, worktreeName, logNameCollision, logDispatchDebug, createLocalWorktree, removeLocalWorktree } from './worktree.ts'
import { stripControl, truncateGraphemes } from './text-utils.ts'
import { assertSessionId, MalformedSessionId } from './backends/session-id.ts'
import { httpStatus } from './types.ts'
import type { AttachTarget, Backend, ListedSession, ModelPair, ProcessBackend, Project, Worktree } from './types.ts'
import type { Discovery } from './use-discovery.ts'
import type { SeenMap } from './seen-store.ts'
import type { SessionStore } from './session-store.ts'
import type { RosterClient } from './backends/opencode/client.ts'

// Dispatch, lifted out of App the same way usePeek was: one path, with the
// opencode and process-backed-CLI differences as route hooks (#187). Everything App owns and
// this needs is passed in explicitly; the hook is re-invoked per render, so each returned
// `dispatch` closes over that render's values exactly as the inline functions did.
//
// What a dispatch may be told about itself, from the parsed input: an `@agent`, an `@repo`, a `!`
// shell job, an `@backend`, and whether to attach straight after. Every route takes the same bag, so
// a token means the same thing whichever CLI it lands on.
export type DispatchOptions = { thenAttach?: boolean; agent?: string; repo?: string; shell?: boolean; backend?: string }

// #192: why a wanted worktree fell back to the checkout. Every failure used to read the same, so a
// server too old for worktrees looked like one refusing a directory it named. Logged (capped at 500
// chars) to dispatch-debug.ndjson, and returned as one short control-free line for the confirmation.
const isolationFailure = (e: unknown, target: string) => {
  const reason = stripControl(e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').trim() || 'unknown error'
  logDispatchDebug({ event: 'isolation-failed', target, reason: reason.slice(0, 500) })
  // #225: a server refusal carries its own message as `detail` (request.ts); 60 characters of the
  // whole line were the method, path, status and JSON envelope, and the message never showed. The
  // status stays in front, so an old server's 404 still reads differently from a refusal (#192).
  const { detail, status } = (e ?? {}) as { detail?: unknown; status?: unknown }
  const message = typeof detail === 'string' ? detail.replace(/\s+/g, ' ').trim() : ''
  const said = message ? `${typeof status === 'number' ? `${status}: ` : ''}${message}` : reason
  const short = truncateGraphemes(said, 60)
  return short === said ? said : `${short}…`
}
const notIsolated = (refused: string) => `not isolated${refused ? ` (worktree failed: ${refused})` : ''}, it edits the checkout`

export function useDispatch({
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
  // Sticky notice for the steps between Enter and the confirmation: the prompt clears at once, and
  // without this the seconds a worktree and session take to make read as nothing happening.
  progress = () => {},
  // Reports a shell job that fails after its call was taken.
  watchShell,
  attach,
  // Display placeholders back to what was actually pasted, and where a dispatch lands — both
  // stay in App (the paste buffer belongs to the input handler, the target resolution to the
  // selection state) and are handed over as functions, mirroring usePeek's backendFor.
  expandPastes,
  dispatchTarget,
  // App-side roster addition (updateRoster + withMember), so the membership helpers stay
  // private to app.ts — the counterpart of discovery's onSessionDeleted.
  addMember,
  // The discovery controller: the dispatch's own evidence (listed, offline) goes to it, and it starts
  // streaming a new worktree or backend without waiting for the next poll.
  discovery,
  // Post-dispatch auto-select: the selection lands on the row the dispatch just created, so the
  // next Enter attaches to it. By identity (the ref), not a key — the row may render a poll
  // later, and App's identity re-resolution keeps looking every render until it appears.
  selectedSessionRef,
  setSelectedKey,
  dirExistsImpl = existsSync,
}: {
  store: SessionStore
  seen?: SeenMap
  backendRegistry: Record<string, Backend>
  initialAgent?: string | null
  initialBackend: string
  dispatchModel: ModelPair | null
  isolate: boolean
  projects: Project[]
  parents: Map<string, string>
  input: string
  setInput: (value: string | ((current: string) => string)) => void
  flash: (message: string, ms?: number) => void
  progress?: (message: string | null) => void
  watchShell: (running: Promise<unknown> | undefined, projectKey: string, id: string, command: string) => void
  attach: (row: AttachTarget, notice?: string) => void
  expandPastes: (text: string) => string
  dispatchTarget: (repo?: string) => string | undefined
  addMember: (worktree: string, id: string, extra?: Record<string, unknown>) => void
  discovery: Pick<Discovery, 'noteSeeded' | 'setOffline' | 'streamProject' | 'activateBackend'>
  selectedSessionRef: { current: { projectKey: string; id: string } | null }
  setSelectedKey: (key: string | null) => void
  dirExistsImpl?: (dir: string) => boolean
}) {
  // Same session identity (or both empty). Guards the post-dispatch auto-select: only fires when
  // the selection is still what it was when the dispatch left, so an arrow-key move made while the
  // network call was in flight is not clobbered.
  const sameSelection = (a: { projectKey: string; id: string } | null, b: { projectKey: string; id: string } | null) =>
    a?.id === b?.id && a?.projectKey === b?.projectKey
  // The post-dispatch tail every route shares (H2): the immediate relist that makes the new
  // row reflect the backend's own record now rather than on the next poll, and the offline-list
  // cleanup a successful dispatch has just proven right. Only opencode's own listing says anything
  // about its sessions there: marked after a claude one, its live members would read as gone.
  const noteDispatchedProject = (worktree: string, list: ListedSession[], opencode: boolean) => {
    if (opencode) discovery.noteSeeded(worktree, list)
    store.setSessions(worktree, list, seen)
    if (opencode) discovery.setOffline(worktree, false)
  }

  // Where a dispatch's backend-specific steps differ, as hooks on the one dispatch below (#187).
  type DispatchRoute = {
    // `' on claude'` in the notice; opencode, the default, is not named.
    on: string
    // The empty-target notice when no project is known at all.
    noProjects: string
    // Whether ⌥⏎ attaches straight after. A process backend's headless run is still working, and an
    // interactive --resume beside it is a second writer (audit 2026-11-07 H1), so it only says so.
    attaches: boolean
    // Whether a failure to reach the backend flags the project offline, and a listing clears it. A
    // process backend's failure is its CLI, not reachability, so only opencode's does.
    marksOffline: boolean
    // Makes the isolated worktree and returns its directory; a throw falls back to the checkout.
    makeWorktree: (target: string, text: string) => Promise<string>
    // Best-effort removal of a worktree made for a session that never started; true when removed.
    dropWorktree: (directory: string, target: string) => Promise<boolean>
    // Creates the session and sends its first prompt. Calls `created` the moment a session exists,
    // so a later failure never removes its worktree or reads as a lost dispatch; `running` says the
    // prompt went with it (a process backend's one-call dispatch).
    start: (directory: string, text: string, repo: string | undefined, created: (running?: boolean) => void) => Promise<string>
    // The post-dispatch listing, which noteDispatchedProject applies.
    relist: (directory: string) => Promise<ListedSession[]>
    failed: (worktreeRemoved: boolean, offline: boolean) => string
  }

  // The server route, over the client the adapter itself exposes (Backend.serverClient), not App's.
  const opencodeRoute = (client: RosterClient, shell: boolean, agent: string | undefined): DispatchRoute => ({
    on: '',
    noProjects: 'no opencode projects discovered yet',
    attaches: true,
    marksOffline: true,
    async makeWorktree(target, text) {
      // GET /experimental/worktree returns objects ({name, directory}), and worktreeName takes
      // directory strings — passing the objects threw a TypeError into dispatch's isolation catch,
      // so every dispatch after the repo's first worktree ran unisolated. `?? w.name` because a
      // row without a directory still names a taken slot.
      const existing = ((await client.listWorktrees(target)) ?? []).map((w: Worktree | string | null | undefined) =>
        typeof w === 'string' ? w : w?.directory ?? w?.name ?? '',
      )
      const name = worktreeName(text, existing)
      // #128: a suffixed name means this prompt slugged onto an existing worktree. Reported
      // once as the new session inheriting another session's name with a different prompt —
      // log what was actually received so the next occurrence carries its own evidence.
      if (name !== worktreeName(text)) logNameCollision({ prompt: text, name, existing })
      const made = await client.createWorktree(name, target)
      if (!made?.directory) throw new Error('server returned no worktree')
      // Stream it immediately rather than waiting for the poll to notice a new project — this is
      // the row the user is about to watch start. A failure here is not an isolation failure: the
      // worktree exists and the session goes into it.
      await discovery.streamProject(made.directory).catch(() => {})
      return made.directory
    },
    dropWorktree: async (directory, target) => (await client.removeWorktree?.(directory, target).then(() => true, () => false)) ?? false,
    async start(directory, text, _repo, created) {
      // A launch directory opencode has never listed is not streaming yet, and the poll may not reach
      // it for an interval (or ever, for a non-repository filed under `global`). A no-op for anything
      // already streaming, which includes a worktree makeWorktree just made.
      await discovery.streamProject(directory).catch(() => {})
      const session = await client.createSession({ agent, model: dispatchModel }, directory)
      // The server picks this id; it goes into roster.json and onto the row. Checked before
      // created(), so an isolated worktree made for it is dropped: nothing could reach the session.
      assertSessionId(session.id)
      created()
      // opencode names the session itself once the first turn lands; until then the row would read
      // "New session - <timestamp>", so show what was asked for.
      store.setProvisionalTitle(directory, session.id, shell ? `! ${text}` : text)
      // membership added immediately after createSession succeeds, before promptAsync —
      // dispatch counts as "backgrounded" even if the prompt itself later fails.
      // The prompt rides the membership (capped — a pasted wall of text is not a lookup key) so
      // a pasted URL can find this session later, agent view's any-URL filter.
      addMember(directory, session.id, { ...(shell ? { shell: true } : {}), prompt: text.slice(0, 2000) })
      // Same launch --agent fallback — a `fleetview --agent foo` run must not silently send `!` jobs
      // as 'build' (the CLI's runBg --exec honors it).
      if (shell) {
        const { running } = await client.runShell(session.id, text, directory, agent ?? 'build')
        watchShell(running, directory, session.id, text)
      } else await client.promptAsync(session.id, text, directory)
      return session.id
    },
    relist: (directory) => client.listSessions(directory),
    failed: (worktreeRemoved, offline) => {
      const also = [worktreeRemoved && 'worktree removed', offline && 'project marked offline'].filter(Boolean).join(', ')
      return also ? `dispatch failed — ${also}` : 'dispatch failed'
    },
  })

  const processRoute = (name: string, backend: ProcessBackend, agent: string | undefined): DispatchRoute => ({
    on: ` on ${name}`,
    noProjects: 'no projects discovered yet',
    attaches: false,
    marksOffline: false,
    // Made locally with `git worktree add`: these CLIs have nothing like /experimental/worktree. It
    // matters most here, because copilot runs with --allow-all-tools.
    makeWorktree: async (target, text) => createLocalWorktree(target, text),
    async dropWorktree(directory, target) {
      try {
        removeLocalWorktree(directory, target)
        return true
      } catch {
        return false
      }
    },
    async start(directory, text, repo, created) {
      // Streaming starts before the dispatch, not after: the run can finish inside the poll interval
      // and a subscription attached afterwards would miss the whole of it. A fresh worktree is in no
      // project record, so it is named explicitly.
      await discovery.activateBackend(name, directory)
      const ref = await backend.dispatch({
        prompt: text,
        directory,
        agent,
        // `--model` on these CLIs takes their own model name (`sonnet`, `gpt-5`), not opencode's
        // provider/model pair, so only the model half travels. A provider that means nothing to the
        // target CLI would be rejected argv rather than a useful default.
        model: dispatchModel?.id ?? undefined,
      })
      created(true)
      store.noteOrigin(directory, ref.id, name)
      store.setProvisionalTitle(directory, ref.id, text)
      // `backend` rides the membership so a restart knows which CLI this row belongs to before any
      // event has arrived — the same soft-migration shape as every other member field (absent means
      // opencode). `repo` does the same for a local worktree: opencode never lists it, so the
      // membership is what groups its rows under the repository and lets ^x^x find the parent.
      addMember(directory, ref.id, { prompt: text.slice(0, 2000), backend: name, ...(repo ? { repo } : {}) })
      return ref.id
    },
    // The same per-row origin-tagging the periodic listing does (streamBackendIn). A CLI that hasn't
    // written its record yet just lists without the new row, and the next poll catches up.
    async relist(directory) {
      const list = backend.normaliseSessions((await backend.listSessionsIn([directory])).get(directory))
      for (const s of list) store.noteOrigin(directory, s.id, name)
      return list
    },
    failed: () => `${name} dispatch failed`,
  })

  const dispatch = async (rawText: string, { thenAttach = false, agent, repo, shell = false, backend: wanted }: DispatchOptions = {}) => {
    // A dispatch only leaves opencode when something actually named another backend — `@claude`, or
    // a launch default.
    const name = wanted ?? initialBackend
    const backend = backendRegistry[name]
    // A `@agent` prefix on this dispatch wins; otherwise fall back to the launch --agent default.
    // Coalesce to undefined (not null) when neither is set — createSession omits the field entirely.
    const effectiveAgent = agent ?? initialAgent ?? undefined
    let route: DispatchRoute
    if (backend?.capabilities.serverDispatch && backend.serverClient) route = opencodeRoute(backend.serverClient, shell, effectiveAgent)
    else if (!isProcessBackend(backend)) return flash(`no ${name} backend`)
    // `!` is opencode's shell-job route (POST /session/:id/shell); a process-backed CLI has no
    // equivalent, and quietly sending the command as a prompt would run something else entirely.
    else if (shell) return flash(`! shell jobs run on opencode — ${name} has no shell surface`, 4000)
    else route = processRoute(name, backend, effectiveAgent)
    const text = expandPastes(rawText)
    const target = dispatchTarget(repo)
    // pickTarget already skipped every project whose worktree is gone (#102), so an empty target with
    // projects on the roster means all of them are stale — say that instead of naming a dead path.
    if (!target) return flash(projects.length ? 'no valid projects available' : route.noProjects)
    // A target can outlive the directory (#22): a project record survives the listing that dropped
    // it, so a deleted session's worktree is still nameable, and dispatching into one is accepted
    // silently — the server creates a session against a path that is gone. Refuse before anything is
    // created, and before `setInput('')`, so the prompt is still in the input to retarget.
    if (!dirExistsImpl(target)) return flash(`${basename(target) || target} no longer exists`)
    const typed = input // put it back if the dispatch fails; retyping a lost prompt is miserable
    let dispatched = false
    let created = false
    setInput('')
    // Snapshot for the auto-select below — an arrow-key move made while this dispatch is in
    // flight must win over it.
    const selAtDispatch = selectedSessionRef.current
    // Where the session will actually run. Isolation happens before the session exists, so there is
    // no window in which it could edit the shared working copy: agent view moves a background
    // session into its own worktree "before editing files", and this is fleetview's version of that.
    // isolate=false (FLEETVIEW_NO_ISOLATE) skips the worktree entirely — the session edits the
    // checkout directly, agent view's `bgIsolation: "none"`. Isolation stays the default.
    const wantIsolation = shouldIsolate(target, projects, parents)
    const into = `${basename(target) || target}${route.on}`
    const step = (what: string) => progress(`dispatching into ${into} — ${what}…`)
    let directory = target
    let isolated = false
    let refused = ''
    let worktreeRemoved = false
    try {
      if (isolate && wantIsolation) {
        step('creating worktree')
        try {
          directory = await route.makeWorktree(target, text)
          isolated = true
        } catch (e) {
          // Isolation is a safety measure, not a precondition. A server too old for
          // /experimental/worktree, one that refuses, or a failed `git worktree add` must not cost
          // the user their dispatch — it runs in the repository itself, exactly as it did before
          // isolation existed. Said in
          // the dispatch confirmation rather than as its own notice, which the confirmation would
          // overwrite a few milliseconds later — a warning nobody can read is not a warning.
          // #192: with its reason, so an old server reads differently from a refusal worth a look.
          refused = isolationFailure(e, target)
        }
      }
      step('starting session')
      const id = await route.start(directory, text, isolated ? target : undefined, (running = false) => {
        created = true
        dispatched ||= running
      })
      // Past this point the session exists and is running. Anything that fails from here is a
      // refresh problem, not a dispatch problem — handing the prompt back would invite the user
      // to dispatch a second identical session.
      dispatched = true
      noteDispatchedProject(directory, await route.relist(directory), route.marksOffline)
      const attachNow = thenAttach && route.attaches
      // Select the row this dispatch just created — the next Enter attaches to it instead of
      // whatever happened to be under the cursor. By identity, not pendingSelect: the row may not
      // render for another poll, and pendingSelect drops a request it can't resolve. Skipped when
      // the selection moved during the awaits above: the user's own navigation wins.
      if (!attachNow && sameSelection(selectedSessionRef.current, selAtDispatch)) {
        selectedSessionRef.current = { projectKey: directory, id }
        setSelectedKey(null)
      }
      // Names the repository: the worktree path is a hashed cache directory that means nothing to
      // the user, and the repository is what they actually chose. A worktree was wanted but the row
      // edits the checkout — either isolation is off (FLEETVIEW_NO_ISOLATE, a deliberate choice) or
      // it couldn't be made (a warning).
      const why = isolated || !wantIsolation ? '' : isolate ? notIsolated(refused) : 'isolation off, it edits the checkout'
      const when = thenAttach && !attachNow ? '; attach when it finishes' : ''
      const said = `dispatched into ${into}${when}${why ? ` — ${why}` : ''}`
      // #204: an attach takes the screen, so the warning waits for the return to the roster rather
      // than flashing unseen behind it. A plain confirmation isn't worth one there.
      if (attachNow) {
        progress(null) // the attach takes the screen; a progress line left behind would greet the return
        attach({ id, projectKey: directory }, why ? said : undefined)
      }
      else flash(said, why || when ? 5000 : undefined)
    } catch (e) {
      // The worktree was made for this session and nothing else: with no session in it, nothing
      // in the UI can reach it again (sandboxes are hidden from browse and `@repo`, and
      // removeWorktreeFor runs only on session delete). It is empty by construction, so it goes
      // without worktreeSafety. Best-effort: the dispatch has already failed either way.
      if (isolated && !created) worktreeRemoved = await route.dropWorktree(directory, target)
      // The server answered, so it is not offline, and handing the prompt back would only make
      // another session with the same problem.
      if (e instanceof MalformedSessionId) return flash('dispatch refused: the server returned a malformed session id', 5000)
      // A removed worktree is a directory that no longer exists: the offline flag belongs on the
      // repository the user chose, which is the header they can see.
      const offline = route.marksOffline && httpStatus(e) === undefined
      if (offline) discovery.setOffline(worktreeRemoved ? target : directory, true)
      if (dispatched) return flash('session started, but the project list is stale')
      // The session exists and is on the roster; only its prompt failed. Handing the prompt back
      // would invite a retry that makes a second, duplicate session — the row is the place to
      // resend it from.
      if (created) return flash('session created, prompt not sent — peek it to resend', 5000)
      // Only restore into an input the user hasn't started refilling: a dispatch can be in flight
      // for up to the client's 10s timeout, and overwriting a half-typed prompt with the failed
      // one is worse than losing it.
      setInput((current) => (current === '' ? typed : current))
      flash(route.failed(worktreeRemoved, offline))
    }
  }

  return { dispatch }
}
