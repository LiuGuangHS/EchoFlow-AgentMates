import { spyOn } from 'bun:test'
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'
import { testQueuedStops, user } from '../../common/__tests__/queued-stop-fixture.js'

const webhook = 'https://webhook.fixture.invalid/send'
testQueuedStops({
  platform: 'dingtalk', chatId: 'dingtalk:dm:' + user, stopAlias: '停止',
  accountId: 'fixture',
  env: { DINGTALK_CLIENT_ID: 'fixture', DINGTALK_CLIENT_SECRET: 'fixture-secret' },
  fetch(url, init, notices) {
    if (url.pathname === '/v1.0/oauth2/accessToken') return Response.json({ accessToken: 'fixture', expireIn: 7200 })
    if (url.href === webhook) {
      notices.push(JSON.parse(String(init?.body)).markdown.text)
      return Response.json({ errcode: 0 })
    }
  },
  async start({ root, spies }) {
    let robot!: Parameters<DWClient['registerCallbackListener']>[1]
    spies.push(
      spyOn(DWClient.prototype, 'connect').mockResolvedValue(undefined),
      spyOn(DWClient.prototype, 'disconnect').mockImplementation(() => {}),
      spyOn(DWClient.prototype, 'socketCallBackResponse').mockImplementation(() => {}),
      spyOn(DWClient.prototype, 'registerCallbackListener').mockImplementation(function (this: DWClient, topic, cb) {
        if (topic === TOPIC_ROBOT) robot = cb
        return this
      }),
    )
    const runtime: typeof import('../runtime.js') = await import(`../runtime.ts?stop=${encodeURIComponent(root)}`)
    runtime.startDingTalkAdapter()
    return (text, id) => robot({
      headers: { messageId: String(id) },
      data: JSON.stringify({
        conversationType: '1', msgId: String(id), senderStaffId: user, sessionWebhook: webhook, text: { content: text },
      }),
    } as Parameters<typeof robot>[0])
  },
})
