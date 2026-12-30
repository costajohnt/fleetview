import React from 'react'
import { basename } from 'node:path'
import { Box, Text } from 'ink'
import stringWidth from 'string-width'
import { graphemes, osc8, stripControl, oneLine } from '../text-utils.ts'
import { caretParts } from '../text-cursor.ts'
import { caretChildren } from './caret.ts'
import { prStatus, prColor } from '../pull-requests.ts'
import { permissionLabel, questionLabel, messageBody, errorLabel, isAbortError } from '../session-store.ts'
import { theme } from './theme.ts'
import type { OpencodeMessage, PullRequest } from '../types.ts'
import type { PeekPermission, PeekQuestion, PeekQuestionOption, PeekRow, RosterSession } from './view-types.ts'

// Only 'text' parts are ever the actual reply — 'reasoning' parts carry `.text` too but are
// chain-of-thought and must never render (see .superpowers/sdd/v3-task-1-2-report.md).
// #32: a shell job's message has no text part at all, so a message with nothing to say falls back
// to its tool parts' output — see messageBody, which `fleetview logs` shares so the two surfaces
// can't disagree about what a session said. It owns the defensive shape handling (a message missing
// `parts` would otherwise throw inside render, and an exception in an Ink render takes down the
// whole app rather than one panel) and the stripControl (M12) this line used to do.
const messageText = (m: OpencodeMessage) => messageBody(m)

const ROLE_LABEL: Record<string, string> = { user: 'you:', assistant: 'opencode:' }

// Hard-wraps `text` to terminal rows: split on '\n', then chop each resulting line into chunks at
// most `columns` cells wide. Pure + exported so truncation math (F3) is unit-testable without ink.
// Chunks by grapheme cluster (M5: shared with the snippet/roster truncation helper), not code
// unit, so a surrogate pair or emoji+modifier sequence never gets split across chunks (M2).
// #253: measured in display cells with string-width (what Ink itself measures with), so a wide
// CJK or emoji glyph counts as 2 and the row count here is the row count on screen. Tabs are
// expanded to spaces at 8-column stops first, since string-width counts a tab as 0 and the
// terminal moves up to 8.
export function wrapLines(text: string, columns: number) {
  const width = Math.max(1, columns || 80)
  return text.split('\n').flatMap((line) => {
    if (line.length === 0) return ['']
    const chunks = []
    let chunk = ''
    let used = 0
    let col = 0 // column within the source line, for tab stops
    for (const g of graphemes(line)) {
      const cell = g === '\t' ? ' '.repeat(8 - (col % 8)) : g
      col += g === '\t' ? cell.length : stringWidth(g)
      for (const piece of g === '\t' ? [...cell] : [cell]) {
        const w = stringWidth(piece)
        if (used + w > width && used > 0) {
          chunks.push(chunk)
          chunk = ''
          used = 0
        }
        chunk += piece
        used += w
      }
    }
    chunks.push(chunk)
    return chunks
  })
}

// permissionLabel/questionLabel used to live here. They moved to session-store.ts when the roster
// row started previewing the same pending request this panel banners (#7) — one label, one place,
// so the row and the panel can never describe the same request differently.

// A reply answers every question of a request at once, so one that asks several can't take a single
// pick. Says so, for peek's hint and `fleetview answer`; null for an ordinary request.
export const severalQuestions = (q: PeekQuestion | null | undefined): string | null => {
  const count = q?.questions?.length ?? 0
  return count > 1 ? `asks ${count} questions at once` : null
}

// Stripped here rather than at each render site so peek's numbered list, the Tab suggestion and
// use-peek's answer all get a clean label from one place. Stripping before the answer goes back on
// the wire is deliberate: a label that only matches with an ESC in it is not a label worth echoing.
// None for a request with several questions (severalQuestions): a pick would answer only the first.
export const questionOptions = (q: PeekQuestion | null | undefined): PeekQuestionOption[] =>
  (severalQuestions(q) ? [] : q?.questions?.[0]?.options ?? []).map((o) => (typeof o?.label === 'string' ? { ...o, label: stripControl(o.label) } : o))

