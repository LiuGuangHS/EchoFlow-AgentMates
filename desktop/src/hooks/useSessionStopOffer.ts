import { t } from '../i18n'
import { hasRunningSubagentTasks } from '../lib/backgroundTasks'
import { captureTeamStop, isSessionTeamRunning, matchesTeamControl } from '../lib/teamRunning'
import { useChatStore } from '../stores/chatStore'
import { useTabStore } from '../stores/tabStore'
import { useTeamPlanStore } from '../stores/teamPlanStore'
import { useTeamStore } from '../stores/teamStore'
import { useUIStore } from '../stores/uiStore'

/**
 * What Stop would stop in this session, if anything: the running turn, or —
 * with the turn idle — background subagents or a running team. A team member's
 * or subagent's own session never offers Stop; its lead owns that.
 *
 * The composer and the 轨迹 toolbar both offer Stop. The rule lives here so the
 * view that hides the composer cannot drift from the one it replaces.
 */
export type SessionStopOffer = { kind: 'turn' | 'background'; stop: () => boolean } | null

export function useSessionStopOffer(sessionId: string | null | undefined): SessionStopOffer {
  const isMemberSession = useTeamStore((state) => sessionId ? !!state.getMemberBySessionId(sessionId) : false)
  const isSubagentTab = useTabStore((state) =>
    sessionId ? state.tabs.find((tab) => tab.sessionId === sessionId)?.type === 'subagent' : false,
  )
  const turnRunning = useChatStore((state) => sessionId ? (state.sessions[sessionId]?.chatState ?? 'idle') !== 'idle' : false)
  const turnId = useChatStore(state => sessionId ? state.sessions[sessionId]?.stopTurnId ?? null : null)
  const stopGeneration = useChatStore(state => state.stopGeneration)
  const hasRunningSubagents = useChatStore((state) =>
    sessionId ? hasRunningSubagentTasks(state.sessions[sessionId]?.backgroundAgentTasks) : false,
  )
  // Approved team processes are tracked by their plan, not background-agent
  // notifications. Keep Stop available after the review card is dismissed.
  const entry = useTeamPlanStore(state => sessionId ? state.bySession[sessionId] : undefined)
  const teamRunning = useTeamStore(state => sessionId
    ? isSessionTeamRunning(sessionId, entry, state.workbenchesBySession[sessionId]) : false)
  if (!sessionId || isMemberSession || isSubagentTab) return null
  const teamOnly = !turnRunning && !hasRunningSubagents
  if (teamOnly && !teamRunning) return null
  const target = captureTeamStop(entry)
  return {
    kind: turnRunning ? 'turn' : 'background',
    stop: () => {
      const current = useTeamPlanStore.getState().bySession[sessionId]
      if (!matchesTeamControl(sessionId, target, current) ||
          (teamOnly && !isSessionTeamRunning(sessionId, current, useTeamStore.getState().workbenchesBySession[sessionId]))) {
        useUIStore.getState().addToast({ type: 'error', message: t('chat.stopTargetChanged') })
        return false
      }
      return stopGeneration(sessionId, { turnId, team: target.team })
    },
  }
}
