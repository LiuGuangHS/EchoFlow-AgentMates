import { act, fireEvent, render } from '@testing-library/react'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { MacUpdater } from 'electron-updater/out/MacUpdater'
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { browserHost } from '../lib/desktopHost/browserHost'
import { createElectronHost } from '../lib/desktopHost/electronHost'
import type { DesktopUpdateDownloadEvent } from '../lib/desktopHost/types'
import { ELECTRON_IPC_CHANNELS, type ElectronIpcChannel } from '../../electron/ipc/channels'
import { ElectronUpdaterService, type ElectronUpdaterLike } from '../../electron/services/updater'
import { ElectronServerRuntime } from '../../electron/services/serverRuntime'

const check = vi.fn()
const relaunch = vi.fn()
const invoke = vi.fn()

vi.mock('@tauri-apps/plugin-updater', () => ({
  check,
}))

vi.mock('@tauri-apps/plugin-process', () => ({
  relaunch,
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke,
}))

function installElectronUpdateHost() {
  window.desktopHost = {
    ...browserHost,
    kind: 'electron',
    isDesktop: true,
    capabilities: {
      ...browserHost.capabilities,
      updates: true,
    },
    updates: {
      ...browserHost.updates,
      check,
      prepareInstall: () => invoke('prepare_for_update_install'),
      cancelInstall: () => invoke('cancel_update_install'),
      relaunch,
    },
  }
}

