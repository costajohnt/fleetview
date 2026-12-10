// `←` on an empty prompt goes back to the roster — the one chord fleetview cannot implement itself.
//
// fleetview sits in front of opencode's TUI and cannot tell whether its prompt is empty, so it
// cannot decide whether a `←` is "move the cursor" or "leave". opencode can: its keybind layer
// resolves keys by input context (stock ctrl+d exits on an empty prompt and deletes a character
// otherwise), so binding `left` to `app_exit` inherits exactly that. This file is the setup for it:
// it adds (or removes) `left` in the user's own opencode config, which is the only place the
// binding can live. Verified against opencode 1.18.4, where the attach client reads it.
//
// The config is the user's file, often hand-written JSONC with comments and sometimes a symlink into
// a dotfiles repo, so none of this round-trips it through a parser. The edit is a splice at a
// located offset: every byte outside it comes back unchanged. What the scanner does not fully
// understand it refuses rather than guesses at, and the caller prints the snippet for the user.
import { existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const BACK_KEY = 'left'
// opencode 1.x's stock binding, kept intact when the key is added to a config that has no
// `app_exit` of its own: setting the key replaces the default list, it does not extend it.
export const STOCK_APP_EXIT = 'ctrl+c,ctrl+d,<leader>q'

export type EditResult = { text: string } | { unchanged: true } | { error: string }

type Prop = { key: string; keyStart: number; valueStart: number; valueEnd: number; kind: 'string' | 'object' | 'other' }
type ObjectSpan = { open: number; close: number; props: Prop[] }

// Scans JSONC well enough to find property boundaries: strings (with escapes), `//` and `/* */`
// comments, nested containers, and bare literals. Anything unexpected throws, and every caller turns
// that into an `error` result — the scanner is a locator, not a validator.
class Scanner {
  readonly s: string
  constructor(s: string) {
    this.s = s
  }

  skipTrivia(i: number): number {
    const s = this.s
    for (;;) {
      const c = s[i]
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '﻿') i++
      else if (c === '/' && s[i + 1] === '/') {
        while (i < s.length && s[i] !== '\n') i++
      } else if (c === '/' && s[i + 1] === '*') {
        const end = s.indexOf('*/', i + 2)
        if (end < 0) throw new Error('unterminated comment')
        i = end + 2
      } else return i
    }
  }

  stringEnd(i: number): number {
    const s = this.s
    for (i++; i < s.length; i++) {
      if (s[i] === '\\') i++
      else if (s[i] === '"') return i + 1
      else if (s[i] === '\n') break
    }
    throw new Error('unterminated string')
  }

  // The index just past the value starting at `i` (which must already be past trivia).
  valueEnd(i: number): number {
    const c = this.s[i]
    if (c === '"') return this.stringEnd(i)
    if (c === '{' || c === '[') return this.containerEnd(i)
    const m = /^[A-Za-z0-9+\-.]+/.exec(this.s.slice(i, i + 64))
    if (!m) throw new Error(`unexpected ${JSON.stringify(c ?? 'end of file')}`)
    return i + m[0].length
  }

  containerEnd(i: number): number {
    const s = this.s
    const closer = s[i] === '{' ? '}' : ']'
    for (i = this.skipTrivia(i + 1); ; ) {
      if (s[i] === closer) return i + 1
      if (s[i] === ',') {
        i = this.skipTrivia(i + 1)
        continue
      }
      if (i >= s.length) throw new Error('unterminated object or array')
      i = this.skipTrivia(this.valueEnd(i))
      if (s[i] === ':') i = this.skipTrivia(i + 1) // an object member's value follows its key
    }
  }

  // The members of the object whose `{` is at `open`.
  object(open: number): ObjectSpan {
    const s = this.s
    const props: Prop[] = []
    let i = this.skipTrivia(open + 1)
    while (s[i] !== '}') {
      if (i >= s.length) throw new Error('unterminated object')
      if (s[i] === ',') {
        i = this.skipTrivia(i + 1)
        continue
      }
      if (s[i] !== '"') throw new Error('expected a property name')
      const keyStart = i
      const key = JSON.parse(s.slice(keyStart, (i = this.stringEnd(i)))) as string
      i = this.skipTrivia(i)
      if (s[i] !== ':') throw new Error('expected ":"')
      const valueStart = this.skipTrivia(i + 1)
      const valueEnd = this.valueEnd(valueStart)
      const kind = s[valueStart] === '"' ? 'string' : s[valueStart] === '{' ? 'object' : 'other'
      props.push({ key, keyStart, valueStart, valueEnd, kind })
      i = this.skipTrivia(valueEnd)
    }
    return { open, close: i, props }
  }
}

