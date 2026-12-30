import { useState } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { expect, it, vi } from 'vitest'
import { ComposerTools } from './ComposerTools'

function Toolbar() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <ComposerTools
        mobile={false}
        open={open}
        onOpenChange={setOpen}
        sections={[]}
        settings={[]}
        onAction={vi.fn()}
      />
      <button type="button">Next</button>
    </>
  )
}

it('keeps focus inside the tools available and lets keyboard focus leave without bouncing back', () => {
  render(<Toolbar />)
  const trigger = screen.getByRole('button', { name: 'Open composer tools' })
  expect(trigger).toHaveClass('border', 'h-7')
  fireEvent.click(trigger)
  expect(screen.getByRole('combobox')).toHaveFocus()
  act(() => trigger.focus())
  expect(trigger).toHaveAttribute('aria-expanded', 'true')
  const next = screen.getByRole('button', { name: 'Next' })
  act(() => next.focus())
  expect(next).toHaveFocus()
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
})

it('closes on a second click or an outside press and keeps the two composers independent', () => {
  render(<><Toolbar /><Toolbar /></>)
  const [first, second] = screen.getAllByRole('button', { name: 'Open composer tools' })
  fireEvent.click(first!)
  const firstPanel = first!.getAttribute('aria-controls')
  fireEvent.click(first!)
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
  fireEvent.click(first!)
  fireEvent.pointerDown(second!)
  expect(first).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(second!)
  expect(second).toHaveAttribute('aria-expanded', 'true')
  expect(second!.getAttribute('aria-controls')).not.toBe(firstPanel)
})
