import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom'
import { sessionsApi } from '../../api/sessions'
import * as phone from '../../lib/phoneWorkspace'
import { createDefaultSessionState, useChatStore, type PerSessionState } from '../../stores/chatStore'
import { useSessionStore } from '../../stores/sessionStore'
import { MobileAttentionDot } from './MobileAttentionDot'
import { readStoredProjectHidden, writeStoredProjectHidden } from './sidebarProjectPreferenceStorage'

vi.mock('../../i18n', () => ({
  useTranslation: () => (key: string) => key,
}))

function session(overrides: Partial<PerSessionState> = {}): PerSessionState {
  return { ...createDefaultSessionState(), ...overrides }
}

const openRequest: Partial<PerSessionState> = {
  pendingPermission: { requestId: 'r1', toolName: 'Bash', toolUseId: 'tu-1', input: {} },
  pendingPermissions: { r1: { requestId: 'r1', toolName: 'Bash', toolUseId: 'tu-1', input: {} } },
}

const row = {
  id: 'lead', projectPath: 'D:/Repo', workDir: 'D:/Repo', workDirExists: true,
  title: 'Plan', createdAt: '', modifiedAt: '', messageCount: 1,
}

function seed(sessions: Record<string, PerSessionState>) {
  act(() => {
    useChatStore.setState({ sessions })
  })
}

