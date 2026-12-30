import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom'

const viewportMocks = vi.hoisted(() => ({
  isMobile: false,
}))

vi.mock('../../hooks/useMobileViewport', () => ({
  useMobileViewport: () => viewportMocks.isMobile,
}))

vi.mock('../../lib/desktopRuntime', () => ({
  isTauriRuntime: () => false,
  isDesktopRuntime: () => false,
}))

vi.mock('../../i18n', () => ({
  useTranslation: () => (key: string) => ({
    'permMode.askPermissions': 'Ask permissions',
    'permMode.askPermDesc': 'Ask before changing files or running commands',
    'permMode.autoAccept': 'Auto accept edits',
    'permMode.autoAcceptDesc': 'Automatically accept edit operations',
    'permMode.autoMode': 'Auto mode',
    'permMode.autoModeDesc': 'Automatically review tool calls before running them',
    'permMode.planMode': 'Plan mode',
    'permMode.planModeDesc': 'Plan before executing',
    'permMode.bypass': 'Bypass permissions',
    'permMode.bypassDesc': 'Run without permission prompts',
    'permMode.executionPermissions': 'Execution Permissions',
    'permMode.label.default': 'Ask permissions',
    'permMode.label.acceptEdits': 'Auto accept edits',
    'permMode.label.auto': 'Auto mode',
    'permMode.label.plan': 'Plan mode',
    'permMode.label.bypassPermissions': 'Bypass permissions',
    'permMode.label.dontAsk': 'Bypass permissions',
    'permMode.enableBypassTitle': 'Enable bypass mode',
    'permMode.enableBypassSubtitle': 'This is risky',
    'permMode.enableBypassBody': 'Bypass permissions for this workspace.',
    'permMode.permReadWrite': 'Read and write files',
    'permMode.permShell': 'Run shell commands',
    'permMode.permPackages': 'Install packages',
    'permMode.enableBypassBtn': 'Enable bypass',
    'permMode.enableAutoTitle': 'Enable Auto mode?',
    'permMode.enableAutoBody': 'Auto mode reduces prompts but does not guarantee safety.',
    'permMode.enableAutoDetail': 'Claude reviews tool calls and blocks actions it considers risky.',
    'permMode.enableAutoBtn': 'Enable Auto mode',
    'common.cancel': 'Cancel',
    'tabs.close': 'Close',
  }[key] ?? key),
}))

import { createRef } from 'react'
import { endConnection } from '@/api/connectionLifetime'
import { wsManager } from '@/api/websocket'
import { Modal } from '@/components/ui/Modal'
import * as phone from '@/lib/phoneWorkspace'
import { PermissionModeSelector, type PermissionModeSelectorHandle } from './PermissionModeSelector'
import { useChatStore, type PerSessionState } from '../../stores/chatStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useTabStore } from '../../stores/tabStore'
import { useUIStore } from '../../stores/uiStore'

const initialSetSessionPermissionMode = useChatStore.getState().setSessionPermissionMode
const initialAcceptAutoModeOptIn = useSettingsStore.getState().acceptAutoModeOptIn

function makeChatSession(chatState: PerSessionState['chatState']): PerSessionState {
  return {
    messages: [],
    chatState,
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
    elapsedTimer: null,
  }
}

