import type { MobileActivity } from './dashboard'
import { phoneId } from './localRuntime'
import {
  notificationData,
  notificationEvents,
  notificationIdentity,
  type NotificationEvent,
  type NotificationRequestData,
} from './notifications'
import type { Preferences } from '../state/preferences'

type Snapshot = { hostId: string; activity: MobileActivity[] }
type Delivery = {
  permitted(): Promise<boolean>
  presented(): Promise<NotificationRequestData[]>
  dismiss(identifier: string): Promise<void>
  /** The bridge returns false for explicit refusals. Native adapters can also throw a coded error. */
  schedule(event: NotificationEvent): Promise<unknown>
}

/** Local notification transition state, independent of the native delivery API. */
export class NotificationFallback {
  private previous = new Map<string, { activity: MobileActivity[]; seen: Set<string> }>()
  private activeHost?: string
  private dismissed = new Set<string>()
  private attempts = new Map<string, { startedAt?: number; refused: boolean }>()
  private legacyFailure = 0
  private epoch = 0

  cancel() {
    this.epoch++
  }

  suspend() {
    this.cancel()
    this.attempts.clear()
    this.dismissed.clear()
  }

  async observe(
    snapshot: Snapshot,
    pushStatus: string | undefined,
    preferences: Preferences,
    delivery: Delivery,
    now = new Date()
  ): Promise<void> {
    // Only the phone skips remote registration. A paired computer's missing
    // or failed registration still leaves delivery ownership unknown.
    const localOnly = snapshot.hostId === phoneId && pushStatus === undefined
    const local = localOnly || pushStatus === 'notConfigured'
    const epoch = ++this.epoch
    if (!local || this.activeHost !== snapshot.hostId) this.attempts.clear()
    if (!localOnly) this.dismissed.clear()
    this.activeHost = snapshot.hostId
    if (!local && pushStatus !== 'registered') return
    const previous = this.previous.get(snapshot.hostId)
    const seen = previous?.seen ?? new Set<string>()
    const rows = new Map(snapshot.activity.map(item => [item.id, item]))
    const activity = [...rows.values()]
    // A missing row or a stale poll must not revive a remote, silenced or historical event.
    const baseline = () => {
      for (const item of activity) {
        const key = notificationIdentity(item)
        if (key) seen.add(key)
      }
      this.previous.set(snapshot.hostId, { activity, seen })
    }
    if (!local) {
      baseline()
      return
    }
    const prior = previous?.activity ?? null
    // Rebuild retries from the current preview, notification preferences and quiet hours.
    const candidates = notificationEvents(prior, activity, preferences, now, this.attempts)
    const current = new Set(candidates.map(event => event.key))
    for (const key of this.attempts.keys()) {
      if (!current.has(key)) this.attempts.delete(key)
    }
    let events = candidates.filter(event =>
      !seen.has(event.key) || this.attempts.get(event.key)?.refused
    )
    // Android leaves the notification in the tray after an action button.
    // Reconcile against the phone's current requests, including after restart.
    const matches = (id: string, requestId: unknown, instance: unknown) => {
      const row = rows.get(id)
      return row?.activityState === 'waiting' && (row.requestId ?? '') === (requestId ?? '') &&
        row.requestInstanceId === instance
    }
    // Native presentation can lag both the scheduling receipt and the resolving poll.
    if (localOnly) {
      const presented = await delivery.presented().catch(() => [])
      if (epoch !== this.epoch) return
      const dismissed = new Set<string>()
      for (const request of presented) {
        const data = notificationData(request)
        if (data?.hostId !== phoneId || data.eventType !== 'decision' || typeof data.sessionId !== 'string') continue
        if (!matches(data.sessionId, data.requestId, data.requestInstanceId)) {
          // The OS may still report the same entry after acknowledging dismissal.
          const key = JSON.stringify([request.identifier, data.sessionId, data.requestId, data.requestInstanceId])
          if (this.dismissed.has(key)) dismissed.add(key)
          else await delivery.dismiss(request.identifier).then(() => dismissed.add(key), () => {})
          if (epoch !== this.epoch) return
        } else {
          events = events.filter(event => {
            if (event.kind !== 'decision' || event.sessionId !== data.sessionId) return true
            this.attempts.delete(event.key)
            return false
          })
        }
      }
      this.dismissed = dismissed
    }
    if (events.length && (!await delivery.permitted() || epoch !== this.epoch)) return
    baseline()
    if (!events.length) return
    await Promise.all(events.map(async event => {
      const row = rows.get(event.sessionId)!
      const key = notificationIdentity(row)
      if (!key) {
        // Older hosts can prove a transition but cannot identify it on a later poll.
        if (row.activityState === 'failed') {
          this.legacyFailure++
          if (this.legacyFailure > 1) event.key += `:transition-${this.legacyFailure}`
        }
        await delivery.schedule(event)
        return
      }
      // Reserve before native work. Late replies can only update their own attempt.
      const attempt = { startedAt: row.startedAt, refused: false }
      this.attempts.set(key, attempt)
      try {
        attempt.refused = await delivery.schedule(event) === false
      } catch (error) {
        // A lost native receipt may already have produced a visible notification.
        const code = (error as { code?: string } | null)?.code
        attempt.refused = code === 'ERR_NOTIFICATIONS_FAILED_TO_SCHEDULE' || code === 'ERR_UNAVAILABLE'
        throw error
      } finally {
        if (!attempt.refused && this.attempts.get(key) === attempt) this.attempts.delete(key)
      }
    }))
  }
}
