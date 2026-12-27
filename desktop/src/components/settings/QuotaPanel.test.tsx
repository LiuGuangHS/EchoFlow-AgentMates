import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { providersApi } from '@/api/providers'
import { useSettingsStore } from '@/stores/settingsStore'
import { QuotaPanel } from './QuotaPanel'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

it('uses provider data, drops an old response and stops work when hidden', async () => {
  useSettingsStore.setState({ locale: 'en' })
  let finish!: (result: Awaited<ReturnType<typeof providersApi.quota>>) => void
  const request = vi.spyOn(providersApi, 'quota')
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValue({ providerId: 'deepseek-account', signedIn: true, status: 'ok', planLabel: 'Current plan', windows: [] })
  const close = vi.fn()
  render(<QuotaPanel close={close} />)
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  fireEvent.click(screen.getByText('DeepSeek Account'))
  expect(await screen.findByText('Current plan')).toBeVisible()
  expect(request.mock.calls[0]![2]?.aborted).toBe(true)
  finish({ providerId: 'grok-official', signedIn: true, status: 'ok', planLabel: 'Previous plan', windows: [] })
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  fireEvent(document, new Event('visibilitychange'))
  expect(screen.queryByText('Current plan')).toBeNull()
  expect(request.mock.calls[1]![2]?.aborted).toBe(true)
  hidden.mockReturnValue(false)
  fireEvent(document, new Event('visibilitychange'))
  expect(await screen.findByText('Current plan')).toBeVisible()
  expect(screen.queryByText('Previous plan')).toBeNull()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(close).toHaveBeenCalledOnce()
})
