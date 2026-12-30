/**
 * Adapters API — IM Adapter 配置读写
 *
 * GET  /api/adapters  → 返回配置（敏感字段脱敏）
 * PUT  /api/adapters  → 更新配置（浅合并），返回更新后的脱敏配置
 */

import { remoteImRequest } from '../services/remoteHostIm.js'
import { adapterService, type AdapterFileConfig, type PairedUser } from '../services/adapterService.js'
import * as crypto from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { PRODUCT_NAME } from '../../utils/productIdentity.generated.js'
import { getEchoFlowConfigDir } from '../../utils/echoFlowConfigRoot.js'
import { relocateManagedStoragePath, resolveManagedStoragePath } from '../../utils/managedStoragePath.js'
import { expandTilde } from '../../utils/permissions/pathValidation.js'
import * as path from 'node:path'
import { ApiError, errorResponse } from '../middleware/errorHandler.js'
import {
  cancelAllWechatLogins,
  pollWechatLoginWithQr,
  startWechatLoginWithQr,
  WECHAT_DEFAULT_BASE_URL,
} from '../../../adapters/wechat/protocol.js'
import {
  cancelWhatsAppLogin,
  logoutWhatsAppAuth,
  pollWhatsAppLoginWithQr,
  startWhatsAppLoginWithQr,
} from '../../../adapters/whatsapp/protocol.js'
import { whatsAppDirectoryId as directoryId, withWhatsAppAuthLock } from '../../../adapters/whatsapp/session.js'
import { isWhatsAppAuthFile, validateWhatsAppAuthDirectory } from '../../../adapters/whatsapp/storageAdoption.js'
import { isAdapterPlatform, loadConfig } from '../../../adapters/common/config.js'
import { QrSessions, readQrJson } from '../../../adapters/common/qr-sessions.js'
import {
  beginFeishuRegistration,
  cancelAllFeishuRegistrations,
  cancelFeishuRegistration,
  pollFeishuRegistration,
} from '../../../adapters/feishu/registration.js'
import {
  cancelAllWecomQrLogins,
  cancelWecomQrLogin,
  pollWecomQrLogin,
  startWecomQrLogin,
} from '../../../adapters/wecom/qr-auth.js'
import {
  cancelAllQqQrLogins,
  cancelQqQrLogin,
  currentQqQrUrl,
  pollQqQrLogin,
  QQ_LOGIN_NOT_STARTED,
  startQqQrLogin,
} from '../../../adapters/qq/qr-auth.js'
import { buildSlackCreateAppUrl, buildSlackManifestJson } from '../../../adapters/slack/manifest.js'

const ALLOWED_TOP_KEYS = new Set(['serverUrl', 'defaultProjectDir', 'allowedProjectRoots', 'telegram', 'feishu', 'wechat', 'dingtalk', 'whatsapp', 'wecom', 'qq', 'slack', 'pairing'])
const MAX_TEXT_LENGTH = 16_384
const MAX_PATH_LENGTH = 4_096
const MAX_LIST_LENGTH = 1_000
const WHATSAPP_STAGING_TTL_MS = 3 * 60 * 1000
type WhatsAppLogin = {
  stagingDir: string
  stagingId: string
  targetDir: string
  targetStamp?: string
  accountJid: string
  bindingId?: string
  sessionKey?: string
  polling?: boolean
}

// Starting a socket can take seconds. Only serialize changes to the live directory.
let whatsappLogin: WhatsAppLogin | undefined
let whatsappVersion = 0
let whatsappChanges = Promise.resolve()

function queueWhatsAppChange(change: () => Promise<Response>): Promise<Response> {
  const result = whatsappChanges.then(change)
  whatsappChanges = result.then(() => {}, () => {})
  return result
}

function revokeWhatsAppLogin(): WhatsAppLogin | undefined {
  const previous = whatsappLogin
  whatsappVersion += 1
  whatsappLogin = undefined
  return previous
}

async function discardWhatsAppLogin(login: WhatsAppLogin): Promise<void> {
  await cancelWhatsAppLogin(login.stagingDir)
  await removeManagedWhatsAppDir(login.stagingDir, login.stagingId)
}

function expiredWhatsAppLogin(): Response {
  return Response.json({
    connected: false,
    status: 'expired',
    message: 'WhatsApp login session expired. Generate a new QR code.',
  })
}

function getAdapterConfigDir(): string {
  return getEchoFlowConfigDir()
}

function getManagedWhatsAppRoot(): string {
  return path.join(getAdapterConfigDir(), 'whatsapp-auth')
}

function getDefaultManagedWhatsAppAuthDir(): string {
  return path.join(getManagedWhatsAppRoot(), 'default')
}

function isManagedWhatsAppAuthDir(candidate: string): boolean {
  const root = getManagedWhatsAppRoot()
  const resolved = path.resolve(candidate)
  return path.dirname(resolved) === root && path.basename(resolved).length > 0
}

