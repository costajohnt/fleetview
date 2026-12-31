// The shell subcommands (`ls`/`--json`, `attach`, `logs`, `stop`, `rm`, `add`, `answer`, `watch`,
// `status`, `bg`), lifted out of cli.ts so that file keeps argument handling, the roster
// loop and the attach loop. Every command takes its collaborators as an options object with real
// defaults: main() passes what it holds, tests pass fakes.
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { OpencodeClient } from './backends/opencode/client.ts'
import { createOpencodeBackend } from './backends/opencode/index.ts'
import { DEFAULT_BACKEND, isProcessBackend } from './backends/index.ts'
import { loadServer } from './registry.ts'
import { withFileLock } from './paths.ts'
import { OPENCODE_MISSING } from './backends/opencode/server-manager.ts'
import { loadSeen, saveSeen, defaultSeenFile } from './seen-store.ts'
import { loadRoster, saveRoster, commitRosterOps, defaultRosterFile } from './roster-store.ts'
import { createStore, memberTitle, permissionLabel, messageBody, errorLabel, isAbortError, abortStopped, isRunningStatus } from './session-store.ts'
import type { SessionStore } from './session-store.ts'
import { connectEvents } from './backends/opencode/event-mux.ts'
import { summarise } from './ui/header.ts'
import { severalQuestions } from './ui/peek.ts'
import { sandboxParents, displayProject, worktreeSafety, allProjectDirectories, isLocalWorktree, localWorktreeRepo, removeLocalWorktree, removeSessionWorktree } from './worktree.ts'
import { sessionJson, filterForList, underCwd, formatRow, parseModel, sessionIdProblem } from './cli-args.ts'
import { CONTROL, stripControl, oneLine } from './text-utils.ts'
import { applyProcessListing, seedDirectory, streamProcessBackend } from './seeding.ts'
import type { ParsedArgs } from './cli-args.ts'
import { httpStatus, isListedSession, isRecord } from './types.ts'
import { endRun } from './backends/ps.ts'
import { SESSION_ID_RE, assertSessionId } from './backends/session-id.ts'
import type { AttachSpec, Backend, ListedSession, ProcessBackend, Project, ServerRef } from './types.ts'
import type { SeenMap } from './seen-store.ts'
import type { RosterSession as RosterMember } from './roster-store.ts'
import type { RosterClient } from './backends/opencode/client.ts'
import type { EnsureServer } from './backends/opencode/server-manager.ts'

export const DEFAULT_SERVER: ServerRef = { host: '127.0.0.1', port: 4900, pid: null }
const RECENT_MESSAGES = 10

// The dependency bags below are all written with method syntax rather than function-property syntax.
// That makes TypeScript compare their parameters bivariantly, which is the whole point of an
// injection seam: a test fake may legitimately declare narrower arguments (or return a partial
// roster) than the real implementation it stands in for, without either side reaching for a cast.
type RunBgDeps = {
  ensureServer: EnsureServer
  serverFile: string
  loadServerImpl?(file: string): ServerRef | null
  createClient?(url: string): Pick<RosterClient, 'createSession' | 'renameSession' | 'runShell' | 'promptAsync'>
  realpath?(path: string): string
  rosterFile?: string
  // Loose in the roster shape for the same reason: `bg` only appends to `sessions`, and the fixtures
  // hand over exactly that much.
  loadRosterImpl?(file: string): { sessions: RosterMember[] }
  saveRosterImpl?(file: string, roster: { sessions: RosterMember[] }): unknown
  now?(): number
  log?(message: string): void
  error?(message: string): void
  setExitCode?(code: number): void
}

// The process-backed adapters (claude, copilot), keyed by backend name. opencode is never in here:
// it is reached through the server each command resolves, and its adapter is built from that
// connection. Empty means "opencode only", which is what every caller that passes nothing gets.
export type Backends = Record<string, ProcessBackend>

const newClient = (url: string) => new OpencodeClient(url)
const setProcessExitCode = (code: number) => {
  process.exitCode = code
}

type ListSessionsDeps = {
  createClient?(url: string): RosterClient
  loadSeenImpl?(file: string): SeenMap
  // Called, not read: the state-dir env overrides are per-test, so the path is resolved at call time.
  seenFile?(): string
  loadRosterImpl?(file: string): { sessions: RosterMember[] }
  rosterFile?(): string
  backends?: Backends
  log?(message: string): void
  error?(message: string): void
  setExitCode?(code: number): void
}

type RunAddDeps = SessionCommandDeps<Pick<RosterClient, 'listProjects' | 'listSessions'>> & {
  loadRosterImpl?(file: string): { sessions: RosterMember[] }
  saveRosterImpl?(file: string, roster: { sessions: RosterMember[] }): unknown
  now?(): number
}

type RunAnswerDeps = SessionCommandDeps<
  Pick<RosterClient, 'listProjects' | 'listSessions' | 'listPermissions' | 'listQuestions' | 'respondPermission' | 'respondQuestion' | 'promptAsync'>
>

type RunRmDeps = {
  ensureServer: EnsureServer
  serverFile: string
  createClient?(url: string): Pick<RosterClient, 'listProjects' | 'listSessions' | 'deleteSession' | 'removeWorktree'>
  rosterFile?: string
  worktreeSafetyImpl?(dir: string, parentDir: string): { removable: boolean; reason: string | null }
  isLocalWorktreeImpl?(dir: string): boolean
  removeLocalWorktreeImpl?(dir: string, repo: string): void
  backends?: Backends
  log?(message: string): void
  error?(message: string): void
  setExitCode?(code: number): void
}

type RunWatchDeps = SessionCommandDeps<Pick<RosterClient, 'listProjects' | 'listSessions' | 'sessionStatus'>> & {
  connect?: typeof connectEvents
  write?(text: string): void
}

type RunStatusDeps = {
  ensureServer: EnsureServer
  serverFile: string
  createClient?(url: string): Pick<RosterClient, 'listProjects' | 'listSessions' | 'sessionStatus' | 'listPermissions' | 'listQuestions'>
  loadSeenImpl?(file: string): SeenMap
  seenFile?(): string
  backends?: Backends
  rosterFile?: string
  log?(message: string): void
  error?(message: string): void
  setExitCode?(code: number): void
}

