import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import { LONG_PRESS_DELAY_MS } from '@/hooks/useLongPress'
import { useTabStore } from '@/stores/tabStore'
import type { SessionListItem } from '@/types/session'
import { ArchivedSessionsPanel } from './ArchivedSessionsPanel'

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  history: vi.fn(),
  setSessionArchived: vi.fn(),
  openHistoricalSession: vi.fn(),
  connectToSession: vi.fn(),
  projectArchivedTotals: {} as Record<string, number>,
}))

vi.mock('@/api/sessions', () => ({
  sessionsApi: { list: mocks.list, listProjectHistory: mocks.history },
}))
vi.mock('@/stores/sessionStore', () => ({
  useSessionStore: Object.assign(
    (selector: (state: typeof mocks) => unknown) => selector(mocks),
    { getState: () => mocks },
  ),
}))
vi.mock('@/stores/chatStore', () => ({ useChatStore: { getState: () => mocks } }))
vi.mock('@/i18n', async () => {
  const { en } = await import('@/i18n/locales/en')
  const translate = (key: keyof typeof en, params?: Record<string, string | number>) => {
    let value: string = en[key] ?? key
    for (const [name, replacement] of Object.entries(params ?? {})) value = value.replace(`{${name}}`, String(replacement))
    return value
  }
  return { useTranslation: () => translate }
})

