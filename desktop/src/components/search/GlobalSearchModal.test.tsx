import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import '@testing-library/jest-dom'

import { GlobalSearchModal } from './GlobalSearchModal'
import { Button } from '@/components/ui/Button'
import { Modal } from '@/components/ui/Modal'
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts'
import { useSessionStore } from '../../stores/sessionStore'
import { useTabStore } from '../../stores/tabStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { searchApi } from '../../api/search'
import { sessionsApi } from '../../api/sessions'
import { useSessionRuntimeStore } from '../../stores/sessionRuntimeStore'
import { createDefaultSessionState, mapHistoryMessagesToUiMessages, useChatStore } from '../../stores/chatStore'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'
import { useUIStore } from '../../stores/uiStore'
import { findChatRenderIndex } from '@/lib/trajectory/chatTarget'
import { endConnection } from '@/api/connectionLifetime'
import * as phone from '@/lib/phoneWorkspace'
import { TOUCH_H5_ATTRIBUTE } from '@/lib/touchH5'
import type { SessionListItem } from '../../types/session'
import type { SessionSearchResult } from '../../api/search'

vi.mock('../../api/search', () => ({
  searchApi: { searchSessions: vi.fn() },
}))
vi.mock('../../api/sessions', () => ({
  sessionsApi: { getSummary: vi.fn(), getHistoryPage: vi.fn() },
}))

const mockSearch = vi.mocked(searchApi.searchSessions)

// jsdom does not implement scrollIntoView (used to keep the active row in view).
Element.prototype.scrollIntoView = vi.fn()

function makeSession(id: string, title: string): SessionListItem {
  return {
    id,
    title,
    createdAt: '2026-06-01T00:00:00.000Z',
    modifiedAt: '2026-06-01T00:00:00.000Z',
    messageCount: 2,
    projectPath: 'proj',
    projectRoot: '/home/u/proj',
    workDir: '/home/u/proj',
    workDirExists: true,
  }
}

function makeResult(sessionId: string, title: string, overrides?: Partial<SessionSearchResult>): SessionSearchResult {
  return {
    sessionId,
    title,
    projectPath: 'proj',
    workDir: '/home/u/proj',
    modifiedAt: new Date().toISOString(),
    matchCount: 1,
    matches: [
      { role: 'user', messageId: 'u1', lineNumber: 1, snippet: `${title} body`, highlights: [] },
    ],
    ...overrides,
  }
}

