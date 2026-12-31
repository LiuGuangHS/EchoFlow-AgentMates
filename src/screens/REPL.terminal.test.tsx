import '../../preload.ts'
import { feature } from 'bun:bundle'
import { expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { actOnTerminal } from '../../tests/fixtures/terminal.js'
import { createToolUseContext, permissionTool } from '../../tests/fixtures/toolUseContext.js'
import * as activity from '../bootstrap/state.js'
import * as costCommand from '../commands/cost/cost.js'
import showCost from '../commands/cost/index.js'
import { launchUltraplan } from '../commands/ultraplan.js'
import * as select from '../components/CustomSelect/select.js'
import * as survey from '../components/FeedbackSurvey/useMemorySurvey.js'
import * as layout from '../components/FullscreenLayout.js'
import * as fallback from '../components/permissions/FallbackPermissionRequest.js'
import * as status from '../components/PromptInput/Notifications.js'
import * as footer from '../components/PromptInput/PromptInputFooterLeftSide.js'
import * as input from '../components/TextInput.js'
import * as cost from '../costHook.js'
import { MailboxProvider } from '../context/mailbox.js'
import * as notifications from '../context/notifications.js'
import { VoiceProvider } from '../context/voice.js'
import type { SDKControlCancelRequest, SDKControlRequest } from '../entrypoints/sdk/controlTypes.js'
import * as history from '../history.js'
import * as files from '../hooks/fileSuggestions.js'
import * as ideStatus from '../hooks/notifs/useIDEStatusIndicator.js'
import * as startup from '../hooks/notifs/useStartupNotification.js'
import { handleInteractivePermission } from '../hooks/toolPermission/handlers/interactiveHandler.js'
import { createPermissionContext, createPermissionQueueOps } from '../hooks/toolPermission/PermissionContext.js'
import * as api from '../hooks/useApiKeyVerification.js'
import * as taskNavigation from '../hooks/useBackgroundTaskNavigation.js'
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
import { type RemoteSessionConfig, RemoteSessionManager } from '../remote/RemoteSessionManager.js'
import { diagnosticTracker } from '../services/diagnosticTracking.js'
import * as mcp from '../services/mcp/MCPConnectionManager.js'
import * as notifier from '../services/notifier.js'
import * as sleep from '../services/preventSleep.js'
import * as tips from '../services/tips/tipScheduler.js'
import { type AppStateStore, AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import { getRemoteTaskSessionUrl } from '../tasks/RemoteAgentTask/RemoteAgentTask.js'
import * as tools from '../tools.js'
import { WorkflowTool } from '../tools/WorkflowTool/WorkflowTool.js'
import type { Message } from '../types/message.js'
import * as auth from '../utils/auth.js'
import * as remote from '../utils/background/remote/remoteSession.js'
import * as housekeeping from '../utils/backgroundHousekeeping.js'
import * as memory from '../utils/claudemd.js'
import * as config from '../utils/config.js'
import * as queue from '../utils/messageQueueManager.js'
import { createAssistantMessage } from '../utils/messages.js'
import * as mtls from '../utils/mtls.js'
import * as gates from '../utils/permissions/bypassPermissionsKillswitch.js'
import * as updates from '../utils/permissions/PermissionUpdate.js'
import type { PermissionUpdate } from '../utils/permissions/PermissionUpdateSchema.js'
import * as checks from '../utils/plugins/performStartupChecks.js'
import { SandboxManager } from '../utils/sandbox/sandbox-adapter.js'
import * as sessions from '../utils/sessionStorage.js'
import { withTimeout } from '../utils/sleep.js'
import * as detection from '../utils/swarm/backends/detection.js'
import { getLeaderSetToolPermissionContext, getLeaderToolUseConfirmQueue } from '../utils/swarm/leaderPermissionBridge.js'
import * as permissionSync from '../utils/swarm/permissionSync.js'
import * as output from '../utils/task/diskOutput.js'
import * as teleport from '../utils/teleport.js'
import { approval, privatePlan, sessionId, testUltraplanBuild } from '../utils/ultraplan/__tests__/fixtures.js'
import * as workflowConsent from '../utils/workflows/autoModeConsent.js'
import { REPL } from './REPL.js'

type Submit = (text: string) => Promise<void>
type Action = 'suspend' | 'dismiss survey' | 'wait after /cost' | 'type after /cost'
  | {
      remoteSessionConfig?: RemoteSessionConfig
      waitForTranscript?: string
      run: (submit: Submit, store: AppStateStore, rendered: Promise<void>) => Promise<void>
    }

async function openSession(action: Action, name?: string) {
  const events = new EventEmitter()
  const raw = mock<(chunk: string) => void>()
  const idleCheck = Promise.withResolvers<void>()
  const transcript = Promise.withResolvers<void>()
  const expectedText = typeof action === 'object' ? action.waitForTranscript : undefined
  const selected = Promise.withResolvers<void>()
  const answer = mock((_choice: string) => selected.resolve())
  const wrote: string[] = []
  const field = spyOn(input, 'default')
  let messages: Message[] = []
  const costCall = spyOn(costCommand, 'call')
  const alerts: notifier.NotificationOptions[] = []
  const addNotification = mock<(notification: notifications.Notification) => void>()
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
    spyOn(config, 'saveGlobalConfig').mockImplementation(() => {}),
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
    spyOn(onboarding, 'incrementProjectOnboardingSeenCount').mockImplementation(() => {}),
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
    ...(typeof action === 'object' ? [] : [spyOn(tools, 'getTools').mockReturnValue([])]),
    spyOn(tasks, 'useTasksV2WithCollapseEffect').mockReturnValue(undefined),
    spyOn(memory, 'getMemoryFiles').mockResolvedValue([]),
    spyOn(diagnosticTracker, 'shutdown').mockResolvedValue(undefined),
    spyOn(logging, 'useLogMessages').mockImplementation(current => { messages = current }),
    spyOn(cost, 'useCostSummary').mockImplementation(() => {}),
    spyOn(notifications, 'useNotifications').mockReturnValue({ addNotification, removeNotification: mock() }),
    // Keep the actual prompt and survey mounted, with the transcript on demand.
    spyOn(mcp, 'MCPConnectionManager').mockImplementation(({ children }) => children),
    ...(expectedText ? [] : [
      spyOn(layout, 'FullscreenLayout').mockImplementation(({ bottom, overlay }) => <>{bottom}{overlay}</>),
    ]),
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
  const output = () => stripAnsi(text).replace(/\s+/g, ' ').trim()
  stdout.on('data', chunk => {
    text += chunk
    if (expectedText && output().includes(expectedText)) transcript.resolve()
  })
  const store = createStore(getDefaultAppState())
  const originalTitle = process.title
  let app: ReturnType<typeof renderSync> | undefined
  function Session() {
    const context = React.useContext(StdinContext)
    return (
      <StdinContext.Provider value={{ ...context, setRawMode() {}, internal_eventEmitter: events }}>
        <REPL commands={[showCost]} debug={false} initialTools={[]} thinkingConfig={{ type: 'disabled' }}
          remoteSessionConfig={typeof action === 'object' ? action.remoteSessionConfig : undefined} />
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
        stdin,
        stdout,
        stderr,
        exitOnCtrlC: false, patchConsole: false,
      },
    )
    await setImmediate()
    title = process.platform === 'win32' ? process.title : raw.mock.calls.map(([value]) => value)
    const prompt = () => field.mock.calls.at(-1)![0]
    expect(send).not.toHaveBeenCalled()
    if (typeof action === 'object') {
      await action.run(async value => {
        expect(field, stripAnsi(text)).toHaveBeenCalled()
        prompt().onChange(value)
        await setImmediate()
        await prompt().onSubmit!(value)
        await setImmediate()
      }, store, transcript.promise)
      // The prompt can echo the draft before the remote reply and Ink's next frame.
      if (expectedText) await withTimeout(transcript.promise, 1_500, 'Terminal did not display: ' + expectedText)
    } else if (action === 'dismiss survey') {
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
  return { title, wrote, events, alerts, messages, text: output(), addNotification }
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

function promptActions<T>(props: select.SelectProps<T>) {
  const change = props.onChange
  // Compare renders by the panel's callback, not by the wrapper around it.
  const identity: object | undefined = change
  return {
    identity,
    options: props.options,
    isDisabled: props.isDisabled,
    disableSelection: props.disableSelection,
    onCancel: props.onCancel,
    choice(value: string) {
      const option = props.options.find(item => item.value === value)
      if (!option || option.disabled || props.isDisabled || props.disableSelection || !change) {
        throw new Error('Missing dialog choice: ' + value)
      }
      return () => change(option.value)
    },
    editApproval() {
      const option = props.options.find(item => item.value === 'yes')
      if (!option || !props.onInputModeToggle) throw new Error('Missing approval input toggle')
      props.onInputModeToggle(option.value)
    },
  }
}

// Keep the real permission panel and capture the callbacks offered by its Select.
function watchChoices() {
  const Select = select.Select
  let menu: ReturnType<typeof promptActions> | undefined
  const watch = spyOn(select, 'Select').mockImplementation(function Observe<T>(props: select.SelectProps<T>) {
    React.useLayoutEffect(() => {
      menu = promptActions(props)
      return () => { menu = undefined }
    }, [props])
    return <Select {...props} />
  })
  function choice(value: 'yes' | 'yes-dont-ask-again' | 'no' | 'stop' | 'back') {
    if (!menu) throw new Error('Missing dialog choice: ' + value)
    return menu.choice(value)
  }
  return {
    // A turn of the event loop can finish before Ink commits the next Select.
    async waitForPrompt(previous?: object) {
      const deadline = performance.now() + 1_500
      while (!menu?.identity || menu.identity === previous || menu.isDisabled || menu.disableSelection) {
        if (performance.now() >= deadline) throw new Error('Permission prompt did not become actionable')
        await Bun.sleep(5)
      }
      return menu.identity
    },
    async waitForDismissal() {
      const deadline = performance.now() + 1_500
      while (menu) {
        if (performance.now() >= deadline) throw new Error('Permission prompt stayed open')
        await Bun.sleep(5)
      }
    },
    get visible() { return !!menu },
    get values() { return menu?.options.map(item => item.value) },
    get back() { return choice('back') },
    get stop() { return choice('stop') },
    get approve() { return choice('yes') },
    get remember() { return choice('yes-dont-ask-again') },
    get deny() { return choice('no') },
    async amendApproval(feedback: string) {
      const before = menu?.identity
      menu?.editApproval()
      const editing = await this.waitForPrompt(before)
      const option = menu?.options.find(item => item.value === 'yes')
      if (option?.type !== 'input') throw new Error('Missing approval feedback field')
      option.onChange(feedback)
      await this.waitForPrompt(editing)
    },
    cancel() {
      if (!menu?.onCancel || menu.isDisabled) throw new Error('Missing permission cancellation')
      menu.onCancel()
    },
    [Symbol.dispose]() { watch.mockRestore() },
  }
}

const sandboxHost = 'fixture.invalid'
const sandboxUpdate: PermissionUpdate = {
  type: 'addRules',
  rules: [{ toolName: 'WebFetch', ruleContent: 'domain:' + sandboxHost }],
  behavior: 'allow',
  destination: 'localSettings',
}

function checkSaveWarning(session: Awaited<ReturnType<typeof openSession>>) {
  const warnings = session.addNotification.mock.calls
    .map(([notification]) => notification)
    .filter(notification => notification.key === 'sandbox-permission-save-failed')
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toMatchObject({
    color: 'warning',
    text: expect.stringMatching(/Failed to save.*only.*try again/),
  })
}

test('local sandbox save failure resolves pending connections once and waits for a fresh approval', async () => {
  using enabled = spyOn(SandboxManager, 'isSandboxingEnabled').mockReturnValue(true)
  using initialize = spyOn(SandboxManager, 'initialize').mockResolvedValue(undefined)
  using refresh = spyOn(SandboxManager, 'refreshConfig').mockImplementation(() => {})
  using save = spyOn(updates, 'persistPermissionUpdate').mockReturnValueOnce('failed').mockReturnValue('saved')
  using dialog = watchChoices()
  const session = await openSession({
    async run(_, store) {
      const ask = initialize.mock.calls.at(-1)?.[0]
      if (!ask) throw new Error('Missing REPL sandbox callback')
      const initial = store.getState().toolPermissionContext
      const first = ask({ host: sandboxHost, port: 443 })
      const sibling = ask({ host: sandboxHost, port: 443 })
      const other = ask({ host: 'other.invalid', port: 443 })
      const before = await dialog.waitForPrompt()
      const remember = dialog.remember
      remember()
      await dialog.waitForPrompt(before)
      expect(await Promise.all([first, sibling])).toEqual([true, true])
      dialog.deny()
      await dialog.waitForDismissal()
      expect(await other).toBe(false)
      expect(save.mock.calls).toEqual([[sandboxUpdate]])
      expect(store.getState().toolPermissionContext).toBe(initial)
      expect(refresh).not.toHaveBeenCalled()

      const next = ask({ host: sandboxHost, port: 443 })
      await dialog.waitForPrompt()
      remember()
      expect(save).toHaveBeenCalledTimes(1)
      dialog.remember()
      await dialog.waitForDismissal()
      expect(await next).toBe(true)
      expect(save.mock.calls).toEqual([[sandboxUpdate], [sandboxUpdate]])
      expect(store.getState().toolPermissionContext.alwaysAllowRules.localSettings).toEqual(['WebFetch(domain:fixture.invalid)'])
      expect(refresh).toHaveBeenCalledTimes(1)
    },
  })
  checkSaveWarning(session)
})

test('worker sandbox save failure keeps the one-time reply and leaves the next request actionable', async () => {
  using send = spyOn(permissionSync, 'sendSandboxPermissionResponseViaMailbox').mockResolvedValue(true)
  using refresh = spyOn(SandboxManager, 'refreshConfig').mockImplementation(() => {})
  using save = spyOn(updates, 'persistPermissionUpdate').mockReturnValueOnce('failed').mockReturnValue('unchanged')
  using dialog = watchChoices()
  const session = await openSession({
    async run(_, store) {
      const initial = store.getState().toolPermissionContext
      const request = { host: sandboxHost, workerName: 'helper', workerId: 'worker', createdAt: 1 }
      const first = { ...request, requestId: 'first' }
      const next = { ...request, requestId: 'next' }
      store.setState(prev => ({
        ...prev, workerSandboxPermissions: { ...prev.workerSandboxPermissions, queue: [first, next] },
      }))
      const before = await dialog.waitForPrompt()
      const remember = dialog.remember
      remember()
      await dialog.waitForPrompt(before)
      expect(send.mock.calls).toEqual([['helper', 'first', sandboxHost, true, undefined]])
      expect(save.mock.calls).toEqual([[sandboxUpdate]])
      expect(store.getState().toolPermissionContext).toBe(initial)
      expect(refresh).not.toHaveBeenCalled()
      remember()
      expect(send).toHaveBeenCalledTimes(1)
      expect(save).toHaveBeenCalledTimes(1)
      expect(store.getState().workerSandboxPermissions.queue).toEqual([next])
      dialog.remember()
      await dialog.waitForDismissal()
      expect(send).toHaveBeenCalledTimes(2)
      expect(send).toHaveBeenLastCalledWith('helper', 'next', sandboxHost, true, undefined)
      expect(store.getState().workerSandboxPermissions.queue).toEqual([])
      expect(save.mock.calls).toEqual([[sandboxUpdate], [sandboxUpdate]])
      expect(store.getState().toolPermissionContext.alwaysAllowRules.localSettings).toEqual(['WebFetch(domain:fixture.invalid)'])
      expect(refresh).toHaveBeenCalledTimes(1)
    },
  })
  checkSaveWarning(session)
})

testUltraplanBuild(import.meta.path)
if (feature('ULTRAPLAN')) {
  test('Ultraplan returns while tasks are open, leaves input usable and waits for explicit stop', async () => {
    using navigation = spyOn(taskNavigation, 'useBackgroundTaskNavigation')
    using dialog = watchChoices()
    using eligible = spyOn(remote, 'checkBackgroundRemoteSessionEligibility').mockResolvedValue([])
    using create = spyOn(teleport, 'teleportToRemote').mockResolvedValue({ id: sessionId, title: 'Review' })
    using archive = spyOn(teleport, 'archiveRemoteSession').mockResolvedValue(undefined)
    using init = spyOn(output, 'initTaskOutput').mockImplementation(async id => output.getTaskOutputPath(id))
    using write = spyOn(sessions, 'writeRemoteAgentMetadata').mockResolvedValue(undefined)
    using remove = spyOn(sessions, 'deleteRemoteAgentMetadata').mockResolvedValue(undefined)
    using notify = spyOn(queue, 'enqueuePendingNotification').mockImplementation(() => {})
    const detail = Promise.withResolvers<teleport.PollRemoteSessionResponse>()
    const decision = Promise.withResolvers<teleport.PollRemoteSessionResponse>()
    using poll = spyOn(teleport, 'pollRemoteSessionEvents')
      .mockReturnValueOnce(detail.promise)
      .mockReturnValue(decision.promise)
    const url = getRemoteTaskSessionUrl(sessionId)
    const session = await openSession({
      waitForTranscript: 'Local execution is unavailable',
      async run(submit, store, rendered) {
        await launchUltraplan({
          getAppState: store.getState, setAppState: store.setState,
          signal: new AbortController().signal, blurb: '', seedPlan: 'draft',
        })
        await setImmediate()
        expect(create).toHaveBeenCalledTimes(1)
        const openTasks = () => navigation.mock.calls.at(-1)?.[0]?.onOpenBackgroundTasks?.()
        openTasks()
        await dialog.waitForPrompt()
        expect(dialog.values).toEqual(['open', 'stop', 'back'])
        decision.resolve(approval('local'))
        await setImmediate()
        const choice = store.getState().ultraplanPendingChoice
        expect(choice).toMatchObject({ sessionId, plan: privatePlan })
        expect(dialog.values).toEqual(['open', 'stop', 'back'])
        const prompt = await dialog.waitForPrompt()
        dialog.stop()
        const confirmation = await dialog.waitForPrompt(prompt)
        dialog.back()
        await dialog.waitForPrompt(confirmation)
        dialog.back()
        await dialog.waitForDismissal()
        await withTimeout(rendered, 1_500, 'Missing Ultraplan handoff notice')
        await submit('/cost')
        expect(store.getState().ultraplanPendingChoice).toBe(choice)
        expect(store.getState().ultraplanSessionUrl).toBe(url)
        expect(store.getState().tasks[choice!.taskId]?.status).toBe('running')
        expect(archive).not.toHaveBeenCalled()
        expect(notify).not.toHaveBeenCalled()
        openTasks()
        const next = await dialog.waitForPrompt()
        dialog.stop()
        await dialog.waitForPrompt(next)
        dialog.stop()
        await dialog.waitForDismissal()
        detail.resolve(approval('local'))
        await setImmediate()
        expect(store.getState().ultraplanPendingChoice).toBeUndefined()
        expect(store.getState().ultraplanSessionUrl).toBeUndefined()
        expect(archive.mock.calls).toEqual([[sessionId]])
      },
    })
    expect(session.text).toContain('Stop ultraplan')
    expect(session.text).not.toContain(privatePlan)
    expect(JSON.stringify(session.messages)).toContain('/cost')
    expect(JSON.stringify([notify.mock.calls, session.messages])).not.toContain(privatePlan)
  })
}

class PermissionSocket extends EventTarget {
  sent: unknown[] = []
  closed = false
  close() { this.closed = true }
  endSession() {
    this.closed = true
    this.dispatchEvent(new CloseEvent('close', { code: 4003 }))
  }
  send(data: string) { this.sent.push(JSON.parse(data)) }
  receive(frame: SDKControlRequest | SDKControlCancelRequest) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }))
  }
  ask(requestId: string, name: string, toolUseId: string) {
    this.receive({
      type: 'control_request', request_id: requestId,
      request: { subtype: 'can_use_tool', tool_name: name, tool_use_id: toolUseId, input: { label: requestId } },
    })
  }
}

