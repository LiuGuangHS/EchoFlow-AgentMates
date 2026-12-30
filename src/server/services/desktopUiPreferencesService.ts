import * as fs from 'node:fs/promises'
import { getEchoFlowInternalDir } from '../../utils/echoFlowConfigRoot.js'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { decodeJsonText, parseStoredJson } from '../../utils/jsonRead.js'
import { PRODUCT_IDENTITY, PRODUCT_NAME, PRODUCT_REPO_URL } from '../../utils/productIdentity.generated.js'
import { ApiError } from '../middleware/errorHandler.js'
import {
  normalizeJsonObject,
  publishJsonFile,
  readOptionalBytes,
  readRecoverableJsonFile,
  withJsonFileLease,
} from './recoverableJsonFile.js'
import { ensurePersistentStorageUpgraded } from './persistentStorageMigrations.js'
import { normalizeVoicePreferences } from './voice/preferences.js'
import { normalizeProjectAdditionalDirectories, resolveProjectDirectories, validateProjectAdditionalDirectories, type ProjectAdditionalDirectories, type ProjectDirectories } from './projectDirectories.js'
import { DEFAULT_VOICE_PREFERENCES, type VoicePreferences } from './voice/types.js'
import { LEGACY_UPSTREAM } from '../../shared/brandCompatibility.js'
import {
  MAX_EXPERTISE_PRESET_NAME_LENGTH,
  parseExpertiseIds,
  type ExpertisePreferences,
  type ExpertisePreset,
  type ExpertiseUpdate,
} from '../../shared/expertise.js'

const CURRENT_DESKTOP_UI_PREFERENCES_SCHEMA_VERSION = 7
const MAX_PROJECT_PREFERENCE_ENTRIES = 2_000
const MAX_PROJECT_DISPLAY_NAME_ENTRIES = 2_000
const MAX_PROJECT_KEY_LENGTH = 4_096
const MAX_PROJECT_DISPLAY_NAME_LENGTH = 80
const MAX_PROFILE_DISPLAY_NAME_LENGTH = 80
const MAX_PROFILE_SUBTITLE_LENGTH = 160
const MAX_PROFILE_AVATAR_BYTES = 2_000_000
const MAX_PET_ID_LENGTH = 80
const MIN_PET_SIZE = 96
const MAX_PET_SIZE = 192
const DEFAULT_PET_SIZE = 144
const MAX_PET_SESSION_ID_LENGTH = 200
const DEFAULT_PROFILE_SUBTITLE = PRODUCT_REPO_URL.replace(/^https?:\/\//, '')
const DEFAULT_PET_ID = 'dada-code'

const AVATAR_CONTENT_TYPES = {
  'image/png': { extension: 'png', mediaType: 'image/png' },
  'image/jpeg': { extension: 'jpg', mediaType: 'image/jpeg' },
  'image/webp': { extension: 'webp', mediaType: 'image/webp' },
} as const

export type SidebarProjectPreferences = {
  projectOrder: string[]
  pinnedProjects: string[]
  pinnedSessions?: string[]
  hiddenProjects: string[]
  projectOrganization: 'project' | 'recentProject' | 'time'
  projectSortBy: 'createdAt' | 'updatedAt'
}

export type DesktopProfilePreferences = {
  displayName: string
  subtitle: string
  avatarFile: string | null
  avatarUpdatedAt: string | null
}

/** Read-only identity shared with connected phones; no local paths or unrelated preferences. */
export type DesktopProfileSummary = {
  displayName: string
  subtitle: string
  avatarDataUrl: string | null
}

export type DesktopPetPreferences = {
  enabled: boolean
  selectedPetId: string
  size: number
  showTaskPanel: boolean
  collapsed: boolean
  motionEnabled: boolean
  lastSessionId: string | null
}

export type DesktopVoiceInputPreferences = VoicePreferences

export type ProjectDisplayNames = Record<string, string>

export type DesktopUiPreferences = {
  schemaVersion: number
  sidebar: SidebarProjectPreferences
  profile: DesktopProfilePreferences
  pet: DesktopPetPreferences
  voiceInput: DesktopVoiceInputPreferences
  expertise?: ExpertisePreferences
  projectDisplayNames: ProjectDisplayNames
  projectAdditionalDirectories: ProjectAdditionalDirectories
  [key: string]: unknown
}

export type DesktopUiPreferencesReadResult = {
  preferences: DesktopUiPreferences
  exists: boolean
}

type WritableDesktopUiPreferences = DesktopUiPreferences & { expertise: ExpertisePreferences }

const DEFAULT_SIDEBAR_PROJECT_PREFERENCES: SidebarProjectPreferences = {
  projectOrder: [],
  pinnedProjects: [],
  hiddenProjects: [],
  projectOrganization: 'recentProject',
  projectSortBy: 'updatedAt',
}

const DEFAULT_PROFILE_PREFERENCES: DesktopProfilePreferences = {
  displayName: PRODUCT_NAME,
  subtitle: DEFAULT_PROFILE_SUBTITLE,
  avatarFile: null,
  avatarUpdatedAt: null,
}

const LEGACY_PROFILE_DEFAULTS = [
  LEGACY_UPSTREAM.legacyDesktopDefaults,
  {
    displayName: PRODUCT_IDENTITY.legacyDesktopNames[0],
    subtitle: PRODUCT_IDENTITY.legacyRepoUrls[0].replace(/^https?:\/\//, ''),
  },
]

const DEFAULT_PET_PREFERENCES: DesktopPetPreferences = {
  enabled: false,
  selectedPetId: DEFAULT_PET_ID,
  size: DEFAULT_PET_SIZE,
  showTaskPanel: false,
  collapsed: false,
  motionEnabled: true,
  lastSessionId: null,
}

function createProjectDisplayNames(): ProjectDisplayNames {
  return Object.fromEntries([]) as ProjectDisplayNames
}

function emptyExpertise(): ExpertisePreferences {
  return { presets: [], projects: {}, defaults: [], revision: 0 }
}

function defaultPreferences(): DesktopUiPreferences {
  return {
    schemaVersion: CURRENT_DESKTOP_UI_PREFERENCES_SCHEMA_VERSION,
    sidebar: { ...DEFAULT_SIDEBAR_PROJECT_PREFERENCES },
    profile: { ...DEFAULT_PROFILE_PREFERENCES },
    pet: { ...DEFAULT_PET_PREFERENCES },
    voiceInput: { ...DEFAULT_VOICE_PREFERENCES },
    expertise: emptyExpertise(),
    projectDisplayNames: createProjectDisplayNames(),
    projectAdditionalDirectories: {},
  }
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const normalized: string[] = []

  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue
    seen.add(item)
    normalized.push(item)
    if (normalized.length >= MAX_PROJECT_PREFERENCE_ENTRIES) break
  }

  return normalized
}

function isSessionPinId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9_-][a-z0-9_.:-]{0,199}$/i.test(value)
}

