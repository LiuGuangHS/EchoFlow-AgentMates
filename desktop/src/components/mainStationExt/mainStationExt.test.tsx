import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const apiMocks = vi.hoisted(() => ({
  listConnectors: vi.fn(),
  getConnector: vi.fn(),
  installConnector: vi.fn(),
  listHomeScenes: vi.fn(),
  listPlaybooks: vi.fn(),
  preparePlaybook: vi.fn(),
}))

vi.mock('@/api/mainStationExt', () => ({ mainStationExtApi: apiMocks }))
vi.mock('@/i18n', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/i18n')>()
  return {
    ...mod,
    useTranslation: () => (key: string, params?: Record<string, string | number>) =>
      params ? `${key}(${Object.values(params).join(',')})` : key,
  }
})
vi.mock('@/pages/Connectors', () => ({ Connectors: () => <div data-testid="plugins-catalog" /> }))
vi.mock('@/pages/Market', () => ({ Market: () => <div data-testid="skills-market" /> }))
vi.mock('@/pages/InstalledSkills', () => ({ InstalledSkills: () => <div data-testid="installed-skills" /> }))
vi.mock('@/components/plugins/MarketplaceBrowser', () => ({ MarketplaceBrowser: () => <div data-testid="legacy-marketplace" /> }))

import { ConnectorMarket } from './ConnectorMarket'
import { ScenePlaybookMarket } from './ScenePlaybookMarket'
import { ExtensionMarket } from '@/pages/ExtensionMarket'
import { useUIStore } from '@/stores/uiStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { SETTINGS_TAB_ID, useTabStore } from '@/stores/tabStore'
import { ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'

beforeEach(() => {
  vi.clearAllMocks()
  useSettingsStore.setState({ locale: 'zh' })
  useUIStore.setState({ pendingSceneDraft: null, newSessionDraft: null, toasts: [], activeView: 'code', pendingSettingsTab: null })
  useTabStore.setState({ activeTabId: null })
  apiMocks.listConnectors.mockResolvedValue({
    stale: false,
    items: [
      { slug: 'notion', name: 'Notion', nameEn: 'Notion', description: '文档工具', descriptionEn: 'Docs' },
      { slug: 'github', name: 'GitHub', nameEn: 'GitHub', description: '代码托管', descriptionEn: 'Code hosting' },
    ],
  })
  apiMocks.getConnector.mockResolvedValue({
    slug: 'notion', name: 'Notion', mcpName: 'notion', transport: 'http', authMode: 'token',
    requiresToken: true, requiresOAuth: false, previewConfig: {}, warnings: [],
  })
  apiMocks.installConnector.mockResolvedValue({ ok: true, mcpName: 'notion', scope: 'user', warnings: [] })
  apiMocks.listHomeScenes.mockResolvedValue({
    stale: false,
    scenes: [{ id: 1, slug: 'writing', name: '写作', nameEn: 'Writing', prompts: [{ title: '润色', prompt: '帮我润色这段话' }] }],
  })
  apiMocks.listPlaybooks.mockResolvedValue({
    stale: false,
    items: [{ id: 42, slug: 'landing', title: '落地页', titleEn: 'Landing', description: '产品页', descriptionEn: 'Product page', initPrompt: '做页面', initPromptEn: '', experts: [] }],
  })
  apiMocks.preparePlaybook.mockResolvedValue({
    prompt: '做页面\n\n参考文件：/tmp/internal/playbooks/42-abc.html',
    referencePath: '/tmp/internal/playbooks/42-abc.html',
    artifactType: 'html',
  })
})

afterEach(() => {
  cleanup()
})

describe('ConnectorMarket', () => {
  it.each(['list', 'detail', 'direct install', 'token install'])('offers Main settings for denied connector %s', async phase => {
    const denied = new ApiError(403, { error: 'MAIN_STATION_AUTH_REQUIRED' })
    if (phase === 'list') apiMocks.listConnectors.mockRejectedValue(new ApiError(401, {}))
    if (phase === 'detail') apiMocks.getConnector.mockRejectedValueOnce(denied)
    if (phase === 'direct install') apiMocks.getConnector.mockResolvedValueOnce({ slug: 'notion', authMode: 'none' })
    if (phase.endsWith('install')) apiMocks.installConnector.mockRejectedValueOnce(denied)
    render(<ConnectorMarket />)
    if (phase !== 'list') {
      await screen.findByText('Notion')
      fireEvent.click(screen.getAllByRole('button', { name: 'mainStationExt.install' })[0]!)
    }
    if (phase === 'token install') {
      fireEvent.change(await screen.findByLabelText('mainStationExt.tokenLabel'), { target: { value: 'fake-token' } })
      fireEvent.click(screen.getByRole('button', { name: 'mainStationExt.confirmInstall' }))
    }
    await screen.findByText('mainStationExt.authRequired')
    expect(screen.queryByLabelText('mainStationExt.tokenLabel')).not.toBeInTheDocument()
    expect(screen.queryByText('Notion')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'mainStationExt.retry' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'echoflowsihub.openMainSettings' }))
    expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    expect(useUIStore.getState().pendingSettingsTab).toBe('providers')
    cleanup()
    endConnection()
  })

  it('keeps desktop-only denials distinct from account authorization failures', async () => {
    apiMocks.listConnectors.mockRejectedValue(new ApiError(403, { error: 'desktop_only' }))
    render(<ConnectorMarket />)
    await screen.findByText('mainStationExt.desktopOnly')
    expect(screen.queryByRole('button', { name: 'echoflowsihub.openMainSettings' })).not.toBeInTheDocument()
  })

  it('renders connectors and installs token connector through the token modal', async () => {
    render(<ConnectorMarket />)
    await screen.findByText('Notion')
    expect(screen.getByText('GitHub')).toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: 'mainStationExt.install' })[0]!)
    const input = await screen.findByLabelText('mainStationExt.tokenLabel')
    fireEvent.change(input, { target: { value: 'my-secret-token' } })
    fireEvent.click(screen.getByRole('button', { name: 'mainStationExt.confirmInstall' }))

    await waitFor(() => {
      expect(apiMocks.installConnector).toHaveBeenCalledWith('notion', { tokenValue: 'my-secret-token' })
    })
  })

  it('shows install error inside the token modal and oauth hint without calling install', async () => {
    apiMocks.installConnector.mockRejectedValueOnce(new ApiError(409, { error: 'CONNECTOR_MCP_CONFLICT' }))
    render(<ConnectorMarket />)
    await screen.findByText('Notion')
    fireEvent.click(screen.getAllByRole('button', { name: 'mainStationExt.install' })[0]!)
    const input = await screen.findByLabelText('mainStationExt.tokenLabel')
    fireEvent.change(input, { target: { value: 'tok' } })
    fireEvent.click(screen.getByRole('button', { name: 'mainStationExt.confirmInstall' }))
    await screen.findByText('mainStationExt.installConflict')

    apiMocks.getConnector.mockResolvedValueOnce({
      slug: 'notion', name: 'Notion', mcpName: 'notion', transport: 'http', authMode: 'oauth',
      requiresToken: false, requiresOAuth: true, previewConfig: {}, warnings: [],
    })
    apiMocks.installConnector.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'mainStationExt.cancel' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'mainStationExt.install' })[0]!)
    await waitFor(() => {
      expect(useUIStore.getState().toasts.some(toast => toast.message === 'mainStationExt.oauthHint')).toBe(true)
    })
    expect(apiMocks.installConnector).not.toHaveBeenCalled()
  })

  it('installs non-token connectors directly after detail check', async () => {
    apiMocks.getConnector.mockResolvedValueOnce({
      slug: 'github', name: 'GitHub', mcpName: 'github', transport: 'stdio', authMode: 'none',
      requiresToken: false, requiresOAuth: false, commandAvailable: true, previewConfig: {}, warnings: [],
    })
    render(<ConnectorMarket />)
    await screen.findByText('GitHub')
    fireEvent.click(screen.getAllByRole('button', { name: 'mainStationExt.install' })[1]!)
    await waitFor(() => {
      expect(apiMocks.installConnector).toHaveBeenCalledWith('github', {})
    })
  })
})

