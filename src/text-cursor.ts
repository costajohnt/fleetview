// #134: one caret model for every text input (dispatch prompt, peek reply, rename). Each input
// holds a TextCursor and edits it only through these functions, so insertion, deletion and
// cursor motion — including Option+Arrow word motion — have exactly one definition.
//
// `cursor` is a code-unit offset into `text` that always sits on a grapheme boundary: motion
// steps by grapheme (an emoji ZWJ sequence is one step), and word motion lands only next to
// whitespace, which is itself a grapheme boundary.
import type { Key } from 'ink'
import { graphemes, truncateGraphemes, truncateCells, cellWidth } from './text-utils.ts'

export type TextCursor = { readonly text: string; readonly cursor: number }

export type Motion = 'left' | 'right' | 'word-left' | 'word-right' | 'up' | 'down' | 'line-start' | 'line-end'

export const EMPTY: TextCursor = { text: '', cursor: 0 }

export const atEnd = (text: string): TextCursor => ({ text, cursor: text.length })

const clamp = (text: string, cursor: number) => Math.max(0, Math.min(text.length, cursor))

// Length in code units of the grapheme ending at `cursor` (0 at the start of the text).
const graphemeBefore = (text: string, cursor: number) => {
  const g = graphemes(text.slice(0, cursor))
  return g.length ? g[g.length - 1].length : 0
}

// Length in code units of the grapheme starting at `cursor` (0 at the end of the text).
const graphemeAfter = (text: string, cursor: number) => truncateGraphemes(text.slice(cursor), 1).length

const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch)

// A word is a run of non-whitespace, so `foo,` is one word and punctuation travels with it. The
// simple rule is the predictable one; a language-aware boundary would move differently on every
// prompt that mentions a path or a flag.
export const wordLeft = (text: string, cursor: number): number => {
  let i = clamp(text, cursor)
  while (i > 0 && isSpace(text[i - 1])) i--
  while (i > 0 && !isSpace(text[i - 1])) i--
  return i
}

// To the start of the next word — vim's `w`, and what the issue asked for — which from the last
// word means the end of the text.
export const wordRight = (text: string, cursor: number): number => {
  let i = clamp(text, cursor)
  while (i < text.length && !isSpace(text[i])) i++
  while (i < text.length && isSpace(text[i])) i++
  return i
}

// ↑/↓ inside a multi-line prompt: to the same column (in terminal cells) on the line above or below,
// or the end of that line when it is shorter. A column inside a wide glyph lands before it. On the first line ↑ goes to the start of the text and
// on the last line ↓ to the end — the usual textarea fallback, so the key always visibly does
// something. No remembered "goal column" across presses; the column is re-read from the caret.
const lineMove = (text: string, cursor: number, dir: -1 | 1): number => {
  // slice().lastIndexOf, not lastIndexOf('\n', i): a negative start index clamps to 0 and finds a
  // leading newline, which put the first line's start (and the line above an empty first line) at 1.
  const lineStart = text.slice(0, cursor).lastIndexOf('\n') + 1
  const column = cellWidth(text.slice(lineStart, cursor))
  if (dir < 0) {
    if (lineStart === 0) return 0
    const prevStart = text.slice(0, lineStart - 1).lastIndexOf('\n') + 1
    return prevStart + truncateCells(text.slice(prevStart, lineStart - 1), column).length
  }
  const lineEnd = text.indexOf('\n', cursor)
  if (lineEnd < 0) return text.length
  const nextEnd = text.indexOf('\n', lineEnd + 1)
  const next = text.slice(lineEnd + 1, nextEnd < 0 ? text.length : nextEnd)
  return lineEnd + 1 + truncateCells(next, column).length
}

export const move = (s: TextCursor, motion: Motion): TextCursor => {
  const cursor = clamp(s.text, s.cursor)
  switch (motion) {
    case 'left':
      return { text: s.text, cursor: cursor - graphemeBefore(s.text, cursor) }
    case 'right':
      return { text: s.text, cursor: cursor + graphemeAfter(s.text, cursor) }
    case 'word-left':
      return { text: s.text, cursor: wordLeft(s.text, cursor) }
    case 'word-right':
      return { text: s.text, cursor: wordRight(s.text, cursor) }
    case 'up':
      return { text: s.text, cursor: lineMove(s.text, cursor, -1) }
    case 'down':
      return { text: s.text, cursor: lineMove(s.text, cursor, 1) }
    // The current line's ends, not the whole text's: ⇧⏎ and `^j` make the prompt multi-line, and
    // readline and every textarea take ^a/^e to mean the line the caret is on.
    case 'line-start':
      // Not lastIndexOf('\n', cursor - 1): at 0 that clamps to index 0 and finds a leading newline.
      return { text: s.text, cursor: s.text.slice(0, cursor).lastIndexOf('\n') + 1 }
    case 'line-end': {
      const end = s.text.indexOf('\n', cursor)
      return { text: s.text, cursor: end < 0 ? s.text.length : end }
    }
  }
}

