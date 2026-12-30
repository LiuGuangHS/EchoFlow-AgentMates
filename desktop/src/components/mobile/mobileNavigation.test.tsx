import { useId, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../api/client'
import { endConnection } from '../../api/connectionLifetime'
import { sessionsApi, type SessionsResponse } from '../../api/sessions'
import { useDismissable } from '../../hooks/useDismissable'
import * as desktopRuntime from '../../lib/desktopRuntime'
import * as phone from '../../lib/phoneWorkspace'
import { useChatStore } from '../../stores/chatStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useSessionRuntimeStore } from '../../stores/sessionRuntimeStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { SETTINGS_TAB_ID, useTabStore } from '../../stores/tabStore'
import { useTaskStore } from '../../stores/taskStore'
import { useUIStore } from '../../stores/uiStore'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { ComposerReferenceMenu } from '../chat/ComposerReferenceMenu'
import { MentionComposer } from '../chat/MentionComposer'
import { SlashCommandMenu } from '../chat/SlashCommandMenu'
import { AppShell } from '../layout/AppShell'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { Dropdown } from '../ui/Dropdown'
import { MobileBottomSheet } from '../ui/MobileBottomSheet'
import { Modal } from '../ui/Modal'

vi.mock('./mobileShellLayout', () => ({ useMobileShellLayout: () => 'phone' }))
vi.mock('../../i18n', () => {
  const t = (key: string) => key
  return { t, useTranslation: () => t }
})
vi.mock('../layout/TabBar', () => ({ TabBar: () => null }))
vi.mock('../../pages/ActiveSession', () => ({ ActiveSession: () => <div>Conversation</div> }))
vi.mock('../../pages/Settings', () => ({ Settings: () => <div>Settings</div> }))
vi.mock('../../pages/SubagentRunPage', () => ({ SubagentRunPage: () => <div>Run</div> }))
vi.mock('../../pages/EmptySession', () => ({
  EmptySession: () => <textarea aria-label="Draft" />,
}))

let backEnabled: boolean

function receive(message: object) {
  window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }))
}

function nextPop() {
  return new Promise<PopStateEvent>(resolve => window.addEventListener('popstate', resolve, { once: true }))
}

async function back() {
  await waitFor(() => expect(backEnabled).toBe(true))
  expect(window.history.state).toEqual({ agentMatesMobileGuard: true })
  await act(async () => {
    const popped = nextPop()
    receive({ type: 'back' })
    await popped
  })
}

function openDrawer() {
  fireEvent.click(screen.getByRole('button', { name: 'sidebar.expand' }))
  const sidebar = screen.getByTestId('sidebar-shell')
  expect(sidebar).toBeVisible()
  return within(sidebar)
}

function InlineComposer({ trigger, onSelect, disabled }: { trigger: '@' | '/'; onSelect: () => void; disabled?: boolean }) {
  const [open, setOpen] = useState(true)
  const id = useId()
  useDismissable({ open, refs: [], onDismiss: () => setOpen(false) })
  return (
    <>
      {open && (trigger === '@'
        ? <ComposerReferenceMenu id={id} cwd="" references={[]} onSelect={onSelect} />
        : <SlashCommandMenu
            id={id}
            groups={{ system: [{ name: 'status', description: 'Status' }], skills: [], ordered: [] }}
            selectedIndex={0} itemRefs={{ current: [] }} onHighlight={vi.fn()} onSelect={onSelect} showKeyboardHints={false}
          />)}
      <MentionComposer
        value={trigger === '@' ? 'draft @' : '/st'}
        disabled={disabled}
        mentions={[]}
        onChange={onSelect}
        aria={{
          role: open ? 'combobox' : 'textbox', 'aria-label': 'Message',
          'aria-expanded': open ? 'true' : undefined, 'aria-controls': open ? id : undefined,
        }}
        onKeyDown={event => {
          if (event.key !== 'Escape' || !open) return false
          event.preventDefault()
          setOpen(false)
          return true
        }}
      />
    </>
  )
}

