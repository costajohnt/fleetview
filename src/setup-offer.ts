// Offering the `←`-to-go-back keybind (opencode-keybind.ts), once, on the normal screen before the
// roster takes over — and `fleetview setup` for doing or undoing it on purpose.
//
// It edits a file that belongs to opencode, so it asks first, says exactly which file, and never
// asks twice: whatever the answer was is remembered in fleetview's own state dir. Nothing here runs
// off the roster path (ls, status and the other shell commands stay silent), and nothing here runs
// without a terminal to answer on.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { atomicWrite, stateDir } from './paths.ts'
import { configDir, disable, enable, planEnable } from './opencode-keybind.ts'
import type { SetupOutcome } from './opencode-keybind.ts'

export const defaultSetupFile = () => join(stateDir(), 'setup.json')

// 'accepted' and 'declined' are both final. A user who wants the other answer later has
// `fleetview setup` / `fleetview setup --undo`, which is why the prompt names them.
export type SetupState = { backArrow?: 'accepted' | 'declined' }

export function loadSetup(file: string): SetupState {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {} // missing or damaged: the worst case is being asked once more
  }
}

const remember = (file: string, backArrow: 'accepted' | 'declined') => {
  try {
    atomicWrite(file, JSON.stringify({ ...loadSetup(file), backArrow }, null, 2))
  } catch {
    // an unwritable state dir costs a repeated question, never a failed start
  }
}

const tilde = (path: string) => (process.env.HOME && path.startsWith(process.env.HOME) ? `~${path.slice(process.env.HOME.length)}` : path)

const MANUAL = `  { "keybinds": { "app_exit": "ctrl+c,ctrl+d,<leader>q,left" } }`

// Said after a successful enable. On opencode 1.x the attach client reads the keybind, so the next
// attach has it; a 2.x install may read it in the service instead, hence the second sentence.
const ENABLED = (file: string) =>
  `fleetview: ← on an empty opencode prompt now returns to the roster (added "left" to app_exit in ${tilde(file)}).\n` +
  `  Applies from the next attach; if ← does nothing, restart the opencode server (opencode 2.x: \`opencode service restart\`).\n` +
  `  Undo with \`fleetview setup --undo\`.`

export type OfferDeps = {
  // Whether the opencode CLI is on PATH — the keybind is for opencode attaches only.
  opencodeInstalled: boolean
  interactive?: boolean
  env?: NodeJS.ProcessEnv
  dir?: string
  stateFile?: string
  // Resolves the typed answer, or null when there was nobody to ask (EOF).
  ask?: (question: string) => Promise<string | null>
  log?: (line: string) => void
}

// Terminal readline, on the normal screen. Ctrl+C here quits like it does everywhere else.
export async function askLine(question: string): Promise<string | null> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return await new Promise<string | null>((resolve) => {
      rl.once('close', () => resolve(null))
      rl.once('SIGINT', () => {
        rl.close()
        process.exit(130)
      })
      rl.question(question).then(resolve)
    })
  } finally {
    rl.close()
  }
}

// Asks at most once per machine. Returns without a word whenever the offer does not apply.
export async function offerBackArrow({
  opencodeInstalled,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  env = process.env,
  dir = configDir(env),
  stateFile = defaultSetupFile(),
  ask = askLine,
  log = console.log,
}: OfferDeps): Promise<void> {
  if (!opencodeInstalled || !interactive) return
  // FLEETVIEW_BACK_ARROW makes every ← a detach chord; the keybind would fight it for the same key.
  if ((env.FLEETVIEW_BACK_ARROW ?? env.ROOST_BACK_ARROW) === '1' || env.FLEETVIEW_NO_SETUP_PROMPT === '1') return
  if (loadSetup(stateFile).backArrow) return
  const plan = planEnable(dir)
  if (plan.status === 'already') return remember(stateFile, 'accepted')
  if (plan.status === 'unsupported') {
    // Say so once and stop: a config we cannot edit safely is the user's to edit, and asking again
    // every launch would only repeat this.
    log(`fleetview: can't safely edit ${tilde(plan.file)} (${plan.reason}). To make ← on an empty opencode prompt return to the roster, merge this into it:\n${MANUAL}`)
    return remember(stateFile, 'declined')
  }
  const answer = await ask(
    `fleetview can make ← on an empty opencode prompt return to this roster, as Claude Code's agent view does.\n` +
      `That adds "left" to app_exit in ${tilde(plan.file)}, so standalone opencode will also exit on ← from an empty prompt.\n` +
      `Enable it? [y/N] (asked once; later: \`fleetview setup\` / \`fleetview setup --undo\`) `,
  )
  // No answer at all (EOF) is not a decision, so it is not remembered.
  if (answer === null) return
  if (!/^y(es)?$/i.test(answer.trim())) return remember(stateFile, 'declined')
  const outcome = enable(dir)
  if (outcome.status === 'enabled') {
    remember(stateFile, 'accepted')
    log(ENABLED(outcome.file))
  } else log(describe(outcome))
}

function describe(outcome: SetupOutcome, undo = false): string {
  const file = tilde(outcome.file)
  switch (outcome.status) {
    case 'enabled':
      return ENABLED(outcome.file)
    case 'already':
      return `fleetview: ← already returns to the roster from an empty opencode prompt (${file}).`
    case 'disabled':
      return `fleetview: removed "left" from app_exit in ${file}. ← no longer leaves an attached opencode session.`
    case 'nothing':
      return `fleetview: nothing to undo — "left" isn't bound to app_exit in ${file}.`
    case 'unsupported':
      return undo
        ? `fleetview: can't safely edit ${file} (${outcome.reason}). Remove "left" from its app_exit yourself.`
        : `fleetview: can't safely edit ${file} (${outcome.reason}). Merge this into it yourself:\n${MANUAL}`
  }
}

// `fleetview setup` / `fleetview setup --undo`: the same edit without the question, since typing the
// command is the question. Sets the exit code when the file could not be edited.
export function runSetup(
  { undo = false }: { undo?: boolean },
  { dir = configDir(), stateFile = defaultSetupFile(), log = console.log, setExitCode = (code: number) => void (process.exitCode = code) } = {},
) {
  const outcome = undo ? disable(dir) : enable(dir)
  log(describe(outcome, undo))
  if (outcome.status === 'unsupported') return setExitCode(1)
  // Whichever way it was done on purpose, the first-run question has been answered.
  remember(stateFile, undo ? 'declined' : 'accepted')
}
