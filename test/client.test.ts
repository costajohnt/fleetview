import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, test, expect, vi } from 'vitest'
import { OpencodeClient, noteOpencodeApi, resetOpencodeApiMemo } from '../src/backends/opencode/client.ts'

// Every test here shares a base URL, and the API-version answer is memoised per URL module-wide.
beforeEach(resetOpencodeApiMemo)

const ok = (body: any) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })

test('listSessions GETs /session', async () => {
  const fetchImpl = vi.fn(() => ok([{ id: 's1' }]))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  expect(await c.listSessions()).toEqual([{ id: 's1' }])
  expect(fetchImpl).toHaveBeenCalledWith(
    'http://127.0.0.1:4801/session',
    expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) }),
  )
})

// Sending no title is the point: opencode only auto-names a session that was created without one.
test('createSession POSTs no title; promptAsync POSTs text part', async () => {
  const fetchImpl = vi.fn(() => ok({ id: 's2' }))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  await c.createSession()
  expect(fetchImpl).toHaveBeenCalledWith(
    'http://127.0.0.1:4801/session',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({}) }),
  )
  await c.createSession({ agent: 'reviewer', model: { providerID: 'anthropic', id: 'haiku' } } as any)
  expect(fetchImpl).toHaveBeenLastCalledWith(
    'http://127.0.0.1:4801/session',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ agent: 'reviewer', model: { providerID: 'anthropic', id: 'haiku' } }),
    }),
  )
  await c.promptAsync('s2', 'run the tests')
  expect(fetchImpl).toHaveBeenCalledWith(
    'http://127.0.0.1:4801/session/s2/prompt_async',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ parts: [{ type: 'text', text: 'run the tests' }] }) }),
  )
})

test('renameSession PATCHes title; deleteSession DELETEs', async () => {
  const fetchImpl = vi.fn(() => ok({}))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  await c.renameSession('s1', 'new name')
  expect(fetchImpl).toHaveBeenCalledWith(
    'http://127.0.0.1:4801/session/s1',
    expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ title: 'new name' }) }),
  )
  await c.deleteSession('s1')
  expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:4801/session/s1', expect.objectContaining({ method: 'DELETE' }))
})

// #337: 1.x's DELETE leaves a running turn going, so the turn is stopped first.
test('deleteSession stops the session before it deletes it, and deletes nothing it could not stop', async () => {
  const calls: string[] = []
  const answering = (abortStatus: number) =>
    vi.fn((url: string, init: any) => {
      if (init.method) calls.push(`${init.method} ${new URL(url).pathname}`) // not the version probe
      return url.includes('/abort') && abortStatus !== 200 ? Promise.resolve({ ok: false, status: abortStatus, text: () => Promise.resolve('no') }) : ok(true)
    })
  const run = async (abortStatus: number) => {
    calls.length = 0
    await new OpencodeClient('http://127.0.0.1:4801', answering(abortStatus) as any).deleteSession('s1')
  }
  await run(200)
  expect(calls).toEqual(['POST /session/s1/abort', 'DELETE /session/s1'])
  await run(404) // gone already, or a server without the route: the DELETE has the answer
  expect(calls).toEqual(['POST /session/s1/abort', 'DELETE /session/s1'])
  await expect(run(500)).rejects.toThrow(/500/)
  expect(calls).toEqual(['POST /session/s1/abort'])
})

test('a session id is percent-encoded into the path so it cannot redirect the request', async () => {
  const fetchImpl = vi.fn(() => ok({}))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  await c.deleteSession('../permission/x')
  expect(fetchImpl).toHaveBeenCalledWith(
    'http://127.0.0.1:4801/session/..%2Fpermission%2Fx',
    expect.objectContaining({ method: 'DELETE' }),
  )
})

test('non-2xx throws with status', async () => {
  const fetchImpl = vi.fn(() => Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('boom') }))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  await expect(c.listSessions()).rejects.toThrow(/500/)
})

test('empty body on success resolves null instead of throwing', async () => {
  const fetchImpl = vi.fn(() => Promise.resolve({ ok: true, status: 204, text: () => Promise.resolve('') }))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  await expect(c.deleteSession('s1')).resolves.toBeNull()
})

