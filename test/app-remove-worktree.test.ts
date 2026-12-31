import React from 'react'
import { test, expect, vi, afterEach } from 'vitest'
import { waitFor } from './helpers.ts'
import { pressUntil } from './app-helpers.ts'
import { render } from 'ink-testing-library'
import { App } from '../src/app.ts'
import { SHELL_JOB_TTL_MS, useShellJobExpiry } from '../src/use-shell-job-expiry.ts'

// The TUI half of the worktree-removal guard: ^x^x on the last session in an isolated worktree asks
// the server to remove it, and a rejection there must be said out loud, not swallowed. Same deps
// shape as app.test.ts's makeDeps, trimmed to what the delete path touches.
const live: any[] = []
afterEach(() => {
  for (const instance of live.splice(0)) instance.unmount()
})
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '')

const server = { host: '127.0.0.1', port: 4900 }
const repo = '/x/alpha'
const wt = '/wt/alpha/fix-the-thing'

test('^x^x says so when the session is deleted but its worktree could not be removed', async () => {
  const client = {
    listProjects: vi.fn(() =>
      Promise.resolve([
        { id: 'a-1', worktree: repo, vcs: 'git', sandboxes: [wt], time: { created: 1, updated: 1000 } },
        { id: 'a-2', worktree: wt, vcs: 'git', sandboxes: [], time: { created: 2, updated: 2000 } },
      ]),
    ),
    listSessions: vi.fn((dir: string) => Promise.resolve(dir === wt ? [{ id: 's9', title: 'in the worktree', time: { updated: Date.now() } }] : [])),
    deleteSession: vi.fn(() => Promise.resolve({})),
    removeWorktree: vi.fn(() => Promise.reject(new Error('DELETE /experimental/worktree → 500'))),
    listMessages: vi.fn(() => Promise.resolve([])),
    sessionStatus: vi.fn(() => Promise.resolve({})),
    listPermissions: vi.fn(() => Promise.resolve([])),
    listQuestions: vi.fn(() => Promise.resolve([])),
    abortSession: vi.fn(() => Promise.resolve({})),
  }
  const deps = {
    server,
    client,
    connectEventsImpl: vi.fn(() => ({ done: Promise.resolve(), stop: vi.fn() })),
    ensureServerImpl: vi.fn(() => Promise.resolve({ ok: true, server })),
    serverReady: true,
    roster: { groupBy: 'state', sessions: [{ worktree: wt, id: 's9', addedAt: 1 }] },
    persistRoster: vi.fn(),
    persistSeen: vi.fn(),
    dirExistsImpl: () => true,
    worktreeSafetyImpl: vi.fn(() => ({ removable: true, reason: null })),
  }
  const instance = render(React.createElement(App as any, { ...deps, onAction: vi.fn() }))
  live.push(instance)
  const frame = () => stripAnsi(instance.lastFrame() ?? '')
  await waitFor(() => frame().includes('in the worktree'))
  instance.stdin.write('\x18')
  await waitFor(() => frame().includes('again to delete'))
  instance.stdin.write('\x18')
  await waitFor(() => client.removeWorktree.mock.calls.length > 0)
  expect(client.deleteSession).toHaveBeenCalledWith('s9', wt)
  expect(client.removeWorktree).toHaveBeenCalledWith(wt, repo)
  await waitFor(() => frame().includes('session deleted, but its worktree could not be removed'))
})

// #259 item 5: a group delete that takes every session of a worktree removes the worktree once,
// after the last one. Each sibling used to still count the other from the render snapshot.
test('^x^x on a group holding every session of a worktree removes the worktree after the last delete', async () => {
  const client = {
    listProjects: vi.fn(() =>
      Promise.resolve([
        { id: 'a-1', worktree: repo, vcs: 'git', sandboxes: [wt], time: { created: 1, updated: 1000 } },
        { id: 'a-2', worktree: wt, vcs: 'git', sandboxes: [], time: { created: 2, updated: 2000 } },
      ]),
    ),
    listSessions: vi.fn((dir: string) =>
      Promise.resolve(dir === wt ? [{ id: 's9', title: 'first', time: { updated: Date.now() } }, { id: 's10', title: 'second', time: { updated: Date.now() - 1 } }] : []),
    ),
    deleteSession: vi.fn(() => Promise.resolve({})),
    removeWorktree: vi.fn(() => Promise.resolve({})),
    listMessages: vi.fn(() => Promise.resolve([])),
    sessionStatus: vi.fn(() => Promise.resolve({})),
    listPermissions: vi.fn(() => Promise.resolve([])),
    listQuestions: vi.fn(() => Promise.resolve([])),
    abortSession: vi.fn(() => Promise.resolve({})),
  }
  const deps = {
    server,
    client,
    connectEventsImpl: vi.fn(() => ({ done: Promise.resolve(), stop: vi.fn() })),
    ensureServerImpl: vi.fn(() => Promise.resolve({ ok: true, server })),
    serverReady: true,
    roster: { groupBy: 'state', sessions: [{ worktree: wt, id: 's9', addedAt: 1 }, { worktree: wt, id: 's10', addedAt: 2 }] },
    persistRoster: vi.fn(),
    persistSeen: vi.fn(),
    dirExistsImpl: () => true,
    worktreeSafetyImpl: vi.fn(() => ({ removable: true, reason: null })),
  }
  const instance = render(React.createElement(App as any, { ...deps, onAction: vi.fn() }))
  live.push(instance)
  const frame = () => stripAnsi(instance.lastFrame() ?? '')
  await waitFor(() => frame().includes('first') && frame().includes('second'))
  instance.stdin.write('\x02') // browse: grouped by project
  await waitFor(() => frame().includes('add/remove'))
  await pressUntil(instance.stdin, '\x1B[A', () => frame().includes('▾ expanded')) // up onto the group header
  instance.stdin.write('\x18')
  await waitFor(() => frame().includes('again to delete 2 sessions'))
  instance.stdin.write('\x18')
  await waitFor(() => client.deleteSession.mock.calls.length === 2 && client.removeWorktree.mock.calls.length > 0)
  expect(client.removeWorktree).toHaveBeenCalledTimes(1)
  expect(client.removeWorktree).toHaveBeenCalledWith(wt, repo)
})

