/** A transport can still return a body after losing the race with cancellation. */
export async function readQrJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {})
    signal.throwIfAborted()
  }
  return response.json().catch(() => null)
}

type Attempt<Session, Start> = {
  controller: AbortController
  starting?: Promise<Start>
  session?: Session
  polling?: boolean
}

/** One registry per platform. Reserve a key before requesting its QR code so
 * unbind also revokes requests that have not returned a key to the UI yet. */
export class QrSessions<Session extends { expiresAt: number }, Start, Result extends object> {
  private readonly attempts = new Map<string, Attempt<Session, Start>>()

  constructor(
    private readonly notStarted: Result,
    private readonly waiting: (session: Session) => Result,
  ) {}

  private lookup(key: string): Attempt<Session, Start> | undefined {
    const attempt = this.attempts.get(key)
    if (attempt?.session && Date.now() >= attempt.session.expiresAt) {
      this.cancel(key)
      return undefined
    }
    return attempt
  }

  async start(
    key: string,
    create: (signal: AbortSignal) => Promise<{ session: Session; result: Start }>,
    reuse?: (session: Session) => Start,
  ): Promise<Start> {
    const now = Date.now()
    for (const [id, attempt] of this.attempts) {
      if (attempt.session && now >= attempt.session.expiresAt) this.cancel(id)
    }
    const previous = this.attempts.get(key)
    if (reuse && previous?.starting) {
      const result = await previous.starting
      previous.controller.signal.throwIfAborted()
      return result
    }
    if (reuse && previous?.session) return reuse(previous.session)

    const attempt: Attempt<Session, Start> = { controller: new AbortController() }
    this.attempts.set(key, attempt)
    previous?.controller.abort()
    try {
      attempt.starting = create(attempt.controller.signal).then(({ session, result }) => {
        attempt.controller.signal.throwIfAborted()
        attempt.session = session
        return result
      })
      const result = await attempt.starting
      attempt.controller.signal.throwIfAborted()
      return result
    } catch (error) {
      if (this.attempts.get(key) === attempt) this.attempts.delete(key)
      throw error
    } finally {
      delete attempt.starting
    }
  }

  current(key: string): Readonly<Session> | undefined {
    return this.lookup(key)?.session
  }

  /** Callback-driven connectors already have their result. Consume it before
   * returning so the caller can queue the config write without yielding. */
  pollSync(key: string, terminal: (session: Session) => Result | undefined, waiting = this.waiting): Result {
    const session = this.lookup(key)?.session
    if (!session) return { ...this.notStarted }
    const result = terminal(session)
    if (!result) return waiting(session)
    this.cancel(key)
    return result
  }

  async poll(
    key: string,
    request: (session: Session, signal: AbortSignal) => Promise<Result | undefined>,
    onTerminal: (result: Result) => Promise<void> | undefined,
  ): Promise<Result> {
    const attempt = this.lookup(key)
    if (!attempt?.session) return { ...this.notStarted }
    const { session, controller } = attempt
    if (attempt.polling) return this.waiting(session)

    attempt.polling = true
    try {
      const result = await request(session, controller.signal)
      if (this.lookup(key) !== attempt) return { ...this.notStarted }
      if (!result) return this.waiting(session)

      // Consume exactly once. Queue any config write in the same synchronous
      // step, before a later unbind can enqueue its own write.
      this.attempts.delete(key)
      await onTerminal(result)
      return result
    } catch (error) {
      if (controller.signal.aborted) return { ...this.notStarted }
      throw error
    } finally {
      attempt.polling = false
    }
  }

  cancel(key: string): void {
    const attempt = this.attempts.get(key)
    this.attempts.delete(key)
    attempt?.controller.abort()
  }

  cancelAll(): void {
    const pending = [...this.attempts.values()]
    this.attempts.clear()
    for (const attempt of pending) attempt.controller.abort()
  }
}
