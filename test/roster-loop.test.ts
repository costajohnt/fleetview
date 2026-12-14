// #251: rosterLoop's attach guard and reconnect loop, which neither the real UI (App drops a second
// Enter itself) nor the pty smoke (no live server) can reach.
import { test, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rosterLoop } from '../src/cli.ts'
import type { ParsedArgs } from '../src/cli-args.ts'
import { waitFor } from './helpers.ts'

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fleetview-roster-loop-'))
  vi.stubEnv('FLEETVIEW_STATE_DIR', dir)
  vi.stubEnv('FLEETVIEW_CONFIG_DIR', dir)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

// Records each mounted App's props; never draws anything.
function fakeRender() {
  const mounts: any[] = []
  const renderImpl = vi.fn((element: any) => {
    mounts.push(element.props)
    return { unmount: vi.fn(), clear: vi.fn() }
  })
  return { mounts, renderImpl: renderImpl as any }
}

const server = { host: '127.0.0.1', port: 4096 }
const start = (overrides: Record<string, unknown>) =>
  rosterLoop({ command: '' } as ParsedArgs, {
    rosterFile: join(dir, 'roster.json'),
    serverFile: join(dir, 'server.json'),
    ensureServer: vi.fn(async (s) => ({ ok: true, server: s })),
    first: { ok: true, server },
    ...overrides,
  })

test('a second Enter while an attach is in flight gets the same attachment, not a second one', async () => {
  const { mounts, renderImpl } = fakeRender()
  let finish!: (v: undefined) => void
  const attachImpl = vi.fn(() => new Promise<undefined>((r) => (finish = r)))
  const done = start({ renderImpl, attachImpl })
  await waitFor(() => mounts.length === 1)
  const enter = { type: 'enter', sessionId: 'ses_1', worktree: dir }
  const a = mounts[0].onAction(enter)
  const b = mounts[0].onAction(enter)
  expect(b).toBe(a)
  expect(attachImpl).toHaveBeenCalledTimes(1)
  finish(undefined)
  await a
  // Once it settles the guard reopens.
  mounts[0].onAction(enter)
  expect(attachImpl).toHaveBeenCalledTimes(2)
  finish(undefined)
  mounts[0].onAction({ type: 'quit' })
  await done
})

test('reconnect re-reads server.json and mounts the roster again; quit ends the loop', async () => {
  const { mounts, renderImpl } = fakeRender()
  const fallback = { host: '127.0.0.1', port: 4097 }
  const ensureServer = vi.fn(async () => ({ ok: true, server: fallback }))
  const done = start({ renderImpl, ensureServer })
  await waitFor(() => mounts.length === 1)
  expect(mounts[0].server).toEqual(server)
  expect(ensureServer).not.toHaveBeenCalled()
  mounts[0].onAction({ type: 'reconnect' })
  await waitFor(() => mounts.length === 2)
  expect(ensureServer).toHaveBeenCalledTimes(1)
  expect(mounts[1].server).toEqual(fallback)
  mounts[1].onAction({ type: 'quit' })
  await done
  expect(renderImpl).toHaveBeenCalledTimes(2)
})
