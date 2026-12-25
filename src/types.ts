// Shared domain shapes that cross module boundaries. opencode's wire payloads are genuinely
// dynamic — the server can add fields between versions — so these describe only the fields fleetview
// actually reads, and stay permissive (index signatures / optional) rather than claiming a closed
// shape. Anything looser than this lives inline with a // TODO(types) note where it is used.
import type { RosterClient } from './backends/opencode/client.ts'

// The one narrowing gate every read of a dynamic payload goes through. `unknown` is the honest type
// for a value the server chose the shape of, and this is what turns one into something a field can
// be named on — the convention the header above describes, in one place rather than re-typed at each
// read site. Arrays satisfy it too, which is what the callers that reach for `.length` rely on.
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

// The status a server refused a request with (request.ts puts it on the error); undefined when it
// never answered, which is the only failure that says a project is offline.
export const httpStatus = (e: unknown): number | undefined => (isRecord(e) && typeof e.status === 'number' ? e.status : undefined)

// "The host answered with something it will settle later." App's `onAction` returns `unknown`
// because what comes back depends on the action: an attach host and an editor host both hand over a
// promise, and a caller that has neither (a test stub, an older embedder) hands back nothing.
export const isThenable = (value: unknown): value is PromiseLike<unknown> => isRecord(value) && typeof value.then === 'function'

// The two field-level companions to `isRecord`: "this key is there and it is the right kind, or it
// is not there at all". Shared rather than re-declared per module, because every reader of a dynamic
// payload in this codebase asks exactly these two questions.
export const asString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
export const asNumber = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined)

// A project row from GET /project. `sandboxes` are the worktree directories opencode made for it.
export type Project = {
  id?: string
  worktree: string
  sandboxes?: string[]
  vcs?: string
  time?: unknown
  [key: string]: unknown
}

// ---------------------------------------------------------------------------
// opencode wire shapes — grounded in opencode's OpenAPI 3.1 spec (GET /doc,
// verified against 1.18.4) and cross-checked against live GET /project,
// /session, /session/status and /session/:id/message payloads. Only the fields
// fleetview actually reads are named; opencode can add more between versions, so
// reads stay defensive rather than claiming a closed shape.
// ---------------------------------------------------------------------------

// One row of a backend's session listing, as session-store's `setSessions` consumes it — the
// vocabulary a normaliser hands over, not a wire shape. Deliberately weaker than `Session` below:
// opencode's listing rows ARE Sessions and flow straight in, but a normalised claude/copilot row
// carries no `directory` (there is no server that scoped it), so requiring one would make every
// process backend lie. Only `id` is named — it is the one field a row cannot be a row without;
// everything else the store reads is narrowed off the index signature at the point it is read,
// which is the same treatment every other payload in this file gets.
export type ListedSession = { id: string; [key: string]: unknown }

// The gate between a raw listing and the rows above: a payload the server chose the shape of, and a
// row that cannot even name itself is not a session anyone could act on.
export const isListedSession = (row: unknown): row is ListedSession => isRecord(row) && typeof row.id === 'string'

// GET /session item (schema: Session). Required per spec: id, slug, projectID,
// directory, title, version, time — fleetview reads the subset below.
export type Session = {
  id: string
  title: string
  directory: string
  parentID?: string
  agent?: string
  time: { created: number; updated: number }
  [key: string]: unknown
}

// GET /session/status value (schema: SessionStatus). Discriminated on `type`;
// fleetview reads only `.type`, so the retry payload is named for documentation
// and the string member covers status kinds opencode may add.
export type OpencodeSessionStatus =
  | { type: 'idle' }
  | { type: 'busy' }
  | { type: 'retry'; attempt: number; message: string; next: number; action?: { reason: string; provider: string; title: string; message: string; label: string; link?: string } }
  | { type: string }

