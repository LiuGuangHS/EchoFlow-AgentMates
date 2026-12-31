import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { getEchoFlowInternalDir } from '../../utils/echoFlowConfigRoot.js'
import { decodeJsonText, parseStoredJson, preserveStoredNumber } from '../../utils/jsonRead.js'
import { lockDirectoryGuard, lockSync } from '../../utils/lockfile.js'
import { CURRENT_NOTIFICATION_CHANNELS, LEGACY_NOTIFICATION_CHANNELS, LEGACY_PERSISTED_TAGS } from '../../shared/brandCompatibility.js'
import type { ScheduledRunNotice } from '../../shared/taskSchedule.js'
import { PRODUCT_NAME } from '../../utils/productIdentity.generated.js'
import { PushDeliveryRejectedError, type PushTransport, type MobilePushPlatform, type MobilePushProvider, type PushDelivery, type PulledNotification } from './mobilePushTransport.js'
import type { MobileSessionActivity } from './mobileSessionActivity.js'

export type MobileActivity = MobileSessionActivity
export type PushDeliveryOptions = { channels?: 'split'; timeSensitive?: boolean; liveActivity?: 'running' | 'decisions'; showCommand?: boolean }
export type PushInput = { platform: MobilePushPlatform; provider?: MobilePushProvider; token: string; deviceToken?: string; hostId: string; hostName?: string; kind?: 'notification' | 'liveActivity'; sessionId?: string; activityId?: string; name?: string; preferences: { decisions: boolean; completed: boolean; errors: boolean }; delivery?: PushDeliveryOptions; quietHours: { enabled: boolean; start: string; end: string }; timeZone: string }
export type PushOwner = { remoteDeviceId?: string; remoteDeviceExpiresAt?: number }
type Registration = Omit<PushInput, 'token' | 'deviceToken'> & { id: string; kind: 'notification' | 'liveActivity'; tokenHash: string; parentDeviceTokenHash: string; encryptedToken: string; owner: string; expiresAt: number }
/** `pull`: phones that pull from this computer; `relay`: Expo and this computer's own APNs / FCM. */
type Lane = 'pull' | 'relay'
type Retry = { attempts: number; nextAt: number }
type ScheduledRetry = Retry & { status: ScheduledRunNotice['status'] }
type ScheduledResults = Map<string, ScheduledRunNotice & { sessionId: string }>
type PushHistory = {
  sessions: Map<string, MobileActivity>
  scheduled?: {
    since: { completed: number; errors: number }
    seen: Map<string, number>
    retries: Map<string, ScheduledRetry>
  }
}
type Stored = Record<string, unknown> & { version: 1; registrations: Registration[] }
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const safeString = (value: unknown, max: number) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f]/.test(value)
const inputKeys = ['platform', 'provider', 'token', 'deviceToken', 'hostId', 'hostName', 'kind', 'sessionId', 'activityId', 'name', 'preferences', 'delivery', 'quietHours', 'timeZone']
// Expo's own check is prefix + closing bracket; whitespace and controls never belong in a header-free JSON token.
const EXPO_TOKEN = /^Expo(?:nent)?PushToken\[[^\s\]\u0000-\u001f]{1,256}\]$/
// The phone's own random secret for pulling from this computer (32 bytes, base64url).
const DESKTOP_TOKEN = /^[A-Za-z0-9_-]{43,128}$/
const validToken = (platform: unknown, provider: unknown, token: unknown) => typeof token === 'string' && (
  provider === 'expo' ? EXPO_TOKEN.test(token)
    : provider === 'desktop' ? DESKTOP_TOKEN.test(token)
      : provider === undefined && (platform === 'ios' ? /^[a-fA-F0-9]{64,512}$/ : /^[A-Za-z0-9_:\-]{32,4096}$/).test(token))
const deliveryKeys = ['channels', 'timeSensitive', 'liveActivity', 'showCommand']
const validDelivery = (value: unknown) => record(value) && Object.keys(value).every(key => deliveryKeys.includes(key)) &&
  (value.channels === undefined || value.channels === 'split') && (value.timeSensitive === undefined || typeof value.timeSensitive === 'boolean') &&
  (value.liveActivity === undefined || value.liveActivity === 'running' || value.liveActivity === 'decisions') && (value.showCommand === undefined || typeof value.showCommand === 'boolean')
const androidChannel = (delivery: PushDeliveryOptions | undefined, event: 'decision' | 'completed' | 'error') => delivery?.channels === 'split' ? event === 'decision' ? CURRENT_NOTIFICATION_CHANNELS.decisions : event === 'completed' ? CURRENT_NOTIFICATION_CHANNELS.completed : CURRENT_NOTIFICATION_CHANNELS.errors : LEGACY_NOTIFICATION_CHANNELS.default
const time = (value: unknown) => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
type Alert = { title: string; body: string; category: string; channel: string; timeSensitive: boolean; data: Record<string, string> }
/** One alert, in the wire format of the registration's provider. */
function alertPayload(row: Pick<Registration, 'platform' | 'provider'>, alert: Alert): Record<string, unknown> {
  const { title, category, channel, data } = alert
  // Expo and APNs both cap the whole payload at 4 KB.
  const body = alert.body.slice(0, 1000)
  if (row.provider === 'expo') return { title, body, data, categoryId: category, sound: 'default', priority: 'high', ttl: 300, ...(row.platform === 'ios' ? alert.timeSensitive ? { interruptionLevel: 'time-sensitive' } : {} : { channelId: channel }) }
  if (row.provider === 'desktop') return { title, body, data, category, channelId: channel }
  if (row.platform === 'ios') return { aps: { alert: { title, body }, sound: 'default', category, ...(alert.timeSensitive ? { 'interruption-level': 'time-sensitive' } : {}) }, ...data }
  return { notification: { title, body }, data, android: { priority: 'high', notification: { channel_id: channel } } }
}

