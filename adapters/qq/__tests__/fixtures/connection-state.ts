import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { observeChannel } from '../../../common/channel-state.js'
import { quiesceAdapterProcess } from '../../../common/migration-lifecycle.js'

let gateway: EventEmitter | undefined
let stops = 0
class QQBot extends EventEmitter {
  async start() { gateway = this }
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
} finally {
  release()
  await quiesceAdapterProcess()
}
assert.equal(stops, 1)
