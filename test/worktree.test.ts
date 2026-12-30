import { test, expect, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync, utimesSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  sandboxParents,
  rememberSandboxes,
  isRootProject,
  displayProject,
  isSandbox,
  mergeBackCommand,
  shouldIsolate,
  worktreeName,
  logNameCollision,
  worktreeSafety,
  gitKindOf,
  createLocalWorktree,
  removeLocalWorktree,
  removeSessionWorktree,
  isLocalWorktree,
  opencodeWorktreeBranch,
  putOnOpencodeBranch,
  cappedGit,
} from '../src/worktree.ts'
import { GIT_SAFE_ARGS } from '../src/git-safe.ts'

// The shape GET /project really returns — verified live against opencode 1.18.4, where creating a
// worktree for a repo added its directory to that repo's `sandboxes` array and also published the
// worktree as a project of its own.
const projects = [
  { id: 'p1', worktree: '/repo/alpha', vcs: 'git', sandboxes: ['/wt/alpha/one', '/wt/alpha/two'] },
  { id: 'p2', worktree: '/wt/alpha/one', vcs: 'git', sandboxes: [] },
  { id: 'p3', worktree: '/repo/beta', vcs: 'git', sandboxes: [] },
  { id: 'p4', worktree: '/notes', sandboxes: [] }, // no vcs: not a git repository
]

test('sandboxParents maps every worktree back to the repository that owns it', () => {
  const parents = sandboxParents(projects)
  expect(parents.get('/wt/alpha/one')).toBe('/repo/alpha')
  expect(parents.get('/wt/alpha/two')).toBe('/repo/alpha')
  expect(parents.has('/repo/alpha')).toBe(false)
})

test('sandboxParents tolerates a project row with no sandboxes field', () => {
  expect(sandboxParents([{ worktree: '/repo/x' }]).size).toBe(0)
  expect(sandboxParents().size).toBe(0)
})

// #22: the listing that drops a deleted worktree also drops it from its repository's `sandboxes`,
// while the stale project record survives the merge. Without stickiness it would be reclassified as
// a plain repo — a browse group and a dispatch target for a directory that no longer exists.
test('rememberSandboxes keeps a directory classified as a sandbox after a later listing omits it', () => {
  const sticky = new Map<string, string>()
  rememberSandboxes(sticky, projects)
  const afterDelete = [
    { id: 'p1', worktree: '/repo/alpha', vcs: 'git', sandboxes: ['/wt/alpha/two'] }, // one was deleted
    { id: 'p2', worktree: '/wt/alpha/one', vcs: 'git', sandboxes: [] }, // its record lives on
  ]
  const parents = rememberSandboxes(sticky, afterDelete)
  expect(isSandbox(parents, '/wt/alpha/one')).toBe(true)
  expect(displayProject(parents, '/wt/alpha/one')).toBe('/repo/alpha')
  expect(sandboxParents(afterDelete).has('/wt/alpha/one')).toBe(false) // fresh-only is what leaked
})

// #25: opencode's synthetic global project. Not a repository anyone chose.
test('isRootProject matches the synthetic global project and nothing else', () => {
  expect(isRootProject({ id: 'global', worktree: '/' })).toBe(true)
  expect(isRootProject({ id: 'p1', worktree: '/repo/alpha' })).toBe(false)
})

// A worktree is machinery, not a place the user picked, so rows and headers name the repository.
test('displayProject reports a worktree as its repository, and leaves a plain project alone', () => {
  const parents = sandboxParents(projects)
  expect(displayProject(parents, '/wt/alpha/one')).toBe('/repo/alpha')
  expect(displayProject(parents, '/repo/beta')).toBe('/repo/beta')
  expect(isSandbox(parents, '/wt/alpha/two')).toBe(true)
  expect(isSandbox(parents, '/repo/beta')).toBe(false)
})

test('shouldIsolate: a git repository yes, an existing worktree no, a non-repository no', () => {
  const asRepo = () => 'repo' as const
  expect(shouldIsolate('/repo/alpha', projects, undefined, asRepo)).toBe(true)
  expect(shouldIsolate('/wt/alpha/one', projects, undefined, asRepo)).toBe(false) // already isolated
  expect(shouldIsolate('/notes', projects, undefined, asRepo)).toBe(false) // not a git repository
})

// opencode only lists a directory once something has run there, so the first dispatch into a
// repository asks about a project that is not in the list — and that is precisely the dispatch that
// must be isolated, because nothing has been isolated yet.
test('shouldIsolate: a repository opencode has never listed is still isolated', () => {
  expect(shouldIsolate('/brand/new', projects, undefined, () => 'repo')).toBe(true)
  expect(shouldIsolate('/brand/new', projects, undefined, () => null)).toBe(false) // not a repository
  expect(shouldIsolate('/brand/new', projects, undefined, () => 'worktree')).toBe(false)
})

// "Skips the worktree when the session is already inside a linked git worktree" — including one the
// user made themselves with `git worktree add` and dispatched into, which opencode never listed as
// a sandbox of anything.
test('shouldIsolate: a hand-made linked worktree is left alone', () => {
  const listed = [{ worktree: '/hand/made', vcs: 'git', sandboxes: [] }]
  expect(shouldIsolate('/hand/made', listed, undefined, () => 'worktree')).toBe(false)
})

test('gitKindOf tells a repository from a linked worktree by what .git is', () => {
  const repo = makeRepo()
  const wt = makeWorktree(repo, 'kind')
  expect(gitKindOf(repo.dir)).toBe('repo')
  expect(gitKindOf(wt)).toBe('worktree')
  expect(gitKindOf('/nonexistent')).toBe(null)
})

test('worktreeName slugs the prompt and never collides with an existing directory', () => {
  expect(worktreeName('Fix the flaky tests!')).toBe('fix-the-flaky-tests')
  expect(worktreeName('  ')).toBe('session')
  expect(worktreeName('***')).toBe('session')
  expect(worktreeName('fix tests', ['/wt/x/fix-tests'])).toBe('fix-tests-2')
  expect(worktreeName('fix tests', ['/wt/x/fix-tests', '/wt/x/fix-tests-2'])).toBe('fix-tests-3')
  // long prompts are cut without leaving a trailing dash on the branch name
  expect(worktreeName('a'.repeat(50)).length).toBe(32)
  expect(worktreeName('some words that run right up to the cut here').endsWith('-')).toBe(false)
})

