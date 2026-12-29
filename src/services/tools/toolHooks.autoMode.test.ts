import { afterEach, describe, expect, mock, test } from 'bun:test'
import { feature } from 'bun:bundle'
import { createToolUseContext, permissionTool } from '../../../tests/fixtures/toolUseContext.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import { createAssistantMessage } from '../../utils/messages.js'
import {
  _resetForTesting,
  setAutoModeActive,
} from '../../utils/permissions/autoModeState.js'
import { resolveHookPermissionDecision } from './toolHooks.js'

const fakeTool = permissionTool({
  name: 'RiskyTool',
  permissionDecision: { behavior: 'passthrough', message: 'ask' },
})

function toolRequest(id: string) {
  return createAssistantMessage({
    content: [{ type: 'tool_use', id, name: fakeTool.name, input: { command: 'original' } }],
  })
}

function context(mode: 'auto' | 'plan' = 'auto'): ToolUseContext {
  const toolPermissionContext = {
    ...getEmptyToolPermissionContext(),
    mode,
  }
  return createToolUseContext({ ...getDefaultAppState(), toolPermissionContext }, { tools: [fakeTool] })
}

describe('PreToolUse decisions in auto mode', () => {
  afterEach(() => {
    _resetForTesting()
  })

  test('routes hook allow through the normal permission classifier path', async () => {
    const canUseTool = mock<CanUseToolFn>(async () => ({
      behavior: 'deny' as const,
      message: 'classifier blocked',
      decisionReason: {
        type: 'classifier' as const,
        classifier: 'auto-mode',
        reason: 'risky',
      },
    }))

    const result = await resolveHookPermissionDecision(
      { behavior: 'allow', updatedInput: { command: 'updated' } },
      fakeTool,
      { command: 'original' },
      context(),
      canUseTool,
      toolRequest('toolu_hook_allow'),
      'toolu_hook_allow',
    )

    expect(canUseTool).toHaveBeenCalledTimes(1)
    expect(canUseTool.mock.calls[0]?.[1]).toEqual({ command: 'updated' })
    expect(result.decision.behavior).toBe('deny')
  })

  const autoModeTest = feature('TRANSCRIPT_CLASSIFIER') ? test : test.skip

  autoModeTest('also classifies hook allow while auto remains active in plan mode', async () => {
    setAutoModeActive(true)
    const canUseTool = mock<CanUseToolFn>(async () => ({
      behavior: 'deny' as const,
      message: 'classifier blocked',
      decisionReason: {
        type: 'classifier' as const,
        classifier: 'auto-mode',
        reason: 'risky',
      },
    }))

    const result = await resolveHookPermissionDecision(
      { behavior: 'allow' },
      fakeTool,
      { command: 'original' },
      context('plan'),
      canUseTool,
      toolRequest('toolu_plan_hook_allow'),
      'toolu_plan_hook_allow',
    )

    expect(canUseTool).toHaveBeenCalledTimes(1)
    expect(result.decision.behavior).toBe('deny')
  })

  test('keeps hook deny final', async () => {
    const canUseTool = mock(async () => ({ behavior: 'allow' as const }))

    const result = await resolveHookPermissionDecision(
      { behavior: 'deny', message: 'hook blocked', decisionReason: { type: 'hook', hookName: 'PreToolUse' } },
      fakeTool,
      { command: 'original' },
      context(),
      canUseTool,
      toolRequest('toolu_hook_deny'),
      'toolu_hook_deny',
    )

    expect(canUseTool).not.toHaveBeenCalled()
    expect(result.decision).toMatchObject({
      behavior: 'deny',
      message: 'hook blocked',
    })
  })
})
