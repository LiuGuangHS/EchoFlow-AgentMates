import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Modal } from '@/components/ui/Modal'
import { ScheduledTasks } from '@/pages/ScheduledTasks'
import { useTaskStore } from '@/stores/taskStore'
import { APP_ZOOM_STORAGE_KEY } from '../lib/appZoom'
import { useSettingsStore } from '../stores/settingsStore'
import { useKeyboardShortcuts } from './useKeyboardShortcuts'
import { useChatStore, type PerSessionState } from '../stores/chatStore'
import { useTabStore } from '../stores/tabStore'
import { useUIStore } from '../stores/uiStore'

vi.mock('@/components/tasks/PromptEditor', () => ({ PromptEditor: () => null }))

function ShortcutHost() {
  useKeyboardShortcuts()
  return null
}

function setNavigatorPlatform(platform: string) {
  Object.defineProperty(window.navigator, 'platform', {
    configurable: true,
    value: platform,
  })
}

function makeIdleSession(overrides: Partial<PerSessionState> = {}): PerSessionState {
  return {
    messages: [],
    chatState: 'idle',
    connectionState: 'connected',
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
    slashCommands: [],
    agentTaskNotifications: {},
    backgroundAgentTasks: {},
    elapsedTimer: null,
    ...overrides,
  }
}