async function withRemoteSocket(
  run: (socket: PermissionSocket, reconnected: Promise<PermissionSocket>, submit: Submit) => Promise<void>,
  viewerOnly = false,
) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')
  if (!original) throw new Error('Missing WebSocket')
  using tls = spyOn(mtls, 'getWebSocketTLSOptions').mockReturnValue(undefined)
  const connected = Promise.withResolvers<PermissionSocket>()
  const reconnected = Promise.withResolvers<PermissionSocket>()
  const sockets: PermissionSocket[] = []
  class OfflineSocket extends PermissionSocket {
    constructor() {
      super()
      if (sockets.length) reconnected.resolve(this)
      else connected.resolve(this)
      sockets.push(this)
    }
  }
  try {
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: OfflineSocket })
    const session = await openSession({
      remoteSessionConfig: { sessionId: 'session', orgUuid: 'org', getAccessToken: () => 'fixture', viewerOnly },
      async run(submit) {
        const socket = await withTimeout(connected.promise, 1500, 'Remote session did not connect')
        socket.dispatchEvent(new Event('open'))
        await run(socket, reconnected.promise, submit)
      },
    })
    for (const socket of sockets) expect(socket.closed).toBe(true)
    return session
  } finally {
    Object.defineProperty(globalThis, 'WebSocket', original)
  }
}

