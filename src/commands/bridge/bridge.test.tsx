import '../../../preload.ts'
import { feature } from 'bun:bundle'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import * as qrcode from 'qrcode'
import React from 'react'
import { renderTestTerminal } from '../../../tests/fixtures/terminal.js'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import * as bridgeConfig from '../../bridge/bridgeConfig.js'
import * as enabled from '../../bridge/bridgeEnabled.js'
import * as envLess from '../../bridge/envLessBridgeConfig.js'
import { BRIDGE_LOGIN_INSTRUCTION, REMOTE_CONTROL_DISCONNECTED_MSG } from '../../bridge/types.js'
import * as callout from '../../components/RemoteCallout.js'
import reconciler from '../../ink/reconciler.js'
import { renderSync } from '../../ink/root.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../../keybindings/KeybindingContext.js'
import { parseBindings } from '../../keybindings/parser.js'
import * as analytics from '../../services/analytics/index.js'
import * as policy from '../../services/policyLimits/index.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import * as config from '../../utils/config.js'
import * as settings from '../../utils/settings/settings.js'
import { withTimeout } from '../../utils/sleep.js'
import { call } from './bridge.js'

afterEach(() => mock.restore())

function remoteControl(overrides: Partial<AppState> = {}) {
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  const log = spyOn(analytics, 'logEvent').mockImplementation(() => {})
  const limits = spyOn(policy, 'waitForPolicyLimitsToLoad').mockResolvedValue(undefined)
  const allowed = spyOn(policy, 'isPolicyAllowed').mockReturnValue(true)
  const reason = spyOn(enabled, 'getBridgeDisabledReason').mockResolvedValue(null)
  const useV2 = spyOn(enabled, 'isEnvLessBridgeEnabled').mockReturnValue(true)
  const checkV1 = spyOn(enabled, 'checkBridgeMinVersion').mockReturnValue(null)
  const checkV2 = spyOn(envLess, 'checkEnvLessBridgeMinVersion').mockResolvedValue(null)
  const token = spyOn(bridgeConfig, 'getBridgeAccessToken').mockReturnValue('fixture')
  const showCallout = spyOn(callout, 'shouldShowRemoteCallout').mockReturnValue(false)

  const initial = { ...getDefaultAppState(), ...overrides }
  const store = createStore(initial)
  const tools = createToolUseContext(initial)
  const finished = Promise.withResolvers<void>()
  const done = mock<LocalJSXCommandOnDone>(() => finished.resolve())

  async function panel(args = '') {
    const toggle = await call(done, {
      ...tools,
      options: { ...tools.options, theme: 'dark', ideInstallationStatus: null },
      onChangeAPIKey: mock(),
      setMessages: mock(),
    }, args)
    return <AppStoreContext.Provider value={store}>{toggle}</AppStoreContext.Provider>
  }

  async function waitForDone() {
    await withTimeout(finished.promise, 2000, '/remote-control did not finish')
    expect(done).toHaveBeenCalledTimes(1)
  }

  async function run(args = '') {
    await using view = renderTestTerminal(await panel(args))
    await waitForDone()
  }

  async function expectFailure(message: string) {
    await run('must not connect')
    expect(done).toHaveBeenCalledWith(message, { display: 'system' })
    expect(log).toHaveBeenCalledWith('tengu_bridge_command', { action: 'preflight_failed' })
    expect(showCallout).not.toHaveBeenCalled()
    expect(store.getState()).toBe(initial)
  }

  return {
    store, panel, waitForDone, run, expectFailure, done, log,
    limits, allowed, reason, useV2, checkV1, checkV2, token, showCallout,
  }
}

test('/remote-control upgrades an outbound-only connection using v2 and a trimmed name', async () => {
  const command = remoteControl({
    replBridgeEnabled: true, replBridgeConnected: true, replBridgeOutboundOnly: true,
  })
  await command.run('  project alpha  ')
  expect(command.limits).toHaveBeenCalledTimes(1)
  expect(command.allowed.mock.calls).toEqual([['allow_remote_control']])
  expect(command.checkV2).toHaveBeenCalledTimes(1)
  expect(command.checkV1).not.toHaveBeenCalled()
  expect(command.store.getState()).toMatchObject({
    replBridgeEnabled: true,
    replBridgeExplicit: true,
    replBridgeOutboundOnly: false,
    replBridgeInitialName: 'project alpha',
    showRemoteCallout: false,
  })
  expect(command.done).toHaveBeenCalledWith('Remote Control connecting…', { display: 'system' })
  expect(command.log).toHaveBeenCalledWith('tengu_bridge_command', { action: 'connect' })
})

