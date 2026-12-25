import { getApiUrl, getAuthToken } from '../../api/client'
import { connectionSignal } from '../../api/connectionLifetime'
import type { BrowserWindowTarget } from '../desktopHost/types'
import type { BrowserManualInput } from '../../../../src/server/services/browserPage'
import type { BrowserActivity, BrowserControl } from '../../../../src/server/services/browserUseService'

export type { BrowserActivity, BrowserManualInput }

export type BrowserTimeline = {
  events: BrowserActivity[]
  connected: boolean
  canControl: boolean
  canInput?: boolean
  canRejoin?: boolean
  reconnecting?: boolean
}

export type BrowserHold = { originalViewerId?: string; connection?: AbortSignal }

type Subscription = {
  viewerId?: string
  hold: BrowserHold
  canRejoin?: boolean
  expires: number
  lifetime: AbortSignal
  current?: BrowserActivity
  frame?: BrowserActivity
}

// Keep viewer credentials out of the event log, activity cards and archived frames.
const subscriptions = new WeakMap<AbortSignal, Subscription>()

export function sameBrowserPage(target: BrowserWindowTarget, item: BrowserActivity): boolean {
  return item?.hostId === target.hostId && item.sessionId === target.sessionId &&
    item.turnId === target.turnId && item.messageId === target.messageId && item.runId === target.runId &&
    item.tabId === target.tabId && item.driver === target.driver
}

function validEvent(target: BrowserWindowTarget, item: BrowserActivity) {
  if (!sameBrowserPage(target, item) || !Number.isSafeInteger(item.sequence) || !Number.isSafeInteger(item.revision) ||
      !['active', 'paused', 'closed'].includes(item.state)) return false
  if (item.image !== undefined && (typeof item.image !== 'string' || item.image.length > 4_194_304 ||
      !/^[A-Za-z0-9+/]+=*$/.test(item.image))) return false
  return !item.cursor || [item.cursor.x, item.cursor.y].every(value => Number.isFinite(value) && value >= 0 && value <= 1)
}

export function browserReplay(target: BrowserWindowTarget, events: readonly BrowserActivity[]): BrowserTimeline {
  const entries: BrowserActivity[] = []
  let bytes = 0
  let last = Infinity
  for (let index = events.length - 1; index >= 0 && entries.length < 256; index--) {
    const event = events[index]!
    if (!validEvent(target, event) || event.sequence >= last) continue
    bytes += event.image?.length ?? 0
    if (bytes > 8_388_608) break
    entries.push(event)
    last = event.sequence
  }
  return { events: entries.reverse(), connected: false, canControl: false }
}

function endpoint(target: BrowserWindowTarget) {
  const query = new URLSearchParams({ tabId: target.tabId, runId: target.runId })
  return getApiUrl('/api/sessions/' + encodeURIComponent(target.sessionId) + '/workspace/browser?' + query)
}

function headers(): Record<string, string> {
  const token = getAuthToken()
  return token ? { Authorization: 'Bearer ' + token } : {}
}

async function post(event: BrowserActivity, body: object, signal: AbortSignal) {
  signal.throwIfAborted()
  const response = await fetch(endpoint(event), {
    method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: event.revision, ...body }), signal, redirect: 'error',
  })
  signal.throwIfAborted()
  if (!response.ok) throw new Error('Browser control request rejected')
}

export async function controlBrowserTab(event: BrowserActivity, action: BrowserControl['action'] | 'rejoin', signal: AbortSignal) {
  const view = subscriptions.get(signal)
  if (view && (view.current !== event || Date.now() >= view.expires)) throw new Error('Stale browser control')
  if (action === 'rejoin') {
    if (!view?.canRejoin || !view.viewerId || !view.hold.originalViewerId) throw new Error('Stale browser hold')
    return post(event, { action, viewerId: view.viewerId, originalViewerId: view.hold.originalViewerId }, view.lifetime)
  }
  if (action === 'takeover' && view?.viewerId) view.hold.originalViewerId = view.viewerId
  return post(event, { action, viewerId: view?.viewerId }, view?.lifetime ?? signal)
}

