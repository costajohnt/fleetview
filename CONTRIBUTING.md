# Contributing to fleetview

Thanks for looking. fleetview is a small TypeScript ink TUI, and its guiding
constraint keeps it that way: it is a deliberate port of Claude Code's agent
view onto [opencode](https://opencode.ai) (and, increasingly, other backends).
Agent view is the specification — when in doubt about how something should
behave, that is the answer, and where fleetview diverges it says so in a comment
or the README.

## Finding something to work on

- [`good first issue`](https://github.com/costajohnt/fleetview/labels/good%20first%20issue): small, with the
  file, the cause and the expected result written down.
- [`help wanted`](https://github.com/costajohnt/fleetview/labels/help%20wanted): larger, or needs some digging.

Comment on the issue before you start, so two people don't do the same work. If part of it is unclear, ask
there. For something larger that has no issue yet, open one first.

## What to expect

- I aim to reply to every issue and pull request within two days. If you've waited a week, comment on it. A
  reminder is welcome.
- A review says what has to change before merging. I may fix small leftovers myself afterwards.
- If I can't take a change, I'll tell you why.
- AI tools are fine, and I use them too. Read and run the change yourself first, and say what you tested.
- Release notes credit the people whose changes are in them.

## Setup

Prereqs: **Node 24+**. The test suite needs no agent CLI; running fleetview itself needs at least one
of [opencode](https://opencode.ai), `claude` or `copilot` on your `PATH`.

Fork the repository, then:

    git clone https://github.com/YOUR_USERNAME/fleetview.git
    cd fleetview && npm install && npm link
    fleetview

Development has **no build step**: Node runs the `.ts` sources in `src/`
directly by stripping types at load, and tests and `node src/cli.ts` use them as
they are. The npm package ships JavaScript in `dist/` (the `fleetview` bin is
`dist/preflight.js`), emitted by `npm run build`, which `npm install` runs once
through `prepare`; re-run it after editing `src/` if you use the linked bin.

## The gate — all four must be green before a PR is ready

    npm run typecheck    # tsc --noEmit, zero errors
    npm test             # vitest, all green
    npm run preview      # regenerate docs/previews; CI diffs them
    npm run shots        # regenerate docs/images/*.html; CI diffs them too

**Every PR that changes anything visual must commit updated preview frames**
(`npm run preview`, then commit `docs/previews/`). CI fails on an out-of-date
diff. The previews are byte-deterministic (fixed clock, `FORCE_COLOR`,
`REDUCED_MOTION`) so they behave the same locally and in CI.

## House rules

- **TypeScript, erasable syntax only.** No `enum`, `namespace`, parameter
  properties, or `import =` — Node's type stripper only erases, it does not
  transform. Use `import type` / `export type`, and explicit `.ts` extensions on
  relative imports (`verbatimModuleSyntax` is on).
- **Match agent view, or document the divergence.** New behaviour should track
  `claude agents`; a deliberate difference gets a one-line rationale in the code
  and, if user-facing, the README.
- **Types come from opencode's OpenAPI, not guesses.** Wire shapes live in
  `src/types.ts`, grounded in an opencode 1.x server's `curl http://127.0.0.1:4900/doc`;
  2.x shapes are translated in `src/backends/opencode/client-v2.ts`, from opencode
  2.3.2's source (packages/schema, packages/protocol). Where a
  shape is genuinely dynamic, use `unknown` and narrow it. `any` fails
  `test/no-any.test.ts` unless the file is listed there with a reason.
- **Small PRs, one concern each.** Branch, open a PR, squash-merge. `main` is
  protected: both CI checks have to pass. On your first pull request CI waits
  until a maintainer approves the run.
- **Leave a runnable check behind.** Non-trivial logic gets a vitest test. Test
  frames are ANSI-stripped before matching; two stdin writes in one chunk read
  as a single keypress, so tick between them.

## Adding a backend

fleetview drives more than opencode through a `Backend` adapter
(`src/backends/`). A backend implements `prompt` / `attach` (returns
`{argv, env, survivesDetach}`) / `abort` / `rename` / `delete`, a
`capabilities` object so the UI degrades honestly where a backend can't do
something (`rename`, `delete`, `savedReplies`, `serverDispatch`; the last one also
needs `serverClient`), and optionally `fork` / `listMessages` / `shell` /
`respondPermission` / `respondQuestion`, whose absence the UI reports. A
process-backed one (claude/copilot: headless CLI runs whose state is inferred
from a parsed stream) also implements `listSessionsIn` / `dispatch` / `events` and
its normalisers; opencode, the server-backed one, does those over its own client
and SSE stream instead. Copy the closest existing adapter under `src/backends/`
and wire it into `src/backends/index.ts`.

## Reporting bugs and asking for features

Open an issue. For a parity gap, say which agent-view behaviour is missing so it
can be checked against the spec. Security issues go through
[SECURITY.md](SECURITY.md), not a public issue.

## Commits and PRs

Conventional-ish prefixes (`feat:`, `fix:`, `docs:`, `refactor:`, `chore:`),
present tense, describe the behaviour change and why. PR descriptions state what
changed, how it was verified, and any deliberate divergence from agent view.
