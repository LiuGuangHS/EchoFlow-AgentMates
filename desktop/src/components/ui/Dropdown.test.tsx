import { createRef } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { describe, expect, it, vi } from 'vitest'

import { Button } from './Button'
import { Dropdown } from './Dropdown'
import { Modal } from './Modal'

const ITEMS = [
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'opus', label: 'Opus' },
  { value: 'haiku', label: 'Haiku', disabled: true },
]

function open() {
  fireEvent.click(screen.getByRole('button', { name: 'Model' }))
}

describe('Dropdown', () => {
  it('portals outside the scrolling form but stays inside the accessible modal surface', () => {
    render(
      <Modal open title="Settings" onClose={() => {}}>
        <form aria-label="Project" className="overflow-hidden">
          <Dropdown label="Model" items={ITEMS} value="sonnet" onChange={() => {}} trigger={<Button>Model</Button>} />
        </form>
      </Modal>,
    )
    open()
    const list = screen.getByRole('listbox', { name: 'Model' })
    expect(screen.getByRole('form')).not.toContainElement(list)
    expect(screen.getByRole('dialog')).toContainElement(list)
    expect(list).toHaveFocus()
  })

  it('escapes clipping by default and sizes a full-width menu to its trigger, not the viewport', () => {
    const { container } = render(
      <div className="overflow-hidden">
        <Dropdown label="Model" items={ITEMS} value="sonnet" width="100%" onChange={() => {}} trigger={<Button>Model</Button>} />
      </div>,
    )
    const trigger = screen.getByRole('button')
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 30, 218, 32))
    open()
    const menu = screen.getByRole('listbox', { name: 'Model' })
    expect(container).not.toContainElement(menu)
    expect(menu).toHaveStyle({ width: '218px', position: 'fixed', left: '100px' })
    expect(menu).toHaveFocus()
  })

  it('fits a top-aligned inline list to its scroller and keeps keyboard focus as it flips', () => {
    const change = vi.fn()
    render(
      <div data-testid="scroller" style={{ overflowY: 'auto' }}>
        <Dropdown
          portal={false} placement="top" width="100%" maxHeight={200}
          items={ITEMS} value="sonnet" onChange={change} trigger={<Button>Model</Button>}
        />
      </div>,
    )
    const panel = screen.getByTestId('scroller')
    const trigger = screen.getByRole('button', { name: 'Model' })
    const anchor = trigger.parentElement!
    panel.getBoundingClientRect = () => new DOMRect(0, 100, 480, 220)
    anchor.getBoundingClientRect = () => new DOMRect(240, 120, 160, 32)
    const offset = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function (this: HTMLElement) {
      return this.parentElement === anchor ? anchor : null
    })
    try {
      open()
      const list = screen.getByRole('listbox')
      expect(panel).toContainElement(list)
      expect(list).toHaveClass('top-full', 'overflow-y-auto')
      expect(list).toHaveStyle({ width: '100%', maxHeight: '152px' })
      fireEvent.keyDown(list, { key: 'o' })

      panel.getBoundingClientRect = () => new DOMRect(0, 100, 480, 620)
      anchor.getBoundingClientRect = () => new DOMRect(240, 340, 160, 32)
      fireEvent.scroll(panel)
      expect(list).toHaveClass('bottom-full')
      expect(list).toHaveStyle({ maxHeight: '200px' })
      expect(list).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'Opus' }).id)
      fireEvent.keyDown(list, { key: 'Escape', isComposing: true })
      expect(list).toHaveFocus()
      fireEvent.keyDown(list, { key: 'Escape' })
      expect(trigger).toHaveFocus()
      expect(screen.queryByRole('listbox')).toBeNull()
      expect(change).not.toHaveBeenCalled()
    } finally {
      offset.mockRestore()
    }
  })

  it('does not let rows scrolling under a still pointer change the keyboard target', () => {
    const change = vi.fn()
    render(<Dropdown items={ITEMS} value="sonnet" onChange={change} trigger={<Button>Model</Button>} />)
    open()
    const list = screen.getByRole('listbox')
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.mouseEnter(screen.getByRole('option', { name: 'Sonnet' }))
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(change).toHaveBeenCalledExactlyOnceWith('opus')
  })

  it('supports type-ahead on the open list without committing or moving to a disabled match', () => {
    const change = vi.fn()
    const items = [...ITEMS, { value: 'other', label: 'Other' }]
    render(<Dropdown items={items} value="sonnet" onChange={change} trigger={<Button>Model</Button>} />)
    open()
    const list = screen.getByRole('listbox')
    fireEvent.keyDown(list, { key: 'h' })
    expect(list).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'Sonnet' }).id)
    fireEvent.keyDown(list, { key: 'O' })
    expect(list).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'Opus' }).id)
    fireEvent.keyDown(list, { key: 't' })
    expect(list).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'Other' }).id)
    expect(change).not.toHaveBeenCalled()
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(change).toHaveBeenCalledExactlyOnceWith('other')
  })

  describe('live options', () => {
    const next = { value: 'next', label: 'Next' }
    const items = [ITEMS[0]!, ITEMS[1]!, next]

    function setup(portal = false) {
      const change = vi.fn()
      const view = (options: typeof ITEMS) => (
        <Dropdown items={options} value="sonnet" onChange={change} portal={portal} trigger={<Button>Model</Button>} />
      )
      const { rerender } = render(view(items))
      open()
      const list = screen.getByRole('listbox')
      const key = (key: string) => fireEvent.keyDown(list, { key })
      key('ArrowDown')
      expect(list).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'Opus' }).id)
      return { change, list, key, update: (options: typeof ITEMS) => rerender(view(options)) }
    }

    it.each([false, true])('follows the highlighted value across reordering and relabeling (portal=%s)', portal => {
      const { change, list, key, update } = setup(portal)
      update([items[0]!, next, { value: 'opus', label: 'Updated' }])
      expect(list).toHaveFocus()
      expect(list).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'Updated' }).id)
      expect(screen.getByRole('option', { name: 'Sonnet' })).toHaveAttribute('aria-selected', 'true')
      key('Enter')
      expect(change).toHaveBeenCalledExactlyOnceWith('opus')
    })

    it.each(['withdrawal', 'disabled option', 'empty list'])('requires fresh navigation after %s, even if the value returns', reason => {
      const { change, list, key, update } = setup()
      if (reason === 'withdrawal') update([items[0]!, next])
      if (reason === 'disabled option') update([items[0]!, { ...items[1]!, disabled: true }, next])
      if (reason === 'empty list') update([])
      key('Enter')
      expect(change).not.toHaveBeenCalled()
      expect(list).not.toHaveAttribute('aria-activedescendant')
      update(items)
      key(' ')
      expect(change).not.toHaveBeenCalled()
      expect(list).toHaveFocus()
      key('ArrowUp')
      key('Enter')
      expect(change).toHaveBeenCalledExactlyOnceWith('next')
    })

    it.each(['mouse', 'touch'])('accepts a new primary %s press after withdrawal, committing only on click', pointerType => {
      const { change, list, update } = setup(true)
      update([items[0]!, next])
      const option = screen.getByRole('option', { name: 'Next' })
      const press = (button: number, isPrimary: boolean) => fireEvent(option, Object.assign(
        new MouseEvent('pointerdown', { bubbles: true, button }), { pointerType, isPrimary },
      ))
      press(2, true)
      press(0, false)
      expect(list).not.toHaveAttribute('aria-activedescendant')
      press(0, true)
      expect(list).toHaveAttribute('aria-activedescendant', option.id)
      expect(change).not.toHaveBeenCalled()
      fireEvent.click(option)
      expect(change).toHaveBeenCalledExactlyOnceWith('next')
    })
  })

  it.each(['disabled', 'loading', 'aria-disabled'])('retires an open portal when its trigger becomes %s', state => {
    const change = vi.fn()
    const view = (blocked: boolean) => (
      <Dropdown portal items={ITEMS} value="sonnet" onChange={change} trigger={
        <Button disabled={blocked && state === 'disabled'} loading={blocked && state === 'loading'}
          aria-disabled={blocked && state === 'aria-disabled'}>Model</Button>
      } />
    )
    const { rerender } = render(view(false))
    open()
    const trigger = screen.getByRole('button', { name: 'Model' })
    const list = screen.getByRole('listbox')
    const option = screen.getByRole('option', { name: 'Opus' })
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    rerender(view(true))
    if (state !== 'aria-disabled') expect(trigger).toBeDisabled()
    fireEvent.keyDown(list, { key: 'Enter' })
    fireEvent.click(option)
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(change).not.toHaveBeenCalled()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('listbox')).toBeNull()
    rerender(view(false))
    expect(screen.queryByRole('listbox')).toBeNull()
    open()
    fireEvent.click(screen.getByRole('option', { name: 'Opus' }))
    expect(change).toHaveBeenCalledExactlyOnceWith('opus')
  })

  it('retires the list when a fieldset disables the same trigger', () => {
    const change = vi.fn()
    const trigger = <Button>Model</Button>
    const view = (disabled: boolean) => (
      <fieldset disabled={disabled}>
        <Dropdown portal items={ITEMS} value="sonnet" onChange={change} trigger={trigger} />
      </fieldset>
    )
    const { rerender } = render(view(false))
    open()
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'ArrowDown' })
    rerender(view(true))
    expect(screen.queryByRole('listbox')).toBeNull()
    rerender(view(false))
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(change).not.toHaveBeenCalled()
  })

  it.each(['Enter', 'click'])('checks the actual trigger at confirmation time for %s', action => {
    const change = vi.fn()
    render(<Dropdown items={ITEMS} value="sonnet" onChange={change} trigger={<Button>Model</Button>} />)
    open()
    const list = screen.getByRole('listbox')
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    screen.getByRole('button', { name: 'Model' }).setAttribute('disabled', '')
    if (action === 'click') fireEvent.click(screen.getByRole('option', { name: 'Opus' }))
    else fireEvent.keyDown(list, { key: action })
    expect(change).not.toHaveBeenCalled()
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it.each([{ isComposing: true }, { keyCode: 229 }])('leaves the trigger, list and dialog alone during IME input (%o)', ime => {
    const change = vi.fn()
    const dismiss = vi.fn()
    render(<Modal open title="Settings" onClose={dismiss}>
      <Dropdown portal items={ITEMS} value="sonnet" onChange={change} trigger={<Button>Model</Button>} />
    </Modal>)
    const trigger = screen.getByRole('button', { name: 'Model' })
    fireEvent.keyDown(trigger, { key: 'Enter', ...ime })
    expect(screen.queryByRole('listbox')).toBeNull()
    open()
    const list = screen.getByRole('listbox')
    for (const key of ['ArrowDown', 'Enter', ' ', 'Escape']) {
      expect(fireEvent.keyDown(list, { key, ...ime })).toBe(true)
    }
    expect(list).toHaveFocus()
    expect(list).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: 'Sonnet' }).id)
    expect(change).not.toHaveBeenCalled()
    expect(dismiss).not.toHaveBeenCalled()
    fireEvent.keyDown(list, { key: 'Escape' })
    expect(trigger).toHaveFocus()
    expect(dismiss).not.toHaveBeenCalled()
  })

  it.each([false, true])('keeps closed typing inert and dismisses an inline list on Tab (shift=%s)', shiftKey => {
    const change = vi.fn()
    render(<Dropdown items={ITEMS} value="sonnet" onChange={change} trigger={<Button>Model</Button>} />)
    const trigger = screen.getByRole('button', { name: 'Model' })
    fireEvent.keyDown(trigger, { key: 'o' })
    expect(screen.queryByRole('listbox')).toBeNull()
    open()
    const list = screen.getByRole('listbox')
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    expect(fireEvent.keyDown(list, { key: 'Tab', shiftKey })).toBe(true)
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(change).not.toHaveBeenCalled()
  })

  it('shares the component trigger with its owner and composes its keyboard and click handlers', () => {
    const ref = createRef<HTMLButtonElement>()
    const onKeyDown = vi.fn()
    const onClick = vi.fn()
    const { unmount } = render(
      <Dropdown
        items={ITEMS}
        value="sonnet"
        onChange={vi.fn()}
        label="Model"
        trigger={<Button ref={ref} onKeyDown={onKeyDown} onClick={onClick}>Model</Button>}
      />,
    )
    const trigger = screen.getByRole('button', { name: 'Model' })
    expect(ref.current).toBe(trigger)
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(onKeyDown).toHaveBeenCalledOnce()
    expect(screen.getByRole('listbox')).toHaveFocus()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(ref.current).toHaveFocus()
    fireEvent.click(trigger)
    expect(onClick).toHaveBeenCalledOnce()
    expect(screen.getByRole('listbox')).toHaveFocus()
    unmount()
    expect(ref.current).toBeNull()
  })

  it('keeps a text trigger keyboard-accessible and returns focus after selecting', () => {
    const change = vi.fn()
    render(<Dropdown items={ITEMS} value="sonnet" onChange={change} label="Model" trigger="Sonnet" />)
    const trigger = screen.getByRole('button', { name: 'Model' })
    expect(trigger).toHaveAttribute('tabindex', '0')
    fireEvent.keyDown(trigger, { key: 'Enter' })
    fireEvent.click(screen.getByRole('option', { name: 'Opus' }))
    expect(change).toHaveBeenCalledExactlyOnceWith('opus')
    expect(trigger).toHaveFocus()
  })

  it('moves keyboard focus into a portal only after it can receive the next key', () => {
    const focus = HTMLElement.prototype.focus
    const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options) {
      // Chromium ignores focus on the hidden measurement frame. jsdom accepts it.
      if (this.style.visibility !== 'hidden') focus.call(this, options)
    })
    try {
      const change = vi.fn()
      render(<Dropdown portal items={ITEMS} value="sonnet" onChange={change} trigger={<Button>Model</Button>} />)
      const trigger = screen.getByRole('button', { name: 'Model' })
      trigger.focus()
      fireEvent.keyDown(trigger, { key: 'Enter' })
      expect(screen.getByRole('listbox')).toHaveFocus()
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
      fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
      expect(change).toHaveBeenCalledExactlyOnceWith('opus')
      expect(trigger).toHaveFocus()
    } finally {
      spy.mockRestore()
    }
  })

  it('puts the expanded state on the caller\'s own trigger', () => {
    // The state goes onto the caller's button rather than a wrapper. Wrapping
    // it in a `role="combobox" tabIndex=0` div would nest one interactive
    // control inside another: two tab stops for one control.
    render(<Dropdown items={ITEMS} value="sonnet" onChange={() => {}} trigger={<button type="button">Model</button>} label="Model" />)
    const trigger = screen.getByRole('button', { name: 'Model' })

    expect(trigger.tagName).toBe('BUTTON')
    expect(trigger).toHaveAttribute('aria-haspopup', 'listbox')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(trigger).toHaveAttribute('aria-controls', screen.getByRole('listbox').id)
  })

  it('adds no second tab stop around the trigger', () => {
    const { container } = render(
      <Dropdown items={ITEMS} value="sonnet" onChange={() => {}} trigger={<button type="button">Model</button>} label="Model" />,
    )
    expect(container.querySelectorAll('[tabindex="0"]')).toHaveLength(0)
  })

  it('renders a listbox with selectable options', () => {
    render(<Dropdown items={ITEMS} value="opus" onChange={() => {}} trigger={<button type="button">Model</button>} label="Model" />)
    open()

    expect(screen.getByRole('listbox')).toBeInTheDocument()
    expect(screen.getAllByRole('option')).toHaveLength(3)
    expect(screen.getByRole('option', { name: /Opus/ })).toHaveAttribute('aria-selected', 'true')
  })

  it('opens from the keyboard', () => {
    render(<Dropdown items={ITEMS} value="sonnet" onChange={() => {}} trigger={<button type="button">Model</button>} label="Model" />)

    fireEvent.keyDown(screen.getByRole('button', { name: 'Model' }), { key: 'Enter' })
    expect(screen.getByRole('listbox')).toBeInTheDocument()
  })

  it('moves focus into the list so arrow keys reach it', () => {
    render(<Dropdown items={ITEMS} value="sonnet" onChange={() => {}} trigger={<button type="button">Model</button>} label="Model" />)
    open()

    expect(document.activeElement).toBe(screen.getByRole('listbox'))
  })

  it('walks options with the arrow keys, skipping disabled ones', () => {
    render(<Dropdown items={ITEMS} value="sonnet" onChange={() => {}} trigger={<button type="button">Model</button>} label="Model" />)
    open()
    const list = screen.getByRole('listbox')

    // Starts on the selected option (index 0).
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    expect(list.getAttribute('aria-activedescendant')).toContain('-1')

    // Index 2 is disabled, so the next step wraps back to 0.
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    expect(list.getAttribute('aria-activedescendant')).toContain('-0')
  })

  it('picks the highlighted option with Enter', () => {
    const onChange = vi.fn()
    render(<Dropdown items={ITEMS} value="sonnet" onChange={onChange} trigger={<button type="button">Model</button>} label="Model" />)
    open()
    const list = screen.getByRole('listbox')

    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'Enter' })

    expect(onChange).toHaveBeenCalledWith('opus')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('jumps to the ends with Home and End', () => {
    render(<Dropdown items={ITEMS} value="sonnet" onChange={() => {}} trigger={<button type="button">Model</button>} label="Model" />)
    open()
    const list = screen.getByRole('listbox')

    fireEvent.keyDown(list, { key: 'End' })
    expect(list.getAttribute('aria-activedescendant')).toContain('-2')

    fireEvent.keyDown(list, { key: 'Home' })
    expect(list.getAttribute('aria-activedescendant')).toContain('-0')
  })

  it.each([['Home', 'Sonnet', 'sonnet'], ['End', 'Opus', 'opus']])(
    'skips disabled placeholders on %s when requested and waits for confirmation',
    (key, label, value) => {
      const change = vi.fn()
      const items = [{ value: '', label: 'Unassigned', disabled: true }, ...ITEMS]
      render(<Dropdown skipDisabledOnHomeEnd items={items} value="" onChange={change} trigger={<Button>Model</Button>} />)
      open()
      const list = screen.getByRole('listbox')
      fireEvent.keyDown(list, { key: 'Enter' })
      fireEvent.click(screen.getByRole('option', { name: 'Unassigned' }))
      fireEvent.keyDown(list, { key })
      expect(list).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: label }).id)
      expect(change).not.toHaveBeenCalled()
      fireEvent.keyDown(list, { key: 'Enter' })
      expect(change).toHaveBeenCalledExactlyOnceWith(value)
      expect(screen.getByRole('button', { name: 'Model' })).toHaveFocus()
    },
  )

  it('clears the keyboard target when every option becomes disabled until fresh navigation', () => {
    const change = vi.fn()
    const view = (disabled: boolean) => (
      <Dropdown
        skipDisabledOnHomeEnd value="" onChange={change} trigger={<Button>Model</Button>}
        items={[{ value: '', label: 'Unassigned', disabled: true }, { value: 'opus', label: 'Opus', disabled }]}
      />
    )
    const { rerender } = render(view(false))
    open()
    const list = screen.getByRole('listbox')
    fireEvent.keyDown(list, { key: 'End' })
    rerender(view(true))
    for (const key of ['Home', 'End']) {
      fireEvent.keyDown(list, { key })
      expect(list).not.toHaveAttribute('aria-activedescendant')
    }
    rerender(view(false))
    fireEvent.keyDown(list, { key: ' ' })
    expect(change).not.toHaveBeenCalled()
    fireEvent.keyDown(list, { key: 'Home' })
    fireEvent.keyDown(list, { key: ' ' })
    expect(change).toHaveBeenCalledExactlyOnceWith('opus')
  })

  it('ignores clicks on a disabled option', () => {
    const onChange = vi.fn()
    render(<Dropdown items={ITEMS} value="sonnet" onChange={onChange} trigger={<button type="button">Model</button>} label="Model" />)
    open()

    fireEvent.click(screen.getByRole('option', { name: /Haiku/ }))
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByRole('listbox')).toBeInTheDocument()
  })

  it('closes on Escape and returns focus to the trigger', () => {
    // Exactly one of the 28 hand-rolled dropdowns returned focus on close.
    render(<Dropdown items={ITEMS} value="sonnet" onChange={() => {}} trigger={<button type="button">Model</button>} label="Model" />)
    open()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Model' }))
  })

  it('dismisses the list before its parent dialog on successive Escape presses', () => {
    const close = vi.fn()
    render(
      <Modal open onClose={close} title="Settings">
        <Dropdown items={ITEMS} value="sonnet" onChange={vi.fn()} trigger={<Button>Model</Button>} />
      </Modal>,
    )
    open()
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    const trigger = screen.getByRole('button', { name: 'Model' })
    expect(trigger).toHaveFocus()
    expect(close).not.toHaveBeenCalled()
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(close).toHaveBeenCalledOnce()
  })

  it('closes on an outside press', () => {
    render(
      <div>
        <Dropdown items={ITEMS} value="sonnet" onChange={() => {}} trigger={<button type="button">Model</button>} label="Model" />
        <div data-testid="elsewhere">Elsewhere</div>
      </div>,
    )
    open()

    fireEvent.pointerDown(screen.getByTestId('elsewhere'))
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('returns focus to a component trigger too', () => {
    // Same gap as in Tooltip: with a non-forwarding component the trigger ref
    // is null and focus lands nowhere on close.
    render(<Dropdown items={ITEMS} value="sonnet" onChange={() => {}} trigger={<Button>Model</Button>} label="Model" />)

    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    fireEvent.keyDown(document, { key: 'Escape' })

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Model' }))
  })

  it('warns in development when a trigger swallows the cloned props', () => {
    // `market/FilterBar`'s chips broke exactly this way: a plain function
    // component as trigger, so the injected onClick landed nowhere and the
    // chips became inert. Nothing failed — it just stopped opening.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    function SwallowingTrigger() {
      return <button type="button">Inert</button>
    }

    render(
      <Dropdown items={ITEMS} value="sonnet" onChange={() => {}} trigger={<SwallowingTrigger />} label="Model" />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Inert' }))

    // The click cannot reach the component, so nothing opens...
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    warn.mockRestore()
  })

  it('does not warn for a trigger that forwards correctly', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    render(<Dropdown items={ITEMS} value="sonnet" onChange={() => {}} trigger={<Button>Model</Button>} label="Model" />)

    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('sits on the shared dropdown layer', () => {
    render(<Dropdown items={ITEMS} value="sonnet" onChange={() => {}} trigger={<button type="button">Model</button>} label="Model" />)
    open()

    expect(screen.getByRole('listbox').className).toContain('z-[var(--z-dropdown)]')
  })
})

it('portals a viewport-clamped menu while preserving selection and outside dismissal', () => {
  const originalWidth = window.innerWidth
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return (this.getAttribute('role') === 'listbox'
      ? { width: 300, height: 120, top: 0, bottom: 120, left: 0, right: 300 }
      : { width: 60, height: 28, top: 400, bottom: 428, left: 80, right: 140 }) as DOMRect
  })
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 })
  try {
    const change = vi.fn()
    const { container, unmount } = render(<Dropdown portal placement="top" align="right" width={300}
      items={ITEMS} value="sonnet" onChange={change} label="Model" trigger={<Button>Model</Button>} />)
    open()
    const menu = screen.getByRole('listbox')
    expect(container).not.toContainElement(menu)
    expect(menu).toHaveStyle({ position: 'fixed', left: '8px', visibility: 'visible' })
    fireEvent.pointerDown(screen.getByRole('option', { name: /Opus/ }))
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: /Opus/ }))
    expect(change).toHaveBeenCalledWith('opus')
    expect(screen.getByRole('button', { name: 'Model' })).toHaveFocus()
    open()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    open()
    fireEvent.scroll(screen.getByRole('listbox'))
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    fireEvent.scroll(window)
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    open()
    fireEvent(window, new Event('resize'))
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    unmount()
  } finally {
    rect.mockRestore()
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth })
  }
})

it.each([
  [false, 'listbox'], [true, 'listbox'], [false, 'button'], [true, 'button'],
] as const)('closes a portal on Tab (shift=%s, target=%s) without preventing native focus navigation', (shiftKey, target) => {
  render(<Dropdown portal items={ITEMS} value="sonnet" onChange={() => {}} label="Model" trigger={<Button>Model</Button>} />)
  open()
  const allowed = fireEvent.keyDown(screen.getByRole(target), { key: 'Tab', shiftKey })
  expect(allowed).toBe(true)
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Model' })).toHaveFocus()
 })
