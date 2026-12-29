import { sessionService } from './sessionService.js'
import { z } from 'zod/v4'
import { teamPlanRuntimeSchema, type TeamPlanAction, type TeamPlanIdentity, type TeamPlanRecord } from '../../shared/teamPlan.js'
import { approveTeamPlan, findTeamPlanForSession, mutateTeamPlan, mutateTeamPlanWithReceipt, readTeamPlan, replaceTeamPlan, startIfTeamPlanPending, TeamPlanError, updateTeamPlanCleanup, verifyPendingEndReceipt, withTeamPlanCleanupLock } from '../../utils/swarm/teamPlanStore.js'
import { resolvePresetProviderRuntime } from '../../utils/swarm/teamPlanPresetRuntime.js'

const identitySchema = z.object({
  sessionId: z.string().min(1), planId: z.string().min(1), incarnationId: z.string().min(1), expectedRevision: z.number().int().positive(),
})
export const teamPlanActionSchema = identitySchema.extend({ requestId: z.string().trim().min(1).max(256), feedback: z.string().optional() })
export const teamRecoverySchema = identitySchema.extend({ requestId: z.string().trim().min(1).max(256) }).strict()
const pendingEndSchema = teamPlanActionSchema.extend({ version: z.literal(1) }).strict()
export const teamRuntimeActionSchema = identitySchema.extend({
  requestId: z.string().trim().min(1).max(256),
  controlRevision: z.number().int().nonnegative(),
  members: z.array(z.object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    runtime: teamPlanRuntimeSchema.strict().optional(),
  }).strict()).min(1).optional(),
}).strict()
export type TeamRuntimeAction = z.infer<typeof teamRuntimeActionSchema>
export const teamPlanPatchRequestSchema = identitySchema.extend({
  members: z.array(z.object({ id: z.string().min(1), agentType: z.string().min(1).optional(), runtime: teamPlanRuntimeSchema.optional() }).strict()).optional(),
  tasks: z.array(z.object({ id: z.string().min(1), ownerId: z.string().min(1) }).strict()).optional(),
}).strict()

export type TeamPlanRuntimeAdapter = {
  validate(plan: TeamPlanRecord): Promise<TeamPlanRecord>
  launch(plan: TeamPlanRecord): Promise<{ memberIds: Record<string, string> }>
  stop(planId: string, plan?: TeamPlanRecord): Promise<void>
  isRunning?(planId: string): boolean | Promise<boolean>
  /** Re-own an approved team whose owner was lost; its members restart on demand. */
  rehydrate?(plan: TeamPlanRecord): Promise<boolean>
  /** End the plan's team for good; with `unlessStarted`, only one no member joined. */
  end?(plan: TeamPlanRecord, options?: { unlessStarted?: boolean }): Promise<boolean>
  /** Take back a launch whose owner was lost, if it had not started any member. */
  reclaimUnstarted?(plan: TeamPlanRecord): Promise<boolean>
  notifyLeader?(plan: TeamPlanRecord, kind: TeamPlanLeaderNotice): Promise<void>
}
/** What the lead is told: `removed` is a cancel that also removed a team no member joined. */
export type TeamPlanLeaderNotice = 'approved' | 'returned' | 'cancelled' | 'removed' | 'ended'
type StartIfPending = (start: () => Promise<void>) => Promise<void>
const defaultRuntime: TeamPlanRuntimeAdapter = {
  isRunning: async id => (await import('./teamPlanRuntime.js')).isTeamPlanRuntimeActive(id),
  rehydrate: async plan => (await import('./teamPlanRuntime.js')).rehydrateTeamPlanRuntimesForSession(plan.sessionId),
  validate: async plan => (await import('./teamPlanRuntime.js')).validateTeamPlanRuntime(plan),
  launch: async plan => (await import('./teamPlanRuntime.js')).launchTeamPlanRuntime(plan),
  end: async (plan, options) => (await import('./teamPlanRuntime.js')).endTeamOfPlan(plan, options),
  reclaimUnstarted: async plan => (await import('./teamPlanRuntime.js')).reclaimUnstartedLaunch(plan),
  notifyLeader: async (plan, kind) => { await (await import('./teamPlanRuntime.js')).notifyTeamPlanLeader(plan, kind) },
  stop: async (id, plan) => { await (await import('./teamPlanRuntime.js')).stopTeamPlanRuntime(id, plan) },
}