function isValidProjectKey(value: unknown): value is string {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.trim().length > 0 &&
    value.length <= MAX_PROJECT_KEY_LENGTH
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function expertisePresetName(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const name = value.trim()
  if (name && [...name].length <= MAX_EXPERTISE_PRESET_NAME_LENGTH) return name
}

function parseExpertisePreset(value: unknown): ExpertisePreset | undefined {
  const preset = normalizeJsonObject(value)
  const name = expertisePresetName(preset?.name)
  const ids = parseExpertiseIds(preset?.ids)
  if (name && ids?.length) return { name, ids }
}

function parseExpertiseUpdate(value: unknown): ExpertiseUpdate {
  const change = normalizeJsonObject(value)
  switch (change?.type) {
    case 'savePreset': {
      const preset = parseExpertisePreset(change.preset)
      if (preset) return { type: 'savePreset', preset }
      break
    }
    case 'deletePreset': {
      const name = expertisePresetName(change.name)
      if (name) return { type: 'deletePreset', name }
      break
    }
    case 'project': {
      const ids = change.ids === null ? null : parseExpertiseIds(change.ids)
      if (isValidProjectKey(change.projectKey) && ids !== undefined) {
        return { type: 'project', projectKey: change.projectKey, ids }
      }
      break
    }
    case 'defaults': {
      const ids = parseExpertiseIds(change.ids)
      if (ids) return { type: 'defaults', ids }
      break
    }
  }
  throw ApiError.badRequest('Invalid expertise update')
}

function isExpertiseVersion(path: readonly (string | number)[]): boolean {
  return path.length === 2 && path[0] === 'expertise' && (path[1] === 'schemaVersion' || path[1] === 'revision')
}

function isStoredExpertise(value: unknown): value is ExpertisePreferences {
  const record = normalizeJsonObject(value)
  if (!record || !isNonNegativeInteger(record.revision) || !parseExpertiseIds(record.defaults)) return false
  if (record.schemaVersion !== undefined && record.schemaVersion !== 1) return false
  const projects = normalizeJsonObject(record.projects)
  if (!projects || !Array.isArray(record.presets)) return false
  for (const [key, ids] of Object.entries(projects)) {
    if (!isValidProjectKey(key) || !parseExpertiseIds(ids)) return false
  }
  const names = new Set<string>()
  for (const item of record.presets) {
    const preset = parseExpertisePreset(item)
    if (!preset || item.name !== preset.name || names.has(preset.name)) return false
    names.add(preset.name)
  }
  return true
}

function normalizeProjectDisplayName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().replace(/\s+/g, ' ')
  if (normalized.length === 0 || normalized.length > MAX_PROJECT_DISPLAY_NAME_LENGTH) {
    return null
  }
  return normalized
}

