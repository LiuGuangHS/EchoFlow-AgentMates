/* eslint-disable eslint-plugin-n/no-unsupported-features/node-builtins */

import { randomUUID } from 'node:crypto'
import { z } from 'zod/v4'
import { makeResultMessage } from '../bridge/bridgeMessaging.js'
import type { SDKMessage } from '../entrypoints/agentSdkTypes.js'
import {
  isFutureControlRequest,
  isSDKControlRequest,
  isSDKMessage,
  isStdoutMessage,
  normalizeSDKInput,
  type SDKControlPermissionRequest,
  type StdoutMessage,
} from '../entrypoints/sdk/controlTypes.js'
import { SDKInputUsageSchema } from '../entrypoints/sdk/coreSchemas.js'
import type { RemotePermissionResponse } from '../remote/RemoteSessionManager.js'
import { normalizeUsage } from '../services/api/emptyUsage.js'
import { logForDebugging } from '../utils/debug.js'
import { lazySchema } from '../utils/lazySchema.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import type { RemoteMessageContent } from '../utils/teleport/api.js'

export type DirectConnectConfig = {
  serverUrl: string
  sessionId: string
  wsUrl: string
  authToken?: string
}

type ClassifierModeMessage = Extract<StdoutMessage, {
  type: 'system'
  subtype: 'init' | 'status'
}> & { permissionMode: 'auto' }

export function isClassifierModeMessage(message: StdoutMessage | SDKMessage): message is ClassifierModeMessage {
  return message.type === 'system' &&
    (message.subtype === 'init' || message.subtype === 'status') &&
    message.permissionMode === 'auto'
}

export type DirectConnectCallbacks = {
  onMessage: (message: SDKMessage | ClassifierModeMessage) => void
  onPermissionRequest: (
    request: SDKControlPermissionRequest,
    requestId: string,
  ) => void
  onConnected?: () => void
  onDisconnected?: () => void
  onError?: (error: Error) => void
}

// Older CLIs omit timing, stop reason and model limits. Restore only missing
// telemetry here so the SDK can still validate the actual success or error.
const remoteResult = lazySchema(() => z.looseObject({
  subtype: z.string(),
  usage: z.union([
    SDKInputUsageSchema(),
    // Older CLI results use {} for absent telemetry. Nonempty usage must validate.
    z.strictObject({}).transform(() => undefined),
  ]).optional(),
  modelUsage: z.record(z.string(), z.looseObject({
    contextWindow: z.number().default(0),
    maxOutputTokens: z.number().default(0),
  })).optional(),
}))

function normalizeRemoteResult(value: unknown, sessionId: string) {
  const parsed = remoteResult().safeParse(value)
  if (!parsed.success) return undefined
  const frame = parsed.data
  const { result: _emptyResult, ...defaults } = makeResultMessage(sessionId)
  const usage = frame.usage ? normalizeUsage(frame.usage) : defaults.usage
  // normalizeUsage rebuilds these nested counters. Retain provider additions.
  if (typeof frame.usage?.server_tool_use === 'object') {
    usage.server_tool_use = { ...frame.usage.server_tool_use, ...usage.server_tool_use }
  }
  if (typeof frame.usage?.cache_creation === 'object') {
    usage.cache_creation = { ...frame.usage.cache_creation, ...usage.cache_creation }
  }
  const result = {
    ...defaults,
    is_error: frame.subtype !== 'success',
    ...frame,
    usage: { ...frame.usage, ...usage },
  }
  if (frame.subtype === 'error' && frame.is_error === true) {
    return {
      ...result,
      subtype: 'error_during_execution',
      errors: frame.errors === undefined ? [frame.result] : frame.errors,
    }
  }
  return result
}

// DirectConnect publishes normalized counters to SDK consumers. Wire
// validation alone only establishes the input and output totals.
const resultCounters = lazySchema(() => z.object({
  cache_creation_input_tokens: z.number(),
  cache_read_input_tokens: z.number(),
  server_tool_use: z.object({ web_search_requests: z.number(), web_fetch_requests: z.number() }),
  cache_creation: z.object({
    ephemeral_1h_input_tokens: z.number(),
    ephemeral_5m_input_tokens: z.number(),
  }),
}))

function isRemoteMessage(value: unknown): value is SDKMessage {
  return isSDKMessage(value) &&
    (value.type !== 'result' || resultCounters().safeParse(value.usage).success)
}

