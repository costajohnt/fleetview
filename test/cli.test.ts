import { test, expect, vi } from 'vitest'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, symlinkSync, writeFileSync, rmSync, readFileSync, existsSync, utimesSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { promisify } from 'node:util'
import { makePersistSeen, editPrompt, runServer, main, RESTORE_SCREEN, RESET_INPUT_MODES, makeRosterNotices } from '../src/cli.ts'
import { listSessions, matchSessions, runBg, runAdd, runAnswer, runWatch, runStatus, runRm } from '../src/commands.ts'
import { loadSeen, saveSeen } from '../src/seen-store.ts'
import { MOUSE_OFF } from '../src/ui/mouse.ts'
import { loadServer as realLoadServer, saveServer as realSaveServer } from '../src/registry.ts'
import { OPENCODE_MISSING, probeServer, isAuthEnforced, makeEnsureServer, looksLikeOpencodeServer } from '../src/backends/opencode/server-manager.ts'
import { createV2Translator } from '../src/backends/opencode/event-v2.ts'
import { SERVER_FILE, ROSTER_FILE, waitFor } from './helpers.ts'

const execFileAsync = promisify(execFile)

// #57: the exit/signal path (restoreScreen, registered on `exit` and reached from SIGTERM/HUP/INT)
// used to put back only the screen, leaving bracketed paste, focus reporting, DECCKM, modifyOtherKeys
// and any kitty stack entry on in the shell fleetview hands back.
test('restoreScreen puts back the input modes as well as the mouse, cursor and alternate screen', () => {
  const written: string[] = []
  const restoreScreen = () => written.push(RESTORE_SCREEN) // exactly what runRoster writes to stdout
  restoreScreen()
  const out = written.join('')
  expect(out.startsWith(MOUSE_OFF)).toBe(true)
  expect(out).toContain(RESET_INPUT_MODES)
  expect(out).toContain('\x1b[?2004l') // bracketed paste
  expect(out).toContain('\x1b[?1004l') // focus reporting
  expect(out).toContain('\x1b[?1l') // DECCKM (application cursor keys)
  expect(out).toContain('\x1b[>4;0m') // modifyOtherKeys
  expect(out).toContain('\x1b[<u') // kitty keyboard stack pop
  expect(out.endsWith('\x1b[?25h\x1b[?1049l')).toBe(true)
})

const server = { host: '127.0.0.1', port: 4900, pid: null }

test('healthy server → {ok:true, same server}, no spawn', async () => {
  const deps = { isServerHealthy: () => Promise.resolve(true), spawnServer: () => { throw new Error('should not spawn') }, saveServer: () => { throw new Error('should not save') }, serverFile: SERVER_FILE, env: {} }
  expect(await makeEnsureServer(deps as any)(server)).toEqual({ ok: true, server })
})

test('adopting a healthy server that does not enforce a set password warns once', async () => {
  const warn = vi.fn()
  const deps = {
    isServerHealthy: () => Promise.resolve(true),
    isAuthEnforced: () => Promise.resolve(false),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => {},
    serverFile: SERVER_FILE,
    env: { OPENCODE_SERVER_PASSWORD: 'set-by-user' } as NodeJS.ProcessEnv,
    warn,
  }
  expect(await makeEnsureServer(deps as any)(server)).toEqual({ ok: true, server })
  expect(warn).toHaveBeenCalledOnce()
  expect(warn.mock.calls[0][0]).toMatch(/OPENCODE_SERVER_PASSWORD/)
})

test('adopting a healthy server that enforces auth does not warn', async () => {
  const warn = vi.fn()
  const deps = {
    isServerHealthy: () => Promise.resolve(true),
    isAuthEnforced: () => Promise.resolve(true),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => {},
    serverFile: SERVER_FILE,
    env: {},
    warn,
  }
  await makeEnsureServer(deps as any)(server)
  expect(warn).not.toHaveBeenCalled()
})

test('dead server → spawn, save pid, poll until healthy → {ok:true, the ref that was spawned}', async () => {
  let calls = 0
  const saved: any[] = []
  const deps = {
    isServerHealthy: () => Promise.resolve(++calls > 2), // healthy on 3rd poll
    spawnServer: () => 777,
    saveServer: (file: any, s: any) => saved.push([file, s]),
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}), // opencode --version succeeds
    env: { OPENCODE_SERVER_PASSWORD: 'set-by-user' },
  }
  // H2: the ref that comes back is the one that was spawned, pid and all — App re-invokes
  // ensureServer with it on recovery, and anything missing here is missing from server.json after.
  expect(await makeEnsureServer(deps as any)(server)).toEqual({ ok: true, server: { ...server, pid: 777 } })
  // Saved twice on purpose: once before the spawn (a crash in between must not strand the server),
  // once with the pid. User-set password is never copied to disk either time.
  expect(saved).toEqual([
    [SERVER_FILE, { ...server, pid: null }],
    [SERVER_FILE, { ...server, pid: 777 }],
  ])
})

// M11: the server fleetview spawns has an arbitrary-shell route and outlives fleetview, so it must
// not come up unauthenticated just because the user never opted in to OPENCODE_SERVER_PASSWORD.
test('spawning a server with no password set mints one, hands it to the child env, and persists it', async () => {
  const saved: any[] = []
  const spawned: any[] = []
  const env: NodeJS.ProcessEnv = {}
  const deps = {
    isServerHealthy: () => Promise.resolve(spawned.length > 0),
    spawnServer: (s: any) => (spawned.push(s), 777),
    saveServer: (file: any, s: any) => saved.push([file, s]),
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}), // opencode --version succeeds
    env,
  }
  await makeEnsureServer(deps as any)(server)
  const password = env.OPENCODE_SERVER_PASSWORD
  expect(password).toMatch(/^[0-9a-f-]{36}$/) // the child inherits process.env, so setting it here is what arms the server
  // The password-bearing record lands before the spawn, then again with the pid: a crash in the gap
  // used to leave a detached armed server whose password existed only in a dead process's env.
  expect(saved).toEqual([
    [SERVER_FILE, { ...server, password, pid: null }],
    [SERVER_FILE, { ...server, password, pid: 777 }],
  ])
})

// H2: App re-invokes ensureServer with the ref it was handed when a poll tick fails. If that ref is
// the password-less original, the respawn rewrites server.json without the password while the child
// still enforces it — the next fresh run can never reach that server again.
test('a recovery re-entry with the returned ref keeps the minted password on disk', async () => {
  const env: NodeJS.ProcessEnv = {}
  const saved: any[] = []
  let alive = false
  const deps = {
    isServerHealthy: () => Promise.resolve(alive),
    spawnServer: () => ((alive = true), 777),
    saveServer: (_file: any, s: any) => saved.push(s),
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}), // opencode --version succeeds
    env,
  }
  const ensureServer = makeEnsureServer(deps as any)
  const first = await ensureServer(server)
  const password = env.OPENCODE_SERVER_PASSWORD
  expect(first.server!.password).toBe(password)
  alive = false // the server dies mid-run; App re-enters with the ref it is holding
  const again = await ensureServer(first.server!)
  expect(again.ok).toBe(true)
  expect(saved.at(-1).password).toBe(password)
})

// M2: a foreign passwordless opencode that got the port first answers the authenticated probe 200
// all the same. Persisting a password for it would make the next run trust a credential that
// protects nothing — and it is exactly the server whose shell route is wide open.
test('a spawn onto a server that does not enforce the minted password is persisted without it, with a warning', async () => {
  const env: NodeJS.ProcessEnv = {}
  const saved: any[] = []
  const warn = vi.fn()
  let probes = 0
  const deps = {
    isServerHealthy: () => Promise.resolve(probes++ > 0), // dead at the gate, healthy on the first poll
    isAuthEnforced: () => Promise.resolve(false),
    spawnServer: () => 777,
    saveServer: (_file: any, s: any) => saved.push(s),
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}), // opencode --version succeeds
    warn,
    env,
  }
  const result = await makeEnsureServer(deps as any)(server)
  expect(result).toEqual({ ok: true, server: { ...server, pid: 777 } })
  expect(saved.at(-1)).toEqual({ ...server, pid: 777 }) // no password field for a server enforcing none
  expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined() // and nothing here sends it one
  expect(warn.mock.calls[0][0]).toMatch(/does not require OPENCODE_SERVER_PASSWORD/)
})

// M4: the user set their own password over a server fleetview started with a generated one. The
// probe 401s under theirs, and respawning would fail to bind, walk the fallback ports and leave the
// running server orphaned on this one with its shell route alive under a password nobody holds.
test('a user-set password over a still-running fleetview server re-probes with the saved one instead of respawning', async () => {
  const env: NodeJS.ProcessEnv = { OPENCODE_SERVER_PASSWORD: 'set-by-user' }
  const warn = vi.fn()
  const deps = {
    isServerHealthy: () => Promise.resolve(env.OPENCODE_SERVER_PASSWORD === 'generated-earlier'),
    probeServer: () => Promise.resolve(env.OPENCODE_SERVER_PASSWORD === 'generated-earlier' ? 'healthy' : 'unauthorized'),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => { throw new Error('should not save') },
    serverFile: SERVER_FILE,
    pollMs: 1,
    warn,
    env,
  }
  const stored = { ...server, password: 'generated-earlier' }
  expect(await makeEnsureServer(deps as any)(stored)).toEqual({ ok: true, server: stored })
  expect(warn.mock.calls[0][0]).toMatch(/different password/)
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('generated-earlier') // every later request has to use the one it enforces
})

test('a genuinely dead server with a stale saved password still respawns, under the user password and without the stale one', async () => {
  const env: NodeJS.ProcessEnv = { OPENCODE_SERVER_PASSWORD: 'set-by-user' }
  const saved: any[] = []
  const spawned: any[] = []
  const deps = {
    isServerHealthy: () => Promise.resolve(spawned.length > 0),
    spawnServer: (s: any) => (spawned.push(s), 777),
    saveServer: (_file: any, s: any) => saved.push(s),
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}), // opencode --version succeeds
    env,
  }
  const result = await makeEnsureServer(deps as any)({ ...server, password: 'generated-earlier' })
  expect(result).toEqual({ ok: true, server: { ...server, pid: 777 } })
  expect(saved.at(-1).password).toBeUndefined()
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('set-by-user') // nothing answered, so nothing saw it
})

// A 401 is an answer: something holds that port and enforces a password fleetview doesn't have, so
// a spawn there could never bind. Walking on is better than burning the poll window on a doomed child.
test('a port answering 401 is left alone rather than spawned onto', async () => {
  const spawned: any[] = []
  const warn = vi.fn()
  const deps = {
    isServerHealthy: (s: any) => Promise.resolve(s.port !== 4900 && spawned.length > 0),
    probeServer: (s: any) => Promise.resolve(s.port === 4900 ? 'unauthorized' : spawned.length > 0 ? 'healthy' : 'unreachable'),
    spawnServer: (s: any) => (spawned.push(s), 777),
    saveServer: () => {},
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}),
    warn,
    env: { OPENCODE_SERVER_PASSWORD: 'set-by-user' } as NodeJS.ProcessEnv,
  }
  const result = await makeEnsureServer(deps as any)(server)
  expect(result).toEqual({ ok: true, server: { ...server, port: 4901, pid: 777, password: deps.env.OPENCODE_SERVER_PASSWORD } })
  expect(spawned.map((s) => s.port)).toEqual([4901]) // never spawned onto the occupied port
  expect(warn.mock.calls[0][0]).toMatch(/rejecting fleetview's password/)
})

// SEC1: a saved password the port's occupant rejected has been shown to that occupant, and belongs
// to a server that is evidently gone. Carrying it onto the replacement would arm the new server with
// a credential the rejecting listener already holds.
test('a saved password rejected by whatever holds the port is not reused for the replacement', async () => {
  const spawned: any[] = []
  const saved: any[] = []
  const env: NodeJS.ProcessEnv = {}
  const deps = {
    isServerHealthy: (s: any) => Promise.resolve(s.port !== 4900 && spawned.length > 0),
    probeServer: (s: any) => Promise.resolve(s.port === 4900 ? 'unauthorized' : spawned.length > 0 ? 'healthy' : 'unreachable'),
    spawnServer: (s: any) => (spawned.push(s), 777),
    saveServer: (_file: any, s: any) => saved.push(s),
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}),
    warn: vi.fn(),
    notice: vi.fn(),
    env,
  }
  const result = await makeEnsureServer(deps as any)({ ...server, password: 'from-server-json' })
  expect(result.ok).toBe(true)
  expect(env.OPENCODE_SERVER_PASSWORD).not.toBe('from-server-json')
  expect(env.OPENCODE_SERVER_PASSWORD).toMatch(/^[0-9a-f-]{36}$/)
  expect(spawned.every((s) => s.password === env.OPENCODE_SERVER_PASSWORD)).toBe(true)
  expect(saved.at(-1).password).toBe(env.OPENCODE_SERVER_PASSWORD)
})

// #180 (2): probeServer presents a set password on a 401, so the squatter on the configured port has
// now seen the user's one too. Arming the fallback-port server with it would hand that squatter the
// replacement's shell route.
test('a user-set password rejected on the configured port is not reused for the fallback server', async () => {
  const spawned: any[] = []
  const saved: any[] = []
  const env: NodeJS.ProcessEnv = { OPENCODE_SERVER_PASSWORD: 'set-by-user' }
  const deps = {
    isServerHealthy: (s: any) => Promise.resolve(s.port !== 4900 && spawned.length > 0),
    probeServer: (s: any) => Promise.resolve(s.port === 4900 ? 'unauthorized' : spawned.length > 0 ? 'healthy' : 'unreachable'),
    spawnServer: (s: any) => (spawned.push(s), 777),
    saveServer: (_file: any, s: any) => saved.push(s),
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}),
    warn: vi.fn(),
    notice: vi.fn(),
    env,
  }
  const result = await makeEnsureServer(deps as any)(server)
  expect(result.ok).toBe(true)
  expect(spawned.map((s) => s.port)).toEqual([4901])
  expect(env.OPENCODE_SERVER_PASSWORD).toMatch(/^[0-9a-f-]{36}$/)
  expect(spawned[0].password).toBe(env.OPENCODE_SERVER_PASSWORD)
  expect(saved.every((s) => s.password !== 'set-by-user')).toBe(true)
})

// opencode 2.x reads OPENCODE_PASSWORD first, so a rejected password left under that name would
// still arm the replacement server even though fleetview presents the freshly minted one.
test('a rejected OPENCODE_PASSWORD is dropped under both names before the replacement spawns', async () => {
  const spawnedEnv: any[] = []
  const env: NodeJS.ProcessEnv = { OPENCODE_PASSWORD: 'set-by-user', OPENCODE_SERVER_PASSWORD: 'set-by-user' }
  const deps = {
    isServerHealthy: (s: any) => Promise.resolve(s.port !== 4900 && spawnedEnv.length > 0),
    probeServer: (s: any) => Promise.resolve(s.port === 4900 ? 'unauthorized' : spawnedEnv.length > 0 ? 'healthy' : 'unreachable'),
    spawnServer: () => (spawnedEnv.push({ ...env }), 777),
    saveServer: () => {},
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}),
    warn: vi.fn(),
    notice: vi.fn(),
    env,
  }
  await makeEnsureServer(deps as any)(server)
  expect(spawnedEnv[0].OPENCODE_PASSWORD).toBeUndefined()
  expect(spawnedEnv[0].OPENCODE_SERVER_PASSWORD).toMatch(/^[0-9a-f-]{36}$/)
})

// #202: the fallback walk used to arm every candidate with the same password, so a listener on one
// candidate port that 401'd the poll (and so was shown it) held the password of the server that
// finally came up on the next.
test('a fallback candidate whose listener saw the password is followed by one armed with a fresh password', async () => {
  const spawned: any[] = []
  const env: NodeJS.ProcessEnv = {}
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    // 4900 never comes up, 4901 is held by something that 401s every poll, 4902 is ours.
    probeServer: (s: any) => Promise.resolve(s.port === 4901 ? 'unauthorized' : s.port === 4902 ? 'healthy' : 'unreachable'),
    spawnServer: (s: any) => (spawned.push(s), 700 + spawned.length),
    saveServer: () => {},
    serverFile: SERVER_FILE,
    pollMs: 1,
    processKill: () => {},
    spawnSyncImpl: () => ({}),
    env,
  }
  const result = await makeEnsureServer(deps as any)(server)
  expect(spawned.map((s) => s.port)).toEqual([4900, 4901, 4902])
  expect(spawned[0].password).toBe(spawned[1].password) // nothing on 4900 saw it
  expect(spawned[2].password).not.toBe(spawned[1].password)
  expect(spawned[2].password).toMatch(/^[0-9a-f-]{36}$/)
  expect(env.OPENCODE_SERVER_PASSWORD).toBe(spawned[2].password)
  expect(result.server!.password).toBe(spawned[2].password)
})

// A 401 during the poll is final for that candidate even if the same port answers healthy a moment
// later: whatever is there has seen the password.
test('a fallback candidate that 401s and then answers healthy is not trusted', async () => {
  const spawned: any[] = []
  const saved: any[] = []
  const env: NodeJS.ProcessEnv = {}
  let polls4901 = 0
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: (s: any) =>
      Promise.resolve(s.port === 4901 ? (polls4901++ === 0 ? 'unauthorized' : 'healthy') : s.port === 4902 ? 'healthy' : 'unreachable'),
    spawnServer: (s: any) => (spawned.push(s), 700 + spawned.length),
    saveServer: (_file: any, s: any) => saved.push(s),
    serverFile: SERVER_FILE,
    pollMs: 1,
    processKill: () => {},
    spawnSyncImpl: () => ({}),
    env,
  }
  const result = await makeEnsureServer(deps as any)(server)
  expect(result.server!.port).toBe(4902)
  expect(result.server!.password).not.toBe(spawned[1].password)
  // the seen password was burned from server.json before the next candidate was tried
  expect(saved).toContainEqual({ ...server, port: 4901, pid: null })
})

test('a walk that ends with every candidate rejecting leaves no seen password in server.json', async () => {
  const saved: any[] = []
  const env: NodeJS.ProcessEnv = {}
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: (s: any) => Promise.resolve(s.port === 4900 ? 'unreachable' : 'unauthorized'),
    spawnServer: () => 777,
    saveServer: (_file: any, s: any) => saved.push(s),
    serverFile: SERVER_FILE,
    pollMs: 1,
    processKill: () => {},
    spawnSyncImpl: () => ({}),
    env,
  }
  const result = await makeEnsureServer(deps as any)(server)
  expect(result.ok).toBe(false)
  expect(saved.at(-1).password).toBeUndefined()
})

