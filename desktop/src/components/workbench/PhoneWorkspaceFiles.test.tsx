import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorkspaceEvent } from '../../../../src/shared/phoneWorkspace'
import type { WorkspaceTreeEntry } from '@/api/sessions'
import * as workspace from '@/lib/phoneWorkspace'
import type { WorkspaceFileTab } from '@/lib/workspace/types'
import { useSettingsStore } from '@/stores/settingsStore'
import { useWorkspaceContentStore } from '@/stores/workspaceContentStore'
import { PhoneWorkspaceFiles } from './PhoneWorkspaceFiles'

const sessionId = '073b8670-9249-4ea5-8241-93295d30d2e6'
const root = '/api/sessions/' + sessionId + '/workspace/'
const tab: WorkspaceFileTab = { kind: 'file', dock: 'side', id: 'files', createdAt: 0, path: '', preview: true }
const path = 'notes/任务 #1%2F.md'

beforeEach(() => {
  vi.stubEnv('MODE', 'phone-workspace')
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected browser fetch')))
  useSettingsStore.setState({ locale: 'en' })
})

afterEach(() => {
  cleanup()
  window.dispatchEvent(new Event('pagehide'))
  useWorkspaceContentStore.getState().clearSession(sessionId)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function receive(event: WorkspaceEvent) {
  window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
}

async function setup(host: 'local' | 'lan' | 'remote' = 'local', tree: Record<string, WorkspaceTreeEntry[]> = {}) {
  const messages: unknown[] = []
  const phone = new workspace.PhoneWorkspace({ postMessage: raw => messages.push(JSON.parse(raw)) })
  const started = phone.start()
  expect(messages.shift()).toEqual({ type: 'hello' })
  receive({ type: 'welcome', name: 'Device', projectRoot: host === 'local' ? '/phone' : undefined, remote: host === 'remote' })
  await started
  const subscribe = vi.spyOn(phone, 'onWorkspaceImported')
  vi.spyOn(workspace, 'getPhoneWorkspace').mockReturnValue(phone)
  vi.spyOn(workspace, 'getPhoneTransport').mockReturnValue(phone)
  const status = {
    state: 'ok', isGitRepo: false, workDir: host === 'local' ? '/phone/project' : 'D:/project',
    changedFiles: [
      { path, oldPath: 'notes/old.md', status: 'renamed', additions: 1, deletions: 1 },
      { path: 'gone.ts', status: 'deleted', additions: 0, deletions: 1 },
    ],
  }
  const request = vi.spyOn(phone, 'request').mockImplementation(async (method, url) => {
    const { pathname, searchParams } = new URL(url, 'https://fixture.invalid')
    if (method === 'GET' && pathname === root + 'tree') {
      const directory = searchParams.get('path') ?? ''
      return Response.json({ state: 'ok', path: directory, entries: tree[directory] ?? [] })
    }
    if (method === 'GET' && pathname === root + 'status') return Response.json(status)
    if (method === 'GET' && pathname === root + 'diff') {
      const file = searchParams.get('path')
      const diff = file === path
        ? ['diff --session a/notes/old.md b/' + path, '--- a/notes/old.md', '+++ b/' + path,
          '@@ -1 +1 @@', '-old line', '+new line'].join('\n')
        : '@@ -1 +0,0 @@\n-removed'
      return Response.json({ state: 'ok', path: file, diff })
    }
    throw new Error('Unexpected route: ' + url)
  })
  const view = render(<PhoneWorkspaceFiles sessionId={sessionId} sessionRoot={status.workDir} tab={tab} phone={phone} />)
  return { messages, request, status, tree, subscribe, view, phone }
}

it('reveals the actual imported copy in a cached collapsed folder even under a stale filter', async () => {
  const { request, tree, messages, subscribe } = await setup('local', {
    '': [{ name: 'notes', path: 'notes', isDirectory: true }],
    notes: [{ name: 'old.md', path: 'notes/old.md', isDirectory: false }],
  })
  const folder = await screen.findByRole('treeitem', { name: 'notes' })
  fireEvent.click(folder)
  await screen.findByText('old.md')
  fireEvent.click(folder)
  expect(screen.queryByText('old.md')).toBeNull()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'old' } })
  fireEvent.click(screen.getByRole('button', { name: 'Import' }))
  expect(messages).toEqual([{ type: 'files', sessionId }])
  const name = '任务 #1%2F (1).md'
  const copy = 'notes/' + name
  tree.notes!.push({ name, path: copy, isDirectory: false })
  act(() => receive({ type: 'workspaceImported', sessionId, path: copy }))
  const selected = await screen.findByRole('treeitem', { name })
  expect(selected).toBeVisible()
  expect(selected).toHaveAttribute('aria-selected', 'true')
  expect(selected).toHaveClass('h-11')
  expect(screen.getByRole('searchbox')).toHaveValue('')
  expect(screen.getByRole('treeitem', { name: 'notes' })).toHaveAttribute('aria-expanded', 'true')
  expect(request.mock.calls.map(([, url]) => url)).toEqual([
    root + 'tree', root + 'tree?path=notes', root + 'tree', root + 'tree?path=notes',
  ])
  fireEvent.click(screen.getByRole('treeitem', { name: 'notes' }))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh workspace' }))
  expect(await screen.findByRole('treeitem', { name: 'notes' })).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('treeitem', { name })).toBeNull()
  expect(subscribe).toHaveBeenCalledOnce()
  expect(fetch).not.toHaveBeenCalled()
})

