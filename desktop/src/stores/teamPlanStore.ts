import { create } from 'zustand'
import { ApiError } from '../api/client'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { t } from '../i18n'
import { getPhoneWorkspace } from '../lib/phoneWorkspace'
import { isTeamPlanActive } from '@/lib/teamRunning'
import { teamPlansApi, type TeamMemberChoice, type TeamPlanAction, type TeamPlanEdits, type TeamRuntimeControl } from '@/api/teamPlans'
import { isPhoneWorkspaceRoute } from '../../../src/shared/phoneWorkspace'
import type { TeamPlanIdentity, TeamPlanRecord } from '../../../src/shared/teamPlan'
import type { TeamWorkbenchSnapshot } from '../types/team'
import { useTeamStore } from './teamStore'

export type TeamPlanDraft = TeamPlanEdits & { planId: string; revision: number; dirty: boolean; baseline: TeamPlanEdits }
export type TeamPlanEntry = {
  plan: TeamPlanRecord | null
  control?: TeamRuntimeControl
  controlFrame?: WeakRef<TeamWorkbenchSnapshot>
  draft?: TeamPlanDraft
  loading: boolean
  busy: boolean
  error: string | null
  readFailed?: boolean
  conflict: boolean
}
const EMPTY: TeamPlanEntry = { plan: null, loading: false, busy: false, error: null, conflict: false }
const reads = new Map<string, Promise<void>>()
const epochs = new Map<string, number>()
const actionRequests = new Map<string, string>()
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/** Public connections allow plan review and end, but no runtime control. */
export function canControlTeamPlan(teamName: string, action: 'pause' | 'resume' | 'recover') {
  const workspace = getPhoneWorkspace()
  if (!workspace) return true
  return !workspace.remote && isPhoneWorkspaceRoute(
    'POST', `/api/teams/${encodeURIComponent(teamName)}/plan/${action}`, !!workspace.projectRoot,
  )
}

export function pendingCancellation(plan: TeamPlanRecord | null | undefined) {
  if (plan?.state !== 'cancelled' || plan.revision < 2) return
  const receipt = plan.requestHistory?.at(-1)
  if (receipt?.operation === 'cancel' && receipt.state === 'cancelled' &&
      receipt.revision === plan.revision && receipt.cleanupStage) return receipt
}

function draftFor(plan: TeamPlanRecord | null): TeamPlanDraft | undefined {
  if (!plan || isTeamPlanActive(plan)) return undefined
  return { planId: plan.planId, revision: plan.revision, members: clone(plan.members), tasks: clone(plan.tasks), baseline: { members: clone(plan.members), tasks: clone(plan.tasks) }, dirty: false }
}

// A roster refresh may replace the frame without changing its version or
// timestamp. Capture its identity at dispatch without retaining the log.
function currentFrame(id: string) {
  const timeline = useTeamStore.getState().workbenchesBySession[id]
  if (!timeline || timeline.error || timeline.disconnected || (timeline.source && timeline.source !== 'live')) return
  const frame = timeline.snapshots.at(-1)
  if (frame && !frame.native && !frame.deletedAt) return new WeakRef(frame)
}

function reconcile(
  entry: TeamPlanEntry,
  plan: TeamPlanRecord | null,
  control: TeamRuntimeControl | undefined,
  controlFrame: TeamPlanEntry['controlFrame'],
): TeamPlanEntry {
  const active = isTeamPlanActive(plan)
  const cleaning = !!pendingCancellation(plan) || plan?.pendingEnd !== undefined
  const draft = active || cleaning ? undefined : entry.draft
  const changed = !!draft && (!plan || plan.planId !== draft.planId || plan.revision !== draft.revision)
  const replaced = entry.plan?.planId !== plan?.planId || entry.plan?.incarnationId !== plan?.incarnationId
  const clearError = entry.readFailed || replaced || (entry.draft && active) || (plan?.state === 'cancelled' && !cleaning)
  return {
    ...entry, plan, control, controlFrame: control && controlFrame, loading: false, readFailed: false,
    draft: changed && !draft.dirty ? draftFor(plan) : draft,
    error: clearError ? null : entry.error,
    conflict: changed && !!draft?.dirty,
  }
}

type TeamPlanState = {
  bySession: Record<string, TeamPlanEntry>
  reviewTarget?: TeamPlanIdentity
  refresh: (sessionId: string) => Promise<void>
  beginEdit: (sessionId: string) => void
  edit: (sessionId: string, edits: Partial<TeamPlanEdits>) => void
  discard: (sessionId: string) => void
  reapply: (sessionId: string) => void
  save: (sessionId: string) => Promise<boolean>
  act: (sessionId: string, action: TeamPlanAction, feedback?: string) => Promise<boolean>
  control: (sessionId: string, action: 'pause' | 'resume', members?: TeamMemberChoice[]) => Promise<boolean>
}