// `fleetview bg`, lifted out of main() for the reason makeEnsureServer was: almost everything here
// is a decision (reject a malformed --model before anything exists server-side, carry the shell flag
// into the roster) and none of it was reachable from a test while it sat inline behind a real server
// and a real createSession. Dependencies arrive as an options object with real defaults, so main()
// passes only what it already holds and tests pass fakes.
export async function runBg(
  args: ParsedArgs,
  {
    ensureServer,
    serverFile,
    loadServerImpl = loadServer,
    createClient = newClient,
    realpath = realpathSync,
    // Evaluated only when omitted, which keeps the config-dir read as lazy as it was inline — tests
    // (and anything with FLEETVIEW_CONFIG_DIR set after import) must not be bound to a path resolved at
    // module load.
    rosterFile = defaultRosterFile(),
    loadRosterImpl = loadRoster,
    saveRosterImpl = saveRoster,
    now = Date.now,
    log = console.log,
    error = console.error,
    setExitCode = setProcessExitCode,
  }: RunBgDeps,
) {
  // Dispatch without opening the roster — agent view's `claude --bg`. Runs in the current
  // directory (or --cwd), joins the roster so the next `fleetview` shows it, and prints the id.
  // No worktree isolation from here: that is the interactive dispatch path's business; a shell
  // dispatch runs where you pointed it, like the `!` form.
  // #108: `bg` dispatches on opencode only — there is no multi-backend bg dispatch yet, and the
  // parser accepts `--backend` for every command. Reject it loudly rather than silently running the
  // prompt on opencode regardless, the way the roster path rejects a bad `--backend`.
  if (args.backend !== undefined && args.backend !== DEFAULT_BACKEND) {
    error(`--backend is not supported for bg (bg always dispatches via opencode; remove --backend to proceed)`)
    setExitCode(1)
    return
  }
  const r = await ensureServer(loadServerImpl(serverFile) ?? DEFAULT_SERVER)
  if (!r.ok) {
    error(r.reason ?? 'opencode server unreachable')
    setExitCode(1)
    return
  }
  const client = createClient(`http://${r.server.host}:${r.server.port}`)
  const dir = realpath(args.cwd ?? process.cwd())
  let model
  if (args.model) {
    // Rejected before createSession, not after: a half-dispatched session left on the server is a
    // worse outcome than a usage error, and the provider/model split is the only thing we can check.
    model = parseModel(args.model)
    if (!model) {
      error('--model wants <provider>/<model>')
      setExitCode(1)
      return
    }
  }
  const session = await client.createSession({ agent: args.agent, model }, dir)
  // The server picks this id, and it is printed raw and stored in roster.json: same shape as every
  // id that comes back from a listing.
  try {
    assertSessionId(session.id)
  } catch (e) {
    throw new Error(`${(e as Error).message} (the session was created on the server and is not on the roster)`)
  }
  // #106: one locked add op, the same write path a running TUI's persist takes — so a pin or a TTL
  // clean there at this moment can neither drop this append nor be clobbered by it.
  // Same membership shape App writes: shell flag drives the job auto-clean, prompt feeds the
  // any-URL filter.
  const member = { worktree: dir, id: session.id, addedAt: now(), ...(args.exec ? { shell: true } : {}), prompt: (args.prompt ?? '').slice(0, 2000) }
  commitRosterOps(rosterFile, [{ op: 'add', member }], { load: loadRosterImpl, save: saveRosterImpl })
  log(`${session.id}  ${args.exec ? '!' : ''}${(args.prompt ?? '').slice(0, 60)}`)
  // Only now: the session exists whatever these do, and a shell job can run for as long as it likes.
  const reason = (e: unknown) => stripControl(e instanceof Error ? e.message : String(e))
  // A title is not worth losing the work over.
  if (args.name) await client.renameSession(session.id, args.name, dir).catch((e: unknown) => error(`couldn't name ${session.id}, carrying on without: ${reason(e)}`))
  const unsent = (e: unknown): never => {
    const what = args.exec ? 'command' : 'prompt'
    // Only an HTTP status is the server saying no; after a timeout or a dropped connection it may have the work.
    const refused = httpStatus(e) !== undefined
    throw new Error(`${session.id} was created and is on the roster, but ${refused ? `its ${what} was not accepted` : `sending its ${what} failed, and the server may have received it`}: ${reason(e)}`)
  }
  if (!args.exec) return void (await client.promptAsync(session.id, args.prompt ?? '', dir).catch(unsent))
  const { running, unanswered } = await client.runShell(session.id, args.prompt ?? '', dir, args.agent ?? 'build').catch(unsent)
  if (unanswered) error(`opencode hasn't answered for ${session.id} after 10s, so the command is assumed to be running`)
  if (!running) return
  // #339: opencode 1.x kills the command when this process's connection closes, so exiting now would.
  error(`${session.id} is still running, and opencode 1.x stops it if this command exits; waiting for it to finish`)
  const hold = setInterval(() => {}, 60_000) // the request's own socket doesn't keep the process alive
  try {
    await running
  } catch (e) {
    throw new Error(`the shell job on ${session.id} failed after it started: ${reason(e)}`)
  } finally {
    clearInterval(hold)
  }
}

// Every session across every project whose id matches — exactly, or by prefix, because ids are long
// and nobody retypes one in full. All of them, not the first hit: the old form walked projects
// serially and returned whichever answered first, so an ambiguous prefix silently attached to (or
// deleted) an arbitrary one of the matches. Exported for tests.
// Takes only the one method it calls, in method syntax, for the same reason RosterClient does: the
// tests hand over a two-line fake and the real client satisfies it unchanged.
export async function matchSessions(
  client: { listSessions(directory: string): Promise<unknown> },
  projects: { worktree: string }[],
  id: string,
) {
  // #33: a degenerate id matches nothing rather than everything. Enforced here, not only at the
  // caller, because prefix matching is what makes '' and 's' match every session on the server —
  // any future caller gets the guard for free. withSession says why before it gets this far.
  if (sessionIdProblem(id)) return []
  // #182: a worktree with control bytes is no real path, and every caller prints the ones it keeps.
  const lists = await Promise.all(projects.map((p) => (CONTROL.test(p.worktree) ? [] : client.listSessions(p.worktree).catch(() => []))))
  const matches: { session: ListedSession; worktree: string }[] = []
  lists.forEach((sessions, i) => {
    // A listing is whatever the server sent, so both the array and each row go through a check
    // before an id is read off them — the same treatment every other wire payload gets.
    for (const session of Array.isArray(sessions) ? sessions : []) {
      // #182: and an id that fails SESSION_ID_RE is one every caller would print raw and attach refuses.
      if (!isListedSession(session) || !SESSION_ID_RE.test(session.id)) continue
      if (session.id === id || session.id.startsWith(id)) matches.push({ session, worktree: projects[i].worktree })
    }
  })
  // A whole id the user typed is never ambiguous, even when it happens to also prefix a longer one.
  const exact = matches.filter((m) => m.session.id === id)
  return exact.length === 1 ? exact : matches
}

