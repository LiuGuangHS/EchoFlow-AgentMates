import type { MobileActivity } from './dashboard'
import { phoneId } from './localRuntime'
import { notificationData, notificationEvents, type NotificationEvent, type NotificationRequestData } from './notifications'
import type { Preferences } from '../state/preferences'

type Snapshot = { hostId: string; activity: MobileActivity[] }
type Delivery = {
  permitted(): Promise<boolean>
  presented(): Promise<NotificationRequestData[]>
  dismiss(identifier: string): Promise<void>
  schedule(event: NotificationEvent): Promise<unknown>
}

/** Local notification transition state, independent of the native delivery API. */
export class NotificationFallback {
  private previous = new Map<string, MobileActivity[]>()
  private epoch = 0

  cancel() {
    this.epoch++
  }

  async observe(
    snapshot: Snapshot,
    pushStatus: string | undefined,
    preferences: Preferences,
    delivery: Delivery,
    now = new Date()
  ): Promise<void> {
    const epoch = ++this.epoch
    if (pushStatus === 'registered') {
      // Remote push owns these events, including an initial pending request.
      this.previous.set(snapshot.hostId, snapshot.activity)
      return
    }
    // Only the phone skips remote registration. A paired computer's missing
    // or failed registration still leaves delivery ownership unknown.
    const localOnly = snapshot.hostId === phoneId && pushStatus === undefined
    if (!localOnly && pushStatus !== 'notConfigured') return
    const prior = this.previous.get(snapshot.hostId) ?? null
    let events = notificationEvents(prior, snapshot.activity, preferences, now)
    // Android leaves the notification in the tray after an action button.
    // Reconcile against the phone's current requests, including after restart.
    const pending = localOnly ? new Map(snapshot.activity
      .filter(item => item.activityState === 'waiting')
      .map(item => [item.id, item.requestId ?? ''])) : null
    const resolved = (item: MobileActivity) =>
      item.activityState === 'waiting' && pending?.get(item.id) !== (item.requestId ?? '')
    if (pending && (!prior || prior.some(resolved))) {
      const presented = await delivery.presented().catch(() => [])
      if (epoch !== this.epoch) return
      for (const request of presented) {
        const data = notificationData(request)
        if (data?.hostId !== phoneId || data.eventType !== 'decision' || typeof data.sessionId !== 'string') continue
        if (pending.get(data.sessionId) !== (data.requestId ?? '')) {
          await delivery.dismiss(request.identifier).catch(() => {})
          if (epoch !== this.epoch) return
        } else {
          events = events.filter(event => event.kind !== 'decision' || event.sessionId !== data.sessionId)
        }
      }
    }
    if (events.length && (!await delivery.permitted() || epoch !== this.epoch)) return
    this.previous.set(snapshot.hostId, snapshot.activity)
    await Promise.all(events.map(event => delivery.schedule(event)))
  }
}
