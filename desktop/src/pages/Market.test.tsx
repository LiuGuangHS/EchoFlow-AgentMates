import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { api, ApiError } from '../api/client'
import { endConnection } from '../api/connectionLifetime'
import { marketApi } from '../api/market'
import { useMarketStore } from '../stores/marketStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useSkillStore } from '../stores/skillStore'
import { SETTINGS_TAB_ID, useTabStore } from '../stores/tabStore'
import { useUIStore } from '../stores/uiStore'
import type { NormalizedSkillDetail } from '../types/market'
import { Market } from './Market'

const alice: NormalizedSkillDetail = {
  id: 'clawhub:demo', slug: 'demo', source: 'clawhub', name: 'Demo', version: '1.0',
  author: { handle: 'alice', displayName: 'Publisher' }, summary: 'Alice copy', description: 'Alice copy',
  stats: { downloads: 5 }, tags: [], securityStatus: 'benign', installState: 'installable',
  files: [{ path: 'SKILL.md', language: 'markdown', size: 10, tooBig: false }], totalSize: 10,
}
const bob: NormalizedSkillDetail = {
  ...alice, author: { handle: 'bob', displayName: 'Publisher' }, summary: 'Bob copy', description: 'Bob copy',
  securityStatus: 'unknown',
}
const publisher = {
  ...alice, id: 'skillhub:demo', source: 'skillhub' as const, verified: true, securityStatus: 'verified' as const,
}
const flagged = {
  ...publisher, securityStatus: 'flagged' as const, reviewId: 'a'.repeat(64),
  securityReports: [{ vendor: 'scan', status: 'flagged', statusText: 'Flagged' }],
}

beforeEach(() => {
  useSettingsStore.setState({ locale: 'en' })
  useMarketStore.setState(useMarketStore.getInitialState())
  vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
  vi.spyOn(useSkillStore.getState(), 'fetchSkills').mockResolvedValue(undefined)
  vi.spyOn(api, 'post').mockResolvedValue({ ok: true, skill: { ...bob, installState: 'installed' } })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useMarketStore.setState(useMarketStore.getInitialState())
})

const uninstallToken = 'a'.repeat(64)
const installedAlice: NormalizedSkillDetail = {
  ...alice, installState: 'installed', installedInfo: { dirName: 'demo', owner: 'alice', uninstallToken },
}

it('restores the market result position and exact opener when the live search draft differs', () => {
  useMarketStore.setState({
    scope: 'market', query: 'unsubmitted', liveQuery: 'demo', items: [alice, bob],
    detailCache: new Map([['clawhub:demo@bob', bob]]),
  })
  render(<Market />)
  const open = screen.getAllByRole('button', { name: 'Demo' })[1]!
  open.focus()
  screen.getByTestId('market-scroll').scrollTop = 480
  fireEvent.click(open)
  expect(useMarketStore.getState().selectedOwner).toBe('bob')
  act(() => useMarketStore.setState({ query: 'another draft', items: [bob, alice] }))
  fireEvent.click(screen.getByRole('button', { name: 'Back to market' }))
  expect(screen.getByTestId('market-scroll').scrollTop).toBe(480)
  expect(screen.getByTestId('market-search-input')).toHaveValue('another draft')
  expect(screen.getAllByRole('button', { name: 'Demo' })[0]).toHaveFocus()
  expect(api.post).not.toHaveBeenCalled()
})

