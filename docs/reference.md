# Reference

CLI, environment variables, the spawned server, and how fleetview is put together. For the
screen-by-screen tour see the [guide](guide.md).

## From the shell

    fleetview                    open the roster
    fleetview --cwd <path>       open it as if started in <path> (see below)
    fleetview ls [--all]         one line per session; --all includes finished ones
    fleetview --json [--all]     the same list as JSON
    fleetview attach <id>        attach in this terminal
    fleetview logs <id> [--all]  recent output
    fleetview add <id>           put an existing session on the roster (the ^o key, scripted)
    fleetview answer <id> <r>    answer a waiting session: y/a/d, an option number, or text
                                 (--request <request-id> to answer only that permission)
    fleetview watch <id>         stream its output until it goes idle
    fleetview status             one counts line; exits 0 when something awaits input
    fleetview stop <id>          stop it, leave it in the list
    fleetview rm <id>            delete it (keeps a worktree with uncommitted or unpushed work)
    fleetview bg "<prompt>"      dispatch a background session from the shell
                                 (--name, --agent, --model provider/model, --exec for a ! job)
    fleetview server status      the opencode server: host, port, pid, health
    fleetview server stop        stop that server (sessions stop streaming until restart)

`ls`, `--json`, `status`, `attach`, `logs`, `stop` and `rm` act on sessions from every backend
(opencode, claude, copilot). opencode sessions come from its server. Claude Code and Copilot
sessions are found the way the roster finds them, by asking each CLI's state directory about the
directories fleetview already knows: opencode's projects, the roster's worktrees, and the current
directory (or `--cwd`). A session in some other directory is not listed. If opencode is not
installed or its server can't be reached, these commands print one line saying so on stderr and
carry on with claude and copilot. `answer`, `watch` and `bg` act on opencode sessions only.

Two verbs can't do everything for claude and copilot sessions. `rm` can't delete the stored
session, because neither CLI can (`stop` ends a running one). On a session in a worktree fleetview
made, it stops the run if one is going, drops the row from the roster and removes the worktree under
the same guards as `^x^x` (see the [guide](guide.md)). If the run can't be stopped, or has not
exited within about 5 seconds, `rm` keeps the row and the worktree, names the process still in the
way and exits 1. On any other claude or copilot session it refuses. `logs` on a claude session reads
its transcript file in `~/.claude/projects`; on a copilot session it refuses and points at `attach`
instead. `stop` on one with nothing running says so rather than claiming it stopped something.

Session ids can be abbreviated to any unique prefix, across all backends. A prefix that matches
more than one session lists every candidate, with its backend when it isn't opencode, and acts on
none of them. In the roster, `--cwd` does not filter rows:
it stands in for the directory fleetview was started in, so a bare dispatch prefers that repository
and `@repo` also offers the repositories directly inside it. With `ls` and `--json` it lists only
sessions under the path. A relative path (`--cwd .`) is resolved against the current directory
before it is matched against opencode's project paths, so `--cwd .` means this repository.

`answer` is the peek panel's answering from the shell, so a `FLEETVIEW_NOTIFY_CMD` notification or a
tmux binding can act on a waiting session without opening the roster: `y`, `a` and `d` answer the
oldest pending permission once / always / reject, a number picks that option of a pending question,
and anything else is sent as a follow-up prompt. A letter reply with no permission waiting is
refused rather than sent as text, and so is a number with no question waiting. A request that asks several questions at once is refused, since one number can't answer them
all; attach to answer it. A permission answer prints, on one line, the request it answered: its id and the same
label peek shows (line breaks in it shown as `⏎`), plus what `a` saved when opencode reports it.
Pass `--request <request-id>` to answer only that request, taking the id from `permissionId` in
`--json`; if the oldest pending permission is a different one, nothing is answered and `answer`
exits 1.

