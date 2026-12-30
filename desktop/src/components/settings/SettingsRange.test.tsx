import { fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { expect, it, vi } from 'vitest'
import { SettingsRange } from './SettingsRange'

it('keeps fractional units and exposes the draft only once to assistive technology', () => {
  const change = vi.fn()
  const end = vi.fn()
  render(
    <SettingsRange
      label="Scale" min={0.5} max={2} step={0.01} value={1.25} valueText="125%"
      onChange={change} onPointerUp={end} preview="dragging"
    />,
  )
  const slider = screen.getByRole('slider', { name: 'Scale' })
  expect(slider).toHaveAttribute('aria-valuetext', '125%')
  expect(screen.getByText('125%')).toHaveAttribute('aria-hidden', 'true')
  fireEvent.change(slider, { target: { value: '1.37' } })
  expect(change).toHaveBeenCalledExactlyOnceWith(1.37)
  expect(end).not.toHaveBeenCalled()
  fireEvent.pointerUp(slider)
  expect(end).toHaveBeenCalledTimes(1)
})

it('links a row label to the disabled native control without showing a preview', () => {
  render(
    <>
      <label htmlFor="size">Size</label>
      <SettingsRange id="size" min={12} max={24} value={15} valueText="15px" onChange={vi.fn()} disabled />
    </>,
  )
  const slider = screen.getByRole('slider', { name: 'Size' })
  expect(slider).toBeDisabled()
  expect(slider).toHaveAttribute('aria-valuetext', '15px')
  expect(screen.queryByText('15px')).toBeNull()
})
