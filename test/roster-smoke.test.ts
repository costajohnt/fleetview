import { test, expect, afterEach } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { waitFor } from './helpers.ts'

// #251: every other test mounts App or calls a CLI verb directly, so nothing ran the roster the way
// a user does: bare `fleetview`, through runRoster and rosterLoop, on a real terminal. This starts
// the real CLI under a real pty, in a sandbox with no opencode and a stub `claude` on PATH (the
// roster opens on claude when opencode is missing), and checks it draws, quits cleanly, and puts
// the terminal back on a signal.
let pty: any = null
try {
  pty = (await import('node-pty')).default
} catch {
  pty = null
}

const CLI = resolve(import.meta.dirname, '../src/cli.ts')
// CI's pack step points this at the installed tarball's bin, so the same smoke runs the published
// artifact (its `#!/usr/bin/env node` finds the sandbox's node symlink).
const BIN = process.env.FLEETVIEW_SMOKE_BIN
const LEAVE_ALT_SCREEN = '\x1b[?1049l'
// The dispatch input's placeholder: drawn once the roster is up, empty or not.
const DRAWN = 'describe a task and press'
const homes: string[] = []
const children: any[] = []
afterEach(() => {
  // A failed wait leaves the shell and fleetview running, and the pty handle would hold the worker.
  for (const child of children.splice(0)) {
    try {
      process.kill(-child.pid, 'SIGKILL') // node-pty makes the shell a session leader
    } catch {}
  }
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

// `launch` is the --cwd directory's name under the sandbox home; the pty itself always starts in
// `work`, so a --cwd that never reaches App shows `work` in the header instead. `claude` is the
// stub's script; `setup` writes into the sandbox before fleetview starts.
function start({ launch = 'work', claude = '#!/bin/sh\nexit 0\n', setup, env: extraEnv }: { launch?: string; claude?: string; setup?: (home: string) => void; env?: Record<string, string> } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'fleetview-smoke-'))
  homes.push(home)
  const bin = join(home, 'bin')
  const work = join(home, 'work')
  const dir = join(home, launch)
  mkdirSync(bin)
  mkdirSync(work)
  mkdirSync(dir, { recursive: true })
  setup?.(home)
  writeFileSync(join(bin, 'claude'), claude)
  chmodSync(join(bin, 'claude'), 0o755)
  // node by symlink, not its directory on PATH: an npm-global or nvm bin also holds a real opencode,
  // which would start a detached server here and make this the wrong case.
  symlinkSync(process.execPath, join(bin, 'node'))
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    PATH: [bin, '/usr/bin', '/bin'].join(':'),
    TERM: 'xterm-256color',
    ...extraEnv,
  }
  // Under a shell that outlives fleetview: node-pty can drop a child's last bytes when the child's
  // exit closes the pty, and those bytes are exactly the restore sequence. The shell reports the
  // exit status (128 + signal for a signal) and holds the pty open while they drain.
  const argv = BIN ? [BIN, '--cwd', dir] : [process.execPath, CLI, '--cwd', dir]
  const child = pty.spawn('/bin/sh', ['-c', '"$@"; echo "EXIT=$?"; sleep 0.3', 'sh', ...argv], { name: 'xterm-256color', cols: 100, rows: 30, cwd: work, env })
  children.push(child)
  let out = ''
  child.onData((d: string) => {
    out += d
  })
  const exited = new Promise<void>((r) => child.onExit(() => r()))
  // fleetview itself: the shell's only child.
  const fleetviewPid = () => Number(execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' }).trim().split('\n')[0])
  return { home, child, output: () => out, exited, fleetviewPid }
}

test.skipIf(!pty)('bare fleetview opens the roster on a real terminal and ^c ^c quits it cleanly', async () => {
  const { child, output, exited } = start()
  await waitFor(() => output().includes(DRAWN))
  await new Promise((r) => setTimeout(r, 500)) // first frame is up before input handling is
  child.write('\x03')
  await new Promise((r) => setTimeout(r, 100))
  child.write('\x03')
  await exited
  expect(output()).toContain('EXIT=0')
  expect(output().slice(output().lastIndexOf(DRAWN))).toContain(LEAVE_ALT_SCREEN)
}, 30000)

