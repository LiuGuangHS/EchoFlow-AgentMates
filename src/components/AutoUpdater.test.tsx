import '../../preload.ts'
import { expect, mock, spyOn, test } from 'bun:test'
import { homedir, tmpdir } from 'node:os'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import * as hooks from 'usehooks-ts'
import { renderTestTerminal } from '../../tests/fixtures/terminal.js'
import * as analytics from '../services/analytics/index.js'
import * as updater from '../utils/autoUpdater.js'
import * as config from '../utils/config.js'
import * as doctor from '../utils/doctorDiagnostic.js'
import { env } from '../utils/env.js'
import * as exec from '../utils/execFileNoThrow.js'
import * as local from '../utils/localInstaller.js'
import * as log from '../utils/log.js'
import * as native from '../utils/nativeInstaller/index.js'
import * as managers from '../utils/nativeInstaller/packageManagers.js'
import * as settings from '../utils/settings/settings.js'
import { withTimeout } from '../utils/sleep.js'
import { AutoUpdater } from './AutoUpdater.js'
import { AutoUpdaterWrapper } from './AutoUpdaterWrapper.js'
import { NativeAutoUpdater } from './NativeAutoUpdater.js'

function offlineUpdates() {
  const spies = {
    events: spyOn(analytics, 'logEvent').mockImplementation(() => {}),
    config: spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG),
    settings: spyOn(settings, 'getInitialSettings').mockReturnValue({}),
    disabled: spyOn(config, 'isAutoUpdaterDisabled').mockReturnValue(false),
    detect: spyOn(doctor, 'getCurrentInstallationType').mockResolvedValue('npm-local'),
    exists: spyOn(local, 'localInstallationExists').mockResolvedValue(false),
    latest: spyOn(updater, 'getLatestVersion').mockResolvedValue('1001.0.0'),
    cap: spyOn(updater, 'getMaxVersion').mockResolvedValue(undefined),
    issue: spyOn(updater, 'getMaxVersionMessage').mockResolvedValue('fixture issue'),
    unlink: spyOn(native, 'removeInstalledSymlink').mockResolvedValue(undefined),
    installLocal: spyOn(local, 'installOrUpdateClaudePackage').mockResolvedValue('success'),
    installGlobal: spyOn(updater, 'installGlobalPackage').mockResolvedValue('success'),
    installNative: spyOn(native, 'installLatest').mockResolvedValue({
      wasUpdated: true, latestVersion: '1001.0.0',
    }),
  }
  return {
    ...spies,
    [Symbol.dispose]() {
      for (const spy of Object.values(spies)) spy.mockRestore()
    },
  }
}

async function check(Updater: typeof AutoUpdater, isUpdating = false) {
  const changed = mock<(updating: boolean) => void>()
  const result = mock<(result: updater.AutoUpdaterResult) => void>()
  using interval = spyOn(hooks, 'useInterval')
  await using app = renderTestTerminal(
    <Updater isUpdating={isUpdating} onChangeIsUpdating={changed} onAutoUpdaterResult={result}
      autoUpdaterResult={null} showSuccessMessage verbose />,
  )
  await setImmediate()
  expect(interval).toHaveBeenCalledWith(expect.any(Function), 30 * 60 * 1000)
  return { changed, result }
}

test('npm checks the stable channel and reports the capped version from a local update', async () => {
  using io = offlineUpdates()
  io.settings.mockReturnValue({ autoUpdatesChannel: 'stable' })
  io.cap.mockResolvedValue('1000.0.0')
  const { changed, result } = await check(AutoUpdater)
  expect(io.latest).toHaveBeenCalledWith('stable')
  expect(io.installLocal).toHaveBeenCalledWith('stable')
  expect(io.installGlobal).not.toHaveBeenCalled()
  expect(changed.mock.calls).toEqual([[true], [false]])
  expect(result).toHaveBeenCalledWith({ version: '1000.0.0', status: 'success' })
})

test('npm defaults to latest and skips installation for disabled updates or a development install', async () => {
  using io = offlineUpdates()
  io.disabled.mockReturnValue(true)
  const disabled = await check(AutoUpdater)
  expect(io.latest).toHaveBeenCalledWith('latest')
  expect(io.detect).not.toHaveBeenCalled()
  expect(disabled.changed).not.toHaveBeenCalled()
  io.disabled.mockReturnValue(false)
  io.detect.mockResolvedValue('development')
  const development = await check(AutoUpdater)
  expect(development.changed.mock.calls).toEqual([[true], [false]])
  expect(development.result).not.toHaveBeenCalled()
  expect(io.installLocal).not.toHaveBeenCalled()
  expect(io.installGlobal).not.toHaveBeenCalled()
})

test('native checks keep the configured channel and version notice lookup, with a silent lock retry', async () => {
  using io = offlineUpdates()
  io.settings.mockReturnValue({ autoUpdatesChannel: 'stable' })
  io.cap.mockResolvedValue('0.0.1')
  io.installNative.mockResolvedValueOnce({ wasUpdated: false, latestVersion: null, lockFailed: true })
  const locked = await check(NativeAutoUpdater)
  expect(io.issue).toHaveBeenCalledTimes(1)
  expect(io.installNative).toHaveBeenCalledWith('stable')
  expect(locked.changed.mock.calls).toEqual([[true], [false]])
  expect(locked.result).not.toHaveBeenCalled()
  io.settings.mockReturnValue({})
  const updated = await check(NativeAutoUpdater)
  expect(io.installNative).toHaveBeenLastCalledWith('latest')
  expect(updated.result).toHaveBeenCalledWith({ version: '1001.0.0', status: 'success' })
  expect(io.latest).not.toHaveBeenCalled()
})