test('directory param appends encoded ?directory= to each method; omitted when undefined', async () => {
  const fetchImpl = vi.fn(() => ok({}))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  const dir = '/Users/john costa/dev/fleetview'
  const encoded = encodeURIComponent(dir)

  await c.listSessions(dir)
  expect(fetchImpl).toHaveBeenCalledWith(`http://127.0.0.1:4801/session?directory=${encoded}`, expect.objectContaining({ method: 'GET' }))
  await c.listSessions()
  expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:4801/session', expect.objectContaining({ method: 'GET' }))

  await c.createSession('t' as any, dir)
  expect(fetchImpl).toHaveBeenCalledWith(`http://127.0.0.1:4801/session?directory=${encoded}`, expect.objectContaining({ method: 'POST' }))

  await c.promptAsync('s1', 'hi', dir)
  expect(fetchImpl).toHaveBeenCalledWith(`http://127.0.0.1:4801/session/s1/prompt_async?directory=${encoded}`, expect.objectContaining({ method: 'POST' }))

  await c.renameSession('s1', 'new', dir)
  expect(fetchImpl).toHaveBeenCalledWith(`http://127.0.0.1:4801/session/s1?directory=${encoded}`, expect.objectContaining({ method: 'PATCH' }))

  await c.deleteSession('s1', dir)
  expect(fetchImpl).toHaveBeenCalledWith(`http://127.0.0.1:4801/session/s1?directory=${encoded}`, expect.objectContaining({ method: 'DELETE' }))
})

test('listMessages GETs /session/:id/message; directory appends encoded ?directory=', async () => {
  const fetchImpl = vi.fn(() => ok([{ info: { role: 'user' }, parts: [] }]))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  const dir = '/Users/john costa/dev/fleetview'
  const encoded = encodeURIComponent(dir)

  await c.listMessages('s1', dir)
  expect(fetchImpl).toHaveBeenCalledWith(
    `http://127.0.0.1:4801/session/s1/message?directory=${encoded}`,
    expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) }),
  )

  await c.listMessages('s1')
  expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:4801/session/s1/message', expect.objectContaining({ method: 'GET' }))
})

test('listProjects GETs /project', async () => {
  const fetchImpl = vi.fn(() => ok([{ id: 'p1', worktree: '/x' }]))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  expect(await c.listProjects()).toEqual([{ id: 'p1', worktree: '/x' }])
  expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:4801/project', expect.objectContaining({ method: 'GET' }))
})

test('abortSession POSTs /session/:id/abort with no body; directory appends encoded ?directory=', async () => {
  const fetchImpl = vi.fn(() => ok(true))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  expect(await c.abortSession('s1')).toBe(true)
  expect(fetchImpl).toHaveBeenCalledWith(
    'http://127.0.0.1:4801/session/s1/abort',
    expect.objectContaining({ method: 'POST', body: undefined, signal: expect.any(AbortSignal) }),
  )
  const dir = '/Users/john costa/dev/fleetview'
  await c.abortSession('s1', dir)
  expect(fetchImpl).toHaveBeenCalledWith(
    `http://127.0.0.1:4801/session/s1/abort?directory=${encodeURIComponent(dir)}`,
    expect.objectContaining({ method: 'POST' }),
  )
})

test('listPermissions GETs /permission', async () => {
  const fetchImpl = vi.fn(() => ok([{ id: 'per1', sessionID: 's1' }]))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  expect(await c.listPermissions()).toEqual([{ id: 'per1', sessionID: 's1' }])
  expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:4801/permission', expect.objectContaining({ method: 'GET' }))
  const dir = '/x/y'
  await c.listPermissions(dir)
  expect(fetchImpl).toHaveBeenCalledWith(`http://127.0.0.1:4801/permission?directory=${encodeURIComponent(dir)}`, expect.objectContaining({ method: 'GET' }))
})

test('listQuestions GETs /question; directory appends encoded ?directory=', async () => {
  const fetchImpl = vi.fn(() => ok([{ id: 'q1', sessionID: 's1' }]))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  expect(await c.listQuestions()).toEqual([{ id: 'q1', sessionID: 's1' }])
  expect(fetchImpl).toHaveBeenCalledWith(
    'http://127.0.0.1:4801/question',
    expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) }),
  )
  const dir = '/x/y'
  await c.listQuestions(dir)
  expect(fetchImpl).toHaveBeenCalledWith(`http://127.0.0.1:4801/question?directory=${encodeURIComponent(dir)}`, expect.objectContaining({ method: 'GET' }))
})

test('respondPermission POSTs /permission/:requestID/reply with {reply} body per verified enum', async () => {
  const fetchImpl = vi.fn(() => ok(true))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  expect(await c.respondPermission('per1', 'once')).toBe(true)
  expect(fetchImpl).toHaveBeenCalledWith(
    'http://127.0.0.1:4801/permission/per1/reply',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ reply: 'once' }) }),
  )
  const dir = '/x/y'
  await c.respondPermission('per1', 'reject', dir)
  expect(fetchImpl).toHaveBeenCalledWith(
    `http://127.0.0.1:4801/permission/per1/reply?directory=${encodeURIComponent(dir)}`,
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ reply: 'reject' }) }),
  )
})

