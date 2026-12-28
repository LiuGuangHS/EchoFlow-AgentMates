import { create } from 'zustand'
import { readSessionRuntimePreference } from '../lib/persistenceMigrations'
import { isSideChatSession } from '../lib/sideChatSessions'
import type { RuntimeSelection } from '../types/runtime'
import type { SessionListItem } from '../types/session'
import {
  GROK_OFFICIAL_DEFAULT_MODEL_ID,
  GROK_OFFICIAL_MODELS,
  GROK_OFFICIAL_PROVIDER_ID,
} from '../constants/grokOfficialProvider'
import { normalizeRuntimeSelection } from '../lib/runtimeSelection'
import { readRuntimeModes, sameRuntimeModes } from '../../../src/shared/runtimeModes'

const STORAGE_KEY = 'agentmates-session-runtime'
// Session-list metadata can lag behind runtime changes or arrive out of order.
// Protect local choices until the server confirms them. Object identity also
// lets callers discard list responses started before a choice/confirmation.
// This transient state follows moveSelection without changing persisted JSON.
const pendingRuntimes = new WeakSet<RuntimeSelection>()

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

type SessionRuntimeStore = {
  selections: Record<string, RuntimeSelection>
  setSelection: (key: string, selection: RuntimeSelection) => void
  clearSelection: (key: string) => void
  moveSelection: (fromKey: string, toKey: string) => void
  settleSelection: (key: string) => void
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

function normalizeSelections(
  selections: Record<string, RuntimeSelection>,
): { selections: Record<string, RuntimeSelection>; changed: boolean } {
  let changed = false
  const normalized: Record<string, RuntimeSelection> = {}
  for (const [key, selection] of Object.entries(selections)) {
    if (isSideChatSession(key)) {
      changed = true
      continue
    }
    const next = normalizeSelection(selection)
    if (!next) {
      changed = true
      continue
    }
    if (next !== selection) changed = true
    normalized[key] = next
  }
  return { selections: normalized, changed }
}

function matchesSelection(current: RuntimeSelection | null | undefined, selection: RuntimeSelection): boolean {
  return current?.providerId === selection.providerId &&
    current.modelId === selection.modelId &&
    current.effortLevel === selection.effortLevel &&
    sameRuntimeModes(current, selection)
}

function loadSelections(): Record<string, RuntimeSelection> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const { current, legacy, writable } = readSessionRuntimePreference(localStorage)
    const raw = current ?? legacy
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, RuntimeSelection>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || 'version' in parsed || 'schemaVersion' in parsed) return {}
    const normalized = normalizeSelections(parsed)
    if (writable && current !== null && normalized.changed) {
      persistSelections(normalized.selections, Object.keys(parsed).filter(key => parsed[key] !== normalized.selections[key]))
    }
    return normalized.selections
  } catch {
    return {}
  }
}

function persistSelections(selections: Record<string, RuntimeSelection>, keys: string[], movedFrom?: string): boolean {
  if (typeof localStorage === 'undefined') return false
  try {
    const { current, legacy, writable } = readSessionRuntimePreference(localStorage)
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
      const source = movedFrom === undefined ? undefined : previous[movedFrom]
      if (movedFrom !== undefined && source && matchesSelection(normalizeSelection(source), selection)) {
        stored = { ...source, ...stored }
        updated.delete(movedFrom)
      }
      const { providerId: _provider, modelId: _model, effortLevel: _effort,
        openAIFastMode: _oauth, claudeFastMode: _fast, ultracode: _ultra, ...extensions } = stored
      updated.set(key, { ...selection, ...extensions })
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(updated)))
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
        pendingRuntimes.add(normalized)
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
      if (fromKey === DRAFT_RUNTIME_SELECTION_KEY) pendingRuntimes.add(selection)
      const selections = { ...state.selections, [toKey]: selection }
      if (fromKey !== toKey && !isSideChatSession(toKey) && persistSelections(selections, [toKey], fromKey)) {
        delete selections[fromKey]
      }
      return { selections }
    }),

  settleSelection: (key) =>
    set((state) => {
      const current = state.selections[key]
      if (!current || !pendingRuntimes.has(current)) return state
      // A new identity invalidates requests started before confirmation/failure.
      return { selections: { ...state.selections, [key]: { ...current } } }
    }),

  syncFromSessions: (sessions, startedWith) =>
    set((state) => {
      let selections = state.selections
      const changedKeys: string[] = []
      for (const session of sessions) {
        const current = selections[session.id]
        if (startedWith && startedWith[session.id] !== current) continue
        if (!session.runtimeModelId || session.runtimeProviderId === undefined) continue
        const selection = normalizeSelection({
          providerId: session.runtimeProviderId,
          modelId: session.runtimeModelId,
          ...(session.effortLevel ? { effortLevel: session.effortLevel } : {}),
          ...(current?.providerId === session.runtimeProviderId && current.modelId === session.runtimeModelId
            ? readRuntimeModes(current) : {}),
          ...readRuntimeModes(session),
        })
        const matchesCurrent = selection && matchesSelection(current, selection)
        const pending = current && pendingRuntimes.has(current)
        if (pending && !matchesCurrent) continue
        if (!selection) {
          if (!(session.id in selections)) continue
          if (selections === state.selections) selections = { ...state.selections }
          delete selections[session.id]
          changedKeys.push(session.id)
          continue
        }
        if (matchesCurrent && !pending) {
          continue
        }
        if (selections === state.selections) selections = { ...state.selections }
        selections[session.id] = selection
        changedKeys.push(session.id)
      }
      if (selections === state.selections) return state
      persistSelections(selections, changedKeys)
      return { selections }
    }),
}))