beforeEach(() => {
  useSettingsStore.setState({ locale: 'en' })
  useSessionStore.setState({ sessions: [] })
  useSessionRuntimeStore.setState({ selections: {} })
  vi.mocked(sessionsApi.getSummary).mockReset().mockRejectedValue(new Error('Summary unavailable'))
  useTabStore.setState({ openTab: vi.fn() } as Partial<ReturnType<typeof useTabStore.getState>>)
  mockSearch.mockResolvedValue({ results: [], total: 0, truncated: false })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('GlobalSearchModal', () => {
  it('loops Tab over live results and restores the opener on Escape from the close action', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const navigate = vi.fn()
    function SearchHost() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <Button onClick={() => setOpen(true)}>Search</Button>
          <Button onClick={navigate}>Behind search</Button>
          <GlobalSearchModal open={open} onClose={() => { onClose(); setOpen(false) }} />
        </>
      )
    }
    useSessionStore.setState({ sessions: [makeSession('recent', 'Recent')] })
    render(<SearchHost />)
    const opener = screen.getByRole('button', { name: 'Search' })
    await user.click(opener)
    const input = screen.getByRole('searchbox')
    await waitFor(() => expect(input).toHaveFocus())
    await user.tab({ shift: true })
    expect(screen.getByRole('option')).toHaveFocus()
    await user.tab()
    expect(input).toHaveFocus()
    act(() => useSessionStore.setState({ sessions: [] }))
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledOnce()
    expect(opener).toHaveFocus()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('keeps search open under a nested decision and handles one Escape per layer', async () => {
    const user = userEvent.setup()
    const closeDecision = vi.fn()
    const initialModal = useUIStore.getState().activeModal
    function SearchHost({ decision }: { decision: boolean }) {
      useKeyboardShortcuts()
      const open = useUIStore(state => state.activeModal === 'globalSearch')
      return (
        <>
          <Button onClick={() => useUIStore.getState().openModal('globalSearch')}>Search</Button>
          <GlobalSearchModal open={open} onClose={useUIStore.getState().closeModal} />
          <Modal open={decision} title="Confirm" onClose={closeDecision}>Decision</Modal>
        </>
      )
    }
    try {
      useUIStore.setState({ activeModal: null })
      const view = render(<SearchHost decision={false} />)
      const opener = screen.getByRole('button', { name: 'Search' })
      await user.click(opener)
      const input = screen.getByRole('searchbox')
      await waitFor(() => expect(input).toHaveFocus())
      fireEvent.compositionStart(input)
      fireEvent.keyDown(input, { key: 'Escape' })
      fireEvent.compositionEnd(input)
      expect(input).toHaveFocus()
      view.rerender(<SearchHost decision />)
      const decision = screen.getByRole('dialog', { name: 'Confirm' })
      await user.tab({ shift: true })
      expect(within(decision).getByRole('button')).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(closeDecision).toHaveBeenCalledOnce()
      expect(input).toBeInTheDocument()
      view.rerender(<SearchHost decision={false} />)
      expect(input).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(opener).toHaveFocus()
    } finally {
      cleanup()
      useUIStore.setState({ activeModal: initialModal })
    }
  })

  it('matches project titles and normalized paths locally and opens the project with Enter', () => {
    const onProject = vi.fn()
    const onClose = vi.fn()
    const projects = [
      { key: 'p1', title: '音频 Studio', workDir: 'C:\\work\\Foo' },
      { key: 'p2', title: 'Studio B', workDir: 'C:\\work\\Other' },
    ]
    render(<GlobalSearchModal open onClose={onClose} projects={projects} onProject={onProject} />)
    const input = screen.getByPlaceholderText(/search all chats/i)
    fireEvent.change(input, { target: { value: 'studio work/foo' } })
    expect(screen.getByText('音频 Studio')).toBeVisible()
    expect(screen.queryByText('Studio B')).toBeNull()
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(onProject).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onProject).toHaveBeenCalledWith('p1')
    expect(onClose).toHaveBeenCalledOnce()
    expect(useTabStore.getState().openTab).not.toHaveBeenCalled()
  })

  it('renders nothing when closed', () => {
    render(<GlobalSearchModal open={false} onClose={() => {}} />)
    expect(screen.queryByPlaceholderText(/search all chats/i)).toBeNull()
  })

  it('renders the input and focuses it when open', async () => {
    render(<GlobalSearchModal open onClose={() => {}} />)
    const input = screen.getByPlaceholderText(/search all chats/i)
    await waitFor(() => expect(input).toHaveFocus())
    expect(screen.getByRole('searchbox', { name: /search all chats/i })).toBe(input)
  })

  it('shows recent sessions from the store when the query is empty', () => {
    useSessionStore.setState({ sessions: [makeSession('s1', 'Recent One'), makeSession('s2', 'Recent Two')] })
    render(<GlobalSearchModal open onClose={() => {}} />)

    expect(screen.getByText('Recent chats')).toBeInTheDocument()
    expect(screen.getByText('Recent One')).toBeInTheDocument()
    expect(screen.getByText('Recent Two')).toBeInTheDocument()
    expect(mockSearch).not.toHaveBeenCalled()
  })

  describe('live choices', () => {
    const first = makeSession('a', 'First')
    const second = makeSession('b', 'Second')
    const last = makeSession('c', 'Last')
    const newer = '2026-06-02T00:00:00.000Z'
    const options = () => screen.getAllByRole('option')
    const input = () => screen.getByRole('searchbox')
    const key = (key: string) => fireEvent.keyDown(input(), { key })
    const update = (sessions: SessionListItem[]) => act(() => useSessionStore.setState({ sessions }))

    // 6 activity orders × 3 choices × 4 waiting states × 3 visibility changes.
    it.each(['abc', 'acb', 'bac', 'bca', 'cab', 'cba'])('keeps Enter on the selected chat after refresh %s', order => {
      const items = [first, second, last]
      const refreshed = [...items]
        .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
        .map((item, index) => ({ ...item, modifiedAt: `2026-06-0${6 - index}T00:00:00Z` }))
      const open = vi.mocked(useTabStore.getState().openTab)
      for (const [index, selected] of items.entries()) {
        const other = selected === first ? second : first
        const changes = [
          { sessions: refreshed, expected: [selected.id] },
          { sessions: refreshed.filter(item => item.id !== other.id), expected: [selected.id] },
          { sessions: refreshed.map(item => ({ ...item, archived: item.id === selected.id })), expected: [] },
        ]
        for (const waiting of [undefined, ...items]) {
          const attentionSessionIds = new Set(waiting ? [waiting.id] : [])
          for (const { sessions, expected } of changes) {
            update(items)
            open.mockClear()
            const close = vi.fn()
            const view = render(<GlobalSearchModal open onClose={close} />)
            const field = document.querySelector('input[type="search"]')!
            for (let n = 0; n < index; n++) fireEvent.keyDown(field, { key: 'ArrowDown' })
            update(sessions)
            view.rerender(<GlobalSearchModal open onClose={close} attentionSessionIds={attentionSessionIds} />)
            fireEvent.keyDown(field, { key: 'Enter' })
            const context = `selected=${selected.id}, waiting=${waiting?.id}, visible=${sessions.filter(s => !s.archived).map(s => s.id)}`
            expect(open.mock.calls.map(([id]) => id), context).toEqual(expected)
            view.unmount()
          }
        }
      }
    })

    it('opens the chosen session after live activity changes the order and title', () => {
      update([first, second, last])
      render(<GlobalSearchModal open onClose={vi.fn()} />)
      key('ArrowDown')
      update([{ ...second, title: 'Renamed', modifiedAt: newer }, last, first])
      key('Enter')
      expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith('b', 'Renamed')
    })

    it('defaults once when rows arrive and requires a new choice after an archive and restore', () => {
      const close = vi.fn()
      render(<GlobalSearchModal open onClose={close} />)
      update([first, second])
      expect(input()).toHaveAttribute('aria-activedescendant', options()[0]!.id)
      update([{ ...first, archived: true }, second])
      key('Enter')
      update([first, second])
      key('Enter')
      expect(input()).not.toHaveAttribute('aria-activedescendant')
      expect(screen.queryByRole('option', { selected: true })).toBeNull()
      expect(close).not.toHaveBeenCalled()
      expect(useTabStore.getState().openTab).not.toHaveBeenCalled()
      key('ArrowUp')
      key('Enter')
      expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith('b', 'Second')
    })

    it('invalidates an archived choice even if undo runs before the next render', () => {
      update([first, second])
      render(<GlobalSearchModal open onClose={vi.fn()} />)
      act(() => options()[0]!.focus())
      act(() => {
        useSessionStore.setState({ sessions: [{ ...first, archived: true }, second] })
        useSessionStore.setState({ sessions: [first, second] })
      })
      key('Enter')
      expect(useTabStore.getState().openTab).not.toHaveBeenCalled()
      expect(input()).not.toHaveAttribute('aria-activedescendant')
      expect(input()).toHaveFocus()
      key('ArrowDown')
      key('Enter')
      expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith('a', 'First')
    })

    it('deduplicates waiting rows and fills eight recent slots from the store alone', () => {
      const recent = Array.from({ length: 9 }, (_, i) => makeSession(String(i), 'Recent ' + i))
      update([first, first, { ...second, archived: true }, ...recent])
      const extras = [
        { ...first, title: 'Stale' }, second, last, last, { ...makeSession('d', 'Archived'), archived: true },
        { ...makeSession('e', 'Resolved'), modifiedAt: newer },
      ]
      const view = render(
        <GlobalSearchModal open onClose={vi.fn()} attentionSessionIds={new Set(['a', 'b', 'c', 'd'])} attentionSessions={extras} />,
      )
      expect(screen.getByText('Waiting for you')).toBeVisible()
      expect(screen.getByText('Recent chats')).toBeVisible()
      expect(options().map(option => option.title)).toEqual([
        'First', 'Last', 'Recent 0', 'Recent 1', 'Recent 2', 'Recent 3',
        'Recent 4', 'Recent 5', 'Recent 6', 'Recent 7',
      ])
      view.rerender(<GlobalSearchModal open onClose={vi.fn()} attentionSessions={extras} />)
      expect(screen.queryByText('Waiting for you')).toBeNull()
      expect(options().map(option => option.title)).toEqual([
        'First', 'Recent 0', 'Recent 1', 'Recent 2', 'Recent 3', 'Recent 4', 'Recent 5', 'Recent 6',
      ])
    })

    it('keeps the same focused option across groups, then resets the ordering on a fresh empty query', () => {
      update([first, second, last])
      const view = render(<GlobalSearchModal open onClose={vi.fn()} />)
      const choice = options()[1]!
      const choiceId = choice.id
      act(() => choice.focus())
      update([{ ...last, modifiedAt: newer }, second, first])
      view.rerender(<GlobalSearchModal open onClose={vi.fn()} attentionSessionIds={new Set(['b'])} />)
      expect(options().map(option => option.title)).toEqual(['Second', 'First', 'Last'])
      expect(options()[0]).toBe(choice)
      expect(choice).toHaveFocus()
      expect(choice).toHaveAttribute('aria-selected', 'true')
      expect(input()).toHaveAttribute('aria-activedescendant', choiceId)
      view.rerender(<GlobalSearchModal open onClose={vi.fn()} />)
      expect(options()[1]).toBe(choice)
      expect(choice).toHaveFocus()
      expect(input()).toHaveAttribute('aria-activedescendant', choiceId)
      act(() => input().focus())
      fireEvent.change(input(), { target: { value: 'work' } })
      fireEvent.change(input(), { target: { value: '' } })
      expect(options().map(option => option.title)).toEqual(['Last', 'Second', 'First'])
      key('Enter')
      expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith('c', 'Last')
    })

    it('keeps keyboard focus and pointer selection on the same option', () => {
      update([first, second, last])
      render(<GlobalSearchModal open onClose={vi.fn()} />)
      const [a, b, c] = options()
      act(() => a!.focus())
      fireEvent.keyDown(a!, { key: 'ArrowDown' })
      expect(b).toHaveFocus()
      fireEvent.mouseMove(c!)
      expect(c).toHaveFocus()
      expect(input()).toHaveAttribute('aria-activedescendant', c!.id)
      fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
      expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith('c', 'Last')
    })

    it('uses a fresh summary for a waiting chat outside the store', async () => {
      const close = vi.fn()
      vi.mocked(sessionsApi.getSummary).mockResolvedValueOnce({ ...second, title: 'Verified' })
      render(<GlobalSearchModal open onClose={close} attentionSessionIds={new Set(['b'])} attentionSessions={[second]} />)
      expect(screen.queryByText('Recent chats')).toBeNull()
      await act(async () => { key('Enter') })
      expect(sessionsApi.getSummary).toHaveBeenCalledExactlyOnceWith('b', expect.objectContaining({ timeout: 5000 }))
      expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith('b', 'Verified')
      expect(close).toHaveBeenCalledOnce()
    })

    it('cancels a waiting summary when the visible query is edited, including whitespace', async () => {
      let finish!: (session: SessionListItem) => void
      vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      render(<GlobalSearchModal open onClose={vi.fn()} attentionSessionIds={new Set(['b'])} attentionSessions={[second]} />)
      key('Enter')
      fireEvent.change(input(), { target: { value: ' ' } })
      await act(async () => finish(second))
      expect(useTabStore.getState().openTab).not.toHaveBeenCalled()
      expect(useSessionStore.getState().sessions).toEqual([])
    })

    it('shows a restored host summary without reviving its archived selection', async () => {
      const props = { open: true, onClose: vi.fn(), attentionSessionIds: new Set(['b']) }
      vi.mocked(sessionsApi.getSummary).mockResolvedValueOnce({ ...second, archived: true })
      const view = render(<GlobalSearchModal {...props} attentionSessions={[second]} />)
      await act(async () => { key('Enter') })
      expect(screen.queryByRole('option')).toBeNull()
      view.rerender(<GlobalSearchModal {...props} attentionSessions={[{ ...second, title: 'Restored' }]} />)
      expect(screen.getByText('Restored')).toBeVisible()
      key('Enter')
      expect(sessionsApi.getSummary).toHaveBeenCalledOnce()
      expect(input()).not.toHaveAttribute('aria-activedescendant')
    })

    it.each(['archived', 'wrong id', 'offline', 'resolved'])('rejects a stale waiting summary (%s)', async reason => {
      update([first])
      const close = vi.fn()
      let finish!: () => void
      vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(new Promise((resolve, reject) => {
        finish = () => {
          if (reason === 'offline') reject(new Error('Offline'))
          else resolve(reason === 'wrong id' ? last : { ...second, archived: reason === 'archived' })
        }
      }))
      const view = render(<GlobalSearchModal open onClose={close} attentionSessionIds={new Set(['b'])} attentionSessions={[second]} />)
      fireEvent.click(screen.getByText('Second'))
      if (reason === 'resolved') {
        view.rerender(<GlobalSearchModal open onClose={close} attentionSessions={[second]} />)
        expect(vi.mocked(sessionsApi.getSummary).mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      }
      await act(async () => finish())
      if (reason === 'offline') {
        expect(screen.getByRole('alert')).toBeVisible()
        expect(screen.getByRole('searchbox')).toHaveAccessibleDescription('Failed to load session history.')
      } else {
        expect(screen.queryByText('Second')).toBeNull()
        key('Enter')
      }
      expect(useTabStore.getState().openTab).not.toHaveBeenCalled()
      expect(useSessionStore.getState().sessions).toEqual([first])
      expect(close).not.toHaveBeenCalled()
    })

    it('retains the local project identity across a reorder and clears it if the project vanishes', () => {
      const projects = [{ key: 'a', title: 'Local A' }, { key: 'b', title: 'Local B' }]
      const onProject = vi.fn()
      const close = vi.fn()
      const view = render(<GlobalSearchModal open onClose={close} projects={projects} onProject={onProject} />)
      fireEvent.change(input(), { target: { value: 'local' } })
      key('ArrowDown')
      const project = options()[1]!
      const id = project.id
      view.rerender(<GlobalSearchModal open onClose={close} projects={[...projects].reverse()} onProject={onProject} />)
      expect(project).toHaveAttribute('aria-selected', 'true')
      expect(input()).toHaveAttribute('aria-activedescendant', id)
      view.rerender(<GlobalSearchModal open onClose={close} projects={projects.slice(0, 1)} onProject={onProject} />)
      key('Enter')
      expect(onProject).not.toHaveBeenCalled()
      expect(close).not.toHaveBeenCalled()
      key('ArrowDown')
      key('Enter')
      expect(onProject).toHaveBeenCalledExactlyOnceWith('a')
    })

    it('drops the previous host’s empty selection and IME state, even for the same IDs', () => {
      update([first, second])
      render(<GlobalSearchModal open onClose={vi.fn()} />)
      key('ArrowDown')
      fireEvent.compositionStart(input())
      key('ArrowUp')
      key('Enter')
      expect(useTabStore.getState().openTab).not.toHaveBeenCalled()
      act(() => {
        endConnection()
        useSessionStore.setState({ sessions: [{ ...first, title: 'New host' }, second] })
      })
      key('Enter')
      expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith('a', 'New host')
    })

    it('keeps a title hit distinct from a project with a colliding key and ignores an archived hit on restore', async () => {
      const project = { key: 'a', title: 'Local A' }
      const session = makeSession('project:a', 'Chat')
      const close = vi.fn()
      const onProject = vi.fn()
      update([session])
      mockSearch.mockResolvedValueOnce({
        results: [makeResult(session.id, 'Chat', { matches: [] })], total: 1, truncated: false,
      })
      const view = render(<GlobalSearchModal open onClose={close} onProject={onProject} />)
      fireEvent.change(input(), { target: { value: 'local' } })
      await screen.findByText('Chat')
      const chat = screen.getByRole('option', { selected: true })
      const id = chat.id
      view.rerender(<GlobalSearchModal open onClose={close} projects={[project]} onProject={onProject} />)
      expect(options()[1]).toBe(chat)
      expect(input()).toHaveAttribute('aria-activedescendant', id)
      expect(chat).toHaveAttribute('aria-selected', 'true')
      update([{ ...session, archived: true }])
      update([session])
      key('Enter')
      expect(close).not.toHaveBeenCalled()
      expect(onProject).not.toHaveBeenCalled()
      expect(useTabStore.getState().openTab).not.toHaveBeenCalled()
    })
  })

  it('filters archived sessions before the recent limit and keeps an open archive intact', () => {
    const archived = { ...makeSession('archive', 'Open archive'), archived: true }
    const ordinary = Array.from({ length: 8 }, (_, index) => makeSession(String(index), 'Recent ' + index))
    useSessionStore.setState({ sessions: [archived, ...ordinary] })
    render(<GlobalSearchModal open onClose={vi.fn()} />)
    expect(screen.queryByText(archived.title)).not.toBeInTheDocument()
    expect(screen.getByText('Recent 7')).toBeVisible()
    expect(useSessionStore.getState().sessions).toContain(archived)
  })

  it('hides archived hits from older hosts and reacts to archive changes while open', async () => {
    const archived = { ...makeSession('old', 'Archived'), archived: true }
    const live = makeSession('live', 'Still live')
    useSessionStore.setState({ sessions: [archived, live] })
    const marked = { ...makeResult('unknown', 'Archived elsewhere'), archived: true }
    mockSearch.mockResolvedValueOnce({ results: [makeResult('old', 'Archived'), marked, makeResult('live', 'Still live')], total: 3, truncated: false })
    render(<GlobalSearchModal open onClose={vi.fn()} />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'body' } })
    await screen.findByText('Still live')
    expect(screen.queryByText('Archived')).not.toBeInTheDocument()
    expect(screen.queryByText('Archived elsewhere')).not.toBeInTheDocument()
    act(() => useSessionStore.setState({ sessions: [archived, { ...live, archived: true }] }))
    expect(screen.getByText('No matches found')).toBeVisible()
    act(() => useSessionStore.setState({ sessions: [archived, live] }))
    expect(screen.getByText('Still live')).toBeVisible()
  })

  it.each(['summary', 'store', 'failure'])('drops a hit archived during summary lookup (%s)', async (source) => {
    const summary = makeSession('late', 'Pending hit')
    const archived = { ...summary, archived: true }
    let finish!: () => void
    vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(new Promise((resolve, reject) => {
      finish = () => {
        if (source === 'failure') reject(new Error('Offline'))
        else resolve(source === 'summary' ? archived : summary)
      }
    }))
    mockSearch.mockResolvedValueOnce({ results: [makeResult(summary.id, summary.title)], total: 1, truncated: false })
    const close = vi.fn()
    render(<GlobalSearchModal open onClose={close} />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'body' } })
    fireEvent.click(await screen.findByText(summary.title))
    if (source !== 'summary') act(() => useSessionStore.setState({ sessions: [archived] }))
    await act(async () => { finish() })
    expect(useTabStore.getState().openTab).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    expect(screen.getByText('No matches found')).toBeVisible()
  })

  it('keeps the search, close and recent actions reachable on touch', () => {
    document.documentElement.setAttribute(TOUCH_H5_ATTRIBUTE, 'true')
    try {
      useSessionStore.setState({ sessions: [makeSession('legacy', 'Long title '.repeat(40))] })
      render(<GlobalSearchModal open onClose={vi.fn()} />)
      expect(screen.getByRole('searchbox')).toHaveClass('h-11')
      expect(screen.getByRole('button', { name: 'Close' })).toHaveClass('h-11', 'w-11')
      expect(screen.getByRole('option')).toHaveClass('min-h-11')
    } finally {
      document.documentElement.removeAttribute(TOUCH_H5_ATTRIBUTE)
    }
  })

  it('debounces input and calls searchApi once with the latest query', async () => {
    vi.useFakeTimers()
    try {
      render(<GlobalSearchModal open onClose={() => {}} />)
      const input = screen.getByPlaceholderText(/search all chats/i)
      fireEvent.change(input, { target: { value: 'a' } })
      fireEvent.change(input, { target: { value: 'ab' } })
      fireEvent.change(input, { target: { value: 'abc' } })
      expect(mockSearch).not.toHaveBeenCalled()

      await act(async () => {
        vi.advanceTimersByTime(300)
        await Promise.resolve()
      })

      expect(mockSearch).toHaveBeenCalledTimes(1)
      expect(mockSearch).toHaveBeenCalledWith(
        'abc',
        expect.objectContaining({
          limit: expect.any(Number),
          matchesPerSession: 3,
        }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('searches again when an edit is undone within the debounce interval', async () => {
    vi.useFakeTimers()
    try {
      mockSearch.mockResolvedValue({ results: [makeResult('chat', 'Restored result')], total: 1, truncated: false })
      render(<GlobalSearchModal open onClose={vi.fn()} />)
      const input = screen.getByRole('searchbox')
      fireEvent.change(input, { target: { value: 'abc' } })
      await act(async () => { await vi.advanceTimersByTimeAsync(300) })
      expect(screen.getByText('Restored result')).toBeVisible()
      fireEvent.change(input, { target: { value: 'abcd' } })
      fireEvent.change(input, { target: { value: 'abc' } })
      await act(async () => { await vi.advanceTimersByTimeAsync(300) })
      expect(screen.getByText('Restored result')).toBeVisible()
      expect(screen.queryByRole('status')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders results with real title, match count and role badges', async () => {
    mockSearch.mockResolvedValue({
      results: [
        makeResult('s1', 'My Session', {
          matchCount: 3,
          matches: [
            { role: 'user', messageId: 'u1', lineNumber: 1, snippet: 'hello WORLD foo', highlights: [{ start: 6, end: 11 }] },
            { role: 'assistant', messageId: 'a1', lineNumber: 2, snippet: 'assistant reply here', highlights: [] },
          ],
        }),
      ],
      total: 1,
      truncated: false,
    })

    render(<GlobalSearchModal open onClose={() => {}} />)
    fireEvent.change(screen.getByPlaceholderText(/search all chats/i), { target: { value: 'world' } })

    await screen.findByText('My Session')
    expect(screen.getByText('3 matches')).toBeInTheDocument()
    expect(screen.getByText('You')).toBeInTheDocument()
    expect(screen.getByText('Assistant')).toBeInTheDocument()

    const mark = screen.getByText('WORLD')
    expect(mark.tagName).toBe('MARK')
  })

  it('opens the active result on Enter and closes the modal', async () => {
    const openTab = vi.fn()
    useTabStore.setState({ openTab } as Partial<ReturnType<typeof useTabStore.getState>>)
    const onClose = vi.fn()
    mockSearch.mockResolvedValue({
      results: [makeResult('s1', 'Session One'), makeResult('s2', 'Session Two')],
      total: 2,
      truncated: false,
    })

    render(<GlobalSearchModal open onClose={onClose} />)
    const input = screen.getByPlaceholderText(/search all chats/i)
    fireEvent.change(input, { target: { value: 'x' } })
    await screen.findByText('Session One')

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(openTab).toHaveBeenCalledWith('s2', 'Session Two'))
    expect(onClose).toHaveBeenCalled()
  })

  it('opens a result on click', async () => {
    const openTab = vi.fn()
    useTabStore.setState({ openTab } as Partial<ReturnType<typeof useTabStore.getState>>)
    const onClose = vi.fn()
    mockSearch.mockResolvedValue({ results: [makeResult('s1', 'Clickable')], total: 1, truncated: false })

    render(<GlobalSearchModal open onClose={onClose} />)
    fireEvent.change(screen.getByPlaceholderText(/search all chats/i), { target: { value: 'x' } })
    fireEvent.click(await screen.findByText('Clickable'))

    await waitFor(() => expect(openTab).toHaveBeenCalledWith('s1', 'Clickable'))
    expect(onClose).toHaveBeenCalled()
  })

  describe('message navigation', () => {
    const session = makeSession('chat', 'Matching chat')
    const first = { id: 'first', type: 'user' as const, content: 'Repeated text', timestamp: session.createdAt }
    const second = { ...first, id: 'second', type: 'assistant' as const, content: [{ type: 'text', text: 'Repeated text' }] }
    const hit = makeResult(session.id, session.title, {
      matchCount: 2,
      matches: [
        { role: 'user', messageId: first.id, lineNumber: 4, snippet: 'Repeated text', highlights: [] },
        { role: 'assistant', messageId: second.id, lineNumber: 9, snippet: 'Repeated text', highlights: [] },
      ],
    })
    const page = (nextCursor: string | null) => ({
      nextCursor, hasMore: !!nextCursor, historyComplete: !nextCursor, sourceVersion: 'v1',
      scannedBytes: 40, omittedOversizedEntries: 0,
    })
    const ready = () => ({
      ...createDefaultSessionState(), connectionState: 'connected' as const,
      historyStatus: 'ready' as const, historyHydrated: true,
      messages: mapHistoryMessagesToUiMessages([first, second]),
    })

    beforeEach(() => {
      const previous = useUIStore.getState().sidebarOpen
      useUIStore.getState().setSidebarOpen(true)
      useSessionStore.setState({ sessions: [session] })
      useTabStore.setState({ activeTabId: session.id, openTab: vi.fn(id => useTabStore.setState({ activeTabId: id })) })
      useTrajectoryViewStore.setState({ nav: null, modes: {} })
      useChatStore.setState({ sessions: { chat: ready() } })
      vi.mocked(sessionsApi.getHistoryPage).mockReset()
      mockSearch.mockResolvedValue({ results: [hit], total: 1, truncated: false })
      return () => {
        cleanup()
        useUIStore.getState().setSidebarOpen(previous)
        useChatStore.setState({ sessions: {} })
        useTabStore.setState({ activeTabId: null })
        useTrajectoryViewStore.setState({ nav: null, modes: {} })
      }
    })

    async function search() {
      const close = vi.fn()
      const view = render(<GlobalSearchModal open onClose={close} />)
      const input = screen.getByRole('searchbox')
      fireEvent.change(input, { target: { value: 'Repeated' } })
      await screen.findByText(session.title)
      return { ...view, input, close }
    }

    it.each(['keyboard', 'phone'])('reveals the selected duplicate by transcript ID with the %s', async (inputMode) => {
      const mobile = inputMode === 'phone'
      if (mobile) {
        document.documentElement.setAttribute(TOUCH_H5_ATTRIBUTE, 'true')
        vi.stubGlobal('matchMedia', (media: string) => ({ matches: true, media }))
        vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
      }
      try {
        useTrajectoryViewStore.setState({ modes: { chat: 'trajectory' } })
        const { input, close } = await search()
        const options = screen.getAllByRole('option')
        expect(options).toHaveLength(2)
        expect(input).toHaveAttribute('aria-controls', screen.getByRole('listbox').id)
        if (mobile) {
          const option = screen.getByRole('option', { name: /Assistant.*Repeated text/ })
          expect(option).toHaveClass('min-h-11')
          fireEvent.click(option)
        } else {
          fireEvent.keyDown(input, { key: 'ArrowDown' })
          expect(input).toHaveAttribute('aria-activedescendant', options[1]!.id)
          expect(options[1]).toHaveAttribute('aria-selected', 'true')
          fireEvent.keyDown(input, { key: 'Enter' })
        }
        expect(close).toHaveBeenCalledOnce()
        const { nav, modes } = useTrajectoryViewStore.getState()
        expect(nav).toMatchObject({ sessionId: 'chat', to: 'chat', target: { uuids: ['second'] } })
        expect(modes.chat).toBe('chat')
        const items = ready().messages.map(message => ({ kind: 'message' as const, message }))
        expect(nav?.to === 'chat' && findChatRenderIndex(items, nav.target)).toBe(1)
        expect(useUIStore.getState().sidebarOpen).toBe(!mobile)
        expect(sessionsApi.getHistoryPage).not.toHaveBeenCalled()
      } finally {
        if (mobile) {
          vi.mocked(phone.getPhoneWorkspace).mockRestore()
          vi.unstubAllGlobals()
          document.documentElement.removeAttribute(TOUCH_H5_ATTRIBUTE)
        }
      }
    })

    it('waits for the selected chat to load after closing, then follows sparse older pages once', async () => {
      useSessionStore.setState({ sessions: [] })
      useTabStore.setState({ activeTabId: 'other' })
      useChatStore.setState({ sessions: { other: ready() } })
      vi.mocked(sessionsApi.getSummary).mockResolvedValueOnce(session)
      vi.mocked(sessionsApi.getHistoryPage)
        .mockResolvedValueOnce({ messages: [], page: page('older') })
        .mockResolvedValueOnce({ messages: [first], page: page(null) })
      const { rerender, close } = await search()
      await act(async () => { fireEvent.click(screen.getByText(session.title)) })
      expect(close).toHaveBeenCalledOnce()
      rerender(<GlobalSearchModal open={false} onClose={close} />)
      act(() => useChatStore.setState({ sessions: { chat: { ...ready(), historyStatus: 'loading', messages: [] } } }))
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
      expect(sessionsApi.getHistoryPage).not.toHaveBeenCalled()
      await act(async () => useChatStore.setState({ sessions: { chat: {
        ...ready(), messages: mapHistoryMessagesToUiMessages([second]), historyWindowed: true, historyPage: page('first-page'),
      } } }))
      expect(vi.mocked(sessionsApi.getHistoryPage).mock.calls.map(([id, options]) => [id, options?.cursor]))
        .toEqual([['chat', 'first-page'], ['chat', 'older']])
      expect(useTrajectoryViewStore.getState().nav).toMatchObject({ to: 'chat', sessionId: 'chat', target: { uuids: ['first'] } })
      expect(useChatStore.getState().sessions.chat?.messages).toHaveLength(2)
    })

    it('follows advancing history cursors beyond the trajectory page budget', async () => {
      useChatStore.setState({ sessions: { chat: { ...ready(), messages: [], historyWindowed: true, historyPage: page('41') } } })
      vi.mocked(sessionsApi.getHistoryPage).mockImplementation(async (_id, request) => {
        const remaining = Number(request?.cursor)
        return remaining > 1
          ? { messages: [], page: page(String(remaining - 1)) }
          : { messages: [first], page: page(null) }
      })
      await search()
      await act(async () => { fireEvent.click(screen.getByText(session.title)) })
      expect(sessionsApi.getHistoryPage).toHaveBeenCalledTimes(41)
      expect(useTrajectoryViewStore.getState().nav).toMatchObject({ sessionId: 'chat', target: { uuids: ['first'] } })
    })

    it('waits for a successful history assembly longer than one request timeout', async () => {
      useChatStore.setState({ sessions: { chat: { ...ready(), historyStatus: 'loading', messages: [] } } })
      await search()
      vi.useFakeTimers()
      try {
        fireEvent.click(screen.getByText(session.title))
        act(() => { vi.advanceTimersByTime(121_000) })
        act(() => useChatStore.setState({ sessions: { chat: ready() } }))
        expect(useTrajectoryViewStore.getState().nav).toMatchObject({ sessionId: 'chat', target: { uuids: ['first'] } })
        expect(sessionsApi.getHistoryPage).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('locates a loaded match even when the old host cannot supply a summary', async () => {
      useSessionStore.setState({ sessions: [] })
      const { input } = await search()
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }) })
      expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith(session.id, session.title)
      expect(useTrajectoryViewStore.getState().nav).toMatchObject({ to: 'chat', target: { uuids: ['first'] } })
    })

    it('shares one pending summary across clicks in the same chat and reveals the last hit', async () => {
      useSessionStore.setState({ sessions: [] })
      let finish!: (summary: SessionListItem) => void
      vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      const { close } = await search()
      fireEvent.click(screen.getByText(session.title))
      fireEvent.click(screen.getByRole('option', { name: /Assistant.*Repeated text/ }))
      await act(async () => finish(session))
      expect(sessionsApi.getSummary).toHaveBeenCalledOnce()
      expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith(session.id, session.title)
      expect(useTrajectoryViewStore.getState().nav).toMatchObject({ target: { uuids: ['second'] } })
      expect(close).toHaveBeenCalledOnce()
    })

    it.each([true, false])('waits for a reopened tab even when its disconnected cache contains the hit (%s)', async cached => {
      useTabStore.setState({ activeTabId: 'other' })
      useChatStore.setState({ sessions: { chat: {
        ...ready(), connectionState: 'disconnected', messages: mapHistoryMessagesToUiMessages([cached ? first : second]),
      } } })
      await search()
      fireEvent.click(screen.getByText(session.title))
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
      act(() => useChatStore.setState({ sessions: { chat: ready() } }))
      expect(useTrajectoryViewStore.getState().nav).toMatchObject({ sessionId: 'chat', target: { uuids: ['first'] } })
    })

    it('keeps a title-only result usable without requesting history or selecting a message', async () => {
      mockSearch.mockResolvedValueOnce({ results: [{ ...hit, matches: [] }], total: 1, truncated: false })
      const { input, close } = await search()
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith(session.id, session.title)
      expect(close).toHaveBeenCalledOnce()
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
      expect(sessionsApi.getHistoryPage).not.toHaveBeenCalled()
    })

    it.each([null, 'missing', 'second'])('opens the chat without guessing a row from text or JSONL offset for %s', async messageId => {
      const match = { ...hit.matches[0]!, messageId, lineNumber: 1 }
      mockSearch.mockResolvedValueOnce({ results: [{ ...hit, matches: [match] }], total: 1, truncated: false })
      await search()
      fireEvent.click(screen.getByText(session.title))
      expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith(session.id, session.title)
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
      expect(sessionsApi.getHistoryPage).not.toHaveBeenCalled()
    })

    it('rejects a stale summary from another connection even for an identical session ID', async () => {
      useSessionStore.setState({ sessions: [] })
      let finish!: (summary: SessionListItem) => void
      vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      await search()
      fireEvent.click(screen.getByText(session.title))
      act(() => endConnection())
      await act(async () => finish(session))
      expect(useTabStore.getState().openTab).not.toHaveBeenCalled()
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
    })

    it('ignores clicks on old results during a device change before the dialog repaints', async () => {
      const { close } = await search()
      const oldResult = screen.getByText(session.title)
      act(() => {
        endConnection()
        fireEvent.click(oldResult)
      })
      expect(useTabStore.getState().openTab).not.toHaveBeenCalled()
      expect(sessionsApi.getSummary).not.toHaveBeenCalled()
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
      expect(close).not.toHaveBeenCalled()
    })

    it('does not change the new device view when opening a tab ends the connection', async () => {
      useTrajectoryViewStore.setState({ modes: { chat: 'trajectory' } })
      useTabStore.setState({ openTab: vi.fn(() => endConnection()) })
      const { close } = await search()
      fireEvent.click(screen.getByText(session.title))
      expect(useTrajectoryViewStore.getState().modes.chat).toBe('trajectory')
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
      expect(close).not.toHaveBeenCalled()
    })

    it('does not steal focus from a tab selected while the summary was pending', async () => {
      useSessionStore.setState({ sessions: [] })
      let finish!: (summary: SessionListItem) => void
      vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      const { close } = await search()
      fireEvent.click(screen.getByText(session.title))
      act(() => {
        useTabStore.setState({ activeTabId: 'other' })
        useTabStore.setState({ activeTabId: session.id })
      })
      await act(async () => finish(session))
      expect(vi.mocked(sessionsApi.getSummary).mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      expect(useTabStore.getState().openTab).not.toHaveBeenCalled()
      expect(useSessionStore.getState().sessions).toEqual([])
      expect(close).not.toHaveBeenCalled()
    })

    it.each(['removed', 'disconnected', 'error'])('drops a pending hit when the loading chat is %s even if its ID is reused', async reason => {
      useChatStore.setState({ sessions: { chat: { ...ready(), historyStatus: 'loading', messages: [] } } })
      await search()
      fireEvent.click(screen.getByText(session.title))
      act(() => {
        if (reason === 'removed') useChatStore.setState({ sessions: {} })
        if (reason === 'error') useChatStore.setState({ sessions: { chat: { ...ready(), historyStatus: 'error' } } })
        if (reason === 'disconnected') useChatStore.setState({ sessions: { chat: { ...ready(), connectionState: 'disconnected' } } })
      })
      act(() => useChatStore.setState({ sessions: { chat: ready() } }))
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
    })

    it('does not request older pages to resolve an already loaded UUID with the wrong role', async () => {
      useChatStore.setState({ sessions: { chat: { ...ready(), historyWindowed: true, historyPage: page('older') } } })
      const match = { ...hit.matches[0]!, messageId: second.id }
      mockSearch.mockResolvedValueOnce({ results: [{ ...hit, matches: [match] }], total: 1, truncated: false })
      await search()
      await act(async () => { fireEvent.click(screen.getByText(session.title)) })
      expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith(session.id, session.title)
      expect(sessionsApi.getHistoryPage).not.toHaveBeenCalled()
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
    })

    it('does not open or navigate to a mismatched summary', async () => {
      useSessionStore.setState({ sessions: [] })
      vi.mocked(sessionsApi.getSummary).mockResolvedValueOnce(makeSession('other', 'Another chat'))
      const { close } = await search()
      await act(async () => { fireEvent.click(screen.getByText(session.title)) })
      expect(useTabStore.getState().openTab).not.toHaveBeenCalled()
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
      expect(close).not.toHaveBeenCalled()
    })

    it('targets the matching text block when a tool separates two replies with the same UUID', async () => {
      const messages = mapHistoryMessagesToUiMessages([{ ...second, content: [
        { type: 'text', text: 'Earlier block' },
        { type: 'tool_use', id: 'read', name: 'Read', input: {} },
        { type: 'text', text: 'Repeated\ntext' },
      ] }])
      useChatStore.setState({ sessions: { chat: { ...ready(), messages } } })
      await search()
      fireEvent.click(screen.getAllByText('Repeated text')[1]!)
      const { nav } = useTrajectoryViewStore.getState()
      expect(nav?.to === 'chat' && findChatRenderIndex(messages.map(message => ({ kind: 'message', message })), nav.target)).toBe(2)
    })

    it.each([second.id, null])('tracks the exact segment across project insertion and removal of an earlier hit (%s)', async messageId => {
      const messages = mapHistoryMessagesToUiMessages([{ ...second, content: [
        { type: 'text', text: 'Repeated intro' },
        { type: 'tool_use', id: 'read', name: 'Read', input: {} },
        { type: 'text', text: 'Repeated ending' },
      ] }])
      useChatStore.setState({ sessions: { chat: { ...ready(), messages } } })
      const other = makeSession('other', 'Another chat')
      const matches = ['Repeated intro', 'Repeated ending'].map(snippet => ({ ...hit.matches[1]!, messageId, snippet }))
      mockSearch.mockResolvedValueOnce({
        results: [makeResult(other.id, other.title), { ...hit, matches }], total: 2, truncated: false,
      })
      const { input, rerender, close } = await search()
      const ending = screen.getByRole('option', { name: /Matching chat.*Repeated ending/ })
      const id = ending.id
      fireEvent.keyDown(input, { key: 'ArrowDown' })
      fireEvent.keyDown(input, { key: 'ArrowDown' })
      act(() => useSessionStore.setState({ sessions: [session, { ...other, archived: true }] }))
      expect(ending).toHaveAttribute('aria-selected', 'true')
      expect(input).toHaveAttribute('aria-activedescendant', id)
      rerender(<GlobalSearchModal open onClose={close} projects={[{ key: 'path', title: 'Repeated project' }]} />)
      expect(screen.getByRole('option', { selected: true })).toBe(ending)
      expect(ending).toHaveAccessibleName(/Matching chat.*Repeated ending/)
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith(session.id, session.title)
      const { nav } = useTrajectoryViewStore.getState()
      if (messageId) {
        expect(nav?.to === 'chat' && findChatRenderIndex(messages.map(message => ({ kind: 'message', message })), nav.target)).toBe(2)
      } else {
        expect(nav).toBeNull()
        expect(sessionsApi.getHistoryPage).not.toHaveBeenCalled()
      }
    })

    it('keeps the exact same-line hit when an IME refresh returns the segments in reverse order', async () => {
      const matches = ['Repeated intro', 'Repeated ending'].map(snippet => ({ ...hit.matches[1]!, snippet }))
      mockSearch
        .mockResolvedValueOnce({ results: [{ ...hit, matches }], total: 1, truncated: false })
        .mockResolvedValueOnce({ results: [{ ...hit, matches: [...matches].reverse() }], total: 1, truncated: false })
      const { input } = await search()
      fireEvent.keyDown(input, { key: 'ArrowDown' })
      const selected = screen.getByRole('option', { selected: true })
      const id = selected.id
      fireEvent.compositionStart(input)
      fireEvent.compositionEnd(input)
      await waitFor(() => expect(screen.getAllByRole('option')[0]).toHaveTextContent('Repeated ending'))
      expect(screen.getByRole('option', { selected: true })).toBe(selected)
      expect(selected).toHaveTextContent('Repeated ending')
      expect(input).toHaveAttribute('aria-activedescendant', id)
    })

    it.each(['archive', 'tab', 'device', 'new search', 'unmount'])('drops pending navigation after %s changes during pagination', async change => {
      useChatStore.setState({ sessions: { chat: { ...ready(), messages: [], historyWindowed: true, historyPage: page('older') } } })
      let finish!: () => void
      vi.mocked(sessionsApi.getHistoryPage).mockReturnValueOnce(new Promise(resolve => {
        finish = () => resolve({ messages: [first], page: page('next') })
      }))
      const { close, rerender, unmount } = await search()
      fireEvent.click(screen.getByText(session.title))
      rerender(<GlobalSearchModal open={false} onClose={close} />)
      expect(sessionsApi.getHistoryPage).toHaveBeenCalledOnce()
      const replacement = { ...ready(), messages: mapHistoryMessagesToUiMessages([second]), historyPage: page('older') }
      if (change === 'device') act(() => {
        endConnection()
        useChatStore.setState({ sessions: { chat: replacement } })
      })
      if (change === 'archive') act(() => useSessionStore.setState({ sessions: [{ ...session, archived: true }] }))
      if (change === 'tab') act(() => {
        useTabStore.setState({ activeTabId: 'other' })
        useTabStore.setState({ activeTabId: session.id })
      })
      if (change === 'new search') rerender(<GlobalSearchModal open onClose={close} />)
      if (change === 'unmount') unmount()
      await act(async () => finish())
      if (change === 'device') expect(useChatStore.getState().sessions.chat).toBe(replacement)
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
      expect(sessionsApi.getHistoryPage).toHaveBeenCalledOnce()
    })

    it('stops on a repeated cursor and does not replay a missing hit on later history changes', async () => {
      const chat = { ...ready(), messages: [], historyWindowed: true, historyPage: page('older') }
      useChatStore.setState({ sessions: { chat } })
      vi.mocked(sessionsApi.getHistoryPage).mockResolvedValueOnce({ messages: [], page: page('older') })
      await search()
      await act(async () => { fireEvent.click(screen.getByText(session.title)) })
      expect(sessionsApi.getHistoryPage).toHaveBeenCalledOnce()
      act(() => useChatStore.setState({ sessions: { chat: ready() } }))
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
    })

    it('finds a hit appended by a live update while an older page is pending', async () => {
      const messages = mapHistoryMessagesToUiMessages([second])
      useChatStore.setState({ sessions: { chat: { ...ready(), messages, historyWindowed: true, historyPage: page('older') } } })
      let finish!: () => void
      vi.mocked(sessionsApi.getHistoryPage).mockReturnValueOnce(new Promise(resolve => {
        finish = () => resolve({ messages: [], page: page('next') })
      }))
      await search()
      fireEvent.click(screen.getByText(session.title))
      const chat = useChatStore.getState().sessions.chat!
      act(() => useChatStore.setState({ sessions: { chat: {
        ...chat, messages: [...messages, ...mapHistoryMessagesToUiMessages([first])],
      } } }))
      await act(async () => finish())
      expect(sessionsApi.getHistoryPage).toHaveBeenCalledOnce()
      expect(useTrajectoryViewStore.getState().nav).toMatchObject({ target: { uuids: ['first'] } })
    })

    it('withdraws an unconsumed jump when the chat history is cleared', async () => {
      await search()
      fireEvent.click(screen.getByText(session.title))
      expect(useTrajectoryViewStore.getState().nav?.sessionId).toBe(session.id)
      act(() => useChatStore.getState().clearMessages(session.id))
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
    })

    it('withdraws an unconsumed search jump on tab switch and preserves a newer jump', async () => {
      const { input, unmount } = await search()
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(useTrajectoryViewStore.getState().nav?.sessionId).toBe(session.id)
      act(() => useTabStore.setState({ activeTabId: 'other' }))
      expect(useTrajectoryViewStore.getState().nav).toBeNull()
      act(() => useTabStore.setState({ activeTabId: session.id }))
      fireEvent.keyDown(input, { key: 'Enter' })
      act(() => useTrajectoryViewStore.getState().revealInChat(session.id, { uuids: ['other'] }))
      unmount()
      expect(useTrajectoryViewStore.getState().nav).toMatchObject({ target: { uuids: ['other'] } })
    })
  })

  it.each([false, true])('hydrates a search hit before opening without overriding a later confirmed runtime choice (%s)', async (switchRuntime) => {
    const summary = {
      ...makeSession('old-search-hit', 'Authoritative history title'),
      runtimeProviderId: 'history-provider',
      runtimeModelId: 'history-model',
      permissionMode: 'plan',
    }
    let resolveSummary!: (value: SessionListItem) => void
    const summaryPromise = new Promise<SessionListItem>((resolve) => { resolveSummary = resolve })
    vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(summaryPromise)
    const onClose = vi.fn()
    let observedMetadata: unknown
    const openTab = vi.fn(() => {
      observedMetadata = {
        session: useSessionStore.getState().sessions.find((session) => session.id === summary.id),
        runtime: useSessionRuntimeStore.getState().selections[summary.id],
      }
    })
    useTabStore.setState({ openTab })
    mockSearch.mockResolvedValue({ results: [makeResult(summary.id, 'Search projection title')], total: 1, truncated: false })
    render(<GlobalSearchModal open onClose={onClose} />)
    fireEvent.change(screen.getByPlaceholderText(/search all chats/i), { target: { value: 'old history' } })
    fireEvent.click(await screen.findByText('Search projection title'))
    expect(sessionsApi.getSummary).toHaveBeenCalledWith(summary.id, expect.objectContaining({ signal: expect.any(AbortSignal), timeout: 5000 }))
    expect(openTab).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    const confirmedRuntime = { providerId: 'confirmed-provider', modelId: 'confirmed-model' }
    await act(async () => {
      if (switchRuntime) {
        useSessionRuntimeStore.getState().setSelection(summary.id, confirmedRuntime)
        useSessionRuntimeStore.getState().settleSelection(summary.id)
      }
      resolveSummary(summary)
    })
    expect(openTab).toHaveBeenCalledWith(summary.id, summary.title)
    expect(observedMetadata).toEqual({
      session: summary,
      runtime: switchRuntime ? confirmedRuntime : { providerId: 'history-provider', modelId: 'history-model' },
    })
    expect(useSessionStore.getState().historicalSessionIds.has(summary.id)).toBe(true)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('opens a recent row immediately and retains its metadata without a summary request', () => {
    const recent = makeSession('recent-opened', 'Recent opened')
    useSessionStore.setState({ sessions: [recent], historicalSessionIds: new Set() })
    const onClose = vi.fn()
    render(<GlobalSearchModal open onClose={onClose} />)
    fireEvent.click(screen.getByText(recent.title))
    expect(useTabStore.getState().openTab).toHaveBeenCalledWith(recent.id, recent.title)
    expect(useSessionStore.getState().historicalSessionIds).toEqual(new Set([recent.id]))
    expect(sessionsApi.getSummary).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it.each(['close', 'query'] as const)('does not activate or hydrate a pending hit after %s changes', async (change) => {
    const summary = makeSession('canceled-hit', 'Canceled hit')
    let resolveSummary!: (value: SessionListItem) => void
    vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(new Promise((resolve) => { resolveSummary = resolve }))
    mockSearch.mockResolvedValueOnce({ results: [makeResult(summary.id, summary.title)], total: 1, truncated: false })
    const onClose = vi.fn()
    const { rerender } = render(<GlobalSearchModal open onClose={onClose} />)
    const input = screen.getByPlaceholderText(/search all chats/i)
    fireEvent.change(input, { target: { value: 'old' } })
    fireEvent.click(await screen.findByText(summary.title))
    const signal = vi.mocked(sessionsApi.getSummary).mock.calls[0]?.[1]?.signal
    if (change === 'close') rerender(<GlobalSearchModal open={false} onClose={onClose} />)
    else fireEvent.change(input, { target: { value: 'new query' } })
    expect(signal?.aborted).toBe(true)
    await act(async () => { resolveSummary(summary) })
    expect(useTabStore.getState().openTab).not.toHaveBeenCalled()
    expect(useSessionStore.getState().sessions).toEqual([])
    expect(onClose).not.toHaveBeenCalled()
  })

  it('does not replace a later recent-row choice when an earlier summary resolves', async () => {
    const recent = makeSession('latest-row', 'Latest row')
    const old = makeSession('old-row', 'Old row')
    useSessionStore.setState({ sessions: [recent] })
    let resolveSummary!: (value: SessionListItem) => void
    vi.mocked(sessionsApi.getSummary).mockReturnValueOnce(new Promise((resolve) => { resolveSummary = resolve }))
    mockSearch.mockResolvedValueOnce({ results: [makeResult(old.id, old.title), makeResult(recent.id, recent.title)], total: 2, truncated: false })
    render(<GlobalSearchModal open onClose={() => {}} />)
    fireEvent.change(screen.getByPlaceholderText(/search all chats/i), { target: { value: 'rows' } })
    fireEvent.click(await screen.findByText(old.title))
    fireEvent.click(screen.getByText(recent.title))
    await act(async () => { resolveSummary(old) })
    expect(useTabStore.getState().openTab).toHaveBeenCalledExactlyOnceWith(recent.id, recent.title)
    expect(useSessionStore.getState().sessions).toEqual([recent])
  })

  it('exposes the Escape keycap as a named close action', () => {
    const close = vi.fn()
    render(<GlobalSearchModal open onClose={close} />)
    const button = screen.getByRole('button', { name: 'Close' })
    expect(button).toHaveTextContent('esc')
    fireEvent.click(button)
    expect(close).toHaveBeenCalledOnce()
  })

  it('closes on Escape', () => {
    const onClose = vi.fn()
    render(<GlobalSearchModal open onClose={onClose} />)
    fireEvent.keyDown(screen.getByPlaceholderText(/search all chats/i), { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })

  it('shows a no-results message', async () => {
    mockSearch.mockResolvedValue({ results: [], total: 0, truncated: false })
    render(<GlobalSearchModal open onClose={() => {}} />)
    fireEvent.change(screen.getByPlaceholderText(/search all chats/i), { target: { value: 'zzz' } })
    await screen.findByText('No matches found')
  })

  it('shows an error message when the search fails', async () => {
    mockSearch.mockRejectedValueOnce(new Error('boom'))
    render(<GlobalSearchModal open onClose={() => {}} />)
    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: 'zzz' } })
    await screen.findByText('Search failed')
    act(() => {
      input.blur()
      input.focus()
    })
    expect(input).toHaveFocus()
    expect(input).toHaveAccessibleDescription('Search failed')
    expect(input).toHaveAttribute('aria-describedby', screen.getByRole('alert').id)
    expect(screen.getByRole('listbox')).not.toContainElement(screen.getByRole('alert'))
    fireEvent.change(input, { target: { value: 'retry' } })
    expect(input).not.toHaveAttribute('aria-describedby')
    await screen.findByText('No matches found')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(input).not.toHaveAccessibleDescription()
  })

  it('shows a truncation note when results are capped', async () => {
    mockSearch.mockResolvedValue({ results: [makeResult('s1', 'Session One')], total: 1, truncated: true })
    render(<GlobalSearchModal open onClose={() => {}} />)
    fireEvent.change(screen.getByPlaceholderText(/search all chats/i), { target: { value: 'x' } })
    await screen.findByText('Session One')
    expect(screen.getByText(/showing first/i)).toBeInTheDocument()
  })

  it('ignores a stale response that resolves after a newer one', async () => {
    let resolveFirst: (value: { results: SessionSearchResult[]; total: number; truncated: boolean }) => void = () => {}
    const firstPromise = new Promise<{ results: SessionSearchResult[]; total: number; truncated: boolean }>((resolve) => {
      resolveFirst = resolve
    })
    mockSearch
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce({ results: [makeResult('s2', 'Session Two')], total: 1, truncated: false })

    render(<GlobalSearchModal open onClose={() => {}} />)
    const input = screen.getByPlaceholderText(/search all chats/i)

    fireEvent.change(input, { target: { value: 'one' } })
    await waitFor(() => expect(mockSearch).toHaveBeenCalledTimes(1))

    expect(screen.getByRole('status')).toHaveTextContent('Searching…')
    fireEvent.change(input, { target: { value: 'two' } })
    await waitFor(() => expect(mockSearch).toHaveBeenCalledTimes(2))
    await screen.findByText('Session Two')
    expect(screen.queryByRole('status')).toBeNull()

    // The stale first request resolves last — it must not overwrite the newer results.
    await act(async () => {
      resolveFirst({ results: [makeResult('s1', 'Session One')], total: 1, truncated: false })
      await Promise.resolve()
    })

    expect(screen.queryByText('Session One')).toBeNull()
    expect(screen.getByText('Session Two')).toBeInTheDocument()
  })

  it('aborts the previous request as soon as the visible query changes', async () => {
    let firstSignal: AbortSignal | undefined
    mockSearch.mockImplementationOnce((_query, _options, requestOptions) => {
      firstSignal = requestOptions?.signal
      return new Promise(() => {})
    })

    render(<GlobalSearchModal open onClose={() => {}} />)
    const input = screen.getByPlaceholderText(/search all chats/i)
    fireEvent.change(input, { target: { value: 'first' } })
    await waitFor(() => expect(mockSearch).toHaveBeenCalledTimes(1))
    expect(firstSignal?.aborted).toBe(false)

    fireEvent.change(input, { target: { value: 'second' } })
    expect(firstSignal?.aborted).toBe(true)
    expect(screen.queryByText('Search failed')).toBeNull()
  })

  it('aborts an in-flight request when the modal closes', async () => {
    let signal: AbortSignal | undefined
    mockSearch.mockImplementationOnce((_query, _options, requestOptions) => {
      signal = requestOptions?.signal
      return new Promise(() => {})
    })

    const { rerender } = render(<GlobalSearchModal open onClose={() => {}} />)
    fireEvent.change(screen.getByPlaceholderText(/search all chats/i), {
      target: { value: 'running' },
    })
    await waitFor(() => expect(mockSearch).toHaveBeenCalledTimes(1))

    rerender(<GlobalSearchModal open={false} onClose={() => {}} />)
    expect(signal?.aborted).toBe(true)
  })

  it('waits for IME composition to finish before starting a search', async () => {
    vi.useFakeTimers()
    try {
      render(<GlobalSearchModal open onClose={() => {}} />)
      const input = screen.getByPlaceholderText(/search all chats/i)
      fireEvent.compositionStart(input)
      fireEvent.change(input, { target: { value: '搜索' } })

      await act(async () => {
        vi.advanceTimersByTime(300)
        await Promise.resolve()
      })
      expect(mockSearch).not.toHaveBeenCalled()

      fireEvent.compositionEnd(input)
      await act(async () => {
        vi.advanceTimersByTime(300)
        await Promise.resolve()
      })
      expect(mockSearch).toHaveBeenCalledTimes(1)
      expect(mockSearch.mock.calls[0]?.[0]).toBe('搜索')
    } finally {
      vi.useRealTimers()
    }
  })
})
