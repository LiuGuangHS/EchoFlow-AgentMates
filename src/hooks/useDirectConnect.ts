import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { ToolUseConfirm } from '../components/permissions/PermissionRequest.js'
import { createRemotePermissionQueue, type RemoteConnection } from '../remote/remotePermissionBridge.js'
import {
  convertSDKMessage,
  isSessionEndMessage,
} from '../remote/sdkMessageAdapter.js'
import {
  type DirectConnectConfig,
  DirectConnectSessionManager,
  isClassifierModeMessage,
} from '../server/directConnectManager.js'
import type { Tool } from '../Tool.js'
import type { Message as MessageType } from '../types/message.js'
import { logForDebugging } from '../utils/debug.js'
import { gracefulShutdown } from '../utils/gracefulShutdown.js'
import { createSystemMessage } from '../utils/messages.js'
import type { RemoteMessageContent } from '../utils/teleport/api.js'
import { validateUuid } from '../utils/uuid.js'

type UseDirectConnectResult = {
  isRemoteMode: boolean
  sendMessage: (content: RemoteMessageContent) => Promise<boolean>
  cancelRequest: () => void
  disconnect: () => void
}

type UseDirectConnectProps = {
  config: DirectConnectConfig | undefined
  setMessages: React.Dispatch<React.SetStateAction<MessageType[]>>
  setIsLoading: (loading: boolean) => void
  setToolUseConfirmQueue: React.Dispatch<React.SetStateAction<ToolUseConfirm[]>>
  tools: Tool[]
}

export function useDirectConnect({
  config,
  setMessages,
  setIsLoading,
  setToolUseConfirmQueue,
  tools,
}: UseDirectConnectProps): UseDirectConnectResult {
  const isRemoteMode = !!config

  const connectionRef = useRef<RemoteConnection<DirectConnectSessionManager> | null>(null)
  const hasReceivedInitRef = useRef(false)
  const isConnectedRef = useRef(false)

  // Keep a ref to tools so the WebSocket callback doesn't go stale
  const toolsRef = useRef(tools)
  useEffect(() => {
    toolsRef.current = tools
  }, [tools])

  const disconnect = useCallback(() => {
    const connection = connectionRef.current
    connectionRef.current = null
    connection?.permissions.close()
    connection?.manager.disconnect()
    isConnectedRef.current = false
  }, [])

  useEffect(() => {
    if (!config) {
      return
    }

    hasReceivedInitRef.current = false
    logForDebugging(`[useDirectConnect] Connecting to ${config.wsUrl}`)

    const permissions = createRemotePermissionQueue(
      toolsRef, setToolUseConfirmQueue, setIsLoading,
      (requestId, decision) => manager.respondToPermissionRequest(requestId, decision),
    )
    const manager = new DirectConnectSessionManager(config, {
      onMessage: sdkMessage => {
        // Skip duplicate init messages (server sends one per turn)
        if (sdkMessage.type === 'system' && sdkMessage.subtype === 'init') {
          if (hasReceivedInitRef.current) {
            return
          }
          hasReceivedInitRef.current = true
        }

        // The public SDK adapter cannot represent the CLI's classifier mode.
        if (isClassifierModeMessage(sdkMessage)) {
          if (sdkMessage.subtype === 'status' && !sdkMessage.status) return
          const content = sdkMessage.subtype === 'init'
            ? `Remote session initialized (model: ${sdkMessage.model})`
            : 'Compacting conversation…'
          const message = createSystemMessage(content, 'info')
          message.uuid = validateUuid(sdkMessage.uuid) ?? message.uuid
          setMessages(prev => [...prev, message])
          return
        }

        if (isSessionEndMessage(sdkMessage)) {
          setIsLoading(false)
        }

        const converted = convertSDKMessage(sdkMessage, {
          convertToolResults: true,
        })
        if (converted.type === 'message') {
          setMessages(prev => [...prev, converted.message])
        }
      },
      onPermissionRequest: permissions.request,
      onPermissionCancelled: permissions.cancel,
      onConnected: () => {
        logForDebugging('[useDirectConnect] Connected')
        isConnectedRef.current = true
      },
      onDisconnected: () => {
        permissions.close()
        logForDebugging('[useDirectConnect] Disconnected')
        if (!isConnectedRef.current) {
          // Never connected — connection failure (e.g. auth rejected)
          process.stderr.write(
            `\nFailed to connect to server at ${config.wsUrl}\n`,
          )
        } else {
          // Was connected then lost — server process exited or network dropped
          process.stderr.write('\nServer disconnected.\n')
        }
        isConnectedRef.current = false
        void gracefulShutdown(1)
        setIsLoading(false)
      },
      onError: error => {
        logForDebugging(`[useDirectConnect] Error: ${error.message}`)
      },
    })

    connectionRef.current = { manager, permissions }
    manager.connect()

    return disconnect
  }, [config, disconnect, setMessages, setIsLoading, setToolUseConfirmQueue])

  const sendMessage = useCallback(
    async (content: RemoteMessageContent): Promise<boolean> => {
      const manager = connectionRef.current?.manager
      if (!manager) {
        return false
      }

      const sent = manager.sendMessage(content)
      if (sent) setIsLoading(true)
      return sent
    },
    [setIsLoading],
  )

  // Cancel the current request
  const cancelRequest = useCallback(() => {
    // Send interrupt signal to the server
    connectionRef.current?.manager.sendInterrupt()

    setIsLoading(false)
  }, [setIsLoading])

  // Same stability concern as useRemoteSession — memoize so consumers
  // that depend on the result object don't see a fresh reference per render.
  return useMemo(
    () => ({ isRemoteMode, sendMessage, cancelRequest, disconnect }),
    [isRemoteMode, sendMessage, cancelRequest, disconnect],
  )
}
