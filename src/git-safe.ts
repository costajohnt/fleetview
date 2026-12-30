// Every git and gh call fleetview makes runs against a directory the opencode server named, and that
// server may be unauthenticated (an adopted passwordless server) — so the `.git/config` in that
// directory is attacker-controlled input rather than the user's own. Git reads repository-local config on every invocation and several of
// its keys name commands it will execute. Verified live against git 2.39.5 by arming each candidate
// in a scratch repository and running fleetview's exact command set: a repository-local
// `core.fsmonitor` executes on both `status` and `rev-parse`, and a `post-index-change` hook sitting
// in the repository's own `.git/hooks` executes on `status` with no config entry at all. That is
// arbitrary code execution on a 30s poll tick, reached without the user typing anything.
//
// `GIT_CONFIG_NOSYSTEM` does not close this. It suppresses /etc/gitconfig, and the vector is the
// repository's own config, which it does not touch — confirmed: the payload still ran with it set.
// Command-line `-c` is what outranks repository-local config, so that is what this uses.
import { execFileSync } from 'node:child_process'

// The credential and transport keys are here although fleetview runs no fetch: a missing object in a
// partial clone made `status`, `rev-list` and `worktree add` start one, and that reached a command
// named by the repository's config without contacting any server (GHSA-prpf-97gr-472h). No git call
// fleetview makes may use a remote (NO_FETCH below), so clearing them costs the user's own remotes
// nothing. Aliases are absent, because a repository-local alias cannot shadow a builtin, and
// fleetview runs only builtins.
const OVERRIDES = [
  ['core.fsmonitor', ''], // executes on status and rev-parse
  // Not a directory, so no hook is ever found under it. This one has to point somewhere rather than
  // be cleared, because the danger is not only a hostile `core.hooksPath` — the repository's own
  // `.git/hooks` is reached with no config entry at all, and only redirecting the path escapes it.
  ['core.hooksPath', '/dev/null'],
  ['status.showUntrackedFiles', 'normal'], // `no` hides new files from `status` and `worktree remove`, which then delete them (#338)
  ['core.pager', 'cat'], // only reachable when stdout is a tty, which ours never is, but free to close
  ['fetch.bundleURI', ''], // a fetch downloads this first, whatever GIT_ALLOW_PROTOCOL says
  ['credential.helper', ''], // empties the list, helpers set for one URL included
  ['core.askPass', ''],
  ['core.sshCommand', ''],
]

// For git calls whose argv fleetview builds itself. `-c` beats repository-local config, and git
// re-exports these to any git subprocess of its own, so a submodule is covered too.
export const GIT_SAFE_ARGS = OVERRIDES.flatMap(([key, value]) => ['-c', `${key}=${value}`])

// #181: a filter driver named by an in-tree `.gitattributes` runs its `clean`, `smudge` or `process`
// command on `status` and on the checkout `worktree add` does, and the driver name is the
// attacker's choice, so no fixed list can cover it. `git config --get-regexp` only reads config
// (verified: it runs nothing), so every driver any config scope defines is listed and blanked by
// name; an empty command is git's "no filter". `required=false` too, or a blanked required driver
// makes git die rather than pass the file through. Global drivers are blanked as well: the user's
// own `filter.lfs` runs git-lfs, which reads repository-local `lfs.*` config that can name programs
// for it to execute. The cost is that LFS files land as pointers in a worktree fleetview makes, and
// `status` may call an LFS file modified, which only keeps a worktree that could have gone. Throws
// when the config cannot be read, so callers fail closed.
// git 2.54 added hooks defined in config (`hook.<name>.command`), which `core.hooksPath` does not
// reach. They are listed the same way and disabled by name.
export function gitCommandOverrides(dir: string, run = execFileSync) {
  let out = ''
  try {
    out = run('git', [...GIT_SAFE_ARGS, '-C', dir, 'config', '--name-only', '--get-regexp', '^(filter|hook)\\.'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch (err) {
    // 1 with nothing printed is "no such keys"; anything else is unknown, so refuse.
    const { status, stdout } = err as { status?: number; stdout?: string }
    if (status !== 1 || stdout) throw err
  }
  const drivers = new Set<string>()
  const hooks = new Set<string>()
  for (const key of out.split('\n')) {
    const dot = key.lastIndexOf('.')
    const section = key.slice(0, key.indexOf('.'))
    if (dot <= section.length) continue // blank line, or `filter.<var>` with no subsection: no driver
    // An empty subsection (`[filter ""]`, listed as `filter..clean`) is a real driver `filter=` selects.
    const name = key.slice(section.length + 1, dot)
    // `-c` splits at the first `=`, so one named `a=b` cannot be overridden: refuse it outright. Nor
    // can one whose bytes are not UTF-8: it decodes to U+FFFD, and `-c` would name something else.
    if (/[=\ufffd]/.test(name)) throw new Error(`unoverridable git ${section} name: ${name}`)
    ;(section === 'hook' ? hooks : drivers).add(name)
  }
  return [...hooks].flatMap((h) => ['-c', `hook.${h}.enabled=false`]).concat([...drivers].flatMap((d) => ['clean', 'smudge', 'process', 'required'].flatMap((v) => ['-c', `filter.${d}.${v}=${v === 'required' ? 'false' : ''}`])))
}

// In a partial clone, `status` and `reset` fetch a missing object, through a command or URL the
// repository's config names. Nothing fleetview runs needs a remote, so git is told not to start that
// fetch, and it fails instead and the caller falls back. A git too old for GIT_NO_LAZY_FETCH still
// starts it: there no transport is allowed (`none` is no protocol's name), and `fetch.bundleURI`, which
// that does not cover, is blanked above. No prompt either, which would draw over the roster.
const NO_FETCH = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none', GIT_TERMINAL_PROMPT: '0' }

// For git calls whose argv fleetview builds itself, next to GIT_SAFE_ARGS.
export const gitNoFetchEnv = (env = process.env) => ({ ...env, ...NO_FETCH })

// Belt to the braces above for git-lfs, should anything still reach it: no download on checkout.
export const gitFilterSafeEnv = (env = process.env) => ({ ...gitNoFetchEnv(env), GIT_LFS_SKIP_SMUDGE: '1' })

// For `gh`, which spawns git subprocesses whose argv fleetview never sees and cannot add `-c` to.
// GIT_CONFIG_PARAMETERS is the environment form of `-c` — space-separated, each pair single-quoted —
// and git applies it to every invocation that inherits the environment, however deep in the process
// tree. Verified two processes down, and verified `gh pr list` still returns its normal JSON with it
// set, so this hardens gh without changing what it answers. gh authenticates with its own token over
// its own HTTP client, so the cleared credential keys cost it nothing.
const GIT_CONFIG_PARAMETERS = OVERRIDES.map(([key, value]) => `'${key}=${value}'`).join(' ')

// Appended rather than assigned: a user who sets GIT_CONFIG_PARAMETERS themselves keeps whatever
// else is in it, and git resolves duplicate keys last-one-wins, so ours still outrank theirs.
export const gitSafeEnv = (env = process.env) => ({
  ...env,
  ...NO_FETCH,
  GIT_CONFIG_PARAMETERS: env.GIT_CONFIG_PARAMETERS
    ? `${env.GIT_CONFIG_PARAMETERS} ${GIT_CONFIG_PARAMETERS}`
    : GIT_CONFIG_PARAMETERS,
})
