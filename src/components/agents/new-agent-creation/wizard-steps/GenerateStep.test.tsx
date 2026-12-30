import { APIUserAbortError } from '@anthropic-ai/sdk'
import { expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { createRoot, type Root } from '../../../../ink/root.js'
import { DEFAULT_BINDINGS } from '../../../../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../../../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../../../keybindings/parser.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../../../../state/AppState.js'
import { createStore } from '../../../../state/store.js'
import * as editor from '../../../../utils/promptEditor.js'
import * as generation from '../../generateAgent.js'
import { CreateAgentWizard } from '../CreateAgentWizard.js'
import * as methodStep from './MethodStep.js'
import * as toolsStep from './ToolsStep.js'

const generated = {
  identifier: 'review-notes',
  whenToUse: 'After writing release notes',
  systemPrompt: 'Check the notes against the changes.',
}

async function openGenerateStep() {
  const store = createStore<AppState>({ ...getDefaultAppState(), mainLoopModelForSession: 'fixture-model' })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} })
  const stdout = Object.assign(new PassThrough(), { columns: 130, rows: 48, isTTY: false })
  let frame = ''
  stdout.setEncoding('utf8')
  stdout.on('data', (chunk: string) => {
    const text = Bun.stripANSI(chunk).trim()
    if (text) frame = text
  })
  async function press(key: string, expected: string) {
    if (key) stdin.write(key)
    const deadline = Date.now() + 1500
    while (!frame.includes(expected) && Date.now() < deadline) await Bun.sleep(10)
    expect(frame).toContain(expected)
    await setImmediate()
    return frame
  }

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
    app = await createRoot({ stdin, stdout, stderr: stdout, patchConsole: false, exitOnCtrlC: false })
    app.render(
      <AppStoreContext.Provider value={store}>
        <KeybindingProvider
          bindings={parseBindings(DEFAULT_BINDINGS)}
          pendingChordRef={{ current: null }}
          pendingChord={null}
          setPendingChord={mock()}
          activeContexts={new Set()}
          registerActiveContext={mock()}
          unregisterActiveContext={mock()}
          handlerRegistryRef={{ current: new Map() }}
        >
          <CreateAgentWizard tools={[]} existingAgents={[]} onComplete={mock()} onCancel={mock()} />
        </KeybindingProvider>
      </AppStoreContext.Provider>,
    )
    await press('', 'Choose location')
    await press('1', 'Creation method')
    await press('1', 'Describe what this agent should do')
    return { press, [Symbol.asyncDispose]: unmount }
  } catch (error) {
    await unmount()
    throw error
  }
}

test('generation passes the edited draft to tool selection and restores it when navigating back', async () => {
  using generate = spyOn(generation, 'generateAgent').mockResolvedValue(generated)
  using edit = spyOn(editor, 'editPromptInEditor').mockReturnValue({ content: '  Review note' })
  using tools = spyOn(toolsStep, 'ToolsStep')
  using method = spyOn(methodStep, 'MethodStep')
  await using wizard = await openGenerateStep()
  await wizard.press('\r', 'Please describe what the agent should do')
  expect(generate).not.toHaveBeenCalled()
  await wizard.press('Draft notes', 'Draft notes')
  await wizard.press('\x07', 'Review note')
  expect(edit).toHaveBeenCalledWith('Draft notes')
  await wizard.press('s  ', 'Review notes')
  await wizard.press('\r', 'Select tools')

  expect(generate.mock.calls).toEqual([['Review notes', 'fixture-model', [], expect.any(AbortSignal)]])
  expect(tools.mock.calls.at(-1)?.[0]).toMatchObject({
    currentStepIndex: 6,
    wizardData: {
      location: 'projectSettings',
      generationPrompt: 'Review notes',
      agentType: generated.identifier,
      whenToUse: generated.whenToUse,
      systemPrompt: generated.systemPrompt,
      generatedAgent: generated,
      isGenerating: false,
      wasGenerated: true,
    },
  })
  await wizard.press('\x1b', 'Review notes')
  await wizard.press('\x1b', 'Creation method')
  expect(method.mock.calls.at(-1)?.[0].wizardData).toMatchObject({
    location: 'projectSettings',
    generationPrompt: '',
    agentType: '',
    whenToUse: '',
    systemPrompt: '',
    generatedAgent: undefined,
    wasGenerated: false,
  })
})

test('Escape aborts the in-flight request and keeps the prompt available for retry', async () => {
  using generate = spyOn(generation, 'generateAgent').mockResolvedValue(generated)
    .mockImplementationOnce((_prompt, _model, _existing, signal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new APIUserAbortError()), { once: true })
    }))
  await using wizard = await openGenerateStep()
  await wizard.press('Check changes', 'Check changes')
  await wizard.press('\r', 'Generating agent from description')
  const signal = generate.mock.calls[0][3]
  expect(signal.aborted).toBe(false)
  const cancelled = await wizard.press('\x1b', 'Generation cancelled')
  expect(signal.aborted).toBe(true)
  expect(cancelled).toContain('Check changes')
  await wizard.press('\r', 'Select tools')
  expect(generate.mock.calls.map(([prompt]) => prompt)).toEqual(['Check changes', 'Check changes'])
  expect(generate.mock.calls[1][3].aborted).toBe(false)
})

test('a generation failure shows the error without losing the editable description', async () => {
  using generate = spyOn(generation, 'generateAgent').mockRejectedValue(new Error('Invalid agent description'))
  await using wizard = await openGenerateStep()
  await wizard.press('Review', 'Review')
  const failed = await wizard.press('\r', 'Invalid agent description')
  expect(failed).toContain('Review')
  await wizard.press(' notes', 'Review notes')
  expect(generate).toHaveBeenCalledTimes(1)
})
