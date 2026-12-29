import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { testQueuedStops } from '../../common/__tests__/queued-stop-fixture.js'
import type { WhatsAppSocket } from '../session.js'

const chatId = '101@s.whatsapp.net'
testQueuedStops({
  platform: 'whatsapp', chatId, userId: chatId,
  accountId: '123@s.whatsapp.net',
  env: {},
  async start({ root, lifecycle, notices }) {
    const auth = join(root, 'whatsapp-auth', 'default')
    await mkdir(auth, { recursive: true })
    await writeFile(join(auth, 'creds.json'), JSON.stringify({ registered: true, me: { id: '123:1@s.whatsapp.net' } }))
    const runtime: typeof import('../runtime.js') = await import(`../runtime.ts?stop=${encodeURIComponent(root)}`)
    lifecycle.registerShutdown(() => {
      runtime.bridge.destroy()
      runtime.dedup.destroy()
    })
    runtime.useWhatsAppSocket({
      user: { id: '123:1@s.whatsapp.net' },
      async sendMessage(_id: string, message: { text: string }) { notices.push(message.text) },
      async readMessages() {},
      async sendPresenceUpdate() {},
    } as unknown as WhatsAppSocket)
    return (text, id) => runtime.handleIncomingMessage({
      key: { id: String(id), remoteJid: chatId }, message: { conversation: text },
    })
  },
})
