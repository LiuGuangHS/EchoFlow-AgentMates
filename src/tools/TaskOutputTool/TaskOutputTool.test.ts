import { expect, mock, spyOn, test } from 'bun:test'
import { createToolUseContext, loadToolCaller } from '../../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { createTaskStateBase, generateTaskId } from '../../Task.js'
import type { RemoteAgentTaskState } from '../../tasks/RemoteAgentTask/RemoteAgentTask.js'
import * as output from '../../utils/task/diskOutput.js'
import { generateTaskAttachments } from '../../utils/task/framework.js'
import { TaskOutputTool } from './TaskOutputTool.js'

function remote(): RemoteAgentTaskState {
  return {
    ...createTaskStateBase(generateTaskId('remote_agent'), 'remote_agent', 'Review'),
    type: 'remote_agent', status: 'running', remoteTaskType: 'remote-agent',
    sessionId: 'session_first', title: 'Review', command: 'Inspect changes',
    pollStartedAt: 1, log: [], todoList: [],
  }
}

const history = 'private historical plan body'

test('background polling skips both formats of restored plan output but tracks normal remote output', async () => {
  const legacy = remote()
  legacy.remoteTaskType = 'ultraplan'
  const current = remote()
  current.isUltraplan = true
  const ordinary = remote()
  const tasks = { [legacy.id]: legacy, [current.id]: current, [ordinary.id]: ordinary }
  using read = spyOn(output, 'getTaskOutputDelta').mockResolvedValue({ content: history, newOffset: history.length })

  const result = await generateTaskAttachments({ ...getDefaultAppState(), tasks })
  expect(read.mock.calls).toEqual([[ordinary.id, ordinary.outputOffset]])
  expect(result.updatedTaskOffsets).toEqual({ [ordinary.id]: history.length })
  expect(result.attachments).toEqual([])
})

for (const [status, block, expected] of [
  ['running', false, 'not_ready'],
  ['pending', true, 'timeout'],
  ['completed', false, 'success'],
  ['failed', true, 'success'],
] as const) {
  test(`TaskOutput hides historical Ultraplan data for ${status} tasks (${expected})`, async () => {
    const callTool = await loadToolCaller()
    const task = remote()
    task.status = status
    task.command = task.description = history
    // Older sidecars and newer ones can identify a plan by different fields.
    if (block) task.remoteTaskType = 'ultraplan'
    else task.isUltraplan = true
    const context = createToolUseContext({ ...getDefaultAppState(), tasks: { [task.id]: task } })
    const onProgress = mock()
    try {
      await output.writeTaskOutput(task.id, history)
      using read = spyOn(output, 'getTaskOutput')
      const { data } = await callTool(TaskOutputTool,
        { task_id: task.id, block, timeout: 0 }, context, { onProgress })
      const result = TaskOutputTool.mapToolResultToToolResultBlockParam(data, 'read')
      expect(result.content).toContain(`<status>${status}</status>`)
      expect(result.content).not.toContain('<output>')
      expect(data).toMatchObject({
        retrieval_status: expected, task: { task_id: task.id, task_type: task.type, status, output: '' },
      })
      expect(data.task?.prompt).toBeUndefined()
      expect(JSON.stringify([data, result, onProgress.mock.calls])).not.toContain(history)
      expect(context.getAppState().tasks[task.id]?.notified).toBe(expected === 'success')
      expect(read).not.toHaveBeenCalled()
      expect(await output.getTaskOutput(task.id)).toBe(history)
    } finally {
      await output.cleanupTaskOutput(task.id)
    }
  })
}

test('a waiting Ultraplan read cannot consume a replacement session at the same task ID', async () => {
  const callTool = await loadToolCaller()
  const task = remote()
  const plan = { ...task, isUltraplan: true }
  const context = createToolUseContext({ ...getDefaultAppState(), tasks: { [task.id]: plan } })
  using read = spyOn(output, 'getTaskOutput').mockResolvedValue(history)
  const { data } = await callTool(TaskOutputTool, { task_id: task.id, block: true, timeout: 1000 }, context, {
    onProgress() {
      context.setAppState(prev => ({
        ...prev, tasks: { [task.id]: { ...task, sessionId: 'session_next', status: 'completed' } },
      }))
    },
  })
  expect(data).toEqual({ retrieval_status: 'timeout', task: null })
  expect(context.getAppState().tasks[task.id]?.notified).toBe(false)
  expect(read).not.toHaveBeenCalled()
})

test('ordinary remote tasks retain their prompt, output and completion status', async () => {
  const callTool = await loadToolCaller()
  const task = remote()
  task.status = 'completed'
  const context = createToolUseContext({ ...getDefaultAppState(), tasks: { [task.id]: task } })
  try {
    await output.writeTaskOutput(task.id, 'Review result')
    const { data } = await callTool(TaskOutputTool, { task_id: task.id, block: true, timeout: 1000 }, context)
    expect(data).toMatchObject({
      retrieval_status: 'success', task: { prompt: task.command, output: 'Review result', description: 'Review' },
    })
    expect(TaskOutputTool.mapToolResultToToolResultBlockParam(data, 'read').content)
      .toContain('<output>\nReview result\n</output>')
    expect(context.getAppState().tasks[task.id]?.notified).toBe(true)
  } finally {
    await output.cleanupTaskOutput(task.id)
  }
})
