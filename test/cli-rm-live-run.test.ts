import { test, expect, afterEach } from 'vitest'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runRm, runStop } from '../src/commands.ts'
import { createClaudeBackend } from '../src/backends/claude/index.ts'
import { createCopilotBackend } from '../src/backends/copilot/index.ts'
import { encodeProjectDir } from '../src/backends/claude/projects.ts'
import { OPENCODE_MISSING } from '../src/backends/opencode/server-manager.ts'
import { createLocalWorktree } from '../src/worktree.ts'
import { waitFor } from './helpers.ts'

// #337: `fleetview rm` on a session whose run is alive, with a real process, a real git worktree and
// the real adapter. The run is one another fleetview started: only claude's meta file, or copilot's
// lock, says which process it is.
const ID = 'c1a0de00-0000-4000-8000-000000000001'
const tmp = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `fleetview-rm-live-${name}-`)))
const prevDataHome = process.env.XDG_DATA_HOME
const children: ChildProcess[] = []
afterEach(() => {
  if (prevDataHome === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = prevDataHome
  for (const child of children.splice(0)) {
    try {
      process.kill(-child.pid!, 'SIGKILL')
    } catch {} // nothing left of it
  }
})

// `onTerm` is what the stand-in run does with SIGTERM before it exits, `first` what it does at start.
// `$LOCK` is copilot's lock file. `argv` is what ps shows for it.
async function liveRun(onTerm: string, { backend = 'claude', first = '', argv = `${backend} --resume=${ID}` }: { backend?: 'claude' | 'copilot'; first?: string; argv?: string } = {}) {
  process.env.XDG_DATA_HOME = tmp('data')
  const repo = tmp('repo')
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'ignore' })
  git('init', '-q')
  writeFileSync(join(repo, 'a'), 'a')
  git('add', '.')
  git('commit', '-qm', 'a')
  const dir = createLocalWorktree(repo, 'live run')
  const ready = join(tmp('ready'), 'ready')
  const stateDir = tmp('state')
  const session = join(stateDir, ID)
  mkdirSync(session)
  writeFileSync(join(session, 'workspace.yaml'), `id: ${ID}\ncwd: ${dir}\n`)
  // SESSION goes by env, not in the script: argv must name the id only where `argv` does.
  // The trailing argument is $0, which puts the session id in the argv ps shows.
  const child = spawn('bash', ['-c', `LOCK=$SESSION/inuse.$$.lock; trap '${onTerm}; exit 0' TERM; ${first} echo $$ > $LOCK; touch '${ready}'; while :; do sleep 0.05; done`, argv], { cwd: dir, detached: true, stdio: 'ignore', env: { ...process.env, SESSION: session } })
  children.push(child)
  await waitFor(() => existsSync(ready))

  const home = tmp('home')
  const runDir = tmp('runs')
  const rosterFile = join(tmp('roster'), 'roster.json')
  writeFileSync(rosterFile, JSON.stringify({ groupBy: 'state', collapsed: [], sessions: [{ worktree: dir, id: ID, addedAt: 1, backend, repo }] }))
  const transcripts = join(home, '.claude', 'projects', encodeProjectDir(dir))
  mkdirSync(transcripts, { recursive: true })
  writeFileSync(join(transcripts, `${ID}.jsonl`), `${JSON.stringify({ type: 'user', cwd: dir, sessionId: ID, timestamp: new Date().toISOString(), message: { role: 'user', content: 'x' } })}\n`)
  writeFileSync(join(runDir, `${ID}.json`), JSON.stringify({ id: ID, directory: dir, pid: child.pid, startedAt: Date.now() }))

  const out: string[] = []
  const errs: string[] = []
  const codes: number[] = []
  const deps = (killImpl?: () => void) => ({
    ensureServer: async () => ({ ok: false as const, server: { host: '127.0.0.1', port: 4900 }, reason: OPENCODE_MISSING }),
    serverFile: join(home, 'server.json'),
    backends: { [backend]: backend === 'claude' ? createClaudeBackend({ home, runDir, ...(killImpl ? { killImpl } : {}) }) : createCopilotBackend({ stateDir, logDir: runDir }) },
    rosterFile,
    log: (m: string) => out.push(m),
    error: (m: string) => errs.push(m),
    setExitCode: (c: number) => codes.push(c),
  })
  const alive = () => {
    try {
      process.kill(child.pid!, 0)
      return true
    } catch {
      return false
    }
  }
  return { dir, session, child, out, errs, codes, deps, alive, members: () => JSON.parse(readFileSync(rosterFile, 'utf8')).sessions.length }
}

