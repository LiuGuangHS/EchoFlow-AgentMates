import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getEchoFlowInternalDir } from '../../src/utils/echoFlowConfigRoot.js'
import { resolveManagedStoragePath } from '../../src/utils/managedStoragePath.js'
import { splitMessage } from '../common/format.js'
import { createWechatClientId } from './protocol.js'

export type WechatPayload =
  | { kind: 'text'; text: string }
  | { kind: 'media'; source: string; image: boolean; digest?: string; mode?: 'send' | 'transcode' }

export type WechatDeliveryItem = {
  clientId: string
  state: 'prepared' | 'confirmed' | 'rejected' | 'unknown' | 'skipped'
  manualReview?: 'received' | 'missing'
  payload?: WechatPayload
  uploadFailure?: { stage: 'ticket' | 'upload'; timeout: boolean }
}

const transferStages = {
  preparing: '发送准备通知',
  transcode: '转码',
  ticket: '获取上传凭证',
  upload: '文件上传',
  receipt: '等待投递回执',
} as const

const transferReasons = {
  notice: '文件发送准备通知失败。',
  ticket: '获取上传凭证失败，请检查微信连接后重试。',
  upload: '文件上传失败，未收到有效上传回执。',
  rejected: '微信拒绝投递。',
  unknown: '投递回执未确认。',
  cancelled: '已取消本次文件处理。',
  timeout: '文件发送超时。',
  processing: '文件处理失败。',
} as const

export type WechatBatch = {
  inboxKey?: string
  transferStage?: keyof typeof transferStages
  transferReason?: keyof typeof transferReasons
  id: string
  sessionId: string | null
  requestId?: string
  requestInstanceId?: string
  closed?: boolean
  revision: number
  items: WechatDeliveryItem[]
}

type DeliveryFile = { version: 1; batches: WechatBatch[] }

export function textItems(text: string): WechatDeliveryItem[] {
  return splitMessage(text, 3500).filter(chunk => chunk.trim()).map(chunk => ({
    clientId: createWechatClientId(), state: 'prepared', payload: { kind: 'text', text: chunk },
  }))
}

export function createBatch(
  sessionId: string | null, items: WechatDeliveryItem[], requestId?: string, requestInstanceId?: string,
): WechatBatch {
  return { id: randomUUID(), sessionId, requestId, requestInstanceId, items, revision: 0 }
}

function validItem(item: WechatDeliveryItem): boolean {
  if (!item || typeof item.clientId !== 'string' || !item.clientId) return false
  if (item.manualReview !== undefined && (item.state !== 'unknown' ||
    (item.manualReview !== 'received' && item.manualReview !== 'missing'))) return false
  if (item.uploadFailure !== undefined && (!item.uploadFailure ||
    !['ticket', 'upload'].includes(item.uploadFailure.stage) || typeof item.uploadFailure.timeout !== 'boolean')) return false
  if (['confirmed', 'skipped', 'unknown'].includes(item.state)) return true
  if (item.state !== 'prepared' && item.state !== 'rejected') return false
  const payload = item.payload
  if (payload?.kind === 'text') return typeof payload.text === 'string'
  return payload?.kind === 'media' && typeof payload.source === 'string' && typeof payload.image === 'boolean' &&
    (payload.mode === undefined || (['send', 'transcode'].includes(payload.mode) && typeof payload.digest === 'string'))
}

function needsReview(item: WechatDeliveryItem): boolean {
  return item.state === 'unknown' && !item.manualReview
}

function isPendingReplyFile({ state, payload }: WechatDeliveryItem): boolean {
  return state === 'prepared' && payload?.kind === 'media' && !payload.mode && !!payload.digest
}

export function needsFileConfirmation({ state, payload }: WechatDeliveryItem): boolean {
  return (state === 'prepared' || state === 'rejected') && payload?.kind === 'media' &&
    !payload.mode && !payload.digest && !/^data:/i.test(payload.source)
}

function retryableItems(batch: WechatBatch): number[] {
  if (batch.requestId && batch.items.some(item => item.state === 'unknown')) return []
  return batch.items.flatMap((item, index) =>
    (item.state === 'rejected' || item.state === 'prepared') && !needsFileConfirmation(item) ? [index + 1] : [])
}

