import '../../../preload.ts'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import React from 'react'
import type { LocalJSXCommandContext } from '../../commands.js'
import { call as tasks } from '../../commands/tasks/tasks.js'
import { call as workflows } from '../../commands/workflows/workflows.js'
import { useInput } from '../../ink.js'
import instances from '../../ink/instances.js'
import { INITIAL_STATE, parseMultipleKeypresses } from '../../ink/parse-keypress.js'
import reconciler from '../../ink/reconciler.js'
import { renderSync } from '../../ink/root.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../keybindings/parser.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import { createTaskStateBase } from '../../Task.js'
import { LocalShellTask } from '../../tasks/LocalShellTask/LocalShellTask.js'
import { registerWorkflowTask } from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import type { TaskState } from '../../tasks/types.js'
import { createChildAbortController } from '../../utils/abortController.js'
import * as queue from '../../utils/messageQueueManager.js'
import * as disk from '../../utils/task/diskOutput.js'
import type { WorkflowAgentEvent } from '../../utils/workflows/types.js'
import { WorkflowDetailDialog } from './WorkflowDetailDialog.js'

const noop = () => {}
const down = '\x1b[B'
const left = '\x1b[D'
const enter = '\r'

afterEach(() => mock.restore())

function workflow(id: string, startTime: number, runId = 'run-' + id) {
  const task = registerWorkflowTask({
    taskId: id, workflowName: 'Flow ' + id, workflowRunId: runId, script: '', startTime,
  })
  const root = task.abortController!
  const a = createChildAbortController(root)
  const b = createChildAbortController(root)
  task.agentControllers!.set(runId + '-1', a)
  task.agentControllers!.set(runId + '-2', b)
  const first: WorkflowAgentEvent = {
    type: 'workflow_agent', index: 1, label: 'First', agentId: 'alpha', state: 'progress',
  }
  const second: WorkflowAgentEvent = { ...first, index: 2, label: 'Second', agentId: 'beta' }
  task.workflowProgress = [first, second]
  task.agentCount = 2
  return { task, root, a, b, first, second }
}

// Keep stdin active when a detail panel only listens for focused DOM events.
function Input() {
  useInput(noop)
  return null
}

async function panel(command: typeof workflows, ...initial: TaskState[]) {
  const notify = spyOn(queue, 'enqueuePendingNotification').mockImplementation(noop)
  spyOn(disk, 'evictTaskOutput').mockResolvedValue()
  const store = createStore(getDefaultAppState())
  const context = {
    getAppState: store.getState, setAppState: store.setState,
  } as LocalJSXCommandContext
  const done = mock(noop)
  function replace(...runs: TaskState[]) {
    store.setState(prev => ({ ...prev, tasks: Object.fromEntries(runs.map(run => [run.id, run])) }))
  }
  replace(...initial)
  const node = await command(done, context)
  const input = Object.assign(new PassThrough(), { isTTY: true, ref: noop, unref: noop, setRawMode: noop })
  const output = Object.assign(new PassThrough(), { columns: 200, rows: 48, isTTY: false })
  const stdout = output as unknown as NodeJS.WriteStream
  let frame = ''
  output.setEncoding('utf8')
  output.on('data', chunk => {
    const text = Bun.stripANSI(chunk).trim()
    if (text) frame = text
  })
  const app = renderSync(
    <AppStoreContext.Provider value={store}>
      <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
        pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
        activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
        handlerRegistryRef={{ current: new Map() }}>
        <Input />
        {node}
      </KeybindingProvider>
    </AppStoreContext.Provider>,
    {
      stdin: input as unknown as NodeJS.ReadStream,
      stdout, stderr: stdout,
      exitOnCtrlC: false, patchConsole: false,
    },
  )
  async function screen(text: string) {
    const deadline = Date.now() + 1200
    while (!frame.includes(text) && Date.now() < deadline) await Bun.sleep(5)
    expect(frame).toContain(text)
    return frame
  }
  async function press(...keys: string[]) {
    for (const key of keys) {
      reconciler.flushSyncWork()
      reconciler.flushPassiveEffects()
      input.write(key)
      await Bun.sleep(0)
    }
  }
  async function openFirst() {
    await screen('Flow main')
    await press(enter, enter, 'f', enter)
    await screen('id alpha')
  }
  function stopBeforePaint() {
    const [[key]] = parseMultipleKeypresses(INITIAL_STATE, 'x')
    if (key?.kind !== 'key') throw new Error('Expected a terminal key')
    instances.get(stdout)!.dispatchKeyboardEvent(key)
  }
  return {
    screen, press, openFirst, stopBeforePaint, replace, notify, done, state: store.getState,
    [Symbol.dispose]() {
      app.unmount()
      input.destroy()
      output.destroy()
    },
  }
}