it('reveals a new nested destination absent from the collapsed parent cache', async () => {
  const { tree, request, messages } = await setup('local', {
    '': [{ name: 'notes', path: 'notes', isDirectory: true }],
    notes: [{ name: 'old.txt', path: 'notes/old.txt', isDirectory: false }],
  })
  const folder = await screen.findByRole('treeitem', { name: 'notes' })
  fireEvent.click(folder)
  await screen.findByText('old.txt')
  fireEvent.click(folder)
  const destination = 'notes/子目录 %20'
  const copy = destination + '/new.bin'
  tree.notes!.push({ name: '子目录 %20', path: destination, isDirectory: true })
  tree[destination] = [{ name: 'new.bin', path: copy, isDirectory: false }]
  act(() => receive({ type: 'workspaceImported', sessionId, path: copy }))
  const file = await screen.findByRole('treeitem', { name: 'new.bin' })
  expect(file).toHaveAttribute('aria-selected', 'true')
  expect(file).toHaveAttribute('aria-level', '3')
  fireEvent.click(file)
  expect(messages).toEqual([{ type: 'file', sessionId, path: copy }])
  expect(request.mock.calls.slice(2).map(([, url]) => url)).toEqual([
    root + 'tree', root + 'tree?path=notes', root + 'tree?' + new URLSearchParams({ path: destination }),
  ])
})

it('returns from current changes to verified tree rows for successive imports, with one live subscription', async () => {
  const { tree, request, subscribe, view } = await setup()
  await screen.findByText('No files')
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  await screen.findByRole('button', { name: path + ' diff' })
  fireEvent.click(screen.getByRole('button', { name: 'Import' }))
  for (const name of ['one.txt', 'two.txt']) {
    tree[''] = [...(tree[''] ?? []), { name, path: name, isDirectory: false }]
    act(() => receive({ type: 'workspaceImported', sessionId, path: name }))
    expect(await screen.findByRole('treeitem', { name })).toHaveAttribute('aria-selected', 'true')
  }
  expect(screen.getByRole('treeitem', { name: 'one.txt' })).toHaveAttribute('aria-selected', 'false')
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree', root + 'status', root + 'tree', root + 'tree'])
  expect(subscribe).toHaveBeenCalledOnce()
  view.unmount()
  const store = useWorkspaceContentStore.getState()
  store.setTreeView(sessionId, { filter: 'preserve' })
  act(() => receive({ type: 'workspaceImported', sessionId, path: 'after-close.txt' }))
  expect(useWorkspaceContentStore.getState().treeViewBySession[sessionId]?.filter).toBe('preserve')
  expect(useWorkspaceContentStore.getState().getTree(sessionId, '')?.entries).toHaveLength(2)
})

it('ignores another session, an unsafe path and a previous device with the same session id', async () => {
  const { request, tree } = await setup()
  await screen.findByText('No files')
  tree[''] = [{ name: 'hidden.txt', path: 'hidden.txt', isDirectory: false }]
  const imported = { type: 'workspaceImported', sessionId, path: 'hidden.txt' } as const
  act(() => receive({ ...imported, sessionId: '2e4e33f7-ad4e-4cd4-801e-a724ecb28e37' }))
  act(() => receive({ ...imported, path: '../outside.txt' }))
  const other = new workspace.PhoneWorkspace({ postMessage: vi.fn() })
  other.connected = true
  vi.mocked(workspace.getPhoneWorkspace).mockReturnValue(other)
  act(() => receive(imported))
  expect(request).toHaveBeenCalledOnce()
  expect(screen.queryByRole('treeitem')).toBeNull()
})

