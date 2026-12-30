// `←` on an empty prompt goes back to the roster, for the opencode sessions fleetview attaches.
//
// fleetview sits in front of opencode's TUI and cannot tell whether its prompt is empty, so it cannot
// decide whether a `←` means "move the cursor" or "leave". opencode can: its exit keybind is enabled
// only while the prompt is empty (stock ctrl+d exits on an empty prompt and deletes a character
// otherwise), so binding `left` to it inherits exactly that.
//
// The binding is handed to the one process that needs it, through that opencode's own override, and
// never by editing the user's config. A standalone `opencode` never sees it.
//
//  - 1.x: since 1.2.15 opencode reads TUI keybinds from a tui.json and takes an extra one from
//    $OPENCODE_TUI_CONFIG, so fleetview writes a small file in its own state dir and points that
//    variable at it for the `opencode attach` it spawns. The binding is `app_exit`.
//  - 2.x: the TUI reads its config from cli.json instead, and $OPENCODE_CLI_CONFIG_CONTENT is a JSON
//    overlay merged over it (the overlay wins, other keys of the user's file survive). Nothing is
//    written. The binding is `app.exit`: 2.x's own name for it, and it is not translated here — the
//    old `app_exit` spelling is silently ignored. $OPENCODE_CONFIG_DIR is deliberately not used: in
//    2.x it replaces the whole config directory rather than adding to it.
//
// Version-gated, because what the exit keybind means differs by release. 1.x: through 1.14.30
// opencode checked it inside individual dialogs (a cancel, and a permission reject among them), where
// a bound `left` would act on the dialog. By 1.14.46 those checks are gone, and 1.15.10 is the first
// release examined that has the single global layer (enabled while the prompt is empty or unfocused)
// that 1.18.4 has. 2.x: 2.0.6 is the first tag whose source reads the overlay (2.0.5 and older don't,
// and the app.exit layer is the same from 2.0.0 on). The behaviour was exercised on release builds of
// 1.18.4, 2.2.0, 2.3.2, 2.6.7 and 2.7.0, and on 2.0.6, 2.1.0 and 2.1.4 run from source (those tags
// have no release binaries), including `←` inside a permission prompt, where it still just moves the
// selection, and the question form, which it doesn't dismiss, plus the command-palette dialogs.
// Anything older, or a version that can't be read, gets the environment unchanged; and a 2.x that
// rejects the overlay ignores it (checked on 2.7.0: a wrong name, a wrong value and malformed JSON all
// leave the TUI starting normally with its default keys).
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { atomicWrite, stateDir } from './paths.ts'

export const BACK_KEY = 'left'
// opencode's stock binding (the same through 1.14.30 … 1.19.6, and as `app.exit` in 2.0.0 … 2.7.0): a
// binding replaces the list rather than extending it, so the stock keys have to be restated for
// `left` to be added to them.
export const STOCK_APP_EXIT = 'ctrl+c,ctrl+d,<leader>q'

export type Version = [number, number, number]
const MIN_1X: Version = [1, 15, 10]
const MIN_2X: Version = [2, 0, 6]

// `opencode --version` prints "1.18.4" on 1.x and "opencode v2.7.0" on 2.x. A prerelease or snapshot
// ("0.0.0-dev-…", "1.18.4-beta") is not a release anyone checked, so it does not parse.
export function parseVersion(text: string): Version | null {
  const m = /^(?:opencode\s+)?v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

const atLeast = (version: Version, min: Version) => {
  for (let i = 0; i < 3; i++) if (version[i] !== min[i]) return version[i] > min[i]
  return true
}

export type Mechanism = 'tui-file' | 'cli-content'
// How this client takes the binding, or null when it is not a release this was checked on.
export function mechanism(version: Version | null): Mechanism | null {
  if (!version) return null
  if (version[0] === 1 && atLeast(version, MIN_1X)) return 'tui-file'
  if (version[0] === 2 && atLeast(version, MIN_2X)) return 'cli-content'
  return null
}

export const supportsBackArrow = (version: Version | null) => mechanism(version) !== null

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

// 2.x's config directory: $OPENCODE_CONFIG_DIR when set (there it replaces the default), else the same
// place 1.x uses.
export const cliConfigDir = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()) =>
  env.OPENCODE_CONFIG_DIR || opencodeConfigDir(env, home)

// JSON with comments and trailing commas, which is what opencode's own configs are. Comments and a
// comma before a closer are dropped by a scan that knows where strings are — a "//" inside "https://…"
// is text, not a comment. undefined when it still isn't JSON. Read-only: these files are the user's.
export function parseJsonc(text: string): unknown {
  let bare = ''
  for (let i = 0; i < text.length; ) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      bare += text.slice(i, j + 1)
      i = j + 1
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 2
    } else {
      bare += c
      i++
    }
  }
  let json = ''
  for (let i = 0; i < bare.length; ) {
    const c = bare[i]
    if (c === '"') {
      let j = i + 1
      while (j < bare.length && bare[j] !== '"') j += bare[j] === '\\' ? 2 : 1
      json += bare.slice(i, j + 1)
      i = j + 1
    } else if (c === ',' && /^\s*[}\]]/.test(bare.slice(i + 1))) {
      i++
    } else {
      json += c
      i++
    }
  }
  try {
    return JSON.parse(json)
  } catch {
    return undefined
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

// undefined when the file is missing; null when it is there but is not an object opencode would read.
function readJsonc(path: string): Record<string, unknown> | null | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null
  }
  const parsed = parseJsonc(text)
  return isRecord(parsed) ? parsed : null
}