// A message part (schemas: Part / TextPart). Any part may carry `text`; a text
// part always does. Modelled flat rather than as a discriminated union so `.text`
// reads after a `type === 'text'` check without a catch-all member poisoning the
// narrowing of the other members.
export type Part = { type: string; text?: string; messageID?: string; [key: string]: unknown }

// GET /session/:id/message item — the {info, parts} envelope peek renders
// (schemas: Message + Part). fleetview reads info.role and text parts' .text.
// `error` is opencode's error union (NamedError: {name, data}) recorded on the assistant message
// whose turn failed — #24's `{name: 'APIError', data: {message: '…'}}`. Left `unknown`: the union
// has a dozen members and fleetview only ever hands it to errorLabel, which narrows defensively.
export type MessageInfo = { id?: string; role?: string; error?: unknown }
export type OpencodeMessage = { info?: MessageInfo; parts?: Part[] }

// permission.asked payload (schema: EventPermissionAsked.properties).
export type PermissionAsked = {
  id: string
  sessionID: string
  permission: string
  patterns?: string[]
  metadata?: Record<string, unknown>
  always?: string[]
  tool?: { messageID: string; callID: string }
}

// question.asked payload (schema: EventQuestionAsked.properties) and its parts
// (schemas: QuestionInfo, QuestionOption).
export type QuestionOption = { label: string; description: string }
export type QuestionInfo = { question: string; header: string; options: QuestionOption[]; multiple?: boolean; custom?: boolean }
export type QuestionAsked = {
  id: string
  sessionID: string
  questions: QuestionInfo[]
  tool?: unknown
}

// fleetview stamps every pending permission/question entry with these on the way
// into the store; opencode never sends them, so they are optional on the wire.
export type PendingMeta = { __seq?: number; __askedAt?: number }

// POST/GET /experimental/worktree item (schema: Worktree).
export type Worktree = { name: string; directory: string; branch?: string }

// What a backend says about a shell command it took. `running`: still going, and it ends if its
// connection closes (opencode 1.x); settles with the command. `unanswered`: the server owns the
// command (2.x) but hadn't answered in time, so running is an assumption.
export type ShellRun = { running?: Promise<unknown>; unanswered?: boolean }

// The 11 SSE bus events the session store handles, as a discriminated union
// keyed on `type`. Each `properties` names only the fields the handler reads.
// Other event types ride the same stream and the handler ignores them, so the
// transport casts each parsed frame to this union at the boundary (event-mux).
export type OpencodeEvent =
  | { type: 'session.status'; properties: { sessionID: string; status?: OpencodeSessionStatus } }
  | { type: 'session.updated'; properties: { info: { id: string; title?: string; time?: { updated?: number } } } }
  | { type: 'session.deleted'; properties: { info: { id: string } } }
  | { type: 'session.error'; properties: { sessionID?: string; error?: unknown } }
  | { type: 'message.updated'; properties: { sessionID: string; info?: MessageInfo } }
  | { type: 'message.part.updated'; properties: { sessionID: string; part?: Part } }
  // 1.x only, and only `watch` reads it: a part's growth between its first and last `updated`.
  | { type: 'message.part.delta'; properties: { sessionID: string; partID: string; field: string; delta: string } }
  | { type: 'permission.asked'; properties: PermissionAsked & PendingMeta }
  | { type: 'permission.replied'; properties: { sessionID: string; requestID: string; reply?: 'once' | 'always' | 'reject' } }
  | { type: 'question.asked'; properties: QuestionAsked & PendingMeta }
  // id? is retained deliberately: opencode's reply/reject event schema was unverified, so fleetview
  // tolerates an `id` in place of `requestID` (see the `?? p.id` fallback and its test). Keep it
  // even though 1.18.4's OpenAPI omits it — it is a hedge, not a mistake.
  | { type: 'question.replied'; properties: { sessionID: string; requestID: string; id?: string; answers?: unknown[] } }
  | { type: 'question.rejected'; properties: { sessionID: string; requestID: string; id?: string } }

