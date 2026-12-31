import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import React from 'react'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { call as tasks } from '../../commands/tasks/tasks.js'
import * as ultraplan from '../../commands/ultraplan.js'
import { call as workflows } from '../../commands/workflows/workflows.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import instances from '../../ink/instances.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../../ink/parse-keypress.js'
import reconciler from '../../ink/reconciler.js'
import { renderToScreen } from '../../ink/render-to-screen.js'
import { renderSync } from '../../ink/root.js'
import { cellAtIndex } from '../../ink/screen.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../keybindings/parser.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import { createTaskStateBase } from '../../Task.js'
import { registerWorkflowTask } from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import { getRemoteTaskSessionUrl, RemoteAgentTask, type RemoteAgentTaskState } from '../../tasks/RemoteAgentTask/RemoteAgentTask.js'
import type { MonitorMcpTaskState, TaskState } from '../../tasks/types.js'
import type { LocalJSXCommandContext } from '../../types/command.js'
import * as browser from '../../utils/browser.js'
import { BackgroundTasksDialog } from './BackgroundTasksDialog.js'

afterEach(() => mock.restore())

function panel(...items: TaskState[]) {
  const state = getDefaultAppState()
  for (const item of items) state.tasks[item.id] = item
  const tools = createToolUseContext(state)
  const context: LocalJSXCommandContext = {
    ...tools,
    options: { ...tools.options, theme: 'dark', ideInstallationStatus: null },
    setMessages: mock(),
    onChangeAPIKey: mock(),
  }
  function frame(node: React.ReactNode) {
    const columns = 120
    const { screen } = renderToScreen(
      <TerminalSizeContext.Provider value={{ columns, rows: 48 }}>
        <AppStoreContext.Provider value={createStore(state)}>{node}</AppStoreContext.Provider>
      </TerminalSizeContext.Provider>,
      columns,
    )
    return Array.from({ length: screen.height * columns }, (_, i) => cellAtIndex(screen, i).char)
      .join('').replace(/\s+/g, ' ').trim()
  }
  return { context, frame }
}

function monitor(): MonitorMcpTaskState {
  return {
    ...createTaskStateBase('monitor-1', 'monitor_mcp', 'Watch review events'),
    type: 'monitor_mcp',
    status: 'running',
  }
}

test('/tasks keeps an empty list free of detail and stop actions', async () => {
  const { context, frame } = panel()
  const text = frame(await tasks(mock(), context))
  expect(text).toContain('No tasks currently running')
  expect(text).not.toContain('Enter to view')
  expect(text).not.toContain('x to stop')
})

test('a task removed before the dialog opens leaves the remaining run unselected', () => {
  const run = registerWorkflowTask({
    taskId: 'remaining', workflowRunId: 'wf_remaining', workflowName: 'remaining-run', script: '',
  })
  const { context, frame } = panel(run)
  const onDone = mock()
  const text = frame(
    <BackgroundTasksDialog toolUseContext={context} onDone={onDone} initialDetailTaskId="removed" />,
  )
  expect(text).toContain('Background tasks')
  expect(text).toContain('remaining-run')
  expect(text).not.toContain('Enter to view')
  expect(text).not.toContain('x to stop')
  expect(onDone).not.toHaveBeenCalled()
})

test('remote plan detail skips empty blocks and summarizes only the last tool call', async () => {
  const session: RemoteAgentTaskState = {
    ...createTaskStateBase('remote-plan', 'remote_agent', 'Plan'),
    type: 'remote_agent', status: 'pending', remoteTaskType: 'ultraplan', isUltraplan: true,
    sessionId: 'session_fixture', command: 'Plan', title: 'Plan', pollStartedAt: 1, todoList: [],
    log: [{
      type: 'assistant', session_id: 'session_fixture', parent_tool_use_id: null,
      uuid: '11111111-1111-4111-8111-111111111111',
      message: { role: 'assistant', content: [] },
    }],
  }
  const empty = panel(session)
  const initial = empty.frame(await tasks(mock(), empty.context))
  expect(initial).toContain('1 agent working · 0 tool calls')
  expect(initial).not.toContain('Stop ultraplan')

  session.log.push({
    type: 'assistant', session_id: 'session_fixture', parent_tool_use_id: null,
    uuid: '22222222-2222-4222-8222-222222222222',
    message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'first', name: 'Agent', input: { description: 'earlier call' } },
      { type: 'tool_use', id: 'last', name: 'Read', input: { file_path: 'notes.md' } },
      { type: 'text', text: 'after the tool', citations: null },
    ] },
  })
  const running = panel({ ...session, status: 'running' })
  const detail = running.frame(await tasks(mock(), running.context))
  expect(detail).toContain('2 agents working · 2 tool calls')
  expect(detail).toContain('Read notes.md')
  expect(detail).not.toContain('earlier call')
  expect(detail).not.toContain('after the tool')
  expect(detail).toContain('Stop ultraplan')
})

