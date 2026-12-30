import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppImageUpdater } from 'electron-updater/out/AppImageUpdater'
import { BaseUpdater } from 'electron-updater/out/BaseUpdater'
import { AppUpdater, DebUpdater, RpmUpdater } from 'electron-updater'
import { MacUpdater } from 'electron-updater/out/MacUpdater'
import type { AppAdapter } from 'electron-updater/out/AppAdapter'
import { DesktopDebUpdater, DesktopNsisUpdater, ElectronUpdaterService, type ElectronUpdaterLike } from './updater'

function fixtureApp(root: string, events: EventEmitter): AppAdapter {
  return {
    version: '1.0.0',
    name: 'Updater fixture',
    isPackaged: true,
    appUpdateConfigPath: join(root, 'app-update.yml'),
    userDataPath: root,
    baseCachePath: root,
    whenReady: async () => {},
    relaunch: vi.fn(),
    quit: vi.fn(),
    onQuit: handler => { events.once('quit', handler) },
  }
}

// Keep the dependency's real quit handler, replacing only download transport
// and installer execution. These boundaries must never touch a real install.
class ExitUpdaterFixture extends BaseUpdater {
  install = vi.fn(() => true)

  constructor(app: AppAdapter) {
    super(undefined, app)
  }

  async checkForUpdates() {
    const updateInfo = { version: '1.2.4', files: [], releaseDate: '', path: 'fixture.exe', sha512: 'fixture' }
    return { isUpdateAvailable: true, updateInfo, versionInfo: updateInfo }
  }

  async downloadUpdate() {
    this.addQuitHandler()
    return []
  }

  protected override async doDownloadUpdate() { return { updateFile: 'fixture.exe' } }
  protected doInstall() { return true }
}

