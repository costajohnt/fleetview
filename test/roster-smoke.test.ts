import { test, expect, afterEach } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

function start() {
  const home = mkdtempSync(join(tmpdir(), 'fleetview-smoke-'))
  homes.push(home)
  const bin = join(home, 'bin')
  const work = join(home, 'work')
  mkdirSync(bin)
  mkdirSync(work)
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 0\n')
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
  }
  // Under a shell that outlives fleetview: node-pty can drop a child's last bytes when the child's
  // exit closes the pty, and those bytes are exactly the restore sequence. The shell reports the
  // exit status (128 + signal for a signal) and holds the pty open while they drain.
  const argv = BIN ? [BIN, '--cwd', work] : [process.execPath, CLI, '--cwd', work]
  const child = pty.spawn('/bin/sh', ['-c', '"$@"; echo "EXIT=$?"; sleep 0.3', 'sh', ...argv], { name: 'xterm-256color', cols: 100, rows: 30, cwd: work, env })
  children.push(child)
  let out = ''
  child.onData((d: string) => {
    out += d
  })
  const exited = new Promise<void>((r) => child.onExit(() => r()))
  // fleetview itself: the shell's only child.
  const fleetviewPid = () => Number(execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' }).trim().split('\n')[0])
  return { child, output: () => out, exited, fleetviewPid }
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

test.skipIf(!pty)('a SIGTERM mid-roster restores the terminal and exits by the signal', async () => {
  const { output, exited, fleetviewPid } = start()
  await waitFor(() => output().includes(DRAWN))
  process.kill(fleetviewPid(), 'SIGTERM')
  await exited
  expect(output()).toContain('EXIT=143') // 128 + SIGTERM: re-raised, not a plain exit
  // Nothing is drawn after the restore: a frame there lands in the user's shell.
  const after = output().slice(output().lastIndexOf(LEAVE_ALT_SCREEN))
  expect(after).not.toContain('fleetview')
  expect(output().slice(output().lastIndexOf(DRAWN))).toContain(LEAVE_ALT_SCREEN)
}, 30000)
