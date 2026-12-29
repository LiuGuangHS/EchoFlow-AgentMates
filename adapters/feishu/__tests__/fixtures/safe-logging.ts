// Only fixture credentials and an in-memory transport. No SDK request reaches
// a socket, and the parent starts this child with a disposable user-state root.
import * as Lark from '@larksuiteoapi/node-sdk'
import { createRequire } from 'node:module'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ensureEchoFlowConfigRoot } from '../../../../src/utils/echoFlowConfigRoot.js'
import { enqueue } from '../../../common/chat-queue.js'

const require = createRequire(import.meta.url)
const { AxiosError } = createRequire(require.resolve('@larksuiteoapi/node-sdk'))('axios')
const configDir = process.env.CLAUDE_CONFIG_DIR!
await ensureEchoFlowConfigRoot(configDir)
await writeFile(join(configDir, 'adapters.json'), JSON.stringify({
  feishu: { allowedUsers: ['fixture-user'], defaultWorkDir: process.env.HOME },
}))
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname === '127.0.0.1' && url.pathname === '/api/sessions/power-activity-lease') return Response.json({ ok: true })
  throw new Error('External network is forbidden in this fixture')
}) as unknown as typeof fetch

type LoggedClient = { logger: { error(...args: unknown[]): void } }
let startupWs!: LoggedClient
let dispatcher!: LoggedClient
let started!: () => void
const ready = new Promise<void>(resolve => { started = resolve })
const originalRequest = Lark.Client.prototype.request
Lark.Client.prototype.request = (async () => ({ code: 0, bot: { open_id: 'fixture-bot' } })) as typeof originalRequest
Lark.WSClient.prototype.start = async function (options) {
  startupWs = this as unknown as LoggedClient
  dispatcher = options.eventDispatcher as unknown as LoggedClient
  started()
}
process.argv.push('--feishu')
const feishu = await import('../../index.js')
await ready
Lark.Client.prototype.request = originalRequest

function transportError(path: string, data: unknown) {
  const config = {
    method: 'post',
    url: `https://fixture.invalid${path}?token=fixture-url-query`,
    headers: { Authorization: 'Bearer fixture-authorization' },
    data: JSON.stringify({ app_id: process.env.FEISHU_APP_ID, app_secret: process.env.FEISHU_APP_SECRET }),
  }
  return new AxiosError('Request failed with status code 400', 'ERR_BAD_REQUEST', config,
    { body: 'fixture-request-body' }, { status: 400, data, config })
}

// Both token acquisition and generated methods must propagate the original
// transport error. Never let Bun print the raw Axios config on a mismatch.
async function expectTransportError(request: Promise<unknown>, expected: Error) {
  try {
    await request
  } catch (caught) {
    if (caught === expected) return
    throw new Error('SDK rejected with a different error')
  }
  throw new Error('Expected the SDK request to reject')
}

const tokenPath = '/open-apis/auth/v3/tenant_access_token/internal'
const error = transportError(tokenPath, { detail: 'fixture-response-body' })
let tokenRequests = 0
Lark.defaultHttpInstance.request = (async (options: { url?: string; method?: string }) => {
  if (options.method !== 'POST' || !options.url?.endsWith(tokenPath)) {
    throw new Error('Unexpected fixture transport request')
  }
  tokenRequests++
  throw error
}) as typeof Lark.defaultHttpInstance.request

await expectTransportError(feishu.larkClient.request({ method: 'GET', url: '/open-apis/bot/v3/info' }), error)
startupWs.logger.error('ws fixture', error)
dispatcher.logger.error('dispatcher fixture', error, process.env.FEISHU_ENCRYPT_KEY, process.env.FEISHU_VERIFICATION_TOKEN)

// Exercise the SDK's alternate error shape: generated API methods convert an
// AxiosError to [HTTP summary, response.data] before passing it to their logger.
for (const body of [{ detail: 'fixture-response-body' }, 'fixture-text-response-body']) {
  const failure = transportError('/open-apis/im/v1/messages', body)
  const generatedClient = new Lark.Client({
    appId: process.env.FEISHU_APP_ID!, appSecret: process.env.FEISHU_APP_SECRET!,
    disableTokenCache: true,
    logger: feishu.larkClient.logger,
    httpInstance: { request: async () => { throw failure } } as unknown as Lark.HttpInstance,
  })
  await expectTransportError(generatedClient.im.message.create({
    params: { receive_id_type: 'chat_id' },
    data: { receive_id: 'fixture', msg_type: 'text', content: '{}' },
  }), failure)
}

feishu.larkClient.im.message.create = async () => { throw error }
await feishu.handleMessage({
  sender: { sender_id: { open_id: 'fixture-user' } },
  message: { message_id: 'fixture-message', chat_id: 'fixture-chat', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/help' }) },
})
await enqueue('fixture-chat', async () => {})
feishu.bridge.destroy()
feishu.dedup.destroy()
console.log(`TOKEN_REQUESTS=${tokenRequests}`)
// The SDK's internal cache owns a referenced cleanup interval.
process.exit(0)
