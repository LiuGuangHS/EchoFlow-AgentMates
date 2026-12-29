import { randomUUID } from 'node:crypto'
import { z } from 'zod/v4'
import type { AppState } from '../../src/state/AppStateStore.js'
import { createStore } from '../../src/state/store.js'
import {
  type AnyObject,
  buildTool,
  type Tool,
  type ToolCallProgress,
  type ToolProgressData,
  type ToolUseContext,
} from '../../src/Tool.js'
import type { PermissionResult } from '../../src/types/permissions.js'
import { createFileStateCacheWithSizeLimit } from '../../src/utils/fileStateCache.js'

// Keep the message and permission modules lazy for suites that set up their
// sandbox after importing the context fixture. Once loaded, calls start inline.
export async function loadToolCaller() {
  const { createAssistantMessage } = await import('../../src/utils/messages.js')
  const { hasPermissionsToUseTool } = await import('../../src/utils/permissions/permissions.js')

  return function callTool<Input extends AnyObject, Output, P extends ToolProgressData>(
    tool: Pick<Tool<Input, Output, P>, 'name' | 'inputSchema' | 'call'>,
    input: z.infer<NoInfer<Input>>,
    context: ToolUseContext,
    { modelInput = input, onProgress }: {
      modelInput?: z.infer<NoInfer<Input>>
      onProgress?: ToolCallProgress<NoInfer<P>>
    } = {},
  ) {
    const toolUseId = randomUUID()
    const parent = createAssistantMessage({
      content: [{
        type: 'tool_use', id: toolUseId, name: tool.name,
        caller: { type: 'direct' }, input: modelInput,
      }],
    })
    return tool.call(
      input,
      { ...context, toolUseId, userModified: context.userModified ?? false },
      hasPermissionsToUseTool,
      parent,
      onProgress,
    )
  }
}

export function permissionTool({
  name = 'FakeTool',
  permissionDecision,
  requiresUserInteraction = false,
}: {
  name?: string
  permissionDecision: PermissionResult
  requiresUserInteraction?: boolean
}): Tool {
  return buildTool({
    name,
    inputSchema: z.looseObject({}),
    maxResultSizeChars: 1000,
    prompt: async () => 'Check tool permissions',
    description: async () => 'Exercise a tool-specific permission decision',
    renderToolUseMessage: () => null,
    call: async () => { throw new Error('Permission checks must not execute the tool') },
    mapToolResultToToolResultBlockParam: () => { throw new Error('Unexpected tool result') },
    checkPermissions: async () => permissionDecision,
    requiresUserInteraction: () => requiresUserInteraction,
  })
}

// The caller creates the initial state after entering its own test sandbox.
export function createToolUseContext(
  initialState: AppState,
  options: Partial<ToolUseContext['options']> = {},
): ToolUseContext {
  const store = createStore(initialState)
  let inProgress = new Set<string>()
  let responseLength = 0
  return {
    options: {
      commands: [],
      debug: false,
      mainLoopModel: 'fixture-model',
      tools: [],
      verbose: false,
      thinkingConfig: { type: 'disabled' },
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: true,
      agentDefinitions: initialState.agentDefinitions,
      ...options,
    },
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(),
    messages: [],
    getAppState: store.getState,
    setAppState: store.setState,
    setInProgressToolUseIDs: update => { inProgress = update(inProgress) },
    setResponseLength: update => { responseLength = update(responseLength) },
    updateFileHistoryState: update => {
      store.setState(state => ({ ...state, fileHistory: update(state.fileHistory) }))
    },
    updateAttributionState: update => {
      store.setState(state => ({ ...state, attribution: update(state.attribution) }))
    },
  }
}
