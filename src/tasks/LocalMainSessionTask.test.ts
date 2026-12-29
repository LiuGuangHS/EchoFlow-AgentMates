import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import * as crypto from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeTestSandbox } from '../../scripts/pr/test-environment.js'
import { resetStateForTests, setIsInteractive } from '../bootstrap/state.js'
import type { QueryParams } from '../query.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { generateTaskId, type SetAppState } from '../Task.js'
import type { ToolUseContext } from '../Tool.js'
import { getCommandQueue, resetCommandQueue } from '../utils/messageQueueManager.js'
import { drainSdkEvents, emitTaskTerminatedSdk } from '../utils/sdkEventQueue.js'
import { asSystemPrompt } from '../utils/systemPromptType.js'
import { _clearOutputsForTest, _resetTaskOutputDirForTest } from '../utils/task/diskOutput.js'
import { killAllRunningAgentTasks, markAgentsNotified } from './LocalAgentTask/LocalAgentTask.js'
import { startBackgroundSession } from './LocalMainSessionTask.js'
import { stopTask } from './stopTask.js'

const previousConfig = process.env.CLAUDE_CONFIG_DIR
const directory = mkdtempSync(join(tmpdir(), 'background-query-'))
process.env.CLAUDE_CONFIG_DIR = directory
const originalQuery = { ...await import('../query.js') }

beforeEach(() => {
  resetStateForTests()
  setIsInteractive(false)
  resetCommandQueue()
  drainSdkEvents()
})

afterEach(async () => {
  mock.module('../query.js', () => originalQuery)
  await _clearOutputsForTest()
  resetCommandQueue()
  drainSdkEvents()
  resetStateForTests()
})

afterAll(() => {
  _resetTaskOutputDirForTest()
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  removeTestSandbox(directory, 'background-query')
})

function startTask() {
  const abortController = new AbortController()
  let state = getDefaultAppState()
  const setAppState: SetAppState = update => { state = update(state) }
  const description = 'Background fixture'
  const taskId = startBackgroundSession({
    description,
    messages: [],
    queryParams: {
      querySource: 'repl_main_thread',
      userContext: {},
      systemContext: {},
      systemPrompt: asSystemPrompt([]),
      canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
      toolUseContext: { abortController } as ToolUseContext,
    },
    setAppState,
  })
  return { abortController, description, taskId, getAppState: () => state, setAppState }
}

test('task ID boundaries preserve the prefix and eight-character suffix', async () => {
  mock.module('../query.js', () => ({ ...originalQuery, query: async function* () {} }))
  const randomIndex = spyOn(crypto, 'randomInt').mockImplementation((limit: number) => limit - 1)
  try {
    const { taskId } = startTask()
    const agentId = generateTaskId('local_agent')
    randomIndex.mockImplementation(() => 0)
    expect([taskId, agentId, generateTaskId('local_bash')]).toEqual([
      'szzzzzzzz', 'azzzzzzzz', 'b00000000',
    ])
  } finally {
    randomIndex.mockRestore()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
})

test.each(['completed', 'failed'] as const)('a background query that %s sends one model notification', async status => {
  mock.module('../query.js', () => ({
    ...originalQuery,
    query: async function* () {
      if (status === 'failed') throw new Error('query failed')
    },
  }))

  const { taskId, getAppState } = startTask()
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(getAppState().tasks[taskId]).toMatchObject({ status, notified: true })
  expect(getCommandQueue()).toMatchObject([{
    mode: 'task-notification',
    value: expect.stringContaining(`<status>${status}</status>`),
  }])
  expect(drainSdkEvents()).toMatchObject([{ task_id: taskId, subtype: 'task_started' }])
})

test.each(['before start', 'stream end', 'stream error', 'bulk stop', 'caller cancellation'] as const)(
  'stopping a background session cancels its query and closes the SDK task once (%s)',
  async mode => {
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    let runningSignal: AbortSignal | undefined
    mock.module('../query.js', () => ({
      ...originalQuery,
      query: async function* ({ toolUseContext }: QueryParams) {
        runningSignal = toolUseContext.abortController.signal
        entered.resolve()
        await finish.promise
        if (mode === 'stream error') throw new Error('request cancelled')
      },
    }))

    const { abortController, description, taskId, getAppState, setAppState } = startTask()
    try {
      if (mode !== 'before start') await entered.promise
      if (mode === 'bulk stop') {
        killAllRunningAgentTasks(getAppState().tasks, setAppState)
        markAgentsNotified(taskId, setAppState)
        emitTaskTerminatedSdk(taskId, 'stopped', { summary: description })
      } else if (mode === 'caller cancellation') {
        abortController.abort()
      } else {
        await stopTask(taskId, { getAppState, setAppState })
      }
    } finally {
      finish.resolve()
    }

    await new Promise<void>(resolve => setImmediate(resolve))
    if (mode === 'before start') expect(runningSignal).toBeUndefined()
    else expect(runningSignal?.aborted).toBe(true)
    expect(getAppState().tasks[taskId]).toMatchObject({ status: 'killed', notified: true })
    expect(getCommandQueue()).toHaveLength(0)
    expect(drainSdkEvents()).toMatchObject([
      { task_id: taskId, subtype: 'task_started' },
      { task_id: taskId, subtype: 'task_notification', status: 'stopped', summary: description },
    ])
  },
)