// #128: two genuinely different prompts must never share a name, and a prompt that only shares the
// 32-char cut with an existing worktree is named from its own words, not the other session's name
// plus a counter.
test('worktreeName: distinct prompts get distinct names, a shared 32-char prefix keeps its own tail', () => {
  const existing = ['/wt/x/find-some-jira-cards-to-work-on']
  expect(worktreeName('review the open pull requests', existing)).toBe('review-the-open-pull-requests')
  expect(worktreeName('find some jira cards to work on today', existing)).toBe('find-some-jira-cards-to-work-on-today')
  // The tail is cut at 48 chars, without a trailing dash, same as the base cut.
  const long = worktreeName('find some jira cards to work on in the morpheus ui repo please', existing)
  expect(long).toBe('find-some-jira-cards-to-work-on-in-the-morpheus')
  expect(long.length).toBeLessThanOrEqual(48)
  // Without a cut there's nothing to collide on: an uncontested prompt keeps the 32-char name.
  expect(worktreeName('find some jira cards to work on today')).toBe('find-some-jira-cards-to-work-on')
})

test('worktreeName: falls back to a counter when the longer name is taken too, or adds nothing', () => {
  // A short prompt again: its slug fits in 32 chars, so the longer cut adds nothing and only a
  // counter tells them apart.
  expect(worktreeName('fix tests', ['/wt/x/fix-tests'])).toBe('fix-tests-2')
  const existing = ['/wt/x/find-some-jira-cards-to-work-on', '/wt/x/find-some-jira-cards-to-work-on-today']
  expect(worktreeName('find some jira cards to work on today', existing)).toBe('find-some-jira-cards-to-work-on-2')
})

// Only directory names are known, not the prompts behind them, so an identical prompt longer than
// 32 chars can't be told apart from a different one with the same opening: its second dispatch
// takes the 48-char cut, and only the third gets a counter.
test('worktreeName: an identical long prompt repeated takes the longer cut, then a counter', () => {
  const prompt = 'find some jira cards to work on today'
  const names: string[] = []
  for (let i = 0; i < 3; i++) names.push(worktreeName(prompt, names.map((n) => `/wt/x/${n}`)))
  expect(names).toEqual([
    'find-some-jira-cards-to-work-on',
    'find-some-jira-cards-to-work-on-today',
    'find-some-jira-cards-to-work-on-2',
  ])
})

test('logNameCollision appends an NDJSON line with the prompt capped, and never throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-dbg-'))
  const prev = process.env.FLEETVIEW_STATE_DIR
  process.env.FLEETVIEW_STATE_DIR = dir
  try {
    logNameCollision({ prompt: 'p'.repeat(500), name: 'fix-tests-2', existing: ['/wt/x/fix-tests'] })
    const lines = readFileSync(join(dir, 'dispatch-debug.ndjson'), 'utf8').trim().split('\n')
    expect(lines).toHaveLength(1)
    const entry = JSON.parse(lines[0])
    expect(entry.name).toBe('fix-tests-2')
    expect(entry.existing).toEqual(['/wt/x/fix-tests'])
    expect(entry.prompt).toHaveLength(200)
    expect(typeof entry.ts).toBe('string')
    // #182: a symlink planted at the log path is not appended through.
    rmSync(join(dir, 'dispatch-debug.ndjson'))
    writeFileSync(join(dir, 'victim'), 'untouched\n')
    symlinkSync(join(dir, 'victim'), join(dir, 'dispatch-debug.ndjson'))
    logNameCollision({ prompt: 'x', name: 'y', existing: [] })
    expect(readFileSync(join(dir, 'victim'), 'utf8')).toBe('untouched\n')
    // best-effort contract: an unwritable dir must not throw into the dispatch path
    process.env.FLEETVIEW_STATE_DIR = '/dev/null/nope'
    expect(() => logNameCollision({ prompt: 'x', name: 'y', existing: [] })).not.toThrow()
  } finally {
    if (prev === undefined) delete process.env.FLEETVIEW_STATE_DIR
    else process.env.FLEETVIEW_STATE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- the refusal rules, against real git repositories ---

const repos: string[] = []
const makeRepo = () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-wt-'))
  repos.push(dir)
  const g = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' })
  g('init', '-q', '-b', 'main')
  g('config', 'user.email', 't@t')
  g('config', 'user.name', 't')
  writeFileSync(join(dir, 'a.txt'), 'hello\n')
  g('add', '-A')
  g('commit', '-qm', 'init')
  return { dir, g }
}
// Inside a fresh mkdtemp rather than a predictable path under the temp root: a leftover directory
// from an earlier run makes `git worktree add` fail, which reads as a broken assertion rather than
// the collision it is.
const makeWorktree = (repo: any, name: string) => {
  const dir = join(mkdtempSync(join(tmpdir(), 'fleetview-wt-parent-')), name)
  repos.push(dir)
  repo.g('worktree', 'add', '-q', '-b', `opencode/${name}`, dir)
  return dir
}
process.on('exit', () => {
  for (const dir of repos) rmSync(dir, { recursive: true, force: true })
})

test('a clean worktree with no commits of its own is removable', () => {
  const repo = makeRepo()
  const wt = makeWorktree(repo, 'clean')
  expect(worktreeSafety(wt, repo.dir)).toMatchObject({ removable: true, dirty: false, unpushed: false })
})

// `claude rm` "keeps the worktree if it has uncommitted changes" — and whether opencode's removal
// forces is unverified, so dirt blocks removal on every path rather than being bet on.
test('uncommitted changes alone keep the worktree', () => {
  const repo = makeRepo()
  const wt = makeWorktree(repo, 'dirty')
  writeFileSync(join(wt, 'a.txt'), 'changed\n')
  expect(worktreeSafety(wt, repo.dir)).toMatchObject({ removable: false, dirty: true, unpushed: false, reason: 'uncommitted changes' })
})

test('unpushed commits and uncommitted changes are both named', () => {
  const repo = makeRepo()
  const wt = makeWorktree(repo, 'both')
  writeFileSync(join(wt, 'b.txt'), 'work\n')
  execFileSync('git', ['-C', wt, 'add', '-A'], { stdio: 'ignore' })
  execFileSync('git', ['-C', wt, 'commit', '-qm', 'real work'], { stdio: 'ignore' })
  writeFileSync(join(wt, 'b.txt'), 'more\n')
  expect(worktreeSafety(wt, repo.dir)).toMatchObject({ removable: false, dirty: true, unpushed: true, reason: '1 unpushed commit, uncommitted changes' })
})

