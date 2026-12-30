import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { handleSessionsApi } from '../api/sessions.js'
import { conversationService } from '../services/conversationService.js'
import { sessionService } from '../services/sessionService.js'
import { cronScheduler } from '../services/cronScheduler.js'
import * as collaboration from '../services/sessionCollaborationHost.js'
import { SessionCollaborationService } from '../services/sessionCollaborationService.js'
import { computerUseApprovalService } from '../services/computerUseApprovalService.js'
import * as teamPlans from '../../utils/swarm/teamPlanStore.js'
import {
  __markActiveTurnForTests, __resetWebSocketHandlerStateForTests, __settleActiveTurnForTests, stopSessionTurn,
} from '../ws/handler.js'

async function readActivity(scope = '?scope=attention') {
  const url = new URL('http://127.0.0.1/api/sessions/live-status' + scope)
  const response = await handleSessionsApi(new Request(url), url, ['api', 'sessions', 'live-status'])
  expect(response.status).toBe(200)
  if (scope) expect(response.headers.get('cache-control')).toBe('no-store')
  return response.json()
}

afterEach(() => {
  __resetWebSocketHandlerStateForTests()
  mock.restore()
})

test('attention returns actionable instances under their lead and the current plan without reading run history or leaking inputs', async () => {
  spyOn(conversationService, 'getActiveSessions').mockReturnValue(['lead', 'worker', 'computer'])
  spyOn(conversationService, 'isTeamWorkerSession').mockImplementation(id => id === 'worker')
  const pending = spyOn(conversationService, 'getPendingPermissionRequests').mockImplementation(id => id === 'lead' ? [
    { requestId: 'a', requestInstanceId: 'one', toolName: 'Write', input: { path: 'private' } },
    { requestId: 'b', agentId: 'worker', requestInstanceId: 'two', toolName: 'AskUserQuestion', toolUseId: 'q', input: { questions: ['private'] } },
  ] : [])
  spyOn(conversationService, 'getPendingPermissionToolName').mockImplementation((_, id) => id === 'a' ? 'Write' : 'AskUserQuestion')
  spyOn(computerUseApprovalService, 'getPendingRequests').mockImplementation(id => id === 'computer' ? [{ requestId: 'cu' }] as never : [])
  const reviews = spyOn(teamPlans, 'listTeamPlansAwaitingReview').mockResolvedValue([
    { sessionId: 'lead', incarnationId: 'team', planId: 'plan', revision: 3 },
    { sessionId: 'archived', incarnationId: 'team2', planId: 'plan2', revision: 1 },
    { sessionId: 'deleted', incarnationId: 'team3', planId: 'plan3', revision: 1 },
  ] as never)
  spyOn(sessionService, 'getSessionSummary').mockImplementation(async id => id === 'deleted' ? null : { id, archived: id === 'archived' } as never)
  const runs = spyOn(cronScheduler, 'getRunsPage')
  const history = spyOn(sessionService, 'getSession')
  expect(await readActivity('')).toEqual({ sessions: [{ id: 'lead', activityState: 'waiting' }, { id: 'computer', activityState: 'waiting' }] })
  expect(reviews).not.toHaveBeenCalled()
  const snapshot = await readActivity()
  expect(snapshot).toMatchObject({ scope: 'attention', version: 1, hostId: expect.any(String), complete: true })
  expect(snapshot.sessions).toEqual([{
    id: 'lead', activityState: 'waiting', complete: true, decisions: [
      { kind: 'tool', requestId: 'a', requestInstanceId: 'one', toolName: 'Write' },
      { kind: 'question', requestId: 'b', requestInstanceId: 'two', toolUseId: 'q', toolName: 'AskUserQuestion' },
      { kind: 'team_plan', planId: 'plan', incarnationId: 'team', revision: 3 },
    ],
  }])
  expect(JSON.stringify(snapshot)).not.toContain('private')
  reviews.mockResolvedValue([])
  pending.mockReturnValue([])
  expect((await readActivity()).sessions).toEqual([])
  expect(runs).not.toHaveBeenCalled()
  expect(history).not.toHaveBeenCalled()
})

