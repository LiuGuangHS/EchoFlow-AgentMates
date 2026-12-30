/**
 * Adapter Service — 读写 IM Adapter 配置文件
 *
 * 配置文件：~/.claude/adapters.json
 * 原子写入：先写临时文件，再 rename
 */

import * as fs from 'fs/promises'
import * as path from 'path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { stringifyJsonUpdate } from '../../utils/jsonRead.js'
import { ApiError } from '../middleware/errorHandler.js'
import {
  readOptionalBytes, replaceSnapshot, withJsonFileLease, type JsonFileSnapshot, type JsonFileUpdate,
} from './recoverableJsonFile.js'
import {
  adapterCredentialFields, canReplaceAdapterConfig, getAdapterConfigPath, isAdapterPlatform,
  parseStoredAdapterConfig, validateStoredAdapterConfig, type AdapterPlatform,
} from '../../../adapters/common/config.js'

export type PairedUser = {
  userId: string | number
  displayName?: string
  pairedAt?: number
}

export type PairingState = {
  code?: string | null
  expiresAt?: number | null
  createdAt?: number | null
}

export type AdapterFileConfig = {
  serverUrl?: string
  defaultProjectDir?: string
  allowedProjectRoots?: string[]
  pairing?: PairingState
  telegram?: {
    botToken?: string
    allowedUsers?: number[]
    pairedUsers?: PairedUser[]
    defaultWorkDir?: string
    allowedProjectRoots?: string[]
  }
  feishu?: {
    appId?: string
    appSecret?: string
    encryptKey?: string
    verificationToken?: string
    domain?: 'feishu' | 'lark'
    allowedUsers?: string[]
    pairedUsers?: PairedUser[]
    defaultWorkDir?: string
    allowedProjectRoots?: string[]
    streamingCard?: boolean
  }
  wechat?: {
    accountId?: string
    botToken?: string
    baseUrl?: string
    userId?: string
    allowedUsers?: string[]
    pairedUsers?: PairedUser[]
    defaultWorkDir?: string
    allowedProjectRoots?: string[]
  }
  dingtalk?: {
    clientId?: string
    clientSecret?: string
    allowedUsers?: string[]
    pairedUsers?: PairedUser[]
    defaultWorkDir?: string
    allowedProjectRoots?: string[]
    endpoint?: string
    permissionCardTemplateId?: string
  }
  whatsapp?: {
    accountJid?: string
    bindingId?: string
    authDir?: string
    allowedUsers?: string[]
    pairedUsers?: PairedUser[]
    defaultWorkDir?: string
    allowedProjectRoots?: string[]
  }
  wecom?: {
    botId?: string
    secret?: string
    allowedUsers?: string[]
    pairedUsers?: PairedUser[]
    defaultWorkDir?: string
    allowedProjectRoots?: string[]
  }
  qq?: {
    appId?: string
    appSecret?: string
    allowedUsers?: string[]
    pairedUsers?: PairedUser[]
    defaultWorkDir?: string
    allowedProjectRoots?: string[]
  }
  slack?: {
    botToken?: string
    appToken?: string
    allowedUsers?: string[]
    pairedUsers?: PairedUser[]
    defaultWorkDir?: string
    allowedProjectRoots?: string[]
  }
}

function maskSecret(value: string | undefined): string | undefined {
  if (!value) return value
  if (value.length <= 4) return '****'
  return '****' + value.slice(-4)
}

function isMasked(value: string | undefined): boolean {
  return !!value && value.startsWith('****')
}

function validateCredentialPatch(current: AdapterFileConfig, patch: Partial<AdapterFileConfig>): void {
  for (const platform of Object.keys(adapterCredentialFields) as Array<keyof typeof adapterCredentialFields>) {
    const settings = patch[platform] as Record<string, unknown> | undefined
    const fields = adapterCredentialFields[platform]
    if (!settings || !fields.some(key => key in settings)) continue
    const previous = current[platform] as Record<string, unknown> | undefined
    const values = fields.map(key => {
      const incoming = settings[key]
      const saved = previous?.[key]
      if (!(key in settings)) return typeof saved === 'string' ? saved.trim() : ''
      if (typeof incoming !== 'string') return ''
      const value = incoming.trim()
      settings[key] = value
      if (!isMasked(value)) return value
      if (typeof saved !== 'string' || maskSecret(saved) !== value) {
        throw ApiError.badRequest(`Invalid masked credential for ${platform}`)
      }
      return saved
    })
    if (values.every(value => !value)) continue
    const [identity, secret] = fields
    const changedAccount = secret && platform !== 'slack' && previous?.[identity] &&
      previous[identity] !== values[0] && (!(secret in settings) || isMasked(settings[secret] as string))
    if (changedAccount || values.some(value => !value || isMasked(value))) {
      throw ApiError.badRequest(`Incomplete credentials for ${platform}`)
    }
  }
}