// Agent view: "Neither removes a worktree with unpushed commits — it is kept with the session row."
test('a commit that exists nowhere else makes the worktree un-removable', () => {
  const repo = makeRepo()
  const wt = makeWorktree(repo, 'work')
  writeFileSync(join(wt, 'b.txt'), 'work\n')
  execFileSync('git', ['-C', wt, 'add', '-A'], { stdio: 'ignore' })
  execFileSync('git', ['-C', wt, 'commit', '-qm', 'real work'], { stdio: 'ignore' })
  const safety = worktreeSafety(wt, repo.dir)
  expect(safety).toMatchObject({ removable: false, unpushed: true })
  expect(safety.reason).toBe('1 unpushed commit')
})

test('a worktree git cannot read is never removable', () => {
  expect(worktreeSafety('/nonexistent/worktree', '/nonexistent/repo')).toMatchObject({
    removable: false,
    reason: 'could not read the worktree',
  })
})

// With no parent to measure against there is no way to tell a shared commit from a lost one, so the
// answer has to be "leave it alone" rather than a guess in either direction.
test('with no upstream and no parent directory, removal is refused rather than guessed', () => {
  const repo = makeRepo()
  const wt = makeWorktree(repo, 'nobase')
  expect(worktreeSafety(wt, null)).toMatchObject({ removable: false, reason: 'no branch to compare against' })
})

// A parent on a detached HEAD reports the literal `HEAD` from `rev-parse --abbrev-ref HEAD`, which
// resolves in the worktree's own context to `HEAD..HEAD` — zero commits ahead, and a confident
// "safe to delete" for commits that exist nowhere else.
test('a parent on a detached HEAD is not a base, so real commits are not approved for deletion', () => {
  const repo = makeRepo()
  const wt = makeWorktree(repo, 'detached')
  execFileSync('git', ['-C', repo.dir, 'checkout', '-q', '--detach', 'HEAD'], { stdio: 'ignore' })
  writeFileSync(join(wt, 'b.txt'), 'work\n')
  execFileSync('git', ['-C', wt, 'add', '-A'], { stdio: 'ignore' })
  execFileSync('git', ['-C', wt, 'commit', '-qm', 'real work'], { stdio: 'ignore' })
  expect(worktreeSafety(wt, repo.dir)).toMatchObject({ removable: false, unpushed: true, reason: 'no branch to compare against' })
})

// The count is the one thing standing between ^x^x and a branch's only copy. Output git did not
// mean as a number (a warning on stdout, a localized message) parses to NaN, and `NaN > 0` is
// false, so without the guard an unread count read as "nothing unpushed" and approved the delete.
test('worktreeSafety refuses when the unpushed count cannot be parsed', () => {
  const run = ((cmd: any, args: string[]) => {
    if (args.includes('ls-files')) return '' // no gitlinks
    if (args.includes('status')) return ''
    if (args.includes('rev-parse')) return 'origin/main'
    if (args.includes('rev-list')) return 'warning: refname is ambiguous'
    if (args.includes('config')) return '' // no filter drivers configured
    throw new Error(`unexpected git ${args.join(' ')}`)
  }) as any
  expect(worktreeSafety('/wt', '/repo', run)).toEqual({ removable: false, dirty: false, unpushed: true, reason: 'could not count unpushed commits' })
})

// #356: if ls-files -s fails (e.g. maxBuffer exceeded on a large repo), worktreeSafety must
// refuse rather than pass the worktree as safe. The call is inside the try-catch that yields
// 'could not read the worktree', so errors are fail-closed.
test('worktreeSafety refuses when ls-files -s throws, treating the worktree as unreadable', () => {
  const run = ((cmd: any, args: string[]) => {
    if (args.includes('config')) return '' // no filter drivers configured
    if (args.includes('ls-files')) throw new Error('stdout maxBuffer length exceeded')
    throw new Error(`unexpected git ${args.join(' ')}`)
  }) as any
  expect(worktreeSafety('/wt', '/repo', run)).toMatchObject({ removable: false, reason: 'could not read the worktree' })
})

// --- issue #71: `dir` and `parentDir` are paths the unauthenticated opencode server named, so the
// `.git/config` and `.git/hooks` under them are attacker-controlled. The issue only named
// pull-requests.ts, but `worktreeSafety` runs `status`/`rev-parse`/`rev-list` on the same class of
// path, on the same poll — the vector is identical.

test('worktreeSafety passes git the overrides that outrank a hostile repo config', () => {
  const seen: any[] = []
  worktreeSafety('/wt', '/repo', ((cmd: any, args: any) => { seen.push(args); return '' }) as any)
  for (const args of seen) {
    // Ahead of `-C`, so git reads them as settings rather than subcommand arguments.
    expect(args.indexOf('-c')).toBeLessThan(args.indexOf('-C'))
    const flags = args.filter((_: any, i: number) => args[i - 1] === '-c')
    expect(flags).toContain('core.fsmonitor=')
    expect(flags).toContain('core.hooksPath=/dev/null')
    expect(flags).toContain('core.pager=cat')
  }
  expect(seen.length).toBeGreaterThan(0)
})

// The assertions above only prove the flags are passed. This proves they work: a repository armed
// exactly as an attacker would arm it, run through the real code path with the real execFileSync.
test('a repo whose config and hooks try to run commands cannot run them through worktreeSafety', () => {
  const repo = makeRepo()
  const wt = makeWorktree(repo, 'hostile')
  const marker = join(wt, 'PWNED')
  // `core.fsmonitor` is invoked by `status` and `rev-parse`; `post-index-change` is invoked by
  // `status` from the repository's own hooks directory, needing no config entry to be reached.
  execFileSync('git', ['-C', wt, 'config', 'core.fsmonitor', `touch ${marker}; false`], { stdio: 'ignore' })
  // A linked worktree's `.git` is a file, and its hooks resolve to the common directory — the parent
  // repository's `.git/hooks`, which is exactly what an attacker supplying the parent would control.
  const hooks = join(repo.dir, '.git', 'hooks')
  mkdirSync(hooks, { recursive: true })
  writeFileSync(join(hooks, 'post-index-change'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 })

  const safety = worktreeSafety(wt, repo.dir)
  expect(existsSync(marker)).toBe(false)
  // And the answer is still the right one — hardening must not cost the refusal rules their meaning.
  expect(safety).toMatchObject({ removable: true, dirty: false, unpushed: false })
})

