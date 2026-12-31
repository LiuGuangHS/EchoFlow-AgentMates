import '@testing-library/jest-dom/vitest'
import { setDisclosure, getDisclosure, clearDisclosureMemory, disclosureKeyFor } from '@/lib/disclosureMemory'
import { openSideChat } from '@/lib/workspace/openSideChat'
import * as phone from '@/lib/phoneWorkspace'
import * as desktopRuntime from '@/lib/desktopRuntime'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  MessageList,
  buildRenderModel,
  buildTurnRailPositions,
  buildVirtualItemOffsets,
  estimateRenderItemHeight,
  getActiveConversationNavigationItemId,
  getConversationNavigationTargetScrollTop,
  isRenderItemFullyVisibleInChatScroller,
  resetSessionScrollSnapshotsForTests,
  shouldVirtualizeRenderItems,
  trailingStreamingRailPosition,
} from './MessageList'
import type { ConversationNavigationItem } from './ConversationNavigator'
import {
  dropSession,
  getHeightsForSession,
  type VirtualRenderItemMetric,
} from './virtualHeightCache'
import { getComposerText, setComposerText, stubRangeGeometry } from './composerTestUtils'
import { ChatInput } from './ChatInput'
import { relativizeWorkspacePath } from './CurrentTurnChangeCard'
import { sessionsApi } from '../../api/sessions'
import { wsManager } from '../../api/websocket'
import { withAgentTeamRequest } from '@/lib/agentTeamRequest'
import * as clipboard from '@/lib/clipboard'
import { ApiError } from '../../api/client'
import { subagentsApi, type SubagentRunResponse } from '../../api/subagents'
import { teamsApi } from '../../api/teams'
import { resetAgentRunActivityCache } from './useAgentRunActivity'
import { resetWorkspaceFileStatsForTests } from '../../lib/workspaceFileStats'
import { mapHistoryMessagesToUiMessages, useChatStore } from '../../stores/chatStore'
import { useWorkspaceChatContextStore } from '../../stores/workspaceChatContextStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { initializeChatAppearance, useChatAppearanceStore } from '../../stores/chatAppearanceStore'
import { CHAT_APPEARANCE_STORAGE_KEY } from '../../lib/chatAppearance'
import {
  DEFAULT_SELECTION_MENU_PLACEMENT,
  useSelectionMenuPlacementStore,
} from '../../stores/selectionMenuPlacementStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useSessionCliRuntimeStore } from '../../stores/sessionCliRuntimeStore'
import { useExpertiseStore } from '../../stores/expertiseStore'
import { useMemoryStore } from '../../stores/memoryStore'
import { useSideChatStore } from '../../stores/sideChatStore'
import { useTabStore } from '../../stores/tabStore'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'
import { useUIStore } from '../../stores/uiStore'
import { useTeamStore } from '../../stores/teamStore'
import { useTeamPlanStore } from '../../stores/teamPlanStore'
import { useWorkflowStore } from '../../stores/workflowStore'
import type { TeamPlanRecord } from '../../../../src/shared/teamPlan'
import type { ExpertiseSelection } from '../../../../src/shared/expertise'
import { formatExactMessageTimestamp, formatMessageHoverTime } from '../../lib/formatMessageTimestamp'
import type { UIMessage } from '../../types/chat'
import type { MessageEntry } from '../../types/session'
import type { PerSessionState } from '../../stores/chatStore'
import { FindInPageModal } from '../search/FindInPageModal'
import { getConversationFindController } from '../search/conversationFindBridge'
import { workspaceOpen } from '@/lib/workspace/openTarget'

vi.mock('@/lib/workspace/openSideChat', () => ({ openSideChat: vi.fn(async () => 'tab-side') }))

const ACTIVE_TAB = 'active-tab'

async function waitForProgrammaticScrollReset() {
  await act(async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve())
    })
  })
}

function mockClampedScrollTop() {
  // Spying on both accessors can restore the first spy with the second descriptor.
  // Keep jsdom's native per-element storage and clamp only the write.
  const setter = vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (this: HTMLElement, value: number) {
    const top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight))
    Reflect.set(Element.prototype, 'scrollTop', top, this)
  })
  onTestFinished(() => setter.mockRestore())
}

function makeSessionState(overrides: Partial<PerSessionState> = {}): PerSessionState {
  return {
    messages: [],
    chatState: 'idle',
    connectionState: 'connected',
    historyStatus: 'ready',
    historyHydrated: true,
    streamingText: '',
    streamingToolInput: '',
    activeToolUseId: null,
    activeToolName: null,
    activeThinkingId: null,
    pendingPermission: null,
    pendingComputerUsePermission: null,
    tokenUsage: { input_tokens: 0, output_tokens: 0 },
    streamingResponseChars: 0,
    elapsedSeconds: 0,
    statusVerb: '',
    apiRetry: null,
    slashCommands: [],
    agentTaskNotifications: {},
    elapsedTimer: null,
    composerPrefill: null,
    ...overrides,
  }
}

function makeConversationNavigationMessages(): UIMessage[] {
  return [
    { id: 'user-1', type: 'user_text', content: 'First prompt', timestamp: 1 },
    { id: 'assistant-1', type: 'assistant_text', content: 'First answer', timestamp: 2 },
    { id: 'user-2', type: 'user_text', content: 'Second prompt', timestamp: 3 },
    { id: 'assistant-2', type: 'assistant_text', content: 'Second answer', timestamp: 4 },
    { id: 'user-3', type: 'user_text', content: 'Third prompt', timestamp: 5 },
    { id: 'assistant-3', type: 'assistant_text', content: 'Third answer', timestamp: 6 },
    { id: 'user-4', type: 'user_text', content: 'Fourth prompt', timestamp: 7 },
    { id: 'assistant-4', type: 'assistant_text', content: 'Fourth answer', timestamp: 8 },
  ]
}

function findTextNodeContaining(container: Element, text: string) {
  const walker = document.createTreeWalker(container, 4)
  let current = walker.nextNode()
  while (current) {
    if (current.textContent?.includes(text)) return current
    current = walker.nextNode()
  }
  throw new Error(`Unable to find text node containing ${text}`)
}

async function waitForSelectionMenuUpdate() {
  await act(async () => {
    await Promise.resolve()
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve())
    })
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve())
    })
  })
}

function fireSelectionPointerEvent(
  target: Element | Document,
  type: 'down' | 'up',
  {
    button,
    clientX,
    clientY,
    pointerId,
    pointerType,
    ctrlKey = false,
  }: {
    button: number
    clientX: number
    clientY: number
    pointerId: number
    pointerType: string
    ctrlKey?: boolean
  },
) {
  const event = type === 'down'
    ? createEvent.pointerDown(target)
    : createEvent.pointerUp(target)
  Object.defineProperties(event, {
    button: { value: button },
    clientX: { value: clientX },
    clientY: { value: clientY },
    pointerId: { value: pointerId },
    pointerType: { value: pointerType },
    ctrlKey: { value: ctrlKey },
  })
  fireEvent(target, event)
}

function prepareMessageTextSelection(
  element: Element,
  text: string,
  rect: Partial<DOMRect> = {},
) {
  const textNode = findTextNodeContaining(element, text)
  const startOffset = textNode.textContent?.indexOf(text) ?? -1
  const range = document.createRange()
  range.setStart(textNode, startOffset)
  range.setEnd(textNode, startOffset + text.length)
  Object.assign(range, {
    getBoundingClientRect: () => ({
      left: rect.left ?? 160,
      top: rect.top ?? 80,
      right: rect.right ?? 280,
      bottom: rect.bottom ?? 98,
      width: rect.width ?? 120,
      height: rect.height ?? 18,
      x: rect.x ?? rect.left ?? 160,
      y: rect.y ?? rect.top ?? 80,
      toJSON: () => ({}),
    }),
  })

  const selectableRoot = element.closest('[data-message-shell]')?.parentElement?.parentElement
  Object.assign(selectableRoot ?? element, {
    getBoundingClientRect: () => ({
      left: 120,
      top: 48,
      right: 620,
      bottom: 240,
      width: 500,
      height: 192,
      x: 120,
      y: 48,
      toJSON: () => ({}),
    }),
  })

  window.getSelection()?.removeAllRanges()
  window.getSelection()?.addRange(range)

  return selectableRoot ?? element
}

async function selectMessageText(
  element: Element,
  text: string,
  rect: Partial<DOMRect> = {},
) {
  prepareMessageTextSelection(element, text, rect)

  await act(async () => {
    fireSelectionPointerEvent(element, 'down', {
      button: 0,
      clientX: rect.left ?? 160,
      clientY: rect.top ?? 80,
      pointerId: 1,
      pointerType: 'mouse',
    })
    fireSelectionPointerEvent(element, 'up', {
      button: 0,
      clientX: rect.right ?? 280,
      clientY: rect.bottom ?? 98,
      pointerId: 1,
      pointerType: 'mouse',
    })
    fireEvent.mouseUp(element, { clientX: 260, clientY: 104 })
    await Promise.resolve()
  })
  await waitForSelectionMenuUpdate()
  await waitFor(() => {
    expect(screen.getByRole('button', { name: 'Add to chat' })).toBeTruthy()
  })
}

async function selectAcrossMessageText(
  startElement: Element,
  startText: string,
  endElement: Element,
  endText: string,
  rect: Partial<DOMRect> = {},
) {
  const startNode = findTextNodeContaining(startElement, startText)
  const endNode = findTextNodeContaining(endElement, endText)
  const startOffset = startNode.textContent?.indexOf(startText) ?? -1
  const endOffset = (endNode.textContent?.indexOf(endText) ?? -1) + endText.length
  const range = document.createRange()
  range.setStart(startNode, startOffset)
  range.setEnd(endNode, endOffset)
  Object.assign(range, {
    getBoundingClientRect: () => ({
      left: rect.left ?? 160,
      top: rect.top ?? 80,
      right: rect.right ?? 520,
      bottom: rect.bottom ?? 150,
      width: rect.width ?? 360,
      height: rect.height ?? 70,
      x: rect.x ?? rect.left ?? 160,
      y: rect.y ?? rect.top ?? 80,
      toJSON: () => ({}),
    }),
    getClientRects: () => [
      {
        left: rect.left ?? 160,
        top: rect.top ?? 80,
        right: (rect.left ?? 160) + 200,
        bottom: (rect.top ?? 80) + 18,
        width: 200,
        height: 18,
      },
      {
        left: rect.left ?? 160,
        top: (rect.bottom ?? 150) - 18,
        right: rect.right ?? 520,
        bottom: rect.bottom ?? 150,
        width: (rect.right ?? 520) - (rect.left ?? 160),
        height: 18,
      },
    ],
  })

  const selectableRoot = startElement.closest('[data-message-shell]')?.parentElement?.parentElement
  Object.assign(selectableRoot ?? startElement, {
    getBoundingClientRect: () => ({
      left: 120,
      top: 48,
      right: 720,
      bottom: 320,
      width: 600,
      height: 272,
      x: 120,
      y: 48,
      toJSON: () => ({}),
    }),
  })

  window.getSelection()?.removeAllRanges()
  window.getSelection()?.addRange(range)

  await act(async () => {
    fireSelectionPointerEvent(startElement, 'down', {
      button: 0,
      clientX: rect.left ?? 160,
      clientY: rect.top ?? 80,
      pointerId: 1,
      pointerType: 'mouse',
    })
    fireSelectionPointerEvent(endElement, 'up', {
      button: 0,
      clientX: rect.right ?? 520,
      clientY: rect.bottom ?? 150,
      pointerId: 1,
      pointerType: 'mouse',
    })
    await Promise.resolve()
  })
  await waitForSelectionMenuUpdate()
}

async function expandChangedFileCards() {
  const toggles = await screen.findAllByRole('button', { name: /^Show \d+ changed files$/ })
  for (const toggle of toggles) fireEvent.click(toggle)
}

describe('MessageList nested tool calls', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    clearDisclosureMemory()
    resetSessionScrollSnapshotsForTests()
    useSettingsStore.setState({ locale: 'en' })
    useUIStore.setState({ pendingSettingsTab: null })
    useTabStore.setState({ activeTabId: ACTIVE_TAB, tabs: [{ sessionId: ACTIVE_TAB, title: 'Test', type: 'session' as const, status: 'idle' }] })
    useSessionStore.setState({ sessions: [], activeSessionId: null, isLoading: false, error: null })
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState() } })
    useTeamStore.getState().clearTeam()
    useSelectionMenuPlacementStore.setState({ placement: DEFAULT_SELECTION_MENU_PLACEMENT })
    useWorkspaceChatContextStore.setState(useWorkspaceChatContextStore.getInitialState(), true)
    // The workspace panel store is a shared singleton; reset it so preview tabs opened by
    // one test (clicking a change-card row) don't dedupe/leak into the next test.
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true)
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockImplementation(
      () => new Promise(() => {}),
    )
    vi.spyOn(sessionsApi, 'getWorkspaceStatus').mockResolvedValue({
      state: 'ok',
      workDir: '/tmp/example-project',
      repoName: 'example-project',
      branch: null,
      isGitRepo: false,
      changedFiles: [],
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('shows the live browser by the active turn and moves the closed replay to its own prompt', async () => {
    const activity = {
      hostId: 'local', sessionId: ACTIVE_TAB, turnId: 'turn', messageId: 'saved-id', tabId: 'tab',
      runId: 'run', driver: 'builtin', sequence: 1, revision: 1, action: 'open', state: 'active', timestamp: 1,
    } as const
    const state = makeSessionState({
      messages: [{ id: 'ui-id', type: 'user_text', content: 'open the site', transcriptMessageId: 'saved-id', timestamp: 1 }],
      browserActivities: [activity],
    })
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: state } })
    render(<MessageList sessionId={ACTIVE_TAB} />)
    expect(screen.getByRole('button', { name: 'Watch live' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Show message' })).toBeTruthy()
    act(() => useChatStore.getState().handleServerMessage(ACTIVE_TAB, {
      type: 'browser_activity', sessionId: ACTIVE_TAB,
      activities: [{ ...activity, sequence: 2, revision: 2, action: 'close', state: 'closed' }],
    }))
    expect(screen.queryByRole('button', { name: 'Watch live' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Replay' })).toBeTruthy()
    expect(screen.queryByRole('img')).toBeNull()
  })

  it('reads a resumed native transcript without exposing CLI checkpoint or edit actions', () => {
    const messages: UIMessage[] = [
      { id: 'user', type: 'user_text', content: 'Saved prompt', transcriptMessageId: 'user', timestamp: 1 },
      { id: 'answer', type: 'assistant_text', content: 'Saved reply', timestamp: 2 },
    ]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({
      messages, historyStatus: 'ready', historyHydrated: true, nativeAgent: { state: 'resume' },
    }) } })
    render(<MessageList />)
    expect(screen.getByText('Saved reply')).toBeTruthy()
    expect(sessionsApi.getTurnCheckpoints).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /Edit and resend|Branch|Undo this turn/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Fork a new conversation' })).toBeNull()
  })

  it('does not load checkpoints from stale cached rows before history hydration completes', async () => {
    const messages: UIMessage[] = [
      { id: 'cached-user', type: 'user_text', content: 'Cached prompt', timestamp: 1 },
      { id: 'cached-reply', type: 'assistant_text', content: 'Cached reply', timestamp: 2 },
    ]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({
      messages, historyStatus: 'idle', historyHydrated: false,
    }) } })
    render(<MessageList />)
    expect(sessionsApi.getTurnCheckpoints).not.toHaveBeenCalled()
    act(() => useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({
      messages, historyStatus: 'loading', historyHydrated: false,
    }) } }))
    expect(sessionsApi.getTurnCheckpoints).not.toHaveBeenCalled()
    act(() => useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({
      messages, historyStatus: 'ready', historyHydrated: false,
    }) } }))
    expect(sessionsApi.getTurnCheckpoints).not.toHaveBeenCalled()
    const partialPage = { nextCursor: 'older', hasMore: true, historyComplete: false, sourceVersion: 'v1', scannedBytes: 1024, omittedOversizedEntries: 0 }
    act(() => useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({
      messages, historyStatus: 'ready', historyHydrated: true, historyPage: partialPage,
    }) } }))
    await waitFor(() => expect(sessionsApi.getTurnCheckpoints).toHaveBeenCalledTimes(1))
  })



  it('mounts older history ahead of the live rows only when the user asks for it', async () => {
    const page = { nextCursor: 'older-cursor', hasMore: true, historyComplete: false, sourceVersion: 'v1', scannedBytes: 1024, omittedOversizedEntries: 0 }
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ historyWindowed: true, historyPage: page, messages: [{ id: 'live', type: 'assistant_text', content: 'current live message', timestamp: 1 }] }) } })
    const getPage = vi.spyOn(sessionsApi, 'getHistoryPage')
      .mockResolvedValueOnce({ messages: [{ id: 'old', type: 'assistant', content: 'older page message', timestamp: '2020-01-01T00:00:00Z' }], page: { ...page, nextCursor: null, hasMore: false, historyComplete: true } })
    render(<MessageList />)
    expect(screen.queryByText('older page message')).toBeNull()
    expect(getPage).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier messages' }))
    const loading = screen.getByText('Loading messages…').closest('[role="status"]')
    expect(loading?.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    expect(screen.queryByRole('button', { name: 'Load earlier messages' })).toBeNull()
    expect(await screen.findByText('older page message')).toBeTruthy()
    expect(screen.queryByText('Loading messages…')).toBeNull()
    expect(getPage).toHaveBeenCalledWith(ACTIVE_TAB, { cursor: 'older-cursor' }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(useChatStore.getState().sessions[ACTIVE_TAB]?.messages.map((message) => message.id)).toEqual(['old', 'live'])
  })


  it('does not render internal recovery state as a history banner', () => {
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ historyWindowed: true, historyRecoveryStatus: 'incomplete' }) } })
    render(<MessageList />)
    expect(screen.queryByTestId('history-window-notice')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Latest messages' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Load undo checkpoints' })).toBeNull()
    expect(screen.queryByText(/Session state recovery/)).toBeNull()
  })

  it('windows long transcripts instead of mounting every historical message at once', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: Array.from({ length: 220 }, (_, index) => ({
            id: `assistant-${index}`,
            type: 'assistant_text',
            content: index % 25 === 0
              ? [
                  `assistant transcript line ${index}`,
                  '',
                  '```ts',
                  'const value = "this intentionally makes the row much taller"',
                  '```',
                ].join('\n')
              : `assistant transcript line ${index}`,
            timestamp: index,
          })),
        }),
      },
    })

    const { container } = render(<MessageList />)

    expect(screen.getByText('assistant transcript line 219')).toBeTruthy()
    expect(screen.queryByText('assistant transcript line 0')).toBeNull()
    expect(container.querySelectorAll('[data-message-shell="assistant"]').length).toBeLessThan(220)
    expect(container.querySelector('[data-virtual-message-item]')).not.toBeNull()
    expect(container.querySelector('[data-virtual-spacer="top"]')).not.toBeNull()
    // Virtualized window items must NOT get content-visibility: it zeroes their
    // ResizeObserver-measured height in the virtualizer (the regression this guards).
    for (const item of container.querySelectorAll('[data-virtual-message-item]')) {
      expect((item as HTMLElement).className).not.toContain('chat-render-item--cv')
    }
  })

  it('renders a single optimistic image attachment at readable size through the real send transition', () => {
    render(<MessageList sessionId={ACTIVE_TAB} />)

    act(() => {
      useChatStore.getState().sendMessage(ACTIVE_TAB, '', [{
        type: 'image',
        name: 'single.png',
        data: 'data:image/png;base64,AAAA',
        mimeType: 'image/png',
      }])
    })

    const className = screen.getByRole('img', { name: 'single.png' }).className
    expect(className).toContain('max-h-[340px]')
    expect(className).toContain('max-w-[360px]')
  })

  it('navigates from a user attachment through assistant and tool images in the same session', () => {
    const messages: UIMessage[] = [
      { id: 'gallery-user', type: 'user_text', content: 'Compare images', timestamp: 1, attachments: [
        { type: 'image', name: 'upload.png', data: 'data:image/png;base64,AAAA' },
      ] },
      { id: 'gallery-reply', type: 'assistant_text', content: '![reply](/tmp/reply.png)', timestamp: 2 },
      { id: 'gallery-tool', type: 'tool_use', toolUseId: 'gallery-shot', toolName: 'Bash', input: { command: 'screenshot' }, timestamp: 3 },
      { id: 'gallery-result', type: 'tool_result', toolUseId: 'gallery-shot', content: 'Saved /tmp/tool-shot.png', isError: false, timestamp: 4 },
    ]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } })
    render(<MessageList sessionId={ACTIVE_TAB} />)

    fireEvent.click(screen.getByRole('img', { name: 'upload.png' }).closest('button')!)
    expect(screen.getByRole('dialog', { name: 'upload.png' })).toBeTruthy()
    expect(screen.getByText('1 / 3')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Next image' }))
    expect(screen.getByRole('dialog', { name: 'reply.png' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'ArrowRight' })
    expect(screen.getByRole('dialog', { name: 'tool-shot.png' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()

    // The provider stays stable while the store grows, but the next opening must
    // collect the latest messages rather than retain the initial closure.
    act(() => useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [
      ...messages,
      { id: 'gallery-followup', type: 'assistant_text', content: '![new](/tmp/new.png)', timestamp: 5 },
    ] }) } }))
    fireEvent.click(screen.getByRole('img', { name: 'upload.png' }).closest('button')!)
    expect(screen.getByText('1 / 4')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Previous image' }))
    expect(screen.getByRole('dialog', { name: 'new.png' })).toBeTruthy()
  })

  it('opens an assistant image with neighbors from virtualized-away message rows', () => {
    const messages: UIMessage[] = [
      { id: 'gallery-old-user', type: 'user_text', content: 'Old attachment', timestamp: 0, attachments: [
        { type: 'image', name: 'old.png', data: 'data:image/png;base64,AAAA' },
      ] },
      ...Array.from({ length: 220 }, (_, index): UIMessage => ({
        id: `gallery-filler-${index}`, type: 'assistant_text', content: `History row ${index}`, timestamp: index + 1,
      })),
      { id: 'gallery-latest', type: 'assistant_text', content: '![latest](/tmp/latest.png)', timestamp: 222 },
    ]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } })
    const { container } = render(<MessageList sessionId={ACTIVE_TAB} />)
    expect(container.querySelector('[data-virtual-spacer="top"]')).not.toBeNull()
    expect(screen.queryByRole('img', { name: 'old.png' })).toBeNull()

    fireEvent.click(screen.getByRole('img', { name: 'latest' }))
    expect(screen.getByText('2 / 2')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'ArrowLeft' })
    const dialog = screen.getByRole('dialog', { name: 'old.png' })
    expect(within(dialog).getByRole('img', { name: 'old.png' }).getAttribute('src')).toBe('data:image/png;base64,AAAA')
  })

  it('includes disk-confirmed Chinese images from virtualized-away replies', async () => {
    vi.spyOn(sessionsApi, 'getWorkspaceTree').mockResolvedValue({
      state: 'ok', path: '', entries: [{ name: '流程图.png', path: '流程图.png', isDirectory: false }],
    })
    const messages: UIMessage[] = [
      { id: 'gallery-old-reply', type: 'assistant_text', content: '已导出 流程图.png，格式选.png即可', timestamp: 0 },
      ...Array.from({ length: 220 }, (_, index): UIMessage => ({
        id: `gallery-filler-${index}`, type: 'assistant_text', content: `History row ${index}`, timestamp: index + 1,
      })),
      { id: 'gallery-latest-user', type: 'user_text', content: 'Compare', timestamp: 222, attachments: [
        { type: 'image', name: 'upload.png', data: 'data:image/png;base64,AAAA' },
      ] },
    ]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } })
    const { container } = render(<MessageList sessionId={ACTIVE_TAB} />)
    expect(container.querySelector('[data-virtual-spacer="top"]')).not.toBeNull()
    expect(screen.queryByRole('img', { name: '流程图.png' })).toBeNull()

    fireEvent.click(screen.getByRole('img', { name: 'upload.png' }).closest('button')!)
    await screen.findByText('2 / 2')
    fireEvent.keyDown(document, { key: 'ArrowLeft' })
    const image = within(screen.getByRole('dialog')).getByRole('img', { name: '流程图.png' })
    expect(decodeURIComponent(image.getAttribute('src')!)).toContain(`/preview-fs/${ACTIVE_TAB}/流程图.png`)
    expect(sessionsApi.getWorkspaceTree).toHaveBeenCalledWith(ACTIVE_TAB, '')
  })

  it('keeps the ImageGen result as the only image owner when final Markdown repeats its managed path', () => {
    const generatedPath = '/Users/me/.claude/cc-haha/generated-images/session/result.png'
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const store = useChatStore.getState()

    act(() => {
      store.sendMessage(ACTIVE_TAB, 'Generate an image')
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_start',
        blockType: 'tool_use',
        toolName: 'ImageGen',
        toolUseId: 'imagegen-1',
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_use_complete',
        toolName: 'ImageGen',
        toolUseId: 'imagegen-1',
        input: { prompt: 'A paper-cut fox', count: 1 },
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_result',
        toolUseId: 'imagegen-1',
        content: JSON.stringify({
          type: 'image_generation_result',
          operation: 'generate',
          inputImageCount: 0,
          providerId: 'openai-official',
          providerKind: 'openai_oauth',
          model: 'gpt-image-2',
          prompt: 'A paper-cut fox',
          images: [{ path: generatedPath, mimeType: 'image/png' }],
          durationMs: 1200,
        }),
        isError: false,
      })
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_start', blockType: 'text' })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_delta',
        text: `Created ![result](${generatedPath})`,
      })
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
    })

    const images = screen.getAllByRole('img')
    expect(images).toHaveLength(1)
    expect(images[0]?.getAttribute('src')).toContain(encodeURIComponent(generatedPath))
    expect(document.querySelector('img:not([src])')).toBeNull()
  })

  it('preserves local Markdown image placement when a streamed reply becomes final', () => {
    const firstChunk = [
      '文字A',
      '',
      '![图A](01',
    ].join('\n')
    const secondChunk = [
      '.png)',
      '',
      '文字B',
      '',
      '![图B](nested/02.png)',
      '',
      '文字C',
      '',
      '![图C](03.png)',
      '',
      '裸路径仍需兜底：outputs/fallback.png',
      '',
      '![remote](https://attacker.example/track.png)',
      '',
      '![loopback](http://127.0.0.1:3456/status.png)',
    ].join('\n')

    const { container } = render(<MessageList sessionId={ACTIVE_TAB} />)
    const store = useChatStore.getState()

    act(() => {
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_start', blockType: 'text' })
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_delta', text: firstChunk })
    })

    expect(container.querySelectorAll('img')).toHaveLength(0)

    act(() => {
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_delta', text: secondChunk })
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
    })

    const assistant = container.querySelector('[data-message-shell="assistant"]')
    const prose = assistant?.querySelector('.markdown-prose')
    expect(prose).not.toBeNull()

    const inlineImages = Array.from(prose!.querySelectorAll('img'))
    expect(inlineImages.map((image) => image.getAttribute('alt'))).toEqual(['图A', '图B', '图C'])
    expect(inlineImages.map((image) => image.getAttribute('src'))).toEqual([
      'http://127.0.0.1:3456/preview-fs/active-tab/01.png',
      'http://127.0.0.1:3456/preview-fs/active-tab/nested/02.png',
      'http://127.0.0.1:3456/preview-fs/active-tab/03.png',
    ])

    const orderedNodes = [
      screen.getByText('文字A'),
      inlineImages[0]!,
      screen.getByText('文字B'),
      inlineImages[1]!,
      screen.getByText('文字C'),
      inlineImages[2]!,
    ]
    for (let index = 0; index < orderedNodes.length - 1; index += 1) {
      expect(orderedNodes[index]!.compareDocumentPosition(orderedNodes[index + 1]!) & Node.DOCUMENT_POSITION_FOLLOWING)
        .toBeTruthy()
    }

    const galleryImages = Array.from(assistant!.querySelectorAll('img')).filter((image) => !prose!.contains(image))
    expect(galleryImages.map((image) => image.getAttribute('alt'))).toEqual(['fallback.png'])
    expect(assistant!.querySelectorAll('img[alt="图A"]')).toHaveLength(1)
    expect(assistant!.querySelectorAll('img[alt="图B"]')).toHaveLength(1)
    expect(assistant!.querySelectorAll('img[alt="图C"]')).toHaveLength(1)
    expect(assistant!.querySelector('img[alt="remote"], img[alt="loopback"]')).toBeNull()
  })

  it('measures newly mounted virtual rows before waiting for ResizeObserver delivery', () => {
    const sessionId = 'initial-virtual-measurement'
    dropSession(sessionId)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { top: 0, bottom: 180, width: 800, height: this.hasAttribute('data-virtual-message-item') ? 180 : 0 } as DOMRect
    })
    useChatStore.setState({ sessions: { [sessionId]: makeSessionState({
      messages: Array.from({ length: 220 }, (_, index) => ({
        id: `initial-measure-${index}`, type: 'assistant_text' as const,
        content: `transcript line ${index}`, timestamp: index,
      })),
    }) } })
    const { container } = render(<MessageList sessionId={sessionId} />)
    const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-virtual-message-item]'))
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect(getHeightsForSession(sessionId).get(row.dataset.virtualMessageItem!)).toBe(180)
    dropSession(sessionId)
  })

  it.each(['local', 'other window'])('retains the reading row and invalidates measurements after a font change from %s', async (source) => {
    const sessionId = 'appearance-anchor'
    dropSession(sessionId)
    useChatAppearanceStore.setState({ appearance: { font: 'system', fontSize: 14, width: 'standard' } })
    localStorage.setItem(CHAT_APPEARANCE_STORAGE_KEY, JSON.stringify({ version: 1, font: 'system', fontSize: 14, width: 'standard' }))
    const dispose = initializeChatAppearance()
    let rowHeight = 100
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { top: 0, bottom: rowHeight, width: 800, height: this.hasAttribute('data-virtual-message-item') ? rowHeight : 0 } as DOMRect
    })
    useChatStore.setState({ sessions: { [sessionId]: makeSessionState({
      messages: Array.from({ length: 220 }, (_, index) => ({
        id: `appearance-row-${index}`, type: 'assistant_text' as const,
        content: `transcript line ${index}`, timestamp: index,
      })),
    }) } })
    const { container } = render(<MessageList sessionId={sessionId} />)
    const scroller = container.querySelector<HTMLElement>('.chat-scroll-area')!
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 22000 })
    await waitForProgrammaticScrollReset()
    fireEvent.wheel(scroller, { deltaY: -100 })
    scroller.scrollTop = 0
    fireEvent.scroll(scroller)
    scroller.scrollTop = 150
    fireEvent.scroll(scroller)
    expect(container.querySelector('[data-virtual-message-item="appearance-row-1"]')).not.toBeNull()
    getHeightsForSession(sessionId).set('appearance-row-100', 987)
    rowHeight = 200
    act(() => {
      if (source === 'local') useChatAppearanceStore.getState().setAppearance({ fontSize: 24 })
      else {
        localStorage.setItem(CHAT_APPEARANCE_STORAGE_KEY, JSON.stringify({ version: 1, fontSize: 24 }))
        window.dispatchEvent(new StorageEvent('storage', { key: CHAT_APPEARANCE_STORAGE_KEY, storageArea: localStorage }))
      }
    })
    // Row 1 remains the reading anchor, 50px below its top, despite row 0 growing.
    expect(scroller.scrollTop).toBe(250)
    expect(getHeightsForSession(sessionId).has('appearance-row-100')).toBe(false)
    expect(getHeightsForSession(sessionId).get('appearance-row-1')).toBe(200)
    act(() => useChatAppearanceStore.setState({ appearance: { font: 'system', fontSize: 14, width: 'standard' } }))
    dispose()
    localStorage.removeItem(CHAT_APPEARANCE_STORAGE_KEY)
    dropSession(sessionId)
  })

  it.each([true, false])('preserves follow intent after an idle same-ID height correction (following=%s, #1652)', async (following) => {
    const sessionId = 'issue1652-idle-resize'
    const observers: Array<{ callback: ResizeObserverCallback, targets: Element[] }> = []
    class TestResizeObserver {
      targets: Element[] = []
      observe = (target: Element) => { this.targets.push(target) }
      unobserve = vi.fn()
      disconnect = vi.fn()
      constructor(callback: ResizeObserverCallback) { observers.push({ callback, targets: this.targets }) }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    dropSession(sessionId)
    useChatStore.setState({ sessions: { [sessionId]: makeSessionState({ chatState: 'idle', messages: Array.from({ length: 220 }, (_, i) => ({ id: `idle-row-${i}`, type: 'assistant_text' as const, content: `answer ${i}`, timestamp: i })) }) } })
    const { container } = render(<MessageList sessionId={sessionId} />)
    const scroller = container.querySelector('.chat-scroll-area') as HTMLElement
    let scrollTop = following ? 15000 : 7000
    let scrollHeight = 15500
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => scrollHeight })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 500 })
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => scrollTop, set: (value) => { scrollTop = value } })
    await waitForProgrammaticScrollReset()
    if (!following) fireEvent.wheel(scroller, { deltaY: -100 })
    fireEvent.scroll(scroller)
    const item = container.querySelector('[data-virtual-message-item]') as HTMLElement
    const observer = observers.find(o => o.targets.includes(item))!
    expect(observer).toBeTruthy()
    const key = item.dataset.virtualMessageItem!
    const oldHeight = getHeightsForSession(sessionId).get(key) ?? 112
    scrollHeight += 600
    act(() => observer.callback([{ target: item, borderBoxSize: [{ blockSize: oldHeight + 600, inlineSize: 800 }], contentRect: { height: oldHeight + 600 } } as unknown as ResizeObserverEntry], {} as ResizeObserver))
    await waitForProgrammaticScrollReset()
    expect(scrollTop).toBe(following ? scrollHeight - 500 : 7000)
    dropSession(sessionId)
  })

  it('keeps fractional border-box jitter from invalidating a settled virtual row', async () => {
    const sessionId = 'virtual-row-measurement-jitter'
    const observers: Array<{
      callback: ResizeObserverCallback
      targets: Element[]
    }> = []
    class TestResizeObserver {
      targets: Element[] = []
      observe = vi.fn((target: Element) => {
        this.targets.push(target)
      })
      unobserve = vi.fn()
      disconnect = vi.fn()

      constructor(callback: ResizeObserverCallback) {
        observers.push({ callback, targets: this.targets })
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    dropSession(sessionId)
    useChatStore.setState({
      sessions: {
        [sessionId]: makeSessionState({
          messages: Array.from({ length: 220 }, (_, index) => ({
            id: `fractional-assistant-${index}`,
            type: 'assistant_text' as const,
            content: `fractional transcript line ${index}`,
            timestamp: index,
          })),
        }),
      },
    })

    const { container } = render(<MessageList sessionId={sessionId} />)
    const item = container.querySelector<HTMLElement>('[data-virtual-message-item]')
    expect(item).toBeTruthy()
    const itemKey = item!.dataset.virtualMessageItem!
    const itemObserver = observers.find(({ targets }) => targets.includes(item!))
    expect(itemObserver).toBeTruthy()

    const reportHeight = async (height: number) => {
      act(() => {
        itemObserver?.callback([{
          target: item!,
          borderBoxSize: [{ blockSize: height, inlineSize: 800 }],
          contentRect: { height: height - 8 },
        } as unknown as ResizeObserverEntry], {} as ResizeObserver)
      })
      await waitForProgrammaticScrollReset()
    }

    // Windows fractional DPI can place a stable border box on opposite sides
    // of an integer boundary. Ceil turned this sub-pixel noise into an endless
    // 1px cache update and MessageList repaint (#1223).
    await reportHeight(117.99)
    expect(getHeightsForSession(sessionId).get(itemKey)).toBeCloseTo(117.99)

    await reportHeight(118.01)
    expect(getHeightsForSession(sessionId).get(itemKey)).toBeCloseTo(117.99)

    await reportHeight(119.99)
    expect(getHeightsForSession(sessionId).get(itemKey)).toBeCloseTo(117.99)

    // A real layout change still has to update the virtual offsets.
    await reportHeight(121.25)
    expect(getHeightsForSession(sessionId).get(itemKey)).toBeCloseTo(121.25)
    dropSession(sessionId)
  })

  it('finds, mounts, navigates, and highlights matches outside a 120-item virtual window', async () => {
    const highlights = new Map<string, { ranges: Range[]; priority?: number }>()
    class TestHighlight {
      ranges: Range[] = []
      priority?: number

      add(range: Range) {
        this.ranges.push(range)
      }
    }
    vi.stubGlobal('CSS', { highlights })
    vi.stubGlobal('Highlight', TestHighlight)

    const messages = Array.from({ length: 130 }, (_, index) => ({
      id: `assistant-${index}`,
      type: 'assistant_text' as const,
      content: index === 0 || index === 64
        ? `Virtual history needle ${index}`
        : `Virtual history filler ${index}`,
      timestamp: index,
    }))
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages,
        }),
      },
    })

    const { container } = render(
      <>
        <MessageList />
        <FindInPageModal open onClose={() => {}} />
      </>,
    )
    const scroller = container.querySelector('.chat-scroll-area') as HTMLElement
    let scrollTop = 15_000
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 500 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 16_000 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value },
    })

    expect(screen.queryByText('Virtual history needle 0')).toBeNull()
    expect(screen.queryByText('Virtual history needle 64')).toBeNull()

    fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'Virtual history needle' } })

    await waitFor(() => expect(screen.getByText('1 / 2')).toBeTruthy())
    await waitFor(() => expect(screen.getByText('Virtual history needle 0')).toBeTruthy())
    expect(scrollTop).toBe(0)
    await waitFor(() => expect(highlights.get('cc-find-active')?.ranges[0]?.startContainer.parentElement?.closest('[data-chat-render-item-key]')?.getAttribute('data-chat-render-item-key')).toBe('assistant-0'))

    fireEvent.click(screen.getByRole('button', { name: 'Next match' }))

    await waitFor(() => expect(screen.getByText('2 / 2')).toBeTruthy())
    await waitFor(() => expect(screen.getByText('Virtual history needle 64')).toBeTruthy())
    expect(scrollTop).toBeGreaterThan(0)
    expect(highlights.get('cc-find-active')?.ranges[0]?.startContainer.parentElement?.closest('[data-chat-render-item-key]')?.getAttribute('data-chat-render-item-key')).toBe('assistant-64')

    act(() => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            messages: [...messages, {
              id: 'assistant-new-tail',
              type: 'assistant_text',
              content: 'new Virtual history needle response',
              timestamp: 131,
            }],
          }),
        },
      })
    })
    await waitFor(() => expect(screen.getByText('2 / 3')).toBeTruthy())
    expect(highlights.get('cc-find-active')?.ranges[0]?.startContainer.parentElement?.closest('[data-chat-render-item-key]')?.getAttribute('data-chat-render-item-key')).toBe('assistant-64')
  })

  it('bounds semantic conversation matches and ignores hidden tool payloads', async () => {
    const highlights = new Map<string, { ranges: Range[] }>()
    class TestHighlight {
      ranges: Range[] = []

      add(range: Range) {
        this.ranges.push(range)
      }
    }
    vi.stubGlobal('CSS', { highlights })
    vi.stubGlobal('Highlight', TestHighlight)
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'assistant-many-matches',
              type: 'assistant_text',
              content: 'boundedneedle '.repeat(1_100),
              timestamp: 1,
            },
            {
              id: 'hidden-tool-payload',
              type: 'tool_result',
              toolUseId: 'tool-1',
              content: 'hiddenpayloadneedle '.repeat(10_000),
              isError: false,
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(
      <>
        <MessageList />
        <FindInPageModal open onClose={() => {}} />
      </>,
    )

    fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'boundedneedle' } })
    await waitFor(() => expect(screen.getByText('1 / 1000')).toBeTruthy())
    await waitFor(() => expect(highlights.get('cc-find-results')?.ranges).toHaveLength(1_000))

    fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'hiddenpayloadneedle' } })
    await waitFor(() => expect(screen.getByText('0')).toBeTruthy())
  })

  it('finds the current streaming assistant response', async () => {
    const highlights = new Map<string, { ranges: Range[] }>()
    class TestHighlight {
      ranges: Range[] = []

      add(range: Range) {
        this.ranges.push(range)
      }
    }
    vi.stubGlobal('CSS', { highlights })
    vi.stubGlobal('Highlight', TestHighlight)
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'streaming',
          streamingText: 'Current streaming response without the target',
        }),
      },
    })

    render(
      <>
        <MessageList />
        <FindInPageModal open onClose={() => {}} />
      </>,
    )

    fireEvent.change(screen.getByPlaceholderText('Find'), { target: { value: 'late streaming needle' } })

    await waitFor(() => expect(screen.getByText('0')).toBeTruthy())
    act(() => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            chatState: 'streaming',
            streamingText: 'Current late streaming needle',
          }),
        },
      })
    })

    await waitFor(() => expect(screen.getByText('1 / 1')).toBeTruthy())
    await waitFor(() => expect(highlights.get('cc-find-active')?.ranges[0]?.startContainer.parentElement?.closest('[data-chat-render-item-key]')?.getAttribute('data-chat-render-item-key')).toBe('streaming-assistant-message'))

    act(() => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            messages: [{
              id: 'assistant-completed-stream',
              type: 'assistant_text',
              content: 'Current late streaming needle',
              timestamp: 2,
            }],
            chatState: 'idle',
            streamingText: '',
          }),
        },
      })
    })
    await waitFor(() => expect(highlights.get('cc-find-active')?.ranges[0]?.startContainer.parentElement?.closest('[data-chat-render-item-key]')?.getAttribute('data-chat-render-item-key')).toBe('assistant-completed-stream'))
  })

  it('keeps small transcripts fully mounted without deferred browser painting', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: 'first assistant reply',
              timestamp: 1,
            },
            {
              id: 'assistant-2',
              type: 'assistant_text',
              content: 'second assistant reply',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const renderItems = container.querySelectorAll('.chat-render-item')

    expect(renderItems).toHaveLength(2)
    // Non-virtualized rows carry content-visibility (via the --cv class) so WebKit
    // can skip off-screen paint. Safe here because full-mount
    // rows have no ResizeObserver — unlike the earlier virtualized-item rollout
    // that zeroed measured heights. content-visibility:auto still paints visible
    // rows immediately, so small transcripts are not deferred.
    for (const item of renderItems) {
      expect(item.className).toContain('chat-render-item--cv')
    }
    expect(container.querySelector('[data-virtual-message-item]')).toBeNull()
  })

  it('virtualizes short message lists when their content is very large', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-huge',
              type: 'user_text',
              content: '超长设计内容 '.repeat(24_000),
              timestamp: 1,
            },
            {
              id: 'assistant-tail',
              type: 'assistant_text',
              content: 'latest assistant reply',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)

    expect(container.querySelector('[data-virtual-message-item]')).not.toBeNull()
    expect(screen.getByText('latest assistant reply')).toBeTruthy()
  })

  it.each([
    { compact: false, mobileLayout: false, gutter: 'px-6' },
    { compact: true, mobileLayout: false, gutter: 'px-4' },
    { compact: false, mobileLayout: true, gutter: 'px-3' },
    { compact: true, mobileLayout: true, gutter: 'px-3' },
  ])('aligns a transcript without navigation with the composer at $gutter', ({ compact, mobileLayout, gutter }) => {
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({
      messages: [{ id: 'single-message', type: 'user_text', content: 'Review this change', timestamp: 1 }],
    }) } })
    render(<MessageList compact={compact} mobileLayout={mobileLayout} />)
    expect(screen.queryByTestId('conversation-navigator')).toBeNull()
    const scroller = screen.getByTestId('message-list').querySelector('.chat-scroll-area') as HTMLElement
    expect(scroller.className.split(/\s+/)).toContain(gutter)
  })

  it('keeps the conversation navigator available in compact desktop transcripts', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: makeConversationNavigationMessages(),
        }),
      },
    })

    const { rerender } = render(<MessageList />)
    expect(screen.getByRole('navigation', { name: 'Conversation navigation' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /Turn \d of 4/ })).toHaveLength(4)
    expect(screen.queryByRole('button', { name: /Assistant message/ })).toBeNull()

    rerender(<MessageList compact />)
    expect(screen.getByRole('navigation', { name: 'Conversation navigation' })).toBeTruthy()
  })

  it('adapts the conversation navigator when the chat column is resized by adjacent panels', () => {
    const observers: Array<{
      callback: ResizeObserverCallback
      targets: Element[]
    }> = []
    class TestResizeObserver {
      targets: Element[] = []
      observe = vi.fn((target: Element) => {
        this.targets.push(target)
      })
      unobserve = vi.fn()
      disconnect = vi.fn()

      constructor(callback: ResizeObserverCallback) {
        observers.push({ callback, targets: this.targets })
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: makeConversationNavigationMessages(),
        }),
      },
    })

    const { rerender } = render(<MessageList />)
    const messageList = screen.getByTestId('message-list')
    const scroller = messageList.querySelector('.chat-scroll-area') as HTMLElement
    const layoutObserver = observers.find(({ targets }) => targets.includes(messageList))
    expect(layoutObserver).toBeTruthy()
    expect(screen.getByTestId('conversation-navigator').getAttribute('data-mode')).toBe('full')
    expect(scroller.className.split(/\s+/)).toContain('px-20')

    const resizeTo = (width: number) => {
      act(() => {
        layoutObserver?.callback([{
          target: messageList,
          contentRect: { width },
        } as unknown as ResizeObserverEntry], {} as ResizeObserver)
      })
    }

    resizeTo(900)
    expect(screen.getByTestId('conversation-navigator').getAttribute('data-mode')).toBe('compact')
    expect(scroller.className.split(/\s+/)).toContain('px-12')

    resizeTo(640)
    expect(screen.getByTestId('conversation-navigator').getAttribute('data-mode')).toBe('compact')

    resizeTo(520)
    expect(screen.getByTestId('conversation-navigator').getAttribute('data-mode')).toBe('edge')
    expect(scroller.className.split(/\s+/)).toContain('px-7')

    resizeTo(1000)
    expect(screen.getByTestId('conversation-navigator').getAttribute('data-mode')).toBe('full')
    expect(scroller.className.split(/\s+/)).toContain('px-20')
    expect(scroller.className.split(/\s+/)).not.toContain('px-12')
    expect(scroller.className.split(/\s+/)).not.toContain('px-7')

    rerender(<MessageList compact />)
    expect(scroller.className.split(/\s+/)).toContain('px-20')

    resizeTo(900)
    expect(scroller.className.split(/\s+/)).toContain('px-12')

    resizeTo(520)
    expect(scroller.className.split(/\s+/)).toContain('px-7')
  })

  it('updates the active conversation marker while the transcript scrolls', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: makeConversationNavigationMessages(),
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.chat-scroll-area') as HTMLElement
    let scrollTop = 2
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 200 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 600 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value },
    })

    fireEvent.pointerDown(scroller)
    fireEvent.scroll(scroller)
    expect(screen.getByRole('button', { name: /Turn 1 of 4: First prompt/ }).getAttribute('aria-current')).toBe('location')

    scrollTop = 250
    fireEvent.scroll(scroller)
    expect(screen.getByRole('button', { name: /Turn 2 of 4: Second prompt/ }).getAttribute('aria-current')).toBe('location')

    scrollTop = 400
    fireEvent.scroll(scroller)
    expect(screen.getAllByRole('button', { name: /Turn \d of 4/ }).every((marker) => (
      marker.getAttribute('aria-current') === null
    ))).toBe(true)
  })

  it('keeps a clicked turn active until user scrolling resumes, then clears it at latest', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: makeConversationNavigationMessages(),
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.chat-scroll-area') as HTMLElement
    let scrollTop = 0
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 200 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 900 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value },
    })
    Object.defineProperty(scroller, 'scrollTo', {
      configurable: true,
      value: (options: ScrollToOptions) => { scrollTop = options.top ?? 0 },
    })

    const thirdTurn = screen.getByRole('button', { name: /Turn 3 of 4: Third prompt/ })
    fireEvent.click(thirdTurn)

    scrollTop = 250
    fireEvent.scroll(scroller)
    expect(thirdTurn.getAttribute('aria-current')).toBe('location')

    fireEvent.pointerDown(scroller)
    expect(thirdTurn.getAttribute('aria-current')).toBe('location')
    fireEvent.wheel(scroller, { deltaY: -100 })
    expect(thirdTurn.getAttribute('aria-current')).toBe('location')

    scrollTop = 0
    fireEvent.scroll(scroller)
    expect(screen.getByRole('button', { name: /Turn 1 of 4: First prompt/ }).getAttribute('aria-current')).toBe('location')

    fireEvent.click(thirdTurn)
    expect(thirdTurn.getAttribute('aria-current')).toBe('location')
    fireEvent.wheel(scroller, { deltaY: 100 })
    scrollTop = 700
    fireEvent.scroll(scroller)
    expect(screen.getAllByRole('button', { name: /Turn \d of 4/ }).every((marker) => (
      marker.getAttribute('aria-current') === null
    ))).toBe(true)
  })

  it.each(['navigator', 'find', 'workspace'] as const)('replaces an existing reading anchor during %s navigation', async (entry) => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => { frames.push(callback); return frames.length }))
    const frame = async (time: number) => {
      const scheduled = frames.splice(0)
      await act(async () => { scheduled.forEach((callback) => callback(time)); await Promise.resolve() })
    }
    let scroller: HTMLElement | null = null
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const key = this.dataset.chatRenderItemKey
      const top = key?.startsWith('navigation-anchor-') ? Number(key.split('-').at(-1)) * 200 - (scroller?.scrollTop ?? 0) : 0
      const height = key ? 200 : 300
      return { top, bottom: top + height, height, left: 0, right: 900, width: 900 } as DOMRect
    })
    const messages: UIMessage[] = Array.from({ length: 10 }, (_, index) => ({
      id: `navigation-anchor-${index}`, type: 'user_text', content: `Unique prompt ${index}`, timestamp: index,
    }))
    const getPage = vi.spyOn(sessionsApi, 'getHistoryPage').mockImplementation(() => new Promise(() => {}))
    const historyPage = { nextCursor: 'older-navigation', previousCursor: null, hasMore: true, historyComplete: false, sourceVersion: 'nav', scannedBytes: 10, omittedOversizedEntries: 0 }
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages, historyPage }) } })
    const { container } = render(<MessageList />)
    scroller = container.querySelector<HTMLElement>('.chat-scroll-area')!
    Object.defineProperties(scroller, { clientHeight: { configurable: true, value: 300 }, scrollHeight: { configurable: true, value: 2000 } })
    await frame(0)
    act(() => { scroller!.scrollTop = 800; fireEvent.wheel(scroller!, { deltaY: -1 }); fireEvent.scroll(scroller!) })
    await frame(16)
    const original = container.querySelector<HTMLElement>('[data-chat-render-item-key="navigation-anchor-4"]')!
    expect(original.getBoundingClientRect().top).toBe(0)
    const target = container.querySelector<HTMLElement>('[data-chat-render-item-key="navigation-anchor-0"]')!
    const opener = target.querySelector<HTMLButtonElement>('[aria-label="Copy prompt"]')!
    opener.id = 'navigation-anchor-opener'
    Object.defineProperty(target, 'scrollIntoView', { value: () => { scroller!.scrollTop = 0 } })
    await act(async () => {
      if (entry === 'navigator') fireEvent.click(screen.getByRole('button', { name: /Turn 1 of 10: Unique prompt 0/ }))
      else if (entry === 'find') getConversationFindController()!.search('Unique prompt 0')
      else {
        useWorkspaceStore.getState().openTarget(ACTIVE_TAB, { kind: 'file', path: 'a.ts' })
        useWorkspaceStore.getState().setOrigin(ACTIVE_TAB, { sourceTurnKey: 'navigation-anchor-0', sourceElementId: opener.id })
        useWorkspaceStore.getState().setLayout(ACTIVE_TAB, 'hidden')
      }
      await Promise.resolve()
    })
    await frame(32)
    await frame(48)
    expect(scroller.scrollTop).toBe(0)
    expect(target.getBoundingClientRect().top).toBe(0)
    if (entry === 'workspace') expect(document.activeElement).toBe(opener)
    act(() => useChatStore.setState({ sessions: { [ACTIVE_TAB]: { ...useChatStore.getState().sessions[ACTIVE_TAB]!, statusVerb: 'updated' } } }))
    await frame(64)
    expect(scroller.scrollTop).toBe(0)
    expect(getPage).not.toHaveBeenCalled()
  })

  it('mounts and highlights a far virtualized message selected from the navigator', async () => {
    const messages: UIMessage[] = Array.from({ length: 220 }, (_, index) => ({
      id: `${index % 2 === 0 ? 'user' : 'assistant'}-${index}`,
      type: index % 2 === 0 ? 'user_text' : 'assistant_text',
      content: `${index % 2 === 0 ? 'Prompt' : 'Answer'} ${index}`,
      timestamp: index,
    })) as UIMessage[]
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({ messages }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.chat-scroll-area') as HTMLElement
    let scrollTop = 24_000
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 500 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 25_000 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value },
    })

    fireEvent.click(screen.getByRole('button', { name: /Turn 1 of 110: Prompt 0/ }))

    await waitFor(() => expect(screen.getByText('Prompt 0')).toBeTruthy())
    expect(scrollTop).toBe(0)
    expect(container.querySelector('[data-chat-render-item-key="user-0"]')?.className).toContain('chat-render-item--navigation-target')
  })

  it('scrolls to and highlights the message a trajectory row asks to locate', async () => {
    const messages: UIMessage[] = Array.from({ length: 220 }, (_, index) => ({
      id: `${index % 2 === 0 ? 'user' : 'assistant'}-${index}`,
      type: index % 2 === 0 ? 'user_text' : 'assistant_text',
      content: `${index % 2 === 0 ? 'Prompt' : 'Answer'} ${index}`,
      timestamp: index,
    })) as UIMessage[]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } })
    useTrajectoryViewStore.setState({ nav: null, modes: {}, opened: {} })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.chat-scroll-area') as HTMLElement
    let scrollTop = 24_000
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 500 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 25_000 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value },
    })

    // An unknown uuid first, then the real one: any listed uuid identifies the item.
    act(() => useTrajectoryViewStore.getState().revealInChat(ACTIVE_TAB, { uuids: ['not-loaded', 'assistant-1'] }))

    await waitFor(() => expect(container.querySelector('[data-chat-render-item-key="assistant-1"]')?.className).toContain('chat-render-item--navigation-target'))
    expect(scrollTop).toBeLessThan(1000)
    expect(container.querySelector('[data-chat-render-item-key="user-0"]')?.className ?? '').not.toContain('chat-render-item--navigation-target')
    expect(useTrajectoryViewStore.getState().nav).toBeNull()
  })

  it.each([false, true])('reveals the exact inbox decision after live approval replay, cold history %s', async cold => {
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState() } })
    useTrajectoryViewStore.setState({ nav: null, modes: {}, opened: {} })
    const receive = useChatStore.getState().handleServerMessage
    for (const id of ['one', 'two']) {
      receive(ACTIVE_TAB, {
        type: 'permission_request', requestId: id, requestInstanceId: 'instance-' + id, toolName: 'Read',
        toolUseId: 'same-tool', input: { file_path: '/' + id }, agentId: id + '@team',
      })
    }
    const state = useChatStore.getState().sessions[ACTIVE_TAB]!
    if (cold) useChatStore.setState({ sessions: { [ACTIVE_TAB]: { ...state, messages: [] } } })
    const { container } = render(<MessageList sessionId={ACTIVE_TAB} />)
    const reveal = (instance: string) => act(() => {
      useTrajectoryViewStore.getState().revealInChat(ACTIVE_TAB, { permission: { requestId: 'two', requestInstanceId: instance } })
    })
    reveal('retired')
    await waitFor(() => expect(useTrajectoryViewStore.getState().nav).toBeNull())
    expect(container.querySelector('.chat-render-item--navigation-target')).toBeNull()
    reveal('instance-two')
    const expected = cold ? 'pending:two' : state.messages[1]!.id
    await waitFor(() => expect(container.querySelector('.chat-render-item--navigation-target'))
      .toHaveAttribute('data-chat-render-item-key', expected))
  })

  it('keeps an inbox jump on one live member question and off its replacement in the same row', async () => {
    useTrajectoryViewStore.setState({ nav: null, modes: {}, opened: {} })
    const receive = useChatStore.getState().handleServerMessage
    const question = {
      type: 'permission_request', requestId: 'member', requestInstanceId: 'first', toolName: 'AskUserQuestion',
      toolUseId: 'ask', agentId: 'alice@team', input: { question: 'First scope?' },
    } as const
    receive(ACTIVE_TAB, question)
    const first = useChatStore.getState().sessions[ACTIVE_TAB]!
    const row = first.messages[0]!
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: {
      ...first, messages: [row, { ...row, id: 'replayed' }],
    } } })
    const { container } = render(<MessageList sessionId={ACTIVE_TAB} />)
    const field = screen.getByRole('textbox')
    field.focus()
    act(() => useTrajectoryViewStore.getState().revealInChat(ACTIVE_TAB, {
      permission: { requestId: 'member', requestInstanceId: 'first' },
    }))
    await waitFor(() => expect(container.querySelector('.chat-render-item--navigation-target')).toContainElement(field))
    expect(field).toHaveFocus()

    act(() => receive(ACTIVE_TAB, { ...question, requestInstanceId: 'next', input: { question: 'New scope?' } }))
    expect(screen.getByRole('textbox').closest('[data-chat-render-item-key]')).toHaveAttribute('data-chat-render-item-key', row.id)
    expect(screen.getByText('New scope?')).toBeVisible()
    expect(screen.queryByText('First scope?')).toBeNull()
    expect(container.querySelector('.chat-render-item--navigation-target')).toBeNull()
  })

  it('skips an inbox jump when the permission resolves before the transcript is measured', async () => {
    useTrajectoryViewStore.setState({ nav: null, modes: {}, opened: {} })
    const receive = useChatStore.getState().handleServerMessage
    const permission = { requestId: 'read', requestInstanceId: 'one' }
    receive(ACTIVE_TAB, {
      type: 'permission_request', ...permission, toolName: 'Read', toolUseId: 'tool', input: { file_path: '/file' },
    })
    const { container } = render(<MessageList sessionId={ACTIVE_TAB} />)
    act(() => useTrajectoryViewStore.getState().revealInChat(ACTIVE_TAB, { permission }))
    act(() => receive(ACTIVE_TAB, { type: 'permission_resolved', permissionType: 'tool', ...permission, allowed: true }))
    const scroller = container.querySelector<HTMLElement>('.chat-scroll-area')!
    scroller.scrollTop = 320
    await waitFor(() => expect(useTrajectoryViewStore.getState().nav).toBeNull())
    expect(scroller.scrollTop).toBe(320)
    expect(container.querySelector('.chat-render-item--navigation-target')).toBeNull()
  })

  it('opens and aligns only the second call when a folded group reuses a tool id', async () => {
    const messages: UIMessage[] = [
      { id: 'ask', type: 'user_text', content: 'Inspect', timestamp: 1 },
      { id: 'one-block-0', type: 'tool_use', toolName: 'Read', toolUseId: 'read', input: { file_path: '/a' }, timestamp: 2 },
      { id: 'one-result', type: 'tool_result', toolUseId: 'read', content: 'a', isError: false, timestamp: 3 },
      { id: 'two-block-1', type: 'tool_use', toolName: 'Read', toolUseId: 'read', input: { file_path: '/b' }, timestamp: 4 },
      { id: 'two-result', type: 'tool_result', toolUseId: 'read', content: 'b', isError: false, timestamp: 5 },
      { id: 'answer', type: 'assistant_text', content: 'Done.', timestamp: 6 },
    ]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } })
    useTrajectoryViewStore.setState({ nav: null, modes: {}, opened: {} })
    const { container } = render(<MessageList />)
    const measured: string[] = []
    const realRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.toolUseId === 'read') {
        measured.push(this.closest('[data-chat-anchor-id]')!.getAttribute('data-chat-anchor-id')!)
      }
      return realRect.call(this)
    })
    expect(screen.getByTestId('activity-group')).toHaveAttribute('data-expanded', 'false')
    act(() => useTrajectoryViewStore.getState().revealInChat(ACTIVE_TAB, { toolUseId: 'read' }))
    await waitFor(() => expect(useTrajectoryViewStore.getState().nav).toBeNull())
    expect(screen.getByTestId('activity-group')).toHaveAttribute('data-expanded', 'false')
    act(() => useTrajectoryViewStore.getState().revealInChat(ACTIVE_TAB, { toolUseId: 'read', uuids: ['two'] }))
    await waitFor(() => expect(measured).toContain('two-block-1'))
    expect(measured).not.toContain('one-block-0')
    const marks = container.querySelectorAll('.chat-tool-navigation-target')
    expect(marks).toHaveLength(1)
    expect(marks[0]!.closest('[data-chat-anchor-id]')).toHaveAttribute('data-chat-anchor-id', 'two-block-1')
  })

  it('keeps reversed receipts on their issuing rows when locating a reused tool in a folded run', async () => {
    const toolUseId = 'Bash:0'
    const messages: UIMessage[] = [
      { id: 'first-block-0', type: 'tool_use', toolUseId, toolName: 'Bash', input: { command: 'first' }, timestamp: 1_000 },
      { id: 'local-second', type: 'tool_use', toolUseId, transcriptMessageId: 'second', toolName: 'Bash', input: { command: 'second' }, timestamp: 2_000 },
      { id: 'result-b', type: 'tool_result', toolUseId, sourceToolAssistantUUID: 'second', content: 'failure B', isError: true, timestamp: 3_000 },
      { id: 'result-a', type: 'tool_result', toolUseId, sourceToolAssistantUUID: 'first', content: 'success A', isError: false, timestamp: 5_000 },
    ]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } })
    useTrajectoryViewStore.setState({ nav: null, modes: {}, opened: {} })
    const { container } = render(<MessageList />)
    const group = screen.getByTestId('activity-group')
    expect(group).toHaveAttribute('data-expanded', 'false')
    expect(group).toHaveTextContent('1 failed')
    act(() => useTrajectoryViewStore.getState().revealInChat(ACTIVE_TAB, { toolUseId, uuids: ['second'] }))
    await waitFor(() => expect(group).toHaveAttribute('data-expanded', 'true'))
    const rows = container.querySelectorAll<HTMLElement>('[data-tool-use-id="Bash:0"]')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveAttribute('data-tool-status', 'done')
    expect(rows[1]).toHaveAttribute('data-tool-status', 'error')
    expect(rows[1]).toHaveClass('chat-tool-navigation-target')
    for (const row of rows) fireEvent.click(row.querySelector('[data-chat-disclosure]')!)
    expect(rows[0]).toHaveTextContent('success A')
    expect(rows[0]).not.toHaveTextContent('failure B')
    expect(rows[1]).toHaveTextContent('failure B')
    expect(rows[1]).not.toHaveTextContent('success A')
  })

  it('opens only the targeted agent group and highlights the right issuer when several groups reuse a tool id', async () => {
    const toolUseId = 'Agent:0'
    const send = useChatStore.getState().handleServerMessage
    for (const messageUuid of ['first', 'second', 'third']) {
      send(ACTIVE_TAB, {
        type: 'tool_use_complete', toolName: 'Agent', toolUseId, messageUuid, input: { description: messageUuid },
      })
    }
    for (const sourceToolAssistantUUID of ['third', 'second', 'first']) {
      send(ACTIVE_TAB, {
        type: 'tool_result', toolUseId, sourceToolAssistantUUID, content: `report ${sourceToolAssistantUUID}`, isError: false,
      })
    }
    const messages = [...useChatStore.getState().sessions[ACTIVE_TAB]!.messages]
    messages.splice(1, 0, { id: 'break', type: 'assistant_text', content: 'Next group', timestamp: 1 })
    const agentTaskNotifications = {
      [toolUseId]: { taskId: 'old-task', toolUseId, status: 'completed' as const, result: 'unscoped report' },
    }
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages, agentTaskNotifications }) } })
    useTrajectoryViewStore.setState({ nav: null, modes: {}, opened: {} })
    const { container } = render(<MessageList />)
    const reveal = (uuids?: string[]) => act(() => useTrajectoryViewStore.getState().revealInChat(ACTIVE_TAB, { toolUseId, uuids }))
    reveal()
    await waitFor(() => expect(useTrajectoryViewStore.getState().nav).toBeNull())
    expect(container.querySelector('[data-agent-call-layout]')).toBeNull()
    reveal(['third'])
    await waitFor(() => expect(useTrajectoryViewStore.getState().nav).toBeNull())
    const rows = container.querySelectorAll('[data-agent-call-layout]')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('report second')
    expect(rows[0]).not.toHaveClass('chat-tool-navigation-target')
    expect(rows[1]).toHaveTextContent('report third')
    expect(rows[1]).toHaveClass('chat-tool-navigation-target')
    expect(rows[1]).toHaveAttribute('data-chat-anchor-id', messages[3]!.id)
    expect(screen.queryByText('report first')).toBeNull()
    expect(screen.queryByText('unscoped report')).toBeNull()
  })

  function setupMemoryProject() {
    const { projects } = useMemoryStore.getState()
    onTestFinished(() => useMemoryStore.setState({ projects }))
    const memoryDir = '/data/projects/app/memory'
    useMemoryStore.setState({ projects: [{ id: 'app', label: 'App', memoryDir, exists: true, isCurrent: true, fileCount: 2 }] })
    return memoryDir
  }

  it('reveals the memory row when a folded run splits two reads with the same id into different cards', async () => {
    const memoryDir = setupMemoryProject()
    const toolUseId = 'Read:0'
    const messages: UIMessage[] = [
      { id: 'regular-block-0', type: 'tool_use', toolUseId, toolName: 'Read', input: { file_path: '/repo/help.md' }, timestamp: 1 },
      { id: 'memory-block-0', type: 'tool_use', toolUseId, toolName: 'Read', input: { file_path: `${memoryDir}/note.md` }, timestamp: 2 },
      { id: 'note', type: 'tool_result', toolUseId, sourceToolAssistantUUID: 'memory', content: 'note preview', isError: false, timestamp: 3 },
      { id: 'help', type: 'tool_result', toolUseId, sourceToolAssistantUUID: 'regular', content: 'help preview', isError: false, timestamp: 4 },
    ]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } })
    useTrajectoryViewStore.setState({ nav: null, modes: {}, opened: {} })
    const { container } = render(<MessageList />)
    act(() => useTrajectoryViewStore.getState().revealInChat(ACTIVE_TAB, { toolUseId, uuids: ['memory'] }))
    await waitFor(() => expect(useTrajectoryViewStore.getState().nav).toBeNull())
    const card = screen.getByTestId('memory-tool-activity-card')
    expect(card).toHaveTextContent('note preview')
    expect(card).not.toHaveTextContent('help preview')
    expect(container.querySelectorAll('.chat-tool-navigation-target')).toHaveLength(1)
    expect(card.querySelector('.chat-tool-navigation-target')?.closest('[data-chat-anchor-id]'))
      .toHaveAttribute('data-chat-anchor-id', 'memory-block-0')
  })

  it('rechecks a legacy receipt when older calls arrive and keeps sequential UUID-less pairs separate', () => {
    const toolUseId = 'read'
    const a = { id: 'local-a', type: 'tool_use', toolUseId, toolName: 'Read', input: { file_path: '/a' }, timestamp: 1 } as const
    const b = { ...a, id: 'local-b', input: { file_path: '/b' }, timestamp: 3 }
    const first = { id: 'ra', type: 'tool_result', toolUseId, content: 'failed A', isError: true, timestamp: 2 } as const
    const second = { ...first, id: 'rb', content: 'success B', isError: false, timestamp: 4 }
    const show = (messages: UIMessage[]) => act(() => {
      useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } })
    })
    show([b, second])
    const { container } = render(<MessageList />)
    const status = (id: string) => container.querySelector(`[data-chat-anchor-id="${id}"] [data-tool-status]`)
    expect(status(b.id)).toHaveAttribute('data-tool-status', 'done')

    show([a, b, second])
    const group = screen.getByTestId('activity-group')
    fireEvent.click(group.querySelector('[data-chat-disclosure]')!)
    expect(status(a.id)).toHaveAttribute('data-tool-status', 'idle')
    expect(status(b.id)).toHaveAttribute('data-tool-status', 'idle')
    expect(group).not.toHaveTextContent('success B')
    expect(screen.getByRole('button', { name: /^Tool result/ })).toBeVisible()

    show([a, first, b, second])
    expect(status(a.id)).toHaveAttribute('data-tool-status', 'error')
    expect(status(b.id)).toHaveAttribute('data-tool-status', 'done')
    expect(screen.queryByRole('button', { name: /^Tool result/ })).toBeNull()
  })

  it('keeps an explicit receipt separate when the issuer is missing, ambiguous or under a different parent', () => {
    const call = { id: 'a-block-0', type: 'tool_use', toolUseId: 'same', toolName: 'Read', input: {}, timestamp: 1 } as const
    const receipt = {
      id: 'receipt', type: 'tool_result', toolUseId: 'same', sourceToolAssistantUUID: 'a',
      content: 'only for a', isError: false, timestamp: 2,
    } as const
    for (const calls of [
      [{ ...call, id: 'b-block-0' }],
      [{ ...call, id: 'a' }],
      [call, { ...call, id: 'a-block-1' }],
      [{ ...call, parentToolUseId: 'worker' }],
    ]) {
      const model = buildRenderModel([...calls, receipt])
      expect(model.toolResultMap.size).toBe(0)
      expect(model.renderItems.at(-1)).toEqual({ kind: 'message', message: receipt })
    }
  })

  it('opens a folded run onto the tool call a trajectory row locates, and marks that row', async () => {
    // Regression: the jump only scrolled to the run and tinted it, but a settled
    // run is folded to its summary line, so the call it was about stayed hidden.
    const messages: UIMessage[] = [
      { id: 'locate-user', type: 'user_text', content: 'Inspect the repo', timestamp: 1 },
      { id: 'locate-read', type: 'tool_use', toolName: 'Read', toolUseId: 'toolu-locate-read', input: { file_path: '/repo/a.ts' }, timestamp: 2 },
      { id: 'locate-read-result', type: 'tool_result', toolUseId: 'toolu-locate-read', content: 'a', isError: false, timestamp: 3 },
      { id: 'locate-bash', type: 'tool_use', toolName: 'Bash', toolUseId: 'toolu-locate-bash', input: { command: 'ls' }, timestamp: 4 },
      { id: 'locate-bash-result', type: 'tool_result', toolUseId: 'toolu-locate-bash', content: 'a.ts', isError: false, timestamp: 5 },
      { id: 'locate-grep', type: 'tool_use', toolName: 'Grep', toolUseId: 'toolu-locate-grep', input: { pattern: 'x' }, timestamp: 6 },
      { id: 'locate-grep-result', type: 'tool_result', toolUseId: 'toolu-locate-grep', content: '', isError: false, timestamp: 7 },
      { id: 'locate-answer', type: 'assistant_text', content: 'Done.', timestamp: 8 },
    ] as UIMessage[]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } })
    useTrajectoryViewStore.setState({ nav: null, modes: {}, opened: {} })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.chat-scroll-area') as HTMLElement
    const scrollWrites: number[] = []
    let scrollTop = 0
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 500 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 4_000 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value; scrollWrites.push(value) },
    })
    // Only the located row has a box; the run around it measures as empty, so
    // any correction can only have come from aligning the row itself.
    const realRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.toolUseId === 'toolu-locate-bash') return { top: 900, bottom: 920, height: 20, left: 0, right: 100, width: 100, x: 0, y: 900, toJSON: () => ({}) } as DOMRect
      return realRect.call(this)
    })

    const group = screen.getByTestId('activity-group')
    expect(group.getAttribute('data-expanded')).toBe('false')
    expect(container.querySelector('[data-tool-use-id="toolu-locate-bash"]')).toBeNull()

    act(() => useTrajectoryViewStore.getState().revealInChat(ACTIVE_TAB, { toolUseId: 'toolu-locate-bash' }))

    await waitFor(() => expect(container.querySelector('[data-tool-use-id="toolu-locate-bash"]')?.className).toContain('chat-tool-navigation-target'))
    expect(screen.getByTestId('activity-group').getAttribute('data-expanded')).toBe('true')
    // Exactly the located call is marked, not its neighbours.
    expect(container.querySelectorAll('.chat-tool-navigation-target')).toHaveLength(1)
    expect(container.querySelector('[data-tool-use-id="toolu-locate-read"]')?.className).not.toContain('chat-tool-navigation-target')
    // Aligned to the row: 900px down, brought to the 25% reading line of a 500px viewport.
    await waitFor(() => expect(scrollWrites.length).toBeGreaterThanOrEqual(2))
    expect(scrollWrites.at(-1)! - scrollWrites.at(-2)!).toBe(900 - 500 * 0.25)

    // The mark is brief; the run stays open as if the reader had opened it.
    await waitFor(
      () => expect(container.querySelector('.chat-tool-navigation-target')).toBeNull(),
      { timeout: 3_000 },
    )
    expect(screen.getByTestId('activity-group').getAttribute('data-expanded')).toBe('true')
  })

  it('ignores a locate request addressed to another session', async () => {
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: makeConversationNavigationMessages() }) } })
    useTrajectoryViewStore.setState({ nav: null, modes: {}, opened: {} })
    render(<MessageList />)
    act(() => useTrajectoryViewStore.getState().revealInChat('other-session', { uuids: ['user-0'] }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(useTrajectoryViewStore.getState().nav).toMatchObject({ sessionId: 'other-session' })
  })

  it('keeps streaming output out of the user-turn navigator after a prompt jump', async () => {
    const messages = makeConversationNavigationMessages()
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({ messages }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.chat-scroll-area') as HTMLElement
    let scrollTop = 100
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1400 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value >= 1_000_000_000 ? 1000 : value },
    })
    Object.defineProperty(scroller, 'scrollTo', {
      configurable: true,
      value: (options: ScrollToOptions) => { scroller.scrollTop = options.top ?? 0 },
    })

    fireEvent.click(screen.getByRole('button', { name: /Turn 4 of 4: Fourth prompt/ }))
    const promptScrollTop = scrollTop
    act(() => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            messages,
            chatState: 'streaming',
            streamingText: 'More output from the latest reply',
          }),
        },
      })
    })

    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /Turn \d of 4/ })).toHaveLength(4)
    })
    expect(screen.queryByRole('button', { name: /More output from the latest reply/ })).toBeNull()
    expect(scrollTop).toBe(promptScrollTop)
    expect(scrollTop).not.toBe(1000)
  })

  // #1149 — end-to-end pin for the tool duration badge. Injecting `durationMs`
  // straight into ToolCallBlock only proves formatDuration reaches the header;
  // it leaves the whole wiring severable with every test green. This drives it
  // from real transcript messages, so it fails if any link breaks: the
  // toolResultByToolUseId projection dropping `timestamp`, or either
  // ToolCallBlock call site dropping the `durationMs` prop.
  it('derives the tool duration badge from the tool_use/tool_result timestamps', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            { id: 'user-1', type: 'user_text', content: 'Run it', timestamp: 1 },
            {
              id: 'tool-use-1',
              type: 'tool_use',
              toolName: 'Bash',
              toolUseId: 'bash-1',
              input: { command: 'ls -la', description: 'List files' },
              timestamp: 10_000,
            },
            {
              id: 'tool-result-1',
              type: 'tool_result',
              toolUseId: 'bash-1',
              content: 'file-a',
              isError: false,
              timestamp: 11_598,
            },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)

    // 11_598 - 10_000 = 1598ms -> "1.6s"
    await waitFor(() => expect(container.textContent).toContain('1.6s'))
  })

  it('does not treat the last text marker as the transcript tail when tool output follows it', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            ...makeConversationNavigationMessages(),
            {
              id: 'tool-tail',
              type: 'tool_use',
              toolName: 'Read',
              toolUseId: 'tool-tail-use',
              input: { file_path: '/tmp/example.txt' },
              timestamp: 9,
            },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.chat-scroll-area') as HTMLElement
    let scrollTop = 100
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value >= 1_000_000_000 ? 600 : value },
    })

    fireEvent.click(screen.getByRole('button', { name: /Turn 4 of 4: Fourth prompt/ }))

    expect(scrollTop).not.toBe(600)
  })

  it('keeps same-tool member questions separate from each other and an older result', () => {
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const receive = useChatStore.getState().handleServerMessage
    useChatStore.setState({ askUserQuestionDrafts: {}, sessions: { [ACTIVE_TAB]: makeSessionState({
      messages: [{ id: 'old', type: 'tool_result', toolUseId: 'shared', content: 'old result', isError: false, timestamp: 1 }],
    }) } })
    for (const name of ['alpha', 'beta']) {
      receive(ACTIVE_TAB, {
        type: 'permission_request', toolName: 'AskUserQuestion', toolUseId: 'shared', requestId: name,
        displayName: 'Sam', agentId: name + '@team', input: { question: name + ' scope?' },
      })
    }
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const fields = screen.getAllByRole('textbox')
    expect(fields).toHaveLength(2)
    expect(screen.getByText(/alpha@team/)).toBeVisible()
    expect(screen.getByText(/beta@team/)).toBeVisible()
    fireEvent.change(fields[0]!, { target: { value: 'keep alpha' } })
    fireEvent.change(fields[1]!, { target: { value: 'only beta' } })
    fireEvent.click(screen.getAllByRole('button', { name: /^submit$/i })[1]!)
    expect(send.mock.calls.filter(([, frame]) => frame.type === 'permission_response')).toEqual([[ACTIVE_TAB, {
      type: 'permission_response', requestId: 'beta', allowed: true,
      updatedInput: { question: 'beta scope?', answers: { 'beta scope?': 'only beta' } },
    }]])
    act(() => receive(ACTIVE_TAB, { type: 'permission_resolved', permissionType: 'tool', requestId: 'beta', allowed: true }))
    expect(screen.getByDisplayValue('keep alpha')).toBeVisible()
    act(() => receive(ACTIVE_TAB, {
      type: 'permission_requests_snapshot', turnActive: false, toolRequestIds: [], computerUseRequestIds: [],
    }))
    expect(screen.queryByText(/old result/)).toBeNull()
    expect(screen.queryByRole('button', { name: /^submit$/i })).toBeDisabled()
    expect(send.mock.calls.filter(([, frame]) => frame.type === 'user_message')).toHaveLength(0)
  })

  it.each(['replaces', 'follows'])('keeps the current approval instance actionable when stale history %s the visible request', order => {
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const receive = useChatStore.getState().handleServerMessage
    const request = {
      type: 'permission_request', toolName: 'Bash', toolUseId: 'same', requestId: 'same',
      requestInstanceId: 'a', input: { command: 'echo old' },
    } as const
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState() } })
    receive(ACTIVE_TAB, request)
    const oldRows = useChatStore.getState().sessions[ACTIVE_TAB]!.messages
    receive(ACTIVE_TAB, { ...request, requestInstanceId: 'b', input: { command: 'echo current' } })
    const current = useChatStore.getState().sessions[ACTIVE_TAB]!
    const messages = order === 'replaces' ? oldRows : [
      ...current.messages,
      ...oldRows.map(row => ({ ...row, id: 'history:' + row.id })),
    ]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: { ...current, messages } } })
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const allow = screen.getAllByRole('button', { name: /^allow:/i })
    expect(allow).toHaveLength(1)
    expect(allow[0]!.closest('[role="group"]')).toHaveTextContent('echo current')
    expect(screen.queryByText('echo old')).toBeNull()
    fireEvent.click(allow[0]!)
    expect(send.mock.calls.filter(([, frame]) => frame.type === 'permission_response')).toEqual([[ACTIVE_TAB, {
      type: 'permission_response', requestId: 'same', requestInstanceId: 'b', allowed: true,
    }]])
  })

  it('restores live member approval cards even if the cold transcript has no matching tool rows', () => {
    const receive = useChatStore.getState().handleServerMessage
    const frame = (toolName: string) => ({
      type: 'permission_request', toolName, toolUseId: 'shared', requestId: toolName,
      displayName: 'Sam', agentId: toolName + '@team', input: { question: 'Current?', file_path: '/fixture' },
    } as const)
    receive(ACTIVE_TAB, frame('Read'))
    receive(ACTIVE_TAB, frame('AskUserQuestion'))
    const restored = useChatStore.getState().sessions[ACTIVE_TAB]!
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: { ...restored, messages: [] } } })
    render(<MessageList sessionId={ACTIVE_TAB} />)
    expect(screen.getByText(/Read@team/)).toBeVisible()
    expect(screen.getByText(/AskUserQuestion@team/)).toBeVisible()
    expect(screen.getByRole('textbox')).toBeEnabled()

    const read = screen.getByText(/Read@team/)
    const editor = screen.getByRole('textbox')
    act(() => receive(ACTIVE_TAB, frame('Read')))
    expect(screen.getByText(/Read@team/)).toBe(read)
    expect(screen.getByRole('textbox')).toBe(editor)
    expect(useChatStore.getState().sessions[ACTIVE_TAB]?.messages).toEqual([])
  })

  it('does not bind an old question or its answer to a successor approval instance', () => {
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const receive = useChatStore.getState().handleServerMessage
    const prompt = {
      type: 'permission_request', toolName: 'AskUserQuestion', toolUseId: 'ask', requestId: 'same',
      requestInstanceId: 'first', input: { question: 'Prior scope?' },
    } as const
    useChatStore.setState({ askUserQuestionDrafts: {}, sessions: { [ACTIVE_TAB]: makeSessionState() } })
    receive(ACTIVE_TAB, prompt)
    const earlier = useChatStore.getState().sessions[ACTIVE_TAB]!.messages
    render(<MessageList sessionId={ACTIVE_TAB} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'private' } })
    act(() => {
      receive(ACTIVE_TAB, { ...prompt, requestInstanceId: 'second', input: { question: 'New scope?' } })
      const current = useChatStore.getState().sessions[ACTIVE_TAB]!
      useChatStore.setState({ sessions: { [ACTIVE_TAB]: { ...current, messages: earlier } } })
    })
    expect(screen.getByText('New scope?')).toBeVisible()
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(send.mock.calls.map(([, frame]) => frame)).toEqual([
      { type: 'ask_user_question_activity', requestId: 'same', requestInstanceId: 'first' },
    ])
  })

  it('leaves cold member questions in place when only the second deadline is cancelled', () => {
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const receive = useChatStore.getState().handleServerMessage
    const frame = (id: string) => ({
      type: 'permission_request', toolName: 'AskUserQuestion', requestId: id, toolUseId: 'shared',
      agentId: id + '@team', displayName: 'Sam', input: { question: 'Scope?' }, autoAnswerDeadline: 300,
    } as const)
    useChatStore.setState({ askUserQuestionDrafts: {}, sessions: { [ACTIVE_TAB]: makeSessionState() } })
    receive(ACTIVE_TAB, frame('alpha'))
    receive(ACTIVE_TAB, frame('beta'))
    const restored = useChatStore.getState().sessions[ACTIVE_TAB]!
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: { ...restored, messages: [] } } })
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const beta = screen.getAllByRole('textbox')[1]!
    beta.focus()
    fireEvent.change(beta, { target: { value: 'only beta' } })
    act(() => receive(ACTIVE_TAB, { ...frame('beta'), autoAnswerDeadline: null }))
    expect(screen.getAllByRole('textbox')[1]).toBe(beta)
    expect(beta).toHaveFocus()
    expect(send.mock.calls).toEqual([[ACTIVE_TAB, { type: 'ask_user_question_activity', requestId: 'beta' }]])
    fireEvent.click(screen.getAllByRole('button', { name: /^submit$/i })[1]!)
    expect(send).toHaveBeenLastCalledWith(ACTIVE_TAB, expect.objectContaining({ requestId: 'beta', allowed: true }))
  })

  it('filters duplicate unresolved AskUserQuestion cards while a matching permission is pending', () => {
    const messages: UIMessage[] = [
      {
        id: 'stale-ask',
        type: 'tool_use',
        toolName: 'AskUserQuestion',
        toolUseId: 'stale-tool',
        input: {
          questions: [
            {
              question: 'Restore this context?',
              options: [{ label: 'No' }, { label: 'Yes' }],
            },
          ],
        },
        timestamp: 1,
      },
      {
        id: 'active-ask',
        type: 'tool_use',
        toolName: 'AskUserQuestion',
        toolUseId: 'active-tool',
        input: {
          questions: [
            {
              question: 'Restore this context?',
              options: [{ label: 'No' }, { label: 'Yes' }],
            },
          ],
        },
        timestamp: 2,
      },
    ]

    const { renderItems } = buildRenderModel(messages, 'active-tool')

    expect(renderItems).toHaveLength(1)
    expect(renderItems[0]).toMatchObject({
      kind: 'message',
      message: {
        type: 'tool_use',
        toolName: 'AskUserQuestion',
        toolUseId: 'active-tool',
      },
    })
  })

  // A question the user has already spoken past cannot still be waiting on a live
  // permission request, so the card has to read as history even while the new turn
  // it was superseded by is still running.
  it('marks an unresolved AskUserQuestion superseded once a user message follows it', () => {
    const askMessage = (toolUseId: string, timestamp: number): UIMessage => ({
      id: `ask-${toolUseId}`,
      type: 'tool_use',
      toolName: 'AskUserQuestion',
      toolUseId,
      input: { questions: [{ question: 'Which scope?', options: [{ label: 'A' }, { label: 'B' }] }] },
      timestamp,
    })

    const { supersededAskUserQuestionIds } = buildRenderModel([
      askMessage('abandoned-tool', 1),
      { id: 'user-1', type: 'user_text', content: 'never mind, do it this way', timestamp: 2 },
      askMessage('latest-tool', 3),
    ])

    expect(supersededAskUserQuestionIds.has('abandoned-tool')).toBe(true)
    expect(supersededAskUserQuestionIds.has('latest-tool')).toBe(false)
  })

  it('keeps resolved AskUserQuestion history visible when filtering active duplicates', () => {
    const messages: UIMessage[] = [
      {
        id: 'answered-ask',
        type: 'tool_use',
        toolName: 'AskUserQuestion',
        toolUseId: 'answered-tool',
        input: {
          questions: [
            {
              question: 'Already answered?',
              options: [{ label: 'No' }, { label: 'Yes' }],
            },
          ],
        },
        timestamp: 1,
      },
      {
        id: 'answered-result',
        type: 'tool_result',
        toolUseId: 'answered-tool',
        content: { answers: { 'Already answered?': 'Yes' } },
        isError: false,
        timestamp: 2,
      },
      {
        id: 'active-ask',
        type: 'tool_use',
        toolName: 'AskUserQuestion',
        toolUseId: 'active-tool',
        input: {
          questions: [
            {
              question: 'Restore this context?',
              options: [{ label: 'No' }, { label: 'Yes' }],
            },
          ],
        },
        timestamp: 3,
      },
    ]

    const { renderItems } = buildRenderModel(messages, 'active-tool')

    expect(renderItems).toHaveLength(2)
    expect(renderItems.map((item) => item.kind === 'message' && item.message.type === 'tool_use'
      ? item.message.toolUseId
      : null,
    )).toEqual(['answered-tool', 'active-tool'])
  })

  it('keeps only the latest unresolved AskUserQuestion when no pending permission is active', () => {
    const messages: UIMessage[] = [
      {
        id: 'first-ask',
        type: 'tool_use',
        toolName: 'AskUserQuestion',
        toolUseId: 'first-tool',
        input: {
          questions: [
            {
              question: 'First question?',
              options: [{ label: 'A' }, { label: 'B' }],
            },
          ],
        },
        timestamp: 1,
      },
      {
        id: 'second-ask',
        type: 'tool_use',
        toolName: 'AskUserQuestion',
        toolUseId: 'second-tool',
        input: {
          questions: [
            {
              question: 'Second question?',
              options: [{ label: 'A' }, { label: 'B' }],
            },
          ],
        },
        timestamp: 2,
      },
    ]

    const { renderItems } = buildRenderModel(messages, null)

    expect(renderItems).toHaveLength(1)
    expect(renderItems[0]).toMatchObject({
      kind: 'message',
      message: {
        type: 'tool_use',
        toolName: 'AskUserQuestion',
        toolUseId: 'second-tool',
      },
    })
  })

  it('renders goal events as visible status cards', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'goal-1',
            type: 'goal_event',
            action: 'created',
            status: 'active',
            objective: 'ship the smoke test',
            budget: '0 / 2,000 tokens',
            continuations: '0',
            timestamp: 1,
          }],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.getByText('Goal set')).toBeTruthy()
    expect(screen.getByText('Objective: ship the smoke test')).toBeTruthy()
    expect(screen.getByText('Status: active')).toBeTruthy()
    expect(screen.getByText('Budget: 0 / 2,000 tokens')).toBeTruthy()
  })

  it('keeps goal event details independently linked and focused across keyboard toggles', async () => {
    const state = makeSessionState({
      messages: [
        { id: 'goal-1', type: 'goal_event', action: 'created', objective: 'first target', budget: '200 tokens', timestamp: 1 },
        { id: 'goal-2', type: 'goal_event', action: 'replaced', objective: 'second target', timestamp: 2 },
      ],
    })
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: state } })
    render(<MessageList />)

    const [first, second] = screen.getAllByRole('button', { name: 'Goal set' })
    expect(first).toHaveAttribute('aria-expanded', 'true')
    expect(second).toHaveAttribute('aria-expanded', 'true')
    const firstId = first!.getAttribute('aria-controls')!
    const secondId = second!.getAttribute('aria-controls')!
    expect(firstId).not.toBe(secondId)
    const firstDetails = document.getElementById(firstId)
    const secondDetails = document.getElementById(secondId)
    expect(firstDetails).toHaveTextContent('Objective: first target')
    expect(secondDetails).toHaveTextContent('Objective: second target')

    await userEvent.tab()
    expect(first).toHaveFocus()
    expect(first).toHaveClass('focus-visible:outline-2', 'focus-visible:-outline-offset-2', 'focus-visible:outline-[var(--color-border-focus)]')
    await userEvent.keyboard('{Enter}')
    expect(first).toHaveFocus()
    expect(first).toHaveAttribute('aria-expanded', 'false')
    expect(first).toHaveAttribute('aria-controls', firstId)
    expect(firstDetails).toBeInTheDocument()
    expect(firstDetails).not.toBeVisible()
    expect(screen.queryByText(/first target|200 tokens/)).toBeNull()
    expect(second).toHaveAttribute('aria-expanded', 'true')
    expect(secondDetails).toBeVisible()

    await userEvent.keyboard(' ')
    expect(first).toHaveFocus()
    expect(first).toHaveAttribute('aria-expanded', 'true')
    expect(first).toHaveAttribute('aria-controls', firstId)
    expect(firstDetails).toBeVisible()
    expect(firstDetails).toHaveTextContent('Objective: first target')
    expect(secondDetails).toBeInTheDocument()
    await userEvent.tab()
    expect(second).toHaveFocus()
  })

  it.each([0, 79])('keeps the reading position when a goal expands during streaming with a %ipx native scroll adjustment', async (nativeShift) => {
    const observers = new Map<Element, ResizeObserverCallback>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) { observers.set(target, this.callback) }
      unobserve(target: Element) { observers.delete(target) }
      disconnect = vi.fn()
    })
    onTestFinished(() => { vi.unstubAllGlobals() })
    const state = makeSessionState({
      chatState: 'streaming',
      streamingText: 'Working',
      messages: [{ id: 'goal', type: 'goal_event', action: 'created', objective: 'finish review', timestamp: 1 }],
    })
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: state } })
    const { container } = render(<MessageList />)
    const scroller = container.querySelector<HTMLElement>('.chat-scroll-area')!
    const content = scroller.firstElementChild!
    const toggle = screen.getByRole('button', { name: 'Goal set' })
    vi.spyOn(toggle, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 900 - scroller.scrollTop, 560, 36))
    let scrollHeight = 1000
    Object.defineProperty(scroller, 'clientHeight', { value: 400 })
    Object.defineProperty(scroller, 'scrollHeight', { get: () => scrollHeight })
    scroller.scrollTop = 600
    fireEvent.click(toggle)
    await waitForProgrammaticScrollReset()

    fireEvent.click(toggle)
    expect(screen.getByText('Objective: finish review')).toBeVisible()
    scrollHeight += 79
    scroller.scrollTop += nativeShift
    const resizeContent = observers.get(content)!
    const entry = { target: content, contentRect: { height: scrollHeight } } as ResizeObserverEntry
    act(() => resizeContent([entry], {} as ResizeObserver))
    await waitForProgrammaticScrollReset()
    expect(scroller.scrollTop).toBe(600)
  })

  it('renders replacement goal events distinctly', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'goal-replaced',
            type: 'goal_event',
            action: 'replaced',
            status: 'active',
            objective: 'ship the replacement target',
            budget: '0 / unlimited tokens',
            timestamp: 1,
          }],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.getByText('Goal set')).toBeTruthy()
    expect(screen.getByText('Objective: ship the replacement target')).toBeTruthy()
    expect(screen.getByText('Budget: 0 / unlimited tokens')).toBeTruthy()
  })

  it('renders goal continuation status as a divider between assistant turns', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: '上一轮回答到这里。',
              timestamp: 1,
            },
            {
              id: 'goal-continue',
              type: 'goal_event',
              action: 'status',
              status: 'continuing',
              message: 'Goal continuing: 还需要补充验证',
              timestamp: 2,
            },
            {
              id: 'assistant-2',
              type: 'assistant_text',
              content: '后续轮次从这里开始。',
              timestamp: 3,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.getByTestId('goal-continuation-divider')).toBeTruthy()
    expect(screen.getByText('Goal continuing')).toBeTruthy()
    expect(screen.getByText('还需要补充验证')).toBeTruthy()
    expect(screen.queryByText('Goal status')).toBeNull()
  })

  it('localizes the goal team wait and its reason without showing the wire marker or a continuation', () => {
    useSettingsStore.setState({ locale: 'zh' })
    const wait = { type: 'goal_event', action: 'status', status: 'waiting_team' } as const
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            { ...wait, id: 'review', message: 'Goal waiting for teammates: 评审尚未结束', timestamp: 1 },
            { ...wait, id: 'fallback', message: 'Goal waiting for teammates: more work is required', timestamp: 2 },
          ],
        }),
      },
    })
    render(<MessageList />)
    expect(screen.getAllByText('等待队友')).toHaveLength(2)
    expect(screen.getByText('等待原因：评审尚未结束')).toBeInTheDocument()
    expect(screen.getByText('等待原因：还需要继续处理')).toBeInTheDocument()
    expect(screen.queryByText(/waiting_team|Goal waiting for teammates:|目标继续执行/)).toBeNull()
    expect(screen.queryByTestId('goal-continuation-divider')).toBeNull()
  })

  it('renders non-agent background progress inline in the transcript', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: 'run review',
              timestamp: 1,
            },
            {
              id: 'background-task-shell-1',
              type: 'background_task',
              timestamp: 2,
              task: {
                taskId: 'shell-task-1',
                toolUseId: 'shell-tool-1',
                status: 'running',
                taskType: 'local_bash',
                summary: 'Running Playwright checks',
                usage: {
                  totalTokens: 1200,
                  toolUses: 4,
                  durationMs: 45000,
                },
                startedAt: 2,
                updatedAt: 2,
              },
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: 'continuing',
              timestamp: 3,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    const card = screen.getByTestId('background-task-event-card')
    expect(card.textContent).toContain('Background command')
    expect(card.textContent).toContain('running')
    expect(card.textContent).toContain('Running Playwright checks')
    expect(card.textContent).toContain('1.2k tokens')
    expect(card.textContent).toContain('45s')
  })

  it('localizes non-agent background task duration units', () => {
    useSettingsStore.setState({ locale: 'zh' })
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'background-task-shell-1',
              type: 'background_task',
              timestamp: 2,
              task: {
                taskId: 'shell-task-1',
                toolUseId: 'shell-tool-1',
                // `stopped`, not `completed`: a cleanly finished task is left to
                // the activity panel now. What this asserts is duration
                // formatting, which does not depend on which end state it is.
                status: 'stopped',
                taskType: 'local_bash',
                summary: 'Running Playwright checks',
                usage: {
                  totalTokens: 1200,
                  toolUses: 4,
                  durationMs: 65000,
                },
                startedAt: 2,
                updatedAt: 2,
              },
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.getByTestId('background-task-event-card').textContent).toContain('1 分 5 秒')
  })

  it('leaves a completed background task to the activity panel, but keeps a failure', () => {
    const task = (id: string, status: 'completed' | 'failed') => ({
      id: `background-task-${id}`,
      type: 'background_task' as const,
      timestamp: 2,
      task: {
        taskId: id,
        toolUseId: `${id}-tool`,
        status,
        taskType: 'local_bash',
        summary: `Ran ${id}`,
        startedAt: 1,
        updatedAt: 2,
      },
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({ messages: [task('done-1', 'completed'), task('broke-1', 'failed')] }),
      },
    })

    render(<MessageList />)

    // A team session emits dozens of "task completed" reports and the panel
    // already lists every one of them; repeating each as a card buries the
    // conversation. A failure still interrupts — it changes what the turn means,
    // and the panel it would otherwise live in can be closed.
    const cards = screen.getAllByTestId('background-task-event-card')
    expect(cards).toHaveLength(1)
    expect(cards[0]?.textContent).toContain('broke-1')
  })

  it('renders stopped non-agent background tasks as neutral transcript events', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'background-task-shell-stopped',
            type: 'background_task',
            timestamp: 2,
            task: {
              taskId: 'shell-task-stopped',
              toolUseId: 'shell-tool-stopped',
              status: 'stopped',
              taskType: 'local_bash',
              summary: 'Command "bun test" was stopped',
              startedAt: 1,
              updatedAt: 2,
            },
          }],
        }),
      },
    })

    render(<MessageList />)

    const card = screen.getByTestId('background-task-event-card')
    expect(card.getAttribute('data-status')).toBe('stopped')
    expect(card.textContent).toContain('stopped')
    expect(card.querySelector('.text-\\[var\\(--color-error\\)\\]')).toBeNull()
  })

  it('uses user-facing labels for workflow and unknown background tasks', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'background-task-workflow',
              type: 'background_task',
              timestamp: 2,
              task: {
                taskId: 'workflow-task',
                status: 'running',
                taskType: 'local_workflow',
                summary: 'Running release checklist',
                startedAt: 1,
                updatedAt: 2,
              },
            },
            {
              id: 'background-task-unknown',
              type: 'background_task',
              timestamp: 3,
              task: {
                taskId: 'unknown-task',
                // See above: the label is what this asserts, and a cleanly
                // finished task no longer draws a card to read it off.
                status: 'stopped',
                summary: 'Finished background work',
                startedAt: 1,
                updatedAt: 3,
              },
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    const cards = screen.getAllByTestId('background-task-event-card')
    expect(cards).toHaveLength(2)
    expect(cards[0]?.textContent).toContain('Background workflow')
    expect(cards[1]?.textContent).toContain('Background task')
  })

  it('does not render agent background task events as separate transcript cards', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'background-task-agent-hidden',
            type: 'background_task',
            timestamp: 2,
            task: {
              taskId: 'agent-task-hidden',
              toolUseId: 'agent-tool-hidden',
              status: 'running',
              taskType: 'local_agent',
              summary: 'Running Read',
              startedAt: 1,
              updatedAt: 2,
            },
          }],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.queryByTestId('background-task-event-card')).toBeNull()
    expect(screen.queryByText('local_agent')).toBeNull()
  })

  it('does not render auto-dream background task events as separate transcript cards', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'background-task-dream-hidden',
            type: 'background_task',
            timestamp: 2,
            task: {
              taskId: 'dream-task-hidden',
              status: 'running',
              taskType: 'dream',
              description: 'dreaming',
              startedAt: 1,
              updatedAt: 2,
            },
          }],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.queryByTestId('background-task-event-card')).toBeNull()
    expect(screen.queryByText('dreaming')).toBeNull()
  })

  it('renders the historical window when scrolling away from latest', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: Array.from({ length: 220 }, (_, index) => ({
            id: `assistant-${index}`,
            type: 'assistant_text',
            content: `assistant transcript line ${index}`,
            timestamp: index,
          })),
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scrollArea = container.querySelector('.chat-scroll-area') as HTMLElement
    Object.defineProperty(scrollArea, 'clientHeight', { configurable: true, value: 500 })
    Object.defineProperty(scrollArea, 'scrollHeight', { configurable: true, value: 220 * 112 })
    await waitForProgrammaticScrollReset()

    scrollArea.scrollTop = 0
    await act(async () => {
      fireEvent.scroll(scrollArea)
    })

    expect(screen.getByText('assistant transcript line 0')).toBeTruthy()
    expect(screen.queryByText('assistant transcript line 219')).toBeNull()
    expect(container.querySelectorAll('[data-message-shell="assistant"]').length).toBeLessThan(220)
  })

  it('keeps tool-call groups reachable while scrolling virtualized history', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-read',
              type: 'tool_use',
              toolName: 'Read',
              toolUseId: 'read-1',
              input: { file_path: '/tmp/example.ts' },
              timestamp: 0,
            },
            {
              id: 'tool-read-result',
              type: 'tool_result',
              toolUseId: 'read-1',
              content: 'read result content',
              isError: false,
              timestamp: 1,
            },
            ...Array.from({ length: 220 }, (_, index) => ({
              id: `assistant-${index}`,
              type: 'assistant_text' as const,
              content: `assistant transcript line ${index}`,
              timestamp: index + 2,
            })),
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scrollArea = container.querySelector('.chat-scroll-area') as HTMLElement
    Object.defineProperty(scrollArea, 'clientHeight', { configurable: true, value: 500 })
    Object.defineProperty(scrollArea, 'scrollHeight', { configurable: true, value: 222 * 112 })
    await waitForProgrammaticScrollReset()

    expect(screen.queryByText('Read')).toBeNull()
    expect(screen.getByText('assistant transcript line 219')).toBeTruthy()

    scrollArea.scrollTop = 0
    await act(async () => {
      fireEvent.scroll(scrollArea)
    })

    expect(screen.getByText('Read')).toBeTruthy()
    expect(screen.queryByText('assistant transcript line 219')).toBeNull()
    expect(container.querySelector('[data-virtual-message-item]')).not.toBeNull()
  })

  it('splits large virtualization spacers into content-visibility chunks', async () => {
    const messages: UIMessage[] = Array.from({ length: 240 }, (_, index) => ({
      id: `assistant-${index}`,
      type: 'assistant_text',
      content: `assistant transcript line ${index}`,
      timestamp: index,
    }))
    useChatStore.setState({
      sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) },
    })

    // Derived from the estimator rather than a literal, so "the middle" keeps
    // meaning the middle when item heights change. A hardcoded scrollTop silently
    // becomes "past the end" the moment the transcript gets denser.
    const estimatedContentHeight = buildRenderModel(messages).renderItems
      .reduce((total, item) => total + estimateRenderItemHeight(item), 0)

    const { container } = render(<MessageList />)
    const scrollArea = container.querySelector('.chat-scroll-area') as HTMLElement
    Object.defineProperty(scrollArea, 'clientHeight', { configurable: true, value: 500 })
    Object.defineProperty(scrollArea, 'scrollHeight', { configurable: true, value: estimatedContentHeight })
    await waitForProgrammaticScrollReset()

    // Scroll to middle so both top and bottom spacers are present
    scrollArea.scrollTop = Math.round(estimatedContentHeight / 2)
    await act(async () => {
      fireEvent.scroll(scrollArea)
    })

    const topChunks = container.querySelectorAll('[data-virtual-spacer-chunk="top"]')
    const bottomChunks = container.querySelectorAll('[data-virtual-spacer-chunk="bottom"]')
    expect(topChunks.length).toBeGreaterThan(1)
    expect(bottomChunks.length).toBeGreaterThan(1)

    const firstTopChunk = topChunks[0] as HTMLElement
    expect(firstTopChunk.style.contentVisibility).toBe('auto')
    expect(firstTopChunk.style.containIntrinsicSize).toMatch(/^0 \d+px$/)

    // At native 80% zoom, each chunk's layout rounding accumulates. The outer
    // box must own the requested total, or switching a virtual boundary can
    // change scrollHeight by ~20px and trigger another native scroll event.
    for (const position of ['top', 'bottom']) {
      const spacer = container.querySelector<HTMLElement>(`[data-virtual-spacer="${position}"]`)!
      const requestedHeight = Array.from(spacer.children).reduce(
        (total, chunk) => total + Number.parseFloat((chunk as HTMLElement).style.height),
        0,
      )
      expect(Number.parseFloat(spacer.style.height)).toBeCloseTo(requestedHeight, 6)
      expect(spacer.classList.contains('overflow-hidden')).toBe(true)
    }

    // Items inside the active window must NOT carry content-visibility (this
    // is the regression guard that previous content-visibility rollout hit).
    const visibleItems = container.querySelectorAll('[data-virtual-message-item]')
    for (const item of visibleItems) {
      expect((item as HTMLElement).style.contentVisibility).toBe('')
    }
  })

  it('renders sub-agent tool calls inline beneath the parent agent tool call', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-agent',
              type: 'tool_use',
              toolName: 'Agent',
              toolUseId: 'agent-1',
              input: { description: 'Inspect src/components' },
              timestamp: 1,
            },
            {
              id: 'tool-read',
              type: 'tool_use',
              toolName: 'Read',
              toolUseId: 'read-1',
              input: { file_path: '/tmp/example.ts' },
              timestamp: 2,
              parentToolUseId: 'agent-1',
            },
            {
              id: 'result-read',
              type: 'tool_result',
              toolUseId: 'read-1',
              content: 'const answer = 42',
              isError: false,
              timestamp: 3,
              parentToolUseId: 'agent-1',
            },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)

    expect(screen.getAllByText('Running').length).toBeGreaterThan(0)
    expect(screen.queryByText(/Read .*example\.ts.*done/i)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    expect(screen.getByText(/Read .*example\.ts.*done/i)).toBeTruthy()

    const agentRow = container.querySelector('[data-agent-call-layout="row"]')
    expect(agentRow).toBeTruthy()
    expect(agentRow?.className).not.toMatch(/\b(?:border|rounded)-/)

    fireEvent.click(screen.getByRole('button', { name: 'Expand agent' }))
    const nestedToolRow = container.querySelector('[data-tool-call-chrome="row"]')
    expect(nestedToolRow).toBeTruthy()
    expect(nestedToolRow?.textContent).toContain('Read')
    expect(container.textContent).toContain('Agent')
  })

  it('keeps parallel agent rows running while the shared chat state crosses tool boundaries', async () => {
    const agentMessages: Array<Extract<UIMessage, { type: 'tool_use' }>> = Array.from({ length: 4 }, (_, index) => ({
      id: `tool-agent-${index}`,
      type: 'tool_use',
      toolName: 'Agent',
      toolUseId: `agent-${index}`,
      input: { description: `Review area ${index}` },
      timestamp: index + 1,
    }))
    const backgroundAgentTasks = Object.fromEntries(
      agentMessages.map((message, index) => {
        return [
          `task-${index}`,
          {
            taskId: `task-${index}`,
            toolUseId: message.toolUseId,
            status: 'running' as const,
            taskType: 'local_agent',
            description: `Review area ${index}`,
            startedAt: index + 1,
            updatedAt: index + 1,
          },
        ]
      }),
    )
    const setChatState = (chatState: PerSessionState['chatState']) => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            chatState,
            messages: agentMessages,
            backgroundAgentTasks,
          }),
        },
      })
    }

    setChatState('thinking')
    const { container } = render(<MessageList />)
    fireEvent.click(screen.getByRole('button', { name: /dispatched 4 agents/i }))

    // One pill for the group; each row carries its state on its avatar.
    const runningRows = () => container.querySelectorAll('[data-agent-call-layout="row"][data-agent-status="running"]')
    expect(screen.queryByText('Starting')).toBeNull()
    expect(screen.getAllByText('Running')).toHaveLength(1)
    expect(runningRows()).toHaveLength(4)

    act(() => setChatState('tool_executing'))
    await waitFor(() => {
      expect(screen.queryByText('Starting')).toBeNull()
      expect(screen.getAllByText('Running')).toHaveLength(1)
      expect(runningRows()).toHaveLength(4)
    })

    act(() => setChatState('thinking'))
    await waitFor(() => {
      expect(screen.queryByText('Starting')).toBeNull()
      expect(screen.getAllByText('Running')).toHaveLength(1)
      expect(runningRows()).toHaveLength(4)
    })
  })

  it('shows a dedicated compacting status indicator', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'compacting',
          statusVerb: 'Compacting conversation',
        }),
      },
    })

    render(<MessageList />)

    const divider = screen.getByTestId('compact-status-divider')
    expect(within(divider).getByText('Compacting context')).toBeTruthy()
    expect(screen.queryByText('Compacting context...')).toBeNull()
    // No divider message yet means no known start time, so no fake 0:00 timer.
    expect(within(divider).queryByTestId('compact-progress')).toBeNull()
  })

  it('ticks compaction elapsed time and shows the generated summary size', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-10T08:00:00Z'))
    const startedAt = Date.now() - 65_000
    const compactingDivider = (outputChars?: number): UIMessage => ({
      id: 'compacting-1',
      type: 'compact_summary',
      title: 'Context compacted',
      phase: 'compacting',
      ...(outputChars !== undefined ? { outputChars } : {}),
      timestamp: startedAt,
    })
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'compacting',
          statusVerb: 'Compacting conversation',
          messages: [compactingDivider()],
        }),
      },
    })

    render(<MessageList />)

    const progress = () => within(screen.getByTestId('compact-status-divider')).getByTestId('compact-progress')
    expect(screen.getAllByTestId('compact-status-divider')).toHaveLength(1)
    expect(within(screen.getByTestId('compact-status-divider')).getByText('Compacting context')).toBeTruthy()
    expect(progress().textContent).toBe(' · 1:05')

    act(() => { vi.advanceTimersByTime(2_000) })
    expect(progress().textContent).toBe(' · 1:07')

    act(() => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            chatState: 'compacting',
            statusVerb: 'Compacting conversation',
            messages: [compactingDivider(3_240)],
          }),
        },
      })
    })
    expect(progress().textContent).toBe(' · 1:07 · 3.2k chars generated')

    act(() => { vi.advanceTimersByTime(60_000) })
    expect(progress().textContent).toBe(' · 2:07 · 3.2k chars generated')

    act(() => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            chatState: 'thinking',
            messages: [{ ...compactingDivider(3_240), phase: 'complete' } as UIMessage],
          }),
        },
      })
    })
    expect(within(screen.getByTestId('compact-status-divider')).queryByTestId('compact-progress')).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps live generation metrics visible while the assistant streams text', () => {
    const now = Date.now()
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({
      chatState: 'streaming', streamingText: 'Active reply', streamingResponseChars: 80,
      liveGeneration: { startedAt: now - 2400, firstAt: now - 2000, initialChars: 0 },
    }) } })
    render(<MessageList />)
    expect(screen.getByTestId('live-ttft').textContent).toContain('400ms')
    expect(screen.getByTestId('live-speed').textContent).toContain('tok/s')
    act(() => useChatStore.getState().handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' }))
    expect(screen.queryByTestId('live-speed')).toBeNull()
  })

  it('shows API retry metadata in the active turn indicator', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'thinking',
          apiRetry: {
            attempt: 2,
            maxRetries: 10,
            retryDelayMs: 3000,
            errorStatus: 503,
            errorType: 'server_error',
            receivedAt: Date.now(),
          },
        }),
      },
    })

    render(<MessageList />)

    expect(screen.getByTestId('api-retry-indicator')).toBeTruthy()
    expect(screen.getByText('Request failed, retrying')).toBeTruthy()
    expect(screen.getByText('retry 2/10')).toBeTruthy()
    expect(screen.getByText('HTTP 503')).toBeTruthy()
    expect(screen.getByText(/waiting \d+s/)).toBeTruthy()
  })

  it('shows a thinking placeholder as soon as first-turn preparation begins', () => {
    render(<MessageList />)

    act(() => {
      useChatStore.getState().setPreparingTurn(ACTIVE_TAB, true)
    })

    const status = screen.getByTestId('turn-status-indicator')
    expect(status.getAttribute('role')).toBe('status')
    expect(status.textContent).toContain('Thinking')
  })

  it('shows the non-streaming fallback notice in the active turn indicator', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'thinking',
          streamingFallback: {
            cause: 'watchdog',
            receivedAt: Date.now(),
          },
        }),
      },
    })

    render(<MessageList />)

    expect(screen.getByTestId('streaming-fallback-indicator')).toBeTruthy()
    expect(screen.getByText(/switched to non-streaming mode/)).toBeTruthy()
  })

  it('renders compact completion as an expandable timeline divider', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'compact-1',
              type: 'compact_summary',
              title: 'Context compacted',
              trigger: 'auto',
              preTokens: 123000,
              summary: 'Built the invoice import flow and verified retry behavior.',
              timestamp: 1,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    const divider = screen.getByTestId('compact-status-divider')
    expect(within(divider).getByText('Context automatically compacted')).toBeTruthy()
    expect(divider.textContent).not.toContain('123k tokens before compact')
    expect(divider.textContent).not.toContain('Built the invoice import flow')

    fireEvent.click(within(divider).getByRole('button'))

    expect(divider.textContent).toContain('auto')
    expect(divider.textContent).toContain('123k tokens before compact')
    expect(divider.textContent).toContain('Built the invoice import flow and verified retry behavior.')
  })

  it('keeps mixed tool groups active while a nested child tool call is unresolved', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'idle',
          messages: [
            {
              id: 'tool-task-update',
              type: 'tool_use',
              toolName: 'TaskUpdate',
              toolUseId: 'task-update-1',
              input: { tasks: [{ id: '4', status: 'in_progress', content: 'Run page integration' }] },
              timestamp: 1,
            },
            {
              id: 'tool-bash',
              type: 'tool_use',
              toolName: 'Bash',
              toolUseId: 'bash-1',
              input: { command: 'bun run dev' },
              timestamp: 2,
            },
            {
              id: 'result-task-update',
              type: 'tool_result',
              toolUseId: 'task-update-1',
              content: 'updated',
              isError: false,
              timestamp: 3,
            },
            {
              id: 'result-bash',
              type: 'tool_result',
              toolUseId: 'bash-1',
              content: 'started',
              isError: false,
              timestamp: 4,
            },
            {
              id: 'tool-local-bash',
              type: 'tool_use',
              toolName: 'local_bash',
              toolUseId: 'local-bash-1',
              input: { description: 'Run page integration checks' },
              timestamp: 5,
              parentToolUseId: 'task-update-1',
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    // Settled, so it opens as a summary; the nested call is part of the run's
    // trajectory once opened, not a detail buried a further click down.
    const group = screen.getByTestId('activity-group')
    fireEvent.click(group.querySelector('[data-chat-disclosure="true"]')!)
    expect(within(group).getByText('local_bash')).toBeTruthy()
    expect(within(group).getByText('bun run dev')).toBeTruthy()
    // Icon ligature names must never leak into the row text.
    expect(group.textContent).not.toContain('check_circle')
  })

  it('does not render blank assistant bubbles for whitespace-only text', () => {
    const messages: UIMessage[] = [
      {
        id: 'assistant-empty',
        type: 'assistant_text',
        content: '\n\n  ',
        timestamp: 1,
      },
      {
        id: 'tool-bash',
        type: 'tool_use',
        toolName: 'Bash',
        toolUseId: 'bash-1',
        input: { command: 'pwd' },
        timestamp: 2,
      },
    ]

    const { renderItems } = buildRenderModel(messages)
    expect(renderItems).toHaveLength(1)
    expect(renderItems[0]).toMatchObject({ kind: 'tool_group' })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages,
          streamingText: '\n  ',
        }),
      },
    })

    const { container } = render(<MessageList />)
    expect(container.querySelectorAll('[data-message-shell="assistant"]')).toHaveLength(0)
  })

  it('renders stopped tool calls as terminal instead of still generating content', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'idle',
          messages: [
            {
              id: 'tool-write',
              type: 'tool_use',
              toolName: 'Write',
              toolUseId: 'write-1',
              input: { file_path: '/tmp/story.md' },
              timestamp: 1,
              isPending: false,
              status: 'stopped',
            } as UIMessage,
          ],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.getByText('Stopped')).toBeTruthy()
    expect(screen.queryByText('Generating content')).toBeNull()
  })

  it.each(['desktop', 'local', 'paired'])('shows saved memory events and links only to accessible settings on %s', mode => {
    if (mode !== 'desktop') {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      if (mode === 'local') workspace.projectRoot = '/app/project'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    }
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'memory-1',
              type: 'memory_event',
              event: 'saved',
              files: [
                { path: '/Users/test/.claude/projects/example/memory/preferences.md', action: 'saved' },
              ],
              timestamp: 1,
            },
          ],
        }),
      },
    })

    render(<MessageList sessionId={ACTIVE_TAB} />)

    expect(screen.getByText('Saved 1 memory file(s)')).toBeTruthy()
    expect(screen.getByText('preferences.md')).toBeTruthy()

    if (mode === 'paired') {
      expect(screen.queryByText('Open Memory')).toBeNull()
      return
    }
    const openButton = screen.getByText('Open Memory').closest('button')
    expect(openButton).toBeTruthy()
    fireEvent.click(openButton!)

    expect(useUIStore.getState().pendingSettingsTab).toBe('memory')
    expect(useUIStore.getState().pendingMemoryPath).toBe('/Users/test/.claude/projects/example/memory/preferences.md')
    expect(useTabStore.getState().activeTabId).toBe('__settings__')
  })

  it('promotes memory file writes from tool calls into a dedicated memory card', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-write-memory',
              type: 'tool_use',
              toolName: 'Write',
              toolUseId: 'write-memory',
              input: {
                file_path: '/Users/test/.claude/projects/example/memory/preferences.md',
                content: '# Preferences\n',
              },
              timestamp: 1,
            },
            {
              id: 'result-write-memory',
              type: 'tool_result',
              toolUseId: 'write-memory',
              content: 'File written successfully',
              isError: false,
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList sessionId={ACTIVE_TAB} />)

    expect(screen.getByText('Saved 1 memory item(s)')).toBeTruthy()
    expect(screen.queryByText('preferences.md')).toBeNull()
    expect(screen.queryByText('Tool details')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Saved 1 memory item/i }))

    expect(screen.getByText('preferences.md')).toBeTruthy()
    expect(screen.getByText('Tool details')).toBeTruthy()
    const memoryCardClassName = screen.getByTestId('memory-tool-activity-card').className
    expect(memoryCardClassName).toContain('border-[var(--color-memory-border)]')
    expect(memoryCardClassName).toContain('bg-[var(--color-memory-surface)]')
  })

  it('promotes memory file reads into collapsible memory references', () => {
    const memoryDir = setupMemoryProject()
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-read-memory-1',
              type: 'tool_use',
              toolName: 'Read',
              toolUseId: 'read-memory-1',
              input: { file_path: `${memoryDir}/MEMORY.md` },
              timestamp: 1,
            },
            {
              id: 'result-read-memory-1',
              type: 'tool_result',
              toolUseId: 'read-memory-1',
              content: '1 # Project Memory\n2\n3 billing ledger rules',
              isError: false,
              timestamp: 2,
            },
            {
              id: 'tool-read-memory-2',
              type: 'tool_use',
              toolName: 'Read',
              toolUseId: 'read-memory-2',
              input: { file_path: `${memoryDir}/workflow.md` },
              timestamp: 3,
            },
            {
              id: 'result-read-memory-2',
              type: 'tool_result',
              toolUseId: 'read-memory-2',
              content: 'Workflow notes',
              isError: false,
              timestamp: 4,
            },
          ],
        }),
      },
    })

    render(<MessageList sessionId={ACTIVE_TAB} />)

    expect(screen.getByText('2 memory reference(s)')).toBeTruthy()
    fireEvent.click(screen.getByText('2 memory reference(s)'))
    expect(screen.getByText('MEMORY.md')).toBeTruthy()
    expect(screen.getByText('workflow.md')).toBeTruthy()
    expect(screen.getByText('Workflow notes')).toBeVisible()
  })

  it('keeps an ordinary document separate from a failed managed memory read', () => {
    const memoryDir = setupMemoryProject()
    const messages: UIMessage[] = [
      { id: 'doc', type: 'tool_use', toolUseId: 'doc', toolName: 'Read', input: { file_path: '/repo/memory/note.md' }, timestamp: 1 },
      { id: 'managed', type: 'tool_use', toolUseId: 'managed', toolName: 'Read', input: { file_path: `${memoryDir}/workflow.md` }, timestamp: 2 },
      { id: 'doc-result', type: 'tool_result', toolUseId: 'doc', content: 'Project document', isError: false, timestamp: 3 },
      { id: 'failed-result', type: 'tool_result', toolUseId: 'managed', content: 'File unavailable', isError: true, timestamp: 4 },
    ]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } })
    const { container } = render(<MessageList sessionId={ACTIVE_TAB} />)
    const card = screen.getByTestId('memory-tool-activity-card')
    expect(card).not.toHaveTextContent(/memory reference/i)
    fireEvent.click(within(card).getByRole('button', { name: /Memory files.*1 failed/ }))
    expect(card).not.toHaveTextContent('note.md')
    expect(container.querySelector('[data-tool-use-id="doc"]')).toHaveAttribute('data-tool-status', 'done')
    fireEvent.click(within(card).getByRole('button', { name: 'Tool details' }))
    expect(card.querySelector('[data-tool-use-id="managed"]')).toHaveAttribute('data-tool-status', 'error')
    expect(card.querySelector('[data-tool-use-id="doc"]')).toBeNull()
  })

  it('keeps non-memory tools visible when a tool group also touches memory files', () => {
    const memoryDir = setupMemoryProject()
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-read-memory',
              type: 'tool_use',
              toolName: 'Read',
              toolUseId: 'read-memory',
              input: { file_path: `${memoryDir}/MEMORY.md` },
              timestamp: 1,
            },
            {
              id: 'result-read-memory',
              type: 'tool_result',
              toolUseId: 'read-memory',
              content: 'Project notes',
              isError: false,
              timestamp: 2,
            },
            {
              id: 'tool-bash',
              type: 'tool_use',
              toolName: 'Bash',
              toolUseId: 'bash-1',
              input: { command: 'bun test' },
              timestamp: 3,
            },
            {
              id: 'result-bash',
              type: 'tool_result',
              toolUseId: 'bash-1',
              content: 'ok',
              isError: false,
              timestamp: 4,
            },
          ],
        }),
      },
    })

    render(<MessageList sessionId={ACTIVE_TAB} />)

    expect(screen.getByText('1 memory reference(s)')).toBeTruthy()
    // Led by its verb; the raw tool name is the row's tooltip.
    expect(screen.getByText('Run')).toBeTruthy()
    expect(screen.getByText('bun test')).toBeTruthy()
  })

  it('keeps thinking inside the surrounding activity run instead of splitting it', () => {
    const messages: UIMessage[] = [
      {
        id: 'tool-read',
        type: 'tool_use',
        toolName: 'Read',
        toolUseId: 'read-1',
        input: { file_path: '/tmp/example.ts' },
        timestamp: 1,
      },
      { id: 'think-1', type: 'thinking', content: 'The delay is unconditional here.', timestamp: 2 },
      {
        id: 'tool-bash',
        type: 'tool_use',
        toolName: 'Bash',
        toolUseId: 'bash-1',
        input: { command: 'bun test' },
        timestamp: 3,
      },
    ]

    const { renderItems } = buildRenderModel(messages)

    expect(renderItems).toHaveLength(1)
    const group = renderItems[0]
    expect(group?.kind).toBe('tool_group')
    if (group?.kind !== 'tool_group') throw new Error('expected a tool group')
    expect(group.steps.map((step) => step.kind === 'tool' ? step.toolCall.toolUseId : step.message.id)).toEqual([
      'read-1',
      'think-1',
      'bash-1',
    ])
    // The tools-only projection stays intact for the agent/image/memory paths.
    expect(group.toolCalls.map((toolCall) => toolCall.toolUseId)).toEqual(['read-1', 'bash-1'])
  })

  it('keeps post-tool feedback through text start until the next visible delta', () => {
    vi.useFakeTimers()
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const store = useChatStore.getState()
    act(() => {
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_start', blockType: 'tool_use', toolName: 'Bash', toolUseId: 'gap',
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_use_complete', toolName: 'Bash', toolUseId: 'gap', input: { command: 'pwd' },
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_result', toolUseId: 'gap', content: '/tmp', isError: false,
      })
    })
    expect(screen.getByTestId('turn-status-indicator').getAttribute('role')).toBe('status')

    act(() => {
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_start', blockType: 'text' })
    })
    expect(screen.queryAllByTestId('turn-status-indicator')).toHaveLength(1)
    expect(screen.getByTestId('activity-group').querySelector('[data-tool-status="done"]')).toBeTruthy()

    act(() => {
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_delta', text: 'Directory confirmed' })
      vi.advanceTimersByTime(60)
    })
    expect(screen.getByText('Directory confirmed')).toBeTruthy()
    expect(screen.getByTestId('live-ttft')).toBeTruthy()
    act(() => {
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
    })
    expect(screen.queryByTestId('turn-status-indicator')).toBeNull()
  })

  it('keeps a completed tool group visibly live while post-tool thinking streams', () => {
    render(<MessageList sessionId={ACTIVE_TAB} />)

    const store = useChatStore.getState()
    act(() => {
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_start',
        blockType: 'tool_use',
        toolName: 'Bash',
        toolUseId: 'bash-live-1',
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_use_complete',
        toolName: 'Bash',
        toolUseId: 'bash-live-1',
        input: { command: 'git status --short' },
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_result',
        toolUseId: 'bash-live-1',
        content: '',
        isError: false,
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'thinking',
        text: 'Now inspect the remaining UI paths.',
      })
    })

    const group = screen.getByTestId('activity-group')
    expect(group.getAttribute('data-running')).toBe('true')
    // The tool finished but the run has not: feedback has to stay somewhere the
    // reader can see (#d3ba73af3, which restored it after an earlier collapse
    // dropped it). It now sits on the step that is actually still going — the
    // streaming thinking row — rather than on a summary header above them all.
    expect(group.querySelector('.thinking-dots')).not.toBeNull()

    act(() => {
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
    })

    expect(group.getAttribute('data-running')).toBe('false')
    expect(group.querySelector('.thinking-dots')).toBeNull()
  })

  it('keeps an expanded tool group mounted when older and newer pages extend it', () => {
    const tool = (index: number): UIMessage => ({
      id: `group-page-${index}`, type: 'tool_use', toolUseId: `group-page-${index}`,
      toolName: 'Read', input: { file_path: `/tmp/file-${index}` }, timestamp: index,
    })
    const messages = [tool(1), tool(2)]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages,  }) } })
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const group = screen.getByTestId('activity-group')
    fireEvent.click(group.querySelector('[data-chat-disclosure]')!)
    expect(group.getAttribute('data-expanded')).toBe('true')
    const row = group.querySelector('[data-chat-anchor-id="group-page-1"]')
    act(() => useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [tool(0), ...messages],  }) } }))
    expect(screen.getByTestId('activity-group')).toBe(group)
    expect(group.getAttribute('data-expanded')).toBe('true')
    expect(group.querySelector('[data-chat-anchor-id="group-page-1"]')).toBe(row)
    act(() => useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [tool(0), ...messages, tool(3)],  }) } }))
    expect(screen.getByTestId('activity-group')).toBe(group)
    expect(group.getAttribute('data-expanded')).toBe('true')
  })

  it('summarizes repeated Edit events for one path as one changed file', () => {
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const store = useChatStore.getState()
    const filePath = '/tmp/agentmates-manual-qa/live-run.json'

    act(() => {
      for (let index = 0; index < 4; index += 1) {
        const toolUseId = `edit-live-run-${index}`
        store.handleServerMessage(ACTIVE_TAB, {
          type: 'content_start',
          blockType: 'tool_use',
          toolName: 'Edit',
          toolUseId,
        })
        store.handleServerMessage(ACTIVE_TAB, {
          type: 'tool_use_complete',
          toolName: 'Edit',
          toolUseId,
          input: {
            file_path: filePath,
            old_string: `before ${index}`,
            new_string: `after ${index}`,
          },
        })
        store.handleServerMessage(ACTIVE_TAB, {
          type: 'tool_result',
          toolUseId,
          content: 'The file was updated successfully.',
          isError: false,
        })
      }
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
    })

    const group = screen.getByTestId('activity-group')
    expect(group.getAttribute('data-expanded')).toBe('false')
    const summary = group.querySelector('[data-chat-disclosure="true"]')
    expect(summary?.textContent).toContain('edited a file')
    expect(summary?.textContent).not.toContain('edited 4 files')
  })

  it('still counts Edit events for different paths as different files', () => {
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const store = useChatStore.getState()

    act(() => {
      for (const [index, filePath] of [
        '/tmp/agentmates-manual-qa/live-run.json',
        '/tmp/agentmates-manual-qa/summary.json',
      ].entries()) {
        const toolUseId = `edit-distinct-${index}`
        store.handleServerMessage(ACTIVE_TAB, {
          type: 'content_start',
          blockType: 'tool_use',
          toolName: 'Edit',
          toolUseId,
        })
        store.handleServerMessage(ACTIVE_TAB, {
          type: 'tool_use_complete',
          toolName: 'Edit',
          toolUseId,
          input: {
            file_path: filePath,
            old_string: `before ${index}`,
            new_string: `after ${index}`,
          },
        })
        store.handleServerMessage(ACTIVE_TAB, {
          type: 'tool_result',
          toolUseId,
          content: 'The file was updated successfully.',
          isError: false,
        })
      }
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
    })

    const summary = screen.getByTestId('activity-group')
      .querySelector('[data-chat-disclosure="true"]')
    expect(summary?.textContent).toContain('edited 2 files')
  })

  it('spaces turns without drawing a rail', () => {
    const { container } = render(<MessageList sessionId={ACTIVE_TAB} />)
    const store = useChatStore.getState()

    act(() => {
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_start',
        blockType: 'tool_use',
        toolName: 'Bash',
        toolUseId: 'bash-rail-1',
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_use_complete',
        toolName: 'Bash',
        toolUseId: 'bash-rail-1',
        input: { command: 'npx xo' },
      })
    })

    // The wrapper survives because it still owns turn spacing and the block
    // formatting context the virtualizer measures against...
    expect(container.querySelectorAll('.chat-turn-rail').length).toBeGreaterThan(0)
    // ...but it draws nothing. Tone separates prose from machinery now, and a
    // line on top of that was a third way of saying what the turn gap and the
    // right-aligned prompt already say.
    expect(container.querySelectorAll('.chat-turn-rail--live')).toHaveLength(0)
  })

  it('draws a lone thinking block the same as one sitting in a run', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            { id: 'user-1', type: 'user_text', content: '看下 issue', timestamp: 1 },
            // Opens the turn with reasoning and then narrates, so this one is
            // flushed as a tool-less run — the case that used to get the bare
            // label with no reasoning shown at all.
            { id: 'think-lone', type: 'thinking', content: '先加载浏览器技能再读 issue。', timestamp: 2 },
            { id: 'reply-1', type: 'assistant_text', content: '我先加载浏览器技能。', timestamp: 3 },
            { id: 'think-in-run', type: 'thinking', content: 'gh issue 失败了,改用 REST API。', timestamp: 4 },
            {
              id: 'tool-1',
              type: 'tool_use',
              toolName: 'Bash',
              toolUseId: 'bash-1',
              input: { command: 'gh api', description: '取 issue 内容' },
              timestamp: 5,
            },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)

    // Open the settled run so both thinking rows are on screen at once.
    fireEvent.click(
      screen.getByTestId('activity-group').querySelector('[data-chat-disclosure="true"]')!,
    )

    // Whether a thought is followed by a tool call is a fact about the run, not
    // about the thought, so it must not change how the thought is drawn — the
    // lone one used to show its label and nothing else.
    expect(screen.getByText('先加载浏览器技能再读 issue。')).toBeTruthy()
    expect(screen.getByText('gh issue 失败了,改用 REST API。')).toBeTruthy()

    const [lone, inRun] = Array.from(
      container.querySelectorAll<HTMLElement>('[data-thinking-row="true"]'),
    )
    expect(lone).toBeTruthy()
    expect(inRun).toBeTruthy()
    expect(lone!.className).toBe(inRun!.className)
  })

  it('leaves a run of pure reasoning as standalone thinking blocks', () => {
    const messages: UIMessage[] = [
      { id: 'think-1', type: 'thinking', content: 'First consider the call sites.', timestamp: 1 },
      { id: 'think-2', type: 'thinking', content: 'Then the retry path.', timestamp: 2 },
    ]

    const { renderItems } = buildRenderModel(messages)

    expect(renderItems.map((item) => item.kind === 'message' ? item.message.id : item.id)).toEqual([
      'think-1',
      'think-2',
    ])
  })

  it('keeps thinking out of an agent dispatch group', () => {
    const messages: UIMessage[] = [
      { id: 'think-1', type: 'thinking', content: 'Split the review by subsystem.', timestamp: 1 },
      {
        id: 'tool-agent',
        type: 'tool_use',
        toolName: 'Agent',
        toolUseId: 'agent-1',
        input: { description: 'Review desktop impact' },
        timestamp: 2,
      },
    ]

    const { renderItems } = buildRenderModel(messages)

    expect(renderItems.map((item) => item.kind === 'message' ? `message:${item.message.id}` : `group:${item.id}`)).toEqual([
      'message:think-1',
      'group:group-tool-agent',
    ])
  })

  it('ends an activity run at the assistant reply that narrates it', () => {
    const messages: UIMessage[] = [
      { id: 'think-1', type: 'thinking', content: 'Check the handler first.', timestamp: 1 },
      {
        id: 'tool-read',
        type: 'tool_use',
        toolName: 'Read',
        toolUseId: 'read-1',
        input: { file_path: '/tmp/example.ts' },
        timestamp: 2,
      },
      { id: 'assistant-1', type: 'assistant_text', content: 'Found the unconditional delay.', timestamp: 3 },
      {
        id: 'tool-bash',
        type: 'tool_use',
        toolName: 'Bash',
        toolUseId: 'bash-1',
        input: { command: 'bun test' },
        timestamp: 4,
      },
    ]

    const { renderItems } = buildRenderModel(messages)

    expect(renderItems.map((item) => item.kind === 'message' ? `message:${item.message.id}` : `group:${item.id}`)).toEqual([
      'group:group-tool-read',
      'message:assistant-1',
      'group:group-tool-bash',
    ])
  })

  it('keeps root tool runs split when nested child tool calls appear between them', () => {
    const messages: UIMessage[] = [
      {
        id: 'tool-agent',
        type: 'tool_use',
        toolName: 'Agent',
        toolUseId: 'agent-1',
        input: { description: 'Inspect src/components' },
        timestamp: 1,
      },
      {
        id: 'tool-read',
        type: 'tool_use',
        toolName: 'Read',
        toolUseId: 'read-1',
        input: { file_path: '/tmp/example.ts' },
        timestamp: 2,
        parentToolUseId: 'agent-1',
      },
      {
        id: 'result-read',
        type: 'tool_result',
        toolUseId: 'read-1',
        content: 'const answer = 42',
        isError: false,
        timestamp: 3,
        parentToolUseId: 'agent-1',
      },
      {
        id: 'tool-write',
        type: 'tool_use',
        toolName: 'Write',
        toolUseId: 'write-1',
        input: { file_path: '/tmp/out.ts', content: 'export const value = 1' },
        timestamp: 4,
      },
    ]

    const { renderItems } = buildRenderModel(messages)
    const toolGroups = renderItems.filter((item) => item.kind === 'tool_group')

    expect(toolGroups).toHaveLength(2)
    expect(toolGroups.map((item) => item.toolCalls[0]?.toolUseId)).toEqual(['agent-1', 'write-1'])
  })

  it('keeps task-management tools from downgrading dispatched agents into a mixed tool tree', () => {
    const messages: UIMessage[] = [
      {
        id: 'tool-task-create',
        type: 'tool_use',
        toolName: 'TaskCreate',
        toolUseId: 'task-create-1',
        input: { subject: 'Review recent changes' },
        timestamp: 1,
      },
      {
        id: 'tool-task-update',
        type: 'tool_use',
        toolName: 'TaskUpdate',
        toolUseId: 'task-update-1',
        input: { id: '1', status: 'in_progress' },
        timestamp: 2,
      },
      {
        id: 'tool-agent-a',
        type: 'tool_use',
        toolName: 'Agent',
        toolUseId: 'agent-a',
        input: { description: 'Review desktop impact' },
        timestamp: 3,
      },
      {
        id: 'tool-agent-b',
        type: 'tool_use',
        toolName: 'Agent',
        toolUseId: 'agent-b',
        input: { description: 'Review runtime impact' },
        timestamp: 4,
      },
      {
        id: 'tool-agent-child-bash',
        type: 'tool_use',
        toolName: 'Bash',
        toolUseId: 'agent-a-bash',
        input: { command: 'git status --short' },
        timestamp: 5,
        parentToolUseId: 'agent-a',
      },
    ]

    const { renderItems, childToolCallsByParent } = buildRenderModel(messages)
    const toolGroups = renderItems.filter((item) => item.kind === 'tool_group')

    expect(toolGroups).toHaveLength(2)
    expect(toolGroups[0]?.toolCalls.map((toolCall) => toolCall.toolName)).toEqual([
      'TaskCreate',
      'TaskUpdate',
    ])
    expect(toolGroups[1]?.toolCalls.map((toolCall) => toolCall.toolName)).toEqual([
      'Agent',
      'Agent',
    ])
    expect(childToolCallsByParent.get('agent-a')?.map((toolCall) => toolCall.toolUseId)).toEqual([
      'agent-a-bash',
    ])
  })

  it('honors a manual collapse of an agent group while more SubAgents stream in', async () => {
    const initialMessages: UIMessage[] = [
      {
        id: 'tool-agent-a',
        type: 'tool_use',
        toolName: 'Agent',
        toolUseId: 'agent-a',
        input: { description: 'Review renderer' },
        timestamp: 1,
      },
      {
        id: 'result-agent-a',
        type: 'tool_result',
        toolUseId: 'agent-a',
        content: 'Async agent launched successfully.',
        isError: false,
        timestamp: 2,
      },
      {
        id: 'tool-agent-b',
        type: 'tool_use',
        toolName: 'Agent',
        toolUseId: 'agent-b',
        input: { description: 'Review stores' },
        timestamp: 3,
      },
      {
        id: 'result-agent-b',
        type: 'tool_result',
        toolUseId: 'agent-b',
        content: 'Async agent launched successfully.',
        isError: false,
        timestamp: 4,
      },
    ]

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({ messages: initialMessages }),
      },
    })

    render(<MessageList />)

    const agentGroupButton = screen.getByRole('button', { name: /dispatched 2 agents/i })
    expect(screen.queryByText('Review renderer')).toBeNull()
    fireEvent.click(agentGroupButton)
    expect(screen.getByText('Review renderer')).toBeTruthy()
    fireEvent.click(agentGroupButton)
    expect(screen.queryByText('Review renderer')).toBeNull()

    act(() => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            chatState: 'tool_executing',
            messages: [
              ...initialMessages,
              {
                id: 'tool-agent-c',
                type: 'tool_use',
                toolName: 'Agent',
                toolUseId: 'agent-c',
                input: { description: 'Review coverage' },
                timestamp: 5,
              },
            ],
          }),
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /dispatched 3 agents/i })).toBeTruthy()
    })
    expect(screen.queryByText('Review renderer')).toBeNull()
    expect(screen.queryByText('Review coverage')).toBeNull()
  })

  it('keeps a row the reader opened open when nested tool calls arrive', async () => {
    const initialMessages: UIMessage[] = [
      {
        id: 'tool-task-update',
        type: 'tool_use',
        toolName: 'TaskUpdate',
        toolUseId: 'task-update-1',
        input: { id: '1', status: 'in_progress' },
        timestamp: 1,
      },
      {
        id: 'tool-bash',
        type: 'tool_use',
        toolName: 'Bash',
        toolUseId: 'bash-1',
        input: { command: 'git status --short' },
        timestamp: 2,
      },
    ]

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'tool_executing',
          messages: initialMessages,
        }),
      },
    })

    render(<MessageList />)

    // Every step is on screen already; what the reader opts into is one row's
    // detail. That choice is what has to survive the next server update — the
    // regression here was expansion state resetting on every live refresh.
    const group = screen.getByTestId('activity-group')
    expect(group.querySelectorAll('[data-tool-call-details]')).toHaveLength(0)
    fireEvent.click(within(group).getByText('git status --short'))
    expect(group.querySelectorAll('[data-tool-call-details]')).toHaveLength(1)

    act(() => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            chatState: 'tool_executing',
            messages: [
              ...initialMessages,
              {
                id: 'tool-child-read',
                type: 'tool_use',
                toolName: 'Read',
                toolUseId: 'read-1',
                input: { file_path: '/workspace/package.json' },
                timestamp: 3,
                parentToolUseId: 'task-update-1',
              },
            ],
          }),
        },
      })
    })

    // The newly dispatched child shows up...
    await waitFor(() => {
      expect(screen.getByText('package.json')).toBeTruthy()
    })
    // ...and the row the reader opened is still open.
    expect(
      screen.getByTestId('activity-group').querySelectorAll('[data-tool-call-details]'),
    ).toHaveLength(1)
  })

  it('honors a manual collapse of memory activity when regular tools join the group', async () => {
    const initialMessages: UIMessage[] = [
      {
        id: 'tool-memory-write',
        type: 'tool_use',
        toolName: 'Write',
        toolUseId: 'memory-write-1',
        input: {
          file_path: '/Users/test/.codex/memory/project-notes.md',
          content: 'Persisted context',
        },
        timestamp: 1,
      },
      {
        id: 'result-memory-write',
        type: 'tool_result',
        toolUseId: 'memory-write-1',
        content: 'Wrote 1 line to /Users/test/.codex/memory/project-notes.md',
        isError: false,
        timestamp: 2,
      },
    ]

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({ messages: initialMessages }),
      },
    })

    render(<MessageList />)

    expect(screen.getByText('Saved 1 memory item(s)')).toBeTruthy()
    const memoryActivityButton = screen.getByRole('button', { name: /Saved 1 memory item/i })
    expect(screen.queryByText('project-notes.md')).toBeNull()
    fireEvent.click(memoryActivityButton)
    expect(screen.getByText('project-notes.md')).toBeTruthy()
    fireEvent.click(memoryActivityButton)
    expect(screen.queryByText('project-notes.md')).toBeNull()

    act(() => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            chatState: 'tool_executing',
            messages: [
              ...initialMessages,
              {
                id: 'tool-bash',
                type: 'tool_use',
                toolName: 'Bash',
                toolUseId: 'bash-1',
                input: { command: 'bun test memory.test.ts' },
                timestamp: 3,
              },
            ],
          }),
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByText('bun test memory.test.ts')).toBeTruthy()
    })
    expect(screen.queryByText('project-notes.md')).toBeNull()
  })

  it('keeps later nested tool calls under their parent after an interleaved user message', () => {
    const messages: UIMessage[] = [
      {
        id: 'tool-agent',
        type: 'tool_use',
        toolName: 'Agent',
        toolUseId: 'agent-1',
        input: { description: 'Inspect src/components' },
        timestamp: 1,
      },
      {
        id: 'tool-read',
        type: 'tool_use',
        toolName: 'Read',
        toolUseId: 'read-1',
        input: { file_path: '/tmp/example.ts' },
        timestamp: 2,
        parentToolUseId: 'agent-1',
      },
      {
        id: 'user-follow-up',
        type: 'user_text',
        content: '顺便把刚才的问题也处理掉',
        timestamp: 3,
      },
      {
        id: 'tool-write',
        type: 'tool_use',
        toolName: 'Write',
        toolUseId: 'write-1',
        input: { file_path: '/tmp/out.ts', content: 'export const value = 1' },
        timestamp: 4,
        parentToolUseId: 'agent-1',
      },
    ]

    const { renderItems, childToolCallsByParent } = buildRenderModel(messages)
    const renderedKinds = renderItems.map((item) =>
      item.kind === 'tool_group'
        ? `tool:${item.toolCalls[0]?.toolUseId}`
        : item.kind === 'team_card'
          ? `team:${item.id}`
          : `message:${item.message.id}`,
    )

    expect(renderedKinds).toEqual([
      'tool:agent-1',
      'message:user-follow-up',
    ])
    expect(
      (childToolCallsByParent.get('agent-1') ?? []).map((toolCall) => toolCall.toolUseId),
    ).toEqual(['read-1', 'write-1'])
  })

  it.each(['missing', 'later'] as const)('keeps an orphan result verbatim with a %s MCP call and offers no external preview', async order => {
    const text = '  [Resource link: Chart] https://images.example.test/plot.png?sig=fixture%2Bvalue\r\n  原文  '
    const history: MessageEntry[] = [{
      id: 'output', type: 'user', timestamp: '2026-12-01T00:00:00Z',
      content: [{ type: 'tool_result', tool_use_id: 'mcp__shots__take', content: text }],
    }]
    if (order === 'later') history.push({
      id: 'call', type: 'assistant', timestamp: '2026-12-01T00:00:01Z',
      content: [{ type: 'tool_use', id: 'mcp__shots__take', name: 'mcp__shots__take', input: {} }],
    })
    const messages = mapHistoryMessagesToUiMessages(history)
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected request'))
    vi.stubGlobal('fetch', request)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const copy = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
    onTestFinished(() => copy.mockRestore())
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } })
    const { container } = render(<MessageList />)
    expect(screen.queryByRole('button', { name: /images\.example\.test/i })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Tool result/ }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })) })
    expect(copy).toHaveBeenCalledExactlyOnceWith(text)
    expect(screen.queryByRole('button', { name: /images\.example\.test/i })).toBeNull()
    expect(container.querySelector('img[src^="https:"]')).toBeNull()
    expect(request).not.toHaveBeenCalled()
  })

  it('only associates MCP output with a unique call from the same execution', () => {
    const call = { id: 'call', type: 'tool_use', toolName: 'mcp__shots__take', toolUseId: 'shot', input: {}, timestamp: 1 } as const
    const result = { id: 'output', type: 'tool_result', toolUseId: 'shot', content: 'raw output', isError: false, timestamp: 2 } as const
    const other = { ...call, id: 'other', toolName: 'Bash' }
    const valid = buildRenderModel([call, result])
    expect(valid.toolResultMap.get('shot')).toBe(result)
    expect(valid.renderItems).toHaveLength(1)

    const ambiguous: UIMessage[][] = [
      [{ ...call, toolUseId: '' }, { ...result, toolUseId: '' }],
      [{ ...call, parentToolUseId: 'member' }, result],
      [call, { ...result, originalToolUseId: 'different' }],
      [call, other, result],
      [other, call, result],
      [call, result, { ...result, id: 'replayed' }],
    ]
    for (const messages of ambiguous) {
      const { renderItems, toolResultMap } = buildRenderModel(messages)
      expect(toolResultMap.size).toBe(0)
      expect(renderItems.flatMap(item => item.kind === 'message' ? [item.message] : []))
        .toEqual(messages.filter(message => message.type === 'tool_result'))
    }
  })

  it('keeps children and unmatched results visible once when the parent id is reused', () => {
    const parent = {
      id: 'worker-a', type: 'tool_use', toolName: 'Agent', toolUseId: 'agent-1',
      input: {}, timestamp: 1,
    } as const
    const child = {
      id: 'child', type: 'tool_use', toolName: 'Read', toolUseId: 'read',
      input: { file_path: 'visible.txt' }, parentToolUseId: 'agent-1', timestamp: 3,
    } as const
    const receipt = {
      id: 'output', type: 'tool_result', toolUseId: 'read', content: 'child receipt',
      parentToolUseId: 'agent-1', isError: false, timestamp: 4,
    } as const
    const orphan = { ...receipt, id: 'missing', toolUseId: 'unmatched' }
    const model = buildRenderModel([parent, { ...parent, id: 'worker-b', timestamp: 2 }, child, receipt, orphan])
    expect(model.childToolCallsByParent.has('agent-1')).toBe(false)
    const tools = model.renderItems.flatMap(item => item.kind === 'tool_group' ? item.toolCalls : [])
    expect(tools.filter(tool => tool.id === 'child')).toEqual([child])
    expect(model.toolResultMap.get('read')).toBe(receipt)
    expect(model.renderItems.flatMap(item => item.kind === 'message' ? [item.message] : [])).toEqual([orphan])
  })

  it('does not render parented orphan tool results as root session messages', () => {
    const messages: UIMessage[] = [
      {
        id: 'tool-agent',
        type: 'tool_use',
        toolName: 'Agent',
        toolUseId: 'agent-1',
        input: { description: 'Inspect src/components' },
        timestamp: 1,
      },
      {
        id: 'result-child',
        type: 'tool_result',
        toolUseId: 'grep-1',
        content: 'Found 22 files',
        isError: false,
        timestamp: 2,
        parentToolUseId: 'agent-1',
      },
    ]

    const { renderItems } = buildRenderModel(messages)

    expect(renderItems).toHaveLength(1)
    expect(renderItems[0]).toMatchObject({ kind: 'tool_group' })
  })

  it('shows failed agent status and compact unavailable summary for Explore launch errors', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-agent',
              type: 'tool_use',
              toolName: 'Agent',
              toolUseId: 'agent-1',
              input: { description: '探索整体架构', subagent_type: 'Explore' },
              timestamp: 1,
            },
            {
              id: 'result-agent',
              type: 'tool_result',
              toolUseId: 'agent-1',
              content: `Agent type 'Explore' not found. Available agents: general-purpose`,
              isError: true,
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    expect(screen.getByText('Failed')).toBeTruthy()
    expect(screen.getByText('Explore agent unavailable in this session')).toBeTruthy()
  })

  it('shows completed agent output when no nested tool activity is available', () => {
    const longResult = '探索完成。让我将结果整合写入计划文件。第二段补充内容用于验证 dialog 展示的是完整结果而不是截断摘要。'

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-agent',
              type: 'tool_use',
              toolName: 'Agent',
              toolUseId: 'agent-1',
              input: { description: '探索整体架构' },
              timestamp: 1,
            },
            {
              id: 'result-agent',
              type: 'tool_result',
              toolUseId: 'agent-1',
              content: {
                status: 'completed',
                content: [
                  { type: 'text', text: longResult },
                  {
                    type: 'text',
                    text: "agentId: a0c0c732f61442dc1 (use SendMessage with to: 'a0c0c732f61442dc1' to continue this agent)\n<usage>total_tokens: 17195\ntool_uses: 2\nduration_ms: 41368</usage>",
                  },
                ],
              },
              isError: false,
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    expect(screen.getByText('Done')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'View result' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'View result' }))

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText(/第二段补充内容用于验证 dialog 展示的是完整结果而不是截断摘要。/)).toBeTruthy()
    expect(within(dialog).queryByText(/agentId:/)).toBeNull()
    expect(within(dialog).queryByText(/total_tokens/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Close dialog' })).toBeTruthy()
  })

  it('opens the SubAgent run tab from an agent tool card', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-agent',
              type: 'tool_use',
              toolName: 'Agent',
              toolUseId: 'agent-1',
              input: { description: 'Inspect src/components' },
              timestamp: 1,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Open run Inspect src/components' }))

    const expectedTabId = '__subagent__active-tab__agent-1'
    expect(useTabStore.getState().activeTabId).toBe(expectedTabId)
    expect(useTabStore.getState().tabs.find((tab) => tab.sessionId === expectedTabId)).toMatchObject({
      title: 'Inspect src/components',
      type: 'subagent',
      sourceSessionId: ACTIVE_TAB,
      subagentToolUseId: 'agent-1',
    })
  })

  it('keeps async launched agents in running state until a terminal notification arrives', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-agent',
              type: 'tool_use',
              toolName: 'Agent',
              toolUseId: 'agent-1',
              input: { description: '修复临时文件泄漏' },
              timestamp: 1,
            },
            {
              id: 'result-agent',
              type: 'tool_result',
              toolUseId: 'agent-1',
              content:
                "Async agent launched successfully.\nagentId: a29934b04b20ed564 (internal ID - do not mention to user. Use SendMessage with to: 'a29934b04b20ed564' to continue this agent.)\nThe agent is working in the background. You will be notified automatically when it completes.",
              isError: false,
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.getAllByText('Running').length).toBeGreaterThan(0)
    expect(screen.queryByText('Done')).toBeNull()
    expect(screen.queryByRole('button', { name: 'View result' })).toBeNull()
  })

  it('shows completed background agent result from the terminal task notification', () => {
    const resultText = '后台 agent 已经完成：定位到 parentToolUseId 丢失并补齐了 live 事件链。'

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-agent',
              type: 'tool_use',
              toolName: 'Agent',
              toolUseId: 'agent-1',
              input: { description: '排查 subagent UI' },
              timestamp: 1,
            },
            {
              id: 'result-agent',
              type: 'tool_result',
              toolUseId: 'agent-1',
              content:
                "Async agent launched successfully.\nagentId: a29934b04b20ed564 (internal ID - do not mention to user. Use SendMessage with to: 'a29934b04b20ed564' to continue this agent.)\nThe agent is working in the background. You will be notified automatically when it completes.",
              isError: false,
              timestamp: 2,
            },
          ],
          agentTaskNotifications: {
            'agent-1': {
              taskId: 'agent-task-1',
              toolUseId: 'agent-1',
              status: 'completed',
              summary: 'Agent "排查 subagent UI" completed',
              result: resultText,
            },
          },
        }),
      },
    })

    render(<MessageList />)

    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    expect(screen.getByText('Done')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'View result' }))

    expect(within(screen.getByRole('dialog')).getByText(resultText)).toBeTruthy()
  })

  it('prefers the terminal task report over structured agent tool result JSON', () => {
    const markdownReport = '## 审查安全风险\n\n- 最终报告应该按 Markdown 展示。'

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-agent',
              type: 'tool_use',
              toolName: 'Agent',
              toolUseId: 'agent-1',
              input: { description: '查看安全报告' },
              timestamp: 1,
            },
            {
              id: 'result-agent',
              type: 'tool_result',
              toolUseId: 'agent-1',
              content: {
                results: [
                  {
                    file: 'git:v0.2.6..v0.2.7',
                    line: 0,
                    snippet: 'raw structured JSON should not be shown',
                    context: '结构化检索结果不是给用户看的最终报告。',
                  },
                ],
              },
              isError: false,
              timestamp: 2,
            },
          ],
          agentTaskNotifications: {
            'agent-1': {
              taskId: 'agent-task-1',
              toolUseId: 'agent-1',
              status: 'completed',
              summary: 'Agent "审查安全风险" completed',
              result: markdownReport,
            },
          },
        }),
      },
    })

    render(<MessageList />)

    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    expect(screen.getByText(/最终报告应该按 Markdown 展示。/)).toBeTruthy()
    expect(screen.queryByText(/raw structured JSON should not be shown/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'View result' }))

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: '审查安全风险' })).toBeTruthy()
    expect(within(dialog).getByText('最终报告应该按 Markdown 展示。')).toBeTruthy()
    expect(within(dialog).queryByText(/raw structured JSON should not be shown/)).toBeNull()
  })

  it('formats structured agent fallback results as readable markdown', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-agent',
              type: 'tool_use',
              toolName: 'Agent',
              toolUseId: 'agent-1',
              input: { description: '审查安全风险' },
              timestamp: 1,
            },
            {
              id: 'result-agent',
              type: 'tool_result',
              toolUseId: 'agent-1',
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    results: [
                      {
                        file: 'git:v0.2.6..v0.2.7',
                        line: 0,
                        snippet: 'v0.2.7 tag = a4c92ec7',
                        context: '版本范围判断：release-notes/v0.2.7.md 明确相比 v0.2.6。',
                      },
                      {
                        risk: 'medium',
                        items: [
                          {
                            file: '/tmp/example/src/lib.rs',
                            line: 220,
                            context: '中风险：服务默认监听 0.0.0.0。',
                          },
                        ],
                      },
                    ],
                  }),
                },
              ],
              isError: false,
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    expect(screen.getByText(/git:v0\.2\.6\.\.v0\.2\.7:0/)).toBeTruthy()
    expect(screen.queryByText(/\{"results"/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'View result' }))

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('git:v0.2.6..v0.2.7:0')).toBeTruthy()
    expect(within(dialog).getByText('/tmp/example/src/lib.rs:220')).toBeTruthy()
    expect(within(dialog).getByText(/服务默认监听 0\.0\.0\.0/)).toBeTruthy()
    expect(within(dialog).queryByText(/\{"results"/)).toBeNull()
  })

  it('copies only this turn’s assistant prose through the closing reply across internal activity', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            { id: 'first', type: 'user_text', content: 'earlier question', timestamp: 1 },
            { id: 'previous', type: 'assistant_text', content: 'unrelated reply', timestamp: 2 },
            { id: 'request', type: 'user_text', content: 'new question', timestamp: 3 },
            { id: 'begin', type: 'assistant_text', content: 'First **paragraph**', timestamp: 4 },
            { id: 'inner', type: 'thinking', content: 'private reasoning', timestamp: 5 },
            { id: 'tool', type: 'tool_use', toolName: 'Read', toolUseId: 'call', input: { file_path: 'other' }, timestamp: 6 },
            { id: 'output', type: 'tool_result', toolUseId: 'call', content: 'tool result', isError: false, timestamp: 6 },
            { id: 'end', type: 'assistant_text', content: 'Final paragraph', timestamp: 7 },
          ],
        }),
      },
    })
    render(<MessageList />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Copy reply' }).at(-1)!)
    await waitFor(() => expect(writeText.mock.calls).toEqual([['First **paragraph**\n\nFinal paragraph']]))
  })

  it('copies a single reply when the preceding turn ended with work', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, {
      clipboard: {
        writeText,
      },
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '请帮我探索整体架构',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: '先看 CLI 和服务端入口。',
              timestamp: 2,
            },
            { id: 'prior-work', type: 'thinking', content: 'working', timestamp: 2 },
            { id: 'new-request', type: 'user_text', content: '还有呢？', timestamp: 3 },
            {
              id: 'assistant-2',
              type: 'assistant_text',
              content: '再看 desktop 前后端边界。',
              timestamp: 3,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.getAllByRole('button', { name: 'Copy prompt' })).toHaveLength(2)

    // The interrupted turn has no closing reply.
    const replyCopies = screen.getAllByRole('button', { name: 'Copy reply' })
    expect(replyCopies).toHaveLength(1)

    fireEvent.click(replyCopies[0]!)

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('再看 desktop 前后端边界。')
    })
    // Text from another turn never enters the clipboard.
    expect(writeText).not.toHaveBeenCalledWith(
      '先看 CLI 和服务端入口。\n再看 desktop 前后端边界。'
    )
  })

  it('leaves a mid-turn reply with no action bar to reserve space for', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'thinking',
          messages: [
            { id: 'user-1', type: 'user_text', content: '接着改', timestamp: 1 },
            { id: 'assistant-1', type: 'assistant_text', content: '先看调用点。', timestamp: 2 },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)

    const assistantShell = container.querySelector('[data-message-shell="assistant"]')
    expect(assistantShell).toBeTruthy()
    // Absent, not hidden: a hover-gated bar still reserved its height whether or
    // not anyone hovered, which is the cost this removes.
    expect(assistantShell!.querySelector('[data-message-actions]')).toBeNull()
    // The prompt keeps its own — reworking a question is what the bar is for.
    expect(
      container.querySelector('[data-message-shell="user"] [data-message-actions]'),
    ).not.toBeNull()
  })

  it('releases pointer focus from message actions after clicking copy', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          // A closed turn: actions live on the reply that ends one.
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '看一下操作条',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: '点完复制后焦点不应该留在按钮上。',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    const copyButton = screen.getByRole('button', { name: 'Copy reply' })
    copyButton.focus()
    expect(document.activeElement).toBe(copyButton)

    fireEvent.pointerUp(copyButton)

    expect(document.activeElement).not.toBe(copyButton)
  })

  it.each(['user', 'assistant'] as const)('discards a %s selection after non-pointer navigation to an identical message', async (role) => {
    const destination = 'selection-destination'
    const content = 'Shared transcript entry with identical message identity.'
    const messages: UIMessage[] = [{ id: 'shared-message', type: role === 'user' ? 'user_text' : 'assistant_text', content, timestamp: 1 }]
    useChatStore.setState({ sessions: {
      [ACTIVE_TAB]: makeSessionState({ messages }),
      [destination]: makeSessionState({ messages }),
    } })
    render(<MessageList />)
    await selectMessageText(screen.getByText(content), 'Shared transcript entry')

    // Notification/keyboard navigation has no outside pointerdown to dismiss
    // the old toolbar. Reusing the message id and content used to retain it.
    act(() => useTabStore.setState({ activeTabId: destination }))
    const retainedAdd = screen.queryByRole('button', { name: 'Add to chat' })
    if (retainedAdd) fireEvent.click(retainedAdd)
    expect(useWorkspaceChatContextStore.getState().referencesBySession[destination] ?? []).toEqual([])
    expect(retainedAdd).toBeNull()
    expect(screen.queryByRole('button', { name: 'Ask in side chat' })).toBeNull()

    // A fresh selection in B is still usable and cannot alter A's draft.
    await selectMessageText(screen.getByText(content), 'identical message identity')
    fireEvent.click(screen.getByRole('button', { name: 'Add to chat' }))
    expect(useWorkspaceChatContextStore.getState().referencesBySession[destination]).toMatchObject([
      { quote: 'identical message identity', sourceRole: role, messageId: 'shared-message' },
    ])
    expect(useWorkspaceChatContextStore.getState().referencesBySession[ACTIVE_TAB] ?? []).toEqual([])
  })

  it('does not open a side chat from a selection retained across sessions', async () => {
    const messages: UIMessage[] = [{ id: 'shared-message', type: 'assistant_text', content: 'Shared side chat selection.', timestamp: 1 }]
    useChatStore.setState({ sessions: {
      [ACTIVE_TAB]: makeSessionState({ messages }),
      destination: makeSessionState({ messages }),
    } })
    render(<MessageList />)
    await selectMessageText(screen.getByText('Shared side chat selection.'), 'side chat selection')
    vi.mocked(openSideChat).mockClear()
    act(() => useTabStore.setState({ activeTabId: 'destination' }))
    const retainedAction = screen.queryByRole('button', { name: 'Ask in side chat' })
    if (retainedAction) fireEvent.click(retainedAction)
    expect(openSideChat).not.toHaveBeenCalled()
    expect(retainedAction).toBeNull()
  })

  it.each([0, 1])('cancels queued selection updates when switching sessions after %i animation frames', async (frames) => {
    const content = 'Shared pending selection.'
    const messages: UIMessage[] = [{ id: 'shared-message', type: 'assistant_text', content, timestamp: 1 }]
    useChatStore.setState({ sessions: {
      [ACTIVE_TAB]: makeSessionState({ messages }),
      destination: makeSessionState({ messages }),
    } })
    render(<MessageList />)
    const element = screen.getByText(content)
    prepareMessageTextSelection(element, 'pending selection')
    const pointer = { button: 0, clientX: 180, clientY: 88, pointerId: 1, pointerType: 'mouse' }
    fireSelectionPointerEvent(element, 'down', pointer)
    fireSelectionPointerEvent(element, 'up', pointer)
    if (frames) await waitForProgrammaticScrollReset()
    act(() => useTabStore.setState({ activeTabId: 'destination' }))
    fireEvent(document, new Event('selectionchange'))
    await waitForSelectionMenuUpdate()
    expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Ask in side chat' })).toBeNull()
    expect(useWorkspaceChatContextStore.getState().referencesBySession).toEqual({})
  })

  it('adds Android selections to the current chat without offering an unavailable side chat', async () => {
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [{
      id: 'assistant-phone', type: 'assistant_text', content: 'Explain this isolated selection.', timestamp: 1,
    }] }) } })
    render(<MessageList />)
    await selectMessageText(screen.getByText('Explain this isolated selection.'), 'isolated selection')
    expect(screen.queryByRole('button', { name: 'Ask in side chat' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add to chat' }))
    expect(useWorkspaceChatContextStore.getState().referencesBySession[ACTIVE_TAB]).toMatchObject([
      { quote: 'isolated selection', messageId: 'assistant-phone' },
    ])
  })

  it('opens a side chat with a selected quote without adding it to the main composer', async () => {
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [{
      id: 'assistant-side', type: 'assistant_text', content: 'Explain this isolated selection.', timestamp: 1,
    }] }) } })
    render(<MessageList />)
    await selectMessageText(screen.getByText('Explain this isolated selection.'), 'isolated selection')
    fireEvent.click(screen.getByRole('button', { name: 'Ask in side chat' }))
    expect(openSideChat).toHaveBeenCalledWith(ACTIVE_TAB, { reference: {
      kind: 'chat-selection', path: 'chat://assistant/assistant-side', name: 'Assistant message',
      quote: 'isolated selection', sourceRole: 'assistant', messageId: 'assistant-side',
    } })
    expect(useWorkspaceChatContextStore.getState().referencesBySession[ACTIVE_TAB] ?? []).toEqual([])
    expect(window.getSelection()?.toString()).toBe('')
  })

  it('adds selected user message text to the composer context', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'user-1',
            type: 'user_text',
            content: 'Please inspect the workspace selection behavior.',
            timestamp: 1,
          }],
        }),
      },
    })

    render(<MessageList />)

    const userText = screen.getByText('Please inspect the workspace selection behavior.')
    await selectMessageText(userText, 'workspace selection behavior')
    const floatingAddButton = screen.getByRole('button', { name: 'Add to chat' })

    expect((floatingAddButton.closest('[role=toolbar]') as HTMLElement).style.left).toBe('40px')
    expect((floatingAddButton.closest('[role=toolbar]') as HTMLElement).style.top).toBe('26px')

    fireEvent.click(floatingAddButton)

    expect(useWorkspaceChatContextStore.getState().referencesBySession[ACTIVE_TAB]).toMatchObject([
      {
        kind: 'chat-selection',
        path: 'chat://user/user-1',
        name: 'User message',
        messageId: 'user-1',
        sourceRole: 'user',
        quote: 'workspace selection behavior',
      },
    ])
    expect(window.getSelection()?.toString()).toBe('')
  })

  it('cancels a pending Add to chat update when the native context menu opens', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'assistant-1',
            type: 'assistant_text',
            content: 'Right-click should copy this selected reply.',
            timestamp: 1,
          }],
        }),
      },
    })

    render(<MessageList />)

    const assistantText = screen.getByText(/Right-click should copy/)
    prepareMessageTextSelection(assistantText, 'copy this selected reply')

    await act(async () => {
      fireSelectionPointerEvent(assistantText, 'down', {
        button: 0,
        clientX: 180,
        clientY: 88,
        pointerId: 1,
        pointerType: 'mouse',
      })
      fireSelectionPointerEvent(assistantText, 'up', {
        button: 0,
        clientX: 260,
        clientY: 104,
        pointerId: 1,
        pointerType: 'mouse',
      })
      fireSelectionPointerEvent(assistantText, 'down', {
        button: 2,
        clientX: 240,
        clientY: 96,
        pointerId: 2,
        pointerType: 'mouse',
      })
      fireSelectionPointerEvent(assistantText, 'up', {
        button: 2,
        clientX: 240,
        clientY: 96,
        pointerId: 2,
        pointerType: 'mouse',
      })
      fireEvent.mouseUp(assistantText, { button: 2, clientX: 240, clientY: 96 })
      fireEvent.contextMenu(assistantText, { clientX: 240, clientY: 96 })
    })
    await waitForSelectionMenuUpdate()

    expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull()
    expect(window.getSelection()?.toString()).toBe('copy this selected reply')
  })

  it('dismisses Add to chat on right-click without clearing the selected text', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'assistant-1',
            type: 'assistant_text',
            content: 'Selected text must remain copyable after opening its context menu.',
            timestamp: 1,
          }],
        }),
      },
    })

    render(<MessageList />)

    const assistantText = screen.getByText(/Selected text must remain copyable/)
    await selectMessageText(assistantText, 'remain copyable')
    expect(screen.getByRole('button', { name: 'Add to chat' })).toBeTruthy()

    await act(async () => {
      fireSelectionPointerEvent(assistantText, 'down', {
        button: 2,
        clientX: 260,
        clientY: 104,
        pointerId: 2,
        pointerType: 'mouse',
      })
      fireEvent.contextMenu(assistantText, { clientX: 260, clientY: 104 })
    })

    expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull()
    expect(window.getSelection()?.toString()).toBe('remain copyable')
  })

  it('shows the selected-message action when text selection ends outside the message', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'assistant-1',
            type: 'assistant_text',
            content: 'Drag selection gestures can finish outside the message bubble.',
            timestamp: 1,
          }],
        }),
      },
    })

    render(<MessageList />)

    const assistantText = screen.getByText(/Drag selection gestures/)
    prepareMessageTextSelection(assistantText, 'selection gestures')

    await act(async () => {
      fireSelectionPointerEvent(assistantText, 'down', {
        button: 0,
        clientX: 172,
        clientY: 88,
        pointerId: 1,
        pointerType: 'mouse',
      })
      fireEvent.pointerMove(document.body, {
        clientX: 640,
        clientY: 120,
        pointerId: 1,
        pointerType: 'mouse',
      })
      fireSelectionPointerEvent(document, 'up', {
        button: 0,
        clientX: 640,
        clientY: 120,
        pointerId: 1,
        pointerType: 'mouse',
      })
      await Promise.resolve()
    })
    await waitForSelectionMenuUpdate()

    expect(screen.getByRole('button', { name: 'Add to chat' })).toBeTruthy()
  })

  it('places the selected-message action to the right when there is no room above', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'assistant-1',
            type: 'assistant_text',
            content: 'Top edge selections need a nearby right-side action.',
            timestamp: 1,
          }],
        }),
      },
    })

    render(<MessageList />)

    const assistantText = screen.getByText(/Top edge selections/)
    await selectMessageText(assistantText, 'right-side action', {
      left: 160,
      top: 18,
      right: 280,
      bottom: 36,
      width: 120,
      height: 18,
      x: 160,
      y: 18,
    })
    const floatingAddButton = screen.getByRole('button', { name: 'Add to chat' })

    expect((floatingAddButton.closest('[role=toolbar]') as HTMLElement).style.left).toBe('290px')
    expect((floatingAddButton.closest('[role=toolbar]') as HTMLElement).style.top).toBe('12px')
  })

  it('adds multi-line assistant reply selections across markdown blocks to the composer context', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'assistant-1',
            type: 'assistant_text',
            content: [
              'First line can start the selection.',
              '',
              'Second paragraph should still belong to the same chat message.',
              '',
              '- Third block can finish the selection.',
            ].join('\n'),
            timestamp: 1,
          }],
        }),
      },
    })

    render(<MessageList />)

    const firstParagraph = screen.getByText('First line can start the selection.')
    const listItem = screen.getByText('Third block can finish the selection.')
    await selectAcrossMessageText(
      firstParagraph,
      'First line',
      listItem,
      'finish the selection',
      { left: 160, top: 80, right: 520, bottom: 160, width: 360, height: 80 },
    )
    const floatingAddButton = screen.getByRole('button', { name: 'Add to chat' })

    expect((floatingAddButton.closest('[role=toolbar]') as HTMLElement).style.left).toBe('530px')
    expect((floatingAddButton.closest('[role=toolbar]') as HTMLElement).style.top).toBe('129px')

    fireEvent.click(floatingAddButton)

    expect(useWorkspaceChatContextStore.getState().referencesBySession[ACTIVE_TAB]).toMatchObject([
      {
        kind: 'chat-selection',
        messageId: 'assistant-1',
        sourceRole: 'assistant',
      },
    ])
    expect(useWorkspaceChatContextStore.getState().referencesBySession[ACTIVE_TAB]?.[0]?.quote).toContain('First line')
    expect(useWorkspaceChatContextStore.getState().referencesBySession[ACTIVE_TAB]?.[0]?.quote).toContain('finish the selection')
  })

  it('floats a multi-line selection above the text when the placement preference asks for it', async () => {
    useSelectionMenuPlacementStore.setState({ placement: 'above' })
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'assistant-1',
            type: 'assistant_text',
            content: [
              'First line can start the selection.',
              '',
              'Second paragraph should still belong to the same chat message.',
              '',
              '- Third block can finish the selection.',
            ].join('\n'),
            timestamp: 1,
          }],
        }),
      },
    })

    render(<MessageList />)

    await selectAcrossMessageText(
      screen.getByText('First line can start the selection.'),
      'First line',
      screen.getByText('Third block can finish the selection.'),
      'finish the selection',
      { left: 160, top: 80, right: 520, bottom: 160, width: 360, height: 80 },
    )
    const floatingAddButton = screen.getByRole('button', { name: 'Add to chat' })

    // Above the whole selection (top 80 - 44 - 10) and centred on it, instead of
    // over the text that follows the selection.
    expect((floatingAddButton.closest('[role=toolbar]') as HTMLElement).style.left).toBe('160px')
    expect((floatingAddButton.closest('[role=toolbar]') as HTMLElement).style.top).toBe('26px')
  })

  it('shows the selected-message action after browser selectionchange for multi-line replies', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'assistant-1',
            type: 'assistant_text',
            content: [
              'Browser selection can settle after pointerup.',
              '',
              'The document selectionchange event should be enough to show the action.',
            ].join('\n'),
            timestamp: 1,
          }],
        }),
      },
    })

    render(<MessageList />)

    const firstParagraph = screen.getByText('Browser selection can settle after pointerup.')
    const secondParagraph = screen.getByText('The document selectionchange event should be enough to show the action.')
    const startNode = findTextNodeContaining(firstParagraph, 'Browser selection')
    const endNode = findTextNodeContaining(secondParagraph, 'show the action')
    const range = document.createRange()
    range.setStart(startNode, startNode.textContent?.indexOf('Browser selection') ?? 0)
    range.setEnd(
      endNode,
      (endNode.textContent?.indexOf('show the action') ?? 0) + 'show the action'.length,
    )
    Object.assign(range, {
      getBoundingClientRect: () => ({
        left: 150,
        top: 76,
        right: 500,
        bottom: 140,
        width: 350,
        height: 64,
        x: 150,
        y: 76,
        toJSON: () => ({}),
      }),
    })

    const selectableRoot = firstParagraph.closest('[data-chat-selectable-message]')
    Object.assign(selectableRoot ?? firstParagraph, {
      getBoundingClientRect: () => ({
        left: 120,
        top: 48,
        right: 720,
        bottom: 280,
        width: 600,
        height: 232,
        x: 120,
        y: 48,
        toJSON: () => ({}),
      }),
    })

    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)

    await act(async () => {
      fireSelectionPointerEvent(firstParagraph, 'down', {
        button: 0,
        clientX: 150,
        clientY: 76,
        pointerId: 1,
        pointerType: 'mouse',
      })
      fireSelectionPointerEvent(secondParagraph, 'up', {
        button: 0,
        clientX: 500,
        clientY: 140,
        pointerId: 1,
        pointerType: 'mouse',
      })
      document.dispatchEvent(new Event('selectionchange'))
    })
    await waitForSelectionMenuUpdate()

    expect(screen.getByRole('button', { name: 'Add to chat' })).toBeTruthy()
  })

  it('adds selected assistant reply text to the composer context', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'assistant-1',
            type: 'assistant_text',
            content: 'First inspect the file tree. Then quote the selected lines.',
            timestamp: 1,
          }],
        }),
      },
    })

    render(<MessageList />)

    const assistantText = screen.getByText(/First inspect the file tree/)
    await selectMessageText(assistantText, 'quote the selected lines')
    const floatingAddButton = screen.getByRole('button', { name: 'Add to chat' })

    expect(floatingAddButton.closest('[data-chat-selectable-message]')).toBeNull()

    fireEvent.click(floatingAddButton)

    expect(useWorkspaceChatContextStore.getState().referencesBySession[ACTIVE_TAB]).toMatchObject([
      {
        kind: 'chat-selection',
        path: 'chat://assistant/assistant-1',
        name: 'Assistant message',
        messageId: 'assistant-1',
        sourceRole: 'assistant',
        quote: 'quote the selected lines',
      },
    ])
  })

  it('dismisses the selected-message action when clicking outside the popover', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'assistant-1',
            type: 'assistant_text',
            content: 'Clicking outside should clear this selected reply.',
            timestamp: 1,
          }],
        }),
      },
    })

    render(<MessageList />)

    const assistantText = screen.getByText(/Clicking outside should clear/)
    await selectMessageText(assistantText, 'selected reply')
    expect(screen.getByRole('button', { name: 'Add to chat' })).toBeTruthy()

    await act(async () => {
      fireEvent.pointerDown(document.body)
      await Promise.resolve()
    })

    expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull()
    expect(window.getSelection()?.toString()).toBe('')
  })

  it('dismisses the selected-message action when the message list scrolls', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [{
            id: 'assistant-1',
            type: 'assistant_text',
            content: 'Scrolling should clear this selected reply.',
            timestamp: 1,
          }],
        }),
      },
    })

    const { container } = render(<MessageList />)

    const assistantText = screen.getByText(/Scrolling should clear/)
    await selectMessageText(assistantText, 'selected reply')
    expect(screen.getByRole('button', { name: 'Add to chat' })).toBeTruthy()

    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    await act(async () => {
      fireEvent.scroll(scroller)
      await Promise.resolve()
    })

    expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull()
    expect(window.getSelection()?.toString()).toBe('')
  })

  it('keeps only the latest selected-message action when selecting across messages', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: 'First assistant reply can be selected.',
              timestamp: 1,
            },
            {
              id: 'assistant-2',
              type: 'assistant_text',
              content: 'Second assistant reply should replace it.',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    const firstText = screen.getByText(/First assistant reply/)
    const secondText = screen.getByText(/Second assistant reply/)
    await selectMessageText(firstText, 'First assistant reply')
    expect(screen.getAllByRole('button', { name: 'Add to chat' })).toHaveLength(1)

    await act(async () => {
      fireEvent.pointerDown(secondText)
      await Promise.resolve()
    })
    await selectMessageText(secondText, 'Second assistant reply')

    expect(screen.getAllByRole('button', { name: 'Add to chat' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Add to chat' }))
    expect(useWorkspaceChatContextStore.getState().referencesBySession[ACTIVE_TAB]).toMatchObject([
      {
        messageId: 'assistant-2',
        quote: 'Second assistant reply',
      },
    ])
  })

  it.each(['thinking', 'tool_result'] as const)('does not transfer expanded %s geometry into renamed collapsed rows', async (messageType) => {
    const sessionId = 'review-thinking-state'
    dropSession(sessionId)
    clearDisclosureMemory()
    const messages: UIMessage[] = Array.from({ length: 220 }, (_, index) => {
      const common = { id: `thinking-old-${index}`, content: `Reasoning ${index}`, timestamp: index }
      return messageType === 'tool_result'
        ? { ...common, type: 'tool_result', toolUseId: `orphan-${index}`, isError: false }
        : { ...common, type: 'thinking' }
    })
    const keyFor = (id: string) => messageType === 'tool_result'
      ? disclosureKeyFor(sessionId, messageType, id, 'orphan-0')
      : disclosureKeyFor(sessionId, messageType, id)
    setDisclosure(keyFor('thinking-old-0')!, true)
    const heights = getHeightsForSession(sessionId)
    for (const message of messages) heights.set(message.id, message.id === 'thinking-old-0' ? 300 : 40)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { top: 0, bottom: 40, width: 800, height: this.hasAttribute('data-virtual-message-item')
        ? (this.querySelector('[data-thinking-content="expanded"]') ? 300 : 40) : 0 } as DOMRect
    })
    useChatStore.setState({ sessions: { [sessionId]: makeSessionState({ messages }) } })
    const { container } = render(<MessageList sessionId={sessionId} />)
    const scroller = container.querySelector<HTMLElement>('.chat-scroll-area')!
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 9060 })
    await waitForProgrammaticScrollReset()
    scroller.scrollTop = 5000
    fireEvent.scroll(scroller)
    expect(container.querySelector('[data-virtual-message-item="thinking-old-0"]')).toBeNull()
    act(() => useChatStore.setState({ sessions: { [sessionId]: makeSessionState({
      messages: messages.map((message, index) => ({ ...message, id: `thinking-new-${index}` })),
    }) } }))
    await waitForProgrammaticScrollReset()
    expect(getDisclosure(keyFor('thinking-new-0'))).toBeUndefined()
    expect(container.querySelector('[data-virtual-message-item="thinking-new-0"]')).toBeNull()
    // Its disclosure state reset under the new key, so the old 300px open
    // geometry cannot be used for this 40px collapsed offscreen row.
    expect(heights.get('thinking-new-0')).not.toBe(300)
    expect(heights.get('thinking-new-1')).toBe(40)
    clearDisclosureMemory()
  })

  it.each([0, 1])('preserves the reading position when standalone tool-result button %s expands (idle)', async (buttonIndex) => {
    const sessionId = 'review-idle-tool-result'
    dropSession(sessionId)
    clearDisclosureMemory()
    const observers: Array<{callback: ResizeObserverCallback, targets: Element[]}> = []
    class TestResizeObserver {
      targets: Element[] = []
      observe = (target: Element) => this.targets.push(target)
      disconnect = vi.fn()
      unobserve = vi.fn()
      constructor(callback: ResizeObserverCallback) { observers.push({callback, targets: this.targets}) }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)
    const messages: UIMessage[] = Array.from({ length: 220 }, (_, index) => ({
      id: `reader-${index}`, type: 'assistant_text', content: `answer ${index}`, timestamp: index,
    }))
    messages[219] = { id: 'reader-219', type: 'tool_result', toolUseId: 'orphan-result', content: 'long result line\n'.repeat(100), isError: true, timestamp: 219 }
    const heights = getHeightsForSession(sessionId)
    for (const message of messages) heights.set(message.id, 80)
    useChatStore.setState({ sessions: { [sessionId]: makeSessionState({ messages }) } })
    const { container } = render(<MessageList sessionId={sessionId} />)
    const scroller = container.querySelector<HTMLElement>('.chat-scroll-area')!
    let scrollTop = 17200
    let scrollHeight = 17600
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => scrollHeight })
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => scrollTop, set: value => { scrollTop = Math.min(value, scrollHeight - 400) } })
    await waitForProgrammaticScrollReset()
    fireEvent.scroll(scroller)
    const row = container.querySelector<HTMLElement>('[data-virtual-message-item="reader-219"]')!
    const button = row.querySelectorAll('button')[buttonIndex]!
    expect(button).toBeTruthy()
    const observer = observers.find(observer => observer.targets.includes(row))!
    expect(observer).toBeTruthy()
    act(() => {
      fireEvent.click(button)
      scrollHeight += 600
      observer.callback([{target: row, borderBoxSize: [{blockSize: 680, inlineSize: 800}], contentRect: {height: 680}} as unknown as ResizeObserverEntry], {} as ResizeObserver)
    })
    await waitForProgrammaticScrollReset()
    expect(scrollTop).toBe(17200)
    clearDisclosureMemory()
  })

  it('issue1662 retains the tail after idle history replaces local row ids', async () => {
    const sessionId = 'issue1662-tail-reload'
    dropSession(sessionId)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { top: 0, bottom: 80, width: 800, height: this.hasAttribute('data-virtual-message-item') ? 80 : 0 } as DOMRect
    })
    const messages: UIMessage[] = Array.from({ length: 220 }, (_, index) => ({
      id: `local-${index}`, type: 'assistant_text',
      content: `line ${index} ` + 'x'.repeat(800), timestamp: index,
    }))
    const heights = getHeightsForSession(sessionId)
    for (const message of messages) heights.set(message.id, 80)
    useChatStore.setState({ sessions: { [sessionId]: makeSessionState({ messages }) } })
    const { container } = render(<MessageList sessionId={sessionId} />)
    const scroller = container.querySelector<HTMLElement>('.chat-scroll-area')!
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 17600 })
    await waitForProgrammaticScrollReset()
    scroller.scrollTop = 17200
    fireEvent.scroll(scroller)
    expect(container.querySelector('[data-virtual-message-item="local-219"]')).not.toBeNull()
    act(() => useChatStore.setState({ sessions: { [sessionId]: makeSessionState({
      messages: messages.map((message, index) => ({ ...message, id: `history-${index}` })),
    }) } }))
    await waitForProgrammaticScrollReset()
    expect(container.querySelector('[data-virtual-message-item="history-219"]')).not.toBeNull()
    dropSession(sessionId)
  })

  it.each([true, false])('preserves the reader position after a transcript reload (following=%s, #1652)', async (following) => {
    const sessionId = 'reload-renames-rows'
    // Many short lines inflate the estimate (22px a line) far above the 40px the
    // rows were measured at, the shape of a collapsed tool-heavy transcript.
    const content = (index: number) => `reloaded transcript line ${index}\n${'filler\n'.repeat(60)}`
    const liveMessages: UIMessage[] = Array.from({ length: 220 }, (_, index) => ({
      id: `live-${index}`,
      type: 'assistant_text',
      content: content(index),
      timestamp: index,
    }))
    const heights = getHeightsForSession(sessionId)
    heights.clear()
    for (const message of liveMessages) heights.set(message.id, 40)
    useChatStore.setState({
      sessions: { [sessionId]: makeSessionState({ messages: liveMessages }) },
    })

    const { container } = render(<MessageList sessionId={sessionId} />)
    const scroller = container.querySelector('.chat-scroll-area') as HTMLElement
    const clientHeight = 500
    const scrollHeight = 220 * 40
    const expectedScrollTop = following ? scrollHeight - clientHeight : 110 * 40
    let scrollTop = expectedScrollTop
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: clientHeight })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => scrollHeight })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = Math.min(value, scrollHeight - clientHeight)
      },
    })
    await waitForProgrammaticScrollReset()
    await act(async () => {
      if (!following) fireEvent.wheel(scroller, { deltaY: -100 })
      fireEvent.scroll(scroller)
    })
    expect(container.querySelector(`[data-virtual-message-item="live-${following ? 219 : 110}"]`)).not.toBeNull()

    // The post-reply history reload: same messages, new ids.
    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...state.sessions[sessionId]!,
            messages: liveMessages.map((message, index) => ({ ...message, id: `restored-${index}` })),
          },
        },
      }))
    })
    await waitForProgrammaticScrollReset()
    await waitForProgrammaticScrollReset()

    expect(heights.get('restored-219')).toBe(40)
    expect(container.querySelector(`[data-virtual-message-item="restored-${following ? 219 : 110}"]`)).not.toBeNull()
    expect(scrollTop).toBe(expectedScrollTop)
  })

  it('does not carry a measured height to different text of the same length on reload', async () => {
    const sessionId = 'reload-equal-length-content'
    const oldMessage: UIMessage = { id: 'old-row', type: 'assistant_text', content: 'abcdefgh', timestamp: 1 }
    const heights = getHeightsForSession(sessionId)
    heights.set(oldMessage.id, 400)
    useChatStore.setState({ sessions: { [sessionId]: makeSessionState({ messages: [oldMessage] }) } })
    render(<MessageList sessionId={sessionId} />)
    act(() => useChatStore.setState({ sessions: { [sessionId]: makeSessionState({
      messages: [{ ...oldMessage, id: 'new-row', content: 'a\nb\nc\nd\n' }],
    }) } }))
    expect(heights.has('new-row')).toBe(false)
  })

  it('re-pins to the bottom when an idle transcript rewrite changes the row heights (#1662)', async () => {
    const sessionId = 'idle-rewrite-repins'
    const liveMessages: UIMessage[] = Array.from({ length: 220 }, (_, index) => ({
      id: `live-${index}`,
      type: 'assistant_text',
      content: `idle transcript line ${index}`,
      timestamp: index,
    }))
    const heights = getHeightsForSession(sessionId)
    heights.clear()
    for (const message of liveMessages) heights.set(message.id, 40)
    useChatStore.setState({
      sessions: { [sessionId]: makeSessionState({ messages: liveMessages }) },
    })

    const { container } = render(<MessageList sessionId={sessionId} />)
    const scroller = container.querySelector('.chat-scroll-area') as HTMLElement
    const clientHeight = 500
    let scrollHeight = 220 * 40
    let scrollTop = scrollHeight - clientHeight
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: clientHeight })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => scrollHeight })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = Math.min(value, scrollHeight - clientHeight)
      },
    })
    await waitForProgrammaticScrollReset()
    await act(async () => {
      fireEvent.scroll(scroller)
    })
    expect(screen.getByText('idle transcript line 219')).toBeTruthy()

    // The reload rewrites every row with different content (and ids), so no
    // measured height applies and the transcript grows under the reader to the
    // estimated height of the new rows.
    const restoredMessages: UIMessage[] = liveMessages.map((message, index) => ({
      ...message,
      id: `restored-${index}`,
      content: `restored transcript line ${index}\n${'filler\n'.repeat(60)}`,
    }))
    scrollHeight = restoredMessages.reduce(
      (total, message) => total + estimateRenderItemHeight({ kind: 'message', message } as Parameters<typeof estimateRenderItemHeight>[0]),
      0,
    )
    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...state.sessions[sessionId]!,
            messages: restoredMessages,
          },
        },
      }))
    })
    await waitForProgrammaticScrollReset()
    await waitForProgrammaticScrollReset()

    expect(scrollTop).toBe(scrollHeight - clientHeight)
    expect(screen.getByText(/restored transcript line 219/)).toBeTruthy()
  })

  it('does not force-scroll to the bottom while the user is reading history', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'streaming',
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '历史消息',
              timestamp: 1,
            },
          ],
          streamingText: 'streaming',
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 120
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    scrollIntoView.mockClear()
    await waitForProgrammaticScrollReset()
    fireEvent.scroll(scroller)

    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [ACTIVE_TAB]: {
            ...state.sessions[ACTIVE_TAB]!,
            streamingText: 'streaming new token',
          },
        },
      }))
    })

    await waitFor(() => {
      expect(screen.getByText('streaming new token')).toBeTruthy()
    })
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('keeps auto-scrolling when new output arrives while already near the bottom', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'streaming',
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '最新消息',
              timestamp: 1,
            },
          ],
          streamingText: 'streaming',
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 552
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    scrollIntoView.mockClear()
    await waitForProgrammaticScrollReset()
    fireEvent.scroll(scroller)

    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [ACTIVE_TAB]: {
            ...state.sessions[ACTIVE_TAB]!,
            streamingText: 'streaming next token',
          },
        },
      }))
    })

    await waitFor(() => {
      expect(screen.getByText('streaming next token')).toBeTruthy()
    })
    await waitForProgrammaticScrollReset()
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(scrollTop).toBe(600)
  })

  it('keeps auto-scrolling when active tool input updates in place', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'tool_executing',
          streamingToolInput: '{"file_path":"/tmp/app.vue","content":"<template>',
          activeToolUseId: 'write-1',
          activeToolName: 'Write',
          messages: [
            {
              id: 'tool-write',
              type: 'tool_use',
              toolName: 'Write',
              toolUseId: 'write-1',
              input: {},
              partialInput: '{"file_path":"/tmp/app.vue","content":"<template>',
              isPending: true,
              timestamp: 1,
            },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 552
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    scrollIntoView.mockClear()
    await waitForProgrammaticScrollReset()
    fireEvent.scroll(scroller)

    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [ACTIVE_TAB]: {
            ...state.sessions[ACTIVE_TAB]!,
            streamingToolInput: '{"file_path":"/tmp/app.vue","content":"<template>\\n<section>latest</section>',
            streamingResponseChars: 32,
            messages: [
              {
                ...state.sessions[ACTIVE_TAB]!.messages[0] as Extract<UIMessage, { type: 'tool_use' }>,
                input: { file_path: '/tmp/app.vue', content: '<template>\n<section>latest</section>' },
                partialInput: '{"file_path":"/tmp/app.vue","content":"<template>\\n<section>latest</section>',
              },
            ],
          },
        },
      }))
    })

    await waitFor(() => {
      expect(screen.getByText('2 lines · 36 chars')).toBeTruthy()
    })
    await waitForProgrammaticScrollReset()
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(scrollTop).toBe(600)
  })

  // #1177: expanding a collapsed run is the reader rearranging their own view.
  // The content-resize follow used to read that height jump as new output and
  // slam the transcript to the bottom, throwing the just-clicked row off screen.
  it('does not follow the height jump the reader causes by expanding a run, but still follows the next token', async () => {
    let resizeCallback: ResizeObserverCallback | null = null
    class TestResizeObserver {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()

      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'tool_executing',
          messages: [
            { id: 'user-1', type: 'user_text', content: 'latest prompt', timestamp: 1 },
            {
              id: 'tool-read',
              type: 'tool_use',
              toolName: 'Read',
              toolUseId: 'read-1',
              input: { file_path: '/repo/a.ts' },
              timestamp: 2,
            },
            {
              id: 'result-read',
              type: 'tool_result',
              toolUseId: 'read-1',
              content: 'ok',
              isError: false,
              timestamp: 3,
            },
            {
              id: 'tool-bash',
              type: 'tool_use',
              toolName: 'Bash',
              toolUseId: 'bash-1',
              input: { command: 'bun test' },
              timestamp: 4,
            },
            {
              id: 'result-bash',
              type: 'tool_result',
              toolUseId: 'bash-1',
              content: 'done',
              isError: false,
              timestamp: 5,
            },
          ],
          streamingText: 'seed',
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 600
    let scrollHeight = 1000
    let scrollTopWriteCount = 0
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => scrollHeight })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTopWriteCount += 1
        scrollTop = value
      },
    })

    await waitFor(() => expect(resizeCallback).not.toBeNull())
    await waitForProgrammaticScrollReset()
    scrollTopWriteCount = 0

    const queuedFrames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
      queuedFrames.push(callback)
      return queuedFrames.length
    }))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const flushFrame = () => {
      const callbacks = queuedFrames.splice(0)
      act(() => {
        for (const callback of callbacks) callback(performance.now())
      })
    }

    // The reader opens the run; it grows by 500px.
    const setStreamingText = (text: string) => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [ACTIVE_TAB]: { ...state.sessions[ACTIVE_TAB]!, streamingText: text },
        },
      }))
    }

    const disclosure = container.querySelector('[data-chat-disclosure="true"]') as HTMLButtonElement
    expect(disclosure).toBeTruthy()
    scrollHeight = 1500
    act(() => {
      fireEvent.click(disclosure)
      resizeCallback?.([{ contentRect: { height: 900 } } as ResizeObserverEntry], {} as ResizeObserver)
    })
    flushFrame()

    expect(scrollTopWriteCount).toBe(0)
    expect(scrollTop).toBe(600)

    // Expanding pushed the container off the bottom, so following stops until
    // the reader returns — same semantics as scrolling up by hand.
    scrollHeight = 1520
    act(() => {
      setStreamingText('seed more')
      resizeCallback?.([{ contentRect: { height: 920 } } as ResizeObserverEntry], {} as ResizeObserver)
    })
    flushFrame()
    expect(scrollTop).toBe(600)

    // Back at the bottom, streaming follows again — the guard suppresses the
    // reader's own resize, never the model's output.
    act(() => {
      scrollTop = 1120
      fireEvent.scroll(scroller)
    })
    scrollHeight = 1560
    act(() => {
      setStreamingText('seed more still')
      resizeCallback?.([{ contentRect: { height: 960 } } as ResizeObserverEntry], {} as ResizeObserver)
    })
    flushFrame()
    expect(scrollTop).toBe(1160)
  })

  it('coalesces real streaming transitions and ignores fractional bottom wobble', async () => {
    let resizeCallback: ResizeObserverCallback | null = null
    class TestResizeObserver {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()

      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'streaming',
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: 'latest prompt',
              timestamp: 1,
            },
          ],
          streamingText: 'streaming seed',
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 600
    let scrollHeight = 1004
    let scrollTopWriteCount = 0
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(scroller, 'clientHeight', {
      configurable: true,
      value: 400,
    })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTopWriteCount += 1
        scrollTop = value
      },
    })

    await waitFor(() => expect(resizeCallback).not.toBeNull())
    await waitForProgrammaticScrollReset()
    scrollTopWriteCount = 0

    const queuedFrames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
      queuedFrames.push(callback)
      return queuedFrames.length
    }))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const flushFrame = () => {
      const callbacks = queuedFrames.splice(0)
      act(() => {
        for (const callback of callbacks) callback(performance.now())
      })
    }

    act(() => {
      const store = useChatStore.getState()
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_delta', text: ' next' })
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_delta', text: ' token' })
      resizeCallback?.([{
        contentRect: { height: 404 },
      } as ResizeObserverEntry], {} as ResizeObserver)
    })

    await waitFor(() => {
      expect(screen.getByText('streaming seed next token')).toBeTruthy()
    })
    expect(queuedFrames.length).toBeGreaterThan(0)
    flushFrame()

    expect(scrollTopWriteCount).toBe(0)
    expect(scrollTop).toBe(600)

    scrollHeight = 1020
    act(() => {
      const store = useChatStore.getState()
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_delta', text: ' with' })
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_delta', text: ' growth' })
      resizeCallback?.([{
        contentRect: { height: 420 },
      } as ResizeObserverEntry], {} as ResizeObserver)
    })
    await waitFor(() => {
      expect(screen.getByText('streaming seed next token with growth')).toBeTruthy()
    })
    flushFrame()

    expect(scrollTopWriteCount).toBe(1)
    expect(scrollTop).toBe(620)
  })

  it('keeps mobile H5 streaming output pinned after the transcript height grows', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'streaming',
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '移动端长回复',
              timestamp: 1,
            },
          ],
          streamingText: 'streaming',
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 552
    let scrollHeight = 1000
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    await waitForProgrammaticScrollReset()
    fireEvent.scroll(scroller)
    expect(screen.queryByRole('button', { name: 'Latest' })).toBeNull()

    scrollIntoView.mockClear()
    scrollHeight = 1400
    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [ACTIVE_TAB]: {
            ...state.sessions[ACTIVE_TAB]!,
            streamingText: 'streaming next token after height change',
          },
        },
      }))
    })

    await waitFor(() => {
      expect(screen.getByText('streaming next token after height change')).toBeTruthy()
    })
    await waitForProgrammaticScrollReset()
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(scrollTop).toBe(1000)

    fireEvent.scroll(scroller)

    expect(screen.queryByRole('button', { name: 'Latest' })).toBeNull()
  })

  it('keeps H5 pinned when streaming content resizes after render', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })

    let resizeCallback: ResizeObserverCallback | null = null
    class TestResizeObserver {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()

      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'streaming',
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '移动端异步重排',
              timestamp: 1,
            },
          ],
          streamingText: 'streaming',
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 552
    let scrollHeight = 1000
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    await waitFor(() => {
      expect(resizeCallback).not.toBeNull()
    })
    await waitForProgrammaticScrollReset()
    fireEvent.scroll(scroller)
    expect(screen.queryByRole('button', { name: 'Latest' })).toBeNull()

    scrollIntoView.mockClear()
    scrollHeight = 1600
    act(() => {
      resizeCallback?.([], {} as ResizeObserver)
    })
    await waitForProgrammaticScrollReset()

    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(scrollTop).toBe(1200)
    expect(screen.queryByRole('button', { name: 'Latest' })).toBeNull()
  })

  it('keeps a pending file permission pinned when its preview grows after render', async () => {
    const observers: Array<{
      callback: ResizeObserverCallback
      targets: Element[]
    }> = []
    class TestResizeObserver {
      targets: Element[] = []
      observe = vi.fn((target: Element) => {
        this.targets.push(target)
      })
      unobserve = vi.fn()
      disconnect = vi.fn()

      constructor(callback: ResizeObserverCallback) {
        observers.push({ callback, targets: this.targets })
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    const pendingPermission = {
      requestId: 'permission-write-memory',
      toolName: 'Write',
      input: {
        file_path: '/tmp/MEMORY.md',
        content: Array.from({ length: 80 }, (_, index) => `Memory line ${index}`).join('\n'),
      },
    }
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'permission_pending',
          pendingPermission,
          pendingPermissions: {
            [pendingPermission.requestId]: pendingPermission,
          },
          messages: [
            ...Array.from({ length: 130 }, (_, index) => ({
              id: `assistant-history-${index}`,
              type: 'assistant_text' as const,
              content: `History line ${index}`,
              timestamp: index,
            })),
            {
              id: 'permission-write-memory-message',
              type: 'permission_request',
              requestId: pendingPermission.requestId,
              toolName: pendingPermission.toolName,
              input: pendingPermission.input,
              timestamp: 131,
            },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.chat-scroll-area') as HTMLDivElement
    const scrollContent = scroller.firstElementChild as HTMLElement
    let scrollTop = 15000
    let scrollHeight = 15521
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 521 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    await waitForProgrammaticScrollReset()
    fireEvent.scroll(scroller)
    const allowButton = await screen.findByRole('button', { name: 'Allow: /tmp/MEMORY.md' })

    const contentObserver = observers.find(({ targets }) => targets.includes(scrollContent))
    expect(contentObserver).toBeTruthy()
    const permissionItem = allowButton.closest('[data-virtual-message-item]') as HTMLElement
    expect(permissionItem).toBeTruthy()
    const permissionItemObserver = observers.find(({ targets }) => targets.includes(permissionItem))
    expect(permissionItemObserver).toBeTruthy()

    scrollHeight = 15717
    fireEvent.scroll(scroller)
    act(() => {
      permissionItemObserver?.callback([{
        contentRect: { height: 520 },
        target: permissionItem,
      } as unknown as ResizeObserverEntry], {} as ResizeObserver)
    })
    act(() => {
      contentObserver?.callback([{
        contentRect: { height: 15717 },
        target: scrollContent,
      } as unknown as ResizeObserverEntry], {} as ResizeObserver)
    })
    await waitForProgrammaticScrollReset()

    expect(scrollTop).toBe(15196)
    expect(screen.queryByRole('button', { name: 'Latest' })).toBeNull()
  })

  it('keeps following the bottom with stale permission state and no pending file permission', async () => {
    let resizeCallback: ResizeObserverCallback | null = null
    class TestResizeObserver {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()

      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'permission_pending',
          messages: [{
            id: 'assistant-restored',
            type: 'assistant_text',
            content: 'Restored completed response',
            timestamp: 1,
          }],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.chat-scroll-area') as HTMLDivElement
    let scrollTop = 600
    let scrollHeight = 1000
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    await waitForProgrammaticScrollReset()
    fireEvent.scroll(scroller)

    scrollHeight = 1400
    act(() => {
      resizeCallback?.([{
        contentRect: { height: 1400 },
      } as ResizeObserverEntry], {} as ResizeObserver)
    })

    await waitForProgrammaticScrollReset()
    expect(scrollTop).toBe(1000)
  })

  it('preserves upward wheel and keyboard intent while a pending file permission preview resizes', async () => {
    let resizeCallback: ResizeObserverCallback | null = null
    class TestResizeObserver {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()

      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    const pendingPermission = {
      requestId: 'permission-write-memory-wheel',
      toolName: 'Write',
      input: {
        file_path: '/tmp/MEMORY.md',
        content: 'Remember this preference',
      },
    }
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'permission_pending',
          pendingPermission,
          pendingPermissions: {
            [pendingPermission.requestId]: pendingPermission,
          },
          messages: [{
            id: 'permission-write-memory-wheel-message',
            type: 'permission_request',
            requestId: pendingPermission.requestId,
            toolName: pendingPermission.toolName,
            input: pendingPermission.input,
            timestamp: 1,
          }],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.chat-scroll-area') as HTMLDivElement
    let scrollTop = 600
    let scrollHeight = 1000
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    await waitForProgrammaticScrollReset()
    fireEvent.scroll(scroller)

    fireEvent.wheel(scroller, { deltaY: -120 })
    fireEvent.keyDown(scroller, { key: 'PageUp', shiftKey: false })
    fireEvent.keyDown(scroller, { key: 'ArrowDown', shiftKey: false })
    scrollTop = 300
    scrollHeight = 1400
    act(() => {
      resizeCallback?.([{
        contentRect: { height: 1400 },
      } as ResizeObserverEntry], {} as ResizeObserver)
    })

    expect(scrollTop).toBe(300)
  })

  it('lets the user drag away from active thinking output before the programmatic scroll settles', async () => {
    let resizeCallback: ResizeObserverCallback | null = null
    class TestResizeObserver {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()

      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'thinking',
          activeThinkingId: 'thinking-1',
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '分析一下这段代码',
              timestamp: 1,
            },
            {
              id: 'thinking-1',
              type: 'thinking',
              content: '正在阅读代码路径',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 600
    let scrollHeight = 1000
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    await waitFor(() => {
      expect(resizeCallback).not.toBeNull()
    })

    act(() => {
      resizeCallback?.([{
        contentRect: { height: 600 },
      } as ResizeObserverEntry], {} as ResizeObserver)
    })

    scrollTop = 200
    fireEvent.pointerDown(scroller)
    fireEvent.scroll(scroller)
    expect(screen.getByRole('button', { name: 'Latest' })).toBeTruthy()

    scrollHeight = 1200
    act(() => {
      resizeCallback?.([{
        contentRect: { height: 760 },
      } as ResizeObserverEntry], {} as ResizeObserver)
    })

    expect(scrollTop).toBe(200)
  })

  it('ignores stepwise two-pixel content resize oscillation while pinned to active thinking output', async () => {
    let resizeCallback: ResizeObserverCallback | null = null
    class TestResizeObserver {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()

      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'thinking',
          activeThinkingId: 'thinking-1',
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '触发 Windows WebView2 细微重排',
              timestamp: 1,
            },
            {
              id: 'thinking-1',
              type: 'thinking',
              content: '正在分析一个静态问题',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 600
    let scrollTopWriteCount = 0
    let scrollHeight = 1000
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTopWriteCount += 1
        scrollTop = value
      },
    })

    await waitFor(() => {
      expect(resizeCallback).not.toBeNull()
    })
    await waitForProgrammaticScrollReset()

    const makeResizeEntry = (height: number) => ([{
      contentRect: { height },
    } as ResizeObserverEntry])

    act(() => {
      resizeCallback?.(makeResizeEntry(400), {} as ResizeObserver)
    })
    await waitForProgrammaticScrollReset()
    expect(scrollTop).toBe(600)

    scrollTopWriteCount = 0
    // Chromium can reach the opposite edge of a 2px oscillation through
    // adjacent 1px observations. The sticky follow baseline must not turn
    // either edge into a bottom-scroll correction.
    for (const height of [401, 402, 401, 400, 401, 402, 401, 400]) {
      act(() => {
        resizeCallback?.(makeResizeEntry(height), {} as ResizeObserver)
      })
    }

    expect(scrollTopWriteCount).toBe(0)
    expect(scrollTop).toBe(600)

    scrollHeight = 1040
    act(() => {
      resizeCallback?.(makeResizeEntry(420), {} as ResizeObserver)
    })
    await waitForProgrammaticScrollReset()

    expect(scrollTop).toBe(640)
  })

  it('does not pull a completed session back to the bottom when content resizes', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })

    let resizeCallback: ResizeObserverCallback | null = null
    class TestResizeObserver {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()

      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'idle',
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '生成一个 todo app',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: [
                '已完成。',
                '',
                '```bash',
                'cd /private/tmp/todo-app',
                'npm run dev',
                '```',
              ].join('\n'),
              timestamp: 2,
            },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 180
    let scrollHeight = 1400
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    await waitFor(() => {
      expect(resizeCallback).not.toBeNull()
    })

    await waitForProgrammaticScrollReset()
    fireEvent.pointerDown(scroller)
    fireEvent.scroll(scroller)
    scrollIntoView.mockClear()
    scrollHeight = 1600
    act(() => {
      resizeCallback?.([], {} as ResizeObserver)
    })

    await waitForProgrammaticScrollReset()
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(scrollTop).toBe(180)
  })

  it('does not pull a restored completed session back to the bottom from stale running state', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })

    let resizeCallback: ResizeObserverCallback | null = null
    class TestResizeObserver {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()

      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'thinking',
          activeThinkingId: null,
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '复盘这个已完成会话',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: [
                '这个会话已经完成。',
                '',
                '```tsx',
                'export function TodoListView() {',
                '  return <section>Done</section>',
                '}',
                '```',
              ].join('\n'),
              timestamp: 2,
            },
          ],
          streamingText: '',
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 260
    let scrollHeight = 1800
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    await waitFor(() => {
      expect(resizeCallback).not.toBeNull()
    })

    await waitForProgrammaticScrollReset()
    fireEvent.pointerDown(scroller)
    fireEvent.scroll(scroller)
    scrollIntoView.mockClear()
    scrollHeight = 2100
    act(() => {
      resizeCallback?.([], {} as ResizeObserver)
    })

    await waitForProgrammaticScrollReset()
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(scrollTop).toBe(260)
  })

  it.each([['switch', true, true], ['remount', true, true], ['switch', false, true], ['remount', false, true], ['switch', false, false], ['remount', false, false]] as const)('restores the visible row and pixel offset after %s (evicted=%s, virtualized=%s) and late measurements (#1704, #1751)', async (mode, evicted, virtualized) => {
    const sessionA = `viewport-anchor-${mode}-${evicted}-${virtualized}`
    const sessionB = `${sessionA}-other`
    dropSession(sessionA)
    const anchorIndex = virtualized ? 80 : 12
    const messages: UIMessage[] = Array.from({ length: virtualized ? 180 : 28 }, (_, index) => ({
      id: `anchor-row-${index}`, type: 'assistant_text', content: `Reply ${index}`, timestamp: index,
    }))
    // Model the DOM's spacer + mounted rows, independently of virtual offsets.
    const heights = new Map(messages.map((message, index) => [message.id, 180.25 + index % 5 * 45]))
    for (const [key, height] of heights) getHeightsForSession(sessionA).set(key, height)
    const rowHeight = (node: Element) => heights.get((node as HTMLElement).dataset.chatRenderItemKey!) ?? 0
    const nodeHeight = (node: Element) => node.hasAttribute('data-virtual-spacer') ? parseFloat((node as HTMLElement).style.height) : rowHeight(node)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('chat-scroll-area') ? 400 : 0
    })
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('chat-scroll-area') ? 32 + [...this.firstElementChild!.children].reduce((sum, node) => sum + nodeHeight(node), 0) : 0
    })
    mockClampedScrollTop()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('chat-scroll-area')) return { top: 100, bottom: 500, height: 400, width: 800 } as DOMRect
      const scroller = this.closest<HTMLElement>('.chat-scroll-area')
      if (!scroller || !this.dataset.chatRenderItemKey) return { top: 0, bottom: 0, height: 0, width: 800 } as DOMRect
      let top = 116 - scroller.scrollTop
      for (const sibling of this.parentElement!.children) {
        if (sibling === this) break
        top += nodeHeight(sibling)
      }
      const height = rowHeight(this)
      return { top, bottom: top + height, height, width: 800 } as DOMRect
    })
    const observers = new Map<Element, ResizeObserverCallback>()
    vi.stubGlobal('ResizeObserver', class {
      targets: Element[] = []
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) { this.targets.push(target); observers.set(target, this.callback) }
      disconnect() { this.targets.forEach((target) => observers.delete(target)) }
      unobserve(target: Element) { observers.delete(target) }
    })
    useChatStore.setState({ sessions: {
      [sessionA]: makeSessionState({ messages }),
      [sessionB]: makeSessionState({ messages: [{ id: 'other-row', type: 'assistant_text', content: 'Other conversation', timestamp: 1 }] }),
    } })
    let view = render(<MessageList sessionId={sessionA} />)
    const scroller = () => view.container.querySelector<HTMLElement>('.chat-scroll-area')!
    const visibleAnchor = () => {
      const top = scroller().getBoundingClientRect().top
      const row = [...scroller().querySelectorAll<HTMLElement>('[data-chat-render-item-key]')]
        .find((node) => node.getBoundingClientRect().bottom > top)!
      return { key: row?.dataset.chatRenderItemKey, offset: row?.getBoundingClientRect().top - top }
    }
    await waitForProgrammaticScrollReset()
    fireEvent.wheel(scroller(), { deltaY: -100 })
    scroller().scrollTop = 16 + [...heights.values()].slice(0, anchorIndex).reduce((sum, height) => sum + height, 0) + 75.25
    fireEvent.scroll(scroller())
    let before = visibleAnchor()
    expect(before).toEqual({ key: `anchor-row-${anchorIndex}`, offset: -75.25 })
    expect(Boolean(view.container.querySelector('[data-virtual-message-item]'))).toBe(virtualized)
    expect(view.container.querySelectorAll('[data-chat-render-item-key]').length).toBeLessThanOrEqual(messages.length)
    const switchTo = (sessionId: string) => {
      if (mode === 'remount') { view.unmount(); view = render(<MessageList sessionId={sessionId} />) }
      else view.rerender(<MessageList sessionId={sessionId} />)
    }
    // Layout can land immediately before leaving, before its ResizeObserver or
    // native scroll event. The departure snapshot must read the outgoing DOM.
    heights.set(`anchor-row-${anchorIndex - 1}`, heights.get(`anchor-row-${anchorIndex - 1}`)! + 44)
    before = visibleAnchor()
    switchTo(sessionB)
    // Scroll snapshots outlive the real height-cache LRU boundary.
    if (evicted) {
      for (let index = 0; index < 17; index++) getHeightsForSession(`${sessionA}-eviction-${index}`)
      expect(getHeightsForSession(sessionA).size).toBe(0)
    }
    switchTo(sessionA)
    expect(visibleAnchor().key).toBe(before.key)
    expect(Math.abs(visibleAnchor().offset - before.offset)).toBeLessThanOrEqual(1)
    // Async Markdown/image layout arrives after the old 250ms restore window.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)) })
    const rowAbove = [...scroller().querySelectorAll<HTMLElement>('[data-chat-render-item-key]')]
      .find((row) => row.dataset.chatRenderItemKey !== before.key)!
    const grow = (row: HTMLElement) => {
      const height = rowHeight(row) + 240.5
      heights.set(row.dataset.chatRenderItemKey!, height)
      const target = virtualized ? row : scroller().firstElementChild!
      const observedHeight = virtualized ? height : scroller().scrollHeight
      act(() => observers.get(target)?.([{ target, borderBoxSize: [{ blockSize: observedHeight }], contentRect: { height: observedHeight } } as unknown as ResizeObserverEntry], {} as ResizeObserver))
    }
    grow(rowAbove)
    expect(visibleAnchor().key).toBe(before.key)
    expect(Math.abs(visibleAnchor().offset - before.offset)).toBeLessThanOrEqual(1)
    // Focus can enter from the external navigator via Tab/Shift+Tab: there is
    // no keydown on the scroller before the browser scrolls its focused row.
    // Both focus navigation and wheel gestures must release restoration.
    if (evicted) fireEvent.wheel(scroller(), { deltaY: 150 })
    else {
      rowAbove.tabIndex = 0
      act(() => rowAbove.focus())
    }
    const manualPosition = scroller().scrollTop + 150
    scroller().scrollTop = manualPosition
    fireEvent.scroll(scroller())
    expect(scroller().scrollTop).toBe(manualPosition)
    grow(rowAbove)
    expect(scroller().scrollTop).toBe(manualPosition)
    fireEvent.click(screen.getByRole('button', { name: 'Latest' }))
    await waitForProgrammaticScrollReset()
    fireEvent.scroll(scroller())
    switchTo(sessionB)
    switchTo(sessionA)
    await waitForProgrammaticScrollReset()
    expect(scroller().scrollHeight - scroller().scrollTop - scroller().clientHeight).toBeLessThanOrEqual(1)
    dropSession(sessionA)
  })

  it.each([['latest', 300], ['switch', 300], ['latest', 600], ['switch', 600]] as const)('keeps the restored bottom when %s supersedes a %sms old gesture (#1751)', async (mode, elapsed) => {
    let now = 1000
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const observers = new Map<Element, ResizeObserverCallback>()
    vi.stubGlobal('ResizeObserver', class {
      targets: Element[] = []
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) { this.targets.push(target); observers.set(target, this.callback) }
      disconnect() { this.targets.forEach(target => observers.delete(target)) }
      unobserve(target: Element) { observers.delete(target) }
    })
    let height = 1000
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height)
    mockClampedScrollTop()
    const sessionA = `restore-supersede-${mode}-${elapsed}`
    const sessionB = `${sessionA}-other`
    useChatStore.setState({ sessions: {
      [sessionA]: makeSessionState({ messages: [{ id: 'restore-a', type: 'assistant_text', content: 'A', timestamp: 1 }] }),
      [sessionB]: makeSessionState({ messages: [{ id: 'restore-b', type: 'assistant_text', content: 'B', timestamp: 1 }] }),
    } })
    const view = render(<MessageList sessionId={sessionA} />)
    const scroller = () => view.container.querySelector<HTMLElement>('.chat-scroll-area')!
    await waitForProgrammaticScrollReset()
    if (mode === 'switch') {
      view.rerender(<MessageList sessionId={sessionB} />)
      await waitForProgrammaticScrollReset()
    }
    fireEvent.wheel(scroller(), { deltaY: -120 })
    scroller().scrollTop = 100
    fireEvent.scroll(scroller())
    if (mode === 'latest') fireEvent.click(screen.getByRole('button', { name: 'Latest' }))
    else view.rerender(<MessageList sessionId={sessionA} />)
    await waitForProgrammaticScrollReset()
    expect(scroller().scrollTop).toBe(600)
    now += elapsed
    // Late layout grows both above and below the viewport. Native anchoring
    // adjusts scrollTop by 200 before the content observer sees total +600.
    height += 600
    scroller().scrollTop = 800
    fireEvent.scroll(scroller())
    const content = scroller().firstElementChild!
    act(() => observers.get(content)?.([{ target: content, contentRect: { height } } as ResizeObserverEntry], {} as ResizeObserver))
    await waitForProgrammaticScrollReset()
    expect(scroller().scrollTop).toBe(1200)
  })

  it.each(['switch', 'remount'] as const)('keeps a 14-turn idle session at latest after %s and delayed content layout (#1751)', async (mode) => {
    const sessionA = `short-tail-${mode}`
    const sessionB = `${sessionA}-other`
    const messages: UIMessage[] = Array.from({ length: 14 }, (_, index): UIMessage[] => [
      { id: `short-user-${index}`, type: 'user_text', content: `Prompt ${index + 1}`, timestamp: index * 4 },
      { id: `short-tool-${index}`, type: 'tool_use', toolUseId: `short-tool-${index}`, toolName: 'Bash', input: { command: 'pwd' }, timestamp: index * 4 + 1 },
      { id: `short-result-${index}`, type: 'tool_result', toolUseId: `short-tool-${index}`, content: '/tmp/fixture', isError: false, timestamp: index * 4 + 2 },
      { id: `short-reply-${index}`, type: 'assistant_text', content: `Reply ${index + 1}\n\n\`\`\`ts\nconst turn = ${index + 1}\n\`\`\``, timestamp: index * 4 + 3 },
    ]).flat()
    let contentHeight = 2800
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.querySelector('[data-chat-render-item-key="short-user-0"]') ? contentHeight : 800
    })
    mockClampedScrollTop()
    const observers = new Map<Element, ResizeObserverCallback>()
    vi.stubGlobal('ResizeObserver', class {
      targets: Element[] = []
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) { this.targets.push(target); observers.set(target, this.callback) }
      disconnect() { this.targets.forEach((target) => observers.delete(target)) }
      unobserve(target: Element) { observers.delete(target) }
    })
    useChatStore.setState({ sessions: {
      [sessionA]: makeSessionState({ messages }),
      [sessionB]: makeSessionState({ messages: [{ id: 'other-row', type: 'assistant_text', content: 'Other conversation', timestamp: 1 }] }),
    } })
    let view = render(<MessageList sessionId={sessionA} />)
    const scroller = () => view.container.querySelector<HTMLElement>('.chat-scroll-area')!
    const switchTo = (sessionId: string) => {
      if (mode === 'remount') { view.unmount(); view = render(<MessageList sessionId={sessionId} />) }
      else view.rerender(<MessageList sessionId={sessionId} />)
    }
    const resizeContent = async (growth: number) => {
      contentHeight += growth
      const content = scroller().firstElementChild!
      // Chromium may deliver a native anchoring/clamping scroll before the
      // observer. Without a reader gesture this must not cancel restoration.
      fireEvent.scroll(scroller())
      act(() => observers.get(content)?.([{ target: content, contentRect: { height: contentHeight } } as ResizeObserverEntry], {} as ResizeObserver))
      await waitForProgrammaticScrollReset()
    }
    await waitForProgrammaticScrollReset()
    expect(view.container.querySelector('[data-virtual-message-item]')).toBeNull()
    expect(scroller().scrollTop).toBe(2400)
    fireEvent.scroll(scroller())
    switchTo(sessionB)
    fireEvent.pointerDown(scroller())
    switchTo(sessionA)
    await waitForProgrammaticScrollReset()
    expect(scroller().scrollTop).toBe(2400)

    // Syntax highlighting / tool results can settle after the 250ms restore
    // guard, with the same message ids/count and no live model output.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)) })
    await resizeContent(600)
    expect(scroller().scrollTop).toBe(3000)
    await resizeContent(400)
    expect(scroller().scrollTop).toBe(3400)

    // An upward gesture cancels even an already queued follow before onScroll.
    const content = scroller().firstElementChild!
    contentHeight += 300
    act(() => {
      observers.get(content)?.([{ target: content, contentRect: { height: contentHeight } } as ResizeObserverEntry], {} as ResizeObserver)
      fireEvent.wheel(scroller(), { deltaY: -120 })
    })
    await waitForProgrammaticScrollReset()
    expect(scroller().scrollTop).toBe(3400)
    scroller().scrollTop = 1200
    fireEvent.scroll(scroller())
    switchTo(sessionB)
    switchTo(sessionA)
    await resizeContent(500)
    expect(scroller().scrollTop).toBe(1200)
    expect(screen.getByRole('button', { name: 'Latest' })).toBeTruthy()

    // Returning while history loads must retain the saved bottom intent too.
    fireEvent.click(screen.getByRole('button', { name: 'Latest' }))
    await waitForProgrammaticScrollReset()
    switchTo(sessionB)
    act(() => useChatStore.setState((state) => ({ sessions: {
      ...state.sessions, [sessionA]: makeSessionState({ historyStatus: 'loading', historyHydrated: false }),
    } })))
    switchTo(sessionA)
    await waitForProgrammaticScrollReset()
    act(() => useChatStore.setState((state) => ({ sessions: {
      ...state.sessions, [sessionA]: makeSessionState({ messages }),
    } })))
    await waitForProgrammaticScrollReset()
    await resizeContent(600)
    expect(scroller().scrollTop).toBe(contentHeight - 400)

    const beforeInspection = scroller().scrollTop
    const restoredContent = scroller().firstElementChild!
    contentHeight += 200
    act(() => {
      observers.get(restoredContent)?.([{ target: restoredContent, contentRect: { height: contentHeight } } as ResizeObserverEntry], {} as ResizeObserver)
      fireEvent.pointerDown(restoredContent)
    })
    await waitForProgrammaticScrollReset()
    expect(scroller().scrollTop).toBe(beforeInspection)
    await resizeContent(400)
    expect(scroller().scrollTop).toBe(beforeInspection)
  })

  it('restores a session scroll position when switching back to a tab', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })

    useTabStore.setState({
      activeTabId: 'session-a',
      tabs: [
        { sessionId: 'session-a', title: 'A', type: 'session' as const, status: 'idle' },
        { sessionId: 'session-b', title: 'B', type: 'session' as const, status: 'idle' },
      ],
    })
    useChatStore.setState({
      sessions: {
        'session-a': makeSessionState({
          messages: [
            { id: 'a-user', type: 'user_text', content: 'A prompt', timestamp: 1 },
            { id: 'a-assistant', type: 'assistant_text', content: 'A response', timestamp: 2 },
          ],
        }),
        'session-b': makeSessionState({
          messages: [
            { id: 'b-user', type: 'user_text', content: 'B prompt', timestamp: 1 },
            { id: 'b-assistant', type: 'assistant_text', content: 'B response', timestamp: 2 },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 180
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1200 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    await waitForProgrammaticScrollReset()
    fireEvent.pointerDown(scroller)
    fireEvent.scroll(scroller)
    expect(screen.getByRole('button', { name: 'Latest' })).toBeTruthy()

    act(() => {
      useTabStore.setState({ activeTabId: 'session-b' })
    })
    await waitFor(() => {
      expect(screen.getByText('B response')).toBeTruthy()
    })

    scrollTop = 760
    await waitForProgrammaticScrollReset()
    fireEvent.scroll(scroller)

    act(() => {
      useTabStore.setState({ activeTabId: 'session-a' })
    })
    await waitFor(() => {
      expect(screen.getByText('A response')).toBeTruthy()
    })

    expect(scrollTop).toBe(180)
    expect(screen.getByRole('button', { name: 'Latest' })).toBeTruthy()
  })

  it('restores a session scroll position after the message list remounts between conversations', async () => {
    const sessionA = 'issue-1057-session-a'
    const sessionB = 'issue-1057-session-b'
    useChatStore.setState({
      sessions: {
        [sessionA]: makeSessionState({
          messages: [
            { id: 'a-user', type: 'user_text', content: 'A prompt', timestamp: 1 },
            { id: 'a-assistant', type: 'assistant_text', content: 'A response', timestamp: 2 },
          ],
        }),
        [sessionB]: makeSessionState({
          messages: [
            { id: 'b-user', type: 'user_text', content: 'B prompt', timestamp: 1 },
            { id: 'b-assistant', type: 'assistant_text', content: 'B response', timestamp: 2 },
          ],
        }),
      },
    })

    const firstSession = render(<MessageList sessionId={sessionA} />)
    const firstScroller = firstSession.container.querySelector('.overflow-y-auto') as HTMLDivElement
    let firstScrollTop = 180
    Object.defineProperty(firstScroller, 'scrollHeight', { configurable: true, value: 1200 })
    Object.defineProperty(firstScroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(firstScroller, 'scrollTop', {
      configurable: true,
      get: () => firstScrollTop,
      set: (value) => {
        firstScrollTop = value
      },
    })

    await waitForProgrammaticScrollReset()
    fireEvent.pointerDown(firstScroller)
    fireEvent.scroll(firstScroller)
    expect(screen.getByRole('button', { name: 'Latest' })).toBeTruthy()
    firstSession.unmount()

    const secondSession = render(<MessageList sessionId={sessionB} />)
    expect(screen.getByText('B response')).toBeTruthy()
    secondSession.unmount()

    const restoredSession = render(<MessageList sessionId={sessionA} />)
    const restoredScroller = restoredSession.container.querySelector('.overflow-y-auto') as HTMLDivElement

    expect(restoredScroller.scrollTop).toBe(180)
    expect(screen.getByRole('button', { name: 'Latest' })).toBeTruthy()
  })

  it('scrolls new sessions to the latest message instead of inheriting another tab position', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })

    useTabStore.setState({
      activeTabId: 'session-a',
      tabs: [
        { sessionId: 'session-a', title: 'A', type: 'session' as const, status: 'idle' },
        { sessionId: 'session-fresh', title: 'Fresh', type: 'session' as const, status: 'idle' },
      ],
    })
    useChatStore.setState({
      sessions: {
        'session-a': makeSessionState({
          messages: [
            { id: 'a-user', type: 'user_text', content: 'A prompt', timestamp: 1 },
            { id: 'a-assistant', type: 'assistant_text', content: 'A response', timestamp: 2 },
          ],
        }),
        'session-fresh': makeSessionState({
          messages: [
            { id: 'fresh-user', type: 'user_text', content: 'Fresh prompt', timestamp: 1 },
            { id: 'fresh-assistant', type: 'assistant_text', content: 'Fresh latest response', timestamp: 2 },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1200 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      value: 150,
      writable: true,
    })

    fireEvent.scroll(scroller)
    scrollIntoView.mockClear()

    act(() => {
      useTabStore.setState({ activeTabId: 'session-fresh' })
    })

    await waitFor(() => {
      expect(screen.getByText('Fresh latest response')).toBeTruthy()
      expect(scrollIntoView).not.toHaveBeenCalled()
    })
    expect(scroller.scrollTop).toBe(800)
  })

  it('shows a latest button when reading history and resumes following after clicking it', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'streaming',
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '历史消息',
              timestamp: 1,
            },
          ],
          streamingText: 'streaming',
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 120
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    scrollIntoView.mockClear()
    await waitForProgrammaticScrollReset()
    fireEvent.pointerDown(scroller)
    fireEvent.scroll(scroller)
    fireEvent.click(screen.getByRole('button', { name: 'Latest' }))

    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(scrollTop).toBe(600)
    expect(screen.queryByRole('button', { name: 'Latest' })).toBeNull()

    scrollIntoView.mockClear()
    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [ACTIVE_TAB]: {
            ...state.sessions[ACTIVE_TAB]!,
            streamingText: 'streaming after jump',
          },
        },
      }))
    })

    await waitFor(() => {
      expect(screen.getByText('streaming after jump')).toBeTruthy()
    })
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(scrollTop).toBe(600)
  })

  it('jumps to the latest message when the user sends a new prompt from history', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '历史消息',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: '历史回复',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 120
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    scrollIntoView.mockClear()
    await waitForProgrammaticScrollReset()
    fireEvent.pointerDown(scroller)
    fireEvent.scroll(scroller)
    expect(screen.getByRole('button', { name: 'Latest' })).toBeTruthy()

    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [ACTIVE_TAB]: {
            ...state.sessions[ACTIVE_TAB]!,
            chatState: 'thinking',
            messages: [
              ...state.sessions[ACTIVE_TAB]!.messages,
              {
                id: 'user-2',
                type: 'user_text',
                content: '新的问题',
                timestamp: 3,
              },
            ],
          },
        },
      }))
    })

    await waitFor(() => {
      expect(screen.getByText('新的问题')).toBeTruthy()
    })
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(scrollTop).toBe(600)
    expect(screen.queryByRole('button', { name: 'Latest' })).toBeNull()
  })

  it('jumps to the latest message when a sent prompt lands before chat state changes', async () => {
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '历史消息',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: '历史回复',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    const { container } = render(<MessageList />)
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement
    let scrollTop = 120
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value) => {
        scrollTop = value
      },
    })

    scrollIntoView.mockClear()
    await waitForProgrammaticScrollReset()
    fireEvent.pointerDown(scroller)
    fireEvent.scroll(scroller)
    expect(screen.getByRole('button', { name: 'Latest' })).toBeTruthy()

    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [ACTIVE_TAB]: {
            ...state.sessions[ACTIVE_TAB]!,
            chatState: 'idle',
            messages: [
              ...state.sessions[ACTIVE_TAB]!.messages,
              {
                id: 'user-2',
                type: 'user_text',
                content: '刚发送的问题',
                timestamp: 3,
              },
            ],
          },
        },
      }))
    })

    await waitFor(() => {
      expect(screen.getByText('刚发送的问题')).toBeTruthy()
    })
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(scrollTop).toBe(600)
    expect(screen.queryByRole('button', { name: 'Latest' })).toBeNull()

    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [ACTIVE_TAB]: {
            ...state.sessions[ACTIVE_TAB]!,
            chatState: 'thinking',
          },
        },
      }))
    })

    await waitFor(() => {
      expect(screen.getByText('刚发送的问题')).toBeTruthy()
    })
    expect(scrollTop).toBe(600)
  })

  it('checks references against the research turn itself even if the next answer cites the same papers', () => {
    const original = useExpertiseStore.getState()
    onTestFinished(() => useExpertiseStore.setState(original, true))
    useExpertiseStore.setState({ status: 'ready' })
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected request'))
    vi.stubGlobal('fetch', request)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const answer = 'Compare [the study](https://doi.org/10.1038/nature14539) with DOI 10.5555/absent.'
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            { id: 'old', type: 'user_text', content: 'Look at 10.5555/absent', timestamp: 1 },
            { id: 'previous', type: 'assistant_text', content: 'Earlier reply', timestamp: 2 },
            { id: 'u', type: 'user_text', content: 'Check these citations', timestamp: 3,
              expertise: { version: 1, ids: ['writing', 'research'] } },
            { id: 'progress', type: 'assistant_text', content: 'Looking up 10.5555/progress', timestamp: 3 },
            { id: 'call', type: 'tool_use', toolName: 'Read', toolUseId: 'read',
              input: { file_path: '/project/papers.md' }, timestamp: 4 },
            { id: 'result', type: 'tool_result', toolUseId: 'read', isError: false,
              content: '17\tDeep learning, 10.1038/NATURE14539', timestamp: 5 },
            { id: 'references', type: 'assistant_text', content: answer, timestamp: 6 },
            { id: 'a', type: 'assistant_text', content: 'End of the literature review.', timestamp: 6 },
            { id: 'next', type: 'user_text', content: 'Another request', timestamp: 7 },
            { id: 'other', type: 'assistant_text', content: answer, timestamp: 8 },
          ],
        }),
      },
    })
    render(<MessageList />)
    const check = screen.getByRole('button', { name: 'Check citations · 1 of 2 not found in this turn' })
    expect(check.closest('[data-chat-render-item-key]')).toHaveAttribute('data-chat-render-item-key', 'a')
    fireEvent.click(check)
    expect(screen.getByText('papers.md:17')).toBeVisible()
    expect(screen.getByText('Not found in this turn')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Look up 10.5555/absent in Crossref' })).toBeEnabled()
    expect(request).not.toHaveBeenCalled()
  })

  it('checks an identical reply only for the expertise selected on that message', () => {
    const original = useExpertiseStore.getState()
    onTestFinished(() => useExpertiseStore.setState(original, true))
    useExpertiseStore.setState({ status: 'ready' })
    const prompt = 'Summarize in at most 3 words.'
    const content = 'The response rate was 12/40 (35%).'
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            { id: 'general', type: 'user_text', content: prompt, timestamp: 1 },
            { id: 'first', type: 'assistant_text', content, timestamp: 2 },
            { id: 'selected', type: 'user_text', content: prompt, timestamp: 3,
              expertise: { version: 1, ids: ['data-analysis', 'writing'] } },
            { id: 'second', type: 'assistant_text', content, timestamp: 4 },
          ],
        }),
      },
    })
    render(<MessageList />)
    const summary = screen.getByRole('button', { name: 'Review needed · Proportions, Length' })
    expect(summary.closest('[data-chat-render-item-key]')).toHaveAttribute('data-chat-render-item-key', 'second')
    fireEvent.click(summary)
    expect(screen.getByText('12/40 = 30%, reported as 35%')).toBeVisible()
    expect(screen.getByText(/words, requested maximum 3/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Draft a revision request' })).toBeEnabled()
  })

  it('withholds expertise checks from a failed reply and a turn still in progress', () => {
    const original = useExpertiseStore.getState()
    onTestFinished(() => useExpertiseStore.setState(original, true))
    useExpertiseStore.setState({ status: 'ready' })
    const expertise: ExpertiseSelection = { version: 1, ids: ['data-analysis'] }
    const content = 'The response rate was 12/40 (35%).'
    const state = makeSessionState({
      chatState: 'streaming',
      messages: [
        { id: 'first', type: 'user_text', content: 'Check this', timestamp: 1, expertise },
        { id: 'failure', type: 'assistant_text', content: 'API Error: ' + content, timestamp: 2 },
        { id: 'next', type: 'user_text', content: 'Try again', timestamp: 3, expertise },
        { id: 'answer', type: 'assistant_text', content, timestamp: 4 },
      ],
    })
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: state } })
    render(<MessageList />)
    const review = () => screen.queryByRole('button', { name: /Review needed/ })
    expect(review()).toBeNull()
    act(() => useChatStore.setState({ sessions: { [ACTIVE_TAB]: { ...state, chatState: 'idle' } } }))
    expect(review()?.closest('[data-chat-render-item-key]')).toHaveAttribute('data-chat-render-item-key', 'answer')
  })

  it('distinguishes replayed CLI failures from a reply discussing API errors without losing copy', () => {
    const failure = 'Failed to authenticate. API Error: 403 This group does not allow /v1/messages dispatch'
    const explanation = 'API Error handling is documented here.'
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            { id: 'question', type: 'user_text', content: 'Review the code', timestamp: 1 },
            { id: 'answer', type: 'assistant_text', content: explanation, timestamp: 2 },
            { id: 'retry', type: 'user_text', content: 'Try it', timestamp: 3 },
            { id: 'failure', type: 'assistant_text', content: failure, timestamp: 4 },
          ],
        }),
      },
    })

    render(<MessageList />)

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(failure)
    expect(alert).not.toHaveTextContent(explanation)
    const reply = alert.closest('[data-message-shell="assistant"]') as HTMLElement
    expect(within(reply).getByRole('button', { name: 'Copy reply' })).toBeEnabled()
  })

  it('keeps user actions anchored to the right bubble and assistant actions to the left bubble', () => {
    const now = Date.now()
    const userTimestamp = now - 5 * 60_000
    const assistantTimestamp = now - 2 * 60 * 60_000

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '请把这条 prompt 放在右侧',
              timestamp: userTimestamp,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: '这条回复应该停在左侧。',
              timestamp: assistantTimestamp,
            },
            // Keeps the first reply mid-turn, which now means it carries no
            // action bar at all — only the reply that closes a turn does.
            {
              id: 'tool-1',
              type: 'tool_use',
              toolName: 'Read',
              toolUseId: 'tool-use-1',
              input: { file_path: '/tmp/a.ts' },
              timestamp: assistantTimestamp + 1_000,
            },
            {
              id: 'assistant-2',
              type: 'assistant_text',
              content: '这条收尾回复带操作条。',
              timestamp: assistantTimestamp + 2_000,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    const userShell = screen.getByText('请把这条 prompt 放在右侧').closest('[data-message-shell="user"]')
    const assistantShell = screen.getByText('这条回复应该停在左侧。').closest('[data-message-shell="assistant"]')
    const closingShell = screen.getByText('这条收尾回复带操作条。').closest('[data-message-shell="assistant"]')
    const userActions = screen.getByRole('button', { name: 'Copy prompt' }).closest('[data-message-actions]')
    const assistantActions = screen.getByRole('button', { name: 'Copy reply' }).closest('[data-message-actions]')
    const userTime = within(userActions as HTMLElement).getByText(formatMessageHoverTime(userTimestamp, 'en'))

    // The bar the assistant does get belongs to the closing reply, not the
    // mid-turn one, and it is the only one on that side.
    expect(assistantActions?.closest('[data-message-shell="assistant"]')).toBe(closingShell)
    expect(assistantShell?.querySelector('[data-message-actions]')).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Copy reply' })).toHaveLength(1)

    expect(userShell).toBeTruthy()
    expect(userShell?.className).toContain('items-end')
    expect(userShell?.className).toContain('group')
    expect(userShell?.className).not.toContain('w-full')
    expect(assistantShell).toBeTruthy()
    expect(assistantShell?.className).toContain('items-start')
    expect(assistantShell?.className).toContain('group')
    // Replies take the full column even when they are one short line — only the
    // user bubble hugs its text. Side is what distinguishes them, not width.
    expect(assistantShell?.className).toContain('w-full')
    expect(assistantShell?.className).not.toContain('ml-10')
    expect(userActions?.getAttribute('data-align')).toBe('end')
    expect(assistantActions?.getAttribute('data-align')).toBe('start')
    // The prompt's bar hangs under the bubble as a zero-height row: hovering
    // never moves the transcript, the bar holds no height of its own whether
    // hidden or shown (a constant h-0, not a hover-driven height change), and
    // it stays in flow so the hover shell is never narrower than its bar (#1616).
    expect(userActions?.getAttribute('data-placement')).toBe('overlay')
    expect(userActions?.className).not.toMatch(/(^|\s)(absolute|fixed)(\s|$)/)
    expect(userActions?.className).toContain('h-0')
    expect(userActions?.className).not.toContain('mt-2')
    expect(userActions?.className).not.toContain('group-hover:h-')
    expect(userActions?.className).not.toContain('invisible')
    // The closing reply's bar stays in flow: it is always shown.
    expect(assistantActions?.getAttribute('data-placement')).toBe('inline')
    expect(assistantActions?.className).not.toContain('absolute')
    expect(userTime.getAttribute('title')).toBe(formatExactMessageTimestamp(userTimestamp, 'en'))
    // The closing reply's bar is not hover-gated: it is rare and deliberate now,
    // so hiding it until hover would only make a present affordance hard to find.
    expect(assistantActions?.className).not.toContain('opacity-0')
    expect(assistantActions?.className).not.toContain('pointer-events-none')
  })

  describe('turn completion footer (#1151)', () => {
    const T0 = new Date('2026-07-30T07:08:22Z').getTime()
    const MINUTE = 60_000

    function turnMessages(): UIMessage[] {
      return [
        { id: 'user-1', type: 'user_text', content: '先问一个问题', timestamp: T0 },
        { id: 'assistant-1', type: 'assistant_text', content: '先答第一轮。', timestamp: T0 + 30_000 },
        { id: 'user-2', type: 'user_text', content: '再问一个问题', timestamp: T0 + 2 * MINUTE },
        {
          id: 'assistant-2',
          type: 'assistant_text',
          content: '第二轮跑了很久才答完。',
          timestamp: T0 + 14 * MINUTE + 19_000,
        },
      ]
    }

    function shellFor(text: string) {
      return screen.getByText(text).closest('[data-message-shell]') as HTMLElement | null
    }

    function stampFor(text: string) {
      return shellFor(text)?.querySelector('[data-turn-completion]') as HTMLElement | null
    }

    it('keeps actions, end time, and duration in one visible row', () => {
      useChatStore.setState({
        sessions: { [ACTIVE_TAB]: makeSessionState({ messages: turnMessages() }) },
      })

      render(<MessageList />)

      const stamp = stampFor('第二轮跑了很久才答完。')
      expect(stamp?.textContent).toContain(formatMessageHoverTime(T0 + 14 * MINUTE + 19_000, 'en'))
      expect(stamp?.textContent).toContain('took 12m 19s')
      const footer = stamp?.closest('[data-message-actions]')
      expect(footer).toBe(
        within(shellFor('第二轮跑了很久才答完。') as HTMLElement)
          .getByRole('button', { name: 'Copy reply' })
          .closest('[data-message-actions]'),
      )
      expect(footer?.className).not.toContain('opacity-0')
    })

    it('measures each turn from its own prompt', () => {
      useChatStore.setState({
        sessions: { [ACTIVE_TAB]: makeSessionState({ messages: turnMessages() }) },
      })

      render(<MessageList />)

      expect(stampFor('先答第一轮。')?.textContent).toContain('took 30s')
    })

    it('prints the completion time only once in the combined footer', () => {
      useChatStore.setState({
        sessions: { [ACTIVE_TAB]: makeSessionState({ messages: turnMessages() }) },
      })

      render(<MessageList />)

      const closing = shellFor('第二轮跑了很久才答完。')
      expect(closing?.querySelector('[data-turn-completion]')).not.toBeNull()
      expect(
        within(closing as HTMLElement).getAllByText(formatMessageHoverTime(T0 + 14 * MINUTE + 19_000, 'en')),
      ).toHaveLength(1)
    })

    it('leaves prompts and mid-turn replies on the hover-only timestamp', () => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            messages: [
              { id: 'user-1', type: 'user_text', content: '接着改', timestamp: T0 },
              { id: 'assistant-1', type: 'assistant_text', content: '接下来把两处调用点都接上：', timestamp: T0 + 10_000 },
              {
                id: 'tool-1',
                type: 'tool_use',
                toolName: 'Edit',
                toolUseId: 'tool-use-1',
                input: { file_path: '/tmp/a.ts' },
                timestamp: T0 + 20_000,
              },
            ],
          }),
        },
      })

      render(<MessageList />)

      // Caught in a real session: the last reply of the turn was an aside
      // ("Now wire the duration at both call sites:") followed by edits, so a
      // stamp there rendered above the work it introduced.
      expect(stampFor('接下来把两处调用点都接上：')).toBeNull()
      expect(stampFor('接着改')).toBeNull()
      // The prompt keeps its timestamp in the hover-gated bar.
      const promptBar = shellFor('接着改')?.querySelector('[data-message-actions]')
      expect(promptBar?.className).toContain('opacity-0')
      expect(within(promptBar as HTMLElement).getByText(formatMessageHoverTime(T0, 'en'))).toBeTruthy()

      // The mid-turn reply has no bar, so it has no per-reply timestamp either —
      // a deliberate trade for the 36px the bar reserved on every reply. The
      // turn is still locatable in time: the prompt above stamps its start and
      // the closing reply stamps its end.
      expect(shellFor('接下来把两处调用点都接上：')?.querySelector('[data-message-actions]')).toBeNull()
    })

    it('leaves the running turn unstamped while keeping earlier turns stamped', () => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({ messages: turnMessages(), chatState: 'tool_executing' }),
        },
      })

      render(<MessageList />)

      expect(stampFor('第二轮跑了很久才答完。')).toBeNull()
      expect(stampFor('先答第一轮。')?.textContent).toContain(
        formatMessageHoverTime(T0 + 30_000, 'en'),
      )
    })
  })

  it('uses the document column for markdown-heavy assistant replies', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'assistant-doc',
              type: 'assistant_text',
              content: [
                '## 交付结果',
                '',
                '已完成以下内容：',
                '',
                '- 添加任务',
                '- 删除任务',
                '',
                '```bash',
                'npm run build',
                '```',
              ].join('\n'),
              timestamp: 1,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    const assistantShell = screen.getByText('交付结果').closest('[data-message-shell="assistant"]')
    expect(assistantShell?.getAttribute('data-layout')).toBe('document')
    expect(assistantShell?.className).toContain('w-full')
    expect(assistantShell?.className).not.toContain('ml-10')
  })

  it('does not expose the old message-level rewind action', async () => {
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'user-1',
            userMessageIndex: 0,
            userMessageCount: 1,
          },
          code: {
            available: true,
            filesChanged: ['src/App.tsx'],
            insertions: 4,
            deletions: 1,
          },
        },
      ],
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '做一个页面',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: 'done',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    expect(await screen.findByRole('button', { name: 'Undo current turn changes' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Rewind to here' })).toBeNull()
  })

  it('does not offer transcript branching for a restored lean conversation', () => {
    useSessionStore.setState({ sessions: [{ id: ACTIVE_TAB, agentProfile: 'lean', title: 'Lean', createdAt: '', modifiedAt: '', messageCount: 2, projectPath: '/tmp/project', workDir: '/tmp/project', workDirExists: true }] })
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [
      { id: 'lean-u', transcriptMessageId: 'tu', type: 'user_text', content: 'Question', timestamp: 1 },
      { id: 'lean-a', transcriptMessageId: 'ta', type: 'assistant_text', content: 'Answer', timestamp: 2 },
    ] }) } })
    render(<MessageList />)
    expect(screen.queryByRole('button', { name: 'Fork a new conversation' })).toBeNull()
  })

  it('branches from completed transcript-backed chat messages using the original transcript id', async () => {
    const branchSession = vi.fn().mockResolvedValue({
      sessionId: 'branched-session-1',
      title: 'Branched session',
      workDir: '/tmp/branched-session-1',
    })
    const connectToSession = vi.fn()
    useSessionStore.setState({
      sessions: [{
        id: ACTIVE_TAB,
        title: 'Source session',
        createdAt: '2026-05-19T00:00:00.000Z',
        modifiedAt: '2026-05-19T00:00:00.000Z',
        messageCount: 2,
        projectPath: '/tmp/source-project',
        projectRoot: '/tmp/source-project',
        workDir: '/tmp/source-project',
        workDirExists: true,
      }],
      branchSession: branchSession as never,
    })
    useChatStore.setState({
      connectToSession: connectToSession as never,
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'local-user-1',
              transcriptMessageId: 'transcript-user-1',
              type: 'user_text',
              content: '从这里开始',
              timestamp: 1,
            },
            {
              id: 'local-assistant-1',
              transcriptMessageId: 'transcript-assistant-1',
              type: 'assistant_text',
              content: '这是完成的答复。',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    const branchButtons = screen.getAllByRole('button', { name: 'Fork a new conversation' })
    expect(branchButtons).toHaveLength(2)
    expect(branchButtons[0]!.closest('[data-message-actions]')).toBe(
      screen.getByRole('button', { name: 'Copy prompt' }).closest('[data-message-actions]')
    )
    expect(branchButtons[1]!.closest('[data-message-actions]')).toBe(
      screen.getByRole('button', { name: 'Copy reply' }).closest('[data-message-actions]')
    )
    expect(branchButtons[1]?.getAttribute('title')).toBe('Fork a new conversation')

    fireEvent.click(branchButtons[1]!)

    await waitFor(() => {
      expect(branchSession).toHaveBeenCalledWith(ACTIVE_TAB, 'transcript-assistant-1')
    })
    expect(connectToSession).toHaveBeenCalledWith('branched-session-1')
    expect(useTabStore.getState().activeTabId).toBe('branched-session-1')
    const tabs = useTabStore.getState().tabs
    expect(tabs[tabs.length - 1]).toMatchObject({
      sessionId: 'branched-session-1',
      title: 'Branched session',
      type: 'session',
    })
    const toasts = useUIStore.getState().toasts
    expect(toasts[toasts.length - 1]).toMatchObject({
      type: 'success',
      message: 'Created forked conversation "Branched session".',
    })
  })

  it.each([
    { navigation: 'switch', selected: 'other' },
    { navigation: 'return', selected: ACTIVE_TAB },
    { navigation: 'close', selected: 'other' },
    { navigation: 'stay', selected: 'fork' },
    { navigation: 'late error', selected: 'other' },
    { navigation: 'connection error', selected: 'fork' },
  ])(
    'branch navigation: only opens a delayed fork during the original tab visit ($navigation)',
    async ({ navigation, selected }) => {
      const tabs = useTabStore.getState()
      const sessions = useSessionStore.getState()
      const chat = useChatStore.getState()
      onTestFinished(() => {
        useChatStore.setState(chat, true)
        useSessionStore.setState(sessions, true)
        useTabStore.setState(tabs, true)
        vi.useRealTimers()
        vi.restoreAllMocks()
      })
      // A round trip can finish in one clock tick, before React renders B.
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-05-19T00:00:00Z'))
      const toast = vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
      const source = {
        id: ACTIVE_TAB, title: 'Test', createdAt: '2026-05-19', modifiedAt: '2026-05-19', messageCount: 2,
        projectPath: '/repo', workDir: '/repo', workDirExists: true,
      }
      const other = { ...source, id: 'other', title: 'Other' }
      const fork = { ...source, id: 'fork', title: 'Fork' }
      const { branchSession, fetchSessions } = useSessionStore.getInitialState()
      useSessionStore.setState({ branchSession, fetchSessions, sessions: [source, other], activeSessionId: ACTIVE_TAB })
      useTabStore.setState({
        tabs: [...tabs.tabs, { sessionId: other.id, title: other.title, type: 'session', status: 'idle' }],
        activeTabId: null, saveTabs: vi.fn(),
      })
      tabs.setActiveTab(ACTIVE_TAB)
      const stay = navigation === 'stay' || navigation === 'connection error'
      const connect = vi.fn()
      if (navigation === 'connection error') connect.mockImplementation(() => { throw new Error('Offline') })
      useChatStore.setState({ connectToSession: connect, sessions: {
        [ACTIVE_TAB]: makeSessionState({ messages: [
          { id: 'question', type: 'user_text', content: 'Question', transcriptMessageId: 'u', timestamp: 1 },
          { id: 'answer', type: 'assistant_text', content: 'Answer', transcriptMessageId: 'a', timestamp: 2 },
        ] }),
        [other.id]: makeSessionState(),
      } })
      let finish!: (value: Awaited<ReturnType<typeof sessionsApi.branch>>) => void
      let fail!: (reason: Error) => void
      const branch = vi.spyOn(sessionsApi, 'branch').mockReturnValue(new Promise((resolve, reject) => {
        finish = resolve
        fail = reject
      }))
      const list = vi.spyOn(sessionsApi, 'list').mockResolvedValue({ sessions: [fork, source, other], total: 3 })
      const view = render(<MessageList sessionId={ACTIVE_TAB} />)
      fireEvent.click(screen.getAllByRole('button', { name: 'Fork a new conversation' })[1]!)
      expect(branch).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, { targetMessageId: 'a' })

      if (navigation === 'close') view.unmount()
      act(() => {
        if (stay) tabs.updateTabTitle(ACTIVE_TAB, 'Renamed')
        else if (navigation === 'close') tabs.closeTab(ACTIVE_TAB)
        else tabs.setActiveTab(other.id)
        if (navigation === 'return') tabs.setActiveTab(ACTIVE_TAB)
        sessions.setActiveSession(useTabStore.getState().activeTabId)
      })
      if (navigation === 'stay') view.rerender(<MessageList sessionId={ACTIVE_TAB} compact />)
      if (navigation === 'switch') view.rerender(<MessageList sessionId={other.id} />)
      if (navigation === 'late error') {
        await act(async () => fail(new Error('Branch failed')))
        expect(toast).not.toHaveBeenCalled()
        expect(list).not.toHaveBeenCalled()
        expect(useTabStore.getState().activeTabId).toBe(selected)
        return
      }
      await act(async () => finish({
        sessionId: fork.id, title: fork.title, workDir: fork.workDir, sourceSessionId: ACTIVE_TAB, targetMessageId: 'a',
      }))

      expect(list).toHaveBeenCalledOnce()
      expect(useSessionStore.getState().sessions.filter(row => row.id === fork.id)).toHaveLength(1)
      const current = useTabStore.getState()
      expect({
        activeSessionId: useSessionStore.getState().activeSessionId,
        activeTabId: current.activeTabId,
        forkOpen: current.tabs.some(tab => tab.sessionId === fork.id),
        connections: connect.mock.calls,
      }).toEqual({
        activeSessionId: selected,
        activeTabId: selected,
        forkOpen: stay,
        connections: stay ? [[fork.id]] : [],
      })
      expect(toast).toHaveBeenCalledTimes(stay ? 1 : 0)
      if (navigation === 'connection error') expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
    },
  )

  it('allows another tab to fork the same message ID while the first request is in flight', async () => {
    const tabs = useTabStore.getState()
    const sessions = useSessionStore.getState()
    const chat = useChatStore.getState()
    onTestFinished(() => {
      useChatStore.setState(chat, true)
      useSessionStore.setState(sessions, true)
      useTabStore.setState(tabs, true)
    })
    type Result = Awaited<ReturnType<typeof sessions.branchSession>>
    let finishFirst!: (result: Result) => void
    let finishSecond!: (result: Result) => void
    const branchSession = vi.fn()
      .mockReturnValueOnce(new Promise<Result>(resolve => { finishFirst = resolve }))
      .mockReturnValueOnce(new Promise<Result>(resolve => { finishSecond = resolve }))
    const connectToSession = vi.fn()
    const messages = () => makeSessionState({ messages: [
      { id: 'question', type: 'user_text', content: 'Question', transcriptMessageId: 'u', timestamp: 1 },
      { id: 'answer', type: 'assistant_text', content: 'Answer', transcriptMessageId: 'a', timestamp: 2 },
    ] })
    useSessionStore.setState({ sessions: [], branchSession })
    useChatStore.setState({ connectToSession, sessions: { [ACTIVE_TAB]: messages(), other: messages() } })
    useTabStore.setState({ saveTabs: vi.fn() })
    const view = render(<MessageList sessionId={ACTIVE_TAB} />)
    const fork = () => screen.getAllByRole('button', { name: 'Fork a new conversation' })[1]!
    fireEvent.click(fork())
    act(() => tabs.openTab('other', 'Other'))
    view.rerender(<MessageList sessionId="other" />)
    expect(fork()).toBeEnabled()
    fireEvent.click(fork())
    expect(branchSession.mock.calls).toEqual([[ACTIVE_TAB, 'a'], ['other', 'a']])
    await act(async () => finishFirst({ sessionId: 'old-fork', title: 'Old', workDir: '/repo' }))
    expect(fork()).toBeDisabled()
    expect(connectToSession).not.toHaveBeenCalled()
    await act(async () => finishSecond({ sessionId: 'new-fork', title: 'New', workDir: '/repo' }))
    expect(connectToSession).toHaveBeenCalledExactlyOnceWith('new-fork')
    expect(useTabStore.getState().activeTabId).toBe('new-fork')
  })

  it('hides branch actions while the current session is still running', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'streaming',
          streamingText: 'partial',
          messages: [
            {
              id: 'local-user-1',
              transcriptMessageId: 'transcript-user-1',
              type: 'user_text',
              content: '从这里开始',
              timestamp: 1,
            },
            {
              id: 'local-assistant-1',
              transcriptMessageId: 'transcript-assistant-1',
              type: 'assistant_text',
              content: '这是完成的答复。',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.queryByRole('button', { name: 'Fork a new conversation' })).toBeNull()
  })

  it('keeps historical sessions readable when turn checkpoint payloads are missing', async () => {
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({} as never)

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '继续优化 workflow.py',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: '两个文件均已优化完成，功能保持不变。',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    expect(await screen.findByText('两个文件均已优化完成，功能保持不变。')).toBeTruthy()
    await waitFor(() => {
      expect(sessionsApi.getTurnCheckpoints).toHaveBeenCalled()
    })
    expect(screen.queryByText(/Cannot read properties/)).toBeNull()
    expect(screen.queryByLabelText('Turn changed files')).toBeNull()
  })

  it('retains the workspace file list when a long history exceeds the checkpoint preview budget', async () => {
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockRejectedValue(new ApiError(413, {
      error: 'HISTORY_CHECKPOINT_PREVIEW_LIMIT',
      message: 'This transcript exceeds the full checkpoint preview budget. Chat history remains available in pages.',
    }))
    let resolveStatus!: (result: Awaited<ReturnType<typeof sessionsApi.getWorkspaceStatus>>) => void
    vi.mocked(sessionsApi.getWorkspaceStatus).mockReturnValue(new Promise((resolve) => { resolveStatus = resolve }))
    const openFile = vi.spyOn(workspaceOpen, 'file')
    const openReview = vi.spyOn(workspaceOpen, 'review')
    const rewind = vi.spyOn(sessionsApi, 'rewind')
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({
      messages: [
        { id: 'user-1', type: 'user_text', content: 'Continue the work', timestamp: 1 },
        { id: 'write-1', type: 'tool_use', toolUseId: 'write-1', toolName: 'Write', input: { file_path: '/tmp/example-project/qa-status.txt', content: 'QA-005 retained workspace file\n' }, timestamp: 2 },
        { id: 'write-result', type: 'tool_result', toolUseId: 'write-1', content: 'Created file', isError: false, timestamp: 3 },
        { id: 'assistant-1', type: 'assistant_text', content: 'Done', timestamp: 4 },
      ],
    }) } })

    await act(async () => {
      render(<MessageList />)
      await Promise.resolve()
    })

    expect(sessionsApi.getTurnCheckpoints).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Done')).toBeTruthy()
    expect(screen.queryByText(/This transcript exceeds the full checkpoint preview budget/)).toBeNull()
    expect(screen.queryByRole('region', { name: 'Workspace changed files' })).toBeNull()
    await act(async () => resolveStatus({
      state: 'ok', workDir: '/tmp/example-project', repoName: null, branch: null, isGitRepo: false,
      changedFiles: [{ path: 'qa-status.txt', status: 'added', additions: 1, deletions: 0 }],
    }))
    const fallback = await screen.findByRole('region', { name: 'Workspace changed files' })
    expect(fallback.closest('[data-chat-render-item-key]')).toBeNull()
    expect(within(fallback).getByText(/too long for turn previews or file undo/)).toBeTruthy()
    expect(within(fallback).getByText(/current workspace changes/)).toBeTruthy()
    expect(within(fallback).queryByRole('button', { name: 'Open current content of qa-status.txt' })).toBeNull()
    fireEvent.click(within(fallback).getByRole('button', { name: 'Show 1 changed files' }))
    fireEvent.click(within(fallback).getByRole('button', { name: 'Open current content of qa-status.txt' }))
    expect(openFile).toHaveBeenCalledWith(ACTIVE_TAB, 'qa-status.txt')
    expect(openReview).not.toHaveBeenCalled()
    expect(rewind).not.toHaveBeenCalled()
    expect(screen.queryByLabelText('Turn changed files')).toBeNull()
    expect(screen.queryByRole('button', { name: /Undo current turn|Rewind to before this turn|Roll back conversation/ })).toBeNull()
  })

  it('explains the checkpoint preview limit even when the verified workspace has no changed files', async () => {
    vi.mocked(sessionsApi.getTurnCheckpoints).mockRejectedValue(new ApiError(413, { error: 'HISTORY_CHECKPOINT_PREVIEW_LIMIT' }))
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [
      { id: 'user-1', type: 'user_text', content: 'Continue', timestamp: 1 },
      { id: 'assistant-1', type: 'assistant_text', content: 'Done', timestamp: 2 },
    ] }) } })
    render(<MessageList />)
    const fallback = await screen.findByRole('region', { name: 'Workspace changed files' })
    expect(within(fallback).getByText(/too long for turn previews or file undo/)).toBeTruthy()
    expect(within(fallback).getByText('No current workspace changes were found.')).toBeTruthy()
    expect(within(fallback).queryByRole('button')).toBeNull()
  })

  it.each(['error', 'missing_workdir', 'not_git_repo', 'incomplete', 'rejected', 'workspace-budget'] as const)(
    'keeps the transcript readable and withholds an unverified fallback file list when workspace status is %s', async (failure) => {
      vi.mocked(sessionsApi.getTurnCheckpoints).mockRejectedValue(new ApiError(413, { error: 'HISTORY_CHECKPOINT_PREVIEW_LIMIT' }))
      if (failure === 'rejected' || failure === 'workspace-budget') {
        vi.mocked(sessionsApi.getWorkspaceStatus).mockRejectedValue(failure === 'rejected'
          ? new Error('offline')
          : new ApiError(413, { error: 'HISTORY_WORKSPACE_LIMIT' }))
      } else {
        vi.mocked(sessionsApi.getWorkspaceStatus).mockResolvedValue({
          state: failure === 'incomplete' ? 'ok' : failure,
          workDir: '/tmp/example-project', repoName: null, branch: null, isGitRepo: false,
          ...(failure === 'incomplete' ? {} : { changedFiles: [{ path: 'unverified.txt', status: 'added', additions: 1, deletions: 0 }] }),
        } as Awaited<ReturnType<typeof sessionsApi.getWorkspaceStatus>>)
      }
      useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [
        { id: 'user-1', type: 'user_text', content: 'Continue', timestamp: 1 },
        { id: 'assistant-1', type: 'assistant_text', content: 'Transcript remains readable', timestamp: 2 },
      ] }) } })
      render(<MessageList />)
      const fallback = await screen.findByRole('region', { name: 'Workspace changed files' })
      expect(within(fallback).getByText(/Current workspace changes could not be verified/)).toBeTruthy()
      expect(within(fallback).queryByRole('button')).toBeNull()
      expect(screen.queryByText('unverified.txt')).toBeNull()
      expect(screen.getByText('Transcript remains readable')).toBeTruthy()
    },
  )

  it.each([
    new ApiError(500, { error: 'HISTORY_CHECKPOINT_PREVIEW_LIMIT', message: 'Checkpoint request failed' }),
    new ApiError(413, { error: 'HISTORY_WORKSPACE_LIMIT', message: 'Workspace evidence is incomplete' }),
    new Error('Checkpoint request failed'),
  ])('does not replace a non-checkpoint-budget error with workspace evidence: %s', async (error) => {
    vi.mocked(sessionsApi.getTurnCheckpoints).mockRejectedValue(error)
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [
      { id: 'user-1', type: 'user_text', content: 'Continue', timestamp: 1 },
      { id: 'assistant-1', type: 'assistant_text', content: 'Done', timestamp: 2 },
    ] }) } })
    render(<MessageList />)
    expect(await screen.findByText(error instanceof ApiError ? String((error.body as { message: string }).message) : error.message)).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Workspace changed files' })).toBeNull()
  })

  it('does not show a stale workspace fallback after switching sessions while status is pending', async () => {
    vi.mocked(sessionsApi.getTurnCheckpoints).mockImplementation((sessionId) => sessionId === 'session-one'
      ? Promise.reject(new ApiError(413, { error: 'HISTORY_CHECKPOINT_PREVIEW_LIMIT' }))
      : Promise.resolve({ checkpoints: [] }))
    let resolveStatus!: (result: Awaited<ReturnType<typeof sessionsApi.getWorkspaceStatus>>) => void
    const requests: Array<AbortSignal | undefined> = []
    vi.mocked(sessionsApi.getWorkspaceStatus).mockImplementation((sessionId, signal) => {
      requests.push(signal)
      return sessionId === 'session-one'
        ? new Promise((resolve) => { resolveStatus = resolve })
        : Promise.resolve({ state: 'ok', workDir: '/tmp/two', repoName: null, branch: null, isGitRepo: false, changedFiles: [] })
    })
    const messages: UIMessage[] = [
      { id: 'user-1', type: 'user_text', content: 'Continue', timestamp: 1 },
      { id: 'assistant-1', type: 'assistant_text', content: 'Done', timestamp: 2 },
    ]
    useChatStore.setState({ sessions: {
      'session-one': makeSessionState({ messages }), 'session-two': makeSessionState({ messages }),
    } })
    const { rerender } = render(<MessageList sessionId="session-one" />)
    await waitFor(() => expect(requests).toHaveLength(1))
    rerender(<MessageList sessionId="session-two" />)
    await waitFor(() => expect(requests).toHaveLength(2))
    expect(requests[0]?.aborted).toBe(true)
    await act(async () => resolveStatus({
      state: 'ok', workDir: '/tmp/one', repoName: null, branch: null, isGitRepo: false,
      changedFiles: [{ path: 'stale.txt', status: 'added', additions: 1, deletions: 0 }],
    }))
    expect(screen.queryByRole('region', { name: 'Workspace changed files' })).toBeNull()
    expect(screen.queryByText('stale.txt')).toBeNull()
  })

  it('keeps a live-only phone file out of the frozen turn and preserves conversation rollback', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    workspace.projectRoot = '/phone'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    vi.mocked(sessionsApi.getTurnCheckpoints).mockImplementation(async (_id, _options, frozen) => ({
      checkpoints: [{
        target: { targetUserMessageId: 'user-1', userMessageIndex: 0, userMessageCount: 1 },
        code: frozen
          ? { available: false, filesChanged: [], insertions: 0, deletions: 0 }
          : { available: true, filesChanged: ['/phone/note.txt'], insertions: 1, deletions: 0 },
      }],
    }))
    vi.mocked(sessionsApi.getWorkspaceStatus).mockResolvedValue({
      state: 'ok', workDir: '/phone', repoName: null, branch: null, isGitRepo: false,
      changedFiles: [{ path: 'note.txt', status: 'added', additions: 1, deletions: 0 }],
    })
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [
      { id: 'user-1', type: 'user_text', content: 'Write a note', timestamp: 1 },
      { id: 'assistant-1', type: 'assistant_text', content: 'Done', timestamp: 2 },
    ] }) } })
    render(<MessageList />)
    expect(await screen.findByRole('button', { name: 'Roll back conversation' })).toBeVisible()
    expect(screen.queryByRole('region', { name: 'Turn changed files' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Workspace changed files' })).toBeNull()
  })

  it('keeps recorded phone files readable when another frozen file is unavailable', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    workspace.projectRoot = '/phone'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    vi.mocked(sessionsApi.getTurnCheckpoints).mockResolvedValue({ checkpoints: [{
      target: { targetUserMessageId: 'user-1', userMessageIndex: 0, userMessageCount: 1 },
      workDir: '/phone', restoreAvailable: false, unverifiedChangeSources: ['file-history:missing.txt'],
      code: { available: false, filesChanged: ['/phone/recorded.ts'], insertions: 1, deletions: 0 },
    }] })
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [
      { id: 'user-1', type: 'user_text', content: 'Create two files', timestamp: 1 },
      { id: 'assistant-1', type: 'assistant_text', content: 'Done', timestamp: 2 },
    ] }) } })
    render(<MessageList />)
    const card = within(await screen.findByRole('region', { name: 'Turn changed files' }))
    fireEvent.click(card.getByRole('button', { name: 'Show 1 changed files' }))
    expect(card.getByRole('button', { name: 'Open recorded.ts in workspace' })).toBeVisible()
    expect(card.getByRole('button', { name: 'Roll back conversation' })).toBeVisible()
    expect(card.queryByRole('button', { name: 'Undo current turn changes' })).toBeNull()
  })

  it('keeps successful turn checkpoints authoritative when workspace status also contains cumulative changes', async () => {
    vi.mocked(sessionsApi.getTurnCheckpoints).mockResolvedValue({ checkpoints: [{
      target: { targetUserMessageId: 'user-1', userMessageIndex: 0, userMessageCount: 1 },
      code: { available: true, filesChanged: ['turn-owned.ts'], insertions: 1, deletions: 0 },
    }] })
    vi.mocked(sessionsApi.getWorkspaceStatus).mockResolvedValue({
      state: 'ok', workDir: '/tmp/example-project', repoName: null, branch: null, isGitRepo: false,
      changedFiles: [{ path: 'unrelated-workspace.ts', status: 'modified', additions: 8, deletions: 2 }],
    })
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [
      { id: 'user-1', type: 'user_text', content: 'Create a file', timestamp: 1 },
      { id: 'assistant-1', type: 'assistant_text', content: 'Done', timestamp: 2 },
    ] }) } })
    render(<MessageList />)
    const turnCard = await screen.findByRole('region', { name: 'Turn changed files' })
    fireEvent.click(within(turnCard).getByRole('button', { name: 'Show 1 changed files' }))
    expect(within(turnCard).getByRole('button', { name: 'Open turn-owned.ts in workspace' })).toBeTruthy()
    expect(within(turnCard).getByRole('button', { name: 'Undo current turn changes' })).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Workspace changed files' })).toBeNull()
    expect(screen.queryByText('unrelated-workspace.ts')).toBeNull()
  })

  it('hides workspace fallback while a new turn runs and clears it after successful checkpoint reload', async () => {
    vi.mocked(sessionsApi.getTurnCheckpoints)
      .mockRejectedValueOnce(new ApiError(413, { error: 'HISTORY_CHECKPOINT_PREVIEW_LIMIT' }))
      .mockResolvedValue({ checkpoints: [] })
    const messages: UIMessage[] = [
      { id: 'user-1', type: 'user_text', content: 'Continue', timestamp: 1 },
      { id: 'assistant-1', type: 'assistant_text', content: 'Done', timestamp: 2 },
    ]
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } })
    render(<MessageList />)
    expect(await screen.findByRole('region', { name: 'Workspace changed files' })).toBeTruthy()
    act(() => useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages, chatState: 'thinking' }) } }))
    expect(screen.queryByRole('region', { name: 'Workspace changed files' })).toBeNull()
    act(() => useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } }))
    await waitFor(() => expect(sessionsApi.getTurnCheckpoints).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('region', { name: 'Workspace changed files' })).toBeNull()
  })

  it('renders multiple historical turn change cards across three turns', async () => {
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'user-1',
            userMessageIndex: 0,
            userMessageCount: 3,
          },
          code: {
            available: true,
            filesChanged: ['src/first.ts'],
            insertions: 3,
            deletions: 1,
          },
        },
        {
          target: {
            targetUserMessageId: 'user-2',
            userMessageIndex: 1,
            userMessageCount: 3,
          },
          code: {
            available: true,
            filesChanged: ['src/second.ts'],
            insertions: 5,
            deletions: 2,
          },
        },
        {
          target: {
            targetUserMessageId: 'user-3',
            userMessageIndex: 2,
            userMessageCount: 3,
          },
          code: {
            available: true,
            filesChanged: [],
            insertions: 0,
            deletions: 0,
          },
        },
      ],
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '第一段',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: 'ok',
              timestamp: 2,
            },
            {
              id: 'user-2',
              type: 'user_text',
              content: '第二段',
              timestamp: 3,
            },
            {
              id: 'assistant-2',
              type: 'assistant_text',
              content: 'done',
              timestamp: 4,
            },
            {
              id: 'user-3',
              type: 'user_text',
              content: '第三段',
              timestamp: 5,
            },
            {
              id: 'assistant-3',
              type: 'assistant_text',
              content: 'done',
              timestamp: 6,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    const cards = await screen.findAllByLabelText('Turn changed files')
    expect(cards).toHaveLength(2)
    expect(cards.map((card) => card.closest<HTMLElement>('[data-chat-render-item-key]')?.dataset.chatRenderItemKey))
      .toEqual(['assistant-1', 'assistant-2'])
    for (const card of cards) {
      expect(within(card).getByRole('button', { name: 'Show 1 changed files' }).getAttribute('aria-expanded'))
        .toBe('false')
      expect(within(card).queryByRole('button', { name: /^Open .* in workspace$/ })).toBeNull()
    }
    await expandChangedFileCards()
    expect(screen.getByText('first.ts')).toBeTruthy()
    expect(screen.getByText('second.ts')).toBeTruthy()
    expect(screen.queryByText('third.ts')).toBeNull()
  })

  it('keeps a chosen file list expanded when a later non-editing turn completes', async () => {
    const firstCheckpoint = {
      target: { targetUserMessageId: 'user-edit', userMessageIndex: 0, userMessageCount: 1 },
      code: { available: true, filesChanged: ['src/kept.ts'], insertions: 1, deletions: 0 },
    }
    const getTurnCheckpoints = vi.mocked(sessionsApi.getTurnCheckpoints)
      .mockResolvedValue({ checkpoints: [firstCheckpoint] })
    const initialMessages: UIMessage[] = [
      { id: 'user-edit', type: 'user_text', content: 'Create a source file', timestamp: 1 },
      { id: 'assistant-edit', type: 'assistant_text', content: 'Created it.', timestamp: 2 },
    ]
    useChatStore.setState({
      sessions: { [ACTIVE_TAB]: makeSessionState({ messages: initialMessages }) },
    })
    const { container } = render(<MessageList />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show 1 changed files' }))
    expect(screen.getByRole('button', { name: 'Open src/kept.ts in workspace' })).toBeTruthy()

    getTurnCheckpoints.mockResolvedValue({
      checkpoints: [
        { ...firstCheckpoint, target: { ...firstCheckpoint.target, userMessageCount: 2 } },
        {
          target: { targetUserMessageId: 'user-chat', userMessageIndex: 1, userMessageCount: 2 },
          code: { available: true, filesChanged: [], insertions: 0, deletions: 0 },
        },
      ],
    })
    act(() => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({ messages: [
            ...initialMessages,
            { id: 'user-chat', type: 'user_text', content: 'What is two plus two?', timestamp: 3 },
            { id: 'assistant-chat', type: 'assistant_text', content: 'Four.', timestamp: 4 },
          ] }),
        },
      })
    })
    await waitFor(() => expect(getTurnCheckpoints).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('button', { name: 'Hide changed files' }).getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('button', { name: 'Open src/kept.ts in workspace' })).toBeTruthy()
    expect(screen.getAllByRole('region', { name: 'Turn changed files' })).toHaveLength(1)
    const unrelatedReply = container.querySelector<HTMLElement>('[data-chat-render-item-key="assistant-chat"]')!
    expect(within(unrelatedReply).queryByRole('region', { name: 'Turn changed files' })).toBeNull()
  })

  it('returns focus to the change summary when its file list was collapsed with the diff open', async () => {
    vi.mocked(sessionsApi.getTurnCheckpoints).mockResolvedValue({ checkpoints: [{
      target: { targetUserMessageId: 'user-origin-file', userMessageIndex: 0, userMessageCount: 1 },
      code: { available: true, filesChanged: ['src/origin.ts'], insertions: 1, deletions: 0 },
    }] })
    vi.spyOn(sessionsApi, 'getWorkspaceDiff').mockResolvedValue({
      state: 'ok', path: 'src/origin.ts', diff: 'diff --git a/src/origin.ts b/src/origin.ts\n+new',
    })
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [
      { id: 'user-origin-file', type: 'user_text', content: 'Create a source file', timestamp: 1 },
      { id: 'assistant-origin-file', type: 'assistant_text', content: 'Created it.', timestamp: 2 },
    ] }) } })
    const { container } = render(<MessageList />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show 1 changed files' }))
    const opener = screen.getByRole('button', { name: 'Open src/origin.ts in workspace' })
    const renderItem = container.querySelector<HTMLElement>('[data-chat-render-item-key="assistant-origin-file"]')!
    const scrollIntoView = vi.fn()
    Object.defineProperty(renderItem, 'scrollIntoView', { configurable: true, value: scrollIntoView })

    fireEvent.click(opener)
    await waitFor(() => expect(useWorkspaceStore.getState().getSession(ACTIVE_TAB).origin)
      .toEqual({ sourceTurnKey: 'assistant-origin-file', sourceElementId: opener.id }))
    fireEvent.click(screen.getByRole('button', { name: 'Hide changed files' }))
    expect(screen.queryByRole('button', { name: 'Open src/origin.ts in workspace' })).toBeNull()
    const summary = screen.getByRole('button', { name: 'Show 1 changed files' })
    // The user can focus another surface while the original file opener is gone.
    screen.getByRole('button', { name: 'Copy reply' }).focus()
    act(() => useWorkspaceStore.getState().setLayout(ACTIVE_TAB, 'hidden'))

    await waitFor(() => expect(document.activeElement).toBe(summary))
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    expect(useWorkspaceStore.getState().getSession(ACTIVE_TAB).origin).toBeNull()
    fireEvent.click(summary)
    expect(screen.getByRole('button', { name: 'Open src/origin.ts in workspace' })).toBeTruthy()
  })

  it('preserves the expanded change card through virtual unmount and returns to its file opener', async () => {
    const frames = new Map<number, FrameRequestCallback>()
    let nextFrameId = 0
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
      const id = ++nextFrameId
      frames.set(id, callback)
      return id
    }))
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => frames.delete(id)))
    const advanceFrame = async (time: number) => {
      const scheduled = [...frames.keys()]
      await act(async () => {
        for (const id of scheduled) {
          const callback = frames.get(id)
          frames.delete(id)
          callback?.(time)
        }
        await Promise.resolve()
      })
    }

    vi.mocked(sessionsApi.getTurnCheckpoints).mockResolvedValue({ checkpoints: [{
      target: { targetUserMessageId: 'user-virtual-file', userMessageIndex: 0, userMessageCount: 221 },
      code: { available: true, filesChanged: ['src/virtual.ts'], insertions: 1, deletions: 0 },
    }] })
    vi.spyOn(sessionsApi, 'getWorkspaceDiff').mockResolvedValue({
      state: 'ok', path: 'src/virtual.ts', diff: 'diff --git a/src/virtual.ts b/src/virtual.ts\n+new',
    })
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: [
      { id: 'user-virtual-file', type: 'user_text', content: 'Create a source file', timestamp: 0 },
      { id: 'assistant-virtual-file', type: 'assistant_text', content: 'Created it.', timestamp: 1 },
      ...Array.from({ length: 220 }, (_, index) => ({
        id: `later-virtual-prompt-${index}`,
        type: 'user_text' as const,
        content: `Later prompt ${index}`,
        timestamp: index + 2,
      })),
    ] }) } })
    const { container } = render(<MessageList />)
    const scrollArea = container.querySelector<HTMLElement>('.chat-scroll-area')!
    Object.defineProperty(scrollArea, 'clientHeight', { configurable: true, value: 500 })
    Object.defineProperty(scrollArea, 'scrollHeight', { configurable: true, value: 222 * 112 })
    await advanceFrame(0)
    scrollArea.scrollTop = 0
    fireEvent.scroll(scrollArea)
    fireEvent.click(await screen.findByRole('button', { name: 'Show 1 changed files' }))
    const opener = screen.getByRole('button', { name: 'Open src/virtual.ts in workspace' })
    fireEvent.click(opener)
    await waitFor(() => expect(useWorkspaceStore.getState().getSession(ACTIVE_TAB).origin)
      .toEqual({ sourceTurnKey: 'assistant-virtual-file', sourceElementId: opener.id }))

    await advanceFrame(16)
    scrollArea.scrollTop = 222 * 112 - 500
    fireEvent.scroll(scrollArea)
    await waitFor(() => expect(container.querySelector('[data-chat-render-item-key="assistant-virtual-file"]')).toBeNull())
    act(() => useWorkspaceStore.getState().setLayout(ACTIVE_TAB, 'hidden'))

    // The first frame remounts the virtual row; the next frame restores focus.
    // Flush React between frames instead of racing real rAF against role queries.
    await advanceFrame(32)
    const remountedOpener = screen.getByRole('button', { name: 'Open src/virtual.ts in workspace' })
    expect(remountedOpener).not.toBe(opener)
    await advanceFrame(48)
    expect(document.activeElement).toBe(remountedOpener)
    expect(screen.getByRole('button', { name: 'Hide changed files' }).getAttribute('aria-expanded')).toBe('true')
    expect(useWorkspaceStore.getState().getSession(ACTIVE_TAB).origin).toBeNull()
  })

  it('opens the workspace diff (working-tree) when a historical turn change row is clicked', async () => {
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'user-1',
            userMessageIndex: 0,
            userMessageCount: 2,
          },
          code: {
            available: true,
            filesChanged: ['src/first.ts'],
            insertions: 1,
            deletions: 1,
          },
        },
        {
          target: {
            targetUserMessageId: 'user-2',
            userMessageIndex: 1,
            userMessageCount: 2,
          },
          code: {
            available: true,
            filesChanged: ['src/second.ts'],
            insertions: 2,
            deletions: 0,
          },
        },
      ],
    })
    vi.spyOn(sessionsApi, 'getWorkspaceDiff').mockResolvedValue({
      state: 'ok',
      path: 'src/first.ts',
      diff: 'diff --session a/src/first.ts b/src/first.ts\n-old\n+new',
    })
    const getTurnCheckpointDiff = vi.spyOn(sessionsApi, 'getTurnCheckpointDiff')

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '第一轮',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: 'done',
              timestamp: 2,
            },
            {
              id: 'user-2',
              type: 'user_text',
              content: '第二轮',
              timestamp: 3,
            },
            {
              id: 'assistant-2',
              type: 'assistant_text',
              content: 'done',
              timestamp: 4,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    // Clicking the row no longer expands an inline diff inside the card — it jumps to
    // the right-side workspace and opens a review tab scoped to that file, with
    // the `turn` comparison. The diff itself is fetched when the tab renders, so
    // what the click has to guarantee is the *target*, not a network call.
    await expandChangedFileCards()
    fireEvent.click(await screen.findByRole('button', { name: 'Open src/first.ts in workspace' }))

    await waitFor(() => {
      const reviewTab = useWorkspaceStore.getState()
        .getTabs(ACTIVE_TAB, 'side')
        .find((tab) => tab.kind === 'review')
      expect(reviewTab).toMatchObject({
        source: { kind: 'turn' },
        selectedPath: 'src/first.ts',
      })
    })
    // The turn-snapshot diff endpoint is no longer used by the card.
    expect(getTurnCheckpointDiff).not.toHaveBeenCalled()
    // No inline diff surface is mounted inside the transcript anymore.
    expect(screen.queryByTestId('workspace-code')).toBeNull()
  })

  it('opens the workspace diff with the turn-relativized path (working-tree, not the turn snapshot)', async () => {
    vi.spyOn(sessionsApi, 'getWorkspaceStatus').mockResolvedValue({
      state: 'ok',
      workDir: '/tmp/current-project',
      repoName: 'current-project',
      branch: null,
      isGitRepo: false,
      changedFiles: [],
    })
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'user-1',
            userMessageIndex: 0,
            userMessageCount: 2,
          },
          workDir: '/tmp/old-project',
          code: {
            available: true,
            filesChanged: ['/tmp/old-project/src/first.ts'],
            insertions: 1,
            deletions: 1,
          },
        },
      ],
    })
    vi.spyOn(sessionsApi, 'getWorkspaceDiff').mockResolvedValue({
      state: 'ok',
      path: 'src/first.ts',
      diff: 'diff --git a/src/first.ts b/src/first.ts\n-old\n+new',
    })
    const getTurnCheckpointDiff = vi.spyOn(sessionsApi, 'getTurnCheckpointDiff')

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '第一轮',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: 'done',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    // The checkpoint's absolute path (under the turn's original cwd /tmp/old-project) is
    // relativized to 'src/first.ts' for display. Clicking the row opens the right-side
    // workspace diff for that relative path. Caveat (intended): the workspace diff is the
    // current working-tree diff, NOT the historical turn snapshot — so the turn cwd is no
    // longer carried through, and getTurnCheckpointDiff is not called.
    await expandChangedFileCards()
    fireEvent.click(await screen.findByRole('button', { name: 'Open src/first.ts in workspace' }))

    await waitFor(() => {
      const reviewTab = useWorkspaceStore.getState()
        .getTabs(ACTIVE_TAB, 'side')
        .find((tab) => tab.kind === 'review')
      expect(reviewTab).toMatchObject({
        source: { kind: 'turn' },
        selectedPath: 'src/first.ts',
      })
    })
    expect(getTurnCheckpointDiff).not.toHaveBeenCalled()
  })

  it('relativizes Windows checkpoint paths against the turn workdir', () => {
    expect(relativizeWorkspacePath(
      'C:\\Users\\Relakkes\\aacc\\src\\App.tsx',
      'c:/users/relakkes/aacc',
    )).toBe('src/App.tsx')
  })

  it('matches live turn change checkpoints by user message index when transcript ids differ from local UI ids', async () => {
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'transcript-user-1',
            userMessageIndex: 0,
            userMessageCount: 1,
          },
          code: {
            available: true,
            filesChanged: ['src/live.ts'],
            insertions: 7,
            deletions: 0,
          },
        },
      ],
    })
    vi.spyOn(sessionsApi, 'getWorkspaceDiff').mockResolvedValue({
      state: 'ok',
      path: 'src/live.ts',
      diff: 'diff --session a/src/live.ts b/src/live.ts\n+live',
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'local-user-temp-id',
              type: 'user_text',
              content: '实时这一轮',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: 'done',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    // The card only renders if the transcript checkpoint (id 'transcript-user-1') was
    // matched to the local message ('local-user-temp-id') by userMessageIndex.
    await expandChangedFileCards()
    expect(await screen.findByText('live.ts')).toBeTruthy()
    // Clicking the row jumps to the right-side workspace diff for the relativized path.
    fireEvent.click(screen.getByRole('button', { name: 'Open src/live.ts in workspace' }))
    await waitFor(() => {
      const reviewTab = useWorkspaceStore.getState()
        .getTabs(ACTIVE_TAB, 'side')
        .find((tab) => tab.kind === 'review')
      expect(reviewTab).toMatchObject({
        source: { kind: 'turn' },
        selectedPath: 'src/live.ts',
      })
    })
  })

  it('reloads live turn checkpoints when the completed transcript mutation is committed', async () => {
    const getTurnCheckpoints = vi.spyOn(sessionsApi, 'getTurnCheckpoints')
      .mockResolvedValueOnce({ checkpoints: [] })
      .mockResolvedValue({
        checkpoints: [
          {
            target: {
              targetUserMessageId: 'transcript-user-1',
              userMessageIndex: 0,
              userMessageCount: 1,
            },
            code: {
              available: true,
              filesChanged: ['/private/tmp/generated/src/App.jsx'],
              insertions: 12,
              deletions: 3,
            },
            workDir: '/private/tmp',
          },
        ],
      })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          chatState: 'idle',
          historyMutationEpoch: 1,
          messages: [
            {
              id: 'local-user-1',
              type: 'user_text',
              content: '在 /tmp 下创建项目',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: '完成。',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    await waitFor(() => {
      expect(getTurnCheckpoints).toHaveBeenCalledTimes(1)
    })
    expect(screen.queryByText('App.jsx')).toBeNull()

    act(() => {
      useChatStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          [ACTIVE_TAB]: {
            ...state.sessions[ACTIVE_TAB]!,
            historyMutationEpoch: 2,
          },
        },
      }))
    })

    await expandChangedFileCards()
    expect(await screen.findByText('App.jsx')).toBeTruthy()
    expect(getTurnCheckpoints).toHaveBeenCalledTimes(2)
  })

  it('aborts the stale turn checkpoint request when the viewed session changes', async () => {
    const requests: Array<{ sessionId: string; signal?: AbortSignal }> = []
    vi.mocked(sessionsApi.getTurnCheckpoints).mockImplementation((sessionId, options) => {
      requests.push({ sessionId, signal: options?.signal })
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(options.signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'))
        }, { once: true })
      })
    })

    const completedMessages: UIMessage[] = [
      { id: 'user-1', type: 'user_text', content: 'Generate a file', timestamp: 1 },
      { id: 'assistant-1', type: 'assistant_text', content: 'Done', timestamp: 2 },
    ]
    useChatStore.setState({
      sessions: {
        'session-one': makeSessionState({ messages: completedMessages }),
        'session-two': makeSessionState({ messages: completedMessages }),
      },
    })

    const { rerender } = render(<MessageList sessionId="session-one" />)
    await waitFor(() => expect(requests).toHaveLength(1))
    expect(requests[0]).toMatchObject({ sessionId: 'session-one' })
    expect(requests[0]?.signal?.aborted).toBe(false)

    rerender(<MessageList sessionId="session-two" />)

    await waitFor(() => expect(requests).toHaveLength(2))
    expect(requests[0]?.signal?.aborted).toBe(true)
    expect(requests[1]).toMatchObject({ sessionId: 'session-two' })
    expect(requests[1]?.signal?.aborted).toBe(false)
  })

  it('rewinds a live turn with the authoritative checkpoint id when the local UI id differs', async () => {
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'transcript-user-1',
            userMessageIndex: 0,
            userMessageCount: 1,
          },
          code: {
            available: true,
            filesChanged: ['src/live.ts'],
            insertions: 1,
            deletions: 0,
          },
        },
      ],
    })
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue({
      restoreRevision: 'revision-live',
      target: {
        targetUserMessageId: 'transcript-user-1',
        userMessageIndex: 0,
        userMessageCount: 1,
      },
      conversation: {
        messagesRemoved: 2,
      },
      code: {
        available: true,
        filesChanged: ['src/live.ts'],
        insertions: 1,
        deletions: 0,
      },
    })

    useChatStore.setState({
      reloadHistory: vi.fn().mockResolvedValue(undefined),
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'local-user-temp-id',
              type: 'user_text',
              content: '实时这一轮',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: 'done',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    await expandChangedFileCards()
    await screen.findByText('live.ts')
    fireEvent.click(screen.getByRole('button', { name: 'Undo current turn changes' }))
    const dialog = await screen.findByRole('dialog', { name: 'Undo current turn?' })
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Undo current turn' }))

    await waitFor(() => {
      expect(rewind).toHaveBeenCalledWith(ACTIVE_TAB, {
        targetUserMessageId: 'transcript-user-1',
        userMessageIndex: 0,
        expectedUserMessageCount: 1,
        expectedLastUserMessageId: 'transcript-user-1',
        expectedContent: '实时这一轮',
        expectedRestoreRevision: 'revision-live',
        mode: 'both',
      })
    })
  })

  it('keeps turn change cards anchored when the only response item is filtered from rendering', async () => {
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'user-1',
            userMessageIndex: 0,
            userMessageCount: 1,
          },
          code: {
            available: true,
            filesChanged: ['src/blank-response.ts'],
            insertions: 3,
            deletions: 0,
          },
        },
      ],
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '生成文件',
              timestamp: 1,
            },
            {
              id: 'assistant-empty',
              type: 'assistant_text',
              content: '\n  ',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    await expandChangedFileCards()
    expect(await screen.findByText('blank-response.ts')).toBeTruthy()
  })

  it('keeps checkpoint evidence while hiding change cards for a running background task', async () => {
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'user-1',
            userMessageIndex: 0,
            userMessageCount: 1,
          },
          code: {
            available: true,
            filesChanged: ['src/first.ts'],
            insertions: 1,
            deletions: 0,
          },
        },
      ],
    })

    const messages: UIMessage[] = [
      {
        id: 'user-1',
        type: 'user_text',
        content: '第一轮',
        timestamp: 1,
      },
      {
        id: 'assistant-1',
        type: 'assistant_text',
        content: '我正准备查看 test123.md',
        timestamp: 2,
      },
    ]

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({ messages }),
      },
    })

    render(<MessageList />)

    await expandChangedFileCards()
    expect(await screen.findByText('first.ts')).toBeTruthy()
    expect(screen.queryByText('Markdown')).toBeNull()

    act(() => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            messages,
            chatState: 'idle',
            backgroundAgentTasks: {
              'agent-task-1': {
                taskId: 'agent-task-1',
                status: 'running',
                taskType: 'local_agent',
                description: 'Review screenshots',
                startedAt: 1,
                updatedAt: 2,
              },
            },
          }),
        },
      })
    })

    await waitFor(() => {
      expect(screen.queryByText('first.ts')).toBeNull()
    })
    expect(screen.queryByText('Markdown')).toBeNull()

    act(() => {
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            messages,
            chatState: 'thinking',
            backgroundAgentTasks: {
              'agent-task-1': {
                taskId: 'agent-task-1',
                status: 'completed',
                taskType: 'local_agent',
                description: 'Review screenshots',
                startedAt: 1,
                updatedAt: 3,
              },
            },
          }),
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByText('first.ts')).toBeTruthy()
    })
    expect(screen.queryByText('Markdown')).toBeNull()
  })

  it('does not load turn change cards while background tasks are still running', async () => {
    const getTurnCheckpoints = vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'user-1',
            userMessageIndex: 0,
            userMessageCount: 1,
          },
          code: {
            available: true,
            filesChanged: ['src/first.ts'],
            insertions: 1,
            deletions: 0,
          },
        },
      ],
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '第一轮',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: 'done',
              timestamp: 2,
            },
          ],
          chatState: 'idle',
          backgroundAgentTasks: {
            'agent-task-1': {
              taskId: 'agent-task-1',
              status: 'running',
              taskType: 'local_agent',
              description: 'Review screenshots',
              startedAt: 1,
              updatedAt: 2,
            },
          },
        }),
      },
    })

    render(<MessageList />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(getTurnCheckpoints).not.toHaveBeenCalled()
    expect(screen.queryByText('first.ts')).toBeNull()
  })

  it('does not call parent-session checkpoint APIs for a completed SubAgent conversation', async () => {
    const subagentTabId = '__subagent__parent-session__agent-tool-1'
    const getTurnCheckpoints = vi.spyOn(sessionsApi, 'getTurnCheckpoints')
      .mockRejectedValue(new Error(`Session not found: ${subagentTabId}`))
    useTabStore.setState({
      activeTabId: subagentTabId,
      tabs: [{
        sessionId: subagentTabId,
        title: 'Completed reviewer',
        type: 'subagent',
        status: 'idle',
        sourceSessionId: 'parent-session',
        subagentToolUseId: 'agent-tool-1',
      }],
    })
    useChatStore.setState({
      sessions: {
        [subagentTabId]: makeSessionState({
          messages: [
            { id: 'user-1', type: 'user_text', content: 'Review the patch', timestamp: 1 },
            { id: 'assistant-1', type: 'assistant_text', content: 'Review complete', timestamp: 2 },
          ],
        }),
      },
    })

    render(<MessageList sessionId={subagentTabId} />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(getTurnCheckpoints).not.toHaveBeenCalled()
    expect(screen.queryByText(`Session not found: ${subagentTabId}`)).toBeNull()
  })

  it('confirms rewind and restores the complete prompt', async () => {
    const prompt = '做一个页面'
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'user-1',
            userMessageIndex: 0,
            userMessageCount: 2,
          },
          code: {
            available: true,
            filesChanged: ['src/first.ts'],
            insertions: 1,
            deletions: 0,
          },
        },
        {
          target: {
            targetUserMessageId: 'user-2',
            userMessageIndex: 1,
            userMessageCount: 2,
          },
          code: {
            available: true,
            filesChanged: ['src/second.ts'],
            insertions: 1,
            deletions: 0,
          },
        },
      ],
    })
    vi.spyOn(sessionsApi, 'rewind')
      .mockResolvedValueOnce({
        previewToken: 'both-turns',
        restoreRevision: 'revision-history',
        lastUserMessageId: 'user-2',
        target: {
          targetUserMessageId: 'user-1',
          userMessageIndex: 0,
          userMessageCount: 2,
        },
        conversation: {
          messagesRemoved: 4,
        },
        code: {
          available: true,
          filesChanged: ['src/first.ts', 'src/second.ts'],
          insertions: 2,
          deletions: 0,
        },
        unverifiedChangeSources: ['Bash'],
      })
      .mockResolvedValueOnce({
        target: {
          targetUserMessageId: 'user-1',
          userMessageIndex: 0,
          userMessageCount: 2,
        },
        conversation: {
          messagesRemoved: 4,
          removedMessageIds: ['user-1', 'assistant-1', 'user-2', 'assistant-2'],
        },
        code: {
          available: true,
          filesChanged: ['src/first.ts', 'src/second.ts'],
          insertions: 2,
          deletions: 0,
        },
        unverifiedChangeSources: ['Bash'],
      })
    const reloadHistory = vi.fn().mockResolvedValue(undefined)
    const queueComposerPrefill = vi.fn()
    const reviewTabId = useWorkspaceStore.getState().openTarget(ACTIVE_TAB, {
      kind: 'review', source: { kind: 'turn', turnKey: 'user-1', userMessageIndex: 0 },
    })!

    useChatStore.setState({
      reloadHistory,
      queueComposerPrefill,
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: prompt,
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: 'first done',
              timestamp: 2,
            },
            {
              id: 'user-2',
              type: 'user_text',
              content: '第二轮需求',
              timestamp: 3,
            },
            {
              id: 'assistant-2',
              type: 'assistant_text',
              content: 'second done',
              timestamp: 4,
            },
          ],
        }),
      },
    })

    const current = useChatStore.getState().sessions[ACTIVE_TAB]!
    useChatStore.getState().applyBoundedUpdate(() => ({ sessions: { [ACTIVE_TAB]: { ...current, historyWindowed: false } } }))
    render(<MessageList />)

    await expandChangedFileCards()
    const historicalCard = (await screen.findByText('first.ts')).closest('section')
    expect(historicalCard).toBeTruthy()
    expect(sessionsApi.rewind).not.toHaveBeenCalled()
    fireEvent.click(within(historicalCard as HTMLElement).getByRole('button', { name: 'Rewind to before this turn' }))

    const dialog = await screen.findByRole('dialog', { name: 'Rewind to before this turn?' })
    expect(sessionsApi.rewind).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, {
      targetUserMessageId: 'user-1', userMessageIndex: 0, expectedContent: prompt, dryRun: true,
      expectedUserMessageCount: 2, expectedLastUserMessageId: 'user-2',
    }, expect.any(AbortSignal))
    expect(await within(dialog).findByText('src/second.ts')).toBeTruthy()
    expect(within(dialog).getByText(/Bash/)).toBeTruthy()
    expect(
      await within(dialog).findByText(
        'This will rewind the conversation to before this turn and restore tracked files for that checkpoint.',
      ),
    ).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Rewind to before this turn' }))

    await waitFor(() => {
      expect(sessionsApi.rewind).toHaveBeenLastCalledWith(ACTIVE_TAB, {
        targetUserMessageId: 'user-1',
        userMessageIndex: 0,
        expectedUserMessageCount: 2,
        expectedLastUserMessageId: 'user-2',
        expectedContent: prompt,
        previewToken: 'both-turns',
        expectedRestoreRevision: 'revision-history',
        mode: 'both',
      })
    })
    expect(reloadHistory).toHaveBeenCalledWith(ACTIVE_TAB, expect.objectContaining({
      messages: useChatStore.getState().sessions[ACTIVE_TAB]!.messages,
      rewoundMessageId: 'user-1',
    }), { requireApplied: true })
    expect(useWorkspaceStore.getState().getTab(ACTIVE_TAB, reviewTabId)).toBeNull()
    expect(queueComposerPrefill).toHaveBeenCalledWith(ACTIVE_TAB, {
      text: prompt,
      attachments: undefined,
    })
  })

  it('direct Undo discards a cancelled preview and leaves the prompt and review intact on conflict', async () => {
    const target = { targetUserMessageId: 'user-1', userMessageIndex: 0, userMessageCount: 1 }
    const code = { available: true, filesChanged: ['src/file.ts'], insertions: 1, deletions: 0 }
    const preview = {
      target, code, previewToken: 'first', restoreRevision: 'first-files', conversation: { messagesRemoved: 2 },
    }
    let finishPreview!: (value: typeof preview) => void
    const pending = new Promise<typeof preview>(resolve => { finishPreview = resolve })
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({ checkpoints: [{ target, code }] })
    const rewind = vi.spyOn(sessionsApi, 'rewind')
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce({ ...preview, previewToken: 'second', restoreRevision: 'second-files' })
      .mockRejectedValueOnce(new ApiError(409, { error: 'REWIND_PREVIEW_CHANGED', message: 'Review again' }))
    const reloadHistory = vi.fn()
    const queueComposerPrefill = vi.fn()
    const prune = vi.spyOn(useWorkspaceStore.getState(), 'pruneTurnReviewTabs')
    useChatStore.setState({
      reloadHistory,
      queueComposerPrefill,
      sessions: {
        [ACTIVE_TAB]: makeSessionState({ messages: [
          { id: 'user-1', type: 'user_text', content: 'Change one file', timestamp: 1 },
          { id: 'assistant-1', type: 'assistant_text', content: 'Done', timestamp: 2 },
        ] }),
      },
    })
    render(<MessageList />)
    const open = await screen.findByRole('button', { name: 'Undo current turn changes' })
    fireEvent.click(open)
    const loading = await screen.findByRole('dialog', { name: 'Undo current turn?' })
    expect(within(loading).queryByRole('button', { name: 'Undo current turn' })).toBeNull()
    expect((within(loading).getByRole('button', { name: 'Roll back conversation only' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(loading).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(open)
    const dialog = await screen.findByRole('dialog', { name: 'Undo current turn?' })
    await act(async () => { finishPreview(preview) })
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Undo current turn' }))
    expect(await screen.findByText('Review again')).toBeTruthy()
    expect(rewind).toHaveBeenCalledTimes(3)
    expect(rewind).toHaveBeenLastCalledWith(ACTIVE_TAB, expect.objectContaining({
      previewToken: 'second', expectedRestoreRevision: 'second-files', mode: 'both',
    }))
    expect(screen.getByText('Change one file')).toBeTruthy()
    expect(reloadHistory).not.toHaveBeenCalled()
    expect(queueComposerPrefill).not.toHaveBeenCalled()
    expect(prune).not.toHaveBeenCalled()
  })

  it('offers a conversation-only rewind when the checkpoint cannot restore the files', async () => {
    // Regression for #1192: an unrestorable checkpoint used to disable the undo
    // outright, which also cost the user the conversation rollback. The files
    // genuinely cannot be restored here, but backing out of the prompt can.
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'user-1',
            userMessageIndex: 0,
            userMessageCount: 1,
          },
          code: {
            available: true,
            filesChanged: ['src/first.ts'],
            insertions: 1,
            deletions: 0,
          },
          restoreAvailable: false,
        },
      ],
    })
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue({
      target: { targetUserMessageId: 'user-1', userMessageIndex: 0, userMessageCount: 1 },
      conversation: { messagesRemoved: 2, removedMessageIds: ['user-1', 'assistant-1'] },
      code: { available: true, filesChanged: ['src/first.ts'], insertions: 1, deletions: 0 },
      restoreAvailable: false,
      mode: 'conversation',
    })
    const reloadHistory = vi.fn().mockResolvedValue(undefined)
    const queueComposerPrefill = vi.fn()

    useChatStore.setState({
      reloadHistory,
      queueComposerPrefill,
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            { id: 'user-1', type: 'user_text', content: '做一个页面', timestamp: 1 },
            { id: 'assistant-1', type: 'assistant_text', content: 'first done', timestamp: 2 },
          ],
        }),
      },
    })

    render(<MessageList />)

    await expandChangedFileCards()
    await screen.findByText('first.ts')
    const undoButton = screen.getByRole('button', { name: 'Undo current turn changes' })
    expect((undoButton as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(undoButton)

    const dialog = await screen.findByRole('dialog', { name: 'Undo current turn?' })
    expect(
      await within(dialog).findByText(/the files cannot be restored safely/i),
    ).toBeTruthy()
    // The code-restoring action must be gone — offering it would fail server-side.
    expect(within(dialog).queryByRole('button', { name: 'Undo current turn' })).toBeNull()

    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Roll back conversation only' }),
    )

    await waitFor(() => {
      expect(rewind).toHaveBeenCalledWith(ACTIVE_TAB, {
        targetUserMessageId: 'user-1',
        userMessageIndex: 0,
        expectedUserMessageCount: 1,
        expectedLastUserMessageId: 'user-1',
        expectedContent: '做一个页面',
        mode: 'conversation',
      })
    })
    expect(reloadHistory).toHaveBeenCalledWith(ACTIVE_TAB, expect.objectContaining({
      messages: useChatStore.getState().sessions[ACTIVE_TAB]!.messages,
      rewoundMessageId: 'user-1',
    }), { requireApplied: true })
  })

  it('hides the file-change card after a Bash-only turn completes without checkpointed files', async () => {
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'transcript-user-1',
            userMessageIndex: 0,
            userMessageCount: 1,
          },
          code: {
            available: true,
            filesChanged: [],
            insertions: 0,
            deletions: 0,
          },
          restoreAvailable: true,
          unverifiedChangeSources: ['Bash'],
        },
      ],
    })
    render(<MessageList />)

    // Drive the first turn through the same store actions and server events as
    // a live Bash-only response. The bug sits at the transition from this
    // completed turn to the checkpoint card, so assigning final messages would
    // make the regression self-consistent by construction.
    const store = useChatStore.getState()
    act(() => {
      store.sendMessage(ACTIVE_TAB, 'read the calendar')
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_start',
        blockType: 'tool_use',
        toolName: 'Bash',
        toolUseId: 'bash-only-1',
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_use_complete',
        toolName: 'Bash',
        toolUseId: 'bash-only-1',
        input: { command: 'lark-cli calendar list' },
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_result',
        toolUseId: 'bash-only-1',
        content: '',
        isError: false,
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_start',
        blockType: 'text',
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_delta',
        text: 'BASH_ONLY_DONE',
      })
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
    })

    await waitFor(() => {
      expect(sessionsApi.getTurnCheckpoints).toHaveBeenCalled()
    })
    expect(await screen.findByText('BASH_ONLY_DONE')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Undo current turn changes' })).toBeNull()
    expect(screen.queryByLabelText('Turn changed files')).toBeNull()
    expect(screen.queryByText('0 files changed')).toBeNull()
    expect(screen.queryByText(
      'Undo restores the files above; changes from Bash were not checkpointed and will remain',
    )).toBeNull()
  })

  it('rewinds a failed continue through the authoritative conversation-only target', async () => {
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    resetWorkspaceFileStatsForTests()
    vi.spyOn(sessionsApi, 'statWorkspaceFiles').mockResolvedValue({
      files: [{ path: 'src/kept.ts', state: 'file' }],
    })
    const initialChatStore = useChatStore.getInitialState()
    useChatStore.setState({
      reloadHistory: initialChatStore.reloadHistory,
      queueComposerPrefill: initialChatStore.queueComposerPrefill,
    })
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'transcript-user-first',
            userMessageIndex: 0,
            userMessageCount: 2,
          },
          code: {
            available: true,
            filesChanged: ['src/kept.ts'],
            insertions: 2,
            deletions: 0,
          },
        },
        {
          target: {
            targetUserMessageId: 'transcript-user-failed-continue',
            userMessageIndex: 1,
            userMessageCount: 2,
          },
          code: {
            available: false,
            filesChanged: [],
            insertions: 0,
            deletions: 0,
          },
          restoreAvailable: true,
        },
      ],
    })
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue({
      target: {
        targetUserMessageId: 'transcript-user-failed-continue',
        userMessageIndex: 1,
        userMessageCount: 2,
      },
      conversation: {
        messagesRemoved: 2,
        removedMessageIds: ['transcript-user-failed-continue', 'provider-error'],
      },
      code: {
        available: false,
        filesChanged: [],
        insertions: 0,
        deletions: 0,
      },
      restoreAvailable: true,
      unverifiedChangeSources: [],
      mode: 'conversation',
    })
    vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({
      messages: [
        {
          id: 'transcript-user-first',
          type: 'user',
          content: 'make a file',
          timestamp: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'transcript-assistant-first',
          type: 'assistant',
          content: 'created src/kept.ts',
          timestamp: '2026-01-01T00:00:01.000Z',
        },
      ],
    })

    render(<MessageList />)
    const store = useChatStore.getState()
    act(() => {
      store.sendMessage(ACTIVE_TAB, 'make a file')
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_start', blockType: 'text' })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_delta',
        text: 'created src/kept.ts',
      })
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })

      store.sendMessage(ACTIVE_TAB, 'continue')
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'error',
        code: 'PROVIDER_ERROR',
        message: 'Provider request failed',
      })
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
    })

    await expandChangedFileCards()
    expect(await screen.findByText('kept.ts')).toBeTruthy()
    expect(send.mock.calls.filter(([, frame]) => frame.type === 'user_message')).toHaveLength(2)
    const conversationUndo = await screen.findByRole('button', { name: 'Roll back conversation' })
    expect(screen.getByText('Provider request failed')).toBeTruthy()
    fireEvent.click(conversationUndo)

    const dialog = await screen.findByRole('dialog', { name: 'Undo current turn?' })
    expect(await within(dialog).findByText(
      'This will rewind the conversation to before this turn. Files on disk will not be changed.',
    )).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Undo current turn' })).toBeNull()
    // History renders before its checkpoint cards reload. Hold that request so
    // the assertion cannot accidentally pass on a stale card from the old turn.
    let resolveCheckpointReload!: (response: Awaited<ReturnType<typeof sessionsApi.getTurnCheckpoints>>) => void
    const checkpointReload = new Promise<Awaited<ReturnType<typeof sessionsApi.getTurnCheckpoints>>>((resolve) => {
      resolveCheckpointReload = resolve
    })
    vi.mocked(sessionsApi.getTurnCheckpoints).mockReturnValue(checkpointReload)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Roll back conversation only' }))

    await waitFor(() => {
      expect(rewind).toHaveBeenCalledWith(ACTIVE_TAB, {
        targetUserMessageId: 'transcript-user-failed-continue',
        userMessageIndex: 1,
        expectedUserMessageCount: 2,
        expectedLastUserMessageId: 'transcript-user-failed-continue',
        expectedContent: 'continue',
        mode: 'conversation',
      })
    })
    await waitFor(() => {
      const messages = useChatStore.getState().sessions[ACTIVE_TAB]?.messages ?? []
      expect(messages.some((message) => message.type === 'user_text' && message.content === 'continue')).toBe(false)
      expect(messages.some((message) => message.type === 'error')).toBe(false)
    })
    expect(screen.getByRole('link', { name: 'src/kept.ts' }).getAttribute('data-file-path')).toBe('src/kept.ts')
    expect(screen.queryByText('kept.ts')).toBeNull()
    await act(async () => {
      resolveCheckpointReload({
        checkpoints: [
          {
            target: {
              targetUserMessageId: 'transcript-user-first',
              userMessageIndex: 0,
              userMessageCount: 1,
            },
            code: {
              available: true,
              filesChanged: ['src/kept.ts'],
              insertions: 2,
              deletions: 0,
            },
          },
        ],
      })
    })
    await expandChangedFileCards()
    expect(await screen.findByText('kept.ts')).toBeTruthy()
    expect(useChatStore.getState().sessions[ACTIVE_TAB]?.composerPrefill).toMatchObject({
      text: 'continue',
    })
  })

  it('offers the lightweight conversation action for an ordinary text-only turn', async () => {
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'transcript-user-text-only',
            userMessageIndex: 0,
            userMessageCount: 1,
          },
          code: {
            available: false,
            filesChanged: [],
            insertions: 0,
            deletions: 0,
          },
          restoreAvailable: true,
        },
      ],
    })

    render(<MessageList />)
    const store = useChatStore.getState()
    act(() => {
      store.sendMessage(ACTIVE_TAB, 'explain this code')
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_start', blockType: 'text' })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_delta',
        text: 'Here is the explanation.',
      })
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
    })

    expect(await screen.findByRole('button', { name: 'Roll back conversation' })).toBeTruthy()
    expect(screen.queryByLabelText('Turn changed files')).toBeNull()
  })

  it('waits for the active text-only turn to settle before loading its rewind target', async () => {
    const getTurnCheckpoints = vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'transcript-user-running',
            userMessageIndex: 0,
            userMessageCount: 1,
          },
          code: {
            available: false,
            filesChanged: [],
            insertions: 0,
            deletions: 0,
          },
        },
      ],
    })

    render(<MessageList />)
    const store = useChatStore.getState()
    act(() => {
      store.sendMessage(ACTIVE_TAB, 'explain while running')
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_start', blockType: 'text' })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_delta',
        text: 'Partial explanation',
      })
    })

    await act(async () => {
      await Promise.resolve()
    })
    expect(getTurnCheckpoints).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Roll back conversation' })).toBeNull()

    act(() => {
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
    })
    expect(await screen.findByRole('button', { name: 'Roll back conversation' })).toBeTruthy()
  })

  it.each([{ sources: [] }, { sources: ['Bash'] }])('does not render cards for turns without file changes (sources=$sources)', async ({ sources }) => {
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'user-1',
            userMessageIndex: 0,
            userMessageCount: 2,
          },
          code: {
            available: true,
            filesChanged: ['src/first.ts'],
            insertions: 2,
            deletions: 1,
          },
        },
        {
          target: {
            targetUserMessageId: 'user-2',
            userMessageIndex: 1,
            userMessageCount: 2,
          },
          code: {
            available: true,
            filesChanged: [],
            insertions: 0,
            deletions: 0,
          },
          unverifiedChangeSources: sources,
        },
      ],
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '第一轮改文件',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: 'first done',
              timestamp: 2,
            },
            {
              id: 'user-2',
              type: 'user_text',
              content: '第二轮只解释',
              timestamp: 3,
            },
            {
              id: 'assistant-2',
              type: 'assistant_text',
              content: '我正准备查看 test123.md',
              timestamp: 4,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    const cards = await screen.findAllByLabelText('Turn changed files')
    expect(cards).toHaveLength(1)
    await expandChangedFileCards()
    expect(screen.getByText('first.ts')).toBeTruthy()
    expect(screen.queryByText('second.ts')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Roll back conversation' })).toBeNull()
    await waitFor(() => {
      expect(screen.queryByText('Markdown')).toBeNull()
    })
  })

  it('assigns changed-file output fallback to only the final assistant text in a turn', async () => {
    const generatedPath = '/private/tmp/ink-survey-philosophy.md'
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'transcript-user-1',
            userMessageIndex: 0,
            userMessageCount: 1,
          },
          workDir: '/private/tmp',
          code: {
            available: true,
            filesChanged: [generatedPath],
            insertions: 15,
            deletions: 0,
          },
        },
      ],
    })

    render(<MessageList sessionId={ACTIVE_TAB} />)
    const store = useChatStore.getState()

    act(() => {
      store.sendMessage(ACTIVE_TAB, 'Create one Markdown document')
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_start',
        blockType: 'tool_use',
        toolName: 'Skill',
        toolUseId: 'skill-1',
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_use_complete',
        toolName: 'Skill',
        toolUseId: 'skill-1',
        input: { skill: 'imagegen' },
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_result',
        toolUseId: 'skill-1',
        content: 'Launching skill: imagegen',
        isError: false,
      })
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_start', blockType: 'text' })
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_delta', text: 'SKILL_PROGRESS' })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_start',
        blockType: 'tool_use',
        toolName: 'ToolSearch',
        toolUseId: 'search-1',
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_use_complete',
        toolName: 'ToolSearch',
        toolUseId: 'search-1',
        input: { query: 'select:ImageGen' },
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_result',
        toolUseId: 'search-1',
        content: 'ImageGen',
        isError: false,
      })
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_start', blockType: 'text' })
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_delta', text: 'TOOLSEARCH_PROGRESS' })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_start',
        blockType: 'tool_use',
        toolName: 'Write',
        toolUseId: 'write-1',
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_use_complete',
        toolName: 'Write',
        toolUseId: 'write-1',
        input: { file_path: generatedPath, content: '# 墨痕测绘' },
      })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'tool_result',
        toolUseId: 'write-1',
        content: `File created successfully at: ${generatedPath}`,
        isError: false,
      })
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_start', blockType: 'text' })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_delta',
        text: `FINAL_DELIVERY\n\n\`${generatedPath}\``,
      })
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
    })

    const turnCard = await screen.findByLabelText('Turn changed files')
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Open' })).toHaveLength(1)
    })

    const firstProgressItem = screen.getByText('SKILL_PROGRESS').closest('[data-chat-render-item-key]')
    const secondProgressItem = screen.getByText('TOOLSEARCH_PROGRESS').closest('[data-chat-render-item-key]')
    const finalItem = screen.getByText('FINAL_DELIVERY').closest('[data-chat-render-item-key]')
    expect(firstProgressItem).not.toBeNull()
    expect(secondProgressItem).not.toBeNull()
    expect(finalItem).not.toBeNull()
    expect(within(firstProgressItem as HTMLElement).queryByRole('button', { name: 'Open' })).toBeNull()
    expect(within(secondProgressItem as HTMLElement).queryByRole('button', { name: 'Open' })).toBeNull()
    expect(within(finalItem as HTMLElement).getByRole('button', { name: 'Open' })).toBeTruthy()
    await expandChangedFileCards()
    expect(within(turnCard).getByText('ink-survey-philosophy.md')).toBeTruthy()
  })

  describe('output cards need the turn to have produced the file', () => {
    function mockCheckpoint(unverifiedChangeSources: string[], startedAt: number) {
      return vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
        checkpoints: [{
          target: { targetUserMessageId: 'transcript-user-1', userMessageIndex: 0, userMessageCount: 1 },
          workDir: '/private/tmp',
          code: { available: true, filesChanged: [], insertions: 0, deletions: 0 },
          unverifiedChangeSources,
          startedAt,
        }],
      })
    }

    function replyWith(text: string) {
      const store = useChatStore.getState()
      act(() => {
        store.sendMessage(ACTIVE_TAB, 'Summarise the last commits')
        store.handleServerMessage(ACTIVE_TAB, { type: 'content_start', blockType: 'text' })
        store.handleServerMessage(ACTIVE_TAB, { type: 'content_delta', text })
        store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
      })
    }

    beforeEach(() => {
      resetWorkspaceFileStatsForTests()
    })

    it('shows none for file names a read-only turn only quoted', async () => {
      // The turn ran `git log`; the reply quoted names from commit messages.
      const getTurnCheckpoints = mockCheckpoint([], Date.now())
      const statWorkspaceFiles = vi.spyOn(sessionsApi, 'statWorkspaceFiles').mockImplementation(async (_sessionId, paths) => ({
        files: paths.map((path) => ({ path, state: 'missing' as const })),
      }))

      render(<MessageList sessionId={ACTIVE_TAB} />)
      replyWith('QUOTED_NAMES 修复了 `开题报告2.docx`、`D:/资料/测试文档1.docx` 被截断的问题')

      await waitFor(() => expect(getTurnCheckpoints).toHaveBeenCalled())
      await waitFor(() => expect(statWorkspaceFiles).toHaveBeenCalled())
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
      })
      const reply = screen.getByText('QUOTED_NAMES', { exact: false }).closest('[data-chat-render-item-key]')
      expect(reply).not.toBeNull()
      expect(within(reply as HTMLElement).queryByRole('button', { name: 'Open' })).toBeNull()
      // Nothing there to open, so nothing looks openable either.
      expect(within(reply as HTMLElement).queryByRole('link')).toBeNull()
    })

    it('shows only what a shell command wrote after the turn began', async () => {
      const startedAt = Date.parse('2026-10-04T08:00:00Z')
      mockCheckpoint(['Bash'], startedAt)
      const statWorkspaceFiles = vi.spyOn(sessionsApi, 'statWorkspaceFiles').mockImplementation(async (_sessionId, paths) => ({
        files: paths.map((path) => ({
          path,
          state: 'file' as const,
          mtimeMs: path === 'out/report.docx' ? startedAt + 5_000 : startedAt - 86_400_000,
        })),
      }))

      render(<MessageList sessionId={ACTIVE_TAB} />)
      replyWith('CONVERTED 已把 `in/source.docx` 转成 `out/report.docx`')

      await waitFor(() => expect(statWorkspaceFiles).toHaveBeenCalled())
      const reply = screen.getByText('CONVERTED', { exact: false }).closest('[data-chat-render-item-key]') as HTMLElement
      await waitFor(() => expect(within(reply).getAllByRole('button', { name: 'Open' })).toHaveLength(1))
      expect(within(reply).getByText('report.docx', { selector: 'span' })).toBeTruthy()
      expect(within(reply).queryByText('source.docx', { selector: 'span' })).toBeNull()
    })
  })

  it('keeps one output card per turn when separate turns generate the same path', async () => {
    const generatedPath = '/private/tmp/repeated-report.md'
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [0, 1].map((userMessageIndex) => ({
        target: {
          targetUserMessageId: `transcript-user-${userMessageIndex + 1}`,
          userMessageIndex,
          userMessageCount: 2,
        },
        workDir: '/private/tmp',
        code: {
          available: true,
          filesChanged: [generatedPath],
          insertions: 1,
          deletions: 0,
        },
      })),
    })

    render(<MessageList sessionId={ACTIVE_TAB} />)
    const store = useChatStore.getState()

    act(() => {
      store.sendMessage(ACTIVE_TAB, 'Generate the first report')
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_start', blockType: 'text' })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_delta',
        text: 'FIRST_REPORT',
      })
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })

      store.sendMessage(ACTIVE_TAB, 'Update the same report again')
      store.handleServerMessage(ACTIVE_TAB, { type: 'content_start', blockType: 'text' })
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'content_delta',
        text: 'SECOND_REPORT',
      })
      store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
    })

    expect(await screen.findAllByLabelText('Turn changed files')).toHaveLength(2)
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Open' })).toHaveLength(2)
    })
  })

  it('keeps an inline absolute image when the turn checkpoint recorded no tracked changes', async () => {
    // Regression: Bash-written files (e.g. a PIL render at /tmp/result.png) are
    // invisible to the checkpoint, so filesChanged=[] must NOT hide the image.
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({
      checkpoints: [
        {
          target: {
            targetUserMessageId: 'user-1',
            userMessageIndex: 0,
            userMessageCount: 1,
          },
          code: {
            available: true,
            filesChanged: [],
            insertions: 0,
            deletions: 0,
          },
        },
      ],
    })

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'user-1',
              type: 'user_text',
              content: '在 /tmp 生成一张图',
              timestamp: 1,
            },
            {
              id: 'assistant-1',
              type: 'assistant_text',
              content: '已生成，保存到 /tmp/result.png（1280×800）。',
              timestamp: 2,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    // Wait for the checkpoint fetch to resolve and its state update to flush —
    // the bug only hid the image AFTER the empty checkpoint arrived.
    await waitFor(() => {
      expect(sessionsApi.getTurnCheckpoints).toHaveBeenCalled()
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByRole('img', { name: 'result.png' })).toBeTruthy()
  })

  it('shows raw startup details under translated CLI startup errors', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'error-1',
              type: 'error',
              code: 'CLI_START_FAILED',
              message:
                'CLI exited during startup (code 1): Claude Code on Windows requires git-bash (https://git-scm.com/downloads/win).',
              timestamp: 1,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.getByText('Failed to start CLI process.')).toBeTruthy()
    expect(
      screen.getByText(
        'CLI exited during startup (code 1): Claude Code on Windows requires git-bash (https://git-scm.com/downloads/win).',
      ),
    ).toBeTruthy()
  })

  it('renders business API errors in the active locale without raw English fallback', () => {
    useSettingsStore.setState({ locale: 'zh' })
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'error-1',
              type: 'error',
              code: 'invalid_request',
              businessErrorCode: 'image_unsupported',
              message:
                'This model does not support images. Continue with text, or switch to a vision-capable model and send the image again.',
              timestamp: 1,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.getByText('错误:')).toBeTruthy()
    expect(
      screen.getByText(
        '当前模型不支持图片。请继续使用文字，或切换到支持视觉的模型后重新发送图片。',
      ),
    ).toBeTruthy()
    expect(screen.queryByText(/This model does not support images/)).toBeNull()
  })

  it('blames the upstream provider for an interrupted stream and keeps the stream evidence', () => {
    useSettingsStore.setState({ locale: 'zh' })
    const raw =
      'API Error: Provider stream ended before completing the response. The upstream model provider closed the stream before the reply finished; this is not a context-limit error. (retried 10 times · 412 events · last content_block_delta · stop_reason none · message_stop missing · 1 block open · 263s)'
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'error-1',
              type: 'error',
              code: 'unknown',
              businessErrorCode: 'upstream_stream_interrupted',
              message: raw,
              timestamp: 1,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.getByText(/上游模型服务商在回复完成前断开了连接/)).toBeTruthy()
    expect(screen.getByText(/不是上下文超限/)).toBeTruthy()
    // The evidence is what tells a mid-block cut from a dropped message_stop
    // when users send a screenshot; the translation alone would hide it.
    expect(screen.getByText(raw)).toBeTruthy()
  })

  it('explains why auto-compact stopped instead of showing the English CLI text (#1544)', () => {
    useSettingsStore.setState({ locale: 'zh' })
    const raw =
      'Auto-compact is thrashing: the context refilled to the limit within 3 turns of the previous compaction, 3 times in a row.'
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'error-1',
              type: 'error',
              code: 'unknown',
              businessErrorCode: 'autocompact_thrashing',
              message: raw,
              timestamp: 1,
            },
          ],
        }),
      },
    })

    render(<MessageList />)

    expect(screen.getByText(/自动压缩已停止/)).toBeTruthy()
    expect(screen.getByText(/精简 CLAUDE.md/)).toBeTruthy()
    expect(screen.queryByText(raw)).toBeNull()
  })

  it.each([
    ['en', /too large for your provider or relay/, /removed automatically/],
    ['zh', /服务商或中转站允许的大小/, /自动移除/],
  ] as const)(
    'explains a request-too-large rejection as a provider limit and the recovery that follows (%s)',
    (locale, limit, recovery) => {
      useSettingsStore.setState({ locale })
      useChatStore.setState({
        sessions: {
          [ACTIVE_TAB]: makeSessionState({
            messages: [
              {
                id: 'error-1',
                type: 'error',
                code: 'invalid_request',
                businessErrorCode: 'request_too_large',
                message:
                  'Request too large: your provider or relay rejected it (HTTP 413). This conversation is about 24MB.',
                timestamp: 1,
              },
            ],
          }),
        },
      })

      render(<MessageList />)

      expect(screen.getByText(limit)).toBeTruthy()
      expect(screen.getByText(recovery)).toBeTruthy()
      // The old copy blamed the selected model and asked users to delete files
      // by hand, although the limit belongs to the provider and old media is
      // now dropped automatically.
      expect(screen.queryByText(/selected model|当前模型/)).toBeNull()
      expect(screen.queryByText(/Remove large files|移除大文件/)).toBeNull()
    },
  )

  it('restores opener focus without scrolling when its render item remains fully visible', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          // A prompt closes the turn, which is what gives the reply the action
          // bar this test borrows as its focus target.
          messages: [
            { id: 'user-origin', type: 'user_text', content: 'review please', timestamp: 0 },
            { id: 'assistant-origin', type: 'assistant_text', content: 'review result', timestamp: 1 },
          ],
        }),
      },
    })
    const { container } = render(<MessageList />)
    const opener = screen.getByRole('button', { name: 'Copy reply' })
    opener.id = 'origin-opener'
    const renderItem = container.querySelector<HTMLElement>('[data-chat-render-item-key="assistant-origin"]')!
    const scroller = renderItem.closest<HTMLElement>('.chat-scroll-area')!
    const scrollIntoView = vi.fn()
    Object.defineProperty(renderItem, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 500, left: 40, right: 640 } as DOMRect)
    vi.spyOn(renderItem, 'getBoundingClientRect').mockReturnValue({ top: 120, bottom: 480, left: 60, right: 620 } as DOMRect)

    await act(async () => {
      useWorkspaceStore.getState().openTarget(ACTIVE_TAB, { kind: 'file', path: 'a.ts' })
      useWorkspaceStore.getState().setOrigin(ACTIVE_TAB, {
        sourceTurnKey: 'assistant-origin',
        sourceElementId: 'origin-opener',
      })
      await Promise.resolve()
    })
    await act(async () => {
      useWorkspaceStore.getState().setLayout(ACTIVE_TAB, 'hidden')
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    })

    await waitFor(() => expect(document.activeElement).toBe(opener))
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('scrolls a render item clipped by the chat container before restoring opener focus', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            { id: 'user-clipped', type: 'user_text', content: 'review please', timestamp: 0 },
            { id: 'assistant-clipped', type: 'assistant_text', content: 'review result', timestamp: 1 },
          ],
        }),
      },
    })
    const { container } = render(<MessageList />)
    const opener = screen.getByRole('button', { name: 'Copy reply' })
    opener.id = 'clipped-origin-opener'
    const renderItem = container.querySelector<HTMLElement>('[data-chat-render-item-key="assistant-clipped"]')!
    const scroller = renderItem.closest<HTMLElement>('.chat-scroll-area')!
    const scrollIntoView = vi.fn()
    Object.defineProperty(renderItem, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 500, left: 40, right: 640 } as DOMRect)
    vi.spyOn(renderItem, 'getBoundingClientRect').mockReturnValue({ top: 80, bottom: 460, left: 60, right: 620 } as DOMRect)

    await act(async () => {
      useWorkspaceStore.getState().openTarget(ACTIVE_TAB, { kind: 'file', path: 'a.ts' })
      useWorkspaceStore.getState().setOrigin(ACTIVE_TAB, {
        sourceTurnKey: 'assistant-clipped',
        sourceElementId: 'clipped-origin-opener',
      })
      await Promise.resolve()
    })
    await act(async () => {
      useWorkspaceStore.getState().setLayout(ACTIVE_TAB, 'hidden')
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    })

    await waitFor(() => expect(document.activeElement).toBe(opener))
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
  })

  it('uses the semantic render key to remount a virtualized origin before focusing it', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          // Prompts, because this test needs an action bar on an arbitrary item
          // deep in the list as its focus target, and prompts keep theirs on
          // every message. What is under test is the remount-then-focus path,
          // which does not care which side the message came from.
          messages: Array.from({ length: 220 }, (_, index) => ({
            id: `virtual-origin-${index}`,
            type: 'user_text' as const,
            content: `virtual transcript ${index}`,
            timestamp: index,
          })),
        }),
      },
    })
    const { container } = render(<MessageList />)
    expect(container.querySelector('[data-chat-render-item-key="virtual-origin-0"]')).toBeNull()

    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    }))

    await act(async () => {
      useWorkspaceStore.getState().openTarget(ACTIVE_TAB, { kind: 'file', path: 'a.ts' })
      useWorkspaceStore.getState().setOrigin(ACTIVE_TAB, {
        sourceTurnKey: 'virtual-origin-0',
        sourceElementId: 'virtual-origin-opener',
      })
      await Promise.resolve()
    })
    await act(async () => {
      useWorkspaceStore.getState().setLayout(ACTIVE_TAB, 'hidden')
      await Promise.resolve()
    })

    // A browser runs all callbacks registered for a frame. Paging/layout
    // callbacks share the frame; callbacks they register belong to the next one.
    const advanceFrame = async (time: number) => {
      const scheduled = frames.splice(0)
      await act(async () => {
        scheduled.forEach((callback) => callback(time))
        await Promise.resolve()
      })
    }
    await advanceFrame(0)
    const restoredItem = container.querySelector<HTMLElement>('[data-chat-render-item-key="virtual-origin-0"]')
    expect(restoredItem).not.toBeNull()
    const opener = restoredItem!.querySelector<HTMLButtonElement>('[aria-label="Copy prompt"]')!
    opener.id = 'virtual-origin-opener'

    await advanceFrame(16)

    expect(document.activeElement).toBe(opener)
    expect(useWorkspaceStore.getState().getSession(ACTIVE_TAB).origin).toBeNull()
    vi.unstubAllGlobals()
  })

  it('consumes a closed-panel origin when the source conversation mounts after returning from a workbench tab', async () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            { id: 'user-return', type: 'user_text', content: 'review please', timestamp: 0 },
            { id: 'assistant-return', type: 'assistant_text', content: 'returned conversation', timestamp: 1 },
          ],
        }),
      },
    })
    useWorkspaceStore.getState().setOrigin(ACTIVE_TAB, {
      sourceTurnKey: 'assistant-return',
      sourceElementId: 'return-origin-opener',
    })
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    }))

    const { container } = render(<MessageList />)
    const opener = screen.getByRole('button', { name: 'Copy reply' })
    opener.id = 'return-origin-opener'
    const renderItem = container.querySelector<HTMLElement>('[data-chat-render-item-key="assistant-return"]')!
    const scroller = renderItem.closest<HTMLElement>('.chat-scroll-area')!
    const scrollIntoView = vi.fn()
    Object.defineProperty(renderItem, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 500, left: 40, right: 640 } as DOMRect)
    vi.spyOn(renderItem, 'getBoundingClientRect').mockReturnValue({ top: 60, bottom: 460, left: 60, right: 620 } as DOMRect)

    for (let attempt = 0; attempt < 20 && document.activeElement !== opener; attempt += 1) {
      const frame = frames.shift()
      if (!frame) break
      await act(async () => {
        frame(attempt * 16)
        await Promise.resolve()
      })
    }

    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    expect(document.activeElement).toBe(opener)
    expect(useWorkspaceStore.getState().getSession(ACTIVE_TAB).origin).toBeNull()
    vi.unstubAllGlobals()
  })
})

describe('shouldVirtualizeRenderItems', () => {
  const metric = (contentWeight: number): VirtualRenderItemMetric => ({
    signature: 'sig',
    contentWeight,
    estimatedHeight: 100,
  })

  it('virtualizes at the desktop thresholds (120 items / 120k chars)', () => {
    expect(shouldVirtualizeRenderItems(Array.from({ length: 119 }, () => metric(10)), false)).toBe(false)
    expect(shouldVirtualizeRenderItems(Array.from({ length: 120 }, () => metric(10)), false)).toBe(true)
    expect(shouldVirtualizeRenderItems([metric(119_999)], false)).toBe(false)
    expect(shouldVirtualizeRenderItems([metric(120_000)], false)).toBe(true)
  })

  it('virtualizes at half the thresholds on touch-H5, where content-visibility is disabled', () => {
    expect(shouldVirtualizeRenderItems(Array.from({ length: 59 }, () => metric(10)), true)).toBe(false)
    expect(shouldVirtualizeRenderItems(Array.from({ length: 60 }, () => metric(10)), true)).toBe(true)
    expect(shouldVirtualizeRenderItems([metric(59_999)], true)).toBe(false)
    expect(shouldVirtualizeRenderItems([metric(60_000)], true)).toBe(true)
  })

  it('defaults the touch flag from the document marker', () => {
    const metrics = Array.from({ length: 60 }, () => metric(10))
    expect(shouldVirtualizeRenderItems(metrics)).toBe(false)

    document.documentElement.setAttribute('data-touch-h5', 'true')
    try {
      expect(shouldVirtualizeRenderItems(metrics)).toBe(true)
    } finally {
      document.documentElement.removeAttribute('data-touch-h5')
    }
  })
})

describe('conversation navigation layout', () => {
  const metrics: VirtualRenderItemMetric[] = [
    { signature: 'a', contentWeight: 1, estimatedHeight: 100 },
    { signature: 'b', contentWeight: 1, estimatedHeight: 200 },
    { signature: 'c', contentWeight: 1, estimatedHeight: 300 },
  ]
  const items: ConversationNavigationItem[] = [
    { id: 'a', renderItemKey: 'a', renderIndex: 0, turnNumber: 1, preview: 'A', attachmentCount: 0 },
    { id: 'b', renderItemKey: 'b', renderIndex: 1, turnNumber: 2, preview: 'B', attachmentCount: 0 },
    { id: 'c', renderItemKey: 'c', renderIndex: 2, turnNumber: 3, preview: 'C', attachmentCount: 0 },
  ]

  it('uses measured heights when calculating transcript offsets', () => {
    const offsets = buildVirtualItemOffsets(
      ['a', 'b', 'c'],
      metrics,
      new Map([['b', 250]]),
    )

    expect(offsets).toEqual([0, 100, 350, 650])
  })

  it('selects the last navigation item above the viewport reading anchor', () => {
    const offsets = [0, 100, 350, 650]

    expect(getActiveConversationNavigationItemId(items, offsets, 0, 300)).toBe('a')
    expect(getActiveConversationNavigationItemId(items, offsets, 0, 600)).toBe('a')
    expect(getActiveConversationNavigationItemId(items, offsets, 120, 300)).toBe('b')
    expect(getActiveConversationNavigationItemId(items, offsets, 330, 300)).toBe('c')
  })

  it('places navigation targets near the upper reading anchor and clamps the range', () => {
    const offsets = [0, 100, 350, 650]

    expect(getConversationNavigationTargetScrollTop(items[0]!, offsets, 400, 650)).toBe(0)
    expect(getConversationNavigationTargetScrollTop(items[2]!, offsets, 400, 650)).toBe(250)
  })

  it('does not render the desktop conversation rail in the mobile chat layout', () => {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: makeConversationNavigationMessages(),
        }),
      },
    })

    const { rerender } = render(<MessageList />)
    expect(screen.getByRole('navigation', { name: 'Conversation navigation' })).toBeTruthy()

    rerender(<MessageList mobileLayout />)
    expect(screen.queryByRole('navigation', { name: 'Conversation navigation' })).toBeNull()
  })
})

describe('workspace panel origin visibility', () => {
  it('does not request scrolling when the render item is fully visible in the chat scroller', () => {
    const scroller = document.createElement('div')
    scroller.className = 'chat-scroll-area'
    const item = document.createElement('div')
    scroller.append(item)
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 500, left: 40, right: 640 } as DOMRect)
    vi.spyOn(item, 'getBoundingClientRect').mockReturnValue({ top: 120, bottom: 480, left: 60, right: 620 } as DOMRect)

    expect(isRenderItemFullyVisibleInChatScroller(item)).toBe(true)
  })

  it('detects an item clipped by its chat scroller even while inside the window viewport', () => {
    const scroller = document.createElement('div')
    scroller.className = 'chat-scroll-area'
    const item = document.createElement('div')
    scroller.append(item)
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 500, left: 40, right: 640 } as DOMRect)
    vi.spyOn(item, 'getBoundingClientRect').mockReturnValue({ top: 80, bottom: 460, left: 60, right: 620 } as DOMRect)

    expect(isRenderItemFullyVisibleInChatScroller(item)).toBe(false)
  })
})

describe('virtual height estimates', () => {
  // jsdom has no layout, so the virtualizer's estimates are never exercised by
  // the rendering tests — a stale constant here shows up only as a long real
  // transcript jumping under the reader on scroll-up. These pin the ordering and
  // the ceiling instead of exact pixels, so they survive retuning but not a
  // constant left behind by a density change.
  const itemFor = (message: UIMessage) => ({ kind: 'message' as const, message })

  const oneLineReply = itemFor({
    id: 'reply-1', type: 'assistant_text', content: 'Waiting on #10.', timestamp: 1,
  })
  const collapsedActivity = buildRenderModel([
    { id: 'tool-1', type: 'tool_use', toolName: 'Bash', toolUseId: 'bash-1', input: { command: 'npx xo' }, timestamp: 1 },
    { id: 'think-1', type: 'thinking', content: 'Check the lint spread.', timestamp: 2 },
  ]).renderItems[0]!

  it('orders a collapsed run under a one-line reply under a prompt with attachments', () => {
    const promptWithAttachments = itemFor({
      id: 'user-1',
      type: 'user_text',
      content: 'Look at this',
      timestamp: 1,
      attachments: [{ type: 'image', name: 'shot.png' }],
    })

    expect(estimateRenderItemHeight(collapsedActivity))
      .toBeLessThan(estimateRenderItemHeight(oneLineReply))
    expect(estimateRenderItemHeight(oneLineReply))
      .toBeLessThan(estimateRenderItemHeight(promptWithAttachments))
  })

  it('keeps a one-line reply under 80px now that the card is gone', () => {
    expect(estimateRenderItemHeight(oneLineReply)).toBeLessThan(80)
  })

  it('never estimates below the clamp that also floors measured heights', () => {
    // VIRTUAL_MIN_ITEM_HEIGHT is applied to the ResizeObserver's reading too, so
    // it has to stay under the shortest real item or that row is recorded too
    // tall permanently.
    expect(estimateRenderItemHeight(collapsedActivity)).toBeGreaterThan(24)
  })
})

describe('turn rail positions', () => {
  /** Rail positions for a transcript, driven through the real render model. */
  const railFor = (messages: UIMessage[], hasTrailingStreamingItem = false) =>
    buildTurnRailPositions(buildRenderModel(messages).renderItems, { hasTrailingStreamingItem })

  it('runs one rail from the first response to the last, breaking at each prompt', () => {
    const positions = railFor([
      { id: 'user-1', type: 'user_text', content: 'Fix the lint', timestamp: 1 },
      { id: 'think-1', type: 'thinking', content: 'Check the call sites.', timestamp: 2 },
      { id: 'tool-1', type: 'tool_use', toolName: 'Bash', toolUseId: 'bash-1', input: { command: 'npx xo' }, timestamp: 3 },
      { id: 'reply-1', type: 'assistant_text', content: 'Dispatched release-engineer.', timestamp: 4 },
      { id: 'user-2', type: 'user_text', content: 'And the rest?', timestamp: 5 },
      { id: 'reply-2', type: 'assistant_text', content: 'Only two files left.', timestamp: 6 },
    ])

    // The thinking + tool run collapses into one activity group, so the first
    // turn renders as [group, reply] and the second as a lone reply.
    expect(positions).toEqual(['none', 'start', 'end', 'none', 'solo'])
  })

  it('keeps a team card inside the turn that dispatched it', () => {
    const positions = railFor([
      { id: 'user-1', type: 'user_text', content: 'Build it with a team', timestamp: 1 },
      {
        id: 'tool-create',
        type: 'tool_use',
        toolName: 'TeamCreate',
        toolUseId: 'team-1',
        input: { name: 'pqueue-hardening' },
        timestamp: 2,
      },
      { id: 'reply-1', type: 'assistant_text', content: 'Team is up.', timestamp: 3 },
    ])

    // `team_card` is the one render item that is neither a message nor a tool
    // group, so it is the one that could silently fall out of the turn walk and
    // take the spacing with it. It is a response like any other.
    expect(positions).toEqual(['none', 'start', 'end'])
  })

  it('marks a turn that produced a single item as solo, not start', () => {
    const positions = railFor([
      { id: 'user-1', type: 'user_text', content: 'Status?', timestamp: 1 },
      { id: 'reply-1', type: 'assistant_text', content: 'Still waiting on #10.', timestamp: 2 },
    ])

    expect(positions).toEqual(['none', 'solo'])
  })

  it('leaves the run open for the streaming reply to cap', () => {
    const messages: UIMessage[] = [
      { id: 'user-1', type: 'user_text', content: 'Fix the lint', timestamp: 1 },
      { id: 'tool-1', type: 'tool_use', toolName: 'Bash', toolUseId: 'bash-1', input: { command: 'npx xo' }, timestamp: 2 },
      { id: 'reply-1', type: 'assistant_text', content: 'One file left.', timestamp: 3 },
    ]

    // Settled: the last transcript item caps the rail itself.
    expect(railFor(messages, false)).toEqual(['none', 'start', 'end'])
    // Streaming: the live reply renders below the window and becomes the cap, so
    // no transcript item may close the line or it breaks right where the reader
    // is watching it grow.
    expect(railFor(messages, true)).toEqual(['none', 'start', 'middle'])
  })

  it('breaks the rail at a pending prompt even though turn attribution does not', () => {
    // A member session echoes the prompt with `pending: true`. The three turn
    // walks skip those so a checkpoint keeps its owner, but it still renders as a
    // right-aligned bubble — the line has to stop at a visible bubble.
    const positions = railFor([
      { id: 'user-1', type: 'user_text', content: 'Review the diff', timestamp: 1 },
      { id: 'reply-1', type: 'assistant_text', content: 'On it.', timestamp: 2 },
      { id: 'user-2', type: 'user_text', content: 'Review the diff', timestamp: 3, pending: true },
      { id: 'reply-2', type: 'assistant_text', content: 'Two findings.', timestamp: 4 },
    ])

    expect(positions).toEqual(['none', 'solo', 'none', 'solo'])
  })

  it('rails a transcript that opens without a prompt', () => {
    // Resumed history can start mid-turn; the response still deserves a line.
    const positions = railFor([
      { id: 'reply-1', type: 'assistant_text', content: 'Picking up where we left off.', timestamp: 1 },
      { id: 'reply-2', type: 'assistant_text', content: 'Two files left.', timestamp: 2 },
    ])

    expect(positions).toEqual(['start', 'end'])
  })

  it('gives an empty transcript no rail and lets a streaming reply stand alone', () => {
    expect(railFor([])).toEqual([])
    expect(trailingStreamingRailPosition([])).toBe('solo')
  })

  it('caps an open run with the streaming reply and stands alone after a fresh prompt', () => {
    expect(trailingStreamingRailPosition(['none', 'start', 'middle'])).toBe('end')
    expect(trailingStreamingRailPosition(['none', 'start'])).toBe('end')
    // The user just sent: nothing has landed under the new prompt yet.
    expect(trailingStreamingRailPosition(['none', 'solo', 'none'])).toBe('solo')
  })
})

describe('Agent Teams chat projection', () => {
  afterEach(() => {
    act(() => useTeamStore.getState().clearTeam())
    vi.restoreAllMocks()
  })

  function renderedToolUseIds(messages: UIMessage[], options?: Parameters<typeof buildRenderModel>[2]) {
    return buildRenderModel(messages, null, options).renderItems.flatMap((item) => (
      item.kind === 'tool_group' ? item.toolCalls.map((toolCall) => toolCall.toolUseId) : []
    ))
  }

  function sendMessageRun(
    id: string,
    result: unknown,
    isError = false,
    input: unknown = { to: 'worker', message: 'Review task #2' },
  ): UIMessage[] {
    return [
      {
        id: `tool-${id}`,
        type: 'tool_use',
        toolName: 'SendMessage',
        toolUseId: id,
        input,
        timestamp: 1,
      },
      {
        id: `result-${id}`,
        type: 'tool_result',
        toolUseId: id,
        content: result,
        isError,
        timestamp: 2,
      },
    ]
  }

  it('hides a successful routed teammate message only in a lead workbench session', () => {
    const messages = sendMessageRun('team-message', {
      routing: {
        sender: 'team-lead',
        target: 'worker',
        content: 'Review task #2',
      },
    })

    expect(buildRenderModel(messages).renderItems).toHaveLength(1)
    const lead = buildRenderModel(messages, null, {
      hideTeamCoordinationTools: true,
      teamMemberNames: new Set(['worker']),
      teamName: 'audit-team',
    })
    expect(lead.renderItems).toEqual([
      expect.objectContaining({ kind: 'team_card', coordinationToolCalls: [messages[0]] }),
    ])
  })

  it('hides successful team messages from their real input shape when the transport omits routing', () => {
    const direct = sendMessageRun('direct', 'Message sent to worker inbox')
    const broadcast = sendMessageRun('broadcast', 'Message broadcast to 4 teammates', false, {
      to: '*',
      message: 'Start the dependency graph',
    })
    const messages = [...direct, ...broadcast]

    const lead = buildRenderModel(messages, null, {
      hideTeamCoordinationTools: true,
      teamMemberNames: new Set(['worker']),
      teamName: 'audit-team',
    })
    expect(lead.renderItems).toEqual([
      expect.objectContaining({ kind: 'team_card', coordinationToolCalls: [direct[0], broadcast[0]] }),
    ])
  })

  it('keeps ordinary agent continuation and failed team SendMessage calls visible', () => {
    const ordinary = sendMessageRun(
      'ordinary',
      'Message queued to async agent a1',
      false,
      { to: 'async-agent-a1', message: 'Continue' },
    )
    const failed = sendMessageRun('failed', {
      routing: { sender: 'team-lead', target: 'missing-worker' },
    }, true)

    expect(buildRenderModel(ordinary, null, {
      hideTeamCoordinationTools: true,
      teamMemberNames: new Set(['worker']),
    }).renderItems).toHaveLength(1)
    expect(buildRenderModel(failed, null, {
      hideTeamCoordinationTools: true,
    }).renderItems).toHaveLength(1)
  })

  it('stops using a historical Team roster after delete when a same-name direct Agent is messaged', () => {
    const messages: UIMessage[] = [
      {
        id: 'create-tool', type: 'tool_use', toolName: 'TeamCreate', toolUseId: 'create',
        input: { team_name: 'audit-team' }, timestamp: 1,
      },
      {
        id: 'create-result', type: 'tool_result', toolUseId: 'create',
        content: { success: true, team_name: 'audit-team' }, isError: false, timestamp: 2,
      },
      {
        id: 'team-message-tool', type: 'tool_use', toolName: 'SendMessage', toolUseId: 'team-message',
        input: { to: 'reviewer', message: 'Finish the Team review' }, timestamp: 3,
      },
      {
        id: 'team-message-result', type: 'tool_result', toolUseId: 'team-message',
        content: 'Message sent to reviewer inbox', isError: false, timestamp: 4,
      },
      {
        id: 'delete-tool', type: 'tool_use', toolName: 'TeamDelete', toolUseId: 'delete',
        input: {}, timestamp: 5,
      },
      {
        id: 'delete-result', type: 'tool_result', toolUseId: 'delete',
        content: { success: true, team_name: 'audit-team' }, isError: false, timestamp: 6,
      },
      {
        id: 'direct-agent-tool', type: 'tool_use', toolName: 'Agent', toolUseId: 'direct-agent',
        input: { name: 'reviewer', description: 'Continue as an ordinary SubAgent' }, timestamp: 7,
      },
      {
        id: 'direct-agent-result', type: 'tool_result', toolUseId: 'direct-agent',
        content: { status: 'completed', agentId: 'direct-reviewer' }, isError: false, timestamp: 8,
      },
      {
        id: 'direct-message-tool', type: 'tool_use', toolName: 'SendMessage', toolUseId: 'direct-message',
        input: { to: 'reviewer', message: 'Continue the direct review' }, timestamp: 9,
      },
      {
        id: 'direct-message-result', type: 'tool_result', toolUseId: 'direct-message',
        content: 'Message queued for delivery to reviewer at its next tool round.',
        isError: false,
        timestamp: 10,
      },
    ]

    const options = {
      hideTeamCoordinationTools: true,
      teamMemberNames: new Set(['reviewer']),
      teamName: 'audit-team',
    }
    const model = buildRenderModel(messages, null, options)
    const teamCards = model.renderItems.filter((item) => item.kind === 'team_card')

    expect(teamCards).toHaveLength(1)
    expect(teamCards[0]).toMatchObject({
      teamName: 'audit-team',
      endedAt: 5,
      coordinationToolCalls: [
        expect.objectContaining({ toolUseId: 'team-message' }),
        expect.objectContaining({ toolUseId: 'delete' }),
      ],
    })
    expect(renderedToolUseIds(messages, options)).toEqual([
      'direct-agent',
      'direct-message',
    ])
  })

  it('replaces the TeamCreate call with a team card at the point the team was formed', () => {
    const messages: UIMessage[] = [
      { id: 'user-1', type: 'user_text', content: 'Audit the queue', timestamp: 1 },
      {
        id: 'tool-create',
        type: 'tool_use',
        toolName: 'TeamCreate',
        toolUseId: 'create-1',
        input: { team_name: 'audit-team' },
        timestamp: 2,
      },
      {
        id: 'result-create',
        type: 'tool_result',
        toolUseId: 'create-1',
        content: '{"team_name":"audit-team","lead_agent_id":"team-lead@audit-team"}',
        isError: false,
        timestamp: 3,
      },
      { id: 'assistant-1', type: 'assistant_text', content: 'Team is up.', timestamp: 4 },
    ]

    const lead = buildRenderModel(messages, null, { hideTeamCoordinationTools: true })
    expect(lead.renderItems.map((item) => item.kind))
      .toEqual(['message', 'team_card', 'message'])
    // The card sits where the call was, not appended at the end — scrolling
    // back must still show that this turn handed work to a team.
    expect(lead.renderItems[1]).toMatchObject({ kind: 'team_card', id: 'team-card-tool-create' })

    // An ordinary session with no workbench keeps the raw tool call.
    expect(buildRenderModel(messages).renderItems.map((item) => item.kind))
      .toEqual(['message', 'tool_group', 'message'])
  })

  it('projects team orchestration into the team card without hiding ordinary tools', () => {
    const tool = (
      id: string,
      toolName: string,
      input: unknown,
      timestamp: number,
    ): UIMessage => ({
      id: `tool-${id}`,
      type: 'tool_use',
      toolName,
      toolUseId: id,
      input,
      timestamp,
    })
    const result = (
      id: string,
      content: unknown,
      timestamp: number,
      isError = false,
    ): UIMessage => ({
      id: `result-${id}`,
      type: 'tool_result',
      toolUseId: id,
      content,
      isError,
      timestamp,
    })
    const messages: UIMessage[] = [
      tool('pre-task', 'TaskCreate', { subject: 'Operator todo' }, 1),
      result('pre-task', 'Task #1 created successfully', 2),
      tool('create-team', 'TeamCreate', { team_name: 'audit-team' }, 3),
      result('create-team', { team_name: 'audit-team' }, 4),
      tool('team-task', 'TaskCreate', { subject: 'Review API' }, 5),
      result('team-task', 'Task #1 created successfully', 6),
      tool('team-update', 'TaskUpdate', { taskId: '1', owner: 'reviewer' }, 7),
      result('team-update', 'Task #1 updated successfully', 8),
      tool('team-agent', 'Agent', {
        description: 'Review API',
        name: 'reviewer',
        team_name: 'audit-team',
      }, 9),
      result('team-agent', { status: 'teammate_spawned', name: 'reviewer', team_name: 'audit-team' }, 10),
      tool('direct-agent', 'Agent', { description: 'Check an unrelated question' }, 11),
      result('direct-agent', 'agentId: direct-1', 12),
      tool('team-message', 'SendMessage', { to: 'reviewer', message: 'Start task #1' }, 13),
      result('team-message', 'Message sent to reviewer inbox', 14),
      tool('failed-update', 'TaskUpdate', { taskId: 'missing', status: 'completed' }, 15),
      result('failed-update', 'Task missing not found', 16, true),
      tool('failed-team-agent', 'Agent', {
        description: 'Spawn missing teammate',
        name: 'missing',
        team_name: 'audit-team',
      }, 17),
      result('failed-team-agent', 'Agent spawn failed', 18, true),
      tool('delete-team', 'TeamDelete', {}, 19),
      result('delete-team', { success: true, team_name: 'audit-team' }, 20),
      tool('post-task', 'TaskCreate', { subject: 'Operator follow-up' }, 21),
      result('post-task', 'Task #2 created successfully', 22),
      tool('post-agent', 'Agent', { description: 'Summarize the follow-up' }, 23),
      result('post-agent', 'agentId: direct-2', 24),
    ]

    const model = buildRenderModel(messages, null, {
      hideTeamCoordinationTools: true,
      teamMemberNames: new Set(['reviewer']),
    })

    expect(renderedToolUseIds(messages, {
      hideTeamCoordinationTools: true,
      teamMemberNames: new Set(['reviewer']),
    })).toEqual([
      'pre-task',
      'direct-agent',
      'failed-update',
      'failed-team-agent',
      'post-task',
      'post-agent',
    ])
    const teamCards = model.renderItems.filter((item) => item.kind === 'team_card')
    expect(teamCards).toHaveLength(1)
    expect(teamCards[0]).toMatchObject({
      teamName: 'audit-team',
      endedAt: 19,
      coordinationToolCalls: [
        expect.objectContaining({ toolUseId: 'team-task' }),
        expect.objectContaining({ toolUseId: 'team-update' }),
        expect.objectContaining({ toolUseId: 'team-agent' }),
        expect.objectContaining({ toolUseId: 'team-message' }),
        expect.objectContaining({ toolUseId: 'delete-team' }),
      ],
    })
    // Projection removes duplicate UI only. The raw audit result remains
    // available to the transcript/store and the workbench owns its presentation.
    expect(model.toolResultMap.get('team-task')?.content).toBe('Task #1 created successfully')
    expect(messages).toHaveLength(24)
  })

  it('does not enter Team scope when TeamCreate returns success false', () => {
    const messages: UIMessage[] = [
      {
        id: 'create-tool', type: 'tool_use', toolName: 'TeamCreate', toolUseId: 'create',
        input: { team_name: 'failed-team' }, timestamp: 1,
      },
      {
        id: 'create-result', type: 'tool_result', toolUseId: 'create',
        content: { success: false, error: 'already exists' }, isError: false, timestamp: 2,
      },
      {
        id: 'task-tool', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'task',
        input: { subject: 'Main-session task' }, timestamp: 3,
      },
    ]

    expect(renderedToolUseIds(messages, {
      hideTeamCoordinationTools: true,
    })).toEqual(['create', 'task'])
    expect(buildRenderModel(messages, null, {
      hideTeamCoordinationTools: true,
    }).renderItems.some(item => item.kind === 'team_card')).toBe(false)
  })

  it('ends a team the host removed once the lead creates its next one', () => {
    // A cancelled or ended plan is removed by the desktop, so no TeamDelete
    // marks it; a lead still leads one team at a time.
    const create = (name: string, at: number): UIMessage[] => [
      { id: `${name}-tool`, type: 'tool_use', toolName: 'TeamCreate', toolUseId: name, input: { team_name: name }, timestamp: at },
      { id: `${name}-result`, type: 'tool_result', toolUseId: name, content: { team_name: name }, isError: false, timestamp: at + 1 },
    ]
    const cards = buildRenderModel([...create('first-team', 1), ...create('second-team', 5)], null, {
      hideTeamCoordinationTools: true,
    }).renderItems.filter(item => item.kind === 'team_card')

    expect(cards).toMatchObject([
      { teamName: 'first-team', endedAt: 5 },
      { teamName: 'second-team' },
    ])
    expect(cards[1]).not.toHaveProperty('endedAt')
  })

  it('keeps Team scope active when TeamDelete returns success false', () => {
    const messages: UIMessage[] = [
      {
        id: 'create-tool', type: 'tool_use', toolName: 'TeamCreate', toolUseId: 'create',
        input: { team_name: 'audit-team' }, timestamp: 1,
      },
      {
        id: 'create-result', type: 'tool_result', toolUseId: 'create',
        content: { success: true }, isError: false, timestamp: 2,
      },
      {
        id: 'delete-tool', type: 'tool_use', toolName: 'TeamDelete', toolUseId: 'delete',
        input: {}, timestamp: 3,
      },
      {
        id: 'delete-result', type: 'tool_result', toolUseId: 'delete',
        content: { success: false, team_name: 'audit-team', error: 'still running' }, isError: false, timestamp: 4,
      },
      {
        id: 'task-tool', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'task',
        input: { subject: 'Shared Team task' }, timestamp: 5,
      },
    ]

    expect(renderedToolUseIds(messages, {
      hideTeamCoordinationTools: true,
    })).toEqual(['delete'])
  })

  it('never renders an identity-unknown pending Agent as a SubAgent during a team lifecycle', () => {
    vi.useFakeTimers()
    const sessionId = 'team-transcript-stream'
    useChatStore.setState({
      sessions: { [sessionId]: makeSessionState() },
    })
    const store = useChatStore.getState()
    const renderedIds = () => renderedToolUseIds(
      useChatStore.getState().sessions[sessionId]?.messages ?? [],
      { hideTeamCoordinationTools: true },
    )

    store.handleServerMessage(sessionId, {
      type: 'content_start', blockType: 'tool_use', toolName: 'TeamCreate', toolUseId: 'create-team',
    })
    store.handleServerMessage(sessionId, {
      type: 'tool_use_complete',
      toolName: 'TeamCreate',
      toolUseId: 'create-team',
      input: { team_name: 'audit-team' },
    })
    store.handleServerMessage(sessionId, {
      type: 'tool_result',
      toolUseId: 'create-team',
      content: { team_name: 'audit-team' },
      isError: false,
    })

    store.handleServerMessage(sessionId, {
      type: 'content_start', blockType: 'tool_use', toolName: 'Agent', toolUseId: 'team-agent',
    })
    store.handleServerMessage(sessionId, {
      type: 'content_delta', toolInput: '{"description":"Review API","name":',
    })
    vi.advanceTimersByTime(60)

    expect(useChatStore.getState().sessions[sessionId]?.messages).toContainEqual(
      expect.objectContaining({
        type: 'tool_use',
        toolUseId: 'team-agent',
        input: { description: 'Review API' },
        isPending: true,
      }),
    )
    expect(renderedIds()).toEqual([])

    store.handleServerMessage(sessionId, {
      type: 'tool_use_complete',
      toolName: 'Agent',
      toolUseId: 'team-agent',
      input: { description: 'Review API', name: 'reviewer', team_name: 'audit-team' },
    })
    store.handleServerMessage(sessionId, {
      type: 'tool_result',
      toolUseId: 'team-agent',
      content: { status: 'teammate_spawned', name: 'reviewer', team_name: 'audit-team' },
      isError: false,
    })
    expect(renderedIds()).toEqual([])

    store.handleServerMessage(sessionId, {
      type: 'content_start', blockType: 'tool_use', toolName: 'Agent', toolUseId: 'direct-agent',
    })
    store.handleServerMessage(sessionId, {
      type: 'content_delta', toolInput: '{"description":"Check an unrelated question"',
    })
    vi.advanceTimersByTime(60)
    expect(renderedIds()).toEqual([])

    store.handleServerMessage(sessionId, {
      type: 'tool_use_complete',
      toolName: 'Agent',
      toolUseId: 'direct-agent',
      input: { description: 'Check an unrelated question' },
    })
    expect(renderedIds()).toEqual(['direct-agent'])

    vi.runOnlyPendingTimers()
    vi.useRealTimers()
  })

  it('uses a team lifecycle window only when compacted history omits TeamCreate', () => {
    const messages: UIMessage[] = [
      {
        id: 'pre-task', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'pre-task',
        input: { subject: 'Before team' }, timestamp: 90,
      },
      {
        id: 'team-task', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'team-task',
        input: { subject: 'Team task' }, timestamp: 150,
      },
      {
        id: 'post-task', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'post-task',
        input: { subject: 'After team' }, timestamp: 210,
      },
    ]

    expect(renderedToolUseIds(messages, {
      hideTeamCoordinationTools: true,
      teamTaskWindows: [{ startedAt: 100, endedAt: 200 }],
      teamName: 'audit-team',
    })).toEqual(['pre-task', 'post-task'])
    expect(renderedToolUseIds(messages)).toEqual(['pre-task', 'team-task', 'post-task'])
  })

  it('lets a durable end close an explicit TeamCreate when TeamDelete was compacted', () => {
    const messages: UIMessage[] = [
      {
        id: 'create-tool', type: 'tool_use', toolName: 'TeamCreate', toolUseId: 'create',
        input: { team_name: 'audit-team' }, timestamp: 100,
      },
      {
        id: 'create-result', type: 'tool_result', toolUseId: 'create',
        content: { success: true }, isError: false, timestamp: 101,
      },
      {
        id: 'team-task', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'team-task',
        input: { subject: 'Inside lifecycle' }, timestamp: 150,
      },
      {
        id: 'post-task', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'post-task',
        input: { subject: 'After lifecycle' }, timestamp: 250,
      },
    ]

    expect(renderedToolUseIds(messages, {
      hideTeamCoordinationTools: true,
      teamTaskWindows: [{ startedAt: 100, endedAt: 200 }],
      teamName: 'audit-team',
    })).toEqual(['post-task'])
  })

  it('uses a newer durable Team window after an older explicit TeamDelete', () => {
    const messages: UIMessage[] = [
      {
        id: 'old-delete', type: 'tool_use', toolName: 'TeamDelete', toolUseId: 'old-delete',
        input: {}, timestamp: 90,
      },
      {
        id: 'old-delete-result', type: 'tool_result', toolUseId: 'old-delete',
        content: { success: true, team_name: 'old-team' }, isError: false, timestamp: 91,
      },
      {
        id: 'team-task', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'team-task',
        input: { subject: 'Compacted new Team task' }, timestamp: 150,
      },
      {
        id: 'post-task', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'post-task',
        input: { subject: 'After compacted Team' }, timestamp: 250,
      },
    ]

    const options = {
      hideTeamCoordinationTools: true,
      teamTaskWindows: [{ startedAt: 100, endedAt: 200 }],
      teamName: 'audit-team',
      teamStartedAt: 100,
    }
    expect(renderedToolUseIds(messages, options)).toEqual(['post-task'])
    expect(buildRenderModel(messages, null, options).renderItems.filter(
      (item) => item.kind === 'team_card',
    )).toEqual([
      expect.objectContaining({
        teamName: 'old-team',
        endedAt: 90,
        coordinationToolCalls: [expect.objectContaining({ toolUseId: 'old-delete' })],
      }),
      expect.objectContaining({
        teamName: 'audit-team',
        startedAt: 100,
        coordinationToolCalls: [expect.objectContaining({ toolUseId: 'team-task' })],
      }),
    ])
  })

  it('starts a new audit card when a compacted Team lifecycle follows an explicit delete', () => {
    const messages: UIMessage[] = [
      {
        id: 'old-create', type: 'tool_use', toolName: 'TeamCreate', toolUseId: 'old-create',
        input: { team_name: 'old-team' }, timestamp: 10,
      },
      {
        id: 'old-create-result', type: 'tool_result', toolUseId: 'old-create',
        content: { success: true, team_name: 'old-team' }, isError: false, timestamp: 11,
      },
      {
        id: 'old-delete', type: 'tool_use', toolName: 'TeamDelete', toolUseId: 'old-delete',
        input: {}, timestamp: 20,
      },
      {
        id: 'old-delete-result', type: 'tool_result', toolUseId: 'old-delete',
        content: { success: true, team_name: 'old-team' }, isError: false, timestamp: 21,
      },
      {
        id: 'new-team-task', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'new-team-task',
        input: { subject: 'Task from compacted new Team' }, timestamp: 150,
      },
    ]

    const model = buildRenderModel(messages, null, {
      hideTeamCoordinationTools: true,
      teamTaskWindows: [{ startedAt: 100, endedAt: 200 }],
      teamName: 'new-team',
      teamStartedAt: 100,
    })
    const cards = model.renderItems.filter((item) => item.kind === 'team_card')

    expect(cards).toHaveLength(2)
    expect(cards[0]).toMatchObject({
      teamName: 'old-team',
      startedAt: 10,
      endedAt: 20,
      coordinationToolCalls: [expect.objectContaining({ toolUseId: 'old-delete' })],
    })
    expect(cards[1]).toMatchObject({
      teamName: 'new-team',
      startedAt: 100,
      coordinationToolCalls: [expect.objectContaining({ toolUseId: 'new-team-task' })],
    })
  })

  it('uses the successful TeamCreate identity and never substitutes the current Team for an explicit old scope', () => {
    const createMessages: UIMessage[] = [
      {
        id: 'create-tool', type: 'tool_use', toolName: 'TeamCreate', toolUseId: 'create',
        input: { team_name: 'requested-name' }, timestamp: 10,
      },
      {
        id: 'create-result', type: 'tool_result', toolUseId: 'create',
        content: { success: true, team_name: 'requested-name-2' }, isError: false, timestamp: 11,
      },
    ]
    const createdCard = buildRenderModel(createMessages, null, {
      hideTeamCoordinationTools: true,
    }).renderItems.find((item) => item.kind === 'team_card')
    expect(createdCard).toMatchObject({
      teamName: 'requested-name-2',
      startedAt: 10,
    })

    const explicitOldScope = buildRenderModel([{
      id: 'old-agent', type: 'tool_use', toolName: 'Agent', toolUseId: 'old-agent',
      input: { name: 'reviewer', team_name: 'old-team', description: 'Review the old run' },
      timestamp: 150,
    }], null, {
      hideTeamCoordinationTools: true,
      teamName: 'new-team',
      teamStartedAt: 200,
    }).renderItems.find((item) => item.kind === 'team_card')
    expect(explicitOldScope).toMatchObject({
      teamName: 'old-team',
      startedAt: 150,
      coordinationToolCalls: [expect.objectContaining({ toolUseId: 'old-agent' })],
    })
  })

  it('uses synchronous Team lifecycle ownership before the first workbench snapshot resolves', async () => {
    const read = vi.spyOn(teamsApi, 'getWorkbenchForSession').mockRejectedValue(new Error('unexpected lookup'))
    let resolveWorkbench!: (snapshot: Awaited<ReturnType<typeof teamsApi.getWorkbench>>) => void
    vi.spyOn(teamsApi, 'get').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(teamsApi, 'getWorkbench').mockImplementation(() => new Promise((resolve) => {
      resolveWorkbench = resolve
    }))
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'task-tool', type: 'tool_use', toolName: 'TaskCreate', toolUseId: 'team-task',
              input: { subject: 'Never flash this Team task' }, timestamp: 102,
            },
            {
              id: 'agent-tool', type: 'tool_use', toolName: 'Agent', toolUseId: 'team-agent',
              input: { description: 'Never flash this teammate', name: 'reviewer' },
              timestamp: 103, isPending: true,
            },
            {
              id: 'message-tool', type: 'tool_use', toolName: 'SendMessage', toolUseId: 'team-message',
              input: { to: 'reviewer', message: 'Never flash this Team message' },
              timestamp: 104, isPending: false,
            },
          ],
        }),
      },
    })

    act(() => {
      useTeamStore.getState().handleTeamCreated('audit-team', ACTIVE_TAB, { createdAt: 100 })
    })
    render(<MessageList sessionId={ACTIVE_TAB} />)

    const pendingCard = screen.getByTestId('agent-teams-inline-card')
    const audit = screen.getByTestId('agent-teams-coordination-audit')
    expect((pendingCard as HTMLButtonElement).disabled).toBe(true)
    expect(within(audit).getByText('Never flash this Team task')).toBeTruthy()
    expect(within(audit).getByText(/Never flash this teammate/)).toBeTruthy()
    expect(within(audit).getByText(/Never flash this Team message/)).toBeTruthy()
    expect(screen.getAllByText('Never flash this Team task')).toHaveLength(1)
    expect(screen.getAllByText(/Never flash this teammate/)).toHaveLength(1)
    expect(screen.getAllByText(/Never flash this Team message/)).toHaveLength(1)
    expect(useTeamStore.getState().workbenchesBySession[ACTIVE_TAB]).toBeUndefined()

    await act(async () => {
      resolveWorkbench({
        version: 'snapshot-v1',
        generatedAt: new Date(110).toISOString(),
        team: {
          name: 'audit-team',
          leadSessionId: ACTIVE_TAB,
          leadAgentId: 'team-lead@audit-team',
          createdAt: '100',
          members: [{
            agentId: 'team-lead@audit-team', name: 'team-lead', role: 'lead', status: 'running',
          }],
        },
        tasks: [],
        messages: [],
      })
      await Promise.resolve()
    })

    await waitFor(() => expect(
      (screen.getByTestId('agent-teams-inline-card') as HTMLButtonElement).disabled,
    ).toBe(false))
    expect(read).not.toHaveBeenCalled()
    expect(screen.getAllByText('Never flash this Team task')).toHaveLength(1)
    expect(screen.getAllByText(/Never flash this teammate/)).toHaveLength(1)
    expect(screen.getAllByText(/Never flash this Team message/)).toHaveLength(1)
  })

  function setReusedTeamTranscript(deletedByLead: boolean, includeThird = false, bResultAt = 102_001) {
    useTeamStore.getState().clearTeam()
    useSettingsStore.setState({ locale: 'en' })
    useTabStore.setState({
      activeTabId: ACTIVE_TAB,
      tabs: [{ sessionId: ACTIVE_TAB, title: 'Test', type: 'session', status: 'idle' }],
    })
    const createRun = (id: string, timestamp: number, resultAt = timestamp + 1): UIMessage[] => [
      {
        id: `${id}-tool`, type: 'tool_use', toolName: 'TeamCreate', toolUseId: id,
        input: { team_name: 'reused-team' }, timestamp,
      },
      {
        id: `${id}-result`, type: 'tool_result', toolUseId: id,
        content: { success: true, team_name: 'reused-team' }, isError: false, timestamp: resultAt,
      },
    ]
    const deleteRun: UIMessage[] = [
      {
        id: 'old-delete-tool', type: 'tool_use', toolName: 'TeamDelete', toolUseId: 'old-delete',
        input: {}, timestamp: 101_000,
      },
      {
        id: 'old-delete-result', type: 'tool_result', toolUseId: 'old-delete',
        content: { success: true, team_name: 'reused-team' }, isError: false, timestamp: 101_001,
      },
    ]
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            ...createRun('old-create', 100_000),
            ...(deletedByLead ? deleteRun : []),
            ...createRun('new-create', 102_000, bResultAt),
            ...(includeThird ? createRun('third-create', 104_000) : []),
          ],
        }),
      },
    })
  }

  function reusedTeamTimeline(createdAt: number, incarnationId: string): Awaited<ReturnType<typeof teamsApi.getWorkbenchForSession>> {
    return {
      sessionId: ACTIVE_TAB,
      teamName: 'reused-team',
      source: 'live',
      incarnationId,
      snapshots: [{
        version: incarnationId,
        generatedAt: new Date(createdAt + 100).toISOString(),
        team: {
          name: 'reused-team',
          leadSessionId: ACTIVE_TAB,
          leadAgentId: 'team-lead@reused-team',
          incarnationId,
          createdAt: String(createdAt),
          members: [{
            agentId: 'team-lead@reused-team', name: 'team-lead', role: 'lead', status: 'running',
          }],
        },
        tasks: [],
        messages: [],
      }],
    }
  }

  it.each(['team_update', 'team_workbench_updated'] as const)(
    'loads the first phone workbench from %s after missing team_created',
    async type => {
      useTeamStore.getState().clearTeam()
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
      const timeline = reusedTeamTimeline(100_000, 'run-a')
      const read = vi.spyOn(teamsApi, 'getWorkbenchForSession').mockResolvedValue(timeline)
      const update = { teamName: 'reused-team', incarnationId: 'run-a', createdAt: 100_000 }
      const chat = useChatStore.getState()
      if (type === 'team_update') {
        chat.handleServerMessage('socket-session', {
          type, ...update, leadSessionId: ACTIVE_TAB,
          members: [{ agentId: 'reader', role: 'reader', status: 'idle' }],
        })
      } else {
        chat.handleServerMessage(ACTIVE_TAB, { type, ...update })
      }

      expect(read).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, { teamName: 'reused-team', incarnationId: 'run-a' })
      await waitFor(() => expect(useTeamStore.getState().workbenchesBySession[ACTIVE_TAB]?.snapshots.at(-1)?.version).toBe('run-a'))
      expect(useTeamStore.getState().workbenchesBySession['socket-session']).toBeUndefined()
    },
  )

  function withholdLatestCreate(includeThird = false, bResultAt?: number) {
    setReusedTeamTranscript(false, includeThird, bResultAt)
    const session = useChatStore.getState().sessions[ACTIVE_TAB]!
    useChatStore.setState({
      sessions: { [ACTIVE_TAB]: { ...session, messages: session.messages.slice(0, -2) } },
    })
    return () => act(() => useChatStore.setState({ sessions: { [ACTIVE_TAB]: session } }))
  }

  it.each([false, true])('reconnects with only A in chat and B in the workbench (late lookup=%s)', async late => {
    const restoreB = withholdLatestCreate()
    const current = reusedTeamTimeline(102_000, 'run-b')
    const original = reusedTeamTimeline(100_000, 'run-a')
    original.source = 'archive'
    original.snapshots[0]!.deletedAt = new Date(101_000).toISOString()
    let resolveLookup!: (timeline: typeof original) => void
    const read = vi.spyOn(teamsApi, 'getWorkbenchForSession')
      .mockResolvedValueOnce(current)
      .mockImplementation(() => new Promise(resolve => { resolveLookup = resolve }))
    render(<MessageList sessionId={ACTIVE_TAB} />)
    await act(() => useTeamStore.getState().fetchTeamForSession(ACTIVE_TAB, { force: true }))
    const old = screen.getByTestId('agent-teams-inline-card')
    expect(old).toBeDisabled()
    expect(old).not.toHaveTextContent('Open run report')
    expect(within(old).getByRole('status')).toBeInTheDocument()
    expect(read).toHaveBeenLastCalledWith(ACTIVE_TAB, { teamName: 'reused-team', at: 100_000 })

    const nextFrame = { ...current.snapshots[0]!, version: 'run-b-frame-2' }
    act(() => useTeamStore.setState({
      workbenchesBySession: {
        [ACTIVE_TAB]: { teamName: current.teamName, snapshots: [...current.snapshots, nextFrame], loading: false, error: null },
      },
    }))
    if (late) restoreB()
    await act(async () => resolveLookup(original))
    expect(read).toHaveBeenCalledTimes(2)
    expect(old).toBeDisabled()
    expect(old).toHaveTextContent('Ended')
    expect(useTeamStore.getState().workbenchesBySession[ACTIVE_TAB]?.snapshots.at(-1)?.version).toBe('run-b-frame-2')
    expect(useTabStore.getState().activeTabId).toBe(ACTIVE_TAB)
    if (!late) restoreB()
    const cards = screen.getAllByTestId('agent-teams-inline-card')
    expect(cards[0]).toBeDisabled()
    expect(cards[1]).toBeEnabled()
    fireEvent.click(cards[1]!)
    expect(useTabStore.getState().tabs.filter(tab => tab.type === 'team')).toHaveLength(1)
  })

  it.each([
    { outcome: 'before C', bResultAt: 102_001 },
    { outcome: 'after C', bResultAt: 102_001 },
    { outcome: 'failed', bResultAt: 102_001 },
    { outcome: 'before C', bResultAt: 104_000 },
    { outcome: 'after C', bResultAt: 104_500 },
  ])('keeps A and B closed when the third same-name run arrives first (lookup $outcome, B result $bResultAt)', async ({ outcome, bResultAt }) => {
    const restoreC = withholdLatestCreate(true, bResultAt)
    const current = reusedTeamTimeline(104_000, 'run-c')
    const previous = reusedTeamTimeline(102_000, 'run-b')
    previous.source = 'archive'
    let finish!: () => void
    const read = vi.spyOn(teamsApi, 'getWorkbenchForSession')
      .mockResolvedValueOnce(current)
      .mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = () => outcome === 'failed' ? reject(new Error('offline')) : resolve(previous)
      }))
    render(<MessageList sessionId={ACTIVE_TAB} />)
    await act(() => useTeamStore.getState().fetchTeamForSession(ACTIVE_TAB, { force: true }))
    const [a, b] = screen.getAllByTestId('agent-teams-inline-card')
    expect(a).toBeDisabled()
    expect(b).toBeDisabled()
    expect(b).toHaveTextContent('Checking run record…')
    expect(read).toHaveBeenLastCalledWith(ACTIVE_TAB, { teamName: 'reused-team', at: 102_000 })
    if (outcome === 'after C') restoreC()
    await act(async () => finish())
    expect(b).toBeDisabled()
    expect(b).toHaveTextContent('Ended')
    if (outcome !== 'after C') {
      expect(b).toHaveTextContent('Could not verify this run’s record')
      restoreC()
    }
    const cards = screen.getAllByTestId('agent-teams-inline-card')
    expect(cards).toHaveLength(3)
    expect(cards[0]).toBeDisabled()
    expect(cards[1]).toBeDisabled()
    expect(cards[2]).toBeEnabled()
    expect(read).toHaveBeenCalledTimes(2)
    fireEvent.click(cards[2]!)
    expect(useTabStore.getState().tabs.filter(tab => tab.type === 'team')).toHaveLength(1)
    expect(useTeamStore.getState().workbenchesBySession[ACTIVE_TAB]?.snapshots.at(-1)?.team.incarnationId).toBe('run-c')
  })

  it('keeps an unverified team card disabled when the targeted lookup fails', async () => {
    withholdLatestCreate()
    const read = vi.spyOn(teamsApi, 'getWorkbenchForSession')
      .mockResolvedValueOnce(reusedTeamTimeline(102_000, 'run-b'))
      .mockRejectedValueOnce(new Error('offline'))
    await useTeamStore.getState().fetchTeamForSession(ACTIVE_TAB)
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const card = screen.getByTestId('agent-teams-inline-card')
    await waitFor(() => expect(card).toHaveTextContent('Ended'))
    expect(within(card).getByRole('status')).toBeInTheDocument()
    expect(card).toBeDisabled()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('permits a skewed team card when the targeted record confirms the same run', async () => {
    withholdLatestCreate()
    const timeline = reusedTeamTimeline(99_980, 'run-a')
    const read = vi.spyOn(teamsApi, 'getWorkbenchForSession').mockResolvedValue(timeline)
    await useTeamStore.getState().fetchTeamForSession(ACTIVE_TAB)
    render(<MessageList sessionId={ACTIVE_TAB} />)
    await waitFor(() => expect(screen.getByTestId('agent-teams-inline-card')).toBeEnabled())
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('reuses one lookup for the same card across frames and checks each displayed run against it', async () => {
    withholdLatestCreate()
    const original = reusedTeamTimeline(100_001, 'run-a')
    const next = reusedTeamTimeline(102_000, 'run-b')
    const read = vi.spyOn(teamsApi, 'getWorkbenchForSession').mockResolvedValue(original)
    await useTeamStore.getState().fetchTeamForSession(ACTIVE_TAB)
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const card = screen.getByTestId('agent-teams-inline-card')
    await waitFor(() => expect(card).toBeEnabled())
    expect(read).toHaveBeenLastCalledWith(ACTIVE_TAB, { teamName: 'reused-team', at: 100_000 })

    for (const timeline of [original, next, original, next, original]) {
      const frame = { ...timeline.snapshots[0]!, team: { ...timeline.snapshots[0]!.team } }
      act(() => useTeamStore.setState({
        workbenchesBySession: {
          [ACTIVE_TAB]: { teamName: timeline.teamName, snapshots: [frame], loading: false, error: null },
        },
      }))
      if (timeline === original) expect(card).toBeEnabled()
      else expect(card).toBeDisabled()
    }
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('checks the visible team card again if the run changes before React commits the next frame', async () => {
    withholdLatestCreate()
    vi.spyOn(teamsApi, 'getWorkbenchForSession')
      .mockResolvedValueOnce(reusedTeamTimeline(100_000, 'run-a'))
      .mockRejectedValueOnce(new Error('offline'))
    await useTeamStore.getState().fetchTeamForSession(ACTIVE_TAB)
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const card = screen.getByTestId('agent-teams-inline-card')
    expect(card).toBeEnabled()
    const next = reusedTeamTimeline(102_000, 'run-b')
    await act(async () => {
      useTeamStore.setState({
        workbenchesBySession: {
          [ACTIVE_TAB]: { teamName: next.teamName, snapshots: next.snapshots, loading: false, error: null },
        },
      })
      card.click()
    })
    expect(useTabStore.getState().activeTabId).toBe(ACTIVE_TAB)
  })

  async function renderReusedTeamCards(deletedByLead: boolean, createdAt: number) {
    setReusedTeamTranscript(deletedByLead)
    const current = reusedTeamTimeline(createdAt, 'new-incarnation')
    // A skewed card is actionable only with an independently confirmed run ID.
    vi.spyOn(teamsApi, 'getWorkbenchForSession').mockResolvedValueOnce(current)
    let resolveWorkbench!: (snapshot: Awaited<ReturnType<typeof teamsApi.getWorkbench>>) => void
    vi.spyOn(teamsApi, 'get').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(teamsApi, 'getWorkbench').mockImplementation(() => new Promise((resolve) => {
      resolveWorkbench = resolve
    }))
    act(() => {
      useTeamStore.getState().handleTeamCreated('reused-team', ACTIVE_TAB, { createdAt })
    })
    render(<MessageList sessionId={ACTIVE_TAB} />)

    await act(async () => {
      resolveWorkbench(current.snapshots[0]!)
      await Promise.resolve()
    })

    return screen.findAllByTestId('agent-teams-inline-card')
  }

  it.each([
    { deletedByLead: true, createdAt: 102_000 },
    { deletedByLead: true, createdAt: 101_980 },
    { deletedByLead: true, createdAt: 102_020 },
    { deletedByLead: true, createdAt: 105_001 },
    { deletedByLead: false, createdAt: 102_000 },
    { deletedByLead: false, createdAt: 102_001 },
    { deletedByLead: false, createdAt: 101_980 },
    { deletedByLead: false, createdAt: 102_020 },
    { deletedByLead: false, createdAt: 105_001 },
  ])('never binds an older TeamCreate card to a newer incarnation with the same name (TeamDelete=$deletedByLead, createdAt=$createdAt)', async ({ deletedByLead, createdAt }) => {
    const cards = await renderReusedTeamCards(deletedByLead, createdAt)
    expect(teamsApi.getWorkbenchForSession).toHaveBeenCalledTimes(createdAt === 102_000 ? 0 : 1)
    if (createdAt !== 102_000) {
      expect(teamsApi.getWorkbenchForSession).toHaveBeenCalledWith(ACTIVE_TAB, { teamName: 'reused-team', at: 102_000 })
    }
    expect(cards).toHaveLength(2)
    expect(cards[0]).toBeDisabled()
    expect(cards[1]).toBeEnabled()
    expect(within(cards[0]!).getByText(deletedByLead ? 'Completed' : 'Ended')).toBeTruthy()
    expect(within(cards[0]!).queryByText('Open run report')).toBeNull()
    expect(within(cards[1]!).getByText('Forming team')).toBeTruthy()

    fireEvent.click(cards[1]!)
    expect(useTabStore.getState().tabs).toContainEqual(expect.objectContaining({
      type: 'team',
      title: 'reused-team',
      teamLeadSessionId: ACTIVE_TAB,
    }))
  })

  it('leaves both same-name cards closed when their creation times are equally close', async () => {
    const cards = await renderReusedTeamCards(false, 101_000)
    expect(cards).toHaveLength(2)
    expect(cards[0]).toBeDisabled()
    expect(cards[1]).toBeDisabled()
  })

  it('opens a matching archived report only from the original same-name TeamCreate card', async () => {
    setReusedTeamTranscript(false)
    const deletedAt = new Date(101_000).toISOString()
    vi.spyOn(teamsApi, 'getWorkbenchForSession').mockResolvedValueOnce({
      sessionId: ACTIVE_TAB,
      teamName: 'reused-team',
      source: 'archive',
      snapshots: [{
        version: 'old-incarnation',
        generatedAt: deletedAt,
        deletedAt,
        team: {
          name: 'reused-team',
          leadSessionId: ACTIVE_TAB,
          leadAgentId: 'team-lead@reused-team',
          incarnationId: 'old-incarnation',
          createdAt: '100000',
          members: [
            { agentId: 'team-lead@reused-team', name: 'team-lead', role: 'lead', status: 'idle' },
            { agentId: 'worker@reused-team', name: 'worker', role: 'worker', status: 'completed' },
          ],
        },
        tasks: [],
        messages: [],
      }],
    })
    await useTeamStore.getState().fetchTeamForSession(ACTIVE_TAB)
    render(<MessageList sessionId={ACTIVE_TAB} />)

    const cards = await screen.findAllByTestId('agent-teams-inline-card')
    expect(cards).toHaveLength(2)
    expect(cards[0]).toBeEnabled()
    expect(within(cards[0]!).getByText('Completed')).toBeTruthy()
    expect(cards[1]).toBeDisabled()
    expect(within(cards[1]!).getByText('Forming team')).toBeTruthy()
    fireEvent.click(cards[0]!)
    expect(useTabStore.getState().tabs).toContainEqual(expect.objectContaining({
      type: 'team', title: 'reused-team', teamLeadSessionId: ACTIVE_TAB,
    }))
  })

  it('calls a team the host removed ended, not completed, once the lead forms another', async () => {
    vi.spyOn(teamsApi, 'get').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(teamsApi, 'getWorkbench').mockImplementation(() => new Promise(() => {}))
    const createRun = (name: string, timestamp: number): UIMessage[] => [
      { id: `${name}-tool`, type: 'tool_use', toolName: 'TeamCreate', toolUseId: name, input: { team_name: name }, timestamp },
      { id: `${name}-result`, type: 'tool_result', toolUseId: name, content: { success: true, team_name: name }, isError: false, timestamp: timestamp + 1 },
    ]
    useChatStore.setState({
      sessions: {
        // No TeamDelete: the user cancelled the first team, and the desktop removed it.
        [ACTIVE_TAB]: makeSessionState({ messages: [...createRun('first-team', 100_000), ...createRun('second-team', 102_000)] }),
      },
    })
    render(<MessageList sessionId={ACTIVE_TAB} />)

    const cards = await screen.findAllByTestId('agent-teams-inline-card')
    expect(cards).toHaveLength(2)
    expect(within(cards[0]!).getByText('Ended')).toBeTruthy()
    expect(within(cards[0]!).queryByText('Completed')).toBeNull()
    expect(within(cards[1]!).getByText('Forming team')).toBeTruthy()
  })

  it('calls an interrupted team interrupted, though its tasks read as running', async () => {
    let resolveWorkbench!: (snapshot: Awaited<ReturnType<typeof teamsApi.getWorkbench>>) => void
    vi.spyOn(teamsApi, 'get').mockImplementation(() => new Promise(() => {}))
    vi.spyOn(teamsApi, 'getWorkbench').mockImplementation(() => new Promise((resolve) => { resolveWorkbench = resolve }))
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({ messages: [
          { id: 'cut-tool', type: 'tool_use', toolName: 'TeamCreate', toolUseId: 'cut', input: { team_name: 'cut-team' }, timestamp: 100_000 },
          { id: 'cut-result', type: 'tool_result', toolUseId: 'cut', content: { success: true, team_name: 'cut-team' }, isError: false, timestamp: 100_001 },
        ] }),
      },
    })
    act(() => {
      useTeamStore.getState().handleTeamCreated('cut-team', ACTIVE_TAB, { createdAt: 100_000 })
    })
    render(<MessageList sessionId={ACTIVE_TAB} />)
    await act(async () => {
      resolveWorkbench({
        version: 'cut', generatedAt: new Date(100_010).toISOString(),
        team: {
          name: 'cut-team', leadSessionId: ACTIVE_TAB, leadAgentId: 'team-lead@cut-team', createdAt: '100000',
          members: [
            { agentId: 'team-lead@cut-team', name: 'team-lead', role: 'lead', status: 'idle' },
            { agentId: 'lister@cut-team', name: 'lister', role: 'lister', status: 'idle' },
          ],
        },
        tasks: [{ id: '1', subject: 'List files', description: '', status: 'pending', owner: 'lister', blocks: [], blockedBy: [], taskListId: 'cut-team' }],
        messages: [],
      })
      await Promise.resolve()
    })
    const card = await screen.findByTestId('agent-teams-inline-card')
    await waitFor(() => expect(within(card).getByText('Parallel execution')).toBeTruthy())

    act(() => {
      useTeamPlanStore.setState({ bySession: { [ACTIVE_TAB]: {
        plan: { teamName: 'cut-team', state: 'interrupted' } as TeamPlanRecord,
        loading: false, busy: false, error: null, conflict: false,
      } } })
    })
    try {
      expect(within(screen.getByTestId('agent-teams-inline-card')).getByText('Interrupted')).toBeTruthy()
      expect(within(screen.getByTestId('agent-teams-inline-card')).queryByText('Parallel execution')).toBeNull()
    } finally {
      act(() => useTeamPlanStore.setState({ bySession: {} }))
    }
  })
})

describe('MessageList agent card activity', () => {
  const AGENT_TOOL_USE_ID = 'agent-1'

  const runWithActivity = (activityMessages: MessageEntry[]): SubagentRunResponse => ({
    sessionId: ACTIVE_TAB,
    toolUseId: AGENT_TOOL_USE_ID,
    agentId: 'agent-abc',
    status: 'completed',
    messages: [],
    activityMessages,
    truncated: false,
    source: 'subagent-jsonl',
  })

  const CHILD_ACTIVITY: MessageEntry[] = [
    {
      id: 'child-tool',
      type: 'tool_use',
      content: [
        { type: 'tool_use', id: 'Read:0', name: 'Read', input: { file_path: '/tmp/alpha.txt' } },
      ],
      timestamp: '2026-01-01T00:00:01.000Z',
    },
    {
      id: 'child-result',
      type: 'tool_result',
      content: [
        { type: 'tool_result', tool_use_id: 'Read:0', content: 'alpha body' },
      ],
      timestamp: '2026-01-01T00:00:02.000Z',
    },
  ]

  beforeEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    resetAgentRunActivityCache()
    clearDisclosureMemory()
    resetSessionScrollSnapshotsForTests()
    useSettingsStore.setState({ locale: 'en' })
    useUIStore.setState({ pendingSettingsTab: null })
    useTabStore.setState({
      activeTabId: ACTIVE_TAB,
      tabs: [{ sessionId: ACTIVE_TAB, title: 'Test', type: 'session' as const, status: 'idle' }],
    })
    useSessionStore.setState({ sessions: [], activeSessionId: null, isLoading: false, error: null })
    useTeamStore.getState().clearTeam()
    useWorkspaceChatContextStore.setState(useWorkspaceChatContextStore.getInitialState(), true)
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true)
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockImplementation(
      () => new Promise(() => {}),
    )
    vi.spyOn(sessionsApi, 'getWorkspaceStatus').mockResolvedValue({
      state: 'ok',
      workDir: '/tmp/example-project',
      repoName: 'example-project',
      branch: null,
      isGitRepo: false,
      changedFiles: [],
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    resetAgentRunActivityCache()
  })

  function renderDispatchedAgent() {
    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-agent',
              type: 'tool_use',
              toolName: 'Agent',
              toolUseId: AGENT_TOOL_USE_ID,
              input: { description: 'Inspect alpha' },
              timestamp: 1,
            },
          ],
        }),
      },
    })
    return render(<MessageList sessionId={ACTIVE_TAB} />)
  }

  /** The card lives one disclosure level below the agent group header. */
  function openAgentCard() {
    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/ }))
    fireEvent.click(screen.getByRole('button', { name: /Expand agent/ }))
  }

  it.each(['pointer', 'focus'] as const)('preserves idle reading when Agent activity loads after %s interaction (#1751)', async (interaction) => {
    const observers = new Map<Element, ResizeObserverCallback>()
    vi.stubGlobal('ResizeObserver', class {
      targets: Element[] = []
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) { this.targets.push(target); observers.set(target, this.callback) }
      disconnect() { this.targets.forEach((target) => observers.delete(target)) }
      unobserve(target: Element) { observers.delete(target) }
    })
    let scrollHeight = 1000
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => scrollHeight)
    mockClampedScrollTop()
    let resolveActivity!: (run: SubagentRunResponse) => void
    vi.spyOn(subagentsApi, 'getRunByTool').mockImplementation(() => new Promise((resolve) => { resolveActivity = resolve }))
    const view = renderDispatchedAgent()
    const scroller = view.container.querySelector<HTMLElement>('.chat-scroll-area')!
    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/ }))
    await waitForProgrammaticScrollReset()
    scroller.scrollTop = 600
    fireEvent.scroll(scroller)
    const expand = screen.getByRole('button', { name: /Expand agent/ })
    if (interaction === 'pointer') fireEvent.pointerDown(expand)
    else fireEvent.focus(expand)
    fireEvent.click(expand)
    await screen.findByTestId('agent-call-activity-loading')
    const content = scroller.firstElementChild!
    // The loading placeholder is still within the near-bottom threshold. The
    // fetched activity arrives after the disclosure suppression window.
    scrollHeight += 28
    act(() => observers.get(content)?.([{ target: content, contentRect: { height: scrollHeight } } as ResizeObserverEntry], {} as ResizeObserver))
    await waitForProgrammaticScrollReset()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)) })
    act(() => resolveActivity(runWithActivity(CHILD_ACTIVITY)))
    await screen.findByTestId('agent-call-activity')
    scrollHeight += 600
    act(() => observers.get(content)?.([{ target: content, contentRect: { height: scrollHeight } } as ResizeObserverEntry], {} as ResizeObserver))
    await waitForProgrammaticScrollReset()
    expect(scroller.scrollTop).toBe(600)
  })

  it('fetches a run’s tool stream only once its Agent card is expanded', async () => {
    const getRunByTool = vi.spyOn(subagentsApi, 'getRunByTool')
      .mockResolvedValue(runWithActivity(CHILD_ACTIVITY))

    renderDispatchedAgent()

    // Expanding the group mounts the card — that alone must not fetch.
    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/ }))
    expect(screen.getByRole('button', { name: /Expand agent/ })).toBeTruthy()
    expect(getRunByTool).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /Expand agent/ }))
    await waitFor(() => {
      expect(getRunByTool).toHaveBeenCalledWith(ACTIVE_TAB, AGENT_TOOL_USE_ID, undefined)
    })
    expect(await screen.findByTestId('agent-call-activity')).toBeTruthy()
    expect(screen.getByText('alpha.txt')).toBeTruthy()
  })

  it('shows an unmatched receipt even when a fetched activity has no tool calls', async () => {
    vi.spyOn(subagentsApi, 'getRunByTool').mockResolvedValue(runWithActivity([CHILD_ACTIVITY[1]!]))
    renderDispatchedAgent()
    openAgentCard()
    expect(await screen.findByText('alpha body')).toBeTruthy()
    expect(screen.getAllByText('alpha body')).toHaveLength(1)
  })

  it('does not fetch or open a run by a reused Agent id', async () => {
    const getRun = vi.spyOn(subagentsApi, 'getRunByTool').mockResolvedValue(runWithActivity(CHILD_ACTIVITY))
    const messages: UIMessage[] = ['alpha', 'beta'].map((description, index) => ({
      id: description, type: 'tool_use', toolName: 'Agent', toolUseId: AGENT_TOOL_USE_ID,
      input: { description }, timestamp: index + 1,
    }))
    useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages }) } })
    render(<MessageList sessionId={ACTIVE_TAB} />)
    fireEvent.click(screen.getByRole('button', { name: /dispatched 2 agents/i }))
    for (const expand of screen.getAllByRole('button', { name: /Expand agent/ })) {
      fireEvent.click(expand)
    }
    expect(getRun).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /Open run/ })).toBeNull()
  })

  it('renders the live child stream instead of fetching when the card already has one', async () => {
    const getRunByTool = vi.spyOn(subagentsApi, 'getRunByTool')
      .mockResolvedValue(runWithActivity(CHILD_ACTIVITY))

    useChatStore.setState({
      sessions: {
        [ACTIVE_TAB]: makeSessionState({
          messages: [
            {
              id: 'tool-agent',
              type: 'tool_use',
              toolName: 'Agent',
              toolUseId: AGENT_TOOL_USE_ID,
              input: { description: 'Inspect alpha' },
              timestamp: 1,
            },
            {
              id: 'child-tool',
              type: 'tool_use',
              toolName: 'Read',
              toolUseId: 'Read:0',
              parentToolUseId: AGENT_TOOL_USE_ID,
              input: { file_path: '/tmp/live-child.txt' },
              timestamp: 2,
            },
          ],
        }),
      },
    })
    render(<MessageList sessionId={ACTIVE_TAB} />)
    openAgentCard()

    // Live runs stream their children into the timeline; that stays the source
    // of truth, and the run's own endpoint is not asked again.
    expect(screen.getByText('live-child.txt')).toBeTruthy()
    expect(getRunByTool).not.toHaveBeenCalled()
  })

  it('keeps the run’s tool stream out of the request once it has been fetched', async () => {
    const getRunByTool = vi.spyOn(subagentsApi, 'getRunByTool')
      .mockResolvedValue(runWithActivity(CHILD_ACTIVITY))

    renderDispatchedAgent()
    openAgentCard()
    await screen.findByTestId('agent-call-activity')

    fireEvent.click(screen.getByRole('button', { name: /Collapse agent/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Expand agent' }))
    await screen.findByTestId('agent-call-activity')

    expect(getRunByTool).toHaveBeenCalledTimes(1)
  })

  it('offers a retry when the run’s tool stream cannot be loaded', async () => {
    const getRunByTool = vi.spyOn(subagentsApi, 'getRunByTool')
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(runWithActivity(CHILD_ACTIVITY))

    renderDispatchedAgent()
    openAgentCard()

    const failed = await screen.findByTestId('agent-call-activity-error')
    fireEvent.click(within(failed).getByRole('button', { name: /Retry/ }))

    expect(await screen.findByTestId('agent-call-activity')).toBeTruthy()
    expect(getRunByTool).toHaveBeenCalledTimes(2)
  })

  it('trims an oversized run and says so', async () => {
    const manyMessages: MessageEntry[] = Array.from({ length: 1001 }, (_, index) => ({
      id: `child-${index}`,
      type: 'tool_use' as const,
      content: [
        { type: 'tool_use', id: `Read:${index}`, name: 'Read', input: { file_path: `/tmp/f${index}.txt` } },
      ],
      timestamp: '2026-01-01T00:00:01.000Z',
    }))
    vi.spyOn(subagentsApi, 'getRunByTool').mockResolvedValue(runWithActivity(manyMessages))

    renderDispatchedAgent()
    openAgentCard()

    expect(await screen.findByTestId('agent-call-activity')).toBeTruthy()
    expect(screen.getByText(/Showing the start and end of this run/)).toBeTruthy()
  })
})

// #1343. Editing a prompt reuses the existing rewind — same targets, same
// dry-run/`conversation`/`both` semantics — and then sends the edit. Nothing
// may change before the rewind succeeds, and once it has, the edit must reach
// either the model or the composer.
describe('MessageList edit and resend', () => {
  type Checkpoint = Awaited<ReturnType<typeof sessionsApi.getTurnCheckpoints>>['checkpoints'][number]
  type RewindResult = Awaited<ReturnType<typeof sessionsApi.rewind>>

  function checkpoint(
    targetUserMessageId: string,
    userMessageIndex: number,
    userMessageCount: number,
    overrides: Partial<Checkpoint> = {},
  ): Checkpoint {
    return {
      target: { targetUserMessageId, userMessageIndex, userMessageCount },
      code: { available: false, filesChanged: [], insertions: 0, deletions: 0 },
      ...overrides,
    }
  }

  function rewindResult(overrides: Partial<RewindResult> = {}): RewindResult {
    return {
      target: { targetUserMessageId: 'user-1', userMessageIndex: 0, userMessageCount: 1 },
      conversation: { messagesRemoved: 2 },
      code: { available: false, filesChanged: [], insertions: 0, deletions: 0 },
      ...overrides,
    }
  }

  function setup(messages: UIMessage[], checkpoints: Checkpoint[], sessionOverrides: Partial<PerSessionState> = {}) {
    vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({ checkpoints })
    const reloadHistory = vi.fn().mockResolvedValue(undefined)
    const sendMessage = vi.fn()
    const queueComposerPrefill = vi.fn()
    const stopGeneration = vi.fn()
    useChatStore.setState({
      reloadHistory,
      sendMessage,
      queueComposerPrefill,
      stopGeneration,
      sessions: { [ACTIVE_TAB]: makeSessionState({ messages, ...sessionOverrides }) },
    })
    return { reloadHistory, sendMessage, queueComposerPrefill, stopGeneration }
  }

  const oneTurn: UIMessage[] = [
    { id: 'user-1', type: 'user_text', content: 'Build a page', transcriptMessageId: 'user-1', timestamp: 1 },
    { id: 'assistant-1', type: 'assistant_text', content: 'Done', timestamp: 2 },
  ]

  const threeTurns: UIMessage[] = [
    { id: 'user-1', type: 'user_text', content: 'First prompt', timestamp: 1 },
    { id: 'assistant-1', type: 'assistant_text', content: 'First answer', timestamp: 2 },
    { id: 'user-2', type: 'user_text', content: 'Second prompt', timestamp: 3 },
    { id: 'assistant-2', type: 'assistant_text', content: 'Second answer', timestamp: 4 },
    { id: 'user-3', type: 'user_text', content: 'Third prompt', timestamp: 5 },
    { id: 'assistant-3', type: 'assistant_text', content: 'Third answer', timestamp: 6 },
  ]

  async function enabledEditButton(bubble: HTMLElement) {
    // The bubble renders before the turn checkpoints load; until they do the
    // action is shown disabled, and only then is the prompt known rewindable.
    return waitFor(() => {
      const button = within(bubble).getByRole('button', { name: 'Edit and resend' }) as HTMLButtonElement
      expect(button.disabled).toBe(false)
      return button
    })
  }

  async function openEditorFor(content: string) {
    const bubble = (await screen.findByText(content)).closest('[data-message-shell="user"]') as HTMLElement
    fireEvent.click(await enabledEditButton(bubble))
    return screen.getByRole('textbox', { name: 'Edited message' })
  }

  function editButtonIn(content: string) {
    const bubble = screen.getByText(content).closest('[data-message-shell="user"]') as HTMLElement
    return within(bubble).getByRole('button', { name: 'Edit and resend' }) as HTMLButtonElement
  }

  function typeAndSend(_textbox: HTMLElement, text: string) {
    setComposerText(text)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  }

  function conversationUndoButton() {
    return waitFor(() => {
      const button = within(screen.getByRole('dialog')).getByRole('button', { name: 'Roll back conversation only' })
      expect(button).toBeEnabled()
      return button
    })
  }

  const firstSelector = {
    targetUserMessageId: 'user-1', userMessageIndex: 0, expectedContent: 'Build a page',
    expectedUserMessageCount: 1, expectedLastUserMessageId: 'user-1',
  }
  const firstPreview = { ...firstSelector, dryRun: true }

  let restoreRangeGeometry = () => {}
  afterEach(() => {
    const timer = useChatStore.getState().sessions[ACTIVE_TAB]?.elapsedTimer
    if (timer) clearInterval(timer)
    restoreRangeGeometry()
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    vi.restoreAllMocks()
    restoreRangeGeometry = stubRangeGeometry()
    resetSessionScrollSnapshotsForTests()
    vi.spyOn(wsManager, 'isConnected').mockReturnValue(true)
    useSettingsStore.setState({ locale: 'en', chatSendBehavior: 'enter' })
    useUIStore.setState({ toasts: [] })
    useTabStore.setState({ activeTabId: ACTIVE_TAB, tabs: [{ sessionId: ACTIVE_TAB, title: 'Test', type: 'session' as const, status: 'idle' }] })
    useSessionStore.setState({
      sessions: [], activeSessionId: null, isLoading: false, error: null,
      branchSession: useSessionStore.getInitialState().branchSession,
    })
    useSideChatStore.setState({ entries: {} })
    useTeamStore.getState().clearTeam()
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true)
    vi.spyOn(sessionsApi, 'getWorkspaceStatus').mockResolvedValue({
      state: 'ok',
      workDir: '/tmp/example-project',
      repoName: 'example-project',
      branch: null,
      isGitRepo: false,
      changedFiles: [],
    })
  })

  it.each(['preview', 'confirmation', 'replay then idle', 'stop before replay', 'background task', 'undo'] as const)(
    'keeps a new turn and its approvals intact during stale %s',
    async (stage) => {
      const transport = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
      const { sendMessage, reloadHistory } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
      useChatStore.setState({ stopGeneration: useChatStore.getInitialState().stopGeneration })
      const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
      let finishPreview!: (value: RewindResult) => void
      render(<MessageList />)
      if (stage === 'undo') {
        fireEvent.click(await screen.findByRole('button', { name: 'Roll back conversation' }))
        await conversationUndoButton()
      } else {
        rewind.mockReturnValueOnce(new Promise(resolve => { finishPreview = resolve }))
        typeAndSend(await openEditorFor('Build a page'), 'Draft for A')
        expect(rewind).toHaveBeenCalledOnce()
        if (stage === 'confirmation') {
          await act(async () => finishPreview(rewindResult({
            restoreRevision: 'reviewed-files',
            code: { available: true, filesChanged: ['a.ts'], insertions: 1, deletions: 0 },
          })))
          expect(screen.getByRole('dialog', { name: 'Edit and resend?' })).toBeInTheDocument()
        }
      }

      const store = useChatStore.getState()
      act(() => {
        if (stage === 'background task') {
          const task = {
            taskId: 'shell', status: 'running', taskType: 'local_bash', description: 'watch', startedAt: 1, updatedAt: 2,
          } as const
          useChatStore.setState({ sessions: {
            [ACTIVE_TAB]: { ...store.sessions[ACTIVE_TAB]!, backgroundAgentTasks: { shell: task } },
          } })
          return
        }
        store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'thinking', stopTurnId: 'turn-B' })
        if (stage === 'preview') return
        if (stage === 'stop before replay') {
          store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
          return
        }
        store.handleServerMessage(ACTIVE_TAB, { type: 'user_message_replay', content: 'New B', messageUuid: 'turn-B' })
        if (stage === 'replay then idle') {
          store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
        } else {
          store.handleServerMessage(ACTIVE_TAB, { type: 'permission_request', requestId: 'approval-B', toolName: 'Read', input: {} })
        }
      })
      if (stage === 'confirmation' || stage === 'undo') {
        const dialog = screen.queryByRole('dialog')
        if (dialog) {
          const name = stage === 'undo' ? 'Roll back conversation only' : 'Roll back conversation only and send'
          await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name })) })
        }
      } else {
        await act(async () => finishPreview(rewindResult()))
      }
      const stops = transport.mock.calls.filter(([, frame]) => frame.type === 'stop_generation')
      if (stops.length) await act(async () => store.handleServerMessage(ACTIVE_TAB, { type: 'stop_accepted' }))
      expect(stops).toEqual([])
      expect(rewind).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, firstPreview)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(reloadHistory).not.toHaveBeenCalled()
      expect(sendMessage).not.toHaveBeenCalled()
      if (stage === 'confirmation' || stage === 'undo') {
        expect(store.getSession(ACTIVE_TAB).pendingPermission?.requestId).toBe('approval-B')
      }
      if (stage !== 'undo') expect(screen.getByRole('textbox', { name: 'Edited message' }).textContent).toBe('Draft for A')
    },
  )

  const fileChange = { available: true, filesChanged: ['src/edit.ts'], insertions: 1, deletions: 1 }

  it('keeps the comparison while waiting for a stoppable turn, a ready connection and settled approvals', async () => {
    setup(oneTurn, [checkpoint('user-1', 0, 1, { code: fileChange })])
    render(<MessageList />)
    const undo = () => screen.queryByRole('button', { name: 'Undo current turn changes' })
    fireEvent.click(await screen.findByRole('button', { name: 'Show 1 changed files' }))
    const session = useChatStore.getState().sessions[ACTIVE_TAB]!
    const update = (changes: Partial<PerSessionState>) => act(() => {
      useChatStore.setState({ sessions: { [ACTIVE_TAB]: { ...session, ...changes } } })
    })
    for (const changes of [
      { isPreparingTurn: true }, { isSwitchingProject: true }, { awaitingReconnectSync: true },
      { connectionSnapshotReady: false }, { pendingPermission: { requestId: 'busy', toolName: 'Read', input: {} } },
      { activeToolUseId: 'tool' }, { chatState: 'thinking' }, { cliRunState: 'running' },
    ] satisfies Partial<PerSessionState>[]) {
      update(changes)
      expect(undo()).toBeNull()
      expect(screen.getByRole('button', { name: 'Open src/edit.ts in workspace' })).toBeEnabled()
    }
    update({ chatState: 'thinking', stopTurnId: 'active' })
    expect(undo()).toBeEnabled()
  })

  it('hides file and text undo while a team works and invalidates its pending preview', async () => {
    onTestFinished(() => { useTeamPlanStore.setState({ bySession: {} }) })
    setup(threeTurns, [checkpoint('user-1', 0, 3, { code: fileChange }), checkpoint('user-3', 2, 3)])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockImplementation(() => new Promise(() => {}))
    render(<MessageList />)
    const name = /Rewind to before this turn|Roll back conversation/
    const card = await screen.findByRole('region', { name: 'Turn changed files' })
    expect(screen.getAllByRole('button', { name })).toHaveLength(2)
    act(() => setWorkerState('running'))
    expect(screen.queryAllByRole('button', { name })).toHaveLength(0)
    expect(within(card).getByRole('button', { name: 'Show 1 changed files' })).toBeEnabled()
    act(() => setWorkerState('idle'))
    fireEvent.click(within(card).getByRole('button', { name: 'Rewind to before this turn' }))
    expect(screen.getByRole('dialog')).toBeVisible()
    act(() => setWorkerState('launching'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(rewind.mock.calls[0]![2]?.aborted).toBe(true)
    expect(rewind).toHaveBeenCalledOnce()
  })

  it.each(['worker', 'disconnected', 'replacement'])('rechecks a paired file undo before reading the preview on %s', async change => {
    onTestFinished(() => { useTeamPlanStore.setState({ bySession: {} }) })
    const host = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    host.connected = true
    host.remote = true
    const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(host)
    setup(oneTurn, [checkpoint('user-1', 0, 1, { code: fileChange })])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    render(<MessageList />)
    const undo = await screen.findByRole('button', { name: 'Undo current turn changes' })
    undo.addEventListener('click', () => {
      if (change === 'worker') setWorkerState('running')
      if (change === 'disconnected') host.connected = false
      if (change === 'replacement') {
        const next = new phone.PhoneWorkspace({ postMessage: vi.fn() })
        next.connected = true
        current.mockReturnValue(next)
      }
    }, { once: true })
    await act(async () => { fireEvent.click(undo) })
    expect(rewind).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each(['local without original text', 'disconnected LAN'])('keeps the file list without an unusable rollback on %s', async mode => {
    const host = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (mode === 'local without original text') {
      host.connected = true
      host.projectRoot = '/phone'
    }
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(host)
    setup([{ id: 'user-1', type: 'user_text', content: 'Image', modelContent: '', timestamp: 1 }, oneTurn[1]!],
      [checkpoint('user-1', 0, 1, { code: fileChange })])
    render(<MessageList />)
    const card = within(await screen.findByRole('region', { name: 'Turn changed files' }))
    expect(card.queryByRole('button', { name: /Undo current turn changes|Roll back conversation/ })).toBeNull()
    expect(card.getByRole('button', { name: 'Show 1 changed files' })).toBeEnabled()
  })

  it('rewind ownership: retires an edit preview across a new draft and return to the retained panel', async () => {
    const { reloadHistory, sendMessage } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    let finish!: (value: RewindResult) => void
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    render(<MessageList sessionId={ACTIVE_TAB} />)
    typeAndSend(await openEditorFor('Build a page'), 'Keep this edit')
    expect(rewind).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, firstPreview)

    // Cmd/Ctrl+N hides ActiveSession without changing its explicit sessionId.
    act(() => useTabStore.setState({ activeTabId: null }))
    act(() => useTabStore.setState({ activeTabId: ACTIVE_TAB }))
    await act(async () => finish(rewindResult()))
    expect(rewind).toHaveBeenCalledOnce()
    expect(reloadHistory).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'Edited message' })).toHaveTextContent('Keep this edit')
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })

  it('rewind ownership: a targeted Stop receipt cannot commit an undo behind a new draft', async () => {
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const { reloadHistory } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    useChatStore.setState({ stopGeneration: useChatStore.getInitialState().stopGeneration })
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const undo = await screen.findByRole('button', { name: 'Roll back conversation' })
    const store = useChatStore.getState()
    act(() => store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'thinking', stopTurnId: 'A' }))
    fireEvent.click(undo)
    fireEvent.click(await conversationUndoButton())
    expect(send).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, {
      type: 'stop_generation', target: { sessionId: ACTIVE_TAB, turnId: 'A', forRewind: true },
    })
    act(() => useTabStore.setState({ activeTabId: null }))
    await act(async () => store.handleServerMessage(ACTIVE_TAB, { type: 'stop_accepted' }))
    expect(rewind).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, firstPreview)
    expect(reloadHistory).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('rewind ownership: an edit preview and the rollback button cannot start competing rewinds', async () => {
    const { sendMessage } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    let finish!: (value: RewindResult) => void
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    render(<MessageList sessionId={ACTIVE_TAB} />)
    typeAndSend(await openEditorFor('Build a page'), 'Use the edit')
    expect(rewind).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, firstPreview)
    const undo = screen.queryByRole('button', { name: 'Roll back conversation' })
    if (undo) fireEvent.click(undo)
    await act(async () => finish(rewindResult()))
    expect(rewind).toHaveBeenCalledTimes(2)
    expect(rewind).toHaveBeenLastCalledWith(ACTIVE_TAB, { ...firstSelector, mode: 'conversation' })
    expect(sendMessage).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('rewind ownership: blocks an inline submit in the same event as opening Undo', async () => {
    const { sendMessage, reloadHistory } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    render(<MessageList sessionId={ACTIVE_TAB} />)
    await openEditorFor('Build a page')
    setComposerText('My unsent edit')
    const submit = screen.getByRole('button', { name: 'Send' })
    const undo = screen.getByRole('button', { name: 'Roll back conversation' })
    await act(async () => {
      undo.click()
      submit.click()
    })
    await conversationUndoButton()
    expect(rewind).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, firstPreview)
    expect(sendMessage).not.toHaveBeenCalled()
    expect(reloadHistory).not.toHaveBeenCalled()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    expect(getComposerText()).toBe('My unsent edit')
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })

  it('rewind ownership: a trajectory round trip retires a retained file preview before it resolves', async () => {
    const { reloadHistory, sendMessage } = setup(oneTurn, [checkpoint('user-1', 0, 1, { code: fileChange })])
    const trajectory = useTrajectoryViewStore.getState()
    onTestFinished(() => useTrajectoryViewStore.setState(trajectory, true))
    trajectory.setMode(ACTIVE_TAB, 'chat')
    let finish!: (value: RewindResult) => void
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    render(<MessageList sessionId={ACTIVE_TAB} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Undo current turn changes' }))
    const signal = rewind.mock.calls[0]![2]
    act(() => {
      trajectory.setMode(ACTIVE_TAB, 'trajectory')
      trajectory.setMode(ACTIVE_TAB, 'chat')
    })
    await act(async () => finish(rewindResult({ code: fileChange, restoreRevision: 'old-files' })))
    expect(signal?.aborted).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(rewind).toHaveBeenCalledOnce()
    expect(reloadHistory).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('rewind ownership: a committed Undo restores only the source draft after leaving during refresh', async () => {
    const { sendMessage, reloadHistory } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    let finish!: () => void
    reloadHistory.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    render(<MessageList sessionId={ACTIVE_TAB} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back conversation' }))
    const confirm = await conversationUndoButton()
    act(() => {
      confirm.click()
      confirm.click()
    })
    await waitFor(() => expect(reloadHistory).toHaveBeenCalledOnce())
    act(() => {
      useChatStore.getState().setComposerDraft(ACTIVE_TAB, { input: 'Keep this draft', attachments: [] })
      useTabStore.setState({ activeTabId: null })
    })
    await act(async () => finish())
    expect(rewind).toHaveBeenCalledTimes(2)
    expect(sendMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().getSession(ACTIVE_TAB)).toMatchObject({
      composerDraft: { input: 'Keep this draft' },
      queuedUserMessages: [{ content: 'Build a page', paused: true, recoveredFromRewind: true }],
    })
    expect(useUIStore.getState().toasts).toEqual([])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each(['removed', 'retained'])('rewind ownership: checks whether a disconnected Undo left the prompt %s before recovery', async outcome => {
    const { sendMessage } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    const { reloadHistory, queueComposerPrefill } = useChatStore.getInitialState()
    useChatStore.setState({ reloadHistory, queueComposerPrefill })
    const history = vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({
      messages: outcome === 'removed' ? [] : [
        { type: 'user', id: 'user-1', content: 'Build a page', timestamp: '2026-01-01T00:00:00Z' },
      ],
    })
    const rewind = vi.spyOn(sessionsApi, 'rewind')
      .mockResolvedValueOnce(rewindResult())
      .mockRejectedValue(new TypeError('Failed to fetch'))
    // ActiveSession unmounts the list as soon as the first prompt disappears.
    function SessionHistory() {
      const empty = useChatStore(state => state.sessions[ACTIVE_TAB]?.messages.length === 0)
      return empty ? null : <MessageList sessionId={ACTIVE_TAB} />
    }
    render(<SessionHistory />)
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back conversation' }))
    fireEvent.click(await conversationUndoButton())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(rewind).toHaveBeenCalledTimes(2)
    expect(rewind).toHaveBeenNthCalledWith(1, ACTIVE_TAB, firstPreview)
    expect(rewind).toHaveBeenLastCalledWith(ACTIVE_TAB, { ...firstSelector, mode: 'conversation' })
    expect(history).toHaveBeenCalledOnce()
    expect(sendMessage).not.toHaveBeenCalled()
    const session = useChatStore.getState().getSession(ACTIVE_TAB)
    if (outcome === 'retained') {
      expect(session.messages).toEqual(oneTurn)
      expect(session.composerPrefill).toBeFalsy()
      expect(session.queuedUserMessages ?? []).toEqual([])
      return
    }
    expect(session.messages).toEqual([])
    expect(screen.queryByTestId('message-list')).toBeNull()
    expect(session.composerPrefill?.text).toBe('Build a page')
    expect(useUIStore.getState().toasts).toMatchObject([{
      type: 'warning', message: 'The conversation changed. Your draft is still here. Review the latest messages before resending.',
    }])
  })

  it('rewind ownership: rechecks a removed worktree before applying a reviewed file rollback', async () => {
    const { reloadHistory, stopGeneration } = setup(oneTurn, [checkpoint('user-1', 0, 1, { code: fileChange })])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult({
      code: fileChange, restoreRevision: 'reviewed-files',
    }))
    render(<MessageList sessionId={ACTIVE_TAB} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Undo current turn changes' }))
    const confirm = await within(screen.getByRole('dialog')).findByRole('button', { name: 'Undo current turn' })
    await act(async () => {
      useSessionStore.setState({ sessions: [{
        id: ACTIVE_TAB, title: 'Test', projectPath: '/repo', projectRoot: '/repo', workDir: '/repo/.claude/worktrees/old',
        workDirExists: false, workspaceState: 'worktree_removed', createdAt: '2026-01-01', modifiedAt: '2026-01-01', messageCount: 2,
      }] })
      confirm.click()
    })
    expect(rewind).toHaveBeenCalledOnce()
    expect(stopGeneration).not.toHaveBeenCalled()
    expect(reloadHistory).not.toHaveBeenCalled()
  })

  it.each(['cancel', 'switch', 'unmount'])('invalidates a pending file undo on %s', async action => {
    const { reloadHistory, sendMessage, stopGeneration } = setup(oneTurn, [checkpoint('user-1', 0, 1, { code: fileChange })])
    useChatStore.setState(state => ({ sessions: { ...state.sessions, branch: makeSessionState({ messages: oneTurn }) } }))
    let finish!: (value: RewindResult) => void
    const rewind = vi.spyOn(sessionsApi, 'rewind')
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValue(rewindResult({ code: fileChange, restoreRevision: 'new-preview' }))
    const view = render(<MessageList sessionId={ACTIVE_TAB} />)
    const open = async () => fireEvent.click(await screen.findByRole('button', { name: 'Undo current turn changes' }))
    await open()
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByRole('status')).toHaveTextContent(/checking/i)
    expect(dialog.queryByRole('button', { name: 'Undo current turn' })).toBeNull()
    expect(rewind).toHaveBeenCalledOnce()
    const signal = rewind.mock.calls[0]![2]
    if (action === 'cancel') fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    if (action === 'switch') view.rerender(<MessageList sessionId="branch" />)
    if (action === 'unmount') view.unmount()
    expect(signal?.aborted).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    if (action !== 'unmount') await open()
    await act(async () => finish(rewindResult({ code: fileChange, restoreRevision: 'old-preview' })))
    expect(rewind.mock.calls.every(([, body]) => body.dryRun)).toBe(true)
    expect(sendMessage).not.toHaveBeenCalled()
    expect(stopGeneration).not.toHaveBeenCalled()
    expect(reloadHistory).not.toHaveBeenCalled()
    if (action === 'unmount') return
    const current = within(screen.getByRole('dialog'))
    fireEvent.click(await current.findByRole('button', { name: 'Undo current turn' }))
    await waitFor(() => expect(rewind).toHaveBeenCalledTimes(3))
    expect(rewind).toHaveBeenLastCalledWith(action === 'switch' ? 'branch' : ACTIVE_TAB,
      expect.objectContaining({ mode: 'both', expectedRestoreRevision: 'new-preview' }))
  })

  it('describes a failed rewind history refresh on its retry button until the reload succeeds', async () => {
    const { sendMessage } = setup(oneTurn, [])
    useChatStore.setState({ reloadHistory: useChatStore.getInitialState().reloadHistory })
    const history = vi.spyOn(sessionsApi, 'getFullHistory')
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValue({ messages: [] })
    await expect(useChatStore.getState().reloadHistory(ACTIVE_TAB, {
      messages: oneTurn, rewoundMessageId: 'user-1', rewindConfirmed: true,
    }, { requireApplied: true })).rejects.toThrow('Offline')
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const retry = screen.getByRole('button', { name: 'Try again' })
    retry.focus()
    expect(retry).toHaveFocus()
    expect(retry).toHaveAccessibleDescription('Could not load messages.')
    expect(retry).toHaveAttribute('aria-describedby', screen.getByRole('alert').id)
    fireEvent.click(retry)
    await waitFor(() => expect(retry).not.toBeInTheDocument())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(history).toHaveBeenCalledTimes(2)
    expect(useChatStore.getState().sessions[ACTIVE_TAB]?.rewindHistoryRetry).toBeUndefined()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it.each(['failed', 'unrestorable', 'no revision', 'wrong target'])(
    'never offers file restoration after a %s undo preview',
    async scenario => {
      const { reloadHistory, sendMessage } = setup(oneTurn, [checkpoint('user-1', 0, 1, { code: fileChange })])
      const rewind = vi.spyOn(sessionsApi, 'rewind')
      if (scenario === 'failed') rewind.mockRejectedValueOnce(new Error('Check the backup and try again'))
      else rewind.mockResolvedValueOnce(rewindResult({
        code: fileChange,
        restoreAvailable: scenario !== 'unrestorable',
        restoreRevision: scenario === 'no revision' ? undefined : 'stale-preview',
        ...(scenario === 'wrong target' && { lastUserMessageId: 'other' }),
      }))
      render(<MessageList />)
      fireEvent.click(await screen.findByRole('button', { name: 'Undo current turn changes' }))
      const dialog = within(screen.getByRole('dialog'))
      await waitFor(() => expect(dialog.queryByRole('status')).toBeNull())
      const conversation = dialog.getByRole('button', { name: 'Roll back conversation only' })
      if (scenario === 'failed') {
        expect(dialog.getByRole('alert')).toHaveTextContent('Check the backup and try again')
        conversation.focus()
        expect(conversation).toHaveFocus()
        expect(conversation).toHaveAccessibleDescription('Check the backup and try again')
        expect(conversation).toHaveAttribute('aria-describedby', dialog.getByRole('alert').id)
        expect(dialog.getByRole('button', { name: 'Cancel' })).not.toHaveAccessibleDescription()
      } else if (scenario === 'unrestorable' || scenario === 'no revision') {
        expect(conversation).not.toHaveAttribute('aria-describedby')
      }
      expect(dialog.queryByRole('button', { name: 'Undo current turn' })).toBeNull()
      expect(dialog.getByRole('button', { name: 'Roll back conversation only' })).toBeEnabled()
      expect(rewind).toHaveBeenCalledOnce()
      expect(reloadHistory).not.toHaveBeenCalled()
      expect(sendMessage).not.toHaveBeenCalled()

      if (scenario !== 'failed' && scenario !== 'wrong target') return
      rewind.mockResolvedValueOnce(rewindResult({
        lastUserMessageId: scenario === 'wrong target' ? 'other' : 'user-1',
        previewToken: 'rechecked', restoreRevision: 'files-only',
      })).mockResolvedValue(rewindResult({ mode: 'conversation' }))
      fireEvent.click(dialog.getByRole('button', { name: 'Roll back conversation only' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(rewind).toHaveBeenNthCalledWith(2, ACTIVE_TAB, firstPreview)
      if (scenario === 'wrong target') {
        expect(rewind).toHaveBeenCalledTimes(2)
        expect(reloadHistory).not.toHaveBeenCalled()
      } else {
        expect(screen.queryByRole('alert')).toBeNull()
        expect(rewind).toHaveBeenCalledTimes(3)
        expect(rewind).toHaveBeenLastCalledWith(ACTIVE_TAB, {
          ...firstSelector, mode: 'conversation', previewToken: 'rechecked',
        })
        expect(reloadHistory).toHaveBeenCalledOnce()
      }
      expect(sendMessage).not.toHaveBeenCalled()
    },
  )

  it.each(['undo', 'resend'])('preserves the review and draft after a file conflict on %s', async action => {
    const { reloadHistory, sendMessage, queueComposerPrefill } = setup(oneTurn, [checkpoint('user-1', 0, 1, { code: fileChange })])
    const reviewId = useWorkspaceStore.getState().openTarget(ACTIVE_TAB, {
      kind: 'review', source: { kind: 'turn', turnKey: 'user-1', userMessageIndex: 0 },
    })!
    const message = 'Files changed after the rewind preview. Review the changes again or rewind the conversation only.'
    const rewind = vi.spyOn(sessionsApi, 'rewind')
      .mockResolvedValueOnce(rewindResult({ code: fileChange, restoreRevision: 'bound-preview' }))
      .mockRejectedValueOnce(new ApiError(409, { error: 'CONFLICT', message }))
    render(<MessageList />)
    if (action === 'undo') fireEvent.click(await screen.findByRole('button', { name: 'Undo current turn changes' }))
    else typeAndSend(await openEditorFor('Build a page'), 'Keep my revised prompt')
    const confirm = action === 'undo' ? 'Undo current turn' : 'Roll back code and conversation and send'
    fireEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: confirm }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(rewind).toHaveBeenCalledTimes(2)
    expect(rewind).toHaveBeenLastCalledWith(ACTIVE_TAB,
      expect.objectContaining({ expectedRestoreRevision: 'bound-preview', mode: 'both' }))
    if (action === 'undo') expect(screen.getByRole('alert')).toHaveTextContent(message)
    else {
      expect(useUIStore.getState().toasts.at(-1)?.message).toContain(message)
      expect(screen.getByRole('textbox', { name: 'Edited message' })).toHaveTextContent('Keep my revised prompt')
    }
    expect(useWorkspaceStore.getState().getTab(ACTIVE_TAB, reviewId)).toBeTruthy()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(reloadHistory).not.toHaveBeenCalled()
    expect(queueComposerPrefill).not.toHaveBeenCalled()
  })

  it('drops a stale undo dialog before loading a branch with identical message ids', async () => {
    const shared = checkpoint('user-1', 0, 1)
    setup(oneTurn, [shared])
    useChatStore.setState(state => ({ sessions: { ...state.sessions, branch: makeSessionState({ messages: oneTurn }) } }))
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    const view = render(<MessageList sessionId={ACTIVE_TAB} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back conversation' }))
    await conversationUndoButton()
    let release!: (response: { checkpoints: Checkpoint[] }) => void
    vi.mocked(sessionsApi.getTurnCheckpoints).mockReturnValue(new Promise(resolve => { release = resolve }))
    view.rerender(<MessageList sessionId="branch" />)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(rewind).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, firstPreview)
    expect(screen.queryByRole('button', { name: 'Roll back conversation' })).toBeNull()
    await act(async () => release({ checkpoints: [shared] }))
    expect(await screen.findByRole('button', { name: 'Roll back conversation' })).toBeEnabled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('does not start the undo after leaving the session while Stop is pending', async () => {
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    setup(oneTurn, [checkpoint('user-1', 0, 1)])
    useChatStore.setState(state => ({
      stopGeneration: useChatStore.getInitialState().stopGeneration,
      sessions: { ...state.sessions, branch: makeSessionState({ messages: oneTurn }) },
    }))
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    const view = render(<MessageList sessionId={ACTIVE_TAB} />)
    const undo = await screen.findByRole('button', { name: 'Roll back conversation' })
    const store = useChatStore.getState()
    act(() => store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'thinking', stopTurnId: 'A' }))
    fireEvent.click(undo)
    fireEvent.click(await conversationUndoButton())
    expect(send).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, {
      type: 'stop_generation', target: { sessionId: ACTIVE_TAB, turnId: 'A', forRewind: true },
    })
    view.rerender(<MessageList sessionId="branch" />)
    await act(async () => store.handleServerMessage(ACTIVE_TAB, { type: 'stop_accepted' }))
    expect(rewind).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, firstPreview)
  })

  it('keeps a late undo failure out of the new branch and its confirmation', async () => {
    setup(oneTurn, [checkpoint('user-1', 0, 1)])
    useChatStore.setState(state => ({ sessions: { ...state.sessions, branch: makeSessionState({ messages: oneTurn }) } }))
    let fail!: (error: Error) => void
    const rewind = vi.spyOn(sessionsApi, 'rewind')
      .mockResolvedValue(rewindResult())
      .mockResolvedValueOnce(rewindResult({ previewToken: 'original' }))
      .mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject }))
    const view = render(<MessageList sessionId={ACTIVE_TAB} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back conversation' }))
    fireEvent.click(await conversationUndoButton())
    expect(rewind).toHaveBeenNthCalledWith(1, ACTIVE_TAB, firstPreview)
    expect(rewind).toHaveBeenNthCalledWith(2, ACTIVE_TAB, expect.objectContaining({
      mode: 'conversation', previewToken: 'original',
    }))
    view.rerender(<MessageList sessionId="branch" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back conversation' }))
    await conversationUndoButton()
    await act(async () => fail(new Error('source file changed externally')))
    expect(screen.queryByText('source file changed externally')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Undo current turn?' })).toBeInTheDocument()
    expect(rewind).toHaveBeenCalledTimes(3)
    expect(rewind).toHaveBeenLastCalledWith('branch', firstPreview)
  })

  it('restores the selection, session and skill once and sends only the recovered files after manual submit', async () => {
    const skill = 'Use the Skill tool with skill: "tools:review" for this request.'
    const quote = 'Referenced chat context:\nAssistant message:\n```\nuse a mutex\n```'
    const modelContent = `@"/repo/notes.pdf" ${quote}\n\nCompare @Review with ${skill}`
    const file = { type: 'file', name: 'notes.pdf', path: '/repo/notes.pdf' } as const
    setup([{
      id: 'user-1', type: 'user_text', content: 'Compare @Review with @review', timestamp: 1, modelContent,
      attachments: [file, { type: 'file', name: 'Assistant message', referenceKind: 'chat-selection', quote: 'use a mutex' }],
      sessionReferences: [{ sessionId: 'review-b' }],
    }, oneTurn[1]!], [checkpoint('user-1', 0, 1)])
    useSessionStore.setState({ sessions: ['review-a', 'review-b'].map(id => ({
      id, title: 'Review', messageCount: 1, projectPath: '/repo', workDir: '/repo', workDirExists: true,
      createdAt: '2026-01-01', modifiedAt: '2026-01-01',
    })) })
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    const { sendMessage, queueComposerPrefill } = useChatStore.getInitialState()
    useChatStore.setState({ sendMessage, queueComposerPrefill })
    const wire = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    render(<><MessageList /><ChatInput compact /></>)
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back conversation' }))
    fireEvent.click(await conversationUndoButton())
    const composer = within(screen.getByTestId('chat-input-shell'))
    const editor = composer.getByRole('textbox')
    await waitFor(() => expect(editor).toHaveTextContent('Compare'))
    expect(rewind).toHaveBeenCalledTimes(2)
    expect(rewind).toHaveBeenNthCalledWith(1, ACTIVE_TAB, { ...firstPreview, expectedContent: modelContent })
    expect(rewind).toHaveBeenNthCalledWith(2, ACTIVE_TAB, {
      targetUserMessageId: 'user-1', userMessageIndex: 0, expectedContent: modelContent, mode: 'conversation',
      expectedUserMessageCount: 1, expectedLastUserMessageId: 'user-1',
    })
    expect(wire).not.toHaveBeenCalled()
    expect(editor.querySelector('[data-mention-kind="session"]')).toHaveAttribute('data-mention-id', 'review-b')
    expect(editor.querySelector('[data-mention-kind="skill"]')).toHaveAttribute('data-mention-id', 'tools:review')
    expect(composer.getByText('notes.pdf')).toBeVisible()
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(wire).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, {
      type: 'user_message', content: `${quote}\n\nCompare @Review with ${skill}`,
      attachments: [expect.objectContaining(file)], sessionReferences: [{ sessionId: 'review-b' }],
    })
  })

  it('preserves a live draft typed during rollback and pauses the recovered prompt', async () => {
    const { sendMessage, reloadHistory } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    useChatStore.setState({ queueComposerPrefill: useChatStore.getInitialState().queueComposerPrefill })
    let finish!: () => void
    reloadHistory.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    render(<><MessageList /><ChatInput compact /></>)
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back conversation' }))
    fireEvent.click(await conversationUndoButton())
    await waitFor(() => expect(reloadHistory).toHaveBeenCalledOnce())
    setComposerText('keep my new question')
    await act(async () => finish())
    const composer = within(screen.getByTestId('chat-input-shell'))
    expect(composer.getByRole('textbox')).toHaveTextContent('keep my new question')
    expect(composer.getByTestId('pending-user-message')).toHaveTextContent('Build a page')
    expect(useChatStore.getState().sessions[ACTIVE_TAB]?.queuedUserMessages).toMatchObject([{ paused: true }])
    expect(sendMessage).not.toHaveBeenCalled()
  })

  describe('recovered rewind draft', () => {
    function recordPrompts() {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'))
      vi.spyOn(sessionsApi, 'appendPrompt').mockResolvedValue({ ok: true })
      vi.spyOn(wsManager, 'isSynchronized').mockReturnValue(true)
      vi.spyOn(wsManager, 'createClientMessageId').mockReturnValue('queued-1')
      const wire = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
      return () => wire.mock.calls.filter(([, frame]) => frame.type === 'user_message')
    }

    async function rollBackFirstPrompt(team = false) {
      const original = {
        content: team ? withAgentTeamRequest('Review notes') : 'Review notes',
        attachments: [{ type: 'file' as const, name: 'notes.pdf', path: '/repo/notes.pdf' }],
        sessionReferences: [{ sessionId: 'source' }],
      }
      const frames = recordPrompts()
      setup([{
        id: 'user-1', type: 'user_text', transcriptMessageId: 'user-1', timestamp: 1,
        content: 'Review notes', modelContent: '@"/repo/notes.pdf" ' + original.content,
        attachments: original.attachments, sessionReferences: original.sessionReferences,
      }, oneTurn[1]!], [checkpoint('user-1', 0, 1)])
      const { sendMessage, reloadHistory, queueComposerPrefill } = useChatStore.getInitialState()
      useChatStore.setState({ sendMessage, reloadHistory, queueComposerPrefill })
      vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [] })
      const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
      const panel = (empty: boolean) => (
        <>{!empty && <MessageList />}<ChatInput variant={empty ? 'hero' : 'default'} /></>
      )
      const view = render(panel(false))
      setComposerText('Independent draft')
      fireEvent.click(await screen.findByRole('button', { name: 'Roll back conversation' }))
      fireEvent.click(await conversationUndoButton())
      await screen.findByTestId('pending-user-message')
      expect(rewind).toHaveBeenCalledTimes(2)
      expect(useChatStore.getState().getSession(ACTIVE_TAB)).toMatchObject({
        messages: [], queuedUserMessages: [{ ...original, paused: true }],
      })
      await act(async () => view.rerender(panel(true)))
      expect(getComposerText()).toBe('Independent draft')
      const row = screen.getByTestId('pending-user-message')
      expect(row).toHaveTextContent('notes.pdf')
      expect(frames()).toEqual([])
      return { frames, original, row: within(row) }
    }

    it('keeps the independent composer when the recovered row is used during a later turn', async () => {
      const { frames, original, row } = await rollBackFirstPrompt()
      const store = useChatStore.getState()
      await act(async () => {
        store.handleServerMessage(ACTIVE_TAB, { type: 'user_message_replay', content: 'Other window', messageUuid: 'turn-2' })
        store.handleServerMessage(ACTIVE_TAB, { type: 'content_start', blockType: 'text' })
      })
      const action = row.getByRole<HTMLButtonElement>('button', { name: /^(Send|Guide now|Guide with current draft)$/ })
      // A busy session may defer the explicit send until the current turn ends.
      if (action.disabled) {
        await act(async () => store.handleServerMessage(ACTIVE_TAB, { type: 'message_complete', usage: { input_tokens: 1, output_tokens: 1 } }))
        expect(frames()).toEqual([])
        await act(async () => row.getByRole('button', { name: 'Send' }).click())
      } else {
        await act(async () => action.click())
      }
      expect(frames()).toMatchObject([[ACTIVE_TAB, { type: 'user_message', ...original }]])
      expect(getComposerText()).toBe('Independent draft')
      expect(screen.queryByTestId('pending-user-message')).toBeNull()
    })

    it('holds the full team prompt while teams are disabled and sends it once after re-enabling', async () => {
      const { agentTeamsEnabled } = useSettingsStore.getState()
      onTestFinished(() => useSettingsStore.setState({ agentTeamsEnabled }))
      useSettingsStore.setState({ agentTeamsEnabled: true })
      const { frames, original, row } = await rollBackFirstPrompt(true)
      act(() => useSettingsStore.setState({ agentTeamsEnabled: false }))
      fireEvent.click(row.getByRole('button', { name: 'Send' }))
      expect(frames()).toEqual([])
      expect(useChatStore.getState().getSession(ACTIVE_TAB).queuedUserMessages).toMatchObject([
        { ...original, paused: true, recoveredFromRewind: true },
      ])
      act(() => useSettingsStore.setState({ agentTeamsEnabled: true }))
      await act(async () => row.getByRole('button', { name: 'Send' }).click())
      expect(frames()).toMatchObject([[ACTIVE_TAB, { type: 'user_message', ...original }]])
      expect(getComposerText()).toBe('Independent draft')
      expect(screen.queryByTestId('pending-user-message')).toBeNull()
    })

    it('still guides with the current draft for an ordinary paused row', async () => {
      const frames = recordPrompts()
      setup(oneTurn, [], { chatState: 'streaming' })
      useChatStore.getState().queueUserMessage(ACTIVE_TAB, { paused: true, content: 'Earlier', displayContent: 'Earlier' })
      await act(async () => { render(<ChatInput compact />) })
      setComposerText('New instruction')
      fireEvent.click(screen.getByRole('button', { name: 'Guide with current draft' }))
      expect(frames()).toMatchObject([[ACTIVE_TAB, { type: 'user_message', content: 'New instruction' }]])
      expect(screen.queryByTestId('pending-user-message')).toBeNull()
      expect(getComposerText()).toBe('')
    })
  })

  it('rewind ownership: after leaving during refresh, recovers the first edit beside the saved draft in the empty composer', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'))
    const file = { type: 'file', name: 'notes.pdf', path: '/repo/notes.pdf' } as const
    const { sendMessage } = setup([
      { id: 'user-1', type: 'user_text', content: 'Read notes', transcriptMessageId: 'user-1', attachments: [file], timestamp: 1 },
      oneTurn[1]!,
    ], [checkpoint('user-1', 0, 1)])
    useChatStore.setState({ reloadHistory: useChatStore.getInitialState().reloadHistory })
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    let finish!: (value: Awaited<ReturnType<typeof sessionsApi.getFullHistory>>) => void
    const history = vi.spyOn(sessionsApi, 'getFullHistory').mockReturnValue(new Promise(resolve => { finish = resolve }))
    const view = render(<MessageList sessionId={ACTIVE_TAB} />)
    typeAndSend(await openEditorFor('Read notes'), 'Summarize notes')
    await waitFor(() => expect(history).toHaveBeenCalledOnce())
    act(() => {
      useChatStore.getState().setComposerDraft(ACTIVE_TAB, { input: 'A newer question', attachments: [] })
      useTabStore.setState({ activeTabId: null })
    })
    await act(async () => finish({ messages: [] }))
    expect(useChatStore.getState().sessions[ACTIVE_TAB]!.messages).toEqual([])
    expect(sendMessage).not.toHaveBeenCalled()

    // The empty session drops MessageList. Recovery must survive in ChatInput alone.
    await act(async () => view.rerender(<ChatInput sessionId={ACTIVE_TAB} variant="hero" visible={false} />))
    act(() => useTabStore.setState({ activeTabId: ACTIVE_TAB }))
    await act(async () => view.rerender(<ChatInput sessionId={ACTIVE_TAB} variant="hero" />))
    expect(screen.getByRole('textbox')).toHaveTextContent('A newer question')
    const recovered = screen.getByTestId('pending-user-message')
    expect(recovered).toHaveTextContent('Summarize notes')
    expect(recovered).toHaveTextContent('notes.pdf')
    expect(useChatStore.getState().sessions[ACTIVE_TAB]!.queuedUserMessages).toMatchObject([{ paused: true }])
    expect(rewind).toHaveBeenCalledTimes(2)
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('rewind ownership: withholds a resend if the retained prompt has the same text but a different transcript id', async () => {
    const latest = checkpoint('user-2', 1, 2)
    const { sendMessage } = setup([
      ...oneTurn,
      { id: 'user-2', type: 'user_text', content: 'Add a title', transcriptMessageId: 'user-2', timestamp: 3 },
      { id: 'assistant-2', type: 'assistant_text', content: 'Added', timestamp: 4 },
    ], [checkpoint('user-1', 0, 2), latest])
    const { reloadHistory, queueComposerPrefill } = useChatStore.getInitialState()
    useChatStore.setState({ reloadHistory, queueComposerPrefill })
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult({ target: latest.target }))
    vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [
      { type: 'user', id: 'different-user', content: 'Build a page', timestamp: '2026-01-01T00:00:00Z' },
    ] })
    render(<MessageList sessionId={ACTIVE_TAB} />)
    typeAndSend(await openEditorFor('Add a title'), 'Use a short title')
    await waitFor(() => expect(useChatStore.getState().sessions[ACTIVE_TAB]!.messages[0]).toMatchObject({
      transcriptMessageId: 'different-user',
    }))
    expect(rewind).toHaveBeenCalledTimes(2)
    expect(sendMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions[ACTIVE_TAB]!.composerPrefill?.text).toBe('Use a short title')
  })

  it.each([
    ['agent', 'debugger 检查代码 @prior', false],
    ['agent', 'debugger 检查代码 @prior', true],
    ['audit', '检查代码 @prior', false],
    ['audit', '检查代码 @prior', true],
  ] as const)('rewinds /%s history using the XML and restores %s (references: %s)', async (name, body, referenced) => {
    const envelope = '\n\n<session_references>\nRead the referenced history.\n[{"sessionId":"prior"}]\n</session_references>'
    const metadata = `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${body}${referenced ? envelope : ''}</command-args>`
    const content = name === 'agent' ? metadata : [{ type: 'text', text: metadata }]
    const messages = mapHistoryMessagesToUiMessages([
      { id: 'user-1', type: 'user', timestamp: '2026-12-01T00:00:00Z', content },
      { id: 'assistant-1', type: 'assistant', timestamp: '2026-12-01T00:00:01Z', content: 'Done' },
    ])
    const { sendMessage, queueComposerPrefill } = setup(messages, [checkpoint('user-1', 0, 1)])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    const { container } = render(<MessageList />)
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back conversation' }))
    const confirm = await conversationUndoButton()
    expect(rewind).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, { ...firstPreview, expectedContent: metadata })
    const bubble = container.querySelector('[data-message-shell="user"]')
    expect(bubble).toHaveTextContent(`/${name} ${body}`)
    expect(bubble).not.toHaveTextContent(/command-args|session_references|Read the referenced history/)
    fireEvent.click(confirm)
    await waitFor(() => expect(queueComposerPrefill).toHaveBeenCalledOnce())
    expect(rewind).toHaveBeenNthCalledWith(2, ACTIVE_TAB, { ...firstSelector, expectedContent: metadata, mode: 'conversation' })
    const draft = queueComposerPrefill.mock.calls[0]![1]
    expect(draft.text).toBe(`/${name} ${body}`)
    expect(draft.sessionReferences).toEqual(referenced ? [{ sessionId: 'prior' }] : undefined)
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('hydrates the identified live command before editing and resends the selected session only once', async () => {
    const body = '/agent debugger 检查代码 @prior'
    const metadata = '<command-name>/agent</command-name>\n<command-message>agent</command-message>\n' +
      '<command-args>debugger 检查代码 @prior\n\n<session_references>\nRead the referenced history.\n[{"sessionId":"prior"}]\n</session_references></command-args>'
    const { sendMessage } = setup([], [checkpoint('user-1', 0, 1)])
    const store = useChatStore.getState()
    store.handleServerMessage(ACTIVE_TAB, {
      type: 'user_message_replay', messageUuid: 'user-1', content: body, sessionReferences: [{ sessionId: 'prior' }],
    })
    store.handleServerMessage(ACTIVE_TAB, { type: 'content_delta', text: 'Done' })
    vi.spyOn(useWorkflowStore.getState(), 'hydrateSession').mockResolvedValue(undefined)
    vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [
      { id: 'user-1', type: 'user', timestamp: '2026-12-01T00:00:00Z', content: metadata },
      { id: 'assistant-1', type: 'assistant', timestamp: '2026-12-01T00:00:01Z', content: 'Done' },
    ] })
    store.handleServerMessage(ACTIVE_TAB, { type: 'message_complete', usage: { input_tokens: 1, output_tokens: 2 } })
    await waitFor(() => expect(store.getSession(ACTIVE_TAB).messages).toMatchObject([
      { type: 'user_text', content: body, transcriptMessageId: 'user-1', modelContent: metadata },
      { type: 'assistant_text', transcriptMessageId: 'assistant-1' },
    ]))
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    const { container } = render(<MessageList />)
    const bubble = container.querySelector<HTMLElement>('[data-message-shell="user"]')!
    fireEvent.click(await enabledEditButton(bubble))
    const editor = screen.getByRole('textbox', { name: 'Edited message' })
    expect(editor).toHaveTextContent(body)
    expect(editor).not.toHaveTextContent(/command-args|session_references/)
    expect(editor.querySelectorAll('[data-mention-id="prior"]')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    expect(rewind).toHaveBeenNthCalledWith(1, ACTIVE_TAB, { ...firstPreview, expectedContent: metadata })
    expect(rewind).toHaveBeenNthCalledWith(2, ACTIVE_TAB, { ...firstSelector, expectedContent: metadata, mode: 'conversation' })
    expect(sendMessage).toHaveBeenCalledWith(ACTIVE_TAB, body, [], expect.objectContaining({
      sessionReferences: [{ sessionId: 'prior' }],
    }))
  })

  it('keeps one command after history precedes its replay and the composer label differs from the input', async () => {
    const content = '/audit  Use the Skill tool with skill: "tools:review" for this request.'
    const displayContent = '/audit  @review'
    const metadata = '<command-name>/audit</command-name><command-args> Use the Skill tool with skill: "tools:review" for this request.</command-args>'
    setup([{ id: 'client', type: 'user_text', content: displayContent, modelContent: content, awaitingReplay: true, timestamp: 1 }], [], {
      pendingCliInputs: [{ id: 'client', content, displayContent, createdAt: 1, messageUuid: 'user-1' }],
    })
    vi.spyOn(useWorkflowStore.getState(), 'hydrateSession').mockResolvedValue(undefined)
    vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [
      { id: 'user-1', type: 'user', timestamp: '2026-12-01T00:00:00Z', content: metadata },
    ] })
    const store = useChatStore.getState()
    await store.loadHistory(ACTIVE_TAB)
    expect(store.getSession(ACTIVE_TAB).messages).toMatchObject([
      { id: 'client', content: displayContent, modelContent: metadata, transcriptMessageId: 'user-1', awaitingReplay: false },
    ])
    store.handleServerMessage(ACTIVE_TAB, { type: 'user_message_replay', content: content.replace('  ', ' ') })
    expect(store.getSession(ACTIVE_TAB).messages).toHaveLength(1)
    const { container } = render(<MessageList />)
    const bubble = container.querySelector('[data-message-shell="user"]')
    expect(bubble).toHaveTextContent('/audit @review')
    expect(bubble).not.toHaveTextContent(/command-name|command-args|Use the Skill tool/)
  })

  it('does not attach a changed command or another turn’s session selection to a live prompt', async () => {
    const content = '/audit check @prior'
    setup([
      { id: 'local', type: 'user_text', content, transcriptMessageId: 'user-1', timestamp: 1 },
      { id: 'unidentified', type: 'user_text', content, timestamp: 1 },
      { id: 'new', type: 'user_text', content, awaitingReplay: true, timestamp: 2 },
    ], [], { pendingCliInputs: [{ id: 'new', content, displayContent: content, createdAt: 2, messageUuid: 'user-2' }] })
    const envelope = '\n\n<session_references>\nRead the referenced history.\n[{"sessionId":"different"}]\n</session_references>'
    const entry = (id: string, args: string) => ({
      id, type: 'user' as const, timestamp: '2026-12-01T00:00:00Z',
      content: `<command-name>/audit</command-name><command-args>${args}</command-args>`,
    })
    const own = entry('user-2', 'check @prior')
    vi.spyOn(useWorkflowStore.getState(), 'hydrateSession').mockResolvedValue(undefined)
    vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [
      entry('user-1', 'different body' + envelope), entry('peer', 'check @prior' + envelope), own,
    ] })
    const store = useChatStore.getState()
    await store.loadHistory(ACTIVE_TAB)
    await store.loadHistory(ACTIVE_TAB)
    const messages = store.getSession(ACTIVE_TAB).messages
    expect(messages).toMatchObject([
      { id: 'local', content, transcriptMessageId: 'user-1' },
      { id: 'unidentified', content },
      { id: 'new', content, transcriptMessageId: 'user-2', modelContent: own.content },
    ])
    expect(messages[0]).not.toHaveProperty('modelContent')
    expect(messages[1]).not.toHaveProperty('modelContent')
    expect(messages.some(message => 'sessionReferences' in message)).toBe(false)
  })

  it('removes the original session identity when the edited prompt replaces its pill with literal text', async () => {
    const { sendMessage } = setup([{
      id: 'user-1', type: 'user_text', content: 'Compare @review', timestamp: 1,
      sessionReferences: [{ sessionId: 'review' }],
    }, oneTurn[1]!], [checkpoint('user-1', 0, 1)])
    vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    render(<MessageList />)
    const editor = await openEditorFor('Compare @review')
    expect(editor.querySelector('[data-mention-id="review"]')).toBeInTheDocument()
    typeAndSend(editor, 'Compare @review')
    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    expect(sendMessage.mock.calls[0]![3].sessionReferences).toBeUndefined()
  })

  it('never substitutes a different checkpoint for a known transcript id at the same index', async () => {
    setup(oneTurn, [checkpoint('wrong-id', 0, 1)])
    render(<MessageList />)
    await screen.findByText('Build a page')
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('button', { name: 'Roll back conversation' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit and resend' })).toBeNull()
  })

  it.each(['local', 'lan', 'remote'])('uses the %s undo choices and returns the original team prompt to the composer', async host => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.connected = true
    if (host === 'local') workspace.projectRoot = '/project'
    workspace.remote = host === 'remote'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const local = host === 'local'
    const code = { available: true, filesChanged: ['src/file.ts'], insertions: 1, deletions: 0 }
    const original = '@"/project/file.ts" ' + withAgentTeamRequest('Use the Skill tool with skill: "review" for this request. Check this')
    const { sendMessage, reloadHistory } = setup([
      {
        id: 'live-user', type: 'user_text', transcriptMessageId: 'user-1', content: 'Check this',
        modelContent: original, sessionReferences: [{ sessionId: 'source' }], timestamp: 1,
      },
      oneTurn[1]!,
    ], [checkpoint('user-1', 0, 1, { code, unverifiedChangeSources: ['Bash'] })], { historyWindowed: true })
    useChatStore.setState({ queueComposerPrefill: useChatStore.getInitialState().queueComposerPrefill })
    reloadHistory.mockImplementation(async () => useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState() } }))
    const mode = local ? 'conversation' : 'both'
    const selector = {
      targetUserMessageId: 'user-1', expectedContent: original,
      ...(local ? { mode: 'conversation' } : { userMessageIndex: 0, expectedUserMessageCount: 1, expectedLastUserMessageId: 'user-1' }),
    }
    const rewind = vi.spyOn(sessionsApi, 'rewind')
      .mockResolvedValueOnce(rewindResult({
        code, previewToken: 'team-preview', restoreRevision: 'team-files', unverifiedChangeSources: ['Bash'],
      }))
      .mockResolvedValue(rewindResult({
        mode, code, conversation: { messagesRemoved: 2, removedMessageIds: ['user-1', 'assistant-1'] },
      }))
    render(<MessageList />)

    const card = await screen.findByRole('region', { name: 'Turn changed files' })
    const undo = within(card).getByRole('button', { name: local ? 'Roll back conversation' : 'Undo current turn changes' })
    if (local) {
      expect(undo).toHaveAttribute('title', 'Files on disk will not be changed.')
      expect(card).not.toHaveTextContent('Undo restores')
    }
    fireEvent.click(undo)
    await conversationUndoButton()
    expect(rewind).toHaveBeenCalledExactlyOnceWith(
      ACTIVE_TAB, { ...selector, dryRun: true }, ...(local ? [] : [expect.any(AbortSignal)]),
    )
    const dialog = within(await screen.findByRole('dialog', { name: 'Undo current turn?' }))
    if (local) {
      expect(dialog.queryByRole('button', { name: 'Undo current turn' })).toBeNull()
      expect(dialog.getByText(/Files on disk will not be changed/)).toBeVisible()
    } else {
      expect(dialog.getByText(/restore tracked files/)).toBeVisible()
    }
    const confirm = dialog.getByRole('button', { name: local ? 'Roll back conversation only' : 'Undo current turn' })
    act(() => { confirm.click(); confirm.click() })
    await waitFor(() => expect(reloadHistory).toHaveBeenCalledOnce())
    expect(rewind).toHaveBeenCalledTimes(2)
    expect(rewind).toHaveBeenLastCalledWith(ACTIVE_TAB, {
      ...selector, mode, previewToken: 'team-preview',
      ...(!local && { expectedRestoreRevision: 'team-files' }),
    })
    expect(useChatStore.getState().sessions[ACTIVE_TAB]?.composerPrefill).toMatchObject({
      text: '@review Check this', agentTeam: true, sessionReferences: [{ sessionId: 'source' }],
      attachments: [{ path: '/project/file.ts' }], mentions: [{ kind: 'skill', id: 'review' }],
    })
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('preserves an approval arriving during undo history refresh and keeps the prompt unsent', async () => {
    const { sendMessage, queueComposerPrefill } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    useChatStore.setState({ reloadHistory: useChatStore.getInitialState().reloadHistory })
    const permission = { requestId: 'late', toolName: 'Read', input: {} }
    vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    vi.spyOn(sessionsApi, 'getFullHistory').mockImplementationOnce(async () => {
      useChatStore.setState(state => ({ sessions: {
        [ACTIVE_TAB]: { ...state.sessions[ACTIVE_TAB]!, pendingPermission: permission },
      } }))
      return { messages: [] }
    })
    render(<MessageList />)
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back conversation' }))
    fireEvent.click(await conversationUndoButton())
    await waitFor(() => expect(queueComposerPrefill).toHaveBeenCalledWith(ACTIVE_TAB, expect.objectContaining({ text: 'Build a page' })))
    expect(useChatStore.getState().sessions[ACTIVE_TAB]?.pendingPermission).toEqual(permission)
    expect(sendMessage).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts.some(toast => toast.type === 'success')).toBe(false)
  })

  it.each([
    { change: 'new turn', state: { historyMutationEpoch: 1 } },
    { change: 'reconnect', state: { awaitingReconnectSync: true } },
    { change: 'new approval', state: { pendingPermission: { requestId: 'new', toolName: 'Read', input: {} } } },
    { change: 'new launch', state: { isPreparingTurn: true } },
  ])('rejects an open undo confirmation after a $change', async ({ state }) => {
    const { sendMessage, queueComposerPrefill, stopGeneration } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    render(<MessageList />)
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back conversation' }))
    const confirm = await conversationUndoButton()
    await act(async () => {
      useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState({ messages: oneTurn, ...state }) } })
      confirm.click()
    })
    expect(rewind).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, firstPreview)
    expect(stopGeneration).not.toHaveBeenCalled()
    expect(queueComposerPrefill).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('offers edit only on prompts the rewind API can target', async () => {
    setup([
      ...threeTurns.slice(0, 4),
      { id: 'collab', type: 'user_text', content: 'Delivered from elsewhere', collaboration: { sourceSessionId: 's2' }, timestamp: 5 },
      { id: 'assistant-c', type: 'assistant_text', content: 'Ack', timestamp: 6 },
    ], [checkpoint('user-1', 0, 3), checkpoint('collab', 2, 3)])
    render(<MessageList />)

    const first = (await screen.findByText('First prompt')).closest('[data-message-shell="user"]') as HTMLElement
    await enabledEditButton(first)
    const second = screen.getByText('Second prompt').closest('[data-message-shell="user"]') as HTMLElement
    expect(within(second).queryByRole('button', { name: 'Edit and resend' })).toBeNull()
    const collab = screen.getByText('Delivered from elsewhere').closest('[data-message-shell="user"]') as HTMLElement
    expect(within(collab).queryByRole('button', { name: 'Edit and resend' })).toBeNull()
  })

  it('keeps edit visible but disabled, with the reason, while a turn runs; none in a side chat', async () => {
    setup(oneTurn, [checkpoint('user-1', 0, 1)])
    const { unmount } = render(<MessageList />)
    await enabledEditButton((await screen.findByText('Build a page')).closest('[data-message-shell="user"]') as HTMLElement)

    act(() => {
      const current = useChatStore.getState().sessions[ACTIVE_TAB]!
      useChatStore.setState({ sessions: { [ACTIVE_TAB]: { ...current, chatState: 'thinking' } } })
    })
    const busy = editButtonIn('Build a page')
    expect(busy.disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Edit and resend', description: 'Editing is available once this turn finishes.' })).toBe(busy)
    expect(busy.closest('[title]')?.getAttribute('title')).toBe('Editing is available once this turn finishes.')
    unmount()

    setup(oneTurn, [checkpoint('user-1', 0, 1)])
    useSideChatStore.setState({ entries: { [ACTIVE_TAB]: { sessionId: ACTIVE_TAB, parentSessionId: 'parent' } as never } })
    render(<MessageList />)
    await screen.findByText('Build a page')
    await waitFor(() => expect(sessionsApi.getTurnCheckpoints).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('button', { name: 'Edit and resend' })).toBeNull()
  })

  it.each([
    ['lan', 'active'], ['remote', 'resume'], ['desktop', 'active'], ['desktop', 'resume'],
  ] as const)('keeps %s Antigravity file review with only supported message actions (%s)', async (host, state) => {
    const desktop = host === 'desktop'
    vi.spyOn(desktopRuntime, 'isDesktopRuntime').mockReturnValue(desktop)
    if (!desktop) {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      workspace.remote = host === 'remote'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      document.documentElement.setAttribute('data-touch-h5', 'true')
      onTestFinished(() => document.documentElement.removeAttribute('data-touch-h5'))
    }
    const code = { available: true, filesChanged: ['file.ts'], insertions: 1, deletions: 0 }
    setup(oneTurn, [checkpoint('user-1', 0, 1, { code })], { antigravity: { state } })
    render(<MessageList mobileLayout={!desktop} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Show 1 changed files' }))
    expect(screen.getByRole('button', { name: 'Open file.ts in workspace' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /Undo current turn changes|Roll back conversation/ })).toBeNull()
    if (!desktop) fireEvent.contextMenu(screen.getByText('Build a page'))
    const role = desktop ? 'button' : 'menuitem'
    expect(screen.getByRole(role, { name: desktop ? 'Copy prompt' : 'Copy' })).toBeEnabled()
    expect(screen.queryByRole(role, { name: /Edit and resend/ })).toBeNull()
    const fork = screen.queryByRole(role, { name: 'Fork a new conversation' })
    if (desktop) expect(fork).toBeEnabled()
    else expect(fork).toBeNull()
  })

  it('stops an Antigravity review card from previewing a rejected rewind', async () => {
    const code = { available: true, filesChanged: ['file.ts'], insertions: 1, deletions: 0 }
    setup(oneTurn, [checkpoint('user-1', 0, 1, { code })], { antigravity: { state: 'available' } })
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockRejectedValue(new Error('Unexpected rewind'))
    render(<MessageList />)
    const undo = await screen.findByRole('button', { name: 'Undo current turn changes' })
    undo.addEventListener('click', () => {
      useChatStore.getState().handleServerMessage(ACTIVE_TAB, { type: 'antigravity_session', state: 'active' })
    }, { once: true })
    await act(async () => { fireEvent.click(undo) })
    expect(useUIStore.getState().toasts.at(-1)?.message).toBe('This CLI or platform does not support this action.')
    expect(screen.queryByRole('button', { name: 'Undo current turn changes' })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(rewind).not.toHaveBeenCalled()
  })

  it('skips the conversation recheck if Antigravity is bound during confirmation of a failed file preview', async () => {
    setup(oneTurn, [checkpoint('user-1', 0, 1, { code: fileChange })])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockRejectedValue(new Error('Backup unavailable'))
    render(<MessageList />)
    fireEvent.click(await screen.findByRole('button', { name: 'Undo current turn changes' }))
    const confirm = await conversationUndoButton()
    expect(screen.getByRole('alert')).toHaveTextContent('Backup unavailable')
    confirm.addEventListener('click', () => {
      useChatStore.getState().handleServerMessage(ACTIVE_TAB, { type: 'antigravity_session', state: 'active' })
    }, { once: true })
    await act(async () => { fireEvent.click(confirm) })
    expect(rewind).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Show 1 changed files' })).toBeEnabled()
  })

  it('keeps a CLI prompt editable and forkable until Antigravity is bound', async () => {
    setup(oneTurn, [checkpoint('user-1', 0, 1)], {
      nativeAgent: { state: 'available' }, antigravity: { state: 'available' },
    })
    const branch = vi.spyOn(sessionsApi, 'branch').mockRejectedValue(new Error('Unexpected fork'))
    render(<MessageList />)
    await waitFor(() => expect(editButtonIn('Build a page')).toBeEnabled())
    const fork = screen.getByRole('button', { name: 'Fork a new conversation' })
    fork.addEventListener('click', () => {
      useChatStore.getState().handleServerMessage(ACTIVE_TAB, { type: 'antigravity_session', state: 'resume' })
    }, { once: true })
    await act(async () => { fireEvent.click(fork) })
    expect(branch).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /Fork a new conversation|Edit and resend|Roll back conversation/ })).toBeNull()
  })

  function setWorkerState(state: 'running' | 'idle' | 'paused' | 'launching' | 'no-control', sessionId = ACTIVE_TAB) {
    const runtime = { providerId: 'fixture', modelId: 'model' }
    const plan: TeamPlanRecord = {
      schemaVersion: 1, sessionId, planId: 'plan', teamName: 'review', incarnationId: 'current',
      revision: 2, state: state === 'launching' ? 'launching' : 'running', workDir: '/repo', createdAt: 1, updatedAt: 2,
      leaderRuntime: runtime, members: [], tasks: [],
    }
    useTeamPlanStore.setState({ bySession: { [sessionId]: {
      plan, loading: false, busy: false, error: null, conflict: false,
      control: state === 'launching' || state === 'no-control' ? undefined : {
        revision: 1, state: state === 'paused' ? 'paused' : 'running', members: [{
          id: 'worker', name: 'Worker', sessionId: 'worker-1', runtime, state, selectable: state === 'paused', requestIds: [],
        }],
      },
    } } })
  }

  it('uses only a matching live team snapshot for a busy worker when control is missing', async () => {
    onTestFinished(() => {
      useTeamPlanStore.setState({ bySession: {} })
      useTeamStore.getState().clearTeam()
    })
    setup(oneTurn, [checkpoint('user-1', 0, 1)])
    setWorkerState('no-control')
    function snapshot(incarnationId: string, activity: 'active' | 'idle') {
      useTeamStore.setState({ workbenchesBySession: { [ACTIVE_TAB]: {
        teamName: 'review', source: 'live', loading: false, error: null, snapshots: [{
          version: incarnationId, generatedAt: '2026-12-28T12:00:00Z', tasks: [], messages: [],
          team: {
            name: 'review', leadSessionId: ACTIVE_TAB, incarnationId, leadAgentId: 'lead', members: [
              { agentId: 'lead', role: 'lead', status: 'running', activity: 'active' },
              { agentId: 'worker', role: 'worker', status: 'running', activity, sessionId: 'worker-1' },
            ],
          },
        }],
      } } })
    }
    snapshot('old', 'active')
    render(<MessageList />)
    await waitFor(() => expect(editButtonIn('Build a page')).toBeEnabled())
    act(() => snapshot('current', 'active'))
    expect(editButtonIn('Build a page')).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Fork a new conversation' })).toBeNull()
    act(() => snapshot('current', 'idle'))
    expect(editButtonIn('Build a page')).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Fork a new conversation' })).toBeEnabled()
  })

  it('does not send a rewind Stop when a team launches during confirmation', async () => {
    onTestFinished(() => { useTeamPlanStore.setState({ bySession: {} }) })
    const { stopGeneration } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    render(<MessageList />)
    const undo = await screen.findByRole('button', { name: 'Roll back conversation' })
    act(() => useChatStore.setState(state => ({ sessions: {
      [ACTIVE_TAB]: { ...state.sessions[ACTIVE_TAB]!, chatState: 'thinking', stopTurnId: 'turn' },
    } })))
    fireEvent.click(undo)
    const confirm = await conversationUndoButton()
    act(() => setWorkerState('launching'))
    await act(async () => { fireEvent.click(confirm) })
    expect(stopGeneration).not.toHaveBeenCalled()
    expect(rewind).toHaveBeenCalledOnce()
  })

  it('rechecks a team worker starting during a fork click', async () => {
    onTestFinished(() => { useTeamPlanStore.setState({ bySession: {} }) })
    const branch = vi.spyOn(sessionsApi, 'branch').mockRejectedValue(new Error('Unexpected fork'))
    setup(oneTurn, [checkpoint('user-1', 0, 1)])
    render(<MessageList />)
    const button = screen.getByRole('button', { name: 'Fork a new conversation' })
    button.addEventListener('click', () => setWorkerState('running'), { once: true })
    await act(async () => { fireEvent.click(button) })
    expect(branch).not.toHaveBeenCalled()
  })

  it.each(['preview', 'confirmation'])('keeps the draft when a team worker starts during edit %s', async stage => {
    onTestFinished(() => { useTeamPlanStore.setState({ bySession: {} }) })
    const { sendMessage, stopGeneration } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    rewind.mockImplementationOnce(async () => {
      if (stage === 'preview') setWorkerState('running')
      return rewindResult({
        restoreRevision: 'files',
        code: { available: true, filesChanged: ['app.ts'], insertions: 1, deletions: 0 },
      })
    })
    render(<MessageList />)
    const editor = await openEditorFor('Build a page')
    await act(async () => typeAndSend(editor, 'Keep this draft'))
    if (stage === 'confirmation') {
      const dialog = screen.getByRole('dialog', { name: 'Edit and resend?' })
      act(() => setWorkerState('running'))
      await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Roll back conversation only and send' })) })
    }
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(rewind).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, firstPreview)
    expect(sendMessage).not.toHaveBeenCalled()
    expect(stopGeneration).not.toHaveBeenCalled()
    expect(editor).toHaveTextContent('Keep this draft')
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    act(() => setWorkerState('idle'))
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })

  it('updates the open phone edit and fork menu when only the current team worker is busy', async () => {
    document.documentElement.setAttribute('data-touch-h5', 'true')
    onTestFinished(() => {
      document.documentElement.removeAttribute('data-touch-h5')
      useTeamPlanStore.setState({ bySession: {} })
    })
    setup(oneTurn, [checkpoint('user-1', 0, 1)])
    setWorkerState('running', 'another-lead')
    render(<MessageList mobileLayout />)
    fireEvent.contextMenu(screen.getByText('Build a page'))
    const edit = () => screen.getByRole('menuitem', { name: /Edit and resend/ })
    const fork = () => screen.queryByRole('menuitem', { name: 'Fork a new conversation' })
    await waitFor(() => expect(edit()).toBeEnabled())
    expect(fork()).toBeEnabled()

    act(() => setWorkerState('running'))
    expect(edit()).toBeDisabled()
    expect(edit()).toHaveTextContent('running background tasks')
    expect(fork()).toBeNull()
    for (const state of ['idle', 'paused'] as const) {
      act(() => setWorkerState(state))
      expect(edit()).toBeEnabled()
      expect(fork()).toBeEnabled()
    }
  })

  it('keeps edit disabled while a background task runs, even when the checkpoints never loaded, then enables it', async () => {
    const runningTask = {
      taskId: 'shell-1', status: 'running', taskType: 'local_bash', description: 'npm run dev', startedAt: 1, updatedAt: 2,
    } as const
    setup(oneTurn, [checkpoint('user-1', 0, 1)], { backgroundAgentTasks: { 'shell-1': runningTask } })
    render(<MessageList />)
    await screen.findByText('Build a page')

    const blocked = editButtonIn('Build a page')
    expect(blocked.disabled).toBe(true)
    expect(screen.getByRole('button', {
      name: 'Edit and resend',
      description: 'Editing is available once the running background tasks finish or are stopped.',
    })).toBe(blocked)
    expect(sessionsApi.getTurnCheckpoints).not.toHaveBeenCalled()

    act(() => {
      const current = useChatStore.getState().sessions[ACTIVE_TAB]!
      useChatStore.setState({ sessions: { [ACTIVE_TAB]: {
        ...current, backgroundAgentTasks: { 'shell-1': { ...runningTask, status: 'completed', updatedAt: 3 } },
      } } })
    })
    const bubble = screen.getByText('Build a page').closest('[data-message-shell="user"]') as HTMLElement
    await enabledEditButton(bubble)
  })

  it('says the prompt is being checked while the checkpoints load, and why when they fail', async () => {
    let rejectCheckpoints!: (error: Error) => void
    setup(oneTurn, [])
    vi.mocked(sessionsApi.getTurnCheckpoints).mockReturnValue(new Promise((_, reject) => { rejectCheckpoints = reject }))
    render(<MessageList />)
    await screen.findByText('Build a page')
    await waitFor(() => expect(editButtonIn('Build a page').disabled).toBe(true))
    expect(screen.getByRole('button', { name: 'Edit and resend', description: 'Checking whether this prompt can be rewound…' })).toBeTruthy()

    await act(async () => { rejectCheckpoints(new Error('checkpoint store offline')) })
    await waitFor(() => expect(screen.getByRole('button', {
      name: 'Edit and resend',
      description: "Editing is unavailable: this session's checkpoints could not be loaded.",
    })).toBeTruthy())
    expect(editButtonIn('Build a page').disabled).toBe(true)
  })

  it('still edits a prompt past the checkpoint preview budget, rolling back the conversation only', async () => {
    const { sendMessage } = setup(oneTurn, [])
    vi.mocked(sessionsApi.getTurnCheckpoints).mockRejectedValue(new ApiError(413, { error: 'HISTORY_CHECKPOINT_PREVIEW_LIMIT' }))
    // The dry run finds changed files; this mode has told the user file undo
    // is unavailable, so they must not be offered back.
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult({
      code: { available: true, filesChanged: ['app.ts'], insertions: 1, deletions: 0 },
    }))
    render(<MessageList />)
    await screen.findByRole('region', { name: 'Workspace changed files' })

    typeAndSend(await openEditorFor('Build a page'), 'Build a landing page')

    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(rewind).toHaveBeenNthCalledWith(1, ACTIVE_TAB, {
      targetUserMessageId: 'user-1', userMessageIndex: 0, expectedContent: 'Build a page', dryRun: true,
      expectedLastUserMessageId: 'user-1',
    })
    expect(rewind).toHaveBeenNthCalledWith(2, ACTIVE_TAB, {
      targetUserMessageId: 'user-1', userMessageIndex: 0, expectedContent: 'Build a page', mode: 'conversation',
      expectedUserMessageCount: 1, expectedLastUserMessageId: 'user-1',
    })
  })

  it('offers no edit past the budget for a live prompt that has no transcript id yet', async () => {
    setup([
      { id: 'live-user', type: 'user_text', content: 'Live prompt', timestamp: 1 },
      { id: 'live-reply', type: 'assistant_text', content: 'Live answer', timestamp: 2 },
    ], [])
    vi.mocked(sessionsApi.getTurnCheckpoints).mockRejectedValue(new ApiError(413, { error: 'HISTORY_CHECKPOINT_PREVIEW_LIMIT' }))
    render(<MessageList />)
    await screen.findByRole('region', { name: 'Workspace changed files' })
    expect(screen.queryByRole('button', { name: 'Edit and resend' })).toBeNull()
  })

  it('edits a prompt that was stopped before any reply by rewinding the conversation only', async () => {
    // The server lists no checkpoint for a turn without a response, so the
    // action must not wait on (or depend on) one.
    const { sendMessage } = setup([
      { id: 'user-1', type: 'user_text', content: 'Build a pgae', transcriptMessageId: 'transcript-1', timestamp: 1 },
      { id: 'stopped-1', type: 'system', content: 'Stopped', generationStopped: true, transcriptMessageId: 'stopped-t', timestamp: 2 },
    ], [])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult({
      target: { targetUserMessageId: 'transcript-1', userMessageIndex: 0, userMessageCount: 1 },
    }))
    render(<MessageList />)

    typeAndSend(await openEditorFor('Build a pgae'), 'Build a page')

    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(rewind).toHaveBeenNthCalledWith(1, ACTIVE_TAB, {
      targetUserMessageId: 'transcript-1', userMessageIndex: 0, expectedContent: 'Build a pgae', dryRun: true,
      expectedLastUserMessageId: 'transcript-1',
    })
    expect(rewind).toHaveBeenNthCalledWith(2, ACTIVE_TAB, {
      targetUserMessageId: 'transcript-1', userMessageIndex: 0, expectedContent: 'Build a pgae', mode: 'conversation',
      expectedUserMessageCount: 1, expectedLastUserMessageId: 'transcript-1',
    })
    expect(sendMessage).toHaveBeenCalledWith(ACTIVE_TAB, 'Build a page', [], expect.objectContaining({ displayContent: 'Build a page' }))
  })

  it('does not offer edit on the prompt that is still being answered', async () => {
    setup([
      { id: 'live-1', type: 'user_text', content: 'Running prompt', transcriptMessageId: 'transcript-1', timestamp: 1 },
    ], [], { chatState: 'thinking' })
    render(<MessageList />)
    await screen.findByText('Running prompt')
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByRole('button', { name: 'Edit and resend' })).toBeNull()
  })

  it.each(['local', 'paired'])('keeps a %s phone prompt with unknown delivery until replay supplies its id', async host => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (host === 'local') workspace.projectRoot = '/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const { sendMessage } = setup([
      { id: 'live-1', type: 'user_text', content: 'Unconfirmed', awaitingReplay: true, timestamp: 1 },
    ], [])
    render(<MessageList />)
    const bubble = (await screen.findByText('Unconfirmed')).closest('[data-message-shell="user"]') as HTMLElement
    expect(within(bubble).queryByRole('button', { name: 'Edit and resend' })).toBeNull()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(useChatStore.getState().sessions[ACTIVE_TAB]!.messages).toMatchObject([{ id: 'live-1', awaitingReplay: true }])
  })

  it.each([true, false])('keeps a phone prompt with unknown delivery until replay identifies it (local %s)', async local => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (local) workspace.projectRoot = '/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const prompt = { id: 'pending', type: 'user_text' as const, content: 'Awaiting replay', timestamp: 1 }
    const { sendMessage } = setup([{ ...prompt, awaitingReplay: true }], [])
    render(<MessageList />)
    await screen.findByText(prompt.content)
    expect(screen.queryByRole('button', { name: 'Edit and resend' })).toBeNull()
    act(() => useChatStore.setState({ sessions: {
      [ACTIVE_TAB]: makeSessionState({ messages: [{ ...prompt, transcriptMessageId: 'saved' }] }),
    } }))
    expect(await screen.findByRole('button', { name: 'Edit and resend' })).toBeEnabled()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('rewind ownership: keeps a queued CLI prompt with an assigned turn id while replay is outstanding', async () => {
    const content = 'Already handed off'
    const { sendMessage } = setup([
      { id: 'queued-1', type: 'user_text', content, awaitingReplay: true, timestamp: 1 },
    ], [], {
      pendingQueuedMessageId: 'queued-1',
      pendingCliInputs: [{ id: 'queued-1', content, displayContent: content, createdAt: 1 }],
    })
    const store = useChatStore.getState()
    store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'thinking', clientMessageId: 'queued-1', stopTurnId: 'turn-1' })
    store.handleServerMessage(ACTIVE_TAB, { type: 'status', state: 'idle' })
    expect(store.getSession(ACTIVE_TAB).pendingCliInputs).toMatchObject([{ id: 'queued-1', messageUuid: 'turn-1' }])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    render(<MessageList sessionId={ACTIVE_TAB} />)
    const bubble = (await screen.findByText(content)).closest('[data-message-shell="user"]') as HTMLElement
    const edit = within(bubble).queryByRole<HTMLButtonElement>('button', { name: 'Edit and resend' })
    if (edit && !edit.disabled) typeAndSend(await openEditorFor(content), 'Another attempt')
    expect(rewind).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(store.getSession(ACTIVE_TAB).messages).toMatchObject([{ id: 'queued-1', awaitingReplay: true }])
  })

  function sendCliPrompt() {
    setup([], [])
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'))
    const { sendMessage, stopGeneration } = useChatStore.getInitialState()
    useChatStore.setState({ sendMessage, stopGeneration })
    const transport = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    vi.spyOn(wsManager, 'createClientMessageId').mockReturnValueOnce('client-1').mockReturnValue('client-2')
    const store = useChatStore.getState()
    const sent = () => transport.mock.calls.filter(([, frame]) => frame.type === 'user_message')
    store.sendMessage(ACTIVE_TAB, 'Build a page')
    expect(sent()).toMatchObject([[ACTIVE_TAB, { clientMessageId: 'client-1', content: 'Build a page' }]])

    function consumeAndStop() {
      store.handleServerMessage(ACTIVE_TAB, {
        type: 'status', state: 'thinking', clientMessageId: 'client-1', stopTurnId: 'user-1',
      })
      store.handleServerMessage(ACTIVE_TAB, { type: 'input_turn_start', messageUuids: ['user-1'] })
      expect(store.stopGeneration(ACTIVE_TAB, { turnId: 'user-1' })).toBe(true)
      store.handleServerMessage(ACTIVE_TAB, { type: 'stop_accepted' })
      expect(store.getSession(ACTIVE_TAB).chatState).toBe('idle')
    }
    return { store, sent, consumeAndStop }
  }

  it('CLI replay ownership: waits through a failed history refresh and previews the confirmed turn before resending', async () => {
    vi.spyOn(useWorkflowStore.getState(), 'hydrateSession').mockResolvedValue(undefined)
    vi.spyOn(sessionsApi, 'getFullHistory')
      .mockRejectedValueOnce(new ApiError(503, { error: 'History unavailable' }))
      .mockResolvedValue({ messages: [
        { type: 'user', id: 'user-1', content: 'Build a page', timestamp: '2026-01-01T00:00:00Z' },
      ] })
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult({ restoreAvailable: false }))
    const { store, sent, consumeAndStop } = sendCliPrompt()
    consumeAndStop()
    store.handleServerMessage(ACTIVE_TAB, { type: 'message_complete', usage: { input_tokens: 0, output_tokens: 0 } })
    await waitFor(() => expect(store.getSession(ACTIVE_TAB).historyStatus).toBe('error'))
    render(<MessageList />)
    const bubble = (await screen.findByText('Build a page')).closest('[data-message-shell="user"]') as HTMLElement
    const edit = within(bubble).queryByRole<HTMLButtonElement>('button', { name: 'Edit and resend' })
    if (edit && !edit.disabled) typeAndSend(await openEditorFor('Build a page'), 'Premature retry')
    expect(sent()).toHaveLength(1)
    expect(rewind).not.toHaveBeenCalled()
    if (edit) expect(edit).toBeDisabled()
    expect(store.getSession(ACTIVE_TAB).messages).toMatchObject([{ id: 'client-1', awaitingReplay: true }])

    await act(async () => { await store.loadHistory(ACTIVE_TAB) })
    expect(store.getSession(ACTIVE_TAB).messages).toMatchObject([{ transcriptMessageId: 'user-1' }])
    typeAndSend(await openEditorFor('Build a page'), 'Build two pages')
    await screen.findByRole('dialog', { name: 'Edit and resend?' })
    expect(rewind).toHaveBeenCalledExactlyOnceWith(ACTIVE_TAB, {
      targetUserMessageId: 'user-1', userMessageIndex: 0, expectedContent: 'Build a page',
      expectedLastUserMessageId: 'user-1', dryRun: true,
    })
    expect(sent()).toHaveLength(1)
  })

  it('CLI replay ownership: rechecks a previously opened editor when the CLI consumes the prompt before submit', async () => {
    const { store, sent, consumeAndStop } = sendCliPrompt()
    // An idle snapshot can arrive before the thinking frame assigns the SDK id.
    store.handleServerMessage(ACTIVE_TAB, {
      type: 'permission_requests_snapshot', turnActive: false, toolRequestIds: [], computerUseRequestIds: [],
    })
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    render(<MessageList />)
    await openEditorFor('Build a page')
    setComposerText('Build two pages')
    const submit = screen.getByRole('button', { name: 'Send' })
    act(() => {
      consumeAndStop()
      submit.click()
    })
    expect(sent()).toHaveLength(1)
    expect(rewind).not.toHaveBeenCalled()
    expect(store.getSession(ACTIVE_TAB).messages).toMatchObject([{ id: 'client-1', awaitingReplay: true }])
    expect(screen.getByRole('textbox', { name: 'Edited message' })).toHaveTextContent('Build two pages')
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
  })

  it('replaces a prompt the CLI never acknowledged without any rewind', async () => {
    const { sendMessage } = setup([
      { id: 'live-1', type: 'user_text', content: 'Build a pgae', awaitingReplay: true, timestamp: 1 },
    ], [])
    const rewind = vi.spyOn(sessionsApi, 'rewind')
    render(<MessageList />)

    typeAndSend(await openEditorFor('Build a pgae'), 'Build a page')

    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    expect(sendMessage).toHaveBeenCalledWith(ACTIVE_TAB, 'Build a page', [], {
      displayContent: 'Build a page',
      displayAttachments: [],
    })
    expect(rewind).not.toHaveBeenCalled()
    // The unsent bubble is gone, so the edit is not shown beside its typo.
    expect(useChatStore.getState().sessions[ACTIVE_TAB]!.messages.map((message) => message.id)).toEqual([])
    expect(screen.queryByRole('textbox', { name: 'Edited message' })).toBeNull()
  })

  it('keeps an unacknowledged prompt that a later turn has followed uneditable', async () => {
    setup([
      { id: 'live-1', type: 'user_text', content: 'Lost prompt', awaitingReplay: true, timestamp: 1 },
      { id: 'user-2', type: 'user_text', content: 'Next prompt', transcriptMessageId: 'transcript-2', timestamp: 2 },
      { id: 'assistant-2', type: 'assistant_text', content: 'Answer', timestamp: 3 },
    ], [checkpoint('transcript-2', 1, 2)])
    render(<MessageList />)
    await enabledEditButton((await screen.findByText('Next prompt')).closest('[data-message-shell="user"]') as HTMLElement)
    const lost = screen.getByText('Lost prompt').closest('[data-message-shell="user"]') as HTMLElement
    expect(within(lost).queryByRole('button', { name: 'Edit and resend' })).toBeNull()
  })

  it('shows the original expertise and sends it as metadata after replacing the transcript', async () => {
    const expertise: ExpertiseSelection = { version: 1, ids: ['research', 'coding'] }
    const { sendMessage, reloadHistory } = setup([
      {
        id: 'user-1', type: 'user_text', content: 'Reproduce this paper', transcriptMessageId: 'user-1',
        timestamp: 1, expertise,
      },
      { id: 'assistant-1', type: 'assistant_text', content: 'Done', timestamp: 2 },
    ], [checkpoint('user-1', 0, 1)])
    const runtime = useSessionCliRuntimeStore.getState()
    const originalExpertise = useExpertiseStore.getState()
    useExpertiseStore.setState({ status: 'ready' })
    runtime.apply(ACTIVE_TAB, 'bundled')
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    reloadHistory.mockImplementation(async () => {
      useChatStore.setState({ sessions: { [ACTIVE_TAB]: makeSessionState() } })
    })
    try {
      render(<MessageList />)
      expect((await screen.findByRole('note', { name: 'Expertise' })).textContent).toBe('Research, Coding')
      const textbox = await openEditorFor('Reproduce this paper')
      expect(textbox.textContent).toBe('Reproduce this paper')
      typeAndSend(textbox, 'Reproduce the experiment')
      await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
      expect(rewind).toHaveBeenLastCalledWith(ACTIVE_TAB, expect.objectContaining({
        expectedContent: 'Reproduce this paper', mode: 'conversation',
      }))
      expect(sendMessage).toHaveBeenCalledWith(ACTIVE_TAB, 'Reproduce the experiment', [], {
        displayContent: 'Reproduce the experiment', displayAttachments: [], expertise,
      })
    } finally {
      act(() => {
        useSessionCliRuntimeStore.setState(runtime, true)
        useExpertiseStore.setState(originalExpertise, true)
      })
    }
  })

  it('resends the latest text-only turn straight away: dry run, conversation rewind, reload, send', async () => {
    const { reloadHistory, sendMessage, queueComposerPrefill } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    render(<MessageList />)

    const textbox = await openEditorFor('Build a page')
    expect(textbox.textContent).toBe('Build a page')
    typeAndSend(textbox, 'Build a landing page')

    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(rewind).toHaveBeenCalledTimes(2)
    expect(rewind).toHaveBeenNthCalledWith(1, ACTIVE_TAB, {
      targetUserMessageId: 'user-1', userMessageIndex: 0, expectedContent: 'Build a page', dryRun: true,
      expectedUserMessageCount: 1, expectedLastUserMessageId: 'user-1',
    })
    expect(rewind).toHaveBeenNthCalledWith(2, ACTIVE_TAB, {
      targetUserMessageId: 'user-1', userMessageIndex: 0, expectedContent: 'Build a page', mode: 'conversation',
      expectedUserMessageCount: 1, expectedLastUserMessageId: 'user-1',
    })
    expect(sendMessage).toHaveBeenCalledWith(ACTIVE_TAB, 'Build a landing page', [], {
      displayContent: 'Build a landing page',
      displayAttachments: [],
    })
    // The edit is sent into the rewound history, never before it is reloaded.
    expect(reloadHistory.mock.invocationCallOrder[0]!)
      .toBeGreaterThan(rewind.mock.invocationCallOrder[1]!)
    expect(sendMessage.mock.invocationCallOrder[0]!)
      .toBeGreaterThan(reloadHistory.mock.invocationCallOrder[0]!)
    expect(queueComposerPrefill).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: 'Edited message' })).toBeNull()
  })

  it('lets the open editor draw its menus past the row: no paint containment while editing', async () => {
    setup(oneTurn, [checkpoint('user-1', 0, 1)])
    render(<MessageList />)

    const row = (await openEditorFor('Build a page')).closest('.chat-render-item') as HTMLElement
    expect(row.className).not.toContain('chat-render-item--cv')

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect((screen.getByText('Build a page').closest('.chat-render-item') as HTMLElement).className)
      .toContain('chat-render-item--cv')
  })

  it('says how many later turns an older edit deletes, and Cancel changes nothing', async () => {
    const { sendMessage } = setup(threeTurns, [
      checkpoint('user-1', 0, 3), checkpoint('user-2', 1, 3), checkpoint('user-3', 2, 3),
    ])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult({
      target: { targetUserMessageId: 'user-1', userMessageIndex: 0, userMessageCount: 3 },
    }))
    render(<MessageList />)

    const textbox = await openEditorFor('First prompt')
    typeAndSend(textbox, 'First prompt, revised')

    const dialog = await screen.findByRole('dialog', { name: 'Edit and resend?' })
    expect(within(dialog).getByText('The 2 later turn(s) after this message will be deleted, then the edited message is sent.')).toBeTruthy()
    expect(within(dialog).getByText('Files on disk will not be changed.')).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(rewind).toHaveBeenCalledOnce()
    expect(rewind.mock.calls[0]![1]).toMatchObject({ dryRun: true })
    expect(sendMessage).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'Edited message' }).textContent)
      .toBe('First prompt, revised')
    expect(screen.getByText('Second prompt')).toBeTruthy()
  })

  it('restores code and conversation through the authoritative checkpoint when chosen', async () => {
    // The live bubble has a local id; the server's checkpoint names the
    // transcript message, and that is the one the rewind must address.
    const { sendMessage } = setup([
      { id: 'local-1', type: 'user_text', content: 'Edit the file', timestamp: 1 },
      { id: 'assistant-1', type: 'assistant_text', content: 'Edited', timestamp: 2 },
    ], [checkpoint('transcript-1', 0, 1, {
      code: { available: true, filesChanged: ['src/a.ts'], insertions: 1, deletions: 0 },
    })])
    const rewind = vi.spyOn(sessionsApi, 'rewind')
      .mockResolvedValueOnce(rewindResult({
        restoreRevision: 'revision-edit',
        target: { targetUserMessageId: 'transcript-1', userMessageIndex: 0, userMessageCount: 1 },
        code: { available: true, filesChanged: ['src/a.ts'], insertions: 1, deletions: 0 },
      }))
      .mockResolvedValueOnce(rewindResult({
        target: { targetUserMessageId: 'transcript-1', userMessageIndex: 0, userMessageCount: 1 },
        code: { available: true, filesChanged: ['src/a.ts'], insertions: 1, deletions: 0 },
        mode: 'both',
      }))
    render(<MessageList />)

    const textbox = await openEditorFor('Edit the file')
    typeAndSend(textbox, 'Edit the other file')

    const dialog = await screen.findByRole('dialog', { name: 'Edit and resend?' })
    expect(within(dialog).getByText('The reply to this turn will be deleted, then the edited message is sent.')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Roll back conversation only and send' })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Roll back code and conversation and send' }))

    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    expect(rewind).toHaveBeenCalledTimes(2)
    expect(rewind).toHaveBeenNthCalledWith(1, ACTIVE_TAB, {
      targetUserMessageId: 'transcript-1', userMessageIndex: 0, expectedContent: 'Edit the file', dryRun: true,
      expectedUserMessageCount: 1, expectedLastUserMessageId: 'transcript-1',
    })
    expect(rewind).toHaveBeenNthCalledWith(2, ACTIVE_TAB, {
      targetUserMessageId: 'transcript-1', userMessageIndex: 0, expectedContent: 'Edit the file', mode: 'both',
      expectedRestoreRevision: 'revision-edit',
      expectedUserMessageCount: 1, expectedLastUserMessageId: 'transcript-1',
    })
    expect(useUIStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'success', message: 'Rewound 2 messages and restored tracked files.' }),
    ])
  })

  it('offers only the conversation rollback when the files cannot be restored', async () => {
    const { sendMessage } = setup(oneTurn, [checkpoint('user-1', 0, 1, {
      code: { available: true, filesChanged: ['src/a.ts'], insertions: 1, deletions: 0 },
      restoreAvailable: false,
    })])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult({
      code: { available: true, filesChanged: ['src/a.ts'], insertions: 1, deletions: 0 },
      restoreAvailable: false,
    }))
    render(<MessageList />)

    typeAndSend(await openEditorFor('Build a page'), 'Build a smaller page')

    const dialog = await screen.findByRole('dialog', { name: 'Edit and resend?' })
    expect(within(dialog).queryByRole('button', { name: 'Roll back code and conversation and send' })).toBeNull()
    expect(within(dialog).getByText(/incomplete file checkpoint/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Roll back conversation only and send' }))

    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    expect(rewind).toHaveBeenLastCalledWith(ACTIVE_TAB, expect.objectContaining({ mode: 'conversation' }))
  })

  it('keeps the draft and sends nothing when the rewind itself fails', async () => {
    const { reloadHistory, sendMessage } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    vi.spyOn(sessionsApi, 'rewind')
      .mockResolvedValueOnce(rewindResult())
      .mockRejectedValueOnce(new Error('late tool output'))
    render(<MessageList />)

    typeAndSend(await openEditorFor('Build a page'), 'Build a landing page')

    await waitFor(() => expect(useUIStore.getState().toasts).toEqual([
      expect.objectContaining({
        type: 'error',
        message: 'Could not resend the edited message. The conversation was not changed. Details: late tool output',
      }),
    ]))
    expect(reloadHistory).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'Edited message' }).textContent)
      .toBe('Build a landing page')
  })

  it('keeps the draft when the dry run fails', async () => {
    const { sendMessage } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockRejectedValue(new Error('prompt changed'))
    render(<MessageList />)

    typeAndSend(await openEditorFor('Build a page'), 'Build a landing page')

    await waitFor(() => expect(useUIStore.getState().toasts).toHaveLength(1))
    expect(rewind).toHaveBeenCalledOnce()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'Edited message' }).textContent)
      .toBe('Build a landing page')
  })

  it.each(['disabled', 'ready'] as const)('hands the edit to the composer when it cannot be sent after the rewind (expertise %s)', async status => {
    const original = useExpertiseStore.getState()
    onTestFinished(() => useExpertiseStore.setState(original, true))
    useExpertiseStore.setState({ status })
    const { reloadHistory, sendMessage, queueComposerPrefill } = setup(oneTurn, [checkpoint('user-1', 0, 1)])
    reloadHistory.mockRejectedValue(new Error('offline'))
    vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    render(<MessageList />)

    typeAndSend(await openEditorFor('Build a page'), 'Build a landing page')

    await waitFor(() => expect(queueComposerPrefill).toHaveBeenCalledWith(ACTIVE_TAB, {
      text: 'Build a landing page',
      attachments: [],
      ...(status === 'ready' && { expertise: { version: 1, ids: [] } }),
    }, { restoreMissingSession: true }))
    expect(sendMessage).not.toHaveBeenCalled()
    expect(useUIStore.getState().toasts).toEqual([
      expect.objectContaining({ type: 'warning' }),
    ])
  })

  it('cancels with Escape without touching the conversation', async () => {
    setup(oneTurn, [checkpoint('user-1', 0, 1)])
    const rewind = vi.spyOn(sessionsApi, 'rewind')
    render(<MessageList />)

    const textbox = await openEditorFor('Build a page')
    setComposerText('Never mind')
    fireEvent.keyDown(textbox, { key: 'Escape' })

    expect(screen.queryByRole('textbox', { name: 'Edited message' })).toBeNull()
    expect(screen.getByText('Build a page')).toBeTruthy()
    expect(rewind).not.toHaveBeenCalled()
  })

  it('resends workspace references and images with the edited text', async () => {
    const referencePrompt = [
      'Referenced workspace context:',
      '@"src/app.ts:L3-L5":',
      '```typescript',
      'for (;;) {}',
      '```',
    ].join('\n')
    const { sendMessage } = setup([
      {
        id: 'user-1',
        type: 'user_text',
        content: 'Why does this spin?',
        modelContent: `@"/repo/src/app.ts" ${referencePrompt}\n\nWhy does this spin?`,
        attachments: [
          { type: 'file', name: 'app.ts', path: 'src/app.ts', lineStart: 3, lineEnd: 5, quote: 'for (;;) {}' },
          { type: 'image', name: 'shot.png', data: 'data:image/png;base64,AAAA', mimeType: 'image/png' },
        ],
        timestamp: 1,
      },
      { id: 'assistant-1', type: 'assistant_text', content: 'Because', timestamp: 2 },
    ], [checkpoint('user-1', 0, 1)])
    vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(rewindResult())
    render(<MessageList />)

    typeAndSend(await openEditorFor('Why does this spin?'), 'How do I stop it?')

    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    const [, content, attachments, options] = sendMessage.mock.calls[0]!
    expect(content).toBe(`${referencePrompt.replace('src/app.ts:L3-L5', '/repo/src/app.ts:L3-L5')}\n\nHow do I stop it?`)
    expect(attachments).toEqual([
      expect.objectContaining({ type: 'file', path: '/repo/src/app.ts', lineStart: 3, lineEnd: 5, quote: 'for (;;) {}' }),
      { type: 'image', name: 'shot.png', mimeType: 'image/png', data: 'data:image/png;base64,AAAA' },
    ])
    expect(options).toMatchObject({ displayContent: 'How do I stop it?' })
  })
})
