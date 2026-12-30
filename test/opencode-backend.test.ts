import { beforeEach, test, expect, vi } from 'vitest'
import { createOpencodeBackend } from '../src/backends/opencode/index.ts'
import { noteOpencodeApi, resetOpencodeApiMemo } from '../src/backends/opencode/client.ts'
import { ownershipLost, ownershipVerified } from '../src/backends/opencode/request.ts'

const server = { host: '127.0.0.1', port: 4900 }
// Only the methods the adapter is allowed to reach for: a fake that grew every OpencodeClient method
// would stop these tests from noticing the adapter calling something it shouldn't.
const fakeClient = () => ({
  promptAsync: vi.fn(() => Promise.resolve(null)),
  abortSession: vi.fn(() => Promise.resolve(null)),
  renameSession: vi.fn(() => Promise.resolve(null)),
  deleteSession: vi.fn(() => Promise.resolve(null)),
  forkSession: vi.fn(() => Promise.resolve({ id: 's2' })),
  listMessages: vi.fn(() => Promise.resolve([])),
  runShell: vi.fn(() => Promise.resolve(null)),
  respondPermission: vi.fn(() => Promise.resolve(true)),
  respondQuestion: vi.fn(() => Promise.resolve(true)),
})

// As probeServer leaves it for a 1.x server; attach reads the probed API.
beforeEach(() => {
  resetOpencodeApiMemo()
  noteOpencodeApi('http://127.0.0.1:4900', 1)
})

const backend = (client: any = fakeClient(), tuiEnv = (env: NodeJS.ProcessEnv) => env) => createOpencodeBackend({ server, client, tuiEnv })

test('every call carries the directory through to the client', async () => {
  const client = fakeClient()
  const b = backend(client)
  await b.prompt('s1', 'run the tests', '/x/alpha')
  await b.abort('s1', '/x/alpha')
  await b.rename('s1', 'alpha', '/x/alpha')
  await b.delete('s1', '/x/alpha')
  await b.fork!('s1', '/x/alpha')
  await b.listMessages!('s1', '/x/alpha')
  await b.shell!('s1', 'git status', '/x/alpha')
  await b.respondPermission!('per_1', 'once', '/x/alpha')
  await b.respondQuestion!('que_1', [['merge']], '/x/alpha')
  expect(client.respondPermission).toHaveBeenCalledWith('per_1', 'once', '/x/alpha')
  expect(client.respondQuestion).toHaveBeenCalledWith('que_1', [['merge']], '/x/alpha')
  expect(client.promptAsync).toHaveBeenCalledWith('s1', 'run the tests', '/x/alpha')
  expect(client.abortSession).toHaveBeenCalledWith('s1', '/x/alpha')
  expect(client.renameSession).toHaveBeenCalledWith('s1', 'alpha', '/x/alpha')
  expect(client.deleteSession).toHaveBeenCalledWith('s1', '/x/alpha')
  expect(client.forkSession).toHaveBeenCalledWith('s1', '/x/alpha')
  expect(client.listMessages).toHaveBeenCalledWith('s1', '/x/alpha')
  expect(client.runShell).toHaveBeenCalledWith('s1', 'git status', '/x/alpha')
})

test('attach argv is the opencode attach command, pointed at the session and its worktree', () => {
  expect(backend().attach({ id: 's1', directory: '/x/alpha' }).argv).toEqual([
    'opencode',
    'attach',
    'http://127.0.0.1:4900',
    '-s',
    's1',
    '--dir',
    '/x/alpha',
  ])
})

// #261: the attach client authenticates with the server password, and the session lives on the
// server, so the spec carries the full env and says a detach loses nothing.
test('attach hands the client the full env and survives a detach', () => {
  const spec = backend().attach({ id: 's1', directory: '/x/alpha' })
  expect(spec.env).toBe(process.env)
  expect(spec.survivesDetach).toBe(true)
})

