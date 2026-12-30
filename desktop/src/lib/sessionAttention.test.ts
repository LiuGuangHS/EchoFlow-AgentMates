import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TeamPlanRecord } from '../../../src/shared/teamPlan'
import { createDefaultSessionState, type PendingPermission, type PerSessionState } from '../stores/chatStore'
import { useSessionStore } from '../stores/sessionStore'
import { useTeamPlanStore } from '../stores/teamPlanStore'
import type { ChatState } from '../types/chat'
import * as phone from './phoneWorkspace'
import { collectAttentionIds, nextAttentionSessionId, pairedComputerUseRequests, sessionNeedsAttention, useTeamReviewIds } from './sessionAttention'

const CHAT_STATES: ChatState[] = [
  'idle',
  'thinking',
  'compacting',
  'tool_executing',
  'streaming',
  'permission_pending',
]

function perm(requestId: string, toolName = 'Bash'): PendingPermission {
  return { requestId, toolName, toolUseId: `tu-${requestId}`, input: {} }
}

function session(overrides: Partial<PerSessionState> = {}): PerSessionState {
  return { ...createDefaultSessionState(), ...overrides }
}

// The store keeps the newest request in `pendingPermission` as a compatibility
// mirror and every outstanding one in `pendingPermissions`.
function waiting(...requests: PendingPermission[]): Partial<PerSessionState> {
  return {
    pendingPermission: requests[requests.length - 1] ?? null,
    pendingPermissions: Object.fromEntries(requests.map((request) => [request.requestId, request])),
  }
}

describe('sessionNeedsAttention', () => {
  it.each(CHAT_STATES)('lights for an outstanding request while chatState is %s', (chatState) => {
    // `status` and `session_state` messages overwrite chatState under a card
    // that is still open, so the records have to decide, whatever chatState says.
    expect(sessionNeedsAttention(session({ chatState, ...waiting(perm('r1')) }))).toBe(true)
  })

  it.each(CHAT_STATES)('stays dark without a request while chatState is %s', (chatState) => {
    // Including `permission_pending`: nothing renders a card for it, so a
    // marker there would point at an empty tab.
    expect(sessionNeedsAttention(session({ chatState }))).toBe(false)
  })

  it('reads a legacy session that only has the singular mirror', () => {
    expect(sessionNeedsAttention(session({ pendingPermission: perm('r1'), pendingPermissions: undefined }))).toBe(true)
  })

  it('reads a session that only has the plural set', () => {
    expect(sessionNeedsAttention(session({
      pendingPermission: null,
      pendingPermissions: { r1: perm('r1') },
    }))).toBe(true)
  })

  it('stays dark for an emptied set with no mirror', () => {
    expect(sessionNeedsAttention(session({ pendingPermission: null, pendingPermissions: {} }))).toBe(false)
  })

  it.each(['Bash', 'AskUserQuestion', 'ExitPlanMode'])('lights for a %s request', (toolName) => {
    expect(sessionNeedsAttention(session(waiting(perm('r1', toolName))))).toBe(true)
  })

  it('does not count a Computer Use request outside the paired workspace', () => {
    expect(sessionNeedsAttention(session({
      pendingComputerUsePermission: { requestId: 'cu-1', request: {} as never },
      pendingComputerUsePermissions: { 'cu-1': { requestId: 'cu-1', request: {} as never } },
    }))).toBe(false)
  })

  it('marks legacy and current Computer Use requests only on a connected paired computer', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const request = {
      requestId: 'cu', submitting: true,
      request: { requestId: 'cu', reason: 'Test', apps: [], requestedFlags: {}, screenshotFiltering: 'native' as const },
    }
    const sessions = {
      mirror: session({ pendingComputerUsePermission: request }),
      plural: session({ pendingComputerUsePermissions: { cu: request } }),
      tool: session(waiting(perm('cu'))),
    }
    try {
      expect(collectAttentionIds(sessions)).toEqual(['tool'])
      workspace.connected = true
      workspace.projectRoot = '/phone'
      expect(collectAttentionIds(sessions)).toEqual(['tool'])
      workspace.projectRoot = undefined
      expect(collectAttentionIds(sessions)).toEqual(['mirror', 'plural', 'tool'])
      workspace.remote = true
      expect(collectAttentionIds(sessions)).toEqual(['mirror', 'plural', 'tool'])
      const current = { ...request, submitting: false }
      const requests = pairedComputerUseRequests(session({
        pendingComputerUsePermission: request,
        pendingComputerUsePermissions: { cu: current },
      }))
      expect(requests).toHaveLength(1)
      // The decision dock checks the live record's identity before it replies.
      expect(requests[0]).toBe(current)
      workspace.connected = false
      expect(collectAttentionIds(sessions)).toEqual(['tool'])
    } finally {
      host.mockRestore()
    }
  })

  it('stays dark for a session the store does not know', () => {
    expect(sessionNeedsAttention(undefined)).toBe(false)
  })
})

