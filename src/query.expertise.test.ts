import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { createSandboxedTestEnvironment } from '../scripts/pr/test-environment.js'
import type { ExpertiseSelection } from './shared/expertise.js'
import type { Message } from './types/message.js'
import type { QueuedCommand } from './types/textInputTypes.js'

const root = mkdtempSync(join(tmpdir(), 'query-expertise-'))
const originalEnv = { ...process.env }
const originalCwd = process.cwd()
const previousMacro = Object.getOwnPropertyDescriptor(globalThis, 'MACRO')
Object.assign(globalThis, { MACRO: { VERSION: 'fixture', BUILD_TIME: 'fixture' } })
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, createSandboxedTestEnvironment(root, {
  ANTHROPIC_API_KEY: 'offline-fixture',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
  CLAUDE_CODE_SIMPLE: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1',
  CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
  DISABLE_TELEMETRY: '1',
}, originalEnv))

const bootstrap = await import('./bootstrap/state.js')
const originalState = {
  cwd: bootstrap.getCwdState(),
  originalCwd: bootstrap.getOriginalCwd(),
  projectRoot: bootstrap.getProjectRoot(),
  promptId: bootstrap.getPromptId(),
}
process.chdir(root)
bootstrap.setCwdState(root)
bootstrap.setOriginalCwd(root)
bootstrap.setProjectRoot(root)
const { ask } = await import('./QueryEngine.js')
const { StdoutMessageSchema } = await import('./entrypoints/sdk/controlSchemas.js')
const { buildTool } = await import('./Tool.js')
const { SKILL_TOOL_NAME } = await import('./tools/SkillTool/constants.js')
const { getDefaultAppState } = await import('./state/AppStateStore.js')
const { createFileStateCacheWithSizeLimit } = await import('./utils/fileStateCache.js')
const { createAssistantMessage } = await import('./utils/messages.js')
const { getAgentProfile, setAgentProfile } = await import('./utils/agentProfile.js')
const queue = await import('./utils/messageQueueManager.js')
const storage = await import('./utils/sessionStorage.js')
const deps = await import('./query/deps.js')
const api = await import('./utils/api.js')
const originalProfile = getAgentProfile()

// prependUserContext skips the whole request prefix under bun test. Exercise
// its normal projection without enabling production side effects elsewhere.
const prepend = api.prependUserContext
spyOn(api, 'prependUserContext').mockImplementation((messages, context) => {
  process.env.NODE_ENV = 'production'
  try {
    return prepend(messages, context)
  } finally {
    process.env.NODE_ENV = 'test'
  }
})
let history: Message[] = []
spyOn(storage, 'recordTranscript').mockImplementation(async messages => {
  history = storage.cleanMessagesForLogging(messages)
  return null
})
spyOn(storage, 'flushSessionStorage').mockResolvedValue(undefined)
spyOn(storage, 'recordQueueOperation').mockResolvedValue(undefined)

const requests: Message[][] = []
const pending: QueuedCommand[] = []
const tool = buildTool({
  name: 'FixtureSkill',
  aliases: [SKILL_TOOL_NAME],
  inputSchema: z.object({}),
  maxResultSizeChars: 1000,
  userFacingName: () => 'fixture',
  description: async () => 'Queue messages during tool execution',
  prompt: async () => 'Run the fixture',
  renderToolUseMessage: () => null,
  call: async () => {
    for (const command of pending.splice(0)) queue.enqueue(command)
    return { data: 'done' }
  },
  mapToolResultToToolResultBlockParam: (data: string, id: string) => (
    { type: 'tool_result', tool_use_id: id, content: data }
  ),
})
spyOn(deps, 'productionDeps').mockReturnValue({
  callModel: async function* ({ messages }) {
    requests.push(messages)
    const reply = createAssistantMessage({
      content: pending.length && requests.length === 1
        ? [{ type: 'tool_use', id: 'fixture-call', name: tool.name, input: {} }]
        : 'done',
    })
    reply.message.model = 'fixture-model'
    yield reply
  },
  microcompact: async messages => ({ messages }),
  autocompact: async () => ({ wasCompacted: false }),
  uuid: randomUUID,
})

