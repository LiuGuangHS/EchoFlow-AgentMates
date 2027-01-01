import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { echoflowApi } from '@/api/echoflow'
import { providersApi } from '@/api/providers'
import { modelsApi } from '@/api/models'
import { translate } from '@/i18n'
import { matchesProviderIntent } from '@/lib/runtimeSelection'
import { useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { SavedProvider } from '@/types/provider'
import { EchoFlowAPIOfficialLogin } from './EchoFlowAPIOfficialLogin'
import { SiHubModelActions } from './SiHubModelActions'

const L = (key: Parameters<typeof translate>[1]) => translate('en', key)
const button = (key: Parameters<typeof translate>[1]) => screen.getByRole('button', { name: L(key) })
const account = { loggedIn: true, supportsGrantId: true, name: 'Alice', subject: 'u', bindingId: 'a', expiresAt: 1234 } as const
const catalog = [
  { id: 'gpt-5.4', protocol: 'openai_responses' as const },
  { id: 'gpt-5.5', protocol: 'openai_responses' as const },
]
const provider = {
  id: 'user-a', name: 'EchoFlow SiHub', apiFormat: 'openai_responses', apiKey: '',
  baseUrl: 'https://fixture.invalid', presetId: 'echoflowsihub',
  models: { main: 'gpt-5.4', sonnet: 'gpt-5.4', haiku: 'gpt-5.4', opus: 'gpt-5.4' },
  credentialSource: { kind: 'echoflowsihub-app-oauth', subject: account.subject, bindingId: account.bindingId, models: catalog },
} satisfies SavedProvider

const start = vi.fn()
const picker = async () => {
  fireEvent.click(button('echoflowsihub.adjust'))
  fireEvent.click(button('echoflowsihub.sessionModel'))
  return screen.findByRole('option', { name: /gpt-5.5/ })
}

describe('SiHubModelActions', () => {
  beforeEach(() => {
    start.mockReset()
    useSettingsStore.setState({ locale: 'en', effortLevel: 'high' })
    vi.spyOn(echoflowApi, 'echoflowsihubStatus').mockResolvedValue(account)
    vi.spyOn(echoflowApi, 'getAccounts').mockResolvedValue({ account: null, accounts: { main: null, dedicated: null } })
    vi.spyOn(echoflowApi, 'echoflowsihubSync').mockResolvedValue({ models: catalog })
    vi.spyOn(echoflowApi, 'channel').mockResolvedValue({ models: catalog })
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [provider], activeId: 'other' })
    vi.spyOn(providersApi, 'activate').mockResolvedValue({ ok: true, modelSelectionCommitted: true })
    useProviderStore.setState({ providers: [provider], hasLoadedProviders: true, activeId: 'other' })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useProviderStore.setState(useProviderStore.getInitialState(), true)
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  })

  it('uses the latest confirmed effort when starting from the unedited shortcut', async () => {
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    act(() => useSettingsStore.setState({ effortLevel: 'medium' }))
    fireEvent.click(button('echoflowsihub.start'))
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ effortLevel: 'medium' }))
  })

  it('retains the dedicated adjustment while a main account refresh reloads the same providers', async () => {
    const main = { userId: 'main-user', live: true, endpoint: 'main' as const, tokens: [] }
    vi.mocked(echoflowApi.getAccounts).mockResolvedValue({ account: main, accounts: { main, dedicated: null } })
    vi.spyOn(echoflowApi, 'refreshAccount').mockResolvedValue({ account: main })
    vi.spyOn(echoflowApi, 'freeTier').mockResolvedValue({ status: {
      signedIn: true, ready: false, enabled: false, freeModels: [], chatFreeModels: [],
    } })
    const listing = Promise.withResolvers<Awaited<ReturnType<typeof providersApi.list>>>()
    vi.mocked(providersApi.list).mockReturnValueOnce(listing.promise)
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    fireEvent.click(await picker())
    const mainCard = within(screen.getByRole('region', { name: L('echoflowsihub.main') }))
    await act(async () => { fireEvent.click(mainCard.getByRole('button', { name: L('echoflowApiOfficialLogin.refresh') })) })
    const line = within(screen.getByRole('region', { name: L('echoflowsihub.expressName') }))
    expect(line.queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
    expect(line.queryByText(L('echoflowsihub.connected'))).toBeNull()
    await act(async () => listing.resolve({ providers: [{ ...provider }], activeId: 'other' }))
    fireEvent.click(button('echoflowsihub.start'))
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelId: 'gpt-5.5' }))
    expect(providersApi.activate).not.toHaveBeenCalled()
  })

  it('requires an explicit model pick to use a rotated main key with the same provider and token IDs', async () => {
    const first: SavedProvider = {
      ...provider, presetId: 'echoflowai', editRevision: 'a'.repeat(64),
      credentialSource: { kind: 'echoflow-token', endpoint: 'main', accountId: 'main', tokenId: 'key' },
    }
    const rotated = { ...first, editRevision: 'b'.repeat(64) }
    const view = (current: SavedProvider) => <SiHubModelActions provider={current} models={catalog.map(row => row.id)}
      billing="echoflowsihub.paidBilling" modelId={current.models.main} isDefault={false} busy={false}
      onStart={start} onDefault={vi.fn()} />
    const { rerender } = render(view(first))
    fireEvent.click(button('echoflowsihub.adjust'))
    rerender(view(rotated))
    expect(button('echoflowsihub.start')).toBeDisabled()
    expect(button('echoflowsihub.setDefault')).toBeDisabled()
    expect(screen.queryByRole('button', { name: /Effort:/ })).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.providerConflict'))
    fireEvent.click(button('echoflowsihub.sessionModel'))
    fireEvent.click(await screen.findByRole('option', { name: /gpt-5.5/ }))
    expect(button('echoflowsihub.setDefault')).toBeEnabled()
    fireEvent.click(button('echoflowsihub.start'))
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelId: 'gpt-5.5' }))
    const selection = start.mock.calls[0]![0]
    expect(matchesProviderIntent(selection, rotated)).toBe(true)
    expect(matchesProviderIntent(selection, first)).toBe(false)
  })

  it('uses the selected account model for this chat without writing a default', async () => {
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    expect(screen.getByText(L('echoflowsihub.billing'))).toBeVisible()
    expect(screen.queryByText(/openai_responses|https:\/\/|bindingId|user-a/i)).toBeNull()
    fireEvent.click(await picker())
    fireEvent.click(screen.getByRole('button', { name: 'Effort: High' }))
    const effort = await screen.findByRole('slider', { name: L('model.effort') })
    fireEvent.keyDown(effort, { key: 'ArrowLeft' })
    expect(effort).toHaveAttribute('aria-valuetext', 'Medium')
    fireEvent.keyDown(effort, { key: 'Escape' })
    fireEvent.click(button('echoflowsihub.start'))
    expect(start).toHaveBeenCalledExactlyOnceWith({ providerId: provider.id, modelId: 'gpt-5.5', effortLevel: 'medium' })
    expect(useSettingsStore.getState().effortLevel).toBe('high')
    expect(providersApi.activate).not.toHaveBeenCalled()
    expect(echoflowApi.channel).not.toHaveBeenCalled()
    expect(useProviderStore.getState().activeId).toBe('other')
  })

  it('commits a future default only on request, using one bound activation', async () => {
    const choice = { id: 'gpt-5.5', name: 'gpt-5.5', description: '', context: '' }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: provider.id })
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ provider, models: [choice] })
    vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model: choice, providerId: provider.id })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    fireEvent.click(await picker())
    fireEvent.click(button('echoflowsihub.setDefault'))
    await waitFor(() => expect(providersApi.activate).toHaveBeenCalledExactlyOnceWith(provider.id, choice.id, null))
    await waitFor(() => expect(useSettingsStore.getState().currentModel?.id).toBe(choice.id))
    expect(start).not.toHaveBeenCalled()
    expect(useProviderStore.getState().activeId).toBe(provider.id)
    expect(echoflowApi.channel).not.toHaveBeenCalled()
  })

  it('keeps a custom effort for the draft after setting its model as the new default', async () => {
    const choice = { id: 'gpt-5.5', name: 'gpt-5.5', description: '', context: '' }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: provider.id })
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ provider, models: [choice] })
    vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model: choice, providerId: provider.id })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    fireEvent.click(await picker())
    fireEvent.click(screen.getByRole('button', { name: 'Effort: High' }))
    const effort = await screen.findByRole('slider', { name: L('model.effort') })
    fireEvent.keyDown(effort, { key: 'ArrowLeft' })
    fireEvent.keyDown(effort, { key: 'Escape' })
    fireEvent.click(button('echoflowsihub.setDefault'))
    await screen.findByText(L('echoflowsihub.defaultSaved'))
    fireEvent.click(button('echoflowsihub.start'))
    expect(start).toHaveBeenCalledExactlyOnceWith({ providerId: provider.id, modelId: choice.id, effortLevel: 'medium' })
    expect(useSettingsStore.getState().effortLevel).toBe('high')
  })

  it.each(['account', 'model', 'provider'])('preserves the adjusted effort through a failed %s confirmation and read-only retry', async failure => {
    const choice = { id: 'gpt-5.5', name: 'gpt-5.5', description: '', context: '' }
    const saved = { ...provider, editRevision: 'a'.repeat(64) }
    useProviderStore.setState({ providers: [saved] })
    const list = vi.mocked(providersApi.list).mockResolvedValue({ providers: [saved], activeId: saved.id })
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ provider: saved, models: [choice] })
    const read = vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model: choice, providerId: saved.id })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    fireEvent.click(await picker())
    fireEvent.click(screen.getByRole('button', { name: 'Effort: High' }))
    const slider = await screen.findByRole('slider', { name: L('model.effort') })
    fireEvent.keyDown(slider, { key: 'ArrowLeft' })
    expect(slider).toHaveAttribute('aria-valuetext', 'Medium')
    fireEvent.keyDown(slider, { key: 'Escape' })
    if (failure === 'account') vi.mocked(echoflowApi.echoflowsihubStatus)
      .mockResolvedValueOnce(account).mockRejectedValueOnce(new Error('read failed'))
    if (failure === 'model') read.mockRejectedValueOnce(new Error('read failed'))
    if (failure === 'provider') list.mockResolvedValueOnce({ providers: [], activeId: saved.id })
    await act(async () => { fireEvent.click(button('echoflowsihub.setDefault')) })
    expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.defaultUnconfirmed'))
    expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
    expect(screen.queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
    await act(async () => { fireEvent.click(button('common.retry')) })
    expect(screen.getByText(L('echoflowsihub.defaultSaved'))).toBeVisible()
    fireEvent.click(button('echoflowsihub.start'))
    expect(start).toHaveBeenCalledExactlyOnceWith({ providerId: saved.id, modelId: choice.id, effortLevel: 'medium' })
    expect(providersApi.activate).toHaveBeenCalledOnce()
  })

  it.each([
    [409, 'CONFLICT', 'echoflowsihub.providerConflict'],
    [409, 'grant_changed', 'echoflowsihub.accountChanged'],
    [409, 'model_unavailable', 'echoflowsihub.modelUnavailable'],
    [409, 'no_models', 'echoflowsihub.noModels'],
    [409, 'key_sync_pending', 'echoflowsihub.keySyncPending'],
    [429, 'rate_limited', 'echoflowsihub.rateLimited'],
  ] as const)('identifies a rejected default by its %s %s reason without replaying activation', async (code, reason, message) => {
    const saved = { ...provider, editRevision: 'a'.repeat(64) }
    useProviderStore.setState({ providers: [saved] })
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [{ ...saved, editRevision: 'b'.repeat(64) }], activeId: 'other' })
    vi.mocked(providersApi.activate).mockRejectedValueOnce(new ApiError(code, { error: reason }))
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    fireEvent.click(await picker())
    await act(async () => { fireEvent.click(button('echoflowsihub.setDefault')) })
    expect(screen.getByRole('alert')).toHaveTextContent(L(message))
    expect(screen.queryByText(L('echoflowsihub.defaultSaved'))).toBeNull()
    expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
    expect(providersApi.activate).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
    if (reason === 'model_unavailable') expect(button('echoflowsihub.replacementModel')).toBeEnabled()
  })

  it.each(['read failure', 'different model', 'different account'] as const)(
    'confirms a saved default from fresh reads and never replays activation on %s', async issue => {
      const choice = { id: 'gpt-5.5', name: 'gpt-5.5', description: '', context: '' }
      vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: provider.id })
      vi.spyOn(modelsApi, 'list').mockResolvedValue({ provider, models: [choice] })
      const read = vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model: choice, providerId: provider.id })
      if (issue === 'read failure') read.mockRejectedValueOnce(new Error('response lost'))
      if (issue === 'different model') read.mockResolvedValueOnce({ model: { ...choice, id: provider.models.main }, providerId: provider.id })
      if (issue === 'different account') {
        vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValueOnce(account)
          .mockResolvedValueOnce(account).mockResolvedValueOnce({ ...account, subject: 'other' })
      }
      render(<EchoFlowAPIOfficialLogin onStart={start} />)
      await screen.findByText(account.name)
      fireEvent.click(await picker())
      fireEvent.click(button('echoflowsihub.setDefault'))
      await screen.findByRole('alert')
      expect(screen.queryByText(L('echoflowsihub.defaultSaved'))).toBeNull()
      expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
      if (issue !== 'different account') {
        fireEvent.click(button('common.retry'))
        await screen.findByText(L('echoflowsihub.defaultSaved'))
        expect(read).toHaveBeenCalledTimes(2)
      }
      expect(providersApi.activate).toHaveBeenCalledExactlyOnceWith(provider.id, choice.id, null)
      expect(start).not.toHaveBeenCalled()
    },
  )

  it('requires an explicit new choice if a draft model is removed during catalog refresh', async () => {
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    fireEvent.click(await picker())
    act(() => useProviderStore.setState({ providers: [
      { ...provider, credentialSource: { ...provider.credentialSource, models: [catalog[0]!] } },
    ] }))
    expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.modelUnavailable'))
    expect(button('echoflowsihub.start')).toBeDisabled()
    fireEvent.click(button('echoflowsihub.sessionModel'))
    fireEvent.click(await screen.findByRole('option', { name: /gpt-5.4/ }))
    expect(button('echoflowsihub.start')).toBeEnabled()
    expect(start).not.toHaveBeenCalled()
  })

  it('ignores a delayed account check on a different binding before saving a default', async () => {
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    fireEvent.click(await picker())
    const check = Promise.withResolvers<typeof account>()
    vi.mocked(echoflowApi.echoflowsihubStatus).mockReturnValueOnce(check.promise)
    fireEvent.click(button('echoflowsihub.setDefault'))
    await act(async () => {
      useProviderStore.setState({ providers: [
        { ...provider, credentialSource: { ...provider.credentialSource, bindingId: 'replaced' } },
      ] })
      check.resolve(account)
    })
    expect(providersApi.activate).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
  })

  it.each([true, false])('honors a catalog restriction discovered before activation (retired default: %s)', async retired => {
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    fireEvent.click(await picker())
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue({
      ...account, requiresModelSelection: retired, availableModels: [retired ? 'another-model' : provider.models.main],
    })
    await act(async () => { fireEvent.click(button('echoflowsihub.setDefault')) })
    expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.modelUnavailable'))
    expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
    if (retired) {
      expect(button('echoflowsihub.replacementModel')).toBeEnabled()
      expect(screen.queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
    } else {
      expect(button('echoflowsihub.start')).toBeDisabled()
      fireEvent.click(button('echoflowsihub.sessionModel'))
      expect(await screen.findByRole('option', { name: /gpt-5.4/ })).toBeVisible()
      expect(screen.queryByRole('option', { name: /gpt-5.5/ })).toBeNull()
    }
    expect(providersApi.activate).not.toHaveBeenCalled()
    expect(echoflowApi.channel).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('uses the verified selection list directly after a rejected refresh', async () => {
    vi.mocked(echoflowApi.echoflowsihubSync).mockRejectedValueOnce(new ApiError(409, { error: 'model_unavailable' }))
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValueOnce(account).mockResolvedValue({
      ...account, requiresModelSelection: true, availableModels: [],
    })
    await act(async () => { render(<EchoFlowAPIOfficialLogin onStart={start} />) })
    await act(async () => { fireEvent.click(button('echoflowApiOfficialLogin.refresh')) })
    expect(screen.getByRole('alert')).toHaveTextContent(L('echoflowsihub.noModels'))
    expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
    expect(screen.queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
    expect(echoflowApi.channel).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('persists the current OAuth catalog and guides reselection if the saved model disappears', async () => {
    const reload = vi.spyOn(useProviderStore.getState(), 'fetchProviders').mockResolvedValue(undefined)
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    fireEvent.click(button('echoflowApiOfficialLogin.refresh'))
    await waitFor(() => expect(reload).toHaveBeenCalledOnce())
    expect(echoflowApi.echoflowsihubSync).toHaveBeenCalledExactlyOnceWith(account.subject, account.bindingId, null)
    await waitFor(() => expect(button('echoflowApiOfficialLogin.refresh')).toBeEnabled())
    vi.mocked(echoflowApi.echoflowsihubSync).mockRejectedValueOnce(new ApiError(409, { error: 'model_unavailable' }))
    vi.mocked(echoflowApi.channel).mockResolvedValue({ models: [catalog[1]!] })
    fireEvent.click(button('echoflowApiOfficialLogin.refresh'))
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.modelUnavailable'))
    expect(reload).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
    expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
    expect(echoflowApi.channel).toHaveBeenCalledExactlyOnceWith({ kind: 'oauth', grantId: null, subject: 'u', bindingId: 'a' })
    expect(button('common.save')).toBeDisabled()
    fireEvent.click(button('echoflowsihub.replacementModel'))
    expect(screen.queryByRole('option', { name: /gpt-5.4/ })).toBeNull()
    fireEvent.click(await screen.findByRole('option', { name: /gpt-5.5/ }))
    reload.mockImplementation(async () => {
      useProviderStore.setState({ providers: [{ ...provider, models: { ...provider.models, main: 'gpt-5.5' } }] })
    })
    fireEvent.click(button('common.save'))
    await waitFor(() => expect(echoflowApi.channel).toHaveBeenLastCalledWith(
      { kind: 'oauth', grantId: null, subject: 'u', bindingId: 'a' }, { model: 'gpt-5.5' },
    ))
    await screen.findByText(L('echoflowsihub.connected'))
    expect(start).not.toHaveBeenCalled()
    expect(providersApi.activate).not.toHaveBeenCalled()
  })

  it('rebuilds a missing provider only after choosing an available supported model', async () => {
    useProviderStore.setState({ providers: [] })
    vi.mocked(echoflowApi.echoflowsihubSync).mockRejectedValueOnce(new ApiError(409, { error: 'model_unavailable' }))
    vi.mocked(echoflowApi.channel).mockResolvedValueOnce({ models: [
      catalog[0]!, catalog[0]!, { id: 'other', protocol: 'unknown' }, { id: ' ' },
    ] })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    fireEvent.click(button('echoflowApiOfficialLogin.refresh'))
    const choose = await screen.findByRole('button', { name: L('echoflowsihub.replacementModel') })
    expect(button('common.save')).toBeDisabled()
    fireEvent.click(choose)
    const options = await screen.findAllByRole('option')
    expect(options).toHaveLength(1)
    fireEvent.click(options[0]!)
    fireEvent.click(button('common.save'))
    await screen.findByText(L('echoflowsihub.connected'))
    expect(echoflowApi.channel).toHaveBeenCalledTimes(2)
    expect(echoflowApi.channel).toHaveBeenLastCalledWith(
      { kind: 'oauth', grantId: null, subject: account.subject, bindingId: account.bindingId }, { model: provider.models.main },
    )
    expect(providersApi.activate).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it('requires confirmation of the account that initiated a refresh, even when the next account is usable', async () => {
    const other = { ...account, subject: 'other', bindingId: 'new', name: 'Other account' }
    vi.mocked(providersApi.list).mockResolvedValue({ activeId: null, providers: [{
      ...provider, credentialSource: { ...provider.credentialSource, subject: other.subject, bindingId: other.bindingId },
    }] })
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    vi.mocked(echoflowApi.echoflowsihubStatus).mockResolvedValue(other)
    fireEvent.click(button('echoflowApiOfficialLogin.refresh'))
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.accountChanged'))
    expect(screen.getByText(other.name)).toBeVisible()
    expect(start).not.toHaveBeenCalled()
  })

  it('keeps a failed sync recoverable and does not replay the last model operation', async () => {
    vi.mocked(echoflowApi.echoflowsihubSync).mockRejectedValueOnce(new ApiError(503, { error: 'unavailable' }))
    render(<EchoFlowAPIOfficialLogin onStart={start} />)
    await screen.findByText(account.name)
    fireEvent.click(button('echoflowApiOfficialLogin.refresh'))
    expect(await screen.findByRole('alert')).toHaveTextContent(L('echoflowsihub.catalogFailed'))
    expect(echoflowApi.echoflowsihubSync).toHaveBeenCalledOnce()
    expect(screen.queryByText(L('echoflowsihub.connected'))).toBeNull()
    expect(screen.queryByRole('button', { name: L('echoflowsihub.start') })).toBeNull()
    expect(start).not.toHaveBeenCalled()
    expect(echoflowApi.channel).not.toHaveBeenCalled()
    expect(providersApi.activate).not.toHaveBeenCalled()
  })
})
