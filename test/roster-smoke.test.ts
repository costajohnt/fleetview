import { test, expect, afterEach } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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
const LEAVE_ALT_SCREEN = '\x1b[?1049l'
// The dispatch input's placeholder: drawn once the roster is up, empty or not.
const DRAWN = 'describe a task and press'
const homes: string[] = []
afterEach(() => {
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
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    TERM: 'xterm-256color',
  }
  const child = pty.spawn(process.execPath, [CLI, '--cwd', work], { name: 'xterm-256color', cols: 100, rows: 30, cwd: work, env })
  let out = ''
  child.onData((d: string) => {
    out += d
  })
  const exited = new Promise<{ exitCode: number; signal?: number }>((r) => child.onExit(r))
  return { child, output: () => out, exited }
}

test.skipIf(!pty)('bare fleetview opens the roster on a real terminal and ^c ^c quits it cleanly', async () => {
  const { child, output, exited } = start()
  await waitFor(() => output().includes(DRAWN))
  child.write('\x03')
  await new Promise((r) => setTimeout(r, 100))
  child.write('\x03')
  const exit = await exited
  expect(exit.exitCode).toBe(0)
  expect(output().slice(output().lastIndexOf(DRAWN))).toContain(LEAVE_ALT_SCREEN)
}, 30000)

test.skipIf(!pty)('a SIGTERM mid-roster restores the terminal and exits by the signal', async () => {
  const { child, output, exited } = start()
  await waitFor(() => output().includes(DRAWN))
  child.kill('SIGTERM')
  const exit = await exited
  expect(exit.signal).toBe(15)
  expect(output().slice(output().lastIndexOf(DRAWN))).toContain(LEAVE_ALT_SCREEN)
}, 30000)
