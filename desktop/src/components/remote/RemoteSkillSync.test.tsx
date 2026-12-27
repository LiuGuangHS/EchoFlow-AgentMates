import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { RemoteConnection, RemoteHostsBridge } from '@/lib/desktopHost/remoteHosts'
import { RemoteSkillSync } from './RemoteSkillSync'

vi.mock('@/i18n', () => ({ useTranslation: () => (key: string) => key }))
afterEach(cleanup)

const connection: RemoteConnection = { activeId: 'host', generation: 3, revision: 1, profiles: [] }
const initial = { id: 'skill', name: 'Example', status: 'ready' } as const

function Fixture({ request }: Pick<RemoteHostsBridge, 'request'>) {
  const [busy, setBusy] = useState(false)
  return <RemoteSkillSync bridge={{ request, onChange: vi.fn() }} initial={initial} id="host" generation={3}
    busy={busy} setBusy={setBusy} />
}

it('requires separate confirmation for collision and rollback', async () => {
  const request = vi.fn<RemoteHostsBridge['request']>()
    .mockResolvedValueOnce({ connection, skill: { ...initial, status: 'conflict', remoteVersion: 'abc', localVersion: 'def' } })
    .mockResolvedValueOnce({ connection, skill: { ...initial, status: 'added', rollback: true } })
    .mockResolvedValueOnce({ connection, skill: { ...initial, status: 'restored' } })
  render(<Fixture request={request} />)
  fireEvent.click(screen.getByRole('checkbox', { name: 'Example' }))
  fireEvent.click(screen.getByRole('button', { name: 'remoteHost.skillUpload' }))
  for (const label of ['remoteHost.skillReplace', 'remoteHost.skillRollback']) {
    const button = await screen.findByRole('button', { name: label })
    fireEvent.click(button)
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.cancel' }))
    fireEvent.click(button)
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: label }))
  }
  expect(await screen.findByText('remoteHost.skillRestored')).toBeVisible()
  expect(request.mock.calls.map(([command]) => command.action === 'syncSkill' && command.operation))
    .toEqual(['upload', 'replace', 'rollback'])
})

it('requires a new selection and replacement confirmation after cancelling an overwrite', async () => {
  let cancel!: () => void
  const conflict = { connection, skill: { ...initial, status: 'conflict', remoteVersion: 'abc', localVersion: 'def' } } as const
  const request = vi.fn<RemoteHostsBridge['request']>()
    .mockResolvedValueOnce(conflict)
    .mockImplementationOnce(() => new Promise(resolve => {
      cancel = () => resolve({ connection, skill: { ...initial, status: 'failed' } })
    }))
    .mockImplementationOnce(async () => { cancel(); return { connection } })
    .mockResolvedValueOnce(conflict)
  render(<Fixture request={request} />)
  fireEvent.click(screen.getByRole('checkbox', { name: 'Example' }))
  fireEvent.click(screen.getByRole('button', { name: 'remoteHost.skillUpload' }))
  const replace = { name: 'remoteHost.skillReplace' }
  fireEvent.click(await screen.findByRole('button', replace))
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', replace))
  fireEvent.click(await screen.findByRole('button', { name: 'common.cancel' }))
  const retry = await screen.findByRole('button', { name: 'common.retry' })
  expect(retry).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Example' }))
  fireEvent.click(retry)
  fireEvent.click(await screen.findByRole('button', replace))
  expect(await screen.findByRole('dialog')).toBeVisible()
  expect(request.mock.calls.map(([command]) => command.action === 'syncSkill' && command.operation))
    .toEqual(['upload', 'replace', 'cancel', 'upload'])
})

it('allows cancellation during a pending transfer', async () => {
  const request = vi.fn<RemoteHostsBridge['request']>().mockImplementation(() => new Promise(() => {}))
  render(<Fixture request={request} />)
  fireEvent.click(screen.getByRole('checkbox', { name: 'Example' }))
  fireEvent.click(screen.getByRole('button', { name: 'remoteHost.skillUpload' }))
  fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
  expect(request).toHaveBeenLastCalledWith({
    action: 'syncSkill', candidate: 'skill', id: 'host', generation: 3, operation: 'cancel',
  })
})