// `fleetview rm <id>`: delete the session, drop it from the roster, and clean up its worktree when
// nothing in it would be lost.
export async function runRm(
  args: ParsedArgs,
  {
    ensureServer,
    serverFile,
    createClient = newClient,
    rosterFile = defaultRosterFile(),
    worktreeSafetyImpl = worktreeSafety,
    isLocalWorktreeImpl = isLocalWorktree,
    removeLocalWorktreeImpl = removeLocalWorktree,
    backends = {},
    log = console.log,
    error = console.error,
    setExitCode = setProcessExitCode,
  }: RunRmDeps,
) {
  const found = await findSession(args.id, { ensureServer, serverFile, createClient, backends, rosterFile, error, setExitCode })
  if (!found) return
  // #105: the session is gone, but the roster still lists it — the next TUI shows a ghost completed
  // row for a session that no longer exists. Drop the member (matched by the same worktree+id key
  // the store uses) from roster.json. A missing/corrupt roster is nothing to prune, so failures
  // here are swallowed — the delete already succeeded.
  const prune = () => {
    try {
      commitRosterOps(rosterFile, [{ op: 'remove', worktree: found.worktree, id: found.id }])
    } catch {}
  }
  if (!found.opencode) {
    // A process-backed session: no worktree of fleetview's making to clean up, and the adapter says
    // whether its CLI can delete at all. Neither claude nor copilot can today, so this says so
    // rather than calling a delete that only throws.
    const adapter = backends[found.backend]
    // A dispatch fleetview isolated in a local worktree (createLocalWorktree): like the TUI's ^x^x
    // forgetOnly path, the row is forgotten (the CLI's transcript stays) and the worktree goes with it
    // under the same guards — another member still in it, or uncommitted/unpushed work, keeps it.
    if (!adapter.capabilities.delete && isLocalWorktreeImpl(found.worktree)) {
      // Before the prune: the roster entry is what leads `fleetview stop` to this directory.
      try {
        if (await endRun(adapter, found.id, found.worktree)) log(`stopped ${found.id}`)
      } catch (e) {
        error(`kept ${found.id} and its worktree: ${stripControl(e instanceof Error ? e.message : String(e))}`)
        setExitCode(1)
        return
      }
      const members = (() => {
        try {
          return loadRoster(rosterFile).sessions
        } catch {
          return []
        }
      })()
      const recorded = members.find((m) => m.worktree === found.worktree && m.id === found.id)?.repo
      const repo = typeof recorded === 'string' && recorded !== '' ? recorded : localWorktreeRepo(found.worktree)
      // Listed sessions too, as ^x^x counts: one started by hand in the worktree is on no roster, and
      // would lose the directory under it. A listing that fails is not proof of "nobody there".
      const listed = await Promise.all(Object.values(backends).filter(isProcessBackend).map(async (b) => (await b.listSessionsIn([found.worktree])).get(found.worktree) ?? [])).catch(() => null)
      prune()
      const kept = (reason: string) => log(`removed ${found.id} — kept its worktree (${reason}): ${stripControl(found.worktree)}`)
      if (!repo) return kept('its repository is not recorded')
      if (!listed) return kept('could not list its sessions')
      const here = [...members.filter((m) => m.worktree === found.worktree), ...listed.flat()]
      const others = new Set(here.map((s) => s.id).filter((id) => id !== found.id)).size
      const result = await removeSessionWorktree({
        dir: found.worktree,
        repo,
        siblings: others,
        safety: worktreeSafetyImpl,
        isLocal: isLocalWorktreeImpl,
        removeLocal: removeLocalWorktreeImpl,
      })
      if (!result.removed) return kept(result.reason)
      log(`removed ${found.id} and its worktree`)
      return
    }
    if (!adapter.capabilities.delete) {
      error(`${found.backend} cannot delete a session (its CLI has no way to); fleetview stop ${found.id} ends a running one`)
      setExitCode(1)
      return
    }
    await adapter.delete(found.id, found.worktree)
    prune()
    log(`removed ${found.id}`)
    return
  }
  const { client } = found.opencode
  await client.deleteSession(found.id, found.worktree).catch((e: unknown) => {
    if (httpStatus(e) !== 404) throw e // 404: already gone, which is what was asked for
  })
  prune()
  // "`claude rm <id>` keeps the worktree if it has uncommitted changes" — and fleetview keeps it for
  // commits that exist nowhere else too (worktreeSafety). Reported either way, because a worktree
  // left behind is something the user should know about.
  if (found.worktree !== found.repo) {
    const kept = (reason: string) => log(`removed ${found.id} — kept its worktree (${reason}): ${found.worktree}`)
    // The TUI's guard (use-stop-delete.ts removeWorktreeFor, both via removeSessionWorktree): only the last session in a worktree takes it with
    // it — a /fork sibling still runs there. Counted excluding the deleted id rather than trusting
    // the server to have dropped it already; a listing that fails is not proof of "nobody left".
    const listed = await client.listSessions(found.worktree).catch(() => null)
    if (!Array.isArray(listed)) return kept('could not list its sessions')
    const others = listed.filter((s) => isListedSession(s) && s.id !== found.id).length
    // An opencode worktree is the server's to remove, wherever it lives: never the local git path.
    const result = await removeSessionWorktree({
      dir: found.worktree,
      repo: found.repo,
      siblings: others,
      remove: client.removeWorktree?.bind(client),
      safety: worktreeSafetyImpl,
      isLocal: () => false,
    })
    if (!result.removed) return kept(result.reason)
    log(`removed ${found.id} and its worktree`)
    return
  }
  log(`removed ${found.id}`)
}

// `fleetview add <id>`: adopt an existing session, of any backend, into the roster without opening
// the TUI. Counterpart to the ^o key in browse view — scripted roster setup, tmux bindings, or a
// one-keypress "background this session" flow from inside opencode.
export async function runAdd(args: ParsedArgs, deps: RunAddDeps) {
  const { loadRosterImpl = loadRoster, saveRosterImpl = saveRoster, now = Date.now } = deps
  const d = withDefaults(deps)
  const found = await findSession(args.id, { ...d, cwd: args.cwd })
  if (!found) return
  // #106: the already-on-the-roster check and the append are one locked add op — an add of a member
  // already present changes nothing and writes nothing, so two `add`s of the same id make one row.
  // The backend is recorded the way App records it: only when it is not opencode. So is `repo`, for a
  // worktree fleetview made: opencode never lists it, so only the membership names its repository.
  const repo = found.opencode ? undefined : localWorktreeRepo(found.worktree)
  const member = { worktree: found.worktree, id: found.id, addedAt: now(), ...(found.backend === DEFAULT_BACKEND ? {} : { backend: found.backend }), ...(repo ? { repo } : {}) }
  const added = commitRosterOps(d.rosterFile, [{ op: 'add', member }], { load: loadRosterImpl, save: saveRosterImpl })
  d.log(added ? `added ${found.id}` : `${found.id} is already on the roster`)
}

// answer and watch speak opencode's API; a claude/copilot session found by id is refused by name.
const opencodeOnly = (found: { backend: string; id: string }, what: string, d: { error: Say; setExitCode: (code: number) => void }) => {
  d.error(`${found.backend} sessions can't be ${what} from the shell; fleetview attach ${found.id} to reach it`)
  d.setExitCode(1)
}

