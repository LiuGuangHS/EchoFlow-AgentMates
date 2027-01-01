/**
 * Settings Service — 读写用户级和项目级设置文件
 *
 * 设置文件为 JSON 格式：
 *   - 用户级: ~/.claude/settings.json
 *   - 项目级: {projectRoot}/.claude/settings.json
 *
 * 合并策略：Object.assign({}, userSettings, projectSettings)
 */

import * as fs from 'fs/promises'
import * as path from 'path'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import { ApiError } from '../middleware/errorHandler.js'
import { assertJsonFileUnchanged, normalizeJsonObject, publishJsonFile, readRecoverableJsonFile, withJsonFileLease, type CommitJsonUpdate, type JsonFileSnapshot } from './recoverableJsonFile.js'
import { ensurePersistentStorageUpgraded, ensureSettingsFileUpgraded } from './persistentStorageMigrations.js'
import { assertProviderSettingsReady } from './providerSettingsCommit.js'
import { getInitialSettings } from '../../utils/settings/settings.js'
import { observeSessionRetention, resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { addFileGlobRuleToGitignore } from '../../utils/git/gitignore.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { getProcessEnvWithTerminalShellEnvironment } from '../../utils/terminalShellEnvironment.js'
import type { ModelMapping } from '../types/provider.js'

export const VALID_PERMISSION_MODES = [
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
  'dontAsk',
  'auto',
] as const

export type PermissionMode = (typeof VALID_PERMISSION_MODES)[number]

export function isValidPermissionMode(mode: unknown): mode is PermissionMode {
  return typeof mode === 'string' && VALID_PERMISSION_MODES.includes(mode as PermissionMode)
}

export function modelSelection(id: string) {
  // Colons also occur in vendor IDs (for example, a version or a routing tag).
  return id.length > 3 && /:1m$/i.test(id)
    ? { model: id.slice(0, -3), modelContext: id.slice(-2) }
    : { model: id, modelContext: undefined }
}

export class SettingsService {
  private static suggestions = new AbortController()

  get promptSuggestionSignal() {
    return SettingsService.suggestions.signal
  }

  private static writeLocks = new Map<string, Promise<void>>()
  private projectRoot?: string

  constructor(projectRoot?: string) {
    this.projectRoot = projectRoot
  }

  /** 配置目录，支持通过环境变量覆盖（便于测试） */
  private getConfigDir(): string {
    return getEchoFlowConfigDir()
  }

  /** 用户级设置文件路径 */
  private getUserSettingsPath(): string {
    return path.join(this.getConfigDir(), 'settings.json')
  }

  /** 项目级设置文件路径 */
  private getProjectSettingsPath(projectRoot?: string): string {
    const root = projectRoot || this.projectRoot
    if (!root) {
      throw ApiError.badRequest('Project root is required for project settings')
    }
    return path.join(root, '.claude', 'settings.json')
  }

  /** 项目本地设置文件路径（不建议提交到仓库） */
  private getLocalSettingsPath(projectRoot?: string): string {
    const root = projectRoot || this.projectRoot
    if (!root) {
      throw ApiError.badRequest('Project root is required for local settings')
    }
    return path.join(root, '.claude', 'settings.local.json')
  }

  // ---------------------------------------------------------------------------
  // 读取
  // ---------------------------------------------------------------------------

  /** 安全读取 JSON 文件，文件不存在时返回空对象 */
  private async readJsonFile(filePath: string, snapshot?: JsonFileSnapshot): Promise<Record<string, unknown>> {
    if (!snapshot) await ensurePersistentStorageUpgraded()
    const root = this.getConfigDir()
    const managed = filePath === path.join(getEchoFlowInternalDir(root), 'settings.json')
    const providerSettings = managed || filePath === this.getUserSettingsPath()
    if (managed) await ensureSettingsFileUpgraded('settings.json')
    if (providerSettings) await assertProviderSettingsReady(root)
    const source = snapshot ?? {}
    const value = await readRecoverableJsonFile({
      filePath,
      label: 'settings',
      snapshot: source,
      defaultValue: {},
      normalize: normalizeJsonObject,
    })
    if (providerSettings && !snapshot) {
      await assertProviderSettingsReady(root)
      await assertJsonFileUnchanged(filePath, source.raw)
    }
    return value
  }

  /** 获取合并后的设置（user + project） */
  async getSettings(projectRoot?: string): Promise<Record<string, unknown>> {
    const user = await this.getUserSettings()
    try {
      const project = await this.getProjectSettings(projectRoot)
      delete project.outputLimitRetry
      return Object.assign({}, user, project)
    } catch {
      // project root 未指定时，仅返回 user settings
      return user
    }
  }

  /** 获取用户级设置 */
  async getUserSettings(): Promise<Record<string, unknown>> {
    return this.readJsonFile(this.getUserSettingsPath())
  }

  /** Read-time upgrade for settings written before the desktop update toggle.
   * Do not rewrite the user-owned file until an explicit preference is saved.
   */
  async getAutoUpdateEnabled(settings?: Record<string, unknown>): Promise<boolean> {
    const user = settings ?? await this.getUserSettings()
    return user.autoUpdateEnabled !== false
  }

  /** Forward read migration: the desktop experiment is opt-in for legacy files. */
  async getLeanModeEnabled(settings?: Record<string, unknown>): Promise<boolean> {
    const user = settings ?? await this.getUserSettings()
    return user.leanModeEnabled === true
  }

  /** 旧设置缺少并发上限时按不限读取，不自动改写用户文件。 */
  async getMaxConcurrentSubagents(settings?: Record<string, unknown>): Promise<number | null> {
    const user = settings ?? await this.getUserSettings()
    const value = user.maxConcurrentSubagents
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
  }

  /** Desktop composer next-prompt suggestions; opt-in because each turn costs an extra request. */
  async getNextPromptSuggestionsEnabled(): Promise<boolean> {
    return (await this.getUserSettings()).nextPromptSuggestionsEnabled === true
  }

  /** Read-time upgrade for older settings that only stored the team env flag.
   * Keep the original file intact until the user explicitly saves a choice.
   */
  async getAgentTeamsEnabled(): Promise<boolean> {
    const user = await this.getUserSettings()
    if (typeof user.agentTeamsEnabled === 'boolean') return user.agentTeamsEnabled
    const managed = await this.readJsonFile(path.join(getEchoFlowInternalDir(this.getConfigDir()), 'settings.json'))
    const inherited = await getProcessEnvWithTerminalShellEnvironment()
    const key = 'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS'
    const legacyValue = normalizeJsonObject(managed.env)?.[key] ??
      normalizeJsonObject(user.env)?.[key] ?? inherited[key]
    return typeof legacyValue === 'string' ? isEnvTruthy(legacyValue) : true
  }

  /** 获取项目级设置 */
  async getProjectSettings(projectRoot?: string): Promise<Record<string, unknown>> {
    return this.readJsonFile(this.getProjectSettingsPath(projectRoot))
  }

  /** 获取项目本地设置 */
  async getLocalSettings(projectRoot?: string): Promise<Record<string, unknown>> {
    return this.readJsonFile(this.getLocalSettingsPath(projectRoot))
  }

  // ---------------------------------------------------------------------------
  // 写入（原子写入：先写临时文件，再 rename）
  // ---------------------------------------------------------------------------

  /** 同一路径在进程内顺序排队，取得跨进程写锁后才读取本次更新的基线。 */
  private async withWriteLock(
    filePath: string,
    task: (current: Record<string, unknown>, previous: JsonFileSnapshot) => Promise<void>,
    patch?: Record<string, unknown>,
  ): Promise<void> {
    const retentionRoot = patch && Object.hasOwn(patch, 'cleanupPeriodDays') ? this.getConfigDir() : undefined
    const previousWrite = SettingsService.writeLocks.get(filePath) ?? Promise.resolve()
    const nextWrite = previousWrite
      .catch(() => {})
      .then(() => ensurePersistentStorageUpgraded())
      .then(() => withJsonFileLease(filePath, async () => {
        const snapshot: JsonFileSnapshot = {}
        const current = await this.readJsonFile(filePath, snapshot)
        const days = patch?.cleanupPeriodDays
        await task(current, snapshot)
        if (retentionRoot && days !== current.cleanupPeriodDays) {
          // Read the effective policy before a second publication can hide a
          // brief disable. Never borrow the active root's settings for a late commit.
          if (retentionRoot === this.getConfigDir()) getInitialSettings()
          else if (days === 0) observeSessionRetention(retentionRoot, false)
        }
      }))

    SettingsService.writeLocks.set(filePath, nextWrite)

    try {
      return await nextWrite
    } finally {
      if (SettingsService.writeLocks.get(filePath) === nextWrite) {
        SettingsService.writeLocks.delete(filePath)
      }
    }
  }

  private async writeJsonFile(
    filePath: string,
    data: Record<string, unknown>,
    previous: JsonFileSnapshot,
    commitProvider?: CommitJsonUpdate,
  ): Promise<void> {
    let lastError: unknown

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (attempt > 0) await fs.mkdir(path.dirname(filePath), { recursive: true })
        await publishJsonFile(filePath, previous, data, commitProvider)
        resetSettingsCache()
        return
      } catch (err) {
        if (err instanceof ApiError) throw err
        lastError = err
        if (commitProvider || (err as NodeJS.ErrnoException).code !== 'ENOENT') break
      }
    }

    throw ApiError.internal(
      `Failed to write settings to ${filePath}: ${lastError}`,
    )
  }

  /** 顶层浅合并，在写锁内保留各偏好分组未涉及的子字段。 */
  async updateUserSettings(settings: Record<string, unknown>, commitProvider?: CommitJsonUpdate): Promise<void> {
    if (Object.hasOwn(settings, 'outputLimitRetry')) {
      const value = settings.outputLimitRetry
      if (value !== 'auto' && value !== 'on' && value !== 'off') {
        throw ApiError.badRequest('outputLimitRetry must be auto, on or off')
      }
    }
    if (Object.hasOwn(settings, 'leanModeEnabled') && typeof settings.leanModeEnabled !== 'boolean') {
      throw ApiError.badRequest('leanModeEnabled must be a boolean')
    }
    if (Object.hasOwn(settings, 'autoUpdateEnabled') && typeof settings.autoUpdateEnabled !== 'boolean') {
      throw ApiError.badRequest('autoUpdateEnabled must be a boolean')
    }
    if (Object.hasOwn(settings, 'agentTeamsEnabled') && typeof settings.agentTeamsEnabled !== 'boolean') {
      throw ApiError.badRequest('agentTeamsEnabled must be a boolean')
    }
    if (Object.hasOwn(settings, 'autoCompactPercent')) {
      const value = settings.autoCompactPercent
      if (value !== null && !(typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100)) {
        throw ApiError.badRequest('autoCompactPercent must be null or an integer from 1 to 100')
      }
    }
    if (Object.hasOwn(settings, 'maxConcurrentSubagents')) {
      const value = settings.maxConcurrentSubagents
      if (value !== null && !(typeof value === 'number' && Number.isSafeInteger(value) && value > 0)) {
        throw ApiError.badRequest('maxConcurrentSubagents must be null or a positive safe integer')
      }
    }
    const filePath = this.getUserSettingsPath()
    await this.withWriteLock(filePath, async (current, previous) => {
      const merged = Object.assign({}, current, settings)
      for (const key of ['desktopTerminal', 'network', 'localRedaction', 'autoQuestion']) {
        const stored = normalizeJsonObject(current[key])
        const patch = normalizeJsonObject(settings[key])
        if (stored && patch) merged[key] = { ...stored, ...patch }
      }
      await this.writeJsonFile(filePath, merged, previous, commitProvider)
      if (Object.hasOwn(settings, 'nextPromptSuggestionsEnabled') && merged.nextPromptSuggestionsEnabled !== true) {
        const pending = SettingsService.suggestions
        SettingsService.suggestions = new AbortController()
        pending.abort()
      }
    }, settings)
  }

  /**
   * Persist the model aliases owned by the built-in Claude OAuth provider while
   * preserving unrelated user env keys. The provider picker writes all aliases
   * as one locked update so two settings actions cannot lose each other's env.
   */
  async updateOfficialModelMapping(
    models: ModelMapping,
    selectMain = true,
    commitProvider?: CommitJsonUpdate,
    selectedModelId?: string,
  ): Promise<void> {
    const filePath = this.getUserSettingsPath()
    await this.withWriteLock(filePath, async (current, previous) => {
      const env: Record<string, unknown> = {
        ...normalizeJsonObject(current.env),
        ANTHROPIC_MODEL: models.main,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: models.haiku,
        ANTHROPIC_DEFAULT_SONNET_MODEL: models.sonnet,
        ANTHROPIC_DEFAULT_OPUS_MODEL: models.opus,
      }
      if (models.fable) {
        env.ANTHROPIC_DEFAULT_FABLE_MODEL = models.fable
      } else {
        delete env.ANTHROPIC_DEFAULT_FABLE_MODEL
      }

      // Read the pick inside the lock so an alias edit keeps a concurrent selection and tier.
      const empty = current.model == null || (typeof current.model === 'string' && !current.model.trim())
      const selection = selectedModelId !== undefined || selectMain || empty
        ? modelSelection(selectedModelId ?? models.main)
        : undefined
      await this.writeJsonFile(filePath, { ...current, ...selection, env }, previous, commitProvider)
    })
  }

  /** 更新项目级设置（浅合并） */
  async updateProjectSettings(
    settings: Record<string, unknown>,
    projectRoot?: string,
  ): Promise<void> {
    const filePath = this.getProjectSettingsPath(projectRoot)
    await this.withWriteLock(filePath, async (current, previous) => {
      const merged = Object.assign({}, current, settings)
      await this.writeJsonFile(filePath, merged, previous)
    }, settings)
  }

  /** 更新项目本地设置（浅合并） */
  async updateLocalSettings(
    settings: Record<string, unknown>,
    projectRoot?: string,
  ): Promise<void> {
    const root = projectRoot || this.projectRoot
    const filePath = this.getLocalSettingsPath(projectRoot)
    await this.withWriteLock(filePath, async (current, previous) => {
      const merged = Object.assign({}, current, settings)
      await this.writeJsonFile(filePath, merged, previous)
    }, settings)
    if (root) {
      void addFileGlobRuleToGitignore('.claude/settings.local.json', root)
    }
  }

  /**
   * 合并单个内置 Agent 的 model/provider/effort 覆盖。
   *
   * `patch` 为 null 时删除 model/provider/effort；字段值为 null 时只删该字段。
   * 条目清空后连同条目一起删除，`builtInAgentOverrides` 变空时删掉这个 key，
   * 不在用户的 settings.json 里留下空壳。
   *
   * 不走 updateUserSettings：那是顶层浅合并，传一个 builtInAgentOverrides 会
   * 整体替换 record。若在调用方先读再算差量，读改写就落在写锁之外，连点两个
   * Agent 会丢掉一次更新。
   */
  async updateBuiltInAgentOverride(
    agentType: string,
    patch: {
      model?: string | null
      provider?: string | null
      effort?: string | number | null
    } | null,
  ): Promise<void> {
    const filePath = this.getUserSettingsPath()
    await this.withWriteLock(filePath, async (current, previous) => {
      const overrides = { ...(normalizeJsonObject(current.builtInAgentOverrides) ?? {}) }

      const entry = { ...(normalizeJsonObject(overrides[agentType]) ?? {}) }
      if (patch === null) {
        // Clear only the fields this API owns. The schema deliberately allows
        // future per-agent fields, so reset must not erase data written by a
        // newer client or another settings editor.
        delete entry.model
        delete entry.provider
        delete entry.effort
      } else {
        for (const field of ['model', 'provider', 'effort'] as const) {
          if (!Object.hasOwn(patch, field)) continue
          if (patch[field] === null) {
            delete entry[field]
          } else {
            entry[field] = patch[field]
          }
        }
      }
      if (Object.keys(entry).length === 0) {
        delete overrides[agentType]
      } else {
        overrides[agentType] = entry
      }

      const merged = Object.assign({}, current)
      if (Object.keys(overrides).length === 0) {
        delete merged.builtInAgentOverrides
      } else {
        merged.builtInAgentOverrides = overrides
      }
      await this.writeJsonFile(filePath, merged, previous)
    })
  }

  // ---------------------------------------------------------------------------
  // 权限模式
  // ---------------------------------------------------------------------------

  /** 获取当前权限模式 */
  async getPermissionMode(): Promise<string> {
    const settings = await this.getUserSettings()
    const mode = settings.defaultMode
    return isValidPermissionMode(mode)
      ? mode
      : 'default'
  }

  /** 设置权限模式 */
  async setPermissionMode(mode: string): Promise<void> {
    if (!isValidPermissionMode(mode)) {
      throw ApiError.badRequest(
        `Invalid permission mode: "${mode}". Valid modes: ${VALID_PERMISSION_MODES.join(', ')}`,
      )
    }
    await this.updateUserSettings({ defaultMode: mode })
  }
}