export async function sendBrowserInput(event: BrowserActivity, input: BrowserManualInput, signal: AbortSignal) {
  const view = subscriptions.get(signal)
  if (!view || view.frame !== event || view.current !== event || Date.now() >= view.expires) throw new Error('Stale browser frame')
  view.frame = undefined
  return post(event, {
    action: 'input', viewerId: view.viewerId, documentId: event.documentId, sequence: event.sequence, input,
  }, view.lifetime)
}

export async function loadBrowserReplay(target: BrowserWindowTarget, signal: AbortSignal) {
  const connection = connectionSignal()
  const response = await fetch(endpoint(target) + '&replay=1', {
    signal, headers: headers(), redirect: 'error', cache: 'no-store',
  })
  if (!response.ok) throw new Error('Browser replay unavailable')
  const events = await response.json()
  connection.throwIfAborted()
  signal.throwIfAborted()
  return browserReplay(target, Array.isArray(events) ? events : [])
}

function backoff(signal: AbortSignal, delay: number) {
  if (signal.aborted) return
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, delay)
    signal.addEventListener('abort', finish, { once: true })
  })
}

export async function watchBrowserActivity(
  target: BrowserWindowTarget,
  owner: AbortSignal,
  update: (timeline: BrowserTimeline) => void,
  reconnect = false,
  hold: BrowserHold = {},
) {
  owner.throwIfAborted()
  const connection = connectionSignal()
  if (hold.connection !== connection) {
    hold.connection = connection
    hold.originalViewerId = undefined
  }
  const session = new AbortController()
  const lifetime = session.signal
  const stop = () => session.abort()
  owner.addEventListener('abort', stop)
  connection.addEventListener('abort', stop)
  let retries = 0
  let last = browserReplay(target, [])
  try {
    while (!lifetime.aborted) {
      const controller = new AbortController()
      const signal = controller.signal
      const abort = () => controller.abort()
      lifetime.addEventListener('abort', abort)
      const view: Subscription = { lifetime: signal, expires: 0, hold }
      if (reconnect) subscriptions.set(owner, view)
      let deadline: ReturnType<typeof setTimeout> | undefined
      const arm = () => {
        clearTimeout(deadline)
        view.expires = Date.now() + 6000
        deadline = setTimeout(() => controller.abort(), 6000)
      }
      arm()
      try {
        const terminal = await stream(target, owner, view, (timeline, fresh) => {
          if (signal.aborted) return
          if (fresh) {
            retries = 0
            arm()
          }
          last = timeline
          update(timeline)
        }, reconnect)
        if (terminal) return
      } catch (error) {
        if (!reconnect && !signal.aborted) {
          update(browserReplay(target, last.events))
          throw error
        }
      } finally {
        clearTimeout(deadline)
        lifetime.removeEventListener('abort', abort)
        controller.abort()
      }
      if (lifetime.aborted) return
      last = browserReplay(target, last.events)
      if (!reconnect || retries >= 4) {
        update(last)
        return
      }
      update({ ...last, reconnecting: true })
      await backoff(lifetime, 500 * 2 ** retries++)
    }
  } finally {
    owner.removeEventListener('abort', stop)
    connection.removeEventListener('abort', stop)
    if (connection.aborted && !owner.aborted) update(browserReplay(target, []))
  }
}