// #202: `unconfirmed` (shown the password, no proper answer) is excused only for the server whose
// pid server.json recorded and which is still a live `opencode serve`.
test('an unconfirmed answer from a listener that is not fleetview\'s own burns the saved password', async () => {
  const env: NodeJS.ProcessEnv = {}
  const saved: any[] = []
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: () => Promise.resolve('unconfirmed'),
    identifyServer: () => ({ ok: false, reason: 'no such process' }),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: (_file: any, s: any) => saved.push(s),
    serverFile: SERVER_FILE,
    spawnSyncImpl: () => ({ error: { code: 'ENOENT' } }),
    warn: vi.fn(),
    env,
  }
  await makeEnsureServer(deps as any)({ ...server, pid: 4242, password: 'from-server-json' })
  expect(saved).toEqual([{ ...server, pid: 4242 }])
  expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
})

test('an unconfirmed answer from fleetview\'s own live server keeps the saved password', async () => {
  const env: NodeJS.ProcessEnv = {}
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: () => Promise.resolve('unconfirmed'),
    identifyServer: () => ({ ok: true, command: 'opencode serve' }),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => { throw new Error('nothing to burn') },
    serverFile: SERVER_FILE,
    spawnSyncImpl: () => ({ error: { code: 'ENOENT' } }),
    env,
  }
  await makeEnsureServer(deps as any)({ ...server, pid: 4242, password: 'from-server-json' })
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('from-server-json')
})

// #213 F1: the spawn poll hands probeServer the child's pid, so an answer from any other process
// (a squatter that grabbed the port during the child's boot) reads as having seen the password.
test('the spawn poll probes for the pid it just spawned', async () => {
  const probed: unknown[] = []
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: (s: any) => (probed.push(s.pid), Promise.resolve(probed.length > 1 ? 'healthy' : 'unreachable')),
    spawnServer: () => 777,
    saveServer: () => {},
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}),
    env: {},
  }
  await makeEnsureServer(deps as any)(server)
  expect(probed).toEqual([null, 777])
})

// #213: the binary's major version is recorded with the server, so probes of a 2.x one (this run's
// and later runs') offer the password only on the pid-checked route.
test('a server spawned from an opencode 2.x binary is recorded as api 2', async () => {
  const saved: any[] = []
  const probed: any[] = []
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: (s: any) => (probed.push(s), Promise.resolve(probed.length > 1 ? 'healthy' : 'unreachable')),
    spawnServer: () => 777,
    saveServer: (_file: any, s: any) => saved.push(s),
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({ stdout: 'opencode v2.3.2\n' }),
    env: {},
  }
  expect((await makeEnsureServer(deps as any)(server)).server.api).toBe(2)
  expect(saved.at(-1).api).toBe(2)
  expect(probed[1].api).toBe(2)
})

// #213 F3: server.json's pid vouches for the server minted with server.json's password, not for a
// server the user may have started there since under a password of their own.
test('server.json\'s pid is checked only while its own password is the one presented', async () => {
  const cases: [any, NodeJS.ProcessEnv, unknown][] = [
    [{ ...server, pid: 4242, password: 'generated-earlier' }, {}, 4242],
    [{ ...server, pid: 4242 }, { OPENCODE_SERVER_PASSWORD: 'set-by-user' }, null],
  ]
  for (const [saved, env, expected] of cases) {
    const probed: unknown[] = []
    const deps = {
      isServerHealthy: () => Promise.resolve(true),
      probeServer: (s: any) => (probed.push(s.pid), Promise.resolve('healthy')),
      identifyServer: () => ({ ok: true, command: 'opencode serve' }),
      spawnServer: () => { throw new Error('should not spawn') },
      saveServer: () => {},
      serverFile: SERVER_FILE,
      env,
    }
    await makeEnsureServer(deps as any)(saved)
    expect(probed).toEqual([expected])
  }
})

// #213 F5: a user-set password the spawn poll gives up on is replaced by a generated one, which
// changes which password the user's server is protected by, so it is said out loud.
test('a user-set password replaced after a failed spawn window is warned about', async () => {
  const env: NodeJS.ProcessEnv = { OPENCODE_SERVER_PASSWORD: 'set-by-user' }
  let first = true
  const warn = vi.fn()
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: (s: any) => Promise.resolve(s.port !== server.port ? 'healthy' : first ? ((first = false), 'unreachable') : 'unauthorized'),
    spawnServer: () => 777,
    saveServer: () => {},
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}),
    warn,
    env,
  }
  expect((await makeEnsureServer(deps as any)(server)).ok).toBe(true)
  expect(env.OPENCODE_SERVER_PASSWORD).not.toBe('set-by-user')
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('OPENCODE_SERVER_PASSWORD may have reached something other than fleetview'))
})

// #213 F4: two processes that both find no server used to spawn one each on the same port, the
// loser's record overwriting the winner's. The one that waits for the lock adopts what was recorded.
test('two fleetview processes that both find no server spawn only one between them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fv-213-'))
  const serverFile = join(dir, 'server.json')
  let up: string | undefined // the password the one spawned server enforces
  const spawnServer = vi.fn((candidate: any) => ((up = candidate.password), 777))
  const fleetview = (env: NodeJS.ProcessEnv) =>
    makeEnsureServer({
      isServerHealthy: () => Promise.resolve(false),
      probeServer: () => Promise.resolve(up === undefined ? 'unreachable' : env.OPENCODE_SERVER_PASSWORD === up ? 'healthy' : 'unauthorized'),
      identifyServer: () => ({ ok: true, command: 'opencode serve' }),
      spawnServer,
      saveServer: realSaveServer,
      serverFile,
      pollMs: 1,
      spawnSyncImpl: () => ({}),
      warn: vi.fn(),
      env,
    } as any)
  try {
    const [envA, envB]: NodeJS.ProcessEnv[] = [{}, {}]
    const [a, b] = await Promise.all([fleetview(envA)(server), fleetview(envB)(server)])
    expect(spawnServer).toHaveBeenCalledTimes(1)
    expect([a.ok, b.ok]).toEqual([true, true])
    expect(b.server.port).toBe(a.server.port)
    expect(envB.OPENCODE_SERVER_PASSWORD).toBe(up)
    expect(realLoadServer(serverFile)).toMatchObject({ port: a.server.port, pid: 777, password: up })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The child fleetview just spawned may answer `unconfirmed` while it boots, but if its window ends
// without healthy, whatever answered may not have been it: the password is rotated before the next.
test('a poll window that ends unhealthy after the password was presented rotates it', async () => {
  const spawned: any[] = []
  const saved: any[] = []
  const env: NodeJS.ProcessEnv = {}
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    // nothing on 4900 until the spawn; then something there keeps answering unconfirmed
    probeServer: (s: any) => Promise.resolve(spawned.length === 0 ? 'unreachable' : s.port === 4900 ? 'unconfirmed' : 'healthy'),
    identifyServer: () => ({ ok: true, command: 'opencode serve' }), // the child stays alive
    spawnServer: (s: any) => (spawned.push(s), 700 + spawned.length),
    saveServer: (_file: any, s: any) => saved.push(s),
    serverFile: SERVER_FILE,
    pollMs: 1,
    processKill: () => {},
    spawnSyncImpl: () => ({}),
    env,
  }
  const result = await makeEnsureServer(deps as any)(server)
  expect(spawned.map((s) => s.port)).toEqual([4900, 4901])
  expect(spawned[1].password).not.toBe(spawned[0].password)
  expect(saved).toContainEqual({ ...server, pid: null })
  expect(result.server!.password).toBe(spawned[1].password)
})

test('an unconfirmed poll answer while the spawned child is gone abandons the candidate at once', async () => {
  const spawned: any[] = []
  let polls = 0
  const env: NodeJS.ProcessEnv = {}
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: (s: any) =>
      spawned.length === 0 ? Promise.resolve('unreachable') : s.port === 4900 ? (polls++, Promise.resolve('unconfirmed')) : Promise.resolve('healthy'),
    identifyServer: () => ({ ok: false, reason: 'no such process' }),
    spawnServer: (s: any) => (spawned.push(s), 700 + spawned.length),
    saveServer: () => {},
    serverFile: SERVER_FILE,
    pollMs: 1,
    processKill: () => {},
    spawnSyncImpl: () => ({}),
    env,
  }
  await makeEnsureServer(deps as any)(server)
  expect(polls).toBe(1) // one poll, not a whole window
  expect(spawned[1].password).not.toBe(spawned[0].password)
})

// #202: an enforcement check that failed is no evidence the listener is ours. The password stops
// going out for this pass but stays on disk, since it was never shown and the next pass asks again.
test('adopting a healthy server whose enforcement check fails stops presenting the password but keeps it saved', async () => {
  const env: NodeJS.ProcessEnv = {}
  const deps = {
    isServerHealthy: () => Promise.resolve(true),
    isAuthEnforced: () => Promise.resolve(null),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => { throw new Error('nothing to burn: it was never shown') },
    serverFile: SERVER_FILE,
    warn: vi.fn(),
    notice: vi.fn(),
    env,
  }
  const stored = { ...server, password: 'from-server-json' }
  expect(await makeEnsureServer(deps as any)(stored)).toEqual({ ok: true, server: stored })
  expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
})

// A user-set password lives nowhere but env, so a pass that withheld it has to hand it back.
test('a user-set password withheld after a failed enforcement check is presented again on the next pass', async () => {
  const env: NodeJS.ProcessEnv = { OPENCODE_SERVER_PASSWORD: 'set-by-user' }
  const checks: any[] = []
  let enforced: boolean | null = null
  const deps = {
    isServerHealthy: () => Promise.resolve(true),
    isAuthEnforced: () => (checks.push(env.OPENCODE_SERVER_PASSWORD), Promise.resolve(enforced)),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => {},
    serverFile: SERVER_FILE,
    warn: vi.fn(),
    notice: vi.fn(),
    env,
  }
  const ensureServer = makeEnsureServer(deps as any)
  await ensureServer(server)
  expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined() // not presented while there is no evidence
  enforced = true
  await ensureServer(server)
  expect(checks).toEqual(['set-by-user', 'set-by-user'])
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('set-by-user')
  expect(deps.notice.mock.calls[0][0]).not.toMatch(/No OPENCODE_SERVER_PASSWORD is set/)
})

test('a spawned server whose enforcement check fails keeps its record but is not sent the password this pass', async () => {
  const env: NodeJS.ProcessEnv = {}
  const saved: any[] = []
  let probes = 0
  const deps = {
    isServerHealthy: () => Promise.resolve(probes++ > 0),
    isAuthEnforced: () => Promise.resolve(null),
    spawnServer: () => 777,
    saveServer: (_file: any, s: any) => saved.push(s),
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}),
    warn: vi.fn(),
    env,
  }
  const result = await makeEnsureServer(deps as any)(server)
  expect(result.server!.password).toMatch(/^[0-9a-f-]{36}$/)
  expect(saved.at(-1).password).toBe(result.server!.password)
  expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
})

// #180 (1): a healthy listener that answers without a password is not fleetview's server. Every
// client request and event stream sends authHeader(), so the password has to leave env before any
// of them run, and a saved one is burned so a later respawn mints a fresh one.
test('adopting a healthy server that does not enforce auth drops the saved password and burns it from server.json', async () => {
  const env: NodeJS.ProcessEnv = {}
  const saved: any[] = []
  const deps = {
    isServerHealthy: () => Promise.resolve(true),
    isAuthEnforced: () => Promise.resolve(false),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: (file: any, s: any) => saved.push([file, s]),
    serverFile: SERVER_FILE,
    warn: vi.fn(),
    notice: vi.fn(),
    env,
  }
  const result = await makeEnsureServer(deps as any)({ ...server, password: 'from-server-json' })
  expect(result).toEqual({ ok: true, server })
  expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
  expect(saved).toEqual([[SERVER_FILE, server]])
  expect(deps.warn.mock.calls[0][0]).toMatch(/will not send the password/)
})

test('adopting a healthy server that does not enforce auth stops presenting a user-set password', async () => {
  const env: NodeJS.ProcessEnv = { OPENCODE_SERVER_PASSWORD: 'set-by-user' }
  const deps = {
    isServerHealthy: () => Promise.resolve(true),
    isAuthEnforced: () => Promise.resolve(false),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => { throw new Error('nothing saved, nothing to burn') },
    serverFile: SERVER_FILE,
    warn: vi.fn(),
    notice: vi.fn(),
    env,
  }
  expect(await makeEnsureServer(deps as any)(server)).toEqual({ ok: true, server })
  expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
})

// #180 (3): ensureServer used to retry the saved password on ANY non-healthy state and never burn it
// when that retry was rejected, leaning on a server.json overwrite the OPENCODE_MISSING return skips.
test('a saved password rejected on the M4 retry is burned even when opencode is missing', async () => {
  const env: NodeJS.ProcessEnv = { OPENCODE_SERVER_PASSWORD: 'set-by-user' }
  const saved: any[] = []
  const probed: any[] = []
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: () => (probed.push(env.OPENCODE_SERVER_PASSWORD), Promise.resolve('unauthorized')),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: (file: any, s: any) => saved.push([file, s]),
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({ error: { code: 'ENOENT' } }),
    warn: vi.fn(),
    env,
  }
  const result = await makeEnsureServer(deps as any)({ ...server, password: 'generated-earlier' })
  expect(result).toEqual({ ok: false, server, reason: OPENCODE_MISSING })
  expect(probed).toEqual(['set-by-user', 'generated-earlier'])
  expect(saved).toEqual([[SERVER_FILE, server]])
  expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined() // both were shown to the rejecting listener
})

// probeServer presents the saved password on the retry's 401 and can still come back `unreachable` (the
// authenticated request then failed some other way). That listener has seen both passwords.
test('an M4 retry that is not healthy arms the replacement with neither password', async () => {
  const env: NodeJS.ProcessEnv = { OPENCODE_SERVER_PASSWORD: 'set-by-user' }
  const spawned: any[] = []
  const deps = {
    isServerHealthy: () => Promise.resolve(spawned.length > 0),
    probeServer: () => Promise.resolve(spawned.length > 0 ? 'healthy' : env.OPENCODE_SERVER_PASSWORD === 'set-by-user' ? 'unauthorized' : 'unreachable'),
    spawnServer: (s: any) => (spawned.push(s), 777),
    saveServer: () => {},
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}),
    warn: vi.fn(),
    notice: vi.fn(),
    env,
  }
  const result = await makeEnsureServer(deps as any)({ ...server, password: 'generated-earlier' })
  expect(result.ok).toBe(true)
  expect(spawned[0].password).toMatch(/^[0-9a-f-]{36}$/)
  expect(env.OPENCODE_SERVER_PASSWORD).toBe(spawned[0].password)
})

test('the M4 retry only follows a 401, not a server that is simply not answering', async () => {
  const env: NodeJS.ProcessEnv = { OPENCODE_SERVER_PASSWORD: 'set-by-user' }
  const probed: any[] = []
  const deps = {
    isServerHealthy: () => (probed.push(env.OPENCODE_SERVER_PASSWORD), Promise.resolve(false)), // the old retry went through here
    probeServer: () => (probed.push(env.OPENCODE_SERVER_PASSWORD), Promise.resolve('unreachable')),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => {},
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({ error: { code: 'ENOENT' } }),
    env,
  }
  await makeEnsureServer(deps as any)({ ...server, password: 'generated-earlier' })
  expect(probed).toEqual(['set-by-user'])
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('set-by-user')
})

// SEC2: adopting a server fleetview didn't spawn is supported, but it is also the only moment a
// squatted port is visible to the user — so it gets one informational line, once.
test('adopting a server fleetview did not spawn says so, once', async () => {
  const notice = vi.fn()
  const deps = {
    isServerHealthy: () => Promise.resolve(true),
    isAuthEnforced: () => Promise.resolve(true),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => {},
    serverFile: SERVER_FILE,
    identifyServer: () => ({ ok: false, reason: 'no such process' }),
    notice,
    env: { OPENCODE_SERVER_PASSWORD: 'set-by-user' } as NodeJS.ProcessEnv,
  }
  const ensure = makeEnsureServer(deps as any)
  await ensure(server)
  await ensure(server) // the roster loop re-runs this every iteration; the notice must not repeat
  expect(notice).toHaveBeenCalledOnce()
  expect(notice.mock.calls[0][0]).toMatch(/already running on 127\.0\.0\.1:4900/)
  expect(notice.mock.calls[0][0]).not.toMatch(/OPENCODE_SERVER_PASSWORD/) // a password IS set; nothing to say about it
})

// isAuthEnforced returns true when no password is set — nothing is being ignored — which left the
// configuration where adoption is most likely and least protected completely silent.
test('the adoption notice names the no-password case rather than staying silent', async () => {
  const notice = vi.fn()
  const deps = {
    isServerHealthy: () => Promise.resolve(true),
    isAuthEnforced: () => Promise.resolve(true),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => {},
    serverFile: SERVER_FILE,
    identifyServer: () => ({ ok: false, reason: 'no such process' }),
    notice,
    env: {} as NodeJS.ProcessEnv,
  }
  await makeEnsureServer(deps as any)(server)
  expect(notice.mock.calls[0][0]).toMatch(/No OPENCODE_SERVER_PASSWORD is set/)
})

test('reusing fleetview’s own still-running server is not announced as a foreign adoption', async () => {
  const notice = vi.fn()
  const deps = {
    isServerHealthy: () => Promise.resolve(true),
    isAuthEnforced: () => Promise.resolve(true),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => {},
    serverFile: SERVER_FILE,
    identifyServer: (pid: number) => ({ ok: pid === 777, command: 'opencode serve' }),
    notice,
    env: {} as NodeJS.ProcessEnv,
  }
  await makeEnsureServer(deps as any)({ ...server, pid: 777 })
  expect(notice).not.toHaveBeenCalled()
})

test('a password persisted for a still-running spawned server is adopted before the health probe', async () => {
  const env: NodeJS.ProcessEnv = {}
  const deps = {
    isServerHealthy: () => Promise.resolve(true),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => { throw new Error('should not save') },
    serverFile: SERVER_FILE,
    env,
  }
  const stored = { ...server, password: 'from-server-json' }
  expect(await makeEnsureServer(deps as any)(stored)).toEqual({ ok: true, server: stored })
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('from-server-json')
})

