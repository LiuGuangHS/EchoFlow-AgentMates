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
import { createRef, useCallback, useEffect, useMemo, useRef } from 'react'
import type { ToolUseConfirm } from '../components/permissions/PermissionRequest.js'
import { createRemotePermissionQueue } from '../remote/remotePermissionBridge.js'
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

type SSHManager = ReturnType<SSHSessionHandle['createManager']>
type SSHConnection = {
  readonly manager: SSHManager | undefined
  latestSend: number
  disconnect(): void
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

  // Retained REPL controls must stay with their attachment, even if a later
  // attachment reuses the same session handle and manager.
  const connectionRef = useMemo(
    () => createRef<SSHConnection>(),
    [session, setMessages, setIsLoading, setToolUseConfirmQueue],
  )

  const toolsRef = useRef(tools)
  useEffect(() => {
    toolsRef.current = tools
  }, [tools])

  const disconnect = useCallback(() => {
    connectionRef.current?.disconnect()
  }, [connectionRef])

  useEffect(() => {
    if (!session) return

    let hasReceivedInit = false
    let phase: 'starting' | 'connected' | 'reconnecting' | 'closed' = 'starting'
    const isClosed = () => phase === 'closed'
    let manager: SSHManager | undefined
    const connection: SSHConnection = {
      get manager() {
        return isClosed() ? undefined : manager
      },
      latestSend: 0,
      disconnect: () => release(false),
    }
    logForDebugging('[useSSHSession] wiring SSH session manager')

    const permissions = createRemotePermissionQueue(
      toolsRef, setToolUseConfirmQueue, setIsLoading,
      (requestId, decision) => connection.manager?.respondToPermissionRequest(requestId, decision),
    )
    const callbacks: SSHCallbacks = {
      onMessage: sdkMessage => {
        if (isClosed()) return
        if (isSessionEndMessage(sdkMessage)) {
          setIsLoading(false)
        }

        // Skip duplicate init messages (one per turn from stream-json mode).
        if (sdkMessage.type === 'system' && sdkMessage.subtype === 'init') {
          if (hasReceivedInit) return
          hasReceivedInit = true
        }

        const converted = convertSDKMessage(sdkMessage, {
          convertToolResults: true,
        })
        if (converted.type === 'message') {
          setMessages(prev => [...prev, converted.message])
        }
      },
      onPermissionRequest: (request, id) => {
        if (phase === 'starting' || phase === 'connected') {
          permissions.request(request, id)
        }
      },
      onPermissionCancelled: permissions.cancel,
      onConnected: () => {
        if (isClosed()) return
        logForDebugging('[useSSHSession] connected')
        phase = 'connected'
      },
      onReconnecting: (attempt, max) => {
        if (isClosed()) return
        phase = 'reconnecting'
        connection.latestSend++
        permissions.clear()
        logForDebugging(
          `[useSSHSession] ssh dropped, reconnecting (${attempt}/${max})`,
        )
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
        if (isClosed()) return
        const connected = phase === 'connected'
        phase = 'closed'
        permissions.close()
        logForDebugging('[useSSHSession] ssh process exited (giving up)')
        const stderr = session.getStderrTail().trim()
        const exitCode = session.proc.exitCode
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
        if (isClosed()) return
        logForDebugging(`[useSSHSession] error: ${error.message}`)
      },
    }

    // Detach before calling the manager, which can synchronously emit its
    // final events. Keep the first error while attempting every release.
    let proxyStopped = false
    const release = (unmount: boolean, errors: unknown[] = []) => {
      function attempt(cleanup: () => void) {
        try {
          cleanup()
        } catch (error) {
          errors.push(error)
        }
      }
      if (connectionRef.current === connection) {
        phase = 'closed'
        connectionRef.current = null
        attempt(permissions.close)
        attempt(() => manager?.disconnect())
      }
      // An ordinary explicit disconnect leaves the proxy to unmount.
      if (!proxyStopped && (unmount || errors.length > 0)) {
        proxyStopped = true
        attempt(() => session.proxy.stop())
      }
      if (errors.length) throw errors[0]
    }

    connectionRef.current = connection
    try {
      manager = session.createManager(callbacks)
      if (!isClosed()) manager.connect()
    } catch (error) {
      // React has no effect cleanup to invoke when setup throws.
      release(true, [error])
    }
    return () => release(true)
  }, [session, connectionRef, setMessages, setIsLoading, setToolUseConfirmQueue])

  const sendMessage = useCallback(
    async (content: RemoteMessageContent): Promise<boolean> => {
      const connection = connectionRef.current
      if (!connection?.manager) return false
      const attempt = ++connection.latestSend
      setIsLoading(true)
      let sent = false
      try {
        sent = await connection.manager.sendMessage(content)
        return sent
      } finally {
        if (!sent && connection.manager && connection.latestSend === attempt) {
          setIsLoading(false)
        }
      }
    },
    [connectionRef, setIsLoading],
  )

  const cancelRequest = useCallback(() => {
    const manager = connectionRef.current?.manager
    if (!manager) return
    manager.sendInterrupt()
    setIsLoading(false)
  }, [connectionRef, setIsLoading])

  return useMemo(
    () => ({ isRemoteMode, sendMessage, cancelRequest, disconnect }),
    [isRemoteMode, sendMessage, cancelRequest, disconnect],
  )
}
