import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { modelsApi } from '@/api/models'
import { ApiError } from '@/api/client'
import { echoflowApi, type EchoFlowAccount, type EchoFlowFreeTierStatus } from '@/api/echoflow'
import { translate, type TranslationKey } from '@/i18n'
import { browserHost } from '@/lib/desktopHost/browserHost'
import { useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { SavedProvider } from '@/types/provider'
import { EchoFlowAPIOfficialLogin } from './EchoFlowAPIOfficialLogin'

vi.mock('@/api/echoflow')
const L = (key: TranslationKey) => translate('en', key)
const card = () => within(screen.getByRole('region', { name: L('echoflowsihub.main') }))
const button = (key: TranslationKey) => card().getByRole('button', { name: L(key) })
const signedIn: EchoFlowAccount = {
  userId: 'owner', username: 'Main user', live: true, endpoint: 'main',
  tokens: [{ id: 'old', name: 'echoflow-code', keyPreview: '', hasKey: false, status: 'enabled' }],
}
const appKey = { id: 'k', name: 'EchoFlow AgentMates', hasKey: true, keyPreview: 'sk-••••1234' }
const complete = { ...signedIn, tokens: [appKey] }
const benefit: EchoFlowFreeTierStatus = {
  signedIn: true, ready: false, canPrepare: true, enabled: true, reason: 'token_unavailable',
  freeModels: ['free-model-a', 'free-model-b'], chatFreeModels: ['free-model-a'],
  remainingToday: 73, perDay: 100, perMinute: 4, usedToday: 27,
}
const model = 'free-model-b'
const free: SavedProvider = {
  id: 'free', presetId: 'echoflowai', name: 'Free', apiKey: '', baseUrl: 'https://api.echoflowai.cc/desktop/v1',
  apiFormat: 'openai_chat', models: { main: model, haiku: model, sonnet: model, opus: model },
  credentialSource: { kind: 'echoflow-main-free', accountId: signedIn.userId, tokenId: appKey.id,
    tokenName: appKey.name, freeModels: benefit.freeModels },
}
const paid: SavedProvider = {
  ...free, id: 'paid', apiFormat: 'anthropic', baseUrl: 'https://api.echoflowai.cc',
  credentialSource: { kind: 'echoflow-token', endpoint: 'main', accountId: signedIn.userId, tokenId: appKey.id },
}
const readStatus = vi.mocked(echoflowApi.freeTier)
const setup = vi.mocked(echoflowApi.createFreeProvider)
const start = vi.fn()
const reload = vi.fn<() => Promise<void>>()
const open = vi.fn()
const main = (account: EchoFlowAccount | null) => ({ account, accounts: { main: account, dedicated: null } })
const accounts = vi.mocked(echoflowApi.getAccounts)
const initialHost = window.desktopHost
const mainReceipt = { status: 'authenticated', userId: signedIn.userId } as const

function offerEmbeddedLogin() {
  const login = vi.fn().mockResolvedValue(mainReceipt)
  window.desktopHost!.echoFlow.openMainLogin = login
  accounts.mockResolvedValueOnce(main(null))
  vi.mocked(echoflowApi.refreshAccount).mockResolvedValue({ account: signedIn })
  return login
}

function expectBrowserRequest() {
  const request = {
    attemptId: 'fixture', authUrl: 'https://api.echoflowai.cc/desktop-login?request=console123', expiresAt: Date.now() + 300_000,
  }
  vi.mocked(echoflowApi.startDesktopAuth).mockResolvedValue(request)
  vi.mocked(echoflowApi.desktopAuthStatus).mockResolvedValue({ status: 'pending', callbackReceived: false })
  vi.mocked(echoflowApi.cancelDesktopAuth).mockResolvedValue({ status: 'cancelled' })
  return request
}

describe('Main station models', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    window.desktopHost = {
      ...browserHost, isDesktop: true, kind: 'electron',
      capabilities: { ...browserHost.capabilities, echoFlowAccount: true },
      shell: { ...browserHost.shell, open: open.mockResolvedValue(undefined) },
      echoFlow: { ...browserHost.echoFlow, whenAccountRestored: async () => false },
    }
    useSettingsStore.setState({ locale: 'en' })
    useProviderStore.setState({ providers: [], activeId: 'unrelated', hasLoadedProviders: true, fetchProviders: reload })
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue({ loggedIn: false })
    accounts.mockResolvedValue(main(signedIn))
    readStatus.mockResolvedValue({ status: benefit })
    setup.mockImplementation(async () => {
      accounts.mockResolvedValue(main(complete))
      readStatus.mockResolvedValue({ status: { ...benefit, ready: true, reason: undefined } })
      return { provider: free }
    })
    reload.mockImplementation(async () => { useProviderStore.setState({ providers: [free] }) })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
    window.desktopHost = initialHost
    useProviderStore.setState(useProviderStore.getInitialState(), true)
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  })

  it('uses the embedded main login for the primary button and starts once after the verified account is read back', async () => {
    const login = offerEmbeddedLogin()
    const confirmation = Promise.withResolvers<{ account: EchoFlowAccount }>()
    vi.mocked(echoflowApi.refreshAccount).mockReturnValueOnce(confirmation.promise)
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowsihub.signInFree')) })
    expect(login).toHaveBeenCalledExactlyOnceWith(expect.any(String), null)
    expect(echoflowApi.startDesktopAuth).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    expect(echoflowApi.refreshAccount).toHaveBeenCalledExactlyOnceWith('main', signedIn.userId)
    expect(setup).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: L('echoflowsihub.signIn') })).toBeDisabled()
    await act(async () => confirmation.resolve({ account: signedIn }))
    expect(setup).toHaveBeenCalledExactlyOnceWith({ userId: signedIn.userId })
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: free.id, modelId: model }))
    expect(echoflowApi.prepareMainToken).not.toHaveBeenCalled()
    expect(useProviderStore.getState().activeId).toBe('unrelated')
  })

  it('uses the same embedded account confirmation for sign-in only without creating a Key', async () => {
    const login = offerEmbeddedLogin()
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowApiOfficialLogin.signIn')) })
    expect(login).toHaveBeenCalledOnce()
    expect(echoflowApi.refreshAccount).toHaveBeenCalledExactlyOnceWith('main', signedIn.userId)
    expect(setup).not.toHaveBeenCalled()
    expect(echoflowApi.prepareMainToken).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('offers explicit use of a recovered site session before creating a Key', async () => {
    offerEmbeddedLogin().mockResolvedValue({ ...mainReceipt, requiresConfirmation: true })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowsihub.signInFree')) })
    expect(setup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expect(card().getByText(L('echoflowApiOfficialLogin.confirmRestored'))).toBeVisible()
    await act(async () => { fireEvent.click(button('echoflowsihub.useFree')) })
    expect(setup).toHaveBeenCalledExactlyOnceWith({ userId: signedIn.userId })
    expect(start).toHaveBeenCalledOnce()
  })

  it('uses explicit browser approval to switch a connected main account instead of accepting the same embedded session again', async () => {
    const login = vi.fn()
    window.desktopHost!.echoFlow.openMainLogin = login
    const request = expectBrowserRequest()
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    fireEvent.click(card().getByRole('button', { name: translate('en', 'echoflowsihub.more', { name: L('echoflowsihub.main') }) }))
    await act(async () => { fireEvent.click(button('echoflowsihub.switchAccount')) })
    expect(open).toHaveBeenCalledExactlyOnceWith(request.authUrl)
    expect(login).not.toHaveBeenCalled()
    expect(setup).not.toHaveBeenCalled()
  })

  it('reports an unavailable account read without reporting that the main user changed', async () => {
    offerEmbeddedLogin()
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    accounts.mockRejectedValueOnce(new Error('read unavailable'))
    await act(async () => { fireEvent.click(button('echoflowsihub.signInFree')) })
    expect(card().getByRole('alert')).toHaveTextContent(L('echoflowApiOfficialLogin.loadFailed'))
    expect(echoflowApi.refreshAccount).not.toHaveBeenCalled()
    expect(setup).not.toHaveBeenCalled()
  })

  it('reloads provider revisions after a sign-in refresh publishes a previously pending Key', async () => {
    offerEmbeddedLogin()
    accounts.mockResolvedValue(main({ ...complete, tokens: [{ ...appKey, pendingProviderSync: true }] }))
    vi.mocked(echoflowApi.refreshAccount).mockResolvedValue({ account: complete })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowApiOfficialLogin.signIn')) })
    expect(reload).toHaveBeenCalledOnce()
    expect(setup).not.toHaveBeenCalled()
  })

  it.each(['cancelled', 'unknown', 'failed', 'no identity', 'wrong owner', 'wrong station', 'expired', 'refresh failed'])(
    'does not prepare a Key when the embedded login is %s', async scenario => {
      vi.useFakeTimers()
      const login = offerEmbeddedLogin()
      if (scenario === 'no identity') login.mockResolvedValue('authenticated')
      else if (scenario === 'wrong owner') login.mockResolvedValue({ ...mainReceipt, userId: 'other' })
      else if (scenario === 'wrong station') accounts.mockResolvedValue(main({ ...signedIn, endpoint: 'dedicated' }))
      else if (scenario === 'expired') vi.mocked(echoflowApi.refreshAccount).mockResolvedValue({ account: { ...signedIn, live: false } })
      else if (scenario === 'refresh failed') vi.mocked(echoflowApi.refreshAccount).mockRejectedValue(new Error('offline'))
      else login.mockResolvedValue(scenario)
      await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
      fireEvent.click(button('echoflowsihub.signInFree'))
      await act(async () => vi.advanceTimersByTimeAsync(2500))
      expect(login).toHaveBeenCalledOnce()
      expect(setup).not.toHaveBeenCalled()
      expect(echoflowApi.prepareMainToken).not.toHaveBeenCalled()
      expect(start).not.toHaveBeenCalled()
      if (scenario === 'wrong owner' || scenario === 'wrong station') {
        expect(card().getByRole('alert')).toHaveTextContent(L('echoflowsihub.accountChanged'))
        expect(echoflowApi.refreshAccount).not.toHaveBeenCalled()
      }
    },
  )

  it('discards a late embedded success after the user closed the login pane', async () => {
    const result = Promise.withResolvers<typeof mainReceipt>()
    const login = offerEmbeddedLogin().mockReturnValue(result.promise)
    const cancel = vi.fn().mockResolvedValue(undefined)
    window.desktopHost!.echoFlow.cancelLogin = cancel
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    fireEvent.click(button('echoflowsihub.signInFree'))
    fireEvent.click(screen.getByRole('button', { name: L('echoflowApiOfficialLogin.cancel') }))
    await act(async () => result.resolve(mainReceipt))
    expect(cancel).toHaveBeenCalledExactlyOnceWith(login.mock.calls[0]![0])
    expect(setup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('resumes the same browser request after sign-in landed at /console and waits for explicit approval', async () => {
    vi.useFakeTimers()
    const login = offerEmbeddedLogin()
    const request = expectBrowserRequest()
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    fireEvent.click(card().getByRole('button', { name: translate('en', 'echoflowsihub.more', { name: L('echoflowsihub.main') }) }))
    fireEvent.click(button('echoflowApiOfficialLogin.browserAuthFree'))
    await act(async () => vi.advanceTimersByTimeAsync(4100))
    expect(login).not.toHaveBeenCalled()
    expect(open).toHaveBeenCalledExactlyOnceWith(request.authUrl)
    expect(card().getByText(L('echoflowApiOfficialLogin.browserAuthConsole'))).toBeVisible()
    expect(setup).not.toHaveBeenCalled()
    expect(echoflowApi.refreshAccount).not.toHaveBeenCalled()
    const reopening = Promise.withResolvers<void>()
    open.mockReturnValueOnce(reopening.promise)
    const resume = button('echoflowApiOfficialLogin.browserAuthResume')
    await act(async () => { fireEvent.click(resume) })
    expect(resume).toBeDisabled()
    fireEvent.click(resume)
    await act(async () => reopening.resolve())
    expect(open.mock.calls).toEqual([[request.authUrl], [request.authUrl]])
    expect(echoflowApi.startDesktopAuth).toHaveBeenCalledOnce()
    expect(echoflowApi.cancelDesktopAuth).not.toHaveBeenCalled()
    vi.mocked(echoflowApi.desktopAuthStatus).mockResolvedValue({ status: 'pending', callbackReceived: true })
    await act(async () => vi.advanceTimersByTimeAsync(2000))
    expect(card().queryByRole('button', { name: L('echoflowApiOfficialLogin.browserAuthResume') })).toBeNull()
    expect(setup).not.toHaveBeenCalled()
    vi.mocked(echoflowApi.desktopAuthStatus).mockResolvedValue({ status: 'authorized', account: signedIn })
    await act(async () => vi.advanceTimersByTimeAsync(5000))
    expect(echoflowApi.refreshAccount).toHaveBeenCalledExactlyOnceWith('main', signedIn.userId)
    expect(setup).toHaveBeenCalledExactlyOnceWith({ userId: signedIn.userId })
    expect(start).toHaveBeenCalledOnce()
    expect(echoflowApi.desktopAuthStatus).toHaveBeenCalledTimes(5)
  })

  it.each(['expired', 'cancelled', 'received', 'authorized'] as const)(
    'rechecks a browser attempt before reopening it when already %s', async phase => {
      vi.useFakeTimers()
      accounts.mockResolvedValue(main(null))
      expectBrowserRequest()
      vi.mocked(echoflowApi.refreshAccount).mockResolvedValue({ account: signedIn })
      await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
      await act(async () => { fireEvent.click(button('echoflowsihub.signInFree')) })
      vi.mocked(echoflowApi.desktopAuthStatus).mockResolvedValue(phase === 'received'
        ? { status: 'pending', callbackReceived: true }
        : phase === 'authorized' ? { status: phase, account: signedIn } : { status: phase })
      await act(async () => { fireEvent.click(button('echoflowApiOfficialLogin.browserAuthResume')) })
      expect(open).toHaveBeenCalledOnce()
      expect(echoflowApi.startDesktopAuth).toHaveBeenCalledOnce()
      expect(card().queryByRole('button', { name: L('echoflowApiOfficialLogin.browserAuthResume') })).toBeNull()
      expect(setup).toHaveBeenCalledTimes(phase === 'authorized' ? 1 : 0)
      expect(start).toHaveBeenCalledTimes(phase === 'authorized' ? 1 : 0)
      if (phase === 'cancelled') {
        expect(card().getByText(L('echoflowsihub.cancelled'))).toBeVisible()
        expect(card().queryByRole('alert')).toBeNull()
      }
      if (phase === 'expired') expect(card().getByRole('alert')).toHaveTextContent(L('echoflowApiOfficialLogin.browserAuthExpired'))
    },
  )

  it.each([
    ['denied', 'echoflowApiOfficialLogin.browserAuthDenied'],
    ['exchange_failed', 'echoflowApiOfficialLogin.browserAuthFailed'],
    ['account_unverified', 'echoflowApiOfficialLogin.browserAuthUnverified'],
    ['save_failed', 'echoflowApiOfficialLogin.signInUnknown'],
  ] as const)('explains the main authorization failure %s without displaying the server response', async (reason, label) => {
    vi.useFakeTimers()
    accounts.mockResolvedValue(main(null))
    expectBrowserRequest()
    vi.mocked(echoflowApi.desktopAuthStatus).mockResolvedValue({ status: 'failed', reason, message: 'fixture detail' })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowsihub.signInFree')) })
    await act(async () => vi.advanceTimersByTimeAsync(2100))
    expect(card().queryByText('fixture detail')).toBeNull()
    expect(card().getByText(L(label))).toBeVisible()
    expect(button('echoflowsihub.signInFree')).toBeEnabled()
    expect(echoflowApi.refreshAccount).not.toHaveBeenCalled()
    expect(setup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('reports a failed system browser launch and releases its unused main listener', async () => {
    vi.useFakeTimers()
    accounts.mockResolvedValue(main(null))
    const request = expectBrowserRequest()
    open.mockRejectedValueOnce(new Error('browser unavailable'))
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowsihub.signInFree')) })
    await act(async () => vi.advanceTimersByTimeAsync(2100))
    expect(card().getByRole('alert')).toHaveTextContent(L('echoflowsihub.browserUnavailable'))
    expect(echoflowApi.cancelDesktopAuth).toHaveBeenCalledExactlyOnceWith(request.attemptId)
    expect(echoflowApi.desktopAuthStatus).not.toHaveBeenCalled()
    expect(setup).not.toHaveBeenCalled()
  })

  it('keeps the first approval valid after the browser could not reopen and ignores a late failure', async () => {
    vi.useFakeTimers()
    accounts.mockResolvedValue(main(null))
    expectBrowserRequest()
    vi.mocked(echoflowApi.refreshAccount).mockResolvedValue({ account: signedIn })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowsihub.signInFree')) })
    open.mockRejectedValueOnce(new Error('unavailable'))
    await act(async () => { fireEvent.click(button('echoflowApiOfficialLogin.browserAuthResume')) })
    expect(card().getByRole('alert')).toHaveTextContent(L('echoflowsihub.reopenFailed'))
    expect(echoflowApi.cancelDesktopAuth).not.toHaveBeenCalled()
    const reopening = Promise.withResolvers<void>()
    open.mockReturnValueOnce(reopening.promise)
    await act(async () => { fireEvent.click(button('echoflowApiOfficialLogin.browserAuthResume')) })
    vi.mocked(echoflowApi.desktopAuthStatus).mockResolvedValue({ status: 'authorized', account: signedIn })
    await act(async () => vi.advanceTimersByTimeAsync(2100))
    await act(async () => reopening.reject(new Error('late')))
    expect(start).toHaveBeenCalledOnce()
    expect(card().queryByRole('alert')).toBeNull()
  })

  it('rereads an account committed just before cancellation without starting setup', async () => {
    vi.useFakeTimers()
    accounts.mockResolvedValueOnce(main(null))
    expectBrowserRequest()
    vi.mocked(echoflowApi.desktopAuthStatus).mockResolvedValue({ status: 'pending', callbackReceived: true })
    vi.mocked(echoflowApi.cancelDesktopAuth).mockResolvedValue({ status: 'authorized' })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    fireEvent.click(button('echoflowsihub.signInFree'))
    await act(async () => vi.advanceTimersByTimeAsync(2100))
    await act(async () => { fireEvent.click(button('common.cancel')) })
    expect(accounts).toHaveBeenCalledTimes(2)
    expect(button('echoflowsihub.useFree')).toBeEnabled()
    expect(setup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('keeps polling across a stale pending reply at expiry and accepts a timely server approval', async () => {
    vi.useFakeTimers()
    accounts.mockResolvedValue(main(null))
    const request = expectBrowserRequest()
    const stale = Promise.withResolvers<{ status: 'pending'; callbackReceived: false }>()
    vi.mocked(echoflowApi.desktopAuthStatus).mockReturnValueOnce(stale.promise)
      .mockResolvedValue({ status: 'authorized', account: signedIn })
    vi.mocked(echoflowApi.refreshAccount).mockResolvedValue({ account: signedIn })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowsihub.signInFree')) })
    fireEvent.click(button('echoflowApiOfficialLogin.browserAuthResume'))
    vi.setSystemTime(request.expiresAt + 1)
    await act(async () => stale.resolve({ status: 'pending', callbackReceived: false }))
    await act(async () => vi.advanceTimersByTimeAsync(2100))
    expect(echoflowApi.cancelDesktopAuth).not.toHaveBeenCalled()
    expect(open).toHaveBeenCalledOnce()
    expect(start).toHaveBeenCalledOnce()
  })

  it('waits for a legacy listener without reopening a potentially consumed approval', async () => {
    vi.useFakeTimers()
    accounts.mockResolvedValue(main(null))
    expectBrowserRequest()
    vi.mocked(echoflowApi.desktopAuthStatus).mockResolvedValue({ status: 'pending' })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowsihub.signInFree')) })
    await act(async () => { fireEvent.click(button('echoflowApiOfficialLogin.browserAuthResume')) })
    expect(open).toHaveBeenCalledOnce()
    expect(card().queryByRole('button', { name: L('echoflowApiOfficialLogin.browserAuthResume') })).toBeNull()
    expect(button('common.cancel')).toBeEnabled()
  })

  it('shows the full free-tier catalog and syncs the free provider automatically after browser sign-in', async () => {
    vi.useFakeTimers()
    accounts.mockResolvedValue(main(null))
    vi.mocked(echoflowApi.startDesktopAuth).mockResolvedValue({
      attemptId: 'fixture', authUrl: 'https://api.echoflowai.cc/desktop-login?request=fixture', expiresAt: Date.now() + 300_000,
    })
    vi.mocked(echoflowApi.desktopAuthStatus).mockResolvedValue({ status: 'authorized', account: signedIn })
    vi.mocked(echoflowApi.refreshAccount).mockResolvedValue({ account: signedIn })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    expect(setup).not.toHaveBeenCalled()
    expect(button('echoflowsihub.signInFree')).toHaveAccessibleDescription(L('echoflowsihub.keyConsent'))
    fireEvent.click(button('echoflowsihub.signInFree'))
    await act(async () => vi.advanceTimersByTimeAsync(5100))
    expect(open).toHaveBeenCalledOnce()
    expect(echoflowApi.desktopAuthStatus).toHaveBeenCalledOnce()
    expect(echoflowApi.refreshAccount).toHaveBeenCalledExactlyOnceWith('main', signedIn.userId)
    expect(setup).toHaveBeenCalledExactlyOnceWith({ userId: 'owner' })
    expect(reload).toHaveBeenCalledOnce()
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: 'free', modelId: model }))
    expect(useProviderStore.getState().activeId).toBe('unrelated')
    expect(echoflowApi.prepareMainToken).not.toHaveBeenCalled()
    expect(echoflowApi.channel).not.toHaveBeenCalled()
  })

  it.each([undefined, 'free-model-a'])('uses the entire free catalog with incomplete chat metadata (%j)', async chat => {
    readStatus.mockResolvedValue({ status: { ...benefit, chatFreeModels: chat ? [chat] : [] } })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(/free-model-a.*free-model-b/)
    expect(card().getByText(/73/)).toBeVisible()
    expect(card().queryByText(L('settings.echoflowAPIOfficialLogin.freeReady'))).toBeNull()
    expect(screen.queryByText(/echoflow-code|sk-|Key required/i)).toBeNull()
    fireEvent.click(button('settings.echoflowAPIOfficialLogin.freeRefresh'))
    await waitFor(() => expect(button('echoflowsihub.useFree')).toBeEnabled())
    expect(readStatus).toHaveBeenLastCalledWith(true, signedIn.userId)
    expect(setup).not.toHaveBeenCalled()
    fireEvent.click(button('echoflowsihub.useFree'))
    await waitFor(() => expect(start).toHaveBeenCalledOnce())
    expect(setup).toHaveBeenCalledExactlyOnceWith({ userId: 'owner' })
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'free', modelId: model }))
    await screen.findByText(L('settings.echoflowAPIOfficialLogin.freeReady'))
    fireEvent.click(button('echoflowsihub.adjust'))
    fireEvent.click(button('echoflowsihub.sessionModel'))
    expect(await screen.findByRole('option', { name: /free-model-a/ })).toBeVisible()
    expect(screen.getByRole('option', { name: /free-model-b/ })).toBeVisible()
  })

  it('forces only the requested allowance refresh and reuses the device credential on later reads', async () => {
    vi.mocked(echoflowApi.refreshAccount).mockResolvedValue({ account: { ...signedIn, refreshedAt: Date.now() } })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('settings.echoflowAPIOfficialLogin.freeRefresh')) })
    expect(readStatus).toHaveBeenLastCalledWith(true, signedIn.userId)
    await act(async () => { fireEvent.click(button('echoflowApiOfficialLogin.refresh')) })
    expect(readStatus).toHaveBeenCalledTimes(3)
    expect(readStatus).toHaveBeenLastCalledWith(false, signedIn.userId)
    expect(setup).not.toHaveBeenCalled()
  })

  it('keeps the two login actions exclusive through main account confirmation', async () => {
    vi.useFakeTimers()
    const confirmed = Promise.withResolvers<{ account: EchoFlowAccount }>()
    accounts.mockResolvedValue(main(null))
    vi.mocked(echoflowApi.startDesktopAuth).mockResolvedValue({
      attemptId: 'fixture', authUrl: 'https://api.echoflowai.cc/desktop-login?request=fixture', expiresAt: Date.now() + 300_000,
    })
    vi.mocked(echoflowApi.desktopAuthStatus).mockResolvedValue({ status: 'authorized', account: signedIn })
    vi.mocked(echoflowApi.refreshAccount).mockReturnValueOnce(confirmed.promise)
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    fireEvent.click(button('echoflowsihub.signInFree'))
    await act(async () => vi.advanceTimersByTimeAsync(2500))
    const login = screen.getByRole('button', { name: L('echoflowsihub.signIn') })
    expect(login).toBeDisabled()
    await act(async () => confirmed.resolve({ account: signedIn }))
    expect(start).toHaveBeenCalledOnce()
    expect(login).toBeEnabled()
  })

  it('keeps an already connected dedicated shortcut from racing a main setup', async () => {
    const pending = Promise.withResolvers<{ provider: SavedProvider }>()
    setup.mockReturnValueOnce(pending.promise)
    const binding = { subject: 'dedicated', bindingId: 'fixture' }
    const channel: SavedProvider = {
      ...free, id: 'oauth', presetId: 'echoflowsihub', apiFormat: 'anthropic',
      credentialSource: {
        kind: 'echoflowsihub-app-oauth', ...binding, models: [{ id: model, protocol: 'anthropic_messages' }],
      },
    }
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue({
      ...binding, loggedIn: true, name: 'Dedicated', expiresAt: Date.now() + 900_000,
    })
    useProviderStore.setState({ providers: [channel] })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    const dedicated = within(screen.getByRole('region', { name: L('echoflowsihub.expressName') }))
    const quickStart = dedicated.getByRole('button', { name: L('echoflowsihub.start') })
    expect(quickStart).toBeEnabled()
    fireEvent.click(button('echoflowsihub.useFree'))
    expect(quickStart).toBeDisabled()
    fireEvent.click(quickStart)
    expect(start).not.toHaveBeenCalled()
    accounts.mockResolvedValue(main(complete))
    await act(async () => pending.resolve({ provider: free }))
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: free.id }))
  })

  it('rechecks the owner after the browser returns and never prepares models for another account', async () => {
    vi.useFakeTimers()
    accounts.mockResolvedValue(main(null))
    vi.mocked(echoflowApi.startDesktopAuth).mockResolvedValue({
      attemptId: 'fixture', authUrl: 'https://api.echoflowai.cc/desktop-login?request=fixture', expiresAt: Date.now() + 300_000,
    })
    vi.mocked(echoflowApi.desktopAuthStatus).mockResolvedValue({ status: 'authorized', account: signedIn })
    vi.mocked(echoflowApi.refreshAccount).mockResolvedValue({ account: { ...complete, userId: 'other' } })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    fireEvent.click(button('echoflowsihub.signInFree'))
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(echoflowApi.refreshAccount).toHaveBeenCalledExactlyOnceWith('main', signedIn.userId)
    expect(card().getByRole('alert')).toHaveTextContent(L('echoflowsihub.accountChanged'))
    expect(setup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('keeps the dedicated login closed while main authorization owns the browser', async () => {
    accounts.mockResolvedValue(main(null))
    vi.mocked(echoflowApi.startDesktopAuth).mockReturnValueOnce(new Promise(() => {}))
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    fireEvent.click(await screen.findByRole('button', { name: L('echoflowsihub.signInFree') }))
    expect(screen.getByRole('button', { name: L('echoflowsihub.signIn') })).toBeDisabled()
  })

  it('retains the explicit Key when free setup is retried after a temporary rejection', async () => {
    const second = { ...appKey, id: 'second', name: 'Second' }
    const both = main({ ...complete, tokens: [appKey, second] })
    accounts.mockResolvedValue(both)
    vi.mocked(echoflowApi.tokenUsage).mockResolvedValue({ usage: {}, tokenUsage: {} })
    const selected: SavedProvider = {
      ...free, id: 'selected', credentialSource: { kind: 'echoflow-main-free', tokenId: second.id,
        tokenName: second.name, accountId: signedIn.userId, freeModels: benefit.freeModels },
    }
    setup.mockRejectedValueOnce(new ApiError(429, { error: 'rate_limited' }))
      .mockResolvedValueOnce({ provider: selected })
    reload.mockImplementationOnce(async () => { useProviderStore.setState({ providers: [selected] }) })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowsihub.tokens')) })
    const key = within(card().getByRole('group', { name: /Second/ }))
    await act(async () => { fireEvent.click(key.getByRole('button', { name: L('echoflowsihub.keyForFree') })) })
    expect(button('common.retry')).toBeEnabled()
    await act(async () => { fireEvent.click(button('common.retry')) })
    const intent = { userId: signedIn.userId, tokenId: second.id }
    expect(setup.mock.calls).toEqual([[intent], [intent]])
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: selected.id }))
  })

  it('pins a sync to the saved configuration and keeps it out of a draft', async () => {
    const current = { ...free, editRevision: 'a'.repeat(64) }
    useProviderStore.setState({ providers: [current] })
    accounts.mockResolvedValue(main(complete))
    readStatus.mockResolvedValue({ status: {
      ...benefit, reason: undefined, ready: true, freeModels: [...benefit.freeModels, 'new-model'],
    } })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowsihub.syncModels')) })
    expect(setup).toHaveBeenCalledExactlyOnceWith({
      userId: signedIn.userId, tokenId: appKey.id, providerId: current.id, expectedRevision: current.editRevision,
    })
    expect(start).not.toHaveBeenCalled()
  })

  it('keeps the chosen replacement model and original binding through a failed save', async () => {
    accounts.mockResolvedValue(main(complete))
    useProviderStore.setState({ providers: [free] })
    readStatus.mockResolvedValue({ status: { ...benefit, ready: true, reason: undefined, freeModels: ['new-model'] } })
    setup.mockRejectedValueOnce(new ApiError(503, { error: 'catalog_failed' }))
      .mockRejectedValueOnce(new ApiError(503, { error: 'catalog_failed' }))
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    fireEvent.click(button('echoflowsihub.replacementModel'))
    fireEvent.click(await screen.findByRole('option', { name: 'new-model' }))
    await act(async () => { fireEvent.click(button('common.save')) })
    expect(card().getByRole('alert')).toHaveTextContent(L('echoflowsihub.catalogFailed'))
    await act(async () => { fireEvent.click(button('common.retry')) })
    const intent = { userId: signedIn.userId, model: 'new-model', tokenId: appKey.id, providerId: free.id }
    expect(setup.mock.calls).toEqual([[intent], [intent]])
    expect(start).not.toHaveBeenCalled()
  })

  it('blocks an accepted free setup when the allowance has since run out', async () => {
    reload.mockImplementationOnce(async () => { useProviderStore.setState({ providers: [] }) })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowsihub.useFree')) })
    expect(button('common.retry')).toBeEnabled()
    readStatus.mockResolvedValue({ status: {
      ...benefit, remainingToday: 0, canPrepare: false, reason: 'quota_exhausted',
    } })
    await act(async () => { fireEvent.click(button('settings.echoflowAPIOfficialLogin.freeRefresh')) })
    expect(card().getByRole('alert')).toHaveTextContent(L('echoflowsihub.freeExhausted'))
    expect(card().queryByRole('button', { name: L('common.retry') })).toBeNull()
    expect(start).not.toHaveBeenCalled()
    expect(setup).toHaveBeenCalledOnce()
  })

  it('lets the user abandon an obsolete setup receipt without writing the provider again', async () => {
    reload.mockImplementation(async () => { useProviderStore.setState({ providers: [] }) })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowsihub.useFree')) })
    expect(button('common.retry')).toBeEnabled()
    fireEvent.click(button('common.cancel'))
    expect(button('echoflowsihub.useFree')).toBeEnabled()
    expect(setup).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
  })

  it('explains a conflicting provider mapping without claiming the account or model was removed', async () => {
    setup.mockRejectedValueOnce(new ApiError(409, { error: 'CONFLICT' }))
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    fireEvent.click(await screen.findByRole('button', { name: L('echoflowsihub.useFree') }))
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.providerConflict'))
    expect(start).not.toHaveBeenCalled()
    expect(setup).toHaveBeenCalledOnce()
  })

  it('keeps allowance visible on a setup failure and retries only by explicit action', async () => {
    setup.mockRejectedValueOnce(new ApiError(400, { error: 'token_unavailable' }))
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    fireEvent.click(await screen.findByRole('button', { name: L('echoflowsihub.useFree') }))
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.keyFailedFree'))
    expect(screen.queryByText(L('settings.echoflowAPIOfficialLogin.freeStatusFailed'))).toBeNull()
    expect(card().getByText(/73/)).toBeVisible()
    expect(card().queryByText(L('settings.echoflowAPIOfficialLogin.freeReady'))).toBeNull()
    await waitFor(() => expect(button('common.retry')).toBeEnabled())
    expect(setup).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
    fireEvent.click(button('common.retry'))
    await waitFor(() => expect(start).toHaveBeenCalledOnce())
    expect(setup).toHaveBeenCalledTimes(2)
  })

  it.each(['store error', 'loading', 'missing provider', 'wrong account', 'wrong key'])(
    'only repeats reads after an accepted setup with %s', async failure => {
      reload.mockImplementationOnce(async () => {
        useProviderStore.setState({
          providers: failure === 'missing provider' ? [] : [free],
          error: failure === 'store error' ? 'offline' : null, isLoading: failure === 'loading',
        })
        if (failure === 'wrong account') accounts.mockResolvedValueOnce(main({ ...complete, userId: 'another' }))
        if (failure === 'wrong key') accounts.mockResolvedValueOnce(main(signedIn))
      })
      render(<EchoFlowAPIOfficialLogin onStart={start} />)
      fireEvent.click(await screen.findByRole('button', { name: L('echoflowsihub.useFree') }))
      expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.confirmFailed'))
      expect(start).not.toHaveBeenCalled()
      expect(card().queryByText(L('settings.echoflowAPIOfficialLogin.freeReady'))).toBeNull()
      await waitFor(() => expect(button('common.retry')).toBeEnabled())
      reload.mockImplementationOnce(async () => { useProviderStore.setState({ error: null, isLoading: false, providers: [free] }) })
      fireEvent.click(button('common.retry'))
      await waitFor(() => expect(start).toHaveBeenCalledOnce())
      expect(setup).toHaveBeenCalledOnce()
      expect(reload).toHaveBeenCalledTimes(2)
    },
  )

  it.each([
    ['session_required', 'echoflowApiOfficialLogin.needsRelogin'],
    ['quota_exhausted', 'echoflowsihub.freeExhausted'],
    ['attest_failed', 'echoflowsihub.attestFailed'],
    ['catalog_failed', 'echoflowsihub.catalogFailed'],
    ['token_list_failed', 'echoflowsihub.keyListFailed'],
    ['rate_limited', 'echoflowsihub.rateLimited'],
  ] as const)('explains %s without creating a key or falling back to paid models', async (reason, error) => {
    readStatus.mockResolvedValue({ status: {
      ...benefit, canPrepare: false, signedIn: reason !== 'session_required', reason,
      remainingToday: reason === 'quota_exhausted' ? 0 : 12,
    } })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    expect(await screen.findByRole('alert')).toHaveTextContent(L(error))
    expect(card().queryByRole('button', { name: L('echoflowsihub.useFree') })).toBeNull()
    expect(setup).not.toHaveBeenCalled()
    expect(echoflowApi.prepareMainToken).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('clears the free catalog when the account expires', async () => {
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(/free-model-a/)
    vi.mocked(echoflowApi.refreshAccount).mockResolvedValue({ account: { ...signedIn, live: false } })
    fireEvent.click(button('echoflowApiOfficialLogin.refresh'))
    await screen.findByText(L('echoflowApiOfficialLogin.needsRelogin'))
    expect(card().queryByText(/free-model-a/)).toBeNull()
    expect(card().queryByText(L('settings.echoflowAPIOfficialLogin.freeReady'))).toBeNull()
    expect(setup).not.toHaveBeenCalled()
  })

  it('asks for a replacement instead of moving an explicit model to the first free entry', async () => {
    accounts.mockResolvedValue(main(complete))
    useProviderStore.setState({ providers: [free] })
    readStatus.mockResolvedValue({ status: { ...benefit, ready: true, reason: undefined, freeModels: ['replacement'] } })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.modelUnavailable'))
    expect(button('echoflowsihub.replacementModel')).toBeEnabled()
    expect(setup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('offers reselection when the saved main model is retired even if the current override is still valid', async () => {
    accounts.mockResolvedValue(main(complete))
    useProviderStore.setState({ providers: [free], activeId: free.id })
    useSettingsStore.setState({ modelCatalogProviderId: free.id, currentModel: {
      id: 'free-model-a', name: 'A', description: '', context: '',
    } })
    readStatus.mockResolvedValue({ status: { ...benefit, ready: true, reason: undefined, freeModels: ['free-model-a'] } })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(/73/)
    expect(card().queryByText(L('settings.echoflowAPIOfficialLogin.freeReady'))).toBeNull()
    expect(button('echoflowsihub.replacementModel')).toBeEnabled()
    expect(setup).not.toHaveBeenCalled()
  })

  it('keeps replacement reachable when preparation discovers a removed model and uses only the explicit choice', async () => {
    setup.mockRejectedValueOnce(new ApiError(409, { error: 'model_unavailable' }))
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    fireEvent.click(await screen.findByRole('button', { name: L('echoflowsihub.useFree') }))
    await screen.findByText(L('echoflowsihub.modelUnavailable'))
    await waitFor(() => expect(button('settings.echoflowAPIOfficialLogin.freeRefresh')).toBeEnabled())
    fireEvent.click(button('echoflowsihub.replacementModel'))
    fireEvent.click(await screen.findByRole('option', { name: new RegExp(model) }))
    fireEvent.click(button('common.save'))
    await waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: free.id, modelId: model })))
    expect(setup).toHaveBeenLastCalledWith({ userId: signedIn.userId, model })
  })

  it('reports a changed main account rather than a quota failure and removes the previous allowance', async () => {
    readStatus.mockResolvedValueOnce({ status: benefit }).mockRejectedValueOnce(new ApiError(409, { error: 'grant_changed' }))
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(/free-model-a/)
    fireEvent.click(button('settings.echoflowAPIOfficialLogin.freeRefresh'))
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.accountChanged'))
    expect(card().queryByText(/free-model-a/)).toBeNull()
    expect(setup).not.toHaveBeenCalled()
  })

  it('keeps stale quota and model details out of a failed station status response', async () => {
    accounts.mockResolvedValue(main(complete))
    useProviderStore.setState({ providers: [free] })
    readStatus.mockResolvedValue({ status: {
      ...benefit, enabled: false, canPrepare: false, reason: 'status_failed', message: 'status_failed',
      remainingToday: 0,
    } })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    expect(await screen.findByRole('alert')).toHaveTextContent(L('settings.echoflowAPIOfficialLogin.freeStatusFailed'))
    expect(card().queryByText(/free-model-a/)).toBeNull()
    expect(card().queryByText(translate('en', 'settings.echoflowAPIOfficialLogin.freeRemaining', { remaining: '0' }))).toBeNull()
    expect(card().queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
    expect(setup).not.toHaveBeenCalled()
  })

  it('waits for the provider index after refreshing the account before allowing another setup', async () => {
    vi.mocked(echoflowApi.refreshAccount).mockResolvedValue({ account: signedIn })
    let complete!: () => void
    reload.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(/free-model-a/)
    fireEvent.click(button('echoflowApiOfficialLogin.refresh'))
    await waitFor(() => expect(reload).toHaveBeenCalledOnce())
    expect(button('echoflowsihub.useFree')).toBeDisabled()
    expect(button('echoflowsihub.payUse')).toBeDisabled()
    await act(async () => complete())
    expect(button('echoflowsihub.useFree')).toBeEnabled()
  })

  it('disables stale free models if an allowance refresh failed', async () => {
    accounts.mockResolvedValue(main(complete))
    useProviderStore.setState({ providers: [free] })
    readStatus.mockResolvedValueOnce({ status: { ...benefit, ready: true, reason: undefined } })
      .mockRejectedValueOnce(new Error('offline'))
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(L('settings.echoflowAPIOfficialLogin.freeReady'))
    fireEvent.click(button('settings.echoflowAPIOfficialLogin.freeRefresh'))
    await screen.findByText(L('settings.echoflowAPIOfficialLogin.freeStatusFailed'))
    expect(card().queryByText(L('settings.echoflowAPIOfficialLogin.freeReady'))).toBeNull()
    expect(card().queryByText(translate('en', 'settings.echoflowAPIOfficialLogin.freeRemaining', { remaining: '73' }))).toBeNull()
    expect(card().queryByText(/free-model-a/)).toBeNull()
    expect(card().queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
    expect(setup).not.toHaveBeenCalled()
  })

  it('withdraws free readiness when a draft still points to the previous Key', async () => {
    const version = (keyRevision: string): SavedProvider => ({
      ...free,
      credentialSource: {
        kind: 'echoflow-main-free', tokenName: appKey.name, accountId: complete.userId,
        tokenId: appKey.id, freeModels: benefit.freeModels, keyRevision,
      },
    })
    accounts.mockResolvedValue(main(complete))
    useProviderStore.setState({ providers: [version('a'.repeat(64))] })
    readStatus.mockResolvedValue({ status: { ...benefit, ready: true, reason: undefined } })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    fireEvent.click(button('echoflowsihub.adjust'))
    act(() => useProviderStore.setState({ providers: [version('b'.repeat(64))] }))
    expect(button('echoflowsihub.start')).toBeDisabled()
    expect(card().getByRole('alert')).toHaveTextContent(L('echoflowsihub.providerConflict'))
    expect(card().queryByText(L('settings.echoflowAPIOfficialLogin.freeReady'))).toBeNull()
    fireEvent.click(button('common.cancel'))
    expect(card().getByText(L('settings.echoflowAPIOfficialLogin.freeReady'))).toBeVisible()
    expect(start).not.toHaveBeenCalled()
  })

  it('recovers a configured free model after a provider read fails without another setup', async () => {
    accounts.mockResolvedValue(main(complete))
    useProviderStore.setState({ providers: [free], error: 'offline' })
    readStatus.mockResolvedValue({ status: { ...benefit, ready: true, reason: undefined } })
    reload.mockImplementationOnce(async () => { useProviderStore.setState({ error: null }) })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    expect(button('echoflowsihub.start')).toBeDisabled()
    expect(card().getByRole('alert')).toHaveTextContent(L('echoflowsihub.confirmFailed'))
    await act(async () => { fireEvent.click(button('common.retry')) })
    expect(button('echoflowsihub.start')).toBeEnabled()
    expect(reload).toHaveBeenCalledOnce()
    expect(setup).not.toHaveBeenCalled()
  })

  it('pins the revision selected for the main Key when activation is queued', async () => {
    const versioned = { ...paid, editRevision: 'a'.repeat(64) }
    accounts.mockResolvedValue(main(complete))
    useProviderStore.setState({ providers: [versioned] })
    const activate = vi.spyOn(useProviderStore.getState(), 'activateProvider').mockResolvedValue(undefined)
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    fireEvent.click(button('echoflowsihub.adjust'))
    await act(async () => { fireEvent.click(button('echoflowsihub.setDefault')) })
    expect(activate).toHaveBeenCalledExactlyOnceWith(paid.id, expect.objectContaining({ expectedRevision: versioned.editRevision }))
  })

  it.each([{ baseUrl: 'https://example.invalid' }, { presetId: 'custom' }])(
    'keeps an unrelated provider with copied benefit metadata out of the free shortcut (%o)', async changed => {
      accounts.mockResolvedValue(main(complete))
      useProviderStore.setState({ providers: [{ ...free, ...changed }] })
      readStatus.mockResolvedValue({ status: { ...benefit, ready: true, reason: undefined } })
      await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
      expect(card().queryByText(L('settings.echoflowAPIOfficialLogin.freeReady'))).toBeNull()
      expect(button('echoflowsihub.useFree')).toBeEnabled()
      expect(setup).not.toHaveBeenCalled()
    },
  )

  it.each(['missing', 'changed', 'pending'] as const)(
    'waits for the active benefit model when the catalog is %s', async phase => {
      const saved = { ...free, editRevision: 'a'.repeat(64) }
      const picked = { id: 'free-model-a', name: 'A', context: '', description: '' }
      accounts.mockResolvedValue(main(complete))
      useProviderStore.setState({ providers: [saved], activeId: saved.id })
      readStatus.mockResolvedValue({ status: { ...benefit, ready: true, reason: undefined } })
      if (phase !== 'missing') useSettingsStore.setState({
        modelCatalogProviderId: saved.id, currentModel: picked, modelSelectionPending: phase === 'pending',
        modelCatalogRevision: phase === 'changed' ? 'b'.repeat(64) : saved.editRevision,
      })
      await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
      expect(card().queryByText(L('settings.echoflowAPIOfficialLogin.freeReady'))).toBeNull()
      expect(card().queryByRole('button', { name: L('echoflowsihub.useFree') })).toBeNull()
      expect(card().queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
      act(() => useSettingsStore.setState({
        modelCatalogProviderId: saved.id, currentModel: picked, modelCatalogRevision: saved.editRevision,
        modelSelectionPending: false,
      }))
      fireEvent.click(button('echoflowsihub.start'))
      expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelId: picked.id, providerId: saved.id }))
      expect(setup).not.toHaveBeenCalled()
    },
  )

  it('keeps a custom URL with copied legacy account metadata out of the main billing shortcut', async () => {
    accounts.mockResolvedValue(main(complete))
    useProviderStore.setState({ providers: [{ ...paid, baseUrl: 'https://example.invalid' }] })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    expect(button('echoflowsihub.payUse')).toBeEnabled()
    expect(card().queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
  })

  it.each(['unconfirmed', 'changed', 'rejected'] as const)(
    'avoids a ready badge after a default change (%s)', async result => {
      const original = { ...free, editRevision: 'a'.repeat(64) }
      accounts.mockResolvedValue(main(complete))
      useProviderStore.setState({ providers: [original] })
      readStatus.mockResolvedValue({ status: { ...benefit, ready: true, reason: undefined } })
      vi.spyOn(useProviderStore.getState(), 'activateProvider').mockImplementation(async (_, request) => {
        if (result === 'rejected') throw new ApiError(409, { error: 'CONFLICT' })
        request?.onAccepted?.()
        if (result === 'changed') {
          const changed = { ...original, editRevision: 'b'.repeat(64) }
          useProviderStore.setState({ providers: [changed], activeId: changed.id })
          useSettingsStore.setState({
            modelCatalogProviderId: changed.id, modelCatalogRevision: changed.editRevision,
            currentModel: { id: model, name: model, context: '', description: '' },
          })
        }
      })
      await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
      expect(card().getByText(L('settings.echoflowAPIOfficialLogin.freeReady'))).toBeVisible()
      fireEvent.click(button('echoflowsihub.adjust'))
      await act(async () => { fireEvent.click(button('echoflowsihub.setDefault')) })
      expect(card().getByRole('alert')).toHaveTextContent(L(result === 'unconfirmed'
        ? 'echoflowsihub.defaultUnconfirmed' : 'echoflowsihub.providerConflict'))
      expect(card().queryByText(L('settings.echoflowAPIOfficialLogin.freeReady'))).toBeNull()
      expect(card().queryByText(L('echoflowsihub.defaultSaved'))).toBeNull()
      expect(start).not.toHaveBeenCalled()
    },
  )

  it('keeps an accepted default across a provider list failure and retries only the read', async () => {
    accounts.mockResolvedValue(main(complete))
    useProviderStore.setState({ providers: [free] })
    readStatus.mockResolvedValue({ status: { ...benefit, ready: true, reason: undefined } })
    const activate = vi.spyOn(useProviderStore.getState(), 'activateProvider').mockImplementation(async (_, request) => {
      request?.onAccepted?.()
      useProviderStore.setState({ isLoading: true })
      await new Promise(resolve => setTimeout(resolve, 10))
      useProviderStore.setState({ isLoading: false, error: 'read failed' })
    })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(L('settings.echoflowAPIOfficialLogin.freeReady'))
    fireEvent.click(button('echoflowsihub.adjust'))
    fireEvent.click(button('echoflowsihub.setDefault'))
    await waitFor(() => expect(useProviderStore.getState().error).toBe('read failed'))
    expect(card().getByRole('alert')).toHaveTextContent(L('echoflowsihub.defaultUnconfirmed'))
    reload.mockImplementation(async () => {
      useProviderStore.setState({ error: null, activeId: free.id, providers: [free] })
    })
    const observed = { id: model, name: model, description: '', context: '' }
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ provider: free, models: [observed] })
    vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ providerId: free.id, model: observed })
    fireEvent.click(button('common.retry'))
    expect(await screen.findByText(L('echoflowsihub.defaultSaved'))).toBeVisible()
    expect(activate).toHaveBeenCalledOnce()
    expect(setup).not.toHaveBeenCalled()
  })

  it('releases an unconfirmed default when the latest read confirms a different selection', async () => {
    accounts.mockResolvedValue(main(complete))
    useProviderStore.setState({ providers: [free] })
    readStatus.mockResolvedValue({ status: { ...benefit, ready: true, reason: undefined } })
    const activate = vi.spyOn(useProviderStore.getState(), 'activateProvider').mockImplementation(async (_, request) => {
      request?.onAccepted?.()
      useProviderStore.setState({ error: 'offline' })
    })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    fireEvent.click(button('echoflowsihub.adjust'))
    await act(async () => { fireEvent.click(button('echoflowsihub.setDefault')) })
    expect(card().getByRole('alert')).toHaveTextContent(L('echoflowsihub.defaultUnconfirmed'))
    reload.mockImplementation(async () => {
      useProviderStore.setState({ error: null, activeId: free.id, providers: [free] })
    })
    const actual = { id: 'free-model-a', name: 'A', description: '', context: '' }
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ provider: free, models: [actual] })
    vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ providerId: free.id, model: actual })
    await act(async () => { fireEvent.click(button('common.retry')) })
    expect(card().getByRole('alert')).toHaveTextContent(L('echoflowsihub.providerConflict'))
    expect(button('common.cancel')).toBeEnabled()
    fireEvent.click(button('common.cancel'))
    fireEvent.click(button('echoflowsihub.start'))
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelId: actual.id }))
    expect(activate).toHaveBeenCalledOnce()
  })

  it.each(['deleted', 'edited'])('keeps a v0.7.7 mapping %s during paid catalog lookup from being replayed', async change => {
    const receipt = { token: appKey, providerId: paid.id, editRevision: 'a'.repeat(64) }
    vi.mocked(echoflowApi.prepareMainToken).mockResolvedValue(receipt)
    vi.mocked(echoflowApi.channel).mockResolvedValue({
      models: [{ id: model, protocol: 'anthropic_messages' }], supportsProviderTarget: true,
    })
    reload.mockImplementation(async () => {
      useProviderStore.setState({ providers: change === 'deleted' ? [] : [{ ...paid, editRevision: 'b'.repeat(64) }] })
    })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(/free-model-a/)
    fireEvent.click(button('echoflowsihub.payUse'))
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.providerConflict'))
    expect(echoflowApi.channel).toHaveBeenCalledTimes(1)
    expect(start).not.toHaveBeenCalled()
  })

  it('prepares paid models only on request and validates the exact account, credential and model', async () => {
    vi.mocked(echoflowApi.prepareMainToken).mockResolvedValue({ token: appKey })
    const models = [{ id: model, protocol: 'anthropic_messages' }]
    vi.mocked(echoflowApi.channel).mockResolvedValueOnce({ models, group: 'main' })
      .mockImplementationOnce(async () => {
        accounts.mockResolvedValue(main(complete))
        return { models, id: paid.id }
      })
    reload.mockResolvedValueOnce(undefined)
    reload.mockImplementationOnce(async () => { useProviderStore.setState({ providers: [paid] }) })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(/free-model-a/)
    expect(echoflowApi.prepareMainToken).not.toHaveBeenCalled()
    fireEvent.click(button('echoflowsihub.payUse'))
    await waitFor(() => expect(start).toHaveBeenCalledOnce())
    expect(echoflowApi.prepareMainToken).toHaveBeenCalledExactlyOnceWith(signedIn.userId)
    expect(echoflowApi.channel).toHaveBeenLastCalledWith(
      { kind: 'account', endpoint: 'main', userId: signedIn.userId, id: appKey.id }, { model, group: 'main' },
    )
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ providerId: paid.id, modelId: model }))
    expect(setup).not.toHaveBeenCalled()
  })

  it('keeps paid setup available while the allowance is pending, and retries only the rejected paid action', async () => {
    readStatus.mockImplementationOnce(() => new Promise(() => {}))
    vi.mocked(echoflowApi.prepareMainToken).mockRejectedValue(new ApiError(400, { error: 'token_unavailable' }))
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    const paidCard = within(await screen.findByRole('region', { name: L('echoflowsihub.paid') }))
    const freeCard = within(card().getByRole('region', { name: L('settings.echoflowAPIOfficialLogin.freeTier') }))
    expect(freeCard.queryByText(L('echoflowsihub.paidBilling'))).toBeNull()
    const usePaid = paidCard.getByRole('button', { name: L('echoflowsihub.payUse') })
    expect(usePaid).toBeEnabled()
    fireEvent.click(usePaid)
    await waitFor(() => expect(paidCard.getByRole('alert')).toHaveTextContent(L('echoflowsihub.keyFailedFree')))
    expect(freeCard.queryByRole('alert')).toBeNull()
    fireEvent.click(paidCard.getByRole('button', { name: L('common.retry') }))
    await waitFor(() => expect(echoflowApi.prepareMainToken).toHaveBeenCalledTimes(2))
    expect(setup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('keeps the original paid confirmation across account and allowance refreshes', async () => {
    vi.mocked(echoflowApi.prepareMainToken).mockResolvedValue({ token: appKey })
    const models = [{ id: model, protocol: 'anthropic_messages' }]
    vi.mocked(echoflowApi.channel).mockResolvedValueOnce({ models, group: 'main' })
      .mockResolvedValueOnce({ models, id: paid.id })
    accounts.mockResolvedValue(main(complete))
    vi.mocked(echoflowApi.refreshAccount).mockResolvedValue({ account: complete })
    reload.mockResolvedValueOnce(undefined)
    reload.mockResolvedValueOnce(undefined)
    reload.mockImplementation(async () => { useProviderStore.setState({ providers: [paid] }) })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(/free-model-a/)
    fireEvent.click(button('echoflowsihub.payUse'))
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.confirmFailed'))
    fireEvent.click(button('echoflowApiOfficialLogin.refresh'))
    await waitFor(() => expect(button('settings.echoflowAPIOfficialLogin.freeRefresh')).toBeEnabled())
    fireEvent.click(button('settings.echoflowAPIOfficialLogin.freeRefresh'))
    await waitFor(() => expect(button('common.retry')).toBeEnabled())
    fireEvent.click(button('common.retry'))
    await waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: paid.id })))
    expect(echoflowApi.prepareMainToken).toHaveBeenCalledOnce()
    expect(echoflowApi.channel).toHaveBeenCalledTimes(2)
    // Catalog lookup, post-save confirmation, manual refresh, read-only retry.
    expect(reload).toHaveBeenCalledTimes(4)
    expect(setup).not.toHaveBeenCalled()
  })

  it.each(['reset', 'bind'])('reloads saved providers after a main Key %s before starting a new draft', async action => {
    const existing = { ...complete, tokens: [action === 'reset' ? appKey : { ...appKey, hasKey: false, keyPreview: '' }] }
    accounts.mockResolvedValue(main(existing))
    const rotated = { ...paid, editRevision: 'new-key' }
    useProviderStore.setState({ providers: [paid] })
    reload.mockImplementation(async () => { useProviderStore.setState({ providers: [rotated] }) })
    vi.mocked(echoflowApi.tokenUsage).mockResolvedValue({ usage: {}, tokenUsage: {} })
    vi.mocked(echoflowApi.refreshAccount).mockResolvedValue({ account: complete })
    vi.mocked(echoflowApi.resetTokenKey).mockResolvedValue({ token: appKey })
    vi.mocked(echoflowApi.bindTokenKey).mockResolvedValue({ token: appKey })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowsihub.tokens')) })
    const actionKey = action === 'reset' ? 'settings.echoflowAPIOfficialLogin.freeReset' : 'echoflowsihub.bindKey'
    fireEvent.click(button(actionKey))
    const dialog = within(screen.getByRole('dialog'))
    if (action === 'bind') {
      fireEvent.change(dialog.getByLabelText(L('echoflowsihub.bindKeyInput')), { target: { value: 'sk-test-fixture' } })
    }
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: L(actionKey) })) })
    expect(echoflowApi.refreshAccount).toHaveBeenCalledExactlyOnceWith('main', signedIn.userId)
    expect(reload).toHaveBeenCalledOnce()
    expect(useProviderStore.getState().providers[0]?.editRevision).toBe('new-key')
    fireEvent.click(within(card().getByRole('region', { name: L('echoflowsihub.paid') })).getByRole('button', { name: L('echoflowsihub.start') }))
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: paid.id }))
    expect(setup).not.toHaveBeenCalled()
  })

  it('shows each configured model with its own billing and uses the saved paid mapping for this draft', async () => {
    accounts.mockResolvedValue(main(complete))
    const mapped = { ...paid, models: { ...paid.models, main: 'paid-main', haiku: 'paid-small' } }
    useProviderStore.setState({ providers: [free, mapped] })
    readStatus.mockResolvedValue({ status: { ...benefit, ready: true, reason: undefined } })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(L('settings.echoflowAPIOfficialLogin.freeReady'))
    const byPurpose = (key: TranslationKey) => within(card().getByRole('region', { name: L(key) }))
    const freeCard = byPurpose('settings.echoflowAPIOfficialLogin.freeTier')
    const paidCard = byPurpose('echoflowsihub.paid')
    expect(freeCard.getByText(L('echoflowsihub.freeBilling'))).toBeVisible()
    expect(freeCard.queryByText(L('echoflowsihub.paidBilling'))).toBeNull()
    expect(paidCard.getByText(L('echoflowsihub.paidBilling'))).toBeVisible()
    expect(paidCard.getByText('paid-main')).toBeVisible()
    fireEvent.click(paidCard.getByRole('button', { name: L('echoflowsihub.adjust') }))
    fireEvent.click(paidCard.getByRole('button', { name: L('echoflowsihub.sessionModel') }))
    fireEvent.click(await screen.findByRole('option', { name: /paid-small/ }))
    fireEvent.click(paidCard.getByRole('button', { name: L('echoflowsihub.start') }))
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: paid.id, modelId: 'paid-small' }))
    expect(echoflowApi.prepareMainToken).not.toHaveBeenCalled()
    expect(echoflowApi.channel).not.toHaveBeenCalled()
    expect(useProviderStore.getState().activeId).toBe('unrelated')
  })

  it.each(['expired', 'revoked', 'exhausted', '2'])('rejects an unavailable stored key (%s) despite a cached ready flag', async status => {
    accounts.mockResolvedValue(main({ ...complete, tokens: [{ ...appKey, status }] }))
    readStatus.mockResolvedValue({ status: { ...benefit, ready: true, reason: undefined } })
    useProviderStore.setState({ providers: [free, paid] })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(/free-model-a.*free-model-b/)
    expect(card().queryByText(L('settings.echoflowAPIOfficialLogin.freeReady'))).toBeNull()
    expect(card().queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
    expect(setup).not.toHaveBeenCalled()
  })

  it('keeps a confirmed key and opens advanced configuration if the catalog omits the protocol', async () => {
    const configure = vi.fn()
    vi.mocked(echoflowApi.prepareMainToken).mockResolvedValue({ token: appKey })
    vi.mocked(echoflowApi.channel).mockResolvedValue({ models: [{ id: 'server-model' }] })
    accounts.mockResolvedValue(main(complete))
    reload.mockResolvedValue(undefined)
    render(<EchoFlowAPIOfficialLogin onStart={start} onAddFromToken={configure} />)
    await screen.findByText(/free-model-a/)
    fireEvent.click(button('echoflowsihub.payUse'))
    await waitFor(() => expect(configure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      endpoint: 'main', userId: complete.userId, tokenId: appKey.id,
    })))
    expect(echoflowApi.channel).toHaveBeenCalledOnce()
    expect(setup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })
})
