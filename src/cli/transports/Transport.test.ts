import { expectTypeOf, test } from 'bun:test'
import type { HybridTransport } from './HybridTransport.js'
import type { SSETransport } from './SSETransport.js'
import type { Transport } from './Transport.js'
import type { getTransportForUrl } from './transportUtils.js'
import type { WebSocketTransport } from './WebSocketTransport.js'

test('URL transports share the connection and callback contract', () => {
  expectTypeOf<ReturnType<typeof getTransportForUrl>>().toEqualTypeOf<Transport>()
  expectTypeOf<WebSocketTransport>().toExtend<Transport>()
  expectTypeOf<SSETransport>().toExtend<Transport>()
  expectTypeOf<HybridTransport>().toExtend<Transport>()
  expectTypeOf<Transport['connect']>().toEqualTypeOf<() => Promise<void>>()
  expectTypeOf<Transport['close']>().toEqualTypeOf<() => void>()
  expectTypeOf<Transport['isConnectedStatus']>().toEqualTypeOf<() => boolean>()
  expectTypeOf<Transport['isClosedStatus']>().toEqualTypeOf<() => boolean>()
  expectTypeOf<Transport['setOnData']>().toEqualTypeOf<
    (callback: (data: string) => void) => void
  >()
  expectTypeOf<Transport['setOnClose']>().toEqualTypeOf<
    (callback: (code?: number) => void) => void
  >()
})

test('writes accept SDK output and reject malformed or input-only frames', () => {
  type Frame = Parameters<Transport['write']>[0]
  expectTypeOf<Transport['write']>().returns.toEqualTypeOf<Promise<void>>()
  expectTypeOf<{ type: 'keep_alive' }>().toExtend<Frame>()
  expectTypeOf<{
    type: 'control_cancel_request'
    request_id: string
  }>().toExtend<Frame>()
  expectTypeOf<{ type: 'control_cancel_request' }>().not.toExtend<Frame>()
  expectTypeOf<{
    type: 'update_environment_variables'
    variables: Record<string, string>
  }>().not.toExtend<Frame>()
})