// "Press Tab to fill the input with a suggested reply." The only reply fleetview can suggest honestly
// is one the session already offered: the first option of a pending question. With no options
// there is nothing to suggest, and inventing one would put words in the user's mouth.
export const suggestedReply = (question: PeekQuestion | null | undefined) => questionOptions(question)[0]?.label ?? null

// "A `waiting Nm` line shows how long the session has waited — different from the row's age." The
// row's age is how long the session has existed; this is how long it has been sitting on you.
export function waitedLabel(since: number | undefined, now = Date.now()) {
  if (!since) return null
  const sec = Math.max(0, Math.floor((now - since) / 1000))
  if (sec < 60) return `waiting ${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `waiting ${min}m`
  const hr = Math.floor(min / 60)
  return hr < 24 ? `waiting ${hr}h` : `waiting ${Math.floor(hr / 24)}d`
}

// M7: caps a single banner line to at most `maxRows` wrapped rows, ellipsizing the last one if it
// still overflows after wrapping — a long permission pattern or question can't push past the
// reserved space and overflow the viewport. The ellipsis replaces whole graphemes until it fits
// in `columns` cells.
function wrapBanner(text: string, columns: number, maxRows = 2) {
  const wrapped = wrapLines(text, columns)
  if (wrapped.length <= maxRows) return wrapped
  const capped = wrapped.slice(0, maxRows)
  const g = graphemes(capped[maxRows - 1])
  while (g.length > 0 && stringWidth(g.join('')) + 1 > Math.max(1, columns)) g.pop()
  capped[maxRows - 1] = g.join('') + '…'
  return capped
}

// One row of a hint line: cut at `columns` cells so a narrow terminal never wraps it (#253).
const oneRow = (text: string, columns: number) => wrapLines(text, columns)[0]

// "Open the peek panel to see them all" — the row can only show a number and a colour, so peek is
// where a session's pull requests are actually listed, one per line, with the URL that the row
// deliberately does not hyperlink.
const prLine = (pr: PullRequest) => `${`#${pr.number}`} ${prStatus(pr)}${pr.url ? ` · ${pr.url}` : ''}`


// messages: null = loading, 'error' = fetch failed, [] = loaded-but-empty, array = loaded turns.
// pending: this session's pendingPermissions, OLDEST first — only the oldest is answerable, the
// rest just count toward the "(+N more)" hint. pendingQuestions: same shape, and answerable here —
// a question's predefined choices render as a numbered list and a number key picks one; anything
// else takes a typed reply. error: peek-local respondPermission failure line.
// The row peek is open on. Only these four fields are read here, and a caller may hold nothing more
// than a title and a project (App re-reads the live row, the fixtures build one by hand).
export type PeekTarget = Pick<RosterSession, 'title' | 'projectKey' | 'waitingSince' | 'prs'>

// null = loading, 'error' = the fetch failed, 'unsupported' = this backend has no wire transcript,
// an array = the loaded turns (possibly empty).
export type PeekMessages = OpencodeMessage[] | null | 'error' | 'unsupported'

// What peek last showed for the oldest permission: which request, its label and the scope `a`
// saves, and whether the label (`fits`) and the scope (`always`) were on screen in full.
export type PermissionFit = { id?: string; label?: string; scope?: string; fits: boolean; always: boolean }

// The scope `a` saves as allow rules, when the backend says (opencode 2.x `save`, 1.x `always`), as
// one line. Empty when absent or not a list. Shared with use-peek so both compare the same text.
export const permissionScope = (p: PeekPermission | undefined): string => {
  const always: unknown = p?.always
  return Array.isArray(always) && always.length ? oneLine(always.map(String).join(', ')) : ''
}

// Why y or a may not approve `payload`, or null when it may. Peek must have last shown this very
// request (id, label and scope all equal, so a re-ask under the same id with new content is not
// approved off the old render) with its whole label, and for `a` the whole scope it saves.
export function approvalProblem(shown: PermissionFit, payload: PeekPermission, key: 'y' | 'a'): string | null {
  const same = shown.id === payload.id && shown.label === permissionLabel(payload) && shown.scope === permissionScope(payload)
  if (!same || !shown.fits) return 'request not fully shown: → to attach, d to deny'
  if (key === 'a' && !shown.always) return 'what a saves is not shown: → to attach, y or d'
  return null
}

export type PeekProps = {
  target: PeekTarget
  messages: PeekMessages
  pending?: PeekPermission[]
  pendingQuestions?: PeekQuestion[]
  error?: string | null
  maxRows?: number
  columns?: number
  reply?: string
  // Caret offset into `reply` (#134); defaults to the end.
  replyCursor?: number
  savedReply?: string | null
  now?: number
  prReason?: string | null
  // #113.4: the merge-back command for a finished isolated session, already filled in with the
  // repository and branch. Shown rather than run: merging is the user's call, it can conflict, and
  // a TUI keypress is the wrong place to touch a checkout that may have work in it.
  mergeBack?: string | null
  canAnswer?: boolean
  backend?: string | null
  // #253: set on every render to which request is oldest and whether its whole label (`fits`) and
  // the scope `a` saves (`always`) are on screen, so use-peek can refuse y/a for a request the user
  // could not read.
  permissionFit?: { current: PermissionFit }
}

export function Peek({
  target,
  messages,
  pending = [],
  pendingQuestions = [],
  error,
  maxRows = Infinity,
  columns = 80,
  reply = '',
  replyCursor,
  savedReply = null,
  now,
  prReason = null,
  mergeBack = null,
  // Whether this session's backend can take an answer from the roster (respondPermission /
  // respondQuestion). The banners are unaffected — a blocked session is blocked either way — but the
  // `y allow · a always · d deny` line would be an offer fleetview cannot keep, so it is replaced by
  // what the user actually has to do.
  canAnswer = true,
  backend = null,
  permissionFit,
}: PeekProps) {
  let lines: PeekRow[]
  if (messages === null) lines = [{ text: 'loading…', dim: true }]
  else if (messages === 'error') lines = [{ text: "couldn't load messages", dim: true }]
  else if (messages === 'unsupported') lines = [{ text: 'no transcript over the wire — → to attach and read it', dim: true }]
  else if (messages.length === 0) lines = [{ text: 'no messages yet', dim: true }]
  else {
    lines = messages.slice(-2).flatMap((m) => {
      const role = m?.info?.role
      const body = messageText(m)
      // #24: a failed turn carries its reason on `info.error` and, in the case that motivated this
      // (a model without tool support), no text at all — so peek rendered an empty `opencode:` reply
      // and said nothing about the failure. Emitted whenever the error exists rather than only when
      // the body is empty, so a turn that said something before failing keeps both. errorLabel
      // stripControls it, like every other model-provided string this panel renders (M12).
      // #188: a turn the user stopped carries an abort error (1.x MessageAbortedError, 2.x
      // `aborted` via v1Error) that the roster already reads as `stopped`; peek says the same.
      const stopped = isAbortError(m?.info?.error)
      const err = stopped ? null : errorLabel(m?.info?.error)
      // The assistant speaks as the row's backend (#233: claude rows read their transcript too).
      const label = role === 'assistant' && backend ? `${backend}:` : role ? ROLE_LABEL[role] ?? `${stripControl(String(role))}:` : 'message:'
      const rows: PeekRow[] = [{ text: label, dim: true }]
      if (body || !(err || stopped)) rows.push({ text: body })
      if (stopped) rows.push({ text: 'stopped', dim: true })
      if (err) rows.push({ text: `error: ${err}`, color: theme.danger })
      return rows
    })
  }

  const waited = waitedLabel(target.waitingSince, now)
  const prs = target.prs ?? []
  // Each line is truncated rather than wrapped: a pull request URL is long, and letting three of
  // them wrap would eat the body of the panel on a narrow terminal.
  // String(), not `?? ''`: `url` is optional on the wire type, and the line itself already
  // interpolates it — so an absent url renders exactly what it always did rather than silently
  // becoming a hyperlink to nowhere.
  const prRows = prs.map((pr) => ({ text: pr.url ? osc8(pr.url, oneRow(prLine(pr), columns)) : oneRow(prLine(pr), columns), color: prColor(pr) }))
  // No pull requests and a reason means gh could not answer. Saying so here rather than as a
  // startup notice keeps fleetview from nagging in every repository that will never have one.
  const prReasonRow = prs.length === 0 && prReason ? oneRow(prReason, columns) : null
  // Truncated, not wrapped, for the same reason the pull request lines are: a long repository path
  // would otherwise eat the panel on a narrow terminal.
  const mergeBackRow = mergeBack ? oneRow(`merge back: ${mergeBack}`, columns) : null
  const permLineText = pending.length > 0
    ? `⚠ permission: ${permissionLabel(pending[0])}${pending.length > 1 ? ` (+${pending.length - 1} more)` : ''}`
    : null
  const questionLineText = pendingQuestions.length > 0
    ? `? question: ${questionLabel(pendingQuestions[0])}${pendingQuestions.length > 1 ? ` (+${pendingQuestions.length - 1} more)` : ''}`
    : null
  const questionRows = questionLineText ? wrapBanner(questionLineText, columns) : []
  // #253: the permission banner is a consent prompt, so it is never capped like the question
  // banner: it takes every row it needs and the message body gives them up. The rows it can have
  // are what remains after everything else peek must draw, its own hint row, and one body row for
  // the `…` that says output was cut.
  const extras = (waited ? 1 : 0) + (savedReply ? 1 : 0) + prRows.length + (prReasonRow ? 1 : 0) + (mergeBackRow ? 1 : 0)
  const permRoom = maxRows - (2 + extras + (questionLineText ? questionRows.length + 1 : 0) + (error ? 1 : 0) + 2)
  const permFull = permLineText ? wrapLines(permLineText, columns) : []
  const permFits = permFull.length <= permRoom
  // Still too long: show what fits, and the hint below withdraws y/a in favour of attaching.
  const permRows = permFits || !permLineText ? permFull : wrapBanner(permLineText, columns, Math.max(1, permRoom))
  // What `a` saves is shown whole or not at all: a scope cut with `…`, or one the backend did not
  // report, would be approving rules the user never read, so `a` is withdrawn in both cases.
  const scope = permissionScope(pending[0])
  const fullHint = `y allow · a always (${scope}) · d deny`
  const scopeFits = scope !== '' && wrapLines(fullHint, columns).length === 1
  if (permissionFit) {
    permissionFit.current = {
      id: pending[0]?.id,
      label: pending[0] ? permissionLabel(pending[0]) : undefined,
      scope,
      fits: permFits,
      always: permFits && scopeFits,
    }
  }
  const permHint = oneRow(
    !canAnswer
      ? `${backend ?? 'this backend'} can't be answered from here — → to attach`
      : !permFits
        ? '→ attach to review · d deny'
        : scopeFits
          ? fullHint
          : scope
            ? 'y allow · → attach to review what a saves · d deny'
            : 'y allow · d deny',
    columns,
  )
  // "When the session asks a question with predefined choices, the peek panel shows them as a
  // numbered list and you can press a number key to pick one." Capped at 9 because that's how
  // many single keypresses there are — and capped again below by whatever the viewport allows,
  // since banners plus nine options can exceed a short terminal on their own.
  const several = severalQuestions(pendingQuestions[0])
  const allOptions = questionLineText ? questionOptions(pendingQuestions[0]).slice(0, 9) : []
  // Fixed cost before options: title + reply + each banner and its hint + the error line.
  const fixedReserve =
    2 + extras + (permLineText ? permRows.length + 1 : 0) + (questionLineText ? questionRows.length + 1 : 0) + (error ? 1 : 0)
  // Leave at least one row for the body; drop options rather than overflow the panel.
  const options = allOptions.slice(0, Math.max(0, maxRows - fixedReserve - 1))
  const optionsHidden = allOptions.length - options.length

  // Truncation must count rendered terminal ROWS, not message entries — a wrapped multi-line
  // message otherwise overflows the viewport even though it "counted" as one line (F3).
  // `color` rides along with `dim` so a wrapped error line keeps its colour on every row it takes.
  const rows = lines.flatMap((l) => wrapLines(l.text, columns).map((text) => ({ text, dim: l.dim, color: l.color })))
  // reserve: title row + (permission banner rows + hint row) + (question banner rows + hint row) + (error row), all optional
  // reserve also covers the numbered options and the always-present reply input line.
  const reserved =
    2 +
    extras +
    (permLineText ? permRows.length + 1 : 0) +
    (questionLineText ? questionRows.length + 1 + options.length : 0) +
    (error ? 1 : 0)
  // When the banners alone fill the viewport there is no body to show. Emitting a floor of one row
  // regardless would put the panel over maxRows, so an over-full panel drops the body entirely
  // rather than overflowing the terminal.
  const roomForBody = maxRows - reserved
  const bodyRows = Math.max(0, roomForBody)
  const truncated = rows.length > bodyRows
  const slice = truncated ? rows.slice(0, Math.max(0, bodyRows - 1)) : rows

  const titleText = oneRow(target.title ?? '', Math.max(8, Math.floor(columns / 2)))
  return React.createElement(
    Box,
    { flexDirection: 'column' },
    React.createElement(
      Box,
      { gap: 1 },
      // The title is unbounded — it holds the whole dispatch prompt until opencode names the
      // session — so it has to be cut here too, or this "one row" wraps to several.
      // Cut in cells (#253): a wide title or project name must not wrap this row either.
      React.createElement(Text, { bold: true }, titleText),
      React.createElement(Text, { dimColor: true }, oneRow(basename(target.projectKey) || target.projectKey, Math.max(1, columns - stringWidth(titleText) - 1))),
    ),
    waited ? React.createElement(Text, { key: 'waited', dimColor: true }, oneRow(waited, columns)) : null,
    ...prRows.map((r, i) => React.createElement(Text, { key: `pr${i}`, color: r.color }, r.text)),
    prReasonRow ? React.createElement(Text, { key: 'prReason', dimColor: true }, prReasonRow) : null,
    mergeBackRow ? React.createElement(Text, { key: 'mergeBack', dimColor: true }, mergeBackRow) : null,
    ...permRows.map((t, i) => React.createElement(Text, { key: `perm${i}`, color: theme.warn }, t)),
    permLineText
      ? React.createElement(Text, { dimColor: true }, permHint)
      : null,
    ...questionRows.map((t, i) => React.createElement(Text, { key: `q${i}`, color: theme.info }, t)),
    ...options.map((o, i) =>
      React.createElement(Text, { key: `opt${i}` }, oneRow(`  ${i + 1}. ${o.label}`, columns)),
    ),
    questionLineText
      ? React.createElement(
          Text,
          { dimColor: true },
          oneRow(
            !canAnswer
              ? `${backend ?? 'this backend'} can't be answered from here — → to attach`
              : options.length
                ? `press a number to answer, tab to fill${optionsHidden > 0 ? ` (+${optionsHidden} more, attach to see)` : ''}`
                : several
                  ? `${several}: → to attach and answer them`
                  : 'type a reply and press ⏎',
            columns,
          ),
        )
      : null,
    error ? React.createElement(Text, { color: theme.danger }, oneRow(error, columns)) : null,
    // "Undeliverable replies are saved and sent when the session's process starts again, and the
    // error message says the reply was saved."
    savedReply
      ? React.createElement(Text, { color: theme.warn }, oneRow(`saved — will send when it is reachable: ${savedReply}`, columns))
      : null,
    ...slice.map((l, i) => React.createElement(Text, { key: i, dimColor: l.dim, color: l.color }, l.text)),
    truncated ? React.createElement(Text, { dimColor: true }, '…') : null,
    // The reply input is what makes peek more than a viewer: "Type a reply in the peek panel and
    // press Enter to send it to that session."
    reply.length === 0
      ? React.createElement(Text, { dimColor: true }, oneRow('> █ reply · ! runs a shell command · ← back', columns))
      : React.createElement(Text, null, '> ', ...caretChildren(caretParts({ text: reply, cursor: replyCursor ?? reply.length }))),
  )
}