it('restores catalog position after a failed detail and ignores its late response', async () => {
  useMarketStore.setState({ items: [publisher], query: 'demo', category: 'docs' })
  let finish!: (result: Awaited<ReturnType<typeof marketApi.detail>>) => void
  const late = new Promise<Awaited<ReturnType<typeof marketApi.detail>>>(resolve => { finish = resolve })
  vi.spyOn(marketApi, 'detail').mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(late)
  render(<Market />)
  const button = screen.getByRole('button', { name: 'Demo' })
  button.focus()
  screen.getByTestId('market-scroll').scrollTop = 380
  await act(async () => button.click())
  expect(screen.getByTestId('market-detail-error')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Back to market' }))
  expect(screen.getByTestId('market-scroll').scrollTop).toBe(380)
  expect(screen.getByRole('button', { name: 'Demo' })).toHaveFocus()
  screen.getByTestId('market-scroll').scrollTop = 720
  fireEvent.click(screen.getByRole('button', { name: 'Demo' }))
  fireEvent.click(screen.getByRole('button', { name: 'Back to market' }))
  await act(async () => finish({ skill: publisher, sourceStatus: { status: 'ok' } }))
  expect(screen.getByTestId('market-scroll').scrollTop).toBe(720)
  expect(screen.getByRole('button', { name: 'Demo' })).toHaveFocus()
  expect(screen.queryByTestId('skill-detail-view')).toBeNull()
})

it.each([
  { query: 'different' },
  { category: 'new' },
  { filters: { source: 'all', security: 'all', installed: 'installable' } as const },
  { scope: 'market' as const, liveQuery: 'demo' },
])('does not restore a different market result set %o', change => {
  useMarketStore.setState({ items: [publisher], query: 'demo', detailCache: new Map([[publisher.id, publisher]]) })
  render(<Market />)
  const open = screen.getByRole('button', { name: 'Demo' })
  open.focus()
  screen.getByTestId('market-scroll').scrollTop = 480
  fireEvent.click(open)
  act(() => useMarketStore.setState(change))
  fireEvent.click(screen.getByRole('button', { name: 'Back to market' }))
  expect(screen.getByTestId('market-scroll').scrollTop).toBe(0)
  expect(screen.getByRole('button', { name: 'Demo' })).not.toHaveFocus()
})

it('restores the original card across same-id publisher changes and never substitutes a missing opener', async () => {
  useMarketStore.setState({
    items: [alice, bob],
    detailCache: new Map([['clawhub:demo@alice', alice], ['clawhub:demo@bob', bob]]),
  })
  render(<Market />)
  const openAlice = () => {
    const button = screen.getAllByRole('button', { name: 'Demo' })[0]!
    button.focus()
    screen.getByTestId('market-scroll').scrollTop = 320
    fireEvent.click(button)
  }
  openAlice()
  screen.getByTestId('skill-detail-view').scrollTop = 560
  await act(() => useMarketStore.getState().openDetail(bob.id, 'bob'))
  expect(screen.getByTestId('skill-detail-view').scrollTop).toBe(0)
  screen.getByTestId('skill-detail-view').scrollTop = 810
  await act(() => useMarketStore.getState().openDetail(alice.id, 'alice'))
  expect(screen.getByTestId('skill-detail-view').scrollTop).toBe(0)
  fireEvent.click(screen.getByRole('button', { name: 'Back to market' }))
  expect(screen.getByTestId('market-scroll').scrollTop).toBe(320)
  expect(screen.getAllByRole('button', { name: 'Demo' })[0]).toHaveFocus()
  openAlice()
  act(() => useMarketStore.setState({ items: [bob] }))
  fireEvent.click(screen.getByRole('button', { name: 'Back to market' }))
  expect(screen.getByTestId('market-scroll').scrollTop).toBe(320)
  expect(screen.getByRole('button', { name: 'Demo' })).not.toHaveFocus()
  expect(api.post).not.toHaveBeenCalled()
})

it('discards a saved market position after a connection round trip with identical results', () => {
  const listing = { items: [alice], detailCache: new Map([['clawhub:demo@alice', alice]]) }
  useMarketStore.setState(listing)
  render(<Market />)
  const button = screen.getByRole('button', { name: 'Demo' })
  button.focus()
  screen.getByTestId('market-scroll').scrollTop = 540
  fireEvent.click(button)
  act(() => {
    endConnection()
    endConnection()
    useMarketStore.setState(listing)
  })
  expect(screen.getByTestId('market-scroll').scrollTop).toBe(0)
  expect(screen.getByRole('button', { name: 'Demo' })).not.toHaveFocus()
})

function renderMarketDetail(skill: NormalizedSkillDetail, nextListing = skill) {
  useMarketStore.setState({
    items: [skill], selectedId: skill.id, selectedOwner: skill.source === 'clawhub' ? skill.author.handle : null, detail: skill,
  })
  vi.spyOn(marketApi, 'list').mockResolvedValue({
    items: [nextListing], nextCursor: null, sources: { clawhub: { status: 'ok' }, skillhub: { status: 'ok' } },
  })
  render(<Market />)
}

it.each([
  ['0.9', 'v0.9'], [undefined, 'Unknown version'],
] as const)('installed skill version distinguishes the recorded release %s from the market preview', (version, expected) => {
  const selected = { ...installedAlice, installedInfo: { ...installedAlice.installedInfo!, version } }
  renderMarketDetail(selected)
  const sidebar = within(screen.getByTestId('skill-detail-sidebar'))
  expect(screen.getByTestId('skill-detail-version')).toHaveTextContent('v1.0')
  expect(sidebar.getByText('Market version').parentElement).toHaveTextContent('v1.0')
  expect(sidebar.getByText('Installed version').parentElement).toHaveTextContent(expected)
  expect(screen.getByTestId('market-uninstall-button')).toBeEnabled()
  expect(screen.queryByTestId('market-install-button')).toBeNull()
})

it('installed skill version never labels a conflicting publisher’s release as the selected local copy', () => {
  useMarketStore.setState({
    items: [{ ...installedAlice, installedInfo: { ...installedAlice.installedInfo!, version: '0.9' } }, bob],
    selectedId: bob.id, selectedOwner: 'bob',
    detail: { ...bob, installState: 'not-installable', notInstallableReason: 'name-conflict' },
  })
  render(<Market />)
  expect(screen.getByTestId('skill-detail-version')).toHaveTextContent('v1.0')
  expect(screen.queryByText('Installed version')).toBeNull()
  expect(screen.queryByText('v0.9')).toBeNull()
  expect(screen.queryByTestId('market-uninstall-button')).toBeNull()
})

it('market installation identity withdraws an uninstall when the list reports a newer local version', async () => {
  const previous = {
    ...installedAlice, installedInfo: { ...installedAlice.installedInfo!, version: '0.9', installedAt: '2026-12-01' },
  }
  const current = {
    ...installedAlice, installedInfo: { dirName: 'demo', owner: 'alice', version: '1.0', installedAt: '2026-12-02' },
  }
  renderMarketDetail(previous, current)
  fireEvent.click(screen.getByTestId('market-uninstall-button'))
  expect(screen.getByRole('dialog')).toHaveTextContent('@alice')
  await act(() => useMarketStore.getState().fetchList({ reset: false }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByTestId('market-uninstall-button')).toBeNull()
  expect(api.post).not.toHaveBeenCalled()
})

it.each(['install', 'uninstall'])('market installation identity revokes a ready %s dialog across a connection round trip', async action => {
  renderMarketDetail(action === 'install' ? flagged : installedAlice)
  fireEvent.click(screen.getByTestId(`market-${action}-button`))
  const dialog = within(screen.getByRole('dialog'))
  if (action === 'install') fireEvent.click(dialog.getByRole('checkbox'))
  const confirm = dialog.getByRole('button', { name: action === 'install' ? 'Install' : 'Uninstall' })
  expect(confirm).toBeEnabled()
  await act(async () => {
    endConnection()
    endConnection()
  })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(confirm)
  expect(api.post).not.toHaveBeenCalled()
})

it('market installation identity reloads a mounted catalog once on the new host and cancels the old card review', async () => {
  useMarketStore.setState({ items: [alice] })
  const list = vi.spyOn(marketApi, 'list').mockResolvedValue({
    items: [bob], nextCursor: null, sources: { clawhub: { status: 'ok' }, skillhub: { status: 'ok' } },
  })
  let finish!: () => void
  vi.spyOn(marketApi, 'detail').mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({ skill: alice, sourceStatus: { status: 'ok' } })
  }))
  render(<Market />)
  fireEvent.click(within(screen.getByRole('article')).getByRole('button', { name: 'Install' }))
  expect(screen.getByRole('dialog')).toHaveTextContent('@alice')
  expect(list).not.toHaveBeenCalled()
  await act(async () => {
    endConnection()
    finish()
  })
  expect(list).toHaveBeenCalledOnce()
  expect(useMarketStore.getState().items).toEqual([bob])
  expect(useMarketStore.getState().detailCache.size).toBe(0)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(api.post).not.toHaveBeenCalled()
})

