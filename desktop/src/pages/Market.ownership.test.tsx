import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Market } from './Market'
import { marketApi } from '@/api/market'
import { useMarketStore } from '@/stores/marketStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSkillStore } from '@/stores/skillStore'
import type { NormalizedSkillDetail } from '@/types/market'

vi.mock('@/components/markdown/MarkdownRenderer', () => ({ MarkdownRenderer: () => <div /> }))
vi.mock('@/components/chat/CodeViewer', () => ({ CodeViewer: () => <div /> }))

const id = 'clawhub:shared'
const uninstallToken = 'a'.repeat(64)
const requests: unknown[] = []
const detail: NormalizedSkillDetail = {
  id, slug: 'shared', source: 'clawhub', name: 'Shared', author: { handle: 'alice' },
  description: '# Alice', summary: 'Demo', securityStatus: 'benign', version: '1',
  stats: { downloads: 4 }, files: [], totalSize: 0, tags: [], installState: 'installed',
  installedInfo: { dirName: 'shared', version: '1', uninstallToken },
}

beforeEach(() => {
  requests.length = 0
  useSettingsStore.setState({ locale: 'en' })
  vi.spyOn(useSkillStore.getState(), 'fetchSkills').mockResolvedValue()
  useMarketStore.setState({
    ...useMarketStore.getInitialState(),
    items: [
      { ...detail, author: { handle: 'bob' }, name: 'Other', installState: 'not-installable', installedInfo: undefined, notInstallableReason: 'name-conflict' },
      detail,
    ],
  })
  vi.stubGlobal('fetch', vi.fn(async (raw: string, init: RequestInit) => {
    const url = new URL(raw)
    if (url.pathname === '/api/market/skills/clawhub/shared' && url.searchParams.get('owner') === 'alice') {
      return Response.json({ skill: detail, sourceStatus: { status: 'ok' } })
    }
    if (url.pathname === '/api/market/uninstall') {
      requests.push(JSON.parse(String(init.body)))
      return Response.json({ ok: true, skill: null, removedPath: '/fixture/shared' })
    }
    throw new Error('Unexpected request')
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  useMarketStore.setState(useMarketStore.getInitialState())
})

it('sends the proof shown at confirmation even if a newer detail arrives, then clears stale cards', async () => {
  render(<Market />)
  fireEvent.click(screen.getByRole('button', { name: 'Shared' }))
  fireEvent.click(await screen.findByTestId('market-uninstall-button'))
  const dialog = screen.getByRole('dialog')
  act(() => useMarketStore.setState({
    detail: { ...detail, installedInfo: { dirName: 'shared', uninstallToken: 'b'.repeat(64) } },
  }))
  fireEvent.click(within(dialog).getByRole('button', { name: 'Uninstall' }))
  await waitFor(() => expect(useSkillStore.getState().fetchSkills).toHaveBeenCalled())
  expect(requests).toEqual([{ id, owner: 'alice', uninstallToken }])
  expect(useMarketStore.getState().items.map(item => [item.author.handle, item.installState]))
    .toEqual([['bob', 'installable'], ['alice', 'installable']])
  expect(useMarketStore.getState().detail?.installState).toBe('installable')
})

it('never emits an ID-only uninstall request when the proof is unavailable', async () => {
  await expect(marketApi.uninstall(id)).rejects.toThrow()
  await expect(marketApi.uninstall(id, { uninstallToken })).rejects.toThrow()
  expect(requests).toEqual([])
})

it('names the publisher in the install confirmation for a shared slug', async () => {
  const shared = { ...detail, installedInfo: undefined, installState: 'installable' as const }
  const bob = { ...shared, author: { handle: 'bob' }, description: '# Bob' }
  vi.spyOn(marketApi, 'detail').mockResolvedValueOnce({ skill: bob, sourceStatus: { status: 'ok' } })
  useMarketStore.setState({ items: [shared, bob] })
  render(<Market />)
  const card = screen.getAllByRole('button', { name: 'Shared' })[1]!.closest('article')!
  fireEvent.click(within(card).getByRole('button', { name: /install/i }))
  expect(screen.getByTestId('market-install-confirm')).toHaveTextContent('Shared (@bob)')
  await waitFor(() => expect(screen.getByTestId('market-install-confirm-button')).toBeEnabled())
  expect(marketApi.detail).toHaveBeenCalledExactlyOnceWith('clawhub', 'shared', { owner: 'bob' })
  expect(requests).toEqual([])
})

it('hides uninstall when the selected host returns installed metadata without a proof', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    skill: { ...detail, installedInfo: { dirName: 'shared' } }, sourceStatus: { status: 'ok' },
  })))
  render(<Market />)
  fireEvent.click(screen.getByRole('button', { name: 'Shared' }))
  await waitFor(() => expect(useMarketStore.getState().detail?.id).toBe(id))
  expect(screen.queryByTestId('market-uninstall-button')).not.toBeInTheDocument()
})