test('rm stops a live run before it removes the row and the worktree', async () => {
  const h = await liveRun(':')
  await runRm({ command: 'rm', id: ID }, h.deps())
  await waitFor(() => !h.alive()) // exited already, but maybe not reaped yet
  expect(existsSync(h.dir)).toBe(false)
  expect(h.members()).toBe(0)
  expect(h.out).toEqual([`stopped ${ID}`, `removed ${ID} and its worktree`])
  expect(h.codes).toEqual([])
})

// The run writes a file on its way out: the worktree is only judged once it has exited.
test('rm waits for a run that is still exiting, and keeps what it wrote', async () => {
  const h = await liveRun('sleep 0.6; echo late > late.txt')
  await runRm({ command: 'rm', id: ID }, h.deps())
  await waitFor(() => !h.alive()) // exited already, but maybe not reaped yet
  expect(existsSync(join(h.dir, 'late.txt'))).toBe(true)
  expect(h.out[1]).toContain('kept its worktree (uncommitted changes)')
})

test('rm keeps the row and the worktree of a run it could not stop, and stop still finds it', async () => {
  const h = await liveRun(':')
  const refused = () => {
    throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
  }
  await runRm({ command: 'rm', id: ID }, h.deps(refused))
  expect(h.alive()).toBe(true)
  expect(existsSync(h.dir)).toBe(true)
  expect(h.members()).toBe(1)
  expect(h.out).toEqual([])
  expect(h.errs.at(-1)).toBe(`kept ${ID} and its worktree: its run could not be stopped: kill EPERM`)
  expect(h.codes).toEqual([1])

  await runStop({ command: 'stop', id: ID }, h.deps())
  expect(h.out).toEqual([`stopped ${ID}`])
  await waitFor(() => !h.alive())
})

// The leader exits at once; a tool process it started ignores SIGTERM and is still writing.
test('rm waits for a child that outlives the run', async () => {
  const h = await liveRun(':', { first: '(trap "" TERM; sleep 1; echo late > late.txt) &' })
  await runRm({ command: 'rm', id: ID }, h.deps())
  expect(existsSync(join(h.dir, 'late.txt'))).toBe(true)
  expect(h.out[1]).toContain('kept its worktree (uncommitted changes)')
})

// copilot removes its lock before it exits, so a missing lock is not a finished run.
test('rm waits for a copilot run found through its lock, past the lock itself', async () => {
  const h = await liveRun('rm $LOCK; sleep 0.6; echo late > late.txt', { backend: 'copilot' })
  await runRm({ command: 'rm', id: ID }, h.deps())
  await waitFor(() => !h.alive())
  expect(existsSync(join(h.dir, 'late.txt'))).toBe(true)
  expect(h.out).toEqual([`stopped ${ID}`, expect.stringContaining('kept its worktree (uncommitted changes)')])
})

test('rm finds the live copilot run beside a stale lock', async () => {
  const h = await liveRun(':', { backend: 'copilot' })
  // On both sides of the live one, so one of them comes first in the directory whatever its order.
  for (const pid of [1000001, 9999999]) writeFileSync(join(h.session, `inuse.${pid}.lock`), String(pid))
  await runRm({ command: 'rm', id: ID }, h.deps())
  expect(h.out).toEqual([`stopped ${ID}`, `removed ${ID} and its worktree`])
  await waitFor(() => !h.alive())
})

// `copilot` typed by hand holds the lock without naming the session. The way out it is given works.
test('rm keeps the worktree a hand-started copilot runs in, until that copilot is ended', async () => {
  const h = await liveRun(':', { backend: 'copilot', argv: 'copilot' })
  await runRm({ command: 'rm', id: ID }, h.deps())
  expect(h.alive()).toBe(true)
  expect(existsSync(h.dir)).toBe(true)
  expect(h.members()).toBe(1)
  expect(h.errs.at(-1)).toContain(`end it with kill ${h.child.pid}`)
  process.kill(h.child.pid!)
  await waitFor(() => !h.alive())
  await runRm({ command: 'rm', id: ID }, h.deps())
  expect(h.out).toEqual([`removed ${ID} and its worktree`])
})