it('market installation identity rejects a late uninstall receipt even when transport ignores cancellation', async () => {
  const current = { ...installedAlice, installedInfo: { ...installedAlice.installedInfo!, uninstallToken: 'b'.repeat(64) } }
  let finish!: () => void
  vi.mocked(api.post).mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({ ok: true, removedPath: '/fixture/demo', skill: null })
  }))
  renderMarketDetail(installedAlice, current)
  fireEvent.click(screen.getByTestId('market-uninstall-button'))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' }))
  expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/market/uninstall', {
    id: alice.id, owner: 'alice', uninstallToken,
  }, expect.anything())
  const signal = vi.mocked(api.post).mock.calls[0]?.[2]?.signal
  await act(async () => {
    endConnection()
    await useMarketStore.getState().fetchList()
    finish()
  })
  expect(useMarketStore.getState().items).toEqual([current])
  expect(signal?.aborted).toBe(true)
  expect(useUIStore.getState().addToast).not.toHaveBeenCalled()
  expect(useSkillStore.getState().fetchSkills).not.toHaveBeenCalled()
})

it('binds uninstall confirmation to the open copy even with another publisher first in the list', async () => {
  useMarketStore.setState({
    detail: installedAlice, selectedId: alice.id, selectedOwner: 'alice', items: [bob, installedAlice],
    detailCache: new Map([['clawhub:demo@alice', installedAlice], ['clawhub:demo@bob', bob]]),
  })
  vi.spyOn(marketApi, 'detail').mockResolvedValue({ skill: installedAlice, sourceStatus: { status: 'ok' } })
  vi.mocked(api.post).mockResolvedValue({ ok: true, removedPath: '/test/demo', skill: null })
  render(<Market />)
  fireEvent.click(screen.getByTestId('market-uninstall-button'))
  expect(screen.getByRole('dialog')).toHaveTextContent('@alice')
  await act(() => useMarketStore.getState().openDetail(bob.id, 'bob'))
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(() => useMarketStore.getState().openDetail(alice.id, 'alice'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(api.post).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('market-uninstall-button'))
  await act(async () => {
    useMarketStore.getState().backToList()
    await useMarketStore.getState().openDetail(alice.id, 'alice')
  })
  expect(marketApi.detail).toHaveBeenCalledTimes(2)
  expect(marketApi.detail).toHaveBeenLastCalledWith('clawhub', 'demo', { owner: 'alice' })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByTestId('market-uninstall-button'))
  await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' })) })
  expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/market/uninstall', {
    id: alice.id, owner: 'alice', uninstallToken,
  }, expect.anything())
  expect(useMarketStore.getState().detail?.installState).toBe('installable')
  expect(useMarketStore.getState().items[0]).toBe(bob)
})