// The password is minted once, before the configured port is tried, and the fallback walk carries it
// onto every candidate. A fallback that dropped it would persist a server.json with no password for
// a child that is nonetheless enforcing one, and the next run would read its own 401 as "dead".
test('a minted password survives onto the fallback-port save', async () => {
  const saved: any[] = []
  const env: NodeJS.ProcessEnv = {}
  const deps = {
    isServerHealthy: (s: any) => Promise.resolve(s.port === server.port + 1),
    spawnServer: () => 777,
    saveServer: (file: any, s: any) => saved.push(s),
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}),
    env,
  }
  await makeEnsureServer(deps as any)(server)
  const password = env.OPENCODE_SERVER_PASSWORD
  expect(password).toMatch(/^[0-9a-f-]{36}$/)
  expect(saved.at(-1)).toMatchObject({ port: server.port + 1, password })
})

// The stored password is a fallback for a server fleetview spawned and forgot about, not an
// override: a user who exported OPENCODE_SERVER_PASSWORD is pointing fleetview at their own server,
// and quietly swapping in a stale generated one would send the wrong credential.
test('a stored password does not clobber a password the user set in the environment', async () => {
  const env: NodeJS.ProcessEnv = { OPENCODE_SERVER_PASSWORD: 'set-by-user' }
  const deps = {
    isServerHealthy: () => Promise.resolve(true),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => { throw new Error('should not save') },
    serverFile: SERVER_FILE,
    env,
  }
  await makeEnsureServer(deps as any)({ ...server, password: 'from-server-json' })
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('set-by-user')
})

test('adopting an externally started passwordless server mints nothing', async () => {
  const env: NodeJS.ProcessEnv = {}
  const deps = {
    isServerHealthy: () => Promise.resolve(true),
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => { throw new Error('should not save') },
    serverFile: SERVER_FILE,
    env,
  }
  expect(await makeEnsureServer(deps as any)(server)).toEqual({ ok: true, server })
  expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
})

// #216: every candidate saw and burned a password, so the walk rotated one per port. The last one
// belongs to no server; left in env, the next pass would offer it as if the user had set it.
test('a fallback walk that ends ok:false leaves no generated password in env', async () => {
  const env: NodeJS.ProcessEnv = {}
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: () => Promise.resolve('unauthorized'),
    spawnServer: () => 777,
    saveServer: () => {},
    serverFile: SERVER_FILE,
    env,
    pollMs: 1,
    processKill: () => true,
    spawnSyncImpl: () => ({}),
    warn: () => {},
  }
  const result = await makeEnsureServer(deps as any)({ ...server, port: 4950 })
  expect(result.ok).toBe(false)
  expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
})

// #216: through the real probe. A user-set password over an old generated record for a 2.x server
// whose pid is gone: the user's own server on that port is offered the user's password and adopted,
// not mistaken for a stranger because the record still holds the old one.
test('a user-set password reaches the user\'s own server on a pid-less 2.x record that holds an old password', async () => {
  vi.stubEnv('OPENCODE_SERVER_PASSWORD', 'user-set')
  try {
    const basic = (p: string) => `Basic ${Buffer.from(`opencode:${p}`).toString('base64')}`
    const fetchImpl = vi.fn((url: string, init: any = {}) => {
      if (url.endsWith('/project')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new Error('html')) })
      if (init.headers?.authorization === basic('user-set')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ version: '2.3.2', pid: 5555 }) })
      return Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve({ _tag: 'UnauthorizedError' }) })
    })
    const spawnServer = vi.fn(() => 777)
    const record = { host: '127.0.0.1', port: 4096, pid: 4242, password: 'old-generated', api: 2 as const }
    const deps = {
      isServerHealthy: () => Promise.resolve(false),
      probeServer: (s: any) => probeServer(s, fetchImpl as any, () => null),
      isAuthEnforced: (s: any) => isAuthEnforced(s, fetchImpl as any),
      spawnServer,
      saveServer: () => {},
      serverFile: SERVER_FILE,
      pollMs: 1,
      spawnSyncImpl: () => ({}),
      identifyServer: () => ({ ok: false }),
      warn: vi.fn(),
      notice: () => {},
      env: process.env,
    }
    const result = await makeEnsureServer(deps as any)(record)
    expect(result.ok).toBe(true)
    expect(result.server.port).toBe(4096)
    expect(spawnServer).not.toHaveBeenCalled()
    expect(process.env.OPENCODE_SERVER_PASSWORD).toBe('user-set')
    expect(fetchImpl.mock.calls.some((c: any) => c[1]?.headers?.authorization === basic('old-generated'))).toBe(false)
  } finally {
    vi.unstubAllEnvs()
  }
})

// #216: after a stranger answer the saved password is not tried on that port at all.
test('a stranger answer is not retried with the saved password', async () => {
  const probe = vi.fn(() => Promise.resolve('stranger'))
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: probe,
    spawnServer: () => 777,
    saveServer: () => {},
    serverFile: SERVER_FILE,
    pollMs: 1,
    processKill: () => true,
    spawnSyncImpl: () => ({}),
    warn: () => {},
    env: { OPENCODE_SERVER_PASSWORD: 'user-set' } as NodeJS.ProcessEnv,
  }
  await makeEnsureServer(deps as any)({ ...server, password: 'old-generated', api: 2 })
  expect((probe.mock.calls as any[]).filter((c) => c[0].port === 4900)).toHaveLength(1)
})

// #216: the end-of-walk drop only takes a password fleetview minted; a user-set one that nothing saw stays.
test('a fallback walk that ends ok:false keeps a user-set password nothing was shown', async () => {
  const env: NodeJS.ProcessEnv = { OPENCODE_SERVER_PASSWORD: 'user-set' }
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    spawnServer: () => 777,
    saveServer: () => {},
    serverFile: SERVER_FILE,
    env,
    pollMs: 1,
    processKill: () => true,
    spawnSyncImpl: () => ({}),
  }
  expect((await makeEnsureServer(deps as any)(server)).ok).toBe(false)
  expect(env.OPENCODE_SERVER_PASSWORD).toBe('user-set')
})

// #216 N1: a stranger on the port was never shown the password, and the warning says so.
test('a stranger on the port gets its own warning, not the rejected-password one', async () => {
  const spawned: any[] = []
  const warn = vi.fn()
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: (s: any) => Promise.resolve(s.port === 4900 ? 'stranger' : spawned.length > 0 ? 'healthy' : 'unreachable'),
    spawnServer: (s: any) => (spawned.push(s), 777),
    saveServer: () => {},
    serverFile: SERVER_FILE,
    pollMs: 1,
    spawnSyncImpl: () => ({}),
    warn,
    env: { OPENCODE_SERVER_PASSWORD: 'minted' } as NodeJS.ProcessEnv,
  }
  const result = await makeEnsureServer(deps as any)({ ...server, password: 'minted', api: 2 })
  expect(result.ok).toBe(true)
  expect(spawned.map((s) => s.port)).toEqual([4901])
  expect(spawned[0].password).not.toBe('minted') // burned all the same
  expect(warn.mock.calls[0][0]).toMatch(/not verifiably fleetview's.*was not shown the password/)
  expect(warn.mock.calls[0][0]).not.toMatch(/rejecting/)
})

// #360: a stranger holding the port fleetview just spawned on is final, not a server still booting.
test('a spawned server whose port a stranger answers is given up on at once', async () => {
  const spawned: number[] = []
  const probe = vi.fn((s: any) => Promise.resolve(s.port === 4901 ? 'healthy' : spawned.length ? 'stranger' : 'unreachable'))
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: probe,
    spawnServer: (s: any) => (spawned.push(s.port), 777),
    saveServer: () => {},
    serverFile: SERVER_FILE,
    pollMs: 1,
    processKill: () => true,
    spawnSyncImpl: () => ({}),
    warn: () => {},
    env: {} as NodeJS.ProcessEnv,
  }
  expect(await makeEnsureServer(deps as any)(server)).toMatchObject({ ok: true, server: { port: 4901 } })
  expect(spawned).toEqual([4900, 4901])
  expect(probe.mock.calls.filter(([s]) => s.port === 4900)).toHaveLength(2) // before the spawn, and once after
})

// #360: the password this pass took from the old record is not the user's, so it must not be offered
// to the server another fleetview recorded while this one waited for the lock.
test('after waiting for the lock, only the new record\'s password is presented', async () => {
  const serverFile = join(mkdtempSync(join(tmpdir(), 'fleetview-server-lock-')), 'server.json')
  writeFileSync(`${serverFile}.lock`, '')
  const env: NodeJS.ProcessEnv = {}
  const presented: any[] = []
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: (s: any) => {
      presented.push([s.port, env.OPENCODE_SERVER_PASSWORD])
      return Promise.resolve(s.port === 4901 ? 'healthy' : 'unreachable')
    },
    spawnServer: () => { throw new Error('should not spawn') },
    saveServer: () => {},
    serverFile,
    pollMs: 1,
    spawnSyncImpl: () => ({}),
    identifyServer: () => ({ ok: true }),
    warn: () => {},
    // Said once this instance is waiting: the holder records its server and lets go.
    notice: () => {
      realSaveServer(serverFile, { ...server, port: 4901, pid: 42, password: 'holder' })
      rmSync(`${serverFile}.lock`)
    },
    env,
  }
  const result = await makeEnsureServer(deps as any)({ ...server, password: 'old' })
  expect(result).toMatchObject({ ok: true, server: { port: 4901 } })
  expect(presented).toEqual([[4900, 'old'], [4901, 'holder']])
})

test('spawn that never becomes healthy, no fallback candidate works → {ok:false, reason} after poll window exhausted', async () => {
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    spawnServer: () => 777,
    saveServer: () => {},
    serverFile: SERVER_FILE,
    env: {},
    pollMs: 1,
    spawnSyncImpl: () => ({}), // opencode --version succeeds — not an install problem
  }
  expect(await makeEnsureServer(deps as any)(server)).toEqual({ ok: false, server, reason: 'server did not become healthy' })
})

test('reap: initial candidate poll timeout kills its pid before the fallback walk (Important 2)', async () => {
  const killed: any[] = []
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    spawnServer: () => 777,
    saveServer: () => {},
    serverFile: SERVER_FILE,
    env: {},
    pollMs: 1,
    processKill: (pid: any, sig: any) => killed.push([pid, sig]),
    spawnSyncImpl: () => ({}),
  }
  await makeEnsureServer(deps as any)(server)
  expect(killed[0]).toEqual([777, 'SIGTERM'])
})

test('reap: a failed fallback candidate is killed before trying the next one (Important 2)', async () => {
  const killed: any[] = []
  let spawnCalls = 0
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    spawnServer: () => { spawnCalls += 1; return 700 + spawnCalls },
    saveServer: () => {},
    serverFile: SERVER_FILE,
    env: {},
    pollMs: 1,
    processKill: (pid: any, sig: any) => killed.push([pid, sig]),
    spawnSyncImpl: () => ({}),
  }
  await makeEnsureServer(deps as any)(server)
  // initial pid (701) + 10 fallback candidates (702..711) all reaped
  expect(killed).toEqual([701, 702, 703, 704, 705, 706, 707, 708, 709, 710, 711].map((pid) => [pid, 'SIGTERM']))
})

test('reap: processKill throwing (already-dead pid) does not crash ensureServer', async () => {
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    spawnServer: () => 777,
    saveServer: () => {},
    serverFile: SERVER_FILE,
    env: {},
    pollMs: 1,
    processKill: () => { throw new Error('ESRCH') },
    spawnSyncImpl: () => ({}),
  }
  await expect(makeEnsureServer(deps as any)(server)).resolves.toEqual({ ok: false, server, reason: 'server did not become healthy' })
})

// M6: the ENOENT probe runs before the first spawn, so a missing opencode fails at once instead of
// after a whole poll window (20 x pollMs) spent on a child that could never start.
test('ENOENT (opencode not installed) fails before any spawn or poll, with its own reason', async () => {
  let spawnCalls = 0
  let healthChecks = 0
  const deps = {
    isServerHealthy: () => { healthChecks += 1; return Promise.resolve(false) },
    spawnServer: () => { spawnCalls += 1; return 777 },
    saveServer: () => { throw new Error('should not save a record for a server that cannot exist') },
    serverFile: SERVER_FILE,
    env: {},
    pollMs: 1,
    spawnSyncImpl: vi.fn(() => ({ error: { code: 'ENOENT' } })),
  }
  const result = await makeEnsureServer(deps as any)(server)
  expect(result).toEqual({ ok: false, server, reason: OPENCODE_MISSING })
  expect(OPENCODE_MISSING).toBe('fleetview needs the opencode CLI. Install it from https://opencode.ai and run fleetview again.')
  expect(spawnCalls).toBe(0)
  expect(healthChecks).toBe(1) // the initial probe of the configured port only, no poll window
  expect(deps.spawnSyncImpl).toHaveBeenCalledWith('opencode', ['--version'])
})

// --- `server stop`: the pid in server.json is a claim, not a fact ---

test('a pid whose command line is the opencode server is signalled', () => {
  const spawnSyncImpl = vi.fn(() => ({ status: 0, stdout: '/opt/homebrew/bin/opencode serve --port 4900 --hostname 127.0.0.1\n' }))
  expect(looksLikeOpencodeServer(4242, { spawnSyncImpl } as any)).toEqual({
    ok: true,
    command: '/opt/homebrew/bin/opencode serve --port 4900 --hostname 127.0.0.1',
  })
  expect(spawnSyncImpl).toHaveBeenCalledWith('ps', ['-o', 'command=', '-p', '4242'], { encoding: 'utf8' })
})

test('a recycled pid running something else is refused, and the refusal names what it found', () => {
  const spawnSyncImpl = () => ({ status: 0, stdout: 'vim src/app.js\n' })
  expect(looksLikeOpencodeServer(4242, { spawnSyncImpl } as any)).toEqual({ ok: false, reason: 'vim src/app.js' })
})

// An interactive opencode holding the recycled pid is still not the thing `server stop` is for.
test('an opencode that is not `serve` is refused', () => {
  const spawnSyncImpl = () => ({ status: 0, stdout: 'opencode attach http://127.0.0.1:4900 -s ses_1\n' })
  expect(looksLikeOpencodeServer(4242, { spawnSyncImpl } as any).ok).toBe(false)
})

test('a dead pid (ps exits non-zero) and a missing ps both refuse rather than signal', () => {
  expect(looksLikeOpencodeServer(4242, { spawnSyncImpl: () => ({ status: 1, stdout: '' }) } as any)).toEqual({ ok: false, reason: 'no such process' })
  expect(looksLikeOpencodeServer(4242, { spawnSyncImpl: () => ({ error: new Error('ENOENT') }) } as any)).toEqual({ ok: false, reason: 'no such process' })
})

// The refusal quotes another process's argv to the user's terminal, so it gets the same treatment
// as every other foreign string here: an OSC in a planted argv must not drive the terminal.
test('the refusal strips control bytes out of the command line it quotes', () => {
  const spawnSyncImpl = () => ({ status: 0, stdout: `evil\u001B]0;pwned\u0007 --flag\n` })
  const result = looksLikeOpencodeServer(4242, { spawnSyncImpl } as any)
  expect(result.ok).toBe(false)
  expect(result.reason).toBe('evil]0;pwned --flag')
})

// --- `fleetview bg`: dispatch without opening the roster ---

// Every call the dispatch makes lands in `calls` in order, because "renamed after the session
// exists" and "never created at all" are the two things most of these tests are about.
const bgHarness = ({ createSession, ...clientOverrides }: any = {}) => {
  const calls: any[] = []
  const record = (name: any, fn?: any) => (...a: any[]) => {
    calls.push([name, ...a])
    return fn ? fn(...a) : Promise.resolve()
  }
  const client = {
    createSession: record('createSession', createSession ?? (() => Promise.resolve({ id: 'ses_new' }))),
    renameSession: record('renameSession'),
    runShell: record('runShell', () => Promise.resolve({})),
    promptAsync: record('promptAsync'),
    ...clientOverrides,
  }
  const saved: any[] = []
  const out: any[] = []
  const errs: any[] = []
  const codes: any[] = []
  const deps = {
    ensureServer: vi.fn(() => Promise.resolve({ ok: true, server: { host: '127.0.0.1', port: 4900 } })),
    serverFile: SERVER_FILE,
    loadServerImpl: () => null,
    createClient: vi.fn(() => client),
    realpath: (p: any) => (p === '/link' ? '/real/repo' : p), // stands in for realpathSync: a symlinked cwd must resolve
    rosterFile: ROSTER_FILE,
    loadRosterImpl: () => ({ groupBy: 'state', sessions: [], collapsed: [] }),
    saveRosterImpl: (file: any, roster: any) => saved.push([file, roster]),
    now: () => 1_700_000_000_000,
    log: (m: any) => out.push(m),
    error: (m: any) => errs.push(m),
    setExitCode: (c: any) => codes.push(c),
  }
  return { calls, saved, out, errs, codes, deps }
}

test('bg creates a session in the resolved cwd, prompts it, joins the roster and prints the id', async () => {
  const h = bgHarness()
  await runBg({ command: 'bg', prompt: 'ship it', cwd: '/link' }, h.deps)
  expect(h.deps.createClient).toHaveBeenCalledWith('http://127.0.0.1:4900')
  expect(h.calls).toEqual([
    ['createSession', { agent: undefined, model: undefined }, '/real/repo'],
    ['promptAsync', 'ses_new', 'ship it', '/real/repo'],
  ])
  expect(h.saved).toEqual([[
    ROSTER_FILE,
    { groupBy: 'state', collapsed: [], sessions: [{ worktree: '/real/repo', id: 'ses_new', addedAt: 1_700_000_000_000, prompt: 'ship it' }] },
  ]])
  expect(h.out).toEqual(['ses_new  ship it'])
  expect(h.codes).toEqual([])
})

test('bg refuses a malformed id from createSession before prompting, saving or printing it (#274)', async () => {
  const h = bgHarness({ createSession: () => Promise.resolve({ id: '--evil\x1b]8;;' }) })
  await expect(runBg({ command: 'bg', prompt: 'ship it' }, h.deps)).rejects.toThrow('malformed session id')
  expect(h.calls.map((c: any) => c[0])).toEqual(['createSession'])
  expect(h.saved).toEqual([])
  expect(h.out).toEqual([])
})

// The provider/model split is the only thing that can be checked here, and it has to be checked
// before createSession — a half-dispatched session left server-side is worse than a usage error.
test('--model with no provider/model split is refused before anything is created', async () => {
  const h = bgHarness()
  await runBg({ command: 'bg', prompt: 'ship it', model: 'opus' }, h.deps)
  expect(h.errs).toEqual(['--model wants <provider>/<model>'])
  expect(h.codes).toEqual([1])
  expect(h.calls).toEqual([])
  expect(h.saved).toEqual([])
})

