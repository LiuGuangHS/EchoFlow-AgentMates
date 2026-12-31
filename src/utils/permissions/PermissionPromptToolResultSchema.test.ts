import { describe, expect, it, spyOn } from 'bun:test'
import { createToolUseContext, permissionTool } from '../../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import * as settings from '../settings/settings.js'
import { outputSchema, permissionPromptToolResultToPermissionDecision } from './PermissionPromptToolResultSchema.js'

function makeContext() {
  return createToolUseContext(getDefaultAppState())
}

const tool = permissionTool({ name: 'Write', permissionDecision: { behavior: 'ask', message: 'Confirm' } })

describe('permissionPromptToolResultToPermissionDecision', () => {
  it('downgrades a failed SDK save in the decision and telemetry while retaining the accepted input', () => {
    using write = spyOn(settings, 'updateSettingsForSource')
      .mockReturnValue({ error: new Error('fixture contention') })
    const state = getDefaultAppState()
    const context = createToolUseContext({
      ...state,
      toolPermissionContext: {
        ...state.toolPermissionContext,
        alwaysDenyRules: { userSettings: ['TaskStop'] },
      },
    })
    const response = outputSchema().parse({
      behavior: 'allow', toolUseID: 'sdk-tool', updatedInput: {},
      decisionClassification: 'user_permanent',
      updatedPermissions: [
        { type: 'removeRules', destination: 'userSettings', behavior: 'deny', rules: [{ toolName: 'TaskStop' }] },
        { type: 'addDirectories', destination: 'userSettings', directories: ['/failed'] },
        { type: 'addDirectories', destination: 'session', directories: ['/session'] },
      ],
    })
    const original = structuredClone(response)
    const input = { path: 'fixture' }
    const decision = permissionPromptToolResultToPermissionDecision(response, tool, input, context)
    expect(decision).toMatchObject({
      behavior: 'allow', toolUseID: 'sdk-tool', updatedInput: input,
      decisionClassification: 'user_temporary',
      updatedPermissions: [{ type: 'addDirectories', destination: 'session', directories: ['/session'] }],
      decisionReason: { type: 'permissionPromptTool', toolResult: { decisionClassification: 'user_temporary' } },
    })
    expect(response).toEqual(original)
    expect(write).toHaveBeenCalledTimes(1)
    const current = context.getAppState().toolPermissionContext
    expect(current.alwaysDenyRules.userSettings).toEqual(['TaskStop'])
    expect([...current.additionalWorkingDirectories.keys()]).toEqual(['/session'])
    expect(context.abortController.signal.aborted).toBe(false)
  })

  it('keeps the one-time SDK approval when its proposed permanent updates are malformed', () => {
    using write = spyOn(settings, 'updateSettingsForSource')
    const context = makeContext()
    const response = outputSchema().parse({
      behavior: 'allow', updatedInput: {}, decisionClassification: 'user_permanent',
      updatedPermissions: [
        { type: 'addRules', destination: 'policySettings', behavior: 'allow', rules: [{ toolName: 'Write' }] },
      ],
    })
    const decision = permissionPromptToolResultToPermissionDecision(response, tool, { path: 'once' }, context)
    expect(decision).toMatchObject({
      behavior: 'allow', updatedInput: { path: 'once' }, decisionClassification: 'user_temporary',
      decisionReason: { toolResult: { decisionClassification: 'user_temporary' } },
    })
    expect(write).not.toHaveBeenCalled()
    expect(context.getAppState().toolPermissionContext.alwaysAllowRules.policySettings).toBeUndefined()
  })

  it('preserves a permanent SDK cache hit without a new write', () => {
    using write = spyOn(settings, 'updateSettingsForSource')
    const response = outputSchema().parse({
      behavior: 'allow', updatedInput: { path: 'cached' }, decisionClassification: 'user_permanent',
    })
    const decision = permissionPromptToolResultToPermissionDecision(response, tool, {}, makeContext())
    expect(decision).toMatchObject({
      behavior: 'allow', updatedInput: { path: 'cached' }, decisionClassification: 'user_permanent',
      decisionReason: { toolResult: response },
    })
    expect(write).not.toHaveBeenCalled()
  })

  it('leaves the turn running when a deny omits interrupt', () => {
    const context = makeContext()

    const decision = permissionPromptToolResultToPermissionDecision(
      { behavior: 'deny', message: 'nope' },
      tool,
      { file_path: '/tmp/a.sh' },
      context,
    )

    expect(decision.behavior).toBe('deny')
    // The denial has to survive as a tool_result so the model can see it and
    // write a closing reply. Aborting here ends the turn silently instead.
    expect(context.abortController.signal.aborted).toBe(false)
  })

  it('aborts the turn when a deny explicitly asks to interrupt', () => {
    const context = makeContext()

    permissionPromptToolResultToPermissionDecision(
      { behavior: 'deny', message: 'nope', interrupt: true },
      tool,
      { file_path: '/tmp/a.sh' },
      context,
    )

    expect(context.abortController.signal.aborted).toBe(true)
  })

  it('never aborts on allow', () => {
    const context = makeContext()

    const decision = permissionPromptToolResultToPermissionDecision(
      { behavior: 'allow', updatedInput: {} },
      tool,
      { file_path: '/tmp/a.sh' },
      context,
    )

    expect(decision.behavior).toBe('allow')
    // An empty updatedInput means "use the original" (mobile push responses).
    expect((decision as { updatedInput: unknown }).updatedInput).toEqual({
      file_path: '/tmp/a.sh',
    })
    expect(context.abortController.signal.aborted).toBe(false)
  })
})
