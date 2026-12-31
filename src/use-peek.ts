import { useEffect, useRef, useState } from 'react'
import { useInput } from 'ink'
import { EMPTY, atEnd, backspaceAt, deleteForwardAt, insertAt, motionOf, move, type TextCursor } from './text-cursor.ts'
import { parseMouseEvents } from './ui/mouse.ts'
import { questionOptions, severalQuestions, suggestedReply, approvalProblem, type PermissionFit } from './ui/peek.ts'
import { DEFAULT_BACKEND } from './backends/index.ts'
import { STILL_WORKING } from './backends/ps.ts'
import { httpStatus, isRecord } from './types.ts'
import type { AttachTarget, Backend, OpencodeMessage, SeedChain } from './types.ts'
import type { SessionStore } from './session-store.ts'
import type { RosterLine, RosterSession } from './ui/view-types.ts'

// Peek's controller: the state, the message fetch, the reply/answer paths and the panel's own key
// handling, lifted out of App so the roster closure stops carrying them. Everything App owns and
// this needs is passed in explicitly — there are no globals and no reaching back into App.
//
// `navRows`/`selectedKey`/`setSelectedKey` are what ↑/↓ walk (selection-follow), `attach` is what
// ⏎/→ do, `reconcile` is the shared per-worktree seed chain the failure paths reconcile through,
// and `rerender` is how the savedReplies ref (deliberately not state) reaches the screen.
// #355: y/a wait this long after a different request comes up, counted from the last press, so a key
// held or pressed twice for one request never approves the next. Longer than the usual delay before a
// held key starts repeating (about half a second).
const FRESH_REQUEST_MS = 1000
// Returns the check a key makes before answering request `id`: true means ignore the press.
function useRepeatGuard(target: RosterSession | null, id: string | undefined) {
  // `since` is when a different request replaced the one on screen; 0 for the one peek opened on. Kept
  // when a request leaves and comes back (a failed answer), which the user has already read.
  const oldest = useRef<{ target: RosterSession | null; id?: string; since: number }>({ target: null, since: 0 })
  if (oldest.current.target !== target) oldest.current = { target, id, since: 0 }
  else if (id && id !== oldest.current.id) oldest.current = { target, id, since: Date.now() }
  return () => {
    if (Date.now() - oldest.current.since >= FRESH_REQUEST_MS) return false
    oldest.current.since = Date.now()
    return true
  }
}

// Why a reply that failed must not be saved for a retry, or null when the server can't be reached and it
// should be. A refusal (400, 404) would be refused again on every poll. A request that timed out has been
// read, so sending it again could prompt twice. A 401 is saved: fleetview withholds the password until it
// has re-checked a server it lost the connection to (opencode/request.ts).
const whyNotSaved = (e: unknown): string | null => {
  if (e instanceof Error && e.name === 'TimeoutError') return 'no answer in time, so it may have been sent'
  const status = httpStatus(e)
  if (status === undefined || status === 401) return null
  return `refused: ${(isRecord(e) && typeof e.detail === 'string' && e.detail) || status}`
}

