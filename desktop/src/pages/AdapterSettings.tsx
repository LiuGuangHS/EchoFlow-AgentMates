import { useState, useEffect, useLayoutEffect, useCallback, useId, useRef, type ReactNode } from 'react'
import { Bot, ChevronRight, CircleAlert, CircleCheck, ExternalLink, QrCode, TriangleAlert } from 'lucide-react'
import { IM_PLATFORMS as IM_TABS, useAdapterStore, type ImPlatformKey as ImTab } from '../stores/adapterStore'
import type { AdapterFileConfig, WhatsAppConfirmation } from '../types/adapter'
import { adaptersApi } from '@/api/adapters'
import { useSettingsConnection } from '@/pages/settings/RuntimeBehaviorSettings'
import { getDesktopHost } from '@/lib/desktopHost'
import { useTranslation } from '../i18n'
import { cx } from '@/lib/cx'
import { PRODUCT_IDENTITY } from '@/lib/productIdentity.generated'
import { Input } from '@/components/ui/Input'
import { Button } from '@/components/ui/Button'
import { Badge, StatusDot, type Tone } from '@/components/ui/Badge'
import { SegmentedControl, useSegmentedTabs } from '@/components/ui/SegmentedControl'
import { LoadingState } from '@/components/ui/LoadingState'
import { DirectoryPicker } from '@/components/composite/DirectoryPicker'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import {
  SettingsBlock,
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
  SettingsSection,
  SettingsSwitchRow,
} from '@/components/settings/SettingsSection'
import QRCode from 'qrcode'

type ChannelAction = 'refresh' | 'reconnect' | 'restart'

function WechatConnection() {
  const t = useTranslation()
  const host = getDesktopHost()
  const statusId = useId()
  const [status, setStatus] = useState<Awaited<ReturnType<typeof adaptersApi.wechatStatus>> | { state: 'unconfirmed' }>()
  const [busy, setBusy] = useState<ChannelAction | null>(null)
  const request = useRef<AbortController | null>(null)
  const refresh = useCallback(async (action: ChannelAction = 'refresh') => {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(action)
    if (action !== 'refresh') setStatus(undefined)
    try {
      if (action === 'reconnect') {
        if (!host.adapters.reconnectSidecar) return
        await host.adapters.reconnectSidecar('wechat')
      }
      if (action === 'restart') await host.adapters.restartSidecar()
      if (controller.signal.aborted) return
      const next = await adaptersApi.wechatStatus(controller.signal).catch(() => ({ state: 'unavailable' } as const))
      if (!controller.signal.aborted) setStatus(next)
    } catch {
      if (!controller.signal.aborted) setStatus({ state: action === 'reconnect' ? 'unconfirmed' : 'unavailable' })
    } finally {
      if (request.current === controller) {
        request.current = null
        setBusy(null)
      }
    }
  }, [host])
  useEffect(() => {
    void refresh()
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [refresh])
  const unconfirmed = status?.state === 'unconfirmed'
  return <div className="mt-3 flex flex-wrap items-center gap-2 pl-5">
    <div id={statusId} role={unconfirmed ? 'alert' : 'status'} className={cx('min-w-0 flex-1 basis-48 text-xs',
      unconfirmed ? 'text-[var(--color-error)]' : 'text-[var(--color-text-secondary)]')}>
      {status && t(`settings.adapters.channel.${status.state}`)}
      {status && 'issue' in status && status.issue && <p>{t(`settings.adapters.channel.${status.issue}`)}</p>}
      {status && 'receivedAt' in status && status.receivedAt && <p>{t('settings.adapters.channel.received', { time: new Date(status.receivedAt).toLocaleString() })}</p>}
      {status && 'sentAt' in status && status.sentAt && <p>{t('settings.adapters.channel.sent', { time: new Date(status.sentAt).toLocaleString() })}</p>}
    </div>
    <Button size="sm" variant="ghost" loading={busy === 'refresh'} disabled={!!busy} onClick={() => void refresh()}>
      {t('settings.adapters.channel.refresh')}
    </Button>
    {host.isDesktop && host.adapters.reconnectSidecar && <Button size="sm" variant="secondary" loading={busy === 'reconnect'}
      disabled={!!busy} aria-describedby={unconfirmed ? statusId : undefined} onClick={() => void refresh('reconnect')}>
      {t('remoteHost.reconnectOne', { platform: t('settings.adapters.wechat') })}
    </Button>}
    {host.isDesktop && <Button size="sm" variant="secondary" loading={busy === 'restart'} disabled={!!busy} onClick={() => void refresh('restart')}>
      {t('settings.adapters.channel.restart')}
    </Button>}
  </div>
}

type ImPlatform = ImTab
type AdapterUnbindTarget =
  | 'wechatAccount'
  | 'dingtalkBot'
  | 'whatsappAccount'
  | 'feishuApp'
  | 'wecomBot'
  | 'qqBot'
  | 'slackApp'

type PendingAdapterUnbind = Exclude<AdapterUnbindTarget, 'whatsappAccount'> | WhatsAppConfirmation

const FEISHU_CREATE_BOT_URL = 'https://open.feishu.cn/page/openclaw?form=multiAgent'
const IM_CONFIG_DOCS_URL = `${PRODUCT_IDENTITY.docsUrl}/im/`

// Section heads inside the IM card use the settings-row type: 13 medium title
// over a 12 tertiary line, matching `SettingsRow`.
const ROW_TITLE = 'text-[13px] font-medium leading-5 text-[var(--color-text-primary)]'
const ROW_DESC = 'mt-0.5 text-xs leading-[1.5] text-[var(--color-text-tertiary)]'
const STATUS_TEXT = 'text-[13px] text-[var(--color-text-secondary)]'
const URL_LINK = 'block truncate font-mono text-[11px] text-[var(--color-text-accent)] hover:underline'
// QR codes keep a white field in every theme: scanners need the contrast.
const QR_IMAGE =
  'h-40 w-40 shrink-0 rounded-[var(--radius-md)] border border-[var(--color-border)] bg-white object-contain p-2'
// An external link dressed as `Button variant="secondary" size="sm"`.
const LINK_BUTTON = [
  'inline-flex h-6 shrink-0 items-center justify-center gap-1.5 self-start rounded-[var(--radius-md)] px-2',
  'border border-[var(--color-border)] bg-[var(--color-surface)] text-xs font-medium text-[var(--color-text-primary)]',
  'transition-[background-color,border-color] duration-150 hover:border-[var(--color-outline)] hover:bg-[var(--color-surface-hover)]',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-surface)]',
].join(' ')

type QrBindingState = {
  qrDataUrl: string | null
  /** The URL the QR encodes, kept so the panel still works when the image
   *  could not be generated server-side. */
  verificationUrl: string | null
  sessionKey: string | null
  status: string
  isBinding: boolean
}

const IDLE_QR_BINDING: QrBindingState = {
  qrDataUrl: null,
  verificationUrl: null,
  sessionKey: null,
  status: '',
  isBinding: false,
}

type QrPollResult = {
  connected: boolean
  status?: string
  message?: string
  qrDataUrl?: string
  verificationUrl?: string
  /** Server-supplied cadence, e.g. after Feishu answers RFC 8628 `slow_down`. */
  pollIntervalMs?: number
}

/** Poll outcomes that end the attempt; anything else keeps the QR on screen. */
const TERMINAL_QR_STATUSES = new Set(['expired', 'failed', 'denied', 'error', 'not_started'])

/** Consecutive transport failures tolerated before a scan is abandoned. */
const MAX_CONSECUTIVE_POLL_ERRORS = 3

/**
 * Drives one scan-to-bind flow: request a code, show it, poll until the server
 * reports the credentials are stored.
 *
 * Feishu, WeCom and QQ all bind this way, and the failure modes that matter —
 * a poll that outlives the component, a rotated QR image, a terminal status
 * that must stop the loop — are identical. Keeping them in one hook is what
 * stops the third copy from quietly skipping one of them.
 */
