import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

import '@testing-library/jest-dom'

const { runtimeMocks } = vi.hoisted(() => ({
  runtimeMocks: { isMobileViewport: false, isDesktopRuntime: false },
}))

vi.mock('../../hooks/useMobileViewport', () => ({
  useMobileViewport: () => runtimeMocks.isMobileViewport,
}))

vi.mock('../../lib/desktopRuntime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/desktopRuntime')>()
  return { ...actual, isDesktopRuntime: () => runtimeMocks.isDesktopRuntime }
})

import { createRef } from 'react'
import { ModelSelector, type ModelSelectorHandle } from './ModelSelector'

import { useChatStore } from '../../stores/chatStore'

import { useHahaOAuthStore } from '../../stores/hahaOAuthStore'

import { useHahaOpenAIOAuthStore } from '../../stores/hahaOpenAIOAuthStore'

import { useHahaGrokOAuthStore } from '../../stores/hahaGrokOAuthStore'

import { useHahaDeepSeekOAuthStore } from '../../stores/hahaDeepSeekOAuthStore'

import { useProviderStore } from '../../stores/providerStore'

import { draftRuntimeKey, useSessionRuntimeStore } from '../../stores/sessionRuntimeStore'

import { translate, type TranslationKey } from '../../i18n'

const l = (key: TranslationKey) => translate('en', key)

import { useSettingsStore } from '../../stores/settingsStore'

import { useTabStore, SETTINGS_TAB_ID } from '../../stores/tabStore'

import { useUIStore } from '../../stores/uiStore'

import { useMagpieStore } from '../../stores/magpieStore'

import { api, ApiError } from '../../api/client'
import { endConnection } from '../../api/connectionLifetime'
import { modelsApi } from '../../api/models'
import { wsManager } from '../../api/websocket'
import { providersApi } from '../../api/providers'
import * as phone from '../../lib/phoneWorkspace'
import { echoflowApi, type EchoFlowSiHubStatus } from '@/api/echoflow'
import { matchesProviderIntent, providerIntent, setProviderIntent } from '@/lib/runtimeSelection'
import type { SavedProvider } from '@/types/provider'

import { useSessionStore } from '@/stores/sessionStore'

import { OPENAI_OFFICIAL_PROVIDER_ID } from '../../constants/openaiOfficialProvider'

import type { ModelInfo } from '../../types/settings'

const MODELS: ModelInfo[] = [
  { id: 'alpha', name: 'Alpha', description: 'Fast model', context: '128k' },
  { id: 'beta', name: 'Beta', description: 'Careful model', context: '200k' },
]

function siHubProvider(id: string, subject: string, bindingId: string): SavedProvider {
  return {
    id, name: 'EchoFlow SiHub', presetId: 'echoflowsihub', baseUrl: 'https://fixture.invalid',
    apiKey: '', apiFormat: 'anthropic',
    models: { main: 'shared', haiku: 'shared', sonnet: 'shared', opus: 'shared' },
    credentialSource: {
      kind: 'echoflowsihub-app-oauth', subject, bindingId,
      models: [{ id: 'shared', protocol: 'anthropic_messages' }],
    },
  }
}

async function clickByRole(name: RegExp | string, role = 'button') {
  await act(async () => {
    fireEvent.click(screen.getByRole(role, { name }))
    await Promise.resolve()
  })
}

function resetOAuthStores() {
  useHahaOAuthStore.setState(useHahaOAuthStore.getInitialState(), true)
  useHahaOpenAIOAuthStore.setState(useHahaOpenAIOAuthStore.getInitialState(), true)
  useHahaGrokOAuthStore.setState(useHahaGrokOAuthStore.getInitialState(), true)
  useHahaDeepSeekOAuthStore.setState(useHahaDeepSeekOAuthStore.getInitialState(), true)
}

