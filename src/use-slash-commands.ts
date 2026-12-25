import { withMember, type Roster } from './roster-store.ts'
import { DEFAULT_BACKEND } from './backends/index.ts'
import type { AppAction, AttachTarget, Backend, ModelPair } from './types.ts'
import type { SeenMap } from './seen-store.ts'
import type { SessionStore } from './session-store.ts'
import type { ProviderInfo } from './backends/opencode/client.ts'
import type { RosterSession } from './ui/view-types.ts'

// The slash commands fleetview runs itself (`/exit`, `/quit`, `/fork`, `/model`) — the
// `view-command` branch of App's submit, lifted out the same way useDispatch was. Re-invoked per
// render, so the returned runner closes over that render's selection and provider list.
export function useSlashCommands({
  store,
  seen,
  hasOpencode,
  needsOpencode,
  current,
  backendFor,
  backendNameOf,
  providers,
  setDispatchModel,
  setInput,
  updateRoster,
  onAction,
  exit,
  flash,
}: {
  store: SessionStore
  seen?: SeenMap
  hasOpencode: boolean
  needsOpencode: (what: string) => void
  current: RosterSession | undefined
  backendFor: (row: AttachTarget) => Backend
  backendNameOf: (row: AttachTarget) => string
  providers: ProviderInfo[]
  setDispatchModel: (model: ModelPair | null) => void
  setInput: (value: string) => void
  updateRoster: (updater: (prev: Roster) => Roster) => void
  onAction: (action: AppAction) => unknown
  exit: () => void
  flash: (message: string, ms?: number) => void
}) {
  return (command: string | undefined, args: string | undefined) => {
    if (command === 'exit' || command === 'quit') {
      onAction({ type: 'quit' })
      return exit()
    }
    // "/fork copies the conversation to a new background session" — here it acts on the
    // selected row, and an argument becomes the fork's first new prompt.
    if (!hasOpencode) {
      setInput('')
      return needsOpencode(`/${command}`)
    }
    if (command === 'fork') {
      if (!current) return flash('select a session to fork')
      // Gated on the row's own adapter: claude's has no fork() yet (--fork-session exists), copilot
      // has no fork at all.
      const backend = backendFor(current)
      const fork = backend.fork
      if (!fork) {
        setInput('')
        return flash(`${backendNameOf(current)} can't fork a session`, 4000)
      }
      const row = current
      ;(async () => {
        let forkedId: string | null = null
        let done = false
        try {
          const forked = await fork(row.id, row.projectKey)
          forkedId = forked.id
          // The fork belongs to the backend that made it, tagged the way a process-backend dispatch tags a
          // dispatch, so its later keys go to that adapter and not to opencode.
          // Tagged by name, not by whether it can relist: a roster member without `backend` is
          // opencode's, so an untagged fork from any other adapter would be routed to opencode.
          const external = backend.name !== DEFAULT_BACKEND
          const relist = backend.listServerSessions
          if (external) {
            store.noteOrigin(row.projectKey, forked.id, backend.name)
            store.setProvisionalTitle(row.projectKey, forked.id, args ?? '') // makes the row; nothing relists it here
          }
          updateRoster((prev) =>
            withMember(prev, row.projectKey, forked.id, { ...(args ? { prompt: args.slice(0, 2000) } : {}), ...(external ? { backend: backend.name } : {}) }),
          )
          if (args) await backend.prompt(forked.id, args, row.projectKey)
          done = true
          flash(`forked → ${forked.id.slice(0, 12)}${args ? ' (prompt sent)' : ''}`)
          // Relisted through the adapter that made the fork; a backend without listServerSessions has
          // its row picked up by its own periodic listing.
          if (relist) store.setSessions(row.projectKey, await relist(row.projectKey), seen)
        } catch {
          // Only the refresh failed: the fork and its prompt landed, and the next poll relists.
          if (done) return
          // The fork exists once fork() answered: "couldn't fork" would invite a retry that
          // makes a second one. Say which half failed.
          flash(forkedId ? `forked → ${forkedId.slice(0, 12)}, but the prompt was not sent` : "couldn't fork — server refused", 4000)
        }
      })()
      setInput('')
      return
    }
    // "/model followed by a model name ... sessions you dispatch afterwards use it."
    if (!args || args === 'default') {
      setDispatchModel(null)
      setInput('')
      return flash('dispatch model: server default')
    }
    const [providerID, ...rest] = args.split('/')
    const modelID = rest.join('/')
    // Leave the text alone so it can be corrected rather than retyped.
    if (!modelID) return flash('use /model <provider>/<model>, or /model default')
    const provider = providers.find((p) => p.id === providerID)
    // Only reject when the list actually loaded; an unreachable /config/providers must not stop
    // someone setting a model they know is fine.
    if (providers.length > 0 && !provider) return flash(`no such provider: ${providerID}`)
    if (provider && !Object.hasOwn(provider.models ?? {}, modelID)) {
      return flash(`${providerID} has no model ${modelID}`)
    }
    setDispatchModel({ providerID, id: modelID })
    setInput('')
    return flash(`dispatch model: ${args}`)
  }
}