export const interruptedTeamNameOf = (sessionId: string | null | undefined) => (state: TeamPlanState): string | undefined => {
  const plan = sessionId ? state.bySession[sessionId]?.plan : null
  return plan?.state === 'interrupted' ? plan.teamName : undefined
}

export const useTeamPlanStore = create<TeamPlanState>((set, get) => {
  const update = (id: string, fn: (entry: TeamPlanEntry) => TeamPlanEntry) => set(state => ({
    bySession: { ...state.bySession, [id]: fn(state.bySession[id] ?? EMPTY) },
  }))
  const fail = async (id: string, error: unknown, refreshPlan = false) => {
    const owner = connectionSignal()
    update(id, entry => ({
      ...entry, busy: false, loading: false, readFailed: false,
      error: error instanceof Error ? error.message : String(error),
    }))
    if (refreshPlan || (error instanceof ApiError && error.status === 409)) {
      await reads.get(id)
      if (!owner.aborted) await get().refresh(id)
    }
  }
  return {
    bySession: {},
    refresh: (id) => {
      const pending = reads.get(id)
      if (pending) return pending
      if (get().bySession[id]?.busy) return Promise.resolve()
      const owner = connectionSignal()
      const epoch = epochs.get(id) ?? 0
      const frame = currentFrame(id)
      update(id, entry => ({ ...entry, loading: true }))
      const request = (async () => {
        try {
          const { plan, control } = await teamPlansApi.get(id)
          if (owner.aborted || epoch !== (epochs.get(id) ?? 0)) return
          update(id, entry => reconcile(entry, plan, control, frame))
        } catch (error) {
          if (owner.aborted || epoch !== (epochs.get(id) ?? 0)) return
          update(id, entry => entry.error && !entry.readFailed
            ? { ...entry, loading: false }
            : { ...entry, loading: false, readFailed: true, error: error instanceof Error ? error.message : String(error) })
        } finally {
          if (!owner.aborted) reads.delete(id)
        }
      })()
      reads.set(id, request)
      return request
    },
    beginEdit: id => update(id, entry => ({ ...entry, draft: entry.draft ?? draftFor(entry.plan) })),
    edit: (id, edits) => update(id, entry => entry.draft
      ? { ...entry, draft: { ...entry.draft, ...clone(edits), dirty: true }, error: null }
      : entry),
    discard: id => update(id, entry => ({ ...entry, draft: draftFor(entry.plan), conflict: false, error: null })),
    reapply: id => update(id, entry => {
      if (!entry.plan || !entry.draft || entry.plan.planId !== entry.draft.planId) return entry
      const latest = draftFor(entry.plan)
      if (!latest) return entry
      const previous = entry.draft
      return {
        ...entry, conflict: false, error: null,
        draft: {
          ...latest, dirty: true,
          members: entry.plan.members.map(member => {
            const old = previous.members.find(row => row.id === member.id)
            const baseline = previous.baseline.members.find(row => row.id === member.id)
            if (!old || !baseline) return member
            return {
              ...member,
              ...(old.agentType !== baseline.agentType ? { agentType: old.agentType } : {}),
              ...(JSON.stringify(old.runtime) !== JSON.stringify(baseline.runtime) ? { runtime: old.runtime } : {}),
            }
          }),
          tasks: entry.plan.tasks.map(task => {
            const old = previous.tasks.find(row => row.id === task.id)
            const baseline = previous.baseline.tasks.find(row => row.id === task.id)
            return old && baseline && old.ownerId !== baseline.ownerId ? { ...task, ownerId: old.ownerId } : task
          }),
        },
      }
    }),
    save: async id => {
      const entry = get().bySession[id]
      if (!entry?.plan || isTeamPlanActive(entry.plan) || !entry.draft || entry.busy || entry.conflict) return false
      if (!entry.draft.dirty) return true
      const owner = connectionSignal()
      epochs.set(id, (epochs.get(id) ?? 0) + 1)
      update(id, current => ({ ...current, busy: true, error: null }))
      try {
        const { plan } = await teamPlansApi.save(entry.plan, { members: entry.draft.members, tasks: entry.draft.tasks })
        if (owner.aborted) return false
        // Polls started during this mutation may still carry the previous revision.
        epochs.set(id, (epochs.get(id) ?? 0) + 1)
        update(id, current => ({ ...current, plan, draft: draftFor(plan), conflict: false, busy: false, loading: false }))
        return true
      } catch (error) {
        if (owner.aborted) return false
        await fail(id, error)
        return false
      }
    },
    control: async (id, action, members) => {
      const entry = get().bySession[id]
      if (!entry?.control || entry.plan?.state !== 'running' || entry.busy) return false
      if (!canControlTeamPlan(entry.plan.teamName, action)) return false
      const owner = connectionSignal()
      const { plan, control } = entry
      const selection = members && clone(members)
      if (action === 'pause' ? !!selection : !selection?.length) return false
      if (selection && (new Set(selection.map(member => member.sessionId)).size !== selection.length ||
        selection.some(member => !control.members.some(row => row.selectable && row.id === member.id && row.sessionId === member.sessionId)))) return false
      const key = JSON.stringify([id, plan.incarnationId, plan.planId, plan.revision, control.revision, action, selection])
      const requestId = actionRequests.get(key) ?? crypto.randomUUID()
      actionRequests.set(key, requestId)
      const epoch = (epochs.get(id) ?? 0) + 1
      epochs.set(id, epoch)
      const frame = currentFrame(id)
      update(id, current => ({ ...current, busy: true, loading: false, error: null,
        control: { ...control, state: action === 'pause' ? 'pausing' : 'resuming' },
      }))
      try {
        const result = await teamPlansApi.control(plan, action, control.revision, requestId, selection)
        if (owner.aborted) return false
        actionRequests.delete(key)
        if (epochs.get(id) !== epoch || get().bySession[id]?.plan?.planId !== plan.planId) return false
        epochs.set(id, epoch + 1)
        update(id, current => ({ ...reconcile(current, result.plan, result.control, frame), busy: false }))
        return true
      } catch (error) {
        if (owner.aborted || epochs.get(id) !== epoch || get().bySession[id]?.plan?.planId !== plan.planId) return false
        epochs.set(id, epoch + 1)
        update(id, current => ({ ...current, control, loading: false }))
        await fail(id, error)
        return false
      }
    },
    act: async (id, action, feedback) => {
      const owner = connectionSignal()
      let entry = get().bySession[id]
      if (!entry?.plan || isTeamPlanActive(entry.plan) || entry.busy || entry.conflict) return false
      const phoneRecovery = action === 'recover' && !!getPhoneWorkspace()
      if (phoneRecovery && (entry.plan.state !== 'interrupted' || entry.plan.sessionId !== id ||
          feedback !== undefined || !canControlTeamPlan(entry.plan.teamName, 'recover'))) return false
      if ((action === 'approve' || action === 'retry') && entry.draft?.dirty) {
        if (!await get().save(id) || owner.aborted) return false
        entry = get().bySession[id]
      }
      if (!entry?.plan) return false
      const cleanup = pendingCancellation(entry.plan)
      if (entry.plan.state === 'cancelled' && (action !== 'cancel' || cleanup?.cleanupStage !== 'pending')) return false
      if (entry.plan.pendingEnd !== undefined && (action !== 'end' || entry.plan.state !== 'interrupted')) return false
      // The cancellation receipt records the resulting revision, not the revision sent.
      const plan = cleanup ? { ...entry.plan, revision: entry.plan.revision - 1 } : entry.plan
      if (cleanup) feedback = plan.feedback
      const key = JSON.stringify([id, plan.incarnationId, plan.planId, plan.revision, action, feedback])
      const requestId = cleanup?.requestId ?? actionRequests.get(key) ?? crypto.randomUUID()
      actionRequests.set(key, requestId)
      epochs.set(id, (epochs.get(id) ?? 0) + 1)
      const frame = currentFrame(id)
      update(id, current => ({ ...current, busy: true, error: null }))
      try {
        const { plan: next, control } = await teamPlansApi.act(plan, action, requestId, feedback)
        if (owner.aborted) return false
        // Recovery advances the plan once and leaves the roster paused. Keep
        // the original request ID until the host confirms that transition.
        if (phoneRecovery && (next?.sessionId !== id || next.teamName !== plan.teamName ||
            next.planId !== plan.planId || next.incarnationId !== plan.incarnationId ||
            next.revision !== plan.revision + 1 || next.state !== 'running' || control?.state !== 'paused')) {
          throw new Error(t('agentTeams.read.failed'))
        }
        actionRequests.delete(key)
        if (get().bySession[id]?.plan !== entry.plan) return false
        epochs.set(id, (epochs.get(id) ?? 0) + 1)
        update(id, current => ({
          ...current, plan: next, control, controlFrame: control && frame,
          draft: draftFor(next), busy: false, loading: false, readFailed: false, conflict: false,
        }))
        return true
      } catch (error) {
        if (owner.aborted || get().bySession[id]?.plan !== entry.plan) return false
        await fail(id, error, action === 'end' || action === 'cancel')
        return false
      }
    },
  }
})

// A new connection may reuse session IDs, revisions and even the server URL.
subscribeConnection(() => {
  reads.clear()
  epochs.clear()
  actionRequests.clear()
  useTeamPlanStore.setState({ bySession: {}, reviewTarget: undefined })
})
