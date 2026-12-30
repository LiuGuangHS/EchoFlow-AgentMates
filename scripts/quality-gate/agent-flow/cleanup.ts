export type Cleanup = () => void | Promise<void>

/** Release every resource in order, preserving the scenario's original failure. */
export async function withCleanup<T>(run: () => Promise<T>, ...cleanup: Cleanup[]): Promise<T> {
  const errors: unknown[] = []
  let result: T
  try {
    result = await run()
  } finally {
    for (const close of cleanup) {
      try {
        await close()
      } catch (error) {
        errors.push(error)
      }
    }
  }
  // A failed run has already thrown. Otherwise report the first shutdown failure.
  if (errors.length) throw errors[0]
  return result
}