it.each(['install', 'uninstall'])('ignores a late %s error after switching to the other publisher', async operation => {
  const detail = operation === 'install' ? alice : installedAlice
  useMarketStore.setState({
    detail, selectedId: alice.id, selectedOwner: 'alice',
    detailCache: new Map([['clawhub:demo@bob', bob]]),
  })
  let fail!: (error: Error) => void
  vi.mocked(api.post).mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
  vi.spyOn(marketApi, 'detail').mockResolvedValue({ skill: alice, sourceStatus: { status: 'ok' } })
  render(<Market />)
  fireEvent.click(screen.getByTestId(`market-${operation}-button`))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: operation === 'install' ? 'Install' : 'Uninstall' }))
  expect(api.post).toHaveBeenCalledTimes(1)
  await act(() => useMarketStore.getState().openDetail(bob.id, 'bob'))
  await act(async () => { fail(new ApiError(409, { error: 'MARKET_REVIEW_REQUIRED' })) })
  expect(useMarketStore.getState().detail).toBe(bob)
  expect(screen.queryByTestId('market-install-error')).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(useUIStore.getState().addToast).not.toHaveBeenCalled()
  expect(marketApi.detail).not.toHaveBeenCalled()
})

it('confirms and posts only the selected publisher after paging through identical names', async () => {
  useMarketStore.setState({ scope: 'market', items: [alice], nextCursor: 'second' })
  vi.spyOn(marketApi, 'detail').mockResolvedValue({ skill: bob, sourceStatus: { status: 'ok' } })
  vi.spyOn(marketApi, 'list').mockResolvedValue({
    items: [alice, bob], nextCursor: null, sources: { clawhub: { status: 'ok' }, skillhub: { status: 'ok' } },
  })
  render(<Market />)
  await act(() => useMarketStore.getState().loadMore())
  const cards = screen.getAllByRole('article')
  expect(cards).toHaveLength(2)
  const install = within(cards[1]!).getByRole('button', { name: 'Install' })
  expect(install).toHaveAccessibleDescription(/@bob/)
  await act(async () => { fireEvent.click(install) })
  const dialog = screen.getByRole('dialog')
  expect(dialog).toHaveTextContent('@bob')
  expect(dialog).not.toHaveTextContent('@alice')
  const confirm = within(dialog).getByRole('button', { name: 'Install' })
  expect(confirm).toBeDisabled()
  expect(api.post).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('checkbox'))
  fireEvent.click(confirm)
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(api.post).toHaveBeenCalledWith('/api/market/install', { id: bob.id, owner: 'bob' }, expect.anything())
})

