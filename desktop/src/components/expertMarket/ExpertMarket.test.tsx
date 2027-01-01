import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExpertMarket } from './ExpertMarket'
import { useExpertMarketStore } from '@/stores/expertMarketStore'
import { useUIStore } from '@/stores/uiStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { SETTINGS_TAB_ID, useTabStore } from '@/stores/tabStore'
import { endConnection } from '@/api/connectionLifetime'
import * as providerModels from '@/lib/providerModels'
import { expertMarketApi } from '@/api/expertMarket'
import type { ExpertCatalogResponse } from '@/api/expertMarket'

vi.mock('@/i18n', () => ({ useTranslation: () => (key: string) => key }))
vi.mock('@/api/client', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/client')>(),
  apiGetBlob: vi.fn().mockRejectedValue(new Error('no image')),
}))
vi.mock('@/api/expertMarket', () => ({
  expertMarketApi: {
    getCatalog: vi.fn(),
    getDetail: vi.fn(),
    install: vi.fn(),
    uninstall: vi.fn(),
  },
}))

const mockedApi = vi.mocked(expertMarketApi)

const catalog: ExpertCatalogResponse = {
  items: [
    {
      slug: 'alpha-expert', name: '阿尔法专家', nameEn: 'Alpha Expert', description: '写代码高手', descriptionEn: 'Coding master',
      version: '1.0', kind: 'single', iconUrl: null, categoryIds: [1], categoryId: 1,
      tags: ['编程', 'TS', '重构'], tagsEn: ['code', 'TS', 'refactor'], downloads: 10,
      openingPrompts: ['帮我写代码'], openingPromptsEn: ['Write code for me'],
      installable: true, installed: false, installedVersion: null,
    },
    {
      slug: 'beta-team', name: '贝塔团队', nameEn: 'Beta Team', description: '专家团队', descriptionEn: 'Expert team',
      version: '2.0', kind: 'team', iconUrl: 'https://api.echoflowai.cc/api/desktop-content/assets/1/content', categoryIds: [2], categoryId: 2,
      tags: ['协作'], tagsEn: ['team'], downloads: 20,
      openingPrompts: ['做项目'], openingPromptsEn: ['Build project'],
      installable: true, installed: true, installedVersion: '2.0',
    },
  ],
  categories: [
    { id: 2, slug: 'ops', nameZh: '运维', nameEn: 'Ops', sortOrder: 2 },
    { id: 1, slug: 'dev', nameZh: '研发', nameEn: 'Dev', sortOrder: 1 },
  ],
  showcases: [
    { id: 1, slug: 'scene-1', title: '场景一', titleEn: 'Scene One', subtitle: '场景副标题', subtitleEn: 'Subtitle', coverUrl: null, expertSlugs: ['alpha-expert', 'beta-team'], sortOrder: 1 },
  ],
  stale: false,
  fetchedAt: null,
}