// Persisted registrations contain hashes and encrypted data in place of device tokens.
function validPushMetadata(value: Record<string, unknown>): boolean {
  if (value.platform !== 'ios' && value.platform !== 'android') return false
  if (value.provider !== undefined && value.provider !== 'expo' && value.provider !== 'desktop') return false
  if (value.provider === 'desktop' && value.platform !== 'android') return false
  if (!safeString(value.hostId, 128) || value.hostName !== undefined && !safeString(value.hostName, 128)) return false
  if (value.kind !== undefined && value.kind !== 'notification' && value.kind !== 'liveActivity') return false
  // ActivityKit tokens only work with this computer's own APNs signature.
  if (value.kind === 'liveActivity' && (value.platform !== 'ios' || value.provider !== undefined || value.name !== 'AgentMatesTaskActivity' && value.name !== LEGACY_PERSISTED_TAGS.taskActivityName || !safeString(value.sessionId, 128) || !safeString(value.activityId, 256))) return false
  if (!record(value.preferences) || Object.keys(value.preferences).length !== 3 || !['decisions', 'completed', 'errors'].every(key => typeof value.preferences![key] === 'boolean')) return false
  if (value.delivery !== undefined && !validDelivery(value.delivery)) return false
  if (!record(value.quietHours) || Object.keys(value.quietHours).length !== 3 || typeof value.quietHours.enabled !== 'boolean' || !time(value.quietHours.start) || !time(value.quietHours.end)) return false
  if (!safeString(value.timeZone, 80)) return false
  try { new Intl.DateTimeFormat('en-US', { timeZone: value.timeZone as string }).format() } catch { return false }
  return true
}

export function validatePushInput(value: unknown): value is PushInput {
  if (!record(value) || Object.keys(value).some(key => !inputKeys.includes(key))) return false
  if (!validToken(value.platform, value.provider, value.token)) return false
  if (value.deviceToken !== undefined && (typeof value.deviceToken !== 'string' || !/^[a-fA-F0-9]{64,512}$/.test(value.deviceToken))) return false
  if (value.kind === 'liveActivity' && value.deviceToken === undefined) return false
  return validPushMetadata(value)
}

function isStoredRegistration(row: unknown): row is Registration {
  return record(row) && safeString(row.id, 128) && safeString(row.owner, 256)
    && typeof row.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(row.tokenHash)
    && typeof row.encryptedToken === 'string' && Number.isFinite(row.expiresAt)
    && validPushMetadata(row)
}