describe('AppImage cache identity', () => {
  let root: string
  let previousImage: string | undefined
  beforeEach(() => {
    previousImage = process.env.APPIMAGE
    root = mkdtempSync(join(tmpdir(), 'updater-appimage-'))
    process.env.APPIMAGE = join(root, 'current.AppImage')
    writeFileSync(process.env.APPIMAGE, 'installed')
  })
  afterEach(() => {
    if (previousImage === undefined) delete process.env.APPIMAGE
    else process.env.APPIMAGE = previousImage
    rmSync(root, { recursive: true, force: true })
  })

  const imageArch = process.arch === 'arm64' ? 'arm64' : 'x86_64'
  function appImage(mirrors = false, name = 'EchoFlow-AgentMates-1.2.4-linux-' + imageArch + '.AppImage') {
    const app = fixtureApp(root, new EventEmitter())
    writeFileSync(app.appUpdateConfigPath, 'updaterCacheDirName: fixture-cache\n')
    const updater = new AppImageUpdater(null, app)
    const feed = 'https://fixture.invalid/'
    const release = { bytes: 'package A' }
    const download = vi.fn(async (_url: URL, destination: string) => {
      writeFileSync(destination, release.bytes)
      return destination
    })
    // Exercise the dependency's real selection and disk cache without HTTP or installation.
    Object.assign(updater, {
      getUpdateInfoAndProvider: async () => {
        const file = { url: name, size: release.bytes.length, sha512: createHash('sha512').update(release.bytes).digest('base64') }
        return {
          info: { version: '1.2.4', files: [file] },
          provider: { resolveFiles: () => [{ url: new URL(name, feed), info: file }] },
        }
      },
      quitAndInstall: vi.fn(),
    })
    const relaunchAppImage = vi.fn((_execPath: string) => {})
    const service = new ElectronUpdaterService(updater, undefined, {
      downloadFeedUrls: mirrors ? [feed] : [],
      relaunchAppImage,
    })
    Object.assign(updater, { httpExecutor: { download } })
    return { service, release, download, updater, relaunchAppImage, pending: join(root, 'fixture-cache', 'pending', name) }
  }

  it.each(['other architecture', 'non-image fallback'])('keeps the running AppImage when the feed offers an incompatible %s', async mode => {
    const other = imageArch === 'arm64' ? 'x86_64' : 'arm64'
    const suffix = mode === 'other architecture' ? other + '.AppImage' : imageArch + '.zip'
    const { service, relaunchAppImage, download } = appImage(true, 'EchoFlow-AgentMates-1.2.4-linux-' + suffix)
    const offer = async () => {
      await service.checkForUpdates()
      await service.downloadUpdate(() => {})
      await service.stageDownloadedUpdate()
      service.quitAndInstallDownloadedUpdate({})
    }
    await expect(offer()).rejects.toThrow('compatible AppImage')
    expect(download).not.toHaveBeenCalled()
    expect(relaunchAppImage).not.toHaveBeenCalled()
    expect(readFileSync(process.env.APPIMAGE!, 'utf8')).toBe('installed')
  })

  it('still supports the legacy AppImage release name on the native architecture', async () => {
    const { service, relaunchAppImage } = appImage(true, 'EchoFlow-Code-1.2.4-linux-' + imageArch + '.AppImage')
    await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    await service.stageDownloadedUpdate()
    service.quitAndInstallDownloadedUpdate({})
    expect(relaunchAppImage).toHaveBeenCalledTimes(1)
    expect(relaunchAppImage).toHaveBeenCalledWith(process.env.APPIMAGE)
  })

  it('refuses a misselected AppImage even when the metadata also lists a compatible image', async () => {
    const { service, updater, relaunchAppImage } = appImage()
    const other = imageArch === 'arm64' ? 'x86_64' : 'arm64'
    const files = [other, imageArch].map(arch => ({
      url: 'EchoFlow-AgentMates-1.2.4-linux-' + arch + '.AppImage',
      size: 9,
      sha512: createHash('sha512').update('package A').digest('base64'),
    }))
    Object.assign(updater, {
      getUpdateInfoAndProvider: async () => ({
        info: { version: '1.2.4', files },
        provider: { resolveFiles: () => [{ url: new URL(files[0]!.url, 'https://fixture.invalid/'), info: files[0] }] },
      }),
    })
    await service.checkForUpdates()
    await expect(service.downloadUpdate(() => {})).rejects.toThrow('compatible AppImage')
    expect(service.hasDownloadedUpdate()).toBe(false)
    expect(relaunchAppImage).not.toHaveBeenCalled()
    expect(readFileSync(process.env.APPIMAGE!, 'utf8')).toBe('installed')
  })

  it.each([false, true])('preserves the original AppImage on a rejected relaunch and retries once (versioned: %s)', async versioned => {
    const current = join(root, versioned ? 'Client-1.0.0.AppImage' : 'my desktop.AppImage')
    renameSync(process.env.APPIMAGE!, current)
    process.env.APPIMAGE = current
    const { service, relaunchAppImage, pending, updater, download } = appImage()
    const destination = versioned ? join(root, basename(pending)) : current
    const selection = await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    const initial = readdirSync(root).sort()
    await service.stageDownloadedUpdate(selection!.selectionId)
    relaunchAppImage.mockImplementationOnce(path => {
      expect(path).toBe(destination)
      expect(readFileSync(path, 'utf8')).toBe('package A')
      throw new Error('relauncher unavailable')
    })
    expect(() => service.quitAndInstallDownloadedUpdate({}, selection!.selectionId)).toThrow('relauncher unavailable')
    expect(service.hasStagedUpdate()).toBe(false)
    expect(readFileSync(current, 'utf8')).toBe('installed')
    expect(readFileSync(pending, 'utf8')).toBe('package A')
    expect(readdirSync(root).sort()).toEqual(initial)
    expect(service.cancelInstall()).not.toBe(false)
    await service.stageDownloadedUpdate(selection!.selectionId)
    service.quitAndInstallDownloadedUpdate({}, selection!.selectionId)
    expect(service.cancelInstall()).toBe(false)
    expect(service.cancelInstall('f'.repeat(64))).toBe(false)
    service.quitAndInstallDownloadedUpdate({}, selection!.selectionId)
    expect(relaunchAppImage).toHaveBeenCalledTimes(2)
    expect(relaunchAppImage).toHaveBeenLastCalledWith(destination)
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    expect(download).toHaveBeenCalledTimes(1)
    expect(readFileSync(destination, 'utf8')).toBe('package A')
    if (process.platform !== 'win32') expect(statSync(destination).mode & 0o100).toBeTruthy()
    if (versioned) expect(existsSync(current)).toBe(false)
    expect(readdirSync(root).sort()).toEqual(initial.map(name => name === basename(current) ? basename(destination) : name).sort())
  })

  it.each([
    { versioned: false, occupied: false },
    { versioned: true, occupied: false },
    { versioned: false, occupied: true },
    { versioned: true, occupied: true },
  ])('keeps the previous AppImage recoverable when the scheduled relaunch never starts %j', async ({ versioned, occupied }) => {
    const current = join(root, versioned ? 'Client-1.0.0.AppImage' : 'my desktop.AppImage')
    renameSync(process.env.APPIMAGE!, current)
    process.env.APPIMAGE = current
    const original = statSync(current)
    const { service, relaunchAppImage, pending } = appImage()
    await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    const recovery = join(root, 'fixture-cache', 'previous.AppImage')
    if (occupied) writeFileSync(recovery, 'older backup')
    await service.stageDownloadedUpdate()
    const staging = readdirSync(root).find(name => name.startsWith('.agentmates-update-'))!
    const destination = versioned ? join(root, basename(pending)) : current
    // Electron schedules the relaunch for after exit. No new process acknowledges it.
    expect(service.quitAndInstallDownloadedUpdate({})).toBe('appimage')
    expect(service.cancelInstall()).toBe(false)
    service.quitAndInstallDownloadedUpdate({})
    expect(relaunchAppImage).toHaveBeenCalledTimes(1)
    expect(relaunchAppImage).toHaveBeenCalledWith(destination)
    expect(readFileSync(destination, 'utf8')).toBe('package A')
    if (occupied) expect(readFileSync(recovery, 'utf8')).toBe('older backup')
    const fallback = versioned ? current : join(root, staging, 'previous.AppImage')
    const saved = occupied ? fallback : recovery
    expect(readFileSync(saved, 'utf8')).toBe('installed')
    expect(statSync(saved)).toMatchObject({ dev: original.dev, ino: original.ino })
  })

  it.each(['destination', 'running image'])('preserves a concurrent AppImage replacement at the %s', async conflict => {
    const current = join(root, 'Client-1.0.0.AppImage')
    renameSync(process.env.APPIMAGE!, current)
    process.env.APPIMAGE = current
    const { service, relaunchAppImage, pending, updater } = appImage()
    await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    await service.stageDownloadedUpdate()
    const destination = join(root, basename(pending))
    const other = conflict === 'destination' ? destination : current
    if (other === current) renameSync(current, current + '.original')
    writeFileSync(other, 'another installation')
    expect(() => service.quitAndInstallDownloadedUpdate({})).toThrow()
    expect(service.hasStagedUpdate()).toBe(false)
    expect(service.hasDownloadedUpdate()).toBe(true)
    expect(readFileSync(other, 'utf8')).toBe('another installation')
    expect(readFileSync(other === current ? current + '.original' : current, 'utf8')).toBe('installed')
    expect(readFileSync(pending, 'utf8')).toBe('package A')
    expect(relaunchAppImage).not.toHaveBeenCalled()
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
  })

  it('leaves the AppImage and cache intact when cancelled after staging', async () => {
    const { service, pending, updater, relaunchAppImage } = appImage()
    await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    const before = readdirSync(root).sort()
    await service.stageDownloadedUpdate()
    service.cancelInstall()
    expect(() => service.quitAndInstallDownloadedUpdate({})).toThrow('has not been requested')
    expect(readdirSync(root).sort()).toEqual(before)
    expect(readFileSync(process.env.APPIMAGE!, 'utf8')).toBe('installed')
    expect(readFileSync(pending, 'utf8')).toBe('package A')
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    expect(relaunchAppImage).not.toHaveBeenCalled()
  })

  it('does not adopt a different running AppImage on a retry after a concurrent replacement', async () => {
    const { service, relaunchAppImage } = appImage()
    const current = process.env.APPIMAGE!
    await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    await service.stageDownloadedUpdate()
    renameSync(current, current + '.original')
    writeFileSync(current, 'another installation')
    expect(() => service.quitAndInstallDownloadedUpdate({})).toThrow()
    service.cancelInstall()
    await expect(service.stageDownloadedUpdate()).rejects.toThrow('AppImage changed')
    expect(readFileSync(current, 'utf8')).toBe('another installation')
    expect(service.hasDownloadedUpdate()).toBe(true)
    expect(relaunchAppImage).not.toHaveBeenCalled()
  })

  it('retains the original without deleting a replaced temporary AppImage at handoff', async () => {
    const { service, relaunchAppImage } = appImage()
    await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    const before = readdirSync(root)
    await service.stageDownloadedUpdate()
    const directory = join(root, readdirSync(root).find(name => !before.includes(name))!)
    const image = join(directory, readdirSync(directory)[0]!)
    renameSync(image, image + '.previous')
    writeFileSync(image, 'concurrent data')
    expect(() => service.quitAndInstallDownloadedUpdate({})).toThrow('AppImage changed')
    expect(readFileSync(process.env.APPIMAGE!, 'utf8')).toBe('installed')
    expect(readFileSync(image, 'utf8')).toBe('concurrent data')
    expect(relaunchAppImage).not.toHaveBeenCalled()
  })

  it.each([false, true])('redownloads the same version only when the checksum changes (mirrors: %s)', async mirrors => {
    const { service, release, download, pending } = appImage(mirrors)
    await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    expect(download).toHaveBeenCalledTimes(1)
    expect(readFileSync(pending, 'utf8')).toBe('package A')

    release.bytes = 'package B'
    await service.checkForUpdates()
    expect(service.hasDownloadedUpdate()).toBe(false)
    expect(() => service.stageDownloadedUpdate()).toThrow('has not finished downloading')
    await service.downloadUpdate(() => {})
    expect(download).toHaveBeenCalledTimes(2)
    expect(readFileSync(pending, 'utf8')).toBe('package B')
    await service.stageDownloadedUpdate()
    expect(service.hasStagedUpdate()).toBe(true)
  })

  it('rejects stale operations from a same-version wrapper after the release bytes change', async () => {
    const { service, release, updater } = appImage(true)
    const first = await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    release.bytes = 'package B'
    const current = await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    const stale = first!.selectionId
    await expect(Promise.resolve().then(() => service.stageDownloadedUpdate(stale))).rejects.toThrow('selection changed')
    await expect(service.downloadUpdate(() => {}, { selectionId: stale })).rejects.toThrow('selection changed')
    expect(stale).toMatch(/^[a-f0-9]{64}$/)
    expect(current!.selectionId).not.toBe(stale)
    await service.stageDownloadedUpdate(current!.selectionId)
    service.cancelInstall(stale)
    expect(service.hasStagedUpdate()).toBe(true)
    expect(() => service.quitAndInstallDownloadedUpdate({}, stale)).toThrow('selection changed')
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
  })

  it('does not report a cached download when the pending file was removed before recheck', async () => {
    const { service, pending, download } = appImage()
    await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    rmSync(pending)
    await service.checkForUpdates()
    expect(service.hasDownloadedUpdate()).toBe(false)
    await service.downloadUpdate(() => {})
    expect(download).toHaveBeenCalledTimes(2)
    expect(readFileSync(pending, 'utf8')).toBe('package A')
  })

  it.each(['missing', 'replaced'])('refuses a %s pending file and recovers on an explicit download', async change => {
    const { service, updater, relaunchAppImage, download, pending } = appImage()
    await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    if (change === 'missing') rmSync(pending)
    else writeFileSync(pending, 'package X')

    await expect(Promise.resolve().then(() => service.stageDownloadedUpdate())).rejects.toThrow('[UPDATE_CACHE_INVALID]')
    expect(service.hasDownloadedUpdate()).toBe(false)
    expect(service.hasStagedUpdate()).toBe(false)
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    expect(download).toHaveBeenCalledTimes(1)
    await service.downloadUpdate(() => {})
    await service.stageDownloadedUpdate()
    expect(download).toHaveBeenCalledTimes(2)
    expect(readFileSync(pending, 'utf8')).toBe('package A')
    expect(service.hasStagedUpdate()).toBe(true)
    service.quitAndInstallDownloadedUpdate({})
    expect(relaunchAppImage).toHaveBeenCalledTimes(1)
    expect(relaunchAppImage).toHaveBeenCalledWith(process.env.APPIMAGE)
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    expect(readFileSync(process.env.APPIMAGE!, 'utf8')).toBe('package A')
  })

  it.each(['missing', 'replaced'])('stops if the staged AppImage is %s at handoff', async change => {
    const { service, updater, pending } = appImage()
    await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    await service.stageDownloadedUpdate()
    if (change === 'missing') rmSync(pending)
    else {
      renameSync(pending, pending + '.original')
      writeFileSync(pending, 'package X')
    }
    expect(() => service.quitAndInstallDownloadedUpdate({})).toThrow('[UPDATE_CACHE_INVALID]')
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    expect(service.hasStagedUpdate()).toBe(false)
    expect(readFileSync(process.env.APPIMAGE!, 'utf8')).toBe('installed')
  })

  it('keeps the pending AppImage on cancellation and verifies again on explicit retry', async () => {
    const { service, download } = appImage()
    await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    const staging = service.stageDownloadedUpdate()
    service.cancelInstall()
    await expect(staging).rejects.toThrow()
    expect(service.hasStagedUpdate()).toBe(false)
    expect(service.hasDownloadedUpdate()).toBe(true)
    await service.stageDownloadedUpdate()
    expect(service.hasStagedUpdate()).toBe(true)
    expect(download).toHaveBeenCalledTimes(1)
  })
})

