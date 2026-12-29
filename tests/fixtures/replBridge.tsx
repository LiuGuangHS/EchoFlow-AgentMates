import { feature } from 'bun:bundle'
import { spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import React from 'react'
import * as config from '../../src/bridge/bridgeConfig.js'
import * as enabled from '../../src/bridge/bridgeEnabled.js'
import * as envLess from '../../src/bridge/envLessBridgeConfig.js'
import { initReplBridge } from '../../src/bridge/initReplBridge.js'
import * as direct from '../../src/bridge/remoteBridgeCore.js'
import * as environment from '../../src/bridge/replBridge.js'
import { call } from '../../src/commands/bridge/bridge.js'
import * as callout from '../../src/components/RemoteCallout.js'
import { useReplBridge } from '../../src/hooks/useReplBridge.js'
import * as oauth from '../../src/services/oauth/client.js'
import * as policy from '../../src/services/policyLimits/index.js'
import { AppStoreContext, getDefaultAppState } from '../../src/state/AppState.js'
import { createStore } from '../../src/state/store.js'
import * as git from '../../src/utils/git.js'
import { withTimeout } from '../../src/utils/sleep.js'
import { renderTestTerminal } from './terminal.js'
import { createToolUseContext } from './toolUseContext.js'

if (!feature('BRIDGE_MODE') || !feature('KAIROS')) throw new Error('Bridge fixture flags missing')
using access = spyOn(config, 'getBridgeAccessToken').mockReturnValue('fixture')
using override = spyOn(config, 'getBridgeTokenOverride').mockReturnValue('fixture')
using base = spyOn(config, 'getBridgeBaseUrl').mockReturnValue('https://bridge.invalid')
using org = spyOn(oauth, 'getOrganizationUUID').mockResolvedValue('org')
using limits = spyOn(policy, 'waitForPolicyLimitsToLoad').mockResolvedValue(undefined)
using allowed = spyOn(policy, 'isPolicyAllowed').mockReturnValue(true)
using entitled = spyOn(enabled, 'isBridgeEnabledBlocking').mockResolvedValue(true)
using reason = spyOn(enabled, 'getBridgeDisabledReason').mockResolvedValue(null)
using show = spyOn(callout, 'shouldShowRemoteCallout').mockReturnValue(false)
using branch = spyOn(git, 'getBranch').mockResolvedValue('main')
using remote = spyOn(git, 'getRemoteUrl').mockResolvedValue(null)
using v2 = spyOn(enabled, 'isEnvLessBridgeEnabled')
using checkV1 = spyOn(enabled, 'checkBridgeMinVersion').mockReturnValue(null)
using checkV2 = spyOn(envLess, 'checkEnvLessBridgeMinVersion').mockResolvedValue(null)
using register = spyOn(environment, 'initBridgeCore').mockResolvedValue(null)
using connect = spyOn(direct, 'initEnvLessBridgeCore').mockResolvedValue(null)

function Repl() {
  useReplBridge([], () => {}, React.useRef(null), [], 'fixture')
  return null
}

async function runCommand(kairosEnabled: boolean) {
  const state = { ...getDefaultAppState(), kairosEnabled }
  const store = createStore(state)
  const tools = createToolUseContext(state)
  const done = Promise.withResolvers<string>()
  const panel = await call(message => done.resolve(message ?? ''), {
    ...tools,
    options: { ...tools.options, theme: 'dark', ideInstallationStatus: null },
    onChangeAPIKey: () => {},
    setMessages: () => {},
  }, 'fixture')
  await using view = renderTestTerminal(
    <AppStoreContext.Provider value={store}>{panel}<Repl /></AppStoreContext.Provider>,
  )
  const result = await withTimeout(done.promise, 2000, 'command did not finish')
  if (store.getState().replBridgeEnabled) {
    // Each fake transport returns null after capturing its initial parameters.
    const finished = Promise.withResolvers<void>()
    const unsubscribe = store.subscribe(() => {
      if (store.getState().replBridgeError) finished.resolve()
    })
    try {
      if (!store.getState().replBridgeError) {
        await withTimeout(finished.promise, 2000, 'bridge did not start')
      }
    } finally {
      unsubscribe()
    }
  }
  return result
}

v2.mockReturnValue(true)
allowed.mockReturnValue(false)
assert.match(await runCommand(true), /disabled by your organization/)
assert.equal(register.mock.calls.length + connect.mock.calls.length, 0)
allowed.mockReturnValue(true)
assert.match(await runCommand(false), /connecting/)
assert.equal(checkV2.mock.calls.length, 2)
assert.equal(connect.mock.calls.length, 1)
assert.equal(register.mock.calls.length, 0)
assert.match(await runCommand(true), /connecting/)
assert.equal(checkV1.mock.calls.length, 2)
assert.equal(register.mock.calls[0][0].workerType, 'claude_code_assistant')
assert.equal(register.mock.calls[0][0].perpetual, true)

v2.mockReturnValue(false)
await runCommand(false)
assert.equal(register.mock.calls[1][0].workerType, 'claude_code')
assert.equal(register.mock.calls[1][0].perpetual, false)
await initReplBridge({ initialName: 'SDK', kairosEnabled: true })
assert.equal(register.mock.calls[2][0].workerType, 'claude_code_assistant')
assert.ok(!register.mock.calls[2][0].perpetual)
