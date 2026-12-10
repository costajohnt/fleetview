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
    const out = text(addBackKey(empty))
    expect(JSON.parse(out)).toEqual({ keybinds: { app_exit: `${STOCK_APP_EXIT},left` } })
  }
})

test('a config without keybinds gains the block and keeps everything else', () => {
  const src = '{\n  "theme": "tokyonight",\n  "model": "a/b"\n}\n'
  const out = text(addBackKey(src))
  expect(JSON.parse(out)).toEqual({ theme: 'tokyonight', model: 'a/b', keybinds: { app_exit: `${STOCK_APP_EXIT},left` } })
  expect(out.startsWith('{\n  "theme": "tokyonight",\n  "model": "a/b",\n  "keybinds"')).toBe(true)
})

test('keybinds without app_exit gets one, and other bindings are untouched', () => {
  const src = '{\n  "keybinds": {\n    "leader": "ctrl+x"\n  }\n}'
  const out = text(addBackKey(src))
  expect(JSON.parse(out).keybinds).toEqual({ leader: 'ctrl+x', app_exit: `${STOCK_APP_EXIT},left` })
  expect(out).toContain('    "leader": "ctrl+x",\n    "app_exit"')
})

test("an existing app_exit is extended, never replaced — the user's own keys stay", () => {
  const out = text(addBackKey('{"keybinds":{"app_exit":"ctrl+q"}}'))
  expect(appExit(out)).toBe('ctrl+q,left')
  expect(out).toBe('{"keybinds":{"app_exit":"ctrl+q,left"}}')
})

test('an app_exit that already binds left is left alone; shift+left is a different key', () => {
  expect('unchanged' in addBackKey('{"keybinds":{"app_exit":"ctrl+c, left ,ctrl+d"}}')).toBe(true)
  expect(hasBackKey('{"keybinds":{"app_exit":"left"}}')).toBe(true)
  expect(appExit(text(addBackKey('{"keybinds":{"app_exit":"shift+left"}}')))).toBe('shift+left,left')
  expect(hasBackKey('{"keybinds":{"app_exit":"ctrl+c"}}')).toBe(false)
  expect(hasBackKey('{}')).toBe(false)
})

test('JSONC comments, trailing commas and odd formatting come through byte-for-byte outside the edit', () => {
  const src = `// my opencode config
{
  /* the model */ "model": "a/b", // pinned
  "keybinds": {
    // leave this alone
    "leader": "ctrl+x", // leader
  },
  "note": "https://example.com/{not} // a url",
}
`
  const out = text(addBackKey(src))
  expect(out).toContain('// my opencode config')
  expect(out).toContain('/* the model */ "model": "a/b", // pinned')
  expect(out).toContain('// leave this alone')
  expect(out).toContain('"note": "https://example.com/{not} // a url",')
  // The trailing comment still belongs to "leader": the new member goes after it.
  expect(out).toMatch(/"leader": "ctrl\+x", \/\/ leader\n    "app_exit": "[^"]+",\n/)
  expect(hasBackKey(out)).toBe(true)
  // Removing what was added restores the original app_exit state without touching the comments.
  expect(hasBackKey(text(removeBackKey(out)))).toBe(false)
})

test('a trailing comma on the last member does not produce a double comma', () => {
  const out = text(addBackKey('{\n  "model": "a/b",\n}'))
  expect(out).not.toMatch(/,\s*,/)
  expect(hasBackKey(out)).toBe(true)
})

test('a comment trailing a last member with no trailing comma stays with that member', () => {
  const out = text(addBackKey('{\n  "model": "a/b" // pinned\n}'))
  expect(out).toContain('"model": "a/b", // pinned\n  "keybinds"')
  expect(hasBackKey(out)).toBe(true)
})

test('CRLF files get CRLF lines, not a mix', () => {
  const out = text(addBackKey('{\r\n  "model": "a/b"\r\n}\r\n'))
  expect(out.replace(/\r\n/g, '')).not.toContain('\n')
})

test('an empty object, with or without whitespace, takes the member', () => {
  for (const src of ['{}', '{ }', '{\n}\n']) expect(appExit(text(addBackKey(src)))).toBe(`${STOCK_APP_EXIT},left`)
  expect(appExit(text(addBackKey('{"keybinds":{}}')))).toBe(`${STOCK_APP_EXIT},left`)
})

test('what it cannot place safely is refused with a reason instead of guessed at', () => {
  const cases: Record<string, string> = {
    'a top-level array': '[1,2]',
    'keybinds that is not an object': '{"keybinds": "none"}',
    'app_exit that is not a string': '{"keybinds":{"app_exit": ["ctrl+c"]}}',
    'an unterminated string': '{"model": "oops',
    'an unterminated object': '{"a": {"b": 1}',
    'trailing garbage': '{} {}',
    'a comment-only empty object': '{ /* later */ }',
    'no object at all': '// just a comment',
  }
  for (const [label, src] of Object.entries(cases)) expect(addBackKey(src), label).toHaveProperty('error')
})

test('removeBackKey takes only left out and reports nothing-to-do otherwise', () => {
  expect(appExit(text(removeBackKey('{"keybinds":{"app_exit":"ctrl+c,left,ctrl+d"}}')))).toBe('ctrl+c,ctrl+d')
  expect(removeBackKey('{"keybinds":{"app_exit":"ctrl+c"}}')).toEqual({ unchanged: true })
  expect(removeBackKey('{"model":"a/b"}')).toEqual({ unchanged: true })
  expect(removeBackKey('{"keybinds":{}}')).toEqual({ unchanged: true })
  expect(removeBackKey('not json')).toHaveProperty('error')
})

test('a UTF-8 BOM at the start of the file is tolerated', () => {
  expect(hasBackKey(text(addBackKey('﻿{"model":"a/b"}')))).toBe(true)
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

test('an existing opencode.jsonc is the file edited, and its comments survive', () => {
  const dir = scratch()
  writeFileSync(join(dir, 'opencode.jsonc'), '{\n  // mine\n  "model": "a/b"\n}\n')
  expect(enable(dir).file).toBe(join(dir, 'opencode.jsonc'))
  expect(existsSync(join(dir, 'opencode.json'))).toBe(false)
  expect(readFileSync(join(dir, 'opencode.jsonc'), 'utf8')).toContain('// mine')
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

test('disable leaves a config it cannot read alone and says why', () => {
  const dir = scratch()
  writeFileSync(join(dir, 'opencode.json'), '[')
  expect(disable(dir)).toMatchObject({ status: 'unsupported' })
})
