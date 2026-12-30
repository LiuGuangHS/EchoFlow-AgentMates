import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getWorkspaceTree: vi.fn(),
  searchWorkspace: vi.fn(),
  getWorkspaceStatus: vi.fn(),
  getWorkspaceFile: vi.fn(),
  openTarget: vi.fn().mockResolvedValue(undefined),
  getTargetsForPath: vi.fn(() => new Promise<unknown[]>(() => {})),
  copyText: vi.fn().mockResolvedValue(true),
}))

vi.mock('../../api/sessions', () => ({
  sessionsApi: {
    getWorkspaceTree: mocks.getWorkspaceTree,
    searchWorkspace: mocks.searchWorkspace,
    getWorkspaceFile: mocks.getWorkspaceFile,
    getWorkspaceStatus: mocks.getWorkspaceStatus,
  },
}))

vi.mock('@/lib/clipboard', () => ({ copyTextToClipboard: mocks.copyText }))
vi.mock('@/stores/openTargetStore', () => {
  const targets = [
    { id: 'system-default', kind: 'system_default', label: 'System default', platform: 'win32' },
    { id: 'explorer', kind: 'file_manager', label: 'Explorer', platform: 'win32' },
  ]
  const state = { targets, getTargetsForPath: mocks.getTargetsForPath, openTarget: mocks.openTarget }
  return { useOpenTargetStore: Object.assign((select: (s: typeof state) => unknown) => select(state), { getState: () => state }) }
})

import { endConnection } from '../../api/connectionLifetime'
import { useTabStore } from '../../stores/tabStore'
import { useWorkspaceContentStore } from '../../stores/workspaceContentStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { WorkspaceFileTreePane } from './WorkspaceFileTreePane'
import { WorkspaceTreeSidebar } from './WorkspaceTreeSidebar'
import { useWorkspaceChatContextStore } from '@/stores/workspaceChatContextStore'

const SESSION = 'session-a'
const originalScrollIntoView = HTMLElement.prototype.scrollIntoView
const scrollIntoView = vi.fn()

const ROOT = {
  state: 'ok' as const,
  path: '',
  entries: [
    { name: 'src', path: 'src', isDirectory: true },
    { name: 'README.md', path: 'README.md', isDirectory: false },
  ],
}

const SRC = {
  state: 'ok' as const,
  path: 'src',
  entries: [
    { name: 'adapters.ts', path: 'src/adapters.ts', isDirectory: false },
    { name: 'client.ts', path: 'src/client.ts', isDirectory: false },
  ],
}

async function renderPane(onOpen = vi.fn()) {
  const view = render(
    <WorkspaceFileTreePane sessionId={SESSION} selectedPath={null} onOpen={onOpen} />,
  )
  await act(async () => { await Promise.resolve() })
  return { ...view, onOpen }
}

beforeEach(() => {
  vi.useRealTimers()
  HTMLElement.prototype.scrollIntoView = scrollIntoView
  scrollIntoView.mockClear()
  useWorkspaceContentStore.setState({
    filesByKey: {},
    treeByKey: {},
    treeLoadingByKey: {},
    expandedBySession: {},
    treeViewBySession: {},
    fileViewByKey: {},
    statusBySession: { [SESSION]: { state: 'ok', workDir: '/repo', repoName: 'repo', branch: 'main', isGitRepo: true, changedFiles: [] } },
  })
  mocks.getWorkspaceTree.mockReset()
  mocks.getWorkspaceTree.mockImplementation(async (_session: string, path: string) =>
    path === 'src' ? SRC : ROOT)
  mocks.getWorkspaceStatus.mockResolvedValue({ state: 'ok', workDir: '/repo', changedFiles: [
    { path: 'src/changed.ts', status: 'modified', additions: 1, deletions: 0 },
  ] })
  mocks.searchWorkspace.mockReset()
  mocks.getWorkspaceFile.mockReset()
  mocks.searchWorkspace.mockImplementation(async (_session: string, query: string) => ({
    state: 'ok', query, truncated: false,
    entries: SRC.entries.filter((entry) => entry.path.includes(query)),
  }))
})

afterEach(() => {
  HTMLElement.prototype.scrollIntoView = originalScrollIntoView
})