describe('useTeamReviewIds', () => {
  const review = { sessionId: 'lead', planId: 'p', incarnationId: 'i', revision: 2 }
  const plan: TeamPlanRecord = {
    ...review, schemaVersion: 1, state: 'running', teamName: 'team', workDir: '/fixture',
    leaderRuntime: { providerId: 'fixture', modelId: 'leader' },
    members: [], tasks: [], createdAt: 1, updatedAt: 2,
  }

  function showPlan(current: TeamPlanRecord | null) {
    useTeamPlanStore.setState({ bySession: {
      lead: { plan: current, loading: false, busy: false, error: null, conflict: false },
    } })
  }

  afterEach(() => {
    cleanup()
    useSessionStore.setState({ teamReviews: [] })
    useTeamPlanStore.setState({ bySession: {} })
  })

  it('retires a late sidebar review only after the matching plan is resolved at that revision or newer', () => {
    useSessionStore.setState({ teamReviews: [review] })
    const { result } = renderHook(() => useTeamReviewIds())
    expect([...result.current]).toEqual(['lead'])
    act(() => showPlan(plan))
    expect(result.current.size).toBe(0)
    act(() => showPlan({ ...plan, revision: 3 }))
    act(() => useSessionStore.setState({ teamReviews: [{ ...review }] }))
    expect(result.current.size).toBe(0)
    act(() => useSessionStore.setState({ teamReviews: [{ ...review, revision: 4 }] }))
    expect([...result.current]).toEqual(['lead'])
    act(() => useSessionStore.setState({ teamReviews: [] }))
    expect(result.current.size).toBe(0)
  })

  it('keeps a sidebar review when the plan is null or the session entry is missing', () => {
    useSessionStore.setState({ teamReviews: [review] })
    showPlan(plan)
    const { result } = renderHook(() => useTeamReviewIds())
    expect(result.current.size).toBe(0)
    act(() => showPlan(null))
    expect([...result.current]).toEqual(['lead'])
    act(() => showPlan(plan))
    expect(result.current.size).toBe(0)
    act(() => useTeamPlanStore.setState({ bySession: {} }))
    expect([...result.current]).toEqual(['lead'])
  })

  it.each([
    { sessionId: 'other' }, { planId: 'other' }, { incarnationId: 'other' }, { state: 'review_pending' },
  ] as const)('keeps the review for a different or pending card %o', override => {
    useSessionStore.setState({ teamReviews: [review] })
    showPlan({ ...plan, revision: 3, ...override })
    const { result } = renderHook(() => useTeamReviewIds())
    expect([...result.current]).toEqual(['lead'])
  })
})

describe('collectAttentionIds', () => {
  const sessions = {
    a: session(waiting(perm('a1'))),
    b: session(),
    c: session(waiting(perm('c1', 'AskUserQuestion'))),
  }

  it('scans every session by default', () => {
    expect(collectAttentionIds(sessions)).toEqual(['a', 'c'])
  })

  it('limits the scan to the ids it is given, in that order', () => {
    expect(collectAttentionIds(sessions, ['c', 'b', 'a'])).toEqual(['c', 'a'])
  })

  it('ignores ids the store has no session for', () => {
    expect(collectAttentionIds(sessions, ['ghost', 'a'])).toEqual(['a'])
  })
})

describe('nextAttentionSessionId', () => {
  const order = ['a', 'b', 'c', 'd']

  it('takes the first waiting session after the active one', () => {
    expect(nextAttentionSessionId(order, new Set(['c', 'd']), 'a')).toBe('c')
  })

  it('wraps past the end of the strip', () => {
    expect(nextAttentionSessionId(order, new Set(['a', 'b']), 'c')).toBe('a')
  })

  it('never returns the active session, even when it is the only one waiting', () => {
    expect(nextAttentionSessionId(order, new Set(['b']), 'b')).toBeNull()
  })

  it('skips the active session when others are waiting too', () => {
    expect(nextAttentionSessionId(order, new Set(['b', 'd']), 'b')).toBe('d')
    expect(nextAttentionSessionId(order, new Set(['b', 'd']), 'd')).toBe('b')
  })

  it('returns null when nothing is waiting or the strip is empty', () => {
    expect(nextAttentionSessionId(order, new Set(), 'a')).toBeNull()
    expect(nextAttentionSessionId([], new Set(['a']), null)).toBeNull()
  })

  it('starts from the first tab when the active one is not in the strip', () => {
    // Settings, Market and friends are tabs but not sessions.
    expect(nextAttentionSessionId(order, new Set(['a', 'c']), '__settings__')).toBe('a')
    expect(nextAttentionSessionId(order, new Set(['c']), null)).toBe('c')
  })

  it('ignores waiting ids that have no tab', () => {
    expect(nextAttentionSessionId(order, new Set(['ghost']), 'a')).toBeNull()
  })
})
