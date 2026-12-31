import { feature } from 'bun:bundle'
import { expect, mock, spyOn, test } from 'bun:test'
import { ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import * as state from '../../bootstrap/state.js'
import * as runtime from '../../proactive/runtime.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { registerForeground, spawnShellTask, unregisterForeground } from '../../tasks/LocalShellTask/LocalShellTask.js'
import type { LocalCommandCall, LocalJSXCommandContext } from '../../types/command.js'
import { asSessionId } from '../../types/ids.js'
import * as hooks from '../../utils/hooks.js'
import { resetCommandQueue } from '../../utils/messageQueueManager.js'
import { createUserMessage } from '../../utils/messages.js'
import * as plans from '../../utils/plans.js'
import * as start from '../../utils/sessionStart.js'
import * as storage from '../../utils/sessionStorage.js'
import * as settings from '../../utils/settings/settings.js'
import * as shell from '../../utils/Shell.js'
import { createAbortedCommand, wrapSpawn } from '../../utils/ShellCommand.js'
import { _clearOutputsForTest, getTaskOutputPath } from '../../utils/task/diskOutput.js'
import { TaskOutput } from '../../utils/task/TaskOutput.js'
import * as worktree from '../../utils/worktree.js'
import * as caches from './caches.js'
import clear from './index.js'

async function runClear(call: LocalCommandCall) {
  using initial = spyOn(settings, 'getInitialSettings').mockReturnValue({})
  using preferences = spyOn(settings, 'getSettingsWithErrors')
    .mockReturnValue({ settings: {}, errors: [] })
  using end = spyOn(hooks, 'executeSessionEndHooks').mockResolvedValue(undefined)
  using begin = spyOn(start, 'processSessionStartHooks').mockResolvedValue([])
  using clearCaches = spyOn(caches, 'clearSessionCaches').mockImplementation(() => {})
  using clearPlans = spyOn(plans, 'clearAllPlanSlugs').mockImplementation(() => {})
  using clearMetadata = spyOn(storage, 'clearSessionMetadata').mockImplementation(() => {})
  using reset = spyOn(storage, 'resetSessionFilePointer').mockResolvedValue(undefined)
  using regenerate = spyOn(state, 'regenerateSessionId').mockReturnValue(asSessionId('new-session'))
  using setCwd = spyOn(shell, 'setCwd').mockImplementation(() => {})
  using current = spyOn(worktree, 'getCurrentWorktreeSession').mockReturnValue(null)
  const tools = createToolUseContext(getDefaultAppState(), { isNonInteractiveSession: false })
  const setMessages = mock<LocalJSXCommandContext['setMessages']>(update => {
    context.messages = update(context.messages)
  })
  const context: LocalJSXCommandContext = {
    ...tools,
    messages: [createUserMessage({ content: 'old conversation' })],
    options: { ...tools.options, theme: 'dark', ideInstallationStatus: null },
    setMessages,
    onChangeAPIKey: mock(),
  }
  context.readFileState.set('old.txt', {
    content: 'old', timestamp: 0, offset: undefined, limit: undefined,
  })

  const result = await call('', context)

  expect(result).toEqual({ type: 'text', value: '' })
  expect(context.messages).toEqual([])
  expect(context.readFileState.size).toBe(0)
  expect(end).toHaveBeenCalledWith('clear', expect.anything())
  expect(clearCaches).toHaveBeenCalledTimes(1)
  expect(clearMetadata).toHaveBeenCalledTimes(1)
  expect(regenerate).toHaveBeenCalledWith({ setCurrentAsParent: true })
  expect(reset).toHaveBeenCalledTimes(1)
  expect(begin).toHaveBeenCalledWith('clear')
  return setMessages
}

// Bun folds feature() at import time. Keep the command and its conversation
// logic together while sharing the runner's mocked session and hook modules.
async function buildProactiveClear(): Promise<typeof import('./clear.js')> {
  const { outputs } = await Bun.build({
    entrypoints: [join(import.meta.dir, 'clear.ts')],
    target: 'bun',
    features: ['PROACTIVE'],
    plugins: [{
      name: 'external-command-dependencies',
      setup(build) {
        build.onResolve({ filter: /^\.\.\/|^\.\/caches\.js$/ }, ({ path, resolveDir }) => ({
          path: Bun.resolveSync(path, resolveDir),
          external: true,
        }))
      },
    }],
  })
  const url = URL.createObjectURL(outputs[0]!)
  try {
    return await import(url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

const registered = await clear.load()
const proactive = feature('PROACTIVE') || feature('KAIROS')
  ? registered
  : await buildProactiveClear()

test('/clear drops foreground locations and retains the original background shell receipt', async () => {
  const session = state.getSessionId()
  const project = state.getSessionProjectDir()
  const input = { command: 'fixture', description: 'test task' }
  const child = Object.defineProperties(new ChildProcess(), {
    stdout: { value: null },
    stderr: { value: null },
    pid: { value: undefined },
  })
  const output = new TaskOutput('background-id', null)
  const command = wrapSpawn(child, new AbortController().signal, 10000, output)
  try {
    await runClear(async (args, context) => {
      const foreground = registerForeground({ ...input, shellCommand: createAbortedCommand() }, context.setAppState)
      const ended = registerForeground({ ...input, shellCommand: createAbortedCommand() }, context.setAppState)
      const oldPath = getTaskOutputPath(foreground)
      const endedPath = getTaskOutputPath(ended)
      unregisterForeground(ended, context.setAppState)
      const handle = await spawnShellTask({ ...input, shellCommand: command }, context)
      try {
        const result = await registered.call(args, context)
        state.switchSession(asSessionId('new-session'))
        expect(context.getAppState().tasks[foreground]).toBeUndefined()
        expect(getTaskOutputPath(foreground)).not.toBe(oldPath)
        expect(getTaskOutputPath(ended)).not.toBe(endedPath)
        expect(context.getAppState().tasks[handle.taskId]?.outputFile).toBe(output.path)
        expect(getTaskOutputPath(handle.taskId)).toBe(output.path)
        return result
      } finally {
        handle.cleanup?.()
      }
    })
  } finally {
    child.emit('exit', 0, null)
    await command.result
    await Bun.sleep(0)
    command.cleanup()
    await _clearOutputsForTest()
    resetCommandQueue()
    state.switchSession(session, project)
  }
})

test('/clear tolerates a missing runtime in a proactive build', async () => {
  expect(runtime.proactiveModule).toBeNull()
  await runClear(proactive.call)
})

test('/clear unblocks enabled proactive ticks only after removing the old messages', async () => {
  const original = { ...runtime }
  const setContextBlocked = mock<(blocked: boolean) => void>()
  mock.module('../../proactive/runtime.js', () => ({
    ...original,
    proactiveModule: { setContextBlocked },
  }))
  try {
    if (registered !== proactive) {
      await runClear(registered.call)
      expect(setContextBlocked).not.toHaveBeenCalled()
    }
    const setMessages = await runClear(proactive.call)
    expect(setContextBlocked.mock.calls).toEqual([[false]])
    expect(setContextBlocked.mock.invocationCallOrder[0])
      .toBeGreaterThan(setMessages.mock.invocationCallOrder[0]!)
  } finally {
    mock.module('../../proactive/runtime.js', () => original)
  }
})
