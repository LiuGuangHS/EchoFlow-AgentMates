import { spyOn } from 'bun:test'
import * as Lark from '@larksuiteoapi/node-sdk'
import { testQueuedStops, user } from '../../common/__tests__/queued-stop-fixture.js'

const chatId = 'oc_fixture'
testQueuedStops({
  platform: 'feishu', chatId, stopAlias: '停止',
  accountId: 'feishu:fixture',
  env: { FEISHU_APP_ID: 'fixture', FEISHU_APP_SECRET: 'fixture-secret' },
  async start({ root, spies, lifecycle, notices }) {
    spies.push(spyOn(Lark.defaultHttpInstance, 'request').mockRejectedValue(Error('Unexpected SDK request')))
    const runtime: typeof import('../runtime.js') = await import(`../runtime.ts?stop=${encodeURIComponent(root)}`)
    lifecycle.registerShutdown(() => {
      runtime.bridge.destroy()
      runtime.dedup.destroy()
    })
    spies.push(spyOn(runtime.larkClient.im.message, 'create').mockImplementation(async request => {
      if (!request || request.data.receive_id !== chatId) throw Error('Unexpected Feishu recipient')
      notices.push(request.data.content)
      return { code: 0, data: { message_id: 'reply' } }
    }))
    return (text, id) => runtime.handleMessage({
      sender: { sender_id: { open_id: user } },
      message: {
        message_id: String(id), chat_id: chatId, chat_type: 'p2p',
        message_type: 'text', content: JSON.stringify({ text }),
      },
    })
  },
})