describe('ExpertMarket', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedApi.getCatalog.mockReset()
    useExpertMarketStore.setState({
      items: [], categories: [], showcases: [], loading: false, error: null, errorCode: null, errorStatus: null,
      search: '', categoryId: null, kind: 'all', installing: new Set(), details: {}, detailLoading: new Set(),
    })
    useUIStore.setState({ pendingExpertLaunch: null, pendingSettingsTab: null })
    useTabStore.setState({ activeTabId: null })
    useSettingsStore.setState({ locale: 'zh' })
    mockedApi.getCatalog.mockResolvedValue(catalog)
    mockedApi.getDetail.mockImplementation(async (slug: string) => {
      const item = catalog.items.find(i => i.slug === slug)!
      return { expert: item, detail: { prompts: ['提示词一'], bundledSkills: [] }, installedInfo: null, conflicts: { agentNames: [], skillSlugs: [] } }
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('renders cards sorted-filtered by search, kind and category, and shows showcases', async () => {
    render(<ExpertMarket />)
    await screen.findAllByText('阿尔法专家')
    expect(screen.getAllByText('贝塔团队').length).toBeGreaterThan(0)
    expect(screen.getByText('场景一')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('expertMarket.searchLabel'), { target: { value: '阿尔法' } })
    expect(screen.getAllByText('阿尔法专家').length).toBeGreaterThan(0)
    expect(screen.queryByRole('heading', { name: '贝塔团队' })).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('expertMarket.searchLabel'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('radio', { name: 'expertMarket.kindTeam' }))
    expect(screen.getAllByText('贝塔团队').length).toBeGreaterThan(0)
    expect(screen.queryByRole('heading', { name: '阿尔法专家' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'expertMarket.kindAll' }))

    fireEvent.click(screen.getByRole('button', { name: '研发' }))
    expect(screen.getAllByText('阿尔法专家').length).toBeGreaterThan(0)
    expect(screen.queryByRole('heading', { name: '贝塔团队' })).not.toBeInTheDocument()
    const selected = screen.getByRole('button', { name: '研发', pressed: true })
    await act(async () => { fireEvent.click(selected) })
    expect(selected).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'expertMarket.categoryAll', pressed: true })).toBeEnabled()
    expect(screen.getByRole('heading', { name: '贝塔团队' })).toBeVisible()
  })

  it('opens expert detail from showcase expert chip', async () => {
    render(<ExpertMarket />)
    await screen.findByText('场景一')
    fireEvent.click(screen.getByRole('button', { name: '阿尔法专家' }))
    expect(screen.getByRole('status')).toHaveTextContent('expertMarket.loadingDetail')
    await waitFor(() => expect(mockedApi.getDetail).toHaveBeenCalledWith('alpha-expert'))
    const prompt = await screen.findByRole('button', { name: '提示词一', pressed: false })
    expect(screen.queryByText('expertMarket.loadingDetail')).toBeNull()
    fireEvent.click(prompt)
    expect(prompt).toHaveAttribute('aria-pressed', 'true')
  })

  async function openUninstall() {
    const user = userEvent.setup()
    render(<StrictMode><ExpertMarket /></StrictMode>)
    const trigger = await screen.findByRole('button', { name: '贝塔团队' })
    await user.click(trigger)
    const detail = within(screen.getByRole('dialog', { name: '贝塔团队' }))
    const prompt = await detail.findByRole('button', { name: '提示词一' })
    await user.click(prompt)
    const uninstall = detail.getByRole('button', { name: 'expertMarket.uninstall' })
    await user.click(uninstall)
    const dialog = screen.getByRole('dialog', { name: 'expertMarket.uninstallConfirmTitle' })
    const confirm = within(dialog).getByRole('button', { name: 'expertMarket.uninstall' })
    return { user, trigger, detail, prompt, uninstall, dialog, confirm }
  }

  it('keeps Tab inside the confirmation and returns to the prompt and list one Escape at a time', async () => {
    const { user, trigger, prompt, uninstall, dialog, confirm } = await openUninstall()
    const close = within(dialog).getByRole('button', { name: 'Close dialog' })
    expect(close).toHaveFocus()
    await user.tab()
    expect(within(dialog).getByRole('button', { name: 'expertMarket.cancel' })).toHaveFocus()
    await user.tab()
    expect(confirm).toHaveFocus()
    await user.tab()
    expect(close).toHaveFocus()
    await user.tab({ shift: true })
    expect(confirm).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(uninstall).toHaveFocus()
    expect(prompt).toHaveAttribute('aria-pressed', 'true')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(trigger).toHaveFocus()
    expect(mockedApi.uninstall).not.toHaveBeenCalled()
  })

  it.each(['consumed', 'composing', 'keyCode 229'])('keeps both layers for a %s Escape', async kind => {
    const { confirm } = await openUninstall()
    confirm.focus()
    const event = new KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true, isComposing: kind === 'composing',
      keyCode: kind === 'keyCode 229' ? 229 : 0,
    })
    if (kind === 'consumed') event.preventDefault()
    fireEvent(confirm, event)
    expect(screen.queryAllByRole('dialog')).toHaveLength(2)
    expect(confirm).toHaveFocus()
    expect(mockedApi.uninstall).not.toHaveBeenCalled()
  })

  it('keeps a busy uninstall modal above the detail and focuses the detail when the trigger disappears', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof expertMarketApi.uninstall>>>()
    mockedApi.uninstall.mockReturnValueOnce(pending.promise)
    const { user, detail, uninstall, dialog, confirm } = await openUninstall()
    await user.click(confirm)
    expect(confirm).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: 'expertMarket.cancel' })).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: 'Close dialog' })).toHaveFocus()
    await user.keyboard('{Escape}')
    await user.tab({ shift: true })
    expect(within(dialog).getByRole('button', { name: 'Close dialog' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(screen.getAllByRole('dialog')).toHaveLength(2)
    await act(async () => pending.resolve({ ok: true, removedAgents: [], removedSkills: [] }))
    expect(mockedApi.uninstall).toHaveBeenCalledExactlyOnceWith('beta-team')
    expect(dialog).not.toBeInTheDocument()
    expect(uninstall).not.toBeInTheDocument()
    expect(detail.getByRole('button', { name: 'Close dialog' })).toHaveFocus()
    expect(detail.getByRole('button', { name: 'expertMarket.install' })).toBeEnabled()
  })

  it('reports an uninstall failure in the detail and restores its action without retrying', async () => {
    mockedApi.uninstall.mockRejectedValueOnce(new Error('Offline'))
    const { user, detail, uninstall, confirm } = await openUninstall()
    await user.click(confirm)
    expect(await detail.findByText('expertMarket.actionFailed')).toBeVisible()
    expect(uninstall).toHaveFocus()
    expect(mockedApi.uninstall).toHaveBeenCalledExactlyOnceWith('beta-team')
  })

  it('handles 401 auth error from catalog and opens the Main card in model configuration', async () => {
    mockedApi.getCatalog.mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { status: 401, body: { error: 'EXPERT_MARKET_AUTH_REQUIRED' } }))
    render(<ExpertMarket />)
    await screen.findByText('expertMarket.authRequired')
    expect(screen.queryByText('Unauthorized')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'echoflowsihub.openMainSettings' }))
    expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    expect(useUIStore.getState().pendingSettingsTab).toBe('providers')
    useUIStore.setState({ pendingSettingsTab: null, activeSettingsTab: 'providers' })
    render(<>
      <section data-setting-title="echoflowsihub.expressName"><button>Dedicated</button></section>
      <section data-setting-title="echoflowsihub.main"><button>Main</button></section>
    </>)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Main' })).toHaveFocus())
  })

  it('keeps retry but hides local account navigation when sign-in is unavailable', async () => {
    vi.spyOn(providerModels, 'supportsSiHubSignIn').mockReturnValue(false)
    mockedApi.getCatalog.mockRejectedValueOnce(Object.assign(new Error('Denied'), { status: 403, body: { error: 'EXPERT_MARKET_AUTH_REQUIRED' } }))
    render(<ExpertMarket />)
    await screen.findByText('expertMarket.authRequired')
    expect(screen.queryByRole('button', { name: 'echoflowsihub.openMainSettings' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'expertMarket.retry' }))
    await screen.findByText('场景一')
    expect(mockedApi.getCatalog).toHaveBeenLastCalledWith(true)
  })

  it('revalidates previously cached experts before rendering another visit', async () => {
    useExpertMarketStore.setState({ items: catalog.items, showcases: catalog.showcases })
    mockedApi.getCatalog.mockRejectedValueOnce(Object.assign(new Error('Denied'), { status: 401 }))
    render(<ExpertMarket />)
    expect(screen.queryByText('场景一')).not.toBeInTheDocument()
    await screen.findByText('expertMarket.authRequired')
    expect(screen.queryByText('贝塔团队')).not.toBeInTheDocument()
  })

  it('discards a previous connection’s pending catalog after switching hosts', async () => {
    const first = Promise.withResolvers<ExpertCatalogResponse>()
    mockedApi.getCatalog.mockReturnValueOnce(first.promise).mockRejectedValueOnce(Object.assign(new Error('Denied'), { status: 401 }))
    render(<ExpertMarket />)
    await waitFor(() => expect(mockedApi.getCatalog).toHaveBeenCalled())
    await act(async () => {
      endConnection()
      first.resolve(catalog)
    })
    await screen.findByText('expertMarket.authRequired')
    expect(screen.queryByText('场景一')).not.toBeInTheDocument()
  })

  it('a denied action from a closed visit cannot empty the next catalog', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof expertMarketApi.install>>>()
    mockedApi.install.mockReturnValueOnce(pending.promise)
    const view = render(<ExpertMarket />)
    fireEvent.click(await screen.findByRole('button', { name: 'expertMarket.install' }))
    view.unmount()
    render(<ExpertMarket />)
    await screen.findByText('场景一')
    await act(async () => pending.reject(Object.assign(new Error('Denied'), { status: 401 })))
    expect(screen.getByText('场景一')).toBeInTheDocument()
    expect(screen.queryByText('expertMarket.authRequired')).not.toBeInTheDocument()
  })

  it.each(['detail', 'install', 'detail install'])('offers Main sign-in on denied %s and hides the previous content', async action => {
    const error = Object.assign(new Error('Denied'), { status: 403, body: { error: 'EXPERT_MARKET_AUTH_REQUIRED' } })
    render(<ExpertMarket />)
    await screen.findByText('场景一')
    if (action === 'detail') mockedApi.getDetail.mockRejectedValueOnce(error)
    if (action !== 'install') fireEvent.click(screen.getAllByRole('button', { name: 'expertMarket.details' })[0]!)
    if (action !== 'detail') {
      if (action === 'detail install') await screen.findByText('提示词一')
      mockedApi.install.mockRejectedValueOnce(error)
      fireEvent.click(screen.getAllByRole('button', { name: 'expertMarket.install' }).pop()!)
    }
    await screen.findByText('expertMarket.authRequired')
    expect(screen.getByRole('button', { name: 'echoflowsihub.openMainSettings' })).toBeEnabled()
    expect(screen.queryByText('场景一')).not.toBeInTheDocument()
    expect(screen.queryByText('提示词一')).not.toBeInTheDocument()
    expect(screen.queryByText('Denied')).not.toBeInTheDocument()
  })

  it('installs from card and handles AGENT_NAME_CONFLICT 409 in detail modal', async () => {
    render(<ExpertMarket />)
    await screen.findAllByText('阿尔法专家')
    mockedApi.install.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409, body: { error: 'AGENT_NAME_CONFLICT', agentNames: ['alpha-expert'] } }))

    const installButtons = screen.getAllByRole('button', { name: 'expertMarket.install' })
    fireEvent.click(installButtons[0]!)
    await screen.findAllByRole('alert')
    expect(useExpertMarketStore.getState().installing.has('alpha-expert')).toBe(false)

    // Now detail modal conflict listing
    fireEvent.click(screen.getAllByRole('button', { name: 'expertMarket.details' })[0]!)
    await screen.findByText('提示词一')
    mockedApi.install.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409, body: { error: 'AGENT_NAME_CONFLICT', agentNames: ['alpha-expert'] } }))
    fireEvent.click(screen.getAllByRole('button', { name: 'expertMarket.install' }).pop()!)
    await screen.findByText('alpha-expert')
  })

  it('writes pendingExpertLaunch and requests new draft when Use expert clicked', async () => {
    render(<ExpertMarket />)
    await screen.findAllByText('贝塔团队')
    fireEvent.click(screen.getAllByRole('button', { name: 'expertMarket.useExpert' })[0]!)
    const state = useUIStore.getState()
    expect(state.pendingExpertLaunch?.agentType).toBe('beta-team')
    expect(state.pendingExpertLaunch?.prompt).toBeTruthy()
    expect(state.newSessionDraft).not.toBeNull()
  })
})
