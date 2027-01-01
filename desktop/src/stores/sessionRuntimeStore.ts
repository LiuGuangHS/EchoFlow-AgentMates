import { create } from 'zustand'
import { normalizePathKey } from '../../../src/shared/projectPath'
import { isLocalStoragePersistent } from '../lib/browserStorage'
import { isSupportedDesktopSchema, readDesktopPersistenceVersion } from '../lib/legacyPreferenceMigration'
import { readSessionRuntimePreference } from '../lib/persistenceMigrations'
import { getPhoneWorkspace, isPhoneWorkspaceMode, type PhoneWorkspace } from '../lib/phoneWorkspace'
import { isSideChatSession } from '../lib/sideChatSessions'
import type { RuntimeSelection } from '../types/runtime'
import type { SessionListItem } from '../types/session'
import {
  GROK_OFFICIAL_DEFAULT_MODEL_ID,
  GROK_OFFICIAL_MODELS,
  GROK_OFFICIAL_PROVIDER_ID,
} from '../constants/grokOfficialProvider'
import {
  canUseProviderSelection, getProviderIntent, inheritProviderIntent, normalizeRuntimeSelection,
  pinDraftProvider, providerIntent, readDraftProviderVersion, resetProviderIntents, setProviderIntent,
} from '../lib/runtimeSelection'
import { useProviderStore } from './providerStore'
import { readRuntimeModes, sameRuntimeModes } from '../../../src/shared/runtimeModes'

const STORAGE_KEY = 'agentmates-session-runtime'
export type SessionRuntimeOwner = 'desktop' | 'phone' | 'disconnected' |
  `h5:${string}` | `public:${string}` | `loopback:${string}`
// A bundled document has no stable server identity. Its asset origin is shared by all devices.
let activeStorageKey: string | null = isPhoneWorkspaceMode() ? null : STORAGE_KEY
let activePhone: PhoneWorkspace | null = null
// Session-list metadata can lag behind runtime changes or arrive out of order.
// Protect local choices until the server confirms them. Object identity also
// lets callers discard list responses started before a choice/confirmation.
// This transient state follows moveSelection without changing persisted JSON.
const pendingRuntimes = new WeakSet<RuntimeSelection>()

export function markRuntimePending(selection: RuntimeSelection) {
  pendingRuntimes.add(selection)
}

export function isPendingRuntime(selection: RuntimeSelection | undefined): boolean {
  return !!selection && pendingRuntimes.has(selection)
}
const RETIRED_GROK_MODEL_IDS = new Set([
  'grok-build',
  'grok-build-0.1',
  'grok-4.3',
  'grok-4.20-reasoning',
  'grok-4.20-non-reasoning',
  // Dropped from the live /v1/models feed, so a session still pinned to it
  // would send an ID the gateway no longer serves.
  'grok-composer-2.5-fast',
])

export const DRAFT_RUNTIME_SELECTION_KEY = '__draft__'

/** A phone project owns its draft selection even when the send directory changes. */
export function draftRuntimeKey(origin?: string) {
  return origin === undefined ? DRAFT_RUNTIME_SELECTION_KEY : `${DRAFT_RUNTIME_SELECTION_KEY}:${normalizePathKey(origin)}`
}

export function isDraftRuntimeKey(key?: string) {
  return key === DRAFT_RUNTIME_SELECTION_KEY || !!key?.startsWith(DRAFT_RUNTIME_SELECTION_KEY + ':')
}

type SessionRuntimeStore = {
  selections: Record<string, RuntimeSelection>
  setSelection: (key: string, selection: RuntimeSelection) => void
  clearSelection: (key: string) => void
  moveSelection: (fromKey: string, toKey: string) => void
  settleSelection: (key: string) => RuntimeSelection | undefined
  syncFromSessions: (sessions: SessionListItem[], startedWith?: Record<string, RuntimeSelection>) => void
}

function normalizeSelection(selection: RuntimeSelection): RuntimeSelection | null {
  const normalizedSelection = normalizeRuntimeSelection(selection)
  if (
    normalizedSelection.providerId === null &&
    normalizedSelection.modelId.trim().toLowerCase() === 'opus[1m]'
  ) {
    // Older builds persisted the dynamic Claude default as an explicit model.
    // Drop only that Claude Official sentinel so the OAuth subscription tier
    // can resolve the current default. Third-party `[1m]` model ids stay intact.
    return null
  }
  if (
    normalizedSelection.providerId !== GROK_OFFICIAL_PROVIDER_ID ||
    !RETIRED_GROK_MODEL_IDS.has(normalizedSelection.modelId)
  ) {
    return normalizedSelection
  }

  const fallback = GROK_OFFICIAL_MODELS.find(
    (model) => model.id === GROK_OFFICIAL_DEFAULT_MODEL_ID,
  )
  return {
    providerId: GROK_OFFICIAL_PROVIDER_ID,
    modelId: GROK_OFFICIAL_DEFAULT_MODEL_ID,
    ...(fallback?.defaultReasoningEffort
      ? { effortLevel: fallback.defaultReasoningEffort }
      : {}),
  }
}