function isDirectoryOrMissing(candidate: string): boolean {
  try {
    return lstatSync(candidate).isDirectory()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}

function isSafeManagedWhatsAppAuthDir(candidate: string): boolean {
  // Neither the WhatsApp namespace nor an account directory may redirect elsewhere.
  return isManagedWhatsAppAuthDir(candidate)
    && isDirectoryOrMissing(getManagedWhatsAppRoot())
    && isDirectoryOrMissing(candidate)
}

function assertSafeManagedWhatsAppAuthDirs(...directories: string[]): void {
  if (!directories.every(isSafeManagedWhatsAppAuthDir)) {
    throw ApiError.internal('WhatsApp authentication directory is invalid')
  }
}

function whatsAppTargetStamp(directory: string): string | undefined {
  const id = directoryId(directory)
  if (!id) return
  // A backup may be the only surviving login during a Baileys rotation.
  const stamp = (name: string) => {
    const file = lstatSync(path.join(directory, name), { bigint: true, throwIfNoEntry: false })
    return file ? `${file.ino}:${file.ctimeNs}:${file.size}` : ''
  }
  return [id, stamp('creds.json'), stamp('creds.json.bak')].join('|')
}

async function containsOnlyAuthFiles(directory: string): Promise<boolean> {
  const entries = await fs.readdir(directory, { withFileTypes: true })
  return entries.every(entry => entry.isFile() && isWhatsAppAuthFile(entry.name))
}

async function removeManagedWhatsAppDir(candidate: string, expectedId: string): Promise<void> {
  if (!isSafeManagedWhatsAppAuthDir(candidate) || directoryId(candidate) !== expectedId) return
  if (!await containsOnlyAuthFiles(candidate) || directoryId(candidate) !== expectedId) return
  await fs.rm(candidate, { recursive: true, force: true })
}

export async function cleanupStaleWhatsAppLoginDirectories(): Promise<void> {
  const root = getManagedWhatsAppRoot()
  if (!isDirectoryOrMissing(root)) return
  const entries = await fs.readdir(root).catch(() => [])
  const now = Date.now()
  for (const entry of entries) {
    if (!entry.startsWith('.login-')) continue
    const fullPath = path.join(root, entry)
    const stat = await fs.lstat(fullPath, { bigint: true }).catch(() => null)
    if (!stat?.isDirectory()) continue
    if (now - Number(stat.mtimeMs) > WHATSAPP_STAGING_TTL_MS) {
      await removeManagedWhatsAppDir(fullPath, `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`)
    }
  }
}

cleanupStaleWhatsAppLoginDirectories().catch(() => {})

async function changeWhatsAppAuth(
  targetDir: string,
  persist: () => Promise<void>,
  login?: WhatsAppLogin & { linkedAccountJid: string },
): Promise<void> {
  assertSafeManagedWhatsAppAuthDirs(targetDir)
  const targetStamp = whatsAppTargetStamp(targetDir)
  if (targetStamp && !await containsOnlyAuthFiles(targetDir)) {
    throw ApiError.conflict('WhatsApp directory contains unrelated files')
  }
  let stagingStamp: string | undefined
  if (login) {
    const current = loadConfig().whatsapp
    assertSafeManagedWhatsAppAuthDirs(login.stagingDir)
    if (current.authDir !== targetDir || current.accountJid !== login.accountJid || current.bindingId !== login.bindingId ||
        login.targetStamp !== targetStamp ||
        directoryId(login.stagingDir) !== login.stagingId) {
      throw ApiError.conflict('WhatsApp login directory or account changed')
    }
    stagingStamp = whatsAppTargetStamp(login.stagingDir)
    try {
      await validateWhatsAppAuthDirectory(login.stagingDir, login.linkedAccountJid, {
        readOnly: true, allowPreLinkBackup: true,
      })
    } catch {
      throw ApiError.conflict('WhatsApp login credentials are incomplete or changed')
    }
  } else {
    const fallback = getDefaultManagedWhatsAppAuthDir()
    assertSafeManagedWhatsAppAuthDirs(fallback)
    if (targetDir !== fallback && directoryId(fallback) && (await fs.readdir(fallback)).length) {
      throw ApiError.conflict('Another WhatsApp account occupies the default directory')
    }
  }
  assertSafeManagedWhatsAppAuthDirs(targetDir)
  if (targetStamp !== whatsAppTargetStamp(targetDir)) {
    throw ApiError.conflict('WhatsApp login directory changed')
  }
  const backupDir = path.join(getManagedWhatsAppRoot(), `.backup-${crypto.randomUUID()}`)
  if (targetStamp) await fs.rename(targetDir, backupDir)
  let activated = false
  try {
    if (login) {
      assertSafeManagedWhatsAppAuthDirs(login.stagingDir)
      if (!stagingStamp || whatsAppTargetStamp(login.stagingDir) !== stagingStamp) {
        throw ApiError.conflict('WhatsApp login directory changed')
      }
      await fs.rename(login.stagingDir, targetDir)
      activated = true
      if (whatsAppTargetStamp(targetDir) !== stagingStamp) throw ApiError.conflict('WhatsApp login directory changed')
    }
    await persist()
  } catch (error) {
    if (login && activated) await fs.rename(targetDir, login.stagingDir)
    if (targetStamp) await fs.rename(backupDir, targetDir)
    if (error instanceof ApiError) throw error
    throw ApiError.internal('Failed to update WhatsApp authentication')
  }
  // Activation can still be followed by a disconnect. Only an explicit unbind
  // authorizes deleting the prior account's files.
  if (targetStamp && !login) {
    try {
      assertSafeManagedWhatsAppAuthDirs(backupDir)
      if (whatsAppTargetStamp(backupDir) === targetStamp && await containsOnlyAuthFiles(backupDir)) {
        await logoutWhatsAppAuth(backupDir)
      }
    } catch {
      console.warn('[WhatsApp] Previous account backup cleanup failed')
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw ApiError.badRequest(`${label} must be an object`)
  return value
}

function assertKnownKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) throw ApiError.badRequest(`Unknown ${label} key: ${key}`)
  }
}

function readString(value: unknown, label: string, maxLength = MAX_TEXT_LENGTH): string {
  if (typeof value !== 'string') throw ApiError.badRequest(`${label} must be a string`)
  if (value.length > maxLength) throw ApiError.badRequest(`${label} is too long`)
  return value
}

function readStringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_LIST_LENGTH) {
    throw ApiError.badRequest(`${label} must be an array`)
  }
  return value.map((item, index) => {
    const text = readString(item, `${label}[${index}]`, 1_024).trim()
    if (!text) throw ApiError.badRequest(`${label}[${index}] must not be empty`)
    return text
  })
}

function readTelegramUsers(value: unknown): number[] {
  if (!Array.isArray(value) || value.length > MAX_LIST_LENGTH) {
    throw ApiError.badRequest('telegram.allowedUsers must be an array')
  }
  return value.map((item, index) => {
    if (!Number.isSafeInteger(item) || Number(item) <= 0) {
      throw ApiError.badRequest(`telegram.allowedUsers[${index}] must be a positive integer`)
    }
    return Number(item)
  })
}

function readPairedUserId(userId: unknown, label: string): string | number {
  if (typeof userId === 'string' && userId.length > 0 && userId.length <= 1_024) return userId
  if (typeof userId === 'number' && Number.isSafeInteger(userId)) return userId
  throw ApiError.badRequest(`${label}.userId is invalid`)
}

function readPairedAt(pairedAt: unknown, label: string): number {
  if (typeof pairedAt !== 'number' || !Number.isFinite(pairedAt) || pairedAt < 0) {
    throw ApiError.badRequest(`${label}.pairedAt is invalid`)
  }
  return pairedAt
}

