import React from 'react'
import { test, expect } from 'vitest'
import { render } from 'ink-testing-library'
import stringWidth from 'string-width'
import { Peek, wrapLines, approvalProblem } from '../src/ui/peek.ts'
import { permissionLabel } from '../src/session-store.ts'

// --- wrapLines: pure helper (F3) ---

test('wrapLines: empty string yields a single empty row', () => {
  expect(wrapLines('', 80)).toEqual([''])
})

test('wrapLines: a line exactly `columns` wide yields exactly one row, no trailing empty', () => {
  expect(wrapLines('abcde', 5)).toEqual(['abcde'])
})

test('wrapLines: multi-newline text yields one row per line, no wrapping needed', () => {
  expect(wrapLines('a\nb\nc', 80)).toEqual(['a', 'b', 'c'])
})

test('wrapLines: a line longer than columns hard-wraps into fixed-width chunks', () => {
  expect(wrapLines('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij'])
})

test('wrapLines: an emoji string wraps without splitting a surrogate pair (M2)', () => {
  const line = '😀😀😀😀😀😀😀😀😀😀' // each emoji is a surrogate pair (2 UTF-16 code units)
  const chunks = wrapLines(line, 3)
  expect(chunks.join('')).toBe(line) // no data lost/reordered
  for (const chunk of chunks) {
    expect(/\p{Surrogate}/u.test(chunk)).toBe(false) // no lone surrogate half in any chunk
  }
})

// --- Peek: message bodies are untrusted terminal input (M12) ---

test('Peek: escape sequences in a role the server made up are stripped', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [{ info: { role: '\x1b]8;;http://evil.example\x07tool' }, parts: [{ type: 'text', text: 'hi' }] }],
      columns: 200,
    }),
  ).lastFrame()!
  expect(frame).not.toContain('\x1b]8;;')
  expect(frame).toContain('tool:')
})

test('Peek: escape sequences in a message body are stripped before render (M12)', () => {
  // OSC 8 hyperlink (Ink passes it through, so a model could render a spoofed clickable link) and a
  // DCS sequence, which Ink's tokenizer also lets reach the terminal.
  const body = `a]8;;http://evil.exampleclick]8;;bPq;danger\\c`
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [{ info: { role: 'assistant' }, parts: [{ type: 'text', text: body }] }],
      columns: 200,
    }),
  ).lastFrame()!
  expect(frame).not.toContain(']8;;') // no hyperlink escape survives
  expect(frame).not.toContain('P') // no DCS
  expect(frame).toContain('a]8;;http://evil.exampleclick]8;;bPq;danger\\c') // payload rendered as inert text
})

// --- #32: a shell job's output lives in a tool part, not a text part ---

test("#32: a message with no text parts renders its tool output, so a shell job's output is readable", () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: '! sleep 5 && echo shell-job-done', projectKey: '/p' },
      messages: [{ info: { role: 'assistant' }, parts: [{ type: 'tool', state: { output: 'shell-job-done\n' } }] }],
      columns: 200,
    }),
  ).lastFrame()!
  expect(frame).toContain('opencode:')
  expect(frame).toContain('shell-job-done')
})

test('#32: a normal turn still renders only its reply — tool output is a fallback, not an addition', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [
        {
          info: { role: 'assistant' },
          parts: [
            { type: 'text', text: 'done, the tests pass' },
            { type: 'tool', state: { output: 'a very long tool dump nobody asked for' } },
          ],
        },
      ],
      columns: 200,
    }),
  ).lastFrame()!
  expect(frame).toContain('done, the tests pass')
  expect(frame).not.toContain('nobody asked for')
})

// --- Peek: a failed turn's error (#24) ---

test('Peek: an assistant message with info.error renders the reason instead of an empty reply', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [
        { info: { role: 'user' }, parts: [{ type: 'text', text: 'do the thing' }] },
        // The live shape: the turn failed server-side, so it carries no text parts at all.
        { info: { role: 'assistant', error: { name: 'APIError', data: { message: 'No endpoints found that support tool use.' } } }, parts: [] },
      ],
      columns: 200,
    }),
  ).lastFrame()!
  expect(frame).toContain('error: APIError: No endpoints found that support tool use.')
})

