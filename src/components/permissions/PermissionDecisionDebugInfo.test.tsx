import { expect, spyOn, test } from 'bun:test'
import figures from 'figures'
import React from 'react'
import { renderToScreen, scanPositions } from '../../ink/render-to-screen.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import type { PermissionDecision, PermissionResult } from '../../types/permissions.js'
import { SandboxManager } from '../../utils/sandbox/sandbox-adapter.js'
import { PermissionDecisionDebugInfo } from './PermissionDecisionDebugInfo.js'

function renderDecision(permissionResult: PermissionDecision) {
  using sandbox = spyOn(SandboxManager, 'isSandboxingEnabled').mockReturnValue(false)
  const { screen } = renderToScreen(
    <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
      <PermissionDecisionDebugInfo permissionResult={permissionResult} />
    </AppStoreContext.Provider>,
    120,
  )
  return screen
}

test('a denied command shows the matching rule and its settings source', () => {
  const screen = renderDecision({
    behavior: 'deny',
    message: 'Push blocked by project policy',
    decisionReason: {
      type: 'rule',
      rule: {
        source: 'projectSettings',
        ruleBehavior: 'deny',
        ruleValue: { toolName: 'Bash', ruleContent: 'git push:*' },
      },
    },
  })

  expect(scanPositions(screen, 'Behavior deny')).toHaveLength(1)
  expect(scanPositions(screen, 'Message Push blocked by project policy')).toHaveLength(1)
  expect(scanPositions(screen, 'Bash(git push:*) rule from shared project settings')).toHaveLength(1)
})

test('compound commands show each decision and the suggested grant for the pending command', () => {
  const reasons = new Map<string, PermissionResult>([
    ['git status', { behavior: 'allow' }],
    ['bun test', {
      behavior: 'ask',
      message: 'Confirm tests',
      decisionReason: { type: 'hook', hookName: 'PreToolUse', reason: 'Review test scripts' },
      suggestions: [{
        type: 'addRules', destination: 'session', behavior: 'allow',
        rules: [{ toolName: 'Bash', ruleContent: 'bun test:*' }],
      }],
    }],
  ])
  const screen = renderDecision({
    behavior: 'ask',
    message: 'Confirm compound command',
    decisionReason: { type: 'subcommandResults', reasons },
  })

  expect(scanPositions(screen, `${figures.tick} git status`)).toHaveLength(1)
  expect(scanPositions(screen, `${figures.cross} bun test`)).toHaveLength(1)
  expect(scanPositions(screen, 'PreToolUse hook: Review test scripts')).toHaveLength(1)
  expect(scanPositions(screen, 'Suggested rules: Bash(bun test:*)')).toHaveLength(1)
})
