import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { marketApi } from '@/api/market'
import { Market } from '@/pages/Market'
import { useMarketStore } from '@/stores/marketStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { NormalizedSkillDetail } from '@/types/market'
import { FilePreview, type PreviewFileContent } from './FilePreview'

vi.mock('@/api/market')

const first = { path: 'A.txt', language: 'text', size: 5, content: 'Alpha', truncated: false }
const second = { path: 'B.txt', language: 'text', size: 5, content: 'Bravo', truncated: false }
const main = { path: 'SKILL.md', size: 12, language: 'markdown', tooBig: false }
const other = { ...main, path: 'other.md' }

function file(content: string, path = main.path): PreviewFileContent {
  return { path, content, language: 'markdown', size: content.length, truncated: false }
}

beforeEach(() => {
  useSettingsStore.setState({ locale: 'en' })
})

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
  useMarketStore.setState(useMarketStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

async function openSecondFile() {
  const pending = Promise.withResolvers<PreviewFileContent>()
  const loadFile = vi.fn<(path: string) => Promise<PreviewFileContent>>()
    .mockResolvedValueOnce(first)
    .mockReturnValueOnce(pending.promise)
  render(<FilePreview files={[first, second]} loadFile={loadFile} />)
  await screen.findByText(first.content)
  const firstRow = screen.getByRole('button', { name: /A\.txt/ })
  const secondRow = screen.getByRole('button', { name: /B\.txt/ })
  fireEvent.click(secondRow)
  expect(screen.getByTestId('market-file-loading')).toBeInTheDocument()
  return { firstRow, secondRow, pending, loadFile }
}

describe('FilePreview', () => {
  it('keeps the cached file visible when the previous load succeeds late', async () => {
    const { firstRow, secondRow, pending, loadFile } = await openSecondFile()
    fireEvent.click(firstRow)
    expect(screen.getByText(first.content)).toBeInTheDocument()
    await act(async () => pending.resolve(second))

    expect(screen.queryByText(second.content)).not.toBeInTheDocument()
    expect(screen.getByText(first.content)).toBeInTheDocument()
    fireEvent.click(secondRow)
    expect(screen.getByText(second.content)).toBeInTheDocument()
    expect(loadFile.mock.calls).toEqual([[first.path], [second.path]])
  })

  it('ignores a late error after returning to a cached file', async () => {
    const { firstRow, pending } = await openSecondFile()
    fireEvent.click(firstRow)
    await act(async () => pending.reject(new Error('Late failure')))

    expect(screen.queryByTestId('market-file-error')).not.toBeInTheDocument()
    expect(screen.getByText(first.content)).toBeInTheDocument()
  })

  it('marks only the current row while loading and after a cache hit', async () => {
    const { firstRow, secondRow, pending } = await openSecondFile()
    expect(screen.getByRole('button', { current: true })).toBe(secondRow)
    fireEvent.click(firstRow)
    expect(screen.getByRole('button', { current: true })).toBe(firstRow)
    await act(async () => pending.resolve(second))
    expect(screen.getByRole('button', { current: true })).toBe(firstRow)
  })

  it('retries the current file after a failure and caches the successful retry', async () => {
    const { firstRow, secondRow, pending, loadFile } = await openSecondFile()
    await act(async () => pending.reject(new Error('Load failed')))
    expect(screen.getByTestId('market-file-error')).toHaveTextContent('Load failed')
    loadFile.mockResolvedValueOnce(second)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(second.content)).toBeInTheDocument()
    expect(screen.queryByTestId('market-file-error')).not.toBeInTheDocument()

    fireEvent.click(firstRow)
    fireEvent.click(secondRow)
    expect(screen.getByText(second.content)).toBeInTheDocument()
    expect(loadFile.mock.calls).toEqual([[first.path], [second.path], [second.path]])
  })

  it('does not let an older result for the same path bypass a retry', async () => {
    const { firstRow, secondRow, pending, loadFile } = await openSecondFile()
    fireEvent.click(firstRow)
    loadFile.mockRejectedValueOnce(new Error('Newer failure')).mockResolvedValueOnce(second)
    fireEvent.click(secondRow)
    expect(await screen.findByText('Newer failure')).toBeInTheDocument()
    await act(async () => pending.resolve({ ...second, content: 'Stale' }))

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(loadFile).toHaveBeenCalledTimes(4)
    expect(await screen.findByText(second.content)).toBeInTheDocument()
  })

  it('never caches an older response over a newer read of the same path', async () => {
    const pending = Promise.withResolvers<PreviewFileContent>()
    const read = vi.fn<(path: string) => Promise<PreviewFileContent>>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(file('new body'))
      .mockResolvedValueOnce(file('other body', other.path))
    render(<FilePreview files={[main, other]} loadFile={read} />)
    await act(async () => screen.getByTestId('market-file-item-SKILL.md').click())
    expect(screen.getByText('new body')).toBeInTheDocument()
    await act(async () => pending.resolve(file('old body')))
    await act(async () => screen.getByTestId('market-file-item-other.md').click())
    fireEvent.click(screen.getByTestId('market-file-item-SKILL.md'))
    expect(screen.getByTestId('market-file-preview')).toHaveTextContent('new body')
    expect(read).toHaveBeenCalledTimes(3)
  })

  it.each(['success', 'failure'])('resets the preview and ignores a previous source’s late %s', async outcome => {
    const late = Promise.withResolvers<PreviewFileContent>()
    const previous = vi.fn().mockResolvedValueOnce(file('first body')).mockReturnValueOnce(late.promise)
    const next = vi.fn(async (path: string) => file(path === main.path ? 'new source' : 'new other body', path))
    const files = [main, other]
    const view = render(<FilePreview files={files} loadFile={previous} />)
    await screen.findByText('first body')
    fireEvent.click(screen.getByTestId('market-file-item-other.md'))
    await act(async () => view.rerender(<FilePreview files={files} loadFile={next} />))
    await act(async () => {
      if (outcome === 'failure') late.reject(new Error('old source unavailable'))
      else late.resolve(file('other old body', other.path))
    })
    expect(screen.getByTestId('market-file-preview')).toHaveTextContent('new source')
    expect(screen.queryByTestId('market-file-error')).not.toBeInTheDocument()
    const mainRow = screen.getByTestId('market-file-item-SKILL.md')
    expect(screen.getByRole('button', { current: true })).toBe(mainRow)
    fireEvent.click(mainRow)
    expect(screen.getByTestId('market-file-preview')).toHaveTextContent('new source')
    expect(next).toHaveBeenCalledExactlyOnceWith(main.path)

    await act(async () => screen.getByTestId('market-file-item-other.md').click())
    expect(screen.getByTestId('market-file-preview')).toHaveTextContent('new other body')
    expect(next.mock.calls).toEqual([[main.path], [other.path]])
  })

  it('retries a current error and reuses the successful preview', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(file('recovered'))
    render(<FilePreview files={[main]} loadFile={read} />)
    const retry = await screen.findByRole('button', { name: 'Retry' })
    await act(async () => retry.click())
    fireEvent.click(screen.getByTestId('market-file-item-SKILL.md'))
    expect(screen.getByTestId('market-file-preview')).toHaveTextContent('recovered')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('preserves explicit languages and requires a matching final filename extension', async () => {
    const files = [
      { path: 'badge.tsx', language: 'javascript' },
      { path: 'badge.jsx', language: 'json' },
      { path: 'unknown.tsx', language: 'typescript-custom' },
      { path: 'notes.jsx', language: 'text' },
      { path: 'dir.tsx/index.ts', language: 'typescript' },
      { path: 'sample.jsx.bak', language: 'javascript' },
      { path: 'snippet.tsx:12', language: 'typescript' },
      { path: '.jsx', language: 'javascript' },
    ].map(entry => ({ ...entry, size: 2 }))
    const read = vi.fn(async () => ({ ...files[0]!, content: '42', truncated: false }))
    render(<FilePreview files={files} loadFile={read} />)
    await screen.findByText('42')
    for (const entry of files) {
      expect(screen.getByTestId(`market-file-item-${entry.path}`)).toHaveTextContent(`${entry.language} ·`)
    }
    expect(read).toHaveBeenCalledTimes(1)
  })

  it.each(['tsx', 'jsx'])('keeps the code icon for an explicit %s language', async language => {
    const entry = { path: `Card.${language}`, language, size: 2 }
    render(<FilePreview files={[entry]} loadFile={async () => ({ ...entry, content: '42', truncated: false })} />)
    await screen.findByText('42')
    expect(screen.getByRole('button', { name: /Card\./ }).querySelector('svg')).toHaveClass('lucide-file-code-2')
  })
})

describe('Market file preview', () => {
  const detail: NormalizedSkillDetail = {
    id: 'clawhub:demo', slug: 'demo', source: 'clawhub', name: 'Demo', version: '1.0',
    author: { handle: 'alice' }, summary: 'Demo', description: 'Demo', stats: { downloads: 1 }, tags: [],
    securityStatus: 'benign', installState: 'installable', files: [main, other], totalSize: 24,
  }

  beforeEach(() => {
    useMarketStore.setState({ selectedId: detail.id, selectedOwner: 'alice', detail })
  })

  async function showFiles() {
    render(<Market />)
    await act(async () => screen.getByTestId('skill-detail-tab-files').click())
    return screen.getByTestId('market-file-preview')
  }

  it.each([
    ['src/Card.TSX', 'typescript', 'tsx'],
    ['src\\Card.jsx', 'javascript', 'jsx'],
  ])('refines the legacy language of %s across the list, preview and code block', async (path, language, expected) => {
    const content = 'const view = <Badge label="示例" />'
    const entry = { path, language, size: content.length, tooBig: false }
    useMarketStore.setState({ detail: { ...detail, files: [main, entry] } })
    const read = vi.mocked(marketApi.fileContent)
      .mockResolvedValueOnce({ file: file('first body') })
      .mockResolvedValueOnce({ file: { ...entry, content, truncated: false } })
    const preview = await showFiles()
    const button = screen.getByTestId(`market-file-item-${path}`)
    expect(button).toHaveTextContent(`${expected} ·`)
    expect(button.querySelector('svg')).toHaveClass('lucide-file-code-2')
    expect(read).toHaveBeenCalledTimes(1)

    await act(async () => button.click())
    expect(button).toHaveAttribute('aria-current', 'true')
    expect(screen.getAllByText(expected)).toHaveLength(2)
    expect(preview.querySelector('.token.attr-name')).toHaveTextContent('label')
    expect(read.mock.calls.map(args => args[2])).toEqual([main.path, path])
  })

  it.each(['success', 'failure'])('keeps a cached file selected after another file’s late %s', async outcome => {
    const pending = Promise.withResolvers<{ file: PreviewFileContent }>()
    const read = vi.mocked(marketApi.fileContent)
      .mockResolvedValueOnce({ file: file('first body') })
      .mockReturnValueOnce(pending.promise)
    const preview = await showFiles()
    expect(preview).toHaveTextContent('first body')
    fireEvent.click(screen.getByTestId('market-file-item-other.md'))
    expect(screen.getByTestId('market-file-loading')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('market-file-item-SKILL.md'))
    expect(preview).toHaveTextContent('first body')
    await act(async () => {
      if (outcome === 'failure') pending.reject(new Error('late failure'))
      else pending.resolve({ file: file('other body', other.path) })
    })
    expect(preview).toHaveTextContent('first body')
    expect(screen.queryByTestId('market-file-error')).toBeNull()
    expect(read.mock.calls.map(args => args[2])).toEqual([main.path, other.path])
  })

  it.each([
    ['fresh', '2.0'],
    ['cached', '2.0'],
    ['fresh', undefined],
    ['cached', undefined],
  ])('opens the new legacy release for the same publisher and path (%s, version %s)', async (source, version) => {
    const original = { ...detail, version: version ? '1.0' : undefined }
    useMarketStore.setState({ detail: original })
    const read = vi.mocked(marketApi.fileContent)
      .mockResolvedValueOnce({ file: file('original body') })
      .mockResolvedValueOnce({ file: file('revised body') })
    const newer = { ...original, version }
    const lookup = vi.mocked(marketApi.detail).mockResolvedValue({ skill: newer, sourceStatus: { status: 'ok' } })
    useMarketStore.setState({ detailCache: new Map([['clawhub:demo@alice', newer]]) })
    expect(await showFiles()).toHaveTextContent('original body')
    await act(() => useMarketStore.getState().openDetail(detail.id, 'alice', source === 'fresh'))
    await act(async () => screen.getByTestId('skill-detail-tab-files').click())
    expect(screen.getByTestId('market-file-preview')).toHaveTextContent('revised body')
    expect(lookup).toHaveBeenCalledTimes(source === 'fresh' ? 1 : 0)
    expect(read).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenLastCalledWith('clawhub', 'demo', main.path, 'alice')
  })

  it('keeps the selected file and pending read through a language change and an install-state update', async () => {
    const pending = Promise.withResolvers<{ file: PreviewFileContent }>()
    const read = vi.mocked(marketApi.fileContent)
      .mockResolvedValueOnce({ file: file('first body') })
      .mockReturnValueOnce(pending.promise)
    const preview = await showFiles()
    const button = screen.getByTestId('market-file-item-other.md')
    button.focus()
    fireEvent.click(button)
    act(() => useSettingsStore.setState({ locale: 'zh' }))
    act(() => useMarketStore.setState({ detail: { ...detail, installState: 'installed' } }))
    await act(async () => pending.resolve({ file: file('other body', other.path) }))
    expect(preview).toHaveTextContent('other body')
    expect(screen.getByRole('button', { current: true, name: /other\.md/ })).toBe(button)
    expect(button).toHaveFocus()
    expect(read).toHaveBeenCalledTimes(2)
  })
})
