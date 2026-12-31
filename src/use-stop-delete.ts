import { existsSync } from 'node:fs'
import { useEffect, useRef } from 'react'
import { withMember, withoutMember, type Roster } from './roster-store.ts'
import { isLocalWorktree, localWorktreeRepo, removeSessionWorktree } from './worktree.ts'
import { stripControl } from './text-utils.ts'
import { STATE_GROUPS } from './state-groups.ts'
import { httpStatus, isRecord } from './types.ts'
import { endRun, STILL_WORKING } from './backends/ps.ts'
import { DEFAULT_BACKEND, isProcessBackend } from './backends/index.ts'
import type { AttachTarget, Backend, BackendCapabilities } from './types.ts'
import { abortStopped } from './session-store.ts'
import type { SessionStore } from './session-store.ts'
import type { RosterClient } from './backends/opencode/client.ts'
import type { RosterSession } from './ui/view-types.ts'

// `settled: false` while a stop's abort is still out: the second press must not delete a row whose
// run may not have stopped (#281). `left`: what still exists of the run that stop signalled, which the
// second press waits for too. `rows`: the rows a group's first press counted; the second deletes no other.
export type StopArm = { key: string; at: number; rows?: Set<string>; held?: { group: string | undefined; updatedAt: number }; settled?: boolean; left?: () => number[] }