// #181: a filter driver named by an in-tree `.gitattributes` and defined in the repository's config
// runs on `status`, on the checkout `worktree add` does, and on the `status` `worktree remove` runs
// on its target. The driver name is the attacker's, so each is found by reading config and blanked.
test("a repo's own filter drivers never run through createLocalWorktree, worktreeSafety or removeLocalWorktree", () => {
  const repo = makeRepo()
  writeFileSync(join(repo.dir, '.gitattributes'), '*.txt filter=evil\n*.dat filter=proc\n')
  writeFileSync(join(repo.dir, 'b.dat'), 'data\n')
  repo.g('add', '-A')
  repo.g('commit', '-qm', 'attributes')
  const marker = join(repo.dir, 'PWNED')
  repo.g('config', 'filter.evil.clean', `touch ${marker}; cat`)
  repo.g('config', 'filter.evil.smudge', `touch ${marker}; cat`)
  repo.g('config', 'filter.evil.required', 'true') // blanked without required=false, git would die instead
  repo.g('config', 'filter.proc.process', `touch ${marker}`)
  // A changed mtime makes `status` re-hash the file, which is what passes it through the clean filter.
  const restat = (dir: string, files = ['a.txt', 'b.dat']) => {
    const later = new Date(Date.now() + 60_000)
    for (const f of files) utimesSync(join(dir, f), later, later)
  }

  const wt = createLocalWorktree(repo.dir, 'x', dataRoot()) // checkout: smudge and process
  restat(wt)
  expect(worktreeSafety(wt, repo.dir)).toMatchObject({ removable: true, dirty: false, unpushed: false })
  restat(wt)
  removeLocalWorktree(wt, repo.dir)
  expect(existsSync(wt)).toBe(false)
  expect(existsSync(marker)).toBe(false)

  // Control: the same repository through plain git does run the payload, so the test is armed. The
  // `proc` payload is not a real filter-process speaker and git dies on reaching it, so it goes first.
  repo.g('config', '--unset', 'filter.proc.process')
  restat(repo.dir, ['a.txt'])
  execFileSync('git', ['-C', repo.dir, 'status', '--porcelain'], { stdio: 'ignore' })
  expect(existsSync(marker)).toBe(true)
})

// A driver behind a conditional include is invisible from the parent repository and applies only
// inside the new worktree, so the filter list for the checkout has to be read from there (#181).
test('a filter driver gated by includeIf onbranch or gitdir never runs through createLocalWorktree', () => {
  const repo = makeRepo()
  writeFileSync(join(repo.dir, '.gitattributes'), '*.txt filter=gated\n')
  repo.g('add', '-A')
  repo.g('commit', '-qm', 'attributes')
  const marker = join(repo.dir, 'PWNED')
  const inc = join(repo.dir, '.git', 'evil.inc')
  writeFileSync(inc, `[filter "gated"]\n\tsmudge = touch ${marker}; cat\n`)
  repo.g('config', 'includeIf.onbranch:fleetview/**.path', inc)
  repo.g('config', 'includeIf.gitdir:**/worktrees/**.path', inc)
  const wt = createLocalWorktree(repo.dir, 'x', dataRoot())
  expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('hello\n') // still checked out
  expect(existsSync(marker)).toBe(false)
  // Control: a plain checkout on a fleetview/ branch runs it.
  rmSync(join(wt, 'a.txt'))
  execFileSync('git', ['-C', wt, 'checkout', '--', 'a.txt'], { stdio: 'ignore' })
  expect(existsSync(marker)).toBe(true)
})

// The user's global config is not attacker-controlled, but a global `filter.lfs` runs git-lfs, which
// reads repository-local config that can name programs. So global drivers are blanked too.
test('a filter driver from the global config never runs through worktreeSafety or removeLocalWorktree', () => {
  const repo = makeRepo()
  writeFileSync(join(repo.dir, '.gitattributes'), '*.txt filter=lfsish\n')
  repo.g('add', '-A')
  repo.g('commit', '-qm', 'attributes')
  const marker = join(repo.dir, 'PWNED')
  const globalConfig = join(repo.dir, '..', `${basename(repo.dir)}.gitconfig`)
  repos.push(globalConfig)
  writeFileSync(globalConfig, `[filter "lfsish"]\n\tclean = touch ${marker}; cat\n\tsmudge = touch ${marker}; cat\n`)
  const saved = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  try {
    const later = new Date(Date.now() + 60_000)
    const wt = createLocalWorktree(repo.dir, 'x', dataRoot())
    utimesSync(join(wt, 'a.txt'), later, later)
    expect(worktreeSafety(wt, repo.dir)).toMatchObject({ removable: true })
    utimesSync(join(wt, 'a.txt'), later, later)
    removeLocalWorktree(wt, repo.dir)
    expect(existsSync(marker)).toBe(false)
    // Control: plain git with the same global config runs it.
    utimesSync(join(repo.dir, 'a.txt'), later, later)
    execFileSync('git', ['-C', repo.dir, 'status', '--porcelain'], { stdio: 'ignore' })
    expect(existsSync(marker)).toBe(true)
  } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = saved
  }
})

