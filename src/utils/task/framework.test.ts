import { afterEach, beforeEach, expect, expectTypeOf, test } from 'bun:test'
import {
  getSessionId,
  resetStateForTests,
  setIsInteractive,
  switchSession,
} from '../../bootstrap/state.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { createStore } from '../../state/store.js'
import { createTaskStateBase, type TaskType } from '../../Task.js'
import type { InProcessTeammateTaskState } from '../../tasks/InProcessTeammateTask/types.js'
import type { LocalAgentTaskState } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import type { LocalShellTaskState } from '../../tasks/LocalShellTask/guards.js'
import { registerWorkflowTask } from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import type { RemoteAgentTaskState } from '../../tasks/RemoteAgentTask/RemoteAgentTask.js'
import {
  type BackgroundTaskState,
  isBackgroundTask,
  type MonitorMcpTaskState,
  type TaskState,
} from '../../tasks/types.js'
import { asSessionId, type AgentId } from '../../types/ids.js'
import { drainSdkEvents, emitTaskTerminatedSdk } from '../sdkEventQueue.js'
import { createAgentId } from '../uuid.js'
import { _resetTaskOutputDirForTest, getTaskOutputPath } from './diskOutput.js'
import { applyTaskOffsetsAndEvictions, evictTerminalTask, registerTask, updateTaskState } from './framework.js'
import { emitTaskProgress } from './sdkProgress.js'

beforeEach(() => {
  resetStateForTests()
  setIsInteractive(false)
  switchSession(asSessionId('remote-agent-task-started'))
  drainSdkEvents()
})

afterEach(() => {
  _resetTaskOutputDirForTest()
  drainSdkEvents()
  resetStateForTests()
})

test('includes the remote session id in remote Agent start events', () => {
  const store = createStore(getDefaultAppState())
  const task: RemoteAgentTaskState = {
    ...createTaskStateBase('remote-task-1', 'remote_agent', 'Review provider failures', 'remote-tool-1'),
    type: 'remote_agent',
    status: 'running',
    remoteTaskType: 'remote-agent',
    sessionId: 'remote-session-1',
    command: 'Review provider failures',
    title: 'Provider review',
    todoList: [],
    log: [],
    pollStartedAt: Date.now(),
  }

  registerTask(task, store.setState)

  expect(drainSdkEvents()).toContainEqual(expect.objectContaining({
    type: 'system',
    subtype: 'task_started',
    task_id: 'remote-task-1',
    task_type: 'remote_agent',
    remote_session_id: 'remote-session-1',
  }))
})

function makeShellTask(id: string, toolUseId: string, agentId?: AgentId): LocalShellTaskState {
  return {
    ...createTaskStateBase(id, 'local_bash', 'Background work', toolUseId),
    type: 'local_bash',
    status: 'running',
    command: 'echo ready',
    shellCommand: null,
    completionStatusSentInAttachment: false,
    lastReportedTotalLines: 0,
    isBackgrounded: true,
    agentId,
  }
}

test.each(['poll', 'eager'])('%s eviction releases the location only after the task is removed', mode => {
  const store = createStore(getDefaultAppState())
  const shell = makeShellTask('retained-task', 'tool')
  const evict = () => mode === 'poll'
    ? applyTaskOffsetsAndEvictions(store.setState, {}, [shell.id])
    : evictTerminalTask(shell.id, store.setState)
  registerTask(shell, store.setState)
  switchSession(asSessionId('after-clear'))
  evict()
  expect(getTaskOutputPath(shell.id)).toBe(shell.outputFile)
  registerTask({ ...shell, status: 'completed', notified: true }, store.setState)
  evict()
  expect(store.getState().tasks[shell.id]).toBeUndefined()
  expect(getTaskOutputPath(shell.id)).not.toBe(shell.outputFile)
  expect(getTaskOutputPath(shell.id)).toContain('after-clear')
})

