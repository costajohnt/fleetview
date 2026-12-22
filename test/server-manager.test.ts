import { test, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { spawnServer, isServerHealthy, isAuthEnforced, probeServer, readOpencodeService, startOpencodeService, makeEnsureServer } from '../src/backends/opencode/server-manager.ts'
import { serverHome } from '../src/backends/opencode/client-v2.ts'
import { homedir, tmpdir } from 'node:os'
import { mkdtempSync, existsSync, closeSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { SERVER_FILE } from './helpers.ts'

// What a real `opencode serve` answers GET /project with — verified against opencode 1.18.5, which
// reports its global project even with a completely fresh config dir. `[]` is deliberately NOT this:
// an empty array is what any listener can produce without implementing opencode at all.
const PROJECTS = [{ id: 'global', worktree: '/', time: { created: 1, updated: 1 }, sandboxes: [] }]

const withPassword = async (value: any, fn: any) => {
  const previous = process.env.OPENCODE_SERVER_PASSWORD
  if (value === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
  else process.env.OPENCODE_SERVER_PASSWORD = value
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
    else process.env.OPENCODE_SERVER_PASSWORD = previous
  }
}

test('isAuthEnforced is true with no password (nothing to enforce), without probing', async () => {
  const fetchImpl = vi.fn()
  await withPassword(undefined, async () => {
    expect(await isAuthEnforced({ host: '127.0.0.1', port: 4900 }, fetchImpl)).toBe(true)
  })
  expect(fetchImpl).not.toHaveBeenCalled()
})

test('isAuthEnforced is true when an unauthenticated probe is rejected (401)', async () => {
  const fetchImpl = vi.fn(() => Promise.resolve({ status: 401 }))
  await withPassword('hunter2', async () => {
    expect(await isAuthEnforced({ host: '127.0.0.1', port: 4900 }, fetchImpl as any)).toBe(true)
  })
  // Probes WITHOUT a credential — the whole point is to see whether the server rejects it.
  expect((fetchImpl.mock.calls[0] as any)[1].headers).toBeUndefined()
})

test('isAuthEnforced is false when a password is set but the server answers anyway', async () => {
  const fetchImpl = vi.fn(() => Promise.resolve({ status: 200 }))
  await withPassword('hunter2', async () => {
    expect(await isAuthEnforced({ host: '127.0.0.1', port: 4900 }, fetchImpl as any)).toBe(false)
  })
})

test('isAuthEnforced does not count a proxied 401 on /api/info that is not 2.x\'s own', async () => {
  const fetchImpl = vi.fn((url: string) =>
    Promise.resolve(url.endsWith('/project') ? { status: 200 } : { status: 401, json: () => Promise.resolve({ error: 'unauthorized' }) }),
  )
  await withPassword('hunter2', async () => {
    expect(await isAuthEnforced({ host: '127.0.0.1', port: 4900 }, fetchImpl as any)).toBe(false)
  })
})

test('isAuthEnforced counts 2.x\'s own 401 on /api/info', async () => {
  const fetchImpl = vi.fn((url: string) =>
    Promise.resolve(url.endsWith('/project') ? { status: 200 } : { status: 401, json: () => Promise.resolve({ _tag: 'UnauthorizedError' }) }),
  )
  await withPassword('hunter2', async () => {
    expect(await isAuthEnforced({ host: '127.0.0.1', port: 4900 }, fetchImpl as any)).toBe(true)
  })
})

// #202: a failed check is no evidence either way. Reading it as "enforced" let a listener that hung
// this one request keep receiving the password.
test('isAuthEnforced reports null, not true, on a network failure', async () => {
  const fetchImpl = vi.fn(() => Promise.reject(new Error('ECONNRESET')))
  await withPassword('hunter2', async () => {
    expect(await isAuthEnforced({ host: '127.0.0.1', port: 4900 }, fetchImpl)).toBeNull()
  })
})

test('spawnServer runs opencode serve detached from its own empty directory, not ~ (#172)', () => {
  const child = { pid: 999, unref: vi.fn(), on: vi.fn() }
  const spawnImpl = vi.fn(() => child)
  const server = { host: '127.0.0.1', port: 4900 }
  const pid = spawnServer(server, { spawnImpl, logFd: 'ignore' } as any)
  expect(pid).toBe(999)
  expect(spawnImpl).toHaveBeenCalledWith(
    'opencode',
    ['serve', '--port', '4900', '--hostname', '127.0.0.1'],
    expect.objectContaining({ cwd: serverHome(), detached: true, stdio: ['ignore', 'ignore', 'ignore'] }),
  )
  expect(serverHome()).not.toBe(homedir())
  expect(existsSync(serverHome())).toBe(true)
  expect(child.unref).toHaveBeenCalled()
})

test('isServerHealthy true when /project responds ok with an opencode project list', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const okFetch = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(PROJECTS) }))
  expect(await isServerHealthy(server, okFetch as any)).toBe(true)
  expect(okFetch).toHaveBeenCalledWith(
    'http://127.0.0.1:4900/project',
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  )
})

