import { spyOn } from 'bun:test'
import { QQBot, type QQBotEventMap } from '@tencent-connect/qqbot-nodejs'
import { WSClient } from '@wecom/aibot-node-sdk'
import { SlackSocketMode, type SocketModeOptions } from '../../slack/socket-mode.js'
import { testQueuedStops, user } from './queued-stop-fixture.js'

testQueuedStops({
  platform: 'qq', chatId: user,
  accountId: 'fixture',
  env: { QQ_APP_ID: 'fixture', QQ_APP_SECRET: 'fixture-secret' },
  async start({ root, spies, notices }) {
    const on = spyOn(QQBot.prototype, 'on')
    spies.push(on,
      spyOn(QQBot.prototype, 'start').mockResolvedValue(undefined),
      spyOn(QQBot.prototype, 'stop').mockImplementation(() => {}),
      spyOn(QQBot.prototype, 'sendTyping').mockResolvedValue({}),
      spyOn(QQBot.prototype, 'sendText').mockImplementation(async (_target, text) => {
        notices.push(text)
        return { id: 'reply', timestamp: 0 }
      }),
    )
    await import(`../../qq/runtime.ts?stop=${encodeURIComponent(root)}`)
    const message = on.mock.calls.find(([event]) => event === 'message')![1] as QQBotEventMap['message']
    return (text, id) => message({} as Parameters<typeof message>[0], {
      kind: 'c2c', senderId: user, content: text, messageId: String(id),
    } as Parameters<typeof message>[1])
  },
})

testQueuedStops({
  platform: 'wecom', chatId: user,
  accountId: 'fixture',
  env: { WECOM_BOT_ID: 'fixture', WECOM_BOT_SECRET: 'fixture-secret' },
  async start({ root, spies, notices }) {
    let client!: WSClient
    spies.push(
      spyOn(WSClient.prototype, 'connect').mockImplementation(function (this: WSClient) {
        client = this
        return this
      }),
      spyOn(WSClient.prototype, 'disconnect').mockImplementation(() => {}),
      spyOn(WSClient.prototype, 'sendMessage').mockImplementation(async (_chat, message) => {
        if (!('markdown' in message)) throw Error('Unexpected WeCom notice')
        notices.push(message.markdown.content)
        return { headers: { req_id: 'reply' } }
      }),
    )
    await import(`../../wecom/runtime.ts?stop=${encodeURIComponent(root)}`)
    return (text, id) => client.emit('message', {
      headers: { req_id: String(id) },
      body: {
        aibotid: 'fixture', chattype: 'single', from: { userid: user }, msgid: String(id),
        msgtype: 'text', create_time: id, text: { content: text },
      },
    })
  },
})

testQueuedStops({
  platform: 'slack', chatId: 'fixture-dm',
  accountId: 'team:bot',
  env: { SLACK_BOT_TOKEN: 'xoxb-fixture', SLACK_APP_TOKEN: 'xapp-fixture' },
  fetch(url, init, notices) {
    if (url.pathname === '/api/auth.test') return Response.json({ ok: true, user_id: 'bot', team_id: 'team' })
    if (url.pathname === '/api/users.info') return Response.json({ ok: true, user: { real_name: 'Fixture' } })
    if (url.pathname === '/api/chat.postMessage') {
      notices.push(JSON.parse(String(init?.body)).text)
      return Response.json({ ok: true, ts: '3.0' })
    }
  },
  async start({ root, spies }) {
    const ready = Promise.withResolvers<SocketModeOptions['onEnvelope']>()
    spies.push(spyOn(SlackSocketMode.prototype, 'start').mockImplementation(async function (this: SlackSocketMode) {
      ready.resolve((this as unknown as { options: SocketModeOptions }).options.onEnvelope)
    }))
    await import(`../../slack/runtime.ts?stop=${encodeURIComponent(root)}`)
    const onEnvelope = await ready.promise
    return (text, id) => onEnvelope({
      type: 'events_api', envelope_id: String(id),
      payload: { event: { type: 'message', channel_type: 'im', channel: 'fixture-dm', user, text, ts: id + '.0' } },
    })
  },
})
