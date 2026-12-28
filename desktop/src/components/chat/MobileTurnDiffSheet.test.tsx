import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { sessionsApi } from '../../api/sessions'
import * as highlighter from '../workspace/workspaceDiffHighlighter'
import { MobileTurnDiffSheet } from './MobileTurnDiffSheet'

vi.mock('../../api/sessions', () => ({ sessionsApi: { getTurnCheckpointDiff: vi.fn() } }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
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