// The health probe gates every startup path in makeEnsureServer. It used to send no credential, so
// with OPENCODE_SERVER_PASSWORD set the live server answered 401, fleetview read that as a dead server,
// and ensureServer walked eleven ports spawning replacements that all 401'd the same way — turning
// the documented mitigation on stopped fleetview booting at all.
// Still true, but the credential now rides on a RETRY, not the first request: the probe asks
// unauthenticated, and only a 401 — the listener saying it wants a credential — earns one.
test('isServerHealthy sends the same basic auth the client does, once a 401 asks for it', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const okFetch = vi.fn(() =>
    okFetch.mock.calls.length === 1
      ? Promise.resolve({ status: 401 })
      : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(PROJECTS) }),
  )
  await withPassword('hunter2', async () => {
    expect(await isServerHealthy(server, okFetch as any)).toBe(true)
  })
  expect((okFetch.mock.calls[0] as any)[1].headers).toBeUndefined()
  expect(okFetch).toHaveBeenLastCalledWith(
    'http://127.0.0.1:4900/project',
    expect.objectContaining({
      headers: { authorization: `Basic ${Buffer.from('opencode:hunter2').toString('base64')}` },
    }),
  )
})

// SEC1: the saved password is presented only to something that already proved it wants one. A
// listener that answers 200 never sees it, however healthy it looks.
test('probeServer never sends the password to a listener that did not ask for it', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const okFetch = vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(PROJECTS) }))
  await withPassword('hunter2', async () => {
    expect(await probeServer(server, okFetch as any)).toBe('healthy')
  })
  expect(okFetch).toHaveBeenCalledTimes(1)
  expect((okFetch.mock.calls[0] as any)[1].headers).toBeUndefined()
})

test('probeServer reports unauthorized without a second request when there is no password to offer', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const fetchImpl = vi.fn(() => Promise.resolve({ ok: false, status: 401 }))
  await withPassword(undefined, async () => {
    expect(await probeServer(server, fetchImpl as any)).toBe('unauthorized')
  })
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

// #202: once the password has gone out on the retry, the listener has seen it. A 2xx that isn't
// opencode is a rejection; any other non-2xx, or no answer, is `unconfirmed`, never `unreachable`,
// because only the caller can tell fleetview's own booting server from a stranger copying its 503.
test('probeServer never reports unreachable once the password has been presented', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const cases: [() => Promise<any>, string][] = [
    [() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) }), 'unauthorized'],
    [() => Promise.resolve({ ok: false, status: 500 }), 'unconfirmed'],
    [() => Promise.resolve({ ok: false, status: 404 }), 'unconfirmed'],
    [() => Promise.resolve({ ok: false, status: 503 }), 'unconfirmed'],
    [() => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ version: '2.3.2', pid: 1 }) }), 'unconfirmed'], // a copyable boot body
    [() => Promise.reject(new Error('ECONNRESET')), 'unconfirmed'],
  ]
  for (const [second, expected] of cases) {
    let call = 0
    const fetchImpl = vi.fn(() => (call++ === 0 ? Promise.resolve({ ok: false, status: 401 }) : second()))
    await withPassword('hunter2', async () => {
      expect(await probeServer(server, fetchImpl as any)).toBe(expected)
    })
  }
})

// #213: with an expected pid, 2.x's /api/info answer must name it (or its child, behind an npm
// launcher) on every status, or the listener that just saw the password is not the expected server.
test('probeServer matches the pid /api/info reports against the expected one', async () => {
  const server = { host: '127.0.0.1', port: 4900, pid: 4242 }
  const info = (status: number, body?: unknown) => () =>
    Promise.resolve({ ok: status < 300, status, json: () => (body === undefined ? Promise.reject(new Error('no body')) : Promise.resolve(body)) })
  const cases: [() => Promise<any>, string, number | null][] = [
    [info(200, { version: '2.3.2', pid: 4242 }), 'healthy', null],
    [info(200, { version: '2.3.2', pid: 5000 }), 'healthy', 4242], // the server under its launcher
    [info(200, { version: '2.3.2', pid: 999 }), 'unauthorized', 1],
    [info(503, { version: '2.3.2', pid: 4242 }), 'unconfirmed', null], // the expected server booting
    [info(503, { version: '2.3.2', pid: 999 }), 'unauthorized', 1],
    [info(500), 'unauthorized', null],
    [() => Promise.reject(new Error('ECONNRESET')), 'unauthorized', null], // took the password and hung up
  ]
  for (const [authed, expected, parent] of cases) {
    const fetchImpl = vi.fn((url: string, init: any) => {
      if (url.endsWith('/project')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new Error('html')) })
      if (!init.headers) return Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve({ _tag: 'UnauthorizedError' }) })
      return authed()
    })
    await withPassword('hunter2', async () => {
      expect(await probeServer(server, fetchImpl as any, () => parent)).toBe(expected)
    })
  }
})

