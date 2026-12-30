// desktop/src/stores/providerStore.ts

import { create } from 'zustand'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { applyProviderModel, modelChoiceVersion, ModelWriteConflictError, modelsApi, queueModelWrite } from '../api/models'
import { providersApi } from '../api/providers'
import { useChatStore } from './chatStore'
import { useSessionRuntimeStore } from './sessionRuntimeStore'
import { useSettingsStore } from './settingsStore'
import {
  BUILT_IN_PROVIDER_IDS,
  CLAUDE_OFFICIAL_PROVIDER_ID,
} from '../constants/openaiOfficialProvider'
import { DEEPSEEK_ACCOUNT_MODEL_MAPPING } from '../constants/deepseekAccountProvider'
import { BUNDLED_PROVIDER_PRESETS } from '../config/providerPresets'
import { getPhoneWorkspace } from '../lib/phoneWorkspace'
import { hasPhoneProviderKey, pairedProviderAccess, usesPairedProviderApi } from '../lib/providerModels'
import { canUsePairedModel, hasProjectedCatalog, isAccountCatalog } from '../../../src/shared/pairedProviderCatalog'
import { resolveConfiguredProviderModelId } from '../lib/runtimeSelection'
import type {
  SavedProvider,
  ModelMapping,
  CreateProviderInput,
  UpdateProviderInput,
  TestProviderConfigInput,
  ProviderTestResult,
  CcSwitchScanResult,
  CcSwitchImportResult,
  ProviderModelsInput,
  ProviderModelsResult,
} from '../types/provider'
import type { ProviderPreset } from '../types/providerPreset'
import type { RuntimeSelection } from '../types/runtime'

export class ProviderCredentialsMissingError extends Error {
  constructor() {
    super('Provider credentials are missing')
  }
}

/** The provider was saved. Only the subsequent read needs to be retried. */
export class ProviderRefreshError extends Error {
  constructor(reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason))
    this.name = 'ProviderRefreshError'
  }
}

type ActivationRequest = { isCurrent: () => boolean; onAccepted: () => void }

type ProviderStore = {
  providers: SavedProvider[]
  providerOrder: string[]
  activeId: string | null
  /** The built-in DeepSeek account's saved alias mapping (defaults until loaded). */
  deepSeekAccountModels: ModelMapping
  hasLoadedProviders: boolean
  presets: ProviderPreset[]
  isLoading: boolean
  isActivating: boolean
  error: string | null

  fetchProviders: () => Promise<void>
  createProvider: (input: CreateProviderInput) => Promise<SavedProvider>
  updateProvider: (id: string, input: UpdateProviderInput) => Promise<SavedProvider>
  deleteProvider: (id: string) => Promise<void>
  reorderProviders: (orderedIds: string[]) => Promise<void>
  activateProvider: (id: string, request?: ActivationRequest) => Promise<void>
  activateOfficial: () => Promise<void>
  testProvider: (id: string, overrides?: { modelId?: string }) => Promise<ProviderTestResult>
  testConfig: (input: TestProviderConfigInput) => Promise<ProviderTestResult>
  scanCcSwitch: () => Promise<CcSwitchScanResult>
  importCcSwitch: (sourceIds: string[]) => Promise<CcSwitchImportResult>
  fetchModels: (input: ProviderModelsInput) => Promise<ProviderModelsResult>
}

function defaultProviderOrder(providers: SavedProvider[]): string[] {
  return [
    ...providers.map((provider) => provider.id),
    ...BUILT_IN_PROVIDER_IDS,
  ]
}

function normalizeProviderOrder(providerOrder: string[] | undefined, providers: SavedProvider[]): string[] {
  const knownIds = new Set<string>(defaultProviderOrder(providers))
  const source = providerOrder && providerOrder.length > 0
    ? providerOrder
    : defaultProviderOrder(providers)
  const seen = new Set<string>()
  const order: string[] = []

  for (const id of source) {
    if (!knownIds.has(id) || seen.has(id)) continue
    seen.add(id)
    order.push(id)
  }

  for (const id of defaultProviderOrder(providers)) {
    if (seen.has(id)) continue
    seen.add(id)
    order.push(id)
  }

  return order
}

