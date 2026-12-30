import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { FilePickerButton } from './FilePickerButton'

afterEach(cleanup)

describe('FilePickerButton', () => {
  it('provides one keyboard action and does not submit a surrounding form', async () => {
    const user = userEvent.setup()
    const submit = vi.fn()
    const picked = vi.fn()
    render(
      <form onSubmit={submit}>
        <FilePickerButton accept=".json" label="Settings" onPick={picked}>Choose file</FilePickerButton>
        <button type="button">Next</button>
      </form>,
    )
    const input = screen.getByLabelText('Settings')
    const open = vi.spyOn(input, 'click')
    await user.tab()
    expect(screen.getByRole('button', { name: 'Choose file' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(open).toHaveBeenCalledOnce()
    expect(submit).not.toHaveBeenCalled()
    expect(picked).not.toHaveBeenCalled()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Next' })).toHaveFocus()
  })

  it('allows picking the same file again after a failed import and ignores cancellation', async () => {
    const user = userEvent.setup()
    const picked = vi.fn()
    render(<FilePickerButton accept=".json" label="Import" onPick={picked} />)
    const input = screen.getByLabelText('Import')
    const file = new File(['{}'], 'example.json', { type: 'application/json' })
    expect(input).toHaveAttribute('accept', '.json')
    await user.upload(input, file)
    expect(input).toHaveValue('')
    fireEvent.change(input, { target: { files: [] } })
    await user.upload(input, file)
    expect(picked.mock.calls).toEqual([[file], [file]])
  })

  it('respects a disabled fieldset even if a selection returns late', () => {
    const picked = vi.fn()
    render(<fieldset disabled><FilePickerButton accept=".zip" label="Import" onPick={picked} /></fieldset>)
    const input = screen.getByLabelText('Import')
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled()
    expect(input).toBeDisabled()
    fireEvent.change(input, { target: { files: [new File([], 'sample.zip')] } })
    expect(picked).not.toHaveBeenCalled()
  })
})
