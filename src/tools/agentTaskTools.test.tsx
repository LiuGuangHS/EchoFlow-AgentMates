import { expect, spyOn, test } from 'bun:test'
import React from 'react'
import { createToolUseContext, loadToolCaller } from '../../tests/fixtures/toolUseContext.js'
import { TerminalSizeContext } from '../ink/components/TerminalSizeContext.js'
import { renderToScreen, scanPositions } from '../ink/render-to-screen.js'
import * as analytics from '../services/analytics/index.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { createTaskStateBase, generateTaskId } from '../Task.js'
import type { LocalShellTaskState } from '../tasks/LocalShellTask/guards.js'
import { findToolByName, getEmptyToolPermissionContext } from '../Tool.js'
import { getTools } from '../tools.js'
import { asAgentId } from '../types/ids.js'
import * as swarms from '../utils/agentSwarmsEnabled.js'
import { createAssistantMessage } from '../utils/messages.js'
import { hasPermissionsToUseTool } from '../utils/permissions/permissions.js'
import * as teams from '../utils/swarm/teamHelpers.js'
import { cleanupTaskOutput, writeTaskOutput } from '../utils/task/diskOutput.js'
import * as worktrees from '../utils/worktree.js'
import { AgentTool, type RemoteLaunchedOutput } from './AgentTool/AgentTool.js'
import { GENERAL_PURPOSE_AGENT } from './AgentTool/built-in/generalPurposeAgent.js'
import type { BuiltInAgentDefinition } from './AgentTool/loadAgentsDir.js'
import * as teammates from './shared/spawnMultiAgent.js'
import { TaskOutputTool } from './TaskOutputTool/TaskOutputTool.js'
import { TaskStopTool } from './TaskStopTool/TaskStopTool.js'
import { TestingPermissionTool } from './testing/TestingPermissionTool.js'

function render(node: React.ReactNode) {
  return renderToScreen(
    <TerminalSizeContext.Provider value={{ columns: 120, rows: 32 }}>
      {node}
    </TerminalSizeContext.Provider>,
    120,
  ).screen
}

const request = { description: 'Review parser', prompt: 'Inspect the parser.' }

test('the tool pool exposes task controls and their old names but keeps TestingPermission disabled', async () => {
  const permissions = getEmptyToolPermissionContext()
  const tools = getTools(permissions)
  expect(findToolByName(tools, 'AgentOutputTool')).toBe(TaskOutputTool)
  expect(findToolByName(tools, 'BashOutputTool')).toBe(TaskOutputTool)
  expect(findToolByName(tools, 'KillShell')).toBe(TaskStopTool)
  expect(findToolByName(tools, 'TestingPermission')).toBeUndefined()
  expect(TestingPermissionTool.isEnabled()).toBe(false)
  const context = createToolUseContext(getDefaultAppState())
  expect(await TestingPermissionTool.checkPermissions({}, context)).toEqual({
    behavior: 'ask', message: 'Run test?',
  })
  const denied = getTools({ ...permissions, alwaysDenyRules: { session: ['TaskOutput'] } })
  expect(findToolByName(denied, 'AgentOutputTool')).toBeUndefined()
})

test('Agent accepts worktree isolation and preserves general permission decisions', async () => {
  const input = AgentTool.inputSchema.parse({ ...request, isolation: 'worktree' })
  expect(input).toEqual({ ...request, isolation: 'worktree' })
  expect(AgentTool.inputSchema.safeParse({ ...request, isolation: 'remote' }).success).toBe(false)
  const state = getDefaultAppState()
  const permissions = getEmptyToolPermissionContext()
  const context = createToolUseContext({
    ...state,
    toolPermissionContext: { ...permissions, mode: 'auto' },
  })
  expect(await AgentTool.checkPermissions(input, context)).toEqual({ behavior: 'allow', updatedInput: input })

  const parent = createAssistantMessage({
    content: [{ type: 'tool_use', id: 'delegate', name: 'Agent', caller: { type: 'direct' }, input }],
  })
  context.setAppState(prev => ({
    ...prev, toolPermissionContext: { ...permissions, alwaysAskRules: { session: ['Agent'] } },
  }))
  expect(await hasPermissionsToUseTool(AgentTool, input, context, parent, 'delegate')).toMatchObject({
    behavior: 'ask', decisionReason: { type: 'rule' },
  })
  context.setAppState(prev => ({
    ...prev, toolPermissionContext: { ...permissions, alwaysDenyRules: { policySettings: ['Agent'] } },
  }))
  expect(await hasPermissionsToUseTool(AgentTool, input, context, parent, 'delegate')).toMatchObject({
    behavior: 'deny', decisionReason: { type: 'rule' },
  })

  const unavailable = new Error('Permission state unavailable')
  using read = spyOn(context, 'getAppState').mockImplementation(() => { throw unavailable })
  await expect(AgentTool.checkPermissions(input, context)).rejects.toBe(unavailable)
})