const find = (span: ObjectSpan, key: string) => span.props.find((p) => p.key === key)

function root(sc: Scanner): ObjectSpan {
  const start = sc.skipTrivia(0)
  if (sc.s[start] !== '{') throw new Error('the top level is not an object')
  const span = sc.object(start)
  if (sc.skipTrivia(span.close + 1) !== sc.s.length) throw new Error('unexpected content after the top-level object')
  return span
}

const eolOf = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n')

const indentOf = (text: string, at: number) => {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1
  const lead = text.slice(lineStart, at)
  return /^[ \t]*$/.test(lead) ? lead : null
}

// Adds `"key": value` as the last member of `span`, in the file's own style: the indent of its last
// member (two spaces per level for an empty object), its line endings, a comma only where one is
// missing. A comment trailing the last member on its own line describes that member, so the new one
// goes after the comment rather than between a member and what it says.
function insertProp(text: string, span: ObjectSpan, key: string, value: string, depthIndent: string): string {
  const member = `${JSON.stringify(key)}: ${value}`
  const eol = eolOf(text)
  const last = span.props.at(-1)
  if (!last) {
    // `{ /* why */ }` has nothing to append after, and dropping the comment is not ours to do.
    if (text.slice(span.open + 1, span.close).trim()) throw new Error('an empty object that holds only a comment')
    return `${text.slice(0, span.open + 1)}${eol}${depthIndent}  ${member}${eol}${depthIndent}${text.slice(span.close)}`
  }
  const indent = indentOf(text, last.keyStart) ?? `${depthIndent}  `
  const next = new Scanner(text).skipTrivia(last.valueEnd)
  // A trailing comma is already there (JSONC allows it) when the next token is one.
  const hasComma = text[next] === ','
  const base = hasComma ? next + 1 : last.valueEnd
  const comment = /^[ \t]*(?:\/\/[^\r\n]*|\/\*[^\r\n]*?\*\/)/.exec(text.slice(base))
  const at = base + (comment ? comment[0].length : 0)
  if (hasComma) return `${text.slice(0, at)}${eol}${indent}${member},${text.slice(at)}`
  return `${text.slice(0, last.valueEnd)},${text.slice(last.valueEnd, at)}${eol}${indent}${member}${text.slice(at)}`
}

const splice = (text: string, from: number, to: number, insert: string) => text.slice(0, from) + insert + text.slice(to)
const keys = (list: string) => list.split(',').map((k) => k.trim()).filter(Boolean)

