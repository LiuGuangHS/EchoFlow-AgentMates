import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import * as clipboard from '@/lib/clipboard'
import { highlightWorkspaceCode, highlightWorkspaceDiff } from '../workspace/workspaceDiffHighlighter'
import { parseWorkspaceDiff } from '../workspace/workspaceDiffModel'
import { CodeViewer } from './CodeViewer'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

// A rejected initialization survives module resets in Oniguruma 4.1.0. Keep
// this cold-start case isolated from tests that need a working WASM engine.
it('bounds failed WASM startup and preserves Prism, copying and diff word marks', async () => {
  vi.stubEnv('MODE', 'development')
  const instantiate = vi.spyOn(WebAssembly, 'instantiate').mockRejectedValue(new Error('WASM unavailable'))
  const copy = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
  const code = 'const title = "原文 🧭"'
  const { container } = render(<CodeViewer code={code} language="ts" />)
  await waitFor(() => expect(instantiate).toHaveBeenCalledTimes(2))
  expect(container.querySelector('[data-highlight-engine="prism"]')?.textContent).toBe(code)
  expect(container.querySelector('[data-highlight-engine="shiki"]')).toBeNull()
  await act(async () => { fireEvent.click(screen.getByRole('button')) })
  expect(copy.mock.calls).toEqual([[code]])

  const files = parseWorkspaceDiff([
    '--- a/count.ts', '+++ b/count.ts', '@@ -1 +1 @@', '-const count = 41', '+const count = 42',
  ].join('\n'))
  const preview = await highlightWorkspaceCode({ value: code, language: 'ts' })
  const diff = await highlightWorkspaceDiff({ files, path: 'count.ts' })
  expect(preview.engine).toBe('plain')
  expect(diff.engine).toBe('plain')
  expect(Object.keys(diff.wordRangesByRowId)).toHaveLength(2)
  expect(instantiate).toHaveBeenCalledTimes(2)
})
