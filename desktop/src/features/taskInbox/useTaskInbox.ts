import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { ApiError } from '@/api/client'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { sessionsApi } from '@/api/sessions'
import { isDocumentVisible } from '@/hooks/useSessionListAutoRefresh'
import { useTranslation } from '@/i18n'
import { notifyDesktop } from '@/lib/desktopNotifications'
import { needsReview } from '@/lib/workspace/reviewNote'
import { approvalConnectionReady, listPendingPermissions, useChatStore } from '@/stores/chatStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useTeamPlanStore } from '@/stores/teamPlanStore'
import { useUIStore } from '@/stores/uiStore'
import { useWorkspaceChatContextStore } from '@/stores/workspaceChatContextStore'
import type { SessionListItem } from '@/types/session'
import { decisionIdentity, type AttentionSnapshot, type SessionAttention } from '../../../../src/shared/sessionAttentionSnapshot'
import { bindInboxHost, changeReminder, readReminderFile, REMINDER_STORAGE_KEY, type InboxReminder } from './inboxReminders'
import { needsDecision, taskInboxItem, type LocalInboxState, type TaskInboxItem } from './taskInboxModel'

const POLL_MS = 5_000
const SUMMARY_BATCH_SIZE = 4

type ReadResult = {
  owner: AbortSignal
  snapshot: AttentionSnapshot
  extra: SessionListItem[]
  unavailable: Set<string>
  stale?: boolean
}

// Preserve row identities across token deltas. Only a decision, goal, failure
// or completed connection sync needs to wake the sidebar.
function createCardSelector() {
  let previous = new Map<string, LocalInboxState>()
  return (state: ReturnType<typeof useChatStore.getState>) => {
    const rows = new Map<string, LocalInboxState>()
    for (const [id, session] of Object.entries(state.sessions)) {
      if (!session) continue
      const synced = approvalConnectionReady(session)
      const permissions = listPendingPermissions(session)
      const waitingTeam = session.activeGoal?.status === 'waiting_team'
      const tail = session.messages[session.messages.length - 1]
      const failure = tail?.type === 'error' ? tail.id : undefined
      if (!synced && !permissions.length && !waitingTeam && !failure) continue
      const old = previous.get(id)
      const same = old && old.synced === synced && old.waitingTeam === waitingTeam && old.failure === failure &&
        old.permissions.length === permissions.length && permissions.every((value, i) => value === old.permissions[i])
      rows.set(id, same ? old : { synced, permissions, waitingTeam, failure })
    }
    previous = rows
    return rows
  }
}

async function fetchMissing(
  snapshot: AttentionSnapshot,
  signal: AbortSignal,
  visible: boolean,
  cached: ReadonlyMap<string, SessionListItem>,
) {
  const known = new Set(useSessionStore.getState().sessions.map(session => session.id))
  const ids = new Set<string>()
  const extra: SessionListItem[] = []
  if (snapshot.hostId) {
    for (const item of readReminderFile()?.reminders ?? []) {
      if (item.hostId === snapshot.hostId) ids.add(item.sessionId)
    }
  }
  if (visible) {
    const completed: SessionAttention[] = []
    for (const row of snapshot.sessions) {
      if (row.activityState !== 'completed') ids.add(row.id)
      else if (!known.has(row.id)) completed.push(row)
    }
    for (const [id, notes] of Object.entries(useWorkspaceChatContextStore.getState().reviewNotesBySession)) {
      if (notes?.some(needsReview)) ids.add(id)
    }
    // The host owns the 48-hour window. Keep transitions we already saw and
    // hydrate only the newest batch, without paging back on every poll.
    completed.sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))
    for (const [rank, { id }] of completed.entries()) {
      if (ids.has(id)) continue
      const summary = cached.get(id)
      if (summary) extra.push(summary)
      else if (rank < SUMMARY_BATCH_SIZE) ids.add(id)
    }
  }
  const missing = [...ids].filter(id => !known.has(id))
  const unavailable = new Set<string>()
  const verified = new Set<SessionListItem>()
  let stale = false
  // A single slow or deleted conversation must not discard other decisions.
  for (let start = 0; start < missing.length && !signal.aborted; start += SUMMARY_BATCH_SIZE) {
    const batch = missing.slice(start, start + SUMMARY_BATCH_SIZE)
    const results = await Promise.allSettled(batch.map(id => sessionsApi.getSummary(id, { signal, timeout: 5_000 })))
    for (const [index, result] of results.entries()) {
      const id = batch[index]!
      if (result.status === 'fulfilled' && result.value?.id === id) {
        if (result.value.archived) {
          unavailable.add(id)
          continue
        }
        verified.add(result.value)
        extra.push(result.value)
      } else if (result.status === 'rejected' && result.reason instanceof ApiError && result.reason.status === 404) {
        unavailable.add(id)
      } else {
        stale = true
        const summary = cached.get(id)
        if (summary) extra.push(summary)
      }
    }
  }
  return { extra, verified, unavailable, stale }
}