test('an unconfirmed remote submission stays visible and warns before a manual retry', async () => {
  using connect = spyOn(RemoteSessionManager.prototype, 'connect').mockReturnValue(undefined)
  using post = spyOn(RemoteSessionManager.prototype, 'sendMessage').mockResolvedValue(false)
  const session = await openSession({
    remoteSessionConfig: { sessionId: 'session', orgUuid: 'org', getAccessToken: () => 'fixture' },
    waitForTranscript: 'Delivery unconfirmed. Check the remote session before resending.',
    run: submit => submit('remote submission fixture'),
  }, 'Remote draft')
  expect(post).toHaveBeenCalledTimes(1)
  expect(session.messages).toMatchObject([
    { type: 'user', uuid: post.mock.calls[0]![1]!.uuid },
    { type: 'system', level: 'warning', content: 'Delivery unconfirmed. Check the remote session before resending.' },
  ])
  expect(session.text).toContain('remote submission fixture')
  expect(session.text).toContain('Delivery unconfirmed. Check the remote session before resending.')
})

test('reconnection and late echoes do not replay a remote submission or warn for an accepted turn', async () => {
  const sent = Promise.withResolvers<string | undefined>()
  const confirmation = Promise.withResolvers<boolean>()
  using post = spyOn(RemoteSessionManager.prototype, 'sendMessage').mockImplementationOnce((_, options) => {
    sent.resolve(options?.uuid)
    return confirmation.promise
  }).mockResolvedValue(true)
  const session = await withRemoteSocket(async (socket, reconnected, submit) => {
    const pending = submit('unconfirmed')
    const uuid = await withTimeout(sent.promise, 1500, 'Remote submission did not start')
    expect(uuid).toBeDefined()
    socket.closed = true
    socket.dispatchEvent(new CloseEvent('close', { code: 1006 }))
    const replacement = await withTimeout(reconnected, 3500, 'Remote session did not reconnect')
    replacement.dispatchEvent(new Event('open'))
    confirmation.resolve(false)
    await pending
    const echo = { type: 'user', uuid, session_id: 'session', message: { role: 'user', content: 'unconfirmed' } }
    replacement.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(echo) }))
    replacement.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(echo) }))
    await actOnTerminal(() => submit('accepted'))
  }, true)
  expect(post.mock.calls.map(([text]) => text)).toEqual(['unconfirmed', 'accepted'])
  expect(session.messages).toHaveLength(3)
  expect(session.messages).toMatchObject([
    { type: 'user', uuid: post.mock.calls[0]![1]!.uuid },
    { type: 'system', level: 'warning', content: 'Delivery unconfirmed. Check the remote session before resending.' },
    { type: 'user', uuid: post.mock.calls[1]![1]!.uuid },
  ])
})

