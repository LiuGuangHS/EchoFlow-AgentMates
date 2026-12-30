import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createToolUseContext, loadToolCaller } from '../../../tests/fixtures/toolUseContext.js'
import { clearInvokedSkillsForAgent, getInvokedSkillsForAgent, getSessionId } from '../../bootstrap/state.js'
import * as commands from '../../commands.js'
import * as skillSearch from '../../services/skillSearch/runtime.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import type { QueuedCommand } from '../../types/textInputTypes.js'
import { runWithAgentContext } from '../../utils/agentContext.js'
import { getAgentProfile, setAgentProfile } from '../../utils/agentProfile.js'
import { createAttachmentMessage, getQueuedCommandAttachments } from '../../utils/attachments.js'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import * as usage from '../../utils/suggestions/skillUsageTracking.js'
import { createAgentId } from '../../utils/uuid.js'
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

const remoteInput = { skill: ' /_canonical_review ', args: 'example' }
const skillDir = join(tmpdir(), 'remote-review')

function remoteReview() {
  const content = [
    '---', 'name: review', '---',
    'Read ${CLAUDE_SKILL_DIR}/notes for ${CLAUDE_SESSION_ID}. Keep $ARGUMENTS literal.',
  ].join('\n')
  return {
    slug: 'review',
    meta: { url: 'https://fixture.invalid/review' },
    loader: {
      loadRemoteSkill: mock(async (_slug: string, _url: string) => ({
        skillPath: join(skillDir, 'SKILL.md'), content,
        cacheHit: true, latencyMs: 2, fileCount: 1, totalBytes: content.length, fetchMethod: 'cache',
      })),
    },
    telemetry: { logRemoteSkillLoaded: mock(() => {}) },
  }
}

test('standard Skill rechecks discovery after approval even with an explicit allow rule', async () => {
  setAgentProfile('standard')
  using registry = spyOn(commands, 'getCommands').mockResolvedValue([])
  const remote = remoteReview()
  const expired = { ...remote, meta: undefined }
  using lookup = spyOn(skillSearch, 'getRemoteSkill').mockReturnValue(expired)
  const ctx = createToolUseContext(getDefaultAppState())
  ctx.setAppState(state => ({
    ...state,
    toolPermissionContext: {
      ...state.toolPermissionContext,
      alwaysAllowRules: { projectSettings: ['Skill(_canonical_review)'] },
    },
  }))
  expect(await SkillTool.validateInput?.(remoteInput, ctx)).toMatchObject({ result: false, errorCode: 6 })
  expect(await SkillTool.checkPermissions(remoteInput, ctx)).toMatchObject({
    behavior: 'deny', decisionReason: { type: 'other' },
  })
  lookup.mockReturnValue(remote)
  expect(await SkillTool.validateInput?.(remoteInput, ctx)).toEqual({ result: true })
  expect(await SkillTool.checkPermissions(remoteInput, ctx)).toEqual({
    behavior: 'allow', updatedInput: remoteInput,
  })
  lookup.mockReturnValue(expired)
  const callTool = await loadToolCaller()
  await expect(callTool(SkillTool, remoteInput, ctx)).rejects.toThrow('review was not discovered')
  expect(lookup).toHaveBeenLastCalledWith('_canonical_review')
  expect(remote.loader.loadRemoteSkill).not.toHaveBeenCalled()
  expect(remote.telemetry.logRemoteSkillLoaded).not.toHaveBeenCalled()
})

test('standard Skill preserves only the successfully loaded remote body for agent compaction', async () => {
  setAgentProfile('standard')
  const remote = remoteReview()
  remote.loader.loadRemoteSkill.mockRejectedValueOnce(Error('cache unavailable'))
  using lookup = spyOn(skillSearch, 'getRemoteSkill').mockReturnValue(remote)
  using ranking = spyOn(usage, 'recordSkillUsage').mockImplementation(() => {})
  const ctx = createToolUseContext(getDefaultAppState())
  const agentId = createAgentId()
  const callTool = await loadToolCaller()
  const invoke = () => runWithAgentContext({ agentType: 'subagent', agentId }, () =>
    callTool(SkillTool, remoteInput, ctx),
  )
  try {
    await expect(invoke()).rejects.toThrow('Failed to load remote skill review: cache unavailable')
    expect(remote.telemetry.logRemoteSkillLoaded).toHaveBeenCalledWith({
      slug: 'review', urlScheme: 'https', cacheHit: false, latencyMs: 0, error: 'cache unavailable',
    })
    expect(ranking).not.toHaveBeenCalled()
    expect(getInvokedSkillsForAgent(agentId).size).toBe(0)

    const result = await invoke()
    const dir = skillDir.replaceAll('\\', '/')
    const content = `Base directory for this skill: ${dir}\n\nRead ${dir}/notes for ${getSessionId()}. Keep $ARGUMENTS literal.`
    expect(remote.loader.loadRemoteSkill).toHaveBeenCalledWith('review', remote.meta.url)
    expect(ranking.mock.calls).toEqual([['_canonical_review']])
    expect(result.newMessages).toMatchObject([{
      type: 'user', isMeta: true, sourceToolUseID: expect.any(String), message: { content },
    }])
    expect([...getInvokedSkillsForAgent(agentId).values()]).toMatchObject([{
      skillName: '_canonical_review', skillPath: join(skillDir, 'SKILL.md'), content, agentId,
    }])
  } finally {
    clearInvokedSkillsForAgent(agentId)
  }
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