function useQrBinding(options: {
  start: () => Promise<{
    sessionKey: string
    qrDataUrl?: string
    verificationUrl?: string
    message?: string
    pollIntervalMs?: number
  }>
  poll: (sessionKey: string) => Promise<QrPollResult>
  pollIntervalMs?: number
  successMessage: string
  failureMessage: string
}) {
  const { start, poll, successMessage, failureMessage } = options
  const defaultIntervalMs = options.pollIntervalMs ?? 1500
  const [state, setState] = useState<QrBindingState>(IDLE_QR_BINDING)
  // The platform, not this component, knows how fast it will answer: Feishu
  // widens the interval on `slow_down`, and ignoring that just earns more of
  // them.
  const intervalRef = useRef(defaultIntervalMs)

  const begin = useCallback(async () => {
    setState({ ...IDLE_QR_BINDING, isBinding: true })
    intervalRef.current = defaultIntervalMs
    try {
      const result = await start()
      if (result.pollIntervalMs && result.pollIntervalMs > 0) {
        intervalRef.current = result.pollIntervalMs
      }
      setState({
        qrDataUrl: result.qrDataUrl ?? null,
        verificationUrl: result.verificationUrl ?? null,
        sessionKey: result.sessionKey,
        status: result.message ?? '',
        isBinding: true,
      })
    } catch (err) {
      setState({
        ...IDLE_QR_BINDING,
        status: err instanceof Error ? err.message : failureMessage,
      })
    }
  }, [start, failureMessage])

  const reset = useCallback((status = '') => {
    setState({ ...IDLE_QR_BINDING, status })
  }, [])

  const sessionKey = state.sessionKey
  useEffect(() => {
    if (!sessionKey) return

    let cancelled = false
    let timer: number | null = null
    let consecutiveErrors = 0

    const tick = async () => {
      try {
        const result = await poll(sessionKey)
        if (cancelled) return
        if (result.connected) {
          setState({ ...IDLE_QR_BINDING, status: successMessage })
          return
        }
        if (result.pollIntervalMs && result.pollIntervalMs > 0) {
          intervalRef.current = result.pollIntervalMs
        }
        setState((prev) => ({
          ...prev,
          qrDataUrl: result.qrDataUrl ?? prev.qrDataUrl,
          verificationUrl: result.verificationUrl ?? prev.verificationUrl,
          status: result.message ?? prev.status,
        }))
        if (result.status && TERMINAL_QR_STATUSES.has(result.status)) {
          setState((prev) => ({ ...IDLE_QR_BINDING, status: result.message ?? prev.status }))
          return
        }
        consecutiveErrors = 0
      } catch (err) {
        if (cancelled) return
        // A poll travels through the local server out to the vendor, so a 5xx
        // or a timeout is ordinary. Tearing the QR down on the first one — as
        // this did — makes the user rescan for a blip the next tick would have
        // ridden out. Keep the code on screen and retry, and only give up once
        // the failures look persistent rather than transient.
        consecutiveErrors += 1
        const message = err instanceof Error ? err.message : failureMessage
        if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
          setState({ ...IDLE_QR_BINDING, status: message })
          return
        }
        setState((prev) => ({ ...prev, status: message }))
      }
      if (!cancelled) timer = window.setTimeout(() => void tick(), intervalRef.current)
    }

    timer = window.setTimeout(() => void tick(), intervalRef.current)
    return () => {
      cancelled = true
      if (timer != null) window.clearTimeout(timer)
    }
  }, [sessionKey, poll, successMessage, failureMessage])

  return { ...state, begin, reset }
}

function adapterAccounts(config: AdapterFileConfig) {
  return {
    telegram: config.telegram?.botToken ?? '',
    feishu: config.feishu?.appId ?? '',
    wechat: config.wechat?.accountId ?? '',
    whatsapp: JSON.stringify([config.whatsapp?.accountJid, config.whatsapp?.bindingId]),
    dingtalk: config.dingtalk?.clientId ?? '',
    wecom: config.wecom?.botId ?? '',
    qq: config.qq?.appId ?? '',
    slack: config.slack?.botToken ?? '',
  }
}

type AdapterEdit = {
  platform?: ImTab
  value: string | boolean | string[]
}

function useAdapterDraft(config: AdapterFileConfig, updateConfig: ReturnType<typeof useAdapterStore.getState>['updateConfig']) {
  const [edits, setEdits] = useState<Record<string, AdapterEdit>>({})
  const submitted = useRef<{ edits: typeof edits; accounts: ReturnType<typeof adapterAccounts> }>()

  useLayoutEffect(() => useAdapterStore.subscribe((next, previous) => {
    if (next.config === previous.config) return
    const before = adapterAccounts(previous.config)
    const after = adapterAccounts(next.config)
    const pending = submitted.current
    setEdits(current => {
      const remaining = { ...current }
      for (const [key, edit] of Object.entries(current)) {
        const platform = edit.platform
        if (!platform || before[platform] === after[platform]) continue
        if (pending && after[platform] && edit !== pending.edits[key] && pending.accounts[platform] === after[platform]) continue
        delete remaining[key]
      }
      return remaining
    })
  }), [])

  function field<Value extends AdapterEdit['value']>(key: string, saved: Value, platform?: ImTab) {
    const value = (edits[key]?.value ?? saved) as Value
    const change = (next: Value | ((previous: Value) => Value)) => {
      const saving = !!submitted.current
      setEdits(current => {
        const previous = (current[key]?.value ?? saved) as Value
        const changed = typeof next === 'function' ? next(previous) : next
        const reverted = Array.isArray(changed) && Array.isArray(saved)
          ? changed.length === saved.length && changed.every((entry, index) => entry === saved[index])
          : changed === saved
        const updated = { ...current }
        if (reverted && !saving) delete updated[key]
        else updated[key] = { platform, value: changed }
        return updated
      })
    }
    return [value, change] as const
  }

  async function save(patch: Partial<AdapterFileConfig>) {
    const accounts = adapterAccounts(patch)
    for (const platform of ['telegram', 'slack'] as const) {
      const token = accounts[platform].trim()
      if (token) accounts[platform] = token.length > 4 ? `****${token.slice(-4)}` : '****'
    }
    submitted.current = { edits, accounts }
    try {
      await updateConfig(patch, config)
      if (useAdapterStore.getState().config === config) return
      setEdits(current => Object.fromEntries(Object.entries(current).filter(([key, edit]) => edit !== edits[key])))
    } finally {
      submitted.current = undefined
    }
  }

  return { field, save }
}

export function AdapterSettings() {
  const { connection } = useSettingsConnection()
  return <AdapterSettingsForm key={connection} />
}

