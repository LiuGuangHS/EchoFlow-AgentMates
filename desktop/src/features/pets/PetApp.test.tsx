import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import type { DesktopPetPreferencesResponse } from '@/api/desktopUiPreferences'
import type { SessionChatStatusResponse } from '@/api/sessions'
import type { DesktopPetListResult } from '../../lib/desktopHost/types'
import type { SessionListItem } from '../../types/session'

const mocks = vi.hoisted(() => ({
  preferences: {
    enabled: true,
    selectedPetId: 'dada-code',
    size: 112,
    showTaskPanel: true,
    collapsed: false,
    motionEnabled: true,
    lastSessionId: 'session-running' as string | null,
  },
  chats: {} as Record<string, any>,
  sessions: [] as SessionListItem[],
  fetchSessions: vi.fn(),
  getChatStatus: vi.fn(),
  getPetPreferences: vi.fn(),
  listPets: vi.fn(),
  updatePetPreferences: vi.fn(),
  initializeDesktopServerUrl: vi.fn(),
  focusSession: vi.fn(),
  focusMainWindow: vi.fn(),
  hidePet: vi.fn(),
  showContextMenu: vi.fn(),
  dragWindow: vi.fn(),
  setIgnoreMouseEvents: vi.fn(),
  setInteractiveRegions: vi.fn(),
  onPanelPlacementChanged: vi.fn(),
}))

vi.mock('../../api/desktopUiPreferences', () => ({
  desktopUiPreferencesApi: {
    getPetPreferences: mocks.getPetPreferences,
    updatePetPreferences: mocks.updatePetPreferences,
  },
}))

vi.mock('../../api/sessions', () => ({
  sessionsApi: {
    getChatStatus: mocks.getChatStatus,
  },
}))

vi.mock('../../lib/desktopRuntime', () => ({
  initializeDesktopServerUrl: mocks.initializeDesktopServerUrl,
}))

vi.mock('../../lib/desktopHost', () => ({
  getDesktopHost: () => ({
    pets: {
      list: mocks.listPets,
      focusSession: mocks.focusSession,
      focusMainWindow: mocks.focusMainWindow,
      hide: mocks.hidePet,
      showContextMenu: mocks.showContextMenu,
      dragWindow: mocks.dragWindow,
      setIgnoreMouseEvents: mocks.setIgnoreMouseEvents,
      setInteractiveRegions: mocks.setInteractiveRegions,
      onPanelPlacementChanged: mocks.onPanelPlacementChanged,
    },
  }),
}))

vi.mock('../../stores/sessionStore', () => {
  const useSessionStore = (selector: (state: { sessions: SessionListItem[] }) => unknown) => selector({
    sessions: mocks.sessions,
  })
  useSessionStore.getState = () => ({ fetchSessions: mocks.fetchSessions })
  return { useSessionStore }
})

vi.mock('../../stores/chatStore', () => {
  const getState = () => ({ sessions: mocks.chats })
  const useChatStore = (selector: (state: ReturnType<typeof getState>) => unknown) => selector(getState())
  useChatStore.getState = getState
  return { useChatStore }
})

vi.mock('../../i18n', () => ({
  useTranslation: () => (key: string, params?: Record<string, unknown>) => (
    params?.count === undefined ? key : `${key}:${params.count}`
  ),
}))

import { PetActivityPanel } from './PetActivityPanel'
import { PetApp } from './PetApp'
import type { PetSessionActivity } from './petSessionModel'

function session(id: string, title: string, modifiedAt: string): SessionListItem {
  return {
    id,
    title,
    createdAt: modifiedAt,
    modifiedAt,
    messageCount: 2,
    projectPath: '/project',
    workDir: '/project',
    workDirExists: true,
  }
}

function chat(chatState: string, preview: string) {
  return {
    chatState,
    connectionState: 'connected',
    connectionSnapshotReady: true,
    historyStatus: 'ready',
    streamingText: '',
    statusVerb: '',
    messages: preview
      ? [{ id: 'reply', type: 'assistant_text', content: preview, timestamp: 1 }]
      : [],
  }
}

function firePointer(
  target: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  init: MouseEventInit & { pointerId: number, isPrimary?: boolean },
) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init })
  Object.defineProperties(event, {
    pointerId: { value: init.pointerId },
    isPrimary: { value: init.isPrimary ?? true },
  })
  fireEvent(target, event)
}