function makeAgentTask(
  id: string,
  { toolUseId, ownerAgentId, retain = false }: {
    toolUseId?: string
    ownerAgentId?: string
    retain?: boolean
  },
): LocalAgentTaskState {
  return {
    ...createTaskStateBase(id, 'local_agent', 'Background work', toolUseId),
    type: 'local_agent',
    status: 'running',
    agentId: id,
    ownerAgentId,
    prompt: 'Review provider failures',
    agentType: 'general-purpose',
    retrieved: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
    isBackgrounded: true,
    pendingMessages: [],
    retain,
    diskLoaded: false,
  }
}

test('the task union keeps monitor state distinct and filters by status and foreground', () => {
  expectTypeOf<TaskState['type']>().toEqualTypeOf<TaskType>()
  expectTypeOf<BackgroundTaskState>().toEqualTypeOf<TaskState>()
  expectTypeOf<Extract<TaskState, { type: 'monitor_mcp' }>>().toEqualTypeOf<MonitorMcpTaskState>()
  const store = createStore(getDefaultAppState())
  const task: MonitorMcpTaskState = {
    ...createTaskStateBase('monitor-1', 'monitor_mcp', 'Watch review events'),
    type: 'monitor_mcp',
  }
  registerTask(task, store.setState)
  registerTask({ ...makeShellTask('shell-1', 'tool-1'), isBackgrounded: false }, store.setState)
  expect(Object.values(store.getState().tasks).filter(isBackgroundTask)).toEqual([task])
  updateTaskState(task.id, store.setState, current => ({ ...current, status: 'completed' }))
  expect(Object.values(store.getState().tasks).filter(isBackgroundTask)).toEqual([])
  expect(drainSdkEvents()).toContainEqual(expect.objectContaining({
    subtype: 'task_started',
    task_id: task.id,
    task_type: task.type,
  }))
})

test('emits a task_started event for a main-thread shell task', () => {
  const store = createStore(getDefaultAppState())
  const task = makeShellTask('main-shell-task', 'main-shell-tool')

  registerTask(task, store.setState)

  expect(store.getState().tasks['main-shell-task']).toBe(task)
  expect(drainSdkEvents()).toContainEqual(expect.objectContaining({
    type: 'system',
    subtype: 'task_started',
    task_id: 'main-shell-task',
    tool_use_id: 'main-shell-tool',
    task_type: 'local_bash',
  }))
})

test('does not expose a subagent-owned shell task as a session background task', () => {
  const store = createStore(getDefaultAppState())
  const task = makeShellTask('subagent-shell-task', 'subagent-shell-tool', createAgentId())

  registerTask(task, store.setState)

  expect(store.getState().tasks['subagent-shell-task']).toBe(task)
  expect(drainSdkEvents()).toEqual([])
})

test('still exposes a local agent task in the session activity stream', () => {
  const store = createStore(getDefaultAppState())
  const task = makeAgentTask('subagent-task', { toolUseId: 'agent-tool' })

  registerTask(task, store.setState)

  const [event] = drainSdkEvents()
  expect(event).toEqual(expect.objectContaining({
    type: 'system',
    subtype: 'task_started',
    task_id: 'subagent-task',
    tool_use_id: 'agent-tool',
    task_type: 'local_agent',
  }))
  expect(event).not.toHaveProperty('owner_agent_id')
})

test('tags a nested local agent start and progress with its owning agent', () => {
  const store = createStore(getDefaultAppState())
  const task = makeAgentTask('nested-agent-task', {
    toolUseId: 'nested-agent-tool',
    ownerAgentId: 'parent-agent',
  })

  registerTask(task, store.setState)
  emitTaskProgress({
    taskId: task.id,
    toolUseId: task.toolUseId,
    description: task.description,
    startTime: task.startTime,
    totalTokens: 10,
    toolUses: 1,
    ownerAgentId: 'parent-agent',
  })

  expect(drainSdkEvents()).toEqual([
    expect.objectContaining({
      subtype: 'task_started',
      task_id: 'nested-agent-task',
      owner_agent_id: 'parent-agent',
    }),
    expect.objectContaining({
      subtype: 'task_progress',
      task_id: 'nested-agent-task',
      owner_agent_id: 'parent-agent',
    }),
  ])
})

