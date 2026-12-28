import { expect, test } from 'bun:test'
import { teamStopTarget } from './stopTarget.js'

test('a team Stop captures only the approval the user saw, independently of the live plan', () => {
  const team = { incarnationId: 'team', planId: 'addition', parentPlanId: 'original' }
  const pending = teamStopTarget({ ...team, state: 'review_pending' })
  const snapshot = { requestId: 'approve', revision: 2, members: [{ prompt: 'private' }] }
  const approved = teamStopTarget({ ...team, state: 'running', approvedSnapshot: snapshot })
  snapshot.requestId = 'replacement'
  snapshot.revision++
  expect(pending).toEqual({ ...team, approval: null })
  expect(approved).toEqual({ ...team, approval: { requestId: 'approve', revision: 2 } })
})

test('a first draft without existing workers has no team Stop target', () => {
  expect(teamStopTarget({ planId: 'first', incarnationId: 'team', state: 'review_pending' })).toBeUndefined()
  expect(teamStopTarget(null)).toBeUndefined()
})