afterEach(() => {
  cleanup()
  Object.assign(runtimeMocks, { isMobileViewport: false, isDesktopRuntime: false })
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useProviderStore.setState(useProviderStore.getInitialState(), true)
  useSessionRuntimeStore.setState(useSessionRuntimeStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useChatStore.setState(useChatStore.getInitialState(), true)
  resetOAuthStores()
  useTabStore.setState(useTabStore.getInitialState(), true)
  useUIStore.setState(useUIStore.getInitialState(), true)
  useMagpieStore.setState(useMagpieStore.getInitialState(), true)
  vi.restoreAllMocks()
})

beforeEach(() => {
  useHahaOAuthStore.setState({ fetchStatus: async () => {} })
  useHahaOpenAIOAuthStore.setState({ fetchStatus: async () => {} })
  useHahaGrokOAuthStore.setState({ fetchStatus: async () => {} })
  useHahaDeepSeekOAuthStore.setState({ fetchStatus: async () => {} })
})

describe('ModelSelector', () => {
  it('returns focus to the supplied composer only after choosing a model', () => {
    const focus = vi.fn(() => screen.getByRole('textbox').focus())
    render(<><input /><ModelSelector models={MODELS} value={MODELS[0]!.id} onChange={vi.fn()} onModelSelected={focus} /></>)
    fireEvent.click(screen.getAllByRole('button')[0]!)
    expect(focus).not.toHaveBeenCalled()
    const search = screen.getByRole('combobox')
    fireEvent.keyDown(search, { key: 'End' })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(screen.getByRole('textbox')).toHaveFocus()
    expect(focus).toHaveBeenCalledOnce()
  })

  it('tracks the active option separately from selection and restores focus', () => {
    useSettingsStore.setState({ locale: 'en' })
    const onChange = vi.fn()
    const models = Array.from({ length: 50 }, (_, index) => ({
      ...MODELS[0]!, id: String(index), name: `Model ${index}`,
    }))
    render(<ModelSelector models={models} value="0" onChange={onChange} />)
    const trigger = screen.getByRole('button', { name: 'Model 0' })
    fireEvent.click(trigger)
    const input = screen.getByRole('combobox')
    expect(input).toHaveFocus()
    expect(input).toHaveAttribute('aria-controls', screen.getByRole('listbox').id)
    const options = screen.getAllByRole('option')
    const last = options[49]!
    last.scrollIntoView = vi.fn()
    for (const key of ['ArrowUp', 'ArrowDown', 'Home', 'End', 'Enter', 'Escape']) {
      expect(fireEvent.keyDown(input, { key, isComposing: true })).toBe(true)
    }
    expect(input).not.toHaveAttribute('aria-activedescendant')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).not.toHaveBeenCalled()
    for (const [key, index] of [['ArrowUp', 49], ['ArrowDown', 0], ['End', 49], ['Home', 0], ['ArrowUp', 49]] as const) {
      fireEvent.keyDown(input, { key })
      expect(input).toHaveAttribute('aria-activedescendant', options[index]!.id)
    }
    expect(last.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: 'missing' } })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input).not.toHaveAttribute('aria-activedescendant')
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Clear model search' }))
    expect(input).toHaveFocus()
    fireEvent.keyDown(input, { key: 'End' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledExactlyOnceWith('49')
    expect(trigger).toHaveFocus()
    fireEvent.click(trigger)
    const reopened = screen.getByRole('combobox')
    expect(reopened).not.toHaveAttribute('aria-activedescendant')
    expect(fireEvent.keyDown(reopened, { key: 'Escape' })).toBe(false)
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it('skips unavailable models across groups and keeps keyboard and pointer payloads identical', () => {
    useSettingsStore.setState({ locale: 'en' })
    const onChange = vi.fn()
    const model = { ...MODELS[0]!, maxOutputTokens: 8192, supportedReasoningEfforts: ['low' as const] }
    const choices = [
      { providerId: 'one', providerName: 'First', isDefault: true, models: [model, { ...MODELS[1]!, unavailableReason: 'Quota exhausted' }] },
      { providerId: 'two', providerName: 'Second', isDefault: false, models: [model] },
    ]
    const picker = (providerId: string) => <ModelSelector runtimeChoices={choices}
      runtimeSelection={{ providerId, modelId: 'alpha', effortLevel: 'high' }} onRuntimeSelectionChange={onChange} />
    const { rerender } = render(picker('one'))
    const trigger = screen.getByRole('button', { name: 'Alpha, First' })
    fireEvent.click(trigger)
    const input = screen.getByRole('combobox')
    const blocked = screen.getByRole('option', { name: /Beta/ })
    expect(blocked).toHaveAttribute('aria-disabled', 'true')
    expect(blocked).toHaveTextContent('Quota exhausted')
    fireEvent.click(blocked)
    expect(onChange).not.toHaveBeenCalled()
    const target = screen.getAllByRole('option', { name: /Alpha/ })[1]!
    expect(target).toHaveTextContent('Context 128k · Max output 8192 · Effort: Low')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input).toHaveAttribute('aria-activedescendant', target.id)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ providerId: 'two', modelId: 'alpha', effortLevel: 'low' })
    rerender(picker('two'))
    expect(trigger).toHaveAccessibleDescription(/Second.*Context 128k.*Max output 8192.*Low/)
    fireEvent.click(trigger)
    fireEvent.click(screen.getAllByRole('option', { name: /Alpha/ })[1]!)
    expect(onChange.mock.calls[1]).toEqual(onChange.mock.calls[0])
  })

  it('selects an echoflowsihub catalog model outside the default aliases', async () => {
    vi.spyOn(echoflowApi, 'echoflowsihubStatus').mockResolvedValue({
      loggedIn: true, subject: 'u_1', bindingId: 'b_2', expiresAt: Date.now() + 60_000,
    })
    useSettingsStore.setState({ locale: 'en' })
    useProviderStore.setState({
      activeId: 'dedicated-1', hasLoadedProviders: true,
      providers: [{
        id: 'dedicated-1', presetId: 'echoflowsihub', name: 'EchoFlow SiHub',
        apiKey: '', baseUrl: 'https://expapi.echoflowai.cc', apiFormat: 'openai_responses',
        models: { main: 'first', haiku: 'first', sonnet: 'first', opus: 'first' },
        credentialSource: {
          kind: 'echoflowsihub-app-oauth', subject: 'u_1', bindingId: 'b_2',
          models: [{ id: 'first', protocol: 'openai_responses' }, { id: 'more-models', protocol: 'anthropic_messages' }],
        },
      }],
    })
    const onChange = vi.fn()
    render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={onChange} />)
    await clickByRole(/, EchoFlow SiHub$/)
    fireEvent.click(within(screen.getByTestId('model-selector-dropdown')).getByRole('option', { name: /more-models/ }))
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'dedicated-1', modelId: 'more-models' }))
  })

  it('only selects the current SiHub binding among identically named models and rechecks on reopen', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const providers = [
      siHubProvider('previous', 'other', 'binding'),
      siHubProvider('retired', 'user', 'old'),
      siHubProvider('current', 'user', 'binding'),
    ]
    useProviderStore.setState({ activeId: 'previous', hasLoadedProviders: true, providers })
    const status = vi.spyOn(echoflowApi, 'echoflowsihubStatus')
      .mockResolvedValueOnce({ loggedIn: true, subject: 'user', bindingId: 'binding', expiresAt: Date.now() + 60_000 })
      .mockResolvedValueOnce({ loggedIn: false })
      .mockResolvedValueOnce({ loggedIn: true, subject: 'other', bindingId: 'binding', expiresAt: Date.now() + 60_000 })
    const onChange = vi.fn()
    render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={onChange} />)
    expect(status).not.toHaveBeenCalled()
    await clickByRole(/, EchoFlow SiHub$/)
    const rows = screen.getAllByRole('option', { name: /shared/ })
    expect(rows).toHaveLength(3)
    for (const row of rows.slice(0, 2)) {
      expect(row).toBeDisabled()
      expect(row).toHaveAccessibleDescription(new RegExp(l('echoflowsihub.loginRequired')))
      fireEvent.click(row)
    }
    expect(onChange).not.toHaveBeenCalled()
    const input = screen.getByRole('combobox')
    fireEvent.keyDown(input, { key: 'Home' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: 'current' }))
    await clickByRole(/, EchoFlow SiHub$/)
    for (const row of screen.getAllByRole('option')) expect(row).toBeDisabled()
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    await clickByRole(/, EchoFlow SiHub$/)
    const restored = screen.getAllByRole('option')[0]!
    expect(restored).toBeEnabled()
    fireEvent.click(restored)
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: 'previous' }))
    expect(useProviderStore.getState().activeId).toBe('previous')
  })

  it('keeps unconfirmed SiHub rows disabled and ignores late account reads after a provider change', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const account = siHubProvider('account', 'user', 'binding')
    const ordinary = {
      ...account, id: 'custom', name: 'Custom', presetId: 'custom', credentialSource: undefined,
      models: { main: 'ordinary', haiku: 'ordinary', sonnet: 'ordinary', opus: 'ordinary' },
    }
    useProviderStore.setState({ activeId: account.id, hasLoadedProviders: true, providers: [account, ordinary] })
    const pending = Promise.withResolvers<EchoFlowSiHubStatus>()
    vi.spyOn(echoflowApi, 'echoflowsihubStatus')
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ loggedIn: true, subject: 'user', expiresAt: Date.now() + 60_000 })
    render(<ModelSelector runtimeKey="__draft__" />)
    await clickByRole(/, EchoFlow SiHub$/)
    const shared = () => screen.getByRole('option', { name: /shared/ })
    expect(shared()).toBeDisabled()
    expect(screen.getByRole('option', { name: /ordinary/ })).toBeEnabled()
    await act(async () => {
      useProviderStore.setState({ providers: [{ ...account }, ordinary] })
    })
    await act(async () => pending.resolve({ loggedIn: true, subject: 'user', bindingId: 'binding', expiresAt: Date.now() + 60_000 }))
    expect(shared()).toBeDisabled()
    expect(shared()).toHaveTextContent(l('echoflowApiOfficialLogin.loadFailed'))
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    await clickByRole(/, EchoFlow SiHub$/)
    expect(shared()).toBeDisabled()
    expect(screen.getByRole('option', { name: /ordinary/ })).toBeEnabled()
  })

  describe('SiHub model availability', () => {
    const account = { loggedIn: true, subject: 'user', bindingId: 'binding', grantId: 'current', expiresAt: 99999 } as const
    const dedicated = {
      ...siHubProvider('dedicated', account.subject, account.bindingId),
      models: { main: 'gpt-5.5', haiku: 'gpt-5.5', sonnet: 'gpt-5.5', opus: 'gpt-5.5' },
      credentialSource: {
        kind: 'echoflowsihub-app-oauth', subject: account.subject, bindingId: account.bindingId, grantId: account.grantId,
        models: ['gpt-5.5', 'gpt-5.4', 'gpt-5.4[1m]'].map(id => ({ id, protocol: 'openai_responses' as const })),
      },
    } satisfies SavedProvider
    const ordinary = {
      ...dedicated, id: 'custom', name: 'Custom', presetId: 'custom', credentialSource: undefined, apiKey: 'fixture',
    }
    const history = { providerId: dedicated.id, modelId: 'gpt-5.5', effortLevel: 'high' as const }
    const picker = /, EchoFlow SiHub$/
    const rows = () => within(screen.getByRole('group', { name: dedicated.name }))

    beforeEach(() => {
      useSettingsStore.setState({ locale: 'en' })
      useProviderStore.setState({ activeId: dedicated.id, providers: [dedicated], hasLoadedProviders: true })
      useSessionRuntimeStore.setState({ selections: { __draft__: history } })
    })

    it('keeps a retired history row selected until an explicit keyboard choice from the verified list', async () => {
      const status = vi.spyOn(echoflowApi, 'echoflowsihubStatus').mockResolvedValue({
        ...account, requiresModelSelection: true, availableModels: ['gpt-5.4', 'GPT-5.5', 'not-saved'],
      })
      const change = vi.fn()
      render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={change} />)
      expect(status).not.toHaveBeenCalled()
      await clickByRole(picker)
      const retired = rows().getByRole('option', { name: /^gpt-5\.5/ })
      expect(retired).toHaveAttribute('aria-selected', 'true')
      expect(retired).toBeDisabled()
      expect(retired).toHaveTextContent(l('echoflowsihub.modelUnavailable'))
      expect(rows().getByRole('option', { name: /\[1m\]/ })).toBeDisabled()
      expect(rows().queryByRole('option', { name: /not-saved/ })).toBeNull()
      fireEvent.click(retired)
      const input = screen.getByRole('combobox')
      fireEvent.change(input, { target: { value: '5.5' } })
      fireEvent.keyDown(input, { key: 'Home' })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(change).not.toHaveBeenCalled()
      expect(useSessionRuntimeStore.getState().selections.__draft__).toBe(history)
      fireEvent.change(input, { target: { value: '' } })
      fireEvent.keyDown(input, { key: 'Home' })
      expect(input).toHaveAttribute('aria-activedescendant', rows().getByRole('option', { name: /^gpt-5\.4(?:\s|$)/ }).id)
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: dedicated.id, modelId: 'gpt-5.4' }))
      expect(useSessionRuntimeStore.getState().selections.__draft__?.modelId).toBe('gpt-5.4')
      expect(status).toHaveBeenCalledOnce()
    })

    it('rechecks non-default models on reopen without restricting a different provider with the same model ID', async () => {
      const status = vi.spyOn(echoflowApi, 'echoflowsihubStatus')
        .mockResolvedValueOnce({ ...account, requiresModelSelection: false, availableModels: ['gpt-5.5'] })
        .mockResolvedValueOnce({ ...account, availableModels: [] })
        .mockResolvedValueOnce({ ...account, availableModels: ['gpt-5.4'] })
      useProviderStore.setState({ providers: [dedicated, ordinary] })
      const change = vi.fn()
      render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={change} />)
      await clickByRole(picker)
      expect(rows().getByRole('option', { name: /5\.5/ })).toBeEnabled()
      for (const option of rows().getAllByRole('option', { name: /5\.4/ })) expect(option).toBeDisabled()
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
      await clickByRole(picker)
      for (const option of rows().getAllByRole('option')) {
        expect(option).toBeDisabled()
        expect(option).toHaveTextContent(l('echoflowsihub.noModels'))
      }
      expect(within(screen.getByRole('group', { name: ordinary.name })).getByRole('option')).toBeEnabled()
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
      expect(screen.getByRole('button', { name: picker })).toHaveTextContent(history.modelId)
      expect(screen.queryByRole('button', { name: /Effort:/ })).toBeNull()
      expect(change).not.toHaveBeenCalled()
      await clickByRole(picker)
      fireEvent.click(rows().getByRole('option', { name: /^gpt-5\.4(?:\s|$)/ }))
      expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelId: 'gpt-5.4' }))
      expect(status).toHaveBeenCalledTimes(3)
    })

    it('keeps a removed off-slot selection visible and explains why its effort cannot be edited', async () => {
      const old = { ...history, modelId: 'removed' }
      useSessionRuntimeStore.setState({ selections: { __draft__: old } })
      vi.spyOn(echoflowApi, 'echoflowsihubStatus').mockResolvedValue({ ...account, availableModels: ['gpt-5.5'] })
      render(<ModelSelector runtimeKey="__draft__" />)
      await clickByRole(picker)
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
      const trigger = screen.getByRole('button', { name: picker })
      expect(trigger).toHaveTextContent('removed')
      expect(trigger).toHaveAccessibleDescription(/previous model is unavailable/i)
      expect(screen.queryByRole('button', { name: /Effort:/ })).toBeNull()
      expect(useSessionRuntimeStore.getState().selections.__draft__).toBe(old)
    })

    it('requires a manual pick to use the same model on a renewed grant instead of rebinding through effort', async () => {
      const oldProvider = {
        ...dedicated, credentialSource: { ...dedicated.credentialSource, grantId: 'previous' },
      }
      const old = { ...history }
      setProviderIntent(old, providerIntent(oldProvider))
      useSessionRuntimeStore.setState({ selections: { __draft__: old } })
      vi.spyOn(echoflowApi, 'echoflowsihubStatus').mockResolvedValue({ ...account, availableModels: [old.modelId] })
      const change = vi.fn()
      render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={change} />)
      await clickByRole(picker)
      expect(screen.queryByRole('button', { name: /Effort:/ })).toBeNull()
      expect(useSessionRuntimeStore.getState().selections.__draft__).toBe(old)
      expect(change).not.toHaveBeenCalled()
      fireEvent.click(rows().getByRole('option', { name: /5\.5/ }))
      const chosen = useSessionRuntimeStore.getState().selections.__draft__!
      expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: dedicated.id, modelId: old.modelId }))
      expect(matchesProviderIntent(chosen, dedicated)).toBe(true)
      expect(matchesProviderIntent(chosen, oldProvider)).toBe(false)
      expect(screen.getByRole('button', { name: /Effort:/ })).toBeEnabled()
    })

    it('prioritizes a stale grant over an empty catalog and keeps a controlled replacement picker independent', async () => {
      const status = vi.spyOn(echoflowApi, 'echoflowsihubStatus')
        .mockResolvedValue({ ...account, grantId: 'different', availableModels: [] })
      const change = vi.fn()
      const { rerender } = render(<ModelSelector runtimeKey="__draft__" />)
      await clickByRole(picker)
      for (const option of rows().getAllByRole('option')) {
        expect(option).toBeDisabled()
        expect(option).toHaveTextContent(l('echoflowsihub.loginRequired'))
      }
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
      rerender(<ModelSelector value="alpha" models={MODELS} onChange={change} />)
      await clickByRole('Alpha')
      await clickByRole(/Beta/, 'option')
      expect(status).toHaveBeenCalledOnce()
      expect(change).toHaveBeenCalledExactlyOnceWith('beta')
    })

    it('checks a local default picker against the current SiHub catalog before accepting a manual replacement', async () => {
      const read = Promise.withResolvers<EchoFlowSiHubStatus>()
      vi.spyOn(echoflowApi, 'echoflowsihubStatus').mockReturnValueOnce(read.promise)
      const models = dedicated.credentialSource.models.map(({ id }) => ({ id, name: id, description: '', context: '' }))
      vi.spyOn(providersApi, 'authStatus').mockResolvedValue({ hasAuth: true, source: 'agentmates-provider' })
      vi.spyOn(modelsApi, 'list').mockResolvedValue({ provider: dedicated, models })
      vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ providerId: dedicated.id, model: models[1]! })
      const put = vi.spyOn(api, 'put').mockResolvedValue({ ok: true, model: 'gpt-5.4' })
      useSettingsStore.setState({
        availableModels: models, currentModel: models[0], modelCatalogProviderId: dedicated.id,
        modelCatalogGrantId: account.grantId,
      })
      render(<ModelSelector lockedProviderId={dedicated.id} />)
      await clickByRole('gpt-5.5')
      const retired = screen.getByRole('option', { name: /5\.5/ })
      expect(retired).toBeDisabled()
      expect(retired).toHaveTextContent(l('common.loading'))
      await act(async () => read.resolve({ ...account, requiresModelSelection: true, availableModels: ['gpt-5.4'] }))
      expect(retired).toBeDisabled()
      expect(retired).toHaveTextContent(l('echoflowsihub.modelUnavailable'))
      expect(put).not.toHaveBeenCalled()
      await clickByRole(/^gpt-5\.4$/, 'option')
      expect(put).toHaveBeenCalledExactlyOnceWith('/api/models/current', {
        modelId: 'gpt-5.4', expectedProviderId: dedicated.id, expectedGrantId: account.grantId,
      })
      expect(useSettingsStore.getState().currentModel?.id).toBe('gpt-5.4')
      expect(useSessionRuntimeStore.getState().selections.__draft__).toBe(history)
    })
  })

  describe('account-bound effort edits', () => {
    const modelId = 'gpt-5.5'
    const linked: SavedProvider = {
      id: 'linked', name: 'Linked', presetId: 'custom', baseUrl: 'https://fixture.invalid',
      apiKey: '', apiFormat: 'openai_chat', editRevision: 'a'.repeat(64),
      models: { main: modelId, haiku: '', sonnet: '', opus: '' },
    }
    const free = {
      kind: 'echoflow-main-free' as const, tokenId: 'token', tokenName: 'fixture',
      accountId: 'first', freeModels: [modelId],
    }
    const personal = {
      kind: 'echoflow-token', endpoint: 'dedicated', personal: true, tokenId: 'token', keyRevision: 'first',
    } as const
    const cases: [string, Partial<SavedProvider>, Partial<SavedProvider>][] = [
      ['main free', { credentialSource: free }, { credentialSource: { ...free, accountId: 'second' } }],
      ['personal Key', { credentialSource: personal }, { credentialSource: { ...personal, keyRevision: 'second' } }],
      ['paired main Key', { accountRoute: 'main-key', hasModelCatalog: false, hasApiKey: true }, {}],
      ['paired personal Key', { accountRoute: 'dedicated-key', hasModelCatalog: false, hasApiKey: true }, {}],
      ['paired OAuth', { accountRoute: 'dedicated-oauth', hasModelCatalog: true }, {}],
      ['paired free', { accountRoute: 'main-free', hasModelCatalog: true }, {}],
    ]

    it.each(cases)('keeps the original %s until the user explicitly reselects the model', async (_, source, update) => {
      const original = { ...linked, ...source }
      const replacement = { ...original, ...update, editRevision: 'b'.repeat(64) }
      vi.spyOn(api, 'get').mockImplementation(async path => path === '/api/models/catalog?provider=linked'
        ? { hasAuth: true, models: [{ id: modelId, name: modelId, supportedReasoningEfforts: ['medium', 'high'] }] }
        : { hasAuth: path.endsWith('providerId=linked') })
      useSettingsStore.setState({ locale: 'en' })
      useProviderStore.setState({ providers: [original], activeId: original.id, hasLoadedProviders: true })
      const draft = () => useSessionRuntimeStore.getState().selections.__draft__!
      useSessionRuntimeStore.getState().setSelection('__draft__', { providerId: original.id, modelId, effortLevel: 'high' })
      const previous = draft()
      const change = vi.fn()
      render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={change} />)
      fireEvent.click(await screen.findByRole('button', { name: 'Effort: High' }))
      const slider = screen.getByRole('slider')
      // The store can change before React retires the open popover.
      await act(async () => {
        useProviderStore.setState({ providers: [replacement] })
        fireEvent.keyDown(slider, { key: 'ArrowLeft' })
      })
      expect(matchesProviderIntent(draft(), replacement)).toBe(false)
      expect(draft()).toBe(previous)
      expect(change).not.toHaveBeenCalled()
      expect(screen.queryByRole('button', { name: /Effort:/ })).toBeNull()
      expect(screen.getByRole('button', { name: /, Linked$/ })).toHaveAccessibleDescription(/account has changed/i)

      await clickByRole(/, Linked$/)
      await clickByRole(/gpt-5\.5/, 'option')
      expect(matchesProviderIntent(draft(), original)).toBe(false)
      expect(matchesProviderIntent(draft(), replacement)).toBe(true)
      await clickByRole('Effort: High')
      fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowLeft' })
      expect(draft().effortLevel).toBe('medium')
      expect(matchesProviderIntent(draft(), replacement)).toBe(true)
      expect(change).toHaveBeenCalledTimes(2)
    })

    it('retires an open effort slider when the implicit default changes accounts', async () => {
      const original = { ...linked, credentialSource: free }
      const replacement = { ...original, credentialSource: { ...free, accountId: 'second' } }
      useSettingsStore.setState({ locale: 'en', effortLevel: 'high' })
      useProviderStore.setState({ providers: [original], activeId: original.id, hasLoadedProviders: true })
      render(<ModelSelector runtimeKey="__draft__" />)
      await clickByRole('Effort: High')
      const slider = screen.getByRole('slider')
      act(() => useProviderStore.setState({ providers: [replacement] }))
      fireEvent.keyDown(slider, { key: 'ArrowLeft' })
      expect(useSessionRuntimeStore.getState().selections.__draft__).toBeUndefined()
      expect(screen.queryByRole('slider')).toBeNull()
    })

    it('does not send an effort edit to a replacement main Key in an existing session', async () => {
      const original: SavedProvider = {
        ...linked, credentialSource: { kind: 'echoflow-token', endpoint: 'main', tokenId: 'token' },
      }
      const replacement = { ...original, editRevision: 'b'.repeat(64) }
      const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
      useSettingsStore.setState({ locale: 'en' })
      useProviderStore.setState({ providers: [original], activeId: original.id, hasLoadedProviders: true })
      useSessionRuntimeStore.getState().setSelection('running', { providerId: original.id, modelId, effortLevel: 'high' })
      const previous = useSessionRuntimeStore.getState().selections.running
      render(<ModelSelector runtimeKey="running" />)
      await clickByRole('Effort: High')
      const slider = screen.getByRole('slider')
      act(() => useProviderStore.setState({ providers: [replacement] }))
      fireEvent.keyDown(slider, { key: 'ArrowLeft' })
      expect(send).not.toHaveBeenCalled()
      expect(useSessionRuntimeStore.getState().selections.running).toBe(previous)
      expect(screen.queryByRole('slider')).toBeNull()
      await clickByRole(/, Linked$/)
      await clickByRole(/gpt-5\.5/, 'option')
      await clickByRole('Effort: High')
      fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowLeft' })
      expect(send).toHaveBeenCalledTimes(2)
      expect(send).toHaveBeenLastCalledWith('running', expect.objectContaining({
        type: 'set_runtime_config', providerId: linked.id, modelId, effortLevel: 'medium',
        editRevision: replacement.editRevision, preserveProvider: true, runtimeRequestId: expect.any(String),
      }))
    })
  })

  it('lists every model Magpie serves on the Magpie provider, not only its mapped slots', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const magpieState = {
      status: { installed: true, running: true, baseUrl: 'http://127.0.0.1:3425' },
      models: [
        { id: 'kimi/kimi-k3', runtimeId: 'kimi/kimi-k3', displayName: 'Kimi K3', provider: 'kimi', isGroup: false, contextWindow: 262_144, reasoningEfforts: ['high'] },
        { id: 'deepseek/deepseek-v4-pro', runtimeId: 'deepseek/deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', provider: 'deepseek', isGroup: false, contextWindow: 1_000_000, reasoningEfforts: [] },
        { id: 'ollama/qwen3.6:27b', runtimeId: 'ollama/qwen3.6:27b', displayName: 'Qwen3.6 27B', provider: 'ollama', isGroup: false, reasoningEfforts: [] },
      ],
    }
    // Opening the picker reads the catalog again.
    const refresh = vi.spyOn(providersApi, 'magpie').mockResolvedValue(magpieState)
    useMagpieStore.setState({ state: magpieState })
    useProviderStore.setState({
      activeId: 'magpie-1', hasLoadedProviders: true, isLoading: false,
      providers: [{
        id: 'magpie-1', presetId: 'magpie', name: 'Magpie',
        apiFormat: 'anthropic', apiKey: '', baseUrl: 'http://127.0.0.1:3425',
        models: { main: 'kimi/kimi-k3', haiku: 'kimi/kimi-k3', sonnet: 'kimi/kimi-k3', opus: 'kimi/kimi-k3' },
      }],
    })
    const runtimeChange = vi.fn()
    render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={runtimeChange} />)
    await clickByRole(/, Magpie$/)

    expect(refresh).toHaveBeenCalled()
    const dropdown = within(screen.getByTestId('model-selector-dropdown'))
    expect(dropdown.getByRole('option', { name: /deepseek\/deepseek-v4-pro/ })).toHaveTextContent('DeepSeek V4 Pro · Context 1M')
    expect(dropdown.getByRole('option', { name: /ollama\/qwen3.6:27b/ })).toHaveTextContent('Qwen3.6 27B · Context unknown')
    fireEvent.click(dropdown.getByRole('option', { name: /deepseek\/deepseek-v4-pro/ }))
    expect(runtimeChange).toHaveBeenLastCalledWith(expect.objectContaining({
      providerId: 'magpie-1', modelId: 'deepseek/deepseek-v4-pro',
    }))
  })

  it('lists every delivered free model on the free provider, marked and searchable', async () => {
    useSettingsStore.setState({ locale: 'en' })
    useProviderStore.setState({
      activeId: 'free-1', hasLoadedProviders: true, isLoading: false,
      providers: [{
        id: 'free-1', presetId: 'echoflowai', name: 'EchoFlow SiHub 福利模型',
        apiKey: '', baseUrl: 'https://api.echoflowai.cc/desktop/v1', apiFormat: 'openai_chat',
        models: { main: 'free-a', haiku: 'free-a', sonnet: 'free-a', opus: 'free-a' },
        credentialSource: {
          kind: 'echoflow-main-free', tokenId: '9', tokenName: 'EchoFlow SiHub 福利模型', accountId: '851842',
          freeModels: ['free-a', 'free-b', 'free-embedding-only'],
          chatFreeModels: ['free-a'],
        },
      }],
    })
    const onChange = vi.fn()
    render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={onChange} />)
    await clickByRole(/, EchoFlow SiHub 福利模型$/)
    const dropdown = within(screen.getByTestId('model-selector-dropdown'))

    expect(dropdown.getByRole('option', { name: /free-b/ })).toBeInTheDocument()
    expect(dropdown.getByRole('option', { name: /free-embedding-only/ })).toBeInTheDocument()
    expect(dropdown.getByRole('option', { name: /free-b/ })).toHaveTextContent(l('settings.echoflowAPIOfficialLogin.freeTier'))

    const search = dropdown.getByRole('combobox', { name: 'Search models' })
    fireEvent.change(search, { target: { value: l('settings.echoflowAPIOfficialLogin.freeTier') } })
    expect(dropdown.getByRole('option', { name: /free-b/ })).toBeInTheDocument()

    fireEvent.click(dropdown.getByRole('option', { name: /free-b/ }))
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'free-1', modelId: 'free-b' }))
  })

  it('explains a stale mapped model outside the delivered catalog and keeps the available chat model selectable', async () => {
    useSettingsStore.setState({ locale: 'en' })
    useProviderStore.setState({
      activeId: 'fixture', hasLoadedProviders: true,
      providers: [{
        id: 'fixture', presetId: 'custom', name: 'Fixture', apiKey: 'fixture',
        baseUrl: 'http://127.0.0.1:1', apiFormat: 'openai_chat',
        models: { main: 'chat', haiku: 'embedding', sonnet: 'chat', opus: 'chat' },
        modelContextWindows: { chat: 128000 },
        modelMaxOutputTokens: { chat: 4096 },
        credentialSource: {
          kind: 'echoflow-main-free', tokenId: 'fixture', tokenName: 'fixture',
          freeModels: ['chat'], chatFreeModels: ['chat'],
        },
      }],
    })
    const onChange = vi.fn()
    render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={onChange} />)
    await clickByRole(/, Fixture$/)
    const blocked = screen.getByRole('option', { name: /^embedding/ })
    expect(blocked).toBeDisabled()
    expect(blocked).toHaveAccessibleDescription(/not available for chat/)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'embedding' } })
    fireEvent.keyDown(input, { key: 'End' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '' } })
    expect(screen.getByRole('option', { name: /^chat/ })).toHaveAccessibleDescription(/Context 128k · Max output 4096/)
    fireEvent.keyDown(input, { key: 'End' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'fixture', modelId: 'chat' }))
  })

  it('keeps all free models visible on a provider saved before the chat list existed', async () => {
    useSettingsStore.setState({ locale: 'en' })
    useProviderStore.setState({
      activeId: 'free-legacy', hasLoadedProviders: true, isLoading: false,
      providers: [{
        id: 'free-legacy', presetId: 'echoflowai', name: 'EchoFlow · legacy',
        apiKey: '', baseUrl: 'https://api.echoflowai.cc/desktop/v1', apiFormat: 'openai_chat',
        models: { main: 'free-a', haiku: 'free-a', sonnet: 'free-a', opus: 'free-a' },
        credentialSource: {
          kind: 'echoflow-main-free', tokenId: '9', tokenName: 'legacy', accountId: '851842',
          freeModels: ['free-a', 'free-embedding-only'],
        },
      }],
    })
    const onChange = vi.fn()
    render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={onChange} />)
    await clickByRole(/, EchoFlow · legacy$/)
    const dropdown = within(screen.getByTestId('model-selector-dropdown'))

    expect(dropdown.getByRole('option', { name: /free-a/ })).toBeInTheDocument()
    expect(dropdown.getByRole('option', { name: /free-embedding-only/ })).toBeInTheDocument()
  })

  it('leaves a custom provider catalog unmarked by the free badge', async () => {
    useSettingsStore.setState({ locale: 'en' })
    useProviderStore.setState({
      activeId: 'custom-1', hasLoadedProviders: true, isLoading: false,
      providers: [{
        id: 'custom-1', presetId: 'custom', name: 'Custom Relay',
        apiKey: 'fixture', baseUrl: 'https://relay.invalid', apiFormat: 'anthropic',
        models: { main: 'paid-model', haiku: 'paid-model', sonnet: 'paid-model', opus: 'paid-model' },
      }],
    })
    render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={vi.fn()} />)
    await clickByRole(/, Custom Relay$/)
    const dropdown = within(screen.getByTestId('model-selector-dropdown'))

    expect(dropdown.getByRole('option', { name: /paid-model/ })).not.toHaveTextContent('Limited-time free models')
  })

  it('keeps separate Magpie catalogs when two gateways reply out of order and use the same model ID', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const gateways = ['office', 'home'].map(id => ({
      id, presetId: 'magpie', name: 'Magpie ' + id, apiFormat: 'anthropic' as const,
      apiKey: '', baseUrl: 'https://' + id + '.invalid',
      models: { main: id, haiku: id, sonnet: id, opus: id },
    }))
    useProviderStore.setState({ activeId: 'home', hasLoadedProviders: true, providers: gateways })
    const catalog = (id: string) => ({
      status: { installed: true, running: true, baseUrl: 'https://' + id + '.invalid' },
      models: [{ id: 'same', runtimeId: 'same', displayName: id + ' only', provider: id, isGroup: false, reasoningEfforts: [] }],
    })
    useMagpieStore.setState({ state: catalog('unrelated') })
    let finishOffice!: (state: ReturnType<typeof catalog>) => void
    const office = new Promise<ReturnType<typeof catalog>>(resolve => { finishOffice = resolve })
    const fetchCatalog = vi.spyOn(providersApi, 'magpie').mockImplementation(async (_, id) =>
      id === 'office' ? office : catalog(id ?? 'unrelated'))
    const select = vi.fn()
    render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={select} />)
    await clickByRole(/, Magpie home$/)
    const menu = within(screen.getByTestId('model-selector-dropdown'))
    expect(fetchCatalog).toHaveBeenCalledWith(false, 'office')
    expect(fetchCatalog).toHaveBeenCalledWith(false, 'home')
    expect(menu.queryByText(/unrelated only/)).not.toBeInTheDocument()
    expect(await menu.findByText(/home only/)).toBeVisible()
    await act(async () => finishOffice(catalog('office')))
    expect(menu.getAllByText(/home only/)).toHaveLength(1)
    fireEvent.click(menu.getByRole('option', { name: /office only/ }))
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'office', modelId: 'same' }))
    expect(useMagpieStore.getState().state).toEqual(catalog('unrelated'))
  })

  it('shows the configured default for an opened session whose saved provider was removed', () => {
    useSettingsStore.setState({ locale: 'en', effortLevel: 'high' })
    useProviderStore.setState({
      activeId: 'replacement', hasLoadedProviders: true, isLoading: false,
      providers: [{
        id: 'replacement', presetId: 'custom', name: 'Replacement',
        apiFormat: 'anthropic', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1',
        models: { main: 'current-model', haiku: '', sonnet: '', opus: '' },
      }],
    })
    useSessionRuntimeStore.getState().setSelection('restored-session', {
      providerId: 'deleted-provider', modelId: 'old-model', effortLevel: 'max',
    })

    render(<ModelSelector runtimeKey="restored-session" />)

    expect(screen.getByRole('button', { name: 'current-model, Replacement' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Select model' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /High/ })).toBeInTheDocument()
  })

  it('keeps a restored official model visible before lazy OAuth status is fetched', () => {
    useSettingsStore.setState({ locale: 'en' })
    useProviderStore.setState({ hasLoadedProviders: true, providers: [], activeId: null })
    useSessionRuntimeStore.getState().setSelection('official-restored', {
      providerId: null, modelId: 'claude-opus-4-8', effortLevel: 'high',
    })
    const fetchStatus = vi.fn(async () => {})
    useHahaOAuthStore.setState({ status: null, fetchStatus })

    render(<ModelSelector runtimeKey="official-restored" />)

    expect(screen.getByRole('button', { name: 'Opus 4.8, Claude Official' })).toBeInTheDocument()
    expect(fetchStatus).not.toHaveBeenCalled()
  })

  it('keeps a long model label shrinkable in a fluid desktop toolbar', () => {
    useSettingsStore.setState({ locale: 'en', availableModels: MODELS, currentModel: MODELS[0] })
    render(<ModelSelector value="alpha" onChange={vi.fn()} fluid />)
    const button = screen.getByRole('button', { name: /alpha/i })
    expect(button).toHaveClass('min-w-0', 'flex-1')
    expect(button.querySelector('span')).toHaveClass('truncate')
  })

  it.each([true, false])('sends each provider slot with 1M=%s and preserves reasoning controls', async (enabled) => {
    useSettingsStore.setState({ locale: 'en', effortLevel: 'high' })
    useProviderStore.setState({
      activeId: 'provider-1m', hasLoadedProviders: true, isLoading: false,
      providers: [{
        id: 'provider-1m', presetId: 'custom', name: 'Provider 1M',
        apiFormat: 'anthropic', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:9999',
        models: { main: 'main-model', fable: 'fable-model', haiku: 'haiku-model', sonnet: 'sonnet-model', opus: 'opus-model' },
        model1mSupport: { main: enabled, fable: enabled, haiku: enabled, sonnet: enabled, opus: enabled },
      }],
    })
    const runtimeChange = vi.fn()
    render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={runtimeChange} />)
    for (const slot of ['main', 'fable', 'haiku', 'sonnet', 'opus']) {
      await clickByRole(/, Provider 1M$/)
      fireEvent.click(within(screen.getByTestId('model-selector-dropdown')).getByRole('option', { name: new RegExp(`^${slot}-model`) }))
      expect(runtimeChange).toHaveBeenLastCalledWith({
        providerId: 'provider-1m', modelId: `${slot}-model${enabled ? '[1m]' : ''}`, effortLevel: 'high',
      })
      expect(screen.getByRole('button', { name: /High/ })).toBeInTheDocument()
    }
  })

  it('finds a separately configured Fable model by provider, role and model ID', async () => {
    useSettingsStore.setState({ locale: 'en' })
    useProviderStore.setState({
      activeId: 'relay', hasLoadedProviders: true, isLoading: false,
      providers: [{
        id: 'relay', presetId: 'custom', name: 'AruHub',
        apiFormat: 'anthropic', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:9999',
        models: {
          main: 'claude-opus-5-5', fable: 'claude-fable-5-1',
          haiku: 'claude-opus-5-5', sonnet: 'claude-opus-5-5', opus: 'claude-opus-5-5',
        },
      }],
    })
    const runtimeChange = vi.fn()
    render(<ModelSelector runtimeKey="__draft__" onRuntimeSelectionChange={runtimeChange} />)
    await clickByRole(/, AruHub$/)
    const dropdown = within(screen.getByTestId('model-selector-dropdown'))
    expect(dropdown.getAllByRole('option', { name: /^claude-opus-5-5/ })).toHaveLength(1)
    const search = dropdown.getByRole('combobox', { name: 'Search models' })
    for (const query of ['Aru', 'Fable Model', 'claude-fable-5-1']) {
      fireEvent.change(search, { target: { value: query } })
      expect(dropdown.getByRole('option', { name: /claude-fable-5-1/ })).toBeInTheDocument()
    }
    fireEvent.click(dropdown.getByRole('option', { name: /claude-fable-5-1/ }))
    expect(runtimeChange).toHaveBeenLastCalledWith(expect.objectContaining({
      providerId: 'relay', modelId: 'claude-fable-5-1',
    }))
  })

  it.each(['unknown', 'mixed', 'anthropic'] as const)(
    'allows cross-protocol selection despite retained %s session metadata', async (sessionApiFormat) => {
      const sessionId = 'protocol-rollback-session'
      // Older API responses and hydrated state can still contain the removed lock.
      const legacySession = {
        id: sessionId, title: 'Existing session', messageCount: 2,
        createdAt: '2026-09-09T00:00:00.000Z', modifiedAt: '2026-09-09T00:00:00.000Z',
        projectPath: '/fixture/project', workDir: '/fixture/project', workDirExists: true, sessionApiFormat,
      }
      const legacyChat = { ...useChatStore.getState().getSession(sessionId), sessionApiFormat }
      useSessionStore.setState({ sessions: [legacySession] })
      useChatStore.setState({ sessions: { [sessionId]: legacyChat } })
      useSettingsStore.setState({ locale: 'en' })
      useProviderStore.setState({
        activeId: 'provider-a', hasLoadedProviders: true, isLoading: false,
        providers: (['anthropic', 'openai_chat', 'openai_responses'] as const).map((apiFormat, index) => ({
          id: `provider-${['a', 'b', 'c'][index]}`, name: `Provider ${index + 1}`, apiFormat,
          presetId: 'custom', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:9999',
          models: { main: `model-${index + 1}`, haiku: '', sonnet: '', opus: '' },
        })),
      })
      useSessionRuntimeStore.getState().setSelection(sessionId, { providerId: 'provider-a', modelId: 'model-1' })
      const runtimeChange = vi.fn()
      render(<ModelSelector runtimeKey={sessionId} onRuntimeSelectionChange={runtimeChange} />)

      await clickByRole('model-1, Provider 1')
      expect(screen.getByRole('option', { name: /model-2/ })).toBeEnabled()
      expect(screen.getByRole('option', { name: /model-3/ })).toBeEnabled()
      await clickByRole(/model-2/, 'option')
      expect(runtimeChange).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: 'provider-b', modelId: 'model-2' }))
      await clickByRole('model-2, Provider 2')
      await clickByRole(/model-3/, 'option')
      expect(runtimeChange).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: 'provider-c', modelId: 'model-3' }))
    },
  )

  function renderClaudeOfficialWithLegacyModels() {
    const legacyModels: ModelInfo[] = [
      { id: 'claude-opus-4-7', name: 'Opus 4.7', description: 'Legacy Opus', context: '1m' },
      { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', description: 'Legacy Sonnet', context: '200k' },
      { id: 'claude-haiku-4-5', name: 'Haiku 4.5', description: 'Legacy Haiku', context: '200k' },
    ]
    useHahaOAuthStore.setState({
      status: {
        loggedIn: true,
        expiresAt: null,
        scopes: [],
        subscriptionType: 'pro',
      },
      fetchStatus: async () => {},
    })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: legacyModels,
      currentModel: legacyModels[0],
      activeProviderName: 'Claude Official',
    })
    useProviderStore.setState({
      providers: [],
      activeId: null,
      hasLoadedProviders: true,
      isLoading: false,
    })

    const onRuntimeChange = vi.fn()
    render(<ModelSelector runtimeKey="session-claude-legacy" onRuntimeSelectionChange={onRuntimeChange} />)
    return onRuntimeChange
  }

  it('keeps the current Claude Official catalog visible when the API returns legacy settings models', async () => {
    const onRuntimeChange = renderClaudeOfficialWithLegacyModels()

    await clickByRole(/Opus 4\.7/i)

    expect(screen.getByRole('option', { name: /Fable 5\.1/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /Opus 5\.5/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /^Opus 5 / })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /Opus 4\.8/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /Sonnet 5\.5/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /^Sonnet 5 / })).toBeInTheDocument()
    expect(screen.getAllByRole('option', { name: /Opus 4\.7/ }).length).toBeGreaterThan(0)
    await clickByRole(/Opus 5\.5/, 'option')
    expect(onRuntimeChange).toHaveBeenCalledWith(expect.objectContaining({
      providerId: null, modelId: 'claude-opus-5-5',
    }))
  })

  it('selects Sonnet 5.5 from the Claude Official catalog instead of the Sonnet 5 it supersedes', async () => {
    const onRuntimeChange = renderClaudeOfficialWithLegacyModels()

    await clickByRole(/Opus 4\.7/i)
    await clickByRole(/Sonnet 5\.5/, 'option')

    expect(onRuntimeChange).toHaveBeenCalledWith(expect.objectContaining({
      providerId: null, modelId: 'claude-sonnet-5-5',
    }))
    expect(onRuntimeChange).not.toHaveBeenCalledWith(expect.objectContaining({
      modelId: 'claude-sonnet-5',
    }))
  })

  it('does not query official OAuth status when mounted', () => {
    const fetchClaudeStatus = vi.fn(async () => {})
    const fetchOpenAIStatus = vi.fn(async () => {})
    useHahaOAuthStore.setState({ fetchStatus: fetchClaudeStatus })
    useHahaOpenAIOAuthStore.setState({ fetchStatus: fetchOpenAIStatus })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
      activeProviderName: 'Provider A',
    })
    useProviderStore.setState({
      providers: [],
      activeId: 'provider-a',
      hasLoadedProviders: true,
      isLoading: true,
    })

    render(<ModelSelector runtimeKey="session-no-keychain-prompt" />)

    expect(fetchClaudeStatus).not.toHaveBeenCalled()
    expect(fetchOpenAIStatus).not.toHaveBeenCalled()
  })

  it('queries official OAuth status once when the runtime dropdown is opened', async () => {
    const fetchClaudeStatus = vi.fn(async () => {})
    const fetchOpenAIStatus = vi.fn(async () => {})
    useHahaOAuthStore.setState({ fetchStatus: fetchClaudeStatus })
    useHahaOpenAIOAuthStore.setState({ fetchStatus: fetchOpenAIStatus })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
      activeProviderName: 'Provider A',
    })
    useProviderStore.setState({
      providers: [{
        id: 'provider-a',
        presetId: 'custom',
        name: 'Provider A',
        apiKey: '***',
        baseUrl: 'https://api.example.com',
        apiFormat: 'anthropic',
        models: {
          main: 'provider-main',
          haiku: '',
          sonnet: '',
          opus: '',
        },
      }],
      activeId: 'provider-a',
      hasLoadedProviders: true,
      isLoading: true,
    })

    render(<ModelSelector runtimeKey="session-oauth-on-open" />)

    await clickByRole(/provider-main/i)
    await act(async () => {
      fireEvent.keyDown(document, { key: 'Escape' })
      await Promise.resolve()
    })
    await clickByRole(/provider-main/i)

    expect(fetchClaudeStatus).toHaveBeenCalledTimes(1)
    expect(fetchOpenAIStatus).toHaveBeenCalledTimes(1)
  })

  it('does not query official OAuth status for plain model dropdowns', async () => {
    const fetchClaudeStatus = vi.fn(async () => {})
    const fetchOpenAIStatus = vi.fn(async () => {})
    useHahaOAuthStore.setState({ fetchStatus: fetchClaudeStatus })
    useHahaOpenAIOAuthStore.setState({ fetchStatus: fetchOpenAIStatus })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
    })

    render(<ModelSelector value="alpha" onChange={vi.fn()} />)

    await clickByRole(/alpha/i)

    expect(fetchClaudeStatus).not.toHaveBeenCalled()
    expect(fetchOpenAIStatus).not.toHaveBeenCalled()
  })

  it('routes an unconfigured runtime to provider settings instead of showing a fallback model', async () => {
    const fetchClaudeStatus = vi.fn(async () => {
      useHahaOAuthStore.setState({ status: { loggedIn: false } })
    })
    const fetchOpenAIStatus = vi.fn(async () => {
      useHahaOpenAIOAuthStore.setState({ status: { loggedIn: false } })
    })
    const fetchGrokStatus = vi.fn(async () => {
      useHahaGrokOAuthStore.setState({ status: { loggedIn: false } })
    })
    const fetchDeepSeekStatus = vi.fn(async () => {
      useHahaDeepSeekOAuthStore.setState({ status: { loggedIn: false } })
    })
    useHahaOAuthStore.setState({ fetchStatus: fetchClaudeStatus })
    useHahaOpenAIOAuthStore.setState({ fetchStatus: fetchOpenAIStatus })
    useHahaGrokOAuthStore.setState({ fetchStatus: fetchGrokStatus })
    useHahaDeepSeekOAuthStore.setState({ fetchStatus: fetchDeepSeekStatus })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: {
        id: 'claude-opus-4-8',
        name: 'Opus 4.8',
        description: 'Fallback model',
        context: '1m',
      },
      activeProviderName: null,
    })
    useProviderStore.setState({
      providers: [],
      activeId: null,
      hasLoadedProviders: true,
      isLoading: false,
    })

    render(<ModelSelector runtimeKey="unconfigured-session" />)

    expect(screen.queryByText('Opus 4.8')).not.toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Configure model provider' }))
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(useUIStore.getState().pendingSettingsTab).toBe('providers')
    })
    expect(fetchClaudeStatus).toHaveBeenCalledTimes(1)
    expect(fetchOpenAIStatus).toHaveBeenCalledTimes(1)
    expect(fetchGrokStatus).toHaveBeenCalledTimes(1)
    expect(fetchDeepSeekStatus).toHaveBeenCalledTimes(1)
    expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
    expect(screen.queryByTestId('model-selector-dropdown')).not.toBeInTheDocument()
  })

  it('routes directly to provider settings when every official login is already known to be unavailable', () => {
    const fetchClaudeStatus = vi.fn(async () => {})
    const fetchOpenAIStatus = vi.fn(async () => {})
    const fetchGrokStatus = vi.fn(async () => {})
    const fetchDeepSeekStatus = vi.fn(async () => {})
    useHahaOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: fetchClaudeStatus })
    useHahaOpenAIOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: fetchOpenAIStatus })
    useHahaGrokOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: fetchGrokStatus })
    useHahaDeepSeekOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: fetchDeepSeekStatus })
    useSettingsStore.setState({
      locale: 'en',
      currentModel: {
        id: 'claude-opus-4-8',
        name: 'Opus 4.8',
        description: 'Fallback model',
        context: '1m',
      },
    })
    useProviderStore.setState({
      providers: [],
      activeId: null,
      hasLoadedProviders: true,
      isLoading: false,
    })

    render(<ModelSelector runtimeKey="known-unconfigured-session" />)
    fireEvent.click(screen.getByRole('button', { name: 'Configure model provider' }))

    expect(fetchClaudeStatus).not.toHaveBeenCalled()
    expect(fetchOpenAIStatus).not.toHaveBeenCalled()
    expect(fetchGrokStatus).not.toHaveBeenCalled()
    expect(fetchDeepSeekStatus).not.toHaveBeenCalled()
    expect(useUIStore.getState().pendingSettingsTab).toBe('providers')
    expect(useTabStore.getState().activeTabId).toBe(SETTINGS_TAB_ID)
  })

  it('opens Claude Official models when the configuration check finds a login', async () => {
    const fetchClaudeStatus = vi.fn(async () => {
      useHahaOAuthStore.setState({
        status: { loggedIn: true, expiresAt: null, scopes: [], subscriptionType: 'pro' },
      })
    })
    useHahaOAuthStore.setState({ fetchStatus: fetchClaudeStatus })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
      activeProviderName: null,
    })
    useProviderStore.setState({
      providers: [],
      activeId: null,
      hasLoadedProviders: true,
      isLoading: false,
    })

    render(<ModelSelector runtimeKey="claude-login-session" />)
    const trigger = await screen.findByRole('button', { name: /Claude Official/ })
    fireEvent.click(trigger)

    const dropdown = await screen.findByTestId('model-selector-dropdown')
    expect(within(dropdown).getByRole('option', { name: /Alpha/ })).toBeInTheDocument()
    expect(fetchClaudeStatus).toHaveBeenCalledTimes(1)
    expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  })

  it.each(['external', 'automatic', 'superseded'])('shares the %s provider request across click and imperative open', async source => {
    const provider = {
      id: 'provider-late',
      presetId: 'custom',
      name: 'Late Provider',
      apiKey: '***',
      baseUrl: 'https://api.example.com',
      apiFormat: 'anthropic' as const,
      models: {
        main: 'late-main',
        haiku: '',
        sonnet: '',
        opus: '',
      },
    }
    const result = { providers: [provider], activeId: provider.id }
    let finish!: (value: Awaited<ReturnType<typeof providersApi.list>>) => void
    const list = vi.spyOn(providersApi, 'list').mockImplementation(() => new Promise(resolve => { finish = resolve }))
    useHahaOAuthStore.setState({ status: { loggedIn: false } })
    useHahaOpenAIOAuthStore.setState({ status: { loggedIn: false } })
    useHahaGrokOAuthStore.setState({ status: { loggedIn: false } })
    useSettingsStore.setState({ locale: 'en', activeProviderName: null })
    useProviderStore.setState({
      providers: [],
      activeId: null,
      hasLoadedProviders: false,
      isLoading: false,
    })

    if (source === 'external') void useProviderStore.getState().fetchProviders()
    const handle = createRef<ModelSelectorHandle>()
    render(<ModelSelector ref={handle} runtimeKey="provider-loading-session" />)
    fireEvent.click(screen.getByRole('button', { name: 'Loading...' }))
    act(() => handle.current!.open())
    expect(list).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('listbox')).toBeNull()
    if (source === 'superseded') {
      list.mockResolvedValueOnce(result)
      await act(async () => useProviderStore.getState().fetchProviders())
      expect(screen.getByRole('option', { name: /late-main/ })).toBeVisible()
      await act(async () => finish({ providers: [], activeId: null }))
    } else {
      await act(async () => finish(result))
    }

    const dropdown = await screen.findByTestId('model-selector-dropdown')
    expect(within(dropdown).getByRole('option', { name: /late-main/ })).toBeInTheDocument()
    expect(list).toHaveBeenCalledTimes(source === 'superseded' ? 2 : 1)
    expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  })

  it.each(['Escape', 'outside', 'switch', 'disable', 'unmount'])('discards a pending open on %s', async reason => {
    useSettingsStore.setState({ locale: 'en', activeProviderName: null })
    useProviderStore.setState({ providers: [], hasLoadedProviders: false, isLoading: true, fetchProviders: vi.fn() })
    const view = render(<ModelSelector runtimeKey="first" />)
    fireEvent.click(screen.getByRole('button', { name: 'Loading...' }))
    if (reason === 'Escape') fireEvent.keyDown(document, { key: 'Escape' })
    if (reason === 'outside') fireEvent.pointerDown(document.body)
    if (reason === 'switch') view.rerender(<ModelSelector runtimeKey="second" />)
    if (reason === 'disable') view.rerender(<ModelSelector runtimeKey="first" disabled />)
    if (reason === 'unmount') view.unmount()
    await act(async () => useProviderStore.setState({ hasLoadedProviders: true, isLoading: false }))
    expect(useUIStore.getState().pendingSettingsTab).toBeNull()
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('cancels the pending open without duplicating an in-flight login check', async () => {
    let settle!: () => void
    const fetchStatus = vi.fn(() => new Promise<void>(resolve => { settle = resolve }))
    useSettingsStore.setState({ locale: 'en', activeProviderName: null })
    useProviderStore.setState({ providers: [], hasLoadedProviders: true, isLoading: false })
    useHahaOAuthStore.setState({ status: null, fetchStatus })
    render(<ModelSelector runtimeKey="checking-login" />)
    const trigger = screen.getByRole('button', { name: 'Loading...' })
    fireEvent.click(trigger)
    fireEvent.click(trigger)
    expect(fetchStatus).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => settle())
    expect(trigger).toHaveFocus()
    expect(useUIStore.getState().pendingSettingsTab).toBeNull()
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('does not show the configure-provider state while saved providers are still loading', async () => {
    const fetchProviders = vi.fn(async () => {})
    useSettingsStore.setState({ locale: 'en', activeProviderName: null })
    useProviderStore.setState({
      providers: [],
      activeId: null,
      hasLoadedProviders: false,
      isLoading: true,
      fetchProviders,
    })

    render(<ModelSelector runtimeKey="cold-start-loading-session" />)

    expect(screen.getByRole('button', { name: 'Loading...' })).toBeInTheDocument()
    expect(screen.queryByText('Configure model provider')).not.toBeInTheDocument()
  })

  it('shows the configure-provider state only after providers and OAuth status have settled with none available', async () => {
    let settleClaudeStatus!: () => void
    const fetchClaudeStatus = vi.fn(async () => {
      await new Promise<void>((resolve) => { settleClaudeStatus = resolve })
      useHahaOAuthStore.setState({ status: { loggedIn: false } })
    })
    const fetchOpenAIStatus = vi.fn(async () => {
      useHahaOpenAIOAuthStore.setState({ status: { loggedIn: false } })
    })
    const fetchGrokStatus = vi.fn(async () => {
      useHahaGrokOAuthStore.setState({ status: { loggedIn: false } })
    })
    const fetchDeepSeekStatus = vi.fn(async () => {
      useHahaDeepSeekOAuthStore.setState({ status: { loggedIn: false } })
    })
    useHahaOAuthStore.setState({ fetchStatus: fetchClaudeStatus })
    useHahaOpenAIOAuthStore.setState({ fetchStatus: fetchOpenAIStatus })
    useHahaGrokOAuthStore.setState({ fetchStatus: fetchGrokStatus })
    useHahaDeepSeekOAuthStore.setState({ fetchStatus: fetchDeepSeekStatus })
    useSettingsStore.setState({ locale: 'en', activeProviderName: null })
    useProviderStore.setState({
      providers: [],
      activeId: null,
      hasLoadedProviders: true,
      isLoading: false,
    })

    render(<ModelSelector runtimeKey="cold-start-empty-session" />)

    // providers 已就绪但 OAuth 状态未就绪：仍在检查，不能闪现配置入口。
    expect(screen.queryByText('Configure model provider')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Loading...' })).toBeInTheDocument()

    await act(async () => {
      settleClaudeStatus()
      await Promise.resolve()
    })

    expect(await screen.findByRole('button', { name: 'Configure model provider' })).toBeInTheDocument()
    expect(fetchClaudeStatus).toHaveBeenCalledTimes(1)
    expect(fetchDeepSeekStatus).toHaveBeenCalledTimes(1)
  })

  it('retries a failed provider fetch with backoff instead of showing the configure-provider state', async () => {
    vi.useFakeTimers()
    try {
      let finishRequest!: () => void
      const fetchProviders = vi.fn(async () => {
        useProviderStore.setState({ isLoading: true, error: null })
        await new Promise<void>(resolve => { finishRequest = resolve })
      })
      const failRequest = async () => {
        // The store publishes the failure before the request promise settles.
        act(() => useProviderStore.setState({ isLoading: false, error: 'network down' }))
        await act(async () => { finishRequest() })
      }
      useProviderStore.setState({
        providers: [],
        activeId: null,
        hasLoadedProviders: false,
        isLoading: false,
        error: null,
        fetchProviders,
      })
      useSettingsStore.setState({ locale: 'en', activeProviderName: null })

      render(<ModelSelector runtimeKey="provider-retry-session" />)
      await failRequest()

      expect(screen.queryByText('Configure model provider')).not.toBeInTheDocument()
      expect(fetchProviders).toHaveBeenCalledTimes(1)

      fireEvent.click(screen.getByRole('button'))
      expect(fetchProviders).toHaveBeenCalledTimes(1)
      await act(async () => { vi.advanceTimersByTime(1_000) })
      expect(fetchProviders).toHaveBeenCalledTimes(2)
      await failRequest()

      await act(async () => { vi.advanceTimersByTime(2_000) })
      expect(fetchProviders).toHaveBeenCalledTimes(3)
      await failRequest()
      await act(async () => { vi.advanceTimersByTime(4_000) })
      expect(fetchProviders).toHaveBeenCalledTimes(4)
      await failRequest()
      await act(async () => { vi.advanceTimersByTime(10_000) })
      expect(fetchProviders).toHaveBeenCalledTimes(4)
      fireEvent.click(screen.getByRole('button'))
      fireEvent.click(screen.getByRole('button'))
      expect(fetchProviders).toHaveBeenCalledTimes(5)
      await failRequest()
      expect(useUIStore.getState().pendingSettingsTab).toBeNull()
      await act(async () => { vi.advanceTimersByTime(10_000) })
      expect(fetchProviders).toHaveBeenCalledTimes(5)
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses controlled model selection without mutating settings directly', async () => {
    const onChange = vi.fn()
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
    })

    render(<ModelSelector value="alpha" onChange={onChange} />)

    await clickByRole(/alpha/i)
    await clickByRole(/Beta/, 'option')

    expect(onChange).toHaveBeenCalledWith('beta')
  })

  it('uses caller-supplied models in the reusable field appearance', async () => {
    const onChange = vi.fn()
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
    })
    const agentModels: ModelInfo[] = [
      { id: 'inherit', name: 'Inherit from parent', description: 'Use the parent model', context: '' },
      { id: 'provider-model', name: 'Provider Model', description: 'Configured model', context: '200k' },
    ]

    render(
      <ModelSelector
        value="inherit"
        onChange={onChange}
        models={agentModels}
        ariaLabel="Model"
        appearance="field"
      />,
    )

    const trigger = screen.getByRole('button', { name: 'Model' })
    expect(trigger.parentElement).toHaveClass(
      'h-10', 'rounded-[var(--radius-md)]', 'border', 'border-[var(--color-outline)]',
      'shadow-[var(--shadow-control-lift)]', 'hover:border-[var(--color-border-strong)]',
    )
    fireEvent.click(trigger)
    const dropdown = screen.getByTestId('model-selector-dropdown')
    expect(within(dropdown).queryByRole('option', { name: /Alpha/ })).not.toBeInTheDocument()
    expect(within(dropdown).getByRole('option', { name: /Inherit from parent/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(within(dropdown).getByRole('option', { name: /Provider Model/ }))

    expect(onChange).toHaveBeenCalledExactlyOnceWith('provider-model')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(useSettingsStore.getState().currentModel).toEqual(MODELS[0])
  })

  it('routes uncontrolled model changes through settings actions', async () => {
    const setModel = vi.fn(async () => {})
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
      effortLevel: 'max',
      setModel,
    })

    render(<ModelSelector />)

    await clickByRole(/alpha/i)
    await clickByRole(/Beta/, 'option')
    expect(setModel).toHaveBeenCalledWith('beta')
  })

  it('pins the revision shown in the model picker for a main Key default', async () => {
    const account = {
      ...siHubProvider('main-paid', 'subject', 'binding'), apiKey: 'fixture', editRevision: 'b'.repeat(64),
      credentialSource: { kind: 'echoflow-token' as const, endpoint: 'main' as const, accountId: 'u', tokenId: 't' },
    }
    const setModel = vi.fn(async () => {})
    useProviderStore.setState({ activeId: account.id, providers: [account], hasLoadedProviders: true })
    useSettingsStore.setState({
      locale: 'en', availableModels: MODELS, currentModel: MODELS[0], setModel, modelCatalogProviderId: account.id,
    })
    render(<ModelSelector />)
    await clickByRole(/alpha/i)
    await clickByRole(/Beta/, 'option')
    expect(setModel).toHaveBeenCalledExactlyOnceWith('beta', account.id, undefined, account.editRevision)
  })

  it('pins the rendered local SiHub grant when setting the default model', async () => {
    const account = siHubProvider('dedicated', 'subject', 'binding')
    if (account.credentialSource?.kind !== 'echoflowsihub-app-oauth') throw new Error('Expected OAuth fixture')
    account.credentialSource.grantId = 'grant-at-open'
    vi.spyOn(echoflowApi, 'echoflowsihubStatus').mockResolvedValue({
      loggedIn: true, subject: 'subject', bindingId: 'binding', grantId: 'grant-at-open', expiresAt: Date.now() + 60_000,
    })
    const setModel = vi.fn(async () => {})
    useProviderStore.setState({ activeId: account.id, providers: [account], hasLoadedProviders: true })
    useSettingsStore.setState({
      locale: 'en', availableModels: MODELS, currentModel: MODELS[0], setModel,
      modelCatalogProviderId: account.id, modelCatalogGrantId: 'grant-at-open',
    })
    render(<ModelSelector />)
    await clickByRole(/alpha/i)
    await clickByRole(/Beta/, 'option')
    expect(setModel).toHaveBeenCalledExactlyOnceWith('beta', account.id, 'grant-at-open')
  })

  it('filters models by name or description and shows a clearable empty state', async () => {
    const onChange = vi.fn()
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
    })

    render(<ModelSelector value="alpha" onChange={onChange} />)

    await clickByRole(/alpha/i)
    const dropdown = screen.getByTestId('model-selector-dropdown')
    const search = within(dropdown).getByRole('combobox', { name: 'Search models' })

    expect(search).toHaveFocus()
    // The header lives outside the scroll region: a sticky header inside
    // `overflow-y-auto` lets scrolled items paint through it on the desktop
    // shell, so the contract is a hard clip below the header instead.
    expect(search.closest('.overflow-y-auto')).toBeNull()
    expect(dropdown).toHaveClass('overflow-hidden')

    fireEvent.change(search, { target: { value: 'careful' } })
    expect(within(dropdown).queryByRole('option', { name: /Alpha/ })).not.toBeInTheDocument()
    expect(within(dropdown).getByRole('option', { name: /Beta/ })).toBeInTheDocument()

    fireEvent.change(search, { target: { value: 'missing' } })
    expect(within(dropdown).getByRole('status')).toHaveTextContent('No matching models')

    fireEvent.click(within(dropdown).getByRole('button', { name: 'Clear model search' }))
    expect(within(dropdown).getByRole('option', { name: /Alpha/ })).toBeInTheDocument()
    expect(within(dropdown).getByRole('option', { name: /Beta/ })).toBeInTheDocument()
  })

  it('keeps the H5 search field in the fixed sheet header with a 44px touch target', async () => {
    Object.assign(runtimeMocks, { isMobileViewport: true, isDesktopRuntime: false })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
    })

    render(<ModelSelector value="alpha" onChange={vi.fn()} />)

    await clickByRole(/alpha/i)
    const sheet = screen.getByTestId('model-selector-dropdown')
    const search = within(sheet).getByRole('combobox', { name: 'Search models' })
    const scrollRegion = sheet.children[1]

    expect(search).toHaveClass('h-11')
    expect(sheet.children[0]?.contains(search)).toBe(true)
    expect(scrollRegion?.contains(search)).toBe(false)
    search.focus()
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(search).toHaveAttribute('aria-activedescendant', screen.getAllByRole('option')[0]!.id)
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  describe('runtime picker ownership', () => {
    const choices = [{ providerId: 'provider', providerName: 'Fixture', isDefault: true, models: MODELS }]
    const selection = { providerId: 'provider', modelId: 'alpha', effortLevel: 'high' as const }
    const props = { runtimeKey: 'first', runtimeChoices: choices }

    beforeEach(() => {
      useSettingsStore.setState({ locale: 'en' })
      useSessionRuntimeStore.setState({ selections: { first: selection, second: selection } })
      useChatStore.setState({ setSessionRuntime: vi.fn() })
    })

    it.each([
      { change: 'session', next: { runtimeKey: 'second' }, mobile: false },
      { change: 'session on touch', next: { runtimeKey: 'second' }, mobile: true },
      { change: 'provider lock', next: { lockedProviderId: 'provider' }, mobile: false },
      { change: 'disabled composer', next: { disabled: true }, mobile: false },
    ])('retires the search and highlighted model on a change of $change', async ({ next, mobile }) => {
      runtimeMocks.isMobileViewport = mobile
      const restoreFocus = vi.fn()
      const { rerender } = render(<ModelSelector {...props} onModelSelected={restoreFocus} />)
      await clickByRole(/Alpha/)
      const input = screen.getByRole('combobox')
      fireEvent.change(input, { target: { value: 'beta' } })
      fireEvent.keyDown(input, { key: 'ArrowDown' })
      expect(input).toHaveAttribute('aria-activedescendant')
      const option = screen.getByRole('option', { name: /Beta/ })

      rerender(<ModelSelector {...props} {...next} onModelSelected={restoreFocus} />)
      fireEvent.keyDown(input, { key: 'Enter' })
      fireEvent.click(option)
      expect(useChatStore.getState().setSessionRuntime).not.toHaveBeenCalled()
      expect(useSessionRuntimeStore.getState().selections).toEqual({ first: selection, second: selection })
      expect(restoreFocus).not.toHaveBeenCalled()
      expect(screen.queryByTestId('model-selector-dropdown')).toBeNull()
      rerender(<ModelSelector {...props} />)
      await clickByRole(/Alpha/)
      expect(screen.getByRole('combobox')).toHaveValue('')
      expect(screen.getByRole('combobox')).not.toHaveAttribute('aria-activedescendant')
    })

    it.each(['second', null])('rejects Enter when the active tab changes to %s before the composer rerenders', async nextTab => {
      useTabStore.setState({ activeTabId: 'first' })
      render(<ModelSelector {...props} />)
      await clickByRole(/Alpha/)
      const input = screen.getByRole('combobox')
      fireEvent.keyDown(input, { key: 'End' })
      act(() => {
        useTabStore.getState().setActiveTab(nextTab)
        fireEvent.keyDown(input, { key: 'Enter' })
      })
      expect(useChatStore.getState().setSessionRuntime).not.toHaveBeenCalled()
      expect(useSessionRuntimeStore.getState().selections).toEqual({ first: selection, second: selection })
      expect(screen.queryByRole('listbox')).toBeNull()
    })

    it('retires the search and rejects old model clicks when a new host reuses the same ids', async () => {
      const onModelSelected = vi.fn()
      render(<ModelSelector {...props} onModelSelected={onModelSelected} />)
      await clickByRole(/Alpha/)
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'beta' } })
      const stale = screen.getByRole('option', { name: /Beta/ })
      act(() => {
        endConnection()
        fireEvent.click(stale)
      })
      expect(useChatStore.getState().setSessionRuntime).not.toHaveBeenCalled()
      expect(useSessionRuntimeStore.getState().selections.first).toEqual(selection)
      expect(onModelSelected).not.toHaveBeenCalled()
      expect(screen.queryByRole('listbox')).toBeNull()
      await clickByRole(/Alpha/)
      expect(screen.getByRole('combobox')).toHaveValue('')
      await clickByRole(/Beta/, 'option')
      expect(useChatStore.getState().setSessionRuntime).toHaveBeenCalledExactlyOnceWith(
        'first', expect.objectContaining({ modelId: 'beta' }),
      )
    })

    it('retires the effort popover instead of applying its next step to the new session', async () => {
      const { rerender } = render(<ModelSelector {...props} />)
      await clickByRole('Effort: High')
      const slider = screen.getByRole('slider')
      rerender(<ModelSelector {...props} runtimeKey="second" />)
      fireEvent.keyDown(slider, { key: 'ArrowLeft' })
      expect(useChatStore.getState().setSessionRuntime).not.toHaveBeenCalled()
      expect(useSessionRuntimeStore.getState().selections).toEqual({ first: selection, second: selection })
      await waitFor(() => expect(screen.queryByTestId('reasoning-effort-popover')).toBeNull())
    })
  })

  it('selects provider-scoped runtime models and mirrors session selections', async () => {
    const setSessionRuntime = vi.fn()
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
      activeProviderName: 'Provider A',
      effortLevel: 'high',
    })
    useProviderStore.setState({
      providers: [{
        id: 'provider-a',
        presetId: 'custom',
        name: 'Provider A',
        apiKey: '***',
        baseUrl: 'https://api.example.com',
        apiFormat: 'anthropic',
        models: {
          main: 'provider-main',
          haiku: 'provider-fast',
          sonnet: 'provider-main',
          opus: '',
        },
      }],
      activeId: 'provider-a',
      hasLoadedProviders: true,
      isLoading: true,
    })
    useChatStore.setState({
      setSessionRuntime,
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    render(<ModelSelector runtimeKey="session-1" />)

    await clickByRole(/provider-main/i)
    const dropdown = screen.getByTestId('model-selector-dropdown')
    const search = within(dropdown).getByRole('combobox', { name: 'Search models' })
    fireEvent.change(search, { target: { value: 'provider a' } })
    expect(within(dropdown).getByRole('option', { name: /provider-main/ })).toBeInTheDocument()
    expect(within(dropdown).getByRole('option', { name: /provider-fast/ })).toBeInTheDocument()

    fireEvent.change(search, {
      target: { value: 'fast' },
    })
    expect(within(dropdown).queryByRole('option', { name: /provider-main/ })).not.toBeInTheDocument()
    await act(async () => {
      fireEvent.click(within(dropdown).getByRole('option', { name: /provider-fast/ }))
      await Promise.resolve()
    })

    expect(useSessionRuntimeStore.getState().selections['session-1']).toEqual({
      providerId: 'provider-a',
      modelId: 'provider-fast',
      effortLevel: 'high',
    })
    expect(setSessionRuntime).toHaveBeenCalledWith('session-1', {
      providerId: 'provider-a',
      modelId: 'provider-fast',
      effortLevel: 'high',
    })
  })

  it('defaults blank runtime selections to the model selected in settings', async () => {
    useSettingsStore.setState({
      locale: 'en',
      availableModels: [
        { id: 'deepseek-v4-flash', name: 'deepseek-v4-flash', description: 'Main Model · Haiku Model', context: '' },
        { id: 'deepseek-v4-pro', name: 'deepseek-v4-pro', description: 'Sonnet Model · Opus Model', context: '' },
      ],
      currentModel: { id: 'deepseek-v4-pro', name: 'deepseek-v4-pro', description: 'Sonnet Model · Opus Model', context: '' },
      activeProviderName: 'Custom-DeepSeek-OpenAI',
    })
    useProviderStore.setState({
      providers: [{
        id: 'deepseek-provider',
        presetId: 'custom',
        name: 'Custom-DeepSeek-OpenAI',
        apiKey: '***',
        baseUrl: 'https://api.deepseek.com',
        apiFormat: 'openai_chat',
        models: {
          main: 'deepseek-v4-flash',
          haiku: 'deepseek-v4-flash',
          sonnet: 'deepseek-v4-pro',
          opus: 'deepseek-v4-pro',
        },
      }],
      activeId: 'deepseek-provider',
      hasLoadedProviders: true,
      isLoading: true,
    })

    render(<ModelSelector runtimeKey="blank-session" />)

    const trigger = screen.getByRole('button', { name: /deepseek-v4-pro/i })
    await act(async () => {
      fireEvent.click(trigger)
      await Promise.resolve()
    })

    const configuredOption = screen
      .getAllByRole('option', { name: /deepseek-v4-pro/i })
      .find((button) => button.textContent?.includes('Sonnet Model'))
    expect(configuredOption).toBeDefined()
    // 「素」 menu selection: the hover fill at rest plus the terracotta check.
    expect(configuredOption).toHaveAttribute('aria-current', 'true')
    expect(configuredOption?.className).toContain('bg-[var(--color-surface-hover)]')
    expect(configuredOption?.querySelector('svg.lucide-check')).toHaveClass('text-[var(--color-brand)]')
  })

  it('closes the focus ring on both halves of the segmented control', () => {
    useHahaOAuthStore.setState({
      status: { loggedIn: true, expiresAt: null, scopes: [], subscriptionType: 'pro' },
      fetchStatus: async () => {},
    })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
      activeProviderName: 'Provider A',
      effortLevel: 'max',
    })
    useProviderStore.setState({ hasLoadedProviders: true, isLoading: false })
    useSessionRuntimeStore.getState().setSelection('session-ring', {
      providerId: null,
      modelId: 'alpha',
      effortLevel: 'max',
    })

    const { container } = render(<ModelSelector runtimeKey="session-ring" />)
    const [modelHalf, effortHalf] = [...container.querySelectorAll('button')]

    // The ring traces `border-radius`. Each half is rounded on one side only,
    // so without this the focused half drew a box that was round down one edge
    // and square down the other.
    expect(modelHalf).toHaveClass('rounded-l-[var(--radius-sm)]', 'focus-visible:rounded-[var(--radius-sm)]')
    expect(effortHalf).toHaveClass('rounded-r-[var(--radius-sm)]', 'focus-visible:rounded-[var(--radius-sm)]')
  })

  // On the phone composer this control sits between two 44px buttons and opens
  // a bottom sheet. `compact` cannot drive the height: the desktop composer
  // also sets it, and there it narrows for the right panel, not for touch.
  it.each([
    ['browser H5', { isMobileViewport: true, isDesktopRuntime: false }, true],
    ['desktop compact composer', { isMobileViewport: false, isDesktopRuntime: false }, false],
    ['narrow Electron window', { isMobileViewport: true, isDesktopRuntime: true }, false],
  ])('stretches both halves to the 44px touch target only on %s', (_name, runtime, expected) => {
    Object.assign(runtimeMocks, runtime)
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
      activeProviderName: 'Provider A',
      effortLevel: 'max',
    })
    useProviderStore.setState({ hasLoadedProviders: true, isLoading: false })
    useSessionRuntimeStore.getState().setSelection('session-touch', {
      providerId: null,
      modelId: 'alpha',
      effortLevel: 'max',
    })

    const { container } = render(<ModelSelector runtimeKey="session-touch" compact />)
    const segmented = container.querySelector('[data-testid="model-selector-shell"] > div')

    expect(segmented).toHaveClass('items-stretch')
    expect(segmented?.classList.contains('min-h-11')).toBe(expected)
  })

  it('keeps every CLI effort stop scoped to the selected session', async () => {
    const setSessionRuntime = vi.fn()
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
      activeProviderName: 'Kimi',
      effortLevel: 'max',
    })
    useProviderStore.setState({
      providers: [{
        id: 'kimi-provider',
        presetId: 'kimi',
        name: 'Kimi',
        apiKey: '***',
        baseUrl: 'https://api.kimi.com/coding/',
        apiFormat: 'anthropic',
        models: {
          main: 'k3',
          haiku: 'k3',
          sonnet: 'k3',
          opus: 'k3',
        },
      }],
      activeId: 'kimi-provider',
      hasLoadedProviders: true,
      isLoading: true,
    })
    useSessionRuntimeStore.getState().setSelection('session-1', {
      providerId: 'kimi-provider',
      modelId: 'k3',
      effortLevel: 'max',
    })
    useSessionRuntimeStore.getState().setSelection('session-2', {
      providerId: 'kimi-provider',
      modelId: 'k3',
      effortLevel: 'max',
    })
    useChatStore.setState({
      setSessionRuntime,
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    render(<ModelSelector runtimeKey="session-1" />)

    await clickByRole('Effort: Max')
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Effort' }), { key: 'ArrowLeft' })

    expect(useSessionRuntimeStore.getState().selections['session-1']).toEqual({
      providerId: 'kimi-provider',
      modelId: 'k3',
      effortLevel: 'xhigh',
    })
    expect(useSessionRuntimeStore.getState().selections['session-2']).toEqual({
      providerId: 'kimi-provider',
      modelId: 'k3',
      effortLevel: 'max',
    })
    expect(setSessionRuntime).toHaveBeenCalledWith('session-1', {
      providerId: 'kimi-provider',
      modelId: 'k3',
      effortLevel: 'xhigh',
    })
    expect(useSettingsStore.getState().effortLevel).toBe('max')
  })

  it('keeps effort selectable for unlisted Claude models from compatible providers', async () => {
    const setSessionRuntime = vi.fn()
    useSettingsStore.setState({
      locale: 'en',
      availableModels: [],
      currentModel: null,
      activeProviderName: 'XuanShu API',
      effortLevel: 'high',
    })
    useProviderStore.setState({
      providers: [{
        id: 'xuanshuapi-provider',
        presetId: 'xuanshuapi',
        name: 'XuanShu API',
        apiKey: '***',
        baseUrl: 'https://www.xuanshuapi.com',
        apiFormat: 'anthropic',
        models: {
          main: 'claude-opus-5',
          haiku: 'claude-haiku-4-5',
          sonnet: 'claude-sonnet-5',
          opus: 'claude-opus-5',
        },
      }],
      activeId: 'xuanshuapi-provider',
      hasLoadedProviders: true,
      isLoading: false,
    })
    useSessionRuntimeStore.getState().setSelection('session-claude-future', {
      providerId: 'xuanshuapi-provider',
      modelId: 'claude-opus-5',
      effortLevel: 'high',
    })
    useChatStore.setState({
      setSessionRuntime,
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    render(<ModelSelector runtimeKey="session-claude-future" />)

    expect(screen.getByRole('button', { name: 'Effort: High' })).toBeInTheDocument()
    await clickByRole('Effort: High')
    expect(screen.getAllByTestId('reasoning-effort-stop')).toHaveLength(5)
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Effort' }), { key: 'ArrowRight' })

    const expectedSelection = {
      providerId: 'xuanshuapi-provider',
      modelId: 'claude-opus-5',
      effortLevel: 'xhigh',
    }
    expect(useSessionRuntimeStore.getState().selections['session-claude-future']).toEqual(
      expectedSelection,
    )
    expect(setSessionRuntime).toHaveBeenCalledWith('session-claude-future', expectedSelection)

    await clickByRole('claude-opus-5, XuanShu API')
    await clickByRole(/claude-sonnet-5/i, 'option')

    expect(screen.getByRole('button', { name: 'Effort: X-High' })).toBeInTheDocument()
    expect(useSessionRuntimeStore.getState().selections['session-claude-future']).toEqual({
      providerId: 'xuanshuapi-provider',
      modelId: 'claude-sonnet-5',
      effortLevel: 'xhigh',
    })
  })

  it('keeps effort selectable for OpenAI Responses models from compatible providers', async () => {
    useSettingsStore.setState({
      locale: 'en',
      availableModels: [],
      currentModel: null,
      activeProviderName: 'Sub2API-ChatGPT',
      effortLevel: 'high',
    })
    useProviderStore.setState({
      providers: [{
        id: 'sub2api-provider',
        presetId: 'custom',
        name: 'Sub2API-ChatGPT',
        apiKey: '***',
        baseUrl: 'https://api.example.com/v1',
        apiFormat: 'openai_responses',
        models: {
          main: 'gpt-5.6-sol',
          haiku: 'gpt-5.6-luna',
          sonnet: 'gpt-5.6-terra',
          opus: 'gpt-5.6-sol',
        },
      }],
      activeId: 'sub2api-provider',
      hasLoadedProviders: true,
      isLoading: false,
    })
    useSessionRuntimeStore.getState().setSelection('session-openai-compatible', {
      providerId: 'sub2api-provider',
      modelId: 'gpt-5.6-sol',
      effortLevel: 'high',
    })

    render(<ModelSelector runtimeKey="session-openai-compatible" />)

    expect(screen.getByRole('button', { name: 'Effort: High' })).toBeInTheDocument()
    await clickByRole('Effort: High')
    expect(screen.getAllByTestId('reasoning-effort-stop')).toHaveLength(5)
  })

  it('keeps effort editable for a GPT relay even when beta headers are disabled', async () => {
    useSettingsStore.setState({
      locale: 'en',
      availableModels: [],
      currentModel: null,
      activeProviderName: 'Direct GPT Gateway',
      effortLevel: 'high',
    })
    useProviderStore.setState({
      providers: [{
        id: 'direct-gpt-provider',
        presetId: 'custom',
        name: 'Direct GPT Gateway',
        apiKey: '***',
        baseUrl: 'https://api.example.com',
        apiFormat: 'anthropic',
        disableExperimentalBetas: true,
        models: {
          main: 'gpt-5.6-sol',
          haiku: 'gpt-5.6-sol',
          sonnet: 'gpt-5.6-sol',
          opus: 'gpt-5.6-sol',
        },
      }],
      activeId: 'direct-gpt-provider',
      hasLoadedProviders: true,
      isLoading: false,
    })
    useSessionRuntimeStore.getState().setSelection('session-direct-disabled-effort', {
      providerId: 'direct-gpt-provider',
      modelId: 'gpt-5.6-sol',
      effortLevel: 'xhigh',
    })

    render(<ModelSelector runtimeKey="session-direct-disabled-effort" />)

    expect(screen.getByRole('button', { name: 'gpt-5.6-sol, Direct GPT Gateway' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Effort: X-High' })).toBeInTheDocument()
    await clickByRole('Effort: X-High')
    expect(screen.getAllByTestId('reasoning-effort-stop')).toHaveLength(5)
  })

  it('does not offer an effort control that a non-GPT direct provider has explicitly disabled', () => {
    useSettingsStore.setState({
      locale: 'en',
      availableModels: [],
      currentModel: null,
      activeProviderName: 'Direct Claude Gateway',
      effortLevel: 'high',
    })
    useProviderStore.setState({
      providers: [{
        id: 'direct-claude-provider',
        presetId: 'custom',
        name: 'Direct Claude Gateway',
        apiKey: '***',
        baseUrl: 'https://api.example.com',
        apiFormat: 'anthropic',
        disableExperimentalBetas: true,
        models: {
          main: 'claude-opus-4-8',
          haiku: 'claude-opus-4-8',
          sonnet: 'claude-opus-4-8',
          opus: 'claude-opus-4-8',
        },
      }],
      activeId: 'direct-claude-provider',
      hasLoadedProviders: true,
      isLoading: false,
    })
    useSessionRuntimeStore.getState().setSelection('session-direct-disabled-claude-effort', {
      providerId: 'direct-claude-provider',
      modelId: 'claude-opus-4-8',
      effortLevel: 'high',
    })

    render(<ModelSelector runtimeKey="session-direct-disabled-claude-effort" />)

    expect(screen.getByRole('button', { name: 'claude-opus-4-8, Direct Claude Gateway' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Effort:/ })).not.toBeInTheDocument()
  })

  it('uses the ChatGPT Official catalog when that built-in provider is active', async () => {
    const openAIModels: ModelInfo[] = [
      {
        id: 'gpt-5.3-codex',
        name: 'GPT-5.3 Codex',
        description: 'Best for coding and agentic work',
        context: '',
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      },
      {
        id: 'gpt-5.5',
        name: 'GPT-5.5',
        description: 'Latest general-purpose model',
        context: '',
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      },
    ]
    const setSessionRuntime = vi.fn()
    useHahaOpenAIOAuthStore.setState({
      status: { loggedIn: true, expiresAt: null, email: null, accountId: null },
      fetchStatus: async () => {},
    })
    useSettingsStore.setState({
      locale: 'en',
      effortLevel: 'max',
      availableModels: openAIModels,
      currentModel: openAIModels[0],
      activeProviderName: 'ChatGPT Official',
    })
    useProviderStore.setState({
      providers: [],
      activeId: OPENAI_OFFICIAL_PROVIDER_ID,
      hasLoadedProviders: true,
      isLoading: true,
    })
    useChatStore.setState({
      setSessionRuntime,
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    render(<ModelSelector runtimeKey="session-openai" />)

    await clickByRole(/GPT-5\.3 Codex/i)
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: /GPT-5\.5/ }))
      await Promise.resolve()
    })

    expect(useSessionRuntimeStore.getState().selections['session-openai']).toEqual({
      providerId: OPENAI_OFFICIAL_PROVIDER_ID,
      modelId: 'gpt-5.5',
      effortLevel: 'medium',
    })
    expect(setSessionRuntime).toHaveBeenCalledWith('session-openai', {
      providerId: OPENAI_OFFICIAL_PROVIDER_ID,
      modelId: 'gpt-5.5',
      effortLevel: 'medium',
    })
  })

  it('uses each ChatGPT model reasoning catalog and resets unsupported effort to its default', async () => {
    const openAIModels: ModelInfo[] = [
      {
        id: 'gpt-5.6-sol',
        name: 'GPT-5.6-Sol',
        description: 'Frontier model',
        context: '353400',
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        id: 'gpt-5.5',
        name: 'GPT-5.5',
        description: 'General model',
        context: '258400',
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      },
    ]
    useHahaOpenAIOAuthStore.setState({
      status: { loggedIn: true, expiresAt: null, email: null, accountId: null },
      fetchStatus: async () => {},
    })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: openAIModels,
      currentModel: openAIModels[0],
      activeProviderName: 'ChatGPT Official',
      effortLevel: 'max',
    })
    useProviderStore.setState({
      providers: [],
      activeId: OPENAI_OFFICIAL_PROVIDER_ID,
      hasLoadedProviders: true,
      isLoading: true,
    })
    useSessionRuntimeStore.getState().setSelection('session-openai-effort', {
      providerId: OPENAI_OFFICIAL_PROVIDER_ID,
      modelId: 'gpt-5.6-sol',
      effortLevel: 'max',
    })

    render(<ModelSelector runtimeKey="session-openai-effort" />)

    expect(screen.getByRole('button', { name: 'GPT-5.6-Sol, ChatGPT Official' })).toHaveAttribute(
      'title',
      expect.stringContaining('ChatGPT Official · GPT-5.6-Sol'),
    )
    expect(screen.queryByTestId('model-provider-badge')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Effort: Max' })).toBeInTheDocument()
    await clickByRole('Effort: Max')
    expect(screen.getByRole('slider', { name: 'Effort' })).toHaveAttribute('aria-valuemax', '4')
    expect(screen.getAllByTestId('reasoning-effort-stop')).toHaveLength(5)
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Effort' }), { key: 'Escape' })

    await clickByRole(/GPT-5\.6-Sol/i)
    await clickByRole(/GPT-5\.5/, 'option')

    expect(useSessionRuntimeStore.getState().selections['session-openai-effort']).toEqual({
      providerId: OPENAI_OFFICIAL_PROVIDER_ID,
      modelId: 'gpt-5.5',
      effortLevel: 'medium',
    })

    expect(screen.getByRole('button', { name: 'Effort: Medium' })).toBeInTheDocument()
    await clickByRole('Effort: Medium')
    expect(screen.getByRole('slider', { name: 'Effort' })).toHaveAttribute('aria-valuemax', '3')
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Effort' }), { key: 'End' })
    expect(screen.getByRole('slider', { name: 'Effort' })).toHaveAttribute('aria-valuetext', 'X-High')

    expect(useSessionRuntimeStore.getState().selections['session-openai-effort']).toEqual({
      providerId: OPENAI_OFFICIAL_PROVIDER_ID,
      modelId: 'gpt-5.5',
      effortLevel: 'xhigh',
    })
  })

  it('toggles Fast only for ChatGPT Official OAuth and keeps it across effort and model changes', async () => {
    const setSessionRuntime = vi.fn()
    useHahaOpenAIOAuthStore.setState({
      status: { loggedIn: true, expiresAt: null, email: null, accountId: null },
      fetchStatus: async () => {},
    })
    useSettingsStore.setState({ locale: 'zh', effortLevel: 'high' })
    useProviderStore.setState({ providers: [], activeId: OPENAI_OFFICIAL_PROVIDER_ID, hasLoadedProviders: true })
    useChatStore.setState({ setSessionRuntime } as Partial<ReturnType<typeof useChatStore.getState>>)
    useSessionRuntimeStore.getState().setSelection('fast-session', {
      providerId: OPENAI_OFFICIAL_PROVIDER_ID, modelId: 'gpt-6-sol', effortLevel: 'high',
    })

    render(<ModelSelector runtimeKey="fast-session" />)
    await clickByRole('推理强度: 高')
    const fast = screen.getByRole('switch', { name: 'Fast 模式' })
    expect(fast).not.toBeChecked()
    expect(screen.getByText(/1.5/)).toBeInTheDocument()
    fireEvent.click(fast)
    expect(fast).toBeChecked()
    expect(setSessionRuntime).toHaveBeenLastCalledWith('fast-session', {
      providerId: OPENAI_OFFICIAL_PROVIDER_ID, modelId: 'gpt-6-sol', effortLevel: 'high', openAIFastMode: true,
    })
    fireEvent.keyDown(screen.getByRole('slider', { name: '推理强度' }), { key: 'ArrowLeft' })
    expect(useSessionRuntimeStore.getState().selections['fast-session']).toMatchObject({ effortLevel: 'medium', openAIFastMode: true })
    await clickByRole(/GPT-6-Sol/i)
    await clickByRole(/GPT-6-Luna/i, 'option')
    expect(useSessionRuntimeStore.getState().selections['fast-session']).toMatchObject({ modelId: 'gpt-6-luna', openAIFastMode: true })
    await clickByRole('推理强度: 中 · Fast 模式')
    fireEvent.click(screen.getByRole('switch', { name: 'Fast 模式' }))
    expect(useSessionRuntimeStore.getState().selections['fast-session']).toMatchObject({ openAIFastMode: false })
    expect(setSessionRuntime).toHaveBeenLastCalledWith('fast-session', expect.objectContaining({ openAIFastMode: false }))
  })

  it('keeps Claude Fast independent of Ultracode and restores the selected effort on exit', async () => {
    const setSessionRuntime = vi.fn()
    useSettingsStore.setState({ locale: 'en', effortLevel: 'high' })
    useProviderStore.setState({ providers: [], activeId: null, hasLoadedProviders: true })
    useChatStore.setState({ setSessionRuntime } as Partial<ReturnType<typeof useChatStore.getState>>)
    const selection = { providerId: null, modelId: 'claude-opus-4-8', effortLevel: 'high' as const }
    useSessionRuntimeStore.getState().setSelection('modes', selection)
    render(<ModelSelector runtimeKey="modes" />)
    await clickByRole('Effort: High')
    fireEvent.click(screen.getByRole('switch', { name: 'Claude Fast' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Ultracode' }))
    expect(setSessionRuntime).toHaveBeenLastCalledWith('modes', { ...selection, claudeFastMode: true, ultracode: true })
    expect(screen.getByRole('button', { name: /Effort: Ultracode · Claude Fast/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch', { name: 'Ultracode' }))
    expect(screen.getByRole('button', { name: /Effort: High · Claude Fast/ })).toBeInTheDocument()
    expect(setSessionRuntime).toHaveBeenLastCalledWith('modes', { ...selection, claudeFastMode: true, ultracode: false })
  })

  it('never offers the OAuth Fast switch for Claude Official or API-key providers', async () => {
    useSettingsStore.setState({ locale: 'en', effortLevel: 'high' })
    useProviderStore.setState({ providers: [], activeId: null, hasLoadedProviders: true })
    useSessionRuntimeStore.getState().setSelection('claude-session', {
      providerId: null, modelId: 'claude-opus-4-8', effortLevel: 'high',
    })
    render(<ModelSelector runtimeKey="claude-session" />)
    await clickByRole('Effort: High')
    expect(screen.queryByRole('switch', { name: 'Fast mode' })).not.toBeInTheDocument()
  })

  it('keeps xhigh but drops OAuth Fast when switching from GPT-5.6-Sol to Kimi', async () => {
    const solModel: ModelInfo = {
      id: 'gpt-5.6-sol',
      name: 'GPT-5.6-Sol',
      description: 'Frontier model',
      context: '353400',
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    }
    const setSessionRuntime = vi.fn()
    useHahaOpenAIOAuthStore.setState({
      status: { loggedIn: true, expiresAt: null, email: null, accountId: null },
      fetchStatus: async () => {},
    })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: [solModel],
      currentModel: solModel,
      activeProviderName: 'ChatGPT Official',
      effortLevel: 'max',
    })
    useProviderStore.setState({
      providers: [{
        id: 'kimi-provider',
        presetId: 'kimi',
        name: 'Kimi',
        apiKey: '***',
        baseUrl: 'https://api.kimi.com/coding/',
        apiFormat: 'anthropic',
        models: {
          main: 'k3',
          haiku: 'k3',
          sonnet: 'k3',
          opus: 'k3',
        },
      }],
      activeId: OPENAI_OFFICIAL_PROVIDER_ID,
      hasLoadedProviders: true,
      isLoading: true,
    })
    useSessionRuntimeStore.getState().setSelection('session-kimi-switch', {
      providerId: OPENAI_OFFICIAL_PROVIDER_ID,
      modelId: 'gpt-5.6-sol',
      effortLevel: 'xhigh',
      openAIFastMode: true,
    })
    useChatStore.setState({
      setSessionRuntime,
    } as Partial<ReturnType<typeof useChatStore.getState>>)

    render(<ModelSelector runtimeKey="session-kimi-switch" />)

    await clickByRole(/GPT-5\.6-Sol/i)
    await clickByRole(/^k3/i, 'option')

    const expectedSelection = {
      providerId: 'kimi-provider',
      modelId: 'k3',
      effortLevel: 'xhigh',
    }
    expect(useSessionRuntimeStore.getState().selections['session-kimi-switch']).toEqual(
      expectedSelection,
    )
    expect(setSessionRuntime).toHaveBeenCalledWith('session-kimi-switch', expectedSelection)
    expect(screen.getByRole('button', { name: 'Effort: X-High' })).toBeInTheDocument()
  })

  it('shows only low, high, and max for the GLM 5.3 standard API profile', async () => {
    useSettingsStore.setState({
      locale: 'en',
      effortLevel: 'medium',
    })
    useProviderStore.setState({
      providers: [{
        id: 'zhipu-provider',
        presetId: 'zhipuglm',
        name: 'Zhipu GLM',
        apiKey: '***',
        baseUrl: 'https://open.bigmodel.cn/api/anthropic',
        apiFormat: 'anthropic',
        models: {
          main: 'glm-5.3-flash[1m]',
          haiku: 'glm-5.3-flash[1m]',
          sonnet: 'glm-5.3[1m]',
          opus: 'glm-5.3[1m]',
        },
      }],
      activeId: 'zhipu-provider',
      hasLoadedProviders: true,
      isLoading: false,
    })
    useSessionRuntimeStore.getState().setSelection('session-zhipu-5-3', {
      providerId: 'zhipu-provider',
      modelId: 'glm-5.3-flash[1m]',
      effortLevel: 'medium',
    })

    render(<ModelSelector runtimeKey="session-zhipu-5-3" />)

    expect(screen.getByRole('button', { name: 'Effort: Max' })).toBeInTheDocument()
    await clickByRole('Effort: Max')
    expect(screen.getByRole('slider', { name: 'Effort' })).toHaveAttribute('aria-valuemax', '2')
    expect(screen.getAllByTestId('reasoning-effort-stop')).toHaveLength(3)
  })

  it('selects Grok Official models for a logged-in runtime', async () => {
    const grokModels: ModelInfo[] = [{
      id: 'grok-4.5',
      name: 'Grok 4.5',
      description: 'Grok frontier text model',
      context: '',
      supportedReasoningEfforts: [],
    }]
    useHahaGrokOAuthStore.setState({
      status: { loggedIn: true, expiresAt: null, email: 'grok@example.com' },
      fetchStatus: async () => {},
    })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: grokModels,
      currentModel: grokModels[0],
      activeProviderName: 'Grok Official',
    })
    useProviderStore.setState({
      providers: [],
      activeId: 'grok-official',
      hasLoadedProviders: true,
      isLoading: false,
    })

    render(<ModelSelector runtimeKey="session-grok" />)
    await clickByRole(/Grok 4\.5/i)
    await act(async () => {
      fireEvent.click(screen.getAllByRole('option', { name: /Grok 4\.5/i })[0]!)
      await Promise.resolve()
    })

    expect(useSessionRuntimeStore.getState().selections['session-grok']).toMatchObject({
      providerId: 'grok-official',
      modelId: 'grok-4.5',
    })
    expect(screen.queryByRole('button', { name: /Effort:/i })).not.toBeInTheDocument()
  })

  describe('DeepSeek Account', () => {
    const savedProvider = {
      id: 'provider-a',
      presetId: 'custom',
      name: 'Provider A',
      apiKey: '***',
      baseUrl: 'https://api.example.com',
      apiFormat: 'anthropic' as const,
      models: { main: 'provider-main', haiku: '', sonnet: '', opus: '' },
    }

    function useSavedProviderActive() {
      useSettingsStore.setState({
        locale: 'en',
        availableModels: MODELS,
        currentModel: MODELS[0],
        activeProviderName: 'Provider A',
      })
      useProviderStore.setState({
        providers: [savedProvider],
        activeId: 'provider-a',
        hasLoadedProviders: true,
        isLoading: false,
      })
      useHahaOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: async () => {} })
      useHahaOpenAIOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: async () => {} })
      useHahaGrokOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: async () => {} })
    }

    it('does not offer DeepSeek Account models while signed out', async () => {
      useSavedProviderActive()
      useHahaDeepSeekOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: async () => {} })

      render(<ModelSelector runtimeKey="session-ds-out" />)
      await clickByRole(/provider-main/i)

      const dropdown = screen.getByTestId('model-selector-dropdown')
      expect(dropdown.textContent).toContain('Provider A')
      expect(dropdown.textContent).not.toContain('DeepSeek Account')
      expect(dropdown.textContent).not.toContain('deepseek-v4')
    })

    it('lists the account models once signed in and selects one for the session', async () => {
      useSavedProviderActive()
      useHahaDeepSeekOAuthStore.setState({
        status: { loggedIn: true, name: 'Ada', contact: 'a***@example.com' },
        fetchStatus: async () => {},
      })

      render(<ModelSelector runtimeKey="session-ds-in" />)
      await clickByRole(/provider-main/i)

      const dropdown = screen.getByTestId('model-selector-dropdown')
      expect(dropdown.textContent).toContain('DeepSeek Account')
      // The `[1m]` alias row stands for the listed Flash model instead of
      // repeating it; Pro remains available as an explicit alternative.
      expect(dropdown.textContent).not.toContain('deepseek-v4-flash')
      expect(within(dropdown).getAllByRole('option', { name: /DeepSeek-V4\.1-Flash/ })).toHaveLength(1)
      expect(within(dropdown).getAllByRole('option', { name: /DeepSeek-V4-Pro/ })).toHaveLength(1)
      await act(async () => {
        fireEvent.click(within(dropdown).getByRole('option', { name: /DeepSeek-V4\.1-Flash/ }))
        await Promise.resolve()
      })

      expect(useSessionRuntimeStore.getState().selections['session-ds-in']).toMatchObject({
        providerId: 'deepseek-account',
        modelId: 'deepseek-flash[1m]',
      })
    })

    it('builds the account alias rows from the mapping saved in Settings', async () => {
      useSavedProviderActive()
      useProviderStore.setState({
        deepSeekAccountModels: {
          main: 'deepseek-flash',
          haiku: 'deepseek-flash',
          sonnet: 'deepseek-v4-pro',
          opus: 'deepseek-v4-pro',
        },
      })
      useHahaDeepSeekOAuthStore.setState({
        status: { loggedIn: true, name: null, contact: null },
        fetchStatus: async () => {},
      })

      render(<ModelSelector runtimeKey="session-ds-saved" />)
      await clickByRole(/provider-main/i)

      const dropdown = screen.getByTestId('model-selector-dropdown')
      const flash = within(dropdown).getByRole('option', { name: /DeepSeek-V4\.1-Flash/ })
      expect(flash.textContent).toContain('Main Model · Haiku Model')
      const pro = within(dropdown).getByRole('option', { name: /DeepSeek-V4-Pro/ })
      expect(pro.textContent).toContain('Sonnet Model · Opus Model')
      // The default mapping's `[1m]` alias is not what the user saved.
      expect(dropdown.textContent).not.toContain('deepseek-v4-pro[1m]')
      await act(async () => {
        fireEvent.click(pro)
        await Promise.resolve()
      })
      expect(useSessionRuntimeStore.getState().selections['session-ds-saved']).toMatchObject({
        providerId: 'deepseek-account',
        modelId: 'deepseek-v4-pro',
      })
    })

    it('offers the models of the live account listing while the account is the default provider', async () => {
      useHahaOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: async () => {} })
      useHahaOpenAIOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: async () => {} })
      useHahaGrokOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: async () => {} })
      useHahaDeepSeekOAuthStore.setState({ status: { loggedIn: true, name: null, contact: null }, fetchStatus: async () => {} })
      const listed = [
        { id: 'deepseek-v4-pro[1m]', name: 'DeepSeek-V4-Pro', description: 'Main model', context: '1048576' },
        { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', description: 'Haiku model', context: '1048576' },
        { id: 'deepseek-v5-preview', name: 'DeepSeek-V5-Preview', description: '', context: '' },
      ]
      useSettingsStore.setState({
        locale: 'en',
        availableModels: listed,
        currentModel: listed[0],
        activeProviderName: 'DeepSeek Account',
      })
      useProviderStore.setState({
        providers: [],
        activeId: 'deepseek-account',
        hasLoadedProviders: true,
        isLoading: false,
      })

      render(<ModelSelector runtimeKey="session-ds-live" />)
      await clickByRole(/DeepSeek-V4-Pro/i)

      const dropdown = screen.getByTestId('model-selector-dropdown')
      await act(async () => {
        fireEvent.click(within(dropdown).getByRole('option', { name: /DeepSeek-V5-Preview/ }))
        await Promise.resolve()
      })
      expect(useSessionRuntimeStore.getState().selections['session-ds-live']).toMatchObject({
        providerId: 'deepseek-account',
        modelId: 'deepseek-v5-preview',
      })
    })

    it.each([
      ['deepseek-v4-pro[1m]', 'DeepSeek-V4-Pro'],
      ['deepseek-flash', 'DeepSeek-V4.1-Flash'],
    ])('keeps restored DeepSeek selection %s and its catalog display name', (modelId, modelName) => {
      useSavedProviderActive()
      useHahaDeepSeekOAuthStore.setState({ status: null, fetchStatus: async () => {} })
      useSessionRuntimeStore.getState().setSelection('session-ds-restored', {
        providerId: 'deepseek-account',
        modelId,
      })

      render(<ModelSelector runtimeKey="session-ds-restored" />)

      expect(screen.getByRole('button', { name: `${modelName}, DeepSeek Account` })).toBeInTheDocument()
      expect(useSessionRuntimeStore.getState().selections['session-ds-restored']).toMatchObject({
        providerId: 'deepseek-account',
        modelId,
      })
    })

    it('fetches the DeepSeek sign-in status when the selector opens', async () => {
      useSavedProviderActive()
      const fetchStatus = vi.fn(async () => {})
      useHahaDeepSeekOAuthStore.setState({ status: null, fetchStatus })

      render(<ModelSelector runtimeKey="session-ds-lazy" />)
      expect(fetchStatus).not.toHaveBeenCalled()
      await clickByRole(/provider-main/i)

      expect(fetchStatus).toHaveBeenCalledTimes(1)
    })

    it('opens the selector instead of routing to settings when DeepSeek is the only login', async () => {
      useSettingsStore.setState({ locale: 'en', currentModel: undefined, activeProviderName: null })
      useProviderStore.setState({ providers: [], activeId: null, hasLoadedProviders: true, isLoading: false })
      useHahaOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: async () => {} })
      useHahaOpenAIOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: async () => {} })
      useHahaGrokOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: async () => {} })
      useHahaDeepSeekOAuthStore.setState({
        status: { loggedIn: true, name: null, contact: null },
        fetchStatus: async () => {},
      })

      render(<ModelSelector runtimeKey="session-ds-only" />)
      await act(async () => {
        fireEvent.click(screen.getByRole('button'))
        await Promise.resolve()
      })

      expect(useUIStore.getState().pendingSettingsTab).not.toBe('providers')
      expect(screen.getByTestId('model-selector-dropdown').textContent).toContain('DeepSeek Account')
    })

    it('opens the selector after the status fetch finds a DeepSeek login nobody had checked yet', async () => {
      useSettingsStore.setState({ locale: 'en', currentModel: undefined, activeProviderName: null })
      useProviderStore.setState({ providers: [], activeId: null, hasLoadedProviders: true, isLoading: false })
      useHahaOAuthStore.setState({ status: null, fetchStatus: async () => {
        useHahaOAuthStore.setState({ status: { loggedIn: false } })
      } })
      useHahaOpenAIOAuthStore.setState({ status: null, fetchStatus: async () => {
        useHahaOpenAIOAuthStore.setState({ status: { loggedIn: false } })
      } })
      useHahaGrokOAuthStore.setState({ status: null, fetchStatus: async () => {
        useHahaGrokOAuthStore.setState({ status: { loggedIn: false } })
      } })
      useHahaDeepSeekOAuthStore.setState({ status: null, fetchStatus: async () => {
        useHahaDeepSeekOAuthStore.setState({ status: { loggedIn: true, name: null, contact: null } })
      } })

      render(<ModelSelector runtimeKey="session-ds-late" />)
      await act(async () => {
        fireEvent.click(screen.getByRole('button'))
        await Promise.resolve()
      })

      await waitFor(() => {
        expect(screen.getByTestId('model-selector-dropdown').textContent).toContain('DeepSeek Account')
      })
      expect(useUIStore.getState().pendingSettingsTab).not.toBe('providers')
    })
  })

  it('replaces a stale Grok runtime model with the current official default', async () => {
    const grokModels: ModelInfo[] = [{
      id: 'grok-4.7',
      name: 'Grok 4.7',
      description: "SpaceXAI's latest frontier model",
      context: '500000',
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: ['xhigh', 'high', 'medium', 'low'],
    }]
    useHahaGrokOAuthStore.setState({
      status: { loggedIn: true, expiresAt: null, email: 'grok@example.com' },
      fetchStatus: async () => {},
    })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: grokModels,
      currentModel: grokModels[0],
      activeProviderName: 'Grok Official',
      effortLevel: 'max',
    })
    useProviderStore.setState({
      providers: [],
      activeId: 'grok-official',
      hasLoadedProviders: true,
      isLoading: false,
    })
    useSessionRuntimeStore.getState().setSelection('session-stale-grok', {
      providerId: 'grok-official',
      modelId: 'grok-build',
      effortLevel: 'max',
    })
    render(<ModelSelector runtimeKey="session-stale-grok" />)

    expect(screen.queryByText('grok-build')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Grok 4.7, Grok Official' })).toBeInTheDocument()
    await waitFor(() => {
      expect(useSessionRuntimeStore.getState().selections['session-stale-grok']).toEqual({
        providerId: 'grok-official',
        modelId: 'grok-4.7',
        effortLevel: 'high',
      })
    })
  })

  it('keeps temporary side chat model choices within its inherited provider', async () => {
    useTabStore.setState({ activeTabId: 'parent' })
    const setSessionRuntime = vi.fn()
    useChatStore.setState({ setSessionRuntime })
    useProviderStore.setState({ providers: ['a', 'b'].map(id => ({ id, presetId: 'custom', name: `Provider ${id}`, apiKey: 'fixture', baseUrl: 'https://fixture.invalid', apiFormat: 'anthropic' as const, models: { main: `model-${id}`, sonnet: `alternate-${id}`, haiku: '', opus: '' } })), activeId: 'a', hasLoadedProviders: true })
    useSessionRuntimeStore.getState().setSelection('side-model', { providerId: 'a', modelId: 'model-a', effortLevel: 'high' })
    render(<ModelSelector runtimeKey="side-model" lockedProviderId="a" />)
    await clickByRole(/model-a/i)
    const dropdown = screen.getByTestId('model-selector-dropdown')
    expect(dropdown.textContent).toContain('alternate-a')
    expect(dropdown.textContent).not.toContain('Provider b')
    expect(dropdown.textContent).not.toContain('Claude Official')
    await clickByRole(/alternate-a/i, 'option')
    expect(setSessionRuntime).toHaveBeenCalledWith('side-model', expect.objectContaining({ modelId: 'alternate-a' }))
    expect(useSessionRuntimeStore.getState().selections['side-model']?.effortLevel).toBe('high')
    const effort = screen.queryByRole('button', { name: /effort:/i })
    if (effort) expect(effort).toBeDisabled()
  })

  it('hides official provider sections when OAuth is not logged in', async () => {
    useHahaOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: async () => {} })
    useHahaOpenAIOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: async () => {} })
    useHahaGrokOAuthStore.setState({ status: { loggedIn: false }, fetchStatus: async () => {} })
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
      activeProviderName: 'Provider A',
    })
    useProviderStore.setState({
      providers: [{
        id: 'provider-a',
        presetId: 'custom',
        name: 'Provider A',
        apiKey: '***',
        baseUrl: 'https://api.example.com',
        apiFormat: 'anthropic',
        models: {
          main: 'provider-main',
          haiku: '',
          sonnet: '',
          opus: '',
        },
      }],
      activeId: 'provider-a',
      hasLoadedProviders: true,
      isLoading: true,
    })

    render(<ModelSelector runtimeKey="session-hide" />)

    await clickByRole(/provider-main/i)

    const dropdown = screen.getByTestId('model-selector-dropdown')
    expect(dropdown.textContent).not.toContain('Claude Official')
    expect(dropdown.textContent).not.toContain('ChatGPT Official')
    expect(dropdown.textContent).toContain('Provider A')
  })

  it('fits a narrow desktop window when neither side has the preferred height', async () => {
    useSettingsStore.setState({ locale: 'en', availableModels: MODELS, currentModel: MODELS[0] })
    vi.stubGlobal('innerWidth', 320)
    vi.stubGlobal('innerHeight', 270)
    try {
      render(<ModelSelector value="alpha" onChange={vi.fn()} />)
      const trigger = screen.getByRole('button', { name: /alpha/i })
      vi.spyOn(trigger.parentElement!, 'getBoundingClientRect').mockReturnValue(new DOMRect(220, 145, 90, 30))
      await clickByRole(/alpha/i)
      expect(screen.getByTestId('model-selector-dropdown')).toHaveStyle({
        left: '16px', width: '288px', bottom: '133px', maxHeight: '121px',
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('repositions on resize and restores the model trigger only for keyboard dismissal or selection', async () => {
    useSettingsStore.setState({ locale: 'en', availableModels: MODELS, currentModel: MODELS[0] })
    const onChange = vi.fn()
    render(<><ModelSelector value="alpha" onChange={onChange} /><button>Outside</button></>)
    const trigger = screen.getByRole('button', { name: /alpha/i })
    const anchor = vi.spyOn(trigger.parentElement!, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, window.innerHeight - 50, 200, 30))
    await clickByRole(/alpha/i)
    const dropdown = screen.getByTestId('model-selector-dropdown')
    expect(dropdown).toHaveStyle({ bottom: '58px', left: '16px' })
    anchor.mockReturnValue(new DOMRect(200, 50, 200, 30))
    fireEvent.resize(window)
    expect(dropdown).toHaveStyle({ top: '88px', left: '40px' })
    expect(dropdown.style.bottom).toBe('')
    const search = screen.getByRole('combobox')
    expect(search).toHaveFocus()
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    await clickByRole(/alpha/i)
    const outside = screen.getByRole('button', { name: 'Outside' })
    outside.focus()
    fireEvent.pointerDown(outside)
    expect(outside).toHaveFocus()
    expect(screen.queryByTestId('model-selector-dropdown')).not.toBeInTheDocument()

    await clickByRole(/alpha/i)
    await clickByRole(/beta/i, 'option')
    expect(onChange).toHaveBeenCalledWith('beta')
    expect(trigger).toHaveFocus()
  })

  it('portals the dropdown outside clipping containers and positions it below the trigger', async () => {
    useSettingsStore.setState({
      locale: 'en',
      availableModels: MODELS,
      currentModel: MODELS[0],
    })

    const { container } = render(
      <div data-testid="scroll-container" className="overflow-hidden">
        <ModelSelector value="alpha" onChange={vi.fn()} />
      </div>,
    )

    const trigger = screen.getByRole('button', { name: /alpha/i })
    Object.defineProperty(trigger.parentElement, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        top: 120,
        right: 520,
        bottom: 150,
        left: 240,
        width: 280,
        height: 30,
        x: 240,
        y: 120,
        toJSON: () => {},
      }),
    })

    await act(async () => {
      fireEvent.click(trigger)
      await Promise.resolve()
    })

    const dropdown = screen.getByTestId('model-selector-dropdown')
    expect(container.contains(dropdown)).toBe(false)
    expect(document.body.contains(dropdown)).toBe(true)
    expect(dropdown.className).toContain('fixed')
    expect(dropdown.style.top).toBe('158px')
    expect(dropdown.style.left).toBe('160px')
    expect(dropdown.style.width).toBe('360px')
  })
})

