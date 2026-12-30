import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { api } from '@/api/client'
import { parseTheme, type ThemeSnapshot } from '@/api/themes'
import { ThemeRuntime } from '@/features/theme/ThemeRuntime'
import { useThemeStore } from '@/stores/themeStore'
import { useSideChatStore } from '@/stores/sideChatStore'
import { createElectronHost } from '@/lib/desktopHost/electronHost'
import * as phone from '@/lib/phoneWorkspace'
import type { WorkspaceEvent, WorkspaceRequest } from '../../../../src/shared/phoneWorkspace'
import { ELECTRON_IPC_CHANNELS } from '../../../electron/ipc/channels'
import { useUIStore } from '@/stores/uiStore'
import { THEME_PREFERENCES_STORAGE_KEY } from '@/theme/systemAppearance'
import { ThemeSettings } from './ThemeSettings'

vi.mock('@/i18n', () => ({
  useTranslation: () => (key: string, params?: { name: string }) => params?.name ? key + ' ' + params.name : key,
}))

const root = document.documentElement
const initial: ThemeSnapshot = { schemaVersion: 1, revision: 0, activeId: null, themes: [] }
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6qQAAAAASUVORK5CYII='
const manifest = parseTheme({
  schemaVersion: 1, name: 'Quiet ocean', baseGround: 'light',
  tokens: { '--cc-bg': '#fbfcff', '--cc-ac': '#215196' },
})
const saved: ThemeSnapshot = {
  ...initial, revision: 1, activeId: 'ocean',
  themes: [{ id: 'ocean', createdAt: '2026-01-01', updatedAt: '2026-01-01', manifest }],
}

function page(hostId = 'local') {
  return <><ThemeRuntime hostId={hostId} connectionId={1} /><ThemeSettings embedded /></>
}

const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))

async function startPhone(fileExport?: boolean) {
  const requests: WorkspaceRequest[] = []
  const workspace = new phone.PhoneWorkspace({ postMessage: data => requests.push(JSON.parse(data)) })
  const receive = (event: WorkspaceEvent) => window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
  const ready = workspace.start()
  onTestFinished(() => { window.dispatchEvent(new Event('pagehide')) })
  expect(requests.shift()).toEqual({ type: 'hello' })
  receive({ type: 'welcome', name: 'Desk', remote: true, fileExport })
  await ready
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const saveExport = vi.spyOn(workspace, 'saveExport')
  const reply = async (id: number, status: number) => {
    await waitFor(() => expect(requests).toHaveLength(id))
    expect(requests[id - 1]).toMatchObject({ type: 'saveExport', id, name: 'Quiet ocean.echoflow-skin.zip' })
    await act(async () => { receive({ type: 'response', id, status }) })
  }
  return { requests, current, saveExport, reply }
}

beforeEach(() => {
  vi.spyOn(api, 'get').mockResolvedValue(initial)
  vi.spyOn(api, 'post').mockResolvedValue(saved)
  useUIStore.setState({ theme: 'ink-blue', followSystemTheme: true })
  root.dataset.theme = 'ink-blue'
  root.style.colorScheme = 'dark'
  root.style.setProperty('--cc-bg', '#191922')
  localStorage.setItem(THEME_PREFERENCES_STORAGE_KEY, '{"version":99,"theme":"future"}')
})