// `fleetview answer <id> <y|a|d|N|text>`: the peek panel's one-keypress answering, from the shell.
// FLEETVIEW_NOTIFY_CMD already fires on `agent_needs_input` with the session id in the environment,
// but until now that notification was a dead end — you had to open the roster to act on it. This is
// the same three replies peek sends: y/a/d answer the oldest pending permission the way the peek
// keys do, a digit picks an option of the oldest pending question, and anything else is sent as a
// follow-up prompt, which is what typing in peek's reply input does.
export async function runAnswer(args: ParsedArgs, deps: RunAnswerDeps) {
  const d = withDefaults(deps)
  const { log, error, setExitCode } = d
  const found = await findSession(args.id, { ...d, cwd: args.cwd })
  if (!found) return
  if (!found.opencode) return opencodeOnly(found, 'answered', d)
  const { client } = found.opencode
  // Answers go through the session's adapter (#322), the route peek takes; the pending lists below
  // are still opencode's GETs, which is why a session without a connection was refused above.
  // Cast: the deps narrow the client to what this command reads, and the adapter only forwards the
  // respond calls to it.
  const backend = adapterFor(found as Parameters<typeof adapterFor>[0], d.backends)
  const session = { id: found.id }
  const { worktree } = found
  const reply = args.reply!
  // Both lists, always: which one answers depends on the reply word, and a `y` typed at a session
  // whose pending request is a question should say so rather than silently prompting the model
  // with the letter y. Oldest-first is peek's rule (the store sorts pending by asked-order); these
  // come straight off the endpoints, so ordering is the server's list order.
  // #175: a failed read is not "nothing pending": y/a/d (permissions) or a number (questions) then
  // has nothing trustworthy to go on, so it refuses rather than prompting the model with a bare
  // letter or digit. Per list, so one failing endpoint doesn't block replies that only need the other.
  // Cast, not an annotation: TS would narrow a plain `= null` and miss the assignments in the catches.
  let permissionsFailed = null as Error | null
  let questionsFailed = null as Error | null
  const [permissions, questions] = await Promise.all([
    client.listPermissions(worktree).catch((e: unknown) => {
      permissionsFailed = e instanceof Error ? e : new Error(String(e))
      return []
    }),
    client.listQuestions(worktree).catch((e: unknown) => {
      questionsFailed = e instanceof Error ? e : new Error(String(e))
      return []
    }),
  ])
  const permission = (permissions ?? []).filter((p) => p?.sessionID === session.id)[0]
  const question = (questions ?? []).filter((q) => q?.sessionID === session.id)[0]
  const isPermissionReply = reply === 'y' || reply === 'a' || reply === 'd'
  const isOptionPick = /^\d+$/.test(reply)
  const failed = isPermissionReply ? permissionsFailed : isOptionPick ? questionsFailed : null
  if (failed) {
    error(`couldn't read pending ${isPermissionReply ? 'permissions' : 'questions'} on ${session.id}: ${stripControl(failed.message)}`)
    setExitCode(1)
    return
  }

  if (args.request !== undefined && !isPermissionReply) {
    error('--request only applies to a permission reply: y, a or d')
    setExitCode(1)
    return
  }

  if (isPermissionReply) {
    if (!permission) {
      error(question ? `${session.id} is waiting on a question, not a permission — answer it with an option number` : `nothing is waiting on ${session.id}`)
      setExitCode(1)
      return
    }
    // One line: a multi-line command would otherwise read as several outputs (`⏎` marks the breaks).
    const label = oneLine(permissionLabel(permission))
    // #253: the oldest request is answered, and it can change between the notification and this
    // call. A caller that names the request it read gets a refusal instead of approving another.
    if (args.request !== undefined && permission.id !== args.request) {
      error(`${stripControl(args.request)} is not the oldest pending permission on ${session.id}; nothing was answered. Oldest is ${stripControl(permission.id)}: ${label}`)
      setExitCode(1)
      return
    }
    const decision = reply === 'y' ? 'once' : reply === 'a' ? 'always' : 'reject'
    try {
      if (!backend.respondPermission) throw new Error(`${backend.name} has no way to take an answer`)
      await backend.respondPermission(permission.id, decision, worktree)
    } catch (e) {
      error(`couldn't answer permission on ${session.id}: ${stripControl(e instanceof Error ? e.message : String(e))}`)
      setExitCode(1)
      return
    }
    // Say what was answered, and for `always` what it saves, so the reply is tied to the request.
    // Array.isArray: the wire field is unchecked, and throwing here would hide a reply already sent.
    const saved = Array.isArray(permission.always) ? permission.always.map(String) : []
    const scope = decision === 'always' && saved.length ? ` (saves ${oneLine(saved.join(', '))})` : ''
    log(`${decision} — ${session.id} ${stripControl(permission.id)}: ${label}${scope}`)
    return
  }

  // A bare number is always an option pick (#175): with no question waiting it refuses, since the
  // model receiving "2" as an instruction is never what was meant.
  if (isOptionPick) {
    if (!question) {
      error(permission ? `${session.id} is waiting on a permission, not a question — answer it with y/a/d` : `nothing is waiting on ${session.id}`)
      setExitCode(1)
      return
    }
    // The reply carries one answer per question, so a single number would leave the others blank.
    const several = severalQuestions(question)
    if (several) {
      error(`${session.id} ${several}; fleetview attach ${session.id} to answer them`)
      setExitCode(1)
      return
    }
    const options = question.questions?.[0]?.options ?? []
    const option = options[Number(reply) - 1]
    if (!option) {
      error([`${reply} is not one of the options:`, ...options.map((o, i) => `  ${i + 1}  ${stripControl(o.label)}`)].join('\n'))
      setExitCode(1)
      return
    }
    try {
      // One answer array per question, each holding the chosen labels — a single choice is [[label]].
      if (!backend.respondQuestion) throw new Error(`${backend.name} has no way to take an answer`)
      await backend.respondQuestion(question.id, [[option.label]], worktree)
    } catch (e) {
      error(`couldn't answer question on ${session.id}: ${stripControl(e instanceof Error ? e.message : String(e))}`)
      setExitCode(1)
      return
    }
    log(`answered ${session.id}: ${stripControl(option.label)}`)
    return
  }

  try {
    await client.promptAsync(session.id, reply, worktree)
  } catch (e) {
    error(`couldn't send to ${session.id}: ${stripControl(e instanceof Error ? e.message : String(e))}`)
    setExitCode(1)
    return
  }
  log(`sent to ${session.id}`)
}

// console.log swallows a broken pipe (`fleetview watch … | head -1`); a raw write would crash on it.
const writeStdout = (text: string) => {
  if (!process.stdout.listenerCount('error')) process.stdout.on('error', () => {})
  process.stdout.write(text)
}

