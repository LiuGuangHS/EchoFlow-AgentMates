import { expect, mock, test } from 'bun:test'
import React from 'react'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { call as tasks } from '../../commands/tasks/tasks.js'
import { call as workflows } from '../../commands/workflows/workflows.js'
import { TerminalSizeContext } from '../../ink/components/TerminalSizeContext.js'
import { renderToScreen } from '../../ink/render-to-screen.js'
import { cellAtIndex } from '../../ink/screen.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import { createTaskStateBase } from '../../Task.js'
import { registerWorkflowTask } from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import type { MonitorMcpTaskState, TaskState } from '../../tasks/types.js'
import type { LocalJSXCommandContext } from '../../types/command.js'
import { BackgroundTasksDialog } from './BackgroundTasksDialog.js'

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
