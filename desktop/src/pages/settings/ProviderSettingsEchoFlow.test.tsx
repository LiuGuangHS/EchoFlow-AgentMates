import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { providersApi } from '../../api/providers'
import { endConnection } from '../../api/connectionLifetime'
import type { EchoFlowAccount } from '../../api/echoflow'
import { browserHost } from '../../lib/desktopHost/browserHost'
import { useProviderStore } from '../../stores/providerStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useUIStore } from '../../stores/uiStore'
import { BUNDLED_PROVIDER_PRESETS } from '../../config/providerPresets'
import { translate } from '../../i18n'
import { DesktopSettings } from '../Settings'
import { ProviderSettings } from './ProviderSettings'

vi.mock('../../components/settings/ClaudeOfficialLogin', () => ({ ClaudeOfficialLogin: () => null }))
vi.mock('../../components/settings/ChatGPTOfficialLogin', () => ({ ChatGPTOfficialLogin: () => null }))
vi.mock('../../components/settings/GrokOfficialLogin', () => ({ GrokOfficialLogin: () => null }))
vi.mock('../../components/settings/DeepSeekAccountLogin', () => ({ DeepSeekAccountLogin: () => null }))
vi.mock('../../components/settings/OfficialProviderModelSettings', () => ({ OfficialProviderModelSettings: () => null }))

// Every EchoFlow API method and every desktop host capability is a controlled
// mock: no real web login, no network, no keychain, no real account or token.
const hostMocks = vi.hoisted(() => ({
  openLogin: vi.fn(),
  setLoginBounds: vi.fn(),
  cancelLogin: vi.fn(),
  signOut: vi.fn(),
  whenAccountRestored: vi.fn(),
  open: vi.fn(),
}))
const apiMocks = vi.hoisted(() => ({
  getAccounts: vi.fn(),
  bindAccount: vi.fn(),
  refreshAccount: vi.fn(),
  updateEndpoint: vi.fn(),
  selectToken: vi.fn(),
  personalKeys: vi.fn(),
  echoflowsihubStatus: vi.fn(),
  echoflowsihubLogout: vi.fn(),
  getTokenKey: vi.fn(),
  createToken: vi.fn(),
  createProviderFromToken: vi.fn(),
  testProviderFromToken: vi.fn(),
  fetchModelsFromToken: vi.fn(),
  disconnectAccount: vi.fn(),
}))
vi.mock('../../api/echoflow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/echoflow')>()
  return { ...actual, echoflowApi: apiMocks }
})

const L = (key: Parameters<typeof translate>[1]) => translate('en', key)
const endpointTab = (endpoint: 'main' | 'dedicated') =>
  L(endpoint === 'main' ? 'echoflowsihub.main' : 'echoflowApiOfficialLogin.endpointDedicated')
const accountName = (endpoint: 'main' | 'dedicated') =>
  L(endpoint === 'main' ? 'echoflowsihub.sihubName' : 'echoflowsihub.expressName')
function mainMenu() {
  fireEvent.click(screen.getByRole('button', { name: translate('en', 'echoflowsihub.more', { name: accountName('main') }) }))
}

const mainAccount: EchoFlowAccount = {
  userId: 'main-user',
  username: 'Main User',
  endpoint: 'main',
  tokens: [{ id: 'shared-token-id', name: 'Main key', keyPreview: 'sk-main…1234' }],
}

const accountsResponse = (main: EchoFlowAccount | null = mainAccount, dedicated: EchoFlowAccount | null = null) => ({
  account: main,
  accounts: { main, dedicated },
})

