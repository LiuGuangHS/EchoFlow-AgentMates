import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { FindInPageModal } from './FindInPageModal'
import {
  notifyConversationFindContentChanged,
  registerConversationFindController,
} from './conversationFindBridge'
import { useSettingsStore } from '../../stores/settingsStore'
import { createDefaultSessionState, useChatStore } from '../../stores/chatStore'
import { useTabStore } from '../../stores/tabStore'
import { useUIStore } from '../../stores/uiStore'
import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts'
import { MessageList } from '../chat/MessageList'
import { AgentTeamsCommunicationFeed } from '../agentTeams/AgentTeamsCommunicationFeed'
import { RawRequestDetail } from '../trace/detail/RawRequestDetail'
import type { TeamWorkbenchSnapshot } from '../../types/team'
import type { TraceCallRecord } from '../../types/trace'

describe('FindInPageModal · keyboard owner and composition', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useSettingsStore.setState({ locale: 'en' })
    const { activeModal } = useUIStore.getState()
    const { activeTabId } = useTabStore.getState()
    useUIStore.setState({ activeModal: null })
    useTabStore.setState({ activeTabId: 'origin' })
    return () => {
      useUIStore.setState({ activeModal })
      useTabStore.setState({ activeTabId })
    }
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function Shell() {
    useKeyboardShortcuts()
    const open = useUIStore(state => state.activeModal === 'findInPage')
    return <>
      <input aria-label="Editor" defaultValue="draft text" />
      <button type="button">Elsewhere</button>
      <FindInPageModal open={open} onClose={useUIStore.getState().closeModal} />
    </>
  }

  function openFind() {
    render(<Shell />)
    const editor = screen.getByRole<HTMLInputElement>('textbox', { name: 'Editor' })
    editor.focus()
    editor.setSelectionRange(1, 4)
    expect(fireEvent.keyDown(editor, { key: 'f', ctrlKey: true })).toBe(false)
    return { editor, field: screen.getByRole('searchbox', { name: 'Find' }) }
  }

  it('returns to the original editor and selection only after a non-IME Escape', () => {
    const { editor, field } = openFind()
    act(() => vi.advanceTimersToNextFrame())
    expect(field).toHaveFocus()
    fireEvent.compositionStart(field)
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(field).toHaveFocus()
    fireEvent.compositionEnd(field)
    fireEvent.keyDown(field, { key: 'Escape', keyCode: 229 })
    expect(field).toHaveFocus()
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(editor).toHaveValue('draft text')
    expect(editor).toHaveFocus()
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([1, 4])
  })

  it.each(['before focus', 'after focus'] as const)('respects focus moved elsewhere %s', when => {
    openFind()
    const other = screen.getByRole('button', { name: 'Elsewhere' })
    if (when === 'after focus') act(() => vi.advanceTimersToNextFrame())
    other.focus()
    act(() => vi.advanceTimersToNextFrame())
    expect(other).toHaveFocus()
    fireEvent.keyDown(other, { key: 'Escape' })
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(other).toHaveFocus()
  })

  it('retires the original focus and unfinished draft on a tab round trip', () => {
    const { editor, field } = openFind()
    act(() => vi.advanceTimersToNextFrame())
    fireEvent.compositionStart(field)
    fireEvent.change(field, { target: { value: 'xiangmu' } })
    act(() => {
      useTabStore.setState({ activeTabId: 'other' })
      useTabStore.setState({ activeTabId: 'origin' })
    })
    fireEvent.change(field, { target: { value: '项目' } })
    fireEvent.compositionEnd(field)
    expect(field).toHaveValue('')
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(editor).not.toHaveFocus()
  })

  it('debounces only the committed candidate and cancels the previous pending lookup', () => {
    const highlights = new Map<string, Set<Range>>()
    vi.stubGlobal('CSS', { ...globalThis.CSS, highlights })
    vi.stubGlobal('Highlight', Set)
    render(<><main>pending xiangmu 项目 项目</main><FindInPageModal open onClose={vi.fn()} /></>)
    const result = screen.getByRole('main')
    const scroll = vi.fn()
    Object.defineProperty(result, 'scrollIntoView', { value: scroll })
    const field = screen.getByRole('searchbox', { name: 'Find' })
    act(() => vi.advanceTimersToNextFrame())
    fireEvent.change(field, { target: { value: 'pending' } })
    fireEvent.compositionStart(field)
    fireEvent.change(field, { target: { value: 'xiangmu' } })
    act(() => vi.advanceTimersByTime(250))
    expect(field).toHaveValue('xiangmu')
    expect(scroll).not.toHaveBeenCalled()
    expect(highlights.size).toBe(0)
    fireEvent.change(field, { target: { value: '项目' } })
    fireEvent.compositionEnd(field)
    act(() => vi.advanceTimersByTime(250))
    expect(scroll).toHaveBeenCalledOnce()
    expect(screen.getByRole('status')).toHaveTextContent('1 / 2')
    fireEvent.keyDown(field, { key: 'Enter', shiftKey: true })
    expect(screen.getByRole('status')).toHaveTextContent('2 / 2')
  })

  it('drops an interrupted IME draft on blur and accepts the next ordinary search', () => {
    const search = vi.fn(() => 1)
    const release = registerConversationFindController({ search, navigate: vi.fn(), clear: vi.fn() })
    try {
      const { field } = openFind()
      act(() => vi.advanceTimersToNextFrame())
      fireEvent.compositionStart(field)
      fireEvent.change(field, { target: { value: 'xiangmu' } })
      const other = screen.getByRole('button', { name: 'Elsewhere' })
      act(() => other.focus())
      fireEvent.compositionEnd(field)
      act(() => vi.advanceTimersByTime(250))
      expect(search).not.toHaveBeenCalled()
      expect(other).toHaveFocus()
      field.focus()
      fireEvent.change(field, { target: { value: 'next' } })
      act(() => vi.advanceTimersByTime(250))
      expect(search).toHaveBeenCalledExactlyOnceWith('next', 0)
    } finally {
      act(() => release())
    }
  })

  it('uses the final input when the IME finishes in the same render as the change', () => {
    const search = vi.fn(() => 1)
    const release = registerConversationFindController({ search, navigate: vi.fn(), clear: vi.fn() })
    try {
      const { field } = openFind()
      act(() => vi.advanceTimersToNextFrame())
      fireEvent.compositionStart(field)
      fireEvent.change(field, { target: { value: 'xiangmu' } })
      act(() => {
        fireEvent.compositionEnd(field)
        fireEvent.change(field, { target: { value: '项目' } })
      })
      act(() => vi.advanceTimersByTime(250))
      expect(field).toHaveValue('项目')
      expect(search).toHaveBeenCalledExactlyOnceWith('项目', 0)
    } finally {
      act(() => release())
    }
  })
})