`status` prints the header's counts line and exits 0 when something awaits input, 1 when nothing
does — grep's convention, so `fleetview status && notify-send "fleet needs you"` reads the way it
looks. `watch` prints new output as it arrives and returns when the session goes idle.
On opencode 1.x a `watch` started mid-reply prints the text block already under way only when it ends.

`bg` prints the session id and returns; the session carries on without it. `bg --exec` waits up to 10
seconds for the command. On opencode 2.x it then says there was no answer yet, assumes
the command is running, and returns; the server keeps it going. On 1.x the
command would be stopped with the connection that started it, so `bg --exec` says so on stderr and
stays until the command finishes (`^c` stops the command too). The id is printed first either way.

States are reported in agent view's words — `working`, `blocked`, `failed`, `done`, `stopped`,
`idle` — so a script written against `claude agents --json` reads fleetview's output too. `cwd`
is the repository; when a session runs in its own worktree, that path comes along as `worktree`.
`kind` is always `background`, `backend` names the agent CLI the session belongs to (`opencode`,
`claude` or `copilot`; fleetview's own field, not agent view's), and `waitingFor` (`permission prompt` or `input needed`) is present
while a session is blocked on a reported request. While a permission is pending, `permissionId`
and `permissionLabel` name the oldest one, the request `answer y|a|d` would answer.

