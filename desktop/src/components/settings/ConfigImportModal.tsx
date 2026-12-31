import { useEffect, useId, useRef, useState } from 'react'
import { createStore, useStore } from 'zustand'
import { ApiError } from '@/api/client'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { providersApi } from '@/api/providers'
import { Modal } from '@/components/ui/Modal'
import { Button } from '@/components/ui/Button'
import { Checkbox } from '@/components/ui/Checkbox'
import { t as translate, useTranslation } from '../../i18n'
import { useProviderStore } from '../../stores/providerStore'
import { useUIStore } from '../../stores/uiStore'
import { importConfig, providerIdentity } from '../../lib/configImport'
import { validateConfigPayload } from '../../lib/configShare'
import { getDesktopHost, type DesktopConfigImport } from '../../lib/desktopHost'
import { whenDesktopServerReady } from '../../lib/desktopRuntime'
import type { ShareableConfig } from '../../types/configShare'

const resultKeys = {
  importing: 'configImport.importing',
  imported: 'configImport.success',
  existing: 'settings.providers.ccSwitch.duplicateBadge',
  failed: 'configImport.failed',
  unknown: 'remoteHost.syncUnknown',
} as const

// An accepted write can precede its first appearance in a provider list.
type ImportStatus = keyof typeof resultKeys | 'accepted'
const createResults = () => createStore<Record<string, ImportStatus | undefined>>(() => ({}))

// Remounts and overlapping links share write outcomes for this connection only.
// Once the list reflects a write it handles deduplication on the next delivery.
const deliveries = new WeakMap<AbortSignal, { receipt?: number; results: ReturnType<typeof createResults> }>()

function deliveryResults(receipt?: number) {
  const owner = connectionSignal()
  const previous = deliveries.get(owner)
  if (previous && receipt !== undefined && previous.receipt === receipt) return previous.results
  const results = previous?.results ?? createResults()
  if (previous) {
    const known = new Set(useProviderStore.getState().providers.map(providerIdentity))
    const pending = Object.entries(results.getState()).filter(([identity, status]) =>
      status === 'importing' || ((status === 'unknown' || status === 'accepted') && !known.has(identity)))
    results.setState(Object.fromEntries(pending), true)
  }
  deliveries.set(owner, { receipt, results })
  return results
}

interface ConfigImportModalProps {
  open: boolean
  onClose: () => void
  config: ShareableConfig
  apiKey?: string
  isCurrent?: () => boolean
  waitForRead?: () => Promise<void>
  results?: ReturnType<typeof createResults>
}