// WhatsApp swaps its credential directory around the config write under the same lease.
type WhatsAppAuthChange = (current: AdapterFileConfig['whatsapp'], persist: () => Promise<void>) => Promise<void>

class AdapterService {
  private updateQueue: Promise<void> = Promise.resolve()

  /** 读取原始配置（不脱敏） */
  async getRawConfig(snapshot?: JsonFileSnapshot | 'notifications'): Promise<AdapterFileConfig> {
    try {
      const raw = await readOptionalBytes(getAdapterConfigPath())
      if (!raw) return {}
      if (snapshot === 'notifications') return parseStoredAdapterConfig(raw, 'notifications')
      const config = parseStoredAdapterConfig(raw)
      if (snapshot) snapshot.raw = raw
      return config
    } catch (err: unknown) {
      // JSON.parse can quote a credential from the malformed input in its error.
      console.error('[AdapterService] Failed to read adapter config:', err instanceof SyntaxError ? 'Invalid JSON' : err)
      throw ApiError.internal('Failed to read adapter config')
    }
  }

  /** 读取配置（敏感字段脱敏） */
  async getConfig(): Promise<AdapterFileConfig> {
    const config = await this.getRawConfig()
    if (config.telegram?.botToken) {
      config.telegram.botToken = maskSecret(config.telegram.botToken)
    }
    if (config.feishu) {
      if (config.feishu.appSecret) config.feishu.appSecret = maskSecret(config.feishu.appSecret)
      if (config.feishu.encryptKey) config.feishu.encryptKey = maskSecret(config.feishu.encryptKey)
      if (config.feishu.verificationToken) config.feishu.verificationToken = maskSecret(config.feishu.verificationToken)
    }
    if (config.wechat?.botToken) {
      config.wechat.botToken = maskSecret(config.wechat.botToken)
    }
    if (config.dingtalk?.clientSecret) {
      config.dingtalk.clientSecret = maskSecret(config.dingtalk.clientSecret)
    }
    if (config.wecom?.secret) {
      config.wecom.secret = maskSecret(config.wecom.secret)
    }
    if (config.qq?.appSecret) {
      config.qq.appSecret = maskSecret(config.qq.appSecret)
    }
    if (config.slack) {
      if (config.slack.botToken) config.slack.botToken = maskSecret(config.slack.botToken)
      if (config.slack.appToken) config.slack.appToken = maskSecret(config.slack.appToken)
    }
    if (config.pairing?.code) {
      config.pairing.code = '******'
    }
    return config
  }

  /** 更新配置（浅合并，敏感字段如果是脱敏值则保留原值） */
  async updateConfig(patch: Partial<AdapterFileConfig>, changeAuth?: WhatsAppAuthChange): Promise<void> {
    return this.enqueueChange(current => this.applyConfigPatch(current, patch), changeAuth)
  }

  updateSettings(patch: Partial<AdapterFileConfig>): Promise<void> {
    return this.enqueueChange(current => {
      // Older clients echo the whole list. Only pairing and explicit removal own it.
      for (const key of Object.keys(patch)) {
        if (!isAdapterPlatform(key)) continue
        const settings = patch[key]
        if (!settings?.pairedUsers) continue
        if (!isDeepStrictEqual(settings.pairedUsers, current[key]?.pairedUsers ?? [])) {
          throw ApiError.conflict('Pairings changed. Refresh settings and use the individual pairing removal action.')
        }
        delete settings.pairedUsers
      }
      return this.applyConfigPatch(current, patch)
    })
  }

  removePairedUser(platform: AdapterPlatform, userId: string | number, pairedAt: number | null): Promise<void> {
    return this.enqueueChange(current => {
      const settings = current[platform]
      if (!settings?.pairedUsers) return
      const remaining = settings.pairedUsers.filter(user => {
        if (String(user.userId) !== String(userId)) return true
        if ((user.pairedAt ?? null) !== pairedAt) throw ApiError.conflict('Pairing changed. Refresh before removing it.')
        return false
      })
      if (remaining.length === settings.pairedUsers.length) return
      settings.pairedUsers = remaining
      return current
    })
  }

