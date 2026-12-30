import '../../../preload.ts'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import figures from 'figures'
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
import {
  registerWorkflowTask,
  updateWorkflowProgressBatch,
} from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import type { TaskState } from '../../tasks/types.js'
import { createChildAbortController } from '../../utils/abortController.js'
import * as queue from '../../utils/messageQueueManager.js'
import * as disk from '../../utils/task/diskOutput.js'
import { settleWorkflowProgress, type WorkflowAgentEvent } from '../../utils/workflows/types.js'
import { WorkflowDetailDialog } from './WorkflowDetailDialog.js'

const noop = () => {}
const down = '\x1b[B'
const left = '\x1b[D'
const enter = '\r'
const interruptGuidance = 'The script decides what happens next. A rerun is not guaranteed.'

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
    setAppState: store.setState,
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

  test(name + ' counts a user skip separately and retains its usage', async () => {
    const { task, first, second, a, b, root } = workflow('main', 2)
    const other = workflow('other', 1)
    using ui = await panel(command, task, other.task)
    await ui.screen(list)
    await ui.press(enter, enter, enter)
    await ui.screen('id alpha')
    await ui.press('x')
    expect(a.signal.reason?.message).toBe('user-skip')
    updateWorkflowProgressBatch(task.id, [
      { ...first, state: 'error', skipped: true, error: 'skipped by user', tokens: 3, toolCalls: 1 },
      { ...second, state: 'done', tokens: 5, toolCalls: 2 },
    ], ui.setAppState)
    const detail = await ui.screen('skipped by user')
    await ui.press(left)
    const members = await ui.screen('2 agent(s), filter: all')
    await ui.press('f', 'f', 'f')
    const errors = await ui.screen('f to filter: error')
    await ui.press(left)
    const overview = await ui.screen('1/2 done')
    expect(overview).toContain('1 skipped')
    expect(overview).not.toContain('failed')
    expect(overview).toMatch(/1\/2 done.*8 tok/)
    expect(overview).toMatch(/2 agents.*8 tok.*3 tools/)
    expect(errors).toContain('No error agents in Ungrouped.')
    for (const frame of [members, detail]) {
      expect(frame).toContain('skipped by user')
      expect(frame).toContain(figures.line + ' First')
      expect(frame).not.toContain(figures.cross + ' First')
    }
    expect([b, root, other.root].some(c => c.signal.aborted)).toBe(false)
    expect(ui.notify).not.toHaveBeenCalled()
  })

  test.each(['completed', 'stopped'] as const)(
    name + ' distinguishes a user skip from errors and missing reasons after %s',
    async ending => {
      const { task } = workflow('main', 2)
      const other = workflow('other', 1)
      using ui = await panel(command, task, other.task)
      await ui.screen(list)
      await ui.press(enter)
      await ui.screen('Ungrouped')
      const errorRow = { type: 'workflow_agent', state: 'error' } as const
      const rows: WorkflowAgentEvent[] = [
        { ...errorRow, index: 1, label: 'Omitted', skipped: true, error: 'skipped by user' },
        { ...errorRow, index: 2, label: 'Exception', error: 'compile failed' },
        { ...errorRow, index: 3, label: 'Interrupt', error: 'AbortError: user-retry' },
        { ...errorRow, index: 4, label: 'Message only', error: 'skipped by user' },
        { ...errorRow, index: 5, label: 'Other cause', skipped: true, error: 'disk full' },
        { ...errorRow, index: 6, label: 'Blocked', blocked: true, skipped: true, error: 'skipped by user' },
        { ...errorRow, index: 7, label: 'No reason', skipped: true },
        { type: 'workflow_agent', index: 8, label: 'Active at close', state: 'progress', startedAt: 10 },
        { type: 'workflow_agent', index: 9, label: 'Queued at close', state: 'start', queuedAt: 10 },
      ]
      const phase = rows.map(row => ({ ...row, phaseIndex: 1, phaseTitle: 'Review' }))
      ui.replace({
        ...task, status: ending === 'completed' ? 'completed' : 'killed', endTime: 100,
        abortController: undefined, agentControllers: undefined, agentCount: phase.length,
        workflowProgress: settleWorkflowProgress(phase, ending),
      }, other.task)
      const overview = await ui.screen('Review')
      await ui.press(enter, 'f', 'f')
      const done = await ui.screen('f to filter: done')
      await ui.press('f')
      const errors = await ui.screen('f to filter: error')
      expect(overview).toContain('1 skipped')
      expect(overview).toContain(ending === 'completed' ? '2/9 done' : '0/9 done')
      expect(overview).toContain(ending === 'completed' ? '6 failed' : '8 failed')
      expect(errors).toContain(ending === 'completed' ? '6 agent(s)' : '8 agent(s)')
      expect(errors).not.toContain('Omitted')
      expect(done).not.toContain('Omitted')
      for (const label of ['Exception', 'Interrupt', 'Message only', 'Other cause', 'Blocked', 'No reason']) {
        expect(errors).toContain(figures.cross + ' ' + label)
      }
      expect(errors).toContain('AbortError: user-retry')
      for (const label of ['Active at close', 'Queued at close']) {
        expect(ending === 'completed' ? done : errors).toContain(label)
      }
    },
  )

  test(name + ' displays workflow elapsed time once and freezes it at the run end', async () => {
    const { task } = workflow('main', Date.now() - 180_000)
    const other = workflow('other', 1)
    using ui = await panel(command, task, other.task)
    await ui.screen(list)
    await ui.press(enter)
    const active = await ui.screen('Ungrouped')
    ui.replace({
      ...task, status: 'completed', endTime: task.startTime + 83_000,
      abortController: undefined, agentControllers: undefined,
      workflowProgress: settleWorkflowProgress(task.workflowProgress, 'completed'),
    }, other.task)
    const completed = await ui.screen('completed')
    expect(completed).toMatch(/0 tools\s+·\s+1m 23s\b/)
    expect(active).toMatch(/0 tools\s+·\s+\d+m \d+s\b/)
    await ui.press(enter)
    expect(await ui.screen('filter: all')).toMatch(/0 tools\s+·\s+1m 23s\b/)
  })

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

  test(name + ' keeps the interrupt request visible when the member leaves the running filter', async () => {
    const { task, first, second, a, b, root } = workflow('main', 2)
    const other = workflow('other', 1)
    using ui = await panel(command, task, other.task)
    await ui.openFirst()
    // The harness unregisters the controller before the error row is published.
    const unregister = mock(() => task.agentControllers!.delete('run-main-1'))
    a.signal.addEventListener('abort', unregister)
    await ui.press('r')
    expect(a.signal.reason?.message).toBe('user-retry')
    const sent = await ui.screen('Interrupt requested for First')
    expect(sent).toContain(interruptGuidance)
    expect(sent).not.toContain('r to request an interrupt')

    ui.replace({
      ...task,
      workflowProgress: [{ ...first, state: 'error', error: 'Worker stopped' }, second],
    }, other.task)
    const filtered = await ui.screen('1 agent(s), filter: running')
    expect(filtered).toContain('Interrupt requested for First')
    expect(filtered).toContain(interruptGuidance)
    expect(filtered).not.toContain('x to stop')
    await ui.press('r', 'x')
    expect(unregister).toHaveBeenCalledTimes(1)
    expect([root, b, other.root].some(c => c.signal.aborted)).toBe(false)
    await ui.press(enter)
    expect(await ui.screen('id beta')).not.toContain('Interrupt requested')
    await ui.press('x')
    expect(b.signal.reason?.message).toBe('user-skip')
    expect(root.signal.aborted || other.root.signal.aborted).toBe(false)
    expect(ui.notify).not.toHaveBeenCalled()
  })

  test(name + ' rejects a late interrupt request when the selected controller changes', async () => {
    const { task, a, b, root } = workflow('main', 2)
    const other = workflow('other', 1)
    using ui = await panel(command, task, other.task)
    await ui.openFirst()
    const replacement = new AbortController()
    task.agentControllers!.set('run-main-1', replacement)
    await ui.press('r')
    const rejected = await ui.screen('agent(s), filter: running')
    expect(rejected).toContain('Interrupt request not sent')
    expect(rejected).not.toContain('Interrupt requested')
    expect(rejected).not.toContain('x to stop')
    await ui.press('r', 'x')
    expect([a, replacement, b, root, other.root].some(c => c.signal.aborted)).toBe(false)
    expect(ui.notify).not.toHaveBeenCalled()
    await ui.press(enter)
    expect(await ui.screen('id alpha')).not.toContain('Interrupt request not sent')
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
    expect(frame).not.toContain('r to request an interrupt')
    task.agentControllers!.set('run-main-1', a)
    ui.replace({ ...task, workflowProgress: [{ ...queued, startedAt: 101, state: 'progress' }, second] }, other.task)
    const active = await ui.screen('x to skip agent')
    expect(active).not.toContain('Press x to stop')
    expect(active).not.toContain('r to restart')
    expect(active).toContain('r to request an interrupt')
    expect(active).toContain(interruptGuidance)
    expect(active).not.toContain('Interrupt requested')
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

test('a refused interrupt request never claims the agent was interrupted', async () => {
  const { task, a, b, root } = workflow('main', 1)
  const refuse = mock(() => false)
  using ui = await panel(async done => (
    <WorkflowDetailDialog workflow={task} onDone={done} onRetryAgent={refuse} />
  ), task)
  await ui.screen('Ungrouped')
  await ui.press(enter, enter)
  await ui.screen('id alpha')
  await ui.press('r')
  expect(refuse).toHaveBeenCalledWith('run-main-1')
  expect(await ui.screen('Interrupt request not sent')).not.toContain('Interrupt requested')
  expect([root, a, b].some(c => c.signal.aborted)).toBe(false)
  expect(ui.notify).not.toHaveBeenCalled()
})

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