const expectedVersion = feature('KAIROS') ? 'v1' : 'v2'
test(`/remote-control uses ${expectedVersion} when the live store has kairosEnabled set`, async () => {
  const command = remoteControl({ replBridgeInitialName: 'previous' })
  // The context snapshot predates the session's change of mode.
  command.store.setState(state => ({ ...state, kairosEnabled: true }))
  await command.run('   ')
  expect(command.checkV1).toHaveBeenCalledTimes(expectedVersion === 'v1' ? 1 : 0)
  expect(command.checkV2).toHaveBeenCalledTimes(expectedVersion === 'v2' ? 1 : 0)
  expect(command.store.getState()).toMatchObject({
    kairosEnabled: true, replBridgeEnabled: true, replBridgeExplicit: true, replBridgeInitialName: undefined,
  })
})

test('/remote-control defers connection for first-time consent and passes the requested name', async () => {
  const command = remoteControl()
  command.showCallout.mockReturnValue(true)
  await command.run('  review  ')
  expect(command.done).toHaveBeenCalledWith('', { display: 'system' })
  expect(command.store.getState()).toMatchObject({
    showRemoteCallout: true, replBridgeInitialName: 'review', replBridgeEnabled: false, replBridgeExplicit: false,
  })
  expect(command.log).not.toHaveBeenCalledWith('tengu_bridge_command', { action: 'connect' })
})

test('/remote-control preserves the name of an already visible callout', async () => {
  const command = remoteControl({ showRemoteCallout: true, replBridgeInitialName: 'first' })
  command.showCallout.mockReturnValue(true)
  const original = command.store.getState()
  await command.run('second')
  expect(command.done).toHaveBeenCalledWith('', { display: 'system' })
  expect(command.store.getState()).toBe(original)
})

test('/remote-control preserves a bidirectional connection enabled while preflight is pending', async () => {
  const command = remoteControl()
  command.checkV2.mockImplementation(async () => {
    command.store.setState(state => ({ ...state, replBridgeEnabled: true, replBridgeInitialName: 'other' }))
    return null
  })
  await command.run('late')
  expect(command.store.getState()).toMatchObject({
    replBridgeEnabled: true, replBridgeExplicit: false, replBridgeInitialName: 'other',
  })
})