function session(id: string, projectRoot = '/work/project'): SessionListItem {
  return {
    id, title: `Session ${id}`, projectRoot, projectPath: projectRoot, workDir: projectRoot,
    createdAt: '2026-10-01T00:00:00.000Z', modifiedAt: '2026-10-02T00:00:00.000Z',
    messageCount: 3, workDirExists: true, archived: true,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const row = (title: string) => screen.getByText(title).closest('button') as HTMLButtonElement

beforeEach(() => {
  for (const mock of [mocks.list, mocks.history, mocks.setSessionArchived, mocks.openHistoricalSession, mocks.connectToSession]) mock.mockReset()
  mocks.projectArchivedTotals = {}
  mocks.setSessionArchived.mockResolvedValue(undefined)
  useTabStore.setState({ activeTabId: null })
})
afterEach(cleanup)


describe('ArchivedSessionsPanel', () => {
  it('opens an archived transcript without restoring it and keeps the list in place', async () => {
    const archived = session('a')
    mocks.history.mockResolvedValue({ sessions: [archived, session('b')], nextCursor: null })
    const onBack = vi.fn()
    const { rerender } = render(<ArchivedSessionsPanel projectRoot="/work/project" onBack={onBack} />)

    fireEvent.click(await screen.findByText('Session a'))

    expect(mocks.history).toHaveBeenCalledWith(
      { projectRoot: '/work/project', archived: true, limit: 50 },
      { signal: expect.any(AbortSignal) },
    )
    expect(mocks.list).not.toHaveBeenCalled()
    expect(mocks.openHistoricalSession).toHaveBeenCalledWith(archived)
    expect(mocks.connectToSession).toHaveBeenCalledWith('a')
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
    expect(onBack).not.toHaveBeenCalled()

    // The opened session reads as the current row, and the next one is still a click away.
    act(() => useTabStore.setState({ activeTabId: 'a' }))
    rerender(<ArchivedSessionsPanel projectRoot="/work/project" onBack={onBack} />)
    expect(row('Session a').className).toContain('font-medium')
    expect(row('Session b').className).not.toContain('font-medium')
    fireEvent.click(row('Session b'))
    expect(mocks.connectToSession).toHaveBeenLastCalledWith('b')
  })

  it('names one project in the title and lists its rows without repeating the path', async () => {
    mocks.projectArchivedTotals = { '/work/project': 2 }
    mocks.history.mockResolvedValue({ sessions: [session('a'), session('b')], nextCursor: null })
    const onBack = vi.fn()
    render(<ArchivedSessionsPanel projectRoot="/work/project" onBack={onBack} />)

    await screen.findByText('Session a')
    const view = screen.getByTestId('sidebar-archive-view')
    expect(within(view).getByText('Archived in project')).toBeInTheDocument()
    expect(within(view).getByText('2')).toBeInTheDocument()
    expect(view).not.toHaveTextContent('/work/project')
    expect(within(view).queryAllByRole('region')).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Back to sessions' }))
    expect(onBack).toHaveBeenCalledOnce()
  })

  it('groups every project archive under its project, in server order', async () => {
    mocks.list.mockResolvedValue({
      sessions: [session('a', '/work/alpha'), session('b', '/work/beta'), session('c', '/work/alpha')],
      total: 3,
    })
    render(<ArchivedSessionsPanel onBack={vi.fn()} />)

    await screen.findByText('Session a')
    expect(screen.getByText('Archived sessions')).toBeInTheDocument()
    const groups = screen.getAllByRole('region')
    expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual(['alpha', 'beta'])
    expect(within(groups[0]!).getAllByRole('button', { name: /^Session/ }).map((button) => button.title)).toEqual(['Session a', 'Session c'])
    expect(within(groups[1]!).getByText('Session b')).toBeInTheDocument()
  })

  it('restores from the row context menu', async () => {
    mocks.history
      .mockResolvedValueOnce({ sessions: [session('a')], nextCursor: null })
      .mockResolvedValueOnce({ sessions: [], nextCursor: null })
    render(<ArchivedSessionsPanel projectRoot="/work/project" onBack={vi.fn()} />)

    fireEvent.contextMenu(await screen.findByText('Session a'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Restore' }))

    await waitFor(() => expect(mocks.setSessionArchived).toHaveBeenCalledWith('a', false))
    expect(await screen.findByText('No archived sessions')).toBeInTheDocument()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(mocks.openHistoricalSession).not.toHaveBeenCalled()
  })

  it('opens a named restore menu from the keyboard and leaves Enter and Space for the transcript', async () => {
    const user = userEvent.setup()
    const archived = session('a')
    mocks.list.mockResolvedValue({ sessions: [archived], total: 1 })
    render(<ArchivedSessionsPanel onBack={vi.fn()} />)
    const trigger = await screen.findByTitle('Session a')
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'ArrowDown', isComposing: true })
    expect(screen.queryByRole('menu')).toBeNull()
    for (const key of ['{Shift>}{F10}{/Shift}', '{ContextMenu}', '{ArrowDown}']) {
      await user.keyboard(key)
      const menu = screen.getByRole('menu', { name: 'Session a' })
      const action = within(menu).getByRole('menuitem', { name: 'Restore' })
      expect(action).toHaveFocus()
      await user.keyboard('{ArrowUp}{ArrowDown}')
      fireEvent.keyDown(action, { key: 'Escape', isComposing: true })
      expect(action).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('menu')).toBeNull()
      expect(trigger).toHaveFocus()
    }
    expect(mocks.openHistoricalSession).not.toHaveBeenCalled()
    await user.keyboard('{Enter}[Space]')
    expect(mocks.openHistoricalSession).toHaveBeenCalledTimes(2)
    expect(mocks.openHistoricalSession).toHaveBeenCalledWith(archived)
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
  })

  it('follows the next displayed row by id when a restore reorders projects', async () => {
    const user = userEvent.setup()
    const a = session('a', '/work/alpha')
    const b = session('b', '/work/beta')
    const c = session('c', '/work/alpha')
    mocks.list.mockResolvedValueOnce({ sessions: [a, b, c], total: 3 })
      .mockResolvedValueOnce({ sessions: [b, c], total: 2 })
    render(<ArchivedSessionsPanel onBack={vi.fn()} />)
    fireEvent.contextMenu(await screen.findByTitle('Session a'))
    expect(screen.getByRole('menuitem', { name: 'Restore' })).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(row('Session c')).toHaveFocus())
    expect(screen.getAllByRole('region').map(group => group.getAttribute('aria-label'))).toEqual(['beta', 'alpha'])
    expect(mocks.setSessionArchived).toHaveBeenCalledExactlyOnceWith('a', false)
    expect(mocks.connectToSession).not.toHaveBeenCalled()
  })

  it('returns to the previous neighbor when the next row also disappears on refresh', async () => {
    mocks.list.mockResolvedValueOnce({ sessions: ['a', 'b', 'c', 'd'].map(id => session(id)), total: 4 })
      .mockResolvedValueOnce({ sessions: [session('a'), session('b')], total: 2 })
    render(<ArchivedSessionsPanel onBack={vi.fn()} />)
    fireEvent.contextMenu(await screen.findByTitle('Session c'))
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Restore' })) })
    expect(mocks.setSessionArchived).toHaveBeenCalledExactlyOnceWith('c', false)
    expect(screen.queryByTitle('Session d')).toBeNull()
    expect(row('Session b')).toHaveFocus()
  })

  it.each(['retarget', 'dismiss'])('retires the old restore action before repaint on %s', async change => {
    mocks.list.mockResolvedValue({ sessions: [session('a'), session('b')], total: 2 })
    render(<ArchivedSessionsPanel onBack={vi.fn()} />)
    fireEvent.contextMenu(await screen.findByTitle('Session a'))
    const old = screen.getByRole('menuitem')
    act(() => {
      if (change === 'retarget') fireEvent.contextMenu(row('Session b'))
      else fireEvent.keyDown(old, { key: 'Escape' })
      fireEvent.click(old)
    })
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
    if (change === 'retarget') {
      expect(screen.getByRole('menu', { name: 'Session b' })).toBeVisible()
      expect(screen.getByRole('menuitem')).toHaveFocus()
    } else {
      expect(screen.queryByRole('menu')).toBeNull()
      expect(row('Session a')).toHaveFocus()
    }
  })

  it('dismisses on outside scroll or focus without taking focus from another control', async () => {
    const user = userEvent.setup()
    mocks.list.mockResolvedValue({ sessions: [session('a')], total: 1 })
    render(<><ArchivedSessionsPanel onBack={vi.fn()} /><input aria-label="Outside" /></>)
    const trigger = await screen.findByTitle('Session a')
    fireEvent.contextMenu(trigger)
    fireEvent.scroll(screen.getByRole('menu'))
    expect(screen.getByRole('menuitem')).toHaveFocus()
    fireEvent.scroll(screen.getByTestId('sidebar-archive-view'))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(trigger).toHaveFocus()
    fireEvent.contextMenu(trigger)
    const outside = screen.getByRole('textbox')
    await user.click(outside)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(outside).toHaveFocus()
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
  })

  it('retargets identically titled rows and allows only one in-flight restore', async () => {
    const first = session('a')
    const second = { ...session('b'), title: first.title }
    const pending = deferred<void>()
    mocks.list.mockResolvedValueOnce({ sessions: [first, second], total: 2 })
      .mockResolvedValueOnce({ sessions: [first], total: 1 })
    mocks.setSessionArchived.mockReturnValueOnce(pending.promise)
    render(<ArchivedSessionsPanel onBack={vi.fn()} />)
    const [a, b] = await screen.findAllByTitle(first.title)
    fireEvent.contextMenu(a!)
    const staleAction = screen.getByRole('menuitem')
    fireEvent.contextMenu(b!)
    const action = screen.getByRole('menuitem')
    expect(action).toHaveFocus()
    fireEvent.click(staleAction)
    fireEvent.click(action)
    fireEvent.contextMenu(a!)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(mocks.setSessionArchived).toHaveBeenCalledExactlyOnceWith('b', false)
    await act(async () => pending.resolve())
    expect(a).toHaveFocus()
  })

  it('keeps touch actions separate, returns to the opener on Escape and to Back after the last restore', async () => {
    const user = userEvent.setup()
    mocks.list.mockResolvedValueOnce({ sessions: [session('a')], total: 1 })
      .mockResolvedValueOnce({ sessions: [], total: 0 })
    render(<ArchivedSessionsPanel touch onBack={vi.fn()} />)
    const trigger = await screen.findByTitle('Session a')
    const direct = screen.getByRole('button', { name: 'Restore session: Session a' })
    expect(direct).toHaveClass('w-11', 'h-11')
    expect(trigger).toHaveClass('h-11')
    expect(trigger).not.toContainElement(direct)
    fireEvent.contextMenu(trigger)
    expect(screen.getByRole('dialog', { name: 'Session a' })).toBeVisible()
    await user.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
    await user.click(direct)
    await screen.findByText('No archived sessions')
    expect(screen.getByRole('button', { name: 'Back to sessions' })).toHaveFocus()
    expect(mocks.setSessionArchived).toHaveBeenCalledExactlyOnceWith('a', false)
    expect(mocks.openHistoricalSession).not.toHaveBeenCalled()
  })

  it('opens the touch sheet on a hold, cancels scrolling and consumes the release click', async () => {
    mocks.list.mockResolvedValue({ sessions: [session('a'), session('b')], total: 2 })
    render(<ArchivedSessionsPanel touch onBack={vi.fn()} />)
    const a = await screen.findByTitle('Session a')
    const b = row('Session b')
    const touch = (node: HTMLElement, type: string, clientY = 10) =>
      fireEvent(node, Object.assign(new MouseEvent(type, { bubbles: true, clientY }), { pointerType: 'touch' }))
    vi.useFakeTimers()
    try {
      touch(a, 'pointerdown')
      touch(a, 'pointermove', 40)
      act(() => { vi.advanceTimersByTime(LONG_PRESS_DELAY_MS) })
      expect(screen.queryByRole('dialog')).toBeNull()
      touch(a, 'pointerup')
      touch(b, 'pointerdown')
      fireEvent(a, Object.assign(new MouseEvent('pointerdown', { bubbles: true }), { pointerType: 'touch', isPrimary: false }))
      act(() => { vi.advanceTimersByTime(LONG_PRESS_DELAY_MS) })
      const sheet = screen.getByRole('dialog', { name: 'Session b' })
      fireEvent.contextMenu(b)
      expect(screen.getByRole('dialog')).toBe(sheet)
      touch(b, 'pointerup')
      expect(fireEvent.touchEnd(b)).toBe(false)
      fireEvent.click(b, { detail: 1 })
      expect(mocks.openHistoricalSession).not.toHaveBeenCalled()
      expect(mocks.connectToSession).not.toHaveBeenCalled()
      expect(mocks.setSessionArchived).not.toHaveBeenCalled()
      fireEvent.keyDown(sheet, { key: 'Escape' })
      expect(b).toHaveFocus()
      touch(b, 'pointerdown')
      touch(b, 'pointerup')
      fireEvent.click(b)
      expect(mocks.openHistoricalSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'b' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets a fresh native menu target another row after pointer cancellation', async () => {
    mocks.list.mockResolvedValue({ sessions: [session('a'), session('b')], total: 2 })
    render(<ArchivedSessionsPanel touch onBack={vi.fn()} />)
    const first = await screen.findByTitle('Session a')
    fireEvent.pointerDown(first, { pointerType: 'touch' })
    fireEvent.pointerCancel(first)
    fireEvent.contextMenu(row('Session b'))
    expect(screen.getByRole('dialog', { name: 'Session b' })).toBeVisible()
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
  })

  it('drops the native hold when a cursor restart reuses the row for another result', async () => {
    mocks.history.mockResolvedValueOnce({ sessions: [session('a')], nextCursor: 'old' })
      .mockRejectedValueOnce(new ApiError(409, { message: 'Expired' }))
      .mockResolvedValueOnce({ sessions: [{ ...session('a'), title: 'Replacement' }], nextCursor: null })
    render(<ArchivedSessionsPanel projectRoot="/work/project" touch onBack={vi.fn()} />)
    const original = await screen.findByTitle('Session a')
    fireEvent.pointerDown(original, { pointerType: 'touch' })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load more' })) })
    expect(screen.getByTitle('Replacement')).toBe(original)
    fireEvent.contextMenu(original)
    fireEvent.pointerUp(original)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
  })

  it('requires a new tap for Restore when the hold ends over the sheet command', async () => {
    mocks.list.mockResolvedValueOnce({ sessions: [session('a')], total: 1 })
      .mockResolvedValueOnce({ sessions: [], total: 0 })
    render(<ArchivedSessionsPanel touch onBack={vi.fn()} />)
    const row = await screen.findByTitle('Session a')
    fireEvent.contextMenu(row)
    const restore = screen.getByRole('menuitem', { name: 'Restore' })
    fireEvent.click(restore, { detail: 1 })
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
    await userEvent.setup().pointer({ keys: '[TouchA]', target: restore })
    expect(mocks.setSessionArchived).toHaveBeenCalledExactlyOnceWith('a', false)
    expect(screen.getByRole('button', { name: 'Back to sessions' })).toHaveFocus()
  })

  it('opens the row menu at the pointer even inside the transformed, clipped sidebar section', async () => {
    // The sidebar section hosting this panel carries `transform: translateX(0)`
    // and `overflow: hidden`. A fixed menu rendered inside it is positioned from
    // that section's corner instead of the window's and clipped by it, so it
    // landed as far below the pointer as the section sits below the window top,
    // or vanished past the section's bottom edge (#1845).
    mocks.history.mockResolvedValue({ sessions: [session('a')], nextCursor: null })
    render(
      <div data-testid="sidebar-section" style={{ transform: 'translateX(0)', overflow: 'hidden' }}>
        <ArchivedSessionsPanel projectRoot="/work/project" onBack={vi.fn()} />
      </div>,
    )

    fireEvent.contextMenu(await screen.findByText('Session a'), { clientX: 120, clientY: 300 })

    const menu = screen.getByRole('menu')
    expect(screen.getByTestId('sidebar-section')).not.toContainElement(menu)
    expect(menu.parentElement).toBe(document.body)
    expect(menu.style.position).toBe('fixed')
    expect(menu.style.left).toBe('120px')
    expect(menu.style.top).toBe('300px')
  })

  it('keeps the row menu inside the window when opened near the bottom-right corner', async () => {
    const width = 180
    const height = 42
    const measure = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('role') === 'menu'
        ? { x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height, toJSON: () => ({}) }
        : { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) }
    })
    try {
      mocks.history.mockResolvedValue({ sessions: [session('a')], nextCursor: null })
      render(<ArchivedSessionsPanel projectRoot="/work/project" onBack={vi.fn()} />)

      const clientX = window.innerWidth - 10
      const clientY = window.innerHeight - 20
      fireEvent.contextMenu(await screen.findByText('Session a'), { clientX, clientY })

      const menu = screen.getByRole('menu')
      const left = Number.parseFloat(menu.style.left)
      const top = Number.parseFloat(menu.style.top)
      expect(left).toBeGreaterThanOrEqual(8)
      expect(left + width).toBeLessThanOrEqual(window.innerWidth - 8)
      // No room below the pointer, so the menu opens upward from it.
      expect(top).toBe(clientY - height)
      expect(top + height).toBeLessThanOrEqual(window.innerHeight - 8)
      expect(menu.style.visibility).toBe('visible')
    } finally {
      measure.mockRestore()
    }
  })

  it('advances by requested ranges across sparse and empty archive pages', async () => {
    mocks.list
      .mockResolvedValueOnce({ sessions: [], total: 101 })
      .mockResolvedValueOnce({ sessions: [session('a')], total: 101 })
      .mockResolvedValueOnce({ sessions: [session('b')], total: 101 })
    render(<ArchivedSessionsPanel touch onBack={vi.fn()} />)

    const more = await screen.findByRole('button', { name: 'Load more' })
    fireEvent.click(more)
    await screen.findByText('Session a')
    fireEvent.click(more)
    expect(await screen.findByText('Session b')).toBeVisible()
    expect(mocks.list.mock.calls.map(([params]) => params.offset)).toEqual([0, 50, 100])
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
  })

  it('keeps an empty archive page with a next cursor actionable on touch', async () => {
    mocks.history
      .mockResolvedValueOnce({ sessions: [], nextCursor: 'cursor' })
      .mockResolvedValueOnce({ sessions: [session('next')], nextCursor: null })
    render(<ArchivedSessionsPanel projectRoot="/work/project" touch onBack={vi.fn()} />)
    const more = await screen.findByRole('button', { name: 'Load more' })
    expect(screen.queryByText('No archived sessions')).not.toBeInTheDocument()
    expect(more).toHaveClass('min-h-11')
    fireEvent.click(more)
    expect(await screen.findByText('Session next')).toBeVisible()
    expect(mocks.history.mock.calls[1]![0].cursor).toBe('cursor')
  })

  it('moves keyboard focus through a failed page, retry and the first new row after a duplicate', async () => {
    const user = userEvent.setup()
    mocks.history.mockResolvedValueOnce({ sessions: [session('a')], nextCursor: 'next' })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ sessions: [session('a'), session('b')], nextCursor: null })
    render(<ArchivedSessionsPanel projectRoot="/work/project" onBack={vi.fn()} />)
    const more = await screen.findByRole('button', { name: 'Load more' })
    more.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('button', { name: 'Retry' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(await screen.findByTitle('Session b')).toHaveFocus()
    expect(mocks.openHistoricalSession).not.toHaveBeenCalled()
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
  })

  it('blocks stale menu targets during a cursor restart and respects focus moved outside', async () => {
    const pending = deferred<{ sessions: SessionListItem[]; nextCursor: null }>()
    mocks.history.mockResolvedValueOnce({ sessions: [session('stale')], nextCursor: 'cursor' })
      .mockRejectedValueOnce(new ApiError(409, { message: 'Expired' }))
      .mockReturnValueOnce(pending.promise)
    render(<><ArchivedSessionsPanel projectRoot="/work/project" onBack={vi.fn()} /><input aria-label="Outside" /></>)
    const stale = await screen.findByTitle('Session stale')
    const more = screen.getByRole('button', { name: 'Load more' })
    more.focus()
    fireEvent.click(more)
    await waitFor(() => expect(mocks.history).toHaveBeenCalledTimes(3))
    fireEvent.contextMenu(stale)
    expect(screen.queryByRole('menu')).toBeNull()
    const outside = screen.getByRole('textbox')
    outside.focus()
    await act(async () => pending.resolve({ sessions: [session('fresh')], nextCursor: null }))
    expect(await screen.findByTitle('Session fresh')).toBeVisible()
    expect(outside).toHaveFocus()
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
  })

  it.each([undefined, '/work/project'])('rejects an ordinary page from a host ignoring the archive filter for %s', async (root) => {
    const list = root ? mocks.history : mocks.list
    list.mockResolvedValueOnce({ sessions: [{ ...session('ordinary'), archived: undefined }], nextCursor: null, total: 1 })
      .mockResolvedValueOnce({ sessions: [session('archived')], nextCursor: null, total: 1 })
    render(<ArchivedSessionsPanel projectRoot={root} touch onBack={vi.fn()} />)
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.queryByText('Session ordinary')).not.toBeInTheDocument()
    expect(retry).toHaveClass('min-h-11')
    fireEvent.click(retry)
    expect(await screen.findByText('Session archived')).toBeVisible()
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
  })

  it('rejects a mixed project page and accepts equivalent Windows paths on retry', async () => {
    mocks.history.mockResolvedValueOnce({ sessions: [session('a', 'C:/work'), session('b', 'D:/work')], nextCursor: null })
      .mockResolvedValueOnce({ sessions: [session('a', 'C:/WORK/')], nextCursor: null })
    render(<ArchivedSessionsPanel projectRoot="c:/work" onBack={vi.fn()} />)
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.queryByTitle('Session a')).toBeNull()
    expect(screen.queryByTitle('Session b')).toBeNull()
    fireEvent.click(retry)
    expect(await screen.findByTitle('Session a')).toBeVisible()
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
  })

  it('restarts offset pagination after restoring a row, so the next archived session is not skipped', async () => {
    const retained = Array.from({ length: 49 }, (_, index) => session('kept-' + index))
    mocks.list
      .mockResolvedValueOnce({ sessions: [session('a'), ...retained], total: 52 })
      .mockResolvedValueOnce({ sessions: [...retained, session('b')], total: 51 })
      .mockResolvedValueOnce({ sessions: [session('c', '/work/other')], total: 51 })
    render(<ArchivedSessionsPanel onBack={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Restore session: Session a' }))
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2))
    expect(mocks.setSessionArchived).toHaveBeenCalledWith('a', false)
    await waitFor(() => expect(screen.queryByText('Session a')).not.toBeInTheDocument())
    expect(await screen.findByText('Session b')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('Session c')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'other' })).toBeInTheDocument()
    expect(mocks.list.mock.calls.map(([params]) => params.offset)).toEqual([0, 0, 50])
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
  })

  it('keeps a session visible after a failed restore and allows retry', async () => {
    mocks.history.mockResolvedValue({ sessions: [session('a')], nextCursor: null })
    mocks.setSessionArchived.mockRejectedValueOnce(new Error('offline'))
    render(<ArchivedSessionsPanel projectRoot="/work/project" onBack={vi.fn()} />)
    const restore = await screen.findByRole('button', { name: 'Restore session: Session a' })
    fireEvent.click(restore)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not restore the session.')
    expect(screen.getByText('Session a')).toBeInTheDocument()
    expect(restore).toBeEnabled()
    expect(row('Session a')).toHaveFocus()

    mocks.history.mockResolvedValue({ sessions: [], nextCursor: null })
    fireEvent.click(restore)
    expect(await screen.findByText('No archived sessions')).toBeInTheDocument()
    expect(mocks.setSessionArchived).toHaveBeenCalledTimes(2)
  })

  it('leaves outside focus alone while a restore is pending', async () => {
    const pending = deferred<void>()
    mocks.list.mockResolvedValueOnce({ sessions: [session('a'), session('b')], total: 2 })
      .mockResolvedValueOnce({ sessions: [session('b')], total: 1 })
    mocks.setSessionArchived.mockReturnValueOnce(pending.promise)
    render(<><ArchivedSessionsPanel onBack={vi.fn()} /><input aria-label="Outside" /></>)
    fireEvent.contextMenu(await screen.findByTitle('Session a'))
    fireEvent.click(screen.getByRole('menuitem'))
    const outside = screen.getByRole('textbox')
    outside.focus()
    await act(async () => pending.resolve())
    expect(outside).toHaveFocus()
    expect(screen.queryByTitle('Session a')).toBeNull()
  })

  it('shows load failures with a retry and then the empty state', async () => {
    mocks.list.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ sessions: [], total: 0 })
    render(<ArchivedSessionsPanel onBack={vi.fn()} />)
    const error = await screen.findByRole('alert')
    expect(error).toHaveTextContent('Could not load archived sessions.')
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No archived sessions')).toBeInTheDocument()
  })

  it('discards and aborts the previous project response when the project changes', async () => {
    const oldPage = deferred<{ sessions: SessionListItem[]; nextCursor: null }>()
    mocks.history.mockReturnValueOnce(oldPage.promise).mockResolvedValueOnce({ sessions: [session('new', '/work/new')], nextCursor: null })
    const { rerender } = render(<ArchivedSessionsPanel projectRoot="/work/old" onBack={vi.fn()} />)
    const oldSignal = mocks.history.mock.calls[0]![1].signal as AbortSignal
    rerender(<ArchivedSessionsPanel projectRoot="/work/new" onBack={vi.fn()} />)
    expect(await screen.findByText('Session new')).toBeInTheDocument()
    await act(async () => oldPage.resolve({ sessions: [session('old', '/work/old')], nextCursor: null }))
    expect(screen.queryByText('Session old')).not.toBeInTheDocument()
    expect(oldSignal.aborted).toBe(true)
  })

  it('retires commands before React removes an archive from a disconnected host', async () => {
    const onBack = vi.fn()
    mocks.list.mockResolvedValue({ sessions: [session('a')], total: 1 })
    render(<ArchivedSessionsPanel onBack={onBack} />)
    const trigger = await screen.findByTitle('Session a')
    fireEvent.contextMenu(trigger)
    const action = screen.getByRole('menuitem')
    act(() => {
      endConnection()
      fireEvent.click(action)
      fireEvent.click(trigger)
    })
    expect(onBack).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByTitle('Session a')).toBeNull()
    expect(mocks.openHistoricalSession).not.toHaveBeenCalled()
    expect(mocks.connectToSession).not.toHaveBeenCalled()
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
    expect(mocks.list).toHaveBeenCalledOnce()
  })

  it('aborts a disconnected host page and drops the old response', async () => {
    const page = deferred<{ sessions: SessionListItem[]; total: number }>()
    mocks.list.mockReturnValueOnce(page.promise)
    const onBack = vi.fn()
    render(<ArchivedSessionsPanel onBack={onBack} />)
    const signal = mocks.list.mock.calls[0]![1].signal as AbortSignal
    act(() => endConnection())
    expect(signal.aborted).toBe(true)
    await act(async () => page.resolve({ sessions: [session('old')], total: 1 }))
    expect(screen.queryByTitle('Session old')).toBeNull()
    expect(onBack).toHaveBeenCalledOnce()
  })

  it('never refreshes a different host after an accepted restore', async () => {
    const restored = deferred<void>()
    mocks.setSessionArchived.mockReturnValueOnce(restored.promise)
    mocks.list.mockResolvedValue({ sessions: [session('a')], total: 1 })
    render(<ArchivedSessionsPanel onBack={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Restore session: Session a' }))
    act(() => endConnection())
    await act(async () => restored.resolve())
    expect(mocks.list).toHaveBeenCalledOnce()
    expect(mocks.setSessionArchived).toHaveBeenCalledExactlyOnceWith('a', false)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('discards the menu when another project reuses the session id', async () => {
    mocks.history.mockResolvedValueOnce({ sessions: [session('same', '/old')], nextCursor: null })
      .mockResolvedValueOnce({ sessions: [session('same', '/new')], nextCursor: null })
    const { rerender } = render(<ArchivedSessionsPanel projectRoot="/old" onBack={vi.fn()} />)
    fireEvent.contextMenu(await screen.findByTitle('Session same'))
    const stale = screen.getByRole('menuitem')
    rerender(<ArchivedSessionsPanel projectRoot="/new" onBack={vi.fn()} />)
    await screen.findByTitle('Session same')
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(stale)
    expect(mocks.setSessionArchived).not.toHaveBeenCalled()
  })

  it('restarts once when a project history cursor expires', async () => {
    mocks.history
      .mockResolvedValueOnce({ sessions: [session('a')], nextCursor: 'cursor-a' })
      .mockRejectedValueOnce(new ApiError(409, { message: 'Cursor expired', code: 'PROJECT_HISTORY_CURSOR_EXPIRED' }))
      .mockResolvedValueOnce({ sessions: [session('b')], nextCursor: null })
    render(<ArchivedSessionsPanel projectRoot="/work/project" onBack={vi.fn()} />)
    await screen.findByText('Session a')
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('Session b')).toBeInTheDocument()
    expect(mocks.history.mock.calls[1]![0].cursor).toBe('cursor-a')
    expect(mocks.history.mock.calls[2]![0].cursor).toBeUndefined()
    expect(screen.queryByText('Session a')).not.toBeInTheDocument()
  })

  it('retains loaded rows when the next page fails and retries that page', async () => {
    mocks.history
      .mockResolvedValueOnce({ sessions: [session('a')], nextCursor: 'next-page' })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ sessions: [session('b')], nextCursor: null })
    render(<ArchivedSessionsPanel projectRoot="/work/project" onBack={vi.fn()} />)
    await screen.findByText('Session a')
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    const alert = await screen.findByRole('alert')
    expect(screen.getByText('Session a')).toBeInTheDocument()
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Session b')).toBeInTheDocument()
    expect(screen.getByText('Session a')).toBeInTheDocument()
    expect(mocks.history.mock.calls[2]![0].cursor).toBe('next-page')
  })

  it('keeps the restored row removed if refresh fails and retries from the beginning', async () => {
    mocks.list
      .mockResolvedValueOnce({ sessions: [session('a'), session('b')], total: 3 })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ sessions: [session('b'), session('c')], total: 2 })
    render(<ArchivedSessionsPanel onBack={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Restore session: Session a' }))
    const alert = await screen.findByRole('alert')
    expect(screen.queryByText('Session a')).not.toBeInTheDocument()
    expect(screen.getByText('Session b')).toBeInTheDocument()
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Session c')).toBeInTheDocument()
    expect(mocks.list.mock.calls.map(([params]) => params.offset)).toEqual([0, 0, 0])
  })

  it('does not let a restore finishing in the previous project refresh the new project', async () => {
    const restored = deferred<void>()
    mocks.history
      .mockResolvedValueOnce({ sessions: [session('old', '/work/old')], nextCursor: null })
      .mockResolvedValueOnce({ sessions: [session('new', '/work/new')], nextCursor: null })
    mocks.setSessionArchived.mockReturnValueOnce(restored.promise)
    const { rerender } = render(<ArchivedSessionsPanel projectRoot="/work/old" onBack={vi.fn()} />)
    const restore = await screen.findByRole('button', { name: 'Restore session: Session old' })
    fireEvent.click(restore)
    expect(restore).toBeDisabled()
    rerender(<ArchivedSessionsPanel projectRoot="/work/new" onBack={vi.fn()} />)
    await screen.findByText('Session new')
    await act(async () => restored.resolve())
    expect(screen.getByText('Session new')).toBeInTheDocument()
    expect(mocks.history).toHaveBeenCalledTimes(2)
  })
})
