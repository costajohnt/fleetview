import React from 'react'
import { describe, test, expect, vi } from 'vitest'
import { render } from 'ink-testing-library'
import { RenameInput } from '../src/ui/rename-input.ts'
import { tick, waitFor } from './helpers.ts'
import {
  atEnd,
  backspaceAt,
  deleteForwardAt,
  insertAt,
  killToStart,
  killWordBack,
  motionOf,
  move,
  caretParts,
  wordLeft,
  wordRight,
} from '../src/text-cursor.ts'

// #134: Option+Arrow moves the caret a word at a time. A word is a run of non-whitespace, so
// punctuation travels with the word it touches — the simple rule, not a language-aware one.
describe('wordLeft', () => {
  test('moves to the start of the previous word', () => {
    expect(wordLeft('fix the parser', 14)).toBe(8)
    expect(wordLeft('fix the parser', 8)).toBe(4)
    expect(wordLeft('fix the parser', 4)).toBe(0)
  })
  test('from inside a word goes to that word\'s start', () => {
    expect(wordLeft('fix the parser', 11)).toBe(8)
  })
  test('skips a run of spaces before the word', () => {
    expect(wordLeft('fix   the', 6)).toBe(0)
    expect(wordLeft('fix   the', 9)).toBe(6)
  })
  test('stays put at the start', () => {
    expect(wordLeft('fix', 0)).toBe(0)
    expect(wordLeft('', 0)).toBe(0)
  })
  test('punctuation is part of the word it touches', () => {
    expect(wordLeft('foo, bar', 8)).toBe(5)
    expect(wordLeft('foo, bar', 5)).toBe(0)
  })
  test('a newline is whitespace, so the motion crosses lines', () => {
    expect(wordLeft('one\ntwo', 4)).toBe(0)
  })
})

describe('wordRight', () => {
  test('moves to the start of the next word', () => {
    expect(wordRight('fix the parser', 0)).toBe(4)
    expect(wordRight('fix the parser', 4)).toBe(8)
  })
  test('from inside a word goes to the start of the next one', () => {
    expect(wordRight('fix the parser', 1)).toBe(4)
  })
  test('skips the run of spaces after the word', () => {
    expect(wordRight('fix   the', 0)).toBe(6)
  })
  test('from the last word goes to the end and then stays put', () => {
    expect(wordRight('fix the parser', 8)).toBe(14)
    expect(wordRight('fix the parser', 14)).toBe(14)
    expect(wordRight('', 0)).toBe(0)
  })
  test('trailing spaces are consumed on the way to the end', () => {
    expect(wordRight('fix  ', 0)).toBe(5)
  })
  test('punctuation is part of the word it touches', () => {
    expect(wordRight('foo, bar', 0)).toBe(5)
  })
})