function pendingItems(batch: WechatBatch): number[] {
  return batch.items.flatMap((item, index) => needsReview(item) ? [index + 1] : [])
}

/** A message has an unknown result from the instant it may have left the process. */
export class WechatDeliveryJournal {
  constructor(private readonly accountId: string) {}

  private file(chatId: string): string {
    const key = createHash('sha256').update(JSON.stringify([this.accountId, chatId])).digest('hex')
    return resolveManagedStoragePath(join(getEchoFlowInternalDir(), 'wechat-delivery', key + '.json'), 'WeChat delivery')
  }

  private readRaw(chatId: string): DeliveryFile {
    try {
      const data = JSON.parse(readFileSync(this.file(chatId), 'utf8')) as DeliveryFile
      if (data.version !== 1 || !Array.isArray(data.batches) || !data.batches.every(batch =>
        typeof batch.id === 'string' && (batch.sessionId === null || typeof batch.sessionId === 'string') &&
        (batch.inboxKey === undefined || typeof batch.inboxKey === 'string') &&
        (batch.requestInstanceId === undefined || (typeof batch.requestInstanceId === 'string' && !!batch.requestInstanceId)) &&
        (batch.transferStage === undefined || Object.hasOwn(transferStages, batch.transferStage)) &&
        Number.isSafeInteger(batch.revision) && Array.isArray(batch.items) && batch.items.every(validItem),
      )) throw Error('Invalid delivery data')
      return data
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, batches: [] }
      throw Error('微信投递记录无法读取，已保留原件。')
    }
  }

  private read(chatId: string): DeliveryFile {
    const data = this.readRaw(chatId)
    for (const batch of data.batches) {
      const item = batch.items[0]
      if (!batch.transferStage && batch.items.length === 1 && item?.state === 'rejected' &&
        item.payload?.kind === 'media' && item.payload.mode &&
        (batch.transferReason === 'ticket' || batch.transferReason === 'upload' || batch.transferReason === 'timeout')) {
        item.state = 'prepared'
      }
    }
    return data
  }

  list(chatId: string, sessionId: string | null): WechatBatch[] {
    return this.read(chatId).batches.filter(batch => batch.sessionId === sessionId && !batch.closed)
  }

  reconcileApprovals(chatId: string, sessionId: string | null, pending: ReadonlySet<string>): void {
    const data = this.readRaw(chatId)
    const retained = data.batches.filter(batch =>
      batch.sessionId !== sessionId || typeof batch.requestId !== 'string' || !batch.requestId || pending.has(batch.requestId))
    if (retained.length !== data.batches.length) this.write(chatId, { ...data, batches: retained })
  }

  save(chatId: string, batch: WechatBatch, action: 'delivery' | 'review' = 'delivery'): void {
    const data = this.read(chatId)
    const position = data.batches.findIndex(item => item.id === batch.id)
    const previous = data.batches[position]
    if ((previous?.revision ?? 0) !== batch.revision) throw Error('微信投递状态已更新，请先用 /delivery 查询。')
    const next = { ...batch, revision: batch.revision + 1 }
    if (action === 'review' && previous) {
      data.batches[position] = next
    } else {
      const others = data.batches.filter(item => item.id !== batch.id && !item.closed)
      data.batches = [next, ...others.filter((item, index) =>
        index < 19 || item.requestId || item.items.some(entry => needsReview(entry) || isPendingReplyFile(entry)) ||
        (item.transferStage && !item.transferReason && item.items[0]?.state === 'prepared'))]
    }
    this.write(chatId, data)
    batch.revision = next.revision
  }

  private write(chatId: string, data: DeliveryFile): void {
    const file = this.file(chatId)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const temporary = file + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true })
      renameSync(temporary, file)
    } finally {
      rmSync(temporary, { force: true })
    }
  }

  close(chatId: string, batch: WechatBatch): void {
    batch.closed = true
    batch.items = []
    this.save(chatId, batch)
  }
}

