import React from 'react'
import { Box, Text } from 'ink'
import { graphemes, truncateCells, cellWidth } from '../text-utils.ts'
import { CARET, type CaretParts } from '../text-cursor.ts'
import { caretChildren } from './caret.ts'
import { theme } from './theme.ts'
import type { SuggestionList } from './view-types.ts'

// Agent view's input is always focused and always visible; it is the home row of the whole screen.
// Text state lives in App, not here — App's single useInput handler has to decide whether a
// keypress is text or a command (Enter dispatches with text, attaches without), so splitting the
// state across two components would mean two sources of truth for that decision.

// Pure so the footer can be asserted without rendering Ink. `empty` drives the Enter/Space verbs:
// with text they act on the input, without text they act on the selected row.
// Kept under 80 columns deliberately. The previous version ran to 109 and wrapped to a second row
// that App had not reserved, so the frame was a row taller than the terminal and scrolled the top
// of the roster out of the repaint region. The full list lives behind `?`, which is where agent
// view puts it too.
// `attachable` false: the dispatch goes to a process backend, whose headless run can't be attached
// to until it finishes, so ⌥⏎ is not offered.
export function hints({ empty, view, kind, attachable = true }: { empty: boolean; view: string; kind?: string; attachable?: boolean }) {
  if (kind === 'filter') return 'filtering · ⏎ open · esc clears'
  const verb = kind === 'shell' ? '⏎ run shell job' : attachable ? '⏎ dispatch · ⌥⏎ +attach' : '⏎ dispatch'
  const primary = empty ? '⏎ attach · space peek' : verb
  const fleetviewOnly = view === 'browse' ? '^o add/remove · ^b back' : '^b browse'
  return `${primary} · ↑↓ move · ${fleetviewOnly} · ^x stop · ? help`
}

// How many physical rows the prompt itself occupies. `^j` puts real newlines in the input, and App
// reserves screen space by counting rows — so this is the one place that decides, and both the
// reservation and the render read it rather than agreeing by coincidence.
const MAX_INPUT_ROWS = 5
export const inputRows = (value: string) => Math.min(MAX_INPUT_ROWS, Math.max(1, value.split('\n').length))

// The bordered box adds its top and bottom rows on top of inputRows(). App's row reservation
// reads this rather than hard-coding 2, same contract as HEADER_ROWS.
export const INPUT_BOX_ROWS = 2

// Every line here is one physical row, truncated rather than wrapped: App reserves rows by
// counting them, so a wrap silently makes the frame taller than the terminal.
export type DispatchInputProps = {
  value: string
  // 'main' | 'browse' as App uses them, but the footer only ever compares against 'browse', so any
  // future view name renders the default hints rather than failing to typecheck.
  view: string
  notice?: string | null
  // What parseInput made of the text — 'dispatch' | 'shell' | 'filter' | 'empty'. Optional because
  // the hints have a default reading ("⏎ dispatch") for an unclassified input.
  kind?: string
  // Whether ⌥⏎ can attach to what this text would dispatch (see hints). Defaults to true.
  attachable?: boolean
  suggestions?: SuggestionList | null
  columns?: number
  focused?: boolean
  // Caret offset into `value` in code units (#134). Defaults to the end, which is where every
  // caller that has no caret of its own (previews, screenshots) wants it drawn.
  cursor?: number
}

