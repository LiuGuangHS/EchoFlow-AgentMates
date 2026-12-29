import { WSClient, type EventDispatcher, type HttpInstance, type HttpRequestOptions } from '@larksuiteoapi/node-sdk'
import { reportChannelState } from '../common/channel-state.js'

type ConnectionOptions = ConstructorParameters<typeof WSClient>[0] & { httpInstance: HttpInstance }

export function createFeishuConnection(options: ConnectionOptions, signal: AbortSignal, onOnline: () => void) {
  let state: 'connecting' | 'online' | 'reconnecting' | 'offline' = 'connecting'

  function publish(next: typeof state) {
    if (state === next || state === 'offline') return
    if (signal.aborted && next !== 'offline') return
    state = next
    reportChannelState(next)
    if (next === 'online') onOnline()
  }

  async function request<T, R = T, D = unknown>(config: HttpRequestOptions<D>): Promise<R> {
    signal.throwIfAborted()
    if (client.getConnectionStatus().reconnectAttempts > 0) publish('reconnecting')
    const requestOptions = { ...config, signal }
    const result = await options.httpInstance.request<T, R, D>(requestOptions)
    signal.throwIfAborted()
    return result
  }

  function online() {
    queueMicrotask(() => {
      if (client.getConnectionStatus().state === 'connected') publish('online')
    })
  }

  function close() {
    if (state === 'offline') return
    client.close({ force: true })
    publish('offline')
  }

  const client = new WSClient({
    ...options,
    httpInstance: { ...options.httpInstance, request },
    onReady: online,
    onReconnecting: () => publish('reconnecting'),
    onReconnected: online,
    onError: close,
  })

  async function start(eventDispatcher: EventDispatcher) {
    await client.start({ eventDispatcher })
    if (client.getConnectionStatus().state === 'idle') close()
  }

  return { start, close }
}
