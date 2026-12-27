import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getComposerElement, getComposerText, setComposerText, stubRangeGeometry } from '@/components/chat/composerTestUtils'
import { useProviderStore } from '@/stores/providerStore'
import { useChatStore } from '@/stores/chatStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import { MobileShell } from './MobileShell'

const workspace = vi.hoisted(() => ({
  name: 'My phone',
  projectRoot: '/private/project' as string | undefined,
  navigate: vi.fn(),
  setBackEnabled: vi.fn(),
  openFiles: vi.fn(),
  request: vi.fn(async (_method: string, path: string) => {
    const route = path.split('?')[0]
    switch (route) {
      case '/api/skills/commands': return Response.json({ skills: [] })
      case '/api/skills/mentions': return Response.json({ plugins: [], skills: [] })
      case '/api/agents': return Response.json({ activeAgents: [], allAgents: [] })
      case '/api/providers': return Response.json({ providers: [], activeId: null })
      case '/api/sessions/recent-projects': return Response.json({ projects: [] })
      case '/api/sessions/repository-context': return Response.json({ state: 'not_git_repo' })
      default: return Response.json({}, { status: 404 })
    }
  }),
}))

vi.mock('@/lib/phoneWorkspace', () => ({ getPhoneWorkspace: () => workspace }))
vi.mock('@/hooks/useMobileViewport', () => ({ useMobileViewport: () => true }))
vi.mock('./mobileShellLayout', () => ({ useMobileShellLayout: () => 'phone' }))
vi.mock('@/pages/ActiveSession', () => ({ ActiveSession: () => <div>Active session</div> }))
vi.mock('@/pages/settings/H5GeneralSettings', () => ({ H5GeneralSettings: () => null }))
vi.mock('@/pages/settings/ProviderSettings', () => ({ ProviderSettings: () => <div>Provider details</div> }))
vi.mock('@/components/layout/UpdateChecker', () => ({ UpdateChecker: () => null }))
vi.mock('@/components/layout/Toast', () => ({ ToastContainer: () => null }))
vi.mock('./useLiveSessionActivity', () => ({ useLiveSessionActivity: () => new Map() }))

beforeEach(() => {
  vi.clearAllMocks()
  const restoreGeometry = stubRangeGeometry()
  workspace.name = 'My phone'
  workspace.projectRoot = '/private/project'
  window.history.replaceState(null, '', '/')
  useSettingsStore.setState({ locale: 'en' })
  useProviderStore.setState({ providers: [], hasLoadedProviders: true })
  useTabStore.setState({ tabs: [], activeTabId: null })
  useChatStore.setState({ sessions: {}, connectToSession: vi.fn() })
  useSessionStore.setState({
    sessions: [{
      id: 'recent', title: 'A previous task', workDir: '/work/project', projectPath: '/work/project', workDirExists: true,
      createdAt: '2026-05-01T00:00:00.000Z', modifiedAt: '2026-05-01T00:00:00.000Z', messageCount: 2,
    }],
    fetchSessions: vi.fn(async () => undefined),
  })
  return restoreGeometry
})

