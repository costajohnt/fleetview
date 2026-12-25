// #252: the idle tick is cheap — a process backend is scanned once for every directory, and a
// project merge that changes nothing hands back the same array (no App-wide re-render).
import { test, expect, vi, afterEach } from 'vitest'
import React from 'react'
import { render as inkRender } from 'ink-testing-library'
import { App } from '../src/app.ts'
import { mergeProjects } from '../src/use-discovery.ts'
import { claudeNormaliser, normaliseClaudeSessions } from '../src/backends/claude/normalise.ts'
import { waitFor } from './helpers.ts'

const live: any[] = []
afterEach(() => {
  for (const instance of live.splice(0)) instance.unmount()
})

test('mergeProjects returns prev when the fresh listing changes nothing', () => {
  const prev = [
    { id: 'b', worktree: '/b', time: { created: 1, updated: 20 } },
    { id: 'a', worktree: '/a', time: { created: 1, updated: 10 } },
  ]
  expect(mergeProjects(prev as any, JSON.parse(JSON.stringify(prev)))).toBe(prev)
  // A vanished project is kept, so a listing missing one is still no change.
  expect(mergeProjects(prev as any, [{ id: 'a', worktree: '/a', time: { created: 1, updated: 10 } }] as any)).toBe(prev)
  const bumped = mergeProjects(prev as any, [{ id: 'a', worktree: '/a', time: { created: 1, updated: 30 } }] as any)
  expect(bumped).not.toBe(prev)
  expect(bumped.map((p) => p.worktree)).toEqual(['/a', '/b'])
})

test('the tick lists a backend that can scan many directories once, not once per directory', async () => {
  const fail = () => vi.fn(() => Promise.reject(new Error('ECONNREFUSED')))
  const client = { listProjects: fail(), listSessions: fail(), sessionStatus: fail(), listPermissions: fail(), listQuestions: fail() }
  const listSessionsIn = vi.fn(async (dirs: string[]) => new Map(dirs.map((d) => [d, d === '/x/alpha' ? [{ id: 'c1', title: 'claude work', directory: d, updatedAt: 1 }] : []])))
  const backend = {
    name: 'claude',
    capabilities: { rename: false, delete: false, questions: false },
    listSessions: vi.fn(async () => []),
    listSessionsIn,
    dispatch: vi.fn(),
    prompt: vi.fn(),
    events: vi.fn(() => ({ done: Promise.resolve(), stop: vi.fn() })),
    attach: ({ id }: any) => ['claude', '--resume', id],
    abort: vi.fn(),
    rename: vi.fn(),
    delete: vi.fn(),
    normaliseSessions: (rows: any[] | null | undefined) => normaliseClaudeSessions(rows),
    createNormaliser: () => claudeNormaliser(),
  }
  const instance = inkRender(
    React.createElement(App, {
      server: { host: '127.0.0.1', port: 4900 },
      client: client as any,
      serverReady: true,
      backends: { claude: backend } as any,
      initialBackend: 'claude',
      cwd: '/x/alpha',
      roster: { groupBy: 'state', sessions: [
          { worktree: '/x/alpha', id: 'c1', addedAt: 1, backend: 'claude' },
          { worktree: '/x/beta', id: 'c2', addedAt: 1, backend: 'claude' },
        ],
      },
      persistRoster: vi.fn(),
      persistSeen: vi.fn(),
      dirExistsImpl: () => true,
      onAction: vi.fn(),
    } as any),
  )
  live.push(instance)
  await waitFor(() => listSessionsIn.mock.calls.length > 0)
  expect(listSessionsIn.mock.calls[0][0]).toEqual(expect.arrayContaining(['/x/alpha', '/x/beta']))
  expect(backend.listSessions).not.toHaveBeenCalled()
  // One subscription per directory still: the events stay per directory.
  expect(backend.events).toHaveBeenCalledTimes(2)
  await waitFor(() => (instance.lastFrame() ?? '').includes('claude work'))
})