export function ConfigImportModal({
  open, onClose, config, apiKey, isCurrent = () => true, waitForRead, results,
}: ConfigImportModalProps) {
  const t = useTranslation()
  const addToast = useUIStore(state => state.addToast)
  const { providers, hasLoadedProviders, isLoading, error, fetchProviders } = useProviderStore()
  const refreshErrorId = useId()
  const [progress] = useState(() => results ?? createResults())
  const outcomes = useStore(progress)
  const [excluded, setExcluded] = useState(new Set<number>())
  const [importing, setImporting] = useState(false)
  const submitting = useRef(false)
  const [owner] = useState(connectionSignal)
  const current = () => !owner.aborted && isCurrent()

  useEffect(() => {
    const store = useProviderStore.getState()
    if (open && !owner.aborted && !store.hasLoadedProviders && !store.isLoading) void store.fetchProviders()
  }, [open, owner])

  const known = new Set(providers.map(providerIdentity))
  const seen = new Set<string>()
  const rows = config.config.providers.map((provider, index) => {
    const identity = providerIdentity(provider)
    const result = outcomes[identity]
    const outcome = result === 'accepted' ? 'imported' : result
    const duplicate = seen.has(identity) || (known.has(identity) && outcome !== 'imported')
    seen.add(identity)
    const status = duplicate ? 'existing' : outcome
    const selectable = !status || status === 'failed'
    const checked = selectable ? !excluded.has(index) : status === 'imported' || status === 'importing'
    return { provider, identity, index, status, selectable, checked }
  })
  const selected = rows.filter(row => row.selectable && row.checked)
  const busy = importing || rows.some(row => row.status === 'importing')
  const ready = hasLoadedProviders && !isLoading && !error && !owner.aborted && !busy
  const unconfirmed = rows.some(row => row.status === 'unknown')

  const recordListed = () => {
    const listed = new Set(useProviderStore.getState().providers.map(providerIdentity))
    const results = progress.getState()
    const changes: Record<string, ImportStatus> = {}
    for (const { identity } of rows) {
      if (!listed.has(identity)) continue
      const status = results[identity]
      if (status === 'accepted') changes[identity] = 'imported'
      else if (!status || status === 'failed' || status === 'unknown') changes[identity] = 'existing'
    }
    if (Object.keys(changes).length) progress.setState(changes)
  }

  const refresh = async () => {
    if (owner.aborted) return
    await fetchProviders()
    if (!owner.aborted) recordListed()
  }

  const handleImport = async () => {
    if (!ready || !selected.length || submitting.current || !current()) return
    if (!validateConfigPayload(config).valid || (apiKey && rows.length !== 1)) {
      addToast({ message: t('configImport.invalidLink'), type: 'error' })
      onClose()
      return
    }
    submitting.current = true
    setImporting(true)
    try {
      recordListed()
      let failed = false
      let skipped = rows.filter(row => row.status === 'existing').length
      for (const { provider, identity } of selected) {
        if (!current()) await waitForRead?.()
        if (!current()) return
        const state = progress.getState()[identity]
        if (state === 'existing') skipped++
        if (state && state !== 'failed') continue
        progress.setState({ [identity]: 'importing' })
        try {
          const result = await importConfig(
            { ...config, config: { providers: [provider] } },
            {
              providers: useProviderStore.getState().providers,
              // Record the write before the list refresh. A stale list must
              // never turn a confirmed creation into another write.
              createProvider: async input => (await providersApi.create(input))?.provider,
            },
            { apiKey, requireReceipt: true },
          )
          progress.setState({ [identity]: result.imported ? 'accepted' : 'existing' })
          skipped += result.skipped
          if (result.skipped) continue
        } catch (err) {
          const refused = err instanceof ApiError && [400, 401, 403, 404, 405, 409, 422].includes(err.status)
          if (refused) {
            failed = true
            if (!current()) await waitForRead?.()
            progress.setState({ [identity]: current() ? 'failed' : undefined })
            continue
          }
          progress.setState({ [identity]: 'unknown' })
        }
        await refresh()
      }
      if (!current()) await waitForRead?.()
      if (!current()) return
      const saved = new Set(useProviderStore.getState().providers.map(providerIdentity))
      const unknown = rows.some(({ identity }) =>
        progress.getState()[identity] === 'unknown' && !saved.has(identity))
      if (failed || unknown) {
        addToast(unknown
          ? { message: t('remoteHost.syncUnknown'), type: 'warning' }
          : { message: t('configImport.error'), type: 'error' })
        return
      }
      const message = skipped > 0
        ? `${t('configImport.success')} ${t('configImport.skippedExisting', { count: skipped })}`
        : t('configImport.success')
      addToast({ message, type: 'success' })
      onClose()
    } finally {
      submitting.current = false
      setImporting(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title={t('configImport.title')} typography="interface" footer={(
      <>
        <Button variant="secondary" onClick={onClose} disabled={importing}>
          {t('configImport.cancel')}
        </Button>
        <Button onClick={handleImport} disabled={!ready || !selected.length}>
          {importing ? t('configImport.importing') : t('configImport.import')}
        </Button>
      </>
    )}>
      <div className="space-y-4 break-words text-sm">
        <div className="text-[var(--color-text-secondary)]">
          <div>{t('configImport.source')}: {config.source}</div>
          <div>{t('configImport.timestamp')}: {new Date(config.timestamp).toLocaleString()}</div>
        </div>

        <div>
          <h3 className="mb-2 font-semibold">{t('configImport.providers', { count: rows.length })}</h3>
          {isLoading && !importing && <p role="status">{t('common.loading')}</p>}
          {!isLoading && !importing && (error || unconfirmed) && (
            <div className="mb-2 flex items-center gap-2">
              <span id={refreshErrorId} role="alert">{t(unconfirmed ? 'remoteHost.syncUnknown' : 'configImport.failed')}</span>
              <Button variant="secondary" size="sm" aria-describedby={refreshErrorId} onClick={() => void refresh()}>
                {t(unconfirmed ? 'settings.adapters.channel.refresh' : 'common.retry')}
              </Button>
            </div>
          )}
          <div aria-live="polite">
            {rows.map(({ provider, index, status, selectable, checked }) => {
              const url = new URL(provider.baseUrl)
              return (
                <Checkbox
                  key={index}
                  containerClassName="min-h-11 break-all py-1"
                  label={provider.name}
                  description={[`${url.origin}${url.pathname}`, status && t(resultKeys[status])].filter(Boolean).join(' · ')}
                  checked={checked}
                  disabled={!ready || !selectable}
                  onChange={event => {
                    const next = new Set(excluded)
                    if (event.currentTarget.checked) next.delete(index)
                    else next.add(index)
                    setExcluded(next)
                  }}
                />
              )
            })}
          </div>
        </div>

        {!apiKey && (
          <p className="rounded-[var(--radius-md)] bg-[var(--color-warning-container)] p-3 text-[var(--color-on-warning-container)]">
            {t('configImport.needsApiKey')}
          </p>
        )}
      </div>
    </Modal>
  )
}

/** Shows the import dialog for `echoflowcode://` links the main process received. */
export function DeepLinkConfigImport() {
  const addToast = useUIStore(state => state.addToast)
  const [pending, setPending] = useState<(Omit<ConfigImportModalProps, 'open'> & { id: number }) | null>(null)

  useEffect(() => {
    const desktop = getDesktopHost()
    const host = desktop.configImport
    let unlisten: (() => void) | undefined
    let cancelled = false
    let sequence = 0
    let reading = false
    let resumeImport: (() => void) | undefined
    let activeId: number | undefined
    let lastReceipt: number | undefined

    // Only the latest read can resume the single submitted batch. Older IPC
    // responses may arrive after it or even after this view unmounts.
    const finishRead = () => {
      reading = false
      resumeImport?.()
      resumeImport = undefined
    }

    const pull = async () => {
      if (cancelled) return
      const id = ++sequence
      reading = true
      try {
        const next: (DesktopConfigImport & { receipt?: number }) | null =
          await (host.takeWithReceipt ? host.takeWithReceipt() : host.take())
        if (cancelled || id !== sequence) return
        finishRead()
        const receipt = next?.receipt
        if (receipt !== undefined && receipt === lastReceipt) return
        lastReceipt = receipt
        const acknowledge = () => receipt === undefined ? host.ack() : host.ack(receipt)
        if (!next || 'invalid' in next || !validateConfigPayload(next.config).valid ||
            (next.apiKey && next.config.config.providers.length !== 1)) {
          activeId = undefined
          setPending(null)
          if (next) {
            await acknowledge()
            if (!cancelled && id === sequence) {
              addToast({ message: translate('configImport.invalidLink'), type: 'error' })
            }
          }
          return
        }

        activeId = id
        const isCurrent = () => !cancelled && !reading && activeId === id
        setPending({
          id, config: next.config, apiKey: next.apiKey, isCurrent, results: deliveryResults(receipt),
          async waitForRead() {
            while (!cancelled && activeId === id && reading) {
              await new Promise<void>(resolve => { resumeImport = resolve })
            }
          },
          onClose() {
            if (!isCurrent()) return
            activeId = undefined
            setPending(null)
            void acknowledge().catch(() => {})
          },
        })
      } catch {
        if (cancelled || id !== sequence) return
        finishRead()
        activeId = undefined
        lastReceipt = undefined
        setPending(null)
        addToast({ message: translate('configImport.error'), type: 'error' })
      }
    }

    // The main process retains the link through startup and React remounts.
    const listen = async () => {
      if (desktop.isDesktop) await whenDesktopServerReady()
      if (cancelled) return
      const unsubscribe = await host.onPending(() => { void pull() })
      if (cancelled) return unsubscribe()
      unlisten = unsubscribe
      if (!sequence) await pull()
    }
    void listen().catch(() => {})
    const unsubscribeConnection = subscribeConnection(() => {
      if (sequence === 0) return
      sequence++
      activeId = undefined
      finishRead()
      setPending(null)
    })
    return () => {
      cancelled = true
      unsubscribeConnection()
      finishRead()
      unlisten?.()
    }
  }, [addToast])

  if (!pending) return null
  const { id, ...props } = pending
  return <ConfigImportModal key={id} open {...props} />
}
