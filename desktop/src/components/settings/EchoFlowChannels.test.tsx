import type { ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { modelsApi } from '@/api/models'
import { ECHOFLOW_BASE_URLS, echoflowApi, type EchoFlowCatalog } from '@/api/echoflow'
import { translate, type TranslationKey } from '@/i18n'
import { useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { SavedProvider } from '@/types/provider'
import { EchoFlowChannels } from './EchoFlowChannels'

vi.mock('@/api/echoflow')

const l = (key: TranslationKey) => translate('en', key)
const first = { id: 'a', name: 'Alpha', keyPreview: 'sk-…1234', group: 'Research' }
const second = { id: 'b', name: 'Beta', keyPreview: 'sk-…5678', group: 'Build' }
const account = { userId: 'owner', tokens: [first, second] }
const oauth = { loggedIn: true as const, supportsGrantId: true, subject: 'user', bindingId: 'initial', expiresAt: 99999 }
const model = { id: 'Code-A', protocol: 'anthropic_messages' }
const props: ComponentProps<typeof EchoFlowChannels> = {
  endpoint: 'main', account, busy: false, currency: new Intl.NumberFormat('en'), onAddFromToken: vi.fn(),
}
const dedicated = { ...props, endpoint: 'dedicated' as const, account: null }
const channel = vi.mocked(echoflowApi.channel)
const listKeys = vi.mocked(echoflowApi.personalKeys)
const changeKey = vi.mocked(echoflowApi.changePersonalKey)
const resetTokenKey = vi.mocked(echoflowApi.resetTokenKey)
const tokenUsage = vi.mocked(echoflowApi.tokenUsage)
const bindTokenKey = vi.mocked(echoflowApi.bindTokenKey)
const fetchProviders = vi.fn<() => Promise<void>>()

function provider(id: string): SavedProvider {
  return {
    id, name: id, presetId: 'echoflowai', baseUrl: ECHOFLOW_BASE_URLS.dedicated, apiKey: '', apiFormat: 'anthropic',
    models: { main: model.id, haiku: model.id, sonnet: model.id, opus: model.id },
    credentialSource: { kind: 'echoflow-token', endpoint: 'dedicated', personal: true, tokenId: first.id },
  }
}

function mainProvider(key: typeof first, selected = model.id): SavedProvider {
  return {
    ...provider('saved'), baseUrl: ECHOFLOW_BASE_URLS.main,
    models: { ...provider('saved').models, main: selected },
    credentialSource: { kind: 'echoflow-token', endpoint: 'main', accountId: account.userId, tokenId: key.id },
  }
}

function reloadWith(saved: SavedProvider) {
  fetchProviders.mockImplementationOnce(async () => { useProviderStore.setState({ providers: [saved] }) })
}

function deferredCatalog() {
  let resolve!: (value: EchoFlowCatalog) => void
  const promise = new Promise<EchoFlowCatalog>(done => { resolve = done })
  return { promise, resolve }
}

function dialog() {
  return within(screen.getByRole('dialog'))
}

function showAdvanced() {
  const button = screen.queryByRole('button', { name: l('echoflowsihub.keys') })
    ?? screen.getByRole('button', { name: l('echoflowsihub.tokens') })
  if (button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button)
}

function openModels() {
  showAdvanced()
  const trigger = screen.getByRole('button', { name: new RegExp(l('echoflowsihub.model')) })
  trigger.focus()
  fireEvent.click(trigger)
  return trigger
}

function choose(key: TranslationKey, name: string | RegExp) {
  const field = dialog().getByRole('combobox', { name: l(key) })
  const option = within(field).getByRole<HTMLOptionElement>('option', { name })
  fireEvent.change(field, { target: { value: option.value } })
}

function saveButton() {
  return dialog().getByRole('button', { name: l('common.save') })
}

function manageKeys() {
  fireEvent.click(screen.getByRole('button', { name: l('echoflowsihub.keys') }))
}

const originalStore = useProviderStore.getState()
const originalSettings = useSettingsStore.getState()

beforeEach(() => {
  useSettingsStore.setState({ locale: 'en' })
  useProviderStore.setState({ providers: [], activeId: null, fetchProviders, hasLoadedProviders: true })
  fetchProviders.mockReset().mockResolvedValue(undefined)
  vi.mocked(echoflowApi.getAccounts).mockReset().mockResolvedValue({ account, accounts: { main: account, dedicated: null } })
  vi.mocked(echoflowApi.echoflowsihubStatus).mockReset().mockResolvedValue(oauth)
  channel.mockReset().mockResolvedValue({ models: [model] })
  listKeys.mockReset().mockResolvedValue({ keys: [] })
  changeKey.mockReset()
  resetTokenKey.mockReset().mockResolvedValue({ token: { id: first.id, name: first.name, keyPreview: 'sk-…9876' } })
  tokenUsage.mockReset().mockResolvedValue({ usage: {}, tokenUsage: {} })
  bindTokenKey.mockReset().mockResolvedValue({ token: { ...first, keyPreview: 'sk-…1234' } })
})

afterEach(() => {
  cleanup()
  useProviderStore.setState(originalStore)
  vi.restoreAllMocks()
  useSettingsStore.setState(originalSettings, true)
})

describe('EchoFlowChannels', () => {
  it('renders each line with its own brand name and logo', () => {
    const { rerender } = render(<EchoFlowChannels {...props} />)
    const mainRegion = screen.getByRole('region', { name: l('echoflowsihub.main') })
    expect(within(mainRegion).getByRole('heading', { name: l('echoflowsihub.main') })).toBeInTheDocument()
    expect(mainRegion.querySelector('img')).toHaveAttribute('src', expect.stringContaining('echoflowsihub-logo.png'))

    rerender(<EchoFlowChannels {...dedicated} oauth={{ loggedIn: false }} />)
    const dedicatedRegion = screen.getByRole('region', { name: l('echoflowsihub.expressName') })
    expect(within(dedicatedRegion).getByRole('heading', { name: l('echoflowsihub.expressName') })).toBeInTheDocument()
    expect(dedicatedRegion.querySelector('img')).toHaveAttribute('src', expect.stringContaining('echoflowsihub-logo.png'))
  })

  it('starts an explicitly chosen main channel without changing the default or preparing a new Key', async () => {
    const a = { ...mainProvider(first, 'model-a'), id: 'a-saved' }
    const b = { ...mainProvider(second, 'model-b'), id: 'b-saved' }
    const start = vi.fn()
    useProviderStore.setState({ providers: [a, b], activeId: a.id })
    render(<EchoFlowChannels {...props} onStart={start} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: l('echoflowsihub.tokens') })) })
    const group = within(screen.getByRole('group', { name: /Beta/ }))
    fireEvent.click(group.getByRole('button', { name: /model-b/ }))
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: b.id, modelId: 'model-b' }))
    expect(useProviderStore.getState().activeId).toBe(a.id)
    expect(channel).not.toHaveBeenCalled()
    expect(echoflowApi.prepareMainToken).not.toHaveBeenCalled()
    act(() => useProviderStore.setState({ error: 'offline' }))
    expect(group.getByRole('button', { name: /model-b/ })).toBeDisabled()
  })

  it('keeps both chats usable but requires a clear edit target when one Key backs two providers', async () => {
    const firstMapping = { ...mainProvider(first, 'model-a'), id: 'saved-a' }
    const secondMapping = { ...mainProvider(first, 'model-b'), id: 'saved-b' }
    const start = vi.fn()
    useProviderStore.setState({ providers: [firstMapping, secondMapping], activeId: 'other' })
    render(<EchoFlowChannels {...props} onStart={start} />)
    await act(async () => { showAdvanced() })
    const group = within(screen.getByRole('group', { name: /Alpha/ }))
    expect(group.getByRole('button', { name: l('echoflowsihub.configure') })).toBeDisabled()
    expect(group.getByText(l('echoflowsihub.multipleMappings'), { exact: false })).toBeVisible()
    fireEvent.click(group.getByRole('button', { name: /model-b/ }))
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: 'saved-b', modelId: 'model-b' }))
    expect(group.getByRole('button', { name: /model-a/ })).toBeEnabled()
    expect(channel).not.toHaveBeenCalled()

    act(() => useProviderStore.setState({ activeId: secondMapping.id }))
    expect(group.getByRole('button', { name: l('echoflowsihub.configure') })).toBeEnabled()
    expect(group.queryByText(l('echoflowsihub.multipleMappings'), { exact: false })).toBeNull()
    expect(screen.getByRole('button', { name: l('echoflowsihub.model') + ' · model-b' })).toBeVisible()
  })

  it('lets a saved personal dedicated Key start a draft with OAuth signed out', async () => {
    const personal = provider('personal')
    useProviderStore.setState({ providers: [personal] })
    listKeys.mockResolvedValue({ keys: [first] })
    const start = vi.fn()
    render(<EchoFlowChannels {...dedicated} oauth={{ loggedIn: false }} onStart={start} />)
    fireEvent.click(screen.getByRole('button', { name: l('echoflowsihub.keys') }))
    const group = within(await screen.findByRole('group', { name: /Alpha/ }))
    fireEvent.click(group.getByRole('button', { name: /Code-A/ }))
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: personal.id, modelId: model.id }))
    expect(channel).not.toHaveBeenCalled()
  })

  it('does not refresh or modify the new account after a previous Key reset finishes late', async () => {
    const reset = Promise.withResolvers<Awaited<ReturnType<typeof echoflowApi.resetTokenKey>>>()
    resetTokenKey.mockReturnValueOnce(reset.promise)
    const refresh = vi.fn()
    const view = render(<EchoFlowChannels {...props} refresh={refresh} />)
    fireEvent.click(screen.getByRole('button', { name: l('echoflowsihub.tokens') }))
    fireEvent.click(screen.getAllByRole('button', { name: l('settings.echoflowAPIOfficialLogin.freeReset') })[0]!)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: l('settings.echoflowAPIOfficialLogin.freeReset') }))
    view.rerender(<EchoFlowChannels {...props} account={{ ...account, userId: 'next' }} refresh={refresh} />)
    await act(async () => reset.resolve({ token: first }))
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('rechecks publication instead of offering the same reset after a confirmed Key rotation', async () => {
    resetTokenKey.mockRejectedValueOnce(new ApiError(503, { error: 'key_sync_pending' }))
    const refresh = vi.fn()
    render(<EchoFlowChannels {...props} account={{ ...account, live: true }} refresh={refresh} />)
    await act(async () => { showAdvanced() })
    const entry = within(screen.getByRole('group', { name: /Alpha/ }))
    const reset = l('settings.echoflowAPIOfficialLogin.freeReset')
    fireEvent.click(entry.getByRole('button', { name: reset }))
    await act(async () => { fireEvent.click(dialog().getByRole('button', { name: reset })) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(refresh).toHaveBeenCalledOnce()
    expect(resetTokenKey).toHaveBeenCalledOnce()
  })

  it('waits for a permanent ID or pending publication and offers binding for a changed mask', async () => {
    const tokens = [
      { ...first, id: 'created:Alpha', keyState: 'pending_listing' as const, hasKey: false, keyPreview: '' },
      { ...second, pendingProviderSync: true, hasKey: true },
      { ...first, id: '3', name: 'Rotated', keyState: 'key_mismatch' as const, hasKey: false, keyPreview: '' },
    ]
    const start = vi.fn()
    render(<EchoFlowChannels {...props} account={{ ...account, live: true, tokens }} onUseFreeToken={start} />)
    await act(async () => { showAdvanced() })
    for (const name of [/Alpha/, /Beta/]) {
      const row = within(screen.getByRole('group', { name }))
      expect(row.getByRole('button', { name: l('echoflowsihub.configure') })).toBeDisabled()
      expect(row.getByRole('button', { name: l('echoflowsihub.keyForFree') })).toBeDisabled()
      expect(row.getByRole('button', { name: l('settings.echoflowAPIOfficialLogin.freeReset') })).toBeDisabled()
      expect(row.queryByRole('button', { name: l('echoflowsihub.bindKey') })).toBeNull()
    }
    expect(screen.getByRole('button', { name: l('echoflowsihub.bindKey') })).toBeEnabled()
    expect(start).not.toHaveBeenCalled()
    expect(channel).not.toHaveBeenCalled()
  })

  it('confirms a call-token key reset and refreshes the account afterwards', async () => {
    const refresh = vi.fn()
    render(<EchoFlowChannels {...props} account={{ ...account, live: true }} refresh={refresh} />)
    fireEvent.click(screen.getByRole('button', { name: l('echoflowsihub.tokens') }))
    const resetButtons = await screen.findAllByRole('button', { name: l('settings.echoflowAPIOfficialLogin.freeReset') })
    fireEvent.click(resetButtons[0]!)
    const confirm = screen.getByRole('dialog')
    expect(within(confirm).getByText(l('settings.echoflowAPIOfficialLogin.freeResetWarning'))).toBeVisible()
    fireEvent.click(within(confirm).getByRole('button', { name: l('settings.echoflowAPIOfficialLogin.freeReset') }))
    await waitFor(() => expect(resetTokenKey).toHaveBeenCalledExactlyOnceWith(first.id, account.userId))
    expect(refresh).toHaveBeenCalledExactlyOnceWith()
  })

  it.each(['stale', 'missing', 'wrong source', 'wrong model', 'wrong provider', 'loading', 'rejected read'])(
    'keeps the saved channel pending and retries only reads on %s', async issue => {
      const saved = vi.fn()
      const linked: SavedProvider = {
        ...provider('bound'), baseUrl: ECHOFLOW_BASE_URLS.main,
        credentialSource: { kind: 'echoflow-token', endpoint: 'main', accountId: account.userId, tokenId: first.id },
      }
      const other = { ...linked, credentialSource: provider('dedicated').credentialSource }
      const wrongModel = { ...linked, models: { ...linked.models, main: 'stale' } }
      channel.mockResolvedValueOnce({ models: [model] }).mockResolvedValueOnce({ models: [model], id: 'bound' })
      fetchProviders.mockImplementationOnce(async () => {
        if (issue === 'rejected read') throw new Error('offline')
        const rows = { missing: [], 'wrong source': [other], 'wrong model': [wrongModel],
          'wrong provider': [{ ...linked, id: 'another' }] }
        useProviderStore.setState({
          providers: rows[issue as keyof typeof rows] ?? [linked],
          isLoading: issue === 'loading', error: issue === 'stale' ? 'refresh failed' : null,
        })
      }).mockImplementationOnce(async () => {
        useProviderStore.setState({ providers: [linked], isLoading: false, error: null })
      })
      render(<EchoFlowChannels {...props} onChannelSaved={saved} />)
      openModels()
      await dialog().findByRole('option', { name: model.id })
      choose('echoflowsihub.model', model.id)
      fireEvent.click(saveButton())
      await waitFor(() => expect(fetchProviders).toHaveBeenCalledOnce())
      expect(saved).not.toHaveBeenCalled()
      expect(await dialog().findByRole('alert')).toHaveTextContent(l('echoflowsihub.confirmFailed'))
      expect(saveButton()).toBeDisabled()
      fireEvent.click(dialog().getByRole('button', { name: l('common.retry') }))
      await waitFor(() => expect(saved).toHaveBeenCalledExactlyOnceWith('account'))
      expect(channel).toHaveBeenCalledTimes(2)
      expect(fetchProviders).toHaveBeenCalledTimes(2)
      expect(screen.queryByRole('dialog')).toBeNull()
    },
  )

  it('reformats usage locally when the language changes without a second station read', async () => {
    tokenUsage.mockResolvedValue({ usage: {}, tokenUsage: { a: 12 } })
    render(<EchoFlowChannels {...props} account={{ ...account, live: true }} />)
    showAdvanced()
    expect(await screen.findByText(new RegExp(translate('en', 'echoflowsihub.rawUsage', { count: '12' })))).toBeVisible()
    await act(async () => useSettingsStore.setState({ locale: 'zh' }))
    expect(await screen.findByText(/12 额度单位/)).toBeVisible()
    expect(tokenUsage).toHaveBeenCalledExactlyOnceWith(account.userId)
  })

  it('identifies legacy main application keys without labeling the historical CLI name as a model group', async () => {
    const historic = { ...first, id: '7', name: 'echoflow-code' }
    render(<EchoFlowChannels {...props} account={{ ...account, live: true, tokens: [historic] }} />)
    await act(async () => { showAdvanced() })
    expect(screen.getByRole('group', { name: new RegExp(l('echoflowsihub.legacyAppKey')) })).toHaveTextContent('Research')
    expect(screen.queryByText(/echoflow-code/)).toBeNull()
    expect(screen.getByRole('button', { name: l('echoflowsihub.editKey') })).toBeEnabled()
  })

  it('uses the station currency and edits only explicitly changed groups on the same account', async () => {
    const key = { ...first, id: '7', groupIds: [1, 9], routingPriority: 'speed' }
    tokenUsage.mockResolvedValue({ usage: {}, tokenUsage: { 7: 1234567 }, tokenUsageText: { 7: '¥2.47' } })
    vi.mocked(echoflowApi.listGroups).mockResolvedValue({ groups: [
      { name: 'Standard', id: 1 }, { name: 'Custom', id: 2 }, { name: 'Inactive', id: 3, available: false },
    ] })
    vi.mocked(echoflowApi.updateTokens).mockResolvedValue({ tokens: [key] })
    const refresh = vi.fn()
    render(<EchoFlowChannels {...props} account={{ ...account, live: true, tokens: [key] }} refresh={refresh} />)
    expect(echoflowApi.listGroups).not.toHaveBeenCalled()
    expect(tokenUsage).not.toHaveBeenCalled()
    showAdvanced()
    expect(await screen.findByText(/¥2.47/)).toBeVisible()
    expect(tokenUsage).toHaveBeenCalledExactlyOnceWith(account.userId)
    expect(echoflowApi.listGroups).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: l('echoflowsihub.editKey') }))
    expect(await dialog().findByRole('checkbox', { name: 'Standard' })).toBeChecked()
    expect(dialog().getByRole('checkbox', { name: 'Inactive' })).toBeDisabled()
    fireEvent.click(dialog().getByRole('checkbox', { name: 'Custom' }))
    fireEvent.click(saveButton())
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
    expect(echoflowApi.listGroups).toHaveBeenCalledExactlyOnceWith('main', account.userId)
    expect(echoflowApi.updateTokens).toHaveBeenCalledExactlyOnceWith({
      userId: account.userId, ids: ['7'], updateFields: ['group_ids'], fields: { groupIds: [1, 9, 2] },
    })
  })

  it.each([
    ['anthropic', 'anthropic_messages', 'settings.providers.apiFormatAnthropic'],
    ['openai_responses', 'openai_responses', 'settings.providers.apiFormatOpenaiResponses'],
    ['openai_chat', 'openai_chat', 'settings.providers.apiFormatOpenaiChat'],
  ] as const)('localizes %s in both model hints without reloading the catalog', async (apiFormat, protocol, key) => {
    listKeys.mockResolvedValue({ keys: [first] })
    useProviderStore.setState({ providers: [{ ...provider('Existing'), apiFormat }] })
    channel.mockResolvedValue({ group: first.group, models: [{ ...model, protocol }] })
    render(<EchoFlowChannels {...dedicated} />)
    showAdvanced()
    const trigger = await screen.findByRole('button', { name: new RegExp(model.id) })
    expect(trigger).toHaveAccessibleDescription(l(key))
    fireEvent.click(trigger)
    const field = await dialog().findByRole('combobox', { name: l('echoflowsihub.model') })
    expect(field).toHaveAccessibleDescription(l(key))
    for (const locale of ['zh', 'zh-TW', 'jp', 'kr'] as const) {
      act(() => useSettingsStore.setState({ locale }))
      expect(trigger).toHaveAccessibleDescription(translate(locale, key))
      expect(field).toHaveAccessibleDescription(translate(locale, key))
      expect(field).toHaveValue(model.id)
    }
    expect(screen.queryByText(protocol)).toBeNull()
    expect(screen.queryByText(apiFormat)).toBeNull()
    expect(channel).toHaveBeenCalledOnce()
  })

  it('offers a read-only retry when the provider list fails during adjustment', async () => {
    render(<EchoFlowChannels {...props} />)
    openModels()
    await dialog().findByRole('option', { name: model.id })
    choose('echoflowsihub.model', model.id)
    act(() => useProviderStore.setState({ error: 'offline' }))
    expect(saveButton()).toBeDisabled()
    expect(dialog().getByRole('alert')).toHaveTextContent(l('echoflowsihub.confirmFailed'))
    fetchProviders.mockImplementationOnce(async () => { useProviderStore.setState({ error: null }) })
    await act(async () => { fireEvent.click(dialog().getByRole('button', { name: l('common.retry') })) })
    expect(saveButton()).toBeEnabled()
    expect(fetchProviders).toHaveBeenCalledOnce()
    expect(channel).toHaveBeenCalledOnce()
    expect(channel.mock.calls[0]?.[1]).toBeUndefined()
  })

  it.each(['removed', 'new binding', 'changed', 'different active row'] as const)(
    'rejects an outdated model dialog after its provider is %s', async change => {
      const original = { ...mainProvider(first), editRevision: 'a'.repeat(64) }
      const other = { ...original, id: 'additional' }
      const providers = change === 'new binding' ? [] : change === 'different active row' ? [original, other] : [original]
      useProviderStore.setState({ providers, activeId: providers[0]?.id ?? null })
      render(<EchoFlowChannels {...props} />)
      openModels()
      await dialog().findByRole('option', { name: model.id })
      choose('echoflowsihub.model', model.id)
      expect(saveButton()).toBeEnabled()
      act(() => {
        if (change === 'removed') useProviderStore.setState({ providers: [] })
        if (change === 'new binding') useProviderStore.setState({ providers: [original] })
        if (change === 'changed') useProviderStore.setState({ providers: [{ ...original, editRevision: 'b'.repeat(64) }] })
        if (change === 'different active row') useProviderStore.setState({ activeId: other.id })
      })
      expect(saveButton()).toBeDisabled()
      expect(dialog().getByRole('alert')).toHaveTextContent(l('echoflowsihub.providerConflict'))
      fireEvent.click(dialog().getByRole('button', { name: l('echoflowApiOfficialLogin.refresh') }))
      await dialog().findByRole('option', { name: model.id })
      expect(channel).toHaveBeenCalledTimes(2)
      expect(channel.mock.calls.every(call => !call[1])).toBe(true)
    },
  )

  it.each(['main', 'dedicated'] as const)('pins a first %s configuration when the host supports a creation guard', async endpoint => {
    const login = { ...oauth, supportsProviderTarget: true }
    const ui = endpoint === 'dedicated' ? { ...dedicated, oauth: login } : props
    channel.mockResolvedValueOnce({ models: [model], supportsProviderTarget: endpoint === 'main' })
      .mockRejectedValueOnce(new ApiError(409, { error: 'CONFLICT' }))
    render(<EchoFlowChannels {...ui} />)
    openModels()
    await dialog().findByRole('option', { name: model.id })
    choose('echoflowsihub.model', model.id)
    fireEvent.click(saveButton())
    await dialog().findByText(l('echoflowsihub.providerConflict'))
    expect(channel.mock.calls[1]?.[1]).toMatchObject({ providerId: null, model: model.id })
    expect(saveButton()).toBeDisabled()
  })

  it('pins the host-verified v0.7.7 main mapping when explicitly saving a model', async () => {
    const catalog = { models: [model], supportsProviderTarget: true, providerId: 'old-main', editRevision: 'a'.repeat(64) }
    channel.mockResolvedValueOnce(catalog).mockRejectedValueOnce(new ApiError(409, { error: 'CONFLICT' }))
    render(<EchoFlowChannels {...props} />)
    openModels()
    await dialog().findByRole('option', { name: model.id })
    choose('echoflowsihub.model', model.id)
    fireEvent.click(saveButton())
    await dialog().findByText(l('echoflowsihub.providerConflict'))
    expect(channel.mock.calls[1]?.[1]).toMatchObject({
      providerId: catalog.providerId, expectedRevision: catalog.editRevision, model: model.id,
    })
    expect(channel).toHaveBeenCalledTimes(2)
  })

  it('never confirms a v0.7.7 edit against a different mapping for the same key', async () => {
    const catalog = { models: [model], supportsProviderTarget: true, providerId: 'old-main', editRevision: 'a'.repeat(64) }
    const other = mainProvider(first)
    const saved = vi.fn()
    channel.mockResolvedValueOnce(catalog).mockResolvedValueOnce({ models: [model], id: other.id })
    reloadWith(other)
    render(<EchoFlowChannels {...props} onChannelSaved={saved} />)
    openModels()
    await dialog().findByRole('option', { name: model.id })
    choose('echoflowsihub.model', model.id)
    fireEvent.click(saveButton())
    expect(await screen.findByRole('alert')).toHaveTextContent(l('echoflowsihub.confirmFailed'))
    fireEvent.click(dialog().getByRole('button', { name: l('common.retry') }))
    await waitFor(() => expect(dialog().getByRole('button', { name: l('common.retry') })).toBeEnabled())
    expect(saved).not.toHaveBeenCalled()
    expect(channel).toHaveBeenCalledTimes(2)
  })

  it('never accepts a receipt for another provider backed by the same Key', async () => {
    const original = { ...mainProvider(first), editRevision: 'a'.repeat(64) }
    const other = { ...original, id: 'other' }
    useProviderStore.setState({ providers: [original] })
    const saved = vi.fn()
    channel.mockResolvedValueOnce({ models: [model] }).mockResolvedValueOnce({ models: [model], id: other.id })
    reloadWith(other)
    render(<EchoFlowChannels {...props} onChannelSaved={saved} />)
    openModels()
    await dialog().findByRole('option', { name: model.id })
    fireEvent.click(saveButton())
    expect(await screen.findByRole('alert')).toHaveTextContent(l('echoflowsihub.confirmFailed'))
    fireEvent.click(dialog().getByRole('button', { name: l('common.retry') }))
    await waitFor(() => expect(dialog().getByRole('button', { name: l('common.retry') })).toBeEnabled())
    expect(saved).not.toHaveBeenCalled()
    expect(channel).toHaveBeenCalledTimes(2)
  })

  it('keeps a draft across unrelated renders and saves only the last group after out-of-order reads', async () => {
    const onChannelSaved = vi.fn()
    const late = deferredCatalog()
    const writing = deferredCatalog()
    const beta = { id: 'Beta-Code', protocol: 'openai_responses' }
    channel.mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce({ models: [beta], group: 'Verified' })
      .mockReturnValueOnce(writing.promise)
    const view = render(<EchoFlowChannels {...props} onChannelSaved={onChannelSaved} />)
    openModels()
    choose('echoflowsihub.credential', /Beta/)
    await dialog().findByRole('option', { name: beta.id })
    choose('echoflowsihub.model', beta.id)
    await act(async () => late.resolve({ models: [model] }))
    view.rerender(<EchoFlowChannels {...props} account={{ ...account }} summary="Updated" onChannelSaved={onChannelSaved} />)
    expect(channel).toHaveBeenCalledTimes(2)
    expect(dialog().getByRole('combobox', { name: l('echoflowsihub.model') })).toHaveValue(beta.id)
    expect(dialog().queryByRole('option', { name: model.id })).toBeNull()
    fireEvent.click(saveButton())
    expect(channel).toHaveBeenLastCalledWith(
      { kind: 'account', endpoint: 'main', userId: account.userId, id: second.id },
      { model: beta.id, apiFormat: 'openai_responses', group: 'Verified' },
    )
    expect(saveButton()).toBeDisabled()
    expect(dialog().getByRole('searchbox')).toBeDisabled()
    expect(dialog().getByRole('combobox', { name: l('echoflowsihub.credential') })).toBeDisabled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeVisible()
    expect(onChannelSaved).not.toHaveBeenCalled()
    reloadWith({ ...mainProvider(second, beta.id), apiFormat: 'openai_responses' })
    await act(async () => writing.resolve({ models: [beta], id: 'saved' }))
    expect(onChannelSaved).toHaveBeenCalledExactlyOnceWith('account')
    expect(fetchProviders).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
    const group = screen.getByRole('button', { name: new RegExp(first.group + '|' + second.group) })
    expect(group).toHaveAccessibleDescription(/Beta.*5678/)
  })

  it('requires a fresh choice when the same token ID belongs to another account', async () => {
    const view = render(<EchoFlowChannels {...props} />)
    openModels()
    await dialog().findByRole('option', { name: model.id })
    choose('echoflowsihub.model', model.id)
    expect(saveButton()).toBeEnabled()
    view.rerender(<EchoFlowChannels {...props} account={{ ...account, userId: 'other' }} />)
    expect(saveButton()).toBeDisabled()
    expect(dialog().getByRole('alert')).toHaveTextContent(l('echoflowsihub.unavailable'))
    expect(channel).toHaveBeenCalledOnce()
    choose('echoflowsihub.credential', /Alpha/)
    await dialog().findByRole('option', { name: model.id })
    expect(channel).toHaveBeenLastCalledWith({ kind: 'account', endpoint: 'main', userId: 'other', id: first.id })
    expect(saveButton()).toBeDisabled()
    view.rerender(<EchoFlowChannels {...props} account={null} />)
    expect(dialog().queryByRole('option', { name: model.id })).toBeNull()
    expect(saveButton()).toBeDisabled()
  })

  it('does not select a replacement account or replay a save when the original write completes late', async () => {
    const onChannelSaved = vi.fn()
    const writing = deferredCatalog()
    channel.mockResolvedValueOnce({ models: [model] }).mockReturnValueOnce(writing.promise)
    const view = render(<EchoFlowChannels {...props} onChannelSaved={onChannelSaved} />)
    openModels()
    await dialog().findByRole('option', { name: model.id })
    choose('echoflowsihub.model', model.id)
    fireEvent.click(saveButton())
    view.rerender(<EchoFlowChannels {...props} account={{ ...account, userId: 'replacement' }} onChannelSaved={onChannelSaved} />)
    await act(async () => writing.resolve({ models: [model] }))
    expect(dialog().getByRole('alert')).toHaveTextContent(l('echoflowsihub.unavailable'))
    expect(saveButton()).toBeDisabled()
    expect(channel).toHaveBeenCalledTimes(2)
    expect(fetchProviders).toHaveBeenCalledOnce()
    expect(onChannelSaved).not.toHaveBeenCalled()
  })

  it('drops an old OAuth binding response and restores focus on cancel', async () => {
    const late = deferredCatalog()
    channel.mockReturnValueOnce(late.promise)
    const view = render(<EchoFlowChannels {...dedicated} oauth={oauth} />)
    const trigger = openModels()
    view.rerender(<EchoFlowChannels {...dedicated} oauth={{ ...oauth, bindingId: 'new' }} />)
    await act(async () => late.resolve({ models: [model] }))
    expect(dialog().getByRole('alert')).toHaveTextContent(l('echoflowsihub.unavailable'))
    expect(dialog().queryByRole('option', { name: model.id })).toBeNull()
    choose('echoflowsihub.credential', new RegExp(l('echoflowsihub.authGroup')))
    await dialog().findByRole('option', { name: model.id })
    expect(channel).toHaveBeenLastCalledWith({ kind: 'oauth', grantId: null, subject: oauth.subject, bindingId: 'new' })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(trigger).toHaveFocus()
    expect(channel).toHaveBeenCalledTimes(2)
  })

  it('recovers from empty and conflicting catalogs, then requires a format for a manual model', async () => {
    channel.mockResolvedValueOnce({ models: [] })
      .mockResolvedValueOnce({ models: [model, { ...model, protocol: 'openai_responses' }] })
      .mockResolvedValueOnce({ models: [{ id: 'Manual' }, { id: 'Other', protocol: 'unknown' }] })
    render(<EchoFlowChannels {...props} />)
    openModels()
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await dialog().findByRole('alert')).toHaveTextContent(l('echoflowsihub.catalogFailed'))
      expect(saveButton()).toBeDisabled()
      fireEvent.click(dialog().getByRole('button', { name: l('echoflowApiOfficialLogin.refresh') }))
    }
    await dialog().findByRole('option', { name: 'Other' })
    choose('echoflowsihub.model', 'Other')
    expect(saveButton()).toBeDisabled()
    expect(dialog().getByRole('alert')).toHaveTextContent(l('echoflowsihub.unavailable'))
    expect(dialog().queryByText('unknown')).toBeNull()
    choose('echoflowsihub.model', 'Manual')
    expect(saveButton()).toBeDisabled()
    choose('settings.providers.apiFormat', l('settings.providers.apiFormatOpenaiChat'))
    expect(saveButton()).toBeEnabled()
    fireEvent.change(dialog().getByRole('searchbox'), { target: { value: 'absent' } })
    expect(dialog().getByRole('status')).toHaveTextContent(l('echoflowsihub.noResults'))
    expect(saveButton()).toBeDisabled()
    fireEvent.click(dialog().getByRole('button', { name: l('common.clearSearch') }))
    choose('echoflowsihub.model', 'Manual')
    expect(saveButton()).toBeDisabled()
    choose('settings.providers.apiFormat', l('settings.providers.apiFormatAnthropic'))
    reloadWith(mainProvider(first, 'Manual'))
    channel.mockResolvedValueOnce({ models: [{ id: 'Manual' }], id: 'saved' })
    fireEvent.click(saveButton())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(channel).toHaveBeenLastCalledWith(expect.objectContaining({ id: first.id }), { model: 'Manual', apiFormat: 'anthropic' })
  })

  it('invalidates a chosen model as soon as the credential changes or becomes unavailable', async () => {
    const updated = deferredCatalog()
    channel.mockResolvedValueOnce({ models: [model] }).mockReturnValueOnce(updated.promise)
    const view = render(<EchoFlowChannels {...props} />)
    openModels()
    await dialog().findByRole('option', { name: model.id })
    choose('echoflowsihub.model', model.id)
    const replacement = { ...first, keyPreview: 'sk-…9876' }
    view.rerender(<EchoFlowChannels {...props} account={{ ...account, tokens: [replacement] }} />)
    expect(saveButton()).toBeDisabled()
    expect(dialog().queryByRole('option', { name: model.id })).toBeNull()
    view.rerender(<EchoFlowChannels {...props} account={{ ...account, tokens: [{ ...replacement, status: 'revoked' }] }} />)
    await act(async () => updated.resolve({ models: [model] }))
    expect(saveButton()).toBeDisabled()
    expect(dialog().getByRole('combobox')).toHaveAccessibleDescription(l('echoflowsihub.unavailable'))
    expect(channel).toHaveBeenCalledTimes(2)
  })

  it('requires a valid OAuth protocol and an explicit retry after a failed save', async () => {
    const onChannelSaved = vi.fn()
    const alternate = { id: 'code-a', protocol: 'openai_responses' }
    channel.mockResolvedValueOnce({ models: [model, alternate, { id: 'Missing' }] })
      .mockRejectedValueOnce(new Error('rejected'))
      .mockResolvedValueOnce({ models: [alternate] })
    render(<EchoFlowChannels {...dedicated} oauth={oauth} onChannelSaved={onChannelSaved} />)
    openModels()
    await dialog().findByRole('option', { name: 'Missing' })
    choose('echoflowsihub.model', 'Missing')
    expect(saveButton()).toBeDisabled()
    expect(dialog().queryByRole('combobox', { name: l('settings.providers.apiFormat') })).toBeNull()
    choose('echoflowsihub.model', model.id)
    fireEvent.click(saveButton())
    expect(await dialog().findByRole('alert')).toHaveTextContent(l('echoflowsihub.saveFailed'))
    expect(saveButton()).toBeDisabled()
    expect(fetchProviders).not.toHaveBeenCalled()
    expect(onChannelSaved).not.toHaveBeenCalled()
    fireEvent.click(dialog().getByRole('button', { name: l('echoflowApiOfficialLogin.refresh') }))
    await dialog().findByRole('option', { name: alternate.id })
    expect(saveButton()).toBeDisabled()
    expect(channel).toHaveBeenCalledTimes(3)
    choose('echoflowsihub.model', alternate.id)
    reloadWith({ ...provider('authorized'), models: { ...provider('authorized').models, main: alternate.id },
      apiFormat: 'openai_responses', credentialSource: { kind: 'echoflowsihub-app-oauth', subject: oauth.subject,
        bindingId: oauth.bindingId, models: [{ id: alternate.id, protocol: 'openai_responses' }] } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(channel).toHaveBeenLastCalledWith(
      { kind: 'oauth', grantId: null, subject: oauth.subject, bindingId: oauth.bindingId },
      { model: alternate.id, apiFormat: 'openai_responses' },
    )
    expect(fetchProviders).toHaveBeenCalledOnce()
    expect(onChannelSaved).toHaveBeenCalledExactlyOnceWith('oauth')
  })

  it('rechecks the active OAuth selection after saving its existing main over a different pick', async () => {
    const saved: SavedProvider = { ...provider('dedicated'), credentialSource: {
      kind: 'echoflowsihub-app-oauth', subject: oauth.subject, bindingId: oauth.bindingId,
      models: [{ id: model.id, protocol: 'anthropic_messages' }, { id: 'previous', protocol: 'anthropic_messages' }],
    } }
    const old = { id: 'previous', name: 'previous', description: '', context: '' }
    const chosen = { ...old, id: model.id, name: model.id }
    useSettingsStore.setState({ currentModel: old, modelCatalogProviderId: saved.id })
    useProviderStore.setState({ providers: [saved], activeId: saved.id })
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ provider: saved, models: [old, chosen] })
    const read = vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ providerId: saved.id, model: chosen })
    const savedNotice = vi.fn()
    render(<EchoFlowChannels {...dedicated} oauth={oauth} onChannelSaved={savedNotice} />)
    openModels()
    await dialog().findByRole('option', { name: model.id })
    await act(async () => { fireEvent.click(saveButton()) })
    expect(read).toHaveBeenCalledOnce()
    expect(useSettingsStore.getState().currentModel?.id).toBe(chosen.id)
    expect(savedNotice).toHaveBeenCalledExactlyOnceWith('oauth')
  })

  it('reports the saved personal source after switching away from OAuth in the dialog', async () => {
    const onChannelSaved = vi.fn()
    listKeys.mockResolvedValue({ keys: [first] })
    channel.mockResolvedValue({ models: [model], group: first.group })
    render(<EchoFlowChannels {...dedicated} oauth={oauth} onChannelSaved={onChannelSaved} />)
    manageKeys()
    await screen.findByRole('group', { name: /Alpha/ })
    openModels()
    expect(channel).toHaveBeenCalledWith({ kind: 'oauth', grantId: null, subject: oauth.subject, bindingId: oauth.bindingId })
    choose('echoflowsihub.credential', /Alpha/)
    await dialog().findByRole('option', { name: model.id })
    choose('echoflowsihub.model', model.id)
    expect(onChannelSaved).not.toHaveBeenCalled()
    reloadWith(provider('Existing'))
    fireEvent.click(saveButton())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(channel).toHaveBeenLastCalledWith(
      { kind: 'personal', id: first.id }, { model: model.id, apiFormat: 'anthropic', group: first.group },
    )
    expect(onChannelSaved).toHaveBeenCalledExactlyOnceWith('personal')
  })

  it('offers creation from an empty account and requires confirmation of the routing rules', async () => {
    const createToken = vi.fn().mockResolvedValue(true)
    render(<EchoFlowChannels {...props} account={{ ...account, tokens: [] }} createToken={createToken} />)
    showAdvanced()
    expect(screen.getByText(l('echoflowApiOfficialLogin.noTokens'))).toBeVisible()
    const create = l('echoflowApiOfficialLogin.createToken')
    fireEvent.click(screen.getByRole('button', { name: create }))
    expect(dialog().getByText(l('echoflowsihub.createHint'))).toBeVisible()
    expect(createToken).not.toHaveBeenCalled()
    fireEvent.click(dialog().getByRole('button', { name: create }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(createToken).toHaveBeenCalledExactlyOnceWith(l('echoflowsihub.selfTokenDefaultName'))
    expect(screen.getByRole('button', { name: l('echoflowsihub.tokens') })).toHaveAttribute('aria-expanded', 'true')
  })

  it('filters by verified group and suffix, and explains unusable tokens before any catalog request', async () => {
    const disabled = { ...first, status: ' 2 ' }
    const missing = { ...second, group: undefined, keyPreview: '' }
    render(<EchoFlowChannels {...props} account={{ ...account, tokens: [disabled, missing] }} />)
    expect(screen.queryByRole('button', { name: new RegExp(l('echoflowsihub.model')) })).toBeNull()
    const manage = screen.getByRole('button', { name: l('echoflowsihub.tokens') })
    await act(async () => { fireEvent.click(manage) })
    expect(manage).toHaveAttribute('aria-expanded', 'true')
    const alpha = within(screen.getByRole('group', { name: /Alpha/ }))
    const beta = screen.getByRole('group', { name: /Beta/ })
    expect(alpha.getByRole('button', { name: l('echoflowsihub.configure') })).toBeDisabled()
    expect(within(beta).getByRole('button', { name: l('echoflowsihub.advanced') })).toBeDisabled()
    expect(beta).toHaveTextContent(l('echoflowsihub.keyNotStored'))
    expect(beta).toHaveTextContent(l('echoflowsihub.unknown'))
    expect(screen.queryByRole('option', { name: l('echoflowsihub.unknown') })).toBeNull()
    const search = screen.getByRole('searchbox', { name: l('echoflowsihub.search') })
    fireEvent.change(search, { target: { value: '1234' } })
    expect(screen.queryByRole('group', { name: /Beta/ })).toBeNull()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: first.group } })
    fireEvent.change(search, { target: { value: 'beta' } })
    expect(screen.getByText(l('echoflowsihub.noResults'))).toBeVisible()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } })
    expect(screen.getByRole('group', { name: /Beta/ })).toBeVisible()
    expect(channel).not.toHaveBeenCalled()
  })

  it('recovers the local list while signed out, clears the secret, deduplicates and renames the key', async () => {
    listKeys.mockRejectedValueOnce(new Error('read failed'))
    const renamed = { ...first, name: 'Local build' }
    changeKey.mockResolvedValueOnce({ key: first }).mockResolvedValueOnce({ key: first }).mockResolvedValueOnce({ key: renamed })
    render(<EchoFlowChannels {...dedicated} />)
    manageKeys()
    const add = screen.getByRole('button', { name: l('echoflowsihub.addKey') })
    expect(await screen.findByRole('alert')).toHaveTextContent(l('echoflowApiOfficialLogin.loadFailed'))
    expect(add).toBeDisabled()
    expect(screen.queryByText(l('echoflowsihub.empty'))).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: l('common.retry') }))
    expect(await screen.findByText(l('echoflowsihub.empty'))).toBeVisible()
    for (const alias of [first.name, 'Duplicate']) {
      fireEvent.click(add)
      const key = dialog().getByLabelText(l('echoflowsihub.personal'))
      expect(key).toHaveAttribute('type', 'password')
      expect(key).toHaveValue('')
      const submit = dialog().getByRole('button', { name: l('echoflowsihub.addKey') })
      fireEvent.change(dialog().getByLabelText(l('echoflowsihub.name')), { target: { value: alias } })
      expect(submit).toBeDisabled()
      fireEvent.change(key, { target: { value: first.keyPreview } })
      expect(submit).toBeDisabled()
      expect(key).toHaveAccessibleDescription(l('echoflowsihub.keyFailed'))
      fireEvent.change(key, { target: { value: ' fixture-secret ' } })
      expect(key).not.toHaveAttribute('aria-invalid')
      fireEvent.click(submit)
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(changeKey).toHaveBeenLastCalledWith({ action: 'add', name: alias, key: 'fixture-secret' })
      expect(screen.queryByDisplayValue(/fixture-secret/)).toBeNull()
      expect(screen.queryByText(/fixture-secret/)).toBeNull()
      expect(screen.getAllByRole('group', { name: /Alpha/ })).toHaveLength(1)
    }
    fireEvent.click(screen.getByRole('button', { name: l('common.rename') }))
    const alias = dialog().getByLabelText(l('echoflowsihub.name'))
    expect(alias).toHaveValue(first.name)
    const rename = dialog().getByRole('button', { name: l('common.rename') })
    fireEvent.change(alias, { target: { value: '   ' } })
    expect(rename).toBeDisabled()
    fireEvent.change(alias, { target: { value: '  Local build ' } })
    fireEvent.click(rename)
    expect(await screen.findByRole('group', { name: /Local build.*1234/ })).toBeVisible()
    expect(changeKey).toHaveBeenLastCalledWith({ action: 'rename', name: renamed.name, id: first.id })
    expect(channel).not.toHaveBeenCalled()
  })

  it('keeps verified groups when switching keys and cancels only the channel draft', async () => {
    const onChannelSaved = vi.fn()
    listKeys.mockResolvedValue({ keys: [first, second] })
    const saved = provider('Existing')
    useProviderStore.setState({ providers: [saved], activeId: saved.id })
    channel.mockResolvedValueOnce({ models: [model, { id: 'Other', protocol: 'openai_chat' }], group: 'Moved' })
      .mockResolvedValueOnce({ models: [model] })
    render(<EchoFlowChannels {...dedicated} onChannelSaved={onChannelSaved} />)
    manageKeys()
    const row = await screen.findByRole('group', { name: /Alpha/ })
    fireEvent.change(screen.getByRole('combobox'), { target: { value: first.group } })
    fireEvent.click(within(row).getByRole('button', { name: l('echoflowsihub.verify') }))
    await dialog().findByRole('option', { name: 'Other' })
    const group = dialog().getByRole('combobox', { name: l('echoflowsihub.credential') })
    expect(group).toHaveDisplayValue(/Moved.*Alpha/)
    choose('echoflowsihub.model', 'Other')
    choose('echoflowsihub.credential', /Beta/)
    await dialog().findByRole('option', { name: model.id })
    expect(group).toHaveDisplayValue(new RegExp(l('echoflowsihub.unknown')))
    expect(dialog().getByRole('combobox', { name: l('echoflowsihub.model') })).toHaveValue('')
    expect(saveButton()).toBeDisabled()
    fireEvent.click(dialog().getByRole('button', { name: l('common.cancel') }))
    expect(row).toHaveTextContent('Moved')
    expect(screen.getByRole('group', { name: /Beta/ })).toHaveTextContent(l('echoflowsihub.unknown'))
    expect(screen.queryByRole('option', { name: second.group })).toBeNull()
    expect(screen.getByRole('button', { name: new RegExp(model.id) })).toBeVisible()
    expect(channel.mock.calls).toEqual([[{ kind: 'personal', id: first.id }], [{ kind: 'personal', id: second.id }]])
    expect(fetchProviders).not.toHaveBeenCalled()
    expect(onChannelSaved).not.toHaveBeenCalled()
  })

  it('verifies a personal key separately from a legacy token with the same ID and updates its group on save', async () => {
    listKeys.mockResolvedValue({ keys: [first] })
    const saved = provider('Existing')
    useProviderStore.setState({ providers: [saved], activeId: saved.id })
    channel.mockResolvedValue({ models: [model], group: 'New group' })
    render(<EchoFlowChannels {...dedicated} account={{ ...account, tokens: [{ ...first, name: 'Legacy' }] }} />)
    manageKeys()
    const row = await screen.findByRole('group', { name: /Alpha/ })
    expect(row).toHaveTextContent(l('settings.providers.default'))
    expect(screen.getByRole('group', { name: /Legacy/ })).not.toHaveTextContent(l('echoflowApiOfficialLogin.added'))
    fireEvent.click(within(row).getByRole('button', { name: l('echoflowsihub.verify') }))
    expect(await dialog().findByText('New group')).toBeVisible()
    expect(dialog().getByRole('combobox', { name: l('echoflowsihub.model') })).toHaveValue(model.id)
    expect(channel).toHaveBeenCalledExactlyOnceWith({ kind: 'personal', id: first.id })
    fireEvent.click(saveButton())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(channel).toHaveBeenLastCalledWith(
      { kind: 'personal', id: first.id }, { model: model.id, apiFormat: 'anthropic', group: 'New group' },
    )
    expect(screen.getByRole('button', { name: /New group/ })).toBeVisible()
    expect(useProviderStore.getState().activeId).toBe(saved.id)
  })

  it('checks every affected provider at confirmation time and removes only the selected local key', async () => {
    listKeys.mockResolvedValue({ keys: [first, second] })
    changeKey.mockResolvedValue({ key: first })
    const unrelated = { ...provider('Other endpoint'), baseUrl: ECHOFLOW_BASE_URLS.main }
    useProviderStore.setState({ providers: [provider('Linked A'), provider('Linked B'), unrelated], activeId: 'Linked B' })
    render(<EchoFlowChannels {...dedicated} />)
    manageKeys()
    const row = within(await screen.findByRole('group', { name: /Alpha.*1234/ }))
    const remove = l('echoflowsihub.remove')
    fireEvent.click(row.getByRole('button', { name: remove }))
    expect(dialog().getByText('Linked A')).toBeVisible()
    expect(dialog().getByText('Linked B')).toBeVisible()
    expect(dialog().queryByText(unrelated.name)).toBeNull()
    expect(dialog().getByText(l('echoflowsihub.active'))).toBeVisible()
    const confirm = dialog().getByRole('button', { name: remove })
    expect(confirm).toBeDisabled()
    act(() => useProviderStore.setState({ activeId: unrelated.id }))
    expect(confirm).toBeEnabled()
    expect(dialog().getByText(/Alpha.*1234/)).toBeVisible()
    expect(changeKey).not.toHaveBeenCalled()
    fireEvent.click(confirm)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(changeKey).toHaveBeenCalledExactlyOnceWith({ action: 'remove', id: first.id })
    expect(fetchProviders).toHaveBeenCalledOnce()
    expect(screen.queryByRole('group', { name: /Alpha/ })).toBeNull()
  })
})

