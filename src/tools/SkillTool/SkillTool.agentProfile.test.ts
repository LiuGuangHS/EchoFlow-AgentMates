import { afterEach, expect, test } from 'bun:test'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import type { QueuedCommand } from '../../types/textInputTypes.js'
import { getAgentProfile, setAgentProfile } from '../../utils/agentProfile.js'
import { createAttachmentMessage, getQueuedCommandAttachments } from '../../utils/attachments.js'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import { SkillTool } from './SkillTool.js'

const originalProfile = getAgentProfile()
afterEach(() => setAgentProfile(originalProfile))

const promptOptions: Parameters<typeof SkillTool.prompt>[0] = {
  agents: [],
  tools: [],
  getToolPermissionContext: async () => getEmptyToolPermissionContext(),
}

function validateSelection(skill: string, messages: ToolUseContext['messages']) {
  if (!SkillTool.validateInput) throw new Error('SkillTool must validate skill selection')
  return SkillTool.validateInput({ skill }, {
    ...createToolUseContext(getDefaultAppState()),
    messages,
    getAppState() { throw new Error('must not discover commands') },
  })
}

test('standard Skill distinguishes execution from reviewing a command', async () => {
  setAgentProfile('standard')
  const prompt = await SkillTool.prompt(promptOptions)
  expect(prompt).toContain('explain, review, or edit')
  expect(prompt).toContain('ALREADY been loaded')
  expect(prompt).not.toContain('BLOCKING REQUIREMENT')
})

test('lean Skill schema describes explicit invocation without discovery instructions', async () => {
  setAgentProfile('lean')
  const prompt = await SkillTool.prompt(promptOptions)
  expect(prompt).toContain('explicitly selected')
  expect(prompt).not.toContain('BLOCKING REQUIREMENT')
  expect(prompt).not.toContain('Available skills are listed')
})

test('lean rejects an unrequested model skill before reading registries or MCP state', async () => {
  setAgentProfile('lean')
  const result = await validateSelection('unrequested', [
    createUserMessage({ content: 'Fix the failing test' }),
  ])
  expect(result.result).toBe(false)
  if (result.result === false) {
    expect(result.errorCode).toBe(7)
    expect(result.message).toContain('explicit user skill selection')
  }
})

test('lean honors a skill selection the user sends while the turn is running, but not one from a system source', async () => {
  setAgentProfile('lean')
  const midTurnErrorCode = async (command: Partial<QueuedCommand>) => {
    const [attachment] = await getQueuedCommandAttachments([{
      mode: 'prompt', value: 'Use the Skill tool with skill: "fixture-skill" for this request.', ...command,
    }])
    if (attachment?.type !== 'queued_command') throw new Error('Expected a queued command attachment')
    const result = await validateSelection('fixture-skill', [
      createUserMessage({ content: 'Fix the failing test' }),
      createAssistantMessage({ content: [{ type: 'tool_use', id: 'slow', name: 'Bash', input: { command: 'sleep 3' } }] }),
      createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'slow', content: 'slept' }] }),
      createAttachmentMessage(attachment),
    ])
    return result.result === false ? result.errorCode : undefined
  }
  // An accepted request continues to the local skill registry, whose availability checks need a credential.
  const savedKey = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = 'fixture-skill-tool-key'
  try {
    expect(await midTurnErrorCode({})).not.toBe(7)
    expect(await midTurnErrorCode({ mode: 'task-notification' })).toBe(7)
    expect(await midTurnErrorCode({
      origin: { kind: 'channel', server: 'session-collaboration' },
    })).toBe(7)
  } finally {
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = savedKey
  }
})
