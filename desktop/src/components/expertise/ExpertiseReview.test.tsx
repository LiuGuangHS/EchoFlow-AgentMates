import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExpertiseSelection } from '../../../../src/shared/expertise'
import { sessionsApi } from '@/api/sessions'
import { wsManager } from '@/api/websocket'
import { ChatInput } from '@/components/chat/ChatInput'
import { getComposerText, setComposerSelection, stubRangeGeometry } from '@/components/chat/composerTestUtils'
import { MessageList } from '@/components/chat/MessageList'
import { clearDisclosureMemory } from '@/lib/disclosureMemory'
import type { ExpertiseTurn } from '@/lib/turnCompletion'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { connectExpertise, useExpertiseStore } from '@/stores/expertiseStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { ExpertiseReview } from './ExpertiseReview'

const expertise = useExpertiseStore.getState()
const locale = useSettingsStore.getState().locale
const selected: ExpertiseSelection = { version: 1, ids: ['research', 'coding', 'writing', 'data-analysis'] }
const turn: ExpertiseTurn = {
  prompt: {
    type: 'user_text', id: 'user', timestamp: 1, content: '不超过 10 字',
    expertise: selected,
  },
  tools: [
    { type: 'tool_use', id: 'read', toolUseId: 'r', timestamp: 2, toolName: 'Read', input: { file_path: '/refs.md' } },
    { type: 'tool_result', id: 'file', toolUseId: 'r', timestamp: 3, content: '17\t10.1038/nature14539', isError: false },
    { type: 'tool_use', id: 'run', toolUseId: 'b', timestamp: 4, toolName: 'Bash', input: { command: 'bun test' } },
    { type: 'tool_result', id: 'result', toolUseId: 'b', timestamp: 5, content: 'failed', isError: true },
  ],
}
const reply = '有效率 **12/40**（35%）。执行了 `bun test`。'
const button = (name: string) => screen.getByRole('button', { name })
const request = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }))

beforeEach(() => {
  vi.stubGlobal('fetch', request.mockClear())
  useSettingsStore.setState({ locale: 'zh' })
  useExpertiseStore.setState({ scope: 1, status: 'ready' })
})