describe('Android workspace back navigation', () => {
  beforeEach(async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Offline workspace')))
    window.history.replaceState(null, '', '/')
    backEnabled = false
    const workspace = new phone.PhoneWorkspace({
      postMessage(data) {
        const message = JSON.parse(data)
        if (message.type === 'backEnabled') backEnabled = message.enabled
      },
    })
    const ready = workspace.start()
    receive({ type: 'welcome', name: '此手机', projectRoot: '/phone/projects' })
    await ready
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    vi.spyOn(desktopRuntime, 'initializeDesktopServerUrl').mockResolvedValue(window.location.origin)
    useSettingsStore.setState({ fetchAll: vi.fn(async () => {}), autoUpdateEnabled: false })
    useTaskStore.setState({ fetchTasks: vi.fn(async () => {}) })
    useTabStore.setState({ restoreTabs: vi.fn(async () => {}) })
    useChatStore.setState({ connectToSession: vi.fn() })
    useSessionStore.setState({
      fetchSessions: vi.fn(async () => {}),
      sessions: [{
        id: 'one', title: 'First session', createdAt: '', modifiedAt: '', messageCount: 1,
        projectPath: '/workspace/one', workDir: '/workspace/one', workDirExists: true,
      }],
    })
    useUIStore.getState().startNewSessionDraft('/workspace/unsent')
    render(<AppShell />)
    await screen.findByLabelText('Draft')
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    window.dispatchEvent(new Event('pagehide'))
    vi.restoreAllMocks()
    useUIStore.setState(useUIStore.getInitialState())
    useTabStore.setState(useTabStore.getInitialState())
    useSessionStore.setState(useSessionStore.getInitialState())
    useSessionRuntimeStore.setState({ selections: {} })
    useTrajectoryViewStore.setState(useTrajectoryViewStore.getInitialState())
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState())
    useChatStore.setState(useChatStore.getInitialState())
    useSettingsStore.setState(useSettingsStore.getInitialState())
    useTaskStore.setState(useTaskStore.getInitialState())
    localStorage.clear()
  })

  describe('native history target', () => {
    const seventh = {
      id: '7d28cbfc-601a-456b-be67-d2aa729605cd', title: 'Seventh conversation',
      createdAt: '2026-01-01', modifiedAt: '2026-01-02', messageCount: 7,
      projectPath: '/repo', projectRoot: '/repo', workDir: '/repo/sub', workDirExists: true,
      runtimeProviderId: 'fixture-provider', runtimeModelId: 'fixture-model',
    }
    const target = { type: 'target', target: { type: 'session', sessionId: seventh.id, title: 'Old title' } }

    it('hydrates the seventh row, project and runtime before opening the chat once', async () => {
      const recent = Array.from({ length: 6 }, (_, i) => ({
        ...seventh, id: 'recent-' + i, title: 'Recent ' + i, modifiedAt: '2026-01-1' + (6 - i),
      }))
      vi.spyOn(sessionsApi, 'list').mockResolvedValue({ sessions: recent, total: 7 })
      await act(() => useSessionStore.getInitialState().fetchSessions())
      const { recentProjectBoundaries } = useSessionStore.getState()
      const summary = vi.spyOn(sessionsApi, 'getSummary').mockResolvedValue(seventh)
      const connect = vi.fn(() => {
        expect(useSessionStore.getState().activeSessionId).toBe(seventh.id)
        expect(useSessionStore.getState().sessions).toContainEqual(seventh)
        expect(useSessionRuntimeStore.getState().selections[seventh.id]).toMatchObject({
          providerId: seventh.runtimeProviderId, modelId: seventh.runtimeModelId,
        })
      })
      useChatStore.setState({ connectToSession: connect })
      await act(async () => { receive(target) })
      expect(summary).toHaveBeenCalledExactlyOnceWith(seventh.id, expect.objectContaining({ signal: expect.any(AbortSignal) }))
      expect(useTabStore.getState().tabs).toMatchObject([{ sessionId: seventh.id, title: seventh.title }])
      expect(connect).toHaveBeenCalledExactlyOnceWith(seventh.id)
      expect(useSessionStore.getState().historicalSessionIds.has(seventh.id)).toBe(true)
      expect(useSessionStore.getState().recentProjectBoundaries).toBe(recentProjectBoundaries)
      expect(openDrawer().getByTitle(seventh.title)).toHaveAttribute('aria-current', 'page')
    })

    it.each(['archived', 'mismatched', 'id only', 401, 403, 404, 405])('rejects unavailable summaries (%s) without opening a tab or replaying history', async reason => {
      const summary = vi.spyOn(sessionsApi, 'getSummary')
      if (reason === 'archived') summary.mockResolvedValue({ ...seventh, archived: true })
      else if (reason === 'mismatched') summary.mockResolvedValue({ ...seventh, id: 'one' })
      else if (reason === 'id only') summary.mockResolvedValue({ id: seventh.id } as typeof seventh)
      else summary.mockRejectedValue(new ApiError(Number(reason), null))
      const history = vi.spyOn(sessionsApi, 'getHistoryPage')
      openDrawer()
      await act(async () => { receive(target) })
      expect(summary).toHaveBeenCalledOnce()
      expect(screen.getByTestId('sidebar-shell')).toBeVisible()
      expect(useTabStore.getState().tabs).toHaveLength(0)
      expect(useTrajectoryViewStore.getState().modes[seventh.id]).toBeUndefined()
      expect(useSessionStore.getState().historicalSessionIds.size).toBe(0)
      expect(history).not.toHaveBeenCalled()
      expect(useChatStore.getState().connectToSession).not.toHaveBeenCalled()
    })

    it.each(['another target', 'tab round trip', 'connection', 'device change', 'background', 'archive', 'expiry'])('drops a late result after %s', async event => {
      let finish!: (row: typeof seventh) => void
      vi.spyOn(sessionsApi, 'getSummary').mockReturnValue(new Promise(resolve => { finish = resolve }))
      act(() => { receive(target) })
      expect(useChatStore.getState().connectToSession).not.toHaveBeenCalled()
      await act(async () => {
        if (event === 'another target') receive({ type: 'target', target: { type: 'new', workDir: '/new' } })
        if (event === 'tab round trip') {
          useTabStore.getState().openTab(SETTINGS_TAB_ID, 'Settings', 'settings')
          useTabStore.getState().setActiveTab(null)
        }
        if (event === 'connection') endConnection()
        if (event === 'device change') vi.mocked(phone.getPhoneWorkspace).mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
        if (event === 'background') receive({ type: 'visibility', active: false })
        if (event === 'archive') useSessionStore.setState({ sessions: [{ ...seventh, archived: true }] })
        if (event === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
        finish(seventh)
      })
      expect(useSessionStore.getState().historicalSessionIds.has(seventh.id)).toBe(false)
      expect(useSessionRuntimeStore.getState().selections[seventh.id]).toBeUndefined()
      expect(useTabStore.getState().activeTabId).toBeNull()
      expect(useChatStore.getState().connectToSession).not.toHaveBeenCalled()
    })
  })

  it('dismisses inline @ over the root draft and releases Android back without editing the text', async () => {
    const select = vi.fn()
    render(<InlineComposer trigger="@" onSelect={select} />)
    const editor = screen.getByRole('combobox', { name: 'Message' })
    expect(editor).toHaveAttribute('aria-controls', screen.getByRole('listbox').id)
    const historyBack = vi.spyOn(window.history, 'back')
    await back()
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(editor).toHaveTextContent('draft @')
    expect(select).not.toHaveBeenCalled()
    expect(backEnabled).toBe(false)
    expect(historyBack).toHaveBeenCalledTimes(1)
    expect(window.history.state).toBeNull()
  })

  it('ignores embedded references and hidden retained menus when returning from a session', async () => {
    act(() => useTabStore.getState().openTab('one', 'First session'))
    const select = vi.fn()
    render(<>
      <div hidden><InlineComposer trigger="@" onSelect={select} /></div>
      <ComposerReferenceMenu id="installed" embedded browseReferences cwd="" references={[]} onSelect={select} />
    </>)
    await back()
    expect(screen.getByLabelText('Draft')).toBeVisible()
    expect(screen.getByRole('listbox')).toHaveAttribute('id', 'installed')
    expect(select).not.toHaveBeenCalled()
    expect(backEnabled).toBe(false)
    expect(window.history.state).toBeNull()
  })

  it('rearms back for a new draft menu after Escape closed the previous one', async () => {
    const select = vi.fn()
    const view = render(<InlineComposer trigger="@" onSelect={select} />)
    await waitFor(() => expect(backEnabled).toBe(true))
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    await waitFor(() => expect(window.history.state).toBeNull())
    expect(backEnabled).toBe(false)
    view.rerender(<InlineComposer key="slash" trigger="/" onSelect={select} />)
    await back()
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByLabelText('Message')).toHaveTextContent('/st')
    expect(select).not.toHaveBeenCalled()
    expect(backEnabled).toBe(false)
    expect(window.history.state).toBeNull()
  })

  it('dismisses inline slash after a covering dialog and before the session, without a selection', async () => {
    act(() => useTabStore.getState().openTab('one', 'First session'))
    const select = vi.fn()
    render(<InlineComposer trigger="/" onSelect={select} />)
    const editor = screen.getByRole('combobox', { name: 'Message' })
    function Cover() {
      const [open, setOpen] = useState(true)
      return <Modal open={open} title="Details" onClose={() => setOpen(false)}>Details</Modal>
    }
    render(<Cover />)
    await back()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('listbox')).toBeVisible()
    await back()
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(editor).toHaveTextContent('/st')
    expect(select).not.toHaveBeenCalled()
    expect(useTabStore.getState().activeTabId).toBe('one')
    await back()
    expect(screen.getByLabelText('Draft')).toBeVisible()
    expect(backEnabled).toBe(false)
  })

  it('dismisses suggestions if a pending question disabled the editor while typing', async () => {
    act(() => useTabStore.getState().openTab('one', 'First session'))
    const select = vi.fn()
    const view = render(<InlineComposer trigger="@" onSelect={select} />)
    view.rerender(<InlineComposer trigger="@" onSelect={select} disabled />)
    const editor = screen.getByRole('combobox', { name: 'Message' })
    expect(editor).toHaveAttribute('contenteditable', 'false')
    await back()
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(editor).toHaveTextContent('draft @')
    expect(select).not.toHaveBeenCalled()
    expect(useTabStore.getState().activeTabId).toBe('one')
    await back()
    expect(backEnabled).toBe(false)
  })

  it('dismisses the tab context menu before the session, retaining the tab and focus', async () => {
    const { TabBar } = await vi.importActual<typeof import('../layout/TabBar')>('../layout/TabBar')
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    act(() => useTabStore.getState().openTab('one', 'First session'))
    const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    HTMLElement.prototype.scrollIntoView = vi.fn()
    try {
      render(<TabBar />)
    } finally {
      if (scroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scroll)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
    const tab = screen.getByRole('button', { name: 'First session' })
    tab.focus()
    fireEvent.contextMenu(tab)
    expect(screen.getByRole('menu')).toBeVisible()
    await back()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(tab).toHaveFocus()
    expect(useTabStore.getState().activeTabId).toBe('one')
    await back()
    expect(screen.getByLabelText('Draft')).toBeVisible()
    expect(useTabStore.getState().tabs.map(item => item.sessionId)).toEqual(['one'])
  })

  it('dismisses a sheet, a dialog, search and the drawer one at a time before returning to the draft', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.settings' }))
    fireEvent.click(openDrawer().getByRole('button', { name: 'search.global.trigger' }))
    const search = screen.getByRole('dialog', { name: 'search.global.placeholder' })
    await waitFor(() => expect(search.contains(document.activeElement)).toBe(true))
    function Layers() {
      const [editor, setEditor] = useState(true)
      const [picker, setPicker] = useState(false)
      return <>
        <Modal open={editor} onClose={() => setEditor(false)} title="Editor">
          <button onClick={() => setPicker(true)}>Pick</button>
        </Modal>
        <MobileBottomSheet open={picker} onClose={() => setPicker(false)} title="Picker">Options</MobileBottomSheet>
      </>
    }
    render(<Layers />)
    const trigger = screen.getByRole('button', { name: 'Pick' })
    trigger.focus()
    fireEvent.click(trigger)
    expect(screen.getAllByRole('dialog')).toHaveLength(3)

    await back()
    expect(screen.queryByRole('dialog', { name: 'Picker' })).toBeNull()
    expect(trigger).toHaveFocus()
    expect(search).toBeVisible()
    await back()
    expect(screen.getAllByRole('dialog')).toEqual([search])
    await back()
    expect(search).not.toBeInTheDocument()
    expect(screen.getByTestId('sidebar-shell')).toBeVisible()
    await back()
    expect(screen.getByTestId('sidebar-shell')).not.toBeVisible()
    expect(screen.getByText('Settings')).toBeVisible()
    await back()
    expect(screen.getByLabelText('Draft')).toBeVisible()
    expect(backEnabled).toBe(false)
  })

  it('follows the visual layer order and releases back when the last portal over the draft closes', async () => {
    function Picker() {
      const [open, setOpen] = useState(true)
      return <MobileBottomSheet open={open} onClose={() => setOpen(false)} title="Picker">Options</MobileBottomSheet>
    }
    render(<Picker />)
    // jsdom does not load the theme's sheet and dialog stacking tokens.
    const picker = screen.getByRole('dialog', { name: 'Picker' })
    picker.parentElement!.style.zIndex = '65'
    act(() => useUIStore.getState().openModal('globalSearch'))
    const search = screen.getByRole('dialog', { name: 'search.global.placeholder' })
    search.parentElement!.style.zIndex = '60'
    const historyBack = vi.spyOn(window.history, 'back')
    await back()
    expect(picker).not.toBeInTheDocument()
    expect(search).toBeVisible()
    await back()
    expect(search).not.toBeInTheDocument()
    expect(backEnabled).toBe(false)
    expect(historyBack).toHaveBeenCalledTimes(2)
    expect(window.history.state).toBeNull()
  })

  it('keeps a busy confirmation on top and lets the next back cancel only that dialog', async () => {
    const cancel = vi.fn()
    const confirm = vi.fn()
    const outer = vi.fn()
    render(<Modal open onClose={outer} title="Edit">Editing</Modal>)
    const props = {
      open: true, title: 'Delete?', body: 'Item', onClose: cancel, onConfirm: confirm,
      confirmLabel: 'Delete', cancelLabel: 'Cancel',
    }
    const dialog = render(<ConfirmDialog {...props} loading />)
    await back()
    expect(cancel).not.toHaveBeenCalled()
    expect(outer).not.toHaveBeenCalled()
    dialog.rerender(<ConfirmDialog {...props} />)
    await back()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
    expect(outer).not.toHaveBeenCalled()
  })

  it('lets a dropdown consume back without losing the next back for its dialog', async () => {
    const close = vi.fn()
    render(<Modal open onClose={close}>
      <Dropdown trigger={<button>Choice</button>} items={[{ value: 'one', label: 'One' }]} value="one" onChange={vi.fn()} />
    </Modal>)
    fireEvent.click(screen.getByRole('button', { name: 'Choice' }))
    expect(screen.getByRole('listbox')).toBeVisible()
    await back()
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(close).not.toHaveBeenCalled()
    await back()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('closes the drawer on the current session, settings or draft and retains unsent input and tabs', async () => {
    const input = screen.getByLabelText('Draft')
    fireEvent.change(input, { target: { value: 'Unsent' } })
    act(() => useUIStore.getState().setNewSessionDraftContent(useUIStore.getState().newSessionDraft!.revision, true))
    const draft = useUIStore.getState().newSessionDraft
    fireEvent.click(openDrawer().getByText('First session'))
    expect(input).not.toBeVisible()
    fireEvent.click(openDrawer().getByText('First session'))
    expect(screen.getByTestId('sidebar-shell')).not.toBeVisible()
    expect(useTabStore.getState().activeTabId).toBe('one')
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.settings' }))
    fireEvent.click(openDrawer().getByRole('button', { name: 'sidebar.settings' }))
    expect(screen.getByTestId('sidebar-shell')).not.toBeVisible()
    expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    await back()
    expect(input).toBeVisible()
    fireEvent.click(openDrawer().getByRole('button', { name: 'sidebar.newSession' }))
    expect(screen.getByTestId('sidebar-shell')).not.toBeVisible()
    expect(input).toHaveValue('Unsent')
    expect(useUIStore.getState().newSessionDraft).toBe(draft)
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['one', SETTINGS_TAB_ID])
    expect(backEnabled).toBe(false)
    await waitFor(() => expect(window.history.state).toBeNull())
  })

  it('keeps home selected when an offline tab retry finishes after Android back', async () => {
    const key = 'agentmates-open-tabs'
    localStorage.setItem(key, JSON.stringify({
      openTabs: [{ sessionId: 'one', title: 'First session' }], activeTabId: 'one',
    }))
    const { sessions } = useSessionStore.getState()
    let finishRetry!: () => void
    const retry = new Promise<SessionsResponse>(resolve => {
      finishRetry = () => resolve({ sessions, total: sessions.length })
    })
    const list = vi.spyOn(sessionsApi, 'list')
      .mockRejectedValueOnce(new Error('Offline'))
      .mockReturnValue(retry)
    await act(async () => {
      const { addToast } = useUIStore.getState()
      // A draft in a different directory would already keep focus on its own.
      useUIStore.setState({ newSessionDraft: null, addToast: toast => addToast({ ...toast, duration: 0 }) })
      useUIStore.getState().startNewSessionDraft()
      useTabStore.setState({ restoreTabs: useTabStore.getInitialState().restoreTabs })
      await useTabStore.getState().restoreTabs()
    })
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    expect(list).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.settings' }))
    expect(screen.getByText('Settings')).toBeVisible()
    await back()
    expect(screen.getByLabelText('Draft')).toBeVisible()
    const savedWhilePending = JSON.parse(localStorage.getItem(key)!)

    await act(async () => { finishRetry() })
    await waitFor(() => {
      expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['one', SETTINGS_TAB_ID])
    })
    expect(useTabStore.getState().activeTabId).toBeNull()
    expect(savedWhilePending.activeTabId).toBeNull()
    expect(JSON.parse(localStorage.getItem(key)!).activeTabId).toBeNull()
    expect(screen.getByLabelText('Draft')).toBeVisible()
    expect(useChatStore.getState().connectToSession).not.toHaveBeenCalled()
  })

  it('goes from a detail to its session and then to the draft on successive back messages', async () => {
    act(() => {
      useTabStore.getState().openTab('one', 'First session')
      useTabStore.getState().openSubagentTab('one', 'tool')
    })
    expect(screen.getByText('Run')).toBeVisible()
    await back()
    expect(useTabStore.getState().activeTabId).toBe('one')
    expect(useChatStore.getState().connectToSession).toHaveBeenCalledTimes(1)
    await back()
    expect(screen.getByLabelText('Draft')).toBeVisible()
    expect(useTabStore.getState().tabs.map(tab => tab.sessionId)).toEqual(['one'])
    expect(backEnabled).toBe(false)
  })

  it('handles reopening the drawer before its previous dismissal finishes popping history', async () => {
    const drawer = openDrawer()
    const length = window.history.length
    fireEvent.click(drawer.getByRole('button', { name: 'sidebar.newSession' }))
    expect(backEnabled).toBe(false)
    openDrawer()
    expect(window.history.length).toBe(length)
    await act(async () => { await nextPop() })
    expect(screen.getByTestId('sidebar-shell')).toBeVisible()
    await back()
    expect(screen.getByTestId('sidebar-shell')).not.toBeVisible()
    expect(backEnabled).toBe(false)
    expect(window.history.state).toBeNull()
  })
})
