import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { getEchoFlowConfigDir } from '../../src/utils/echoFlowConfigRoot.js'
import { parseStoredJson, stringifyJsonUpdate } from '../../src/utils/jsonRead.js'
import { lockSync } from '../../src/utils/lockfile.js'
import type { ImPlatform } from './pairing.js'

export type SessionEntry = {
  sessionId: string
  workDir: string
  updatedAt: number
}

type StoreData = Map<string, SessionEntry>
type SessionScope = { platform: ImPlatform; readonly accountId: string | undefined }

export class SessionStoreError extends Error {}

export const BINDING_CHANGED_NOTICE = '会话绑定已变更，请核对后重试。'

export function sameSessionBinding(current: SessionEntry | null | undefined, expected: SessionEntry | null): boolean {
  if (!expected) return current == null
  return current?.sessionId === expected.sessionId && current.workDir === expected.workDir &&
    current.updatedAt === expected.updatedAt
}

function isSessionEntry(value: unknown): value is SessionEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Partial<SessionEntry>
  return typeof entry.sessionId === 'string' && entry.sessionId.length > 0 && !entry.sessionId.includes('\0') &&
    typeof entry.workDir === 'string' && entry.workDir.length > 0 && !entry.workDir.includes('\0') &&
    Number.isFinite(entry.updatedAt)
}

function getDefaultPath(): string {
  const configDir = getEchoFlowConfigDir()
  return path.join(configDir, 'adapter-sessions.json')
}

// Preserve the flat map read by IM migration and by server-side deletion.
// A NUL separates the account fingerprint from the platform's opaque chat ID.
function chatIdFromKey(key: string): string {
  return key.replace(/^\0im1:[a-f0-9]{64}\0/, '')
}

export function validateStoredSessionMap(value: unknown): Map<string, SessionEntry> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid IM session map')
  const data: StoreData = new Map()
  for (const [key, entry] of Object.entries(value)) {
    if (chatIdFromKey(key).includes('\0')) throw new Error('Unsupported IM session key')
    if (!isSessionEntry(entry)) throw new Error('Invalid IM session entry')
    data.set(key, entry)
  }
  return data
}

function fileVersion(file: string): fs.BigIntStats | undefined {
  return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
}

function unchanged(file: string, before: fs.BigIntStats | undefined): boolean {
  const current = fileVersion(file)
  if (!before || !current) return current === before
  return current.dev === before.dev && current.ino === before.ino && current.birthtimeNs === before.birthtimeNs &&
    current.ctimeNs === before.ctimeNs && current.mtimeNs === before.mtimeNs && current.size === before.size
}

function acquireWriter(file: string) {
  const lockfilePath = `${file}.lock`
  const operation = `${file}.${randomUUID()}`
  let acquiring = true
  let owner: fs.BigIntStats | undefined
  // Synchronous staging can outlast a lease while the renewal timer is blocked.
  // Keep the library's release from unlinking a successor's lock directory.
  const lockFs = {
    mkdirSync: fs.mkdirSync, utimesSync: fs.utimesSync, statSync: fs.statSync,
    rmdirSync(directory: string) {
      if (acquiring || (owner && unchanged(directory, owner))) fs.rmdirSync(directory)
    },
  }
  const deadline = performance.now() + 500
  const wait = new Int32Array(new SharedArrayBuffer(4))
  for (let attempt = 0; ; attempt++) {
    try {
      const release = lockSync(operation, { realpath: false, lockfilePath, fs: lockFs })
      acquiring = false
      try {
        owner = fs.lstatSync(lockfilePath, { bigint: true })
        return { release, isHeld: () => unchanged(lockfilePath, owner) }
      } catch (error) {
        release()
        throw error
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ELOCKED' || attempt >= 50 || performance.now() >= deadline) {
        throw new SessionStoreError('无法锁定会话绑定，请稍后重试。', { cause: error })
      }
      Atomics.wait(wait, 0, 0, 10)
    }
  }
}

function isMissingFile(file: string): boolean {
  try {
    return !fs.lstatSync(file, { throwIfNoEntry: false })
  } catch {
    return false
  }
}

export class SessionStore {
  private boundAccount?: { id: string; prefix: string }

  constructor(private readonly filePath = getDefaultPath(), private readonly scope?: SessionScope) {}

  private prefix(): string {
    if (!this.scope) return ''
    const { platform, accountId } = this.scope
    if (!accountId?.trim()) throw new SessionStoreError('无法确认当前机器人账号，请重新连接。')
    // A live adapter still owns sockets and in-flight work for the first account.
    if (!this.boundAccount) {
      const digest = createHash('sha256').update(JSON.stringify([platform, accountId])).digest('hex')
      this.boundAccount = { id: accountId, prefix: `\0im1:${digest}\0` }
    }
    if (this.boundAccount.id !== accountId) throw new SessionStoreError('机器人账号已变更，请重新连接。')
    return this.boundAccount.prefix
  }

