import { create } from 'zustand'
import { adaptersApi } from '../api/adapters'
import type { AdapterFileConfig } from '../types/adapter'
import type {
  DingtalkRegistrationBegin,
  DingtalkRegistrationPoll,
  FeishuRegistrationBegin,
  QrLoginPoll,
  QrLoginStart,
  SlackManifestInfo,
  WhatsAppLoginPoll,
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

export type ImPlatformKey =
  | 'telegram'
  | 'feishu'
  | 'wechat'
  | 'dingtalk'
  | 'whatsapp'
  | 'wecom'
  | 'qq'
  | 'slack'

/** A QR poll answers with either the saved config or a not-yet state. */
function isBoundConfig(result: QrLoginPoll): result is AdapterFileConfig {
  return !('connected' in result) || (result as { connected?: unknown }).connected !== false
}

type QrPollOutcome = {
  connected: boolean
  status?: string
  message?: string
  qrDataUrl?: string
}

function wechatConfig(result: Awaited<ReturnType<typeof adaptersApi.pollWechatLogin>>): AdapterFileConfig | undefined {
  if ('connected' in result && result.connected === false) return
  if ('wechat' in result || 'telegram' in result || 'feishu' in result || 'dingtalk' in result) return result
}

function whatsAppConfig(result: WhatsAppLoginPoll): AdapterFileConfig | undefined {
  if ('connected' in result && result.connected === false) return
  if ('whatsapp' in result || 'wechat' in result || 'telegram' in result || 'feishu' in result || 'dingtalk' in result) {
    return result
  }
}

function createQrBinding(platform: 'feishu' | 'wecom' | 'whatsapp' | 'wechat') {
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
    async start<T extends { sessionKey: string }>(request: () => Promise<T>): Promise<T> {
      const pending = {}
      attempt = pending
      const result = await request().catch(error => {
        if (attempt === pending) throw error
      })
      if (!result || attempt !== pending) throw new DOMException('', 'AbortError')
      attempt = { sessionKey: result.sessionKey }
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
        revision += 1
        void apply(config)
      }
      return result
    },

    async unbind(request: () => Promise<AdapterFileConfig>): Promise<void> {
      attempt = {}
      const version = ++revision
      configRequestVersion += 1
      const config = await request()
      if (version === revision) await apply(config)
    },
  }
}