describe('ModelSelector provider availability', () => {
  const saved = {
    id: 'saved', presetId: 'custom', name: 'Saved', apiFormat: 'anthropic' as const,
    apiKey: '', hasApiKey: true, baseUrl: 'https://fixture.invalid',
    models: { main: 'saved-model', haiku: '', sonnet: '', opus: '' },
  }
  const legacy = {
    ...saved, id: 'legacy', name: 'Legacy', hasApiKey: false, models: { ...saved.models, main: 'legacy-model' },
  }
  const pairedPaths = ['claude-official', 'deepseek-account', 'grok-official', 'openai-official']
    .map(id => '/api/providers/auth-status?providerId=' + id)

  beforeEach(() => {
    // Exercise the real status readers, with only their HTTP boundary stubbed.
    resetOAuthStores()
    runtimeMocks.isMobileViewport = true
    useSettingsStore.setState({ locale: 'en', availableModels: MODELS, currentModel: MODELS[0] })
    useProviderStore.setState({ hasLoadedProviders: true, providers: [], activeId: null })
  })

  function mockPhone(target: 'local' | 'lan' | 'remote') {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = target === 'local' ? '/phone/projects' : undefined
    workspace.remote = target === 'remote'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    return vi.spyOn(api, 'get').mockResolvedValue({ hasAuth: false })
  }

  it('uses the paired LAN host at cold start and keeps each official provider independent of login state', async () => {
    const get = mockPhone('lan').mockImplementation(async path => {
      if (path.endsWith('grok-official')) throw new Error('Unavailable')
      if (path.endsWith('openai-official')) return { hasAuth: 'true' }
      return { hasAuth: path.endsWith('claude-official') || path.endsWith('deepseek-account') }
    })
    const select = vi.fn()
    render(<ModelSelector onRuntimeSelectionChange={select} />)
    await clickByRole('Loading...')

    expect(get.mock.calls.map(([path]) => path).sort()).toEqual(pairedPaths)
    expect(screen.getAllByRole('group').map(group => group.getAttribute('aria-label')))
      .toEqual(['Claude Official', 'DeepSeek Account'])
    await clickByRole(/Alpha/, 'option')
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ providerId: null, modelId: 'alpha' }))
    expect(useHahaOAuthStore.getState().status).toBeNull()
    expect(useHahaDeepSeekOAuthStore.getState().status).toBeNull()
    expect(useUIStore.getState().pendingSettingsTab).toBeNull()
  })

  it('checks the public host once on open alongside saved providers and ignores cached desktop logins', async () => {
    const get = mockPhone('remote').mockImplementation(async path => ({
      hasAuth: path.endsWith('openai-official') || path.endsWith('grok-official'),
    }))
    useHahaOAuthStore.setState({ status: { loggedIn: true, scopes: [], expiresAt: null, subscriptionType: null } })
    useProviderStore.setState({ providers: [saved], activeId: saved.id })
    render(<ModelSelector runtimeKey="paired" />)
    expect(get).not.toHaveBeenCalled()
    await clickByRole(/saved-model/)
    fireEvent.keyDown(document, { key: 'Escape' })
    await clickByRole(/saved-model/)

    expect(get.mock.calls.map(([path]) => path).sort()).toEqual(pairedPaths)
    expect(screen.getAllByRole('group').map(group => group.getAttribute('aria-label')))
      .toEqual(['ChatGPT Official', 'Grok Official', 'Saved'])
    expect(useHahaOAuthStore.getState().status?.loggedIn).toBe(true)
    expect(useHahaOpenAIOAuthStore.getState().status).toBeNull()
    expect(useHahaGrokOAuthStore.getState().status).toBeNull()
  })

  it('opens model configuration when the paired host has no available provider despite a desktop login', async () => {
    const get = mockPhone('lan')
    useHahaGrokOAuthStore.setState({ status: { loggedIn: true, expiresAt: null, email: null } })
    await act(async () => { render(<ModelSelector runtimeKey="empty" />) })
    expect(get.mock.calls.map(([path]) => path).sort()).toEqual(pairedPaths)
    await clickByRole('Model Configuration')
    expect(useUIStore.getState().pendingSettingsTab).toBe('providers')
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it.each(['lan', 'remote'] as const)('uses the authenticated saved catalog on %s without adding stale slots or duplicate effort levels', async target => {
    const account = { ...legacy, hasModelCatalog: true }
    const catalog = '/api/models/catalog?provider=legacy'
    const get = mockPhone(target).mockImplementation(async path => path === catalog
      ? { hasAuth: true, models: [
        { id: 'extra', name: 'Extra', supportedReasoningEfforts: ['xhigh', 'low', 'low', 'invalid'], defaultReasoningEffort: 'xhigh' },
        { id: 'extra', name: 'Duplicate' },
        { id: 'plain', name: 'Plain', supportedReasoningEfforts: [] },
      ] }
      : { hasAuth: false })
    useProviderStore.setState({ providers: [saved, account], activeId: saved.id })
    useSettingsStore.setState({ effortLevel: 'high' })
    render(<ModelSelector runtimeKey="__draft__" />)
    await clickByRole(/saved-model/)
    const group = within(screen.getByRole('group', { name: 'Legacy' }))
    expect(group.getAllByRole('option')).toHaveLength(2)
    expect(group.queryByText('legacy-model')).toBeNull()
    const extra = group.getByRole('option', { name: /Extra/ })
    expect(extra).toHaveAccessibleDescription('Effort: Low / X-High')
    expect(get.mock.calls.map(([path]) => path).sort()).toEqual([catalog, ...pairedPaths].sort())
    fireEvent.click(extra)
    expect(useSessionRuntimeStore.getState().selections.__draft__).toEqual({
      providerId: account.id, modelId: 'extra', effortLevel: 'xhigh',
    })
    expect(screen.getByRole('button', { name: 'Effort: X-High' })).toBeVisible()
    await clickByRole(/Extra/)
    await clickByRole(/Plain/, 'option')
    expect(useSessionRuntimeStore.getState().selections.__draft__).toEqual({ providerId: account.id, modelId: 'plain' })
    expect(screen.queryByRole('button', { name: /Effort:/ })).toBeNull()
    expect(useProviderStore.getState().activeId).toBe(saved.id)
  })

  it.each(['lan', 'remote'] as const)('sends the exact paired model and each effort change through the session store on %s', async target => {
    const account = {
      ...legacy, hasModelCatalog: true, presetId: 'zhipuglm', editRevision: 'paired-r1',
      models: { ...legacy.models, main: 'glm-5.3' },
      model1mSupport: { main: true, haiku: false, sonnet: false, opus: false, fable: false },
    }
    mockPhone(target).mockImplementation(async path => path === '/api/models/catalog?provider=legacy'
      ? { hasAuth: true, models: [
        { id: 'glm-5.3', name: 'Exact', supportedReasoningEfforts: ['low', 'xhigh'] },
        { id: 'plain', name: 'Plain', supportedReasoningEfforts: [] },
      ] }
      : { hasAuth: false })
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    useProviderStore.setState({ providers: [saved, account], activeId: saved.id })
    useSettingsStore.setState({ effortLevel: 'low' })
    render(<ModelSelector runtimeKey="paired" />)
    await clickByRole(/saved-model/)
    await clickByRole(/Exact/, 'option')
    await clickByRole('Effort: Low')
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Effort' }), { key: 'ArrowRight' })

    const exact = { providerId: account.id, modelId: 'glm-5.3', effortLevel: 'xhigh' }
    expect(useSessionRuntimeStore.getState().selections.paired).toEqual(exact)
    await clickByRole(/Exact/)
    await clickByRole(/Plain/, 'option')
    const config = {
      type: 'set_runtime_config', preserveProvider: true, editRevision: 'paired-r1', runtimeRequestId: expect.any(String),
    }
    expect(send.mock.calls).toEqual([
      ['paired', { ...config, ...exact, effortLevel: 'low' }],
      ['paired', { ...config, ...exact }],
      ['paired', { ...config, providerId: account.id, modelId: 'plain' }],
    ])
    expect(new Set(send.mock.calls.map(([, frame]) => frame.type === 'set_runtime_config' && frame.runtimeRequestId)).size).toBe(3)
    expect(useSessionRuntimeStore.getState().selections.paired).toEqual({ providerId: account.id, modelId: 'plain' })
    expect(useSettingsStore.getState().effortLevel).toBe('low')
    expect(useProviderStore.getState().activeId).toBe(saved.id)
  })

  it('ignores a stale account reply and rechecks authorization on reopen without changing the draft', async () => {
    const account = { ...legacy, hasModelCatalog: true }
    let resolve!: (value: unknown) => void
    const pending = new Promise(done => { resolve = done })
    let reads = 0
    mockPhone('remote').mockImplementation(async path => {
      if (path !== '/api/models/catalog?provider=legacy') return { hasAuth: false }
      reads++
      if (reads === 1) return pending
      return { hasAuth: reads === 2, models: [{ id: 'extra', name: 'Current' }] }
    })
    useProviderStore.setState({ providers: [saved, account], activeId: saved.id })
    render(<ModelSelector runtimeKey="__draft__" />)
    await clickByRole(/saved-model/)
    expect(screen.queryByText('legacy-model')).toBeNull()
    await act(async () => { useProviderStore.setState({ providers: [saved, { ...account }] }) })
    await act(async () => resolve({ hasAuth: true, models: [{ id: 'stale', name: 'Stale' }] }))
    expect(screen.queryByText('Stale')).toBeNull()
    await clickByRole(/Current/, 'option')
    await clickByRole(/Current/)
    const group = within(screen.getByRole('group', { name: 'Legacy' }))
    expect(group.getByRole('option')).toHaveAttribute('aria-disabled', 'true')
    expect(group.getByText('Credentials missing')).toBeVisible()
    expect(screen.queryByRole('button', { name: /Effort:/ })).toBeNull()
    expect(useSessionRuntimeStore.getState().selections.__draft__?.modelId).toBe('extra')
  })

  it('checks a legacy LAN account by provider id and never probes desktop-only SiHub or Magpie APIs', async () => {
    const account = siHubProvider('account', 'private-user', 'private-binding')
    const gateway = { ...saved, presetId: 'magpie' }
    const get = mockPhone('lan').mockImplementation(async path => ({ hasAuth: path.endsWith('providerId=account') }))
    useProviderStore.setState({ providers: [gateway, account], activeId: gateway.id })
    const change = vi.fn()
    render(<ModelSelector onRuntimeSelectionChange={change} savedProvidersOnly />)
    await clickByRole(/saved-model/)
    expect(get.mock.calls.map(([path]) => path)).toEqual(['/api/providers/auth-status?providerId=account'])
    await clickByRole(/shared/, 'option')
    expect(change).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'account', modelId: 'shared' }))
    expect(document.body.textContent).not.toContain('private-')
  })

  it('hides effort for a restored, unauthorized account in the public browser while keeping its identity', async () => {
    const original = location.href
    try {
      history.replaceState(null, '', '/remote/')
      const get = vi.spyOn(api, 'get').mockResolvedValue({ hasAuth: false })
      useProviderStore.setState({ providers: [saved], activeId: saved.id })
      const draft = { providerId: OPENAI_OFFICIAL_PROVIDER_ID, modelId: 'unlisted', effortLevel: 'high' as const }
      useSessionRuntimeStore.getState().setSelection('__draft__', draft)
      render(<ModelSelector runtimeKey="__draft__" />)
      await clickByRole(/unlisted/)
      expect(get.mock.calls.map(([path]) => path).sort()).toEqual(pairedPaths)
      expect(screen.queryByRole('button', { name: /Effort:/ })).toBeNull()
      expect(useSessionRuntimeStore.getState().selections.__draft__).toEqual(draft)
    } finally {
      history.replaceState(null, '', original)
    }
  })

  it('does not offer a projected provider after a failed or negative authorization even if it has a key', async () => {
    const ordinary = { ...saved, hasModelCatalog: false }
    const account = { ...legacy, hasModelCatalog: true }
    const get = mockPhone('lan').mockImplementation(async path => {
      if (path.includes('catalog')) throw new Error('private failure')
      return { hasAuth: false }
    })
    useProviderStore.setState({ providers: [ordinary, account], activeId: ordinary.id })
    render(<ModelSelector runtimeKey="__draft__" />)
    await clickByRole(/saved-model/)
    expect(get).toHaveBeenCalledWith('/api/providers/auth-status?providerId=saved')
    for (const row of screen.getAllByRole('option')) expect(row).toHaveAttribute('aria-disabled', 'true')
    expect(document.body.textContent).not.toContain('private failure')
    expect(screen.queryByRole('button', { name: /Effort:/ })).toBeNull()
  })

  it('keeps a keyless local configuration in settings even when it was the restored selection', async () => {
    const get = mockPhone('local')
    useProviderStore.setState({ providers: [legacy], activeId: legacy.id })
    useSessionRuntimeStore.getState().setSelection('local', { providerId: legacy.id, modelId: legacy.models.main })
    render(<ModelSelector runtimeKey="local" />)
    await clickByRole('Model Configuration')
    expect(useUIStore.getState().pendingSettingsTab).toBe('providers')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(useProviderStore.getState().providers).toEqual([legacy])
    expect(get).not.toHaveBeenCalled()
  })

  it.each(['local', 'lan', 'remote'] as const)('requires a new choice for an unavailable %s draft instead of showing a different default', async target => {
    mockPhone(target)
    useProviderStore.setState({ providers: target === 'local' ? [legacy, saved] : [saved], activeId: saved.id })
    useSessionRuntimeStore.getState().setSelection('__draft__', { providerId: legacy.id, modelId: legacy.models.main })
    render(<ModelSelector runtimeKey="__draft__" />)
    await clickByRole('Select model')
    await clickByRole(/saved-model/, 'option')
    expect(useSessionRuntimeStore.getState().selections.__draft__).toMatchObject({
      providerId: saved.id, modelId: saved.models.main,
    })
  })

  it('keeps a replacement model on the original phone draft without configuring a live session', async () => {
    mockPhone('local')
    useProviderStore.setState({ providers: [legacy, saved], activeId: saved.id })
    const setSessionRuntime = vi.fn()
    useChatStore.setState({ setSessionRuntime })
    const key = draftRuntimeKey('/phone/projects/Notes')
    const other = draftRuntimeKey('/phone/projects/Inbox')
    const unavailable = { providerId: legacy.id, modelId: legacy.models.main }
    useSessionRuntimeStore.setState({ selections: { [key]: unavailable, [other]: unavailable } })
    render(<ModelSelector runtimeKey={key} />)
    await clickByRole('Select model')
    await clickByRole(/saved-model/, 'option')
    const { selections } = useSessionRuntimeStore.getState()
    expect(selections[key]).toMatchObject({ providerId: saved.id, modelId: saved.models.main })
    expect(selections[other]).toEqual(unavailable)
    expect(setSessionRuntime).not.toHaveBeenCalled()
  })

  describe('default model for the active provider', () => {
    const provider = { ...saved, hasModelCatalog: false }
    const catalog = { provider: { id: saved.id, name: saved.name }, models: MODELS }

    beforeEach(() => {
      mockPhone('remote')
      useProviderStore.setState({ providers: [provider], activeId: provider.id })
      useSettingsStore.setState({ modelCatalogProviderId: provider.id })
      vi.spyOn(providersApi, 'authStatus').mockResolvedValue({ hasAuth: true, source: 'agentmates-provider' })
      vi.spyOn(modelsApi, 'list').mockResolvedValue(catalog)
      vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model: MODELS[1]!, providerId: provider.id })
      vi.spyOn(api, 'put').mockResolvedValue({ ok: true, model: 'beta' })
    })

    async function chooseBeta(lockedProviderId: string | null = provider.id) {
      render(<ModelSelector appearance="field" ariaLabel="Default model" lockedProviderId={lockedProviderId} />)
      const trigger = screen.getByRole('button', { name: 'Default model' })
      await clickByRole('Default model')
      await clickByRole(/Beta/, 'option')
      return trigger
    }

    it('writes only the bound default and leaves existing drafts and live sessions intact', async () => {
      const selected = { providerId: saved.id, modelId: 'alpha' }
      const selections = { [draftRuntimeKey('/phone/projects/Notes')]: selected, session: selected }
      useSessionRuntimeStore.setState({ selections })
      const trigger = await chooseBeta()
      expect(trigger).toHaveTextContent('Beta')
      expect(trigger).toBeEnabled()
      expect(providersApi.authStatus).toHaveBeenCalledExactlyOnceWith(provider.id)
      expect(modelsApi.list).toHaveBeenCalledOnce()
      expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', {
        modelId: 'beta', expectedProviderId: provider.id,
      })
      expect(useSessionRuntimeStore.getState().selections).toEqual(selections)
      expect(useProviderStore.getState().providers).toEqual([provider])
    })

    it.each(['revoked', 'missing model', 'different provider', 'authorized'])(
      'uses one projected catalog as the authorization and active model check (%s)',
      async outcome => {
        useProviderStore.setState({ providers: [{ ...provider, hasModelCatalog: true }] })
        const response = {
          provider: { ...catalog.provider, id: outcome === 'different provider' ? 'other' : provider.id },
          hasAuth: outcome !== 'revoked',
          models: outcome === 'missing model' ? [MODELS[0]!] : MODELS,
        }
        vi.mocked(modelsApi.list).mockResolvedValue(response)
        const trigger = await chooseBeta()
        expect(modelsApi.list).toHaveBeenCalledOnce()
        expect(providersApi.authStatus).not.toHaveBeenCalled()
        if (outcome === 'authorized') {
          expect(trigger).toHaveTextContent('Beta')
          expect(api.put).toHaveBeenCalledOnce()
        } else {
          expect(trigger).toHaveTextContent('Alpha')
          const alert = screen.getByRole('alert')
          expect(trigger).toHaveAttribute('aria-describedby', alert.id)
          expect(api.put).not.toHaveBeenCalled()
        }
      },
    )

    it.each([false, true])('checks Claude authorization explicitly for a null default provider (authorized: %s)', async hasAuth => {
      useProviderStore.setState({ providers: [], activeId: null })
      useSettingsStore.setState({ modelCatalogProviderId: null })
      vi.mocked(providersApi.authStatus).mockResolvedValue({ hasAuth, source: hasAuth ? 'claude-oauth' : 'none' })
      vi.mocked(modelsApi.list).mockResolvedValue({ provider: null, models: MODELS })
      vi.mocked(modelsApi.getCurrent).mockResolvedValue({ providerId: null, model: MODELS[1]! })
      const trigger = await chooseBeta(null)
      expect(providersApi.authStatus).toHaveBeenCalledExactlyOnceWith('claude-official')
      if (hasAuth) {
        expect(trigger).toHaveTextContent('Beta')
        expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'beta', expectedProviderId: null })
      } else {
        expect(screen.getByRole('alert')).toHaveTextContent('Credentials missing')
        expect(modelsApi.list).not.toHaveBeenCalled()
        expect(api.put).not.toHaveBeenCalled()
      }
    })

    it.each(['account', 'host', 'catalog'])('drops a slow check after the %s changes under the same id', async change => {
      let allow!: (access: Awaited<ReturnType<typeof providersApi.authStatus>>) => void
      vi.mocked(providersApi.authStatus).mockReturnValueOnce(new Promise(resolve => { allow = resolve }))
      const trigger = await chooseBeta()
      expect(trigger).toBeDisabled()
      expect(trigger).toHaveAttribute('aria-busy', 'true')
      expect(modelsApi.list).not.toHaveBeenCalled()
      await act(async () => {
        if (change === 'host') {
          endConnection()
          useProviderStore.setState({ providers: [provider], activeId: provider.id, hasLoadedProviders: true })
          useSettingsStore.setState({ availableModels: MODELS, currentModel: MODELS[0], modelCatalogProviderId: provider.id })
        } else if (change === 'account') {
          useProviderStore.setState({ providers: [{ ...provider, baseUrl: 'https://changed.invalid' }] })
        } else {
          useSettingsStore.setState({ availableModels: [...MODELS] })
        }
        allow({ hasAuth: true, source: 'agentmates-provider' })
      })
      expect(screen.getByRole('button', { name: 'Default model' })).toBeEnabled()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(modelsApi.list).not.toHaveBeenCalled()
      expect(api.put).not.toHaveBeenCalled()
    })

    it('checks the active provider again after authentication even if both offer the model', async () => {
      vi.mocked(modelsApi.list).mockResolvedValue({ ...catalog, provider: { id: 'other', name: 'Other' } })
      await chooseBeta()
      expect(screen.getByRole('alert')).toHaveTextContent(l('model.configurationApplyFailed'))
      expect(api.put).not.toHaveBeenCalled()
    })

    it('distinguishes a failed check from an unconfirmed write and allows a fresh choice', async () => {
      vi.mocked(providersApi.authStatus).mockRejectedValueOnce(new Error('private error'))
      const trigger = await chooseBeta()
      expect(screen.getByRole('alert')).toHaveTextContent(l('publicAccess.genericError'))
      expect(api.put).not.toHaveBeenCalled()
      expect(trigger).toBeEnabled()
      await clickByRole('Default model')
      await clickByRole(/Beta/, 'option')
      expect(screen.queryByRole('alert')).toBeNull()
      expect(trigger).toHaveTextContent('Beta')
      expect(api.put).toHaveBeenCalledOnce()
    })

    it.each(['different', 'failed', 'conflicting'])('never replays an accepted write after a %s readback', async result => {
      if (result === 'different') vi.mocked(modelsApi.getCurrent).mockResolvedValue({ model: MODELS[0]! })
      else vi.mocked(modelsApi.getCurrent).mockRejectedValue(
        result === 'conflicting' ? new ApiError(409, { error: 'CONFLICT' }) : new Error('readback failed'),
      )
      const trigger = await chooseBeta()
      expect(screen.getByRole('alert')).toHaveTextContent(l('model.configurationUnconfirmed'))
      expect(trigger).toHaveTextContent('Alpha')
      expect(trigger).toBeEnabled()
      expect(api.put).toHaveBeenCalledOnce()
    })

    it('reports a rejected bound write even when the store refresh replaces the provider', async () => {
      const notify = vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
      const fetchAll = vi.fn().mockResolvedValue(undefined)
      useSettingsStore.setState({ fetchAll })
      vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [legacy], activeId: legacy.id })
      vi.mocked(api.put).mockRejectedValueOnce(new ApiError(409, { error: 'CONFLICT' }))
      await chooseBeta()
      await waitFor(() => expect(notify).toHaveBeenCalledWith({ type: 'error', message: l('model.configurationApplyFailed') }))
      expect(api.put).toHaveBeenCalledOnce()
      expect(providersApi.list).toHaveBeenCalledOnce()
      expect(fetchAll).toHaveBeenCalledOnce()
      expect(useProviderStore.getState().activeId).toBe(legacy.id)
    })
  })

  it('offers only keyed local providers even though all API keys are redacted', async () => {
    const get = mockPhone('local')
    useProviderStore.setState({ providers: [legacy, saved], activeId: saved.id })
    render(<ModelSelector runtimeKey="local" />)
    await clickByRole(/saved-model/)
    expect(screen.getByRole('group', { name: 'Saved' })).toBeVisible()
    expect(screen.queryByRole('group', { name: 'Legacy' })).toBeNull()
    expect(useProviderStore.getState().providers).toEqual([legacy, saved])
    expect(get).not.toHaveBeenCalled()
  })

  it.each([false, true])('keeps the existing OAuth checks outside a phone workspace (desktop=%s)', async desktop => {
    runtimeMocks.isDesktopRuntime = desktop
    const get = vi.spyOn(api, 'get').mockResolvedValue({ loggedIn: false })
    await act(async () => { render(<ModelSelector runtimeKey="ordinary" />) })
    expect(get.mock.calls.map(([path]) => path).sort()).toEqual([
      '/api/haha-deepseek-oauth', '/api/haha-grok-oauth', '/api/haha-oauth', '/api/haha-openai-oauth',
    ])
    expect(screen.getByRole('button', { name: 'Configure model provider' })).toBeVisible()
  })
})

