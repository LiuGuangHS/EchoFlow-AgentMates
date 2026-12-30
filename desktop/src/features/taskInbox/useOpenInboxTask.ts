import { useCallback, useEffect, useRef } from 'react'
import { connectionSignal } from '@/api/connectionLifetime'
import { sessionsApi } from '@/api/sessions'
import { useTranslation } from '@/i18n'
import { approvalConnectionReady, getPendingPermission, useChatStore } from '@/stores/chatStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useTabStore } from '@/stores/tabStore'
import { useTeamPlanStore } from '@/stores/teamPlanStore'
import { useTrajectoryViewStore } from '@/stores/trajectoryViewStore'
import { useUIStore } from '@/stores/uiStore'
import { useWorkspaceChatContextStore } from '@/stores/workspaceChatContextStore'
import type { AttentionDecision } from '../../../../src/shared/sessionAttentionSnapshot'
import type { TaskInboxItem } from './taskInboxModel'

type Target = AttentionDecision | 'review'

/** Navigation can wait for a cold socket. Only the original card may receive it. */
function locatePermission(id: string, decision: Exclude<AttentionDecision, { kind: 'team_plan' }>, controller: AbortController) {
  const { signal } = controller
  function check() {
    const session = useChatStore.getState().sessions[id]
    if (!session || signal.aborted || !approvalConnectionReady(session)) return
    const card = getPendingPermission(session, decision.requestId)
    if (!card && !session.connectionSnapshotReady) return
    if (card && !card.sourceConflict && card.toolName === decision.toolName &&
        (!decision.requestInstanceId || card.requestInstanceId === decision.requestInstanceId) &&
        (!decision.toolUseId || card.toolUseId === decision.toolUseId)) {
      const { requestId, requestInstanceId } = card
      useTrajectoryViewStore.getState().revealInChat(id, { permission: { requestId, requestInstanceId } })
    }
    controller.abort()
  }
  const unsubscribe = useChatStore.subscribe(check)
  signal.addEventListener('abort', unsubscribe, { once: true })
  check()
}

export function useOpenInboxTask(onNavigate?: () => void) {
  const t = useTranslation()
  const current = useRef<AbortController | null>(null)
  useEffect(() => () => current.current?.abort(), [])
  const owner = connectionSignal()
  return useCallback(async (item: TaskInboxItem, target?: Target) => {
    if (owner.aborted) return
    current.current?.abort()
    const controller = new AbortController()
    current.current = controller
    const { signal } = controller
    const { id } = item.session
    const cancel = () => controller.abort()
    owner.addEventListener('abort', cancel, { once: true })
    const timer = window.setTimeout(cancel, 15_000)
    const unsubscribe = useTabStore.subscribe((next, prev) => {
      if (next.activeTabId !== prev.activeTabId && next.activeTabId !== id) cancel()
    })
    const stopOnArchive = useSessionStore.subscribe((next, prev) => {
      if (next.sessions === prev.sessions) return
      const session = next.sessions.find(row => row.id === id)
      if (session?.archived || (!session && prev.sessions.some(row => row.id === id))) cancel()
    })
    signal.addEventListener('abort', () => {
      owner.removeEventListener('abort', cancel)
      window.clearTimeout(timer)
      unsubscribe()
      stopOnArchive()
    }, { once: true })

    const known = () => useSessionStore.getState().sessions.find(session => session.id === id)
    const summary = known() ?? await sessionsApi.getSummary(id, { signal, timeout: 5_000 }).catch(() => null)
    if (signal.aborted) return
    if (!summary || summary.id !== id || summary.archived || known()?.archived) {
      useUIStore.getState().addToast({ type: 'warning', message: t('inbox.unavailable') })
      return cancel()
    }
    useSessionStore.getState().openHistoricalSession(known() ?? summary)
    if (signal.aborted || useTabStore.getState().activeTabId !== id) return cancel()
    useChatStore.getState().connectToSession(id)
    if (signal.aborted) return
    onNavigate?.()
    if (!target) return cancel()
    if (target === 'review') {
      useWorkspaceChatContextStore.getState().openPendingReview(id)
      return cancel()
    }

    useTrajectoryViewStore.getState().setMode(id, 'chat')
    if (target.kind !== 'team_plan') return locatePermission(id, target, controller)
    await useTeamPlanStore.getState().refresh(id)
    if (signal.aborted) return
    const { planId, incarnationId, revision } = target
    const reviewTarget = { sessionId: id, planId, incarnationId, expectedRevision: revision }
    signal.addEventListener('abort', () => {
      if (useTeamPlanStore.getState().reviewTarget === reviewTarget) useTeamPlanStore.setState({ reviewTarget: undefined })
    }, { once: true })
    useTeamPlanStore.setState({ reviewTarget })
  }, [onNavigate, owner, t])
}
