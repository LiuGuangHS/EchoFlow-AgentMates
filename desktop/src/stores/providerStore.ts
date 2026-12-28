// desktop/src/stores/providerStore.ts

import { create } from 'zustand'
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
import { hasPhoneProviderKey } from '../lib/providerModels'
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
  activateProvider: (id: string) => Promise<void>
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
          if (!provider.credentialSource) continue
          const before = previous.find(item => item.id === provider.id)
          if (!before) continue
          const modelChanged = before.models.main !== provider.models.main
          const { kind } = provider.credentialSource
          if (modelChanged || kind === 'echoflowsihub-app-oauth' || kind === 'echoflow-main-free') {
            refreshSessionsForProvider(provider, activeId, !modelChanged)
          }
          if (modelChanged && provider.id === activeId) await useSettingsStore.getState().fetchAll()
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
    const { provider } = await providersApi.create(input)
    await get().fetchProviders()
    return provider
  },

  updateProvider: async (id, input) => {
    const { provider } = await providersApi.update(id, input)
    await get().fetchProviders()
    const activeId = get().activeId
    if (activeId === provider.id && input.models !== undefined) {
      const mainModelId = provider.models.main.trim()
      if (mainModelId) {
        const settings = useSettingsStore.getState()
        await settings.setModel(mainModelId)
        await settings.fetchAll()
      }
    }
    refreshSessionsForProvider(provider, activeId)
    return provider
  },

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

  activateProvider: async (id) => {
    const workspace = getPhoneWorkspace()
    const official = BUILT_IN_PROVIDER_IDS.some(builtInId => builtInId === id)
    if (workspace) {
      if (get().isActivating) return
      set({ isActivating: true })
    }
    try {
      if (workspace?.projectRoot) {
        const saved = get().providers.find(provider => provider.id === id)
        if (official || !saved || !hasPhoneProviderKey(saved)) throw new ProviderCredentialsMissingError()
      } else if (workspace && official) {
        const status = await providersApi.authStatus(id)
        if (status?.hasAuth !== true) throw new ProviderCredentialsMissingError()
      }

      const claude = id === CLAUDE_OFFICIAL_PROVIDER_ID
      if (claude) await providersApi.activateOfficial()
      else await providersApi.activate(id)
      // Keep an acknowledged switch visible even if the next read disconnects.
      if (workspace) set({ activeId: claude ? null : id })
      await get().fetchProviders()

      const settings = useSettingsStore.getState()
      if (!official) {
        const provider = get().providers.find(entry => entry.id === id)
        if (!provider) return
        await settings.setModel(provider.models.main)
      } else if (!workspace) {
        // Paired hosts already apply their official mapping during activation.
        const { models } = await providersApi.getOfficialModels(id)
        await settings.setModel(models.main)
      }
      await settings.fetchAll()
    } finally {
      if (workspace) set({ isActivating: false })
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
