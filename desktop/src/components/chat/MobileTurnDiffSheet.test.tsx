import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorkspaceEvent, WorkspaceRequest } from '../../../../src/shared/phoneWorkspace'
import { sessionsApi } from '../../api/sessions'
import * as phone from '../../lib/phoneWorkspace'
import { useSettingsStore } from '../../stores/settingsStore'
import * as highlighter from '../workspace/workspaceDiffHighlighter'
import { CurrentTurnChangeCard } from './CurrentTurnChangeCard'
import { MobileTurnDiffSheet } from './MobileTurnDiffSheet'

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected browser fetch')))
  useSettingsStore.setState({ locale: 'en' })
  vi.spyOn(sessionsApi, 'getTurnCheckpointDiff')
  vi.spyOn(sessionsApi, 'getWorkspaceDiff')
})

afterEach(() => {
  cleanup()
  window.dispatchEvent(new Event('pagehide'))
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const sessionId = '073b8670-9249-4ea5-8241-93295d30d2e6'

function phoneSession(local = true) {
  vi.stubEnv('MODE', 'phone-workspace')
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.connected = true
  if (local) workspace.projectRoot = '/phone'
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  return {
    sessionId,
    targetUserMessageId: 'turn-1',
    userMessageIndex: 1,
    paths: ['note.txt', 'other.txt'],
    openPath: 'note.txt',
    onOpenPathChange: vi.fn(),
  }
}

it.each(['lan', 'remote'])('reads a missing turn then the requested live patch through the paired %s card and bridge', async host => {
  vi.stubEnv('MODE', 'phone-workspace')
  const messages: WorkspaceRequest[] = []
  const workspace = new phone.PhoneWorkspace({ postMessage: raw => messages.push(JSON.parse(raw)) })
  const receive = (event: WorkspaceEvent) => window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
  const started = workspace.start()
  expect(messages.shift()).toEqual({ type: 'hello' })
  receive({ type: 'welcome', name: 'Computer', remote: host === 'remote' })
  await started
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)

  const path = 'notes/任务 #1%2F.md'
  const workDir = 'D:/project'
  const target = { targetUserMessageId: 'turn-1', userMessageIndex: 0, userMessageCount: 1 }
  const code = { available: true, filesChanged: [workDir + '/' + path], insertions: 1, deletions: 0 }
  const undo = vi.fn()
  render(<CurrentTurnChangeCard sessionId={sessionId} checkpoint={{ target, code }} workDir={workDir}
    error={null} isUndoing={false} isLatest expanded onExpandedChange={vi.fn()} onUndo={undo} />)
  fireEvent.click(screen.getByTitle(path))
  const root = '/api/sessions/' + sessionId + '/'
  const frozen = root + 'turn-checkpoints/diff?' + new URLSearchParams({
    frozen: 'true', targetUserMessageId: 'turn-1', userMessageIndex: '0', path,
  })
  const request = { type: 'request', method: 'GET' }
  expect(messages).toEqual([{ ...request, id: 1, path: frozen }])
  await act(async () => {
    receive({ type: 'response', id: 1, status: 200, body: { state: 'missing', path, workDir, target } })
  })
  const compare = screen.getByRole('button', { name: 'Current workspace diff' })
  expect(compare).toHaveClass('min-h-11')
  expect(screen.getByRole('dialog')).toHaveAccessibleName('Turn changes ' + path)
  expect(screen.getByText('This turn has no recorded file snapshot.')).toBeVisible()
  expect(messages).toHaveLength(1)
  fireEvent.click(compare)
  expect(messages[1]).toEqual({ ...request, id: 2, path: root + 'workspace/diff?' + new URLSearchParams({ path }) })
  await act(async () => {
    receive({ type: 'response', id: 2, status: 200, body: { state: 'ok', path, diff: '@@ -0,0 +1 @@\n+latest edit' } })
  })
  expect(screen.getByRole('dialog')).toHaveAccessibleName('Current workspace diff ' + path)
  expect(screen.getByRole('grid')).toHaveTextContent('latest edit')
  expect(screen.getByTestId('workspace-diff-scroll')).toHaveClass('[&_[data-diff-gutter-utility-slot]]:hidden')
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  fireEvent.click(screen.getByTitle(path))
  expect(messages[2]).toEqual({ ...request, id: 3, path: frozen })
  await act(async () => {
    receive({ type: 'response', id: 3, status: 401, body: { message: 'Device pairing required' } })
  })
  expect(screen.getByRole('alert')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Current workspace diff' })).toBeNull()
  expect(screen.queryByRole('grid')).toBeNull()
  expect(messages).toHaveLength(3)
  expect(undo).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('requires an explicit switch to the current phone diff and opens each file on its own frozen turn', async () => {
  const props = phoneSession()
  const path = props.openPath
  vi.mocked(sessionsApi.getTurnCheckpointDiff)
    .mockResolvedValueOnce({ state: 'missing', path })
    .mockResolvedValueOnce({ state: 'ok', path: 'other.txt', diff: '@@ -0,0 +1 @@\n+other turn file' })
    .mockResolvedValueOnce({ state: 'ok', path, diff: '@@ -0,0 +1 @@\n+recorded note' })
  vi.mocked(sessionsApi.getWorkspaceDiff).mockResolvedValueOnce({ state: 'ok', path, diff: '@@ -0,0 +1 @@\n+later edit' })
  const { rerender } = render(<MobileTurnDiffSheet {...props} />)
  expect(await screen.findByText('This turn has no recorded file snapshot.')).toBeVisible()
  expect(sessionsApi.getTurnCheckpointDiff).toHaveBeenCalledWith(props.sessionId, 'turn-1', path, 1, true)
  expect(sessionsApi.getWorkspaceDiff).not.toHaveBeenCalled()
  const current = screen.getByRole('button', { name: 'Current workspace diff' })
  expect(current).toHaveClass('min-h-11')
  fireEvent.click(current)
  expect(await screen.findByRole('grid')).toHaveTextContent('later edit')
  expect(sessionsApi.getWorkspaceDiff).toHaveBeenCalledExactlyOnceWith(props.sessionId, path)
  expect(screen.getByRole('dialog')).toHaveAccessibleName(/Current workspace diff/)
  expect(screen.getByTestId('workspace-diff-scroll')).toHaveClass('[&_[data-diff-gutter-utility-slot]]:hidden')
  fireEvent.click(screen.getByRole('button', { name: 'Next file' }))
  expect(props.onOpenPathChange).toHaveBeenCalledWith('other.txt')
  rerender(<MobileTurnDiffSheet {...props} openPath="other.txt" />)
  expect(await screen.findByRole('grid')).toHaveTextContent('other turn file')
  expect(screen.queryByText('Current workspace diff')).toBeNull()
  rerender(<MobileTurnDiffSheet {...props} openPath={null} />)
  rerender(<MobileTurnDiffSheet {...props} />)
  expect(await screen.findByRole('grid')).toHaveTextContent('recorded note')
  expect(sessionsApi.getWorkspaceDiff).toHaveBeenCalledOnce()
})

it('rejects a current patch for another file and reopens the original file on its turn', async () => {
  const props = phoneSession()
  const path = props.openPath
  vi.mocked(sessionsApi.getTurnCheckpointDiff)
    .mockResolvedValueOnce({ state: 'missing', path })
    .mockResolvedValueOnce({ state: 'ok', path, diff: '@@ -0,0 +1 @@\n+recorded again' })
  vi.mocked(sessionsApi.getWorkspaceDiff).mockResolvedValueOnce({
    state: 'ok', path: 'wrong.txt', diff: '@@ -0,0 +1 @@\n+unrelated',
  })
  const { rerender } = render(<MobileTurnDiffSheet {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Current workspace diff' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the change.')
  expect(screen.queryByRole('grid')).toBeNull()
  rerender(<MobileTurnDiffSheet {...props} openPath={null} />)
  rerender(<MobileTurnDiffSheet {...props} />)
  expect(await screen.findByRole('grid')).toHaveTextContent('recorded again')
  expect(screen.getByRole('dialog')).toHaveAccessibleName(/Turn changes/)
  expect(sessionsApi.getWorkspaceDiff).toHaveBeenCalledOnce()
})

it('ignores a late current response when the selected turn changes for the same path', async () => {
  const props = phoneSession()
  const path = props.openPath
  vi.mocked(sessionsApi.getTurnCheckpointDiff)
    .mockResolvedValueOnce({ state: 'missing', path })
    .mockResolvedValueOnce({ state: 'ok', path, diff: '@@ -0,0 +1 @@\n+second turn' })
  let finish!: () => void
  vi.mocked(sessionsApi.getWorkspaceDiff).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ state: 'ok', path, diff: '@@ -0,0 +1 @@\n+late edit' })
  }))
  const { rerender } = render(<MobileTurnDiffSheet {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Current workspace diff' }))
  rerender(<MobileTurnDiffSheet {...props} targetUserMessageId="turn-2" userMessageIndex={2} />)
  expect(await screen.findByRole('grid')).toHaveTextContent('second turn')
  await act(async () => finish())
  expect(screen.getByRole('grid')).toHaveTextContent('second turn')
  expect(screen.queryByText('late edit')).toBeNull()
})

it.each([
  { local: false, path: 'note.txt', message: /Open it on the computer/ },
  { local: true, path: '../outside.txt', message: /no recorded file snapshot/ },
  { local: true, path: 'binary.dat', error: 'Cannot compare as text', message: /Unable to load this comparison/ },
  { local: true, path: 'other-project.txt', workDir: '/another', message: /no recorded file snapshot/ },
])('keeps the current comparison unavailable for $path (local $local)', async ({ local, path, error, workDir, message }) => {
  const props = phoneSession(local)
  vi.mocked(sessionsApi.getTurnCheckpointDiff).mockResolvedValueOnce({ state: 'missing', path, error, workDir })
  render(<MobileTurnDiffSheet {...props} paths={[path]} openPath={path} />)
  expect(await screen.findByText(message)).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Current workspace diff' })).toBeNull()
  expect(sessionsApi.getWorkspaceDiff).not.toHaveBeenCalled()
})

it('marks changed words in the phone workspace without a Worker or main-thread Shiki', async () => {
  vi.stubEnv('MODE', 'phone-workspace')
  const worker = vi.fn(() => { throw new Error('Workers blocked by WebView CSP') })
  vi.stubGlobal('Worker', worker)
  const shiki = vi.spyOn(highlighter, 'highlightWorkspaceDiff').mockResolvedValue({
    engine: 'plain', tokensByRowId: {}, wordRangesByRowId: {},
  })
  const path = 'src/a.ts'
  vi.mocked(sessionsApi.getTurnCheckpointDiff).mockResolvedValueOnce({
    state: 'ok',
    path,
    diff: [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-const before = true',
      '+const after = true',
    ].join('\n'),
  })

  render(
    <MobileTurnDiffSheet
      sessionId="s1"
      targetUserMessageId="m1"
      paths={[path]}
      openPath={path}
      onOpenPathChange={vi.fn()}
    />,
  )

  expect(await screen.findByText('before')).toHaveAttribute('data-diff-word-change', 'deletion')
  expect(screen.getByText('after')).toHaveAttribute('data-diff-word-change', 'addition')
  const code = screen.getByTestId('workspace-code')
  expect(code).toHaveTextContent('const before = true')
  expect(code).toHaveTextContent('const after = true')
  expect(code).toHaveAttribute('data-highlight-engine', 'plain')
  expect(worker).not.toHaveBeenCalled()
  expect(shiki).not.toHaveBeenCalled()
})
