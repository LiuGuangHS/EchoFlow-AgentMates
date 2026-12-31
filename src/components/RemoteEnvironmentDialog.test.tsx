import '../../preload.ts'
import { expect, mock, spyOn, test } from 'bun:test'
import { deepStrictEqual } from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import React from 'react'
import { call } from '../commands/remote-env/remote-env.js'
import reconciler from '../ink/reconciler.js'
import { createRoot } from '../ink/root.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as settings from '../utils/settings/settings.js'
import { withTimeout } from '../utils/sleep.js'
import * as selection from '../utils/teleport/environmentSelection.js'
import type { EnvironmentResource } from '../utils/teleport/environments.js'

function environment(id: string): EnvironmentResource {
  return {
    environment_id: id, name: 'Workspace ' + id, kind: 'byoc',
    created_at: '2026-01-01T00:00:00Z', state: 'active',
  }
}

test.each(['success', 'failure'])('remote environment selection reports the actual local settings write (%s)', async mode => {
  const current = environment('first')
  using read = spyOn(selection, 'getEnvironmentSelectionInfo').mockResolvedValue({
    availableEnvironments: [current, environment('second')],
    selectedEnvironment: current,
    selectedEnvironmentSource: 'projectSettings',
  })
  using write = spyOn(settings, 'updateSettingsForSource').mockReturnValue({
    error: mode === 'failure' ? new Error('Settings are read-only') : null,
  })
  const completed = Promise.withResolvers<string | undefined>()
  const done = mock((message?: string) => completed.resolve(message))
  const ready = Promise.withResolvers<string>()
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} })
  const stdout = Object.assign(new PassThrough(), { columns: 128, rows: 36, isTTY: false })
  stdout.setEncoding('utf8').on('data', (chunk: string) => {
    const frame = Bun.stripANSI(chunk)
    if (frame.includes('Workspace second')) ready.resolve(frame)
  })
  const panel = await createRoot({ stdin, stdout, stderr: stdout, exitOnCtrlC: false, patchConsole: false })
  try {
    panel.render(
      <AppStoreContext.Provider value={createStore(getDefaultAppState())}>
        {await call(done)}
      </AppStoreContext.Provider>,
    )
    const frame = await withTimeout(ready.promise, 1500, 'Environment choices did not render')
    expect(frame).toContain('Workspace first (from project settings)')
    expect(done).not.toHaveBeenCalled()
    reconciler.flushPassiveEffects()
    stdin.write('2')
    const message = await withTimeout(completed.promise, 1500, 'The selection did not finish')
    const result = Bun.stripANSI(message ?? '')
    expect(read).toHaveBeenCalledTimes(1)
    deepStrictEqual(write.mock.calls, [['localSettings', { remote: { defaultEnvironmentId: 'second' } }]])
    expect(done).toHaveBeenCalledTimes(1)
    if (mode === 'failure') {
      expect(result).toBe('Error: Failed to set default remote environment: Settings are read-only')
      expect(result).not.toContain('Set default remote environment to')
    } else {
      expect(result).toBe('Set default remote environment to Workspace second (second)')
    }
  } finally {
    try {
      panel.unmount()
      await panel.waitUntilExit()
    } finally {
      stdin.destroy()
      stdout.destroy()
    }
  }
})