it('keeps the file filter clear target at least 44px with room for search text', async () => {
  await setup()
  await screen.findByText('No files')
  const input = screen.getByRole('searchbox')
  fireEvent.change(input, { target: { value: 'old' } })
  const clear = screen.getByRole('button', { name: 'Clear file filter' })
  expect(input.nextElementSibling).toBe(clear)
  expect(screen.getByTestId('workspace-file-tree').parentElement).toHaveClass(
    '[&_input[type=search]+button]:min-h-11', '[&_input[type=search]+button]:min-w-11', '[&_input[type=search]]:pr-12',
  )
  fireEvent.click(clear)
  expect(input).toHaveValue('')
})

it('reads current changes in a plain local project, loading only the selected patch through the session bridge', async () => {
  const { request, messages } = await setup()
  await screen.findByText('No files')
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree'])
  const show = screen.getByRole('button', { name: 'Changed files' })
  expect(show).toHaveClass('min-h-11')
  fireEvent.click(show)
  const toggle = await screen.findByRole('button', { name: path + ' diff' })
  expect(screen.getByRole('dialog')).toHaveAccessibleName('Current workspace diff')
  expect(screen.getByText('notes/old.md')).toBeVisible()
  expect(request).toHaveBeenCalledTimes(2)
  fireEvent.click(toggle)
  const patch = await screen.findByRole('grid', { name: path + ' diff' })
  expect(patch).toHaveTextContent('old line')
  expect(patch).toHaveTextContent('new line')
  expect(patch).not.toHaveTextContent('diff --session')
  expect(patch.querySelector('[data-diff-mode="unified"]')).toBeInTheDocument()
  expect(patch.querySelector('[data-row-text="new line"]')).toHaveStyle({ whiteSpace: 'pre-wrap' })
  expect(screen.getByTestId('workspace-diff-scroll')).toHaveClass('[&_[data-diff-gutter-utility-slot]]:hidden')
  expect(screen.queryByRole('button', { name: /stage|discard|undo/i })).toBeNull()
  expect(screen.getByRole('button', { name: 'Open current content of gone.ts' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'gone.ts diff' }))
  expect(await screen.findByRole('grid', { name: 'gone.ts diff' })).toHaveTextContent('removed')
  expect(screen.getAllByRole('grid')).toHaveLength(1)
  expect(request.mock.calls.map(([method, url]) => [method, url])).toEqual([
    ['GET', root + 'tree'],
    ['GET', root + 'status'],
    ['GET', root + 'diff?' + new URLSearchParams({ path })],
    ['GET', root + 'diff?path=gone.ts'],
  ])
  fireEvent.click(screen.getByRole('button', { name: 'File tree' }))
  await screen.findByRole('searchbox')
  fireEvent.click(screen.getByRole('button', { name: 'Import' }))
  expect(messages).toEqual([{ type: 'files', sessionId }])
  expect(fetch).not.toHaveBeenCalled()
})

it('refreshes the project status and handles a failed read, unavailable comparison and no changes', async () => {
  const { request, status } = await setup()
  await screen.findByText('No files')
  const sheet = within(screen.getByRole('dialog'))
  fireEvent.click(sheet.getByRole('button', { name: 'Changed files' }))
  const change = await sheet.findByRole('button', { name: path + ' diff' })
  request.mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(change)
  expect(await sheet.findByRole('alert')).toBeVisible()
  request.mockResolvedValueOnce(Response.json({ state: 'not_git_repo', path }))
  fireEvent.click(sheet.getByRole('button', { name: 'Retry' }))
  expect(await sheet.findByText('Unable to load this comparison.')).toBeVisible()
  expect(sheet.queryByRole('grid')).toBeNull()
  status.changedFiles = []
  fireEvent.click(sheet.getByRole('button', { name: 'Refresh workspace' }))
  expect(await sheet.findByText('No current workspace changes were found.')).toBeVisible()
  expect(sheet.queryByRole('button', { name: path + ' diff' })).toBeNull()
})

it('does not list changes from another root or retain a covered status request', async () => {
  const { request, status } = await setup()
  await screen.findByText('No files')
  status.workDir = '/other'
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(/outside the workspace/)
  expect(screen.queryByText(path)).toBeNull()
  request.mockImplementationOnce((_method, _url, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
  }))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh workspace' }))
  const signal = request.mock.calls.at(-1)![2]
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'File tree' })) })
  expect(signal.aborted).toBe(true)
  expect(screen.getByRole('searchbox')).toBeVisible()
})

