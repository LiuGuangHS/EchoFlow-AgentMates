import { useEffect, useRef, useState } from 'react'
import { Modal } from '@/components/ui/Modal'
import { Button } from '@/components/ui/Button'
import { t as translate, useTranslation } from '../../i18n'
import { useProviderStore } from '../../stores/providerStore'
import { useUIStore } from '../../stores/uiStore'
import { importConfig } from '../../lib/configImport'
import { getDesktopHost, type DesktopConfigImport } from '../../lib/desktopHost'
import { whenDesktopServerReady } from '../../lib/desktopRuntime'
import type { ShareableConfig } from '../../types/configShare'

interface ConfigImportModalProps {
  open: boolean
  onClose: () => void
  config: ShareableConfig
  apiKey?: string
  isCurrent?: () => boolean
  waitForRead?: () => Promise<void>
}

export function ConfigImportModal({
  open, onClose, config, apiKey, isCurrent = () => true, waitForRead,
}: ConfigImportModalProps) {
  const t = useTranslation()
  const addToast = useUIStore(state => state.addToast)
  const [importing, setImporting] = useState(false)
  const submitting = useRef(false)

  const handleImport = async () => {
    if (submitting.current || !isCurrent()) return
    submitting.current = true
    setImporting(true)
    try {
      // A link can open the app straight into this dialog, before any page has
      // loaded providers; skipping existing ones needs the real list.
      const store = useProviderStore.getState()
      if (!store.hasLoadedProviders) await store.fetchProviders()
      const { providers, createProvider, hasLoadedProviders } = useProviderStore.getState()
      if (!hasLoadedProviders) throw new Error('Providers could not be loaded')
      const result = await importConfig(config, {
        providers,
        async createProvider(input) {
          if (!isCurrent()) await waitForRead?.()
          if (!isCurrent()) throw new Error('Import superseded')
          return createProvider(input)
        },
      }, { apiKey })
      if (!isCurrent()) await waitForRead?.()
      if (!isCurrent()) return
      const message = result.skipped > 0
        ? `${t('configImport.success')} ${t('configImport.skippedExisting', { count: result.skipped })}`
        : t('configImport.success')
      addToast({ message, type: 'success' })
      onClose()
    } catch {
      if (!isCurrent()) await waitForRead?.()
      if (isCurrent()) addToast({ message: t('configImport.error'), type: 'error' })
    } finally {
      submitting.current = false
      setImporting(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title={t('configImport.title')}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div style={{ fontSize: '14px', color: 'var(--color-text-secondary)' }}>
          <div>{t('configImport.source')}: {config.source}</div>
          <div>{t('configImport.timestamp')}: {new Date(config.timestamp).toLocaleString()}</div>
        </div>

        <div>
          <div style={{ fontWeight: 600, marginBottom: '8px' }}>{t('configImport.willImport')}</div>
          <div style={{ fontSize: '14px', fontWeight: 500, marginBottom: '4px' }}>
            {t('configImport.providers', { count: config.config.providers.length })}
          </div>
          <ul style={{ marginLeft: '20px', fontSize: '13px', color: 'var(--color-text-secondary)' }}>
            {config.config.providers.map((provider, index) => (
              <li key={`${provider.name}-${index}`}>{provider.name}</li>
            ))}
          </ul>
        </div>

        {!apiKey && <div style={{
          padding: '12px',
          backgroundColor: 'var(--color-warning-container)',
          border: '1px solid var(--color-warning)',
          borderRadius: '8px',
          fontSize: '13px',
        }}>
          ⚠️ {t('configImport.manualConfig')}
          <ul style={{ marginLeft: '20px', marginTop: '4px' }}>
            <li>{t('configImport.apiKeyRequired')}</li>
          </ul>
        </div>}

        <div style={{ display: 'flex', gap: '12px', justifyContent: 'flex-end', marginTop: '8px' }}>
          <Button variant="secondary" onClick={onClose} disabled={importing}>
            {t('configImport.cancel')}
          </Button>
          <Button onClick={handleImport} disabled={importing}>
            {importing ? t('configImport.importing') : t('configImport.import')}
          </Button>
        </div>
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
        if (!next || 'invalid' in next) {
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
          id, config: next.config, apiKey: next.apiKey, isCurrent,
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
    return () => {
      cancelled = true
      finishRead()
      unlisten?.()
    }
  }, [addToast])

  if (!pending) return null
  const { id, ...props } = pending
  return <ConfigImportModal key={id} open {...props} />
}
