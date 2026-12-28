import { expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import stripAnsi from 'strip-ansi'
import * as activity from '../bootstrap/state.js'
import * as costCommand from '../commands/cost/cost.js'
import showCost from '../commands/cost/index.js'
import * as survey from '../components/FeedbackSurvey/useMemorySurvey.js'
import * as layout from '../components/FullscreenLayout.js'
import * as status from '../components/PromptInput/Notifications.js'
import * as footer from '../components/PromptInput/PromptInputFooterLeftSide.js'
import * as input from '../components/TextInput.js'
import * as cost from '../costHook.js'
import { MailboxProvider } from '../context/mailbox.js'
import * as notifications from '../context/notifications.js'
import { VoiceProvider } from '../context/voice.js'
import * as history from '../history.js'
import * as files from '../hooks/fileSuggestions.js'
import * as ideStatus from '../hooks/notifs/useIDEStatusIndicator.js'
import * as startup from '../hooks/notifs/useStartupNotification.js'
import * as api from '../hooks/useApiKeyVerification.js'
import * as ide from '../hooks/useIDEIntegration.js'
import * as inbox from '../hooks/useInboxPoller.js'
import * as logging from '../hooks/useLogMessages.js'
import * as plugins from '../hooks/useManagePlugins.js'
import * as skills from '../hooks/useSkillsChange.js'
import * as tasks from '../hooks/useTasksV2.js'
import StdinContext from '../ink/components/StdinContext.js'
import { EventEmitter } from '../ink/events/emitter.js'
import { renderSync } from '../ink/root.js'
import { osc } from '../ink/termio/osc.js'
import { TerminalWriteProvider } from '../ink/useTerminalNotification.js'
import * as keyboard from '../keybindings/KeybindingProviderSetup.js'
import * as onboarding from '../projectOnboardingState.js'
import * as model from '../query.js'
import { diagnosticTracker } from '../services/diagnosticTracking.js'
import * as mcp from '../services/mcp/MCPConnectionManager.js'
import * as notifier from '../services/notifier.js'
import * as sleep from '../services/preventSleep.js'
import * as tips from '../services/tips/tipScheduler.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as tools from '../tools.js'
import * as auth from '../utils/auth.js'
import * as housekeeping from '../utils/backgroundHousekeeping.js'
import * as memory from '../utils/claudemd.js'
import * as config from '../utils/config.js'
import * as gates from '../utils/permissions/bypassPermissionsKillswitch.js'
import * as checks from '../utils/plugins/performStartupChecks.js'
import * as sessions from '../utils/sessionStorage.js'
import { withTimeout } from '../utils/sleep.js'
import * as detection from '../utils/swarm/backends/detection.js'
import { REPL } from './REPL.js'

type Action = 'suspend' | 'dismiss survey' | 'wait after /cost' | 'type after /cost'

async function openSession(action: Action, name?: string) {
  const events = new EventEmitter()
  const raw = mock<(chunk: string) => void>()
  const idleCheck = Promise.withResolvers<void>()
  const selected = Promise.withResolvers<void>()
  const answer = mock((_choice: string) => selected.resolve())
  const wrote: string[] = []
  const field = spyOn(input, 'default')
  const costCall = spyOn(costCommand, 'call')
  const alerts: notifier.NotificationOptions[] = []
  const send = spyOn(notifier, 'sendNotification').mockImplementation(async alert => {
    alerts.push(alert)
  })
  const query = spyOn(model, 'query').mockImplementation(() => { throw new Error('Unexpected model query') })
  const settings = { ...config.DEFAULT_GLOBAL_CONFIG, messageIdleNotifThresholdMs: 200 }
  const clock = spyOn(Date, 'now')
  let lastInteraction = 0
  const spies = [
    field, costCall, send, query, clock,
    spyOn(auth, 'hasAnthropicApiKeyAuth').mockReturnValue(false),
    spyOn(auth, 'isClaudeAISubscriber').mockReturnValue(false),
    spyOn(config, 'getGlobalConfig').mockReturnValue(settings),
    spyOn(activity, 'getLastInteractionTime').mockImplementation(() => {
      idleCheck.resolve()
      return lastInteraction
    }),
    spyOn(activity, 'updateLastInteractionTime').mockImplementation(immediate => {
      if (immediate) lastInteraction = Date.now()
    }),
    spyOn(sleep, 'startPreventSleep').mockImplementation(() => {}),
    spyOn(sleep, 'stopPreventSleep').mockImplementation(() => {}),
    spyOn(tips, 'getTipToShowOnSpinner').mockResolvedValue(undefined),
    spyOn(onboarding, 'maybeMarkProjectOnboardingComplete').mockImplementation(() => {}),
    spyOn(housekeeping, 'startBackgroundHousekeeping').mockImplementation(() => {}),
    spyOn(history, 'addToHistory').mockImplementation(() => {}),
    spyOn(sessions, 'getCurrentSessionTitle').mockReturnValue(name),
    spyOn(api, 'useApiKeyVerification').mockReturnValue({ status: 'valid', error: null, reverify: async () => {} }),
    spyOn(ide, 'useIDEIntegration').mockImplementation(() => {}),
    spyOn(ideStatus, 'useIDEStatusIndicator').mockImplementation(() => {}),
    spyOn(checks, 'performStartupChecks').mockResolvedValue(undefined),
    spyOn(plugins, 'useManagePlugins').mockImplementation(() => {}),
    spyOn(skills, 'useSkillsChange').mockImplementation(() => {}),
    spyOn(startup, 'useStartupNotification').mockImplementation(() => {}),
    spyOn(inbox, 'useInboxPoller').mockImplementation(() => {}),
    spyOn(gates, 'useKickOffCheckAndDisableBypassPermissionsIfNeeded').mockImplementation(() => {}),
    spyOn(gates, 'useKickOffCheckAndDisableAutoModeIfNeeded').mockImplementation(() => {}),
    spyOn(tools, 'getTools').mockReturnValue([]),
    spyOn(tasks, 'useTasksV2WithCollapseEffect').mockReturnValue(undefined),
    spyOn(memory, 'getMemoryFiles').mockResolvedValue([]),
    spyOn(diagnosticTracker, 'shutdown').mockResolvedValue(undefined),
    spyOn(logging, 'useLogMessages').mockImplementation(() => {}),
    spyOn(cost, 'useCostSummary').mockImplementation(() => {}),
    spyOn(notifications, 'useNotifications').mockReturnValue({ addNotification: mock(), removeNotification: mock() }),
    // Keep the actual prompt and survey mounted, without rendering the transcript or starting servers.
    spyOn(mcp, 'MCPConnectionManager').mockImplementation(({ children }) => children),
    spyOn(layout, 'FullscreenLayout').mockImplementation(({ bottom }) => bottom),
    spyOn(footer, 'PromptInputFooterLeftSide').mockReturnValue(null),
    spyOn(status, 'Notifications').mockReturnValue(null),
    spyOn(files, 'startBackgroundCacheRefresh').mockImplementation(() => {}),
    spyOn(detection, 'isInsideTmux').mockResolvedValue(false),
    spyOn(survey, 'useMemorySurvey').mockReturnValue({
      state: action === 'dismiss survey' ? 'open' : 'closed',
      lastResponse: null, handleSelect: answer, handleTranscriptSelect: mock(),
    }),
    spyOn(keyboard, 'KeybindingSetup').mockImplementation(({ children }) => <>{children}</>),
  ]

  const stdin = new PassThrough()
  const stdout = Object.assign(new PassThrough(), { columns: 112, rows: 40 })
  const stderr = new PassThrough()
  let title: string | string[]
  let text = ''
  stdout.on('data', chunk => { text += chunk })
  const store = createStore(getDefaultAppState())
  const originalTitle = process.title
  let app: ReturnType<typeof renderSync> | undefined
  function Session() {
    const context = React.useContext(StdinContext)
    return (
      <StdinContext.Provider value={{ ...context, setRawMode() {}, internal_eventEmitter: events }}>
        <REPL commands={[showCost]} debug={false} initialTools={[]} thinkingConfig={{ type: 'disabled' }} />
      </StdinContext.Provider>
    )
  }
  try {
    app = renderSync(
      <TerminalWriteProvider value={raw}>
        <AppStoreContext.Provider value={store}>
          <MailboxProvider><VoiceProvider><Session /></VoiceProvider></MailboxProvider>
        </AppStoreContext.Provider>
      </TerminalWriteProvider>,
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false, patchConsole: false,
      },
    )
    await setImmediate()
    title = process.platform === 'win32' ? process.title : raw.mock.calls.map(([value]) => value)
    const prompt = () => field.mock.calls.at(-1)![0]
    expect(send).not.toHaveBeenCalled()
    if (action === 'dismiss survey') {
      prompt().onChange('0')
      await withTimeout(selected.promise, 1_500, 'Survey dismissal timed out')
      await setImmediate()
      expect(answer.mock.calls).toEqual([['dismissed']])
      expect(prompt().value).toBe('')
    } else if (action === 'suspend') {
      const output = spyOn(process.stdout, 'write').mockImplementation(chunk => {
        wrote.push(String(chunk))
        return true
      })
      try {
        events.emit('suspend')
      } finally {
        output.mockRestore()
      }
    } else {
      // A local command can finish before Ink commits the cleared prompt.
      // Keep distinct timestamps even when both happen in one millisecond.
      let now = Date.now()
      clock.mockImplementation(() => ++now)
      prompt().onChange('/cost')
      await setImmediate()
      await withTimeout(Promise.resolve(prompt().onSubmit!('/cost')), 1_500, 'Local command timed out')
      await setImmediate()
      expect(costCall).toHaveBeenCalledTimes(1)
      expect(send).not.toHaveBeenCalled()
      // Leave the real idle timer armed while advancing past the response timestamp.
      clock.mockReturnValue(Date.now() + settings.messageIdleNotifThresholdMs)
      if (action === 'type after /cost') prompt().onChange('new question')
      await withTimeout(idleCheck.promise, 1_500, 'Idle check did not run')
      await setImmediate()
    }
    expect(query).not.toHaveBeenCalled()
  } finally {
    app?.unmount()
    app?.cleanup()
    if (process.platform === 'win32') process.title = originalTitle
    await setImmediate()
    for (const spy of spies.reverse()) spy.mockRestore()
    stdin.destroy()
    stdout.destroy()
    stderr.destroy()
  }
  return { title, wrote, events, alerts, text: stripAnsi(text).replace(/\s+/g, ' ').trim() }
}

