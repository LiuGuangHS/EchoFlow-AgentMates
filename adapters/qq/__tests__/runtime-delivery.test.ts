import { expect, spyOn } from 'bun:test'
import { QQBot, type QQBotEventMap } from '@tencent-connect/qqbot-nodejs'
import { ApiError } from '@tencent-connect/qqbot-nodejs/protocol'
import { AdapterHttpClient } from '../../common/http-client.js'
import { testQueuedPermission, user } from '../../common/__tests__/queued-stop-fixture.js'

const adapter = {
  platform: 'qq',
  accountId: 'fixture-qq',
  chatId: user,
  env: { QQ_APP_ID: 'fixture-qq', QQ_APP_SECRET: 'fixture-secret' },
  async start({ root, spies, notices }) {
    const on = spyOn(QQBot.prototype, 'on')
    const openStream = QQBot.prototype.openStream
    spies.push(
      on,
      spyOn(AdapterHttpClient.prototype, 'acquirePowerActivityLease').mockResolvedValue(false),
      spyOn(QQBot.prototype, 'start').mockResolvedValue(undefined),
      spyOn(QQBot.prototype, 'stop').mockImplementation(() => {}),
      spyOn(QQBot.prototype, 'sendTyping').mockResolvedValue({}),
      spyOn(QQBot.prototype, 'sendText').mockImplementation(async (target, text) => {
        notices.push(target.msgId + ':' + text)
        return { id: 'reply', timestamp: 0 }
      }),
      spyOn(QQBot.prototype, 'openStream').mockImplementation(function (this: QQBot, options) {
        const session = openStream.call(this, options)
        spies.push(spyOn(session, 'update').mockImplementation(async () => {
          if (options.target.msgId === 'rejected') throw new ApiError('fixture rejected', 400, '/stream_messages')
          throw Error('lost receipt')
        }))
        spies.push(spyOn(session, 'complete').mockResolvedValue(undefined))
        return session
      }),
    )
    await import(`../runtime.ts?delivery=${encodeURIComponent(root)}`)
    const inbound = on.mock.calls.find(([event]) => event === 'message')![1] as QQBotEventMap['message']
    return (text, id) => inbound({} as Parameters<typeof inbound>[0], {
      kind: 'c2c', senderId: user, content: text, messageId: String(id),
      attachments: id === 2 ? [{ content_type: 'image/png', url: '' }] : [],
    } as Parameters<typeof inbound>[1])
  },
} satisfies Parameters<typeof testQueuedPermission>[0]

testQueuedPermission(adapter, 'keeps a missing-file caption out of command routing', async ({ send, frames }) => {
  await send('/clear', 2)
  await send('/clear', 3)
  expect(frames).toEqual([
    expect.objectContaining({ type: 'user_message', content: '(附件说明)\n/clear' }),
    expect.objectContaining({ type: 'user_message', content: '/clear' }),
  ])
})

testQueuedPermission(adapter, 'resends only rejected or unsubmitted text to the original message', async ({ receive, notices }) => {
  const prefix = 'a'.repeat(200)
  for (const id of ['uncertain', 'rejected']) {
    await receive({ type: 'input_committed', messageUuid: id, replyAnchor: id })
    await receive({ type: 'input_turn_start', messageUuids: [id] })
    await receive({ type: 'content_delta', text: prefix })
    await receive({ type: 'content_delta', text: 'tail' })
    await receive({ type: 'message_complete' })
  }
  expect(notices).toEqual([expect.stringMatching(/^uncertain:.*未确认.*\n\ntail$/), 'rejected:' + prefix + 'tail'])
  expect(notices[0]).not.toContain(prefix)
})