test('/tasks keeps a lone monitor visible when its detail and stop actions are unavailable', async () => {
  const task = monitor()
  const { context, frame } = panel(task)
  const onDone = mock()
  for (const entry of [
    await tasks(onDone, context),
    <BackgroundTasksDialog toolUseContext={context} onDone={onDone} initialDetailTaskId={task.id} />,
  ]) {
    const text = frame(entry)
    expect(text).toContain('Background tasks')
    expect(text).toContain('Monitors (1)')
    expect(text).toContain(task.description)
    expect(text).not.toContain('Enter to view')
    expect(text).not.toContain('x to stop')
    expect(text).toContain('Esc')
  }
  expect(onDone).not.toHaveBeenCalled()
  expect(frame(await workflows(mock(), context))).toContain('No workflow runs in this session')
})

test('/tasks lists monitors alongside workflows while /workflows shows only workflow runs', async () => {
  const task = monitor()
  const run = registerWorkflowTask({
    taskId: 'workflow-1',
    script: "export const meta = { name: 'review-changes' }",
    workflowName: 'review-changes',
    workflowRunId: 'wf_review-1',
  })
  const { context, frame } = panel(task, run)
  const background = frame(await tasks(mock(), context))
  expect(background).toContain(task.description)
  expect(background).toContain('review-changes')
  const workflowList = frame(await workflows(mock(), context))
  expect(workflowList).toContain('review-changes 0 agents · 0 tok · running')
  expect(workflowList.match(/ agents · /g)).toHaveLength(1)

  const detail = frame(
    <BackgroundTasksDialog toolUseContext={context} onDone={mock()} initialDetailTaskId={run.id} />,
  )
  expect(detail).toContain(run.workflowRunId)
  expect(detail).toContain('x to stop')
})

function remoteSession(sessionId: string, isUltraplan = true): RemoteAgentTaskState {
  return {
    ...createTaskStateBase('remote-task', 'remote_agent', sessionId),
    type: 'remote_agent', status: 'running', sessionId, isUltraplan,
    remoteTaskType: isUltraplan ? 'ultraplan' : 'remote-agent',
    title: sessionId, command: 'Review', todoList: [], log: [], pollStartedAt: 1,
  }
}

async function remotePanel(...items: RemoteAgentTaskState[]) {
  const stop = spyOn(ultraplan, 'stopUltraplan').mockResolvedValue(undefined)
  const kill = spyOn(RemoteAgentTask, 'kill').mockResolvedValue(undefined)
  const open = spyOn(browser, 'openBrowser').mockResolvedValue(true)
  const { context } = panel(...items)
  const store = createStore(context.getAppState())
  const done = mock()
  const node = await tasks(done, { ...context, getAppState: store.getState, setAppState: store.setState })
  const noop = () => {}
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop })
  const output = Object.assign(new PassThrough(), { columns: 150, rows: 40 })
  let frame = ''
  output.setEncoding('utf8').on('data', chunk => {
    const text = Bun.stripANSI(chunk).trim()
    if (text) frame = text
  })
  const app = renderSync(
    <AppStoreContext.Provider value={store}>
      <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
        pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
        activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
        handlerRegistryRef={{ current: new Map() }}>
        {node}
      </KeybindingProvider>
    </AppStoreContext.Provider>,
    { stdin: input, stdout: output, stderr: output, patchConsole: false, exitOnCtrlC: false },
  )
  return {
    stop, kill, open, done,
    replace(task: RemoteAgentTaskState) {
      store.setState(prev => ({ ...prev, tasks: { ...prev.tasks, [task.id]: task } }))
    },
    async screen(text: string) {
      const deadline = performance.now() + 1500
      while (!frame.includes(text) && performance.now() < deadline) await Bun.sleep(5)
      expect(frame).toContain(text)
      return frame
    },
    async press(key: string) {
      reconciler.flushSyncWork()
      reconciler.flushPassiveEffects()
      input.write(key)
      await Bun.sleep(0)
    },
    stopBeforePaint() {
      const [[key]] = parseMultipleKeypresses(INITIAL_STATE, 'x')
      if (key?.kind !== 'key') throw new Error('Expected the stop shortcut')
      instances.get(output)!.dispatchKeyboardEvent(key)
    },
    async [Symbol.asyncDispose]() {
      try {
        app.unmount()
        await app.waitUntilExit()
      } finally {
        input.destroy()
        output.destroy()
      }
    },
  }
}

