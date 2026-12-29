import { test, expect, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  opencodeConfigDir,
  opencodeVersion,
  parseVersion,
  supportsBackArrow,
  tuiConfig,
  userAppExit,
  withBackArrow,
  STOCK_APP_EXIT,
} from '../src/opencode-back-arrow.ts'

const made: string[] = []
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-backarrow-'))
  made.push(dir)
  return dir
}
afterEach(() => {
  while (made.length) rmSync(made.pop()!, { recursive: true, force: true })
})
const appExit = (text: string) => JSON.parse(text).keybinds.app_exit as string

test('only plain x.y.z versions parse', () => {
  expect(parseVersion('1.18.4\n')).toEqual([1, 18, 4])
  for (const bad of ['', 'opencode 1.18.4', '1.18', '0.0.0-dev-202611170722', '1.18.4-beta', 'v1.18.4']) expect(parseVersion(bad), bad).toBeNull()
})

test('the version floor: 1.15.10 and later 1.x, nothing else', () => {
  const yes = ['1.15.10', '1.15.11', '1.16.0', '1.18.4', '1.19.6', '1.99.0']
  const no = ['1.15.9', '1.14.46', '1.14.30', '1.2.15', '1.0.0', '2.0.0', '2.3.2', '0.0.0']
  for (const v of yes) expect(supportsBackArrow(parseVersion(v)), v).toBe(true)
  for (const v of no) expect(supportsBackArrow(parseVersion(v)), v).toBe(false)
  expect(supportsBackArrow(null)).toBe(false)
})

test('a command that does not exist has no version, and does not throw', () => {
  expect(opencodeVersion('fleetview-test-no-such-command-xyz')).toBeNull()
})

test('the generated TUI config is stock keys plus left, as opencode.ai/tui.json', () => {
  const parsed = JSON.parse(tuiConfig(undefined))
  expect(parsed).toEqual({ $schema: 'https://opencode.ai/tui.json', keybinds: { app_exit: `${STOCK_APP_EXIT},left` } })
  expect(tuiConfig(undefined).endsWith('\n')).toBe(true)
})

test("a user's own app_exit is extended, not replaced, and left is never listed twice", () => {
  expect(appExit(tuiConfig('ctrl+q'))).toBe('ctrl+q,left')
  expect(appExit(tuiConfig(' ctrl+q , ctrl+d '))).toBe('ctrl+q,ctrl+d,left')
  expect(appExit(tuiConfig('ctrl+c,left'))).toBe('ctrl+c,left')
  // An explicitly empty list means no exit keys at all; adding left must not resurrect the stock ones.
  expect(appExit(tuiConfig(''))).toBe('left')
})

test('userAppExit finds the keybind where opencode keeps it, tui.json before the file it migrates from', () => {
  const dir = scratch()
  expect(userAppExit(dir)).toBeUndefined()
  writeFileSync(join(dir, 'opencode.json'), '{"keybinds":{"app_exit":"ctrl+o"}}')
  expect(userAppExit(dir)).toBe('ctrl+o')
  writeFileSync(join(dir, 'tui.json'), '{"keybinds":{"app_exit":"ctrl+t"}}')
  expect(userAppExit(dir)).toBe('ctrl+t')
})

test('userAppExit reads JSONC and ignores a commented-out binding', () => {
  const dir = scratch()
  writeFileSync(join(dir, 'tui.jsonc'), '{\n  // "app_exit": "ctrl+x"\n  /* "app_exit": "ctrl+y" */\n  "keybinds": { "app_exit": "ctrl+z" }, // mine\n}\n')
  expect(userAppExit(dir)).toBe('ctrl+z')
  writeFileSync(join(dir, 'tui.jsonc'), '{\n  // "app_exit": "ctrl+x"\n}\n')
  expect(userAppExit(dir)).toBeUndefined()
})

test('opencodeConfigDir honours XDG_CONFIG_HOME and falls back to ~/.config/opencode', () => {
  expect(opencodeConfigDir({ XDG_CONFIG_HOME: '/x' }, '/home/u')).toBe('/x/opencode')
  expect(opencodeConfigDir({}, '/home/u')).toBe('/home/u/.config/opencode')
})

// A rig: a state file and a config dir in a throwaway root, and an opencode of a chosen version.
function rig(version: string | null = '1.18.4') {
  const root = scratch()
  const dir = join(root, 'opencode')
  mkdirSync(dir)
  const file = join(root, 'state', 'opencode-tui.json')
  return { root, dir, file, deps: { version: () => (version ? parseVersion(version) : null), dir, file } }
}

