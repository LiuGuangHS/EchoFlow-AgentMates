import { createRef, useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { SearchField } from './SearchField'

describe('SearchField', () => {
  it.each(['{Enter}', '[Space]'])('returns keyboard focus to the cleared search with %s', async key => {
    const user = userEvent.setup()
    const onClear = vi.fn()
    function Search() {
      const [value, setValue] = useState('original')
      return <SearchField label="Files" clearLabel="Clear files" value={value} onChange={setValue} onClear={onClear} />
    }
    render(<>
      <SearchField label="Other" clearLabel="Clear other" value="untouched" onChange={vi.fn()} />
      <Search />
    </>)
    const input = screen.getByRole('searchbox', { name: 'Files' })
    input.focus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Clear files' })).toHaveFocus()
    await user.keyboard(key)
    expect(onClear).toHaveBeenCalledOnce()
    expect(input).toHaveValue('')
    expect(input).toHaveFocus()
    await user.keyboard('next')
    expect(input).toHaveValue('next')
    expect(screen.getByRole('searchbox', { name: 'Other' })).toHaveValue('untouched')
  })

  it('allows selection but prevents a clear button from editing a read-only search', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const onClear = vi.fn()
    render(<SearchField label="Files" clearLabel="Clear" value="notes" readOnly onChange={onChange} onClear={onClear} />)
    const input = screen.getByRole<HTMLInputElement>('searchbox')
    await user.click(input)
    expect(input).toHaveFocus()
    expect(input).toHaveAttribute('readonly')
    input.select()
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length])
    const clear = screen.getByRole('button', { name: 'Clear' })
    await user.click(clear)
    expect(onChange).not.toHaveBeenCalled()
    expect(onClear).not.toHaveBeenCalled()
    expect(clear).toBeDisabled()
  })

  it('respects a clear handler that moves focus to another field', async () => {
    const user = userEvent.setup()
    const next = createRef<HTMLInputElement>()
    render(<>
      <SearchField label="Files" clearLabel="Clear" value="notes" onChange={vi.fn()}
        onClear={() => next.current?.focus()} />
      <input aria-label="Next" ref={next} />
    </>)
    screen.getByRole('button').focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('textbox', { name: 'Next' })).toHaveFocus()
  })

  it('keeps candidate Escape inside the IME and allows explicit pointer clear without blur', async () => {
    const user = userEvent.setup()
    const events: string[] = []
    const close = vi.fn()
    function Search() {
      const [draft, setDraft] = useState('wen')
      return (
        <div onKeyDown={event => { if (event.key === 'Escape') close() }}>
          <SearchField label="Files" clearLabel="Clear" value={draft}
            onChange={value => {
              events.push('change:' + value)
              setDraft(value)
            }}
            onClear={() => events.push('clear')}
            onBlur={() => events.push('blur')} onCompositionEnd={() => events.push('end')} />
        </div>
      )
    }
    render(<Search />)
    const input = screen.getByRole('searchbox')
    input.focus()
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(close).not.toHaveBeenCalled()
    expect(events).toEqual([])
    await user.click(screen.getByRole('button'))
    expect(input).toHaveFocus()
    expect(input).toHaveValue('')
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(events).toEqual(['change:', 'clear'])
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 })
    expect(close).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(close).toHaveBeenCalledOnce()
    expect(events).toEqual(['change:', 'clear', 'end'])
  })

  it('forwards a ref to focus the actual search field from quick open', () => {
    const ref = createRef<HTMLInputElement>()
    render(<SearchField ref={ref} label="Files" clearLabel="Clear" value="" onChange={() => {}} />)
    ref.current?.focus()
    expect(screen.getByRole('searchbox')).toHaveFocus()
  })
  it('names itself from label even with no visible label', () => {
    render(<SearchField label="Search sessions" clearLabel="Clear search" value="" onChange={() => {}} />)
    expect(screen.getByRole('searchbox', { name: 'Search sessions' })).toBeInTheDocument()
  })

  it('shows a visible label on request', () => {
    render(<SearchField label="Search sessions" clearLabel="Clear search" showLabel value="" onChange={() => {}} />)
    expect(screen.getByText('Search sessions')).toBeInTheDocument()
    expect(screen.getByLabelText('Search sessions')).toBeInTheDocument()
  })

  it('reports typing', () => {
    const onChange = vi.fn()
    render(<SearchField label="Search" clearLabel="Clear search" value="" onChange={onChange} />)

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'abc' } })
    expect(onChange).toHaveBeenCalledWith('abc')
  })

  it('shows a keyboard-reachable clear button only when there is text', () => {
    const onChange = vi.fn()
    const onClear = vi.fn()
    const { rerender } = render(
      <SearchField label="Search" clearLabel="Clear search" value="" onChange={onChange} onClear={onClear} />,
    )
    expect(screen.queryByRole('button')).not.toBeInTheDocument()

    rerender(
      <SearchField label="Search" clearLabel="Clear search" value="abc" onChange={onChange} onClear={onClear} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(onChange).toHaveBeenCalledExactlyOnceWith('')
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('reserves a full-height touch target for xl clear and respects disabled', () => {
    const onChange = vi.fn()
    const onClear = vi.fn()
    render(<SearchField size="xl" label="Search" clearLabel="Clear" disabled value="query"
      onChange={onChange} onClear={onClear} />)
    const button = screen.getByRole('button', { name: 'Clear' })
    expect(button).toHaveClass('w-11', 'h-11')
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(onChange).not.toHaveBeenCalled()
    expect(onClear).not.toHaveBeenCalled()
  })

  it('keeps the input and its clear button distinctly named', () => {
    // They must not share a name: getByLabelText would match both and throw.
    // The component also must not compose the name itself — an English
    // `Clear ${label}` makes adoption an i18n regression.
    render(<SearchField label="搜索会话" clearLabel="清除搜索" value="abc" onChange={() => {}} />)

    expect(screen.getByLabelText('搜索会话')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '清除搜索' })).toBeInTheDocument()
  })

  it('can drop the clear button entirely', () => {
    render(<SearchField label="Search" clearLabel="Clear search" value="abc" onChange={() => {}} clearable={false} />)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('routes arrow keys to the result list without moving the caret', () => {
    const onNavigate = vi.fn()
    render(<SearchField label="Search" clearLabel="Clear search" value="" onChange={() => {}} onNavigate={onNavigate} />)

    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'ArrowDown' })
    expect(onNavigate).toHaveBeenCalledWith('down')

    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'ArrowUp' })
    expect(onNavigate).toHaveBeenCalledWith('up')
  })

  it('leaves navigation and confirmation to the IME until composition ends', () => {
    const onNavigate = vi.fn()
    const onKeyDown = vi.fn()
    const onEscape = vi.fn()
    const onCompositionEnd = vi.fn()
    render(
      <div onKeyDown={event => { if (event.key === 'Escape') onEscape() }}>
        <SearchField label="Search" clearLabel="Clear" value="" onChange={() => {}}
          onNavigate={onNavigate} onKeyDown={onKeyDown} onCompositionEnd={onCompositionEnd} />
      </div>,
    )
    const field = screen.getByRole('searchbox')
    expect(fireEvent.keyDown(field, { key: 'ArrowUp', isComposing: true })).toBe(true)
    expect(fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 })).toBe(true)
    fireEvent.compositionStart(field)
    for (const key of ['ArrowDown', 'Enter', 'Escape']) expect(fireEvent.keyDown(field, { key })).toBe(true)
    expect(onNavigate).not.toHaveBeenCalled()
    expect(onEscape).not.toHaveBeenCalled()
    expect(onKeyDown).not.toHaveBeenCalled()
    fireEvent.compositionEnd(field)
    expect(onCompositionEnd).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith('down')
    fireEvent.compositionStart(field)
    fireEvent.blur(field)
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(onKeyDown).toHaveBeenCalledTimes(2)
  })

  it('still forwards other keys to onKeyDown', () => {
    const onKeyDown = vi.fn()
    render(<SearchField label="Search" clearLabel="Clear search" value="" onChange={() => {}} onKeyDown={onKeyDown} />)

    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })
    expect(onKeyDown).toHaveBeenCalled()
  })

  it('becomes a combobox when it controls a result list', () => {
    render(
      <SearchField
        label="Search"
        clearLabel="Clear search"
        value=""
        onChange={() => {}}
        controlsId="results"
        activeDescendantId="result-2"
      />,
    )
    const input = screen.getByRole('combobox')
    expect(input).toHaveAttribute('aria-controls', 'results')
    expect(input).toHaveAttribute('aria-activedescendant', 'result-2')
  })

  it('has a visible focus treatment', () => {
    // Three of the 11 hand-rolled search boxes had none at all.
    render(<SearchField label="Search" clearLabel="Clear search" value="" onChange={() => {}} />)
    expect(screen.getByRole('searchbox').className).toContain('focus:border-[var(--color-border-focus)]')
  })
})