describe('MobileAttentionDot', () => {
  beforeEach(() => {
    useChatStore.setState({ sessions: {} })
  })

  afterEach(() => {
    cleanup()
    useChatStore.setState({ sessions: {} })
    useSessionStore.setState(useSessionStore.getInitialState(), true)
    vi.restoreAllMocks()
  })

  it('only points to visible, unarchived team reviews in another session', () => {
    const hidden = readStoredProjectHidden()
    useSessionStore.setState({
      sessions: [row], teamReviews: [{ sessionId: row.id, planId: 'p', incarnationId: 'i', revision: 1 }],
    })
    try {
      writeStoredProjectHidden(new Set(['d:/repo/']))
      const { rerender, container } = render(<MobileAttentionDot activeSessionId="other" />)
      expect(container).toBeEmptyDOMElement()
      writeStoredProjectHidden(new Set())
      rerender(<MobileAttentionDot activeSessionId="lead" />)
      expect(container).toBeEmptyDOMElement()
      rerender(<MobileAttentionDot activeSessionId="other" />)
      expect(screen.getByTestId('mobile-attention-dot')).toBeVisible()
      act(() => useSessionStore.setState({ sessions: [{ ...row, archived: true }] }))
      expect(container).toBeEmptyDOMElement()
    } finally {
      writeStoredProjectHidden(hidden)
    }
  })

  it('uses the existing list refresh for an older lead and keeps an unconfirmed tool approval after review', async () => {
    const review = { sessionId: row.id, planId: 'p', incarnationId: 'i', revision: 2, session: row }
    const list = vi.spyOn(sessionsApi, 'list')
      .mockResolvedValueOnce({ sessions: [], total: 1, teamReviews: [review] })
      .mockResolvedValue({ sessions: [row], total: 1 })
    const live = vi.spyOn(sessionsApi, 'getLiveStatus').mockResolvedValue({ sessions: [] })
    const { container } = render(<MobileAttentionDot activeSessionId="other" />)
    await act(() => useSessionStore.getState().fetchSessions())
    expect(screen.getByTestId('mobile-attention-dot')).toBeVisible()
    const pending = {
      requestId: 'r1', requestInstanceId: 'instance', toolName: 'Bash', input: {},
      approvalError: 'permission.outcomeUnknown' as const,
    }
    seed({ lead: session({ pendingPermission: pending, pendingPermissions: { r1: pending } }) })
    await act(() => useSessionStore.getState().fetchSessions())
    expect(useSessionStore.getState().teamReviews).toEqual([])
    expect(screen.getByTestId('mobile-attention-dot')).toBeVisible()
    seed({ lead: session() })
    expect(container).toBeEmptyDOMElement()
    expect(list).toHaveBeenCalledTimes(2)
    expect(live).not.toHaveBeenCalled()
  })

  it('requires a visible session for live approvals and filters hidden and archived socket cards too', () => {
    const hidden = readStoredProjectHidden()
    const live = new Map([['lead', 'waiting'], ['missing', 'waiting']] as const)
    try {
      const { rerender, container } = render(<MobileAttentionDot activeSessionId="other" liveActivity={live} />)
      expect(container).toBeEmptyDOMElement()
      act(() => useSessionStore.setState({ sessions: [row] }))
      expect(screen.getByTestId('mobile-attention-dot')).toBeVisible()
      rerender(<MobileAttentionDot activeSessionId="lead" liveActivity={live} />)
      expect(container).toBeEmptyDOMElement()
      rerender(<MobileAttentionDot activeSessionId="other" liveActivity={new Map([['lead', 'running']] as const)} />)
      expect(container).toBeEmptyDOMElement()
      writeStoredProjectHidden(new Set(['d:/repo/']))
      rerender(<MobileAttentionDot activeSessionId="other" liveActivity={live} />)
      expect(container).toBeEmptyDOMElement()
      seed({ lead: session(openRequest) })
      expect(container).toBeEmptyDOMElement()
      writeStoredProjectHidden(new Set())
      act(() => useSessionStore.setState({ sessions: [{ ...row, archived: true }] }))
      expect(container).toBeEmptyDOMElement()
    } finally {
      writeStoredProjectHidden(hidden)
    }
  })

  it('waits for the paired session row and keeps an open socket approval through a running update', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    seed({ lead: session(openRequest) })
    const live = new Map([['lead', 'running']] as const)
    const { container } = render(<MobileAttentionDot activeSessionId="other" liveActivity={live} />)
    expect(container).toBeEmptyDOMElement()
    act(() => useSessionStore.setState({ sessions: [row] }))
    expect(screen.getByTestId('mobile-attention-dot')).toBeVisible()
    seed({ lead: session() })
    expect(container).toBeEmptyDOMElement()
  })

  it('renders nothing while no session is waiting', () => {
    seed({ a: session(), b: session({ chatState: 'thinking' }) })
    const { container } = render(<MobileAttentionDot activeSessionId="a" />)

    expect(container).toBeEmptyDOMElement()
  })

  it('lights when a session other than the one on screen is waiting', () => {
    seed({ a: session(), b: session(openRequest) })
    render(<MobileAttentionDot activeSessionId="a" />)

    expect(screen.getByTestId('mobile-attention-dot')).toBeInTheDocument()
    expect(screen.getByText('sidebar.sessionNeedsAttention')).toHaveClass('sr-only')
  })

  it('stays dark when the only waiting session is the one on screen', () => {
    seed({ a: session(openRequest), b: session() })
    const { container } = render(<MobileAttentionDot activeSessionId="a" />)

    // Its card is already in front of the person.
    expect(container).toBeEmptyDOMElement()
  })

  it('lights from a page that is not a session, such as Settings', () => {
    seed({ a: session(openRequest) })
    render(<MobileAttentionDot activeSessionId={null} />)

    expect(screen.getByTestId('mobile-attention-dot')).toBeInTheDocument()
  })

  it('counts sessions that have no tab, since the drawer lists them all', () => {
    // Nothing here mentions tabs: the dot reads the chat store, not the strip.
    seed({ a: session(), 'no-tab': session(openRequest) })
    render(<MobileAttentionDot activeSessionId="a" />)

    expect(screen.getByTestId('mobile-attention-dot')).toBeInTheDocument()
  })

  it('does not light for chatState alone, since no card exists for it', () => {
    seed({ a: session(), b: session({ chatState: 'permission_pending' }) })
    const { container } = render(<MobileAttentionDot activeSessionId="a" />)

    expect(container).toBeEmptyDOMElement()
  })

  it('goes out once the request is answered', () => {
    seed({ a: session(), b: session(openRequest) })
    render(<MobileAttentionDot activeSessionId="a" />)
    expect(screen.getByTestId('mobile-attention-dot')).toBeInTheDocument()

    seed({ a: session(), b: session({ pendingPermission: null, pendingPermissions: {} }) })

    expect(screen.queryByTestId('mobile-attention-dot')).not.toBeInTheDocument()
  })

  it('is decorative for a screen reader, which gets the hidden text instead', () => {
    seed({ a: session(), b: session(openRequest) })
    render(<MobileAttentionDot activeSessionId="a" />)

    expect(screen.getByTestId('mobile-attention-dot')).toHaveAttribute('aria-hidden', 'true')
  })
})