describe('move', () => {
  test('left and right step by grapheme, not by code unit', () => {
    const s = atEnd('a👨‍👩‍👧b')
    const left = move(s, 'left')
    expect(left.cursor).toBe(s.text.length - 1)
    const left2 = move(left, 'left')
    expect(s.text.slice(left2.cursor, left.cursor)).toBe('👨‍👩‍👧')
    expect(move(left2, 'right')).toEqual(left)
  })
  test('is clamped at both ends', () => {
    expect(move({ text: 'ab', cursor: 0 }, 'left').cursor).toBe(0)
    expect(move(atEnd('ab'), 'right').cursor).toBe(2)
  })
  test('line-start / line-end go to the ends of the caret\'s line, not of the whole text', () => {
    expect(move({ text: 'fix the parser', cursor: 5 }, 'line-start').cursor).toBe(0)
    expect(move({ text: 'fix the parser', cursor: 5 }, 'line-end').cursor).toBe(14)
    const text = 'one\ntwo three\nfour'
    const inTwo = text.indexOf('three')
    expect(move({ text, cursor: inTwo }, 'line-start').cursor).toBe(text.indexOf('two'))
    expect(move({ text, cursor: inTwo }, 'line-end').cursor).toBe(text.indexOf('\nfour'))
    // Already at an end: stays put rather than hopping to the neighbouring line.
    expect(move({ text, cursor: text.indexOf('two') }, 'line-start').cursor).toBe(text.indexOf('two'))
    expect(move({ text, cursor: 3 }, 'line-end').cursor).toBe(3)
    // ⇧⏎ on an empty prompt leaves a leading newline; its empty first line starts at 0.
    expect(move({ text: '\nabc', cursor: 0 }, 'line-start').cursor).toBe(0)
  })
  test('word motions use the word rules', () => {
    expect(move(atEnd('fix the parser'), 'word-left').cursor).toBe(8)
    expect(move({ text: 'fix the parser', cursor: 0 }, 'word-right').cursor).toBe(4)
  })
  test('up and down keep the column across lines, clamped to a shorter line', () => {
    const text = 'abcdef\nxy\nlonger line'
    // caret after "abcd" (column 4) → line 2 is only 2 long, so its end; → line 3 at column 2
    const down = move({ text, cursor: 4 }, 'down')
    expect(down.cursor).toBe(text.indexOf('xy') + 2)
    expect(move(down, 'down').cursor).toBe(text.indexOf('longer') + 2)
    expect(move({ text, cursor: text.indexOf('longer') + 5 }, 'up').cursor).toBe(text.indexOf('xy') + 2)
    expect(move({ text, cursor: text.indexOf('xy') + 1 }, 'up').cursor).toBe(1)
  })
  test('up on the first line goes to the start, down on the last line to the end', () => {
    expect(move({ text: 'ab\ncd', cursor: 1 }, 'up').cursor).toBe(0)
    // A prompt that starts with a newline: the caret at 0 is already on the first line, and the
    // line above the second one is that empty first line.
    expect(move({ text: '\nfoo', cursor: 0 }, 'up').cursor).toBe(0)
    expect(move({ text: '\nfoo', cursor: 3 }, 'up').cursor).toBe(0)
    expect(move({ text: '\n\nfoo', cursor: 1 }, 'up').cursor).toBe(0) // from the empty second line to the empty first
    expect(move({ text: 'ab\ncd', cursor: 4 }, 'down').cursor).toBe(5)
    expect(move({ text: 'single', cursor: 3 }, 'down').cursor).toBe(6)
  })
  test('the column counts graphemes, so an emoji above is one step', () => {
    const text = '👨‍👩‍👧b\nxyz'
    expect(move({ text, cursor: text.length }, 'up').cursor).toBe(text.indexOf('b') + 1)
  })
})

describe('editing at the caret', () => {
  test('insertAt puts text at the caret and moves the caret past it', () => {
    expect(insertAt({ text: 'fix parser', cursor: 4 }, 'the ')).toEqual({ text: 'fix the parser', cursor: 8 })
  })
  test('backspaceAt removes the grapheme before the caret', () => {
    expect(backspaceAt({ text: 'a👍b', cursor: 3 })).toEqual({ text: 'ab', cursor: 1 })
    expect(backspaceAt({ text: 'ab', cursor: 0 })).toEqual({ text: 'ab', cursor: 0 })
  })
  test('deleteForwardAt removes the grapheme after the caret', () => {
    expect(deleteForwardAt({ text: 'a👍b', cursor: 1 })).toEqual({ text: 'ab', cursor: 1 })
    expect(deleteForwardAt(atEnd('ab'))).toEqual({ text: 'ab', cursor: 2 })
  })
  test('caretParts puts a block caret ON the character at the cursor, not between two', () => {
    expect(caretParts({ text: 'fix the parser', cursor: 8 })).toEqual({ before: 'fix the ', at: 'p', after: 'arser', onText: true })
    // Past the end there is no character to sit on, so the caret glyph takes the empty cell.
    expect(caretParts(atEnd('fix'))).toEqual({ before: 'fix', at: '█', after: '', onText: false })
    // A newline under the caret is the end of a line, the same case.
    expect(caretParts({ text: 'ab\ncd', cursor: 2 })).toEqual({ before: 'ab', at: '█', after: '\ncd', onText: false })
    // A whole grapheme is highlighted, not half an emoji.
    expect(caretParts({ text: 'a👨‍👩‍👧b', cursor: 1 }).at).toBe('👨‍👩‍👧')
  })
})