// #378: the 5-minute cleanup of a finished `!` job. Nothing leads back to the worktree afterwards, so it
// goes the way ^x^x takes it.
const expiredJob = async ({ deleteSession = () => Promise.resolve({}), safety = { removable: true, reason: null as string | null }, sibling = false } = {}) => {
  const old = Date.now() - SHELL_JOB_TTL_MS - 1000
  const client = {
    listProjects: vi.fn(() =>
      Promise.resolve([
        { id: 'a-1', worktree: repo, vcs: 'git', sandboxes: [wt], time: { created: 1, updated: 1000 } },
        { id: 'a-2', worktree: wt, vcs: 'git', sandboxes: [], time: { created: 2, updated: 2000 } },
      ]),
    ),
    listSessions: vi.fn((dir: string) =>
      Promise.resolve(dir === wt ? [{ id: 's9', title: 'npm test', time: { updated: old } }, ...(sibling ? [{ id: 's10', title: 'a fork', time: { updated: old } }] : [])] : []),
    ),
    deleteSession: vi.fn(deleteSession),
    removeWorktree: vi.fn(() => Promise.resolve({})),
    listMessages: vi.fn(() => Promise.resolve([])),
    sessionStatus: vi.fn(() => Promise.resolve({})),
    listPermissions: vi.fn(() => Promise.resolve([])),
    listQuestions: vi.fn(() => Promise.resolve([])),
    abortSession: vi.fn(() => Promise.resolve({})),
  }
  const persistRoster = vi.fn()
  const worktreeSafetyImpl = vi.fn(() => safety)
  const instance = render(
    React.createElement(App as any, {
      server,
      client,
      connectEventsImpl: vi.fn(() => ({ done: Promise.resolve(), stop: vi.fn() })),
      ensureServerImpl: vi.fn(() => Promise.resolve({ ok: true, server })),
      serverReady: true,
      roster: { groupBy: 'state', sessions: [{ worktree: wt, id: 's9', addedAt: 1, shell: true }] },
      persistRoster,
      persistSeen: vi.fn(),
      dirExistsImpl: () => true,
      worktreeSafetyImpl,
      projectPollMs: 40,
      onAction: vi.fn(),
    }),
  )
  live.push(instance)
  await waitFor(() => client.deleteSession.mock.calls.length > 0)
  return { client, worktreeSafetyImpl, persistRoster, frame: () => stripAnsi(instance.lastFrame() ?? '') }
}
const settle = () => new Promise((r) => setTimeout(r, 300)) // several polls

test('an expired shell job takes its worktree with it', async () => {
  const { client } = await expiredJob()
  await waitFor(() => client.removeWorktree.mock.calls.length > 0)
  await settle()
  expect(client.deleteSession).toHaveBeenCalledTimes(1)
  expect(client.removeWorktree.mock.calls).toEqual([[wt, repo]])
})

test('an expired shell job already deleted elsewhere is not retried', async () => {
  const { client, persistRoster } = await expiredJob({ deleteSession: () => Promise.reject(Object.assign(new Error('404'), { status: 404 })) })
  await waitFor(() => client.removeWorktree.mock.calls.length > 0)
  await settle()
  expect(client.deleteSession).toHaveBeenCalledTimes(1)
  expect(persistRoster.mock.lastCall![0].sessions).toEqual([])
})

test('an expired shell job keeps a worktree that holds work or another session', async () => {
  const dirty = await expiredJob({ safety: { removable: false, reason: 'uncommitted changes' } })
  await waitFor(() => dirty.frame().includes('kept the worktree — uncommitted changes'))
  expect(dirty.client.removeWorktree).not.toHaveBeenCalled()
  const shared = await expiredJob({ sibling: true })
  await settle()
  expect(shared.client.removeWorktree).not.toHaveBeenCalled()
  expect(shared.worktreeSafetyImpl).not.toHaveBeenCalled()
})

// A poll that lands before the roster update has rendered still sees the job. Here it never renders.
test('an expired shell job is deleted once, even while the roster still shows it', async () => {
  const job = { worktree: wt, id: 's9', addedAt: 1, shell: true }
  const row: any = { projectKey: wt, id: 's9', status: 'idle', updatedAt: Date.now() - SHELL_JOB_TTL_MS - 1000 }
  const client: any = { deleteSession: vi.fn(() => Promise.resolve({})) }
  const removeWorktreeFor = vi.fn(() => Promise.resolve())
  const Sweeper = () => {
    useShellJobExpiry({
      rosterState: { groupBy: 'state', sessions: [job], collapsed: [] } as any,
      byProjectSessions: new Map([[wt, [row]]]),
      client,
      store: { apply: vi.fn() } as any,
      projectPollMs: 10,
      updateRoster: vi.fn(),
      removeWorktreeFor,
    })
    return null
  }
  live.push(render(React.createElement(Sweeper)))
  await waitFor(() => removeWorktreeFor.mock.calls.length > 0)
  await settle()
  expect(client.deleteSession).toHaveBeenCalledTimes(1)
  expect(removeWorktreeFor).toHaveBeenCalledTimes(1)
})
