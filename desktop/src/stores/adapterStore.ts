import { create } from 'zustand'
import { adaptersApi } from '../api/adapters'
import type { AdapterFileConfig, WhatsAppConfirmation } from '../types/adapter'
import type {
  DingtalkRegistrationBegin,
  DingtalkRegistrationPoll,
  FeishuRegistrationBegin,
  QrLoginStart,
  SlackManifestInfo,
} from '../api/adapters'
import { getDesktopHost } from '../lib/desktopHost'

/**
 * Desktop host trigger: let the app process kill + respawn adapter sidecar,
 * 让 ~/.claude/adapters.json 里的最新凭据被新进程读到，建立飞书 / Telegram / 微信 / 钉钉 / WhatsApp
 * 的 WebSocket 连接。
 *
 * 在非桌面环境（纯浏览器调试 / 单元测试）这会安静跳过 —— 那种场景下
 * 本来也没有 sidecar 可重启。
 */
async function notifyDesktopRestartAdapters(): Promise<string | null> {
  const host = getDesktopHost()
  if (!host.isDesktop) return null

  try {
    await host.adapters.restartSidecar()
    return null
  } catch (err) {
    // 不阻塞保存流程 —— 配置文件已经写入，下次启动 App 也会生效
    if (typeof console !== 'undefined') {
      console.warn('[adapterStore] restart_adapters_sidecar failed:', err)
    }
    return err instanceof Error ? err.message : 'Adapter sidecar restart failed'
  }
}

const SAFE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 6
const CODE_TTL_MS = 60 * 60 * 1000 // 60 minutes
let configRequestVersion = 0
let configUpdateQueue: Promise<void> = Promise.resolve()

function beginConfigWrite() {
  const version = ++configRequestVersion
  // A superseded fetch cannot clear its own spinner, even if this write fails.
  if (useAdapterStore.getState().isLoading) useAdapterStore.setState({ isLoading: false })
  return version
}

// The editor renders defaults for all eight platforms. Send only fields the
// user actually changed so a stale panel cannot clear a newly bound account.
function changedSettings(form: AdapterFileConfig, displayed: AdapterFileConfig) {
  const patch: AdapterFileConfig = {}
  if (form.defaultProjectDir !== (displayed.defaultProjectDir ?? '')) patch.defaultProjectDir = form.defaultProjectDir
  if (JSON.stringify(form.allowedProjectRoots) !== JSON.stringify(displayed.allowedProjectRoots ?? [])) {
    patch.allowedProjectRoots = form.allowedProjectRoots
  }
  for (const platform of IM_PLATFORMS) {
    const original: Record<string, unknown> = displayed[platform] ?? {}
    const entries = Object.entries(form[platform] ?? {}).filter(([key, value]) => {
      const previous = original[key]
      if (Array.isArray(value)) return JSON.stringify(value) !== JSON.stringify(previous ?? [])
      return value !== (previous ?? (typeof value === 'boolean' ? false : ''))
    })
    if (entries.length) patch[platform] = Object.fromEntries(entries)
  }
  return patch
}

async function saveConfig(request: () => Promise<AdapterFileConfig>): Promise<void> {
  const version = beginConfigWrite()
  const result = configUpdateQueue.then(request)
  configUpdateQueue = result.then(() => {}, () => {})
  const config = await result
  if (version === configRequestVersion) {
    useAdapterStore.setState({ config, hasLoaded: true, error: null, restartWarning: null })
  }
  // Every committed edit, including pairing changes, refreshes the running adapters.
  const restartWarning = await notifyDesktopRestartAdapters()
  if (version === configRequestVersion) useAdapterStore.setState({ restartWarning })
}

export const IM_PLATFORMS = ['telegram', 'feishu', 'wechat', 'dingtalk', 'whatsapp', 'wecom', 'qq', 'slack'] as const
export type ImPlatformKey = typeof IM_PLATFORMS[number]

/** A QR poll answers with either the saved config or a not-yet state. */
function isBoundConfig(result: AdapterFileConfig | { connected: false }): result is AdapterFileConfig {
  return !('connected' in result) || result.connected !== false
}

