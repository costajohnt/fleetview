// Shared by the app*.test.ts files, which split one suite so vitest runs its parts side by side.
// Importing this registers its afterEach hooks in the importing file.
import React from 'react'
import { vi, afterEach } from 'vitest'
import { WAIT_MS } from './helpers.ts'
import type { RosterClient } from '../src/backends/opencode/client.ts'
import { render as inkRender } from 'ink-testing-library'
import { App } from '../src/app.ts'

// Every render is torn down after its test. Without this, each instance keeps its timers alive —
// the working-icon pulse most of all — and by the end of the file the accumulated intervals starve
// the event loop enough to time out later waitFor polls.
export const live: any[] = []
// Strip ANSI codes from frames: colored/bold text puts escape codes inside the raw frame, which
// breaks contiguous-string matching and line-shape assertions.
export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '')
export const render = (...args: any[]) => {
  const instance = (inkRender as any)(...args)
  live.push(instance)
  // rawFrame keeps the codes, for the caret assertions (helpers.ts showCaret) that need inverse video.
  return { ...instance, lastFrame: () => stripAnsi(instance.lastFrame() ?? ''), rawFrame: () => instance.lastFrame() ?? '' } as {
    stdin: { write: (s: string) => void }
    lastFrame: () => string
    rawFrame: () => string
    unmount: () => void
  }
}
afterEach(() => {
  for (const instance of live.splice(0)) instance.unmount()
})

export const server = { host: '127.0.0.1', port: 4900 }
export const project = { id: 'a-1', worktree: '/x/alpha', vcs: 'git', time: { created: 1, updated: 1000 } }

// The three state categories are always on screen now, so "is a session under X" can't be asked
// with a bare .includes() — the header word X is always present. This returns just the lines of
// one category's body (everything after its header, up to the next category header), so a test can
// assert what a category does or doesn't contain.
export const STATE_HEADERS = ['needs input', 'working', 'completed']
export function sectionBody(frame: string, label: string) {
  const lines = frame.split('\n')
  const start = lines.findIndex((l) => l.includes(label))
  if (start < 0) return ''
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (STATE_HEADERS.some((h) => h !== label && lines[i].includes(h))) {
      end = i
      break
    }
  }
  return lines.slice(start + 1, end).join('\n')
}

// Checked against App's own props: a renamed prop (resyncMs, prPollMs) fails tsc here and in every
// createElement override below instead of silently falling back to the production default. Values
// stay `any` so tests can reach into the mocks.
type AppProps = React.ComponentProps<typeof App>
type Deps = Record<Exclude<keyof AppProps, 'onAction'>, any>

export function makeDeps(): Deps {
  const client = {
    listProjects: vi.fn(() => Promise.resolve([project])),
    listSessions: vi.fn(() => Promise.resolve([{ id: 's1', title: 'fix tests', time: { updated: Date.now() } }])),
    createSession: vi.fn(() => Promise.resolve({ id: 's9' })),
    promptAsync: vi.fn(() => Promise.resolve({})),
    renameSession: vi.fn(() => Promise.resolve({})),
    deleteSession: vi.fn(() => Promise.resolve({})),
    listMessages: vi.fn(() => Promise.resolve([])),
    sessionStatus: vi.fn(() => Promise.resolve({})),
    listPermissions: vi.fn(() => Promise.resolve([])),
    listQuestions: vi.fn(() => Promise.resolve([])),
    abortSession: vi.fn(() => Promise.resolve({})),
    respondPermission: vi.fn(() => Promise.resolve({})),
    forkSession: vi.fn(() => Promise.resolve({ id: 's10' })),
    runShell: vi.fn(() => Promise.resolve({})),
    respondQuestion: vi.fn(() => Promise.resolve({})),
    // #185: the project is `vcs: 'git'`, so every dispatch tries to isolate. Without these the
    // missing method threw a TypeError into use-dispatch's isolation catch. A null worktree is now
    // a deliberate refusal: default-fixture dispatches take the "not isolated (worktree failed)"
    // path and run in the repository. Tests about isolation itself use isolatingDeps below.
    listWorktrees: vi.fn(() => Promise.resolve([])),
    createWorktree: vi.fn(() => Promise.resolve(null)),
    removeWorktree: vi.fn(() => Promise.resolve(true)),
  } satisfies RosterClient
  return {
    server,
    client,
    connectEventsImpl: vi.fn(() => ({ done: Promise.resolve(), stop: vi.fn() })),
    ensureServerImpl: vi.fn(() => Promise.resolve({ ok: true, server })),
    serverReady: true,
    // default fixture: s1 is already a roster member so listing/CRUD tests that predate the
    // membership model keep working without every test wiring up dispatch/browse first.
    roster: { groupBy: 'state', sessions: [{ worktree: '/x/alpha', id: 's1', addedAt: 1 }], collapsed: [] },
    persistRoster: vi.fn((_roster: unknown) => {}),
    persistSeen: vi.fn(),
    // The re-sync of already-streaming projects runs on every tick here, as the periodic-reseed
    // tests below expect; production waits resyncMs (30s) between passes.
    resyncMs: 0,
    // Dispatch refuses a target directory that is gone (#22); these fixtures' paths never existed
    // on disk, so the on-disk check is stubbed to "present" unless a test says otherwise.
    dirExistsImpl: () => true,
  } satisfies Partial<AppProps> as Deps
}

