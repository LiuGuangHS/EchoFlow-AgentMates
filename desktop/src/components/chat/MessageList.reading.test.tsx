import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sessionsApi } from '@/api/sessions'
import { teamsApi } from '@/api/teams'
import { clearDisclosureMemory } from '@/lib/disclosureMemory'
import { useChatAppearanceStore } from '@/stores/chatAppearanceStore'
import { createDefaultSessionState, registerAgentRunSession, useChatStore } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTeamStore } from '@/stores/teamStore'
import type { AgentRunStreamMessage, UIMessage } from '@/types/chat'
import { MessageBlock, MessageList, resetSessionScrollSnapshotsForTests } from './MessageList'
import { dropSession, getHeightsForSession } from './virtualHeightCache'

function replies(count: number): UIMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `reply-${index}`, type: 'assistant_text', content: `Reply ${index}`, timestamp: index,
  }))
}

const agents: UIMessage[] = [
  { id: 'first', type: 'tool_use', toolName: 'Agent', toolUseId: 'agent-a', input: { description: 'Verify' }, timestamp: 1 },
  { id: 'second', type: 'tool_use', toolName: 'Agent', toolUseId: 'agent-b', input: { description: 'Review' }, timestamp: 2 },
  { id: 'child', type: 'tool_use', toolName: 'Bash', toolUseId: 'shell', parentToolUseId: 'agent-a', input: { command: 'ls src' }, timestamp: 3 },
  { id: 'output', type: 'tool_result', toolUseId: 'shell', parentToolUseId: 'agent-a', content: 'original.ts', isError: false, timestamp: 4 },
]

function showMessages(messages: UIMessage[], sessionId = 'original') {
  useChatStore.setState(state => ({
    sessions: { ...state.sessions, [sessionId]: { ...createDefaultSessionState(), messages } },
  }))
}

function appendText(text: string, finish = false) {
  act(() => {
    const { handleServerMessage } = useChatStore.getState()
    handleServerMessage('original', { type: 'content_start', blockType: 'text' })
    handleServerMessage('original', { type: 'content_delta', text })
    handleServerMessage('original', { type: 'status', state: finish ? 'idle' : 'streaming' })
  })
}

function openAgentOutput() {
  fireEvent.click(screen.getByText('dispatched 2 agents'))
  fireEvent.click(screen.getAllByLabelText('Expand agent')[0]!)
  fireEvent.click(screen.getByText('ls src'))
  expect(screen.getByText('original.ts', { selector: 'pre' })).toBeVisible()
}

function scrollArea(container: HTMLElement) {
  const area = container.querySelector<HTMLElement>('.chat-scroll-area')!
  Object.defineProperty(area, 'clientHeight', { configurable: true, value: 400 })
  Object.defineProperty(area, 'scrollHeight', { configurable: true, value: 60_000 })
  fireEvent.wheel(area, { deltaY: -100 })
  return area
}

function mockRowGeometry(height: number) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const area = this.closest<HTMLElement>('.chat-scroll-area')
    if (!area || !this.dataset.chatRenderItemKey) return { top: 0, bottom: 0, height: 0 } as DOMRect
    let top = -area.scrollTop
    for (const node of this.parentElement!.children) {
      if (node === this) break
      if (node.hasAttribute('data-virtual-spacer')) top += parseFloat((node as HTMLElement).style.height)
      else top += node.hasAttribute('data-chat-render-item-key') ? height : 36
    }
    return { top, bottom: top + height, height, width: 400 } as DOMRect
  })
}

