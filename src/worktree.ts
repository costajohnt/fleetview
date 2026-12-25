// Worktree isolation, agent view's rule: "Background sessions move into an isolated git worktree
// before editing files." Without it, dispatching three sessions into one repository means three
// agents editing the same working copy — which is the whole point of a roster that runs many
// sessions at once, and the reason this is not optional.
//
// opencode does the git work: POST /experimental/worktree makes a real worktree on a branch named
// `opencode/<name>`, under ~/.local/share/opencode/worktree/<repo-hash>/<name>. What it does NOT do
// is protect anything on the way out — DELETE removes a worktree holding uncommitted changes, and
// its branch, without complaint (verified by losing a file to it). So the refusal rules live here.
// 2.x's DELETE keeps the branch; fleetview deletes it (#224, deleteMergedBranch).
//
// claude and copilot have no server to ask, so for them fleetview makes the worktree itself
// (createLocalWorktree below), laid out the same way.
import { execFileSync, type ExecFileSyncOptions } from 'node:child_process'
import { createHash } from 'node:crypto'
import { statSync, readdirSync, existsSync, realpathSync, readFileSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { GIT_SAFE_ARGS, gitCommandOverrides, gitFilterSafeEnv } from './git-safe.ts'
import { appendPrivate, stateDir } from './paths.ts'
import { stripControl } from './text-utils.ts'
import type { Project } from './types.ts'

// A project row from GET /project carries `sandboxes`: the worktree directories opencode has made
// for it. That is the whole parent↔worktree mapping, already maintained by the server, so fleetview
// keeps no bookkeeping of its own and stays correct across restarts and across other clients.
export function sandboxParents(projects: Project[] = []) {
  const parents = new Map<string, string>()
  for (const p of projects) {
    for (const dir of p.sandboxes ?? []) parents.set(dir, p.worktree)
  }
  return parents
}

// Sandbox classification is sticky for the life of the process (#22). The project list keeps a
// vanished project (repoll unions in what's fresh and never drops, so an OFFLINE repository keeps
// its rows), but a worktree deleted with `^x^x` also leaves its repository's `sandboxes` — so a
// parent map rebuilt from fresh data alone stops calling that stale record a sandbox and promotes
// it to a plain repo: an empty browse group, an `@name repo` completion, and a dispatch target
// pointing at a directory that no longer exists. Once seen as a sandbox, always a sandbox; the
// record then leaves browse, `@repo` and dispatch candidates by the same worktree filter that
// already keeps live worktrees out of them.
//
// `members` covers the worktrees fleetview made itself for claude/copilot: opencode never lists
// those, so the roster membership carries the parent (`repo`, written at dispatch) instead.
export function rememberSandboxes(sticky: Map<string, string>, projects: Project[] = [], members: { worktree: string; repo?: unknown }[] = []) {
  for (const [dir, parent] of sandboxParents(projects)) sticky.set(dir, parent)
  for (const m of members) if (typeof m.repo === 'string' && m.repo !== m.worktree) sticky.set(m.worktree, m.repo)
  return sticky
}

// opencode publishes a synthetic `global` project whose worktree is the filesystem root (#25). It is
// not a repository anyone chose: as a browse group it renders as a bare `/`, and as a dispatch
// candidate it would run a session against `/`. Its sessions still stream like any other directory's.
export const isRootProject = (p: Project) => p.worktree === '/' || p.id === 'global'

// Every directory fleetview has to talk to: the projects opencode lists, plus each worktree named in a
// project's `sandboxes`. The two are not the same set — a worktree is not reliably published as a
// project row of its own, and verified live: a repository listed its sandbox while the sandbox
// itself was absent from GET /project, so anything iterating the project list alone could not see
// the session running in it. Streaming and listing both key off this instead.
export function allProjectDirectories(projects: Project[] = []) {
  const seen = new Set<string>()
  const out: Project[] = []
  const add = (worktree: string, row: Project) => {
    if (!worktree || seen.has(worktree)) return
    seen.add(worktree)
    out.push(row)
  }
  for (const p of projects) add(p.worktree, p)
  for (const p of projects) {
    // Synthetic rows for sandboxes opencode hasn't published. `vcs: 'git'` because a worktree
    // always is one, and `sandboxes: []` because worktrees don't nest.
    for (const dir of p.sandboxes ?? []) add(dir, { id: `sandbox:${dir}`, worktree: dir, vcs: 'git', sandboxes: [], time: p.time })
  }
  return out
}

// Where a session's rows and headers should say it lives. A worktree is an implementation detail of
// running the session safely, not a place the user chose, so it is always displayed as its repo.
export const displayProject = (parents: Map<string, string>, projectKey: string) =>
  parents.get(projectKey) ?? projectKey

export const isSandbox = (parents: Map<string, string>, projectKey: string) => parents.has(projectKey)

// Agent view skips isolation when the session is "already inside a linked git worktree" or the
// directory is "not a git repository". Both are cases where making another worktree is either
// redundant or impossible.
//
// `gitKind` exists because the project list is not enough on its own. opencode only knows a
// directory once something has run there, so the *first* dispatch into a repository — the moment
// isolation matters most, because nothing has been isolated yet — asks about a project that is
// not in the list. Falling back to looking at the directory answers it correctly.
export function shouldIsolate(projectKey: string, projects: Project[] = [], parents = sandboxParents(projects), gitKind = gitKindOf) {
  if (isSandbox(parents, projectKey)) return false // already isolated
  const project = projects.find((p) => p.worktree === projectKey)
  // `vcs` is absent (rather than 'git') for a directory opencode tracks that isn't a repository.
  if (project) return project.vcs === 'git' && gitKind(projectKey) !== 'worktree'
  return gitKind(projectKey) === 'repo'
}

// 'repo' | 'worktree' | null. A linked worktree's `.git` is a file holding a `gitdir:` pointer,
// where a normal repository's is a directory — which is how "already inside a linked git worktree"
// is recognised for a directory opencode has never listed, including one the user made themselves
// with `git worktree add` and then dispatched into.
export function gitKindOf(dir: string, statImpl = statSync) {
  try {
    return statImpl(join(dir, '.git')).isDirectory() ? 'repo' : 'worktree'
  } catch {
    return null
  }
}

// Worktree names become branch names and directory names, so they have to survive both. The prompt
// is the only thing available at dispatch time that means anything to a human — the session doesn't
// exist yet and opencode hasn't named it.
export function worktreeName(prompt: string, existing: string[] = []) {
  const slug = prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const cut = (n: number) => slug.slice(0, n).replace(/-+$/, '')
  const base = cut(32) || 'session'
  const taken = new Set(existing.map((dir) => dir.slice(dir.lastIndexOf('/') + 1)))
  if (!taken.has(base)) return base
  // #128: two prompts that open the same way ("find some jira cards to work on ...") share the
  // 32-char cut, and a counter on that cut reads as the new session inheriting the other one's
  // name. Its own next words are what tell it apart, so try a longer cut before counting.
  const longer = cut(48)
  if (longer.length > base.length && !taken.has(longer)) return longer
  // Collisions are ordinary: "fix the tests" twice in a day is not a mistake worth reporting.
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`
    if (!taken.has(candidate)) return candidate
  }
}

// #128 instrumentation: a dispatch got a collision-suffixed worktree name even though the user
// says the prompts were different — which means worktreeName received text slugging identical to
// an existing worktree, and nobody can tell after the fact WHAT text that was. Append the evidence
// (prompt, chosen name, taken slots) to a local NDJSON file so the next occurrence self-documents.
// Best-effort by design: a debug log must never cost anyone their dispatch.
export function logNameCollision(entry: { prompt: string; name: string; existing: string[] }) {
  // The prompt is capped: this is a lookup key for the bug, not an archive of pasted walls.
  logDispatchDebug({ ...entry, prompt: entry.prompt.slice(0, 200) })
}

// The same file, for any dispatch evidence (#192 logs why isolation fell back here too).
export function logDispatchDebug(entry: Record<string, unknown>) {
  try {
    appendPrivate(join(stateDir(), 'dispatch-debug.ndjson'), `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`)
  } catch {}
}

// Every caller's `dir` is a project or sandbox path the unauthenticated opencode server named, which
// makes its repository-local `.git/config` — and its `.git/hooks` — attacker-controlled. `status`
// runs both a hostile `core.fsmonitor` and a `post-index-change` hook, so the same overrides
// pull-requests.ts uses belong here too; see git-safe.ts. So do the filter-driver overrides (#181),
// read from every directory whose config the command will load: `worktree remove` checks the target
// with a `status` of its own, which also reads that worktree's own config.worktree.
// stderr is captured (never shown) so a failure says why (#192): execFileSync's own message is only
// "Command failed: git -c ... worktree add ...", the same for an existing branch, an unborn HEAD or
// a dubious-ownership refusal. git's last stderr line leads the message; status and the rest stay.
const git = (dir: string, args: string[], run = execFileSync, configDirs = [dir]) => {
  try {
    return run('git', [...GIT_SAFE_ARGS, ...configDirs.flatMap((d) => gitCommandOverrides(d, run)), '-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitFilterSafeEnv(),
      // The default 1MB is about 13,000 lines of `ls-files -s`; past it every worktree of a large
      // repository would read as unreadable and never be removed.
      maxBuffer: 256 * 1024 * 1024,
    }).trim()
  } catch (e) {
    const said = String((e as { stderr?: unknown })?.stderr ?? '').trim().split('\n').pop()
    if (said && e instanceof Error) e.message = `git ${args[0]}: ${said}`
    throw e
  }
}

// A submodule is a repository of its own whose config fleetview never read, so its filters and
// fsmonitor are not overridden. `status` is told never to enter one, and a worktree holding any is
// never removed: neither here nor through opencode's DELETE, which forces.
// `.gitmodules` alone is not sufficient: `git add <dir>` where <dir> is a repository stages a
// gitlink (mode 160000) without creating `.gitmodules`. Checking `ls-files -s` for 160000 entries
// catches embedded repos the file-presence check misses.
// Errors propagate: in worktreeSafety they fall into the 'could not read the worktree' catch;
// in removeLocalWorktree they throw and keep the worktree. Both are fail-closed.
const hasSubmodules = (dir: string, run = execFileSync) => {
  if (existsSync(join(dir, '.gitmodules'))) return true
  return git(dir, ['ls-files', '-s'], run).split('\n').some((line) => line.startsWith('160000 '))
}

// Worktrees for the process-backed CLIs, made locally because there is no server to ask. Same shape
// as opencode's: <data>/fleetview/worktree/<repo>-<hash>/<name> on a branch `fleetview/<name>`, where
// <data> is $XDG_DATA_HOME or ~/.local/share. The repo's basename keeps the directory readable; the
// hash of its full path keeps two checkouts that share a basename apart.
export const localWorktreeRoot = () => join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'fleetview', 'worktree')
const LOCAL_BRANCH_PREFIX = 'fleetview/'
export const isLocalWorktree = (dir: string, root = localWorktreeRoot()) => dir.startsWith(root + sep)

// Throws when git does: the caller falls back to the checkout and says so, as with opencode's worktrees.
export function createLocalWorktree(repo: string, prompt: string, root = localWorktreeRoot(), run = execFileSync) {
  const home = join(root, `${basename(repo) || 'repo'}-${createHash('sha256').update(repo).digest('hex').slice(0, 8)}`)
  let dirs: string[] = []
  try {
    dirs = readdirSync(home)
  } catch {} // first worktree for this repository: nothing taken yet
  // A branch left behind by a kept-then-removed worktree takes its name too, or `-b` would fail on it.
  // worktreeName keeps what follows the last `/`, so `fleetview/x` claims `x`.
  const branches = git(repo, ['branch', '--list', `${LOCAL_BRANCH_PREFIX}*`, '--format=%(refname:short)'], run).split('\n').filter(Boolean)
  const existing = [...dirs, ...branches]
  const name = worktreeName(prompt, existing)
  if (name !== worktreeName(prompt)) logNameCollision({ prompt, name, existing })
  const dir = join(home, name)
  // Checked out in a second step, from inside the new worktree: config gated by
  // `includeIf "onbranch:fleetview/**"` or `"gitdir:**/worktrees/**"` applies only there, so a filter
  // list read from `repo` would miss a driver the checkout then runs. `--no-recurse-submodules`
  // because a hostile `submodule.recurse` would otherwise take reset into repositories never read.
  // A failed reset takes the half-made worktree and branch with it: both were made just above, so
  // forcing loses nothing, and left behind they read as uncommitted deletions nobody can clean up.
  git(repo, ['worktree', 'add', '--no-checkout', '-b', `${LOCAL_BRANCH_PREFIX}${name}`, dir, 'HEAD'], run)
  try {
    git(dir, ['reset', '--hard', '-q', '--no-recurse-submodules'], run, [repo, dir])
  } catch (e) {
    try {
      // Not `dir`'s config: a name refused there may be why the reset failed, and a forced remove
      // runs nothing it defines.
      git(repo, ['worktree', 'remove', '--force', dir], run)
      git(repo, ['branch', '-D', `${LOCAL_BRANCH_PREFIX}${name}`], run)
    } catch {} // the reset's failure is the one to report
    throw e
  }
  return dir
}

// The repository a local worktree was made from, for a membership that has to record it. Read off the
// worktree's own `.git` pointer (`gitdir: <repo>/.git/worktrees/<name>`), not asked of git: ^o calls
// this on the render thread. Undefined for anything that isn't one.
export function localWorktreeRepo(dir: string) {
  if (!isLocalWorktree(dir)) return undefined
  try {
    const pointer = /^gitdir: (.+)$/m.exec(readFileSync(join(dir, '.git'), 'utf8'))?.[1] ?? ''
    return /^(.+)\/\.git\/worktrees\/[^/]+$/.exec(resolve(dir, pointer))?.[1]
  } catch {
    return undefined
  }
}

// Callers check worktreeSafety first (or know the worktree is empty). Both steps still refuse on
// their own: `worktree remove` without --force keeps a dirty or untracked tree, and `branch -d`
// keeps a branch with unmerged commits. Only a `fleetview/` branch is deleted, so a branch the
// session checked out by name is never touched. A branch -d refusal is not an error: the worktree
// is gone and the branch, which createLocalWorktree steers around, still holds the commits.
export function removeLocalWorktree(dir: string, repo: string, run = execFileSync) {
  if (hasSubmodules(dir, run)) throw new Error(`${dir} contains submodules; fleetview leaves it for you to remove`)
  const branch = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], run)
  git(repo, ['worktree', 'remove', dir], run, [repo, dir])
  if (branch.startsWith(LOCAL_BRANCH_PREFIX)) deleteMergedBranch(repo, branch, run)
}

// `branch -d`, never -D: a branch holding commits survives, and that refusal is not an error. Shared
// with opencode 2.x's removal (#224), whose server leaves the `opencode/` branch fleetview made.
export function deleteMergedBranch(repo: string, branch: string, run = execFileSync) {
  try {
    git(repo, ['branch', '-d', branch], run)
  } catch {}
}

// opencode 2.x's server makes and removes the worktree but not its `opencode/` branch (#173, #224),
// so fleetview does that half, on directories the server named, through git() like everything above.
// The 10s cap is kept from when this lived in the HTTP client: a git hung on a server-named path
// must not hang the dispatch waiting on it.
export const cappedGit = (run: typeof execFileSync = execFileSync) =>
  ((file: string, args: readonly string[], opts: ExecFileSyncOptions) => run(file, args, { ...opts, timeout: 10_000 })) as typeof execFileSync
const serverGit = cappedGit()

const real = (p: string) => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

// #224: the `opencode/` branch a worktree of `repo` is on, read from the repository's own worktree
// list so a branch is only ever named for a worktree that belongs to it. None on any failure.
export function opencodeWorktreeBranch(repo: string, dir: string, run = serverGit) {
  try {
    const block = git(repo, ['worktree', 'list', '--porcelain'], run)
      .split('\n\n')
      .map((b) => b.split('\n'))
      .find((lines) => lines[0]?.startsWith('worktree ') && real(lines[0].slice('worktree '.length)) === real(dir))
    const ref = block?.find((l) => l.startsWith('branch refs/heads/opencode/'))
    return ref?.slice('branch refs/heads/'.length)
  } catch {
    return undefined
  }
}

// Whether the server-named `dir` is a linked worktree root of `repo`, not that repository's own
// checkout. Checked before anything writes to it; throws when git cannot say.
export function isNewWorktreeOf(dir: string, repo: string, run = serverGit) {
  const top = (d: string) => realpathSync(git(d, ['rev-parse', '--show-toplevel'], run))
  // Resolved here rather than with --path-format=absolute, which needs git 2.31.
  const common = (d: string) => realpathSync(resolve(d, git(d, ['rev-parse', '--git-common-dir'], run)))
  try {
    return top(dir) === realpathSync(dir) && top(dir) !== top(repo) && common(dir) === common(repo)
  } catch (e) {
    throw new Error(`cannot validate worktree (${e instanceof Error ? e.message : String(e)}): ${dir}`, { cause: e })
  }
}

// 2.x leaves a new worktree on a detached HEAD, so the `opencode/<name>` branch 1.x made is made here.
// A branch of that name left by an earlier worktree is stepped around, never reset. Plumbing only,
// touching neither the working tree nor the index, so no repository-controlled filter or submodule
// recursion runs. On failure the branch is undone, then `removeWorktree` runs, and whatever could not
// be undone is named in the rethrown error rather than dropped.
export async function putOnOpencodeBranch(dir: string, removeWorktree: () => Promise<unknown>, run = serverGit) {
  // Already on a branch (a server that makes it, as 1.x did): leave it there. Exit 1 is detached.
  try {
    git(dir, ['symbolic-ref', '-q', 'HEAD'], run)
    return
  } catch {}
  const base = `opencode/${basename(dir)}`
  let branch = base
  let made = false
  try {
    const taken = new Set(git(dir, ['branch', '--list', `${base}*`, '--format=%(refname:short)'], run).split('\n'))
    for (let n = 2; taken.has(branch); n++) branch = `${base}-${n}`
    // The empty old value makes update-ref fail rather than move a branch that appeared meanwhile.
    git(dir, ['update-ref', `refs/heads/${branch}`, 'HEAD', ''], run)
    made = true
    git(dir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`], run)
  } catch (e) {
    const left: string[] = []
    if (made) {
      try {
        git(dir, ['update-ref', '-d', `refs/heads/${branch}`], run)
      } catch {
        left.push(`branch ${branch}`)
      }
    }
    await removeWorktree().catch(() => left.push(`worktree ${dir}`))
    if (left.length && e instanceof Error) e.message += `; left behind: ${left.join(', ')}`
    throw e
  }
}

