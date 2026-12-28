import { dshHostCapabilities } from './capabilitySnapshot.js'
import { projectHostRecord, type HostRecord } from './hostProjection.js'
import {
  RuntimeBusyError,
  UnsupportedRuntimeCapabilityError,
  type InterruptResult,
  type RuntimeConnection,
  type RuntimeDriver,
  type RuntimeEvent,
  type RuntimeInstallation,
  type RuntimeProbe,
  type RuntimeSession,
  type RuntimeStartInput,
  type UserTurn,
} from './contract.js'
import { createEventStamper } from './eventStamp.js'

export type HostRemoteResult<T> = { value: T } | { error: unknown }

export type HostSessionLike = {
  readonly sessionId: string
  beginSubmission(input: { mode: 'queue' | 'steer'; text: string; attachments: unknown[] }): { requestId: string; abandon(): void }
  prompt(content: unknown[], mode: 'queue' | 'steer', signal?: AbortSignal, requestId?: string, messageUuid?: string): Promise<HostRemoteResult<{ accepted: true }>>
  updateQueue(itemId: string, action: unknown): Promise<HostRemoteResult<{ accepted: true }>>
  cancel(): Promise<HostRemoteResult<{ accepted: true }>>
}

export type HostSessionBinding = {
  session: HostSessionLike
  eventSource: {
    getSnapshot(): { entries: Array<{ type: string; event: HostRecord }>; error?: Error }
    subscribe(listener: () => void): () => void
  }
}

export type HostSessionReference = {
  sessionId: string
  binding: HostSessionBinding
  ready: Promise<HostSessionBinding>
  release(): void
}

export type HostClientLike = {
  sessions: {
    list: { getSnapshot(): { items: Array<{ sessionId: string }> } }
    create(options?: { cwd?: string; sessionId?: string }): Promise<string>
    retain(sessionId: string, options: { source: string }): HostSessionReference
  }
  close(): Promise<void>
}

export type DshHostDriverOptions = {
  connectHost: () => Promise<HostClientLike>
}

class HostOpenError extends Error {
  readonly openError: unknown

  constructor(message: string, openError: unknown) {
    super(message)
    this.name = 'HostOpenError'
    this.openError = openError
  }
}

function contentBlocks(turn: UserTurn): unknown[] {
  return [{ type: 'text', text: turn.text }, ...(turn.attachments ?? [])]
}

