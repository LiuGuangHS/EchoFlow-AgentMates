import { feature } from 'bun:bundle'
import { expect, mock, spyOn, test } from 'bun:test'
import React from 'react'
import * as search from '../hooks/useSearchInput.js'
import * as tasks from '../hooks/useTasksV2.js'
import * as ink from '../ink.js'
import { TerminalSizeContext } from '../ink/components/TerminalSizeContext.js'
import { KeyboardEvent } from '../ink/events/keyboard-event.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../ink/parse-keypress.js'
import { renderToScreen } from '../ink/render-to-screen.js'
import { cellAtIndex } from '../ink/screen.js'
import { TerminalWriteProvider } from '../ink/useTerminalNotification.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as memory from '../utils/claudemd.js'
import * as config from '../utils/config.js'
import { AgentDetail } from './agents/AgentDetail.js'
import { AgentsList } from './agents/AgentsList.js'
import { ConfirmStep } from './agents/new-agent-creation/wizard-steps/ConfirmStep.js'
import { DescriptionStep } from './agents/new-agent-creation/wizard-steps/DescriptionStep.js'
import { MethodStep } from './agents/new-agent-creation/wizard-steps/MethodStep.js'
import * as select from './CustomSelect/select.js'
import { Config } from './Settings/Config.js'
import { SpinnerWithVerb } from './Spinner.js'
import * as inputs from './TextInput.js'
import { ThemePicker } from './ThemePicker.js'
import { WizardContext } from './wizard/WizardProvider.js'

function terminal(node: React.ReactElement, input = '', spinnerTipsEnabled = true) {
  const initial = getDefaultAppState()
  const store = createStore({
    ...initial,
    settings: {
      ...initial.settings, syntaxHighlightingDisabled: true, prefersReducedMotion: true, spinnerTipsEnabled,
    },
  })
  const columns = 130
  // Feed one key per render so that the next key sees the new focus and selection.
  const [keys] = parseMultipleKeypresses(INITIAL_STATE, input)
  const Box = ink.Box
  const boxes = keys.length ? spyOn(ink, 'Box').mockImplementation(function KeyBox(props) {
    React.useLayoutEffect(() => {
      if (!props.autoFocus || !props.onKeyDown) return
      const key = keys.shift()
      if (key?.kind === 'key') props.onKeyDown(new KeyboardEvent(key))
    })
    return <Box {...props} />
  }) : undefined
  try {
    const { screen } = renderToScreen(
      <TerminalSizeContext.Provider value={{ columns, rows: 48 }}>
        <TerminalWriteProvider value={() => {}}>
          <AppStoreContext.Provider value={store}>{node}</AppStoreContext.Provider>
        </TerminalWriteProvider>
      </TerminalSizeContext.Provider>,
      columns,
    )
    return Array.from({ length: screen.height * columns }, (_, index) =>
      cellAtIndex(screen, index).char,
    ).join('').replace(/\s+/g, ' ').trim()
  } finally {
    boxes?.mockRestore()
  }
}

const agent = {
  agentType: 'review-notes',
  source: 'projectSettings',
  whenToUse: 'After updating release notes',
  getSystemPrompt: () => 'Check the release notes for missing steps.',
  tools: [],
  model: 'inherit',
}

function wizard(step: React.ReactElement, input = '') {
  const context = {
    title: 'Create new agent',
    currentStepIndex: 1,
    totalSteps: 5,
    wizardData: { whenToUse: agent.whenToUse, finalAgent: agent, location: agent.source },
    updateWizardData: mock(), goNext: mock(), goBack: mock(), goToStep: mock(),
  }
  const text = terminal(<WizardContext.Provider value={context}>{step}</WizardContext.Provider>, input)
  return { text, ...context }
}

test('Enter on an empty agent list opens creation instead of selecting an agent', () => {
  const onCreateNew = mock()
  const onSelect = mock()
  const text = terminal(
    <AgentsList agents={[]} source="all" onCreateNew={onCreateNew} onSelect={onSelect} onBack={mock()} />,
    '\r',
  )
  expect(text).toContain('No agents found. Create specialized subagents that EchoFlow AgentMates can delegate to.')
  expect(text).toContain('Create new agent')
  expect(onCreateNew).toHaveBeenCalledTimes(1)
  expect(onSelect).not.toHaveBeenCalled()
})

test('Down then Enter opens the existing agent without starting a new one', () => {
  const onCreateNew = mock()
  const onSelect = mock()
  const text = terminal(
    <AgentsList agents={[agent]} source="all" onCreateNew={onCreateNew} onSelect={onSelect} onBack={mock()} />,
    '\x1b[B\r',
  )
  expect(text).toContain(agent.agentType)
  expect(text).not.toContain('No agents found.')
  expect(onSelect.mock.calls).toEqual([[agent]])
  expect(onCreateNew).not.toHaveBeenCalled()
})

