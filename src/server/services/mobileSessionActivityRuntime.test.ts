import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import type { TeamPlanRecord } from '../../shared/teamPlan.js'
import * as teamPlans from '../../utils/swarm/teamPlanStore.js'
import { handleSessionsApi } from '../api/sessions.js'
import * as handler from '../ws/handler.js'
import { cronScheduler } from './cronScheduler.js'
import * as activity from './mobileSessionActivityRuntime.js'
import * as collaboration from './sessionCollaborationHost.js'
import { sessionService, type SessionListItem } from './sessionService.js'

const root = '/fixture/project'
function summary(id: string, projectRoot = root): SessionListItem {
  return {
    id, title: id, projectRoot, workDir: root, projectPath: root, workDirExists: true,
    workspaceState: 'available', messageCount: 1,
    createdAt: '2026-12-01T00:00:00Z', modifiedAt: '2026-12-01T00:00:00Z',
  }
}

function review(sessionId: string): TeamPlanRecord {
  return {
    schemaVersion: 1, sessionId, planId: 'plan-' + sessionId, incarnationId: 'run-' + sessionId,
    revision: 1, state: 'review_pending', teamName: 'fixture', workDir: root,
    leaderRuntime: { modelId: 'fixture', providerId: 'fixture' },
    tasks: [], members: [], createdAt: 1, updatedAt: 1, feedback: 'private plan feedback',
  }
}

afterEach(() => mock.restore())

test('team review lookup skips an empty sidebar and avoids summary reads for a complete preview', async () => {
  const plans = spyOn(teamPlans, 'listTeamPlansAwaitingReview').mockResolvedValue([review('orphan')])
  const lookup = spyOn(sessionService, 'getSessionSummary').mockResolvedValue(null)
  expect(await activity.getTeamReviewSessions({ total: 0, sessions: [], projects: [] })).toEqual([])
  expect(plans).not.toHaveBeenCalled()
  expect(await activity.getTeamReviewSessions({
    total: 1, sessions: [summary('other')], projects: [{ projectRoot: root, total: 1 }],
  })).toEqual([])
  expect(lookup).not.toHaveBeenCalled()
})

test('team review lookup reuses preview rows and only adds older leads from visible projects', async () => {
  const recent = summary('recent')
  const older = summary('older')
  const plans = ['recent', 'archived', 'older', 'outside', 'missing', 'unreadable', 'wrong'].map(review)
  spyOn(teamPlans, 'listTeamPlansAwaitingReview').mockResolvedValue(plans)
  const lookup = spyOn(sessionService, 'getSessionSummary').mockImplementation(async id => {
    if (id === 'unreadable') throw new Error('summary unavailable')
    if (id === 'missing') return null
    if (id === 'outside') return summary(id, '/fixture/archived')
    if (id === 'wrong') return summary('other')
    return older
  })
  const detail = spyOn(sessionService, 'getSession')
  const preview = {
    sessions: [recent], total: 2,
    projects: [{ projectRoot: root, total: 2 }, { projectRoot: '/fixture/archived', total: 0, archivedTotal: 1 }],
  }
  const rows = await activity.getTeamReviewSessions(preview, ['archived'])
  expect(rows).toEqual([
    { plan: plans[0], session: recent, inPreview: true },
    { plan: plans[2], session: older, inPreview: false },
  ])
  expect(lookup).not.toHaveBeenCalledWith('recent')
  expect(lookup).not.toHaveBeenCalledWith('archived')
  expect(detail).not.toHaveBeenCalled()
  expect(preview.sessions).toEqual([recent])
})

test('mobile status only publishes current review decisions and polling never triggers collaboration recovery', async () => {
  const completions = spyOn(collaboration, 'readSessionCompletionStates').mockResolvedValue([])
  const recover = spyOn(collaboration, 'getSessionCollaborationService').mockRejectedValue(new Error('unexpected recovery'))
  spyOn(cronScheduler, 'getRunsPage').mockResolvedValue({ runs: [], revisionToken: 'fixture' })
  spyOn(handler, 'listMobileSessionActivity').mockReturnValue([])
  spyOn(teamPlans, 'listTeamPlansAwaitingReview').mockResolvedValue([
    review('new'), { ...review('adding'), parentPlanId: 'parent' },
    review('archived'), review('missing'), review('stale'),
  ])
  spyOn(sessionService, 'getSessionSummary').mockImplementation(async id => {
    if (id === 'missing') return null
    if (id === 'stale') return summary('other')
    return { ...summary(id), archived: id === 'archived' }
  })
  const url = new URL('http://127.0.0.1/api/sessions/mobile-status')
  const response = await handleSessionsApi(new Request(url), url, ['api', 'sessions', 'mobile-status'])
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ sessions: [
    { id: 'new', activityState: 'waiting', decision: 'team_plan', preview: '团队组好了，等你确认' },
    { id: 'adding', activityState: 'waiting', decision: 'team_plan', preview: '要追加的成员等你确认' },
  ] })
  expect(completions).toHaveBeenCalledTimes(1)
  expect(recover).not.toHaveBeenCalled()
})
