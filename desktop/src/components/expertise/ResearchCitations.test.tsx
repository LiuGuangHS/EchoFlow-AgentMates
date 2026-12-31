import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import { clearDisclosureMemory } from '@/lib/disclosureMemory'
import { openPreviewLink } from '@/lib/openPreviewLink'
import { copyTextToClipboard } from '@/lib/clipboard'
import type { ExpertiseTurn } from '@/lib/turnCompletion'
import { connectExpertise, useExpertiseStore } from '@/stores/expertiseStore'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { ExpertiseReview } from './ExpertiseReview'

vi.mock('@/lib/openPreviewLink', () => ({ openPreviewLink: vi.fn() }))
vi.mock('@/lib/clipboard', () => ({ copyTextToClipboard: vi.fn(async () => true) }))

const originalLocale = useSettingsStore.getState().locale
const expertise = useExpertiseStore.getState()
const request = vi.fn<typeof fetch>()
const doi = '10.1038/nature14539'
const missing = '10.1038/nature14538'
const turn: ExpertiseTurn = {
  prompt: { id: 'u', type: 'user_text', content: 'Private context', timestamp: 1, expertise: { version: 1, ids: ['research'] } },
  tools: [
    { id: 'tool', type: 'tool_use', toolUseId: 't', toolName: 'Read', input: { file_path: '/lab/papers.md' }, timestamp: 2 },
    { id: 'result', type: 'tool_result', toolUseId: 't', content: '17\tDeep learning, ' + doi, isError: false, timestamp: 3 },
  ],
}
let scope = 0
const answer = 'Compare ' + doi + ' and ' + missing
const summary = '核对引用 · 2 条中有 1 条未在本轮找到'
const lookupLabel = '在 Crossref 查询 '
const button = (name: string) => screen.getByRole('button', { name })
const view = (sessionId = 'a', reply = answer) => <ExpertiseReview turn={turn} sessionId={sessionId} reply={reply} />

beforeEach(() => {
  useSettingsStore.setState({ locale: 'zh' })
  useExpertiseStore.setState({ status: 'ready', scope: ++scope })
  vi.stubGlobal('fetch', request)
})

afterEach(() => {
  cleanup()
  clearDisclosureMemory()
  useSettingsStore.setState({ locale: originalLocale })
  useExpertiseStore.setState(expertise, true)
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  request.mockReset()
})