type QrPollOutcome = {
  connected: boolean
  status?: string
  message?: string
  qrDataUrl?: string
  verificationUrl?: string
}

function savedBinding(result: AdapterFileConfig | { connected: false }): AdapterFileConfig | undefined {
  if (isBoundConfig(result)) return result
}

function createQrBinding(platform: ImPlatformKey, identity: (config: AdapterFileConfig) => string | undefined) {
  // An initial poll may resume an existing session. Once revoked, only start can reopen it.
  let attempt: { sessionKey?: string } | undefined
  let revision = 0

  async function apply(config: AdapterFileConfig): Promise<void> {
    const version = ++configRequestVersion
    const { config: current, hasLoaded } = useAdapterStore.getState()
    // A full response can predate another platform's bind or unbind.
    if (hasLoaded || Object.keys(current).length) {
      config = { ...current, [platform]: config[platform] }
      if (!config[platform]) delete config[platform]
    }
    useAdapterStore.setState({ config, isLoading: false, hasLoaded: true, error: null })
    const restartWarning = await notifyDesktopRestartAdapters()
    if (version === configRequestVersion) useAdapterStore.setState({ restartWarning })
  }

  return {
    async start<T extends { sessionKey: string } | { deviceCode: string }>(request: () => Promise<T>): Promise<T> {
      const pending = {}
      attempt = pending
      const result = await request().catch(error => {
        if (attempt === pending) throw error
      })
      if (!result || attempt !== pending) throw new DOMException('', 'AbortError')
      attempt = { sessionKey: 'sessionKey' in result ? result.sessionKey : result.deviceCode }
      return result
    },

    cancel(sessionKey: string) {
      if (attempt?.sessionKey === sessionKey) attempt = {}
    },

    async poll<T>(
      sessionKey: string,
      request: (key: string) => Promise<T>,
      savedConfig: (result: T) => AdapterFileConfig | undefined,
    ): Promise<T | undefined> {
      attempt ??= { sessionKey }
      if (attempt.sessionKey !== sessionKey) return
      const current = attempt
      let result: T
      try {
        result = await request(sessionKey)
      } catch (error) {
        if (attempt !== current) return
        throw error
      }
      if (attempt !== current) return
      const config = savedConfig(result)
      if (config) {
        attempt = {}
        // The config read following a successful poll can already reflect a later unbind.
        if (!identity(config)?.trim()) return
        revision += 1
        void apply(config)
      }
      return result
    },

    async unbind(request: () => Promise<AdapterFileConfig>): Promise<void> {
      attempt = {}
      const version = ++revision
      beginConfigWrite()
      const config = await request()
      if (version === revision) await apply(config)
    },
  }
}

const feishuBinding = createQrBinding('feishu', config => config.feishu?.appId)
const wecomBinding = createQrBinding('wecom', config => config.wecom?.botId)
const qqBinding = createQrBinding('qq', config => config.qq?.appId)
let qqRevision = 0
const wechatBinding = createQrBinding('wechat', config => config.wechat?.accountId)
const whatsappBinding = createQrBinding('whatsapp', config => config.whatsapp?.accountJid)
const dingtalkBinding = createQrBinding('dingtalk', config => config.dingtalk?.clientId)
let dingtalkPoll: { deviceCode: string; result: Promise<DingtalkRegistrationPoll | undefined> } | undefined
const slackBinding = createQrBinding('slack', config => config.slack?.botToken)

function generateCode(): string {
  const maxValid = Math.floor(256 / SAFE_ALPHABET.length) * SAFE_ALPHABET.length
  let code = ''
  while (code.length < CODE_LENGTH) {
    const array = new Uint8Array(1)
    crypto.getRandomValues(array)
    if (array[0]! < maxValid) {
      code += SAFE_ALPHABET[array[0]! % SAFE_ALPHABET.length]
    }
  }
  return code
}