function denial(requestId: string) {
  return {
    type: 'control_response',
    response: {
      subtype: 'success', request_id: requestId,
      response: { behavior: 'deny', message: 'User denied permission' },
    },
  }
}

test.each(['approval', 'cancellation'])('remote Monitor %s keeps ReviewArtifact queued for a separate denial', async action => {
  using panel = spyOn(fallback, 'FallbackPermissionRequest')
  using dialog = watchChoices()
  await withRemoteSocket(async socket => {
    socket.ask('first', 'Monitor', 'tool-a')
    socket.ask('second', 'ReviewArtifact', 'tool-b')
    const monitor = await dialog.waitForPrompt()
    expect(socket.sent).toEqual([])
    expect(dialog.values).toEqual(['yes', 'no'])
    expect(panel.mock.calls.at(-1)?.[0]).toMatchObject({ toolUseConfirm: { tool: { name: 'Monitor' } } })
    if (action === 'approval') dialog.approve()
    else dialog.cancel()
    await dialog.waitForPrompt(monitor)
    const first = action === 'cancellation' ? denial('first') : {
      type: 'control_response',
      response: {
        subtype: 'success', request_id: 'first', response: { behavior: 'allow', updatedInput: { label: 'first' } },
      },
    }
    expect(socket.sent).toEqual([first])
    expect(dialog.visible).toBe(true)
    expect(panel.mock.calls.at(-1)?.[0]).toMatchObject({ toolUseConfirm: { tool: { name: 'ReviewArtifact' } } })
    dialog.deny()
    await dialog.waitForDismissal()
    expect(socket.sent).toEqual([first, denial('second')])
    expect(dialog.visible).toBe(false)
  })
})