function setProjectDisplayName(
  projectDisplayNames: ProjectDisplayNames,
  projectKey: string,
  displayName: string,
): void {
  Object.defineProperty(projectDisplayNames, projectKey, {
    value: displayName,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

export function normalizeProjectDisplayNames(value: unknown): ProjectDisplayNames {
  const normalized = createProjectDisplayNames()
  if (!value || typeof value !== 'object' || Array.isArray(value)) return normalized

  let entryCount = 0
  for (const [projectKey, displayName] of Object.entries(value)) {
    if (!isValidProjectKey(projectKey)) continue
    const normalizedDisplayName = normalizeProjectDisplayName(displayName)
    if (!normalizedDisplayName) continue

    setProjectDisplayName(normalized, projectKey, normalizedDisplayName)
    entryCount += 1
    if (entryCount >= MAX_PROJECT_DISPLAY_NAME_ENTRIES) break
  }

  return normalized
}

function validateProjectDisplayNameUpdate(value: unknown): {
  projectKey: string
  displayName: string | null
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw ApiError.badRequest('Project display name update must be an object')
  }

  const patch = value as Record<string, unknown>
  if (!isValidProjectKey(patch.projectKey)) {
    throw ApiError.badRequest(
      `projectKey must be a non-empty string up to ${MAX_PROJECT_KEY_LENGTH} characters`,
    )
  }
  if (patch.displayName === null) {
    return { projectKey: patch.projectKey, displayName: null }
  }

  const displayName = normalizeProjectDisplayName(patch.displayName)
  if (!displayName) {
    throw ApiError.badRequest(
      `displayName must be a non-empty string up to ${MAX_PROJECT_DISPLAY_NAME_LENGTH} characters`,
    )
  }

  return { projectKey: patch.projectKey, displayName }
}

export function normalizeSidebarProjectPreferences(value: unknown): SidebarProjectPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...DEFAULT_SIDEBAR_PROJECT_PREFERENCES }
  }

  const record = value as Record<string, unknown>
  return {
    ...record,
    projectOrder: normalizeStringArray(record.projectOrder),
    pinnedProjects: normalizeStringArray(record.pinnedProjects),
    ...(Object.hasOwn(record, 'pinnedSessions')
      ? { pinnedSessions: normalizeStringArray(record.pinnedSessions).filter(isSessionPinId) }
      : {}),
    hiddenProjects: normalizeStringArray(record.hiddenProjects),
    projectOrganization: normalizeProjectOrganization(record.projectOrganization),
    projectSortBy: normalizeProjectSortBy(record.projectSortBy),
  }
}

function normalizeProfileDisplayName(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_PROFILE_PREFERENCES.displayName
  const trimmed = value.trim().replace(/\s+/g, ' ')
  if (trimmed.length === 0) return DEFAULT_PROFILE_PREFERENCES.displayName
  return trimmed.slice(0, MAX_PROFILE_DISPLAY_NAME_LENGTH)
}

function normalizeProfileSubtitle(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_PROFILE_PREFERENCES.subtitle
  const trimmed = value.trim().replace(/\s+/g, ' ')
  if (trimmed.length === 0) return DEFAULT_PROFILE_PREFERENCES.subtitle
  return trimmed.slice(0, MAX_PROFILE_SUBTITLE_LENGTH)
}

function normalizeAvatarFile(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (!/^profile\/avatar\.(png|jpg|webp)$/.test(value)) return null
  return value
}

