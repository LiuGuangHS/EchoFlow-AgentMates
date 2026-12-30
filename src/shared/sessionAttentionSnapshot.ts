import { z } from 'zod/v4'

const id = z.string().min(1)
const permission = z.object({
  kind: z.enum(['tool', 'question', 'plan_exit']),
  requestId: id,
  requestInstanceId: id.optional(),
  toolName: id,
  toolUseId: id.optional(),
})

const teamPlan = z.object({
  kind: z.literal('team_plan'),
  planId: id,
  incarnationId: id,
  revision: z.number().int().nonnegative(),
})

const activity = z.object({
  id,
  activityState: z.enum(['running', 'waiting', 'failed', 'completed']),
  startedAt: z.number().optional(),
  completedAt: z.number().optional(),
  decisions: z.array(z.union([permission, teamPlan])),
  /** False if even one pending request cannot be attributed safely. */
  complete: z.boolean(),
})

export const sessionAttentionSnapshot = z.object({
  version: z.literal(1),
  scope: z.literal('attention'),
  hostId: id.optional(),
  complete: z.boolean(),
  sessions: z.array(activity),
})

export type AttentionSnapshot = z.infer<typeof sessionAttentionSnapshot>
export type SessionAttention = z.infer<typeof activity>
export type AttentionDecision = SessionAttention['decisions'][number]

// Older hosts ignore the scope parameter and return only their live state.
// A waiting row alone says nothing about the number or type of decisions.
export const sessionAttentionResponse = z.union([
  sessionAttentionSnapshot,
  z.object({
    version: z.undefined().optional(),
    scope: z.undefined().optional(),
    sessions: z.array(z.object({ id, activityState: z.enum(['waiting', 'running']) })),
  }).transform(({ sessions }): AttentionSnapshot => ({
    version: 1,
    scope: 'attention',
    complete: false,
    sessions: sessions.map(row => ({ ...row, complete: false, decisions: [] })),
  })),
])

/** Both the live card and the host index use these public fields, never tool input. */
export function permissionDecision(request: {
  requestId: string
  requestInstanceId?: string
  toolName: string
  toolUseId?: string
}): z.infer<typeof permission> {
  const { requestId, requestInstanceId, toolName, toolUseId } = request
  return {
    kind: toolName === 'AskUserQuestion' ? 'question' : toolName === 'ExitPlanMode' ? 'plan_exit' : 'tool',
    requestId,
    toolName,
    ...(requestInstanceId && { requestInstanceId }),
    ...(toolUseId && { toolUseId }),
  }
}

export function teamPlanDecision(plan: { planId: string; incarnationId: string; revision: number }): z.infer<typeof teamPlan> {
  return { kind: 'team_plan', planId: plan.planId, incarnationId: plan.incarnationId, revision: plan.revision }
}

/** Scoped to one host and session. A runtime request id already includes the turn id. */
export function decisionIdentity(decision: AttentionDecision): string {
  if (decision.kind === 'team_plan') {
    return JSON.stringify([decision.kind, decision.incarnationId, decision.planId, decision.revision])
  }
  return JSON.stringify([decision.kind, decision.requestId, decision.requestInstanceId ?? decision.toolUseId ?? null])
}
