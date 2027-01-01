import { handleDeepLinkUrl } from '../../src/lib/deepLink'
import { PRODUCT_IDENTITY } from '../../src/lib/productIdentity.generated'
import { parseSiHubCallback } from '../../src/lib/siHubAuthorization'
import type { DesktopConfigImport, DesktopConfigImportDelivery } from '../../src/lib/desktopHost/types'
import { deliverEchoFlowSiHubCallback } from './echoFlowSiHubLogin'

const protocol = PRODUCT_IDENTITY.protocol + ':'
const launchUrl = protocol + '//open'

/**
 * Holds the latest import link until the main window acknowledges that delivery.
 *
 * The link can arrive before the window exists (cold start from argv or
 * `open-url`) or before React has mounted, so pushing it at arrival time would
 * lose it. The renderer pulls on mount and again on every `notify`.
 */
export class DeepLinkHandler {
  private pending: DesktopConfigImport | null = null
  private nextReceipt = 1
  private claimedBy: number | 'legacy' | undefined

  constructor(private readonly notify: () => void, private readonly checkLogin?: (callbackUrl: string) => void) {}

  handle(url: string): void {
    if (parseSiHubCallback(url, 'desktop')) {
      // A duplicate browser redirect must not also act as a manual model-sync retry.
      if (!deliverEchoFlowSiHubCallback(url)) this.checkLogin?.(url)
      return
    }
    if (isEchoFlowSiHubCallbackRoute(url)) return
    // The window is raised by open-url / second-instance. A launch link has no payload.
    if (url === launchUrl || url === launchUrl + '/') return
    const action = handleDeepLinkUrl(url)
    this.claimedBy = undefined
    this.pending = action?.type === 'config/import'
      ? { config: action.payload, ...(action.apiKey ? { apiKey: action.apiKey } : {}) }
      : { invalid: true }
    // Never log the URL: the provider/add form can carry an API key.
    if ('invalid' in this.pending) console.warn('[DeepLink] Invalid, expired, or unknown link')
    this.notify()
  }

  take(): DesktopConfigImport | null {
    // Reading through the old API must never downgrade a receipt-bound delivery.
    if (this.pending) this.claimedBy ??= 'legacy'
    return this.pending
  }

  takeWithReceipt(): DesktopConfigImportDelivery | null {
    if (!this.pending) return null
    if (typeof this.claimedBy !== 'number') this.claimedBy = this.nextReceipt++
    return { ...this.pending, receipt: this.claimedBy }
  }

  ack(receipt?: number): void {
    if (this.claimedBy !== (receipt ?? 'legacy')) return
    this.pending = null
    this.claimedBy = undefined
  }
}

function isEchoFlowSiHubCallbackRoute(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === protocol && url.hostname === 'oauth' && url.pathname === '/callback'
  } catch {
    return false
  }
}

/**
 * Extract deep link from command line args (Windows/Linux)
 */
export function extractDeepLinkFromArgs(args: string[]): string | null {
  const deepLinkArg = args.find(arg => arg.startsWith(protocol + '//'))
  return deepLinkArg || null
}
