import { currentEnvName } from '../../shared/brandCompatibility.js'

export const DEEPSEEK_PLATFORM_ORIGIN = 'https://platform.deepseek.com'
export const DEEPSEEK_PLATFORM_ORIGIN_ENV_KEY = currentEnvName('DEEPSEEK_PLATFORM_ORIGIN')

/**
 * Platform origin: production unless a test or private deployment overrides
 * it. Only HTTPS or loopback HTTP origins are accepted; anything else falls
 * back to production so a stray variable cannot redirect credentials.
 */
export function getDeepSeekPlatformOrigin(): string {
  const override = process.env[DEEPSEEK_PLATFORM_ORIGIN_ENV_KEY]?.trim()
  if (!override) return DEEPSEEK_PLATFORM_ORIGIN
  try {
    const url = new URL(override)
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    const acceptable =
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash &&
      (url.protocol === 'https:' || (loopback && url.protocol === 'http:'))
    return acceptable ? url.origin : DEEPSEEK_PLATFORM_ORIGIN
  } catch {
    return DEEPSEEK_PLATFORM_ORIGIN
  }
}