test.each(['new', 'old'])('cancellation and a stale choice cannot dismiss a replacement with request ID %s', async requestId => {
  using dialog = watchChoices()
  await withRemoteSocket(async socket => {
    socket.ask('old', 'Monitor', 'same-tool')
    await dialog.waitForPrompt()
    const lateApproval = dialog.approve
    socket.receive({ type: 'control_cancel_request', request_id: 'old' })
    await dialog.waitForDismissal()
    expect(dialog.visible).toBe(false)
    socket.ask(requestId, 'ReviewArtifact', 'same-tool')
    await dialog.waitForPrompt()
    lateApproval()
    await setImmediate()
    expect(socket.sent).toEqual([])
    expect(dialog.visible).toBe(true)
    dialog.deny()
    await dialog.waitForDismissal()
    expect(socket.sent).toEqual([denial(requestId)])
    expect(dialog.visible).toBe(false)
  })
})

test('a remote cancellation only removes its own request even when tool IDs coincide', async () => {
  using dialog = watchChoices()
  await withRemoteSocket(async socket => {
    socket.ask('keep', 'Monitor', 'shared')
    socket.ask('cancel', 'ReviewArtifact', 'shared')
    socket.receive({ type: 'control_cancel_request', request_id: 'cancel' })
    socket.receive({ type: 'control_cancel_request', request_id: 'shared' })
    await dialog.waitForPrompt()
    expect(dialog.visible).toBe(true)
    expect(socket.sent).toEqual([])
    dialog.deny()
    await dialog.waitForDismissal()
    expect(socket.sent).toEqual([denial('keep')])
    expect(dialog.visible).toBe(false)
  })
})

