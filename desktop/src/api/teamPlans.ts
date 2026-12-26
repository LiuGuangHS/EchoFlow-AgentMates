import { api } from '@/api/client'
import type { TeamPlanRecord, TeamPlanMember, TeamPlanTask } from '../../../src/shared/teamPlan'

export type TeamPlanAction = 'approve' | 'return' | 'cancel' | 'retry' | 'end' | 'recover'
export type TeamPlanEdits = { members: TeamPlanMember[]; tasks: TeamPlanTask[] }
export type TeamMemberChoice = {
  id: string
  sessionId: string
  runtime?: TeamPlanMember['runtime']
}
export type TeamRuntimeControl = {
  revision: number
  state: 'running' | 'pausing' | 'paused' | 'resuming' | 'partial'
  members: Array<Required<TeamMemberChoice> & {
    name: string
    state: 'running' | 'idle' | 'stopped' | 'resuming' | 'paused' | 'start_failed' | 'waiting_approval' | 'completed' | 'unknown'
    selectable: boolean
    requestIds: string[]
    startedAt?: number
    finishedAt?: number
  }>
}

function identity(plan: TeamPlanRecord) {
  return {
    sessionId: plan.sessionId,
    planId: plan.planId,
    incarnationId: plan.incarnationId,
    expectedRevision: plan.revision,
  }
}

export const teamPlansApi = {
  get(sessionId: string) {
    return api.get<{ plan: TeamPlanRecord | null; control?: TeamRuntimeControl }>(`/api/teams/session/${encodeURIComponent(sessionId)}/plan`)
  },
  control(plan: TeamPlanRecord, action: 'pause' | 'resume', controlRevision: number, requestId: string, members?: TeamMemberChoice[]) {
    return api.post<{ plan: TeamPlanRecord; control: TeamRuntimeControl }>(`/api/teams/${encodeURIComponent(plan.teamName)}/plan/${action}`, {
      ...identity(plan), controlRevision, requestId,
      ...(members ? { members: members.map(({ id, sessionId, runtime }) => ({
        id, sessionId,
        ...(runtime ? { runtime: {
          providerId: runtime.providerId, modelId: runtime.modelId,
          ...(runtime.effortLevel ? { effortLevel: runtime.effortLevel } : {}),
        } } : {}),
      })) } : {}),
    })
  },
  save(plan: TeamPlanRecord, edits: TeamPlanEdits) {
    return api.patch<{ plan: TeamPlanRecord }>(`/api/teams/${encodeURIComponent(plan.teamName)}/plan`, {
      ...identity(plan),
      members: edits.members.flatMap(({ id, agentType, runtime }) => {
        const previous = plan.members.find(member => member.id === id)
        const changedAgent = previous?.agentType !== agentType
        const changedRuntime = JSON.stringify(previous?.runtime) !== JSON.stringify(runtime)
        return changedAgent || changedRuntime ? [{ id, ...(changedAgent ? { agentType } : {}), ...(changedRuntime ? { runtime } : {}) }] : []
      }),
      tasks: edits.tasks.filter(task => plan.tasks.find(previous => previous.id === task.id)?.ownerId !== task.ownerId)
        .map(({ id, ownerId }) => ({ id, ownerId })),
    })
  },
  act(plan: TeamPlanRecord, action: TeamPlanAction, requestId: string, feedback?: string) {
    const target = identity(plan)
    if (action === 'end' && plan.pendingEnd !== undefined) {
      const pending = plan.pendingEnd as Record<string, unknown> | null
      if (pending?.version !== 1 || pending.planId !== plan.planId || pending.incarnationId !== plan.incarnationId ||
          pending.sessionId !== plan.sessionId || pending.expectedRevision !== plan.revision - 1 ||
          typeof pending.requestId !== 'string' || !pending.requestId.trim() || pending.requestId.trim().length > 256 ||
          (pending.feedback !== undefined && typeof pending.feedback !== 'string')) {
        throw new Error('Invalid team cleanup request')
      }
      requestId = pending.requestId.trim()
      target.expectedRevision = plan.revision - 1
      feedback = pending.feedback as string | undefined
    }
    return api.post<{ plan: TeamPlanRecord; control?: TeamRuntimeControl }>(`/api/teams/${encodeURIComponent(plan.teamName)}/plan/${action}`, {
      ...target, requestId, ...(feedback !== undefined ? { feedback } : {}),
    })
  },
}
