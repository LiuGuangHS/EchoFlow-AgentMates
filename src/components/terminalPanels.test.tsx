import { feature } from 'bun:bundle'
import { expect, expectTypeOf, mock, spyOn, test } from 'bun:test'
import figures from 'figures'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { createToolUseContext } from '../../tests/fixtures/toolUseContext.js'
import * as bootstrap from '../bootstrap/state.js'
import * as tasks from '../hooks/useTasksV2.js'
import * as ink from '../ink.js'
import { TerminalSizeContext } from '../ink/components/TerminalSizeContext.js'
import { renderToScreen, scanPositions } from '../ink/render-to-screen.js'
import { createRoot, type Root } from '../ink/root.js'
import { cellAtIndex } from '../ink/screen.js'
import { TerminalWriteProvider } from '../ink/useTerminalNotification.js'
import { DEFAULT_BINDINGS } from '../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../keybindings/KeybindingContext.js'
import { parseBindings } from '../keybindings/parser.js'
import type { KeybindingContextName, ParsedKeystroke } from '../keybindings/types.js'
import * as memoryPaths from '../memdir/paths.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import { createTaskStateBase } from '../Task.js'
import { FileReadTool } from '../tools/FileReadTool/FileReadTool.js'
import { GlobTool } from '../tools/GlobTool/GlobTool.js'
import { type CustomAgentDefinition, parseAgentFromMarkdown } from '../tools/AgentTool/loadAgentsDir.js'
import * as memory from '../utils/claudemd.js'
import * as config from '../utils/config.js'
import { runWithCwdOverride } from '../utils/cwd.js'
import { parseFrontmatter } from '../utils/frontmatterParser.js'
import { getFsImplementation } from '../utils/fsOperations.js'
import { withTimeout } from '../utils/sleep.js'
import { AgentDetail } from './agents/AgentDetail.js'
import * as agentFiles from './agents/agentFileUtils.js'
import { AgentsList } from './agents/AgentsList.js'
import { CreateAgentWizard } from './agents/new-agent-creation/CreateAgentWizard.js'
import type { AgentWizardData } from './agents/new-agent-creation/types.js'
import { ColorStep } from './agents/new-agent-creation/wizard-steps/ColorStep.js'
import { ConfirmStep } from './agents/new-agent-creation/wizard-steps/ConfirmStep.js'
import { ConfirmStepWrapper } from './agents/new-agent-creation/wizard-steps/ConfirmStepWrapper.js'
import { DescriptionStep } from './agents/new-agent-creation/wizard-steps/DescriptionStep.js'
import { MemoryStep } from './agents/new-agent-creation/wizard-steps/MemoryStep.js'
import { MethodStep } from './agents/new-agent-creation/wizard-steps/MethodStep.js'
import { ModelStep } from './agents/new-agent-creation/wizard-steps/ModelStep.js'
import { PromptStep } from './agents/new-agent-creation/wizard-steps/PromptStep.js'
import { ToolsStep } from './agents/new-agent-creation/wizard-steps/ToolsStep.js'
import * as select from './CustomSelect/select.js'
import { PromptInputFooterSuggestions } from './PromptInput/PromptInputFooterSuggestions.js'
import { ScheduledTaskWizard } from './scheduled-tasks/ScheduledTaskWizard.js'
import { NameStep } from './scheduled-tasks/steps/NameStep.js'
import { MCPListPanel } from './mcp/MCPListPanel.js'
import type { ScheduledTaskWizardData } from './scheduled-tasks/types.js'
import { Config } from './Settings/Config.js'
import { BriefIdleStatus, SpinnerWithVerb } from './Spinner.js'
import { GlimmerMessage } from './Spinner/GlimmerMessage.js'
import { ThemePicker } from './ThemePicker.js'
import { TreeSelect } from './ui/TreeSelect.js'
import type { WizardContextValue, WizardProviderProps, WizardStepComponent } from './wizard/types.js'
import { useWizard } from './wizard/useWizard.js'
import { WizardContext, WizardProvider } from './wizard/WizardProvider.js'

function terminal(
  node: React.ReactElement,
  { initial = getDefaultAppState(), spinnerTipsEnabled = true } = {},
) {
  const store = createStore<AppState>({
    ...initial,
    settings: {
      ...initial.settings, syntaxHighlightingDisabled: true, prefersReducedMotion: true, spinnerTipsEnabled,
    },
  })
  const columns = 130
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
}

