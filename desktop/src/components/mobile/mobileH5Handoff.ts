import { useEffect, useRef, useState } from 'react'
import { CURRENT_DESKTOP_PERSISTENCE, LEGACY_STORAGE_KEY_MAP } from '../../../../src/shared/brandCompatibility'
import { connectionSignal } from '../../api/connectionLifetime'
import { H5_SERVER_URL_STORAGE_KEY, H5_TOKEN_STORAGE_KEY } from '../../lib/desktopRuntime'

/**
 * The phone app: the Expo web build of `mobile/`, which the desktop server
 * hosts under `/m/` next to this app (see `src/server/staticH5.ts`). Phone and
 * tablet browsers use it instead of this app's own phone shell, so the H5 and
 * the native phone app are one implementation.
 *
 * This app still owns the way in: the H5 token page and remote pairing run here
 * first, and leave the credential the phone app reads (the stored H5 token, or
 * the remote device cookie).
 */
export const MOBILE_H5_PATH = '/m/'
/** Written by `mobile/scripts/export-h5.ts`; present only when the phone app was built. */
export const MOBILE_H5_MARKER_PATH = '/m/h5.json'
export const MOBILE_H5_MARKER_APP = 'agentmates-mobile'

type MarkerFetch = (
  input: string,
  init: { cache: 'no-store'; credentials: 'same-origin' },
) => Promise<{ ok: boolean; headers: { get(name: string): string | null }; json(): Promise<unknown> }>

/** Whether the server that served this page also serves the phone app. */
export async function isMobileH5Available(fetchMarker: MarkerFetch = (input, init) => fetch(input, init)): Promise<boolean> {
  try {
    const response = await fetchMarker(MOBILE_H5_MARKER_PATH, { cache: 'no-store', credentials: 'same-origin' })
    // A dev server answers unknown paths with its own index page.
    if (!response.ok || !response.headers.get('content-type')?.includes('json')) return false
    const marker = await response.json() as { app?: unknown } | null
    return marker?.app === MOBILE_H5_MARKER_APP
  } catch {
    return false
  }
}

/**
 * The phone app builds API and socket URLs at the origin root. Even on the
 * same origin a reverse proxy can serve a different computer under a prefix.
 */
export function servesItsOwnServer(serverUrl: string, pageOrigin: string): boolean {
  try {
    const url = new URL(serverUrl)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.href.replace(/\/+$/, '') === pageOrigin
  } catch {
    return false
  }
}

/**
 * Whether the phone app will find the credential this page connected with.
 * It is a new page that reads the LAN token from this origin's storage, so a
 * token held only in memory (storage full, or denied and replaced in memory by
 * index.html) would send it straight back to the token page. A remote
 * browser's device cookie and a loopback page need nothing stored. Mirrors
 * `storedH5Token` in mobile/src/core/h5Session.ts.
 */
export function phoneAppCanAuthenticate({
  storagePersistent,
  authToken,
  stored,
  pageOrigin,
}: {
  /** False when this browser denied web storage (see lib/browserStorage.ts). */
  storagePersistent: boolean
  /** The bearer token this page uses; null for the remote cookie and loopback. */
  authToken: string | null
  stored: { serverUrl: string | null; token: string | null }
  pageOrigin: string
}): boolean {
  if (!storagePersistent) return false
  if (authToken) {
    if (/\s|[\u0000-\u001f\u007f]/.test(authToken)) return false
    return stored.token === authToken && !!stored.serverUrl && servesItsOwnServer(stored.serverUrl, pageOrigin)
  }
  // /remote deliberately hides LAN credentials from the app. Check only
  // address and key presence: /m/ would prefer a bearer over this role.
  try {
    const storage = window.localStorage
    const server = stored.serverUrl ?? storage.getItem(H5_SERVER_URL_STORAGE_KEY)
    const hasToken = !!stored.token || H5_TOKEN_STORAGE_KEY in storage
    if (server !== null || hasToken) return !server || !hasToken || new URL(server).origin !== pageOrigin
    if (!(LEGACY_STORAGE_KEY_MAP.h5Token in storage)) return true
    for (const key of [H5_SERVER_URL_STORAGE_KEY, H5_TOKEN_STORAGE_KEY]) {
      const marker = storage.getItem(CURRENT_DESKTOP_PERSISTENCE.legacyCopiedPrefix + key)
      if (marker !== null && marker !== 'retry') return true
    }
    const oldServer = storage.getItem(LEGACY_STORAGE_KEY_MAP.h5ServerUrl)
    return !oldServer || new URL(oldServer).origin !== pageOrigin
  } catch {
    return false
  }
}

export type MobileH5Handoff = 'checking' | 'leaving' | 'unavailable'

/**
 * Decides once, when the connection first becomes ready, whether this page
 * leaves for the phone app. Only the layout at that moment counts: a desktop
 * window narrowed later keeps this app (its own phone layout, reversible),
 * instead of being torn down mid-use. `unavailable` covers every way of
 * staying: not a phone or tablet, another server, a token the phone app could
 * not read, or no phone build.
 */
export function useMobileH5Handoff({
  ready,
  eligible,
  serverUrl,
  available = isMobileH5Available,
  leave = () => window.location.replace(MOBILE_H5_PATH),
}: {
  ready: boolean
  /** Rechecked before leaving in case the pairing changed during the probe. */
  eligible: () => boolean
  serverUrl: () => string
  available?: () => Promise<boolean>
  leave?: () => void
}): MobileH5Handoff {
  const [state, setState] = useState<MobileH5Handoff>('checking')
  const decided = useRef(false)
  const canLeave = useRef<(() => boolean) | null>(null)
  useEffect(() => {
    canLeave.current = () => ready && eligible() && servesItsOwnServer(serverUrl(), window.location.origin)
    return () => { canLeave.current = null }
  })
  useEffect(() => {
    if (!ready || decided.current) return
    decided.current = true
    if (!canLeave.current?.()) {
      setState('unavailable')
      return
    }
    const connection = connectionSignal()
    void available().then((ok) => {
      if (!canLeave.current) return
      if (!ok || connection.aborted || !canLeave.current()) {
        setState('unavailable')
        return
      }
      setState('leaving')
      leave()
    })
  }, [ready, available, leave])
  return state
}
