// desktop/src/stores/providerStore.ts

import { create } from 'zustand'
import { ApiError } from '../api/client'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { applyProviderModel, modelChoiceVersion, ModelWriteConflictError, modelsApi, queueModelWrite } from '../api/models'
import { providersApi } from '../api/providers'
import { useSessionRuntimeStore } from './sessionRuntimeStore'
import { beginModelSelection, useSettingsStore } from './settingsStore'
import {
  BUILT_IN_PROVIDER_IDS,
  CLAUDE_OFFICIAL_PROVIDER_ID,
} from '../constants/openaiOfficialProvider'
import { DEEPSEEK_ACCOUNT_MODEL_MAPPING } from '../constants/deepseekAccountProvider'
import { BUNDLED_PROVIDER_PRESETS } from '../config/providerPresets'
import { getPhoneWorkspace } from '../lib/phoneWorkspace'
import {
  checkProviderRevision, checkSiHubGrant, hasPhoneProviderKey, localSiHubGrantId, pairedProviderAccess,
  providerRevision, usesPairedProviderApi,
} from '../lib/providerModels'
import { canUsePairedModel, hasProjectedCatalog, isAccountCatalog } from '../../../src/shared/pairedProviderCatalog'
import { inheritProviderIntent, matchesProviderIntent, resolveConfiguredProviderModelId } from '../lib/runtimeSelection'
import type {
  SavedProvider,
  CredentialSource,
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

type ActivationRequest = {
  isCurrent?: () => boolean
  onAccepted?: () => void
  selectModelId?: string
  expectedGrantId?: string | null
  expectedRevision?: string
}

type ProviderStore = {
  providers: SavedProvider[]
  providerOrder: string[]
  activeId: string | null
  /** The built-in DeepSeek account's saved alias mapping (defaults until loaded). */
  deepSeekAccountModels: ModelMapping
  hasLoadedProviders: boolean
  /** The last list's own catalog read, including one still pending or awaiting retry. */
  catalogRead?: { version: number; confirmed: boolean }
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
    if (!matchesProviderIntent(currentSelection, provider)) return null
    return inheritProviderIntent(currentSelection, {
      providerId: provider.id,
      modelId: resolveConfiguredProviderModelId(provider, currentSelection.modelId),
      ...(currentSelection.effortLevel ? { effortLevel: currentSelection.effortLevel } : {}),
    })
  }

  if (!currentSelection && activeId === provider.id) {
    return {
      providerId: provider.id,
      modelId: resolveConfiguredProviderModelId(provider),
    }
  }

  return null
}

// A first list can see the edit before its response arrives. Let the last
// pending save for that provider reconcile its sessions from the final list.
type PendingEdit = { count: number; refresh?: 'changed' | 'all' }
const pendingEdits = new Map<string, PendingEdit>()

function refreshSessionsForProvider(
  chatStore: ReturnType<typeof import('./chatStore').useChatStore.getState>,
  provider: SavedProvider,
  activeId: string | null,
  onlyChanged = false,
) {
  const edit = pendingEdits.get(provider.id)
  if (edit) {
    if (edit.refresh !== 'all') edit.refresh = onlyChanged ? 'changed' : 'all'
    return
  }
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
    if (!selection.modelId || (onlyChanged && (!currentSelection || currentSelection.modelId === selection.modelId))) continue
    if (currentSelection?.modelId === selection.modelId && isAccountCatalog(provider)) continue

    runtimeStore.setSelection(sessionId, selection)
    if (session?.connectionState === 'connected') {
      chatStore.setSessionRuntime(sessionId, selection)
    }
  }
}

let providerListVersion = 0
let defaultVersion = 0

function clearProviderModels() {
  useSettingsStore.setState({
    availableModels: [], currentModel: null, activeProviderName: null,
    modelCatalogProviderId: undefined, modelCatalogGrantId: undefined, modelCatalogRevision: undefined,
  })
}

