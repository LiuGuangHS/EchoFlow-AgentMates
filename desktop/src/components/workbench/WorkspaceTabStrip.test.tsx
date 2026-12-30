import { describe, expect, it, vi } from 'vitest'
import { act, createEvent, fireEvent, render, screen, waitFor, within, type RenderOptions } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { WorkspaceTabStrip } from './WorkspaceTabStrip'
import type { WorkspaceTab } from '../../lib/workspace/types'
import { resolveAppRegion } from '../../test/appRegion'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { useTabStore } from '../../stores/tabStore'
import { endConnection } from '../../api/connectionLifetime'

const FILE_TAB: WorkspaceTab = {
  id: 'tab-file',
  kind: 'file',
  dock: 'side',
  preview: false,
  createdAt: 0,
  path: 'desktop/src/api/adapters.ts',
}

/**
 * jsdom has no `PointerEvent`, so `fireEvent.pointerDown(node, { clientX })`
 * silently drops the coordinate — which makes a drag test pass for the wrong
 * reason or, as here, never fire at all. Build the event and pin the fields.
 */
function firePointer(node: Element, type: 'pointerDown' | 'pointerMove' | 'pointerUp', clientX: number) {
  const event = createEvent[type](node)
  Object.defineProperty(event, 'button', { value: 0 })
  Object.defineProperty(event, 'clientX', { value: clientX })
  fireEvent(node, event)
}

const PREVIEW_TAB: WorkspaceTab = { ...FILE_TAB, id: 'tab-preview', preview: true, path: 'a.ts' }

const BROWSER_TAB: WorkspaceTab = {
  id: 'tab-web',
  kind: 'browser',
  dock: 'side',
  preview: false,
  createdAt: 0,
  browserTabId: 'wb-1',
  storageId: 'page-1',
  url: null,
  title: null,
  loadError: null,
}

const REVIEW_TAB: WorkspaceTab = {
  id: 'tab-review',
  kind: 'review',
  dock: 'side',
  preview: false,
  createdAt: 0,
  source: { kind: 'unstaged' },
  selectedPath: null,
}

const TERMINAL_TAB: WorkspaceTab = {
  id: 'tab-term',
  kind: 'terminal',
  dock: 'side',
  preview: false,
  createdAt: 0,
  runtimeId: 'rt-1',
  cwd: '/repo',
  status: 'live',
  ordinal: 2,
}

function renderStrip(
  overrides: Partial<Parameters<typeof WorkspaceTabStrip>[0]> = {},
  options: RenderOptions = {},
) {
  const props = {
    dock: 'side' as const,
    tabs: [FILE_TAB],
    activeTabId: FILE_TAB.id,
    onActivate: vi.fn(),
    onPin: vi.fn(),
    onClose: vi.fn(),
    onCloseScope: vi.fn(),
    onReorder: vi.fn(),
    onMoveDock: vi.fn(),
    onReopenClosed: vi.fn(),
    canReopenClosed: false,
    addMenu: { open: false, onOpenChange: vi.fn(), onSelect: vi.fn() },
    ...overrides,
  }
  const view = render(<WorkspaceTabStrip {...props} />, options)
  return { ...view, props }
}