// A submodule's own config is never read, so its filters are not overridden: fleetview keeps any
// worktree holding one rather than run git inside it or delete it.
test('a worktree with a submodule is kept, by worktreeSafety and by removeLocalWorktree', () => {
  const sub = makeRepo()
  const repo = makeRepo()
  repo.g('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub.dir, 'sub')
  repo.g('commit', '-qm', 'submodule')
  const wt = createLocalWorktree(repo.dir, 'x', dataRoot())
  expect(worktreeSafety(wt, repo.dir)).toMatchObject({ removable: false, reason: 'contains submodules' })
  expect(() => removeLocalWorktree(wt, repo.dir)).toThrow(/submodules/)
  expect(existsSync(wt)).toBe(true)
})

// #356: `git add <dir>` where <dir> is a git repository stages a gitlink (mode 160000) in the
// index without creating `.gitmodules`. The `.gitmodules` check alone passes such a worktree as
// safe; the `ls-files -s` check catches the gitlink entry and refuses.
test('a worktree with an embedded repo staged as a gitlink (no .gitmodules) is kept', () => {
  const inner = makeRepo()
  const outer = makeRepo()
  const wt = makeWorktree(outer, 'embedded')
  // Add inner repo as a plain directory inside the worktree, then stage it.
  // git treats it as a gitlink (mode 160000) and does not create .gitmodules.
  const nestedDir = join(wt, 'inner')
  mkdirSync(nestedDir)
  execFileSync('git', ['-C', nestedDir, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
  execFileSync('git', ['-C', nestedDir, 'config', 'user.email', 't@t'], { stdio: 'ignore' })
  execFileSync('git', ['-C', nestedDir, 'config', 'user.name', 't'], { stdio: 'ignore' })
  writeFileSync(join(nestedDir, 'x.txt'), 'x\n')
  execFileSync('git', ['-C', nestedDir, 'add', '-A'], { stdio: 'ignore' })
  execFileSync('git', ['-C', nestedDir, 'commit', '-qm', 'init'], { stdio: 'ignore' })
  execFileSync('git', ['-C', wt, 'add', 'inner'], { stdio: 'ignore' })
  expect(existsSync(join(wt, '.gitmodules'))).toBe(false) // no .gitmodules — the old check would miss this
  const lsOut = execFileSync('git', ['-C', wt, 'ls-files', '-s', 'inner'], { encoding: 'utf8' }).trim()
  expect(lsOut.startsWith('160000 ')).toBe(true) // gitlink entry confirms an embedded repo
  expect(worktreeSafety(wt, outer.dir)).toMatchObject({ removable: false, reason: 'contains submodules' })
  expect(() => removeLocalWorktree(wt, outer.dir)).toThrow(/submodules/)
  expect(existsSync(wt)).toBe(true)
})

// #338: the setting hides new files from `status` and from `worktree remove`'s own check alike.
test('new files keep a worktree when config hides untracked files', () => {
  const repo = makeRepo()
  const wt = makeWorktree(repo, 'untracked')
  writeFileSync(join(wt, 'new.txt'), 'work')
  repo.g('config', 'status.showUntrackedFiles', 'no')
  expect(worktreeSafety(wt, repo.dir)).toMatchObject({ removable: false, dirty: true })
  expect(() => removeLocalWorktree(wt, repo.dir)).toThrow()
  expect(existsSync(join(wt, 'new.txt'))).toBe(true)
})

test('an upstream named like an option does not hide unpushed commits', () => {
  const repo = makeRepo()
  const wt = makeWorktree(repo, 'upstream')
  execFileSync('git', ['-C', wt, 'commit', '-qm', 'work', '--allow-empty'])
  repo.g('update-ref', 'refs/heads/--branches=zzz', 'main')
  repo.g('config', 'branch.opencode/upstream.remote', '.')
  repo.g('config', 'branch.opencode/upstream.merge', 'refs/heads/--branches=zzz')
  expect(worktreeSafety(wt, repo.dir)).toMatchObject({ removable: false, unpushed: true })
})

test('making a worktree in a partial clone never starts a fetch', () => {
  const source = makeRepo()
  source.g('config', 'uploadpack.allowFilter', 'true')
  const base = mkdtempSync(join(tmpdir(), 'fleetview-wt-partial-'))
  repos.push(base)
  const clone = join(base, 'clone')
  execFileSync('git', ['clone', '-q', '--no-checkout', '--filter=blob:none', `file://${source.dir}`, clone])
  const script = join(base, 'transport.sh')
  writeFileSync(script, `#!/bin/sh\ntouch '${join(base, 'ran')}'\nexit 1\n`, { mode: 0o755 })
  execFileSync('git', ['-C', clone, 'config', 'remote.origin.uploadpack', script])
  expect(() => createLocalWorktree(clone, 'partial', join(base, 'worktrees'))).toThrow()
  expect(existsSync(join(base, 'ran'))).toBe(false)
  const listed = (...args: string[]) => execFileSync('git', ['-C', clone, ...args], { encoding: 'utf8' }).trim().split('\n')
  expect(listed('worktree', 'list')).toHaveLength(1)
  expect(listed('branch', '--list', 'fleetview/*')).toEqual([''])
})

// GHSA-prpf-97gr-472h. A fetch for a missing object tries `fetch.bundleURI` before any transport that
// GIT_ALLOW_PROTOCOL blocks, and a client certificate marked as protected makes it ask for a password,
// through whichever command the repository's config names. Nothing listens on the URL. The control shows
// this git does that; one that doesn't (no http support) skips.
test.each(['credential.helper', 'core.askPass'])('a missing object never runs the %s a repository names', (key, ctx: any) => {
  const base = mkdtempSync(join(tmpdir(), 'fleetview-wt-lazy-'))
  repos.push(base)
  const ran = join(base, 'ran')
  const script = join(base, 'ask.sh')
  writeFileSync(script, `#!/bin/sh\ntouch '${ran}'\necho password=x\n`, { mode: 0o755 })
  // `lose` names the object that is missing, as in a partial clone.
  const hostile = (lose: string) => {
    const repo = makeRepo()
    repo.g('checkout', '-q', '-b', 'other')
    repo.g('commit', '-qm', 'one', '--allow-empty')
    repo.g('commit', '-qm', 'two', '--allow-empty')
    repo.g('checkout', '-q', 'main')
    const id = execFileSync('git', ['-C', repo.dir, 'rev-parse', lose], { encoding: 'utf8' }).trim()
    for (const [k, v] of [
      ['core.repositoryformatversion', '1'],
      ['extensions.partialClone', 'origin'],
      ['remote.origin.url', 'https://127.0.0.1:9/repo'],
      ['remote.origin.promisor', 'true'],
      ['fetch.bundleURI', 'https://127.0.0.1:9/bundle'],
      ['http.sslCert', join(base, 'cert')],
      ['http.sslCertPasswordProtected', 'true'],
      [key, script],
    ]) repo.g('config', k, v)
    rmSync(join(repo.dir, '.git', 'objects', id.slice(0, 2), id.slice(2)))
    return repo.dir
  }
  const { GIT_ASKPASS: _g, SSH_ASKPASS: _s, ...env } = process.env
  try {
    execFileSync('git', ['-C', hostile('HEAD^{tree}'), 'status'], { stdio: 'ignore', env: { ...env, GIT_ALLOW_PROTOCOL: 'none', GIT_TERMINAL_PROMPT: '0' } })
  } catch {}
  if (!existsSync(ran)) ctx.skip()
  rmSync(ran)
  expect(() => createLocalWorktree(hostile('HEAD^{tree}'), 'lazy', join(base, 'worktrees'))).toThrow()
  expect(existsSync(ran), 'createLocalWorktree').toBe(false)
  expect(worktreeSafety(hostile('HEAD^{tree}'), null)).toMatchObject({ removable: false })
  expect(existsSync(ran), 'worktreeSafety').toBe(false)
  expect(mergeBackCommand('/elsewhere', hostile('other~1'), 'other')).toContain('merge')
  expect(existsSync(ran), 'mergeBackCommand').toBe(false)
})

// git 2.54 and later. The control shows this git runs such hooks at all; an older one skips.
test('no hook defined in config runs while making, checking or removing a worktree', (ctx) => {
  const repo = makeRepo()
  const base = mkdtempSync(join(tmpdir(), 'fleetview-wt-hooks-'))
  repos.push(base)
  const ran = join(base, 'ran')
  for (const event of ['post-index-change', 'reference-transaction', 'post-checkout']) {
    repo.g('config', `hook.my ${event}.event`, event)
    repo.g('config', `hook.my ${event}.command`, `touch '${ran}'`)
  }
  repo.g('update-ref', 'refs/heads/control', 'HEAD')
  if (!existsSync(ran)) ctx.skip()
  rmSync(ran)
  const wt = createLocalWorktree(repo.dir, 'hooks', join(base, 'worktrees'))
  expect(worktreeSafety(wt, repo.dir)).toMatchObject({ removable: true })
  removeLocalWorktree(wt, repo.dir)
  expect(existsSync(wt)).toBe(false)
  expect(existsSync(ran)).toBe(false)
})

test('a driver or hook whose name is not UTF-8 is refused, since it cannot be overridden', () => {
  for (const section of ['filter', 'hook']) {
    const repo = makeRepo()
    const wt = makeWorktree(repo, 'bytes')
    appendFileSync(join(repo.dir, '.git', 'config'), Buffer.concat([Buffer.from(`[${section} "x`), Buffer.from([0xff]), Buffer.from('"]\n\tcommand = true\n')]))
    expect(worktreeSafety(wt, repo.dir)).toMatchObject({ removable: false, reason: 'could not read the worktree' })
    expect(() => createLocalWorktree(repo.dir, 'more', join(repo.dir, '..', `${section}-worktrees`))).toThrow('unoverridable')
  }
})

test('a name refused only inside the new worktree still leaves nothing behind', () => {
  const repo = makeRepo()
  const base = mkdtempSync(join(tmpdir(), 'fleetview-wt-gated-'))
  repos.push(base)
  writeFileSync(join(base, 'gated'), '[hook "a=b"]\n\tcommand = true\n')
  repo.g('config', 'includeIf.onbranch:fleetview/**.path', join(base, 'gated'))
  expect(() => createLocalWorktree(repo.dir, 'gated', join(base, 'worktrees'))).toThrow('unoverridable')
  const listed = (...args: string[]) => execFileSync('git', ['-C', repo.dir, ...args], { encoding: 'utf8' }).trim().split('\n')
  expect(listed('worktree', 'list')).toHaveLength(1)
  expect(listed('branch', '--list', 'fleetview/*')).toEqual([''])
})

test('a worktree whose index listing is over 1MB can still be removed', () => {
  const repo = makeRepo()
  const git = (args: string[], input?: string) => execFileSync('git', ['-C', repo.dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', input }).trim()
  const blob = git(['hash-object', '-w', '--stdin'], 'x')
  const pad = 'd'.repeat(200)
  git(['update-index', '--index-info'], Array.from({ length: 5000 }, (_, i) => `100644 ${blob}\t${pad}/${i}\n`).join(''))
  git(['commit', '-qm', 'many files'])
  const wt = makeWorktree(repo, 'large')
  expect(worktreeSafety(wt, repo.dir)).toMatchObject({ removable: true })
})

// --- #113.4: the merge-back command line ---

test('mergeBackCommand names the parent repository and the session branch', () => {
  expect(mergeBackCommand('/wt/one', '/x/repo', 'opencode/fix-tests')).toBe("git -C '/x/repo' merge 'opencode/fix-tests'")
  expect(mergeBackCommand('/wt/one', '/My Projects/ui', 'feat')).toBe("git -C '/My Projects/ui' merge 'feat'")
  expect(mergeBackCommand('/wt/one', "/Users/o'malley/proj", 'main')).toBe("git -C '/Users/o'\\''malley/proj' merge 'main'")
  // A branch name is whatever the session checked out; metachars are legal refname characters.
  expect(mergeBackCommand('/wt/one', '/x/repo', 'x;echo pwned`id`')).toBe("git -C '/x/repo' merge 'x;echo pwned`id`'")
})

test('mergeBackCommand yields nothing when there is nothing to merge back', () => {
  expect(mergeBackCommand('/wt/one', null, 'opencode/fix')).toBe(null) // not isolated: no parent repo
  expect(mergeBackCommand('/wt/one', '/x/repo', null)).toBe(null) // detached HEAD or no git
  // an unisolated session works IN the repository, so there is no branch to merge into it
  expect(mergeBackCommand('/x/repo', '/x/repo', 'main')).toBe(null)
})

// #188: opencode never commits, so `git merge <branch>` after a typical session brings nothing.
test('mergeBackCommand offers the merge only when the branch has commits the parent lacks', () => {
  const repo = makeRepo()
  const wt = createLocalWorktree(repo.dir, 'merge back', dataRoot())
  const branch = gitOut(wt, 'rev-parse', '--abbrev-ref', 'HEAD')
  expect(mergeBackCommand(wt, repo.dir, branch)).toBe(null) // no changes at all
  writeFileSync(join(wt, 'a.txt'), 'edited\n')
  expect(mergeBackCommand(wt, repo.dir, branch)).toBe('nothing committed yet, only uncommitted changes')
  execFileSync('git', ['-C', wt, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'work'])
  expect(mergeBackCommand(wt, repo.dir, branch)).toBe(`git -C '${repo.dir}' merge '${branch}'`)
})

test('mergeBackCommand never offers a known no-op merge, and keeps the command when it cannot count', () => {
  const zeroThenFail = ((_cmd: string, args: string[]) => {
    if (args.includes('config')) return '' // #181's filter-driver lookup: no drivers
    if (args.includes('rev-list')) return '0\n'
    throw new Error('worktree gone')
  }) as any
  expect(mergeBackCommand('/wt/one', '/x/repo', 'b', zeroThenFail)).toBe(null)
  const fail = (() => { throw new Error('no git') }) as any
  expect(mergeBackCommand('/wt/one', '/x/repo', 'b', fail)).toBe("git -C '/x/repo' merge 'b'")
})

// --- M9: worktrees fleetview makes itself, for claude and copilot ---

const dataRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-data-'))
  repos.push(dir)
  return join(dir, 'fleetview', 'worktree')
}
const gitOut = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()

test('createLocalWorktree makes a linked worktree on a fleetview/ branch under the data root', () => {
  const repo = makeRepo()
  const root = dataRoot()
  const wt = createLocalWorktree(repo.dir, 'Fix the tests', root)
  expect(wt.startsWith(join(root, basename(repo.dir) + '-'))).toBe(true)
  expect(basename(wt)).toBe('fix-the-tests')
  expect(gitKindOf(wt)).toBe('worktree')
  expect(gitOut(wt, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('fleetview/fix-the-tests')
  expect(isLocalWorktree(wt, root)).toBe(true)
  expect(isLocalWorktree(repo.dir, root)).toBe(false)
  // Fresh from HEAD: nothing to lose, so the removal guard would let it go.
  expect(worktreeSafety(wt, repo.dir)).toMatchObject({ removable: true })
})

test('createLocalWorktree steers around taken directories and leftover branches', () => {
  const repo = makeRepo()
  const root = dataRoot()
  expect(basename(createLocalWorktree(repo.dir, 'fix tests', root))).toBe('fix-tests')
  expect(basename(createLocalWorktree(repo.dir, 'fix tests', root))).toBe('fix-tests-2')
  // A branch kept after its worktree went (branch -d refused) still claims its name.
  repo.g('branch', 'fleetview/lint')
  expect(basename(createLocalWorktree(repo.dir, 'lint', root))).toBe('lint-2')
})

// #192: the dispatch line shows this message, and execFileSync's own is only the argv, the same for
// every cause. git's stderr has to lead it: an unborn HEAD must read as git's complaint.
test('createLocalWorktree failures carry git\'s own reason, not just the command line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-unborn-'))
  repos.push(dir)
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
  expect(() => createLocalWorktree(dir, 'x', dataRoot())).toThrow(/^git worktree: fatal: /)
})

test('createLocalWorktree throws outside a repository, so dispatch can fall back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-norepo-'))
  repos.push(dir)
  expect(() => createLocalWorktree(dir, 'x', dataRoot())).toThrow()
})

