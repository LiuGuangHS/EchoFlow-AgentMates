import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { decodeJsonText, parseStoredJson, stringifyJsonUpdate } from '../../utils/jsonRead.js'
import { assertHeld } from '../../utils/lockfile.js'
import { isBlankFileContent } from './blankFileContent.js'
import { assertJsonFileUnchanged, readOptionalBytes, replaceSnapshot, withJsonFileLease } from './recoverableJsonFile.js'
import { isScheduledTaskRevision, migrateScheduledTasks } from './scheduledTaskMigrations.js'

// Local writers queue without consuming the retry budget for another process.
// Hold the sibling lease only for the canonical file's read/modify/publish cycle.
const writers = new Map<string, Promise<void>>()

export function withScheduledTaskFileLock<T>(file: string, operation: (file: string) => Promise<T>): Promise<T> {
  const previous = writers.get(file) ?? Promise.resolve()
  const result = previous.then(() => withJsonFileLease(file, () => operation(file)))
  const settled = result.then(() => {}, () => {})
  writers.set(file, settled)
  void settled.then(() => {
    if (writers.get(file) === settled) writers.delete(file)
  })
  return result
}

/** Keep the exact bytes, including a PowerShell BOM, apart from the editable document. */
export async function readScheduledTaskSnapshot(filePath: string) {
  const previous = await readOptionalBytes(filePath)
  const raw = previous && decodeJsonText(previous)
  if (raw === undefined || isBlankFileContent(raw)) {
    return { filePath, previous, data: { schemaVersion: 1, tasks: [] }, needsMigration: false }
  }
  const source = parseStoredJson(raw, { isVersionField: isScheduledTaskRevision })
  const data = migrateScheduledTasks(source)
  const needsMigration = JSON.stringify(data) !== JSON.stringify(source)
  return { filePath, previous, data, needsMigration }
}

export type ScheduledTaskSnapshot = Awaited<ReturnType<typeof readScheduledTaskSnapshot>>

/** A direct edit can be the first write after a failed startup migration. */
export async function writeScheduledTaskSnapshot(
  { filePath, previous, data, needsMigration }: ScheduledTaskSnapshot,
  attempts = 1,
) {
  if (needsMigration && previous) {
    await assertJsonFileUnchanged(filePath, previous)
    const backup = `${filePath}.bak-before-migration-${Date.now()}-${randomUUID()}`
    await writeFile(backup, previous, { mode: 0o600, flag: 'wx', flush: true })
  }
  const contents = Buffer.from(stringifyJsonUpdate(data, previous) + '\n')
  for (let attempt = 1; ; attempt++) {
    try {
      await publishTasks(filePath, previous, contents)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= attempts || (code !== 'ENOENT' && code !== 'EPERM')) throw error
    }
  }
}

async function publishTasks(filePath: string, previous: Buffer | undefined, contents: Buffer) {
  // Revalidate the original after staging on every Windows sharing-violation retry.
  for (let attempt = 0; ; attempt++) {
    assertHeld()
    try {
      await replaceSnapshot({ filePath, previous, contents })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || attempt >= 5 ||
        !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error
      await delay(10 * (attempt + 1))
    }
  }
}
