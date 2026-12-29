import { test, expect } from 'vitest'
import { rosterKey } from '../src/use-roster-keys.ts'

test('^f types n: into an empty input and leaves a draft alone', () => {
  const ctrlF = (input: string) => rosterKey({ input } as any, 'f', { ctrl: true } as any)
  expect(ctrlF('')).toEqual({ type: 'setInput', value: 'n:' })
  expect(ctrlF('half a prompt')).toBeNull()
})
