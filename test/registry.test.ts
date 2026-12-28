import { test, expect, vi } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, readdirSync, statSync, existsSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadServer, saveServer, childEnv, withServerLock } from '../src/registry.ts'

const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'fleetview-')), 'server.json')

test('loadServer returns null when file missing', () => {
  expect(loadServer(tmpFile())).toBeNull()
})

test('saveServer persists the record and loadServer reads it back', () => {
  const file = tmpFile()
  saveServer(file, { host: '127.0.0.1', port: 4900, pid: 12345 })
  expect(loadServer(file)).toEqual({ host: '127.0.0.1', port: 4900, pid: 12345 })
})

test('saveServer overwrites the single record', () => {
  const file = tmpFile()
  saveServer(file, { host: '127.0.0.1', port: 4900, pid: 111 })
  saveServer(file, { host: '127.0.0.1', port: 4900, pid: 222 })
  expect(loadServer(file)!.pid).toBe(222)
})



test('saveServer normalizes an undefined pid to null (spawn ENOENT case)', () => {
  const file = tmpFile()
  saveServer(file, { host: '127.0.0.1', port: 4900, pid: undefined })
  expect(loadServer(file)).toEqual({ host: '127.0.0.1', port: 4900, pid: null })
})

test('loadServer throws (not silently null) on non-ENOENT read errors', () => {
  const file = tmpFile()
  mkdirSync(file) // a directory at the server path → EISDIR on read, not ENOENT
  expect(() => loadServer(file)).toThrow()
})

test('saveServer writes atomically: no leftover .tmp, content roundtrips (F6)', () => {
  const file = tmpFile()
  saveServer(file, { host: '127.0.0.1', port: 4900, pid: 1 })
  expect(loadServer(file)).toEqual({ host: '127.0.0.1', port: 4900, pid: 1 })
  const leftovers = readdirSync(join(file, '..')).filter((f) => f.endsWith('.tmp'))
  expect(leftovers).toEqual([])
})

test('saveServer fixes permissions on a pre-existing file written with looser perms (F6)', () => {
  const file = tmpFile()
  writeFileSync(file, '{}', { mode: 0o644 }) // simulate a stale file from before the atomic-write fix
  saveServer(file, { host: '127.0.0.1', port: 4900, pid: 1 })
  const mode = statSync(file).mode & 0o777
  expect(mode).toBe(0o600)
})

// mkdirSync's mode only applies when it creates the dir, so a config dir that already exists — one
// an older fleetview made under a loose umask, or the user's own mkdir — kept its perms and left the
// spawned server's generated password in a world-readable directory.
test('saveServer re-tightens a pre-existing config dir to 0700 (F6)', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'fleetview-')), 'config')
  mkdirSync(dir)
  chmodSync(dir, 0o755) // not mkdirSync's mode, which umask can already have narrowed to 0700
  saveServer(join(dir, 'server.json'), { host: '127.0.0.1', port: 4900, pid: 1 })
  expect(statSync(dir).mode & 0o777).toBe(0o700)
})

// server.json is a pointer fleetview writes and can always rebuild: cli.ts falls back to the default
// host/port and re-spawns. Refusing to start over a damaged pointer was a self-inflicted outage.
test('unreadable server.json falls back to discovery instead of refusing to start', () => {
  const file = tmpFile()
  writeFileSync(file, 'not json at all')
  expect(loadServer(file)).toBe(null)
  // set aside, not deleted: nothing is lost silently
  expect(existsSync(`${file}.corrupt`)).toBe(true)

  const second = tmpFile()
  writeFileSync(second, '{"host": 42}')
  expect(loadServer(second)).toBe(null)
  expect(existsSync(`${second}.corrupt`)).toBe(true)
})

test('a non-loopback host is rejected so the RCE-capable server never binds to the network', () => {
  const file = tmpFile()
  writeFileSync(file, JSON.stringify({ host: '0.0.0.0', port: 4900, pid: 1 }))
  expect(loadServer(file)).toBe(null)
  expect(existsSync(`${file}.corrupt`)).toBe(true) // set aside, not trusted
})

// A port no server can listen on can never come healthy, and the fallback walk from it is nonsense
// (port 0 walks 1..10). Set aside like any other damaged pointer so the next run starts clean.
test('a port outside 1..65535 or not an integer is set aside', () => {
  for (const port of [0, -1, 4900.5, 70000]) {
    const file = tmpFile()
    writeFileSync(file, JSON.stringify({ host: '127.0.0.1', port, pid: 1 }))
    expect(loadServer(file)).toBe(null)
    expect(existsSync(`${file}.corrupt`)).toBe(true)
  }
})