test('probeServer accepts the expected pid a few launcher levels up, not further', async () => {
  const parents: Record<number, number> = { 5002: 5001, 5001: 5000, 5000: 4242, 6003: 6002, 6002: 6001, 6001: 6000, 6000: 4242 }
  for (const [pid, expected] of [[5002, 'healthy'], [6003, 'unauthorized']] as const) {
    const fetchImpl = vi.fn((url: string, init: any) => {
      if (url.endsWith('/project')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new Error('html')) })
      if (!init.headers) return Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve({ _tag: 'UnauthorizedError' }) })
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ version: '2.3.2', pid }) })
    })
    await withPassword('hunter2', async () => {
      expect(await probeServer({ host: '127.0.0.1', port: 4900, pid: 4242 }, fetchImpl as any, (p) => parents[p] ?? null)).toBe(expected)
    })
  }
})

// #213: a 2.x server never wants a credential on /project, so one known to be 2.x is not offered it
// there; a listener answering as 1.x would otherwise get the password with no pid to check.
test('probeServer does not offer a 2.x server\'s password on 1.x\'s route', async () => {
  const fetchImpl = vi.fn((url: string, init: any) =>
    Promise.resolve(url.endsWith('/project') ? { ok: false, status: 401, json: () => Promise.resolve({}) } : { ok: false, status: 404, json: () => Promise.resolve({}) }),
  )
  await withPassword('hunter2', async () => {
    expect(await probeServer({ host: '127.0.0.1', port: 4900, pid: 4242, api: 2 }, fetchImpl as any)).toBe('unauthorized')
  })
  expect(fetchImpl.mock.calls.every((call: any) => !call[1].headers)).toBe(true)
})

// #216 follow-up: nor does a 1.x answer stand in for it. A stranger on a recorded 2.x server's port
// that answers /project with a project list would otherwise pass with no credential and no pid.
test('probeServer treats a 1.x answer for a server recorded as 2.x as a stranger', async () => {
  const fetchImpl = vi.fn((url: string) =>
    Promise.resolve(url.endsWith('/project') ? { ok: true, status: 200, json: () => Promise.resolve(PROJECTS) } : { ok: false, status: 404, json: () => Promise.resolve({}) }),
  )
  await withPassword('hunter2', async () => {
    expect(await probeServer({ host: '127.0.0.1', port: 4900, pid: 4242, api: 2 }, fetchImpl as any)).toBe('stranger')
    // Unrecorded, the same answer is a 1.x server as before.
    expect(await probeServer({ host: '127.0.0.1', port: 4900, pid: 4242 }, fetchImpl as any)).toBe('healthy')
  })
  expect(fetchImpl.mock.calls.every((call: any) => !call[1]?.headers)).toBe(true)
})

// #216: a 2.x record with fleetview's own password and no pid has nothing to match an answer against.
test('probeServer never offers a 2.x record\'s own password when it has no pid', async () => {
  const fetchImpl = vi.fn((url: string, init: any) => {
    if (url.endsWith('/project')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new Error('html')) })
    if (!init?.headers) return Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve({ _tag: 'UnauthorizedError' }) })
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ version: '2.3.2', pid: 999 }) })
  })
  await withPassword('minted', async () => {
    expect(await probeServer({ host: '127.0.0.1', port: 4900, pid: null, api: 2, password: 'minted' }, fetchImpl as any)).toBe('stranger')
    expect(fetchImpl.mock.calls.every((call: any) => !call[1]?.headers)).toBe(true)
    // A user-set password (no password on the record) is still offered unmatched, as #213 decided.
    expect(await probeServer({ host: '127.0.0.1', port: 4900, pid: null, api: 2 }, fetchImpl as any)).toBe('healthy')
  })
})

test('probeServer reports unauthorized when the retried password is rejected too', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const fetchImpl = vi.fn(() => Promise.resolve({ ok: false, status: 401 }))
  await withPassword('hunter2', async () => {
    expect(await probeServer(server, fetchImpl as any)).toBe('unauthorized')
  })
  expect(fetchImpl).toHaveBeenCalledTimes(2)
})

// SEC2: "answered with a JSON array" was the whole identity test, so a listener returning `[]` was
// adopted and then fed prompts, shell commands, and the directories fleetview hands to git/spawnSync.
test.each([
  ['an empty array', []],
  ['array of empty objects', [{}]],
  ['entries missing worktree', [{ id: 'p1' }]],
  ['entries missing id', [{ worktree: '/tmp/x' }]],
  ['entries with a non-string worktree', [{ id: 'p1', worktree: 42 }]],
  ['nulls', [null]],
  ['a bare string list', ['/tmp/x']],
])('a listener answering %s is not adopted as healthy', async (_label, body) => {
  const server = { host: '127.0.0.1', port: 4900 }
  const fetchImpl = vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) }))
  expect(await probeServer(server, fetchImpl as any)).toBe('unreachable')
})