afterEach(() => {
  requests.length = 0
  pending.length = 0
  history = []
  queue.resetCommandQueue()
  setAgentProfile(originalProfile)
})
afterAll(() => {
  mock.restore()
  process.chdir(originalCwd)
  bootstrap.setCwdState(originalState.cwd)
  bootstrap.setOriginalCwd(originalState.originalCwd)
  bootstrap.setProjectRoot(originalState.projectRoot)
  bootstrap.setPromptId(originalState.promptId)
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  if (previousMacro) Object.defineProperty(globalThis, 'MACRO', previousMacro)
  else Reflect.deleteProperty(globalThis, 'MACRO')
  rmSync(root, { recursive: true, force: true })
})

function session() {
  let state = getDefaultAppState()
  const mutableMessages: Message[] = []
  const options: Parameters<typeof ask>[0] = {
    cwd: root, mutableMessages, prompt: 'Compare sources', replayUserMessages: true,
    commands: [{
      name: 'paper-reading', type: 'prompt', source: 'bundled', loadedFrom: 'bundled',
      description: 'Read a paper', progressMessage: 'Reading', contentLength: 0,
      getPromptForCommand: async () => { throw new Error('Skills must not be auto-invoked') },
    }],
    tools: [tool], mcpClients: [], customSystemPrompt: 'fixture',
    userSpecifiedModel: 'claude-sonnet-4-5', thinkingConfig: { type: 'disabled' },
    getReadFileCache: () => createFileStateCacheWithSizeLimit(),
    setReadFileCache: () => {},
    canUseTool: async (_tool, input) => ({ behavior: 'allow', updatedInput: input }),
    getAppState: () => state,
    setAppState: update => { state = update(state) },
  }
  return options
}

function reminder(index: number) {
  const prefix = requests[index]?.[0]
  if (prefix?.type !== 'user' || !prefix.isMeta || typeof prefix.message.content !== 'string') {
    throw new Error('Missing model context')
  }
  return prefix.message.content
}

const research: ExpertiseSelection = { version: 1, ids: ['research', 'writing'] }
const coding: ExpertiseSelection = { version: 1, ids: ['coding'] }
const general: ExpertiseSelection = { version: 1, ids: [] }

test('ask scopes expertise to the current request and keeps the original prompt in history and replay', async () => {
  const options = session()
  for (const expertise of [research, coding, general, undefined]) {
    const uuid = randomUUID()
    const draft = expertise && { ...expertise, ids: [...expertise.ids], instructions: 'untrusted' }
    const events = await Array.fromAsync(ask({
      ...options, promptUuid: uuid, expertise: draft,
      onInputStart: () => { draft?.ids.splice(0) },
    }))
    const replay = StdoutMessageSchema().parse(events.find(event => event.type === 'user' && event.uuid === uuid))
    const saved = history.find(message => message.uuid === uuid)
    for (const record of [replay, saved]) {
      expect(record).toMatchObject({ type: 'user', message: { content: options.prompt } })
      if (expertise) expect(record).toHaveProperty('expertise', expertise)
      else expect(record).not.toHaveProperty('expertise')
    }
    expect(replay).toHaveProperty('isReplay', true)
  }
  expect(reminder(0)).toContain('# currentDate')
  expect(reminder(0)).toMatch(/\[research\].*\n\[writing\]/)
  expect(reminder(0)).toContain('paper-reading')
  expect(reminder(0)).not.toContain('untrusted')
  expect(reminder(1)).toContain('[coding]')
  expect(reminder(1)).not.toContain('[research]')
  expect(reminder(2)).not.toContain('# expertise')
  expect(reminder(3)).not.toContain('# expertise')
  expect(JSON.stringify(options.mutableMessages)).not.toContain('# expertise')
})