describe('EchoFlowChannels masked token binding and rename', () => {
  it('lets a masked main token bind a pasted key and rename it', async () => {
    const masked = { id: 'm1', name: 'Masked token', keyPreview: '', status: '1' }
    bindTokenKey.mockResolvedValueOnce({ token: { ...masked, keyPreview: 'sk-…1234' } })
    const refresh = vi.fn().mockResolvedValue(undefined)
    render(<EchoFlowChannels {...props} account={{ userId: 'owner', live: true, tokens: [masked] }} refresh={refresh} />)
    fireEvent.click(screen.getByRole('button', { name: l('echoflowsihub.tokens') }))
    const row = screen.getByRole('group', { name: /Masked token/ })
    fireEvent.click(within(row).getByRole('button', { name: l('echoflowsihub.bindKey') }))
    const dialogEl = screen.getByRole('dialog')
    fireEvent.change(within(dialogEl).getByLabelText(l('echoflowsihub.bindKeyInput')), { target: { value: 'sk-1234567890abcdef1234' } })
    fireEvent.click(within(dialogEl).getByRole('button', { name: l('echoflowsihub.bindKey') }))
    await waitFor(() => expect(bindTokenKey).toHaveBeenCalledWith('main', 'm1', 'sk-1234567890abcdef1234', account.userId))
    await waitFor(() => expect(refresh).toHaveBeenCalled())
  })
})