describe('ScenePlaybookMarket and ExtensionMarket tabs', () => {
  it.each(['scenes', 'playbooks', 'prepare'])('offers Main settings on denied %s without drafting', async phase => {
    const denied = new ApiError(401, { error: 'MAIN_STATION_AUTH_REQUIRED' })
    if (phase === 'scenes') apiMocks.listHomeScenes.mockRejectedValue(denied)
    if (phase === 'playbooks') apiMocks.listPlaybooks.mockRejectedValue(denied)
    if (phase === 'prepare') apiMocks.preparePlaybook.mockRejectedValueOnce(denied)
    render(<ScenePlaybookMarket />)
    if (phase === 'prepare') fireEvent.click(await screen.findByRole('button', { name: 'mainStationExt.makeSimilar' }))
    await screen.findByText('mainStationExt.authRequired')
    expect(screen.getByRole('button', { name: 'echoflowsihub.openMainSettings' })).toBeEnabled()
    expect(screen.queryByText('落地页')).not.toBeInTheDocument()
    expect(useUIStore.getState().pendingSceneDraft).toBeNull()
    expect(useUIStore.getState().newSessionDraft).toBeNull()
  })

  it('ignores a prepared draft returned by the previous connection', async () => {
    const result = Promise.withResolvers<{ prompt: string }>()
    apiMocks.preparePlaybook.mockReturnValueOnce(result.promise)
    render(<ScenePlaybookMarket />)
    fireEvent.click(await screen.findByRole('button', { name: 'mainStationExt.makeSimilar' }))
    await act(async () => {
      endConnection()
      result.resolve({ prompt: 'old prompt' })
    })
    expect(useUIStore.getState().pendingSceneDraft).toBeNull()
    expect(useUIStore.getState().newSessionDraft).toBeNull()
  })

  it('seeds new-session draft from playbook prepare without auto-sending', async () => {
    render(<ScenePlaybookMarket />)
    await screen.findByText('落地页')
    fireEvent.click(screen.getByRole('button', { name: 'mainStationExt.makeSimilar' }))

    await waitFor(() => {
      expect(apiMocks.preparePlaybook).toHaveBeenCalledWith(42)
      expect(useUIStore.getState().pendingSceneDraft?.text).toContain('/tmp/internal/playbooks/42-abc.html')
      expect(useUIStore.getState().newSessionDraft).not.toBeNull()
    })
  })

  it('seeds scene prompt directly and switches ExtensionMarket to new tabs', async () => {
    render(<ExtensionMarket />)
    fireEvent.click(screen.getByRole('radio', { name: 'mainStationExt.tabScenes' }))
    await screen.findAllByText('帮我润色这段话')
    fireEvent.click(screen.getByRole('button', { name: 'mainStationExt.usePrompt' }))
    expect(useUIStore.getState().pendingSceneDraft?.text).toBe('帮我润色这段话')
    cleanup()
    render(<ExtensionMarket />)
    fireEvent.click(screen.getByRole('radio', { name: 'mainStationExt.tabConnectors' }))
    await screen.findByText('Notion')
  })
})
