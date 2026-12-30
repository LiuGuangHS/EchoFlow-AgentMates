import { expect, mock, test } from 'bun:test'
import React from 'react'
import { renderTestTerminal } from '../../../tests/fixtures/terminal.js'
import { createToolUseContext, permissionTool } from '../../../tests/fixtures/toolUseContext.js'
import reconciler from '../../ink/reconciler.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import { createAssistantMessage } from '../../utils/messages.js'
import type { ToolUseConfirm } from './PermissionRequest.js'
import { useShellPermissionFeedback } from './useShellPermissionFeedback.js'

type Feedback = ReturnType<typeof useShellPermissionFeedback>

function renderFeedback() {
  const initial = getDefaultAppState()
  const permissionResult = { behavior: 'ask', message: 'Run command?' } as const
  const tool = permissionTool({ name: 'Bash', permissionDecision: permissionResult })
  const input = { command: 'git status --short' }
  const toolUseID = 'shell-feedback'
  const toolUseConfirm = {
    tool, input, toolUseID, permissionResult,
    description: 'Show the working tree',
    permissionPromptStartTimeMs: 0,
    toolUseContext: createToolUseContext(initial, { tools: [tool], isNonInteractiveSession: false }),
    assistantMessage: createAssistantMessage({
      content: [{ type: 'tool_use', id: toolUseID, name: tool.name, input, caller: { type: 'direct' } }],
    }),
    onUserInteraction: mock(), onAllow: mock(), onReject: mock(), onAbort: mock(),
    recheckPermission: async () => {},
  } satisfies ToolUseConfirm
  const onDone = mock()
  const onReject = mock()
  let current!: Feedback
  function Probe() {
    current = useShellPermissionFeedback({ toolUseConfirm, onDone, onReject, explainerVisible: false })
    return null
  }
  const view = renderTestTerminal(
    <AppStoreContext.Provider value={createStore(initial)}><Probe /></AppStoreContext.Provider>,
  )
  return {
    [Symbol.asyncDispose]: view.unmount,
    toolUseConfirm, onDone, onReject,
    get current() { return current },
    act(action: (feedback: Feedback) => void) {
      reconciler.flushSyncFromReconciler(() => action(current))
    },
  }
}

test('initial and repeated focus stay silent while moving to No collapses blank Yes feedback', async () => {
  await using dialog = renderFeedback()
  const { toolUseConfirm, onDone, onReject } = dialog
  expect(dialog.current.focusedOption).toBe('yes')
  dialog.act(state => state.handleFocus('yes'))
  expect(toolUseConfirm.onUserInteraction).not.toHaveBeenCalled()

  dialog.act(state => state.handleInputModeToggle('yes'))
  expect(toolUseConfirm.onUserInteraction).toHaveBeenCalledTimes(1)
  expect(dialog.current).toMatchObject({ yesInputMode: true, yesFeedbackModeEntered: true, noInputMode: false })
  dialog.act(state => state.setAcceptFeedback('   '))
  expect(toolUseConfirm.onUserInteraction).toHaveBeenCalledTimes(1)

  dialog.act(state => state.handleFocus('no'))
  expect(toolUseConfirm.onUserInteraction).toHaveBeenCalledTimes(2)
  expect(dialog.current).toMatchObject({ focusedOption: 'no', yesInputMode: false, yesFeedbackModeEntered: true })
  dialog.act(state => state.handleFocus('no'))
  expect(toolUseConfirm.onUserInteraction).toHaveBeenCalledTimes(2)
  expect(toolUseConfirm.onAllow).not.toHaveBeenCalled()
  expect(toolUseConfirm.onReject).not.toHaveBeenCalled()
  expect(onReject).not.toHaveBeenCalled()
  expect(onDone).not.toHaveBeenCalled()
})

test('each No toggle signals interaction and typed feedback survives navigation until rejection', async () => {
  await using dialog = renderFeedback()
  const { toolUseConfirm, onDone, onReject } = dialog
  dialog.act(state => state.handleFocus('no'))
  expect(toolUseConfirm.onUserInteraction).toHaveBeenCalledTimes(1)
  dialog.act(state => state.handleInputModeToggle('no'))
  expect(toolUseConfirm.onUserInteraction).toHaveBeenCalledTimes(2)
  expect(dialog.current).toMatchObject({ noInputMode: true, noFeedbackModeEntered: true, yesInputMode: false })
  dialog.act(state => state.handleInputModeToggle('no'))
  expect(toolUseConfirm.onUserInteraction).toHaveBeenCalledTimes(3)
  expect(dialog.current).toMatchObject({ noInputMode: false, noFeedbackModeEntered: true })

  dialog.act(state => state.handleInputModeToggle('no'))
  expect(toolUseConfirm.onUserInteraction).toHaveBeenCalledTimes(4)
  const reason = '  Ask before retrying  '
  dialog.act(state => state.setRejectFeedback(reason))
  expect(toolUseConfirm.onUserInteraction).toHaveBeenCalledTimes(4)
  dialog.act(state => state.handleFocus('yes'))
  expect(toolUseConfirm.onUserInteraction).toHaveBeenCalledTimes(5)
  expect(dialog.current).toMatchObject({ focusedOption: 'yes', noInputMode: true, rejectFeedback: reason })
  dialog.act(state => state.handleFocus('no'))
  expect(toolUseConfirm.onUserInteraction).toHaveBeenCalledTimes(6)
  expect(toolUseConfirm.onReject).not.toHaveBeenCalled()
  expect(onReject).not.toHaveBeenCalled()
  expect(onDone).not.toHaveBeenCalled()

  dialog.current.handleReject(dialog.current.rejectFeedback)
  expect(toolUseConfirm.onUserInteraction).toHaveBeenCalledTimes(6)
  expect(toolUseConfirm.onReject.mock.calls).toEqual([['Ask before retrying']])
  expect(toolUseConfirm.onAllow).not.toHaveBeenCalled()
  expect(onReject).toHaveBeenCalledTimes(1)
  expect(onDone).toHaveBeenCalledTimes(1)
})
