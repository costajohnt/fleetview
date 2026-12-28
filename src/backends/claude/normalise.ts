// Claude Code's half of normalisation: its listings and its stream-json lines in the store's
// vocabulary. The shared rules (and why the vocabulary is opencode's) live in ../normalise.ts.
import { applyEvent as applyClaudeEvent, emptyRunState, emptyTranscriptState, type ClaudeRunState } from './stream.ts'
import { isRecord, type ListedSession } from '../../types.ts'
import { outputEvents, statusEvents, type StoreEvent } from '../normalise.ts'

// `created` is the transcript's first record timestamp (projects.ts reads it out during the
// scan it already runs), not its mtime: the age column means time-since-creation on every other
// row, and using the mtime made a nine-day-old claude session that had just replied render
// `now`. 0 when no record carried a parseable timestamp — ageLabel's `createdAt || updatedAt`
// then falls back to the mtime, which is the behaviour this row had before.
// #46: the title passes through empty rather than falling back to the id. Claude Code does not
// name a session on creation, so `|| s.id` put a UUID in the title of every session it had not
// titled yet — and a UUID is not `isPlaceholderTitle`, so the first relist after a dispatch
// overwrote the provisional prompt the store was showing and the row read as its own id while
// peek showed the prompt. An empty title is the honest report of "this backend has not named it",
// which is exactly what the store's placeholder test is looking for. What a never-dispatched
// session shows instead is projects.ts's job: it falls back to the transcript's opening prompt.
export const normaliseClaudeSessions = (rows: ListedSession[] | null | undefined): ListedSession[] =>
  (rows ?? []).map((s) => ({
    id: s.id,
    title: typeof s.title === 'string' ? s.title : '',
    time: {
      created: typeof s.createdAt === 'number' ? s.createdAt : 0,
      updated: typeof s.updatedAt === 'number' ? s.updatedAt : 0,
    },
  }))

// Claude Code: raw `--output-format=stream-json` lines, one session's run interleaved with any other
// session's in the same directory. Every line carries `session_id` (verified against 2.1.220 — see
// the wire doc), which is what makes the per-session fold possible from a shared stream.
export function claudeNormaliser(): (event: unknown) => StoreEvent[] {
  const states = new Map<string, ClaudeRunState>()
  return (event: unknown) => {
    // A frame that isn't an object carries no fields to read, and the id guard below drops it.
    const e: Record<string, unknown> = isRecord(event) ? event : {}
    // A run's stream keys the id `session_id`; a discovered transcript keys it `sessionId` (both
    // verified against 2.1.220 — see the wire doc). Reading only `session_id` dropped every
    // transcript line at the guard below, so the whole discovery feature produced nothing.
    const sessionID = (typeof e.session_id === 'string' ? e.session_id : undefined) ?? (typeof e.sessionId === 'string' ? e.sessionId : undefined)
    if (!sessionID) return [] // a line fleetview cannot attribute is a line it cannot act on
    const first = !states.has(sessionID)
    // A transcript carries no `result` record, so its status can never move off the seed — it must
    // start 'idle', or a hand-started session reads 'working' forever. The tail loop tags transcript
    // lines with `__source`; a run's lines are untagged and seed 'working' (its `init` keeps it there).
    const before = states.get(sessionID) ?? (e.__source === 'transcript' ? emptyTranscriptState() : emptyRunState())
    const after = applyClaudeEvent(before, event)
    states.set(sessionID, after)
    const out: StoreEvent[] = []
    // First sight always emits its status, changed or not: that event is what creates the record,
    // and the output events below are dropped by the store for a session it has never heard of.
    if (first || after.status !== before.status) out.push(...statusEvents(sessionID, after.status, after.error, after.denials))
    if (after.lastOutput && after.lastOutput !== before.lastOutput) out.push(...outputEvents(sessionID, after.lastOutput))
    return out
  }
}
