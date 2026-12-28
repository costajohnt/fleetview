// The shared half of normalisation: turning what a backend reports into the two shapes session-store
// already reduces — the rows `setSessions` takes, and the events `apply` takes. Each process
// backend's own normaliser lives in its adapter folder (claude/normalise.ts, copilot/normalise.ts)
// and builds on the helpers here. opencode has none: its payloads pass through untouched, and this
// must never become a place opencode's payloads get rewritten.
//
// The alternative was teaching session-store three vocabularies. That store is the most heavily
// tested module in the repo (statuses, run spans, error staleness, the seq watermark) and every one
// of those rules is about opencode's semantics, so the cheaper and safer seam is here: a backend's
// facts get expressed in opencode's event vocabulary once, and the store keeps its single meaning of
// `busy`, `session.error`, `permission.asked`.
//
// Pure and stateful-per-subscription, not per-call: a process-backed backend reports a folded run
// state, so "what changed" only exists relative to what was reported last. One normaliser instance
// belongs to one events() subscription (one backend, one directory).
import { isRecord, type OpencodeEvent } from '../types.ts'

// An opencode-shaped bus event, which is what session-store.apply switches on.
// The store's own wire vocabulary, since #99 typed it: everything a normaliser emits must be one
// of the shapes session-store already accepts, and saying so here is what keeps a backend from
// inventing a fourth vocabulary the store silently drops.
export type StoreEvent = OpencodeEvent

// The status half of a backend's state, in store events. Order matters and is load-bearing:
//   - `session.status busy` is what sets hasRun/clears a previous error, so it leads.
//   - `session.error` after an idle, because the store lets `busy` outrank an error and an idle is
//     what lets the error surface.
//   - `permission.asked` after the idle that clears the previous run's pending entries, or the idle
//     would wipe the very entry that says why the row is waiting.
// One synthetic id per session, so a second denied run replaces the banner rather than stacking a
// duplicate, and so the resume path above can retire it by name.
const deniedRequestId = (sessionID: string) => `${sessionID}:denied`

export function statusEvents(sessionID: string, status: string, error: string | undefined, denials: unknown[]): StoreEvent[] {
  const idle: StoreEvent = { type: 'session.status', properties: { sessionID, status: { type: 'idle' } } }
  if (status === 'working') {
    return [
      { type: 'session.status', properties: { sessionID, status: { type: 'busy' } } },
      // Retires the synthetic denial below. `busy` deliberately does NOT clear pending state in the
      // store (a session stays busy while blocked on a real opencode permission), and a pending
      // entry outranks `running` in the row's status — so without this a session unblocked by
      // attaching and approving would read `needs input` forever while it visibly worked. A delete
      // of a key that isn't there is a no-op, so this costs nothing on every other resume.
      { type: 'permission.replied', properties: { sessionID, requestID: deniedRequestId(sessionID) } },
    ]
  }
  if (status === 'failed') return [idle, { type: 'session.error', properties: { sessionID, error: error ?? true } }]
  // The name opencode gives an aborted turn, which the store already turns into `stopped` (#21)
  // rather than an error. Spoken here so a process-backed stop lands the same way.
  if (status === 'aborted') return [idle, { type: 'session.error', properties: { sessionID, error: { name: 'MessageAbortedError' } } }]
  if (status === 'needs-input') {
    return [
      idle,
      // A synthetic permission, not a real one: the run is over and there is nothing on the wire to
      // answer. It exists so the row lands in `needs input` — which is the truth, a person has to
      // attach and approve — and the backend having no respondPermission is what stops
      // the roster offering to answer it from here. Keyed per session so a second denied run
      // replaces the entry rather than stacking a second identical banner.
      {
        type: 'permission.asked',
        properties: {
          sessionID,
          id: deniedRequestId(sessionID),
          // The union's PermissionAsked names the field `permission`, and it is what the peek
          // banner prints — title/description are not part of the store's vocabulary.
          permission: denialLabel(denials),
        },
      },
    ]
  }
  // 'completed' and 'idle' are the same event: the store decides between `done` and `idle` from
  // whether it ever saw the session run, which is more than this function knows.
  return [idle]
}

// What the run asked for and did not get. The payload shape is the CLI's own (`tool_name` on claude's
// permission_denials), so only the field that names the tool is read.
function denialLabel(denials: unknown[]): string {
  const names = denials.map((d) => (isRecord(d) && typeof d.tool_name === 'string' ? d.tool_name : null)).filter(Boolean)
  if (names.length === 0) return 'the run was refused a tool it needed'
  return `${[...new Set(names)].join(', ')} — attach to approve`
}

// The last-output half. Two events because that is what the store's part-attribution requires: a
// `message.updated` naming an assistant message, then the text part carrying the same messageID.
// The id is derived from the session rather than the backend's own message ids, which the folded
// state does not keep — the store only uses it to tie a part to the message it belongs to.
export const outputEvents = (sessionID: string, text: string): StoreEvent[] => [
  { type: 'message.updated', properties: { sessionID, info: { id: `${sessionID}:assistant`, role: 'assistant' } } },
  { type: 'message.part.updated', properties: { sessionID, part: { type: 'text', messageID: `${sessionID}:assistant`, text } } },
]
