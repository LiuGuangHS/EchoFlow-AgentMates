import { feature } from 'bun:bundle'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { renderTestTerminal } from '../../tests/fixtures/terminal.js'
import * as bootstrap from '../bootstrap/state.js'
import * as envLess from '../bridge/envLessBridgeConfig.js'
import * as bridge from '../bridge/initReplBridge.js'
import type { ReplBridgeHandle } from '../bridge/replBridge.js'
import * as activeBridge from '../bridge/replBridgeHandle.js'
import * as notifications from '../context/notifications.js'
import * as suggestions from '../services/PromptSuggestion/promptSuggestion.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import type { Message } from '../types/message.js'
import { createUserMessage } from '../utils/messages.js'
import * as settings from '../utils/settings/settings.js'
import { withTimeout } from '../utils/sleep.js'
import * as thinking from '../utils/thinking.js'

// Bun folds feature() at load time. Compile only the hook in builds that omit
// bridge support, keeping its existing React imports and the real app store.
const compileBridge = feature('BRIDGE_MODE') ? false : true
const supportsKairos = feature('KAIROS') ? true : compileBridge
if (compileBridge) {
  const entrypoint = Bun.resolveSync('./useReplBridge.js', import.meta.dir)
  const build = await Bun.build({
    entrypoints: [entrypoint],
    target: 'bun',
    external: ['*'],
    features: ['BRIDGE_MODE', 'KAIROS', 'TRANSCRIPT_CLASSIFIER'],
    sourcemap: 'inline',
  })
  const contents = await build.outputs[0]!.text()
  Bun.plugin({
    name: 'repl-bridge-test-build',
    setup(plugin) {
      plugin.module(entrypoint, () => ({ loader: 'js', contents }))
    },
  })
}
const { useReplBridge } = await import('./useReplBridge.js')

afterEach(() => mock.restore())

function mountBridge(kairosEnabled: boolean, replBridgeEnabled = true) {
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(thinking, 'shouldEnableThinkingByDefault').mockReturnValue(false)
  spyOn(suggestions, 'shouldEnablePromptSuggestion').mockReturnValue(false)
  const store = createStore<AppState>({
    ...getDefaultAppState(), kairosEnabled, replBridgeEnabled, replBridgeInitialName: 'fixture',
  })
  const controller = new AbortController()
  const history = [createUserMessage({ content: 'start here' })]
  const started = Promise.withResolvers<bridge.InitBridgeOptions>()
  const pending = Promise.withResolvers<ReplBridgeHandle | null>()
  const init = spyOn(bridge, 'initReplBridge').mockImplementation((options = {}) => {
    started.resolve(options)
    return pending.promise
  })
  const upgrade = spyOn(envLess, 'shouldShowAppUpgradeMessage').mockResolvedValue(true)
  const publish = spyOn(activeBridge, 'setReplBridgeHandle').mockImplementation(() => {})
  const activate = spyOn(bootstrap, 'setReplBridgeActive').mockImplementation(() => {})
  const notify = mock()
  spyOn(notifications, 'useNotifications').mockReturnValue({
    addNotification: notify, removeNotification: mock(),
  })
  const setMessages = mock<React.Dispatch<React.SetStateAction<Message[]>>>()
  function Repl() {
    useReplBridge(history, setMessages, { current: controller }, [], 'fixture')
    return null
  }
  const view = renderTestTerminal(
    <AppStoreContext.Provider value={store}><Repl /></AppStoreContext.Provider>,
  )
  return {
    view, store, controller, history, pending, init, upgrade, publish, activate, notify, setMessages,
    options: () => withTimeout(started.promise, 2000, 'REPL bridge did not initialize'),
  }
}

function bridgeHandle(): ReplBridgeHandle {
  return {
    environmentId: 'env',
    bridgeSessionId: 'session_fixture',
    sessionIngressUrl: 'https://bridge.invalid',
    writeMessages: mock(),
    writeSdkMessages: mock(),
    sendControlRequest: mock(),
    sendControlResponse: mock(),
    sendControlCancelRequest: mock(),
    sendResult: mock(),
    teardown: mock(async () => {}),
  }
}