test('a new session shows its title and accepts 0 to dismiss an open memory survey', async () => {
  const session = await openSession('dismiss survey')
  const title = '✳ EchoFlow AgentMates'
  expect(session.title).toEqual(process.platform === 'win32' ? title : [osc(0, title)])
  expect(session.text).toContain(
    'How well did EchoFlow AgentMates use its memory? (optional) 1: Bad 2: Fine 3: Good 0: Dismiss',
  )
})

test('a named session prints the resume shortcuts once and detaches on exit', async () => {
  const session = await openSession('suspend', 'Review notes')
  const title = '✳ Review notes'
  expect(session.title).toEqual(process.platform === 'win32' ? title : [osc(0, title)])
  expect(session.text).not.toContain('use its memory?')
  expect(session.wrote).toHaveLength(1)
  expect(session.wrote[0]!).toEndWith(
    ' has been suspended. Run `fg` to resume.\nNote: ctrl + z now suspends the session, ctrl + _ undoes input.\n',
  )
  expect(session.events.listenerCount('suspend')).toBe(0)
  expect(session.events.listenerCount('resume')).toBe(0)
})

test('after /cost an idle terminal sends one reminder', async () => {
  const session = await openSession('wait after /cost', 'Review notes')
  expect(session.alerts).toEqual([{
    message: 'EchoFlow AgentMates is waiting for your input',
    notificationType: 'idle_prompt',
  }])
})

test('typing after /cost leaves the new draft intact and suppresses the reminder', async () => {
  const session = await openSession('type after /cost', 'Review notes')
  expect(session.text).toContain('❯ new question')
  expect(session.alerts).toEqual([])
})

test('suspension identifies EchoFlow AgentMates exactly once', async () => {
  const session = await openSession('suspend')
  expect(session.wrote).toEqual([
    '\nEchoFlow AgentMates has been suspended. Run `fg` to resume.\n' +
    'Note: ctrl + z now suspends the session, ctrl + _ undoes input.\n',
  ])
})