// Capture the owner of a choice while it exists. A later refresh can remove
// the account before the draft is moved, or replace it under the same ID.
function rememberProvider(
  selection: RuntimeSelection, previous: RuntimeSelection | undefined, origin: 'draft' | 'session' | 'restored',
) {
  if (!selection.providerId) return
  const provider = useProviderStore.getState().providers.find(item => item.id === selection.providerId)
  const previousIntent = previous && getProviderIntent(previous)
  if (!getProviderIntent(selection)) {
    if (provider) setProviderIntent(selection, providerIntent(provider))
    else if (previousIntent && previous?.providerId === selection.providerId) setProviderIntent(selection, previousIntent)
    else if (origin === 'restored') setProviderIntent(selection, 'restored')
  }
  // A reselected first turn already has a session ID but no confirmed owner.
  const replacingDraft = previousIntent === 'rejected' ||
    (typeof previousIntent === 'object' && previousIntent.draftVersion !== undefined)
  if (origin === 'draft' || (origin === 'session' && replacingDraft)) pinDraftProvider(selection, provider)
}

function normalizeSelections(
  selections: Record<string, RuntimeSelection & { draftProviderVersion?: unknown }>,
): { selections: Record<string, RuntimeSelection>; changedKeys: string[] } {
  const changedKeys: string[] = []
  const normalized: Record<string, RuntimeSelection> = {}
  for (const [key, stored] of Object.entries(selections)) {
    const { draftProviderVersion: draftVersion, ...selection } = stored
    const next = isSideChatSession(key) ? null : normalizeSelection(selection)
    if (next !== selection) changedKeys.push(key)
    if (!next) continue
    if (draftVersion !== undefined) {
      // An unversioned account selected in this release is distinct from an
      // old selection that never recorded whether it belonged to an account.
      const version = readDraftProviderVersion(draftVersion)
      setProviderIntent(next, version ? { binding: null, draftVersion: version } : 'rejected')
      markRuntimePending(next)
    } else if (next.providerId) {
      setProviderIntent(next, 'restored')
    }
    normalized[key] = next
  }
  return { selections: normalized, changedKeys }
}

function matchesSelection(current: RuntimeSelection | null | undefined, selection: RuntimeSelection): boolean {
  return current?.providerId === selection.providerId &&
    current.modelId === selection.modelId &&
    current.effortLevel === selection.effortLevel &&
    sameRuntimeModes(current, selection)
}

function readSelections(key: string) {
  if (key === STORAGE_KEY) return readSessionRuntimePreference(localStorage)
  return {
    current: localStorage.getItem(key),
    legacy: null,
    writable: isSupportedDesktopSchema(readDesktopPersistenceVersion(localStorage)),
  }
}

function loadSelections(): Record<string, RuntimeSelection> {
  if (!activeStorageKey || typeof localStorage === 'undefined') return {}
  try {
    const { current, legacy, writable } = readSelections(activeStorageKey)
    const raw = current ?? legacy
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, RuntimeSelection>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || 'version' in parsed || 'schemaVersion' in parsed) return {}
    const normalized = normalizeSelections(parsed)
    if (writable && current !== null && normalized.changedKeys.length) {
      persistSelections(normalized.selections, normalized.changedKeys)
    }
    const unscoped = normalized.selections[DRAFT_RUNTIME_SELECTION_KEY]
    if (activePhone && unscoped) {
      const draft = activePhone.newDraft
      const key = draftRuntimeKey(draft ? draft.origin ?? draft.workDir ?? '' : activePhone.projectRoot ?? '')
      if (!normalized.selections[key]) {
        normalized.selections[key] = unscoped
        delete normalized.selections[DRAFT_RUNTIME_SELECTION_KEY]
        if (writable) persistSelections(normalized.selections, [key], DRAFT_RUNTIME_SELECTION_KEY)
      }
    }
    return normalized.selections
  } catch {
    return {}
  }
}

