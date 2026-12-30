import { PublicAccessSettings } from './PublicAccessSettings'
import { MobileAppInstall } from './MobileAppInstall'
import { useState, useEffect, useLayoutEffect, useMemo, useRef, useId } from 'react'
import QRCode from 'qrcode'
import { Copy, Eye, EyeOff, PowerOff, QrCode, RotateCw, Wifi, Globe } from 'lucide-react'
import { useSettingsStore } from '../../stores/settingsStore'
import { useTranslation } from '../../i18n'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { Input } from '@/components/ui/Input'
import { Button } from '@/components/ui/Button'
import { Badge } from '@/components/ui/Badge'
import { Switch } from '@/components/ui/Switch'
import { SegmentedControl, useSegmentedTabs } from '@/components/ui/SegmentedControl'
import {
  SettingsBlock,
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings/SettingsSection'
import { useUIStore } from '../../stores/uiStore'
import { isBrowserSafePort } from '../../lib/browserSafePort'
import { copyTextToClipboard } from '@/lib/clipboard'
import { getDesktopHost } from '@/lib/desktopHost'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'

/**
 * The H5 access panel: the settings tab that exposes the desktop app's built-in
 * server to a phone on the same network.
 *
 * Moved verbatim out of `Settings.tsx`, which had grown to 4639 lines holding seven
 * unrelated panels. This one comes out first because it is provably self-contained:
 * the eight URL/port helpers below have no other caller in that file, and the panel
 * shares no helper with any other panel — so relocating it cannot change behavior.
 */

function buildH5LaunchUrl(baseUrl: string | null, token: string | null): string | null {
  if (!baseUrl) return null

  try {
    const url = new URL(baseUrl)
    if (token) {
      url.searchParams.set('serverUrl', baseUrl)
      url.searchParams.set('h5Token', token)
    }
    return url.toString().replace(/\/$/, '')
  } catch {
    return token
      ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}serverUrl=${encodeURIComponent(baseUrl)}&h5Token=${encodeURIComponent(token)}`
      : baseUrl
  }
}

function isLanH5BaseUrl(url: URL): boolean {
  return url.protocol === 'http:' &&
    !!url.port &&
    (
      url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1' ||
      url.hostname.startsWith('10.') ||
      url.hostname.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(url.hostname) ||
      url.hostname.startsWith('169.254.')
    )
}

function extractH5AccessAddressDraft(baseUrl: string | null): string {
  if (!baseUrl) return ''

  try {
    const url = new URL(baseUrl)
    return isLanH5BaseUrl(url) ? url.hostname : baseUrl
  } catch {
    return baseUrl
  }
}

function extractHostnameFromUrl(value: string | null): string | null {
  if (!value) return null
  try {
    return new URL(value).hostname || null
  } catch {
    return null
  }
}

function extractH5AccessPort(baseUrl: string | null): string | null {
  if (!baseUrl) return null

  try {
    const url = new URL(baseUrl)
    return url.port || null
  } catch {
    return null
  }
}

// Mirrors the server-side fixedPort range (h5AccessService MIN/MAX_FIXED_PORT).
function parseH5FixedPortDraft(draft: string): number | null | 'invalid' {
  const trimmed = draft.trim()
  if (!trimmed) return null
  if (!/^\d{1,5}$/.test(trimmed)) return 'invalid'
  const port = Number(trimmed)
  return port >= 1024 && port <= 65535 && isBrowserSafePort(port) ? port : 'invalid'
}

// Mirrors the server-side disconnect grace range (h5AccessService
// MIN/MAX_DISCONNECT_GRACE_SECONDS). Empty = use the built-in 30s default.
function parseH5GraceDraft(draft: string): number | null | 'invalid' {
  const trimmed = draft.trim()
  if (!trimmed) return null
  if (!/^\d{1,5}$/.test(trimmed)) return 'invalid'
  const seconds = Number(trimmed)
  return seconds >= 5 && seconds <= 86400 ? seconds : 'invalid'
}

function buildH5PublicBaseUrlFromHostDraft(draft: string, currentBaseUrl: string | null): string | null {
  const trimmed = draft.trim()
  if (!trimmed) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed

  try {
    const current = currentBaseUrl ? new URL(currentBaseUrl) : null
    if (!current) return trimmed

    const port = current.port ? `:${current.port}` : ''
    const path = current.pathname === '/' ? '' : current.pathname.replace(/\/+$/, '')
    return `${current.protocol}//${trimmed}${port}${path}`
  } catch {
    return trimmed
  }
}

