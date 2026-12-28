/** Confirming the global consent dialog enables these grants together for every app. */
export const COMPUTER_USE_ENABLE_REQUEST = {
  enabled: true,
  grantFlags: {
    clipboardRead: true,
    clipboardWrite: true,
    systemKeyCombos: true,
  },
} as const

/** Only global consent and its boolean grants can be changed from a paired device. */
export function remoteComputerUseConsentPatch(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const patch = value as Record<string, unknown>
  if (Object.keys(patch).some(key => key !== 'enabled' && key !== 'grantFlags')) return false
  if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') return false
  if (patch.grantFlags !== undefined) {
    if (!patch.grantFlags || typeof patch.grantFlags !== 'object' || Array.isArray(patch.grantFlags)) return false
    return Object.entries(patch.grantFlags).every(([key, flag]) =>
      Object.hasOwn(COMPUTER_USE_ENABLE_REQUEST.grantFlags, key) && typeof flag === 'boolean')
  }
  return true
}
