# fleetview — agent instructions

Instructions for coding agents working in this repository, including "set fleetview up on this
machine" requests. The README is the full documentation; this file is the short, executable
version of the parts an agent is usually asked to do.

## Set up fleetview on this machine

1. Prereqs: Node 24+ and at least one of [opencode](https://opencode.ai), `claude` or `copilot` on
   `PATH` (`node --version`, then `opencode --version` and so on). opencode is optional; the roster
   opens on whichever of the others is installed.
2. `npm install -g fleetview` — the published package is the normal install. Only work from this
   clone when the task is to change fleetview itself: `npm install && npm link` from the
   repository root (install runs `prepare`, which emits `dist/` — the linked `fleetview` bin runs
   from there, so re-run `npm run build` after editing `src/`; tests and `node src/cli.ts` always
   run the TypeScript directly).
3. Verify: `fleetview --version` prints a version; `fleetview` opens the roster (needs a TTY —
   don't run it from a non-interactive shell to test, run `npm test` instead).
4. Continue with the section below — nothing to configure, but it says what to expect and how to
   check it.

## ← to leave an attached opencode session (automatic)

While attached to an opencode session, `←` on an **empty** prompt returns to the fleetview roster;
`←` with text in the prompt keeps moving the cursor. fleetview can't see the prompt, but opencode can,
so fleetview binds `left` to opencode's exit key for the one `opencode` client it launches
(`src/opencode-back-arrow.ts`), through opencode's own override for that process. There is **nothing
for the user to configure** and no opencode config is edited, so don't add `app_exit`/`app.exit` to
their `opencode.json`/`tui.json`/`cli.json`.

- **1.x (1.15.10+):** sets `OPENCODE_TUI_CONFIG` to a small file in fleetview's state dir
  (`opencode-tui.json`), binding `app_exit`.
- **2.x (2.0.6+):** sets `OPENCODE_CLI_CONFIG_CONTENT` to a one-key JSON overlay binding `app.exit`,
  merged by opencode over the user's `cli.json`; nothing is written. The name matters: 2.x ignores the
  old `app_exit` spelling silently. Don't use `OPENCODE_CONFIG_DIR` for this — in 2.x it *replaces* the
  config directory (the user's own `cli.json` would stop applying).
- Older releases (1.x before 1.15.10 check the key inside individual dialogs; 2.0.5 and older don't read
  the overlay at all) and unknown versions get the environment untouched and detach with `ctrl+z`. The version comes
  from `opencode --version` of the binary that will run (`1.18.4` on 1.x, `opencode v2.7.0` on 2.x).
- A user's own exit keys are extended with `left`, not replaced, whatever shape they wrote (string, array,
  object); one who already binds `left`, or sets the override variable themselves, gets nothing added.
- Opt out with `FLEETVIEW_NO_TUI_KEYBIND=1`. `FLEETVIEW_BACK_ARROW=1` (every `←` detaches) turns it off
  too, since the two fight over the key — leave that unset.
- Verify without a human: run `fleetview attach <session-id>` under a pty (the session's directory
  must be a git repo, and the opencode needs a provider configured or it opens a "connect a provider"
  dialog, where `←` correctly does nothing), wait ~15s for the TUI, write `\x1b[D`, and confirm fleetview
  returns within a couple of seconds (exit code 0). With text typed first, the same key must NOT return.

Caveats to tell the user: it only covers opencode sessions — attached `claude`/`copilot` sessions
detach with `ctrl+z` (or the all-left-arrows `FLEETVIEW_BACK_ARROW=1` chord). It was exercised on release
builds of 1.18.4 and 2.2.0, 2.3.2, 2.6.7 and 2.7.0, and on 2.0.6, 2.1.0 and 2.1.4 run from source (those
tags have no release binaries, and only 2.1.4 was driven through `fleetview attach`); other releases are
gated by version, not by having been run. fleetview's own 2.x server support was written against 2.3.2,
so the roster itself is verified from there. Inside opencode's permission prompt `←` still just moves
the selection (checked on every build above), and it doesn't dismiss a question form (checked on 2.0.6,
2.1.0, 2.1.4 and 2.7.0). The model/settings/status/plugins/session/agent dialogs ignore it on 2.0.6,
2.1.0, 2.1.4, 2.2.0, 2.3.2, 2.6.7 and 2.7.0, but two read-only screens treat it as a way out: it closes
the diff viewer (checked on 2.0.6, 2.1.4 and 2.7.0) and leaves the usage-statistics screen (checked on
those same seven).

## Working on this codebase

- Gate before any PR: `npx tsc --noEmit` and `npm test` must be clean, and UI-affecting changes
  must regenerate `npm run preview` and `npm run shots` output and commit `docs/previews/` and
  `docs/images/*.html` (CI diffs both).
- `CONTRIBUTING.md` has the full rules (erasable-TypeScript-only syntax, preview frames,
  add-a-backend guide); `SECURITY.md` has the threat model.
- Never write a raw ESC byte (0x1B) into source files — escape sequences are spelled as
  `\x1b` string literals throughout (`text-utils.ts`, `ui/notify.ts`, `peek.ts`, `shots.ts`),
  and tools that emit real control bytes (e.g. `perl -0pi`) have corrupted this repo's UTF-8
  before. Use targeted string-replacement editing only.
