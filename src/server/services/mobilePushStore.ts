import { LEGACY_PERSISTED_TAGS } from '../../shared/brandCompatibility.js'

export type MobilePushPlatform = 'ios' | 'android'
/**
 * How a phone receives pushes. Absent: this computer signs APNs / FCM itself and
 * needs the publisher's credentials. `expo`: the Expo Push Service holds them, so
 * any computer can send. `desktop`: the phone keeps pulling from this computer.
 */
export type MobilePushProvider = 'expo' | 'desktop'

export type PushDeliveryOptions = {
  channels?: 'split'
  timeSensitive?: boolean
  liveActivity?: 'running' | 'decisions'
  showCommand?: boolean
}
export type PushInput = {
  platform: MobilePushPlatform
  provider?: MobilePushProvider
  token: string
  deviceToken?: string
  hostId: string
  hostName?: string
  kind?: 'notification' | 'liveActivity'
  sessionId?: string
  activityId?: string
  name?: string
  preferences: { decisions: boolean; completed: boolean; errors: boolean }
  delivery?: PushDeliveryOptions
  quietHours: { enabled: boolean; start: string; end: string }
  timeZone: string
}
export type Registration = Omit<PushInput, 'token' | 'deviceToken'> & {
  id: string
  kind: 'notification' | 'liveActivity'
  tokenHash: string
  parentDeviceTokenHash: string
  encryptedToken: string
  owner: string
  expiresAt: number
}
export type Stored = Record<string, unknown> & { version: 1; registrations: Registration[] }

export const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
export const safeString = (value: unknown, max: number) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f]/.test(value)
export const pushInputKeys: readonly string[] = [
  'platform', 'provider', 'token', 'deviceToken', 'hostId', 'hostName', 'kind',
  'sessionId', 'activityId', 'name', 'preferences', 'delivery', 'quietHours', 'timeZone',
]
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
const time = (value: unknown) => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)

// Persisted registrations contain hashes and encrypted data in place of device tokens.
function validPushMetadata(value: Record<string, unknown>): boolean {
  if (value.platform !== 'ios' && value.platform !== 'android') return false
  if (value.provider !== undefined && value.provider !== 'expo' && value.provider !== 'desktop') return false
  if (value.provider === 'desktop' && value.platform !== 'android') return false
  if (!safeString(value.hostId, 128) || value.hostName !== undefined && !safeString(value.hostName, 128)) return false
  if (value.kind !== undefined && value.kind !== 'notification' && value.kind !== 'liveActivity') return false
  // ActivityKit tokens only work with this computer's own APNs signature.
  if (value.kind === 'liveActivity' && (value.platform !== 'ios' || value.provider !== undefined || value.name !== 'AgentMatesTaskActivity' && value.name !== LEGACY_PERSISTED_TAGS.taskActivityName || !safeString(value.sessionId, 128) || !safeString(value.activityId, 256))) return false
  const preferences = value.preferences
  if (!record(preferences) || Object.keys(preferences).length !== 3 ||
      !['decisions', 'completed', 'errors'].every(key => typeof preferences[key] === 'boolean')) return false
  if (value.delivery !== undefined && !validDelivery(value.delivery)) return false
  if (!record(value.quietHours) || Object.keys(value.quietHours).length !== 3 || typeof value.quietHours.enabled !== 'boolean' || !time(value.quietHours.start) || !time(value.quietHours.end)) return false
  if (!safeString(value.timeZone, 80)) return false
  try { new Intl.DateTimeFormat('en-US', { timeZone: value.timeZone as string }).format() } catch { return false }
  return true
}

export function validatePushInput(value: unknown): value is PushInput {
  if (!record(value) || Object.keys(value).some(key => !pushInputKeys.includes(key))) return false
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
  return {
    ...previous,
    version: 1,
    registrations: registrations.map(row => ({
      ...row,
      parentDeviceTokenHash: typeof row.parentDeviceTokenHash === 'string' && /^[a-f0-9]{64}$/.test(row.parentDeviceTokenHash)
        ? row.parentDeviceTokenHash
        : row.tokenHash,
    })),
  }
}
