import { test, expect } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, chmodSync, symlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { atomicWrite, noteExit, plainObject, readJsonState, withFileLock, withFileLockIfFree } from '../src/paths.ts'

test('atomicWrite creates the dir 0700, the file 0600, and leaves no tmp behind', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'fleetview-paths-')), 'state')
  const file = join(dir, 'thing.json')
  atomicWrite(file, '{"a":1}')
  expect(readFileSync(file, 'utf8')).toBe('{"a":1}')
  expect(statSync(dir).mode & 0o777).toBe(0o700)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
})

// The whole point of tmp+rename over write-in-place: a pre-existing file's perms are fixed on every
// write, because the rename replaces the inode rather than reusing it.
test('atomicWrite re-tightens a pre-existing world-readable file and dir', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'fleetview-paths-')), 'state')
  const file = join(dir, 'thing.json')
  mkdirSync(dir, { recursive: true, mode: 0o755 })
  writeFileSync(file, 'old')
  chmodSync(file, 0o644)
  atomicWrite(file, 'new')
  expect(readFileSync(file, 'utf8')).toBe('new')
  expect(statSync(dir).mode & 0o777).toBe(0o700)
  expect(statSync(file).mode & 0o777).toBe(0o600)
})

// A crash or a signal is exactly when nobody is reading stderr — the tty may already be gone. The
// line on disk is what says which of the two happened.
test('noteExit appends one 0600 line per call, dir 0700', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'fleetview-paths-')), 'state', 'exit.log')
  noteExit('exited on SIGHUP', file, () => new Date('2026-08-28T12:00:00.000Z'))
  noteExit('uncaughtException: boom', file, () => new Date('2026-08-28T12:00:01.000Z'))
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  expect(lines).toHaveLength(2)
  expect(lines[0]).toBe(`2026-08-28T12:00:00.000Z pid ${process.pid} exited on SIGHUP`)
  expect(lines[1]).toContain('uncaughtException: boom')
  expect(statSync(file).mode & 0o777).toBe(0o600)
})

// Best effort: reporting a crash must never become a second crash.
test('noteExit swallows an unwritable path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-paths-'))
  writeFileSync(join(dir, 'blocker'), '')
  expect(() => noteExit('exited on SIGTERM', join(dir, 'blocker', 'exit.log'))).not.toThrow()
})

// #182: a symlink planted at the log path is not followed, and a loose pre-existing log is re-tightened.
test('noteExit does not append through a planted symlink, and re-tightens an existing log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-paths-'))
  const target = join(dir, 'victim')
  writeFileSync(target, 'untouched\n')
  symlinkSync(target, join(dir, 'exit.log'))
  noteExit('exited on SIGHUP', join(dir, 'exit.log'))
  expect(readFileSync(target, 'utf8')).toBe('untouched\n')

  const loose = join(dir, 'loose.log')
  writeFileSync(loose, '', { mode: 0o644 })
  noteExit('exited on SIGHUP', loose)
  expect(statSync(loose).mode & 0o777).toBe(0o600)
})

// #264: one corrupt-file policy for every state file.
test('readJsonState: missing is null and nothing is set aside', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'fleetview-paths-')), 'state.json')
  expect(readJsonState(file, plainObject)).toBeNull()
  expect(existsSync(`${file}.corrupt`)).toBe(false)
})

test.each([
  ['bad JSON', '{"half": '],
  ['JSON the validator rejects', '[]'],
])('readJsonState: %s is set aside and null', (_label, contents) => {
  const file = join(mkdtempSync(join(tmpdir(), 'fleetview-paths-')), 'state.json')
  writeFileSync(file, contents)
  expect(readJsonState(file, plainObject)).toBeNull()
  expect(readFileSync(`${file}.corrupt`, 'utf8')).toBe(contents)
  expect(existsSync(file)).toBe(false)
})

test('readJsonState: valid content is returned and left in place', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'fleetview-paths-')), 'state.json')
  writeFileSync(file, '{"a":1}')
  expect(readJsonState(file, plainObject)).toEqual({ a: 1 })
  expect(existsSync(file)).toBe(true)
})

test('readJsonState throws a read error that is not ENOENT rather than setting the file aside', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-paths-'))
  expect(() => readJsonState(dir, plainObject)).toThrow() // EISDIR
  expect(existsSync(`${dir}.corrupt`)).toBe(false)
})

test('withFileLockIfFree skips while another holder has the lock, and withFileLock releases it', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'fleetview-paths-')), 'state.json')
  expect(withFileLock(file, () => withFileLockIfFree(file, () => {}))).toBe(false)
  expect(existsSync(`${file}.lock`)).toBe(false)
  let ran = false
  expect(withFileLockIfFree(file, () => { ran = true })).toBe(true)
  expect(ran).toBe(true)
})

// #356: writeSync returns the number of bytes actually written and does not loop on a short
// write, so ignoring its return value and proceeding to fsync+rename can produce a truncated
// state file. writeFileSync calls writeAll internally, which loops until every byte is on disk.
// ESM module namespaces are immutable so vi.spyOn cannot intercept a named import; this test
// verifies the correctness invariant directly — the renamed file must contain all bytes written.
test('atomicWrite fully writes the data before fsync and rename: no bytes are lost', () => {
  const data = '{"a":1,"long":"' + 'z'.repeat(1000) + '"}'
  const file = join(mkdtempSync(join(tmpdir(), 'fleetview-paths-')), 'state', 'thing.json')
  atomicWrite(file, data)
  expect(readFileSync(file, 'utf8')).toBe(data)
})
