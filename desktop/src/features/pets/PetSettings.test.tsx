import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import type { DesktopPetPreferences, DesktopPetPreferencesUpdateResponse } from '../../api/desktopUiPreferences'
import type { DesktopPetListResult } from '../../lib/desktopHost/types'
import { useSettingsStore } from '../../stores/settingsStore'
import { PetSettings } from './PetSettings'

const {
  getPreferencesMock,
  getPetPreferencesMock,
  updatePetPreferencesMock,
  listPetsMock,
  createFromImageMock,
  createFromAtlasMock,
  importSheetMock,
  writeTextMock,
  openFolderMock,
  showPetMock,
  hidePetMock,
  onVisibilityChangedMock,
} = vi.hoisted(() => ({
  getPreferencesMock: vi.fn(),
  getPetPreferencesMock: vi.fn(),
  updatePetPreferencesMock: vi.fn(),
  listPetsMock: vi.fn(),
  createFromImageMock: vi.fn(),
  createFromAtlasMock: vi.fn(),
  importSheetMock: vi.fn(),
  writeTextMock: vi.fn(),
  openFolderMock: vi.fn(),
  showPetMock: vi.fn(),
  hidePetMock: vi.fn(),
  onVisibilityChangedMock: vi.fn(),
}))

// The guided import normalizes the sheet on a real canvas, which jsdom does not
// provide. Canvas behaviour is covered by petAtlasNormalize.test.ts instead.
vi.mock('./petSheetImport', () => ({
  importPetFromActionSheet: importSheetMock,
}))

vi.mock('../../api/desktopUiPreferences', async () => {
  const actual = await vi.importActual<typeof import('../../api/desktopUiPreferences')>('../../api/desktopUiPreferences')
  return {
    ...actual,
    desktopUiPreferencesApi: {
      ...actual.desktopUiPreferencesApi,
      getPreferences: getPreferencesMock,
      getPetPreferences: getPetPreferencesMock,
      updatePetPreferences: updatePetPreferencesMock,
    },
  }
})

vi.mock('../../lib/desktopHost', () => ({
  getDesktopHost: () => ({
    isDesktop: true,
    clipboard: { writeText: writeTextMock, readText: vi.fn() },
    pets: {
      list: listPetsMock,
      createFromImage: createFromImageMock,
      createFromAtlas: createFromAtlasMock,
      openFolder: openFolderMock,
      show: showPetMock,
      hide: hidePetMock,
      onVisibilityChanged: onVisibilityChangedMock,
    },
  }),
}))

const defaultPetPreferences: DesktopPetPreferences = {
  enabled: false,
  selectedPetId: 'dada-code',
  size: 144,
  showTaskPanel: false,
  collapsed: false,
  motionEnabled: true,
  lastSessionId: null,
}

function preferencesResponse(pet: DesktopPetPreferences) {
  return {
    exists: true,
    preferences: {
      schemaVersion: 5,
      projectDisplayNames: {},
      sidebar: {
        projectOrder: [],
        pinnedProjects: [],
        hiddenProjects: [],
        projectOrganization: 'recentProject' as const,
        projectSortBy: 'updatedAt' as const,
      },
      profile: {
        displayName: 'cc-haha',
        subtitle: '',
        avatarFile: null,
        avatarUpdatedAt: null,
      },
      pet,
    },
  }
}

