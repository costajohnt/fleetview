import React from 'react'
import { test, expect, afterEach } from 'vitest'
import { render as inkRender } from 'ink-testing-library'
import stringWidth from 'string-width'
import { Roster } from '../src/ui/roster.ts'
import { Header } from '../src/ui/header.ts'
import { DispatchInput, tailOf } from '../src/ui/dispatch-input.ts'
import { truncateCells, cellWidth } from '../src/text-utils.ts'
import { move } from '../src/text-cursor.ts'

// CJK and emoji take two terminal cells each, so a layout that counts characters overruns.
const live: ReturnType<typeof inkRender>[] = []
const render = (node: React.ReactElement) => {
  const instance = inkRender(node)
  live.push(instance)
  return instance
}
afterEach(() => {
  for (const instance of live.splice(0)) instance.unmount()
})

const wide = '修复登录错误🚀'.repeat(12)
const lines = (frame: string | undefined) => frame!.split('\n')

test('truncateCells never exceeds the cell budget or splits a glyph', () => {
  expect(truncateCells('ab修复', 3)).toBe('ab')
  expect(truncateCells('ab修复', 4)).toBe('ab修')
  expect(truncateCells('👩‍💻x', 1)).toBe('')
  expect(cellWidth('a\tb')).toBe(10)
})

test('tailOf keeps the last glyphs that fit', () => {
  expect(tailOf('abc修复', 4)).toBe('修复')
  expect(tailOf('abc修复', 3)).toBe('复')
})

test('a roster row with wide glyphs stays on one line with its age visible', () => {
  const now = 10 * 60_000
  const session = { id: 's1', projectKey: '/x/alpha', title: wide, snippet: wide, status: 'idle', createdAt: 1, updatedAt: 1 }
  const groups = [{ projectKey: 'g', repoName: 'alpha', sessions: [session] }]
  const { lastFrame } = render(React.createElement(Roster as any, { groups, offlineProjects: new Set(), columns: 60, selectedKey: 'g:s1', now }))
  const row = lines(lastFrame()).find((l) => l.includes('修'))!
  expect(stringWidth(row)).toBeLessThanOrEqual(60)
  expect(row.trimEnd().endsWith('9m')).toBe(true)
})

test('header lines with a wide directory name fit the width', () => {
  // 40 columns is the plain header, 60 the one with the mascot.
  for (const columns of [40, 60]) {
    const { lastFrame } = render(React.createElement(Header as any, { sessions: [], cwd: `/x/${wide}`, columns }))
    for (const line of lines(lastFrame())) expect(stringWidth(line)).toBeLessThanOrEqual(columns)
  }
})

test('a wide prompt scrolls inside the input box, caret at the end or mid-line', () => {
  for (const cursor of [wide.length, 6, 0]) {
    const { lastFrame } = render(React.createElement(DispatchInput as any, { value: wide, cursor, columns: 40, view: 'roster', kind: 'dispatch', attachable: true }))
    const box = lines(lastFrame())
    const prompt = box.filter((l) => l.includes('❯'))
    expect(prompt).toHaveLength(1)
    // One row between the borders: nothing wrapped.
    expect(box.findIndex((l) => l.includes('╰')) - box.findIndex((l) => l.includes('╭'))).toBe(2)
    for (const line of box) expect(stringWidth(line)).toBeLessThanOrEqual(40)
  }
})

test('↑/↓ keep the screen column between narrow and wide lines', () => {
  const text = 'abcdef\n修复登录错误'
  expect(move({ text, cursor: 4 }, 'down').cursor).toBe(text.indexOf('修') + 2)
  expect(move({ text, cursor: text.indexOf('修') + 2 }, 'up').cursor).toBe(4)
  // Column 3 falls inside the second glyph: the caret lands before it.
  expect(move({ text, cursor: 3 }, 'down').cursor).toBe(text.indexOf('修') + 1)
})
