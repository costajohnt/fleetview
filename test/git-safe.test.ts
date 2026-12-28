import { test, expect } from 'vitest'
import { GIT_SAFE_ARGS, gitSafeEnv, gitCommandOverrides } from '../src/git-safe.ts'

// The denylist's safety proof ("neither key fires on status/rev-parse/rev-list") covers fleetview's
// own git commands, not gh's unenumerable internal git subprocesses — so the gh path clears
// credential.helper and core.sshCommand outright, while the argv form must keep the user's global
// helpers working for their own remotes.
test('the gh environment clears credential.helper and core.sshCommand; own-git argv does not', () => {
  const params = gitSafeEnv({}).GIT_CONFIG_PARAMETERS
  expect(params).toContain("'credential.helper='")
  expect(params).toContain("'core.sshCommand='")
  expect(params).toContain("'core.fsmonitor='") // the shared denylist rides along on the gh path too
  const argv = GIT_SAFE_ARGS.join(' ')
  expect(argv).not.toContain('credential.helper')
  expect(argv).not.toContain('core.sshCommand')
  expect(argv).toContain('core.fsmonitor=')
})

// Appended, not assigned: a user's own GIT_CONFIG_PARAMETERS survives, and git resolves duplicate
// keys last-one-wins, so fleetview's overrides still outrank theirs.
test('a user-set GIT_CONFIG_PARAMETERS is kept, with the overrides appended after it', () => {
  const params = gitSafeEnv({ GIT_CONFIG_PARAMETERS: "'user.key=x'" }).GIT_CONFIG_PARAMETERS
  expect(params!.startsWith("'user.key=x' ")).toBe(true)
  expect(params).toContain("'credential.helper='")
})

// The exact strings matter: GIT_CONFIG_PARAMETERS is parsed by git as space-separated single-quoted
// pairs, and `-c` overrides only outrank repository-local config when the key names match verbatim.
// These are contract assertions, not shape checks — a typo'd key silently stops protecting.

test('GIT_SAFE_ARGS carries each override as its own -c pair', () => {
  expect(GIT_SAFE_ARGS).toEqual([
    '-c', 'core.fsmonitor=',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'status.showUntrackedFiles=normal',
    '-c', 'core.pager=cat',
  ])
})

test('gitSafeEnv encodes the overrides single-quoted and space-separated', () => {
  const env = gitSafeEnv({})
  expect(env.GIT_ALLOW_PROTOCOL).toBe('none')
  expect(env.GIT_CONFIG_PARAMETERS).toBe(
    "'core.fsmonitor=' 'core.hooksPath=/dev/null' 'status.showUntrackedFiles=normal' 'core.pager=cat' 'credential.helper=' 'core.sshCommand='",
  )
})

// A space INSIDE the user's quoted value must not be mistaken for a pair separator — the quoting is
// what makes the append safe.
test('gitSafeEnv appends after an existing value, preserving a space-containing override', () => {
  const env: Record<string, string | undefined> = gitSafeEnv({ GIT_CONFIG_PARAMETERS: "'user.name=John Costa'", PATH: '/usr/bin' })
  expect(env.GIT_CONFIG_PARAMETERS).toBe(
    "'user.name=John Costa' 'core.fsmonitor=' 'core.hooksPath=/dev/null' 'status.showUntrackedFiles=normal' 'core.pager=cat' 'credential.helper=' 'core.sshCommand='",
  )
  expect(env.PATH).toBe('/usr/bin') // the rest of the env passes through
})

// #181: every driver, whatever scope defines it, is blanked: the user's global filter.lfs runs
// git-lfs, which reads repository-local config that can name programs.
test('gitCommandOverrides blanks every configured driver, and fails closed on what it cannot override', () => {
  const runWith = (out: string) => (() => out) as any
  expect(gitCommandOverrides('/r', runWith('filter.lfs.process\nfilter.lfs.clean\nfilter.a b.smudge\nfilter.novar\nfilter..clean\n'))).toEqual([
    '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false',
    '-c', 'filter.a b.clean=', '-c', 'filter.a b.smudge=', '-c', 'filter.a b.process=', '-c', 'filter.a b.required=false',
    // `[filter ""]` is a real driver, selected by a bare `filter=`
    '-c', 'filter..clean=', '-c', 'filter..smudge=', '-c', 'filter..process=', '-c', 'filter..required=false',
  ])
  // Hooks defined in config are disabled by name; `hook.jobs` names no hook.
  expect(gitCommandOverrides('/r', runWith('hook.lint all.command\nhook.lint all.event\nhook.jobs\n'))).toEqual(['-c', 'hook.lint all.enabled=false'])
  expect(() => gitCommandOverrides('/r', runWith('hook.a=b.command\n'))).toThrow()
  // git config exits 1 when nothing matches: no drivers, not an error.
  expect(gitCommandOverrides('/r', (() => { throw Object.assign(new Error('x'), { status: 1 }) }) as any)).toEqual([])
  expect(() => gitCommandOverrides('/r', (() => { throw Object.assign(new Error('x'), { status: 128 }) }) as any)).toThrow()
  expect(() => gitCommandOverrides('/r', (() => { throw Object.assign(new Error('x'), { status: 1, stdout: 'filter.x.clean\n' }) }) as any)).toThrow()
  // `-c` splits at the first `=`, so this name could not be overridden.
  expect(() => gitCommandOverrides('/r', runWith('filter.a=b.clean\n'))).toThrow()
})