export const insertAt = (s: TextCursor, chunk: string): TextCursor => {
  const cursor = clamp(s.text, s.cursor)
  return { text: s.text.slice(0, cursor) + chunk + s.text.slice(cursor), cursor: cursor + chunk.length }
}

export const backspaceAt = (s: TextCursor): TextCursor => {
  const cursor = clamp(s.text, s.cursor)
  const n = graphemeBefore(s.text, cursor)
  return { text: s.text.slice(0, cursor - n) + s.text.slice(cursor), cursor: cursor - n }
}

export const deleteForwardAt = (s: TextCursor): TextCursor => {
  const cursor = clamp(s.text, s.cursor)
  const n = graphemeAfter(s.text, cursor)
  return { text: s.text.slice(0, cursor) + s.text.slice(cursor + n), cursor }
}

// The readline kills: ^u deletes from the start of the line to the caret, ^w the word before it.
export const killToStart = (s: TextCursor): TextCursor => {
  const cursor = clamp(s.text, s.cursor)
  return { text: s.text.slice(cursor), cursor: 0 }
}

export const killWordBack = (s: TextCursor): TextCursor => {
  const cursor = clamp(s.text, s.cursor)
  const start = wordLeft(s.text, cursor)
  return { text: s.text.slice(0, start) + s.text.slice(cursor), cursor: start }
}

// A solid block caret, no blink (John's polish pass — the animation earned nothing).
export const CARET = '█'

// A block cursor, as opencode's prompt and Claude Code's draw it: the caret sits ON a character —
// the one it would insert before — drawn highlighted, rather than as a glyph wedged between two
// characters that pushes the rest of the line one cell right on every move. Only past the end of
// the text (or of a line) is there no character to sit on; there the caret takes the empty cell
// after it, which shifts nothing either. `at` is the highlighted grapheme, or the caret glyph when
// `onText` is false. Rendering is the UI's job (ui/caret.ts); this only decides the split.
export type CaretParts = { before: string; at: string; after: string; onText: boolean }

export const caretParts = (s: TextCursor, caret = CARET): CaretParts => {
  const cursor = clamp(s.text, s.cursor)
  const n = graphemeAfter(s.text, cursor)
  const at = s.text.slice(cursor, cursor + n)
  // A newline under the caret is the end of a line: block in the empty cell, newline kept after.
  if (!at || at === '\n') return { before: s.text.slice(0, cursor), at: caret, after: s.text.slice(cursor), onText: false }
  return { before: s.text.slice(0, cursor), at, after: s.text.slice(cursor + n), onText: true }
}

// What a keypress means for the caret, decoded from the shapes Ink's parse-keypress hands a
// handler. Option+Arrow on macOS is not one sequence:
//   `\x1b[1;3D` / `\x1b[1;3C`   xterm modifier form (iTerm2, Ghostty, kitty, WezTerm, VS Code)
//   `\x1b\x1b[D` / `\x1b\x1b[C` Terminal.app with "Use Option as Meta key"
//   `\x1bb` / `\x1bf`           Terminal.app and iTerm2 defaults: the readline word keys
// Ink reports the first two as leftArrow/rightArrow with `meta`, the third as `meta` with the
// letter as input. Ctrl+Arrow (`\x1b[1;5D`) is the same motion on Linux terminals.
// ^a / ^e are the readline start/end-of-line keys, as near-universal as the arrows.
export const motionOf = (
  input: string,
  key: Pick<Key, 'leftArrow' | 'rightArrow' | 'meta' | 'ctrl'>,
): Motion | null => {
  const word = key.meta || key.ctrl
  if (key.leftArrow) return word ? 'word-left' : 'left'
  if (key.rightArrow) return word ? 'word-right' : 'right'
  if (key.meta && input === 'b') return 'word-left'
  if (key.meta && input === 'f') return 'word-right'
  if (key.ctrl && !key.meta && input === 'a') return 'line-start'
  if (key.ctrl && !key.meta && input === 'e') return 'line-end'
  return null
}