test('Peek: a turn that said something before failing keeps both the text and the error', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [
        { info: { role: 'assistant', error: { name: 'APIError', data: { message: 'boom' } } }, parts: [{ type: 'text', text: 'starting' }] },
      ],
      columns: 200,
    }),
  ).lastFrame()!
  expect(frame).toContain('starting')
  expect(frame).toContain('error: APIError: boom')
})

// #188: the roster calls a user-stopped session `stopped`; peek must not call it an error.
test('Peek: a turn the user stopped reads stopped, not error, on both opencode generations', () => {
  for (const error of [
    { name: 'MessageAbortedError', data: { message: 'Aborted' } }, // 1.x
    { name: 'aborted', data: { message: 'Step interrupted' } }, // 2.x after v1Error
  ]) {
    const frame = render(
      React.createElement(Peek, {
        target: { title: 't', projectKey: '/p' },
        messages: [{ info: { role: 'assistant', error }, parts: [{ type: 'text', text: 'starting' }] }],
        columns: 200,
      }),
    ).lastFrame()!
    expect(frame).toContain('starting')
    expect(frame).toContain('stopped')
    expect(frame).not.toContain('error:')
  }
})

test('Peek: a message with no error renders no error line', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [{ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'all good' }] }],
      columns: 200,
    }),
  ).lastFrame()!
  expect(frame).toContain('all good')
  expect(frame).not.toContain('error:')
})

// --- Peek: truncation counts rendered rows, not message entries (F3) ---

// --- pending permission banner (Wave B) ---

test('Peek: pending permission renders a warning line with an id fallback when `permission` is absent, plus a key hint', () => {
  const { lastFrame } = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [],
      pending: [{ id: 'p1' }],
    }),
  )
  const frame = lastFrame()
  expect(frame).toContain('⚠ permission: p1') // no `permission` field → falls back to id
  expect(frame).toContain('y allow · d deny')
})

test('Peek: labels from the real permission.asked shape — `permission` + joined `patterns`', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [],
      pending: [{ id: 'p1', permission: 'bash', patterns: ['rm -rf tmp/'] }],
    }),
  ).lastFrame()
  expect(frame).toContain('⚠ permission: bash rm -rf tmp/')
})

// M3: the banners and the numbered options are wire text too — permission names, patterns, question
// headers and option labels are all the agent's strings, and only message bodies were stripped.
const OSC8 = ']8;;http://evil.exampleclick]8;;'
const DCS = 'Pq;danger\\'

test('Peek: escape sequences in a permission name and its patterns are stripped before render (M3)', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [],
      pending: [{ id: 'p1', permission: `bash${OSC8}`, patterns: [`rm -rf tmp/${DCS}`] }],
      columns: 200,
    }),
  ).lastFrame()!
  expect(frame).not.toContain(']8;;')
  expect(frame).not.toContain('P')
  expect(frame).toContain('⚠ permission: bash]8;;http://evil.exampleclick]8;; rm -rf tmp/Pq;danger\\')
})

test('Peek: escape sequences in a question header and its option labels are stripped before render (M3)', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [],
      pendingQuestions: [{ id: 'q1', questions: [{ header: `pick one${DCS}`, options: [{ label: `merge it${OSC8}` }] }] }],
      columns: 200,
    }),
  ).lastFrame()!
  expect(frame).not.toContain(']8;;')
  expect(frame).not.toContain('P')
  expect(frame).toContain('? question: pick onePq;danger\\')
  expect(frame).toContain('1. merge it]8;;http://evil.exampleclick]8;;')
})

// --- linked pull requests (Task 5) ---

const openPr = (number: number, over: Record<string, any> = {}) => ({ number, url: `https://github.com/o/r/pull/${number}`, state: 'OPEN', isDraft: false, headRefName: 'opencode/x', statusCheckRollup: [], reviewDecision: '', ...over })

test('peek lists every linked pull request with its state and url', () => {
  const target = { id: 's1', projectKey: '/repo', title: 'fix', prs: [openPr(12), openPr(34, { state: 'MERGED' })] }
  const frame = render(
    React.createElement(Peek, { target, messages: [], pending: [], pendingQuestions: [], columns: 100 }),
  ).lastFrame()
  expect(frame).toContain('#12')
  expect(frame).toContain('#34')
  expect(frame).toContain('merged')
  expect(frame).toContain('https://github.com/o/r/pull/12')
})