function readPairedUsers(value: unknown, label: string): PairedUser[] {
  if (!Array.isArray(value) || value.length > MAX_LIST_LENGTH) {
    throw ApiError.badRequest(`${label} must be an array`)
  }
  return value.map((item, index) => {
    const user = requireRecord(item, `${label}[${index}]`)
    const userId = readPairedUserId(user.userId, `${label}[${index}]`)
    if ('pairedAt' in user) readPairedAt(user.pairedAt, `${label}[${index}]`)
    if ('displayName' in user) readString(user.displayName, `${label}[${index}].displayName`, 1_024)
    return { ...user, userId }
  })
}

function readOptionalStringField(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  key: string,
  label: string,
  maxLength = MAX_TEXT_LENGTH,
): void {
  if (key in source) target[key] = readString(source[key], label, maxLength)
}

function readOptionalStringListField(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  key: string,
  label: string,
): void {
  if (key in source) target[key] = readStringList(source[key], label)
}

function parseAdapterConfigPatch(value: unknown): Partial<AdapterFileConfig> {
  const body = requireRecord(value, 'request body')
  for (const key of Object.keys(body)) {
    if (!ALLOWED_TOP_KEYS.has(key)) throw ApiError.badRequest(`Unknown config key: ${key}`)
  }

  const patch: Partial<AdapterFileConfig> = {}
  if ('serverUrl' in body) patch.serverUrl = readString(body.serverUrl, 'serverUrl', 2_048)
  if ('defaultProjectDir' in body) {
    patch.defaultProjectDir = readString(body.defaultProjectDir, 'defaultProjectDir', MAX_PATH_LENGTH)
  }
  if ('allowedProjectRoots' in body) {
    patch.allowedProjectRoots = readStringList(body.allowedProjectRoots, 'allowedProjectRoots')
  }

  if ('pairing' in body) {
    const source = requireRecord(body.pairing, 'pairing')
    assertKnownKeys(source, ['code', 'expiresAt', 'createdAt'], 'pairing')
    const pairing: NonNullable<AdapterFileConfig['pairing']> = {}
    if ('code' in source) {
      if (source.code !== null && (typeof source.code !== 'string' || source.code.length > 64)) {
        throw ApiError.badRequest('pairing.code must be a string or null')
      }
      pairing.code = source.code as string | null
    }
    for (const key of ['expiresAt', 'createdAt'] as const) {
      if (!(key in source)) continue
      const field = source[key]
      if (field !== null && (typeof field !== 'number' || !Number.isFinite(field) || field < 0)) {
        throw ApiError.badRequest(`pairing.${key} must be a non-negative number or null`)
      }
      pairing[key] = field as number | null
    }
    patch.pairing = pairing
  }

  if ('telegram' in body) {
    const source = requireRecord(body.telegram, 'telegram')
    assertKnownKeys(source, ['botToken', 'allowedUsers', 'pairedUsers', 'defaultWorkDir', 'allowedProjectRoots'], 'telegram')
    const telegram: NonNullable<AdapterFileConfig['telegram']> = {}
    readOptionalStringField(source, telegram, 'botToken', 'telegram.botToken')
    if ('allowedUsers' in source) telegram.allowedUsers = readTelegramUsers(source.allowedUsers)
    if ('pairedUsers' in source) telegram.pairedUsers = readPairedUsers(source.pairedUsers, 'telegram.pairedUsers')
    readOptionalStringField(source, telegram, 'defaultWorkDir', 'telegram.defaultWorkDir', MAX_PATH_LENGTH)
    readOptionalStringListField(source, telegram, 'allowedProjectRoots', 'telegram.allowedProjectRoots')
    patch.telegram = telegram
  }

  if ('feishu' in body) {
    const source = requireRecord(body.feishu, 'feishu')
    assertKnownKeys(
      source,
      ['appId', 'appSecret', 'encryptKey', 'verificationToken', 'domain', 'allowedUsers', 'pairedUsers', 'defaultWorkDir', 'streamingCard', 'allowedProjectRoots'],
      'feishu',
    )
    const feishu: NonNullable<AdapterFileConfig['feishu']> = {}
    for (const key of ['appId', 'appSecret', 'encryptKey', 'verificationToken'] as const) {
      readOptionalStringField(source, feishu, key, `feishu.${key}`)
    }
    if ('domain' in source) {
      if (source.domain !== 'feishu' && source.domain !== 'lark') {
        throw ApiError.badRequest("feishu.domain must be 'feishu' or 'lark'")
      }
      feishu.domain = source.domain
    }
    readOptionalStringListField(source, feishu, 'allowedUsers', 'feishu.allowedUsers')
    if ('pairedUsers' in source) feishu.pairedUsers = readPairedUsers(source.pairedUsers, 'feishu.pairedUsers')
    readOptionalStringField(source, feishu, 'defaultWorkDir', 'feishu.defaultWorkDir', MAX_PATH_LENGTH)
    readOptionalStringListField(source, feishu, 'allowedProjectRoots', 'feishu.allowedProjectRoots')
    if ('streamingCard' in source) {
      if (typeof source.streamingCard !== 'boolean') throw ApiError.badRequest('feishu.streamingCard must be a boolean')
      feishu.streamingCard = source.streamingCard
    }
    patch.feishu = feishu
  }

  if ('wechat' in body) {
    const source = requireRecord(body.wechat, 'wechat')
    assertKnownKeys(source, ['allowedUsers', 'pairedUsers', 'defaultWorkDir', 'allowedProjectRoots'], 'wechat')
    const wechat: NonNullable<AdapterFileConfig['wechat']> = {}
    readOptionalStringListField(source, wechat, 'allowedUsers', 'wechat.allowedUsers')
    if ('pairedUsers' in source) wechat.pairedUsers = readPairedUsers(source.pairedUsers, 'wechat.pairedUsers')
    readOptionalStringField(source, wechat, 'defaultWorkDir', 'wechat.defaultWorkDir', MAX_PATH_LENGTH)
    readOptionalStringListField(source, wechat, 'allowedProjectRoots', 'wechat.allowedProjectRoots')
    patch.wechat = wechat
  }

  if ('dingtalk' in body) {
    const source = requireRecord(body.dingtalk, 'dingtalk')
    assertKnownKeys(
      source,
      ['clientId', 'clientSecret', 'allowedUsers', 'pairedUsers', 'defaultWorkDir', 'endpoint', 'permissionCardTemplateId', 'allowedProjectRoots'],
      'dingtalk',
    )
    const dingtalk: NonNullable<AdapterFileConfig['dingtalk']> = {}
    for (const key of ['clientId', 'clientSecret', 'endpoint', 'permissionCardTemplateId'] as const) {
      readOptionalStringField(source, dingtalk, key, `dingtalk.${key}`, key === 'endpoint' ? 2_048 : MAX_TEXT_LENGTH)
    }
    readOptionalStringListField(source, dingtalk, 'allowedUsers', 'dingtalk.allowedUsers')
    if ('pairedUsers' in source) dingtalk.pairedUsers = readPairedUsers(source.pairedUsers, 'dingtalk.pairedUsers')
    readOptionalStringField(source, dingtalk, 'defaultWorkDir', 'dingtalk.defaultWorkDir', MAX_PATH_LENGTH)
    readOptionalStringListField(source, dingtalk, 'allowedProjectRoots', 'dingtalk.allowedProjectRoots')
    patch.dingtalk = dingtalk
  }

  if ('whatsapp' in body) {
    const source = requireRecord(body.whatsapp, 'whatsapp')
    assertKnownKeys(source, ['allowedUsers', 'pairedUsers', 'defaultWorkDir', 'allowedProjectRoots'], 'whatsapp')
    const whatsapp: NonNullable<AdapterFileConfig['whatsapp']> = {}
    readOptionalStringListField(source, whatsapp, 'allowedUsers', 'whatsapp.allowedUsers')
    if ('pairedUsers' in source) whatsapp.pairedUsers = readPairedUsers(source.pairedUsers, 'whatsapp.pairedUsers')
    readOptionalStringField(source, whatsapp, 'defaultWorkDir', 'whatsapp.defaultWorkDir', MAX_PATH_LENGTH)
    readOptionalStringListField(source, whatsapp, 'allowedProjectRoots', 'whatsapp.allowedProjectRoots')
    patch.whatsapp = whatsapp
  }

  if ('wecom' in body) {
    const source = requireRecord(body.wecom, 'wecom')
    assertKnownKeys(
      source,
      ['botId', 'secret', 'allowedUsers', 'pairedUsers', 'defaultWorkDir', 'allowedProjectRoots'],
      'wecom',
    )
    const wecom: NonNullable<AdapterFileConfig['wecom']> = {}
    for (const key of ['botId', 'secret'] as const) {
      readOptionalStringField(source, wecom, key, `wecom.${key}`)
    }
    readOptionalStringListField(source, wecom, 'allowedUsers', 'wecom.allowedUsers')
    if ('pairedUsers' in source) wecom.pairedUsers = readPairedUsers(source.pairedUsers, 'wecom.pairedUsers')
    readOptionalStringField(source, wecom, 'defaultWorkDir', 'wecom.defaultWorkDir', MAX_PATH_LENGTH)
    readOptionalStringListField(source, wecom, 'allowedProjectRoots', 'wecom.allowedProjectRoots')
    patch.wecom = wecom
  }

  if ('qq' in body) {
    const source = requireRecord(body.qq, 'qq')
    assertKnownKeys(
      source,
      ['appId', 'appSecret', 'allowedUsers', 'pairedUsers', 'defaultWorkDir', 'allowedProjectRoots'],
      'qq',
    )
    const qq: NonNullable<AdapterFileConfig['qq']> = {}
    for (const key of ['appId', 'appSecret'] as const) {
      readOptionalStringField(source, qq, key, `qq.${key}`)
    }
    readOptionalStringListField(source, qq, 'allowedUsers', 'qq.allowedUsers')
    if ('pairedUsers' in source) qq.pairedUsers = readPairedUsers(source.pairedUsers, 'qq.pairedUsers')
    readOptionalStringField(source, qq, 'defaultWorkDir', 'qq.defaultWorkDir', MAX_PATH_LENGTH)
    readOptionalStringListField(source, qq, 'allowedProjectRoots', 'qq.allowedProjectRoots')
    patch.qq = qq
  }

  if ('slack' in body) {
    const source = requireRecord(body.slack, 'slack')
    assertKnownKeys(
      source,
      ['botToken', 'appToken', 'allowedUsers', 'pairedUsers', 'defaultWorkDir', 'allowedProjectRoots'],
      'slack',
    )
    const slack: NonNullable<AdapterFileConfig['slack']> = {}
    for (const key of ['botToken', 'appToken'] as const) {
      readOptionalStringField(source, slack, key, `slack.${key}`)
    }
    readOptionalStringListField(source, slack, 'allowedUsers', 'slack.allowedUsers')
    if ('pairedUsers' in source) slack.pairedUsers = readPairedUsers(source.pairedUsers, 'slack.pairedUsers')
    readOptionalStringField(source, slack, 'defaultWorkDir', 'slack.defaultWorkDir', MAX_PATH_LENGTH)
    readOptionalStringListField(source, slack, 'allowedProjectRoots', 'slack.allowedProjectRoots')
    patch.slack = slack
  }

  return patch
}