describe('WorkspaceTabStrip', () => {
  it('preserves the file language identity without adding it to the tab name', () => {
    renderStrip()
    const tab = screen.getByRole('tab', { name: 'adapters.ts' })
    expect(tab.querySelector('[data-file-type="ts"]')).toHaveAttribute('aria-hidden', 'true')
  })

  it('shows the strip for a single tab', () => {
    renderStrip()
    // The reference keeps the strip at one tab too: it is what makes "this
    // panel holds resources, and here they are" true at every moment.
    expect(screen.getByTestId('workspace-tab-strip-side')).toBeInTheDocument()
    expect(screen.getAllByRole('tab')).toHaveLength(1)
  })

  it('lets leftover window-header space drag the window without capturing tab controls', () => {
    renderStrip({ placement: 'window' })
    const strip = screen.getByTestId('workspace-tab-strip-side')
    const tab = screen.getByTestId('workspace-tab-wrap-tab-file')
    const add = screen.getByTestId('workspace-add-tab-side').closest('span')

    expect(strip).toHaveAttribute('data-desktop-drag-region')
    expect(tab).toHaveClass('tab-bar-interactive')
    expect(add).toHaveClass('tab-bar-interactive')
    expect(tab).not.toHaveAttribute('data-desktop-drag-region')
  })

  it('keeps scrolled-out resource tabs from carving the titlebar beside them', () => {
    // Chromium does not clip app-region rectangles to the list's overflow, so
    // a no-drag tab scrolled out of the list still lands on the titlebar to
    // its left — the session strip's empty drag space. The list box itself is
    // sized to its tabs and does not scroll, so it carries the no-drag
    // rectangle and nothing inside it reports one.
    // Mounted where the app mounts it: anything else directly under <body> is
    // an overlay portal, which owns its box and reports nothing inside it.
    const root = document.body.appendChild(document.createElement('div'))
    root.id = 'root'
    renderStrip(
      { placement: 'window', tabs: [FILE_TAB, BROWSER_TAB, REVIEW_TAB, TERMINAL_TAB] },
      { container: root },
    )
    const strip = screen.getByTestId('workspace-tab-strip-side')
    const list = screen.getByRole('tablist')

    expect(resolveAppRegion(strip)).toBe('drag')
    expect(resolveAppRegion(list)).toBe('no-drag')
    const inside = Array.from(list.querySelectorAll('*'))
    expect(inside.some((node) => node.matches('button'))).toBe(true)
    for (const node of inside) {
      expect(resolveAppRegion(node), node.outerHTML).toBe('none')
    }
    // The add button sits outside the list, on the drag strip.
    expect(resolveAppRegion(screen.getByTestId('workspace-add-tab-side'))).toBe('no-drag')
  })

  it('does not turn a dock strip into window chrome', () => {
    renderStrip({ placement: 'dock' })
    expect(screen.getByTestId('workspace-tab-strip-side')).not.toHaveAttribute('data-desktop-drag-region')
  })

  it('titles each kind from its own identity', () => {
    renderStrip({ tabs: [FILE_TAB, BROWSER_TAB, REVIEW_TAB, TERMINAL_TAB] })

    expect(screen.getByTestId('workspace-tab-tab-file')).toHaveTextContent('adapters.ts')
    expect(screen.getByTestId('workspace-tab-tab-web')).toHaveTextContent('New tab')
    expect(screen.getByTestId('workspace-tab-tab-review')).toHaveTextContent('Review')
    expect(screen.getByTestId('workspace-tab-tab-term')).toHaveTextContent('Terminal 2')
  })

  it('marks the active tab for assistive technology', () => {
    renderStrip({ tabs: [FILE_TAB, BROWSER_TAB], activeTabId: BROWSER_TAB.id })
    expect(screen.getByTestId('workspace-tab-tab-web')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('workspace-tab-tab-file')).toHaveAttribute('aria-selected', 'false')
  })

  it('distinguishes a replaceable preview tab', () => {
    renderStrip({ tabs: [PREVIEW_TAB] })
    expect(screen.getByTestId('workspace-tab-tab-preview')).toHaveAttribute('data-preview', 'true')
  })

  it('activates on click and pins on double click', () => {
    const { props } = renderStrip({ tabs: [FILE_TAB, PREVIEW_TAB] })

    fireEvent.click(screen.getByTestId('workspace-tab-tab-preview'))
    expect(props.onActivate).toHaveBeenCalledWith('tab-preview')

    fireEvent.doubleClick(screen.getByTestId('workspace-tab-tab-preview'))
    expect(props.onPin).toHaveBeenCalledWith('tab-preview')
  })

  it('closes a tab without also activating it', () => {
    const { props } = renderStrip({ tabs: [FILE_TAB, BROWSER_TAB] })

    fireEvent.click(screen.getByLabelText('Close New tab'))

    expect(props.onClose).toHaveBeenCalledWith('tab-web')
    expect(props.onActivate).not.toHaveBeenCalled()
  })

  it.each([FILE_TAB, BROWSER_TAB, TERMINAL_TAB])('closes a background $kind tab with the middle button without activating or dragging it', (target) => {
    const other: WorkspaceTab = { ...FILE_TAB, id: 'active-file', path: 'README.md' }
    const { props } = renderStrip({ tabs: [other, target], activeTabId: other.id })
    const tab = screen.getByTestId(`workspace-tab-${target.id}`)
    const down = createEvent.mouseDown(tab, { button: 1 })
    fireEvent(tab, down)
    const aux = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })
    fireEvent(tab, aux)

    expect(down.defaultPrevented).toBe(true)
    expect(aux.defaultPrevented).toBe(true)
    expect(props.onClose).toHaveBeenCalledExactlyOnceWith(target.id)
    expect(props.onActivate).not.toHaveBeenCalled()
    expect(props.onReorder).not.toHaveBeenCalled()
  })

  it('does not close a tab for left or right auxiliary clicks', () => {
    const { props } = renderStrip()
    const tab = screen.getByTestId('workspace-tab-tab-file')
    for (const button of [0, 2]) {
      fireEvent(tab, new MouseEvent('auxclick', { bubbles: true, button }))
    }
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it('reveals a newly active overflowing tab within its strip without stealing focus', () => {
    const rect = (left: number, right: number) => ({ left, right, top: 0, bottom: 40, width: right - left, height: 40, x: left, y: 0, toJSON: () => ({}) })
    const originalRect = HTMLElement.prototype.getBoundingClientRect
    const measure = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'tablist') return rect(100, 400)
      if (this.dataset.testid === 'workspace-tab-wrap-tab-review') return rect(450, 590)
      if (this.dataset.testid === 'workspace-tab-wrap-tab-file') return rect(100, 240)
      return originalRect.call(this)
    })
    try {
      const { props, rerender } = renderStrip({ tabs: [FILE_TAB, BROWSER_TAB] })
      const strip = screen.getByRole('tablist')
      const trigger = screen.getByTestId('workspace-add-tab-side')
      act(() => { trigger.focus() })
      rerender(<WorkspaceTabStrip {...props} tabs={[FILE_TAB, BROWSER_TAB, REVIEW_TAB]} activeTabId={REVIEW_TAB.id} />)
      expect(strip.scrollLeft).toBe(190)
      expect(document.activeElement).toBe(trigger)

      // Once revealed, an unrelated rerender must leave the user's scroll alone.
      measure.mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('role') === 'tablist') return rect(100, 400)
        if (this.dataset.testid === 'workspace-tab-wrap-tab-review') return rect(250, 390)
        return originalRect.call(this)
      })
      rerender(<WorkspaceTabStrip {...props} tabs={[FILE_TAB, BROWSER_TAB, REVIEW_TAB]} activeTabId={REVIEW_TAB.id} />)
      expect(strip.scrollLeft).toBe(190)
    } finally {
      measure.mockRestore()
    }
  })

  it('reveals an activated tab hidden to the left without scrolling the document', () => {
    const { props, rerender } = renderStrip({ tabs: [FILE_TAB, BROWSER_TAB], activeTabId: BROWSER_TAB.id })
    const strip = screen.getByRole('tablist')
    strip.scrollLeft = 180
    strip.getBoundingClientRect = () => ({ left: 200, right: 500, width: 300 } as DOMRect)
    screen.getByTestId('workspace-tab-wrap-tab-file').getBoundingClientRect = () => ({ left: 20, right: 160, width: 140 } as DOMRect)
    const documentScroll = document.documentElement.scrollTop
    rerender(<WorkspaceTabStrip {...props} activeTabId={FILE_TAB.id} />)
    expect(strip.scrollLeft).toBe(0)
    expect(document.documentElement.scrollTop).toBe(documentScroll)
  })

  it('offers the close scopes from the context menu', () => {
    const { props } = renderStrip({ tabs: [FILE_TAB, BROWSER_TAB] })

    fireEvent.contextMenu(screen.getByTestId('workspace-tab-tab-file'))
    const menu = screen.getByTestId('workspace-tab-menu')
    fireEvent.click(within(menu).getByText('Close to the right'))

    expect(props.onCloseScope).toHaveBeenCalledWith('tab-file', 'right')
  })

  it('disables reopen-closed when there is nothing to reopen', () => {
    renderStrip({ canReopenClosed: false })
    fireEvent.contextMenu(screen.getByTestId('workspace-tab-tab-file'))
    expect(screen.getByText('Reopen closed tab')).toBeDisabled()
  })

  it.each(['side', 'bottom'] as const)('disables close scopes without targets in the %s dock', (dock) => {
    const target: WorkspaceTab = { ...TERMINAL_TAB, dock }
    const otherDock: WorkspaceTab = { ...TERMINAL_TAB, id: 'other-dock', dock: dock === 'side' ? 'bottom' : 'side' }
    renderStrip({ dock, tabs: [target, otherDock], activeTabId: target.id })
    fireEvent.contextMenu(screen.getByTestId(`workspace-tab-${target.id}`))
    expect(screen.getByText('Close others')).toBeDisabled()
    expect(screen.getByText('Close to the right')).toBeDisabled()
  })

  it('only enables close-right for a tab with another tab to its right in this dock', () => {
    renderStrip({ tabs: [FILE_TAB, BROWSER_TAB] })
    fireEvent.contextMenu(screen.getByTestId('workspace-tab-tab-web'))
    expect(screen.getByText('Close others')).not.toBeDisabled()
    expect(screen.getByText('Close to the right')).toBeDisabled()
    fireEvent.contextMenu(screen.getByTestId('workspace-tab-tab-file'))
    expect(screen.getByText('Close to the right')).not.toBeDisabled()
  })

  it('dismisses a context menu whose target was closed elsewhere', () => {
    const { props, rerender } = renderStrip({ tabs: [FILE_TAB, BROWSER_TAB] })
    fireEvent.contextMenu(screen.getByTestId('workspace-tab-tab-web'))
    rerender(<WorkspaceTabStrip {...props} tabs={[FILE_TAB]} />)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  describe('resource menu lifetime', () => {
    it('cancels a requested tab menu when its host changes before the first render', () => {
      renderStrip()
      const tab = screen.getByRole('tab', { name: 'adapters.ts' })
      act(() => {
        fireEvent.contextMenu(tab)
        endConnection()
      })
      expect(screen.queryByRole('menu')).toBeNull()
      fireEvent.contextMenu(tab)
      expect(screen.getByRole('menu')).toBeInTheDocument()
    })

    it('keeps an arriving file out of a stale close and closes only after opening a fresh menu', async () => {
      const user = userEvent.setup()
      const store = useWorkspaceStore.getState()
      const session = 'file-arrival'
      const selected = useTabStore.getState().activeTabId
      useTabStore.setState({ activeTabId: session })
      const anchor = store.openTarget(session, { kind: 'file', path: 'base.ts' })!
      const last = store.openTarget(session, { kind: 'file', path: 'old.ts' })!
      const tabs = () => store.getTabs(session, 'side')
      const { props, rerender, unmount } = renderStrip({
        tabs: tabs(), activeTabId: last,
        onCloseScope: (id, scope) => store.closeTabs(session, id, scope),
      })
      try {
        const target = screen.getByRole('tab', { name: 'base.ts' })
        await user.pointer({ keys: '[MouseRight]', target })
        const old = screen.getByRole('menuitem', { name: 'Close to the right' })
        act(() => { store.openTarget(session, { kind: 'file', path: 'new.ts' }, { background: true }) })
        const withArrival = tabs()
        expect(withArrival).toHaveLength(3)
        rerender(<WorkspaceTabStrip {...props} tabs={withArrival} />)
        await user.click(old)
        expect(tabs()).toEqual(withArrival)
        await user.pointer({ keys: '[MouseRight]', target })
        await user.click(screen.getByRole('menuitem', { name: 'Close to the right' }))
        expect(tabs().map(tab => tab.id)).toEqual([anchor])
        expect(store.getSession(session).closed).toHaveLength(1)
      } finally {
        unmount()
        useWorkspaceStore.setState(store, true)
        useTabStore.setState({ activeTabId: selected })
      }
    })

    it.each(['append', 'reorder', 'replace browser', 'replace file'])('dismisses before close-right on %s', async change => {
      const user = userEvent.setup()
      const { props, rerender } = renderStrip({ tabs: [FILE_TAB, BROWSER_TAB] })
      await user.pointer({ keys: '[MouseRight]', target: screen.getByRole('tab', { name: 'adapters.ts' }) })
      const right = screen.getByRole('menuitem', { name: 'Close to the right' })
      const replacements: Record<string, WorkspaceTab[]> = {
        append: [FILE_TAB, BROWSER_TAB, REVIEW_TAB],
        reorder: [BROWSER_TAB, FILE_TAB],
        'replace browser': [FILE_TAB, { ...BROWSER_TAB, browserTabId: 'new-guest' }],
        'replace file': [{ ...FILE_TAB, path: 'other/adapters.ts' }, BROWSER_TAB],
      }
      rerender(<WorkspaceTabStrip {...props} tabs={replacements[change]!} />)
      await user.click(right)
      expect(props.onCloseScope).not.toHaveBeenCalled()
      expect(screen.queryByRole('menu')).toBeNull()
    })

    it.each(['move and undo', 'close and undo', 'switch session', 'switch host', 'hide'])('rejects the old pointer action through a batched %s', change => {
      const previous = useWorkspaceStore.getState()
      const selected = useTabStore.getState().activeTabId
      const owner = 'resource-menu'
      const first = previous.openTarget(owner, { kind: 'file', path: 'a.ts' })!
      const last = previous.openTarget(owner, { kind: 'file', path: 'b.ts' })!
      useTabStore.setState({ activeTabId: owner })
      const { props, unmount } = renderStrip({ tabs: previous.getTabs(owner, 'side'), activeTabId: last })
      try {
        fireEvent.contextMenu(screen.getByRole('tab', { name: 'a.ts' }))
        const all = screen.getByRole('menuitem', { name: 'Close all' })
        act(() => {
          if (change === 'move and undo') {
            previous.moveTab(owner, first, 1)
            previous.moveTab(owner, first, 0)
          } else if (change === 'close and undo') {
            previous.closeTab(owner, last)
            previous.reopenClosedTab(owner)
          } else if (change === 'switch session') {
            useTabStore.setState({ activeTabId: 'other' })
            useTabStore.setState({ activeTabId: owner })
          } else if (change === 'switch host') {
            endConnection()
          } else {
            previous.setLayout(owner, 'hidden')
            previous.setLayout(owner, 'split')
          }
          fireEvent.click(all)
        })
        expect(props.onCloseScope).not.toHaveBeenCalled()
        expect(screen.queryByRole('menu')).toBeNull()
        expect(previous.getTabs(owner, 'side').map(tab => tab.id)).toEqual([first, last])
      } finally {
        unmount()
        useWorkspaceStore.setState(previous, true)
        useTabStore.setState({ activeTabId: selected })
      }
    })

    it('does not send a restart to the replacement terminal with the same tab ID', async () => {
      const { getTerminalRuntime, updateTerminalRuntime, destroyTerminalRuntime } = await import('@/lib/terminalRuntime')
      const { t } = await import('@/i18n')
      const old = getTerminalRuntime('previous', 'idle')
      const next = getTerminalRuntime('replacement', 'idle')
      const restartOld = vi.fn()
      const restartNext = vi.fn()
      updateTerminalRuntime(old, { restart: restartOld })
      updateTerminalRuntime(next, { restart: restartNext })
      const { props, rerender, unmount } = renderStrip({
        tabs: [{ ...TERMINAL_TAB, runtimeId: old.id }], activeTabId: TERMINAL_TAB.id,
      })
      try {
        fireEvent.click(screen.getByRole('button', { name: 'Tab actions' }))
        const action = screen.getByRole('menuitem', { name: t('settings.terminal.restart') })
        rerender(<WorkspaceTabStrip {...props} tabs={[{ ...TERMINAL_TAB, runtimeId: next.id }]} />)
        fireEvent.click(action)
        expect(restartOld).not.toHaveBeenCalled()
        expect(restartNext).not.toHaveBeenCalled()
        expect(screen.queryByRole('menu')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Tab actions' }))
        fireEvent.click(screen.getByRole('menuitem', { name: t('settings.terminal.restart') }))
        expect(restartNext).toHaveBeenCalledOnce()
      } finally {
        unmount()
        destroyTerminalRuntime(old.id)
        destroyTerminalRuntime(next.id)
      }
    })

    it('retires the terminal menu when its shared trigger starts representing another tab', async () => {
      const { destroyTerminalRuntime } = await import('@/lib/terminalRuntime')
      const other = { ...TERMINAL_TAB, id: 'next-tab', runtimeId: 'next-terminal' }
      const { props, rerender, unmount } = renderStrip({ tabs: [TERMINAL_TAB, other], activeTabId: TERMINAL_TAB.id })
      try {
        fireEvent.click(screen.getByRole('button', { name: 'Tab actions' }))
        const move = screen.getByRole('menuitem', { name: 'Move to bottom panel' })
        rerender(<WorkspaceTabStrip {...props} activeTabId={other.id} />)
        fireEvent.click(move)
        expect(props.onMoveDock).not.toHaveBeenCalled()
        expect(screen.queryByRole('menu')).toBeNull()
      } finally {
        unmount()
        destroyTerminalRuntime(other.runtimeId)
        destroyTerminalRuntime(TERMINAL_TAB.runtimeId)
      }
    })

    it('keeps a browser title update and other dock changes out of the close range', () => {
      const { props, rerender } = renderStrip({ tabs: [FILE_TAB, BROWSER_TAB] })
      fireEvent.contextMenu(screen.getByRole('tab', { name: 'adapters.ts' }))
      rerender(<WorkspaceTabStrip {...props} tabs={[FILE_TAB, { ...BROWSER_TAB, title: 'Ready' }, { ...TERMINAL_TAB, dock: 'bottom' }]} />)
      fireEvent.click(screen.getByRole('menuitem', { name: 'Close to the right' }))
      expect(props.onCloseScope).toHaveBeenCalledExactlyOnceWith(FILE_TAB.id, 'right')
    })

    it('exposes a touch action for a background file without activating, pinning or dragging it', async () => {
      const html = document.documentElement
      const previous = html.getAttribute('data-touch-h5')
      html.setAttribute('data-touch-h5', 'true')
      try {
        const user = userEvent.setup()
        const { props } = renderStrip({ tabs: [FILE_TAB, BROWSER_TAB], activeTabId: BROWSER_TAB.id })
        const more = screen.getByRole('button', { name: 'Tab actions · adapters.ts' })
        await user.pointer({ keys: '[TouchA]', target: more })
        await user.pointer({ keys: '[TouchA]', target: screen.getByRole('menuitem', { name: 'Close others' }) })
        expect(props.onCloseScope).toHaveBeenCalledExactlyOnceWith(FILE_TAB.id, 'others')
        expect(props.onActivate).not.toHaveBeenCalled()
        expect(props.onPin).not.toHaveBeenCalled()
        expect(props.onReorder).not.toHaveBeenCalled()
      } finally {
        if (previous === null) html.removeAttribute('data-touch-h5')
        else html.setAttribute('data-touch-h5', previous)
      }
    })
  })

  it('offers the dock move only for terminals', () => {
    const { props, unmount } = renderStrip({ tabs: [TERMINAL_TAB], activeTabId: TERMINAL_TAB.id })
    fireEvent.contextMenu(screen.getByTestId('workspace-tab-tab-term'))
    fireEvent.click(screen.getByText('Move to bottom panel'))
    expect(props.onMoveDock).toHaveBeenCalledWith('tab-term', 'bottom')
    unmount()

    renderStrip({ tabs: [FILE_TAB] })
    fireEvent.contextMenu(screen.getByTestId('workspace-tab-tab-file'))
    // Files, pages and reviews live in the side panel only; offering to move one
    // to the bottom would be an entry point to a state that cannot exist.
    expect(screen.queryByText('Move to bottom panel')).toBeNull()
  })

  it.each(['side', 'bottom'] as const)('links the %s plus button to its open menu and restores focus', async (dock) => {
    const { props, rerender } = renderStrip({ dock })
    const trigger = screen.getByTestId(`workspace-add-tab-${dock}`)
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).not.toHaveAttribute('aria-controls')
    expect(trigger).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(trigger)
    expect(props.addMenu.onOpenChange).toHaveBeenCalledExactlyOnceWith(true)
    rerender(<WorkspaceTabStrip {...props} addMenu={{ ...props.addMenu, open: true }} />)
    const menu = screen.getByRole('menu')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(trigger).toHaveAttribute('aria-controls', menu.id)
    expect(trigger).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(within(menu).getAllByRole('menuitem')[0]).toHaveFocus())
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(props.addMenu.onOpenChange).toHaveBeenLastCalledWith(false)
    rerender(<WorkspaceTabStrip {...props} />)
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(trigger).not.toHaveAttribute('aria-controls')
  })

  it.each([['ArrowDown', 'side-chat'], ['ArrowUp', 'file']] as const)('opens plus menu with %s at %s', async (key, kind) => {
    const { props, rerender } = renderStrip()
    const trigger = screen.getByTestId('workspace-add-tab-side')
    const event = createEvent.keyDown(trigger, { key })
    fireEvent(trigger, event)
    expect(event.defaultPrevented).toBe(true)
    expect(props.addMenu.onOpenChange).toHaveBeenCalledExactlyOnceWith(true)
    rerender(<WorkspaceTabStrip {...props} addMenu={{ ...props.addMenu, open: true }} />)
    await waitFor(() => expect(screen.getByTestId(`workspace-menu-${kind}`)).toHaveFocus())
  })

  it('reorders on drag and suppresses the click that ends the drag', () => {
    const tabs = [FILE_TAB, BROWSER_TAB, REVIEW_TAB]
    const { props } = renderStrip({ tabs })

    // jsdom reports all-zero rects, so stub the midpoints the drag reads. They
    // are measured on the wrapper: the tab button no longer spans the whole tab.
    let left = 0
    for (const tab of tabs) {
      const node = screen.getByTestId(`workspace-tab-wrap-${tab.id}`)
      const rect = { left, width: 100, right: left + 100, top: 0, bottom: 40, height: 40, x: left, y: 0 }
      node.getBoundingClientRect = () => rect as DOMRect
      left += 100
    }

    const dragged = screen.getByTestId('workspace-tab-tab-review')
    firePointer(dragged, 'pointerDown', 250)
    firePointer(dragged, 'pointerMove', 40)

    expect(props.onReorder).toHaveBeenCalledWith('tab-review', 0)

    firePointer(dragged, 'pointerUp', 40)
    fireEvent.click(dragged)
    // The click that terminates a drag is not a request to switch tabs.
    expect(props.onActivate).not.toHaveBeenCalled()
  })

  it('treats a press with no movement as a plain click', () => {
    const { props } = renderStrip({ tabs: [FILE_TAB, BROWSER_TAB] })
    const tab = screen.getByTestId('workspace-tab-tab-web')

    firePointer(tab, 'pointerDown', 100)
    firePointer(tab, 'pointerMove', 101)
    firePointer(tab, 'pointerUp', 101)
    fireEvent.click(tab)

    expect(props.onReorder).not.toHaveBeenCalled()
    expect(props.onActivate).toHaveBeenCalledWith('tab-web')
  })

  it('keeps the tab a tab: the close control is a sibling, not a child of it', () => {
    // `role="tab"` may not contain an interactive descendant. Nesting the close
    // button inside it made the tab an invalid composite and left the close
    // affordance off the keyboard entirely.
    renderStrip({ tabs: [FILE_TAB] })

    const tab = screen.getByRole('tab', { name: /adapters\.ts/ })
    expect(within(tab).queryByRole('button')).toBeNull()
    expect(screen.getByLabelText('Close adapters.ts')).toBeInTheDocument()
  })

  it('gives the active tab and its close control the only tab stops', () => {
    renderStrip({ tabs: [FILE_TAB, BROWSER_TAB], activeTabId: BROWSER_TAB.id })

    expect(screen.getByTestId('workspace-tab-tab-web')).toHaveAttribute('tabindex', '0')
    expect(screen.getByTestId('workspace-tab-close-tab-web')).toHaveAttribute('tabindex', '0')
    expect(screen.getByTestId('workspace-tab-tab-file')).toHaveAttribute('tabindex', '-1')
    expect(screen.getByTestId('workspace-tab-close-tab-file')).toHaveAttribute('tabindex', '-1')
  })

  it('walks the strip with the arrow keys, Home and End', () => {
    // `tabIndex={isActive ? 0 : -1}` was half a roving tabindex: it took every
    // other tab out of the tab order and gave nothing back that could reach
    // them.
    const tabs = [FILE_TAB, BROWSER_TAB, REVIEW_TAB]
    const { props } = renderStrip({ tabs, activeTabId: FILE_TAB.id })

    const first = screen.getByTestId('workspace-tab-tab-file')
    const second = screen.getByTestId('workspace-tab-tab-web')
    const third = screen.getByTestId('workspace-tab-tab-review')

    act(() => { first.focus() })
    fireEvent.keyDown(first, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(second)
    expect(second).toHaveAttribute('tabindex', '0')

    fireEvent.keyDown(second, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(first)

    fireEvent.keyDown(first, { key: 'End' })
    expect(document.activeElement).toBe(third)

    fireEvent.keyDown(third, { key: 'Home' })
    expect(document.activeElement).toBe(first)

    // Moving focus must not switch content: arrowing past a terminal tab would
    // otherwise attach its PTY on the way through.
    expect(props.onActivate).not.toHaveBeenCalled()
  })

  it('activates the focused tab with Enter', () => {
    const { props } = renderStrip({ tabs: [FILE_TAB, BROWSER_TAB], activeTabId: FILE_TAB.id })

    const second = screen.getByTestId('workspace-tab-tab-web')
    act(() => { second.focus() })
    // A native button turns Enter into a click; the assertion is that the tab
    // still is one.
    fireEvent.click(second)

    expect(props.onActivate).toHaveBeenCalledWith('tab-web')
  })

  it('says a tab has a context menu without claiming its panel is collapsed', () => {
    renderStrip({ tabs: [FILE_TAB] })
    const tab = screen.getByTestId('workspace-tab-tab-file')
    expect(tab).toHaveAttribute('aria-haspopup', 'menu')
    // On `role="tab"`, `aria-expanded` describes the tab panel, so the context
    // menu must not borrow it.
    expect(tab).not.toHaveAttribute('aria-expanded')
  })

  it('names the context menu for its own purpose, not the strip\'s', () => {
    renderStrip({ tabs: [FILE_TAB] })
    fireEvent.contextMenu(screen.getByTestId('workspace-tab-tab-file'))
    expect(screen.getByRole('menu', { name: 'Tab actions' })).toBeInTheDocument()
  })

  it('moves focus into the context menu and walks it', async () => {
    const user = userEvent.setup()
    renderStrip({ tabs: [FILE_TAB, BROWSER_TAB], canReopenClosed: true })

    fireEvent.contextMenu(screen.getByTestId('workspace-tab-tab-file'))
    const menu = screen.getByTestId('workspace-tab-menu')
    const items = within(menu).getAllByRole('menuitem')

    await waitFor(() => expect(document.activeElement).toBe(items[0]))

    await user.keyboard('{ArrowDown}')
    await waitFor(() => expect(document.activeElement).toBe(items[1]))

    await user.keyboard('{ArrowUp}')
    await waitFor(() => expect(document.activeElement).toBe(items[0]))

    await user.keyboard('{End}')
    await waitFor(() => expect(document.activeElement).toBe(items[items.length - 1]))
  })

  it('closes the context menu on Escape and returns focus to the tab', async () => {
    renderStrip({ tabs: [FILE_TAB, BROWSER_TAB] })
    const tab = screen.getByTestId('workspace-tab-tab-file')

    fireEvent.keyDown(tab, { key: 'ContextMenu', isComposing: true })
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.contextMenu(tab)
    const menu = screen.getByTestId('workspace-tab-menu')
    fireEvent.keyDown(menu, { key: 'Escape', keyCode: 229 })
    expect(menu).toBeInTheDocument()
    fireEvent.keyDown(menu, { key: 'Escape' })

    expect(screen.queryByTestId('workspace-tab-menu')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(tab))
  })

  it('skips the disabled menu item when focusing the menu', async () => {
    renderStrip({ tabs: [FILE_TAB], canReopenClosed: false })

    fireEvent.contextMenu(screen.getByTestId('workspace-tab-tab-file'))
    // "Reopen closed tab" is disabled here; landing focus on it would look like
    // the menu is broken.
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Close' })).toHaveFocus())
    expect(document.activeElement).toHaveTextContent('Close')
    expect(document.activeElement).not.toBeDisabled()
    await userEvent.setup().keyboard('{ArrowUp}')
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Close all' })).toHaveFocus())
  })

  it('stands at the one workbench bar height', () => {
    // Match the file and review toolbars so switching resources does not move
    // the content boundary. The OS titlebar keeps its independent dimensions.
    renderStrip()
    expect(screen.getByTestId('workspace-tab-strip-side').className).toContain('h-10')
  })
})

describe('terminal tab chrome', () => {
  it('keeps the expanded terminal menu inside the viewport near the bottom edge', async () => {
    const viewportWidth = vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(window.innerWidth)
    const viewportHeight = vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(window.innerHeight)
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.querySelector('[role="menu"]') ? 210 : 0
    })
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.querySelector('[role="menu"]') ? 300 : 0
    })
    try {
      renderStrip({ tabs: [TERMINAL_TAB], activeTabId: TERMINAL_TAB.id })
      const tab = screen.getByRole('tab')
      tab.getBoundingClientRect = () => new DOMRect(900, 720, 28, 28)
      fireEvent.keyDown(tab, { key: 'F10', shiftKey: true })
      const menu = screen.getByRole('menu')
      // The Base UI positioner carries the coordinates outside the scroller.
      expect(menu.closest('[data-base-ui-portal]')?.parentElement).toBe(document.body)
      await waitFor(() => expect(menu.parentElement).toHaveStyle({
        position: 'fixed', transform: `translate(${window.innerWidth - 8 - 210}px, ${720 - 300}px)`,
      }))
      expect(menu.parentElement).toHaveAttribute('data-side', 'top')
      expect(menu).toHaveClass('overflow-y-auto')
    } finally {
      width.mockRestore()
      height.mockRestore()
      viewportWidth.mockRestore()
      viewportHeight.mockRestore()
    }
  })

  it('updates the title and shell tooltip without replacing the persisted tab', async () => {
    const { getTerminalRuntime, updateTerminalRuntime, destroyTerminalRuntime } = await import('@/lib/terminalRuntime')
    const { unmount } = renderStrip({ tabs: [TERMINAL_TAB], activeTabId: TERMINAL_TAB.id })
    const runtime = getTerminalRuntime('rt-1', 'idle')
    act(() => updateTerminalRuntime(runtime, { title: 'repo — zsh', shellInfo: { cwd: '/repo/packages', shell: '/bin/zsh' } }))
    expect(screen.getByRole('tab', { name: 'repo — zsh' })).toHaveAttribute('title', '/repo/packages · /bin/zsh')
    expect(TERMINAL_TAB).not.toHaveProperty('title')
    act(() => updateTerminalRuntime(runtime, { title: '' }))
    expect(screen.getByRole('tab')).not.toHaveTextContent('repo — zsh')
    unmount()
    destroyTerminalRuntime('rt-1')
  })

  it('offers terminal actions from the visible menu and disables restart while starting', async () => {
    const { getTerminalRuntime, updateTerminalRuntime, destroyTerminalRuntime } = await import('@/lib/terminalRuntime')
    const { t } = await import('@/i18n')
    const runtime = getTerminalRuntime('rt-1', 'idle')
    const clear = vi.fn()
    const restart = vi.fn()
    const focus = vi.fn()
    const dispose = vi.fn()
    updateTerminalRuntime(runtime, { terminal: { clear, dispose, focus } as unknown as NonNullable<typeof runtime.terminal>, restart, status: 'running' })
    const { unmount } = renderStrip({ tabs: [TERMINAL_TAB], activeTabId: TERMINAL_TAB.id })
    fireEvent.click(screen.getByRole('button', { name: t('workspace.tabMenu') }))
    fireEvent.click(screen.getByRole('menuitem', { name: t('settings.terminal.clear') }))
    expect(clear).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenCalledOnce()
    fireEvent.keyDown(screen.getByRole('tab'), { key: 'F10', shiftKey: true })
    fireEvent.click(screen.getByRole('menuitem', { name: t('settings.terminal.restart') }))
    expect(restart).toHaveBeenCalledOnce()
    act(() => updateTerminalRuntime(runtime, { status: 'starting' }))
    fireEvent.click(screen.getByRole('button', { name: t('workspace.tabMenu') }))
    expect(screen.getByRole('menuitem', { name: t('settings.terminal.restart') })).toBeDisabled()
    unmount()
    destroyTerminalRuntime('rt-1')
  })
})
