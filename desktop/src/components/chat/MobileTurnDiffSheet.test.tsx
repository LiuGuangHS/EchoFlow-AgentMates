import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { sessionsApi } from '../../api/sessions'
import * as phone from '../../lib/phoneWorkspace'
import { useSettingsStore } from '../../stores/settingsStore'
import * as highlighter from '../workspace/workspaceDiffHighlighter'
import { MobileTurnDiffSheet } from './MobileTurnDiffSheet'

vi.mock('../../api/sessions', () => ({ sessionsApi: { getTurnCheckpointDiff: vi.fn(), getWorkspaceDiff: vi.fn() } }))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

function phoneSession(local = true) {
  vi.stubEnv('MODE', 'phone-workspace')
  useSettingsStore.setState({ locale: 'en' })
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.connected = true
  if (local) workspace.projectRoot = '/phone'
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  return {
    sessionId: '073b8670-9249-4ea5-8241-93295d30d2e6',
    targetUserMessageId: 'turn-1',
    userMessageIndex: 1,
    paths: ['note.txt', 'other.txt'],
    openPath: 'note.txt',
    onOpenPathChange: vi.fn(),
  }
}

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
])('keeps the current comparison unavailable for $path (local $local)', async ({ local, path, error, message }) => {
  const props = phoneSession(local)
  vi.mocked(sessionsApi.getTurnCheckpointDiff).mockResolvedValueOnce({ state: 'missing', path, error })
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
