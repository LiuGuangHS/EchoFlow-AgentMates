import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LEGACY_DESKTOP_KEYS_BY_SUFFIX } from '../../../../src/shared/brandCompatibility'
import { DESKTOP_PERSISTENCE_VERSION_KEY, runDesktopPersistenceMigrations } from '@/lib/persistenceMigrations'
import { DEFAULT_TAB_BEHAVIOR, TAB_BEHAVIOR_STORAGE_KEY, readTabBehavior } from '@/lib/tabBehavior'
import * as phone from '@/lib/phoneWorkspace'
import { useOpenTargetStore } from '@/stores/openTargetStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabBehaviorStore } from '@/stores/tabBehaviorStore'
import { GeneralSettings } from './GeneralSettings'
import { TabBehaviorSettings } from './TabBehaviorSettings'

const storedBehavior = () => JSON.parse(localStorage.getItem(TAB_BEHAVIOR_STORAGE_KEY) ?? 'null')

describe('tab settings in General', () => {
  beforeEach(() => {
    localStorage.clear()
    useSettingsStore.setState({
      locale: 'zh',
      fetchOutputStyles: async () => {},
      fetchAppMode: async () => {},
    })
    useOpenTargetStore.setState({ ensureTargets: async () => {} })
    useTabBehaviorStore.setState({ behavior: { ...DEFAULT_TAB_BEHAVIOR } })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    cleanup()
    localStorage.clear()
    useTabBehaviorStore.setState(useTabBehaviorStore.getInitialState(), true)
    useSettingsStore.setState(useSettingsStore.getInitialState(), true)
    useOpenTargetStore.setState(useOpenTargetStore.getInitialState(), true)
  })

  function launch() {
    runDesktopPersistenceMigrations()
    useTabBehaviorStore.setState({ behavior: readTabBehavior() })
    const { unmount } = render(<TabBehaviorSettings />)
    return {
      unmount,
      limit: screen.getByLabelText('最多保留的会话标签'),
      restore: screen.getByRole('switch', { name: '启动时恢复上次打开的标签' }),
    }
  }

  it('edits the restored tab settings in the touch workspace through the same controls', () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    document.documentElement.setAttribute('data-touch-h5', '')
    try {
      useTabBehaviorStore.setState({ behavior: { ...DEFAULT_TAB_BEHAVIOR, sessionTabLimit: 8 } })
      render(<GeneralSettings />)
      const limit = screen.getByLabelText('最多保留的会话标签')
      expect(limit).toHaveValue('8')
      fireEvent.change(limit, { target: { value: 'unlimited' } })
      fireEvent.click(screen.getByRole('switch', { name: '启动时恢复上次打开的标签' }))
      expect(useTabBehaviorStore.getState().behavior).toMatchObject({ sessionTabLimit: null, restoreOnLaunch: false })
    } finally {
      document.documentElement.removeAttribute('data-touch-h5')
    }
  })

  it('retains a migrated limit and extensions across an edit and restart', () => {
    const key = LEGACY_DESKTOP_KEYS_BY_SUFFIX['tab-behavior']!
    const previous = { version: 1, sessionTabLimit: 8, restoreOnLaunch: true, extra: { pin: [1] } }
    localStorage.setItem(key, JSON.stringify(previous))
    const page = launch()
    expect(page.limit).toHaveValue('8')
    fireEvent.click(page.restore)
    expect(storedBehavior()).toEqual({ ...previous, restoreOnLaunch: false })
    page.unmount()
    const restarted = launch()
    expect(restarted.restore).not.toBeChecked()
    expect(restarted.limit).toHaveValue('8')
    expect(localStorage.getItem(key)).toBe(JSON.stringify(previous))
  })

  it('merges the switch edit with another window’s latest limit and extensions', () => {
    const page = launch()
    const latest = { version: 1, sessionTabLimit: 8, restoreOnLaunch: true, extra: { pinned: true } }
    localStorage.setItem(TAB_BEHAVIOR_STORAGE_KEY, JSON.stringify(latest))
    fireEvent.click(page.restore)
    expect(storedBehavior()).toEqual({ ...latest, restoreOnLaunch: false })
    expect(page.limit).toHaveValue('8')
    expect(page.restore).not.toBeChecked()
    expect(useTabBehaviorStore.getState().behavior).toEqual(readTabBehavior())
  })

  it.each(['migrated', 'record upgrade', 'desktop upgrade'])('refuses a newer format (%s) without showing an unsaved change', (scenario) => {
    const raw = '{ "version": 2, "sessionTabLimit": 8, "restoreOnLaunch": true, "extra": true }'
    if (scenario === 'migrated') localStorage.setItem(LEGACY_DESKTOP_KEYS_BY_SUFFIX['tab-behavior']!, raw)
    const page = launch()
    if (scenario === 'record upgrade') localStorage.setItem(TAB_BEHAVIOR_STORAGE_KEY, raw)
    if (scenario === 'desktop upgrade') localStorage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, '10')
    const write = vi.spyOn(Storage.prototype, 'setItem')
    fireEvent.click(page.restore)
    expect(write).not.toHaveBeenCalled()
    expect(page.restore).toBeChecked()
    expect(screen.getByRole('alert')).toHaveTextContent('未能保存标签页设置')
    page.unmount()
    expect(launch().restore).toBeChecked()
    expect(localStorage.getItem(TAB_BEHAVIOR_STORAGE_KEY)).toBe(scenario === 'desktop upgrade' ? null : raw)
  })

  it('keeps both controls unchanged on a failed write and clears the error on retry', () => {
    const page = launch()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('quota') })
    fireEvent.change(page.limit, { target: { value: '8' } })
    expect(page.limit).toHaveValue('unlimited')
    expect(page.restore).toBeChecked()
    expect(storedBehavior()).toBeNull()
    expect(screen.getByRole('group', { name: '标签页' })).toHaveAccessibleDescription('未能保存标签页设置。')
    fireEvent.change(page.limit, { target: { value: '8' } })
    expect(page.limit).toHaveValue('8')
    expect(storedBehavior()).toMatchObject({ sessionTabLimit: 8, restoreOnLaunch: true })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows today\'s behavior by default and saves a limit and the launch choice', async () => {
    // Let the page's own startup reads (notification permission and the like) settle.
    await act(async () => {
      render(<GeneralSettings />)
    })

    const limit = screen.getByLabelText('最多保留的会话标签')
    const restore = screen.getByRole('switch', { name: '启动时恢复上次打开的标签' })
    expect(limit).toHaveValue('unlimited')
    expect(restore).toBeChecked()
    expect(screen.getByText(/关闭标签不会删除会话/)).toBeInTheDocument()

    fireEvent.change(limit, { target: { value: '8' } })
    expect(useTabBehaviorStore.getState().behavior.sessionTabLimit).toBe(8)
    expect(storedBehavior()).toMatchObject({ sessionTabLimit: 8, restoreOnLaunch: true })

    fireEvent.click(restore)
    expect(restore).not.toBeChecked()
    expect(screen.getByText('重新打开应用时标签栏为空，会话仍在左侧列表里。')).toBeInTheDocument()
    expect(storedBehavior()).toMatchObject({ sessionTabLimit: 8, restoreOnLaunch: false })

    fireEvent.change(limit, { target: { value: 'unlimited' } })
    expect(storedBehavior()).toMatchObject({ sessionTabLimit: null, restoreOnLaunch: false })
  })
})