function isPermutation(candidateIds: string[], expectedIds: string[]): boolean {
  const expectedSet = new Set(expectedIds)
  const candidateSet = new Set(candidateIds)
  return (
    candidateIds.length === expectedIds.length &&
    candidateSet.size === candidateIds.length &&
    expectedIds.every((id) => candidateSet.has(id)) &&
    candidateIds.every((id) => expectedSet.has(id))
  )
}

function sortSavedProvidersByOrder(providers: SavedProvider[], providerOrder: string[]): SavedProvider[] {
  const byId = new Map(providers.map((provider) => [provider.id, provider]))
  return providerOrder
    .map((id) => byId.get(id))
    .filter((provider): provider is SavedProvider => provider !== undefined)
}

function mergeSavedOrderIntoProviderOrder(providerOrder: string[], savedOrder: string[]): string[] {
  const savedSet = new Set(savedOrder)
  const queue = [...savedOrder]
  return providerOrder.map((id) => {
    if (!savedSet.has(id)) return id
    return queue.shift() ?? id
  })
}

function resolveRuntimeRefreshSelection(
  provider: SavedProvider,
  activeId: string | null,
  currentSelection: RuntimeSelection | undefined,
): RuntimeSelection | null {
  if (currentSelection?.providerId === provider.id) {
    return {
      providerId: provider.id,
      modelId: resolveConfiguredProviderModelId(provider, currentSelection.modelId),
      ...(currentSelection.effortLevel ? { effortLevel: currentSelection.effortLevel } : {}),
    }
  }

  if (!currentSelection && activeId === provider.id) {
    return {
      providerId: provider.id,
      modelId: resolveConfiguredProviderModelId(provider),
    }
  }

  return null
}

function refreshSessionsForProvider(provider: SavedProvider, activeId: string | null, onlyChanged = false) {
  const chatStore = useChatStore.getState()
  const runtimeStore = useSessionRuntimeStore.getState()

  const sessionIds = new Set([...Object.keys(chatStore.sessions), ...Object.keys(runtimeStore.selections)])
  for (const sessionId of sessionIds) {
    const session = chatStore.sessions[sessionId]
    // Do not replace a running turn. Its next send reconciles the stored model
    // against the current provider before submitting the prompt.
    if (session && session.chatState !== 'idle') continue
    const currentSelection = runtimeStore.selections[sessionId]
    // A projected account's slots do not describe the full catalog. Preserve
    // explicit choices while letting sessions without one follow the default.
    if (currentSelection && hasProjectedCatalog(provider)) continue
    if (!currentSelection && session?.connectionState !== 'connected') continue

    const selection = resolveRuntimeRefreshSelection(
      provider,
      activeId,
      currentSelection,
    )
    if (!selection) continue
    if (onlyChanged && (!currentSelection || currentSelection.modelId === selection.modelId)) continue

    runtimeStore.setSelection(sessionId, selection)
    if (session?.connectionState === 'connected') {
      chatStore.setSessionRuntime(sessionId, selection)
    }
  }
}

let providerListVersion = 0
let defaultVersion = 0

function clearProviderModels() {
  useSettingsStore.setState({ availableModels: [], currentModel: null, activeProviderName: null, modelCatalogProviderId: undefined })
}

async function reloadAfterWrite(version: number, needsSavedModel: boolean) {
  const { fetchProviders } = useProviderStore.getState()
  await fetchProviders()
  const { error, isLoading } = useProviderStore.getState()
  // A saved provider's main model must come from a successful, current read.
  // Retry only the read if it failed or another refresh superseded it.
  if (needsSavedModel && version === defaultVersion && (error || isLoading) && !getPhoneWorkspace()) {
    await fetchProviders()
  }
}