describe('FindInPageModal', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    // The bar's copy is translated; assertions below spell the English strings.
    useSettingsStore.setState({ locale: 'en' })
  })

  it('focuses the named search field and closes on Escape with a query', async () => {
    const close = vi.fn()
    render(<FindInPageModal open onClose={close} />)
    const field = screen.getByRole('searchbox', { name: 'Find' })
    await waitFor(() => expect(field).toHaveFocus())
    fireEvent.change(field, { target: { value: 'match' } })
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('keeps DOM-scoped search for non-chat pages', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
    const highlights = new Map<string, { ranges: Range[]; priority?: number }>()
    class TestHighlight {
      ranges: Range[] = []
      priority?: number

      add(range: Range) {
        this.ranges.push(range)
      }
    }
    vi.stubGlobal('CSS', { highlights })
    vi.stubGlobal('Highlight', TestHighlight)

    render(
      <>
        <main>Settings page searchable value</main>
        <FindInPageModal open onClose={() => {}} />
      </>,
    )

    fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'searchable' } })

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('1 / 1'))
    expect(highlights.get('cc-find-active')?.ranges).toHaveLength(1)
    expect(highlights.get('cc-find-active')?.ranges[0]?.startContainer.parentElement?.tagName).toBe('MAIN')
  })

  it('prefers visible non-chat content while a conversation controller is mounted', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
    const highlights = new Map<string, { ranges: Range[]; priority?: number }>()
    class TestHighlight {
      ranges: Range[] = []

      add(range: Range) {
        this.ranges.push(range)
      }
    }
    vi.stubGlobal('CSS', { highlights })
    vi.stubGlobal('Highlight', TestHighlight)
    const search = vi.fn(() => 3)
    const unregister = registerConversationFindController({ search, navigate: vi.fn(), clear: vi.fn() })

    try {
      render(
        <>
          <aside data-testid="workbench-panel">Workspace panel unique value</aside>
          <div className="chat-scroll-area">Chat content</div>
          <FindInPageModal open onClose={() => {}} />
        </>,
      )

      fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'unique value' } })

      await waitFor(() => expect(screen.getByText('1 / 1')).toBeTruthy())
      expect(search).not.toHaveBeenCalled()
      expect(highlights.get('cc-find-active')?.ranges[0]?.startContainer.parentElement?.tagName).toBe('ASIDE')
    } finally {
      act(() => unregister())
    }
  })

  it('ignores hidden and header text while conversation search is active', async () => {
    vi.stubGlobal('CSS', { highlights: new Map() })
    const search = vi.fn(() => 2)
    const unregister = registerConversationFindController({ search, navigate: vi.fn(), clear: vi.fn() })

    try {
      render(
        <>
          <header>hidden-or-header needle</header>
          <div data-testid="session-terminal-panel" className="hidden">hidden-or-header needle</div>
          <div className="chat-scroll-area">Conversation</div>
          <FindInPageModal open onClose={() => {}} />
        </>,
      )

      fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'hidden-or-header needle' } })

      await waitFor(() => expect(search).toHaveBeenCalledWith('hidden-or-header needle', 0))
      await waitFor(() => expect(screen.getByText('1 / 2')).toBeTruthy())
    } finally {
      act(() => unregister())
    }
  })

  it('refreshes when an auxiliary surface opens and closes', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
    const highlights = new Map<string, { ranges: Range[] }>()
    class TestHighlight {
      ranges: Range[] = []

      add(range: Range) {
        this.ranges.push(range)
      }
    }
    vi.stubGlobal('CSS', { highlights })
    vi.stubGlobal('Highlight', TestHighlight)
    const search = vi.fn(() => 2)
    const unregister = registerConversationFindController({ search, navigate: vi.fn(), clear: vi.fn() })
    const content = (showWorkbench: boolean) => (
      <>
        {showWorkbench ? <aside data-testid="workbench-panel">dynamic auxiliary needle</aside> : null}
        <div className="chat-scroll-area">Conversation</div>
        <FindInPageModal open onClose={() => {}} />
      </>
    )

    try {
      const view = render(content(false))
      fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'dynamic auxiliary needle' } })
      await waitFor(() => expect(screen.getByText('1 / 2')).toBeTruthy())

      view.rerender(content(true))
      await waitFor(() => expect(screen.getByText('1 / 1')).toBeTruthy())
      expect(highlights.get('cc-find-active')?.ranges[0]?.startContainer.parentElement?.tagName).toBe('ASIDE')

      view.rerender(content(false))
      await waitFor(() => expect(screen.getByText('1 / 2')).toBeTruthy())
      expect(search.mock.calls.length).toBeGreaterThan(1)
    } finally {
      act(() => unregister())
    }
  })

  // A list mounting N rows reports N records that all target the list. Checking
  // the list's subtree once per record made a 1,500-row mount spend 1.5s here.
  it('checks each mutated element once per batch while watching for auxiliary surfaces', async () => {
    vi.stubGlobal('CSS', { highlights: new Map() })
    const search = vi.fn(() => 1)
    const unregister = registerConversationFindController({ search, navigate: vi.fn(), clear: vi.fn() })
    try {
      render(<>
        <div data-testid="growing-list" />
        <FindInPageModal open onClose={() => {}} />
      </>)
      fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'needle' } })
      await waitFor(() => expect(search).toHaveBeenCalledWith('needle', 0))

      const list = screen.getByTestId('growing-list')
      const subtreeQueries = vi.spyOn(Element.prototype, 'querySelector')
      try {
        await act(async () => {
          for (let index = 0; index < 200; index += 1) list.appendChild(document.createElement('article'))
          await Promise.resolve()
        })
        expect(subtreeQueries.mock.contexts.filter((context) => context === list)).toHaveLength(1)
      } finally {
        subtreeQueries.mockRestore()
      }
    } finally {
      act(() => unregister())
    }
  })

  it('reruns an open query when the active conversation changes', async () => {
    vi.stubGlobal('CSS', { highlights: new Map() })
    const firstSearch = vi.fn(() => 2)
    const unregisterFirst = registerConversationFindController({
      search: firstSearch,
      navigate: vi.fn(),
      clear: vi.fn(),
    })
    render(<FindInPageModal open onClose={() => {}} />)

    fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'session needle' } })
    await waitFor(() => expect(firstSearch).toHaveBeenCalledWith('session needle', 0))
    await waitFor(() => expect(screen.getByText('1 / 2')).toBeTruthy())

    const secondSearch = vi.fn(() => 4)
    const unregisterSecond = await act(async () => {
      unregisterFirst()
      return registerConversationFindController({
        search: secondSearch,
        navigate: vi.fn(),
        clear: vi.fn(),
      })
    })

    try {
      await waitFor(() => expect(secondSearch).toHaveBeenCalledWith('session needle', 0))
      await waitFor(() => expect(screen.getByText('1 / 4')).toBeTruthy())
    } finally {
      act(() => unregisterSecond())
    }
  })

  it('keeps a single open search with the visible chat, team or folded request', async () => {
    const highlights = new Map<string, Set<Range>>()
    vi.stubGlobal('CSS', { ...globalThis.CSS, highlights })
    vi.stubGlobal('Highlight', Set)
    const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
    const previousChat = useChatStore.getState()
    const previousTab = useTabStore.getState()
    const timestamp = '2026-08-08T07:42:16.666Z'
    const team: TeamWorkbenchSnapshot = {
      version: 'v1', generatedAt: timestamp,
      team: { name: 'sample', leadAgentId: 'lead', leadSessionId: 's', members: [] },
      tasks: [],
      messages: [{ id: 'report', from: 'writer', to: 'lead', recipients: ['lead'], kind: 'direct', text: 'team ochre ochre', timestamp }],
    }
    const messages = Array.from({ length: 21 }, (_, i) => ({ role: 'user', content: i === 7 ? 'request ochre' : 'ordinary' }))
    const call: TraceCallRecord = {
      id: 'p', sessionId: 's', source: 'anthropic', status: 'pending', startedAt: timestamp,
      request: {
        method: 'POST', url: '/messages', headers: {},
        body: { contentType: 'json', bytes: 0, sha256: '', preview: JSON.stringify({ messages }), truncated: false },
      },
    }
    useChatStore.setState({ sessions: { s: {
      ...createDefaultSessionState(), chatState: 'streaming', historyStatus: 'ready',
      messages: [{ id: 'answer', type: 'assistant_text', content: 'chat ochre ochre ochre', timestamp: 1 }],
    } } })
    useTabStore.setState({ activeTabId: 's' })
    const view = (page: 'chat' | 'request' | 'team') => (
      <>
        <div aria-hidden={page === 'team'}>
          <div className={page === 'chat' ? 'contents' : 'hidden'}><MessageList sessionId="s" /></div>
          <div data-testid="session-trajectory-panel" className={page === 'chat' ? 'hidden' : 'flex'}>
            <RawRequestDetail sessionId="s" call={call} />
          </div>
        </div>
        {page === 'team' && <div data-agent-teams-workbench=""><AgentTeamsCommunicationFeed snapshot={team} fill /></div>}
        <FindInPageModal open onClose={() => {}} />
      </>
    )
    const current = () => highlights.get('cc-find-active')?.values().next().value?.startContainer.textContent
    const root = render(view('chat'))
    try {
      fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'ochre' } })
      await waitFor(() => expect(current()).toContain('chat ochre'))
      fireEvent.click(screen.getByRole('button', { name: 'Next match' }))
      expect(screen.getByText('2 / 3')).toBeTruthy()
      root.rerender(view('request'))
      await waitFor(() => expect(current()).toBe('request ochre'))
      expect(screen.getByText('1 / 1')).toBeTruthy()
      const hit = highlights.get('cc-find-active')
      act(() => useChatStore.setState(({ sessions }) => ({
        sessions: { s: {
          ...sessions.s!,
          messages: [...sessions.s!.messages, { id: 'late', type: 'assistant_text', content: 'hidden update ochre', timestamp: 2 }],
        } },
      })))
      await waitFor(() => expect(current()).toBe('request ochre'))
      expect(highlights.get('cc-find-active')).toBe(hit)
      act(() => useTabStore.setState({ activeTabId: 'team' }))
      root.rerender(view('team'))
      await waitFor(() => expect(current()).toContain('team ochre'))
      expect(screen.getByText('1 / 2')).toBeTruthy()
      expect(screen.queryByText('request ochre')).toBeNull()
      act(() => useTabStore.setState({ activeTabId: 's' }))
      root.rerender(view('request'))
      await waitFor(() => expect(current()).toBe('request ochre'))
      root.rerender(view('chat'))
      await waitFor(() => expect(current()).toContain('chat ochre'))
      expect(screen.getByText('1 / 4')).toBeTruthy()
    } finally {
      root.unmount()
      useTabStore.setState(previousTab, true)
      useChatStore.setState(previousChat, true)
      if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scroll)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
      vi.unstubAllGlobals()
    }
  })

  it('drops the chat hit as soon as a trajectory starts loading, even before a detail registers', async () => {
    vi.stubGlobal('CSS', { highlights: new Map() })
    const chat = { search: vi.fn(() => 2), navigate: vi.fn(), clear: vi.fn() }
    const release = registerConversationFindController(chat)
    const view = (loading: boolean) => (
      <>
        <div className={loading ? 'hidden' : 'contents'}>chat</div>
        {loading && <div data-testid="session-trajectory-panel">Loading</div>}
        <FindInPageModal open onClose={() => {}} />
      </>
    )
    const root = render(view(false))
    try {
      const field = screen.getByPlaceholderText('Find')
      fireEvent.change(field, { target: { value: 'ochre' } })
      await screen.findByText('1 / 2')
      root.rerender(view(true))
      fireEvent.keyDown(field, { key: 'Enter' })
      await screen.findByText('0')
      expect(chat.navigate).not.toHaveBeenCalled()
      expect(chat.clear).toHaveBeenCalledTimes(1)
      root.rerender(view(false))
      await screen.findByText('1 / 2')
    } finally {
      root.unmount()
      release()
      vi.unstubAllGlobals()
    }
  })

  it('does not reactivate a closed search after conversation content changes', async () => {
    const highlights = new Map<string, unknown>()
    vi.stubGlobal('CSS', { highlights })
    const search = vi.fn(() => 1)
    const controller = { search, navigate: vi.fn(), clear: vi.fn() }
    const unregister = registerConversationFindController(controller)

    try {
      const view = render(<FindInPageModal open onClose={() => {}} />)
      fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'closed query' } })
      await waitFor(() => expect(search).toHaveBeenCalledWith('closed query', 0))
      const callsBeforeClose = search.mock.calls.length

      view.rerender(<FindInPageModal open={false} onClose={() => {}} />)
      act(() => notifyConversationFindContentChanged(controller))
      await act(async () => Promise.resolve())

      expect(search).toHaveBeenCalledTimes(callsBeforeClose)
      expect(controller.clear).toHaveBeenCalled()
      expect(highlights.size).toBe(0)

      view.rerender(<FindInPageModal open onClose={() => {}} />)
      await waitFor(() => expect((screen.getByPlaceholderText('Find') as HTMLInputElement).value).toBe(''))
      expect(search).toHaveBeenCalledTimes(callsBeforeClose)
    } finally {
      act(() => unregister())
    }
  })
})

