import '../../../preload.ts'
import { expect, mock, spyOn, test } from 'bun:test'
import React from 'react'
import * as bootstrap from '../../bootstrap/state.js'
import * as changes from '../../hooks/useSettingsChange.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { renderToScreen } from '../../ink/render-to-screen.js'
import { cellAtIndex } from '../../ink/screen.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import * as settings from '../../utils/settings/settings.js'
import type { SettingsJson } from '../../utils/settings/types.js'
import * as select from '../CustomSelect/select.js'
import { HooksConfigMenu } from './HooksConfigMenu.js'
import * as events from './SelectEventMode.js'
import * as details from './ViewHookMode.js'

const userSettings: SettingsJson = {
  hooks: {
    PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: 'fixture-read' }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'fixture-prompt' }] }],
  },
}

function menu() {
  using registered = spyOn(bootstrap, 'getRegisteredHooks').mockReturnValue(null)
  using merged = spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue({})
  const { screen } = renderToScreen(
    <TerminalSizeContext.Provider value={{ columns: 140, rows: 48 }}>
      <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
        <HooksConfigMenu toolNames={[]} onExit={mock()} />
      </AppStoreContext.Provider>
    </TerminalSizeContext.Provider>,
    140,
  )
  return Array.from({ length: screen.width * screen.height }, (_, i) => cellAtIndex(screen, i).char)
    .join('').replace(/\s+/g, ' ').trim()
}

test('missing settings, registered hooks and tools leave the event menu available', () => {
  using source = spyOn(settings, 'getSettingsForSource').mockReturnValue(null)
  const text = menu()
  expect(text).toContain('0 hooks configured')
  expect(text).toContain('PreToolUse')
  expect(text).not.toContain('Disabled')
})

test('the menu counts configured events with and without a matcher', () => {
  using list = spyOn(events, 'SelectEventMode')
  using source = spyOn(settings, 'getSettingsForSource').mockImplementation(
    key => key === 'userSettings' ? userSettings : null,
  )
  const text = menu()
  expect(text).toContain('2 hooks configured')
  expect(text).toContain('PreToolUse (1)')
  expect(list.mock.calls.at(-1)![0].hooksByEvent).toMatchObject({ PreToolUse: 1, UserPromptSubmit: 1 })
})

test.each(['list', 'detail'])('managed-only policy changes discard cached user hooks in the open %s', mode => {
  let policy: SettingsJson | null = null
  let restrict!: () => void
  using source = spyOn(settings, 'getSettingsForSource').mockImplementation(key => {
    if (key === 'policySettings') return policy
    return key === 'userSettings' ? userSettings : null
  })
  using change = spyOn(changes, 'useSettingsChange').mockImplementation(function usePolicyChange(onChange) {
    restrict = () => {
      policy = { allowManagedHooksOnly: true }
      onChange('policySettings', policy)
    }
    React.useLayoutEffect(() => {
      if (mode === 'list') restrict()
    }, [onChange])
  })
  const Select = select.Select
  using choose = spyOn(select, 'Select').mockImplementation(function Choose(props) {
    React.useLayoutEffect(() => {
      if (policy || mode !== 'detail') return
      const choice = props.options.find(item => item.value === 'UserPromptSubmit' || item.label === '[command] fixture-prompt')
      if (choice) props.onChange?.(choice.value)
    }, [props])
    return <Select {...props} />
  })
  const View = details.ViewHookMode
  using detail = spyOn(details, 'ViewHookMode').mockImplementation(function Open(props) {
    React.useLayoutEffect(() => restrict(), [])
    return <View {...props} />
  })
  const text = menu()
  if (mode === 'detail') expect(detail).toHaveBeenCalled()
  expect(text).toContain('Hooks Restricted by Policy')
  expect(text).toContain('0 hooks configured')
  expect(text).not.toContain('PreToolUse (1)')
  expect(text).not.toContain('fixture-prompt')
})
