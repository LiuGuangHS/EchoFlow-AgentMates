import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppImageUpdater } from 'electron-updater/out/AppImageUpdater'
import { BaseUpdater } from 'electron-updater/out/BaseUpdater'
import { DebUpdater, RpmUpdater } from 'electron-updater'
import { MacUpdater } from 'electron-updater/out/MacUpdater'
import type { AppAdapter } from 'electron-updater/out/AppAdapter'
import { ElectronUpdaterService, type ElectronUpdaterLike } from './updater'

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

  function appImage(mirrors = false) {
    const app = fixtureApp(root, new EventEmitter())
    writeFileSync(app.appUpdateConfigPath, 'updaterCacheDirName: fixture-cache\n')
    const updater = new AppImageUpdater(null, app)
    const name = 'EchoFlow-AgentMates-1.2.4-linux-x86_64.AppImage'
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
    const service = new ElectronUpdaterService(updater, undefined, mirrors ? { downloadFeedUrls: [feed] } : {})
    Object.assign(updater, { httpExecutor: { download } })
    return { service, release, download, updater, pending: join(root, 'fixture-cache', 'pending', name) }
  }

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
    const { service, updater, download, pending } = appImage()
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
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1)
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
  it.each(['deb', 'rpm'] as const)('offers only a downloadable %s package and handles AppImage-only metadata', async format => {
    const root = mkdtempSync(join(tmpdir(), 'updater-linux-package-'))
    try {
      const app = fixtureApp(root, new EventEmitter())
      const updater = format === 'deb' ? new DebUpdater(null, app) : new RpmUpdater(null, app)
      const file = (url: string) => ({ url, sha512: Buffer.alloc(64).toString('base64'), size: 1 })
      const files = [file('fixture.AppImage')]
      const getUpdateInfoAndProvider = vi.fn(async () => ({
        info: { version: '1.2.4', files: [...files] }, provider: {},
      }))
      Object.assign(updater, { getUpdateInfoAndProvider, downloadUpdate: vi.fn() })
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
