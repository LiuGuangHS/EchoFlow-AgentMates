import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import * as teamPlans from '../../utils/swarm/teamPlanStore.js'
import { handleSessionsApi } from '../api/sessions.js'
import { powerActivityClock } from './powerActivityClock.js'
import * as teamRuntime from './teamPlanRuntime.js'

function requestSnapshot() {
  const url = new URL('http://127.0.0.1/api/sessions/power-activity')
  return handleSessionsApi(new Request(url), url, ['api', 'sessions', 'power-activity'])
}

afterEach(() => mock.restore())

test('concurrent power requests share one scan, invalidate idle on change and read anew after success', async () => {
  const reviews = spyOn(teamPlans, 'listTeamPlansAwaitingReview').mockImplementation(async () => {
    powerActivityClock.changed()
    return []
  })
  const work = spyOn(teamRuntime, 'hasPendingTeamPowerWork').mockResolvedValue(false)
  const responses = await Promise.all([requestSnapshot(), requestSnapshot()])
  expect(reviews).toHaveBeenCalledTimes(1)
  expect(work).toHaveBeenCalledTimes(1)
  for (const response of responses) {
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(powerActivityClock.read(true))
  }

  reviews.mockResolvedValue([])
  const next = await requestSnapshot()
  expect(await next.json()).toEqual(powerActivityClock.read(false))
  expect(reviews).toHaveBeenCalledTimes(2)
  expect(work).toHaveBeenCalledTimes(2)
})

test('concurrent power requests fail closed together and retry on the next request', async () => {
  const reviews = spyOn(teamPlans, 'listTeamPlansAwaitingReview').mockRejectedValue(new Error('fixture unreadable'))
  const responses = await Promise.all([requestSnapshot(), requestSnapshot()])
  expect(responses.map(response => response.status)).toEqual([500, 500])
  expect(reviews).toHaveBeenCalledTimes(1)

  reviews.mockResolvedValue([])
  const next = await requestSnapshot()
  expect(next.status).toBe(200)
  expect(await next.json()).toEqual(powerActivityClock.read(false))
  expect(reviews).toHaveBeenCalledTimes(2)
})
