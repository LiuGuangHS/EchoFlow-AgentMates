import type { WSClient } from '@larksuiteoapi/node-sdk'
import type WebSocket from 'ws'
import { reportChannelState } from '../common/channel-state.js'

type FeishuSocketClient160 = {
  pullConnectConfig(): Promise<boolean>
  connect(): Promise<boolean>
  wsConfig: {
    getWSInstance(): WebSocket | null
    getWS(key: 'reconnectCount'): number
    updateWs(options: { autoReconnect: false }): void
  }
}

export function observeFeishuConnection(client: WSClient, signal: AbortSignal, onOnline: () => void) {
  const sdk = client as unknown as FeishuSocketClient160
  const config = sdk.wsConfig
  const pullConfig = sdk.pullConnectConfig.bind(sdk)
  const connect = sdk.connect.bind(sdk)
  let stopped = false
  let current: WebSocket | null = null
  let state: 'connecting' | 'online' | 'reconnecting' | 'offline' = 'connecting'
  let retriesLeft = -1

  function publish(next: typeof state) {
    if (state === next) return
    state = next
    reportChannelState(next)
    if (next === 'online') onOnline()
  }

  function lostConnection() {
    if (stopped || signal.aborted) return
    current = null
    retriesLeft = config.getWS('reconnectCount')
    publish('reconnecting')
  }

  function attemptFailed() {
    if (stopped || signal.aborted) return
    if (state === 'connecting') return lostConnection()
    if (retriesLeft < 0) return
    retriesLeft--
    if (retriesLeft <= 0) publish('offline')
  }

  sdk.pullConnectConfig = async () => {
    if (stopped || signal.aborted) return false
    const ready = await pullConfig()
    if (!ready) attemptFailed()
    return ready && !stopped && !signal.aborted
  }

  sdk.connect = async () => {
    if (stopped || signal.aborted) return false
    const opened = await connect()
    if (stopped || signal.aborted) {
      if (opened) client.close({ force: true })
      return false
    }
    const socket = config.getWSInstance()
    if (!opened || !socket || socket.readyState !== socket.OPEN) {
      attemptFailed()
      return false
    }
    current = socket
    const lost = () => {
      if (current === socket) lostConnection()
    }
    socket.once('error', lost)
    socket.once('close', lost)
    publish('online')
    return true
  }

  return () => {
    if (stopped) return
    stopped = true
    current = null
    config.updateWs({ autoReconnect: false })
    client.close({ force: true })
    publish('offline')
  }
}