test('redelivery replaces the pending prompt in place and invalidates the earlier choice', async () => {
  using dialog = watchChoices()
  await withRemoteSocket(async socket => {
    socket.ask('first', 'Monitor', 'tool-a')
    socket.ask('second', 'ReviewArtifact', 'tool-b')
    const original = await dialog.waitForPrompt()
    const lateApproval = dialog.approve
    socket.ask('first', 'Monitor', 'tool-a')
    const replacement = await dialog.waitForPrompt(original)
    lateApproval()
    await setImmediate()
    expect(socket.sent).toEqual([])
    dialog.deny()
    await dialog.waitForPrompt(replacement)
    expect(socket.sent).toEqual([denial('first')])
    dialog.deny()
    await dialog.waitForDismissal()
    expect(socket.sent).toEqual([denial('first'), denial('second')])
    expect(dialog.visible).toBe(false)
  })
})

test('remote control frames validate permission inputs before display and honor older request IDs', async () => {
  using dialog = watchChoices()
  await withRemoteSocket(async socket => {
    const request = { subtype: 'can_use_tool', tool_name: 'Monitor', tool_use_id: 'tool', input: {} }
    function receive(frame: unknown) {
      socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }))
    }
    receive({ type: 'control_request', request_id: 'bad', request: { ...request, input: false } })
    receive({ type: 'control_request', requestId: 'missing', request: { subtype: 'new_command' } })
    receive({ type: 'control_request', request_id: '  ', request })
    await setImmediate()
    expect(dialog.visible).toBe(false)
    expect(socket.sent).toMatchObject([
      { type: 'control_response', response: { subtype: 'error', request_id: 'bad' } },
      { type: 'control_response', response: { subtype: 'error', request_id: 'missing' } },
    ])
    receive({ type: 'control_request', requestId: 'legacy', request })
    await dialog.waitForPrompt()
    expect(dialog.visible).toBe(true)
    receive({ type: 'control_cancel_request', request_id: 'other', requestId: 'legacy' })
    await setImmediate()
    expect(dialog.visible).toBe(true)
    receive({ type: 'control_cancel_request', requestId: 'legacy' })
    await dialog.waitForDismissal()
    expect(dialog.visible).toBe(false)
    expect(socket.sent).toHaveLength(2)
  })
})

