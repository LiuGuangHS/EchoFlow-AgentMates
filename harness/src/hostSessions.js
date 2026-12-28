import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { cancelledFailure } from '@deepseek-ai/dsh-api-gateway/client'

// These failures are known to precede inbox insertion in the locked Host.
const preAdmissionErrors = new Set([
  'gateway/input-invalid', 'gateway/bad-request', 'session/attachment-invalid',
  'session/not-found', 'session/writer-held',
])

function queueAction(action) {
  if (action?.kind !== 'edit' || typeof action.text !== 'string' || 'content' in action) return action
  const { text, ...rest } = action
  return { ...rest, content: [{ type: 'text', text }] }
}

// The first caller owns the RPC. A duplicate can cancel only its wait.
async function waitForPrompt(promise, signal) {
  if (!signal) return promise
  const cancelled = Promise.withResolvers()
  const onAbort = () => cancelled.resolve(cancelledFailure('session/prompt', signal.reason))
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([promise, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** Remote calls resolve to { ok, value } or { ok: false, error }; the facade hands back the value or throws. */
function valueOf(result) {
  if (result?.ok === false) throw result.error
  return result.value
}

/**
 * Session facade over the mounted `remote.session` namespace. The browser-only
 * session-controller client cannot load under Node, so this supplies the small
 * surface the runtime driver needs: create, retain, and an event source fed by
 * the Host's follow stream.
 */
export function createHostSessions(remote) {
  const references = new Set()
  const known = new Set()

  // References to one native session share admission. The Host checks its inbox
  // before awaiting attachment validation, so it cannot see another pending RPC.
  const submissions = new Map()

  // Native RPCs have opaque IDs. A new view gets a new RPC ID even when
  // it is resubmitting the same product message. Never send that ID upstream.
  const submittedMessages = new Set()

  async function submitPrompt(request, signal, messageUuid) {
    if (signal?.aborted) return cancelledFailure('session/prompt', signal.reason)
    const key = JSON.stringify([request.sessionId, request.requestId])
    const previous = submissions.get(key)
    if (previous) {
      if (previous.request && !isDeepStrictEqual(previous.request, request)) {
        return { ok: false, error: new Error('dsh Host prompt requestId already in use for different input') }
      }
      return waitForPrompt(previous.promise, signal)
    }

    const productKey = messageUuid === undefined ? undefined : JSON.stringify([request.sessionId, messageUuid])
    if (productKey !== undefined) {
      if (submittedMessages.has(productKey)) {
        return { ok: false, error: new Error('dsh Host message already submitted; check the original turn') }
      }
      submittedMessages.add(productKey)
    }

    // Publish the shared result before calling a transport that can reenter.
    const { promise, resolve, reject } = Promise.withResolvers()
    const submission = { request, promise }
    submissions.set(key, submission)
    try {
      const result = await remote.session.prompt(request, signal)
      const refused = preAdmissionErrors.has(result.error?.code)
      if (refused && productKey !== undefined) submittedMessages.delete(productKey)
      if (refused || result.value?.accepted === true) submissions.delete(key)
      resolve(result)
    } catch (error) {
      reject(error)
    } finally {
      // After a lost reply or abort, retain the outcome until disposal and drop the request.
      submission.request = undefined
    }
    return promise
  }

  function retain(sessionId) {
    const entries = []
    const listeners = new Set()
    const abort = new AbortController()
    let released = false
    let settled = false
    let streamError
    let resolveReady
    let rejectReady
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    // A reference nobody awaits must not surface as an unhandled rejection.
    ready.catch(() => {})

    const notify = () => {
      for (const listener of [...listeners]) listener()
    }
    const eventSource = {
      getSnapshot: () => ({ entries, error: streamError }),
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
    const session = {
      sessionId,
      beginSubmission: () => ({ requestId: randomUUID(), abandon() {} }),
      prompt: (content, mode, signal, requestId, messageUuid) =>
        submitPrompt({ requestId: requestId ?? randomUUID(), sessionId, mode, content }, signal, messageUuid),
      updateQueue: (itemId, action) => remote.session.updateQueue({ sessionId, itemId, action: queueAction(action) }),
      cancel: () => remote.session.cancel({ sessionId }),
    }
    const binding = { session, eventSource }

    const stream = remote.session.follow({ address: { kind: 'session', sessionId } }, abort.signal)
    void (async () => {
      let failure = new Error('the Host closed the session stream')
      try {
        for await (const frame of stream) {
          if (frame.type === 'snapshot') {
            entries.splice(0, entries.length, ...frame.records)
            if (!settled) {
              settled = true
              resolveReady(binding)
            }
          } else if (frame.type === 'event') {
            entries.push(frame)
          } else {
            continue
          }
          notify()
        }
      } catch (error) {
        failure = error
      }
      if (released) return
      if (!settled) {
        settled = true
        rejectReady(failure)
      } else {
        streamError = new Error('dsh Host session stream ended', { cause: failure })
      }
      notify()
    })()

    const reference = {
      sessionId,
      binding,
      ready,
      release() {
        if (released) return
        released = true
        abort.abort()
        listeners.clear()
        references.delete(reference)
        if (!settled) {
          settled = true
          rejectReady(new Error('the session reference was released before it opened'))
        }
      },
    }
    references.add(reference)
    known.add(sessionId)
    return reference
  }

  return {
    // Synchronous view of the sessions this client created or retained.
    list: { getSnapshot: () => ({ items: [...known].map(sessionId => ({ sessionId })) }) },
    async create(options = {}) {
      const { sessionId } = valueOf(await remote.session.create(options))
      known.add(sessionId)
      return sessionId
    },
    retain,
    dispose() {
      for (const reference of [...references]) reference.release()
      submissions.clear()
      submittedMessages.clear()
    },
  }
}