test('peek says why there is no pull request data rather than staying silent', () => {
  // Rows stay clean and there is no startup notice, so this line is the only place a user who
  // wonders where their label went can find out.
  const target = { id: 's1', projectKey: '/repo', title: 'fix', prs: [] }
  const frame = render(
    React.createElement(Peek, {
      target,
      messages: [],
      pending: [],
      pendingQuestions: [],
      prReason: 'gh is not installed',
      columns: 100,
    }),
  ).lastFrame()
  expect(frame).toContain('gh is not installed')
})

test('the pull request lines are reserved, so peek still fits its viewport', () => {
  const target = {
    id: 's1',
    projectKey: '/repo',
    title: 'fix',
    prs: [openPr(1), openPr(2), openPr(3)],
  }
  const messages = [{ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'y'.repeat(500) }] }]
  const frame = render(
    React.createElement(Peek, { target, messages, pending: [], pendingQuestions: [], maxRows: 10, columns: 60 }),
  ).lastFrame()
  expect(frame!.split('\n').length).toBeLessThanOrEqual(10)
})

test('Peek: multiple pending permissions show a "(+N more)" suffix on the oldest', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [],
      pending: [{ id: 'p1' }, { id: 'p2' }],
    }),
  ).lastFrame()
  expect(frame).toContain('⚠ permission: p1 (+1 more)')
})

test('Peek: no pending permissions renders no banner', () => {
  const frame = render(
    React.createElement(Peek, { target: { title: 't', projectKey: '/p' }, messages: [] }),
  ).lastFrame()
  expect(frame).not.toContain('⚠')
  expect(frame).not.toContain('allow')
})

// --- M7 / #253: the permission banner wraps like message lines and is never capped ---

const stripAnsi = (s: string) => s.replace(/\x1B\[[0-9;]*m/g, '') // color codes would otherwise inflate .length

// Renders at a real terminal width: ink-testing-library's stdout is 100 columns, so a `columns`
// prop narrower than that would never show Ink wrapping a row the panel thought fit.
const renderAt = (el: React.ReactElement, columns: number) => {
  const r = render(el)
  Object.defineProperty(r.stdout, 'columns', { value: columns, configurable: true })
  r.stdout.emit('resize')
  r.rerender(el)
  return stripAnsi(r.lastFrame()!).split('\n')
}

const permPeek = (props: Record<string, unknown>) =>
  React.createElement(Peek, { target: { title: 't', projectKey: '/p' }, messages: [], ...props })

test('wrapLines: wide characters take two cells and tabs expand to 8-column stops (#253)', () => {
  expect(wrapLines('漢漢漢', 4)).toEqual(['漢漢', '漢'])
  expect(wrapLines('a\tb', 80)).toEqual(['a       b'])
  expect(wrapLines('\t\t', 10)).toEqual(['          ', '      '])
})

test('#253: a long permission label renders every row, the body gives them up, and the frame stays in maxRows', () => {
  const messages = [{ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'body line one\nbody line two\nbody line three' }] }]
  const maxRows = 10
  const lines = renderAt(
    permPeek({
      messages,
      pending: [{ id: 'p1', permission: 'bash', patterns: ['a'.repeat(70) + 'TAIL'] }, { id: 'p2', permission: 'edit' }],
      columns: 20,
      maxRows,
    }),
    20,
  ).map((l) => l.trimEnd())
  // 103 one-cell characters at 20 columns, written out by hand: six rows, well past the old cap of two
  const banner = ['⚠ permission: bash a', 'a'.repeat(20), 'a'.repeat(20), 'a'.repeat(20), 'aaaaaaaaaTAIL (+1 mo', 're)']
  const at = lines.indexOf(banner[0])
  expect(at).toBe(1) // right under the title
  expect(lines.slice(at, at + banner.length)).toEqual(banner) // every row, including the (+1 more) suffix
  expect(lines[at + banner.length]).toBe('y allow · d deny')
  expect(lines.length).toBeLessThanOrEqual(maxRows)
})

