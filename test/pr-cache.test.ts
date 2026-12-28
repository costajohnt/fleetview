import { test, expect, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeSharedPullRequests } from '../src/pr-cache.ts'

const pr = (number: number) => ({ number, state: 'OPEN', headRefName: `b${number}` })
const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'fleetview-prcache-')), 'pull-requests.json')

// Two instances are two makeSharedPullRequests on one file, each with its own gh and clock.
const instance = (file: string, clock: { t: number }, prs = [pr(1)]) => {
  const gh = vi.fn(async (_dir: string) => ({ prs, reason: null }))
  return { gh, fetch: makeSharedPullRequests({ file, ttlMs: 30_000, fetch: gh, now: () => clock.t }) }
}

test('a second instance due within the TTL serves the first one\'s result instead of calling gh', async () => {
  const file = tmpFile()
  const clock = { t: 1_000_000 }
  const a = instance(file, clock, [pr(7)])
  const b = instance(file, clock)
  expect(await a.fetch('/r')).toEqual({ prs: [pr(7)], reason: null })
  clock.t += 29_000
  expect(await b.fetch('/r')).toEqual({ prs: [pr(7)], reason: null })
  expect(b.gh).not.toHaveBeenCalled()
})

test('a stale result is refetched by whichever instance is due, and shared again', async () => {
  const file = tmpFile()
  const clock = { t: 1_000_000 }
  const a = instance(file, clock, [pr(1)])
  const b = instance(file, clock, [pr(2)])
  await a.fetch('/r')
  clock.t += 30_000
  expect(await b.fetch('/r')).toEqual({ prs: [pr(2)], reason: null })
  expect(b.gh).toHaveBeenCalledTimes(1)
  clock.t += 1_000
  expect(await a.fetch('/r')).toEqual({ prs: [pr(2)], reason: null })
  expect(a.gh).toHaveBeenCalledTimes(1) // only its first fetch
})

test('a fetch in flight elsewhere is not duplicated: the claim serves the last result', async () => {
  const file = tmpFile()
  const clock = { t: 1_000_000 }
  const a = instance(file, clock, [pr(1)])
  await a.fetch('/r')
  clock.t += 31_000 // stale: the next one due claims it
  let release: () => void = () => {}
  const slow = vi.fn(() => new Promise<{ prs: any[]; reason: null }>((r) => (release = () => r({ prs: [pr(3)], reason: null }))))
  const b = makeSharedPullRequests({ file, ttlMs: 30_000, fetch: slow, now: () => clock.t })
  const pending = b('/r')
  // b's gh is still out; a, due again, sees b's claim and serves the previous result.
  expect(await a.fetch('/r')).toEqual({ prs: [pr(1)], reason: null })
  expect(a.gh).toHaveBeenCalledTimes(1)
  release()
  expect(await pending).toEqual({ prs: [pr(3)], reason: null })
  expect(await a.fetch('/r')).toEqual({ prs: [pr(3)], reason: null })
})

test('instances updating different repositories keep each other\'s entries', async () => {
  const file = tmpFile()
  const clock = { t: 1_000_000 }
  const a = instance(file, clock, [pr(1)])
  const b = instance(file, clock, [pr(2)])
  await a.fetch('/one')
  await b.fetch('/two')
  const onDisk = JSON.parse(readFileSync(file, 'utf8'))
  expect(Object.keys(onDisk).sort()).toEqual(['/one', '/two'])
})

test('failure reasons are shared too, so a gh that is not logged in is not retried by every instance', async () => {
  const file = tmpFile()
  const clock = { t: 1_000_000 }
  const failing = vi.fn(async () => ({ prs: [], reason: 'gh is not authenticated' }))
  await makeSharedPullRequests({ file, ttlMs: 30_000, fetch: failing, now: () => clock.t })('/r')
  const b = instance(file, clock)
  expect(await b.fetch('/r')).toEqual({ prs: [], reason: 'gh is not authenticated' })
  expect(b.gh).not.toHaveBeenCalled()
})

