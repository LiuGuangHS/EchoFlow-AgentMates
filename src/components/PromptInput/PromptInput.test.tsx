import { expect, mock, spyOn, test } from 'bun:test'
import React from 'react'
import { ultrareview } from '../../commands/review.js'
import * as notices from '../../context/notifications.js'
import { VoiceProvider } from '../../context/voice.js'
import * as files from '../../hooks/fileSuggestions.js'
import * as todos from '../../hooks/useTasksV2.js'
import { useStdin } from '../../ink.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { InputEvent } from '../../ink/events/input-event.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../../ink/parse-keypress.js'
import { renderToScreen } from '../../ink/render-to-screen.js'
import { cellAtIndex } from '../../ink/screen.js'
import { TerminalWriteProvider } from '../../ink/useTerminalNotification.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../keybindings/parser.js'
import * as experiments from '../../services/analytics/growthbook.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import { createTaskStateBase } from '../../Task.js'
import type { LocalAgentTaskState } from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import * as teams from '../../utils/agentSwarmsEnabled.js'
import * as config from '../../utils/config.js'
import * as detection from '../../utils/swarm/backends/detection.js'
import * as mailbox from '../../utils/teammateMailbox.js'
import * as status from './Notifications.js'
import PromptInput from './PromptInput.js'

function PressKey({ sequence }: { sequence: string }) {
  const { internal_eventEmitter: events } = useStdin()
  React.useEffect(() => {
    const [[key]] = parseMultipleKeypresses(INITIAL_STATE, sequence)
    if (key?.kind === 'key') events.emit('input', new InputEvent(key))
  }, [events, sequence])
  return null
}

function prompt(input: string, options: {
  agent?: string
  columns?: number
  reviewEnabled?: boolean
  press?: string
  state?: Partial<AppState>
} = {}) {
  const { agent, columns = 52, reviewEnabled = false, press } = options
  const initial = getDefaultAppState()
  const store = createStore<AppState>({ ...initial, agent, ...options.state })
  const onSubmit = mock(async (_input: string) => {})
  const onInputChange = mock<(value: string) => void>()
  const setShowBashesDialog = mock<(show: boolean | string) => void>()
  const addNotification = mock<(n: notices.Notification) => void>()
  const spies = [
    spyOn(config, 'getGlobalConfig').mockReturnValue({
      ...config.DEFAULT_GLOBAL_CONFIG,
      hasSeenTasksHint: true,
      prStatusFooterEnabled: false,
    }),
    spyOn(todos, 'useTasksV2').mockReturnValue(undefined),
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
              <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
                pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={mock()}
                activeContexts={new Set()} registerActiveContext={mock()} unregisterActiveContext={mock()}
                handlerRegistryRef={{ current: new Map() }}>
                <PromptInput
                  debug={false} verbose={false} isLoading={false} ideSelection={undefined}
                  toolPermissionContext={initial.toolPermissionContext} setToolPermissionContext={mock()}
                  apiKeyStatus="valid" commands={commands} agents={[]} messages={[]} mcpClients={[]}
                  onAutoUpdaterResult={mock()} autoUpdaterResult={null}
                  input={input} onInputChange={onInputChange} onSubmit={onSubmit} submitCount={0}
                  mode="prompt" onModeChange={mock()} vimMode="INSERT" setVimMode={mock()}
                  stashedPrompt={undefined} setStashedPrompt={mock()} onShowMessageSelector={mock()}
                  pastedContents={{}} setPastedContents={mock()} showBashesDialog={false}
                  setShowBashesDialog={setShowBashesDialog}
                  onExit={mock()} getToolUseContext={mock()} isSearchingHistory={false}
                  setIsSearchingHistory={mock()} helpOpen={false} setHelpOpen={mock()}
                />
                {press && <PressKey sequence={press} />}
              </KeybindingProvider>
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
    return { lines, review, onSubmit, onInputChange, addNotification, setShowBashesDialog, store }
  } finally {
    for (const spy of spies.reverse()) spy.mockRestore()
  }
}