describe('PermissionModeSelector', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  beforeEach(() => {
    viewportMocks.isMobile = false
    useSettingsStore.setState({
      permissionMode: 'default',
      autoModeOptInAccepted: false,
      acceptAutoModeOptIn: initialAcceptAutoModeOptIn,
    })
    useChatStore.setState({
      sessions: {},
      setSessionPermissionMode: initialSetSessionPermissionMode,
    })
    useSessionStore.setState({ sessions: [], activeSessionId: null })
    useTabStore.setState({ activeTabId: null, tabs: [] })
    useUIStore.setState({ toasts: [] })
  })

  it('limits active Antigravity permissions to the modes advertised on the current connection', () => {
    const active: PerSessionState = { ...makeChatSession('idle'), antigravity: { state: 'active' as const, canConfigure: true },
      runtimeSnapshot: { runId: 'run', seq: 1, configuration: {
        revision: 'one', permissionMode: 'default' as const, permissionModes: ['default', 'plan'],
      } } }
    useChatStore.setState({ sessions: { engine: active } })
    render(<PermissionModeSelector sessionId="engine" />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    expect(screen.getAllByRole('menuitem')).toHaveLength(2)
    expect(screen.getByRole('menuitem', { name: /Plan mode/ })).toBeInTheDocument()
    act(() => useChatStore.setState({ sessions: { engine: {
      ...active, antigravity: { state: 'active', canConfigure: false },
    } } }))
    expect(screen.queryByRole('menuitem')).toBeNull()
  })

  it('rejects a confirmation when the runtime withdraws the mode before the selector rerenders', () => {
    const update = vi.fn()
    const engine = (permissionModes: Array<'default' | 'bypassPermissions'>): PerSessionState => ({
      ...makeChatSession('idle'),
      antigravity: { state: 'active', canConfigure: true },
      runtimeSnapshot: { runId: 'run', seq: 1, configuration: { revision: 'one', permissionMode: 'default', permissionModes } },
    })
    useChatStore.setState({ setSessionPermissionMode: update, sessions: { engine: engine(['default', 'bypassPermissions']) } })
    render(<PermissionModeSelector sessionId="engine" />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Bypass permissions' }))
    const confirm = screen.getByRole('button', { name: 'Enable bypass' })
    act(() => {
      useChatStore.setState({ sessions: { engine: engine(['default']) } })
      confirm.click()
    })
    expect(update).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('hides plan for lean drafts while preserving other permission options', () => {
    render(<PermissionModeSelector lean value="default" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    expect(screen.queryByRole('menuitem', { name: /Plan mode/ })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /Auto accept edits/ })).toBeInTheDocument()
  })

  it('keeps the new-session default independent of the active lean session', () => {
    useTabStore.setState({ activeTabId: 'lean' })
    useSessionStore.setState({ sessions: [{
      id: 'lean', agentProfile: 'lean', title: 'Lean', createdAt: '', modifiedAt: '', messageCount: 0,
      projectPath: '/repo', projectRoot: '/repo', workDir: '/repo', workDirExists: true,
    }] })
    render(<PermissionModeSelector value="default" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    expect(screen.getByRole('menuitem', { name: /Plan mode/ })).toBeVisible()
  })

  it('explicit child scope ignores a busy selected parent and updates only the child', () => {
    const update = vi.fn()
    useTabStore.setState({ activeTabId: 'parent' })
    useChatStore.setState({ sessions: { parent: makeChatSession('streaming'), child: { ...makeChatSession('idle'), permissionMode: 'default' } }, setSessionPermissionMode: update })
    render(<PermissionModeSelector sessionId="child" workDir="/child" />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Auto accept edits/ }))
    expect(update).toHaveBeenCalledWith('child', 'acceptEdits')
    expect(update).toHaveBeenCalledTimes(1)
    act(() => useChatStore.setState({ sessions: { child: { ...makeChatSession('idle'), permissionMode: 'acceptEdits' } } }))
    expect(screen.getByRole('button', { name: 'Auto accept edits' })).toBeInTheDocument()
  })

  it('updates the active session without writing the global default mode', () => {
    const setGlobalPermissionMode = vi.fn()
    const setSessionPermissionMode = vi.fn()
    useSettingsStore.setState({
      permissionMode: 'default',
      setPermissionMode: setGlobalPermissionMode,
    })
    useChatStore.setState({
      setSessionPermissionMode,
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useSessionStore.setState({
      activeSessionId: 'current-tab',
      sessions: [
        {
          id: 'current-tab',
          title: 'Current',
          createdAt: '2026-05-24T00:00:00.000Z',
          modifiedAt: '2026-05-24T00:00:00.000Z',
          messageCount: 1,
          projectPath: '/repo',
          projectRoot: '/repo',
          workDir: '/repo',
          workDirExists: true,
          permissionMode: 'default',
        },
      ],
    })
    useTabStore.setState({
      activeTabId: 'current-tab',
      tabs: [{ sessionId: 'current-tab', title: 'Current', type: 'session', status: 'idle' }],
    })

    render(<PermissionModeSelector />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Auto accept edits/ }))

    expect(setGlobalPermissionMode).not.toHaveBeenCalled()
    expect(setSessionPermissionMode).toHaveBeenCalledWith('current-tab', 'acceptEdits')
  })

  it('labels the compact mobile trigger and opens a phone-sized menu sheet', () => {
    viewportMocks.isMobile = true

    render(<PermissionModeSelector compact workDir="/repo" />)

    const trigger = screen.getByRole('button', { name: 'Ask permissions' })
    expect(trigger).toHaveClass('h-11', 'w-11')
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(trigger)

    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    // The id is generated per instance rather than hard-coded, so assert the
    // relationship: `aria-controls` must resolve to the one menu on the page.
    // The literal it replaced was rendered twice, leaving this pointer ambiguous.
    const menu = screen.getByRole('menu')
    expect(menu.id).not.toBe('')
    expect(trigger).toHaveAttribute('aria-controls', menu.id)
    expect(screen.getByRole('dialog', { name: 'Execution Permissions' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /Auto accept edits/ })).toBeInTheDocument()
  })

  it('keeps the phone toolbar free of the trigger until some writes run unattended', () => {
    viewportMocks.isMobile = true
    useTabStore.setState({ activeTabId: 'tab', tabs: [] })
    useChatStore.setState({ sessions: { tab: { ...makeChatSession('idle'), permissionMode: 'default' } } })

    render(<PermissionModeSelector compact trigger="elevatedOnly" />)
    expect(screen.queryByRole('button', { name: 'Ask permissions' })).not.toBeInTheDocument()

    act(() => useChatStore.setState({ sessions: { tab: { ...makeChatSession('idle'), permissionMode: 'bypassPermissions' } } }))
    expect(screen.getByRole('button', { name: 'Bypass permissions' })).toHaveClass('h-11', 'w-11')
  })

  it('opens from its handle with no trigger on screen, mid-turn included', () => {
    viewportMocks.isMobile = true
    useTabStore.setState({ activeTabId: 'tab', tabs: [] })
    useChatStore.setState({ sessions: { tab: makeChatSession('idle') } })
    const handle = createRef<PermissionModeSelectorHandle>()

    render(<PermissionModeSelector ref={handle} compact trigger="elevatedOnly" />)
    act(() => handle.current?.open())
    expect(screen.getByRole('dialog', { name: 'Execution Permissions' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    act(() => useChatStore.setState({ sessions: { tab: makeChatSession('streaming') } }))
    act(() => handle.current?.open())
    expect(screen.getByRole('dialog', { name: 'Execution Permissions' })).toBeInTheDocument()
  })

  it('uses the active tab workspace when showing the bypass confirmation path', () => {
    useSessionStore.setState({
      activeSessionId: 'previous-session',
      sessions: [
        {
          id: 'previous-session',
          title: 'Previous',
          createdAt: '2026-05-24T00:00:00.000Z',
          modifiedAt: '2026-05-24T00:00:00.000Z',
          messageCount: 1,
          projectPath: 'C:\\Users\\LinTan',
          projectRoot: 'C:\\Users\\LinTan',
          workDir: 'C:\\Users\\LinTan',
          workDirExists: true,
        },
        {
          id: 'current-tab',
          title: 'Current',
          createdAt: '2026-05-24T00:00:00.000Z',
          modifiedAt: '2026-05-24T00:00:00.000Z',
          messageCount: 1,
          projectPath: 'C:\\Users\\LinTan\\MyScript\\test5',
          projectRoot: 'C:\\Users\\LinTan\\MyScript\\test5',
          workDir: 'C:\\Users\\LinTan\\MyScript\\test5',
          workDirExists: true,
        },
      ],
    })
    useTabStore.setState({
      activeTabId: 'current-tab',
      tabs: [{ sessionId: 'current-tab', title: 'Current', type: 'session', status: 'idle' }],
    })

    render(<PermissionModeSelector compact />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Bypass permissions/ }))

    expect(screen.getByRole('dialog', { name: 'Enable bypass mode' })).toBeInTheDocument()
    expect(screen.getByText('C:\\Users\\LinTan\\MyScript\\test5')).toBeInTheDocument()
    expect(screen.queryByText('C:\\Users\\LinTan')).not.toBeInTheDocument()
  })

  it('switches the session mode while its turn is running', () => {
    const setSessionPermissionMode = vi.fn()
    useChatStore.setState({
      setSessionPermissionMode,
      sessions: {
        'current-tab': makeChatSession('tool_executing'),
      },
    })
    useSessionStore.setState({
      activeSessionId: 'current-tab',
      sessions: [
        {
          id: 'current-tab',
          title: 'Current',
          createdAt: '2026-05-24T00:00:00.000Z',
          modifiedAt: '2026-05-24T00:00:00.000Z',
          messageCount: 1,
          projectPath: '/repo',
          projectRoot: '/repo',
          workDir: '/repo',
          workDirExists: true,
          permissionMode: 'default',
        },
      ],
    })
    useTabStore.setState({
      activeTabId: 'current-tab',
      tabs: [{ sessionId: 'current-tab', title: 'Current', type: 'session', status: 'running' }],
    })

    render(<PermissionModeSelector />)

    const trigger = screen.getByRole('button', { name: 'Ask permissions' })
    expect(trigger).toBeEnabled()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: /Auto accept edits/ }))

    expect(setSessionPermissionMode).toHaveBeenCalledWith('current-tab', 'acceptEdits')
  })

  it('keeps an open permission menu usable when the session turn starts', () => {
    const setSessionPermissionMode = vi.fn()
    useChatStore.setState({
      setSessionPermissionMode,
      sessions: {
        'current-tab': makeChatSession('idle'),
      },
    })
    useTabStore.setState({
      activeTabId: 'current-tab',
      tabs: [{ sessionId: 'current-tab', title: 'Current', type: 'session', status: 'idle' }],
    })

    render(<PermissionModeSelector />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    act(() => {
      useChatStore.setState({
        sessions: {
          'current-tab': makeChatSession('thinking'),
        },
      })
    })
    fireEvent.click(screen.getByRole('menuitem', { name: /Auto accept edits/ }))

    expect(setSessionPermissionMode).toHaveBeenCalledWith('current-tab', 'acceptEdits')
  })

  it('confirms bypass for a session whose turn started behind the dialog', () => {
    const setSessionPermissionMode = vi.fn()
    useChatStore.setState({
      setSessionPermissionMode,
      sessions: {
        'current-tab': makeChatSession('idle'),
      },
    })
    useTabStore.setState({
      activeTabId: 'current-tab',
      tabs: [{ sessionId: 'current-tab', title: 'Current', type: 'session', status: 'idle' }],
    })

    render(<PermissionModeSelector />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Bypass permissions/ }))
    act(() => {
      useChatStore.setState({
        sessions: {
          'current-tab': makeChatSession('permission_pending'),
        },
      })
    })
    fireEvent.click(screen.getByRole('button', { name: 'Enable bypass' }))

    expect(setSessionPermissionMode).toHaveBeenCalledWith('current-tab', 'bypassPermissions')
    expect(screen.queryByRole('dialog', { name: 'Enable bypass mode' })).not.toBeInTheDocument()
  })

  it('rejects a stale menu action after the active tab changes', () => {
    const setSessionPermissionMode = vi.fn()
    useChatStore.setState({
      setSessionPermissionMode,
      sessions: {
        'current-tab': makeChatSession('idle'),
        'next-tab': makeChatSession('idle'),
      },
    })
    useTabStore.setState({
      activeTabId: 'current-tab',
      tabs: [{ sessionId: 'current-tab', title: 'Current', type: 'session', status: 'idle' }],
    })

    render(<PermissionModeSelector />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    const menuItem = screen.getByRole('menuitem', { name: /Auto accept edits/ })

    act(() => {
      useTabStore.setState({
        activeTabId: 'next-tab',
        tabs: [{ sessionId: 'next-tab', title: 'Next', type: 'session', status: 'idle' }],
      })
      menuItem.click()
    })

    expect(setSessionPermissionMode).not.toHaveBeenCalled()
  })

  it('rejects a stale bypass confirmation after the active tab changes', () => {
    const setSessionPermissionMode = vi.fn()
    useChatStore.setState({
      setSessionPermissionMode,
      sessions: {
        'current-tab': makeChatSession('idle'),
        'next-tab': makeChatSession('idle'),
      },
    })
    useTabStore.setState({
      activeTabId: 'current-tab',
      tabs: [{ sessionId: 'current-tab', title: 'Current', type: 'session', status: 'idle' }],
    })

    render(<PermissionModeSelector />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Bypass permissions/ }))
    const confirmButton = screen.getByRole('button', { name: 'Enable bypass' })

    act(() => {
      useTabStore.setState({
        activeTabId: 'next-tab',
        tabs: [{ sessionId: 'next-tab', title: 'Next', type: 'session', status: 'idle' }],
      })
      confirmButton.click()
    })

    expect(setSessionPermissionMode).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: 'Enable bypass mode' })).not.toBeInTheDocument()
  })

  it('retires a side chat confirmation when its parent tab changes before the child rerenders', () => {
    const update = vi.fn()
    useTabStore.setState({ activeTabId: 'parent' })
    useChatStore.setState({ setSessionPermissionMode: update })
    render(<PermissionModeSelector sessionId="child" workDir="/child" />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Bypass permissions' }))
    const confirm = screen.getByRole('button', { name: 'Enable bypass' })
    act(() => {
      useTabStore.setState({ activeTabId: 'other' })
      confirm.click()
    })
    expect(update).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each(['menu', 'bypass', 'auto'])('retires %s on a host switch even with the same session id', step => {
    const update = vi.fn()
    const acceptAutoModeOptIn = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({ acceptAutoModeOptIn })
    useChatStore.setState({ setSessionPermissionMode: update })
    render(<PermissionModeSelector sessionId="same" workDir="/project" />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    if (step !== 'menu') {
      fireEvent.click(screen.getByRole('menuitem', { name: step === 'auto' ? 'Auto mode' : 'Bypass permissions' }))
    }
    const stale = step === 'menu'
      ? screen.getByRole('menuitem', { name: 'Auto accept edits' })
      : screen.getByRole('button', { name: step === 'auto' ? 'Enable Auto mode' : 'Enable bypass' })
    act(() => {
      endConnection()
      useChatStore.setState({ sessions: { same: makeChatSession('idle') } })
      stale.click()
    })
    expect(acceptAutoModeOptIn).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Auto accept edits' }))
    expect(update).toHaveBeenCalledExactlyOnceWith('same', 'acceptEdits')
  })

  it.each([{ workDir: '/other' }, { disabled: true }, { value: 'plan' as const }])(
    'retires a bypass prompt when the draft scope changes to %o',
    change => {
      const onChange = vi.fn()
      const props = { value: 'default' as const, onChange, workDir: '/first' }
      const { rerender } = render(<PermissionModeSelector {...props} />)
      fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Bypass permissions' }))
      const confirm = screen.getByRole('button', { name: 'Enable bypass' })
      rerender(<PermissionModeSelector {...props} {...change} />)
      expect(screen.queryByRole('dialog')).toBeNull()
      fireEvent.click(confirm)
      expect(onChange).not.toHaveBeenCalled()
    },
  )

  it('honors a permission mode broadcast from another client while a tool decision is pending', () => {
    const pending = { requestId: 'request', requestInstanceId: 'one', toolName: 'Edit', input: {} }
    useChatStore.setState({ sessions: { session: {
      ...makeChatSession('permission_pending'), permissionMode: 'default', pendingPermission: pending,
    } } })
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    try {
      render(<PermissionModeSelector sessionId="session" />)
      fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Bypass permissions' }))
      const stale = screen.getByRole('button', { name: 'Enable bypass' })
      act(() => {
        useChatStore.getState().handleServerMessage('session', { type: 'permission_mode_changed', mode: 'plan' })
        stale.click()
      })
      expect(send).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Plan mode' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Ask permissions' }))
      expect(send).toHaveBeenCalledExactlyOnceWith('session', { type: 'set_permission_mode', mode: 'default' })
      expect(useChatStore.getState().sessions.session?.pendingPermission).toBe(pending)
      expect(screen.getByRole('button', { name: 'Plan mode' })).toBeVisible()
    } finally {
      send.mockRestore()
    }
  })

  it('reports controlled permission changes through onChange', () => {
    const onChange = vi.fn()

    render(<PermissionModeSelector value="default" onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Auto accept edits/ }))

    expect(onChange).toHaveBeenCalledWith('acceptEdits')
  })

  it('opens the desktop menu from the trigger start edge by default', () => {
    render(<PermissionModeSelector value="default" onChange={vi.fn()} />)

    const trigger = screen.getByRole('button', { name: 'Ask permissions' })
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(200, 640, 100, 28))
    fireEvent.click(trigger)

    const menu = screen.getByRole('menu')
    expect(menu).toHaveStyle({ left: '200px', width: '340px' })
    expect(menu.style.bottom).toBe(`${window.innerHeight - 632}px`)
  })

  it('anchors the desktop menu to the trigger end edge when asked to align right', () => {
    render(<PermissionModeSelector value="default" onChange={vi.fn()} menuAlign="right" menuPlacement="bottom" />)

    const trigger = screen.getByRole('button', { name: 'Ask permissions' })
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(420, 90, 100, 28))
    fireEvent.click(trigger)

    const menu = screen.getByRole('menu')
    expect(menu).toHaveStyle({ left: '180px', top: '126px', width: '340px' })
  })

  it('escapes the clipped chat column and keeps all five modes reachable as the window shrinks', () => {
    vi.stubGlobal('innerWidth', 1280)
    vi.stubGlobal('innerHeight', 820)
    const { container } = render(
      <div style={{ overflow: 'hidden', width: 152 }}>
        <PermissionModeSelector trigger="quiet" menuAlign="right" value="default" onChange={vi.fn()} />
      </div>,
    )
    const trigger = screen.getByRole('button', { name: 'Ask permissions' })
    const anchor = vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(724, 730, 28, 28))
    fireEvent.click(trigger)
    const menu = screen.getByRole('menu')
    expect(container).not.toContainElement(menu)
    expect(menu).toHaveAccessibleName('Execution Permissions')
    expect(trigger).toHaveAttribute('aria-controls', menu.id)
    expect(menu).toHaveClass('fixed', 'overflow-y-auto')
    expect(menu).toHaveStyle({ left: '412px', width: '340px', bottom: '98px' })
    expect(screen.getAllByRole('menuitem')).toHaveLength(5)
    const first = screen.getByRole('menuitem', { name: 'Ask permissions' })
    expect(first).toHaveFocus()
    expect(first).toHaveAccessibleDescription('Ask before changing files or running commands')

    vi.stubGlobal('innerWidth', 320)
    vi.stubGlobal('innerHeight', 270)
    anchor.mockReturnValue(new DOMRect(272, 145, 28, 28))
    fireEvent.resize(window)
    expect(menu).toHaveStyle({ width: '288px', left: '16px', bottom: '133px', maxHeight: '121px' })
    fireEvent.keyDown(first, { key: 'End' })
    fireEvent.scroll(menu)
    expect(screen.getByRole('menuitem', { name: 'Bypass permissions' })).toHaveFocus()
    anchor.mockReturnValue(new DOMRect(20, 36, 28, 28))
    fireEvent.scroll(container)
    expect(menu).toHaveStyle({ top: '72px', maxHeight: '182px' })
    expect(menu.style.bottom).toBe('')
    fireEvent.pointerDown(container)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('opens at either end with arrows and dismisses only the active layer on Escape', async () => {
    const keyboard = userEvent.setup()
    const onClose = vi.fn()
    const onChange = vi.fn()
    render(
      <Modal open title="Settings" onClose={onClose}>
        <PermissionModeSelector value="default" onChange={onChange} />
      </Modal>,
    )
    const trigger = screen.getByRole('button', { name: 'Ask permissions' })
    trigger.focus()
    await keyboard.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Ask permissions' })).toHaveFocus()
    await keyboard.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
    expect(onClose).not.toHaveBeenCalled()
    await keyboard.keyboard('{ArrowUp}')
    expect(screen.getByRole('menuitem', { name: 'Bypass permissions' })).toHaveFocus()
    await keyboard.keyboard('{Enter}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Enable bypass mode' })).toContainElement(document.activeElement as HTMLElement)
    await keyboard.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
    expect(onChange).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    await keyboard.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('shows Auto beside the existing permission modes', () => {
    render(<PermissionModeSelector value="default" onChange={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))

    expect(screen.getByRole('menuitem', { name: /Auto mode/ })).toBeInTheDocument()
  })

  it('uses the automatic-execution glyph for Auto mode', () => {
    const { rerender } = render(
      <PermissionModeSelector value="default" onChange={vi.fn()} />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    const autoItem = screen.getByRole('menuitem', { name: /Auto mode/ })
    expect(autoItem.querySelector('svg.lucide-circle-play')).toBeInTheDocument()
    expect(autoItem.querySelector('svg.lucide-sparkles')).not.toBeInTheDocument()

    // The full trigger states the mode as a risk-coloured dot, not the glyph —
    // the glyph identifies the mode in the menu, the colour ranks it on the
    // toolbar. The compact trigger has no label, so it keeps the glyph.
    rerender(<PermissionModeSelector value="auto" onChange={vi.fn()} />)
    const trigger = screen.getByRole('button', { name: 'Auto mode' })
    expect(trigger.querySelector('svg.lucide-circle-play')).not.toBeInTheDocument()
    expect(trigger.querySelector('[data-testid="permission-mode-dot"]')).toBeInTheDocument()

    rerender(<PermissionModeSelector value="auto" onChange={vi.fn()} compact />)
    expect(screen.getByRole('button', { name: 'Auto mode' }).querySelector('svg.lucide-circle-play'))
      .toBeInTheDocument()
  })

  it('ranks permission modes by risk on the toolbar trigger', () => {
    const { rerender } = render(<PermissionModeSelector value="default" onChange={vi.fn()} />)
    const dotClass = () =>
      screen
        .getByRole('button')
        .querySelector('[data-testid="permission-mode-dot"]')
        ?.className ?? ''

    // Every write still asks first: the safe (green) end of the scale.
    expect(dotClass()).toContain('--color-success')

    rerender(<PermissionModeSelector value="acceptEdits" onChange={vi.fn()} />)
    expect(dotClass()).toContain('--color-warning')

    // Skipping permissions is the one mode that can do anything unattended.
    rerender(<PermissionModeSelector value="bypassPermissions" onChange={vi.fn()} />)
    expect(dotClass()).toContain('--color-error')
  })

  it('draws every menu glyph and the compact trigger glyph on the same 16px/14px lucide grid', () => {
    const { rerender } = render(
      <PermissionModeSelector value="default" onChange={vi.fn()} />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    for (const item of screen.getAllByRole('menuitem')) {
      expect(item.querySelector('[data-mode-icon] svg')).toHaveAttribute('width', '16')
    }

    rerender(<PermissionModeSelector value="auto" onChange={vi.fn()} compact />)
    expect(screen.getByRole('button', { name: 'Auto mode' }).querySelector('svg'))
      .toHaveAttribute('width', '14')
  })

  it('keeps every row on one text column whatever the glyph', () => {
    render(<PermissionModeSelector value="default" onChange={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    const icons = screen
      .getAllByRole('menuitem')
      .map((item) => item.querySelector('[data-mode-icon]'))

    expect(icons).toHaveLength(5)
    // The box, not the glyph, sets where the title starts.
    for (const icon of icons) {
      expect(icon).toHaveClass('w-5', 'shrink-0', 'justify-center')
    }
  })

  it('marks the current mode with the terracotta check, not a filled row', () => {
    render(<PermissionModeSelector value="default" onChange={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    const current = screen.getByRole('menuitem', { name: /Ask permissions/ })
    expect(current.querySelector('svg.lucide-check')).toHaveClass('text-[var(--color-brand)]')
    expect(current).toHaveClass('bg-[var(--color-surface-hover)]')
    expect(screen.getByRole('menuitem', { name: /Auto accept edits/ }).querySelector('svg.lucide-check'))
      .not.toBeInTheDocument()
  })

  it('does not change mode when first-use Auto confirmation is cancelled', () => {
    const onChange = vi.fn()
    useSettingsStore.setState({ autoModeOptInAccepted: false } as never)

    render(<PermissionModeSelector value="default" onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Auto mode/ }))

    expect(screen.getByRole('dialog', { name: 'Enable Auto mode?' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onChange).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: 'Enable Auto mode?' })).not.toBeInTheDocument()
  })

  it('confirms Auto for a phone session without writing the global opt-in or default', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.remote = true
    const host = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const acceptAutoModeOptIn = vi.fn().mockResolvedValue(undefined)
    const setSessionPermissionMode = vi.fn()
    useSettingsStore.setState({ acceptAutoModeOptIn })
    useChatStore.setState({ setSessionPermissionMode, sessions: { current: makeChatSession('idle') } })
    try {
      render(<PermissionModeSelector sessionId="current" />)
      fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: /Auto mode/ }))
      expect(setSessionPermissionMode).not.toHaveBeenCalled()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Enable Auto mode' })) })
      expect(setSessionPermissionMode).toHaveBeenCalledExactlyOnceWith('current', 'auto')
      expect(acceptAutoModeOptIn).not.toHaveBeenCalled()
      expect(useSettingsStore.getState().permissionMode).toBe('default')
    } finally {
      host.mockRestore()
    }
  })

  it('persists first-use consent before selecting Auto', async () => {
    const onChange = vi.fn()
    const acceptAutoModeOptIn = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({
      autoModeOptInAccepted: false,
      acceptAutoModeOptIn,
    } as never)

    render(<PermissionModeSelector value="default" onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Auto mode/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Enable Auto mode' }))

    await waitFor(() => {
      expect(acceptAutoModeOptIn).toHaveBeenCalledOnce()
      expect(onChange).toHaveBeenCalledWith('auto')
    })
  })

  it('confirms every entry into Auto without rewriting prior consent', async () => {
    const onChange = vi.fn()
    const acceptAutoModeOptIn = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({
      autoModeOptInAccepted: true,
      acceptAutoModeOptIn,
    } as never)

    render(<PermissionModeSelector value="default" onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Auto mode/ }))

    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Enable Auto mode?' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Enable Auto mode' }))

    await waitFor(() => expect(onChange).toHaveBeenCalledWith('auto'))
    expect(acceptAutoModeOptIn).not.toHaveBeenCalled()
  })

  it('applies first-use Auto consent to the active session', async () => {
    const setSessionPermissionMode = vi.fn()
    const acceptAutoModeOptIn = vi.fn().mockResolvedValue(undefined)
    useSettingsStore.setState({
      autoModeOptInAccepted: false,
      acceptAutoModeOptIn,
    } as never)
    useChatStore.setState({
      setSessionPermissionMode,
      sessions: {
        'current-tab': makeChatSession('idle'),
      },
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useTabStore.setState({
      activeTabId: 'current-tab',
      tabs: [{ sessionId: 'current-tab', title: 'Current', type: 'session', status: 'idle' }],
    })

    render(<PermissionModeSelector />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Auto mode/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Enable Auto mode' }))

    await waitFor(() => {
      expect(setSessionPermissionMode).toHaveBeenCalledWith('current-tab', 'auto')
    })
  })

  it('does not apply Auto when the active tab changes while consent is saving', async () => {
    let resolveConsent!: () => void
    const onChange = vi.fn()
    const acceptAutoModeOptIn = vi.fn(() => new Promise<void>((resolve) => {
      resolveConsent = resolve
    }))
    useSettingsStore.setState({
      autoModeOptInAccepted: false,
      acceptAutoModeOptIn,
    } as never)
    useTabStore.setState({
      activeTabId: 'current-tab',
      tabs: [{ sessionId: 'current-tab', title: 'Current', type: 'session', status: 'idle' }],
    })

    render(<PermissionModeSelector value="default" onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Auto mode/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Enable Auto mode' }))
    act(() => {
      useTabStore.setState({
        activeTabId: 'next-tab',
        tabs: [{ sessionId: 'next-tab', title: 'Next', type: 'session', status: 'idle' }],
      })
      resolveConsent()
    })

    await waitFor(() => expect(acceptAutoModeOptIn).toHaveBeenCalledOnce())
    expect(onChange).not.toHaveBeenCalled()
  })

  it.each(['host', 'unmount', 'draft'])('drops first-use Auto consent after a change of %s with no selected tab', async change => {
    let resolveConsent!: () => void
    const acceptAutoModeOptIn = vi.fn(() => new Promise<void>(resolve => { resolveConsent = resolve }))
    const onChange = vi.fn()
    useSettingsStore.setState({ acceptAutoModeOptIn })
    const { rerender, unmount } = render(<PermissionModeSelector value="default" workDir="/first" onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Auto mode' }))
    fireEvent.click(screen.getByRole('button', { name: 'Enable Auto mode' }))
    expect(acceptAutoModeOptIn).toHaveBeenCalledOnce()
    if (change === 'host') act(() => endConnection())
    else if (change === 'unmount') unmount()
    else rerender(<PermissionModeSelector value="default" workDir="/second" onChange={onChange} />)
    await act(async () => resolveConsent())
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps a new Auto confirmation active when consent from the prior draft fails late', async () => {
    let rejectOld!: (reason: Error) => void
    const acceptAutoModeOptIn = vi.fn().mockReturnValueOnce(new Promise<void>((_, reject) => { rejectOld = reject }))
      .mockResolvedValueOnce(undefined)
    const onChange = vi.fn()
    useSettingsStore.setState({ acceptAutoModeOptIn })
    const { rerender } = render(<PermissionModeSelector value="default" workDir="/first" onChange={onChange} />)
    const openAuto = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Auto mode' }))
    }
    openAuto()
    fireEvent.click(screen.getByRole('button', { name: 'Enable Auto mode' }))
    rerender(<PermissionModeSelector value="default" workDir="/second" onChange={onChange} />)
    openAuto()
    await act(async () => rejectOld(new Error('stale consent')))
    expect(useUIStore.getState().toasts).toEqual([])
    const confirm = screen.getByRole('button', { name: 'Enable Auto mode' })
    expect(confirm).toBeEnabled()
    await act(async () => { fireEvent.click(confirm) })
    expect(onChange).toHaveBeenCalledExactlyOnceWith('auto')
    expect(acceptAutoModeOptIn).toHaveBeenCalledTimes(2)
  })

  it('keeps the Auto confirmation open and reports a consent persistence failure', async () => {
    const onChange = vi.fn()
    const acceptAutoModeOptIn = vi.fn().mockRejectedValue(new Error('Could not save Auto consent'))
    useSettingsStore.setState({
      autoModeOptInAccepted: false,
      acceptAutoModeOptIn,
    } as never)

    render(<PermissionModeSelector value="default" onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Auto mode/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Enable Auto mode' }))

    await waitFor(() => {
      expect(useUIStore.getState().toasts.at(-1)).toMatchObject({
        type: 'error',
        message: 'Could not save Auto consent',
      })
    })
    expect(screen.getByRole('dialog', { name: 'Enable Auto mode?' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Enable Auto mode' })).toBeEnabled()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('applies Auto to a running session through its opt-in confirmation', async () => {
    const setSessionPermissionMode = vi.fn()
    useSettingsStore.setState({ autoModeOptInAccepted: true } as never)
    useChatStore.setState({
      setSessionPermissionMode,
      sessions: {
        'current-tab': makeChatSession('thinking'),
      },
    } as Partial<ReturnType<typeof useChatStore.getState>>)
    useTabStore.setState({
      activeTabId: 'current-tab',
      tabs: [{ sessionId: 'current-tab', title: 'Current', type: 'session', status: 'running' }],
    })

    render(<PermissionModeSelector />)

    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Auto mode/ }))
    expect(setSessionPermissionMode).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Enable Auto mode' }))

    await waitFor(() => {
      expect(setSessionPermissionMode).toHaveBeenCalledWith('current-tab', 'auto')
    })
  })

  it('supports keyboard navigation and returns focus on Escape without choosing a mode', () => {
    render(<PermissionModeSelector />)
    const trigger = screen.getByRole('button', { name: 'Ask permissions' })
    fireEvent.click(trigger)
    const items = screen.getAllByRole('menuitem')
    expect(items[0]).toHaveFocus()
    fireEvent.keyDown(items[0]!, { key: 'ArrowUp' })
    const last = items[items.length - 1]!
    expect(last).toHaveFocus()
    fireEvent.keyDown(last, { key: 'Escape' })
    expect(trigger).toHaveFocus()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('leaves composition keys alone and continues Tab order at the trigger after closing the portal', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<><PermissionModeSelector value="default" onChange={onChange} /><button type="button">Next</button></>)
    const trigger = screen.getByRole('button', { name: 'Ask permissions' })
    await user.click(trigger)
    const first = screen.getByRole('menuitem', { name: 'Ask permissions' })
    fireEvent.keyDown(first, { key: 'ArrowDown', isComposing: true })
    fireEvent.keyDown(first, { key: 'Escape', keyCode: 229 })
    expect(first).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Next' })).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('closes the permission menu when its trigger is clicked again', () => {
    render(<PermissionModeSelector />)

    const trigger = screen.getByRole('button', { name: 'Ask permissions' })
    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')

    fireEvent.click(trigger)

    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })

  it('closes the permission menu when the active tab changes', () => {
    useChatStore.setState({
      sessions: {
        'current-tab': makeChatSession('idle'),
        'next-tab': makeChatSession('idle'),
      },
    })
    useTabStore.setState({
      activeTabId: 'current-tab',
      tabs: [{ sessionId: 'current-tab', title: 'Current', type: 'session', status: 'idle' }],
    })

    render(<PermissionModeSelector />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))

    act(() => {
      useTabStore.setState({
        activeTabId: 'next-tab',
        tabs: [{ sessionId: 'next-tab', title: 'Next', type: 'session', status: 'idle' }],
      })
    })

    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('closes bypass confirmation through both dialog close actions', () => {
    render(<PermissionModeSelector />)

    const openDialog = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: /Bypass permissions/ }))
    }

    openDialog()
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    expect(screen.queryByRole('dialog', { name: 'Enable bypass mode' })).not.toBeInTheDocument()

    openDialog()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'Enable bypass mode' })).not.toBeInTheDocument()
  })
})