async function stream(
  target: BrowserWindowTarget,
  owner: AbortSignal,
  view: Subscription,
  update: (timeline: BrowserTimeline, fresh?: boolean) => void,
  reconnect: boolean,
) {
  const signal = view.lifetime
  const response = await fetch(endpoint(target), {
    signal, headers: { ...headers(), Accept: 'text/event-stream' }, redirect: 'error', cache: 'no-store',
  })
  if (!response.ok || !response.body) {
    if (response.status >= 400 && response.status < 500 && response.status !== 429) {
      update(browserReplay(target, []))
      if (reconnect) return true
    }
    throw new Error('Browser stream unavailable')
  }
  if (signal.aborted) return response.body.cancel()
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  let timeline = browserReplay(target, [])
  let allowed = false
  let ready = false
  let receivedHistory = false
  const stop = () => { void reader.cancel().catch(() => {}) }
  const publish = (fresh = false) => {
    if (signal.aborted) return
    const current = timeline.events[timeline.events.length - 1]
    if (fresh) ready = true
    if (reconnect && !ready && timeline.connected) {
      timeline.connected = false
      timeline.canControl = false
      timeline.reconnecting = true
    }
    view.current = timeline.canControl ? current : undefined
    view.frame = timeline.canInput ? current : undefined
    view.canRejoin = timeline.canRejoin
    update(timeline, fresh)
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read()
      if (done || signal.aborted) break
      pending += decoder.decode(value, { stream: true })
      let end: number
      while ((end = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, end)
        pending = pending.slice(end + 1)
        if (!line.startsWith('data: ')) continue
        const message = JSON.parse(line.slice(6))
        if (message.type === 'revoked') {
          timeline = browserReplay(target, [])
          publish()
          return true
        }
        if (message.type === 'history' && !receivedHistory && Array.isArray(message.events)) {
          if (message.events.some((item: BrowserActivity) => !sameBrowserPage(target, item))) {
            update(browserReplay(target, []))
            return true
          }
          timeline = browserReplay(target, message.events)
          const current = timeline.events[timeline.events.length - 1]
          receivedHistory = true
          allowed = message.canControl === true
          if (typeof message.viewerId === 'string' && message.viewerId) {
            view.viewerId = message.viewerId
            subscriptions.set(owner, view)
          }
          if (current?.state === 'closed') {
            publish()
            return true
          }
          timeline.connected = true
          timeline.canControl = allowed && current?.state === 'paused'
          publish()
          continue
        }
        if (!receivedHistory) throw new Error('Missing browser history')
        const last = timeline.events[timeline.events.length - 1]
        if (message.type === 'heartbeat') continue
        const event: BrowserActivity = message.event
        if (message.type === 'event' && !sameBrowserPage(target, event)) {
          update(browserReplay(target, []))
          return true
        }
        if (message.type !== 'event' || !validEvent(target, event) || (last && event.sequence !== last.sequence + 1)) {
          throw new Error('Discontinuous browser stream')
        }
        const fresh = event.action === 'frame' && !!event.image
        if (view.viewerId) allowed = message.canControl === true
        if (event.action === 'changed' || event.action === 'gap' || event.action === 'navigate') ready = false
        const controllable = event.state === 'paused' || fresh ||
          (event.revision === last?.revision && timeline.canControl && !['changed', 'gap'].includes(event.action))
        timeline = browserReplay(target, [...timeline.events, event])
        timeline.connected = event.state !== 'closed'
        timeline.canControl = allowed && timeline.connected && controllable
        if (view.viewerId && timeline.canControl && event.state === 'paused' && fresh &&
            Number.isSafeInteger(event.documentId) && message.canInput === true) timeline.canInput = true
        if (event.action === 'resume' || event.state === 'closed') view.hold.originalViewerId = undefined
        if (fresh && event.state === 'paused' && timeline.canControl && message.canRejoin === true &&
            view.viewerId && view.hold.originalViewerId && view.viewerId !== view.hold.originalViewerId) {
          timeline.canRejoin = true
        }
        publish(fresh)
        if (event.state === 'closed') return true
      }
      if (pending.length > 9_437_184) throw new Error('Browser frame exceeds limit')
    }
  } finally {
    signal.removeEventListener('abort', stop)
    view.current = undefined
    view.frame = undefined
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