describe('PetApp', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.preferences.enabled = true
    mocks.preferences.selectedPetId = 'dada-code'
    mocks.preferences.size = 112
    mocks.preferences.showTaskPanel = true
    mocks.preferences.collapsed = false
    mocks.preferences.motionEnabled = true
    mocks.preferences.lastSessionId = 'session-running'
    mocks.getPetPreferences.mockReset().mockImplementation(async () => ({ exists: true, pet: { ...mocks.preferences } }))
    mocks.listPets.mockReset().mockResolvedValue({ pets: [], errors: [] })
    mocks.sessions = [
      session('session-running', 'Build pet window', '2026-07-19T12:01:00Z'),
      session('session-idle', 'Review animation', '2026-07-19T12:00:00Z'),
    ]
    mocks.chats = {
      'session-running': chat('thinking', 'Planning the next animation…'),
      'session-idle': chat('idle', 'The atlas is ready.'),
    }
    mocks.initializeDesktopServerUrl.mockResolvedValue('http://127.0.0.1:3456')
    mocks.fetchSessions.mockResolvedValue(undefined)
    mocks.showContextMenu.mockResolvedValue(true)
    mocks.dragWindow.mockResolvedValue(undefined)
    mocks.setInteractiveRegions.mockResolvedValue(undefined)
    mocks.onPanelPlacementChanged.mockResolvedValue(() => undefined)
    mocks.focusMainWindow.mockResolvedValue(undefined)
    mocks.focusSession.mockResolvedValue(undefined)
    mocks.getChatStatus.mockImplementation(async (sessionId: string) => ({
      state: sessionId === 'session-running' ? 'thinking' : 'idle',
      activityState: sessionId === 'session-running' ? 'running' : 'idle',
    }))
    mocks.updatePetPreferences.mockImplementation(async (pet) => ({
      ok: true,
      preferences: { pet },
    }))
  })

  afterEach(() => cleanup())

  it('passes the rendered activity to the parent after same-title rows change order', () => {
    const first: PetSessionActivity = {
      session: session('first', 'Shared title', '2026-07-19T12:01:00Z'),
      status: 'waiting',
      preview: '',
    }
    const second: PetSessionActivity = {
      ...first,
      session: session('second', 'Shared title', '2026-07-19T12:00:00Z'),
    }
    const props = {
      cardRef: null,
      toggleRef: null,
      error: null,
      onOpen: vi.fn(),
      onCollapse: vi.fn(),
      onMouseEnter: vi.fn(),
      onMouseLeave: vi.fn(),
    }
    const view = render(<PetActivityPanel {...props} activities={[first, second]} permissions />)
    fireEvent.click(screen.getAllByText('Shared title')[1]!)
    expect(props.onOpen.mock.calls[0]?.[0]).toBe(second)

    const resumed: PetSessionActivity = { ...second, status: 'running' }
    view.rerender(<PetActivityPanel {...props} activities={[resumed, first]} permissions={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Shared title, pet.window.status.running' }))
    fireEvent.click(screen.getByRole('button', { name: 'pet.window.hideTasks:2' }))
    expect(props.onOpen.mock.calls[1]?.[0]).toBe(resumed)
    expect(props.onOpen).toHaveBeenCalledTimes(2)
    expect(props.onCollapse).toHaveBeenCalledOnce()
    expect(mocks.focusSession).not.toHaveBeenCalled()
  })

  describe('pet preference polling', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      mocks.preferences.motionEnabled = false
    })

    afterEach(() => {
      cleanup()
      vi.useRealTimers()
    })

    async function poll(ms = 1_500) {
      await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    }

    it('ignores a late poll for a missing custom pet after a newer manual choice', async () => {
      render(<PetApp />)
      await screen.findByRole('img', { name: '搭搭 Dada' })
      const old = Promise.withResolvers<DesktopPetPreferencesResponse>()
      mocks.getPetPreferences.mockReturnValueOnce(old.promise)
      await poll()
      mocks.preferences.selectedPetId = 'huhu-plan'
      mocks.preferences.size = 176
      await poll()
      expect(screen.getByRole('img')).toHaveAccessibleName('弧弧 Huhu')
      await act(async () => {
        old.resolve({ exists: true, pet: { ...mocks.preferences, selectedPetId: 'custom:gone', size: 96 } })
      })

      expect(screen.getByRole('img')).toHaveAccessibleName('弧弧 Huhu')
      expect(screen.getByRole('img')).toHaveStyle({ width: '176px' })
      expect(mocks.listPets).toHaveBeenCalledOnce()
      expect(mocks.updatePetPreferences).not.toHaveBeenCalled()
    })

    it('discards a poll from the previous connection before accepting the new one', async () => {
      render(<PetApp />)
      await screen.findByRole('img', { name: '搭搭 Dada' })
      const old = Promise.withResolvers<DesktopPetPreferencesResponse>()
      mocks.getPetPreferences.mockReturnValueOnce(old.promise)
      await poll()
      await act(async () => { endConnection() })
      await act(async () => {
        old.resolve({ exists: true, pet: { ...mocks.preferences, selectedPetId: 'huhu-plan' } })
      })
      expect(screen.getByRole('img')).toHaveAccessibleName('搭搭 Dada')
      mocks.preferences.selectedPetId = 'bubu-fix'
      await poll()
      expect(screen.getByRole('img')).toHaveAccessibleName('补补 Bubu')
      expect(mocks.updatePetPreferences).not.toHaveBeenCalled()
    })

    it('merges a changed pet and size without undoing a panel write settled after the poll began', async () => {
      const write = Promise.withResolvers<void>()
      mocks.updatePetPreferences.mockReturnValueOnce(write.promise)
      render(<PetApp />)
      fireEvent.click(await screen.findByRole('button', { name: 'pet.window.hideTasks:1' }))
      const read = Promise.withResolvers<DesktopPetPreferencesResponse>()
      mocks.getPetPreferences.mockReturnValueOnce(read.promise)
      await poll()
      await act(async () => { write.resolve() })
      mocks.preferences.selectedPetId = 'bubu-fix'
      mocks.preferences.size = 160
      await act(async () => { read.resolve({ exists: true, pet: { ...mocks.preferences } }) })

      expect(screen.getByRole('img')).toHaveAccessibleName('补补 Bubu')
      expect(screen.getByRole('img')).toHaveStyle({ width: '160px' })
      expect(screen.queryByRole('list')).not.toBeInTheDocument()
      expect(mocks.updatePetPreferences.mock.calls).toEqual([[{ showTaskPanel: false }]])
      await poll()
      expect(screen.getByRole('list')).toBeInTheDocument()
    })

    it('retains a newly loaded custom pet when a periodic catalog request returns last', async () => {
      render(<PetApp />)
      await screen.findByRole('img', { name: '搭搭 Dada' })
      const list = Promise.withResolvers<DesktopPetListResult>()
      mocks.listPets.mockReturnValueOnce(list.promise)
      await poll(30_000)
      expect(mocks.listPets).toHaveBeenCalledTimes(2)
      mocks.preferences.selectedPetId = 'custom:moon-cat'
      mocks.listPets.mockResolvedValueOnce({
        pets: [{
          id: 'custom:moon-cat',
          displayName: 'Moon Cat',
          description: 'A quiet pet.',
          spriteVersionNumber: 2,
          spritesheetPath: 'spritesheet.webp',
          mimeType: 'image/webp',
          dataUrl: 'data:image/webp;base64,AAAA',
        }],
        errors: [],
      })
      await poll()
      expect(screen.getByRole('img')).toHaveAccessibleName('Moon Cat')
      await act(async () => { list.resolve({ pets: [], errors: [] }) })

      expect(screen.getByRole('img')).toHaveAccessibleName('Moon Cat')
      expect(mocks.updatePetPreferences).not.toHaveBeenCalled()
    })

    it('checks the saved choice before replacing a missing pet between polls', async () => {
      const list = Promise.withResolvers<DesktopPetListResult>()
      mocks.preferences.selectedPetId = 'custom:gone'
      mocks.listPets.mockResolvedValueOnce({ pets: [], errors: [] }).mockReturnValueOnce(list.promise)
      render(<PetApp />)
      await screen.findByRole('img')
      expect(mocks.listPets).toHaveBeenCalledTimes(2)
      mocks.preferences.selectedPetId = 'huihui-build'
      await act(async () => { list.resolve({ pets: [], errors: [] }) })

      expect(mocks.updatePetPreferences).not.toHaveBeenCalled()
      expect(screen.getByRole('img')).toHaveAccessibleName('回回 Huihui')
    })

    it('still patches only the selection for a confirmed missing pet', async () => {
      mocks.preferences.selectedPetId = 'custom:gone'
      render(<PetApp />)
      await screen.findByRole('img', { name: '搭搭 Dada' })
      expect(mocks.updatePetPreferences.mock.calls).toEqual([[{ selectedPetId: 'dada-code' }]])
    })
  })

  it('hides the task panel by preference even while work is active', async () => {
    mocks.preferences.showTaskPanel = false
    render(<PetApp />)

    expect(await screen.findByRole('button', { name: 'pet.window.interact' })).toBeInTheDocument()
    await waitFor(() => {
      expect(mocks.getChatStatus).toHaveBeenCalledWith('session-running', expect.any(AbortSignal))
    })
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('pet.window.sessionCount:1')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(mocks.setInteractiveRegions.mock.calls.at(-1)?.[0]).toHaveLength(2)
    })

    fireEvent.click(screen.getByRole('button', { name: 'pet.window.expandTasks:1' }))
    expect(mocks.updatePetPreferences).toHaveBeenCalledWith({ showTaskPanel: true })
    expect(await screen.findByRole('list')).toBeInTheDocument()
  })

  it('hides the task panel when no task is active even if the preference is enabled', async () => {
    mocks.chats = {
      'session-running': chat('idle', 'The build is done.'),
      'session-idle': chat('idle', 'The atlas is ready.'),
    }
    mocks.getChatStatus.mockResolvedValue({ state: 'idle', activityState: 'idle' })
    render(<PetApp />)

    expect(await screen.findByRole('button', { name: 'pet.window.interact' })).toBeInTheDocument()
    await waitFor(() => {
      expect(mocks.getChatStatus).toHaveBeenCalledTimes(2)
    })
    expect(screen.queryByText('pet.window.noSessions')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('pet.window.sessionCount:0')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(mocks.setInteractiveRegions.mock.calls.at(-1)?.[0]).toHaveLength(1)
    })
  })

  it('hides the whole task surface when an older server reports only completed review markers', async () => {
    mocks.chats = {
      'session-running': chat('idle', 'The build is done.'),
      'session-idle': chat('idle', 'The atlas is ready.'),
    }
    mocks.getChatStatus.mockResolvedValue({ state: 'idle', activityState: 'review' })
    render(<PetApp />)

    expect(await screen.findByRole('button', { name: 'pet.window.interact' })).toBeInTheDocument()
    await waitFor(() => {
      expect(mocks.getChatStatus).toHaveBeenCalledTimes(2)
    })
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    expect(screen.queryByText('Build pet window')).not.toBeInTheDocument()
    expect(screen.queryByText('Review animation')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('pet.window.expandTasks:2')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(mocks.setInteractiveRegions.mock.calls.at(-1)?.[0]).toHaveLength(1)
    })
  })

  it('shows only active session work and opens the task from the whole row', async () => {
    render(<PetApp />)

    const runningRow = await screen.findByRole('button', {
      name: 'Build pet window, pet.window.status.running',
    })
    expect(screen.getByRole('list')).toBeInTheDocument()
    expect(screen.queryByText('Review animation')).not.toBeInTheDocument()
    expect(screen.queryByText('Planning the next animation…')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'pet.window.send' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'pet.window.stop' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'pet.window.open' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'pet.window.closePanel' })).not.toBeInTheDocument()

    await waitFor(() => {
      expect(mocks.getChatStatus).toHaveBeenCalledWith('session-running', expect.any(AbortSignal))
      expect(mocks.getChatStatus).toHaveBeenCalledWith('session-idle', expect.any(AbortSignal))
    })

    fireEvent.click(runningRow)
    expect(mocks.focusSession).toHaveBeenCalledWith('session-running')
  })

  it('hides legacy review sessions while keeping real active work visible', async () => {
    mocks.getChatStatus.mockImplementation(async (sessionId: string) => ({
      state: 'thinking',
      activityState: sessionId === 'session-idle' ? 'review' : 'running',
    }))
    render(<PetApp />)

    await screen.findByRole('button', {
      name: 'Build pet window, pet.window.status.running',
    })
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(screen.queryByText('Review animation')).not.toBeInTheDocument()
  })

  it('shows every active task and returns the card to its badge from the chevron', async () => {
    mocks.sessions = [
      session('session-running', 'Build pet window', '2026-07-19T12:01:00Z'),
      session('session-second', 'Polish animation', '2026-07-19T12:00:00Z'),
    ]
    mocks.chats = {
      'session-running': chat('thinking', 'First preview'),
      'session-second': chat('thinking', 'Second preview'),
    }
    mocks.getChatStatus.mockResolvedValue({ state: 'thinking', activityState: 'running' })
    render(<PetApp />)

    expect(await screen.findByRole('button', {
      name: 'Build pet window, pet.window.status.running',
    })).toBeInTheDocument()
    expect(screen.getByRole('button', {
      name: 'Polish animation, pet.window.status.running',
    })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', {
      name: 'pet.window.hideTasks:2',
    }))

    expect(mocks.focusSession).not.toHaveBeenCalled()
    expect(mocks.updatePetPreferences).toHaveBeenCalledWith({ showTaskPanel: false })
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'pet.window.expandTasks:2' })).toBeInTheDocument()
  })

  it('hides the card while keeping the mascot and task badge interactive', async () => {
    render(<PetApp />)
    await screen.findByRole('button', {
      name: 'Build pet window, pet.window.status.running',
    })
    await waitFor(() => {
      expect(mocks.setInteractiveRegions).toHaveBeenCalledWith(expect.any(Array))
      expect(mocks.setInteractiveRegions.mock.calls.at(-1)?.[0]).toHaveLength(3)
    })

    fireEvent.click(screen.getByRole('button', {
      name: 'pet.window.hideTasks:1',
    }))

    expect(mocks.updatePetPreferences).toHaveBeenCalledWith({ showTaskPanel: false })
    expect(mocks.hidePet).not.toHaveBeenCalled()
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'pet.window.expandTasks:1' })).toBeInTheDocument()
    await waitFor(() => {
      expect(mocks.setInteractiveRegions.mock.calls.at(-1)?.[0]).toHaveLength(2)
    })
  })

  it('shows a separate permission badge even when the task card is expanded', async () => {
    mocks.sessions.push(session('session-waiting', 'Approve file edit', '2026-07-19T12:02:00Z'))
    mocks.chats['session-waiting'] = chat('permission_pending', '')
    render(<PetApp />)

    const badge = await screen.findByRole('button', { name: 'pet.window.expandPermissions:1' })
    expect(badge).toHaveTextContent('1')
    expect(screen.getByRole('list')).toHaveAccessibleName('pet.window.sessionCount:2')
    await waitFor(() => {
      expect(mocks.setInteractiveRegions.mock.calls.at(-1)?.[0]).toHaveLength(4)
    })
  })

  it('expands only waiting sessions, focuses their conversation, and collapses back to both badges', async () => {
    mocks.preferences.showTaskPanel = false
    mocks.sessions.push(
      session('session-first-permission', 'Approve file edit', '2026-07-19T12:02:00Z'),
      session('session-second-permission', 'Approve command', '2026-07-19T12:03:00Z'),
    )
    mocks.chats['session-first-permission'] = chat('permission_pending', '')
    mocks.chats['session-second-permission'] = chat('permission_pending', '')
    render(<PetApp />)

    fireEvent.click(await screen.findByRole('button', { name: 'pet.window.expandPermissions:2' }))

    expect(screen.getByRole('list')).toHaveAccessibleName('pet.window.permissionCount:2')
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.queryByText('Build pet window')).not.toBeInTheDocument()
    expect(screen.queryByText('Review animation')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'pet.window.expandPermissions:2' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'pet.window.expandTasks:3' })).toBeInTheDocument()

    mocks.getChatStatus.mockResolvedValueOnce({ state: 'thinking', activityState: 'waiting' })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', {
        name: 'Approve file edit, pet.window.status.waiting',
      }))
    })
    expect(mocks.focusSession).toHaveBeenCalledWith('session-first-permission')

    fireEvent.click(screen.getByRole('button', { name: 'pet.window.hidePermissions:2' }))
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'pet.window.expandPermissions:2' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'pet.window.expandTasks:3' })).toBeInTheDocument()
    await waitFor(() => {
      expect(mocks.setInteractiveRegions.mock.calls.at(-1)?.[0]).toHaveLength(3)
    })
  })

  it.each([true, false])('preserves the task panel preference %s when opening and closing approvals', async (showTaskPanel) => {
    mocks.preferences.showTaskPanel = showTaskPanel
    mocks.sessions.push(session('session-waiting', 'Approve command', '2026-07-19T12:02:00Z'))
    mocks.chats['session-waiting'] = chat('permission_pending', '')
    render(<PetApp />)

    fireEvent.click(await screen.findByRole('button', { name: 'pet.window.expandPermissions:1' }))
    expect(screen.getAllByRole('list')).toHaveLength(1)
    expect(screen.getByRole('list')).toHaveAccessibleName('pet.window.permissionCount:1')
    expect(mocks.updatePetPreferences).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'pet.window.hidePermissions:1' }))
    expect(screen.getByRole('button', { name: 'pet.window.expandPermissions:1' })).toBeInTheDocument()
    if (showTaskPanel) {
      expect(screen.getByRole('list')).toHaveAccessibleName('pet.window.sessionCount:2')
    } else {
      expect(screen.queryByRole('list')).not.toBeInTheDocument()
    }
    expect(mocks.updatePetPreferences).not.toHaveBeenCalled()
  })

  it('restores the expanded task panel after the last approval resolves without saving preferences', async () => {
    mocks.sessions.push(session('session-waiting', 'Approve command', '2026-07-19T12:02:00Z'))
    mocks.chats['session-waiting'] = chat('permission_pending', '')
    const { rerender } = render(<PetApp />)

    fireEvent.click(await screen.findByRole('button', { name: 'pet.window.expandPermissions:1' }))
    expect(screen.getByRole('list')).toHaveAccessibleName('pet.window.permissionCount:1')

    mocks.chats = { ...mocks.chats, 'session-waiting': chat('thinking', '') }
    rerender(<PetApp />)
    expect(screen.getByRole('list')).toHaveAccessibleName('pet.window.sessionCount:2')
    expect(screen.queryByRole('button', { name: 'pet.window.expandPermissions:1' })).not.toBeInTheDocument()
    expect(mocks.updatePetPreferences).not.toHaveBeenCalled()
  })

  it('omits panel controls from collapsed badges until the activity panel is mounted', async () => {
    mocks.preferences.showTaskPanel = false
    mocks.sessions.push(session('session-waiting', 'Approve command', '2026-07-19T12:02:00Z'))
    mocks.chats['session-waiting'] = chat('permission_pending', '')
    const { container } = render(<PetApp />)

    const permissionBadge = await screen.findByRole('button', { name: 'pet.window.expandPermissions:1' })
    const taskBadge = screen.getByRole('button', { name: 'pet.window.expandTasks:2' })
    expect(permissionBadge).toHaveAttribute('aria-expanded', 'false')
    expect(taskBadge).toHaveAttribute('aria-expanded', 'false')
    expect(permissionBadge).not.toHaveAttribute('aria-controls')
    expect(taskBadge).not.toHaveAttribute('aria-controls')
    expect(container.querySelector('#pet-activity-panel')).not.toBeInTheDocument()

    fireEvent.click(permissionBadge)
    const collapse = screen.getByRole('button', { name: 'pet.window.hidePermissions:1' })
    expect(collapse).toHaveAttribute('aria-expanded', 'true')
    expect(collapse).toHaveAttribute('aria-controls', 'pet-activity-panel')
    expect(screen.getByRole('button', { name: 'pet.window.expandTasks:2' }))
      .toHaveAttribute('aria-controls', 'pet-activity-panel')
    expect(container.querySelector('#pet-activity-panel')).toBeInTheDocument()

    fireEvent.click(collapse)
    expect(container.querySelector('[aria-controls]')).not.toBeInTheDocument()
    expect(container.querySelector('#pet-activity-panel')).not.toBeInTheDocument()
  })

  it('keeps badge controls linked to the mounted shared panel when switching lists', async () => {
    mocks.sessions.push(session('session-waiting', 'Approve command', '2026-07-19T12:02:00Z'))
    mocks.chats['session-waiting'] = chat('permission_pending', '')
    const { container } = render(<PetApp />)

    const permissionBadge = await screen.findByRole('button', { name: 'pet.window.expandPermissions:1' })
    expect(permissionBadge).toHaveAttribute('aria-controls', 'pet-activity-panel')
    expect(container.querySelector('#pet-activity-panel')).toBeInTheDocument()

    fireEvent.click(permissionBadge)
    const taskBadge = screen.getByRole('button', { name: 'pet.window.expandTasks:2' })
    expect(taskBadge).toHaveAttribute('aria-controls', 'pet-activity-panel')
    fireEvent.click(taskBadge)
    expect(screen.getByRole('list')).toHaveAccessibleName('pet.window.sessionCount:2')
    expect(screen.getByRole('button', { name: 'pet.window.expandPermissions:1' }))
      .toHaveAttribute('aria-controls', 'pet-activity-panel')
    expect(container.querySelector('#pet-activity-panel')).toBeInTheDocument()
  })

  it('focuses the correct conversation when approval rows share the same title', async () => {
    mocks.preferences.showTaskPanel = false
    mocks.sessions.push(
      session('session-first-permission', 'Approve command', '2026-07-19T12:02:00Z'),
      session('session-second-permission', 'Approve command', '2026-07-19T12:03:00Z'),
    )
    mocks.chats['session-first-permission'] = chat('permission_pending', '')
    mocks.chats['session-second-permission'] = chat('permission_pending', '')
    render(<PetApp />)

    fireEvent.click(await screen.findByRole('button', { name: 'pet.window.expandPermissions:2' }))
    const rows = screen.getAllByRole('button', {
      name: 'Approve command, pet.window.status.waiting',
    })
    expect(rows).toHaveLength(2)

    mocks.getChatStatus.mockResolvedValue({ state: 'thinking', activityState: 'waiting' })
    await act(async () => { fireEvent.click(rows[0]!) })
    await act(async () => { fireEvent.click(rows[1]!) })
    expect(mocks.focusSession.mock.calls).toEqual([
      ['session-second-permission'],
      ['session-first-permission'],
    ])
  })

  it('switches between the task and permission cards without showing two lists', async () => {
    mocks.sessions.push(session('session-waiting', 'Approve command', '2026-07-19T12:02:00Z'))
    mocks.chats['session-waiting'] = chat('permission_pending', '')
    render(<PetApp />)

    fireEvent.click(await screen.findByRole('button', { name: 'pet.window.expandPermissions:1' }))
    expect(screen.getAllByRole('list')).toHaveLength(1)
    expect(screen.getByRole('list')).toHaveAccessibleName('pet.window.permissionCount:1')
    expect(screen.queryByText('Build pet window')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'pet.window.expandTasks:2' }))
    expect(screen.getAllByRole('list')).toHaveLength(1)
    expect(screen.getByRole('list')).toHaveAccessibleName('pet.window.sessionCount:2')
    expect(screen.getByText('Build pet window')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'pet.window.expandPermissions:1' })).toBeInTheDocument()
  })

  it('removes the permission surface when the last request resolves and keeps the next request collapsed', async () => {
    mocks.preferences.showTaskPanel = false
    mocks.sessions.push(session('session-waiting', 'Approve file edit', '2026-07-19T12:02:00Z'))
    mocks.chats['session-waiting'] = chat('permission_pending', '')
    const { rerender } = render(<PetApp />)

    fireEvent.click(await screen.findByRole('button', { name: 'pet.window.expandPermissions:1' }))
    expect(screen.getByRole('list')).toHaveAccessibleName('pet.window.permissionCount:1')

    mocks.chats = { ...mocks.chats, 'session-waiting': chat('thinking', '') }
    rerender(<PetApp />)
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'pet.window.expandPermissions:1' })).not.toBeInTheDocument()
    await waitFor(() => {
      expect(mocks.setInteractiveRegions.mock.calls.at(-1)?.[0]).toHaveLength(2)
    })

    mocks.chats = { ...mocks.chats, 'session-waiting': chat('permission_pending', '') }
    rerender(<PetApp />)
    expect(screen.getByRole('button', { name: 'pet.window.expandPermissions:1' })).toBeInTheDocument()
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
  })

  it('detects permission requests in the polled runtime without loading the conversation', async () => {
    mocks.preferences.showTaskPanel = false
    mocks.sessions.push(session('session-remote', 'Approve remote task', '2026-07-19T12:02:00Z'))
    mocks.getChatStatus.mockImplementation(async (sessionId: string) => ({
      state: 'thinking',
      activityState: sessionId === 'session-remote' ? 'waiting' : 'running',
    }))
    render(<PetApp />)

    fireEvent.click(await screen.findByRole('button', { name: 'pet.window.expandPermissions:1' }))
    expect(screen.getByRole('button', {
      name: 'Approve remote task, pet.window.status.waiting',
    })).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    expect(mocks.chats['session-remote']).toBeUndefined()
  })

  describe('approval status and navigation', () => {
    const waiting: SessionChatStatusResponse = { state: 'thinking', activityState: 'waiting' }
    const idle: SessionChatStatusResponse = { state: 'idle', activityState: 'idle' }
    const running: SessionChatStatusResponse = { state: 'thinking', activityState: 'running' }
    const badge = 'pet.window.expandPermissions:1'
    const pendingRow = 'Review action, pet.window.status.waiting'

    async function poll() {
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
    }

    async function openApprovals() {
      const view = render(<PetApp />)
      fireEvent.click(await screen.findByRole('button', { name: badge }))
      expect(screen.getByRole('button', { name: pendingRow })).toBeVisible()
      return view
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      mocks.preferences.showTaskPanel = false
      mocks.preferences.motionEnabled = false
      mocks.chats = {}
      mocks.sessions = [session('review', 'Review action', '2026-07-19T12:00:00Z')]
      mocks.getChatStatus.mockResolvedValue(waiting)
    })

    afterEach(() => {
      cleanup()
      vi.useRealTimers()
      mocks.getChatStatus.mockReset()
    })

    it.each([401, 403, 404])('drops a stale approval on HTTP %i until a successful read', async status => {
      await openApprovals()
      mocks.getChatStatus.mockRejectedValueOnce(new ApiError(status, null))
      await poll()
      expect(screen.queryByRole('list')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: badge })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'pet.window.expandTasks:1' })).not.toBeInTheDocument()
      mocks.getChatStatus.mockRejectedValueOnce(new ApiError(503, null))
      await poll()
      expect(screen.queryByRole('button', { name: badge })).not.toBeInTheDocument()
      await poll()
      expect(screen.getByRole('button', { name: badge })).toBeVisible()
      expect(mocks.focusSession).not.toHaveBeenCalled()
    })

    it('removes a denied local approval independently of a slow neighbor and recognizes a new request', async () => {
      mocks.chats.review = chat('permission_pending', '')
      mocks.sessions.push(session('slow', 'Another task', '2026-07-19T11:00:00Z'))
      mocks.getChatStatus.mockImplementation(async id => id === 'review' ? waiting : idle)
      const view = await openApprovals()
      const slow = Promise.withResolvers<SessionChatStatusResponse>()
      mocks.getChatStatus.mockImplementation(async id => {
        if (id === 'slow') return slow.promise
        throw new ApiError(403, null)
      })
      await poll()
      expect(screen.queryByRole('button', { name: pendingRow })).not.toBeInTheDocument()
      await act(async () => { slow.resolve(waiting) })
      fireEvent.click(screen.getByRole('button', { name: badge }))
      expect(screen.getByText('Another task')).toBeVisible()
      expect(screen.queryByText('Review action')).not.toBeInTheDocument()
      mocks.getChatStatus.mockResolvedValue(idle)
      await poll()
      expect(screen.queryByRole('list')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: badge })).not.toBeInTheDocument()
      mocks.chats = { review: chat('permission_pending', '') }
      view.rerender(<PetApp />)
      expect(screen.getByRole('button', { name: badge })).toBeVisible()
    })

    it('retires the old local approval when the server resumes the task', async () => {
      mocks.chats.review = chat('permission_pending', '')
      await openApprovals()
      mocks.getChatStatus.mockResolvedValue(running)
      await poll()
      expect(screen.queryByRole('list')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: badge })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'pet.window.expandTasks:1' }))
      expect(screen.getByRole('button', { name: 'Review action, pet.window.status.running' })).toBeVisible()
      expect(mocks.focusSession).not.toHaveBeenCalled()
    })

    it.each([true, false])('rechecks a resolved approval before opening it from the task panel = %s', async tasks => {
      mocks.preferences.showTaskPanel = tasks
      render(<PetApp />)
      if (!tasks) fireEvent.click(await screen.findByRole('button', { name: badge }))
      const row = await screen.findByRole('button', { name: pendingRow })
      mocks.getChatStatus.mockResolvedValue(idle)
      await act(async () => { fireEvent.click(row) })
      expect(mocks.focusSession).not.toHaveBeenCalled()
      expect(mocks.focusMainWindow).not.toHaveBeenCalled()
      expect(screen.queryByRole('list')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: badge })).not.toBeInTheDocument()
    })

    it('replaces a stale local approval with the running task after a click', async () => {
      mocks.chats.review = chat('permission_pending', '')
      mocks.getChatStatus.mockResolvedValue(idle)
      await openApprovals()
      mocks.getChatStatus.mockResolvedValue(running)
      await act(async () => { fireEvent.click(screen.getByText('Review action')) })
      expect(mocks.focusSession).not.toHaveBeenCalled()
      expect(screen.queryByRole('list')).not.toBeInTheDocument()
      await poll()
      expect(screen.queryByRole('button', { name: badge })).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'pet.window.expandTasks:1' }))
      expect(screen.getByRole('button', { name: 'Review action, pet.window.status.running' })).toBeVisible()
    })

    it('keeps the row on 503 and sends one focus request on a verified retry', async () => {
      await openApprovals()
      mocks.getChatStatus.mockRejectedValue(new ApiError(503, null))
      await poll()
      await act(async () => { fireEvent.click(screen.getByText('Review action')) })
      expect(mocks.focusSession).not.toHaveBeenCalled()
      const row = screen.getByRole('button', { name: pendingRow })
      const check = Promise.withResolvers<SessionChatStatusResponse>()
      const focus = Promise.withResolvers<void>()
      mocks.getChatStatus.mockClear().mockReturnValue(check.promise)
      mocks.focusSession.mockReturnValueOnce(focus.promise)
      fireEvent.click(row)
      fireEvent.click(row)
      expect(mocks.getChatStatus).toHaveBeenCalledTimes(1)
      expect(mocks.focusSession).not.toHaveBeenCalled()
      await act(async () => { check.resolve(waiting) })
      await act(async () => { fireEvent.click(row) })
      await act(async () => { focus.resolve() })
      expect(mocks.focusSession.mock.calls).toEqual([['review']])
    })

    it('ignores a stale poll when the click check loses access', async () => {
      await openApprovals()
      const old = Promise.withResolvers<SessionChatStatusResponse>()
      mocks.getChatStatus.mockReturnValueOnce(old.promise)
      await poll()
      mocks.getChatStatus.mockRejectedValueOnce(new ApiError(403, null))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: pendingRow })) })
      await act(async () => { old.resolve(waiting) })
      expect(mocks.focusSession).not.toHaveBeenCalled()
      expect(screen.queryByRole('list')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: badge })).not.toBeInTheDocument()
    })

    it.each([idle, waiting])('respects a newer $activityState poll when the click completes late', async status => {
      await openApprovals()
      const check = Promise.withResolvers<SessionChatStatusResponse>()
      mocks.getChatStatus.mockReturnValueOnce(check.promise).mockResolvedValue(status)
      fireEvent.click(screen.getByRole('button', { name: pendingRow }))
      await poll()
      await act(async () => { check.resolve(status === idle ? waiting : idle) })
      expect(mocks.focusSession).not.toHaveBeenCalled()
      if (status === idle) {
        expect(screen.queryByRole('list')).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: badge })).not.toBeInTheDocument()
      } else {
        expect(screen.getByRole('button', { name: pendingRow })).toBeVisible()
      }
    })

    it.each(['collapse', 'leave and re-enter', 'connection change', 'main window', 'unmount', 'close pet'])(
      'invalidates a pending click on %s',
      async change => {
        const view = await openApprovals()
        const check = Promise.withResolvers<SessionChatStatusResponse>()
        mocks.getChatStatus.mockReturnValueOnce(check.promise)
        fireEvent.click(screen.getByRole('button', { name: pendingRow }))
        if (change === 'connection change') await act(async () => { endConnection() })
        else if (change === 'main window') {
          fireEvent.click(screen.getByRole('button', { name: 'pet.window.interact' }))
          expect(mocks.focusMainWindow).toHaveBeenCalledOnce()
        } else if (change === 'unmount') view.unmount()
        else if (change === 'close pet') {
          await act(async () => { fireEvent.contextMenu(screen.getByRole('button', { name: 'pet.window.interact' })) })
          expect(mocks.hidePet).toHaveBeenCalledOnce()
        } else {
          if (change === 'collapse') {
            fireEvent.click(screen.getByRole('button', { name: 'pet.window.hidePermissions:1' }))
          } else {
            const original = mocks.sessions
            mocks.sessions = []
            view.rerender(<PetApp />)
            mocks.sessions = original
            view.rerender(<PetApp />)
          }
          fireEvent.click(await screen.findByRole('button', { name: badge }))
        }
        await act(async () => { check.resolve(waiting) })
        expect(mocks.focusSession).not.toHaveBeenCalled()
      },
    )

    it('opens the selected running task immediately and cancels an older approval check', async () => {
      mocks.preferences.showTaskPanel = true
      mocks.sessions.push(session('other', 'Review action', '2026-07-19T11:00:00Z'))
      mocks.getChatStatus.mockImplementation(async id => id === 'review' ? waiting : running)
      render(<PetApp />)
      const row = await screen.findByRole('button', { name: pendingRow })
      const check = Promise.withResolvers<SessionChatStatusResponse>()
      mocks.getChatStatus.mockClear().mockReturnValueOnce(check.promise)
      fireEvent.click(row)
      fireEvent.click(screen.getByRole('button', { name: 'Review action, pet.window.status.running' }))
      await act(async () => { check.resolve(waiting) })
      expect(mocks.getChatStatus.mock.calls.map(([id]) => id)).toEqual(['review'])
      expect(mocks.focusSession.mock.calls).toEqual([['other']])
    })

    it('opens only the latest selection across reordered same-title rows', async () => {
      mocks.sessions.push(session('other', 'Review action', '2026-07-19T11:00:00Z'))
      const view = render(<PetApp />)
      fireEvent.click(await screen.findByRole('button', { name: 'pet.window.expandPermissions:2' }))
      const check = Promise.withResolvers<SessionChatStatusResponse>()
      mocks.getChatStatus.mockReturnValueOnce(check.promise)
      fireEvent.click(screen.getAllByRole('button', { name: pendingRow })[0]!)
      mocks.sessions = [session('other', 'Review action', '2026-07-19T13:00:00Z'), mocks.sessions[0]!]
      await act(async () => { view.rerender(<PetApp />) })
      await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: pendingRow })[0]!) })
      await act(async () => { check.resolve(waiting) })
      expect(mocks.focusSession.mock.calls).toEqual([['other']])
    })
  })

  it('updates permission hit regions even when the total number of active tasks stays the same', async () => {
    mocks.preferences.showTaskPanel = false
    const { rerender } = render(<PetApp />)
    await screen.findByRole('button', { name: 'pet.window.expandTasks:1' })
    await waitFor(() => {
      expect(mocks.setInteractiveRegions.mock.calls.at(-1)?.[0]).toHaveLength(2)
    })

    mocks.chats = { ...mocks.chats, 'session-running': chat('permission_pending', '') }
    rerender(<PetApp />)
    const permissionBadge = screen.getByRole('button', { name: 'pet.window.expandPermissions:1' })
    await waitFor(() => {
      expect(mocks.setInteractiveRegions.mock.calls.at(-1)?.[0]).toHaveLength(3)
    })

    mocks.setIgnoreMouseEvents.mockClear()
    fireEvent.mouseLeave(permissionBadge, {
      relatedTarget: screen.getByRole('button', { name: 'pet.window.expandTasks:1' }),
    })
    expect(mocks.setIgnoreMouseEvents).not.toHaveBeenCalledWith(true)
  })

  it('keeps older approvals visible even when nine newer idle conversations fill the task window', async () => {
    mocks.preferences.showTaskPanel = false
    mocks.sessions = Array.from({ length: 10 }, (_, index) => session(
      `session-${index}`,
      index === 0 ? 'Older approval' : `Idle conversation ${index}`,
      `2026-07-19T12:${String(index).padStart(2, '0')}:00Z`,
    ))
    mocks.chats = {}
    mocks.getChatStatus.mockImplementation(async (sessionId: string) => ({
      state: 'idle',
      activityState: sessionId === 'session-0' ? 'waiting' : 'idle',
    }))
    render(<PetApp />)

    fireEvent.click(await screen.findByRole('button', { name: 'pet.window.expandPermissions:1' }))
    expect(screen.getByRole('button', {
      name: 'Older approval, pet.window.status.waiting',
    })).toBeInTheDocument()
    expect(mocks.getChatStatus).toHaveBeenCalledWith('session-0', expect.any(AbortSignal))
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
  })

  it('counts conversations rather than the number of permission requests', async () => {
    mocks.preferences.showTaskPanel = false
    mocks.chats['session-running'] = {
      ...chat('permission_pending', ''),
      pendingPermissions: {
        'permission-write': { requestId: 'permission-write', toolName: 'Write' },
        'permission-command': { requestId: 'permission-command', toolName: 'Bash' },
      },
    }
    render(<PetApp />)

    expect(await screen.findByRole('button', { name: 'pet.window.expandPermissions:1' })).toHaveTextContent('1')
    fireEvent.click(screen.getByRole('button', { name: 'pet.window.expandPermissions:1' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
  })

  it('does not show a permission badge for running or idle sessions', async () => {
    render(<PetApp />)
    await screen.findByRole('button', { name: 'pet.window.interact' })
    await waitFor(() => expect(mocks.getChatStatus).toHaveBeenCalledTimes(2))

    expect(screen.queryByRole('button', { name: /pet\.window\.expandPermissions/ })).not.toBeInTheDocument()
  })

  it('moves the task card below the mascot when the host says there is no room above', async () => {
    // The host clamps the mascot to the display edge through the window's
    // transparent padding, which puts the card behind the macOS menu bar. It
    // answers the region report with the side the card has to move to (#1140).
    mocks.setInteractiveRegions.mockResolvedValue({
      vertical: 'below',
      horizontal: 'left',
    })
    const { container } = render(<PetApp />)
    await screen.findByRole('button', {
      name: 'Build pet window, pet.window.status.running',
    })

    await waitFor(() => {
      expect(container.querySelector('.pet-window-stack'))
        .toHaveAttribute('data-panel-placement', 'below')
      expect(container.querySelector('.pet-window-stack'))
        .toHaveAttribute('data-panel-horizontal', 'left')
    })
    // The re-laid-out boxes have to go back, or the host holds the mascot
    // against the pre-flip layout.
    await waitFor(() => {
      expect(mocks.setInteractiveRegions.mock.calls.length).toBeGreaterThan(1)
    })
  })

  it('follows a placement the host pushes mid-drag, when no call is in flight', async () => {
    // Dragging is driven by a cursor sampler in the host, not by renderer
    // calls, so a flip decided mid-drag arrives as an event.
    let push: ((placement: {
      vertical: 'above' | 'below'
      horizontal: 'center' | 'left' | 'right'
    }) => void) | undefined
    mocks.onPanelPlacementChanged.mockImplementation(async (handler: typeof push) => {
      push = handler
      return () => undefined
    })
    const { container } = render(<PetApp />)
    await screen.findByRole('button', { name: 'pet.window.interact' })
    await waitFor(() => expect(push).toBeDefined())

    expect(container.querySelector('.pet-window-stack'))
      .toHaveAttribute('data-panel-placement', 'above')
    expect(container.querySelector('.pet-window-stack'))
      .toHaveAttribute('data-panel-horizontal', 'center')

    await waitFor(() => {
      push?.({ vertical: 'below', horizontal: 'right' })
      expect(container.querySelector('.pet-window-stack'))
        .toHaveAttribute('data-panel-placement', 'below')
      expect(container.querySelector('.pet-window-stack'))
        .toHaveAttribute('data-panel-horizontal', 'right')
    })
  })

  it('focuses the main desktop window after a short mascot pointer gesture', async () => {
    render(<PetApp />)
    const mascot = await screen.findByRole('button', { name: 'pet.window.interact' })
    mascot.setPointerCapture = vi.fn()
    mascot.hasPointerCapture = vi.fn(() => true)
    mascot.releasePointerCapture = vi.fn()

    firePointer(mascot, 'pointerdown', {
      button: 0,
      isPrimary: true,
      pointerId: 7,
      screenX: 100,
      screenY: 100,
    })
    firePointer(mascot, 'pointermove', {
      buttons: 1,
      isPrimary: true,
      pointerId: 7,
      screenX: 103,
      screenY: 102,
    })
    firePointer(mascot, 'pointerup', {
      button: 0,
      isPrimary: true,
      pointerId: 7,
      screenX: 103,
      screenY: 102,
    })
    fireEvent.click(mascot)

    expect(mocks.dragWindow).not.toHaveBeenCalled()
    expect(mocks.focusMainWindow).toHaveBeenCalledTimes(1)
    expect(mocks.updatePetPreferences).not.toHaveBeenCalledWith({ collapsed: true })
    expect(mascot.querySelector('[data-pet-state="waving"]')).toBeInTheDocument()
    expect(mascot.setPointerCapture).toHaveBeenCalledWith(7)
    expect(mascot.releasePointerCapture).toHaveBeenCalledWith(7)
  })

  it('drags from the whole mascot with pointer capture without triggering its click', async () => {
    render(<PetApp />)
    const mascot = await screen.findByRole('button', { name: 'pet.window.interact' })
    mascot.setPointerCapture = vi.fn()
    mascot.hasPointerCapture = vi.fn(() => true)
    mascot.releasePointerCapture = vi.fn()

    firePointer(mascot, 'pointerdown', {
      button: 0,
      isPrimary: true,
      pointerId: 9,
      clientX: 60,
      clientY: 60,
      screenX: 500,
      screenY: 400,
    })
    firePointer(mascot, 'pointermove', {
      buttons: 1,
      isPrimary: true,
      pointerId: 9,
      clientX: 75,
      clientY: 80,
      screenX: 515,
      screenY: 420,
    })
    fireEvent.mouseLeave(mascot, { relatedTarget: null })

    expect(mocks.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)
    expect(mascot).toHaveAttribute('data-dragging', 'true')
    expect(mascot).toHaveAttribute('data-drag-direction', 'right')
    expect(mascot.querySelector('[data-pet-state="running-right"]')).toBeInTheDocument()
    firePointer(mascot, 'pointerup', {
      button: 0,
      isPrimary: true,
      pointerId: 9,
      clientX: 75,
      clientY: 80,
      screenX: 530,
      screenY: 440,
    })
    fireEvent.click(mascot)

    await waitFor(() => expect(mocks.dragWindow.mock.calls).toEqual([
      [{ phase: 'start', x: 500, y: 400 }],
      [{ phase: 'end', x: 530, y: 440 }],
    ]))
    expect(mascot).toHaveAttribute('data-dragging', 'false')
    expect(mocks.focusMainWindow).not.toHaveBeenCalled()
    expect(mocks.updatePetPreferences).not.toHaveBeenCalledWith({ collapsed: true })
    expect(mascot.setPointerCapture).toHaveBeenCalledWith(9)
    expect(mascot.releasePointerCapture).toHaveBeenCalledWith(9)
  })

  it('closes the whole pet only from its right-click menu without stopping the task', async () => {
    render(<PetApp />)
    await screen.findByRole('button', { name: 'Build pet window, pet.window.status.running' })

    fireEvent.contextMenu(screen.getByRole('button', { name: 'pet.window.interact' }))

    await waitFor(() => expect(mocks.showContextMenu).toHaveBeenCalledWith('pet.window.close'))
    await waitFor(() => expect(mocks.updatePetPreferences).toHaveBeenCalledWith({ enabled: false }))
    expect(mocks.hidePet).toHaveBeenCalledTimes(1)
  })

  it('keeps the pet visible when the native right-click menu is dismissed', async () => {
    mocks.showContextMenu.mockResolvedValueOnce(false)
    render(<PetApp />)
    await screen.findByRole('button', { name: 'Build pet window, pet.window.status.running' })

    fireEvent.contextMenu(screen.getByRole('button', { name: 'pet.window.interact' }))

    await waitFor(() => expect(mocks.showContextMenu).toHaveBeenCalledTimes(1))
    expect(mocks.updatePetPreferences).not.toHaveBeenCalledWith({ enabled: false })
    expect(mocks.hidePet).not.toHaveBeenCalled()
  })

  it('keeps the pet visible and reports a native menu failure', async () => {
    mocks.showContextMenu.mockRejectedValueOnce(new Error('menu unavailable'))
    render(<PetApp />)
    await screen.findByRole('button', { name: 'Build pet window, pet.window.status.running' })

    fireEvent.contextMenu(screen.getByRole('button', { name: 'pet.window.interact' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('pet.window.closeError')
    expect(mocks.updatePetPreferences).not.toHaveBeenCalledWith({ enabled: false })
    expect(mocks.hidePet).not.toHaveBeenCalled()
  })

  it('restores the enabled preference when the native pet window cannot hide', async () => {
    mocks.hidePet.mockRejectedValueOnce(new Error('window unavailable'))
    render(<PetApp />)
    await screen.findByRole('button', { name: 'Build pet window, pet.window.status.running' })

    fireEvent.contextMenu(screen.getByRole('button', { name: 'pet.window.interact' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('pet.window.closeError')
    expect(mocks.updatePetPreferences).toHaveBeenNthCalledWith(1, { enabled: false })
    expect(mocks.updatePetPreferences).toHaveBeenNthCalledWith(2, { enabled: true })
  })

  it('keeps the pet visible when disabling it cannot be persisted', async () => {
    mocks.updatePetPreferences.mockRejectedValueOnce(new Error('disk full'))
    render(<PetApp />)
    await screen.findByRole('button', { name: 'Build pet window, pet.window.status.running' })

    fireEvent.contextMenu(screen.getByRole('button', { name: 'pet.window.interact' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('pet.window.saveError')
    expect(mocks.hidePet).not.toHaveBeenCalled()

    fireEvent.contextMenu(screen.getByRole('button', { name: 'pet.window.interact' }))
    await waitFor(() => expect(mocks.hidePet).toHaveBeenCalledTimes(1))
  })

  it('reveals a close failure even when the task panel was collapsed', async () => {
    mocks.preferences.collapsed = true
    mocks.updatePetPreferences.mockRejectedValueOnce(new Error('disk full'))
    render(<PetApp />)
    const mascot = await screen.findByRole('button', { name: 'pet.window.interact' })

    fireEvent.contextMenu(mascot)

    expect(await screen.findByRole('alert')).toHaveTextContent('pet.window.saveError')
    expect(mocks.hidePet).not.toHaveBeenCalled()
    expect(screen.getByRole('button', {
      name: 'pet.window.hideTasks:1',
    })).toBeInTheDocument()
  })
})