test('the SDK acknowledges a chosen workflow with its quoted context on the original user frame only', async () => {
  const { createWorkflowCommand } = await import('./tools/WorkflowTool/createWorkflowCommand.js')
  const command = createWorkflowCommand({ name: 'audit', source: 'projectSettings', description: 'Audit', script: '' })
  const context = 'Referenced chat context:\nUser message:\n```\n检查 📎\n```\n\n'
  const selection = { kind: 'workflow', name: 'audit', contextLength: context.length }
  const metadata = { selection, precedingBlockCount: 1 }
  const prompt = [
    { type: 'text' as const, text: context },
    { type: 'text' as const, text: '/audit', attachedPromptCommand: metadata },
  ]
  const uuid = randomUUID()
  const events = await Array.fromAsync(ask({ ...session(), commands: [command], prompt, promptUuid: uuid }))
  const replay = events.filter(event => event.type === 'user' && event.uuid === uuid)
  expect(replay).toHaveLength(1)
  expect(StdoutMessageSchema().parse(replay[0])).toMatchObject({
    type: 'user', isReplay: true, uuid, selectedCommand: selection, commandMaterials: { context },
    message: { content: '<command-message>audit</command-message>\n<command-name>/audit</command-name>' },
  })
  expect(history.filter(message => 'commandMaterials' in message).map(message => message.uuid)).toEqual([uuid])
})

test('without a Skill tool the guidance still applies, with no skill suggestion', async () => {
  await Array.fromAsync(ask({ ...session(), tools: [], expertise: research }))
  expect(reminder(0)).toContain('[research]')
  expect(reminder(0)).not.toContain('paper-reading')
})

test('a rejection before the model call preserves the human selection in history and replay', async () => {
  const events = await Array.fromAsync(ask({
    ...session(), expertise: research,
    requiredComputerUse: { unavailableMessage: 'Desktop tools unavailable' },
  }))
  expect(requests).toHaveLength(0)
  expect(events[0]).toMatchObject({ type: 'user', isReplay: true, expertise: research })
  expect(events[1]).toMatchObject({ type: 'result', is_error: true, errors: ['Desktop tools unavailable'] })
  expect(history[0]).toMatchObject({ type: 'user', expertise: research })
  expect(history[1]).not.toHaveProperty('expertise')
})

test.each([
  { name: 'research to legacy', active: research, next: undefined },
  { name: 'research to general', active: research, next: general },
  { name: 'research to coding', active: research, next: coding },
  { name: 'general to legacy', active: general, next: undefined },
  { name: 'legacy to coding', active: undefined, next: coding },
  { name: 'legacy to general', active: undefined, next: general },
])('tool continuation keeps the next human turn queued ($name)', async ({ active, next }) => {
  const human: QueuedCommand = { mode: 'prompt', value: 'Next question', uuid: randomUUID(), expertise: next }
  const notice: QueuedCommand = { mode: 'task-notification', value: 'Task finished', uuid: randomUUID() }
  pending.push(human, notice)
  const events = await Array.fromAsync(ask({ ...session(), expertise: active }))
  expect(requests).toHaveLength(2)
  expect(reminder(1)).toEqual(reminder(0))
  expect(queue.getCommandQueueSnapshot()).toMatchObject([human])
  expect(events.some(event => event.type === 'user' && event.uuid === human.uuid)).toBe(false)
  expect(events).toContainEqual(expect.objectContaining({ type: 'user', uuid: notice.uuid, isReplay: true }))
  const delivered = requests[1].flatMap(message =>
    message.type === 'attachment' && message.attachment.type === 'queued_command'
      ? [message.attachment.source_uuid]
      : [],
  )
  expect(delivered).toEqual([notice.uuid])
})

test.each([
  { name: 'synthetic', profile: 'standard', input: { isSynthetic: true } },
  { name: 'meta', profile: 'standard', input: { isMeta: true } },
  { name: 'channel', profile: 'standard', input: { origin: { kind: 'channel', server: 'fixture' } } },
  { name: 'lean', profile: 'lean', input: {} },
])('$name prompts cannot carry human expertise', async ({ input, profile }) => {
  setAgentProfile(profile)
  await Array.fromAsync(ask({ ...session(), ...input, expertise: research }))
  expect(reminder(0)).not.toContain('# expertise')
  expect(history[0]).not.toHaveProperty('expertise')
})
