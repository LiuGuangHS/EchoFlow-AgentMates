import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { H5ConnectionView } from './H5ConnectionView'
import { readStoredH5Connection, saveAndVerifyH5Connection } from '../../lib/desktopRuntime'
import { useSettingsStore } from '../../stores/settingsStore'

vi.mock('../../lib/desktopRuntime', () => ({ readStoredH5Connection: vi.fn(), saveAndVerifyH5Connection: vi.fn() }))
beforeEach(() => {
  useSettingsStore.setState({ locale: 'en' })
  vi.mocked(readStoredH5Connection).mockReturnValue({ serverUrl: 'https://paired.example', token: 'saved-token' })
  vi.mocked(saveAndVerifyH5Connection).mockResolvedValue('https://paired.example')
})
afterEach(() => { cleanup(); vi.resetAllMocks() })

it('retries a remembered pairing after a network failure without asking for its token', async () => {
  const connected = vi.fn()
  render(<H5ConnectionView initialServerUrl="https://paired.example" error="Network unavailable" onConnected={connected} />)
  expect(screen.getByLabelText(/H5 Token/)).toHaveValue('')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })
  expect(connected).toHaveBeenCalledOnce()
  expect(saveAndVerifyH5Connection).toHaveBeenCalledWith('https://paired.example', 'saved-token', expect.any(AbortController))
})

it('does not offer the saved credential to another entered server', () => {
  render(<H5ConnectionView initialServerUrl="https://other.example" onConnected={vi.fn()} />)
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
})

it.each(['success', 'failure'])('ignores a stale retry %s after the address changes during verification', async outcome => {
  const connected = vi.fn()
  let finish!: () => void
  const first = new Promise<string>((resolve, reject) => {
    finish = () => outcome === 'success' ? resolve('https://paired.example') : reject(new Error('old error'))
  })
  let accept!: (value: string) => void
  const second = new Promise<string>(resolve => { accept = resolve })
  vi.mocked(saveAndVerifyH5Connection).mockReturnValueOnce(first).mockReturnValueOnce(second)
  render(<H5ConnectionView initialServerUrl="https://paired.example" onConnected={connected} />)
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  fireEvent.change(screen.getByDisplayValue('https://paired.example'), { target: { value: 'https://next.example' } })
  expect(vi.mocked(saveAndVerifyH5Connection).mock.calls[0]?.[2]?.signal.aborted).toBe(true)
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  const token = screen.getByLabelText(/H5 Token/)
  fireEvent.change(token, { target: { value: 'fixture-next' } })
  const button = screen.getByRole('button')
  expect.soft(button).toBeEnabled()
  fireEvent.submit(token.closest('form')!)
  fireEvent.submit(token.closest('form')!)
  await act(async () => { finish() })
  expect.soft(saveAndVerifyH5Connection).toHaveBeenCalledTimes(2)
  expect.soft(connected).not.toHaveBeenCalled()
  expect.soft(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect.soft(button).toBeDisabled()
  await act(async () => { accept('https://next.example') })
  expect(connected).toHaveBeenCalledOnce()
})

it('drops completion when the connection form unmounts', async () => {
  const connected = vi.fn()
  let finish!: (server: string) => void
  vi.mocked(saveAndVerifyH5Connection).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const { unmount } = render(<H5ConnectionView initialServerUrl="https://paired.example" onConnected={connected} />)
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  unmount()
  expect(vi.mocked(saveAndVerifyH5Connection).mock.calls[0]?.[2]?.signal.aborted).toBe(true)
  await act(async () => { finish('https://paired.example') })
  expect(connected).not.toHaveBeenCalled()
})
