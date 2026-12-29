import { PRODUCT_NAME } from '../../utils/productIdentity.generated.js'
import { getEchoFlowConfigDir, getEchoFlowInternalDir } from './echoFlowConfigRoot.js'
import * as path from 'node:path'
import { ApiError } from '../middleware/errorHandler.js'
import { assertJsonFileUnchanged, normalizeJsonObject, publishJsonFile, readRecoverableJsonFile, withJsonFileLease, type CommitJsonUpdate, type JsonFileSnapshot } from './recoverableJsonFile.js'
import { assertSupportedSchema, CURRENT_MANAGED_SETTINGS_SCHEMA_VERSION, ensureSettingsFileUpgraded } from './persistentStorageMigrations.js'
import { assertProviderSettingsReady } from './providerSettingsCommit.js'

export class ManagedSettingsService {
  private static writeLocks = new Map<string, Promise<void>>()

  static async drainForMigration(): Promise<void> {
    await Promise.all([...this.writeLocks.values()])
  }

  private getConfigDir(): string {
    return getEchoFlowConfigDir()
  }

  private getSettingsPath(): string {
    return path.join(getEchoFlowInternalDir(this.getConfigDir()), 'settings.json')
  }

  private async withWriteLock<T>(
    filePath: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previousWrite = ManagedSettingsService.writeLocks.get(filePath) ?? Promise.resolve()
    const nextWrite = previousWrite.then(async () => {
      await ensureSettingsFileUpgraded('settings.json')
      return withJsonFileLease(filePath, task)
    })
    const trackedWrite = nextWrite.then(() => {}, () => {})

    ManagedSettingsService.writeLocks.set(filePath, trackedWrite)

    try {
      return await nextWrite
    } finally {
      if (ManagedSettingsService.writeLocks.get(filePath) === trackedWrite) {
        ManagedSettingsService.writeLocks.delete(filePath)
      }
    }
  }

  async readSettings(filePath = this.getSettingsPath()): Promise<Record<string, unknown>> {
    await ensureSettingsFileUpgraded('settings.json')
    const snapshot: JsonFileSnapshot = {}
    const value = await this.readSnapshot(filePath, snapshot)
    await assertProviderSettingsReady(this.getConfigDir())
    await assertJsonFileUnchanged(filePath, snapshot.raw)
    return value
  }

  private async readSnapshot(filePath: string, snapshot: JsonFileSnapshot): Promise<Record<string, unknown>> {
    await assertProviderSettingsReady(this.getConfigDir())
    return readRecoverableJsonFile({
      filePath,
      snapshot,
      label: `${PRODUCT_NAME} managed settings`,
      defaultValue: {},
      normalize(value) {
        assertSupportedSchema(value, CURRENT_MANAGED_SETTINGS_SCHEMA_VERSION)
        return normalizeJsonObject(value)
      },
    })
  }

  async updateSettings<T>(
    updater: (current: Record<string, unknown>) => Promise<{
      settings: Record<string, unknown>
      result: T
    }> | {
      settings: Record<string, unknown>
      result: T
    },
    onCommitted?: (previous: Record<string, unknown>, next: Record<string, unknown>) => void,
    commitProvider?: CommitJsonUpdate,
  ): Promise<T> {
    const filePath = this.getSettingsPath()
    return this.withWriteLock(filePath, async () => {
      const snapshot: JsonFileSnapshot = {}
      const current = await this.readSnapshot(filePath, snapshot)
      const { settings, result } = await updater(current)
      assertSupportedSchema(settings, CURRENT_MANAGED_SETTINGS_SCHEMA_VERSION)
      try {
        await publishJsonFile(filePath, snapshot.raw, settings, commitProvider)
      } catch (error) {
        if (error instanceof ApiError) throw error
        throw ApiError.internal(`Failed to write settings.json: ${error}`)
      }
      // Notify before releasing the lock: later mutations must not overtake revocation.
      onCommitted?.(current, settings)
      return result
    })
  }
}
