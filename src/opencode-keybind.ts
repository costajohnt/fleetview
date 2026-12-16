// `←` on an empty prompt goes back to the roster — the one chord fleetview cannot implement itself.
//
// fleetview sits in front of opencode's TUI and cannot tell whether its prompt is empty, so it
// cannot decide whether a `←` is "move the cursor" or "leave". opencode can: its keybind layer
// resolves keys by input context (stock ctrl+d exits on an empty prompt and deletes a character
// otherwise), so binding `left` to `app_exit` inherits that. This file is the setup for it: it adds
// (or removes) `left` in the user's own opencode config, which is the only place the binding can
// live. Verified against opencode 1.18.4, where the attach client reads it.
//
// The config is the user's file and is often JSONC. Rewriting it means serialising it, and
// serialising drops comments — so fleetview only rewrites a file that is plain JSON, where there is
// nothing to lose but whitespace (the indent is kept). A config with comments or trailing commas is
// never touched: the caller prints the one-line snippet for the user to paste instead.
import { existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const BACK_KEY = 'left'
// opencode 1.x's stock binding, kept intact when the key is added to a config that has no
// `app_exit` of its own: setting the key replaces the default list, it does not extend it.
export const STOCK_APP_EXIT = 'ctrl+c,ctrl+d,<leader>q'

export type EditResult = { text: string } | { unchanged: true } | { error: string }

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const keys = (list: string) => list.split(',').map((k) => k.trim()).filter(Boolean)

function load(text: string): { doc: Json } | { error: string } {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    return { error: 'it has comments, trailing commas or other JSONC, which fleetview does not rewrite' }
  }
  return isObject(doc) ? { doc } : { error: 'the top level is not an object' }
}

// keybinds and its app_exit, or why they are not what is expected.
function inspect(doc: Json): { binds: Json | undefined; exit: string | undefined } | { error: string } {
  const binds = doc.keybinds
  if (binds !== undefined && !isObject(binds)) return { error: '"keybinds" is not an object' }
  const exit = binds?.app_exit
  if (exit !== undefined && typeof exit !== 'string') return { error: '"app_exit" is not a string' }
  return { binds, exit }
}

// Back to text in the file's own style: its first indent, its line endings.
function render(doc: Json, original: string) {
  const out = `${JSON.stringify(doc, null, /^([ \t]+)"/m.exec(original)?.[1] ?? '  ')}\n`
  return original.includes('\r\n') ? out.replace(/\n/g, '\r\n') : out
}

// The new text for "make ← back out of an attach", or why it cannot be edited safely.
export function addBackKey(text: string): EditResult {
  if (!text.trim()) return { text: render({ keybinds: { app_exit: `${STOCK_APP_EXIT},${BACK_KEY}` } }, '') }
  const loaded = load(text)
  if ('error' in loaded) return loaded
  const found = inspect(loaded.doc)
  if ('error' in found) return found
  if (found.exit !== undefined && keys(found.exit).includes(BACK_KEY)) return { unchanged: true }
  // Extends whatever the user already binds — their keys stay, and so does their ordering.
  const binds = found.binds ?? {}
  binds.app_exit = found.exit === undefined ? `${STOCK_APP_EXIT},${BACK_KEY}` : [...keys(found.exit), BACK_KEY].join(',')
  loaded.doc.keybinds = binds
  return { text: render(loaded.doc, text) }
}

// The new text for "stop treating ← as leave", leaving everything else the user bound alone.
export function removeBackKey(text: string): EditResult {
  const loaded = load(text)
  if ('error' in loaded) return loaded
  const found = inspect(loaded.doc)
  if ('error' in found) return found
  if (!found.binds || found.exit === undefined) return { unchanged: true }
  const list = keys(found.exit)
  if (!list.includes(BACK_KEY)) return { unchanged: true }
  const rest = list.filter((k) => k !== BACK_KEY)
  // Nothing left means the default again, not an app_exit with no keys at all.
  if (rest.length) found.binds.app_exit = rest.join(',')
  else delete found.binds.app_exit
  return { text: render(loaded.doc, text) }
}

// True when the config already binds ← to leave. A JSONC file fleetview won't rewrite can still say
// so — the user followed the printed snippet — so it is read loosely: comments dropped, then the
// app_exit string looked up directly.
export function hasBackKey(text: string): boolean {
  const strict = load(text)
  if ('doc' in strict) {
    const found = inspect(strict.doc)
    return !('error' in found) && found.exit !== undefined && keys(found.exit).includes(BACK_KEY)
  }
  const bare = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const m = /"app_exit"\s*:\s*"([^"]*)"/.exec(bare)
  return m !== null && keys(m[1]).includes(BACK_KEY)
}

// --- the file -------------------------------------------------------------------------------------

export const configDir = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()) =>
  join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode')

// Both spellings opencode reads, jsonc first: opencode creates one itself on first run.
export const configFiles = (dir: string) => [join(dir, 'opencode.jsonc'), join(dir, 'opencode.json')]

export type SetupOutcome =
  | { status: 'enabled' | 'disabled' | 'already' | 'nothing'; file: string }
  | { status: 'unsupported'; file: string; reason: string }

// Writes through a symlink rather than over it (dotfile managers), keeps the file's mode (it can hold
// API keys), and lands atomically so a crash cannot leave a half-written config.
function writeConfig(file: string, text: string) {
  const target = existsSync(file) ? realpathSync(file) : file
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.fleetview.${process.pid}.tmp`
  writeFileSync(tmp, text, { mode: existsSync(target) ? statSync(target).mode & 0o777 : 0o644 })
  renameSync(tmp, target)
}

const slurp = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '')

// What enabling would do, without doing it: the prompt shows the target file and asks first.
export function planEnable(dir: string): SetupOutcome {
  const files = configFiles(dir)
  const existing = files.filter(existsSync)
  if (existing.some((f) => hasBackKey(slurp(f)))) return { status: 'already', file: existing[0] }
  const file = existing[0] ?? files[1]
  const result = addBackKey(slurp(file))
  if ('error' in result) return { status: 'unsupported', file, reason: result.error }
  return { status: 'unchanged' in result ? 'already' : 'enabled', file }
}

export function enable(dir: string): SetupOutcome {
  const plan = planEnable(dir)
  if (plan.status !== 'enabled') return plan
  const result = addBackKey(slurp(plan.file))
  // Verified before it is kept: the text about to replace the user's config must say ← is bound.
  if (!('text' in result) || !hasBackKey(result.text)) return { status: 'unsupported', file: plan.file, reason: 'the edit did not verify, so nothing was written' }
  writeConfig(plan.file, result.text)
  return plan
}

export function disable(dir: string): SetupOutcome {
  let first: string | null = null
  let outcome: SetupOutcome | null = null
  for (const file of configFiles(dir).filter(existsSync)) {
    first ??= file
    const text = slurp(file)
    if (!hasBackKey(text)) continue // nothing of ours here, whatever else the file holds
    const result = removeBackKey(text)
    if (!('text' in result)) return { status: 'unsupported', file, reason: 'error' in result ? result.error : 'the edit did not apply' }
    writeConfig(file, result.text)
    outcome = { status: 'disabled', file }
  }
  return outcome ?? { status: 'nothing', file: first ?? configFiles(dir)[1] }
}
