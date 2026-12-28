import { vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// Shared test timing helpers. One copy, so a ceiling tuned for loaded CI runners can't drift
// between files again.

// A fixed sleep. Only for giving a NEGATIVE assertion its window, or for spacing two stdin writes
// so they read as separate keypresses. A positive assertion waits on its condition (waitFor).
export const tick = () => new Promise((r) => setTimeout(r, 20))

// 15s default, not 3s: the ceiling only bounds failure-detection latency, the condition is polled
// and a passing wait returns as soon as it holds. 3s was repeatedly not enough on a loaded macOS CI
// runner with 40+ test files competing for the event loop. vitest.config.js sets testTimeout above
// this ceiling so a slow wait fails as a waitFor timeout, not as the test being killed mid-render.
export const WAIT_MS = 15000
export const waitFor = async (fn: () => unknown, timeoutMs = WAIT_MS, stepMs = 10) => {
  const start = Date.now()
  for (;;) {
    if (fn()) return
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, stepMs))
  }
}

// waitFor for a callback that asserts (expect) rather than returns a boolean, so a timeout still
// reports the failed expectation. Same 15s ceiling: vi.waitFor's own default is 1s.
export const waitForExpect = <T>(fn: () => T) => vi.waitFor(fn, { timeout: WAIT_MS, interval: 10 })

// Types into the focused input and waits until the text sits right before the end-of-input caret
// (text-cursor.ts CARET), so an Enter written next sees it instead of an empty input. A tick here
// was a positive precondition on a fixed sleep. `shown` is what the input renders when that differs
// from the bytes written (a paste whose control bytes the input strips).
export const typeText = async (stdin: { write: (s: string) => void }, lastFrame: () => string, text: string, shown = text) => {
  stdin.write(text)
  await waitFor(() => lastFrame().includes(`${shown}█`))
}

// A block caret (ui/caret.ts) is the character under it in inverse video, which a plain-text match
// can't see. This spells it as `[x]` so a test can assert where the caret is, then strips the rest
// of the SGR codes so the match stays contiguous. Takes the RAW frame — once stripped, the caret
// is gone.
export const showCaret = (frame: string | undefined) =>
  (frame ?? '').replace(/\x1b\[7m([\s\S]*?)\x1b\[27m/g, '[$1]').replace(/\x1b\[[0-9;]*m/g, '')

// withServerLock and withFileLock are not injectable, so a placeholder like '/tmp/s.json' is a
// real lock on the host (/tmp/s.json.lock), shared with every other run. One private dir per file.
const stateDir = mkdtempSync(join(tmpdir(), 'fleetview-test-'))
export const SERVER_FILE = join(stateDir, 's.json')
export const ROSTER_FILE = join(stateDir, 'roster.json')

// A fake process backend's listSessionsIn, answered one directory at a time by `list`.
export const listIn = (list: (dir: string) => unknown) => async (dirs: string[]) =>
  new Map(await Promise.all(dirs.map(async (d) => [d, await list(d)] as [string, any])))
