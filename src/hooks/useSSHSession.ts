/**
 * REPL integration hook for `claude ssh` sessions.
 *
 * Sibling to useDirectConnect — same shape (isRemoteMode/sendMessage/
 * cancelRequest/disconnect), same REPL wiring, but drives an SSH child
 * process instead of a WebSocket. Kept separate rather than generalizing
 * useDirectConnect because the lifecycle differs: the ssh process and auth
 * proxy are created BEFORE this hook runs (during startup, in main.tsx) and
 * handed in; useDirectConnect creates its WebSocket inside the effect.
 */

import { randomUUID } from 'crypto'
import type { ChildProcess } from 'node:child_process'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { ToolUseConfirm } from '../components/permissions/PermissionRequest.js'
import { createRemotePermissionQueue, type RemoteConnection } from '../remote/remotePermissionBridge.js'
import {
  convertSDKMessage,
  isSessionEndMessage,
} from '../remote/sdkMessageAdapter.js'
import type { RemoteSessionCallbacks } from '../remote/RemoteSessionManager.js'
import type { DirectConnectSessionManager } from '../server/directConnectManager.js'
import type { Tool } from '../Tool.js'
import type { Message as MessageType } from '../types/message.js'
import { logForDebugging } from '../utils/debug.js'
import { gracefulShutdown } from '../utils/gracefulShutdown.js'
import type { RemoteMessageContent } from '../utils/teleport/api.js'

type SSHCallbacks = Pick<RemoteSessionCallbacks,
  'onMessage' | 'onPermissionRequest' | 'onPermissionCancelled' | 'onConnected' | 'onDisconnected' | 'onError'
> & {
  onReconnecting(attempt: number, max: number): void
}

export type SSHSessionHandle = {
  remoteCwd: string
  proc: Pick<ChildProcess, 'exitCode' | 'signalCode'>
  proxy: { stop(): void }
  getStderrTail(): string
  createManager(callbacks: SSHCallbacks): Pick<DirectConnectSessionManager,
    'connect' | 'disconnect' | 'respondToPermissionRequest' | 'sendInterrupt'
  > & {
    sendMessage(content: RemoteMessageContent): boolean | Promise<boolean>
  }
}

type UseSSHSessionResult = {
  isRemoteMode: boolean
  sendMessage: (content: RemoteMessageContent) => Promise<boolean>
  cancelRequest: () => void
  disconnect: () => void
}

type UseSSHSessionProps = {
  session: SSHSessionHandle | undefined
  setMessages: React.Dispatch<React.SetStateAction<MessageType[]>>
  setIsLoading: (loading: boolean) => void
  setToolUseConfirmQueue: React.Dispatch<React.SetStateAction<ToolUseConfirm[]>>
  tools: Tool[]
}

export function useSSHSession({
  session,
  setMessages,
  setIsLoading,
  setToolUseConfirmQueue,
  tools,
}: UseSSHSessionProps): UseSSHSessionResult {
  const isRemoteMode = !!session

  const connectionRef = useRef<RemoteConnection<ReturnType<SSHSessionHandle['createManager']>> | null>(null)
  const hasReceivedInitRef = useRef(false)
  const isConnectedRef = useRef(false)
  const latestSend = useRef(0)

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
    if (!session) return

    hasReceivedInitRef.current = false
    logForDebugging('[useSSHSession] wiring SSH session manager')

    const permissions = createRemotePermissionQueue(
      toolsRef, setToolUseConfirmQueue, setIsLoading,
      (requestId, decision) => manager.respondToPermissionRequest(requestId, decision),
    )
    const manager = session.createManager({
      onMessage: sdkMessage => {
        if (isSessionEndMessage(sdkMessage)) {
          setIsLoading(false)
        }

        // Skip duplicate init messages (one per turn from stream-json mode).
        if (sdkMessage.type === 'system' && sdkMessage.subtype === 'init') {
          if (hasReceivedInitRef.current) return
          hasReceivedInitRef.current = true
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
        logForDebugging('[useSSHSession] connected')
        isConnectedRef.current = true
      },
      onReconnecting: (attempt, max) => {
        permissions.clear()
        logForDebugging(
          `[useSSHSession] ssh dropped, reconnecting (${attempt}/${max})`,
        )
        isConnectedRef.current = false
        // Surface a transient system message in the transcript so the user
        // knows what's happening — the next onConnected clears the state.
        // Any in-flight request is lost; the remote's --continue reloads
        // history but there's no turn in progress to resume.
        setIsLoading(false)
        const msg: MessageType = {
          type: 'system',
          subtype: 'informational',
          content: `SSH connection dropped — reconnecting (attempt ${attempt}/${max})...`,
          timestamp: new Date().toISOString(),
          uuid: randomUUID(),
          level: 'warning',
        }
        setMessages(prev => [...prev, msg])
      },
      onDisconnected: () => {
        if (connectionRef.current?.manager !== manager) return
        permissions.close()
        logForDebugging('[useSSHSession] ssh process exited (giving up)')
        const stderr = session.getStderrTail().trim()
        const connected = isConnectedRef.current
        const exitCode = session.proc.exitCode
        isConnectedRef.current = false
        setIsLoading(false)

        let msg = connected
          ? 'Remote session ended.'
          : 'SSH session failed before connecting.'
        // Surface remote stderr if it looks like an error (pre-connect always,
        // post-connect only on nonzero exit — normal --verbose noise otherwise).
        if (stderr && (!connected || exitCode !== 0)) {
          msg += `\nRemote stderr (exit ${exitCode ?? 'signal ' + session.proc.signalCode}):\n${stderr}`
        }
        void gracefulShutdown(1, 'other', { finalMessage: msg })
      },
      onError: error => {
        logForDebugging(`[useSSHSession] error: ${error.message}`)
      },
    })

    connectionRef.current = { manager, permissions }
    manager.connect()

    return () => {
      disconnect()
      session.proxy.stop()
    }
  }, [session, disconnect, setMessages, setIsLoading, setToolUseConfirmQueue])

  const sendMessage = useCallback(
    async (content: RemoteMessageContent): Promise<boolean> => {
      const manager = connectionRef.current?.manager
      if (!manager) return false
      const attempt = ++latestSend.current
      setIsLoading(true)
      let sent = false
      try {
        sent = await manager.sendMessage(content)
        return sent
      } finally {
        if (!sent && latestSend.current === attempt && connectionRef.current?.manager === manager) {
          setIsLoading(false)
        }
      }
    },
    [setIsLoading],
  )

  const cancelRequest = useCallback(() => {
    connectionRef.current?.manager.sendInterrupt()
    setIsLoading(false)
  }, [setIsLoading])

  return useMemo(
    () => ({ isRemoteMode, sendMessage, cancelRequest, disconnect }),
    [isRemoteMode, sendMessage, cancelRequest, disconnect],
  )
}