export function createDshHostDriver(options: DshHostDriverOptions): RuntimeDriver {
  return {
    engineId: 'dsh',
    driverId: 'dsh-host',
    async probe(_installation: RuntimeInstallation): Promise<RuntimeProbe> {
      return { ok: true, version: null, agentVersion: null, protocolVersion: null, error: null }
    },
    async start(input: RuntimeStartInput): Promise<RuntimeConnection> {
      const host = await options.connectHost()
      const opening = new Map<string, { cwd: string; nativeSessionId?: string; ready: Promise<HostSessionReference> }>()
      const views = new Map<HostSessionReference, number>()
      // The Host follow stream is per native session, not per view. Only
      // one foreground consumer may claim its next turn/end record.
      const activeTurns = new Map<string, RuntimeSession>()
      const sessions = new Set<RuntimeSession>()
      let closed = false

      function releaseView(reference: HostSessionReference) {
        const count = views.get(reference)
        if (count === undefined) return
        if (count > 1) {
          views.set(reference, count - 1)
          return
        }
        views.delete(reference)
        reference.release()
      }

      async function retain(sessionId: string, cwd: string, nativeSessionId?: string) {
        const existing = opening.get(sessionId)
        if (existing) {
          if (existing.cwd !== cwd || existing.nativeSessionId !== nativeSessionId) {
            throw new Error('dsh Host session is opening with a different binding')
          }
          return existing.ready
        }
        const ready = (async () => {
          const nativeId = nativeSessionId ?? await host.sessions.create({ cwd, sessionId })
          if (closed) throw new Error('dsh Host connection is closed')
          const reference = host.sessions.retain(nativeId, { source: 'echoflow-runtime' })
          // A close can interrupt follow() before the initial snapshot arrives.
          views.set(reference, 0)
          try {
            await reference.ready
            return reference
          } catch (error) {
            releaseView(reference)
            throw new HostOpenError(`dsh Host failed to open session ${nativeId}`, error)
          }
        })()
        opening.set(sessionId, { cwd, nativeSessionId, ready })
        try {
          return await ready
        } finally {
          opening.delete(sessionId)
        }
      }

      async function open(input: { sessionId: string; nativeSessionId?: string; cwd: string; runId: string }): Promise<RuntimeSession> {
        if (closed) throw new Error('dsh Host connection is closed')
        const reference = await retain(input.sessionId, input.cwd, input.nativeSessionId)
        if (closed) throw new Error('dsh Host connection is closed')
        views.set(reference, (views.get(reference) ?? 0) + 1)
        const nativeSessionId = reference.sessionId
        const sessionId = input.sessionId
        const capabilities = dshHostCapabilities()
        const eventStamp = createEventStamper({ sessionId, runId: input.runId })
        let dispatched = false
        let released = false
        let cancelRequested = false
        let unsubscribe: (() => void) | undefined
        let stopEngineListener: (() => void) | undefined
        const wakeEvents = new Set<() => void>()

        const source = reference.binding.eventSource
        const recordKey = (record: HostRecord) => `${String(record.eventId ?? record.type)}:${record.seq}:${record.time ?? ''}`
        const readProjected = (state: { cursor: number; seen: Set<string> }) => {
          const snapshot = source.getSnapshot()
          const projected: RuntimeEvent[] = []
          for (const entry of snapshot.entries.slice(state.cursor)) {
            state.cursor += 1
            const key = recordKey(entry.event)
            if (state.seen.has(key)) continue
            state.seen.add(key)
            for (const body of projectHostRecord(entry.event)) projected.push(eventStamp(body))
            if (entry.event.type === 'turn/end') break
          }
          return projected
        }

        const waitForEvents = () => new Promise<void>(resolve => {
          wakeEvents.add(resolve)
        })

        const notifyEvents = () => {
          for (const resolve of wakeEvents) resolve()
          wakeEvents.clear()
        }

        const session: RuntimeSession = {
          nativeSessionId,
          capabilities,
          async *send(turn: UserTurn) {
            if (released) throw new Error('dsh Host session is closed')
            if (activeTurns.has(nativeSessionId)) throw new RuntimeBusyError()
            const initial = source.getSnapshot()
            if (initial.error) throw initial.error
            const sendState = {
              cursor: initial.entries.length,
              seen: new Set<string>(),
            }
            activeTurns.set(nativeSessionId, session)
            dispatched = false
            cancelRequested = false
            const controller = new AbortController()
            let handle: ReturnType<HostSessionLike['beginSubmission']> | undefined
            let promptDone = false
            try {
              yield eventStamp({ kind: 'session.state', state: 'running' }, 'echoflow')
              let failure: unknown = null
              void (async () => {
                try {
                  if (cancelRequested || released || source.getSnapshot().error) return
                  handle = reference.binding.session.beginSubmission({ mode: 'queue', text: turn.text, attachments: [] })
                  dispatched = true
                  const result = await reference.binding.session.prompt(
                    contentBlocks(turn), 'queue', controller.signal, handle.requestId, turn.messageUuid,
                  )
                  if ('error' in result) failure = result.error ?? new Error('dsh Host prompt failed')
                } catch (error) {
                  failure = error ?? new Error('dsh Host prompt failed')
                } finally {
                  promptDone = true
                  notifyEvents()
                }
              })()
              // prompt() only acknowledges the inbox; the turn ends on the Host's turn/end record.
              while (true) {
                const events = released ? [] : readProjected(sendState)
                if (events.length) {
                  const completed = events.some(event => event.kind === 'turn.completed')
                  if (completed) dispatched = false
                  yield* events
                  // An observed turn/end wins over a concurrent RPC failure or close.
                  if (completed) break
                  if (!cancelRequested && !released) continue
                }
                if (released) {
                  yield eventStamp({ kind: 'turn.completed', reason: 'error', native: new Error('dsh Host session closed') })
                  break
                }
                if (cancelRequested) {
                  yield eventStamp({ kind: 'turn.completed', reason: 'cancelled', native: null })
                  break
                }
                const error = failure ?? source.getSnapshot().error
                if (error !== undefined) {
                  if (promptDone) handle?.abandon()
                  yield eventStamp({ kind: 'diagnostic', level: 'error', code: 'host.prompt_failed', message: String(error), native: error })
                  yield eventStamp({ kind: 'turn.completed', reason: 'error', native: error })
                  break
                }
                await waitForEvents()
              }
              yield eventStamp({ kind: 'session.state', state: 'idle' }, 'echoflow')
            } finally {
              if (!promptDone) {
                controller.abort()
                handle?.abandon()
              }
              if (activeTurns.get(nativeSessionId) === session) activeTurns.delete(nativeSessionId)
            }
          },
          onEngineTurn(listener) {
            if (released) throw new Error('dsh Host session is closed')
            if (stopEngineListener) throw new Error('an engine turn listener is already registered')
            let stopped = false
            // The listener observes future engine turns. Existing Host records
            // belong to earlier turns and must not be replayed on registration.
            const state = { cursor: source.getSnapshot().entries.length, seen: new Set<string>() }
            const deliver = async () => {
              while (!stopped && !released) {
                const first = readProjected(state)
                if (!first.length) {
                  if (source.getSnapshot().error) return
                  await waitForEvents()
                  continue
                }
                async function* turn() {
                  let batch = first
                  while (!stopped && !released) {
                    for (const event of batch) {
                      if (stopped || released) return
                      yield event
                      if (event.kind === 'turn.completed') return
                    }
                    batch = readProjected(state)
                    if (!batch.length) {
                      const error = source.getSnapshot().error
                      if (error) {
                        yield eventStamp({ kind: 'turn.completed', reason: 'error', native: error })
                        return
                      }
                      await waitForEvents()
                    }
                  }
                }
                await listener(turn())
              }
            }
            const stop = () => {
              if (stopped) return
              stopped = true
              stopEngineListener = undefined
              notifyEvents()
            }
            stopEngineListener = stop
            void deliver().then(stop, stop)
            return stop
          },
          async respondApproval() {
            throw new UnsupportedRuntimeCapabilityError('approval.tool')
          },
          async updateQueue(itemId, action) {
            if (released) throw new Error('dsh Host session is closed')
            const result = await reference.binding.session.updateQueue(itemId, action)
            if ('error' in result) throw result.error
          },
          async interrupt(): Promise<InterruptResult> {
            if (activeTurns.get(nativeSessionId) !== session) return { status: 'not-running', forcedTerminate: false }
            cancelRequested = true
            notifyEvents()
            if (!dispatched) return { status: 'cancelled', forcedTerminate: false }
            const result = await reference.binding.session.cancel()
            if ('error' in result) return { status: 'cancelling', residualWork: ['prompt'], forcedTerminate: false }
            return { status: 'cancelled', forcedTerminate: false }
          },
          async close() {
            if (released) return
            released = true
            stopEngineListener?.()
            notifyEvents()
            unsubscribe?.()
            unsubscribe = undefined
            if (activeTurns.get(nativeSessionId) === session) activeTurns.delete(nativeSessionId)
            releaseView(reference)
            sessions.delete(session)
          },
        }
        unsubscribe = source.subscribe(notifyEvents)
        sessions.add(session)
        return session
      }

      return {
        capabilities: dshHostCapabilities(),
        async openSession(sessionInput) {
          if (sessionInput.model !== undefined) throw new UnsupportedRuntimeCapabilityError('config.model')
          if (sessionInput.reasoningEffort !== undefined) throw new UnsupportedRuntimeCapabilityError('config.reasoningEffort')
          const server = sessionInput.mcpServers?.[0]
          if (server) throw new UnsupportedRuntimeCapabilityError(server.kind === 'http' ? 'extensions.mcpHttp' : 'extensions.mcpStdio')
          return open({ ...sessionInput, nativeSessionId: undefined, runId: input.runId })
        },
        async resumeSession(sessionInput) {
          if (!sessionInput.nativeSessionId) throw new Error('dsh Host resume requires a native session ID')
          return open({ ...sessionInput, runId: input.runId })
        },
        async *listSessions() {
          for (const item of host.sessions.list.getSnapshot().items) yield { nativeSessionId: item.sessionId }
        },
        async close() {
          if (closed) return
          closed = true
          for (const session of [...sessions]) await session.close()
          for (const reference of views.keys()) releaseView(reference)
          await host.close()
        },
        onExit() {
          return () => {}
        },
      }
    },
  }
}