// A pull request as `gh pr list --json` returns it. Only the fields the badge/colour logic reads are
// named; the rest of gh's JSON rides along untyped.
export type PullRequest = {
  number: number // gh always returns it, and the #N badge cannot render without it
  url?: string
  state?: string
  isDraft?: boolean
  headRefName?: string
  statusCheckRollup?: unknown
  reviewDecision?: string
  [key: string]: unknown
}

export type PrStatus = 'merged' | 'closed' | 'draft' | 'failing' | 'pending' | 'passing'

// The provider/model pair `--model` and `/model` set, as cli-args' parseModel mints it. Both halves
// are required here — a half-parsed pair is rejected at the flag, and what survives is complete.
export type ModelPair = { providerID: string; id: string }

// What `attach` needs off a row: the identity to hand the host, plus the two fields the ghost guard
// reads before it hands anything over. Deliberately not a whole roster row — the dispatch paths
// attach to a session created moments ago, which has no status, snippet or age yet.
export type AttachTarget = { id: string; projectKey: string; backend?: string; ghost?: boolean; title?: string }

// What the roster asks its host to do. App never touches a terminal itself — it raises one of these
// and the host (cli.ts's rosterLoop, or a test's stub) answers — so this union is the whole contract
// between the two, and the reason `onAction` is one function rather than four props.
export type AttachSibling = { id: string; projectKey: string; backend?: string }
export type AppAction =
  // Attach to a session in this terminal. `siblings` is what Alt+1..9 switches between, in the
  // order they are drawn.
  | { type: 'enter'; sessionId: string; worktree: string; backend?: string; siblings: AttachSibling[] }
  // Open the dispatch prompt in $VISUAL/$EDITOR and hand back whatever was saved.
  | { type: 'edit'; text: string }
  | { type: 'quit' }
  // The server moved to another port; the host remounts on it rather than doing live surgery.
  | { type: 'reconnect' }

// What the host reports back when an attachment ends. Every field is optional because every one of
// them is news the host may not have: a plain exit reports nothing, a detach names the session that
// was left running, and a failure to launch carries only a message.
export type AttachOutcome = {
  detached?: boolean
  sessionId?: string
  worktree?: string
  backend?: string
  message?: string
}

// The per-worktree live-state seed the discovery controller exposes, and which the peek failure
// paths reconcile through. Named here rather than in use-discovery because App hands it on and
// use-peek calls it — three modules, so the shape belongs to none of them.
// Several directories' statuses off one server-wide answer (2.x's active map): each call cuts it to
// one directory, using `listed` as that directory's sessions when the caller already has a listing.
export type StatusSnapshot = (directory: string, listed?: ListedSession[]) => Promise<Record<string, OpencodeSessionStatus> | null>
// `shared`: a poll tick's one status answer for every worktree (2.x's server-wide active map), with
// the watermark taken before it was fetched, which every seed on that answer must use.
export type SeedOptions = {
  pending?: boolean
  additive?: boolean
  closeRuns?: boolean
  relist?: boolean
  shared?: { mark: number; statusOf: StatusSnapshot }
}
// Reported per list, not as one flag: a peek path that only cares whether `/question` succeeded must
// not read a `/session/status` timeout as its own failure.
export type SeedOutcome = { permissions: boolean; questions: boolean }
export type SeedChain = (worktree: string, options?: SeedOptions) => Promise<SeedOutcome>
// Starts streaming a worktree that nothing was watching yet — the project a dispatch just created.
export type StreamProject = (worktree: string) => Promise<void>

// A parsed SGR mouse event (see ui/mouse.ts).
export type MouseEvent = {
  button: number
  x: number
  y: number
  kind: 'wheel-up' | 'wheel-down' | 'press' | 'release'
}

