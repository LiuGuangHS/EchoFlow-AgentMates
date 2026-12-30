import { useEffect, useState } from 'react'
import { ApiError } from '../../api/client'
import { sessionsApi, type LiveSessionActivity } from '../../api/sessions'
import { subscribeConnection } from '../../api/connectionLifetime'
import { isDocumentVisible } from '../../hooks/useSessionListAutoRefresh'

export const LIVE_ACTIVITY_POLL_MS = 5_000

export type LiveActivityMap = ReadonlyMap<string, LiveSessionActivity['activityState']>

const EMPTY: LiveActivityMap = new Map()

/**
 * Which sessions the server says are working or waiting, for every session —
 * not only the ones this page opened a socket to. The chat store only knows
 * about connected sessions, so a session started on the desktop and parked on
 * an approval would otherwise sit in "earlier" on the phone.
 *
 * Keep the last answer across a transient failure, but retire unconfirmed
 * waits and clear the whole snapshot when access is revoked.
 */
export function useLiveSessionActivity(enabled = true): LiveActivityMap {
  const [activity, setActivity] = useState<LiveActivityMap>(EMPTY)

  useEffect(() => {
    if (!enabled) {
      setActivity(EMPTY)
      return
    }
    let cancelled = false
    let controller: AbortController | null = null
    let expiry: number | undefined

    const poll = () => {
      if (!isDocumentVisible()) return
      controller?.abort()
      const current = new AbortController()
      controller = current
      void sessionsApi.getLiveStatus(current.signal)
        .then(({ sessions }) => {
          if (cancelled || current.signal.aborted) return
          const snapshot = new Map(sessions.map((entry) => [entry.id, entry.activityState]))
          setActivity(snapshot)
          window.clearTimeout(expiry)
          if (sessions.some(entry => entry.activityState === 'waiting')) {
            expiry = window.setTimeout(() => {
              setActivity(new Map([...snapshot].filter(([, state]) => state !== 'waiting')))
            }, LIVE_ACTIVITY_POLL_MS * 3)
          }
        })
        .catch(error => {
          if (cancelled || current.signal.aborted) return
          if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
            window.clearTimeout(expiry)
            setActivity(EMPTY)
          }
        })
    }

    const unsubscribe = subscribeConnection(() => {
      controller?.abort()
      window.clearTimeout(expiry)
      setActivity(EMPTY)
    })
    poll()
    const timer = window.setInterval(poll, LIVE_ACTIVITY_POLL_MS)
    document.addEventListener('visibilitychange', poll)
    return () => {
      cancelled = true
      unsubscribe()
      controller?.abort()
      window.clearTimeout(expiry)
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [enabled])

  return enabled ? activity : EMPTY
}