test('--model splits on the first slash only, so a model id containing one survives', async () => {
  const h = bgHarness()
  await runBg({ command: 'bg', prompt: 'ship it', cwd: '/x', model: 'anthropic/claude-opus-4/1' }, h.deps)
  expect(h.calls[0]).toEqual(['createSession', { agent: undefined, model: { providerID: 'anthropic', id: 'claude-opus-4/1' } }, '/x'])
})

// `--exec` is the `!` job form: it goes to runShell, not promptAsync, and the roster member carries
// the shell flag the job auto-clean keys off.
test('--exec routes to runShell with build as the default agent and flags the roster member', async () => {
  const h = bgHarness()
  await runBg({ command: 'bg', prompt: 'npm test', cwd: '/x', exec: true }, h.deps)
  expect(h.calls).toEqual([
    ['createSession', { agent: undefined, model: undefined }, '/x'],
    ['runShell', 'ses_new', 'npm test', '/x', 'build'],
  ])
  expect(h.saved[0][1].sessions[0]).toEqual({ worktree: '/x', id: 'ses_new', addedAt: 1_700_000_000_000, shell: true, prompt: 'npm test' })
  expect(h.out).toEqual(['ses_new  !npm test'])
})

// #339: opencode 1.x answers the shell call when the command exits and kills it if the connection
// closes, so the row and the id come first and bg stays until it is done.
test('--exec saves the member and prints the id before the shell call, then waits for a running job', async () => {
  let finish: (v?: unknown) => void = () => {}
  let atCall: any
  const h = bgHarness({
    runShell: () => {
      atCall = { saved: h.saved.length, out: [...h.out] }
      return Promise.resolve({ running: new Promise((r) => { finish = r }) })
    },
  })
  let done = false
  const run = runBg({ command: 'bg', prompt: 'npm test', cwd: '/x', exec: true }, h.deps).then(() => { done = true })
  await waitFor(() => h.errs.length > 0)
  expect(atCall).toEqual({ saved: 1, out: ['ses_new  !npm test'] })
  expect(h.errs[0]).toMatch(/^ses_new is still running.*waiting for it to finish$/)
  expect(done).toBe(false)
  finish()
  await run
  expect(h.codes).toEqual([])
})

test('--exec says when the server has not answered, and still succeeds', async () => {
  const h = bgHarness({ runShell: () => Promise.resolve({ unanswered: true }) })
  await runBg({ command: 'bg', prompt: 'x', cwd: '/x', exec: true }, h.deps)
  expect(h.errs).toEqual(["opencode hasn't answered for ses_new after 10s, so the command is assumed to be running"])
  expect(h.codes).toEqual([])
})

test('a failed --name rename is reported and the work is sent anyway', async () => {
  for (const exec of [false, true]) {
    const h = bgHarness({ renameSession: () => Promise.reject(new Error('PATCH → 500')) })
    await runBg({ command: 'bg', prompt: 'x', cwd: '/x', name: 'n', exec }, h.deps)
    expect(h.errs).toEqual(["couldn't name ses_new, carrying on without: PATCH → 500"])
    expect(h.calls.map((c: any) => c[0])).toEqual(['createSession', exec ? 'runShell' : 'promptAsync'])
    expect(h.codes).toEqual([])
  }
})

// The real CLI against a fake 1.x server, for what only a process shows: its exit code, and that it
// is still there when the command ends (the request's socket alone doesn't keep it alive). PATH is
// empty so no opencode on this machine is asked for anything.
const bgAgainst = async (answer: (req: any, res: any) => void, ...args: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-bg-'))
  const server = createHttpServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url!.startsWith('/project')) return res.end('[{"id":"global","worktree":"/"}]')
    if (/^\/session(\?|$)/.test(req.url!)) return res.end('{"id":"ses_new"}')
    if (/^\/session\/ses_new\//.test(req.url!)) return answer(req, res)
    res.writeHead(404).end('{}')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  writeFileSync(join(dir, 'server.json'), JSON.stringify({ host: '127.0.0.1', port: (server.address() as any).port, pid: null }))
  try {
    return await execFileAsync(process.execPath, [resolvePath(import.meta.dirname, '../src/cli.ts'), 'bg', ...args], {
      env: { ...process.env, HOME: dir, XDG_STATE_HOME: dir, FLEETVIEW_CONFIG_DIR: dir, PATH: dir, OPENCODE_SERVER_PASSWORD: '', OPENCODE_PASSWORD: '' },
    }).then((r) => ({ code: 0, ...r }), (e: any) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }))
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

test('a dispatch that got no answer is not called refused', async () => {
  for (const exec of [false, true]) {
    const lost = () => Promise.reject(new DOMException('timed out', 'TimeoutError'))
    const h = bgHarness({ promptAsync: lost, runShell: lost })
    await expect(runBg({ command: 'bg', prompt: 'x', cwd: '/x', exec }, h.deps)).rejects.toThrow(
      `ses_new was created and is on the roster, but sending its ${exec ? 'command' : 'prompt'} failed, and the server may have received it: timed out`,
    )
  }
})

test('bg exits 1 when the prompt is refused, naming the session it left behind', async () => {
  const r = await bgAgainst((_req, res) => res.writeHead(500).end('{}'), 'ship it')
  expect(r.code).toBe(1)
  expect(r.stdout).toBe('ses_new  ship it\n')
  expect(r.stderr).toContain('ses_new was created and is on the roster, but its prompt was not accepted')
})

// Waits out the real 10s: nothing a subprocess can be handed shortens it.
test('bg --exec on 1.x is still connected when a command longer than 10s ends', async () => {
  let ended: string | undefined
  const r = await bgAgainst((_req, res) => {
    const timer = setTimeout(() => { ended = 'finished'; res.end('{}') }, 11_500)
    res.on('close', () => { clearTimeout(timer); ended ??= 'killed' })
  }, '--exec', 'npm test')
  expect(ended).toBe('finished')
  expect(r.code).toBe(0)
  expect(r.stderr).toContain('waiting for it to finish')
})

test('--exec reports a refused shell call, and one lost after it started, with the row kept', async () => {
  const refused = bgHarness({ runShell: () => Promise.reject(new Error('POST /session/ses_new/shell → 400: no')) })
  await expect(runBg({ command: 'bg', prompt: 'x', cwd: '/x', exec: true }, refused.deps)).rejects.toThrow('→ 400: no')
  expect(refused.saved).toHaveLength(1)
  const lost = bgHarness({ runShell: () => Promise.resolve({ running: Promise.reject(new Error('socket hang up')) }) })
  await expect(runBg({ command: 'bg', prompt: 'x', cwd: '/x', exec: true }, lost.deps)).rejects.toThrow('the shell job on ses_new failed after it started: socket hang up')
})

test('--exec with an explicit --agent runs the shell job as that agent, not build', async () => {
  const h = bgHarness()
  await runBg({ command: 'bg', prompt: 'npm test', cwd: '/x', exec: true, agent: 'plan' }, h.deps)
  expect(h.calls[1]).toEqual(['runShell', 'ses_new', 'npm test', '/x', 'plan'])
})

test('--name renames the session after it exists, and before the prompt is sent', async () => {
  const h = bgHarness()
  await runBg({ command: 'bg', prompt: 'ship it', cwd: '/x', name: 'the release' }, h.deps)
  expect(h.calls.map((c) => c[0])).toEqual(['createSession', 'renameSession', 'promptAsync'])
  expect(h.calls[1]).toEqual(['renameSession', 'ses_new', 'the release', '/x'])
})

// The roster is read by App on every render; an unbounded prompt would be pasted into a row.
test('the roster member caps the prompt at 2000 characters', async () => {
  const h = bgHarness()
  await runBg({ command: 'bg', prompt: 'x'.repeat(5000), cwd: '/x' }, h.deps)
  expect(h.saved[0][1].sessions[0].prompt).toHaveLength(2000)
  expect(h.out[0]).toBe(`ses_new  ${'x'.repeat(60)}`) // the printed line is a different, shorter cut
})

test('an unreachable server reports the reason, exits 1, and creates nothing', async () => {
  const h = bgHarness()
  h.deps.ensureServer = (() => Promise.resolve({ ok: false, server: {}, reason: OPENCODE_MISSING })) as any
  await runBg({ command: 'bg', prompt: 'ship it', cwd: '/x' }, h.deps)
  expect(h.errs).toEqual([OPENCODE_MISSING])
  expect(h.codes).toEqual([1])
  expect(h.calls).toEqual([])
  expect(h.saved).toEqual([])
})

test('a failure with no reason still says something rather than exiting silently', async () => {
  const h = bgHarness()
  h.deps.ensureServer = (() => Promise.resolve({ ok: false, server: {} })) as any
  await runBg({ command: 'bg', prompt: 'ship it', cwd: '/x' }, h.deps)
  expect(h.errs).toEqual(['opencode server unreachable'])
})

// --- `fleetview rm`: delete a session, prune it from the roster, clean up its worktree ---

const rmHarness = ({ safety = { removable: true, reason: null }, sandbox = false }: any = {}) => {
  const out: any[] = []
  const errs: any[] = []
  const codes: any[] = []
  const worktree = sandbox ? '/x/wt/ses-abc' : '/x/repo'
  const rosterFile = join(mkdtempSync(join(tmpdir(), 'fleetview-rm-')), 'roster.json')
  writeFileSync(
    rosterFile,
    JSON.stringify({
      groupBy: 'state',
      collapsed: [],
      sessions: [
        { worktree, id: 'ses_abc123', addedAt: 1 },
        { worktree: '/x/repo', id: 'ses_other', addedAt: 2 },
      ],
    }),
  )
  const client = {
    listProjects: vi.fn(() => Promise.resolve([{ id: '/x/repo', worktree: '/x/repo', repoPath: '/x/repo', sandboxes: sandbox ? [worktree] : [] }])),
    listSessions: vi.fn((dir: string) => Promise.resolve(dir === worktree ? [{ id: 'ses_abc123', createdAt: 0 }] : [])),
    deleteSession: vi.fn(() => Promise.resolve(true)),
    removeWorktree: vi.fn(() => Promise.resolve(true)),
  }
  const deps = {
    ensureServer: vi.fn(() => Promise.resolve({ ok: true, server: { host: '127.0.0.1', port: 4900 } })),
    serverFile: SERVER_FILE,
    createClient: vi.fn(() => client),
    rosterFile,
    worktreeSafetyImpl: vi.fn(() => safety),
    log: (m: any) => out.push(m),
    error: (m: any) => errs.push(m),
    setExitCode: (c: any) => codes.push(c),
  }
  const roster = () => JSON.parse(readFileSync(rosterFile, 'utf8'))
  return { out, errs, codes, client, deps, worktree, roster }
}

// #105: the session is gone server-side, so a roster member left behind renders a ghost row.
test('rm deletes the session and prunes only that member from the roster', async () => {
  const h = rmHarness()
  await runRm({ command: 'rm', id: 'ses_abc1' }, h.deps)
  expect(h.client.deleteSession).toHaveBeenCalledWith('ses_abc123', '/x/repo')
  expect(h.roster().sessions).toEqual([{ worktree: '/x/repo', id: 'ses_other', addedAt: 2 }])
  expect(h.out).toEqual(['removed ses_abc123'])
  expect(h.client.removeWorktree).not.toHaveBeenCalled()
})

test('rm removes an isolated session\'s worktree when nothing in it would be lost', async () => {
  const h = rmHarness({ sandbox: true })
  await runRm({ command: 'rm', id: 'ses_abc1' }, h.deps)
  expect(h.deps.worktreeSafetyImpl).toHaveBeenCalledWith(h.worktree, '/x/repo')
  expect(h.client.removeWorktree).toHaveBeenCalledWith(h.worktree, '/x/repo')
  expect(h.roster().sessions.map((m: any) => m.id)).toEqual(['ses_other'])
  expect(h.out).toEqual(['removed ses_abc123 and its worktree'])
})

test('rm keeps a worktree with unpushed commits and says why', async () => {
  const h = rmHarness({ sandbox: true, safety: { removable: false, reason: '2 unpushed commits' } })
  await runRm({ command: 'rm', id: 'ses_abc1' }, h.deps)
  expect(h.client.removeWorktree).not.toHaveBeenCalled()
  expect(h.out).toEqual([`removed ses_abc123 — kept its worktree (2 unpushed commits): ${h.worktree}`])
})

// #360: the session still exists, so its roster entry and its worktree must too.
test('rm whose delete the server refuses keeps the roster entry and the worktree', async () => {
  const h = rmHarness({ sandbox: true })
  h.client.deleteSession = vi.fn(() => Promise.reject(new Error('DELETE /session/ses_abc123 → 500: boom')))
  await expect(runRm({ command: 'rm', id: 'ses_abc1' }, h.deps)).rejects.toThrow('boom')
  expect(h.roster().sessions.map((m: any) => m.id)).toEqual(['ses_abc123', 'ses_other'])
  expect(h.client.removeWorktree).not.toHaveBeenCalled()
  expect(h.out).toEqual([])
})

test('rm counts a 404 as deleted, like the roster does', async () => {
  const h = rmHarness({ sandbox: true })
  h.client.deleteSession = vi.fn(() => Promise.reject(Object.assign(new Error('→ 404'), { status: 404 })))
  await runRm({ command: 'rm', id: 'ses_abc1' }, h.deps)
  expect(h.roster().sessions.map((m: any) => m.id)).toEqual(['ses_other'])
  expect(h.out).toEqual(['removed ses_abc123 and its worktree'])
})

test('rm of an id that matches nothing deletes nothing and leaves the roster alone', async () => {
  const h = rmHarness()
  await runRm({ command: 'rm', id: 'ses_nope' }, h.deps)
  expect(h.client.deleteSession).not.toHaveBeenCalled()
  expect(h.roster().sessions).toHaveLength(2)
  expect(h.errs).toEqual(['no session matching ses_nope'])
  expect(h.codes).toEqual([1])
})

// #225: opencode 1.x's `global` project names one of the directories filed under it, so a session in
// any other was on the roster but unknown to `rm`. The roster's opencode worktrees are listed too;
// a claude/copilot member's is not asked of opencode.
test('#225: rm finds a roster session in a directory no opencode project names', async () => {
  const h = rmHarness()
  const orphan = '/x/unborn'
  const roster = h.roster()
  roster.sessions.push({ worktree: orphan, id: 'ses_glob1', addedAt: 3 }, { worktree: '/x/cc', id: 'cc-1', addedAt: 4, backend: 'claude' })
  writeFileSync(h.deps.rosterFile, JSON.stringify(roster))
  h.client.listSessions.mockImplementation((dir: string) => Promise.resolve(dir === orphan ? [{ id: 'ses_glob1', createdAt: 0 }] : []))
  await runRm({ command: 'rm', id: 'ses_glob1' }, h.deps)
  expect(h.errs).toEqual([])
  expect(h.client.deleteSession).toHaveBeenCalledWith('ses_glob1', orphan)
  expect(h.client.listSessions).not.toHaveBeenCalledWith('/x/cc')
  expect(h.roster().sessions.map((m: any) => m.id)).toEqual(['ses_abc123', 'ses_other', 'cc-1'])
})

// --- `fleetview add`: adopt an existing session into the roster ---

const addHarness = ({ sessions = [{ id: 'ses_abc123', createdAt: 0 }], projects = [{ id: '/x/repo', worktree: '/x/repo', repoPath: '/x/repo' }], existingRoster = { groupBy: 'state', sessions: [], collapsed: [] } }: any = {}) => {
  const saved: any[] = []
  const out: any[] = []
  const errs: any[] = []
  const codes: any[] = []
  const client = {
    listProjects: vi.fn(() => Promise.resolve(projects)),
    listSessions: vi.fn(() => Promise.resolve(sessions)),
  }
  const deps = {
    ensureServer: vi.fn(() => Promise.resolve({ ok: true, server: { host: '127.0.0.1', port: 4900 } })),
    serverFile: SERVER_FILE,
    createClient: vi.fn(() => client),
    rosterFile: ROSTER_FILE,
    loadRosterImpl: () => structuredClone(existingRoster),
    saveRosterImpl: (file: any, roster: any) => saved.push([file, roster]),
    now: () => 1_700_000_000_000,
    log: (m: any) => out.push(m),
    error: (m: any) => errs.push(m),
    setExitCode: (c: any) => codes.push(c),
  }
  return { saved, out, errs, codes, deps, client }
}

test('add writes session+worktree to the roster and prints confirmation', async () => {
  const h = addHarness()
  await runAdd({ command: 'add', id: 'ses_abc1' }, h.deps)
  expect(h.deps.createClient).toHaveBeenCalledWith('http://127.0.0.1:4900')
  expect(h.saved).toEqual([[
    ROSTER_FILE,
    { groupBy: 'state', collapsed: [], sessions: [{ worktree: '/x/repo', id: 'ses_abc123', addedAt: 1_700_000_000_000 }] },
  ]])
  expect(h.out).toEqual(['added ses_abc123'])
  expect(h.codes).toEqual([])
})

test('add is idempotent: session already on the roster exits 0 without writing', async () => {
  const h = addHarness({
    existingRoster: { groupBy: 'state', collapsed: [], sessions: [{ worktree: '/x/repo', id: 'ses_abc123', addedAt: 1000 }] },
  })
  await runAdd({ command: 'add', id: 'ses_abc1' }, h.deps)
  expect(h.saved).toEqual([])
  expect(h.out).toEqual(['ses_abc123 is already on the roster'])
  expect(h.codes).toEqual([])
})

test('add errors when the id matches nothing on the server', async () => {
  const h = addHarness({ sessions: [] })
  await runAdd({ command: 'add', id: 'ses_nope' }, h.deps)
  expect(h.errs).toEqual(['no session matching ses_nope'])
  expect(h.codes).toEqual([1])
  expect(h.saved).toEqual([])
})

test('add errors when the id is ambiguous across projects', async () => {
  const h = addHarness({
    projects: [
      { id: '/x/a', worktree: '/x/a', repoPath: '/x/a' },
      { id: '/x/b', worktree: '/x/b', repoPath: '/x/b' },
    ],
    sessions: [{ id: 'ses_abc123', createdAt: 0 }],
  })
  ;(h.client as any).listSessions = (dir: string) => Promise.resolve(
    dir === '/x/a' ? [{ id: 'ses_abc123', createdAt: 0 }] : [{ id: 'ses_abc456', createdAt: 0 }]
  )
  await runAdd({ command: 'add', id: 'ses_abc' }, h.deps)
  expect(h.errs[0]).toMatch(/matches 2 sessions/)
  expect(h.codes).toEqual([1])
  expect(h.saved).toEqual([])
})