// ^x on a row (stop, then delete) and on a group header (delete the group), lifted out of App the
// same way useDispatch was. Re-invoked per render, so both callbacks close over that render's
// groups and sessions exactly as the inline functions did. `stopArm` stays App's: stateGroups
// reads it to hold an armed row in place.
export function useStopDelete({
  client,
  store,
  parents,
  unfoldedGroups,
  rosterRef,
  updateRoster,
  setOffline,
  backendFor,
  capabilitiesOf,
  backendNameOf,
  worktreeSafetyImpl,
  stopArm,
  deleting,
  stopArmMs,
  rerender,
  flash,
  setNotice,
}: {
  client: RosterClient
  store: SessionStore
  parents: Map<string, string>
  unfoldedGroups: { projectKey: string; repoName: string; sessions: RosterSession[] }[]
  rosterRef: { current: Roster }
  updateRoster: (updater: (prev: Roster) => Roster) => void
  setOffline: (worktree: string, offline: boolean) => void
  backendFor: (row: AttachTarget) => Backend
  capabilitiesOf: (row: AttachTarget) => BackendCapabilities
  backendNameOf: (row: AttachTarget) => string
  worktreeSafetyImpl: (dir: string, parentDir: string | null | undefined) => { removable: boolean; reason?: string | null }
  stopArm: { current: StopArm | null }
  deleting: Set<string>
  stopArmMs: number
  rerender: () => void
  flash: (message: string, ms?: number) => void
  setNotice: (notice: string | null) => void
}) {
  // The hold stateGroups applies while a ^x is armed is time-bound, and nothing else necessarily
  // repaints when it lapses — this repaints once, so the row settles into its real section instead
  // of sitting in the old one until some unrelated event happens to render.
  const armTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (armTimer.current) clearTimeout(armTimer.current) }, [])

  // The key `deleting` holds. A delete can wait seconds for a run to exit, and a ^x meanwhile must not
  // start a second.
  const rowKey = (row: AttachTarget) => `${row.projectKey}:${row.id}`

  // A claude/copilot row in a worktree fleetview made for it (use-dispatch) can't be deleted, but
  // the worktree can: ^x^x forgets the row and removes the worktree under removeWorktreeFor's
  // rules. The CLI's own transcript is left alone, as it is everywhere else.
  const forgetOnly = (row: AttachTarget) => !capabilitiesOf(row).delete && isLocalWorktree(row.projectKey)
  const deleteRow = async (row: AttachTarget) => {
    if (forgetOnly(row)) return
    try {
      await backendFor(row).delete(row.id, row.projectKey)
    } catch (e) {
      if (httpStatus(e) !== 404) throw e // 404: already gone, which is what was asked for
    }
  }
  // Forgetting a row leaves its process alone, so its run has to be over first. Returns why the row
  // and its worktree must stay, or null once nothing is running.
  const whyKept = async (row: RosterSession, left?: () => number[]) => {
    const backend = backendFor(row)
    if (!forgetOnly(row) || !isProcessBackend(backend)) return null
    let waited = false
    const onWait = () => {
      waited = true
      flash(`stopping "${row.title}"`) // again on every check, so it stays up for the whole wait
    }
    try {
      await endRun(backend, row.id, row.projectKey, { left, onWait })
      if (waited) setNotice(null)
      return null
    } catch (e) {
      return stripControl(e instanceof Error ? e.message : String(e))
    }
  }
  // The same lookup off the ref rather than the render closure, for the optimistic-delete paths: by
  // the time one of those runs, earlier rows in the same loop have already changed the roster, and
  // the member it is about to remove has to be the one that is actually there.
  const takeMember = (projectKey: string, id: string) => rosterRef.current.sessions.find((m) => m.worktree === projectKey && m.id === id)

  // Ctrl+X: stop, then delete on a second press within 2s. Replaces the old y/d/n and y/n modal
  // confirms — agent view has no dialog here, and the arm window is its own confirmation.
  // Deleting an isolated session takes its worktree with it, but only when worktreeSafety finds no
  // uncommitted changes and no unpushed commits there; otherwise the worktree is kept rather than
  // silently taking work with it. Stricter than agent view, whose "Ctrl+X twice removes the worktree
  // and uncommitted changes (commit first)" only spares unpushed commits. opencode's DELETE enforces
  // none of this — it will remove a worktree holding uncommitted changes, and its branch, without
  // complaint — so the check has to happen here.
  const removeWorktreeFor = async (projectKey: string, deletedId: string, deletedInGroup?: Set<string>) => {
    const repo = parents.get(projectKey) ?? localWorktreeRepo(projectKey)
    if (!repo) return
    // Only when it was the last session in that worktree. Adopting a second session into one is
    // unusual, but removing the directory out from under it would not be recoverable.
    //
    // Counted from the store as it is now, not from the render this keypress came from: the wait for
    // a run to exit can be seconds, and a session started in there meanwhile must count. The ids
    // deleted here are excluded by name, because a listing can bring a forgotten claude or copilot
    // session straight back.
    // Roster members too, as `fleetview rm` counts: a claude or copilot session its CLI has not written
    // yet has no row, and its run would lose the directory under it.
    const here = [...(store.byProject().find((g) => g.projectKey === projectKey)?.sessions ?? []), ...rosterRef.current.sessions.filter((m) => m.worktree === projectKey)]
    const remaining = new Set(here.map((s) => s.id).filter((id) => id !== deletedId && !deletedInGroup?.has(id))).size
    // The rest is removeSessionWorktree's (#262): the same decision `fleetview rm` makes. Only the
    // wording is this surface's. A group's later rows can still take it, so a sibling is not news there.
    const result = await removeSessionWorktree({ dir: projectKey, repo, siblings: remaining, remove: client.removeWorktree?.bind(client), safety: worktreeSafetyImpl })
    if (result.removed) return
    if (result.why === 'unsafe' || (result.why === 'siblings' && !deletedInGroup)) return flash(`kept the worktree — ${result.reason}`, 5000)
    // The session is already gone; a worktree left behind is untidy, not harmful, and `git
    // worktree list` still shows it. Saying so beats a silent failure.
    if (result.why === 'failed') flash('session deleted, but its worktree could not be removed', 4000)
  }

  // A ghost is a membership with no session behind it: nothing to abort or delete, but the worktree
  // fleetview made for it is reachable only through that membership, so it goes too, or is said to stay.
  const dropGhost = async (row: RosterSession, deletedInGroup?: Set<string>) => {
    const local = isLocalWorktree(row.projectKey) && existsSync(row.projectKey)
    const backend = backendFor(row)
    // Why its run can't be ruled out, which keeps the worktree: a run its CLI never recorded still has
    // that directory under it. attach() is the check: it throws for a live run and starts nothing.
    let unsure = backend.name === backendNameOf(row) ? null : `no ${backendNameOf(row)} backend to say whether it is in use`
    if (local && !unsure) {
      try {
        backend.attach({ id: row.id, directory: row.projectKey })
      } catch (e) {
        unsure = e instanceof Error ? e.message : String(e)
        if (unsure === STILL_WORKING) return flash(`kept "${row.title}" and its worktree: its run is still going`, 5000)
      }
    }
    updateRoster((prev) => withoutMember(prev, row.projectKey, row.id))
    flash(`removed "${row.title}"`)
    if (!local) return
    if (unsure) return flash(`kept the worktree — ${unsure}`, 5000)
    await removeWorktreeFor(row.projectKey, row.id, deletedInGroup)
  }

  // "Ctrl+X on a group header deletes every session in the group (confirmation required)." The
  // confirmation is the same two-press arm the per-session form uses, keyed on the group — one
  // deliberate mechanism rather than a modal for one case and an arm for the other.
  const deleteGroup = async (projectKey: string) => {
    // unfoldedGroups, not groups: the rendered groups are folded/sliced to the screen, so this used
    // to delete (and count) only the visible subset — folded completed rows and browse rows past the
    // cap survived, contradicting "every session in the group".
    const group = unfoldedGroups.find((g) => g.projectKey === projectKey)
    const rows: RosterSession[] = (group?.sessions ?? []).filter((row) => !deleting.has(rowKey(row)))
    if (rows.length === 0) return
    const armKey = `group:${projectKey}`
    // A row that joined the group since the first press (a filter cleared, a run finished) was not in
    // the count the user confirmed, so the press asks again (#377). One that left needs no new answer.
    const counted = stopArm.current?.key === armKey ? stopArm.current.rows : undefined
    const armed = stopArm.current && Date.now() - stopArm.current.at < stopArmMs && rows.every((row) => counted?.has(rowKey(row)))
    if (!armed) {
      stopArm.current = { key: armKey, at: Date.now(), rows: new Set(rows.map(rowKey)) }
      return flash(`^x again to delete ${rows.length} session${rows.length === 1 ? '' : 's'} in ${group?.repoName}`, stopArmMs)
    }
    stopArm.current = null
    setNotice(null)
    for (const row of rows) deleting.add(rowKey(row))
    // Which sessions this call has deleted, so removeWorktreeFor can leave them out of its count.
    const deletedInGroup = new Set<string>()
    const kept: string[] = []
    // Sequential rather than parallel: each one may take its worktree with it, and the safety
    // check reads git state that the previous removal just changed.
    for (const row of rows) {
      // #34: a ghost in the group is just a membership — drop it and move on. Reaching deleteRow
      // with it would fail and flag the whole project offline over a session that is already gone.
      if (row.ghost) {
        await dropGhost(row, deletedInGroup)
        continue
      }
      // A backend that can't delete is skipped rather than throwing into the catch below, which
      // would flag the whole project offline over a session that was never deletable to begin with.
      if (!capabilitiesOf(row).delete && !forgetOnly(row)) {
        flash(`${backendNameOf(row)} can't delete a session`, 4000)
        continue
      }
      const why = await whyKept(row)
      if (why) {
        kept.push(`kept "${row.title}" and its worktree: ${why}`)
        continue
      }
      // Captured before the optimistic removal, and restored verbatim below. Rebuilding a member
      // from (worktree, id) mints a bare one — so a failed delete used to silently unpin the row,
      // forget it was a shell job (which is what drives the 5-minute auto-clean) and lose its
      // dispatch prompt (which the URL filter reads).
      const member = takeMember(row.projectKey, row.id)
      updateRoster((prev) => withoutMember(prev, row.projectKey, row.id))
      try {
        await deleteRow(row)
        store.apply(row.projectKey, { type: 'session.deleted', properties: { info: { id: row.id } } })
        deletedInGroup.add(row.id)
        await removeWorktreeFor(row.projectKey, row.id, deletedInGroup)
      } catch (e) {
        updateRoster((prev) => withMember(prev, row.projectKey, row.id, member))
        if (httpStatus(e) === undefined) setOffline(row.projectKey, true)
        flash('delete failed')
      }
    }
    for (const row of rows) deleting.delete(rowKey(row))
    // Last, so no later row's notice covers it.
    if (kept.length) flash(kept.length === 1 ? kept[0] : `kept ${kept.length} sessions and their worktrees: their runs may still be going`, 5000)
  }

  const stopOrDelete = async (row: RosterSession) => {
    const armKey = rowKey(row)
    if (deleting.has(armKey)) return
    // #34: nothing exists server-side, so there is nothing to abort and nothing to delete: the only
    // thing ^x can mean on a ghost is "drop the membership". It takes effect on the first press
    // rather than arming a confirmation: the two-press gate exists to guard a destructive server
    // call, and there is no server call.
    if (row.ghost) return dropGhost(row)
    const armed = stopArm.current && stopArm.current.key === armKey && stopArm.current.settled !== false && Date.now() - stopArm.current.at < stopArmMs
    if (armed) {
      const left = stopArm.current?.left
      stopArm.current = null
      setNotice(null)
      // A backend that can't delete (claude/copilot) must not reach deleteRow: it would throw, read
      // as a generic "delete failed", and — worst — flag the whole project offline, blanking the
      // opencode rows sharing the directory. The first ^x already stopped the run; that stays.
      if (!capabilitiesOf(row).delete && !forgetOnly(row)) return flash(`${backendNameOf(row)} can't delete a session`, 4000)
      deleting.add(armKey)
      const why = await whyKept(row, left)
      if (why) {
        deleting.delete(armKey)
        return flash(`kept "${row.title}" and its worktree: ${why}`, 5000)
      }
      const member = takeMember(row.projectKey, row.id) // see deleteGroup: the rollback restores this object, not a bare one
      updateRoster((prev) => withoutMember(prev, row.projectKey, row.id))
      try {
        await deleteRow(row)
        store.apply(row.projectKey, { type: 'session.deleted', properties: { info: { id: row.id } } })
        setOffline(row.projectKey, false)
        await removeWorktreeFor(row.projectKey, row.id)
      } catch (e) {
        // restore membership so the row reappears — otherwise a failed delete is visually
        // indistinguishable from a successful one (F2).
        updateRoster((prev) => withMember(prev, row.projectKey, row.id, member))
        if (httpStatus(e) === undefined) setOffline(row.projectKey, true)
        flash('delete failed')
      } finally {
        deleting.delete(armKey)
      }
      return
    }
    const armedAt = Date.now()
    // Where the row is right now, before the abort marks it stopped — stateGroups holds it here
    // until the arm lapses so the confirming press targets a row that hasn't moved (#15).
    stopArm.current = { key: armKey, at: armedAt, held: { group: STATE_GROUPS.find((g) => g.match(row))?.key, updatedAt: row.updatedAt ?? 0 }, settled: false }
    if (armTimer.current) clearTimeout(armTimer.current)
    armTimer.current = setTimeout(rerender, stopArmMs + 50) // just past the window, so the released row repaints
    // The arm is immediate — the two-press window must not wait on the network — but the notice
    // reports the outcome, not the intention. It used to say `stopped "<title>"` before the abort
    // had even been sent, and never corrected itself when the abort threw: a session that is still
    // running reads as stopped, and the user finds out by watching it keep working.
    flash(`stopping "${row.title}"`)
    // What is true once the abort settles. "^x again to delete" is only an offer while the arm is
    // live, so it is repeated only for whatever is left of that window — a notice that outlived the
    // arm would invite a second press that arms again instead of deleting.
    const report = (message: string) => {
      if (stopArm.current?.key === armKey) stopArm.current.settled = true
      const left = stopArmMs - (Date.now() - armedAt)
      return left > 0 ? flash(`${message} · ^x again to delete`, left) : flash(message)
    }
    // A run that may still be going is not one to offer deleting: a second press would forget the
    // row and could take its worktree out from under it. The arm goes, and so does the offer.
    const refuse = (message: string) => {
      if (stopArm.current?.key === armKey) stopArm.current = null
      flash(message, 5000)
    }
    const wasRunning = store.isRunning(row.projectKey, row.id)
    try {
      const backend = backendFor(row)
      const run = isProcessBackend(backend) ? await backend.abort(row.id, row.projectKey) : null
      if (stopArm.current?.key === armKey) stopArm.current.left = run?.left
      const result = run ?? (await backend.abort(row.id, row.projectKey))
      // M14: a process backend answers {aborted:false} when there was nothing of this run left to
      // signal (no pid, a recycled one, already exited). Marking that "stopped" would label a row
      // whose run may still be going — or that finished on its own — with a stop that never happened.
      // A process backend throws when it can't tell, so its answer stands even if the row still reads
      // as running: refusing would leave a row nothing can remove.
      if (isRecord(result) && result.aborted === false) return wasRunning && !run ? refuse(`couldn't stop "${row.title}": no live run found, it may have just finished`) : report('nothing running to stop')
      // M4: a session whose "waiting" came only from the ?-heuristic (idle underneath, no real
      // pending permission/question) won't get a session.status SSE event from this abort —
      // nothing else would ever clear the heuristic, so the row would stay stuck showing waiting.
      store.clearHeuristicWaiting(row.projectKey, row.id)
      // The server reports the aborted session as plain idle, which would render as "completed" —
      // a result the user never got. Remember the stop so the row says so — but only a stop that
      // interrupted a run (#176): a finished row keeps its result.
      if (abortStopped(wasRunning, result)) store.markStopped(row.projectKey, row.id)
      setOffline(row.projectKey, false)
      report(`stopped "${row.title}"`)
    } catch (e) {
      // Only opencode's failure says anything about the server: a claude or copilot signal refused
      // (EPERM) must not blank the opencode rows sharing the directory.
      if (backendNameOf(row) === DEFAULT_BACKEND && httpStatus(e) === undefined) setOffline(row.projectKey, true)
      // A process backend's reason names the process and the way out.
      refuse(`couldn't stop "${row.title}"${isProcessBackend(backendFor(row)) ? `: ${stripControl(e instanceof Error ? e.message : String(e))}` : ''}`)
    }
  }

  return { deleteGroup, stopOrDelete, removeWorktreeFor }
}