test('a corrupt or foreign-shaped cache is ignored, refetched and repaired', async () => {
  const file = tmpFile()
  const clock = { t: 1_000_000 }
  const a = instance(file, clock, [pr(5)])
  writeFileSync(file, '{not json')
  expect(await a.fetch('/r')).toEqual({ prs: [pr(5)], reason: null })
  expect(existsSync(`${file}.corrupt`)).toBe(true) // set aside like every damaged state file (#264)
  // A fresh-looking entry whose result isn't PR-shaped is never handed to the label code.
  writeFileSync(file, JSON.stringify({ '/r': { at: clock.t, result: { prs: [{ title: 'no number' }], reason: null } } }))
  expect(await a.fetch('/r')).toEqual({ prs: [pr(5)], reason: null })
  expect(a.gh).toHaveBeenCalledTimes(2)
  expect(JSON.parse(readFileSync(file, 'utf8'))['/r'].result.prs).toEqual([pr(5)])
})

test('an unwritable cache still answers with a direct fetch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleetview-prcache-'))
  writeFileSync(join(dir, 'blocker'), '') // a file where the cache's directory would have to be
  const gh = vi.fn(async () => ({ prs: [pr(9)], reason: null }))
  const fetch = makeSharedPullRequests({ file: join(dir, 'blocker', 'pull-requests.json'), ttlMs: 30_000, fetch: gh })
  expect(await fetch('/r')).toEqual({ prs: [pr(9)], reason: null })
})

test('entries untouched for a day are pruned on the next write', async () => {
  const file = tmpFile()
  const clock = { t: 1_000_000 }
  const a = instance(file, clock)
  await a.fetch('/gone')
  clock.t += 86_400_001
  await a.fetch('/here')
  expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')))).toEqual(['/here'])
})

// #275: the file is written by other processes. Only known fields survive a read, a link target
// must be http(s) with no control bytes, and strings lose their control characters.
test('a tampered cache entry is rebuilt from known fields with a safe url and clean strings', async () => {
  const file = tmpFile()
  const clock = { t: 1_000_000 }
  writeFileSync(file, JSON.stringify({
    '/r': {
      at: clock.t,
      result: {
        prs: [
          { number: 5, url: 'javascript:alert(1)', state: 'OPEN\x1b]8;;x\x07', headRefName: 'b5', extra: 'dropped' },
          { number: 6, url: 'https://github.com/o/r/pull/6\x1b]8;;evil\x07', headRefName: 'b6' },
          { number: 7, url: 'https://github.com/o/r/pull/7', headRefName: 'b7', isDraft: true },
        ],
        reason: 'gh says\x1b[2J no',
      },
    },
  }))
  const a = instance(file, clock)
  const got = await a.fetch('/r')
  expect(a.gh).not.toHaveBeenCalled()
  expect(got.reason).toBe('gh says[2J no')
  expect(got.prs.map((p) => p.url)).toEqual([undefined, undefined, 'https://github.com/o/r/pull/7'])
  expect(got.prs[0].state).toBe('OPEN]8;;x')
  expect(got.prs[0]).not.toHaveProperty('extra', 'dropped')
  expect(got.prs[2].isDraft).toBe(true)
})

// #268: the re-check under the lock is the only thing that stops two instances that both read a
// stale entry from both calling gh. The clock is read between the unlocked read and the lock, so
// that is where the other instance's fresh claim lands.
test('a claim another instance makes between the unlocked read and the lock wins: no second gh call', async () => {
  const file = tmpFile()
  writeFileSync(file, JSON.stringify({ '/r': { at: 0, result: { prs: [pr(1)], reason: null } } })) // stale
  const theirs = { prs: [pr(9)], reason: null }
  let calls = 0
  const gh = vi.fn(async () => ({ prs: [pr(2)], reason: null }))
  const fetch = makeSharedPullRequests({
    file,
    ttlMs: 30_000,
    fetch: gh,
    now: () => {
      if (calls++ === 0) writeFileSync(file, JSON.stringify({ '/r': { at: 1_000_000, result: theirs } }))
      return 1_000_000
    },
  })
  expect(await fetch('/r')).toEqual(theirs)
  expect(gh).not.toHaveBeenCalled()
})

// #354: this runs on the render thread, where waiting out a killed instance's lock froze the roster.
test('a held lock is skipped, not waited for, and the result still comes back', async () => {
  const file = tmpFile()
  writeFileSync(`${file}.lock`, '') // a live holder: fresh mtime
  const sleep = vi.spyOn(Atomics, 'wait')
  try {
    expect(await instance(file, { t: 1_000_000 }, [pr(4)]).fetch('/r')).toEqual({ prs: [pr(4)], reason: null })
    expect(sleep).not.toHaveBeenCalled()
  } finally {
    sleep.mockRestore()
  }
})
