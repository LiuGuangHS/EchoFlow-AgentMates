import { describe, expect, test } from 'bun:test'
import { createToolUseContext, loadToolCaller } from '../../../tests/fixtures/toolUseContext.js'
import type { ToolUseContext } from '../../Tool.js'
import { getEmptyToolPermissionContext } from '../../Tool.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { PermissionMode } from '../../types/permissions.js'
import { type Input, resolveScriptForTesting, WorkflowTool } from './WorkflowTool.js'

function makeContext(options: {
  mode?: PermissionMode
  isNonInteractiveSession?: boolean
  allowRules?: string[]
  ultracode?: boolean
}): ToolUseContext {
  const permissionContext = {
    ...getEmptyToolPermissionContext(),
    mode: options.mode ?? 'default',
    ...(options.allowRules
      ? {
          alwaysAllowRules: {
            localSettings: options.allowRules.map(
              content => `${WorkflowTool.name}(${content})`,
            ),
          },
        }
      : {}),
  }
  return createToolUseContext({
    ...getDefaultAppState(),
    toolPermissionContext: permissionContext,
    ultracode: options.ultracode ?? false,
  }, {
    tools: [WorkflowTool],
    isNonInteractiveSession: options.isNonInteractiveSession ?? false,
  })
}

test('the tool use message identifies the selected source without showing the script body', () => {
  const script = "export const meta = { name: 'inline-run', description: 'Inspect' }\nreturn 'private'"
  expect(WorkflowTool.renderToolUseMessage({ scriptPath: 'edited.js', name: 'saved', script })).toBe('edited.js')
  expect(WorkflowTool.renderToolUseMessage({ name: 'saved', script })).toBe('saved')
  expect(WorkflowTool.renderToolUseMessage({ script })).toBe('inline-run')
  expect(WorkflowTool.renderToolUseMessage({ script: 'export const meta =' })).toBeNull()
  expect(WorkflowTool.renderToolUseMessage({})).toBeNull()
})

test('the workflow prompt distinguishes a verified prefix from an unresolved start', async () => {
  const prompt = await WorkflowTool.prompt({
    getToolPermissionContext: async () => getEmptyToolPermissionContext(),
    tools: [],
    agents: [],
  })
  expect(prompt).toContain('resumeFromRunId')
  expect(prompt).toContain('verified prefix')
  expect(prompt).toContain('started')
  expect(prompt).toContain('agentId')
  expect(prompt).not.toContain('100% cache hit')
  expect(prompt).not.toContain('and everything after it runs live')
  expect(WorkflowTool.inputSchema.shape.resumeFromRunId.description).toContain('same session and owner')
  expect(WorkflowTool.inputSchema.shape.resumeFromRunId.description).toContain('verified prefix')
  expect(WorkflowTool.inputSchema.shape.scriptPath.description).not.toContain('Every Workflow invocation persists')
})