describe('WorkspaceFileTreePane', () => {
  it.each(['create', 'rename', 'delete'] as const)('refreshes a restored filter after a watched %s when the file parent has no cached listing', async change => {
    const file = '/repo/large/zz-last.txt'
    const base = { name: 'zz-last.txt', path: 'large/zz-last.txt', isDirectory: false }
    const old = { name: 'zz-last-existing.txt', path: 'large/zz-last-existing.txt', isDirectory: false }
    const next = { name: 'zz-last-new.txt', path: 'large/zz-last-new.txt', isDirectory: false }
    let matches = change === 'create' ? [base] : [base, old]
    mocks.getWorkspaceTree.mockResolvedValue({ state: 'ok', path: '', entries: [{ name: 'large', path: 'large', isDirectory: true }] })
    mocks.getWorkspaceFile.mockResolvedValue({ state: 'ok', path: base.path, content: 'after', language: 'text', size: 5 })
    mocks.searchWorkspace.mockImplementation(async (_task, query) => ({ state: 'ok', query, truncated: false, entries: [...matches] }))
    useWorkspaceContentStore.getState().setTreeView(SESSION, { filter: 'zz-last' })
    useWorkspaceContentStore.setState({ filesByKey: {
      [`${SESSION}::${file}`]: { path: file, watchPath: base.path, state: 'ok', content: 'before' },
    } })
    render(<WorkspaceFileTreePane sessionId={SESSION} selectedPath={file} onOpen={vi.fn()} />)
    await screen.findByTestId(`workspace-tree-row-${change === 'create' ? base.path : old.path}`)
    expect(mocks.searchWorkspace).toHaveBeenCalledTimes(1)
    expect(useWorkspaceContentStore.getState().getTree(SESSION, 'large')).toBeUndefined()
    matches = change === 'delete' ? [base] : [base, next]
    await act(async () => {
      await useWorkspaceContentStore.getState().refreshWatchedPaths(SESSION, change === 'create' ? [next.path] : [old.path, next.path], ['large'], new AbortController().signal)
    })
    // The preview receives its update: a valid watch event arrived. There is
    // no cached parent tree to replace, as on cold restore with a saved query.
    expect(useWorkspaceContentStore.getState().getFile(SESSION, file)?.content).toBe('after')
    expect(mocks.getWorkspaceTree).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(mocks.searchWorkspace).toHaveBeenCalledTimes(2)
      if (change !== 'delete') expect(screen.getByTestId(`workspace-tree-row-${next.path}`)).toBeInTheDocument()
      if (change !== 'create') expect(screen.queryByTestId(`workspace-tree-row-${old.path}`)).toBeNull()
    })
    expect(screen.getByRole('searchbox')).toHaveValue('zz-last')
  })

  it.each(['create', 'rename', 'delete'] as const)('refreshes an unchanged filter after a watched %s in a large loaded directory', async change => {
    let entries = [
      ...Array.from({ length: 300 }, (_, index) => ({ name: `${index}.txt`, path: `large/${index}.txt`, isDirectory: false })),
      { name: 'zz-last.txt', path: 'large/zz-last.txt', isDirectory: false },
    ]
    mocks.getWorkspaceTree.mockImplementation(async (_session, path) => ({
      state: 'ok', path, entries: path === 'large' ? [...entries] : [{ name: 'large', path: 'large', isDirectory: true }],
    }))
    mocks.searchWorkspace.mockImplementation(async (_session, query) => ({ state: 'ok', query, truncated: false, entries: entries.filter(entry => entry.path.includes(query)) }))
    await renderPane()
    fireEvent.click(screen.getByTestId('workspace-tree-row-large'))
    await screen.findByTestId('workspace-tree-row-large/zz-last.txt')
    const input = screen.getByRole('searchbox')
    act(() => input.focus())
    fireEvent.change(input, { target: { value: 'zz-last' } })
    await waitFor(() => expect(mocks.searchWorkspace).toHaveBeenCalledTimes(1))
    const old = 'large/zz-last.txt'
    const next = 'large/zz-last-new.txt'
    if (change !== 'create') entries = entries.filter(entry => entry.path !== old)
    if (change !== 'delete') entries.push({ name: 'zz-last-new.txt', path: next, isDirectory: false })
    await act(async () => {
      await useWorkspaceContentStore.getState().refreshWatchedPaths(SESSION, change === 'create' ? [next] : [old, next], ['large'], new AbortController().signal)
    })
    await waitFor(() => {
      if (change !== 'delete') expect(screen.getByTestId(`workspace-tree-row-${next}`)).toBeInTheDocument()
      if (change !== 'create') expect(screen.queryByTestId(`workspace-tree-row-${old}`)).toBeNull()
      expect(mocks.searchWorkspace).toHaveBeenCalledTimes(2)
    })
    expect(input).toHaveValue('zz-last')
    expect(input).toHaveFocus()
    expect(mocks.searchWorkspace).toHaveBeenLastCalledWith(SESSION, 'zz-last', expect.any(AbortSignal))
  })

  it('coalesces watched refreshes without searching on idle, other tasks, preview updates or an empty filter', async () => {
    mocks.getWorkspaceTree.mockImplementation(async (_session, path) => ({ ...(path === 'src' ? SRC : ROOT) }))
    const view = await renderPane()
    await act(async () => { await useWorkspaceContentStore.getState().loadTree(SESSION, 'src') })
    vi.useFakeTimers()
    try {
      const input = screen.getByRole('searchbox')
      fireEvent.change(input, { target: { value: 'adapters' } })
      await act(() => vi.advanceTimersByTimeAsync(120))
      expect(mocks.searchWorkspace).toHaveBeenCalledTimes(1)
      const signal = new AbortController().signal
      await act(async () => {
        await useWorkspaceContentStore.getState().refreshWatchedPaths('other-task', [], [''], signal)
        await useWorkspaceContentStore.getState().loadTree('other-task', 'src')
        useWorkspaceContentStore.setState(state => ({
          treeByKey: { ...state.treeByKey },
          filesByKey: { ...state.filesByKey, [`${SESSION}::preview.ts`]: { path: 'preview.ts', state: 'ok', content: 'after' } },
        }))
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(mocks.searchWorkspace).toHaveBeenCalledTimes(1)
      await act(async () => {
        for (let index = 0; index < 3; index++) {
          await useWorkspaceContentStore.getState().refreshWatchedPaths(SESSION, ['src/adapters.ts'], ['src'], signal)
        }
      })
      await act(() => vi.advanceTimersByTimeAsync(119))
      expect(mocks.searchWorkspace).toHaveBeenCalledTimes(1)
      await act(() => vi.advanceTimersByTimeAsync(1))
      expect(mocks.searchWorkspace).toHaveBeenCalledTimes(2)
      fireEvent.change(input, { target: { value: '' } })
      await act(async () => {
        await useWorkspaceContentStore.getState().refreshWatchedPaths(SESSION, [], ['src'], signal)
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(mocks.searchWorkspace).toHaveBeenCalledTimes(2)
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it('aborts an in-flight unchanged-query search after a watch refresh and ignores its late result', async () => {
    let resolveOld!: (result: unknown) => void
    mocks.searchWorkspace.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
    mocks.searchWorkspace.mockImplementationOnce(async (_task, query) => ({
      state: 'ok', query, truncated: false,
      entries: [{ name: 'adapters-new.ts', path: 'src/adapters-new.ts', isDirectory: false }],
    }))
    const view = await renderPane()
    await act(async () => { await useWorkspaceContentStore.getState().loadTree(SESSION, 'src') })
    vi.useFakeTimers()
    try {
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'adapters' } })
      await act(() => vi.advanceTimersByTimeAsync(120))
      expect(mocks.searchWorkspace).toHaveBeenCalledTimes(1)
      const oldSignal = mocks.searchWorkspace.mock.calls[0]![2] as AbortSignal
      mocks.getWorkspaceTree.mockResolvedValueOnce({ ...SRC, entries: [{ name: 'adapters-new.ts', path: 'src/adapters-new.ts', isDirectory: false }] })
      await act(async () => {
        await useWorkspaceContentStore.getState().refreshWatchedPaths(SESSION, ['src/adapters-new.ts'], ['src'], new AbortController().signal)
      })
      expect(oldSignal.aborted).toBe(true)
      await act(() => vi.advanceTimersByTimeAsync(120))
      expect(mocks.searchWorkspace).toHaveBeenCalledTimes(2)
      expect(screen.getByTestId('workspace-tree-row-src/adapters-new.ts')).toBeInTheDocument()
      await act(async () => resolveOld({
        state: 'ok', query: 'adapters', truncated: false,
        entries: [{ name: 'adapters-stale.ts', path: 'src/adapters-stale.ts', isDirectory: false }],
      }))
      expect(screen.queryByTestId('workspace-tree-row-src/adapters-stale.ts')).toBeNull()
      expect(screen.getByTestId('workspace-tree-row-src/adapters-new.ts')).toBeInTheDocument()
      const currentSignal = mocks.searchWorkspace.mock.calls[1]![2] as AbortSignal
      view.unmount()
      expect(currentSignal.aborted).toBe(true)
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it('groups interleaved search hits under their real parent for display and keyboard navigation', async () => {
    mocks.searchWorkspace.mockImplementationOnce(async (_session: string, query: string) => ({
      state: 'ok', query, truncated: false,
      entries: ['src/a.ts', 'test/b.ts', 'src/c.ts'].map((path) => ({
        path, name: path.split('/').at(-1), isDirectory: false,
      })),
    }))
    await renderPane()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'files' } })
    await screen.findByTestId('workspace-tree-row-src/c.ts')
    expect(screen.getAllByRole('treeitem').map((row) => row.getAttribute('data-testid'))).toEqual([
      'workspace-tree-row-src',
      'workspace-tree-row-src/a.ts',
      'workspace-tree-row-src/c.ts',
      'workspace-tree-row-test',
      'workspace-tree-row-test/b.ts',
    ])
    const file = screen.getByTestId('workspace-tree-row-src/c.ts')
    act(() => file.focus())
    fireEvent.keyDown(file, { key: 'ArrowLeft' })
    expect(screen.getByTestId('workspace-tree-row-src')).toHaveFocus()
  })

  it('finds a nested file without opening its nonmatching parent first', async () => {
    await renderPane()
    await act(async () => {
      fireEvent.change(screen.getByTestId('workspace-file-tree-filter'), {
        target: { value: 'adapters' },
      })
      await new Promise((resolve) => setTimeout(resolve, 250))
    })
    expect(screen.getByTestId('workspace-tree-row-src/adapters.ts')).toBeInTheDocument()
    expect(screen.getByTestId('workspace-tree-row-src')).toBeInTheDocument()
    expect(mocks.getWorkspaceTree).toHaveBeenCalledTimes(1)
  })
  it('always browses project files even when an old in-memory tree selected changed files', async () => {
    useWorkspaceContentStore.getState().setTreeView(SESSION, { mode: 'changed' })
    await renderPane()
    expect(screen.queryAllByRole('radio')).toHaveLength(0)
    expect(screen.getByTestId('workspace-tree-row-README.md')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'adapters' } })
    expect(await screen.findByTestId('workspace-tree-row-src/adapters.ts')).toBeInTheDocument()
    expect(mocks.searchWorkspace).toHaveBeenCalledWith(SESSION, 'adapters', expect.any(AbortSignal))
  })

  it('reveals an externally opened nested file without moving keyboard focus or reopening a user-collapsed parent', async () => {
    const view = await renderPane()
    const input = screen.getByRole('searchbox')
    act(() => input.focus())
    view.rerender(<WorkspaceFileTreePane sessionId={SESSION} selectedPath="src/adapters.ts" onOpen={vi.fn()} />)
    const file = await screen.findByTestId('workspace-tree-row-src/adapters.ts')
    expect(mocks.getWorkspaceTree).toHaveBeenCalledWith(SESSION, 'src', undefined)
    expect(screen.getByTestId('workspace-tree-row-src')).toHaveAttribute('aria-expanded', 'true')
    expect(file).toHaveAttribute('aria-selected', 'true')
    expect(file).toHaveAttribute('tabindex', '0')
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
    expect(scrollIntoView.mock.instances.at(-1)).toBe(file)
    expect(input).toHaveFocus()

    scrollIntoView.mockClear()
    fireEvent.click(screen.getByTestId('workspace-tree-row-src'))
    expect(screen.queryByTestId('workspace-tree-row-src/adapters.ts')).toBeNull()
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('uses the server-relative identity to reveal a file opened by an absolute chat path', async () => {
    useWorkspaceContentStore.setState({ filesByKey: {
      [`${SESSION}::/repo/src/client.ts`]: { path: '/repo/src/client.ts', watchPath: 'src/client.ts', state: 'ok', content: '' },
    } })
    render(<WorkspaceFileTreePane sessionId={SESSION} selectedPath="/repo/src/client.ts" onOpen={vi.fn()} />)
    expect(await screen.findByTestId('workspace-tree-row-src/client.ts')).toHaveAttribute('aria-selected', 'true')
    expect(mocks.getWorkspaceTree).not.toHaveBeenCalledWith(SESSION, '/repo', undefined)
  })

  it('reveals an already-loaded new selection only once as unrelated tree data refreshes', async () => {
    const view = await renderPane()
    const directory = screen.getByTestId('workspace-tree-row-src')
    act(() => directory.focus())
    view.rerender(<WorkspaceFileTreePane sessionId={SESSION} selectedPath="README.md" onOpen={vi.fn()} />)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('workspace-tree-row-README.md')).toHaveAttribute('tabindex', '0')
    expect(directory).toHaveFocus()
    act(() => useWorkspaceContentStore.setState((state) => ({ treeByKey: { ...state.treeByKey } })))
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it('waits until the tree is reopened to reveal a file selected while it was hidden', async () => {
    useWorkspaceContentStore.getState().setTreeView(SESSION, { open: false })
    render(<WorkspaceFileTreePane sessionId={SESSION} selectedPath="src/adapters.ts" onOpen={vi.fn()} />)
    await screen.findByTestId('workspace-tree-row-src/adapters.ts')
    expect(scrollIntoView).not.toHaveBeenCalled()
    act(() => useWorkspaceContentStore.getState().setTreeView(SESSION, { open: true }))
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it('reveals the active file again after clearing a search without opening a different file', async () => {
    render(<WorkspaceFileTreePane sessionId={SESSION} selectedPath="src/adapters.ts" onOpen={vi.fn()} />)
    await screen.findByTestId('workspace-tree-row-src/adapters.ts')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'client' } })
    await screen.findByTestId('workspace-tree-row-src/client.ts')
    scrollIntoView.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Clear file filter' }))
    expect(await screen.findByTestId('workspace-tree-row-src/adapters.ts')).toHaveAttribute('aria-selected', 'true')
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it.each(['error', 'missing'] as const)('reports a %s root instead of an empty project and can retry the cached failure', async (state) => {
    mocks.getWorkspaceTree.mockResolvedValueOnce({ state, path: '', entries: [], error: state === 'error' ? 'EACCES fixture directory' : undefined })
    await renderPane()
    expect(screen.getByRole('alert')).toHaveTextContent(state === 'error' ? 'EACCES fixture directory' : 'Directory not found')
    expect(screen.queryByText('No files')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry: Project root' }))
    expect(await screen.findByTestId('workspace-tree-row-README.md')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(mocks.getWorkspaceTree).toHaveBeenCalledTimes(2)
  })

  it('retries a failed selected ancestor without dropping other project rows', async () => {
    let failed = false
    mocks.getWorkspaceTree.mockImplementation(async (_session, path) => {
      if (path !== 'src') return ROOT
      if (!failed) {
        failed = true
        return { state: 'error', path: 'src', entries: [], error: 'EACCES src fixture' }
      }
      return SRC
    })
    render(<WorkspaceFileTreePane sessionId={SESSION} selectedPath="src/adapters.ts" onOpen={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('EACCES src fixture')
    expect(screen.getByTestId('workspace-tree-row-README.md')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry: src' }))
    expect(await screen.findByTestId('workspace-tree-row-src/adapters.ts')).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('distinguishes file types and carries hierarchy guides without adding them to the accessible row name', async () => {
    await renderPane()
    fireEvent.click(screen.getByTestId('workspace-tree-row-src'))
    const file = await screen.findByTestId('workspace-tree-row-src/adapters.ts')
    expect(file).toHaveAccessibleName('adapters.ts')
    expect(file).toHaveClass('h-7', 'text-[13px]')
    expect(file.querySelector('[data-file-type="ts"]')).not.toBeNull()
    expect(file.querySelector('[data-workspace-tree-guide]')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByTestId('workspace-tree-row-README.md').querySelector('[data-file-type="markdown"]')).not.toBeNull()
  })

  it('focuses search for quick open and hands ArrowDown to the results', async () => {
    render(<WorkspaceFileTreePane sessionId={SESSION} selectedPath={null} onOpen={vi.fn()} autoFocus />)
    await act(async () => { await Promise.resolve() })
    const input = screen.getByRole('searchbox')
    expect(input).toHaveFocus()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getByTestId('workspace-tree-row-src')).toHaveFocus()
    act(() => window.dispatchEvent(new CustomEvent('workspace-quick-open', { detail: { sessionId: SESSION } })))
    expect(input).toHaveFocus()
  })

  it('ignores a late search result after the query changes and aborts on unmount', async () => {
    let resolveOld!: (result: unknown) => void
    mocks.searchWorkspace.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve }))
    const view = await renderPane()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'old' } })
    await waitFor(() => expect(mocks.searchWorkspace).toHaveBeenCalledTimes(1))
    const oldSignal = mocks.searchWorkspace.mock.calls[0]![2] as AbortSignal
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'client' } })
    await waitFor(() => expect(mocks.searchWorkspace).toHaveBeenCalledTimes(2))
    expect(oldSignal.aborted).toBe(true)
    await act(async () => resolveOld({ state: 'ok', query: 'old', entries: [{ name: 'old.ts', path: 'old.ts', isDirectory: false }] }))
    expect(screen.queryByTestId('workspace-tree-row-old.ts')).toBeNull()
    expect(screen.getByTestId('workspace-tree-row-src/client.ts')).toBeInTheDocument()
    const signal = mocks.searchWorkspace.mock.calls[1]![2] as AbortSignal
    view.unmount()
    expect(signal.aborted).toBe(true)
  })

  it('lists the workspace root on mount', async () => {
    await renderPane()
    expect(screen.getByTestId('workspace-tree-row-src')).toBeInTheDocument()
    expect(screen.getByTestId('workspace-tree-row-README.md')).toBeInTheDocument()
  })

  it('expands a directory in place rather than replacing the view', async () => {
    await renderPane()

    await act(async () => {
      fireEvent.click(screen.getByTestId('workspace-tree-row-src'))
      await Promise.resolve()
    })

    expect(screen.getByTestId('workspace-tree-row-src')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('workspace-tree-row-src/adapters.ts')).toBeInTheDocument()
    // The root stays listed: the tree is a sibling of the content, not a mode.
    expect(screen.getByTestId('workspace-tree-row-README.md')).toBeInTheDocument()
  })

  it('opens on a single click, without waiting out a double-click window', async () => {
    const onOpen = vi.fn()
    render(<WorkspaceFileTreePane sessionId={SESSION} selectedPath={null} onOpen={onOpen} />)
    await act(async () => { await Promise.resolve() })

    fireEvent.click(screen.getByTestId('workspace-tree-row-README.md'))

    // Every click opens its own tab — a deferred preview that a second click
    // replaces made ten picks collapse into one slot.
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledWith('README.md')
  })

  it('marks the row the content area is showing', async () => {
    render(
      <WorkspaceFileTreePane sessionId={SESSION} selectedPath="README.md" onOpen={vi.fn()} />,
    )
    await act(async () => { await Promise.resolve() })
    expect(screen.getByTestId('workspace-tree-row-README.md')).toHaveAttribute('aria-selected', 'true')
  })

  it('keeps a directory whose children match the filter', async () => {
    await renderPane()

    await act(async () => {
      fireEvent.click(screen.getByTestId('workspace-tree-row-src'))
      await Promise.resolve()
    })
    await act(async () => {
      fireEvent.change(screen.getByTestId('workspace-file-tree-filter'), {
        target: { value: 'adapters' },
      })
      await Promise.resolve()
    })

    // Dropping the parent would make the match unreachable.
    expect(screen.getByTestId('workspace-tree-row-src')).toBeInTheDocument()
    expect(screen.getByTestId('workspace-tree-row-src/adapters.ts')).toBeInTheDocument()
    expect(screen.queryByTestId('workspace-tree-row-README.md')).toBeNull()
  })

  it('says so when the workspace has no files', async () => {
    mocks.getWorkspaceTree.mockResolvedValue({ state: 'ok', path: '', entries: [] })
    await renderPane()
    expect(screen.getByText('No files')).toBeInTheDocument()
  })
})

/**
 * Every row shipped with `tabIndex={-1}` and nothing ever set `0`, so the tree
 * was outside the tab order entirely: no key reached a row, and no key moved
 * between them. These cases drive real key events and assert on
 * `document.activeElement`, because a roving tabindex that never moves focus
 * looks correct in the markup and is unusable in the hand.
 */
/** `.focus()` runs the row's own onFocus, which is a state update. */
function focusRow(node: HTMLElement) {
  act(() => { node.focus() })
}

describe('keyboard', () => {
  it('keeps exactly one row in the tab order and moves it with Up/Down', async () => {
    await renderPane()
    const src = screen.getByTestId('workspace-tree-row-src')
    const readme = screen.getByTestId('workspace-tree-row-README.md')

    expect(src).toHaveAttribute('tabindex', '0')
    expect(readme).toHaveAttribute('tabindex', '-1')

    focusRow(src)
    fireEvent.keyDown(src, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(readme)
    expect(readme).toHaveAttribute('tabindex', '0')
    expect(src).toHaveAttribute('tabindex', '-1')

    fireEvent.keyDown(readme, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(src)
  })

  it('expands, descends, ascends and collapses with the left and right arrows', async () => {
    await renderPane()
    const src = screen.getByTestId('workspace-tree-row-src')
    focusRow(src)

    await act(async () => {
      fireEvent.keyDown(src, { key: 'ArrowRight' })
      await Promise.resolve()
    })
    expect(src).toHaveAttribute('aria-expanded', 'true')

    // Right on an already-open directory descends to its first child.
    fireEvent.keyDown(src, { key: 'ArrowRight' })
    const child = screen.getByTestId('workspace-tree-row-src/adapters.ts')
    expect(document.activeElement).toBe(child)

    // Left from a leaf goes up to the parent rather than nowhere.
    fireEvent.keyDown(child, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(src)

    await act(async () => {
      fireEvent.keyDown(src, { key: 'ArrowLeft' })
      await Promise.resolve()
    })
    expect(src).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('workspace-tree-row-src/adapters.ts')).toBeNull()
  })

  it('jumps to the first and last row with Home and End', async () => {
    await renderPane()
    const src = screen.getByTestId('workspace-tree-row-src')
    const readme = screen.getByTestId('workspace-tree-row-README.md')

    focusRow(src)
    fireEvent.keyDown(src, { key: 'End' })
    expect(document.activeElement).toBe(readme)

    fireEvent.keyDown(readme, { key: 'Home' })
    expect(document.activeElement).toBe(src)
  })

  it('opens the focused file with Enter and with Space', async () => {
    const onOpen = vi.fn()
    render(<WorkspaceFileTreePane sessionId={SESSION} selectedPath={null} onOpen={onOpen} />)
    await act(async () => { await Promise.resolve() })

    const readme = screen.getByTestId('workspace-tree-row-README.md')
    focusRow(readme)
    fireEvent.keyDown(readme, { key: 'Enter' })
    expect(onOpen).toHaveBeenCalledWith('README.md')

    onOpen.mockClear()
    fireEvent.keyDown(readme, { key: ' ' })
    expect(onOpen).toHaveBeenCalledWith('README.md')
  })

  it('gives the tab stop to the row the content area is showing', async () => {
    render(
      <WorkspaceFileTreePane sessionId={SESSION} selectedPath="README.md" onOpen={vi.fn()} />,
    )
    await act(async () => { await Promise.resolve() })

    // Landing on the first row would drop a keyboard user somewhere unrelated
    // to what is on screen.
    expect(screen.getByTestId('workspace-tree-row-README.md')).toHaveAttribute('tabindex', '0')
    expect(screen.getByTestId('workspace-tree-row-src')).toHaveAttribute('tabindex', '-1')
  })

  it('states each row depth, which padding alone never reaches', async () => {
    await renderPane()
    const src = screen.getByTestId('workspace-tree-row-src')
    expect(src).toHaveAttribute('aria-level', '1')

    await act(async () => {
      fireEvent.click(src)
      await Promise.resolve()
    })
    expect(screen.getByTestId('workspace-tree-row-src/adapters.ts')).toHaveAttribute('aria-level', '2')
  })
})

describe('filter field', () => {
  it('uses the compact 28px filter field with 12px type', async () => {
    await renderPane()
    expect(screen.getByRole('searchbox')).toHaveClass('h-7', 'text-xs')
  })

  it('offers the clear button the hand-rolled input never had', async () => {
    await renderPane()

    await act(async () => {
      fireEvent.change(screen.getByTestId('workspace-file-tree-filter'), {
        target: { value: 'adapters' },
      })
      await Promise.resolve()
    })
    expect(screen.getByTestId('workspace-file-tree-filter')).toHaveValue('adapters')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Clear file filter' }))
      await Promise.resolve()
    })
    expect(screen.getByTestId('workspace-file-tree-filter')).toHaveValue('')
  })
})

// #1322: a whole file must be attachable without opening it and selecting lines.
describe('file chat references', () => {
  beforeEach(() => useWorkspaceChatContextStore.setState({ referencesBySession: {} }))

  it('adds a right-clicked file to its own session without opening it', async () => {
    const { onOpen } = await renderPane()
    fireEvent.contextMenu(screen.getByTestId('workspace-tree-row-README.md'), { clientX: 30, clientY: 40 })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add to chat' }))
    expect(useWorkspaceChatContextStore.getState().referencesBySession[SESSION]).toEqual([
      expect.objectContaining({ kind: 'file', path: 'README.md', name: 'README.md' }),
    ])
    expect(onOpen).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('supports keyboard invocation and dismisses without adding', async () => {
    await renderPane()
    const file = screen.getByTestId('workspace-tree-row-README.md')
    fireEvent.keyDown(file, { key: 'F10', shiftKey: true })
    expect(screen.getByRole('menuitem', { name: 'Add to chat' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Add to chat' }), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(useWorkspaceChatContextStore.getState().referencesBySession[SESSION]).toBeUndefined()
  })

  it('closes an old session menu when switching sessions', async () => {
    const view = await renderPane()
    fireEvent.contextMenu(screen.getByTestId('workspace-tree-row-README.md'))
    expect(screen.getByRole('menuitem', { name: 'Add to chat' })).toBeInTheDocument()
    await act(async () => {
      view.rerender(<WorkspaceFileTreePane sessionId="session-b" selectedPath={null} onOpen={vi.fn()} />)
      await Promise.resolve()
    })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(useWorkspaceChatContextStore.getState().referencesBySession).toEqual({})
  })
})

describe('phone tree actions', () => {
  const sessionId = '073b8670-9249-4ea5-8241-93295d30d2e6'

  it('passes the literal file to the phone callback without opening it or writing to the desktop draft', async () => {
    const name = '任务 #1%2F.md'
    const path = 'notes/' + name
    const onAddToChat = vi.fn()
    const onOpen = vi.fn()
    const user = userEvent.setup()
    mocks.searchWorkspace.mockResolvedValueOnce({
      state: 'ok', query: '任务', entries: [null, { name, path, isDirectory: false }],
    })
    render(<WorkspaceFileTreePane sessionId={sessionId} selectedPath={null} phone onOpen={onOpen} onAddToChat={onAddToChat} />)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '任务' } })
    const row = await screen.findByRole('treeitem', { name })
    const add = screen.getByRole('button', { name: 'Add to chat: ' + path })
    expect(add).toHaveClass('h-11', 'w-11')
    expect(screen.queryByRole('button', { name: 'Add to chat: notes' })).toBeNull()
    fireEvent.contextMenu(row)
    expect(screen.queryByRole('menu')).toBeNull()
    act(() => add.focus())
    await user.keyboard('{Enter}')
    expect(onAddToChat).toHaveBeenCalledExactlyOnceWith({ kind: 'file', path, name, isDirectory: false })
    expect(onOpen).not.toHaveBeenCalled()
    expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toBeUndefined()
  })

  it('enables only literal directory references and keeps activation separate from expansion', async () => {
    const names = ['src', 'docs#draft', 'name"quoted', ' trailing ', 'helper (agent)', 'docs @other']
    mocks.getWorkspaceTree.mockResolvedValueOnce({
      ...ROOT, entries: names.map(name => ({ name, path: name, isDirectory: true })),
    })
    const props = { sessionId, selectedPath: null, phone: true, onOpen: vi.fn(), onAddToChat: vi.fn() }
    const view = render(<WorkspaceFileTreePane {...props} />)
    const src = await screen.findByRole('treeitem', { name: 'src' })
    expect(screen.queryByRole('button', { name: /Add to chat/ })).toBeNull()
    view.rerender(<WorkspaceFileTreePane {...props} allowDirectoryReferences />)
    expect(screen.getAllByRole('treeitem')).toHaveLength(names.length)
    const add = screen.getByRole('button', { name: /Add to chat/ })
    fireEvent.click(add)
    expect(props.onAddToChat).toHaveBeenCalledExactlyOnceWith({ kind: 'file', path: 'src', name: 'src', isDirectory: true })
    expect(src).toHaveAttribute('aria-expanded', 'false')
    expect(mocks.getWorkspaceTree).toHaveBeenCalledTimes(1)
    expect(props.onOpen).not.toHaveBeenCalled()
  })

  it.each([undefined, { state: 'ok', path: '' }])('offers recovery for an incomplete tree response %j until retry succeeds', async result => {
    mocks.getWorkspaceTree.mockResolvedValueOnce(result)
    const recover = vi.fn()
    render(<WorkspaceFileTreePane sessionId={sessionId} selectedPath={null} phone onOpen={vi.fn()}
      readErrorAction={<button onClick={recover}>Native files</button>} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to read directory')
    expect(screen.queryByText('No files')).toBeNull()
    expect(recover).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Native files' }))
    expect(recover).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Retry: Project root' }))
    await screen.findByRole('treeitem', { name: 'README.md' })
    expect(screen.queryByRole('button', { name: 'Native files' })).toBeNull()
  })

  it('shows the recovery action for a mismatched search and clears it with the filter', async () => {
    mocks.searchWorkspace.mockResolvedValueOnce({ state: 'ok', query: 'old', entries: SRC.entries })
    render(<WorkspaceFileTreePane sessionId={sessionId} selectedPath={null} phone onOpen={vi.fn()}
      readErrorAction={<button>Native files</button>} />)
    await screen.findByRole('treeitem', { name: 'src' })
    expect(screen.queryByRole('button', { name: 'Native files' })).toBeNull()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'new' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load workspace data.')
    expect(screen.getByRole('button', { name: 'Native files' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Clear file filter' }))
    expect(screen.queryByRole('button', { name: 'Native files' })).toBeNull()
  })
})

// #1361: the unified tree dropped the existing native-open and copy actions.
describe('file tree open actions', () => {
  it.each([
    ['README.md', false], ['src', true],
  ])('opens and copies the exact absolute path for %s without previewing it', async (path, isDirectory) => {
    mocks.openTarget.mockClear()
    mocks.copyText.mockClear()
    useWorkspaceContentStore.setState({ statusBySession: { [SESSION]: { state: 'ok', workDir: 'C:\\repo', repoName: 'repo', branch: 'main', isGitRepo: true, changedFiles: [] } } })
    const { onOpen } = await renderPane()
    const openMenu = async () => {
      fireEvent.contextMenu(screen.getByTestId(`workspace-tree-row-${path}`))
      await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Default application' })).toBeInTheDocument())
    }
    await openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Default application' }))
    expect(mocks.openTarget).toHaveBeenLastCalledWith('system-default', `C:\\repo/${path}`)
    expect(screen.queryByRole('menu')).toBeNull()
    await openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open containing folder' }))
    expect(mocks.openTarget).toHaveBeenLastCalledWith('explorer', `C:\\repo/${path}`)
    await openMenu()
    if (isDirectory) expect(screen.queryByRole('menuitem', { name: 'Copy file contents' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy path' }))
    expect(mocks.copyText).toHaveBeenLastCalledWith(`C:\\repo/${path}`)
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('routes a tree context-menu preview through the pane activation callback', async () => {
    const { onOpen } = await renderPane()
    fireEvent.contextMenu(screen.getByTestId('workspace-tree-row-README.md'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Workspace preview' }))
    expect(onOpen).toHaveBeenCalledWith('README.md')
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('file menu lifetime', () => {
  const state = useWorkspaceContentStore.getState
  const row = () => screen.getByTestId('workspace-tree-row-README.md')
  const item = (name: string) => screen.getByRole('menuitem', { name })
  const references = () => useWorkspaceChatContextStore.getState().referencesBySession[SESSION] ?? []

  beforeEach(() => {
    mocks.openTarget.mockClear()
    mocks.copyText.mockClear()
    mocks.getWorkspaceFile.mockResolvedValue({ state: 'ok', content: 'file', size: 4 })
    useWorkspaceChatContextStore.getState().clearSession(SESSION)
  })

  afterEach(() => {
    useWorkspaceChatContextStore.getState().clearSession(SESSION)
    vi.unstubAllGlobals()
  })

  async function openMenu() {
    const pane = await renderPane()
    const user = userEvent.setup()
    await user.pointer({ keys: '[MouseRight]', target: row() })
    expect(item('Add to chat')).toHaveFocus()
    return { ...pane, user }
  }

  function expectNoAction(onOpen: ReturnType<typeof vi.fn>) {
    expect(references()).toEqual([])
    expect(mocks.getWorkspaceFile).not.toHaveBeenCalled()
    expect(mocks.copyText).not.toHaveBeenCalled()
    expect(mocks.openTarget).not.toHaveBeenCalled()
    expect(onOpen).not.toHaveBeenCalled()
  }

  it.each(['removed', 'directory'])('rejects a watched file that became %s', async change => {
    const { user, onOpen } = await openMenu()
    const action = item('Add to chat')
    const entries = change === 'removed' ? [] : [{ name: 'README.md', path: 'README.md', isDirectory: true }]
    mocks.getWorkspaceTree.mockResolvedValueOnce({ ...ROOT, entries })
    await act(() => state().refreshWatchedPaths(SESSION, ['README.md'], [''], new AbortController().signal))
    if (change === 'removed') expect(screen.queryByTestId('workspace-tree-row-README.md')).toBeNull()
    else expect(row()).toHaveAttribute('aria-expanded', 'false')
    await user.click(action)
    expectNoAction(onOpen)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it.each([
    ['Add to chat', '{Enter}'],
    ['Copy path', ' '],
    ['Copy file contents', '{Enter}'],
    ['Default application', ' '],
    ['Open containing folder', '{Enter}'],
    ['Workspace preview', '{Enter}'],
  ])('blocks keyboard activation of %s when the target disappears and returns', async (label, key) => {
    const { user, onOpen } = await openMenu()
    const button = item(label)
    act(() => button.focus())
    // Invalidate between the physical key press and the button's native click.
    button.addEventListener('keydown', () => {
      const { treeByKey } = state()
      useWorkspaceContentStore.setState({ treeByKey: { [`${SESSION}::`]: { ...ROOT, entries: [] } } })
      useWorkspaceContentStore.setState({ treeByKey })
    }, { once: true })
    await user.keyboard(key)
    expectNoAction(onOpen)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(row()).not.toHaveFocus()
  })

  it.each(['root', 'host', 'session', 'hidden tree'])('revokes a pending click synchronously on a %s switch', async change => {
    const { onOpen } = await openMenu()
    const copy = item('Copy path')
    act(() => {
      if (change === 'host') endConnection()
      if (change === 'root') {
        const { statusBySession } = state()
        useWorkspaceContentStore.setState({ statusBySession: { [SESSION]: { ...statusBySession[SESSION]!, workDir: '/other' } } })
        useWorkspaceContentStore.setState({ statusBySession })
      }
      if (change === 'session') {
        const { activeTabId } = useTabStore.getState()
        useTabStore.setState({ activeTabId: 'other' })
        useTabStore.setState({ activeTabId })
      }
      if (change === 'hidden tree') {
        state().setTreeView(SESSION, { open: false })
        state().setTreeView(SESSION, { open: true })
      }
      fireEvent.click(copy)
    })
    expectNoAction(onOpen)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('cancels a requested menu if its host goes away before the first render', async () => {
    await renderPane()
    act(() => {
      fireEvent.contextMenu(row())
      endConnection()
    })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('rejects an explicitly missing root even when status still carries its path', async () => {
    const { onOpen } = await openMenu()
    const button = item('Default application')
    mocks.getWorkspaceStatus.mockResolvedValueOnce({ state: 'missing_workdir', workDir: '/repo', changedFiles: [] })
    await act(() => state().loadStatus(SESSION, { force: true }))
    fireEvent.click(button)
    expectNoAction(onOpen)
    fireEvent.contextMenu(row())
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('invalidates the menu even when the previous workspace tab is reactivated immediately', async () => {
    const { bySession, openTarget, activateTab } = useWorkspaceStore.getState()
    const first = openTarget(SESSION, { kind: 'file', path: '' })!
    const second = openTarget(SESSION, { kind: 'file', path: 'README.md' })!
    activateTab(SESSION, first)
    try {
      const { onOpen } = await openMenu()
      const preview = item('Workspace preview')
      act(() => {
        activateTab(SESSION, second)
        activateTab(SESSION, first)
        fireEvent.click(preview)
      })
      expectNoAction(onOpen)
    } finally {
      act(() => useWorkspaceStore.setState({ bySession }))
    }
  })

  it('rejects an old action when a parent collapses and reopens', async () => {
    const { onOpen } = await renderPane()
    fireEvent.click(screen.getByTestId('workspace-tree-row-src'))
    fireEvent.contextMenu(await screen.findByTestId('workspace-tree-row-src/adapters.ts'))
    const action = item('Copy file contents')
    act(() => {
      void state().toggleDirectory(SESSION, 'src')
      void state().toggleDirectory(SESSION, 'src')
      fireEvent.click(action)
    })
    expectNoAction(onOpen)
  })

  it('allows initial root resolution, invalidates a changed root and requires a fresh invocation', async () => {
    state().clearSession(SESSION)
    const { user, onOpen } = await openMenu()
    await user.click(await screen.findByRole('menuitem', { name: 'Default application' }))
    expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith('system-default', '/repo/README.md')
    mocks.openTarget.mockClear()
    await user.pointer({ keys: '[MouseRight]', target: row() })
    const old = item('Default application')
    mocks.getWorkspaceStatus.mockResolvedValueOnce({ state: 'ok', workDir: '/other', changedFiles: [] })
    await act(() => state().loadStatus(SESSION, { force: true }))
    await user.click(old)
    expectNoAction(onOpen)
    await user.pointer({ keys: '[MouseRight]', target: row() })
    await user.click(item('Default application'))
    expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith('system-default', '/other/README.md')
  })

  it('keeps the same file actionable after a sibling refresh, then rejects a filtered-out preview', async () => {
    const { user, onOpen } = await openMenu()
    mocks.getWorkspaceTree.mockResolvedValueOnce({
      ...ROOT, entries: [{ name: 'new', path: 'new', isDirectory: false }, ...ROOT.entries.map(entry => ({ ...entry }))],
    })
    await act(() => state().loadTree(SESSION, '', { force: true }))
    await user.keyboard('{ArrowDown}')
    expect(item('Default application')).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith('system-default', '/repo/README.md')
    await user.pointer({ keys: '[MouseRight]', target: row() })
    const preview = item('Workspace preview')
    act(() => state().setTreeView(SESSION, { filter: 'src' }))
    fireEvent.click(preview)
    expect(onOpen).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('preserves a search-only menu across an unrelated watch and drops it when its hit disappears', async () => {
    state().setTreeView(SESSION, { filter: 'adapters' })
    const { onOpen } = await renderPane()
    const hit = await screen.findByTestId('workspace-tree-row-src/adapters.ts')
    expect(state().getTree(SESSION, 'src')).toBeUndefined()
    fireEvent.contextMenu(hit)
    const action = item('Add to chat')
    const signal = new AbortController().signal
    await act(async () => {
      const refresh = state().refreshWatchedPaths(SESSION, ['other'], [''], signal)
      fireEvent.click(action)
      await refresh
    })
    expectNoAction(onOpen)
    await waitFor(() => expect(mocks.searchWorkspace).toHaveBeenCalledTimes(2))
    expect(item('Add to chat')).toHaveFocus()
    fireEvent.click(item('Copy path'))
    expect(mocks.copyText).toHaveBeenCalledExactlyOnceWith('/repo/src/adapters.ts')
    mocks.copyText.mockClear()
    fireEvent.contextMenu(hit)
    const pending = item('Add to chat')
    mocks.searchWorkspace.mockResolvedValue({ state: 'ok', query: 'adapters', truncated: false, entries: [] })
    await act(() => state().refreshWatchedPaths(SESSION, ['src/adapters.ts'], ['src'], signal))
    await waitFor(() => expect(mocks.searchWorkspace).toHaveBeenCalledTimes(3))
    expect(screen.queryByTestId('workspace-tree-row-src/adapters.ts')).toBeNull()
    fireEvent.click(pending)
    expectNoAction(onOpen)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('does not reuse the previous menu button when another row invokes its menu', async () => {
    const { onOpen } = await openMenu()
    const oldAction = item('Copy path')
    fireEvent.contextMenu(screen.getByTestId('workspace-tree-row-src'))
    fireEvent.click(oldAction)
    expectNoAction(onOpen)
    expect(item('Add to chat')).toHaveFocus()
    fireEvent.click(item('Copy path'))
    expect(mocks.copyText).toHaveBeenCalledExactlyOnceWith('/repo/src')
  })

  it('focuses the first command only after the positioned menu becomes visible', async () => {
    const actual = HTMLElement.prototype.focus
    const focus = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options) {
      // Chromium ignores focus() during the hidden measurement pass.
      if (this.closest<HTMLElement>('[role="menu"]')?.style.visibility !== 'hidden') actual.call(this, options)
    })
    try {
      const { user } = await openMenu()
      await user.keyboard('{ArrowDown}')
      expect(item('Default application')).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(row()).toHaveFocus()
    } finally {
      focus.mockRestore()
    }
  })

  it.each([
    ['Copy path', '', 'Copy path'],
    ['Copy path', '{ArrowDown}', 'Copy file contents'],
    ['Default application', '{ArrowDown}', 'New editor'],
  ])('keeps %s as the navigation origin after applications arrive, then %s Enter activates %s', async (start, move, expected) => {
    let respond!: (targets: unknown[]) => void
    mocks.getTargetsForPath.mockImplementationOnce(() => new Promise(resolve => { respond = resolve }))
    const { user, onOpen } = await openMenu()
    await user.keyboard(start === 'Copy path' ? '{End}{ArrowUp}' : '{ArrowDown}')
    const original = item(start)
    await waitFor(() => expect(original).toHaveFocus())
    await act(async () => respond([
      { id: 'system-default', kind: 'system_default', label: 'System default' },
      { id: 'editor', kind: 'application', label: 'New editor' },
      { id: 'viewer', kind: 'application', label: 'New viewer' },
      { id: 'explorer', kind: 'file_manager', label: 'Explorer' },
    ]))
    expect(item('New viewer')).toBeVisible()
    expect(original).toHaveFocus()
    if (move) await user.keyboard(move)
    await waitFor(() => expect(item(expected)).toHaveFocus())
    expectNoAction(onOpen)
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(mocks.openTarget.mock.calls).toEqual(expected === 'New editor' ? [['editor', '/repo/README.md']] : [])
    expect(mocks.getWorkspaceFile.mock.calls).toEqual(expected === 'Copy file contents' ? [[SESSION, 'README.md']] : [])
    const copied = expected === 'Copy path' ? '/repo/README.md' : 'file'
    expect(mocks.copyText.mock.calls).toEqual(expected === 'New editor' ? [] : [[copied]])
    expect(onOpen).not.toHaveBeenCalled()
    expect(references()).toEqual([])
  })

  it('repositions after delayed application discovery without resetting focus or opening a target', async () => {
    let resize = () => {}
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback }
      observe() {}
      disconnect() {}
    })
    vi.stubGlobal('innerWidth', 375)
    vi.stubGlobal('innerHeight', 568)
    let respond!: (targets: unknown[]) => void
    mocks.getTargetsForPath.mockImplementationOnce(() => new Promise(resolve => { respond = resolve }))
    const actual = HTMLElement.prototype.getBoundingClientRect
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') !== 'menu') return actual.call(this)
      return this.textContent?.includes('New editor') ? new DOMRect(0, 0, 240, 370) : new DOMRect(0, 0, 170, 180)
    })
    try {
      const { onOpen } = await renderPane()
      fireEvent.contextMenu(row(), { clientX: 330, clientY: 300 })
      const menu = screen.getByRole('menu')
      expect(menu).toHaveStyle({ left: '197px', top: '300px' })
      const copy = item('Copy path')
      act(() => copy.focus())
      await act(async () => respond([{ id: 'editor', kind: 'application', label: 'New editor' }]))
      expect(item('New editor')).toBeVisible()
      act(() => resize())
      expect(menu).toHaveStyle({ left: '127px', top: '190px' })
      expect(copy).toHaveFocus()
      expectNoAction(onOpen)
      fireEvent.click(item('New editor'))
      expect(mocks.openTarget).toHaveBeenCalledExactlyOnceWith('editor', '/repo/README.md')
    } finally {
      bounds.mockRestore()
    }
  })

  it('honors an Escape consumed at the focused command', async () => {
    const { user } = await openMenu()
    const first = item('Add to chat')
    first.addEventListener('keydown', event => event.preventDefault(), { once: true })
    await user.keyboard('{Escape}')
    expect(first).toHaveFocus()
  })

  it('keeps IME and consumed keys inside the tree and dismisses one overlay per Escape', async () => {
    let resize: ResizeObserverCallback = () => {}
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resize = callback }
      observe() {}
      disconnect() {}
    })
    const user = userEvent.setup()
    const close = vi.fn()
    const onOpen = vi.fn()
    render(
      <WorkspaceTreeSidebar open collapseOnNarrow={false} onOpenChange={close}>
        <WorkspaceFileTreePane sessionId={SESSION} selectedPath={null} onOpen={onOpen} />
      </WorkspaceTreeSidebar>,
    )
    await screen.findByTestId('workspace-tree-row-README.md')
    act(() => resize([{ contentRect: { width: 412 } } as ResizeObserverEntry], {} as ResizeObserver))
    expect(screen.getByTestId('workspace-tree-sidebar')).toHaveAttribute('data-overlay', 'true')
    act(() => row().focus())
    fireEvent.keyDown(row(), { key: 'Enter', isComposing: true })
    fireEvent.keyDown(row(), { key: 'F10', shiftKey: true, keyCode: 229 })
    expect(screen.queryByRole('menu')).toBeNull()
    await user.keyboard('{Shift>}{F10}{/Shift}')
    const first = item('Add to chat')
    fireEvent.keyDown(first, { key: 'ArrowDown', isComposing: true })
    expect(first).toHaveFocus()
    expect(fireEvent.keyDown(first, { key: 'Enter', keyCode: 229 })).toBe(false)
    fireEvent.keyDown(first, { key: 'Escape', keyCode: 229 })
    const consumed = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true })
    consumed.preventDefault()
    fireEvent(first, consumed)
    expect(first).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(row()).toHaveFocus()
    expect(close).not.toHaveBeenCalled()
    const search = screen.getByRole('searchbox')
    act(() => search.focus())
    fireEvent.compositionStart(search)
    await user.keyboard('{ArrowDown}{Escape}')
    expect(search).toHaveFocus()
    expect(close).not.toHaveBeenCalled()
    fireEvent.compositionEnd(search)
    await user.keyboard('{Escape}')
    expect(close).toHaveBeenCalledExactlyOnceWith(false)
    expectNoAction(onOpen)
  })

  it('separates explicit touch actions from opening files and expanding directories', async () => {
    const html = document.documentElement
    const previous = html.getAttribute('data-touch-h5')
    html.setAttribute('data-touch-h5', 'true')
    try {
      const { onOpen } = await renderPane()
      const user = userEvent.setup()
      const more = screen.getByRole('button', { name: /More actions.*README.md/ })
      await user.pointer({ keys: '[TouchA]', target: more })
      expect(more).toHaveAttribute('aria-expanded', 'true')
      await user.keyboard('{Escape}')
      expect(more).toHaveFocus()
      await user.keyboard('{Enter}')
      await user.pointer({ keys: '[TouchB]', target: item('Add to chat') })
      expect(references()).toEqual([expect.objectContaining({ path: 'README.md', isDirectory: false })])
      await user.pointer({ keys: '[TouchC]', target: screen.getByRole('button', { name: /More actions.*src/ }) })
      expect(screen.getByRole('treeitem', { name: 'src' })).toHaveAttribute('aria-expanded', 'false')
      expect(item('Add to chat')).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(onOpen).not.toHaveBeenCalled()
      await user.pointer({ keys: '[TouchA]', target: row() })
      expect(onOpen).toHaveBeenCalledExactlyOnceWith('README.md')
    } finally {
      if (previous === null) html.removeAttribute('data-touch-h5')
      else html.setAttribute('data-touch-h5', previous)
    }
  })
})