// `fleetview watch <id>`: tail -f for one session. `logs` is a snapshot and `attach` takes the whole
// terminal; this is the middle ground a split pane or a script wants — new output on stdout as it
// arrives, and an exit when the session goes idle.
//
// Deltas, not whole parts: opencode re-sends a growing text part on every token, so printing each
// `message.part.updated` verbatim would reprint the message from the top on every frame. What has
// already been written per part is remembered and only the tail goes out.
export async function runWatch(args: ParsedArgs, deps: RunWatchDeps) {
  const { connect = connectEvents, write = writeStdout } = deps
  const d = withDefaults(deps)
  const { error, setExitCode } = d
  const found = await findSession(args.id, { ...d, cwd: args.cwd })
  if (!found) return
  if (!found.opencode) return opencodeOnly(found, 'watched', d)
  const { client, server } = found.opencode
  const session = { id: found.id }
  const { worktree } = found
  const printed = new Map<string, string>()
  // Deltas go out as they come, so the line is ended only where the text itself stops: at another
  // part, before a message on stderr, and at the end.
  let lastPart: string | undefined
  let midLine = false
  const endLine = () => {
    if (midLine) write('\n')
    midLine = false
  }
  const print = (key: string, text: string) => {
    const before = printed.get(key) ?? ''
    // Nothing new: the full part 1.x sends after its deltas, or that part with its end trimmed.
    if (printed.has(key) && before.startsWith(text)) return
    printed.set(key, text)
    // Text that doesn't continue what was printed is a different part reusing the key, not a rewind:
    // print it whole rather than slicing into the middle of it.
    const continues = text.startsWith(before)
    const fresh = continues ? text.slice(before.length) : text
    if (!fresh) return
    if (key !== lastPart || !continues) endLine()
    lastPart = key
    write(fresh)
    midLine = !fresh.endsWith('\n')
  }
  // #179: opencode 1.x streams the user's own prompt as a text part too (the store's M7 check exists
  // for the same reason). A deny-list of known user messages rather than an allow-list of assistant
  // ones: a watch started mid-turn never saw the assistant's message.updated, and must still print.
  const userMessages = new Set<string>()
  // #179: a turn that failed, or a stream that ended before the session went idle, exits 1.
  let turnFailed = false
  // Assigned synchronously inside the executor, so it is set by the time anything can resolve.
  let conn: ReturnType<typeof connect> | null = null
  const outcome = await new Promise<'idle' | 'lost' | 'deleted'>((done) => {
    conn = connect(
      { host: server.host, port: server.port, directory: worktree },
      {
        onEvent: (_directory, event) => {
          if (event.type === 'message.updated' && event.properties.sessionID === session.id) {
            const info = event.properties.info
            if (info?.role === 'user' && typeof info.id === 'string') userMessages.add(info.id)
            return
          }
          if (event.type === 'message.part.updated' && event.properties.sessionID === session.id) {
            const part = event.properties.part
            if (typeof part?.messageID === 'string' && userMessages.has(part.messageID)) return
            // #174: 'reasoning' parts carry `.text` too; only 'text' parts are the reply (as in logs/peek).
            if (part?.type !== 'text' || typeof part.text !== 'string') return
            // messageID rather than the part's own id: parts arrive keyed either way across
            // opencode versions, and a message id is the one field the Part type promises.
            print(typeof part.id === 'string' ? part.id : (part.messageID ?? 'part'), stripControl(part.text))
            return
          }
          // opencode 1.x announces a part empty, streams it as deltas and sends it whole at the end.
          // Reasoning streams the same way, so only parts already seen as text count.
          if (event.type === 'message.part.delta' && event.properties.sessionID === session.id) {
            const { partID, field, delta } = event.properties
            const before = printed.get(partID)
            if (field === 'text' && before !== undefined && typeof delta === 'string') print(partID, before + stripControl(delta))
            return
          }
          if (event.type === 'session.error' && event.properties.sessionID === session.id) {
            const failure = errorLabel(event.properties.error)
            endLine()
            error(failure ? `error: ${failure}` : `${session.id} reported an error with no detail`)
            // #21: a stop the user asked for is not a failed turn.
            if (!isAbortError(event.properties.error)) turnFailed = true
            return
          }
          // Idle is how a turn ends.
          if (event.type === 'session.status' && event.properties.sessionID === session.id && event.properties.status?.type === 'idle') done('idle')
          if (event.type === 'session.deleted' && event.properties.info?.id === session.id) done('deleted')
        },
        // M16: a session already idle (or gone idle before the stream connected) never sends an
        // idle frame, so ask once the stream is up: absent from the status map or idle means there
        // is no output coming, which is the honest answer. Asked after connecting, not before, so a
        // turn ending in between is caught by one side or the other. An unreadable status map
        // proves nothing, so the watch keeps waiting on the stream — and says so, because a session
        // that is in fact idle sends nothing more and the command would otherwise sit there mute.
        onOnline: () => {
          const unread = () => {
            endLine()
            error(`couldn't read ${session.id}'s status; waiting on its stream`)
          }
          void client.sessionStatus(worktree).then((statuses) => {
            if (!statuses || typeof statuses !== 'object') return unread()
            if ((statuses[session.id] ?? { type: 'idle' }).type === 'idle') done('idle')
          }, unread)
        },
        // No reconnect: a dropped stream mid-watch should end the command rather than silently
        // resume minutes later having missed the output the caller was waiting for.
        reconnect: false,
      },
    )
    // The stream ending on its own (never connected, dropped, server stopped) ends the watch too,
    // but as a failure: the caller was waiting for an idle it never got.
    void conn.done.then(() => done('lost'), () => done('lost'))
  })
  // Always: a watch that ended because the session went idle still holds an open SSE request, and
  // leaving it open keeps the process alive after the command is logically over.
  ;(conn as ReturnType<typeof connect> | null)?.stop()
  endLine()
  if (outcome === 'lost') error(`lost the event stream before ${session.id} went idle`)
  if (outcome === 'deleted') error(`${session.id} was deleted before it went idle`)
  if (outcome !== 'idle' || turnFailed) setExitCode(1)
}

// --- Every backend: ls/--json, status, attach, logs, stop, rm ---

type Say = (message: string) => void

// opencode if it can be reached. Without any process-backed adapter its absence is the whole answer
// (the error line and exit 1 these commands always gave). With them, opencode missing or down is one
// stderr line and the command carries on with claude and copilot — stderr, so `--json` stays JSON.
async function connectOpencode<C extends Pick<RosterClient, 'listProjects'>>({
  ensureServer,
  serverFile,
  createClient,
  backends,
  members,
  error,
  setExitCode,
}: {
  ensureServer: EnsureServer
  serverFile: string
  createClient: (url: string) => C
  backends: Backends
  members: RosterMember[]
  error: Say
  setExitCode: (code: number) => void
}): Promise<{ opencode: { client: C; server: ServerRef; projects: Project[] } | null } | null> {
  const r = await ensureServer(loadServer(serverFile) ?? DEFAULT_SERVER)
  if (r.ok) {
    const client = createClient(`http://${r.server.host}:${r.server.port}`)
    return { opencode: { client, server: r.server, projects: await opencodeDirectories(client, members) } }
  }
  const reason = r.reason ?? 'opencode server unreachable'
  const others = Object.keys(backends)
  if (others.length === 0) {
    error(reason)
    setExitCode(1)
    return null
  }
  const why = r.reason === OPENCODE_MISSING ? 'is not installed' : `is unavailable (${reason})`
  error(`fleetview: opencode ${why}; showing ${others.join(' and ')} sessions only`)
  return { opencode: null }
}

