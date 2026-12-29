import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { BrowserKind, BrowserStatus } from '../../../src/server/services/browserUseService'
import { api, ApiError } from '@/api/client'
import type { PublicAccessDevice } from '@/api/publicAccess'
import { SettingsBlock, SettingsGroup, SettingsPageHeader, SettingsRow, SettingsSection, SettingsSwitchRow } from '@/components/settings/SettingsSection'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ErrorState } from '@/components/ui/ErrorState'
import { IconButton } from '@/components/ui/IconButton'
import { LoadingState } from '@/components/ui/LoadingState'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { SelectField } from '@/components/ui/SelectField'
import { useTranslation } from '@/i18n'

const path = '/api/browser-use'
type Selection = NonNullable<BrowserStatus['systemBrowser']>
type Target = { driver: BrowserKind; systemBrowser?: Selection }
const products = { chrome: 'Google Chrome', edge: 'Microsoft Edge', chromium: 'Chromium' }
type Device = PublicAccessDevice & { browserSettings?: boolean }
type RemoteStatus = Pick<BrowserStatus, 'enabled' | 'revision' | 'driver'>

function isRemoteStatus(value: RemoteStatus | undefined): value is RemoteStatus {
  return typeof value?.enabled === 'boolean' && (value.driver === 'builtin' || value.driver === 'system') &&
    Number.isSafeInteger(value.revision) && value.revision >= 0
}

export function RemoteBrowserSettings() {
  const t = useTranslation()
  const [status, setStatus] = useState<RemoteStatus | 'loading' | 'hidden' | 'failed'>('loading')
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const fail = useCallback((error: unknown) => {
    const unavailable = error instanceof ApiError && [401, 403, 404].includes(error.status)
    setStatus(unavailable ? 'hidden' : 'failed')
  }, [])
  useEffect(() => {
    if (status !== 'loading') return
    const controller = new AbortController()
    const { signal } = controller
    void api.get<RemoteStatus>(path, { signal }).then(value => {
      if (!signal.aborted) setStatus(isRemoteStatus(value) ? value : 'hidden')
    }).catch(error => {
      if (!signal.aborted) fail(error)
    })
    return () => controller.abort()
  }, [status, fail])
  if (status === 'loading' || status === 'hidden') return null
  if (status === 'failed') return (
    <SettingsSection title={t('settings.browserUse.title')}>
      <ErrorState size="sm" title={t('settings.browserUse.error')} className="[&_button]:min-h-11 [&_button]:min-w-11"
        onRetry={() => setStatus('loading')} retryLabel={t('common.retry')} />
    </SettingsSection>
  )
  const save = async (enabled: boolean) => {
    if (busy) return
    if (enabled && !confirm) return setConfirm(true)
    setBusy(true)
    try {
      const saved = await api.put<RemoteStatus>(path, { enabled, revision: status.revision, confirmed: enabled })
      const acknowledged = isRemoteStatus(saved) && saved.enabled === enabled &&
        saved.driver === status.driver && saved.revision === status.revision + 1
      setStatus(acknowledged ? saved : 'failed')
    } catch (error) {
      fail(error)
    } finally {
      setBusy(false)
      setConfirm(false)
    }
  }
  const browser = t(status.driver === 'builtin' ? 'workspace.browser.use.builtin' : 'workspace.browser.use.system')
  return (
    <SettingsSection title={t('settings.browserUse.title')}>
      <SettingsGroup>
        <SettingsSwitchRow title={t('settings.browserUse.enable')} description={browser}
          checked={status.enabled} disabled={busy} onChange={enabled => void save(enabled)} />
      </SettingsGroup>
      <ConfirmDialog open={confirm} loading={busy} onClose={() => setConfirm(false)}
        title={t('settings.browserUse.consent', { browser })} body={t('settings.browserUse.access')}
        confirmLabel={t('common.enable')} cancelLabel={t('common.cancel')} confirmVariant="primary" onConfirm={() => save(true)} />
    </SettingsSection>
  )
}