test('add errors when the server is unreachable', async () => {
  const h = addHarness()
  h.deps.ensureServer = (() => Promise.resolve({ ok: false, server: {} })) as any
  await runAdd({ command: 'add', id: 'ses_abc1' }, h.deps)
  expect(h.errs).toEqual(['opencode server unreachable'])
  expect(h.codes).toEqual([1])
})

test('add rejects a degenerate id before contacting the server', async () => {
  const h = addHarness()
  await runAdd({ command: 'add', id: 'ses' }, h.deps)
  expect(h.errs[0]).toMatch(/too short/)
  expect(h.codes).toEqual([1])
  expect(h.deps.createClient).not.toHaveBeenCalled()
})

// #108: the parser accepts --backend for every command, but bg dispatches on opencode only — it
// must reject a non-opencode backend rather than silently running the prompt on opencode anyway.
test('bg rejects a non-opencode --backend and creates nothing', async () => {
  const h = bgHarness()
  await runBg({ command: 'bg', prompt: 'ship it', cwd: '/x', backend: 'claude' }, h.deps)
  expect(h.errs).toEqual(['--backend is not supported for bg (bg always dispatches via opencode; remove --backend to proceed)'])
  expect(h.codes).toEqual([1])
  expect(h.calls).toEqual([])
  expect(h.saved).toEqual([])
})

test('bg allows an explicit --backend opencode as a no-op', async () => {
  const h = bgHarness()
  await runBg({ command: 'bg', prompt: 'ship it', cwd: '/x', backend: 'opencode' }, h.deps)
  expect(h.codes).toEqual([])
  expect(h.calls[0][0]).toBe('createSession')
})

// #106: the TUI's persist takes a lockfile around its read-merge-write, but the CLI's one-shot
// edits are the other half of that race — an unlocked `bg`/`add` append is exactly what a
// concurrent TUI merge overwrites. Asserted by watching for the lockfile from inside the read:
// if the read-modify-write ran outside the lock, no lock exists while it runs.
const lockWatchingRoster = (rosterFile: string, roster: any = { groupBy: 'state', sessions: [], collapsed: [] }) => {
  const lockedDuringRead: boolean[] = []
  return {
    lockedDuringRead,
    loadRosterImpl: () => {
      lockedDuringRead.push(existsSync(`${rosterFile}.lock`))
      return structuredClone(roster)
    },
  }
}

test('#106: bg appends to the roster under the lock, and releases it after', async () => {
  const h = bgHarness()
  const rosterFile = join(mkdtempSync(join(tmpdir(), 'fleetview-roster-')), 'roster.json')
  const watcher = lockWatchingRoster(rosterFile)
  Object.assign(h.deps, { rosterFile, loadRosterImpl: watcher.loadRosterImpl })
  await runBg({ command: 'bg', prompt: 'ship it', cwd: '/link' }, h.deps)
  expect(watcher.lockedDuringRead).toEqual([true])
  expect(h.saved[0][1].sessions).toHaveLength(1)
  expect(existsSync(`${rosterFile}.lock`)).toBe(false) // released, or the next writer spins for nothing
})

test('#106: add checks membership and appends inside one lock hold', async () => {
  const h = addHarness()
  const rosterFile = join(mkdtempSync(join(tmpdir(), 'fleetview-roster-')), 'roster.json')
  const watcher = lockWatchingRoster(rosterFile)
  Object.assign(h.deps, { rosterFile, loadRosterImpl: watcher.loadRosterImpl })
  await runAdd({ command: 'add', id: 'ses_abc1' }, h.deps)
  expect(watcher.lockedDuringRead).toEqual([true])
  expect(h.out).toEqual(['added ses_abc123'])
  expect(existsSync(`${rosterFile}.lock`)).toBe(false)
})

// --- `fleetview server status` / `server stop` ---

const serverHarness = ({ healthy = true, pid = 4242, identity = { ok: true, command: 'opencode serve' }, kill }: any = {}) => {
  const out: any[] = []
  const errs: any[] = []
  const codes: any[] = []
  const killed: any[] = []
  // A list is how "healthy, then dead after the signal" is expressed; the last entry repeats.
  const health = Array.isArray(healthy) ? healthy : [healthy]
  let probe = 0
  const deps = {
    serverFile: SERVER_FILE,
    loadServerImpl: () => ({ host: '127.0.0.1', port: 4900, pid }),
    isServerHealthyImpl: () => Promise.resolve(health[Math.min(probe++, health.length - 1)]),
    identifyServer: vi.fn(() => identity),
    processKill: (p: any, sig: any) => {
      killed.push([p, sig])
      if (kill) kill()
    },
    pollMs: 1,
    log: (m: any) => out.push(m),
    error: (m: any) => errs.push(m),
    setExitCode: (c: any) => codes.push(c),
    env: {},
  }
  return { out, errs, codes, killed, deps }
}

// `server status`/`stop` adopt the saved password before probing, and probeServer presents it to
// any listener that answers 401 — so a rejection means a port squatter has now seen it. The burn
// rule used to live only in makeEnsureServer; without it here the credential stayed in server.json
// for every later run to leak again.
test('server status burns a saved password the port occupant rejected', async () => {
  const saved: any[] = []
  const env: any = {}
  const codes: any[] = []
  await runServer(
    { command: 'server', serverAction: 'status' },
    {
      serverFile: SERVER_FILE,
      loadServerImpl: () => ({ host: '127.0.0.1', port: 4900, pid: 4242, password: 'saved-secret' }),
      probeServerImpl: () => Promise.resolve('unauthorized'),
      saveServerImpl: (_file: any, server: any) => saved.push(server),
      log: () => {},
      error: () => {},
      setExitCode: (c: any) => codes.push(c),
      env,
    },
  )
  expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined() // nothing in this process may present it again
  expect(saved).toEqual([{ host: '127.0.0.1', port: 4900, pid: 4242 }]) // and the next run must not adopt it
  expect(codes).toEqual([1])
})

// #180: the same rule as ensureServer. Both passwords were presented to a listener that rejected
// them: the saved one is burned from server.json, and neither stays in this process's env. The
// user's own shell keeps theirs; fleetview just stops presenting it.
test('server status burns a saved password and drops a user-set one after a 401', async () => {
  const saved: any[] = []
  const env: any = { OPENCODE_SERVER_PASSWORD: 'users-own' }
  await runServer(
    { command: 'server', serverAction: 'status' },
    {
      serverFile: SERVER_FILE,
      loadServerImpl: () => ({ host: '127.0.0.1', port: 4900, pid: 4242, password: 'saved-secret' }),
      probeServerImpl: () => Promise.resolve('unauthorized'),
      saveServerImpl: (_file: any, server: any) => saved.push(server),
      log: () => {},
      error: () => {},
      setExitCode: () => {},
      env,
    },
  )
  expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
  expect(saved).toEqual([{ host: '127.0.0.1', port: 4900, pid: 4242 }])
})

test('server status prints host/port/pid/health and exits 0 while the server answers', async () => {
  const h = serverHarness({ healthy: true, pid: 4242 })
  await runServer({ command: 'server', serverAction: 'status' }, h.deps)
  expect(h.out).toEqual(['host     127.0.0.1', 'port     4900', 'pid      4242', 'healthy  yes'])
  expect(h.codes).toEqual([0])
})

// #255: on 2.x the roster uses opencode's background service while it runs, so status names it,
// without its password.
test('server status names opencode\'s background service when one runs', async () => {
  const h = serverHarness({ healthy: true, pid: 4242 })
  const service = { host: '127.0.0.1', port: 49374, pid: 5151, password: 'svc-pw', api: 2 as const }
  await runServer({ command: 'server', serverAction: 'status' }, { ...h.deps, opencodeService: () => service } as any)
  expect(h.out.at(-1)).toBe("service  http://127.0.0.1:49374 (opencode's background service, pid 5151; in use while it runs, `opencode service stop` stops it)")
  expect(h.out.join('\n')).not.toContain('svc-pw')
})

// #255: opencode 2.x reads OPENCODE_PASSWORD first. main() copies it to the name fleetview reads
// before building ensureServer, which is what keeps a password the user set off the 2.x service path
// ('ensureServer keeps its own server when the user set a password' in server-manager.test.ts).
test('main() aliases OPENCODE_PASSWORD to OPENCODE_SERVER_PASSWORD', async () => {
  vi.stubEnv('OPENCODE_PASSWORD', 'user-set')
  vi.stubEnv('OPENCODE_SERVER_PASSWORD', undefined)
  const argv = process.argv
  process.argv = [argv[0], 'fleetview', '--version']
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    await main()
    expect(process.env.OPENCODE_SERVER_PASSWORD).toBe('user-set')
  } finally {
    process.argv = argv
    log.mockRestore()
    vi.unstubAllEnvs()
  }
})

// Non-zero on a dead server is what makes `fleetview server status` usable from a shell script.
test('server status exits 1 when the server is not answering, and says so about an unknown pid', async () => {
  const h = serverHarness({ healthy: false, pid: null })
  await runServer({ command: 'server', serverAction: 'status' }, h.deps)
  expect(h.out).toEqual(['host     127.0.0.1', 'port     4900', 'pid      unknown', 'healthy  no'])
  expect(h.codes).toEqual([1])
})

test('server stop on a server that is not running says so and leaves the exit code alone', async () => {
  const h = serverHarness({ healthy: false, identity: { ok: false, reason: 'no such process' } })
  await runServer({ command: 'server', serverAction: 'stop' }, h.deps)
  expect(h.out).toEqual(['server is not running — nothing to stop'])
  expect(h.codes).toEqual([])
  expect(h.killed).toEqual([])
})

// #165: opencode 2.x serves its web app where fleetview probes, so fleetview's own server never reads
// as healthy. It is still running at the recorded pid, and `server stop` used to report "nothing to
// stop" and leave it for the user to find and kill by hand.
test('server stop kills a non-answering server whose recorded pid is still opencode serve, and waits on the pid', async () => {
  let alive = true
  const h = serverHarness({ healthy: false, kill: () => { alive = false } })
  h.deps.identifyServer.mockImplementation(() => (alive ? { ok: true, command: 'opencode serve' } : { ok: false, reason: 'no such process' }) as any)
  await runServer({ command: 'server', serverAction: 'stop' }, h.deps)
  expect(h.killed).toEqual([[4242, 'SIGTERM']])
  expect(h.out).toEqual(['stopped opencode server on :4900'])
  expect(h.codes).toEqual([0])
})

test('server stop does nothing for a non-answering server with no recorded pid', async () => {
  const h = serverHarness({ healthy: false, pid: null })
  await runServer({ command: 'server', serverAction: 'stop' }, h.deps)
  expect(h.out).toEqual(['server is not running — nothing to stop'])
  expect(h.killed).toEqual([])
})

test('server stop refuses a healthy server fleetview did not spawn, because there is no pid to signal', async () => {
  const h = serverHarness({ healthy: true, pid: null })
  await runServer({ command: 'server', serverAction: 'stop' }, h.deps)
  expect(h.errs[0]).toMatch(/pid is unknown/)
  expect(h.codes).toEqual([1])
  expect(h.killed).toEqual([])
})

// #73: the pid in server.json is a claim about the past. Signalling a recycled pid would kill an
// unrelated process, so anything that doesn't read as `opencode serve` is refused, not signalled.
test('server stop refuses a pid whose command line is not an opencode server, and names what it found', async () => {
  const h = serverHarness({ identity: { ok: false, reason: 'vim src/app.js' } })
  await runServer({ command: 'server', serverAction: 'stop' }, h.deps)
  expect(h.deps.identifyServer).toHaveBeenCalledWith(4242)
  expect(h.errs[0]).toContain('pid 4242 is not an opencode server (vim src/app.js)')
  expect(h.errs[0]).toContain('answering on :4900')
  expect(h.codes).toEqual([1])
  expect(h.killed).toEqual([])
})

test('server stop signals, waits for it to stop answering, and reports the port it stopped', async () => {
  const h = serverHarness({ healthy: [true, true, false] }) // healthy at the gate, once more in the poll, then gone
  await runServer({ command: 'server', serverAction: 'stop' }, h.deps)
  expect(h.killed).toEqual([[4242, 'SIGTERM']])
  expect(h.out).toEqual(['stopped opencode server on :4900'])
  expect(h.codes).toEqual([0])
})

// Reporting the signal as the deed would be a lie: SIGTERM is a request, and a server that ignores
// it is something the user has to deal with by hand.
test('a server still answering after the poll window is reported honestly and exits 1', async () => {
  const h = serverHarness({ healthy: true })
  await runServer({ command: 'server', serverAction: 'stop' }, h.deps)
  expect(h.out).toEqual(['signalled, but the server is still answering — check it manually'])
  expect(h.codes).toEqual([1])
})

