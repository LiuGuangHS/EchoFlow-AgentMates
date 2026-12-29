import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { getEventListeners } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { createNestedWorkflowRunner } from '../../tools/WorkflowTool/runNestedWorkflow.js'
import { hasPermissionsToUseTool } from '../permissions/permissions.js'
import { createAgentId } from '../uuid.js'
import { createWorkflowSharedCounters } from './harness.js'
import { getUserWorkflowsDir } from './paths.js'
import { executeWorkflowScript, prepareWorkflowScript } from './runtime.js'
import * as workers from './runWorkflowAgent.js'
import type { WorkflowProgressEvent } from './types.js'

const CHILD = [
  "export const meta = { name: 'child', description: 'Child run' }",
  "const out = await agent('child-' + (args ?? 'none'))",
  'return { child: out }',
].join('\n')

const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
let configDir: string

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), 'workflow-nested-'))
  process.env.CLAUDE_CONFIG_DIR = configDir
  await mkdir(getUserWorkflowsDir(), { recursive: true })
})

afterEach(async () => {
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  await rm(configDir, { recursive: true, force: true })
})

async function runParent(
  parentBody: string,
  options: {
    childScript?: string
    abortController?: AbortController
    onAgent?: (params: workers.WorkflowAgentRunParams) => void
  } = {},
) {
  const parent = prepareWorkflowScript(
    `export const meta = { name: 'parent', description: 'Parent run' }\n${parentBody}`,
  )
  if (parent.ok === false) throw new Error(parent.error)
  await writeFile(join(getUserWorkflowsDir(), 'child.js'), options.childScript ?? CHILD)
  const events: WorkflowProgressEvent[] = []
  const shared = createWorkflowSharedCounters()
  const owner = createAgentId('parent')
  const deps = {
    toolUseContext: {
      ...createToolUseContext(getDefaultAppState()),
      agentId: owner,
      abortController: options.abortController ?? new AbortController(),
    },
    canUseTool: hasPermissionsToUseTool,
    runId: 'wf_nested00-abc',
    shared,
    onProgress: (event: WorkflowProgressEvent) => events.push(event),
    onAgentController: () => {},
  }
  const calls: workers.WorkflowAgentRunParams[] = []
  const worker = spyOn(workers, 'runWorkflowAgent').mockImplementation(async params => {
    calls.push(params)
    options.onAgent?.(params)
    return { agentId: createAgentId(), value: `ran:${params.prompt}`, tokens: 1, toolCalls: 0 }
  })
  try {
    const outcome = await executeWorkflowScript({
      ...deps,
      vmScript: parent.vmScript,
      workflowName: parent.meta.name,
      runNestedWorkflow: createNestedWorkflowRunner(deps),
    })
    return { outcome, events, shared, calls, owner }
  } finally {
    worker.mockRestore()
  }
}

describe('nested workflow()', () => {
  test('returns the child result and passes args through', async () => {
    const { outcome } = await runParent(
      "const child = await workflow('child', 'from-parent')\nreturn child",
    )
    expect(outcome.error).toBeUndefined()
    expect(outcome.result).toEqual({ child: 'ran:child-from-parent' })
  })

  test('parent and child agents share one index sequence', async () => {
    const { outcome, events, shared, calls, owner } = await runParent(
      [
        "const a = await agent('parent-1')",
        "const child = await workflow('child', 'x')",
        "const b = await agent('parent-2')",
        'return [a, child, b]',
      ].join('\n'),
    )
    expect(outcome.error).toBeUndefined()

    const indexes = [
      ...new Set(
        events
          .filter(event => event.type === 'workflow_agent')
          .map(event => event.index),
      ),
    ].sort((a, b) => a - b)
    // Three agents in total across both scripts, no index reused — a reused
    // index would overwrite the parent's row in the progress view.
    expect(indexes).toEqual([1, 2, 3])
    expect(shared.getAgentCount()).toBe(3)
    expect(calls.map(call => [call.workflow?.name, call.workflow?.agentIndex, call.ownerAgentId])).toEqual([
      ['parent', 1, owner], ['child', 2, owner], ['parent', 3, owner],
    ])
  })

  test("the child's failure surfaces as the parent's failure", async () => {
    const { outcome } = await runParent(
      "return await workflow('child')",
      { childScript: "export const meta = { name: 'child', description: 'Boom' }\nthrow new Error('child exploded')\n" },
    )
    expect(outcome.error).toContain('child exploded')
  })

  test('a child throwing an empty string stops the parent before its next agent', async () => {
    const { outcome, calls } = await runParent("await workflow('child'); return await agent('late')", {
      childScript: "export const meta = { name: 'child', description: 'failure' }\nthrow ''",
    })
    expect(outcome.error).toContain('workflow(child):')
    expect(calls).toHaveLength(0)
  })

  test('a child file with a compile error fails once before it can start', async () => {
    const scriptPath = join(configDir, 'edited.js')
    await writeFile(scriptPath, "export const meta = { name: 'edited', description: 'bad' }\nexport const x = 1")
    const { outcome, events, calls } = await runParent(
      `await workflow({ scriptPath: ${JSON.stringify(scriptPath)} }); await agent('late')`,
    )
    expect(outcome.error).toContain('workflow(): SyntaxError:')
    expect(events).toEqual([])
    expect(calls).toHaveLength(0)
  })

  test('cancelling inside a child aborts its worker and prevents later dispatch', async () => {
    const controller = new AbortController()
    const { outcome, calls } = await runParent("await workflow('child'); await agent('late')", {
      abortController: controller,
      onAgent: () => controller.abort(),
    })
    expect(outcome.error).toBe('Workflow aborted')
    expect(calls.map(call => call.prompt)).toEqual(['child-none'])
    expect(calls[0]?.abortController.signal.aborted).toBe(true)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  test('workflow() is unavailable when the runner is not supplied', async () => {
    const prepared = prepareWorkflowScript(
      "export const meta = { name: 'p', description: 'p' }\nreturn await workflow('child')\n",
    )
    if (prepared.ok === false) throw new Error(prepared.error)
    const outcome = await executeWorkflowScript({
      vmScript: prepared.vmScript,
      workflowName: prepared.meta.name,
      toolUseContext: createToolUseContext(getDefaultAppState()),
      canUseTool: hasPermissionsToUseTool,
      runId: 'wf_nested00-abc',
      onAgentController: () => {},
    })
    expect(outcome.error).toBe('workflow() is not available in this run')
  })
})