test('a realistic opencode project list is adopted as healthy', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const fetchImpl = vi.fn(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve([...PROJECTS, { id: 'abc123', worktree: '/Users/j/dev/fleetview', vcs: 'git' }]),
    }),
  )
  expect(await probeServer(server, fetchImpl as any)).toBe('healthy')
})

test('isServerHealthy sends no authorization header when no password is set', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const okFetch = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(PROJECTS) }))
  const previous = process.env.OPENCODE_SERVER_PASSWORD
  delete process.env.OPENCODE_SERVER_PASSWORD
  try {
    expect(await isServerHealthy(server, okFetch as any)).toBe(true)
  } finally {
    if (previous !== undefined) process.env.OPENCODE_SERVER_PASSWORD = previous
  }
  expect((okFetch.mock.calls[0] as any)[1].headers).toBeUndefined()
})

test('isServerHealthy false when body is ok but not an array', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const objFetch = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ foo: 'bar' }) }))
  expect(await isServerHealthy(server, objFetch as any)).toBe(false)
})

// A 401 says something IS listening and enforcing a password fleetview doesn't hold — the opposite
// of nothing being there, though both read as unhealthy. ensureServer needs the difference to avoid
// spawning onto an occupied port.
test('probeServer separates an occupied port (401) from an unreachable one', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  expect(await probeServer(server, vi.fn(() => Promise.resolve({ ok: false, status: 401 })) as any)).toBe('unauthorized')
  expect(await probeServer(server, vi.fn(() => Promise.reject(new Error('ECONNREFUSED'))) as any)).toBe('unreachable')
  expect(await probeServer(server, vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(PROJECTS) })) as any)).toBe('healthy')
})

test('isServerHealthy false on network error', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const badFetch = vi.fn(() => Promise.reject(new Error('ECONNREFUSED')))
  expect(await isServerHealthy(server, badFetch)).toBe(false)
})

test('isServerHealthy false on non-ok response', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const notOkFetch = vi.fn(() => Promise.resolve({ ok: false }))
  expect(await isServerHealthy(server, notOkFetch as any)).toBe(false)
})

test('isServerHealthy false when response is ok but body is not valid JSON', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const badJsonFetch = vi.fn(() =>
    Promise.resolve({ ok: true, json: () => Promise.reject(new SyntaxError('Unexpected token')) }),
  )
  expect(await isServerHealthy(server, badJsonFetch as any)).toBe(false)
})

test('spawnServer does not crash when the child emits an async error event (e.g. missing binary) (F2)', () => {
  const child: any = new EventEmitter()
  child.pid = undefined
  child.unref = vi.fn()
  const spawnImpl = vi.fn(() => child)
  const server = { host: '127.0.0.1', port: 4900 }
  const pid = spawnServer(server, { spawnImpl, logFd: 'ignore' } as any)
  expect(pid).toBeUndefined()
  expect(() => child.emit('error', new Error('ENOENT'))).not.toThrow()
})

// mode on mkdir/open only applies when they create, so a pre-existing (or pre-loosened) server.log
// kept its perms while receiving prompts, paths and anything the server prints — every open
// re-tightens the file and its dir now (openPrivateAppend).
test('spawnServer re-tightens a pre-existing world-readable log to 0600', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, statSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = join(mkdtempSync(join(tmpdir(), 'fleetview-logs-')), 'logs')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'server.log'), 'old contents\n', { mode: 0o644 })
  chmodSync(dir, 0o755)
  const previous = process.env.FLEETVIEW_LOG_DIR
  process.env.FLEETVIEW_LOG_DIR = dir
  try {
    const child = { pid: 42, on: () => {}, unref: () => {} }
    spawnServer({ host: '127.0.0.1', port: 4900 }, { spawnImpl: (() => child) as any })
    expect(statSync(join(dir, 'server.log')).mode & 0o777).toBe(0o600)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  } finally {
    if (previous === undefined) delete process.env.FLEETVIEW_LOG_DIR
    else process.env.FLEETVIEW_LOG_DIR = previous
  }
})