test('remote workflow approval is a one-time response independent of local workflow consent', async () => {
  using available = spyOn(tools, 'getTools').mockReturnValue([WorkflowTool])
  using consent = spyOn(workflowConsent, 'recordWorkflowAutoModeConsent').mockReturnValue(undefined)
  using dialog = watchChoices()
  await withRemoteSocket(async socket => {
    const input = { name: 'review' }
    socket.receive({
      type: 'control_request', request_id: 'workflow',
      request: { subtype: 'can_use_tool', tool_name: 'Workflow', tool_use_id: 'wf', input },
    })
    await dialog.waitForPrompt()
    expect(dialog.values).toEqual(['yes', 'no'])
    const updatePermissions = getLeaderSetToolPermissionContext()
    if (!updatePermissions) throw new Error('Missing REPL permission context setter')
    updatePermissions({ ...getDefaultAppState().toolPermissionContext, mode: 'acceptEdits' })
    await setImmediate()
    await setImmediate()
    expect(dialog.visible).toBe(true)
    expect(socket.sent).toEqual([])
    dialog.approve()
    await dialog.waitForDismissal()
    expect(socket.sent).toEqual([{
      type: 'control_response',
      response: { subtype: 'success', request_id: 'workflow', response: { behavior: 'allow', updatedInput: input } },
    }])
    expect(consent).not.toHaveBeenCalled()
    expect(dialog.visible).toBe(false)
  })
})

test('a socket awaiting reconnect cannot publish late permission requests', async () => {
  using dialog = watchChoices()
  await withRemoteSocket(async (socket, reconnected) => {
    socket.ask('pending', 'Monitor', 'tool')
    await dialog.waitForPrompt()
    const staleApproval = dialog.approve
    socket.closed = true
    socket.dispatchEvent(new CloseEvent('close', { code: 1006 }))
    socket.ask('late', 'Monitor', 'tool')
    await dialog.waitForDismissal()
    expect(dialog.visible).toBe(false)
    staleApproval()
    expect(socket.sent).toEqual([])

    const replacement = await withTimeout(reconnected, 3500, 'Remote session did not reconnect')
    replacement.dispatchEvent(new Event('open'))
    await dialog.waitForPrompt()
    staleApproval()
    await setImmediate()
    expect(replacement.sent).toEqual([])
    expect(dialog.visible).toBe(true)
    dialog.deny()
    await dialog.waitForDismissal()
    expect(replacement.sent).toEqual([denial('pending')])
    expect(dialog.visible).toBe(false)
  })
})