test('#253: a label that cannot fit withdraws y/a for attach-to-review and records that it did not fit', () => {
  const fit = { current: { fits: true, always: true } as { id?: string; fits: boolean; always: boolean } }
  const maxRows = 8
  const lines = renderAt(
    permPeek({
      pending: [{ id: 'p1', permission: 'bash', patterns: ['echo one\necho two\necho three\necho four\necho five\nrm -rf ~'] }],
      columns: 40,
      maxRows,
      permissionFit: fit,
    }),
    40,
  )
  expect(lines).toContain('→ attach to review · d deny')
  expect(lines.join('\n')).not.toContain('y allow')
  expect(lines.join('\n')).not.toContain('rm -rf ~')
  expect(lines.length).toBeLessThanOrEqual(maxRows)
  expect(fit.current).toMatchObject({ id: 'p1', fits: false, always: false })
})

test('#253: a label that fits records that it fit, for that request', () => {
  const fit = { current: { fits: false, always: false } as { id?: string; fits: boolean; always: boolean } }
  render(permPeek({ pending: [{ id: 'p1', permission: 'bash', patterns: ['ls'] }], maxRows: 20, permissionFit: fit }))
  expect(fit.current).toEqual({ id: 'p1', label: 'bash ls', scope: '', fits: true, always: false }) // no scope reported: no `a`
})

// Grapheme counting called these fit: 30 wide glyphs are 30 graphemes but 60 cells.
test('#253: wide characters are measured in cells, so a label that only fits by grapheme count is withdrawn', () => {
  const fit = { current: { fits: true, always: true } as { id?: string; fits: boolean; always: boolean } }
  const maxRows = 7 // title + 3 banner rows + hint + body + reply: room for 3 rows of label
  const lines = renderAt(permPeek({ pending: [{ id: 'p1', permission: 'bash', patterns: ['漢'.repeat(30)] }], columns: 20, maxRows, permissionFit: fit }), 20)
  expect(fit.current.fits).toBe(false) // 79 cells is 4 rows at 20 columns, not the 3 that 49 graphemes suggest
  expect(lines.map((l) => l.trimEnd())).toContain('→ attach to review ·') // cut to the 20-column row
  expect(lines.length).toBeLessThanOrEqual(maxRows)
  expect(lines[1].trimEnd()).toBe('⚠ permission: bash') // the start of the label is still on screen
})

test('#253: tabs are measured as the cells they move, so a label that only fits without them is withdrawn', () => {
  const fit = { current: { fits: true, always: true } as { id?: string; fits: boolean; always: boolean } }
  const maxRows = 6 // room for 2 rows of label
  const lines = renderAt(permPeek({ pending: [{ id: 'p1', permission: 'bash', patterns: ['x' + '\t'.repeat(8) + 'y'] }], columns: 40, maxRows, permissionFit: fit }), 40)
  expect(fit.current.fits).toBe(false) // 81 cells is 3 rows at 40 columns
  expect(lines.join('\n')).not.toContain('\t')
  expect(lines.length).toBeLessThanOrEqual(maxRows)
})

test('#253: bidi and zero-width characters are stripped from the permission label', () => {
  const lines = renderAt(permPeek({ pending: [{ id: 'p1', permission: 'bash', patterns: ['rm​ -rf ‮txt.exe‬ ⁦x⁩﻿'] }], columns: 80 }), 80)
  const banner = lines.find((l) => l.startsWith('⚠'))!
  expect(banner.trimEnd()).toBe('⚠ permission: bash rm -rf txt.exe x')
  // Ink happens to drop some of these on render, so the label itself is checked too: it also feeds
  // `fleetview answer` and `ls --json`, which have no Ink in the way.
  expect(permissionLabel({ permission: 'bash', patterns: ['rm\u200B -rf \u202Etxt.exe\u202C \u2066x\u2069\uFEFF'] })).toBe('bash rm -rf txt.exe x')
  // and every other format character: soft hyphen, word joiner, Arabic letter mark, a tag character
  expect(permissionLabel({ permission: 'bash', patterns: ['r\u00ADm\u2060 -rf\u061C /\u{E0041}'] })).toBe('bash rm -rf /')
})

