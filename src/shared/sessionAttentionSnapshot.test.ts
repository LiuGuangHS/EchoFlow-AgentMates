import { expect, test } from 'bun:test'
import { decisionIdentity, permissionDecision, sessionAttentionResponse, teamPlanDecision } from './sessionAttentionSnapshot.js'

test('only public decision fields survive projection and distinct instances stay distinct', () => {
  const original = { requestId: 'r', requestInstanceId: 'first', toolName: 'ExitPlanMode', input: { secret: 'private' } }
  const item = permissionDecision(original)
  expect(item).toEqual({ kind: 'plan_exit', requestId: 'r', requestInstanceId: 'first', toolName: 'ExitPlanMode' })
  expect(decisionIdentity(item)).not.toBe(decisionIdentity({ ...item, requestInstanceId: 'second' }))
  const review = teamPlanDecision({ planId: 'p', incarnationId: 'a', revision: 1 })
  expect(decisionIdentity(review)).not.toBe(decisionIdentity({ ...review, incarnationId: 'b' }))
  expect(decisionIdentity(review)).not.toBe(decisionIdentity({ ...review, revision: 2 }))
})

test('old live-status has no exact counts and unsupported snapshots cannot masquerade as legacy', () => {
  const legacy = { sessions: [{ id: '1', activityState: 'waiting' }] }
  expect(sessionAttentionResponse.parse(legacy)).toMatchObject({
    complete: false,
    sessions: [{ id: '1', activityState: 'waiting', decisions: [], complete: false }],
  })
  expect(sessionAttentionResponse.safeParse({ ...legacy, version: 3, scope: 'attention' }).success).toBe(false)
  expect(sessionAttentionResponse.safeParse({ ...legacy, version: 1, scope: 'attention', complete: true }).success).toBe(false)
})