describe('WorkflowTool.checkPermissions', () => {
  test('asks before starting a run in default mode', async () => {
    const result = await WorkflowTool.checkPermissions(
      { name: 'deep-research' },
      makeContext({ mode: 'default' }),
    )
    expect(result.behavior).toBe('ask')
    if (result.behavior !== 'ask') return
    expect(result.message).toContain('spawn many subagents')
    // The "don't ask again" option needs a rule to write.
    expect(result.suggestions?.[0]).toMatchObject({
      type: 'addRules',
      behavior: 'allow',
      destination: 'localSettings',
    })
  })

  test('still asks in acceptEdits — a run auto-approves its agents edits', async () => {
    const result = await WorkflowTool.checkPermissions(
      { name: 'deep-research' },
      makeContext({ mode: 'acceptEdits' }),
    )
    expect(result.behavior).toBe('ask')
  })

  test('ultracode skips the launch prompt — it is a standing opt-in', async () => {
    const result = await WorkflowTool.checkPermissions(
      { name: 'deep-research' },
      makeContext({ mode: 'default', ultracode: true }),
    )
    expect(result.behavior).toBe('allow')
  })

  test('allows without prompting under bypassPermissions', async () => {
    const result = await WorkflowTool.checkPermissions(
      { name: 'deep-research' },
      makeContext({ mode: 'bypassPermissions' }),
    )
    expect(result.behavior).toBe('allow')
  })

  test('allows in a non-interactive session, where nobody can answer', async () => {
    const result = await WorkflowTool.checkPermissions(
      { script: "export const meta = { name: 'x', description: 'y' }\n" },
      makeContext({ isNonInteractiveSession: true }),
    )
    expect(result.behavior).toBe('allow')
  })

  test('an allow rule for one workflow does not cover another', async () => {
    const context = makeContext({ allowRules: ['deep-research'] })
    const allowed = await WorkflowTool.checkPermissions(
      { name: 'deep-research' },
      context,
    )
    expect(allowed.behavior).toBe('allow')

    const other = await WorkflowTool.checkPermissions(
      { name: 'something-else' },
      context,
    )
    expect(other.behavior).toBe('ask')
  })

  test('an inline script has no rule to match, so it always asks', async () => {
    const result = await WorkflowTool.checkPermissions(
      { script: "export const meta = { name: 'x', description: 'y' }\n" },
      makeContext({ allowRules: ['x'] }),
    )
    expect(result.behavior).toBe('ask')
    if (result.behavior !== 'ask') return
    expect(result.suggestions).toBeUndefined()
  })
})

describe('resolveScript', () => {
  test('a named workflow carries no scriptPath, so the run gets a session copy', async () => {
    const resolved = await resolveScriptForTesting({ name: 'deep-research' })
    expect('script' in resolved && resolved.script).toContain('export const meta')
    // Pointing the run at ~/.claude/workflows/<name>.js would make it write
    // back over the user's file, and a later resume would replay whatever that
    // file says rather than what actually ran.
    expect(resolved).not.toHaveProperty('scriptPath')
  })

  test('an explicit scriptPath is preserved so a resume reads the edited file', async () => {
    const resolved = await resolveScriptForTesting({
      scriptPath: '/definitely/not/here.js',
    })
    expect('error' in resolved && resolved.error).toContain('Failed to read')
  })
})

describe('WorkflowTool.call', () => {
  const invoke = async (input: Input) => {
    const callTool = await loadToolCaller()
    return callTool(WorkflowTool, input, makeContext({ mode: 'bypassPermissions' }))
  }

  test('rejects a call with no script, scriptPath, or name', async () => {
    await expect(invoke({})).rejects.toThrow('requires one of `script`, `scriptPath`, or `name`')
  })

  test('surfaces the parse error for a script without a leading meta export', async () => {
    await expect(invoke({ script: 'const x = 1\n' })).rejects.toThrow('must be the FIRST statement')
  })

  test('points at plain JavaScript when the body has TypeScript syntax', async () => {
    await expect(invoke({
      script: "export const meta = { name: 'x', description: 'y' }\nconst files: string[] = []\n",
    })).rejects.toThrow('plain JavaScript')
  })

  test('valid module syntax that cannot compile inside the workflow fails before registration', async () => {
    const callTool = await loadToolCaller()
    const context = makeContext({ mode: 'bypassPermissions' })
    const script = "export const meta = { name: 'x', description: 'y' }\nexport const extra = 1"
    await expect(callTool(WorkflowTool, { script }, context)).rejects.toThrow('SyntaxError:')
    expect(context.getAppState().tasks).toEqual({})
  })

  test('a cancelled call does not register a background task', async () => {
    const callTool = await loadToolCaller()
    const context = makeContext({ mode: 'bypassPermissions' })
    const script = "export const meta = { name: 'x', description: 'y' }\nreturn 'finished'"
    context.abortController.abort(new Error('Cancelled by caller'))
    await expect(callTool(WorkflowTool, { script }, context)).rejects.toThrow('Cancelled by caller')
    expect(context.getAppState().tasks).toEqual({})
  })

  test('reports a missing named workflow with the available list', async () => {
    await expect(invoke({ name: 'no-such-workflow' })).rejects.toThrow("Unknown workflow 'no-such-workflow'")
  })
})