test('sessionStatus GETs /session/status; returns sessionID→status map', async () => {
  const fetchImpl = vi.fn(() => ok({ ses1: { type: 'idle' }, ses2: { type: 'busy' } }))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  expect(await c.sessionStatus()).toEqual({ ses1: { type: 'idle' }, ses2: { type: 'busy' } })
  expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:4801/session/status', expect.objectContaining({ method: 'GET' }))
  const dir = '/x/y'
  await c.sessionStatus(dir)
  expect(fetchImpl).toHaveBeenCalledWith(`http://127.0.0.1:4801/session/status?directory=${encodeURIComponent(dir)}`, expect.objectContaining({ method: 'GET' }))
})

// The server exposes POST /session/:id/shell — arbitrary command execution — and fleetview spawns it
// detached so it outlives fleetview. opencode supports basic auth; fleetview has to actually send it.
test('requests carry basic auth when a server password is set', async () => {
  const fetchImpl = vi.fn(() => ok([]))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  const saved = process.env.OPENCODE_SERVER_PASSWORD
  process.env.OPENCODE_SERVER_PASSWORD = 'hunter2'
  try {
    await c.listProjects()
    const headers = (fetchImpl.mock.calls.at(-1) as any)[1].headers
    expect(headers.authorization).toBe(`Basic ${Buffer.from('opencode:hunter2').toString('base64')}`)
  } finally {
    if (saved === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
    else process.env.OPENCODE_SERVER_PASSWORD = saved
  }
})

test('no password means no authorization header, so an existing open server still works', async () => {
  const fetchImpl = vi.fn(() => ok([]))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  const saved = process.env.OPENCODE_SERVER_PASSWORD
  delete process.env.OPENCODE_SERVER_PASSWORD
  try {
    await c.listProjects()
    expect((fetchImpl.mock.calls.at(-1) as any)[1].headers.authorization).toBe(undefined)
  } finally {
    if (saved !== undefined) process.env.OPENCODE_SERVER_PASSWORD = saved
  }
})

// Shapes verified live against opencode 1.18.4 — see docs/archive/audits/2026-07-23 addendum.
test('createWorktree posts the name, scoped to the repository it belongs to', async () => {
  const fetchImpl = vi.fn(() =>
    ok({ name: 'fix-tests', branch: 'opencode/fix-tests', directory: '/wt/fix-tests' }),
  )
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  await expect(c.createWorktree('fix-tests', '/repo/alpha')).resolves.toMatchObject({
    directory: '/wt/fix-tests',
  })
  const [url, init] = fetchImpl.mock.calls.at(-1) as any
  expect(url).toBe(`http://127.0.0.1:4801/experimental/worktree?directory=${encodeURIComponent('/repo/alpha')}`)
  expect(init.method).toBe('POST')
  expect(JSON.parse(init.body)).toEqual({ name: 'fix-tests' })
})

test('removeWorktree names the worktree in the body and the repository in the query', async () => {
  const fetchImpl = vi.fn(() => ok(true))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  await c.removeWorktree('/wt/fix-tests', '/repo/alpha')
  const [url, init] = fetchImpl.mock.calls.at(-1) as any
  expect(url).toContain(encodeURIComponent('/repo/alpha'))
  expect(init.method).toBe('DELETE')
  expect(JSON.parse(init.body)).toEqual({ directory: '/wt/fix-tests' })
})

// An adopted, passwordless server is attacker-controlled (SECURITY.md), and the CLI verbs print a
// thrown error straight to the terminal. Its body gets the same stripControl every other foreign
// string does, and a cap, so an error page cannot drive the terminal or flood it.
test('a failed request\'s error carries the body without control bytes, capped', async () => {
  const body = `boom \x1b]52;c;ZXZpbA==\x07 ${'x'.repeat(5000)}`
  const fetchImpl = vi.fn(() => Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve(body) }))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  const err: any = await c.abortSession('s1').catch((e) => e)
  expect(err.message.startsWith('POST /session/s1/abort → 500: boom ]52;c;ZXZpbA== ')).toBe(true)
  expect(err.message).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f]/)
  expect(err.message.length).toBeLessThan(600)
})