describe('delegation catalog', () => {
  it('uses server provider identity without reconciling it against stale global providers', async () => {
    useSettingsStore.setState({ locale: 'en' })
    const fetchProviders = vi.fn()
    useProviderStore.setState({ hasLoadedProviders: true, providers: [], fetchProviders })
    const onRuntimeSelectionChange = vi.fn()
    render(<ModelSelector ariaLabel="Delegated model" runtimeSelection={{ providerId: 'server-one', modelId: 'same' }} onRuntimeSelectionChange={onRuntimeSelectionChange} runtimeChoices={[
      { providerId: 'server-one', providerName: 'Channel one', isDefault: false, models: [{ id: 'same', name: 'Same', description: '', context: '', supportedReasoningEfforts: [] }] },
      { providerId: 'server-two', providerName: 'Channel two', isDefault: false, models: [{ id: 'same', name: 'Same', description: '', context: '', supportedReasoningEfforts: [] }] },
    ]} />)
    expect(screen.getByRole('button', { name: 'Delegated model' })).toHaveTextContent('Channel one')
    await clickByRole('Delegated model')
    const matches = screen.getAllByRole('option', { name: 'Same' })
    fireEvent.click(matches[1]!)
    expect(onRuntimeSelectionChange).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'server-two', modelId: 'same' }))
    expect(fetchProviders).not.toHaveBeenCalled()
  })
})

