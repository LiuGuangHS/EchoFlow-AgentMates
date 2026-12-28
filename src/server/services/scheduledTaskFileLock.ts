import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { lock, withLease } from '../../utils/lockfile.js'

// Local writers queue without consuming the retry budget for another process.
// Hold the sibling lease only for the canonical file's read/modify/publish cycle.
const writers = new Map<string, Promise<void>>()

export function withScheduledTaskFileLock<T>(file: string, operation: (file: string) => Promise<T>): Promise<T> {
  const previous = writers.get(file) ?? Promise.resolve()
  const result = previous.then(async () => {
    await mkdir(dirname(file), { recursive: true })
    return withLease(onCompromised => lock(file, {
      realpath: false,
      stale: 10_000,
      retries: { retries: 10, minTimeout: 25, maxTimeout: 250 },
      onCompromised,
    }), () => operation(file))
  })
  const settled = result.then(() => {}, () => {})
  writers.set(file, settled)
  void settled.then(() => {
    if (writers.get(file) === settled) writers.delete(file)
  })
  return result
}