test('#253: the scope `a` saves is shown next to it when it fits', () => {
  const fit = { current: { fits: false, always: false } as { id?: string; fits: boolean; always: boolean } }
  const lines = renderAt(permPeek({ pending: [{ id: 'p1', permission: 'bash', patterns: ['git status'], always: ['git status*'] }], columns: 80, permissionFit: fit }), 80)
  expect(lines).toContain('y allow · a always (git status*) · d deny')
  expect(fit.current).toEqual({ id: 'p1', label: 'bash git status', scope: 'git status*', fits: true, always: true })
})

test('#253: a scope too long for its row is never cut short; `a` is withdrawn instead', () => {
  const fit = { current: { fits: true, always: true } as { id?: string; fits: boolean; always: boolean } }
  const lines = renderAt(permPeek({ pending: [{ id: 'p1', permission: 'bash', patterns: ['git status'], always: ['x'.repeat(100)] }], columns: 60, permissionFit: fit }), 60)
  expect(lines).toContain('y allow · → attach to review what a saves · d deny')
  expect(lines.join('\n')).not.toContain('a always')
  expect(fit.current).toMatchObject({ id: 'p1', fits: true, always: false })
})

test('#253: with no scope reported, or one that is not a list, `a` is withdrawn', () => {
  for (const always of [undefined, [], 'git*' as unknown as string[]]) {
    const fit = { current: { fits: false, always: true } }
    const lines = renderAt(permPeek({ pending: [{ id: 'p1', permission: 'bash', always }], columns: 80, permissionFit: fit }), 80)
    expect(lines).toContain('y allow · d deny')
    expect(fit.current).toMatchObject({ fits: true, always: false })
  }
})

test('#253: approvalProblem only clears the request peek last showed, whole', () => {
  const shown = { id: 'p1', label: 'bash ls', scope: 'ls*', fits: true, always: true }
  const p1 = { id: 'p1', permission: 'bash', patterns: ['ls'], always: ['ls*'] }
  expect(approvalProblem(shown, p1, 'y')).toBeNull()
  expect(approvalProblem(shown, p1, 'a')).toBeNull()
  // re-asked under the same id with different content: the old render does not approve it
  expect(approvalProblem(shown, { ...p1, patterns: ['rm -rf /'] }, 'y')).toBe('request not fully shown: → to attach, d to deny')
  expect(approvalProblem(shown, { ...p1, always: ['*'] }, 'a')).toBe('request not fully shown: → to attach, d to deny')
  expect(approvalProblem(shown, { ...p1, id: 'p2' }, 'y')).toBe('request not fully shown: → to attach, d to deny')
  expect(approvalProblem({ ...shown, fits: false }, p1, 'y')).toBe('request not fully shown: → to attach, d to deny')
  expect(approvalProblem({ ...shown, always: false }, p1, 'a')).toBe('what a saves is not shown: → to attach, y or d')
  expect(approvalProblem({ ...shown, always: false }, p1, 'y')).toBeNull()
})

test('#253: a non-array `patterns` labels by the permission alone instead of throwing', () => {
  expect(permissionLabel({ permission: 'bash', patterns: 'rm -rf /' as unknown as string[] })).toBe('bash')
})

