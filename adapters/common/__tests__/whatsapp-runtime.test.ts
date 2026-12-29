import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'

test('WhatsApp answers help once per direct chat and guides new senders through pairing', async () => {
  const home = await mkdtemp(join(tmpdir(), 'whatsapp-runtime-'))
  try {
    const env = createSandboxedTestEnvironment(home, { ADAPTER_SERVER_URL: 'ws://127.0.0.1:1' })
    const auth = join(env.CLAUDE_CONFIG_DIR, 'whatsapp-auth', 'default')
    await mkdir(auth, { recursive: true })
    await writeFile(join(auth, 'creds.json'), JSON.stringify({ registered: true, me: { id: '123:1@s.whatsapp.net' } }))
    const chats = ['101@s.whatsapp.net', '202@lid']
    await writeFile(join(env.CLAUDE_CONFIG_DIR, 'adapters.json'), JSON.stringify({
      whatsapp: { allowedUsers: chats },
      pairing: { code: 'ABC234', expiresAt: Date.now() + 60_000 },
    }))
    const runtime = fileURLToPath(new URL('../../whatsapp/runtime.ts', import.meta.url))
    const script = `
      import assert from 'node:assert/strict'
      globalThis.fetch = async input => {
        assert.equal(String(input), 'http://127.0.0.1:1/api/sessions/power-activity-lease')
        return Response.json({ ok: true })
      }
      const { handleIncomingMessage, useWhatsAppSocket, bridge, dedup } = await import(${JSON.stringify(runtime)})
      const replies = []
      useWhatsAppSocket({
        user: { id: '123:1@s.whatsapp.net' },
        sendMessage: async (jid, message) => { replies.push([jid, message.text]) },
        readMessages: async () => {}, sendPresenceUpdate: async () => {},
      })
      const [first, second] = ${JSON.stringify(chats)}
      try {
        for (const remoteJid of [first, first, second]) {
          await handleIncomingMessage({ key: { id: 'shared-id', remoteJid }, message: { conversation: '/help' } })
        }
        assert.deepEqual(replies.map(([jid]) => jid), [first, second])
        for (const [, text] of replies) {
          assert.match(text, /^EchoFlow AgentMates WhatsApp 已就绪/)
          assert.match(text, /\\/sessions/)
        }
        for (const conversation of ['wrong', 'ABC234']) {
          await handleIncomingMessage({ key: { id: conversation, remoteJid: '303@s.whatsapp.net' }, message: { conversation } })
        }
        assert.match(replies[2][1], /未授权。请在 EchoFlow AgentMates 桌面端生成配对码/)
        assert.match(replies[3][1], /配对成功！现在可以与 EchoFlow AgentMates 对话了。/)
      } finally {
        bridge.destroy()
        dedup.destroy()
      }
    `
    const child = Bun.spawn([process.execPath, '--no-env-file', '--eval', script], { env, stdout: 'ignore', stderr: 'pipe' })
    const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(exitCode, stderr).toBe(0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