test('a permanently closed remote session invalidates its pending approvals', async () => {
  using dialog = watchChoices()
  await withRemoteSocket(async socket => {
    socket.ask('first', 'Monitor', 'tool-a')
    socket.ask('second', 'ReviewArtifact', 'tool-b')
    await dialog.waitForPrompt()
    const lateApproval = dialog.approve
    socket.endSession()
    await dialog.waitForDismissal()
    expect(dialog.visible).toBe(false)
    lateApproval()
    socket.ask('late', 'ReviewArtifact', 'tool-c')
    await setImmediate()
    expect(socket.sent).toEqual([])
    expect(dialog.visible).toBe(false)
  })
})

test.each(['late choice', 'draft feedback'])('a local %s cannot carry over to another same-ID prompt in one message', async scenario => {
  using dialog = watchChoices()
  await openSession({
    async run() {
      const setQueue = getLeaderToolUseConfirmQueue()
      if (!setQueue) throw new Error('Missing REPL permission queue')
      const queue = createPermissionQueueOps(update =>
        setQueue(items => typeof update === 'function' ? update(items) : update),
      )
      using pushed = spyOn(queue, 'push')
      const tool = permissionTool({ permissionDecision: { behavior: 'allow', updatedInput: {} } })
      const block = { type: 'tool_use', caller: { type: 'direct' }, id: 'shared', name: tool.name, input: {} } as const
      const owner = createAssistantMessage({ content: [block, { ...block }] })
      const context = createToolUseContext(getDefaultAppState(), { isNonInteractiveSession: false })
      function ask() {
        const decide = mock()
        handleInteractivePermission({
          ctx: createPermissionContext(tool, {}, context, owner, block.id, () => {}, queue),
          description: 'Local request', result: { behavior: 'ask', message: 'Confirm' },
          awaitAutomatedChecksBeforeDialog: true,
        }, decide)
        return decide
      }
      const first = ask()
      const next = ask()
      await dialog.waitForPrompt()
      if (scenario === 'draft feedback') await dialog.amendApproval('For the first request only')
      const original = await dialog.waitForPrompt()
      const lateApproval = dialog.approve
      const prompt = pushed.mock.calls[0]?.[0]
      if (!prompt?.recheckPermission) throw new Error('Expected a local approval')
      await prompt.recheckPermission()
      await dialog.waitForPrompt(original)
      expect(first).toHaveBeenCalledTimes(1)
      if (scenario === 'late choice') {
        lateApproval()
        await setImmediate()
      }
      expect(dialog.visible).toBe(true)
      expect(next).not.toHaveBeenCalled()
      dialog.approve()
      await dialog.waitForDismissal()
      expect(first).toHaveBeenCalledTimes(1)
      expect(next).toHaveBeenCalledTimes(1)
      expect(next).toHaveBeenCalledWith({ behavior: 'allow', updatedInput: {}, userModified: false })
    },
  })
})

test('local approval still closes the displayed request after a classifier update', async () => {
  using dialog = watchChoices()
  await openSession({
    async run() {
      const setQueue = getLeaderToolUseConfirmQueue()
      if (!setQueue) throw new Error('Missing REPL permission queue')
      const queue = createPermissionQueueOps(update =>
        setQueue(items => typeof update === 'function' ? update(items) : update),
      )
      const tool = permissionTool({ permissionDecision: { behavior: 'ask', message: 'Confirm' } })
      const assistantMessage = createAssistantMessage({
        content: [{ type: 'tool_use', caller: { type: 'direct' }, id: 'local', name: tool.name, input: {} }],
      })
      const setPermissions = mock()
      const ctx = createPermissionContext(
        tool, {}, createToolUseContext(getDefaultAppState(), { isNonInteractiveSession: false }),
        assistantMessage, 'local', setPermissions, queue,
      )
      const decide = mock()
      handleInteractivePermission({
        ctx, description: 'Local request', result: { behavior: 'ask', message: 'Confirm' },
        awaitAutomatedChecksBeforeDialog: true,
      }, decide)
      await dialog.waitForPrompt()
      const accept = dialog.approve
      ctx.updateQueueItem({ classifierCheckInProgress: false })
      accept()
      await dialog.waitForDismissal()
      expect(decide).toHaveBeenCalledTimes(1)
      expect(decide).toHaveBeenCalledWith({ behavior: 'allow', updatedInput: {}, userModified: false })
      expect(setPermissions).not.toHaveBeenCalled()
      expect(dialog.visible).toBe(false)
    },
  })
})
