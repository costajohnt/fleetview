import { resolve } from 'node:path'
import { stripControl, stripInvisible } from './text-utils.ts'
import { permissionLabel } from './session-store.ts'

// Agent view has a shell surface next to the view itself — `claude agents --cwd/--json`, and
// `attach`, `logs`, `stop`, `rm` as subcommands. fleetview took no arguments at all, which made the
// dispatch target unpredictable (it fell back to wherever you happened to be) and left no way to
// ask what is running without opening the UI.
//
// Pure: parsing is separated from doing so the grammar can be tested without a server, a terminal,
// or a process to kill.

export const USAGE = `fleetview: one roster for opencode, claude and copilot sessions

  fleetview                      open the roster
    --model <provider/model>     default model for every session dispatched this run
    --agent <name>               default subagent for an unprefixed dispatch
    --backend <name>             agent CLI to dispatch on: opencode, claude, copilot
                                 (default opencode, or $FLEETVIEW_BACKEND)
  fleetview --cwd <path>         open it as if started in <path>: a bare dispatch
                                 prefers it and @repo offers the repos inside it

  ls/--json/status/add/attach/logs/stop/rm act on every backend's sessions,
  and still work for claude and copilot when opencode is missing. answer/
  watch/bg act on opencode sessions only.

  fleetview --json [--all]       print sessions as JSON instead of opening the roster
  fleetview ls [--all]           the same list, one line per session
                                 (with --cwd: only sessions under that path)
  fleetview attach <id>          attach to a session in this terminal
  fleetview logs <id> [--all]    print a session's recent output (--all for everything)
  fleetview add <id>             add an existing session to the roster
  fleetview answer <id> <reply>  answer a waiting session: y, a, d, an option number, or text
    --request <request-id>       only answer if that permission is the oldest pending
  fleetview watch <id>           stream a session's output until it finishes
  fleetview status               one line of counts; exits 0 when something awaits input
  fleetview stop <id>            stop a session, leaving it in the list
  fleetview rm <id>              delete a session (keeps a worktree with uncommitted or unpushed work)
  fleetview bg "<prompt>"        dispatch a background session without opening the roster
    --cwd <path>                 dispatch in <path> instead of the current directory
    --name <title>               name the session instead of waiting for opencode's title
    --agent <name>               run as that subagent
    --model <provider/model>     override the model for this dispatch
    --exec                       treat the prompt as a shell command (a ! job)
  fleetview setup                make ← on an empty opencode prompt return to the roster
                                 (adds "left" to app_exit in opencode's config); --undo removes it
  fleetview server status        the opencode server fleetview talks to: host, port, pid, health
  fleetview server stop          stop that server (all sessions stop streaming until restart)
  fleetview --version            print the version (-v)
  fleetview --help               this text

  Environment: FLEETVIEW_BACKEND, FLEETVIEW_DEFAULT_PROJECT, FLEETVIEW_NO_ISOLATE,
  OPENCODE_SERVER_PASSWORD and more, all listed in the reference:
  https://github.com/costajohnt/fleetview/blob/main/docs/reference.md`

const SUBCOMMANDS = new Set(['attach', 'logs', 'stop', 'rm', 'ls', 'server', 'bg', 'add', 'answer', 'watch', 'status', 'setup'])

export type ParsedArgs = {
  command: string
  all?: boolean
  json?: boolean
  cwd?: string
  id?: string
  prompt?: string
  reply?: string
  serverAction?: string
  name?: string
  agent?: string
  model?: string
  backend?: string
  exec?: boolean
  undo?: boolean
  request?: string
}
export type ParseResult = ParsedArgs | { error: string }

// #107: every path `--cwd` is compared against — opencode's project directories, the roster's
// worktrees — is absolute, so a relative `--cwd .` or `--cwd ../sibling` matched nothing at all.
// Resolved once, between parsing and doing, so listSessions, rosterLoop and runBg all see the same
// absolute path. `base` is a parameter rather than a process.cwd() call inside so this stays as
// testable as the parser above it.
export const resolveCwd = (args: ParsedArgs, base: string = process.cwd()): ParsedArgs =>
  args.cwd === undefined ? args : { ...args, cwd: resolve(base, args.cwd) }

