import { create } from 'zustand'
import type { ExpertisePreferences, ExpertiseSelection, ExpertiseUpdate } from '../../../src/shared/expertise'
import { normalizePathKey } from '../../../src/shared/projectPath'
import { desktopUiPreferencesApi, type DesktopUiPreferencesResponse } from '../api/desktopUiPreferences'

type State = {
  scope: number
  status: 'disabled' | 'loading' | 'ready' | 'failed'
  preferences?: ExpertisePreferences
}

export const useExpertiseStore = create<State>(() => ({ scope: 0, status: 'disabled' }))

// The preferences request is shared with the sidebar. Scope changes on reconnect,
// so a response from the old desktop server cannot affect a newly opened chat.
export async function connectExpertise(request?: Promise<DesktopUiPreferencesResponse>) {
  const scope = useExpertiseStore.getState().scope + 1
  useExpertiseStore.setState({ scope, status: request ? 'loading' : 'disabled', preferences: undefined })
  if (!request) return
  try {
    const { preferences } = await request
    if (useExpertiseStore.getState().scope !== scope) return
    useExpertiseStore.setState({
      status: preferences.expertise ? 'ready' : 'disabled',
      preferences: preferences.expertise,
    })
  } catch {
    if (useExpertiseStore.getState().scope === scope) useExpertiseStore.setState({ status: 'failed' })
  }
}

export async function updateExpertisePreferences(change: ExpertiseUpdate) {
  const { preferences, scope } = useExpertiseStore.getState()
  if (!preferences) throw new Error('Expertise preferences unavailable')
  try {
    const { expertise } = await desktopUiPreferencesApi.updateExpertise(change, preferences.revision)
    const state = useExpertiseStore.getState()
    if (scope === state.scope && expertise.revision >= (state.preferences?.revision ?? 0)) {
      useExpertiseStore.setState({ preferences: expertise })
    }
  } catch (error) {
    if (scope === useExpertiseStore.getState().scope && error && typeof error === 'object' && 'status' in error && error.status === 409) {
      const current = (await desktopUiPreferencesApi.getPreferences()).preferences.expertise
      const state = useExpertiseStore.getState()
      if (scope === state.scope && current && current.revision >= (state.preferences?.revision ?? 0)) {
        useExpertiseStore.setState({ preferences: current })
      }
    }
    throw error
  }
}

export function newSessionExpertise(
  preferences: ExpertisePreferences | undefined,
  workDir?: string,
): ExpertiseSelection | undefined {
  if (!preferences) return
  const key = workDir && normalizePathKey(workDir)
  const project = key && Object.prototype.hasOwnProperty.call(preferences.projects, key) ? preferences.projects[key] : undefined
  const ids = project ?? preferences.defaults
  // Carry an explicit General override until the create request is built.
  // Its launch directory may be a subdirectory of the resolved project.
  return { version: 1, ids: [...ids] }
}