describe('updateStore', () => {
  beforeEach(() => {
    check.mockReset()
    relaunch.mockReset()
    invoke.mockReset()
    window.localStorage.clear()
    installElectronUpdateHost()
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
    Reflect.deleteProperty(window, '__TAURI__')
  })

  it('stores available update metadata after a successful check', async () => {
    const download = vi.fn(async (onEvent?: (event: unknown) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 200 } })
      onEvent?.({ event: 'Progress', data: { chunkLength: 200 } })
      onEvent?.({ event: 'Finished' })
    })
    const update = {
      version: '0.2.0',
      body: 'Bug fixes and performance improvements',
      download,
      close: vi.fn().mockResolvedValue(undefined),
    }
    check.mockResolvedValue(update)

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    const result = await useUpdateStore.getState().checkForUpdates()

    expect(result).toBe(update)
    expect(useUpdateStore.getState().availableVersion).toBe('0.2.0')
    expect(useUpdateStore.getState().releaseNotes).toBe('Bug fixes and performance improvements')
    expect(download).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().status).toBe('downloaded')
    expect(useUpdateStore.getState().shouldPrompt).toBe(true)
  })

  it('treats same-version update metadata as already up to date', async () => {
    const download = vi.fn().mockResolvedValue(undefined)
    const close = vi.fn().mockResolvedValue(undefined)
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        ...browserHost.capabilities,
        updates: true,
      },
      app: {
        ...browserHost.app,
        getVersion: vi.fn().mockResolvedValue('0.4.1'),
      },
      updates: {
        ...browserHost.updates,
        check: vi.fn().mockResolvedValue({
          version: '0.4.1',
          body: 'Already installed',
          download,
          close,
        }),
      },
    }

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await expect(useUpdateStore.getState().checkForUpdates()).resolves.toBeNull()

    expect(download).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().status).toBe('up-to-date')
    expect(useUpdateStore.getState().availableVersion).toBeNull()
    expect(useUpdateStore.getState().shouldPrompt).toBe(false)
  })

  it.each([
    ['1.2.0-rc.1', '1.2.0', true],
    [' V1.2.0-rc.2 ', 'v1.2.0-rc.10', true],
    ['1.2.0-rc.10', '1.2.0-rc.2', false],
    ['1.2.0', '1.2.0-rc.1', false],
    ['v1.2.0+build.1', ' V1.2.0+build.2 ', false],
    ['1.2.0', '1.1.9', false],
    ['unknown', '1.2.0', true],
    ['1.2.0', '1.1.9-invalid.01', true],
  ] as const)('checks installed %s against offered %s (available: %s)', async (installed, offered, available) => {
    window.desktopHost = {
      ...window.desktopHost!,
      app: { ...browserHost.app, getVersion: async () => installed },
    }
    const update = { version: offered, download: vi.fn(), close: vi.fn() }
    check.mockResolvedValue(update)
    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    const result = await useUpdateStore.getState().checkForUpdates({ autoDownload: false })

    expect(result).toBe(available ? update : null)
    expect(useUpdateStore.getState().status).toBe(available ? 'available' : 'up-to-date')
    expect(useUpdateStore.getState().availableVersion).toBe(available ? offered : null)
    expect(update.close).toHaveBeenCalledTimes(available ? 0 : 1)
    expect(update.download).not.toHaveBeenCalled()
  })

  it('keeps a dismissed prerelease quiet and offers the final release of the same version', async () => {
    window.desktopHost = {
      ...window.desktopHost!,
      app: { ...browserHost.app, getVersion: async () => '1.2.0-beta.1' },
    }
    const candidate = 'V1.2.0-rc.1+build.7'
    const download = vi.fn().mockResolvedValue(undefined)
    check
      .mockResolvedValueOnce({ version: candidate, download, close: vi.fn() })
      .mockResolvedValueOnce({ version: candidate, download, close: vi.fn() })
      .mockResolvedValueOnce({ version: '1.2.0', download, close: vi.fn() })
    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates()
    expect(useUpdateStore.getState().shouldPrompt).toBe(true)
    useUpdateStore.getState().dismissPrompt()
    expect(window.localStorage.getItem('agentmates-dismissed-update-version')).toBe(candidate)

    await useUpdateStore.getState().checkForUpdates({ silent: true })
    expect(useUpdateStore.getState().shouldPrompt).toBe(false)
    expect(download).toHaveBeenCalledTimes(1)

    await useUpdateStore.getState().checkForUpdates({ silent: true })
    await Promise.resolve()
    expect(useUpdateStore.getState().availableVersion).toBe('1.2.0')
    expect(useUpdateStore.getState().shouldPrompt).toBe(true)
    expect(download).toHaveBeenCalledTimes(2)
  })

  it('checks, installs, and relaunches through an injected desktop host', async () => {
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
    const download = vi.fn(async (onEvent?: (event: unknown) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 100 } })
      onEvent?.({ event: 'Progress', data: { chunkLength: 100 } })
      onEvent?.({ event: 'Finished' })
    })
    const install = vi.fn().mockResolvedValue(undefined)
    const checkUpdate = vi.fn().mockResolvedValue({
      version: '0.4.0',
      body: 'Electron host update',
      download,
      install,
      close: vi.fn().mockResolvedValue(undefined),
    })
    const prepareInstall = vi.fn().mockResolvedValue(undefined)
    const relaunchHost = vi.fn().mockResolvedValue(undefined)

    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        ...browserHost.capabilities,
        updates: true,
      },
      updates: {
        ...browserHost.updates,
        check: checkUpdate,
        prepareInstall,
        relaunch: relaunchHost,
      },
    }

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    const result = await useUpdateStore.getState().checkForUpdates()
    await useUpdateStore.getState().installUpdate()

    expect(result?.version).toBe('0.4.0')
    expect(checkUpdate).toHaveBeenCalledWith(undefined)
    expect(download).toHaveBeenCalledTimes(1)
    expect(prepareInstall).toHaveBeenCalledTimes(1)
    expect(install).toHaveBeenCalledTimes(1)
    expect(relaunchHost).toHaveBeenCalledTimes(1)
    expect(invoke).not.toHaveBeenCalled()
    expect(relaunch).not.toHaveBeenCalled()
  })

  it('does not show the global prompt while a background download is still running', async () => {
    let finishDownload!: () => void
    const download = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishDownload = resolve
        }),
    )
    check.mockResolvedValue({
      version: '0.2.0',
      body: 'Notes',
      download,
      close: vi.fn().mockResolvedValue(undefined),
    })

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates()

    expect(download).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().status).toBe('downloading')
    expect(useUpdateStore.getState().shouldPrompt).toBe(false)

    finishDownload()
    await Promise.resolve()

    expect(useUpdateStore.getState().status).toBe('downloaded')
    expect(useUpdateStore.getState().shouldPrompt).toBe(true)
  })

  it('reuses the in-flight background download when checking again', async () => {
    let finishDownload!: () => void
    const download = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishDownload = resolve
        }),
    )
    const update = {
      version: '0.2.0',
      body: 'Notes',
      download,
      close: vi.fn().mockResolvedValue(undefined),
    }
    check.mockResolvedValue(update)

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates()
    await useUpdateStore.getState().checkForUpdates()

    expect(check).toHaveBeenCalledTimes(1)
    expect(download).toHaveBeenCalledTimes(1)

    finishDownload()
    await Promise.resolve()

    expect(useUpdateStore.getState().status).toBe('downloaded')
  })

  it.each([false, true])('keeps a foreground download running when a non-background check runs (silent=%s)', async silent => {
    let finishDownload!: () => void
    let progressListener: ((event: { event: string, data?: { chunkLength?: number, contentLength?: number | null } }) => void) | undefined
    const download = vi.fn((onEvent: typeof progressListener) => {
      progressListener = onEvent
      return new Promise<void>((resolve) => {
        finishDownload = resolve
      })
    })
    const update = { version: '0.2.0', body: 'Notes', download, close: vi.fn().mockResolvedValue(undefined) }
    check.mockResolvedValue(update)

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')
    const store = useUpdateStore.getState()
    await store.checkForUpdates({ autoDownload: false })
    const downloading = store.downloadUpdate()
    await Promise.resolve()
    progressListener?.({ event: 'Started', data: { contentLength: 100 } })
    progressListener?.({ event: 'Progress', data: { chunkLength: 40 } })
    expect(useUpdateStore.getState()).toMatchObject({ status: 'downloading', progressPercent: 40 })

    check.mockRejectedValueOnce(new Error('offline during download'))
    await store.checkForUpdates({ silent, autoDownload: false })

    expect(useUpdateStore.getState()).toMatchObject({
      status: 'downloading',
      progressPercent: 40,
      availableVersion: '0.2.0',
      error: null,
    })
    expect(update.close).not.toHaveBeenCalled()
    expect(download).toHaveBeenCalledTimes(1)

    progressListener?.({ event: 'Finished' })
    finishDownload()
    await downloading
    expect(useUpdateStore.getState().status).toBe('downloaded')
  })

  it('does not let a check that started earlier reset the progress of a download that began meanwhile', async () => {
    let resolveCheck!: (value: unknown) => void
    let finishDownload!: () => void
    const download = vi.fn(() => new Promise<void>((resolve) => { finishDownload = resolve }))
    const update = { version: '0.2.0', body: 'Notes', download, close: vi.fn().mockResolvedValue(undefined) }
    check.mockResolvedValueOnce(update).mockImplementationOnce(() => new Promise(resolve => { resolveCheck = resolve }))

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')
    const store = useUpdateStore.getState()
    await store.checkForUpdates({ autoDownload: false })

    // The second check is in flight (status 'checking') when the user starts a download.
    const staleCheck = store.checkForUpdates({ autoDownload: false })
    expect(useUpdateStore.getState().status).toBe('checking')
    const downloading = store.downloadUpdate()
    await Promise.resolve()
    expect(useUpdateStore.getState().status).toBe('downloading')

    resolveCheck({ version: '0.2.0', body: 'Notes', download: vi.fn(), close: vi.fn() })
    await staleCheck

    expect(useUpdateStore.getState().status).toBe('downloading')
    expect(useUpdateStore.getState().error).toBeNull()
    finishDownload()
    await downloading
    expect(useUpdateStore.getState().status).toBe('downloaded')
    expect(download).toHaveBeenCalledTimes(1)
  })

  it('does not cancel the freshly checked update when replacing an older wrapper', async () => {
    const oldClose = vi.fn().mockResolvedValue(undefined)
    const download = vi.fn(async (onEvent?: (event: unknown) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 100 } })
      onEvent?.({ event: 'Finished' })
    })

    check
      .mockResolvedValueOnce({
        version: '0.2.0',
        body: 'Notes',
        download: vi.fn().mockResolvedValue(undefined),
        close: oldClose,
      })
      .mockResolvedValueOnce({
        version: '0.2.0',
        body: 'Notes',
        download,
        close: vi.fn().mockResolvedValue(undefined),
      })

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates({ autoDownload: false })
    await useUpdateStore.getState().checkForUpdates({ autoDownload: false })
    await useUpdateStore.getState().downloadUpdate()

    expect(oldClose).not.toHaveBeenCalled()
    expect(download).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().status).toBe('downloaded')
  })

  it.each([true, false])('reselects the Electron release after a failed recheck (silent=%s)', async silent => {
    const updater: ElectronUpdaterLike = {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      checkForUpdates: vi.fn()
        .mockResolvedValueOnce({ updateInfo: { version: '0.2.0' } })
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce({ updateInfo: { version: '0.2.0' } }),
      downloadUpdate: vi.fn(async () => {}),
      quitAndInstall: vi.fn(),
      on: () => updater,
      off: () => updater,
    }
    const service = new ElectronUpdaterService(updater)
    check.mockImplementation(async () => {
      const info = await service.checkForUpdates()
      return { ...info, download: () => service.downloadUpdate(() => {}), close: vi.fn() }
    })
    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')
    const store = useUpdateStore.getState()
    await store.checkForUpdates({ autoDownload: false })
    await store.checkForUpdates({ silent })
    await store.downloadUpdate()

    expect(check).toHaveBeenCalledTimes(3)
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(service.hasDownloadedUpdate()).toBe(true)
    expect(useUpdateStore.getState().status).toBe('downloaded')
  })

  it.each(['downloadUpdate', 'installUpdate'] as const)('stops %s when recovery selects a different release', async action => {
    const stale = { version: '0.2.0', download: vi.fn(), install: vi.fn(), close: vi.fn() }
    const fresh = { version: '0.3.0', download: vi.fn(), install: vi.fn(), close: vi.fn() }
    check.mockResolvedValueOnce(stale).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(fresh)
    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')
    const store = useUpdateStore.getState()
    await store.checkForUpdates({ autoDownload: false })
    await store.checkForUpdates({ silent: true })
    await store[action]()

    expect(useUpdateStore.getState()).toMatchObject({ status: 'available', availableVersion: '0.3.0' })
    expect(stale.download).not.toHaveBeenCalled()
    expect(fresh.download).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
    await store.downloadUpdate()
    expect(fresh.download).toHaveBeenCalledTimes(1)
  })

  it('passes the configured manual update proxy to update checks', async () => {
    const update = {
      version: '0.2.0',
      body: 'Bug fixes and performance improvements',
      download: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    check.mockResolvedValue(update)

    vi.resetModules()
    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.setState({
      updateProxy: {
        mode: 'manual',
        url: 'http://127.0.0.1:7890',
      },
    })
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates()

    expect(check).toHaveBeenCalledWith({ proxy: 'http://127.0.0.1:7890' })
  })

  it('does not re-prompt for the same version after dismissing once', async () => {
    const download = vi.fn(async (onEvent?: (event: unknown) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 100 } })
      onEvent?.({ event: 'Finished' })
    })
    check.mockResolvedValue({
      version: '0.2.0',
      body: 'Bug fixes and performance improvements',
      download,
      close: vi.fn().mockResolvedValue(undefined),
    })

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates()
    useUpdateStore.getState().dismissPrompt()

    expect(useUpdateStore.getState().shouldPrompt).toBe(false)
    expect(window.localStorage.getItem('agentmates-dismissed-update-version')).toBe('0.2.0')

    await useUpdateStore.getState().checkForUpdates({ silent: true })

    expect(useUpdateStore.getState().status).toBe('available')
    expect(useUpdateStore.getState().availableVersion).toBe('0.2.0')
    expect(useUpdateStore.getState().shouldPrompt).toBe(false)
    expect(download).toHaveBeenCalledTimes(1)
  })

  it('honors the existing Later fixture across repeated startups until explicit installation', async () => {
    vi.useFakeTimers()
    try {
      // Existing releases already persist this string; no new schema is needed.
      window.localStorage.setItem('agentmates-dismissed-update-version', '0.2.0')
      const download = vi.fn().mockResolvedValue(undefined)
      const install = vi.fn().mockResolvedValue(undefined)
      check.mockResolvedValue({ version: '0.2.0', download, install, close: vi.fn() })

      for (let restart = 0; restart < 3; restart += 1) {
        vi.resetModules()
        const { useUpdateStore } = await import('./updateStore')
        const startup = useUpdateStore.getState().initialize()
        await vi.advanceTimersByTimeAsync(5000)
        await startup

        expect(useUpdateStore.getState().availableVersion).toBe('0.2.0')
        expect(useUpdateStore.getState().shouldPrompt).toBe(false)
        expect(download).not.toHaveBeenCalled()
        expect(install).not.toHaveBeenCalled()
        expect(relaunch).not.toHaveBeenCalled()
      }

      const { useUpdateStore } = await import('./updateStore')
      await useUpdateStore.getState().installUpdate()

      expect(download).toHaveBeenCalledTimes(1)
      expect(install).toHaveBeenCalledTimes(1)
      expect(relaunch).toHaveBeenCalledTimes(1)
      expect(window.localStorage.getItem('agentmates-dismissed-update-version')).toBeNull()
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  describe('update connection changes', () => {
    async function setup() {
      vi.resetModules()
      const { useUpdateStore: updates } = await import('./updateStore')
      const { useSettingsStore: settings } = await import('./settingsStore')
      const { endConnection } = await import('../api/connectionLifetime')
      return { updates, settings, endConnection }
    }

    it('keeps startup, periodic and online checks on their own connection', async () => {
      vi.useFakeTimers()
      try {
        check.mockResolvedValue(null)
        const { updates, settings, endConnection } = await setup()
        const first = updates.getState().initialize()
        await vi.advanceTimersByTimeAsync(3000)
        endConnection()
        window.dispatchEvent(new Event('online'))
        await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000)
        await first
        expect(check).not.toHaveBeenCalled()

        settings.setState({ autoUpdateEnabled: true })
        const second = updates.getState().initialize()
        await vi.advanceTimersByTimeAsync(3000)
        endConnection()
        settings.setState({ autoUpdateEnabled: true })
        const third = updates.getState().initialize()
        await vi.advanceTimersByTimeAsync(2500)
        expect(check).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(2500)
        await Promise.all([second, third])
        expect(check).toHaveBeenCalledOnce()
        endConnection()
      } finally {
        vi.clearAllTimers()
        vi.useRealTimers()
      }
    })

    it.each(['reply', 'failure', 'version'] as const)('ignores a late %s after A → B → A', async stage => {
      const { updates, settings, endConnection } = await setup()
      const old = { version: '0.2.0', download: vi.fn(), close: vi.fn() }
      const current = { version: '0.3.0', download: vi.fn(), close: vi.fn() }
      let release!: () => void
      const delayed = new Promise<void>(resolve => { release = resolve })
      if (stage === 'version') {
        window.desktopHost = {
          ...window.desktopHost!,
          app: { ...browserHost.app, getVersion: vi.fn().mockImplementationOnce(async () => {
            await delayed
            return '0.1.0'
          }).mockResolvedValue('0.1.0') },
        }
        check.mockResolvedValueOnce(old)
      } else {
        check.mockImplementationOnce(async () => {
          await delayed
          if (stage === 'failure') throw new Error('stale')
          return old
        })
      }
      const previous = updates.getState().checkForUpdates({ silent: true })
      await Promise.resolve()
      endConnection()
      endConnection()
      settings.setState({ autoUpdateEnabled: true })
      expect.soft(updates.getState().status).toBe('idle')
      check.mockResolvedValueOnce(current)
      await updates.getState().checkForUpdates({ autoDownload: false })
      release()
      expect(await previous).toBeNull()
      expect(updates.getState()).toMatchObject({ status: 'available', availableVersion: current.version, error: null })
      expect(old.download).not.toHaveBeenCalled()
      expect(current.close).not.toHaveBeenCalled()
      await updates.getState().downloadUpdate()
      expect(current.download).toHaveBeenCalledOnce()
    })

    it.each(['disabled', 'replaced', 'enabled'] as const)('rechecks automatic intent during proxy recovery (%s)', async state => {
      const { updates, settings, endConnection } = await setup()
      let release!: () => void
      const closing = new Promise<void>(resolve => { release = resolve })
      const old = { version: '0.2.0', download: vi.fn(), close: vi.fn(() => closing) }
      const fresh = { version: '0.2.0', download: vi.fn(), close: vi.fn() }
      check.mockResolvedValueOnce(old).mockResolvedValueOnce(fresh)
      const checking = updates.getState().checkForUpdates({ silent: true })
      settings.setState({ updateProxy: { mode: 'manual', url: 'http://beta.invalid:8080' } })
      await checking
      expect(old.close).toHaveBeenCalledOnce()
      if (state === 'disabled') settings.setState({ autoUpdateEnabled: false })
      if (state === 'replaced') {
        endConnection()
        settings.setState({ autoUpdateEnabled: true })
      }
      release()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(check).toHaveBeenCalledTimes(state === 'enabled' ? 2 : 1)
      expect(fresh.download).toHaveBeenCalledTimes(state === 'enabled' ? 1 : 0)
    })

    it('does not promote a manual check made while disabled into an automatic download', async () => {
      const { updates, settings, endConnection } = await setup()
      endConnection()
      settings.setState({ autoUpdateEnabled: false })
      const update = { version: '0.2.0', download: vi.fn(), close: vi.fn() }
      check.mockResolvedValue(update)
      const manual = updates.getState().checkForUpdates()
      settings.setState({ autoUpdateEnabled: true })
      expect(await manual).toBe(update)
      expect(update.download).not.toHaveBeenCalled()
      await updates.getState().downloadUpdate()
      expect(update.download).toHaveBeenCalledOnce()
    })

    it('stops an implicit download when automatic updates are disabled during the recovery check', async () => {
      const { updates, settings } = await setup()
      let finish!: () => void
      const delayed = new Promise<void>(resolve => { finish = resolve })
      const update = { version: '0.2.0', download: vi.fn(), close: vi.fn() }
      check.mockResolvedValueOnce(update).mockImplementationOnce(async () => {
        await delayed
        return update
      })
      const manual = updates.getState().checkForUpdates()
      settings.setState({ updateProxy: { mode: 'manual', url: 'http://beta.invalid:8080' } })
      await manual
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2))
      settings.setState({ autoUpdateEnabled: false })
      finish()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(update.download).not.toHaveBeenCalled()
      expect(updates.getState().status).toBe('available')
    })

    it('checks the new proxy when a download finished before the new settings loaded', async () => {
      vi.useFakeTimers()
      try {
        const { updates, settings, endConnection } = await setup()
        const proxy = { mode: 'manual' as const, url: 'http://beta.invalid:8080' }
        const download = vi.fn().mockResolvedValue(undefined)
        check.mockResolvedValueOnce({ version: '0.2.0', download, close: vi.fn() }).mockResolvedValueOnce(null)
        await updates.getState().checkForUpdates()
        endConnection()
        settings.setState({ autoUpdateEnabled: true, updateProxy: proxy, updateProxyPending: false })
        const startup = updates.getState().initialize()
        expect(updates.getState().shouldPrompt).toBe(false)
        await vi.advanceTimersByTimeAsync(5000)
        await startup
        expect(check).toHaveBeenNthCalledWith(2, { proxy: proxy.url })
        expect(download).toHaveBeenCalledOnce()
        expect(updates.getState().status).toBe('up-to-date')
        endConnection()
      } finally {
        vi.clearAllTimers()
        vi.useRealTimers()
      }
    })

    it('keeps an accepted download through a connection change and does not restart it on startup', async () => {
      vi.useFakeTimers()
      try {
        const { updates, settings, endConnection } = await setup()
        const proxy = { mode: 'manual' as const, url: 'http://alpha.invalid:8080' }
        settings.setState({ updateProxy: proxy })
        let finish!: () => void
        const download = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
        const update = { version: '0.2.0', download, close: vi.fn() }
        check.mockResolvedValue(update)
        await updates.getState().checkForUpdates({ silent: true })
        const running = updates.getState().downloadUpdate()
        endConnection()
        finish()
        await running
        expect(updates.getState()).toMatchObject({ status: 'downloaded', shouldPrompt: false })
        settings.setState({ autoUpdateEnabled: true, updateProxy: proxy, updateProxyPending: false })
        const startup = updates.getState().initialize()
        await vi.advanceTimersByTimeAsync(5000)
        await startup
        expect(updates.getState().shouldPrompt).toBe(true)
        expect(check).toHaveBeenCalledOnce()
        expect(download).toHaveBeenCalledOnce()
        expect(update.close).not.toHaveBeenCalled()
        endConnection()
      } finally {
        vi.clearAllTimers()
        vi.useRealTimers()
      }
    })
  })

  it('does not start automatic checks after automatic updates have been disabled', async () => {
    vi.resetModules()
    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.setState({ autoUpdateEnabled: false })
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().initialize()
    await useUpdateStore.getState().checkForUpdates({ silent: true })

    expect(check).not.toHaveBeenCalled()
    expect(useUpdateStore.getState().status).toBe('idle')
  })

  it('honors disabling automatic updates during the startup delay', async () => {
    vi.useFakeTimers()
    try {
      vi.resetModules()
      const { useSettingsStore } = await import('./settingsStore')
      useSettingsStore.setState({ autoUpdateEnabled: true })
      const { useUpdateStore } = await import('./updateStore')
      const startup = useUpdateStore.getState().initialize()

      useSettingsStore.setState({ autoUpdateEnabled: false })
      await vi.advanceTimersByTimeAsync(5000)
      await startup

      expect(check).not.toHaveBeenCalled()
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('starts a fresh automatic check when re-enabled after a skipped startup check', async () => {
    vi.useFakeTimers()
    try {
      check.mockResolvedValue(null)
      vi.resetModules()
      const { useSettingsStore } = await import('./settingsStore')
      const { useUpdateStore } = await import('./updateStore')
      const firstStartup = useUpdateStore.getState().initialize()
      useSettingsStore.setState({ autoUpdateEnabled: false })
      await vi.advanceTimersByTimeAsync(5000)
      await firstStartup
      expect(check).not.toHaveBeenCalled()

      useSettingsStore.setState({ autoUpdateEnabled: true })
      const nextStartup = useUpdateStore.getState().initialize()
      const duplicateStartup = useUpdateStore.getState().initialize()
      await vi.advanceTimersByTimeAsync(5000)
      await Promise.all([nextStartup, duplicateStartup])

      expect(check).toHaveBeenCalledTimes(1)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('keeps manual checking and explicit installation available with automatic updates disabled', async () => {
    vi.useFakeTimers()
    try {
      const download = vi.fn().mockResolvedValue(undefined)
      const install = vi.fn().mockResolvedValue(undefined)
      check.mockResolvedValue({ version: '0.2.0', download, install, close: vi.fn() })
      vi.resetModules()
      const { useSettingsStore } = await import('./settingsStore')
      useSettingsStore.setState({ autoUpdateEnabled: false })
      const { useUpdateStore } = await import('./updateStore')

      await useUpdateStore.getState().checkForUpdates()

      expect(check).toHaveBeenCalledTimes(1)
      expect(download).not.toHaveBeenCalled()
      expect(useUpdateStore.getState().status).toBe('available')
      expect(useUpdateStore.getState().shouldPrompt).toBe(false)

      await useUpdateStore.getState().installUpdate()

      expect(download).toHaveBeenCalledTimes(1)
      expect(install).toHaveBeenCalledTimes(1)
      expect(relaunch).toHaveBeenCalledTimes(1)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('does not start a background download if automatic updates are disabled while checking', async () => {
    const download = vi.fn().mockResolvedValue(undefined)
    let resolveCheck!: (update: unknown) => void
    check.mockImplementation(() => new Promise(resolve => { resolveCheck = resolve }))
    vi.resetModules()
    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.setState({ autoUpdateEnabled: true })
    const { useUpdateStore } = await import('./updateStore')
    const checking = useUpdateStore.getState().checkForUpdates({ silent: true })

    useSettingsStore.setState({ autoUpdateEnabled: false })
    resolveCheck({ version: '0.2.0', download, close: vi.fn() })
    await checking

    expect(download).not.toHaveBeenCalled()
    expect(useUpdateStore.getState().shouldPrompt).toBe(false)
  })

  it('keeps a finishing download quiet when automatic updates have been disabled', async () => {
    let finishDownload!: () => void
    const download = vi.fn(() => new Promise<void>(resolve => { finishDownload = resolve }))
    check.mockResolvedValue({ version: '0.2.0', download, close: vi.fn() })
    vi.resetModules()
    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.setState({ autoUpdateEnabled: true })
    const { useUpdateStore } = await import('./updateStore')
    await useUpdateStore.getState().checkForUpdates({ silent: true })
    const downloading = useUpdateStore.getState().downloadUpdate()

    useSettingsStore.setState({ autoUpdateEnabled: false })
    finishDownload()
    await downloading

    expect(useUpdateStore.getState().status).toBe('downloaded')
    expect(useUpdateStore.getState().shouldPrompt).toBe(false)
  })

  it('keeps one install selection across shutdown, manual checks and a second click', async () => {
    let finishShutdown!: () => void
    const shutdown = new Promise<void>(resolve => { finishShutdown = resolve })
    const first = { version: '0.2.0', selectionId: 'a'.repeat(64), download: vi.fn(), install: vi.fn(), close: vi.fn() }
    const replacement = { ...first, selectionId: 'b'.repeat(64), download: vi.fn(), install: vi.fn() }
    check.mockResolvedValueOnce(first).mockResolvedValue(replacement)
    invoke.mockReturnValue(shutdown)
    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')
    const store = useUpdateStore.getState()
    await store.checkForUpdates({ autoDownload: false })
    await store.downloadUpdate()
    vi.useFakeTimers()
    try {
      const installing = store.installUpdate()
      expect(useUpdateStore.getState().status).toBe('installing')
      const again = store.installUpdate()
      await store.checkForUpdates()
      await store.downloadUpdate()
      finishShutdown()
      await Promise.all([installing, again])
      await store.checkForUpdates({ silent: true })
      expect(useUpdateStore.getState().status).toBe('restarting')
      expect(check).toHaveBeenCalledTimes(1)
      expect(invoke).toHaveBeenCalledTimes(1)
      expect(first.install).toHaveBeenCalledTimes(1)
      expect(replacement.download).not.toHaveBeenCalled()
      expect(replacement.install).not.toHaveBeenCalled()
      expect(relaunch).toHaveBeenCalledExactlyOnceWith(first.selectionId)
    } finally {
      finishShutdown()
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('requires another action for changed bytes of the same version after a failed recheck', async () => {
    const first = { version: '0.2.0', selectionId: 'a'.repeat(64), close: vi.fn() }
    const replacement = { ...first, selectionId: 'b'.repeat(64), download: vi.fn(), install: vi.fn() }
    check.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(replacement)
    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')
    const store = useUpdateStore.getState()
    await store.checkForUpdates({ autoDownload: false })
    await store.checkForUpdates({ silent: true })
    vi.useFakeTimers()
    try {
      await store.installUpdate()
      expect(useUpdateStore.getState().status).toBe('available')
      expect(replacement.download).not.toHaveBeenCalled()
      expect(invoke).not.toHaveBeenCalled()
      await store.installUpdate()
      expect(replacement.install).toHaveBeenCalledTimes(1)
      expect(relaunch).toHaveBeenCalledExactlyOnceWith(replacement.selectionId)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it.each(['rejected', 'watchdog'] as const)('retries a %s restart through the real Electron host and updater without losing its download', async (failure) => {
    vi.useFakeTimers()
    try {
      const updater: ElectronUpdaterLike = {
        autoDownload: true,
        autoInstallOnAppQuit: true,
        checkForUpdates: vi.fn(async () => ({ updateInfo: { version: '0.2.0' } })),
        downloadUpdate: vi.fn(async () => {}),
        quitAndInstall: vi.fn(),
        on: () => updater,
        off: () => updater,
      }
      const service = new ElectronUpdaterService(updater)
      let downloadHandler: ((event: DesktopUpdateDownloadEvent) => void) | null = null
      let firstRelaunch = true
      window.desktopHost = createElectronHost({
        async invoke<T>(channel: ElectronIpcChannel) {
          let result: unknown
          switch (channel) {
            case ELECTRON_IPC_CHANNELS.appGetVersion: result = '0.1.0'; break
            case ELECTRON_IPC_CHANNELS.updateCheck: result = await service.checkForUpdates(); break
            case ELECTRON_IPC_CHANNELS.updateDownload:
              await service.downloadUpdate(event => downloadHandler?.(event))
              break
            case ELECTRON_IPC_CHANNELS.updateInstall: service.stageDownloadedUpdate(); break
            case ELECTRON_IPC_CHANNELS.updateCancelInstall: service.cancelInstall(); break
            case ELECTRON_IPC_CHANNELS.updatePrepareInstall: break
            case ELECTRON_IPC_CHANNELS.runtimeGetServerUrl: result = 'http://127.0.0.1:3456'; break
            case ELECTRON_IPC_CHANNELS.updateRelaunch:
              if (firstRelaunch) {
                firstRelaunch = false
                if (failure === 'rejected') throw new Error('fixture restart failed')
                break
              }
              service.quitAndInstallDownloadedUpdate({})
              break
            default: throw new Error(`Unexpected fixture IPC: ${channel}`)
          }
          return result as T
        },
        async subscribe(_channel, handler) {
          downloadHandler = handler as (event: DesktopUpdateDownloadEvent) => void
          return () => { downloadHandler = null }
        },
      })
      vi.resetModules()
      const { useUpdateStore } = await import('./updateStore')
      await useUpdateStore.getState().checkForUpdates()
      await useUpdateStore.getState().downloadUpdate()
      await useUpdateStore.getState().installUpdate()
      if (failure === 'watchdog') await vi.advanceTimersByTimeAsync(15_000)

      expect(useUpdateStore.getState().status).toBe('downloaded')
      expect(useUpdateStore.getState().error).toContain(failure === 'rejected'
        ? 'fixture restart failed'
        : 'Try installing the update again')
      expect(service.hasStagedUpdate()).toBe(false)
      expect(service.hasDownloadedUpdate()).toBe(true)

      await useUpdateStore.getState().installUpdate()

      expect(useUpdateStore.getState().status).toBe('restarting')
      expect(updater.downloadUpdate).toHaveBeenCalledTimes(1)
      expect(updater.quitAndInstall).toHaveBeenCalledTimes(1)
      expect(updater.quitAndInstall).toHaveBeenCalledWith(false, true)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('prompts again when a newer version is available after dismissing an older one', async () => {
    const oldDownload = vi.fn(async (onEvent?: (event: unknown) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 100 } })
      onEvent?.({ event: 'Finished' })
    })
    const newDownload = vi.fn(async (onEvent?: (event: unknown) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 100 } })
      onEvent?.({ event: 'Finished' })
    })
    check
      .mockResolvedValueOnce({
        version: '0.2.0',
        body: 'Bug fixes and performance improvements',
        download: oldDownload,
        close: vi.fn().mockResolvedValue(undefined),
      })
      .mockResolvedValueOnce({
        version: '0.3.0',
        body: 'New release',
        download: newDownload,
        close: vi.fn().mockResolvedValue(undefined),
      })

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates()
    useUpdateStore.getState().dismissPrompt()
    await useUpdateStore.getState().checkForUpdates({ silent: true })

    expect(useUpdateStore.getState().availableVersion).toBe('0.3.0')
    await Promise.resolve()
    expect(useUpdateStore.getState().status).toBe('downloaded')
    expect(useUpdateStore.getState().shouldPrompt).toBe(true)
  })

  it('checks and downloads when manual download starts without a pending update', async () => {
    const download = vi.fn(async (onEvent?: (event: unknown) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 100 } })
      onEvent?.({ event: 'Finished' })
    })
    check.mockResolvedValue({
      version: '0.2.0',
      body: 'Notes',
      download,
      close: vi.fn().mockResolvedValue(undefined),
    })

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().downloadUpdate()

    expect(check).toHaveBeenCalledTimes(1)
    expect(download).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().status).toBe('downloaded')
    expect(useUpdateStore.getState().shouldPrompt).toBe(true)
  })

  it('does not download again when the pending update is already downloaded', async () => {
    const download = vi.fn(async (onEvent?: (event: unknown) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 100 } })
      onEvent?.({ event: 'Finished' })
    })
    check.mockResolvedValue({
      version: '0.2.0',
      body: 'Notes',
      download,
      close: vi.fn().mockResolvedValue(undefined),
    })

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates()
    await useUpdateStore.getState().downloadUpdate()

    expect(download).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().status).toBe('downloaded')
    expect(useUpdateStore.getState().progressPercent).toBe(100)
  })

  it('reuses an in-flight manual download', async () => {
    let finishDownload!: () => void
    const download = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishDownload = resolve
        }),
    )
    check.mockResolvedValue({
      version: '0.2.0',
      body: 'Notes',
      download,
      close: vi.fn().mockResolvedValue(undefined),
    })

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates({ autoDownload: false })
    const firstDownload = useUpdateStore.getState().downloadUpdate()
    await Promise.resolve()
    const secondDownload = useUpdateStore.getState().downloadUpdate()

    expect(download).toHaveBeenCalledTimes(1)

    finishDownload()
    await Promise.all([firstDownload, secondDownload])

    expect(useUpdateStore.getState().status).toBe('downloaded')
  })

  it('downloads in the background, then installs and relaunches without downloading again', async () => {
    const download = vi.fn(async (onEvent?: (event: unknown) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 200 } })
      onEvent?.({ event: 'Progress', data: { chunkLength: 50 } })
      onEvent?.({ event: 'Progress', data: { chunkLength: 150 } })
      onEvent?.({ event: 'Finished' })
    })
    const install = vi.fn().mockResolvedValue(undefined)

    check.mockResolvedValue({
      version: '0.2.0',
      body: 'Notes',
      download,
      install,
      close: vi.fn().mockResolvedValue(undefined),
    })
    invoke.mockResolvedValue(undefined)
    relaunch.mockResolvedValue(undefined)

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates()
    expect(useUpdateStore.getState().status).toBe('downloaded')
    expect(useUpdateStore.getState().shouldPrompt).toBe(true)
    await useUpdateStore.getState().installUpdate()

    expect(download).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith('prepare_for_update_install')
    expect(install).toHaveBeenCalledTimes(1)
    const prepareCallOrder = invoke.mock.invocationCallOrder[0]
    const installCallOrder = install.mock.invocationCallOrder[0]
    expect(prepareCallOrder).toBeDefined()
    expect(installCallOrder).toBeDefined()
    expect(prepareCallOrder!).toBeLessThan(installCallOrder!)
    expect(useUpdateStore.getState().progressPercent).toBe(100)
    expect(useUpdateStore.getState().status).toBe('restarting')
    expect(relaunch).toHaveBeenCalledTimes(1)
  })

  it.each(['corrupt', 'cancelled', 'replaced at relaunch'] as const)('retries a %s installer from the About button', async failure => {
    const corrupt = failure !== 'cancelled'
    const atRelaunch = failure === 'replaced at relaunch'
    const reason = corrupt ? '[UPDATE_CACHE_INVALID] Windows installer size or checksum mismatch' : 'AbortError: cancelled'
    const install = vi.fn().mockResolvedValue(undefined)
    const failedCall = atRelaunch ? relaunch : install
    failedCall.mockRejectedValueOnce(new Error(`Error invoking remote method 'desktop:update:${atRelaunch ? 'relaunch' : 'install'}': Error: ${reason}`))
    const download = vi.fn(async (emit: (event: DesktopUpdateDownloadEvent) => void) => {
      emit({ event: 'Started', data: { contentLength: 100 } })
      emit({ event: 'Progress', data: { chunkLength: 100 } })
      emit({ event: 'Finished' })
    })
    check.mockResolvedValue({ version: '0.2.0', download, install, close: vi.fn() })
    vi.resetModules()
    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.setState({ locale: 'zh', autoUpdateEnabled: false })
    const { useUpdateStore } = await import('./updateStore')
    const { AboutSettings } = await import('../pages/settings/AboutSettings')
    await useUpdateStore.getState().checkForUpdates()
    await useUpdateStore.getState().downloadUpdate()
    const view = render(createElement(AboutSettings))
    vi.useFakeTimers()
    try {
      await act(async () => { fireEvent.click(view.getByRole('button', { name: '安装并重启' })) })
      const failed = useUpdateStore.getState()
      expect(relaunch).toHaveBeenCalledTimes(atRelaunch ? 1 : 0)
      const retry = view.getByRole('button', { name: /立即更新|安装并重启/ })
      const retryLabel = retry.textContent
      await act(async () => { fireEvent.click(retry) })

      expect(download).toHaveBeenCalledTimes(corrupt ? 2 : 1)
      expect(retryLabel).toBe(corrupt ? '立即更新' : '安装并重启')
      expect(failed).toMatchObject(corrupt
        ? { status: 'available', progressPercent: 0, downloadedBytes: 0, totalBytes: null, shouldPrompt: false }
        : { status: 'downloaded', progressPercent: 100, downloadedBytes: 100, totalBytes: 100 })
      expect(failed.error).toContain(corrupt ? 'checksum' : 'cancelled')
      expect(install).toHaveBeenCalledTimes(2)
      expect(relaunch).toHaveBeenCalledTimes(atRelaunch ? 2 : 1)
      expect(useUpdateStore.getState().status).toBe('restarting')
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it.each(['watchdog', 'lost relaunch reply'])('does not stop services again while Squirrel lacks a receipt after %s', async outcome => {
    const native = Object.assign(new EventEmitter(), { checkForUpdates: vi.fn(), quitAndInstall: vi.fn() })
    const updater = Object.assign(Object.create(MacUpdater.prototype), {
      autoRunAppAfterInstall: true,
      nativeUpdater: native,
      checkForUpdates: vi.fn(async () => ({ updateInfo: { version: '1.2.4' } })),
      downloadUpdate: vi.fn(async () => []),
    })
    native.on('update-downloaded', () => { updater.squirrelDownloadedUpdate = true })
    const service = new ElectronUpdaterService(updater)
    const runtime = new ElectronServerRuntime({ desktopRoot: '/isolated/desktop', env: {} })
    const stopAllAndWait = vi.spyOn(runtime, 'stopAllAndWait').mockResolvedValue(undefined)
    const getServerUrl = vi.fn(async () => 'http://127.0.0.1:3456')
    const source = readFileSync(join(import.meta.dirname, '../../electron/main.ts'), 'utf8')
    const start = source.indexOf('registerHandler(ELECTRON_IPC_CHANNELS.updateCheck,')
    const end = source.indexOf('registerHandler(ELECTRON_IPC_CHANNELS.updateRelaunch,', start)
    type Handler = (event: unknown, payload?: unknown) => unknown
    const handlers = new Map<ElectronIpcChannel, Handler>()
    // Run the main-process handlers with only the TypeScript casts removed.
    const registrations = source.slice(start, end)
      .replace(" as Parameters<ElectronUpdaterService['checkForUpdates']>[0]", '')
      .replaceAll(' as string | undefined', '')
    runInNewContext(registrations, {
      ELECTRON_IPC_CHANNELS,
      registerHandler: (channel: ElectronIpcChannel, handler: Handler) => handlers.set(channel, handler),
      getUpdaterService: () => service,
      publicAccessManager: null,
      getServerRuntime: () => runtime,
      isQuitting: false,
    })
    let relaunchCalls = 0
    window.desktopHost = createElectronHost({
      async invoke<T>(channel: ElectronIpcChannel, payload?: unknown) {
        if (channel === ELECTRON_IPC_CHANNELS.appGetVersion) return '1.0.0' as T
        if (channel === ELECTRON_IPC_CHANNELS.runtimeGetServerUrl) return await getServerUrl() as T
        if (channel === ELECTRON_IPC_CHANNELS.updateRelaunch) {
          service.quitAndInstallDownloadedUpdate({}, payload as string | undefined)
          if (++relaunchCalls === 1 && outcome === 'lost relaunch reply') throw new Error('IPC reply lost')
          return undefined as T
        }
        const handler = handlers.get(channel)
        if (!handler) throw new Error('Unexpected fixture IPC: ' + channel)
        return await handler({ sender: { id: 1, isDestroyed: () => true } }, payload) as T
      },
      async subscribe() { return () => {} },
    })
    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')
    vi.useFakeTimers()
    try {
      const store = useUpdateStore.getState()
      const selection = await store.checkForUpdates({ autoDownload: false })
      await store.installUpdate()
      await vi.advanceTimersByTimeAsync(15_000)
      const timedOut = useUpdateStore.getState()
      await store.installUpdate()
      expect(stopAllAndWait).toHaveBeenCalledOnce()
      expect(getServerUrl).toHaveBeenCalledOnce()
      expect(timedOut).toMatchObject({
        status: 'waiting-for-mac', shouldPrompt: false, availableVersion: null, availableSelectionId: undefined,
        error: null,
      })
      await expect(store.checkForUpdates()).resolves.toBeNull()
      await expect(window.desktopHost.updates.prepareInstall(selection?.selectionId)).rejects.toThrow('UPDATE_MAC_PENDING')
      expect(stopAllAndWait).toHaveBeenCalledOnce()
      expect(native.checkForUpdates).toHaveBeenCalledOnce()
      expect(updater.checkForUpdates).toHaveBeenCalledOnce()
      expect(service.hasStagedUpdate()).toBe(false)

      const downloaded = outcome === 'watchdog'
      native.emit(downloaded ? 'update-downloaded' : 'update-not-available')
      expect(native.quitAndInstall).not.toHaveBeenCalled()
      await store.checkForUpdates({ autoDownload: false })
      await store.installUpdate()
      if (!downloaded) native.emit('update-downloaded')
      expect(native.checkForUpdates).toHaveBeenCalledTimes(downloaded ? 1 : 2)
      expect(native.quitAndInstall).toHaveBeenCalledOnce()
      expect(stopAllAndWait).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(getServerUrl).toHaveBeenCalledOnce()
      expect(useUpdateStore.getState().status).toBe('restarting')
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('ignores a late relaunch rejection after a watchdog recovery and manual retry', async () => {
    let rejectFirst!: (error: Error) => void
    const firstReply = new Promise<void>((_, reject) => { rejectFirst = reject })
    relaunch.mockReturnValueOnce(firstReply).mockResolvedValue(undefined)
    check.mockResolvedValue({ version: '0.4.0', selectionId: 'a'.repeat(64), download: vi.fn(), install: vi.fn(), close: vi.fn() })
    const cancelInstall = vi.fn().mockResolvedValue(undefined)
    const getServerUrl = vi.fn().mockResolvedValue('http://127.0.0.1:3456')
    const host = window.desktopHost!
    window.desktopHost = {
      ...host,
      runtime: { ...host.runtime, getServerUrl },
      updates: { ...host.updates, cancelInstall },
    }
    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')
    vi.useFakeTimers()
    try {
      const store = useUpdateStore.getState()
      await store.checkForUpdates({ autoDownload: false })
      const first = store.installUpdate()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(useUpdateStore.getState().status).toBe('downloaded')
      await store.installUpdate()
      expect(relaunch).toHaveBeenCalledTimes(2)
      rejectFirst(new Error('late IPC failure'))
      await first
      expect(cancelInstall).toHaveBeenCalledTimes(1)
      expect(getServerUrl).toHaveBeenCalledTimes(1)
      expect(useUpdateStore.getState().status).toBe('restarting')
      await vi.advanceTimersByTimeAsync(15_000)
      expect(cancelInstall).toHaveBeenCalledTimes(2)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it.each(['after native acceptance', 'when the relaunch and cancellation replies are lost'])('does not offer a second install or restart the runtime %s', async outcome => {
    const install = vi.fn()
    check.mockResolvedValue({ version: '0.4.0', download: vi.fn(), install, close: vi.fn() })
    const getServerUrl = vi.fn().mockResolvedValue('http://127.0.0.1:3456')
    const host = window.desktopHost!
    const cancelInstall = vi.fn().mockResolvedValue(false)
    if (outcome !== 'after native acceptance') {
      relaunch.mockRejectedValueOnce(new Error('reply lost'))
      cancelInstall.mockRejectedValueOnce(new Error('host unavailable'))
    }
    window.desktopHost = {
      ...host,
      runtime: { ...host.runtime, getServerUrl },
      updates: { ...host.updates, cancelInstall },
    }
    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')
    vi.useFakeTimers()
    try {
      const store = useUpdateStore.getState()
      await store.checkForUpdates({ autoDownload: false })
      await store.installUpdate()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(useUpdateStore.getState()).toMatchObject({ status: 'restarting', shouldPrompt: false })
      expect(getServerUrl).not.toHaveBeenCalled()
      await store.installUpdate()
      expect(install).toHaveBeenCalledTimes(1)
      expect(relaunch).toHaveBeenCalledTimes(1)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('recovers if the relaunch request returns but the app stays alive', async () => {
    vi.useFakeTimers()
    try {
      const download = vi.fn(async (onEvent?: (event: unknown) => void) => {
        onEvent?.({ event: 'Started', data: { contentLength: 100 } })
        onEvent?.({ event: 'Finished' })
      })
      const install = vi.fn().mockResolvedValue(undefined)
      const prepareInstall = vi.fn().mockResolvedValue(undefined)
      const cancelInstall = vi.fn().mockResolvedValue(undefined)
      const relaunchHost = vi.fn().mockResolvedValue(undefined)
      const getServerUrl = vi.fn().mockResolvedValue('http://127.0.0.1:3456')

      window.desktopHost = {
        ...browserHost,
        kind: 'electron',
        isDesktop: true,
        capabilities: {
          ...browserHost.capabilities,
          updates: true,
        },
        runtime: {
          ...browserHost.runtime,
          getServerUrl,
        },
        updates: {
          ...browserHost.updates,
          check: vi.fn().mockResolvedValue({
            version: '0.4.0',
            body: 'Electron host update',
            download,
            install,
            close: vi.fn().mockResolvedValue(undefined),
          }),
          prepareInstall,
          cancelInstall,
          relaunch: relaunchHost,
        },
      }

      vi.resetModules()
      const { useUpdateStore } = await import('./updateStore')

      await useUpdateStore.getState().checkForUpdates()
      await useUpdateStore.getState().installUpdate()

      expect(useUpdateStore.getState().status).toBe('restarting')
      await vi.advanceTimersByTimeAsync(15_000)

      expect(relaunchHost).toHaveBeenCalledTimes(1)
      expect(cancelInstall).toHaveBeenCalledTimes(1)
      expect(getServerUrl).toHaveBeenCalledTimes(1)
      expect(useUpdateStore.getState().status).toBe('downloaded')
      expect(useUpdateStore.getState().error).toContain('Restart did not start automatically')
      expect(useUpdateStore.getState().shouldPrompt).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the update retryable and brings the runtime back when the pre-install shutdown fails', async () => {
    const download = vi.fn(async (onEvent?: (event: unknown) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 100 } })
      onEvent?.({ event: 'Finished' })
    })
    const install = vi.fn().mockResolvedValue(undefined)
    const prepareInstall = vi.fn().mockRejectedValue(
      new Error('The local runtime is still shutting down, so the update was not installed. Wait a moment and try again. (Runtime processes did not exit)'),
    )
    const cancelInstall = vi.fn().mockResolvedValue(undefined)
    const relaunchHost = vi.fn().mockResolvedValue(undefined)
    const getServerUrl = vi.fn().mockResolvedValue('http://127.0.0.1:3456')

    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        ...browserHost.capabilities,
        updates: true,
      },
      runtime: {
        ...browserHost.runtime,
        getServerUrl,
      },
      updates: {
        ...browserHost.updates,
        check: vi.fn().mockResolvedValue({
          version: '0.4.0',
          body: 'Electron host update',
          download,
          install,
          close: vi.fn().mockResolvedValue(undefined),
        }),
        prepareInstall,
        cancelInstall,
        relaunch: relaunchHost,
      },
    }

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates()
    await useUpdateStore.getState().installUpdate()

    // The installer never starts while runtime processes are still alive.
    expect(install).not.toHaveBeenCalled()
    expect(relaunchHost).not.toHaveBeenCalled()
    expect(cancelInstall).toHaveBeenCalledTimes(1)
    expect(getServerUrl).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().status).toBe('downloaded')
    expect(useUpdateStore.getState().error).toContain('still shutting down')
    expect(useUpdateStore.getState().shouldPrompt).toBe(true)
  })

  it('refreshes the pending update when the proxy changes before install', async () => {
    const staleClose = vi.fn().mockResolvedValue(undefined)
    const freshDownload = vi.fn(async (onEvent?: (event: unknown) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 100 } })
      onEvent?.({ event: 'Progress', data: { chunkLength: 100 } })
      onEvent?.({ event: 'Finished' })
    })
    const freshInstall = vi.fn().mockResolvedValue(undefined)

    check
      .mockResolvedValueOnce({
        version: '0.2.0',
        body: 'Notes',
        close: staleClose,
      })
      .mockResolvedValueOnce({
        version: '0.2.0',
        body: 'Notes',
        download: freshDownload,
        install: freshInstall,
        close: vi.fn().mockResolvedValue(undefined),
      })
    invoke.mockResolvedValue(undefined)
    relaunch.mockResolvedValue(undefined)

    vi.resetModules()
    const { useSettingsStore } = await import('./settingsStore')
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates()
    useSettingsStore.setState({
      updateProxy: {
        mode: 'manual',
        url: 'http://127.0.0.1:7890',
      },
    })
    await useUpdateStore.getState().installUpdate()

    expect(staleClose).toHaveBeenCalledTimes(1)
    expect(check).toHaveBeenNthCalledWith(2, { proxy: 'http://127.0.0.1:7890' })
    expect(freshDownload).toHaveBeenCalledTimes(1)
    expect(freshInstall).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('keeps download ownership across proxy edits and a foreground check (restored=%s)', async restored => {
    vi.resetModules()
    const { useSettingsStore } = await import('./settingsStore')
    const { useUpdateStore } = await import('./updateStore')
    let finish!: () => void
    const download = vi.fn((emit: (event: DesktopUpdateDownloadEvent) => void) => {
      emit({ event: 'Started', data: { contentLength: 100 } })
      emit({ event: 'Progress', data: { chunkLength: 40 } })
      return new Promise<void>(resolve => { finish = resolve })
    })
    const selected = { version: '0.2.0', selectionId: 'first', download, close: vi.fn() }
    check.mockResolvedValueOnce(selected).mockResolvedValue({ ...selected, download: vi.fn() })
    const store = useUpdateStore.getState()
    const originalProxy = useSettingsStore.getState().updateProxy
    await store.checkForUpdates({ autoDownload: false })
    const running = store.downloadUpdate()
    useSettingsStore.setState({ updateProxy: { mode: 'manual', url: 'http://127.0.0.1:7890' } })
    const foreground = await store.checkForUpdates()
    const second = store.downloadUpdate()
    const snapshot = useUpdateStore.getState()
    if (restored) useSettingsStore.setState({ updateProxy: originalProxy })
    finish()
    await Promise.all([running, second])

    expect(foreground).toBe(selected)
    expect(snapshot).toMatchObject({ status: 'downloading', progressPercent: 40, downloadedBytes: 40 })
    expect(check).toHaveBeenCalledOnce()
    expect(download).toHaveBeenCalledOnce()
    expect(selected.close).toHaveBeenCalledTimes(restored ? 0 : 1)
    expect(useUpdateStore.getState()).toMatchObject({
      status: restored ? 'downloaded' : 'available',
      shouldPrompt: restored,
      progressPercent: restored ? 100 : 0,
    })
  })

  it.each([false, true])('keeps a download that finished while an earlier check was awaiting the application version (recheck=%s)', async recheck => {
    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')
    const update = { version: '0.2.0', download: vi.fn().mockResolvedValue(undefined), close: vi.fn() }
    const late = { ...update, download: vi.fn(), close: vi.fn() }
    check.mockResolvedValueOnce(update).mockResolvedValueOnce(late)
    const store = useUpdateStore.getState()
    await store.checkForUpdates({ autoDownload: false })
    let reply!: (version: string) => void
    const version = new Promise<string>(resolve => { reply = resolve })
    const getVersion = vi.fn().mockReturnValueOnce(version).mockResolvedValue('0.1.0')
    window.desktopHost = {
      ...window.desktopHost!,
      app: { ...browserHost.app, getVersion },
    }
    const earlier = store.checkForUpdates()
    await Promise.resolve()
    expect(getVersion).toHaveBeenCalledOnce()
    await store.downloadUpdate()
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    check.mockImplementationOnce(async () => {
      await pending
      return null
    })
    const next = recheck ? store.checkForUpdates({ autoDownload: false }) : null
    reply('0.1.0')
    const result = await earlier
    const snapshot = useUpdateStore.getState()
    finish()
    await next
    expect(result).toBe(update)
    expect(late.download).not.toHaveBeenCalled()
    expect(late.close).not.toHaveBeenCalled()
    expect(snapshot.status).toBe(recheck ? 'checking' : 'downloaded')
    expect(useUpdateStore.getState().status).toBe(recheck ? 'up-to-date' : 'downloaded')
  })

  it.each(['proxy', 'recheck'])('revalidates the selected download before shutdown when a %s intervenes', async change => {
    vi.resetModules()
    const { useSettingsStore } = await import('./settingsStore')
    const { useUpdateStore } = await import('./updateStore')
    const update = { version: '0.2.0', selectionId: 'first', download: vi.fn(), install: vi.fn(), close: vi.fn() }
    let finish!: () => void
    const barrier = new Promise<void>(resolve => { finish = resolve })
    check.mockResolvedValueOnce(update).mockImplementationOnce(async () => {
      await barrier
      return null
    })
    const store = useUpdateStore.getState()
    await store.checkForUpdates({ autoDownload: false })
    let recheck: Promise<unknown> | undefined
    const unsubscribe = useUpdateStore.subscribe(state => {
      if (state.status !== 'downloaded') return
      if (change === 'proxy') useSettingsStore.setState({ updateProxy: { mode: 'manual', url: 'http://127.0.0.1:7890' } })
      else recheck = state.checkForUpdates({ autoDownload: false })
    })
    try {
      await store.installUpdate()
      expect(update.download).toHaveBeenCalledOnce()
      expect(invoke).not.toHaveBeenCalled()
      expect(update.install).not.toHaveBeenCalled()
      expect(relaunch).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
      finish()
      await recheck
    }
    expect(useUpdateStore.getState().status).toBe(change === 'proxy' ? 'available' : 'up-to-date')
  })

  it('does not publish update-ready when the proxy changes during download', async () => {
    let finishDownload!: () => void
    const download = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishDownload = resolve
        }),
    )
    check.mockResolvedValue({
      version: '0.2.0',
      body: 'Notes',
      download,
      close: vi.fn().mockResolvedValue(undefined),
    })

    vi.resetModules()
    const { useSettingsStore } = await import('./settingsStore')
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates()
    useSettingsStore.setState({
      updateProxy: {
        mode: 'manual',
        url: 'http://127.0.0.1:7890',
      },
    })
    finishDownload()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(useUpdateStore.getState().status).toBe('available')
    expect(useUpdateStore.getState().shouldPrompt).toBe(false)
  })

  it('keeps the update available and retryable when background download fails', async () => {
    const download = vi
      .fn()
      .mockRejectedValueOnce(new Error('network dropped'))
      .mockResolvedValueOnce(undefined)

    check.mockResolvedValue({
      version: '0.2.0',
      body: 'Notes',
      download,
      install: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    })

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates()
    await Promise.resolve()
    await Promise.resolve()

    expect(download).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().status).toBe('available')
    expect(useUpdateStore.getState().error).toContain('network dropped')
    expect(useUpdateStore.getState().shouldPrompt).toBe(false)

    await useUpdateStore.getState().downloadUpdate()

    expect(download).toHaveBeenCalledTimes(2)
    expect(useUpdateStore.getState().status).toBe('downloaded')
    expect(useUpdateStore.getState().shouldPrompt).toBe(true)
  })

  it('clears the native exit guard when install fails after sidecars stop', async () => {
    const download = vi.fn(async (onEvent?: (event: unknown) => void) => {
      onEvent?.({ event: 'Started', data: { contentLength: 100 } })
      onEvent?.({ event: 'Finished' })
    })
    const install = vi.fn().mockRejectedValue(new Error('installer failed'))

    check.mockResolvedValue({
      version: '0.2.0',
      body: 'Notes',
      download,
      install,
      close: vi.fn().mockResolvedValue(undefined),
    })
    invoke.mockResolvedValue(undefined)

    vi.resetModules()
    const { useUpdateStore } = await import('./updateStore')

    await useUpdateStore.getState().checkForUpdates()
    await useUpdateStore.getState().installUpdate()

    expect(invoke).toHaveBeenNthCalledWith(1, 'prepare_for_update_install')
    expect(invoke).toHaveBeenNthCalledWith(2, 'cancel_update_install')
    expect(useUpdateStore.getState().status).toBe('downloaded')
    expect(useUpdateStore.getState().error).toContain('installer failed')
    expect(useUpdateStore.getState().shouldPrompt).toBe(true)
  })
})

