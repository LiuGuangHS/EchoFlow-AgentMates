import type { TeamTaskAnchor } from '@/api/teams'
import type { TeamDetail, TeamMember, TeamWorkbenchMessage, TeamWorkbenchSnapshot, TeamWorkbenchTask } from '@/types/team'
import {
  getWorkbenchTaskInfo,
  inferTaskOwner,
  lastMemberRosterIndex,
  parseCommunicationMessage,
  sameWorkbenchRun,
  type TaskOwnerAttribution,
  type WorkbenchTaskInfo,
} from './agentTeamsModel'

type HandoffOwner = TaskOwnerAttribution & { member: TeamMember; label: string }
type MessageReference = { messageId: string; timestamp: string }

export type TeamTaskHandoff = WorkbenchTaskInfo & {
  owner?: HandoffOwner
  downstreamIds: string[]
  assignment?: MessageReference & { from: string; selfClaim: boolean }
  report?: MessageReference & { summary: string }
  /** A TaskUpdate request in the owner's transcript. Only the task graph establishes completion. */
  update?: TeamTaskAnchor
  partial: boolean
  // Mailbox recipients name the route. Neither a read receipt nor a human
  // decision is part of the current workbench projection.
  receipt: 'unknown'
  humanAcceptance: 'unknown'
}

export type TeamHandoffExecution = {
  team: TeamDetail
  agentId: string
  anchors: readonly TeamTaskAnchor[]
}

