import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import registration from '../../../../src/server/__tests__/fixtures/echoflowsihub-oauth-app.json'
import { ApiError, setBaseUrl } from '@/api/client'
import { echoflowApi } from '@/api/echoflow'
import { modelsApi } from '@/api/models'
import { translate } from '@/i18n'
import { useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { EchoFlowAPIOfficialLogin } from './EchoFlowAPIOfficialLogin'

vi.mock('@/api/echoflow')
const hostMocks = vi.hoisted(() => ({
  openLogin: vi.fn(),
  checkLogin: vi.fn(),
  reopenLoginBrowser: vi.fn(),
  onEchoFlowSiHubBrowserOpened: vi.fn(),
  onEchoFlowSiHubSyncFailed: vi.fn(),
  cancelLogin: vi.fn(),
  signOut: vi.fn(),
  whenAccountRestored: vi.fn(),
  isDesktop: true,
  echoFlowAccount: true,
}))
vi.mock('@/lib/desktopHost', async importOriginal => {
  const { browserHost } = await import('@/lib/desktopHost/browserHost')
  return {
    ...await importOriginal<typeof import('@/lib/desktopHost')>(),
    getDesktopHost: () => ({
      ...browserHost,
      isDesktop: hostMocks.isDesktop,
      capabilities: { ...browserHost.capabilities, echoFlowAccount: hostMocks.echoFlowAccount },
      echoFlow: hostMocks,
    }),
  }
})

const L = (key: Parameters<typeof translate>[1]) => translate('en', key)
const redirectUri = registration.redirect_uri
const redirectOrigin = new URL(redirectUri).origin

function authorizationUrl(state: string) {
  const url = new URL('https://expapi.echoflowai.cc/app-oauth/authorize')
  url.search = new URLSearchParams({
    client_id: 'app_81d7e757b3248c5a7a2c', response_type: 'code',
    redirect_uri: redirectUri, state,
    scope: 'profile email channel:read usage:read balance:read offline_access',
    code_challenge_method: 'S256', code_challenge: 'x'.repeat(43),
  }).toString()
  return url.href
}

const signIn = () => screen.getByRole('button', { name: L('echoflowsihub.signIn') })
function more() {
  fireEvent.click(screen.getByRole('button', {
    name: translate('en', 'echoflowsihub.more', { name: L('echoflowsihub.expressName') }),
  }))
}

const account = { loggedIn: true, subject: 'u_7', bindingId: 'owner', name: 'OAuth user', expiresAt: 99999 } as const
const channel = {
  id: 'saved', name: 'EchoFlow SiHub', presetId: 'echoflowsihub', apiKey: '',
  baseUrl: 'https://fixture.invalid', apiFormat: 'openai_responses' as const,
  models: { main: 'gpt-5.5', sonnet: '', haiku: '', opus: '' },
  credentialSource: {
    kind: 'echoflowsihub-app-oauth' as const, subject: account.subject, bindingId: account.bindingId,
    models: [{ id: 'gpt-5.5', protocol: 'openai_responses' as const }],
  },
}

describe('SiHubDedicatedLogin', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.spyOn(window, 'open').mockReturnValue(null)
    useSettingsStore.setState({ locale: 'en' })
    hostMocks.isDesktop = true
    hostMocks.echoFlowAccount = true
    hostMocks.checkLogin.mockResolvedValue(undefined)
    hostMocks.reopenLoginBrowser.mockResolvedValue(true)
    hostMocks.onEchoFlowSiHubBrowserOpened.mockResolvedValue(vi.fn())
    hostMocks.onEchoFlowSiHubSyncFailed.mockResolvedValue(vi.fn())
    hostMocks.cancelLogin.mockResolvedValue(undefined)
    hostMocks.signOut.mockResolvedValue(undefined)
    hostMocks.whenAccountRestored.mockResolvedValue(false)
    vi.mocked(echoflowApi.personalKeys).mockResolvedValue({ keys: [] })
    vi.mocked(echoflowApi.freeTier).mockResolvedValue({ status: {
      signedIn: false, ready: false, enabled: false, freeModels: [], chatFreeModels: [],
    } })
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue({ loggedIn: false })
    vi.mocked(echoflowApi.echoflowsihubLogout).mockResolvedValue({ revoked: true })
    vi.mocked(echoflowApi.echoflowsihubBrowserCancel).mockResolvedValue({ ok: true })
    vi.mocked(echoflowApi.echoflowsihubSync).mockResolvedValue({ models: channel.credentialSource.models })
    vi.mocked(echoflowApi.getAccounts).mockResolvedValue({ account: null, accounts: { main: null, dedicated: null } })
    setBaseUrl('http://127.0.0.1:3456')
    useProviderStore.setState({ providers: [channel], activeId: null, hasLoadedProviders: true })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
    useProviderStore.setState(useProviderStore.getInitialState(), true)
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  })

  it('keeps independent entry points without provisioning either account on mount', async () => {
    render(<EchoFlowAPIOfficialLogin onStart={vi.fn()} />)
    expect(await screen.findByRole('region', { name: L('echoflowsihub.expressName') })).toBeVisible()
    const main = within(screen.getByRole('region', { name: L('echoflowsihub.main') }))
    expect(main.getByRole('button', { name: L('echoflowsihub.signInFree') })).toBeVisible()
    expect(signIn()).toBeVisible()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByText(L('echoflowsihub.permissions'))).toBeVisible()
    expect(echoflowApi.startDesktopAuth).not.toHaveBeenCalled()
    expect(echoflowApi.personalKeys).not.toHaveBeenCalled()
    expect(echoflowApi.freeTier).not.toHaveBeenCalled()
    expect(echoflowApi.createFreeProvider).not.toHaveBeenCalled()
  })

  it.each([
    ['not_configured', 'echoflowsihub.notConfigured'],
    ['handoff_not_configured', 'echoflowsihub.handoffNotConfigured'],
    ['browser_unavailable', 'echoflowsihub.browserUnavailable'],
    ['invalid_redirect_uri', 'echoflowsihub.invalidRedirect'],
    ['no_models', 'echoflowsihub.noModels'],
    ['timeout', 'echoflowsihub.timeout'],
  ] as const)('shows actionable OAuth configuration feedback on %s', async (result, key) => {
    hostMocks.openLogin.mockResolvedValueOnce(result)
    const reload = vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockResolvedValue(undefined)
    const start = vi.fn()
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    fireEvent.click(signIn())
    expect(await screen.findByRole('alert')).toHaveTextContent(L(key))
    expect(signIn()).toHaveFocus()
    expect(reload).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('authorizes echoflowsihub in the system browser and reloads the generated provider without managing site keys', async () => {
    const reload = vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockResolvedValue(undefined)
    hostMocks.openLogin.mockImplementation(async () => {
      vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(account)
      return 'authenticated'
    })
    const start = vi.fn()
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    fireEvent.click(signIn())
    expect(await screen.findByText(account.name)).toBeVisible()
    expect(hostMocks.openLogin).toHaveBeenCalledExactlyOnceWith('echoflowsihub', expect.any(String), null)
    expect(window.open).not.toHaveBeenCalled()
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: channel.id, modelId: 'gpt-5.5' }))
    expect(reload).toHaveBeenCalledOnce()
    expect(echoflowApi.refreshAccount).not.toHaveBeenCalled()
    expect(echoflowApi.createToken).not.toHaveBeenCalled()
    more()
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.logout') }))
    await waitFor(() => expect(screen.queryByText(account.name)).not.toBeInTheDocument())
    expect(echoflowApi.echoflowsihubLogout).toHaveBeenCalledOnce()
    expect(hostMocks.signOut).not.toHaveBeenCalled()
    expect(signIn()).toHaveFocus()
  })

  it.each(['status', 'logged out', 'binding', 'identity', 'loading', 'error', 'missing', 'empty'])(
    'never opens a session with a stale provider after a successful login (%s)', async problem => {
      const start = vi.fn()
      hostMocks.openLogin.mockImplementation(async () => {
        const status = vi.mocked(echoflowApi.echoflowsihubStatus)
        if (problem === 'status') status.mockRejectedValueOnce(new Error('not available'))
        else if (problem !== 'logged out') status.mockResolvedValue({
          ...account, ...problem === 'binding' && { bindingId: 'other' },
          ...problem === 'identity' && { subject: 'other' },
        })
        return 'authenticated'
      })
      const reload = vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockImplementation(async () => {
        if (problem === 'error') useProviderStore.setState({ error: 'read failed' })
        if (problem === 'loading') useProviderStore.setState({ isLoading: true })
        if (problem === 'missing') useProviderStore.setState({ providers: [] })
        if (problem === 'empty') useProviderStore.setState({ providers: [
          { ...channel, credentialSource: { ...channel.credentialSource, models: [] } },
        ] })
      })
      render(<EchoFlowAPIOfficialLogin onStart={start} />)
      fireEvent.click(signIn())
      expect(await screen.findByRole('alert')).toBeVisible()
      expect(start).not.toHaveBeenCalled()
      expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
      act(() => useProviderStore.setState({ providers: [channel], error: null, isLoading: false }))
      vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(account)
      reload.mockResolvedValue(undefined)
      fireEvent.click(screen.getByRole('button', { name: L('common.retry') }))
      if (problem === 'binding' || problem === 'identity') {
        await screen.findByText(L('echoflowsihub.accountChanged'))
        expect(start).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.start') }))
      }
      await waitFor(() => expect(start).toHaveBeenCalledOnce())
      expect(hostMocks.openLogin).toHaveBeenCalledOnce()
    },
  )

  it.each(['missing', 'changed', 'pending'] as const)(
    'waits for the active dedicated model when the catalog is %s', async phase => {
      const saved = { ...channel, editRevision: 'a'.repeat(64) }
      const picked = { id: saved.models.main, name: 'A', context: '', description: '' }
      vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(account)
      useProviderStore.setState({ providers: [saved], activeId: saved.id })
      if (phase !== 'missing') useSettingsStore.setState({
        modelCatalogProviderId: saved.id, currentModel: picked, modelSelectionPending: phase === 'pending',
        modelCatalogRevision: phase === 'changed' ? 'b'.repeat(64) : saved.editRevision,
      })
      const start = vi.fn()
      await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
      expect(screen.queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
      expect(screen.queryByText(L('echoflowsihub.modelUnavailable'))).toBeNull()
      act(() => useSettingsStore.setState({
        modelCatalogProviderId: saved.id, currentModel: picked, modelCatalogRevision: saved.editRevision,
        modelSelectionPending: false,
      }))
      fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.start') }))
      expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: saved.id, modelId: picked.id }))
      expect(echoflowApi.echoflowsihubSync).not.toHaveBeenCalled()
    },
  )

  it('confirms the active account model from the server instead of trusting cached settings', async () => {
    const current = { id: 'gpt-5.4', name: 'GPT 5.4', context: '', description: '' }
    const saved = {
      ...channel,
      credentialSource: { ...channel.credentialSource, models: [
        ...channel.credentialSource.models, { id: current.id, protocol: 'openai_responses' as const },
      ] },
    }
    useProviderStore.setState({ providers: [saved], activeId: saved.id })
    useSettingsStore.setState({ modelCatalogProviderId: saved.id, currentModel: { ...current, id: channel.models.main } })
    vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockResolvedValue(undefined)
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ provider: saved, models: [current] })
    vi.spyOn(modelsApi, 'getCurrent').mockRejectedValueOnce(new Error('read failed'))
      .mockResolvedValue({ providerId: saved.id, model: current })
    hostMocks.openLogin.mockImplementation(async () => {
      vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(account)
      return 'authenticated'
    })
    const start = vi.fn()
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    fireEvent.click(signIn())
    await screen.findByRole('alert')
    expect(start).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: L('common.retry') }))
    await waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      providerId: saved.id, modelId: current.id,
    })))
    expect(hostMocks.openLogin).toHaveBeenCalledOnce()
    expect(modelsApi.getCurrent).toHaveBeenCalledTimes(2)
  })

  it('keeps the HTTP rate limit when login confirmation fails on the current-model read', async () => {
    const start = vi.fn()
    useProviderStore.setState({ providers: [channel], activeId: channel.id })
    vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockResolvedValue(undefined)
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ provider: channel, models: [] })
    vi.spyOn(modelsApi, 'getCurrent').mockRejectedValueOnce(new ApiError(429, {}))
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValueOnce({ loggedIn: false }).mockResolvedValue(account)
    hostMocks.openLogin.mockResolvedValue('authenticated')
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(signIn()) })
    expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.rateLimited'))
    expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
    expect(screen.queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
    expect(modelsApi.getCurrent).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
  })

  it('requires a confirmed account after switching even if the system browser reports success', async () => {
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValueOnce(account)
    hostMocks.openLogin.mockResolvedValue('authenticated')
    vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockResolvedValue(undefined)
    const start = vi.fn()
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    more()
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.switchAccount') }))
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.confirmFailed'))
    expect(start).not.toHaveBeenCalled()
    expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(account)
    fireEvent.click(screen.getByRole('button', { name: L('common.retry') }))
    await screen.findByText(L('echoflowsihub.connected'))
    expect(start).not.toHaveBeenCalled()
    expect(hostMocks.openLogin).toHaveBeenCalledOnce()
  })

  it('explains how to recover from a blocked local browser popup before starting OAuth', async () => {
    hostMocks.isDesktop = false
    hostMocks.echoFlowAccount = false
    render(<EchoFlowAPIOfficialLogin onStart={vi.fn()} />)
    fireEvent.click(signIn())
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.popupBlocked'))
    expect(window.open).toHaveBeenCalledExactlyOnceWith('', '_blank')
    expect(signIn()).toBeEnabled()
    expect(echoflowApi.echoflowsihubBrowserStart).not.toHaveBeenCalled()
  })

  it.each(['logged out', 'mismatched', 'error', 'loading'] as const)(
    'retries a failed browser read without exchanging the code twice (%s)', async missing => {
      hostMocks.isDesktop = false
      hostMocks.echoFlowAccount = false
      const popup = { location: { href: '' }, close: vi.fn(), closed: false } as unknown as Window
      vi.mocked(window.open).mockReturnValueOnce(popup)
      const state = 'q'.repeat(43)
      vi.mocked(echoflowApi.echoflowsihubBrowserStart).mockResolvedValue({
        state, authorizeUrl: authorizationUrl(state),
        redirectUri, expiresAt: Date.now() + 300_000,
      })
      vi.mocked(echoflowApi.echoflowsihubBrowserCallback).mockResolvedValue({ ok: true })
      const reload = vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockImplementationOnce(async () => {
        useProviderStore.setState({
          isLoading: missing === 'loading', error: missing === 'error' ? 'read failed' : null,
          ...(missing === 'mismatched' && { providers: [{
            ...channel, credentialSource: { ...channel.credentialSource, subject: 'retired' },
          }] }),
        })
      }).mockImplementation(async () => useProviderStore.setState({ isLoading: false, error: null, providers: [channel] }))
      const start = vi.fn()
      render(<EchoFlowAPIOfficialLogin onStart={start} />)
      fireEvent.click(signIn())
      await screen.findByText(L('echoflowsihub.waiting'))
      if (missing !== 'logged out') vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(account)
      fireEvent(window, new MessageEvent('message', {
        source: popup, origin: redirectOrigin,
        data: { source: 'echoflow-sihub-oauth', callback: redirectUri + '?code=fixture&state=' + state },
      }))
      await screen.findByRole('alert')
      expect(start).not.toHaveBeenCalled()
      expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
      vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(account)
      fireEvent.click(screen.getByRole('button', { name: L('common.retry') }))
      await waitFor(() => expect(start).toHaveBeenCalledOnce())
      expect(reload).toHaveBeenCalledTimes(2)
      expect(echoflowApi.echoflowsihubBrowserCallback).toHaveBeenCalledOnce()
      expect(echoflowApi.echoflowsihubBrowserStart).toHaveBeenCalledOnce()
    },
  )

  it.each(['initial', 'retry'])('pins the successful authorization through a %s read even for the same binding', async phase => {
    const next = { ...account, grantId: 'second' }
    const start = vi.fn()
    vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockResolvedValue(undefined)
    hostMocks.openLogin.mockImplementation(async () => {
      if (phase === 'retry') vi.mocked(echoflowApi.echoflowsihubStatus).mockRejectedValueOnce(new Error('unavailable'))
      vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(next)
      useProviderStore.setState({ providers: [
        { ...channel, credentialSource: { ...channel.credentialSource, grantId: next.grantId } },
      ] })
      return { status: 'authenticated', grantId: 'first' }
    })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(signIn()) })
    if (phase === 'retry') {
      expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.confirmFailed'))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: L('common.retry') })) })
    }
    expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.accountChanged'))
    expect(start).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.start') }))
    expect(start).toHaveBeenCalledOnce()
    expect(hostMocks.openLogin).toHaveBeenCalledOnce()
  })

  it.each(['immediate', 'cancel', 'cancel and retry'])('keeps a committed account visible when confirming the login (%s)', async phase => {
    const start = vi.fn()
    const grantId = 'confirmed'
    const saved = { ...account, grantId }
    const loaded = Promise.withResolvers<void>()
    vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockReturnValueOnce(loaded.promise).mockResolvedValue(undefined)
    hostMocks.openLogin.mockImplementation(async () => {
      if (phase === 'cancel and retry') vi.mocked(echoflowApi.echoflowsihubStatus).mockRejectedValueOnce(new Error('unavailable'))
      vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(saved)
      useProviderStore.setState({ providers: [{ ...channel, credentialSource: { ...channel.credentialSource, grantId } }] })
      return { status: 'authenticated', grantId }
    })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(signIn()) })
    expect(screen.getByText(L('echoflowsihub.confirming'))).toBeVisible()
    if (phase !== 'immediate') fireEvent.click(screen.getByRole('button', { name: L('common.cancel') }))
    await act(async () => loaded.resolve())
    if (phase === 'cancel and retry') {
      expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.confirmFailed'))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: L('common.retry') })) })
    }
    expect(screen.getByText(account.name)).toBeVisible()
    more()
    expect(screen.getByRole('button', { name: L('echoflowsihub.logout') })).toBeEnabled()
    expect(hostMocks.cancelLogin).not.toHaveBeenCalled()
    expect(start).toHaveBeenCalledTimes(phase === 'immediate' ? 1 : 0)
  })

  it('keeps one browser sign-in active at a time and releases the main entry on cancel', async () => {
    hostMocks.openLogin.mockReturnValue(new Promise(() => {}))
    render(<EchoFlowAPIOfficialLogin onStart={vi.fn()} />)
    const mainButton = await screen.findByRole('button', { name: L('echoflowsihub.signInFree') })
    fireEvent.click(signIn())
    expect(screen.getByText(L('echoflowsihub.openingBrowser'))).toBeVisible()
    act(() => hostMocks.onEchoFlowSiHubBrowserOpened.mock.calls[0]![0](hostMocks.openLogin.mock.calls[0]![1]))
    await screen.findByText(L('echoflowsihub.waiting'))
    expect(mainButton).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: L('common.cancel') }))
    expect(mainButton).toBeEnabled()
    expect(echoflowApi.startDesktopAuth).not.toHaveBeenCalled()
    expect(hostMocks.cancelLogin).toHaveBeenCalledOnce()
  })

  it('keeps a dedicated login retry and main browser login mutually exclusive in both directions', async () => {
    const start = vi.fn()
    const second = Promise.withResolvers<void>()
    const reload = vi.spyOn(useProviderStore.getState(), 'fetchProviders')
      .mockRejectedValueOnce(new Error('read failed')).mockReturnValueOnce(second.promise)
    hostMocks.openLogin.mockImplementation(async () => {
      vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(account)
      return 'authenticated'
    })
    vi.mocked(echoflowApi.startDesktopAuth).mockResolvedValue({
      attemptId: 'main-login', authUrl: 'https://fixture.invalid', expiresAt: Date.now() + 300_000,
    })
    vi.mocked(echoflowApi.desktopAuthStatus).mockResolvedValue({ status: 'pending' })
    vi.mocked(echoflowApi.cancelDesktopAuth).mockResolvedValue({ status: 'cancelled' })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(signIn()) })
    const retry = screen.getByRole('button', { name: L('common.retry') })
    const main = () => screen.getByRole('button', { name: L('echoflowsihub.signInFree') })
    await act(async () => { fireEvent.click(main()) })
    expect(screen.getByText(L('echoflowApiOfficialLogin.browserAuthWaiting'))).toBeVisible()
    expect(retry).toBeDisabled()
    fireEvent.click(retry)
    expect(reload).toHaveBeenCalledOnce()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: L('common.cancel') })) })
    expect(retry).toBeEnabled()
    fireEvent.click(retry)
    expect(main()).toBeDisabled()
    fireEvent.click(main())
    expect(echoflowApi.startDesktopAuth).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
    await act(async () => second.resolve())
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: channel.id }))
    expect(main()).toBeEnabled()
    expect(hostMocks.openLogin).toHaveBeenCalledOnce()
  })

  it.each(['load', 'login'])('blocks a cached channel on %s when the verified account has no models', async stage => {
    const status = { ...account, requiresModelSelection: true, availableModels: [] }
    const start = vi.fn()
    const read = vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(status)
    if (stage === 'login') read.mockResolvedValueOnce({ loggedIn: false })
    hostMocks.openLogin.mockResolvedValue('authenticated')
    vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockResolvedValue(undefined)
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    if (stage === 'login') await act(async () => { fireEvent.click(signIn()) })
    expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.noModels'))
    expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
    expect(screen.queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
    expect(screen.queryByRole('button', { name: L('echoflowsihub.replacementModel') })).toBeNull()
    expect(echoflowApi.channel).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('removes the last cached replacement when saving it reports an empty catalog', async () => {
    const start = vi.fn()
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue({
      ...account, requiresModelSelection: true, availableModels: ['gpt-5.4'],
    })
    vi.mocked(echoflowApi.channel).mockRejectedValueOnce(new ApiError(409, { error: 'no_models' }))
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.replacementModel') }))
    fireEvent.click(await screen.findByRole('option', { name: /gpt-5.4/ }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: L('common.save') })) })
    expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.noModels'))
    expect(screen.queryByRole('button', { name: L('echoflowsihub.replacementModel') })).toBeNull()
    expect(screen.queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
    expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
    expect(echoflowApi.channel).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
  })

  it.each(['confirmed', 'retired', 'unconfirmed', 'stale catalog'])('asks for a known replacement before opening a dedicated draft (%s)', async phase => {
    const start = vi.fn()
    const grantId = 'dedicated-grant'
    const replacement = 'gpt-5.4'
    const status = { ...account, grantId, requiresModelSelection: true, availableModels: [replacement] }
    const saved = { ...channel, credentialSource: { ...channel.credentialSource, grantId } }
    const updated = {
      ...saved, models: { ...saved.models, main: replacement },
      credentialSource: { ...saved.credentialSource, models: [{ id: replacement, protocol: 'openai_responses' as const }] },
    }
    const read = vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValueOnce({ loggedIn: false }).mockResolvedValue(status)
    hostMocks.openLogin.mockResolvedValue({ status: 'authenticated', grantId })
    const list = vi.spyOn(useProviderStore.getState(), 'fetchProviders')
      .mockImplementationOnce(async () => { useProviderStore.setState({ providers: [saved] }) })
      .mockImplementation(async () => { useProviderStore.setState({ providers: [updated] }) })
    if (phase === 'stale catalog') list.mockResolvedValueOnce(undefined)
    vi.mocked(echoflowApi.channel).mockResolvedValue({ models: updated.credentialSource.models })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(signIn()) })
    expect(start).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.modelUnavailable'))
    expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.replacementModel') }))
    expect(screen.queryByRole('option', { name: /gpt-5.5/ })).toBeNull()
    fireEvent.click(await screen.findByRole('option', { name: /gpt-5.4/ }))
    if (phase === 'unconfirmed') read.mockRejectedValueOnce(new Error('read failed'))
    if (phase !== 'retired') read.mockResolvedValue({ ...status, requiresModelSelection: false })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: L('common.save') })) })
    expect(read).toHaveBeenCalledTimes(3)
    expect(start).not.toHaveBeenCalled()
    if (phase !== 'confirmed') {
      expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
      expect(screen.queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
      if (phase === 'unconfirmed' || phase === 'stale catalog') {
        expect(screen.queryByRole('button', { name: L('common.save') })).toBeNull()
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: L('common.retry') })) })
      } else {
        expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.modelUnavailable'))
      }
    }
    if (phase !== 'retired') {
      expect(screen.getByText(L('echoflowsihub.connected'))).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.start') }))
      expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelId: replacement }))
    }
    expect(echoflowApi.channel).toHaveBeenCalledExactlyOnceWith(
      { kind: 'oauth', subject: account.subject, bindingId: account.bindingId, grantId }, { model: replacement },
    )
    expect(echoflowApi.echoflowsihubSync).not.toHaveBeenCalled()
  })

  it('omits the optional grant for a strict old host and still carries its account and binding', async () => {
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(account)
    const reload = vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockResolvedValue(undefined)
    render(<EchoFlowAPIOfficialLogin onStart={vi.fn()} />)
    await screen.findByText(account.name)
    fireEvent.click(screen.getByRole('button', { name: L('echoflowApiOfficialLogin.refresh') }))
    await waitFor(() => expect(reload).toHaveBeenCalledOnce())
    expect(echoflowApi.echoflowsihubSync).toHaveBeenCalledExactlyOnceWith(account.subject, account.bindingId, undefined)
  })

  it.each(['load', 'refresh'] as const)('reports a rate limit during %s without repeating any request', async stage => {
    const limit = new ApiError(429, { error: 'rate_limited' })
    if (stage === 'load') vi.mocked(echoflowApi.echoflowsihubStatus).mockRejectedValueOnce(limit)
    else {
      vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(account)
      vi.mocked(echoflowApi.echoflowsihubSync).mockRejectedValueOnce(limit)
    }
    const start = vi.fn()
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    if (stage === 'refresh') {
      await screen.findByText(account.name)
      fireEvent.click(screen.getByRole('button', { name: L('echoflowApiOfficialLogin.refresh') }))
    }
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.rateLimited'))
    expect(echoflowApi.echoflowsihubStatus).toHaveBeenCalledOnce()
    expect(echoflowApi.echoflowsihubSync).toHaveBeenCalledTimes(stage === 'refresh' ? 1 : 0)
    expect(start).not.toHaveBeenCalled()
    expect(hostMocks.openLogin).not.toHaveBeenCalled()
  })

  it.each(['logout', 'refresh'] as const)('reads the new grant after a stale %s without repeating the mutation', async action => {
    const prior = { ...account, grantId: 'grant-1' }
    const next = { ...account, grantId: 'grant-2', name: 'Signed in again' }
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValueOnce(prior).mockResolvedValue(next)
    const saved = (grantId: string) => ({ ...channel, credentialSource: { ...channel.credentialSource, grantId } })
    useProviderStore.setState({ providers: [saved(prior.grantId)] })
    const read = vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockImplementation(async () => {
      useProviderStore.setState({ providers: [saved(next.grantId)] })
    })
    const error = new ApiError(409, { error: 'grant_changed' })
    vi.mocked(echoflowApi.echoflowsihubSync).mockRejectedValue(error)
    vi.mocked(echoflowApi.echoflowsihubLogout).mockRejectedValue(error)
    const start = vi.fn()
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(prior.name)
    if (action === 'logout') more()
    const label = action === 'logout' ? L('echoflowsihub.logout') : L('echoflowApiOfficialLogin.refresh')
    fireEvent.click(screen.getByRole('button', { name: label }))
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.accountChanged'))
    expect(await screen.findByText(next.name)).toBeVisible()
    expect(read).toHaveBeenCalledOnce()
    expect(echoflowApi.echoflowsihubLogout).toHaveBeenCalledTimes(action === 'logout' ? 1 : 0)
    expect(echoflowApi.echoflowsihubSync).toHaveBeenCalledTimes(action === 'refresh' ? 1 : 0)
    expect(echoflowApi.channel).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it.each([
    ['failed', 'echoflowsihub.signInFailed'],
    ['no_models', 'echoflowsihub.noModels'],
  ] as const)('retains a verified original authorization after an unsuccessful switch (%s)', async (result, message) => {
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(account)
    hostMocks.openLogin.mockResolvedValue(result)
    vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockResolvedValue(undefined)
    const start = vi.fn()
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    more()
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.switchAccount') }))
    expect(await screen.findByRole('alert')).toHaveTextContent(L(message))
    expect(screen.getByText(account.name)).toBeVisible()
    expect(echoflowApi.echoflowsihubStatus).toHaveBeenCalledTimes(2)
    expect(await screen.findByRole('button', { name: L('echoflowsihub.start') })).toBeEnabled()
    expect(start).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.start') }))
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: channel.id, modelId: channel.models.main }))
  })

  it.each(['load', 'refresh'])('excludes a retired non-default model from the dedicated picker on %s', async stage => {
    const previousId = 'gpt-5.4'
    const currentId = channel.models.main
    const cached = {
      ...channel, credentialSource: {
        ...channel.credentialSource,
        models: [...channel.credentialSource.models, { id: previousId, protocol: 'openai_responses' as const }],
      },
    }
    useProviderStore.setState({ providers: [cached] })
    vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockResolvedValue(undefined)
    const available = { ...account, requiresModelSelection: false, availableModels: [currentId] }
    const status = vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(stage === 'load' ? available : account)
    const start = vi.fn()
    const openPicker = () => fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.sessionModel') }))
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.adjust') }))
    if (stage === 'refresh') {
      openPicker()
      fireEvent.click(await screen.findByRole('option', { name: /gpt-5.4/ }))
      status.mockResolvedValue(available)
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: L('echoflowApiOfficialLogin.refresh') })) })
      expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.modelUnavailable'))
      expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
      expect(screen.getByRole('button', { name: L('echoflowsihub.start') })).toBeDisabled()
    }
    openPicker()
    const option = await screen.findByRole('option', { name: /gpt-5.5/ })
    expect(screen.queryByRole('option', { name: /gpt-5.4/ })).toBeNull()
    fireEvent.click(option)
    expect(start).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.start') }))
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: channel.id, modelId: currentId }))
    expect(echoflowApi.channel).not.toHaveBeenCalled()
  })

  it('keeps the main shortcut idle while dedicated authorization can still open a draft', async () => {
    hostMocks.openLogin.mockReturnValueOnce(new Promise(() => {}))
    const main = { userId: 'fixture-main', live: true, endpoint: 'main' as const, tokens: [] }
    vi.mocked(echoflowApi.getAccounts).mockResolvedValue({ account: main, accounts: { main, dedicated: null } })
    vi.mocked(echoflowApi.freeTier).mockResolvedValue({ status: {
      signedIn: true, ready: false, enabled: true, canPrepare: true, freeModels: ['fixture'], chatFreeModels: [],
    } })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={vi.fn()} />) })
    const quickStart = screen.getByRole('button', { name: L('echoflowsihub.useFree') })
    fireEvent.click(signIn())
    expect(quickStart).toBeDisabled()
    fireEvent.click(quickStart)
    expect(echoflowApi.createFreeProvider).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: L('common.cancel') })) })
    expect(quickStart).toBeEnabled()
    expect(echoflowApi.freeTier).toHaveBeenCalledOnce()
  })

  it('discards late native callbacks after cancellation', async () => {
    const old = Promise.withResolvers<string>()
    hostMocks.openLogin.mockReturnValueOnce(old.promise)
    const start = vi.fn()
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    fireEvent.click(signIn())
    fireEvent.click(screen.getByRole('button', { name: L('common.cancel') }))
    await act(async () => old.resolve('authenticated'))
    expect(start).not.toHaveBeenCalled()
    expect(hostMocks.cancelLogin).toHaveBeenCalledOnce()
    expect(signIn()).toBeEnabled()
  })

  it('reopens the same authorization from the dedicated button only while waiting for its return', async () => {
    hostMocks.openLogin.mockReturnValue(new Promise(() => {}))
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={vi.fn()} />) })
    fireEvent.click(signIn())
    const id = hostMocks.openLogin.mock.calls[0]![1]
    const notify = hostMocks.onEchoFlowSiHubBrowserOpened.mock.calls[0]![0]
    const reopen = () => screen.queryByRole('button', { name: L('echoflowsihub.reopenBrowser') })
    act(() => notify('old'))
    expect(reopen()).toBeNull()
    act(() => notify(id))
    fireEvent.click(reopen()!)
    expect(hostMocks.reopenLoginBrowser).toHaveBeenCalledExactlyOnceWith(id)
    expect(hostMocks.openLogin).toHaveBeenCalledOnce()
    act(() => hostMocks.onEchoFlowSiHubSyncFailed.mock.calls[0]![0](id))
    act(() => notify(id))
    expect(reopen()).toBeNull()
    expect(hostMocks.checkLogin).not.toHaveBeenCalled()
  })

  it('keeps the first browser tab usable after reopening fails', async () => {
    hostMocks.openLogin.mockReturnValue(new Promise(() => {}))
    hostMocks.reopenLoginBrowser.mockResolvedValue(false)
    render(<EchoFlowAPIOfficialLogin />)
    fireEvent.click(signIn())
    const id = hostMocks.openLogin.mock.calls[0]![1]
    act(() => hostMocks.onEchoFlowSiHubBrowserOpened.mock.calls[0]![0](id))
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.reopenBrowser') }))
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.reopenFailed'))
    expect(screen.getByRole('button', { name: L('echoflowsihub.reopenBrowser') })).toBeEnabled()
    expect(hostMocks.cancelLogin).not.toHaveBeenCalled()
    expect(hostMocks.openLogin).toHaveBeenCalledOnce()
  })

  it('retries only the failed model sync for the current browser authorization attempt', async () => {
    hostMocks.openLogin.mockReturnValue(new Promise(() => {}))
    const unsubscribe = vi.fn()
    hostMocks.onEchoFlowSiHubSyncFailed.mockResolvedValue(unsubscribe)
    const view = render(<EchoFlowAPIOfficialLogin onStart={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: L('echoflowsihub.signIn') }))
    const id = hostMocks.openLogin.mock.calls[0]![1]
    const notify = hostMocks.onEchoFlowSiHubSyncFailed.mock.calls[0]![0]
    act(() => hostMocks.onEchoFlowSiHubBrowserOpened.mock.calls[0]![0](id))
    act(() => notify('earlier'))
    expect(screen.getByText(L('echoflowsihub.waiting'))).toBeVisible()
    act(() => notify(id))
    expect(screen.getByText(L('echoflowsihub.syncFailed'))).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: L('common.retry') }))
    expect(hostMocks.checkLogin).toHaveBeenCalledExactlyOnceWith(id)
    expect(hostMocks.openLogin).toHaveBeenCalledOnce()
    view.unmount()
    await waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce())
    expect(hostMocks.cancelLogin).toHaveBeenCalledExactlyOnceWith(id)
  })

  it('supports disconnecting a legacy account through its own confirmed action', async () => {
    const legacy = { userId: 'legacy', username: 'Past user', endpoint: 'dedicated' as const, tokens: [{ id: 'old', name: 'echoflow-code', keyPreview: '••••' }] }
    vi.mocked(echoflowApi.getAccounts).mockResolvedValue({ account: null, accounts: { main: null, dedicated: legacy } })
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(account)
    render(<EchoFlowAPIOfficialLogin onStart={vi.fn()} />)
    await screen.findByText(account.name)
    more()
    expect(screen.queryByText(/echoflow-code/)).toBeNull()
    expect(screen.getByText(/Past user/)).toBeVisible()
    fireEvent.click(await screen.findByRole('button', { name: L('echoflowsihub.legacyDisconnect') }))
    const dialog = within(screen.getByRole('dialog'))
    expect(hostMocks.signOut).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toHaveTextContent(L('echoflowsihub.expressName'))
    fireEvent.click(dialog.getByRole('button', { name: L('echoflowsihub.legacyDisconnect') }))
    await waitFor(() => expect(hostMocks.signOut).toHaveBeenCalledExactlyOnceWith('dedicated', legacy.userId))
    expect(echoflowApi.echoflowsihubLogout).not.toHaveBeenCalled()
    expect(screen.getByText(account.name)).toBeVisible()
  })

  it('cancels a closed popup without waiting for expiry', async () => {
    vi.useFakeTimers()
    hostMocks.isDesktop = false
    hostMocks.echoFlowAccount = false
    const popup = { location: { href: '' }, close: vi.fn(), closed: false }
    vi.mocked(window.open).mockReturnValueOnce(popup as unknown as Window)
    const state = 's'.repeat(43)
    vi.mocked(echoflowApi.echoflowsihubBrowserStart).mockResolvedValue({
      state, authorizeUrl: authorizationUrl(state), redirectUri,
      expiresAt: Date.now() + 300_000,
    })
    render(<EchoFlowAPIOfficialLogin onStart={vi.fn()} />)
    fireEvent.click(signIn())
    await act(() => vi.advanceTimersByTimeAsync(10))
    popup.closed = true
    await act(() => vi.advanceTimersByTimeAsync(1200))
    expect(signIn()).toBeEnabled()
    expect(screen.queryByText(L('echoflowsihub.waiting'))).toBeNull()
    expect(echoflowApi.echoflowsihubBrowserCancel).toHaveBeenCalledExactlyOnceWith(state)
  })

  it.each(['origin', 'redirect', 'previous redirect', 'scope', 'duplicate'] as const)('does not navigate to a mismatched OAuth %s', async problem => {
    hostMocks.isDesktop = false
    hostMocks.echoFlowAccount = false
    const popup = { location: { href: '' }, close: vi.fn() } as unknown as Window
    vi.mocked(window.open).mockReturnValueOnce(popup)
    const state = 's'.repeat(43)
    const url = new URL(authorizationUrl(state))
    if (problem === 'origin') url.hostname = 'unregistered.invalid'
    if (problem === 'redirect') url.searchParams.set('redirect_uri', 'https://unregistered.invalid/oauth/callback')
    if (problem === 'previous redirect') url.searchParams.set('redirect_uri', 'https://code.echoflow.cn/oauth/callback')
    if (problem === 'scope') url.searchParams.set('scope', 'profile')
    if (problem === 'duplicate') url.searchParams.append('state', state)
    vi.mocked(echoflowApi.echoflowsihubBrowserStart).mockResolvedValue({
      state, authorizeUrl: url.href, redirectUri: url.searchParams.get('redirect_uri')!, expiresAt: Date.now() + 300_000,
    })
    render(<EchoFlowAPIOfficialLogin onStart={vi.fn()} />)
    fireEvent.click(signIn())
    await screen.findByRole('alert')
    expect(popup.location.href).toBe('')
    expect(popup.close).toHaveBeenCalledOnce()
    expect(echoflowApi.echoflowsihubBrowserCallback).not.toHaveBeenCalled()
    expect(echoflowApi.echoflowsihubBrowserCancel).toHaveBeenCalledExactlyOnceWith(state)
  })

  it('distinguishes refusal from a configuration failure in the browser', async () => {
    hostMocks.isDesktop = false
    hostMocks.echoFlowAccount = false
    const popup = { location: { href: '' }, close: vi.fn() } as unknown as Window
    vi.mocked(window.open).mockReturnValueOnce(popup)
    const state = 's'.repeat(43)
    vi.mocked(echoflowApi.echoflowsihubBrowserStart).mockResolvedValue({
      state, authorizeUrl: authorizationUrl(state), redirectUri, expiresAt: Date.now() + 300_000,
    })
    vi.mocked(echoflowApi.echoflowsihubBrowserCallback).mockRejectedValueOnce(new ApiError(400, { error: 'cancelled' }))
    render(<EchoFlowAPIOfficialLogin onStart={vi.fn()} />)
    fireEvent.click(signIn())
    await screen.findByText(L('echoflowsihub.waiting'))
    fireEvent(window, new MessageEvent('message', {
      source: popup, origin: redirectOrigin,
      data: { source: 'echoflow-sihub-oauth', callback: redirectUri + '?error=access_denied&state=' + state },
    }))
    expect(await screen.findByText(L('echoflowsihub.cancelled'))).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(signIn()).toBeEnabled()
  })

  it('hides dedicated browser authorization for a remote H5 host', async () => {
    hostMocks.isDesktop = false
    hostMocks.echoFlowAccount = false
    setBaseUrl('https://remote.example.test')
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={vi.fn()} />) })

    expect(screen.queryByRole('button', { name: L('echoflowsihub.signIn') })).not.toBeInTheDocument()
    expect(echoflowApi.echoflowsihubStatus).not.toHaveBeenCalled()
    expect(window.open).not.toHaveBeenCalled()
  })

})