describe('FindInPageModal · match stepping', () => {
  function setupHighlights() {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
    const highlights = new Map<string, { ranges: Range[]; priority?: number }>()
    class TestHighlight {
      ranges: Range[] = []
      priority?: number
      add(range: Range) { this.ranges.push(range) }
    }
    vi.stubGlobal('CSS', { highlights })
    vi.stubGlobal('Highlight', TestHighlight)
  }

  beforeEach(() => {
    vi.unstubAllGlobals()
    useSettingsStore.setState({ locale: 'en' })
  })

  it('names every control, none of which shows visible text', async () => {
    setupHighlights()
    render(<><main>alpha</main><FindInPageModal open onClose={() => {}} /></>)

    // These three were icon-only with hardcoded English before; the file had no
    // `useTranslation` at all.
    expect(screen.getByRole('button', { name: 'Previous match' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next match' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Close find bar' })).toBeInTheDocument()
  })

  it('disables stepping until there is something to step through', async () => {
    setupHighlights()
    render(<><main>alpha beta alpha</main><FindInPageModal open onClose={() => {}} /></>)

    expect(screen.getByRole('button', { name: 'Next match' })).toBeDisabled()

    fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'alpha' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next match' })).toBeEnabled())
  })

  it('steps forward and wraps at the last match', async () => {
    setupHighlights()
    render(<><main>alpha beta alpha</main><FindInPageModal open onClose={() => {}} /></>)
    fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'alpha' } })
    await waitFor(() => expect(screen.getByText('1 / 2')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: 'Next match' }))
    await waitFor(() => expect(screen.getByText('2 / 2')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: 'Next match' }))
    await waitFor(() => expect(screen.getByText('1 / 2')).toBeTruthy())
  })

  it('steps backward and wraps at the first match', async () => {
    setupHighlights()
    render(<><main>alpha beta alpha</main><FindInPageModal open onClose={() => {}} /></>)
    fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'alpha' } })
    await waitFor(() => expect(screen.getByText('1 / 2')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: 'Previous match' }))
    await waitFor(() => expect(screen.getByText('2 / 2')).toBeTruthy())
  })

  it('closes from the close button', async () => {
    setupHighlights()
    const onClose = vi.fn()
    render(<><main>alpha</main><FindInPageModal open onClose={onClose} /></>)

    fireEvent.click(screen.getByRole('button', { name: 'Close find bar' }))
    expect(onClose).toHaveBeenCalled()
  })
})