// ← back to the roster rides in the attach client's environment, for either API: the client binary's
// own version decides what it gets (opencode-back-arrow.ts), not the server's.
test('an attach gets the back-arrow environment whichever API the server speaks', () => {
  // The client binary's own version picks the mechanism (opencode-back-arrow.ts), so both argv shapes
  // go through the same seam: 1.x's `attach` and 2.x's `--server`.
  const tuiEnv = vi.fn((env: NodeJS.ProcessEnv) => ({ ...env, MARKER: 'on' }))
  const one = backend(fakeClient(), tuiEnv).attach({ id: 's1', directory: '/x/alpha' })
  expect(one.argv.slice(0, 2)).toEqual(['opencode', 'attach'])
  expect(one.env.MARKER).toBe('on')
  expect(tuiEnv).toHaveBeenCalledWith(process.env)
  noteOpencodeApi('http://127.0.0.1:4900', 2)
  tuiEnv.mockClear()
  const two = backend(fakeClient(), tuiEnv).attach({ id: 's1', directory: '/x/alpha' })
  expect(two.argv.slice(0, 2)).toEqual(['opencode', '--server'])
  expect(two.env.MARKER).toBe('on')
  expect(tuiEnv).toHaveBeenCalledWith(process.env)
})

// Working out that environment finds the client's version and may write a file, so building the spec
// must not: dropGhost builds one only to learn whether an attach would be refused.
test('an attach spec works out its environment only when it is read', () => {
  const tuiEnv = vi.fn((env: NodeJS.ProcessEnv) => ({ ...env, MARKER: 'on' }))
  const spec = backend(fakeClient(), tuiEnv).attach({ id: 's1', directory: '/x/alpha' })
  expect(tuiEnv).not.toHaveBeenCalled()
  expect(spec.argv.slice(0, 2)).toEqual(['opencode', 'attach'])
  expect(spec.env.MARKER).toBe('on')
  expect(tuiEnv).toHaveBeenCalledTimes(1)
})

// opencode is the parity baseline, so every flag is true — the flags exist to describe the backends
// that can't do these things, and this pins the baseline they're compared against.
test('opencode declares the full capability set', () => {
  expect(backend().capabilities).toEqual({ rename: true, delete: true, savedReplies: true, serverDispatch: true })
  expect(backend().name).toBe('opencode')
})

// The id is server-supplied and the server may be an adopted foreign one; it becomes argv on
// attach, so a malformed one is refused with a throw rather than handed to a spawn.
test('attach refuses a session id with flag syntax or control bytes', () => {
  expect(() => backend().attach({ id: '--banner', directory: '/x/alpha' })).toThrow(/malformed session id/)
  expect(() => backend().attach({ id: `ok${String.fromCharCode(27)}[2Jbad`, directory: '/x/alpha' })).toThrow(/malformed session id/)
})

// #182: 1.x's --dir value is server-supplied too, and gets the same absolute-path check as 2.x's
// bare argument.
test('1.x attach refuses a directory that is not absolute', () => {
  expect(() => backend().attach({ id: 's1', directory: '--help' })).toThrow(/non-absolute directory/)
  expect(() => backend().attach({ id: 's1', directory: 'rel/dir' })).toThrow(/non-absolute directory/)
})

// #186: the API comes from the probe, and a server nothing probed gets no guessed 1.x argv.
test('attach follows the probed API, and refuses a server that was never probed', () => {
  noteOpencodeApi('http://127.0.0.1:4900', 2)
  expect(backend().attach({ id: 's1', directory: '/x/alpha' }).argv).toEqual(['opencode', '--server', 'http://127.0.0.1:4900', '-s', 's1', '/x/alpha'])
  resetOpencodeApiMemo()
  expect(() => backend().attach({ id: 's1', directory: '/x/alpha' })).toThrow(/not been probed/)
})

// #216: the attached TUI reads the password from its env, so it is held back like every request.
test('attach waits for a re-verified server after a lost connection when a password is set', () => {
  vi.stubEnv('OPENCODE_SERVER_PASSWORD', 'hunter2')
  try {
    ownershipLost('http://127.0.0.1:4900')
    expect(() => backend().attach({ id: 's1', directory: '/x/alpha' })).toThrow(/lost the connection/)
    ownershipVerified('http://127.0.0.1:4900')
    expect(backend().attach({ id: 's1', directory: '/x/alpha' }).argv[1]).toBe('attach')
  } finally {
    vi.unstubAllEnvs()
  }
})
