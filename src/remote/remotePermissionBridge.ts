import { randomUUID } from 'crypto'
import { z } from 'zod/v4'
import type { ToolUseConfirm } from '../components/permissions/PermissionRequest.js'
import type { SDKControlPermissionRequest } from '../entrypoints/sdk/controlTypes.js'
import { normalizeUsage } from '../services/api/emptyUsage.js'
import { buildTool, findToolByName, type Tool, type Tools } from '../Tool.js'
import type { AssistantMessage } from '../types/message.js'
import { jsonStringify } from '../utils/slowOperations.js'
import type { RemotePermissionResponse } from './RemoteSessionManager.js'

/**
 * Create a synthetic AssistantMessage for remote permission requests.
 * The ToolUseConfirm type requires an AssistantMessage, but in remote mode
 * we don't have a real one — the tool use runs on the CCR container.
 */
export function createSyntheticAssistantMessage(
  request: SDKControlPermissionRequest,
  requestId: string,
): AssistantMessage {
  return {
    type: 'assistant',
    uuid: randomUUID(),
    message: {
      id: `remote-${requestId}`,
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: request.tool_use_id,
          name: request.tool_name,
          caller: { type: 'direct' },
          input: request.input,
        },
      ],
      model: '',
      stop_reason: null,
      stop_sequence: null,
      container: null,
      context_management: null,
      usage: normalizeUsage(undefined),
    },
    requestId: undefined,
    timestamp: new Date().toISOString(),
  }
}

/**
 * Display a tool available only to the remote executor. Its input is opaque
 * to the local CLI and a decision can only be delivered over the transport.
 */
export function createToolStub(toolName: string): Tool {
  const remoteOnly = `${toolName} is only available in the remote session`
  return buildTool({
    name: toolName,
    inputSchema: z.looseObject({}),
    isEnabled: () => false,
    maxResultSizeChars: 0,
    description: async () => remoteOnly,
    prompt: async () => remoteOnly,
    async checkPermissions() {
      return { behavior: 'deny', message: remoteOnly, decisionReason: { type: 'other', reason: remoteOnly } }
    },
    async call() { throw new Error(remoteOnly) },
    mapToolResultToToolResultBlockParam() { throw new Error(remoteOnly) },
    renderToolUseMessage: (input: Record<string, unknown>) => {
      const entries = Object.entries(input)
      if (entries.length === 0) return ''
      return entries
        .slice(0, 3)
        .map(([key, value]) => {
          const valueStr =
            typeof value === 'string' ? value : jsonStringify(value)
          return `${key}: ${valueStr}`
        })
        .join(', ')
    },
  })
}

export type RemoteConnection<T> = {
  manager: T
  permissions: ReturnType<typeof createRemotePermissionQueue>
}

// Each transport owns one queue for its lifetime. A request can be redelivered
// with new input and different requests may refer to the same tool use.
export function createRemotePermissionQueue(
  tools: { current: Tools },
  setQueue: (update: (queue: ToolUseConfirm[]) => ToolUseConfirm[]) => void,
  setIsLoading: (loading: boolean) => void,
  send: (requestId: string, decision: RemotePermissionResponse) => void,
) {
  const pending = new Map<string, AssistantMessage>()
  let closed = false

  function remove(requestId: string) {
    const message = pending.get(requestId)
    if (!message) return false
    pending.delete(requestId)
    setQueue(queue => queue.filter(item => item.assistantMessage !== message))
    return true
  }

  function request(input: SDKControlPermissionRequest, requestId: string) {
    if (closed) return
    const message = createSyntheticAssistantMessage(input, requestId)
    const description = input.description ?? `${input.tool_name} requires permission`
    function respond(decision: RemotePermissionResponse) {
      if (pending.get(requestId) !== message) return
      remove(requestId)
      send(requestId, decision)
      if (decision.behavior === 'allow' && !pending.size) setIsLoading(true)
    }

    const confirmation: ToolUseConfirm = {
      origin: 'remote',
      requestId,
      toolUseContext: null,
      assistantMessage: message,
      tool: findToolByName(tools.current, input.tool_name) ?? createToolStub(input.tool_name),
      description,
      input: input.input,
      toolUseID: input.tool_use_id,
      permissionResult: {
        behavior: 'ask',
        message: description,
        suggestions: input.permission_suggestions,
        blockedPath: input.blocked_path,
      },
      permissionPromptStartTimeMs: Date.now(),
      onAbort: () => respond({ behavior: 'deny', message: 'User aborted' }),
      onAllow: updatedInput => respond({ behavior: 'allow', updatedInput }),
      onReject: feedback => respond({ behavior: 'deny', message: feedback ?? 'User denied permission' }),
    }

    const previous = pending.get(requestId)
    pending.set(requestId, message)
    setQueue(queue => {
      const index = previous ? queue.findIndex(item => item.assistantMessage === previous) : -1
      return index < 0 ? [...queue, confirmation] : queue.with(index, confirmation)
    })
    setIsLoading(false)
  }

  function clear() {
    if (!pending.size) return
    const expired = new Set(pending.values())
    pending.clear()
    setQueue(queue => queue.filter(item => !expired.has(item.assistantMessage)))
  }

  return {
    request,
    cancel(requestId: string) {
      if (remove(requestId) && !pending.size) setIsLoading(true)
    },
    clear,
    close() {
      closed = true
      clear()
    },
  }
}