function normalizeProfilePreferences(value: unknown): DesktopProfilePreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...DEFAULT_PROFILE_PREFERENCES }
  }

  const record = value as Record<string, unknown>
  // Old defaults were persisted by unrelated UI preference writes before the rebrand.
  // Match the complete pair so either user-customized identity field is preserved.
  const isLegacyDefault = LEGACY_PROFILE_DEFAULTS.some(
    defaults => record.displayName === defaults.displayName && record.subtitle === defaults.subtitle,
  )
  return {
    ...record,
    displayName: isLegacyDefault ? PRODUCT_NAME : normalizeProfileDisplayName(record.displayName),
    subtitle: isLegacyDefault ? DEFAULT_PROFILE_SUBTITLE : normalizeProfileSubtitle(record.subtitle),
    avatarFile: normalizeAvatarFile(record.avatarFile),
    avatarUpdatedAt: typeof record.avatarUpdatedAt === 'string' ? record.avatarUpdatedAt : null,
  }
}

function validateProfilePreferencesPatch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw ApiError.badRequest('Profile preferences must be an object')
  }
  const patch = value as Record<string, unknown>
  for (const [field, maxLength] of [
    ['displayName', MAX_PROFILE_DISPLAY_NAME_LENGTH],
    ['subtitle', MAX_PROFILE_SUBTITLE_LENGTH],
  ] as const) {
    if (!Object.prototype.hasOwnProperty.call(patch, field)) continue
    const candidate = patch[field]
    if (typeof candidate !== 'string') {
      throw ApiError.badRequest(`${field} must be a string`)
    }
    const normalized = candidate.trim().replace(/\s+/g, ' ')
    if (normalized.length === 0 || normalized.length > maxLength) {
      throw ApiError.badRequest(`${field} must be between 1 and ${maxLength} characters`)
    }
  }
  return patch
}

function normalizePetId(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_PET_ID
  const trimmed = value.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_PET_ID_LENGTH ||
    !/^(?:custom:)?[a-z0-9]+(?:-[a-z0-9]+)*$/.test(trimmed)
  ) {
    return DEFAULT_PET_ID
  }
  return trimmed
}

function normalizePetSize(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return DEFAULT_PET_SIZE
  return Math.min(MAX_PET_SIZE, Math.max(MIN_PET_SIZE, value))
}

function normalizePetSessionId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed.slice(0, MAX_PET_SESSION_ID_LENGTH) : null
}

export function normalizeDesktopPetPreferences(value: unknown): DesktopPetPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...DEFAULT_PET_PREFERENCES }
  }

  const record = value as Record<string, unknown>
  return {
    ...record,
    enabled: typeof record.enabled === 'boolean' ? record.enabled : DEFAULT_PET_PREFERENCES.enabled,
    selectedPetId: normalizePetId(record.selectedPetId),
    size: normalizePetSize(record.size),
    showTaskPanel: typeof record.showTaskPanel === 'boolean'
      ? record.showTaskPanel
      : DEFAULT_PET_PREFERENCES.showTaskPanel,
    collapsed: typeof record.collapsed === 'boolean' ? record.collapsed : DEFAULT_PET_PREFERENCES.collapsed,
    motionEnabled: typeof record.motionEnabled === 'boolean'
      ? record.motionEnabled
      : DEFAULT_PET_PREFERENCES.motionEnabled,
    lastSessionId: normalizePetSessionId(record.lastSessionId),
  }
}

function normalizeProjectOrganization(value: unknown): SidebarProjectPreferences['projectOrganization'] {
  return value === 'project' || value === 'recentProject' || value === 'time' ? value : 'recentProject'
}

function normalizeProjectSortBy(value: unknown): SidebarProjectPreferences['projectSortBy'] {
  return value === 'createdAt' || value === 'updatedAt' ? value : 'updatedAt'
}

function normalizeDesktopUiPreferences(value: unknown): DesktopUiPreferences | null {
  const record = normalizeJsonObject(value)
  if (!record) return null
  const { schemaVersion = 0, expertise = emptyExpertise() } = record
  if (!isNonNegativeInteger(schemaVersion)) {
    throw ApiError.conflict('Invalid desktop UI preferences schema version')
  }
  return {
    ...record,
    schemaVersion: Math.max(schemaVersion, CURRENT_DESKTOP_UI_PREFERENCES_SCHEMA_VERSION),
    // Only a missing section is legacy. Unsupported data must not become an editable revision zero.
    expertise: isStoredExpertise(expertise) ? expertise : undefined,
    sidebar: normalizeSidebarProjectPreferences(record.sidebar),
    profile: normalizeProfilePreferences(record.profile),
    pet: normalizeDesktopPetPreferences(record.pet),
    voiceInput: normalizeVoicePreferences(record.voiceInput),
    projectDisplayNames: normalizeProjectDisplayNames(record.projectDisplayNames),
    projectAdditionalDirectories: normalizeProjectAdditionalDirectories(record.projectAdditionalDirectories),
  }
}

function errnoCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

export class DesktopUiPreferencesService {
  private static writeLocks = new Map<string, Promise<void>>()

  private getPreferencesPath(): string {
    return path.join(getEchoFlowInternalDir(), 'desktop-ui.json')
  }

  private getProfileDir(): string {
    return path.join(getEchoFlowInternalDir(), 'profile')
  }

  private getProfileAvatarPath(avatarFile: string): string {
    const normalized = normalizeAvatarFile(avatarFile)
    if (!normalized) {
      throw ApiError.badRequest('Invalid avatar file path')
    }
    return path.join(getEchoFlowInternalDir(), normalized)
  }

  private async fileExists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath)
      return true
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') return false
      throw ApiError.internal(`Failed to access desktop UI preferences: ${error}`)
    }
  }

  private async withWriteLock<T>(
    task: (
      preferences: WritableDesktopUiPreferences,
      save: (patch: Partial<DesktopUiPreferences>) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T> {
    const filePath = this.getPreferencesPath()
    const previousWrite = DesktopUiPreferencesService.writeLocks.get(filePath) ?? Promise.resolve()
    const nextWrite = previousWrite
      .then(() => ensurePersistentStorageUpgraded())
      .then(() => withJsonFileLease(filePath, async () => {
        const { preferences, raw, stored } = await this.readWritablePreferences(filePath)
        // A partial update must preserve values this platform cannot interpret, such as foreign paths.
        return task(preferences, patch => this.writePreferences(filePath, raw, {
          ...preferences,
          ...stored,
          schemaVersion: preferences.schemaVersion,
          ...patch,
        }))
      }))
    const trackedWrite = nextWrite.then(() => {}, () => {})

    DesktopUiPreferencesService.writeLocks.set(filePath, trackedWrite)

    try {
      return await nextWrite
    } finally {
      if (DesktopUiPreferencesService.writeLocks.get(filePath) === trackedWrite) {
        DesktopUiPreferencesService.writeLocks.delete(filePath)
      }
    }
  }

  private async writePreferences(
    filePath: string,
    previous: Buffer | undefined,
    preferences: DesktopUiPreferences,
  ): Promise<void> {
    this.assertWritablePreferences(preferences)
    try {
      await publishJsonFile(filePath, previous, preferences)
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw ApiError.internal(`Failed to write desktop-ui.json: ${error}`)
    }
  }

  async readPreferences(): Promise<DesktopUiPreferencesReadResult> {
    await ensurePersistentStorageUpgraded()
    const filePath = this.getPreferencesPath()
    const existedBeforeRead = await this.fileExists(filePath)
    const preferences = await readRecoverableJsonFile({
      filePath,
      label: LEGACY_UPSTREAM.legacyDesktopLabel,
      defaultValue: defaultPreferences(),
      normalize: normalizeDesktopUiPreferences,
      isVersionField: isExpertiseVersion,
    })
    const existsAfterRead = await this.fileExists(filePath)

    return {
      preferences,
      exists: existedBeforeRead && existsAfterRead,
    }
  }

  async updateExpertise(input: unknown, revision: unknown): Promise<ExpertisePreferences> {
    if (!isNonNegativeInteger(revision)) throw ApiError.badRequest('Invalid expertise revision')
    const change = parseExpertiseUpdate(input)
    return this.withWriteLock(async (preferences, save) => {
      const expertise = preferences.expertise
      if (revision !== expertise.revision || revision === Number.MAX_SAFE_INTEGER) {
        throw ApiError.conflict('Expertise preferences changed, reload before saving')
      }

      switch (change.type) {
        case 'savePreset': {
          const existing = expertise.presets.find(preset => preset.name === change.preset.name)
          if (existing) existing.ids = change.preset.ids
          else expertise.presets.push(change.preset)
          break
        }
        case 'deletePreset':
          expertise.presets = expertise.presets.filter(preset => preset.name !== change.name)
          break
        case 'project':
          if (change.ids === null) delete expertise.projects[change.projectKey]
          else expertise.projects = { ...expertise.projects, [change.projectKey]: change.ids }
          break
        case 'defaults':
          expertise.defaults = change.ids
          break
      }
      expertise.revision += 1
      await save({ expertise })
      return expertise
    })
  }

  async setSessionPinned(input: unknown): Promise<string[]> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw ApiError.badRequest('Expected a pin request')
    const { sessionId, pinned } = input as Record<string, unknown>
    if (!isSessionPinId(sessionId)) throw ApiError.badRequest('Invalid sessionId')
    if (typeof pinned !== 'boolean') throw ApiError.badRequest('pinned must be a boolean')

    return this.withWriteLock(async (preferences, save) => {
      const current = preferences.sidebar.pinnedSessions ?? []
      if (current.includes(sessionId) === pinned) return current
      if (pinned && current.length >= MAX_PROJECT_PREFERENCE_ENTRIES) {
        throw ApiError.conflict('Too many pinned sessions')
      }
      const pinnedSessions = pinned ? [sessionId, ...current] : current.filter(id => id !== sessionId)
      await save({ ...preferences, sidebar: { ...preferences.sidebar, pinnedSessions } })
      return pinnedSessions
    })
  }

  async updateSidebarPreferences(sidebar: unknown): Promise<DesktopUiPreferences> {
    return this.withWriteLock(async (preferences, save) => {
      const sidebarPatch = sidebar && typeof sidebar === 'object' && !Array.isArray(sidebar)
        ? { ...sidebar } as Record<string, unknown>
        : {}
      // A project layout snapshot may predate a pin operation in another window.
      delete sidebarPatch.pinnedSessions
      const nextPreferences: DesktopUiPreferences = {
        ...preferences,
        schemaVersion: preferences.schemaVersion,
        sidebar: normalizeSidebarProjectPreferences({
          ...preferences.sidebar,
          ...sidebarPatch,
        }),
        profile: normalizeProfilePreferences(preferences.profile),
        pet: normalizeDesktopPetPreferences(preferences.pet),
        voiceInput: normalizeVoicePreferences(preferences.voiceInput),
        projectDisplayNames: normalizeProjectDisplayNames(preferences.projectDisplayNames),
      }

      await save(nextPreferences)
      return nextPreferences
    })
  }

  async updateProfilePreferences(profile: unknown): Promise<DesktopUiPreferences> {
    return this.withWriteLock(async (preferences, save) => {
      const currentProfile = normalizeProfilePreferences(preferences.profile)
      const patch = validateProfilePreferencesPatch(profile)
      const nextProfile = normalizeProfilePreferences({
        ...currentProfile,
        displayName: Object.prototype.hasOwnProperty.call(patch, 'displayName')
          ? patch.displayName
          : currentProfile.displayName,
        subtitle: Object.prototype.hasOwnProperty.call(patch, 'subtitle')
          ? patch.subtitle
          : currentProfile.subtitle,
      })
      const nextPreferences: DesktopUiPreferences = {
        ...preferences,
        schemaVersion: preferences.schemaVersion,
        sidebar: normalizeSidebarProjectPreferences(preferences.sidebar),
        profile: {
          ...nextProfile,
          avatarFile: currentProfile.avatarFile,
          avatarUpdatedAt: currentProfile.avatarUpdatedAt,
        },
        pet: normalizeDesktopPetPreferences(preferences.pet),
        voiceInput: normalizeVoicePreferences(preferences.voiceInput),
        projectDisplayNames: normalizeProjectDisplayNames(preferences.projectDisplayNames),
      }

      await save(nextPreferences)
      return nextPreferences
    })
  }

  async getProjectDirectories(workDir: unknown): Promise<ProjectDirectories> {
    const project = await resolveProjectDirectories(workDir)
    const { preferences } = await this.readPreferences()
    const directories = preferences.projectAdditionalDirectories
    return { ...project, additionalDirectories: [...(Object.hasOwn(directories, project.projectKey) ? directories[project.projectKey]! : [])] }
  }

  async updateProjectDirectories(value: unknown): Promise<ProjectDirectories> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw ApiError.badRequest('Project directories update must be an object')
    const patch = value as Record<string, unknown>
    const project = await resolveProjectDirectories(patch.workDir)
    const additionalDirectories = await validateProjectAdditionalDirectories(project.mainDirectory, patch.additionalDirectories)
    return this.withWriteLock(async (preferences, save) => {
      const projectAdditionalDirectories = {
        ...preferences.projectAdditionalDirectories,
        [project.projectKey]: additionalDirectories,
      }
      await save({ ...preferences, projectAdditionalDirectories })
      return { ...project, additionalDirectories }
    })
  }

  async updateProjectDisplayName(value: unknown): Promise<{
    projectKey: string
    displayName: string | null
  }> {
    const update = validateProjectDisplayNameUpdate(value)
    return this.withWriteLock(async (preferences, save) => {
      const projectDisplayNames = normalizeProjectDisplayNames(preferences.projectDisplayNames)
      if (update.displayName === null) {
        delete projectDisplayNames[update.projectKey]
      } else {
        if (
          !Object.hasOwn(projectDisplayNames, update.projectKey) &&
          Object.keys(projectDisplayNames).length >= MAX_PROJECT_DISPLAY_NAME_ENTRIES
        ) {
          throw ApiError.badRequest(
            `Project display names cannot exceed ${MAX_PROJECT_DISPLAY_NAME_ENTRIES} entries`,
          )
        }
        setProjectDisplayName(projectDisplayNames, update.projectKey, update.displayName)
      }

      const nextPreferences: DesktopUiPreferences = {
        ...preferences,
        schemaVersion: preferences.schemaVersion,
        sidebar: normalizeSidebarProjectPreferences(preferences.sidebar),
        profile: normalizeProfilePreferences(preferences.profile),
        pet: normalizeDesktopPetPreferences(preferences.pet),
        voiceInput: normalizeVoicePreferences(preferences.voiceInput),
        projectDisplayNames,
      }

      await save(nextPreferences)
      return update
    })
  }

  async updatePetPreferences(pet: unknown): Promise<DesktopUiPreferences> {
    return this.withWriteLock(async (preferences, save) => {
      const currentPet = normalizeDesktopPetPreferences(preferences.pet)
      const patch = pet && typeof pet === 'object' && !Array.isArray(pet)
        ? pet as Record<string, unknown>
        : {}
      const nextPreferences: DesktopUiPreferences = {
        ...preferences,
        schemaVersion: preferences.schemaVersion,
        sidebar: normalizeSidebarProjectPreferences(preferences.sidebar),
        profile: normalizeProfilePreferences(preferences.profile),
        pet: normalizeDesktopPetPreferences({
          ...currentPet,
          ...patch,
        }),
        voiceInput: normalizeVoicePreferences(preferences.voiceInput),
        projectDisplayNames: normalizeProjectDisplayNames(preferences.projectDisplayNames),
      }

      await save(nextPreferences)
      return nextPreferences
    })
  }

  async updateVoiceInputPreferences(voiceInput: unknown): Promise<DesktopUiPreferences> {
    return this.withWriteLock(async (preferences, save) => {
      const currentVoiceInput = normalizeVoicePreferences(preferences.voiceInput)
      const patch = voiceInput && typeof voiceInput === 'object' && !Array.isArray(voiceInput)
        ? voiceInput as Record<string, unknown>
        : {}
      const nextPreferences: DesktopUiPreferences = {
        ...preferences,
        schemaVersion: preferences.schemaVersion,
        sidebar: normalizeSidebarProjectPreferences(preferences.sidebar),
        profile: normalizeProfilePreferences(preferences.profile),
        pet: normalizeDesktopPetPreferences(preferences.pet),
        voiceInput: normalizeVoicePreferences({
          ...currentVoiceInput,
          ...patch,
        }),
        projectDisplayNames: normalizeProjectDisplayNames(preferences.projectDisplayNames),
      }

      await save(nextPreferences)
      return nextPreferences
    })
  }

  async updateProfileAvatar(bytes: Uint8Array, contentType: string | null): Promise<DesktopUiPreferences> {
    const type = contentType?.split(';')[0]?.trim().toLowerCase()
    const avatarType = type ? AVATAR_CONTENT_TYPES[type as keyof typeof AVATAR_CONTENT_TYPES] : undefined
    if (!avatarType) {
      throw ApiError.badRequest('Unsupported avatar type')
    }
    if (bytes.byteLength > MAX_PROFILE_AVATAR_BYTES) {
      throw ApiError.badRequest('Avatar image is too large')
    }

    return this.withWriteLock(async (preferences, save) => {
      const profileDir = this.getProfileDir()
      const avatarFile = `profile/avatar.${avatarType.extension}`
      const avatarPath = this.getProfileAvatarPath(avatarFile)
      const tmpFile = `${avatarPath}.tmp.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}`

      await fs.mkdir(profileDir, { recursive: true })
      try {
        await fs.writeFile(tmpFile, bytes)
        await fs.rename(tmpFile, avatarPath)
      } catch (error) {
        await fs.unlink(tmpFile).catch(() => {})
        throw ApiError.internal(`Failed to write profile avatar: ${error}`)
      }

      await Promise.all(
        Object.values(AVATAR_CONTENT_TYPES)
          .filter((candidate) => candidate.extension !== avatarType.extension)
          .map((candidate) => fs.unlink(path.join(profileDir, `avatar.${candidate.extension}`)).catch(() => {})),
      )

      const nextPreferences: DesktopUiPreferences = {
        ...preferences,
        schemaVersion: preferences.schemaVersion,
        sidebar: normalizeSidebarProjectPreferences(preferences.sidebar),
        profile: {
          ...normalizeProfilePreferences(preferences.profile),
          avatarFile,
          avatarUpdatedAt: new Date().toISOString(),
        },
        pet: normalizeDesktopPetPreferences(preferences.pet),
        voiceInput: normalizeVoicePreferences(preferences.voiceInput),
        projectDisplayNames: normalizeProjectDisplayNames(preferences.projectDisplayNames),
      }

      await save(nextPreferences)
      return nextPreferences
    })
  }

  async clearProfileAvatar(): Promise<DesktopUiPreferences> {
    return this.withWriteLock(async (preferences, save) => {
      const profileDir = this.getProfileDir()
      await Promise.all(
        Object.values(AVATAR_CONTENT_TYPES)
          .map((candidate) => fs.unlink(path.join(profileDir, `avatar.${candidate.extension}`)).catch(() => {})),
      )
      const nextPreferences: DesktopUiPreferences = {
        ...preferences,
        schemaVersion: preferences.schemaVersion,
        sidebar: normalizeSidebarProjectPreferences(preferences.sidebar),
        profile: {
          ...normalizeProfilePreferences(preferences.profile),
          avatarFile: null,
          avatarUpdatedAt: null,
        },
        pet: normalizeDesktopPetPreferences(preferences.pet),
        voiceInput: normalizeVoicePreferences(preferences.voiceInput),
        projectDisplayNames: normalizeProjectDisplayNames(preferences.projectDisplayNames),
      }

      await save(nextPreferences)
      return nextPreferences
    })
  }

  async readProfileSummary(): Promise<DesktopProfileSummary> {
    const { preferences } = await this.readPreferences()
    const avatar = await this.readProfileAvatar()
    return {
      displayName: preferences.profile.displayName,
      subtitle: preferences.profile.subtitle,
      // Inline bytes keep authenticated native image loads inside the existing API transport.
      // Out-of-band files must not bypass the managed avatar upload size limit.
      avatarDataUrl: avatar && avatar.bytes.byteLength <= MAX_PROFILE_AVATAR_BYTES
        ? `data:${avatar.contentType};base64,${Buffer.from(avatar.bytes).toString('base64')}`
        : null,
    }
  }

  async readProfileAvatar(): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    const { preferences } = await this.readPreferences()
    const avatarFile = normalizeAvatarFile(preferences.profile.avatarFile)
    if (!avatarFile) return null

    const extension = path.extname(avatarFile).slice(1)
    const contentType = Object.values(AVATAR_CONTENT_TYPES).find((candidate) => candidate.extension === extension)?.mediaType
    if (!contentType) return null

    try {
      return {
        bytes: await fs.readFile(this.getProfileAvatarPath(avatarFile)),
        contentType,
      }
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') return null
      throw ApiError.internal(`Failed to read profile avatar: ${error}`)
    }
  }

  private async readWritablePreferences(filePath: string) {
    // Read-side recovery can quarantine a corrupt file. A mutation must never replace it with defaults.
    const raw = await readOptionalBytes(filePath).catch(error => {
      throw ApiError.internal(`Failed to read desktop-ui.json: ${error}`)
    })
    let stored: Record<string, unknown> | null = null
    try {
      if (raw !== undefined) {
        stored = normalizeJsonObject(parseStoredJson(decodeJsonText(raw), { isVersionField: isExpertiseVersion }))
      }
    } catch {
      throw ApiError.conflict('Invalid desktop UI preferences JSON')
    }
    const preferences = raw === undefined ? defaultPreferences() : normalizeDesktopUiPreferences(stored)
    if (!preferences) throw ApiError.conflict('Invalid desktop UI preferences')
    this.assertWritablePreferences(preferences)
    return { preferences, raw, stored }
  }

  private assertWritablePreferences(
    preferences: DesktopUiPreferences,
  ): asserts preferences is WritableDesktopUiPreferences {
    if (preferences.schemaVersion > CURRENT_DESKTOP_UI_PREFERENCES_SCHEMA_VERSION) {
      throw ApiError.conflict('Newer desktop UI preferences cannot be modified')
    }
    if (!preferences.expertise) {
      throw ApiError.conflict('Invalid or unsupported expertise preferences cannot be modified')
    }
  }
}
