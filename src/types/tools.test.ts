import { expect, expectTypeOf, test } from 'bun:test'
import { filterToolProgressMessages, type Progress } from '../Tool.js'
import {
  buildMessageLookups,
  buildSubagentLookups,
  createAssistantMessage,
  createProgressMessage,
  createUserMessage,
  normalizeMessages,
  normalizeMessagesForAPI,
} from '../utils/messages.js'
import { createAgentId } from '../utils/uuid.js'
import type { HookProgress } from './hooks.js'
import type { ProgressMessage } from './message.js'
import type { MCPProgress, ShellProgress, ToolProgressData } from './tools.js'

test('tool callbacks exclude hook events and require the fields for each progress stage', () => {
  expectTypeOf<HookProgress>().toExtend<Progress>()
  expectTypeOf<HookProgress>().not.toExtend<ToolProgressData>()
  expectTypeOf<Extract<ToolProgressData, { type: 'mcp_progress' }>>().toEqualTypeOf<MCPProgress>()
  type Update = Extract<MCPProgress, { status: 'progress' }>
  type Terminal = Extract<MCPProgress, { status: 'completed' | 'failed' }>
  expectTypeOf<Update['progress']>().toEqualTypeOf<number>()
  expectTypeOf<Omit<Update, 'progress'>>().not.toExtend<MCPProgress>()
  expectTypeOf<Terminal['elapsedTimeMs']>().toEqualTypeOf<number>()
  expectTypeOf<Omit<Terminal, 'elapsedTimeMs'>>().not.toExtend<MCPProgress>()
})

test('mixed agent, shell and hook updates stay with their parent and out of model input', () => {
  const parentToolUseID = 'agent-call'
  const prompt = createUserMessage({ content: 'Inspect two files' })
  const agent = createProgressMessage({
    parentToolUseID, toolUseID: 'agent-step',
    data: {
      type: 'agent_progress', agentId: createAgentId(), prompt: 'Read',
      message: createAssistantMessage({ content: [
        { type: 'tool_use', name: 'Read', id: 'a', input: { file_path: 'a' } },
        { type: 'tool_use', name: 'Read', id: 'b', input: { file_path: 'b' } },
      ] }),
    },
  })
  const hook = createProgressMessage({
    parentToolUseID, toolUseID: 'hook',
    data: { type: 'hook_progress', hookEvent: 'PreToolUse', hookName: 'prepare', command: 'prepare' },
  })
  const output = { output: 'line', fullOutput: 'line', elapsedTimeSeconds: 1, totalLines: 1 }
  const bash = createProgressMessage<ShellProgress>({
    parentToolUseID, toolUseID: 'bash-step', data: { type: 'bash_progress', ...output },
  })
  const powershell = createProgressMessage<ShellProgress>({
    parentToolUseID, toolUseID: 'ps-step',
    data: { type: 'powershell_progress', ...output, totalBytes: 4 },
  })
  const messages = [prompt, agent, bash, hook, powershell]
  const lookups = buildMessageLookups(normalizeMessages(messages), messages)
  const updates = filterToolProgressMessages(lookups.progressMessagesByToolUseID.get(parentToolUseID) ?? [])
  expectTypeOf(updates).toEqualTypeOf<ProgressMessage<ToolProgressData>[]>()
  expect(updates.map(update => update.toolUseID)).toEqual(['agent-step', 'bash-step', 'ps-step'])
  expect(lookups.inProgressHookCounts.get(parentToolUseID)?.get('PreToolUse')).toBe(1)
  expect(buildSubagentLookups([agent.data]).inProgressToolUseIDs).toEqual(new Set(['a', 'b']))
  expect(normalizeMessagesForAPI(messages)).toEqual(normalizeMessagesForAPI([prompt]))
})
