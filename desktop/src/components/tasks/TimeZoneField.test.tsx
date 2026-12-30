import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { validScheduleTimeZone } from '../../../../src/shared/taskSchedule'
import { useSettingsStore } from '@/stores/settingsStore'
import { TimeZoneField } from './TimeZoneField'

function Editor({ initial = 'UTC' }: { initial?: string }) {
  const [value, setValue] = useState(initial)
  return (
    <>
      <TimeZoneField value={value} onChange={setValue} valid={validScheduleTimeZone(value)} />
      <button>Next</button>
    </>
  )
}

describe('TimeZoneField', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  })

  it.each(['absent', 'throws'])('keeps saved aliases and free input when the zone catalog is %s', async availability => {
    vi.stubGlobal('Intl', Object.create(Intl, {
      supportedValuesOf: { value: availability === 'absent' ? undefined : () => { throw new RangeError() } },
    }))
    const user = userEvent.setup()
    render(<Editor initial="US/Eastern" />)
    const zone = screen.getByRole('combobox', { name: 'Time zone' })
    await user.click(screen.getByRole('button', { name: 'Choose a time zone' }))
    expect(await screen.findByRole('option', { name: 'US/Eastern' })).toBeVisible()
    expect(screen.getAllByRole('option', { name: 'UTC' })).toHaveLength(1)
    expect(zone).toHaveValue('US/Eastern')
    await user.clear(zone)
    await user.type(zone, 'Asia/Kathmandu')
    await user.tab()
    expect(screen.getByRole('button', { name: 'Next' })).toHaveFocus()
    expect(zone).toHaveValue('Asia/Kathmandu')
    expect(zone).not.toHaveAttribute('aria-invalid', 'true')
  })

  it('filters the full catalog before limiting suggestions and supports a pointer selection', async () => {
    const catalog = [...Array.from({ length: 45 }, (_, index) => 'Test/Zone_' + index), 'America/New_York']
    vi.stubGlobal('Intl', Object.create(Intl, { supportedValuesOf: { value: () => catalog } }))
    const user = userEvent.setup()
    render(<Editor />)
    const zone = screen.getByRole('combobox', { name: 'Time zone' })
    await user.click(zone)
    expect(await screen.findAllByRole('option')).toHaveLength(40)
    expect(screen.getByText('Type a city or region to narrow the list.')).toBeVisible()
    await user.clear(zone)
    await user.type(zone, 'NEW York')
    expect(zone).not.toHaveAttribute('aria-invalid', 'true')
    await user.click(await screen.findByRole('option', { name: 'America/New_York' }))
    expect(zone).toHaveValue('America/New_York')
    expect(zone).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('leaves text editing and composition to the input while suggestions are open', async () => {
    const user = userEvent.setup()
    render(<Editor />)
    const zone = screen.getByRole('combobox', { name: 'Time zone' })
    await user.click(zone)
    await user.keyboard('{Home}{ArrowRight}')
    expect(zone).toHaveProperty('selectionStart', 1)
    fireEvent.compositionStart(zone)
    fireEvent.keyDown(zone, { key: 'ArrowDown' })
    fireEvent.keyDown(zone, { key: 'Enter' })
    fireEvent.keyDown(zone, { key: 'Escape' })
    expect(zone).toHaveValue('UTC')
    expect(zone).toHaveAttribute('aria-expanded', 'true')
    fireEvent.compositionEnd(zone)
    fireEvent.keyDown(zone, { key: 'Escape', keyCode: 229 })
    expect(zone).toHaveAttribute('aria-expanded', 'true')
    await user.keyboard('{Escape}')
    expect(zone).toHaveAttribute('aria-expanded', 'false')
  })

  it('describes the conversion and the error together on touch-sized fields', () => {
    render(<>
      <span id="conversion">Repeating</span>
      <TimeZoneField value="Bad/Zone" onChange={vi.fn()} valid={false} touch describedBy="conversion" />
    </>)
    const zone = screen.getByRole('combobox', { name: 'Time zone' })
    expect(zone).toHaveClass('h-11')
    expect(zone).toHaveAccessibleDescription('Repeating Invalid time zone')
    expect(screen.getByRole('button', { name: 'Choose a time zone' })).toHaveClass('h-11', 'w-11')
  })

  it('disables both entry points while a task is being saved', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<TimeZoneField value="UTC" onChange={onChange} valid disabled />)
    const zone = screen.getByRole('combobox', { name: 'Time zone' })
    const trigger = screen.getByRole('button', { name: 'Choose a time zone' })
    expect(zone).toBeDisabled()
    expect(trigger).toBeDisabled()
    await user.click(trigger)
    expect(screen.queryByRole('option')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })
})