test('a kill that throws (pid gone between the check and the signal) is reported, not thrown', async () => {
  const h = serverHarness({ kill: () => { throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' }) } })
  await runServer({ command: 'server', serverAction: 'stop' }, h.deps)
  expect(h.errs).toEqual(["couldn't signal pid 4242: ESRCH"])
  expect(h.codes).toEqual([1])
})

// H1: the probe authenticates through authHeader(), which reads the env var and nothing else. A
// password fleetview generated lives in server.json and never in a fresh shell's env, so without the
// adoption `server status` calls fleetview's own server dead and `server stop` no-ops.
const passwordedHarness = (env: NodeJS.ProcessEnv = {}) => {
  const out: any[] = []
  const errs: any[] = []
  const killed: any[] = []
  const codes: any[] = []
  let running = true
  const deps = {
    serverFile: SERVER_FILE,
    loadServerImpl: () => ({ host: '127.0.0.1', port: 4900, pid: 4242, password: 'from-server-json' }),
    // Stands in for the real probe: 401 (read as unhealthy) unless the request carries the password.
    isServerHealthyImpl: () => Promise.resolve(running && env.OPENCODE_SERVER_PASSWORD === 'from-server-json'),
    probeServerImpl: (): Promise<'healthy' | 'unauthorized' | 'unreachable'> =>
      Promise.resolve(!running ? 'unreachable' : env.OPENCODE_SERVER_PASSWORD === 'from-server-json' ? 'healthy' : 'unauthorized'),
    identifyServer: () => ({ ok: true, command: 'opencode serve' }),
    processKill: (p: any, sig: any) => {
      killed.push([p, sig])
      running = false
    },
    pollMs: 1,
    log: (m: any) => out.push(m),
    error: (m: any) => errs.push(m),
    setExitCode: (c: any) => codes.push(c),
    env,
  }
  return { out, errs, killed, codes, env, deps }
}

test('server status adopts the password out of server.json, so fleetview\'s own server reads as healthy', async () => {
  const h = passwordedHarness()
  await runServer({ command: 'server', serverAction: 'status' }, h.deps)
  expect(h.out).toContain('healthy  yes')
})

test('server stop reaches the kill on a password-protected server fleetview spawned', async () => {
  const h = passwordedHarness()
  await runServer({ command: 'server', serverAction: 'stop' }, h.deps)
  expect(h.killed).toEqual([[4242, 'SIGTERM']])
  expect(h.out).toEqual(['stopped opencode server on :4900'])
})

// M4's retry, which makeEnsureServer has: a user who exported their own password over a server
// fleetview spawned with a generated one was told "not running" by the very command fleetview's
// own warning sends them to.
test('server stop reaches the kill when the user\'s OPENCODE_SERVER_PASSWORD differs from the saved one', async () => {
  const h = passwordedHarness({ OPENCODE_SERVER_PASSWORD: 'set-by-user' })
  await runServer({ command: 'server', serverAction: 'stop' }, h.deps)
  expect(h.killed).toEqual([[4242, 'SIGTERM']])
  expect(h.out).toEqual(['stopped opencode server on :4900'])
})

test('server status reads fleetview\'s own server as healthy under a different user password', async () => {
  const h = passwordedHarness({ OPENCODE_SERVER_PASSWORD: 'set-by-user' })
  await runServer({ command: 'server', serverAction: 'status' }, h.deps)
  expect(h.out).toContain('healthy  yes')
  expect(h.codes).toEqual([0])
})

// The saved password did not open this listener either, so the user's own value goes back.
test('a retry under the saved password that fails burns it and presents neither password again', async () => {
  const h = passwordedHarness({ OPENCODE_SERVER_PASSWORD: 'set-by-user' })
  h.deps.probeServerImpl = () => Promise.resolve('unauthorized' as const)
  const saved: any[] = []
  ;(h.deps as any).saveServerImpl = (file: any, s: any) => saved.push([file, s])
  await runServer({ command: 'server', serverAction: 'status' }, h.deps)
  expect(h.out).toContain('healthy  no')
  expect(h.env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
  // That listener has now seen the saved password and rejected it, so it is burned exactly as the
  // adopted path burns it; otherwise every later `server` run would present it again.
  expect(saved).toEqual([[SERVER_FILE, { host: '127.0.0.1', port: 4900, pid: 4242 }]])
})

// `server` is the one command that must never spawn: `status` answers about the world as it is.
// Driven through the real binary because the thing being asserted is main()'s wiring — runServer
// takes no ensureServer, so no unit-level fake could prove main() doesn't hand it one.
test('server status never spawns an opencode server, even when nothing is running', async () => {
  // Hold the port for the whole test with a listener that is not an opencode server (it resets
  // every connection), instead of closing a probe and hoping nothing else grabs the freed port
  // before the CLI looks at it. The CLI runs async below so this process can keep resetting.
  const squatter = createServer((socket) => socket.destroy())
  const port = await new Promise((resolve) => {
    squatter.listen(0, '127.0.0.1', () => resolve((squatter.address() as any).port))
  })
  const configDir = mkdtempSync(join(tmpdir(), 'fleetview-config-'))
  writeFileSync(join(configDir, 'server.json'), JSON.stringify({ host: '127.0.0.1', port, pid: null }))
  // A fake `opencode` earlier on PATH than the real one, which records the fact it was run at all.
  const binDir = mkdtempSync(join(tmpdir(), 'fleetview-bin-'))
  const marker = join(binDir, 'spawned')
  writeFileSync(join(binDir, 'opencode'), `#!/bin/sh\necho "$@" >> "${marker}"\n`, { mode: 0o755 })
  let status = 0
  let stdout = ''
  try {
    stdout = (
      await execFileAsync('node', [resolvePath(import.meta.dirname, '../src/cli.ts'), 'server', 'status'], {
        env: { ...process.env, FLEETVIEW_CONFIG_DIR: configDir, PATH: `${binDir}:${process.env.PATH}` },
      })
    ).stdout
  } catch (e: any) {
    status = e.code
    stdout = e.stdout
  } finally {
    squatter.close()
  }
  expect(status).toBe(1) // no opencode server on that port
  expect(stdout).toContain(`port     ${port}`)
  expect(stdout).toContain('healthy  no')
  expect(existsSync(marker)).toBe(false)
})

// --- id resolution across projects ---

const projectsFor = (...worktrees: any[]) => worktrees.map((worktree) => ({ worktree }))

test('an id prefix matching sessions in two projects returns both, so the caller can refuse', async () => {
  const client = {
    listSessions: vi.fn((dir) =>
      Promise.resolve(dir === '/x/alpha' ? [{ id: 'ses_abc1' }] : [{ id: 'ses_abc2' }, { id: 'ses_zzz' }]),
    ),
  }
  const matches = await matchSessions(client, projectsFor('/x/alpha', '/x/beta'), 'ses_abc')
  expect(matches).toEqual([
    { session: { id: 'ses_abc1' }, worktree: '/x/alpha' },
    { session: { id: 'ses_abc2' }, worktree: '/x/beta' },
  ])
})

// The projects are independent HTTP calls against one server, and `ls`/`attach` are things people
// wait on — serially this cost the sum of every project's round trip.
test('projects are listed concurrently, and one that fails does not sink the others', async () => {
  let inFlight = 0
  let peak = 0
  const client = {
    listSessions: vi.fn((dir) => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      return new Promise((resolve, reject) =>
        setTimeout(() => {
          inFlight -= 1
          dir === '/x/beta' ? reject(new Error('offline')) : resolve([{ id: 'ses_abc1' }])
        }, 5),
      )
    }),
  }
  const matches = await matchSessions(client, projectsFor('/x/alpha', '/x/beta'), 'ses_')
  expect(peak).toBe(2)
  expect(matches).toEqual([{ session: { id: 'ses_abc1' }, worktree: '/x/alpha' }])
})

// A whole id is never ambiguous, even when it happens to also prefix a longer one.
test('an exact id wins over the longer id it prefixes', async () => {
  const client = { listSessions: vi.fn(() => Promise.resolve([{ id: 'ses_abc' }, { id: 'ses_abcdef' }])) }
  expect(await matchSessions(client, projectsFor('/x/alpha'), 'ses_abc')).toEqual([
    { session: { id: 'ses_abc' }, worktree: '/x/alpha' },
  ])
})

// #33: prefix matching is what makes a degenerate id match everything — '' is a prefix of every
// session, and every id starts 'ses_', so a one-character typo listed the whole server back.
test('#33: an empty or whitespace id matches nothing rather than every session', async () => {
  const client = { listSessions: vi.fn(() => Promise.resolve([{ id: 'ses_abc1' }, { id: 'ses_zzz2' }])) }
  expect(await matchSessions(client, projectsFor('/x/alpha'), '')).toEqual([])
  expect(await matchSessions(client, projectsFor('/x/alpha'), '   ')).toEqual([])
  expect(client.listSessions).not.toHaveBeenCalled() // rejected before the server is asked anything
})

// #182: whatever matchSessions returns is printed by its callers (sent to, removed, the ambiguous
// listing), so a server-supplied id or worktree carrying control bytes never comes out of it.
test('matchSessions drops ids that fail SESSION_ID_RE and worktrees with control bytes', async () => {
  const client = {
    listSessions: vi.fn((dir) =>
      Promise.resolve(dir === '/x/alpha' ? [{ id: 'ses_abc\x1b]52;c;aGk=\x07' }, { id: 'ses_abc1' }] : [{ id: 'ses_abc2' }]),
    ),
  }
  expect(await matchSessions(client, projectsFor('/x/alpha', '/x/\nbeta'), 'ses_abc')).toEqual([{ session: { id: 'ses_abc1' }, worktree: '/x/alpha' }])
  expect(client.listSessions).toHaveBeenCalledTimes(1)
})

test('#33: an id too short to resolve matches nothing', async () => {
  const client = { listSessions: vi.fn(() => Promise.resolve([{ id: 'ses_abc1' }, { id: 'ses_zzz2' }])) }
  expect(await matchSessions(client, projectsFor('/x/alpha'), 's')).toEqual([])
  expect(await matchSessions(client, projectsFor('/x/alpha'), 'ses')).toEqual([])
})

test('#33: a usable prefix still matches, and a whole id still resolves exactly', async () => {
  const client = { listSessions: vi.fn(() => Promise.resolve([{ id: 'ses_abc1' }, { id: 'ses_zzz2' }])) }
  expect(await matchSessions(client, projectsFor('/x/alpha'), 'ses_abc')).toEqual([
    { session: { id: 'ses_abc1' }, worktree: '/x/alpha' },
  ])
  expect(await matchSessions(client, projectsFor('/x/alpha'), 'ses_abc1')).toEqual([
    { session: { id: 'ses_abc1' }, worktree: '/x/alpha' },
  ])
})

// A private dir per test: persistSeen locks next to the file it writes.
const seenFile = () => join(mkdtempSync(join(tmpdir(), 'fleetview-seen-')), 'seen.json')

test('persistSeen merges onto a fresh read of seen.json, never overwrites wholesale', () => {
  // projectB's session is absent from this snapshot (e.g. its listSessions failed this run,
  // so the store never learned about it) — the persisted file must still keep it.
  const seen = { '/repo/b:sX': { updated: 5, hasRun: true } }
  const saved: any[] = []
  const saveSeen = (file: any, map: any) => saved.push([file, map])
  const persistSeen = makePersistSeen({ loadSeen: () => seen, saveSeen, seenFile: seenFile() })
  persistSeen({ '/repo/a:s1': { updated: 10, hasRun: false } })
  expect(saved).toEqual([[
    expect.stringMatching(/seen\.json$/),
    { '/repo/b:sX': { updated: 5, hasRun: true }, '/repo/a:s1': { updated: 10, hasRun: false } },
  ]])
})

// Two running instances share seen.json. Each used to merge onto the map it read at mount, so the
// second writer put its stale entry over the first one's newer watermark and dropped the keys only
// the first one had. Real files, real loadSeen: the merge base is the file as it is at write time.
test('persistSeen from two instances keeps the other one\'s newer and unknown entries', () => {
  const file = seenFile()
  saveSeen(file, { '/x:s1': { updated: 1, hasRun: false } })
  const a = makePersistSeen({ saveSeen, seenFile: file })
  const b = makePersistSeen({ saveSeen, seenFile: file })
  a({ '/x:s1': { updated: 9, hasRun: true }, '/y:sA': { updated: 5, hasRun: true } })
  b({ '/x:s1': { updated: 1, hasRun: false }, '/z:sB': { updated: 3, hasRun: false } }) // b's s1 is stale
  expect(loadSeen(file)).toEqual({
    '/x:s1': { updated: 9, hasRun: true },
    '/y:sA': { updated: 5, hasRun: true },
    '/z:sB': { updated: 3, hasRun: false },
  })
})

// seen.json is disposable and its save runs on the render thread: a lock another instance holds is
// skipped, never waited out (a crashed holder's lock takes seconds to go stale).
test('persistSeen skips the save instead of waiting while another instance holds the lock', () => {
  const file = seenFile()
  saveSeen(file, { '/x:s1': { updated: 1, hasRun: false } })
  writeFileSync(`${file}.lock`, '') // a live holder: fresh mtime
  const sleep = vi.spyOn(Atomics, 'wait')
  try {
    // false: App keys its identical-payload skip on this, so a skipped save is retried (#315).
    expect(makePersistSeen({ saveSeen, seenFile: file })({ '/x:s1': { updated: 9, hasRun: true } })).toBe(false)
    expect(sleep).not.toHaveBeenCalled()
  } finally {
    sleep.mockRestore()
  }
  expect(loadSeen(file)).toEqual({ '/x:s1': { updated: 1, hasRun: false } })
  expect(existsSync(`${file}.lock`)).toBe(true) // the holder's lock is not ours to remove
})

test('persistSeen breaks a stale lock, saves, and leaves no lock behind', () => {
  const file = seenFile()
  writeFileSync(`${file}.lock`, '')
  const old = (Date.now() - 60_000) / 1000
  utimesSync(`${file}.lock`, old, old)
  expect(makePersistSeen({ saveSeen, seenFile: file })({ '/x:s1': { updated: 9, hasRun: true } })).toBe(true)
  expect(loadSeen(file)).toEqual({ '/x:s1': { updated: 9, hasRun: true } })
  expect(existsSync(`${file}.lock`)).toBe(false)
})

test('persistSeen lets an equal-or-newer snapshot entry win over the file', () => {
  const file = seenFile()
  saveSeen(file, { '/x:s1': { updated: 4, hasRun: true } })
  makePersistSeen({ saveSeen, seenFile: file })({ '/x:s1': { updated: 4, hasRun: false } })
  expect(loadSeen(file)).toEqual({ '/x:s1': { updated: 4, hasRun: false } })
})

// #354: backends share directories. An opencode-only roster dropped every claude and copilot entry there.
test('persistSeen prunes a key only when the backend that owns it listed the project', () => {
  const file = seenFile()
  const entry = (origin?: string) => ({ updated: 1, hasRun: true, ...(origin ? { origin } : {}) })
  const all = { '/r:ses_1': entry(), '/r:c1': entry('claude'), '/r:p1': entry('copilot') }
  const persistSeen = makePersistSeen({ saveSeen, seenFile: file })
  saveSeen(file, all)
  persistSeen({}, ['/r']) // opencode's listing
  expect(Object.keys(loadSeen(file))).toEqual(['/r:c1', '/r:p1'])
  saveSeen(file, all)
  persistSeen({}, ['claude:/r'])
  expect(Object.keys(loadSeen(file))).toEqual(['/r:ses_1', '/r:p1'])
})

test('persistSeen drops a damaged entry instead of failing on it at every save', () => {
  const file = seenFile()
  writeFileSync(file, JSON.stringify({ '/r:bad': null, '/r:worse': 'x', '/r:s1': { updated: 1, hasRun: true } }))
  makePersistSeen({ saveSeen, seenFile: file })({ '/r:s2': { updated: 2, hasRun: true } }, ['/other'])
  expect(Object.keys(loadSeen(file))).toEqual(['/r:s1', '/r:s2'])
})

// An older fleetview rewrites entries without `origin`; losing it would hand them to opencode's pruning.
test('persistSeen keeps an origin that only one side of the merge knows', () => {
  const file = seenFile()
  saveSeen(file, { '/r:a': { updated: 1, hasRun: true, origin: 'claude' }, '/r:b': { updated: 9, hasRun: true } })
  makePersistSeen({ saveSeen, seenFile: file })({ '/r:a': { updated: 5, hasRun: true }, '/r:b': { updated: 5, hasRun: false, origin: 'copilot' } })
  expect(loadSeen(file)).toEqual({ '/r:a': { updated: 5, hasRun: true, origin: 'claude' }, '/r:b': { updated: 9, hasRun: true, origin: 'copilot' } })
})

test('persistSeen prunes keys for projects that listed this run but no longer have the key', () => {
  const seen = { '/repo/a:sOld': { updated: 1, hasRun: true }, '/repo/b:sB': { updated: 2, hasRun: true } }
  const saved: any[] = []
  const saveSeen = (file: any, map: any) => saved.push([file, map])
  const persistSeen = makePersistSeen({ loadSeen: () => seen, saveSeen, seenFile: seenFile() })
  persistSeen({ '/repo/a:sNew': { updated: 10, hasRun: false } }, ['/repo/a'])
  expect(saved).toEqual([[
    expect.stringMatching(/seen\.json$/),
    { '/repo/a:sNew': { updated: 10, hasRun: false }, '/repo/b:sB': { updated: 2, hasRun: true } },
  ]])
})

test('port bind-fails on the configured port → falls back to the next free port, saves it, returns it as ok:true (F3, Important 1)', async () => {
  const spawnCalls: any[] = []
  const saved: any[] = []
  const deps = {
    isServerHealthy: (s: any) => Promise.resolve(s.port !== 4900), // 4900 never comes up; anything else does
    spawnServer: (s: any) => { spawnCalls.push(s.port); return 555 },
    saveServer: (file: any, s: any) => saved.push([file, s]),
    serverFile: SERVER_FILE,
    env: {} as NodeJS.ProcessEnv,
    pollMs: 1,
    spawnSyncImpl: () => ({}),
  }
  const result = await makeEnsureServer(deps as any)(server)
  // No password in the environment, so the spawn mints one and the fallback record carries it.
  const password = deps.env.OPENCODE_SERVER_PASSWORD
  expect(password).toMatch(/^[0-9a-f-]{36}$/)
  expect(result).toEqual({ ok: true, server: { host: '127.0.0.1', port: 4901, pid: 555, password } })
  expect(spawnCalls).toEqual([4900, 4901])
  expect(saved.at(-1)).toEqual([SERVER_FILE, { host: '127.0.0.1', port: 4901, pid: 555, password }])
})

test('port fallback exhausted (all 10 candidates unhealthy) → {ok:false, reason}', async () => {
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    spawnServer: () => 555,
    saveServer: () => {},
    serverFile: SERVER_FILE,
    env: {},
    pollMs: 1,
    spawnSyncImpl: () => ({}),
  }
  expect(await makeEnsureServer(deps as any)(server)).toEqual({ ok: false, server, reason: 'server did not become healthy' })
})

// #354: the next pass starts from the record, so the last candidate's port must not stay in it.
test.each([
  ['a generated password goes with the failed pass', server, 'unreachable', { ...server, pid: null }],
  ['a saved password nothing saw stays', { ...server, pid: 42, password: 'saved' }, 'unreachable', { ...server, pid: 42, password: 'saved' }],
  ['a saved password a listener rejected stays burned', { ...server, pid: 42, password: 'saved' }, 'unauthorized', { ...server, pid: null }],
])('a failed recovery keeps the recorded port: %s', async (_name, record, state, expected) => {
  const saved: any[] = []
  const deps = {
    isServerHealthy: () => Promise.resolve(false),
    probeServer: (s: any) => Promise.resolve(s.port === 4900 ? state : 'unreachable'),
    spawnServer: () => 555,
    processKill: () => {},
    saveServer: (_file: any, s: any) => saved.push(s),
    serverFile: SERVER_FILE,
    env: {},
    pollMs: 1,
    warn: () => {},
    spawnSyncImpl: () => ({}),
  }
  expect((await makeEnsureServer(deps as any)(record as any)).ok).toBe(false)
  expect(saved.at(-1)).toEqual(expected)
})

test('persistSeen drops v1 repoId keys (never start with "/") unconditionally (F8)', () => {
  const seen = {
    'sandbox-28e7e3:s1': { updated: 1, hasRun: true }, // v1 key — never seeded in v2, prune outright
    '/x:s2': { updated: 2, hasRun: true }, // v2 key — abs worktree path, keep per normal rules
  }
  const saved: any[] = []
  const saveSeen = (file: any, map: any) => saved.push([file, map])
  const persistSeen = makePersistSeen({ loadSeen: () => seen, saveSeen, seenFile: seenFile() })
  persistSeen({})
  expect(saved).toEqual([[expect.stringMatching(/seen\.json$/), { '/x:s2': { updated: 2, hasRun: true } }]])
})

test('persistSeen extracts projectKey via lastIndexOf, so a colon-bearing worktree still prunes correctly (Minor 4)', () => {
  // worktree itself contains ':' — session ids never do, so the split must use the LAST colon.
  const seen = { '/repo:staging:sOld': { updated: 1, hasRun: true } }
  const saved: any[] = []
  const saveSeen = (file: any, map: any) => saved.push([file, map])
  const persistSeen = makePersistSeen({ loadSeen: () => seen, saveSeen, seenFile: seenFile() })
  persistSeen({}, ['/repo:staging']) // project listed fresh this run, key vanished → prune
  expect(saved).toEqual([[expect.stringMatching(/seen\.json$/), {}]])
})

test('--version prints the package.json version, not a hardcoded literal', () => {
  const pkg = JSON.parse(readFileSync(resolvePath(import.meta.dirname, '../package.json'), 'utf8'))
  const configDir = mkdtempSync(join(tmpdir(), 'fleetview-config-'))
  const out = execFileSync('node', [resolvePath(import.meta.dirname, '../src/cli.ts'), '--version'], {
    env: { ...process.env, FLEETVIEW_CONFIG_DIR: configDir },
  })
  expect(out.toString().trim()).toBe(pkg.version)
})

test('--help prints the usage and exits 0, without touching the roster', () => {
  const configDir = mkdtempSync(join(tmpdir(), 'fleetview-config-'))
  const out = execFileSync('node', [resolvePath(import.meta.dirname, '../src/cli.ts'), '--help'], {
    env: { ...process.env, FLEETVIEW_CONFIG_DIR: configDir },
  })
  expect(out.toString()).toContain('fleetview --cwd <path>')
  expect(out.toString()).toContain('fleetview attach <id>')
})

// An unknown command has to fail loudly: it used to print a friendly line and exit 0, which meant a
// typo in a script looked like success.
test('an unrecognised command explains itself and exits non-zero', () => {
  const configDir = mkdtempSync(join(tmpdir(), 'fleetview-config-'))
  let status = 0
  let stderr = ''
  try {
    execFileSync('node', [resolvePath(import.meta.dirname, '../src/cli.ts'), 'frobnicate'], {
      env: { ...process.env, FLEETVIEW_CONFIG_DIR: configDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (e: any) {
    status = e.status
    stderr = e.stderr.toString()
  }
  expect(status).toBe(1)
  expect(stderr).toContain('unknown command: frobnicate')
})

test('runs through a symlink to the binary (npm link scenario)', () => {
  // node realpaths the ESM main module for import.meta.url but leaves argv[1] as the
  // symlink path — the main-guard must still fire here, or `fleetview` never runs under `npm link`.
  const configDir = mkdtempSync(join(tmpdir(), 'fleetview-config-'))
  const linkDir = mkdtempSync(join(tmpdir(), 'fleetview-link-'))
  const link = join(linkDir, 'fleetview-link.ts')
  symlinkSync(resolvePath(import.meta.dirname, '../src/cli.ts'), link)
  const out = execFileSync('node', [link, '--help'], {
    env: { ...process.env, FLEETVIEW_CONFIG_DIR: configDir },
  })
  expect(out.toString()).toContain('fleetview: one roster for opencode, claude and copilot sessions')
})

// --- ^g: the $EDITOR handover (drives a real editor subprocess) ---

const withEditor = async (script: any, fn: any) => {
  const file = join(tmpdir(), `fleetview-fake-editor-${process.pid}.sh`)
  writeFileSync(file, script, { mode: 0o755 })
  const saved = { EDITOR: process.env.EDITOR, VISUAL: process.env.VISUAL }
  delete process.env.VISUAL
  process.env.EDITOR = file
  try {
    return await fn()
  } finally {
    process.env.EDITOR = saved.EDITOR
    process.env.VISUAL = saved.VISUAL
    if (saved.EDITOR === undefined) delete process.env.EDITOR
    if (saved.VISUAL === undefined) delete process.env.VISUAL
    rmSync(file, { force: true })
  }
}

const fakeGate = () => ({ closed: 0, opened: 0, preludes: [] as (string | undefined)[], writes: [] as string[], close() { this.closed++ }, open(prelude?: string) { this.opened++; this.preludes.push(prelude) }, write(chunk: string) { this.writes.push(chunk) } })

test('editPrompt returns what the editor wrote, and hands the terminal back', async () => {
  const gate = fakeGate()
  const cleared = vi.fn()
  const result = await withEditor('#!/bin/sh\nprintf "edited by the editor" > "$1"\n', () =>
    editPrompt('rough draft', gate, { clear: cleared }),
  )
  expect(result).toBe('edited by the editor')
  // the render gate must close for the editor and reopen after, or the two draw over each other
  expect([gate.closed, gate.opened]).toEqual([1, 1])
  expect(cleared).toHaveBeenCalled() // drops the frame Ink thinks is still on screen
  // …and the screen is wiped through the gate, or Ink's next frame paints relative to wherever the
  // editor left the cursor and the editor's leftovers stay up around it (#5).
  // The input-mode resets ride along for the same reason: a child that owned the terminal may have
  // left focus reporting or bracketed paste on (#20). They go in as the gate's open() prelude, so
  // the gate re-sends its own modes (the kitty keys flag the reset pops) after them.
  expect(gate.preludes).toEqual(['\x1b[?2004l\x1b[?1004l\x1b[?1l\x1b[>4;0m\x1b[<u'])
  expect(gate.writes).toEqual(['\x1b[2J\x1b[3J\x1b[H'])
})

test('editPrompt passes the current prompt in, and strips the trailing newline editors add', async () => {
  const result = await withEditor('#!/bin/sh\nsed "s/$/ extended/" "$1" > "$1.tmp" && mv "$1.tmp" "$1"\n', () =>
    editPrompt('draft', fakeGate(), null),
  )
  expect(result).toBe('draft extended')
})

// Losing a half-written prompt because $EDITOR is unset or broken would be a poor trade, so both
// resolve to undefined and App leaves the input alone.
test('no editor configured leaves the prompt alone', async () => {
  const saved = { EDITOR: process.env.EDITOR, VISUAL: process.env.VISUAL }
  delete process.env.EDITOR
  delete process.env.VISUAL
  try {
    expect(await editPrompt('draft', fakeGate(), null)).toBe(undefined)
  } finally {
    if (saved.EDITOR !== undefined) process.env.EDITOR = saved.EDITOR
    if (saved.VISUAL !== undefined) process.env.VISUAL = saved.VISUAL
  }
})

test('an editor that fails leaves the prompt alone, and still hands the terminal back', async () => {
  const gate = fakeGate()
  const result = await withEditor('#!/bin/sh\nexit 1\n', () => editPrompt('draft', gate, null))
  expect(result).toBe(undefined)
  expect([gate.closed, gate.opened]).toEqual([1, 1])
})

test('editPrompt uses a private mkdtemp dir, not a predictable /tmp path, and removes it', async () => {
  // Records the path the editor is handed so we can prove it is not the old guessable
  // /tmp/fleetview-prompt-<pid>.txt (pre-createable as a symlink) and that the dir is cleaned up.
  const record = join(tmpdir(), `fleetview-editor-path-${process.pid}.txt`)
  await withEditor(`#!/bin/sh\nprintf "%s" "$1" > "${record}"\n`, () => editPrompt('x', fakeGate(), null))
  const seen = readFileSync(record, 'utf8')
  rmSync(record, { force: true })
  expect(seen).not.toBe(join(tmpdir(), `fleetview-prompt-${process.pid}.txt`))
  expect(seen).toMatch(/fleetview-[^/\\]+[/\\]prompt\.txt$/)
  expect(existsSync(seen)).toBe(false) // temp dir removed after editing
})

// --- #54: `ls`/`--json` and a blocked session ---

// The listing built the store from sessions + statuses only, so both of derive's `waiting` paths
// were unreachable by construction: a session blocked on a permission printed `working` with no
// `waitingFor`, contradicting the parity with `claude agents --json` the README documents.
function lsDeps(clientOverrides: any = {}) {
  const client = {
    listProjects: vi.fn(() => Promise.resolve([{ id: 'a-1', worktree: '/x/alpha', vcs: 'git', time: { created: 1, updated: 1 } }])),
    listSessions: vi.fn(() => Promise.resolve([{ id: 's1', title: 'fix tests', directory: '/x/alpha', time: { created: 1, updated: 2000 } }])),
    sessionStatus: vi.fn(() => Promise.resolve({ s1: { type: 'busy' } })),
    listPermissions: vi.fn(() => Promise.resolve([{ id: 'p1', sessionID: 's1', permission: 'bash' }])),
    listQuestions: vi.fn(() => Promise.resolve([])),
    ...clientOverrides,
  }
  const printed: string[] = []
  const opts = {
    createClient: () => client,
    loadSeenImpl: () => ({}),
    seenFile: () => '/tmp/does-not-exist-seen.json',
    loadRosterImpl: () => ({ sessions: [] }),
    rosterFile: () => '/tmp/does-not-exist-roster.json',
    log: (line: string) => printed.push(line),
    error: (line: string) => printed.push(line),
    setExitCode: vi.fn(),
  }
  const ensureServer = vi.fn(() => Promise.resolve({ ok: true, server }))
  return { client, printed, opts, ensureServer }
}

test('ls seeds pending permissions, so a blocked session reports blocked with waitingFor', async () => {
  const { client, printed, opts, ensureServer } = lsDeps()
  await listSessions({ command: 'ls', json: true } as any, ensureServer, SERVER_FILE, opts)
  expect(client.listPermissions).toHaveBeenCalledWith('/x/alpha')
  expect(client.listQuestions).toHaveBeenCalledWith('/x/alpha')
  const rows = JSON.parse(printed.join('\n'))
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ id: 's1', state: 'blocked', waitingFor: 'permission prompt' })
  expect(rows[0].waitingSince).toBeGreaterThan(0)
})

// #253: the id `answer --request` takes comes from here.
test('ls --json names the oldest pending permission by id and label', async () => {
  const { printed, opts, ensureServer } = lsDeps({
    listPermissions: vi.fn(() => Promise.resolve([{ id: 'p1', sessionID: 's1', permission: 'bash', patterns: ['git push'] }])),
  })
  await listSessions({ command: 'ls', json: true } as any, ensureServer, SERVER_FILE, opts)
  expect(JSON.parse(printed.join('\n'))[0]).toMatchObject({ id: 's1', permissionId: 'p1', permissionLabel: 'bash git push' })
})

// A pending question is the other `waiting` path, and it reports a different reason.
test('ls seeds pending questions too, and reports input needed', async () => {
  const { printed, opts, ensureServer } = lsDeps({
    listPermissions: vi.fn(() => Promise.resolve([])),
    listQuestions: vi.fn(() =>
      Promise.resolve([{ id: 'q1', sessionID: 's1', questions: [{ question: 'merge?', header: 'merge', options: [] }] }]),
    ),
  })
  await listSessions({ command: 'ls', json: true } as any, ensureServer, SERVER_FILE, opts)
  expect(JSON.parse(printed.join('\n'))[0]).toMatchObject({ id: 's1', state: 'blocked', waitingFor: 'input needed' })
})

// Each seed GET fails independently: a project whose pending reads fail degrades to the previous
// behaviour rather than sinking the listing.
// #45: `ls` builds a fresh store per invocation, so a failed session — whose error only ever lived
// in the process that saw the live frame — printed as `done` while the running TUI showed it red
// with the APIError snippet. The persisted error is now read off the same seen.json watermark file
// `hasRun` and the stop flag come from, so the two agree.
test('#45: ls reports a previously-errored session as failed, not done', async () => {
  const { printed, opts, ensureServer } = lsDeps({
    sessionStatus: vi.fn(() => Promise.resolve({})),
    listPermissions: vi.fn(() => Promise.resolve([])),
  })
  opts.loadSeenImpl = () => ({
    '/x/alpha:s1': { updated: 2000, hasRun: true, stopped: false, error: 'APIError: No endpoints found that support tool use' },
  })
  await listSessions({ command: 'ls', json: true, all: true } as any, ensureServer, SERVER_FILE, opts)
  const rows = JSON.parse(printed.join('\n'))
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ id: 's1', state: 'failed' })
})

// #225: the listing side of the same gap — `ls --all` lists a roster member's directory even when no
// opencode project names it.
test('#225: ls --all lists a roster session in a directory no opencode project names', async () => {
  const { client, printed, opts, ensureServer } = lsDeps({
    listSessions: vi.fn((dir: string) =>
      Promise.resolve(dir === '/x/unborn' ? [{ id: 'ses_glob1', title: 'in global', directory: dir, time: { created: 1, updated: 3000 } }] : []),
    ),
    sessionStatus: vi.fn(() => Promise.resolve({})),
    listPermissions: vi.fn(() => Promise.resolve([])),
  })
  opts.loadRosterImpl = () => ({ sessions: [{ worktree: '/x/unborn', id: 'ses_glob1' }] }) as any
  await listSessions({ command: 'ls', json: true, all: true } as any, ensureServer, SERVER_FILE, opts)
  expect(client.listSessions).toHaveBeenCalledWith('/x/unborn')
  expect(JSON.parse(printed.join('\n')).map((r: any) => r.id)).toEqual(['ses_glob1'])
})

// #107: `ls`/`--json` compared the raw `--cwd` against opencode's absolute project paths, while the
// roster resolves it — so `ls --cwd <relative>` scoped against a string that matched nothing. It is
// resolved once now, the same as the roster path.
test('#107: ls --cwd resolves a relative path so it matches the roster', async () => {
  const under = join(process.cwd(), 'sub-project')
  const client = {
    listProjects: vi.fn(() => Promise.resolve([{ id: 'a-1', worktree: under, vcs: 'git', time: { created: 1, updated: 1 } }])),
    listSessions: vi.fn(() => Promise.resolve([{ id: 's1', title: 't', directory: under, time: { created: 1, updated: 2000 } }])),
    sessionStatus: vi.fn(() => Promise.resolve({ s1: { type: 'busy' } })),
    listPermissions: vi.fn(() => Promise.resolve([])),
    listQuestions: vi.fn(() => Promise.resolve([])),
  }
  const printed: string[] = []
  const opts = {
    createClient: () => client,
    loadSeenImpl: () => ({}),
    seenFile: () => '/tmp/does-not-exist-seen.json',
    loadRosterImpl: () => ({ sessions: [] }),
    rosterFile: () => '/tmp/does-not-exist-roster.json',
    log: (line: string) => printed.push(line),
    error: (line: string) => printed.push(line),
    setExitCode: vi.fn(),
  }
  const ensureServer = vi.fn(() => Promise.resolve({ ok: true, server }))
  await listSessions({ command: 'ls', json: true, cwd: 'sub-project' } as any, ensureServer, SERVER_FILE, opts as any)
  const rows = JSON.parse(printed.join('\n'))
  expect(rows).toHaveLength(1)
  expect(rows[0].id).toBe('s1')
})

test('a failing pending read leaves the rest of the listing intact', async () => {
  const { printed, opts, ensureServer } = lsDeps({
    listPermissions: vi.fn(() => Promise.reject(new Error('down'))),
    listQuestions: vi.fn(() => Promise.reject(new Error('down'))),
  })
  await listSessions({ command: 'ls', json: true } as any, ensureServer, SERVER_FILE, opts)
  const rows = JSON.parse(printed.join('\n'))
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ id: 's1', state: 'working' })
  expect(rows[0].waitingFor).toBe(undefined)
})

