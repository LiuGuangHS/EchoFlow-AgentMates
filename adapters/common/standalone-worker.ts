import { parentPort, workerData } from 'node:worker_threads'
import { adapterMigrationLifecycle } from './migration-lifecycle.js'
import { observeChannel } from './channel-state.js'

if (!parentPort || !workerData?.platform) throw new Error('Missing adapter host')
const host = parentPort
const release = observeChannel(status => host.postMessage(status))
host.once('message', async () => {
  release()
  try {
    await adapterMigrationLifecycle.quiesce()
    process.exit(0)
  } catch {
    process.exit(1)
  }
})

console.log = console.warn = console.info = console.debug = console.error = () => {}
process.env.ADAPTER_SERVER_URL = workerData.serverUrl
switch (workerData.platform) {
  case 'telegram': (await import('../telegram/runtime.js')).startTelegramAdapter()
    break
  case 'feishu': (await import('../feishu/runtime.js')).startFeishuAdapter()
    break
  case 'wechat': (await import('../wechat/runtime.js')).startWeChatAdapter()
    break
  case 'whatsapp': await (await import('../whatsapp/runtime.js')).startWhatsAppAdapter()
    break
  case 'dingtalk': (await import('../dingtalk/runtime.js')).startDingTalkAdapter()
    break
  case 'slack': await import('../slack/runtime.js')
    break
  case 'qq': await import('../qq/runtime.js')
    break
  case 'wecom': await import('../wecom/runtime.js')
    break
  default: throw new Error('Unsupported adapter')
}
