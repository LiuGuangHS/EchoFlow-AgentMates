import { isRawJsonValue } from '../utils/jsonRead.js'

// Desktop migration validates this store before Chromium or the HTTP server starts.
export type PublicAccessDevice = {
  id: string
  name: string
  createdAt: number
  expiresAt: number
  tokenHash: string
}

export type PublicAccessStore = Record<string, unknown> & {
  version: number
  devices: PublicAccessDevice[]
}

function isPublicAccessDevice(value: unknown): value is PublicAccessDevice {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const device = value as Record<string, unknown>
  return typeof device.id === 'string' && typeof device.name === 'string' &&
    Number.isFinite(device.createdAt) && Number.isFinite(device.expiresAt) &&
    typeof device.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(device.tokenHash)
}

/** v0 did not store devices. Never adopt legacy LAN bearer tokens as remote sessions. */
export function migratePublicAccessStore(value: unknown): PublicAccessStore {
  if (!value || typeof value !== 'object' || Array.isArray(value) || isRawJsonValue(value)) {
    throw new Error('Invalid remote device store')
  }
  const old = value as Record<string, unknown>
  if ('schemaVersion' in old || (old.version !== undefined && old.version !== 0 && old.version !== 1)) {
    throw new Error('Unsupported remote device store version')
  }
  const devices = old.version !== 1 && old.devices === undefined ? [] : old.devices
  if (!Array.isArray(devices) || !devices.every(isPublicAccessDevice)) {
    throw new Error('Invalid remote device records')
  }
  return { ...old, version: 1, devices }
}