test.each([24, 52])('an agent prompt frames and submits the draft at %i columns', columns => {
  const view = prompt('Review notes', { agent: '审阅者', columns, press: '\r' })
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

const teamContext: AppState['teamContext'] = {
  teamName: 'review',
  teamFilePath: '/fixture/review/config.json',
  leadAgentId: 'team-lead@review',
  teammates: {
    'reader@review': {
      name: 'reader', tmuxSessionName: 'review', tmuxPaneId: 'in-process',
      cwd: '/fixture', spawnedAt: 1,
    },
  },
}

test.each(['success', 'failure'])('Enter waits for mailbox delivery before clearing a direct message (%s)', async outcome => {
  using enabled = spyOn(teams, 'isAgentSwarmsEnabled').mockReturnValue(true)
  const delivery = Promise.withResolvers<boolean>()
  using write = spyOn(mailbox, 'writeToMailbox').mockReturnValue(delivery.promise)
  const view = prompt('@reader check this', { state: { teamContext }, press: '\r' })
  expect(write).toHaveBeenCalledWith('reader', expect.objectContaining({
    from: 'user', text: 'check this',
  }), 'review')
  expect(view.onInputChange).not.toHaveBeenCalled()
  delivery.resolve(outcome === 'success')
  await Bun.sleep(0)
  expect(write).toHaveBeenCalledTimes(1)
  expect(view.onSubmit).not.toHaveBeenCalled()
  if (outcome === 'success') {
    expect(view.onInputChange).toHaveBeenCalledWith('')
    expect(view.addNotification).toHaveBeenCalledWith(expect.objectContaining({
      key: 'direct-message-sent', text: 'Sent to @reader',
    }))
  } else {
    expect(view.onInputChange).not.toHaveBeenCalled()
    expect(view.addNotification).toHaveBeenCalledWith(expect.objectContaining({
      key: 'direct-message-failed', text: 'Could not deliver to @reader — try again',
    }))
  }
})

test('Enter submits ordinary mentions when the team or recipient is missing', async () => {
  using enabled = spyOn(teams, 'isAgentSwarmsEnabled').mockReturnValue(true)
  using write = spyOn(mailbox, 'writeToMailbox').mockResolvedValue(false)
  for (const state of [{}, { teamContext }]) {
    const view = prompt('@utils explain this', { state, press: '\r' })
    await Bun.sleep(0)
    expect(view.onSubmit.mock.calls.map(([input]) => input)).toEqual(['@utils explain this'])
  }
  expect(write).not.toHaveBeenCalled()
})

test('a stale tmux selection leaves Enter available to submit the draft', () => {
  const view = prompt('Keep typing', {
    press: '\r',
    state: {
      footerSelection: 'tmux',
      tungstenActiveSession: { sessionName: 'old', socketName: 'fixture', target: 'old:1.0' },
    },
  })
  expect(view.store.getState().footerSelection).toBeNull()
  expect(view.onSubmit.mock.calls.map(([input]) => input)).toEqual(['Keep typing'])
})

test('the task footer includes background agents and routes arrow keys to the task dialog or input', () => {
  const worker: LocalAgentTaskState = {
    ...createTaskStateBase('worker', 'local_agent', 'Check notes'),
    type: 'local_agent', status: 'running', agentId: 'worker', agentType: 'reviewer',
    prompt: 'Check notes', retrieved: false, lastReportedToolCount: 0,
    lastReportedTokenCount: 0, isBackgrounded: true, pendingMessages: [],
    retain: false, diskLoaded: false,
  }
  const tasks = { worker }
  const idle = prompt('', { columns: 100, state: { tasks } })
  expect(idle.lines.join('\n')).toContain('1 local agent')
  expect(idle.lines.join('\n')).toContain('↓ to manage')
  const selected = prompt('', { state: { tasks }, press: '\x1b[B' })
  expect(selected.store.getState().footerSelection).toBe('tasks')
  expect(selected.store.getState().coordinatorTaskIndex).toBe(-1)

  const state: Partial<AppState> = { tasks, footerSelection: 'tasks' }
  const down = prompt('', { state, press: '\x1b[B' })
  expect(down.setShowBashesDialog).toHaveBeenCalledWith(true)
  expect(down.store.getState().footerSelection).toBeNull()
  const up = prompt('', { state, press: '\x1b[A' })
  expect(up.setShowBashesDialog).not.toHaveBeenCalled()
  expect(up.store.getState().footerSelection).toBeNull()

  const connected = { ...state, replBridgeConnected: true, replBridgeExplicit: true }
  const right = prompt('', { state: connected, press: '\x1b[C' })
  expect(right.store.getState().footerSelection).toBe('bridge')
  const left = prompt('', { state: { ...connected, footerSelection: 'bridge' }, press: '\x1b[D' })
  expect(left.store.getState().footerSelection).toBe('tasks')
})
