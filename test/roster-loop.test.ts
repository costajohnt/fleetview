// #251: rosterLoop's attach guard and reconnect loop, which neither the real UI (App drops a second
// Enter itself) nor the pty smoke (no live server) can reach. And what it hands App, which every App
// test replaces with its own.
import { test, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rosterLoop } from '../src/cli.ts'
import { saveServer } from '../src/registry.ts'
import { defaultSeenFile, loadSeen } from '../src/seen-store.ts'
import { diffRoster, loadRoster, withMember } from '../src/roster-store.ts'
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

// #345
test('the mounted roster saves to roster.json and seen.json', async () => {
  const { mounts, renderImpl } = fakeRender()
  const done = start({ renderImpl })
  await waitFor(() => mounts.length === 1)
  const { roster, persistRoster, persistSeen, onAction } = mounts[0]
  const next = withMember(roster, dir, 'ses_1')
  persistRoster(next, diffRoster(roster, next))
  expect(loadRoster(join(dir, 'roster.json')).sessions).toMatchObject([{ worktree: dir, id: 'ses_1' }])
  persistSeen({ [`${dir}:ses_1`]: { updated: 10, hasRun: true } }, [])
  expect(loadSeen(defaultSeenFile())).toMatchObject({ [`${dir}:ses_1`]: { updated: 10, hasRun: true } })
  onAction({ type: 'quit' })
  await done
})

test.each([['', true], ['1', false]])('FLEETVIEW_NO_ISOLATE=%j mounts the roster with isolate %s', async (value, isolate) => {
  vi.stubEnv('FLEETVIEW_NO_ISOLATE', value)
  const { mounts, renderImpl } = fakeRender()
  const done = start({ renderImpl })
  await waitFor(() => mounts.length === 1)
  expect(mounts[0].isolate).toBe(isolate)
  mounts[0].onAction({ type: 'quit' })
  await done
})

// #346: `first` stands for opencode's own service record, which recovery must not start from (#254);
// `mounted` keeps a recovery from starting opencode's service (#301).
test('recovery from a mounted roster starts from server.json and says a roster is mounted', async () => {
  const { mounts, renderImpl } = fakeRender()
  const saved = { host: '127.0.0.1', port: 4097, pid: 42, password: 'ours' }
  saveServer(join(dir, 'server.json'), saved)
  const ensureServer = vi.fn(async (s) => ({ ok: true, server: s }))
  const done = start({ renderImpl, ensureServer, first: { ok: true, server: { ...server, password: 'service' } } })
  await waitFor(() => mounts.length === 1)
  await mounts[0].ensureServerImpl()
  expect(ensureServer.mock.calls).toEqual([[saved, { mounted: true }]])
  mounts[0].onAction({ type: 'quit' })
  await done
})