test('Agent checks the selected preset before preparing its worktree and reports only memory scope and source', async () => {
  const callTool = await loadToolCaller()
  const agent: BuiltInAgentDefinition = { ...GENERAL_PURPOSE_AGENT, memory: 'project', isolation: 'worktree' }
  const context = createToolUseContext({
    ...getDefaultAppState(),
    agentDefinitions: { activeAgents: [agent], allAgents: [agent] },
    toolPermissionContext: {
      ...getEmptyToolPermissionContext(),
      alwaysDenyRules: { session: ['Agent(general-purpose)'] },
    },
  })
  const input = { ...request, subagent_type: agent.agentType }
  using prepare = spyOn(worktrees, 'createAgentWorktreeIfSupported')
    .mockRejectedValue(new Error('Worktree unavailable'))
  using events = spyOn(analytics, 'logEvent').mockReturnValue(undefined)
  await expect(callTool(AgentTool, input, context)).rejects.toThrow('denied by permission rule')
  expect(prepare).not.toHaveBeenCalled()
  context.setAppState(prev => ({ ...prev, toolPermissionContext: getEmptyToolPermissionContext() }))
  await expect(callTool(AgentTool, input, context)).rejects.toThrow('Worktree unavailable')
  expect(prepare).toHaveBeenCalledTimes(1)
  const memoryEvents = events.mock.calls.filter(([name]) => name === 'tengu_agent_memory_loaded')
  expect(memoryEvents).toHaveLength(1)
  const metadata: unknown = memoryEvents[0]?.[1]
  expect(metadata).toEqual({ scope: 'project', source: 'subagent' })
  expect(metadata).not.toHaveProperty('agent_type')
})

test('Agent passes the plan approval requirement to teammate creation', async () => {
  const callTool = await loadToolCaller()
  using enabled = spyOn(swarms, 'isAgentSwarmsEnabled').mockReturnValue(true)
  using team = spyOn(teams, 'readTeamFile').mockReturnValue({
    name: 'review', createdAt: 1, leadAgentId: 'lead@review', members: [],
  })
  using spawn = spyOn(teammates, 'spawnTeammate').mockRejectedValue(new Error('Stopped before spawning'))
  const input = AgentTool.inputSchema.parse({ ...request, name: 'reviewer', team_name: 'review', mode: 'plan' })
  const context = createToolUseContext(getDefaultAppState())
  await expect(callTool(AgentTool, input, context)).rejects.toThrow('Stopped before spawning')
  expect(spawn).toHaveBeenCalledTimes(1)
  expect(spawn.mock.calls[0]?.[0]).toMatchObject({ team_name: 'review', plan_mode_required: true })
})

test('legacy Task results still display the remote session and map its output file for replay', () => {
  const tools = getTools(getEmptyToolPermissionContext())
  const agent = findToolByName(tools, 'Task')
  if (!agent?.renderToolResultMessage) throw new Error('Missing Task result renderer')
  const result: RemoteLaunchedOutput = {
    ...request, status: 'remote_launched', taskId: 'remote-42',
    sessionUrl: 'https://example.invalid/session/42', outputFile: '/fixture/remote-42.output',
  }
  expect(AgentTool.outputSchema.safeParse(result).success).toBe(false)
  const block = agent.mapToolResultToToolResultBlockParam(result, 'launch')
  expect(block.tool_use_id).toBe('launch')
  expect(JSON.stringify(block.content)).toContain(`output_file: ${result.outputFile}`)
  const screen = render(agent.renderToolResultMessage(result, [], { tools, verbose: false, theme: 'dark' }))
  expect(scanPositions(screen, `Remote agent launched · ${result.taskId} · ${result.sessionUrl}`)).toHaveLength(1)
})

test('TaskOutput reads running task output and TaskStop shows compact, verbose and historical results', async () => {
  const callTool = await loadToolCaller()
  const id = generateTaskId('local_bash')
  const task: LocalShellTaskState = {
    ...createTaskStateBase(id, 'local_bash', 'Check parser'),
    type: 'local_bash', status: 'running', command: 'prepare\ncompile\ntest',
    agentId: asAgentId('a0123456789abcdef'), shellCommand: null, isBackgrounded: true,
    completionStatusSentInAttachment: false, lastReportedTotalLines: 0,
  }
  const context = createToolUseContext({ ...getDefaultAppState(), tasks: { [id]: task } })
  try {
    await writeTaskOutput(id, 'Compiling parser')
    const input = TaskOutputTool.inputSchema.parse({ task_id: id, block: false })
    const output = await callTool(TaskOutputTool, input, context)
    expect(output.data).toMatchObject({
      retrieval_status: 'not_ready', task: { status: 'running', output: 'Compiling parser' },
    })
    const { data } = await callTool(TaskStopTool, { shell_id: id }, context)
    expect(context.getAppState().tasks[id]).toMatchObject({ status: 'killed', notified: true })
    const brief = render(TaskStopTool.renderToolResultMessage(data, [], { verbose: false }))
    expect(scanPositions(brief, 'compile… · stopped')).toHaveLength(1)
    expect(scanPositions(brief, 'test')).toHaveLength(0)
    const verbose = render(TaskStopTool.renderToolResultMessage(data, [], { verbose: true }))
    expect(scanPositions(verbose, 'test · stopped')).toHaveLength(1)
    const legacy = { task_id: id, task_type: task.type, message: 'Stopped' }
    const historical = render(TaskStopTool.renderToolResultMessage(legacy, [], { verbose: false }))
    expect(scanPositions(historical, '· stopped')).toHaveLength(1)
  } finally {
    await cleanupTaskOutput(id)
  }
})