// A server that never comes healthy is spawned up to 11 times per ensureServer run, and
// ensureServer re-runs on every failed poll — so an unclosed parent fd accumulates without bound.
test('spawnServer closes the log descriptor it opened, and leaves a caller-supplied one alone', () => {
  const closed: any[] = []
  const child = { on: () => {}, unref: () => {}, pid: 42 }
  spawnServer(
    { host: '127.0.0.1', port: 4900 },
    { spawnImpl: () => child, logFd: 7, closeSyncImpl: (fd: any) => closed.push(fd) } as any,
  )
  expect(closed).toEqual([]) // fd 7 belongs to the caller

  // The self-open arm — the actual fd-leak regression: with no logFd supplied, spawnServer opens
  // the log itself and must close that descriptor. A real open in a temp dir, so the fd asserted
  // closed is a genuinely opened one, not a stub's invention.
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-log-'))
  const previousLogDir = process.env.FLEETVIEW_LOG_DIR
  process.env.FLEETVIEW_LOG_DIR = dir
  try {
    spawnServer(
      { host: '127.0.0.1', port: 4900 },
      { spawnImpl: () => child, closeSyncImpl: (fd: any) => { closed.push(fd); closeSync(fd) } } as any,
    )
  } finally {
    if (previousLogDir === undefined) delete process.env.FLEETVIEW_LOG_DIR
    else process.env.FLEETVIEW_LOG_DIR = previousLogDir
  }
  expect(closed).toHaveLength(1)
  expect(closed[0]).toBeTypeOf('number')
  expect(existsSync(join(dir, 'server.log'))).toBe(true) // the fd it closed was the log it opened
})

// #182: a 1.x without its embedded UI proxies /api/info, authorization header included, to
// app.opencode.ai. Only 2.x's own UnauthorizedError earns the credential on that route.
test('probeServer presents the password on /api/info only to a 401 that is 2.x\'s own', async () => {
  const server = { host: '127.0.0.1', port: 4900 }
  const asked = (unauthorized: unknown) =>
    vi.fn((url: string) =>
      url.endsWith('/project')
        ? Promise.resolve({ ok: false, status: 404 })
        : Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve(unauthorized) }),
    )
  const foreign = asked({ error: 'nope' })
  await withPassword('hunter2', async () => {
    expect(await probeServer(server, foreign as any)).toBe('unauthorized')
  })
  expect(foreign.mock.calls.every((c: any) => c[1].headers === undefined)).toBe(true)

  // A password-protected 2.x still comes back healthy once the credential is presented.
  const v2 = vi.fn((url: string, init: any) =>
    url.endsWith('/project')
      ? Promise.resolve({ ok: false, status: 404 })
      : init.headers
        ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ version: '2.3.2', pid: 1 }) })
        : Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve({ _tag: 'UnauthorizedError' }) }),
  )
  await withPassword('hunter2', async () => {
    expect(await probeServer(server, v2 as any)).toBe('healthy')
  })
  expect(v2).toHaveBeenLastCalledWith('http://127.0.0.1:4900/api/info', expect.objectContaining({ headers: { authorization: expect.any(String) } }))
})

// opencode 2.x background service: fleetview reads opencode's own record and uses that server, so
// sessions started from opencode's TUI tabs show live state in the roster and vice versa.

function serviceFile(record: unknown) {
  const state = mkdtempSync(join(tmpdir(), 'fv-svc-'))
  mkdirSync(join(state, 'opencode'))
  writeFileSync(join(state, 'opencode', 'service.json'), JSON.stringify(record))
  return { XDG_STATE_HOME: state } as NodeJS.ProcessEnv
}
const live = () => ({ ok: true })
const record = { id: 'x', version: '2.4.3', url: 'http://127.0.0.1:49374', pid: 4242, password: 'svc-pw' }
const svc = { host: '127.0.0.1', port: 49374, pid: 4242, password: 'svc-pw', api: 2 }

test('readOpencodeService reads opencode\'s service.json under XDG_STATE_HOME', () => {
  expect(readOpencodeService(serviceFile(record), live)).toEqual(svc)
})

test('readOpencodeService refuses a record whose pid is not a live opencode serve', () => {
  expect(readOpencodeService(serviceFile(record), () => ({ ok: false }))).toBeNull()
})

test('readOpencodeService never points the password off loopback or off http', () => {
  expect(readOpencodeService(serviceFile({ ...record, url: 'http://example.com:49374' }), live)).toBeNull()
  expect(readOpencodeService(serviceFile({ ...record, url: 'https://127.0.0.1:49374' }), live)).toBeNull()
  expect(readOpencodeService(serviceFile({ ...record, url: 'http://localhost:49374' }), live)).toBeNull() // #273: one family only
  expect(readOpencodeService(serviceFile({ ...record, password: undefined }), live)).toBeNull()
})

test('readOpencodeService is null with no record', () => {
  expect(readOpencodeService({ XDG_STATE_HOME: mkdtempSync(join(tmpdir(), 'fv-svc-')) }, live)).toBeNull()
})

test('startOpencodeService starts the service on 2.x only', () => {
  for (const [version, starts] of [['opencode v2.4.3', true], ['1.18.5', false], ['', false]] as const) {
    const calls: string[][] = []
    startOpencodeService(((cmd: string, args: string[]) => (calls.push(args), { stdout: version })) as any)
    expect(calls.some((a) => a[0] === 'service' && a[1] === 'start')).toBe(starts)
  }
})