describe('locked electron-updater lifecycle', () => {
  it.each([
    ['deb', 'x64', 'amd64', 'arm64'],
    ['deb', 'arm64', 'arm64', 'amd64'],
    ['rpm', 'x64', 'x86_64', 'aarch64'],
    ['rpm', 'arm64', 'aarch64', 'x86_64'],
  ] as const)('checks the native %s architecture on %s before offering or accepting a download', async (format, cpu, arch, other) => {
    const root = mkdtempSync(join(tmpdir(), 'updater-linux-platform-'))
    const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')!
    try {
      Object.defineProperty(process, 'arch', { ...originalArch, value: cpu })
      const app = fixtureApp(root, new EventEmitter())
      writeFileSync(app.appUpdateConfigPath, 'updaterCacheDirName: fixture-cache\n')
      const updater = format === 'deb' ? new DebUpdater(null, app) : new RpmUpdater(null, app)
      const bytes = Buffer.from('package')
      const file = (packageArch: string, version = '1.2.4') => ({
        url: `EchoFlow-AgentMates-${version}-linux-${packageArch}.${format}`,
        sha512: createHash('sha512').update(bytes).digest('base64'), size: bytes.length,
      })
      const files = [file(other)]
      const download = vi.fn(async (_url: URL, destination: string) => {
        writeFileSync(destination, bytes)
        return destination
      })
      Object.defineProperty(updater, 'netSession', { value: {} })
      Object.assign(updater, {
        getUpdateInfoAndProvider: async () => ({
          info: { version: '1.2.4', files: [...files] },
          provider: { resolveFiles: () => [{ url: new URL(files[0]!.url, 'https://fixture.invalid/'), info: files[0] }] },
        }),
        httpExecutor: { download },
      })
      const service = new ElectronUpdaterService(updater)
      for (const invalid of [file(other), file(arch, '1.2.3'), file('ia32')]) {
        files[0] = invalid
        await expect(service.checkForUpdates()).rejects.toThrow('system package manager')
      }
      expect(download).not.toHaveBeenCalled()
      files[0] = file(cpu)
      await expect(service.checkForUpdates()).resolves.toMatchObject({ version: '1.2.4' })
      files[0] = file(arch)
      files.push(file(arch))
      await expect(service.checkForUpdates()).rejects.toThrow('system package manager')
      files[0] = file(other)
      await service.checkForUpdates()
      const events: string[] = []
      await expect(service.downloadUpdate(event => events.push(event.event))).rejects.toThrow('compatible')
      expect(events).not.toContain('Finished')
      expect(service.hasDownloadedUpdate()).toBe(false)
      expect(() => service.stageDownloadedUpdate()).toThrow('not finished')
      files.shift()
      await service.checkForUpdates()
      await service.downloadUpdate(() => {})
      await service.stageDownloadedUpdate()
      expect(service.hasStagedUpdate()).toBe(true)
      service.cancelInstall()
      expect(app.quit).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'arch', originalArch)
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('requires the target Debian package after a failed dpkg and a successful dependency repair', async () => {
    const root = mkdtempSync(join(tmpdir(), 'updater-deb-repair-'))
    const architecture = process.arch === 'arm64' ? 'arm64' : 'amd64'
    const query = vi.spyOn(childProcess, 'execFileSync').mockReturnValue('install ok installed\t1.2.3\t' + architecture)
    try {
      const app = fixtureApp(root, new EventEmitter())
      writeFileSync(app.appUpdateConfigPath, 'updaterCacheDirName: fixture-cache\n')
      const updater = new DesktopDebUpdater(null, app)
      const bytes = Buffer.from('fixture-package')
      const url = 'EchoFlow-AgentMates-1.2.4-linux-' + architecture + '.deb'
      const file = { url, size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') }
      const install = vi.fn((args: string[]) => {
        if (args[0] === 'dpkg') throw new Error('Package installation refused')
        if (args[0] !== 'apt-get') throw new Error('Unexpected command')
        return ''
      })
      Object.defineProperty(updater, 'netSession', { value: {} })
      Object.assign(updater, {
        getUpdateInfoAndProvider: async () => ({
          info: { version: '1.2.4', files: [file] },
          provider: { resolveFiles: () => [{ url: new URL(url, 'https://fixture.invalid/'), info: file }] },
        }),
        httpExecutor: { download: async (_url: URL, path: string) => writeFileSync(path, bytes) },
        hasCommand: () => true,
        detectPackageManager: () => 'dpkg',
        runCommandWithSudoIfNeeded: install,
      })
      const service = new ElectronUpdaterService(updater)
      await service.checkForUpdates()
      await service.downloadUpdate(() => {})
      await service.stageDownloadedUpdate()
      const handoff = vi.spyOn(updater, 'quitAndInstall')
      query.mockImplementationOnce(() => { throw new Error('dpkg-query unavailable') })
      expect(() => service.quitAndInstallDownloadedUpdate()).toThrow('confirm Debian package')
      expect(() => service.quitAndInstallDownloadedUpdate()).toThrow('has not been requested')
      expect(handoff).toHaveBeenCalledTimes(1)
      expect(updater['quitAndInstallCalled']).toBe(false)
      for (const installed of ['install ok installed\t1.2.3\t' + architecture,
        'install ok unpacked\t1.2.4\t' + architecture, 'install ok installed\t1.2.4\ti386']) {
        query.mockReturnValue(installed)
        await service.stageDownloadedUpdate()
        expect(() => service.quitAndInstallDownloadedUpdate()).toThrow('Debian package')
        expect(service.hasStagedUpdate()).toBe(false)
        expect(service.hasDownloadedUpdate()).toBe(true)
        expect(updater['quitAndInstallCalled']).toBe(false)
        expect(app.relaunch).not.toHaveBeenCalled()
      }
      expect(app.quit).not.toHaveBeenCalled()
      // Run the successful install without scheduling Electron's process exit.
      handoff.mockImplementation(() => { updater.install(false, true) })
      query.mockReturnValue('install ok installed\t1.2.4-1\t' + architecture)
      await service.stageDownloadedUpdate()
      service.quitAndInstallDownloadedUpdate()
      service.quitAndInstallDownloadedUpdate()
      expect(install.mock.calls.map(([args]) => args[0])).toEqual(Array(5).fill(['dpkg', 'apt-get']).flat())
      expect(handoff).toHaveBeenCalledTimes(5)
      expect(query).toHaveBeenCalledTimes(5)
      expect(query).toHaveBeenCalledWith('/usr/bin/dpkg-query', [
        '--show', '--showformat=${Status}\\t${Version}\\t${Architecture}', 'echoflow-code',
      ], { encoding: 'utf8', timeout: 10_000 })
      expect(app.relaunch).toHaveBeenCalledOnce()
    } finally {
      query.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each(['direct', 'elevated'])('waits for the %s Windows process and retries only a failed launch', async mode => {
    const root = mkdtempSync(join(tmpdir(), 'updater-nsis-launch-'))
    const app = fixtureApp(root, new EventEmitter())
    const resources = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
    const spawn = vi.spyOn(childProcess, 'spawn')
    try {
      Object.defineProperty(process, 'resourcesPath', { configurable: true, value: root })
      writeFileSync(app.appUpdateConfigPath, 'updaterCacheDirName: fixture-cache\n')
      const name = 'EchoFlow-AgentMates-1.2.4-win-' + process.arch + '.exe'
      const bytes = Buffer.from('fixture installer')
      const file = { url: name, size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') }
      const updater = new DesktopNsisUpdater(null, app)
      const service = new ElectronUpdaterService(updater)
      const download = vi.fn(async (_url: URL, destination: string) => {
        writeFileSync(destination, bytes)
        return destination
      })
      Object.assign(updater, {
        getUpdateInfoAndProvider: async () => ({
          info: { version: '1.2.4', files: [file] },
          provider: { resolveFiles: () => [{ url: new URL(name, 'https://fixture.invalid/'), info: file }] },
        }),
        httpExecutor: { download },
      })
      const selection = await service.checkForUpdates()
      await service.downloadUpdate(() => {})
      await service.stageDownloadedUpdate()
      const listeners = updater.listenerCount('error')
      const errors = mode === 'direct' ? ['ENOENT'] : ['EACCES', 'ENOENT']
      spawn.mockImplementation(() => {
        const code = errors.shift()
        const child = Object.assign(new EventEmitter(), { unref() {}, pid: code ? undefined : 42 })
        if (code) queueMicrotask(() => child.emit('error', Object.assign(new Error('installer failed'), { code })))
        return child as unknown as childProcess.ChildProcess
      })
      // An unmodified BaseUpdater schedules the real Electron quit via setImmediate.
      vi.useFakeTimers({ toFake: ['setImmediate'] })
      const launch = service.quitAndInstallDownloadedUpdate({}, selection!.selectionId)
      const cancelled = service.cancelInstall(selection!.selectionId)
      await expect(Promise.resolve(launch)).rejects.toThrow('installer failed')
      expect(await cancelled).not.toBe(false)
      expect(vi.getTimerCount()).toBe(0)
      vi.useRealTimers()
      expect(service.hasStagedUpdate()).toBe(false)
      expect(service.hasDownloadedUpdate()).toBe(true)
      expect(updater.listenerCount('error')).toBe(listeners)
      expect(app.quit).not.toHaveBeenCalled()
      const failedCalls = mode === 'direct' ? 1 : 2
      expect(spawn).toHaveBeenCalledTimes(failedCalls)
      if (mode === 'elevated') expect(spawn.mock.calls[1]![0]).toBe(join(root, 'elevate.exe'))
      await service.stageDownloadedUpdate()
      vi.useFakeTimers({ toFake: ['setImmediate'] })
      const retry = service.quitAndInstallDownloadedUpdate({})
      expect(service.quitAndInstallDownloadedUpdate({})).toBe('pending')
      expect(await service.cancelInstall()).toBe(false)
      await retry
      service.quitAndInstallDownloadedUpdate({})
      expect(spawn).toHaveBeenCalledTimes(failedCalls + 1)
      expect(spawn.mock.calls.at(-1)![1]).toEqual(['--updated', '--force-run'])
      expect(download).toHaveBeenCalledTimes(1)
      expect(updater.listenerCount('error')).toBe(listeners)
    } finally {
      vi.useRealTimers()
      spawn.mockRestore()
      if (resources) Object.defineProperty(process, 'resourcesPath', resources)
      else Reflect.deleteProperty(process, 'resourcesPath')
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each(['AppImage', 'zip', 'exe', 'deb', 'rpm'] as const)('recovers a renamed %s cache receipt and reuses the corrected file after restart', async extension => {
    const root = mkdtempSync(join(tmpdir(), 'updater-old-cache-'))
    const original = process.env.APPIMAGE
    const arch = vi.spyOn(childProcess, 'execFileSync').mockReturnValue('x86_64')
    try {
      const app = fixtureApp(root, new EventEmitter())
      writeFileSync(app.appUpdateConfigPath, 'updaterCacheDirName: fixture-cache\n')
      process.env.APPIMAGE = join(root, 'running.AppImage')
      writeFileSync(process.env.APPIMAGE, 'installed')
      const suffix = extension === 'exe' ? 'win-' + process.arch + '.exe'
        : extension === 'AppImage' ? 'linux-' + (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '.AppImage'
          : extension === 'zip' ? 'mac-x64.zip' : 'linux-' + process.arch + '.' + extension
      const name = 'EchoFlow-AgentMates-1.2.4-' + suffix
      const oldName = 'EchoFlow-Code-1.2.4-' + suffix
      const bytes = Buffer.from('valid cached fixture')
      const file = { url: name, size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') }
      const pending = join(root, 'fixture-cache', 'pending')
      mkdirSync(pending, { recursive: true })
      writeFileSync(join(pending, oldName), bytes)
      writeFileSync(join(pending, 'update-info.json'), JSON.stringify({ fileName: oldName, sha512: file.sha512 }))
      const download = vi.fn(async (_url: URL, destination: string) => {
        writeFileSync(destination, bytes)
        return destination
      })
      for (let launch = 0; launch < 2; launch++) {
        // Construct a real AppUpdater without requiring the Electron runtime.
        // Only the native ZIP proxy, transport and process boundaries are mocked.
        const updater = extension === 'exe' ? new DesktopNsisUpdater(null, app)
          : extension === 'AppImage' ? new AppImageUpdater(null, app)
          : extension === 'deb' ? new DebUpdater(null, app)
          : extension === 'rpm' ? new RpmUpdater(null, app)
          : Reflect.construct(AppUpdater, [null, app], MacUpdater) as MacUpdater
        Object.defineProperty(updater, 'netSession', { value: {} })
        Object.assign(updater, {
          getUpdateInfoAndProvider: async () => ({
            info: { version: '1.2.4', files: [file] },
            provider: { resolveFiles: () => [{ url: new URL(name, 'https://fixture.invalid/'), info: file }] },
          }),
          updateDownloaded: vi.fn(async () => []),
          httpExecutor: { download },
        })
        const service = new ElectronUpdaterService(updater)
        await service.checkForUpdates()
        await service.downloadUpdate(() => {})
        await service.stageDownloadedUpdate()
        expect(service.hasStagedUpdate()).toBe(true)
        service.cancelInstall()
        expect(readFileSync(join(pending, name))).toEqual(bytes)
        expect(readFileSync(join(pending, oldName))).toEqual(bytes)
        expect(download).toHaveBeenCalledTimes(1)
      }
    } finally {
      arch.mockRestore()
      if (original === undefined) delete process.env.APPIMAGE
      else process.env.APPIMAGE = original
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each(['deb', 'rpm'] as const)('allows an explicit retry after a synchronous %s installer refusal', async format => {
    const root = mkdtempSync(join(tmpdir(), 'updater-linux-refusal-'))
    try {
      const app = fixtureApp(root, new EventEmitter())
      writeFileSync(app.appUpdateConfigPath, 'updaterCacheDirName: fixture-cache\n')
      const updater = format === 'deb' ? new DebUpdater(null, app) : new RpmUpdater(null, app)
      const bytes = Buffer.from('fixture-package')
      const url = 'fixture.' + format
      const file = { url, size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') }
      const install = vi.fn(() => { throw new Error('Package installation refused') })
      Object.defineProperty(updater, 'netSession', { value: {} })
      const download = vi.fn(async (_url: URL, destination: string) => {
        writeFileSync(destination, bytes)
        return destination
      })
      Object.assign(updater, {
        getUpdateInfoAndProvider: async () => ({
          info: { version: '1.2.4', files: [file] },
          provider: { resolveFiles: () => [{ url: new URL(url, 'https://fixture.invalid/'), info: file }] },
        }),
        httpExecutor: { download },
        hasCommand: () => true,
        detectPackageManager: () => format === 'deb' ? 'apt' : 'rpm',
        runCommandWithSudoIfNeeded: install,
      })
      const service = new ElectronUpdaterService(updater)
      const selection = await service.checkForUpdates()
      await service.downloadUpdate(() => {})
      const listeners = updater.listenerCount('error')
      for (let attempt = 1; attempt <= 2; attempt++) {
        await service.stageDownloadedUpdate(selection!.selectionId)
        expect(() => service.quitAndInstallDownloadedUpdate({}, selection!.selectionId)).toThrow('Package installation refused')
        expect(install).toHaveBeenCalledTimes(attempt)
        expect(updater.listenerCount('error')).toBe(listeners)
        expect(service.hasStagedUpdate()).toBe(false)
        expect(service.hasDownloadedUpdate()).toBe(true)
        expect(await service.cancelInstall(selection!.selectionId)).not.toBe(false)
        expect(app.relaunch).not.toHaveBeenCalled()
        expect(app.quit).not.toHaveBeenCalled()
      }
      const accepted = vi.spyOn(updater, 'quitAndInstall').mockImplementation(() => {})
      await service.stageDownloadedUpdate(selection!.selectionId)
      service.quitAndInstallDownloadedUpdate({}, selection!.selectionId)
      updater.emit('error', new Error('Late event'))
      expect(await service.cancelInstall(selection!.selectionId)).toBe(false)
      service.quitAndInstallDownloadedUpdate({}, selection!.selectionId)
      expect(accepted).toHaveBeenCalledTimes(1)
      expect(accepted).toHaveBeenCalledWith(false, true)
      expect(download).toHaveBeenCalledOnce()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it.each(['deb', 'rpm'] as const)('offers only a downloadable %s package and handles AppImage-only metadata', async format => {
    const root = mkdtempSync(join(tmpdir(), 'updater-linux-package-'))
    try {
      const app = fixtureApp(root, new EventEmitter())
      writeFileSync(app.appUpdateConfigPath, 'updaterCacheDirName: fixture-cache\n')
      const updater = format === 'deb' ? new DebUpdater(null, app) : new RpmUpdater(null, app)
      const file = (url: string) => ({ url, sha512: Buffer.alloc(64).toString('base64'), size: 1 })
      const files = [file('fixture.AppImage')]
      const getUpdateInfoAndProvider = vi.fn(async () => ({
        info: { version: '1.2.4', files: [...files] }, provider: {},
      }))
      Object.assign(updater, { getUpdateInfoAndProvider, downloadUpdate: vi.fn(async () => [join(root, 'fixture.' + format)]) })
      const service = new ElectronUpdaterService(updater, undefined, { downloadFeedUrls: ['https://fixture.invalid/'] })
      await expect(service.checkForUpdates()).rejects.toThrow('system package manager')
      await expect(service.downloadUpdate(() => {})).rejects.toThrow('No Electron update')
      expect(updater.downloadUpdate).not.toHaveBeenCalled()

      files.push(file('fixture.' + format))
      await expect(service.checkForUpdates()).resolves.toMatchObject({ version: '1.2.4' })
      await service.downloadUpdate(() => {})
      expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reproduces the upstream Windows/Linux default install on normal exit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'updater-exit-default-'))
    try {
      const events = new EventEmitter()
      const updater = new ExitUpdaterFixture(fixtureApp(root, events))
      updater.logger = null
      await updater.downloadUpdate()
      events.emit('quit', 0)

      expect(updater.install).toHaveBeenCalledWith(true, false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps the real exit hook disarmed across three updater instances and normal exits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'updater-exit-manual-'))
    try {
      for (let restart = 0; restart < 3; restart += 1) {
        const events = new EventEmitter()
        const updater = new ExitUpdaterFixture(fixtureApp(root, events))
        const service = new ElectronUpdaterService(updater)
        await service.checkForUpdates()
        await service.downloadUpdate(() => {})
        events.emit('quit', 0)

        expect(updater.install).not.toHaveBeenCalled()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('hands a staged macOS update to Squirrel only once while native completion is pending', async () => {
    const nativeUpdater = Object.assign(new EventEmitter(), { checkForUpdates: vi.fn(), quitAndInstall: vi.fn() })
    const updater = Object.assign(Object.create(MacUpdater.prototype), {
      autoRunAppAfterInstall: true,
      nativeUpdater,
      checkForUpdates: async () => ({ updateInfo: { version: '1.2.4' } }),
      downloadUpdate: async () => [],
    })
    nativeUpdater.on('update-downloaded', () => { updater.squirrelDownloadedUpdate = true })
    const service = new ElectronUpdaterService(updater)
    await service.checkForUpdates()
    await service.downloadUpdate(() => {})
    await service.stageDownloadedUpdate()
    service.quitAndInstallDownloadedUpdate({})
    // The relaunch IPC falls back to an ordinary restart if no update is staged.
    expect(service.hasStagedUpdate()).toBe(true)
    await service.stageDownloadedUpdate()
    service.quitAndInstallDownloadedUpdate({})
    nativeUpdater.emit('update-downloaded')
    expect(nativeUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(nativeUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it.each(['timeout', 'late completion', 'error', 'update-not-available'] as const)(
    'keeps one macOS handoff across %s and an explicit retry', async outcome => {
      const nativeUpdater = Object.assign(new EventEmitter(), { checkForUpdates: vi.fn(), quitAndInstall: vi.fn() })
      const updater = Object.assign(Object.create(MacUpdater.prototype), {
        autoRunAppAfterInstall: true,
        nativeUpdater,
        checkForUpdates: vi.fn(async () => ({ updateInfo: { version: '1.2.4' } })),
        downloadUpdate: vi.fn(async () => []),
      })
      // The real constructor forwards errors and remembers ZIP acceptance.
      nativeUpdater.on('error', error => updater.emit('error', error))
      nativeUpdater.on('update-downloaded', () => { updater.squirrelDownloadedUpdate = true })
      const service = new ElectronUpdaterService(updater)
      await service.checkForUpdates()
      await service.downloadUpdate(() => {})
      await service.stageDownloadedUpdate()
      service.quitAndInstallDownloadedUpdate({})
      const failed = outcome === 'error' || outcome === 'update-not-available'
      if (failed) nativeUpdater.emit(outcome, new Error('Squirrel stopped'))
      service.cancelInstall()
      if (outcome === 'late completion') nativeUpdater.emit('update-downloaded')
      expect(nativeUpdater.quitAndInstall).not.toHaveBeenCalled()
      expect(service.hasStagedUpdate()).toBe(false)
      if (!failed) {
        await service.checkForUpdates()
        expect(updater.checkForUpdates).toHaveBeenCalledTimes(1)
        await service.downloadUpdate(() => {})
        expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
      }
      await service.stageDownloadedUpdate()
      service.quitAndInstallDownloadedUpdate({})
      if (outcome !== 'late completion') nativeUpdater.emit('update-downloaded')
      expect(nativeUpdater.checkForUpdates).toHaveBeenCalledTimes(failed ? 2 : 1)
      expect(nativeUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
      expect(nativeUpdater.listenerCount('update-downloaded')).toBe(1)
      expect(nativeUpdater.listenerCount('error')).toBe(1)
      expect(nativeUpdater.listenerCount('update-not-available')).toBe(0)
      service.cancelInstall()
      await service.stageDownloadedUpdate()
      service.quitAndInstallDownloadedUpdate({})
      expect(nativeUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    },
  )

  it('keeps the macOS ZIP out of Squirrel until explicit installation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'updater-mac-manual-'))
    const archive = join(root, 'update.zip')
    writeFileSync(archive, 'fixture archive')
    const nativeEvents = new EventEmitter()
    let feed: { url: string, headers: Record<string, string> } | null = null
    let nativeDownload: Promise<void> | null = null
    const nativeUpdater = Object.assign(nativeEvents, {
      setFeedURL: vi.fn((next: NonNullable<typeof feed>) => { feed = next }),
      checkForUpdates: vi.fn(() => {
        nativeDownload = (async () => {
          const metadata = await fetch(feed!.url, { headers: feed!.headers })
          const { url } = await metadata.json() as { url: string }
          const response = await fetch(url)
          expect(await response.text()).toBe('fixture archive')
          nativeEvents.emit('update-downloaded')
        })()
      }),
      quitAndInstall: vi.fn(),
    })
    type MacFixture = ElectronUpdaterLike & {
      server?: Server
      squirrelDownloadedUpdate: boolean
      updateDownloaded(fileInfo: unknown, event: unknown): Promise<unknown>
      closeServerIfExists(): void
    }
    // Skip the constructor's require('electron') so this runs on every OS.
    // Download completion and quitAndInstall still use the locked dependency's
    // real implementation; only Squirrel itself is replaced with loopback I/O.
    const updater = Object.assign(Object.create(MacUpdater.prototype), {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      autoRunAppAfterInstall: true,
      squirrelDownloadedUpdate: false,
      nativeUpdater,
      app: fixtureApp(root, new EventEmitter()),
      dispatchUpdateDownloaded: vi.fn(),
      checkForUpdates: vi.fn(async () => ({ updateInfo: { version: '1.2.4' } })),
    }) as MacFixture
    updater.downloadUpdate = vi.fn(() => updater.updateDownloaded({
      url: new URL('https://fixture.invalid/update.zip'),
      info: { size: Buffer.byteLength('fixture archive') },
    }, { downloadedFile: archive, version: '1.2.4' }))
    nativeEvents.on('update-downloaded', () => { updater.squirrelDownloadedUpdate = true })

    try {
      const service = new ElectronUpdaterService(updater)
      await service.checkForUpdates()
      await service.downloadUpdate(() => {})

      expect(nativeUpdater.setFeedURL).toHaveBeenCalledTimes(1)
      expect(nativeUpdater.checkForUpdates).not.toHaveBeenCalled()
      expect(nativeUpdater.quitAndInstall).not.toHaveBeenCalled()
      expect(service.hasStagedUpdate()).toBe(false)

      service.stageDownloadedUpdate()
      service.quitAndInstallDownloadedUpdate({})
      await nativeDownload

      expect(nativeUpdater.checkForUpdates).toHaveBeenCalledTimes(1)
      expect(nativeUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    } finally {
      await nativeDownload
      if (updater.server?.listening) {
        await new Promise<void>(resolve => updater.server!.close(() => resolve()))
      }
      rmSync(root, { recursive: true, force: true })
    }
  })
})