it('opens an anonymous card for identification before offering a pinned install', async () => {
  useMarketStore.setState({ items: [alice, { ...bob, author: { handle: '' } }] })
  vi.spyOn(marketApi, 'detail').mockResolvedValue({ skill: bob, sourceStatus: { status: 'ok' } })
  render(<Market />)
  await act(async () => { fireEvent.click(within(screen.getAllByRole('article')[1]!).getByRole('button', { name: 'Install' })) })
  expect(marketApi.detail).toHaveBeenCalledWith('clawhub', 'demo', {})
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByTestId('market-install-button'))
  expect(screen.getByRole('dialog')).toHaveTextContent('@bob')
  expect(screen.getByTestId('market-install-confirm-button')).toBeDisabled()
  expect(api.post).not.toHaveBeenCalled()
})

it('offers no install when the ClawHub detail still has no publisher', async () => {
  const skill = { ...bob, author: { handle: '' } }
  useMarketStore.setState({ items: [skill] })
  vi.spyOn(marketApi, 'detail').mockResolvedValue({ skill, sourceStatus: { status: 'ok' } })
  render(<Market />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Install' })) })
  expect(useMarketStore.getState().detail?.installState).toBe('not-installable')
  expect(screen.getByRole('button', { name: 'Installed skills' })).toBeEnabled()
  expect(screen.queryByTestId('market-install-button')).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(api.post).not.toHaveBeenCalled()
})

it('offers the local installed skills browser for an unverified copy without deleting it', async ({ onTestFinished }) => {
  const { tabs, activeTabId } = useTabStore.getState()
  const { pendingSettingsTab } = useUIStore.getState()
  onTestFinished(() => {
    useTabStore.setState({ tabs, activeTabId })
    useUIStore.setState({ pendingSettingsTab })
    useSkillStore.getState().clearSelection()
  })
  vi.spyOn(useTabStore.getState(), 'saveTabs').mockImplementation(() => {})
  useSkillStore.setState({ selectedSkillContext: '/fixture/old', isDetailLoading: true })
  const conflict = { ...bob, installState: 'not-installable' as const, notInstallableReason: 'name-conflict' as const }
  useMarketStore.setState({ items: [alice, conflict] })
  vi.spyOn(marketApi, 'detail').mockResolvedValueOnce({ skill: conflict, sourceStatus: { status: 'ok' } })
  render(<Market />)
  const card = within(screen.getAllByRole('article')[1]!)
  fireEvent.click(card.getByRole('button', { name: 'Demo' }))
  await screen.findByTestId('market-not-installable-reason')
  expect(screen.getByTestId('skill-detail-meta-line')).toHaveTextContent('Publisher (@bob)')
  expect(screen.getByText('@bob')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Uninstall' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Installed skills' }))
  expect(useSkillStore.getState().selectedSkillContext).toBeNull()
  expect(useSkillStore.getState().isDetailLoading).toBe(false)
  expect(useUIStore.getState().pendingSettingsTab).toBe('skills')
  expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
  expect(api.post).not.toHaveBeenCalled()
})

