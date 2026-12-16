import { test, expect, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { offerBackArrow, runSetup, loadSetup } from '../src/setup-offer.ts'
import { hasBackKey } from '../src/opencode-keybind.ts'

const made: string[] = []
afterEach(() => {
  while (made.length) rmSync(made.pop()!, { recursive: true, force: true })
})
// A config dir and a state file in a throwaway root, plus a scripted terminal.
function rig(answer: string | null = 'y') {
  const root = mkdtempSync(join(tmpdir(), 'fleetview-offer-'))
  made.push(root)
  const asked: string[] = []
  const logged: string[] = []
  const dir = join(root, 'opencode')
  const stateFile = join(root, 'state', 'setup.json')
  return {
    dir,
    stateFile,
    asked,
    logged,
    config: join(dir, 'opencode.json'),
    deps: {
      opencodeInstalled: true,
      interactive: true,
      env: {} as NodeJS.ProcessEnv,
      dir,
      stateFile,
      ask: async (q: string) => (asked.push(q), answer),
      log: (l: string) => void logged.push(l),
    },
  }
}

test('yes edits the config, says what changed, and is remembered', async () => {
  const r = rig('y')
  await offerBackArrow(r.deps)
  expect(r.asked).toHaveLength(1)
  expect(r.asked[0]).toContain('opencode.json')
  expect(r.asked[0]).toContain('fleetview setup --undo')
  expect(hasBackKey(readFileSync(r.config, 'utf8'))).toBe(true)
  expect(loadSetup(r.stateFile)).toEqual({ backArrow: 'accepted' })
  expect(r.logged.join('\n')).toContain('returns to the roster')
})

test('no, and a bare Enter, leave the config untouched and are never asked again', async () => {
  for (const answer of ['n', '', '  ', 'maybe']) {
    const r = rig(answer)
    await offerBackArrow(r.deps)
    expect(existsSync(r.config), answer).toBe(false)
    expect(loadSetup(r.stateFile), answer).toEqual({ backArrow: 'declined' })
    await offerBackArrow(r.deps)
    expect(r.asked, answer).toHaveLength(1)
  }
})

test('EOF is not an answer: nothing is written and nothing is remembered', async () => {
  const r = rig(null)
  await offerBackArrow(r.deps)
  expect(existsSync(r.config)).toBe(false)
  expect(existsSync(r.stateFile)).toBe(false)
})

test('it stays silent when the offer does not apply', async () => {
  const cases: Record<string, Record<string, unknown>> = {
    'opencode is not installed': { opencodeInstalled: false },
    'there is no terminal': { interactive: false },
    'FLEETVIEW_BACK_ARROW=1 owns the key': { env: { FLEETVIEW_BACK_ARROW: '1' } },
    'the old ROOST_BACK_ARROW spelling is set': { env: { ROOST_BACK_ARROW: '1' } },
    'the prompt is switched off': { env: { FLEETVIEW_NO_SETUP_PROMPT: '1' } },
  }
  for (const [label, override] of Object.entries(cases)) {
    const r = rig('y')
    await offerBackArrow({ ...r.deps, ...override })
    expect(r.asked, label).toHaveLength(0)
    expect(existsSync(r.config), label).toBe(false)
  }
})

test('a config that already binds left is not asked about, and counts as done', async () => {
  const r = rig('y')
  mkdirSync(r.dir, { recursive: true })
  writeFileSync(r.config, '{"keybinds":{"app_exit":"ctrl+c,left"}}')
  await offerBackArrow(r.deps)
  expect(r.asked).toHaveLength(0)
  expect(loadSetup(r.stateFile)).toEqual({ backArrow: 'accepted' })
})

test('a config it cannot edit safely prints the snippet once instead of asking', async () => {
  const r = rig('y')
  mkdirSync(r.dir, { recursive: true })
  writeFileSync(r.config, '{ broken')
  await offerBackArrow(r.deps)
  expect(r.asked).toHaveLength(0)
  expect(r.logged.join('\n')).toContain('"app_exit"')
  expect(readFileSync(r.config, 'utf8')).toBe('{ broken')
  expect(loadSetup(r.stateFile)).toEqual({ backArrow: 'declined' })
  await offerBackArrow(r.deps)
  expect(r.logged).toHaveLength(1) // said once, then never again
})

test('a missing or damaged state file just means being asked again', () => {
  const r = rig()
  expect(loadSetup(r.stateFile)).toEqual({})
  mkdirSync(join(r.stateFile, '..'), { recursive: true })
  writeFileSync(r.stateFile, '{ not json')
  expect(loadSetup(r.stateFile)).toEqual({})
  writeFileSync(r.stateFile, '[1]')
  expect(loadSetup(r.stateFile)).toEqual({})
})

test('fleetview setup enables without asking, and --undo reverses it', () => {
  const r = rig()
  const codes: number[] = []
  const out = { dir: r.dir, stateFile: r.stateFile, log: (l: string) => void r.logged.push(l), setExitCode: (c: number) => void codes.push(c) }
  runSetup({}, out)
  expect(hasBackKey(readFileSync(r.config, 'utf8'))).toBe(true)
  expect(loadSetup(r.stateFile)).toEqual({ backArrow: 'accepted' })
  runSetup({}, out)
  expect(r.logged.at(-1)).toContain('already')
  runSetup({ undo: true }, out)
  expect(hasBackKey(readFileSync(r.config, 'utf8'))).toBe(false)
  // Undoing is an answer too: the first-run question must not come back and re-enable it.
  expect(loadSetup(r.stateFile)).toEqual({ backArrow: 'declined' })
  expect(codes).toEqual([])
})

test('fleetview setup on a config it cannot edit says so, exits 1, and changes nothing', () => {
  const r = rig()
  mkdirSync(r.dir, { recursive: true })
  writeFileSync(r.config, '[')
  const codes: number[] = []
  runSetup({}, { dir: r.dir, stateFile: r.stateFile, log: (l) => void r.logged.push(l), setExitCode: (c) => void codes.push(c) })
  expect(codes).toEqual([1])
  expect(r.logged.join('\n')).toContain("can't safely edit")
  expect(readFileSync(r.config, 'utf8')).toBe('[')
  expect(existsSync(r.stateFile)).toBe(false)
})

test('a commented config that already binds left is not asked about or flagged as unsupported', async () => {
  const r = rig('y')
  mkdirSync(r.dir, { recursive: true })
  writeFileSync(r.config, '{\n  // mine\n  "keybinds": { "app_exit": "ctrl+c,left" }\n}\n')
  await offerBackArrow(r.deps)
  expect(r.asked).toHaveLength(0)
  expect(r.logged).toHaveLength(0)
  expect(loadSetup(r.stateFile)).toEqual({ backArrow: 'accepted' })
})

test('undoing in a commented config tells the user to remove left themselves, not to add it', () => {
  const r = rig()
  mkdirSync(r.dir, { recursive: true })
  const src = '{\n  // mine\n  "keybinds": { "app_exit": "ctrl+c,left" }\n}\n'
  writeFileSync(r.config, src)
  const codes: number[] = []
  runSetup({ undo: true }, { dir: r.dir, stateFile: r.stateFile, log: (l) => void r.logged.push(l), setExitCode: (c) => void codes.push(c) })
  expect(codes).toEqual([1])
  expect(r.logged.join('\n')).toContain('Remove "left"')
  expect(r.logged.join('\n')).not.toContain('Merge this')
  expect(readFileSync(r.config, 'utf8')).toBe(src)
})