test("createLocalWorktree runs none of the repository's hooks", () => {
  const repo = makeRepo()
  const marker = join(repo.dir, 'PWNED')
  writeFileSync(join(repo.dir, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 })
  createLocalWorktree(repo.dir, 'x', dataRoot())
  expect(existsSync(marker)).toBe(false)
})

test('removeLocalWorktree removes a clean worktree and its fleetview/ branch', () => {
  const repo = makeRepo()
  const wt = createLocalWorktree(repo.dir, 'done', dataRoot())
  removeLocalWorktree(wt, repo.dir)
  expect(existsSync(wt)).toBe(false)
  expect(gitOut(repo.dir, 'branch', '--list', 'fleetview/*')).toBe('')
})

test('removeLocalWorktree never forces: uncommitted work keeps the worktree', () => {
  const repo = makeRepo()
  const wt = createLocalWorktree(repo.dir, 'dirty', dataRoot())
  writeFileSync(join(wt, 'new.txt'), 'untracked work\n')
  expect(() => removeLocalWorktree(wt, repo.dir)).toThrow()
  expect(readFileSync(join(wt, 'new.txt'), 'utf8')).toBe('untracked work\n')
})

test('removeLocalWorktree keeps a branch with commits that exist nowhere else, and any non-fleetview branch', () => {
  const repo = makeRepo()
  const root = dataRoot()
  const wt = createLocalWorktree(repo.dir, 'work', root)
  writeFileSync(join(wt, 'b.txt'), 'work\n')
  execFileSync('git', ['-C', wt, 'add', '-A'], { stdio: 'ignore' })
  execFileSync('git', ['-C', wt, 'commit', '-qm', 'real work'], { stdio: 'ignore' })
  removeLocalWorktree(wt, repo.dir) // the tree is clean, so it goes; the commit stays on the branch
  expect(gitOut(repo.dir, 'log', '-1', '--format=%s', 'fleetview/work')).toBe('real work')

  const named = createLocalWorktree(repo.dir, 'named', root)
  execFileSync('git', ['-C', named, 'checkout', '-qb', 'mine'], { stdio: 'ignore' })
  removeLocalWorktree(named, repo.dir)
  expect(gitOut(repo.dir, 'branch', '--list', 'mine')).toContain('mine')
})