function persistSelections(
  selections: Record<string, RuntimeSelection>, keys: string[], movedFrom?: string, settling?: RuntimeSelection,
): boolean {
  if (!activeStorageKey) return true
  if (activePhone && (!activePhone.connected || activePhone !== getPhoneWorkspace())) return false
  if (typeof localStorage === 'undefined') return false
  try {
    const { current, legacy, writable } = readSelections(activeStorageKey)
    if (!writable) return false
    const previous = JSON.parse(current ?? legacy ?? '{}')
    if (!previous || typeof previous !== 'object' || Array.isArray(previous)) return false
    // This store predates versioned envelopes. A new top-level format must
    // survive opening an older desktop without being rewritten as sessions.
    if ('schemaVersion' in previous || 'version' in previous) return false
    const updated = new Map(Object.entries(previous))
    for (const key of keys) {
      const selection = selections[key]
      if (!selection || isSideChatSession(key)) {
        updated.delete(key)
        continue
      }
      let stored = previous[key] ?? {}
      const intent = getProviderIntent(selection)
      // A refusal must survive a reconnect until the user chooses again.
      const draftVersion = typeof intent === 'object' ? intent.draftVersion
        : intent === 'rejected' && stored.draftProviderVersion !== undefined ? null : undefined
      if (settling) {
        const pending = getProviderIntent(settling)
        if (typeof pending !== 'object' || stored.draftProviderVersion !== pending.draftVersion ||
            !matchesSelection(stored, settling)) return false
      }
      const source = movedFrom === undefined ? undefined : previous[movedFrom]
      // Pre-version drafts acquire their first marker at submission time.
      if (movedFrom !== undefined && source &&
          (source.draftProviderVersion === undefined || source.draftProviderVersion === draftVersion) &&
          matchesSelection(normalizeSelection(source), selection)) {
        stored = { ...source, ...stored }
        updated.delete(movedFrom)
      }
      const { providerId: _provider, modelId: _model, effortLevel: _effort, draftProviderVersion: _version,
        openAIFastMode: _oauth, claudeFastMode: _fast, ultracode: _ultra, ...extensions } = stored
      updated.set(key, {
        providerId: selection.providerId, modelId: selection.modelId, effortLevel: selection.effortLevel,
        ...readRuntimeModes(selection), ...extensions, draftProviderVersion: draftVersion,
      })
    }
    localStorage.setItem(activeStorageKey, JSON.stringify(Object.fromEntries(updated)))
    return true
  } catch {
    return false
  }
}