// Regression coverage for the eight-hour periodic check, online recovery,
// five-minute throttle, background state protection, and autoUpdateEnabled.
describe('updateStore automatic check scheduling', () => {
  async function freshEnabledStore() {
    check.mockReset()
    check.mockResolvedValue(null)
    vi.resetModules()
    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.setState({ autoUpdateEnabled: true })
    const { useUpdateStore } = await import('./updateStore')
    return useUpdateStore
  }

  it('rechecks for updates every eight hours while automatic updates are enabled', async () => {
    vi.useFakeTimers()
    try {
      const useUpdateStore = await freshEnabledStore()
      const startup = useUpdateStore.getState().initialize()
      await vi.advanceTimersByTimeAsync(5000)
      await startup
      expect(check).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000)
      expect(check).toHaveBeenCalledTimes(2)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('rechecks when the network comes back online after the throttle window', async () => {
    vi.useFakeTimers()
    try {
      const useUpdateStore = await freshEnabledStore()
      const startup = useUpdateStore.getState().initialize()
      await vi.advanceTimersByTimeAsync(5000)
      await startup
      expect(check).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(6 * 60 * 1000)
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
      expect(check).toHaveBeenCalledTimes(2)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('suppresses online recovery checks within the five minute throttle window', async () => {
    vi.useFakeTimers()
    try {
      const useUpdateStore = await freshEnabledStore()
      const startup = useUpdateStore.getState().initialize()
      await vi.advanceTimersByTimeAsync(5000)
      await startup
      expect(check).toHaveBeenCalledTimes(1)

      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
      expect(check).toHaveBeenCalledTimes(1)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('does not run periodic or online checks while automatic updates are disabled', async () => {
    vi.useFakeTimers()
    try {
      check.mockReset()
      check.mockResolvedValue(null)
      vi.resetModules()
      const { useSettingsStore } = await import('./settingsStore')
      useSettingsStore.setState({ autoUpdateEnabled: false })
      const { useUpdateStore } = await import('./updateStore')

      const startup = useUpdateStore.getState().initialize()
      await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000)
      await startup
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)

      expect(check).not.toHaveBeenCalled()
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('does not let a background check interrupt an in-progress download', async () => {
    check.mockReset()
    check.mockResolvedValue(null)
    vi.resetModules()
    const { useSettingsStore } = await import('./settingsStore')
    useSettingsStore.setState({ autoUpdateEnabled: true })
    const { useUpdateStore } = await import('./updateStore')

    useUpdateStore.setState({ status: 'downloading', checkedAt: null })
    await useUpdateStore.getState().checkForUpdates({ silent: true, background: true })

    expect(check).not.toHaveBeenCalled()
  })
})
