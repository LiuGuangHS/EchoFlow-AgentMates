import { describe, expect, mock, spyOn, test } from 'bun:test'
import { createToolUseContext, loadToolCaller } from '../../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import * as agents from '../../tools/AgentTool/runAgent.js'
import { SYNTHETIC_OUTPUT_TOOL_NAME } from '../../tools/SyntheticOutputTool/SyntheticOutputTool.js'
import type { AgentId } from '../../types/ids.js'
import { createAttachmentMessage } from '../attachments.js'
import { hasPermissionsToUseTool } from '../permissions/permissions.js'
import { createAgentId } from '../uuid.js'
import { runWorkflowAgent, type WorkflowAgentRunParams } from './runWorkflowAgent.js'
import { executeWorkflowScript, prepareWorkflowScript } from './runtime.js'

function worker(ownerAgentId?: AgentId): WorkflowAgentRunParams {
  const context = createToolUseContext(getDefaultAppState())
  return {
    prompt: 'Inspect the workflow owner',
    toolUseContext: { ...context, agentId: ownerAgentId },
    canUseTool: hasPermissionsToUseTool,
    runId: 'wf_owner00-abc',
    ownerAgentId,
    abortController: new AbortController(),
    onAgentId: () => {},
    onProgress: () => {},
  }
}

describe('runWorkflowAgent ownership', () => {
  test('does not dispatch an agent after the caller stops during id registration', async () => {
    using dispatch = spyOn(agents, 'runAgent').mockImplementation(async function* () {})
    const params = worker()
    await expect(runWorkflowAgent({
      ...params,
      onAgentId: () => params.abortController.abort(new Error('stopped at registration')),
    })).rejects.toThrow('stopped at registration')
    expect(dispatch).not.toHaveBeenCalled()
  })

  test('persists nested ownership without adding an owner to root workers', async () => {
    using dispatch = spyOn(agents, 'runAgent').mockImplementation(async function* () {})
    const owner = createAgentId('parent')
    await runWorkflowAgent(worker(owner))
    await runWorkflowAgent(worker())
    expect(dispatch.mock.calls.map(([params]) => params.ownerAgentId)).toEqual([owner, undefined])
    expect(dispatch.mock.calls.map(([params]) => params.querySource)).toEqual(['workflow_agent', 'workflow_agent'])
  })

  test('invalid schema options reach the caller without dispatching an unstructured agent', async () => {
    using dispatch = spyOn(agents, 'runAgent').mockImplementation(async function* () {})
    const params = worker()
    const prepared = prepareWorkflowScript(
      "export const meta = { name: 'review', description: 'Review' }\nreturn await agent('check', { schema: 'bad' })",
    )
    if (prepared.ok === false) throw new Error(prepared.error)
    const outcome = await executeWorkflowScript({
      vmScript: prepared.vmScript,
      workflowName: prepared.meta.name,
      toolUseContext: params.toolUseContext,
      canUseTool: params.canUseTool,
      runId: params.runId,
      onAgentController: () => {},
    })
    expect(outcome.error).toBe('agent({schema}): schema must be a JSON Schema object')
    const onAgentId = mock<WorkflowAgentRunParams['onAgentId']>()
    await expect(runWorkflowAgent({
      ...params, opts: { schema: { type: 'invalid' } }, onAgentId,
    })).rejects.toThrow(/agent\(\{schema\}\).*type/)
    expect(onAgentId).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
  })

  test('a structured worker returns the validated tool result in one dispatch', async () => {
    const callTool = await loadToolCaller()
    using dispatch = spyOn(agents, 'runAgent').mockImplementation(async function* (params) {
      const tools = params.availableTools.filter(tool => tool.name === SYNTHETIC_OUTPUT_TOOL_NAME)
      expect(tools).toHaveLength(1)
      const [output] = tools
      if (!output) throw new Error('Missing structured output tool')
      const result = await callTool(output, { count: 3 }, params.toolUseContext)
      if (!('structured_output' in result)) throw new Error('Missing structured output')
      yield createAttachmentMessage({ type: 'structured_output', data: result.structured_output })
    })
    const schema = { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] }
    const result = await runWorkflowAgent({ ...worker(), opts: { schema } })
    expect(result.value).toEqual({ count: 3 })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
})
