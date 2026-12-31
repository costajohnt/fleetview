import React from 'react'
import { test, expect, vi, afterEach } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runRm, runStop } from '../src/commands.ts'
import { createClaudeBackend } from '../src/backends/claude/index.ts'
import { createCopilotBackend } from '../src/backends/copilot/index.ts'
import { encodeProjectDir } from '../src/backends/claude/projects.ts'
import { createOpencodeBackend } from '../src/backends/opencode/index.ts'
import { OPENCODE_MISSING } from '../src/backends/opencode/server-manager.ts'
import { createLocalWorktree } from '../src/worktree.ts'
import { App } from '../src/app.ts'
import { makeDeps, render } from './app-helpers.ts'
import { waitFor } from './helpers.ts'

// #337: `fleetview rm` on a session whose run is alive, with a real process, a real git worktree and
// the real adapter. The run is one another fleetview started: only claude's meta file, or copilot's
// lock, says which process it is.
const ID = 'c1a0de00-0000-4000-8000-000000000001'
const tmp = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `fleetview-rm-live-${name}-`)))
const prevDataHome = process.env.XDG_DATA_HOME
const groups: number[] = []
afterEach(() => {
  if (prevDataHome === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = prevDataHome
  for (const group of groups.splice(0)) {
    try {
      process.kill(-group, 'SIGKILL')
    } catch {} // nothing left of it
  }
})

// `onTerm` is what the stand-in run does with SIGTERM before it exits, `first` what it does at start.
// `$LOCK` is copilot's lock file. `argv` is what ps shows for it.
async function liveRun(onTerm: string, { backend = 'claude', first = '', argv = `${backend} --resume=${ID}`, gone, unreaped }: { backend?: 'claude' | 'copilot'; first?: string; argv?: string; gone?: boolean; unreaped?: boolean } = {}) {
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
  const script = `LOCK=$SESSION/inuse.$$.lock; trap '${onTerm}; exit 0' TERM; ${first} echo $$ > $LOCK; touch '${ready}'; while :; do sleep 0.05; done`
  // Unreaped: a job with its own process group, under a parent that never waits for it.
  const args = unreaped ? ['-c', 'set -m; bash -c "$1" "$2" & echo $! > "$SESSION/pid"; exec sleep 30', '_', script, argv] : ['-c', script, argv]
  const spawned = spawn('bash', args, { cwd: dir, detached: true, stdio: 'ignore', env: { ...process.env, SESSION: session } })
  groups.push(spawned.pid!)
  if (gone) await new Promise((resolve) => spawned.once('exit', resolve))
  else await waitFor(() => existsSync(ready))
  const child = { pid: unreaped ? Number(readFileSync(join(session, 'pid'), 'utf8')) : spawned.pid! }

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
      process.kill(child.pid, 0)
      return true
    } catch {
      return false
    }
  }
  return { repo, dir, session, child, out, errs, codes, deps, alive, members: () => JSON.parse(readFileSync(rosterFile, 'utf8')).sessions.length }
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

// #387: an older roster entry records no repository, but the worktree itself says which one it is.
test('rm removes a worktree whose member records no repository', async () => {
  const h = await liveRun(':')
  const deps = h.deps()
  const roster = JSON.parse(readFileSync(deps.rosterFile, 'utf8'))
  delete roster.sessions[0].repo
  writeFileSync(deps.rosterFile, JSON.stringify(roster))
  await runRm({ command: 'rm', id: ID }, deps)
  expect(existsSync(h.dir)).toBe(false)
  expect(h.out).toEqual([`stopped ${ID}`, `removed ${ID} and its worktree`])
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
  expect(h.errs.at(-1)).toBe(`kept ${ID} and its worktree: kill EPERM`)
  expect(h.codes).toEqual([1])

  await runStop({ command: 'stop', id: ID }, h.deps())
  expect(h.out).toEqual([`stopped ${ID}`])
  await waitFor(() => !h.alive())
})