function activateDefault(id: string, selectModelId?: string, expectedGrantId?: string | null, expectedRevision?: string) {
  if (id === CLAUDE_OFFICIAL_PROVIDER_ID) return providersApi.activateOfficial()
  if (expectedRevision !== undefined) return providersApi.activate(id, selectModelId, expectedGrantId, expectedRevision)
  if (expectedGrantId !== undefined) return providersApi.activate(id, selectModelId, expectedGrantId)
  return selectModelId === undefined ? providersApi.activate(id) : providersApi.activate(id, selectModelId)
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
export async function reloadProviderDefaults(onlyFor?: CredentialSource['kind'], providerId?: string): Promise<boolean> {
  const owner = connectionSignal()
  const choice = modelChoiceVersion()
  const before = useProviderStore.getState()
  const loading = before.fetchProviders()
  const listVersion = providerListVersion
  const current = () => !owner.aborted && listVersion === providerListVersion && choice === modelChoiceVersion()
  await loading
  const { activeId, providers, error, isLoading, catalogRead } = useProviderStore.getState()
  if (!current() || error || isLoading) return false
  // A change to an inactive account must not reload an unrelated default.
  if (providerId !== undefined && providerId !== activeId) return true
  if (onlyFor && providers.find(provider => provider.id === activeId)?.credentialSource?.kind !== onlyFor) return true
  // A list-triggered read owns this attempt even when it published no snapshot.
  if (catalogRead && catalogRead !== before.catalogRead) {
    return catalogRead.version === defaultVersion && catalogRead.confirmed
  }
  const confirmed = await refreshDefault(activeId, defaultVersion, choice, { listVersion })
  return current() && confirmed === true
}

async function refreshDefault(
  activeId: string | null,
  version: number,
  choice: number,
  { main, listVersion }: { main?: string; listVersion?: number } = {},
) {
  const { providers } = useProviderStore.getState()
  const grantId = localSiHubGrantId(providers, activeId)
  const revision = providerRevision(providers, activeId)
  const current = () => {
    const state = useProviderStore.getState()
    return (listVersion === undefined || listVersion === providerListVersion) &&
      version === defaultVersion && state.activeId === activeId &&
      localSiHubGrantId(state.providers, activeId) === grantId && providerRevision(state.providers, activeId) === revision
  }
  if (!current()) return
  const canApply = () => current() && choice === modelChoiceVersion()
  const readPairedSettings = async () => {
    const before = useSettingsStore.getState()
    await before.fetchAll()
    const after = useSettingsStore.getState()
    // fetchAll may publish only a catalog or skip a superseded read entirely.
    return canApply() && !after.isLoading && !after.error &&
      after.availableModels !== before.availableModels &&
      !!after.currentModel && after.currentModel !== before.currentModel &&
      after.modelCatalogProviderId === activeId && after.modelCatalogGrantId === grantId &&
      after.modelCatalogRevision === revision
  }
  const phone = getPhoneWorkspace()
  if (phone && !main) return readPairedSettings()

  const [catalog, observed] = await Promise.all([phone ? null : modelsApi.list(), modelsApi.getCurrent()])
  if (!current() || (catalog && (catalog.provider?.id ?? null) !== activeId)) return
  if (observed.providerId !== undefined && observed.providerId !== activeId) return
  let selected = observed
  // Older hosts only changed the runtime env. Repair a mismatched default
  // once, after confirming the active card and the picker's generation.
  if (main && selected.model.id !== main && canApply()) {
    if (phone) {
      // Older paired hosts may ignore the provider in the PUT.
      const latest = await modelsApi.list()
      if (!canApply()) return
      if (latest.provider?.id !== activeId) return reloadProviderDefaults()
    }
    try {
      await applyProviderModel(main, canApply, activeId, grantId, revision)
    } catch (error) {
      if (error instanceof ModelWriteConflictError && canApply()) await reloadProviderDefaults().catch(() => {})
      throw error
    }
    if (!current()) return
    if (catalog && canApply()) selected = await modelsApi.getCurrent()
  }
  if (!current() || (selected.providerId !== undefined && selected.providerId !== activeId)) return
  if (!catalog) return readPairedSettings()
  useSettingsStore.setState({
    availableModels: catalog.models ?? [],
    modelCatalogProviderId: activeId,
    modelCatalogGrantId: grantId,
    modelCatalogRevision: revision,
    activeProviderName: catalog.provider?.name ?? null,
    ...(canApply() && { currentModel: selected.model }),
  })
  return canApply()
}

// The desktop form also saves managed settings. Capture the picker's version
// before either write so a choice made during the first one wins.
export async function saveProviderEdit(
  id: string,
  input: UpdateProviderInput,
  saveSettings?: () => Promise<void>,
): Promise<SavedProvider> {
  const owner = connectionSignal()
  const edit: PendingEdit = pendingEdits.get(id) ?? { count: 0 }
  pendingEdits.set(id, edit)
  edit.count++
  try {
    const provider = await writeProviderEdit(owner, id, input, saveSettings)
    // A key rotation also requires reapplying an unchanged model.
    edit.refresh = 'all'
    return provider
  } finally {
    edit.count--
    if (!owner.aborted && edit.count === 0) {
      if (!edit.refresh) pendingEdits.delete(id)
      else {
        const { useChatStore } = await import('./chatStore')
        if (!owner.aborted) flushEditedSessions(useChatStore)
      }
    }
  }
}

async function writeProviderEdit(
  owner: AbortSignal,
  id: string,
  input: UpdateProviderInput,
  saveSettings?: () => Promise<void>,
) {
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
      await refreshDefault(activeId, version, choice, { main: repair ? main : undefined })
    } catch (reason) {
      if (owner.aborted || reason instanceof ModelWriteConflictError) throw reason
      throw new ProviderRefreshError(reason)
    }
  }
  return provider
}