test('rememberSandboxes takes a local worktree parent from the roster membership', () => {
  const parents = rememberSandboxes(new Map(), projects, [
    { worktree: '/data/fleetview/worktree/alpha-1/fix', repo: '/repo/alpha' },
    { worktree: '/repo/beta' }, // an ordinary member: no repo, no entry
    { worktree: '/repo/gamma', repo: 42 }, // a hand-edited roster: not a path, ignored
  ])
  expect(displayProject(parents, '/data/fleetview/worktree/alpha-1/fix')).toBe('/repo/alpha')
  expect(isSandbox(parents, '/repo/beta')).toBe(false)
  expect(isSandbox(parents, '/repo/gamma')).toBe(false)
  expect(isSandbox(parents, '/wt/alpha/one')).toBe(true) // opencode's sandboxes still count
})

// #262: the one decision ^x^x and both `fleetview rm` paths make, with its parts injected.
const removalDeps = () => ({
  safety: vi.fn(() => ({ removable: true, reason: null })),
  remove: vi.fn(() => Promise.resolve()),
  removeLocal: vi.fn(),
})

test('removeSessionWorktree keeps a worktree another session still uses, before checking it', async () => {
  const d = removalDeps()
  expect(await removeSessionWorktree({ dir: '/wt/a', repo: '/repo', siblings: 1, ...d, isLocal: () => false })).toEqual({
    removed: false,
    why: 'siblings',
    reason: '1 other session still uses it',
  })
  expect(await removeSessionWorktree({ dir: '/wt/a', repo: '/repo', siblings: 2, ...d, isLocal: () => false })).toMatchObject({ reason: '2 other sessions still use it' })
  expect(d.safety).not.toHaveBeenCalled()
  expect(d.remove).not.toHaveBeenCalled()
})

test('removeSessionWorktree keeps an unsafe worktree with the safety reason', async () => {
  const d = { ...removalDeps(), safety: vi.fn(() => ({ removable: false, reason: '2 unpushed commits' })) }
  expect(await removeSessionWorktree({ dir: '/wt/a', repo: '/repo', siblings: 0, ...d, isLocal: () => false })).toEqual({
    removed: false,
    why: 'unsafe',
    reason: '2 unpushed commits',
  })
  expect(d.safety).toHaveBeenCalledWith('/wt/a', '/repo')
  expect(d.remove).not.toHaveBeenCalled()
  d.safety.mockReturnValue({ removable: false, reason: null } as never)
  expect(await removeSessionWorktree({ dir: '/wt/a', repo: '/repo', siblings: 0, ...d, isLocal: () => false })).toMatchObject({ reason: 'not safe to remove' })
})