export function timestampMs(value: string | undefined): number | null {
  if (!value) return null
  const parsed = /^\d+$/.test(value) ? Number(value) : Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** Full IDs are scoped. A bare name must identify exactly one roster member. */
export function handoffMember(team: TeamDetail, identity: string | undefined): TeamMember | undefined {
  const key = identity?.trim().toLowerCase()
  if (!key || key === '*') return undefined
  const [match, duplicate] = team.members.filter(member => {
    const id = member.agentId.toLowerCase()
    if (key.includes('@')) return key === id
    return key === id.split('@')[0] || key === member.name?.trim().toLowerCase()
  })
  return duplicate ? undefined : match
}

function downstreamTasks(tasks: Map<string, TeamWorkbenchTask>): Map<string, Set<string>> {
  const edges = new Map<string, Set<string>>()
  function add(source: string, target: string) {
    if (source === target || !tasks.has(source) || !tasks.has(target)) return
    const ids = edges.get(source) ?? new Set<string>()
    ids.add(target)
    edges.set(source, ids)
  }
  for (const task of tasks.values()) {
    for (const id of task.blocks) add(task.id, id)
    for (const id of task.blockedBy) add(id, task.id)
  }
  return edges
}

/** An exclusive lower bound for each current assignment. Prior frames can
 * rule evidence out, but cannot supply a message missing from this frame. */
function evidenceBoundaries(
  snapshot: TeamWorkbenchSnapshot,
  previous: readonly TeamWorkbenchSnapshot[],
  handoffs: Map<string, TeamTaskHandoff>,
): Map<string, number> {
  const boundaries = new Map<string, number>()
  // The boundary scan runs backward. Reuse the last occupied roster slot
  // for every frame and task in the gap, never the selected frame's member.
  const lastSeen = new Map<TeamMember, number>()
  function ownerAt(index: number, member: TeamMember, identity: string | undefined) {
    const recorded = handoffMember(previous[index]!.team, identity)
    if (recorded || !identity) return recorded
    let seen = lastSeen.get(member)
    if (seen === undefined || seen > index) {
      seen = lastMemberRosterIndex(previous, index, member)
      lastSeen.set(member, seen)
    }
    return seen >= 0 ? handoffMember(previous[seen]!.team, identity) : undefined
  }

  const remaining = new Map(snapshot.tasks.filter(task => handoffs.get(task.id)?.owner).map(task => [task.id, task]))
  for (let index = previous.length - 1; index >= 0 && remaining.size; index--) {
    const frame = previous[index]!
    const before = sameWorkbenchRun(frame.team, snapshot.team)
      ? new Map(frame.tasks.map(task => [task.id, task]))
      : undefined
    for (const [id, task] of remaining) {
      const prior = before?.get(id)
      const owner = handoffs.get(id)?.owner?.member
      const oldOwner = prior && owner && ownerAt(index, owner, inferTaskOwner(prior, frame)?.identity)
      const sameOwner = oldOwner && oldOwner.agentId === owner?.agentId && oldOwner.sessionId === owner.sessionId
      const reopened = (prior?.status === 'completed' && task.status !== 'completed') ||
        (prior?.status === 'in_progress' && task.status === 'pending')
      if (sameOwner && prior?.taskListId === task.taskListId && !reopened) {
        remaining.set(id, prior)
        continue
      }
      boundaries.set(id, timestampMs(frame.generatedAt) ?? Infinity)
      remaining.delete(id)
    }
  }
  return boundaries
}

function reportToLead(message: TeamWorkbenchMessage, team: TeamDetail): boolean {
  const lead = team.leadAgentId
  const isLead = (identity: string) => {
    const member = handoffMember(team, identity)
    if (member) return member.agentId === lead || (!lead && member.name === 'team-lead')
    // Archived rosters can omit the lead.
    return identity === lead || identity === 'team-lead' || identity === lead?.split('@')[0]
  }
  if (isLead(message.from)) return false
  if (message.kind === 'broadcast') return true
  return isLead(message.to) && message.recipients.every(isLead)
}

function reportSummary(parsed: ReturnType<typeof parseCommunicationMessage>, team: TeamDetail): string | undefined {
  const { message, body } = parsed
  if (!reportToLead(message, team)) return undefined
  let text: string | undefined
  if (body.kind === 'lifecycle' && body.type === 'idle_notification' && !body.conflictingTaskId) {
    text = body.failureReason || body.result || body.summary
  } else if (body.kind === 'text' && message.kind !== 'system' && !message.protocolType) {
    text = message.summary?.trim() || body.text
  }
  const summary = text?.trim().replace(/\s+/g, ' ')
  if (!summary) return undefined
  return summary.length > 180 ? summary.slice(0, 179).replace(/[\uD800-\uDBFF]$/, '') + '…' : summary
}

function attachUpdates(
  snapshot: TeamWorkbenchSnapshot,
  execution: TeamHandoffExecution,
  handoffs: Map<string, TeamTaskHandoff>,
  boundaries: Map<string, number>,
) {
  const { team } = snapshot
  const selected = timestampMs(snapshot.generatedAt)
  const worker = handoffMember(execution.team, execution.agentId)
  if (!worker || selected === null || !sameWorkbenchRun(team, execution.team)) return
  if (!team.incarnationId && !(team.createdAt && team.leadSessionId)) return
  const created = timestampMs(team.createdAt) ?? -Infinity
  for (const anchor of execution.anchors) {
    const handoff = handoffs.get(anchor.taskId)
    const owner = handoff?.owner?.member
    if (!handoff || owner?.agentId !== worker.agentId || owner.sessionId !== worker.sessionId) continue
    const time = timestampMs(anchor.timestamp)
    if (!anchor.messageId || time === null || time < created || time > selected ||
        time <= (boundaries.get(anchor.taskId) ?? -Infinity) ||
        time < (timestampMs(handoff.assignment?.timestamp) ?? -Infinity)) continue
    if (time >= (timestampMs(handoff.update?.timestamp) ?? -Infinity)) handoff.update = anchor
  }
}

/** A read-only projection keyed by task ID within the selected team run.
 * Pass only the frames preceding the selection in previousSnapshots. */
export function buildTeamHandoffs(
  snapshot: TeamWorkbenchSnapshot,
  { previousSnapshots = [], execution }: {
    previousSnapshots?: readonly TeamWorkbenchSnapshot[]
    execution?: TeamHandoffExecution
  } = {},
): Map<string, TeamTaskHandoff> {
  const { team } = snapshot
  const tasks = new Map(snapshot.tasks.map(task => [task.id, task]))
  const downstream = downstreamTasks(tasks)
  const created = timestampMs(team.createdAt) ?? -Infinity
  const selected = timestampMs(snapshot.generatedAt)
  const partial = Boolean(snapshot.contentTruncated || snapshot.omittedMessageCount)
  const handoffs = new Map<string, TeamTaskHandoff>()
  for (const task of tasks.values()) {
    const owner = inferTaskOwner(task, snapshot)
    const member = handoffMember(team, owner?.identity)
    const label = member?.name && handoffMember(team, member.name) === member ? member.name : member?.agentId
    const handoff: TeamTaskHandoff = {
      ...getWorkbenchTaskInfo(task, tasks),
      downstreamIds: [...(downstream.get(task.id) ?? [])],
      partial, receipt: 'unknown', humanAcceptance: 'unknown',
    }
    if (owner && member && label && !(partial && owner.inferred)) {
      handoff.owner = { ...owner, member, label }
    }
    handoffs.set(task.id, handoff)
  }

  // The mailbox is in send order. Each new assignment starts a new evidence
  // window even when the same agent takes the task back between two polls.
  const boundaries = evidenceBoundaries(snapshot, previousSnapshots, handoffs)
  for (const raw of snapshot.messages) {
    if (!raw.taskId && !raw.text.trimStart().startsWith('{')) continue
    const parsed = parseCommunicationMessage(raw)
    const { message, body } = parsed
    const taskId = message.taskId ?? (body.kind === 'assignment' ? body.taskId : undefined)
    const handoff = taskId && handoffs.get(taskId)
    if (!taskId || !handoff) continue
    const time = timestampMs(message.timestamp)
    if (!message.id || time === null || time < created || (selected !== null && time > selected) ||
        time <= (boundaries.get(taskId) ?? -Infinity)) continue
    if (message.bodyTruncated) handoff.partial = true
    if (!handoff.owner) continue
    const { member } = handoff.owner
    const ref = { messageId: message.id, timestamp: message.timestamp }
    if (body.kind === 'assignment') {
      handoff.assignment = undefined
      handoff.report = undefined
      if (message.bodyTruncated || (body.taskId && body.taskId !== taskId) ||
          message.recipients.length !== 1 || handoffMember(team, message.recipients[0]) !== member ||
          handoffMember(team, message.to) !== member || !message.from.trim()) continue
      handoff.assignment = { ...ref, from: message.from, selfClaim: handoffMember(team, message.from) === member }
      continue
    }
    if (handoffMember(team, message.from) !== member ||
        time < (timestampMs(handoff.assignment?.timestamp) ?? -Infinity)) continue
    if (message.bodyTruncated) {
      handoff.report = undefined
      continue
    }
    const summary = reportSummary(parsed, team)
    if (summary) handoff.report = { ...ref, summary }
  }

  for (const handoff of handoffs.values()) {
    if (handoff.owner?.inferred && !handoff.assignment) {
      handoff.owner = undefined
      handoff.report = undefined
    }
  }

  if (execution) attachUpdates(snapshot, execution, handoffs, boundaries)
  return handoffs
}
