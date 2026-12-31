import '../../../preload.ts'
import { feature } from 'bun:bundle'
import { afterEach, expect, mock, spyOn, test, vi } from 'bun:test'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import * as tasks from '../../hooks/useTasksV2.js'
import instances from '../../ink/instances.js'
import reconciler from '../../ink/reconciler.js'
import { createRoot } from '../../ink/root.js'
import * as runtime from '../../proactive/runtime.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import * as config from '../../utils/config.js'
import * as fullscreen from '../../utils/fullscreen.js'
import * as settings from '../../utils/settings/settings.js'

// The ordinary test build folds away both countdown branches. Compile only
// the gated child before loading the parent, sharing its Ink and React modules.
if (!feature('PROACTIVE') && !feature('KAIROS')) {
  const entrypoint = Bun.resolveSync('./PromptInputFooterLeftSide.js', import.meta.dir)
  const { outputs } = await Bun.build({
    entrypoints: [entrypoint],
    target: 'bun',
    external: ['*'],
    features: ['KAIROS'],
    sourcemap: 'inline',
  })
  const [output] = outputs
  if (!output) throw new Error('Missing KAIROS prompt footer build')
  const contents = await output.text()
  Bun.plugin({
    name: 'kairos-prompt-footer',
    setup(plugin) {
      plugin.module(entrypoint, () => ({ loader: 'js', contents }))
    },
  })
}
const { default: PromptInputFooter } = await import('./PromptInputFooter.js')

afterEach(() => {
  vi.useRealTimers()
  mock.restore()
})

test('the prompt footer resumes the latest countdown after paste and restores the loading hint on cancellation', async () => {
  spyOn(config, 'getGlobalConfig').mockReturnValue({
    ...config.DEFAULT_GLOBAL_CONFIG, prStatusFooterEnabled: false,
  })
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(fullscreen, 'isFullscreenEnvEnabled').mockReturnValue(true)
  spyOn(tasks, 'useTasksV2').mockReturnValue(undefined)
  const store = createStore(getDefaultAppState())
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let frame = ''
  stdout.setEncoding('utf8').on('data', (chunk: string) => {
    frame = Bun.stripANSI(chunk).trim()
  })
  const root = await createRoot({ stdin, stdout, stderr: stdout, patchConsole: false, exitOnCtrlC: false })
  const original = { ...runtime }
  const listeners = new Set<() => void>()
  let tick: number | null = null
  const clock = {
    getNextTickAt: () => tick,
    subscribeToProactiveChanges(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  async function schedule(next: number | null) {
    tick = next
    reconciler.flushSyncFromReconciler(() => listeners.forEach(listener => listener()))
    await setImmediate()
  }
  async function render(isPasting: boolean) {
    root.render(
      <AppStoreContext.Provider value={store}>
        <PromptInputFooter
          apiKeyStatus="valid" debug={false} exitMessage={{ show: false }} vimMode={undefined}
          mode="prompt" autoUpdaterResult={null} isAutoUpdating={false} verbose={false}
          onAutoUpdaterResult={mock()} onChangeIsUpdating={mock()} suggestions={[]} selectedSuggestion={0}
          toolPermissionContext={store.getState().toolPermissionContext} helpOpen={false} suppressHint={false}
          isLoading tasksSelected={false} teamsSelected={false} bridgeSelected={false} tmuxSelected={false}
          ideSelection={undefined} isPasting={isPasting} messages={[]} isSearching={false}
          historyQuery="" setHistoryQuery={mock()} historyFailedMatch={false}
        />
      </AppStoreContext.Provider>,
    )
    await setImmediate()
  }
  function read() {
    frame = ''
    instances.get(stdout)?.onRender()
    return frame
  }
  try {
    vi.useFakeTimers({ now: 10_000 })
    mock.module('../../proactive/runtime.js', () => ({ ...original, proactiveModule: clock }))
    await render(false)
    expect(read()).toBe('esc to interrupt')
    await schedule(Date.now() + 59_500)
    expect(read()).toBe('waiting 1m')
    reconciler.flushSyncFromReconciler(() => vi.advanceTimersByTime(1000))
    expect(read()).toBe('waiting 59s')
    await render(true)
    expect(read()).toBe('Pasting text…')
    expect(listeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    await schedule(Date.now() + 2100)
    await render(false)
    expect(read()).toBe('waiting 3s')
    expect(vi.getTimerCount()).toBe(1)
    await schedule(null)
    expect(read()).toBe('esc to interrupt')
    expect(vi.getTimerCount()).toBe(0)
    await schedule(Date.now() + 5000)
    expect(read()).toBe('waiting 5s')
  } finally {
    try {
      root.unmount()
      await root.waitUntilExit()
    } finally {
      mock.module('../../proactive/runtime.js', () => original)
      stdin.destroy()
      stdout.destroy()
    }
  }
  expect(listeners.size).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
})
