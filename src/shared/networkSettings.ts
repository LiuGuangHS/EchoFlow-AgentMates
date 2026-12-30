export type NetworkProxyMode = 'direct' | 'system' | 'manual'

export type NetworkProxySettings = {
  mode: NetworkProxyMode
  url: string
}

export type NetworkSettings = {
  aiRequestTimeoutMs: number
  proxy: NetworkProxySettings
}

export const DEFAULT_AI_REQUEST_TIMEOUT_MS = 1_800_000
export const MIN_AI_REQUEST_TIMEOUT_MS = 30_000
// Larger delays overflow signed 32-bit timers. Keep the last whole second
// available to the editor without rounding a legacy millisecond budget up.
export const MAX_AI_REQUEST_TIMEOUT_MS = Math.floor(2_147_483_647 / 1000) * 1000

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

/** Normalize the network block itself, including partial settings from older clients. */
export function normalizeNetworkSettings(value: unknown): NetworkSettings {
  const network = asRecord(value)
  const timeout = network.aiRequestTimeoutMs
  const proxy = asRecord(network.proxy)
  const mode = proxy.mode === 'direct' || proxy.mode === 'manual' ? proxy.mode : 'system'
  return {
    aiRequestTimeoutMs: typeof timeout === 'number' && Number.isFinite(timeout)
      ? Math.min(Math.max(Math.round(timeout), MIN_AI_REQUEST_TIMEOUT_MS), MAX_AI_REQUEST_TIMEOUT_MS)
      : DEFAULT_AI_REQUEST_TIMEOUT_MS,
    proxy: {
      mode,
      url: mode === 'manual' && typeof proxy.url === 'string' ? proxy.url.trim() : '',
    },
  }
}