/** Only trusted HTTP/UI actions call approve; model tools import the draft store only. */
export class TeamPlanService {
  private endings = new Set<string>()
  private launches = new Map<string, Promise<void>>()
  /** A concurrent replay can finish before the committing caller registers its launch. */
  private approving = new Map<string, number>()
  constructor(private runtime: TeamPlanRuntimeAdapter = defaultRuntime) {}
  hasActiveOperations(): boolean { return this.approving.size > 0 || this.launches.size > 0 || this.endings.size > 0 }
  async getForSession(sessionId: string): Promise<TeamPlanRecord | null> {
    const plan = await findTeamPlanForSession(sessionId)
    // A server restart lost ownership of an unfinished launch. Never silently replay it.
    if (plan?.state === 'launching' && !this.launches.has(plan.planId) && !this.approving.has(plan.planId)) {
      // One that had started no member failed like any launch: the user can
      // approve it again. Otherwise work may have started.
      if (await this.runtime.reclaimUnstarted?.(plan)) {
        return mutateTeamPlan(plan.teamName, { ...plan, expectedRevision: plan.revision }, current => ({ ...current, state: 'launch_failed', launch: { ...current.launch, status: 'failed', error: 'Team startup stopped before any member started, because the app or its server stopped. Review the plan to start it again.' } }))
      }
      return mutateTeamPlan(plan.teamName, { ...plan, expectedRevision: plan.revision }, current => ({ ...current, state: 'interrupted', launch: { ...current.launch, status: 'failed', error: 'Launch ownership was lost. Work may have started and will not be replayed.' } }))
    }
    if (plan?.state === 'running' && this.runtime.isRunning && !await this.runtime.isRunning(plan.planId)) {
      // A server or app restart lost the in-memory owner, not the team: members
      // keep their transcripts and resume when messaged.
      if (this.runtime.rehydrate && await this.runtime.rehydrate(plan) && await this.runtime.isRunning(plan.planId)) return plan
      return mutateTeamPlan(plan.teamName, { ...plan, expectedRevision: plan.revision }, current => ({ ...current, state: 'interrupted', launch: { ...current.launch, status: 'failed', error: 'The worker runtime was interrupted. Started work will not be replayed.' } }))
    }
    return plan
  }
  async update(teamName: string, identity: TeamPlanIdentity, patch: { members?: Array<{ id: string; agentType?: string; runtime?: TeamPlanRecord['leaderRuntime'] }>; tasks?: Array<{ id: string; ownerId: string }> }): Promise<TeamPlanRecord> {
    const current = await readTeamPlan(teamName)
    if (!current) throw new TeamPlanError('Plan not found', 404)
    if ((await sessionService.getSessionLaunchInfo(current.sessionId))?.agentProfile === 'lean') throw new TeamPlanError('Agent teams are unavailable in lean sessions', 400)
    for (const member of patch.members ?? []) if (!current.members.some(item => item.id === member.id)) throw new TeamPlanError('Unknown member', 400)
    for (const task of patch.tasks ?? []) if (!current.tasks.some(item => item.id === task.id)) throw new TeamPlanError('Unknown task', 400)
    const members = current.members.map(member => {
      const edit = patch.members?.find(item => item.id === member.id)
      if (!edit) return member
      const agentType = edit.agentType ?? member.agentType
      const snapshot = current.agentCatalog?.[agentType]
      if (!snapshot) throw new TeamPlanError('Agent preset is unavailable', 400)
      const presetChanged = agentType !== member.agentType
      const inheritedModel = member.runtime.providerId === current.leaderRuntime.providerId
        ? current.leaderRuntime.modelId : member.runtime.modelId
      const presetModel = snapshot.model && snapshot.model !== 'inherit' ? snapshot.model : inheritedModel
      const suggestedRuntime = resolvePresetProviderRuntime(snapshot)
        ?? { providerId: member.runtime.providerId, modelId: presetModel, ...(snapshot.effortLevel ? { effortLevel: snapshot.effortLevel } : {}) }
      return { ...member, agentType, agentSnapshot: structuredClone(snapshot),
        ...(presetChanged ? { suggestedRuntime } : {}),
        ...(presetChanged && !edit.runtime && member.runtimeSource !== 'human' ? { runtime: suggestedRuntime } : {}),
        ...(edit.runtime ? { runtime: edit.runtime, runtimeSource: 'human' } : {}),
      }
    })
    const tasks = current.tasks.map(task => ({ ...task, ...patch.tasks?.find(item => item.id === task.id) }))
    return replaceTeamPlan(teamName, identity, { members, tasks }, { preserveReview: true })
  }
  private start(plan: TeamPlanRecord): void {
    const sameLaunch = (current: TeamPlanRecord | null): current is TeamPlanRecord =>
      current?.planId === plan.planId && current.incarnationId === plan.incarnationId &&
      current.sessionId === plan.sessionId && current.state === 'launching' &&
      current.revision === plan.revision && current.approvedSnapshot?.requestId === plan.approvedSnapshot?.requestId
    let launched = false
    const operation = this.runtime.launch(plan).then(async result => {
      launched = true
      const current = await readTeamPlan(plan.teamName)
      if (!sameLaunch(current)) return
      await mutateTeamPlan(plan.teamName, { ...current, expectedRevision: current.revision }, item => ({ ...item, state: 'running', launch: { ...item.launch, status: 'running', memberIds: result.memberIds } }))
    }).catch(async error => {
      let started = launched || error?.executionStarted === true
      try {
        await this.runtime.stop(plan.planId, plan)
      } catch (stopError) {
        // An unconfirmed exit must not open another approval for the same work.
        started = true
        error = stopError
      }
      const current = await readTeamPlan(plan.teamName)
      if (!sameLaunch(current)) return
      await mutateTeamPlan(plan.teamName, { ...current, expectedRevision: current.revision }, item => ({
        ...item, state: started ? 'interrupted' : 'launch_failed',
        launch: { ...item.launch, status: 'failed', error: error instanceof Error ? error.message : String(error) },
      }))
    }).finally(() => {
      if (this.launches.get(plan.planId) === operation) this.launches.delete(plan.planId)
    })
    this.launches.set(plan.planId, operation)
    void operation.catch(() => {})
  }
  async control(teamName: string, kind: 'pause' | 'resume', action: TeamRuntimeAction) {
    if ((kind === 'resume') !== !!action.members) throw new TeamPlanError('Select members only when continuing a team', 400)
    const runtime = await import('./teamPlanRuntime.js')
    return runtime.controlTeamRuntime(teamName, kind, action)
  }
  async approve(teamName: string, action: TeamPlanAction, options: {
    startLeader?: (sessionId: string, startIfPending: StartIfPending) => Promise<void>
  } = {}): Promise<TeamPlanRecord> {
    const parsedAction = teamPlanActionSchema.safeParse(action)
    if (!parsedAction.success) throw new TeamPlanError('Invalid team plan action', 400)
    const normalizedAction = parsedAction.data
    const current = await readTeamPlan(teamName)
    if (!current) throw new TeamPlanError('Plan not found', 404)
    if ((await sessionService.getSessionLaunchInfo(current.sessionId))?.agentProfile === 'lean') throw new TeamPlanError('Agent teams are unavailable in lean sessions', 400)
    // Idempotent replay still goes through store identity/incarnation checks.
    let validated = current
    if (current.approvedSnapshot?.requestId !== normalizedAction.requestId) {
      if (current.planId !== normalizedAction.planId || current.sessionId !== normalizedAction.sessionId || current.incarnationId !== normalizedAction.incarnationId || current.revision !== normalizedAction.expectedRevision) throw new TeamPlanError('Plan changed; refresh before continuing')
      try { validated = await this.runtime.validate(current) }
      catch (error) { throw new TeamPlanError(error instanceof Error ? error.message : 'Team configuration is unavailable', 400) }
      // A cold lead needs reconnecting before commit. Either validation or
      // preparing the CLI can outlive the review that authorized the start.
      const { startLeader } = options
      if (current.state === 'review_pending' && startLeader) {
        const startIfPending = (start: () => Promise<void>) =>
          startIfTeamPlanPending(teamName, normalizedAction, validated, start)
        try {
          await startIfPending(() => startLeader(current.sessionId, startIfPending))
        } catch (error) {
          if (error instanceof TeamPlanError) throw error
          throw new TeamPlanError(`Team leader could not start: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    // The approval commits `launching` before this call can register the
    // launch; a plan read in between must not take it for an orphaned launch.
    this.approving.set(current.planId, (this.approving.get(current.planId) ?? 0) + 1)
    try {
      const result = await approveTeamPlan(teamName, normalizedAction, normalizedAction.requestId, validated)
      if (result.committed) this.start(result.plan)
      return result.plan
    } finally {
      const remaining = this.approving.get(current.planId)! - 1
      if (remaining) this.approving.set(current.planId, remaining)
      else this.approving.delete(current.planId)
    }
  }
  private async endInterrupted(teamName: string, input: TeamPlanAction): Promise<TeamPlanRecord> {
    const parsed = teamPlanActionSchema.safeParse(input)
    if (!parsed.success) throw new TeamPlanError('Invalid team plan action', 400)
    const action = parsed.data
    if (this.endings.has(action.incarnationId)) throw new TeamPlanError('Team cleanup is already in progress')
    this.endings.add(action.incarnationId)
    try {
      const result = await withTeamPlanCleanupLock(teamName, () => this.finishEnd(teamName, action))
      return result.notify ? this.notifyLeader(result.plan, 'ended') : result.plan
    } finally {
      this.endings.delete(action.incarnationId)
    }
  }

  private async finishEnd(teamName: string, action: TeamPlanAction) {
    let plan = await readTeamPlan(teamName)
    if (!plan || plan.teamName !== teamName || plan.sessionId !== action.sessionId ||
        plan.planId !== action.planId || plan.incarnationId !== action.incarnationId) {
      throw new TeamPlanError('Team identity changed')
    }
    const replay = plan.state === 'cancelled' && plan.pendingEnd === undefined &&
      plan.requestHistory?.some(item => item.requestId === action.requestId && item.operation === 'end')
    if (plan.state !== 'interrupted' && !replay) throw new TeamPlanError('Only an interrupted team can be ended')
    if (plan.approvedSnapshot?.requestId.trim() === action.requestId) {
      throw new TeamPlanError('Team cleanup conflicts with an earlier approval')
    }
    if (plan.pendingEnd !== undefined) {
      const pending = pendingEndSchema.safeParse(plan.pendingEnd).data
      if (!pending || pending.sessionId !== action.sessionId || pending.planId !== action.planId ||
          pending.incarnationId !== action.incarnationId || pending.requestId !== action.requestId ||
          pending.expectedRevision !== action.expectedRevision || plan.revision !== action.expectedRevision + 1 ||
          pending.feedback !== action.feedback) throw new TeamPlanError('Team cleanup conflicts with the pending request')
      verifyPendingEndReceipt(plan, action)
    } else {
      const result = await mutateTeamPlanWithReceipt(teamName, action, current => {
        if (replay || current.state !== 'interrupted' || current.pendingEnd !== undefined ||
            current.requestHistory?.some(item => item.operation === 'end')) {
          throw new TeamPlanError('Team cleanup state changed')
        }
        return { ...current, pendingEnd: { ...action, version: 1 } }
      }, { operation: 'end', requestId: action.requestId, feedback: action.feedback })
      if (!result.committed) {
        if (replay && result.plan.state === 'cancelled') return { plan: result.plan, notify: false }
        throw new TeamPlanError('Team cleanup request already recorded')
      }
      plan = result.plan
    }
    if (!await this.runtime.end?.(plan)) throw new TeamPlanError('Team cleanup was not confirmed')
    const cancelled = await updateTeamPlanCleanup(plan, action.requestId, 'removed')
    return { plan: cancelled, notify: true }
  }

  /**
   * `cancel` ends a team no member joined (a plan under review, or a launch that
   * failed before any member started) together with its plan; `end` ends an
   * interrupted team whose members did start. Either leaves nothing behind that
   * would still read as a team in progress.
   */
  async action(teamName: string, kind: 'return' | 'cancel' | 'retry' | 'end', action: TeamPlanAction): Promise<TeamPlanRecord> {
    if (kind === 'end') return this.endInterrupted(teamName, action)
    const request = { requestId: action.requestId, operation: kind, feedback: action.feedback }
    if (kind === 'retry') {
      const result = await mutateTeamPlanWithReceipt(teamName, action, current => {
        if (current.state !== 'launch_failed') throw new TeamPlanError('Only failed launches can retry')
        return { ...current, state: 'review_pending', approvedSnapshot: undefined, launch: undefined }
      }, request)
      return result.plan
    }
    if (kind === 'return') {
      const result = await mutateTeamPlanWithReceipt(teamName, action, current => {
        if (current.state !== 'draft' && current.state !== 'review_pending') throw new TeamPlanError('Only a pending plan can return to planning')
        return { ...current, state: 'draft', feedback: action.feedback }
      }, request)
      return result.committed ? this.notifyLeader(result.plan, 'returned') : result.plan
    }
    const { plan, notice } = await withTeamPlanCleanupLock(teamName, () => this.cancel(teamName, action))
    return notice ? this.notifyLeader(plan, notice) : plan
  }

  private async cancel(teamName: string, action: TeamPlanAction): Promise<{
    plan: TeamPlanRecord
    notice?: TeamPlanLeaderNotice
  }> {
    const result = await mutateTeamPlanWithReceipt(teamName, action, current => {
      if (current.state === 'cancelled') throw new TeamPlanError('Team plan already cancelled')
      if (current.state === 'running') throw new TeamPlanError('Use the running team stop control')
      if (current.pendingEnd !== undefined) throw new TeamPlanError('Team cleanup is pending')
      return { ...current, state: 'cancelled', feedback: action.feedback }
    }, { requestId: action.requestId, operation: 'cancel', feedback: action.feedback, cleanupStage: 'stopping' })
    let plan = result.plan
    const receipt = plan.requestHistory?.find(item => item.requestId === action.requestId.trim())
    // Old receipts and completed actions carry no permission to replay effects.
    if (receipt?.cleanupStage === undefined) return { plan }
    if (plan.state !== 'cancelled' || receipt.revision !== plan.revision) throw new TeamPlanError('Team changed during cleanup')
    if (result.committed) {
      await this.runtime.stop(plan.planId, plan)
      plan = await updateTeamPlanCleanup(plan, action.requestId, 'pending')
    } else if (receipt.cleanupStage !== 'pending' || !this.runtime.end) {
      throw new TeamPlanError('Team stop or cleanup could not be confirmed')
    }
    const removed = await this.runtime.end?.(plan, { unlessStarted: true })
    // Complete the receipt before sending a notification whose delivery may be ambiguous.
    plan = await updateTeamPlanCleanup(plan, action.requestId, removed ? 'removed' : 'done')
    return { plan, notice: removed ? 'removed' : 'cancelled' }
  }

  private async notifyLeader(plan: TeamPlanRecord, notice: TeamPlanLeaderNotice): Promise<TeamPlanRecord> {
    try {
      await this.runtime.notifyLeader?.(plan, notice)
    } catch (error) {
      // The control transition already committed. Preserve the delivery failure
      // on the durable draft instead of inviting a duplicate control action; a
      // removed team has no record left to keep it on.
      const controlDeliveryError = error instanceof Error ? error.message : String(error)
      if (notice === 'removed' || notice === 'ended') return { ...plan, controlDeliveryError }
      return mutateTeamPlan(plan.teamName, { ...plan, expectedRevision: plan.revision }, current => ({ ...current, controlDeliveryError }))
    }
    return plan
  }
}
export const teamPlanService = new TeamPlanService()
