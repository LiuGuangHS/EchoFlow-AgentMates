import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import { settingsApi } from '@/api/settings'
import { translate } from '@/i18n'
import * as phone from '@/lib/phoneWorkspace'
import { useSettingsStore } from '@/stores/settingsStore'
import { DataSettings } from './DataSettings'

const localRedaction = { enabled: true, personalInfo: false, customWords: ['private'] }

beforeEach(() => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.projectRoot = '/workspace'
  workspace.connected = true
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  useSettingsStore.setState({ locale: 'en', fetchAppMode: vi.fn(), localRedaction })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

it('opens only local redaction on a phone and exposes the switch to settings search', async () => {
  const setLocalRedaction = vi.fn().mockResolvedValue(undefined)
  useSettingsStore.setState({ setLocalRedaction })
  render(<DataSettings />)
  const page = screen.getByRole('region', { name: 'Data & Storage' })
  const section = within(page).getByRole('heading', { name: 'Local request redaction', level: 3 }).closest('section')!
  expect(section.previousElementSibling).toBe(page.querySelector('header'))
  const enabled = within(section).getByRole('switch', { name: 'Redact provider requests locally' })
  expect(enabled.closest('[data-setting-title]')).toHaveAttribute('data-setting-title', 'Redact provider requests locally')
  expect(enabled.closest('label')).toHaveClass('min-h-11')
  const personalInfo = within(section).getByRole('switch', { name: 'Include personal information' })
  expect(personalInfo.closest('label')).toHaveClass('min-h-11')
  await act(async () => { fireEvent.click(personalInfo) })
  expect(setLocalRedaction).toHaveBeenCalledExactlyOnceWith({ ...localRedaction, personalInfo: true })
  expect(screen.queryByRole('spinbutton')).toBeNull()
  expect(useSettingsStore.getState().fetchAppMode).not.toHaveBeenCalled()
})

it.each(['lan', 'remote'])('keeps a directly mounted data pane private on a paired %s host', host => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.remote = host === 'remote'
  vi.mocked(phone.getPhoneWorkspace).mockReturnValue(workspace)
  const { container } = render(<DataSettings />)
  expect(container).toBeEmptyDOMElement()
  expect(useSettingsStore.getState().fetchAppMode).not.toHaveBeenCalled()
})

it('keeps the redaction hint and describes only the switch whose latest save failed', async () => {
  vi.spyOn(settingsApi, 'updateUser')
    .mockRejectedValueOnce(new Error('private host detail'))
    .mockRejectedValueOnce(new Error('private host detail'))
    .mockResolvedValueOnce({ ok: true })
  render(<DataSettings />)
  const enabled = screen.getByRole('switch', { name: 'Redact provider requests locally' })
  const hint = translate('en', 'settings.general.localRedactionEnabledHint')
  const message = translate('en', 'publicAccess.genericError')
  await act(async () => { fireEvent.click(enabled) })
  expect(screen.getByRole('alert')).toHaveTextContent(message)
  enabled.focus()
  expect(enabled).toHaveAccessibleDescription(`${hint} ${message}`)
  const personal = screen.getByRole('switch', { name: 'Include personal information' })
  expect(personal).not.toHaveAccessibleDescription()
  await act(async () => { fireEvent.click(personal) })
  personal.focus()
  expect(personal).toHaveAccessibleDescription(message)
  expect(enabled).toHaveAccessibleDescription(hint)
  expect(screen.queryByText('private host detail')).toBeNull()
  await act(async () => { fireEvent.click(personal) })
  expect(personal).toBeChecked()
  expect(personal).not.toHaveAttribute('aria-describedby')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('keeps the failure accessible when rollbacks hide the personal information switch', async () => {
  useSettingsStore.setState({ localRedaction: { ...localRedaction, enabled: false } })
  const first = Promise.withResolvers<{ ok: true }>()
  const update = vi.spyOn(settingsApi, 'updateUser')
    .mockReturnValueOnce(first.promise)
    .mockRejectedValueOnce(new Error('second write failed'))
  render(<DataSettings />)
  const enabled = screen.getByRole('switch', { name: 'Redact provider requests locally' })
  fireEvent.click(enabled)
  fireEvent.click(screen.getByRole('switch', { name: 'Include personal information' }))
  await act(async () => { first.reject(new Error('first write failed')) })
  expect(update).toHaveBeenCalledTimes(2)
  expect(enabled).not.toBeChecked()
  expect(screen.queryByRole('switch', { name: 'Include personal information' })).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent(translate('en', 'publicAccess.genericError'))
  enabled.focus()
  expect(enabled).toHaveAccessibleDescription(/The action failed/)
})

it('sends at most 100 distinct, trimmed words to the local phone', async () => {
  const update = vi.spyOn(settingsApi, 'updateUser').mockResolvedValue({ ok: true })
  const terms = Array.from({ length: 101 }, (_, index) => `term-${index}`)
  render(<DataSettings />)
  const words = screen.getByRole('textbox', { name: 'Custom words' })
  const draft = [' term-0 ', '', ...terms].join('\n')
  await act(async () => { fireEvent.change(words, { target: { value: draft } }) })
  expect(words).toHaveValue(draft)
  expect(update).toHaveBeenCalledExactlyOnceWith({
    localRedaction: { ...localRedaction, customWords: terms.slice(0, 100) },
  })
  fireEvent.blur(words)
  expect(words).toHaveValue(terms.slice(0, 100).join('\n'))
})

it('keeps an unsaved draft after a phone error and discards it with its connection', async () => {
  const pending = Promise.withResolvers<{ ok: true }>()
  const update = vi.spyOn(settingsApi, 'updateUser')
    .mockRejectedValueOnce(new Error('private host detail'))
    .mockReturnValueOnce(pending.promise)
  render(<DataSettings />)
  const words = screen.getByRole('textbox', { name: 'Custom words' })
  fireEvent.change(words, { target: { value: 'alpha\n' } })
  const message = translate('en', 'publicAccess.genericError')
  expect(await screen.findByRole('alert')).toHaveTextContent(message)
  expect(words).toHaveAccessibleDescription(message)
  expect(screen.queryByText('private host detail')).toBeNull()
  fireEvent.blur(words)
  expect(words).toHaveValue('alpha\n')
  await act(async () => { fireEvent.change(words, { target: { value: 'alpha\nbeta\n' } }) })
  expect(update).toHaveBeenLastCalledWith({ localRedaction: { ...localRedaction, customWords: ['alpha', 'beta'] } })
  act(() => {
    endConnection()
    useSettingsStore.setState({ localRedaction })
  })
  await act(async () => pending.reject(new Error('late host detail')))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('textbox', { name: 'Custom words' })).toHaveValue('private')
})
