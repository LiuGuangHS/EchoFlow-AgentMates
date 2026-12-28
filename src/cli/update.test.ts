import '../../preload.ts'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import * as analytics from '../services/analytics/index.js'
import * as updater from '../utils/autoUpdater.js'
import * as completion from '../utils/completionCache.js'
import * as config from '../utils/config.js'
import * as doctor from '../utils/doctorDiagnostic.js'
import * as shutdown from '../utils/gracefulShutdown.js'
import * as local from '../utils/localInstaller.js'
import * as native from '../utils/nativeInstaller/index.js'
import * as managers from '../utils/nativeInstaller/packageManagers.js'
import * as output from '../utils/process.js'
import * as settings from '../utils/settings/settings.js'
import { update } from './update.js'

afterEach(() => mock.restore())

function fixture(installationType: doctor.DiagnosticInfo['installationType']) {
  spyOn(analytics, 'logEvent').mockImplementation(() => {})
  spyOn(settings, 'getInitialSettings').mockReturnValue({ autoUpdatesChannel: 'stable' })
  spyOn(config, 'getGlobalConfig').mockReturnValue({
    ...config.DEFAULT_GLOBAL_CONFIG, installMethod: installationType === 'native' ? 'native' : 'local',
  })
  spyOn(config, 'saveGlobalConfig').mockImplementation(() => {})
  spyOn(doctor, 'getDoctorDiagnostic').mockResolvedValue({
    installationType, version: MACRO.VERSION, installationPath: '/fixture', invokedBinary: '/fixture/claude',
    configInstallMethod: 'not set', autoUpdates: 'off', hasUpdatePermissions: null,
    multipleInstallations: [], warnings: [], ripgrepStatus: { working: true, mode: 'embedded', systemPath: null },
  })

  const latest = spyOn(updater, 'getLatestVersion').mockResolvedValue(MACRO.VERSION)
  const install = spyOn(native, 'installLatest').mockResolvedValue({ wasUpdated: false, latestVersion: MACRO.VERSION })
  const cache = spyOn(completion, 'regenerateCompletionCache').mockResolvedValue(undefined)
  const unlink = spyOn(native, 'removeInstalledSymlink').mockResolvedValue(undefined)
  const npm = spyOn(updater, 'installGlobalPackage').mockResolvedValue('install_failed')
  const npmLocal = spyOn(local, 'installOrUpdateClaudePackage').mockResolvedValue('install_failed')
  const stdout = spyOn(output, 'writeToStdout').mockImplementation(() => {})

  async function run() {
    stdout.mockClear()
    // A real shutdown never returns to the next installer. Throwing here would
    // be mistaken for an installation failure by the native updater.
    const exited = Promise.withResolvers<number>()
    spyOn(shutdown, 'gracefulShutdown').mockImplementation((code = 0) => {
      exited.resolve(code)
      return new Promise<never>(() => {})
    })
    expect(await Promise.race([exited.promise, update()])).toBe(0)
    expect(npm).not.toHaveBeenCalled()
    expect(npmLocal).not.toHaveBeenCalled()
    return Bun.stripANSI(stdout.mock.calls.map(([line]) => line).join(''))
  }

  return { run, install, latest, cache, unlink }
}

const header = `Current version: ${MACRO.VERSION}\nChecking for updates to stable version...\n`

for (const [manager, name, command] of [
  ['homebrew', 'Homebrew', 'brew upgrade claude-code'],
  ['winget', 'winget', 'winget upgrade Anthropic.ClaudeCode'],
  ['apk', 'apk', 'apk upgrade claude-code'],
] as const) {
  test(`${name} installations show the manual command only for newer versions`, async () => {
    const { run, install, latest, unlink } = fixture('package-manager')
    spyOn(managers, 'getPackageManager').mockResolvedValue(manager)
    const managed = `${header}\nThe CLI is managed by ${name}.\n`
    expect(await run()).toBe(managed + 'The CLI is up to date!\n')
    latest.mockResolvedValue('1000.0.0')
    expect(await run()).toBe(managed +
      `Update available: ${MACRO.VERSION} → 1000.0.0\n\nTo update, run:\n  ${command}\n`)
    expect(latest.mock.calls).toEqual([['stable'], ['stable']])
    expect(install).not.toHaveBeenCalled()
    expect(unlink).not.toHaveBeenCalled()
  })
}

test('a deb installation delegates to the system manager without a registry lookup', async () => {
  const { run, latest, install, unlink } = fixture('package-manager')
  spyOn(managers, 'getPackageManager').mockResolvedValue('deb')
  expect(await run()).toBe(header +
    '\nThe CLI is managed by a package manager.\nPlease use your package manager to update.\n')
  expect(latest).not.toHaveBeenCalled()
  expect(install).not.toHaveBeenCalled()
  expect(unlink).not.toHaveBeenCalled()
})

test('a native update lock shows the available owner information and stops before npm fallback', async () => {
  const { run, latest, install, cache } = fixture('native')
  for (const pid of [427, undefined]) {
    install.mockResolvedValue({ wasUpdated: false, latestVersion: null, lockFailed: true, lockHolderPid: pid })
    const owner = pid ? ' (PID 427)' : ''
    expect(await run()).toBe(header +
      `Another EchoFlow AgentMates process${owner} is currently running. Please try again in a moment.\n`)
  }
  expect(install.mock.calls).toEqual([['stable', true], ['stable', true]])
  expect(latest).not.toHaveBeenCalled()
  expect(cache).not.toHaveBeenCalled()
})

test('native updates refresh shell completions only after changing version', async () => {
  const { run, latest, install, cache } = fixture('native')
  expect(await run()).toBe(header + `EchoFlow AgentMates is up to date (${MACRO.VERSION})\n`)
  expect(cache).not.toHaveBeenCalled()
  install.mockResolvedValue({ wasUpdated: true, latestVersion: '1000.0.0' })
  expect(await run()).toBe(header + `Successfully updated from ${MACRO.VERSION} to version 1000.0.0\n`)
  expect(cache).toHaveBeenCalledTimes(1)
  expect(latest).not.toHaveBeenCalled()
})

test('an up-to-date local npm installation reports the full version without reinstalling', async () => {
  const { run, latest, install } = fixture('npm-local')
  expect(await run()).toBe(header + `EchoFlow AgentMates is up to date (${MACRO.VERSION})\n`)
  expect(latest.mock.calls).toEqual([['stable']])
  expect(install).not.toHaveBeenCalled()
})