function AdapterSettingsForm() {
  const t = useTranslation()
  const {
    config,
    isLoading,
    error: loadError,
    fetchConfig,
    updateConfig,
    generatePairingCode,
    startWechatLogin,
    pollWechatLogin,
    startWhatsAppLogin,
    pollWhatsAppLogin,
    removePairedUser,
    beginDingtalkRegistration,
    pollDingtalkRegistration,
    unbindWechatAccount,
    unbindDingtalkBot,
    unbindWhatsAppAccount,
    beginFeishuRegistration,
    pollFeishuRegistration,
    cancelFeishuRegistration,
    unbindFeishuApp,
    startWecomLogin,
    pollWecomLogin,
    unbindWecomBot,
    startQqLogin,
    pollQqLogin,
    unbindQqBot,
    getSlackManifest,
    unbindSlackApp,
  } = useAdapterStore()

  // Active IM tab
  const [activeIm, setActiveIm] = useState<ImTab>('telegram')
  const imTabs = useSegmentedTabs(activeIm)
  const imPanel = { ...imTabs.panelProps(activeIm), className: 'divide-y divide-[var(--color-border)]' }
  const { field, save } = useAdapterDraft(config, updateConfig)
  const loadErrorId = useId()
  const saveErrorId = useId()

  // Server —— serverUrl 不再暴露在 UI 里（见下方 Server URL 注释），
  // 桌面端用 sidecar env var 注入动态端口。
  const [defaultProjectDir, setDefaultProjectDir] = field('defaultProjectDir', config.defaultProjectDir ?? '')
  // Which directories the IM bots may reach at all. Empty = the built-in default
  // (home directory + default project), which is what restores /projects (#1191).
  const [allowedProjectRoots, setAllowedProjectRoots] = field('allowedProjectRoots', config.allowedProjectRoots ?? [])

  // Telegram
  const [tgBotToken, setTgBotToken] = field('tgBotToken', config.telegram?.botToken ?? '', 'telegram')
  const [tgAllowedUsers, setTgAllowedUsers] = field('tgAllowedUsers', config.telegram?.allowedUsers?.join(', ') ?? '', 'telegram')

  // Feishu
  const [isUnbindingFeishuApp, setIsUnbindingFeishuApp] = useState(false)
  const [fsAppId, setFsAppId] = field('fsAppId', config.feishu?.appId ?? '', 'feishu')
  const [fsAppSecret, setFsAppSecret] = field('fsAppSecret', config.feishu?.appSecret ?? '', 'feishu')
  const [fsEncryptKey, setFsEncryptKey] = field('fsEncryptKey', config.feishu?.encryptKey ?? '', 'feishu')
  const [fsVerificationToken, setFsVerificationToken] = field('fsVerificationToken', config.feishu?.verificationToken ?? '', 'feishu')
  const [fsAllowedUsers, setFsAllowedUsers] = field('fsAllowedUsers', config.feishu?.allowedUsers?.join(', ') ?? '', 'feishu')
  const [fsStreamingCard, setFsStreamingCard] = field('fsStreamingCard', config.feishu?.streamingCard ?? false, 'feishu')

  // WeChat
  const [wcAllowedUsers, setWcAllowedUsers] = field('wcAllowedUsers', config.wechat?.allowedUsers?.join(', ') ?? '', 'wechat')
  const [wechatQrUrl, setWechatQrUrl] = useState<string | null>(null)
  const [wechatSessionKey, setWechatSessionKey] = useState<string | null>(null)
  const [wechatStatus, setWechatStatus] = useState('')
  const [isWechatBinding, setIsWechatBinding] = useState(false)
  const [isUnbindingWechatAccount, setIsUnbindingWechatAccount] = useState(false)

  // WhatsApp
  const [waAllowedUsers, setWaAllowedUsers] = field('waAllowedUsers', config.whatsapp?.allowedUsers?.join(', ') ?? '', 'whatsapp')
  const [whatsappQrUrl, setWhatsappQrUrl] = useState<string | null>(null)
  const [whatsappSessionKey, setWhatsappSessionKey] = useState<string | null>(null)
  const [whatsappStatus, setWhatsappStatus] = useState('')
  const [isWhatsAppBinding, setIsWhatsAppBinding] = useState(false)
  const [isUnbindingWhatsAppAccount, setIsUnbindingWhatsAppAccount] = useState(false)
  const whatsappUnbindErrorId = useId()
  const [failedWhatsAppUnbind, setFailedWhatsAppUnbind] = useState<WhatsAppConfirmation | null>(null)
  // A failed confirmation is still announced if the account was rebound in the meantime.
  const currentUnbindFailed = failedWhatsAppUnbind &&
    failedWhatsAppUnbind.accountJid === config.whatsapp?.accountJid &&
    failedWhatsAppUnbind.bindingId === (config.whatsapp?.bindingId ?? null)

  // DingTalk
  const [dtClientId, setDtClientId] = field('dtClientId', config.dingtalk?.clientId ?? '', 'dingtalk')
  const [dtClientSecret, setDtClientSecret] = field('dtClientSecret', config.dingtalk?.clientSecret ?? '', 'dingtalk')
  const [dtAllowedUsers, setDtAllowedUsers] = field('dtAllowedUsers', config.dingtalk?.allowedUsers?.join(', ') ?? '', 'dingtalk')
  const [dtEndpoint, setDtEndpoint] = field('dtEndpoint', config.dingtalk?.endpoint ?? '', 'dingtalk')
  const [dtPermissionCardTemplateId, setDtPermissionCardTemplateId] = field('dtPermissionCardTemplateId', config.dingtalk?.permissionCardTemplateId ?? '', 'dingtalk')
  const [dtRegistration, setDtRegistration] = useState<{
    deviceCode: string
    verificationUriComplete: string
    qrDataUrl?: string
    intervalSeconds: number
    expiresAt: number
  } | null>(null)
  const [dtAuthStatus, setDtAuthStatus] = useState<'idle' | 'waiting' | 'bound' | 'error'>('idle')
  const [dtAuthError, setDtAuthError] = useState('')
  const [isStartingDtAuth, setIsStartingDtAuth] = useState(false)
  const [isUnbindingDtBot, setIsUnbindingDtBot] = useState(false)

  // WeCom (企业微信)
  const [wecomAllowedUsers, setWecomAllowedUsers] = field('wecomAllowedUsers', config.wecom?.allowedUsers?.join(', ') ?? '', 'wecom')
  const [isUnbindingWecomBot, setIsUnbindingWecomBot] = useState(false)

  // QQ
  const [qqAllowedUsers, setQqAllowedUsers] = field('qqAllowedUsers', config.qq?.allowedUsers?.join(', ') ?? '', 'qq')
  const [isUnbindingQqBot, setIsUnbindingQqBot] = useState(false)

  // Slack
  const [slackBotToken, setSlackBotToken] = field('slackBotToken', config.slack?.botToken ?? '', 'slack')
  const [slackAppToken, setSlackAppToken] = field('slackAppToken', config.slack?.appToken ?? '', 'slack')
  const [slackAllowedUsers, setSlackAllowedUsers] = field('slackAllowedUsers', config.slack?.allowedUsers?.join(', ') ?? '', 'slack')
  const [slackManifest, setSlackManifest] = useState<{ manifest: string; createAppUrl: string } | null>(null)
  const [slackManifestError, setSlackManifestError] = useState('')
  const [slackStatus, setSlackStatus] = useState('')
  const [isUnbindingSlackApp, setIsUnbindingSlackApp] = useState(false)

  const [isSaving, setIsSaving] = useState(false)
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saved' | 'error'>('idle')
  const [saveError, setSaveError] = useState('')

  // Platforms whose own allowedProjectRoots replace the global list below.
  const platformsWithOwnRoots = IM_TABS
    .filter((platform) => (config[platform]?.allowedProjectRoots?.length ?? 0) > 0)
    .map((platform) => t(`settings.adapters.${platform}` as const))

  // Pairing
  const [pairingCode, setPairingCode] = useState<string | null>(null)
  const [isGenerating, setIsGenerating] = useState(false)
  const [pendingUnbind, setPendingUnbind] = useState<{ platform: ImPlatform; userId: string | number; pairedAt: number | null } | null>(null)
  const [unbindFailed, setUnbindFailed] = useState(false)
  const unbindErrorId = useId()
  const [pendingAdapterUnbind, setPendingAdapterUnbind] = useState<PendingAdapterUnbind | null>(null)
  const pendingWhatsApp = typeof pendingAdapterUnbind === 'object' ? pendingAdapterUnbind : null
  const [isUnbinding, setIsUnbinding] = useState(false)

  useEffect(() => {
    void fetchConfig()
  }, [fetchConfig])

  useEffect(() => {
    if (!wechatSessionKey) return

    let cancelled = false
    let timer: number | null = null

    const poll = async () => {
      try {
        const result = await pollWechatLogin(wechatSessionKey)
        if (cancelled) return
        if (result.connected) {
          setWechatStatus(t('settings.adapters.wechatBindSuccess'))
          setWechatQrUrl(null)
          setWechatSessionKey(null)
          setIsWechatBinding(false)
          return
        }
        if (result.message) {
          setWechatStatus(result.message)
        }
        if (result.status === 'expired' || result.status === 'not_started') {
          setWechatQrUrl(null)
          setWechatSessionKey(null)
          setIsWechatBinding(false)
          return
        }
      } catch (err) {
        if (!cancelled) setWechatStatus(err instanceof Error ? err.message : 'WeChat bind failed')
      }

      if (!cancelled) {
        timer = window.setTimeout(() => void poll(), 1200)
      }
    }

    timer = window.setTimeout(() => void poll(), 1200)

    return () => {
      cancelled = true
      if (timer != null) window.clearTimeout(timer)
    }
  }, [wechatSessionKey, pollWechatLogin, t])

  useEffect(() => {
    if (!whatsappSessionKey) return

    let cancelled = false
    let timer: number | null = null

    const poll = async () => {
      try {
        const result = await pollWhatsAppLogin(whatsappSessionKey)
        if (cancelled) return
        if (result.connected) {
          setWhatsappStatus(t('settings.adapters.whatsappBindSuccess'))
          setWhatsappQrUrl(null)
          setWhatsappSessionKey(null)
          setIsWhatsAppBinding(false)
          return
        }
        if (result.qrDataUrl) {
          setWhatsappQrUrl(result.qrDataUrl)
        }
        if (result.message) {
          setWhatsappStatus(result.message)
        }
        if (result.status === 'expired' || result.status === 'error') {
          setWhatsappSessionKey(null)
          setIsWhatsAppBinding(false)
          return
        }
      } catch (err) {
        if (!cancelled) setWhatsappStatus(err instanceof Error ? err.message : t('settings.adapters.whatsappBindFailed'))
      }

      if (!cancelled) {
        timer = window.setTimeout(() => void poll(), 1200)
      }
    }

    timer = window.setTimeout(() => void poll(), 1200)

    return () => {
      cancelled = true
      if (timer != null) window.clearTimeout(timer)
    }
  }, [whatsappSessionKey, pollWhatsAppLogin, t])

  useEffect(() => {
    if (!dtRegistration || dtAuthStatus !== 'waiting') return

    let cancelled = false
    const poll = async () => {
      if (Date.now() > dtRegistration.expiresAt) {
        setDtAuthStatus('error')
        setDtAuthError(t('settings.adapters.dingtalkAuthExpired'))
        setDtRegistration(null)
        return
      }

      try {
        const result = await pollDingtalkRegistration(dtRegistration.deviceCode)
        if (cancelled) return
        if (result.status === 'SUCCESS') {
          setDtAuthStatus('bound')
          setDtRegistration(null)
          setDtAuthError('')
          await fetchConfig()
        } else if (result.status === 'FAIL' || result.status === 'EXPIRED') {
          setDtAuthStatus('error')
          setDtAuthError(result.failReason || t('settings.adapters.dingtalkAuthFailed'))
          setDtRegistration(null)
        }
      } catch (err) {
        if (!cancelled) {
          setDtAuthStatus('error')
          setDtAuthError(err instanceof Error ? err.message : t('settings.adapters.dingtalkAuthFailed'))
        }
      }
    }

    const timer = window.setInterval(poll, Math.max(1, dtRegistration.intervalSeconds) * 1000)
    void poll()
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [dtRegistration, dtAuthStatus, pollDingtalkRegistration, fetchConfig, t])

  // Feishu / WeCom / QQ all bind by scanning; only the endpoints differ.
  const feishuBinding = useQrBinding({
    start: useCallback(async () => {
      const begun = await beginFeishuRegistration()
      return {
        ...begun,
        verificationUrl: begun.verificationUri,
        pollIntervalMs: begun.intervalSeconds > 0 ? begun.intervalSeconds * 1000 : undefined,
      }
    }, [beginFeishuRegistration]),
    poll: useCallback(async (sessionKey: string) => {
      const result = await pollFeishuRegistration(sessionKey)
      return {
        connected: result.status === 'success',
        status: result.status,
        message: result.message,
        pollIntervalMs: result.intervalSeconds ? result.intervalSeconds * 1000 : undefined,
      }
    }, [pollFeishuRegistration]),
    successMessage: t('settings.adapters.feishuBindSuccess'),
    failureMessage: t('settings.adapters.feishuAuthFailed'),
  })

  const wecomBinding = useQrBinding({
    start: useCallback(() => startWecomLogin(), [startWecomLogin]),
    poll: useCallback((sessionKey: string) => pollWecomLogin(sessionKey), [pollWecomLogin]),
    successMessage: t('settings.adapters.wecomBindSuccess'),
    failureMessage: t('settings.adapters.wecomBindFailed'),
  })

  const qqBinding = useQrBinding({
    start: useCallback(() => startQqLogin(), [startQqLogin]),
    poll: useCallback((sessionKey: string) => pollQqLogin(sessionKey), [pollQqLogin]),
    successMessage: t('settings.adapters.qqBindSuccess'),
    failureMessage: t('settings.adapters.qqBindFailed'),
  })

  // The Slack manifest is static per build; fetch it once the tab is opened so
  // a user who never touches Slack pays nothing for it.
  useEffect(() => {
    if (activeIm !== 'slack' || slackManifest) return
    let cancelled = false
    void getSlackManifest()
      .then((info) => {
        if (!cancelled) setSlackManifest(info)
      })
      .catch((err) => {
        if (!cancelled) {
          setSlackManifestError(err instanceof Error ? err.message : t('settings.adapters.slackManifestFailed'))
        }
      })
    return () => {
      cancelled = true
    }
  }, [activeIm, slackManifest, getSlackManifest, t])

  // The "Saved" label fades after a moment. A timer started from `handleSave`
  // outlived the page: leaving Settings (or a test ending) within the two
  // seconds let it fire into an unmounted component.
  useEffect(() => {
    if (saveStatus !== 'saved') return
    const timer = setTimeout(() => setSaveStatus('idle'), 2000)
    return () => clearTimeout(timer)
  }, [saveStatus])

  async function handleSave() {
    setIsSaving(true)
    setSaveStatus('idle')
    setSaveError('')
    try {
      const patch: Partial<AdapterFileConfig> = {
        defaultProjectDir,
        allowedProjectRoots,
      }

      const tgUsers = splitAllowedUsers(tgAllowedUsers)
      const editedUsers = tgAllowedUsers !== (config.telegram?.allowedUsers?.join(', ') ?? '')
      if (editedUsers && tgUsers.some(id => !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) {
        throw new Error(t('settings.adapters.telegramInvalidId'))
      }
      patch.telegram = {
        botToken: tgBotToken,
        allowedUsers: editedUsers ? tgUsers.map(Number) : config.telegram?.allowedUsers ?? [],
      }

      const fsUsers = fsAllowedUsers
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)

      patch.feishu = {
        appId: fsAppId,
        appSecret: fsAppSecret,
        encryptKey: fsEncryptKey,
        verificationToken: fsVerificationToken,
        allowedUsers: fsUsers.length ? fsUsers : [],
        streamingCard: fsStreamingCard,
      }

      const wcUsers = wcAllowedUsers
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)

      patch.wechat = {
        allowedUsers: wcUsers.length ? wcUsers : [],
      }

      const waUsers = waAllowedUsers
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)

      patch.whatsapp = {
        allowedUsers: waUsers.length ? waUsers : [],
      }

      const dtUsers = dtAllowedUsers
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)

      patch.dingtalk = {
        clientId: dtClientId,
        clientSecret: dtClientSecret,
        allowedUsers: dtUsers.length ? dtUsers : [],
        endpoint: dtEndpoint,
        permissionCardTemplateId: dtPermissionCardTemplateId,
      }

      // WeCom and QQ credentials are owned by the QR binding, so only the
      // editable allowlist round-trips through Save — the same rule the
      // WeChat and WhatsApp panels follow.
      patch.wecom = {
        allowedUsers: splitAllowedUsers(wecomAllowedUsers),
      }

      patch.qq = {
        allowedUsers: splitAllowedUsers(qqAllowedUsers),
      }

      patch.slack = {
        botToken: slackBotToken,
        appToken: slackAppToken,
        allowedUsers: splitAllowedUsers(slackAllowedUsers),
      }

      await save(patch)
      setSaveStatus('saved')
    } catch (err) {
      setSaveStatus('error')
      setSaveError(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setIsSaving(false)
    }
  }

  const handleGenerateCode = useCallback(async () => {
    setIsGenerating(true)
    try {
      const code = await generatePairingCode()
      setPairingCode(code)
    } catch (err) {
      console.error('Failed to generate pairing code:', err)
    } finally {
      setIsGenerating(false)
    }
  }, [generatePairingCode])

  const handleWechatBind = useCallback(async () => {
    setIsWechatBinding(true)
    setWechatStatus('')
    try {
      const result = await startWechatLogin()
      if (!result.qrcodeUrl) {
        throw new Error(result.message || 'WeChat QR URL missing')
      }
      const qrDataUrl = await QRCode.toDataURL(result.qrcodeUrl, {
        errorCorrectionLevel: 'M',
        margin: 1,
        scale: 8,
      })
      setWechatQrUrl(qrDataUrl)
      setWechatSessionKey(result.sessionKey)
      setWechatStatus(result.message)
    } catch (err) {
      setWechatStatus(err instanceof Error ? err.message : 'WeChat bind failed')
      setIsWechatBinding(false)
    }
  }, [startWechatLogin])

  const handleWhatsAppBind = useCallback(async () => {
    setFailedWhatsAppUnbind(null)
    setIsWhatsAppBinding(true)
    setWhatsappStatus('')
    try {
      const result = await startWhatsAppLogin()
      if (result.qrDataUrl) {
        setWhatsappQrUrl(result.qrDataUrl)
      }
      setWhatsappSessionKey(result.sessionKey)
      setWhatsappStatus(result.message)
    } catch (err) {
      setWhatsappStatus(err instanceof Error ? err.message : t('settings.adapters.whatsappBindFailed'))
      setIsWhatsAppBinding(false)
    }
  }, [startWhatsAppLogin, t])

  const handleStartDingtalkAuth = useCallback(async () => {
    setIsStartingDtAuth(true)
    setDtAuthStatus('idle')
    setDtAuthError('')
    try {
      const begin = await beginDingtalkRegistration()
      setDtRegistration({
        deviceCode: begin.deviceCode,
        verificationUriComplete: begin.verificationUriComplete,
        qrDataUrl: begin.qrDataUrl,
        intervalSeconds: begin.intervalSeconds,
        expiresAt: Date.now() + begin.expiresInSeconds * 1000,
      })
      setDtAuthStatus('waiting')
    } catch (err) {
      setDtAuthStatus('error')
      setDtAuthError(err instanceof Error ? err.message : t('settings.adapters.dingtalkAuthFailed'))
    } finally {
      setIsStartingDtAuth(false)
    }
  }, [beginDingtalkRegistration, t])

  const handleUnbindWechatAccount = useCallback(async () => {
    setIsUnbindingWechatAccount(true)
    setWechatStatus('')
    try {
      await unbindWechatAccount()
      await fetchConfig()
      setWechatQrUrl(null)
      setWechatSessionKey(null)
      setWechatStatus(t('settings.adapters.wechatUnbound'))
    } catch (err) {
      setWechatStatus(err instanceof Error ? err.message : t('settings.adapters.wechatUnbindFailed'))
    } finally {
      setIsUnbindingWechatAccount(false)
      setIsWechatBinding(false)
      setPendingAdapterUnbind(null)
    }
  }, [unbindWechatAccount, fetchConfig, t])

  const handleUnbindDingtalkBot = useCallback(async () => {
    setIsUnbindingDtBot(true)
    setDtAuthError('')
    try {
      await unbindDingtalkBot()
      setDtAuthStatus('idle')
      setDtRegistration(null)
      await fetchConfig()
    } catch (err) {
      setDtAuthStatus('error')
      setDtAuthError(err instanceof Error ? err.message : t('settings.adapters.dingtalkUnbindFailed'))
    } finally {
      setIsUnbindingDtBot(false)
      setPendingAdapterUnbind(null)
    }
  }, [unbindDingtalkBot, fetchConfig, t])

  const handleUnbindWhatsAppAccount = useCallback(async () => {
    if (!pendingWhatsApp || isUnbindingWhatsAppAccount) return
    setIsUnbindingWhatsAppAccount(true)
    setFailedWhatsAppUnbind(null)
    setWhatsappStatus('')
    setWhatsappQrUrl(null)
    setWhatsappSessionKey(null)
    try {
      await unbindWhatsAppAccount(pendingWhatsApp)
      setWhatsappStatus(t('settings.adapters.whatsappUnbound'))
    } catch {
      setFailedWhatsAppUnbind(pendingWhatsApp)
    } finally {
      setIsUnbindingWhatsAppAccount(false)
      setIsWhatsAppBinding(false)
      setPendingAdapterUnbind(null)
      await fetchConfig()
    }
  }, [pendingWhatsApp, isUnbindingWhatsAppAccount, unbindWhatsAppAccount, fetchConfig, t])

  const handleUnbindFeishuApp = useCallback(async () => {
    setIsUnbindingFeishuApp(true)
    try {
      if (feishuBinding.sessionKey) await cancelFeishuRegistration(feishuBinding.sessionKey)
      await unbindFeishuApp()
      feishuBinding.reset(t('settings.adapters.feishuUnbound'))
    } catch (err) {
      feishuBinding.reset(err instanceof Error ? err.message : t('settings.adapters.feishuUnbindFailed'))
    } finally {
      setIsUnbindingFeishuApp(false)
      setPendingAdapterUnbind(null)
    }
  }, [unbindFeishuApp, cancelFeishuRegistration, feishuBinding, t])

  const handleUnbindWecomBot = useCallback(async () => {
    setIsUnbindingWecomBot(true)
    try {
      await unbindWecomBot()
      wecomBinding.reset(t('settings.adapters.wecomUnbound'))
    } catch (err) {
      wecomBinding.reset(err instanceof Error ? err.message : t('settings.adapters.wecomUnbindFailed'))
    } finally {
      setIsUnbindingWecomBot(false)
      setPendingAdapterUnbind(null)
    }
  }, [unbindWecomBot, wecomBinding, t])

  const handleUnbindQqBot = useCallback(async () => {
    setIsUnbindingQqBot(true)
    try {
      await unbindQqBot()
      qqBinding.reset(t('settings.adapters.qqUnbound'))
    } catch (err) {
      qqBinding.reset(err instanceof Error ? err.message : t('settings.adapters.qqUnbindFailed'))
    } finally {
      setIsUnbindingQqBot(false)
      setPendingAdapterUnbind(null)
    }
  }, [unbindQqBot, qqBinding, t])

  const handleUnbindSlackApp = useCallback(async () => {
    setIsUnbindingSlackApp(true)
    setSlackStatus('')
    try {
      await unbindSlackApp()
      setSlackStatus(t('settings.adapters.slackUnbound'))
    } catch (err) {
      // The dialog closes either way, so without this the tokens stay bound
      // and nothing on screen says so.
      setSlackStatus(err instanceof Error ? err.message : t('settings.adapters.slackUnbindFailed'))
    } finally {
      setIsUnbindingSlackApp(false)
      setPendingAdapterUnbind(null)
    }
  }, [unbindSlackApp, t])

  const confirmUnbind = useCallback(async () => {
    if (!pendingUnbind || isUnbinding) return
    setIsUnbinding(true)
    try {
      await removePairedUser(pendingUnbind.platform, pendingUnbind.userId, pendingUnbind.pairedAt)
    } catch {
      setUnbindFailed(true)
    } finally {
      setPendingUnbind(null)
      setIsUnbinding(false)
      await fetchConfig()
    }
  }, [pendingUnbind, isUnbinding, removePairedUser, fetchConfig])

  /**
   * Everything the account-unbind dialog needs, per target.
   *
   * Seven targets share one dialog; a chain of ternaries over label, body,
   * handler and loading flag was already hard to read at three and is where a
   * mismatched pair (this title, that handler) would hide.
   */
  const adapterUnbindTargets: Record<
    AdapterUnbindTarget,
    { label: string; body: string; onConfirm: () => Promise<void>; loading: boolean }
  > = {
    wechatAccount: {
      label: t('settings.adapters.wechatUnbindAccount'),
      body: t('settings.adapters.wechatUnbindAccountConfirm'),
      onConfirm: handleUnbindWechatAccount,
      loading: isUnbindingWechatAccount,
    },
    whatsappAccount: {
      label: t('settings.adapters.whatsappUnbindAccount'),
      body: `${pendingWhatsApp?.accountJid ?? ''} ${t('settings.adapters.whatsappUnbindAccountConfirm')}`,
      onConfirm: handleUnbindWhatsAppAccount,
      loading: isUnbindingWhatsAppAccount,
    },
    dingtalkBot: {
      label: t('settings.adapters.dingtalkUnbindBot'),
      body: t('settings.adapters.dingtalkUnbindBotConfirm'),
      onConfirm: handleUnbindDingtalkBot,
      loading: isUnbindingDtBot,
    },
    feishuApp: {
      label: t('settings.adapters.feishuUnbindApp'),
      body: t('settings.adapters.feishuUnbindAppConfirm'),
      onConfirm: handleUnbindFeishuApp,
      loading: isUnbindingFeishuApp,
    },
    wecomBot: {
      label: t('settings.adapters.wecomUnbindBot'),
      body: t('settings.adapters.wecomUnbindBotConfirm'),
      onConfirm: handleUnbindWecomBot,
      loading: isUnbindingWecomBot,
    },
    qqBot: {
      label: t('settings.adapters.qqUnbindBot'),
      body: t('settings.adapters.qqUnbindBotConfirm'),
      onConfirm: handleUnbindQqBot,
      loading: isUnbindingQqBot,
    },
    slackApp: {
      label: t('settings.adapters.slackUnbindApp'),
      body: t('settings.adapters.slackUnbindAppConfirm'),
      onConfirm: handleUnbindSlackApp,
      loading: isUnbindingSlackApp,
    },
  }
  const adapterUnbind = pendingAdapterUnbind && adapterUnbindTargets[
    typeof pendingAdapterUnbind === 'string' ? pendingAdapterUnbind : 'whatsappAccount'
  ]

  // Collect all paired users across platforms
  const allPairedUsers = IM_TABS.flatMap((platform) =>
    (config[platform]?.pairedUsers ?? []).map((user) => ({ ...user, platform })),
  )

  // Check pairing expiry
  const pairingExpiry = config.pairing?.expiresAt
  const isPairingActive = pairingExpiry ? Date.now() < pairingExpiry : false
  const minutesLeft = pairingExpiry ? Math.max(0, Math.ceil((pairingExpiry - Date.now()) / 60000)) : 0
  const hasSavedFeishuCredentials = Boolean(config.feishu?.appId && config.feishu?.appSecret)

  if (loadError) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <span id={loadErrorId} role="alert" className="text-sm text-[var(--color-error)]">{t('settings.adapters.loadFailed')}</span>
        <Button size="sm" variant="secondary" aria-describedby={loadErrorId} onClick={() => void fetchConfig()}>{t('common.retry')}</Button>
      </div>
    )
  }

  if (isLoading) {
    return (
      <div className="min-w-0">
        <div className="flex items-center justify-center py-12">
          <LoadingState label={t('common.loading')} variant="inline" size="md" />
        </div>
      </div>
    )
  }

  const wechatTone: Tone = config.wechat?.accountId ? 'success' : isWechatBinding ? 'info' : 'neutral'
  const whatsappTone: Tone = config.whatsapp?.accountJid ? 'success' : isWhatsAppBinding ? 'info' : 'neutral'
  const dingtalkTone: Tone = dtAuthStatus === 'error'
    ? 'danger'
    : dtAuthStatus === 'waiting'
      ? 'info'
      : dtAuthStatus === 'bound' || config.dingtalk?.clientId
        ? 'success'
        : 'neutral'

  return (
    <div className="min-w-0">
      {/* Page header. The pane opened straight onto its description, the only
          one of the sixteen sections without a title. */}
      <SettingsPageHeader
        title={t('settings.tab.adapters')}
        description={(
          <>
            {t('settings.adapters.description')}{' '}
            <a
              href={IM_CONFIG_DOCS_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 rounded-[var(--radius-xs)] text-[var(--color-text-accent)] transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-surface)]"
            >
              {t('settings.adapters.configurationDocs')}
              <ExternalLink size={12} strokeWidth={2} aria-hidden="true" />
            </a>
            {t('settings.adapters.descriptionAfterDocs')}
          </>
        )}
      />

      {/* Pairing */}
      <section className="mt-5">
        <SettingsGroup>
          <SettingsRow
            title={t('settings.adapters.pairing')}
            description={t('settings.adapters.pairingDesc')}
          >
            {!pairingCode && isPairingActive && (
              <span className="text-xs tabular-nums text-[var(--color-text-tertiary)]">
                {t('settings.adapters.codeExpiresIn')} {minutesLeft} {t('settings.adapters.minutes')}
              </span>
            )}
            <Button variant="secondary" size="sm" onClick={handleGenerateCode} loading={isGenerating}>
              {pairingCode || isPairingActive ? t('settings.adapters.regenerateCode') : t('settings.adapters.generateCode')}
            </Button>
          </SettingsRow>

          {pairingCode && (
            <SettingsBlock>
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-[var(--radius-md)] bg-[var(--color-surface-container)] px-3 py-2.5">
                <span className="font-mono text-[22px] font-medium leading-none tabular-nums text-[var(--color-text-primary)]">
                  {pairingCode}
                </span>
                <span className="text-xs tabular-nums text-[var(--color-text-tertiary)]">
                  {t('settings.adapters.codeExpiresIn')} 60 {t('settings.adapters.minutes')}
                </span>
              </div>
              <p className="mt-2 text-xs leading-[1.5] text-[var(--color-text-tertiary)]">{t('settings.adapters.pairingCodeHint')}</p>
            </SettingsBlock>
          )}

          {/* Paired users list */}
          <SettingsBlock>
            <div className="flex items-center gap-1.5">
              <h4 className="text-xs font-semibold text-[var(--color-text-tertiary)]">{t('settings.adapters.pairedUsers')}</h4>
              {allPairedUsers.length > 0 && (
                <span className="font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]">{allPairedUsers.length}</span>
              )}
            </div>
            {unbindFailed && (
              <p id={unbindErrorId} role="alert" className="mt-2 text-xs text-[var(--color-error)]">
                {t('settings.adapters.unbindUserFailed')}
              </p>
            )}
            {allPairedUsers.length === 0 ? (
              <p className="mt-1 text-xs text-[var(--color-text-tertiary)]">{t('settings.adapters.noPairedUsers')}</p>
            ) : (
              <ul className="-mx-2 mt-1.5 grid gap-0.5">
                {allPairedUsers.map((user) => (
                  <li
                    key={`${user.platform}-${user.userId}`}
                    className="flex min-h-[36px] items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1 transition-colors hover:bg-[var(--color-surface-hover)]"
                  >
                    <Badge size="xs">{t(`settings.adapters.platform.${user.platform}`)}</Badge>
                    <span className="min-w-0 truncate text-[13px] text-[var(--color-text-primary)]">{user.displayName || user.userId}</span>
                    {user.pairedAt != null && (
                      <span className="shrink-0 text-xs tabular-nums text-[var(--color-text-tertiary)]">
                        {new Date(user.pairedAt).toLocaleDateString()}
                      </span>
                    )}
                    <Button
                      variant="danger-ghost"
                      size="sm"
                      className="ml-auto"
                      aria-describedby={unbindFailed ? unbindErrorId : undefined}
                      onClick={() => {
                        setUnbindFailed(false)
                        setPendingUnbind({ platform: user.platform, userId: user.userId, pairedAt: user.pairedAt ?? null })
                      }}
                    >
                      {t('settings.adapters.unbind')}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </SettingsBlock>
        </SettingsGroup>
      </section>

      {/* Server URL —— 之前是个手填字段，但桌面端启动 adapter sidecar
          时已经把 server 的动态端口通过 ADAPTER_SERVER_URL env var 注进去了，
          loadConfig() 里 env 优先级高于这里的 file value，所以这个字段在桌面
          运行时完全不会被读到。用户也根本不知道该填什么端口（每次启动随机）。
          Standalone 模式（直接 bun run adapters/...）保留 file 字段兜底就够了。 */}

      <section className="mt-5">
        <SettingsGroup>
          {/* Default Project */}
          <SettingsRow
            title={t('settings.adapters.defaultProject')}
            description={t('settings.adapters.defaultProjectHint')}
          >
            {defaultProjectDir && (
              <Button variant="ghost" size="sm" onClick={() => setDefaultProjectDir('')}>
                {t('settings.adapters.clearDefaultProject')}
              </Button>
            )}
            <div className="min-w-0 max-w-full">
              <DirectoryPicker value={defaultProjectDir} onChange={setDefaultProjectDir} />
            </div>
          </SettingsRow>

          {/* Allowed project roots —— 这是 IM 通道真正的边界。刻意和「默认项目」分开：
              「默认项目」只决定新会话开在哪，一度被当成唯一允许的根目录，导致 /projects
              只剩下那一个项目（#1191）。留空 = 主目录，足以覆盖绝大多数用法。 */}
          <SettingsRow
            title={t('settings.adapters.allowedRoots')}
            description={t('settings.adapters.allowedRootsHint')}
            footer={(
              <>
                {allowedProjectRoots.length > 0 ? (
                  <ul className="grid gap-1">
                    {allowedProjectRoots.map((root) => (
                      <li
                        key={root}
                        className="flex items-center justify-between gap-2 rounded-[var(--radius-md)] bg-[var(--color-surface-container)] py-1 pl-3 pr-1"
                      >
                        <span className="truncate font-mono text-[11px] text-[var(--color-text-secondary)]" title={root}>{root}</span>
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={t('settings.adapters.removeAllowedRoot')}
                          onClick={() => setAllowedProjectRoots((prev) => prev.filter((item) => item !== root))}
                        >
                          {t('settings.adapters.removeAllowedRoot')}
                        </Button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs leading-[1.5] text-[var(--color-text-secondary)]">
                    {t('settings.adapters.allowedRootsDefault')}
                  </p>
                )}
                {/* A platform-level list replaces the global one, and the docs teach
                    hand-editing adapters.json — so say it, rather than letting a save
                    here look like it applied everywhere. */}
                {platformsWithOwnRoots.length > 0 && (
                  <StatusBanner tone="warning" className="mt-2.5">
                    {t('settings.adapters.allowedRootsOverridden', {
                      platforms: platformsWithOwnRoots.join(', '),
                    })}
                  </StatusBanner>
                )}
              </>
            )}
          >
            <DirectoryPicker
              value=""
              onChange={(dir) => {
                if (!dir) return
                setAllowedProjectRoots((prev) => (prev.includes(dir) ? prev : [...prev, dir]))
              }}
            />
          </SettingsRow>
        </SettingsGroup>
      </section>

      {/* IM Adapter Tabs */}
      <SettingsSection title={t('settings.adapters.imTabs')}>
        <SettingsGroup>
          <div className="@container flex min-w-0 px-3 py-2.5">
            <SegmentedControl
              as="tablist"
              tabs={imTabs}
              label={t('settings.adapters.imTabs')}
              items={IM_TABS.map((tab) => ({ value: tab, label: t(`settings.adapters.${tab}` as const) }))}
              value={activeIm}
              onChange={setActiveIm}
              size="sm"
              className="w-full *:grow *:basis-[calc(50%-2px)] @[360px]:*:basis-[calc(25%-2px)] @[720px]:*:basis-0"
            />
          </div>

          {activeIm === 'feishu' && (
            <div {...imPanel}>
              {/* Scan-to-create is the primary path: the confirmation page
                  pre-fills the exact scopes and events this adapter calls, and
                  the credentials never pass through the user's clipboard. */}
              <QrBindPanel
                title={t('settings.adapters.feishuQrTitle')}
                description={t('settings.adapters.feishuQrDesc')}
                bindLabel={hasSavedFeishuCredentials
                  ? t('settings.adapters.feishuRebind')
                  : t('settings.adapters.feishuStartAuth')}
                unbindLabel={t('settings.adapters.feishuUnbindApp')}
                qrAlt={t('settings.adapters.feishuQrAlt')}
                waitingLabel={t('settings.adapters.feishuWaiting')}
                binding={feishuBinding}
                isBound={hasSavedFeishuCredentials}
                isUnbinding={isUnbindingFeishuApp}
                onUnbind={() => setPendingAdapterUnbind('feishuApp')}
              />
              {!hasSavedFeishuCredentials && (
                <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex min-w-0 gap-3">
                    <Bot size={16} strokeWidth={1.75} aria-hidden="true" className="mt-0.5 shrink-0 text-[var(--color-text-tertiary)]" />
                    <div className="min-w-0">
                      <h4 className={ROW_TITLE}>{t('settings.adapters.feishuCreateBotTitle')}</h4>
                      <p className={ROW_DESC}>{t('settings.adapters.feishuCreateBotDesc')}</p>
                      <ol className="mt-2 space-y-1 text-xs leading-[1.5] text-[var(--color-text-secondary)]">
                        <li>1. {t('settings.adapters.feishuCreateBotStepCreate')}</li>
                        <li>2. {t('settings.adapters.feishuCreateBotStepFill')}</li>
                      </ol>
                    </div>
                  </div>
                  <a
                    href={FEISHU_CREATE_BOT_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={LINK_BUTTON}
                  >
                    {t('settings.adapters.feishuCreateBotAction')}
                    <ExternalLink size={12} strokeWidth={2} aria-hidden="true" />
                  </a>
                </div>
              )}
              <div className="grid gap-4 p-4">
                <div className="grid grid-cols-2 gap-4">
                  <Input
                    label={t('settings.adapters.appId')}
                    value={fsAppId}
                    onChange={(e) => setFsAppId(e.target.value)}
                    placeholder={t('settings.adapters.appIdPlaceholder')}
                  />
                  <Input
                    label={t('settings.adapters.appSecret')}
                    type="password"
                    value={fsAppSecret}
                    onChange={(e) => setFsAppSecret(e.target.value)}
                    placeholder={t('settings.adapters.appSecretPlaceholder')}
                  />
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <Input
                    label={t('settings.adapters.encryptKey')}
                    type="password"
                    value={fsEncryptKey}
                    onChange={(e) => setFsEncryptKey(e.target.value)}
                    placeholder={t('settings.adapters.encryptKeyPlaceholder')}
                  />
                  <Input
                    label={t('settings.adapters.verificationToken')}
                    type="password"
                    value={fsVerificationToken}
                    onChange={(e) => setFsVerificationToken(e.target.value)}
                    placeholder={t('settings.adapters.verificationTokenPlaceholder')}
                  />
                </div>
                <Input
                  label={t('settings.adapters.allowedUsers')}
                  value={fsAllowedUsers}
                  onChange={(e) => setFsAllowedUsers(e.target.value)}
                  placeholder={t('settings.adapters.fsAllowedUsersPlaceholder')}
                  hint={t('settings.adapters.allowedUsersHint')}
                />
              </div>
              <SettingsSwitchRow
                title={t('settings.adapters.streamingCard')}
                description={t('settings.adapters.streamingCardDesc')}
                checked={fsStreamingCard}
                onChange={setFsStreamingCard}
              />
            </div>
          )}

          {activeIm === 'wechat' && (
            <div {...imPanel}>
              <div className="px-4 py-3.5">
                <PanelHead
                  tone={wechatTone}
                  title={config.wechat?.accountId ? t('settings.adapters.wechatConnected') : t('settings.adapters.wechatNotConnected')}
                  description={t('settings.adapters.wechatQrHint')}
                  actions={(
                    <>
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<QrCode size={14} strokeWidth={1.75} aria-hidden="true" />}
                        onClick={handleWechatBind}
                        loading={isWechatBinding && !wechatQrUrl}
                      >
                        {config.wechat?.accountId ? t('settings.adapters.wechatRebind') : t('settings.adapters.wechatBind')}
                      </Button>
                      {config.wechat?.accountId && (
                        <Button variant="danger-ghost" size="sm" onClick={() => setPendingAdapterUnbind('wechatAccount')} loading={isUnbindingWechatAccount}>
                          {t('settings.adapters.wechatUnbindAccount')}
                        </Button>
                      )}
                    </>
                  )}
                />

                {config.wechat?.accountId && <WechatConnection key={config.wechat.accountId} />}
                {wechatQrUrl && (
                  <QrArea src={wechatQrUrl} alt={t('settings.adapters.wechatQrAlt')}>
                    <p className={STATUS_TEXT}>{wechatStatus || t('settings.adapters.wechatWaiting')}</p>
                  </QrArea>
                )}

                {!wechatQrUrl && wechatStatus && (
                  <p className={`mt-2 pl-5 ${STATUS_TEXT}`}>{wechatStatus}</p>
                )}
              </div>

              <div className="p-4">
                <Input
                  label={t('settings.adapters.allowedUsers')}
                  value={wcAllowedUsers}
                  onChange={(e) => setWcAllowedUsers(e.target.value)}
                  placeholder={t('settings.adapters.wcAllowedUsersPlaceholder')}
                  hint={t('settings.adapters.wechatAllowedUsersHint')}
                />
              </div>
            </div>
          )}

          {activeIm === 'dingtalk' && (
            <div {...imPanel}>
              <div className="px-4 py-3.5">
                <PanelHead
                  tone={dingtalkTone}
                  title={t('settings.adapters.dingtalkQrTitle')}
                  description={t('settings.adapters.dingtalkQrDesc')}
                  actions={(
                    <>
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<QrCode size={14} strokeWidth={1.75} aria-hidden="true" />}
                        onClick={handleStartDingtalkAuth}
                        loading={isStartingDtAuth}
                      >
                        {t('settings.adapters.dingtalkStartAuth')}
                      </Button>
                      {(config.dingtalk?.clientId || dtClientId) && (
                        <Button variant="danger-ghost" size="sm" onClick={() => setPendingAdapterUnbind('dingtalkBot')} loading={isUnbindingDtBot}>
                          {t('settings.adapters.dingtalkUnbindBot')}
                        </Button>
                      )}
                    </>
                  )}
                />

                {dtRegistration && (
                  <QrArea src={dtRegistration.qrDataUrl} alt={t('settings.adapters.dingtalkQrAlt')}>
                    <p className={STATUS_TEXT}>{t('settings.adapters.dingtalkWaiting')}</p>
                    <a
                      href={dtRegistration.verificationUriComplete}
                      target="_blank"
                      rel="noreferrer"
                      className={URL_LINK}
                    >
                      {dtRegistration.verificationUriComplete}
                    </a>
                  </QrArea>
                )}

                {dtAuthStatus === 'bound' && (
                  <StatusBanner tone="success" className="ml-5 mt-3">{t('settings.adapters.dingtalkBound')}</StatusBanner>
                )}
                {dtAuthStatus === 'error' && (
                  <StatusBanner tone="error" className="ml-5 mt-3">{dtAuthError}</StatusBanner>
                )}
              </div>

              <div className="grid gap-4 p-4">
                <div className="grid grid-cols-2 gap-4">
                  <Input
                    label={t('settings.adapters.dingtalkClientId')}
                    value={dtClientId}
                    onChange={(e) => setDtClientId(e.target.value)}
                    placeholder={t('settings.adapters.dingtalkClientIdPlaceholder')}
                  />
                  <Input
                    label={t('settings.adapters.dingtalkClientSecret')}
                    type="password"
                    value={dtClientSecret}
                    onChange={(e) => setDtClientSecret(e.target.value)}
                    placeholder={t('settings.adapters.dingtalkClientSecretPlaceholder')}
                  />
                </div>
                <Input
                  label={t('settings.adapters.dingtalkEndpoint')}
                  value={dtEndpoint}
                  onChange={(e) => setDtEndpoint(e.target.value)}
                  placeholder={t('settings.adapters.dingtalkEndpointPlaceholder')}
                />
                <Input
                  label={t('settings.adapters.dingtalkPermissionCardTemplateId')}
                  value={dtPermissionCardTemplateId}
                  onChange={(e) => setDtPermissionCardTemplateId(e.target.value)}
                  placeholder={t('settings.adapters.dingtalkPermissionCardTemplateIdPlaceholder')}
                  hint={t('settings.adapters.dingtalkPermissionCardTemplateIdHint')}
                />
                <Input
                  label={t('settings.adapters.allowedUsers')}
                  value={dtAllowedUsers}
                  onChange={(e) => setDtAllowedUsers(e.target.value)}
                  placeholder={t('settings.adapters.dtAllowedUsersPlaceholder')}
                  hint={t('settings.adapters.allowedUsersHint')}
                />
              </div>
            </div>
          )}

          {activeIm === 'telegram' && (
            <div {...imTabs.panelProps('telegram')} className="grid gap-4 p-4">
              <Input
                label={t('settings.adapters.botToken')}
                type="password"
                value={tgBotToken}
                onChange={(e) => setTgBotToken(e.target.value)}
                placeholder={t('settings.adapters.botTokenPlaceholder')}
              />
              <Input
                label={t('settings.adapters.allowedUsers')}
                value={tgAllowedUsers}
                onChange={(e) => setTgAllowedUsers(e.target.value)}
                placeholder={t('settings.adapters.tgAllowedUsersPlaceholder')}
                hint={t('settings.adapters.allowedUsersHint')}
              />
            </div>
          )}

          {activeIm === 'whatsapp' && (
            <div {...imPanel}>
              <div className="px-4 py-3.5">
                <PanelHead
                  tone={whatsappTone}
                  title={config.whatsapp?.accountJid ? t('settings.adapters.whatsappConnected') : t('settings.adapters.whatsappNotConnected')}
                  description={t('settings.adapters.whatsappQrHint')}
                  detail={config.whatsapp?.accountJid
                    ? <p className="mt-1 truncate font-mono text-[11px] text-[var(--color-text-tertiary)]">{config.whatsapp.accountJid}</p>
                    : null}
                  actions={(
                    <>
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<QrCode size={14} strokeWidth={1.75} aria-hidden="true" />}
                        onClick={handleWhatsAppBind}
                        disabled={isUnbindingWhatsAppAccount}
                        loading={isWhatsAppBinding && !whatsappQrUrl}
                      >
                        {config.whatsapp?.accountJid ? t('settings.adapters.whatsappRebind') : t('settings.adapters.whatsappBind')}
                      </Button>
                      {config.whatsapp?.accountJid && (
                        <Button
                          variant="danger-ghost"
                          size="sm"
                          loading={isUnbindingWhatsAppAccount}
                          aria-describedby={currentUnbindFailed ? whatsappUnbindErrorId : undefined}
                          onClick={() => {
                            const account = config.whatsapp
                            if (account?.accountJid) setPendingAdapterUnbind({
                              accountJid: account.accountJid, bindingId: account.bindingId ?? null,
                            })
                          }}
                        >
                          {t('settings.adapters.whatsappUnbindAccount')}
                        </Button>
                      )}
                    </>
                  )}
                />

                {whatsappQrUrl && (
                  <QrArea src={whatsappQrUrl} alt={t('settings.adapters.whatsappQrAlt')}>
                    <p className={STATUS_TEXT}>{whatsappStatus || t('settings.adapters.whatsappWaiting')}</p>
                  </QrArea>
                )}

                {!whatsappQrUrl && whatsappStatus && (
                  <p className={`mt-2 pl-5 ${STATUS_TEXT}`}>{whatsappStatus}</p>
                )}
                {failedWhatsAppUnbind && (
                  <p id={whatsappUnbindErrorId} role="alert" className="mt-2 pl-5 text-xs text-[var(--color-error)]">{t('settings.adapters.whatsappUnbindFailed')}</p>
                )}
              </div>

              <div className="p-4">
                <Input
                  label={t('settings.adapters.allowedUsers')}
                  value={waAllowedUsers}
                  onChange={(e) => setWaAllowedUsers(e.target.value)}
                  placeholder={t('settings.adapters.waAllowedUsersPlaceholder')}
                  hint={t('settings.adapters.whatsappAllowedUsersHint')}
                />
              </div>
            </div>
          )}

          {activeIm === 'wecom' && (
            <div {...imPanel}>
              <QrBindPanel
                title={t('settings.adapters.wecomQrTitle')}
                description={t('settings.adapters.wecomQrDesc')}
                bindLabel={config.wecom?.botId
                  ? t('settings.adapters.wecomRebind')
                  : t('settings.adapters.wecomBind')}
                unbindLabel={t('settings.adapters.wecomUnbindBot')}
                qrAlt={t('settings.adapters.wecomQrAlt')}
                waitingLabel={t('settings.adapters.wecomWaiting')}
                binding={wecomBinding}
                isBound={Boolean(config.wecom?.botId)}
                boundDetail={config.wecom?.botId}
                isUnbinding={isUnbindingWecomBot}
                onUnbind={() => setPendingAdapterUnbind('wecomBot')}
              />

              <div className="p-4">
                <Input
                  label={t('settings.adapters.allowedUsers')}
                  value={wecomAllowedUsers}
                  onChange={(e) => setWecomAllowedUsers(e.target.value)}
                  placeholder={t('settings.adapters.wecomAllowedUsersPlaceholder')}
                  hint={t('settings.adapters.wecomAllowedUsersHint')}
                />
              </div>
            </div>
          )}

          {activeIm === 'qq' && (
            <div {...imPanel}>
              <QrBindPanel
                title={t('settings.adapters.qqQrTitle')}
                description={t('settings.adapters.qqQrDesc')}
                bindLabel={config.qq?.appId
                  ? t('settings.adapters.qqRebind')
                  : t('settings.adapters.qqBind')}
                unbindLabel={t('settings.adapters.qqUnbindBot')}
                qrAlt={t('settings.adapters.qqQrAlt')}
                waitingLabel={t('settings.adapters.qqWaiting')}
                binding={qqBinding}
                isBound={Boolean(config.qq?.appId)}
                boundDetail={config.qq?.appId}
                isUnbinding={isUnbindingQqBot}
                onUnbind={() => setPendingAdapterUnbind('qqBot')}
              />

              <div className="p-4">
                <Input
                  label={t('settings.adapters.allowedUsers')}
                  value={qqAllowedUsers}
                  onChange={(e) => setQqAllowedUsers(e.target.value)}
                  placeholder={t('settings.adapters.qqAllowedUsersPlaceholder')}
                  hint={t('settings.adapters.qqAllowedUsersHint')}
                />
              </div>
            </div>
          )}

          {activeIm === 'slack' && (
            <div {...imPanel}>
              {/* Slack has no scan flow. The manifest is the closest equivalent:
                  one link that opens the create-app dialog fully configured. */}
              <div className="px-4 py-3.5">
                <PanelHead
                  title={t('settings.adapters.slackCreateAppTitle')}
                  description={t('settings.adapters.slackCreateAppDesc')}
                  detail={(
                    <ol className="mt-2 space-y-1 text-xs leading-[1.5] text-[var(--color-text-secondary)]">
                      <li>1. {t('settings.adapters.slackStepCreate')}</li>
                      <li>2. {t('settings.adapters.slackStepInstall')}</li>
                      <li>3. {t('settings.adapters.slackStepTokens')}</li>
                    </ol>
                  )}
                  actions={(slackManifest || config.slack?.botToken || slackBotToken) ? (
                    <>
                      {slackManifest && (
                        <a
                          href={slackManifest.createAppUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={LINK_BUTTON}
                        >
                          {t('settings.adapters.slackCreateAppAction')}
                          <ExternalLink size={12} strokeWidth={2} aria-hidden="true" />
                        </a>
                      )}
                      {(config.slack?.botToken || slackBotToken) && (
                        <Button variant="danger-ghost" size="sm" onClick={() => setPendingAdapterUnbind('slackApp')} loading={isUnbindingSlackApp}>
                          {t('settings.adapters.slackUnbindApp')}
                        </Button>
                      )}
                    </>
                  ) : null}
                />

                {slackManifest && (
                  <details className="group mt-3 text-xs text-[var(--color-text-secondary)]">
                    <summary className="inline-flex cursor-pointer select-none list-none items-center gap-1 rounded-[var(--radius-sm)] transition-colors hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] [&::-webkit-details-marker]:hidden">
                      <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" className="transition-transform group-open:rotate-90" />
                      {t('settings.adapters.slackManifestToggle')}
                    </summary>
                    <pre className="mt-2 max-h-56 overflow-auto rounded-[var(--radius-md)] bg-[var(--color-surface-container)] p-3 font-mono text-[11px] leading-5 text-[var(--color-text-secondary)]">
                      {slackManifest.manifest}
                    </pre>
                  </details>
                )}
                {slackManifestError && (
                  <StatusBanner tone="error" className="mt-3">{slackManifestError}</StatusBanner>
                )}
                {slackStatus && (
                  <p className={`mt-2 ${STATUS_TEXT}`}>{slackStatus}</p>
                )}
              </div>

              <div className="grid gap-4 p-4">
                <div className="grid grid-cols-2 gap-4">
                  <Input
                    label={t('settings.adapters.slackBotToken')}
                    type="password"
                    value={slackBotToken}
                    onChange={(e) => setSlackBotToken(e.target.value)}
                    placeholder={t('settings.adapters.slackBotTokenPlaceholder')}
                  />
                  <Input
                    label={t('settings.adapters.slackAppToken')}
                    type="password"
                    value={slackAppToken}
                    onChange={(e) => setSlackAppToken(e.target.value)}
                    placeholder={t('settings.adapters.slackAppTokenPlaceholder')}
                  />
                </div>
                <Input
                  label={t('settings.adapters.allowedUsers')}
                  value={slackAllowedUsers}
                  onChange={(e) => setSlackAllowedUsers(e.target.value)}
                  placeholder={t('settings.adapters.slackAllowedUsersPlaceholder')}
                  hint={t('settings.adapters.allowedUsersHint')}
                />
              </div>
            </div>
          )}
        </SettingsGroup>
      </SettingsSection>

      {/* Save */}
      <div className="mt-5 flex items-center gap-3">
        <Button variant="primary" size="base" onClick={handleSave} loading={isSaving}
          aria-describedby={saveStatus === 'error' ? saveErrorId : undefined}>
          {saveStatus === 'saved' ? t('settings.adapters.saved') : t('settings.adapters.save')}
        </Button>
        {saveStatus === 'saved' && (
          <span className="inline-flex items-center gap-1.5 text-xs text-[var(--color-success)]">
            <CircleCheck size={14} strokeWidth={1.75} aria-hidden="true" />
            {t('settings.adapters.saved')}
          </span>
        )}
        {saveStatus === 'error' && (
          <span role="alert" id={saveErrorId} className="inline-flex min-w-0 items-center gap-1.5 text-xs text-[var(--color-error)]">
            <CircleAlert size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
            {saveError}
          </span>
        )}
      </div>

      <ConfirmDialog
        open={pendingUnbind !== null}
        onClose={() => {
          if (isUnbinding) return
          setPendingUnbind(null)
        }}
        onConfirm={confirmUnbind}
        title={t('settings.adapters.unbind')}
        body={t('settings.adapters.unbindConfirm')}
        confirmLabel={t('settings.adapters.unbind')}
        cancelLabel={t('common.cancel')}
        confirmVariant="danger"
        loading={isUnbinding}
      />
      <ConfirmDialog
        open={pendingAdapterUnbind !== null}
        onClose={() => {
          if (adapterUnbind?.loading) return
          setPendingAdapterUnbind(null)
        }}
        onConfirm={adapterUnbind?.onConfirm ?? (async () => {})}
        title={adapterUnbind?.label ?? ''}
        body={adapterUnbind?.body ?? ''}
        confirmLabel={adapterUnbind?.label ?? ''}
        cancelLabel={t('common.cancel')}
        confirmVariant="danger"
        loading={adapterUnbind?.loading ?? false}
      />
    </div>
  )
}

/**
 * The head line of a binding section inside the IM card: status dot, title,
 * description, and the section's actions pinned right.
 */
function PanelHead({
  tone,
  title,
  description,
  detail,
  actions,
}: {
  tone?: Tone
  title: string
  description: string
  detail?: ReactNode
  actions?: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-start gap-3">
      <div className="flex min-w-0 flex-1 basis-48 gap-3">
        {tone && <StatusDot tone={tone} size="md" className="mt-1.5" />}
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <h4 className={ROW_TITLE}>{title}</h4>
          <p className={ROW_DESC}>{description}</p>
          {detail}
        </div>
      </div>
      {actions && <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}

/** A live QR code and the status lines beside it, indented under the head's text. */
function QrArea({ src, alt, children }: { src?: string | null; alt: string; children: ReactNode }) {
  return (
    <div className="mt-3 flex flex-wrap items-start gap-4 pl-5">
      {src && <img src={src} alt={alt} className={QR_IMAGE} />}
      <div className="min-w-0 flex-1 space-y-1.5 pt-1">{children}</div>
    </div>
  )
}

const BANNER_TONE = {
  success: 'bg-[var(--color-success-container)] text-[var(--color-on-success-container)]',
  warning: 'bg-[var(--color-warning-container)] text-[var(--color-on-warning-container)]',
  error: 'bg-[var(--color-error-container)] text-[var(--color-on-error-container)]',
} as const

function StatusBanner({
  tone,
  className,
  children,
}: {
  tone: keyof typeof BANNER_TONE
  className?: string
  children: ReactNode
}) {
  const Icon = tone === 'success' ? CircleCheck : tone === 'error' ? CircleAlert : TriangleAlert
  return (
    <div className={cx('flex items-start gap-2 rounded-[var(--radius-md)] px-3 py-2 text-xs leading-[1.5]', BANNER_TONE[tone], className)}>
      <Icon size={14} strokeWidth={1.75} aria-hidden="true" className="mt-px shrink-0" />
      <span className="min-w-0 break-words">{children}</span>
    </div>
  )
}

/**
 * The scan-to-bind section shared by Feishu, WeCom and QQ.
 *
 * All three show the same four things — a title, a bind button, the QR image
 * while an attempt is live, and the current status line — so the panel is one
 * component rather than three copies that drift.
 */
function QrBindPanel({
  title,
  description,
  bindLabel,
  unbindLabel,
  qrAlt,
  waitingLabel,
  binding,
  isBound,
  boundDetail,
  isUnbinding,
  onUnbind,
}: {
  title: string
  description: string
  bindLabel: string
  unbindLabel: string
  qrAlt: string
  waitingLabel: string
  binding: QrBindingState & { begin: () => Promise<void> }
  isBound: boolean
  boundDetail?: string
  isUnbinding: boolean
  onUnbind: () => void
}) {
  // The image is generated server-side and that can fail silently, so the
  // panel keys off the live attempt rather than the picture: the button stops
  // spinning once the code exists, and the raw URL is offered as a fallback.
  const attemptActive = Boolean(binding.sessionKey)
  const tone: Tone = attemptActive ? 'info' : isBound ? 'success' : 'neutral'
  return (
    <div className="px-4 py-3.5">
      <PanelHead
        tone={tone}
        title={title}
        description={description}
        detail={isBound && boundDetail
          ? <p className="mt-1 truncate font-mono text-[11px] text-[var(--color-text-tertiary)]">{boundDetail}</p>
          : null}
        actions={(
          <>
            <Button
              variant="secondary"
              size="sm"
              icon={<QrCode size={14} strokeWidth={1.75} aria-hidden="true" />}
              onClick={() => void binding.begin()}
              loading={binding.isBinding && !attemptActive}
            >
              {bindLabel}
            </Button>
            {isBound && (
              <Button variant="danger-ghost" size="sm" onClick={onUnbind} loading={isUnbinding}>
                {unbindLabel}
              </Button>
            )}
          </>
        )}
      />

      {attemptActive && (
        <QrArea src={binding.qrDataUrl} alt={qrAlt}>
          <p className={STATUS_TEXT}>{binding.status || waitingLabel}</p>
          {binding.verificationUrl && (
            <a
              href={binding.verificationUrl}
              target="_blank"
              rel="noreferrer"
              className={URL_LINK}
            >
              {binding.verificationUrl}
            </a>
          )}
        </QrArea>
      )}

      {!attemptActive && binding.status && (
        <p className={`mt-2 pl-5 ${STATUS_TEXT}`}>{binding.status}</p>
      )}
    </div>
  )
}

/** Comma-separated allowlist input → the string[] the config stores. */
function splitAllowedUsers(value: string): string[] {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}