/** Reconcile a rejected selection without writing the saved main again. */
export async function reloadProviderDefaults() {
  const owner = connectionSignal()
  const choice = modelChoiceVersion()
  await useProviderStore.getState().fetchProviders()
  const { activeId, error, isLoading } = useProviderStore.getState()
  if (owner.aborted || error || isLoading || choice !== modelChoiceVersion()) return
  await refreshDefault(activeId, defaultVersion, choice)
}

async function refreshDefault(
  activeId: string | null,
  version: number,
  choice: number,
  main?: string,
) {
  const current = () => version === defaultVersion && useProviderStore.getState().activeId === activeId
  if (!current()) return
  const phone = getPhoneWorkspace()
  if (phone && !main) return useSettingsStore.getState().fetchAll()

  const [catalog, observed] = await Promise.all([phone ? null : modelsApi.list(), modelsApi.getCurrent()])
  if (!current() || (catalog && (catalog.provider?.id ?? null) !== activeId)) return
  if (observed.providerId !== undefined && observed.providerId !== activeId) return
  let selected = observed
  // Older hosts only changed the runtime env. Repair a mismatched default
  // once, after confirming the active card and the picker's generation.
  const canApply = () => current() && choice === modelChoiceVersion()
  if (main && selected.model.id !== main && canApply()) {
    if (phone) {
      // Older paired hosts may ignore the provider in the PUT.
      const latest = await modelsApi.list()
      if (!canApply()) return
      if (latest.provider?.id !== activeId) return reloadProviderDefaults()
    }
    try {
      await applyProviderModel(main, canApply, activeId)
    } catch (error) {
      if (error instanceof ModelWriteConflictError && canApply()) await reloadProviderDefaults().catch(() => {})
      throw error
    }
    if (!current()) return
    if (catalog && canApply()) selected = await modelsApi.getCurrent()
  }
  if (!current() || (selected.providerId !== undefined && selected.providerId !== activeId)) return
  if (!catalog) return useSettingsStore.getState().fetchAll()
  useSettingsStore.setState({
    availableModels: catalog.models ?? [],
    modelCatalogProviderId: activeId,
    activeProviderName: catalog.provider?.name ?? null,
    ...(canApply() && { currentModel: selected.model }),
  })
}

// The desktop form also saves managed settings. Capture the picker's version
// before either write so a choice made during the first one wins.
export async function saveProviderEdit(
  id: string,
  input: UpdateProviderInput,
  saveSettings?: () => Promise<void>,
): Promise<SavedProvider> {
  const owner = connectionSignal()
  const choice = modelChoiceVersion()
  const editsCatalog = input.models !== undefined || input.model1mSupport !== undefined
  const { provider, version, mainChanged } = await queueModelWrite(async () => {
    // A concurrent list can observe the new mapping before the edit returns.
    const previous = useProviderStore.getState().providers.find(entry => entry.id === id)
    if (saveSettings && !input.settingsChanges?.length) {
      await saveSettings()
      owner.throwIfAborted()
    }
    const { provider, modelSelectionCommitted } = await providersApi.update(id, input)
    owner.throwIfAborted()
    const mainChanged = modelSelectionCommitted !== true && !!input.models && previous?.models.main !== provider.models.main
    if (editsCatalog && useProviderStore.getState().activeId === id) defaultVersion++
    return { provider, version: defaultVersion, mainChanged }
  })
  const get = useProviderStore.getState
  await reloadAfterWrite(version, mainChanged && get().activeId === id)
  const { activeId, providers, isLoading, error } = get()
  if (owner.aborted || isLoading) return provider
  if (error) throw new ProviderRefreshError(error)
  const saved = providers.find(entry => entry.id === id)
  if (!saved) return provider
  if (activeId === id && editsCatalog) {
    const main = mainChanged ? resolveConfiguredProviderModelId(provider) : undefined
    const repair = main && main === resolveConfiguredProviderModelId(saved)
    try {
      await refreshDefault(activeId, version, choice, repair ? main : undefined)
    } catch (reason) {
      if (owner.aborted || reason instanceof ModelWriteConflictError) throw reason
      throw new ProviderRefreshError(reason)
    }
  }
  const latest = get()
  const current = latest.providers.find(entry => entry.id === id)
  if (!owner.aborted && current && !latest.isLoading && !latest.error) refreshSessionsForProvider(current, latest.activeId)
  return provider
}