describe('MessageList reading position and disclosure choices', () => {
  const originalLocale = useSettingsStore.getState().locale
  const appearance = useChatAppearanceStore.getState().appearance
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(sessionsApi, 'getWorkspaceStatus').mockImplementation(() => new Promise(() => {}))
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    document.documentElement.removeAttribute('data-touch-h5')
    clearDisclosureMemory()
    resetSessionScrollSnapshotsForTests()
    for (const [sessionId, session] of Object.entries(useChatStore.getState().sessions)) {
      if (session.elapsedTimer) clearInterval(session.elapsedTimer)
      dropSession(sessionId)
    }
    useChatStore.setState({ sessions: {} })
    useTeamStore.getState().clearTeam()
    useChatAppearanceStore.getState().setAppearance(appearance)
    useSettingsStore.setState({ locale: originalLocale })
  })

  it.each([120, 60])('retains the agent and its selected child at the %i-row virtualization threshold', threshold => {
    const touch = threshold === 60
    if (touch) document.documentElement.setAttribute('data-touch-h5', 'true')
    const messages = [...replies(threshold - 2), ...agents]
    showMessages(messages)
    const { container } = render(<MessageList sessionId="original" mobileLayout={touch} />)
    expect(container.querySelector('[data-virtual-message-item]')).toBeNull()
    openAgentOutput()
    const toggle = screen.getByLabelText('Collapse agent')
    act(() => toggle.focus())
    appendText('Finished', true)
    expect(screen.getByText('dispatched 2 agents').closest('[data-virtual-message-item]')).toBeTruthy()
    expect(screen.getByText('dispatched 2 agents').closest('button')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText('Collapse agent')).toBeVisible()
    expect(toggle).toHaveFocus()
    expect(screen.getByText('original.ts', { selector: 'pre' })).toBeVisible()
  })

  it.each([120, 60])('keeps the expanded agent at the same reading position when row %i arrives', async threshold => {
    if (threshold === 60) document.documentElement.setAttribute('data-touch-h5', 'true')
    const messages = [...replies(threshold - 2), ...agents]
    mockRowGeometry(49.5)
    showMessages(messages)
    const { container } = render(<MessageList sessionId="original" mobileLayout={threshold === 60} />)
    const area = scrollArea(container)
    const scrollTop = (threshold - 2) * 49.5 - 266
    // Opening details can move the reader away from the bottom without a
    // scroll event. Simulate the native scroll reset when the window changes.
    Object.defineProperty(area, 'scrollHeight', {
      configurable: true,
      get: () => scrollTop + area.clientHeight + (area.querySelector('pre') ? 180 : 0),
    })
    fireEvent.scroll(area, { target: { scrollTop } })
    openAgentOutput()
    await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
    const groupTop = () => area.querySelector('[data-chat-render-item-key="group-first"]')?.getBoundingClientRect().top
    expect(groupTop()).toBe(266)
    area.scrollTop = 0
    appendText('Finished', true)
    expect(groupTop()).toBe(266)
    expect(screen.getByText('original.ts', { selector: 'pre' })).toBeVisible()
  })

  it('isolates the open activity group by session and restores it when an older page extends it', () => {
    const messages: UIMessage[] = [
      { id: 'read', type: 'tool_use', toolUseId: 'read-1', toolName: 'Read', input: { file_path: 'file.ts' }, timestamp: 1 },
      { id: 'body', type: 'tool_result', toolUseId: 'read-1', content: 'file contents', isError: false, timestamp: 2 },
      { id: 'thought', type: 'thinking', content: 'Consider this change', timestamp: 3 },
    ]
    showMessages(messages)
    showMessages(messages, 'branch')
    const view = render(<MessageList sessionId="original" />)
    const group = () => screen.getByTestId('activity-group')
    fireEvent.click(group().querySelector('[data-chat-disclosure]')!)
    expect(group()).toHaveAttribute('data-expanded', 'true')
    view.rerender(<MessageList sessionId="branch" />)
    expect(group()).toHaveAttribute('data-expanded', 'false')
    view.rerender(<MessageList sessionId="original" />)
    expect(group()).toHaveAttribute('data-expanded', 'true')
    view.unmount()

    showMessages([
      { id: 'earlier', type: 'tool_use', toolUseId: 'read-0', toolName: 'Read', input: { file_path: 'earlier.ts' }, timestamp: 0 },
      ...messages,
    ])
    render(<MessageList sessionId="original" />)
    expect(group()).toHaveAttribute('data-expanded', 'true')
    expect(screen.getByText('earlier.ts')).toBeVisible()
  })

  it('keeps standalone thoughts and results private to their session', () => {
    const messages: UIMessage[] = [
      { id: 'thought', type: 'thinking', content: 'Check status', timestamp: 1 },
      { id: 'result', type: 'tool_result', toolUseId: 'orphan', content: 'output '.repeat(50), isError: true, timestamp: 2 },
    ]
    showMessages(messages)
    showMessages(messages, 'branch')
    const view = render(<MessageList sessionId="original" />)
    const headers = () => Array.from(view.container.querySelectorAll('button[data-chat-disclosure]')).slice(0, 2)
    const choices = () => headers().map(header => header.getAttribute('aria-expanded'))
    headers().forEach(header => fireEvent.click(header))
    expect(choices()).toEqual(['true', 'true'])
    view.rerender(<MessageList sessionId="branch" />)
    expect(choices()).toEqual(['false', 'false'])
    view.rerender(<MessageList sessionId="original" />)
    expect(choices()).toEqual(['true', 'true'])
  })

  it('binds standalone results to the execution even when the message block is recycled', () => {
    const output = (toolUseId: string): UIMessage => ({
      id: 'same', type: 'tool_result', toolUseId, content: 'output '.repeat(50), isError: false, timestamp: 1,
    })
    const block = (toolUseId: string) => (
      <MessageBlock sessionId="original" message={output(toolUseId)} activeThinkingId={null} agentTaskNotifications={{}} />
    )
    const view = render(block('first'))
    const header = () => view.container.querySelector('button[data-chat-disclosure]')!
    fireEvent.click(header())
    expect(header()).toHaveAttribute('aria-expanded', 'true')
    view.rerender(block('second'))
    expect(header()).toHaveAttribute('aria-expanded', 'false')
    view.rerender(block('first'))
    expect(header()).toHaveAttribute('aria-expanded', 'true')
  })

  it.each([12, 150])('keeps the visible member reply at the same offset when %i older rows and a live tail arrive', async count => {
    const sessionId = 'team-member:worker@reading'
    useTeamStore.setState({ activeTeam: {
      name: 'reading', members: [{ agentId: 'worker@reading', role: 'worker', status: 'running' }],
    } })
    const entry = (index: number) => ({
      id: `member-${index}`, type: 'assistant', content: `Message ${index}`, timestamp: new Date(index * 1000).toISOString(),
    })
    const page = { nextCursor: 'older', hasMore: true, historyComplete: false, sourceVersion: 'v1', scannedBytes: 400, omittedOversizedEntries: 0 }
    const cursor = { signature: 'page', cursor: 'tail', afterOrdinal: -1 }
    const transcript = vi.spyOn(teamsApi, 'getMemberTranscript')
      .mockResolvedValueOnce({ ...cursor, messages: Array.from({ length: 12 }, (_, index) => entry(150 + index)), page })
      .mockResolvedValueOnce({ ...cursor, messages: Array.from({ length: count }, (_, index) => entry(150 - count + index)),
        page: { ...page, nextCursor: null, hasMore: false, historyComplete: true } })
    await useTeamStore.getState().refreshMemberSession(sessionId)
    mockRowGeometry(80)
    const { container } = render(<MessageList sessionId={sessionId} />)
    const area = scrollArea(container)
    const offset = () => area.querySelector('[data-chat-render-item-key="member-150"]')?.getBoundingClientRect().top
    fireEvent.scroll(area, { target: { scrollTop: 28.25 } })
    expect(offset()).toBe(7.75)
    const unregister = registerAgentRunSession('lead', sessionId, ['worker@reading'])
    const send = (event: AgentRunStreamMessage) => useChatStore.getState().handleServerMessage('lead', {
      type: 'agent_run_event', runAgentId: 'worker', streamId: `reading-${count}`, targetAgentId: 'worker@reading', event,
    })
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Load earlier messages' }))
        // Let the older-page request capture the stream revision before the reply arrives.
        await Promise.resolve()
        expect(transcript.mock.calls[1]?.[2]).toMatchObject({ olderCursor: 'older' })
        send({ type: 'content_start', blockType: 'text' })
        send({ type: 'content_delta', text: 'Latest reply' })
        send({ type: 'status', state: 'idle' })
      })
    } finally {
      unregister()
    }
    const messages = useChatStore.getState().sessions[sessionId]!.messages
    expect(messages[0]?.id).toBe(`member-${150 - count}`)
    expect(messages.at(-1)).toMatchObject({ type: 'assistant_text', content: 'Latest reply' })
    expect(Boolean(area.querySelector('[data-virtual-message-item]'))).toBe(count === 150)
    expect(offset()).toBe(7.75)
  })

  it('holds the visible words of a long reply through a streaming append and a font reflow', () => {
    let height = 15_000
    let textTop = 6_100
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const measured = this.dataset.virtualMessageItem === 'long' ? height : 0
      const top = measured ? -this.closest<HTMLElement>('.chat-scroll-area')!.scrollTop : 0
      return { top, bottom: top + measured, height: measured, width: 400, left: 0 } as DOMRect
    })
    showMessages([{ id: 'long', type: 'assistant_text', content: 'A long answer. '.repeat(1000), timestamp: 0 }, ...replies(150)])
    const { container } = render(<MessageList sessionId="original" />)
    const area = scrollArea(container)
    fireEvent.scroll(area, { target: { scrollTop: 0 } })
    const paragraph = area.querySelector('[data-virtual-message-item="long"] .chat-reading-markdown p')!
    const caret = document.createRange()
    caret.setStart(paragraph.firstChild!, 100)
    caret.collapse(true)
    caret.getBoundingClientRect = () => ({ top: textTop - area.scrollTop, height: 20 }) as DOMRect
    const hitTest = vi.fn(() => caret)
    Object.defineProperty(document, 'caretRangeFromPoint', { configurable: true, value: hitTest })
    try {
      fireEvent.scroll(area, { target: { scrollTop: 6_000 } })
      appendText('New answer')
      expect(screen.getByText('New answer')).toBeVisible()
      expect(caret.getBoundingClientRect().top).toBe(100)
      expect(hitTest).toHaveBeenCalledTimes(1)
      height = 22_000
      textTop = 9_100
      act(() => useChatAppearanceStore.getState().setAppearance({ fontSize: 24 }))
      expect(caret.getBoundingClientRect().top).toBe(100)
      fireEvent.wheel(area, { deltaY: 1_000 })
      fireEvent.scroll(area, { target: { scrollTop: 11_000 } })
      expect(area.scrollTop).toBe(11_000)
    } finally {
      Reflect.deleteProperty(document, 'caretRangeFromPoint')
    }
  })

  it('holds the live paragraph when streaming replaces its text node before a font change', () => {
    const content = 'A long answer. '.repeat(1000)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = this.dataset.chatRenderItemKey ? -this.closest<HTMLElement>('.chat-scroll-area')!.scrollTop : 0
      return { top, bottom: top + 18_000, height: 18_000, width: 400, left: 0 } as DOMRect
    })
    showMessages([])
    appendText(content)
    const { container } = render(<MessageList sessionId="original" />)
    const area = scrollArea(container)
    const text = () => area.querySelector('.chat-reading-markdown p')!.firstChild!
    const originalNode = text()
    let textTop = 6_100
    const rangeAtLine = () => {
      const range = document.createRange()
      range.setStart(text(), 100)
      range.collapse(true)
      range.getBoundingClientRect = () => ({ top: textTop - area.scrollTop, height: 20 }) as DOMRect
      return range
    }
    Object.defineProperty(document, 'caretRangeFromPoint', { configurable: true, value: rangeAtLine })
    try {
      fireEvent.scroll(area, { target: { scrollTop: 6_000 } })
      appendText('another word')
      expect(text()).not.toBe(originalNode)
      expect(text().textContent).toContain('another word')
      textTop = 9_100
      act(() => useChatAppearanceStore.getState().setAppearance({ fontSize: 24 }))
      expect(rangeAtLine().getBoundingClientRect().top).toBe(100)
    } finally {
      Reflect.deleteProperty(document, 'caretRangeFromPoint')
    }
  })

  it('keeps a measured tall answer mounted at 26,000px through a font change and scrolling back', () => {
    let height = 32_000.25
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const measured = this.dataset.virtualMessageItem === 'long' ? height : 0
      return { top: 0, bottom: measured, height: measured, width: 400 } as DOMRect
    })
    showMessages([{ id: 'long', type: 'assistant_text', content: 'A long answer. '.repeat(2000), timestamp: 0 }, ...replies(150)])
    const { container } = render(<MessageList sessionId="original" />)
    const area = scrollArea(container)
    const answer = () => area.querySelector('[data-virtual-message-item="long"]')
    fireEvent.scroll(area, { target: { scrollTop: 0 } })
    expect(answer()).toBeTruthy()
    fireEvent.scroll(area, { target: { scrollTop: 26_000 } })
    expect(answer()).toBeTruthy()
    height = 38_000.25
    act(() => useChatAppearanceStore.getState().setAppearance({ fontSize: 24 }))
    expect(getHeightsForSession('original').get('long')).toBe(height)
    expect(area.scrollTop).toBe(26_000)
    fireEvent.scroll(area, { target: { scrollTop: 43_000 } })
    expect(answer()).toBeNull()
    fireEvent.scroll(area, { target: { scrollTop: 26_000 } })
    expect(answer()).toBeTruthy()
  })
})
