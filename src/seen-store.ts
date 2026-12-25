import { join } from 'node:path'
import { atomicWrite, plainObject, readJsonState, stateDir } from './paths.ts'

// Same legacy fallback as the config stores: an existing pre-rename state dir keeps working.
export const defaultSeenFile = () => join(stateDir(), 'seen.json')

// { "<repoId>:<sessionId>": { updated: <ms>, hasRun: <bool>, stopped?: <bool>, error?: <string|true>, origin?: <string> } }
// #53: `stopped` is written by the store's snapshot() and read back by setSessions — the server
// reports an aborted session as plain idle, so the flag is fleetview's own memory of the abort. It
// was on disk but missing from this declaration, which made reading it off the typed loadSeen
// return a type error for a field that really is there.
// #45: `error` is the same kind of fleetview-side memory as `stopped`, for the same reason — the
// server's session list and /session/status carry no last error, so `lastError` only ever existed
// in the process that saw the live `session.error` frame. Persisting it is what makes `ls` (which
// builds a fresh store per invocation) and a restarted TUI agree with the live view. Stored in the
// compact `errorLabel` form the #24 row snippet renders, or `true` for an error frame that carried
// no text — the same string-or-sentinel shape `lastError` itself holds, so it restores as-is.
// `origin` is the backend that owns the session, absent for opencode's: backends share directories,
// and only the owner's listing says a session is gone (makePersistSeen).
export type SeenEntry = { updated: number; hasRun: boolean; stopped?: boolean; error?: string | true; origin?: string }
// The mark for "`origin` listed `directory` this run". opencode's is the bare directory.
export const listedKey = (directory: string, origin?: string) => (origin ? `${origin}:${directory}` : directory)
export type SeenMap = Record<string, SeenEntry>

// seen.json is disposable state — watermarks fleetview rebuilds by watching — so a damaged file is
// set aside and read as nothing-seen rather than stopping fleetview starting (readJsonState).
export const loadSeen = (file: string): SeenMap => (readJsonState(file, plainObject) as SeenMap | null) ?? {}

export function saveSeen(file: string, map: SeenMap) {
  atomicWrite(file, JSON.stringify(map, null, 2))
}
