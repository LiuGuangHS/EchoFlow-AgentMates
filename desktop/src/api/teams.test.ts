import { describe, expect, it, vi } from 'vitest'
import { api } from '@/api/client'
import { teamsApi } from './teams'
import { isPhoneWorkspaceRoute } from '../../../src/shared/phoneWorkspace'

vi.mock('@/api/client', () => ({ api: { get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() } }))

describe('team member wire contract', () => {
  it('pins Android workbench and transcript reads to the original lead and execution on the shared routes', () => {
    const leadSessionId = 'f13556e3-7d3c-4c34-a36b-bc8f92c32af4'
    teamsApi.getWorkbenchForSession(leadSessionId, { teamName: 'Test team', incarnationId: 'run:1' })
    teamsApi.getMemberTranscript('Test team', 'worker@test', {
      leadSessionId, incarnationId: 'run:1', memberSessionId: 'worker-2',
    })
    const paths = vi.mocked(api.get).mock.calls.slice(-2).map(([path]) => path)
    expect(paths).toEqual([
      `/api/teams/session/${leadSessionId}/workbench?teamName=Test+team&incarnationId=run%3A1`,
      `/api/teams/Test%20team/members/worker%40test/transcript?incremental=true&leadSessionId=${leadSessionId}&incarnationId=run%3A1&memberSessionId=worker-2`,
    ])
    for (const path of paths) {
      const route = path.split('?')[0]!
      expect(isPhoneWorkspaceRoute('GET', route, true)).toBe(true)
      expect(isPhoneWorkspaceRoute('GET', route, false)).toBe(true)
    }
  })

  it('keeps physical member identity on writes and requests older history separately from the follow cursor', () => {
    const identity = { incarnationId: 'current', sessionId: 'physical-member' }
    teamsApi.sendMemberMessage('name', 'a@name', '/compact', identity)
    teamsApi.updateMemberRuntime('name', 'a@name', { ...identity, providerId: null, modelId: 'small' })
    teamsApi.getMemberTranscript('name', 'a@name', { incarnationId: 'current', olderCursor: 'page:1' })
    expect(api.post).toHaveBeenCalledWith('/api/teams/name/members/a%40name/messages', { ...identity, content: '/compact' })
    expect(api.patch).toHaveBeenCalledWith('/api/teams/name/members/a%40name/runtime', { ...identity, providerId: null, modelId: 'small' })
    expect(api.get).toHaveBeenCalledWith('/api/teams/name/members/a%40name/transcript?incremental=true&olderCursor=page%3A1&incarnationId=current')
  })

  it('sends the selected execution on member transcript reads', () => {
    teamsApi.getMemberTranscript('name', 'a@name', { memberSessionId: 'cli A', cursor: 'tail' })
    expect(api.get).toHaveBeenCalledWith('/api/teams/name/members/a%40name/transcript?incremental=true&memberSessionId=cli+A&cursor=tail')
  })

  it("switches a member's model through its team, never a session route", () => {
    teamsApi.updateMemberRuntime('team / one', 'reader@team / one', { providerId: null, modelId: 'claude-sonnet-4-6', effortLevel: 'high' })
    expect(api.patch).toHaveBeenCalledWith(
      '/api/teams/team%20%2F%20one/members/reader%40team%20%2F%20one/runtime',
      { providerId: null, modelId: 'claude-sonnet-4-6', effortLevel: 'high' },
    )
  })
})