for (const command of [workflows, tasks]) {
  const name = command === workflows ? '/workflows' : '/tasks'
  const list = command === workflows ? 'Dynamic workflows' : 'Background tasks'

  test.each(['filter', 'done', 'removed', 'reused', 'controller', 'missing'])(
    name + ' consumes member shortcuts after %s without stopping the run or its neighbor',
    async change => {
      const { task, first, second, a, b, root } = workflow('main', 2)
      const other = workflow('other', 1)
      using ui = await panel(command, task, other.task)
      await ui.openFirst()
      const replacement = new AbortController()
      if (change === 'filter') await ui.press('f')
      if (change === 'done') ui.replace({ ...task, workflowProgress: [{ ...first, state: 'done' }, second] }, other.task)
      if (change === 'removed') ui.replace({ ...task, workflowProgress: [second] }, other.task)
      if (change === 'reused') ui.replace({ ...task, workflowProgress: [{ ...first, agentId: 'new' }, second] }, other.task)
      if (change === 'controller') task.agentControllers!.set('run-main-1', replacement)
      if (change === 'missing') task.agentControllers!.delete('run-main-1')
      await ui.press(change === 'reused' ? 'r' : 'x', 'x', 'x')
      expect(ui.state().tasks.main?.status).toBe('running')
      expect([a, b, root, other.root, replacement].some(c => c.signal.aborted)).toBe(false)
      expect(ui.notify).not.toHaveBeenCalled()
      if (change === 'missing' || change === 'controller') {
        const frame = await ui.screen('agent(s), filter: running')
        expect(frame).not.toContain('x to stop')
        expect(frame).not.toContain('x to skip')
        await ui.press(down, enter, 'x')
        expect(b.signal.reason?.message).toBe('user-skip')
      }
    },
  )

  test.each(['x', 'r', 'reopen'])(name + ' keeps the same member after reordering (%s)', async key => {
    const { task, first, second, a, b, root } = workflow('main', 2)
    const other = workflow('other', 1)
    using ui = await panel(command, task, other.task)
    await ui.openFirst()
    ui.replace({ ...task, workflowProgress: [second, { ...first, tokens: 42 }] }, other.task)
    await ui.screen('42 tok')
    if (key === 'reopen') await ui.press(left, enter, 'x')
    else await ui.press(key)
    expect(a.signal.reason?.message).toBe(key === 'r' ? 'user-retry' : 'user-skip')
    expect([root, b, other.root].some(c => c.signal.aborted)).toBe(false)
    expect(ui.notify).not.toHaveBeenCalled()
  })

  test.each(['list', 'overview'])(name + ' rejects a replacement run before the %s repaints', async level => {
    const main = workflow('main', 2)
    const other = workflow('other', 1)
    const replacement = workflow('main', 3, 'next-run')
    using ui = await panel(command, main.task, other.task)
    await ui.screen(list)
    if (level === 'overview') {
      await ui.press(enter)
      await ui.screen('Ungrouped')
    }
    ui.replace(replacement.task, other.task)
    ui.stopBeforePaint()
    expect(replacement.root.signal.aborted).toBe(false)
    expect(ui.notify).not.toHaveBeenCalled()
  })

  test.each(['eviction', 'new run', 'new task', 'new root'])(name + ' requires a fresh selection after %s', async change => {
    const main = workflow('main', 2)
    const other = workflow('other', 1)
    const replacement = workflow(change === 'new task' ? 'resume' : 'main', 3,
      change === 'new run' ? 'new-run' : main.task.workflowRunId)
    // Isolate a run id change from the independent root-controller check.
    if (change === 'new run') replacement.task.abortController = main.root
    using ui = await panel(command, main.task, other.task)
    await ui.openFirst()
    if (change === 'eviction') ui.replace(other.task)
    else ui.replace(replacement.task, other.task)
    ui.stopBeforePaint()
    await ui.screen(list)
    await ui.press('x', 'r', 'x')
    expect([main.root, other.root, replacement.root, replacement.a].some(c => c.signal.aborted)).toBe(false)
    expect(ui.notify).not.toHaveBeenCalled()
    await ui.press(down, 'x')
    expect((change === 'eviction' ? other : replacement).task.abortController!.signal.aborted).toBe(true)
    expect(ui.notify).toHaveBeenCalledTimes(1)
  })

  test(name + ' follows a queued member into progress and only offers the active shortcut', async () => {
    const { task, a, b, root, first, second } = workflow('main', 2)
    const other = workflow('other', 1)
    const queued = { ...first, queuedAt: 100, agentId: undefined, state: 'start' as const, promptPreview: 'First prompt' }
    task.agentControllers!.delete('run-main-1')
    task.agentCount = 80
    using ui = await panel(command, { ...task, workflowProgress: [queued, second] }, other.task)
    await ui.screen(list)
    await ui.press(enter, enter, enter)
    const frame = await ui.screen('First prompt')
    expect(frame).not.toContain('x to stop')
    expect(frame).not.toContain('x to skip')
    expect(frame).not.toContain('r to restart')
    task.agentControllers!.set('run-main-1', a)
    ui.replace({ ...task, workflowProgress: [{ ...queued, startedAt: 101, state: 'progress' }, second] }, other.task)
    const active = await ui.screen('x to skip agent')
    expect(active).not.toContain('Press x to stop')
    await ui.press('x')
    expect(a.signal.reason?.message).toBe('user-skip')
    expect(root.signal.aborted || b.signal.aborted).toBe(false)
    expect(ui.notify).not.toHaveBeenCalled()
  })

  test.each(['list', 'overview', 'phase'])(name + ' stops the selected run once from the %s', async level => {
    const main = workflow('main', 2)
    const other = workflow('other', 1)
    using ui = await panel(command, main.task, other.task)
    await ui.screen(list)
    if (level === 'overview') {
      await ui.press(enter)
      await ui.screen('Ungrouped')
    }
    if (level === 'phase') {
      await ui.openFirst()
      await ui.press(left)
    }
    const newest = workflow('newest', 3)
    ui.replace(newest.task, main.task, other.task)
    if (level === 'list') await ui.screen('Flow newest')
    await ui.press('x', 'x')
    expect(ui.state().tasks.main?.status).toBe('killed')
    expect(main.root.signal.aborted).toBe(true)
    expect(other.root.signal.aborted || newest.root.signal.aborted).toBe(false)
    expect(ui.notify).toHaveBeenCalledTimes(1)
  })
}

