import { useId, useLayoutEffect, useRef, useState } from 'react'

import { MIN_AI_REQUEST_TIMEOUT_MS } from '../../../../src/shared/networkSettings'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { useTranslation } from '@/i18n'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { NETWORK_TIMEOUT_MAX_SECONDS, useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import type { NetworkProxySettings, WebSearchSettings } from '@/types/settings'
import { canOpenPhoneSettingsTab } from '../SettingsCatalog'
import { isValidHttpProxyUrl } from './shared'

export const NETWORK_TIMEOUT_MIN_SECONDS = MIN_AI_REQUEST_TIMEOUT_MS / 1000

type NetworkDraft = {
  proxy?: NetworkProxySettings
  timeout?: { input: string; seconds: number }
  saving?: boolean
  saveError?: string
  webSearch?: WebSearchSettings
  savingWebSearch?: boolean
}

function parseSeconds(input: string) {
  const seconds = Number(input)
  return /^\d+$/.test(input) && seconds >= NETWORK_TIMEOUT_MIN_SECONDS && seconds <= NETWORK_TIMEOUT_MAX_SECONDS
    ? seconds
    : null
}

// Keep only edited fields so a refresh can still supply the other provider keys.
function searchEdits(values: WebSearchSettings, saved: WebSearchSettings) {
  const edits = { ...values }
  for (const key of Object.keys(edits) as Array<keyof WebSearchSettings>) {
    if (edits[key] === saved[key]) delete edits[key]
  }
  return edits
}

export function useNetworkDraft() {
  const t = useTranslation()
  const workspace = getPhoneWorkspace()
  const phone = !!workspace
  const paired = !!workspace && !canOpenPhoneSettingsTab('network', workspace)
  const network = useSettingsStore(state => state.network)
  const pending = useSettingsStore(state => state.networkPending) || paired
  const setNetwork = useSettingsStore(state => state.setNetwork)
  const webSearch = useSettingsStore(state => state.webSearch)
  const setWebSearch = useSettingsStore(state => state.setWebSearch)
  const skipWebFetchPreflight = useSettingsStore(state => state.skipWebFetchPreflight)
  const setSkipWebFetchPreflight = useSettingsStore(state => state.setSkipWebFetchPreflight)
  const addToast = useUIStore(state => state.addToast)
  const saveErrorId = useId()
  const [draft, setDraft] = useState<NetworkDraft>({})
  const owner = connectionSignal()
  const mounted = useRef(false)

  useLayoutEffect(() => {
    mounted.current = true
    const unsubscribe = subscribeConnection(() => setDraft({}))
    return () => {
      mounted.current = false
      unsubscribe()
    }
  }, [])

  const proxyModes = [
    {
      value: 'direct',
      label: t('settings.general.networkProxyModeDirect'),
      description: t('settings.general.networkProxyModeDirectDescription'),
    },
    {
      value: 'system',
      label: t('settings.general.networkProxyModeSystem'),
      description: t('settings.general.networkProxyModeSystemDescription'),
    },
    {
      value: 'manual',
      label: t('settings.general.networkProxyModeManual'),
      description: t('settings.general.networkProxyModeManualDescription'),
    },
  ] as const
  const proxy = draft.proxy ?? network.proxy
  const manual = !phone && proxy.mode === 'manual'
  const url = manual ? proxy.url.trim() : ''
  const proxyError = manual && !url
    ? t('settings.general.networkProxyUrlRequired')
    : manual && !isValidHttpProxyUrl(url, true)
      ? t('settings.general.networkProxyUrlInvalid')
      : undefined
  const seconds = draft.timeout?.seconds ?? Math.round(network.aiRequestTimeoutMs / 1000)
  const input = draft.timeout?.input ?? String(seconds)
  const timeoutError = input === ''
    ? t('settings.general.networkTimeoutRequired')
    : parseSeconds(input) === null
      ? t('settings.general.networkTimeoutRange', { min: NETWORK_TIMEOUT_MIN_SECONDS, max: NETWORK_TIMEOUT_MAX_SECONDS })
      : undefined
  const aiRequestTimeoutMs = draft.timeout ? seconds * 1000 : network.aiRequestTimeoutMs
  const dirty = aiRequestTimeoutMs !== network.aiRequestTimeoutMs ||
    (!phone && (proxy.mode !== network.proxy.mode || url !== network.proxy.url))
  const timeoutLocked = pending || (phone && !!draft.saving)
  const canSave = dirty && !pending && !proxyError && !timeoutError && !draft.saving

  function changeProxy(patch: Partial<NetworkProxySettings>) {
    if (phone || pending || owner.aborted) return
    setDraft(current => ({
      ...current,
      proxy: { ...(current.proxy ?? network.proxy), ...patch },
      saveError: undefined,
    }))
  }

  function changeTimeout(value: string) {
    if (timeoutLocked || owner.aborted) return
    // Keep invalid text for correction. Only a whole, in-range value moves the step base.
    const timeout = { input: value, seconds: parseSeconds(value) ?? seconds }
    setDraft(current => ({ ...current, timeout, saveError: undefined }))
  }

  function stepTimeout(delta: number) {
    const next = seconds + delta
    changeTimeout(String(Math.min(Math.max(next, NETWORK_TIMEOUT_MIN_SECONDS), NETWORK_TIMEOUT_MAX_SECONDS)))
  }

  async function save() {
    if (!canSave || owner.aborted) return
    setDraft(current => ({ ...current, saving: true, saveError: undefined }))
    try {
      await setNetwork({ aiRequestTimeoutMs, proxy: phone ? network.proxy : { mode: proxy.mode, url } })
      if (owner.aborted || !mounted.current) return
      // Clear only the edits that were submitted. Either field can change during the PUT.
      setDraft(current => ({
        ...current,
        saving: false,
        proxy: current.proxy === draft.proxy ? undefined : current.proxy,
        timeout: current.timeout === draft.timeout ? undefined : current.timeout,
      }))
      addToast({ type: 'success', message: t('settings.general.networkSaved') })
    } catch (error) {
      if (owner.aborted || !mounted.current) return
      const saveError = phone ? t('publicAccess.genericError') : error instanceof Error ? error.message : String(error)
      setDraft(current => ({ ...current, saving: false, saveError }))
    }
  }

  function changePreflight(enabled: boolean) {
    if (!pending && !owner.aborted) void setSkipWebFetchPreflight(enabled)
  }

  const webSearchDraft: WebSearchSettings = phone || pending ? {} : { ...webSearch, ...draft.webSearch }
  const webSearchDirty = !phone && !pending && !draft.savingWebSearch &&
    Object.keys(searchEdits(draft.webSearch ?? {}, webSearch)).length > 0

  function changeWebSearch(patch: WebSearchSettings) {
    if (phone || pending || owner.aborted) return
    setDraft(current => {
      const edits = { ...current.webSearch, ...patch }
      return { ...current, webSearch: current.savingWebSearch ? edits : searchEdits(edits, webSearch) }
    })
  }

  async function saveWebSearch() {
    if (!webSearchDirty || owner.aborted) return
    setDraft(current => ({ ...current, savingWebSearch: true }))
    await setWebSearch(webSearchDraft)
    if (owner.aborted || !mounted.current) return
    // The store resolves after either confirmation or rollback. Preserve edits
    // that still differ, including changes made while the request was pending.
    const saved = useSettingsStore.getState().webSearch
    setDraft(current => ({
      ...current,
      savingWebSearch: false,
      webSearch: searchEdits(current.webSearch ?? {}, saved),
    }))
  }

  return {
    phone, paired, pending, proxy, proxyModes, proxyError, changeProxy, timeoutLocked,
    timeout: { input: pending ? '' : input, seconds, error: timeoutError, change: changeTimeout, step: stepTimeout },
    skipWebFetchPreflight, changePreflight,
    webSearchDraft, changeWebSearch, webSearchDirty, saveWebSearch,
    save, canSave, saving: draft.saving, saveError: draft.saveError, saveErrorId: draft.saveError ? saveErrorId : undefined,
  }
}