  private key(chatId: string): string {
    if (chatId.includes('\0')) throw new SessionStoreError('会话标识无效。')
    return this.prefix() + chatId
  }

  get(chatId: string, options?: { forRestore: boolean }): SessionEntry | null {
    const key = this.key(chatId)
    const { data } = this.load()
    const stored = data.get(key)
    // An unscoped row cannot prove ownership, even if only one bot is paired
    // today. Explicit history selection and /new can write a separate binding.
    if (!stored && this.scope && options?.forRestore && data.has(chatId)) {
      throw new SessionStoreError('旧会话绑定缺少账号信息，已保留。请发送 /sessions 选择历史会话，或 /new 新建会话。')
    }
    return stored ?? null
  }

  /** Return the exact publication to bind the socket. Legacy store adapters may still return void. */
  set(chatId: string, sessionId: string, workDir: string, expected?: SessionEntry | null): SessionEntry | void {
    const key = this.key(chatId)
    let published: SessionEntry | undefined
    this.update(data => {
      const current = data.get(key)
      if (expected !== undefined && !sameSessionBinding(current, expected)) {
        throw new SessionStoreError(BINDING_CHANGED_NOTICE)
      }
      // A rapid re-selection can reuse both the ID and the directory in the same millisecond.
      const updatedAt = Math.max(Date.now(), (current?.updatedAt ?? 0) + 1)
      if (updatedAt === current?.updatedAt) throw new SessionStoreError(BINDING_CHANGED_NOTICE)
      const entry = { ...current, sessionId, workDir, updatedAt }
      if (!isSessionEntry(entry)) throw new SessionStoreError('会话绑定信息无效。')
      data.set(key, entry)
      published = entry
      return true
    })
    return published
  }

  delete(chatId: string, expected?: SessionEntry | null): void {
    const key = this.key(chatId)
    this.update(data => {
      if (expected !== undefined && !sameSessionBinding(data.get(key), expected)) {
        throw new SessionStoreError(BINDING_CHANGED_NOTICE)
      }
      return data.delete(key)
    })
  }

  deleteBySessionId(sessionId: string, options?: { strict: boolean }): string[] {
    const removed: string[] = []
    const prefix = this.prefix()
    try {
      this.update(data => {
        for (const [key, entry] of data) {
          if (!key.startsWith(prefix) || entry.sessionId !== sessionId) continue
          data.delete(key)
          removed.push(chatIdFromKey(key))
        }
        return removed.length > 0
      })
    } catch (error) {
      // The API reports a cleanup failure separately from a committed deletion.
      // Best-effort callers still get only successfully published removals.
      if (options?.strict || !(error instanceof SessionStoreError)) throw error
      console.warn('[SessionStore] Could not clean up IM bindings:', error.message)
      return []
    }
    return removed
  }

  listAll(): Array<{ chatId: string } & SessionEntry> {
    const prefix = this.prefix()
    const { data } = this.load()
    return [...data].filter(([key]) => key.startsWith(prefix))
      .map(([key, entry]) => ({ ...entry, chatId: chatIdFromKey(key) }))
  }

  private load(): { data: StoreData; raw?: Buffer } {
    try {
      const raw = fs.readFileSync(this.filePath)
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
      return { data: validateStoredSessionMap(parseStoredJson(text)), raw }
    } catch (error) {
      // A dangling symlink also raises ENOENT. Never replace an existing entry.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && isMissingFile(this.filePath)) return { data: new Map() }
      throw new SessionStoreError('无法读取会话绑定，请检查存储后重试。', { cause: error })
    }
  }

  private update(change: (data: StoreData) => boolean): void {
    let writer: ReturnType<typeof acquireWriter> | undefined
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 })
      writer = acquireWriter(this.filePath)
      const before = fileVersion(this.filePath)
      const { data, raw } = this.load()
      if (change(data)) this.save(stringifyJsonUpdate(Object.fromEntries(data), raw), before, writer.isHeld)
    } catch (error) {
      if (error instanceof SessionStoreError) throw error
      throw new SessionStoreError('无法保存会话绑定，请检查存储后重试。', { cause: error })
    } finally {
      writer?.release()
    }
  }

  private save(contents: string, before: fs.BigIntStats | undefined, isHeld: () => boolean): void {
    const tmp = `${this.filePath}.tmp.${randomUUID()}`
    const fd = fs.openSync(tmp, 'wx', 0o600)
    try {
      try {
        fs.writeFileSync(fd, contents + '\n')
      } finally {
        fs.closeSync(fd)
      }
      // Older adapters publish by rename without taking the shared lock.
      if (!unchanged(this.filePath, before) || !isHeld()) throw new SessionStoreError(BINDING_CHANGED_NOTICE)
      fs.renameSync(tmp, this.filePath)
    } catch (error) {
      fs.rmSync(tmp, { force: true })
      throw error
    }
  }
}
