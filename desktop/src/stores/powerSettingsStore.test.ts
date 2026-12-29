import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { browserHost } from '../lib/desktopHost/browserHost'
import { CURRENT_DESKTOP_PERSISTENCE, LEGACY_STORAGE_KEY_MAP } from '../../../src/shared/brandCompatibility'
import { DESKTOP_PERSISTENCE_VERSION_KEY, runDesktopPersistenceMigrations } from '../lib/persistenceMigrations'
import { PREVENT_SLEEP_STORAGE_KEY } from '../lib/preventSleepPreference'
import { usePowerSettingsStore } from './powerSettingsStore'

const setEnabled = vi.fn(async (_enabled: boolean) => {})

describe('desktop power preference', () => {
  beforeEach(() => {
    localStorage.clear()
    setEnabled.mockReset().mockResolvedValue(undefined)
    window.desktopHost = { ...browserHost, kind: 'electron', isDesktop: true,
      power: { ...browserHost.power, setPreventSleepWhileRunning: setEnabled } }
    usePowerSettingsStore.setState({ preventSleepWhileRunning: false, saving: false, error: false })
  })
  afterEach(() => { Reflect.deleteProperty(window, 'desktopHost'); vi.restoreAllMocks() })

  it('restores the old opt-in during a failed copy and on the successful next launch', async () => {
    localStorage.setItem(LEGACY_STORAGE_KEY_MAP.preventSleep, '1')
    const report = runDesktopPersistenceMigrations({
      getItem: localStorage.getItem.bind(localStorage),
      removeItem: localStorage.removeItem.bind(localStorage),
      setItem(key, value) {
        if (key === PREVENT_SLEEP_STORAGE_KEY) throw new Error('quota')
        localStorage.setItem(key, value)
      },
    })
    expect(report.failedKeys).toContain(PREVENT_SLEEP_STORAGE_KEY)
    await usePowerSettingsStore.getState().restore()
    expect(usePowerSettingsStore.getState().preventSleepWhileRunning).toBe(true)
    expect(localStorage.getItem(PREVENT_SLEEP_STORAGE_KEY)).toBeNull()
    runDesktopPersistenceMigrations()
    await usePowerSettingsStore.getState().restore()
    expect(setEnabled.mock.calls).toEqual([[true], [true]])
    expect(localStorage.getItem(PREVENT_SLEEP_STORAGE_KEY)).toBe('1')
  })

  it.each(['pending', 'unknown', '1'])('does not restore a missing opt-in under marker %s', async state => {
    localStorage.setItem(LEGACY_STORAGE_KEY_MAP.preventSleep, '1')
    localStorage.setItem(CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + PREVENT_SLEEP_STORAGE_KEY, state)
    await usePowerSettingsStore.getState().restore()
    expect(setEnabled).toHaveBeenCalledExactlyOnceWith(false)
    if (state !== '1') {
      await expect(usePowerSettingsStore.getState().setPreventSleepWhileRunning(true)).rejects.toThrow()
      expect(setEnabled).toHaveBeenCalledTimes(1)
      expect(localStorage.getItem(PREVENT_SLEEP_STORAGE_KEY)).toBeNull()
    }
  })

  it('restores an old install as off and restores an opt-in after restart', async () => {
    await usePowerSettingsStore.getState().restore()
    expect(setEnabled).toHaveBeenLastCalledWith(false)
    localStorage.setItem(PREVENT_SLEEP_STORAGE_KEY, '1')
    await usePowerSettingsStore.getState().restore()
    expect(setEnabled).toHaveBeenLastCalledWith(true)
    expect(usePowerSettingsStore.getState().preventSleepWhileRunning).toBe(true)
  })

  it('restores the migrated opt-in to the host, rolls back a failed edit and restores again', async () => {
    localStorage.setItem(LEGACY_STORAGE_KEY_MAP.preventSleep, '1')
    runDesktopPersistenceMigrations()
    await usePowerSettingsStore.getState().restore()
    expect(setEnabled).toHaveBeenCalledWith(true)
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('quota') })
    await expect(usePowerSettingsStore.getState().setPreventSleepWhileRunning(false)).rejects.toThrow('quota')
    write.mockRestore()
    expect(usePowerSettingsStore.getState().preventSleepWhileRunning).toBe(true)
    expect(localStorage.getItem(PREVENT_SLEEP_STORAGE_KEY)).toBe('1')
    usePowerSettingsStore.setState({ preventSleepWhileRunning: false })
    runDesktopPersistenceMigrations()
    await usePowerSettingsStore.getState().restore()
    expect(setEnabled.mock.calls).toEqual([[true], [false], [true], [true]])
    expect(usePowerSettingsStore.getState()).toMatchObject({ preventSleepWhileRunning: true, error: false })
  })

  it('refuses an edit before contacting the host when the legacy schema is newer', async () => {
    localStorage.setItem(LEGACY_STORAGE_KEY_MAP.persistenceVersion, '10')
    expect(runDesktopPersistenceMigrations().status).toBe('unsupported')
    await expect(usePowerSettingsStore.getState().setPreventSleepWhileRunning(true)).rejects.toThrow()
    expect(setEnabled).not.toHaveBeenCalled()
    expect(localStorage.getItem(PREVENT_SLEEP_STORAGE_KEY)).toBeNull()
    expect(usePowerSettingsStore.getState()).toMatchObject({ saving: false, error: true })
  })

  it('rolls back the host if the desktop schema advances while applying a change', async () => {
    runDesktopPersistenceMigrations()
    setEnabled.mockImplementationOnce(async () => {
      localStorage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, '10')
    })
    await expect(usePowerSettingsStore.getState().setPreventSleepWhileRunning(true)).rejects.toThrow()
    expect(setEnabled.mock.calls).toEqual([[true], [false]])
    expect(localStorage.getItem(PREVENT_SLEEP_STORAGE_KEY)).toBe('0')
    expect(usePowerSettingsStore.getState()).toMatchObject({ preventSleepWhileRunning: false, saving: false, error: true })
  })

  it('saves both choices only after the native host accepts them', async () => {
    await usePowerSettingsStore.getState().setPreventSleepWhileRunning(true)
    expect(localStorage.getItem(PREVENT_SLEEP_STORAGE_KEY)).toBe('1')
    expect(usePowerSettingsStore.getState().preventSleepWhileRunning).toBe(true)
    await usePowerSettingsStore.getState().setPreventSleepWhileRunning(false)
    expect(setEnabled.mock.calls).toEqual([[true], [false]])
    expect(localStorage.getItem(PREVENT_SLEEP_STORAGE_KEY)).toBe('0')
  })

  it('retains the old choice and allows retry after native IPC fails', async () => {
    setEnabled.mockRejectedValueOnce(new Error('fixture IPC failure'))
    await expect(usePowerSettingsStore.getState().setPreventSleepWhileRunning(true)).rejects.toThrow()
    expect(usePowerSettingsStore.getState()).toMatchObject({ preventSleepWhileRunning: false, saving: false, error: true })
    expect(localStorage.getItem(PREVENT_SLEEP_STORAGE_KEY)).toBeNull()
    await usePowerSettingsStore.getState().setPreventSleepWhileRunning(true)
    expect(usePowerSettingsStore.getState()).toMatchObject({ preventSleepWhileRunning: true, error: false })
  })

  it('rolls back the native choice when local persistence fails', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('fixture full storage') })
    await expect(usePowerSettingsStore.getState().setPreventSleepWhileRunning(true)).rejects.toThrow('fixture full storage')
    expect(setEnabled.mock.calls).toEqual([[true], [false]])
    expect(usePowerSettingsStore.getState().preventSleepWhileRunning).toBe(false)
  })
})
