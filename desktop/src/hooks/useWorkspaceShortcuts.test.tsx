import { act, createEvent, fireEvent, render, renderHook } from '@testing-library/react'
import '@testing-library/jest-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api/terminal', () => ({ terminalApi: { kill: vi.fn(async () => {}) } }))
vi.mock('../lib/workspace/browserHost', () => ({ releaseWorkspaceBrowserTab: vi.fn() }))

import { terminalApi } from '../api/terminal'
import { Modal } from '../components/ui/Modal'
import { pickerInputHandlers } from '../lib/ime'
import { destroyTerminalRuntime, getTerminalRuntime } from '../lib/terminalRuntime'
import { releaseWorkspaceBrowserTab } from '../lib/workspace/browserHost'
import type { WorkspaceShortcutAction } from '../lib/workspace/shortcuts'
import { useTabStore } from '../stores/tabStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { useWorkspaceShortcuts } from './useWorkspaceShortcuts'

const SESSION = 'session-a'

function mount(enabled = true) {
  return renderHook(() => useWorkspaceShortcuts({ sessionId: SESSION, cwd: '/repo', enabled }))
}

function press(key: string, modifiers: KeyboardEventInit = {}, target: Element | Document = document) {
  const event = createEvent.keyDown(target, { key, ...modifiers })
  fireEvent(target, event)
  return event
}

