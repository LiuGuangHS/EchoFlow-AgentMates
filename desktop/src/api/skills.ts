import { api } from './client'
import type { SkillMeta, SkillDetail } from '../types/skill'
import type { SlashCommandOption } from '../types/slashCommand'

export const skillsApi = {
  commands: (cwd?: string, lean = false) => {
    const query = new URLSearchParams()
    if (cwd) query.set('cwd', cwd)
    if (lean) query.set('agentProfile', 'lean')
    return api.get<{ commands: SlashCommandOption[] }>(`/api/skills/commands?${query}`)
  },

  list: (cwd?: string, signal?: AbortSignal) => {
    const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''
    return api.get<{ skills: SkillMeta[] }>(`/api/skills${query}`, { timeout: 120_000, signal })
  },

  detail: (source: string, name: string, cwd?: string, signal?: AbortSignal) => {
    const query = new URLSearchParams({
      source,
      name,
    })
    if (cwd) query.set('cwd', cwd)

    return api.get<{ detail: SkillDetail }>(
      `/api/skills/detail?${query.toString()}`,
      { timeout: 120_000, signal },
    )
  },
}
