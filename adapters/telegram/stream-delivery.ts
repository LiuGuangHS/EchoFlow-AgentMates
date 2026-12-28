import { setTimeout as delay } from 'node:timers/promises'
import { MessageBuffer } from '../common/message-buffer.js'
import { withDeadline } from '../common/transport.js'
import { splitMessage } from '../common/format.js'
import {
  buildTelegramThinkingUpdate,
  formatTelegramOutboundText,
  formatTelegramStreamingText,
  splitTelegramStreamingChunk,
} from './format.js'

const TELEGRAM_TEXT_LIMIT = 4000
const TELEGRAM_STREAMING_TEXT_LIMIT = TELEGRAM_TEXT_LIMIT - 2
const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_NETWORK_RETRY_MS = 250

export type TelegramDeliveryApi = {
  sendMessage: (chatId: number, text: string, options?: undefined, signal?: AbortSignal) => Promise<{ message_id: number }>
  editMessageText: (chatId: number, messageId: number, text: string, options?: undefined, signal?: AbortSignal) => Promise<unknown>
}

export type TelegramStreamEvent =
  | { type: 'content_start'; blockType: string }
  | { type: 'content_delta'; text?: string }
  | { type: 'message_complete' }

type FinalDeliveryPlan = {
  chunks: string[]
  mode: 'edit' | 'send'
  nextChunkIndex: number
}

type DeliveryState = {
  controller: AbortController
  buffer: MessageBuffer
  opening?: Promise<{ message_id: number }>
  thinkingText?: string
  fullText: string
  immutableOffset: number
  placeholderMessageId?: number
  placeholderDeliveredText: string
  finalPlan?: FinalDeliveryPlan
  completing?: boolean
}

export type TelegramStreamDeliveryOptions = {
  timeoutMs?: number
  bufferIntervalMs?: number
  bufferCharThreshold?: number
  maxAttempts?: number
  sleep?: (ms: number) => Promise<void>
  discardPlaceholder?: (chatId: number, messageId: number) => void
  warn?: (message: string) => void
}

export type TelegramDeliveryStateSnapshot = {
  desiredText: string
  immutableOffset: number
  placeholderDeliveredText: string
  finalChunksDelivered: number
}

export class TelegramStreamDelivery {
  private readonly states = new Map<string, DeliveryState>()
  private readonly maxAttempts: number
  private readonly warn: (message: string) => void

  constructor(
    private readonly api: TelegramDeliveryApi,
    private readonly options: TelegramStreamDeliveryOptions = {},
  ) {
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
    this.warn = options.warn ?? ((message) => console.warn(message))
  }

  private async request<T>(chatId: string, state: DeliveryState, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const { signal } = state.controller
    try {
      const result = await withDeadline('Telegram stream', operation, {
        timeoutMs: this.options.timeoutMs ?? 15_000, signal,
      })
      signal.throwIfAborted()
      return result
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') this.release(chatId, state)
      throw error
    }
  }

  private send(chatId: string, state: DeliveryState, text: string) {
    return this.request(chatId, state, signal => this.api.sendMessage(Number(chatId), text, undefined, signal))
  }

  private edit(chatId: string, state: DeliveryState, messageId: number, text: string) {
    return this.request(chatId, state, signal => this.api.editMessageText(Number(chatId), messageId, text, undefined, signal))
  }

  async handleEvent(chatId: string, event: TelegramStreamEvent): Promise<void> {
    switch (event.type) {
      case 'content_start':
        if (event.blockType === 'text') await this.ensurePlaceholder(chatId, '▍')
        break
      case 'content_delta':
        if (event.text) await this.append(chatId, event.text)
        break
      case 'message_complete':
        await this.complete(chatId)
        break
    }
  }

  hasState(chatId: string): boolean {
    return this.states.has(chatId)
  }

  isCompleting(chatId: string): boolean {
    return this.states.get(chatId)?.completing === true
  }

  getPlaceholderMessageId(chatId: string): number | undefined {
    return this.states.get(chatId)?.placeholderMessageId
  }