test.each(['manual', 'generate'])('agent creation routes the %s option to the correct step', method => {
  const menu = spyOn(select, 'Select')
  try {
    const view = wizard(<MethodStep />)
    expect(view.text).toContain('Generate with EchoFlow AgentMates (recommended)')
    expect(view.text).toContain('Manual configuration')
    const props = menu.mock.calls[0]![0] as select.SelectProps<string>
    expect(props.options.map(option => option.value)).toEqual(['generate', 'manual'])
    props.onChange?.(method)
    expect(view.updateWizardData.mock.calls).toEqual([[{ method, wasGenerated: method === 'generate' }]])
    expect(view.goNext.mock.calls).toEqual(method === 'generate' ? [[]] : [])
    expect(view.goToStep.mock.calls).toEqual(method === 'manual' ? [[3]] : [])
  } finally {
    menu.mockRestore()
  }
})

test('description editing keeps the draft and accepts only nonblank usage guidance', () => {
  const TextInput = inputs.default
  let submitted = '   '
  const input = spyOn(inputs, 'default').mockImplementation(function Submit(props) {
    React.useLayoutEffect(() => { props.onSubmit?.(submitted) }, [])
    return <TextInput {...props} />
  })
  try {
    const invalid = wizard(<DescriptionStep />)
    expect(invalid.text).toContain('Description (when to use this agent)')
    expect(invalid.text).toContain('When should EchoFlow AgentMates use this agent?')
    expect(invalid.text).toContain(agent.whenToUse)
    expect(invalid.text).toContain('Description is required')
    expect(invalid.goNext).not.toHaveBeenCalled()
    expect(invalid.updateWizardData).not.toHaveBeenCalled()

    submitted = '  After merging changes  '
    const valid = wizard(<DescriptionStep />)
    expect(valid.updateWizardData.mock.calls).toEqual([[{ whenToUse: 'After merging changes' }]])
    expect(valid.goNext).toHaveBeenCalledTimes(1)
  } finally {
    input.mockRestore()
  }
})

test('agent confirmation and details distinguish usage guidance from the system prompt', () => {
  const onSave = mock()
  const onSaveAndEdit = mock()
  const confirmation = <ConfirmStep tools={[]} existingAgents={[]} onSave={onSave} onSaveAndEdit={onSaveAndEdit} />
  const confirm = wizard(confirmation, '\r')
  expect(onSave).toHaveBeenCalledTimes(1)
  expect(onSaveAndEdit).not.toHaveBeenCalled()
  wizard(confirmation, 'e')
  expect(onSave).toHaveBeenCalledTimes(1)
  expect(onSaveAndEdit).toHaveBeenCalledTimes(1)
  const detail = terminal(<AgentDetail agent={agent} tools={[]} onBack={mock()} />)
  for (const text of [confirm.text, detail]) {
    expect(text).toContain(agent.agentType)
    expect(text).toContain('Description (when to use this agent): ' + agent.whenToUse)
    expect(text).toContain('System prompt: ' + agent.getSystemPrompt())
  }
  expect(detail).toContain('Tools: None')
})

test('theme preview shows both sides of the diff and only commits a confirmed choice', () => {
  const onThemeSelect = mock()
  const onCancel = mock()
  const menu = spyOn(select, 'Select')
  try {
    const text = terminal(<ThemePicker onThemeSelect={onThemeSelect} onCancel={onCancel} skipExitHandling />)
    expect(text).toContain('console.log("Hello, World!");')
    expect(text).toContain('console.log("Hello, terminal!");')
    expect(text).toContain('Light mode')
    const choice = menu.mock.calls[0]![0] as select.SelectProps<string>
    choice.onCancel?.()
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onThemeSelect).not.toHaveBeenCalled()
    menu.mockClear()
    terminal(<ThemePicker onThemeSelect={onThemeSelect} onCancel={onCancel} skipExitHandling />)
    const options = menu.mock.calls[0]![0] as select.SelectProps<string>
    const light = options.options.find(option => option.label === 'Light mode')
    if (!light) throw new Error('Missing light theme')
    options.onChange?.(light.value)
    expect(onThemeSelect.mock.calls).toEqual([['light']])
    expect(onCancel).toHaveBeenCalledTimes(1)
  } finally {
    menu.mockRestore()
  }
})

