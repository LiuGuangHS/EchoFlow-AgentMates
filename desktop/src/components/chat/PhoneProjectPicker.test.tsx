import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useSettingsStore } from '@/stores/settingsStore'
import { PhoneProjectPicker } from './PhoneProjectPicker'

const root = '/private/project'

beforeEach(() => {
  useSettingsStore.setState({ locale: 'en' })
})

afterEach(() => {
  cleanup()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

it('prevents invalid project names and accepts the 64-character boundary after trimming', () => {
  const onSelect = vi.fn()
  render(<PhoneProjectPicker root={root} workDir={root} disabled={false} onSelect={onSelect} />)
  fireEvent.click(screen.getByRole('button', { name: 'Default project' }))
  const input = screen.getByRole('textbox', { name: 'Project name' })
  const select = screen.getByRole('button', { name: 'Select' })
  for (const name of ['..', ' .hidden', 'a/b', 'a\\b', 'a\0b', 'a'.repeat(65)]) {
    fireEvent.change(input, { target: { value: name } })
    expect(select).toBeDisabled()
    expect(input).toHaveAccessibleDescription(/64/)
  }
  fireEvent.change(input, { target: { value: ' ' + 'a'.repeat(64) + ' ' } })
  expect(select).toBeEnabled()
  fireEvent.click(select)
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(root + '/' + 'a'.repeat(64))
})

it('discards a cancelled edit, restores focus and respects the launch lock', () => {
  const props = { root, workDir: root + '/Notes', onSelect: vi.fn() }
  const view = render(<PhoneProjectPicker {...props} disabled={false} />)
  const trigger = screen.getByRole('button', { name: 'Notes' })
  trigger.focus()
  fireEvent.click(trigger)
  expect(screen.getByRole('dialog', { name: 'Project on this phone' })).toHaveFocus()
  fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Other' } })
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(trigger).toHaveFocus()
  expect(props.onSelect).not.toHaveBeenCalled()
  fireEvent.click(trigger)
  expect(screen.getByLabelText('Project name')).toHaveValue('Notes')
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  view.rerender(<PhoneProjectPicker {...props} disabled />)
  expect(trigger).toBeDisabled()
})