type RegistrationApiResponse<T extends Record<string, unknown>> = T & {
  errcode: number
  errmsg?: string
}

type RegistrationBeginPayload = {
  deviceCode: string
  userCode?: string
  verificationUri?: string
  verificationUriComplete: string
  expiresInSeconds: number
  intervalSeconds: number
  qrDataUrl?: string
}

type DingtalkPoll = {
  status: string
  failReason?: string
  credentials?: { clientId: string; clientSecret: string }
}

const dingtalkRegistrations = new QrSessions<
  { deviceCode: string; expiresAt: number; pending: DingtalkPoll }, RegistrationBeginPayload, DingtalkPoll
>({ status: 'EXPIRED' }, session => session.pending)

const DINGTALK_REGISTRATION_BASE_URL =
  process.env.DINGTALK_REGISTRATION_BASE_URL?.trim() || 'https://oapi.dingtalk.com'
const DINGTALK_REGISTRATION_SOURCE =
  process.env.DINGTALK_REGISTRATION_SOURCE?.trim() || 'DING_DWS_CLAW'

async function postDingtalkRegistration<T extends Record<string, unknown>>(
  path: string,
  body: Record<string, unknown>,
  action: string,
  signal: AbortSignal,
): Promise<RegistrationApiResponse<T>> {
  const res = await fetch(`${DINGTALK_REGISTRATION_BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  const data = await readQrJson(res, signal) as RegistrationApiResponse<T> | null
  signal.throwIfAborted()
  if (!res.ok || !data || data.errcode !== 0) {
    throw ApiError.internal(`[DingTalk ${action}] ${data?.errmsg || res.statusText || 'unknown error'}`)
  }
  return data
}

async function createQrDataUrl(text: string): Promise<string | undefined> {
  try {
    const qr = await import('qrcode') as any
    return await qr.toDataURL(text, { margin: 1, width: 220 })
  } catch {
    return undefined
  }
}

async function beginDingtalkRegistration(signal: AbortSignal): Promise<RegistrationBeginPayload> {
  const initData = await postDingtalkRegistration<{ nonce?: string }>(
    '/app/registration/init',
    { source: DINGTALK_REGISTRATION_SOURCE },
    'init',
    signal,
  )
  const nonce = String(initData.nonce ?? '').trim()
  if (!nonce) throw ApiError.internal('[DingTalk init] missing nonce')

  const beginData = await postDingtalkRegistration<{
    device_code?: string
    user_code?: string
    verification_uri?: string
    verification_uri_complete?: string
    expires_in?: number
    interval?: number
  }>('/app/registration/begin', { nonce }, 'begin', signal)

  const deviceCode = String(beginData.device_code ?? '').trim()
  const verificationUriComplete = String(beginData.verification_uri_complete ?? '').trim()
  if (!deviceCode) throw ApiError.internal('[DingTalk begin] missing device_code')
  if (!verificationUriComplete) throw ApiError.internal('[DingTalk begin] missing verification_uri_complete')

  const expiresInSeconds = Number(beginData.expires_in ?? 7200)
  const intervalSeconds = Number(beginData.interval ?? 3)

  return {
    deviceCode,
    userCode: String(beginData.user_code ?? '').trim() || undefined,
    verificationUri: String(beginData.verification_uri ?? '').trim() || undefined,
    verificationUriComplete,
    expiresInSeconds: Number.isFinite(expiresInSeconds) && expiresInSeconds > 0 ? expiresInSeconds : 7200,
    intervalSeconds: Number.isFinite(intervalSeconds) && intervalSeconds > 0 ? intervalSeconds : 3,
    qrDataUrl: await createQrDataUrl(verificationUriComplete),
  }
}

async function requestDingtalkPoll(deviceCode: string, signal: AbortSignal): Promise<DingtalkPoll> {
  const pollData = await postDingtalkRegistration<{
    status?: string
    client_id?: string
    client_secret?: string
    fail_reason?: string
  }>('/app/registration/poll', { device_code: deviceCode }, 'poll', signal)

  const status = String(pollData.status ?? '').trim().toUpperCase()
  if (status === 'SUCCESS') {
    const clientId = String(pollData.client_id ?? '').trim()
    const clientSecret = String(pollData.client_secret ?? '').trim()
    if (!clientId || !clientSecret) {
      throw ApiError.internal('DingTalk authorization succeeded but credentials are missing')
    }
    return { status, credentials: { clientId, clientSecret } }
  }

  return {
    status: status || 'UNKNOWN',
    failReason: String(pollData.fail_reason ?? '').trim() || undefined,
  }
}

async function pollDingtalkRegistration(key: string): Promise<Response> {
  const result = await dingtalkRegistrations.poll(key, async (session, signal) => {
    const poll = await requestDingtalkPoll(session.deviceCode, signal)
    if (poll.credentials || poll.status === 'FAIL' || poll.status === 'EXPIRED') return poll
    session.pending = poll
  }, poll => poll.credentials && adapterService.updateConfig({ dingtalk: poll.credentials }))
  if (result.credentials) {
    return Response.json({ status: result.status, config: await adapterService.getConfig() })
  }
  return Response.json(result)
}

export async function handleAdaptersApi(
  req: Request,
  _url: URL,
  _segments: string[],
): Promise<Response> {
  try {
    const tail = _segments.slice(2)
    if (req.method === 'POST' && tail.length === 2 && tail[0] === 'paired-users' && tail[1] === 'remove') {
      const body = requireRecord(await req.json().catch(() => null), 'request body')
      assertKnownKeys(body, ['platform', 'userId', 'pairedAt'], 'pairing')
      if (!isAdapterPlatform(body.platform)) throw ApiError.badRequest('Invalid pairing platform')
      const userId = readPairedUserId(body.userId, 'pairing')
      const pairedAt = body.pairedAt === null ? null : readPairedAt(body.pairedAt, 'pairing')
      await adapterService.removePairedUser(body.platform, userId, pairedAt)
      return Response.json(await adapterService.getConfig())
    }
    if (tail[0] === 'wechat') {
      if (req.method === 'GET' && tail.length === 2 && tail[1] === 'status') {
        const result = await remoteImRequest('wechat-status', req.signal).catch(() => null)
        return Response.json(result?.wechat ?? { state: 'unavailable' }, { headers: { 'Cache-Control': 'no-store' } })
      }
      return await handleWechatAdaptersApi(req, tail.slice(1))
    }
    if (tail[0] === 'whatsapp') {
      return await handleWhatsAppAdaptersApi(req, tail.slice(1))
    }
    if (tail[0] === 'feishu') {
      return await handleFeishuAdaptersApi(req, tail.slice(1))
    }
    if (tail[0] === 'wecom') {
      return await handleWecomAdaptersApi(req, tail.slice(1))
    }
    if (tail[0] === 'qq') {
      return await handleQqAdaptersApi(req, tail.slice(1))
    }
    if (tail[0] === 'slack') {
      return await handleSlackAdaptersApi(req, tail.slice(1))
    }
    if (tail[0] === 'dingtalk' && req.method === 'POST' && tail[1] === 'unbind') {
      dingtalkRegistrations.cancelAll()
      await adapterService.updateConfig({
        dingtalk: {
          clientId: undefined,
          clientSecret: undefined,
          allowedUsers: [],
          pairedUsers: [],
          permissionCardTemplateId: undefined,
        },
      })
      return Response.json(await adapterService.getConfig())
    }
    if (tail[0] === 'dingtalk' && tail[1] === 'registration') {
      if (req.method === 'POST' && tail[2] === 'begin') {
        dingtalkRegistrations.cancelAll()
        // Keep the client round-trip field opaque even if the vendor reuses a device code.
        const key = crypto.randomUUID()
        const result = await dingtalkRegistrations.start(key, async signal => {
          const registration = await beginDingtalkRegistration(signal)
          const expiresAt = Date.now() + registration.expiresInSeconds * 1000
          return {
            session: { deviceCode: registration.deviceCode, expiresAt, pending: { status: 'WAITING' } },
            result: { ...registration, deviceCode: key },
          }
        })
        return Response.json(result)
      }
      if (req.method === 'POST' && tail[2] === 'poll') {
        const body = await req.json().catch(() => {
          throw ApiError.badRequest('Request body must be valid JSON')
        })
        const deviceCode = isRecord(body) ? body.deviceCode : undefined
        if (typeof deviceCode !== 'string' || !deviceCode.trim() || deviceCode.length > 256) {
          throw ApiError.badRequest('deviceCode is required')
        }
        return await pollDingtalkRegistration(deviceCode.trim())
      }
    }

    if (req.method === 'GET') {
      const config = await adapterService.getConfig()
      return Response.json(config)
    }

    if (req.method === 'PUT') {
      const body = await req.json().catch(() => {
        throw ApiError.badRequest('Request body must be valid JSON')
      })
      await adapterService.updateSettings(parseAdapterConfigPatch(body))
      const config = await adapterService.getConfig()
      return Response.json(config)
    }

    throw new ApiError(405, `Method ${req.method} not allowed`, 'METHOD_NOT_ALLOWED')
  } catch (error) {
    return errorResponse(error)
  }
}

/** Read the `sessionKey` a QR poll must carry, or reject the request. */
async function readQrRequest(req: Request) {
  const body = await req.json().catch(() => {
    throw ApiError.badRequest('Request body must be valid JSON')
  })
  const { sessionKey, qrRevision } = requireRecord(body, 'request body')
  if (typeof sessionKey !== 'string' || !sessionKey || sessionKey.length > 256) {
    throw ApiError.badRequest('Missing or invalid sessionKey')
  }
  return { sessionKey, qrRevision }
}

async function readSessionKey(req: Request): Promise<string> {
  return (await readQrRequest(req)).sessionKey
}

/**
 * Feishu scan-to-create bot provisioning.
 *
 * Same begin/poll shape as the DingTalk registration above; on success the App
 * ID and App Secret are written straight into the adapter config, so the user
 * never handles a credential.
 */
async function handleFeishuAdaptersApi(req: Request, tail: string[]): Promise<Response> {
  if (req.method === 'POST' && tail[0] === 'registration' && tail[1] === 'begin') {
    cancelAllFeishuRegistrations()
    // Both fields are editable on Feishu's confirmation page.
    const begun = await beginFeishuRegistration({
      appName: PRODUCT_NAME,
      appDescription: '把飞书私聊接到本机的会话。',
    })
    return Response.json({
      ...begun,
      qrDataUrl: await createQrDataUrl(begun.verificationUri),
    })
  }

  if (req.method === 'POST' && tail[0] === 'registration' && tail[1] === 'poll') {
    const sessionKey = await readSessionKey(req)
    const result = await pollFeishuRegistration({
      sessionKey,
      onSuccess: credentials => adapterService.updateConfig({
        feishu: {
          appId: credentials.appId,
          appSecret: credentials.appSecret,
          // An international tenant finishes the flow on Lark's domain, and a
          // bot provisioned there cannot authenticate against open.feishu.cn.
          domain: credentials.domain,
          // A freshly created app has neither, and the long-connection client
          // does not need them. Clearing stale values from a previous bot
          // keeps the adapter from validating events against the wrong app.
          encryptKey: '',
          verificationToken: '',
          // A Feishu open_id is scoped to the app, so every id recorded against
          // the previous bot is dead on arrival — keeping either list would
          // leave the settings page showing users who can never match.
          pairedUsers: [],
          allowedUsers: [],
        },
      }),
    })
    if (result.status === 'success') {
      return Response.json({ status: 'success', config: await adapterService.getConfig() })
    }
    return Response.json(result)
  }

  if (req.method === 'POST' && tail[0] === 'registration' && tail[1] === 'cancel') {
    const sessionKey = await readSessionKey(req)
    cancelFeishuRegistration(sessionKey)
    return Response.json({ status: 'cancelled' })
  }

  if (req.method === 'POST' && tail[0] === 'unbind') {
    cancelAllFeishuRegistrations()
    await adapterService.updateConfig({
      feishu: {
        appId: undefined,
        appSecret: undefined,
        encryptKey: undefined,
        verificationToken: undefined,
        domain: undefined,
        allowedUsers: [],
        pairedUsers: [],
      },
    })
    return Response.json(await adapterService.getConfig())
  }

  throw new ApiError(404, 'Unknown Feishu adapter endpoint', 'NOT_FOUND')
}

/** Enterprise WeChat QR provisioning: scan once, credentials land in config. */
async function handleWecomAdaptersApi(req: Request, tail: string[]): Promise<Response> {
  if (req.method === 'POST' && tail[0] === 'login' && tail[1] === 'start') {
    cancelAllWecomQrLogins()
    const started = await startWecomQrLogin({ force: true })
    return Response.json({
      ...started,
      qrDataUrl: await createQrDataUrl(started.verificationUrl),
    })
  }

  if (req.method === 'POST' && tail[0] === 'login' && tail[1] === 'poll') {
    const sessionKey = await readSessionKey(req)
    const result = await pollWecomQrLogin({
      sessionKey,
      onSuccess: credentials => adapterService.updateConfig({
        wecom: {
          botId: credentials.botId,
          secret: credentials.secret,
          // Paired ids were recorded against the old bot, so they go. Unlike
          // Feishu and QQ, a WeCom userid is scoped to the corp rather than the
          // bot, so a hand-written allowlist stays valid and is kept.
          pairedUsers: [],
        },
      }),
    })
    if (result.connected) {
      return Response.json(await adapterService.getConfig())
    }
    return Response.json(result)
  }

  if (req.method === 'POST' && tail[0] === 'login' && tail[1] === 'cancel') {
    const sessionKey = await readSessionKey(req)
    cancelWecomQrLogin(sessionKey)
    return Response.json({ status: 'cancelled' })
  }

  if (req.method === 'POST' && tail[0] === 'unbind') {
    cancelAllWecomQrLogins()
    await adapterService.updateConfig({
      wecom: {
        botId: undefined,
        secret: undefined,
        allowedUsers: [],
        pairedUsers: [],
      },
    })
    return Response.json(await adapterService.getConfig())
  }

  throw new ApiError(404, 'Unknown WeCom adapter endpoint', 'NOT_FOUND')
}

/** QQ Open Platform QR provisioning. */
async function handleQqAdaptersApi(req: Request, tail: string[]): Promise<Response> {
  if (req.method === 'POST' && tail[0] === 'login' && tail[1] === 'start') {
    const started = await startQqQrLogin({})
    const qrDataUrl = await createQrDataUrl(started.verificationUrl)
    const verificationUrl = currentQqQrUrl(started.sessionKey)
    if (!verificationUrl) throw new DOMException('', 'AbortError')
    // A rotation during rendering leaves the new image for the first poll.
    if (verificationUrl !== started.verificationUrl) return Response.json({ ...started, verificationUrl })
    return Response.json({ ...started, qrDataUrl })
  }

  if (req.method === 'POST' && tail[0] === 'login' && tail[1] === 'poll') {
    const { sessionKey, qrRevision } = await readQrRequest(req)
    if (qrRevision !== undefined && (typeof qrRevision !== 'number' || !Number.isSafeInteger(qrRevision) || qrRevision < 0)) {
      throw ApiError.badRequest('Invalid qrRevision')
    }
    const result = pollQqQrLogin({ sessionKey, qrRevision: typeof qrRevision === 'number' ? qrRevision : undefined })
    if (result.connected === true) {
      await adapterService.updateConfig({
        qq: {
          appId: result.appId,
          appSecret: result.appSecret,
          // A QQ openid is scoped to the bot, so ids from the previous one can
          // never match again.
          pairedUsers: [],
          allowedUsers: [],
        },
      })
      return Response.json(await adapterService.getConfig())
    }
    const { verificationUrl, qrRevision: renderedRevision, ...state } = result
    if (!verificationUrl) return Response.json(state)
    const qrDataUrl = await createQrDataUrl(verificationUrl)
    const currentUrl = currentQqQrUrl(sessionKey)
    if (!currentUrl) return Response.json(QQ_LOGIN_NOT_STARTED)
    if (currentUrl !== verificationUrl) return Response.json(state)
    return Response.json({ ...state, verificationUrl, qrRevision: renderedRevision, qrDataUrl })
  }

  if (req.method === 'POST' && tail[0] === 'login' && tail[1] === 'cancel') {
    const sessionKey = await readSessionKey(req)
    cancelQqQrLogin(sessionKey)
    return Response.json({ status: 'cancelled' })
  }

  if (req.method === 'POST' && tail[0] === 'unbind') {
    cancelAllQqQrLogins()
    await adapterService.updateConfig({
      qq: {
        appId: undefined,
        appSecret: undefined,
        allowedUsers: [],
        pairedUsers: [],
      },
    })
    return Response.json(await adapterService.getConfig())
  }

  throw new ApiError(404, 'Unknown QQ adapter endpoint', 'NOT_FOUND')
}

/**
 * Slack has no scan flow; the equivalent shortcut is an app manifest, which the
 * settings page turns into a one-click "create app" link plus copyable JSON.
 */
async function handleSlackAdaptersApi(req: Request, tail: string[]): Promise<Response> {
  if (req.method === 'GET' && tail[0] === 'manifest') {
    return Response.json({
      manifest: buildSlackManifestJson(),
      createAppUrl: buildSlackCreateAppUrl(),
    })
  }

  if (req.method === 'POST' && tail[0] === 'unbind') {
    await adapterService.updateConfig({
      slack: {
        botToken: undefined,
        appToken: undefined,
        allowedUsers: [],
        pairedUsers: [],
      },
    })
    return Response.json(await adapterService.getConfig())
  }

  throw new ApiError(404, 'Unknown Slack adapter endpoint', 'NOT_FOUND')
}

async function handleWechatAdaptersApi(req: Request, tail: string[]): Promise<Response> {
  if (req.method === 'POST' && tail[0] === 'login' && tail[1] === 'start') {
    const result = await startWechatLoginWithQr({ force: true })
    return Response.json(result)
  }

  if (req.method === 'POST' && tail[0] === 'login' && tail[1] === 'poll') {
    const sessionKey = await readSessionKey(req)
    const result = await pollWechatLoginWithQr({
      sessionKey,
      onSuccess: credentials => adapterService.updateConfig({
        wechat: {
          accountId: credentials.accountId,
          botToken: credentials.botToken,
          baseUrl: credentials.baseUrl || WECHAT_DEFAULT_BASE_URL,
          userId: credentials.userId,
          pairedUsers: [],
        },
      }),
    })
    return Response.json(result.connected ? await adapterService.getConfig() : result)
  }

  if (req.method === 'POST' && tail[0] === 'unbind') {
    cancelAllWechatLogins()
    await adapterService.updateConfig({
      wechat: {
        accountId: undefined,
        botToken: undefined,
        baseUrl: WECHAT_DEFAULT_BASE_URL,
        userId: undefined,
        pairedUsers: [],
        allowedUsers: [],
      },
    })
    return Response.json(await adapterService.getConfig())
  }

  throw new ApiError(404, 'Unknown WeChat adapter endpoint', 'NOT_FOUND')
}

async function handleWhatsAppAdaptersApi(req: Request, tail: string[]): Promise<Response> {
  if (req.method === 'POST' && tail[0] === 'login' && tail[1] === 'start') {
    const previous = revokeWhatsAppLogin()
    const version = whatsappVersion
    await Promise.all([whatsappChanges, previous && discardWhatsAppLogin(previous)])
    if (version !== whatsappVersion) throw ApiError.badRequest('WhatsApp login expired')
    const config = loadConfig()
    const targetDir = path.resolve(config.whatsapp.authDir)
    if (!isManagedWhatsAppAuthDir(targetDir) || path.basename(targetDir).startsWith('.')) {
      throw ApiError.badRequest('WhatsApp QR login requires a managed account directory')
    }
    assertSafeManagedWhatsAppAuthDirs(targetDir)
    const targetStamp = whatsAppTargetStamp(targetDir)
    // Reserve the directory before starting the socket. A late start cannot claim a replacement.
    mkdirSync(getManagedWhatsAppRoot(), { recursive: true, mode: 0o700 })
    const stagingDir = mkdtempSync(path.join(getManagedWhatsAppRoot(), '.login-'))
    const stagingId = directoryId(stagingDir)
    if (!stagingId) throw ApiError.conflict('WhatsApp staging directory changed')
    const login: WhatsAppLogin = {
      stagingDir, stagingId, targetDir, targetStamp, accountJid: config.whatsapp.accountJid, bindingId: config.whatsapp.bindingId,
    }
    whatsappLogin = login
    try {
      const result = await startWhatsAppLoginWithQr({ authDir: stagingDir })
      const qrDataUrl = result.qr ? await createQrDataUrl(result.qr) : undefined
      if (whatsappLogin !== login) throw ApiError.badRequest('WhatsApp login expired')
      login.sessionKey = result.sessionKey
      return Response.json({ ...result, qrDataUrl })
    } catch (error) {
      if (whatsappLogin === login) whatsappLogin = undefined
      await discardWhatsAppLogin(login)
      if (version !== whatsappVersion) throw ApiError.badRequest('WhatsApp login expired')
      throw error
    }
  }

  if (req.method === 'POST' && tail[0] === 'login' && tail[1] === 'poll') {
    const sessionKey = await readSessionKey(req)
    const login = whatsappLogin
    if (login?.sessionKey !== sessionKey) return expiredWhatsAppLogin()
    // A second poll must not consume an expired result and delete the first poll's files.
    if (login.polling) {
      return Response.json({ connected: false, status: 'waiting', message: 'Waiting for WhatsApp scan confirmation...' })
    }
    login.polling = true
    try {
      const result = await pollWhatsAppLoginWithQr({ sessionKey })
      if (whatsappLogin !== login) return expiredWhatsAppLogin()
      if (result.connected === true) {
        return await queueWhatsAppChange(async () => {
          if (whatsappLogin !== login) return expiredWhatsAppLogin()
          whatsappLogin = undefined
          try {
            if (path.resolve(result.authDir) !== login.stagingDir || !result.accountJid?.trim()) {
              throw ApiError.badRequest('Invalid WhatsApp login result')
            }
            await adapterService.updateConfig({
              whatsapp: { accountJid: result.accountJid, bindingId: crypto.randomUUID(), authDir: login.targetDir, pairedUsers: [] },
            }, (_, persist) => withWhatsAppAuthLock(login.targetDir, () =>
              changeWhatsAppAuth(login.targetDir, persist, { ...login, linkedAccountJid: result.accountJid })))
          } finally {
            await discardWhatsAppLogin(login)
          }
          return Response.json(await adapterService.getConfig())
        })
      }
      if (result.status === 'expired' || result.status === 'error') {
        whatsappLogin = undefined
        await discardWhatsAppLogin(login)
        return Response.json(result)
      }
      const qrDataUrl = result.qr ? await createQrDataUrl(result.qr) : undefined
      if (whatsappLogin !== login) return expiredWhatsAppLogin()
      return Response.json({ ...result, qrDataUrl })
    } finally {
      login.polling = false
    }
  }

  if (req.method === 'POST' && tail[0] === 'unbind') {
    const version = whatsappVersion
    return queueWhatsAppChange(async () => {
      const body = await req.json().catch(() => null)
      if (!isRecord(body) || typeof body.accountJid !== 'string' || !body.accountJid.trim() ||
          (body.bindingId !== null && (typeof body.bindingId !== 'string' || !body.bindingId.trim()))) {
        throw ApiError.conflict('WhatsApp confirmation required. Update the client, refresh settings and confirm again.')
      }
      const confirmed: WhatsAppConfirmation = {
        accountJid: body.accountJid,
        bindingId: typeof body.bindingId === 'string' ? body.bindingId : null,
      }
      if (whatsappLogin && version === whatsappVersion) {
        // Revoke only a confirmed pending scan, even when saving the unbind later fails.
        assertWhatsAppBinding((await adapterService.getRawConfig()).whatsapp, confirmed)
        if (version === whatsappVersion) {
          const revoked = revokeWhatsAppLogin()
          if (revoked) await discardWhatsAppLogin(revoked)
        }
      }
      return unbindWhatsApp(confirmed)
    })
  }

  throw new ApiError(404, 'Unknown WhatsApp adapter endpoint', 'NOT_FOUND')
}

type WhatsAppConfirmation = { accountJid: string; bindingId: string | null }

function assertWhatsAppBinding(current: AdapterFileConfig['whatsapp'], confirmed: WhatsAppConfirmation) {
  if (current?.accountJid !== confirmed.accountJid || (current.bindingId ?? null) !== confirmed.bindingId) {
    throw ApiError.conflict('WhatsApp binding changed. Refresh settings and confirm again.')
  }
}

async function unbindWhatsApp(confirmed: WhatsAppConfirmation): Promise<Response> {
  await adapterService.updateConfig({
    whatsapp: {
      accountJid: undefined,
      bindingId: undefined,
      authDir: getDefaultManagedWhatsAppAuthDir(),
      pairedUsers: [],
      allowedUsers: [],
    },
  }, async (current, persist) => {
    assertWhatsAppBinding(current, confirmed)
    const resolveDir = (value: string) => {
      const authDir = path.resolve(expandTilde(readString(value, 'whatsapp.authDir', MAX_PATH_LENGTH).trim() || getDefaultManagedWhatsAppAuthDir()))
      return relocateManagedStoragePath(authDir, 'whatsapp.authDir')
    }
    const stored = resolveDir(current?.authDir || getDefaultManagedWhatsAppAuthDir())
    const relocated = process.env.WHATSAPP_AUTH_DIR?.trim() ? resolveDir(process.env.WHATSAPP_AUTH_DIR) : stored
    if (!isManagedWhatsAppAuthDir(relocated)) return persist()
    if (stored !== relocated) throw ApiError.conflict('WhatsApp directory changed. Refresh settings and confirm again.')
    if (path.basename(relocated).startsWith('.')) throw ApiError.conflict('Reserved WhatsApp directory')
    assertSafeManagedWhatsAppAuthDirs(relocated)
    const target = resolveManagedStoragePath(relocated, 'whatsapp.authDir')
    await cancelWhatsAppLogin(target)
    return withWhatsAppAuthLock(target, () => changeWhatsAppAuth(target, persist))
  })
  return Response.json(await adapterService.getConfig())
}