// The new text for "make ← back out of an attach", or why it cannot be edited safely.
export function addBackKey(text: string): EditResult {
  const value = `${STOCK_APP_EXIT},${BACK_KEY}`
  if (!text.replace(/﻿/g, '').trim()) return { text: `{\n  "keybinds": {\n    "app_exit": ${JSON.stringify(value)}\n  }\n}\n` }
  try {
    const sc = new Scanner(text)
    const top = root(sc)
    const binds = find(top, 'keybinds')
    if (!binds) {
      const eol = eolOf(text)
      return { text: insertProp(text, top, 'keybinds', `{${eol}    "app_exit": ${JSON.stringify(value)}${eol}  }`, '') }
    }
    if (binds.kind !== 'object') return { error: '"keybinds" is not an object' }
    const inner = sc.object(binds.valueStart)
    const exit = find(inner, 'app_exit')
    if (!exit) return { text: insertProp(text, inner, 'app_exit', JSON.stringify(value), indentOf(text, binds.keyStart) ?? '  ') }
    if (exit.kind !== 'string') return { error: '"app_exit" is not a string' }
    const current = JSON.parse(text.slice(exit.valueStart, exit.valueEnd)) as string
    if (keys(current).includes(BACK_KEY)) return { unchanged: true }
    // Extends whatever the user already binds — their keys stay, and so does their ordering.
    return { text: splice(text, exit.valueStart, exit.valueEnd, JSON.stringify(`${current.trim() ? `${current.trim()},` : ''}${BACK_KEY}`)) }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

// The new text for "stop treating ← as leave", leaving everything else the user bound alone.
export function removeBackKey(text: string): EditResult {
  try {
    const sc = new Scanner(text)
    const top = root(sc)
    const binds = find(top, 'keybinds')
    if (!binds || binds.kind !== 'object') return { unchanged: true }
    const exit = find(sc.object(binds.valueStart), 'app_exit')
    if (!exit || exit.kind !== 'string') return { unchanged: true }
    const list = keys(JSON.parse(text.slice(exit.valueStart, exit.valueEnd)) as string)
    if (!list.includes(BACK_KEY)) return { unchanged: true }
    return { text: splice(text, exit.valueStart, exit.valueEnd, JSON.stringify(list.filter((k) => k !== BACK_KEY).join(','))) }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

// True when the config text already binds ← to leave. Unparseable text reads as "no": the caller
// then tries to edit it and gets the real reason from addBackKey.
export function hasBackKey(text: string): boolean {
  return 'unchanged' in addBackKey(text)
}

// --- the file -------------------------------------------------------------------------------------

export const configDir = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()) =>
  join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode')

// Both spellings opencode reads, jsonc first: it is the one a user who bothers with comments made.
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

const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : null)

// What enabling would do, without doing it: the prompt shows the target file and asks first.
export function planEnable(dir: string): SetupOutcome {
  const files = configFiles(dir)
  const existing = files.filter(existsSync)
  if (existing.some((f) => hasBackKey(read(f) ?? ''))) return { status: 'already', file: existing[0] }
  const file = existing[0] ?? files[1]
  const result = addBackKey(read(file) ?? '')
  if ('error' in result) return { status: 'unsupported', file, reason: result.error }
  return { status: 'unchanged' in result ? 'already' : 'enabled', file }
}

export function enable(dir: string): SetupOutcome {
  const plan = planEnable(dir)
  if (plan.status !== 'enabled') return plan
  const result = addBackKey(read(plan.file) ?? '')
  if (!('text' in result)) return { status: 'unsupported', file: plan.file, reason: 'the config changed while editing' }
  // The edit is verified before it is kept: the result must say ← is bound, and a file that was
  // strict JSON must still be. (opencode reads comments even in .json, so only a file that parsed
  // before is held to it.) A splice that fails either would have corrupted the user's config.
  const before = read(plan.file) ?? ''
  if (!hasBackKey(result.text) || (validJson(before) && !validJson(result.text)))
    return { status: 'unsupported', file: plan.file, reason: 'the edit did not verify, so nothing was written' }
  writeConfig(plan.file, result.text)
  return plan
}

export function disable(dir: string): SetupOutcome {
  let first: string | null = null
  let outcome: SetupOutcome | null = null
  for (const file of configFiles(dir).filter(existsSync)) {
    first ??= file
    const result = removeBackKey(read(file) ?? '')
    if ('error' in result) return { status: 'unsupported', file, reason: result.error }
    if ('text' in result) {
      if (validJson(read(file) ?? '') && !validJson(result.text)) return { status: 'unsupported', file, reason: 'the edit did not verify, so nothing was written' }
      writeConfig(file, result.text)
      outcome = { status: 'disabled', file }
    }
  }
  return outcome ?? { status: 'nothing', file: first ?? configFiles(dir)[1] }
}

// Strict JSON, as a before/after pair around an edit: a file that parsed must still parse.
function validJson(text: string) {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}
