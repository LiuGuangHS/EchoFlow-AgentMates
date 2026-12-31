import { expect, mock, test } from 'bun:test'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { hasPermissionsToUseTool } from '../permissions/permissions.js'
import { createWorkflowHarness, createWorkflowSharedCounters } from './harness.js'
import { createLimiter } from './limiter.js'
import type { WorkflowAgentRunParams } from './runWorkflowAgent.js'
import type { WorkflowProgressEvent } from './types.js'

test('an agent that exhausts the budget leaves a queued sibling with a terminal budget error', async () => {
  let spent = 0
  const events: WorkflowProgressEvent[] = []
  const runAgentImpl = mock(async ({ prompt }: WorkflowAgentRunParams) => {
    // Let the second call enter the queue before the first spends the budget.
    await Promise.resolve()
    spent = 1
    return { agentId: 'worker', value: prompt, tokens: 1, toolCalls: 0 }
  })
  const harness = createWorkflowHarness({
    toolUseContext: createToolUseContext(getDefaultAppState()),
    canUseTool: hasPermissionsToUseTool,
    runId: 'wf_budget',
    workflowName: 'budget',
    emit: event => events.push(event),
    onAgentController: () => {},
    shared: { ...createWorkflowSharedCounters(), limiter: createLimiter(1) },
    tokenBudget: { total: 1, getTurnSpent: () => spent },
    runAgentImpl,
  })

  const values = await harness.parallel([() => harness.agent('first'), () => harness.agent('queued')])
  expect(values).toEqual(['first', null])
  expect(runAgentImpl).toHaveBeenCalledTimes(1)
  expect(harness.getFailures()).toEqual(['parallel: 1 slot dropped — token budget exceeded'])
  const queued = events.filter(event => event.type === 'workflow_agent' && event.index === 2)
  expect(queued).toEqual([
    expect.objectContaining({ state: 'start' }),
    expect.objectContaining({ state: 'error', error: expect.stringContaining('Workflow token budget exceeded') }),
  ])
  expect(queued[1]).not.toHaveProperty('startedAt')
  expect(queued[1]).not.toHaveProperty('skipped')
})