function useHostAttention(visible: boolean, reminders: InboxReminder[] | undefined, owner: AbortSignal) {
  const [result, setResult] = useState<ReadResult>()
  const current = result?.owner === owner ? result : undefined
  // A later poll must see removals even if React batches both reads into one render.
  const latest = useRef<ReadResult>()
  const verifiedSummaries = useRef<ReadonlySet<SessionListItem>>()
  const publish = useCallback((next: ReadResult | undefined) => {
    latest.current = next
    setResult(next)
  }, [])
  const hasReminders = !!reminders?.length
  // Probe once per connection. A reminder for a different host must not keep
  // the hidden inbox polling this one.
  const enabled = visible || (hasReminders && (!current || (!current.snapshot.hostId && !!current.stale) ||
    reminders.some(reminder => reminder.hostId === current.snapshot.hostId)))
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  const forget = useCallback((ids: string[]) => {
    if (!ids.length || owner.aborted) return
    const last = latest.current
    if (last?.owner === owner) publish({
      ...last,
      extra: last.extra.filter(row => !ids.includes(row.id)),
      unavailable: new Set([...last.unavailable, ...ids]),
    })
    refresh()
  }, [owner, publish, refresh])
  useEffect(() => {
    if (!enabled) {
      if (!hasReminders) publish(undefined)
      return
    }
    let timer: number | undefined
    let controller: AbortController | undefined
    let disposed = false
    async function poll() {
      window.clearTimeout(timer)
      controller?.abort()
      if (disposed || owner.aborted || !isDocumentVisible()) return
      controller = new AbortController()
      const { signal } = controller
      const active = () => !disposed && !signal.aborted && !owner.aborted
      // A storage event can start a poll and run the expiry effect in the same
      // render. Invalidate the previous check immediately, keeping the rows visible.
      verifiedSummaries.current = undefined
      try {
        const snapshot = await sessionsApi.getAttention(signal)
        if (!active()) return
        bindInboxHost(owner, snapshot.hostId)
        const previous = latest.current
        const cached = previous?.owner === owner && previous.snapshot.hostId === snapshot.hostId
          ? previous.extra : []
        const cachedById = new Map(cached.map(row => [row.id, row]))
        const { verified, ...summaries } = await fetchMissing(snapshot, signal, visible, cachedById)
        if (active()) {
          verifiedSummaries.current = verified
          publish({ owner, snapshot, ...summaries })
        }
      } catch {
        const last = latest.current
        if (active()) publish(last?.owner === owner ? { ...last, stale: true } : {
          owner, snapshot: { version: 1, scope: 'attention', sessions: [], complete: false },
          extra: [], unavailable: new Set(), stale: true,
        })
      } finally {
        if (active()) timer = window.setTimeout(poll, POLL_MS)
      }
    }
    void poll()
    document.addEventListener('visibilitychange', poll)
    return () => {
      disposed = true
      verifiedSummaries.current = undefined
      window.clearTimeout(timer)
      controller?.abort()
      document.removeEventListener('visibilitychange', poll)
    }
  }, [enabled, hasReminders, owner, publish, revision, visible])
  return { result: enabled ? current : undefined, enabled, refresh, forget, verifiedSummaries }
}