// What `^x^x` and `fleetview rm` are allowed to destroy. Agent view: "neither removes a worktree with
// unpushed commits — it is kept with the session row", and `claude rm <id>` "keeps the worktree if
// it has uncommitted changes". Deliberate divergence from agent view's `^x^x`, which does take
// uncommitted changes: opencode's server-side removal is unverified on whether it forces, so dirt
// is kept too rather than gambling someone's edits on it.
//
// `base` is what the commits would be measured against: the branch's upstream when it has one,
// otherwise the parent repository's current branch. With no remote configured, every commit is
// unpushed by the literal reading, which would strand a worktree per session forever in a local-only
// repository — measuring against the parent instead asks the question that actually matters, which
// is whether deleting this branch would lose work that exists nowhere else.
export function worktreeSafety(dir: string, parentDir: string | null | undefined, run = execFileSync) {
  try {
    if (hasSubmodules(dir, run)) return { removable: false, dirty: false, unpushed: true, reason: 'contains submodules' }
    const dirty = git(dir, ['status', '--porcelain', '--ignore-submodules=all'], run).length > 0
    let base
    try {
      base = git(dir, ['rev-parse', '--abbrev-ref', '@{upstream}'], run)
    } catch {
      base = parentDir ? git(parentDir, ['rev-parse', '--abbrev-ref', 'HEAD'], run) : null
    }
    // No base to compare against is not proof of safety — refuse rather than guess. A parent on a
    // detached HEAD reports the literal `HEAD`, which resolves in the worktree's own context to
    // `HEAD..HEAD` = 0 commits ahead — a confident "safe to delete" for a branch whose commits exist
    // nowhere else. It is a sentinel, not a branch, and branchOf (pull-requests.ts) refuses it too.
    if (!base || base === 'HEAD') return { removable: false, dirty, unpushed: true, reason: 'no branch to compare against' }
    const ahead = Number(git(dir, ['rev-list', '--count', '--end-of-options', `${base}..HEAD`], run))
    const unpushed = Number.isNaN(ahead) ? true : ahead > 0
    // Non-numeric output means the count is unknown, so say that rather than "NaN unpushed commits".
    const commits = !unpushed ? null : Number.isNaN(ahead) ? 'could not count unpushed commits' : `${ahead} unpushed commit${ahead === 1 ? '' : 's'}`
    // Both reasons when both hold: the user has two things to deal with before it can go.
    const reason = [commits, dirty ? 'uncommitted changes' : null].filter(Boolean).join(', ') || null
    return { removable: !unpushed && !dirty, dirty, unpushed, reason }
  } catch {
    // A worktree git can't read is one fleetview must not delete. Any failure here — the directory is
    // gone, git is missing, the repository is broken — resolves to "leave it alone".
    return { removable: false, dirty: false, unpushed: true, reason: 'could not read the worktree' }
  }
}

