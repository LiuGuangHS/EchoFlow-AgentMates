import { mock, spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AdapterHttpClient } from '../../../common/http-client.js'
import { WsBridge } from '../../../common/ws-bridge.js'
import { enqueue } from '../../../common/chat-queue.js'
import { observeChannel } from '../../../common/channel-state.js'
import { quiesceAdapterProcess } from '../../../common/migration-lifecycle.js'

let gateway: EventEmitter | undefined
let stops = 0
class QQBot extends EventEmitter {
  async start() { gateway = this }
  async sendText() {}
  stop() { stops++ }
}
mock.module('@tencent-connect/qqbot-nodejs', () => ({ QQBot, MediaFileType: {} }))

const states: unknown[] = []
const release = observeChannel(status => states.push(status))
try {
  await import('../../index.js')
  assert(gateway)
  assert.deepEqual(states, [], 'starting the SDK does not establish gateway readiness')
  gateway.emit('ready')
  assert.deepEqual(states, [{ state: 'online' }])
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, 'adapters.json'), JSON.stringify({ qq: { allowedUsers: ['openid'] } }))
  spyOn(AdapterHttpClient.prototype, 'acquirePowerActivityLease').mockResolvedValue(false)
  spyOn(AdapterHttpClient.prototype, 'createSession').mockResolvedValue('saved')
  spyOn(WsBridge.prototype, 'connectSession').mockReturnValue(true)
  spyOn(WsBridge.prototype, 'waitForOpen').mockResolvedValue(true)
  gateway.emit('message', {}, { kind: 'c2c', senderId: 'openid', content: '/new', messageId: 'one' })
  await enqueue('openid', async () => {})
} finally {
  release()
  await quiesceAdapterProcess()
}
assert.equal(stops, 1)