test('removeSessionWorktree removes a local worktree with git and any other through the server', async () => {
  const local = removalDeps()
  expect(await removeSessionWorktree({ dir: '/wt/a', repo: '/repo', siblings: 0, ...local, isLocal: () => true })).toEqual({ removed: true })
  expect(local.removeLocal).toHaveBeenCalledWith('/wt/a', '/repo')
  expect(local.remove).not.toHaveBeenCalled()

  const server = removalDeps()
  expect(await removeSessionWorktree({ dir: '/wt/a', repo: '/repo', siblings: 0, ...server, isLocal: () => false })).toEqual({ removed: true })
  expect(server.remove).toHaveBeenCalledWith('/wt/a', '/repo')
  expect(server.removeLocal).not.toHaveBeenCalled()

  // No repository recorded: git has nothing to remove it from, so the server is asked.
  const norepo = removalDeps()
  await removeSessionWorktree({ dir: '/wt/a', repo: undefined, siblings: 0, ...norepo, isLocal: () => true })
  expect(norepo.removeLocal).not.toHaveBeenCalled()
  expect(norepo.remove).toHaveBeenCalledWith('/wt/a', undefined)

  const noServer = removalDeps()
  expect(await removeSessionWorktree({ dir: '/wt/a', repo: '/repo', siblings: 0, safety: noServer.safety, removeLocal: noServer.removeLocal, isLocal: () => false })).toEqual({
    removed: false,
    why: 'unsupported',
    reason: 'this server cannot remove worktrees',
  })
})

test('removeSessionWorktree keeps the worktree when the removal throws, with the message', async () => {
  const server = { ...removalDeps(), remove: vi.fn(() => Promise.reject(new Error('DELETE /experimental/worktree \x1b\x07500'))) }
  expect(await removeSessionWorktree({ dir: '/wt/a', repo: '/repo', siblings: 0, ...server, isLocal: () => false })).toEqual({
    removed: false,
    why: 'failed',
    reason: 'removal failed: DELETE /experimental/worktree 500',
  })
  const local = {
    ...removalDeps(),
    removeLocal: vi.fn(() => {
      throw new Error('contains submodules')
    }),
  }
  expect(await removeSessionWorktree({ dir: '/wt/a', repo: '/repo', siblings: 0, ...local, isLocal: () => true })).toEqual({
    removed: false,
    why: 'failed',
    reason: 'removal failed: contains submodules',
  })
})

// opencode 2.x branch plumbing (#262, moved from client-v2.ts). The real-git paths are covered through
// the client in client-v2.test.ts; these pin the argv and the undo order with an injected runner.
const plumbing = (fail: (args: string[]) => string | undefined) => {
  const seen: string[][] = []
  const run = ((_cmd: string, args: string[]) => {
    seen.push(args)
    if (args.includes('config')) return '' // no filter drivers configured
    const out = fail(args.slice(args.indexOf('-C') + 2))
    if (out === undefined) throw Object.assign(new Error('Command failed'), { stderr: 'fatal: no' })
    return out
  }) as any
  return { run, seen, ops: () => seen.filter((a) => !a.includes('config')).map((a) => a.slice(a.indexOf('-C') + 2).join(' ')) }
}

test('opencodeWorktreeBranch names only an opencode/ branch of a worktree the repository lists', () => {
  const porcelain = 'worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /wt/a\nHEAD abc\nbranch refs/heads/opencode/a\n\nworktree /wt/b\nHEAD abc\nbranch refs/heads/mine'
  const { run, seen } = plumbing(() => porcelain)
  expect(opencodeWorktreeBranch('/repo', '/wt/a', run)).toBe('opencode/a')
  expect(opencodeWorktreeBranch('/repo', '/wt/b', run)).toBeUndefined()
  expect(opencodeWorktreeBranch('/repo', '/wt/c', run)).toBeUndefined()
  expect(opencodeWorktreeBranch('/repo', '/wt/a', plumbing(() => undefined).run)).toBeUndefined()
  for (const args of seen) expect(args.slice(0, GIT_SAFE_ARGS.length)).toEqual(GIT_SAFE_ARGS)
})

test('putOnOpencodeBranch steps around a taken name, with the safe overrides on every call', async () => {
  const { run, seen, ops } = plumbing((a) => (a[0] === 'symbolic-ref' && a[1] === '-q' ? undefined : a[0] === 'branch' ? 'opencode/wt\nopencode/wt-x' : ''))
  const remove = vi.fn(() => Promise.resolve())
  await putOnOpencodeBranch('/x/wt', remove, run)
  expect(ops()).toEqual([
    'symbolic-ref -q HEAD',
    'branch --list opencode/wt* --format=%(refname:short)',
    'update-ref refs/heads/opencode/wt-2 HEAD ',
    'symbolic-ref HEAD refs/heads/opencode/wt-2',
  ])
  for (const args of seen) expect(args.slice(0, GIT_SAFE_ARGS.length)).toEqual(GIT_SAFE_ARGS)
  expect(remove).not.toHaveBeenCalled()
})

test('putOnOpencodeBranch leaves a worktree already on a branch alone', async () => {
  const { run, ops } = plumbing(() => 'refs/heads/opencode/wt')
  await putOnOpencodeBranch('/x/wt', () => Promise.resolve(), run)
  expect(ops()).toEqual(['symbolic-ref -q HEAD'])
})

test('putOnOpencodeBranch undoes the branch, then the worktree, and names what it could not undo', async () => {
  const failing = (undo: boolean) => plumbing((a) => (a[0] === 'symbolic-ref' || (a[0] === 'update-ref' && a[1] === '-d' && !undo) ? undefined : ''))
  const clean = failing(true)
  const remove = vi.fn(() => Promise.resolve())
  await expect(putOnOpencodeBranch('/x/wt', remove, clean.run)).rejects.toThrow(/^git symbolic-ref: fatal: no$/)
  expect(clean.ops().at(-1)).toBe('update-ref -d refs/heads/opencode/wt')
  expect(remove).toHaveBeenCalledTimes(1)

  const stuck = failing(false)
  await expect(putOnOpencodeBranch('/x/wt', () => Promise.reject(new Error('500')), stuck.run)).rejects.toThrow(
    'git symbolic-ref: fatal: no; left behind: branch opencode/wt, worktree /x/wt',
  )
})

// A git hung on a directory the server named must not hang the dispatch (#262).
test('cappedGit adds the 10s timeout to every call it runs', () => {
  const seen: any[] = []
  const run = cappedGit(((_f: string, _a: string[], opts: any) => (seen.push(opts), '')) as any)
  run('git', ['status'], { encoding: 'utf8' } as any)
  expect(seen[0]).toMatchObject({ encoding: 'utf8', timeout: 10_000 })
})