test('busy updaters and disabled native updates skip the version and installation requests', async () => {
  using io = offlineUpdates()
  await check(AutoUpdater, true)
  await check(NativeAutoUpdater, true)
  io.disabled.mockReturnValue(true)
  const disabled = await check(NativeAutoUpdater)
  expect(disabled.changed).not.toHaveBeenCalled()
  expect(io.latest).not.toHaveBeenCalled()
  expect(io.cap).not.toHaveBeenCalled()
  expect(io.installNative).not.toHaveBeenCalled()
})

test('global permission probes run the matching manager from home and reject unavailable prefixes', async () => {
  using errors = spyOn(log, 'logError').mockImplementation(() => {})
  using bun = spyOn(env, 'isRunningWithBun').mockReturnValue(true)
  using run = spyOn(exec, 'execFileNoThrowWithCwd')
    .mockResolvedValueOnce({ code: 0, stdout: tmpdir() + '\n', stderr: '' })
    .mockResolvedValueOnce({ code: 1, stdout: tmpdir(), stderr: 'unavailable' })
    .mockResolvedValueOnce({ code: 0, stdout: ' \n', stderr: '' })
    .mockRejectedValue(new Error('probe failed'))
  expect(await updater.checkGlobalInstallPermissions()).toEqual({ hasPermissions: true, npmPrefix: tmpdir() })
  expect(run).toHaveBeenCalledWith('bun', ['pm', 'bin', '-g'], { cwd: homedir() })
  bun.mockReturnValue(false)
  const denied = { hasPermissions: false, npmPrefix: null }
  expect(await updater.checkGlobalInstallPermissions()).toEqual(denied)
  expect(run).toHaveBeenLastCalledWith('npm', ['-g', 'config', 'get', 'prefix'], { cwd: homedir() })
  expect(await updater.checkGlobalInstallPermissions()).toEqual(denied)
  expect(await updater.checkGlobalInstallPermissions()).toEqual(denied)
  expect(run).toHaveBeenCalledTimes(4)
})

test.each(['native', 'package-manager', 'npm-local', 'unknown'] as const)(
  'the updater waits for detection before choosing the %s path',
  async kind => {
    using io = offlineUpdates()
    const detection = Promise.withResolvers<doctor.InstallationType>()
    io.detect.mockReturnValue(detection.promise)
    const started = Promise.withResolvers<void>()
    const unavailable = async () => {
      started.resolve()
      return null
    }
    io.latest.mockImplementation(unavailable)
    io.installNative.mockImplementation(async () => {
      started.resolve()
      return { wasUpdated: false, latestVersion: null }
    })
    using manager = spyOn(managers, 'getPackageManager').mockResolvedValue('homebrew')
    using release = spyOn(updater, 'getLatestVersionFromGcs').mockImplementation(unavailable)
    await using app = renderTestTerminal(
      <AutoUpdaterWrapper isUpdating={false} onChangeIsUpdating={mock()} onAutoUpdaterResult={mock()}
        autoUpdaterResult={null} showSuccessMessage verbose />,
    )
    await setImmediate()
    expect(io.detect).toHaveBeenCalledTimes(1)
    expect(io.latest).not.toHaveBeenCalled()
    expect(io.installNative).not.toHaveBeenCalled()
    expect(manager).not.toHaveBeenCalled()
    detection.resolve(kind)
    await withTimeout(started.promise, 2000, 'Detection did not select an updater')
    expect(io.installNative).toHaveBeenCalledTimes(kind === 'native' ? 1 : 0)
    expect(release).toHaveBeenCalledTimes(kind === 'package-manager' ? 1 : 0)
    expect(io.latest).toHaveBeenCalledTimes(kind === 'npm-local' || kind === 'unknown' ? 1 : 0)
    expect(io.installLocal).not.toHaveBeenCalled()
    expect(io.installGlobal).not.toHaveBeenCalled()
  },
)

test('a rejected installation check leaves the updater idle', async () => {
  using io = offlineUpdates()
  const failure = new Error('cannot detect installer')
  io.detect.mockRejectedValue(failure)
  using errors = spyOn(log, 'logError').mockImplementation(() => {})
  using manager = spyOn(managers, 'getPackageManager').mockResolvedValue('unknown')
  using release = spyOn(updater, 'getLatestVersionFromGcs').mockResolvedValue(null)
  const changed = mock()
  const result = mock()
  await using app = renderTestTerminal(
    <AutoUpdaterWrapper isUpdating={false} onChangeIsUpdating={changed} onAutoUpdaterResult={result}
      autoUpdaterResult={null} showSuccessMessage verbose />,
  )
  await setImmediate()
  expect(io.detect).toHaveBeenCalledTimes(1)
  expect(errors).toHaveBeenCalledWith(failure)
  expect(changed).not.toHaveBeenCalled()
  expect(result).not.toHaveBeenCalled()
  expect(io.latest).not.toHaveBeenCalled()
  expect(io.installNative).not.toHaveBeenCalled()
  expect(manager).not.toHaveBeenCalled()
  expect(release).not.toHaveBeenCalled()
})