// #273: `localhost` resolves to one address family; another local user can bind the other.
test('a localhost record is set aside like any non-literal host', () => {
  const file = tmpFile()
  saveServer(file, { host: 'localhost', port: 4900, pid: 1 })
  expect(loadServer(file)).toBe(null)
})

test('loopback hosts still load', () => {
  for (const host of ['127.0.0.1', '::1']) {
    const file = tmpFile()
    saveServer(file, { host, port: 4900, pid: 1 })
    expect(loadServer(file)?.host).toBe(host)
  }
})

// A claude/copilot child inheriting this process's Claude Code session markers believes it is a
// nested run of the session fleetview was launched from: an interactive `claude --resume` then
// silently stops writing the transcript fleetview's own backend reads.
test('childEnv strips the server password and the session markers', () => {
  const out = childEnv({
    OPENCODE_SERVER_PASSWORD: 'secret',
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: 'parent-uuid',
    CLAUDE_CODE_CHILD_SESSION: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_EXECPATH: '/usr/local/bin/claude',
    CLAUDE_PID: '123',
    CLAUDE_EFFORT: 'high',
    CLAUDE_JOB_DIR: '/tmp/job',
    CLAUDE_CODE_TASK_LIST_ID: 'tl-1',
    CLAUDE_CODE_BRIDGE_SESSION_ID: 'bridge-1',
    CLAUDE_CODE_INVOKED_SKILLS: 'a,b',
    AI_AGENT: 'claude',
    TRACEPARENT: '00-abc-def-01',
    PATH: '/usr/bin',
  })
  expect(Object.keys(out)).toEqual(['PATH'])
})

// Deliberately a denylist and not a /^CLAUDE(CODE)?_/ regex: these four are legitimate user
// configuration, and stripping them would break every Bedrock/Vertex user and anyone with a
// relocated config dir — a worse bug than the one being fixed.
test('childEnv preserves legitimate claude configuration', () => {
  const out = childEnv({
    CLAUDE_CONFIG_DIR: '/home/u/.config/claude',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_USE_VERTEX: '1',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192',
    CLAUDECODE: '1',
  })
  expect(out).toEqual({
    CLAUDE_CONFIG_DIR: '/home/u/.config/claude',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_USE_VERTEX: '1',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192',
  })
})

// It takes a copy: mutating process.env while composing a child's environment would strip the
// parent's own markers for the rest of the session.
test('childEnv does not mutate the environment it was given', () => {
  const env = { CLAUDECODE: '1', OPENCODE_SERVER_PASSWORD: 'secret' }
  childEnv(env)
  expect(env).toEqual({ CLAUDECODE: '1', OPENCODE_SERVER_PASSWORD: 'secret' })
})

// #213 F4: a lock nobody has touched for a while belongs to a holder that died (crash, SIGKILL,
// reboot); it is broken rather than waited on, whatever pid may since have been handed out.
test('withServerLock breaks a lock its holder stopped touching, and releases its own', async () => {
  const file = tmpFile()
  writeFileSync(`${file}.lock`, '')
  const old = new Date(Date.now() - 60_000)
  utimesSync(`${file}.lock`, old, old)
  const waited = await withServerLock(file, async (w) => (expect(existsSync(`${file}.lock`)).toBe(true), w))
  expect(waited).toBe(true)
  expect(existsSync(`${file}.lock`)).toBe(false)
})

// #270: a spawn walk can outlast SERVER_LOCK_STALE_MS (15s) many times over; the holder's heartbeat
// keeps its lock fresh so a second fleetview waits instead of breaking it and double-spawning.
// Fake Date too: the heartbeat stamps the lock with `new Date()` and the waiter ages it by Date.now().
test('withServerLock keeps a live holder\'s lock fresh past the stale threshold', async () => {
  vi.useFakeTimers({ now: Date.now(), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  try {
    const file = tmpFile()
    const lock = `${file}.lock`
    let release!: () => void
    const held = withServerLock(file, () => new Promise<void>((r) => { release = r }))
    const mtime0 = statSync(lock).mtimeMs
    let secondRan = false
    const second = withServerLock(file, async (w) => { secondRan = true; return w })
    await vi.advanceTimersByTimeAsync(40_000)
    expect(secondRan).toBe(false)
    expect(existsSync(lock)).toBe(true)
    expect(statSync(lock).mtimeMs).toBeGreaterThan(mtime0 + 30_000)
    release()
    await held
    await vi.advanceTimersByTimeAsync(200)
    expect(await second).toBe(true)
    expect(existsSync(lock)).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})
