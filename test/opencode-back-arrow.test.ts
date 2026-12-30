import { test, expect, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cliConfigDir,
  cliOverlay,
  extendedExit,
  mechanism,
  opencodeConfigDir,
  opencodeVersion,
  parseJsonc,
  parseVersion,
  supportsBackArrow,
  tuiConfig,
  userAppExit,
  userCliAppExit,
  withBackArrow,
  STOCK_APP_EXIT,
  type UserExit,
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
const appExit = (text: string) => JSON.parse(text).keybinds.app_exit as unknown
const none: UserExit = { kind: 'none' }
const value = (v: unknown): UserExit => ({ kind: 'value', value: v })
// What tuiConfig writes for a user who bound `v`.
const written = (v: unknown) => appExit(tuiConfig(value(v))!)

test('release versions parse, in the two spellings `opencode --version` uses', () => {
  expect(parseVersion('1.18.4\n')).toEqual([1, 18, 4]) // 1.x prints it bare
  expect(parseVersion('opencode v2.7.0\n')).toEqual([2, 7, 0]) // 2.x prints it with its name and a v
  expect(parseVersion('v1.18.4')).toEqual([1, 18, 4])
  // A prerelease or snapshot, or anything else, is not a release anyone checked.
  for (const bad of ['', 'opencode', 'opencode2 v0.0.0-beta-19271', '1.18', '0.0.0-dev-202611170722', '1.18.4-beta', '2.8.0-rc.1', 'opencode v2.7']) expect(parseVersion(bad), bad).toBeNull()
})

test('the version floors: 1.15.10 and later 1.x, 2.0.6 and later 2.x, nothing else', () => {
  const yes = ['1.15.10', '1.15.11', '1.16.0', '1.18.4', '1.19.6', '1.99.0', '2.0.6', '2.0.7', '2.0.32', '2.1.0', '2.1.4', '2.2.0', '2.2.7', '2.3.2', '2.6.7', '2.7.0', '2.99.0']
  const no = ['1.15.9', '1.14.46', '1.14.30', '1.2.15', '1.0.0', '2.0.0', '2.0.4', '2.0.5', '3.0.0', '0.0.0']
  for (const v of yes) expect(supportsBackArrow(parseVersion(v)), v).toBe(true)
  for (const v of no) expect(supportsBackArrow(parseVersion(v)), v).toBe(false)
  expect(supportsBackArrow(null)).toBe(false)
})

test('each major takes its binding its own way', () => {
  expect(mechanism([1, 18, 4])).toBe('tui-file')
  expect(mechanism([2, 7, 0])).toBe('cli-content')
  expect(mechanism([2, 1, 4])).toBe('cli-content')
  expect(mechanism([2, 0, 5])).toBeNull()
  expect(mechanism(null)).toBeNull()
})

test('a command that does not exist has no version, and does not throw', () => {
  expect(opencodeVersion('fleetview-test-no-such-command-xyz')).toBeNull()
})

test('the generated TUI config is stock keys plus left, as opencode.ai/tui.json', () => {
  const parsed = JSON.parse(tuiConfig(none)!)
  expect(parsed).toEqual({ $schema: 'https://opencode.ai/tui.json', keybinds: { app_exit: `${STOCK_APP_EXIT},left` } })
  expect(tuiConfig(none)!.endsWith('\n')).toBe(true)
})

test("a user's own app_exit is extended, not replaced, and left is never listed twice", () => {
  expect(written('ctrl+q')).toBe('ctrl+q,left')
  expect(written(' ctrl+q , ctrl+d ')).toBe('ctrl+q,ctrl+d,left')
  expect(tuiConfig(value('ctrl+c,left'))).toBeNull() // already bound: nothing to add
  // An explicitly empty list means no exit keys at all; adding left must not resurrect the stock ones.
  expect(written('')).toBe('left')
  // "none" turns exit keys off; it is not a key called none.
  expect(written('none')).toBe('left')
  expect(written('ctrl+q,none')).toBe('ctrl+q,left')
})

// opencode 1.18.4 takes these shapes too (each checked live: the keys they name exit, the stock ones
// stop), so a 1.x user who wrote one must not have it replaced by the stock keys.
test("a 1.x app_exit that is an array, an object or false is extended in the shape it was written", () => {
  expect(written(['ctrl+q'])).toEqual(['ctrl+q', 'left'])
  expect(written(['ctrl+q', { key: 'ctrl+d', preventDefault: true }])).toEqual(['ctrl+q', { key: 'ctrl+d', preventDefault: true }, 'left'])
  expect(written({ key: 'ctrl+q' })).toEqual([{ key: 'ctrl+q' }, 'left'])
  expect(written(false)).toBe('left') // turned off: left alone, the stock keys stay off
  expect(tuiConfig(value(['ctrl+q', 'left']))).toBeNull()
  expect(tuiConfig(value({ key: 'left' }))).toBeNull()
  expect(tuiConfig(value({ name: 'left' }))).toBeNull()
  expect(tuiConfig(value(7))).toBeNull() // not a binding at all: not built on
  expect(tuiConfig({ kind: 'unreadable' })).toBeNull()
})

test('userAppExit finds the keybind where opencode keeps it, tui.json before the file it migrates from', () => {
  const dir = scratch()
  expect(userAppExit(dir)).toEqual(none)
  writeFileSync(join(dir, 'opencode.json'), '{"keybinds":{"app_exit":"ctrl+o"}}')
  expect(userAppExit(dir)).toEqual(value('ctrl+o'))
  writeFileSync(join(dir, 'tui.json'), '{"keybinds":{"app_exit":"ctrl+t"}}')
  expect(userAppExit(dir)).toEqual(value('ctrl+t'))
})

test('userAppExit returns the binding in the shape it was written', () => {
  const dir = scratch()
  for (const v of [['ctrl+q'], { key: 'ctrl+q' }, false, 'ctrl+q']) {
    writeFileSync(join(dir, 'tui.json'), JSON.stringify({ keybinds: { app_exit: v } }))
    expect(userAppExit(dir)).toEqual(value(v))
  }
})

test('userAppExit reads JSONC and ignores a commented-out binding', () => {
  const dir = scratch()
  writeFileSync(join(dir, 'tui.jsonc'), '{\n  // "app_exit": "ctrl+x"\n  /* "app_exit": "ctrl+y" */\n  "keybinds": { "app_exit": "ctrl+z" }, // mine\n}\n')
  expect(userAppExit(dir)).toEqual(value('ctrl+z'))
  writeFileSync(join(dir, 'tui.jsonc'), '{\n  // "app_exit": "ctrl+x"\n}\n')
  expect(userAppExit(dir)).toEqual(none)
})

test('userAppExit is not fooled by a // inside a string, or by a key that merely contains the name', () => {
  const dir = scratch()
  writeFileSync(join(dir, 'tui.json'), '{"$schema":"https://opencode.ai/tui.json","note":"x /* y */ z","keybinds":{"app_exit_other":"ctrl+n","app_exit":"ctrl+k",}}')
  expect(userAppExit(dir)).toEqual(value('ctrl+k'))
})

test('opencodeConfigDir honours XDG_CONFIG_HOME and falls back to ~/.config/opencode', () => {
  expect(opencodeConfigDir({ XDG_CONFIG_HOME: '/x' }, '/home/u')).toBe('/x/opencode')
  expect(opencodeConfigDir({}, '/home/u')).toBe('/home/u/.config/opencode')
})

test("2.x's config directory is $OPENCODE_CONFIG_DIR when set, since there it replaces the default", () => {
  expect(cliConfigDir({ OPENCODE_CONFIG_DIR: '/my/dir', XDG_CONFIG_HOME: '/x' }, '/home/u')).toBe('/my/dir')
  expect(cliConfigDir({ XDG_CONFIG_HOME: '/x' }, '/home/u')).toBe('/x/opencode')
  expect(cliConfigDir({}, '/home/u')).toBe('/home/u/.config/opencode')
})

test('parseJsonc reads what opencode reads: comments and trailing commas, with strings left alone', () => {
  expect(parseJsonc('{\n // c\n "a": 1, /* d */ "b": [1,2,],\n}\n')).toEqual({ a: 1, b: [1, 2] })
  expect(parseJsonc('{"u":"https://x.y/z","s":"a,}b","q":"say \\"//\\" ok"}')).toEqual({ u: 'https://x.y/z', s: 'a,}b', q: 'say "//" ok' })
  expect(parseJsonc('{not json')).toBeUndefined()
  expect(parseJsonc('')).toBeUndefined()
})

// A rig: a state file and a config dir in a throwaway root, and an opencode of a chosen version.
function rig(version: string | null = '1.18.4') {
  const root = scratch()
  const dir = join(root, 'opencode')
  mkdirSync(dir)
  const file = join(root, 'state', 'opencode-tui.json')
  return { root, dir, file, deps: { version: () => (version ? parseVersion(version) : null), dir, cliDir: dir, file } }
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

test("whatever shape the user wrote their 1.x app_exit in, it reaches the file extended and their config is untouched", () => {
  for (const [written, expected] of [
    ['["ctrl+q"]', ['ctrl+q', 'left']],
    ['{"key":"ctrl+q"}', [{ key: 'ctrl+q' }, 'left']],
    ['false', 'left'],
  ] as const) {
    const r = rig()
    const theirs = `{"keybinds":{"app_exit":${written}}}`
    writeFileSync(join(r.dir, 'tui.json'), theirs)
    const out = withBackArrow({}, r.deps)
    expect(out.OPENCODE_TUI_CONFIG, written).toBe(r.file)
    expect(appExit(readFileSync(r.file, 'utf8')), written).toEqual(expected)
    expect(readFileSync(join(r.dir, 'tui.json'), 'utf8')).toBe(theirs)
  }
})

test('a 1.x user who already binds left gets no override at all', () => {
  const r = rig()
  writeFileSync(join(r.dir, 'tui.json'), '{"keybinds":{"app_exit":["ctrl+q","left"]}}')
  const env = {}
  expect(withBackArrow(env, r.deps)).toBe(env)
  expect(existsSync(r.file)).toBe(false)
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
  for (const v of ['1.15.9', '1.2.15', '2.0.5', '2.0.0', '3.0.0', '0.0.0', null]) {
    const r = rig(v)
    const env = { PATH: '/bin' }
    expect(withBackArrow(env, r.deps), String(v)).toBe(env)
    expect(existsSync(r.file), String(v)).toBe(false)
  }
})

test('every opt-out leaves the environment alone, on either major', () => {
  const cases: Record<string, NodeJS.ProcessEnv> = {
    'FLEETVIEW_NO_TUI_KEYBIND=1': { FLEETVIEW_NO_TUI_KEYBIND: '1' },
    'FLEETVIEW_BACK_ARROW=1 owns the key': { FLEETVIEW_BACK_ARROW: '1' },
    'the old ROOST_BACK_ARROW spelling': { ROOST_BACK_ARROW: '1' },
  }
  for (const version of ['1.18.4', '2.7.0']) {
    for (const [label, env] of Object.entries(cases)) {
      const r = rig(version)
      expect(withBackArrow(env, r.deps), `${version}: ${label}`).toBe(env)
      expect(existsSync(r.file), `${version}: ${label}`).toBe(false)
    }
  }
  // …and the user's own override, which is a different variable for each.
  const own1 = { OPENCODE_TUI_CONFIG: '/mine/tui.json' }
  expect(withBackArrow(own1, rig('1.18.4').deps)).toBe(own1)
  const own2 = { OPENCODE_CLI_CONFIG_CONTENT: '{"mouse":false}' }
  expect(withBackArrow(own2, rig('2.7.0').deps)).toBe(own2)
})

test('a user-set OPENCODE_TUI_CONFIG is never replaced', () => {
  const r = rig()
  expect(withBackArrow({ OPENCODE_TUI_CONFIG: '/mine/tui.json' }, r.deps).OPENCODE_TUI_CONFIG).toBe('/mine/tui.json')
})

test("one major's override variable does not stand in for the other's", () => {
  // A 2.x user's CLI overlay says nothing about a 1.x client, and the other way round.
  expect(withBackArrow({ OPENCODE_CLI_CONFIG_CONTENT: '{}' }, rig('1.18.4').deps).OPENCODE_TUI_CONFIG).toBeTruthy()
  expect(withBackArrow({ OPENCODE_TUI_CONFIG: '/mine' }, rig('2.7.0').deps).OPENCODE_CLI_CONFIG_CONTENT).toBeTruthy()
})

test('FLEETVIEW_NO_TUI_KEYBIND=0 or an empty value is not an opt-out', () => {
  for (const value of ['0', '']) {
    expect(withBackArrow({ FLEETVIEW_NO_TUI_KEYBIND: value }, rig().deps).OPENCODE_TUI_CONFIG).toBeTruthy()
    expect(withBackArrow({ FLEETVIEW_NO_TUI_KEYBIND: value }, rig('2.7.0').deps).OPENCODE_CLI_CONFIG_CONTENT).toBeTruthy()
  }
})

test('a state dir that cannot be written costs the keybind, never the attach', () => {
  const r = rig()
  writeFileSync(join(r.root, 'state'), 'a file where the directory should be')
  const env = { PATH: '/bin' }
  expect(withBackArrow(env, r.deps)).toBe(env)
  // …and a version probe that blows up is the same.
  expect(withBackArrow(env, { ...r.deps, version: () => { throw new Error('boom') } })).toBe(env)
})

// ---- 2.x: a JSON overlay in the environment, nothing written ----

const overlayOf = (env: NodeJS.ProcessEnv) => JSON.parse(env.OPENCODE_CLI_CONFIG_CONTENT as string) as { keybinds: Record<string, unknown> }
const exitOf = (env: NodeJS.ProcessEnv) => overlayOf(env).keybinds['app.exit']

test('a 2.x client gets an overlay that binds app.exit to the stock keys plus left, and writes nothing', () => {
  const r = rig('2.7.0')
  const env = { PATH: '/bin', OPENCODE_SERVER_PASSWORD: 'pw' }
  const out = withBackArrow(env, r.deps)
  // The overlay is the whole of it: only that one binding, under 2.x's own name for it. The old
  // `app_exit` spelling is silently ignored by 2.x, so it must not be what is sent.
  expect(overlayOf(out)).toEqual({ keybinds: { 'app.exit': `${STOCK_APP_EXIT},left` } })
  expect(out).toMatchObject({ PATH: '/bin', OPENCODE_SERVER_PASSWORD: 'pw' })
  expect(out.OPENCODE_TUI_CONFIG).toBeUndefined()
  expect(env).toEqual({ PATH: '/bin', OPENCODE_SERVER_PASSWORD: 'pw' }) // not mutated
  expect(existsSync(r.file)).toBe(false) // no TUI config file for 2.x
  expect(existsSync(join(r.dir, 'cli.json'))).toBe(false) // and the user's config is not created
})

test("a 2.x user's own app.exit is extended and their cli.json is never touched", () => {
  const r = rig('2.7.0')
  const theirs = '{\n  // mine\n  "$schema": "https://opencode.ai/v2/cli.json",\n  "keybinds": { "app.exit": "ctrl+q", "help.show": "ctrl+h" },\n}\n'
  writeFileSync(join(r.dir, 'cli.json'), theirs)
  // The overlay replaces only app.exit; opencode merges it over the rest of their file (help.show stays).
  expect(overlayOf(withBackArrow({}, r.deps))).toEqual({ keybinds: { 'app.exit': 'ctrl+q,left' } })
  expect(readFileSync(join(r.dir, 'cli.json'), 'utf8')).toBe(theirs)
})

test('every shape a 2.x binding can take is extended in the shape it was written', () => {
  const user = (value: unknown): UserExit => ({ kind: 'value', value })
  expect(extendedExit(user('ctrl+q'))).toBe('ctrl+q,left')
  expect(extendedExit(user(' ctrl+q , ctrl+d '))).toBe('ctrl+q,ctrl+d,left')
  expect(extendedExit(user(['ctrl+q', 'ctrl+d']))).toEqual(['ctrl+q', 'ctrl+d', 'left'])
  // An item with options keeps them: it is copied, not flattened to a string.
  const opts = { key: 'ctrl+q', preventDefault: true }
  expect(extendedExit(user([opts]))).toEqual([opts, 'left'])
  expect(extendedExit(user(opts))).toEqual([opts, 'left'])
  // Exit keys turned off stay off apart from left, which must not bring the stock ones back.
  expect(extendedExit(user(false))).toBe('left')
  expect(extendedExit(user('none'))).toBe('left')
  expect(extendedExit(user([]))).toEqual(['left'])
})

test('a 2.x user who already binds left is left alone', () => {
  const user = (value: unknown): UserExit => ({ kind: 'value', value })
  for (const value of ['ctrl+c,left', ['ctrl+c', 'left'], ['ctrl+c,left'], [{ key: 'left' }], { key: 'left' }, { name: 'left' }]) expect(extendedExit(user(value)), JSON.stringify(value)).toBeNull()
  // …including through withBackArrow: no overlay at all, the environment comes back as it was.
  const r = rig('2.7.0')
  writeFileSync(join(r.dir, 'cli.json'), '{"keybinds":{"app.exit":"ctrl+q,left"}}')
  const env = { PATH: '/bin' }
  expect(withBackArrow(env, r.deps)).toBe(env)
})

test('a value that is not a binding at all is not built on', () => {
  for (const value of [5, true, null]) expect(extendedExit({ kind: 'value', value }), String(value)).toBeNull()
  expect(extendedExit({ kind: 'unreadable' })).toBeNull()
  expect(cliOverlay({ kind: 'unreadable' })).toBeNull()
})

test('userCliAppExit: cli.json wins, the legacy spelling still counts, and tui.json is only the pre-migration fallback', () => {
  const dir = scratch()
  expect(userCliAppExit(dir)).toEqual({ kind: 'none' })
  writeFileSync(join(dir, 'tui.json'), '{"keybinds":{"app_exit":"ctrl+t"}}') // what a 1.x user has, before 2.x migrates it
  expect(userCliAppExit(dir)).toEqual({ kind: 'value', value: 'ctrl+t' })
  writeFileSync(join(dir, 'cli.json'), '{"keybinds":{"app.exit":"ctrl+c"}}')
  expect(userCliAppExit(dir)).toEqual({ kind: 'value', value: 'ctrl+c' }) // once cli.json exists, tui.json is ignored
  writeFileSync(join(dir, 'cli.json'), '{"keybinds":{"app_exit":"ctrl+o"}}')
  expect(userCliAppExit(dir)).toEqual({ kind: 'value', value: 'ctrl+o' })
  writeFileSync(join(dir, 'cli.json'), '{"keybinds":{"app_exit":"ctrl+o","app.exit":"ctrl+n"}}')
  expect(userCliAppExit(dir)).toEqual({ kind: 'value', value: 'ctrl+n' }) // the current name wins over the old one
  writeFileSync(join(dir, 'cli.json'), '{"mouse":false}')
  expect(userCliAppExit(dir)).toEqual({ kind: 'none' }) // a cli.json that says nothing about keybinds
})

test("a cli.json opencode itself would not read is left exactly as it is, and so is the environment", () => {
  for (const content of ['{not json', '[]', '"text"', '{"keybinds":"left"}']) {
    const r = rig('2.7.0')
    writeFileSync(join(r.dir, 'cli.json'), content)
    expect(userCliAppExit(r.dir), content).toEqual({ kind: 'unreadable' })
    const env = { PATH: '/bin' }
    expect(withBackArrow(env, r.deps), content).toBe(env)
    expect(readFileSync(join(r.dir, 'cli.json'), 'utf8')).toBe(content)
  }
})

test('a 2.x probe or read that blows up costs the keybind, never the attach', () => {
  const r = rig('2.7.0')
  const env = { PATH: '/bin' }
  expect(withBackArrow(env, { ...r.deps, version: () => { throw new Error('boom') } })).toBe(env)
  // A cli.json that is a directory is unreadable, not a crash.
  mkdirSync(join(r.dir, 'cli.json'))
  expect(withBackArrow(env, r.deps)).toBe(env)
})
