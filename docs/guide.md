# Using fleetview

The full tour of the screen, the input, peek, and attaching. For install and the quick pitch see
the [README](../README.md); for CLI flags, environment variables, and internals see the
[reference](reference.md).

## The screen

Three lines of header: `fleetview` and its version, the dispatch model (`provider/model`, or
`default model`) followed by the launch directory, and a count — `2 awaiting input · 1 working ·
4 completed`, with `N failed` appended when any have. A pixel anchor sits left of it, and drops
on a narrow terminal.

A row is a state glyph, the session's name, what it's doing, and its age. No directory: sessions
group by state (`Pinned`, `Needs input`, `Working`, `Completed` — an idle session that has
never run folds into `Completed`) and the header carries
what the row doesn't. `^s` switches to project grouping, which moves the state onto the row as a
coloured word.

The glyph says two things at once. Colour is the state: cyan working, yellow needs input, green
completed, red failed, grey stopped, dim idle. Shape is what the session wants from you — `✳` is
asking, an animated `✻`/`✽` is working, `•` is settled, and `∙` means that project's event
stream is down so the row can't answer for itself. `FLEETVIEW_REDUCED_MOTION=1` holds the
animation still.

Age counts from when the session started and freezes at the run's duration once it finishes, so
a finished row says how long it took rather than how long ago it was. Names come from opencode,
which writes one from the first prompt about twenty seconds in; until then fleetview shows what
you typed. Rename with `^r`. The text after the name is the session's last output, refreshed as
it streams and never costing a model call.

A session with an open pull request carries a `#1234` label at the row's right edge (`3 PRs` when
there are several), coloured by the one most needing attention — yellow to act on, green healthy,
magenta merged, grey draft or closed — and hyperlinked to the pull request where the terminal
supports it. peek lists them all with their URLs.

Group headers are rows too: `↑`/`↓` land on them, `⏎` collapses (the header keeps a count, and
the choice persists), and `^x` deletes every session in the group — twice, like the per-session
form. `Completed` folds into a `… N more` line when the screen runs out; failures, sessions with
an open pull request, and the row you have selected never fold.

![A pinned group on top, a folded `… 3 more` line under Working, and Completed collapsed to its header and count](images/groups.png)

## Dispatching

The input at the bottom is always focused. Type a task, press ⏎, and a new session starts on it.
Type another and you get a second session alongside the first, not a follow-up to it.

The input decides what ⏎, space, `?` and the arrows mean: with text they act on the input, empty
they act on the selected row (attach, peek, shortcuts, moving the selection). Sessions go to the
directory fleetview was launched from: the git repository it is inside, even one opencode has never
seen (its first session registers it), or a directory named with `--cwd`. Launched from somewhere
that is neither, such as `~`, they go to that directory only if opencode already knows it as a
project, otherwise to `FLEETVIEW_DEFAULT_PROJECT`, then the selected row's project. Grouped by
directory, the highlighted group wins over all of these.

| Input | What it does |
|---|---|
| `@repo fix the flaky test` | runs the session in that repository. `@` lists projects with sessions plus git repos one level below the launch directory |
| `@agent ...` or `agent ...` | runs the session as that subagent. A subagent wins over a repository of the same name |
| `@claude ...`, `@copilot ...` | runs the session on that agent CLI instead of opencode. A subagent and a repository both win over a backend of the same name |
| `/command args` | sent to a new session as its first prompt |
| `! npm test` | runs a shell job instead of starting a session |
| `s:working`, `s:blocked` | filters the list instead of dispatching. Also `s:failed`, `s:idle`, and `a:name` by agent |
| `n:login` | filters by name or first prompt, ignoring case. `^f` types `n:` for you. `a:`, `s:` and `n:` terms combine, and all must match: `s:blocked a:reviewer n:login` |
| `⏎` on a filter | opens the first match, or whichever one ↑/↓ moved to. Collapsed groups open while a filter is typed |
| `s:pr`, `s:review` | filters to sessions with an open pull request — the ready-for-review view, without a fourth section |
| `#1234` | filters to the session working on that pull request. A full PR URL works too |
| `/model provider/model` | sets the model for sessions dispatched from here. `/model default` clears it. Lasts for this run only |
| `/fork [prompt]` | copies the selected session's conversation into a new one; a prompt goes to the fork |
| `/exit` (or just `exit`) | closes fleetview. `/quit` and `quit` work too; with anything after them they are a prompt, not the command |