type AdapterStore = {
  config: AdapterFileConfig
  isLoading: boolean
  hasLoaded: boolean
  error: string | null
  restartWarning: string | null

  fetchConfig: () => Promise<void>
  updateConfig: (patch: Partial<AdapterFileConfig>, displayed?: AdapterFileConfig) => Promise<void>
  generatePairingCode: () => Promise<string>
  startWechatLogin: () => Promise<{ qrcodeUrl?: string; message: string; sessionKey: string }>
  pollWechatLogin: (sessionKey: string) => Promise<{ connected: boolean; status?: string; message?: string }>
  startWhatsAppLogin: () => Promise<{ qrDataUrl?: string; message: string; sessionKey: string }>
  pollWhatsAppLogin: (sessionKey: string) => Promise<{ connected: boolean; status?: string; message?: string; qrDataUrl?: string }>
  removePairedUser: (platform: ImPlatformKey, userId: string | number, pairedAt?: number | null) => Promise<void>
  beginDingtalkRegistration: () => Promise<DingtalkRegistrationBegin>
  pollDingtalkRegistration: (deviceCode: string) => Promise<DingtalkRegistrationPoll>
  unbindWechatAccount: () => Promise<void>
  unbindDingtalkBot: () => Promise<void>
  unbindWhatsAppAccount: (confirmed: WhatsAppConfirmation) => Promise<void>
  beginFeishuRegistration: () => Promise<FeishuRegistrationBegin>
  pollFeishuRegistration: (sessionKey: string) => Promise<{ status: string; intervalSeconds?: number; message?: string }>
  cancelFeishuRegistration: (sessionKey: string) => Promise<void>
  unbindFeishuApp: () => Promise<void>
  startWecomLogin: () => Promise<QrLoginStart>
  pollWecomLogin: (sessionKey: string) => Promise<QrPollOutcome>
  unbindWecomBot: () => Promise<void>
  startQqLogin: () => Promise<QrLoginStart>
  pollQqLogin: (sessionKey: string) => Promise<QrPollOutcome>
  unbindQqBot: () => Promise<void>
  getSlackManifest: () => Promise<SlackManifestInfo>
  unbindSlackApp: () => Promise<void>
}