export function BrowserUseSettings() {
  const t = useTranslation()
  const [status, setStatus] = useState<BrowserStatus>()
  const [confirm, setConfirm] = useState<Target | 'external'>()
  const [endpoint, setEndpoint] = useState('')
  const [devices, setDevices] = useState<Device[]>([])
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<'error' | 'incompatible'>()
  const request = useRef(0)
  const run = useCallback(async (operation: () => Promise<BrowserStatus>) => {
    const id = ++request.current
    setBusy(true)
    setFailed(undefined)
    try {
      const current = await operation()
      if (request.current === id) setStatus(current)
    } catch (error) {
      if (request.current === id) setFailed(error instanceof ApiError && error.status === 422 ? 'incompatible' : 'error')
    } finally {
      if (request.current === id) {
        setBusy(false)
        setConfirm(undefined)
      }
    }
  }, [])
  const load = useCallback(() => run(() => api.get<BrowserStatus>(path)), [run])
  useEffect(() => {
    void load()
    return () => { request.current++ }
  }, [load])
  const connected = status?.external?.state === 'connected' ? status.external : undefined
  useEffect(() => {
    if (!connected || busy || failed) return
    const timer = setTimeout(() => void load(), 3000)
    return () => clearTimeout(timer)
  }, [connected, busy, failed, load])
  useEffect(() => {
    if (!status || connected) return
    let active = true
    void api.get<{ devices: Device[] }>('/api/public-access').then(result => {
      if (active) setDevices(result.devices ?? [])
    }).catch(() => { if (active) setDevices([]) })
    return () => { active = false }
  }, [status, connected])

  const changeGrant = (id: string, enabled: boolean) => {
    if (busy || !status) return
    void run(async () => {
      await api.put('/api/public-access/browser-settings', { id, enabled, revision: status.revision })
      return api.get<BrowserStatus>(path)
    })
  }

  const connect = () => {
    if (!status || busy || confirm !== 'external') return
    return run(async () => {
      const next = await api.put<BrowserStatus>(path, { action: 'connect', endpoint: endpoint.trim(), confirmed: true, revision: status.revision })
      setEndpoint('')
      return next
    })
  }

  const submit = (enabled: boolean, target: Target) => {
    if (!status || busy) return
    return run(() => api.put<BrowserStatus>(path, {
      enabled, ...target, revision: status.revision, confirmed: enabled,
    }))
  }
  const save = (enabled: boolean, driver: BrowserKind, systemBrowser = status?.systemBrowser) => {
    const target = driver === 'system' && systemBrowser ? { driver, systemBrowser } : { driver }
    if (enabled) return setConfirm(target)
    return submit(false, target)
  }
  const label = (driver: BrowserKind) => t(driver === 'system' ? 'workspace.browser.use.system' : 'workspace.browser.use.builtin')
  const chosen = status?.driver ?? 'builtin'
  const selected = status?.systemBrowser ?? 'auto'
  const installed = status?.systemBrowsers ?? []
  const missing = selected !== 'auto' && !installed.includes(selected)
  const browser = confirm === 'external' ? t('settings.browserUse.testChrome')
    : confirm?.systemBrowser === 'auto' ? label('system') + ' · ' + t('settings.browserUse.auto')
    : confirm?.systemBrowser ? products[confirm.systemBrowser]
      : label(confirm?.driver ?? chosen)
  const hint = chosen === 'builtin' ? 'settings.browserUse.workspace'
    : status?.headless ? 'settings.browserUse.headless' : 'settings.browserUse.profile'

  return (
    <div className="min-w-0">
      <SettingsPageHeader title={t('settings.browserUse.title')} description={t('settings.browserUse.description')}
        action={<IconButton label={t('common.retry')} disabled={busy} onClick={() => void load()}
          icon={<RefreshCw size={16} strokeWidth={1.75} aria-hidden />} />} />
      {failed && (
        <ErrorState size="sm" title={t(failed === 'incompatible' ? 'settings.browserUse.incompatible' : 'settings.browserUse.error')}
          onRetry={() => void load()} retryLabel={t('common.retry')} />
      )}
      {!status && busy && <LoadingState label={t('common.loading')} />}
      {status && !connected && (
        <SettingsSection title={t('settings.browserUse.target')}>
          <SettingsGroup>
            <SettingsSwitchRow title={t('settings.browserUse.enable')} description={t('settings.browserUse.scope')}
              disabled={busy || (!status.enabled && !status.available[chosen])}
              checked={status.enabled} onChange={enabled => void save(enabled, chosen)} />
            <SettingsRow title={label(chosen)} description={status.available[chosen] ? t(hint) : t('settings.browserUse.unavailable')}>
              <SegmentedControl<BrowserKind> label={t('settings.browserUse.target')} value={chosen}
                onChange={driver => { if (driver !== chosen) void save(status.enabled, driver) }}
                items={(['builtin', 'system'] as const).map(driver => ({
                  value: driver, label: label(driver), disabled: busy || !status.available[driver],
                  title: !status.available[driver] ? t('settings.browserUse.unavailable') : undefined,
                }))} />
            </SettingsRow>
            {status.systemBrowsers && (chosen === 'system' || missing) && (
              <SettingsRow title={t('settings.browserUse.product')}
                description={t(missing ? 'settings.browserUse.missingProduct' : 'settings.browserUse.productScope')}>
                <SelectField<Selection> labelHidden label={t('settings.browserUse.product')}
                  value={selected} disabled={busy || !installed.length} size="sm"
                  onChange={value => void save(status.enabled, 'system', value)}
                  options={[
                    { value: 'auto', label: t('settings.browserUse.auto') },
                    ...(missing ? [{ value: selected, label: products[selected], disabled: true }] : []),
                    ...installed.map(value => ({ value, label: products[value] })),
                  ]} />
              </SettingsRow>
            )}
          </SettingsGroup>
        </SettingsSection>
      )}
      {status && (connected || !status.enabled) && (
        <SettingsSection title={t('settings.browserUse.testChrome')} description={t('settings.browserUse.testScope')}>
          <SettingsGroup>
            {connected ? (
              <SettingsRow title={t('settings.browserUse.connected')}>
                <Button variant="secondary" disabled={busy} onClick={() => void run(() => api.put<BrowserStatus>(path, {
                  action: 'disconnect', connectionId: connected.connectionId,
                }))}>{t('settings.browserUse.disconnect')}</Button>
              </SettingsRow>
            ) : (
              <SettingsBlock className="flex flex-col items-stretch gap-3">
                {status.external?.state === 'disconnected' && <div role="status">{t('settings.browserUse.disconnected')}</div>}
                <Input label={t('settings.browserUse.endpoint')} value={endpoint} disabled={busy}
                  placeholder={t('settings.browserUse.endpointExample')} autoComplete="off" spellCheck={false}
                  onChange={event => setEndpoint(event.target.value)} />
                <Button className="self-start" variant="secondary" disabled={busy || !endpoint.trim()}
                  onClick={() => setConfirm('external')}>{t('settings.browserUse.connect')}</Button>
              </SettingsBlock>
            )}
          </SettingsGroup>
        </SettingsSection>
      )}
      {status && !connected && devices.length > 0 && (
        <SettingsSection title={t('settings.browserUse.devices')} description={t('settings.browserUse.deviceScope')}>
          <SettingsGroup>
            {devices.map(device => (
              <SettingsSwitchRow key={device.id} title={device.name + ' · ' + device.id.slice(-6)}
                checked={!!device.browserSettings} disabled={busy || (!status.enabled && !device.browserSettings)}
                onChange={enabled => changeGrant(device.id, enabled)} />
            ))}
          </SettingsGroup>
        </SettingsSection>
      )}
      <ConfirmDialog open={!!confirm} loading={busy} onClose={() => setConfirm(undefined)}
        title={t('settings.browserUse.consent', { browser })}
        body={confirm === 'external' ? t('settings.browserUse.testConsent') : t('settings.browserUse.access')}
        confirmLabel={t('common.enable')} cancelLabel={t('common.cancel')}
        confirmVariant="primary" onConfirm={() => confirm === 'external' ? connect() : confirm && submit(true, confirm)} />
    </div>
  )
}
