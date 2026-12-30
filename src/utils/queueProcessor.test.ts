import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { createToolUseContext } from '../../tests/fixtures/toolUseContext.js'
import { getInvokedSkills, getPromptId, setPromptId } from '../bootstrap/state.js'
import config from '../commands/config/index.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { createWorkflowCommand } from '../tools/WorkflowTool/createWorkflowCommand.js'
import type { Command } from '../types/command.js'
import { asAgentId } from '../types/ids.js'
import type { Message } from '../types/message.js'
import type { QueuedCommand } from '../types/textInputTypes.js'
import { handlePromptSubmit, type HandlePromptSubmitParams } from './handlePromptSubmit.js'
import {
  enqueue,
  enqueuePendingNotification,
  getCommandQueue,
  resetCommandQueue,
} from './messageQueueManager.js'
import { QueryGuard } from './QueryGuard.js'
import { processQueueIfReady } from './queueProcessor.js'

const sandbox = mkdtempSync(join(tmpdir(), 'repl-queue-'))
const env = createSandboxedTestEnvironment(sandbox, {
  PATH: process.env.PATH!,
  ANTHROPIC_API_KEY: 'offline-repl-fixture',
  CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
  CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1',
  CLAUDE_CODE_DISABLE_WORKFLOWS: '0',
})
const previous = Object.keys(env).map(key => [key, process.env[key]] as const)
const invoked = new Map(getInvokedSkills())
const promptId = getPromptId()
Object.assign(process.env, env)
const offline = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))

afterEach(() => {
  resetCommandQueue()
  setPromptId(promptId)
  getInvokedSkills().clear()
  for (const [key, skill] of invoked) getInvokedSkills().set(key, skill)
})

afterAll(() => {
  offline.mockRestore()
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(sandbox, { recursive: true, force: true })
})

const quote = { type: 'text', text: '引用的用户消息' } as const
const slash = { type: 'text', text: '/audit 检查代码' } as const
const image = { type: 'image', source: { type: 'url', url: 'https://fixture.invalid/image' } } as const

function repl() {
  const audit = createWorkflowCommand({
    name: 'audit', description: 'Check code', source: 'projectSettings', script: '',
  })
  if (audit.type !== 'prompt') throw new Error('Expected a workflow prompt')
  const prepare = spyOn(audit, 'getPromptForCommand')
  const review = mock(async (args: string) => [{ type: 'text' as const, text: 'Review ' + args }])
  const commands: Command[] = [audit, config, {
    name: 'review', type: 'prompt', description: 'Review', progressMessage: 'Reviewing',
    source: 'projectSettings', contentLength: 12, allowedTools: ['Read'], getPromptForCommand: review,
  }]
  const context = createToolUseContext(getDefaultAppState(), { commands, isNonInteractiveSession: false })
  const turns: { messages: Message[], shouldQuery: boolean, allowedTools: string[] }[] = []
  const params: HandlePromptSubmitParams = {
    commands, queryGuard: new QueryGuard(), messages: [], mainLoopModel: 'fixture-model',
    querySource: 'repl_main_thread', ideSelection: undefined, setAppState: context.setAppState,
    helpers: { setCursorOffset: mock(), clearBuffer: mock(), resetHistory: mock() },
    onInputChange: mock(), setPastedContents: mock(), setToolJSX: mock(),
    setUserInputOnProcessing: mock(), setAbortController: mock(),
    getToolUseContext: () => ({
      ...context, options: { ...context.options, theme: 'dark', ideInstallationStatus: null },
      setMessages: mock(), onChangeAPIKey: mock(),
    }),
    onQuery: async (messages, _controller, shouldQuery, allowedTools) => {
      turns.push({ messages, shouldQuery, allowedTools })
    },
  }
  async function nextTurn() {
    let pending: Promise<void> | undefined
    const result = processQueueIfReady({
      executeInput(queuedCommands) {
        pending = handlePromptSubmit({ ...params, queuedCommands })
        return pending
      },
    })
    expect(result.processed).toBe(true)
    expect(params.queryGuard.isActive).toBe(true)
    await pending
    expect(params.queryGuard.isActive).toBe(false)
    expect(turns).toHaveLength(1)
    return turns.pop()!
  }
  return { params, prepare, review, nextTurn }
}

test('a queued workflow owns one REPL turn with the preceding quote and image', async () => {
  const { params, prepare, nextTurn } = repl()
  await handlePromptSubmit({ ...params, input: '检查代码 /audit', isExternalLoading: true })
  enqueue({ mode: 'prompt', value: [quote, image, slash] })
  enqueue({ mode: 'prompt', value: 'after' })

  const ordinary = await nextTurn()
  expect(prepare).not.toHaveBeenCalled()
  expect(ordinary.messages).toMatchObject([
    { message: { content: '检查代码 /audit' } },
    { message: { content: 'after' } },
  ])
  const workflow = await nextTurn()
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(prepare.mock.calls[0]?.[0]).toBe('检查代码')
  expect(workflow.allowedTools).toEqual([])
  expect(workflow.messages).toContainEqual(expect.objectContaining({
    isMeta: true,
    message: expect.objectContaining({
      content: [quote, image, { type: 'text', text: expect.stringContaining('Run the saved workflow "audit"') }],
    }),
  }))
  expect(getCommandQueue()).toEqual([])
})