// The pointer fleetview persists to server.json and reads back to reach the opencode server.
export type ServerRef = {
  host: string
  port: number
  pid?: number | null
  // Only set for a server fleetview spawned itself and generated a password for (M11): the server
  // is detached, so the next run needs the credential to reach it. Never a user-set
  // OPENCODE_SERVER_PASSWORD — that one is not copied to disk.
  password?: string
  // #213: 2 when fleetview spawned it from an opencode 2.x binary. Such a server never wants a
  // credential on 1.x's /project, so probeServer does not offer one there (only the pid-checked
  // /api/info gets it).
  api?: 2
}

// What a backend can actually do, so the UI can degrade honestly instead of offering a key that
// silently does nothing. Every flag is required — a new backend has to state its answer rather than
// inherit opencode's by omission. Fork, a readable transcript, shell and answering are optional
// Backend methods instead of flags (#187, #261).
export type BackendCapabilities = {
  rename: boolean
  delete: boolean // the CLI can remove a stored session; false means ^x^x can only stop, not delete
  // #322: the server-style surface, declared rather than inferred from the name `opencode`.
  // A failed peek reply is saved and re-sent later through this adapter's own prompt() instead of
  // reported as refused.
  savedReplies: boolean
  // This adapter exposes an opencode-compatible server client (Backend.serverClient), and dispatch
  // takes the server route through it (createSession, server worktrees, `!` shell jobs) rather than
  // the process route (backend.dispatch, local `git worktree add`).
  serverDispatch: boolean
}

// How to hand the terminal to a session (#261). `env` is the child's whole environment: opencode's
// attach authenticates with the server password, a process-backed resume must not inherit it.
// `survivesDetach`: the session keeps running when the attached client goes away (opencode's lives
// on the server), so a detach mid-turn loses nothing and a clean exit counts as backgrounding.
export type AttachSpec = {
  argv: string[]
  env: NodeJS.ProcessEnv
  survivesDetach: boolean
}

// Where a session lives. `directory` is the project/worktree every opencode call is scoped by
// (`?directory=`), and the cwd a process-backed CLI would be resumed in — both backend families
// need it alongside the id, so it travels with the id rather than being passed separately.
export type SessionRef = {
  id: string
  directory: string
}

// What a backend reports while a session runs. The events themselves stay `unknown`: opencode's are
// its SSE payloads, a process-backed backend's are lines of its own stream-json, and only that
// backend's normalisation knows the difference.
export type BackendEventHandlers = {
  onEvent: (directory: string, event: unknown) => void
  onOffline?: (directory: string) => void
  onOnline?: (directory: string) => void
}

export type EventSubscription = {
  done: Promise<void>
  stop: () => void
}