  getDeliveryState(chatId: string): TelegramDeliveryStateSnapshot | undefined {
    const state = this.states.get(chatId)
    if (!state) return undefined
    return {
      desiredText: state.fullText,
      immutableOffset: state.immutableOffset,
      placeholderDeliveredText: state.placeholderDeliveredText,
      finalChunksDelivered: state.finalPlan?.nextChunkIndex ?? 0,
    }
  }

  private getOrCreateState(chatId: string): DeliveryState {
    const existing = this.states.get(chatId)
    if (existing) return existing
    const state: DeliveryState = {
      controller: new AbortController(),
      buffer: new MessageBuffer(
        (text, isComplete) => this.acceptBufferedText(chatId, state, text, isComplete),
        this.options.bufferIntervalMs,
        this.options.bufferCharThreshold,
      ),
      thinkingText: '',
      fullText: '',
      immutableOffset: 0,
      placeholderDeliveredText: '',
    }
    this.states.set(chatId, state)
    return state
  }

  async ensurePlaceholder(chatId: string, text: string): Promise<number> {
    const state = this.getOrCreateState(chatId)
    if (state.placeholderMessageId !== undefined) return state.placeholderMessageId
    state.opening ??= this.send(chatId, state, text)
    try {
      const sent = await state.opening
      state.controller.signal.throwIfAborted()
      state.placeholderMessageId = sent.message_id
      return sent.message_id
    } catch (error) {
      this.release(chatId, state)
      throw error
    } finally {
      state.opening = undefined
    }
  }

  async updateThinking(chatId: string, text: string): Promise<void> {
    const state = this.states.get(chatId)
    if (state?.placeholderMessageId === undefined || state.thinkingText === undefined) return
    const update = buildTelegramThinkingUpdate(state.thinkingText, text)
    state.thinkingText = update.fullText
    await this.edit(chatId, state, state.placeholderMessageId, update.messageText).catch(() => {})
  }

  async append(chatId: string, text: string): Promise<void> {
    const state = this.getOrCreateState(chatId)
    if (state.placeholderMessageId === undefined && !state.immutableOffset) await this.ensurePlaceholder(chatId, '▍')
    if (state.controller.signal.aborted) return
    state.thinkingText = undefined
    state.buffer.append(text)
  }

  async complete(chatId: string, options: { discardOnFailure?: boolean } = {}): Promise<void> {
    const state = this.states.get(chatId)
    if (!state) return
    state.completing = true
    try {
      await state.buffer.complete()
      if (!state.controller.signal.aborted && state.fullText.trim()) await this.deliverFinal(chatId, state)
    } catch (error) {
      state.completing = false
      if (options.discardOnFailure) this.release(chatId, state)
      throw error
    }
    this.release(chatId, state)
  }

  clear(chatId: string): void {
    const state = this.states.get(chatId)
    if (state) this.release(chatId, state)
  }

  private release(chatId: string, state: DeliveryState): void {
    if (this.states.get(chatId) !== state) return
    this.states.delete(chatId)
    state.buffer.reset()
    state.controller.abort()
    if (state.placeholderMessageId !== undefined && !state.fullText.trim()) {
      this.options.discardPlaceholder?.(Number(chatId), state.placeholderMessageId)
    }
  }

  destroy(): void {
    for (const chatId of this.states.keys()) this.clear(chatId)
  }

  private async acceptBufferedText(
    chatId: string,
    state: DeliveryState,
    text: string,
    isComplete: boolean,
  ): Promise<void> {
    if (this.states.get(chatId) !== state) return

    state.fullText += text
    if (isComplete) return

    try {
      await this.deliverStreaming(chatId, state)
    } catch (err) {
      if (state.controller.signal.aborted) return
      this.warn(`[Telegram] streaming update failed for ${chatId}; retaining buffered text: ${formatError(err)}`)
    }
  }