const feishuBinding = createQrBinding('feishu')
const wecomBinding = createQrBinding('wecom')
const wechatBinding = createQrBinding('wechat')
const whatsappBinding = createQrBinding('whatsapp')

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
  updateConfig: (patch: Partial<AdapterFileConfig>) => Promise<void>
  generatePairingCode: () => Promise<string>
  startWechatLogin: () => Promise<{ qrcodeUrl?: string; message: string; sessionKey: string }>
  pollWechatLogin: (sessionKey: string) => Promise<{ connected: boolean; status?: string; message?: string }>
  startWhatsAppLogin: () => Promise<{ qrDataUrl?: string; message: string; sessionKey: string }>
  pollWhatsAppLogin: (sessionKey: string) => Promise<{ connected: boolean; status?: string; message?: string; qrDataUrl?: string }>
  removePairedUser: (platform: ImPlatformKey, userId: string | number) => Promise<void>
  beginDingtalkRegistration: () => Promise<DingtalkRegistrationBegin>
  pollDingtalkRegistration: (deviceCode: string) => Promise<DingtalkRegistrationPoll>
  unbindWechatAccount: () => Promise<void>
  unbindDingtalkBot: () => Promise<void>
  unbindWhatsAppAccount: () => Promise<void>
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
      const config = await adaptersApi.getConfig()
      if (requestVersion !== configRequestVersion) return
      set({ config, isLoading: false, hasLoaded: true })
    } catch (err) {
      if (requestVersion !== configRequestVersion) return
      const message = err instanceof Error ? err.message : 'Failed to load config'
      set({ isLoading: false, hasLoaded: false, error: message })
    }
  },

  updateConfig: async (patch) => {
    const requestVersion = ++configRequestVersion
    let resolveUpdate!: (config: AdapterFileConfig) => void
    let rejectUpdate!: (error: unknown) => void
    const result = new Promise<AdapterFileConfig>((resolve, reject) => {
      resolveUpdate = resolve
      rejectUpdate = reject
    })
    configUpdateQueue = configUpdateQueue
      .then(async () => {
        try {
          resolveUpdate(await adaptersApi.updateConfig(patch))
        } catch (error) {
          rejectUpdate(error)
        }
      })
      .catch(() => {})
    const config = await result
    if (requestVersion === configRequestVersion) {
      set({ config, hasLoaded: true, error: null, restartWarning: null })
    }
    // 配置文件已写入磁盘，让 Tauri 主进程 kill + respawn adapter sidecar，
    // 触发各 IM adapter 用新凭据重连。pairing code / paired users
    // 这种轻量更新也会触发重启 —— 这是个有意为之的简化：保证"任何配置变更
    // 都立刻生效"，比起精细判断哪些字段值得重启更可靠。
    const restartWarning = await notifyDesktopRestartAdapters()
    if (requestVersion === configRequestVersion) set({ restartWarning })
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
    const result = await wechatBinding.poll(sessionKey, adaptersApi.pollWechatLogin, wechatConfig)
    if (!result) return { connected: false, status: 'not_started' }
    if ('connected' in result && result.connected === false) {
      return { connected: false, status: result.status, message: result.message }
    }
    return { connected: Boolean(wechatConfig(result)) }
  },

  startWhatsAppLogin: () => whatsappBinding.start(adaptersApi.startWhatsAppLogin),

  pollWhatsAppLogin: async (sessionKey) => {
    const result = await whatsappBinding.poll(sessionKey, adaptersApi.pollWhatsAppLogin, whatsAppConfig)
    if (!result) return { connected: false, status: 'expired' }
    if ('connected' in result && result.connected === false) {
      return { connected: false, status: result.status, message: result.message, qrDataUrl: result.qrDataUrl }
    }
    return { connected: Boolean(whatsAppConfig(result)) }
  },

  beginDingtalkRegistration: () => adaptersApi.beginDingtalkRegistration(),

  pollDingtalkRegistration: async (deviceCode) => {
    const result = await adaptersApi.pollDingtalkRegistration(deviceCode)
    if (result.config) {
      configRequestVersion += 1
      set({ config: result.config })
      void notifyDesktopRestartAdapters().then((restartWarning) => set({ restartWarning }))
    }
    return result
  },

  unbindWechatAccount: () => wechatBinding.unbind(adaptersApi.unbindWechat),

  unbindDingtalkBot: async () => {
    configRequestVersion += 1
    const config = await adaptersApi.unbindDingtalk()
    set({ config })
    set({ restartWarning: await notifyDesktopRestartAdapters() })
  },

  unbindWhatsAppAccount: () => whatsappBinding.unbind(adaptersApi.unbindWhatsApp),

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
    const result = await wecomBinding.poll(sessionKey, adaptersApi.pollWecomLogin, result =>
      isBoundConfig(result) ? result : undefined,
    )
    if (!result) return { connected: false, status: 'not_started' }
    if (isBoundConfig(result)) return { connected: true }
    // No `qrDataUrl` here, unlike QQ: the WeCom console does not rotate a code,
    // it expires and the user clicks rescan. If that ever changes, forward it
    // the way `pollQqLogin` does — the shared `QrLoginPoll` type already allows
    // it, so a silent drop is the failure mode to watch for.
    return { connected: false, status: result.status, message: result.message }
  },

  unbindWecomBot: () => wecomBinding.unbind(adaptersApi.unbindWecom),

  startQqLogin: () => adaptersApi.startQqLogin(),

  pollQqLogin: async (sessionKey) => {
    const result = await adaptersApi.pollQqLogin(sessionKey)
    if (isBoundConfig(result)) {
      configRequestVersion += 1
      set({ config: result })
      void notifyDesktopRestartAdapters().then((restartWarning) => set({ restartWarning }))
      return { connected: true }
    }
    return {
      connected: false,
      status: result.status,
      message: result.message,
      qrDataUrl: result.qrDataUrl,
    }
  },

  unbindQqBot: async () => {
    configRequestVersion += 1
    const config = await adaptersApi.unbindQq()
    set({ config })
    set({ restartWarning: await notifyDesktopRestartAdapters() })
  },

  getSlackManifest: () => adaptersApi.getSlackManifest(),

  unbindSlackApp: async () => {
    configRequestVersion += 1
    const config = await adaptersApi.unbindSlack()
    set({ config })
    set({ restartWarning: await notifyDesktopRestartAdapters() })
  },

  removePairedUser: async (platform, userId) => {
    const { config } = get()
    const platformConfig = config[platform]
    if (!platformConfig) return

    const pairedUsers = (platformConfig.pairedUsers ?? []).filter(
      (u) => String(u.userId) !== String(userId),
    )

    await get().updateConfig({
      [platform]: { pairedUsers },
    })
  },
}))