// Every directory the opencode side of a command lists: opencode's projects and their sandboxes, plus
// the worktree of each opencode roster member. #225: opencode 1.x files a directory with no
// repository identity yet (a `git init` with no commits) under its one `global` project, whose
// single `worktree` names only one such directory, so a session in any other was on the roster yet
// absent from `ls --all` and unknown to `rm`. GET /session?directory= answers for the directory
// itself, so listing the member's worktree finds it. claude/copilot members are left out: their
// worktrees hold no opencode session, and asking opencode about a directory makes it set one up.
async function opencodeDirectories(client: Pick<RosterClient, 'listProjects'>, members: RosterMember[]) {
  const rows: Project[] = members
    .filter((m) => typeof m.backend !== 'string' || m.backend === DEFAULT_BACKEND)
    .map((m) => ({ id: `roster:${m.worktree}`, worktree: m.worktree }))
  return allProjectDirectories([...((await client.listProjects()) ?? []), ...rows])
}

// Where claude and copilot are asked for sessions. Both adapters are asked by directory (Claude Code
// files transcripts by cwd, copilot records the cwd of each session), so this is the set fleetview
// already knows: opencode's project directories, the roster's worktrees, and the directory the
// command runs in (or --cwd).
// ponytail: no crawl of ~/.claude/projects or ~/.copilot/session-state, so a session in a directory
// none of these name is not listed; add a crawl if that gap turns out to matter.
const processDirs = (projects: Project[], rosterWorktrees: string[], cwd: string | undefined) => [
  ...new Set([...projects.map((p) => p.worktree), ...rosterWorktrees, cwd ?? process.cwd()]),
]

const rosterMembers = (load: () => { sessions: RosterMember[] }) => {
  try {
    return load().sessions
  } catch {
    return [] // a corrupt roster narrows discovery; it is not a reason to fail the command
  }
}

// The seeding that gives an opencode session its state: the listing, then per directory the same
// statuses-then-pending seedDirectory the roster runs (#54: without the pending round `ls`/`--json`
// reported a permission-blocked session as `working` with no `waitingFor`).
async function seedOpencode(
  store: SessionStore,
  client: Pick<RosterClient, 'listSessions' | 'sessionStatus' | 'statusSnapshot' | 'listPermissions' | 'listQuestions'>,
  projects: Project[],
  seen: SeenMap,
) {
  // Concurrent, because these are independent HTTP calls against one server and `ls` is something
  // people wait on — serially it took the sum of every project's round trip.
  const lists = await Promise.all(projects.map((p) => client.listSessions(p.worktree).catch(() => null)))
  lists.forEach((sessions, i) => sessions && store.setSessions(projects[i].worktree, sessions, seen))
  // On 2.x one server-wide active map answers every project, cut with the listings just made (#186).
  const statusOf = (await client.statusSnapshot?.().catch(() => null)) ?? undefined
  const mark = store.seedMark()
  await Promise.all(projects.map((p, i) => seedDirectory(store, client, p.worktree, { mark, statusOf, listed: lists[i] ?? undefined })))
}

// The roster's discovery for a process-backed backend (use-discovery's streamBackendIn), run
// once: one pass of the adapter's events() per directory for run state, then its listing for titles
// and times. Both adapters read every session synchronously when subscribed (claude's poll loop does its
// first pass before it first sleeps, copilot ticks once up front), so stopping straight away keeps
// exactly that pass. The listing goes in first and again after, for the reasons use-discovery's
// streamBackendIn gives.
async function seedProcessBackends(store: SessionStore, backends: Backends, dirs: string[], seen: SeenMap) {
  await Promise.all(
    Object.entries(backends).map(async ([name, backend]) => {
      try {
        const byDir = await backend.listSessionsIn(dirs).catch(() => new Map<string, ListedSession[]>())
        const apply = () => dirs.forEach((dir) => applyProcessListing(store, name, dir, backend.normaliseSessions(byDir.get(dir)), seen))
        apply()
        await Promise.all(
          dirs.map((dir) => {
            const sub = streamProcessBackend(store, name, backend, dir)
            sub.stop()
            return sub.done
          }),
        )
        apply()
      } catch {
        // A CLI that isn't installed, or a state directory that doesn't exist: no sessions here.
      }
    }),
  )
}

// Every session `ls`, `--json` and `status` report on: connect, seed a store the way the roster does,
// and keep what is under --cwd. Null when connectOpencode has already said why not.
async function loadFleet({
  members,
  cwd: rawCwd,
  backends,
  loadSeenImpl,
  seenFile,
  ...conn
}: {
  ensureServer: EnsureServer
  serverFile: string
  createClient(url: string): Pick<RosterClient, 'listProjects' | 'listSessions' | 'sessionStatus' | 'statusSnapshot' | 'listPermissions' | 'listQuestions'>
  backends: Backends
  members: RosterMember[]
  cwd: string | undefined
  loadSeenImpl(file: string): SeenMap
  seenFile(): string
  error(message: string): void
  setExitCode(code: number): void
}) {
  const connected = await connectOpencode({ ...conn, backends, members })
  if (!connected) return null
  // #107: resolved like the roster and `bg` do, so --cwd is matched against absolute project paths.
  const cwd = rawCwd === undefined ? undefined : resolve(rawCwd)
  const projects = connected.opencode?.projects ?? []
  const parents = sandboxParents(projects)
  const store = createStore()
  const seen = loadSeenImpl(seenFile())
  if (connected.opencode) await seedOpencode(store, connected.opencode.client, projects, seen)
  await seedProcessBackends(store, backends, processDirs(projects, members.map((m) => m.worktree), cwd), seen)
  const groups = store
    .byProject()
    .map((group) => ({ ...group, repo: displayProject(parents, group.projectKey) }))
    .filter(({ repo, projectKey }) => underCwd(repo, cwd) || underCwd(projectKey, cwd))
  return { store, groups }
}