// #255: 2.x makes its cwd a project, as `opencode serve` does (#172), so the start runs from
// fleetview's own directory rather than wherever fleetview was launched.
test('startOpencodeService runs `opencode service start` from fleetview\'s own directory', () => {
  const spawnSyncImpl = vi.fn(() => ({ stdout: 'opencode v2.4.3' }))
  startOpencodeService(spawnSyncImpl as any)
  expect(spawnSyncImpl).toHaveBeenCalledWith('opencode', ['service', 'start'], expect.objectContaining({ cwd: serverHome() }))
})

const own = { host: '127.0.0.1', port: 4900, pid: 99, password: 'own-pw' }
const ensureDeps = (over: Record<string, unknown> = {}) => ({
  isServerHealthy: async () => true,
  probeServer: async () => 'healthy',
  isAuthEnforced: async () => true,
  spawnServer: () => { throw new Error('should not spawn') },
  saveServer: () => { throw new Error('should not save') },
  identifyServer: () => ({ ok: true }),
  serverFile: SERVER_FILE,
  ...over,
})

test('ensureServer uses a healthy opencode service, under its password and never saving it', async () => {
  const env: NodeJS.ProcessEnv = { OPENCODE_PASSWORD: 'stale' }
  const ensure = makeEnsureServer(ensureDeps({ env, opencodeService: () => svc }) as any)
  expect(await ensure(own)).toEqual({ ok: true, server: svc })
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('svc-pw')
  expect(env.OPENCODE_PASSWORD).toBeUndefined() // attach reads this name first
})

test('ensureServer keeps its own server when the user set a password', async () => {
  const opencodeService = vi.fn(() => svc)
  const env: NodeJS.ProcessEnv = { OPENCODE_SERVER_PASSWORD: 'user-pw' }
  const ensure = makeEnsureServer(ensureDeps({ env, opencodeService }) as any)
  expect((await ensure(own)).server.port).toBe(4900)
  expect(opencodeService).not.toHaveBeenCalled()
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('user-pw')
})

test('a mounted roster\'s recovery never asks opencode to start its service (#259)', async () => {
  const startService = vi.fn()
  const ensure = makeEnsureServer(ensureDeps({ env: {}, opencodeService: () => null, startService }) as any)
  expect((await ensure(own, { mounted: true })).server.port).toBe(4900)
  expect(startService).not.toHaveBeenCalled()
  await ensure(own) // the launch path still asks
  expect(startService).toHaveBeenCalledOnce()
})

test('ensureServer asks opencode to start its service once, then falls back to its own server', async () => {
  const startService = vi.fn()
  const ensure = makeEnsureServer(ensureDeps({ env: {}, opencodeService: () => null, startService }) as any)
  expect((await ensure(own)).server.port).toBe(4900)
  expect((await ensure(own)).server.port).toBe(4900)
  expect(startService).toHaveBeenCalledOnce()
})

test('ensureServer falls back from a service that rejects its password, without writing server.json for it', async () => {
  const env: NodeJS.ProcessEnv = {}
  const saved: unknown[] = []
  const probeServer = async (s: { port: number }) => (s.port === svc.port ? 'unauthorized' : 'healthy')
  const ensure = makeEnsureServer(ensureDeps({ env, opencodeService: () => svc, probeServer, saveServer: (_f: string, s: unknown) => saved.push(s) }) as any)
  expect((await ensure(own)).server.port).toBe(4900)
  expect(saved).toEqual([])
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('own-pw') // the fallback adopted fleetview's own, not the service's
})

// #273: opencode's service password can't be rotated, so a listener that has seen it and failed
// the check does not get it again; a restarted service (new password) is tried again.
test('a service password a listener rejected is not offered again in this process', async () => {
  const env: NodeJS.ProcessEnv = {}
  let current = svc
  const shown: string[] = []
  const probeServer = async (s: { port: number }) => {
    if (s.port !== svc.port) return 'healthy'
    shown.push(env.OPENCODE_SERVER_PASSWORD ?? '')
    return 'unauthorized'
  }
  const warn = vi.fn()
  const ensure = makeEnsureServer(ensureDeps({ env, warn, probeServer, saveServer: () => {}, opencodeService: () => current }) as any)
  await ensure(own)
  await ensure(own)
  expect(shown).toEqual(['svc-pw'])
  expect(warn).toHaveBeenCalledOnce()
  expect(warn.mock.calls[0][0]).toContain('opencode service restart')
  current = { ...svc, password: 'restarted-pw' }
  await ensure(own)
  expect(shown).toEqual(['svc-pw', 'restarted-pw'])
})

