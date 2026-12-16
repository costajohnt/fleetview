import { test, expect, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addBackKey, removeBackKey, hasBackKey, enable, disable, planEnable, configDir, STOCK_APP_EXIT } from '../src/opencode-keybind.ts'

const text = (r: ReturnType<typeof addBackKey>) => {
  if (!('text' in r)) throw new Error(`expected an edit, got ${JSON.stringify(r)}`)
  return r.text
}
const appExit = (json: string) => JSON.parse(json).keybinds.app_exit as string

test('an empty config becomes a fresh one holding the stock keys plus left', () => {
  for (const empty of ['', '  \n']) {
    expect(JSON.parse(text(addBackKey(empty)))).toEqual({ keybinds: { app_exit: `${STOCK_APP_EXIT},left` } })
  }
})

test('a config without keybinds gains the block and keeps everything else', () => {
  const out = text(addBackKey('{\n  "$schema": "https://opencode.ai/config.json",\n  "model": "a/b"\n}\n'))
  expect(JSON.parse(out)).toEqual({ $schema: 'https://opencode.ai/config.json', model: 'a/b', keybinds: { app_exit: `${STOCK_APP_EXIT},left` } })
  expect(out.endsWith('\n')).toBe(true)
})

test('keybinds without app_exit gets one, and other bindings are untouched', () => {
  const out = text(addBackKey('{"keybinds":{"leader":"ctrl+x"}}'))
  expect(JSON.parse(out).keybinds).toEqual({ leader: 'ctrl+x', app_exit: `${STOCK_APP_EXIT},left` })
})

test("an existing app_exit is extended, never replaced — the user's own keys stay", () => {
  expect(appExit(text(addBackKey('{"keybinds":{"app_exit":"ctrl+q"}}')))).toBe('ctrl+q,left')
  // "" means no exit keys at all; adding left to it must not resurrect the stock ones.
  expect(appExit(text(addBackKey('{"keybinds":{"app_exit":""}}')))).toBe('left')
})

test('an app_exit that already binds left is left alone; shift+left is a different key', () => {
  expect(addBackKey('{"keybinds":{"app_exit":"ctrl+c, left ,ctrl+d"}}')).toEqual({ unchanged: true })
  expect(hasBackKey('{"keybinds":{"app_exit":"left"}}')).toBe(true)
  expect(appExit(text(addBackKey('{"keybinds":{"app_exit":"shift+left"}}')))).toBe('shift+left,left')
  expect(hasBackKey('{"keybinds":{"app_exit":"ctrl+c"}}')).toBe(false)
  expect(hasBackKey('{}')).toBe(false)
  expect(hasBackKey('')).toBe(false)
})

test("the file's indent and line endings are kept", () => {
  expect(text(addBackKey('{\n\t"model": "a/b"\n}\n')).split('\n')[1]).toBe('\t"model": "a/b",')
  expect(text(addBackKey('{\n    "model": "a/b"\n}\n')).split('\n')[1]).toBe('    "model": "a/b",')
  const crlf = text(addBackKey('{\r\n  "model": "a/b"\r\n}\r\n'))
  expect(crlf.replace(/\r\n/g, '')).not.toContain('\n')
})

test('a config with comments or trailing commas is refused, never rewritten', () => {
  const cases: Record<string, string> = {
    'line comments': '{\n  // mine\n  "model": "a/b"\n}',
    'block comments': '{ /* mine */ "model": "a/b" }',
    'a trailing comma': '{"model": "a/b",}',
    'a BOM': '﻿{"model":"a/b"}',
  }
  for (const [label, src] of Object.entries(cases)) {
    expect(addBackKey(src), label).toHaveProperty('error')
    expect(removeBackKey(src), label).toHaveProperty('error')
  }
})

test('what it cannot place safely is refused with a reason instead of guessed at', () => {
  const cases: Record<string, string> = {
    'a top-level array': '[1,2]',
    'a top-level string': '"x"',
    'keybinds that is not an object': '{"keybinds": "none"}',
    'app_exit that is not a string': '{"keybinds":{"app_exit": ["ctrl+c"]}}',
    'unterminated JSON': '{"model": "oops',
  }
  for (const [label, src] of Object.entries(cases)) expect(addBackKey(src), label).toHaveProperty('error')
})

test('a JSONC file that already binds left is recognised, and a commented-out line is not', () => {
  expect(hasBackKey('{\n  // mine\n  "keybinds": { "app_exit": "ctrl+c,left" }, // x\n}')).toBe(true)
  expect(hasBackKey('{ /* c */ "keybinds": { "app_exit": "left" } }')).toBe(true)
  expect(hasBackKey('{\n  // "keybinds": { "app_exit": "left" }\n  "model": "a/b"\n}')).toBe(false)
  expect(hasBackKey('{\n  "model": "a/b", // no keybinds here\n}')).toBe(false)
})

