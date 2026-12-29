import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { t } from '@/i18n'
import { TraceSplitLayout } from './TraceSplitLayout'

const key = 'trace.treeWidth'

describe('trace split layout', () => {
  beforeEach(() => {
    // jsdom does not lay out the two 500px panels and their 1px divider.
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.getAttribute('role') === 'separator' ? 1 : 500
    })
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
      if (!this.previousElementSibling) return 0
      return this.getAttribute('role') === 'separator' ? 500 : 501
    })
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1001)
    window.localStorage.setItem(key, '431')
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    window.localStorage.removeItem(key)
  })

  it('gives the timeline a named keyboard divider and saves the new width on each key', () => {
    render(<TraceSplitLayout tree="timeline" detail="details" />)
    const divider = screen.getByRole('separator', { name: t('trace.tree.aria') })
    expect(divider).toHaveAttribute('tabindex', '0')
    expect(divider).toHaveAttribute('aria-valuetext', '431 px')
    expect(document.getElementById(divider.getAttribute('aria-controls')!)).toHaveTextContent('timeline')
    act(() => divider.focus())
    fireEvent.keyDown(divider, { key: 'Home' })
    expect(window.localStorage.getItem(key)).toBe('280')
    fireEvent.keyDown(divider, { key: 'ArrowRight' })
    expect(Number(window.localStorage.getItem(key))).toBeGreaterThan(280)
    fireEvent.keyDown(divider, { key: 'End' })
    expect(window.localStorage.getItem(key)).toBe('560')
    fireEvent.doubleClick(divider)
    expect(window.localStorage.getItem(key)).toBe('400')
    expect(divider).toHaveFocus()
  })

  it('leaves the document styles alone when closing during a drag', () => {
    const { unmount } = render(<TraceSplitLayout tree="timeline" detail="details" />)
    const styles = document.body.style.cssText
    try {
      document.body.style.cursor = 'text'
      document.body.style.userSelect = 'text'
      fireEvent.mouseDown(screen.getByRole('separator'), { clientX: 431, button: 0 })
      unmount()
      fireEvent.mouseMove(window, { clientX: 550 })
      fireEvent.mouseUp(window)
      expect(document.body.style.cursor).toBe('text')
      expect(document.body.style.userSelect).toBe('text')
      expect(window.localStorage.getItem(key)).toBe('431')
    } finally {
      document.body.style.cssText = styles
    }
  })

  it('keeps a loading placeholder inert and ignores reset while loading', () => {
    render(<TraceSplitLayout loading tree="timeline" detail="details" />)
    expect(screen.getByTestId('trace-skeleton')).toHaveAttribute('inert')
    expect(screen.queryByRole('separator')).toBeNull()
    fireEvent.doubleClick(screen.getByTestId('trace-split-divider'))
    expect(window.localStorage.getItem(key)).toBe('431')
  })
})
