import { afterEach, expect, it, vi } from 'vitest'
import { desktopUiPreferencesApi, type DesktopUiPreferencesResponse } from '../api/desktopUiPreferences'
import {
  connectExpertise,
  newSessionExpertise,
  updateExpertisePreferences,
  useExpertiseStore,
} from './expertiseStore'

const defaults = { revision: 2, defaults: ['coding' as const], projects: { '/plain': [] }, presets: [] }
const response = (revision?: number): DesktopUiPreferencesResponse => ({
  exists: true,
  preferences: {
    schemaVersion: 7,
    sidebar: {
      projectOrder: [], pinnedProjects: [], hiddenProjects: [],
      projectOrganization: 'project', projectSortBy: 'updatedAt',
    },
    profile: { displayName: '', subtitle: '', avatarFile: null, avatarUpdatedAt: null },
    pet: {
      enabled: false, selectedPetId: '', size: 1, showTaskPanel: false,
      collapsed: false, motionEnabled: false, lastSessionId: null,
    },
    projectDisplayNames: {},
    ...(revision !== undefined && { expertise: { ...defaults, revision } }),
  },
})
const state = useExpertiseStore.getState

afterEach(() => {
  vi.restoreAllMocks()
  useExpertiseStore.setState(useExpertiseStore.getInitialState(), true)
})

it('discards old desktop responses on reconnect, including an in-flight update', async () => {
  let reply!: () => void
  const old = connectExpertise(new Promise(resolve => { reply = () => resolve(response(42)) }))
  expect(state().status).toBe('loading')
  await connectExpertise(Promise.resolve(response(2)))
  reply()
  await old
  expect(state().preferences).toEqual(defaults)
  vi.spyOn(desktopUiPreferencesApi, 'updateExpertise').mockImplementationOnce(() =>
    new Promise(resolve => { reply = () => resolve({ ok: true, expertise: { ...defaults, revision: 3 } }) }))
  const update = updateExpertisePreferences({ type: 'defaults', ids: [] })
  await connectExpertise()
  reply()
  await update
  expect(state().status).toBe('disabled')
  expect(state().preferences).toBeUndefined()
})

it('refreshes stale revisions and never replays a conflicting update', async () => {
  await connectExpertise(Promise.resolve(response(2)))
  const update = vi.spyOn(desktopUiPreferencesApi, 'updateExpertise').mockRejectedValueOnce({ status: 409 })
  const reload = vi.spyOn(desktopUiPreferencesApi, 'getPreferences').mockResolvedValueOnce(response(3))
  const change = { type: 'project' as const, projectKey: '/plain', ids: null }
  await expect(updateExpertisePreferences(change)).rejects.toMatchObject({ status: 409 })
  expect(update).toHaveBeenCalledExactlyOnceWith(change, 2)
  expect(reload).toHaveBeenCalledOnce()
  expect(state().preferences?.revision).toBe(3)
  update.mockResolvedValueOnce({ ok: true, expertise: { ...defaults, projects: {}, revision: 4 } })
  await updateExpertisePreferences(change)
  expect(update).toHaveBeenLastCalledWith(change, 3)
  expect(newSessionExpertise(state().preferences, '/plain')).toEqual({ version: 1, ids: ['coding'] })
})

it('handles failed loads, older desktops and explicit general project overrides', async () => {
  await connectExpertise(Promise.reject(new Error('disconnected')))
  expect(state().status).toBe('failed')
  await connectExpertise(Promise.resolve(response()))
  expect(state().status).toBe('disabled')
  expect(newSessionExpertise(defaults, '/plain/')).toEqual({ version: 1, ids: [] })
  expect(newSessionExpertise(defaults, '/PLAIN')).toEqual({ version: 1, ids: ['coding'] })
  expect(newSessionExpertise(defaults, 'constructor')).toEqual({ version: 1, ids: ['coding'] })
})