// What the user has bound to exit on 1.x, in whatever shape they wrote it (a string, an array, an
// object, or `false`). A TUI config given through the variable is merged over theirs, so a plain
// `stock + left` would silently replace the keys they chose; extending what they have keeps those.
// tui.json is where opencode keeps keybinds now and opencode.json is where it migrates them from, so
// the first that sets one wins.
const USER_FILES = ['tui.jsonc', 'tui.json', 'opencode.jsonc', 'opencode.json']
export function userAppExit(dir: string): UserExit {
  for (const name of USER_FILES) {
    const keybinds = readJsonc(join(dir, name))?.keybinds
    const value = isRecord(keybinds) ? keybinds.app_exit : undefined
    if (value !== undefined) return { kind: 'value', value }
  }
  return { kind: 'none' }
}

// "none" in a list disables that entry rather than being a key called none.
const keyList = (value: string) => value.split(',').map((k) => k.trim()).filter((k) => k && k !== 'none')

// The TUI config fleetview hands 1.x, or null when there is nothing to add (see extendedExit).
export function tuiConfig(user: UserExit): string | null {
  const exit = extendedExit(user)
  return exit === null ? null : `${JSON.stringify({ $schema: 'https://opencode.ai/tui.json', keybinds: { app_exit: exit } }, null, 2)}\n`
}

// What the user has bound to exit on 2.x. A cli.json wins; with none, the tui.json that 2.x migrates
// into one on its first run (which is where a user coming from 1.x has it). `unreadable` — the file is
// there but opencode would not read it either — means touch nothing.
export type UserExit = { kind: 'none' } | { kind: 'value'; value: unknown } | { kind: 'unreadable' }
export function userCliAppExit(dir: string): UserExit {
  const cli = readJsonc(join(dir, 'cli.json'))
  if (cli === null) return { kind: 'unreadable' }
  if (cli !== undefined) {
    const keybinds = cli.keybinds
    if (keybinds === undefined) return { kind: 'none' }
    if (!isRecord(keybinds)) return { kind: 'unreadable' }
    const value = keybinds['app.exit'] ?? keybinds.app_exit // app_exit: a legacy spelling 2.x rewrites on load
    return value === undefined ? { kind: 'none' } : { kind: 'value', value }
  }
  const legacy = readJsonc(join(dir, 'tui.json'))
  const value = isRecord(legacy?.keybinds) ? legacy.keybinds.app_exit : undefined
  return value === undefined ? { kind: 'none' } : { kind: 'value', value }
}

const hasLeft = (item: unknown): boolean =>
  typeof item === 'string' ? keyList(item).includes(BACK_KEY) : isRecord(item) && (item.key === BACK_KEY || item.name === BACK_KEY)

// The `app.exit` value that is the user's own plus `left`, in the shape they wrote it (a string stays a
// string, an array an array — items are kept verbatim, so a binding with options keeps them). null when
// nothing needs adding: they already bind it, or the value is not something to build on.
export function extendedExit(user: UserExit): string | unknown[] | null {
  if (user.kind === 'unreadable') return null
  if (user.kind === 'none') return `${STOCK_APP_EXIT},${BACK_KEY}`
  const { value } = user
  // Exit keys turned off: nothing to extend, and `left` alone must not resurrect the stock ones.
  if (value === false) return BACK_KEY
  if (typeof value === 'string') {
    const keys = keyList(value)
    return keys.includes(BACK_KEY) ? null : [...keys, BACK_KEY].join(',')
  }
  if (Array.isArray(value)) return value.some(hasLeft) ? null : [...value, BACK_KEY]
  if (isRecord(value)) return hasLeft(value) ? null : [value, BACK_KEY]
  return null
}

export function cliOverlay(user: UserExit): string | null {
  const exit = extendedExit(user)
  return exit === null ? null : JSON.stringify({ keybinds: { 'app.exit': exit } })
}

export type BackArrowDeps = {
  version?: () => Version | null
  dir?: string // 1.x: where the user's opencode config lives
  file?: string // 1.x: the TUI config fleetview writes
  cliDir?: string // 2.x: where the user's cli.json lives
}

// The environment for an opencode attach, with ← wired to "back to the roster" when that is safe. It
// returns `env` itself, untouched, whenever it is not: the user has their own override, has opted out,
// uses the FLEETVIEW_BACK_ARROW chord (the two would fight over the key), the version is not one this
// was checked on, or anything at all goes wrong — an attach must never fail for want of a convenience.
export function withBackArrow(env: NodeJS.ProcessEnv, deps: BackArrowDeps = {}): NodeJS.ProcessEnv {
  if (env.FLEETVIEW_NO_TUI_KEYBIND === '1' || (env.FLEETVIEW_BACK_ARROW ?? env.ROOST_BACK_ARROW) === '1') return env
  const { version = () => opencodeVersion() } = deps
  try {
    const how = mechanism(version())
    if (how === 'tui-file') {
      if (env.OPENCODE_TUI_CONFIG) return env
      const { dir = opencodeConfigDir(env), file = join(stateDir(), 'opencode-tui.json') } = deps
      const text = tuiConfig(userAppExit(dir))
      if (text === null) return env
      let current: string | undefined
      try {
        current = readFileSync(file, 'utf8')
      } catch {
        // not written yet
      }
      if (current !== text) atomicWrite(file, text)
      return { ...env, OPENCODE_TUI_CONFIG: file }
    }
    if (how === 'cli-content') {
      if (env.OPENCODE_CLI_CONFIG_CONTENT) return env
      const overlay = cliOverlay(userCliAppExit(deps.cliDir ?? cliConfigDir(env)))
      return overlay === null ? env : { ...env, OPENCODE_CLI_CONFIG_CONTENT: overlay }
    }
    return env
  } catch {
    return env
  }
}
