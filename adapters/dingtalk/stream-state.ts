import type { MessageBuffer } from '../common/message-buffer.js'
import {
  DingTalkCardDeliveryUnknown,
  type DingTalkAiCardInstance,
  type DingTalkAiCardService,
  type DingTalkCardDelivery,
} from './ai-card.js'

export type DingTalkStreamingState = {
  aiCardBuffers: Map<string, MessageBuffer>
  streamingCards: Map<string, Promise<DingTalkAiCardInstance | null>>
  streamingCardText: Map<string, string>
  finalize?: () => Promise<void>
}

type DingTalkStreamingDelivery = {
  getOrCreateCard: () => Promise<DingTalkAiCardInstance | null> | null
  sendText: (text: string) => Promise<void>
  aiCards: Pick<DingTalkAiCardService, 'stream' | 'finish'>
  transport?: DingTalkCardDelivery
}

export async function flushDingTalkAiCard(
  state: DingTalkStreamingState,
  chatId: string,
  newText: string,
  isComplete: boolean,
  delivery: DingTalkStreamingDelivery,
): Promise<void> {
  const fullText = (state.streamingCardText.get(chatId) ?? '') + newText
  state.streamingCardText.set(chatId, fullText)
  if (!fullText.trim()) return

  const cardPromise = delivery.getOrCreateCard()
  if (isComplete) resetDingTalkStreamingState(state, chatId)
  const card = cardPromise ? await cardPromise : null
  if (delivery.transport?.signal?.aborted) return
  if (card) {
    try {
      if (isComplete) await delivery.aiCards.finish(card, fullText, delivery.transport)
      else await delivery.aiCards.stream(card, `${fullText} ▍`, false, delivery.transport)
      return
    } catch (err) {
      if (err instanceof DingTalkCardDeliveryUnknown) {
        console.warn('[DingTalk][AICard] Final delivery unconfirmed, check /status:', card.cardInstanceId)
        return
      }
      if (delivery.transport?.signal?.aborted) return
      console.warn('[DingTalk][AICard] stream failed:', err instanceof Error ? err.message : err)
      if (state.streamingCards.get(chatId) === cardPromise) state.streamingCards.delete(chatId)
    }
  }
  if (isComplete) await delivery.sendText(fullText)
}

export function resetDingTalkStreamingState(
  state: DingTalkStreamingState,
  chatId: string,
): void {
  state.aiCardBuffers.get(chatId)?.reset()
  state.aiCardBuffers.delete(chatId)
  state.streamingCards.delete(chatId)
  state.streamingCardText.delete(chatId)
}

export async function finishAndResetDingTalkStreamingState(
  state: DingTalkStreamingState,
  chatId: string,
): Promise<void> {
  const buffer = state.aiCardBuffers.get(chatId)
  await buffer?.complete()
  if (state.aiCardBuffers.get(chatId) !== buffer) return
  if (state.finalize && (state.streamingCards.has(chatId) || state.streamingCardText.has(chatId))) {
    await state.finalize()
  }
  if (state.aiCardBuffers.get(chatId) === buffer) resetDingTalkStreamingState(state, chatId)
}
