import { test, expect, vi } from 'vitest'
import { createStore } from '../src/session-store.ts'
import { seedDirectory } from '../src/seeding.ts'

// #263: the one statuses-then-pending seed the roster and `ls`/`status` share.
const fakeClient = () => ({
  sessionStatus: vi.fn(() => Promise.resolve({ ses_a: { type: 'busy' } } as any)),
  listPermissions: vi.fn(() => Promise.resolve([])),
  listQuestions: vi.fn(() => Promise.resolve([])),
})

test('seedDirectory seeds statuses then pending, from the directory status endpoint by default', async () => {
  const store = createStore()
  const client = fakeClient()
  const outcome = await seedDirectory(store, client, '/x/repo')
  expect(client.sessionStatus).toHaveBeenCalledWith('/x/repo')
  expect(client.listPermissions).toHaveBeenCalledWith('/x/repo')
  expect(client.listQuestions).toHaveBeenCalledWith('/x/repo')
  expect(outcome).toEqual({ permissions: true, questions: true })
})

test('seedDirectory cuts a shared status answer with the listing, and skips pending when asked', async () => {
  const store = createStore()
  const client = fakeClient()
  const statusOf = vi.fn(() => Promise.resolve({}))
  const listed = [{ id: 'ses_a' }]
  await seedDirectory(store, client, '/x/repo', { statusOf, listed, pending: false })
  expect(statusOf).toHaveBeenCalledWith('/x/repo', listed)
  expect(client.sessionStatus).not.toHaveBeenCalled()
  expect(client.listPermissions).not.toHaveBeenCalled()
})

test('seedDirectory reports each pending list failing on its own and survives a failed status read', async () => {
  const store = createStore()
  const client = { ...fakeClient(), sessionStatus: vi.fn(() => Promise.reject(new Error('500'))), listQuestions: vi.fn(() => Promise.reject(new Error('500'))) }
  expect(await seedDirectory(store, client, '/x/repo')).toEqual({ permissions: true, questions: false })
})
