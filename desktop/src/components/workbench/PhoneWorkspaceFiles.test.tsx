import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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
  useWorkspaceContentStore.getState().clearSession(sessionId)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function setup(local = true) {
  const messages: unknown[] = []
  const phone = new workspace.PhoneWorkspace({ postMessage: raw => messages.push(JSON.parse(raw)) })
  phone.connected = true
  if (local) phone.projectRoot = '/phone'
  vi.spyOn(workspace, 'getPhoneWorkspace').mockReturnValue(phone)
  vi.spyOn(workspace, 'getPhoneTransport').mockReturnValue(phone)
  const status = {
    state: 'ok', isGitRepo: false, workDir: '/phone/project',
    changedFiles: [
      { path, oldPath: 'notes/old.md', status: 'renamed', additions: 1, deletions: 1 },
      { path: 'gone.ts', status: 'deleted', additions: 0, deletions: 1 },
    ],
  }
  const request = vi.spyOn(phone, 'request').mockImplementation(async (method, url) => {
    const { pathname, searchParams } = new URL(url, 'https://fixture.invalid')
    if (method === 'GET' && pathname === root + 'tree') return Response.json({ state: 'ok', path: '', entries: [] })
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
  render(<PhoneWorkspaceFiles sessionId={sessionId} sessionRoot="/phone/project" tab={tab} phone={phone} />)
  return { messages, request, status }
}

it('reads current changes in a plain local project, loading only the selected patch through the session bridge', async () => {
  const { request, messages } = setup()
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
  const { request, status } = setup()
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
  const { request, status } = setup()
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
  const { status, request } = setup()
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

it('keeps the paired native files action', async () => {
  const { messages } = setup(false)
  await screen.findByText('No files')
  expect(screen.queryByRole('button', { name: 'Changed files' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'All files' }))
  expect(messages).toEqual([{ type: 'files', sessionId }])
})