// The one decision to take a deleted session's worktree with it (#262), shared by the TUI's ^x^x
// (use-stop-delete) and both `fleetview rm` paths (commands.ts). Each caller still counts the
// siblings itself, from its own source (store rows, roster members, a server listing), because
// that is what differs per surface; what to do with the count is decided here, in this order:
// another session still in it keeps it, worktreeSafety refusing keeps it, then the removal runs.
// A worktree fleetview made itself (isLocal: claude/copilot) has no server record, so git removes
// it here; anything else goes through the injected server removal, and with none the worktree is
// kept. A removal that throws keeps it too, with git's or the server's message as the reason.
// Callers own the wording: `why` says which case it was, `reason` is the text `rm` prints.
export type WorktreeRemoval =
  | { removed: true }
  | { removed: false; why: 'siblings' | 'unsafe' | 'unsupported' | 'failed'; reason: string }

// Generic over the repository's type only so a caller's safety check typed for a known `string`
// repository (`fleetview rm`) fits without widening it.
export async function removeSessionWorktree<Repo extends string | null | undefined>({
  dir,
  repo,
  siblings,
  remove,
  safety = worktreeSafety,
  isLocal = isLocalWorktree,
  removeLocal = removeLocalWorktree,
}: {
  dir: string
  repo: Repo
  siblings: number
  remove?: (dir: string, repo?: string) => unknown
  safety?: (dir: string, parentDir: Repo) => { removable: boolean; reason?: string | null }
  isLocal?: (dir: string) => boolean
  removeLocal?: (dir: string, repo: string) => void
}): Promise<WorktreeRemoval> {
  if (siblings > 0) return { removed: false, why: 'siblings', reason: `${siblings} other session${siblings === 1 ? '' : 's'} still use${siblings === 1 ? 's' : ''} it` }
  // #112.4: this safety read is the last synchronous thing before the removal — callers await the
  // session delete first, and nothing async runs between here and the removal — so a commit an
  // agent lands after the session is stopped is measured, not destroyed. The one window the client
  // can't close is the round-trip inside a server removal itself; the server does the actual `git
  // worktree remove`, so a commit that lands during that call is the server's race, not this one's.
  const checked = safety(dir, repo)
  if (!checked.removable) return { removed: false, why: 'unsafe', reason: checked.reason ?? 'not safe to remove' }
  const localRepo = typeof repo === 'string' && repo !== '' && isLocal(dir) ? repo : null
  if (localRepo === null && !remove) return { removed: false, why: 'unsupported', reason: 'this server cannot remove worktrees' }
  try {
    if (localRepo !== null) removeLocal(dir, localRepo)
    else await remove?.(dir, repo ?? undefined)
  } catch (e) {
    return { removed: false, why: 'failed', reason: `removal failed: ${stripControl(e instanceof Error ? e.message : String(e))}` }
  }
  return { removed: true }
}