describe('ResearchCitations', () => {
  it('shows the possible typo, opens the exact source line and copies only unmatched references without a request', async () => {
    const { unmount } = render(view())
    expect(button(summary)).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(button(summary))
    expect(screen.getByText('与材料中的 ' + doi + ' 相差一位')).toBeVisible()
    fireEvent.click(screen.getAllByRole('button', { name: 'papers.md:17' })[0]!)
    expect(openPreviewLink).toHaveBeenCalledWith({ path: '/lab/papers.md', line: 17 }, 'a')
    fireEvent.click(button('复制待核对引用'))
    await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledWith(missing))
    unmount()
    render(view())
    expect(button(summary)).toHaveAttribute('aria-expanded', 'true')
    expect(request).not.toHaveBeenCalled()
  })

  it('separates registration metadata from the local check and retries an interrupted lookup', async () => {
    request.mockRejectedValueOnce(new TypeError('Offline'))
    request.mockResolvedValueOnce(new Response('', { status: 404 }))
    request.mockResolvedValueOnce(Response.json({
      status: 'ok', message: { DOI: missing, title: ['Another title'], issued: { 'date-parts': [[2016]] } },
    }))
    render(view())
    fireEvent.click(button(summary))
    expect(request).not.toHaveBeenCalled()
    fireEvent.click(button(lookupLabel + missing))
    expect(button(lookupLabel + doi)).toBeDisabled()
    expect(await screen.findByText('无法获取 Crossref 记录，请重试。')).toBeVisible()
    fireEvent.click(button(lookupLabel + missing))
    expect(await screen.findByText('Crossref 未收录该 DOI。')).toBeVisible()
    fireEvent.click(button(lookupLabel + missing))
    const title = await screen.findByText('Another title')
    expect(title.parentElement).toHaveTextContent('Crossref · Another title (2016)')
    expect(screen.getByText('本轮材料中未找到')).toBeVisible()
    expect(button(summary)).toHaveAttribute('aria-expanded', 'true')
    expect(request.mock.calls.map(([url]) => url)).toEqual(Array(3).fill('https://api.crossref.org/works/10.1038%2Fnature14538'))
    fireEvent.click(button(summary))
    fireEvent.click(button(summary))
    expect(screen.getByText('Another title')).toBeVisible()
  })

  it('can compare a suggested DOI even when only the wrong one appears in the answer', async () => {
    const queue = vi.spyOn(useChatStore.getState(), 'queueComposerInsertion').mockImplementation(() => {})
    try {
      request.mockResolvedValueOnce(Response.json({ status: 'ok', message: { DOI: missing, title: ['Addendum'] } }))
      request.mockResolvedValueOnce(Response.json({ status: 'ok', message: { DOI: doi, title: ['Deep learning'] } }))
      const { unmount } = render(view('single', missing))
      const label = '核对引用 · 1 条中有 1 条未在本轮找到'
      fireEvent.click(button(label))
      expect(request).not.toHaveBeenCalled()
      fireEvent.click(button(lookupLabel + missing))
      expect(await screen.findByText('Addendum')).toBeVisible()
      expect(request).toHaveBeenCalledOnce()
      expect(button(lookupLabel + doi)).toHaveAccessibleDescription('点击查询时，仅向 Crossref 发送该条 DOI。')
      fireEvent.click(button(lookupLabel + doi))
      expect(await screen.findByText('Deep learning')).toBeVisible()
      expect(screen.getByText('本轮材料中未找到')).toBeVisible()
      expect(request).toHaveBeenCalledTimes(2)
      expect(request.mock.calls).toEqual([missing, doi].map(value => [
        'https://api.crossref.org/works/' + encodeURIComponent(value),
        {
          signal: expect.any(AbortSignal), credentials: 'omit', referrerPolicy: 'no-referrer',
          redirect: 'error', cache: 'no-store',
        },
      ]))
      unmount()
      const restored = render(view('single', missing))
      expect(screen.getByText('Deep learning')).toBeVisible()
      expect(request).toHaveBeenCalledTimes(2)
      fireEvent.click(button('起草复核请求'))
      expect(queue).toHaveBeenCalledOnce()
      expect(queue).toHaveBeenCalledWith('single', {
        appendParagraph: true,
        text: expect.stringContaining(
          '- ' + missing + ' · Crossref · "Addendum"\n  与材料中的 ' + doi + ' 相差一位 · Crossref · "Deep learning"',
        ),
      })
      expect(queue.mock.calls[0]?.[1].text).not.toMatch(/Private context|\/lab\/papers\.md/)
      fireEvent.click(button(label))
      restored.unmount()
      render(view('single', missing))
      expect(button(label)).toHaveAttribute('aria-expanded', 'false')
      fireEvent.click(button(label))
      expect(screen.getByText('Addendum')).toBeVisible()
      expect(screen.getByText('Deep learning')).toBeVisible()
      expect(request).toHaveBeenCalledTimes(2)
    } finally {
      queue.mockRestore()
    }
  })

  it('adds a locally matched DOI to the follow-up after a Crossref miss and clears it on a successful retry', async () => {
    request.mockResolvedValueOnce(new Response('', { status: 404 }))
    request.mockResolvedValueOnce(Response.json({ status: 'ok', message: { DOI: doi, title: ['Deep learning'] } }))
    render(view('local', doi))
    const label = '核对引用 · 本轮材料中找到 1 条'
    fireEvent.click(button(label))
    expect(screen.queryByRole('button', { name: '起草复核请求' })).not.toBeInTheDocument()
    fireEvent.click(button(lookupLabel + doi))
    expect(await screen.findByText('Crossref 未收录该 DOI。')).toBeVisible()
    expect(button('核对引用 · 1 条中有 1 条待复核')).toBeVisible()
    expect(button('起草复核请求')).toBeVisible()
    fireEvent.click(button(lookupLabel + doi))
    expect(await screen.findByText('Deep learning')).toBeVisible()
    expect(button(label)).toBeVisible()
    expect(screen.queryByRole('button', { name: '起草复核请求' })).not.toBeInTheDocument()
  })

  it('aborts in flight when leaving a session and ignores the old response, including for the same DOI', async () => {
    let finish!: (response: Response) => void
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { rerender } = render(view())
    fireEvent.click(button(summary))
    fireEvent.click(button(lookupLabel + doi))
    await waitFor(() => expect(request).toHaveBeenCalledOnce())
    const signal = request.mock.calls[0]![1]!.signal!
    rerender(view('b'))
    expect(signal.aborted).toBe(true)
    expect(button(summary)).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(button(summary))
    await act(async () => finish(Response.json({ status: 'ok', message: { DOI: doi, title: ['Stale result'] } })))
    expect(screen.queryByText('Stale result')).not.toBeInTheDocument()
    expect(button(lookupLabel + doi)).toBeEnabled()
  })

  it('cancels an in-flight registration on disconnect and allows a fresh lookup for reused IDs', async () => {
    const previous = Promise.withResolvers<Response>()
    request.mockReturnValueOnce(previous.promise)
    request.mockResolvedValueOnce(Response.json({ status: 'ok', message: { DOI: missing, title: ['Fresh registration'] } }))
    render(view())
    fireEvent.click(button(summary))
    fireEvent.click(button(lookupLabel + missing))
    try {
      await waitFor(() => expect(request).toHaveBeenCalledOnce())
      const signal = request.mock.calls[0]?.[1]?.signal
      expect(signal?.aborted).toBe(false)
      act(() => {
        endConnection()
        void connectExpertise()
      })
      expect(signal?.aborted).toBe(true)
      expect(screen.queryByRole('button')).toBeNull()
      act(() => useExpertiseStore.setState({ status: 'ready' }))
      expect(button(summary)).toHaveAttribute('aria-expanded', 'false')
      fireEvent.click(button(summary))
      expect(button(lookupLabel + missing)).toBeEnabled()
      expect(request).toHaveBeenCalledOnce()
      fireEvent.click(button(lookupLabel + missing))
    } finally {
      previous.resolve(Response.json({ status: 'ok', message: { DOI: missing, title: ['Retired registration'] } }))
    }
    expect(await screen.findByText('Fresh registration')).toBeVisible()
    expect(screen.queryByText('Retired registration')).toBeNull()
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('rejects old citation actions before React unmounts a review when another host reuses the session ID', async ({ onTestFinished }) => {
    const { sessions } = useChatStore.getState()
    onTestFinished(() => useChatStore.setState({ sessions }))
    render(view('same', missing))
    fireEvent.click(button('核对引用 · 1 条中有 1 条未在本轮找到'))
    const source = button('papers.md:17')
    const copy = button('复制待核对引用')
    const followUp = button('起草复核请求')
    const lookup = button(lookupLabel + missing)
    const next = { ...createDefaultSessionState(), composerInsertion: { text: 'New host text', nonce: 1 } }
    await act(async () => {
      endConnection()
      void connectExpertise()
      useChatStore.setState({ sessions: { same: next } })
      fireEvent.click(followUp)
      fireEvent.click(source)
      fireEvent.click(copy)
      fireEvent.click(lookup)
    })
    expect({
      insertion: useChatStore.getState().sessions.same?.composerInsertion,
      previews: vi.mocked(openPreviewLink).mock.calls,
      copies: vi.mocked(copyTextToClipboard).mock.calls,
      lookups: request.mock.calls,
    }).toEqual({ insertion: next.composerInsertion, previews: [], copies: [], lookups: [] })
  })

  it('drops a queued DOI lookup when the connection ends before dispatch', async () => {
    render(view())
    fireEvent.click(button(summary))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await act(async () => {
        fireEvent.click(button(lookupLabel + doi))
        endConnection()
        await vi.runAllTimersAsync()
      })
      expect(request).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('isolates disclosure and lookup results when session and message IDs contain colons', async () => {
    request.mockResolvedValueOnce(Response.json({ status: 'ok', message: { DOI: doi, title: ['First session'] } }))
    const { rerender } = render(view('a:part'))
    fireEvent.click(button(summary))
    fireEvent.click(button(lookupLabel + doi))
    expect(await screen.findByText('First session')).toBeVisible()

    const other = { ...turn, prompt: { ...turn.prompt, id: 'part:u' } }
    rerender(<ExpertiseReview sessionId="a" turn={other} reply={answer} />)
    expect(button(summary)).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(button(summary))
    expect(screen.queryByText('First session')).toBeNull()
    expect(request).toHaveBeenCalledOnce()
  })

  it('offers a source request when the model omitted every DOI, without attributing the material to the reply', () => {
    const queue = vi.spyOn(useChatStore.getState(), 'queueComposerInsertion').mockImplementation(() => {})
    try {
      render(view('a', 'A summary without identifiers.'))
      fireEvent.click(button('本轮材料中的 DOI · 1 条'))
      expect(button('papers.md:17')).toBeVisible()
      expect(button(lookupLabel + doi)).toBeEnabled()
      expect(screen.queryByText('本轮材料中未找到')).toBeNull()
      fireEvent.click(button('起草补充出处请求'))
      expect(queue).toHaveBeenCalledWith('a', {
        appendParagraph: true, text: expect.stringContaining('只补充有原文支持的引用'),
      })
      expect(queue.mock.calls[0]?.[1].text).toContain(doi)
      expect(request).not.toHaveBeenCalled()
    } finally {
      queue.mockRestore()
    }
  })

  it('hides the disclosure without references in the answer or tools, or on a disabled connection', () => {
    const { rerender } = render(<ExpertiseReview turn={{ ...turn, tools: [] }} sessionId="a" reply="No references" />)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    rerender(view('a', doi))
    expect(button('核对引用 · 本轮材料中找到 1 条')).toBeInTheDocument()
    act(() => useExpertiseStore.setState({ status: 'disabled' }))
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps prompt-only mentions, mismatched link text and incomplete material out of a clean summary', () => {
    const fromPrompt = { ...turn, prompt: { ...turn.prompt, content: missing } }
    const { rerender } = render(<ExpertiseReview sessionId="a" turn={fromPrompt} reply={answer} />)
    fireEvent.click(button('核对引用 · 2 条中有 1 条待复核'))
    expect(screen.getByText('仅在提问中出现')).toBeVisible()
    rerender(view('a', '[' + missing + '](https://doi.org/' + doi + ')'))
    expect(button('核对引用 · 1 条中有 1 条待复核')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('链接文字中的 DOI 是 ' + missing + '，与目标不符')).toBeVisible()
    rerender(view('a', missing + '\nSome text\n… [truncated preview]'))
    expect(button('核对引用 · 仅完成部分核对')).toBeVisible()
    expect(screen.getByText('已核对的内容中未找到')).toBeVisible()
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps an open review and its lookups when saved IDs replace temporary ones, scoped to the connection', async () => {
    request.mockResolvedValueOnce(Response.json({ status: 'ok', message: { DOI: doi, title: ['Deep learning'] } }))
    const prompt = { ...turn.prompt, transcriptMessageId: 'saved' }
    const { unmount } = render(<ExpertiseReview sessionId="a" turn={{ ...turn, prompt }} reply={answer} />)
    fireEvent.click(button(summary))
    fireEvent.click(button(lookupLabel + doi))
    expect(await screen.findByText('Deep learning')).toBeVisible()
    unmount()
    const restored = { ...turn, prompt: { ...prompt, id: 'saved' } }
    render(<ExpertiseReview sessionId="a" turn={restored} reply={answer} />)
    expect(button(summary)).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('本轮材料中未找到')).toBeVisible()
    expect(screen.getByText('Deep learning')).toBeVisible()
    act(() => useExpertiseStore.setState({ scope: ++scope }))
    fireEvent.click(button(summary))
    expect(screen.queryByText('Deep learning')).toBeNull()
    expect(button(lookupLabel + doi)).toBeEnabled()
    expect(request).toHaveBeenCalledOnce()
  })
})