describe('useKeyboardShortcuts app zoom', () => {
  beforeEach(() => {
    window.localStorage.clear()
    document.documentElement.removeAttribute('data-app-zoom-mode')
    document.documentElement.removeAttribute('data-app-zoom-percent')
    document.documentElement.style.removeProperty('--app-zoom')
    document.body.style.removeProperty('zoom')
    useSettingsStore.setState({ uiZoom: 1 })
    setNavigatorPlatform('Win32')
  })

  afterEach(() => {
    cleanup()
  })

  it('handles Ctrl zoom shortcuts on Windows and Linux style platforms', async () => {
    render(<ShortcutHost />)

    fireEvent.keyDown(document, {
      code: 'Equal',
      ctrlKey: true,
      key: '=',
    })

    await waitFor(() => {
      expect(window.localStorage.getItem(APP_ZOOM_STORAGE_KEY)).toBe('1.1')
    })
    expect(useSettingsStore.getState().uiZoom).toBe(1.1)
    expect(document.documentElement.getAttribute('data-app-zoom-percent')).toBe('110')

    fireEvent.keyDown(document, {
      code: 'Minus',
      ctrlKey: true,
      key: '-',
    })

    await waitFor(() => {
      expect(window.localStorage.getItem(APP_ZOOM_STORAGE_KEY)).toBe('1')
    })
    expect(useSettingsStore.getState().uiZoom).toBe(1)

    fireEvent.keyDown(document, {
      code: 'NumpadAdd',
      ctrlKey: true,
      key: '+',
    })
    await waitFor(() => {
      expect(window.localStorage.getItem(APP_ZOOM_STORAGE_KEY)).toBe('1.1')
    })

    fireEvent.keyDown(document, {
      code: 'Digit0',
      ctrlKey: true,
      key: '0',
    })

    await waitFor(() => {
      expect(window.localStorage.getItem(APP_ZOOM_STORAGE_KEY)).toBe('1')
    })
  })

  it('uses Cmd zoom shortcuts on macOS', async () => {
    setNavigatorPlatform('MacIntel')
    render(<ShortcutHost />)

    fireEvent.keyDown(document, {
      code: 'Minus',
      key: '-',
      metaKey: true,
    })

    await waitFor(() => {
      expect(window.localStorage.getItem(APP_ZOOM_STORAGE_KEY)).toBe('0.9')
    })

    fireEvent.keyDown(document, {
      code: 'Equal',
      ctrlKey: true,
      key: '=',
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(window.localStorage.getItem(APP_ZOOM_STORAGE_KEY)).toBe('0.9')
  })
})

describe('useKeyboardShortcuts generation stop', () => {
  const sessionId = 'session-with-background-work'
  const initialChatState = useChatStore.getInitialState()
  const initialTabState = useTabStore.getInitialState()
  let stopGeneration: typeof initialChatState.stopGeneration

  beforeEach(() => {
    stopGeneration = vi.fn<typeof initialChatState.stopGeneration>().mockReturnValue(true)
    useTabStore.setState({
      activeTabId: sessionId,
      tabs: [{ sessionId, title: 'Session', type: 'session', status: 'running' }],
    })
  })

  afterEach(() => {
    cleanup()
    useChatStore.setState(initialChatState, true)
    useTabStore.setState(initialTabState, true)
  })

  it.each([
    ['Cmd', 'local_agent', { metaKey: true }],
    ['Ctrl', 'remote_agent', { ctrlKey: true }],
  ] as const)('uses %s+. to stop an idle session with a running %s', (_label, taskType, modifier) => {
    useChatStore.setState({
      stopGeneration,
      sessions: {
        [sessionId]: makeIdleSession({
          backgroundAgentTasks: {
            agent: {
              taskId: 'agent',
              taskType,
              status: 'running',
              startedAt: 1,
              updatedAt: 1,
            },
          },
        }),
      },
    })
    render(<ShortcutHost />)

    const event = new KeyboardEvent('keydown', {
      key: '.',
      bubbles: true,
      cancelable: true,
      ...modifier,
    })
    document.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    expect(stopGeneration).toHaveBeenCalledWith(sessionId)
  })

  it.each(['local_bash', 'dream'])('does not stop an idle session for a running %s task', (taskType) => {
    useChatStore.setState({
      stopGeneration,
      sessions: {
        [sessionId]: makeIdleSession({
          backgroundAgentTasks: {
            task: {
              taskId: 'task',
              taskType,
              status: 'running',
              startedAt: 1,
              updatedAt: 1,
            },
          },
        }),
      },
    })
    render(<ShortcutHost />)

    const event = new KeyboardEvent('keydown', {
      key: '.',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    document.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(false)
    expect(stopGeneration).not.toHaveBeenCalled()
  })
})

describe('useKeyboardShortcuts new session', () => {
  const initialUiState = useUIStore.getInitialState()

  beforeEach(() => {
    useUIStore.setState({ newSessionRequest: 0 })
  })

  afterEach(() => {
    cleanup()
    useUIStore.setState(initialUiState, true)
  })

  function press(init: KeyboardEventInit) {
    const event = new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true, ...init })
    document.dispatchEvent(event)
    return event
  }

  it('asks the sidebar for a new session on Cmd+N on macOS', () => {
    setNavigatorPlatform('MacIntel')
    render(<ShortcutHost />)

    const event = press({ metaKey: true })

    expect(event.defaultPrevented).toBe(true)
    expect(useUIStore.getState().newSessionRequest).toBe(1)
    press({ metaKey: true })
    expect(useUIStore.getState().newSessionRequest).toBe(2)
  })

  it('leaves Ctrl+N to the text field on macOS', () => {
    setNavigatorPlatform('MacIntel')
    render(<ShortcutHost />)

    const event = press({ ctrlKey: true })

    expect(event.defaultPrevented).toBe(false)
    expect(useUIStore.getState().newSessionRequest).toBe(0)
  })

  it('asks the sidebar for a new session on Ctrl+N on Windows and Linux', () => {
    setNavigatorPlatform('Win32')
    render(<ShortcutHost />)

    const event = press({ ctrlKey: true })

    expect(event.defaultPrevented).toBe(true)
    expect(useUIStore.getState().newSessionRequest).toBe(1)
  })

  it.each([
    ['Shift', { shiftKey: true }],
    ['Alt', { altKey: true }],
  ] as const)('ignores Ctrl+%s+N', (_label, extra) => {
    setNavigatorPlatform('Win32')
    render(<ShortcutHost />)

    const event = press({ ctrlKey: true, ...extra })

    expect(event.defaultPrevented).toBe(false)
    expect(useUIStore.getState().newSessionRequest).toBe(0)
  })
})

describe('useKeyboardShortcuts foreground dialogs', () => {
  const initialSettings = useSettingsStore.getInitialState()
  const initialTasks = useTaskStore.getInitialState()
  const initialUi = useUIStore.getInitialState()
  const initialChat = useChatStore.getInitialState()
  const initialTabs = useTabStore.getInitialState()

  beforeEach(() => {
    setNavigatorPlatform('Win32')
    useSettingsStore.setState({ locale: 'en', uiZoom: 1 })
    useTaskStore.setState({ fetchTasks: vi.fn(async () => {}), loaded: true })
    useUIStore.setState({ activeModal: null, newSessionRequest: 0 })
  })

  afterEach(() => {
    cleanup()
    useUIStore.setState(initialUi, true)
    useTaskStore.setState(initialTasks, true)
    useSettingsStore.setState(initialSettings, true)
    useChatStore.setState(initialChat, true)
    useTabStore.setState(initialTabs, true)
  })

  it.each(['k', 'f', 'n'])('keeps a new task draft mounted on Ctrl+%s', key => {
    render(<><ShortcutHost /><ScheduledTasks /></>)
    fireEvent.click(screen.getAllByRole('button', { name: '+ New task' })[0]!)
    const field = screen.getByLabelText(/^Name/)
    field.focus()
    fireEvent.change(field, { target: { value: 'Review draft' } })
    fireEvent.keyDown(field, { key, ctrlKey: true })

    expect(useUIStore.getState().activeModal).toBe('new-task')
    expect(useUIStore.getState().newSessionRequest).toBe(0)
    expect(screen.getByDisplayValue('Review draft')).toBe(field)
    expect(document.activeElement).toBe(field)
  })

  it('protects a local confirmation from background shortcuts and still handles zoom', () => {
    setNavigatorPlatform('MacIntel')
    const stopGeneration = vi.fn<typeof initialChat.stopGeneration>().mockReturnValue(true)
    useTabStore.setState({ activeTabId: 'working' })
    useChatStore.setState({ sessions: { working: makeIdleSession({ chatState: 'streaming' }) }, stopGeneration })
    const setUiZoom = vi.fn()
    useSettingsStore.setState({ setUiZoom })
    render(<><ShortcutHost /><Modal open title="Confirm" onClose={vi.fn()}>Continue?</Modal></>)
    const close = screen.getByRole('button')
    for (const key of ['k', 'f', 'n', '.', '=']) fireEvent.keyDown(close, { key, metaKey: true })

    expect(useUIStore.getState().activeModal).toBeNull()
    expect(useUIStore.getState().newSessionRequest).toBe(0)
    expect(stopGeneration).not.toHaveBeenCalled()
    expect(setUiZoom).toHaveBeenCalledWith(1.1)
  })

  it('leaves composed and handled keys to the field, and lets find switch to global search', () => {
    render(<><ShortcutHost /><input onKeyDown={event => {
      if (event.key === 'k') event.preventDefault()
    }} /></>)
    const field = screen.getByRole('textbox')
    fireEvent.keyDown(field, { key: 'k', ctrlKey: true })
    fireEvent.keyDown(field, { key: 'f', ctrlKey: true, isComposing: true })
    expect(useUIStore.getState().activeModal).toBeNull()
    fireEvent.keyDown(field, { key: 'f', ctrlKey: true })
    fireEvent.keyDown(field, { key: 'Escape', keyCode: 229 })
    expect(useUIStore.getState().activeModal).toBe('findInPage')
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(useUIStore.getState().activeModal).toBeNull()
    fireEvent.keyDown(field, { key: 'f', ctrlKey: true })
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
    expect(useUIStore.getState().activeModal).toBe('globalSearch')
  })
})

describe('useKeyboardShortcuts find in page', () => {
  const initialUiState = useUIStore.getInitialState()

  beforeEach(() => {
    useUIStore.setState({ activeModal: null })
  })

  afterEach(() => {
    cleanup()
    useUIStore.setState(initialUiState, true)
  })

  function press(init: KeyboardEventInit) {
    const event = new KeyboardEvent('keydown', { key: 'f', bubbles: true, cancelable: true, ...init })
    document.dispatchEvent(event)
    return event
  }

  it('opens find on Cmd+F on macOS', () => {
    setNavigatorPlatform('MacIntel')
    render(<ShortcutHost />)

    const event = press({ metaKey: true })

    expect(event.defaultPrevented).toBe(true)
    expect(useUIStore.getState().activeModal).toBe('findInPage')
  })

  it('leaves Ctrl+Cmd+F to the View menu fullscreen accelerator on macOS', () => {
    setNavigatorPlatform('MacIntel')
    render(<ShortcutHost />)

    const event = press({ metaKey: true, ctrlKey: true })

    expect(event.defaultPrevented).toBe(false)
    expect(useUIStore.getState().activeModal).toBeNull()
  })

  it('leaves Ctrl+F to the text field on macOS', () => {
    setNavigatorPlatform('MacIntel')
    render(<ShortcutHost />)

    const event = press({ ctrlKey: true })

    expect(event.defaultPrevented).toBe(false)
    expect(useUIStore.getState().activeModal).toBeNull()
  })

  it('opens find on Ctrl+F on Windows and Linux', () => {
    setNavigatorPlatform('Win32')
    render(<ShortcutHost />)

    const event = press({ ctrlKey: true })

    expect(event.defaultPrevented).toBe(true)
    expect(useUIStore.getState().activeModal).toBe('findInPage')
  })
})