test('removeBackKey takes only left out and reports nothing-to-do otherwise', () => {
  expect(appExit(text(removeBackKey('{"keybinds":{"app_exit":"ctrl+c,left,ctrl+d"}}')))).toBe('ctrl+c,ctrl+d')
  // Left alone means back to the default, not an app_exit that binds nothing.
  expect(JSON.parse(text(removeBackKey('{"keybinds":{"app_exit":"left","leader":"ctrl+x"}}'))).keybinds).toEqual({ leader: 'ctrl+x' })
  expect(removeBackKey('{"keybinds":{"app_exit":"ctrl+c"}}')).toEqual({ unchanged: true })
  expect(removeBackKey('{"model":"a/b"}')).toEqual({ unchanged: true })
  expect(removeBackKey('{"keybinds":{}}')).toEqual({ unchanged: true })
})

// --- the file ------------------------------------------------------------------------------------

const made: string[] = []
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-keybind-'))
  made.push(dir)
  return dir
}
afterEach(() => {
  while (made.length) rmSync(made.pop()!, { recursive: true, force: true })
})

test('configDir honours XDG_CONFIG_HOME and falls back to ~/.config/opencode', () => {
  expect(configDir({ XDG_CONFIG_HOME: '/x' }, '/home/u')).toBe('/x/opencode')
  expect(configDir({}, '/home/u')).toBe('/home/u/.config/opencode')
})

test('enable creates opencode.json when the user has no config, and disable removes the key again', () => {
  const dir = join(scratch(), 'opencode') // the directory itself does not exist yet
  expect(enable(dir)).toEqual({ status: 'enabled', file: join(dir, 'opencode.json') })
  expect(appExit(readFileSync(join(dir, 'opencode.json'), 'utf8'))).toBe(`${STOCK_APP_EXIT},left`)
  expect(enable(dir).status).toBe('already')
  expect(disable(dir).status).toBe('disabled')
  expect(hasBackKey(readFileSync(join(dir, 'opencode.json'), 'utf8'))).toBe(false)
  expect(disable(dir).status).toBe('nothing')
})

test('planEnable never writes', () => {
  const dir = scratch()
  expect(planEnable(dir)).toEqual({ status: 'enabled', file: join(dir, 'opencode.json') })
  expect(existsSync(join(dir, 'opencode.json'))).toBe(false)
})

test('the stub opencode.jsonc that opencode writes itself is plain JSON, so it is edited and keeps its $schema', () => {
  const dir = scratch()
  writeFileSync(join(dir, 'opencode.jsonc'), '{\n  "$schema": "https://opencode.ai/config.json"\n}\n')
  expect(enable(dir).file).toBe(join(dir, 'opencode.jsonc'))
  expect(existsSync(join(dir, 'opencode.json'))).toBe(false)
  const out = JSON.parse(readFileSync(join(dir, 'opencode.jsonc'), 'utf8'))
  expect(out.$schema).toBe('https://opencode.ai/config.json')
  expect(out.keybinds.app_exit).toBe(`${STOCK_APP_EXIT},left`)
})

test('a commented config is left byte-for-byte alone and reported as unsupported', () => {
  const dir = scratch()
  const file = join(dir, 'opencode.jsonc')
  const src = '{\n  // mine\n  "model": "a/b"\n}\n'
  writeFileSync(file, src)
  expect(planEnable(dir)).toMatchObject({ status: 'unsupported', file })
  expect(enable(dir)).toMatchObject({ status: 'unsupported', file })
  expect(readFileSync(file, 'utf8')).toBe(src)
  // Nothing of ours in it, so undo has nothing to do — and says so rather than "can't edit".
  expect(disable(dir)).toEqual({ status: 'nothing', file })
})

test('a commented config where the user already added left counts as done; undoing it is theirs to do', () => {
  const dir = scratch()
  const file = join(dir, 'opencode.jsonc')
  const src = '{\n  // mine\n  "keybinds": { "app_exit": "ctrl+c,left" }\n}\n'
  writeFileSync(file, src)
  expect(planEnable(dir)).toEqual({ status: 'already', file })
  expect(disable(dir)).toMatchObject({ status: 'unsupported', file })
  expect(readFileSync(file, 'utf8')).toBe(src)
})

test('left already bound in either file counts, wherever it was put', () => {
  const dir = scratch()
  writeFileSync(join(dir, 'opencode.jsonc'), '{}')
  writeFileSync(join(dir, 'opencode.json'), '{"keybinds":{"app_exit":"left"}}')
  expect(planEnable(dir).status).toBe('already')
})

test('an unparseable config is reported, not overwritten', () => {
  const dir = scratch()
  const file = join(dir, 'opencode.json')
  writeFileSync(file, '{"model": ')
  expect(enable(dir)).toMatchObject({ status: 'unsupported', file })
  expect(readFileSync(file, 'utf8')).toBe('{"model": ')
})

test('a symlinked config is written through, and the file keeps its mode', () => {
  const root = scratch()
  const dotfiles = join(root, 'dotfiles')
  const dir = join(root, 'opencode')
  mkdirSync(dotfiles)
  mkdirSync(dir)
  const real = join(dotfiles, 'opencode.json')
  writeFileSync(real, '{"model":"a/b"}')
  chmodSync(real, 0o600)
  symlinkSync(real, join(dir, 'opencode.json'))
  enable(dir)
  expect(lstatSync(join(dir, 'opencode.json')).isSymbolicLink()).toBe(true)
  expect(hasBackKey(readFileSync(real, 'utf8'))).toBe(true)
  expect(statSync(real).mode & 0o777).toBe(0o600)
})