/** Empty v0 installs had no registrations; unknown extensions survive future writes. */
export function migrateMobilePushStore(value: unknown): Stored {
  const previous = record(value) ? value : {}
  if (previous.version !== undefined && previous.version !== 0 && previous.version !== 1) {
    throw new Error('Unsupported mobile push store version')
  }
  const registrations = previous.version === 1 && Array.isArray(previous.registrations)
    ? previous.registrations.filter(isStoredRegistration)
    : []
  return { ...previous, version: 1, registrations: registrations.map(row => ({ ...row, parentDeviceTokenHash: typeof row.parentDeviceTokenHash === 'string' && /^[a-f0-9]{64}$/.test(row.parentDeviceTokenHash) ? row.parentDeviceTokenHash : row.tokenHash })) }
}
export function inQuietHours(input: Pick<PushInput, 'quietHours' | 'timeZone'>, now: number) {
  if (!input.quietHours.enabled) return false
  const current = new Intl.DateTimeFormat('en-GB', { timeZone: input.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(now))
  const { start, end } = input.quietHours
  return start === end || (start < end ? current >= start && current < end : current >= start || current < end)
}
// A LAN pull token already identifies its owner. Two remote pairings can use
// the same token, so their in-memory queues and ACKs need separate keys.
function remoteQueue(row: Registration) {
  return row.provider === 'desktop' && row.owner.startsWith('remote:') ? `remote:${row.id}` : undefined
}
function allowedOnPull(row: Registration, payload: Record<string, unknown>, quiet: boolean) {
  const data = payload.data
  if (!record(data) || data.hostId !== row.hostId) return false
  if (data.eventType === 'test' || data.eventType === 'host_address') return true
  if (quiet) return false
  if (data.eventType === 'decision') return row.preferences.decisions
  if (data.eventType === 'completed') return row.preferences.completed
  return data.eventType === 'error' && row.preferences.errors
}
function hasSuccessfulCompletion(activity: MobileActivity) {
  return (activity.activityState === 'idle' || activity.activityState === 'review') &&
    activity.terminalOutcome === 'completed' && typeof activity.completedAt === 'number' &&
    Number.isFinite(activity.completedAt) && activity.completedAt > 0
}
function scheduledResults(activities: MobileActivity[]): ScheduledResults {
  const results: ScheduledResults = new Map()
  for (const { id: sessionId, scheduledRuns } of activities) {
    if (!safeString(sessionId, 200) || !Array.isArray(scheduledRuns)) continue
    for (const run of scheduledRuns) {
      if (typeof run?.runId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(run.runId)) continue
      const { runId, completedAt, status, notify } = run
      if (!Number.isSafeInteger(completedAt) || completedAt <= 0 || typeof notify !== 'boolean'
        || !['completed', 'failed', 'timeout'].includes(status)) continue
      // A run ID cannot contain a colon. A silent copy always wins a duplicate.
      const key = `${sessionId}:${runId}`
      if (!results.has(key) || !notify) results.set(key, { sessionId, runId, completedAt, status, notify })
    }
  }
  return results
}
export function pushEvent(previous: MobileActivity | undefined, current: MobileActivity): 'decision' | 'completed' | 'error' | undefined {
  if (current.activityState === 'waiting' && (!previous || previous.activityState !== 'waiting' ||
      previous.requestId !== current.requestId ||
      (current.requestInstanceId && previous.requestInstanceId !== current.requestInstanceId))) return 'decision'
  if (current.activityState === 'running' && current.stalled && !previous?.stalled) return 'error'
  if (current.scheduledResult === true) return undefined
  if (current.activityState === 'failed' && previous && previous.activityState !== 'failed') return 'error'
  if (previous && hasSuccessfulCompletion(current) &&
    (!hasSuccessfulCompletion(previous) || previous.completedAt !== current.completedAt)) return 'completed'
  return undefined
}

export class MobilePushService {
  private address?: { url: string; issuedAt: number; pending: Map<Registration, number> }
  private readonly addressSends = new Set<Promise<void>>()
  private stored?: Stored
  private contents?: Buffer
  private key?: Buffer
  private previous = new Map<string, PushHistory>()
  private liveDeliveredAt = new Map<string, number>()
  private retries = new Map<string, Retry & { signature: string; event: 'decision' | 'completed' | 'error' | 'activity' }>()
  private timer?: ReturnType<typeof setInterval>
  /** One in-flight pass per lane; see `tick`. */
  private lanes: Record<Lane, { ticking: boolean; done?: Promise<void>; finish?: () => void }> = { pull: { ticking: false }, relay: { ticking: false } }
  private generation = 0
  private remoteActive: (id: string) => boolean = () => false
  private remotePaired: (id: string) => boolean = () => false
  private lastError?: string
  /** The latest Expo send failed; the phones relying on it are told, cleared by the next success. */
  private expoError?: string
  private readonly file: string
  constructor(private deps: { transport: PushTransport; pull?: (token: string, ack: string | undefined, signal: AbortSignal) => Promise<PulledNotification[]>; activities(): MobileActivity[] | Promise<MobileActivity[]>; summary(id: string): Promise<{ title?: string } | null>; directory?: string; now?: () => number }) {
    this.file = path.join(deps.directory ?? getEchoFlowInternalDir(), 'mobile-push.json')
  }
  private signature(activity: MobileActivity, kind: Registration['kind']) {
    const scheduledResult = kind === 'notification' && activity.scheduledResult === true
      && (activity.activityState === 'failed' || hasSuccessfulCompletion(activity))
    return JSON.stringify([activity.activityState, activity.requestId, activity.requestInstanceId,
      Boolean(activity.stalled), activity.terminalOutcome, activity.completedAt, scheduledResult])
  }
  private now() { return this.deps.now?.() ?? Date.now() }
  /**
   * `platforms`: this computer signs APNs / FCM itself. `providers`: relays that need
   * no local credentials. `relayErrors.expo`: why the last Expo send failed, if it did.
   */
  status() {
    const platforms = { ios: this.deps.transport.configured('ios'), android: this.deps.transport.configured('android') }
    const providers = { expo: this.deps.transport.configured('ios', 'expo'), desktop: !!this.deps.pull && this.deps.transport.configured('android', 'desktop') }
    return { platforms, providers, status: platforms.ios || platforms.android || providers.expo || providers.desktop ? 'configured' : 'notConfigured', ...(this.lastError ? { error: this.lastError } : {}), ...(this.expoError ? { relayErrors: { expo: this.expoError } } : {}) }
  }
  private recordExpo(row: Pick<Registration, 'provider'>, error?: unknown) {
    if (row.provider !== 'expo') return
    if (error === undefined) { this.expoError = undefined; return }
    // This legacy text is for display only. The transport marks confirmed rejections.
    const detail = error instanceof Error ? /^Expo push rejected delivery \((.+)\)$/.exec(error.message)?.[1] : undefined
    this.expoError = detail ? `Expo 推送服务拒绝了发送（${detail}）` : '电脑连不上 Expo 推送服务（exp.host）'
  }
  private configured(row: Pick<PushInput, 'platform' | 'provider'>) { return row.provider === 'desktop' ? !!this.deps.pull && this.deps.transport.configured(row.platform, 'desktop') : this.deps.transport.configured(row.platform, row.provider) }
  private readContents() {
    try {
      return readFileSync(this.file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw new Error('Mobile push store is unavailable')
    }
  }
  private load() {
    const contents = this.readContents()
    if (this.stored && isDeepStrictEqual(contents, this.contents)) return
    let stored: unknown = {}
    if (contents) {
      try {
        stored = parseStoredJson(decodeJsonText(contents), { reviver: preserveStoredNumber })
      } catch {
        throw new Error('Mobile push store is unavailable')
      }
    }
    const next = migrateMobilePushStore(stored)
    if (this.stored) {
      // Pending transport replies belong to a specific registration, even when
      // a renewal keeps its ID. An unrelated device edit must not retire it.
      const previous = new Map(this.stored.registrations.map(row => [row.id, row]))
      next.registrations = next.registrations.map(row => {
        const original = previous.get(row.id)
        return original && isDeepStrictEqual(original, row) ? original : row
      })
      this.key = undefined
    }
    this.acceptStore(next, contents)
  }
  private encryptionKey() {
    if (this.key) return this.key
    const keyFile = `${this.file}.key`
    let key: Buffer
    try { key = readFileSync(keyFile) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (this.stored?.registrations.length) throw new Error('Mobile push encryption key is missing; re-register devices')
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      key = randomBytes(32)
      writeFileSync(keyFile, key, { mode: 0o600, flag: 'wx' })
    }
    if (key.length !== 32) throw new Error('Invalid mobile push encryption key')
    this.key = key
    return key
  }
  private encrypt(token: string) { const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', this.encryptionKey(), iv); const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64') }
  private decrypt(value: string) { const bytes = Buffer.from(value, 'base64'); const cipher = createDecipheriv('aes-256-gcm', this.encryptionKey(), bytes.subarray(0, 12)); cipher.setAuthTag(bytes.subarray(12, 28)); return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8') }
  private persist(registrations: Registration[]) {
    const original = this.contents
    const next = { ...this.stored!, registrations }
    const contents = Buffer.from(JSON.stringify(next))
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const temporary = `${this.file}.${randomBytes(6).toString('hex')}.tmp`
    const lockfilePath = this.file + '.lock'
    const guard = lockDirectoryGuard(lockfilePath)
    const release = lockSync(temporary, { realpath: false, lockfilePath, fs: guard.fs })
    try {
      guard.claim()
      writeFileSync(temporary, contents, { mode: 0o600, flag: 'wx' })
      // Older writers can replace the store without taking this lock.
      if (!isDeepStrictEqual(this.readContents(), original)) {
        throw new Error('Mobile push store changed during the update. Retry the operation.')
      }
      guard.inspect()
      renameSync(temporary, this.file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        try { rmSync(temporary, { force: true }) } catch { /* Keep the original write error. */ }
      }
      throw error
    } finally {
      release()
    }
    this.acceptStore(next, contents)
  }
  private acceptStore(next: Stored, contents: Buffer | undefined) {
    const previous = this.stored
    this.stored = next
    this.contents = contents
    if (!previous) return
    const current = new Set(next.registrations.map(row => row.id))
    for (const row of previous.registrations) {
      if (current.has(row.id)) continue
      this.previous.delete(row.id)
      this.liveDeliveredAt.delete(row.id)
      if (row.provider === 'desktop') this.retainDesktop(row, () => false)
    }
  }
  private removeRegistration(registration: Registration) {
    // A transport reply can arrive after a renewal that kept the same ID.
    this.load()
    const rows = this.stored!.registrations
    if (!rows.includes(registration)) return false
    this.persist(rows.filter(row => row !== registration))
    return true
  }
  private owner(input: PushInput, context: PushOwner) { return context.remoteDeviceId ? `remote:${context.remoteDeviceId}` : `lan:${hash(input.deviceToken ?? input.token)}` }
  private deliveryToken(row: Registration) {
    const token = this.decrypt(row.encryptedToken)
    return remoteQueue(row) ?? token
  }
  private retainDesktop(row: Registration, keep: (payload: Record<string, unknown>) => boolean) {
    const queue = remoteQueue(row)
    this.deps.transport.retainDesktop?.(queue ? hash(queue) : row.tokenHash, keep)
  }
  register(input: PushInput, context: PushOwner) {
    if (!this.configured(input)) return { registered: false, status: 'notConfigured' as const }
    this.load()
    const now = this.now()
    const owner = this.owner(input, context), kind = input.kind ?? 'notification'
    const { token, deviceToken, ...rest } = input
    const tokenHash = hash(token)
    const parentDeviceTokenHash = hash(deviceToken ?? token)
    const rows = this.stored!.registrations
    const sameOwnerAndKind = (row: Registration) => row.owner === owner && (row.kind ?? 'notification') === kind
    const existing = rows.find(row => sameOwnerAndKind(row) && row.tokenHash === tokenHash)
    // DELETE carries only the receipt ID and token. Keep even a legacy ID on a
    // live renewal, but never recreate it after replacement, revocation or expiry.
    const renewed = existing !== undefined && existing.expiresAt > now && existing.hostId === input.hostId &&
      existing.platform === input.platform && existing.provider === input.provider &&
      existing.parentDeviceTokenHash === parentDeviceTokenHash &&
      (kind === 'notification' || (existing.activityId === input.activityId && existing.sessionId === input.sessionId))
    const id = renewed ? existing.id : randomBytes(32).toString('hex')
    const expiresAt = Math.min(now + (kind === 'liveActivity' ? 8 * 3600000 : 30 * 86400000), context.remoteDeviceExpiresAt ?? Infinity)
    const remaining = rows.filter(row => {
      if (!sameOwnerAndKind(row)) return true
      if (row.tokenHash === tokenHash) return false
      return kind === 'notification' ? row.platform !== input.platform : row.activityId !== input.activityId
    })
    if (remaining.length >= 64) throw new Error('Mobile push device limit reached')
    // An older client may omit delivery on renewal. A replacement also starts
    // with its own optional request fields while retaining store extensions.
    const preserved = Object.fromEntries(Object.entries(existing ?? {}).filter(([key]) =>
      renewed ? key !== 'delivery' : !inputKeys.includes(key)
    ))
    const registration: Registration = {
      ...preserved, ...rest, kind, id, owner, tokenHash, parentDeviceTokenHash, encryptedToken: this.encrypt(token), expiresAt,
    }
    this.persist([...remaining, registration])
    if (registration.provider === 'desktop') {
      const quiet = inQuietHours(registration, now)
      this.retainDesktop(registration, payload => renewed && allowedOnPull(registration, payload, quiet))
    }
    // A token refresh keeps the baseline. Re-enabling one preference must not
    // backfill results that were still being persisted while it was off.
    const history = this.previous.get(id)
    if (renewed && history?.scheduled) {
      for (const key of ['completed', 'errors'] as const) {
        if (!existing.preferences[key] && registration.preferences[key]) history.scheduled.since[key] = now
      }
    }
    return { registered: true, status: 'registered' as const, id, expiresAt }
  }
  unregister(id: string, token: string, context: PushOwner) {
    this.load()
    const found = this.stored!.registrations.find(row => row.id === id)
    const sameOwner = context.remoteDeviceId ? found?.owner === `remote:${context.remoteDeviceId}` : found?.owner.startsWith('lan:')
    // A LAN Live Activity has its parent device's owner hash. Its own opaque
    // activity token still proves single-registration ownership when it ends.
    if (!found || !sameOwner || found.tokenHash !== hash(token)) return false
    return this.removeRegistration(found)
  }
  unregisterDevice(token: string, hostId: string, context: PushOwner) {
    this.load()
    const tokenHash = hash(token)
    const owner = context.remoteDeviceId ? `remote:${context.remoteDeviceId}` : `lan:${tokenHash}`
    const removed = this.stored!.registrations.filter(row => row.owner === owner && row.hostId === hostId && row.parentDeviceTokenHash === tokenHash)
    if (removed.length) this.persist(this.stored!.registrations.filter(row => !removed.includes(row)))
    return removed.length
  }
  async notifyHostAddress(url: string, tokenHashFor: (deviceId: string) => string | undefined) {
    this.load()
    if (this.address?.url !== url) {
      const issuedAt = Math.max(this.now(), (this.address?.issuedAt ?? 0) + 1)
      const pending = new Map<Registration, number>()
      for (const row of this.stored!.registrations) {
        if (row.kind === 'notification' && row.owner.startsWith('remote:') && /^[\w-]{1,100}$/.test(row.hostId)) pending.set(row, 0)
      }
      this.address = { url, issuedAt, pending }
    }
    const address = this.address
    if (address.issuedAt <= this.now() - 300_000) {
      address.pending.clear()
      return
    }
    const sends: Promise<void>[] = []
    for (const [row, attempts] of address.pending) {
      address.pending.delete(row)
      if (!this.stored!.registrations.includes(row) || !this.active(row) || !this.configured(row)) continue
      const tokenHash = tokenHashFor(row.owner.slice(7))
      if (!tokenHash) continue
      const send = this.sendAddress(row, tokenHash, url, address.issuedAt).then(() => {
        if (this.address === address) this.recordExpo(row)
      }, error => {
        if (this.address !== address) return
        this.recordExpo(row, error)
        if (attempts < 2) address.pending.set(row, attempts + 1)
      })
      this.addressSends.add(send)
      void send.then(() => this.addressSends.delete(send))
      sends.push(send)
    }
    await Promise.all(sends)
  }

  private async sendAddress(row: Registration, tokenHash: string, url: string, issuedAt: number) {
    const key = Buffer.from(hash('EchoFlow/mobile/host_address/v1:' + tokenHash), 'hex')
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const address = JSON.stringify({ hostId: row.hostId, url, issuedAt })
    const addressProof = Buffer.concat([iv, cipher.update(address), cipher.final(), cipher.getAuthTag()]).toString('base64')
    const payload = alertPayload(row, {
      title: PRODUCT_NAME, body: '打开应用自动更新电脑地址。若仍无法连接，请重新扫码配对。', category: 'agentmatesResult',
      channel: androidChannel(row.delivery, 'completed'), timeSensitive: false,
      data: { hostId: row.hostId, eventType: 'host_address', addressProof },
    })
    const result = await this.deps.transport.send({
      platform: row.platform, kind: 'notification', provider: row.provider, token: this.deliveryToken(row), payload,
    })
    if (result === 'invalidToken') this.removeRegistration(row)
  }

  /** Explicit test from the phone: bypasses preferences and quiet hours, never reveals tokens. */
  async sendTest(token: string, hostId: string | undefined, context: PushOwner): Promise<{ status: 'sent' | 'notConfigured' | 'noRegistration' | 'failed'; error?: string }> {
    this.load()
    const tokenHash = hash(token)
    const owner = context.remoteDeviceId ? `remote:${context.remoteDeviceId}` : `lan:${tokenHash}`
    const rows = this.stored!.registrations.filter(row => row.kind === 'notification' && row.owner === owner && row.tokenHash === tokenHash && (hostId === undefined || row.hostId === hostId) && row.expiresAt > this.now())
    // Phones that predate relays only register direct tokens: without this computer's
    // own keys they could never have registered, so "not configured" is their truth.
    if (!rows.length) {
      const { platforms } = this.status()
      return { status: platforms.ios || platforms.android ? 'noRegistration' : 'notConfigured' }
    }
    const configured = rows.filter(row => this.configured(row))
    if (!configured.length) return { status: 'notConfigured' }
    let failed = false
    for (const row of configured) {
      // The test exists to show a banner. Android's "completed" channel is created at
      // default importance (sound, never a heads-up), so it uses the decisions channel,
      // the same one the phone's local test uses.
      const payload = alertPayload(row, { title: `测试通知 · ${PRODUCT_NAME}`, body: '电脑推送正常：这条是电脑发给你手机的。', category: 'agentmatesResult', channel: androidChannel(row.delivery, 'decision'), timeSensitive: false, data: { hostId: row.hostId, eventType: 'test' } })
      try {
        const result = await this.deps.transport.send({ platform: row.platform, kind: 'notification', ...(row.provider ? { provider: row.provider } : {}), token: this.deliveryToken(row), payload } satisfies PushDelivery)
        this.recordExpo(row)
        if (result === 'invalidToken') {
          this.removeRegistration(row)
          failed = true
        }
      } catch (error) { this.recordExpo(row, error); failed = true }
    }
    return failed ? { status: 'failed', error: '系统推送投递失败，请检查电脑的 APNs / FCM 配置与网络。' } : { status: 'sent' }
  }
  /** The phone's long poll for `desktop` registrations; `undefined` when the caller owns none. */
  async pull(token: string, ack: string | undefined, context: PushOwner, signal: AbortSignal): Promise<PulledNotification[] | undefined> {
    if (!this.deps.pull) return undefined
    this.load()
    const tokenHash = hash(token)
    const owner = context.remoteDeviceId ? `remote:${context.remoteDeviceId}` : `lan:${tokenHash}`
    const current = () => this.stored!.registrations.find(row => row.kind === 'notification' && row.provider === 'desktop'
      && row.owner === owner && row.tokenHash === tokenHash && this.active(row) && this.retained(row))
    const registration = current()
    if (!registration) return undefined
    const pending = await this.deps.pull(remoteQueue(registration) ?? token, ack, signal)
    // A renewal may have pruned a batch already copied by the long poll.
    // Keep the phone polling a valid replacement without delivering that batch.
    const latest = current()
    if (registration !== latest) return latest ? [] : undefined
    const quiet = inQuietHours(registration, this.now())
    const keep = (payload: Record<string, unknown>) => allowedOnPull(registration, payload, quiet)
    const allowed = pending.filter(keep)
    if (allowed.length !== pending.length) this.retainDesktop(registration, keep)
    return allowed
  }
  /**
   * `remoteActive`: the remote listener accepts this device now, so it may be
   * delivered to. `remotePaired`: the pairing still exists; only its loss (revoked
   * or expired) deletes the registration. A tunnel restart stops the listener for
   * a moment and must not make every remote phone register again.
   */
  start(remoteActive: (id: string) => boolean, remotePaired: (id: string) => boolean = remoteActive) {
    this.remoteActive = remoteActive
    this.remotePaired = remotePaired
    if (this.timer) return
    this.timer = setInterval(() => { void this.tick() }, 5000)
    this.timer.unref?.()
  }
  async stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.generation++
    this.address = undefined
    this.previous.clear()
    this.retries.clear()
    this.liveDeliveredAt.clear()
    await Promise.all([this.lanes.pull.done, this.lanes.relay.done, ...this.addressSends])
  }
  private active(row: Registration) { return row.expiresAt > this.now() && (!row.owner.startsWith('remote:') || this.remoteActive(row.owner.slice(7))) }
  private retained(row: Registration) { return row.expiresAt > this.now() && (!row.owner.startsWith('remote:') || this.remotePaired(row.owner.slice(7))) }
  private available(row: Registration) {
    if (this.configured(row) && this.active(row) && this.retained(row)) return true
    // Let pending approvals catch up, but start a fresh run baseline on recovery.
    const history = this.previous.get(row.id)
    if (history) history.scheduled = undefined
    return false
  }
  private async deliver(
    registration: Registration, payload: Record<string, unknown>, generation: number,
    retry: Retry | undefined, options: { scheduled?: boolean; endLive?: boolean },
  ): Promise<Retry | undefined> {
    let result: 'sent' | 'invalidToken'
    try {
      result = await this.deps.transport.send({
        platform: registration.platform, kind: registration.kind,
        ...(registration.provider ? { provider: registration.provider } : {}),
        token: this.deliveryToken(registration), payload,
      } satisfies PushDelivery)
    } catch (error) {
      if (generation !== this.generation) return
      this.lastError = '系统推送投递失败，请检查电脑的 APNs / FCM 配置与网络。'
      this.recordExpo(registration, error)
      if (options.scheduled && !(error instanceof PushDeliveryRejectedError)) return
      const attempts = retry?.attempts ?? 0
      return { attempts: attempts + 1, nextAt: this.now() + 5000 * 2 ** attempts }
    }
    if (generation !== this.generation) return
    this.lastError = undefined
    this.recordExpo(registration)
    if (registration.kind === 'liveActivity') this.liveDeliveredAt.set(registration.id, this.now())
    if (result === 'invalidToken' || options.endLive) this.removeRegistration(registration)
  }

  private async sendScheduled(registration: Registration, history: PushHistory, results: ScheduledResults, observedAt: number, generation: number) {
    // One baseline per phone, including an empty first snapshot. A new session
    // can already have several results when it first appears.
    const initial = !history.scheduled
    const scheduled = history.scheduled ??= {
      since: { completed: observedAt, errors: observedAt },
      seen: new Map<string, number>(), retries: new Map<string, ScheduledRetry>(),
    }
    const { seen, retries } = scheduled
    // A session can disappear and return within the activity projection's 48h window.
    const cutoff = observedAt - 48 * 60 * 60 * 1000
    for (const [key, at] of seen) if (at < cutoff) seen.delete(key)
    for (const key of retries.keys()) if (!results.has(key) || !seen.has(key)) retries.delete(key)
    for (const [key, { sessionId, runId, completedAt, status, notify }] of results) {
      const retry = retries.get(key)
      if (seen.has(key) && !retry) continue
      if (completedAt < cutoff) {
        retries.delete(key)
        continue
      }
      const changed = retry && (retry.status !== status || seen.get(key) !== completedAt)
      const event = status === 'completed' ? 'completed' : 'error'
      const preference = event === 'completed' ? 'completed' : 'errors'
      if (initial || changed || !notify || !registration.preferences[preference] || completedAt < scheduled.since[preference]
        || inQuietHours(registration, completedAt) || inQuietHours(registration, this.now())) {
        seen.set(key, completedAt)
        retries.delete(key)
        continue
      }
      if (retry && retry.nextAt > this.now()) continue
      const latest = (await this.deps.activities()).find(row => row.id === sessionId)
      if (generation !== this.generation || !this.stored!.registrations.includes(registration) || !this.available(registration)) return
      seen.set(key, completedAt)
      retries.delete(key)
      if (!registration.preferences[preference] || inQuietHours(registration, this.now())) continue
      const confirmed = latest && scheduledResults([latest]).get(key)
      if (!confirmed?.notify || confirmed.status !== status || confirmed.completedAt !== completedAt) continue
      const payload = alertPayload(registration, {
        title: PRODUCT_NAME, body: event === 'completed' ? '任务已完成' : '任务遇到错误，请打开查看',
        category: 'agentmatesResult', channel: androidChannel(registration.delivery, event), timeSensitive: false,
        data: { hostId: registration.hostId, sessionId, eventType: event, runId },
      })
      const next = await this.deliver(registration, payload, generation, retry, { scheduled: true })
      if (generation !== this.generation || !this.stored!.registrations.includes(registration)) return
      if (next && next.attempts < 3) retries.set(key, { ...next, status })
    }
  }
  /**
   * Pulled alerts only enqueue; relays (Expo, APNs, FCM) wait on the network, up
   * to 15 s per attempt when it is unreachable. Each lane skips a tick while its
   * own previous pass is still running, so a stalled relay never holds back the
   * phones that pull.
   */
  async tick() {
    const lanes = (['pull', 'relay'] as const).filter(lane => !this.lanes[lane].ticking)
    if (!lanes.length) return
    for (const lane of lanes) {
      const state = this.lanes[lane]
      state.ticking = true
      state.done = new Promise(resolve => { state.finish = resolve })
    }
    // One activity read per tick, shared by the lanes that start now; issued
    // synchronously so a caller may settle it right after calling tick().
    const observedAt = this.now()
    const snapshot = (async () => this.deps.activities())()
    await Promise.all(lanes.map(lane => this.tickLane(lane, snapshot, observedAt)))
  }
  private async tickLane(lane: Lane, snapshot: Promise<MobileActivity[]>, observedAt: number) {
    const state = this.lanes[lane]
    const generation = this.generation
    try {
      this.load()
      const retained = this.stored!.registrations.filter(row => this.retained(row))
      if (retained.length !== this.stored!.registrations.length) this.persist(retained)
      // A listener outage invalidates run history even if the snapshot also fails.
      const registrations = this.stored!.registrations.filter(row =>
        (row.provider === 'desktop') === (lane === 'pull') && this.available(row))
      for (const row of registrations) {
        if (row.provider === 'desktop' && inQuietHours(row, observedAt)) {
          this.retainDesktop(row, payload => allowedOnPull(row, payload, true))
        }
      }
      const current = await snapshot
      if (generation !== this.generation) return
      const registeredIds = new Set(this.stored!.registrations.map(row => row.id))
      for (const id of this.previous.keys()) if (!registeredIds.has(id)) this.previous.delete(id)
      for (const id of this.liveDeliveredAt.keys()) if (!registeredIds.has(id)) this.liveDeliveredAt.delete(id)
      for (const key of this.retries.keys()) if (!registeredIds.has(key.split(':')[0]!)) this.retries.delete(key)
      let results: ScheduledResults | undefined
      for (const registration of registrations) {
        if (!this.stored!.registrations.includes(registration) || !this.available(registration)) continue
        const history: PushHistory = this.previous.get(registration.id) ?? { sessions: new Map() }
        this.previous.set(registration.id, history)
        const prior = history.sessions
        const observed = new Map(current.map(item => [item.id, item]))
        // Disappearance may close a Live Activity, but it is never evidence of
        // success and must not retain a previous completion retry.
        for (const id of prior.keys()) if (!observed.has(id)) observed.set(id, { id, activityState: 'idle' })
        if (registration.kind === 'liveActivity' && registration.sessionId && !observed.has(registration.sessionId)) {
          observed.set(registration.sessionId, { id: registration.sessionId, activityState: 'idle' })
        }
        for (const activity of observed.values()) {
          if (registration.kind === 'liveActivity' && registration.sessionId !== activity.id) continue
          const previous = prior.get(activity.id)
          prior.set(activity.id, activity)
          const retryKey = `${registration.id}:${activity.id}`
          const signature = this.signature(activity, registration.kind)
          let retry = this.retries.get(retryKey)
          if (retry && retry.signature !== signature) { this.retries.delete(retryKey); retry = undefined }
          const event = pushEvent(previous, activity) ?? retry?.event
          if (retry && (retry.attempts >= 3 || retry.nextAt > this.now())) continue
          const changed = !previous || this.signature(previous, registration.kind) !== signature
          if (registration.kind === 'notification' && (!event || !registration.preferences[event === 'decision' ? 'decisions' : event === 'completed' ? 'completed' : 'errors'] || inQuietHours(registration, this.now()))) continue
          if (registration.kind === 'liveActivity' && !changed && !retry && this.now() - (this.liveDeliveredAt.get(registration.id) ?? 0) < 60000) continue
          const summary = await this.deps.summary(activity.id)
          if (generation !== this.generation) return
          const latest = (await this.deps.activities()).find(row => row.id === activity.id)
          if (generation !== this.generation) return
          if (latest ? this.signature(latest, registration.kind) !== signature : activity.activityState !== 'idle' || hasSuccessfulCompletion(activity)) { this.retries.delete(retryKey); continue }
          if (!this.active(registration) || !this.stored!.registrations.includes(registration)) continue
          const title = summary?.title?.slice(0, 100) || `${PRODUCT_NAME} 会话`
          const data = {
            hostId: registration.hostId, sessionId: activity.id, eventType: event ?? activity.activityState,
            ...(activity.requestId && { requestId: activity.requestId }),
            ...(activity.requestInstanceId && { requestInstanceId: activity.requestInstanceId }),
          }
          const tool = activity.activityState === 'waiting' && activity.requestId && activity.toolName && registration.preferences.decisions && !inQuietHours(registration, this.now()) && !(typeof activity.autoAnswerDeadline === 'number' && activity.autoAnswerDeadline <= this.now()) && !['AskUserQuestion', 'ExitPlanMode', 'ComputerUse'].includes(activity.toolName)
          // 隐私开关也管锁屏上的普通通知：只有 Bash 的 preview 是命令原文，其他工具的 preview 本来就是通用占位。
          const hideCommand = registration.delivery?.showCommand === false && activity.toolName === 'Bash'
          const body = event === 'decision' ? hideCommand ? '打开 App 查看命令' : activity.preview || '需要你做决定' : event === 'error' ? activity.stalled ? '超过 5 分钟没有进展，请打开查看' : '任务遇到错误，请打开查看' : '任务已完成'
          let payload: Record<string, unknown>
          let ended = false
          if (registration.kind === 'liveActivity') {
            const base = `codemobile:///chat/${encodeURIComponent(activity.id)}?host=${encodeURIComponent(registration.hostId)}`
            const request = activity.requestId ? `&requestId=${encodeURIComponent(activity.requestId)}` : ''
            const actionTarget = base + request + (activity.requestInstanceId
              ? `&requestInstanceId=${encodeURIComponent(activity.requestInstanceId)}` : '')
            const terminal = activity.activityState === 'idle' || activity.activityState === 'review' || activity.activityState === 'failed'
            // 'decisions' mode keeps remote pushes from reviving a running-only activity: end it instead.
            const decisionsOnly = registration.delivery?.liveActivity === 'decisions' && activity.activityState === 'running'
            ended = terminal || decisionsOnly
            const completed = hasSuccessfulCompletion(activity)
            const unknownEnd = terminal && !completed && activity.activityState !== 'failed'
            const timestamp = Math.floor(this.now() / 1000)
            const detail = registration.delivery?.showCommand === false
              ? activity.activityState === 'waiting' ? activity.toolName === 'Bash' ? '打开 App 查看命令' : '需要你做决定' : activity.activityState === 'running' ? '' : '本次运行已结束'
              : activity.preview ?? (activity.activityState === 'running' ? '正在运行' : '本次运行已结束')
            payload = { aps: { timestamp, event: ended ? 'end' : 'update', 'stale-date': unknownEnd ? timestamp - 1 : timestamp + 90, ...(ended ? { 'dismissal-date': timestamp + (unknownEnd || decisionsOnly ? 0 : 60) } : {}), 'content-state': { name: 'AgentMatesTaskActivity', props: JSON.stringify({ hostId: registration.hostId, hostName: registration.hostName ?? '电脑', sessionId: activity.id, title, detail: detail, status: completed ? 'completed' : unknownEnd ? 'running' : activity.activityState, ...(unknownEnd ? { connectionState: 'stale' } : {}), activeCount: current.filter(row => row.activityState === 'running' || row.activityState === 'waiting').length, requestId: activity.requestId, openUrl: base + request, ...(tool ? { allowUrl: `${actionTarget}&notificationAction=allow`, denyUrl: `${actionTarget}&notificationAction=deny` } : {}) }) } } }
          } else payload = alertPayload(registration, { title, body, category: tool ? 'agentmatesTool' : event === 'decision' ? 'agentmatesDecision' : 'agentmatesResult', channel: androidChannel(registration.delivery, event === 'decision' || event === 'completed' || event === 'error' ? event : 'completed'), timeSensitive: event === 'decision' && registration.delivery?.timeSensitive === true, data })
          const next = await this.deliver(registration, payload, generation, retry, { endLive: ended })
          if (generation !== this.generation) return
          if (next) this.retries.set(retryKey, { ...next, signature, event: event ?? 'activity' })
          else this.retries.delete(retryKey)
          if (!this.stored!.registrations.includes(registration)) break
        }
        if (registration.kind === 'notification' && this.stored!.registrations.includes(registration)) {
          results ??= scheduledResults(current)
          await this.sendScheduled(registration, history, results, observedAt, generation)
          if (generation !== this.generation) return
        }
      }
    } catch { this.lastError = '系统推送存储不可用，请检查电脑上的推送配置。' }
    finally { state.ticking = false; state.finish?.(); state.finish = undefined; state.done = undefined }
  }
}