Three of agent view's documented fields have no fleetview equivalent and are deliberately omitted
rather than faked: `pid` and `status` describe a per-session OS process, but opencode runs one
shared server and never reaps a session, so an opencode row has nothing to report (claude and
copilot runs do have a process, but `--json` leaves these fields out for every backend); `sessionId` would only
duplicate `id` (opencode's `ses_…` id is already `id`).

## Environment

| Variable | What it does |
|---|---|
| `OPENCODE_SERVER_PASSWORD` | HTTP basic auth for the opencode server; overrides the password fleetview generates, see [below](#the-server-fleetview-spawns-is-password-protected). `OPENCODE_SERVER_USERNAME` overrides the `opencode` default. Setting a password keeps fleetview on its own server instead of opencode 2.x's background service |
| `OPENCODE_PASSWORD` | opencode 2.x's name for the same password; when `OPENCODE_SERVER_PASSWORD` is unset, fleetview copies it there, so it has the same effects |
| `FLEETVIEW_NOTIFY_CMD` | shell command run on each needs-input / completed / failed transition |
| `FLEETVIEW_BACKEND` | default backend for dispatches: `opencode` (default), `claude`, `copilot`. `--backend` overrides it, and rejects an unknown name rather than falling back. When opencode is not installed, `opencode` (or nothing set) falls back to the first installed of `claude` and `copilot` |
| `FLEETVIEW_DEFAULT_PROJECT` | repository a bare dispatch lands in when nothing more specific applies, e.g. `~/repos/ui`. Beats the newest-updated project (which is otherwise whatever opencode touched last) and the highlighted row; the launch directory (its git repository, a `--cwd` path, or a project opencode knows) and a project-grouped highlighted row still win, and a path that no longer exists is skipped |
| `FLEETVIEW_NO_ISOLATE=1` | dispatches edit the checkout directly instead of a per-session git worktree |
| `FLEETVIEW_NO_ALT_SWITCH=1` | turn off `alt+1..9` quick-switch (recommended over SSH) |
| `FLEETVIEW_BACK_ARROW=1` | make every `←` detach while attached, at the cost of that key inside the session. opencode sessions don't need it: they already go back on `←` from an empty prompt, see the [guide](guide.md#-back-on-an-empty-prompt-opencode) (and this turns that off, since the two fight over the key) |
| `FLEETVIEW_NO_TUI_KEYBIND=1` | don't set `OPENCODE_TUI_CONFIG` (1.x) or `OPENCODE_CLI_CONFIG_CONTENT` (2.x) on the `opencode` attach fleetview launches, which is what makes `←` on an empty prompt go back to the roster |
| `FLEETVIEW_NO_MOUSE=1` | turn off mouse handling entirely |
| `FLEETVIEW_REDUCED_MOTION=1` | hold the working animation still |
| `FLEETVIEW_CONFIG_DIR` | where `server.json`, `roster.json` and the claude and copilot run logs live (default `~/.config/fleetview`) |
| `FLEETVIEW_STATE_DIR` | where `seen.json` and the other state files listed [below](#how-it-works) live (default `~/.local/state/fleetview`) |
| `FLEETVIEW_LOG_DIR` | where `server.log` lives (default `~/.local/state/fleetview/logs`) |
| `COPILOT_STATE_DIR` | where fleetview reads Copilot CLI sessions from (default `~/.copilot/session-state`) |

## The server fleetview spawns is password-protected

fleetview starts `opencode serve` detached, so it outlives fleetview and sits on port 4900 (or
the next free port up to 4910) until something stops it. That server exposes a route that runs
arbitrary shell commands, so an unauthenticated one hands code execution to anything able to reach
`127.0.0.1` as your user — including a browser page, via DNS rebinding.

opencode supports HTTP basic auth, so when fleetview spawns the server itself it generates a
random password, passes it to the child, and stores it in `~/.config/fleetview/server.json` (mode
0600) so the next fleetview run can still reach that same still-running server. fleetview uses it
for every request and event stream, and `opencode attach` picks it up from the same variable.

Set `OPENCODE_SERVER_PASSWORD` yourself to choose the password instead; a password you set is used
as-is and never written to disk:

    export OPENCODE_SERVER_PASSWORD="$(openssl rand -hex 16)"
    fleetview

Verified against opencode 1.18.4: unauthenticated requests then get 401 and fleetview's own get
200. A password only applies to a server fleetview itself spawns — if a passwordless opencode
already holds the port, fleetview reuses it as-is and warns that the server does not require a
password; stop that server to get a protected one.

The saved password is never handed to a listener that hasn't proved it wants one: fleetview probes
the port unauthenticated first and only retries with credentials against something that answered
401. If a listener rejects the saved password, that password is treated as burned — the server it
was saved for is gone, so a fresh one is minted for the replacement rather than reused. Adoption
also checks that the thing on the port answers like opencode (a well-formed project listing, not
merely a JSON array), and fleetview says so in one line whenever it adopts a server it did not
spawn itself.

## On opencode 2.x fleetview uses opencode's background service

opencode 2.x runs one background service per user (`opencode service status`), shared by its TUI,
`opencode run` and the desktop app. A session's live state is known only to the server running it,
so a separate fleetview server would show everything started from opencode as idle. fleetview
therefore reads opencode's own record, `$XDG_STATE_HOME/opencode/service.json` (default
`~/.local/state/opencode`), and uses that server, starting it with `opencode service start` when it
isn't running. The record's password is presented the same way as any other server's (an
unauthenticated request first, the password only on a 401, the pid checked in the authenticated
answer), only to a loopback `http` URL on `127.0.0.1` or `[::1]`, at most once per
process to a listener that fails that check or answers without asking for a password, and is never
copied into
`server.json`, so `fleetview server stop` never stops opencode's service (`opencode service stop`
does). `fleetview server status` names the service when it is in use.

fleetview falls back to spawning its own server when the service can't be started or doesn't
answer, and when `OPENCODE_SERVER_PASSWORD` (or `OPENCODE_PASSWORD`) is set (the service doesn't take a password from you).

## How it works

On opencode 1.x there is one detached `opencode serve` for everything: opencode tracks all projects in a shared database,
so a single server sees every project regardless of which directory spawned it. fleetview is a
thin client — REST for actions (scoped per-project via `?directory=`), SSE `/event` for live
status, one stream per project. Attaching runs `opencode attach <url> -s <id> --dir <worktree>`.

On opencode 2.x the server is opencode's background service (or fleetview's own `opencode serve`
when it falls back, see above). The routes live under `/api`, and location-scoped ones take the
directory in an `x-opencode-directory` header. Live status comes from one server-wide SSE
`/api/event` stream that fleetview splits per directory. 2.x has no `attach`, so attaching runs
`opencode --server <url> -s <id> <worktree>`.

