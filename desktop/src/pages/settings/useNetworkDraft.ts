import { useId, useLayoutEffect, useRef, useState } from 'react'

import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { useTranslation } from '@/i18n'
import { NETWORK_TIMEOUT_MAX_SECONDS, useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import type { NetworkProxySettings } from '@/types/settings'
import { isValidHttpProxyUrl } from './shared'

export const NETWORK_TIMEOUT_MIN_SECONDS = 30

type NetworkDraft = {
  proxy?: NetworkProxySettings
  timeout?: { input: string; seconds: number }
  saving?: boolean
  saveError?: string
}

function parseSeconds(input: string) {
  const seconds = Number(input)
  return /^\d+$/.test(input) && seconds >= NETWORK_TIMEOUT_MIN_SECONDS && seconds <= NETWORK_TIMEOUT_MAX_SECONDS
    ? seconds
    : null
}

export function useNetworkDraft() {
  const t = useTranslation()
  const network = useSettingsStore(state => state.network)
  const pending = useSettingsStore(state => state.networkPending)
  const setNetwork = useSettingsStore(state => state.setNetwork)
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

  const proxy = draft.proxy ?? network.proxy
  const url = proxy.mode === 'manual' ? proxy.url.trim() : ''
  const proxyError = proxy.mode === 'manual' && !url
    ? t('settings.general.networkProxyUrlRequired')
    : proxy.mode === 'manual' && !isValidHttpProxyUrl(url, true)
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
    proxy.mode !== network.proxy.mode || url !== network.proxy.url
  const canSave = dirty && !pending && !proxyError && !timeoutError && !draft.saving

  function changeProxy(patch: Partial<NetworkProxySettings>) {
    setDraft(current => ({ ...current, proxy: { ...proxy, ...patch }, saveError: undefined }))
  }

  function changeTimeout(value: string) {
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
    setDraft({ ...draft, saving: true, saveError: undefined })
    try {
      await setNetwork({ aiRequestTimeoutMs, proxy: { mode: proxy.mode, url } })
      if (owner.aborted || !mounted.current) return
      // Clear only the edits that were submitted. Either field can change during the PUT.
      setDraft(current => ({
        proxy: current.proxy === draft.proxy ? undefined : current.proxy,
        timeout: current.timeout === draft.timeout ? undefined : current.timeout,
      }))
      addToast({ type: 'success', message: t('settings.general.networkSaved') })
    } catch (error) {
      if (owner.aborted || !mounted.current) return
      const saveError = error instanceof Error ? error.message : String(error)
      setDraft(current => ({ ...current, saving: false, saveError }))
    }
  }

  return {
    proxy, proxyError, changeProxy, pending,
    timeout: { input, seconds, error: timeoutError, change: changeTimeout, step: stepTimeout },
    save, canSave, saving: draft.saving, saveError: draft.saveError, saveErrorId: draft.saveError ? saveErrorId : undefined,
  }
}
