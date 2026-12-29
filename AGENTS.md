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
so fleetview binds `left` to opencode's `app_exit` for the `opencode attach` it launches: it writes a
small TUI config to its state dir (`opencode-tui.json`) and sets `OPENCODE_TUI_CONFIG` to it on that
process only (`src/opencode-back-arrow.ts`). There is **nothing for the user to configure** and no
opencode config is edited, so don't add `app_exit` to their `opencode.json`/`tui.json`.

- Applies to opencode 1.15.10+ (1.x). Older releases check `app_exit` inside individual dialogs, where
  a bound `left` would act on the dialog, and 2.x reads its keybinds from a different file (`cli.json`, not
  `tui.json`) so this doesn't reach it; those detach with `ctrl+z`.
- A user's own `app_exit` is extended with `left`, not replaced; their own `OPENCODE_TUI_CONFIG` wins.
- Opt out with `FLEETVIEW_NO_TUI_KEYBIND=1`. `FLEETVIEW_BACK_ARROW=1` (every `←` detaches) turns it off
  too, since the two fight over the key — leave that unset.
- Verify without a human: run `fleetview attach <session-id>` under a pty (the session's directory
  must be a git repo), wait ~9s for the TUI, write `\x1b[D`, and confirm fleetview returns within a
  couple of seconds. With text typed first, the same key must NOT return.

Caveats to tell the user: it only covers opencode sessions — attached `claude`/`copilot` sessions
detach with `ctrl+z` (or the all-left-arrows `FLEETVIEW_BACK_ARROW=1` chord). `←` inside an opencode
permission prompt was checked on 1.18.4 only: it still moves between Allow once / Allow always / Reject and
neither exits nor rejects. Other 1.x releases are version-gated by reading their source, not by running them.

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
