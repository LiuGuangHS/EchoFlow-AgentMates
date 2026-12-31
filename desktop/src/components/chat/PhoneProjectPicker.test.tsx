import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useSettingsStore } from '@/stores/settingsStore'
import { PhoneProjectPicker, phoneProjectWorkDir } from './PhoneProjectPicker'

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

it('leaves the project and draft in place during IME selection and accepts the committed name', () => {
  const onSelect = vi.fn()
  const onRetarget = vi.fn()
  render(<PhoneProjectPicker root={root} workDir={root} disabled={false} onSelect={onSelect} onRetarget={onRetarget} />)
  fireEvent.click(screen.getByRole('button', { name: 'Default project' }))
  const input = screen.getByRole('textbox', { name: 'Project name' })
  input.focus()
  fireEvent.compositionStart(input)
  fireEvent.change(input, { target: { value: ' 新项目 ' } })
  fireEvent.keyDown(input, { key: 'Escape' })
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
  fireEvent.submit(input.closest('form')!)
  expect(onSelect).not.toHaveBeenCalled()
  expect(input).toHaveFocus()
  expect(input).toHaveValue(' 新项目 ')
  fireEvent.click(screen.getByRole('button', { name: 'Use current draft here' }))
  expect(onRetarget).not.toHaveBeenCalled()
  fireEvent.compositionEnd(input)
  fireEvent.submit(input.closest('form')!)
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(root + '/新项目')
  expect(screen.queryByRole('dialog')).toBeNull()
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

it('discards paths outside the current root before showing or submitting a project name', () => {
  const onSelect = vi.fn()
  const outside = root + '-other/Private'
  expect(phoneProjectWorkDir(root, outside)).toBe(root)
  expect(phoneProjectWorkDir(root, root + '/nested/path')).toBe(root)
  expect(phoneProjectWorkDir(root, root + '/Notes')).toBe(root + '/Notes')
  render(<PhoneProjectPicker root={root} workDir={outside} disabled={false} onSelect={onSelect} />)
  fireEvent.click(screen.getByRole('button', { name: 'Default project' }))
  expect(screen.getByLabelText('Project name')).toHaveValue('')
  expect(document.body).not.toHaveTextContent('Private')
  fireEvent.click(screen.getByRole('button', { name: 'Select' }))
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(root)
})

it('drops an in-progress name when the phone project root or launch lock changes', () => {
  const onSelect = vi.fn()
  const picker = (path: string, disabled = false) => (
    <PhoneProjectPicker root={path} workDir={path} disabled={disabled} onSelect={onSelect} />
  )
  const view = render(picker(root))
  fireEvent.click(screen.getByRole('button', { name: 'Default project' }))
  fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'First phone' } })
  view.rerender(picker('/other'))
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Default project' }))
  expect(screen.getByLabelText('Project name')).toHaveValue('')
  view.rerender(picker('/other', true))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('button', { name: 'Default project' })).toBeDisabled()
  expect(onSelect).not.toHaveBeenCalled()
})
