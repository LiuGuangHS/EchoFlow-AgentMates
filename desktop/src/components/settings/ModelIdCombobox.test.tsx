import { useState } from 'react'
import { flushSync } from 'react-dom'
import { act, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { describe, expect, it, vi } from 'vitest'
import type { ProviderModelGroup } from '@/lib/providerModels'
import { ModelIdCombobox } from './ModelIdCombobox'

function group(name: string, ...ids: string[]): ProviderModelGroup {
  return { group: name, models: ids.map(id => ({ id })) }
}

const catalog = [group('/messages', 'model-001', 'model-002'), group('/responses', 'model-003')]
const firstHundred = group('/messages', ...Array.from({ length: 100 }, (_, i) => `other-${i}`))

function setup(groups = catalog, initialValue = 'custom-id') {
  const change = vi.fn()
  function Field({ choices }: { choices: ProviderModelGroup[] }) {
    const [value, setValue] = useState(initialValue)
    return (
      <ModelIdCombobox
        label="Main model"
        value={value}
        onChange={next => {
          change(next)
          setValue(next)
        }}
        placeholder="Model ID"
        groups={choices}
        pickerLabel="Pick a model"
        noMatchesLabel="No matches"
        moreResultsLabel="More models"
      />
    )
  }
  const { rerender } = render(<Field choices={groups} />)
  const input = screen.getByLabelText('Main model')
  act(() => input.focus())
  const key = (key: string) => fireEvent.keyDown(input, { key })
  const type = (value: string) => fireEvent.change(input, { target: { value } })
  const highlight = (name: string) => {
    expect(input).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name }).id)
  }
  return { change, input, key, type, highlight, update: (choices: ProviderModelGroup[]) => rerender(<Field choices={choices} />) }
}

describe('ModelIdCombobox', () => {
  it('handles consecutive keys immediately after focus and filtering', () => {
    const { input, key, type, change } = setup()
    act(() => input.blur())
    // Chromium can deliver the next key before React drains lower-priority updates.
    act(() => {
      flushSync(() => input.focus())
      flushSync(() => key('ArrowDown'))
      key('Enter')
    })
    expect(change).toHaveBeenCalledExactlyOnceWith('model-002')
    act(() => {
      flushSync(() => type('003'))
      key('Enter')
    })
    expect(change.mock.calls).toEqual([['model-002'], ['003'], ['model-003']])
    expect(input).toHaveFocus()
  })

  it('tracks a navigated ID across reordering and regrouping without changing the draft', () => {
    const { input, update, key, highlight, change } = setup()
    key('ArrowDown')
    highlight('model-002')
    update([group('/messages', 'model-003', 'model-001'), group('/responses', 'model-002')])
    expect(input).toHaveValue('custom-id')
    highlight('model-002')
    key('Enter')
    expect(change).toHaveBeenCalledExactlyOnceWith('model-002')
    expect(input).toHaveFocus()
    expect(input).toHaveAttribute('aria-expanded', 'false')
  })

  it.each(['withdrawn', 'beyond the limit'])('requires fresh navigation when the target is %s, even if it returns', reason => {
    const { input, update, key, highlight, change } = setup()
    key('ArrowDown')
    highlight('model-002')
    update(reason === 'withdrawn' ? [group('/responses', 'model-003')] : [firstHundred, group('/responses', 'model-002')])
    key('Enter')
    expect(change).not.toHaveBeenCalled()
    expect(input).not.toHaveAttribute('aria-activedescendant')
    update(catalog)
    key('Enter')
    expect(change).not.toHaveBeenCalled()
    expect(input).toHaveValue('custom-id')
    key('ArrowUp')
    highlight('model-003')
    key('Enter')
    expect(change).toHaveBeenCalledExactlyOnceWith('model-003')
  })

  it('keeps a typed ID when a late result starts matching, then accepts an explicit choice', () => {
    const { input, type, key, update, change } = setup()
    type('my/custom-v1')
    expect(screen.getByRole('option', { name: 'No matches' })).toHaveAttribute('aria-disabled', 'true')
    update([group('/messages', 'my/custom-v1-preview')])
    key('Enter')
    expect(input).toHaveValue('my/custom-v1')
    expect(change).toHaveBeenCalledExactlyOnceWith('my/custom-v1')
    const option = screen.getByRole('option', { name: 'my/custom-v1-preview' })
    expect(fireEvent.pointerDown(option)).toBe(false)
    fireEvent.click(option)
    expect(input).toHaveFocus()
    expect(change).toHaveBeenCalledTimes(2)
    expect(change).toHaveBeenLastCalledWith('my/custom-v1-preview')
  })

  it('preserves manual entry and focus across catalog loss and late recovery', () => {
    const { input, type, key, update, change, highlight } = setup()
    key('ArrowDown')
    update([])
    expect(screen.getByRole('textbox')).toBe(input)
    expect(screen.queryByRole('listbox')).toBeNull()
    type('custom/model[1m]')
    update(catalog)
    key('Enter')
    expect(screen.getByRole('combobox')).toHaveFocus()
    expect(input).toHaveAttribute('aria-expanded', 'false')
    expect(input).toHaveValue('custom/model[1m]')
    expect(change).toHaveBeenCalledExactlyOnceWith('custom/model[1m]')
    key('ArrowDown')
    highlight('model-001')
    key('ArrowDown')
    key('Enter')
    expect(change).toHaveBeenLastCalledWith('model-002')
  })

  it('filters by endpoint and ID before limiting to 100, leaving composition keys to the IME', () => {
    const { input, type, key, highlight, change } = setup([firstHundred, group('/responses', 'model-101')])
    expect(screen.getAllByRole('option')).toHaveLength(100)
    expect(screen.getByRole('status')).toHaveTextContent('More models')
    type('/RESPONSES')
    expect(screen.getByRole('group', { name: '/responses' })).toBeInTheDocument()
    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.compositionStart(input)
    type('101')
    highlight('model-101')
    for (const name of ['ArrowDown', 'Enter', 'Escape']) expect(key(name)).toBe(true)
    expect(input).toHaveValue('101')
    fireEvent.compositionEnd(input, { data: '101' })
    expect(change.mock.calls).toEqual([['/RESPONSES'], ['101']])
    key('Enter')
    expect(input).toHaveValue('model-101')
    expect(change).toHaveBeenCalledTimes(3)
  })

  it('opens on the current model, wraps, and keeps Escape and field switches write-free', () => {
    const { input, key, change, highlight } = setup(catalog, 'model-003')
    highlight('model-003')
    key('ArrowDown')
    highlight('model-001')
    key('Escape')
    expect(input).toHaveFocus()
    expect(screen.queryByRole('listbox')).toBeNull()
    key('ArrowUp')
    highlight('model-003')
    act(() => input.blur())
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(change).not.toHaveBeenCalled()
  })
})
