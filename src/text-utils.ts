import stringWidth from 'string-width'

// M5: shared grapheme-safe string helpers. A code-unit slice/truncate can chop a surrogate pair
// or emoji+modifier/ZWJ sequence in half, corrupting it into replacement-char garbage at the cut
// boundary. Intl.Segmenter splits by user-perceived character instead, so truncation always lands
// between whole graphemes.
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export const graphemes = (text: string): string[] => [...segmenter.segment(text)].map((s) => s.segment)

// I1: iterate the segmenter's iterator lazily and stop as soon as `max` graphemes are collected —
// V8's Intl.Segmenter iterator only does the grapheme-boundary work segment-by-segment on each
// .next(), so breaking early is O(max), not O(text.length). The old `[...segment(text)]` spread
// materialized every segment up front even when max was tiny, which is what burned 16-60ms/render
// on long streamed replies.
export const truncateGraphemes = (text: string, max: number): string => {
  if (!text) return ''
  let result = ''
  let count = 0
  for (const { segment } of segmenter.segment(text)) {
    if (count >= max) break
    result += segment
    count++
  }
  return result
}

// Terminal cells, not characters: CJK and most emoji take two. Measured with string-width, which
// is what Ink lays out with. It counts a tab as 0, so a tab is taken as the most it can advance.
export const cellWidth = (text: string): number => stringWidth(text) + (text.split('\t').length - 1) * 8

// The longest run of whole graphemes from the start of `text` that fits in `cells`. Lazy, like
// truncateGraphemes, so a long reply costs only what is kept.
export const truncateCells = (text: string, cells: number): string => {
  if (!text) return ''
  let result = ''
  let used = 0
  for (const { segment } of segmenter.segment(text)) {
    used += cellWidth(segment)
    if (used > cells) break
    result += segment
  }
  return result
}

// Strip terminal control bytes from server- or model-derived text before it reaches a terminal.
// The CLI (`ls`/`logs`) writes titles/snippets/replies straight to stdout with no Ink backstop, so
// an escape in a session title or reply (OSC 52 clipboard write, OSC 0/2 title spoof) would drive
// the user's terminal; Ink neutralizes most escapes in the TUI but keeps OSC 8, and fleetview's
// input-side stripping doesn't cover the C1 range. Keeps tab and newline; drops the rest of C0,
// DEL, and C1 (0x80-0x9F).
export const stripControl = (text: string): string => {
  if (typeof text !== 'string') return text
  let out = ''
  for (const ch of text) {
    const c = ch.codePointAt(0)! // iterating a string yields whole code points, never empty
    if (c === 0x09 || c === 0x0a || (c > 0x1f && c !== 0x7f && !(c >= 0x80 && c <= 0x9f))) out += ch
  }
  return out
}

// Any control byte, tab and newline included: no real path, id or name holds one.
export const CONTROL = /[\x00-\x1f\x7f-\x9f]/

// #253: zero-width and bidi format characters render as nothing or reorder what is around them, so
// in text the user approves (a permission label) they can hide or disguise part of a command.
// \p{Cf} is every Unicode format character: zero-width, bidi, soft hyphen, tag characters and more.
export const stripInvisible = (text: string): string => text.replace(/\p{Cf}/gu, '')

// Wire text made safe and kept to one line: newlines become a visible `⏎` rather than breaking it.
export const oneLine = (text: string): string => stripInvisible(stripControl(text)).replace(/\n/g, '⏎')

// Escape sequences the terminal sends fleetview on its own initiative — focus in/out, bracketed
// paste markers, and the answers to queries a since-killed child asked for — reach the dispatch
// input with their ESC already stripped as a control byte, leaving a printable tail like `[I` or
// `[200~` that reads as typed text and makes Enter dispatch junk (#20). Resetting those modes on
// resume is the real fix; this is the backstop for the ones already in flight.
//
// Deliberately a closed list of unambiguous shapes rather than "anything starting with `[`": a
// prompt legitimately starts with `[ok]` or `[1] retry`, and eating those would be the worse bug.
// A generic `^\[[0-9;]+[a-z]` is where false positives start (`[2fix that` would die), so every
// shape here ends in a terminator no prose reaches for, or is matched whole-remnant only.
// Only a leading remnant is stripped — mid-text these shapes are far likelier to be prose.
const RESIDUE = [
  /^O[A-Z]$/, // SS3 arrow/F-key, e.g. `OA` — whole-remnant only, so `OK done` survives (#58)
  /^\[[IO]$/, // focus in/out — whole-remnant only, so `[Inbox]` survives
  /^\[[0-9]+;[0-9]+R/, // cursor position report
  /^\[[0-9;]+u/, // kitty CSI-u key, e.g. `[97;5u` (#58)
  /^\[[0-9;]+~/, // modifyOtherKeys / tilde keys, e.g. `[27;5;99~`; paste markers are a subset (#58)
  /^\[[0-9]*n$/, // device status report, e.g. `[0n` — whole-remnant only, it is the loosest shape (#58)
  /^\[\?[0-9;]*[a-zA-Z]/, // device attributes and mode reports, e.g. `[?65;4c`
  /^\][0-9]+;\S*$/, // OSC answer tail, e.g. `]11;rgb:1c1c/1c1c/1c1c` — whole-remnant and
  // whitespace-free, or a prompt like `]0;title of the thing` would be eaten to end of chunk (#58)
]

// The paste terminator is the one shape that can never be leading — by definition it follows the
// pasted text — so the leading-only loop below could never remove it, and it fires on every paste
// while bracketed paste is left on (#58).
const PASTE_TERMINATOR = /\[201~/g

export const stripEscapeResidue = (text: string): string => {
  let out = text.replace(PASTE_TERMINATOR, '')
  for (let matched = true; matched && out; ) {
    matched = false
    for (const pattern of RESIDUE) {
      const hit = pattern.exec(out)
      if (!hit) continue
      out = out.slice(hit[0].length)
      matched = true
      break
    }
  }
  return out
}

// OSC 8 hyperlink: terminals that support links make `text` clickable; the rest render it unchanged.
// Zero visible width, so callers wrap AFTER truncation — the escape inside a truncated string would
// cut the terminator and swallow the rest of the frame into the link. OSC 8 is the one escape Ink
// passes through, so the URL half must be trusted: a control byte would terminate the sequence early
// and let the rest drive the terminal, and a non-http(s) scheme isn't worth linking. Anything else
// returns the plain text. Shared by the peek PR list and the roster row's #N label.
export const osc8 = (url: string, text: string): string =>
  /^https?:\/\//.test(url) && !/[\u0000-\u001F\u007F-\u009F]/.test(url)
    ? `\u001B]8;;${url}\u0007${text}\u001B]8;;\u0007`
    : text