const rawSystemPrompt = 'Check the release notes for missing steps.'
const agent: CustomAgentDefinition = {
  agentType: 'review-notes',
  source: 'projectSettings',
  whenToUse: 'After updating release notes',
  rawSystemPrompt,
  getSystemPrompt: () => rawSystemPrompt,
  rawTools: [],
  tools: [],
  model: 'inherit',
}

type AgentContext = WizardContextValue<AgentWizardData>

function agentStep(Step: WizardStepComponent<AgentWizardData>, data: AgentWizardData = {}) {
  const navigation = {
    title: 'Create new agent',
    currentStepIndex: 1,
    totalSteps: 5,
    showStepCounter: false,
    goNext: mock<AgentContext['goNext']>(),
    goBack: mock<AgentContext['goBack']>(),
    goToStep: mock<AgentContext['goToStep']>(),
    cancel: mock<AgentContext['cancel']>(),
  }
  const context = {
    ...navigation,
    wizardData: {
      agentType: agent.agentType,
      whenToUse: agent.whenToUse,
      systemPrompt: agent.rawSystemPrompt,
      location: agent.source,
      selectedTools: agent.rawTools,
      finalAgent: agent,
      ...data,
    },
    setWizardData: mock<AgentContext['setWizardData']>(),
    updateWizardData: mock<AgentContext['updateWizardData']>(),
  } satisfies AgentContext
  const node = <WizardContext.Provider value={navigation}><Step {...context} /></WizardContext.Provider>
  return { node, ...context }
}

// These flows need a readable TTY so the same mounted steps handle Enter and Esc.
async function interactivePanel(node: React.ReactElement) {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(enabled: boolean) { this.isRaw = enabled },
  })
  const stdout = Object.assign(new PassThrough(), { columns: 130, rows: 48, isTTY: false })
  let frame = ''
  stdout.setEncoding('utf8')
  stdout.on('data', (chunk: string) => {
    const text = Bun.stripANSI(chunk).trim()
    if (text) frame = text
  })
  const active = new Set<KeybindingContextName>()
  const chord: React.RefObject<ParsedKeystroke[] | null> = { current: null }
  const tree = (
    <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
      <KeybindingProvider
        bindings={parseBindings(DEFAULT_BINDINGS)}
        pendingChord={null}
        pendingChordRef={chord}
        setPendingChord={(value: ParsedKeystroke[] | null) => { chord.current = value }}
        activeContexts={active}
        registerActiveContext={(name: KeybindingContextName) => active.add(name)}
        unregisterActiveContext={(name: KeybindingContextName) => active.delete(name)}
        handlerRegistryRef={{ current: new Map() }}
      >
        {node}
      </KeybindingProvider>
    </AppStoreContext.Provider>
  )
  let app: Root | undefined
  async function unmount() {
    try {
      app?.unmount()
      await app?.waitUntilExit()
    } finally {
      stdin.destroy()
      stdout.destroy()
    }
  }
  try {
    app = await createRoot({ stdin, stdout, stderr: stdout, exitOnCtrlC: false, patchConsole: false })
    app.render(tree)
  } catch (error) {
    await unmount()
    throw error
  }
  return {
    async press(key: string, next?: string) {
      if (key) stdin.write(key)
      await setImmediate()
      if (next) {
        const deadline = Date.now() + 1500
        while (!frame.includes(next) && Date.now() < deadline) await Bun.sleep(10)
        expect(frame).toContain(next)
      }
      return frame
    },
    [Symbol.asyncDispose]: unmount,
  }
}

test('wizard steps receive their own draft and merge edits before the final submission', async () => {
  type Draft = { name: string; model?: string; ['__proto__']: { keep: boolean } }
  type RequiredDraftProps = WizardProviderProps<Draft>
  expectTypeOf<typeof MethodStep>().not.toExtend<WizardStepComponent<ScheduledTaskWizardData>>()
  expectTypeOf<typeof NameStep>().not.toExtend<WizardStepComponent<AgentWizardData>>()
  expectTypeOf<Omit<RequiredDraftProps, 'initialData'>>().not.toExtend<RequiredDraftProps>()
  expectTypeOf<ReturnType<typeof useWizard>>().not.toExtend<{ wizardData: unknown }>()
  const original = Object.freeze({ name: 'previous', ['__proto__']: { keep: true } })
  const submitted = Promise.withResolvers<Draft>()
  const done = mock((data: Draft) => submitted.resolve(data))
  function Edit({ wizardData, setWizardData, updateWizardData, goNext }: WizardContextValue<Draft>) {
    const { currentStepIndex, totalSteps } = useWizard()
    return (
      <ink.Box autoFocus onKeyDown={() => {
        setWizardData(previous => ({ ...previous, name: previous.name + '-edited' }))
        updateWizardData({ model: 'local' })
        goNext()
      }}>
        <ink.Text>{currentStepIndex + 1}/{totalSteps} {wizardData.name}</ink.Text>
      </ink.Box>
    )
  }
  await using panel = await interactivePanel(
    <WizardProvider<Draft> initialData={original} steps={[Edit]} onComplete={done} />,
  )
  expect(await panel.press('', '1/1')).toContain('1/1 previous')
  expect(done).not.toHaveBeenCalled()
  await panel.press('\r')
  await withTimeout(submitted.promise, 1000, 'The last step did not submit the draft')
  expect(done.mock.calls).toEqual([[{ name: 'previous-edited', model: 'local', ['__proto__']: { keep: true } }]])
  expect(Object.getPrototypeOf(done.mock.calls[0][0])).toBe(Object.prototype)
  expect(original.name).toBe('previous')
})

