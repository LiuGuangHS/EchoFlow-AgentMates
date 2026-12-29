import '../../preload.ts'
import { expect, mock, spyOn, test } from 'bun:test'
import React from 'react'
import { useStdin } from '../ink.js'
import { TerminalSizeContext } from '../ink/components/TerminalSizeContext.js'
import { InputEvent } from '../ink/events/input-event.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../ink/parse-keypress.js'
import { renderToScreen, scanPositions } from '../ink/render-to-screen.js'
import * as analytics from '../services/analytics/index.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as config from '../utils/config.js'
import * as history from '../utils/fileHistory.js'
import { createUserMessage } from '../utils/messages.js'
import * as settings from '../utils/settings/settings.js'
import { MessageSelector } from './MessageSelector.js'

function PressNumber({ digit }: { digit: string }) {
  const { internal_eventEmitter: events } = useStdin()
  React.useEffect(() => {
    const [[key]] = parseMultipleKeypresses(INITIAL_STATE, digit)
    if (key?.kind === 'key') events.emit('input', new InputEvent(key))
  }, [events, digit])
  return null
}

function rewind(digit?: string) {
  using events = spyOn(analytics, 'logEvent').mockImplementation(() => {})
  using files = spyOn(history, 'fileHistoryEnabled').mockReturnValue(false)
  using preferences = spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  using initial = spyOn(settings, 'getInitialSettings').mockReturnValue({})
  const prompt = createUserMessage({ content: 'Review the changes' })
  const summarize = mock<React.ComponentProps<typeof MessageSelector>['onSummarize']>().mockResolvedValue(undefined)
  const close = mock<() => void>()
  const { screen } = renderToScreen(
    <TerminalSizeContext.Provider value={{ columns: 110, rows: 32 }}>
      <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
        <MessageSelector messages={[prompt]} preselectedMessage={prompt} onClose={close}
          onPreRestore={mock()} onRestoreCode={mock()} onRestoreMessage={mock()} onSummarize={summarize} />
        {digit && <PressNumber digit={digit} />}
      </AppStoreContext.Provider>
    </TerminalSizeContext.Provider>,
    110,
  )
  return { screen, prompt, summarize, close }
}

test('rewind offers conversation restore, forward summary and cancel for a preselected prompt', () => {
  const { screen } = rewind()
  for (const label of ['Review the changes', 'Restore conversation', 'Summarize from here', 'Never mind']) {
    expect(scanPositions(screen, label)).toHaveLength(1)
  }
  expect(scanPositions(screen, 'Summarize up to here')).toHaveLength(0)
  expect(scanPositions(screen, 'Restore code')).toHaveLength(0)
})

test('rewind shortcut 2 summarizes from the prompt without extra context and 3 cancels', () => {
  const summary = rewind('2')
  expect(summary.summarize).toHaveBeenCalledWith(summary.prompt, undefined, 'from')
  const cancel = rewind('3')
  expect(cancel.summarize).not.toHaveBeenCalled()
  expect(cancel.close).toHaveBeenCalledTimes(1)
})
