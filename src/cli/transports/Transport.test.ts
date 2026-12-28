import '../../../preload.ts'
import { expect, expectTypeOf, spyOn, test } from 'bun:test'
import * as ingress from '../../utils/sessionIngressAuth.js'
import type { HybridTransport } from './HybridTransport.js'
import type { SSETransport } from './SSETransport.js'
import type { Transport } from './Transport.js'
import { getTransportForUrl } from './transportUtils.js'
import type { WebSocketTransport } from './WebSocketTransport.js'

test('v2 reads signed worker streams without changing the session endpoint', async () => {
  const previous = process.env.CLAUDE_CODE_USE_CCR_V2
  process.env.CLAUDE_CODE_USE_CCR_V2 = '1'
  const auth = spyOn(ingress, 'getSessionIngressAuthHeaders').mockReturnValue({})
  const request = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 403 }))
  try {
    for (const [protocol, scheme, slash] of [
      ['ws', 'http', ''], ['wss', 'https', '/'], ['http', 'http', '/'], ['https', 'https', ''],
    ]) {
      const endpoint = `${protocol}://127.0.0.1:3123/sessions/a%2Fb${slash}?ticket=test%2Bvalue`
      const url = new URL(endpoint)
      const transport = getTransportForUrl(url)
      try {
        await transport.connect()
        expect(request.mock.calls.at(-1)?.[0]).toBe(`${scheme}://127.0.0.1:3123/sessions/a%2Fb/worker/events/stream?ticket=test%2Bvalue`)
        expect(url.href).toBe(endpoint)
      } finally {
        transport.close()
      }
    }
    expect(request).toHaveBeenCalledTimes(4)
  } finally {
    request.mockRestore()
    auth.mockRestore()
    if (previous === undefined) delete process.env.CLAUDE_CODE_USE_CCR_V2
    else process.env.CLAUDE_CODE_USE_CCR_V2 = previous
  }
})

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
