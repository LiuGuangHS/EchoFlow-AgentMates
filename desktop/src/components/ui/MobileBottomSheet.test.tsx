import '@testing-library/jest-dom'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef, StrictMode, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MobileBottomSheet } from './MobileBottomSheet'
import { Dropdown } from './Dropdown'
import { TOUCH_H5_ATTRIBUTE } from '@/lib/touchH5'

function Harness({ children, field }: { children?: React.ReactNode; field?: React.ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      {field}
      <button type="button" onClick={() => setOpen(true)}>Open sheet</button>
      <MobileBottomSheet open={open} onClose={() => setOpen(false)} title="Settings" closeLabel="Close sheet">
        {children ?? <p>Sheet body</p>}
      </MobileBottomSheet>
    </>
  )
}

function openAndCloseFrom(element: HTMLElement) {
  element.focus()
  fireEvent.click(screen.getByRole('button', { name: 'Open sheet' }))
  expect(screen.getByRole('dialog', { name: 'Settings' })).toHaveFocus()
  fireEvent.click(screen.getByRole('button', { name: 'Close sheet' }))
}

const originalTouch = document.documentElement.getAttribute(TOUCH_H5_ATTRIBUTE)

afterEach(() => {
  if (originalTouch === null) document.documentElement.removeAttribute(TOUCH_H5_ATTRIBUTE)
  else document.documentElement.setAttribute(TOUCH_H5_ATTRIBUTE, originalTouch)
})