// Claude Code gives its tools a process group of their own. This one also ignores SIGTERM: the leader
// exits at once and it writes on.
const tool = (seconds: number, last: string) => `perl -MPOSIX -e '$SIG{TERM} = "IGNORE"; POSIX::setsid(); open F, ">$ENV{SESSION}/tool"; close F; sleep ${seconds}; open F, ">${last}"; close F' & while [ ! -e $SESSION/tool ]; do sleep 0.02; done;`
test.each(['claude', 'copilot'] as const)('rm waits for a tool in its own session that outlives a %s run', async (backend) => {
  const h = await liveRun(':', { backend, first: tool(1, 'late.txt') })
  await runRm({ command: 'rm', id: ID }, h.deps())
  expect(existsSync(join(h.dir, 'late.txt'))).toBe(true)
  expect(h.out[1]).toContain('kept its worktree (uncommitted changes)')
})

// The run is long over and its pid now names somebody else's process group, whose leader is gone too.
test('rm neither waits for nor names an unrelated group that has the old id', async () => {
  const h = await liveRun(':', { first: 'sleep 30 & exit 0;', gone: true })
  expect(() => process.kill(-h.child.pid, 0)).not.toThrow() // the group is still there
  await runRm({ command: 'rm', id: ID }, h.deps())
  expect(h.errs.filter((e) => !e.startsWith('fleetview:'))).toEqual([])
  expect(h.out).toEqual([`removed ${ID} and its worktree`])
  expect(() => process.kill(-h.child.pid, 0)).not.toThrow() // and was not signalled
})

test('rm stops a live run whose arguments contain "<defunct>"', async () => {
  const h = await liveRun(':', { argv: `claude --resume=${ID} why is it <defunct>` })
  await runRm({ command: 'rm', id: ID }, h.deps())
  expect(h.out).toEqual([`stopped ${ID}`, `removed ${ID} and its worktree`])
  await waitFor(() => !h.alive())
})

// The fleetview that started the run is hung, so the run stays a zombie after it exits.
test('rm does not wait for a run that has exited but was never reaped', async () => {
  const h = await liveRun(':', { unreaped: true })
  await runRm({ command: 'rm', id: ID }, h.deps())
  expect(h.alive()).toBe(true) // the pid is still taken
  expect(h.out).toEqual([`stopped ${ID}`, `removed ${ID} and its worktree`])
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
  expect(h.errs.at(-1)).toContain(`pid ${h.child.pid} may be its run; end it if so`)
  process.kill(h.child.pid)
  await waitFor(() => !h.alive())
  await runRm({ command: 'rm', id: ID }, h.deps())
  expect(h.out).toEqual([`removed ${ID} and its worktree`])
})

// The roster's two presses: the first stops the run, and by the second its leader is gone, so only the
// first one's list still knows the tool.
const pressTwice = async (seconds: number) => {
  const h = await liveRun(':', { first: tool(seconds, '$ENV{SESSION}/tool-done') })
  const deps = makeDeps()
  deps.client.listProjects = vi.fn(() => Promise.resolve([{ id: 'r', worktree: h.repo, vcs: 'git', time: { created: 1, updated: 1 } }]))
  deps.client.listSessions = vi.fn(() => Promise.resolve([]))
  deps.roster = { groupBy: 'state', sessions: [{ worktree: h.dir, id: ID, addedAt: 1, backend: 'claude', repo: h.repo }], collapsed: [] }
  const backends = { opencode: createOpencodeBackend({ server: deps.server, client: deps.client }), ...h.deps().backends }
  const { stdin, lastFrame } = render(React.createElement(App, { ...deps, backends, onAction: vi.fn() }))
  await waitFor(() => lastFrame().includes('1 completed') || lastFrame().includes('1 working'))
  stdin.write('\x18')
  await waitFor(() => lastFrame().includes('again to delete'))
  await waitFor(() => !h.alive())
  stdin.write('\x18')
  return { h, lastFrame }
}

test('^x^x keeps the worktree of a tool that outlives the run by more than the wait', async () => {
  const { h, lastFrame } = await pressTwice(8)
  await waitFor(() => /its worktree: pid \d+ still running/.test(lastFrame()))
  expect(existsSync(join(h.session, 'tool-done'))).toBe(false)
  expect(existsSync(h.dir)).toBe(true)
})

test('^x^x removes the worktree once a tool that outlived the run has exited', async () => {
  const { h } = await pressTwice(1)
  await waitFor(() => !existsSync(h.dir))
  expect(existsSync(join(h.session, 'tool-done'))).toBe(true)
})
