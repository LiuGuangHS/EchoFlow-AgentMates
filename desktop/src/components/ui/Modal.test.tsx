import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ConfirmDialog } from './ConfirmDialog'
import { Modal, ModalCloseLabelContext } from './Modal'

describe('Modal', () => {
  it('uses the current page close label through a portaled confirmation', () => {
    const onClose = vi.fn()
    const view = (label: string) => (
      <ModalCloseLabelContext.Provider value={label}>
        <ConfirmDialog open title="Confirm" body="Continue?" onConfirm={vi.fn()} onClose={onClose}
          confirmLabel="Continue" cancelLabel="Cancel" />
      </ModalCloseLabelContext.Provider>
    )
    const { rerender } = render(view('关闭'))
    const close = screen.getByRole('button', { name: '关闭' })
    for (const label of ['關閉', 'Close', '閉じる', '닫기']) {
      rerender(view(label))
      expect(close).toHaveAccessibleName(label)
      expect(close).toHaveFocus()
    }
    fireEvent.click(close)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('keeps the app visible through a lightbox scrim without an opaque panel', () => {
    render(<Modal open onClose={vi.fn()} title="Picture" variant="lightbox"><span>Image</span></Modal>)
    const dialog = screen.getByRole('dialog', { name: 'Picture' })
    expect(dialog).toHaveClass('h-dvh', 'w-screen')
    expect(dialog).not.toHaveClass('dialog-panel', 'bg-[var(--color-media-bg)]')
    expect(dialog.previousElementSibling).toHaveClass('bg-[var(--color-lightbox-scrim)]')
  })
  it('supports a scoped interface treatment without changing other dialog defaults', () => {
    render(<Modal open onClose={vi.fn()} title="Roster" className="team-plan-dialog" typography="interface">Team</Modal>)
    expect(screen.getByRole('dialog')).toHaveClass('team-plan-dialog', 'dialog-panel')
    expect(screen.getByRole('heading', { name: 'Roster' })).toHaveStyle({ fontFamily: 'inherit' })
  })

  it('portals the dialog to body so the scrim covers the full app shell', () => {
    const onClose = vi.fn()
    const { container } = render(
      <div data-testid="stacking-parent" className="relative z-10">
        <Modal open onClose={onClose} title="Provider">
          <span>Provider form</span>
        </Modal>
      </div>,
    )

    const dialog = screen.getByRole('dialog', { name: 'Provider' })

    expect(container.contains(dialog)).toBe(false)
    expect(document.body.contains(dialog)).toBe(true)
  })

  it('carries an opaque panel rather than the blur-dependent glass fill', () => {
    // `.glass-panel` only hides what is behind it when `backdrop-filter` runs.
    // Where it does not, the blur is skipped without error and the page reads
    // through the panel — which is how the provider list stayed legible behind
    // the provider form. Dialogs are too large and too long-lived to bet on it.
    render(
      <Modal open onClose={vi.fn()} title="Provider">
        <span>Provider form</span>
      </Modal>,
    )

    const dialog = screen.getByRole('dialog', { name: 'Provider' })
    expect(dialog).toHaveClass('dialog-panel')
    expect(dialog).not.toHaveClass('glass-panel')
  })

  it('sits on the modal scrim, not the lighter non-modal one', () => {
    render(
      <Modal open onClose={vi.fn()} title="Provider">
        <span>Provider form</span>
      </Modal>,
    )

    const backdrop = screen.getByRole('dialog', { name: 'Provider' }).previousElementSibling
    expect(backdrop).toHaveClass('bg-[var(--color-modal-scrim)]')
  })

  it('gives media a viewport stage instead of wrapping it in a dialog card', () => {
    render(
      <Modal open onClose={vi.fn()} title="Preview" variant="media">
        <img src="preview.png" alt="Preview" />
      </Modal>,
    )

    const dialog = screen.getByRole('dialog', { name: 'Preview' })
    expect(dialog).toHaveClass('bg-[var(--color-media-bg)]')
    expect(dialog).toHaveClass('h-[calc(100dvh-24px)]')
    expect(dialog).not.toHaveClass('dialog-panel')
    expect(screen.getByRole('img', { name: 'Preview' }).parentElement).not.toHaveClass('px-6')
  })

  it('closes when the backdrop is clicked', () => {
    const onClose = vi.fn()
    render(
      <Modal open onClose={onClose}>
        <span>Provider form</span>
      </Modal>,
    )

    const backdrop = screen.getByRole('dialog').previousElementSibling
    expect(backdrop).not.toBeNull()
    fireEvent.click(backdrop!)

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('moves focus inside, loops Tab at both edges, and restores the trigger after close', async () => {
    const onClose = vi.fn()
    const view = (open: boolean) => (
      <>
        <button type="button">Open provider</button>
        <Modal open={open} onClose={onClose} title="Provider">
          <label>
            Name
            <input aria-label="Provider name" />
          </label>
          <button type="button">Save provider</button>
        </Modal>
      </>
    )
    const { rerender } = render(view(false))
    const trigger = screen.getByRole('button', { name: 'Open provider' })
    trigger.focus()

    rerender(view(true))
    const dialog = await screen.findByRole('dialog', { name: 'Provider' })
    const close = within(dialog).getByRole('button', { name: 'Close dialog' })
    const last = within(dialog).getByRole('button', { name: 'Save provider' })
    await waitFor(() => expect(document.activeElement).toBe(close))

    last.focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(close)

    close.focus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)

    rerender(view(false))
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('bounds Tab to live controls and respects a child that consumed it', () => {
    render(
      <Modal open onClose={vi.fn()} title="Editor">
        <input type="hidden" />
        <button type="button" onKeyDown={event => event.preventDefault()}>Keep editing</button>
        <button type="button" tabIndex={-1}>Programmatic only</button>
        <button type="button" disabled tabIndex={0}>Unavailable</button>
        <div hidden><button type="button">Hidden</button></div>
      </Modal>,
    )
    const close = screen.getByRole('button', { name: 'Close dialog' })
    const last = screen.getByRole('button', { name: 'Keep editing' })
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(last).toHaveFocus()
  })

  it('does not steal focus from a newer dialog when the one underneath is removed', () => {
    const view = (first: boolean, second: boolean) => (
      <>
        <button type="button">Open</button>
        <Modal open={first} onClose={vi.fn()} title="First">First</Modal>
        <Modal open={second} onClose={vi.fn()} title="Second">Second</Modal>
      </>
    )
    const { rerender } = render(view(false, false))
    screen.getByRole('button').focus()
    rerender(view(true, false))
    rerender(view(true, true))
    const next = within(screen.getByRole('dialog', { name: 'Second' })).getByRole('button')
    expect(next).toHaveFocus()
    rerender(view(false, true))
    expect(next).toHaveFocus()
  })

  it('keeps a busy confirmation open for Escape, backdrop, and close-button attempts', async () => {
    const onClose = vi.fn()
    const view = (open: boolean) => (
      <>
        <button type="button">Start rebuild</button>
        <ConfirmDialog
          open={open}
          onClose={onClose}
          onConfirm={vi.fn()}
          title="Rebuild local index"
          body="Rebuild?"
          confirmLabel="Rebuild"
          cancelLabel="Cancel"
          loading
        />
      </>
    )
    const { rerender } = render(view(false))
    screen.getByRole('button', { name: 'Start rebuild' }).focus()
    rerender(view(true))

    const dialog = await screen.findByRole('dialog', { name: 'Rebuild local index' })
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(dialog.previousElementSibling!)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close dialog' }))

    expect(onClose).not.toHaveBeenCalled()
    expect(document.body.contains(dialog)).toBe(true)
  })
})