export const useProviderStore = create<ProviderStore>((set, get) => ({
  providers: [],
  providerOrder: [...BUILT_IN_PROVIDER_IDS],
  activeId: null,
  deepSeekAccountModels: DEEPSEEK_ACCOUNT_MODEL_MAPPING,
  hasLoadedProviders: false,
  presets: BUNDLED_PROVIDER_PRESETS,
  isLoading: false,
  isActivating: false,
  error: null,

  fetchProviders: async () => {
    const version = ++providerListVersion
    set({ isLoading: true, error: null })
    try {
      const firstLoad = !get().hasLoadedProviders
      const previous = get().providers
      const { providers, activeId, providerOrder, deepSeekAccountModels } = await providersApi.list()
      if (version !== providerListVersion) return
      if (!firstLoad && activeId !== get().activeId) {
        defaultVersion++
        clearProviderModels()
      }
      set({
        providers,
        providerOrder: normalizeProviderOrder(providerOrder, providers),
        activeId,
        ...(deepSeekAccountModels && { deepSeekAccountModels }),
        hasLoadedProviders: true,
        isLoading: false,
      })
      if (firstLoad) {
        for (const provider of providers) refreshSessionsForProvider(provider, activeId, true)
      } else {
        // EchoFlow account edits commit through the account API, outside updateProvider.
        for (const provider of providers) {
          if (!provider.credentialSource && !hasProjectedCatalog(provider)) continue
          const before = previous.find(item => item.id === provider.id)
          if (!before) continue
          const modelChanged = before.models.main !== provider.models.main
          if (modelChanged || isAccountCatalog(provider)) {
            refreshSessionsForProvider(provider, activeId, !modelChanged)
          }
          if (modelChanged && provider.id === activeId) {
            await refreshDefault(activeId, defaultVersion, modelChoiceVersion())
          }
        }
      }
    } catch (err) {
      if (version !== providerListVersion) return
      set({
        isLoading: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  },

  createProvider: async (input) => {
    const owner = connectionSignal()
    const { provider } = await providersApi.create(input)
    if (!owner.aborted) await get().fetchProviders()
    return provider
  },

  updateProvider: saveProviderEdit,

  deleteProvider: async (id) => {
    await providersApi.delete(id)
    await get().fetchProviders()
  },

  reorderProviders: async (orderedIds) => {
    const previous = get().providers
    const previousOrder = normalizeProviderOrder(get().providerOrder, previous)
    const savedIds = previous.map((provider) => provider.id)
    const nextOrder = isPermutation(orderedIds, previousOrder)
      ? orderedIds
      : isPermutation(orderedIds, savedIds)
        ? mergeSavedOrderIntoProviderOrder(previousOrder, orderedIds)
        : null

    if (!nextOrder) {
      await get().fetchProviders()
      return
    }

    // Optimistically reorder locally so the drag feels instant.
    set({
      providers: sortSavedProvidersByOrder(previous, nextOrder),
      providerOrder: nextOrder,
    })
    try {
      const { providers, providerOrder } = await providersApi.reorder(orderedIds)
      set({
        providers,
        providerOrder: normalizeProviderOrder(providerOrder, providers),
      })
    } catch (err) {
      // Roll back to the server's last-known truth if persistence fails.
      set({
        providers: previous,
        providerOrder: previousOrder,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  },

  activateProvider: async (id, request) => {
    if (request && !request.isCurrent()) throw new DOMException('Activation cancelled', 'AbortError')
    const owner = connectionSignal()
    const choice = modelChoiceVersion()
    const workspace = getPhoneWorkspace()
    const official = BUILT_IN_PROVIDER_IDS.some(builtInId => builtInId === id)
    const providersAtClick = get().providers
    const paired = usesPairedProviderApi(providersAtClick)
    const restricted = !!workspace || paired
    if (restricted) {
      if (get().isActivating) return
      set({ isActivating: true })
    }
    try {
      const claude = id === CLAUDE_OFFICIAL_PROVIDER_ID
      const activeId = claude ? null : id
      let dispatched: number | undefined
      const { version, committed } = await queueModelWrite(async () => {
        const saved = get().providers.find(provider => provider.id === id)
        if (workspace?.projectRoot) {
          if (official || !saved || !hasPhoneProviderKey(saved)) throw new ProviderCredentialsMissingError()
        } else if (paired && official) {
          const status = await providersApi.authStatus(id)
          owner.throwIfAborted()
          if (status?.hasAuth !== true) throw new ProviderCredentialsMissingError()
        } else if (paired && saved) {
          const access = await pairedProviderAccess(saved)
          owner.throwIfAborted()
          if (access.auth === 'missing') throw new ProviderCredentialsMissingError()
          if (!get().providers.includes(saved) || !canUsePairedModel(saved, access, saved.models.main)) {
            throw new Error('Provider or model unavailable')
          }
        } else if (paired && providersAtClick.some(provider => provider.id === id)) {
          // A removal while queued must not fall through to legacy activation by ID.
          throw new Error('Provider or model unavailable')
        }
        // The dialog may close while queued or while authorization is pending.
        if (request && !request.isCurrent()) throw new DOMException('Activation cancelled', 'AbortError')
        // A lost response can still mean that the host switched. Retire older
        // defaults before dispatch, and reconcile by reading, never replaying.
        dispatched = ++defaultVersion
        const receipt = claude ? await providersApi.activateOfficial() : await providersApi.activate(id)
        owner.throwIfAborted()
        // A background list may have already observed this switch. The
        // acknowledgement owns a fresh generation even in that case.
        providerListVersion++
        clearProviderModels()
        set({ activeId, hasLoadedProviders: true })
        const version = ++defaultVersion
        request?.onAccepted()
        return { version, committed: receipt?.modelSelectionCommitted === true }
      }, 'activate').catch(async error => {
        if (dispatched === defaultVersion) await get().fetchProviders()
        throw error
      })
      if (owner.aborted || version !== defaultVersion) return
      await reloadAfterWrite(version, !official && !committed)
      if (owner.aborted || version !== defaultVersion) return
      const { providers, isLoading, error } = get()
      const saved = providers.find(entry => entry.id === id)
      if (!official && (isLoading || error || !saved)) return
      // Official activations already persist the configured mapping on the host.
      const main = !official && !committed && saved ? resolveConfiguredProviderModelId(saved) : undefined
      await refreshDefault(activeId, version, choice, main)
    } finally {
      if (restricted && !owner.aborted) set({ isActivating: false })
    }
  },

  activateOfficial: () => get().activateProvider(CLAUDE_OFFICIAL_PROVIDER_ID),

  testProvider: async (id, overrides?) => {
    const { result } = await providersApi.test(id, overrides)
    return result
  },

  testConfig: async (input) => {
    const { result } = await providersApi.testConfig(input)
    return result
  },

  scanCcSwitch: async () => {
    return providersApi.scanCcSwitch()
  },

  importCcSwitch: async (sourceIds) => {
    const result = await providersApi.importCcSwitch(sourceIds)
    // Imported providers only reach the list through the shared refresh path,
    // so the order and the active id stay whatever the server decided.
    if (result.imported.length > 0) {
      await get().fetchProviders()
    }
    return result
  },

  fetchModels: async (input) => {
    return providersApi.fetchModels(input)
  },
}))

subscribeConnection(() => {
  providerListVersion++
  defaultVersion++
  useProviderStore.setState(useProviderStore.getInitialState())
  clearProviderModels()
})
