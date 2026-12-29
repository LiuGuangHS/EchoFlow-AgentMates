import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Button } from '@/components/ui/Button'
import { TOUCH_H5_ATTRIBUTE } from '@/lib/touchH5'
import { OpenWithMenu } from './OpenWithMenu'
import type { OpenWithItem } from '../../lib/openWithItems'

const anchor = { top: 100, bottom: 110, left: 20, right: 120 }
const originalViewport = { width: window.innerWidth, height: window.innerHeight }

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute(TOUCH_H5_ATTRIBUTE)
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  Object.defineProperty(window, 'innerWidth', { value: originalViewport.width, configurable: true })
  Object.defineProperty(window, 'innerHeight', { value: originalViewport.height, configurable: true })
  vi.restoreAllMocks()
})

function makeItems(onSelect1 = vi.fn(), onSelect2 = vi.fn(), onSelect3 = vi.fn()): OpenWithItem[] {
  return [
    { id: 'in-app', label: 'In-app browser', icon: 'in-app-browser', onSelect: onSelect1 },
    { id: 'system', label: 'System browser', icon: 'system', onSelect: onSelect2 },
    { id: 'preview', label: 'Workspace preview', icon: 'preview', onSelect: onSelect3 },
  ]
}

describe('OpenWithMenu', () => {
  it('renders all item labels', () => {
    const onClose = vi.fn()
    render(<OpenWithMenu items={makeItems()} anchor={anchor} onClose={onClose} />)
    expect(screen.getByText('In-app browser')).toBeInTheDocument()
    expect(screen.getByText('System browser')).toBeInTheDocument()
    expect(screen.getByText('Workspace preview')).toBeInTheDocument()
  })

  it('renders a menu role', () => {
    const onClose = vi.fn()
    render(<OpenWithMenu items={makeItems()} anchor={anchor} onClose={onClose} />)
    expect(screen.getByRole('menu')).toBeInTheDocument()
  })

  it('renders menuitems for each item', () => {
    const onClose = vi.fn()
    render(<OpenWithMenu items={makeItems()} anchor={anchor} onClose={onClose} />)
    const menuItems = screen.getAllByRole('menuitem')
    expect(menuItems).toHaveLength(3)
    for (const item of menuItems) expect(item).toHaveClass('min-h-8')
  })

  it.each(['phone-workspace', 'touch-h5'])('keeps each %s action at least 44px and scrollable inside the menu', mode => {
    if (mode === 'phone-workspace') vi.stubEnv('MODE', mode)
    else document.documentElement.setAttribute(TOUCH_H5_ATTRIBUTE, 'true')
    const onClose = vi.fn()
    const copy = vi.fn()
    const label = 'Copy file content '.repeat(8).trim()
    render(<Button>Open</Button>)
    const trigger = screen.getByRole('button', { name: 'Open' })
    const view = render(<OpenWithMenu items={[
      { id: 'preview', label: 'Preview', icon: 'preview', onSelect: vi.fn() },
      { id: 'copy-path', label: 'Copy path', icon: 'copy', separatorBefore: true, onSelect: vi.fn() },
      { id: 'copy-content', label, icon: 'copy', onSelect: copy },
    ]} anchor={anchor} triggerEl={trigger} onClose={onClose} />)
    const menu = screen.getByRole('menu')
    const items = screen.getAllByRole('menuitem')
    expect(items).toHaveLength(3)
    for (const item of items) expect(item).toHaveClass('min-h-11', 'w-full')
    expect(menu).toHaveClass('w-max', 'overflow-x-hidden', 'overflow-y-auto', 'overscroll-contain')
    expect(screen.getByText(label)).toHaveClass('min-w-0', '[overflow-wrap:anywhere]')
    expect(items[0]).toHaveFocus()
    fireEvent.keyDown(items[0]!, { key: 'End' })
    const last = screen.getByRole('menuitem', { name: label })
    expect(last).toHaveFocus()
    fireEvent.pointerDown(trigger)
    fireEvent.pointerDown(last)
    fireEvent.scroll(menu)
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(last)
    expect(copy).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
    view.unmount()
    expect(trigger).toHaveFocus()
  })

  it('dismisses on an outside touch without waiting for a synthetic mouse event', () => {
    document.documentElement.setAttribute(TOUCH_H5_ATTRIBUTE, 'true')
    const onClose = vi.fn()
    render(<OpenWithMenu items={makeItems()} anchor={anchor} onClose={onClose} />)
    fireEvent.pointerDown(document.body, { pointerType: 'touch' })
    expect(onClose).toHaveBeenCalledOnce()
    fireEvent.mouseDown(document.body)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it.each([-400, 900])('bounds an offscreen anchor at %i in a narrow phone viewport', y => {
    vi.stubEnv('MODE', 'phone-workspace')
    vi.stubGlobal('innerWidth', 208)
    vi.stubGlobal('innerHeight', 300)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 192, 152))
    render(<OpenWithMenu items={makeItems()} anchor={{ top: y, bottom: y + 10, left: y, right: y + 30 }} onClose={vi.fn()} />)
    const menu = screen.getByRole('menu')
    expect(menu.style.left).toBe('8px')
    const top = Number.parseFloat(menu.style.top)
    expect(top).toBeGreaterThanOrEqual(8)
    expect(top + 152).toBeLessThanOrEqual(292)
    expect(Number.parseFloat(menu.style.maxHeight)).toBeGreaterThanOrEqual(152)
  })

  it('keeps the menu in the panned visual viewport when the keyboard changes its size', () => {
    document.documentElement.setAttribute(TOUCH_H5_ATTRIBUTE, 'true')
    const viewport = Object.assign(new EventTarget(), { width: 206, height: 200, offsetTop: 40, offsetLeft: 20 })
    vi.stubGlobal('visualViewport', viewport)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 190, 152))
    const onClose = vi.fn()
    const view = render(<OpenWithMenu items={makeItems()} anchor={{ top: 400, bottom: 430, left: 350, right: 410 }} onClose={onClose} />)
    const menu = screen.getByRole('menu')
    expect(menu.style.left).toBe('28px')
    expect(menu.style.maxWidth).toBe('190px')
    expect(Number.parseFloat(menu.style.minWidth)).toBeLessThanOrEqual(190)
    expect(Number.parseFloat(menu.style.top)).toBeGreaterThanOrEqual(48)
    expect(Number.parseFloat(menu.style.top) + 152).toBeLessThanOrEqual(232)
    viewport.height = 120
    viewport.offsetTop = 110
    viewport.dispatchEvent(new Event('resize'))
    expect(menu.style.top).toBe('118px')
    expect(menu.style.maxHeight).toBe('104px')
    viewport.width = 196
    viewport.offsetLeft = 50
    viewport.dispatchEvent(new Event('scroll'))
    expect(menu.style.maxWidth).toBe('180px')
    expect(menu.style.left).toBe('58px')
    expect(onClose).not.toHaveBeenCalled()
    view.unmount()
    viewport.offsetLeft = 70
    viewport.dispatchEvent(new Event('scroll'))
    expect(menu.style.left).toBe('58px')
  })

  it('navigates the measured menu and dismisses once before restoring the opener', () => {
    render(<button>Open</button>)
    const trigger = screen.getByRole('button')
    const onClose = vi.fn()
    const view = render(<OpenWithMenu items={makeItems()} anchor={anchor} triggerEl={trigger} onClose={onClose} />)
    const first = screen.getByRole('menuitem', { name: 'In-app browser' })
    const last = screen.getByRole('menuitem', { name: 'Workspace preview' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: 'End' })
    expect(last).toHaveFocus()
    fireEvent.keyDown(last, { key: 'ArrowDown' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(trigger).toHaveFocus()
  })

  it('clicking an item calls its onSelect and onClose', () => {
    const onClose = vi.fn()
    const onSelect1 = vi.fn()
    render(<OpenWithMenu items={makeItems(onSelect1)} anchor={anchor} onClose={onClose} />)
    fireEvent.click(screen.getByText('In-app browser'))
    expect(onSelect1).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('clicking the second item calls its onSelect and onClose', () => {
    const onClose = vi.fn()
    const onSelect2 = vi.fn()
    render(<OpenWithMenu items={makeItems(vi.fn(), onSelect2)} anchor={anchor} onClose={onClose} />)
    fireEvent.click(screen.getByText('System browser'))
    expect(onSelect2).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('pressing Escape calls onClose', () => {
    const onClose = vi.fn()
    render(<OpenWithMenu items={makeItems()} anchor={anchor} onClose={onClose} />)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('mousedown outside the menu calls onClose', () => {
    vi.stubGlobal('innerWidth', 320)
    const onClose = vi.fn()
    render(<OpenWithMenu items={makeItems()} anchor={anchor} onClose={onClose} />)
    expect(screen.getAllByRole('menuitem')[0]).toHaveClass('min-h-8')
    expect(screen.getByText('In-app browser')).toHaveClass('truncate')
    fireEvent.pointerDown(document.body, { pointerType: 'mouse' })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.mouseDown(document.body)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('scrolling the viewport calls onClose', () => {
    const onClose = vi.fn()
    render(<OpenWithMenu items={makeItems()} anchor={anchor} onClose={onClose} />)
    fireEvent.scroll(window)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('scrolling the menu itself does not call onClose', () => {
    // The menu carries its own scrollbar once the list outgrows the window, and
    // the dismiss listener runs on capture — so without an origin check, reaching
    // for that scrollbar closes the menu.
    const onClose = vi.fn()
    render(<OpenWithMenu items={makeItems()} anchor={anchor} onClose={onClose} />)

    fireEvent.scroll(screen.getByRole('menu'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('caps its height at the viewport so a long list scrolls instead of running off screen', () => {
    Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      height: 1400, width: 260, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect)

    render(<OpenWithMenu items={makeItems()} anchor={anchor} onClose={vi.fn()} />)

    const menu = screen.getByRole('menu')
    const maxHeight = Number.parseFloat(menu.style.maxHeight)
    expect(maxHeight).toBeGreaterThan(0)
    expect(maxHeight).toBeLessThanOrEqual(600)
    expect(menu).toHaveClass('overflow-y-auto')
  })

  it('aligns its right edge with the anchor to avoid a right-side native preview', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      height: 160, width: 300, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect)
    const rightEdge = 900

    render(<OpenWithMenu items={makeItems()} anchor={{ top: 100, bottom: 110, left: 700, right: rightEdge }} onClose={vi.fn()} />)

    const menu = screen.getByRole('menu')
    expect(menu.style.left).toBe('600px')
    expect(Number.parseFloat(menu.style.left) + 300).toBe(rightEdge)
    expect(menu.className).toContain('max-w-[min(300px,calc(100vw-16px))]')
  })

  it('keeps a left-shifted menu inside the compact chat column', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      height: 160, width: 300, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect)

    render(<OpenWithMenu items={makeItems()} anchor={{ top: 100, bottom: 110, left: 40, right: 100 }} onClose={vi.fn()} />)

    const menuLeft = Number.parseFloat(screen.getByRole('menu').style.left)
    expect(menuLeft).toBe(8)
    expect(menuLeft + 300).toBeLessThan(320)
  })

  describe('triggerEl exclusion (re-click-trigger toggle support)', () => {
    it('does NOT call onClose when mousedown lands inside triggerEl', () => {
      // Set up a trigger element + a child within it in the document.
      const trigger = document.createElement('button')
      const triggerChild = document.createElement('span')
      trigger.appendChild(triggerChild)
      document.body.appendChild(trigger)
      const onClose = vi.fn()
      render(<OpenWithMenu items={makeItems()} anchor={anchor} onClose={onClose} triggerEl={trigger} />)

      // mousedown on the trigger itself
      fireEvent.mouseDown(trigger)
      expect(onClose).not.toHaveBeenCalled()

      // mousedown on a descendant of the trigger
      fireEvent.mouseDown(triggerChild)
      expect(onClose).not.toHaveBeenCalled()

      document.body.removeChild(trigger)
    })

    it('STILL calls onClose for true outside clicks (not menu, not trigger)', () => {
      const trigger = document.createElement('button')
      document.body.appendChild(trigger)
      const outside = document.createElement('div')
      document.body.appendChild(outside)
      const onClose = vi.fn()
      render(<OpenWithMenu items={makeItems()} anchor={anchor} onClose={onClose} triggerEl={trigger} />)

      fireEvent.mouseDown(outside)
      expect(onClose).toHaveBeenCalledTimes(1)

      document.body.removeChild(trigger)
      document.body.removeChild(outside)
    })

    it('Escape still closes when triggerEl is provided', () => {
      const trigger = document.createElement('button')
      document.body.appendChild(trigger)
      const onClose = vi.fn()
      render(<OpenWithMenu items={makeItems()} anchor={anchor} onClose={onClose} triggerEl={trigger} />)
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(onClose).toHaveBeenCalledTimes(1)
      document.body.removeChild(trigger)
    })

    it('item click still closes the menu when triggerEl is provided', () => {
      const trigger = document.createElement('button')
      document.body.appendChild(trigger)
      const onClose = vi.fn()
      const onSelect1 = vi.fn()
      render(<OpenWithMenu items={makeItems(onSelect1)} anchor={anchor} onClose={onClose} triggerEl={trigger} />)
      fireEvent.click(screen.getByText('In-app browser'))
      expect(onSelect1).toHaveBeenCalledTimes(1)
      expect(onClose).toHaveBeenCalledTimes(1)
      document.body.removeChild(trigger)
    })
  })

  it('flips above the anchor when it would overflow the viewport bottom', () => {
    // The trigger often sits right above the composer; the menu must not render off-screen below it.
    Object.defineProperty(window, 'innerHeight', { value: 300, configurable: true })
    Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      height: 200, width: 220, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect)
    // anchor near the bottom: top:260/bottom:270. Down would be 276, 276+200=476 > 300-8 ⇒ flip up.
    render(<OpenWithMenu items={makeItems()} anchor={{ top: 260, bottom: 270, left: 20, right: 120 }} onClose={vi.fn()} />)
    // flipped top = anchor.top - height - 6 = 260 - 200 - 6 = 54
    expect(screen.getByRole('menu').style.top).toBe('54px')
  })
})