afterEach(() => {
  cleanup()
  root.removeAttribute('data-theme')
  root.removeAttribute('style')
  localStorage.removeItem(THEME_PREFERENCES_STORAGE_KEY)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('theme settings with the desktop runtime', () => {
  it.each(['browser', 'desktop'])('downloads the theme ZIP in the %s', async platform => {
    if (platform === 'desktop') vi.stubGlobal('desktopHost', createElectronHost({ invoke: vi.fn(), subscribe: vi.fn() }))
    vi.mocked(api.get).mockResolvedValueOnce(saved)
    const downloads: string[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download)
    })
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => 'blob:theme'
      static revokeObjectURL = vi.fn()
    })
    render(page())
    await screen.findByText('Quiet ocean')
    vi.useFakeTimers()
    try {
      await act(async () => { click('settings.themes.export') })
      expect(downloads).toEqual(['Quiet ocean.echoflow-skin.zip'])
      vi.advanceTimersByTime(1000)
      expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:theme')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the browser export error and retry action in the theme library', async () => {
    vi.mocked(api.get).mockResolvedValue(saved)
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL(): string { throw new Error('Download unavailable') }
    })
    const toast = vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
    render(page())
    await screen.findByText('Quiet ocean')
    click('settings.themes.export')
    expect(await screen.findByRole('alert')).toHaveTextContent('settings.themes.unavailable')
    click('common.retry')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(api.get).toHaveBeenCalledTimes(2)
    expect(toast).not.toHaveBeenCalled()
  })

  it('disables only theme export when the paired phone omits fileExport', async () => {
    const { requests, saveExport } = await startPhone()
    const clickLink = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.mocked(api.get).mockResolvedValueOnce(saved)
    render(page())
    await screen.findByText('Quiet ocean')
    expect(button('settings.memory.edit')).toBeEnabled()
    expect(button('settings.themes.export')).toBeDisabled()
    click('settings.themes.export')
    expect(saveExport).not.toHaveBeenCalled()
    expect(requests).toEqual([])
    expect(clickLink).not.toHaveBeenCalled()
  })

  it('reports phone theme export receipts, keeps cancellation quiet and discards a replaced host', async () => {
    const { current, saveExport, reply } = await startPhone(true)
    const toast = vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
    const clickLink = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    vi.mocked(api.get).mockResolvedValueOnce(saved)
    render(page())
    await screen.findByText('Quiet ocean')
    expect(button('settings.themes.export')).toBeEnabled()
    click('settings.themes.export')
    await reply(1, 204)
    expect(saveExport).toHaveBeenCalledExactlyOnceWith(
      'Quiet ocean.echoflow-skin.zip', expect.objectContaining({ type: 'application/zip' }),
    )
    expect(toast).not.toHaveBeenCalled()
    click('settings.themes.export')
    await reply(2, 500)
    expect(toast).toHaveBeenCalledExactlyOnceWith({ type: 'error', message: 'common.fileSaveFailed' })
    click('settings.themes.export')
    await reply(3, 200)
    expect(toast).toHaveBeenNthCalledWith(2, { type: 'success', message: 'common.fileSaved' })
    click('settings.themes.export')
    current.mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    await reply(4, 200)
    expect(toast).toHaveBeenCalledTimes(2)
    expect(clickLink).not.toHaveBeenCalled()
  })

  it.each([true, false])('keeps manual theme editing and hides the studio on a phone (local=%s)', async local => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    if (local) workspace.projectRoot = '/app/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    vi.mocked(api.get).mockResolvedValueOnce(saved)
    const edited = { ...saved.themes[0]!, manifest: { ...manifest, name: 'Phone palette' } }
    vi.mocked(api.post).mockResolvedValueOnce({ ...saved, revision: 2, themes: [edited] })
    render(page())
    await screen.findByText('Quiet ocean')
    expect(screen.queryByRole('button', { name: 'settings.themes.studio' })).toBeNull()
    click('settings.memory.edit')
    fireEvent.change(screen.getByLabelText('settings.mcp.form.name'), { target: { value: 'Phone palette' } })
    click('settings.themes.saveApply')
    await screen.findByText('Phone palette')
    expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/themes/save', expect.objectContaining({
      targetId: 'ocean', apply: true, theme: expect.objectContaining({ name: 'Phone palette' }),
    }), expect.anything())
  })

  it('opens the desktop editor without passing the local draft or changing its preview', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined)
    const original = window.desktopHost
    window.desktopHost = createElectronHost({ invoke, subscribe: vi.fn() })
    try {
      render(page())
      fireEvent.click(await screen.findByRole('button', { name: 'settings.themes.new' }))
      fireEvent.change(screen.getByLabelText('settings.mcp.form.name'), { target: { value: 'Window-local' } })
      click('trace.openWindow')
      expect(invoke).toHaveBeenCalledExactlyOnceWith(ELECTRON_IPC_CHANNELS.themeOpenWindow, undefined)
      expect(useThemeStore.getState().draft?.name).toBe('Window-local')
      expect(root.dataset.customTheme).toBe('preview')
    } finally {
      window.desktopHost = original
    }
  })

  it.each(['unmount', 'pagehide', 'escape', 'switch'])('releases a late studio session after %s', async reason => {
    let finish!: (id: string) => void
    vi.spyOn(useSideChatStore.getState(), 'open').mockReturnValue(new Promise(resolve => { finish = resolve }))
    const close = vi.spyOn(useSideChatStore.getState(), 'close').mockResolvedValue()
    const view = render(page())
    fireEvent.click(await screen.findByRole('button', { name: 'settings.themes.studio' }))
    expect(screen.getByRole('status')).toHaveTextContent('common.loading')
    if (reason === 'unmount') view.unmount()
    if (reason === 'pagehide') fireEvent(window, new Event('pagehide'))
    if (reason === 'escape') fireEvent.keyDown(document, { key: 'Escape' })
    if (reason === 'switch') view.rerender(page('other'))
    await act(async () => finish('side-late'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(close).toHaveBeenCalledExactlyOnceWith('side-late')
  })

  it('keeps the workshop open while previewing and releases it once on Escape', async () => {
    vi.spyOn(useSideChatStore.getState(), 'open').mockResolvedValue('side-live')
    const close = vi.spyOn(useSideChatStore.getState(), 'close').mockResolvedValue()
    const view = render(page())
    fireEvent.click(await screen.findByRole('button', { name: 'settings.themes.studio' }))
    await screen.findByRole('dialog')
    act(() => useThemeStore.getState().applyStudioPreview(manifest))
    expect(screen.getByRole('dialog')).toBeVisible()
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    view.unmount()
    expect(close).toHaveBeenCalledExactlyOnceWith('side-live')
  })

  it('imports from the file picker as an editable copy and keeps the active theme on a rejected file', async () => {
    vi.mocked(api.get).mockResolvedValueOnce(saved)
    render(page())
    await screen.findByText('Quiet ocean')
    const input = screen.getByLabelText('configImport.import')
    fireEvent.change(input, { target: { files: [new File(['{}'], 'wrong.json')] } })
    expect(await screen.findByRole('alert')).toHaveTextContent('settings.themes.invalid')
    expect(root.dataset.customTheme).toBe('ocean')
    const file = new File([JSON.stringify({ ...manifest, id: 'ocean', name: 'Imported' })], 'skin.json')
    fireEvent.change(input, { target: { files: [file] } })
    expect(await screen.findByLabelText('settings.mcp.form.name')).toHaveValue('Imported')
    expect(useThemeStore.getState().targetId).toBeUndefined()
    fireEvent.change(screen.getByLabelText('settings.mcp.form.name'), { target: { value: 'Different name' } })
    vi.mocked(api.post).mockResolvedValueOnce({ ...saved, revision: 2 })
    click('common.save')
    await screen.findByText('Quiet ocean')
    expect(vi.mocked(api.post).mock.calls[0]?.[1]).toMatchObject({ theme: { name: 'Different name' } })
    expect(vi.mocked(api.post).mock.calls[0]?.[1]).not.toHaveProperty('targetId')
  })

  it('restores the latest system selection after a preference change inside a preview', async () => {
    render(page())
    fireEvent.click(await screen.findByRole('button', { name: 'settings.themes.new' }))
    fireEvent.change(screen.getByLabelText('settings.themes.base'), { target: { value: 'white' } })
    await act(async () => {
      useUIStore.setState({ theme: 'dark' })
      root.dataset.theme = 'dark'
      root.style.colorScheme = 'dark'
    })
    expect(root.dataset.theme).toBe('white')
    click('common.cancel')
    expect(root.dataset.theme).toBe('dark')
    expect(root.style.colorScheme).toBe('dark')
  })

  it('does not start a preview from a file that finishes after leaving settings', async () => {
    const view = render(page())
    await screen.findByRole('button', { name: 'settings.themes.new' })
    let finish!: (bytes: ArrayBuffer) => void
    const file = { size: 1024, arrayBuffer: () => new Promise<ArrayBuffer>(resolve => { finish = resolve }) } as File
    const pending = useThemeStore.getState().importFile(file)
    view.rerender(<ThemeRuntime hostId="local" connectionId={1} />)
    await act(async () => {
      finish(new TextEncoder().encode(JSON.stringify(manifest)).buffer)
      await pending
    })
    expect(root.dataset.customTheme).toBeUndefined()
    expect(useThemeStore.getState().draft).toBeNull()
  })
  it('links the editable color to its name and current hex value without saving a preview', async () => {
    render(page())
    fireEvent.click(await screen.findByRole('button', { name: 'settings.themes.new' }))
    fireEvent.change(screen.getByLabelText('settings.themes.base'), { target: { value: 'white' } })
    const accent = screen.getByLabelText('settings.themes.accent')
    expect(accent).toHaveAttribute('type', 'color')
    fireEvent.change(accent, { target: { value: '#226655' } })
    expect(accent).toHaveAccessibleName('settings.themes.accent')
    expect(accent).toHaveAccessibleDescription('#226655')
    expect(root.style.getPropertyValue('--cc-ac-rgb')).toBe('34, 102, 85')
    expect(api.post).not.toHaveBeenCalled()
  })

  it('previews successive edits, toggles them and undoes back to the manual system-following palette', async () => {
    render(page())
    fireEvent.click(await screen.findByRole('button', { name: 'settings.themes.new' }))
    const base = screen.getByLabelText('settings.themes.base')
    expect(within(base).getAllByRole('option')).toHaveLength(6)
    fireEvent.change(base, { target: { value: 'white' } })
    expect(root.dataset.theme).toBe('white')
    expect(root.style.colorScheme).toBe('light')
    fireEvent.change(screen.getByLabelText('settings.themes.prompt'), { target: { value: '背景 #fbfcff，强调色 #215196' } })
    click('settings.plugins.apply')
    expect(root.style.getPropertyValue('--cc-bg')).toBe('#fbfcff')
    expect(root.style.getPropertyValue('--cc-ac-rgb')).toBe('33, 81, 150')
    fireEvent.click(screen.getByLabelText('workspace.preview'))
    expect(root.dataset.theme).toBe('ink-blue')
    expect(root.style.getPropertyValue('--cc-bg')).toBe('#191922')
    fireEvent.click(screen.getByLabelText('workspace.preview'))
    expect(root.dataset.theme).toBe('white')
    click('common.undo')
    expect(root.style.getPropertyValue('--cc-bg')).toBe('#FFFFFF')
    click('common.undo')
    expect(root.dataset.theme).toBe('ink-blue')
    expect(screen.getByRole('button', { name: 'common.undo' })).toBeDisabled()
    expect(root.dataset.customTheme).toBe('preview')
    click('settings.themes.redo')
    expect(root.dataset.theme).toBe('white')
    click('settings.themes.redo')
    expect(root.style.getPropertyValue('--cc-bg')).toBe('#fbfcff')
    expect(screen.getByRole('button', { name: 'settings.themes.redo' })).toBeDisabled()
    click('common.cancel')
    expect(root.dataset.customTheme).toBeUndefined()
    expect(root.style.colorScheme).toBe('dark')
    expect(useUIStore.getState().followSystemTheme).toBe(true)
    expect(localStorage.getItem(THEME_PREFERENCES_STORAGE_KEY)).toBe('{"version":99,"theme":"future"}')
    expect(api.post).not.toHaveBeenCalled()
  })

  it('can save edits made during a pending save of the same theme', async () => {
    vi.mocked(api.get).mockResolvedValueOnce(saved)
    let finish!: (snapshot: ThemeSnapshot) => void
    vi.mocked(api.post).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    render(page())
    fireEvent.click(await screen.findByRole('button', { name: 'settings.memory.edit' }))
    const name = screen.getByLabelText('settings.mcp.form.name')
    fireEvent.change(name, { target: { value: 'First edit' } })
    click('common.save')
    fireEvent.change(name, { target: { value: 'Later edit' } })
    const first = { ...saved.themes[0]!, manifest: { ...manifest, name: 'First edit' } }
    await act(async () => finish({ ...saved, revision: 2, themes: [first] }))
    expect(name).toHaveValue('Later edit')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(button('settings.themes.saveApply')).toBeEnabled()
    const second = { ...first, manifest: { ...manifest, name: 'Later edit' } }
    vi.mocked(api.post).mockResolvedValueOnce({ ...saved, revision: 3, themes: [second] })
    click('settings.themes.saveApply')
    await screen.findByText('Later edit')
    expect(api.post).toHaveBeenLastCalledWith('/api/themes/save', expect.objectContaining({
      targetId: 'ocean', expectedRevision: 2, apply: true, theme: expect.objectContaining({ name: 'Later edit' }),
    }), expect.anything())
  })

  it('keeps the last selection on low contrast, then saves through the API and confirms deletion', async () => {
    render(page())
    fireEvent.click(await screen.findByRole('button', { name: 'settings.themes.new' }))
    fireEvent.change(screen.getByLabelText('settings.themes.base'), { target: { value: 'white' } })
    fireEvent.change(screen.getByLabelText('settings.themes.foreground'), { target: { value: '#ffffff' } })
    expect(screen.getByRole('alert')).toHaveTextContent('settings.themes.contrast')
    expect(root.dataset.theme).toBe('ink-blue')
    expect(button('settings.themes.saveApply')).toBeDisabled()
    click('common.undo')
    fireEvent.change(screen.getByLabelText('settings.mcp.form.name'), { target: { value: 'Quiet ocean' } })
    click('settings.themes.saveApply')
    await screen.findByText('Quiet ocean')
    expect(api.post).toHaveBeenCalledWith('/api/themes/save', expect.objectContaining({
      apply: true, expectedRevision: 0, theme: expect.objectContaining({ name: 'Quiet ocean' }),
    }), expect.anything())
    expect(root.dataset.customTheme).toBe('ocean')
    click('common.delete')
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('Quiet ocean')
    expect(api.post).toHaveBeenCalledTimes(1)
    vi.mocked(api.post).mockResolvedValueOnce({ ...initial, revision: 2 })
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.delete' }))
    await waitFor(() => expect(root.dataset.customTheme).toBeUndefined())
    expect(api.post).toHaveBeenLastCalledWith('/api/themes/delete', { id: 'ocean', expectedRevision: 1 }, expect.anything())
  })

  it('revokes wallpaper and corner resources and closes transient UI when a host changes', async () => {
    const createObjectURL = vi.fn().mockReturnValueOnce('blob:wall').mockReturnValueOnce('blob:corner')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL
      static revokeObjectURL = revokeObjectURL
    })
    vi.mocked(api.get).mockResolvedValueOnce({
      ...saved, themes: [{ ...saved.themes[0], manifest: { ...manifest, visuals: {
        wallpaper: { source: png }, mascot: { assetId: png },
      } } }],
    })
    const view = render(page())
    await screen.findByText('Quiet ocean')
    const corner = document.body.querySelector('[data-theme-mascot]')
    expect(corner).toHaveAttribute('aria-hidden', 'true')
    expect(corner).toHaveClass('pointer-events-none')
    expect(root.dataset.themeWallpaper).toBe('both')
    click('settings.memory.edit')
    const decode = vi.spyOn(globalThis, 'atob')
    fireEvent.change(screen.getByLabelText('settings.mcp.form.name'), { target: { value: 'New name' } })
    expect(decode).not.toHaveBeenCalled()
    expect(createObjectURL).toHaveBeenCalledTimes(2)
    click('common.cancel')
    click('common.delete')
    view.rerender(page('remote'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(root.dataset.themeWallpaper).toBeUndefined()
    expect(document.body.querySelector('[data-theme-mascot]')).toBeNull()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:wall')
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:corner')
    await waitFor(() => expect(useThemeStore.getState().snapshot).toEqual(initial))
  })
})
