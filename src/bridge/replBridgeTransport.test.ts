import '../../preload.ts'
import { expect, spyOn, test } from 'bun:test'
import { HybridTransport } from '../cli/transports/HybridTransport.js'
import { StdoutMessageSchema } from '../entrypoints/sdk/controlSchemas.js'
import * as growthbook from '../services/analytics/growthbook.js'
import { PRODUCT_NAME } from '../utils/productIdentity.generated.js'
import { checkEnvLessBridgeMinVersion } from './envLessBridgeConfig.js'
import { createV1ReplTransport } from './replBridgeTransport.js'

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