// Returns {command, id?, cwd?, all?, json?} or {error}. `command` is 'ui' when there is nothing to
// do but open the roster, which is still the common case.
export function parseArgs(argv: string[] = []): ParseResult {
  const out: ParsedArgs = { command: 'ui', all: false, json: false }
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return { command: 'help' }
    if (arg === '--version' || arg === '-v') return { command: 'version' }
    if (arg === '--json') {
      out.json = true
      continue
    }
    if (arg === '--all') {
      out.all = true
      continue
    }
    if (arg === '--cwd') {
      const value = argv[++i]
      if (!value) return { error: '--cwd needs a path' }
      out.cwd = value
      continue
    }
    if (arg.startsWith('--cwd=')) {
      const value = arg.slice('--cwd='.length)
      if (!value) return { error: '--cwd needs a path' }
      out.cwd = value
      continue
    }
    // --backend rides the same value-taking branch as --model/--agent rather than getting a case of
    // its own; the name itself is validated where the backends exist (cli.ts), exactly as --model's
    // provider/model split is, so this stays a parser and not a registry.
    if (arg === '--name' || arg === '--agent' || arg === '--model' || arg === '--backend' || arg === '--request') {
      const value = argv[++i]
      if (!value) return { error: `${arg} needs a value` }
      ;(out as Record<string, unknown>)[arg.slice(2)] = value
      continue
    }
    if (arg === '--exec') {
      out.exec = true
      continue
    }
    if (arg === '--undo') {
      out.undo = true
      continue
    }
    if (arg.startsWith('-')) return { error: `unknown option: ${arg}` }
    rest.push(arg)
  }

  // #112.1: the value flags below are parsed for every command but only a few commands act on any
  // given one — `fleetview ls --exec` used to parse clean and silently drop the flag. A flag a
  // command ignores is a usage mistake, so it errors like an unknown option rather than vanishing.
  // Only these six are command-scoped; --all/--cwd/--json are handled inline above and are broadly
  // meaningful.
  const ALLOWED_FLAGS: Record<string, Set<string>> = {
    ui: new Set(['model', 'agent', 'backend']),
    // `backend` reaches runBg so a non-opencode value gets its explanation (bg dispatches via
    // opencode only) instead of a bare "not valid", and `--backend opencode` stays a no-op.
    bg: new Set(['name', 'agent', 'model', 'exec', 'backend']),
    // #253: the permission request the reply is meant for, so a stale y/a refuses.
    answer: new Set(['request']),
  }
  const flagProblem = (command: string): string | null => {
    const allowed = ALLOWED_FLAGS[command] ?? new Set<string>()
    for (const f of ['exec', 'name', 'model', 'agent', 'backend', 'request'] as const) {
      const given = f === 'exec' ? out.exec === true : (out as Record<string, unknown>)[f] !== undefined
      if (given && !allowed.has(f)) return `--${f} is not valid for ${command === 'ui' ? 'the roster' : command}`
    }
    // Unlike the five above, --undo is a bare switch with exactly one command that takes it.
    if (out.undo && command !== 'setup') return `--undo is not valid for ${command === 'ui' ? 'the roster' : command}`
    return null
  }

  if (rest.length === 0) {
    // `--json` on its own is the listing, which is what agent view's `claude agents --json` means.
    if (out.json) out.command = 'ls'
    const problem = flagProblem(out.command)
    if (problem) return { error: problem }
    return out
  }
  const [name, ...args] = rest
  if (!SUBCOMMANDS.has(name)) return { error: `unknown command: ${name}` }
  out.command = name
  const problem = flagProblem(name)
  if (problem) return { error: problem }
  if (name === 'ls') return out
  if (name === 'bg') {
    // The prompt is everything after `bg`, joined — quoting the whole thing is friendlier than
    // demanding one shell-escaped argument, and a prompt with spaces is the only kind there is.
    const prompt = args.join(' ').trim()
    if (!prompt) return { error: 'bg needs a prompt' }
    out.prompt = prompt
    return out
  }
  if (name === 'answer') {
    // <id> then the answer: `y`/`a`/`d` for a permission, a digit for a question option, anything
    // else as typed text. The text half is joined like bg's prompt so a sentence needs no quoting.
    if (args.length === 0) return { error: 'answer needs a session id' }
    const reply = args.slice(1).join(' ').trim()
    if (!reply) return { error: 'answer needs a reply: y, a, d, an option number, or text' }
    out.id = args[0]
    out.reply = reply
    return out
  }
  if (name === 'setup') {
    if (args.length > 0) return { error: 'setup takes no arguments (use --undo to reverse it)' }
    return out
  }
  if (name === 'status') {
    // A summary of everything, like `ls` — no id to take.
    if (args.length > 0) return { error: 'status takes no arguments' }
    return out
  }
  if (name === 'server') {
    // `server` takes an action word, not a session id.
    if (args.length === 0) return { error: 'server needs an action: status or stop' }
    if (args.length > 1 || !['status', 'stop'].includes(args[0])) return { error: 'server takes one action: status or stop' }
    out.serverAction = args[0]
    return out
  }
  // The rest take exactly one session id. Saying which is missing beats a generic usage dump.
  if (args.length === 0) return { error: `${name} needs a session id` }
  if (args.length > 1) return { error: `${name} takes one session id` }
  out.id = args[0]
  return out
}