afterEach(() => {
  cleanup()
  clearDisclosureMemory()
  useSettingsStore.setState({ locale })
  useExpertiseStore.setState(expertise, true)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ExpertiseReview', () => {
  it('reviews the same answer only on the four-expertise turn and appends both requests before one manual send', async ({ onTestFinished }) => {
    vi.spyOn(sessionsApi, 'getExpertise').mockResolvedValue({ expertise: selected })
    vi.spyOn(sessionsApi, 'appendPrompt').mockResolvedValue({ ok: true })
    vi.spyOn(wsManager, 'connect').mockImplementation(() => {})
    vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
    vi.spyOn(wsManager, 'isSynchronized').mockReturnValue(true)
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const messages = () => send.mock.calls.filter(([, frame]) => frame.type === 'user_message')
    const chat = useChatStore.getState()
    onTestFinished(stubRangeGeometry())
    onTestFinished(() => {
      const timer = useChatStore.getState().sessions.paper?.elapsedTimer
      if (timer) clearInterval(timer)
      useChatStore.setState(chat, true)
    })
    useExpertiseStore.setState({ preferences: { defaults: [], presets: [], projects: {}, revision: 1 } })
    const prompt = { ...turn.prompt, content: '不超过 20 字' }
    const content = reply + '回答声称全部测试已经顺利通过。'
    const file = { type: 'file', name: 'notes.pdf', path: '/project/notes.pdf' } as const
    const session = createDefaultSessionState()
    session.connectionState = 'connected'
    session.historyStatus = 'ready'
    session.historyHydrated = true
    session.composerDraft = { input: '保留这段草稿。', attachments: [{ id: 'notes', ...file }] }
    session.messages = [
      { ...prompt, id: 'general', expertise: { version: 1, ids: [] } },
      ...turn.tools.map(tool => ({ ...tool, id: 'general-' + tool.id, toolUseId: 'general-' + tool.toolUseId })),
      { id: 'first', type: 'assistant_text', content, timestamp: 6 },
      { ...prompt, timestamp: 7 },
      ...turn.tools.map(tool => ({ ...tool, timestamp: tool.timestamp + 6 })),
      { id: 'second', type: 'assistant_text', content, timestamp: 12 },
    ]
    useChatStore.setState({ sessions: { paper: session } })
    const { container } = render(<><MessageList sessionId="paper" /><ChatInput sessionId="paper" compact /></>)

    const selection = await screen.findByRole('button', { name: '专长：科研、编程、专业写作、数据分析' })
    expect(container.querySelector('[data-chat-render-item-key="first"]')).toHaveTextContent('回答声称全部测试已经顺利通过。')
    const checks = button('待复核 · 比例、篇幅、命令')
    const citations = button('本轮材料中的 DOI · 1 条')
    for (const control of [checks, citations]) {
      expect(control.closest('[data-chat-render-item-key]')).toHaveAttribute('data-chat-render-item-key', 'second')
    }
    setComposerSelection(2)
    fireEvent.click(checks)
    fireEvent.click(button('起草修订请求'))
    await waitFor(() => expect(getComposerText()).toContain('12/40 = 30%，回答为 35%'))
    const revision = getComposerText()
    expect(revision).toMatch(/^保留这段草稿。\n\n/)
    expect(revision).toContain('正文 40 个非空字符，提问上限为 20 个')
    expect(revision).toContain('Bash 返回错误')
    expect(revision).not.toMatch(/bun test|10\.1038|failed/)
    fireEvent.click(citations)
    fireEvent.click(button('起草补充出处请求'))
    await waitFor(() => expect(getComposerText()).toContain('10.1038/nature14539'))
    const draft = getComposerText()
    expect(draft.startsWith(revision + '\n\n请对照本轮材料')).toBe(true)
    expect(draft.match(/10\.1038\/nature14539/g)).toHaveLength(1)
    expect(draft).not.toContain('/refs.md')
    expect(selection).toHaveAccessibleName('专长：科研、编程、专业写作、数据分析')
    expect(selection).toBeEnabled()
    expect(screen.getByTestId('composer-attachment-tray')).toHaveTextContent('notes.pdf')
    expect(messages()).toEqual([])
    fireEvent.click(button('运行'))
    await waitFor(() => expect(messages()).toEqual([['paper', expect.objectContaining({
      type: 'user_message', content: draft, attachments: [expect.objectContaining(file)], expertise: selected,
    })]]))
    for (const [input] of request.mock.calls) {
      expect(input instanceof Request ? input.url : String(input)).not.toContain('api.crossref.org')
    }
  })

  it('keeps material DOIs independent from a combined request to recheck arithmetic, length and command results', () => {
    const queue = vi.spyOn(useChatStore.getState(), 'queueComposerInsertion').mockImplementation(() => {})
    render(<ExpertiseReview sessionId="paper" turn={turn} reply={reply} />)
    const summary = button('待复核 · 比例、篇幅、命令')
    fireEvent.click(summary)
    expect(button('本轮材料中的 DOI · 1 条')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('12/40 = 30%，回答为 35%')).toBeVisible()
    expect(screen.getByText('正文 25 个非空字符，提问上限为 10 个')).toBeVisible()
    expect(screen.getByText('bun test')).toBeVisible()
    expect(screen.getByText('Bash 返回错误')).toBeVisible()
    expect(queue).not.toHaveBeenCalled()
    fireEvent.click(button('起草修订请求'))
    expect(queue).toHaveBeenCalledOnce()
    const [sessionId, insertion] = queue.mock.calls[0]!
    expect(sessionId).toBe('paper')
    expect(insertion.appendParagraph).toBe(true)
    expect(insertion.text).toContain('12/40 = 30%')
    expect(insertion.text).toContain('正文 25 个非空字符')
    expect(insertion.text).toContain('Bash 返回错误')
    expect(insertion.text).not.toContain('bun test')
    fireEvent.click(button('本轮材料中的 DOI · 1 条'))
    expect(button('refs.md:17')).toBeVisible()
    expect(summary).toHaveAttribute('aria-expanded', 'true')
  })

  it('rejects revision and source requests after expertise is retired but before the old controls unmount', async () => {
    const queue = vi.spyOn(useChatStore.getState(), 'queueComposerInsertion').mockImplementation(() => {})
    render(<ExpertiseReview sessionId="paper" turn={turn} reply={reply} />)
    fireEvent.click(button('待复核 · 比例、篇幅、命令'))
    fireEvent.click(button('本轮材料中的 DOI · 1 条'))
    const revision = button('起草修订请求')
    const sources = button('起草补充出处请求')
    await act(async () => {
      void connectExpertise()
      fireEvent.click(revision)
      fireEvent.click(sources)
    })
    expect(queue).not.toHaveBeenCalled()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('shows only selected checks and offers a revision only for issues', () => {
    const input: ExpertiseTurn = {
      ...turn, prompt: { ...turn.prompt, expertise: { version: 1, ids: ['data-analysis'] } },
    }
    const { rerender } = render(<ExpertiseReview sessionId="a" turn={input} reply="1/4（25%）" />)
    fireEvent.click(button('已核对 · 比例'))
    expect(screen.getByText('1/4 = 25%')).toBeVisible()
    expect(screen.queryByRole('button', { name: '起草修订请求' })).toBeNull()
    expect(screen.queryByText(/DOI/)).toBeNull()
    rerender(<ExpertiseReview sessionId="b" turn={input} reply="1/0（25%）" />)
    const check = button('待复核 · 比例')
    expect(check).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(check)
    expect(screen.getByText(/分母为零/)).toBeVisible()
    rerender(<ExpertiseReview sessionId="b" turn={input} reply="Plain prose." />)
    expect(screen.queryByRole('button')).toBeNull()
  })
})
