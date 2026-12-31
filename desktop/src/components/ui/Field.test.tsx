import { fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { Input } from './Input'
import { SearchField } from './SearchField'
import { SelectField } from './SelectField'
import { TextArea } from './TextArea'

describe('field feedback', () => {
  it('keeps the required mark out of the name and targets the matching control', async () => {
    const user = userEvent.setup()
    render(<>
      <Input label="名称" required hint="First" />
      <TextArea label="名称" required error="Second" />
    </>)
    const labels = screen.getAllByText('名称')
    const controls = screen.getAllByRole('textbox')
    expect(labels).toHaveLength(2)
    expect(controls).toHaveLength(2)
    for (const [index, label] of labels.entries()) {
      const field = controls[index]
      await user.click(label)
      expect(field).toHaveFocus()
      expect(field).toBeRequired()
      expect(field).toHaveAccessibleName('名称')
      expect(field).toHaveAccessibleDescription(index === 0 ? 'First' : 'Second')
    }
  })

  it('links each instruction and error once when the title is hidden', () => {
    render(<>
      <p id="scope">Local only</p>
      <p id="format">Use text</p>
      <Input id="path" aria-label="Path" aria-describedby="scope  format scope path-error"
        hint="Optional" error="Invalid path" />
    </>)
    const field = screen.getByRole('textbox', { name: 'Path' })
    expect(field).toHaveAttribute('aria-describedby', 'scope format path-error')
    expect(field).toHaveAccessibleDescription('Local only Use text Invalid path')
    expect(screen.getByRole('alert')).toHaveAttribute('id', 'path-error')
    expect(screen.queryByText('Optional')).not.toBeInTheDocument()
  })

  it('keeps external instructions when switching from a hint to an error', () => {
    function form(error?: string) {
      const props = { hint: 'Optional', error, 'aria-describedby': 'instructions' }
      return (
        <>
          <p id="instructions">Local only</p>
          <Input label="Name" {...props} />
          <TextArea label="Notes" {...props} />
          <SelectField label="Scope" labelHidden options={[]} value="" onChange={() => {}} {...props} />
        </>
      )
    }
    const { rerender } = render(form())
    const fields = ['Name', 'Notes', 'Scope'].map(label => screen.getByLabelText(label))
    for (const field of fields) expect(field).toHaveAccessibleDescription('Local only Optional')
    rerender(form('Required'))
    for (const field of fields) {
      expect(field).toHaveAccessibleDescription('Local only Required')
      expect(field).toBeInvalid()
    }
    expect(screen.getAllByRole('alert')).toHaveLength(3)
    expect(screen.queryByText('Optional')).not.toBeInTheDocument()
  })

  it('prevents clearing a disabled search field', () => {
    const onChange = vi.fn()
    render(<SearchField disabled label="Search" clearLabel="Clear" value="abc" onChange={onChange} />)
    const clear = screen.getByRole('button', { name: 'Clear' })
    expect(clear).toBeDisabled()
    fireEvent.click(clear)
    expect(onChange).not.toHaveBeenCalled()
  })
})
