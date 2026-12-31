// Copilot CLI's half of normalisation: its listings and its folded session events in the store's
// vocabulary. The shared rules (and why the vocabulary is opencode's) live in ../normalise.ts.
import { isRecord, type ListedSession } from '../../types.ts'
import { outputEvents, statusEvents, type StoreEvent } from '../normalise.ts'

// Already carries id/title/time in milliseconds (sessions.ts converts them deliberately), so
// this is a projection rather than a conversion — `running` is dropped because liveness reaches
// the store through the event path, where it can be told apart from a finished run. An unnamed session
// keeps an empty title, never its id: that would replace the prompt a dispatched row shows (#46).
export const normaliseCopilotSessions = (rows: ListedSession[] | null | undefined): ListedSession[] =>
  (rows ?? []).map((s) => ({ id: s.id, title: typeof s.title === 'string' ? s.title : '', time: s.time }))

// Copilot CLI: index.ts already folds the JSONL and emits one `copilot.session` per change, so the
// state arrives whole and this only has to diff it against what was reported last.
export function copilotNormaliser(): (event: unknown) => StoreEvent[] {
  const last = new Map<string, { status: string; lastOutput: string }>()
  return (event: unknown) => {
    const e: Record<string, unknown> = isRecord(event) ? event : {}
    if (e.type !== 'copilot.session' || typeof e.sessionId !== 'string') return []
    const sessionID: string = e.sessionId
    const reported: string = typeof e.status === 'string' ? e.status : 'working'
    // Denied-tools parity with claude (M12): a copilot run refused a tool mid-run exits 0 and
    // reports `completed`, but tools it needed were silently withheld — the honest state is the
    // same synthetic needs-input claude renders, "a person has to attach and approve". Copilot's
    // denials carry no tool names (events.ts only counts them), so the banner takes denialLabel's
    // generic wording. A `failed` run keeps its failure: the error outranks the denial.
    const deniedTools: number = typeof e.deniedTools === 'number' ? e.deniedTools : 0
    const status: string = reported === 'completed' && deniedTools > 0 ? 'needs-input' : reported
    const lastOutput: string = typeof e.lastOutput === 'string' ? e.lastOutput : ''
    const before = last.get(sessionID)
    last.set(sessionID, { status, lastOutput })
    const out: StoreEvent[] = []
    if (!before || before.status !== status) {
      // A failed copilot run has no error text of its own: the CLI reports failure as an exit code
      // (or as a run that produced nothing), so the message is fleetview's own words rather than a
      // quoted one it does not have.
      out.push(...statusEvents(sessionID, status, status === 'failed' ? 'the copilot run ended without a result' : undefined, []))
    }
    if (lastOutput && lastOutput !== before?.lastOutput) out.push(...outputEvents(sessionID, lastOutput))
    return out
  }
}