export const useSessionRuntimeStore = create<SessionRuntimeStore>((set) => ({
  selections: loadSelections(),

  setSelection: (key, selection) =>
    set((state) => {
      const normalized = normalizeSelection(selection)
      const selections = { ...state.selections }
      if (normalized) {
        rememberProvider(normalized, selections[key], isDraftRuntimeKey(key) ? 'draft' : 'session')
        markRuntimePending(normalized)
        selections[key] = normalized
      } else delete selections[key]
      persistSelections(selections, [key])
      return { selections }
    }),

  clearSelection: (key) =>
    set((state) => {
      if (!(key in state.selections)) return state
      const { [key]: _removed, ...rest } = state.selections
      persistSelections(rest, [key])
      return { selections: rest }
    }),

  moveSelection: (fromKey, toKey) =>
    set((state) => {
      const selection = state.selections[fromKey]
      if (!selection) return state
      if (isDraftRuntimeKey(fromKey)) markRuntimePending(selection)
      const selections = { ...state.selections, [toKey]: selection }
      if (fromKey !== toKey && !isSideChatSession(toKey) && persistSelections(selections, [toKey], fromKey)) {
        delete selections[fromKey]
      }
      return { selections }
    }),

  settleSelection: (key) => {
    let settled: RuntimeSelection | undefined
    set((state) => {
      const current = state.selections[key]
      settled = current
      if (!current || !pendingRuntimes.has(current)) return state
      // A new identity invalidates requests started before confirmation/failure.
      settled = inheritProviderIntent(current, { ...current })
      const selections = { ...state.selections, [key]: settled }
      const intent = getProviderIntent(current)
      if (typeof intent === 'object' && intent.binding && intent.draftVersion !== undefined && !isDraftRuntimeKey(key)) {
        // The session metadata now owns the account check across restarts.
        setProviderIntent(settled, { binding: intent.binding })
        persistSelections(selections, [key], undefined, current)
      }
      return { selections }
    })
    return settled
  },

  syncFromSessions: (sessions, startedWith) =>
    set((state) => {
      if (startedWith && !ownerSnapshots.has(startedWith)) return state
      let selections = state.selections
      const changedKeys: string[] = []
      for (const session of sessions) {
        const current = selections[session.id]
        if (startedWith && startedWith[session.id] !== current) continue
        const intent = current && getProviderIntent(current)
        const pending = current && pendingRuntimes.has(current)
        if (intent === 'rejected') continue
        if (pending && intent === 'restored') {
          // A list can arrive between the host's write and its numbered reply.
          // Keep the request owner, but honor evidence that rules out fallback.
          if (session.runtimePreserveProvider && (!session.runtimeProviderId?.trim() || session.runtimeProviderId === current.providerId)) {
            setProviderIntent(current, 'protected')
          }
          continue
        }
        if (session.runtimePreserveProvider && !session.runtimeProviderId?.trim()) {
          if (pending) continue
          // An incomplete account record cannot become an implicit default
          // or a Claude Official selection. Leave the original storage alone.
          const blocked = current ? { ...current } : { providerId: null, modelId: session.runtimeModelId ?? '' }
          setProviderIntent(blocked, 'rejected')
          if (selections === state.selections) selections = { ...state.selections }
          selections[session.id] = blocked
          continue
        }
        if (session.runtimeProviderId === undefined || (!session.runtimeModelId && !session.runtimeProviderId)) continue
        // Older launches may only name the provider. Resolve its main slot
        // after hydration, without saving a guessed model or the global default.
        const sameProvider = current?.providerId === session.runtimeProviderId
        if (!session.runtimeModelId && sameProvider && current?.modelId && !session.runtimePreserveProvider) continue
        const selection = normalizeSelection({
          providerId: session.runtimeProviderId,
          modelId: session.runtimeModelId || (sameProvider && current?.modelId) || '',
          ...(session.effortLevel ? { effortLevel: session.effortLevel } : {}),
          ...(current?.providerId === session.runtimeProviderId && current.modelId === session.runtimeModelId
            ? readRuntimeModes(current) : {}),
          ...readRuntimeModes(session),
        })
        const matchesCurrent = selection && matchesSelection(current, selection)
        // A matching session list cannot authorize a queued write on this socket.
        // A correction to a different account must wait for an explicit choice.
        const protectedChoice = typeof intent === 'object' || intent === 'protected'
        if (protectedChoice && (pending || !sameProvider)) continue
        if (protectedChoice && current?.modelId && current.modelId !== selection?.modelId) {
          // A metadata refresh cannot silently replace a retired manual choice.
          const provider = useProviderStore.getState().providers.find(entry => entry.id === current.providerId)
          if (!provider || !canUseProviderSelection(current, provider)) continue
        }
        if (pending && !matchesCurrent) continue
        if (!selection) {
          if (!(session.id in selections)) continue
          if (selections === state.selections) selections = { ...state.selections }
          delete selections[session.id]
          changedKeys.push(session.id)
          continue
        }
        const gainedMarker = (session.runtimePreserveProvider === true && !protectedChoice) ||
          (session.runtimePreserveProvider === false && intent === 'restored')
        if (matchesCurrent && !pending && !gainedMarker) continue
        if (selections === state.selections) selections = { ...state.selections }
        if (current && protectedChoice) inheritProviderIntent(current, selection)
        rememberProvider(selection, current, 'restored')
        if (session.runtimePreserveProvider && typeof getProviderIntent(selection) !== 'object') {
          setProviderIntent(selection, 'protected')
        } else if (session.runtimePreserveProvider === false && getProviderIntent(selection) === 'restored') {
          setProviderIntent(selection, 'ordinary')
        }
        selections[session.id] = selection
        if (selection.modelId) changedKeys.push(session.id)
      }
      if (selections === state.selections) return state
      if (changedKeys.length) persistSelections(selections, changedKeys)
      return { selections }
    }),
}))

// A missing id compares equal in two empty snapshots, including after A → B → A.
let ownerSnapshots = new WeakSet([useSessionRuntimeStore.getState().selections])
useSessionRuntimeStore.subscribe(({ selections }) => ownerSnapshots.add(selections))

export function setSessionRuntimeOwner(owner: SessionRuntimeOwner) {
  const previous = activeStorageKey
  const previousPhone = activePhone
  activePhone = owner === 'phone' ? getPhoneWorkspace() : null
  if (owner === 'desktop') activeStorageKey = STORAGE_KEY
  else if (owner === 'phone') {
    // Bootstrap installs the device's preference mirror after welcome. Never load the shared asset origin.
    activeStorageKey = activePhone?.connected && !isLocalStoragePersistent() ? STORAGE_KEY : null
  } else if (owner === 'disconnected') activeStorageKey = null
  else activeStorageKey = `${STORAGE_KEY}:${owner}`
  ownerSnapshots = new WeakSet()
  if (previous !== activeStorageKey || previousPhone !== activePhone) resetProviderIntents()
  // Renewing a credential invalidates outstanding lists, but keeps pending model choices.
  const selections = activeStorageKey && previous === activeStorageKey && previousPhone === activePhone
    ? { ...useSessionRuntimeStore.getState().selections }
    : loadSelections()
  useSessionRuntimeStore.setState({ selections })
}