export function usePeek({
  store,
  navRows,
  selectedKey,
  setSelectedKey,
  attach,
  mode,
  setMode,
  rerender,
  reconcile,
  serverReady,
  attached,
  // Per-row backend wiring from App. `backendFor` resolves a row's adapter — opencode's included
  // (H2): the transcript, `!` and answer paths below ask whether it has listMessages/shell/
  // respondPermission/respondQuestion (#261). `backendRegistry` is how the saved-reply queue gets
  // back to the adapter a queued reply was meant for, by the name it recorded.
  backendFor,
  backendRegistry,
  // #253: written by Peek on each render. Until it names this request as fully shown, y/a refuse.
  permissionFit = { current: { fits: false, always: false } },
  watchShell,
  tell,
}: {
  store: SessionStore
  navRows: RosterLine[]
  selectedKey: string | null
  setSelectedKey: (key: string | null) => void
  attach: (target: AttachTarget) => void
  mode: string
  setMode: (mode: string) => void
  rerender: () => void
  reconcile: SeedChain
  serverReady: boolean
  attached: boolean
  backendFor: (row: RosterSession) => Backend
  backendRegistry: Record<string, Backend>
  permissionFit?: { current: PermissionFit }
  watchShell: (running: Promise<unknown> | undefined, projectKey: string, id: string, command: string, failed?: () => void) => void
  tell: (line: string) => void
}) {
  // "Undeliverable replies are saved and sent when the session's process starts again." Keyed by
  // `${projectKey}:${id}` so a saved reply follows its session and nothing else. Replies prefixed
  // with `!` are deliberately not saved — agent view doesn't either, because a shell command that
  // arrives much later is a different instruction than the one that was meant.
  // Each entry records the row's backend, so the re-send goes to the adapter that owns the session.
  const savedReplies = useRef(new Map<string, { body: string; backend: string }>())
  // M15: per-key send epoch. sendReply's success path deletes the saved key, which makes "user
  // sent a newer reply directly" indistinguishable from "nothing happened" — a failed flush's
  // catch would then re-queue the stale body and a later poll would deliver it AFTER the newer
  // reply (the "late reply is a different instruction" failure the comments above warn about).
  // Every successful send bumps the key's epoch; a flush only re-queues if the epoch it captured
  // is still current.
  const replyEpochs = useRef(new Map<string, number>())
  // peekTarget: same shape as target, captured when peek opens — unlike other dialog targets it
  // DOES follow explicit ↑/↓ while peek is open (selection-follow), but never passive store churn.
  const [peekTarget, setPeekTarget] = useState<RosterSession | null>(null)
  // null = loading, 'error' = failed, 'unsupported' = this backend has no message API, array = loaded
  const [peekMessages, setPeekMessages] = useState<OpencodeMessage[] | 'error' | 'unsupported' | null>(null)
  // M6: { id, message } | null — scoped to the session id it was raised for, so a reply that
  // fails after the user has already navigated to a different peek target can't paint its error
  // onto the wrong session (the failure race is real: navigation clears this to null immediately,
  // but the async .catch() can still resolve afterward with a stale closure over the old target).
  const [peekError, setPeekError] = useState<{ id: string; message: string } | null>(null)
  // The peek panel's own input, separate from dispatch. Text plus caret (#134); the string form is
  // what the rest of the hook reads, and setPeekReply replaces it whole with the caret at the end.
  const [peekEdit, setPeekEdit] = useState<TextCursor>(EMPTY)
  const peekReply = peekEdit.text
  const setPeekReply = (text: string) => setPeekEdit(atEnd(text))

  // #188: the transcript is a one-shot fetch, so an answer or reply sent from an open peek never
  // showed the model's response until peek was reopened. Refetching on every status change
  // (waiting → running → done) picks it up without a fetch per streamed token.
  const peekStatus = mode === 'peek' && peekTarget ? store.get(peekTarget.projectKey, peekTarget.id)?.status : undefined
  // What the last fetch was for: a refetch for the same session keeps the old transcript on screen
  // instead of flashing `loading…` over it.
  const fetchedFor = useRef<RosterSession | null>(null)

  // Fetch on open/selection-change; the cleanup's `cancelled` flag is the latest-wins guard —
  // a superseded effect instance's resolution can never write over a newer target's state.
  useEffect(() => {
    if (mode !== 'peek' || !peekTarget) {
      fetchedFor.current = null
      return
    }
    let cancelled = false
    const refetch = fetchedFor.current === peekTarget
    if (!refetch) setPeekMessages(null)
    fetchedFor.current = peekTarget
    // No listMessages (copilot): say so rather than render a fetch failure for a healthy session.
    const backend = backendFor(peekTarget)
    if (!backend.listMessages) {
      setPeekMessages('unsupported')
      return
    }
    backend
      .listMessages(peekTarget.id, peekTarget.projectKey)
      .then((msgs) => { if (!cancelled) setPeekMessages(msgs) })
      // A failed background refetch keeps the transcript already on screen rather than replacing it.
      .catch(() => { if (!cancelled) setPeekMessages((prev) => (refetch && Array.isArray(prev) ? prev : 'error')) })
    return () => { cancelled = true }
  }, [mode, peekTarget, peekStatus])

  // Space on a roster row opens the panel on it.
  const openPeek = (row: RosterSession) => {
    setPeekTarget(row)
    setPeekError(null)
    setMode('peek')
  }

  // Oldest-first: session-store's pendingFor sorts by asked-order (M5).
  const peekPending = mode === 'peek' && peekTarget ? store.pendingFor(peekTarget.projectKey, peekTarget.id) : []
  // Answerable in place now: a question's options are pickable by number, and anything else can
  // be answered by typing in the peek reply input.
  const peekPendingQuestions =
    mode === 'peek' && peekTarget ? store.pendingQuestionsFor(peekTarget.projectKey, peekTarget.id) : []
  const repeatsPermission = useRepeatGuard(peekTarget, peekPending[0]?.id)
  const repeatsQuestion = useRepeatGuard(peekTarget, peekPendingQuestions[0]?.id)

  // Sends a follow-up to the peeked session. A `!` prefix runs the rest as a shell command
  // instead: "Prefix a reply with `!` to send a Bash command instead."
  const sendReply = async (text: string, row: RosterSession) => {
    setPeekReply('')
    setPeekError(null)
    const bang = text.startsWith('!')
    const body = bang ? text.slice(1).trim() : text
    if (!body) return
    const key = `${row.projectKey}:${row.id}`
    const backend = backendFor(row)
    // The saved-reply queue below is server surface the adapter declares (#322), not a question of
    // whether an adapter exists or what it is called.
    const external = !backend.capabilities.savedReplies
    // A `!` reply is the backend's shell route; the process-backed CLIs have no equivalent, and
    // sending the command as a prompt would run something else entirely.
    const shell = backend.shell
    if (bang && !shell) return setPeekError({ id: row.id, message: "! shell replies run on opencode only" })
    try {
      if (shell && bang) {
        const { running } = await shell(row.id, body, row.projectKey)
        // Both: the error line for a peek still open here, the notice for one that has moved on.
        watchShell(running, row.projectKey, row.id, body, () => setPeekError({ id: row.id, message: 'the shell command failed after it started' }))
      }
      // A follow-up IS in the Backend contract (prompt()) — on opencode it is the same promptAsync
      // call this always made, and on both process backends it is a resume of the same session.
      else await backend.prompt(row.id, body, row.projectKey)
      replyEpochs.current.set(key, (replyEpochs.current.get(key) ?? 0) + 1) // M15: supersedes any in-flight flush
      savedReplies.current.delete(key)
    } catch (e) {
      // M15: a process backend refuses a follow-up while its run is still going — say that, not
      // "refused the resume", so the user knows waiting (or ^x) is the fix.
      if (e instanceof Error && e.message === STILL_WORKING) return setPeekError({ id: row.id, message: STILL_WORKING })
      if (bang) {
        // A shell command that arrives minutes later is a different instruction than the one meant.
        setPeekError({ id: row.id, message: "couldn't run it — shell commands aren't saved" })
        return
      }
      // A backend that doesn't declare saved replies (a process backend refusing a resume) gets the
      // failure reported rather than a silent retry on every poll.
      if (external) return setPeekError({ id: row.id, message: `couldn't send — ${backend.name} refused the resume` })
      const lost = whyNotSaved(e)
      if (lost) return setPeekError({ id: row.id, message: `couldn't send — ${lost}` })
      savedReplies.current.set(key, { body, backend: backend.name })
      setPeekError({ id: row.id, message: "couldn't send — saved for when it's reachable" })
      rerender()
    }
  }

  // Retried on the project poll rather than on a reachability signal. Waiting for one meant waiting
  // for `offlineProjects` to change, which a failed reply never does — so the queue sat there until
  // something unrelated happened. Just trying again on a timer is simpler and self-correcting: a
  // send that can't reach the server goes straight back in the queue for the next tick.
  const flushSavedReplies = useRef(() => {})
  flushSavedReplies.current = () => {
    for (const [key, saved] of [...savedReplies.current]) {
      const at = key.lastIndexOf(':')
      const projectKey = key.slice(0, at)
      const id = key.slice(at + 1)
      savedReplies.current.delete(key)
      const epoch = replyEpochs.current.get(key) ?? 0 // M15: captured before the send
      const backend = backendRegistry[saved.backend]
      // Through the adapter that owns the session, never a raw opencode client (#322). One that has
      // gone from the registry is a failed send: the reply stays queued.
      ;(backend ? backend.prompt(id, saved.body, projectKey) : Promise.reject(new Error(`no ${saved.backend} backend`)))
        .then(() => rerender())
        .catch((e: unknown) => {
          // Compare-and-swap: only re-queue when the slot is still empty AND no send for this key
          // succeeded since the flush started (M15). The user can type a new reply while this send
          // is in flight — an unconditional re-add would overwrite it with the stale body — and a
          // direct sendReply success leaves the slot empty, so without the epoch check a failed
          // flush would resurrect a reply the user already superseded.
          if (!savedReplies.current.has(key) && (replyEpochs.current.get(key) ?? 0) === epoch) {
            const lost = whyNotSaved(e)
            if (!lost) savedReplies.current.set(key, saved)
            else {
              // Both, as a failed `!` does: the panel for a peek still open here, the notice for any other.
              setPeekError({ id, message: `couldn't send the saved reply — ${lost}` })
              tell(`couldn't send the saved reply to "${store.get(projectKey, id)?.title || id}": ${lost}`)
            }
          }
          rerender()
        })
    }
  }

  // Picks option N of the oldest pending question. The reply body is one answer array per
  // question, each holding the chosen labels, so a single choice is [[label]].
  // A failed answer's recovery. The shared chain re-reads opencode's GET /permission and /question,
  // which only knows opencode's requests: for any other backend it would "succeed" without the
  // request in it, and the unanswered request would vanish (#322). Those resolve as unreconciled,
  // so the caller re-applies the request it cleared.
  const reconcileFor = (backend: Backend, projectKey: string) =>
    backend.name === DEFAULT_BACKEND ? reconcile(projectKey) : Promise.resolve({ permissions: false, questions: false })

  const answerQuestion = async (index: number, row: RosterSession) => {
    // No respondQuestion: there is no channel to deliver the answer on, so clearing the banner
    // locally would be a lie the next poll would immediately contradict.
    const backend = backendFor(row)
    const respond = backend.respondQuestion
    if (!respond) {
      return setPeekError({ id: row.id, message: 'this backend has no way to take an answer — → to attach' })
    }
    const request = peekPendingQuestions[0]
    const option = questionOptions(request)[index]
    if (!option) return
    setPeekError(null)
    // Optimistic, matching the permission path: clear locally so the banner goes immediately.
    store.apply(row.projectKey, { type: 'question.replied', properties: { sessionID: row.id, requestID: request.id } })
    try {
      await respond(request.id, [[option.label]], row.projectKey)
    } catch {
      setPeekError({ id: row.id, message: "couldn't answer question" })
      const reconcile = reconcileFor(backend, row.projectKey)
      reconcile.then((outcome) => {
        if (!outcome.questions) store.apply(row.projectKey, { type: 'question.asked', properties: request })
      })
    }
  }

  useInput(
    (input, key) => {
      if (parseMouseEvents(input).length) return // clicks are a roster affordance; not text
      // Same disambiguation as the dispatch input: with text in the reply, printable keys are
      // text; with it empty they are commands. That is what lets y/a/d and the number keys keep
      // working while a reply input owns the panel.
      const replyEmpty = peekReply.length === 0
      // Ink's own Ctrl+C handling is off (the dispatch input needs it), so every mode has to
      // answer for it or the key is silently inert.
      if (key.ctrl && input === 'c') {
        if (!replyEmpty) return setPeekReply('')
        setMode('roster')
        setPeekTarget(null)
        setPeekMessages(null)
        setPeekError(null)
        return
      }
      // #134: with a draft, the arrows move its caret (⌥/ctrl+arrow and ESC b/f by word). This
      // sits above the escape/attach branches so a ← or → with text never closes the panel or
      // attaches — the #61 guarantee that a draft cannot be thrown away by a navigation key.
      if (!replyEmpty) {
        const motion = motionOf(input, key)
        if (motion) return setPeekEdit((s) => move(s, motion))
      }
      if (key.escape || (replyEmpty && (key.leftArrow || input === ' '))) {
        if (!replyEmpty) return setPeekReply('')
        setMode('roster')
        setPeekTarget(null)
        setPeekMessages(null)
        setPeekReply('')
        setPeekError(null)
      } else if (!replyEmpty && key.return && peekTarget) {
        void sendReply(peekReply.trim(), peekTarget)
      } else if (!replyEmpty && key.backspace) {
        setPeekEdit(backspaceAt)
      } else if (!replyEmpty && key.delete) {
        setPeekEdit(deleteForwardAt)
      } else if (key.tab) {
        // "Tab fills the input with a suggested reply." Only ever the session's own words — the
        // first option of the question it asked.
        const suggestion = suggestedReply(peekPendingQuestions[0])
        if (suggestion) setPeekReply(suggestion)
      } else if (key.upArrow || key.downArrow) {
        // #61: a typed reply is state worth protecting, the same way escape and Ctrl+C already
        // treat it. Retargeting `peekTarget` while a draft is live meant the next ⏎ sent the text
        // written for one session to a different one — a real `--resume`/`promptAsync` against the
        // wrong agent in the wrong repo, with no undo. So the first arrow with a draft consumes the
        // key to clear it, and only the next one navigates.
        if (!replyEmpty) return setPeekReply('')
        // Walk the session rows in screen order by their group-form nav key — the same key the
        // roster arrows and mouse set. Using `flat`/`keyOf` here compared two key vocabularies
        // (group-form selectedKey vs worktree-form keyOf), so the lookup never matched in state
        // grouping and every peek arrow jumped relative to row 0 instead of the peeked row.
        // flatMap rather than filter: it narrows the union to the session lines, so the `.session`
        // read below is the same one the roster draws and not a hope about what came back.
        const sessRows = navRows.flatMap((r) => (r.type === 'session' ? [r] : []))
        const cur = sessRows.findIndex((r) => r.key === selectedKey)
        const base = cur >= 0 ? cur : 0
        // Past gone rows, which space refuses too: a reply there goes to a session that doesn't exist.
        const nr = key.upArrow ? sessRows.slice(0, base).findLast((r) => !r.session.ghost) : sessRows.slice(base + 1).find((r) => !r.session.ghost)
        if (nr) {
          setSelectedKey(nr.key)
          setPeekTarget(nr.session)
          setPeekError(null)
        }
      } else if ((key.return || key.rightArrow) && peekTarget) {
        // #61: → with a draft used to fall through here and throw the draft away; since #134 the
        // motion branch above consumes it, so only an empty reply reaches attach.
        attach(peekTarget)
      } else if (
        replyEmpty &&
        /^[1-9]$/.test(input) &&
        peekTarget &&
        // Only when there are numbered choices to pick. An option-less question asks for a typed
        // reply, and that reply is allowed to start with a digit.
        questionOptions(peekPendingQuestions[0]).length > 0
      ) {
        if (!repeatsQuestion()) void answerQuestion(Number(input) - 1, peekTarget)
      } else if (replyEmpty && /^[1-9]$/.test(input) && peekTarget && severalQuestions(peekPendingQuestions[0])) {
        setPeekError({ id: peekTarget.id, message: `it ${severalQuestions(peekPendingQuestions[0])}: → to attach and answer them` })
      } else if (replyEmpty && (input === 'y' || input === 'a' || input === 'd') && peekTarget && peekPending.length > 0) {
        const payload = peekPending[0] // oldest first
        // Same gate as answerQuestion: a backend whose denials are reported after the fact has
        // nothing listening for y/a/d, so the key says why instead of pretending.
        const backend = backendFor(peekTarget)
        const respond = backend.respondPermission
        if (!respond) {
          return setPeekError({ id: peekTarget.id, message: 'this backend has no way to take an answer — → to attach' })
        }
        // #253: peek could not show the whole request (or, for `a`, what it saves), so it only takes
        // a deny; approving means attaching and reading it there. The hint says so, and a refused key
        // says why in the error line rather than doing nothing.
        const problem = input === 'd' ? null : approvalProblem(permissionFit.current, payload, input === 'a' ? 'a' : 'y')
        if (problem) return setPeekError({ id: peekTarget.id, message: problem })
        // Silently: an error line would take the row a request that just fits needs, and withdraw y/a.
        if (input !== 'd' && repeatsPermission()) return
        const reply = input === 'y' ? 'once' : input === 'a' ? 'always' : 'reject'
        setPeekError(null)
        // optimistic: apply the reply locally exactly as the real SSE permission.replied would,
        // so the banner clears immediately regardless of server round-trip latency.
        store.apply(peekTarget.projectKey, {
          type: 'permission.replied',
          properties: { sessionID: peekTarget.id, requestID: payload.id, reply },
        })
        respond(payload.id, reply, peekTarget.projectKey)
          .catch(() => {
            setPeekError({ id: peekTarget.id, message: "couldn't answer permission" })
            // I1: a failed respond can mean the request never landed (server unreachable — the
            // original I3 case) OR that it already landed elsewhere (a concurrent answer from an
            // attached terminal, or a duplicate POST from a double keypress) and this catch is
            // just late news. Blindly re-adding would resurrect an already-answered permission
            // (phantom "waiting", poisoned retries). Reconcile via the authoritative reseed
            // instead — only fall back to a blind re-add when the reconcile fetch itself fails.
            // Through the shared chain, so this cannot interleave with a reconnect's seed for the
            // same project and resurrect an already-answered permission. If the reconcile itself
            // couldn't reach the server, fall back to putting the permission back — an unanswered
            // request the user can't see is worse than one shown twice.
            const reconcile = reconcileFor(backend, peekTarget.projectKey)
            reconcile.then((outcome) => {
              // Only the permission list matters here; an unrelated endpoint failing must not put
              // an answered permission back on screen.
              if (!outcome.permissions) {
                store.apply(peekTarget.projectKey, { type: 'permission.asked', properties: payload })
              }
            })
          })
      } else if (key.backspace || key.delete) {
        return // an empty reply has nothing to delete, and the key must not type anything
      } else if (input && !key.ctrl && !key.meta) {
        const text = input.replace(/[\r\n]+/g, ' ').replace(/[\u0000-\u001F\u007F]/g, '')
        if (text) setPeekEdit((s) => insertAt(s, text))
      }
    },
    { isActive: mode === 'peek' && serverReady && !attached },
  )

  // M6: only surface peekError when it was raised for the session currently being peeked.
  const peekErrorMessage = peekError && peekTarget && peekError.id === peekTarget.id ? peekError.message : null
  const savedReply = peekTarget ? savedReplies.current.get(`${peekTarget.projectKey}:${peekTarget.id}`)?.body ?? null : null

  return {
    peekTarget,
    peekMessages,
    peekReply,
    peekReplyCursor: peekEdit.cursor,
    peekPending,
    peekPendingQuestions,
    peekErrorMessage,
    savedReply,
    openPeek,
    flushSavedReplies,
  }
}