function native(action: WorkspaceShortcutAction, tabId: string) {
  act(() => {
    window.dispatchEvent(new CustomEvent('workspace-native-shortcut', { detail: { action, tabId } }))
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  useWorkspaceStore.setState({ bySession: {} })
  useTabStore.setState({ tabs: [], activeTabId: SESSION })
  // The matcher reads the platform from the environment; jsdom reports a
  // non-mac userAgent, so Ctrl is the primary modifier in these tests.
})

it('toggles the bottom panel with Ctrl+J but preserves terminal newline', () => {
  mount()
  press('j', { ctrlKey: true })
  expect(useWorkspaceStore.getState().getSession(SESSION).bottomOpen).toBe(true)
  press('j', { ctrlKey: true })
  expect(useWorkspaceStore.getState().getSession(SESSION).bottomOpen).toBe(false)
  const view = render(<div data-testid="workspace-terminal-host-native"><input /></div>)
  view.container.querySelector('input')!.focus()
  press('j', { ctrlKey: true })
  expect(useWorkspaceStore.getState().getSession(SESSION).bottomOpen).toBe(false)
})

it('handles native create/cycle/close with the current page owner and ignores late commands', () => {
  mount()
  const store = useWorkspaceStore.getState()
  const first = store.openTarget(SESSION, { kind: 'browser', url: 'https://a.test/' })!
  const a = store.getTab(SESSION, first)!
  if (a.kind !== 'browser') throw new Error('expected browser')
  native('new-browser-tab', a.browserTabId)
  const second = store.getTabs(SESSION, 'side')[1]!
  if (second.kind !== 'browser') throw new Error('expected browser')
  native('next-tab', second.browserTabId)
  expect(store.getSession(SESSION).activeSideTabId).toBe(first)
  native('close-tab', second.browserTabId)
  expect(store.getTabs(SESSION, 'side')).toHaveLength(2)
  native('close-tab', a.browserTabId)
  expect(store.getTabs(SESSION, 'side').map(tab => tab.id)).toEqual([second.id])
  native('close-tab', second.browserTabId)
  native('close-tab', '')
  expect(store.getTabs(SESSION, 'side')).toHaveLength(0)
})

it('ignores native commands from another task or a hidden workspace', () => {
  mount()
  const store = useWorkspaceStore.getState()
  const other = store.openTarget('other-session', { kind: 'browser' })!
  const tab = store.getTab('other-session', other)!
  if (tab.kind !== 'browser') throw new Error('expected browser')
  native('new-browser-tab', tab.browserTabId)
  expect(store.getTabs(SESSION, 'side')).toHaveLength(0)
  const own = store.openTarget(SESSION, { kind: 'browser' })!
  const ownTab = store.getTab(SESSION, own)!
  if (ownTab.kind !== 'browser') throw new Error('expected browser')
  store.toggleWorkspace(SESSION)
  native('close-tab', ownTab.browserTabId)
  expect(store.getTabs(SESSION, 'side')).toHaveLength(1)
})

it('honors an explicit native Close Tab menu action despite the last DOM terminal focus', () => {
  mount()
  useWorkspaceStore.getState().openTarget(SESSION, { kind: 'browser' })
  const view = render(<div data-testid="workspace-terminal-host-menu"><input /></div>)
  const input = view.getByRole('textbox')
  input.focus()
  // A keyboard W is reserved, but a menu selection is an explicit app action.
  expect(press('w', { ctrlKey: true }, input).defaultPrevented).toBe(false)
  expect(press('j', { ctrlKey: true }, input).defaultPrevented).toBe(false)
  expect(useWorkspaceStore.getState().getSession(SESSION).bottomOpen).toBe(false)
  expect(useWorkspaceStore.getState().getTabs(SESSION, 'side')).toHaveLength(1)
  native('close-tab', '')
  expect(useWorkspaceStore.getState().getTabs(SESSION, 'side')).toHaveLength(0)
  expect(releaseWorkspaceBrowserTab).toHaveBeenCalledTimes(1)
})

describe('workspace shortcut ownership', () => {
  const store = useWorkspaceStore.getState()

  function openBrowser() {
    const id = store.openTarget(SESSION, { kind: 'browser' })!
    const tab = store.getTab(SESSION, id)
    if (tab?.kind !== 'browser') throw new Error('expected browser')
    return tab
  }

  it('leaves a hidden side terminal running until the user shows and closes it', () => {
    mount()
    const id = store.openTarget(SESSION, { kind: 'terminal', cwd: '/repo', dock: 'side' })!
    const tab = store.getTab(SESSION, id)
    if (tab?.kind !== 'terminal') throw new Error('expected terminal')
    getTerminalRuntime(tab.runtimeId, 'running').nativeSessionId = 29
    try {
      store.toggleWorkspace(SESSION)
      const chat = render(<textarea />).getByRole('textbox')
      chat.focus()
      const close = press('w', { ctrlKey: true }, chat)
      expect(terminalApi.kill).not.toHaveBeenCalled()
      expect(close.defaultPrevented).toBe(false)
      expect(store.getTab(SESSION, id)).toBe(tab)
      expect(press('b', { ctrlKey: true, shiftKey: true }, chat).defaultPrevented).toBe(true)
      expect(press('w', { ctrlKey: true }, chat).defaultPrevented).toBe(true)
      expect(vi.mocked(terminalApi.kill).mock.calls).toEqual([[29]])
    } finally {
      destroyTerminalRuntime(tab.runtimeId)
    }
  })

  describe.each(['keyboard', 'guest', 'menu'])('hidden side dock via %s', (source) => {
    it.each([
      ['close-tab', 'w', false],
      ['next-tab', 'Tab', false],
      ['previous-tab', 'Tab', true],
    ] as const)('ignores %s even with the bottom dock open', (action, key, shiftKey) => {
      mount()
      openBrowser()
      const tab = openBrowser()
      store.toggleWorkspace(SESSION)
      store.toggleBottomPanel(SESSION, '/repo')
      const hidden = store.getSession(SESSION)
      expect(hidden).toMatchObject({ layout: 'hidden', bottomOpen: true, activeSideTabId: tab.id })
      if (source === 'keyboard') {
        expect(press(key, { ctrlKey: true, shiftKey }).defaultPrevented).toBe(false)
      } else {
        native(action, source === 'guest' ? tab.browserTabId : '')
      }
      expect(store.getSession(SESSION)).toEqual(hidden)
      expect(releaseWorkspaceBrowserTab).not.toHaveBeenCalled()
    })
  })

  it('rejects late commands between switching tasks and rendering the new shortcut context', () => {
    mount()
    const tab = openBrowser()
    useTabStore.setState({ activeTabId: 'other-session' })
    native('close-tab', tab.browserTabId)
    native('close-tab', '')
    expect(press('w', { ctrlKey: true }).defaultPrevented).toBe(false)
    expect(releaseWorkspaceBrowserTab).not.toHaveBeenCalled()
    expect(store.getTab(SESSION, tab.id)).toBe(tab)
  })

  it('keeps keyboard and native workspace actions behind an open modal until dismissal', () => {
    mount()
    openBrowser()
    const tab = openBrowser()
    const before = store.getSession(SESSION)
    const modal = render(<Modal open onClose={vi.fn()}><input /></Modal>)
    const input = modal.getByRole('textbox')
    expect(input).toHaveFocus()
    expect(press('t', { ctrlKey: true }, input).defaultPrevented).toBe(false)
    expect(press('w', { ctrlKey: true }, input).defaultPrevented).toBe(false)
    native('next-tab', tab.browserTabId)
    native('close-tab', '')
    expect(store.getSession(SESSION)).toEqual(before)
    expect(releaseWorkspaceBrowserTab).not.toHaveBeenCalled()
    modal.unmount()
    native('close-tab', tab.browserTabId)
    expect(releaseWorkspaceBrowserTab).toHaveBeenCalledWith(tab.browserTabId)
  })

  it.each([{ isComposing: true }, { keyCode: 229 }])('leaves IME keydown %j unconsumed', (ime) => {
    mount()
    const tab = openBrowser()
    const event = press('w', { ctrlKey: true, ...ime })
    expect(releaseWorkspaceBrowserTab).not.toHaveBeenCalled()
    expect(store.getTab(SESSION, tab.id)).toBe(tab)
    expect(event.defaultPrevented).toBe(false)
  })

  it('respects picker composition until compositionend', () => {
    mount()
    const tab = openBrowser()
    const input = render(<input {...pickerInputHandlers({})} />).getByRole('textbox')
    input.focus()
    fireEvent.compositionStart(input)
    expect(press('w', { ctrlKey: true }, input).defaultPrevented).toBe(false)
    expect(releaseWorkspaceBrowserTab).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    expect(press('w', { ctrlKey: true }, input).defaultPrevented).toBe(true)
    expect(releaseWorkspaceBrowserTab).toHaveBeenCalledWith(tab.browserTabId)
  })

  it('leaves a key already handled by an input alone', () => {
    mount()
    const tab = openBrowser()
    const input = render(<input onKeyDown={event => event.preventDefault()} />).getByRole('textbox')
    press('w', { ctrlKey: true }, input)
    expect(releaseWorkspaceBrowserTab).not.toHaveBeenCalled()
    expect(store.getTab(SESSION, tab.id)).toBe(tab)
  })

  it('closes just one visible tab on a held close key and allows explicit undo', () => {
    mount()
    const first = openBrowser()
    const second = openBrowser()
    store.setLayout(SESSION, 'full')
    expect(press('w', { ctrlKey: true }).defaultPrevented).toBe(true)
    const repeat = press('w', { ctrlKey: true, repeat: true })
    expect(vi.mocked(releaseWorkspaceBrowserTab).mock.calls).toEqual([[second.browserTabId]])
    expect(repeat.defaultPrevented).toBe(false)
    expect(store.getSession(SESSION).activeSideTabId).toBe(first.id)
    store.toggleWorkspace(SESSION)
    expect(press('t', { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true)
    expect(store.getSession(SESSION)).toMatchObject({ layout: 'split', activeSideTabId: second.id })
  })
})

describe('useWorkspaceShortcuts', () => {
  it('opens a browser tab', () => {
    mount()
    press('t', { ctrlKey: true })
    expect(useWorkspaceStore.getState().getTabs(SESSION, 'side').map((tab) => tab.kind))
      .toEqual(['browser'])
  })

  it('opens review', () => {
    mount()
    press('G', { ctrlKey: true, shiftKey: true })
    expect(useWorkspaceStore.getState().getTabs(SESSION, 'side').map((tab) => tab.kind))
      .toEqual(['review'])
  })

  it('opens the bottom terminal and hides it again', () => {
    mount()
    press('`', { ctrlKey: true })
    expect(useWorkspaceStore.getState().getTabs(SESSION, 'bottom')).toHaveLength(1)
    expect(useWorkspaceStore.getState().getSession(SESSION).bottomOpen).toBe(true)

    press('`', { ctrlKey: true })
    expect(useWorkspaceStore.getState().getSession(SESSION).bottomOpen).toBe(false)
    // Hiding keeps the shell; only closing the tab ends it.
    expect(useWorkspaceStore.getState().getTabs(SESSION, 'bottom')).toHaveLength(1)
  })

  it('always creates another shell for the explicit new-terminal key', () => {
    mount()
    press('`', { ctrlKey: true })
    press('`', { ctrlKey: true, shiftKey: true })
    expect(useWorkspaceStore.getState().getTabs(SESSION, 'bottom')).toHaveLength(2)
  })

  it('toggles the workspace and the maximised layout', () => {
    mount()
    useWorkspaceStore.getState().openTarget(SESSION, { kind: 'file', path: 'a.ts' })

    press('b', { ctrlKey: true, shiftKey: true })
    expect(useWorkspaceStore.getState().getSession(SESSION).layout).toBe('hidden')

    press('b', { ctrlKey: true, shiftKey: true })
    press('f', { ctrlKey: true, shiftKey: true })
    expect(useWorkspaceStore.getState().getSession(SESSION).layout).toBe('full')
  })

  it('closes the active tab and reopens it', () => {
    mount()
    useWorkspaceStore.getState().openTarget(SESSION, { kind: 'file', path: 'a.ts' })

    press('w', { ctrlKey: true })
    expect(useWorkspaceStore.getState().getTabs(SESSION, 'side')).toHaveLength(0)

    press('t', { ctrlKey: true, shiftKey: true })
    expect(useWorkspaceStore.getState().getTabs(SESSION, 'side')).toHaveLength(1)
  })

  it('cycles tabs', () => {
    mount()
    const first = useWorkspaceStore.getState().openTarget(SESSION, { kind: 'file', path: 'a.ts' })!
    const second = useWorkspaceStore.getState().openTarget(SESSION, { kind: 'file', path: 'b.ts' })!

    press('Tab', { ctrlKey: true })
    expect(useWorkspaceStore.getState().getSession(SESSION).activeSideTabId).toBe(first)

    press('Tab', { ctrlKey: true, shiftKey: true })
    expect(useWorkspaceStore.getState().getSession(SESSION).activeSideTabId).toBe(second)
  })

  it('leaves reserved keys to a focused terminal', () => {
    render(
      <div data-testid="workspace-terminal-host-1">
        <button type="button" data-testid="terminal-focus-target" />
      </div>,
    )
    mount()
    useWorkspaceStore.getState().openTarget(SESSION, { kind: 'file', path: 'a.ts' })
    ;(document.querySelector('[data-testid="terminal-focus-target"]') as HTMLElement).focus()

    press('w', { ctrlKey: true })

    // Ctrl+W is word-erase at a shell. Stealing it would make the terminal
    // unusable for anyone who relies on readline.
    expect(useWorkspaceStore.getState().getTabs(SESSION, 'side')).toHaveLength(1)
  })

  it('does nothing at all while the workspace is unavailable', () => {
    mount(false)
    press('t', { ctrlKey: true })
    expect(useWorkspaceStore.getState().getTabs(SESSION, 'side')).toHaveLength(0)
  })

  it('stops listening once unmounted', () => {
    const { unmount } = mount()
    unmount()
    press('t', { ctrlKey: true })
    expect(useWorkspaceStore.getState().getTabs(SESSION, 'side')).toHaveLength(0)
  })
})


it('requests confirmation for a side-chat close shortcut instead of destroying its runtime', () => {
  mount()
  const tabId = useWorkspaceStore.getState().openTarget(SESSION, { kind: 'side-chat', sideChatId: 'side-child' })!
  const requests: unknown[] = []
  const listener = (event: Event) => requests.push((event as CustomEvent).detail)
  window.addEventListener('workspace-close-request', listener)
  try {
    press('w', { ctrlKey: true })
    expect(requests).toEqual([{ sessionId: SESSION, tabId }])
    expect(useWorkspaceStore.getState().getTab(SESSION, tabId)).not.toBeNull()
  } finally { window.removeEventListener('workspace-close-request', listener) }
})
