import type { TeamPlanRecord } from './teamPlan.js'

type TeamIdentity = Pick<TeamPlanRecord, 'planId' | 'incarnationId' | 'parentPlanId'>
type Approval = Pick<NonNullable<TeamPlanRecord['approvedSnapshot']>, 'requestId' | 'revision'>
type StopPlan = TeamIdentity & { state: TeamPlanRecord['state']; approvedSnapshot?: Approval }

export type TeamStopTarget = TeamIdentity & { approval?: Approval | null }

export function teamStopTarget(plan: StopPlan | null | undefined): TeamStopTarget | undefined {
  if (!plan || (!plan.parentPlanId && plan.state !== 'launching' && plan.state !== 'running')) return
  const { planId, incarnationId, parentPlanId, approvedSnapshot } = plan
  return {
    planId,
    incarnationId,
    ...(parentPlanId !== undefined && { parentPlanId }),
    approval: approvedSnapshot ? { requestId: approvedSnapshot.requestId, revision: approvedSnapshot.revision } : null,
  }
}
