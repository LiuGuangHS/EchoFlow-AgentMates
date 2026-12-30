import { useEffect, useMemo, useRef } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { isPhoneWorkspaceSession } from '../../../../src/shared/phoneWorkspace'
import { connectionSignal } from '../../api/connectionLifetime'
import { getPhoneWorkspace } from '../../lib/phoneWorkspace'
import { useSessionRuntimeStore } from '../../stores/sessionRuntimeStore'
import { readMobileSessionSummary, releaseMobileWaitingSessions, useSessionStore } from '../../stores/sessionStore'
import type { SessionListItem } from '../../types/session'
import { getSessionProjectCompareKey, normalizePathKey } from '../layout/sidebarTaskGroups'
import type { Tab } from '../../stores/tabStore'
import { useChatStore, type PerSessionState } from '../../stores/chatStore'
import { hasRunningBackgroundTasks } from '../../lib/backgroundTasks'
import { sessionNeedsAttention, useTeamReviewIds } from '../../lib/sessionAttention'
import type { LiveActivityMap } from './useLiveSessionActivity'

export type MobileSessionStatus = {
  runningIds: ReadonlySet<string>
  attentionIds: ReadonlySet<string>
}

type ChatSource = Pick<
  PerSessionState,
  'chatState' | 'connectionState' | 'pendingPermission' | 'pendingPermissions' | 'backgroundAgentTasks'
>

/**
 * Running and waiting sessions for the phone list.
 *
 * A session this page holds a live socket to is read from the chat store, the
 * same records the cards render from (`sessionNeedsAttention`), so a request
 * answered here clears at once instead of on the next poll. Every other
 * session takes its live state from the server. The sidebar snapshot also
 * carries team reviews, including leads whose turn has already ended.
 */
export function deriveMobileSessionStatus(
  tabs: readonly Tab[],
  chatSessions: Readonly<Record<string, ChatSource | undefined>>,
  live: LiveActivityMap,
  teamReviews?: ReadonlySet<string>,
): MobileSessionStatus {
  const runningIds = new Set<string>()
  const attentionIds = new Set<string>()
  const authoritative = new Set<string>()

  for (const [sessionId, session] of Object.entries(chatSessions)) {
    if (!session) continue
    if (session.connectionState === 'connected') authoritative.add(sessionId)
    if (sessionNeedsAttention(session)) {
      attentionIds.add(sessionId)
    } else if (session.chatState !== 'idle' || hasRunningBackgroundTasks(session.backgroundAgentTasks)) {
      runningIds.add(sessionId)
    }
  }

  for (const tab of tabs) {
    if (tab.type === 'session' && tab.status === 'running' && !attentionIds.has(tab.sessionId)) {
      runningIds.add(tab.sessionId)
    }
  }

  for (const [sessionId, state] of live) {
    if (authoritative.has(sessionId)) continue
    if (state === 'waiting') {
      attentionIds.add(sessionId)
      runningIds.delete(sessionId)
    } else if (!attentionIds.has(sessionId)) {
      runningIds.add(sessionId)
    }
  }

  // A connected but idle lead can still have a pending team plan.
  for (const id of teamReviews ?? []) {
    attentionIds.add(id)
    runningIds.delete(id)
  }
  return { runningIds, attentionIds }
}

export function useMobileSessionStatus(
  tabs: readonly Tab[],
  chatSessions: Readonly<Record<string, ChatSource | undefined>>,
  live: LiveActivityMap,
): MobileSessionStatus {
  const teamReviews = useTeamReviewIds()
  return useMemo(() => deriveMobileSessionStatus(tabs, chatSessions, live, teamReviews), [chatSessions, live, tabs, teamReviews])
}

const SUMMARY_BATCH_SIZE = 4

/** Share the existing activity poll with the drawer or H5 list, without opening sockets. */
export function useMobileWaitingSessions(waiting: ReadonlySet<string> | undefined, hiddenProjects: ReadonlySet<string>) {
  const workspace = getPhoneWorkspace()
  const hidden = useMemo(() => new Set([...hiddenProjects].map(normalizePathKey)), [hiddenProjects])
  const borrowed = useRef(new Map<string, SessionListItem>())
  const missing = useSessionStore(useShallow(state => {
    if (!waiting?.size || state.isLoading) return []
    const listed = new Set(state.sessions.map(row => row.id))
    return [...waiting].filter(id => isPhoneWorkspaceSession(id) && !listed.has(id) && !state.archivedSessionIds.has(id))
  }))
  const requestId = useSessionStore(state => waiting?.size ? state.sessionListRequestId : undefined)

  useEffect(() => {
    const expired = new Set<SessionListItem>()
    for (const row of borrowed.current.values()) {
      if (waiting?.has(row.id) && !hidden.has(getSessionProjectCompareKey(row))) continue
      expired.add(row)
      borrowed.current.delete(row.id)
    }
    releaseMobileWaitingSessions(expired)
  }, [waiting, hidden])

  useEffect(() => () => {
    releaseMobileWaitingSessions(new Set(borrowed.current.values()))
    borrowed.current.clear()
  }, [workspace])

  useEffect(() => {
    if (!missing.length) return
    const owner = connectionSignal()
    const request = new AbortController()
    const cancel = () => request.abort()
    owner.addEventListener('abort', cancel)
    const selections = useSessionRuntimeStore.getState().selections
    const current = () => !request.signal.aborted && getPhoneWorkspace() === workspace &&
      (!workspace || workspace.connected) && useSessionStore.getState().sessionListRequestId === requestId
    async function resolveWaiting() {
      const summaries: SessionListItem[] = []
      for (let start = 0; start < missing.length && current(); start += SUMMARY_BATCH_SIZE) {
        const batch = missing.slice(start, start + SUMMARY_BATCH_SIZE)
        const results = await Promise.all(batch.map(id => readMobileSessionSummary(id, request.signal)))
        for (const row of results) {
          if (row && !hidden.has(getSessionProjectCompareKey(row))) summaries.push(row)
        }
      }
      if (!current()) return
      const state = useSessionStore.getState()
      const listed = new Set(state.sessions.map(row => row.id))
      const rows = summaries.filter(({ id }) => {
        const chat = useChatStore.getState().sessions[id]
        if (chat?.connectionState === 'connected' && !sessionNeedsAttention(chat)) return false
        return !listed.has(id) && !state.archivedSessionIds.has(id)
      })
      for (const row of state.hydrateHistoricalSessions(rows, selections)) borrowed.current.set(row.id, row)
    }
    void resolveWaiting()
    return () => {
      cancel()
      owner.removeEventListener('abort', cancel)
    }
  }, [hidden, missing, requestId, workspace])
}
