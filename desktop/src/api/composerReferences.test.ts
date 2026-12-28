import { expect, it, vi } from 'vitest'
import { api } from '@/api/client'
import { composerReferencesApi, mentionProviderId } from './composerReferences'
import { skillsApi } from './skills'
vi.mock('@/api/client', () => ({ api: { get: vi.fn() } }))
it('requests available capabilities for the exact workspace without credentials or catalog installation', () => {
  composerReferencesApi.list('/repo/中文 folder')
  expect(api.get).toHaveBeenCalledWith('/api/skills/mentions?cwd=%2Frepo%2F%E4%B8%AD%E6%96%87%20folder')
})

it('names the provider the session runs with so provider-backed skills match it', () => {
  composerReferencesApi.list('/repo', 'grok-official')
  expect(api.get).toHaveBeenLastCalledWith('/api/skills/mentions?cwd=%2Frepo&providerId=grok-official')
  expect(mentionProviderId({ providerId: 'grok-official', modelId: 'grok-4.7' })).toBe('grok-official')
  // A null provider is the Claude subscription, which offers no image provider.
  expect(mentionProviderId({ providerId: null, modelId: 'opus' })).toBe('claude-official')
  // No selection inherits the active provider; the server resolves it.
  expect(mentionProviderId(undefined)).toBeUndefined()
  composerReferencesApi.list(undefined, undefined)
  expect(api.get).toHaveBeenLastCalledWith('/api/skills/mentions')
})

it('requests only local Antigravity skills for the bound workspace', () => {
  composerReferencesApi.list('/repo', undefined, undefined, 'antigravity')
  expect(api.get).toHaveBeenLastCalledWith('/api/skills/mentions?cwd=%2Frepo&engine=antigravity')
})

it('requests the lean-compatible catalog without changing the default request', () => {
  composerReferencesApi.list('/repo', 'deepseek', 'lean')
  expect(api.get).toHaveBeenLastCalledWith('/api/skills/mentions?cwd=%2Frepo&providerId=deepseek&agentProfile=lean')
})

it.each([
  { cwd: undefined, lean: false, query: '' },
  { cwd: '', lean: undefined, query: '' },
  { cwd: '/app/project/Notes', lean: false, query: 'cwd=%2Fapp%2Fproject%2FNotes' },
  { cwd: undefined, lean: true, query: 'agentProfile=lean' },
  { cwd: '/repo/中文 +&#', lean: true, query: 'cwd=%2Frepo%2F%E4%B8%AD%E6%96%87+%2B%26%23&agentProfile=lean' },
])('requests draft slash commands for cwd=$cwd and lean=$lean', async ({ cwd, lean, query }) => {
  const commands = [{ name: 'doctor-notes', description: 'Check notes', kind: 'command', source: 'project' }]
  vi.mocked(api.get).mockClear().mockResolvedValueOnce({ commands })

  await expect(skillsApi.commands(cwd, lean)).resolves.toEqual({ commands })
  expect(api.get).toHaveBeenCalledExactlyOnceWith(`/api/skills/commands?${query}`)
})
