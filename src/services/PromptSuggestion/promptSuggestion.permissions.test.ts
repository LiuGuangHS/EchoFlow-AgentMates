import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearRegisteredHooks,
  getIsInteractive,
  getRegisteredHooks,
  getSessionId,
  registerHookCallbacks,
  setIsInteractive,
} from '../../bootstrap/state.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { FileWriteTool } from '../../tools/FileWriteTool/FileWriteTool.js'
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import * as api from '../api/claude.js'
import { createSdkSuggestionState, startSdkPushSuggestion, type SdkPromptSuggestionMessage } from './sdkPushSuggestion.js'

test('SDK suggestions deny a hook-approved Write and still deliver one suggestion to the parent session', async () => {
  const state = { ...getDefaultAppState(), promptSuggestionEnabled: true }
  const sessionId = getSessionId()
  const sdk = createSdkSuggestionState()
  const emitted: SdkPromptSuggestionMessage[] = []
  const messages = [
    createUserMessage({ content: 'identify the bug' }),
    createAssistantMessage({ content: 'the counter starts at one' }),
    createUserMessage({ content: 'fix it' }),
    createAssistantMessage({ content: 'the counter now starts at zero' }),
  ]
  const previousHooks = getRegisteredHooks()
  const interactive = getIsInteractive()
  const root = await mkdtemp(join(tmpdir(), 'suggestion-write-'))
  const input = { file_path: join(root, 'marker.txt'), content: 'unexpected' }
  const parent = new AbortController()
  const reviewed: unknown[] = []
  const results: unknown[] = []
  const requests: string[][] = []
  // Keep the real fork, hook and tool execution path. Only the model stream is scripted.
  const model = spyOn(api, 'queryModelWithStreaming').mockImplementation(async function* ({ tools, messages }) {
    requests.push(tools.map(tool => tool.name))
    if (requests.length === 1) {
      yield {
        ...createAssistantMessage({ content: [{ type: 'tool_use', name: 'Write', id: 'write-1', input }] }),
        requestId: 'suggestion-1',
      }
      return
    }
    for (const message of messages) {
      if (message.type !== 'user' || !Array.isArray(message.message.content)) continue
      results.push(...message.message.content.filter(block => block.type === 'tool_result'))
    }
    yield createAssistantMessage({ content: '<suggestion>run the tests</suggestion>' })
  })
  try {
    setIsInteractive(false)
    clearRegisteredHooks()
    registerHookCallbacks({
      PreToolUse: [{
        matcher: 'Write',
        hooks: [{
          type: 'callback',
          callback: async event => {
            if (event.hook_event_name !== 'PreToolUse') throw new Error('Unexpected hook')
            reviewed.push({ id: event.tool_use_id, name: event.tool_name, input: event.tool_input })
            return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } }
          },
        }],
      }],
    })
    const getAppState = () => state
    startSdkPushSuggestion(sdk, {
      messages,
      getAppState,
      isResultHeld: () => false,
      emit: message => emitted.push(message),
      cacheSafeParams: {
        systemPrompt: asSystemPrompt(['local fixture']),
        userContext: {},
        systemContext: {},
        forkContextMessages: messages,
        toolUseContext: {
          options: {
            commands: [],
            tools: [FileWriteTool],
            mainLoopModel: 'fixture',
            debug: false,
            verbose: false,
            thinkingConfig: { type: 'disabled' },
            mcpClients: [],
            mcpResources: {},
            isNonInteractiveSession: true,
            agentDefinitions: { activeAgents: [], allAgents: [] },
          },
          abortController: parent,
          readFileState: createFileStateCacheWithSizeLimit(),
          getAppState,
          setAppState: () => {},
          messages,
          setInProgressToolUseIDs: () => {},
          setResponseLength: () => {},
          updateFileHistoryState: () => {},
          updateAttributionState: () => {},
        },
      },
    })
    await sdk.inflightPromise

    expect(requests).toEqual([['Write'], ['Write']])
    expect(reviewed).toEqual([{ id: 'write-1', name: 'Write', input }])
    expect(await Bun.file(input.file_path).exists()).toBe(false)
    expect(results).toEqual([{
      type: 'tool_result', tool_use_id: 'write-1', is_error: true, content: 'No tools needed for suggestion',
    }])
    expect(emitted).toEqual([{
      type: 'prompt_suggestion',
      session_id: sessionId,
      suggestion: 'run the tests',
      uuid: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    }])
    expect(sdk.lastEmitted?.generationRequestId).toBe('suggestion-1')
    expect(sdk.inflightPromise).toBeNull()
    expect(parent.signal.aborted).toBe(false)
  } finally {
    model.mockRestore()
    clearRegisteredHooks()
    if (previousHooks) registerHookCallbacks(previousHooks)
    setIsInteractive(interactive)
    sdk.abortController?.abort()
    parent.abort()
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)
