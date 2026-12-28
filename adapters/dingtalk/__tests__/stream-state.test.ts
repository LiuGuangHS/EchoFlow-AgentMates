import { describe, expect, it, mock } from 'bun:test'
import { MessageBuffer } from '../../common/message-buffer.js'
import { finishAndResetDingTalkStreamingState, flushDingTalkAiCard, resetDingTalkStreamingState, type DingTalkStreamingState } from '../stream-state.js'
import type { DingTalkAiCardInstance } from '../ai-card.js'

describe('DingTalk streaming state', () => {
  for (const failure of ['create', 'finish', 'missing target'] as const) {
    for (const bufferedTail of [true, false]) {
      it(`sends final markdown once after ${failure} failure with ${bufferedTail ? 'buffered' : 'already flushed'} output`, async () => {
        const sent: string[] = []
        const card: DingTalkAiCardInstance = {
          cardInstanceId: 'test-card',
          accessToken: 'test-token',
          tokenExpireTime: 0,
          inputingStarted: false,
        }
        const state: DingTalkStreamingState = {
          aiCardBuffers: new Map(),
          streamingCards: new Map(),
          streamingCardText: new Map(),
        }
        const delivery = {
          getOrCreateCard: () => {
            if (failure === 'missing target') return null
            let pending = state.streamingCards.get('chat-1')
            if (!pending) {
              pending = Promise.resolve(failure === 'create' ? null : card)
              state.streamingCards.set('chat-1', pending)
            }
            return pending
          },
          sendText: async (text: string) => { sent.push(text) },
          aiCards: {
            stream: async () => {},
            finish: async () => { throw new Error('finish failed') },
          },
        }
        const flush = (text: string, complete: boolean) =>
          flushDingTalkAiCard(state, 'chat-1', text, complete, delivery)
        const buffer = new MessageBuffer(flush, 60_000, 1000)
        state.aiCardBuffers.set('chat-1', buffer)
        state.finalize = () => flush('', true)

        await flush('full ', false)
        if (bufferedTail) buffer.append('answer')
        else await flush('answer', false)

        await finishAndResetDingTalkStreamingState(state, 'chat-1')

        expect(sent).toEqual(['full answer'])
        expect(state.aiCardBuffers.size).toBe(0)
        expect(state.streamingCards.size).toBe(0)
        expect(state.streamingCardText.size).toBe(0)
      })
    }
  }

  it('drops the active AI card stream when permission interrupts output ordering', async () => {
    let resetCalled = false
    const buffer = new MessageBuffer(async () => {}, 100, 1000)
    const originalReset = buffer.reset.bind(buffer)
    buffer.reset = () => {
      resetCalled = true
      originalReset()
    }

    const state = {
      aiCardBuffers: new Map([['chat-1', buffer]]),
      streamingCards: new Map([['chat-1', Promise.resolve(null)]]),
      streamingCardText: new Map([['chat-1', 'pre-permission text']]),
    }

    resetDingTalkStreamingState(state, 'chat-1')

    expect(resetCalled).toBe(true)
    expect(state.aiCardBuffers.has('chat-1')).toBe(false)
    expect(state.streamingCards.has('chat-1')).toBe(false)
    expect(state.streamingCardText.has('chat-1')).toBe(false)
  })

  it('completes the existing stream before dropping it for a permission request', async () => {
    const flushed: Array<{ text: string; complete: boolean }> = []
    let finalized = false
    const buffer = new MessageBuffer(
      async (text, complete) => {
        flushed.push({ text, complete })
      },
      100,
      1000,
    )
    buffer.append('pre-permission text')

    const state = {
      aiCardBuffers: new Map([['chat-1', buffer]]),
      streamingCards: new Map([['chat-1', Promise.resolve(null)]]),
      streamingCardText: new Map([['chat-1', 'already streamed']]),
      finalize: async () => {
        finalized = true
      },
    }

    await finishAndResetDingTalkStreamingState(state, 'chat-1')

    expect(flushed).toEqual([{ text: 'pre-permission text', complete: true }])
    expect(finalized).toBe(true)
    expect(state.aiCardBuffers.has('chat-1')).toBe(false)
    expect(state.streamingCards.has('chat-1')).toBe(false)
    expect(state.streamingCardText.has('chat-1')).toBe(false)
  })

  it('finalizes an already-flushed card even when the message buffer is empty', async () => {
    let finalized = false
    const buffer = new MessageBuffer(async () => {}, 100, 1000)
    const state = {
      aiCardBuffers: new Map([['chat-1', buffer]]),
      streamingCards: new Map([['chat-1', Promise.resolve(null)]]),
      streamingCardText: new Map([['chat-1', 'already streamed']]),
      finalize: async () => {
        finalized = true
      },
    }

    await finishAndResetDingTalkStreamingState(state, 'chat-1')

    expect(finalized).toBe(true)
    expect(state.aiCardBuffers.has('chat-1')).toBe(false)
    expect(state.streamingCards.has('chat-1')).toBe(false)
    expect(state.streamingCardText.has('chat-1')).toBe(false)
  })
})

