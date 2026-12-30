import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom'
import { InstalledSkills } from '@/pages/InstalledSkills'
import { useSkillStore } from '@/stores/skillStore'
import { useMarketStore } from '@/stores/marketStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { api, ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import { marketApi } from '@/api/market'
import * as clipboard from '@/lib/clipboard'
import * as desktopRuntime from '@/lib/desktopRuntime'
import type { SkillDetail } from '@/types/skill'

vi.mock('@/components/markdown/MarkdownRenderer', () => ({ MarkdownRenderer: () => <div /> }))
vi.mock('@/components/chat/CodeViewer', () => ({ CodeViewer: () => <div /> }))

const originalClearSelection = useSkillStore.getState().clearSelection
const fetchSkills = vi.fn()
const confirmation = { dirName: 'example', instanceId: 'a'.repeat(64) }
const detail: SkillDetail = {
  meta: { name: 'example', displayName: 'Example skill', description: 'Reusable workflow', source: 'user', rootFlavor: 'claude', userInvocable: true, hasDirectory: true, contentLength: 24 },
  tree: [], files: [], skillRoot: '/fixture/example',
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(marketApi, 'uninstall')
  vi.spyOn(api, 'post').mockResolvedValue({ ok: true, removedPath: detail.skillRoot, skill: null })
  vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
  useSettingsStore.setState({ locale: 'en' })
  useSessionStore.setState({ sessions: [], activeSessionId: null })
  useUIStore.setState({ pendingSettingsTab: null })
  useSkillStore.setState({ skills: [detail.meta], selectedSkill: null, selectedSkillContext: null, selectedSkillReturnTab: 'skills', isLoading: false, isDetailLoading: false, error: null, clearSelection: originalClearSelection, fetchSkills })
})

afterEach(() => {
  vi.restoreAllMocks()
})

function selectSkill(selected = detail, context = '') {
  act(() => useSkillStore.setState({ selectedSkill: selected, selectedSkillContext: context }))
}