// R1: every row the layout counts as one must render as one, or a permission that exactly fills
// its room pushes the frame past maxRows while still reporting fits.
test('#253: rows counted as one never wrap, so an exactly-filling permission keeps the frame in maxRows', () => {
  const columns = 20
  const maxRows = 16
  const fit = { current: { fits: false, always: false } }
  const question = (options: { label: string; description: string }[]) => [{ id: 'q1', sessionID: 's', questions: [{ question: 'go?', header: 'go', options }] }]
  const exact = renderAt(
    permPeek({
      target: { title: '漢'.repeat(20), projectKey: '/p/' + 'ü'.repeat(30) },
      // 19 cells of prefix + 101 = 120 cells: exactly the 6 rows left for it
      pending: [{ id: 'p1', permission: 'bash', patterns: ['x'.repeat(101)] }],
      pendingQuestions: question([]),
      prReason: '漢'.repeat(30),
      mergeBack: 'git merge ' + '漢'.repeat(30),
      savedReply: 'r'.repeat(60),
      error: 'e'.repeat(60),
      columns,
      maxRows,
      permissionFit: fit,
    }),
    columns,
  )
  expect(fit.current.fits).toBe(true)
  expect(exact.length).toBeLessThanOrEqual(maxRows)
  for (const l of exact) expect(stringWidth(l.trimEnd())).toBeLessThanOrEqual(columns)
  const options = renderAt(
    permPeek({ pendingQuestions: question([{ label: '漢'.repeat(30), description: '' }, { label: 'o'.repeat(50), description: '' }]), columns, maxRows: 10 }),
    columns,
  )
  expect(options.length).toBeLessThanOrEqual(10)
  for (const l of options) expect(stringWidth(l.trimEnd())).toBeLessThanOrEqual(columns)
  expect(options.some((l) => l.startsWith('  1. 漢'))).toBe(true)
})

test('#253: hint rows are cut to the width, so a narrow terminal stays within maxRows', () => {
  const maxRows = 9
  const columns = 12
  const lines = renderAt(
    permPeek({
      pending: [{ id: 'p1', permission: 'bash', patterns: ['ls'] }],
      pendingQuestions: [{ id: 'q1', sessionID: 's', questions: [{ question: 'go?', header: 'go', options: [] }] }],
      columns,
      maxRows,
    }),
    columns,
  )
  expect(lines.length).toBeLessThanOrEqual(maxRows)
  for (const l of lines) expect(l.trimEnd().length).toBeLessThanOrEqual(columns)
  expect(lines.map((l) => l.trimEnd())).toContain('y allow · d')
})

// --- M8: question banner in peek (read-only) ---

// Field names verified against opencode 1.18.4's OpenAPI: QuestionInfo is
// {question, header, options: [{label, description}]}. Earlier code guessed `text`.
test('M8: pending question renders a "? question:" banner and its choices as a numbered list', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [],
      pendingQuestions: [
        {
          id: 'q1',
          sessionID: 's1',
          questions: [
            {
              question: 'proceed?',
              header: 'proceed',
              options: [
                { label: 'yes, rebase', description: '' },
                { label: 'no, merge', description: '' },
              ],
            },
          ],
        },
      ],
    }),
  ).lastFrame()
  expect(frame).toContain('? question: proceed?')
  expect(frame).toContain('1. yes, rebase')
  expect(frame).toContain('2. no, merge')
  expect(frame).toContain('press a number to answer')
})

test('a question with no predefined choices asks for a typed reply instead of numbers', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [],
      pendingQuestions: [{ id: 'q1', sessionID: 's1', questions: [{ question: 'which branch?', header: 'branch', options: [] }] }],
    }),
  ).lastFrame()
  expect(frame).toContain('type a reply and press ⏎')
})

test('the reply input shows a hint when empty and the typed text otherwise', () => {
  const base = { target: { title: 't', projectKey: '/p' }, messages: [] }
  expect(render(React.createElement(Peek, base)).lastFrame()).toContain('reply')
  expect(render(React.createElement(Peek, { ...base, reply: 'try again' })).lastFrame()).toContain('try again█')
})

test('M8: multiple pending questions show a "(+N more)" suffix on the oldest', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [],
      pendingQuestions: [
        { id: 'q1', questions: [{ question: 'a?', header: 'a', options: [] }] },
        { id: 'q2', questions: [{ question: 'b?', header: 'b', options: [] }] },
      ],
    }),
  ).lastFrame()
  expect(frame).toContain('? question: a? (+1 more)')
})

test('M8: questionLabel falls back to tool name, then id, when the question text is absent', () => {
  const withTool = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [],
      pendingQuestions: [{ id: 'q1', questions: [], tool: 'ask' }],
    }),
  ).lastFrame()
  expect(withTool).toContain('? question: ask')

  const idOnly = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [],
      pendingQuestions: [{ id: 'q1', questions: [] }],
    }),
  ).lastFrame()
  expect(idOnly).toContain('? question: q1')
})

