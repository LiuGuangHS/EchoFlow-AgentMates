import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sessionsApi, type WorkspaceChangedFile } from '@/api/sessions'
import { WorkspaceChangesFallback } from '@/components/chat/WorkspaceChangesFallback'
import * as workspace from '@/lib/phoneWorkspace'
import { useSettingsStore } from '@/stores/settingsStore'
import { WorkspaceChangedFiles } from './WorkspaceChangedFiles'

const sessionId = '073b8670-9249-4ea5-8241-93295d30d2e6'
const path = 'tasks.md'
const files: WorkspaceChangedFile[] = [{ path, status: 'added', additions: 3, deletions: 0 }]

beforeEach(() => {
  vi.stubEnv('MODE', 'phone-workspace')
  const phone = new workspace.PhoneWorkspace({ postMessage: vi.fn() })
  phone.connected = true
  phone.projectRoot = '/phone'
  vi.spyOn(workspace, 'getPhoneWorkspace').mockReturnValue(phone)
  useSettingsStore.setState({ locale: 'en' })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

it('rechecks the live file after an empty comparison without caching the previous result', async () => {
  const diff = vi.spyOn(sessionsApi, 'getWorkspaceDiff')
    .mockResolvedValueOnce({ state: 'ok', path, diff: '' })
    .mockResolvedValueOnce({ state: 'ok', path, diff: '@@ -0,0 +1 @@\n+new task' })
  render(<WorkspaceChangedFiles sessionId={sessionId} files={files} />)
  const button = screen.getByRole('button', { name: 'tasks.md diff' })
  expect(button).toHaveTextContent('+3')
  fireEvent.click(button)
  expect(await screen.findByText('No changes in this comparison')).toBeVisible()
  fireEvent.click(button)
  fireEvent.click(button)
  expect(await screen.findByRole('grid')).toHaveTextContent('new task')
  expect(diff).toHaveBeenCalledTimes(2)
})

it.each([
  { state: 'ok' as const, path: 'another.md', diff: '@@ -0,0 +1 @@\n+unrelated' },
  { state: 'ok' as const, path },
  { state: 'missing' as const, path },
])('keeps a mismatched or unavailable result out of the patch and allows retry (%o)', async result => {
  vi.spyOn(sessionsApi, 'getWorkspaceDiff').mockResolvedValue(result)
  render(<WorkspaceChangedFiles sessionId={sessionId} files={files} />)
  fireEvent.click(screen.getByRole('button', { name: 'tasks.md diff' }))
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.queryByRole('grid')).toBeNull()
  expect(screen.getByRole('button', { name: 'Retry' })).toHaveClass('min-h-11')
  expect(screen.getByRole('button', { name: 'Open current content of tasks.md' })).toBeEnabled()
})

it.each(['lan', 'remote'])('compares the paired fallback without fetching the list again or using a turn (%s)', async host => {
  const phone = workspace.getPhoneWorkspace()!
  phone.projectRoot = undefined
  phone.remote = host === 'remote'
  const status = vi.spyOn(sessionsApi, 'getWorkspaceStatus').mockRejectedValue(new Error('already loaded'))
  const turn = vi.spyOn(sessionsApi, 'getTurnCheckpointDiff').mockRejectedValue(new Error('history unavailable'))
  const diff = vi.spyOn(sessionsApi, 'getWorkspaceDiff').mockResolvedValue({
    state: 'ok', path, diff: '@@ -0,0 +1 @@\n+current content',
  })
  render(<WorkspaceChangesFallback sessionId={sessionId} files={files} />)
  fireEvent.click(screen.getByRole('button', { name: 'Show 1 changed files' }))
  expect(diff).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: path + ' diff' }))
  const patch = await screen.findByRole('grid')
  expect(patch).toHaveTextContent('current content')
  expect(patch.querySelector('button')).toBeNull()
  const added = patch.querySelector('[data-row-text="current content"]')?.closest('[role="row"]')
  expect(added?.querySelector('[data-diff-line-number="new"]')).toHaveTextContent('1')
  expect(diff).toHaveBeenCalledExactlyOnceWith(sessionId, path)
  expect(status).not.toHaveBeenCalled()
  expect(turn).not.toHaveBeenCalled()
})

it('withholds paired comparisons for old session IDs, unsafe renames and retired connections', () => {
  const phone = workspace.getPhoneWorkspace()!
  phone.projectRoot = undefined
  const { rerender } = render(<WorkspaceChangedFiles sessionId="legacy-session" files={files} />)
  expect(screen.queryByRole('button', { name: path + ' diff' })).toBeNull()
  const renamed: WorkspaceChangedFile = { ...files[0]!, status: 'renamed', oldPath: '../private.md' }
  rerender(<WorkspaceChangedFiles sessionId={sessionId} files={[renamed]} />)
  expect(screen.queryByText(renamed.oldPath!)).toBeNull()
  expect(screen.queryByRole('button', { name: path + ' diff' })).toBeNull()
  phone.connected = false
  rerender(<WorkspaceChangedFiles sessionId={sessionId} files={files} />)
  expect(screen.queryByRole('button', { name: path + ' diff' })).toBeNull()
})