describe('PetSettings', () => {
  beforeEach(() => {
    let persistedPet = { ...defaultPetPreferences }
    useSettingsStore.setState({ locale: 'en' })
    getPreferencesMock.mockReset()
    getPetPreferencesMock.mockReset()
    updatePetPreferencesMock.mockReset()
    listPetsMock.mockReset()
    createFromImageMock.mockReset()
    createFromAtlasMock.mockReset()
    importSheetMock.mockReset()
    writeTextMock.mockReset()
    writeTextMock.mockResolvedValue(undefined)
    openFolderMock.mockReset()
    showPetMock.mockReset()
    hidePetMock.mockReset()
    onVisibilityChangedMock.mockReset()

    getPreferencesMock.mockResolvedValue(preferencesResponse(defaultPetPreferences))
    getPetPreferencesMock.mockImplementation(async () => ({ exists: true, pet: { ...persistedPet } }))
    listPetsMock.mockResolvedValue({
      pets: [{
        id: 'custom:moon-cat',
        displayName: 'Moon Cat',
        description: 'A quiet moonlight companion.',
        spriteVersionNumber: 2,
        spritesheetPath: 'spritesheet.webp',
        mimeType: 'image/webp',
        dataUrl: 'data:image/webp;base64,AAAA',
      }],
      errors: [{ entry: 'broken-pet', code: 'invalid_manifest', message: 'Invalid manifest' }],
    })
    updatePetPreferencesMock.mockImplementation(async (patch: Partial<DesktopPetPreferences>) => {
      persistedPet = { ...persistedPet, ...patch }
      return {
        ok: true,
        preferences: preferencesResponse(persistedPet).preferences,
      }
    })
    openFolderMock.mockResolvedValue(undefined)
    showPetMock.mockResolvedValue(undefined)
    hidePetMock.mockResolvedValue(undefined)
    onVisibilityChangedMock.mockResolvedValue(() => {})
    createFromImageMock.mockResolvedValue(null)
    createFromAtlasMock.mockResolvedValue(null)
  })

  it('shows built-in and custom pets from the app-owned pet directory', async () => {
    render(<PetSettings />)

    expect(await screen.findByRole('heading', { name: 'Built-in pets' })).toBeInTheDocument()
    expect(screen.getByText('搭搭 Dada')).toBeInTheDocument()
    expect(screen.getByText('弧弧 Huhu')).toBeInTheDocument()
    expect(screen.getByText('补补 Bubu')).toBeInTheDocument()
    expect(screen.getByText('回回 Huihui')).toBeInTheDocument()
    expect(screen.getByText('Moon Cat')).toBeInTheDocument()
    expect(screen.getByText('Custom pet packages are stored in the current data directory. Use “Open folder” to view their location.')).toBeInTheDocument()
    const openFolder = screen.getByRole('button', { name: 'Open folder' })
    expect(openFolder).toBeEnabled()
    fireEvent.click(openFolder)
    await waitFor(() => expect(openFolderMock).toHaveBeenCalledTimes(1))
    expect(screen.getByText('1 custom pet folders were skipped because they are invalid.')).toBeInTheDocument()
  })

  it('persists enabling the pet and opens the floating pet window', async () => {
    render(<PetSettings />)

    const toggle = await screen.findByRole('switch', { name: 'Show desktop pet' })
    fireEvent.click(toggle)

    await waitFor(() => {
      expect(updatePetPreferencesMock).toHaveBeenCalledWith({
        enabled: true,
      })
    })
    expect(showPetMock).toHaveBeenCalledTimes(1)
    expect(hidePetMock).not.toHaveBeenCalled()
  })

  it('keeps the task panel disabled by default and persists enabling it', async () => {
    render(<PetSettings />)

    const panelToggle = await screen.findByRole('switch', { name: 'Show active task panel' })
    expect(panelToggle).not.toBeChecked()
    expect(screen.queryByRole('switch', { name: 'Start collapsed' })).not.toBeInTheDocument()

    fireEvent.click(panelToggle)

    await waitFor(() => {
      expect(updatePetPreferencesMock).toHaveBeenCalledWith({ showTaskPanel: true })
    })
  })

  it('rolls back optimistic preferences when persistence fails', async () => {
    updatePetPreferencesMock.mockRejectedValueOnce(new Error('disk full'))
    render(<PetSettings />)

    const toggle = await screen.findByRole('switch', { name: 'Show desktop pet' })
    fireEvent.click(toggle)

    expect(toggle).toBeChecked()
    expect(await screen.findByRole('alert')).toHaveTextContent('Pet preferences could not be saved.')
    expect(toggle).not.toBeChecked()
    expect(showPetMock).not.toHaveBeenCalled()
  })

  it('rolls back the saved preference when the native pet window cannot open', async () => {
    showPetMock.mockRejectedValueOnce(new Error('window unavailable'))
    render(<PetSettings />)

    const toggle = await screen.findByRole('switch', { name: 'Show desktop pet' })
    fireEvent.click(toggle)

    expect(await screen.findByRole('alert')).toHaveTextContent('Pet preferences could not be saved.')
    expect(updatePetPreferencesMock).toHaveBeenNthCalledWith(1, { enabled: true })
    expect(updatePetPreferencesMock).toHaveBeenNthCalledWith(2, { enabled: false })
    expect(toggle).not.toBeChecked()
    expect(hidePetMock).toHaveBeenCalledTimes(1)
  })

  it('refreshes the toggle when the pet window changes preferences separately', async () => {
    getPreferencesMock
      .mockResolvedValueOnce(preferencesResponse({ ...defaultPetPreferences, enabled: true }))
      .mockResolvedValueOnce(preferencesResponse({ ...defaultPetPreferences, enabled: false }))
    render(<PetSettings />)

    const toggle = await screen.findByRole('switch', { name: 'Show desktop pet' })
    expect(toggle).toBeChecked()

    window.dispatchEvent(new Event('focus'))

    await waitFor(() => expect(toggle).not.toBeChecked())
  })

  it('refreshes the toggle immediately after the native pet window closes', async () => {
    let notifyVisibilityChanged: (() => void) | undefined
    onVisibilityChangedMock.mockImplementation(async (handler: () => void) => {
      notifyVisibilityChanged = handler
      return () => {}
    })
    getPreferencesMock
      .mockResolvedValueOnce(preferencesResponse({ ...defaultPetPreferences, enabled: true }))
      .mockResolvedValueOnce(preferencesResponse({ ...defaultPetPreferences, enabled: false }))
    render(<PetSettings />)

    const toggle = await screen.findByRole('switch', { name: 'Show desktop pet' })
    expect(toggle).toBeChecked()

    notifyVisibilityChanged?.()

    await waitFor(() => expect(toggle).not.toBeChecked())
  })

  it('patches only the pet fields changed by each control', async () => {
    render(<PetSettings />)

    await screen.findByText('Moon Cat')
    const customCard = screen.getByText('Moon Cat').closest('article')
    expect(customCard).not.toBeNull()
    fireEvent.click(customCard!.querySelector('button')!)

    await waitFor(() => {
      expect(updatePetPreferencesMock).toHaveBeenCalledWith({
        selectedPetId: 'custom:moon-cat',
      })
    })

    fireEvent.change(screen.getByRole('slider', { name: 'Pet size' }), { target: { value: '176' } })
    fireEvent.click(screen.getByRole('switch', { name: 'Play animations' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Show active task panel' }))

    await waitFor(() => {
      expect(updatePetPreferencesMock).toHaveBeenCalledWith({ size: 176 })
      expect(updatePetPreferencesMock).toHaveBeenCalledWith({ motionEnabled: false })
      expect(updatePetPreferencesMock).toHaveBeenCalledWith({ showTaskPanel: true })
    })
  })

  describe('pet preference writes', () => {
    async function openSettings() {
      render(<PetSettings />)
      const slider = await screen.findByRole('slider', { name: 'Pet size' })
      expect(slider).toHaveValue('144')
      return (size: number) => fireEvent.change(slider, { target: { value: String(size) } })
    }

    function expectSize(size: number) {
      const slider = screen.getByRole('slider', { name: 'Pet size' })
      expect(slider).toHaveValue(String(size))
      expect(slider).toHaveAttribute('aria-valuetext', `${size}px`)
      expect(screen.getByText(`${size}px`, { selector: 'output' })).toBeInTheDocument()
    }

    it('restores the last confirmed size when two consecutive writes are refused', async () => {
      const first = Promise.withResolvers<never>()
      const second = Promise.withResolvers<never>()
      updatePetPreferencesMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      const resize = await openSettings()
      resize(152)
      resize(160)
      expectSize(160)

      await act(async () => { first.reject(new ApiError(409, null)) })
      expect(updatePetPreferencesMock.mock.calls).toEqual([[{ size: 152 }], [{ size: 160 }]])
      await act(async () => { second.reject(new ApiError(409, null)) })
      expectSize(144)
      expect(screen.getByRole('alert')).toHaveTextContent('Pet preferences could not be saved.')
      expect(getPetPreferencesMock).not.toHaveBeenCalled()
    })

    it('orders size writes while allowing the animation switch to save independently', async () => {
      const first = Promise.withResolvers<DesktopPetPreferencesUpdateResponse>()
      updatePetPreferencesMock.mockReturnValueOnce(first.promise)
      const resize = await openSettings()
      const motion = screen.getByRole('switch', { name: 'Play animations' })
      resize(152)
      resize(176)
      await act(async () => { fireEvent.click(motion) })
      expectSize(176)
      const pending = updatePetPreferencesMock.mock.calls.slice()
      await act(async () => { first.resolve({ ok: true, pet: { ...defaultPetPreferences, size: 152 } }) })
      expect(pending).toEqual([[{ size: 152 }], [{ motionEnabled: false }]])
      expect(updatePetPreferencesMock).toHaveBeenNthCalledWith(3, { size: 176 })
      expectSize(176)
      expect(motion).not.toBeChecked()
      expect(showPetMock).not.toHaveBeenCalled()
    })

    it('keeps a newer choice of the same size after an earlier refusal', async () => {
      const first = Promise.withResolvers<never>()
      updatePetPreferencesMock.mockReturnValueOnce(first.promise)
      const resize = await openSettings()
      resize(152)
      resize(160)
      resize(152)
      await act(async () => { first.reject(new ApiError(403, null)) })
      expect(updatePetPreferencesMock.mock.calls).toEqual([[{ size: 152 }], [{ size: 160 }], [{ size: 152 }]])
      expectSize(152)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('applies other fields from a focus read without overwriting a concurrent size save', async () => {
      const write = Promise.withResolvers<DesktopPetPreferencesUpdateResponse>()
      const read = Promise.withResolvers<ReturnType<typeof preferencesResponse>>()
      updatePetPreferencesMock.mockReturnValueOnce(write.promise)
      const resize = await openSettings()
      getPreferencesMock.mockReturnValueOnce(read.promise)
      resize(176)
      window.dispatchEvent(new Event('focus'))
      await act(async () => { write.resolve({ ok: true, pet: { ...defaultPetPreferences, size: 176 } }) })
      await act(async () => { read.resolve(preferencesResponse({ ...defaultPetPreferences, showTaskPanel: true })) })

      expectSize(176)
      expect(screen.getByRole('switch', { name: 'Show active task panel' })).toBeChecked()
      expect(updatePetPreferencesMock.mock.calls).toEqual([[{ size: 176 }]])
    })

    it('keeps a newer visibility read when an older focus read returns last', async () => {
      let notify!: (visible: boolean) => void
      onVisibilityChangedMock.mockImplementation(async handler => {
        notify = handler
        return () => {}
      })
      const read = Promise.withResolvers<ReturnType<typeof preferencesResponse>>()
      await openSettings()
      getPreferencesMock.mockReturnValueOnce(read.promise)
        .mockResolvedValueOnce(preferencesResponse({ ...defaultPetPreferences, size: 184, enabled: true }))
      window.dispatchEvent(new Event('focus'))
      await act(async () => { notify(true) })
      expectSize(184)
      await act(async () => { read.resolve(preferencesResponse(defaultPetPreferences)) })
      expectSize(184)
      expect(screen.getByRole('switch', { name: 'Show desktop pet' })).toBeChecked()
      expect(updatePetPreferencesMock).not.toHaveBeenCalled()
    })

    it('confirms a lost size receipt by reading the pet without replaying the write', async () => {
      const resize = await openSettings()
      updatePetPreferencesMock.mockRejectedValueOnce(new TypeError('reply lost after write'))
      getPetPreferencesMock.mockResolvedValueOnce({ exists: true, pet: { ...defaultPetPreferences, size: 176 } })
      await act(async () => { resize(176) })

      expect(getPetPreferencesMock).toHaveBeenCalledOnce()
      expect(updatePetPreferencesMock.mock.calls).toEqual([[{ size: 176 }]])
      expectSize(176)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('keeps an uncertain save visible until a fresh read confirms the value', async () => {
      const resize = await openSettings()
      updatePetPreferencesMock.mockRejectedValueOnce(new TypeError('reply lost'))
      getPetPreferencesMock.mockRejectedValueOnce(new ApiError(503, null))
      await act(async () => { resize(176) })
      expect(getPetPreferencesMock).toHaveBeenCalledOnce()
      expect(screen.getByRole('alert')).toBeVisible()

      getPreferencesMock.mockResolvedValueOnce(preferencesResponse({ ...defaultPetPreferences, size: 176 }))
      await act(async () => { window.dispatchEvent(new Event('focus')) })
      expectSize(176)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(updatePetPreferencesMock.mock.calls).toEqual([[{ size: 176 }]])
    })

    it('compensates only the failed window change even when a size save intervenes', async () => {
      const show = Promise.withResolvers<void>()
      showPetMock.mockReturnValueOnce(show.promise)
      const resize = await openSettings()
      const enabled = screen.getByRole('switch', { name: 'Show desktop pet' })
      await act(async () => { fireEvent.click(enabled) })
      expect(showPetMock).toHaveBeenCalledOnce()
      await act(async () => { resize(176) })
      await act(async () => { show.reject(new Error('window unavailable')) })

      expect(updatePetPreferencesMock.mock.calls).toEqual([[{ enabled: true }], [{ size: 176 }], [{ enabled: false }]])
      expect(hidePetMock).toHaveBeenCalledOnce()
      expect(enabled).not.toBeChecked()
      expectSize(176)
      expect(screen.getByRole('alert')).toHaveTextContent('Pet preferences could not be saved.')
    })

    it('keeps the confirmed setting if the window compensation itself is refused', async () => {
      showPetMock.mockRejectedValueOnce(new Error('window unavailable'))
      updatePetPreferencesMock
        .mockResolvedValueOnce({ ok: true, pet: { ...defaultPetPreferences, enabled: true } })
        .mockRejectedValueOnce(new ApiError(409, null))
      const resize = await openSettings()
      const enabled = screen.getByRole('switch', { name: 'Show desktop pet' })
      await act(async () => { fireEvent.click(enabled) })
      await act(async () => { resize(176) })

      expect(updatePetPreferencesMock.mock.calls).toEqual([[{ enabled: true }], [{ enabled: false }], [{ size: 176 }]])
      expect(enabled).toBeChecked()
      expectSize(176)
      expect(hidePetMock).not.toHaveBeenCalled()
      expect(screen.getByRole('alert')).toHaveTextContent('Pet preferences could not be saved.')
    })

    it('continues the size queue across a settings remount on the same connection', async () => {
      const first = Promise.withResolvers<DesktopPetPreferencesUpdateResponse>()
      updatePetPreferencesMock.mockReturnValueOnce(first.promise)
      const page = render(<PetSettings />)
      fireEvent.change(await screen.findByRole('slider'), { target: { value: '152' } })
      page.unmount()
      render(<PetSettings />)
      const reopened = await screen.findByRole('slider')
      const initialValue = reopened.getAttribute('aria-valuetext')
      fireEvent.change(reopened, { target: { value: '176' } })
      const pending = updatePetPreferencesMock.mock.calls.slice()
      await act(async () => { first.resolve({ ok: true, pet: { ...defaultPetPreferences, size: 152 } }) })
      expect(initialValue).toBe('152px')
      expect(pending).toEqual([[{ size: 152 }]])
      expect(updatePetPreferencesMock.mock.calls).toEqual([[{ size: 152 }], [{ size: 176 }]])
      expectSize(176)
    })

    it('drops queued writes and receipt checks when the connection changes', async () => {
      const first = Promise.withResolvers<never>()
      updatePetPreferencesMock.mockReturnValueOnce(first.promise)
      const resize = await openSettings()
      resize(152)
      resize(176)
      getPreferencesMock.mockResolvedValueOnce(preferencesResponse({ ...defaultPetPreferences, size: 184 }))
      await act(async () => { endConnection() })
      await act(async () => { first.reject(new TypeError('lost reply from the former connection')) })
      expectSize(184)
      expect(getPreferencesMock).toHaveBeenCalledTimes(2)
      expect(getPetPreferencesMock).not.toHaveBeenCalled()
      expect(updatePetPreferencesMock.mock.calls).toEqual([[{ size: 152 }]])
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })
  })

  it('uses the shared theme tokens for selected pet controls', async () => {
    render(<PetSettings />)

    await screen.findByText('Moon Cat')

    const slider = screen.getByRole('slider', { name: 'Pet size' })
    expect(slider).toHaveAttribute('aria-valuetext', '144px')
    expect(slider.closest('.settings-zoom-control')).toHaveStyle({ '--settings-zoom-range-progress': '50%' })
    expect(slider).toHaveClass('accent-[var(--color-brand)]')
    expect(slider).not.toHaveClass('accent-[var(--color-accent)]')

    const motionToggle = screen.getByRole('switch', { name: 'Play animations' })
    const track = motionToggle.nextElementSibling
    const thumb = track?.nextElementSibling
    // The focus ring is the opaque token, not `/40`: the alpha modifier
    // compiles to a color function Safari 15 WebViews drop, and at 40% this
    // ring was barely visible anyway.
    expect(track).toHaveClass(
      'peer-checked:bg-[var(--color-switch-checked-bg)]',
      'peer-focus-visible:ring-[var(--color-border-focus)]',
    )
    expect(thumb).toHaveClass('bg-[var(--color-switch-thumb)]')

    // Selection is a 1.5px terracotta outline over the hover ground, matching
    // the provider list and the worktree cards. The raw `--color-brand` border
    // it used to carry is the accent at full strength, which read as an error
    // outline next to the muted card grid.
    const selectedCard = screen.getByRole('button', { name: 'Selected' }).closest('article')
    expect(selectedCard).toHaveClass(
      'border-[1.5px]',
      'border-[var(--color-primary-fixed-dim)]',
      'bg-[var(--color-surface-hover)]',
    )
  })

  it('opens the app-owned custom pet folder', async () => {
    render(<PetSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Open folder' }))

    await waitFor(() => expect(openFolderMock).toHaveBeenCalledTimes(1))
  })

  it('offers three usable creation paths with no disabled dead end', async () => {
    render(<PetSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Add pet' }))

    expect(screen.getByRole('button', { name: /Use a picture you already have/ })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Draw one with AI that runs and jumps/ })).toBeEnabled()
    expect(screen.getByRole('button', { name: /I already have an action sheet/ })).toBeEnabled()
    expect(screen.getByText(/none of your chat quota is used/i)).toBeInTheDocument()
  })

  it('walks the AI path through the prompt and template before asking for a file', async () => {
    render(<PetSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Add pet' }))
    fireEvent.click(screen.getByRole('button', { name: /Draw one with AI that runs and jumps/ }))

    // Step 1 hands over a prompt the user can paste straight into an image model.
    expect(screen.getByText(/Draw me a game character action sheet/)).toBeInTheDocument()
    expect(screen.getByText(/8 columns x 9 rows/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Copy this prompt/ }))
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith(
      expect.stringContaining('Row 2, all 8 cells'),
    ))

    // Step 2 shows the reference grid rather than describing pixel maths.
    expect(screen.getByRole('img', { name: /Action sheet template/ })).toBeInTheDocument()
    expect(screen.getByText(/a white backdrop becomes a square/i)).toBeInTheDocument()

    // The form only appears once the walkthrough is acknowledged.
    expect(screen.queryByRole('textbox', { name: 'Pet ID' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Done drawing, next' }))
    expect(screen.getByRole('textbox', { name: 'Pet ID' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back to the steps' })).toBeInTheDocument()
    // The form must stay badged as the AI path, not fall through to the "already
    // have a sheet" heading.
    expect(screen.getByRole('heading', { name: /Draw one with AI that runs and jumps/ }))
      .toBeInTheDocument()
  })

  it('tells the user plainly when the sheet has no transparent background', async () => {
    importSheetMock.mockResolvedValueOnce({ status: 'error', errorCode: 'opaque-background' })
    render(<PetSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Add pet' }))
    fireEvent.click(screen.getByRole('button', { name: /I already have an action sheet/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Pet ID' }), { target: { value: 'flat-cat' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Display name' }), { target: { value: 'Flat Cat' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'Needs alpha.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pick an action sheet' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /no transparent background, so the pet would show up as a square/i,
    )
  })

  const orbitFoxCatalog: DesktopPetListResult = {
    pets: [{
      id: 'custom:orbit-fox',
      displayName: 'Orbit Fox',
      description: 'A bright local companion.',
      manifestVersion: 1,
      spriteVersionNumber: 1,
      imagePath: 'pet.webp',
      motionProfile: 'soft-spring-v1',
      mimeType: 'image/webp',
      dataUrl: 'data:image/webp;base64,AAAA',
    }],
    errors: [],
  }

  describe('selection during pet creation', () => {
    async function startCreation() {
      fireEvent.click(await screen.findByRole('button', { name: 'Add pet' }))
      fireEvent.click(screen.getByRole('button', { name: /Use a picture you already have/ }))
      fireEvent.change(screen.getByRole('textbox', { name: 'Pet ID' }), { target: { value: 'orbit-fox' } })
      fireEvent.change(screen.getByRole('textbox', { name: 'Display name' }), { target: { value: 'Orbit Fox' } })
      fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'A bright local companion.' } })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pick a picture' })) })
      expect(createFromImageMock).toHaveBeenCalledOnce()
    }

    function selectButton(name: string) {
      return screen.getByRole('heading', { name }).closest('article')!.querySelector('button')!
    }

    it('keeps a manual choice after reopening settings while the native picker is pending', async () => {
      const creation = Promise.withResolvers<{ id: string }>()
      createFromImageMock.mockReturnValueOnce(creation.promise)
      const page = render(<PetSettings />)
      await startCreation()
      page.unmount()
      render(<PetSettings />)
      await screen.findByText('Moon Cat')
      await act(async () => { fireEvent.click(selectButton('Moon Cat')) })
      listPetsMock.mockResolvedValueOnce(orbitFoxCatalog)
      await act(async () => { creation.resolve({ id: 'custom:orbit-fox' }) })

      expect(updatePetPreferencesMock.mock.calls).toEqual([[{ selectedPetId: 'custom:moon-cat' }]])
      expect(selectButton('Moon Cat')).toHaveAttribute('aria-pressed', 'true')
      expect((await getPetPreferencesMock()).pet.selectedPetId).toBe('custom:moon-cat')
    })

    it('honors a selection observed on focus before the native creation result arrives', async () => {
      const creation = Promise.withResolvers<{ id: string }>()
      createFromImageMock.mockReturnValueOnce(creation.promise)
      render(<PetSettings />)
      await startCreation()
      getPreferencesMock.mockResolvedValueOnce(preferencesResponse({
        ...defaultPetPreferences, selectedPetId: 'huhu-plan', size: 160, motionEnabled: false,
      }))
      await act(async () => { window.dispatchEvent(new Event('focus')) })
      listPetsMock.mockResolvedValueOnce(orbitFoxCatalog)
      await act(async () => { creation.resolve({ id: 'custom:orbit-fox' }) })

      expect(selectButton('弧弧 Huhu')).toHaveAttribute('aria-pressed', 'true')
      expect(selectButton('Orbit Fox')).toHaveAttribute('aria-pressed', 'false')
      expect(screen.getByRole('slider')).toHaveValue('160')
      expect(screen.getByRole('switch', { name: 'Play animations' })).not.toBeChecked()
      expect(updatePetPreferencesMock).not.toHaveBeenCalled()
    })

    it('shows the installed pet without overriding a manual round trip during the list refresh', async () => {
      const list = Promise.withResolvers<DesktopPetListResult>()
      createFromImageMock.mockResolvedValueOnce({ id: 'custom:orbit-fox' })
      render(<PetSettings />)
      await screen.findByText('Moon Cat')
      listPetsMock.mockReturnValueOnce(list.promise)
      await startCreation()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      await act(async () => { fireEvent.click(selectButton('弧弧 Huhu')) })
      await act(async () => { fireEvent.click(selectButton('搭搭 Dada')) })
      await act(async () => { list.resolve(orbitFoxCatalog) })

      expect(selectButton('Orbit Fox')).toHaveAttribute('aria-pressed', 'false')
      expect(selectButton('搭搭 Dada')).toHaveAttribute('aria-pressed', 'true')
      expect(updatePetPreferencesMock.mock.calls).toEqual([
        [{ selectedPetId: 'huhu-plan' }],
        [{ selectedPetId: 'dada-code' }],
      ])
      expect((await getPetPreferencesMock()).pet).toEqual(defaultPetPreferences)
    })

    it('keeps a newer catalog and its selected custom pet when the creation list returns last', async () => {
      const list = Promise.withResolvers<DesktopPetListResult>()
      createFromImageMock.mockResolvedValueOnce({ id: 'custom:orbit-fox' })
      render(<PetSettings />)
      await screen.findByText('Moon Cat')
      listPetsMock.mockReturnValueOnce(list.promise)
      await startCreation()
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      await screen.findByText('Moon Cat')
      await act(async () => { fireEvent.click(selectButton('Moon Cat')) })
      await act(async () => { list.resolve(orbitFoxCatalog) })

      expect(selectButton('Moon Cat')).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByText(/1 custom pet folders were skipped/)).toBeInTheDocument()
      expect(updatePetPreferencesMock.mock.calls).toEqual([[{ selectedPetId: 'custom:moon-cat' }]])
    })

    it('still selects the created pet when only the size changed during the list refresh', async () => {
      const list = Promise.withResolvers<DesktopPetListResult>()
      createFromImageMock.mockResolvedValueOnce({ id: 'custom:orbit-fox' })
      render(<PetSettings />)
      await screen.findByText('Moon Cat')
      listPetsMock.mockReturnValueOnce(list.promise)
      await startCreation()
      fireEvent.change(screen.getByRole('slider'), { target: { value: '176' } })
      await act(async () => { list.resolve(orbitFoxCatalog) })

      expect(selectButton('Orbit Fox')).toHaveAttribute('aria-pressed', 'true')
      expect((await getPetPreferencesMock()).pet).toEqual({
        ...defaultPetPreferences, size: 176, selectedPetId: 'custom:orbit-fox',
      })
    })

    it('queues a manual choice behind an already submitted selection and opens only the chosen pet', async () => {
      const receipt = Promise.withResolvers<DesktopPetPreferencesUpdateResponse>()
      createFromImageMock.mockResolvedValueOnce({ id: 'custom:orbit-fox' })
      render(<PetSettings />)
      const enabled = await screen.findByRole('switch', { name: 'Show desktop pet' })
      await act(async () => { fireEvent.click(enabled) })
      listPetsMock.mockResolvedValueOnce(orbitFoxCatalog)
      updatePetPreferencesMock.mockReturnValueOnce(receipt.promise)
      await startCreation()
      expect(selectButton('Orbit Fox')).toHaveAttribute('aria-pressed', 'true')
      fireEvent.click(selectButton('补补 Bubu'))
      expect(updatePetPreferencesMock.mock.calls).toEqual([[{ enabled: true }], [{ selectedPetId: 'custom:orbit-fox' }]])
      await act(async () => {
        receipt.resolve({ ok: true, pet: { ...defaultPetPreferences, enabled: true, selectedPetId: 'custom:orbit-fox' } })
      })

      expect(selectButton('补补 Bubu')).toHaveAttribute('aria-pressed', 'true')
      expect(updatePetPreferencesMock).toHaveBeenLastCalledWith({ selectedPetId: 'bubu-fix' })
      expect((await getPetPreferencesMock()).pet).toEqual({
        ...defaultPetPreferences, enabled: true, selectedPetId: 'bubu-fix',
      })
      expect(showPetMock).toHaveBeenCalledTimes(2)
    })
  })

  it('creates a lightweight animated pet from one local image and selects it', async () => {
    createFromImageMock.mockResolvedValueOnce({ id: 'custom:orbit-fox' })
    listPetsMock.mockResolvedValueOnce({ pets: [], errors: [] }).mockResolvedValueOnce(orbitFoxCatalog)
    render(<PetSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Add pet' }))
    fireEvent.click(screen.getByRole('button', { name: /Use a picture you already have/ }))
    expect(screen.getByText(/only sways gently/i)).toBeInTheDocument()
    const petId = screen.getByRole('textbox', { name: 'Pet ID' })
    const name = screen.getByRole('textbox', { name: 'Display name' })
    const description = screen.getByRole('textbox', { name: 'Description' })
    expect(petId).toHaveAccessibleDescription(/lowercase letters, numbers and single hyphens/)
    expect(petId).toHaveAttribute('maxlength', '73')
    expect(name).toHaveAttribute('maxlength', '80')
    expect(description).toHaveAttribute('maxlength', '500')
    fireEvent.change(petId, { target: { value: 'orbit-fox' } })
    fireEvent.change(name, { target: { value: 'Orbit Fox' } })
    fireEvent.change(description, { target: { value: 'A bright local companion.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pick a picture' }))

    await waitFor(() => expect(createFromImageMock).toHaveBeenCalledWith({
      slug: 'orbit-fox',
      displayName: 'Orbit Fox',
      description: 'A bright local companion.',
      dialogTitle: 'Choose a pet image with a transparent background',
      dialogFilterName: 'Pet image',
    }))
    expect(importSheetMock).not.toHaveBeenCalled()
    expect(updatePetPreferencesMock).toHaveBeenCalledWith({ selectedPetId: 'custom:orbit-fox' })
    expect(await screen.findByText('Orbit Fox')).toBeInTheDocument()
  })

  it('creates a validated atlas package in app storage and selects it', async () => {
    importSheetMock.mockResolvedValueOnce({ status: 'created', id: 'custom:orbit-fox' })
    listPetsMock.mockResolvedValueOnce({
      pets: [{
        id: 'custom:moon-cat',
        displayName: 'Moon Cat',
        description: 'A quiet moonlight companion.',
        spriteVersionNumber: 2,
        spritesheetPath: 'spritesheet.webp',
        mimeType: 'image/webp',
        dataUrl: 'data:image/webp;base64,AAAA',
      }],
      errors: [],
    }).mockResolvedValueOnce({
      pets: [{
        id: 'custom:orbit-fox',
        displayName: 'Orbit Fox',
        description: 'A bright local companion.',
        spriteVersionNumber: 2,
        spritesheetPath: 'spritesheet.png',
        mimeType: 'image/png',
        dataUrl: 'data:image/png;base64,AAAA',
      }],
      errors: [],
    })
    render(<PetSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Add pet' }))
    fireEvent.click(screen.getByRole('button', { name: /I already have an action sheet/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Pet ID' }), { target: { value: 'orbit-fox' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Display name' }), { target: { value: 'Orbit Fox' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), {
      target: { value: 'A bright local companion.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Pick an action sheet' }))

    await waitFor(() => expect(importSheetMock).toHaveBeenCalledWith(expect.anything(), {
      slug: 'orbit-fox',
      displayName: 'Orbit Fox',
      description: 'A bright local companion.',
      dialogTitle: 'Choose a pet action sheet',
      dialogFilterName: 'Pet action sheet',
    }))
    expect(updatePetPreferencesMock).toHaveBeenCalledWith({ selectedPetId: 'custom:orbit-fox' })
    expect(await screen.findByText('Orbit Fox')).toBeInTheDocument()
  })

  it('keeps the create dialog open and localizes validation failures', async () => {
    importSheetMock.mockResolvedValueOnce({ status: 'error', errorCode: 'invalid-image-dimensions' })
    render(<PetSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Add pet' }))
    fireEvent.click(screen.getByRole('button', { name: /I already have an action sheet/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Pet ID' }), { target: { value: 'bad-atlas' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Display name' }), { target: { value: 'Bad Atlas' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'Needs repair.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pick an action sheet' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /cannot be sliced into 8 columns by 9 rows/i,
    )
    expect(screen.getByRole('dialog', { name: 'Make your own pet' })).toBeInTheDocument()
    expect(updatePetPreferencesMock).not.toHaveBeenCalledWith(expect.objectContaining({
      selectedPetId: 'custom:bad-atlas',
    }))
  })

  it('keeps an installed pet visible when selecting it cannot be persisted', async () => {
    importSheetMock.mockResolvedValueOnce({ status: 'created', id: 'custom:orbit-fox' })
    listPetsMock.mockResolvedValueOnce({ pets: [], errors: [] }).mockResolvedValueOnce({
      pets: [{
        id: 'custom:orbit-fox',
        displayName: 'Orbit Fox',
        description: 'A bright local companion.',
        spriteVersionNumber: 2,
        spritesheetPath: 'spritesheet.png',
        mimeType: 'image/png',
        dataUrl: 'data:image/png;base64,AAAA',
      }],
      errors: [],
    })
    updatePetPreferencesMock.mockRejectedValueOnce(new Error('disk full'))
    render(<PetSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Add pet' }))
    fireEvent.click(screen.getByRole('button', { name: /I already have an action sheet/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Pet ID' }), { target: { value: 'orbit-fox' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Display name' }), { target: { value: 'Orbit Fox' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), {
      target: { value: 'A bright local companion.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Pick an action sheet' }))

    expect(await screen.findByText('Orbit Fox')).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Make your own pet' })).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Pet preferences could not be saved.')
  })

  it('offers a retry when preferences or the custom catalog cannot be loaded', async () => {
    getPreferencesMock.mockRejectedValueOnce(new Error('server unavailable'))
    render(<PetSettings />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Pets could not be loaded.')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('heading', { name: 'Built-in pets' })).toBeInTheDocument()
    expect(getPreferencesMock).toHaveBeenCalledTimes(2)
  })

  it('uses the active locale for native picker labels and image validation', async () => {
    useSettingsStore.setState({ locale: 'zh' })
    createFromImageMock.mockResolvedValueOnce({ errorCode: 'invalid-image-dimensions' })
    render(<PetSettings />)

    fireEvent.click(await screen.findByRole('button', { name: '添加宠物' }))
    fireEvent.click(screen.getByRole('button', { name: /用一张现成的图/ }))
    fireEvent.change(screen.getByRole('textbox', { name: '宠物 ID' }), { target: { value: 'bad-image' } })
    fireEvent.change(screen.getByRole('textbox', { name: '显示名称' }), { target: { value: 'Bad Image' } })
    fireEvent.change(screen.getByRole('textbox', { name: '宠物描述' }), { target: { value: 'Needs repair.' } })
    fireEvent.click(screen.getByRole('button', { name: '选图片，做宠物' }))

    await waitFor(() => expect(createFromImageMock).toHaveBeenCalledWith(expect.objectContaining({
      dialogTitle: '选一张背景透明的宠物图片',
      dialogFilterName: '宠物图片',
    })))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '图片长宽都要在 32 到 4096 像素之间，总像素数不超过 16,777,216。',
    )
  })
})