test('ensureServer stops presenting a service password once the service is gone', async () => {
  // Each server answers only its own password, as the service and fleetview's own server do.
  const env: NodeJS.ProcessEnv = {}
  let service: typeof svc | null = svc
  const warn = vi.fn()
  const probeServer = async (s: { port: number }) => (env.OPENCODE_SERVER_PASSWORD === (s.port === svc.port ? 'svc-pw' : 'own-pw') ? 'healthy' : 'unauthorized')
  const ensure = makeEnsureServer(ensureDeps({ env, warn, probeServer, opencodeService: () => service }) as any)
  expect((await ensure(own)).server.port).toBe(svc.port)
  service = null // `opencode service stop`, after the one start fleetview asks for was spent
  expect((await ensure(own)).server.port).toBe(4900)
  expect(warn).not.toHaveBeenCalled() // no "saved-over-user" warning about a password the user never set
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('own-pw')
})

// #279: each move between the service and another server changes what the roster shows, so each
// is said once.
test('moves off the service and back onto it are each announced once', async () => {
  const env: NodeJS.ProcessEnv = {}
  let service: typeof svc | null = svc
  const notice = vi.fn()
  const probeServer = async (s: { port: number }) => (env.OPENCODE_SERVER_PASSWORD === (s.port === svc.port ? 'svc-pw' : 'own-pw') ? 'healthy' : 'unauthorized')
  const ensure = makeEnsureServer(ensureDeps({ env, notice, probeServer, opencodeService: () => service }) as any)
  const said = () => notice.mock.calls.map((c) => c[0])
  await ensure(own)
  expect(notice).not.toHaveBeenCalled()
  service = null
  await ensure(own)
  await ensure(own)
  expect(said()).toEqual([expect.stringContaining(`could not use opencode's service on 127.0.0.1:${svc.port}, so now using the opencode server on 127.0.0.1:4900`)])
  service = svc
  await ensure(own)
  await ensure(own)
  expect(said()[1]).toBe(`fleetview: back on opencode's service on 127.0.0.1:${svc.port}.`)
  service = null
  await ensure(own)
  expect(said()).toHaveLength(3)
  expect(said()[2]).toContain('could not use')
})

// #279 item 4: server.json vanishing mid-session must not send recovery to the caller's default
// port (and a second spawn there) while fleetview's own server is alive on another.
test('a pass that finds server.json gone recovers the server the last pass landed on', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'fv-279-')), 'server.json')
  const moved = { ...own, port: 4901 }
  writeFileSync(file, JSON.stringify(moved))
  const probed: number[] = []
  const ensure = makeEnsureServer(ensureDeps({ env: {}, serverFile: file, opencodeService: () => null, startService: () => {}, probeServer: async (s: { port: number }) => (probed.push(s.port), 'healthy') }) as any)
  expect((await ensure(moved)).server.port).toBe(4901)
  rmSync(file)
  probed.length = 0
  expect((await ensure(own, { mounted: true })).server.port).toBe(4901)
  expect(probed).not.toContain(4900)
  writeFileSync(file, JSON.stringify(own)) // a record that names another port again wins
  expect((await ensure(own, { mounted: true })).server.port).toBe(4900)
})

test('a launch on fleetview\'s own server says nothing when the service later appears', async () => {
  const env: NodeJS.ProcessEnv = {}
  let service: typeof svc | null = null
  const notice = vi.fn()
  const probeServer = async (s: { port: number }) => (env.OPENCODE_SERVER_PASSWORD === (s.port === svc.port ? 'svc-pw' : 'own-pw') ? 'healthy' : 'unauthorized')
  const ensure = makeEnsureServer(ensureDeps({ env, notice, probeServer, opencodeService: () => service }) as any)
  await ensure(own)
  service = svc
  await ensure(own)
  expect(notice).not.toHaveBeenCalled()
})

// #279: 0.14.0 wrote the service's port and password to server.json as fleetview's own record. The
// service rotates its password on restart, so the record is matched on its address alone.
test('a saved record at the service\'s address is dropped when the service is in use', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'fv-279-')), 'server.json')
  const ensureWith = (saved: object) => {
    writeFileSync(file, JSON.stringify(saved))
    return makeEnsureServer(ensureDeps({ env: {}, serverFile: file, opencodeService: () => svc }) as any)(saved as any)
  }
  await ensureWith(own)
  expect(existsSync(file)).toBe(true) // fleetview's own record stays for the fallback
  await ensureWith({ host: '127.0.0.1', port: svc.port, pid: null, password: 'rotated-since' })
  expect(existsSync(file)).toBe(false)
})

test('a service record that cannot be removed is warned about once', async () => {
  const file = mkdtempSync(join(tmpdir(), 'fv-279-dir-')) // a directory: unlink fails, and not with ENOENT
  const warn = vi.fn()
  const ensure = makeEnsureServer(ensureDeps({ env: {}, warn, serverFile: file, opencodeService: () => svc }) as any)
  const saved = { host: '127.0.0.1', port: svc.port, pid: null }
  expect((await ensure(saved as any)).server).toEqual(svc)
  await ensure(saved as any)
  expect(warn).toHaveBeenCalledOnce()
  expect(warn.mock.calls[0][0]).toContain(`could not remove ${file}`)
})

