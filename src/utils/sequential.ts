import { withResolvers } from './withResolvers.js'

/**
 * Creates a sequential execution wrapper for async functions to prevent race conditions.
 * Ensures that concurrent calls to the wrapped function are executed one at a time
 * in the order they were received, while preserving the correct return values.
 *
 * This is useful for operations that must be performed sequentially, such as
 * file writes or database updates that could cause conflicts if executed concurrently.
 *
 * @param fn - The async function to wrap with sequential execution
 * @returns A wrapped version of the function that executes calls sequentially
 */
export function sequential<T extends unknown[], R>(
  fn: (...args: T) => Promise<R>,
): (...args: T) => Promise<R> {
  let tail: Promise<void> | undefined

  return async function (this: unknown, ...args: T): Promise<R> {
    // Each caller awaits its predecessor in its own async context. A shared
    // queue runner would also share the first caller's write lease.
    const previous = tail
    const turn = withResolvers<void>()
    tail = turn.promise
    try {
      if (previous) await previous
      return await fn.apply(this, args)
    } finally {
      if (tail === turn.promise) tail = undefined
      turn.resolve()
    }
  }
}
