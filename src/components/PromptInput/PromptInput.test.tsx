import { expect, mock, spyOn, test } from 'bun:test'
import React from 'react'
import { ultrareview } from '../../commands/review.js'
import * as notices from '../../context/notifications.js'
import { VoiceProvider } from '../../context/voice.js'
import * as files from '../../hooks/fileSuggestions.js'
import { useStdin } from '../../ink.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { InputEvent } from '../../ink/events/input-event.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../../ink/parse-keypress.js'
import { renderToScreen } from '../../ink/render-to-screen.js'
import { cellAtIndex } from '../../ink/screen.js'
import { TerminalWriteProvider } from '../../ink/useTerminalNotification.js'
import * as experiments from '../../services/analytics/growthbook.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import * as detection from '../../utils/swarm/backends/detection.js'
import * as status from './Notifications.js'
import PromptInput from './PromptInput.js'
import * as footer from './PromptInputFooterLeftSide.js'

function PressEnter() {
  const { internal_eventEmitter: events } = useStdin()
  React.useEffect(() => {
    const [[enter]] = parseMultipleKeypresses(INITIAL_STATE, '\r')
    if (enter?.kind === 'key') events.emit('input', new InputEvent(enter))
  }, [events])
  return null
}

function prompt(input: string, options: {
  agent?: string
  columns?: number
  reviewEnabled?: boolean
  submit?: boolean
} = {}) {
  const { agent, columns = 52, reviewEnabled = false, submit = false } = options
  const initial = getDefaultAppState()
  const store = createStore({ ...initial, agent })
  const onSubmit = mock(async (_input: string) => {})
  const addNotification = mock<(n: notices.Notification) => void>()
  const spies = [
    spyOn(footer, 'PromptInputFooterLeftSide').mockReturnValue(null),
    spyOn(status, 'Notifications').mockReturnValue(null),
    spyOn(files, 'startBackgroundCacheRefresh').mockImplementation(() => {}),
    spyOn(detection, 'isInsideTmux').mockResolvedValue(false),
    spyOn(notices, 'useNotifications').mockReturnValue({ addNotification, removeNotification: mock() }),
    spyOn(experiments, 'getFeatureValue_CACHED_MAY_BE_STALE').mockImplementation(
      <T,>(name: string, fallback: T) => name === 'tengu_review_bughunter_config'
        ? { enabled: reviewEnabled } as T
        : fallback,
    ),
  ]
  try {
    const commands = ultrareview.isEnabled?.() ? [ultrareview] : []
    const { screen } = renderToScreen(
      <TerminalSizeContext.Provider value={{ columns, rows: 24 }}>
        <TerminalWriteProvider value={() => {}}>
          <AppStoreContext.Provider value={store}>
            <VoiceProvider>
              <PromptInput
                debug={false} verbose={false} isLoading={false} ideSelection={undefined}
                toolPermissionContext={initial.toolPermissionContext} setToolPermissionContext={mock()}
                apiKeyStatus="valid" commands={commands} agents={[]} messages={[]} mcpClients={[]}
                onAutoUpdaterResult={mock()} autoUpdaterResult={null}
                input={input} onInputChange={mock()} onSubmit={onSubmit} submitCount={0}
                mode="prompt" onModeChange={mock()} vimMode="INSERT" setVimMode={mock()}
                stashedPrompt={undefined} setStashedPrompt={mock()} onShowMessageSelector={mock()}
                pastedContents={{}} setPastedContents={mock()} showBashesDialog={false} setShowBashesDialog={mock()}
                onExit={mock()} getToolUseContext={mock()} isSearchingHistory={false}
                setIsSearchingHistory={mock()} helpOpen={false} setHelpOpen={mock()}
              />
              {submit && <PressEnter />}
            </VoiceProvider>
          </AppStoreContext.Provider>
        </TerminalWriteProvider>
      </TerminalSizeContext.Provider>,
      columns,
    )
    const lines = Array.from({ length: screen.height }, (_, row) =>
      Array.from({ length: columns }, (_, x) => cellAtIndex(screen, row * columns + x).char).join(''),
    )
    expect(lines.some(line => line.includes(input))).toBe(true)
    const review = addNotification.mock.calls.map(([n]) => n).filter(n => n.key === 'ultrareview-active')
    return { lines, review, onSubmit }
  } finally {
    for (const spy of spies.reverse()) spy.mockRestore()
  }
}

test.each([24, 52])('an agent prompt frames and submits the draft at %i columns', columns => {
  const view = prompt('Review notes', { agent: '审阅者', columns, submit: true })
  const row = view.lines.findIndex(line => line.includes('Review notes'))
  expect(view.lines[row - 1]).toBe('─'.repeat(columns - 10) + ' 审阅者 ──')
  expect(view.lines[row + 1]).toBe('─'.repeat(columns))
  expect(view.onSubmit.mock.calls.map(([input]) => input)).toEqual(['Review notes'])
})

test('ultrareview only suggests the follow-up command for an active directive', () => {
  const direct = prompt('Please ultrareview the edits', { reviewEnabled: true })
  expect(direct.review).toEqual([{
    key: 'ultrareview-active',
    text: 'Run /ultrareview after the current turn to review these changes in the cloud',
    priority: 'immediate',
    timeoutMs: 5000,
  }])
  expect(direct.onSubmit).not.toHaveBeenCalled()
  expect(prompt('Explain "ultrareview"', { reviewEnabled: true }).review).toEqual([])
  expect(prompt('Run /ultrareview', { reviewEnabled: true }).review).toEqual([])
  expect(prompt('Please ultrareview the edits').review).toEqual([])
})