// The four shapes Ink hands a handler for Option+Arrow, per node_modules/ink parse-keypress:
// `\x1b[1;3D` (xterm modifier 3 = alt) and `\x1b\x1b[D` (Terminal.app "Option as Meta") both
// arrive as leftArrow+meta with empty input; `\x1bb` / `\x1bf` (Terminal.app and iTerm2's
// default Option handling, the readline convention) arrive as meta with input 'b' / 'f'.
describe('motionOf', () => {
  const key = (k: Partial<{ leftArrow: boolean; rightArrow: boolean; meta: boolean; ctrl: boolean }>) => ({
    leftArrow: false,
    rightArrow: false,
    meta: false,
    ctrl: false,
    ...k,
  })
  test('meta+arrow is a word motion', () => {
    expect(motionOf('', key({ leftArrow: true, meta: true }))).toBe('word-left')
    expect(motionOf('', key({ rightArrow: true, meta: true }))).toBe('word-right')
  })
  test('ctrl+arrow is the same word motion (the Linux terminal convention)', () => {
    expect(motionOf('', key({ leftArrow: true, ctrl: true }))).toBe('word-left')
    expect(motionOf('', key({ rightArrow: true, ctrl: true }))).toBe('word-right')
  })
  test('ESC b / ESC f are word motions', () => {
    expect(motionOf('b', key({ meta: true }))).toBe('word-left')
    expect(motionOf('f', key({ meta: true }))).toBe('word-right')
  })
  test('^a / ^e are start / end of line', () => {
    expect(motionOf('a', key({ ctrl: true }))).toBe('line-start')
    expect(motionOf('e', key({ ctrl: true }))).toBe('line-end')
  })
  test('plain arrows step by character', () => {
    expect(motionOf('', key({ leftArrow: true }))).toBe('left')
    expect(motionOf('', key({ rightArrow: true }))).toBe('right')
  })
  test('anything else is not a motion', () => {
    expect(motionOf('b', key({}))).toBe(null)
    expect(motionOf('', key({ ctrl: true }))).toBe(null)
    expect(motionOf('x', key({ meta: true }))).toBe(null)
  })
})

// #188: rename opens prefilled with the current title, so it needs the readline kills to clear it.
test('killToStart and killWordBack delete back from the caret, keeping what follows it', () => {
  expect(killToStart({ text: 'fix the tests', cursor: 7 })).toEqual({ text: ' tests', cursor: 0 })
  expect(killWordBack(atEnd('fix the tests'))).toEqual({ text: 'fix the ', cursor: 8 })
  expect(killWordBack({ text: 'fix the  tests', cursor: 9 })).toEqual({ text: 'fix tests', cursor: 4 })
  expect(killWordBack({ text: 'abc', cursor: 0 })).toEqual({ text: 'abc', cursor: 0 })
})

test('the rename input clears the prefilled title on ^u and drops a word on ^w', async () => {
  const onSubmit = vi.fn()
  const { stdin, lastFrame, unmount } = render(React.createElement(RenameInput, { initial: 'old title', onSubmit, onCancel: vi.fn() }))
  await tick()
  stdin.write('\x17') // ^w
  await waitFor(() => lastFrame()!.includes('Rename: old █'))
  stdin.write('\x15') // ^u
  await waitFor(() => lastFrame()!.includes('Rename: █'))
  stdin.write('new')
  await tick()
  stdin.write('\r')
  await waitFor(() => onSubmit.mock.calls.length > 0)
  expect(onSubmit).toHaveBeenCalledWith('new')
  unmount()
})