  private enqueueChange(
    change: (current: AdapterFileConfig) => AdapterFileConfig | undefined,
    changeAuth?: WhatsAppAuthChange,
  ): Promise<void> {
    const update = this.updateQueue.then(async () => {
      const file = getAdapterConfigPath()
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      await withJsonFileLease(file, async () => {
        const verifyTarget = async () => {
          if (getAdapterConfigPath() !== file || !canReplaceAdapterConfig(file)) {
            throw ApiError.conflict('Adapter configuration path changed or is linked.')
          }
        }
        await verifyTarget()
        const snapshot: JsonFileSnapshot = {}
        const current = await this.getRawConfig(snapshot)
        const next = change(current)
        if (!next) return
        try { validateStoredAdapterConfig(next) } catch {
          throw ApiError.badRequest('Invalid IM adapter configuration')
        }
        const contents = Buffer.from(stringifyJsonUpdate(next, snapshot.raw) + '\n')
        const persist = () => this.writeConfig({ filePath: file, previous: snapshot.raw, contents }, verifyTarget)
        if (changeAuth) return changeAuth(current.whatsapp, persist)
        await persist()
      })
    })
    this.updateQueue = update.catch(() => {})
    return update
  }

  private applyConfigPatch(current: AdapterFileConfig, patch: Partial<AdapterFileConfig>): AdapterFileConfig {
    validateCredentialPatch(current, patch)

    // 保留已存储的密钥（如果前端传回的是脱敏值）
    if (patch.telegram && isMasked(patch.telegram.botToken)) {
      patch.telegram.botToken = current.telegram?.botToken
    }
    if (patch.feishu) {
      if (isMasked(patch.feishu.appSecret)) patch.feishu.appSecret = current.feishu?.appSecret
      if (isMasked(patch.feishu.encryptKey)) patch.feishu.encryptKey = current.feishu?.encryptKey
      if (isMasked(patch.feishu.verificationToken)) patch.feishu.verificationToken = current.feishu?.verificationToken
    }
    if (patch.wechat && isMasked(patch.wechat.botToken)) {
      patch.wechat.botToken = current.wechat?.botToken
    }
    if (patch.dingtalk && isMasked(patch.dingtalk.clientSecret)) {
      patch.dingtalk.clientSecret = current.dingtalk?.clientSecret
    }
    if (patch.wecom && isMasked(patch.wecom.secret)) {
      patch.wecom.secret = current.wecom?.secret
    }
    if (patch.qq && isMasked(patch.qq.appSecret)) {
      patch.qq.appSecret = current.qq?.appSecret
    }
    if (patch.slack) {
      if (isMasked(patch.slack.botToken)) patch.slack.botToken = current.slack?.botToken
      if (isMasked(patch.slack.appToken)) patch.slack.appToken = current.slack?.appToken
    }
    if (patch.pairing && isMasked(patch.pairing.code ?? undefined)) {
      patch.pairing.code = current.pairing?.code
    }

    return {
      ...current,
      ...patch,
      telegram: patch.telegram ? { ...current.telegram, ...patch.telegram } : current.telegram,
      feishu: patch.feishu ? { ...current.feishu, ...patch.feishu } : current.feishu,
      wechat: patch.wechat ? { ...current.wechat, ...patch.wechat } : current.wechat,
      dingtalk: patch.dingtalk ? { ...current.dingtalk, ...patch.dingtalk } : current.dingtalk,
      whatsapp: patch.whatsapp ? { ...current.whatsapp, ...patch.whatsapp } : current.whatsapp,
      wecom: patch.wecom ? { ...current.wecom, ...patch.wecom } : current.wecom,
      qq: patch.qq ? { ...current.qq, ...patch.qq } : current.qq,
      slack: patch.slack ? { ...current.slack, ...patch.slack } : current.slack,
      pairing: patch.pairing !== undefined ? { ...current.pairing, ...patch.pairing } : current.pairing,
    }
  }

  private async writeConfig(update: JsonFileUpdate, verifyTarget: () => Promise<void>): Promise<void> {
    // Check the original bytes again after staging, including every Windows sharing retry.
    for (let attempt = 0; ; attempt++) {
      try {
        await replaceSnapshot(update, undefined, verifyTarget)
        return
      } catch (err) {
        if (err instanceof ApiError) throw err
        const code = (err as NodeJS.ErrnoException).code
        if (process.platform !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) {
          console.error('[AdapterService] Failed to write adapter config:', err)
          throw ApiError.internal('Failed to write adapter config')
        }
        await delay(10 * (attempt + 1))
      }
    }
  }
}

export const adapterService = new AdapterService()
