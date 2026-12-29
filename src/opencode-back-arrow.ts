// `←` on an empty prompt goes back to the roster, for the opencode sessions fleetview attaches.
//
// fleetview sits in front of opencode's TUI and cannot tell whether its prompt is empty, so it cannot
// decide whether a `←` means "move the cursor" or "leave". opencode can: its keybind layer is enabled
// only while the prompt is empty (stock ctrl+d exits on an empty prompt and deletes a character
// otherwise), so binding `left` to `app_exit` inherits exactly that.
//
// The binding is handed to the one process that needs it. Since 1.2.15 opencode reads TUI keybinds
// from a tui.json and takes an extra one from $OPENCODE_TUI_CONFIG, so fleetview writes a small file
// in its own state dir and sets that variable on the `opencode attach` it spawns. Nothing in the
// user's own opencode config is read for writing or changed, and a standalone `opencode` is
// unaffected — it never sees the variable.
//
// Version-gated, because what `app_exit` means differs by release. Through 1.14.30 opencode checked it
// inside individual dialogs (a cancel, and a permission reject among them), where a bound `left`
// would act on the dialog. By 1.14.46 those checks are gone, and 1.15.10 is the first release
// examined that has the single global layer (enabled while the prompt is empty or unfocused) that
// 1.18.4 has; 1.18.4 is the version this was exercised against (including `←` inside a permission
// prompt, where it still just moves the selection). Anything older, 2.x (which reads `cli.json`, not
// the TUI config), or a version that can't be read gets the environment unchanged.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { atomicWrite, stateDir } from './paths.ts'

export const BACK_KEY = 'left'
// opencode's stock binding (the same through 1.14.30 … 1.19.6): a binding replaces the list rather
// than extending it, so the stock keys have to be restated for `left` to be added to them.
export const STOCK_APP_EXIT = 'ctrl+c,ctrl+d,<leader>q'

export type Version = [number, number, number]
const MIN_VERSION: Version = [1, 15, 10]

export function parseVersion(text: string): Version | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(text.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

// 1.x from the first release known to have the global layer. A prerelease snapshot ("0.0.0-dev-…"),
// 2.x and anything unparseable are not ours to guess about.
export function supportsBackArrow(version: Version | null): boolean {
  if (!version || version[0] !== 1) return false
  for (let i = 0; i < 3; i++) if (version[i] !== MIN_VERSION[i]) return version[i] > MIN_VERSION[i]
  return true
}

// The client's version, asked of the binary that will be run (not the server: they can differ), once
// per command per process — an upgrade mid-session takes effect on the next fleetview.
const memo = new Map<string, Version | null>()
export function opencodeVersion(command = 'opencode'): Version | null {
  if (memo.has(command)) return memo.get(command) ?? null
  const result = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
  const version = result.error || result.status !== 0 ? null : parseVersion(result.stdout)
  memo.set(command, version)
  return version
}

export const opencodeConfigDir = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()) =>
  join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode')

// The user's own `app_exit`, if they set one. A TUI config given through the variable is merged over
// theirs, so a plain `stock + left` would silently replace the keys they chose; extending what they
// have keeps those. tui.json is where opencode keeps keybinds now and opencode.json is where it
// migrates them from, so the first that sets one wins. Read loosely — comments dropped, the string
// looked up — because these files are often JSONC and are only ever read here, never written.
const USER_FILES = ['tui.jsonc', 'tui.json', 'opencode.jsonc', 'opencode.json']
export function userAppExit(dir: string): string | undefined {
  for (const name of USER_FILES) {
    let text: string
    try {
      text = readFileSync(join(dir, name), 'utf8')
    } catch {
      continue
    }
    const bare = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    const m = /"app_exit"\s*:\s*"([^"]*)"/.exec(bare)
    if (m) return m[1]
  }
  return undefined
}

export function tuiConfig(userExit: string | undefined): string {
  const keys = (userExit ?? STOCK_APP_EXIT).split(',').map((k) => k.trim()).filter(Boolean)
  if (!keys.includes(BACK_KEY)) keys.push(BACK_KEY)
  return `${JSON.stringify({ $schema: 'https://opencode.ai/tui.json', keybinds: { app_exit: keys.join(',') } }, null, 2)}\n`
}

export type BackArrowDeps = {
  version?: () => Version | null
  dir?: string
  file?: string
}

// The environment for an `opencode attach`, with ← wired to "back to the roster" when that is safe.
// It returns `env` itself, untouched, whenever it is not: the user has their own TUI config, has opted
// out, uses the FLEETVIEW_BACK_ARROW chord (the two would fight over the key), the version is not one
// this was checked on, or anything at all goes wrong writing the file — an attach must never fail
// for want of a convenience.
export function withBackArrow(env: NodeJS.ProcessEnv, deps: BackArrowDeps = {}): NodeJS.ProcessEnv {
  if (env.OPENCODE_TUI_CONFIG || env.FLEETVIEW_NO_TUI_KEYBIND === '1' || (env.FLEETVIEW_BACK_ARROW ?? env.ROOST_BACK_ARROW) === '1') return env
  const { version = () => opencodeVersion(), dir = opencodeConfigDir(env), file = join(stateDir(), 'opencode-tui.json') } = deps
  try {
    if (!supportsBackArrow(version())) return env
    const text = tuiConfig(userAppExit(dir))
    let current: string | undefined
    try {
      current = readFileSync(file, 'utf8')
    } catch {
      // not written yet
    }
    if (current !== text) atomicWrite(file, text)
    return { ...env, OPENCODE_TUI_CONFIG: file }
  } catch {
    return env
  }
}
