import '../../preload.ts'
import axios from 'axios'
import { expect, spyOn, test } from 'bun:test'
import { HybridTransport } from '../cli/transports/HybridTransport.js'
import { StdoutMessageSchema } from '../entrypoints/sdk/controlSchemas.js'
import * as growthbook from '../services/analytics/growthbook.js'
import { PRODUCT_NAME } from '../utils/productIdentity.generated.js'
import * as proxy from '../utils/proxy.js'
import {
  isSessionActivityTrackingActive,
  registerSessionActivityCallback,
  unregisterSessionActivityCallback,
} from '../utils/sessionActivity.js'
import { checkEnvLessBridgeMinVersion } from './envLessBridgeConfig.js'
import { createV1ReplTransport, createV2ReplTransport } from './replBridgeTransport.js'

test.each([
  { outcome: 'closed', put: 200, expected: [] },
  { outcome: 'rejected', put: 200, expected: [403] },
  { outcome: 'superseded', put: 409, expected: [4090] },
  { outcome: 'failed', put: 500, expected: [4091] },
  { outcome: 'ready', put: 200, expected: ['ready'] },
  { outcome: 'restore-conflict', put: 200, expected: [4090] },
])(
  'v2 settles the pending worker registration once ($outcome)',
  async ({ outcome, put, expected }) => {
    const registration = Promise.withResolvers<number>()
    const writes: string[] = []
    const http = axios.create({
      adapter: async config => {
        const method = config.method!
        writes.push(method + ' ' + config.url)
        const restoreStatus = outcome === 'restore-conflict' ? 409 : 200
        const status = method === 'put' ? await registration.promise : restoreStatus
        return { status, statusText: '', headers: {}, data: {}, config }
      },
    })
    const client = spyOn(proxy, 'createAxiosInstance').mockReturnValue(http)
    const stream = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 403 }))
    const session = 'https://example.invalid/sessions/office'
    const callbacks: Array<string | number | undefined> = []
    const bridge = await createV2ReplTransport({
      sessionUrl: session + '/?view=one',
      ingressToken: 'fixture', getAuthToken: () => 'fixture', epoch: 7,
      sessionId: 'office', initialSequenceNum: 42, outboundOnly: outcome !== 'rejected',
    })
    try {
      bridge.setOnConnect(() => callbacks.push('ready'))
      bridge.setOnClose(code => callbacks.push(code))
      bridge.connect()
      bridge.connect()
      await Bun.sleep(0)
      expect(writes.sort()).toEqual(['get ' + session + '/worker', 'put ' + session + '/worker'])
      if (outcome === 'rejected') {
        expect(stream.mock.calls[0]?.[0]).toBe(session + '/worker/events/stream?view=one&from_sequence_num=42')
        expect(callbacks).toEqual([403])
      } else {
        expect(stream).not.toHaveBeenCalled()
      }
      if (outcome === 'closed') bridge.close()
      registration.resolve(put)
      await Bun.sleep(0)
      expect(callbacks).toEqual([...expected])
      expect(bridge.isConnectedStatus()).toBe(outcome === 'ready')
      expect(isSessionActivityTrackingActive()).toBe(outcome === 'ready')
      bridge.close()
      expect(bridge.isConnectedStatus()).toBe(false)
      expect(bridge.getStateLabel()).toBe('closed')
      expect(isSessionActivityTrackingActive()).toBe(false)
      bridge.connect()
      await Bun.sleep(0)
      expect(writes).toHaveLength(2)
      expect(callbacks).toEqual([...expected])
    } finally {
      registration.resolve(500)
      bridge.close()
      stream.mockRestore()
      client.mockRestore()
    }
  },
)

test('retiring an older bridge leaves the replacement activity callback registered', async () => {
  const bridge = await createV2ReplTransport({
    sessionUrl: 'https://example.invalid/sessions/older',
    ingressToken: 'fixture', getAuthToken: () => 'fixture', epoch: 7, sessionId: 'older',
  })
  registerSessionActivityCallback(() => {})
  try {
    bridge.close()
    expect(isSessionActivityTrackingActive()).toBe(true)
  } finally {
    unregisterSessionActivityCallback()
  }
})

test('v1 forwards SDK cancellation in order and never hands a v2 cursor to the next transport', async () => {
  const hybrid = new HybridTransport(new URL('ws://127.0.0.1/fixture'))
  const single = spyOn(hybrid, 'write').mockResolvedValue(undefined)
  const batch = spyOn(hybrid, 'writeBatch').mockResolvedValue(undefined)
  const bridge = createV1ReplTransport(hybrid)
  const remoteCloses: Array<number | undefined> = []
  bridge.setOnClose(code => remoteCloses.push(code))
  try {
    expect(bridge.getStateLabel()).toBe('idle')
    const cancel = (id: string) => StdoutMessageSchema().parse({ type: 'control_cancel_request', request_id: id })
    await bridge.write(cancel('one'))
    await bridge.writeBatch([cancel('two'), cancel('three')])
    await bridge.flush()
    expect(single.mock.calls).toEqual([[cancel('one')]])
    expect(batch.mock.calls).toEqual([[[cancel('two'), cancel('three')]]])
    expect(bridge.getLastSequenceNum()).toBe(0)
    expect(bridge.droppedBatchCount).toBe(0)
  } finally {
    single.mockRestore()
    batch.mockRestore()
    bridge.close()
  }
  expect(bridge.getStateLabel()).toBe('closing')
  expect(bridge.isConnectedStatus()).toBe(false)
  expect(remoteCloses).toEqual([])
})

test('remote control explains the required version and accepts the current version at its floor', async () => {
  const floor = spyOn(growthbook, 'getFeatureValue_DEPRECATED')
  try {
    floor.mockResolvedValue({ min_version: '99999.0.0' })
    const message = await checkEnvLessBridgeMinVersion()
    expect(message).toContain(PRODUCT_NAME)
    expect(message).toContain('99999.0.0')
    floor.mockResolvedValue({ min_version: MACRO.VERSION })
    expect(await checkEnvLessBridgeMinVersion()).toBeNull()
  } finally {
    floor.mockRestore()
  }
})