// #113.4: the last manual step of dispatch → isolate → complete. The guide ends with "merging back
// is yours", and the two things that step needs — which repository the worktree belongs to and
// which branch the session committed on — are already known here, so the command can be spelled out
// in full instead of leaving the user to reconstruct it.
//
// Shown, never run: a merge can conflict, the parent checkout may have work in it, and neither is
// something a keystroke in a roster should decide. The caller supplies the branch lookup.
//
// #188: only offered when `git merge` would bring something: commits on the branch that the parent
// checkout's HEAD lacks. opencode never commits, so a finished session usually has only
// uncommitted edits (or nothing), and a merge of that branch is a no-op. Uncommitted edits are said
// as such; no changes at all says nothing. A count git can't produce keeps the command, which is
// what this showed before the check existed.
export function mergeBackCommand(worktree: string, repo: string | null | undefined, branch: string | null | undefined, run = execFileSync) {
  if (!repo || !branch || repo === worktree) return null
  let ahead = NaN
  try {
    // Counted in the parent: HEAD there is what `git merge` merges into. --end-of-options keeps a
    // branch the session named from ever reading as a flag.
    ahead = Number(git(repo, ['rev-list', '--count', '--end-of-options', `HEAD..${branch}`], run))
  } catch {} // count unknown: fall through to the command, as before #188
  if (ahead === 0) {
    try {
      return git(worktree, ['status', '--porcelain', '--ignore-submodules=all'], run) ? 'nothing committed yet, only uncommitted changes' : null
    } catch {
      return null // nothing to merge is known; an unreadable worktree is no reason to offer a no-op merge
    }
  }
  // Both halves are quoted: paths carry spaces, and branch names may legally carry `$`, backticks,
  // `;`, `&`, `|` and quotes (check-ref-format bans only space, ~^:?*[\ and control characters) —
  // and the branch is whatever the session checked out, so this copy-paste line must not trust it.
  const sq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`
  return `git -C ${sq(repo)} merge ${sq(branch)}`
}