for (const action of ['escape after a QR encoding failure', 'disconnect']) {
  test(`/remote-control handles ${action} in the existing session dialog without a new preflight`, async () => {
    const active = action !== 'disconnect'
    const sessionUrl = 'https://fixture.invalid/session'
    const connectUrl = 'https://fixture.invalid/connect'
    const command = remoteControl({
      replBridgeEnabled: true, replBridgeExplicit: true, replBridgeConnected: active,
      replBridgeSessionActive: active, replBridgeSessionUrl: sessionUrl, replBridgeConnectUrl: connectUrl,
    })
    const panel = await command.panel()
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} })
    const output = Object.assign(new PassThrough(), { columns: 120, rows: 32, isTTY: false })
    const dialog = Promise.withResolvers<string>()
    output.setEncoding('utf8')
    output.on('data', (chunk: string) => {
      const frame = Bun.stripANSI(chunk)
      if (frame.includes('Disconnect this session')) dialog.resolve(frame)
    })
    let app: ReturnType<typeof renderSync> | undefined
    try {
      app = renderSync(
        <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
          pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={mock()}
          activeContexts={new Set()} registerActiveContext={mock()} unregisterActiveContext={mock()}
          handlerRegistryRef={{ current: new Map() }}>
          {panel}
        </KeybindingProvider>,
        { stdin, stdout: output, stderr: output, exitOnCtrlC: false, patchConsole: false },
      )
      const frame = await withTimeout(dialog.promise, 2000, 'missing disconnect dialog')
      expect(frame).toContain(active ? sessionUrl : connectUrl)
      expect(frame).not.toContain(active ? connectUrl : sessionUrl)
      reconciler.flushPassiveEffects()
      if (active) {
        const requested = Promise.withResolvers<string>()
        using encode = spyOn(qrcode, 'toString').mockImplementation(async (url: string) => {
          requested.resolve(url)
          throw new Error('QR encoding failed')
        })
        stdin.write('\x1b[A')
        await setImmediate()
        stdin.write('\r')
        expect(await withTimeout(requested.promise, 2000, 'QR request missing')).toBe(sessionUrl)
        await setImmediate()
        expect(command.done).not.toHaveBeenCalled()
        stdin.write('\x1b')
      } else {
        // The initial focus is Continue. Down wraps to Disconnect.
        stdin.write('\x1b[B')
        await setImmediate()
        stdin.write('\r')
      }
      await command.waitForDone()
    } finally {
      try {
        app?.unmount()
        await app?.waitUntilExit()
      } finally {
        stdin.destroy()
        output.destroy()
      }
    }
    expect(command.limits).not.toHaveBeenCalled()
    expect(command.store.getState().activeOverlays.size).toBe(0)
    if (active) {
      expect(command.done).toHaveBeenCalledWith(undefined, { display: 'skip' })
      expect(command.store.getState()).toMatchObject({ replBridgeEnabled: true, replBridgeExplicit: true })
      expect(command.log).not.toHaveBeenCalledWith('tengu_bridge_command', expect.anything())
    } else {
      expect(command.done).toHaveBeenCalledWith(REMOTE_CONTROL_DISCONNECTED_MSG, { display: 'system' })
      expect(command.store.getState()).toMatchObject({
        replBridgeEnabled: false, replBridgeExplicit: false, replBridgeOutboundOnly: false,
      })
      expect(command.log).toHaveBeenCalledWith('tengu_bridge_command', { action: 'disconnect' })
    }
  })
}

for (const result of [null, 'version expired']) {
  test(`/remote-control ignores a late ${result ? 'failure' : 'success'} after unmount`, async () => {
    const command = remoteControl()
    const original = command.store.getState()
    const started = Promise.withResolvers<void>()
    const version = Promise.withResolvers<string | null>()
    command.checkV2.mockImplementation(() => {
      started.resolve()
      return version.promise
    })
    {
      await using view = renderTestTerminal(await command.panel('cancelled'))
      await withTimeout(started.promise, 2000, 'version check did not start')
    }
    version.resolve(result)
    await setImmediate()
    expect(command.done).not.toHaveBeenCalled()
    expect(command.showCallout).not.toHaveBeenCalled()
    expect(command.log).not.toHaveBeenCalledWith('tengu_bridge_command', expect.anything())
    expect(command.store.getState()).toBe(original)
  })
}

test('/remote-control stops at organization policy before checking account eligibility', async () => {
  const command = remoteControl()
  command.allowed.mockReturnValue(false)
  await command.expectFailure("Remote Control is disabled by your organization's policy.")
  expect(command.reason).not.toHaveBeenCalled()
  expect(command.token).not.toHaveBeenCalled()
})

test('/remote-control reports lost eligibility before selecting a transport', async () => {
  const command = remoteControl()
  command.reason.mockResolvedValue('Subscription expired')
  await command.expectFailure('Subscription expired')
  expect(command.useV2).not.toHaveBeenCalled()
  expect(command.token).not.toHaveBeenCalled()
})

for (const version of ['v1', 'v2']) {
  test(`/remote-control enforces the ${version} minimum without falling back or fetching credentials`, async () => {
    const command = remoteControl()
    command.useV2.mockReturnValue(version === 'v2')
    command.checkV1.mockReturnValue('v1 update required')
    command.checkV2.mockResolvedValue('v2 update required')
    await command.expectFailure(`${version} update required`)
    expect(command.checkV1).toHaveBeenCalledTimes(version === 'v1' ? 1 : 0)
    expect(command.checkV2).toHaveBeenCalledTimes(version === 'v2' ? 1 : 0)
    expect(command.token).not.toHaveBeenCalled()
  })
}

test('/remote-control asks for login if credentials expire after eligibility checks', async () => {
  const command = remoteControl()
  command.token.mockReturnValue(undefined)
  await command.expectFailure(BRIDGE_LOGIN_INSTRUCTION)
  expect(command.checkV2).toHaveBeenCalledTimes(1)
  expect(command.token).toHaveBeenCalledTimes(1)
})