test('a gone service\'s password never arms the private server fleetview spawns', async () => {
  const env: NodeJS.ProcessEnv = {}
  let service: typeof svc | null = svc
  let up = false // fleetview's own server is down too, so this pass spawns one
  const saved: { password?: string }[] = []
  const ensure = makeEnsureServer(ensureDeps({
    env,
    pollMs: 0,
    probeServer: async (s: { port: number }) => (s.port === svc.port || up ? 'healthy' : 'unreachable'),
    spawnServer: () => ((up = true), 77),
    saveServer: (_f: string, s: { password?: string }) => saved.push(s),
    spawnSyncImpl: () => ({ stdout: 'opencode v2.4.3' }),
    opencodeService: () => service,
  }) as any)
  await ensure(own)
  service = null
  expect((await ensure(own)).server).toMatchObject({ port: 4900, pid: 77, password: 'own-pw' })
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('own-pw')
  expect(saved.at(-1)).toMatchObject({ pid: 77, password: 'own-pw' }) // recorded with the password it enforces
})

// #255: a service whose record is readable but which does not answer. Its password was put in env to
// probe it, and must leave again: the private server spawned instead is armed with, and records, its own.
test('a service that does not answer never arms the private server with its password', async () => {
  const env: NodeJS.ProcessEnv = {}
  let up = false
  const armedWith: (string | undefined)[] = []
  const saved: { password?: string }[] = []
  const ensure = makeEnsureServer(ensureDeps({
    env,
    pollMs: 0,
    probeServer: async (s: { port: number }) => (s.port !== svc.port && up ? 'healthy' : 'unreachable'),
    spawnServer: () => (armedWith.push(env.OPENCODE_SERVER_PASSWORD), (up = true), 77),
    saveServer: (_f: string, s: { password?: string }) => saved.push(s),
    spawnSyncImpl: () => ({ stdout: 'opencode v2.4.3' }),
    opencodeService: () => svc,
  }) as any)
  expect((await ensure(own)).server).toMatchObject({ port: 4900, pid: 77, password: 'own-pw' })
  expect(armedWith).toEqual(['own-pw'])
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('own-pw')
  expect(saved.at(-1)).toMatchObject({ pid: 77, password: 'own-pw' })
})

// #255: a healthy service is used only when it is known to enforce its password. Not enforced
// (false) or not known (null) falls back to fleetview's own server, without the service's password.
test.each([false, null])('ensureServer does not use a service whose auth check answers %s', async (enforced) => {
  const env: NodeJS.ProcessEnv = {}
  const ensure = makeEnsureServer(ensureDeps({ env, opencodeService: () => svc, isAuthEnforced: async (s: { port: number }) => (s.port === svc.port ? enforced : true) }) as any)
  expect((await ensure(own)).server).toEqual(own)
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('own-pw')
})

// #255: the unreachable-service case through the real probe. Left in env, the service's password
// would be shown to fleetview's own server on its 401 before the saved one.
test('a service that refuses connections never has its password presented by the real probe', async () => {
  vi.stubEnv('OPENCODE_SERVER_PASSWORD', undefined)
  vi.stubEnv('OPENCODE_PASSWORD', undefined)
  try {
    const basic = (p: string) => `Basic ${Buffer.from(`opencode:${p}`).toString('base64')}`
    const fetchImpl = vi.fn((url: string, init: any = {}) => {
      if (url.includes(`:${svc.port}/`)) return Promise.reject(new Error('ECONNREFUSED'))
      if (url.endsWith('/project')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new Error('html')) })
      if (init.headers?.authorization === basic('own-pw')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ version: '2.4.3', pid: own.pid }) })
      return Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve({ _tag: 'UnauthorizedError' }) })
    })
    const warn = vi.fn()
    const ensure = makeEnsureServer(ensureDeps({
      env: process.env,
      warn,
      probeServer: (s: any) => probeServer(s, fetchImpl as any, () => null),
      isAuthEnforced: (s: any) => isAuthEnforced(s, fetchImpl as any),
      opencodeService: () => svc,
    }) as any)
    expect(await ensure(own)).toEqual({ ok: true, server: own })
    expect(process.env.OPENCODE_SERVER_PASSWORD).toBe('own-pw')
    expect(fetchImpl.mock.calls.some((c: any) => c[1]?.headers?.authorization === basic('svc-pw'))).toBe(false)
    expect(warn).not.toHaveBeenCalled() // no "saved-over-user" retry after a 401 under the service's
  } finally {
    vi.unstubAllEnvs()
  }
})