test('a missing skip handler never exposes the stop handler in member detail', async () => {
  const { task } = workflow('main', 1)
  const kill = mock(noop)
  using ui = await panel(async done => (
    <WorkflowDetailDialog workflow={task} onDone={done} onKill={kill} />
  ), task)
  await ui.screen('Ungrouped')
  await ui.press(enter, enter)
  expect(await ui.screen('id alpha')).not.toContain('x to stop')
  await ui.press('x')
  expect(kill).not.toHaveBeenCalled()
  await ui.press(left, left, 'x')
  expect(kill).toHaveBeenCalledTimes(1)
})

test('/tasks never transfers a workflow stop to a shell and still allows explicit shell selection', async () => {
  const main = workflow('main', 2)
  const other = workflow('other', 1)
  const kill = spyOn(LocalShellTask, 'kill').mockResolvedValue()
  using ui = await panel(tasks, main.task, other.task)
  await ui.openFirst()
  ui.replace({
    ...createTaskStateBase('shell', 'local_bash', 'fixture'),
    type: 'local_bash', status: 'running', command: 'fixture', shellCommand: null,
    isBackgrounded: true, completionStatusSentInAttachment: false, lastReportedTotalLines: 0,
  }, other.task)
  await ui.screen('Background tasks')
  await ui.press('x')
  expect(kill).not.toHaveBeenCalled()
  await ui.press(down, 'x')
  expect(kill).toHaveBeenCalledTimes(1)
  expect(kill.mock.calls[0]?.[0]).toBe('shell')
  expect(other.root.signal.aborted).toBe(false)
})

test('/tasks keeps a single completed workflow visible until dismissal', async () => {
  const { task } = workflow('main', 1)
  using ui = await panel(tasks, task)
  await ui.screen('Ungrouped')
  ui.replace({ ...task, status: 'completed', abortController: undefined, agentControllers: undefined })
  await ui.screen('completed')
  await ui.press('x')
  expect(ui.done).not.toHaveBeenCalled()
  expect(ui.notify).not.toHaveBeenCalled()
  await ui.press(left)
  expect(ui.done).toHaveBeenCalledTimes(1)
})