describe('controlled runtime pickers outside the composer', () => {
  const zhipu = {
    id: 'zhipu', presetId: 'zhipuglm', name: 'Zhipu', apiFormat: 'anthropic' as const,
    apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1',
    models: { main: 'glm-5.3', haiku: 'glm-5.3', sonnet: 'glm-5.3', opus: 'glm-5.3' },
  }

  it('edits a member effort in place, limited to what its provider model accepts', async () => {
    useSettingsStore.setState({ locale: 'en', effortLevel: 'high' })
    useProviderStore.setState({ hasLoadedProviders: true, providers: [zhipu], activeId: null })
    const onRuntimeSelectionChange = vi.fn()
    render(<ModelSelector appearance="field" effortEditable ariaLabel="Member model" runtimeSelection={{ providerId: 'zhipu', modelId: 'glm-5.3', effortLevel: 'high' }} onRuntimeSelectionChange={onRuntimeSelectionChange} />)

    // A field shows its provider even while the effort pill is present.
    expect(screen.getByRole('button', { name: 'Member model' })).toHaveTextContent('Zhipu')
    await clickByRole(/^Effort: High/)
    const stops = within(screen.getByTestId('reasoning-effort-popover')).getAllByTestId('reasoning-effort-stop')
    expect(stops.map(stop => stop.getAttribute('title'))).toEqual(['Low', 'High', 'Max'])
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Effort' }), { key: 'ArrowRight' })

    expect(onRuntimeSelectionChange).toHaveBeenCalledWith({ providerId: 'zhipu', modelId: 'glm-5.3', effortLevel: 'max' })
    // Controlled pickers own no session: nothing is written to the session store.
    expect(useSessionRuntimeStore.getState().selections).toEqual({})
  })

  it('says Default for a member without an effort instead of borrowing the composer level', async () => {
    // A member launched without an effort runs on its model's default, so the
    // global composer default ("Low" here) must not be shown as its effort.
    useSettingsStore.setState({ locale: 'en', effortLevel: 'low' })
    useProviderStore.setState({ hasLoadedProviders: true, providers: [zhipu], activeId: null })
    const onRuntimeSelectionChange = vi.fn()
    render(<ModelSelector appearance="field" effortEditable ariaLabel="Member model" runtimeSelection={{ providerId: 'zhipu', modelId: 'glm-5.3' }} onRuntimeSelectionChange={onRuntimeSelectionChange} />)

    await clickByRole('Effort: Default')
    const stops = within(screen.getByTestId('reasoning-effort-popover')).getAllByTestId('reasoning-effort-stop')
    expect(stops.filter(stop => stop.hasAttribute('data-selected'))).toHaveLength(0)
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Effort' }), { key: 'End' })
    expect(onRuntimeSelectionChange).toHaveBeenCalledWith({ providerId: 'zhipu', modelId: 'glm-5.3', effortLevel: 'max' })
  })

  it('hands an effort change alone to onEffortChange when the picker stands in for several runtimes', async () => {
    useSettingsStore.setState({ locale: 'en', effortLevel: 'high' })
    useProviderStore.setState({ hasLoadedProviders: true, providers: [zhipu], activeId: null })
    const onRuntimeSelectionChange = vi.fn()
    const onEffortChange = vi.fn()
    render(<ModelSelector appearance="field" effortEditable ariaLabel="Batch model" runtimeSelection={{ providerId: 'zhipu', modelId: 'glm-5.3', effortLevel: 'high' }} onRuntimeSelectionChange={onRuntimeSelectionChange} onEffortChange={onEffortChange} />)

    await clickByRole(/^Effort: High/)
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Effort' }), { key: 'ArrowLeft' })

    expect(onEffortChange).toHaveBeenCalledWith('low')
    expect(onRuntimeSelectionChange).not.toHaveBeenCalled()
  })

  it('keeps leading non-provider choices intact and lists only saved API providers', async () => {
    useSettingsStore.setState({ locale: 'en' })
    useProviderStore.setState({ hasLoadedProviders: true, providers: [zhipu], activeId: 'zhipu' })
    useHahaOAuthStore.setState({ status: { loggedIn: true } as never })
    const onRuntimeSelectionChange = vi.fn()
    render(<ModelSelector
      appearance="field"
      ariaLabel="Agent model"
      savedProvidersOnly
      leadingChoices={[{ providerId: '__session__', providerName: 'Session provider', isDefault: false, models: [
        { id: 'inherit', name: 'Inherit from parent', description: '', context: '' },
        { id: 'opus', name: 'opus', description: '', context: '' },
      ] }]}
      runtimeSelection={{ providerId: '__session__', modelId: 'inherit' }}
      onRuntimeSelectionChange={onRuntimeSelectionChange}
    />)

    // The unknown leading provider id is not "repaired" into the active provider.
    expect(screen.getByRole('button', { name: 'Agent model' })).toHaveTextContent('Inherit from parent')
    await clickByRole('Agent model')
    const picker = screen.getByTestId('model-selector-dropdown')
    expect(within(picker).getByText('Session provider')).toBeInTheDocument()
    expect(within(picker).getByText('Zhipu')).toBeInTheDocument()
    expect(within(picker).queryByText('Claude Official')).not.toBeInTheDocument()
    fireEvent.click(within(picker).getByRole('option', { name: /^opus/ }))
    expect(onRuntimeSelectionChange).toHaveBeenCalledWith(expect.objectContaining({ providerId: '__session__', modelId: 'opus' }))
  })
})
