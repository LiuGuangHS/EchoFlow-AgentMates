import { expect, mock, spyOn, test } from 'bun:test'
import { homedir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import * as state from '../../bootstrap/state.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { renderToScreen } from '../../ink/render-to-screen.js'
import { cellAtIndex } from '../../ink/screen.js'
import { TerminalWriteProvider } from '../../ink/useTerminalNotification.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import type { Tool } from '../../Tool.js'
import { EnterPlanModeTool } from '../../tools/EnterPlanModeTool/EnterPlanModeTool.js'
import { ExitPlanModeV2Tool } from '../../tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'
import { SkillTool } from '../../tools/SkillTool/SkillTool.js'
import { WebFetchTool } from '../../tools/WebFetchTool/WebFetchTool.js'
import * as plans from '../../utils/plans.js'
import * as select from '../CustomSelect/select.js'
import { useTabHeaderFocus } from '../design-system/Tabs.js'
import * as inputs from '../TextInput.js'
import { bashToolUseOptions } from './BashPermissionRequest/bashToolUseOptions.js'
import { ComputerUseApproval } from './ComputerUseApproval/ComputerUseApproval.js'
import { getFilePermissionOptions } from './FilePermissionDialog/permissionOptions.js'
import { PermissionRequest } from './PermissionRequest.js'
import { powershellToolUseOptions } from './PowerShellPermissionRequest/powershellToolUseOptions.js'
import { PermissionRuleInput } from './rules/PermissionRuleInput.js'
import { PermissionRuleList } from './rules/PermissionRuleList.js'
import { SandboxPermissionRequest } from './SandboxPermissionRequest.js'

type Interact = <T>(props: select.SelectProps<T>) => void
const columns = 140

function menuActions<T>(props: select.SelectProps<T>) {
  return {
    onCancel: props.onCancel,
    choose(value: string) {
      const option = props.options.find(item => item.value === value)
      if (!option || option.disabled || props.isDisabled || props.disableSelection || !props.onChange) {
        throw new Error('Unavailable choice: ' + value)
      }
      return props.onChange(option.value)
    },
  }
}

// Keep Ink's real Select and invoke only choices the dialog actually offers.
function dialog(
  node: React.ReactElement,
  initial = getDefaultAppState(),
  interact?: Interact,
) {
  const Select = select.Select
  let menu: ReturnType<typeof menuActions> | undefined
  const rendered = spyOn(select, 'Select').mockImplementation(function Capture<T>(props: select.SelectProps<T>) {
    menu = menuActions(props)
    const { headerFocused, blurHeader } = useTabHeaderFocus()
    React.useLayoutEffect(() => {
      if (!interact) return
      if (headerFocused) return blurHeader()
      if (!props.isDisabled) interact(props)
    }, [props, headerFocused, blurHeader])
    return <Select {...props} />
  })
  try {
    const { screen } = renderToScreen(
      <TerminalSizeContext.Provider value={{ columns, rows: 48 }}>
        <TerminalWriteProvider value={() => {}}>
          <AppStoreContext.Provider value={createStore(initial)}>
            {node}
          </AppStoreContext.Provider>
        </TerminalWriteProvider>
      </TerminalSizeContext.Provider>,
      columns,
    )
    const text = Array.from({ length: screen.height * columns }, (_, index) =>
      cellAtIndex(screen, index).char,
    ).join('').replace(/\s+/g, ' ').trim()
    return {
      text,
      menu,
      choose(value: string) {
        if (!menu) throw new Error('Unavailable choice: ' + value)
        return menu.choose(value)
      },
    }
  } finally {
    rendered.mockRestore()
  }
}

function prompt(tool: Tool, input: Record<string, string> = {}, interact?: Interact) {
  const confirm = {
    tool,
    input,
    toolUseID: 'approval-fixture',
    assistantMessage: { message: { id: 'message-fixture', usage: null } },
    permissionResult: { behavior: 'ask', message: 'Approval required' },
    onAllow: mock(),
    onReject: mock(),
    onUserInteraction: mock(),
  }
  const onDone = mock()
  const onReject = mock()
  const rendered = dialog(
    <PermissionRequest toolUseConfirm={confirm} onDone={onDone} onReject={onReject} verbose={false} />,
    getDefaultAppState(),
    interact,
  )
  return { ...rendered, confirm, onDone, onReject }
}

test.each(['Bash', 'PowerShell', 'file'])('%s distinguishes next steps from rejection feedback', kind => {
  const onAcceptFeedbackChange = mock()
  const onRejectFeedbackChange = mock()
  const props = { yesInputMode: true, noInputMode: true, onAcceptFeedbackChange, onRejectFeedbackChange }
  function feedbackOptions() {
    if (kind === 'Bash') return bashToolUseOptions(props)
    if (kind === 'PowerShell') return powershellToolUseOptions(props)
    return getFilePermissionOptions({
      ...props,
      filePath: join(state.getOriginalCwd(), 'notes.txt'),
      toolPermissionContext: getDefaultAppState().toolPermissionContext,
    })
  }
  const options = feedbackOptions()
  const { text } = dialog(<select.Select options={options} />)
  expect(text).toContain('and describe what to do next')
  expect(text).toContain('and describe what to do differently')
  const yes = options.find(item => item.value === 'yes')
  const no = options.find(item => item.value === 'no')
  if (yes?.type !== 'input' || no?.type !== 'input') throw new Error('Feedback inputs missing')
  expect(yes).toMatchObject({ label: 'Yes', allowEmptySubmitToCancel: true })
  expect(no).toMatchObject({ label: 'No', allowEmptySubmitToCancel: true })
  yes.onChange('Check the result')
  no.onChange('Ask for a different path')
  expect(onAcceptFeedbackChange.mock.calls).toEqual([['Check the result']])
  expect(onRejectFeedbackChange.mock.calls).toEqual([['Ask for a different path']])
})

test.each(['project', 'user'])('%s settings grants are session-scoped and only offered on edits', scope => {
  const root = scope === 'project' ? state.getOriginalCwd() : homedir()
  const props = {
    filePath: join(root, '.claude', 'settings.json'),
    toolPermissionContext: getDefaultAppState().toolPermissionContext,
  }
  const write = getFilePermissionOptions({ ...props, operationType: 'write' })
  expect(write.map(item => item.value)).toEqual(['yes', 'yes-claude-folder', 'no'])
  expect(write[1]).toEqual({
    label: 'Yes, and allow EchoFlow AgentMates to edit its own settings for this session',
    value: 'yes-claude-folder',
    option: { type: 'accept-session', scope: scope === 'project' ? 'claude-folder' : 'global-claude-folder' },
  })
  const read = getFilePermissionOptions({ ...props, operationType: 'read' })
  expect(read.map(item => item.value)).toEqual(['yes', 'yes-session', 'no'])
  expect(read[1]?.option).toEqual({ type: 'accept-session' })
})

test('entering plan mode requires consent and changes only this session', () => {
  const transition = spyOn(state, 'handlePlanModeTransition').mockImplementation(() => {})
  try {
    const denied = prompt(EnterPlanModeTool)
    expect(denied.text).toContain('EchoFlow AgentMates wants to enter plan mode to explore and design an implementation approach.')
    expect(denied.text).toContain('In this mode, the assistant will:')
    expect(denied.text).toContain('No code changes will be made until you approve the plan.')
    denied.choose('no')
    expect(denied.confirm.onAllow).not.toHaveBeenCalled()
    expect(denied.confirm.onReject).toHaveBeenCalledTimes(1)
    expect(denied.onReject).toHaveBeenCalledTimes(1)
    expect(denied.onDone).toHaveBeenCalledTimes(1)
    expect(transition).not.toHaveBeenCalled()

    const accepted = prompt(EnterPlanModeTool)
    accepted.choose('yes')
    expect(accepted.confirm.onAllow.mock.calls).toEqual([[{}, [{ type: 'setMode', mode: 'plan', destination: 'session' }]]])
    expect(accepted.onDone).toHaveBeenCalledTimes(1)
    expect(accepted.onReject).not.toHaveBeenCalled()
    expect(transition).toHaveBeenCalledTimes(1)
  } finally {
    transition.mockRestore()
  }
})

test('plan exit uses the saved proposal and cancelling an empty plan grants nothing', async () => {
  const file = spyOn(plans, 'getPlanFilePath').mockReturnValue('fixture-plan.md')
  const plan = spyOn(plans, 'getPlan').mockReturnValue(null)
  try {
    const empty = prompt(ExitPlanModeV2Tool)
    expect(empty.text).toContain('EchoFlow AgentMates wants to exit plan mode')
    expect(empty.text).not.toContain('Proposed plan:')
    empty.menu?.onCancel?.()
    expect(empty.confirm.onReject).toHaveBeenCalledTimes(1)
    expect(empty.confirm.onAllow).not.toHaveBeenCalled()
    expect(empty.onDone).toHaveBeenCalledTimes(1)

    plan.mockReturnValue('Review the migration before rollout')
    const ready = prompt(ExitPlanModeV2Tool, { plan: 'Obsolete draft' })
    expect(ready.text).toContain('Proposed plan:')
    expect(ready.text).toContain('Review the migration before rollout')
    expect(ready.text).not.toContain('Obsolete draft')
    expect(ready.text).toContain('The plan is ready to execute. Would you like to proceed?')
    expect(ready.text).toContain('Describe what to change')
    expect(ready.text).toContain('shift+tab to approve with this feedback')
    await ready.choose('no')
    expect(ready.onDone).not.toHaveBeenCalled()
    expect(ready.confirm.onAllow).not.toHaveBeenCalled()
    expect(ready.confirm.onReject).not.toHaveBeenCalled()

    const revision = prompt(ExitPlanModeV2Tool, {}, menu => {
      const option = menu.options.find(item => item.value === 'no')
      if (option?.type === 'input') option.onChange('  Include rollback steps  ')
    })
    await revision.choose('no')
    expect(revision.confirm.onReject.mock.calls).toEqual([['Include rollback steps', undefined]])
    expect(revision.confirm.onAllow).not.toHaveBeenCalled()
    expect(revision.onDone).toHaveBeenCalledTimes(1)
  } finally {
    plan.mockRestore()
    file.mockRestore()
  }
})

test.each([
  ['yes', true, false],
  ['yes-dont-ask-again', true, true],
  ['no', false, false],
] as const)('sandbox host decision %s distinguishes one-time and remembered grants', (choice, allow, persistToSettings) => {
  const onUserResponse = mock()
  const view = dialog(<SandboxPermissionRequest hostPattern={{ host: 'docs.invalid' }} onUserResponse={onUserResponse} />)
  expect(view.text).toContain("Yes, and don't ask again for docs.invalid")
  expect(view.text).toContain('No, and describe what to do differently (esc)')
  view.choose(choice)
  expect(onUserResponse.mock.calls).toEqual([[{ allow, persistToSettings }]])
})

test('WebFetch denial grants nothing and a remembered choice authorizes only this host', () => {
  const input = { url: 'https://docs.invalid/path?q=private', prompt: 'Summarize' }
  const denied = prompt(WebFetchTool, input)
  expect(denied.text).toContain('Do you want to allow EchoFlow AgentMates to fetch this content?')
  expect(denied.text).toContain('No, and describe what to do differently (esc)')
  denied.choose('no')
  expect(denied.confirm.onAllow).not.toHaveBeenCalled()
  expect(denied.confirm.onReject).toHaveBeenCalledTimes(1)
  expect(denied.onDone).toHaveBeenCalledTimes(1)

  const allowed = prompt(WebFetchTool, input)
  allowed.choose('yes-dont-ask-again-domain')
  expect(allowed.confirm.onAllow.mock.calls).toEqual([[input, [{
    type: 'addRules', rules: [{ toolName: 'WebFetch', ruleContent: 'domain:docs.invalid' }],
    behavior: 'allow', destination: 'localSettings',
  }]]])
  expect(allowed.onDone).toHaveBeenCalledTimes(1)
  expect(allowed.confirm.onReject).not.toHaveBeenCalled()
})

test('skill approval names its content and remembers only the selected skill', () => {
  const input = { skill: 'review' }
  const view = prompt(SkillTool, input)
  expect(view.text).toContain('Use skill "review"?')
  expect(view.text).toContain('EchoFlow AgentMates may use instructions, code, or files from this Skill.')
  view.choose('yes-exact')
  expect(view.confirm.onAllow.mock.calls).toEqual([[input, [{
    type: 'addRules', rules: [{ toolName: 'Skill', ruleContent: 'review' }],
    behavior: 'allow', destination: 'localSettings',
  }]]])
  expect(view.onDone).toHaveBeenCalledTimes(1)
})

test.each([
  ['cancel', ['Mail'], '1 other app'],
  ['deny', ['Mail', 'Calendar'], '2 other apps'],
])('computer-use %s explains hidden apps and grants no capabilities', (choice, willHide, hidden) => {
  const onDone = mock()
  const request = {
    apps: [{ requestedName: 'Preview', resolved: { displayName: 'Preview', bundleId: 'org.example.preview' } }],
    requestedFlags: { clipboardRead: true },
    reason: 'Inspect the preview',
    willHide,
  }
  const view = dialog(<ComputerUseApproval request={request} onDone={onDone} />)
  expect(view.text).toContain('Deny, and describe what to do differently (esc)')
  expect(view.text).toContain(hidden + ' will be hidden during computer use.')
  if (choice === 'cancel') view.menu?.onCancel?.()
  else view.choose('deny')
  expect(onDone.mock.calls).toEqual([[{
    granted: [], denied: [],
    flags: { clipboardRead: false, clipboardWrite: false, systemKeyCombos: false },
  }]])
})

test('adding a deny rule explains the shortcuts, skips blanks and preserves its scope', () => {
  const onSubmit = mock()
  const input = spyOn(inputs, 'default')
  try {
    const view = dialog(<PermissionRuleInput onSubmit={onSubmit} onCancel={mock()} ruleBehavior="deny" />)
    expect(view.text).toContain('Add deny permission rule')
    expect(view.text).toContain('Enter to submit · Esc to cancel')
    const field = input.mock.calls[0]![0]
    field.onSubmit?.('   ')
    field.onSubmit?.('  WebFetch(domain:docs.invalid)  ')
    expect(onSubmit.mock.calls).toEqual([[{ toolName: 'WebFetch', ruleContent: 'domain:docs.invalid' }, 'deny']])
  } finally {
    input.mockRestore()
  }
})

test('opening a managed rule explains why it cannot be deleted and how to return', () => {
  const initial = getDefaultAppState()
  const view = dialog(<PermissionRuleList initialTab="allow" onExit={mock()} />, {
    ...initial, toolPermissionContext: { ...initial.toolPermissionContext, alwaysAllowRules: { policySettings: ['Read'] } },
  }, menu => {
    const rule = menu.options.find(item => item.label === 'Read')
    if (rule) menu.onChange?.(rule.value)
  })
  expect(view.text).toContain('Rule details')
  expect(view.text).toContain('Read')
  expect(view.text).toContain('This rule is configured by managed settings and cannot be modified.')
  expect(view.text).toContain('Esc to cancel')
  expect(view.text).not.toContain('Are you sure you want to delete this permission rule?')
})
