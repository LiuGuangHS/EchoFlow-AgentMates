/**
 * 配对核心逻辑
 *
 * - generatePairingCode(): 生成 6 位安全配对码
 * - isPaired(): 检查用户是否已配对（pairedUsers + allowedUsers 并集）
 * - tryPair(): 验证配对码，成功则写入 pairedUsers 并清除 code
 */

import * as fs from 'node:fs'
import * as crypto from 'node:crypto'
import { stringifyJsonUpdate } from '../../src/utils/jsonRead.js'
import { lockDirectoryGuard, lockSync } from '../../src/utils/lockfile.js'
import {
  canReplaceAdapterConfig, getAdapterConfigPath, parseStoredAdapterConfig, validateStoredAdapterConfig,
  type PairedUser, type PairingState,
} from './config.js'

const SAFE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789' // 排除 0/O/1/I/L
export type ImPlatform =
  | 'telegram'
  | 'feishu'
  | 'wechat'
  | 'dingtalk'
  | 'whatsapp'
  | 'wecom'
  | 'qq'
  | 'slack'

// 速率限制：每个 userId 在 RATE_LIMIT_WINDOW_MS 内最多 RATE_LIMIT_MAX_ATTEMPTS 次失败尝试
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000 // 5 minutes
const RATE_LIMIT_MAX_ATTEMPTS = 5
const failedAttempts = new Map<string, { count: number; firstAttempt: number }>()

function isRateLimited(userId: string | number): boolean {
  const key = String(userId)
  const record = failedAttempts.get(key)
  if (!record) return false
  if (Date.now() - record.firstAttempt > RATE_LIMIT_WINDOW_MS) {
    failedAttempts.delete(key)
    return false
  }
  return record.count >= RATE_LIMIT_MAX_ATTEMPTS
}

function recordFailedAttempt(userId: string | number): void {
  const key = String(userId)
  const record = failedAttempts.get(key)
  if (!record || Date.now() - record.firstAttempt > RATE_LIMIT_WINDOW_MS) {
    failedAttempts.set(key, { count: 1, firstAttempt: Date.now() })
  } else {
    record.count++
  }
}
const CODE_LENGTH = 6

type ConfigSnapshot = { filePath: string; raw: Buffer; data: Record<string, any> }

function readConfigFile(filePath: string): ConfigSnapshot | undefined {
  try {
    const raw = fs.readFileSync(filePath)
    return { filePath, raw, data: parseStoredAdapterConfig(raw) }
  } catch {
    return undefined
  }
}

function writeConfigFile({ filePath, raw, data }: ConfigSnapshot, assertHeld: () => void): boolean {
  try { validateStoredAdapterConfig(data) } catch { return false }
  const tmp = `${filePath}.tmp.${crypto.randomBytes(8).toString('hex')}`
  try {
    fs.writeFileSync(tmp, stringifyJsonUpdate(data, raw) + '\n', { encoding: 'utf-8', mode: 0o600, flag: 'wx' })
    // A legacy writer may consume or replace the code without taking our lease.
    if (!canReplaceAdapterConfig(filePath) || !fs.readFileSync(filePath).equals(raw)) {
      fs.rmSync(tmp, { force: true })
      return false
    }
    assertHeld()
    fs.renameSync(tmp, filePath)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EEXIST') fs.rmSync(tmp, { force: true })
    if (code === 'ENOENT') return false
    throw error
  }
}

export function generatePairingCode(): string {
  let code = ''
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += SAFE_ALPHABET[crypto.randomInt(SAFE_ALPHABET.length)]
  }
  return code
}

/** 检查用户是否已配对（pairedUsers + allowedUsers 并集） */
export function isPaired(
  platform: ImPlatform,
  userId: string | number,
  config: Record<string, any>,
): boolean {
  const platformConfig = config[platform] ?? {}
  const allowedUsers: (string | number)[] = platformConfig.allowedUsers ?? []
  const pairedUsers: PairedUser[] = platformConfig.pairedUsers ?? []

  // allowedUsers 非空时检查
  if (allowedUsers.length > 0 && allowedUsers.includes(userId)) return true
  // 默认关闭：没有配置任何用户时拒绝访问（需要先配对）
  if (pairedUsers.length === 0 && allowedUsers.length === 0) return false

  return pairedUsers.some((p) => String(p.userId) === String(userId))
}

/**
 * 尝试配对：验证消息文本是否匹配当前有效配对码。
 * 成功则写入 pairedUsers 并清除 pairing.code，返回 true。
 */
export function tryPair(
  messageText: string,
  senderInfo: { userId: string | number; displayName: string },
  platform: ImPlatform,
): boolean {
  // 速率限制检查
  if (isRateLimited(senderInfo.userId)) return false

  // 检查配对码是否有效
  const filePath = getAdapterConfigPath()
  const pairing: PairingState | undefined = readConfigFile(filePath)?.data.pairing
  if (!pairing?.code || !pairing.expiresAt) return false
  if (Date.now() > pairing.expiresAt) return false

  // 比较（忽略大小写和空格）
  const input = messageText.trim().toUpperCase()
  if (input !== pairing.code.toUpperCase()) {
    recordFailedAttempt(senderInfo.userId)
    return false
  }

  // Keep the synchronous admission contract. A busy writer leaves the code
  // untouched. Check the same issuance again after acquiring the server's lock.
  const lockfilePath = filePath + '.lock'
  const guard = lockDirectoryGuard(lockfilePath)
  let release: () => void
  try {
    release = lockSync(filePath + '.' + crypto.randomUUID(), { realpath: false, lockfilePath, fs: guard.fs })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') return false
    throw error
  }
  try {
    guard.claim()
    if (!canReplaceAdapterConfig(filePath)) return false
    const snapshot = readConfigFile(filePath)
    const current: PairingState | undefined = snapshot?.data.pairing
    if (!snapshot || !current || current.code !== pairing.code || current.createdAt !== pairing.createdAt ||
        current.expiresAt !== pairing.expiresAt || Date.now() > pairing.expiresAt) return false
    addPairing(snapshot.data, senderInfo, platform)
    return writeConfigFile(snapshot, guard.inspect)
  } finally {
    release()
  }
}

function addPairing(file: Record<string, any>, senderInfo: Pick<PairedUser, 'userId' | 'displayName'>, platform: ImPlatform): void {
  const platformConfig = file[platform] ?? {}
  const pairedUsers: PairedUser[] = platformConfig.pairedUsers ?? []

  // 避免重复
  const exists = pairedUsers.some((p) => String(p.userId) === String(senderInfo.userId))
  if (!exists) {
    pairedUsers.push({
      userId: senderInfo.userId,
      displayName: senderInfo.displayName,
      pairedAt: Date.now(),
    })
  }

  // 更新 config
  file[platform] = { ...platformConfig, pairedUsers }
  file.pairing = { ...file.pairing, code: null, expiresAt: null, createdAt: null } // 一次性使用
}

/** 统一的用户授权检查（供各 adapter 调用） */
export function isAllowedUser(platform: ImPlatform, userId: string | number): boolean {
  try {
    const snapshot = readConfigFile(getAdapterConfigPath())
    return !!snapshot && isPaired(platform, userId, snapshot.data)
  } catch {
    return false
  }
}
