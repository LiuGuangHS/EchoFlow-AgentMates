import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getEchoFlowInternalDir } from '../../src/utils/echoFlowConfigRoot.js'
import { resolveManagedStoragePath } from '../../src/utils/managedStoragePath.js'
import type { WechatMessage } from './protocol.js'

type Receipt = {
  key: string
  chat: string
  binding: string
  started: boolean
}
type Checkpoint = { version: 1; cursor: string; pending: Receipt[]; completed: string[] }

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function incomingKey(message: WechatMessage): string {
  const { from_user_id, message_id, client_id, seq, create_time_ms, item_list } = message
  const stableId = message_id && Number.isSafeInteger(message_id) ? message_id : client_id
  return digest([from_user_id, stableId || [seq, create_time_ms, item_list]])
}

export class WechatInbox {
  private readonly file: string
  private data: Checkpoint

  constructor(account: string) {
    this.file = resolveManagedStoragePath(join(getEchoFlowInternalDir(), 'wechat-inbox', digest(account) + '.json'), 'WeChat inbox')
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8')) as Checkpoint
      if (data.version !== 1 || typeof data.cursor !== 'string' ||
        !Array.isArray(data.completed) || !data.completed.every(key => typeof key === 'string') ||
        !Array.isArray(data.pending) || !data.pending.every(row =>
          typeof row.key === 'string' && typeof row.chat === 'string' && row.chat &&
          typeof row.binding === 'string' && typeof row.started === 'boolean'
        )) throw Error()
      this.data = data
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('微信收件进度无法读取，已停止处理并保留原件。')
      this.data = { version: 1, cursor: '', pending: [], completed: [] }
    }
  }

  get cursor(): string {
    return this.data.cursor
  }

  private update(change: Partial<Checkpoint>): void {
    const next = { ...this.data, ...change }
    mkdirSync(dirname(this.file), { mode: 0o700, recursive: true })
    const temp = this.file + '.' + randomUUID()
    try {
      writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx', flush: true })
      renameSync(temp, this.file)
      this.data = next
    } finally {
      rmSync(temp, { force: true })
    }
  }

  prepare(messages: WechatMessage[], binding: (chat: string) => unknown) {
    const fresh = new Map<string, WechatMessage>()
    const completed = new Set(this.data.completed)
    const pending = new Map(this.data.pending.map(row => [row.key, row]))
    const previous = pending.size
    for (const [index, message] of messages.entries()) {
      const chat = message.from_user_id
      if (!chat) continue
      const key = message.message_id || message.client_id || message.seq != null || message.create_time_ms != null
        ? incomingKey(message)
        : digest([incomingKey(message), this.cursor, index])
      if (completed.has(key) || fresh.has(key)) continue
      fresh.set(key, message)
      if (!pending.has(key)) pending.set(key, { key, chat, binding: digest(binding(chat)), started: false })
    }
    if (previous !== pending.size) this.update({ pending: [...pending.values()] })
    return [...pending.values()].map(row => ({
      ...row,
      message: !row.started && row.binding === digest(binding(row.chat)) ? fresh.get(row.key) : undefined,
    }))
  }

  begin(key: string, binding: unknown): void {
    const pending = this.data.pending.map(row => row.key === key ? { ...row, started: true, binding: digest(binding) } : row)
    this.update({ pending })
  }

  finish(key: string): void {
    this.update({
      pending: this.data.pending.filter(row => row.key !== key),
      completed: [...this.data.completed, key].slice(-5000),
    })
  }

  advance(cursor?: string, processing?: ReadonlySet<string>): void {
    if (this.data.pending.some(row => !row.started || !processing?.has(row.key))) {
      throw Error('微信消息尚未处理完成，将从上次进度恢复。')
    }
    if (cursor && cursor !== this.cursor) this.update({ cursor })
  }
}