test('a supported opencode gets OPENCODE_TUI_CONFIG pointing at a file that binds left', () => {
  const r = rig()
  const env = { PATH: '/bin', OPENCODE_SERVER_PASSWORD: 'pw' }
  const out = withBackArrow(env, r.deps)
  expect(out.OPENCODE_TUI_CONFIG).toBe(r.file)
  expect(appExit(readFileSync(r.file, 'utf8'))).toBe(`${STOCK_APP_EXIT},left`)
  // Everything else — the password the attach client needs included — passes through, and the input is not mutated.
  expect(out).toMatchObject({ PATH: '/bin', OPENCODE_SERVER_PASSWORD: 'pw' })
  expect(env).toEqual({ PATH: '/bin', OPENCODE_SERVER_PASSWORD: 'pw' })
})

test("it extends the user's own app_exit and never touches their config", () => {
  const r = rig()
  const theirs = '{\n  // mine\n  "keybinds": { "app_exit": "ctrl+q" }\n}\n'
  writeFileSync(join(r.dir, 'tui.jsonc'), theirs)
  withBackArrow({}, r.deps)
  expect(appExit(readFileSync(r.file, 'utf8'))).toBe('ctrl+q,left')
  expect(readFileSync(join(r.dir, 'tui.jsonc'), 'utf8')).toBe(theirs)
  expect(existsSync(join(r.dir, 'opencode.json'))).toBe(false)
})

test('the file is rewritten only when its content changes', () => {
  const r = rig()
  withBackArrow({}, r.deps)
  // atomicWrite renames a fresh file into place, so any rewrite shows up as a new inode.
  const inode = statSync(r.file).ino
  expect(withBackArrow({}, r.deps).OPENCODE_TUI_CONFIG).toBe(r.file)
  expect(statSync(r.file).ino).toBe(inode)
  writeFileSync(join(r.dir, 'tui.json'), '{"keybinds":{"app_exit":"ctrl+q"}}')
  withBackArrow({}, r.deps)
  expect(statSync(r.file).ino).not.toBe(inode)
  expect(appExit(readFileSync(r.file, 'utf8'))).toBe('ctrl+q,left') // a changed config is picked up on the next attach
})

test('versions outside the checked range get the environment back untouched', () => {
  for (const v of ['1.15.9', '1.2.15', '2.3.2', '0.0.0', null]) {
    const r = rig(v)
    const env = { PATH: '/bin' }
    expect(withBackArrow(env, r.deps), String(v)).toBe(env)
    expect(existsSync(r.file), String(v)).toBe(false)
  }
})

test('every opt-out leaves the environment alone', () => {
  const cases: Record<string, NodeJS.ProcessEnv> = {
    'the user has their own TUI config': { OPENCODE_TUI_CONFIG: '/mine/tui.json' },
    'FLEETVIEW_NO_TUI_KEYBIND=1': { FLEETVIEW_NO_TUI_KEYBIND: '1' },
    'FLEETVIEW_BACK_ARROW=1 owns the key': { FLEETVIEW_BACK_ARROW: '1' },
    'the old ROOST_BACK_ARROW spelling': { ROOST_BACK_ARROW: '1' },
  }
  for (const [label, env] of Object.entries(cases)) {
    const r = rig()
    expect(withBackArrow(env, r.deps), label).toBe(env)
    expect(existsSync(r.file), label).toBe(false)
  }
})

test('a user-set OPENCODE_TUI_CONFIG is never replaced', () => {
  const r = rig()
  expect(withBackArrow({ OPENCODE_TUI_CONFIG: '/mine/tui.json' }, r.deps).OPENCODE_TUI_CONFIG).toBe('/mine/tui.json')
})

test('FLEETVIEW_NO_TUI_KEYBIND=0 or an empty value is not an opt-out', () => {
  for (const value of ['0', '']) expect(withBackArrow({ FLEETVIEW_NO_TUI_KEYBIND: value }, rig().deps).OPENCODE_TUI_CONFIG).toBeTruthy()
})

test('a state dir that cannot be written costs the keybind, never the attach', () => {
  const r = rig()
  writeFileSync(join(r.root, 'state'), 'a file where the directory should be')
  const env = { PATH: '/bin' }
  expect(withBackArrow(env, r.deps)).toBe(env)
  // …and a version probe that blows up is the same.
  expect(withBackArrow(env, { ...r.deps, version: () => { throw new Error('boom') } })).toBe(env)
})