test('a disabled bridge never starts a session even with a verified assistant', async () => {
  const repl = mountBridge(true, false)
  await using view = repl.view
  await setImmediate()
  expect(repl.init).not.toHaveBeenCalled()
  expect(repl.publish).not.toHaveBeenCalled()
  expect(repl.store.getState().replBridgeConnected).toBe(false)
})

test.each(['verified', 'denied'])('the %s assistant state controls both session lifetime and worker label', async state => {
  const verified = state === 'verified'
  const perpetual = supportsKairos && verified
  const repl = mountBridge(!verified)
  const handle = bridgeHandle()
  {
    await using view = repl.view
    // Entitlement resolution can finish while the bridge dependencies load.
    repl.store.setState(prev => ({ ...prev, kairosEnabled: verified }))
    const options = await repl.options()
    expect(options).toMatchObject({
      initialName: 'fixture', initialMessages: repl.history, kairosEnabled: perpetual, perpetual,
    })
    repl.pending.resolve(handle)
    await setImmediate()
    expect(repl.init).toHaveBeenCalledTimes(1)
    expect(repl.publish).toHaveBeenCalledWith(handle)
    expect(repl.activate).toHaveBeenCalledWith(true)
    expect(repl.store.getState()).toMatchObject({
      replBridgeConnected: true, replBridgeSessionId: 'session_fixture',
      replBridgeEnvironmentId: 'env', replBridgePermissionCallbacks: expect.any(Object),
    })
    expect(repl.upgrade).toHaveBeenCalledTimes(perpetual ? 0 : 1)
    const [append] = repl.setMessages.mock.calls[0]!
    if (typeof append !== 'function') throw new Error('Expected an append-only status update')
    expect(append(repl.history)).toEqual([
      ...repl.history,
      expect.objectContaining({
        subtype: 'bridge_status',
        url: repl.store.getState().replBridgeSessionUrl,
        upgradeNudge: perpetual ? undefined : expect.stringContaining('upgrade'),
      }),
    ])
    options.onInterrupt?.()
    expect(repl.controller.signal.aborted).toBe(true)
  }
  expect(handle.teardown).toHaveBeenCalledTimes(1)
  expect(repl.publish).toHaveBeenLastCalledWith(null)
  expect(repl.activate).toHaveBeenLastCalledWith(false)
  expect(repl.store.getState().replBridgePermissionCallbacks).toBeUndefined()
})

test('cancelling during initialization drops late state updates and closes the returned handle', async () => {
  const repl = mountBridge(true)
  let options: bridge.InitBridgeOptions
  {
    await using view = repl.view
    options = await repl.options()
  }
  const handle = bridgeHandle()
  options.onStateChange?.('failed', '/login')
  repl.pending.resolve(handle)
  await setImmediate()
  expect(handle.teardown).toHaveBeenCalledTimes(1)
  expect(repl.publish).not.toHaveBeenCalled()
  expect(repl.notify).not.toHaveBeenCalled()
  expect(repl.setMessages).not.toHaveBeenCalled()
  expect(repl.store.getState().replBridgeError).toBeUndefined()
  expect(repl.store.getState().replBridgeConnected).toBe(false)
})

test('a failed precondition preserves the login hint through a null initialization result', async () => {
  const repl = mountBridge(false)
  await using view = repl.view
  const options = await repl.options()
  options.onStateChange?.('failed', '/login')
  repl.pending.resolve(null)
  await setImmediate()
  expect(repl.store.getState().replBridgeError).toBe('/login')
  expect(repl.store.getState().replBridgeConnected).toBe(false)
  expect(repl.notify).toHaveBeenCalledTimes(1)
  expect(repl.publish).not.toHaveBeenCalled()
  expect(repl.setMessages).not.toHaveBeenCalled()
})