// `fleetview --json` / `fleetview ls`: what is running, without opening anything.
// Takes its collaborators the same way `runBg` does, so the listing can be driven end to end in a
// test without a server — the seeding rounds are where `ls` decides a session's state, and
// asserting on the printed rows is the only way to know they all ran.
export async function listSessions(
  { all, json, cwd }: ParsedArgs,
  ensureServer: EnsureServer,
  serverFile: string,
  {
    createClient = newClient,
    loadSeenImpl = loadSeen,
    seenFile = defaultSeenFile,
    loadRosterImpl = loadRoster,
    rosterFile = defaultRosterFile,
    backends = {},
    log = console.log,
    error = console.error,
    setExitCode = setProcessExitCode,
  }: ListSessionsDeps = {},
) {
  // #32: the roster is what remembers the dispatch prompt behind a session the server never named (a
  // `! cmd` job never takes a model turn, so opencode's rename never fires and the row reads "New
  // session - <timestamp>"). Read before connecting: its worktrees are also directories to list (#225).
  const members = rosterMembers(() => loadRosterImpl(rosterFile()))
  const fleet = await loadFleet({ ensureServer, serverFile, createClient, backends, members, cwd, loadSeenImpl, seenFile, error, setExitCode })
  if (!fleet) return
  const byKey = new Map(members.map((m) => [`${m.worktree}:${m.id}`, m]))
  const rows = fleet.groups.flatMap(({ repo, projectKey, sessions }) =>
    sessions.map((session) =>
      sessionJson(
        {
          ...session,
          title: memberTitle(session.title, byKey.get(`${projectKey}:${session.id}`)) || session.id,
          // #253: the request `answer --request` names, so a script can tie its reply to it.
          permission: fleet.store.pendingFor(projectKey, session.id)[0],
        },
        { repo, worktree: projectKey },
      ),
    ),
  )
  rows.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const visible = filterForList(rows, { all })
  // JSON.stringify leaves DEL and C1 bytes raw, and some terminals act on those.
  if (json) return log(JSON.stringify(visible, null, 2).replace(/[\x7f-\x9f]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`))
  if (visible.length === 0) return log(all ? 'no sessions' : 'nothing running — fleetview ls --all to include finished sessions')
  for (const row of visible) log(formatRow(row))
}

// `fleetview status`: the header's counts line, once, for a shell prompt or tmux status-right.
// Exits 0 when something awaits input and 1 when nothing does — grep's convention, so
// `fleetview status && notify-send "fleet needs you"` reads the way it looks.
export async function runStatus(
  args: ParsedArgs,
  {
    ensureServer,
    serverFile,
    createClient = newClient,
    loadSeenImpl = loadSeen,
    seenFile = defaultSeenFile,
    backends = {},
    rosterFile = defaultRosterFile(),
    log = console.log,
    error = console.error,
    setExitCode = setProcessExitCode,
  }: RunStatusDeps,
) {
  const members = rosterMembers(() => loadRoster(rosterFile))
  const fleet = await loadFleet({ ensureServer, serverFile, createClient, backends, members, cwd: args.cwd, loadSeenImpl, seenFile, error, setExitCode })
  if (!fleet) return
  const sessions = fleet.groups.flatMap((group) => group.sessions)
  log(summarise(sessions))
  setExitCode(sessions.some((s) => s.status === 'waiting' && Boolean(s.pendingRequest)) ? 0 : 1)
}

// The shell commands that take an id (attach, logs, stop, rm) share this: find the session across
// every backend — exactly, or by prefix, because ids are long and nobody retypes one in full — and
// hand back where it lives. Exits with a message rather than a stack when the id matches nothing,
// or more than one thing, because these are things people type by hand from a listing.
async function findSession<C extends Pick<RosterClient, 'listProjects' | 'listSessions'>>(
  id: string | undefined,
  deps: { ensureServer: EnsureServer; serverFile: string; createClient: (url: string) => C; backends: Backends; rosterFile: string; cwd?: string; error: Say; setExitCode: (code: number) => void },
) {
  const { backends, error, setExitCode } = deps
  // #33: said before anything is spawned or asked — a degenerate id is a usage mistake, and
  // starting a server to tell the user their shell variable was unset helps nobody.
  const problem = sessionIdProblem(id)
  if (problem) {
    error(`fleetview: ${problem}`)
    setExitCode(1)
    return null
  }
  const want = id!
  const members = rosterMembers(() => loadRoster(deps.rosterFile))
  const conn = await connectOpencode({ ...deps, members })
  if (!conn) return null
  const projects = conn.opencode?.projects ?? []
  const matches: { backend: string; id: string; worktree: string }[] = []
  if (conn.opencode) {
    for (const m of await matchSessions(conn.opencode.client, projects, want)) matches.push({ backend: DEFAULT_BACKEND, id: m.session.id, worktree: m.worktree })
  }
  if (Object.keys(backends).length) {
    const dirs = processDirs(projects, members.map((m) => m.worktree), deps.cwd)
    await Promise.all(
      Object.entries(backends).map(async ([name, backend]) => {
        const byDir = await backend.listSessionsIn(dirs, want).catch(() => new Map<string, ListedSession[]>())
        for (const [dir, list] of byDir) for (const s of list) if (s.id.startsWith(want)) matches.push({ backend: name, id: s.id, worktree: dir })
      }),
    )
  }
  // A whole id the user typed is never ambiguous, even when it happens to also prefix a longer one.
  const exact = matches.filter((m) => m.id === want)
  const hits = exact.length === 1 ? exact : matches
  if (hits.length === 0) {
    error(`no session matching ${want}`)
    setExitCode(1)
    return null
  }
  if (hits.length > 1) {
    // Listed, not resolved: the caller is about to attach to, stop, or delete one of these, and
    // guessing which is exactly the failure this replaces.
    // Ids and paths are server-supplied and this goes to the terminal.
    const line = (m: (typeof hits)[number]) => stripControl(`  ${m.id}  ${m.worktree}${m.backend === DEFAULT_BACKEND ? '' : `  (${m.backend})`}`)
    error([`${want} matches ${hits.length} sessions — use more of the id:`, ...hits.map(line)].join('\n'))
    setExitCode(1)
    return null
  }
  const hit = hits[0]
  return {
    ...hit,
    repo: displayProject(sandboxParents(projects), hit.worktree),
    // Set only for an opencode hit, which is what tells the callers which family they are acting on.
    opencode: hit.backend === DEFAULT_BACKEND && conn.opencode ? { client: conn.opencode.client, server: conn.opencode.server } : null,
  }
}

// C: the client methods a command calls, so a test fake need only carry those.
type SessionCommandDeps<C = RosterClient> = {
  ensureServer: EnsureServer
  serverFile: string
  createClient?(url: string): C
  backends?: Backends
  rosterFile?: string
  spawnSyncImpl?: typeof spawnSync
  seenFile?(): string
  loadSeenImpl?(file: string): SeenMap
  saveSeenImpl?(file: string, map: SeenMap): void
  log?(message: string): void
  error?(message: string): void
  setExitCode?(code: number): void
}

const withDefaults = <C extends Pick<RosterClient, 'listProjects' | 'listSessions'> = RosterClient>({
  // The real client has every method, so it stands in for whichever subset C names.
  createClient = newClient as unknown as (url: string) => C,
  backends = {},
  rosterFile = defaultRosterFile(),
  spawnSyncImpl = spawnSync,
  seenFile = defaultSeenFile,
  loadSeenImpl = loadSeen,
  saveSeenImpl = saveSeen,
  log = console.log,
  error = console.error,
  setExitCode = setProcessExitCode,
  ...rest
}: SessionCommandDeps<C>) => ({ ...rest, createClient,backends, rosterFile, spawnSyncImpl, seenFile, loadSeenImpl, saveSeenImpl, log, error, setExitCode })

// The adapter that owns a found session: opencode's is built from the connection that found it.
const adapterFor = (found: { backend: string; opencode: { client: RosterClient; server: ServerRef } | null }, backends: Backends) =>
  found.opencode ? createOpencodeBackend(found.opencode) : backends[found.backend]

// `fleetview attach <id>`: straight handover. No roster to suspend, so this is the plain form of
// what `→` does.
export async function runAttach(args: ParsedArgs, deps: SessionCommandDeps) {
  const d = withDefaults(deps)
  const found = await findSession(args.id, { ...d, cwd: args.cwd })
  if (!found) return
  let spelled: AttachSpec
  try {
    spelled = adapterFor(found, d.backends).attach({ id: found.id, directory: found.worktree })
  } catch (e) {
    // STILL_WORKING: the headless run is alive, and a second --resume would be a second writer.
    d.error(`couldn't attach ${found.id}: ${e instanceof Error ? e.message : String(e)}`)
    d.setExitCode(1)
    return
  }
  const [command, ...argv] = spelled.argv
  // cwd is the session's worktree: a process-backed resume (`claude --resume <id>`) is cwd-scoped
  // and fails "No conversation found" from fleetview's own directory. Harmless for opencode, which
  // carries the directory in its argv. The env is the backend's (#261): only opencode's attach gets
  // the server password (it authenticates with it).
  const result = d.spawnSyncImpl(command, argv, { stdio: 'inherit', cwd: found.worktree, env: spelled.env })
  if (result.error) {
    d.error(`couldn't launch ${found.backend}: ${result.error.message}`)
    d.setExitCode(1)
    return
  }
  // #179: the child's failure is the command's failure (opencode attach exits 1 on a bad --dir).
  // It has already said why on the inherited stderr; a signal-killed child has said nothing.
  if (result.signal) {
    d.error(`${found.backend} attach was killed by ${result.signal}`)
    d.setExitCode(1)
  }
  else if (typeof result.status === 'number' && result.status !== 0) d.setExitCode(result.status)
}

// `fleetview logs <id> [--all]`: a session's recent output, printed once.
export async function runLogs(args: ParsedArgs, deps: SessionCommandDeps) {
  const d = withDefaults(deps)
  const found = await findSession(args.id, { ...d, cwd: args.cwd })
  if (!found) return
  // The row's own adapter (#233): opencode's client, or the claude transcript reader.
  const adapter = adapterFor(found, d.backends)
  if (!adapter?.listMessages) {
    // copilot: its transcript is not something fleetview reads, which is also why peek says
    // "attach to read it" for these rows.
    d.error(`${found.backend} sessions have no transcript fleetview can read; fleetview attach ${found.id} to read it`)
    d.setExitCode(1)
    return
  }
  let messages
  try {
    messages = await adapter.listMessages(found.id, found.worktree)
  } catch (e) {
    // #179: an unreadable transcript is not an empty one.
    d.error(`couldn't read messages for ${found.id}: ${stripControl(e instanceof Error ? e.message : String(e))}`)
    d.setExitCode(1)
    return
  }
  // "Print recent output" — the whole transcript of a long session is pages of text nobody asked
  // for, and the first thing in it is usually a prompt the user wrote themselves. --all overrides.
  const recent = args.all ? (messages ?? []) : (messages ?? []).slice(-RECENT_MESSAGES)
  for (const m of recent) {
    const role = m?.info?.role
    // #32: shared with peek — 'text' parts, or a message's tool output when it has no text parts
    // at all, which is exactly the shape of a `! cmd` shell job and the reason its output used to
    // be unreachable from here. messageBody also does the stripControl this printed with: message
    // text goes straight to stdout with no Ink backstop, so an escape in a reply (OSC 52 clipboard
    // write, OSC 0/2 title spoof) would drive the terminal.
    const text = messageBody(m, '')
    if (text.trim()) d.log(`${role === 'user' ? 'you' : found.backend}: ${text}`)
    // #24: a failed turn's only content is `info.error` — without this, `logs` on a session that
    // failed every dispatch printed the user's own prompt and nothing else. errorLabel strips it
    // for the same reason the body above is stripped.
    // A turn the user stopped is not a failure: say so, as peek and the roster do (#21).
    const failure = errorLabel(m?.info?.error)
    if (isAbortError(m?.info?.error)) d.log('stopped')
    else if (failure) d.log(`error: ${failure}`)
  }
}

// `fleetview stop <id>`: abort the running turn, leaving the session in the list.
const STOP_SETTLE_MS = 5000

export async function runStop(args: ParsedArgs, deps: SessionCommandDeps) {
  const d = withDefaults(deps)
  const found = await findSession(args.id, { ...d, cwd: args.cwd })
  if (!found) return
  const reason = (e: unknown) => stripControl(e instanceof Error ? e.message : String(e))
  // #176: read before the abort, like the TUI's ^x. opencode's status map says whether a turn is
  // running; an unreadable map proves nothing, so no stop is recorded (and the output says so). A
  // process backend answers for itself with {aborted:false} below.
  let statusUnread = false
  const wasRunning = found.opencode
    ? await found.opencode.client.sessionStatus(found.worktree).then(
        (statuses) => {
          if (!statuses) statusUnread = true
          return isRunningStatus(statuses?.[found.id]?.type ?? 'idle')
        },
        () => {
          statusUnread = true
          return false
        },
      )
    : true
  let result
  try {
    result = await adapterFor(found, d.backends).abort(found.id, found.worktree)
  } catch (e) {
    d.error(`couldn't stop ${found.id}: ${reason(e)}`)
    d.setExitCode(1)
    return
  }
  // A process backend answers {aborted:false} when nothing of this session's is running (no pid, a
  // pid that is no longer this run, or one that already exited); "stopped" would claim otherwise.
  // The same goes for an opencode session the status map showed idle.
  if ((isRecord(result) && result.aborted === false) || (!wasRunning && !statusUnread)) return d.log(`nothing running to stop on ${found.id}`)
  d.log(`stopped ${found.id}`)
  if (statusUnread) return d.error(`couldn't read ${found.id}'s status before stopping it, so the stop isn't recorded; ls may show it as done`)
  // #176: the server reports an aborted session as plain idle, so `ls` and the roster read it as
  // completed unless the stop is remembered in seen.json, which is what the TUI's ^x does through
  // the store. Under seen.json's lock, which the TUI's merge takes too, so neither drops the other's
  // write; per key the newer `updated` wins there, and this one is stamped ahead.
  if (abortStopped(wasRunning, result)) {
    const file = d.seenFile()
    try {
      withFileLock(file, () => {
        const seen = d.loadSeenImpl(file)
        const k = `${found.worktree}:${found.id}`
        // A persisted stop is retired by any server `time.updated` newer than this, and the interrupted
        // turn writes its abort error (bumping it) after the abort call returns.
        // ponytail: stamped STOP_SETTLE_MS ahead to outlast that bump, so a new run inside that window
        // still reads stopped until it does something more; wait for idle and read time.updated if not.
        d.saveSeenImpl(file, { ...seen, [k]: { ...seen[k], updated: Date.now() + STOP_SETTLE_MS, hasRun: true, stopped: true, ...(found.opencode ? {} : { origin: found.backend }) } })
      })
    } catch (e) {
      d.error(`couldn't record the stop in ${file}, so ls may show ${found.id} as done: ${reason(e)}`)
      d.setExitCode(1)
    }
  }
}

