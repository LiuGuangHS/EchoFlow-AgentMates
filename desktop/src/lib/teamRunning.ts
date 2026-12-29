import { teamStopTarget } from '../../../src/shared/stopTarget'
import type { TeamPlanRecord } from '../../../src/shared/teamPlan'
import type { TeamRuntimeControl } from '../api/teamPlans'
import { getMemberWorkState, resolveTeamMemberIdentity } from '../components/agentTeams/agentTeamsModel'
import type { TeamPlanEntry } from '../stores/teamPlanStore'
import type { TeamWorkbenchSnapshot, TeamWorkbenchTimeline } from '../types/team'

/**
 * Whether an Agent Team is still working on behalf of a lead session whose own
 * turn may be idle (#1524). Stop, the tab's running dot and the close-tab
 * confirmation all ask this, so they cannot disagree about what "running" means.
 *
 * It takes the raw inputs rather than reading stores so a selector can read
 * each store separately and stay cheap: neither touches the transcript.
 */

/** An approved plan whose team was launched and has not ended. */
export function isTeamPlanActive(plan: { state: string } | null | undefined): boolean {
  return plan?.state === 'launching' || plan?.state === 'running'
}

/**
 * Stop pauses a running team without ending its plan, so the plan alone keeps
 * saying "running" after every member is already stopped or exited. False when
 * there is no roster to judge by.
 */
export function areTeamMembersAllStopped(team: TeamWorkbenchSnapshot['team'] | null | undefined): boolean {
  if (!team) return false
  const members = team.members.filter((member) => !resolveTeamMemberIdentity(team, member.agentId).isLead)
  return members.length > 0 && members.every((member) => {
    const work = getMemberWorkState(member)
    return work === 'stopped' || work === 'exited'
  })
}

type RunningPlan = { state: string } & Partial<Pick<TeamPlanRecord, 'sessionId' | 'teamName' | 'incarnationId' | 'launch'>>

export function isTeamMemberHeld(member: TeamRuntimeControl['members'][number]): boolean {
  return member.state === 'paused' || member.state === 'start_failed' || member.state === 'waiting_approval'
}

export function isTeamRunning(
  plan: RunningPlan | null | undefined,
  snapshot: Pick<TeamWorkbenchSnapshot, 'team' | 'deletedAt' | 'native'> | null | undefined,
  control?: TeamRuntimeControl,
): boolean {
  if (!plan || !isTeamPlanActive(plan)) return false
  if (plan.state === 'launching') return true

  // The control roster comes with the plan. Workbench polling can lag a pause
  // or resume. An unconfirmed exit is still work at risk when closing the tab.
  if (control?.state === 'pausing' || control?.state === 'resuming') return true
  // An incremental launch can add a live worker to a paused parent.
  if (control?.state === 'paused' || control?.members.length) {
    return control.members.some(member => {
      if (member.state === 'waiting_approval') return control.state === 'running'
      if (member.state === 'unknown') return control.state !== 'paused'
      return !isTeamMemberHeld(member) && member.state !== 'stopped' && member.state !== 'completed'
    })
  }

  const team = snapshot?.team
  if (!team || (plan.teamName && plan.teamName !== team.name) ||
      (team.leadSessionId && plan.sessionId && team.leadSessionId !== plan.sessionId) ||
      (team.incarnationId && plan.incarnationId && team.incarnationId !== plan.incarnationId)) return true
  // An addition can reuse the team identity while the roster still contains
  // only the stopped workers of the previous launch. Legacy rows may lack ids.
  if (plan.launch?.memberIds) {
    const sessions = new Set(team.members.map(member => member.sessionId).filter(Boolean))
    if (sessions.size && Object.values(plan.launch.memberIds).some(id => !sessions.has(id))) return true
  }
  return !snapshot.deletedAt && snapshot.native?.state !== 'stopped' && !areTeamMembersAllStopped(team)
}

export function isSessionTeamRunning(
  sessionId: string, entry: TeamPlanEntry | undefined, timeline: TeamWorkbenchTimeline | undefined,
): boolean {
  if (!entry?.plan || (entry.plan.sessionId && entry.plan.sessionId !== sessionId)) return false
  const frames = timeline?.snapshots
  return isTeamRunning(entry.plan, frames?.[frames.length - 1], entry.control)
}

export function captureTeamStop(entry: TeamPlanEntry | undefined) {
  return { team: teamStopTarget(entry?.plan), controlRevision: entry?.control?.revision }
}

// A pause/resume can replace the work without changing the wire target. Keep
// the original approval on the request for the server's own approval check.
export function matchesTeamControl(
  sessionId: string, captured: ReturnType<typeof captureTeamStop>, entry: TeamPlanEntry | undefined,
): boolean {
  if (entry?.plan?.sessionId && entry.plan.sessionId !== sessionId) return false
  const current = teamStopTarget(entry?.plan)
  return captured.team?.incarnationId === current?.incarnationId &&
    captured.team?.planId === current?.planId && captured.team?.parentPlanId === current?.parentPlanId &&
    (captured.controlRevision ?? 0) === (entry?.control?.revision ?? 0)
}