describe('ProviderSettings EchoFlow official account entry', () => {
  beforeEach(() => {
    window.desktopHost = {
      ...browserHost,
      capabilities: { ...browserHost.capabilities, echoFlowAccount: true },
      echoFlow: {
        openLogin: hostMocks.openLogin,
        setLoginBounds: hostMocks.setLoginBounds,
        cancelLogin: hostMocks.cancelLogin,
        signOut: hostMocks.signOut,
        whenAccountRestored: hostMocks.whenAccountRestored,
      },
      shell: { ...browserHost.shell, open: hostMocks.open },
    } as unknown as typeof browserHost

    for (const fn of Object.values(hostMocks)) fn.mockReset()
    for (const fn of Object.values(apiMocks)) fn.mockReset()
    hostMocks.whenAccountRestored.mockResolvedValue(false)
    hostMocks.setLoginBounds.mockResolvedValue(undefined)
    hostMocks.cancelLogin.mockResolvedValue(undefined)
    hostMocks.open.mockResolvedValue(undefined)
    hostMocks.signOut.mockResolvedValue(undefined)

    apiMocks.personalKeys.mockResolvedValue({ keys: [] })
    apiMocks.echoflowsihubStatus.mockResolvedValue({ loggedIn: false })
    apiMocks.getAccounts.mockResolvedValue(accountsResponse())
    apiMocks.refreshAccount.mockResolvedValue({ account: mainAccount })
    apiMocks.bindAccount.mockResolvedValue({ account: mainAccount })
    apiMocks.updateEndpoint.mockResolvedValue({ account: mainAccount })
    apiMocks.selectToken.mockResolvedValue({ token: { id: 'shared-token-id', name: 'Main key', keyPreview: 'sk-main…1234' } })
    apiMocks.getTokenKey.mockResolvedValue({ token: { id: 'shared-token-id', name: 'Main key', key: 'fake-key' } })
    apiMocks.createToken.mockResolvedValue({ account: mainAccount })
    apiMocks.disconnectAccount.mockResolvedValue({ ok: true })
    apiMocks.createProviderFromToken.mockResolvedValue({ provider: { id: 'new-echoflow' } } as never)
    apiMocks.testProviderFromToken.mockResolvedValue({ result: { ok: true } })
    apiMocks.fetchModelsFromToken.mockResolvedValue({ ok: true, models: [] })

    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [], activeId: null })
    vi.spyOn(providersApi, 'magpie').mockRejectedValue(new Error('offline'))
    vi.spyOn(providersApi, 'getSettings').mockResolvedValue({})
    vi.spyOn(providersApi, 'create').mockResolvedValue({ provider: { id: 'unexpected' } } as never)
    vi.spyOn(useSettingsStore.getState(), 'fetchAll').mockResolvedValue()
    useSettingsStore.setState({ locale: 'en' })
    useUIStore.setState({ activeSettingsTab: 'providers', pendingSettingsTab: null })
    useProviderStore.setState({ presets: BUNDLED_PROVIDER_PRESETS })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    delete (window as { desktopHost?: unknown }).desktopHost
  })

  it('renders the EchoFlow official account entry after the provider panel mounts', async () => {
    render(<ProviderSettings />)
    expect(await screen.findByText(/main-user/)).toBeInTheDocument()
    expect(screen.getByTestId('echoflow-api-official-provider')).toBeInTheDocument()
  })

  const channel = {
    id: 'sihub', name: 'Saved channel', presetId: 'echoflowsihub', baseUrl: 'https://fixture.invalid',
    apiKey: '', apiFormat: 'anthropic' as const, models: { main: 'model', sonnet: 'model', haiku: 'model', opus: 'model' },
    credentialSource: { kind: 'echoflowsihub-app-oauth' as const, subject: 'user', bindingId: 'binding', models: [] },
  }

  it('keeps a saved SiHub channel disabled until its binding is confirmed', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [channel], activeId: null })
    const status = Promise.withResolvers<void>()
    apiMocks.echoflowsihubStatus.mockReturnValueOnce(status.promise)
    render(<ProviderSettings />)
    fireEvent.click(screen.getByRole('tab', { name: /Official sign-in/ }))
    const card = within(await screen.findByTestId('provider-sihub'))
    const activate = card.getByRole('button', { name: L('settings.providers.setDefault') })
    expect(activate).toBeDisabled()
    await act(async () => status.reject(new Error('offline')))
    expect(activate).toBeDisabled()
    expect(card.getByRole('button', { name: L('settings.providers.test') })).toBeDisabled()
  })

  it('checks the new host before enabling tests for a SiHub id shared with the old host', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [channel], activeId: channel.id })
    const old = Promise.withResolvers<object>()
    apiMocks.echoflowsihubStatus.mockReturnValueOnce(old.promise).mockResolvedValue({ loggedIn: false })
    render(<ProviderSettings />)
    await screen.findByTestId('provider-sihub')
    await act(async () => {
      endConnection()
      await useProviderStore.getState().fetchProviders()
      old.resolve({ loggedIn: true, subject: 'user', bindingId: 'binding', expiresAt: 99999 })
    })
    const card = within(await screen.findByTestId('provider-sihub'))
    expect(card.getByRole('button', { name: L('settings.providers.test') })).toBeDisabled()
    expect(apiMocks.echoflowsihubStatus).toHaveBeenCalledTimes(2)
  })

  it('retires a pending SiHub test on sign-out even when the saved channel stays listed', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [channel], activeId: channel.id })
    apiMocks.echoflowsihubStatus.mockResolvedValue({ loggedIn: true, subject: 'user', bindingId: 'binding', expiresAt: 99999 })
    apiMocks.echoflowsihubLogout.mockResolvedValue({ revoked: true })
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof providersApi.test>>>()
    const probe = vi.spyOn(providersApi, 'test').mockReturnValue(pending.promise)
    render(<ProviderSettings />)
    const card = within(await screen.findByTestId('provider-sihub'))
    const button = card.getByRole('button', { name: L('settings.providers.test') })
    await waitFor(() => expect(button).toBeEnabled())
    fireEvent.click(button)
    fireEvent.click(screen.getByRole('button', { name: translate('en', 'echoflowsihub.more', { name: accountName('dedicated') }) }))
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.logout') }))
    await card.findByText(L('echoflowsihub.loginRequired'))
    await act(async () => pending.resolve({ result: { connectivity: { success: true, latencyMs: 317 } } }))
    expect(card.queryByText(/317ms/)).toBeNull()
    expect(button).toBeDisabled()
    expect(probe).toHaveBeenCalledOnce()
  })

  it('labels and searches the main account separately and opens the authorized channel after sign-in', async () => {
    const main = {
      id: 'main-channel', presetId: 'echoflowai', baseUrl: 'https://api.echoflowai.cc', name: 'Daily',
      apiKey: '', apiFormat: 'anthropic' as const, models: { main: 'Model', sonnet: 'Model', haiku: 'Model', opus: 'Model' },
      credentialSource: { kind: 'echoflow-token' as const, endpoint: 'main' as const, tokenId: '7', accountId: 'main-user' },
    }
    const oauth = {
      ...main, id: 'oauth-channel', name: 'EchoFlow SiHub', presetId: 'echoflowsihub', baseUrl: 'https://expapi.echoflowai.cc',
      credentialSource: { kind: 'echoflowsihub-app-oauth' as const, subject: 'u', bindingId: 'b', models: [] },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [main, oauth], activeId: main.id })
    hostMocks.openLogin.mockImplementation(async () => {
      apiMocks.echoflowsihubStatus.mockResolvedValue({ loggedIn: true, subject: 'u', bindingId: 'b', expiresAt: 99999 })
      return 'authenticated'
    })
    render(<ProviderSettings />)
    const card = await screen.findByTestId('provider-main-channel')
    expect(card).toHaveTextContent(endpointTab('main'))
    expect(card).not.toHaveTextContent(endpointTab('dedicated'))
    const search = screen.getByLabelText(L('settings.providers.search.label'))
    fireEvent.change(search, { target: { value: 'SiHub' } })
    expect(screen.getByTestId('provider-main-channel')).toBeVisible()
    fireEvent.change(search, { target: { value: endpointTab('dedicated') } })
    expect(screen.queryByTestId('provider-main-channel')).not.toBeInTheDocument()
    fireEvent.change(search, { target: { value: endpointTab('main') } })
    expect(screen.getByTestId('provider-main-channel')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.signIn') }))
    const authCard = await screen.findByTestId('provider-oauth-channel')
    expect(authCard).toHaveTextContent(L('echoflowsihub.authGroup'))
    expect(search).toHaveValue('')
    expect(useProviderStore.getState().activeId).toBe(main.id)
    const activate = within(authCard).getByRole('button', { name: L('settings.providers.setDefault') })
    await waitFor(() => expect(activate).toBeEnabled())
    apiMocks.echoflowsihubLogout.mockResolvedValue({ revoked: true })
    fireEvent.click(screen.getByRole('button', { name: translate('en', 'echoflowsihub.more', { name: accountName('dedicated') }) }))
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.logout') }))
    await waitFor(() => expect(activate).toBeDisabled())
    expect(authCard).toHaveTextContent(L('echoflowsihub.loginRequired'))
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [oauth], activeId: oauth.id })
    await act(async () => useProviderStore.getState().fetchProviders())
    fireEvent.click(screen.getByRole('tab', { name: new RegExp(L('settings.providers.tabs.apiKey')) }))
    expect(screen.getByText(L('settings.providers.apiKeyEmpty.title'))).toBeVisible()
  })

  it('exposes both main and dedicated endpoint entries inside the card', async () => {
    render(<ProviderSettings />)
    await screen.findByText(/main-user/)
    const card = within(screen.getByTestId('echoflow-api-official-provider'))
    expect(card.getByRole('region', { name: accountName('main') })).toBeInTheDocument()
    expect(card.getByRole('region', { name: accountName('dedicated') })).toBeInTheDocument()
  })

  it('signs in with the selected endpoint and refreshes that account', async () => {
    apiMocks.getAccounts.mockResolvedValueOnce(accountsResponse(null, null))
    apiMocks.refreshAccount.mockReturnValue(new Promise(() => {}))
    hostMocks.openLogin.mockResolvedValue('authenticated')
    render(<ProviderSettings />)

    await waitFor(() => expect(apiMocks.getAccounts).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole('button', { name: L('echoflowApiOfficialLogin.signIn') }))
    await waitFor(() => expect(hostMocks.openLogin).toHaveBeenCalledWith('main', expect.any(String), null))
    expect(await screen.findByText(/main-user/)).toBeInTheDocument()
    expect(screen.getByTestId('echoflow-account-status').className).toContain('bg-[var(--color-success)]')
    await waitFor(() => expect(apiMocks.refreshAccount).toHaveBeenCalledWith('main'))
  })

  it('keeps the settings rail usable and preserves the account page on cancel', async () => {
    hostMocks.openLogin.mockReturnValue(new Promise(() => {}))
    const { unmount } = render(<DesktopSettings />)
    await screen.findByText(/main-user/)
    mainMenu()
    const scroller = screen.getByTestId('settings-page-frame').parentElement!
    scroller.scrollTop = 90
    const signIn = screen.getByRole('button', { name: L('echoflowsihub.switchAccount') })
    expect(screen.getByRole('button', { name: L('echoflowApiOfficialLogin.browserAuthSignIn') })).toBeVisible()
    fireEvent.click(signIn)
    const [, firstId] = hostMocks.openLogin.mock.calls[0]!
    const login = screen.getByRole('region', { name: L('echoflowApiOfficialLogin.signIn') })
    expect(login.parentElement).toBe(scroller.parentElement)
    expect(scroller).toHaveAttribute('inert')
    expect(screen.getByRole('navigation', { name: L('settings.title') })).toBeVisible()
    fireEvent.click(within(login).getByRole('button', { name: L('echoflowApiOfficialLogin.cancel') }))
    expect(hostMocks.cancelLogin).toHaveBeenCalledExactlyOnceWith(firstId)
    expect(scroller).not.toHaveAttribute('inert')
    expect(scroller.scrollTop).toBe(90)
    expect(screen.getByRole('region', { name: accountName('dedicated') })).toBeVisible()
    expect(signIn).toHaveFocus()

    fireEvent.click(signIn)
    const [, secondId] = hostMocks.openLogin.mock.calls[1]!
    expect(secondId).not.toEqual(firstId)
    fireEvent.click(screen.getByRole('button', { name: L('settings.tab.about') }))
    expect(hostMocks.cancelLogin).toHaveBeenLastCalledWith(secondId)
    expect(screen.queryByRole('region', { name: L('echoflowApiOfficialLogin.signIn') })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: L('settings.tab.providers') }))
    await screen.findByText(/main-user/)
    mainMenu()
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.switchAccount') }))
    expect(hostMocks.openLogin).toHaveBeenCalledTimes(3)
    const [, thirdId] = hostMocks.openLogin.mock.calls[2]!
    unmount()
    expect(hostMocks.cancelLogin).toHaveBeenLastCalledWith(thirdId)
    expect(hostMocks.cancelLogin).toHaveBeenCalledTimes(3)
  })

  it('does not refresh the account when the desktop login is cancelled or fails', async () => {
    apiMocks.getAccounts.mockResolvedValue(accountsResponse(null, null))
    hostMocks.openLogin
      .mockResolvedValueOnce('cancelled')
      .mockRejectedValueOnce(new Error('embedded login failed'))
    render(<ProviderSettings />)

    fireEvent.click(await screen.findByRole('button', { name: L('echoflowApiOfficialLogin.signIn') }))
    await waitFor(() => expect(hostMocks.openLogin).toHaveBeenCalledTimes(1))
    expect(apiMocks.refreshAccount).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: L('echoflowApiOfficialLogin.signIn') }))
    await waitFor(() => expect(screen.getByText(L('echoflowApiOfficialLogin.signInFailed'))).toBeInTheDocument())
    expect(apiMocks.refreshAccount).not.toHaveBeenCalled()
  })

  it('re-reads the accounts when the startup restore finishes', async () => {
    let resolveRestore: (restored: boolean) => void = () => {}
    const mainRestore = new Promise<boolean>((resolve) => { resolveRestore = resolve })
    hostMocks.whenAccountRestored.mockImplementation(endpoint => endpoint === 'main' ? mainRestore : Promise.resolve(false))
    const stored = { ...mainAccount, live: false }
    apiMocks.getAccounts
      .mockResolvedValueOnce(accountsResponse(stored, null))
      .mockResolvedValue(accountsResponse(mainAccount, null))
    render(<ProviderSettings />)

    expect(await screen.findByText(L('echoflowApiOfficialLogin.needsRelogin'))).toBeInTheDocument()
    expect(screen.getByTestId('echoflow-account-status')).not.toHaveClass('bg-[var(--color-success)]')
    expect(within(screen.getByRole('region', { name: accountName('main') })).queryByText(L('echoflowsihub.connected'))).not.toBeInTheDocument()
    expect(apiMocks.getAccounts).toHaveBeenCalledTimes(1)

    await act(async () => { resolveRestore(true) })

    await waitFor(() => expect(screen.queryByText(L('echoflowApiOfficialLogin.needsRelogin'))).not.toBeInTheDocument())
    expect(apiMocks.getAccounts).toHaveBeenCalledTimes(2)
    expect(screen.getByText(/Main key.*sk-main…1234/)).toBeInTheDocument()
  })

  it('signs out and clears the bound account status', async () => {
    const consoleError = vi.spyOn(console, 'error')
    render(<ProviderSettings />)
    await screen.findByText(/main-user/)
    expect(screen.getByTestId('echoflow-account-status').className).toContain('bg-[var(--color-success)]')

    mainMenu()
        fireEvent.click(screen.getByRole('button', { name: L('echoflowApiOfficialLogin.unbind') }))

    await waitFor(() => expect(hostMocks.signOut).toHaveBeenCalledWith('main'))
    await waitFor(() => expect(screen.getByTestId('echoflow-account-status').className).toContain('bg-[var(--color-text-tertiary)]'))
    expect(consoleError.mock.calls.filter(([message]) => String(message).includes('Cannot update a component'))).toEqual([])
  })

  it('keeps the account status bound when the other endpoint remains connected', async () => {
    apiMocks.getAccounts.mockResolvedValue(accountsResponse(mainAccount, { ...mainAccount, endpoint: 'dedicated', userId: 'dedicated-user' }))
    render(<ProviderSettings />)
    await screen.findByText(/main-user/)

    mainMenu()
        fireEvent.click(screen.getByRole('button', { name: L('echoflowApiOfficialLogin.unbind') }))

    await waitFor(() => expect(hostMocks.signOut).toHaveBeenCalledWith('main'))
    await waitFor(() => expect(screen.queryByText(/main-user/)).not.toBeInTheDocument())
    expect(screen.getByTestId('echoflow-account-status').className).toContain('bg-[var(--color-success)]')
  })

  it('keeps the entry unbound when no account is stored', async () => {
    apiMocks.getAccounts.mockResolvedValue(accountsResponse(null, null))
    render(<ProviderSettings />)
    await waitFor(() => expect(screen.getByTestId('echoflow-account-status').className).toContain('bg-[var(--color-text-tertiary)]'))
    expect(await screen.findByRole('button', { name: L('echoflowApiOfficialLogin.signIn') })).toBeInTheDocument()
  })

  it('requires a valid manual proxy even when the account supplies the credential', async () => {
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: L('echoflowsihub.tokens') }))
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.advanced') }))
    const dialog = within(await screen.findByRole('dialog'))
    fireEvent.change(dialog.getByRole('textbox', { name: /Main Model/ }), { target: { value: 'fixture-model' } })
    const catalog = dialog.getByRole('button', { name: 'Fetch models' })
    const probe = dialog.getByRole('button', { name: 'Test Connection' })
    const save = dialog.getByRole('button', { name: 'Add' })
    expect(dialog.queryByText(L('settings.providers.fetchModelsApiKeyHint'))).toBeNull()
    fireEvent.click(dialog.getByRole('radio', { name: 'Manual' }))
    for (const action of [catalog, probe, save]) expect(action).toBeDisabled()
    fireEvent.change(dialog.getByRole('textbox', { name: /Proxy URL/ }), { target: { value: 'http://proxy.test:7890' } })
    for (const action of [catalog, probe, save]) expect(action).toBeEnabled()
    fireEvent.click(catalog)
    await waitFor(() => expect(apiMocks.fetchModelsFromToken).toHaveBeenCalledExactlyOnceWith({
      endpoint: 'main', userId: 'main-user', tokenId: 'shared-token-id',
    }))
  })

  it('blocks unsupported token JSON edits but still fills supported model fields', async () => {
    vi.mocked(providersApi.getSettings).mockResolvedValue({ env: { CUSTOM_ENV: 'existing' }, keep: true })
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: L('echoflowsihub.tokens') }))
    fireEvent.click(screen.getByRole('button', { name: L('echoflowsihub.advanced') }))
    const dialog = within(await screen.findByRole('dialog'))
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    await waitFor(() => expect(editor.value).toContain('CUSTOM_ENV'))
    const add = dialog.getByRole('button', { name: 'Add' })
    const env = { ANTHROPIC_MODEL: 'pasted-model', CUSTOM_ENV: 'existing' }
    for (const draft of [{ env: { ...env, CUSTOM_ENV: 'changed' } }, { env, extra: 'new' }]) {
      fireEvent.change(editor, { target: { value: JSON.stringify(draft) } })
      expect(dialog.getByPlaceholderText(L('settings.providers.modelIdPlaceholder'))).toHaveValue('pasted-model')
      expect(add).toBeDisabled()
      expect(dialog.getByRole('alert')).toHaveTextContent(L('settings.providers.tokenSettingsUnsupported'))
      expect(JSON.parse(editor.value)).toMatchObject(draft)
      fireEvent.click(add)
      expect(apiMocks.createProviderFromToken).not.toHaveBeenCalled()
    }
    fireEvent.change(editor, { target: { value: JSON.stringify({ env, keep: true }) } })
    expect(dialog.queryByRole('alert')).toBeNull()
    vi.mocked(providersApi.list).mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(add)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(await screen.findByText(L('settings.providers.savedRefreshFailed'))).toHaveAttribute('role', 'alert')
    expect(apiMocks.createProviderFromToken).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      tokenId: 'shared-token-id', models: expect.objectContaining({ main: 'pasted-model' }),
    }))
    expect(apiMocks.createProviderFromToken.mock.lastCall![0]).not.toHaveProperty('settingsChanges')
    expect(providersApi.create).not.toHaveBeenCalled()
  })

  it('creates a provider from the account token through the real add-from-token callback', async () => {
    render(<ProviderSettings />)

    fireEvent.click(await screen.findByRole('button', { name: L('echoflowsihub.tokens') }))
    const tokenButton = screen.getByRole('button', { name: L('echoflowsihub.advanced') })
    fireEvent.click(tokenButton)

    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByDisplayValue('EchoFlow SiHub Main · Main key')).toBeInTheDocument()
    expect(dialog.getByDisplayValue('https://api.echoflowai.cc')).toBeInTheDocument()
    expect(dialog.getByText('sk-main…1234')).toBeInTheDocument()
    expect(dialog.getByText(L('settings.providers.tokenKeyManaged'))).toBeInTheDocument()
    expect(dialog.queryByPlaceholderText('sk-...')).not.toBeInTheDocument()

    fireEvent.change(dialog.getByPlaceholderText(L('settings.providers.modelIdPlaceholder')), {
      target: { value: 'claude-sonnet-4' },
    })
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(apiMocks.createProviderFromToken).toHaveBeenCalledWith(expect.objectContaining({
      endpoint: 'main',
      tokenId: 'shared-token-id',
      tokenName: 'Main key',
      keyPreview: 'sk-main…1234',
      baseUrl: 'https://api.echoflowai.cc',
      models: expect.objectContaining({ main: 'claude-sonnet-4' }),
    })))
    expect(providersApi.create).not.toHaveBeenCalled()
  })
})