test.skipIf(!pty).each([['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130]] as const)('a %s mid-roster restores the terminal and exits by the signal', async (signal, status) => {
  const { output, exited, fleetviewPid } = start()
  await waitFor(() => output().includes(DRAWN))
  process.kill(fleetviewPid(), signal)
  await exited
  expect(output()).toContain(`EXIT=${status}`) // 128 + the signal: re-raised, not a plain exit
  // Nothing is drawn after the restore: a frame there lands in the user's shell.
  const after = output().slice(output().lastIndexOf(LEAVE_ALT_SCREEN))
  expect(after).not.toContain('fleetview')
  expect(output().slice(output().lastIndexOf(DRAWN))).toContain(LEAVE_ALT_SCREEN)
}, 30000)

// #360: a crash prints its reason on the normal screen, where it can still be read, and in exit.log.
// The preload is what crashes: fleetview has no way to be told to.
test.skipIf(!pty).each([
  ['uncaughtException', `throw new Error('smoke crash')`],
  ['unhandledRejection', `void Promise.reject(new Error('smoke crash'))`],
])('an %s restores the terminal before it prints the crash', async (event, crash) => {
  const preload = `data:text/javascript,${encodeURIComponent(`process.on('SIGUSR2', () => { ${crash} })`)}`
  const { home, output, exited, fleetviewPid } = start({ env: { NODE_OPTIONS: `--import=${preload}` } })
  await waitFor(() => output().includes(DRAWN))
  process.kill(fleetviewPid(), 'SIGUSR2')
  await exited
  expect(output()).toMatch(/EXIT=1\s/)
  const after = output().slice(output().lastIndexOf(LEAVE_ALT_SCREEN))
  expect(after).toContain(`fleetview crashed (${event}):`)
  expect(after).toContain('Error: smoke crash')
  expect(readFileSync(join(home, '.local', 'state', 'fleetview', 'exit.log'), 'utf8')).toContain(`${event}: Error: smoke crash`)
}, 30000)

// #251: `--cwd` is the launch directory App shows in the header and prefers as the dispatch
// target. The header line ends `· <basename>` (ui/header.ts); with opencode missing it reads
// `opencode not installed · <basename>`, which nothing else on the screen spells.
test.skipIf(!pty)('--cwd reaches the roster: the header names the launch directory', async () => {
  for (const launch of ['smoke-cwd-alpha', 'smoke-cwd-beta']) {
    const { output, exited, fleetviewPid } = start({ launch })
    await waitFor(() => output().includes(DRAWN))
    await waitFor(() => output().includes(`opencode not installed · ${launch}`))
    expect(output()).not.toContain('opencode not installed · work')
    process.kill(fleetviewPid(), 'SIGTERM')
    await exited
  }
}, 60000)

// #251: a signal while a session owns the terminal. The stub `claude` plays an interactive
// session on `--resume`: it says it is up and sleeps, so fleetview has handed the terminal to a
// pty-host child when the SIGTERM lands. The row is a roster member, and its title comes from the
// transcript discovery reads out of ~/.claude/projects when opencode is missing.
const SESSION = 'smoke0000-0000-4000-8000-000000000251'
const ATTACHED = 'stub claude attached'
test.skipIf(!pty)('a SIGTERM mid-attach restores the terminal and exits by the signal', async () => {
  const { child, output, exited, fleetviewPid } = start({
    claude: `#!/bin/sh\n[ "$1" = --resume ] && { echo '${ATTACHED}'; exec sleep 30; }\nexit 0\n`,
    setup: (home) => {
      const work = join(home, 'work')
      const folder = join(home, '.claude', 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'))
      mkdirSync(folder, { recursive: true })
      const record = { type: 'user', cwd: work, timestamp: new Date().toISOString(), message: { role: 'user', content: 'smoke session' } }
      writeFileSync(join(folder, `${SESSION}.jsonl`), `${JSON.stringify(record)}\n`)
      mkdirSync(join(home, '.config', 'fleetview'), { recursive: true })
      const roster = { groupBy: 'state', collapsed: [], sessions: [{ worktree: work, id: SESSION, backend: 'claude' }] }
      writeFileSync(join(home, '.config', 'fleetview', 'roster.json'), JSON.stringify(roster))
    },
  })
  await waitFor(() => output().includes('smoke session'))
  await new Promise((r) => setTimeout(r, 500)) // first frame is up before input handling is
  child.write('\x1b[B') // down: off a group header, if the selection starts on one
  await new Promise((r) => setTimeout(r, 100))
  child.write('\x1b[C') // right on an empty prompt attaches the selected row
  await waitFor(() => output().includes(ATTACHED))
  process.kill(fleetviewPid(), 'SIGTERM')
  await exited
  expect(output()).toContain('EXIT=143')
  const after = output().slice(output().lastIndexOf(ATTACHED))
  expect(after).toContain(LEAVE_ALT_SCREEN)
  expect(after.slice(after.lastIndexOf(LEAVE_ALT_SCREEN))).not.toContain('fleetview')
}, 30000)