afterEach(() => {
  cleanup()
  useUIStore.setState(useUIStore.getInitialState(), true)
  useProviderStore.setState(useProviderStore.getInitialState(), true)
  useTabStore.setState(useTabStore.getInitialState(), true)
  useChatStore.setState(useChatStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

it.each(['phone', 'tablet'] as const)('opens the embedded %s on the retained composer with device and native navigation', (layout) => {
  render(<MobileShell layout={layout} preferencesRequest={null} />)
  expect(screen.getByTestId('new-session-draft-panel')).toBeVisible()
  expect(screen.queryByTestId('mobile-session-list')).not.toBeInTheDocument()
  expect(workspace.setBackEnabled).toHaveBeenLastCalledWith(false)
  fireEvent.click(screen.getByRole('button', { name: /My phone.*Switch device/ }))
  expect(workspace.navigate).toHaveBeenLastCalledWith('hosts')
  fireEvent.click(screen.getByRole('button', { name: /Phone tools/ }))
  expect(workspace.navigate).toHaveBeenLastCalledWith('dashboard')
  expect(screen.queryByRole('button', { name: 'Return to this phone' })).not.toBeInTheDocument()
})

it('allows switching the remote device or returning directly to this phone', () => {
  workspace.name = 'Remote laptop'
  workspace.projectRoot = undefined
  render(<MobileShell layout="phone" preferencesRequest={null} />)
  fireEvent.click(screen.getByRole('button', { name: /Remote laptop.*Switch device/ }))
  expect(workspace.navigate).toHaveBeenLastCalledWith('hosts')
  fireEvent.click(screen.getByRole('button', { name: 'Return to this phone' }))
  expect(workspace.navigate).toHaveBeenLastCalledWith('phone')
})

it.each([true, false])('dismisses the project picker with Android back and keeps the draft (local=%s)', async (local) => {
  if (!local) workspace.projectRoot = undefined
  render(<MobileShell layout="phone" preferencesRequest={null} />)
  setComposerText('Still editing')
  fireEvent.click(screen.getByRole('button', { name: local ? 'Default project' : /^Location:/ }))
  expect(screen.getByRole('dialog')).toBeVisible()
  expect(workspace.setBackEnabled).toHaveBeenLastCalledWith(true)
  act(() => window.history.back())
  // The portal closes before the picker's effect releases the native back handler.
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(workspace.setBackEnabled).toHaveBeenLastCalledWith(false)
  })
  expect(getComposerText()).toBe('Still editing')
})

it('backs from a session through history to the same draft and reports each level to Android', async () => {
  render(<MobileShell layout="phone" preferencesRequest={null} />)
  const draft = getComposerElement()
  setComposerText('Unsent')
  fireEvent.click(screen.getByRole('button', { name: 'Sessions' }))
  expect(draft).not.toBeVisible()
  expect(workspace.setBackEnabled).toHaveBeenLastCalledWith(true)
  fireEvent.click(await screen.findByText('A previous task'))
  expect(screen.getByText('Active session')).toBeVisible()
  expect(useChatStore.getState().connectToSession).toHaveBeenCalledWith('recent')
  fireEvent.click(screen.getByRole('button', { name: 'Files' }))
  expect(workspace.openFiles).toHaveBeenCalledExactlyOnceWith('recent')
  act(() => window.history.back())
  await waitFor(() => expect(screen.getByText('A previous task')).toBeVisible())
  await waitFor(() => expect(window.history.state).toEqual({ agentMatesMobileGuard: true }))
  expect(workspace.setBackEnabled).toHaveBeenLastCalledWith(true)
  fireEvent.click(screen.getByTestId('mobile-back'))
  await waitFor(() => {
    expect(draft).toBeVisible()
    expect(workspace.setBackEnabled).toHaveBeenLastCalledWith(false)
  })
  expect(getComposerText()).toBe('Unsent')
  expect(window.history.state).toBeNull()
})

it('opens provider details one step below settings and returns to the retained composer', async () => {
  const view = render(<MobileShell layout="phone" preferencesRequest={null} />)
  const draft = getComposerElement()
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
  expect(draft).not.toBeVisible()
  fireEvent.click(screen.getByTestId('h5-settings-providers'))
  expect(screen.getByText('Provider details')).toBeVisible()
  act(() => window.history.back())
  expect(await screen.findByTestId('h5-settings-providers')).toBeVisible()
  await waitFor(() => expect(window.history.state).toEqual({ agentMatesMobileGuard: true }))
  fireEvent.click(screen.getByTestId('mobile-back'))
  await waitFor(() => {
    expect(draft).toBeVisible()
    expect(workspace.setBackEnabled).toHaveBeenLastCalledWith(false)
  })
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
  expect(workspace.setBackEnabled).toHaveBeenLastCalledWith(true)
  view.unmount()
  expect(workspace.setBackEnabled).toHaveBeenLastCalledWith(false)
})

it.each([
  ['/private/project/Notes', 'Notes'],
  ['/private/project/nested/name', 'Default project'],
  ['/private/project-copy/Notes', 'Default project'],
])('constrains the project suggested by history to the phone root (%s)', async (workDir, expected) => {
  useSessionStore.setState(({ sessions }) => ({ sessions: [{ ...sessions[0]!, workDir }] }))
  render(<MobileShell layout="phone" preferencesRequest={null} />)
  const draft = getComposerElement()
  fireEvent.click(screen.getByRole('button', { name: 'Sessions' }))
  fireEvent.click(screen.getByTestId('mobile-new-task'))
  await waitFor(() => expect(draft).toBeVisible())
  expect(screen.getByRole('button', { name: expected })).toBeVisible()
  expect(workspace.request.mock.calls.some(([, path]) => path.includes('repository-context'))).toBe(false)
})

it('uses the suggested project only for an empty draft when starting a task from history', async () => {
  workspace.projectRoot = undefined
  render(<MobileShell layout="phone" preferencesRequest={null} />)
  const draft = getComposerElement()
  const revision = useUIStore.getState().newSessionDraft!.revision
  fireEvent.click(screen.getByRole('button', { name: 'Sessions' }))
  fireEvent.click(screen.getByTestId('mobile-new-task'))
  await waitFor(() => expect(draft).toBeVisible())
  expect(useUIStore.getState().newSessionDraft).toMatchObject({ revision, workDir: '/work/project' })
  act(() => useUIStore.getState().startNewSessionDraft('/work/other'))
  setComposerText('Keep this project')
  fireEvent.click(screen.getByRole('button', { name: 'Sessions' }))
  fireEvent.click(screen.getByTestId('mobile-new-task'))
  await waitFor(() => expect(draft).toBeVisible())
  expect(useUIStore.getState().newSessionDraft).toMatchObject({ revision, workDir: '/work/other' })
})