export function DispatchInput({ value, view, notice, kind, attachable, suggestions, columns = 80, focused = true, cursor }: DispatchInputProps) {
  const empty = value.length === 0
  // A solid block caret, no blink (John's polish pass — the animation earned nothing).
  const caret = focused ? CARET : ''
  const fit = (text: string) => truncateCells(text, Math.max(8, columns))
  // MAX_INPUT_ROWS lines around the caret: a long pasted or hand-written prompt scrolls, exactly
  // as the single-line version scrolls horizontally, and the caret stays visible either way.
  const lines = value.split('\n')
  const at = Math.max(0, Math.min(value.length, cursor ?? value.length))
  const caretLine = value.slice(0, at).split('\n').length - 1
  const caretCol = at - (value.lastIndexOf('\n', at - 1) + 1)
  const first = Math.min(Math.max(0, lines.length - MAX_INPUT_ROWS), caretLine)
  const shown = lines.slice(first, first + MAX_INPUT_ROWS)
  return React.createElement(
    Box,
    { flexDirection: 'column' },
    notice ? React.createElement(Text, { color: theme.warn }, fit(notice)) : null,
    // "Typing `@` lists these targets" / "`/<command>` Suggest skills and commands". Tab applies
    // the first one.
    ...(suggestions?.matches ?? []).map((m) =>
      React.createElement(
        Box,
        { key: `${m.kind}:${m.name}`, gap: 1 },
        React.createElement(Text, { color: m.kind === 'agent' ? theme.info : m.kind === 'repo' ? theme.accent : undefined }, `  ${suggestions?.sigil}${m.name}`),
        React.createElement(Text, { dimColor: true }, m.kind),
      ),
    ),
    // The box is what makes the input the obvious home row of the screen. Rounded, and its border
    // answers "is this input live": dim while empty, accent the moment it holds text — the same
    // signal a focus ring gives a form field. The border's 2 rows are INPUT_BOX_ROWS in App's
    // reservation, and its 2 columns come out of the prompt's truncation budget below.
    React.createElement(
      Box,
      {
        flexDirection: 'column',
        borderStyle: 'round',
        // Plain and dim, always (John's polish pass — no colored focus ring): the input is
        // always live for typing, so a focus state would be a lie.
        borderDimColor: true,
        width: Math.max(8, columns),
      },
      empty
        ? React.createElement(
            Box,
            null,
            React.createElement(Text, { dimColor: true }, '❯ '),
            React.createElement(Text, { dimColor: true }, `${caret ? `${caret} ` : ''}describe a task and press ⏎`),
          )
        : // Keep the caret visible on a long prompt by scrolling the caret's line around it. Only
          // the caret's line carries the caret; the other lines are ordinary text showing their tail.
          React.createElement(
            Box,
            { flexDirection: 'column' },
            ...shown.map((line: string, i: number) =>
              React.createElement(
                Box,
                { key: `line${i}` },
                React.createElement(Text, { dimColor: i > 0 }, i === 0 ? '❯ ' : '  '),
                first + i === caretLine
                  ? React.createElement(Text, null, ...caretChildren(aroundCaret(line, caretCol, caret, Math.max(8, columns - 5))))
                  : React.createElement(Text, null, tailOf(line, Math.max(8, columns - 5))),
              ),
            ),
          ),
    ),
    React.createElement(Text, { dimColor: true }, fit(hints({ empty, view, kind, attachable }))),
  )
}

// The last `width` cells, so typing past the terminal edge scrolls instead of wrapping.
//
// Pre-slices by code unit before segmenting, the same trick session-store uses for snippets: a
// pasted prompt can be enormous, this runs on every render, and segmenting the whole string to
// keep 80 cells is the kind of per-keystroke cost that shows up as input lag. No grapheme
// cluster is anywhere near 8 code units per character, so the tail is always intact.
export function tailOf(text: string, width: number) {
  if (!text) return text
  const g = graphemes(text.slice(-width * 8))
  return g.slice(startFitting(g, g.length, width)).join('')
}

// The first index from which `cells[start..end)` fits in `width` terminal cells.
function startFitting(cells: string[], end: number, width: number) {
  let start = end
  for (let used = 0; start > 0; start--) {
    used += cellWidth(cells[start - 1])
    if (used > width) break
  }
  return start
}

// `width` cells of `line` with a block caret at code-unit offset `col` (text-cursor.ts
// caretParts), scrolled so the caret is always on screen: the head while the caret fits, otherwise
// the window ending at the caret plus whatever follows it fits. Mid-line the caret sits on the
// grapheme at `col` and takes no cell of its own; only at the end of the line does it take the
// empty cell after it. With the caret at the end this is exactly tailOf plus the caret.
// `caret` empty (unfocused): no caret at all, `at` is empty and nothing is highlighted.
function aroundCaret(line: string, col: number, caret: string, width: number): CaretParts {
  const before = graphemes(line.slice(0, col))
  const after = graphemes(line.slice(col))
  if (!caret) {
    const all = [...before, ...after]
    const start = startFitting(all, before.length, width)
    return { before: truncateCells(all.slice(start).join(''), width), at: '', after: '', onText: false }
  }
  const onText = after.length > 0
  const cells = onText ? [...before, ...after] : [...before, caret]
  const start = startFitting(cells, before.length + 1, width)
  const head = cells.slice(start, before.length).join('')
  const at = cells[before.length]
  const room = width - cellWidth(head) - cellWidth(at)
  return { before: head, at, after: truncateCells(cells.slice(before.length + 1).join(''), room), onText }
}
