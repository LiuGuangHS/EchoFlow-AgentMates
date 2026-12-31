import '../../preload.ts'
import { expect, mock, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { renderTestTerminal } from '../../tests/fixtures/terminal.js'
import StdinContext from '../ink/components/StdinContext.js'
import { InputEvent } from '../ink/events/input-event.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../ink/parse-keypress.js'
import reconciler from '../ink/reconciler.js'
import { DEFAULT_BINDINGS } from '../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../keybindings/KeybindingContext.js'
import { parseBindings } from '../keybindings/parser.js'
import { ThinkingToggle } from './ThinkingToggle.js'

async function openToggle(isMidConversation = true) {
  const onSelect = mock<(enabled: boolean) => void>()
  const onCancel = mock()
  let input!: React.ContextType<typeof StdinContext>['internal_eventEmitter']
  function Toggle() {
    const stdin = React.useContext(StdinContext)
    input = stdin.internal_eventEmitter
    return <StdinContext.Provider value={{ ...stdin, setRawMode: () => {} }}>
      <ThinkingToggle currentValue isMidConversation={isMidConversation} onSelect={onSelect} onCancel={onCancel} />
    </StdinContext.Provider>
  }
  const terminal = renderTestTerminal(
    <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
      pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={mock()}
      activeContexts={new Set()} registerActiveContext={mock()} unregisterActiveContext={mock()}
      handlerRegistryRef={{ current: new Map() }}>
      <Toggle />
    </KeybindingProvider>,
  )
  await setImmediate()
  function press(sequence: string) {
    const [keys, pending] = parseMultipleKeypresses(INITIAL_STATE, sequence)
    const key = keys[0] ?? parseMultipleKeypresses(pending, null)[0][0]
    if (key?.kind !== 'key') throw new Error('Expected a terminal key')
    reconciler.discreteUpdates(
      event => input.emit('input', event), new InputEvent(key), undefined, undefined, undefined,
    )
    reconciler.flushSyncWork()
    reconciler.flushPassiveEffects()
  }
  return { ...terminal, onSelect, onCancel, press }
}

test('disabling thinking mid-conversation waits for confirmation and submits false once', async () => {
  await using view = await openToggle()
  view.press('2')
  expect(view.onSelect).not.toHaveBeenCalled()
  view.press('\r')
  expect(view.onSelect.mock.calls).toEqual([[false]])
  expect(view.onCancel).not.toHaveBeenCalled()
})

test('Escape cancels only the pending change and allows selecting Enabled again', async () => {
  await using view = await openToggle()
  view.press('2')
  view.press('\x1b')
  expect(view.onSelect).not.toHaveBeenCalled()
  expect(view.onCancel).not.toHaveBeenCalled()
  view.press('1')
  expect(view.onSelect.mock.calls).toEqual([[true]])
})

test('a new conversation can disable thinking without confirmation', async () => {
  await using view = await openToggle(false)
  view.press('2')
  expect(view.onSelect.mock.calls).toEqual([[false]])
})
