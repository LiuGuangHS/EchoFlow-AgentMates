import { testQueuedStops, user } from '../../common/__tests__/queued-stop-fixture.js'

const base = 'https://wechat.fixture.invalid'
testQueuedStops({
  platform: 'wechat', chatId: user, stopAlias: '停止',
  accountId: 'fixture-account',
  env: { WECHAT_ACCOUNT_ID: 'fixture-account', WECHAT_BOT_TOKEN: 'fixture-token', WECHAT_BASE_URL: base },
  fetch(url, init, notices) {
    if (url.href === base + '/ilink/bot/sendmessage') {
      notices.push(JSON.parse(String(init?.body)).msg.item_list[0].text_item.text)
      return Response.json({ ret: 0 })
    }
  },
  async start({ root, lifecycle }) {
    const runtime: typeof import('../runtime.js') = await import(`../runtime.ts?stop=${encodeURIComponent(root)}`)
    lifecycle.registerShutdown(() => {
      runtime.typingController.destroy()
      runtime.bridge.destroy()
      runtime.dedup.destroy()
    })
    return (text, id) => runtime.routeUserMessage({
      message_id: id, from_user_id: user, item_list: [{ type: 1, text_item: { text } }],
    })
  },
})