// `directory` is required on every method below, even though opencode's own client defaults it to
// the server's idea of the current project. Every fleetview call site already knows which project
// row it is acting on, and a process-backed backend has no server to fall back on — so the one
// place the default could be used is the one place it would be wrong.
//
// One backend adapter = one agent CLI fleetview can drive. Three implementations exist today
// (src/backends/opencode, src/backends/claude, src/backends/copilot); each lands as a file rather
// than as branches through the roster.
//
// Deliberately narrow: only what every backend family can plausibly do, plus optional methods for
// what only some can. opencode's server-only surface (worktrees, permissions, providers,
// agent/command lists) stays on OpencodeClient, because promoting it here would mean inventing a
// no-op for it on CLIs that have no equivalent.
// Return types stay deliberately weak, for the same reason the wire types above stay permissive —
// each backend's payloads are its own shape, and the roster reads them through per-backend
// normalisation, not through this type. The verbs whose result nothing reads say exactly that by
// returning `unknown`. The one result that IS read is a listing (ProcessBackend), and it returns
// `ListedSession[]` rather than `unknown`: every adapter already knows its own rows, and
// `normaliseSessions` is the seam where they become the store's vocabulary.
export type Backend = {
  readonly name: string
  readonly capabilities: BackendCapabilities
  prompt(id: string, text: string, directory: string): Promise<unknown>
  // argv, command included — `opencode attach …` and `claude --resume …` don't share a program, so
  // handing back only the arguments would leave the caller deciding what to run.
  attach(session: SessionRef): AttachSpec
  abort(id: string, directory: string): Promise<unknown>
  rename(id: string, title: string, directory: string): Promise<unknown>
  delete(id: string, directory: string): Promise<unknown>
  // Optional surface: absent means the backend can't, and the UI says so (#187). Reached through the
  // row's own adapter (backendFor), never a raw opencode client, so a session id only ever goes to
  // the backend that owns it.
  fork?(id: string, directory: string): Promise<{ id: string }>
  listMessages?(id: string, directory: string): Promise<OpencodeMessage[]>
  shell?(id: string, command: string, directory: string): Promise<ShellRun>
  // Answering a pending permission or question, by the backend's own request id. Absent means the
  // backend has no channel to deliver an answer on (a headless run's denials are after the fact).
  respondPermission?(requestID: string, reply: 'once' | 'always' | 'reject', directory: string): Promise<unknown>
  respondQuestion?(requestID: string, answers: unknown, directory: string): Promise<unknown>
  // The backend's own listing of a project, which already knows a fork it just made, so /fork
  // relists through it. Absent: the fork is tagged with its backend and left to that backend's
  // periodic listing.
  listServerSessions?(directory: string): Promise<ListedSession[]>
  // Present only when capabilities.serverDispatch is set: the client the server dispatch route uses.
  serverClient?: RosterClient
}

// The process-backed family (claude, copilot): no server, so the roster lists, dispatches and
// streams through the adapter itself. opencode does all of that over its own client and event
// stream, which is why these are not on Backend (#187): an adapter member nothing calls in
// production is one that drifts.
export type ProcessBackend = Omit<Backend, 'abort'> & {
  // Signals the run once. `aborted: false` means it was not there to signal; when a process may be it
  // but can't be told for sure, or refuses the signal, this throws. `left` answers, each time it is
  // asked, which of the run's processes still exist: a signal sent is not a run that has exited.
  abort(id: string, directory: string): Promise<{ aborted: boolean; left?: () => number[] }>
  // idPrefix: only sessions whose id starts with it. A hint for a backend that can skip reading the
  // rest (#235); callers still match ids themselves, so a backend may ignore it.
  listSessions(directory: string, idPrefix?: string): Promise<ListedSession[]>
  // Many directories from one scan, keyed by the directory as passed. For a backend whose state is
  // machine-wide (copilot), so the roster's tick reads it once rather than once per directory (#252).
  // Absent: the caller lists each directory.
  listSessionsIn?(directories: string[]): Promise<Map<string, ListedSession[]>>
  // create-then-prompt as one call: no backend exposes a session that exists but was never asked
  // anything, and splitting it would leave every caller repeating the two-step.
  dispatch(input: { prompt: string; directory: string; agent?: string; model?: string }): Promise<SessionRef>
  // Long-lived subscription, not a one-shot read: `stop` is what unmounting has to call, and `done`
  // is how a caller waits for the reader to actually finish. Backends without a real event stream
  // satisfy this by polling and calling onEvent themselves.
  events(target: { directory: string }, handlers: BackendEventHandlers): EventSubscription
  // Normalisation is part of the contract (H3), not a string-keyed chain beside it: each adapter
  // states how its listings and events become the store's vocabulary (backends/normalise.ts is the
  // vocabulary's home and documents the rules). opencode needs none — its payloads ARE the
  // vocabulary — and a new backend cannot silently pass its wire format through unnormalised.
  normaliseSessions(rows: ListedSession[] | null | undefined): ListedSession[]
  // A fresh normaliser per events() subscription: it folds per-session state across events, and two
  // directories' runs must never share that fold.
  createNormaliser(): (event: unknown) => OpencodeEvent[]
}