// Writes a key until the condition holds. Node 24 drops the first stdin chunk written after an
// attach/detach cycle re-activates useInput (Node 26 delivers it; the same drop is what made the
// click-after-detach test unpinnable) — a retry makes the tests version-proof without hiding a
// real regression: a broken handler never satisfies the condition no matter how often the key
// lands, and every use sends a key whose repeat is idempotent for what the test asserts.
export const pressUntil = async (stdin: any, key: string, fn: () => any, timeoutMs = WAIT_MS) => {
  const start = Date.now()
  for (;;) {
    stdin.write(key)
    await new Promise((r) => setTimeout(r, 50))
    if (fn()) return
    if (Date.now() - start > timeoutMs) throw new Error(`pressUntil timed out for ${JSON.stringify(key)}`)
  }
}

// --- peek pane (v3 Task 4) ---

export const deferred = () => {
  let resolve: any, reject: any
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// --- Phase 5: dispatch grammar ---

export const withVocab = (deps: any) => {
  deps.client.listAgents = vi.fn(() => Promise.resolve([{ name: 'build' }, { name: 'reviewer' }, { name: 'title' }]))
  deps.client.listCommands = vi.fn(() => Promise.resolve([{ name: 'review' }]))
  deps.client.runShell = vi.fn(() => Promise.resolve({}))
  return deps
}

// --- worktree isolation (agent view: background sessions edit in their own worktree) ---

// Shapes verified live against opencode 1.18.4: POST /experimental/worktree returns
// {name, branch, directory}; the worktree becomes a project of its own; and the repository's
// project row lists it in `sandboxes`.
export const isolatingDeps = () => {
  const deps = makeDeps()
  const wt = '/wt/alpha/fix-the-thing'
  deps.client.listWorktrees = vi.fn(() => Promise.resolve([]))
  deps.client.createWorktree = vi.fn(() =>
    Promise.resolve({ name: 'fix-the-thing', branch: 'opencode/fix-the-thing', directory: wt }),
  )
  deps.client.removeWorktree = vi.fn(() => Promise.resolve(true))
  deps.client.listProjects = vi.fn(() =>
    Promise.resolve([
      { ...project, sandboxes: [wt] },
      { id: 'a-2', worktree: wt, vcs: 'git', sandboxes: [], time: { created: 2, updated: 2000 } },
    ]),
  )
  deps.client.listSessions = vi.fn((dir) =>
    Promise.resolve(
      dir === wt
        ? [{ id: 's9', title: 'in the worktree', time: { updated: Date.now() } }]
        : [{ id: 's1', title: 'fix tests', time: { updated: Date.now() } }],
    ),
  )
  return { deps, wt }
}