export function H5AccessSettings() {
  const {
    h5Access,
    h5AccessDiagnostics,
    h5AccessError,
    enableH5Access,
    disableH5Access,
    regenerateH5AccessToken,
    updateH5AccessSettings,
  } = useSettingsStore()
  const t = useTranslation()
  const [connectionMethod, setConnectionMethod] = useState<'lan' | 'remote'>(() => getDesktopHost().kind === 'electron' ? 'remote' : 'lan')
  const connectionTabs = useSegmentedTabs('lan', 'remote')
  const connectionMethodsId = useId()
  const connectionMethodsRef = useRef<HTMLDivElement>(null)
  const hostId = useId()
  const portId = useId()
  const currentPortId = useId()
  const graceId = useId()
  const errorId = useId()
  const addToast = useUIStore((s) => s.addToast)
  const owner = connectionSignal()
  const saved = {
    publicBaseUrl: extractH5AccessAddressDraft(h5Access.publicBaseUrl),
    fixedPort: String(h5Access.fixedPort ?? ''),
    disconnectGraceSeconds: String(h5Access.disconnectGraceSeconds ?? ''),
  }
  const [draft, setDraft] = useState<Partial<typeof saved>>({})
  const fields = { ...saved, ...draft }
  const [h5TokenVisible, setH5TokenVisible] = useState(false)
  const [h5EnableConfirmOpen, setH5EnableConfirmOpen] = useState(false)
  const [h5QrDataUrl, setH5QrDataUrl] = useState<string | null>(null)
  const [h5ActionRunning, setH5ActionRunning] = useState(false)
  const h5AccessUrl = h5Access.publicBaseUrl
  // The token is persisted server-side, so the QR code and copy actions stay
  // available across desktop restarts (issue #767).
  const h5Token = h5Access.token
  const h5LaunchUrl = useMemo(
    () => buildH5LaunchUrl(h5AccessUrl, h5Token),
    [h5AccessUrl, h5Token],
  )
  const h5ActivePort = h5AccessDiagnostics?.activePort != null
    ? String(h5AccessDiagnostics.activePort)
    : extractH5AccessPort(h5AccessUrl)
  const h5NextPublicBaseUrl = draft.publicBaseUrl === undefined
    ? h5Access.publicBaseUrl
    : buildH5PublicBaseUrlFromHostDraft(draft.publicBaseUrl, h5Access.publicBaseUrl)
  const h5NextFixedPort = parseH5FixedPortDraft(fields.fixedPort)
  const h5FixedPortInvalid = h5NextFixedPort === 'invalid'
  const h5NextGrace = parseH5GraceDraft(fields.disconnectGraceSeconds)
  const h5GraceInvalid = h5NextGrace === 'invalid'
  const h5AccessDirty = h5NextPublicBaseUrl !== (h5Access.publicBaseUrl ?? null) ||
    (!h5FixedPortInvalid && h5NextFixedPort !== h5Access.fixedPort) ||
    (!h5GraceInvalid && h5NextGrace !== h5Access.disconnectGraceSeconds)
  const h5FixedPortPendingRestart = h5Access.fixedPort != null &&
    h5ActivePort != null &&
    String(h5Access.fixedPort) !== h5ActivePort

  useLayoutEffect(() => subscribeConnection(() => {
    setDraft({})
    setH5TokenVisible(false)
    setH5EnableConfirmOpen(false)
    setH5ActionRunning(false)
  }), [])

  function changeField(field: keyof typeof saved, value: string) {
    setDraft(current => {
      const next = { ...current, [field]: value }
      if (!h5ActionRunning && value === saved[field]) delete next[field]
      return next
    })
  }

  useEffect(() => {
    let cancelled = false
    if (!h5Access.enabled || !h5LaunchUrl || !h5Token) {
      setH5QrDataUrl(null)
      return () => {
        cancelled = true
      }
    }

    QRCode.toDataURL(h5LaunchUrl, { margin: 1, width: 192 })
      .then((dataUrl) => {
        if (!cancelled) setH5QrDataUrl(dataUrl)
      })
      .catch(() => {
        if (!cancelled) setH5QrDataUrl(null)
      })

    return () => {
      cancelled = true
    }
  }, [h5Access.enabled, h5LaunchUrl, h5Token])

  const runH5Action = async (action: () => Promise<void>) => {
    if (owner.aborted) return
    setH5ActionRunning(true)
    try {
      await action()
    } catch {
      // The store owns H5-specific error state.
    } finally {
      if (!owner.aborted) setH5ActionRunning(false)
    }
  }

  const saveFields = async (patch: Parameters<typeof updateH5AccessSettings>[0]) => {
    await updateH5AccessSettings(patch)
    if (owner.aborted) return
    setDraft(current => {
      const next = { ...current }
      for (const field of ['publicBaseUrl', 'fixedPort', 'disconnectGraceSeconds'] as const) {
        if (field in patch && current[field] === draft[field]) delete next[field]
      }
      return next
    })
  }

  const handleH5SettingsSave = async () => {
    if (h5FixedPortInvalid || h5GraceInvalid) return
    await runH5Action(() => saveFields({
      publicBaseUrl: h5NextPublicBaseUrl,
      fixedPort: h5NextFixedPort,
      disconnectGraceSeconds: h5NextGrace,
    }))
  }

  const handleH5SwitchToSuggestedHost = async () => {
    const suggested = h5AccessDiagnostics?.suggestedHost
    if (!suggested) return
    await runH5Action(async () => {
      // Build URL using current port if available, otherwise let backend pick.
      const port = extractH5AccessPort(h5Access.publicBaseUrl)
      const nextUrl = port ? `http://${suggested}:${port}` : `http://${suggested}`
      await saveFields({ publicBaseUrl: nextUrl })
    })
  }

  const handleH5UrlCopy = async () => {
    if (!h5AccessUrl) return
    const copied = await copyTextToClipboard(h5AccessUrl)
    addToast({
      type: copied ? 'success' : 'error',
      message: copied ? t('settings.general.h5AccessUrlCopied') : t('common.copyFailed'),
    })
  }

  const handleH5LaunchUrlCopy = async () => {
    if (!h5LaunchUrl) return
    const copied = await copyTextToClipboard(h5LaunchUrl)
    addToast({
      type: copied ? 'success' : 'error',
      message: copied ? t('settings.general.h5AccessLaunchUrlCopied') : t('common.copyFailed'),
    })
  }

  const handleH5EnableConfirm = async () => {
    await runH5Action(async () => {
      await enableH5Access()
      setH5TokenVisible(false)
      setH5EnableConfirmOpen(false)
    })
  }

  const handleH5Disable = async () => {
    await runH5Action(async () => {
      await disableH5Access()
      setH5TokenVisible(false)
    })
  }

  const handleH5Regenerate = async () => {
    await runH5Action(async () => {
      await regenerateH5AccessToken()
      setH5TokenVisible(false)
    })
  }

  return (
    <div className="w-full min-w-0">
      <section aria-labelledby="h5-access-title" role="region">
        <SettingsPageHeader
          titleId="h5-access-title"
          title={t('settings.tab.h5Access')}
          description={t('settings.general.h5AccessDescription')}
        />

        <MobileAppInstall connectionMethodsId={connectionMethodsId} onUseBrowser={() => {
          setConnectionMethod('lan')
          connectionMethodsRef.current?.querySelector<HTMLButtonElement>('[role="tab"]')?.focus()
          connectionMethodsRef.current?.scrollIntoView?.({ block: 'start' })
        }} />

        <div id={connectionMethodsId} ref={connectionMethodsRef}>
          <SettingsSection title={t('settings.general.h5DesktopSetupTitle')} description={t('settings.general.h5DesktopSetupHint')}>
            <SegmentedControl
              as="tablist"
              tabs={connectionTabs}
              label={t('settings.general.h5ConnectionMethod')}
              value={connectionMethod}
              onChange={setConnectionMethod}
              items={[
                { value: 'lan', label: t('settings.general.h5ConnectionLocal'), icon: <Wifi size={15} aria-hidden="true" /> },
                { value: 'remote', label: t('settings.general.h5ConnectionRemote'), icon: <Globe size={15} aria-hidden="true" /> },
              ]}
            />
            <p className="mt-2 text-xs leading-5 text-[var(--color-text-tertiary)]">
              {t(connectionMethod === 'lan' ? 'settings.general.h5ConnectionLocalHint' : 'settings.general.h5ConnectionRemoteHint')}
            </p>
          </SettingsSection>
        </div>
        <div {...connectionTabs.panelProps('lan')} hidden={connectionMethod !== 'lan'}>
          <SettingsSection title={t('publicAccess.lanTitle')} description={t('publicAccess.lanHint')}>
            <SettingsGroup>
              <SettingsRow
                layout="inline"
                title={t('settings.general.h5AccessEnabled')}
                description={t('settings.general.h5AccessEnabledHint')}
              >
                <Badge tone={h5Access.enabled ? 'success' : 'neutral'} size="sm">
                  {h5Access.enabled ? t('settings.general.h5AccessStatusEnabled') : t('settings.general.h5AccessDisabledValue')}
                </Badge>
                <Switch
                  label={t('settings.general.h5AccessEnabled')}
                  labelHidden
                  checked={h5Access.enabled}
                  disabled={h5ActionRunning}
                  onChange={(checked) => {
                    if (checked) {
                      setH5EnableConfirmOpen(true)
                    } else {
                      void handleH5Disable()
                    }
                  }}
                />
              </SettingsRow>

              {h5AccessDiagnostics?.storedHostStaleness === 'unreachable' && h5AccessDiagnostics.storedPublicBaseUrl ? (
                <SettingsBlock>
                  <div
                    data-testid="h5-access-stale-host-banner"
                    className="rounded-[var(--radius-md)] bg-[var(--color-warning-container)] px-3 py-3 text-xs leading-[1.5] text-[var(--color-on-warning-container)]"
                  >
                    <div className="font-semibold">
                      {t('settings.general.h5AccessStaleHostTitle')}
                    </div>
                    <div className="mt-1">
                      {h5AccessDiagnostics.suggestedHost
                        ? t('settings.general.h5AccessStaleHostBody', {
                            storedHost: extractHostnameFromUrl(h5AccessDiagnostics.storedPublicBaseUrl) ?? h5AccessDiagnostics.storedPublicBaseUrl,
                          })
                        : t('settings.general.h5AccessStaleHostNoSuggestion', {
                            storedHost: extractHostnameFromUrl(h5AccessDiagnostics.storedPublicBaseUrl) ?? h5AccessDiagnostics.storedPublicBaseUrl,
                          })}
                    </div>
                    {h5AccessDiagnostics.suggestedHost && (
                      <div className="mt-2">
                        <Button
                          size="sm"
                          variant="primary"
                          loading={h5ActionRunning}
                          onClick={() => void handleH5SwitchToSuggestedHost()}
                          data-testid="h5-access-stale-host-apply"
                        >
                          {t('settings.general.h5AccessStaleHostApply', {
                            suggestedHost: h5AccessDiagnostics.suggestedHost,
                          })}
                        </Button>
                      </div>
                    )}
                  </div>
                </SettingsBlock>
              ) : null}

              {h5AccessDiagnostics?.storedHostStaleness === 'proxy' ? (
                <SettingsBlock>
                  <p
                    data-testid="h5-access-proxy-note"
                    className="text-xs leading-[1.5] text-[var(--color-text-tertiary)]"
                  >
                    {t('settings.general.h5AccessProxyNote')}
                  </p>
                </SettingsBlock>
              ) : null}
            </SettingsGroup>
          </SettingsSection>

          {h5Access.enabled && (
            <SettingsSection title={t('settings.general.h5AccessQrTitle')}>
              <SettingsGroup>
                {h5AccessUrl && (
                  <SettingsBlock className="flex flex-wrap gap-4">
                    {/* A white box on purpose, in every theme: scanners need the
                        contrast, so its placeholder text uses stock neutrals that
                        stay dark under `data-theme="dark"` too. */}
                    <div className="flex h-44 w-44 shrink-0 items-center justify-center rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-white p-3">
                      {h5QrDataUrl ? (
                        <img
                          src={h5QrDataUrl}
                          alt={t('settings.general.h5AccessQrAlt')}
                          className="h-full w-full"
                        />
                      ) : (
                        <div className="flex flex-col items-center gap-3 px-4 text-center">
                          <QrCode size={40} strokeWidth={1.5} className="text-neutral-400" aria-hidden="true" />
                          <p className="text-xs leading-5 text-neutral-500">
                            {t('settings.general.h5AccessQrEmptyHint')}
                          </p>
                        </div>
                      )}
                    </div>
                    <div className="min-w-0 flex-1 basis-56">
                      <p className="text-xs leading-[1.5] text-[var(--color-text-tertiary)]">
                        {h5Token
                          ? t('settings.general.h5AccessQrHint')
                          : t('settings.general.h5AccessQrRefreshHint')}
                      </p>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <Button
                          size="base"
                          variant="secondary"
                          icon={<Copy size={14} strokeWidth={1.75} aria-hidden="true" />}
                          disabled={!h5LaunchUrl || !h5Token}
                          onClick={() => void handleH5LaunchUrlCopy()}
                        >
                          {t('settings.general.h5AccessCopyLaunchUrl')}
                        </Button>
                        <Button
                          size="base"
                          variant={h5Token ? 'secondary' : 'primary'}
                          icon={<RotateCw size={14} strokeWidth={1.75} aria-hidden="true" />}
                          loading={h5ActionRunning}
                          onClick={() => void handleH5Regenerate()}
                        >
                          {h5Token ? t('settings.general.h5AccessRegenerate') : t('settings.general.h5AccessGenerateToken')}
                        </Button>
                      </div>
                    </div>
                  </SettingsBlock>
                )}

              </SettingsGroup>
            </SettingsSection>
          )}

          <details className="mt-5" open={h5FixedPortPendingRestart || undefined}>
            <summary className="cursor-pointer text-[13px] font-medium text-[var(--color-text-secondary)]">{t('settings.general.h5AccessAdvanced')}</summary>
            <SettingsSection title={t('settings.general.h5AccessUrl')} description={t('settings.general.h5AccessOpenHint')}>
              <SettingsGroup>
                <SettingsRow title={t('settings.general.h5AccessPublicHost')} htmlFor={hostId}>
                  <Input
                    id={hostId}
                    size="md"
                    containerClassName="w-full @lg/setting:w-[260px]"
                    className="font-mono text-xs"
                    value={fields.publicBaseUrl}
                    placeholder={t('settings.general.h5AccessPublicHostPlaceholder')}
                    onChange={event => changeField('publicBaseUrl', event.target.value)}
                  />
                </SettingsRow>
                <SettingsRow
                  title={t('settings.general.h5AccessFixedPort')}
                  htmlFor={portId}
                  descriptionId={`${portId}-help`}
                  description={t('settings.general.h5AccessFixedPortHint')}
                >
                  <Input
                    id={portId}
                    aria-describedby={`${portId}-help`}
                    size="md"
                    containerClassName="w-full @lg/setting:w-[140px]"
                    className="font-mono text-xs tabular-nums"
                    value={fields.fixedPort}
                    placeholder={t('settings.general.h5AccessFixedPortPlaceholder')}
                    inputMode="numeric"
                    error={h5FixedPortInvalid ? t('settings.general.h5AccessFixedPortInvalid') : undefined}
                    onChange={event => changeField('fixedPort', event.target.value)}
                  />
                </SettingsRow>
                <SettingsRow title={t('settings.general.h5AccessCurrentPort')} htmlFor={currentPortId}>
                  <Input
                    id={currentPortId}
                    size="md"
                    containerClassName="w-full @lg/setting:w-[140px]"
                    value={h5ActivePort ?? t('settings.general.h5AccessCurrentPortUnknown')}
                    readOnly
                    className="font-mono text-xs tabular-nums text-[var(--color-text-tertiary)]"
                  />
                </SettingsRow>
                <SettingsRow
                  title={t('settings.general.h5AccessDisconnectGrace')}
                  htmlFor={graceId}
                  descriptionId={`${graceId}-help`}
                  description={t('settings.general.h5AccessDisconnectGraceHint')}
                >
                  <Input
                    id={graceId}
                    aria-describedby={`${graceId}-help`}
                    size="md"
                    containerClassName="w-full @lg/setting:w-[140px]"
                    className="font-mono text-xs tabular-nums"
                    value={fields.disconnectGraceSeconds}
                    placeholder={t('settings.general.h5AccessDisconnectGracePlaceholder')}
                    inputMode="numeric"
                    error={h5GraceInvalid ? t('settings.general.h5AccessDisconnectGraceInvalid') : undefined}
                    onChange={event => changeField('disconnectGraceSeconds', event.target.value)}
                  />
                </SettingsRow>
                {h5FixedPortPendingRestart && (
                  <SettingsBlock>
                    <div
                      data-testid="h5-access-fixed-port-restart-note"
                      className="rounded-[var(--radius-md)] bg-[var(--color-warning-container)] px-3 py-2 text-xs leading-[1.5] text-[var(--color-on-warning-container)]"
                    >
                      {t('settings.general.h5AccessFixedPortRestartNote', {
                        fixedPort: String(h5Access.fixedPort),
                        activePort: h5ActivePort ?? '',
                      })}
                    </div>
                  </SettingsBlock>
                )}
                {h5AccessUrl && (
                  <SettingsBlock>
                    <div className="flex items-center gap-2">
                      <div className="min-w-0 flex-1 break-all rounded-[var(--radius-md)] bg-[var(--color-surface-container)] px-3 py-2 font-mono text-xs leading-5 text-[var(--color-text-primary)]">
                        {h5AccessUrl}
                      </div>
                      <Button
                        size="base"
                        variant="secondary"
                        className="shrink-0"
                        icon={<Copy size={14} strokeWidth={1.75} aria-hidden="true" />}
                        aria-label={t('settings.general.h5AccessCopyUrl')}
                        onClick={() => void handleH5UrlCopy()}
                      >
                        {t('settings.general.h5AccessCopy')}
                      </Button>
                    </div>
                  </SettingsBlock>
                )}
                {h5Access.enabled && <>
                  <SettingsRow
                    title={t('settings.general.h5AccessTokenPreview')}
                    description={(
                      <span className="break-all font-mono text-xs text-[var(--color-text-primary)]">
                        {h5TokenVisible && h5Token
                          ? h5Token
                          : h5Access.tokenPreview || t('settings.general.h5AccessTokenNotAvailable')}
                      </span>
                    )}
                  >
                    <Button
                      size="base"
                      variant="secondary"
                      icon={h5TokenVisible
                        ? <EyeOff size={14} strokeWidth={1.75} aria-hidden="true" />
                        : <Eye size={14} strokeWidth={1.75} aria-hidden="true" />}
                      disabled={!h5Token}
                      onClick={() => setH5TokenVisible((visible) => !visible)}
                    >
                      {h5TokenVisible ? t('settings.general.h5AccessHideToken') : t('settings.general.h5AccessShowToken')}
                    </Button>
                    <Button
                      size="base"
                      variant="danger-ghost"
                      icon={<PowerOff size={14} strokeWidth={1.75} aria-hidden="true" />}
                      loading={h5ActionRunning}
                      onClick={() => void handleH5Disable()}
                    >
                      {t('settings.general.h5AccessDisable')}
                    </Button>
                  </SettingsRow>
                  {h5LaunchUrl && <SettingsBlock>
                    <p className="break-all font-mono text-xs text-[var(--color-text-secondary)]">{h5LaunchUrl}</p>
                  </SettingsBlock>}
                </>}
                <SettingsBlock className="flex justify-end">
                  <Button
                    size="base"
                    variant="secondary"
                    className="whitespace-nowrap"
                    onClick={() => void handleH5SettingsSave()}
                    disabled={!h5AccessDirty || h5FixedPortInvalid || h5GraceInvalid || h5ActionRunning}
                    aria-label={t('settings.general.h5AccessSave')}
                    aria-describedby={h5AccessError ? errorId : undefined}
                  >
                    {t('settings.general.h5AccessSave')}
                  </Button>
                </SettingsBlock>
              </SettingsGroup>
            </SettingsSection>

          </details>

          <p className="mt-3 px-0.5 text-xs leading-[1.5] text-[var(--color-text-tertiary)]">
            {t('settings.general.h5AccessSafetyNote')}
          </p>
          {h5AccessError && (
            <p id={errorId} role="alert" className="mt-2 px-0.5 text-xs text-[var(--color-error)]">
              {h5AccessError}
            </p>
          )}
        </div>
        <div {...connectionTabs.panelProps('remote')} hidden={connectionMethod !== 'remote'}>
          <PublicAccessSettings />
        </div>
      </section>

      <ConfirmDialog
        open={h5EnableConfirmOpen}
        onClose={() => {
          if (!h5ActionRunning) setH5EnableConfirmOpen(false)
        }}
        onConfirm={handleH5EnableConfirm}
        title={t('settings.general.h5AccessConfirmTitle')}
        body={t('settings.general.h5AccessConfirmBody')}
        confirmLabel={t('settings.general.h5AccessConfirmEnable')}
        cancelLabel={t('common.cancel')}
        confirmVariant="danger"
        loading={h5ActionRunning}
      />
    </div>
  )
}