`tab` applies the first `@` or `/` suggestion (on an empty input it types `@` to open the list).

![The dispatch input with `@` typed, listing subagents, repositories, and the claude/copilot backends to complete to](images/dispatch-suggestions.png)

`^t` pins or unpins the selected session — pinned sessions sit in their own group on top, in
bold. `⇧↑`/`⇧↓` move a row within its group and the order sticks from then on.

The prompt is not one line: `⇧⏎` inserts a newline, as it does in opencode, and `^j` does too.
`^g` opens the prompt in `$VISUAL`/`$EDITOR` and takes back whatever you save, and the prompt
scrolls past five rows. A paste over 800 characters or two lines collapses to a
`[Pasted text #1]` placeholder so it can't push the roster off screen; the session still
receives the full text.

`⇧⏎` needs a terminal that speaks the kitty keyboard protocol (kitty, WezTerm, Ghostty, foot,
recent iTerm2), which fleetview turns on while it owns the screen. Elsewhere the terminal sends
it as a plain `⏎`, so use `^j`.

A shell job (`! cmd`) cleans up after itself: about five minutes after it finishes its session is
deleted and the row goes with it (`fleetview logs` reads its output before then). On opencode 1.x the
command runs only while fleetview stays connected: quitting fleetview stops a `!` job that is still
going. On 2.x the server owns it and it carries on.

## Backends

opencode is the default and the only backend with a server behind it. Claude Code and GitHub
Copilot CLI are process-backed: a session is a detached headless run whose output fleetview reads,
so there is less it can do and the roster says so rather than pretending.

opencode is optional. When it is not on `PATH`, the roster still opens as long as `claude` or
`copilot` is: the header says opencode is not installed, dispatches go to `--backend` /
`FLEETVIEW_BACKEND` if that names claude or copilot and otherwise to the first of the two that is
installed, and both are streamed from the start. With no project list from opencode, the roster
watches the directory you launched it in (or `--cwd`) plus every directory already on the roster.
`!` shell jobs, `/model`, `/fork` and `@opencode` say they need opencode rather than failing. With
none of the three CLIs installed, fleetview says so and stops there.

| | opencode | claude | copilot |
|---|---|---|---|
| dispatch, follow-up prompt, stop, attach | yes | yes | yes |
| sessions started outside fleetview | yes | yes | yes |
| live events | yes | polled, ~0.5s | polled, ~1.5s |
| answer a question or permission from the roster | yes | no, attach to approve | no, denials are silent |
| worktree isolation | yes | yes | yes |
| peek transcript, `fleetview logs` | yes | yes, read from its transcript file | no, attach to read it |
| rename (`^r`), `/fork`, delete (`^x^x`), `!` shell jobs | yes | no | no |

Pick one for a dispatch with `@claude`/`@copilot`, or for the whole run with `--backend <name>` /
`FLEETVIEW_BACKEND`. `@` resolves a subagent first, then a repository, then a backend — so a project
called `claude` keeps `@claude`, and `--backend` is how you reach the CLI in that case.

With opencode installed, a backend other than opencode is streamed only once something has asked
for it: `--backend`, `FLEETVIEW_BACKEND`, or a row from a previous run. Without that, fleetview reads nothing outside
opencode and the roster is exactly what it always was. When a second backend does have sessions,
every row grows a dim backend name after its title.