// #33: `attach`/`logs`/`stop`/`rm` resolve an id by prefix, because ids are long and nobody retypes
// one in full — but an empty string prefixes EVERY session, so `fleetview logs "$id"` with an unset
// variable listed the whole server back as "matches N sessions", and so does any one- or two-letter
// typo, since every id starts `ses_`. Four characters is the shortest thing that can carry a
// character of the random part, so it is the shortest thing worth resolving. Pure and exported so
// the grammar can be tested without a server.
export const MIN_SESSION_ID_CHARS = 4
export const sessionIdProblem = (id: string | undefined | null): string | null => {
  const trimmed = (id ?? '').trim()
  if (!trimmed) return 'needs a session id — got an empty one (an unset shell variable?)'
  if (trimmed.length < MIN_SESSION_ID_CHARS)
    return `session id "${trimmed}" is too short — give at least ${MIN_SESSION_ID_CHARS} characters of it (every id starts "ses_")`
  return null
}

// Parse a `--model provider/model` flag into the shape createSession and the header want, or null
// when it isn't `<provider>/<model>`. Shared by `bg` and the roster launch so the two can't drift.
export const parseModel = (str: string): { providerID: string; id: string } | null => {
  const [providerID, ...rest] = str.split('/')
  const id = rest.join('/')
  return providerID && id ? { providerID, id } : null
}

// A session as the shell should see it. Mirrors the fields agent view's `--json` documents, with
// fleetview's state vocabulary translated to agent view's words so scripts written against one work
// against the other.
const STATE_WORDS: Record<string, string> = {
  running: 'working',
  waiting: 'blocked',
  done: 'done',
  error: 'failed',
  stopped: 'stopped',
  idle: 'idle',
}

// What `sessionJson` reads off a row. Deliberately looser than session-store's `SessionRow`, which
// is what production passes: only `id` and `status` are load-bearing (one names the session, the
// other is the word this translates), and every other field is omitted from the output when it is
// absent — so a caller holding a partial row gets a partial listing rather than a type error. The
// index signature is what lets a full `SessionRow` (with `pendingRequest`, `origin`, …) flow in
// without the caller stripping itself down first.
export type ShellSession = {
  id: string
  status: string
  title?: string
  projectKey?: string
  createdAt?: number
  updatedAt?: number
  agent?: string
  ranForMs?: number | null
  waitingSince?: number
  waitingFor?: string
  snippet?: string
  // The oldest pending permission, when there is one (#253).
  permission?: { id?: string; permission?: string; patterns?: string[] }
  [key: string]: unknown
}