export class DirectConnectSessionManager {
  private ws: WebSocket | null = null
  private config: DirectConnectConfig
  private callbacks: DirectConnectCallbacks

  constructor(config: DirectConnectConfig, callbacks: DirectConnectCallbacks) {
    this.config = config
    this.callbacks = callbacks
  }

  connect(): void {
    const headers: Record<string, string> = {}
    if (this.config.authToken) {
      headers['authorization'] = `Bearer ${this.config.authToken}`
    }
    // Bun's WebSocket supports headers option but the DOM typings don't
    this.ws = new WebSocket(this.config.wsUrl, {
      headers,
    } as unknown as string[])

    this.ws.addEventListener('open', () => {
      this.callbacks.onConnected?.()
    })

    this.ws.addEventListener('message', event => {
      const data = typeof event.data === 'string' ? event.data : ''
      const lines = data.split('\n').filter((l: string) => l.trim())

      for (const line of lines) {
        let raw: unknown
        try {
          raw = jsonParse(line)
        } catch {
          continue
        }

        const parsed = normalizeSDKInput(raw)
        if (!parsed) continue

        // Handle control requests (permission requests)
        if (parsed.type === 'control_request') {
          if (!isSDKControlRequest(parsed)) {
            if ('request_id' in parsed && typeof parsed.request_id === 'string' && parsed.request_id.trim()) {
              this.sendErrorResponse(parsed.request_id, 'Invalid control request')
            }
          } else if (!isFutureControlRequest(parsed) && parsed.request.subtype === 'can_use_tool') {
            this.callbacks.onPermissionRequest(
              parsed.request,
              parsed.request_id,
            )
          } else {
            // Send an error response for unrecognized subtypes so the
            // server doesn't hang waiting for a reply that never comes.
            logForDebugging(
              `[DirectConnect] Unsupported control request subtype: ${parsed.request.subtype}`,
            )
            this.sendErrorResponse(
              parsed.request_id,
              `Unsupported control request subtype: ${parsed.request.subtype}`,
            )
          }
          continue
        }

        // Forward SDK messages (assistant, result, system, etc.)
        let message: unknown = parsed
        if (parsed.type === 'result') {
          message = normalizeRemoteResult(parsed, this.config.sessionId)
        } else if (parsed.type === 'assistant' && !('uuid' in parsed)) {
          message = { ...parsed, uuid: randomUUID() }
        }
        if (
          isRemoteMessage(message) ||
          (parsed.type === 'system' && isStdoutMessage(message) && isClassifierModeMessage(message))
        ) {
          this.callbacks.onMessage(message)
        }
      }
    })

    this.ws.addEventListener('close', () => {
      this.callbacks.onDisconnected?.()
    })

    this.ws.addEventListener('error', () => {
      this.callbacks.onError?.(new Error('WebSocket connection error'))
    })
  }

  sendMessage(content: RemoteMessageContent): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false
    }

    // Must match SDKUserMessage format expected by `--input-format stream-json`
    const message = jsonStringify({
      type: 'user',
      message: {
        role: 'user',
        content: content,
      },
      parent_tool_use_id: null,
      session_id: '',
    })
    this.ws.send(message)
    return true
  }

  respondToPermissionRequest(
    requestId: string,
    result: RemotePermissionResponse,
  ): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return
    }

    // Must match SDKControlResponse format expected by StructuredIO
    const response = jsonStringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response: {
          behavior: result.behavior,
          ...(result.behavior === 'allow'
            ? { updatedInput: result.updatedInput }
            : { message: result.message }),
        },
      },
    })
    this.ws.send(response)
  }

  /**
   * Send an interrupt signal to cancel the current request
   */
  sendInterrupt(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return
    }

    // Must match SDKControlRequest format expected by StructuredIO
    const request = jsonStringify({
      type: 'control_request',
      request_id: crypto.randomUUID(),
      request: {
        subtype: 'interrupt',
      },
    })
    this.ws.send(request)
  }

  private sendErrorResponse(requestId: string, error: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return
    }
    const response = jsonStringify({
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: requestId,
        error,
      },
    })
    this.ws.send(response)
  }

  disconnect(): void {
    if (this.ws) {
      this.ws.close()
      this.ws = null
    }
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
  }
}
