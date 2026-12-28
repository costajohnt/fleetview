// Pull-request results shared by every fleetview instance on the machine. `gh pr list` is a GitHub
// API call per repository, billed against the user's rate limit (which their agents' own gh calls
// share), and each instance used to make it on its own timer, so N open instances cost N times the
// calls for identical answers. Now the first instance due for a repository fetches it and writes
// the result here with a timestamp, and every other instance due within `ttlMs` reads that
// instead: one gh call per repository per TTL, however many instances are open.
//
// Its own file, not seen.json: seen.json holds per-session watermarks, is rewritten every couple of
// seconds, and has merge rules of its own. A cache is disposable, so every failure here (missing,
// corrupt, unwritable, foreign shape) falls back to fetching directly, exactly as before.
import { join } from 'node:path'
import { atomicWrite, plainObject, readJsonState, stateDir, withFileLockIfFree } from './paths.ts'
import { isRecord } from './types.ts'
import { stripControl } from './text-utils.ts'
import type { PullRequest } from './types.ts'

// How often each instance asks, and how long a shared result stays fresh: one number, so an
// instance due for a refresh never finds a result that is fresh by one rule and stale by the other.
export const PR_POLL_MS = 30_000

export const defaultPrCacheFile = () => join(stateDir(), 'pull-requests.json')

type PrResult = { prs: PullRequest[]; reason: string | null }
// `at` is when the fetch was claimed, written BEFORE the gh call: a second instance due a moment
// later sees the claim and serves the last result instead of firing the same call alongside it.
type Entry = { at: number; result?: PrResult }

// The file is shared and written by other processes, so nothing is trusted on read: a malformed
// entry is dropped (and so refetched), never handed to the label code. A well-formed one is rebuilt
// from the fields fleetview reads, because `url` becomes an OSC 8 link target in peek and the
// strings reach Ink, which passes OSC 8 through.
const str = (v: unknown) => (typeof v === 'string' ? stripControl(v) : undefined)
const SAFE_URL = /^https?:\/\/[^\s\x00-\x1f\x7f-\x9f]+$/
function asPr(p: Record<string, unknown>): PullRequest {
  return {
    number: p.number as number,
    url: typeof p.url === 'string' && SAFE_URL.test(p.url) ? p.url : undefined,
    state: str(p.state),
    isDraft: p.isDraft === true ? true : undefined,
    headRefName: str(p.headRefName),
    statusCheckRollup: Array.isArray(p.statusCheckRollup) ? p.statusCheckRollup.filter(isRecord).map((c) => ({ conclusion: str(c.conclusion), status: str(c.status), state: str(c.state) })) : undefined,
    reviewDecision: str(p.reviewDecision),
  }
}
function asResult(v: unknown): PrResult | undefined {
  if (!isRecord(v) || !Array.isArray(v.prs)) return undefined
  if (!v.prs.every((p) => isRecord(p) && Number.isSafeInteger(p.number))) return undefined
  if (v.reason !== null && typeof v.reason !== 'string') return undefined
  return { prs: (v.prs as Record<string, unknown>[]).map(asPr), reason: v.reason === null ? null : stripControl(v.reason) }
}
function load(file: string): Record<string, Entry> {
  let parsed: Record<string, unknown> | null = null
  try {
    parsed = readJsonState(file, plainObject) // a damaged cache is set aside, as every state file is
  } catch {} // unreadable: refetch, the same as an empty cache
  const out: Record<string, Entry> = {}
  for (const [dir, e] of Object.entries(parsed ?? {})) {
    if (!isRecord(e) || typeof e.at !== 'number') continue
    out[dir] = { at: e.at, result: asResult(e.result) }
  }
  return out
}

export function makeSharedPullRequests({
  file,
  ttlMs,
  fetch,
  now = Date.now,
}: {
  file: string
  ttlMs: number
  fetch: (dir: string) => Promise<PrResult>
  now?: () => number
}) {
  // Read-modify-write of one entry under the lock, so two instances updating different
  // repositories never drop each other's entry. Skipped, not waited for, while another holds it: this
  // runs on the render thread, and a skip costs one extra gh call.
  const update = (fn: (cache: Record<string, Entry>) => void) => {
    try {
      withFileLockIfFree(file, () => {
        const cache = load(file)
        fn(cache)
        // Entries nobody has refreshed in a day are repositories no instance shows any more.
        for (const [dir, e] of Object.entries(cache)) if (now() - e.at > 86_400_000) delete cache[dir]
        atomicWrite(file, JSON.stringify(cache))
      })
    } catch {} // an unwritable cache only costs the sharing, never the labels
  }
  return async (dir: string): Promise<PrResult> => {
    const cached = load(file)[dir]
    // Fresh, or claimed and in flight elsewhere: serve the last result. A claim with no result yet
    // (another instance's very first fetch) is not worth waiting on; fetch alongside it.
    if (cached?.result && now() - cached.at < ttlMs) return cached.result
    let claimed = true
    const at = now()
    update((cache) => {
      const e = cache[dir]
      // Re-checked under the lock: another instance may have claimed it since the unlocked read.
      if (e?.result && at - e.at < ttlMs) claimed = false
      else cache[dir] = { at, result: e?.result }
    })
    if (!claimed) return load(file)[dir]?.result ?? fetch(dir)
    const result = await fetch(dir)
    update((cache) => {
      cache[dir] = { at, result }
    })
    return result
  }
}
