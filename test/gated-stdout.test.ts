import React from 'react'
import { test, expect, vi, afterEach } from 'vitest'
import { waitFor } from './helpers.ts'
import { EventEmitter } from 'node:events'
import { render } from 'ink'
import { gatedStdout, KEYS_ON, KEYS_OFF } from '../src/gated-stdout.ts'
import { App } from '../src/app.ts'

// A stand-in for the real terminal: an EventEmitter that records what Ink wrote and whose
// dimensions a test can change, so a resize can be staged the way the tty stages one.
class FakeTerminal extends EventEmitter {
  isTTY = true
  columns = 100
  rows = 30
  frames: string[] = []
  write = (chunk: any) => {
    this.frames.push(String(chunk))
    return true
  }
}

// App uses useInput, so Ink needs a stdin it can put into raw mode — the same stub shape
// ink-testing-library provides, which this test can't use because its stdout has a fixed width.
class FakeStdin extends EventEmitter {
  isTTY = true
  write = () => {}
  setEncoding = () => {}
  setRawMode = () => {}
  resume = () => {}
  pause = () => {}
  ref = () => {}
  unref = () => {}
  read = () => null
}

// CSI codes and OSC strings both go — the tab title is an OSC carrying readable text, and leaving
// it in would make it look like a drawn frame.
const stripAnsi = (s: string) => s.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
test('gatedStdout forwards the wrapped stream resize event to its own listeners', () => {
  const target = new FakeTerminal()
  const gate = gatedStdout(target as any)
  const seen: number[] = []
  gate.on('resize', () => seen.push(target.columns))

  target.columns = 60
  target.emit('resize')
  expect(seen).toEqual([60])
})

test('gatedStdout stops forwarding on dispose and leaves no listener on the wrapped stream', () => {
  const target = new FakeTerminal()
  const before = target.listenerCount('resize')
  const gate = gatedStdout(target as any)
  expect(target.listenerCount('resize')).toBe(before + 1)

  const onResize = vi.fn()
  gate.on('resize', onResize)
  gate.dispose!()

  target.emit('resize')
  expect(onResize).not.toHaveBeenCalled()
  // rosterLoop builds a fresh gate per attach cycle, so a listener left behind here would pile up
  // on the real stdout until Node warns about a leak.
  expect(target.listenerCount('resize')).toBe(before)
})

// The kitty keyboard flag that makes ⇧⏎ its own key belongs to fleetview, not to an attached
// child: pushed while the gate is open, popped as it closes, and pushed again on reopen — after any
// prelude, since the reset cli.ts sends there pops the kitty stack itself.
test('gatedStdout keys: pushes the kitty flag while open, pops it for a child, re-pushes after a prelude', () => {
  const target = new FakeTerminal()
  const gate = gatedStdout(target as any, { keys: true })
  expect(target.frames).toEqual([KEYS_ON])
  gate.close()
  expect(target.frames.at(-1)).toBe(KEYS_OFF)
  gate.open('\x1b[<u')
  expect(target.frames.slice(-2)).toEqual(['\x1b[<u', KEYS_ON])
  gate.dispose!()
  expect(target.frames.at(-1)).toBe(KEYS_OFF)
})

// editPrompt reclaims twice when reading the edited file back throws: the second prelude lands on
// an already-open gate and pops the flag the first reclaim pushed, so it has to be pushed again.
test('gatedStdout keys: a prelude on an already-open gate re-pushes the flag it pops', () => {
  const target = new FakeTerminal()
  const gate = gatedStdout(target as any, { keys: true })
  gate.close()
  gate.open('\x1b[<u')
  gate.open('\x1b[<u') // the second reclaim
  expect(target.frames.slice(-2)).toEqual(['\x1b[<u', KEYS_ON])
  // A plain open() on an open gate still writes nothing: no reset happened, nothing to undo.
  const count = target.frames.length
  gate.open()
  expect(target.frames.length).toBe(count)
})

test('gatedStdout without keys never touches the kitty stack', () => {
  const target = new FakeTerminal()
  const gate = gatedStdout(target as any)
  gate.close()
  gate.open()
  gate.dispose!()
  expect(target.frames.filter((f) => f === KEYS_ON || f === KEYS_OFF)).toEqual([])
})

// Regression for #23: resizing the terminal used to leave the roster laid out for the old width
// until an unrelated keypress or store event re-rendered App. Ink's own resize handling re-lays-out
// the React output it already has without re-invoking components, so App has to subscribe itself.
test('App re-lays-out for the new width when the terminal resizes', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const project = { id: 'a-1', worktree: '/x/alpha', vcs: 'git', time: { created: 1, updated: 1000 } }
  const client = {
    listProjects: vi.fn(() => Promise.resolve([project])),
    listSessions: vi.fn(() => Promise.resolve([{ id: 's1', title: 'fix tests', time: { updated: Date.now() } }])),
    listMessages: vi.fn(() => Promise.resolve([])),
    sessionStatus: vi.fn(() => Promise.resolve({})),
    listPermissions: vi.fn(() => Promise.resolve([])),
    listQuestions: vi.fn(() => Promise.resolve([])),
  }
  const target = new FakeTerminal()
  const gate = gatedStdout(target as any)
  const instance = render(
    React.createElement(App as any, {
      server,
      client,
      connectEventsImpl: vi.fn(() => ({ done: Promise.resolve(), stop: vi.fn() })),
      ensureServerImpl: vi.fn(() => Promise.resolve({ ok: true, server })),
      serverReady: true,
      roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 's1', addedAt: 1 }] },
      persistRoster: vi.fn(),
      persistSeen: vi.fn(),
    }),
    // `interactive: true` is what makes this test run the same on a laptop and on CI. Ink decides
    // interactivity with `interactive ?? (!isInCi && stdout.isTTY)` (ink 8 `build/ink.js:420`), and a
    // non-interactive Ink writes only the final frame at unmount — so under GitHub Actions, which
    // is-in-ci detects, there are no mid-run frames to measure and nothing resize-related runs at all.
    { stdout: gate as any, stdin: new FakeStdin() as any, interactive: true, exitOnCtrlC: false, patchConsole: false },
  )
  // Ink writes control-only chunks (cursor, title, synchronised-update markers) between frames;
  // the widest line of the newest chunk that actually drew text is the laid-out width.
  const widest = () => {
    for (let i = target.frames.length - 1; i >= 0; i--) {
      const frame = stripAnsi(target.frames[i])
      if (/[A-Za-z]{3}/.test(frame)) return Math.max(0, ...frame.split('\n').map((l) => l.length))
    }
    return 0
  }
  try {
    await waitFor(() => widest() > 60)

    target.columns = 50
    target.rows = 12
    target.emit('resize')
    // Without the resize subscription every later frame is still drawn for 100 columns and this
    // times out; with it, the newest text frame shrinks to the new width.
    await waitFor(() => widest() <= 50)
  } finally {
    instance.unmount()
  }
})

afterEach(() => {
  vi.restoreAllMocks()
})