  private async deliverStreaming(chatId: string, state: DeliveryState): Promise<void> {
    while (!state.controller.signal.aborted) {
      const remaining = state.fullText.slice(state.immutableOffset)
      if (formatTelegramOutboundText(remaining).length <= TELEGRAM_STREAMING_TEXT_LIMIT) {
        const messageText = formatTelegramStreamingText(remaining)
        if (state.placeholderMessageId === undefined) {
          const sent = await this.send(chatId, state, messageText)
          state.placeholderMessageId = sent.message_id
        } else {
          await this.edit(chatId, state, state.placeholderMessageId, messageText)
        }
        state.placeholderDeliveredText = remaining
        return
      }

      const sealed = splitTelegramStreamingChunk(remaining, TELEGRAM_STREAMING_TEXT_LIMIT)
      const messageText = formatTelegramOutboundText(sealed.text)
      if (state.placeholderMessageId === undefined) {
        await this.send(chatId, state, messageText)
      } else {
        await this.edit(chatId, state, state.placeholderMessageId, messageText)
      }

      state.immutableOffset += sealed.consumedLength
      state.placeholderMessageId = undefined
      state.placeholderDeliveredText = ''
    }
  }

  private async deliverFinal(chatId: string, state: DeliveryState): Promise<void> {
    if (!state.finalPlan) {
      const remaining = state.fullText.slice(state.immutableOffset)
      const chunks = splitMessage(formatTelegramOutboundText(remaining), TELEGRAM_TEXT_LIMIT)
      state.finalPlan = {
        chunks,
        mode: state.placeholderMessageId === undefined ? 'send' : 'edit',
        nextChunkIndex: 0,
      }
    }
    const plan = state.finalPlan

    if (plan.mode === 'edit' && plan.nextChunkIndex === 0) {
      try {
        await this.withFinalRetry(state, () => this.edit(chatId, state, state.placeholderMessageId!, plan.chunks[0]!))
        state.placeholderDeliveredText = plan.chunks[0]!
        plan.nextChunkIndex = 1
      } catch (err) {
        if (this.states.get(chatId) !== state) throw err
        this.warn(`[Telegram] final edit failed for ${chatId}; falling back to sendMessage: ${formatError(err)}`)
        plan.mode = 'send'
      }
    }

    while (plan.nextChunkIndex < plan.chunks.length) {
      if (this.states.get(chatId) !== state) return
      const chunk = plan.chunks[plan.nextChunkIndex]!
      await this.withFinalRetry(state, () => this.send(chatId, state, chunk))
      plan.nextChunkIndex += 1
    }
  }

  private async withFinalRetry<T>(state: DeliveryState, operation: () => Promise<T>): Promise<T> {
    const { signal } = state.controller
    let attempt = 1
    while (true) {
      signal.throwIfAborted()
      try {
        return await operation()
      } catch (err) {
        const retryDelayMs = getRetryDelayMs(err, attempt)
        if (attempt >= this.maxAttempts || retryDelayMs === null) throw err
        if (this.options.sleep) await this.options.sleep(retryDelayMs)
        else await delay(retryDelayMs, undefined, { signal })
        attempt += 1
      }
    }
  }
}

function getRetryDelayMs(err: unknown, attempt: number): number | null {
  if (isRecord(err)) {
    const errorCode = numberField(err, 'error_code') ?? numberField(err, 'status') ?? numberField(err, 'statusCode')
    if (errorCode === 429) {
      const parameters = isRecord(err.parameters) ? err.parameters : undefined
      const retryAfterSeconds = parameters ? numberField(parameters, 'retry_after') : undefined
      return Math.max(0, retryAfterSeconds ?? 1) * 1000
    }
  }

  if (err instanceof TypeError) return DEFAULT_NETWORK_RETRY_MS * 2 ** (attempt - 1)

  const code = isRecord(err) && typeof err.code === 'string' ? err.code : ''
  if (/^(ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|UND_ERR_)/.test(code)) {
    return DEFAULT_NETWORK_RETRY_MS * 2 ** (attempt - 1)
  }

  const name = err instanceof Error ? err.name : ''
  const message = formatError(err)
  if (name === 'HttpError' || /fetch failed|network error|socket hang up/i.test(message)) {
    return DEFAULT_NETWORK_RETRY_MS * 2 ** (attempt - 1)
  }

  return null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function numberField(value: Record<string, unknown>, key: string): number | undefined {
  const field = value[key]
  return typeof field === 'number' ? field : undefined
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}
