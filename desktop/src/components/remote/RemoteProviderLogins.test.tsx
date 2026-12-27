import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { RemoteConnection, RemoteHostRequest, RemoteHostResult } from '@/lib/desktopHost/remoteHosts'
import { RemoteProviderLogins } from './RemoteProviderLogins'
import { copyTextToClipboard } from '@/lib/clipboard'

vi.mock('@/i18n', () => ({ useTranslation: () => (key: string) => key }))
vi.mock('@/lib/clipboard', () => ({ copyTextToClipboard: vi.fn(async () => true) }))
afterEach(cleanup)

it('clears a rejected callback and waits for the original receipt before showing success', async () => {
  const connection = { activeId: 'host', generation: 4, hello: { capabilities: { login: true } } } as RemoteConnection
  let finish!: (result: RemoteHostResult) => void
  const request = vi.fn(async (input: RemoteHostRequest): Promise<RemoteHostResult> => {
    if (input.action === 'manualLogin') return { connection, loginLink: { authorizeUrl: 'https://fixture.test/?state=secret', port: 12345 } }
    if (input.action === 'waitLogin') return new Promise(resolve => { finish = resolve })
    if (input.action === 'submitLogin' && input.callback === 'bad#secret') return { connection, error: 'failed' }
    return { connection }
  })
  const bridge = { request, onChange: vi.fn() }
  render(<RemoteProviderLogins connection={connection} bridge={bridge} />)
  fireEvent.click(screen.getAllByRole('button', { name: 'remoteHost.manualLogin' })[0]!)
  const field = await screen.findByLabelText('remoteHost.pasteCallback')
  expect(field).toHaveAttribute('type', 'password')
  fireEvent.click(screen.getByText('settings.chatgptOfficialLogin.copyAuthorizeUrl'))
  expect(await screen.findByText('common.copied')).toBeVisible()
  expect(copyTextToClipboard).toHaveBeenCalledWith('https://fixture.test/?state=secret')
  expect(screen.getByText('remoteHost.loginSsh')).toBeVisible()
  fireEvent.change(field, { target: { value: 'bad#secret' } })
  fireEvent.click(screen.getByText('settings.runtime.antigravity.submit'))
  expect(await screen.findByRole('alert')).toHaveTextContent('remoteHost.invalidCallback')
  expect(document.body.innerHTML).not.toContain('secret')
  const retry = screen.getByLabelText('remoteHost.pasteCallback')
  expect(retry).toHaveValue('')
  fireEvent.change(retry, { target: { value: 'valid#state' } })
  fireEvent.keyDown(retry, { key: 'Enter' })
  expect(await screen.findByRole('status')).toHaveTextContent('common.loading')
  await act(async () => finish({ connection }))
  expect(screen.getByRole('status')).toHaveTextContent('settings.runtime.antigravity.signedIn')
})