- `~/.config/fleetview/server.json` — `{host, port, pid, password, api}` (`password` only when
  fleetview generated it, `api` is `2` for a 2.x server it spawned); records the actual port when
  4900 is taken. opencode 2.x's service is never recorded here
- `~/.config/fleetview/roster.json` — the roster and the grouping mode
- `~/.config/fleetview/claude-runs/<id>.jsonl` and `<id>.json`: the output and run record of each
  claude session fleetview dispatched; the log holds the prompt
- `~/.config/fleetview/copilot/<id>.jsonl`: the output of each copilot session fleetview
  dispatched; the log holds the prompt. Run logs untouched for 30 days are removed on the next dispatch
- `~/.local/state/fleetview/seen.json` — per-session read/watermark state
- `~/.local/state/fleetview/pull-requests.json`: the shared cache of pull request lookups
- `~/.local/state/fleetview/exit.log`: one line per signal or crash that ended fleetview, per server
  notice, and per distinct failed poll
- `~/.local/state/fleetview/dispatch-debug.ndjson`: dispatch diagnostics (name collisions keep the
  first 200 characters of the prompt)
- `~/.local/state/fleetview/opencode-home/`: an empty directory used as the opencode server's
  working directory, so your home directory doesn't become an opencode project
- `~/.local/state/fleetview/logs/server.log` — the server's stdout/stderr
- `~/.local/share/opencode/worktree/<repo>/<name>/` — one worktree per dispatched opencode session
- `~/.local/share/fleetview/worktree/<repo>-<hash>/<name>/` — one worktree per dispatched claude or
  copilot session, on branch `fleetview/<name>` (under `$XDG_DATA_HOME` when set)

## Install notes

fleetview needs at least one of the `opencode`, `claude` or `copilot` CLIs on `PATH`. opencode is
needed for the opencode backend and everything only it can do (answering from the roster, `!`
shell jobs, `/fork`, `/model`, browse over opencode's projects); the roster
opens without it on whichever of the other two is installed.

fleetview is written in TypeScript that Node runs directly by stripping types at load — in a
clone there is no build step to think about (`npm install` emits `dist/` once via `prepare`, and
development runs the `.ts` in `src/`). The npm package ships plain JavaScript in `dist/`, because
Node refuses to strip types for anything under `node_modules`.

Installing builds `node-pty`, which is what lets fleetview keep running behind an attached
session. It ships prebuilt for macOS and Windows; on Linux it compiles and needs `python3`,
`make` and a C++ compiler. Without a usable `node-pty` fleetview still runs — attaching just
hands the terminal over wholesale, costing `^z` detach and `alt+1..9` quick-switch and nothing
else. (A postinstall step restores `spawn-helper`'s executable bit, which the npm tarball drops;
without it attaching fails with `posix_spawnp failed`.)

The wire shapes are verified against opencode 1.18.4, so a much newer server may drift. opencode
2.x replaced the server API outright; fleetview detects a 2.x server (`GET /api/info`) and translates
its routes and events to the 1.x shapes above. That layer is built from opencode 2.3.2's source.

## Developing

    npm run typecheck     tsc --noEmit (development runs the .ts directly; `npm run build` emits dist/ for publishing)
    npm test              the suite (vitest)
    npm run preview       regenerate docs/previews/*.txt — CI diffs these, so a UI change
                          must update them in the same commit
    npm run shots         regenerate the README screenshots (add --shoot for the PNGs;
                          needs a Chrome binary in $CHROME or puppeteer's cache)
    npm run demo          regenerate docs/demo.gif (needs vhs)

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the full workflow and
[SECURITY.md](../SECURITY.md) for the threat model and how to report a vulnerability.