// --- `fleetview answer`: peek's y/a/d and option picks, from the shell (#113.1) ---

const answerHarness = ({
  permissions = [] as any[],
  questions = [] as any[],
  respondPermission = vi.fn(() => Promise.resolve({})),
  respondQuestion = vi.fn(() => Promise.resolve({})),
  promptAsync = vi.fn(() => Promise.resolve({})),
}: any = {}) => {
  const out: any[] = []
  const errs: any[] = []
  const codes: any[] = []
  const client = {
    listProjects: vi.fn(() => Promise.resolve([{ id: '/x/repo', worktree: '/x/repo', repoPath: '/x/repo' }])),
    listSessions: vi.fn(() => Promise.resolve([{ id: 'ses_abc123', createdAt: 0 }])),
    listPermissions: vi.fn(() => Promise.resolve(permissions)),
    listQuestions: vi.fn(() => Promise.resolve(questions)),
    respondPermission,
    respondQuestion,
    promptAsync,
  }
  const deps = {
    ensureServer: vi.fn(() => Promise.resolve({ ok: true, server: { host: '127.0.0.1', port: 4900 } })),
    serverFile: SERVER_FILE,
    createClient: vi.fn(() => client),
    log: (m: any) => out.push(m),
    error: (m: any) => errs.push(m),
    setExitCode: (c: any) => codes.push(c),
  }
  return { out, errs, codes, deps, client }
}

const pendingPermission = { id: 'per_1', sessionID: 'ses_abc123', permission: 'bash' }
const pendingQuestion = {
  id: 'que_1',
  sessionID: 'ses_abc123',
  questions: [{ question: 'which?', header: 'h', options: [{ label: 'rebase', description: '' }, { label: 'merge', description: '' }] }],
}

test('answer y/a/d map to the same replies the peek keys send', async () => {
  for (const [reply, decision] of [['y', 'once'], ['a', 'always'], ['d', 'reject']]) {
    const h = answerHarness({ permissions: [pendingPermission] })
    await runAnswer({ command: 'answer', id: 'ses_abc1', reply }, h.deps)
    expect(h.client.respondPermission).toHaveBeenCalledWith('per_1', decision, '/x/repo')
    expect(h.out).toEqual([`${decision} — ses_abc123 per_1: bash`])
    expect(h.codes).toEqual([])
  }
})

// #253: the answer names the request it answered, and --request refuses a stale approval.
test('answer prints the label it answered, and what `a` saves', async () => {
  const h = answerHarness({ permissions: [{ ...pendingPermission, patterns: ['git push'], always: ['git push*'] }] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: 'a' }, h.deps)
  expect(h.out).toEqual(['always — ses_abc123 per_1: bash git push (saves git push*)'])
})

test('answer prints a multi-line label on one line, and survives a non-array `always`', async () => {
  const h = answerHarness({ permissions: [{ ...pendingPermission, patterns: ['echo a\necho b'], always: 'echo*' }] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: 'a' }, h.deps)
  expect(h.out).toEqual(['always — ses_abc123 per_1: bash echo a⏎echo b'])
  expect(h.codes).toEqual([])
})

test('answer --request refuses when the oldest pending permission is a different one', async () => {
  const h = answerHarness({ permissions: [{ ...pendingPermission, id: 'per_2', patterns: ['rm -rf x'] }] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: 'y', request: 'per_1' }, h.deps)
  expect(h.client.respondPermission).not.toHaveBeenCalled()
  expect(h.errs).toEqual(['per_1 is not the oldest pending permission on ses_abc123; nothing was answered. Oldest is per_2: bash rm -rf x'])
  expect(h.codes).toEqual([1])
  expect(h.out).toEqual([])
})

test('answer --request answers when it names the oldest pending permission', async () => {
  const h = answerHarness({ permissions: [pendingPermission] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: 'y', request: 'per_1' }, h.deps)
  expect(h.client.respondPermission).toHaveBeenCalledWith('per_1', 'once', '/x/repo')
  expect(h.codes).toEqual([])
})

test('answer --request with a non-permission reply refuses', async () => {
  const h = answerHarness({ questions: [pendingQuestion] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: '1', request: 'per_1' }, h.deps)
  expect(h.client.respondQuestion).not.toHaveBeenCalled()
  expect(h.errs).toEqual(['--request only applies to a permission reply: y, a or d'])
  expect(h.codes).toEqual([1])
})

test('answer only touches the permission raised for that session', async () => {
  const h = answerHarness({ permissions: [{ id: 'per_other', sessionID: 'ses_zzz', permission: 'bash' }, pendingPermission] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: 'y' }, h.deps)
  expect(h.client.respondPermission).toHaveBeenCalledWith('per_1', 'once', '/x/repo')
})

// #350
test('answer only touches the question raised for that session', async () => {
  const other = { ...pendingQuestion, id: 'que_other', sessionID: 'ses_zzz' }
  const h = answerHarness({ questions: [other, pendingQuestion] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: '2' }, h.deps)
  expect(h.client.respondQuestion.mock.calls).toEqual([['que_1', [['merge']], '/x/repo']])

  const none = answerHarness({ questions: [other] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: '2' }, none.deps)
  expect(none.client.respondQuestion).not.toHaveBeenCalled()
  expect(none.errs).toEqual(['nothing is waiting on ses_abc123'])
})

test('answer y on a session waiting for a question says so instead of prompting with "y"', async () => {
  const h = answerHarness({ questions: [pendingQuestion] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: 'y' }, h.deps)
  expect(h.errs[0]).toMatch(/waiting on a question/)
  expect(h.codes).toEqual([1])
  expect(h.client.respondPermission).not.toHaveBeenCalled()
  expect(h.client.promptAsync).not.toHaveBeenCalled()
})

test('answer y with nothing waiting refuses rather than sending a stray prompt', async () => {
  const h = answerHarness()
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: 'y' }, h.deps)
  expect(h.errs).toEqual(['nothing is waiting on ses_abc123'])
  expect(h.codes).toEqual([1])
  expect(h.client.promptAsync).not.toHaveBeenCalled()
})

test('a number picks that option of the pending question, one answer array per question', async () => {
  const h = answerHarness({ questions: [pendingQuestion] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: '2' }, h.deps)
  expect(h.client.respondQuestion).toHaveBeenCalledWith('que_1', [['merge']], '/x/repo')
  expect(h.out).toEqual(['answered ses_abc123: merge'])
})

