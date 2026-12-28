import { expect, mock, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { call } from '../commands/doctor/doctor.js'
import * as settings from '../hooks/notifs/useSettingsErrors.js'
import { useStdin } from '../ink.js'
import { TerminalSizeContext } from '../ink/components/TerminalSizeContext.js'
import { InputEvent } from '../ink/events/input-event.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../ink/parse-keypress.js'
import { renderToScreen, scanPositions } from '../ink/render-to-screen.js'
import { DEFAULT_BINDINGS } from '../keybindings/defaultBindings.js'
import { KeybindingSetup } from '../keybindings/KeybindingProviderSetup.js'
import * as bindings from '../keybindings/loadUserBindings.js'
import { parseBindings } from '../keybindings/parser.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as updater from '../utils/autoUpdater.js'
import * as warnings from '../utils/doctorContextWarnings.js'
import * as diagnostics from '../utils/doctorDiagnostic.js'
import * as file from '../utils/file.js'
import * as locks from '../utils/nativeInstaller/pidLock.js'

function keyEvent(input: string) {
  const [keys, state] = parseMultipleKeypresses(INITIAL_STATE, input)
  // A lone escape stays buffered until the terminal flushes it.
  const key = keys[0] ?? parseMultipleKeypresses(state, null)[0][0]
  if (key?.kind !== 'key') throw new Error('Expected a terminal key')
  return new InputEvent(key)
}

test.each([
  { name: 'Enter', input: '\r' },
  { name: 'Escape', input: '\x1b' },
])('/doctor can be dismissed with $name while checks run', async ({ input }) => {
  const onDone = mock()
  const screenNode = await call(onDone, {} as Parameters<typeof call>[1], '')
  const other = keyEvent('x')
  const dismiss = keyEvent(input)
  function PressKeys() {
    const { internal_eventEmitter: events } = useStdin()
    React.useEffect(() => {
      events.emit('input', other)
      events.emit('input', dismiss)
    }, [events])
    return null
  }

  const spies = [
    spyOn(bindings, 'loadKeybindingsSyncWithWarnings').mockReturnValue({
      bindings: parseBindings(DEFAULT_BINDINGS), warnings: [],
    }),
    spyOn(bindings, 'initializeKeybindingWatcher').mockResolvedValue(undefined),
    spyOn(settings, 'useSettingsErrors').mockReturnValue([]),
    spyOn(file, 'pathExists').mockResolvedValue(false),
    spyOn(locks, 'isPidBasedLockingEnabled').mockReturnValue(false),
    spyOn(warnings, 'checkContextWarnings').mockResolvedValue({
      claudeMdWarning: null, agentWarning: null, mcpWarning: null, unreachableRulesWarning: null,
    }),
    spyOn(updater, 'getNpmDistTags').mockResolvedValue({ stable: null, latest: null }),
    spyOn(updater, 'getGcsDistTags').mockResolvedValue({ stable: null, latest: null }),
    spyOn(diagnostics, 'getDoctorDiagnostic').mockResolvedValue({
      installationType: 'development', version: '1.0.0', installationPath: 'fixture', invokedBinary: 'fixture',
      configInstallMethod: 'not set', autoUpdates: 'disabled', hasUpdatePermissions: false,
      multipleInstallations: [], warnings: [], ripgrepStatus: { working: true, mode: 'builtin', systemPath: null },
    }),
  ]
  try {
    const { screen } = renderToScreen(
      <TerminalSizeContext.Provider value={{ columns: 90, rows: 24 }}>
        <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
          <KeybindingSetup>
            {screenNode}
            <PressKeys />
          </KeybindingSetup>
        </AppStoreContext.Provider>
      </TerminalSizeContext.Provider>,
      90,
    )
    expect(scanPositions(screen, 'Checking installation status…')).toHaveLength(1)
    expect(other.didStopImmediatePropagation()).toBe(false)
    expect(dismiss.didStopImmediatePropagation()).toBe(true)
    expect(onDone.mock.calls).toEqual([['EchoFlow AgentMates diagnostics dismissed', { display: 'system' }]])
  } finally {
    await setImmediate()
    for (const spy of spies.reverse()) spy.mockRestore()
  }
})
