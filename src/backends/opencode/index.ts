// opencode as a Backend (see types.ts): the mapping from fleetview's backend contract onto
// OpencodeClient and `opencode attach` argv, and nothing more. Listing, dispatch and live events are
// not here (#187): the roster runs those over the client and the shared event stream directly
// (use-discovery, use-dispatch), so adapter copies of them only ever ran in tests and drifted.
import type { Backend, ServerRef, SessionRef } from '../../types.ts'
import { authHeader, knownOpencodeApi, type RosterClient } from './client.ts'
import { ownershipKnown } from './request.ts'
import { assertSessionId } from '../session-id.ts'
import { isAbsolute } from 'node:path'
import { withBackArrow } from '../../opencode-back-arrow.ts'

// opencode is the server-backed family, so every flag is true — which is exactly why the flags could
// not be inferred from it. It is the parity baseline the process-backed backends are measured
// against, not the default.
const OPENCODE_CAPABILITIES = {
  rename: true, // PATCH /session/:id
  delete: true, // DELETE /session/:id
  savedReplies: true, // re-sent through prompt() (promptAsync) on the project poll
  serverDispatch: true, // serverClient: POST /session, /experimental/worktree, /session/:id/shell
} as const

// The client is passed in rather than built here: fleetview already holds one per server for the
// opencode-only calls, and a second one would mean two auth headers and two timeouts to keep in step.
// `tuiEnv` is a seam for tests: what an attach adds to the environment depends on the opencode
// installed on the machine running them.
export function createOpencodeBackend({
  server,
  client,
  tuiEnv = withBackArrow,
}: {
  server: ServerRef
  client: RosterClient
  tuiEnv?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv
}): Backend {
  const url = `http://${server.host}:${server.port}`
  // A healthy probe or the client's first request has settled the server's API before anything on
  // it could be listed, so there is no guess to make here: an unknown one is refused, not handed
  // 1.x argv.
  const serverApi = () => {
    const api = knownOpencodeApi(url)
    if (!api) throw new Error(`opencode server at ${url} has not been probed yet`)
    // #216: the attached TUI sends the password from its env, so it waits for the same re-check.
    if (authHeader() && !ownershipKnown(url)) throw new Error(`lost the connection to the opencode server at ${url}; reconnecting, try again in a moment`)
    return api
  }
  return {
    name: 'opencode',
    capabilities: OPENCODE_CAPABILITIES,
    serverClient: client,
    // GET /session lists a fork the moment it exists.
    listServerSessions: (directory) => client.listSessions(directory),
    prompt: (id, text, directory) => client.promptAsync(id, text, directory),
    fork: (id, directory) => client.forkSession(id, directory),
    listMessages: (id, directory) => client.listMessages(id, directory),
    shell: (id, command, directory) => client.runShell(id, command, directory),
    // GET /question + /permission ids, answered on the same server that listed them.
    respondPermission: (requestID, reply, directory) => client.respondPermission(requestID, reply, directory),
    respondQuestion: (requestID, answers, directory) => client.respondQuestion(requestID, answers, directory),
    // The attach client authenticates with the server password, so it gets the full env; the
    // session lives on the server, so leaving the client loses nothing. The client also gets ← wired to
    // "back to the roster" (opencode-back-arrow.ts), by whichever override its version has — that
    // follows the binary that will run, not the server, so it is not decided by the API probed here.
    // The environment is worked out when it is read, not when the spec is built: finding the version
    // runs `opencode --version` and may write a file, and callers that only ask whether an attach would
    // be refused (dropGhost) never read it.
    attach: (session) => {
      const argv = attachArgv(session) // throws first for an unprobed server
      return {
        argv,
        get env() {
          return tuiEnv(process.env)
        },
        survivesDetach: true,
      }
    },
    abort: (id, directory) => client.abortSession(id, directory),
    rename: (id, title, directory) => client.renameSession(id, title, directory),
    delete: (id, directory) => client.deleteSession(id, directory),
  }
  // 2.x has no `attach`: its TUI takes the server as a flag and the directory as an argument, and
  // reads the password from the environment (OPENCODE_PASSWORD, else OPENCODE_SERVER_PASSWORD).
  function attachArgv({ id, directory }: SessionRef) {
    return serverApi() === 2
      ? ['opencode', '--server', url, '-s', assertSessionId(id), absoluteDirectory(directory)]
      : [
      'opencode',
      'attach',
      url,
      '-s',
      // Server-supplied, and the server may be an adopted foreign one — asserted because it becomes
      // argv, same as the process backends (session-id.ts).
      assertSessionId(id),
      // --dir is the worktree, not the repository: attach exits 1 immediately and silently if it
      // points at a directory that no longer exists (see describeExit in cli.ts). Server-supplied, so
      // held to the same absolute-path check as 2.x's bare argument.
      '--dir',
      absoluteDirectory(directory),
    ]
  }
}

// 2.x takes the directory as a bare argument where 1.x took it as --dir's value, so a
// server-supplied one starting with `-` would be read as a flag. Real ones are absolute.
function absoluteDirectory(directory: string) {
  if (!isAbsolute(directory)) throw new Error(`refusing non-absolute directory: ${JSON.stringify(directory.slice(0, 80))}`)
  return directory
}
