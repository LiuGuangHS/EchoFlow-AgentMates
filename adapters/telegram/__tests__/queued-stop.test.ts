import { testQueuedStops } from '../../common/__tests__/queued-stop-fixture.js'

testQueuedStops({
  platform: 'telegram', chatId: '71', userId: 7, stopAlias: '/stop@fixture_bot',
  accountId: '12345',
  env: { TELEGRAM_BOT_TOKEN: '12345:fixture-token' },
  async start({ root, lifecycle, notices }) {
    const runtime: typeof import('../runtime.js') = await import(`../runtime.ts?stop=${encodeURIComponent(root)}`)
    lifecycle.registerShutdown(runtime.stopTelegramAdapter)
    const bot = runtime.bot
    bot.api.config.use(async (_previous, method, payload): Promise<{ ok: true; result: any }> => {
      if (method === 'getMe') return { ok: true, result: { id: 12345, is_bot: true, first_name: 'Fixture', username: 'fixture_bot' } }
      if (method !== 'sendMessage' || !('text' in payload) || !payload.text) throw Error('Unexpected Telegram method')
      notices.push(payload.text)
      return { ok: true, result: { message_id: 42 } }
    })
    await bot.init()
    return (text, id) => bot.handleUpdate({
      update_id: id,
      message: {
        message_id: id, date: 1, from: { id: 7, is_bot: false, first_name: 'Fixture' },
        chat: { type: 'private', id: 71, first_name: 'Fixture' }, text,
        entities: [{ type: 'bot_command', offset: 0, length: text.length }],
      },
    })
  },
})
