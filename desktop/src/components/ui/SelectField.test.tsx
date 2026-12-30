import { fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { describe, expect, it, vi } from 'vitest'

import { SelectField } from './SelectField'
import { Modal } from './Modal'

const OPTIONS = [
  { value: 'stdio', label: 'stdio' },
  { value: 'http', label: 'HTTP' },
  { value: 'sse', label: 'SSE', disabled: true },
] as const

describe('SelectField', () => {
  it('leaves Escape on the open picker to the browser, then lets the dialog close', () => {
    const dismiss = vi.fn()
    const handleKey = vi.fn()
    render(
      <Modal open title="Settings" onClose={dismiss}>
        <SelectField label="Transport" options={OPTIONS} value="stdio" onChange={() => {}} onKeyDown={handleKey} />
      </Modal>,
    )
    expect(fireEvent.keyDown(screen.getByRole('option', { name: 'HTTP' }), { key: 'Escape' })).toBe(true)
    expect(handleKey).toHaveBeenCalledOnce()
    expect(dismiss).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    expect(dismiss).toHaveBeenCalledOnce()
  })

  it('keeps a pending field focusable but blocks reopening and duplicate changes', () => {
    const change = vi.fn()
    render(<SelectField label="Transport" options={OPTIONS} value="stdio" onChange={change} aria-disabled="true" aria-busy />)
    const select = screen.getByRole('combobox')
    select.focus()
    expect(fireEvent.mouseDown(select)).toBe(false)
    expect(fireEvent.keyDown(select, { key: 'ArrowDown' })).toBe(false)
    expect(fireEvent.keyDown(select, { key: 'Tab' })).toBe(true)
    fireEvent.change(select, { target: { value: 'http' } })
    expect(change).not.toHaveBeenCalled()
    expect(select).toHaveValue('stdio')
    expect(select).toHaveFocus()
  })

  it('keeps a single named native form control, including when its label is hidden', () => {
    render(<form aria-label="Setup">
      <SelectField label="Transport" labelHidden required name="transport" options={OPTIONS} value="http" onChange={() => {}} />
    </form>)
    expect(screen.getByRole('combobox', { name: 'Transport' })).toBeRequired()
    expect(new FormData(screen.getByRole<HTMLFormElement>('form')).getAll('transport')).toEqual(['http'])
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('always has an accessible name', () => {
    // All 7 native selects in the app shipped without one.
    render(<SelectField label="Transport" options={OPTIONS} value="stdio" onChange={() => {}} />)
    expect(screen.getByRole('combobox', { name: 'Transport' })).toBeInTheDocument()
  })

  it('keeps the name when the visible label is hidden', () => {
    render(<SelectField label="Transport" labelHidden options={OPTIONS} value="stdio" onChange={() => {}} />)
    expect(screen.getByRole('combobox', { name: 'Transport' })).toBeInTheDocument()
    expect(screen.queryByText('Transport')).not.toBeInTheDocument()
  })

  it('reports the picked value, not the event', () => {
    const onChange = vi.fn()
    render(<SelectField label="Transport" options={OPTIONS} value="stdio" onChange={onChange} />)

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'http' } })
    expect(onChange).toHaveBeenCalledWith('http')
  })

  it('renders every option and honors per-option disabling', () => {
    render(<SelectField label="Transport" options={OPTIONS} value="stdio" onChange={() => {}} />)
    expect(screen.getAllByRole('option')).toHaveLength(3)
    expect(screen.getByRole('option', { name: 'SSE' })).toBeDisabled()
  })

  it('marks itself invalid and announces the error', () => {
    render(<SelectField label="Transport" options={OPTIONS} value="stdio" onChange={() => {}} error="Pick one" />)
    const select = screen.getByRole('combobox')

    expect(select).toHaveAttribute('aria-invalid', 'true')
    expect(select.getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id)
  })

  it('carries a disabled style', () => {
    render(<SelectField label="Transport" options={OPTIONS} value="stdio" onChange={() => {}} disabled />)
    const select = screen.getByRole('combobox')
    expect(select).toBeDisabled()
    expect(select.className).toContain('disabled:opacity-60')
  })
})