// The edit and a competing list can finish in either order. The last one
// releases the refresh, including a restored selection after a rejected edit.
function flushEditedSessions(useChatStore?: typeof import('./chatStore').useChatStore) {
  const latest = useProviderStore.getState()
  if (latest.isLoading) return
  for (const [id, edit] of pendingEdits) {
    if (edit.count) continue
    pendingEdits.delete(id)
    if (!useChatStore || latest.error || !edit.refresh) continue
    const current = latest.providers.find(entry => entry.id === id)
    if (current) refreshSessionsForProvider(useChatStore.getState(), current, latest.activeId, edit.refresh === 'changed')
  }
}

export const useProviderStore = create<ProviderStore>((set, get) => ({
  providers: [],
  providerOrder: [...BUILT_IN_PROVIDER_IDS],
  activeId: null,
  deepSeekAccountModels: DEEPSEEK_ACCOUNT_MODEL_MAPPING,
  hasLoadedProviders: false,
  catalogRead: undefined,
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
      // The tab store restores runtime selections before chat subscribes to tabs.
      const [{ providers, activeId, providerOrder, deepSeekAccountModels }, { useChatStore }] = await Promise.all([
        providersApi.list(), import('./chatStore'),
      ])
      if (version !== providerListVersion) return
      // An edit or reauthorization can replace the active catalog without changing its ID.
      const grantChanged = localSiHubGrantId(previous, activeId) !== localSiHubGrantId(providers, activeId)
      const revisionChanged = providerRevision(previous, activeId) !== providerRevision(providers, activeId)
      // A second list can already see the new ID while the model read is pending or failed.
      const priorRead = get().catalogRead
      let refreshCatalog = grantChanged || revisionChanged || (!firstLoad && activeId !== get().activeId) ||
        (priorRead?.version === defaultVersion && !priorRead.confirmed)
      if (refreshCatalog) {
        defaultVersion++
        clearProviderModels()
      }
      set({
        providers,
        providerOrder: normalizeProviderOrder(providerOrder, providers),
        activeId,
        ...(deepSeekAccountModels && { deepSeekAccountModels }),
        hasLoadedProviders: true,
      })
      if (firstLoad) {
        for (const provider of providers) refreshSessionsForProvider(useChatStore.getState(), provider, activeId, true)
      } else {
        // EchoFlow account edits commit through the account API, outside updateProvider.
        for (const provider of providers) {
          if (!provider.credentialSource && !hasProjectedCatalog(provider)) continue
          // Only new conversations can adopt a replacement account's default.
          if (grantChanged && provider.id === activeId) continue
          const before = previous.find(item => item.id === provider.id)
          if (!before) continue
          const modelChanged = before.models.main !== provider.models.main
          if (modelChanged || isAccountCatalog(provider)) {
            refreshSessionsForProvider(useChatStore.getState(), provider, activeId, !modelChanged)
          }
          if (modelChanged && provider.id === activeId) refreshCatalog = true
        }
      }
      if (version !== providerListVersion) return
      let catalogRead: ProviderStore['catalogRead']
      if (refreshCatalog) {
        const generation = defaultVersion
        set({ catalogRead: { version: generation, confirmed: false } })
        const confirmed = await refreshDefault(activeId, generation, modelChoiceVersion(), { listVersion: version })
        if (version !== providerListVersion) return
        catalogRead = { version: generation, confirmed: confirmed === true }
      }
      set({ isLoading: false, catalogRead })
      flushEditedSessions(useChatStore)
    } catch (err) {
      if (version !== providerListVersion) return
      set({
        isLoading: false,
        error: err instanceof Error ? err.message : String(err),
      })
      flushEditedSessions()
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
    const owner = connectionSignal()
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

    // A refresh or host change can replace the grant while the drag is pending.
    const optimistic = sortSavedProvidersByOrder(previous, nextOrder)
    const current = () => !owner.aborted && get().providers === optimistic
    set({ providers: optimistic, providerOrder: nextOrder })
    try {
      const { providers, providerOrder } = await providersApi.reorder(orderedIds)
      if (!current()) return
      // A reorder receipt can include an edit from another window, but lacks
      // the active ID. Reconcile it through the same path as a list refresh.
      const { activeId } = get()
      if (providerRevision(previous, activeId) !== providerRevision(providers, activeId) ||
          localSiHubGrantId(previous, activeId) !== localSiHubGrantId(providers, activeId)) {
        return get().fetchProviders()
      }
      set({
        providers,
        providerOrder: normalizeProviderOrder(providerOrder, providers),
      })
    } catch (err) {
      if (!current()) return
      // Roll back to the server's last-known truth if persistence fails.
      set({
        providers: previous,
        providerOrder: previousOrder,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  },

  activateProvider: async (id, request) => {
    const checkRequest = () => {
      if (request?.isCurrent && !request.isCurrent()) throw new DOMException('Activation cancelled', 'AbortError')
    }
    checkRequest()
    const owner = connectionSignal()
    const choice = modelChoiceVersion()
    const workspace = getPhoneWorkspace()
    const official = BUILT_IN_PROVIDER_IDS.some(builtInId => builtInId === id)
    const providersAtClick = get().providers
    const paired = usesPairedProviderApi(providersAtClick)
    const restricted = !!workspace || paired
    const grantId = localSiHubGrantId(providersAtClick, id)
    const revision = providerRevision(providersAtClick, id)
    if (request?.expectedGrantId !== undefined) checkSiHubGrant(request.expectedGrantId, grantId)
    if (request?.expectedRevision !== undefined) checkProviderRevision(request.expectedRevision, revision)
    const checkSelection = () => {
      const { providers } = get()
      checkSiHubGrant(grantId, localSiHubGrantId(providers, id))
      checkProviderRevision(revision, providerRevision(providers, id))
    }
    if (restricted) {
      if (get().isActivating) return
      set({ isActivating: true })
    }
    const finishSelection = beginModelSelection()
    try {
      const activeId = id === CLAUDE_OFFICIAL_PROVIDER_ID ? null : id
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
        checkRequest()
        checkSelection()
        // A lost response can still mean that the host switched. Retire older
        // defaults before dispatch, and reconcile by reading, never replaying.
        dispatched = ++defaultVersion
        const receipt = await activateDefault(id, request?.selectModelId, grantId, revision)
        dispatched = undefined
        owner.throwIfAborted()
        checkSelection()
        // A background list may have already observed this switch. The
        // acknowledgement owns a fresh generation even in that case.
        providerListVersion++
        clearProviderModels()
        set({ activeId, hasLoadedProviders: true })
        const version = ++defaultVersion
        request?.onAccepted?.()
        return { version, committed: receipt?.modelSelectionCommitted === true }
      }, 'activate', activeId).catch(async error => {
        if (dispatched === defaultVersion) {
          // A same-provider switch can change the model without changing the list.
          if (revision !== undefined && (!(error instanceof ApiError) || error.status >= 500)) {
            useSettingsStore.setState({ currentModel: null })
          }
          await get().fetchProviders()
        }
        throw error
      })
      if (owner.aborted) return
      checkSelection()
      if (version !== defaultVersion) return
      await reloadAfterWrite(version, !official && !committed)
      if (owner.aborted) return
      checkSelection()
      if (version !== defaultVersion) return
      const { providers, isLoading, error } = get()
      const saved = providers.find(entry => entry.id === id)
      if (!official && (isLoading || error || !saved)) return
      // Official activations already persist the configured mapping on the host.
      const main = !official && !committed && saved
        ? resolveConfiguredProviderModelId(saved, request?.selectModelId) : undefined
      await refreshDefault(activeId, version, choice, { main })
      if (owner.aborted) return
      checkSelection()
      if (revision !== undefined && request?.selectModelId !== undefined && version === defaultVersion &&
          choice === modelChoiceVersion() && useSettingsStore.getState().currentModel?.id !== request.selectModelId) {
        useSettingsStore.setState({ currentModel: null })
        throw new ProviderRefreshError('The selected model could not be confirmed.')
      }
    } finally {
      finishSelection()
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
  pendingEdits.clear()
  useProviderStore.setState(useProviderStore.getInitialState())
  clearProviderModels()
})