// #355: the reply carries one answer per question; a single pick would leave the rest unanswered.
test('a number refuses a request that asks several questions and points to attach', async () => {
  const h = answerHarness({ questions: [{ ...pendingQuestion, questions: [...pendingQuestion.questions, { question: 'push?', header: 'p', options: [{ label: 'yes', description: '' }] }] }] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: '2' }, h.deps)
  expect(h.client.respondQuestion).not.toHaveBeenCalled()
  expect(h.errs).toEqual(['ses_abc123 asks 2 questions at once; fleetview attach ses_abc123 to answer them'])
  expect(h.codes).toEqual([1])
})

test('an out-of-range option lists the real ones instead of answering', async () => {
  const h = answerHarness({ questions: [pendingQuestion] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: '9' }, h.deps)
  expect(h.errs[0]).toContain('1  rebase')
  expect(h.errs[0]).toContain('2  merge')
  expect(h.codes).toEqual([1])
  expect(h.client.respondQuestion).not.toHaveBeenCalled()
})

// #175: a bare number is always an option pick; with no question waiting it refuses instead of
// prompting the model with "2".
test('a number with no question waiting refuses rather than sending a stray prompt', async () => {
  const h = answerHarness()
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: '2' }, h.deps)
  expect(h.errs).toEqual(['nothing is waiting on ses_abc123'])
  expect(h.codes).toEqual([1])
  expect(h.client.promptAsync).not.toHaveBeenCalled()
})

test('a number on a session waiting for a permission points at y/a/d', async () => {
  const h = answerHarness({ permissions: [pendingPermission] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: '1' }, h.deps)
  expect(h.errs[0]).toMatch(/waiting on a permission/)
  expect(h.codes).toEqual([1])
  expect(h.client.respondPermission).not.toHaveBeenCalled()
  expect(h.client.promptAsync).not.toHaveBeenCalled()
})

// #175: an unreadable /question or /permission is not "nothing pending" — a pick or y/a/d refuses.
test('a failed pending-request read refuses a number or y/a/d instead of prompting with it', async () => {
  for (const [reply, failing, kind] of [['2', 'listQuestions', 'questions'], ['y', 'listPermissions', 'permissions']]) {
    const h = answerHarness({ questions: [pendingQuestion] })
    h.client[failing as 'listQuestions'] = vi.fn(() => Promise.reject(new Error('GET → 503')))
    await runAnswer({ command: 'answer', id: 'ses_abc1', reply }, h.deps)
    expect(h.errs).toEqual([`couldn't read pending ${kind} on ses_abc123: GET → 503`])
    expect(h.codes).toEqual([1])
    expect(h.client.promptAsync).not.toHaveBeenCalled()
    expect(h.client.respondQuestion).not.toHaveBeenCalled()
  }
})

test('one failing list does not block a reply that only needs the other', async () => {
  const h = answerHarness({ permissions: [pendingPermission] })
  h.client.listQuestions = vi.fn(() => Promise.reject(new Error('404')))
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: 'y' }, h.deps)
  expect(h.client.respondPermission).toHaveBeenCalledWith('per_1', 'once', '/x/repo')
  expect(h.codes).toEqual([])
})

test('free text still sends when the pending-request read fails', async () => {
  const h = answerHarness()
  h.client.listQuestions = vi.fn(() => Promise.reject(new Error('503')))
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: 'use the other branch' }, h.deps)
  expect(h.client.promptAsync).toHaveBeenCalledWith('ses_abc123', 'use the other branch', '/x/repo')
  expect(h.codes).toEqual([])
})

test('anything else is sent as a follow-up prompt', async () => {
  const h = answerHarness({ permissions: [pendingPermission] })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: 'use the other branch' }, h.deps)
  expect(h.client.promptAsync).toHaveBeenCalledWith('ses_abc123', 'use the other branch', '/x/repo')
  expect(h.codes).toEqual([])
})

test('a refused respond exits 1 rather than reporting an answer that never landed', async () => {
  const h = answerHarness({ permissions: [pendingPermission], respondPermission: vi.fn(() => Promise.reject(new Error('nope'))) })
  await runAnswer({ command: 'answer', id: 'ses_abc1', reply: 'y' }, h.deps)
  expect(h.errs).toEqual(["couldn't answer permission on ses_abc123: nope"]) // #179: with the reason
  expect(h.codes).toEqual([1])
  expect(h.out).toEqual([])
})

// --- `fleetview watch`: stream one session until it goes idle (#113.2) ---

const watchHarness = () => {
  const out: any[] = []
  const errs: any[] = []
  const codes: any[] = []
  let emit: (event: any) => void = () => {}
  let endStream: () => void = () => {}
  const stop = vi.fn()
  const deps = {
    ensureServer: vi.fn(() => Promise.resolve({ ok: true, server: { host: '127.0.0.1', port: 4900 } })),
    serverFile: SERVER_FILE,
    createClient: vi.fn(() => ({
      listProjects: () => Promise.resolve([{ id: '/x/repo', worktree: '/x/repo', repoPath: '/x/repo' }]),
      listSessions: () => Promise.resolve([{ id: 'ses_abc123', createdAt: 0 }]),
    })),
    connect: vi.fn((_target: any, { onEvent }: any) => {
      emit = (event: any) => onEvent('/x/repo', event)
      return { done: new Promise<void>((res) => { endStream = res }), stop }
    }),
    write: (text: any) => out.push(text),
    error: (m: any) => errs.push(m),
    setExitCode: (c: any) => codes.push(c),
  }
  // runWatch resolves the session (server, projects, id match) before it opens the stream, so a
  // test has to wait for connect() to have been called or its first event goes nowhere.
  const opened = async () => {
    for (let i = 0; i < 100 && !deps.connect.mock.calls.length; i++) await new Promise((r) => setImmediate(r))
  }
  return { text: () => out.join(''), errs, codes, deps, stop, opened, emit: (e: any) => emit(e), endStream: () => endStream() }
}

const part = (text: string, id = 'prt_1') => ({
  type: 'message.part.updated',
  properties: { sessionID: 'ses_abc123', part: { type: 'text', id, text } },
})

test('watch prints only the new tail of a growing text part', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  h.emit(part('Look'))
  h.emit(part('Looking at the tests'))
  h.emit({ type: 'session.status', properties: { sessionID: 'ses_abc123', status: { type: 'idle' } } })
  await done
  expect(h.text()).toBe('Looking at the tests\n')
  expect(h.stop).toHaveBeenCalled() // or the SSE request keeps the process alive
})

test('watch ignores other sessions on the same project stream', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  h.emit({ type: 'message.part.updated', properties: { sessionID: 'ses_other', part: { type: 'text', id: 'p', text: 'not mine' } } })
  h.emit({ type: 'session.status', properties: { sessionID: 'ses_other', status: { type: 'idle' } } })
  h.emit(part('mine'))
  h.emit({ type: 'session.status', properties: { sessionID: 'ses_abc123', status: { type: 'idle' } } })
  await done
  expect(h.text()).toBe('mine\n')
})

test('watch skips reasoning parts and prints only the reply (#174)', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  h.emit({ type: 'message.part.updated', properties: { sessionID: 'ses_abc123', part: { type: 'reasoning', id: 'prt_r', text: 'The user wants me to count.' } } })
  h.emit(part('1 2 3'))
  h.emit({ type: 'session.status', properties: { sessionID: 'ses_abc123', status: { type: 'idle' } } })
  await done
  expect(h.text()).toBe('1 2 3\n')
})

// #355
test('watch keeps blank lines and starts another part on its own line', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  h.emit(part('one'))
  h.emit(part('one\n\n'))
  h.emit(part('one\n\ntwo'))
  h.emit(part('three\n', 'prt_2'))
  h.emit({ type: 'session.status', properties: { sessionID: 'ses_abc123', status: { type: 'idle' } } })
  await done
  expect(h.text()).toBe('one\n\ntwo\nthree\n')
})

// opencode 1.x: a part is announced empty, grows by delta events, and is sent whole at its end.
test('watch prints 1.x deltas as they arrive, once, and leaves reasoning and the prompt out', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  const update = (type: string, id: string, text: string, messageID = 'msg_a') =>
    h.emit({ type: 'message.part.updated', properties: { sessionID: 'ses_abc123', part: { type, id, messageID, text } } })
  const delta = (partID: string, text: string, field = 'text') =>
    h.emit({ type: 'message.part.delta', properties: { sessionID: 'ses_abc123', messageID: 'msg_a', partID, field, delta: text } })
  h.emit({ type: 'message.updated', properties: { sessionID: 'ses_abc123', info: { id: 'msg_u', role: 'user' } } })
  update('text', 'prt_u', '', 'msg_u')
  delta('prt_u', 'my prompt')
  update('reasoning', 'prt_r', '')
  delta('prt_r', 'thinking')
  update('text', 'prt_a', '')
  delta('prt_a', 'Hel')
  expect(h.text()).toBe('Hel')
  delta('prt_a', 'lo \n')
  delta('prt_a', 'x', 'metadata')
  update('text', 'prt_a', 'Hello') // whole, its end trimmed
  h.emit({ type: 'session.status', properties: { sessionID: 'ses_abc123', status: { type: 'idle' } } })
  await done
  expect(h.text()).toBe('Hello \n')
})

// Through the translator, so these are the events 2.x produces: two text blocks of one message.
test('watch prints both text blocks of one 2.x message whole', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  const translate = createV2Translator()
  const send = (type: string, ordinal: number, body: object) =>
    translate({ type, data: { sessionID: 'ses_abc123', assistantMessageID: 'msg_a', ordinal, ...body } }).forEach(h.emit)
  send('session.text.delta', 0, { delta: 'Hm' })
  send('session.text.delta', 0, { delta: 'm.' })
  send('session.text.ended', 0, { text: 'Hmm.' })
  send('session.text.delta', 1, { delta: 'Looking at' })
  send('session.text.ended', 1, { text: 'Looking at tests' })
  h.emit({ type: 'session.status', properties: { sessionID: 'ses_abc123', status: { type: 'idle' } } })
  await done
  expect(h.text()).toBe('Hmm.\nLooking at tests\n')
})

test('watch ends the line before an error message, and outlives a closed pipe', async () => {
  const h = watchHarness()
  const seq: string[] = []
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((s: any) => (seq.push(s), true))
  const before = process.stdout.listeners('error')
  try {
    const done = runWatch({ command: 'watch', id: 'ses_abc1' }, { ...h.deps, write: undefined, error: (m: string) => seq.push(m) } as any)
    await h.opened()
    h.emit(part('partial'))
    expect(() => process.stdout.emit('error', new Error('EPIPE'))).not.toThrow()
    h.emit({ type: 'session.error', properties: { sessionID: 'ses_abc123', error: { name: 'APIError', data: { message: 'overloaded' } } } })
    h.emit({ type: 'session.status', properties: { sessionID: 'ses_abc123', status: { type: 'idle' } } })
    await done
    expect(seq).toEqual(['partial', '\n', 'error: APIError: overloaded'])
  } finally {
    stdout.mockRestore()
    for (const l of process.stdout.listeners('error')) if (!before.includes(l)) process.stdout.off('error', l as () => void)
  }
})

test('a shorter text under the same key is a new part, printed whole', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  h.emit(part('a long first answer'))
  h.emit(part('short'))
  h.emit({ type: 'session.status', properties: { sessionID: 'ses_abc123', status: { type: 'idle' } } })
  await done
  expect(h.text()).toBe('a long first answer\nshort\n')
})

test('watch reports a failed turn and ends when the stream itself ends', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  h.emit({ type: 'session.error', properties: { sessionID: 'ses_abc123', error: { name: 'APIError', data: { message: 'overloaded' } } } })
  h.endStream()
  await done
  expect(h.errs[0]).toContain('overloaded')
  expect(h.codes).toEqual([1])
})

// #179: exit status is the contract a script waiting on `watch` reads.
test('watch exits 0 when the turn ends idle', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  h.emit(part('done'))
  h.emit({ type: 'session.status', properties: { sessionID: 'ses_abc123', status: { type: 'idle' } } })
  await done
  expect(h.codes).toEqual([])
  expect(h.errs).toEqual([])
})

test('watch exits 1 when the stream ends (or never connects) before the session goes idle', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  h.endStream()
  await done
  expect(h.errs).toEqual(['lost the event stream before ses_abc123 went idle'])
  expect(h.codes).toEqual([1])
})

test('watch exits 1 for a failed turn even though it then goes idle', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  h.emit({ type: 'session.error', properties: { sessionID: 'ses_abc123', error: { name: 'APIError', data: { message: 'overloaded' } } } })
  h.emit({ type: 'session.status', properties: { sessionID: 'ses_abc123', status: { type: 'idle' } } })
  await done
  expect(h.codes).toEqual([1])
})

test('watch exits 0 when the turn was stopped on purpose (#21)', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  h.emit({ type: 'session.error', properties: { sessionID: 'ses_abc123', error: { name: 'MessageAbortedError', data: { message: 'aborted' } } } })
  h.emit({ type: 'session.status', properties: { sessionID: 'ses_abc123', status: { type: 'idle' } } })
  await done
  expect(h.codes).toEqual([])
})

test('watch exits 1 when the session is deleted before it goes idle', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  h.emit({ type: 'session.deleted', properties: { info: { id: 'ses_abc123' } } })
  await done
  expect(h.errs).toEqual(['ses_abc123 was deleted before it went idle'])
  expect(h.codes).toEqual([1])
})

// #179: opencode 1.x streams the user's prompt as a text part of a user message.
test('watch does not echo the user prompt back as output', async () => {
  const h = watchHarness()
  const done = runWatch({ command: 'watch', id: 'ses_abc1' }, h.deps as any)
  await h.opened()
  h.emit({ type: 'message.updated', properties: { sessionID: 'ses_abc123', info: { id: 'msg_u', role: 'user' } } })
  h.emit({ type: 'message.part.updated', properties: { sessionID: 'ses_abc123', part: { type: 'text', id: 'prt_u', messageID: 'msg_u', text: 'count to 3' } } })
  h.emit({ type: 'message.part.updated', properties: { sessionID: 'ses_abc123', part: { type: 'text', id: 'prt_a', messageID: 'msg_a', text: '1 2 3' } } })
  h.emit({ type: 'session.status', properties: { sessionID: 'ses_abc123', status: { type: 'idle' } } })
  await done
  expect(h.text()).toBe('1 2 3\n')
})

// --- `fleetview status`: the header counts line for a prompt or tmux (#113.3) ---

const statusHarness = ({ sessions = [] as any[], statuses = {} as any, permissions = [] as any[] }: any = {}) => {
  const out: any[] = []
  const errs: any[] = []
  const codes: any[] = []
  const deps = {
    ensureServer: vi.fn(() => Promise.resolve({ ok: true, server: { host: '127.0.0.1', port: 4900 } })),
    serverFile: SERVER_FILE,
    createClient: vi.fn(() => ({
      listProjects: () => Promise.resolve([{ id: '/x/repo', worktree: '/x/repo', repoPath: '/x/repo' }]),
      listSessions: () => Promise.resolve(sessions),
      sessionStatus: () => Promise.resolve(statuses),
      listPermissions: () => Promise.resolve(permissions),
      listQuestions: () => Promise.resolve([]),
    })),
    loadSeenImpl: () => ({}),
    seenFile: () => expect.stringMatching(/seen\.json$/),
    log: (m: any) => out.push(m),
    error: (m: any) => errs.push(m),
    setExitCode: (c: any) => codes.push(c),
  }
  return { out, errs, codes, deps }
}

test('status prints the header counts line', async () => {
  const h = statusHarness({
    sessions: [{ id: 'ses_1', createdAt: 1 }, { id: 'ses_2', createdAt: 2 }],
    statuses: { ses_1: { type: 'busy' }, ses_2: { type: 'idle' } },
  })
  await runStatus({ command: 'status' }, h.deps as any)
  expect(h.out[0]).toMatch(/^\d+ awaiting input · \d+ working · \d+ completed/)
  expect(h.out[0]).toContain('1 working')
})

// grep's convention: 0 when there is something to act on, so `fleetview status && notify` reads
// the way it looks.
test('status exits 0 when a session awaits input and 1 when none does', async () => {
  const quiet = statusHarness({ sessions: [{ id: 'ses_1', createdAt: 1 }], statuses: { ses_1: { type: 'busy' } } })
  await runStatus({ command: 'status' }, quiet.deps as any)
  expect(quiet.codes).toEqual([1])

  // busy, as opencode reports a permission-blocked session: an explicit idle clears pending (#48),
  // in `status` as in the roster since they share seedDirectory (#263).
  const waiting = statusHarness({
    sessions: [{ id: 'ses_1', createdAt: 1 }],
    statuses: { ses_1: { type: 'busy' } },
    permissions: [{ id: 'per_1', sessionID: 'ses_1', permission: 'bash' }],
  })
  await runStatus({ command: 'status' }, waiting.deps as any)
  expect(waiting.out[0]).toContain('1 awaiting input')
  expect(waiting.codes).toEqual([0])
})

test('status says why rather than printing counts when the server is unreachable', async () => {
  const h = statusHarness()
  h.deps.ensureServer = (() => Promise.resolve({ ok: false, server: {}, reason: OPENCODE_MISSING })) as any
  await runStatus({ command: 'status' }, h.deps as any)
  expect(h.errs).toEqual([OPENCODE_MISSING])
  expect(h.codes).toEqual([1])
  expect(h.out).toEqual([])
})

// #279: ensureServer's lines print until the roster takes the screen, then go to its notice line
// (queued until one is mounted) and to exit.log; what no roster showed is printed at the end.
test('the roster notice sink prints before start, then logs and routes to the roster', () => {
  const log = vi.fn()
  const print = vi.fn()
  const routed = makeRosterNotices({ log })
  const warn = routed.sink(print)
  warn('fleetview:', 'before the roster')
  expect(print).toHaveBeenCalledWith('fleetview:', 'before the roster')
  expect(log).not.toHaveBeenCalled()
  routed.start()
  warn('fleetview: queued')
  expect(routed.notices.queued).toEqual(['fleetview: queued'])
  const show = vi.fn()
  routed.notices.show = show
  warn('fleetview: shown')
  expect(show).toHaveBeenCalledWith('fleetview: shown')
  expect(log.mock.calls.map((c) => c[0])).toEqual(['fleetview: queued', 'fleetview: shown'])
  expect(print).toHaveBeenCalledOnce()
  expect(routed.leftovers()).toEqual(['fleetview: queued'])
  expect(routed.leftovers()).toEqual([])
})