const PENDING_PAGE_SIZE = 10

function pendingSummary(label: string, items: number[]): string {
  if (!items.length) return ''
  return items.length <= 10 ? `${label}第 ${items.join('、')} 项` : `${label} ${items.length} 项`
}

export function describePending(batches: WechatBatch[], page = 1): string {
  const lines: string[] = []
  const start = (page - 1) * PENDING_PAGE_SIZE
  let total = 0
  for (const batch of batches) {
    const pending = pendingItems(batch)
    const retryable = retryableItems(batch)
    const unverified = batch.items.flatMap((item, index) => needsFileConfirmation(item) ? [index + 1] : [])
    if (!pending.length && !retryable.length && !unverified.length) continue
    total++
    if (total <= start || total > start + PENDING_PAGE_SIZE) continue
    lines.push([
      `/delivery ${batch.id}`,
      pendingSummary('待核对', pending),
      pendingSummary('需重新确认', unverified),
      pendingSummary('可补发', retryable),
    ].filter(Boolean).join('  '))
  }
  const pages = Math.ceil(total / PENDING_PAGE_SIZE)
  if (!total && page === 1) return '当前会话暂无待核对或可补发的投递。'
  if (!Number.isSafeInteger(page) || page < 1 || page > pages) {
    return '页码无效，请发送 /delivery pending 查看第一页。'
  }
  const reply = [
    `第 ${page}/${pages} 页，发送对应的 /delivery 命令查看详情。`,
    ...lines,
    page > 1 ? `上一页：/delivery pending ${page - 1}` : '',
    page < pages ? `下一页：/delivery pending ${page + 1}` : '',
  ].filter(Boolean).join('\n')
  return reply.length <= 3500 ? reply : '投递批次号过长，无法显示本页。'
}

export function describeDelivery(batch: WechatBatch, inProgress = false): string {
  const count = (state: WechatDeliveryItem['state']) => batch.items.filter(item => item.state === state).length
  const title = `微信投递批次 ${batch.id}`
  const receipts = `平台回执：已确认 ${count('confirmed')}，明确拒绝 ${count('rejected')}，未知 ${count('unknown')}，未发送 ${count('prepared')}，跳过 ${count('skipped')}`
  if (inProgress) return `${title}\n正在发送，结束后可用 /delivery ${batch.id} 查询结果。\n${receipts}`
  const retryable = retryableItems(batch)
  const pending = pendingItems(batch)
  const stage = batch.transferStage ? transferStages[batch.transferStage] : undefined
  const reason = batch.transferReason && Object.hasOwn(transferReasons, batch.transferReason)
    ? transferReasons[batch.transferReason] : undefined
  return [
    title,
    stage ? `阶段：${stage}。` : '',
    reason ?? (stage ? '文件发送已中断。' : ''),
    ...batch.items.map((item, index) => {
      if (needsFileConfirmation(item)) return `第 ${index + 1} 项缺少原文件摘要，请重新确认文件后用 /send <项目文件路径> 发送。`
      const { uploadFailure } = item
      if (!uploadFailure) return ''
      const { stage, timeout } = uploadFailure
      return `第 ${index + 1} 项：` + (timeout ? transferStages[stage] + '超时。' : transferReasons[stage])
    }),
    receipts,
    count('skipped') ? '部分附件不可用，请检查当前项目目录、格式和大小。' : '',
    retryable.length ? `可补发第 ${retryable.join('、')} 项。发送 /retry ${batch.id}，可在末尾加单项编号。` : '',
    pending.length ? '缺少有效回执，请在微信聊天记录中核对。未知项已锁定。' : '',
    !pending.length && count('unknown') ? '未知项已锁定。' : '',
    ...batch.items.map(({ manualReview }, index) => manualReview
      ? `人工核对：第 ${index + 1} 项${manualReview === 'received' ? '已收到' : '未收到'}。` : ''),
    pending.length ? `待核对第 ${pending.join('、')} 项。发送 /delivery mark ${batch.id} <编号> received（已收到）或 missing（未收到）。` : '',
  ].filter(Boolean).join('\n')
}