test('M8: no pending questions renders no question banner', () => {
  const frame = render(
    React.createElement(Peek, { target: { title: 't', projectKey: '/p' }, messages: [] }),
  ).lastFrame()
  expect(frame).not.toContain('? question')
  expect(frame).not.toContain('attach to answer')
})

test('Peek: error prop renders a peek-local error line', () => {
  const frame = render(
    React.createElement(Peek, { target: { title: 't', projectKey: '/p' }, messages: [], error: "couldn't answer permission" }),
  ).lastFrame()
  expect(frame).toContain("couldn't answer permission")
})

test('Peek: a 3-line message with long lines renders within maxRows', () => {
  const longLine = 'x'.repeat(50) // at columns=20, each line wraps to 3 rows
  const messages = [
    {
      info: { role: 'assistant' },
      parts: [{ type: 'text', text: [longLine, longLine, longLine].join('\n') }],
    },
  ]
  const maxRows = 6
  const { lastFrame } = render(
    React.createElement(Peek, { target: { title: 't', projectKey: '/p' }, messages, maxRows, columns: 20 }),
  )
  const frameLines = lastFrame()!.split('\n')
  expect(frameLines.length).toBeLessThanOrEqual(maxRows)
})

// An exception thrown inside an Ink render takes down the whole app, so the one place that
// consumes raw server messages must not assume their shape.
test('a malformed message renders instead of crashing the app', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/p' },
      messages: [{}, { info: {} }, { info: { role: 'assistant' } }],
    }),
  ).lastFrame()
  expect(frame).toContain('t')
})

test('a pull request line is wrapped in an OSC 8 hyperlink', () => {
  const target = { id: 's1', projectKey: '/r', title: 't', status: 'idle', prs: [openPr(9)] }
  const frame = render(React.createElement(Peek, { target, messages: [], pending: [], pendingQuestions: [], columns: 100 })).lastFrame()
  const row = frame!.split('\n').find((l) => l.includes('#9'))
  // Opener names the URL; a closer must follow or an unclosed link swallows the frame.
  expect(row).toContain(`\u001B]8;;${openPr(9).url}\u0007`)
  expect(row!.split('\u001B]8;;').length).toBe(3)
})

test('a pull request url carrying a control byte is not made a hyperlink', () => {
  // The URL half of OSC 8 is the one escape Ink passes through, so a BEL/ESC in it would terminate
  // the sequence early and let the rest drive the terminal. Such a line renders as plain text.
  const evil = `https://github.com/o/r/pull/9${String.fromCharCode(7)}\u001B]0;pwned`
  const target = { id: 's1', projectKey: '/r', title: 't', status: 'idle', prs: [openPr(9, { url: evil })] }
  const frame = render(React.createElement(Peek, { target, messages: [], pending: [], pendingQuestions: [], columns: 100 })).lastFrame()
  const row = frame!.split('\n').find((l) => l.includes('#9'))
  expect(row).not.toContain('\u001B]8;;')
  expect(row).not.toContain('\u001B]0;')
})

test('a non-http pull request url is not made a hyperlink', () => {
  const target = { id: 's1', projectKey: '/r', title: 't', status: 'idle', prs: [openPr(9, { url: 'file:///etc/passwd' })] }
  const frame = render(React.createElement(Peek, { target, messages: [], pending: [], pendingQuestions: [], columns: 100 })).lastFrame()
  const row = frame!.split('\n').find((l) => l.includes('#9'))
  expect(row).not.toContain('\u001B]8;;')
})

// --- #113.4: the merge-back command, shown rather than run ---

test('Peek: a merge-back command renders as its own line', () => {
  const frame = render(
    React.createElement(Peek, {
      target: { title: 't', projectKey: '/wt/one' },
      messages: [],
      mergeBack: "git -C '/x/repo' merge 'opencode/fix-tests'",
      columns: 200,
    }),
  ).lastFrame()!
  expect(frame).toContain("merge back: git -C '/x/repo' merge 'opencode/fix-tests'")
})

test('Peek: no merge-back line when there is nothing to merge back', () => {
  const frame = render(
    React.createElement(Peek, { target: { title: 't', projectKey: '/wt/one' }, messages: [], columns: 200 }),
  ).lastFrame()!
  expect(frame).not.toContain('merge back')
})