function spinner(elapsed: number, paused = 0, enabled = true) {
  const now = Date.now()
  return terminal(
    <SpinnerWithVerb
      mode="thinking"
      loadingStartTimeRef={{ current: now - elapsed }}
      pauseStartTimeRef={{ current: now }}
      totalPausedMsRef={{ current: paused }}
      responseLengthRef={{ current: 0 }}
      overrideMessage="Reviewing"
      spinnerTip="Check the draft"
      verbose={false}
    />,
    '',
    enabled,
  )
}

test('spinner tips use active time and respect prior use and disabled reminders', () => {
  const list = spyOn(tasks, 'useTasksV2').mockReturnValue([])
  const global = spyOn(config, 'getGlobalConfig').mockReturnValue({ ...config.DEFAULT_GLOBAL_CONFIG, btwUseCount: 0 })
  try {
    expect(spinner(40_000, 10_000)).toContain('Tip: Check the draft')
    const first = spinner(40_001, 10_000)
    expect(first).toContain('Tip: Use /btw to ask a quick side question without interrupting the current task')
    expect(first).not.toContain('Check the draft')
    expect(spinner(1_800_001)).toContain('Tip: Use /clear to start fresh when switching topics and free up context')
    expect(spinner(60_000, 0, false)).toContain('Tip: Check the draft')
    global.mockReturnValue({ ...config.DEFAULT_GLOBAL_CONFIG, btwUseCount: 1 })
    expect(spinner(60_000)).toContain('Tip: Check the draft')
  } finally {
    global.mockRestore()
    list.mockRestore()
  }
})

test('an actionable task takes priority over blocked tasks and time-based spinner tips', () => {
  const list = spyOn(tasks, 'useTasksV2').mockReturnValue([
    { id: '1', subject: 'Publish', description: '', status: 'pending', blockedBy: ['2'], blocks: [] },
    { id: '2', subject: 'Check results', description: '', status: 'pending', blockedBy: [], blocks: ['1'] },
  ])
  try {
    const text = spinner(1_900_000)
    expect(text).toContain('Next: Check results')
    expect(text).not.toContain('Publish')
    expect(text).not.toContain('Tip:')
  } finally {
    list.mockRestore()
  }
})

test('notification search and keyboard selection change only the chosen setting', () => {
  const pushQuery = 'assistant decides'
  const initial: config.GlobalConfig = {
    ...config.DEFAULT_GLOBAL_CONFIG,
    agentPushNotifEnabled: false,
    taskCompleteNotifEnabled: false,
    preferredNotifChannel: 'notifications_disabled',
    inputNeededNotifEnabled: true,
  }
  let saved = initial
  const read = spyOn(config, 'getGlobalConfig').mockImplementation(() => saved)
  const write = spyOn(config, 'saveGlobalConfig').mockImplementation(update => { saved = update(saved) })
  const filter = spyOn(search, 'useSearchInput')
  const files = spyOn(memory, 'getMemoryFiles').mockReturnValue(
    Object.assign(Promise.resolve([]), { status: 'fulfilled', value: [] }),
  )
  function settingsFor(query: string, keys = '') {
    filter.mockReturnValue({ query, setQuery: mock(), cursorOffset: query.length, handleKeyDown: mock() })
    return terminal(
      <Config
        context={{ options: { mcpClients: [] } } as React.ComponentProps<typeof Config>['context']}
        setTabsHidden={mock()}
        onClose={mock()}
      />,
      keys,
    )
  }
  try {
    const enterAndRight = '\r\x1b[C'
    if (feature('KAIROS') || feature('KAIROS_PUSH_NOTIFICATION')) {
      expect(settingsFor(pushQuery)).toContain('Push when the assistant decides false')
      expect(settingsFor(pushQuery, enterAndRight)).toContain('Push when the assistant decides true')
      expect(saved).toEqual({ ...initial, agentPushNotifEnabled: true })
      expect(settingsFor('push when idle', enterAndRight)).toContain('Push when idle true')
      expect(settingsFor('push when input needed', enterAndRight)).toContain('Push when input needed false')
      expect(saved).toEqual({
        ...initial, agentPushNotifEnabled: true, taskCompleteNotifEnabled: true, inputNeededNotifEnabled: false,
      })
      expect(write).toHaveBeenCalledTimes(3)
    } else {
      expect(settingsFor(pushQuery)).toContain('No settings match "assistant decides"')
      expect(settingsFor('notifications', enterAndRight)).toContain('Notifications Auto')
      expect(saved).toEqual({ ...initial, preferredNotifChannel: 'auto' })
      expect(write).toHaveBeenCalledTimes(1)
    }
  } finally {
    files.mockRestore()
    filter.mockRestore()
    write.mockRestore()
    read.mockRestore()
  }
})
