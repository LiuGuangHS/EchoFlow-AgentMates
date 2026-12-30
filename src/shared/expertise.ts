/** Identifiers cross the desktop, server and bundled CLI. Only the CLI supplies instructions. */
export const EXPERTISE_IDS = ['research', 'coding', 'data-analysis', 'writing'] as const
export type ExpertiseId = (typeof EXPERTISE_IDS)[number]
export type ExpertiseSelection = { version: 1; ids: ExpertiseId[] }

export const PAPER_REPRODUCTION_IDS: readonly ExpertiseId[] = ['research', 'coding', 'data-analysis']
export const MAX_EXPERTISE_PRESET_NAME_LENGTH = 48

export function includesPaperReproduction(ids: readonly ExpertiseId[]): boolean {
  return PAPER_REPRODUCTION_IDS.every(id => ids.includes(id))
}

export type ExpertisePreset = { name: string; ids: ExpertiseId[] }
export type ExpertisePreferences = {
  presets: ExpertisePreset[]
  projects: Record<string, ExpertiseId[]>
  defaults: ExpertiseId[]
  revision: number
}
export type ExpertiseUpdate =
  | { type: 'savePreset'; preset: ExpertisePreset }
  | { type: 'deletePreset'; name: string }
  | { type: 'project'; projectKey: string; ids: ExpertiseId[] | null }
  | { type: 'defaults'; ids: ExpertiseId[] }

/** An empty list explicitly selects general assistance, even in a project with defaults. */
export function parseExpertiseIds(input: unknown): ExpertiseId[] | undefined {
  if (!Array.isArray(input) || input.length > EXPERTISE_IDS.length) return
  const ids: ExpertiseId[] = []
  for (let index = 0; index < input.length; index++) {
    // Wire data has own values at every index. Ignore prototype entries and getters.
    const id = Object.getOwnPropertyDescriptor(input, index)?.value
    if (!EXPERTISE_IDS.includes(id) || ids.includes(id)) return
    ids.push(id)
  }
  return ids
}

/** Snapshot only wire fields so a later draft edit cannot affect an enqueued turn. */
export function parseExpertiseSelection(input: unknown): ExpertiseSelection | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  if (Object.getOwnPropertyDescriptor(input, 'version')?.value !== 1) return
  const ids = parseExpertiseIds(Object.getOwnPropertyDescriptor(input, 'ids')?.value)
  return ids && { version: 1, ids }
}