describe('InstalledSkills', () => {
  it('starts at a compact searchable list and clears stale Settings detail', () => {
    selectSkill()
    render(<InstalledSkills />)
    expect(useSkillStore.getState().selectedSkill).toBeNull()
    expect(screen.getByRole('searchbox')).toBeInTheDocument()
    expect(screen.queryByText('Browse installed skills')).not.toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'missing' } })
    expect(screen.queryByText('Example skill')).not.toBeInTheDocument()
  })

  it('returns to its own list even if selection originated from plugins', () => {
    render(<InstalledSkills />)
    selectSkill()
    act(() => useSkillStore.setState({ selectedSkillReturnTab: 'plugins' }))
    fireEvent.click(screen.getByRole('button', { name: /back/i }))
    expect(screen.getByRole('searchbox')).toBeInTheDocument()
    expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  })

  it('uses the current project and clears its selection when the project changes', () => {
    useSessionStore.setState({ activeSessionId: 'a', sessions: [{ id: 'a', workDir: '/fixture/project' } as never] })
    const view = render(<InstalledSkills />)
    expect(fetchSkills).toHaveBeenCalledWith('/fixture/project')
    selectSkill(detail, '/fixture/project')
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    act(() => useSessionStore.setState({ activeSessionId: null }))
    expect(screen.getByRole('searchbox')).toBeInTheDocument()
    expect(useSkillStore.getState().selectedSkill).toBeNull()
    view.unmount()
    expect(useSkillStore.getState().isDetailLoading).toBe(false)
  })

  it.each(['', '/fixture/project'])('skill connection lifetime reloads the same cwd "%s" and replaces a pending detail', async cwd => {
    vi.spyOn(desktopRuntime, 'isDesktopRuntime').mockReturnValue(true)
    if (cwd) useSessionStore.setState({ activeSessionId: 'a', sessions: [{ id: 'a', workDir: cwd } as never] })
    useSkillStore.setState(useSkillStore.getInitialState())
    const first = { ...detail.meta, displayName: 'First host' }
    const second = { ...detail.meta, displayName: 'Second host' }
    const last = { ...detail.meta, displayName: 'Current host' }
    let complete!: () => void
    const pending = new Promise(resolve => {
      complete = () => resolve({ detail: { ...detail, meta: second } })
    })
    const get = vi.spyOn(api, 'get').mockResolvedValue({ skills: [] })
      .mockResolvedValueOnce({ skills: [first] })
      .mockResolvedValueOnce({ skills: [second] })
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce({ skills: [last] })
      .mockResolvedValueOnce({ detail: { ...detail, meta: last } })
    render(<InstalledSkills />)
    expect(await screen.findByText('First host')).toBeInTheDocument()
    await act(async () => endConnection())
    const path = cwd ? '/api/skills?cwd=' + encodeURIComponent(cwd) : '/api/skills'
    expect(get.mock.calls.map(([url]) => url)).toEqual([path, path])
    expect(get.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    expect(screen.queryByText('First host')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Second host/ }))
    await act(async () => endConnection())
    await act(async () => complete())
    expect(get.mock.calls[2]?.[1]?.signal?.aborted).toBe(true)
    expect(get.mock.calls[3]?.[0]).toBe(path)
    expect(screen.queryByText('Second host')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Current host/ }))
    expect(await screen.findByRole('heading', { name: 'Current host' })).toBeInTheDocument()
    expect(useSkillStore.getState().selectedSkillContext).toBe(cwd)
    expect(get.mock.calls[4]?.[1]?.signal?.aborted).toBe(false)
  })

  it('uninstalls a market skill through the existing confirmation flow and refreshes its project', async () => {
    useSessionStore.setState({ activeSessionId: 'a', sessions: [{ id: 'a', workDir: '/fixture/project' } as never] })
    render(<InstalledSkills />)
    selectSkill({ ...detail, localUninstall: confirmation, marketMeta: {
      id: 'skillhub:example', slug: 'example', source: 'skillhub', installedAt: '2026-09-14',
    } }, '/fixture/project')
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    expect(api.post).not.toHaveBeenCalled()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' }))
    expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/market/uninstall-local', confirmation, expect.anything())
    await waitFor(() => expect(screen.getByRole('searchbox')).toBeInTheDocument())
    expect(fetchSkills).toHaveBeenLastCalledWith('/fixture/project')
  })

  it('refreshes the current project after a token-confirmed local uninstall', async () => {
    useSessionStore.setState({ activeSessionId: 'a', sessions: [{ id: 'a', workDir: '/fixture/project' } as never] })
    render(<InstalledSkills />)
    const marketMeta = { id: 'clawhub:example', source: 'clawhub', slug: 'example', installedAt: '2026-09-14' }
    const marketUninstallToken = 'a'.repeat(64)
    selectSkill({ ...detail, marketMeta, marketUninstallToken }, '/fixture/project')
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    expect(marketApi.uninstall).not.toHaveBeenCalled()
    expect(api.post).not.toHaveBeenCalled()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' }))
    await waitFor(() => expect(marketApi.uninstall).toHaveBeenCalledWith(marketMeta.id, {
      local: true, uninstallToken: marketUninstallToken,
    }))
    await waitFor(() => expect(screen.getByRole('searchbox')).toBeInTheDocument())
    expect(fetchSkills).toHaveBeenLastCalledWith('/fixture/project')
  })

  const legacy = { id: 'clawhub:example', slug: 'example', source: 'clawhub', installedAt: '2026-09-14' }
  const alice = { ...detail, marketMeta: { ...legacy, owner: 'alice' }, localUninstall: confirmation }
  const bob = { ...detail, marketMeta: { ...legacy, owner: 'bob' }, localUninstall: { ...confirmation, instanceId: 'b'.repeat(64) } }

  it('skill connection lifetime revokes a local confirmation when the same path changes host', () => {
    render(<InstalledSkills />)
    selectSkill(alice)
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    expect(screen.getByRole('dialog')).toHaveTextContent(detail.skillRoot)
    act(() => endConnection())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('skill connection lifetime discards a late local uninstall after a host round trip', async ({ onTestFinished }) => {
    const previous = useMarketStore.getState()
    onTestFinished(() => useMarketStore.setState(previous))
    let finish!: () => void
    vi.mocked(api.post).mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ ok: true, removedPath: detail.skillRoot })
    }))
    render(<InstalledSkills />)
    selectSkill(alice)
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' }))
    const signal = vi.mocked(api.post).mock.calls[0]?.[2]?.signal
    act(() => {
      endConnection()
      endConnection()
    })
    const installedInfo = { owner: 'alice', dirName: 'example', version: '2' }
    useMarketStore.setState({ items: [{
      id: legacy.id, source: 'clawhub', slug: 'example', author: { handle: 'alice' }, name: 'Example', summary: '',
      tags: [], stats: { downloads: 1 }, securityStatus: 'benign', installState: 'installed', installedInfo,
    }] })
    await act(async () => { finish() })
    expect(signal?.aborted).toBe(true)
    expect(useMarketStore.getState().items[0]?.installedInfo).toEqual(installedInfo)
    expect(useUIStore.getState().addToast).not.toHaveBeenCalled()
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it('requires a local directory confirmation for a legacy ClawHub install without guessing an owner', async () => {
    render(<InstalledSkills />)
    selectSkill({ ...detail, marketMeta: legacy, localUninstall: confirmation })
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('This older installation has no publisher on record.')
    expect(dialog).toHaveTextContent(detail.skillRoot)
    expect(dialog).not.toHaveTextContent('@')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(api.post).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' }))
    expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/market/uninstall-local', confirmation, expect.anything())
    await waitFor(() => expect(useSkillStore.getState().selectedSkill).toBeNull())
  })

  it.each([legacy, alice.marketMeta, { ...legacy, source: 'skillhub', id: 'skillhub:example' }])(
    'keeps the detail readable and warns about an older host without local confirmation for $id', marketMeta => {
      render(<InstalledSkills />)
      selectSkill({ ...detail, marketMeta })
      expect(screen.getByText('Example skill')).toBeInTheDocument()
      expect(screen.getByText('Uninstall skill')).toBeInTheDocument()
      expect(screen.getByText(/incompatible host protocol/i)).toBeInTheDocument()
      expect(screen.queryByTestId('local-skill-uninstall-button')).toBeNull()
      expect(api.post).not.toHaveBeenCalled()
    },
  )

  it('keeps a market copy without proof inspectable with a copyable local path', async () => {
    const copy = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
    render(<InstalledSkills />)
    selectSkill({ ...detail, marketMeta: legacy })
    expect(screen.getByText(detail.skillRoot)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Copy path' }))
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeVisible()
    expect(copy).toHaveBeenCalledExactlyOnceWith(detail.skillRoot)
    expect(screen.queryByRole('button', { name: 'Uninstall' })).toBeNull()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('never uses a local confirmation for a different directory', () => {
    render(<InstalledSkills />)
    selectSkill({ ...alice, localUninstall: { ...confirmation, dirName: 'other' } })
    expect(screen.queryByTestId('local-skill-uninstall-button')).toBeNull()
    expect(api.post).not.toHaveBeenCalled()
  })

  it.each([[409, /version changed/i], [405, /incompatible host protocol/i]] as const)(
    'keeps the selection on HTTP %s without retrying the unconditional route', async (status, message) => {
      vi.mocked(api.post).mockRejectedValueOnce(new ApiError(status, { error: 'fixture' }))
      render(<InstalledSkills />)
      selectSkill(alice)
      fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
      await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' })) })
      expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/market/uninstall-local', confirmation, expect.anything())
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(useSkillStore.getState().selectedSkill).toBe(alice)
      expect(useUIStore.getState().addToast).toHaveBeenCalledWith({ type: 'error', message: expect.stringMatching(message) })
    },
  )

  it('drops an open confirmation when an identical skill is reinstalled', () => {
    render(<InstalledSkills />)
    selectSkill(alice)
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    selectSkill({ ...alice, localUninstall: bob.localUninstall })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('discards a stale confirmation and does not clear a new selection after removal', async () => {
    let finish!: () => void
    vi.mocked(api.post).mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ ok: true, removedPath: detail.skillRoot, skill: null })
    }))
    render(<InstalledSkills />)
    selectSkill(alice)
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    selectSkill(bob)
    expect(screen.queryByRole('dialog')).toBeNull()
    selectSkill(alice)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    act(() => {
      useSkillStore.getState().clearSelection()
      useSkillStore.setState({ selectedSkill: alice, selectedSkillContext: '' })
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    expect(screen.getByRole('dialog')).toHaveTextContent('@alice')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' }))
    expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/market/uninstall-local', confirmation, expect.anything())
    selectSkill(bob)
    fetchSkills.mockClear()
    await act(async () => { finish() })
    expect(useSkillStore.getState().selectedSkill).toBe(bob)
    expect(fetchSkills).not.toHaveBeenCalled()
  })

  it('binds local removal to the inspected files and drops confirmation when selection changes', async () => {
    render(<InstalledSkills />)
    const marketMeta = { id: 'clawhub:example', source: 'clawhub', slug: 'example' }
    const selected = { ...detail, marketMeta, marketUninstallToken: 'a'.repeat(64) }
    selectSkill(selected)
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    selectSkill({ ...selected, marketUninstallToken: 'b'.repeat(64) })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' }))
    await waitFor(() => expect(marketApi.uninstall).toHaveBeenCalledWith(marketMeta.id, {
      local: true, uninstallToken: 'b'.repeat(64),
    }))
    expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/market/uninstall', {
      id: marketMeta.id, local: true, uninstallToken: 'b'.repeat(64),
    }, expect.anything())
  })

  it('does not retry an expired host instance with the file token when both are available', async () => {
    const selected = { ...alice, marketUninstallToken: 'c'.repeat(64) }
    vi.mocked(api.post).mockRejectedValueOnce(new ApiError(409, { error: 'MARKET_NOT_MANAGED' }))
    render(<InstalledSkills />)
    selectSkill(selected)
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' })) })
    expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/market/uninstall-local', confirmation, expect.anything())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(useSkillStore.getState().selectedSkill).toBe(selected)
    expect(useUIStore.getState().addToast).toHaveBeenCalledWith({ type: 'error', message: expect.stringMatching(/version changed/i) })
  })

  it.each(['CONFLICT', 'MARKET_NOT_MANAGED'])('requires a fresh local check and separate confirmation after %s', async code => {
    useSessionStore.setState({ activeSessionId: 'a', sessions: [{ id: 'a', workDir: '/fixture/project' } as never] })
    vi.mocked(api.post).mockRejectedValueOnce(new ApiError(409, { error: code }))
    const read = vi.spyOn(api, 'get').mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ detail: bob })
    render(<InstalledSkills />)
    selectSkill({ ...alice, marketUninstallToken: 'c'.repeat(64) }, '/fixture/project')
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' })) })
    expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/market/uninstall-local', confirmation, expect.anything())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTestId('local-skill-uninstall-button')).toBeNull()
    expect(screen.getByText(detail.skillRoot)).toBeVisible()
    const check = screen.getByRole('button', { name: 'Check again' })
    expect(check).toHaveAccessibleDescription(/version changed/i)

    await act(async () => { fireEvent.click(check) })
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load skill details')
    expect(screen.queryByTestId('local-skill-uninstall-button')).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check again' })) })
    expect(read).toHaveBeenLastCalledWith('/api/skills/detail?source=user&name=example&cwd=%2Ffixture%2Fproject', expect.anything())
    expect(screen.getByText('@bob')).toBeVisible()
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    expect(screen.getByRole('dialog')).toHaveTextContent('@bob')
    expect(api.post).toHaveBeenCalledTimes(1)
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' })) })
    expect(api.post).toHaveBeenCalledTimes(2)
    expect(api.post).toHaveBeenLastCalledWith('/api/market/uninstall-local', bob.localUninstall, expect.anything())
    expect(marketApi.uninstall).not.toHaveBeenCalled()
  })

  it('requires the local confirmation even if a host returned a market marker', () => {
    render(<InstalledSkills />)
    selectSkill({ ...detail, marketMeta: { id: 'clawhub:example', source: 'clawhub', slug: 'example' } })
    expect(screen.queryByTestId('local-skill-uninstall-button')).not.toBeInTheDocument()
    expect(marketApi.uninstall).not.toHaveBeenCalled()
  })

  it('never offers arbitrary deletion for non-market skills', () => {
    render(<InstalledSkills />)
    selectSkill()
    expect(screen.queryByTestId('local-skill-uninstall-button')).not.toBeInTheDocument()
  })
})