it('keeps the original SkillHub verification and sends its unique registry id', async () => {
  const skill = { ...publisher, securityReports: [{ vendor: 'scan', status: 'clean', statusText: 'Clean' }] }
  useMarketStore.setState({ items: [skill] })
  vi.spyOn(marketApi, 'detail').mockResolvedValue({ skill, sourceStatus: { status: 'ok' } })
  vi.mocked(api.post).mockResolvedValue({ ok: true, skill: { ...skill, installState: 'installed' } })
  render(<Market />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Install' })) })
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByTestId('security-badge-verified')).toBeInTheDocument()
  expect(dialog.queryByRole('checkbox')).toBeNull()
  await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Install' })) })
  expect(api.post).toHaveBeenCalledWith('/api/market/install', { id: skill.id }, expect.anything())
})

it('keeps the detail warning when returning to an older publisher-verified list and binds the check to that review', async () => {
  useMarketStore.setState({ items: [publisher], scope: 'market' })
  vi.spyOn(marketApi, 'detail').mockResolvedValue({ skill: flagged, sourceStatus: { status: 'ok' } })
  vi.mocked(api.post).mockResolvedValue({ ok: true, skill: { ...flagged, installState: 'installed' } })
  render(<Market />)
  await act(async () => { fireEvent.click(document.querySelector('[data-market-skill-open-id]')!) })
  fireEvent.click(screen.getByTestId('market-install-button'))
  expect(screen.getByTestId('market-install-confirm-button')).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(screen.getByRole('button', { name: 'Back to market' }))
  const card = within(screen.getByRole('article'))
  fireEvent.click(card.getByRole('button', { name: 'Install' }))
  const dialog = within(screen.getByRole('dialog'))
  const confirm = dialog.getByTestId('market-install-confirm-button')
  expect(confirm).toBeDisabled()
  expect(card.getByTestId('security-badge-flagged')).toBeInTheDocument()
  expect(dialog.getByTestId('security-badge-flagged')).toBeInTheDocument()
  expect(dialog.getByText('@alice')).toBeInTheDocument()
  expect(dialog.getByText('Author · Verified')).toBeInTheDocument()
  fireEvent.click(confirm)
  expect(api.post).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('checkbox'))
  expect(confirm).toBeEnabled()
  const changed = { ...flagged, reviewId: 'b'.repeat(64), description: 'new content' }
  act(() => useMarketStore.setState({ detailCache: new Map([[changed.id, changed]]) }))
  expect(dialog.getByRole('checkbox')).not.toBeChecked()
  expect(confirm).toBeDisabled()
  fireEvent.click(dialog.getByRole('checkbox'))
  await act(async () => { fireEvent.click(confirm) })
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(api.post).toHaveBeenCalledWith('/api/market/install', {
    id: publisher.id, reviewId: changed.reviewId, acknowledged: true,
  }, expect.anything())
  expect(marketApi.detail).toHaveBeenCalledTimes(1)
})