test('catalogue and project rows whose name holds a control byte are dropped', async () => {
  const bad = 'x\u001b]8;;http://e\u0007'
  const bodies: Record<string, unknown> = {
    '/project': [{ id: 'a', worktree: '/a', sandboxes: ['/a/1', bad] }, { id: 'b', worktree: '/b\u009b' }],
    '/agent': [{ name: 'build' }, { name: bad }],
    '/command': [{ name: 'init' }, { name: bad }],
  }
  const fetchImpl = vi.fn((url: string) => ok(bodies[new URL(url).pathname] ?? null))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  expect(await c.listProjects()).toEqual([{ id: 'a', worktree: '/a', sandboxes: ['/a/1'] }])
  expect(await c.listAgents()).toEqual([{ name: 'build' }])
  expect(await c.listCommands()).toEqual([{ name: 'init' }])
})

test('a project answer that is not a list is an error, not an empty list', async () => {
  for (const api of [1, 2] as const) {
    noteOpencodeApi('http://127.0.0.1:4801', api)
    const c = new OpencodeClient('http://127.0.0.1:4801', vi.fn(() => ok({ error: 'x' })) as any)
    await expect(c.listProjects()).rejects.toThrow('not a list')
  }
})

test('an answer that is not JSON is reported without quoting it', async () => {
  const fetchImpl = vi.fn(() => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('\u001b[2J') }))
  const c = new OpencodeClient('http://127.0.0.1:4801', fetchImpl as any)
  const error = await c.listSessions('/a').then(() => null, (e: Error) => e)
  expect(error?.message).toBe("GET /session: the server's answer is not JSON")
})

// --- #339: the shell route answers only when the command exits ---

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
const SHELL_URL = 'http://127.0.0.1:4801'

test('1.x: a shell command still going after 10s counts as running, on a request with no deadline', async () => {
  vi.useFakeTimers()
  noteOpencodeApi(SHELL_URL, 1)
  let answer: (res: any) => void = () => {}
  const shellFetch = vi.fn((_url: string, _init: any) => new Promise((r) => { answer = r }))
  const call = new OpencodeClient(SHELL_URL, vi.fn() as any, shellFetch as any).runShell('ses_1', 'npm test', '/x')
  await vi.advanceTimersByTimeAsync(10_000)
  const { running } = await call
  expect(shellFetch.mock.calls[0][1].signal).toBeUndefined()
  answer(await ok({ info: {} }))
  expect(await running).toEqual({ info: {} })
})

test('1.x: a quick command, a refusal and a lost connection all settle the shell call itself', async () => {
  noteOpencodeApi(SHELL_URL, 1)
  const run = (shellFetch: any) => new OpencodeClient(SHELL_URL, vi.fn() as any, shellFetch).runShell('ses_1', 'ls')
  expect(await run(() => ok({}))).toEqual({})
  await expect(run(() => Promise.resolve({ ok: false, status: 400, text: async () => 'busy' }))).rejects.toMatchObject({ status: 400 })
  await expect(run(() => Promise.reject(new Error('connect ECONNREFUSED')))).rejects.toThrow('ECONNREFUSED')
})

test('2.x: a shell call that times out is reported as unanswered; any other failure is reported', async () => {
  noteOpencodeApi(SHELL_URL, 2)
  const run = (error: Error) => new OpencodeClient(SHELL_URL, (() => Promise.reject(error)) as any).runShell('ses_1', 'npm test')
  expect(await run(new DOMException('timed out', 'TimeoutError'))).toEqual({ unanswered: true })
  await expect(run(new TypeError('fetch failed'))).rejects.toThrow('fetch failed')
})

test('1.x: a shell answer with a status no Response can hold rejects instead of crashing', async () => {
  const server = createServer((_req, res) => res.writeHead(700).end('{}'))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  noteOpencodeApi(url, 1)
  try {
    await expect(new OpencodeClient(url).runShell('ses_1', 'ls')).rejects.toThrow(RangeError)
  } finally {
    server.close()
  }
}, 5000)

// The built-in fetch drops a request whose answer takes 5 minutes to start, which kills the command.
test('1.x: by default the shell call does not go through the built-in fetch', async () => {
  const seen: any[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    seen.push(req.method, req.url, req.headers['content-type'], body)
    res.end('{}')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  noteOpencodeApi(url, 1)
  vi.stubGlobal('fetch', () => Promise.reject(new Error('built-in fetch')))
  try {
    expect(await new OpencodeClient(url).runShell('ses_1', 'ls', '/x')).toEqual({})
    expect(seen).toEqual(['POST', '/session/ses_1/shell?directory=%2Fx', 'application/json', '{"command":"ls","agent":"build"}'])
  } finally {
    server.close()
  }
})