test('a slash in earlier context, before an image or after whitespace stays in the prompt batch', async () => {
  const { prepare, nextTurn } = repl()
  const values = [[slash, quote], [slash, image], [{ type: 'text' as const, text: ' /audit' }]]
  for (const value of values) enqueue({ mode: 'prompt', value })
  const turn = await nextTurn()
  expect(turn.messages).toMatchObject(values.map(content => ({ message: { content } })))
  expect(prepare).not.toHaveBeenCalled()
  expect(getCommandQueue()).toEqual([])
})

test('skipped and synthetic inputs cannot invoke a skill or grant its tools', async () => {
  const { review, nextTurn } = repl()
  enqueue({ mode: 'prompt', value: '/review', isSynthetic: true })
  enqueue({ mode: 'prompt', value: '/review remote', isSynthetic: true, bridgeOrigin: true, skipSlashCommands: true })
  enqueue({ mode: 'prompt', value: [quote, { type: 'text', text: '/review' }], skipSlashCommands: true })
  enqueuePendingNotification({ mode: 'prompt', value: '/review', isMeta: true, skipSlashCommands: true })
  const turn = await nextTurn()
  expect(turn.allowedTools).toEqual([])
  expect(review).not.toHaveBeenCalled()
  expect(turn.messages).toMatchObject([
    { message: { content: '/review' } },
    { message: { content: '/review remote' } },
    { message: { content: [quote, { type: 'text', text: '/review' }] } },
    { isMeta: true, message: { content: '/review' } },
  ])
  expect(getCommandQueue()).toEqual([])
})

test('task output stays literal while a scheduled prompt can still run its own skill', async () => {
  const { params, review, nextTurn } = repl()
  enqueuePendingNotification({ mode: 'task-notification', value: '/review result' })
  enqueuePendingNotification({ mode: 'prompt', value: '/review job', isMeta: true, workload: 'cron' })
  const notice = await nextTurn()
  expect(notice.allowedTools).toEqual([])
  expect(notice.messages).toMatchObject([
    { origin: { kind: 'task-notification' }, message: { content: '/review result' } },
  ])
  expect(review).not.toHaveBeenCalled()
  const scheduled = nextTurn()
  expect(params.queryGuard.isActive).toBe(true)
  enqueuePendingNotification({
    mode: 'prompt', value: '/review finished', isMeta: true, skipSlashCommands: true,
  })
  expect((await scheduled).allowedTools).toEqual(['Read'])
  expect(review.mock.calls[0]?.[0]).toBe('job')
  const completion = await nextTurn()
  expect(completion.allowedTools).toEqual([])
  expect(completion.messages).toMatchObject([
    { isMeta: true, message: { content: '/review finished' } },
  ])
  expect(review).toHaveBeenCalledTimes(1)
  expect(getCommandQueue()).toEqual([])
})

test('the REPL bridge checks each remote command without sharing its decision with another prompt', async () => {
  const { review, nextTurn } = repl()
  const bridge = { mode: 'prompt', bridgeOrigin: true, skipSlashCommands: true } as const
  enqueue({ ...bridge, value: '/config' })
  enqueue({ mode: 'prompt', value: 'ordinary' })
  enqueue({ ...bridge, value: [quote, { type: 'text', text: '/review' }] })
  enqueue({ ...bridge, value: '/unknown' })
  const blocked = await nextTurn()
  expect(blocked.shouldQuery).toBe(false)
  expect(JSON.stringify(blocked.messages)).toContain("isn't available over Remote Control")
  expect((await nextTurn()).allowedTools).toEqual([])
  expect(review).not.toHaveBeenCalled()
  expect((await nextTurn()).allowedTools).toEqual(['Read'])
  expect(review).toHaveBeenCalledTimes(1)
  const unknown = await nextTurn()
  expect(unknown.shouldQuery).toBe(true)
  expect(unknown.messages).toMatchObject([{ message: { content: '/unknown' } }])
  expect(getCommandQueue()).toEqual([])
})

test('priority, bash isolation and batched notifications respect the target agent', () => {
  const agentId = asAgentId('child')
  enqueuePendingNotification({ mode: 'task-notification', value: 'child', priority: 'now', agentId })
  enqueuePendingNotification({ mode: 'task-notification', value: 'first' })
  enqueue({ mode: 'prompt', value: [image, slash] })
  enqueue({ mode: 'prompt', value: 'ordinary' })
  enqueue({ mode: 'bash', value: 'one', priority: 'now' })
  enqueue({ mode: 'bash', value: 'two' })
  const batches: QueuedCommand['value'][][] = []
  const executeInput = async (commands: QueuedCommand[]) => {
    batches.push(commands.map(command => command.value))
  }
  expect(processQueueIfReady({ executeInput }).processed).toBe(true)
  enqueuePendingNotification({ mode: 'task-notification', value: 'second' })
  for (let index = 0; index < 4; index++) {
    expect(processQueueIfReady({ executeInput }).processed).toBe(true)
  }
  expect(batches).toEqual([['one'], [[image, slash]], ['ordinary'], ['two'], ['first', 'second']])
  expect(processQueueIfReady({ executeInput }).processed).toBe(false)
  expect(getCommandQueue()).toMatchObject([{ value: 'child', agentId }])
})