export function useTaskInbox(
  visible: boolean,
  sessions: SessionListItem[],
  running: ReadonlySet<string>,
) {
  const t = useTranslation()
  const owner = useSyncExternalStore(subscribeConnection, connectionSignal)
  const [file, setFile] = useState(readReminderFile)
  const { result, enabled, refresh, forget, verifiedSummaries } = useHostAttention(visible, file?.reminders, owner)
  const hostId = result?.snapshot.hostId
  const complete = !!result?.snapshot.complete && !result.stale
  const selectCards = useMemo(createCardSelector, [])
  const cards = useChatStore(useShallow(state => enabled ? selectCards(state) : undefined))
  const plans = useTeamPlanStore(state => enabled ? state.bySession : undefined)
  const notes = useWorkspaceChatContextStore(state => enabled ? state.reviewNotesBySession : undefined)
  const items = useMemo(() => {
    const items = new Map<string, TaskInboxItem>()
    if (!enabled) return items
    const host = new Map(result?.snapshot.sessions.map(row => [row.id, row]))
    const reminders = new Map(file?.reminders.filter(item => item.hostId === hostId).map(item => [item.sessionId, item]))
    const now = Date.now()
    const known = new Set(sessions.map(session => session.id))
    const extra = result?.extra.filter(session => !known.has(session.id)) ?? []
    for (const session of [...sessions, ...extra]) {
      if (session.archived) continue
      const { id } = session
      const entry = plans?.[id]
      items.set(id, taskInboxItem({
        session,
        local: cards?.get(id),
        host: host.get(id),
        complete,
        plan: entry?.error ? undefined : entry?.plan,
        running: running.has(id),
        reviewCount: notes?.[id]?.filter(needsReview).length ?? 0,
        reminder: reminders.get(id),
        now,
      }))
    }
    return items
  }, [cards, complete, enabled, file, hostId, notes, plans, result, running, sessions])

  const attention = useMemo(() => {
    const ids = new Set<string>()
    const rows: SessionListItem[] = []
    for (const item of items.values()) {
      if (needsDecision(item) && !item.reminder) {
        ids.add(item.session.id)
        rows.push(item.session)
      }
    }
    return { ids, rows }
  }, [items])

  useEffect(() => {
    const read = (event: StorageEvent) => {
      if (event.key === REMINDER_STORAGE_KEY || event.key === null) setFile(readReminderFile())
    }
    window.addEventListener('storage', read)
    return () => window.removeEventListener('storage', read)
  }, [])

  const remind = useCallback((item: TaskInboxItem, until: number | null) => {
    if (owner.aborted || !hostId) return false
    const next = changeReminder(hostId, item.session.id, until ? { until, signals: item.signals } : null, item.reminder)
    if (next) setFile(next)
    else useUIStore.getState().addToast({ type: 'error', message: t('inbox.reminderFailed') })
    return !!next
  }, [hostId, owner, t])

  useEffect(() => {
    if (!hostId || !file || owner.aborted) return
    let earliest = Infinity
    const now = Date.now()
    for (const reminder of file.reminders) {
      if (reminder.hostId !== hostId) continue
      const item = items.get(reminder.sessionId)
      if (!item) {
        if (result?.unavailable.has(reminder.sessionId) || sessions.some(row => row.id === reminder.sessionId && row.archived)) {
          const next = changeReminder(hostId, reminder.sessionId, null, reminder)
          if (next) setFile(next)
        }
        continue
      }
      if (item.reminder && reminder.until > now) {
        earliest = Math.min(earliest, reminder.until)
        continue
      }
      // Only a page row or the exact summary verified by this poll may claim a reminder.
      if (!sessions.includes(item.session) && !verifiedSummaries.current?.has(item.session)) continue
      const next = changeReminder(hostId, reminder.sessionId, null, reminder)
      if (!next) continue
      setFile(next)
      // A live permission gets its notification in chatStore. A cold chat has
      // no socket to announce its new approvals.
      const cold = !cards?.get(reminder.sessionId)?.synced
      const newDecision = item.decisions.some(decision =>
        (decision.kind === 'team_plan' || cold) && !reminder.signals.includes(decisionIdentity(decision)))
      const due = reminder.until <= now
      if (due || item.execution === 'failed' || newDecision) {
        const title = t('inbox.reminder')
        const body = item.session.title || t('tabs.untitled')
        // An expiry can run in a hidden window with OS notifications disabled.
        // Keep the reminder visible until dismissed, only after claiming it.
        if (due) useUIStore.getState().addToast({ type: 'info', message: `${title} · ${body}`, duration: 0 })
        void notifyDesktop({
          title, body,
          scheduledOwner: owner,
          dedupeKey: JSON.stringify(['reminder', hostId, reminder.sessionId, reminder.until]),
          target: { type: 'session', sessionId: reminder.sessionId },
        })
      }
    }
    if (Number.isFinite(earliest)) {
      const timer = window.setTimeout(() => setFile(readReminderFile()), Math.min(earliest - now, 2_147_483_647))
      return () => window.clearTimeout(timer)
    }
  }, [cards, file, hostId, items, owner, result, sessions, t, verifiedSummaries])

  return {
    attention, items, refresh, forget, complete,
    stale: !!result?.stale,
    remind: hostId && file ? remind : undefined,
  }
}