export function sessionJson(session: ShellSession, { repo, worktree }: { repo?: string; worktree?: string } = {}) {
  return {
    id: session.id,
    name: session.title,
    // Every fleetview session is a background session as far as the roster is concerned — there is no
    // interactive-session concept the way agent view has one — so this is a constant, present so a
    // script that switches on `kind` still finds the field agent view documents.
    kind: 'background',
    // Which agent CLI the session belongs to. The store tags every non-opencode row with its origin
    // and leaves opencode's untagged, so absent means opencode (the literal, not DEFAULT_BACKEND,
    // to keep this module free of the backend registry).
    backend: typeof session.origin === 'string' ? session.origin : 'opencode',
    state: STATE_WORDS[session.status] ?? session.status,
    // The repository, not the worktree it happens to run in — the same thing the rows say.
    cwd: repo ?? session.projectKey,
    // ...but the worktree too when there is one, because a script that wants to inspect the work
    // needs to know where it landed.
    ...(worktree && worktree !== repo ? { worktree } : {}),
    startedAt: session.createdAt || undefined,
    updatedAt: session.updatedAt || undefined,
    agent: session.agent,
    ...(session.ranForMs !== null && session.ranForMs !== undefined ? { ranForMs: session.ranForMs } : {}),
    ...(session.waitingSince ? { waitingSince: session.waitingSince } : {}),
    // agent view's waitingFor: only present while the session is blocked on a reported request.
    ...(session.waitingFor ? { waitingFor: session.waitingFor } : {}),
    // #253: which permission an `answer y|a|d` would answer, for `answer --request <permissionId>`.
    ...(session.permission?.id ? { permissionId: stripControl(session.permission.id), permissionLabel: permissionLabel(session.permission) } : {}),
    ...(session.snippet ? { summary: session.snippet } : {}),
  }
}

// "Include completed sessions" is what --all adds; without it the list is what is still live, which
// is what you want when you are deciding whether it is safe to close the laptop.
//
// Deliberately NOT session-store's FINISHED_STATUSES, despite looking like it: these are the words
// `ls` prints (STATE_WORDS above maps the store's vocabulary onto agent view's, so a store `error`
// is `failed` here), matched against `row.state` rather than a store status. `idle` is left out on
// purpose too: a session that has never run has not finished, and dropping it from the default
// listing would hide the one the user just created.
const FINISHED = new Set(['done', 'failed', 'stopped'])
export const filterForList = <T extends { state: string }>(rows: T[], { all = false }: { all?: boolean } = {}): T[] =>
  all ? rows : rows.filter((r) => !FINISHED.has(r.state))

// Only sessions at or below `cwd`, so `--cwd .` in a repository means that repository. Compares
// path segments rather than string prefixes: /x/alphabet must not match --cwd /x/alpha.
export function underCwd(path: string, cwd?: string): boolean {
  if (!cwd) return true
  // A trailing slash is how shells complete a directory, so `--cwd src/` must mean the same as
  // `--cwd src`. Normalised before comparing, not after, or the equality test misses.
  const root = cwd.length > 1 && cwd.endsWith('/') ? cwd.slice(0, -1) : cwd
  return path === root || path.startsWith(`${root}/`)
}

// Ids and titles are server- or session-supplied and go to raw stdout: no control bytes, one line.
export const formatRow = (row: { id: string; state: string; name?: string; summary?: string }): string =>
  stripInvisible(stripControl([row.id, row.state.padEnd(8), row.name ?? '', row.summary ? `— ${row.summary}` : ''].filter(Boolean).join('  '))).replace(/\n/g, ' ')
