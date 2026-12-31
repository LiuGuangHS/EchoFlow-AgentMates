import { PRODUCT_NAME } from '../../utils/productIdentity.generated.js'
import figures from 'figures'
import React, { useCallback, useMemo, useState } from 'react'
import type { LocalJSXCommandContext } from '../../commands.js'
import { Byline } from '../../components/design-system/Byline.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import {
  getTaskStatusColor,
  getTaskStatusIcon,
} from '../../components/tasks/taskStatusUtils.js'
import {
  matchesWorkflow,
  WorkflowDetailDialog,
  workflowTarget,
} from '../../components/tasks/WorkflowDetailDialog.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { Box, Text } from '../../ink.js'
import { useAppStateMaybeOutsideOfProvider } from '../../state/AppState.js'
import {
  buildResumePrompt,
  killWorkflowTask,
  pauseWorkflowTask,
  retryWorkflowAgent,
  skipWorkflowAgent,
} from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { saveWorkflowScript } from '../../utils/workflows/save.js'

/**
 * `/workflows` — list this session's dynamic workflow runs and open one.
 *
 * Separate from `/tasks` on purpose: a workflow's interesting state is its
 * phase/agent tree, which the generic background-task list cannot show, and
 * during a large run the workflow rows would bury every other task.
 */
export async function call(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
): Promise<React.ReactNode> {
  return <WorkflowsDialog toolUseContext={context} onDone={onDone} />
}

function WorkflowsDialog({
  toolUseContext,
  onDone,
}: {
  toolUseContext: LocalJSXCommandContext
  onDone: LocalJSXCommandOnDone
}): React.ReactNode {
  const appState = toolUseContext.getAppState()
  const tasks = useAppStateMaybeOutsideOfProvider(state => state.tasks) ?? appState.tasks
  const setAppState = toolUseContext.setAppState
  const [showDetail, setShowDetail] = useState(false)
  const [saveScope, setSaveScope] = useState<'user' | 'project' | null>(null)

  const runs = useMemo(() => {
    const all = Object.values(tasks ?? {}).filter(
      task => task.type === 'local_workflow',
    )
    // Newest first: during a long session the run you just started is the one
    // you came here to watch.
    return [...all].sort((a, b) => b.startTime - a.startTime)
  }, [tasks])

  const [focus, setFocus] = useState<ReturnType<typeof workflowTarget> | undefined>(
    () => runs[0] && workflowTarget(runs[0]),
  )
  const cursor = focus ? runs.findIndex(run => matchesWorkflow(run, focus)) : -1
  const focused = runs[cursor]
  const selected = showDetail && focused
  if (focus && !focused) {
    setFocus(undefined)
    setShowDetail(false)
  }

  const close = useCallback(() => onDone(), [onDone])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (selected) return
      const key = event.key
      if (key === 'up' || key === 'down') {
        event.preventDefault()
        const next = key === 'up' ? Math.max(0, cursor - 1) : Math.min(runs.length - 1, cursor + 1)
        const run = runs[next]
        if (run) setFocus(workflowTarget(run))
        return
      }
      if (key === 'return' || key === 'right') {
        event.preventDefault()
        if (focused) setShowDetail(true)
        return
      }
      if (!focused && (key === 'x' || key === 'r')) {
        event.preventDefault()
        return
      }
      if (key === 'x' && focused?.status === 'running') {
        event.preventDefault()
        const current = toolUseContext.getAppState().tasks[focused.id]
        if (matchesWorkflow(current, focused) && current.status === 'running') {
          killWorkflowTask(focused.id, setAppState)
        }
        return
      }
      if (key === 'escape' || key === 'left' || key === ' ') {
        event.preventDefault()
        close()
      }
    },
    [close, cursor, focused, runs, selected, setAppState, toolUseContext],
  )

  if (selected) {
    return (
      <WorkflowDetailDialog
        workflow={selected}
        getAppState={toolUseContext.getAppState}
        onDone={close}
        onBack={() => setShowDetail(false)}
        onKill={
          selected.status === 'running'
            ? () => killWorkflowTask(selected.id, setAppState)
            : undefined
        }
        onPause={
          selected.status === 'running'
            ? () => {
                if (pauseWorkflowTask(selected.id, setAppState)) {
                  onDone(buildResumePrompt(selected), {
                    display: 'system',
                  })
                }
              }
            : undefined
        }
        onSkipAgent={
          selected.status === 'running'
            ? key => skipWorkflowAgent(selected.id, key, setAppState)
            : undefined
        }
        onRetryAgent={
          selected.status === 'running'
            ? key => retryWorkflowAgent(selected.id, key, setAppState)
            : undefined
        }
        ultracode={appState.ultracode === true}
        saveScope={saveScope}
        onToggleSaveScope={() =>
          setSaveScope(prev =>
            prev === null ? 'project' : prev === 'project' ? 'user' : 'project',
          )
        }
        onSave={async () => {
          const scope = saveScope ?? 'project'
          const result = await saveWorkflowScript({
            script: selected.script,
            scope,
          })
          onDone(
            'error' in result
              ? `Could not save workflow: ${result.error}`
              : `Saved /${result.name} to ${result.filePath}`,
            { display: 'system' },
          )
        }}
      />
    )
  }

  return (
    <Box flexDirection="column" tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="permission"
        paddingX={1}
      >
        <Text bold>Dynamic workflows</Text>
        {runs.length === 0 ? (
          <Text dimColor>
            No workflow runs in this session. Ask {PRODUCT_NAME} to &quot;use a
            workflow&quot;, or run a saved one with /&lt;name&gt;.
          </Text>
        ) : (
          runs.map((run, index) => {
            const isSelected = index === cursor
            return (
              <Box key={run.id}>
                <Text color={isSelected ? 'permission' : undefined}>
                  {`${isSelected ? figures.pointer : ' '} `}
                </Text>
                <Text color={getTaskStatusColor(run.status)}>
                  {getTaskStatusIcon(run.status)}
                </Text>
                <Text>{` ${run.workflowName ?? 'workflow'}`}</Text>
                <Text dimColor>
                  {`  ${run.agentCount} agents · ${run.totalTokens} tok · ${run.status}`}
                </Text>
              </Box>
            )
          })
        )}
      </Box>
      <Byline>
        <KeyboardShortcutHint shortcut="↑/↓" action="select" />
        <KeyboardShortcutHint shortcut="Enter" action="open" />
        {focused?.status === 'running' ? (
          <KeyboardShortcutHint shortcut="x" action="stop" />
        ) : null}
        <KeyboardShortcutHint shortcut="Esc" action="close" />
      </Byline>
    </Box>
  )
}