test('manual agent creation goes back through the visited steps and cancels at location', async () => {
  const cancelled = Promise.withResolvers<void>()
  const onCancel = mock(() => cancelled.resolve())
  const onComplete = mock<(message: string) => void>()
  await using panel = await interactivePanel(
    <CreateAgentWizard tools={[]} existingAgents={[]} onComplete={onComplete} onCancel={onCancel} />,
  )
  await panel.press('', 'Choose location')
  await panel.press('1', 'Creation method')
  await panel.press('2', 'Enter a unique identifier')
  await panel.press('review-notes\r', 'Enter the system prompt')
  const back = await panel.press('\x1b', 'Enter a unique identifier')
  expect(back).toContain('review-notes')
  await panel.press('\x1b', 'Creation method')
  await panel.press('\x1b', 'Choose location')
  expect(onCancel).not.toHaveBeenCalled()
  await panel.press('\x1b')
  await withTimeout(cancelled.promise, 1000, 'Esc did not cancel agent creation')
  expect(onCancel).toHaveBeenCalledTimes(1)
  expect(onComplete).not.toHaveBeenCalled()
})

test('manual creation saves the reviewed agent only after confirmation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'manual-agent-'))
  try {
    using cwd = spyOn(bootstrap, 'getCwdState').mockReturnValue(root)
    using memory = spyOn(memoryPaths, 'isAutoMemoryEnabled').mockReturnValue(false)
    const saved = Promise.withResolvers<string>()
    const onComplete = mock((message: string) => saved.resolve(message))
    const file = join(root, '.claude', 'agents', 'review-notes.md')
    await using panel = await interactivePanel(
      <CreateAgentWizard tools={[FileReadTool]} existingAgents={[]} onComplete={onComplete} onCancel={mock()} />,
    )
    await panel.press('', 'Choose location')
    await panel.press('1', 'Creation method')
    await panel.press('2', 'Enter a unique identifier')
    await panel.press('review-notes\r', 'Enter the system prompt')
    await panel.press('\r', 'System prompt is required')
    expect(onComplete).not.toHaveBeenCalled()
    await panel.press(rawSystemPrompt, rawSystemPrompt)
    await panel.press('\r', 'Description (when to use this agent)')
    await panel.press(agent.whenToUse + '\r', 'Read-only tools')
    await panel.press('\r', 'Model determines')
    await panel.press('\r', 'Choose background color')
    const review = await panel.press('\r', 'Confirm and save')
    expect(review).toContain(rawSystemPrompt)
    expect(review).toContain(agent.whenToUse)
    expect(await Bun.file(file).exists()).toBe(false)
    await panel.press('s')
    const message = await withTimeout(saved.promise, 1500, 'Saving the reviewed agent did not finish')
    expect(Bun.stripANSI(message)).toBe('Created agent: review-notes')
    expect(onComplete).toHaveBeenCalledTimes(1)
    const { frontmatter, content } = parseFrontmatter(await readFile(file, 'utf8'))
    expect(frontmatter).toMatchObject({ name: 'review-notes', description: agent.whenToUse })
    expect(content.trim()).toBe(rawSystemPrompt)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('editing an older scheduled task keeps metadata and requires a valid time before review', async () => {
  using text = spyOn(ink, 'Text')
  using project = spyOn(bootstrap, 'getProjectRoot').mockReturnValue('/fixture')
  const original = Object.freeze({
    name: 'report', description: 'digest', prompt: '  review changes  ',
    model: 'legacy-model', worktree: true, providerId: 'legacy-provider',
    frequency: 'legacy', scheduledTime: '08:60', cron: '30 9 * * 1-5',
  })
  const submitted = Promise.withResolvers<ScheduledTaskWizardData>()
  const done = mock((data: ScheduledTaskWizardData) => submitted.resolve(data))
  await using panel = await interactivePanel(
    <ScheduledTaskWizard mode="edit" initialData={original} onComplete={done} onCancel={mock()} />,
  )
  await panel.press('', 'Edit scheduled task (1/8)')
  for (const label of [
    'Briefly describe', 'Enter the prompt', 'Model determines',
    'Choose the permission mode', 'Select the folder', 'How often',
  ]) {
    await panel.press('\r', label)
  }
  await panel.press('4', 'Schedule time')
  expect(await panel.press('\r', 'Enter a valid time')).toContain('Schedule time')
  expect(text.mock.calls.some(([props]) =>
    props.children === 'Enter a valid time from 00:00 to 23:59.' && props.color === 'error',
  )).toBe(true)
  expect(done).not.toHaveBeenCalled()
  expect(await panel.press('\x7f', '08:6\n')).not.toContain('Enter a valid time')
  await panel.press('\x7f', '08:\n')
  expect(await panel.press('15', '08:15')).toContain('Schedule time')
  await panel.press('\r', 'Review & confirm')
  await panel.press('\r')
  await withTimeout(submitted.promise, 1000, 'The task was not confirmed')
  expect(done.mock.calls).toEqual([[{
    ...original, prompt: 'review changes', permissionMode: 'ask', folder: '/fixture',
    frequency: 'weekdays', scheduledTime: '08:15', cron: '15 8 * * 1-5',
  }]])
})

test('an agent MCP shared by two owners is listed under each, then selected once', async () => {
  const entry = {
    name: 'notes', transport: 'stdio' as const, sourceAgents: ['reviewer', 'editor'],
    command: 'fixture', needsAuth: false as const,
  }
  const select = mock()
  await using panel = await interactivePanel(
    <MCPListPanel servers={[]} agentServers={[entry]} onSelectServer={mock()} onSelectAgentServer={select} onComplete={mock()} />,
  )
  const frame = await panel.press('', '@editor')
  expect(frame).toContain('@reviewer')
  expect(frame.match(/notes/g)).toHaveLength(2)
  await panel.press('\r')
  expect(select.mock.calls).toEqual([[entry]])
})

test('tree navigation expands and collapses a focused node with numeric ID zero', async () => {
  const child = { id: 1, value: 'child', label: 'Child', description: 'Branch' }
  const nodes = [{ id: 0, value: 'root', label: '根', description: 'Root', children: [child] }]
  const onExpand = mock()
  const onCollapse = mock()
  const props = { nodes, focusNodeId: 0, onExpand, onCollapse, onSelect: mock() }
  await using closedPanel = await interactivePanel(<TreeSelect {...props} />)
  const closed = await closedPanel.press('', '根')
  await closedPanel.press('\x1b[C')
  expect(closed).not.toContain('Child')
  expect(onExpand.mock.calls).toEqual([[0]])
  await using openPanel = await interactivePanel(<TreeSelect {...props} layout="compact" isNodeExpanded={() => true} />)
  const open = await openPanel.press('', '根')
  await openPanel.press('\x1b[D')
  expect(open).toContain('Child')
  expect(open).toContain('Branch')
  expect(onCollapse.mock.calls).toEqual([[0]])
})

test('two-column selection aligns descriptions after wide labels and the selected mark', () => {
  const store = createStore(getDefaultAppState())
  const options = [
    { value: 'a', label: 'A', description: 'First column' },
    { value: 'b', label: '开发工具', description: 'Second column' },
  ]
  const { screen } = renderToScreen(
    <AppStoreContext.Provider value={store}>
      <select.Select options={options} defaultValue="b" />
    </AppStoreContext.Provider>,
    80,
  )
  const [first] = scanPositions(screen, 'First column')
  const [second] = scanPositions(screen, 'Second column')
  expect(first.col).toBe(second.col)
  expect(first.row).toBeLessThan(second.row)
  expect(first.col).toBeGreaterThan(10)
})

test('Enter on an empty agent list opens creation instead of selecting an agent', async () => {
  const onCreateNew = mock()
  const onSelect = mock()
  await using panel = await interactivePanel(
    <AgentsList agents={[]} source="all" onCreateNew={onCreateNew} onSelect={onSelect} onBack={mock()} />,
  )
  const text = await panel.press('', 'Create new agent')
  await panel.press('\r')
  expect(text).toContain('No agents found. Create specialized subagents that EchoFlow AgentMates can delegate to.')
  expect(text).toContain('Create new agent')
  expect(onCreateNew).toHaveBeenCalledTimes(1)
  expect(onSelect).not.toHaveBeenCalled()
})

test('Down then Enter opens the existing agent without starting a new one', async () => {
  const onCreateNew = mock()
  const onSelect = mock()
  await using panel = await interactivePanel(
    <AgentsList agents={[agent]} source="all" onCreateNew={onCreateNew} onSelect={onSelect} onBack={mock()} />,
  )
  await panel.press('', 'Create new agent')
  const text = await panel.press('\x1b[B', figures.pointer + ' ' + agent.agentType)
  await panel.press('\r')
  expect(text).toContain(agent.agentType)
  expect(text).not.toContain('No agents found.')
  expect(onSelect.mock.calls).toEqual([[agent]])
  expect(onCreateNew).not.toHaveBeenCalled()
})

test.each(['manual', 'generate'])('agent creation routes the %s option to the correct step', async method => {
  using menu = spyOn(select, 'Select')
  const view = agentStep(MethodStep)
  await using panel = await interactivePanel(view.node)
  const text = await panel.press('', 'Creation method')
  expect(text).toContain('Generate with EchoFlow AgentMates (recommended)')
  expect(text).toContain('Manual configuration')
  const props = menu.mock.calls[0][0]
  expect(props.options.map(option => option.value)).toEqual(['generate', 'manual'])
  await panel.press(method === 'generate' ? '1' : '2')
  expect(view.updateWizardData.mock.calls).toEqual([[{ method, wasGenerated: method === 'generate' }]])
  expect(view.goNext.mock.calls).toEqual(method === 'generate' ? [[]] : [])
  expect(view.goToStep.mock.calls).toEqual(method === 'manual' ? [[3]] : [])
})

test('the creation wizard takes the manual path from location to agent identifier', async () => {
  const onComplete = mock<(message: string) => void>()
  const onCancel = mock<() => void>()
  await using panel = await interactivePanel(
    <CreateAgentWizard tools={[]} existingAgents={[]} onComplete={onComplete} onCancel={onCancel} />,
  )
  await panel.press('', 'Choose location')
  await panel.press('1', 'Creation method')
  await panel.press('2', 'Enter a unique identifier for your agent')
  expect(onComplete).not.toHaveBeenCalled()
  expect(onCancel).not.toHaveBeenCalled()
})

test('description editing keeps the draft and accepts only nonblank usage guidance', async () => {
  const view = agentStep(DescriptionStep)
  await using panel = await interactivePanel(view.node)
  const text = await panel.press('', 'Description (when to use this agent)')
  expect(text).toContain('When should EchoFlow AgentMates use this agent?')
  expect(text).toContain(agent.whenToUse)
  await panel.press('\x7f'.repeat(agent.whenToUse.length), 'e.g., use this agent')
  await panel.press('   ')
  await panel.press('\r', 'Description is required')
  expect(view.goNext).not.toHaveBeenCalled()
  expect(view.updateWizardData).not.toHaveBeenCalled()

  await panel.press('  After merging changes  ', 'After merging changes')
  await panel.press('\r')
  expect(view.updateWizardData.mock.calls).toEqual([[{ whenToUse: 'After merging changes' }]])
  expect(view.goNext).toHaveBeenCalledTimes(1)
})

test('system prompt submission trims the draft and keeps the wizard on an empty prompt', async () => {
  const empty = agentStep(PromptStep, { systemPrompt: '  ' })
  await using blank = await interactivePanel(empty.node)
  await blank.press('', 'Enter the system prompt')
  await blank.press('\r', 'System prompt is required')
  expect(empty.updateWizardData).not.toHaveBeenCalled()
  expect(empty.goNext).not.toHaveBeenCalled()
  const edited = agentStep(PromptStep, { systemPrompt: '  Review\nchanges  ' })
  await using panel = await interactivePanel(edited.node)
  await panel.press('', 'Review')
  await panel.press('\r')
  expect(edited.updateWizardData.mock.calls).toEqual([[{ systemPrompt: 'Review\nchanges' }]])
  expect(edited.goNext).toHaveBeenCalledTimes(1)
})

test('model selection preserves a custom model and cancel returns without saving', async () => {
  const choice = agentStep(ModelStep, { selectedModel: 'fixture-model' })
  await using panel = await interactivePanel(choice.node)
  await panel.press('', 'Current model (custom ID)')
  await panel.press('\r')
  expect(choice.updateWizardData.mock.calls).toEqual([[{ selectedModel: 'fixture-model' }]])
  expect(choice.goNext).toHaveBeenCalledTimes(1)
  const back = agentStep(ModelStep)
  const cancelled = Promise.withResolvers<void>()
  back.goBack.mockImplementation(() => cancelled.resolve())
  await using previous = await interactivePanel(back.node)
  await previous.press('', 'Select model')
  await previous.press('\x1b')
  await withTimeout(cancelled.promise, 1000, 'Esc did not cancel model selection')
  expect(back.goBack).toHaveBeenCalledTimes(1)
  expect(back.updateWizardData).not.toHaveBeenCalled()
  expect(back.goNext).not.toHaveBeenCalled()
})

test('tool selection distinguishes no tools, a subset and inheriting all tools', async () => {
  const step = (props: AgentContext) => <ToolsStep {...props} tools={[FileReadTool, GlobTool]} />
  for (const selectedTools of [[], [FileReadTool.name], [FileReadTool.name, GlobTool.name]]) {
    const choice = agentStep(step, { selectedTools })
    await using panel = await interactivePanel(choice.node)
    await panel.press('', 'Select tools')
    await panel.press('\r')
    expect(choice.updateWizardData.mock.calls).toEqual([[{
      selectedTools: selectedTools.length === 2 ? undefined : selectedTools,
    }]])
    expect(choice.goNext).toHaveBeenCalledTimes(1)
  }
})

test('Esc after toggling tools returns without committing the selection', async () => {
  const step = (props: AgentContext) => <ToolsStep {...props} tools={[FileReadTool, GlobTool]} />
  const choice = agentStep(step, { selectedTools: [FileReadTool.name] })
  const cancelled = Promise.withResolvers<void>()
  choice.goBack.mockImplementation(() => cancelled.resolve())
  await using panel = await interactivePanel(choice.node)
  await panel.press('', '1 of 2 tools selected')
  await panel.press('\x1b[B\r', 'All tools selected')
  await panel.press('\x1b')
  await withTimeout(cancelled.promise, 1000, 'Esc did not cancel tool selection')
  expect(choice.goBack).toHaveBeenCalledTimes(1)
  expect(choice.updateWizardData).not.toHaveBeenCalled()
  expect(choice.goNext).not.toHaveBeenCalled()
})

test('choosing a color builds an editable agent with the original prompt and tool selection', async () => {
  for (const selectedTools of [undefined, [], ['Bash']]) {
    const view = agentStep(ColorStep, { selectedTools, finalAgent: undefined })
    await using panel = await interactivePanel(view.node)
    await panel.press('', 'Choose background color')
    await panel.press('\r')
    const created = view.updateWizardData.mock.calls[0]?.[0].finalAgent
    expect(created?.rawSystemPrompt).toBe(rawSystemPrompt)
    expect(created?.getSystemPrompt()).toBe(rawSystemPrompt)
    expect(created).toHaveProperty('rawTools', selectedTools)
    expect(created?.tools).toEqual(selectedTools)
    expect(view.goNext).toHaveBeenCalledTimes(1)
  }
})

test('saving a project memory agent keeps runtime memory out of the Markdown body', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-wizard-'))
  const enabled = spyOn(memoryPaths, 'isAutoMemoryEnabled').mockReturnValue(true)
  // Memory prompts start a background mkdir. Keep that work out of fixture cleanup.
  const mkdir = spyOn(getFsImplementation(), 'mkdir').mockResolvedValue(undefined)
  const save = spyOn(agentFiles, 'saveAgentToFile')
  try {
    await runWithCwdOverride(root, async () => {
      const view = agentStep(MemoryStep)
      await using memoryPanel = await interactivePanel(view.node)
      await memoryPanel.press('', 'Project scope')
      await memoryPanel.press('1')
      const finalAgent = view.updateWizardData.mock.calls[0]?.[0].finalAgent
      if (!finalAgent) throw new Error('Expected a configured agent')
      const runtimePrompt = finalAgent.getSystemPrompt()
      expect(runtimePrompt).toContain(join(root, '.claude', 'agent-memory', agent.agentType))
      const onComplete = mock<(message: string) => void>()
      const confirmation = agentStep(
        props => <ConfirmStepWrapper {...props} tools={[]} existingAgents={[]} onComplete={onComplete} />,
        { finalAgent },
      )
      await using panel = await interactivePanel(confirmation.node)
      await panel.press('', 'Confirm and save')
      await panel.press('\r')
      expect(save).toHaveBeenCalledTimes(1)
      await save.mock.results[0]?.value
      expect(onComplete).toHaveBeenCalledTimes(1)
      const dir = join(root, '.claude', 'agents')
      const path = join(dir, agent.agentType + '.md')
      const { frontmatter, content } = parseFrontmatter(await readFile(path, 'utf8'))
      expect(frontmatter.memory).toBe('project')
      expect(frontmatter.tools).toEqual([])
      expect(content.trim()).toBe(rawSystemPrompt)
      const reloaded = parseAgentFromMarkdown(path, dir, frontmatter, content, 'projectSettings')
      expect(reloaded?.getSystemPrompt()).toBe(runtimePrompt)

      const back = agentStep(MemoryStep, { finalAgent })
      await using memoryChoice = await interactivePanel(back.node)
      await memoryChoice.press('', 'None (no persistent memory)')
      await memoryChoice.press('2')
      const cleared = back.updateWizardData.mock.calls[0]?.[0].finalAgent
      expect(cleared?.memory).toBeUndefined()
      expect(cleared?.getSystemPrompt()).toBe(rawSystemPrompt)
    })
  } finally {
    save.mockRestore()
    mkdir.mockRestore()
    enabled.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test.each([
  { paste: 's', key: 's', action: 'save' },
  { paste: 'return', key: '\r', action: 'save' },
  { paste: 'e', key: 'e', action: 'edit' },
])('agent confirmation ignores pasted "$paste" and accepts the next shortcut', async ({ paste, key, action }) => {
  const actions: string[] = []
  const confirmation = (props: AgentContext) => (
    <ConfirmStep
      {...props} tools={[]} existingAgents={[]}
      onSave={() => actions.push('save')} onSaveAndEdit={() => actions.push('edit')}
    />
  )
  await using panel = await interactivePanel(
    <WizardProvider<AgentWizardData>
      steps={[confirmation]} initialData={{ finalAgent: agent }} onComplete={mock()}
    />,
  )
  await panel.press('', 'Confirm and save')
  await panel.press('\x1b[200~' + paste + '\x1b[201~')
  expect(actions).toEqual([])
  await panel.press('\x1b[200~\r\x1b[201~')
  expect(actions).toEqual([])
  await panel.press(key)
  expect(actions).toEqual([action])
})

test('agent confirmation and details distinguish usage guidance from the system prompt', async () => {
  const onSave = mock()
  const onSaveAndEdit = mock()
  const confirmation = (props: AgentContext) => (
    <ConfirmStep {...props} tools={[]} existingAgents={[]} onSave={onSave} onSaveAndEdit={onSaveAndEdit} />
  )
  await using panel = await interactivePanel(agentStep(confirmation).node)
  const confirm = await panel.press('', 'Confirm and save')
  await panel.press('\r')
  expect(onSave).toHaveBeenCalledTimes(1)
  expect(onSaveAndEdit).not.toHaveBeenCalled()
  await panel.press('e')
  expect(onSave).toHaveBeenCalledTimes(1)
  expect(onSaveAndEdit).toHaveBeenCalledTimes(1)
  const detail = terminal(<AgentDetail agent={agent} tools={[]} onBack={mock()} />)
  for (const text of [confirm.replace(/\s+/g, ' '), detail]) {
    expect(text).toContain(agent.agentType)
    expect(text).toContain('Description (when to use this agent): ' + agent.whenToUse)
    expect(text).toContain('System prompt: ' + agent.getSystemPrompt())
  }
  expect(detail).toContain('Tools: None')
})

test('theme preview shows both sides of the diff and only commits a confirmed choice', async () => {
  const onThemeSelect = mock()
  const cancelled = Promise.withResolvers<void>()
  const onCancel = mock(() => cancelled.resolve())
  const picker = <ThemePicker onThemeSelect={onThemeSelect} onCancel={onCancel} skipExitHandling />
  await using preview = await interactivePanel(picker)
  const text = await preview.press('', 'Light mode')
  expect(text).toContain('console.log("Hello, World!");')
  expect(text).toContain('console.log("Hello, terminal!");')
  await preview.press('\x1b')
  await withTimeout(cancelled.promise, 1000, 'Esc did not cancel theme preview')
  expect(onCancel).toHaveBeenCalledTimes(1)
  expect(onThemeSelect).not.toHaveBeenCalled()
  await using confirm = await interactivePanel(picker)
  const options = await confirm.press('', 'Light mode')
  const light = options.match(/(\d+)\.\s+Light mode[ \t]*$/m)
  if (!light) throw new Error('Missing light theme')
  await confirm.press(light[1])
  expect(onThemeSelect.mock.calls).toEqual([['light']])
  expect(onCancel).toHaveBeenCalledTimes(1)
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
    { spinnerTipsEnabled: enabled },
  )
}

test('shimmer moves over wide and combining characters without splitting or dropping the message', () => {
  const message = 'A中文🚀e\u0301Z'
  function Animated() {
    const [index, advance] = React.useState(1)
    React.useLayoutEffect(() => { if (index < 6) advance(index + 1) }, [index])
    return <ink.Text><GlimmerMessage
      message={message}
      mode="thinking"
      messageColor="claude"
      glimmerIndex={index}
      flashOpacity={0}
      shimmerColor="claudeShimmer"
    /></ink.Text>
  }
  expect(terminal(<Animated />)).toBe(message)
})

test('the suggestions overlay scrolls to the active resource and preserves wide paths', () => {
  const suggestions = [
    { id: 'file-start', displayText: 'off-screen.ts' },
    { id: 'file-next', displayText: 'second.ts' },
    { id: 'file-doc', displayText: '文档/指南.md', description: 'current\nfile' },
    { id: 'agent-review', displayText: 'review' },
    { id: 'file-last', displayText: 'last.ts' },
    { id: 'mcp-resource-guide', displayText: 'guide', description: 'resource' },
  ]
  const text = terminal(<PromptInputFooterSuggestions suggestions={suggestions} selectedSuggestion={5} overlay />)
  expect(text).not.toContain('off-screen.ts')
  expect(text).toContain('+ 文档/指南.md – current file')
  expect(text).toContain('* review')
  expect(text).toContain('◇ guide – resource')
})

test('brief status counts active local tasks and shows remote progress during reconnect', () => {
  const initial = getDefaultAppState()
  const local: AppState = {
    ...initial,
    tasks: {
      active: { ...createTaskStateBase('active', 'monitor_mcp', 'watch'), type: 'monitor_mcp', status: 'running' },
      done: { ...createTaskStateBase('done', 'monitor_mcp', 'finished'), type: 'monitor_mcp', status: 'completed' },
    },
  }
  expect(terminal(<BriefIdleStatus />, { initial: local })).toBe('1 in background')
  expect(terminal(<BriefIdleStatus />, {
    initial: { ...initial, remoteConnectionStatus: 'reconnecting', remoteBackgroundTaskCount: 2 },
  })).toBe('Reconnecting… 2 in background')
  expect(terminal(<BriefIdleStatus />, {
    initial: { ...initial, remoteConnectionStatus: 'disconnected' },
  })).toBe('Disconnected')
  expect(terminal(<BriefIdleStatus />)).toBe('')
})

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

test('notification search and keyboard selection change only the chosen setting', async () => {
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
  const files = spyOn(memory, 'getMemoryFiles').mockReturnValue(
    Object.assign(Promise.resolve([]), { status: 'fulfilled', value: [] }),
  )
  async function settingsFor(query: string, nextValue?: string) {
    const tools = createToolUseContext(getDefaultAppState(), { isNonInteractiveSession: false })
    await using panel = await interactivePanel(
      <Config
        context={{
          ...tools,
          options: { ...tools.options, theme: 'dark', ideInstallationStatus: null },
          setMessages: mock(),
          onChangeAPIKey: mock(),
        }}
        setTabsHidden={mock()}
        onClose={mock()}
      />,
    )
    await panel.press('', 'Type to filter')
    const filtered = await panel.press(query, query)
    if (!nextValue) return filtered.replace(/\s+/g, ' ')
    await panel.press('\r', figures.pointer)
    const updated = await panel.press('\x1b[C', nextValue)
    return updated.replace(/\s+/g, ' ')
  }
  try {
    if (feature('KAIROS') || feature('KAIROS_PUSH_NOTIFICATION')) {
      expect(await settingsFor(pushQuery)).toContain('Push when the assistant decides false')
      expect(await settingsFor(pushQuery, 'true')).toContain('Push when the assistant decides true')
      expect(saved).toEqual({ ...initial, agentPushNotifEnabled: true })
      expect(await settingsFor('push when idle', 'true')).toContain('Push when idle true')
      expect(await settingsFor('push when input needed', 'false')).toContain('Push when input needed false')
      expect(saved).toEqual({
        ...initial, agentPushNotifEnabled: true, taskCompleteNotifEnabled: true, inputNeededNotifEnabled: false,
      })
      expect(write).toHaveBeenCalledTimes(3)
    } else {
      expect(await settingsFor(pushQuery)).toContain('No settings match "assistant decides"')
      expect(await settingsFor('notifications', 'Auto')).toContain('Notifications Auto')
      expect(saved).toEqual({ ...initial, preferredNotifChannel: 'auto' })
      expect(write).toHaveBeenCalledTimes(1)
    }
  } finally {
    files.mockRestore()
    write.mockRestore()
    read.mockRestore()
  }
})