From the shell, `ls`, `--json`, `status`, `add`, `attach`, `logs`, `stop` and `rm` cover every
backend, and each `--json` row says which one it belongs to. `answer`, `watch` and `bg` act on
opencode sessions only. The [reference](reference.md#from-the-shell) has the details, including
what `rm` can't do for Claude Code and Copilot sessions and `logs` can't do for Copilot ones.

![A roster with opencode, claude, and copilot sessions, each row carrying its dim backend name](images/backends.png)

Keys a backend can't do are refused with a one-line reason instead of failing quietly, and a
session with no message API says so in peek rather than showing a load error.

One trust note: a `@copilot` dispatch runs the Copilot CLI headless with `--allow-all-tools`, so
it auto-approves every tool call, shell and file writes included, with denials it never surfaces.
Worktree isolation keeps its edits off your checkout, but it is not a sandbox: a shell command can
still reach anything your user can. That is the same authority as running
`copilot` yourself, but worth knowing before you point it at an untrusted repo. `@claude` runs
without skip-permissions, so it denies by default.

## Keys

↑↓ move (rows and group headers; with a prompt typed, its caret — a filter keeps them on the rows unless it spans lines) · ⏎ attach, dispatch if there's text, or collapse a group
header · ⌥⏎ dispatch and attach (opencode; a claude or copilot
dispatch selects the new row instead, attach once it finishes) · space peek · → attach (with text typed, ← → move the
caret, ⌥← ⌥→ move it a word, ^a ^e to the start / end of the line) · ^z detach and come back ·
^s state/project grouping · ^t pin · ^o add/remove from the roster · ⇧↑ ⇧↓ reorder within a group · ^r rename · ^x stop,
again within 2s to delete (on a group header: the whole group) · ⇧⏎ or ^j newline · ^f find by name · ^g edit the
prompt in $EDITOR · esc close peek, clear the input, or quit · ^c clear the input, again to
quit · ? shortcuts

`?` is the in-app list, and it pages with `↓`.

![The shortcut list opened with ?, showing the key bindings and input grammar](images/help.png)

Two keys are fleetview's own, with no agent-view equivalent: `^b` browses every opencode session,
including ones started from opencode's own TUI, and `^o` adds or removes the selected one from
the roster. That matters because the main list only shows sessions you dispatched from fleetview
or added yourself; removing one from the roster doesn't stop it. A member whose session has gone
for good (deleted elsewhere, or its worktree removed) still gets a dim row under `Completed` so
`^x` can drop it, rather than becoming an invisible entry you can only clear by editing
`roster.json`. Several fleetviews (and `fleetview bg`, `add`, `rm`) can share one roster: each
writes only what it changed, and a running roster picks up the others' additions, removals, pins
and reorders within a couple of seconds, without a restart. The grouping (`^s`) and folded groups
stay per terminal while it runs; whichever was set last is what the next launch opens with.

![Browse: every opencode session grouped by project, with `[roster]` marking the ones on the main list](images/browse.png)

## Peek

`space` opens the peek panel on the selected session: its recent output, whatever it's blocked
on, and an input of its own. Type there and press ⏎ to send a follow-up without attaching, or
prefix with `!` to run a shell command in that session instead. `↑`/`↓` peek adjacent sessions
without closing, `→` attaches, `esc` clears a half-typed reply and then closes the panel. A reply
you have started typing is protected: the first `↑`/`↓`/`→` after it clears the draft rather
than moving, so a follow-up written for one session can never be sent to another.

A pending permission is answerable with `y` allow once · `a` always · `d` deny; a pending
question shows its choices as a numbered list, answerable by pressing that number. A request that
asks several questions at once has to be answered attached (`→`), since it takes all the answers
together. Both only
work while the reply input is empty, the same rule as ⏎ and space in the main view, and the
oldest request is answered first. The permission banner shows the whole request, taking rows
from the output below it. `a` is offered only when the session reports what it would save
(opencode 2.x `save`, 1.x `always`); that scope is shown next to it, and if it is not reported or
is too long for its row, `a` alone is withdrawn. If the request is too long for the terminal, peek
offers only `d` and `→` to attach and read it there. When the next request takes an answered one's
place, `y`, `a` and the number keys do nothing until a second has passed without a press, so a held or
doubled key can't answer it. A withdrawn key does not answer; it says why
in the panel instead. `tab` fills the reply with
the choice the session offered so you can edit it before sending. A blocked session also shows how long it has been waiting
(`waiting 3m`), which is a different number from the row's age.

![Peek on a blocked session: a permission banner with y/a/d, a question rendered as a numbered list, and the reply input](images/peek-answer.png)

A reply that can't be delivered is kept rather than lost: the panel says so, and it goes out as
the session's next prompt once it can. A `!` shell reply is never saved that way, since the
saved text would arrive as an ordinary prompt instead of running.

![The peek panel showing a session's recent output and a reply input at the bottom](images/peek.png)

## Attaching

`⏎` on an empty input, or `→`, attaches. opencode's real TUI takes over the terminal but
fleetview stays running behind it, every event stream still connected, so detaching drops you
back into a live roster rather than a cold start. `^z` detaches, `alt+1`…`alt+9` jump straight to
another session by position, and `/exit` inside opencode also comes back. Detaching never stops a
session. Back on the roster, a one-line "Your conversation moved to the background" notice sits
above the list with the session you just left selected, and the next `esc` that would have exited
re-opens that conversation instead. For `claude`/`copilot` attaches, a detach while the session is
mid-turn asks for a second press ("still working — press again to detach"), since killing the
interactive client there would kill the in-flight turn; opencode detaches immediately, its
sessions live on the server. The same second press guards `alt+1`…`alt+9` there, since switching
away kills that client exactly as detaching does.

Because fleetview stays resident, its terminal-level signals keep working while you're attached
to something else: the tab title carries the awaiting-input count, and the bell rings when a
session starts needing you or fails. For desktop notifications set `FLEETVIEW_NOTIFY_CMD` to a
shell command — it runs fire-and-forget on each transition with `FLEETVIEW_EVENT`
(`agent_needs_input`, `agent_completed`, `agent_failed`), `FLEETVIEW_SESSION_ID`,
`FLEETVIEW_SESSION_TITLE` and `FLEETVIEW_PROJECT` in its environment. A hook that fails is
silent; a notifier never takes down the roster.

Two chords come with caveats. `←` on an empty prompt works for opencode sessions on its own (see
below), but fleetview can't decide it for `claude`/`copilot` — it sits in front of their TUIs and
can't tell whether the prompt is empty — so there `←` goes to the session like any other key,
unless you set `FLEETVIEW_BACK_ARROW=1`, which trades **every** left-arrow for a way back. And
`alt+1..9` is best-effort: it's byte-indistinguishable from Escape-then-digit, so a laggy link can
misread an Escape in opencode as a switch; `FLEETVIEW_NO_ALT_SWITCH=1` turns it off. `^z` is
unaffected either way: one unambiguous byte, or under the kitty keyboard protocol (which opencode's
TUI switches on in terminals that speak it) one complete `CSI u` sequence, and fleetview reads both.

### `←` back on an empty prompt (opencode)

While attached to an opencode session, `←` on an empty prompt drops you back on the fleetview
roster, and `←` with text in the prompt just moves the cursor — Claude Code agent view's back-arrow.
There is nothing to set up. opencode itself knows whether its prompt is empty (stock `ctrl+d` exits on
an empty prompt and deletes a character otherwise), so fleetview binds `left` to opencode's exit key
for the one `opencode attach` it launches, through opencode's own override for that process. Your
opencode config is never written, and a standalone `opencode` never sees the override, so `←` there
behaves as before.

| opencode | How it is handed over |
|---|---|
| 1.15.10 and newer 1.x | `OPENCODE_TUI_CONFIG`, pointing at a small file in fleetview's state dir (`opencode-tui.json`) |
| 2.0.6 and newer 2.x | `OPENCODE_CLI_CONFIG_CONTENT`, a one-key JSON overlay merged over your `cli.json`; no file is written |

Older releases don't get it and detach with `^z` as before: through 1.14 opencode checks its exit key
inside individual dialogs, where a bound `left` would act on the dialog (a permission prompt's reject
among them), and 2.0.5 and older 2.x don't read the override at all. The same goes for a release
newer than the ones it was exercised on (1.18.4; 2.0.6, 2.1.0, 2.1.4, 2.2.0, 2.3.2, 2.6.7 and 2.7.0), should one change how
its keybinds work: an override that opencode rejects is ignored, so the worst case is that `←` does
nothing special.

If you set your own exit keys (`app_exit` in 1.x, `app.exit` in 2.x), fleetview extends them with `left`
rather than replacing them, and the rest of your keybinds are untouched. If you have already bound
`left` yourself, or set the override variable yourself (`OPENCODE_TUI_CONFIG`, or
`OPENCODE_CLI_CONFIG_CONTENT` on 2.x), fleetview adds nothing. `FLEETVIEW_NO_TUI_KEYBIND=1` turns it
off, and leave `FLEETVIEW_BACK_ARROW` unset when using it — the two would fight over the same key.

`←` still does what the screen it is on needs: in a permission prompt it moves between Allow once,
Allow always and Reject instead of leaving or rejecting, and a question form isn't dismissed by it.
Other dialogs with a search box (models, settings, sessions, agents and so on) ignore it too. On 2.x
two read-only screens have no use for the key and treat it as a way out: `←` closes the diff viewer,
and leaves the usage-statistics screen (which, attached, brings you back to the roster).

Attached `claude`/`copilot` sessions have no equivalent hook, so they detach with `^z` (or the
`FLEETVIEW_BACK_ARROW=1` chord).

## Mouse

Clicking a row attaches in one press, clicking a group header collapses it, and the wheel scrolls
the selection. Mouse reporting takes over the terminal's own text selection, so hold Shift to
select text the usual way, or set `FLEETVIEW_NO_MOUSE=1` to turn mouse handling off entirely.

## Every dispatch gets its own worktree

Dispatching three sessions into one repository would otherwise mean three agents editing the same
working copy. Each dispatch runs in its own git worktree instead, made before the session exists
— the same thing agent view does when it moves a background session into `.claude/worktrees/`
"before editing files".

opencode does the git work (`/experimental/worktree`): a real worktree on a branch named
`opencode/<name>` under `~/.local/share/opencode/worktree/`, named from your prompt, so `fix the
flaky tests` becomes `opencode/fix-the-flaky-tests`. Rows never mention any of it — a session
shows under the repository you dispatched into, because that is the thing you chose. Merging back
is yours: it's an ordinary branch, so `git merge opencode/<name>` or a pull request both work. Peek
on a finished isolated session spells that command out with the repository and branch filled in
(`merge back: git -C <repo> merge opencode/<name>`) to copy; it stops short of running it, because a
merge can conflict and the checkout it lands in may have work of your own in it.

Claude Code and Copilot have no worktree endpoint, so for their dispatches fleetview runs
`git worktree add` itself: a branch named `fleetview/<name>` under
`~/.local/share/fleetview/worktree/<repo>-<hash>/<name>` (`$XDG_DATA_HOME` replaces
`~/.local/share` when set), named from your prompt the same way. The CLI is then started in that
worktree, and the rows show under the repository like opencode's.

Three cases skip isolation, matching agent view: a directory that isn't a git repository, one
that is already a linked worktree, and a worktree that could not be made (a server with no
worktree support, or `git worktree add` failing). The last says `not isolated (worktree failed:
<reason>), it edits the checkout` on the dispatch line rather than failing, and the full reason is
appended to `~/.local/state/fleetview/dispatch-debug.ndjson`.

To turn isolation off entirely — a single-session flow, or a build that depends on paths in the
main working tree — set `FLEETVIEW_NO_ISOLATE=1`. Every dispatch then edits the checkout directly
(agent view's `bgIsolation: "none"`), and the dispatch line says `isolation off, it edits the
checkout`. Isolation stays the default.

`^x^x` and `fleetview rm` remove the session's worktree only when it has no uncommitted changes
and its branch holds no commits that exist nowhere else. Otherwise the worktree is kept and the
message says why, for example `kept the worktree — 2 unpushed commits`. `fleetview rm` also keeps
a worktree another session still uses. opencode's own endpoint has no such check, so fleetview
checks before calling it.

A claude or copilot session can't be deleted (its transcript belongs to the CLI), so on one of
those rows in its own worktree `^x^x` drops the row from the roster and removes the worktree
under the same rules, plus a sibling check: another session still running there keeps it. The
run has to be over first: a group delete stops each running session, and a row whose run can't
be stopped, or has not exited within about 5 seconds, stays with its worktree and a message says
why. A tool that outlives the run is waited for by the delete that stopped it, the second `^x`
included; a later `^x^x` or `rm` does not look for one. The removal is `git worktree remove`
without `--force`, then `git branch -d` on the `fleetview/` branch only, so git refuses on its
own as well. `fleetview rm <id>` does the same for such a session from the shell. On a claude or
copilot session outside a fleetview worktree it refuses, since there is nothing for it to
delete.