describe('DingTalk reply delivery', () => {
  function createChat() {
    const chatId = 'chat-1'
    const state: DingTalkStreamingState = {
      aiCardBuffers: new Map(),
      streamingCards: new Map(),
      streamingCardText: new Map(),
    }
    const stream = mock(async () => {})
    const finish = mock(async (_card: DingTalkAiCardInstance, _text: string) => {})
    const sendText = mock(async (_text: string) => {})
    const delivery = {
      getOrCreateCard: () => state.streamingCards.get(chatId) ?? null,
      aiCards: { stream, finish },
      sendText,
    }
    const update = (text: string, complete = false) => flushDingTalkAiCard(state, chatId, text, complete, delivery)
    state.finalize = () => update('', true)

    function start(cardId: string | null) {
      const card = cardId ? {
        cardInstanceId: cardId, accessToken: 'fixture', tokenExpireTime: 0, inputingStarted: false,
      } : null
      const buffer = new MessageBuffer(update, 1000, 1)
      state.aiCardBuffers.set(chatId, buffer)
      state.streamingCards.set(chatId, Promise.resolve(card))
      return buffer
    }
    return {
      start, update, stream, finish, sendText,
      cardFinishes: () => finish.mock.calls.map(([card, text]) => [card.cardInstanceId, text]),
      complete: () => finishAndResetDingTalkStreamingState(state, chatId),
      reset: () => resetDingTalkStreamingState(state, chatId),
    }
  }

  function pendingDelivery() {
    const started = Promise.withResolvers<void>()
    const ack = Promise.withResolvers<void>()
    return {
      started: started.promise,
      ack,
      send: () => {
        started.resolve()
        return ack.promise
      },
    }
  }

  for (const target of ['card', 'markdown'] as const) {
    it(`delivers the full ${target} reply once when two completion events race`, async () => {
      const chat = createChat()
      chat.start(target === 'card' ? 'first' : null)
      await chat.update('full ')
      await chat.update('answer')
      await Promise.all([chat.complete(), chat.complete()])
      expect(chat.cardFinishes()).toEqual(target === 'card' ? [['first', 'full answer']] : [])
      expect(chat.sendText.mock.calls).toEqual(target === 'markdown' ? [['full answer']] : [])
    })
  }

  it('propagates a rejected markdown delivery without replaying it on a later completion', async () => {
    const chat = createChat()
    chat.start(null)
    await chat.update('first')
    chat.sendText.mockRejectedValueOnce(new Error('webhook rejected'))
    await expect(chat.complete()).rejects.toThrow('webhook rejected')
    await chat.complete()

    chat.start(null)
    await chat.update('next')
    await chat.complete()
    expect(chat.sendText.mock.calls).toEqual([['first'], ['next']])
  })

  for (const outcome of ['success', 'failure'] as const) {
    it(`keeps the next reply intact after a late card finish (${outcome})`, async () => {
      const chat = createChat()
      const pending = pendingDelivery()
      chat.finish.mockImplementationOnce(pending.send)
      chat.start('first')
      await chat.update('old answer')
      const completing = chat.complete()
      await pending.started

      chat.start('next')
      await chat.update('new ')
      if (outcome === 'success') pending.ack.resolve()
      else pending.ack.reject(new Error('card finish rejected'))
      await completing
      await chat.update('answer')
      await chat.complete()

      expect(chat.cardFinishes()).toEqual([['first', 'old answer'], ['next', 'new answer']])
      expect(chat.sendText.mock.calls).toEqual(outcome === 'success' ? [] : [['old answer']])
    })
  }

  it('ignores a failed in-flight update and its pending completion after a stream reset', async () => {
    const chat = createChat()
    const pending = pendingDelivery()
    chat.stream.mockImplementationOnce(pending.send)
    chat.start('old').append('interrupted')
    await pending.started
    const completing = chat.complete()
    chat.reset()

    chat.start('next')
    await chat.update('new ')
    pending.ack.reject(new Error('stale card update'))
    await completing
    expect(chat.finish).not.toHaveBeenCalled()
    expect(chat.sendText).not.toHaveBeenCalled()
    await chat.update('answer')
    await chat.complete()
    expect(chat.cardFinishes()).toEqual([['next', 'new answer']])
    expect(chat.sendText).not.toHaveBeenCalled()
  })
})