const secondRow = { ...remoteSession('session_other', false), id: 'other-task', startTime: 0 }

test('/tasks drops an open Ultraplan confirmation when the task ID is reused', async () => {
  const next = remoteSession('session_next')
  await using ui = await remotePanel(remoteSession('session_first'), secondRow)
  await ui.screen('Background tasks')
  await ui.press('\r')
  await ui.screen('Stop ultraplan')
  await ui.press('2')
  await ui.screen('Terminate session')
  ui.replace(next)
  await ui.press('1')
  expect(ui.stop).not.toHaveBeenCalled()
  expect(ui.kill).not.toHaveBeenCalled()
  expect(ui.open).not.toHaveBeenCalled()
  expect(await ui.screen('Background tasks')).not.toContain('x to stop')
  await ui.press('\x1b[B')
  await ui.press('\r')
  expect(await ui.screen('Stop ultraplan')).toContain(getRemoteTaskSessionUrl(next.sessionId))
  await ui.press('2')
  await ui.screen('Terminate session')
  ui.replace({ ...next, ultraplanPhase: 'plan_ready' })
  await ui.press('1')
  expect(ui.stop.mock.calls.map(([id, session]) => [id, session])).toEqual([[next.id, next.sessionId]])
})

test('/tasks protects a single-session confirmation and still lets the user review its replacement on the web', async () => {
  const next = remoteSession('session_next')
  {
    await using ui = await remotePanel(remoteSession('session_first'))
    await ui.screen('Stop ultraplan')
    await ui.press('2')
    await ui.screen('Terminate session')
    ui.replace(next)
    await ui.press('1')
    expect(ui.stop).not.toHaveBeenCalled()
    expect(ui.open).not.toHaveBeenCalled()
    expect(ui.done).toHaveBeenCalledTimes(1)
  }
  await using reopened = await remotePanel(next)
  await reopened.screen('Review in Claude Code on the web')
  await reopened.press('1')
  expect(reopened.open.mock.calls).toEqual([[getRemoteTaskSessionUrl(next.sessionId)]])
  expect(reopened.stop).not.toHaveBeenCalled()
})

test.each(['session', 'kind'])('/tasks rejects a stale list shortcut after a remote %s change', async change => {
  const first = remoteSession('session_first', false)
  const next = change === 'session' ? remoteSession('session_next', false) : remoteSession(first.sessionId)
  await using ui = await remotePanel(first, secondRow)
  expect(await ui.screen('Background tasks')).toContain('x to stop')
  ui.replace(next)
  ui.stopBeforePaint()
  expect(ui.kill).not.toHaveBeenCalled()
  await ui.press('x')
  expect(ui.kill).not.toHaveBeenCalled()
  expect(ui.stop).not.toHaveBeenCalled()
  await ui.press('\x1b[B')
  await ui.press('x')
  if (next.isUltraplan) {
    expect(ui.stop).toHaveBeenCalledWith(next.id, next.sessionId, expect.any(Function))
  } else {
    expect(ui.kill).toHaveBeenCalledWith(next.id, expect.any(Function))
    await ui.press('\r')
    expect(await ui.screen('Remote session details')).toContain(getRemoteTaskSessionUrl(next.sessionId))
  }
})