test('scopes an in-process teammate container lifecycle to the member run', () => {
  const store = createStore(getDefaultAppState())
  const task: InProcessTeammateTaskState = {
    ...createTaskStateBase('team-member-container', 'in_process_teammate', 'Review', 'team-member-tool'),
    type: 'in_process_teammate',
    status: 'running',
    identity: {
      agentId: 'reviewer@audit-team',
      agentName: 'reviewer',
      teamName: 'audit-team',
      planModeRequired: false,
      parentSessionId: getSessionId(),
    },
    prompt: 'Review provider failures',
    awaitingPlanApproval: false,
    permissionMode: 'default',
    pendingUserMessages: [],
    isIdle: false,
    shutdownRequested: false,
    lastReportedToolCount: 0,
    lastReportedTokenCount: 0,
  }

  registerTask(task, store.setState)
  emitTaskTerminatedSdk(task.id, 'completed', {
    toolUseId: task.toolUseId,
    ownerAgentId: 'reviewer@audit-team',
  })

  expect(store.getState().tasks[task.id]).toBe(task)
  expect(drainSdkEvents()).toEqual([
    expect.objectContaining({
      subtype: 'task_started',
      task_id: task.id,
      task_type: 'in_process_teammate',
      owner_agent_id: 'reviewer@audit-team',
    }),
    expect.objectContaining({
      subtype: 'task_notification',
      task_id: task.id,
      owner_agent_id: 'reviewer@audit-team',
    }),
  ])
})

test('includes the stable run id in workflow start events', () => {
  const store = createStore(getDefaultAppState())
  const task = registerWorkflowTask({
    taskId: 'workflow-task-1',
    script: "export const meta = { name: 'review-codebase' }",
    workflowName: 'review-codebase',
    workflowRunId: 'wf_shared-run-1',
  })

  registerTask(task, store.setState)

  expect(drainSdkEvents()).toContainEqual(expect.objectContaining({
    type: 'system',
    subtype: 'task_started',
    task_id: 'workflow-task-1',
    task_type: 'local_workflow',
    workflow_name: 'review-codebase',
    workflow_run_id: 'wf_shared-run-1',
  }))
})

test('includes the stable run id in workflow progress events', () => {
  emitTaskProgress({
    taskId: 'workflow-task-1',
    toolUseId: 'workflow-tool-1',
    description: 'Verify: verify:3',
    startTime: Date.now(),
    totalTokens: 1200,
    toolUses: 4,
    workflowRunId: 'wf_shared-run-1',
    workflowProgress: [],
  })

  expect(drainSdkEvents()).toContainEqual(expect.objectContaining({
    type: 'system',
    subtype: 'task_progress',
    task_id: 'workflow-task-1',
    workflow_run_id: 'wf_shared-run-1',
  }))
})

test('keeps the original Agent tool_use id but routes a warm resume to its current owner', () => {
  const store = createStore(getDefaultAppState())
  const spawned = makeAgentTask('resumable-agent', {
    toolUseId: 'toolu_agent',
    retain: true,
    ownerAgentId: 'parent-agent',
  })
  registerTask(spawned, store.setState)
  drainSdkEvents()

  // SendMessage resumes a stopped agent and re-registers it with its own id.
  const resumed = makeAgentTask('resumable-agent', {
    toolUseId: 'toolu_sendmessage',
    retain: false,
    ownerAgentId: 'current-parent-agent',
  })
  registerTask(resumed, store.setState)

  expect(store.getState().tasks['resumable-agent']).toMatchObject({
    type: 'local_agent',
    toolUseId: 'toolu_agent',
    ownerAgentId: 'current-parent-agent',
  })
  expect(drainSdkEvents()).toEqual([])
})

test('keeps the existing owner when a resume has no current owner', () => {
  const store = createStore(getDefaultAppState())
  registerTask(makeAgentTask('resumable-agent', {
    retain: true,
    ownerAgentId: 'parent-agent',
  }), store.setState)
  drainSdkEvents()

  registerTask(makeAgentTask('resumable-agent', { retain: false }), store.setState)

  expect(store.getState().tasks['resumable-agent']).toMatchObject({
    type: 'local_agent',
    ownerAgentId: 'parent-agent',
  })
  expect(drainSdkEvents()).toEqual([])
})
