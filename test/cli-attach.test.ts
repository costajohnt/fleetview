import { test, expect, vi } from 'vitest'

// Force the no-pty fallback path in attachLoop: with node-pty unavailable, `pty` is null and
// attachLoop hands the terminal straight to spawnSync.
vi.mock('node-pty', () => {
  throw new Error('no pty in test')
})

// Capture spawnSync so the test can read the options it was handed — the cwd is the regression.
const spawnSync = vi.fn(() => ({}))
vi.mock('node:child_process', async (orig) => ({ ...(await (orig() as Promise<object>)), spawnSync }))

const { attachLoop } = await import('../src/cli.ts')

const claudeAttach = (env: object = {}) => ({ attach: ({ id }: any) => ({ argv: ['claude', '--resume', id], env, survivesDetach: false }) })

// A process-backed resume (`claude --resume <id>`) is cwd-scoped: without cwd it fails "No
// conversation found" from fleetview's own directory. The pty path already passes cwd; this pins
// that the no-pty fallback does too.
test('the no-pty attach fallback runs the resume in the session’s worktree', async () => {
  const out = { close: vi.fn(), open: vi.fn(), write: vi.fn() }
  const backends = { claude: claudeAttach() } as any
  const result = await attachLoop({ backend: 'claude', sessionId: 'c1', worktree: '/repo/alpha' }, out, null, backends)
  expect(result).toBeUndefined()
  expect(spawnSync).toHaveBeenCalledWith('claude', ['--resume', 'c1'], expect.objectContaining({ stdio: 'inherit', cwd: '/repo/alpha' }))
})

// Same rule as the pty path (#50, #261): the env is the one the backend's attach spec names, so a
// scoped process-backed env and opencode's password-carrying one both reach the child unchanged.
test('the no-pty attach fallback hands a process-backed resume the scoped env', async () => {
  spawnSync.mockClear()
  const out = { close: vi.fn(), open: vi.fn(), write: vi.fn() }
  const claudeEnv = { PATH: '/usr/bin' }
  const opencodeEnv = { OPENCODE_SERVER_PASSWORD: 'minted-for-the-server' }
  const backends = {
    claude: claudeAttach(claudeEnv),
    opencode: { attach: ({ id }: any) => ({ argv: ['opencode', 'attach', '-s', id], env: opencodeEnv, survivesDetach: true }) },
  } as any
  await attachLoop({ backend: 'claude', sessionId: 'c1', worktree: '/repo/alpha' }, out, null, backends)
  expect((spawnSync.mock.calls[0] as any)[2].env).toBe(claudeEnv)
  await attachLoop({ sessionId: 'o1', worktree: '/repo/alpha' }, out, null, backends)
  expect((spawnSync.mock.calls[1] as any)[2].env).toBe(opencodeEnv)
})

// The no-pty fallback hands the terminal over wholesale, so it comes back to exactly the mess the
// pty path does (#5) and needs the same screen wipe on the way out.
test('the no-pty attach fallback clears the screen on the way back', async () => {
  const out = { close: vi.fn(), open: vi.fn(), write: vi.fn() }
  const instance = { clear: vi.fn() }
  const backends = { claude: claudeAttach() } as any
  await attachLoop({ backend: 'claude', sessionId: 'c1', worktree: '/repo/alpha' }, out, instance, backends)
  expect(instance.clear).toHaveBeenCalled()
  expect(out.write).toHaveBeenCalledWith('\x1b[2J\x1b[3J\x1b[H')
})

// H1 (audit 2026-11-07): a backend that refuses to spell the attach (STILL_WORKING while its
// headless run is alive) must come back to the roster as a message, with nothing spawned and the
// terminal never handed over.
test('a refused attach is reported, not spawned', async () => {
  spawnSync.mockClear()
  const out = { close: vi.fn(), open: vi.fn(), write: vi.fn() }
  const backends = {
    claude: {
      attach: () => {
        throw new Error('still working')
      },
    },
  } as any
  const result = await attachLoop({ backend: 'claude', sessionId: 'c1', worktree: '/repo/alpha' }, out, null, backends)
  expect(result).toEqual({ message: 'still working' })
  expect(spawnSync).not.toHaveBeenCalled()
  expect(out.close).not.toHaveBeenCalled()
})