export const useAdapterStore = create<AdapterStore>((set, get) => ({
  config: {},
  isLoading: false,
  hasLoaded: false,
  error: null,
  restartWarning: null,

  fetchConfig: async () => {
    const requestVersion = ++configRequestVersion
    set({ isLoading: true, error: null })
    try {
      await configUpdateQueue
      const config = await adaptersApi.getConfig()
      if (requestVersion !== configRequestVersion) return
      set({ config, isLoading: false, hasLoaded: true })
    } catch (err) {
      if (requestVersion !== configRequestVersion) return
      const message = err instanceof Error ? err.message : 'Failed to load config'
      set({ isLoading: false, hasLoaded: false, error: message })
    }
  },

  updateConfig: async (settings, displayed) => {
    const patch = displayed ? changedSettings(settings, displayed) : settings
    if (displayed && !Object.keys(patch).length) return
    await saveConfig(() => adaptersApi.updateConfig(patch))
  },

  generatePairingCode: async () => {
    const code = generateCode()
    const now = Date.now()
    await get().updateConfig({
      pairing: {
        code,
        expiresAt: now + CODE_TTL_MS,
        createdAt: now,
      },
    })
    return code
  },

  startWechatLogin: () => wechatBinding.start(adaptersApi.startWechatLogin),

  pollWechatLogin: async (sessionKey) => {
    const result = await wechatBinding.poll(sessionKey, adaptersApi.pollWechatLogin, savedBinding)
    if (!result) return { connected: false, status: 'not_started' }
    if ('connected' in result && result.connected === false) {
      return { connected: false, status: result.status, message: result.message }
    }
    return { connected: true }
  },

  startWhatsAppLogin: () => whatsappBinding.start(adaptersApi.startWhatsAppLogin),

  pollWhatsAppLogin: async (sessionKey) => {
    const result = await whatsappBinding.poll(sessionKey, adaptersApi.pollWhatsAppLogin, savedBinding)
    if (!result) return { connected: false, status: 'expired' }
    if ('connected' in result && result.connected === false) {
      return { connected: false, status: result.status, message: result.message, qrDataUrl: result.qrDataUrl }
    }
    return { connected: true }
  },

  beginDingtalkRegistration: () => {
    dingtalkPoll = undefined
    return dingtalkBinding.start(adaptersApi.beginDingtalkRegistration)
  },

  pollDingtalkRegistration: async (deviceCode) => {
    // The panel uses an interval. A slow tick may still be saving the single-use success.
    if (dingtalkPoll?.deviceCode !== deviceCode) {
      const result = dingtalkBinding.poll(deviceCode, adaptersApi.pollDingtalkRegistration, result =>
        result.status === 'SUCCESS' ? result.config : undefined,
      )
      dingtalkPoll = { deviceCode, result }
    }
    const pending = dingtalkPoll
    try {
      return await pending.result ?? { status: 'EXPIRED' }
    } finally {
      if (dingtalkPoll === pending) dingtalkPoll = undefined
    }
  },

  unbindWechatAccount: () => wechatBinding.unbind(adaptersApi.unbindWechat),

  unbindDingtalkBot: () => {
    dingtalkPoll = undefined
    return dingtalkBinding.unbind(adaptersApi.unbindDingtalk)
  },

  unbindWhatsAppAccount: confirmed => whatsappBinding.unbind(() => adaptersApi.unbindWhatsApp(confirmed)),

  beginFeishuRegistration: () => feishuBinding.start(adaptersApi.beginFeishuRegistration),

  pollFeishuRegistration: async (sessionKey) => {
    const result = await feishuBinding.poll(sessionKey, adaptersApi.pollFeishuRegistration, result =>
      result.status === 'success' ? result.config : undefined,
    )
    if (!result) return { status: 'not_started' }
    return result.status === 'success' ? { status: 'success' } : result
  },

  cancelFeishuRegistration: async (sessionKey) => {
    feishuBinding.cancel(sessionKey)
    await adaptersApi.cancelFeishuRegistration(sessionKey).catch(() => {})
  },

  unbindFeishuApp: () => feishuBinding.unbind(adaptersApi.unbindFeishu),

  startWecomLogin: () => wecomBinding.start(adaptersApi.startWecomLogin),

  pollWecomLogin: async (sessionKey) => {
    const result = await wecomBinding.poll(sessionKey, adaptersApi.pollWecomLogin, savedBinding)
    if (!result) return { connected: false, status: 'not_started' }
    if (isBoundConfig(result)) return { connected: true }
    // No `qrDataUrl` here, unlike QQ: the WeCom console does not rotate a code,
    // it expires and the user clicks rescan. If that ever changes, forward it
    // the way `pollQqLogin` does — the shared `QrLoginPoll` type already allows
    // it, so a silent drop is the failure mode to watch for.
    return { connected: false, status: result.status, message: result.message }
  },

  unbindWecomBot: () => wecomBinding.unbind(adaptersApi.unbindWecom),

  startQqLogin: () => {
    qqRevision = 0
    return qqBinding.start(adaptersApi.startQqLogin)
  },

  pollQqLogin: async (sessionKey) => {
    const result = await qqBinding.poll(sessionKey, key => adaptersApi.pollQqLogin(key, qqRevision), savedBinding)
    if (!result) return { connected: false, status: 'not_started' }
    if (isBoundConfig(result)) return { connected: true }
    // The panel keeps omitted fields on a plain wait. A rotation replaces the pair.
    if (!result.qrDataUrl && !result.verificationUrl) return result
    if (result.qrRevision !== undefined) {
      if (result.qrRevision <= qqRevision) return { connected: false, status: 'waiting' }
      qqRevision = result.qrRevision
    }
    return { ...result, qrDataUrl: result.qrDataUrl ?? '', verificationUrl: result.verificationUrl ?? '' }
  },

  unbindQqBot: () => qqBinding.unbind(adaptersApi.unbindQq),

  getSlackManifest: () => adaptersApi.getSlackManifest(),

  unbindSlackApp: () => slackBinding.unbind(adaptersApi.unbindSlack),

  removePairedUser: async (platform, userId, pairedAt) => {
    if (pairedAt === undefined) {
      const user = get().config[platform]?.pairedUsers?.find(item => String(item.userId) === String(userId))
      if (!user) return
      pairedAt = user.pairedAt ?? null
    }
    const expected = pairedAt
    await saveConfig(() => adaptersApi.removePairedUser(platform, userId, expected))
  },
}))