it('checks a cold card before allowing install and discards the check after a server conflict', async () => {
  const latest = { ...flagged, version: '2.0', reviewId: 'c'.repeat(64) }
  useMarketStore.setState({ items: [publisher], scope: 'market' })
  vi.spyOn(marketApi, 'detail')
    .mockResolvedValueOnce({ skill: flagged, sourceStatus: { status: 'ok' } })
    .mockResolvedValueOnce({ skill: latest, sourceStatus: { status: 'ok' } })
  vi.mocked(api.post).mockRejectedValueOnce(new ApiError(409, { error: 'MARKET_REVIEW_REQUIRED' }))
  render(<Market />)
  expect(screen.getByTestId('security-badge-unknown')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Install' }))
  expect(screen.getByTestId('market-install-confirm-button')).toBeDisabled()
  await screen.findByText(/flagged this skill as potentially risky/)
  expect(api.post).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('checkbox'))
  await act(async () => { fireEvent.click(screen.getByTestId('market-install-confirm-button')) })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(useMarketStore.getState().detail?.version).toBe('2.0')
  expect(useUIStore.getState().addToast).toHaveBeenCalledWith({
    type: 'error',
    message: 'The skill’s content or security status changed. Review the details and confirm again.',
  })
  fireEvent.click(screen.getByTestId('market-install-button'))
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  expect(screen.getByTestId('market-install-confirm-button')).toBeDisabled()
  expect(api.post).toHaveBeenCalledTimes(1)
})

it('sends a stale card to the current publisher’s detail without an armed confirmation', async () => {
  const changed = { ...flagged, version: '2.0', author: { handle: 'bob' } }
  useMarketStore.setState({ items: [publisher], scope: 'market' })
  vi.spyOn(marketApi, 'detail').mockResolvedValue({ skill: changed, sourceStatus: { status: 'ok' } })
  render(<Market />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Install' })) })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(useMarketStore.getState().detail).toEqual(changed)
  fireEvent.click(screen.getByTestId('market-install-button'))
  expect(screen.getByRole('dialog')).toHaveTextContent('@bob')
  expect(screen.getByRole('dialog')).toHaveTextContent('v2.0')
  expect(screen.getByTestId('market-install-confirm-button')).toBeDisabled()
  expect(api.post).not.toHaveBeenCalled()
})

it('ignores a late card review after cancelling and reopening the same skill', async () => {
  useMarketStore.setState({ items: [publisher], scope: 'market' })
  const response = { skill: flagged, sourceStatus: { status: 'ok' as const } }
  let finish!: (value: typeof response) => void
  vi.spyOn(marketApi, 'detail')
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(response)
  render(<Market />)
  const install = screen.getByRole('button', { name: 'Install' })
  fireEvent.click(install)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await act(async () => { fireEvent.click(install) })
  fireEvent.click(screen.getByRole('checkbox'))
  await act(async () => { finish({ ...response, skill: { ...flagged, version: 'old' } }) })
  expect(screen.getByRole('checkbox')).toBeChecked()
  expect(screen.getByRole('dialog')).toHaveTextContent('v1.0')
  expect(api.post).not.toHaveBeenCalled()
})

it('opens the conflict detail when the cached release can no longer be installed', async () => {
  const blocked = { ...flagged, installState: 'not-installable' as const, notInstallableReason: 'name-conflict' as const }
  useMarketStore.setState({ items: [publisher], detailCache: new Map([[publisher.id, blocked]]) })
  render(<Market />)
  fireEvent.click(screen.getByRole('button', { name: 'Install' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByTestId('market-not-installable-reason')).toBeInTheDocument()
  expect(api.post).not.toHaveBeenCalled()
})

it('keeps a checked flagged install compatible with an older detail contract', async () => {
  const legacy = { ...flagged, reviewId: undefined }
  useMarketStore.setState({ items: [publisher], detailCache: new Map([[publisher.id, legacy]]) })
  vi.mocked(api.post).mockResolvedValue({ ok: true, skill: { ...legacy, installState: 'installed' } })
  render(<Market />)
  fireEvent.click(screen.getByRole('button', { name: 'Install' }))
  expect(screen.getByTestId('market-install-confirm-button')).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox'))
  await act(async () => { fireEvent.click(screen.getByTestId('market-install-confirm-button')) })
  expect(api.post).toHaveBeenCalledWith('/api/market/install', { id: publisher.id }, expect.anything())
})