it('flags unsafe status paths, keeps valid siblings available and clears them if refresh fails', async () => {
  const { status, request } = await setup()
  await screen.findByText('No files')
  status.changedFiles.push({ path: '../outside.md', status: 'modified', additions: 1, deletions: 0 })
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  expect(await screen.findByRole('button', { name: path + ' diff' })).toBeVisible()
  expect(screen.queryByText('../outside.md')).toBeNull()
  expect(screen.getByRole('alert')).toBeVisible()
  request.mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh workspace' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load workspace data.')
  expect(screen.queryByRole('button', { name: path + ' diff' })).toBeNull()
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree', root + 'status', root + 'status'])
})

it.each(['lan', 'remote'] as const)('keeps the paired native files action and reads changes only on demand (%s)', async host => {
  const { messages, subscribe, request, status } = await setup(host)
  await screen.findByText('No files')
  expect(screen.queryByRole('button', { name: 'Import' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'All files' }))
  expect(messages).toEqual([{ type: 'files', sessionId }])
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree'])
  status.isGitRepo = true
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  const compare = await screen.findByRole('button', { name: path + ' diff' })
  expect(compare).toHaveClass('min-h-11', 'min-w-11')
  expect(screen.queryByRole('button', { name: 'Changed files' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Open current content of gone.ts' })).toBeDisabled()
  expect(request).toHaveBeenCalledTimes(2)
  fireEvent.click(compare)
  expect(await screen.findByRole('grid', { name: path + ' diff' })).toHaveTextContent('new line')
  expect(screen.queryByRole('button', { name: /stage|discard|undo|import/i })).toBeNull()
  expect(request.mock.calls.map(([method, url]) => [method, url])).toEqual([
    ['GET', root + 'tree'],
    ['GET', root + 'status'],
    ['GET', root + 'diff?' + new URLSearchParams({ path })],
  ])
  fireEvent.click(screen.getByRole('button', { name: 'File tree' }))
  expect(await screen.findByRole('searchbox')).toBeVisible()
  expect(subscribe).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('hides changes for a restored legacy session outside the paired bridge routes', async () => {
  const { phone, view, request, subscribe } = await setup('lan')
  await screen.findByText('No files')
  view.rerender(<PhoneWorkspaceFiles sessionId="old-session" tab={tab} phone={phone} />)
  expect(screen.queryByRole('button', { name: 'Changed files' })).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent(/outside the workspace/)
  expect(request).toHaveBeenCalledOnce()
  expect(subscribe).not.toHaveBeenCalled()
})

it.each([204, 401, 403, 404, 413])('keeps native files and the tree reachable on a paired status failure (%i)', async code => {
  const { request, messages, subscribe } = await setup('remote')
  await screen.findByText('No files')
  request.mockResolvedValueOnce(new Response(null, { status: code }))
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load workspace data.')
  expect(screen.queryByText('No current workspace changes were found.')).toBeNull()
  expect(request.mock.calls.map(([, url]) => url)).toEqual([root + 'tree', root + 'status'])
  fireEvent.click(screen.getByRole('button', { name: 'All files' }))
  expect(messages).toEqual([{ type: 'files', sessionId }])
  fireEvent.click(screen.getByRole('button', { name: 'File tree' }))
  expect(await screen.findByRole('searchbox')).toBeVisible()
  expect(subscribe).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps a paired plain folder distinct from an incomplete status and a missing diff endpoint', async () => {
  const { request, messages } = await setup('lan')
  await screen.findByText('No files')
  request.mockResolvedValueOnce(Response.json({ state: 'not_git_repo', changedFiles: [] }))
  fireEvent.click(screen.getByRole('button', { name: 'Changed files' }))
  expect(await screen.findByText('This folder is not a Git repository.')).toBeVisible()
  const refresh = screen.getByRole('button', { name: 'Refresh workspace' })
  request.mockResolvedValueOnce(Response.json({ state: 'ok', workDir: 'D:/project' }))
  fireEvent.click(refresh)
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load workspace data.')
  fireEvent.click(refresh)
  const compare = await screen.findByRole('button', { name: path + ' diff' })
  request.mockResolvedValueOnce(Response.json({ error: 'Unsupported' }, { status: 404 }))
  fireEvent.click(compare)
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the change.')
  expect(screen.queryByRole('grid')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Open current content of ' + path }))
  expect(messages).toEqual([{ type: 'file', sessionId, path }])
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByRole('grid')).toHaveTextContent('new line')
  expect(request.mock.calls.map(([, url]) => url)).toEqual([
    root + 'tree', root + 'status', root + 'status', root + 'status',
    root + 'diff?' + new URLSearchParams({ path }), root + 'diff?' + new URLSearchParams({ path }),
  ])
})