test('attention checks ambiguous owners even when just one request survives and keeps failures distinct from stopped turns', async () => {
  __markActiveTurnForTests('failure')
  __settleActiveTurnForTests('failure', { type: 'result', is_error: true })
  __markActiveTurnForTests('stopped')
  stopSessionTurn('stopped')
  spyOn(conversationService, 'getActiveSessions').mockReturnValue(['collision', 'stopped'])
  spyOn(conversationService, 'getPendingPermissionRequests').mockImplementation(id => id === 'failure' ? [] : [
    { requestId: 'shared', requestInstanceId: 'new', toolName: 'Bash', input: {} },
  ])
  const owner = spyOn(conversationService, 'getPendingPermissionToolName').mockReturnValue(undefined)
  const snapshot = await readActivity()
  expect(owner).toHaveBeenCalledWith('collision', 'shared', 'new')
  expect(snapshot.complete).toBe(false)
  expect(snapshot.sessions).toContainEqual({ id: 'collision', activityState: 'waiting', decisions: [], complete: false })
  expect(snapshot.sessions).toContainEqual({ id: 'failure', activityState: 'failed', startedAt: expect.any(Number), decisions: [], complete: true })
  expect(snapshot.sessions.find((item: { id: string }) => item.id === 'stopped')).toBeUndefined()
})

test('a missing plan store leaves live runtime questions usable with partial counts', async () => {
  spyOn(teamPlans, 'listTeamPlansAwaitingReview').mockRejectedValue(new Error('offline'))
  __markActiveTurnForTests('runtime', {
    pendingApprovals: () => ['first', 'next'].map(turnId => ({
      turnId,
      event: { kind: 'approval.requested', request: {
        kind: 'user-input', requestId: 'question', form: { questions: [] }, title: 'private',
      } },
    })),
  } as never)
  const snapshot = await readActivity()
  expect(snapshot.complete).toBe(false)
  expect(snapshot.sessions[0].decisions).toEqual(['first', 'next'].map(id => ({
    kind: 'question', requestId: 'runtime:' + id + ':question', toolName: 'AskUserQuestion',
  })))
})

test('lists standalone decisions, in-flight work, and only recent successful completions without driving recovery', async () => {
  const recent = new Date(Date.now() - 60_000).toISOString()
  const old = new Date(Date.now() - 49 * 60 * 60_000).toISOString()
  const plan = { sessionId: 'solo', incarnationId: 'team', planId: 'plan', revision: 4 }
  const recover = spyOn(SessionCollaborationService.prototype, 'recover')
  await collaboration.readSessionCompletionStates()
  expect(recover).not.toHaveBeenCalled()
  spyOn(collaboration, 'readSessionCompletionStates').mockResolvedValue([
    { id: 'current', state: 'completed', completedAt: recent },
    { id: 'success', state: 'completed', completedAt: recent },
    { id: 'archived', state: 'completed', completedAt: recent },
    { id: 'old', state: 'completed', completedAt: old },
    { id: 'stopped', state: 'stopped', completedAt: recent },
  ])
  spyOn(teamPlans, 'listTeamPlansAwaitingReview').mockResolvedValue([plan] as never)
  spyOn(sessionService, 'getSessionSummary').mockResolvedValue({ id: 'solo' } as never)
  spyOn(sessionService, 'listArchivedSessionIds').mockReturnValue(['archived'])
  __markActiveTurnForTests('current')
  const snapshot = await readActivity()
  expect(snapshot.sessions).toEqual([
    { id: 'current', activityState: 'running', complete: true, decisions: [], startedAt: expect.any(Number) },
    { id: 'solo', activityState: 'waiting', complete: true,
      decisions: [{ kind: 'team_plan', incarnationId: 'team', planId: 'plan', revision: 4 }] },
    { id: 'success', activityState: 'completed', complete: true, decisions: [], completedAt: Date.parse(recent) },
  ])
  expect(recover).not.toHaveBeenCalled()
})

test('a third conflicting runtime event cannot restore a previously ambiguous card', async () => {
  __markActiveTurnForTests('runtime', {
    pendingApprovals: () => ['one', 'two', 'three'].map(title => ({
      turnId: 'turn',
      event: { kind: 'approval.requested', request: {
        kind: 'user-input', requestId: 'shared', form: { questions: [] }, title,
      } },
    })),
  } as never)
  const snapshot = await readActivity()
  expect(snapshot.complete).toBe(false)
  expect(snapshot.sessions[0]).toMatchObject({ id: 'runtime', activityState: 'waiting', decisions: [], complete: false })
})