describe('the quiet trigger', () => {
  it('is a bare glyph while every write asks first, and the named chip once some run unattended', () => {
    viewportMocks.isMobile = false
    useTabStore.setState({ activeTabId: 'tab', tabs: [] })
    useChatStore.setState({ sessions: { tab: { ...makeChatSession('idle'), permissionMode: 'default' } } })

    render(<PermissionModeSelector trigger="quiet" />)
    const glyph = screen.getByRole('button', { name: 'Ask permissions' })
    expect(glyph.textContent).toBe('')
    expect(glyph).toHaveClass('h-7', 'w-7')
    expect(screen.queryByTestId('permission-mode-dot')).not.toBeInTheDocument()

    act(() => useChatStore.setState({ sessions: { tab: { ...makeChatSession('idle'), permissionMode: 'bypassPermissions' } } }))
    const chip = screen.getByRole('button', { name: 'Bypass permissions' })
    expect(chip).toHaveTextContent('Bypass permissions')
    expect(chip).not.toHaveClass('w-7')
    expect(screen.getByTestId('permission-mode-dot')).toBeInTheDocument()
  })

  it('names plan mode too: it shares the default\'s dot colour but is not the default', () => {
    viewportMocks.isMobile = false
    useTabStore.setState({ activeTabId: 'tab', tabs: [] })
    useChatStore.setState({ sessions: { tab: { ...makeChatSession('idle'), permissionMode: 'plan' } } })
    render(<PermissionModeSelector trigger="quiet" />)
    const chip = screen.getByRole('button', { name: 'Plan mode' })
    expect(chip).toHaveTextContent('Plan mode')
    expect(chip).not.toHaveClass('w-7')
  })

  it('still opens the mode menu from the glyph', () => {
    viewportMocks.isMobile = false
    useTabStore.setState({ activeTabId: 'tab', tabs: [] })
    useChatStore.setState({ sessions: { tab: { ...makeChatSession('idle'), permissionMode: 'default' } } })
    render(<PermissionModeSelector trigger="quiet" />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask permissions' }))
    expect(screen.getByRole('menuitem', { name: /Auto accept edits/ })).toBeInTheDocument()
  })
})
