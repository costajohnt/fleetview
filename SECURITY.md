# Security

## Reporting a vulnerability

Please report security issues **privately**, not in a public issue:

- Preferred: GitHub's private vulnerability reporting — the **Security** tab of
  [this repository](https://github.com/costajohnt/fleetview/security) →
  *Report a vulnerability*.
- Or email **costajohnt@gmail.com** with `fleetview security` in the subject.

Include what you did, what happened, and the impact. This is a small hobby
project maintained by one person, so please allow a reasonable window before
public disclosure.

## Threat model — what fleetview does and doesn't expose

fleetview is a local terminal UI. It **opens no network listener of its own.**
What it does touch:

- **On opencode 1.x, and as the fallback on 2.x, it spawns a detached
  `opencode serve` bound to loopback** (`127.0.0.1`,
  port 4900 or the next free port up to 4910). That server exposes a route that
  runs arbitrary shell commands, so an unauthenticated one would let anything
  able to reach `127.0.0.1` as your user (including a web page in your browser,
  via DNS rebinding) execute code. fleetview therefore password-protects every
  server it spawns: it generates a random password, passes it to the child as
  `OPENCODE_SERVER_PASSWORD` (HTTP basic auth), and stores it in
  `~/.config/fleetview/server.json` (mode 0600) so the next run can reach the
  same still-running server. A password you set in `OPENCODE_SERVER_PASSWORD`
  yourself is used instead and never written to disk. fleetview **says so** when
  it adopts an already-running server on the port that does not enforce a
  password, since that server is not one it spawned. The server host in
  `server.json` is validated as loopback so a planted or legacy config can't
  rebind it to the network. The password is kept out of the environment of
  the agents fleetview dispatches (claude, copilot) and of the notify hook, but
  that is not a boundary against your own user: `server.json` holds it in
  plaintext, so any process running as you, including a dispatched agent, can
  read the file and reach the server. Details:
  [the server fleetview spawns is password-protected](docs/reference.md#the-server-fleetview-spawns-is-password-protected).
- **On opencode 2.x it uses opencode's own background service instead**, and
  runs `opencode service start` when the service isn't running. It reads the
  service's URL, pid and password from opencode's record,
  `$XDG_STATE_HOME/opencode/service.json` (default `~/.local/state/opencode`),
  and uses it only when the URL is loopback `http` and the recorded pid is still
  a running opencode server. fleetview never writes that file and never copies
  the service password into `server.json`, and keeps the password out of dispatched
  agents' environments the same way. The same caveat applies: any process
  running as you can read `service.json`. With `OPENCODE_SERVER_PASSWORD` (or
  `OPENCODE_PASSWORD`) set, or when the service can't be started or doesn't
  answer, fleetview spawns its own server as above. Details:
  [on opencode 2.x fleetview uses opencode's background service](docs/reference.md#on-opencode-2x-fleetview-uses-opencodes-background-service).
- **Process-backed backends spawn local CLIs** (`claude`, `copilot`) as headless
  runs, as your user. All spawns use argv arrays (no shell, no string
  concatenation), and `--resume`/`-C` carry ids and directories as discrete
  arguments. A `copilot` dispatch runs with `--allow-all-tools`, so it
  auto-approves every tool call, shell commands and file writes included;
  worktree isolation is not a sandbox. `claude` runs without skip-permissions.
  Claude prompts are delivered on stdin, not argv, so other local users cannot
  read them with `ps`. Copilot takes its prompt as an argument (`-p <prompt>`),
  so on a shared machine a copilot prompt is visible there while it runs.
- **Untrusted text is sanitized before it reaches your terminal.** Session
  titles, snippets, and model/tool output can contain terminal escape sequences;
  fleetview strips control bytes (`stripControl`) on the output paths so a
  crafted title can't drive your terminal (e.g. OSC clipboard writes).
- **Hostile-repo hardening:** `git`/`gh` invocations run with `-c` /
  `GIT_CONFIG_PARAMETERS` overrides (`src/git-safe.ts`) so a malicious
  `.git/config` or `.git/hooks` in a directory the server reports can't achieve
  code execution during PR polling or worktree checks. They never fetch:
  lazy fetches, every git transport, `fetch.bundleURI` and the credential
  commands are all turned off, so a partial clone that is missing
  objects gets no isolated worktree rather than a fetch. Every configured git
  filter driver (any scope, including a global `filter.lfs`) is blanked for the
  worktree commands, so LFS files land as pointer files in worktrees fleetview
  creates, and every hook defined in git config is disabled for them. A worktree
  containing submodules is never removed by fleetview,
  since a submodule's own config is not overridden.
- **State and logs** live under `~/.config/fleetview`, `~/.local/state/fleetview`,
  and the backends' own dirs, created `0o700`/`0o600` — they may contain prompts
  and output, so they are not world-readable.
- **An opencode attach gets an override for one keybind.** To make `←` on an empty prompt go
  back to the roster, fleetview sets one variable on the opencode client it spawns, and never
  when you have set your own. On opencode 1.15.10+ that is `OPENCODE_TUI_CONFIG`, pointing at
  `opencode-tui.json` (a keybind only, `0o600`) in its state dir. opencode loads a TUI config,
  plugin entries included, so anything that can write that file can run code in the attach
  client — but anything that can write to your state dir already runs as you. On opencode
  2.0.6+ it is `OPENCODE_CLI_CONFIG_CONTENT`, a JSON overlay of that single keybind: nothing is
  written to disk, and it holds only key names (your own exit keys, copied from your `cli.json`,
  plus `left`). fleetview never edits opencode's own config.

### Known limits of the server-ownership check

Before fleetview sends the server password to a port, it makes an
unauthenticated request and presents the password only to a listener that asks
for one. An opencode 2.x server reports its pid only in the authenticated
answer, so the pid check comes after the password has been shown: a listener
that fails it has seen the password. fleetview's own password is then burned
and a new one generated, and after a lost connection fleetview withholds the
password until the check passes again. Some gaps remain by design:

- The pid is self-reported by the server, so a squatter that reads `ps` can
  copy it. Asking the OS which process owns the port would be the upgrade.
- opencode's 2.x service password belongs to opencode and cannot be rotated
  by fleetview. A stale `service.json` (after a crash or reboot) whose recorded
  pid now belongs to another process that looks like `opencode serve`, with
  another local user's listener on its port, receives the password once per
  fleetview process. fleetview then warns, stops offering it for that process,
  and `opencode service restart` rotates it.
- opencode 1.x reports no pid, so a 1.x server cannot be pid-verified, and
  neither can a server running under a password you set yourself.
- An `opencode` TUI that is already attached reads the password from its own
  environment and reconnects with it, outside fleetview's control.
- A 2.x server whose pid was never recorded (fleetview exited between spawning
  it and saving its pid) is not offered the password, so fleetview moves to the
  next port and leaves that server running. Stop it by hand: find it with
  `lsof -nP -iTCP:4900 -sTCP:LISTEN` (use the port in the warning) or
  `pgrep -fl 'opencode serve'`, then `kill <pid>`.
- If the server dies and another process takes the port with no failed
  connection in between (no event stream open, no request in flight),
  fleetview does not notice before its next request.

## Supported versions

fleetview tracks `main`; fixes land there and ship in the next npm release.
There is no separate release train, so only the latest published version gets
fixes.