describe('MobileBottomSheet focus', () => {
  it('takes focus when it opens and hands it back to what opened it', () => {
    render(<Harness />)
    const opener = screen.getByRole('button', { name: 'Open sheet' })
    opener.focus()
    fireEvent.click(opener)

    // A modal dialog is where a keyboard or screen reader user has to land.
    expect(screen.getByRole('dialog', { name: 'Settings' })).toHaveFocus()

    fireEvent.click(screen.getByRole('button', { name: 'Close sheet' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })

  it('leaves focus on a child that already took it', () => {
    render(<Harness><input aria-label="Search" autoFocus /></Harness>)
    fireEvent.click(screen.getByRole('button', { name: 'Open sheet' }))

    expect(screen.getByRole('textbox', { name: 'Search' })).toHaveFocus()
  })

  describe('on a touch device', () => {
    it('does not hand focus back to a text field, which would raise the soft keyboard', () => {
      document.documentElement.setAttribute(TOUCH_H5_ATTRIBUTE, '')
      render(<Harness field={<input aria-label="Composer field" />} />)
      const field = screen.getByRole('textbox', { name: 'Composer field' })
      openAndCloseFrom(field)
      expect(field).not.toHaveFocus()
    })

    it('does not hand focus back to a rich-text editor either', () => {
      document.documentElement.setAttribute(TOUCH_H5_ATTRIBUTE, '')
      render(<Harness />)
      const editor = document.createElement('div')
      editor.setAttribute('contenteditable', 'true')
      editor.setAttribute('tabindex', '0')
      document.body.appendChild(editor)
      try {
        openAndCloseFrom(editor)
        expect(editor).not.toHaveFocus()
      } finally {
        editor.remove()
      }
    })

    it('still hands focus back to controls that raise no keyboard', () => {
      document.documentElement.setAttribute(TOUCH_H5_ATTRIBUTE, '')
      render(<Harness field={<><input type="checkbox" aria-label="Agree" /><select aria-label="Pick"><option>a</option></select></>} />)
      for (const control of [screen.getByRole('checkbox', { name: 'Agree' }), screen.getByRole('combobox', { name: 'Pick' })]) {
        openAndCloseFrom(control)
        expect(control).toHaveFocus()
      }
    })
  })

  describe('with a keyboard on a narrow desktop window', () => {
    it('hands focus back to the text field it came from', () => {
      render(<Harness field={<input aria-label="Composer field" />} />)
      const field = screen.getByRole('textbox', { name: 'Composer field' })
      openAndCloseFrom(field)
      expect(field).toHaveFocus()
    })
  })

  it('still closes on Escape', () => {
    const onClose = vi.fn()
    render(<MobileBottomSheet open onClose={onClose} title="Settings"><p>Body</p></MobileBottomSheet>)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('restores the opener even when a child autofocuses before effects run', async () => {
    const user = userEvent.setup()
    render(<StrictMode><Harness><input aria-label="Rename" autoFocus /></Harness></StrictMode>)
    const opener = screen.getByRole('button', { name: 'Open sheet' })
    await user.click(opener)
    expect(screen.getByRole('textbox')).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(opener).toHaveFocus()
  })

  it('cycles only the top sheet and dismisses the list, child, then parent in order', async () => {
    function Child() {
      const [open, setOpen] = useState(false)
      return <>
        <button type="button" onClick={() => setOpen(true)}>More</button>
        <MobileBottomSheet open={open} title="Options" onClose={() => setOpen(false)}
          headerExtra={<input aria-label="Filter" />}
          footer={<>
            <button type="button">Apply</button>
            <button type="button" disabled>Disabled</button>
            <div hidden><button type="button">Hidden</button></div>
            <button type="button" tabIndex={-1}>Skip</button>
          </>}>
          <Dropdown trigger={<button type="button">Choice</button>} portal
            items={[{ value: 'one', label: 'One' }]} value="one" onChange={vi.fn()} />
        </MobileBottomSheet>
      </>
    }
    const user = userEvent.setup()
    render(<StrictMode><Harness><Child /></Harness></StrictMode>)
    const opener = screen.getByRole('button', { name: 'Open sheet' })
    await user.click(opener)
    const more = screen.getByRole('button', { name: 'More' })
    await user.click(more)
    const panel = screen.getByRole('dialog', { name: 'Options' })
    const close = within(panel).getByRole('button', { name: 'Close' })
    const choice = screen.getByRole('button', { name: 'Choice' })
    expect(panel).toHaveFocus()
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'Apply' })).toHaveFocus()
    await user.tab()
    expect(close).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('textbox')).toHaveFocus()
    await user.tab()
    expect(choice).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('listbox')).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(choice).toHaveFocus()
    expect(screen.getAllByRole('dialog')).toHaveLength(2)
    await user.keyboard('{Escape}')
    expect(more).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(opener).toHaveFocus()
  })

  it('gives a controlled child the only Escape request even when it stays open', () => {
    const outer = vi.fn()
    const inner = vi.fn()
    render(<MobileBottomSheet open title="Outer" onClose={outer}>Draft</MobileBottomSheet>)
    render(<MobileBottomSheet open title="Inner" onClose={inner}>Pending</MobileBottomSheet>)
    const panel = screen.getByRole('dialog', { name: 'Inner' })
    expect(fireEvent.keyDown(panel, { key: 'Escape' })).toBe(false)
    expect(inner).toHaveBeenCalledTimes(1)
    expect(outer).not.toHaveBeenCalled()
    expect(panel).toHaveFocus()
  })

  it('respects consumed keys, IME signals and composition until end or blur', () => {
    const onClose = vi.fn()
    render(<MobileBottomSheet open title="Search" onClose={onClose}>
      <input onKeyDown={event => { if (event.altKey) event.preventDefault() }} />
    </MobileBottomSheet>)
    const input = screen.getByRole('textbox')
    input.focus()
    fireEvent.keyDown(input, { key: 'Escape', altKey: true })
    fireEvent.keyDown(input, { key: 'Tab', altKey: true })
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 })
    input.dataset.imeComposing = 'true'
    fireEvent.keyDown(input, { key: 'Escape' })
    delete input.dataset.imeComposing
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(fireEvent.keyDown(input, { key: 'Tab' })).toBe(true)
    expect(input).toHaveFocus()
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.compositionStart(input)
    const close = screen.getByRole('button')
    close.focus()
    fireEvent.keyDown(close, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('keeps a touch-safe parent focused if the child opened from its text field', () => {
    document.documentElement.setAttribute(TOUCH_H5_ATTRIBUTE, '')
    render(<MobileBottomSheet open title="Parent" onClose={vi.fn()}><textarea /></MobileBottomSheet>)
    const field = screen.getByRole('textbox')
    field.focus()
    const child = render(<MobileBottomSheet open title="Child" onClose={vi.fn()}>Child</MobileBottomSheet>)
    child.unmount()
    expect(field).not.toHaveFocus()
    expect(screen.getByRole('dialog', { name: 'Parent' })).toHaveFocus()
  })

  it('leaves composition behind when a field is replaced without firing blur', () => {
    const onClose = vi.fn()
    const view = (editing: boolean) => (
      <MobileBottomSheet open title="Options" onClose={onClose}>
        {editing && <input />}
      </MobileBottomSheet>
    )
    const { rerender } = render(view(true))
    const field = screen.getByRole('textbox')
    field.focus()
    fireEvent.compositionStart(field)
    rerender(view(false))
    const close = screen.getByRole('button')
    close.focus()
    fireEvent.keyDown(close, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps an initially open nested sheet above its owner', () => {
    const outer = vi.fn()
    const inner = vi.fn()
    render(
      <MobileBottomSheet open title="Outer" onClose={outer}>
        <MobileBottomSheet open title="Inner" onClose={inner}>Pending</MobileBottomSheet>
      </MobileBottomSheet>,
    )
    const panel = screen.getByRole('dialog', { name: 'Inner' })
    expect(panel).toHaveFocus()
    fireEvent.keyDown(panel, { key: 'Escape' })
    expect(inner).toHaveBeenCalledTimes(1)
    expect(outer).not.toHaveBeenCalled()
  })

  it('leaves focus with a newer sheet when its predecessor unmounts', () => {
    render(<button type="button">Origin</button>)
    screen.getByRole('button').focus()
    const first = render(<MobileBottomSheet open title="First" onClose={vi.fn()}>First</MobileBottomSheet>)
    render(<MobileBottomSheet open title="Second" onClose={vi.fn()}><input /></MobileBottomSheet>)
    const input = screen.getByRole('textbox')
    input.focus()
    first.unmount()
    expect(input).toHaveFocus()
  })

  it('keeps the custom panel contract and ignores a cancelled drag from inside', () => {
    const onClose = vi.fn()
    const ref = createRef<HTMLDivElement>()
    const view = render(<MobileBottomSheet open title={<strong>Actions</strong>} ariaLabel="Select"
      id="actions" role="region" panelRef={ref} tall closeLabel="Done" onClose={onClose}>
      <p>Options</p>
    </MobileBottomSheet>)
    const panel = screen.getByRole('region', { name: 'Select' })
    expect(ref.current).toBe(panel)
    expect(panel).toHaveAttribute('id', 'actions')
    expect(panel).not.toHaveAttribute('aria-modal')
    expect(panel).toHaveClass('max-h-[92dvh]')
    const scrim = panel.parentElement!
    fireEvent.pointerDown(panel)
    fireEvent.pointerCancel(panel)
    fireEvent.click(scrim, { detail: 1 })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.pointerDown(scrim)
    fireEvent.click(scrim, { detail: 1 })
    expect(onClose).toHaveBeenCalledTimes(1)
    const close = screen.getByRole('button', { name: 'Done' })
    expect(close).toHaveClass('h-11', 'w-11')
    close.focus()
    expect(fireEvent.keyDown(close, { key: 'Tab' })).toBe(false)
    expect(close).toHaveFocus()
    view.unmount()
    expect(ref.current).toBeNull()
  })
})
