import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { wsManager } from '@/api/websocket'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { useTabStore } from '@/stores/tabStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { SideChatSurface } from './SideChatSurface'
import { useSideChatStore } from '@/stores/sideChatStore'
vi.mock('@/components/chat/ChatInput', () => ({ ChatInput: ({ sessionId, visible }: { sessionId: string; visible: boolean }) => <div data-testid="composer" data-session={sessionId} data-visible={String(visible)} /> }))
vi.mock('@/components/chat/MessageList', () => ({ MessageList: ({ sessionId }: { sessionId: string }) => <div data-testid="messages" data-session={sessionId} /> }))
beforeEach(() => useSideChatStore.setState({ entries: { child: { sessionId: 'child', parentSessionId: 'parent', workDir: '/repo', title: 'Side chat', ephemeral: true } } }))
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  // A Zustand update can copy a spied action into a newer state object.
  useSideChatStore.setState(useSideChatStore.getInitialState(), true)
  useChatStore.setState(useChatStore.getInitialState(), true)
  useTabStore.setState({ activeTabId: null })
  useWorkspaceStore.setState({ bySession: {} })
})

it('constrains the message list to the space above the composer', () => {
  render(<SideChatSurface parentSessionId="parent" sideChatId="child" />)
  // MessageList uses flex-1 and an h-full scroll area. Without a flex parent,
  // long conversations grow behind overflow-hidden instead of scrolling.
  const viewport = screen.getByTestId('messages').parentElement!
  expect([...viewport.classList]).toEqual(expect.arrayContaining(['flex', 'flex-col', 'flex-1', 'min-h-0', 'overflow-hidden']))
  expect(viewport.nextElementSibling).toBe(screen.getByTestId('composer'))
})
it('binds both full conversation components to child scope and retains it while hidden', () => {
  const close = vi.spyOn(useSideChatStore.getState(), 'close')
  const view = render(<SideChatSurface parentSessionId="parent" sideChatId="child" />)
  expect(screen.getByTestId('composer').getAttribute('data-session')).toBe('child')
  expect(screen.getByTestId('messages').getAttribute('data-session')).toBe('child')
  view.rerender(<SideChatSurface parentSessionId="parent" sideChatId="child" visible={false} />)
  expect(screen.getByTestId('composer').getAttribute('data-visible')).toBe('false')
  view.unmount()
  expect(close).not.toHaveBeenCalled()
})
it('does not display a child belonging to another parent', () => {
  render(<SideChatSurface parentSessionId="other" sideChatId="child" />)
  expect(screen.queryByTestId('composer')).toBeNull()
})

it('keeps the transcript but removes the composer for an expired child', () => {
  const child = useSideChatStore.getState().entries.child!
  useSideChatStore.setState({ entries: { child: { ...child, expired: true } } })
  render(<SideChatSurface parentSessionId="parent" sideChatId="child" />)
  expect(screen.getByRole('status')).toBeTruthy()
  expect(screen.queryByTestId('composer')).toBeNull()
  expect(screen.getByTestId('messages')).toBeTruthy()
})

it('explains the temporary lifetime in the empty conversation', () => {
  render(<SideChatSurface parentSessionId="parent" sideChatId="child" />)
  expect(screen.getByRole('heading')).toBeTruthy()
  expect(screen.getByText(/temporary conversation|临时对话/)).toBeTruthy()
})

describe('side chat runtime configuration', () => {
  const snapshot = (runId: string, revision: string) => ({
    runId, seq: 1, configuration: { revision, permissionModes: [], model: {
      current: 'small', options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }],
    } },
  })

  it.each(['child', 'hidden', 'return', 'run', 'revision', 'switching', 'updating', 'closing', 'leaving', 'collapsing'])(
    'rejects a late model change after a change of context (%s)', mode => {
      const entry = useSideChatStore.getState().entries.child!
      useSideChatStore.setState({ entries: { child: entry, next: { ...entry, sessionId: 'next' } } })
      vi.spyOn(useSideChatStore.getState(), 'check').mockResolvedValue()
      const session = {
        ...createDefaultSessionState(), connectionState: 'connected' as const,
        antigravity: { state: 'active' as const, canConfigure: true }, runtimeSnapshot: snapshot('first', 'v1'),
      }
      useChatStore.setState({ sessions: { child: session, next: { ...session } } })
      const workspace = useWorkspaceStore.getState()
      useTabStore.setState({ activeTabId: 'parent' })
      const tab = workspace.openTarget('parent', { kind: 'side-chat', sideChatId: 'child' })!
      const change = vi.spyOn(useChatStore.getState(), 'setAntigravityConfig')
      vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
      const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
      const panel = (id: string, visible = true) => <SideChatSurface parentSessionId="parent" sideChatId={id} visible={visible} />
      const view = render(panel('child'))
      const field = screen.getByRole('combobox')
      act(() => field.focus())
      const choose = (target: HTMLElement) => fireEvent.change(target, { target: { value: 'large' } })
      const switchChild = mode === 'child' || mode === 'switching'
      const revision = mode === 'revision' || mode === 'updating' ? 'v2' : 'v1'
      if (mode === 'closing' || mode === 'leaving' || mode === 'collapsing') {
        vi.spyOn(useSideChatStore.getState(), 'close').mockResolvedValue()
        act(() => {
          if (mode === 'closing') workspace.closeTab('parent', tab)
          else if (mode === 'collapsing') workspace.setLayout('parent', 'hidden')
          else useTabStore.getState().setActiveTab(null)
          choose(field)
          view.unmount()
        })
      } else if (mode === 'hidden' || mode === 'return') {
        view.rerender(panel('child', false))
        if (mode === 'return') view.rerender(panel('child'))
      } else {
        act(() => {
          if (switchChild) {
            workspace.openTarget('parent', { kind: 'side-chat', sideChatId: 'next' })
            view.rerender(panel('next'))
          } else {
            useChatStore.getState().handleServerMessage('child', {
              type: 'antigravity_session', state: 'active', canConfigure: true,
              snapshot: { ...snapshot(mode === 'run' ? 'second' : 'first', revision), seq: 2 },
            })
          }
          if (mode === 'switching' || mode === 'updating') choose(field)
        })
      }
      choose(field)
      expect(change).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
      expect(document.activeElement).not.toBe(field)
      if (['hidden', 'closing', 'leaving', 'collapsing'].includes(mode)) {
        expect(screen.queryByRole('combobox')).toBeNull()
        return
      }
      choose(screen.getByRole('combobox'))
      expect(send).toHaveBeenCalledExactlyOnceWith(switchChild ? 'next' : 'child', {
        type: 'set_antigravity_config', key: 'model', value: 'large', revision,
      })
    },
  )
})
