import { create } from 'zustand'
import { teamsApi } from '../api/teams'
import { ApiError } from '../api/client'
import { connectionSignal, subscribeConnection } from '../api/connectionLifetime'
import { t } from '../i18n'
import { getPhoneWorkspace } from '../lib/phoneWorkspace'
import type { TeamTaskAnchor } from '../api/teams'
import type { SessionHistoryPage } from '../api/sessions'
import type {
  TeamSummary,
  TeamDetail,
  TeamMember,
  TeamMemberActivity,
  TeamMemberAutoRetry,
  AgentColor,
  TeamWorkbenchSessionTimeline,
  TeamWorkbenchSnapshot,
  TeamWorkbenchTimeline,
} from '../types/team'
import { AGENT_COLORS, teamMemberSessionId } from '../types/team'
import type {
  AgentTaskNotification,
  TeamMemberStatus,
  UIMessage,
} from '../types/chat'
import {
  useChatStore,
  type PendingPermission,
  extractVisibleTeammateMessages,
  mapHistoryMessagesToUiMessages,
  memberDeliveryRefusal,
  mergeReconstructedRunActivity,
  reconstructRunActivityFromTranscript,
  settleAgentRunSession,
} from './chatStore'
import { useTabStore, type Tab } from './tabStore'
import type { TeamPlanEntry } from './teamPlanStore'
import { releaseWorkspaceSession } from '../lib/workspace/releaseSession'
import { useActivityPanelStore } from './activityPanelStore'
import type { MessageEntry } from '../types/session'
import type { RuntimeSelection } from '../types/runtime'

const MEMBER_POLL_INTERVAL_MS = 1500
const MEMBER_TRANSCRIPT_MATCH_WINDOW_MS = 120_000
const WORKBENCH_HISTORY_LIMIT = 200
const TEAM_DISCOVERY_TTL_MS = 5_000
const ABSENT_WORKBENCH_TTL_MS = 60_000

/** Generate a synthetic sessionId for team member tabs */
export const memberSessionId = teamMemberSessionId

/** Module-level timer for polling member transcript */
let memberPollTimer: ReturnType<typeof setInterval> | null = null
let polledMemberSessionId: string | null = null
const memberTranscriptCursors = new Map<string, {
  teamName: string
  incarnationId?: string
  incarnationKey: string
  tail: { signature: string; cursor: string; afterOrdinal: number }
}>()
const memberTranscriptEntries = new Map<string, MessageEntry[]>()
const memberTranscriptNotifications = new Map<string, AgentTaskNotification[]>()
const memberRefreshGenerations = new Map<string, number>()
const memberRefreshRequests = new Map<string, {
  storeGeneration: number
  lifecycleGeneration: number
  incarnationKey: string
  token: object
  promise: Promise<void>
}>()
const initialMemberSessionLoads = new Map<string, Promise<void>>()
const workbenchRefreshes = new Map<string, { sessionId?: string; order: number }>()
// A name-only request first learns its lead when the response arrives.
let workbenchReadOrder = 0
const publishedWorkbenchReads = new Map<string, number>()
const pendingWorkbenchLoads = new Map<string, number>()
type AwaitingMemberReply = {
  optimisticId?: string
  delivery?: 'sending' | 'accepted' | 'uncertain' | 'refused'
  deferredPromptKeys?: Set<string>
  content: string
  sentAt: number
  baselineMessageKeys: Set<string>
  /**
   * The failure on record when the message went to a failed member (`null`
   * when it had no reason). The message answers that failure, which stays on
   * record until the runtime delivers the message, so only a different one
   * ends the wait.
   */
  failureAtSend?: string | null
  waitingForResume?: boolean
}
const awaitingMemberReplies = new Map<string, AwaitingMemberReply[]>()
const teamLifecycleGenerations = new Map<string, number>()
const teamDiscoveries = new Map<string, { explicit?: number; background?: number }>()
const teamDiscoveryCompletedAt = new Map<string, number>()
const absentWorkbenchCheckedAt = new Map<string, number>()
const deletedTeamNames = new Set<string>()
const deletedTeamIncarnations = new Set<string>()
const deletedTeamLifecycles = new Map<string, {
  leadSessionId?: string
  incarnationId?: string
  createdAt?: number
  deletedAt: number
}>()
const teamCreations = new Map<string, {
  leadSessionId: string
  identity?: TeamLifecycleIdentity
  timers: Array<ReturnType<typeof setTimeout>>
}>()
let teamStoreGeneration = 0

function clearTeamRetryTimers(teamName?: string) {
  for (const name of teamName ? [teamName] : teamCreations.keys()) {
    teamCreations.get(name)?.timers.forEach(clearTimeout)
    teamCreations.delete(name)
  }
}

function pendingTeamCreation(state: TeamStore, teamName: string) {
  const creation = teamCreations.get(teamName)
  if (creation && !state.workbenchesBySession[creation.leadSessionId]?.snapshots.length) return creation
}

function createMemberSessionState() {
  return {
    messages: [] as UIMessage[],
    chatState: 'idle' as const,
    connectionState: 'connected' as const,
    streamingText: '',
    streamingToolInput: '',
    activeToolUseId: null,
    activeToolName: null,
    activeThinkingId: null,
    pendingPermission: null,
    pendingComputerUsePermission: null,
    tokenUsage: { input_tokens: 0, output_tokens: 0 },
    streamingResponseChars: 0,
    elapsedSeconds: 0,
    statusVerb: '',
    slashCommands: [],
    agentTaskNotifications: {},
    backgroundAgentTasks: {},
    historyMutationEpoch: 0,
    agentStreamRevision: 0,
    elapsedTimer: null,
  }
}

function normalizeMemberStatus(status: string | undefined): TeamMember['status'] {
  // The watcher reports a failed member as `error`, the REST roster as `failed`.
  if (status === 'running' || status === 'idle' || status === 'completed' || status === 'error') {
    return status
  }
  return status === 'failed' ? 'error' : 'idle'
}

function normalizeMemberActivity(activity: unknown): TeamMemberActivity | undefined {
  return activity === 'active' ||
    activity === 'idle' ||
    activity === 'exited' ||
    activity === 'stopped' ||
    activity === 'restarting' ||
    activity === 'unknown'
    ? activity
    : undefined
}

function normalizeMemberLastError(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function normalizeMemberAutoRetry(value: unknown): TeamMemberAutoRetry | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { attempt, max, nextAt } = value as Record<string, unknown>
  return typeof attempt === 'number' && Number.isFinite(attempt) &&
    typeof max === 'number' && Number.isFinite(max) &&
    typeof nextAt === 'number' && Number.isFinite(nextAt)
    ? { attempt, max, nextAt }
    : undefined
}

function toTeamMember(raw: Record<string, unknown>): TeamMember {
  return {
    agentId: (raw.agentId as string) || '',
    name: raw.name as string | undefined,
    role:
      (raw.agentType as string) ||
      (raw.role as string) ||
      (raw.name as string) ||
      (raw.agentId as string) ||
      '',
    status: normalizeMemberStatus(raw.status as string | undefined),
    activity: normalizeMemberActivity(raw.activity),
    // The roster omits both once they clear, so a fresh read always replaces them.
    lastError: normalizeMemberLastError(raw.lastError),
    autoRetry: normalizeMemberAutoRetry(raw.autoRetry),
    currentTask: raw.currentTask as string | undefined,
    color: raw.color as AgentColor | undefined,
    sessionId: raw.sessionId as string | undefined,
    model: typeof raw.model === 'string' ? raw.model : undefined,
    providerId: raw.providerId === null ? null : typeof raw.providerId === 'string' ? raw.providerId : undefined,
    providerName: typeof raw.providerName === 'string' ? raw.providerName : undefined,
    effortLevel: typeof raw.effortLevel === 'string' ? raw.effortLevel : undefined,
  }
}

function toTeamDetail(raw: Record<string, unknown>): TeamDetail {
  const rawMembers = Array.isArray(raw.members) ? raw.members : []
  return {
    name: typeof raw.name === 'string' ? raw.name : '',
    incarnationId: typeof raw.incarnationId === 'string' ? raw.incarnationId : undefined,
    leadAgentId: typeof raw.leadAgentId === 'string' ? raw.leadAgentId : undefined,
    leadSessionId: typeof raw.leadSessionId === 'string' ? raw.leadSessionId : undefined,
    members: rawMembers.map((member) => toTeamMember(member as Record<string, unknown>)),
    createdAt: raw.createdAt != null ? String(raw.createdAt) : undefined,
  }
}

export function teamIdentityKey(team: TeamDetail): string | undefined {
  if (team.incarnationId) return team.incarnationId
  if (!team.createdAt || !team.leadSessionId) return undefined
  return `legacy:${team.name}:${team.leadSessionId}:${team.createdAt}`
}

function sameWorkbenchRun(left: TeamDetail, right: TeamDetail): boolean {
  return left.name === right.name && left.leadSessionId === right.leadSessionId &&
    teamIdentityKey(left) === teamIdentityKey(right)
}

function memberSessionIdForTeam(team: TeamDetail, member: TeamMember): string {
  return memberSessionId(member.agentId, teamIdentityKey(team))
}

function memberColorsForTeam(team: TeamDetail): Map<string, AgentColor> {
  const colors = new Map<string, AgentColor>()
  team.members.forEach((member, index) => {
    colors.set(member.agentId, AGENT_COLORS[index % AGENT_COLORS.length]!)
  })
  return colors
}

function memberIncarnationKey(team: TeamDetail, member: TeamMember): string {
  return [
    team.name,
    team.leadSessionId ?? '',
    teamIdentityKey(team) ?? '',
    member.agentId,
    member.sessionId ?? '',
  ].join('\u0000')
}

function memberMatchesIdentity(member: TeamMember, value: string): boolean {
  const normalized = value.trim().toLowerCase()
  if (!normalized) return false
  return [member.agentId, member.name, member.role]
    .filter((candidate): candidate is string => Boolean(candidate))
    .some((candidate) => {
      const comparable = candidate.trim().toLowerCase()
      return comparable === normalized || comparable.split('@')[0] === normalized.split('@')[0]
    })
}

function snapshotForTeamActivity(
  snapshots: TeamWorkbenchSnapshot[],
  teamName: string,
  startedAt: number,
): TeamWorkbenchSnapshot | undefined {
  const matchingIncarnation = snapshots
    .filter((snapshot) => snapshot.team.name === teamName)
    .map((snapshot) => ({
      snapshot,
      identity: teamIdentityKey(snapshot.team),
      createdAt: teamTimestamp(snapshot.team.createdAt, Number.NEGATIVE_INFINITY),
      deletedAt: snapshot.deletedAt
        ? teamTimestamp(snapshot.deletedAt, Number.POSITIVE_INFINITY)
        : Number.POSITIVE_INFINITY,
    }))
    .filter((candidate) => (
      candidate.createdAt <= startedAt && startedAt <= candidate.deletedAt
    ))
    .sort((left, right) => right.createdAt - left.createdAt)[0]
  if (!matchingIncarnation) return undefined
  return [...snapshots].reverse().find((snapshot) => (
    teamIdentityKey(snapshot.team) === matchingIncarnation.identity
  )) ?? matchingIncarnation.snapshot
}

function mergeTeamMemberStatuses(
  team: TeamDetail,
  incoming: TeamMemberStatus[],
): TeamDetail {
  if (incoming.length === 0) return team
  // A watcher event is a volatile status patch, not an authoritative roster.
  // In particular, never let an identity found in one cached view leak into a
  // different view that did not already know that exact agent id.
  const incomingById = new Map(incoming.map((member) => [member.agentId, member]))
  const members = team.members.map((existing, index): TeamMember => {
    const member = incomingById.get(existing.agentId)
    if (!member) return existing
    return {
      ...existing,
      role: member.role,
      status: normalizeMemberStatus(member.status),
      // The watcher omits whatever it could not determine from the roster
      // alone, so an absent field must not erase what a full team read knew.
      activity: normalizeMemberActivity(member.activity) ?? existing.activity,
      // The failure fields are always sent, as `null` once they clear; only a
      // server that predates them leaves them out.
      lastError: member.lastError === undefined
        ? existing.lastError
        : normalizeMemberLastError(member.lastError),
      autoRetry: member.autoRetry === undefined
        ? existing.autoRetry
        : normalizeMemberAutoRetry(member.autoRetry),
      currentTask: member.currentTask ?? existing.currentTask,
      color: existing.color ?? AGENT_COLORS[index % AGENT_COLORS.length]!,
    }
  })
  return { ...team, members }
}

function teamTimestamp(value: string | undefined, fallback = Date.now()): number {
  if (!value) return fallback
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function teamMatchesLifecycle(
  team: TeamDetail,
  teamName: string,
  leadSessionId?: string,
  identity?: TeamLifecycleIdentity,
): boolean {
  if (team.name !== teamName) return false
  if (identity?.incarnationId) {
    return team.incarnationId === identity.incarnationId
  }
  if (identity?.createdAt !== undefined) {
    return teamTimestamp(team.createdAt, Number.NaN) === identity.createdAt && (
      !leadSessionId || team.leadSessionId === leadSessionId
    )
  }
  if (leadSessionId) return team.leadSessionId === leadSessionId
  return true
}

// Legacy responses can omit the identity carried by the event. Reject
// conflicting IDs or creation times when both sides provide them.
function matchesTeamRead(team: TeamDetail, name: string, identity?: TeamLifecycleIdentity) {
  if (team.name !== name) return false
  if (identity?.incarnationId && team.incarnationId) return team.incarnationId === identity.incarnationId
  const createdAt = teamTimestamp(team.createdAt, Number.NaN)
  return identity?.createdAt === undefined || !Number.isFinite(createdAt) || createdAt === identity.createdAt
}

// The active roster, opened member tabs and latest workbench can update independently.
function withMemberRuntime(
  team: TeamDetail,
  executionKey: string,
  runtime: Pick<TeamMember, 'model' | 'providerId' | 'providerName' | 'effortLevel'>,
): TeamDetail {
  const target = team.members.find(member => memberIncarnationKey(team, member) === executionKey)
  if (!target) return team
  return {
    ...team,
    members: team.members.map((member) => (
      member === target ? { ...member, ...runtime } : member
    )),
  }
}

function teamIsDeleted(team: TeamDetail): boolean {
  return deletedTeamNames.has(team.name) || Boolean(
    team.incarnationId && deletedTeamIncarnations.has(team.incarnationId),
  )
}

function workbenchStopped(snapshot?: TeamWorkbenchSnapshot): boolean {
  return Boolean(snapshot?.deletedAt) || snapshot?.native?.state === 'stopped'
}

export function teamTaskWindowsForSnapshot(
  snapshot: TeamWorkbenchSnapshot | undefined,
  activeStartedAt: number | undefined,
): Array<{ startedAt: number; endedAt?: number }> {
  const snapshotStartedAt = snapshot?.team.createdAt
    ? teamTimestamp(snapshot.team.createdAt, Number.NaN)
    : Number.NaN
  const startedAt = Number.isFinite(snapshotStartedAt) ? snapshotStartedAt : activeStartedAt
  if (startedAt === undefined) return []

  const snapshotEndedAt = snapshot?.deletedAt
    ? teamTimestamp(snapshot.deletedAt, Number.NaN)
    : Number.NaN
  return [{
    startedAt,
    ...(Number.isFinite(snapshotEndedAt) ? { endedAt: snapshotEndedAt } : {}),
  }]
}

function updateActiveTeamScope(
  teamNameBySession: Record<string, string | undefined>,
  activeTeamStartedAtBySession: Record<string, number | undefined>,
  sessionId: string,
  teamName?: string,
  startedAt?: number,
) {
  const nextNames = { ...teamNameBySession }
  const nextStartedAt = { ...activeTeamStartedAtBySession }
  if (teamName) {
    nextNames[sessionId] = teamName
    nextStartedAt[sessionId] = startedAt ?? Date.now()
  } else {
    delete nextNames[sessionId]
    delete nextStartedAt[sessionId]
  }
  return {
    teamNameBySession: nextNames,
    activeTeamStartedAtBySession: nextStartedAt,
  }
}

function appendWorkbenchSnapshot(
  timeline: TeamWorkbenchTimeline | undefined,
  snapshot: TeamWorkbenchSnapshot,
): TeamWorkbenchTimeline {
  if (timeline?.snapshots.at(-1)?.version === snapshot.version) {
    const latest = timeline.snapshots.at(-1)!
    return { ...timeline, loading: false, error: null,
      snapshots: [...timeline.snapshots.slice(0, -1), {
        ...latest, team: snapshot.team, ...(snapshot.native ? { native: snapshot.native } : {}),
      }],
    }
  }
  const snapshots = [...(timeline?.snapshots ?? []), snapshot].slice(-WORKBENCH_HISTORY_LIMIT)
  return {
    teamName: snapshot.team.name,
    snapshots,
    loading: false,
    error: null,
  }
}

// A version is a content hash and can recur after an intervening change (X, Y, X).
// Reposition the selection before publishing a shifted window or a reloaded archive.
function alignHistory(
  previous: TeamWorkbenchTimeline | undefined,
  next: TeamWorkbenchTimeline,
  index: number | null | undefined,
): number | null {
  if (index == null || !previous) return null
  const selected = previous.snapshots[index]
  if (!selected) return null
  const matches = next.snapshots.flatMap((frame, position) => frame.version === selected.version ? [position] : [])
  const exact = matches.filter(position => next.snapshots[position]!.generatedAt === selected.generatedAt)
  // A named read and the archive can capture the same sequence at different
  // times. Without a time anchor, require a unique version in both windows
  // and a matching neighbor so a later occurrence cannot stand in for an eviction.
  const unique = matches.length === 1 &&
    previous.snapshots.filter(frame => frame.version === selected.version).length === 1
  const anchored = matches.filter(candidate =>
    [-1, 1].some(offset => {
      const neighbor = previous.snapshots[index + offset]
      const other = next.snapshots[candidate + offset]
      return neighbor && neighbor.version === other?.version && (unique || neighbor.generatedAt === other.generatedAt)
    }),
  )
  const position = exact.length === 1 ? exact[0] : anchored.length === 1 ? anchored[0] : undefined
  if (position === undefined || previous.historyEvicted) next.historyEvicted = true
  return position ?? 0
}

function updateTimeline(state: TeamStore, sessionId: string, next: TeamWorkbenchTimeline, reset = false) {
  const previous = state.workbenchesBySession[sessionId]
  const index = reset || previous?.disconnected ? null : alignHistory(
    previous, next, state.workbenchHistoryIndexBySession[sessionId],
  )
  return {
    workbenchesBySession: { ...state.workbenchesBySession, [sessionId]: next },
    workbenchHistoryIndexBySession: { ...state.workbenchHistoryIndexBySession, [sessionId]: index },
  }
}

function advanceTeamLifecycle(teamName: string): void {
  teamLifecycleGenerations.set(teamName, (teamLifecycleGenerations.get(teamName) ?? 0) + 1)
}

function invalidateNamedReads(teamName: string): void {
  advanceTeamLifecycle(teamName)
  clearTeamRetryTimers(teamName)
}

/* A name can occur in several archived tabs. A pending read belongs only to
 * the live lead that requested it, including on the error path. */
function liveWorkbenchSession(state: TeamStore, teamName: string, identity?: TeamLifecycleIdentity) {
  const matches = Object.entries(state.workbenchesBySession).filter(([sessionId, timeline]) => {
    const latest = timeline?.snapshots.at(-1)
    return latest && !latest.deletedAt && (!timeline?.source || timeline.source === 'live') &&
      teamMatchesLifecycle(latest.team, teamName, sessionId, identity)
  })
  // A creation retry may still be waiting for its first frame. A name alone
  // cannot distinguish that lead from another live team with the same name.
  const pending = getPhoneWorkspace() && pendingTeamCreation(state, teamName)
  if (pending && (!identity?.incarnationId || pending.identity?.incarnationId === identity.incarnationId) &&
      (identity?.createdAt === undefined || pending.identity?.createdAt === identity.createdAt)) {
    return matches.length ? undefined : pending.leadSessionId
  }
  return matches.length === 1 ? matches[0]![0] : undefined
}

function supersededWorkbenchRead(state: TeamStore, sessionId: string, team: TeamDetail, order: number) {
  if ((publishedWorkbenchReads.get(sessionId) ?? 0) > order) return true
  const timeline = state.workbenchesBySession[sessionId]
  const current = timeline?.snapshots.at(-1)?.team
  if (!current || timeline?.disconnected) return false
  if ((teamDiscoveries.get(sessionId)?.explicit ?? 0) > order) return true
  if (sameWorkbenchRun(current, team)) return false
  return teamTimestamp(team.createdAt, Number.NaN) < teamTimestamp(current.createdAt, Number.NaN)
}

function publishWorkbenchRead(sessionId: string, order: number, timeline: TeamWorkbenchTimeline) {
  publishedWorkbenchReads.set(sessionId, order)
  const pending = pendingWorkbenchLoads.get(sessionId)
  if (pending === undefined) return
  const current = useTeamStore.getState().workbenchesBySession[sessionId]
  const previous = current?.snapshots.at(-1)
  const sameRunRetry = pending === teamDiscoveries.get(sessionId)?.explicit &&
    previous && sameWorkbenchRun(previous.team, timeline.snapshots.at(-1)!.team)
  if (pending > order || (pending !== order && sameRunRetry)) {
    timeline.loading = true
    timeline.error = current?.error ?? null
  } else {
    pendingWorkbenchLoads.delete(sessionId)
  }
}

// Only publishing a valid timeline clears a previous failure. Rejected reads just stop loading.
function finishWorkbenchRead(state: TeamStore, sessionId: string | undefined, order: number, error: string | null = null) {
  if (!sessionId || pendingWorkbenchLoads.get(sessionId) !== order) return state
  pendingWorkbenchLoads.delete(sessionId)
  const timeline = state.workbenchesBySession[sessionId]
  if (!timeline?.loading) return state
  return {
    workbenchesBySession: {
      ...state.workbenchesBySession,
      [sessionId]: { ...timeline, loading: false, error: error ?? timeline.error },
    },
  }
}

function memberKeyForSession(team: TeamDetail | undefined, sessionId: string) {
  const member = team?.members.find(candidate => memberSessionIdForTeam(team, candidate) === sessionId)
  return team && member ? memberIncarnationKey(team, member) : undefined
}

function teamForMemberSession(
  state: Pick<TeamStore, 'activeTeam' | 'memberTeamBySession' | 'workbenchesBySession'>,
  sessionId: string,
): TeamDetail | null {
  const tab = useTabStore.getState().tabs.find((candidate) => candidate.sessionId === sessionId)
  const leadSessionId = tab?.teamLeadSessionId ?? tab?.sourceSessionId
  const tabTeam = leadSessionId
    ? state.workbenchesBySession[leadSessionId]?.snapshots.at(-1)?.team
    : undefined
  const openedTeam = state.memberTeamBySession[sessionId]
  const openedKey = memberKeyForSession(openedTeam, sessionId)
  const tabKey = memberKeyForSession(tabTeam, sessionId)
  // Use fresh status/model data only while the roster describes the selected execution.
  if (openedTeam && openedKey && openedKey !== tabKey) return openedTeam
  if (tabTeam && tabKey) return tabTeam

  for (const timeline of Object.values(state.workbenchesBySession)) {
    const team = timeline?.snapshots.at(-1)?.team
    if (team?.members.some((member) => memberSessionIdForTeam(team, member) === sessionId)) {
      return team
    }
  }

  return state.activeTeam?.members.some((member) => (
    memberSessionIdForTeam(state.activeTeam!, member) === sessionId
  ))
    ? state.activeTeam
    : null
}

function memberExecutionChanged(state: TeamStore, sessionId: string): boolean {
  const opened = state.memberTeamBySession[sessionId]
  if (!opened) return false
  const roster = latestWorkbenchSnapshotForTeam(state.workbenchesBySession, opened)?.team ?? state.activeTeam
  if (!roster || !sameWorkbenchRun(roster, opened)) return false
  const key = memberKeyForSession(roster, sessionId)
  return Boolean(key && key !== memberKeyForSession(opened, sessionId))
}

// A tab ID spans all CLI executions of a member in one team run. Only an
// explicit open may move the selection to the execution in the live roster.
function currentMemberExecution(state: TeamStore, sessionId: string) {
  const openedSnapshot = state.memberSnapshotBySession[sessionId]
  const openedTeam = state.memberTeamBySession[sessionId] ?? openedSnapshot?.team ??
    teamForMemberSession(state, sessionId)
  if (!openedTeam || teamIsDeleted(openedTeam) || openedSnapshot?.deletedAt) return null
  const [openedMember, duplicate] = openedTeam.members.filter(member => (
    memberSessionIdForTeam(openedTeam, member) === sessionId
  ))
  if (!openedMember || duplicate) return null

  const snapshot = openedTeam.leadSessionId
    ? state.workbenchesBySession[openedTeam.leadSessionId]?.snapshots.at(-1)
    : latestWorkbenchSnapshotForTeam(state.workbenchesBySession, openedTeam)
  const activeTeam = state.activeTeam?.name === openedTeam.name ? state.activeTeam : undefined
  const team = snapshot?.team ?? activeTeam ?? openedTeam
  if (!sameWorkbenchRun(team, openedTeam) || workbenchStopped(snapshot ?? openedSnapshot)) return null
  const [member, other] = team.members.filter(candidate => candidate.agentId === openedMember.agentId)
  if (!member || other || member.status === 'completed') return null
  const key = memberIncarnationKey(team, member)
  return { team, member, snapshot, key, changed: key !== memberIncarnationKey(openedTeam, openedMember) }
}

/** The worker transcript has a tool id, but only its leader owns the request. */
export function memberQuestionForTab(
  state: TeamStore,
  tab: Pick<Tab, 'type' | 'sessionId' | 'teamLeadSessionId' | 'teamIncarnationId' | 'teamMemberAgentId'>,
  toolUseId: string,
  requests: PendingPermission[],
  entry?: TeamPlanEntry,
): PendingPermission | null {
  if (tab.type !== 'team-member' || !tab.teamLeadSessionId) return null
  const execution = currentMemberExecution(state, tab.sessionId)
  if (!execution || execution.changed) return null
  const { team, member } = execution
  if (!member.sessionId || team.leadSessionId !== tab.teamLeadSessionId ||
      teamIdentityKey(team) !== tab.teamIncarnationId || member.agentId !== tab.teamMemberAgentId ||
      team.members.some(other => other !== member && other.sessionId === member.sessionId) ||
      member.activity === 'exited' || member.activity === 'stopped' || member.activity === 'restarting') return null
  const plan = entry?.plan
  if (plan && (plan.sessionId !== team.leadSessionId || plan.incarnationId !== team.incarnationId ||
    plan.teamName !== team.name)) return null
  const matches = requests.filter(request => {
    if (request.toolName !== 'AskUserQuestion' || request.toolUseId !== toolUseId ||
        request.requestId.startsWith('runtime:') || request.sourceConflict) return false
    if (request.agentId !== undefined && request.agentId !== member.agentId) return false
    if (!entry?.control) return request.agentId === member.agentId
    const owners = entry.control.members.filter(row => row.requestIds.includes(request.requestId))
    return !!plan && owners.length === 1 && owners[0]?.state === 'waiting_approval' &&
      owners[0].sessionId === member.sessionId
  })
  return matches.length === 1 ? matches[0]! : null
}

function isReadOnlyMemberSession(state: TeamStore, sessionId: string) {
  const opened = state.memberSnapshotBySession[sessionId]
  if (opened?.native) return true
  const team = state.memberTeamBySession[sessionId] ?? opened?.team ?? teamForMemberSession(state, sessionId)
  if (!team) return false
  if (team.leadSessionId && state.workbenchesBySession[team.leadSessionId]?.disconnected) return true
  // Detail-only responses omit the native flag. Match the exact reserved name
  // used by the server so a similarly named ordinary team stays writable.
  return /^native-swarm-[a-f0-9]{64}$/.test(team.name) ||
    !!latestWorkbenchSnapshotForTeam(state.workbenchesBySession, team)?.native
}

function memberWriteTarget(state: TeamStore, sessionId: string) {
  // Refuse before creating a pending mailbox entry. The phone can read a
  // member execution, but neither member write endpoint is bridged.
  if (getPhoneWorkspace()) throw new ApiError(400, { message: t('settings.agents.readOnly') })
  if (isReadOnlyMemberSession(state, sessionId)) throw new ApiError(409, { message: t('settings.agents.readOnly') })
  const execution = currentMemberExecution(state, sessionId)
  if (!execution || execution.changed) throw new Error('Team member session is no longer available')
  return execution
}

function selectMemberExecution(
  state: TeamStore,
  sessionId: string,
  team: TeamDetail,
  snapshot?: TeamWorkbenchSnapshot,
) {
  const previousKey = memberKeyForSession(state.memberTeamBySession[sessionId], sessionId)
  const selection = {
    memberTeamBySession: { ...state.memberTeamBySession, [sessionId]: team },
    memberSnapshotBySession: { ...state.memberSnapshotBySession, [sessionId]: snapshot },
  }
  if (!previousKey || previousKey === memberKeyForSession(team, sessionId)) return selection

  const session = useChatStore.getState().sessions[sessionId]
  if (session?.agentStreamRevision) settleAgentRunSession(sessionId, session.agentStreamRevision)
  clearMemberSessionState([sessionId])
  if (session?.composerDraft) useChatStore.getState().setComposerDraft(sessionId, session.composerDraft)
  const memberOwnerAgentIdsBySession = { ...state.memberOwnerAgentIdsBySession }
  const memberTaskAnchorsBySession = { ...state.memberTaskAnchorsBySession }
  delete memberOwnerAgentIdsBySession[sessionId]
  delete memberTaskAnchorsBySession[sessionId]
  return { ...selection, memberOwnerAgentIdsBySession, memberTaskAnchorsBySession }
}

/** A member transcript stays worth polling while its shared run desktop is active. */
function isMemberSessionWatched(memberTabId: string): boolean {
  return useTabStore.getState().activeTabId === memberTabId
}

// What the server delivers to a member's CLI as a command rather than a message.
const MEMBER_COMMAND_SEND = /^\/[a-z0-9][\w:.-]*(?:\s|$)/i

function isMemberCommandSend(content: string): boolean {
  return MEMBER_COMMAND_SEND.test(content.trim())
}

function isPendingMemberMessage(message: UIMessage): message is Extract<UIMessage, { type: 'user_text' }> & { pending: true } {
  return message.type === 'user_text' && message.pending === true
}

type MemberUserEcho = {
  content: string
  timestamp: number
  mailbox: boolean
  key: string
}

/** One mailbox prompt may contain several user sends mixed with peer traffic. */
function memberUserEchoes(message: UIMessage): MemberUserEcho[] {
  if (message.type !== 'user_text') return []
  const key = memberMessageKey(message)
  const envelopes = message.modelContent
    ? extractVisibleTeammateMessages(message.modelContent)
    : []
  if (envelopes.length > 0) {
    return envelopes.flatMap((envelope, index) => envelope.from === 'user' ? [{
      content: envelope.content,
      timestamp: message.timestamp,
      mailbox: true,
      key: `${key}:mailbox:${index}`,
    }] : [])
  }
  if (message.teammateFrom && message.teammateFrom !== 'user') return []
  return [{
    content: message.content,
    timestamp: message.timestamp,
    mailbox: message.teammateFrom === 'user',
    key,
  }]
}

/**
 * Mailbox echoes can arrive minutes later, but cannot predate their send.
 * Direct-persisted rows keep the existing near-send timestamp window.
 */
function echoMatchesSend(echo: MemberUserEcho, content: string, sentAt: number): boolean {
  return echo.content === content && (echo.mailbox
    ? echo.timestamp >= sentAt
    : Math.abs(echo.timestamp - sentAt) <= MEMBER_TRANSCRIPT_MATCH_WINDOW_MS)
}

function pendingMessagesWithoutTranscriptEcho(
  pendingMessages: Array<Extract<UIMessage, { type: 'user_text' }> & { pending: true }>,
  transcriptMessages: UIMessage[],
  replies: AwaitingMemberReply[],
  prepend: boolean,
): UIMessage[] {
  const availableEchoes: MemberUserEcho[] = []
  for (const message of transcriptMessages) {
    if (message.type !== 'user_text' || message.pending) continue
    if (prepend) {
      // History predates these sends. Keep it out of later tail settlements,
      // but still reconcile echoes already reserved by an earlier poll.
      const key = memberMessageKey(message)
      for (const reply of replies) reply.baselineMessageKeys.add(key)
    } else {
      availableEchoes.push(...memberUserEchoes(message))
    }
  }
  if (!pendingMessages.length) return pendingMessages
  const deferred: AwaitingMemberReply[] = []
  // Give confirmed deliveries first choice of compatible echoes. A timeout
  // can still claim an older echo that predates the confirmed repeat.
  const remaining = new Set(pendingMessages)
  const byId = new Map(replies.map(reply => [reply.optimisticId, reply]))
  const confirmed = pendingMessages.filter(message => byId.get(message.id)?.delivery === 'accepted')
  const others = pendingMessages.filter(message => byId.get(message.id)?.delivery !== 'accepted')
  for (const pending of [...confirmed, ...others]) {
    const reply = byId.get(pending.id)
    // A poll can finish between the POST rejection and the composer's catch.
    if (reply?.delivery === 'refused') continue
    if (reply && unconfirmedRepeat(reply, replies)) {
      deferred.push(reply)
      continue
    }
    const earlier = reply?.deferredPromptKeys?.values().next().value
    if (earlier) {
      for (const candidate of replies) candidate.deferredPromptKeys?.delete(earlier)
      remaining.delete(pending)
      continue
    }
    const matchIndex = availableEchoes.findIndex(echo => (
      echoMatchesSend(echo, pending.content, pending.timestamp)
    ))
    if (matchIndex < 0) continue
    availableEchoes.splice(matchIndex, 1)
    remaining.delete(pending)
  }

  // A poll can see several echoes before either POST finishes. Keep only
  // unspent occurrences eligible for these sends, never for a later repeat.
  for (const reply of deferred) {
    for (const echo of availableEchoes) {
      if (!echoMatchesSend(echo, reply.content, reply.sentAt)) continue
      reply.deferredPromptKeys ??= new Set()
      reply.deferredPromptKeys.add(echo.key)
    }
  }
  return [...remaining]
}

export function mergeMemberTranscriptMessages(
  existingMessages: UIMessage[],
  transcriptMessages: UIMessage[],
  replies: AwaitingMemberReply[] = [],
  prepend = false,
): UIMessage[] {
  const existingDurableIds = new Set(
    existingMessages.filter(message => !isPendingMemberMessage(message)).map(message => message.id),
  )
  const seenIds = new Set<string>()
  const durableMessages = transcriptMessages.filter((message) => {
    if (seenIds.has(message.id)) return false
    seenIds.add(message.id)
    return true
  })
  const pendingMessages = pendingMessagesWithoutTranscriptEcho(
    existingMessages.filter(isPendingMemberMessage),
    // Replaying a full transcript must not spend an already seen echo again
    // on a later identical send (or on the second of two queued sends).
    durableMessages.filter(message => !existingDurableIds.has(message.id)),
    replies,
    prepend,
  )

  return pendingMessages.length > 0
    ? [...durableMessages, ...pendingMessages]
    : durableMessages
}

export function mergeMemberTranscriptDelta(
  existingMessages: UIMessage[],
  deltaMessages: UIMessage[],
  replies: AwaitingMemberReply[] = [],
  prepend = false,
): UIMessage[] {
  const durableMessages = existingMessages.filter(message => !isPendingMemberMessage(message))
  const existingIds = new Set(durableMessages.map(message => message.id))
  const appended = deltaMessages.filter((message) => {
    if (existingIds.has(message.id)) return false
    existingIds.add(message.id)
    return true
  })
  const pendingMessages = pendingMessagesWithoutTranscriptEcho(
    existingMessages.filter(isPendingMemberMessage),
    appended,
    replies,
    prepend,
  )
  return [...durableMessages, ...appended, ...pendingMessages]
}

function latestWorkbenchSnapshotForTeam(
  workbenchesBySession: Record<string, TeamWorkbenchTimeline | undefined>,
  team: TeamDetail,
): TeamWorkbenchSnapshot | undefined {
  const leadTimeline = team.leadSessionId
    ? workbenchesBySession[team.leadSessionId]
    : undefined
  const identity = teamIdentityKey(team)
  const matchesTeam = (snapshot: TeamWorkbenchSnapshot | undefined) => Boolean(
    snapshot &&
    snapshot.team.name === team.name &&
    snapshot.team.leadSessionId === team.leadSessionId &&
    teamIdentityKey(snapshot.team) === identity,
  )
  if (matchesTeam(leadTimeline?.snapshots.at(-1))) {
    return leadTimeline!.snapshots.at(-1)
  }
  return Object.values(workbenchesBySession)
    .find((timeline) => matchesTeam(timeline?.snapshots.at(-1)))
    ?.snapshots.at(-1)
}

/**
 * Whether the member's own run is still producing output, which is what decides
 * if its conversation shows a busy indicator. Owning an `in_progress` task used
 * to stand in for this and kept a teammate marked busy for as long as its
 * umbrella task stayed open.
 *
 * This needs positive evidence, unlike the workbench figure: an unresolved
 * activity would leave a spinner running forever, and a member that really is
 * mid-turn still reads as busy through its unsettled replies.
 *
 * A failed member is not excluded: a member whose failure is still on record
 * while it is active is already working on the message that answers it.
 */
function memberIsWorking(
  member: TeamMember,
  snapshot: TeamWorkbenchSnapshot | undefined,
): boolean {
  if (member.status === 'completed' || workbenchStopped(snapshot)) {
    return false
  }
  return member.activity === 'active'
}

/**
 * Anchors are append-only records of a task transition, so a repeated cursor
 * page must not duplicate them. Identity is the transition itself.
 */
function mergeTaskAnchors(
  existing: TeamTaskAnchor[],
  incoming: TeamTaskAnchor[],
): TeamTaskAnchor[] {
  const key = (anchor: TeamTaskAnchor) =>
    `${anchor.messageId}\u0000${anchor.taskId}\u0000${anchor.status}`
  const byTransition = new Map(existing.map((anchor) => [key(anchor), anchor]))
  for (const anchor of incoming) byTransition.set(key(anchor), anchor)
  return [...byTransition.values()]
}

function memberMessageKey(message: UIMessage): string {
  const transcriptMessageId = 'transcriptMessageId' in message
    ? message.transcriptMessageId
    : undefined
  return `${message.type}:${transcriptMessageId ?? message.id}`
}

function isMemberTurnMessage(message: UIMessage): boolean {
  return message.type === 'user_text' ||
    message.type === 'assistant_text' ||
    message.type === 'thinking' ||
    message.type === 'tool_use' ||
    message.type === 'tool_result' ||
    message.type === 'permission_request' ||
    (message.type === 'error' && message.code !== 'TEAM_MEMBER_MESSAGE_FAILED')
}

export function memberReplySettlement(
  messages: UIMessage[],
  awaiting: AwaitingMemberReply,
): { settled: boolean; promptKey?: string } {
  let promptIndex = -1
  let promptKey: string | undefined
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (isPendingMemberMessage(message) || awaiting.baselineMessageKeys.has(memberMessageKey(message))) continue
    const echo = memberUserEchoes(message).find(candidate => (
      !awaiting.baselineMessageKeys.has(candidate.key) &&
      echoMatchesSend(candidate, awaiting.content, awaiting.sentAt)
    ))
    if (echo) {
      promptIndex = index
      promptKey = echo.key
      break
    }
  }
  if (promptIndex < 0) return { settled: false }

  let turnEnd = messages.length
  // All envelopes in one durable prompt share its reply. Only another row
  // starts a new turn; individual occurrences still settle distinct sends.
  const nextPromptOffset = messages.slice(promptIndex + 1).findIndex(message => (
    memberUserEchoes(message).length > 0
  ))
  if (nextPromptOffset >= 0) {
    turnEnd = promptIndex + 1 + nextPromptOffset
  }
  const turnMessages = messages
    .slice(promptIndex + 1, turnEnd)
    .filter(isMemberTurnMessage)
  const lastMessage = turnMessages.at(-1)
  return {
    settled: lastMessage?.type === 'assistant_text' || lastMessage?.type === 'error',
    promptKey,
  }
}

// A mailbox echo has no client id. When sends overlap, let an accepted send
// claim it before a request that could still be refused.
function unconfirmedRepeat(reply: AwaitingMemberReply, replies: AwaitingMemberReply[]) {
  if (reply.delivery === 'accepted') return false
  return replies.some(other => other !== reply && other.content === reply.content &&
    other.delivery !== 'refused' && (reply.delivery === 'sending' || other.delivery === 'sending'))
}

function removeAwaitingMemberReply(sessionId: string, reply: AwaitingMemberReply) {
  const remainingReplies = (awaitingMemberReplies.get(sessionId) ?? [])
    .filter((candidate) => candidate !== reply)
  if (remainingReplies.length > 0) awaitingMemberReplies.set(sessionId, remainingReplies)
  else awaitingMemberReplies.delete(sessionId)
}

function mergeTranscriptEntries(
  existingEntries: MessageEntry[],
  incomingEntries: MessageEntry[],
): MessageEntry[] {
  const seenIds = new Set(existingEntries.map(entry => entry.id))
  return [
    ...existingEntries,
    ...incomingEntries.filter((entry) => {
      if (seenIds.has(entry.id)) return false
      seenIds.add(entry.id)
      return true
    }),
  ]
}

function mergeTranscriptNotifications(
  existing: AgentTaskNotification[],
  incoming: AgentTaskNotification[],
): AgentTaskNotification[] {
  const merged = new Map(existing.map((notification) => [notification.toolUseId, notification]))
  for (const notification of incoming) {
    merged.set(notification.toolUseId, notification)
  }
  return [...merged.values()]
}

type MemberToolMessage = Extract<UIMessage, { type: 'tool_use' | 'tool_result' }>

function memberToolIdentity(message: MemberToolMessage): string {
  const identity = message.originalToolUseId ?? message.toolUseId
  return identity.includes('/') ? identity.slice(identity.lastIndexOf('/') + 1) : identity
}

function memberMessageTimesOverlap(left: UIMessage, right: UIMessage): boolean {
  return Math.abs(left.timestamp - right.timestamp) <= MEMBER_TRANSCRIPT_MATCH_WINDOW_MS
}

function sameSerializableValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  try {
    const stableStringify = (value: unknown) => JSON.stringify(value, (_key, nested) => {
      if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return nested
      return Object.fromEntries(
        Object.entries(nested).sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey)),
      )
    })
    return stableStringify(left) === stableStringify(right)
  } catch {
    return false
  }
}

function isExactMemberMessageMatch(durable: UIMessage, live: UIMessage): boolean {
  if (durable.type !== live.type) return false
  if (durable.id === live.id) return true

  if (
    (durable.type === 'user_text' || durable.type === 'assistant_text') &&
    (live.type === 'user_text' || live.type === 'assistant_text') &&
    durable.transcriptMessageId &&
    durable.transcriptMessageId === live.transcriptMessageId
  ) {
    return true
  }
  if (
    (durable.type === 'tool_use' || durable.type === 'tool_result') &&
    (live.type === 'tool_use' || live.type === 'tool_result')
  ) {
    return durable.toolUseId === live.toolUseId
  }
  if (durable.type === 'permission_request' && live.type === 'permission_request') {
    return durable.requestId === live.requestId
  }
  if (durable.type === 'background_task' && live.type === 'background_task') {
    return durable.task.taskId === live.task.taskId
  }
  return false
}

function isSemanticMemberMessageMatch(durable: UIMessage, live: UIMessage): boolean {
  if (durable.type !== live.type || !memberMessageTimesOverlap(durable, live)) return false

  if (durable.type === 'user_text' && live.type === 'user_text') {
    if (
      durable.transcriptMessageId &&
      live.transcriptMessageId &&
      durable.transcriptMessageId !== live.transcriptMessageId
    ) return false
    return durable.content.trim() === live.content.trim() &&
      durable.teammateFrom === live.teammateFrom
  }
  if (durable.type === 'assistant_text' && live.type === 'assistant_text') {
    if (
      durable.transcriptMessageId &&
      live.transcriptMessageId &&
      durable.transcriptMessageId !== live.transcriptMessageId
    ) return false
    return durable.content.trim() === live.content.trim()
  }
  if (durable.type === 'thinking' && live.type === 'thinking') {
    return durable.content === live.content
  }
  if (durable.type === 'tool_use' && live.type === 'tool_use') {
    return memberToolIdentity(durable) === memberToolIdentity(live) &&
      durable.toolName === live.toolName &&
      (live.isPending === true || sameSerializableValue(durable.input, live.input))
  }
  if (durable.type === 'tool_result' && live.type === 'tool_result') {
    return memberToolIdentity(durable) === memberToolIdentity(live) &&
      sameSerializableValue(durable.content, live.content)
  }
  return false
}

function mergeDurableMemberMessage(durable: UIMessage, live: UIMessage): UIMessage {
  if (durable.type === 'user_text' && live.type === 'user_text') {
    // A durable echo settles an optimistic direct message. Do not copy the
    // live `pending` flag back over the authoritative transcript entry.
    return durable
  }
  if (durable.type === 'assistant_text' && live.type === 'assistant_text') {
    return {
      ...durable,
      ...live,
      transcriptMessageId: durable.transcriptMessageId ?? live.transcriptMessageId,
    }
  }
  if (durable.type === 'tool_use' && live.type === 'tool_use') {
    // Keep the live id and pending/partial state so the next stream event still
    // upserts this exact row; the terminal transcript read canonicalizes it.
    return { ...durable, ...live }
  }
  if (durable.type === 'tool_result' && live.type === 'tool_result') {
    return { ...durable, ...live }
  }
  if (durable.type === 'thinking' && live.type === 'thinking') return live
  return durable
}

/**
 * A member transcript request can lose a race to the member's live stream.
 * Durable history remains the ordered base, while live-only output is appended
 * and matching live rows retain their in-progress rendering state.
 */
function mergeDurableMemberTranscriptWithLive(
  durableMessages: UIMessage[],
  liveMessages: UIMessage[],
): UIMessage[] {
  const matches = new Map<number, number>()
  const claimedLive = new Set<number>()

  for (const [durableIndex, durable] of durableMessages.entries()) {
    const liveIndex = liveMessages.findIndex((live, index) => (
      !claimedLive.has(index) && isExactMemberMessageMatch(durable, live)
    ))
    if (liveIndex < 0) continue
    matches.set(durableIndex, liveIndex)
    claimedLive.add(liveIndex)
  }

  // Fuzzy identities (notably fragment-scoped tool ids) can repeat across
  // teammate resumes. Match newest-first and choose the nearest timestamp so a
  // current live call does not attach to an older durable occurrence.
  for (let durableIndex = durableMessages.length - 1; durableIndex >= 0; durableIndex -= 1) {
    if (matches.has(durableIndex)) continue
    const durable = durableMessages[durableIndex]!
    let nearestLiveIndex = -1
    let nearestDistance = Number.POSITIVE_INFINITY
    for (const [liveIndex, live] of liveMessages.entries()) {
      if (claimedLive.has(liveIndex) || !isSemanticMemberMessageMatch(durable, live)) continue
      const distance = Math.abs(durable.timestamp - live.timestamp)
      if (distance < nearestDistance) {
        nearestDistance = distance
        nearestLiveIndex = liveIndex
      }
    }
    if (nearestLiveIndex < 0) continue
    matches.set(durableIndex, nearestLiveIndex)
    claimedLive.add(nearestLiveIndex)
  }

  const merged = durableMessages.map((durable, durableIndex) => {
    const liveIndex = matches.get(durableIndex)
    return liveIndex === undefined
      ? durable
      : mergeDurableMemberMessage(durable, liveMessages[liveIndex]!)
  })
  // Pending rows already survived or were consumed in the transcript merge.
  // A batched mailbox prompt need not resemble its individual live sends.
  for (const [liveIndex, live] of liveMessages.entries()) {
    if (!claimedLive.has(liveIndex) && !isPendingMemberMessage(live)) merged.push(live)
  }
  return merged
}

function removePersistedMemberStreamingText(
  durableMessages: UIMessage[],
  streamingText: string,
): string {
  if (!streamingText) return streamingText
  const latestDurableText = durableMessages.findLast(
    (message): message is Extract<UIMessage, { type: 'assistant_text' }> => (
      message.type === 'assistant_text'
    ),
  )?.content
  if (!latestDurableText) return streamingText

  if (latestDurableText.endsWith(streamingText)) return ''
  if (streamingText.startsWith(latestDurableText)) {
    return streamingText.slice(latestDurableText.length)
  }
  return streamingText
}

export function reconcileMemberReplies(
  sessionId: string,
  member: TeamMember,
  messages: UIMessage[],
  snapshot?: TeamWorkbenchSnapshot,
) {
  let isActive = memberIsWorking(member, snapshot)
  let interrupted = false
  const isTerminal = member.status === 'completed' || workbenchStopped(snapshot)
  const failure = member.status === 'error' ? member.lastError ?? null : undefined
  const awaitingReplies = awaitingMemberReplies.get(sessionId) ?? []
  const unsettledReplies: AwaitingMemberReply[] = []
  if (!isTerminal && awaitingReplies.length > 0) {
    const pendingIds = new Set(messages.filter(isPendingMemberMessage).map(message => message.id))
    awaitingReplies.forEach(reply => {
      const pending = reply.optimisticId && pendingIds.has(reply.optimisticId)
      if (reply.delivery === 'uncertain' || reply.delivery === 'refused') {
        // A refused row must stay identifiable until the composer removes it.
        if (pending) unsettledReplies.push(reply)
        return
      }
      if (member.activity !== 'stopped') reply.waitingForResume = false
      // A roster update can arrive before the transcript has assigned the echo.
      const settlement = pending || unconfirmedRepeat(reply, awaitingReplies)
        ? { settled: false }
        : memberReplySettlement(messages, reply)
      if (settlement.promptKey) {
        for (const other of awaitingReplies) {
          if (other !== reply) other.baselineMessageKeys.add(settlement.promptKey)
        }
      }
      // A roster failure can end the previous turn while the mailbox POSTs
      // are still outstanding. Keep their identities and reserved echoes.
      const failedSince = failure !== undefined && failure !== reply.failureAtSend
      const stopped = member.activity === 'stopped' && !reply.waitingForResume && settlement.promptKey !== undefined
      if (stopped) interrupted = true
      // A command runs in the member's own CLI and often answers with no reply
      // at all (/compact records only its summary). Once the transcript shows
      // it ran, the member's own activity says whether it is still busy.
      const commandRan = settlement.promptKey !== undefined && isMemberCommandSend(reply.content)
      const waiting = !settlement.settled && !commandRan && !failedSince && !stopped
      if (pending || waiting) unsettledReplies.push(reply)
      if (waiting) isActive = true
    })
  }
  if (unsettledReplies.length === 0) {
    awaitingMemberReplies.delete(sessionId)
  } else if (unsettledReplies.length !== awaitingReplies.length) {
    awaitingMemberReplies.set(sessionId, unsettledReplies)
  }
  return { isActive, isTerminal, interrupted: interrupted && !isActive }
}

function syncMemberSessionMessages(
  sessionId: string,
  member: TeamMember,
  snapshot: TeamWorkbenchSnapshot | undefined,
  messages: UIMessage[],
  activity?: ReturnType<typeof reconstructRunActivityFromTranscript>,
  requestedMutationEpoch?: number,
  requestedTaskUpdatedAt?: Map<string, number>,
  requestedStreamRevision?: number,
  history?: { page: SessionHistoryPage['page'] },
) {
  const { isActive, isTerminal, interrupted } = reconcileMemberReplies(sessionId, member, messages, snapshot)
  useChatStore.getState().applyBoundedUpdate((state) => {
    const existing = state.sessions[sessionId]
    const nextState = existing ?? createMemberSessionState()
    const currentStreamRevision = nextState.agentStreamRevision ?? 0
    // A stopped turn must release its stream before a new prompt can wake
    // the same worker. A newer stream still wins over an older transcript read.
    const preserveLiveConversation = currentStreamRevision > 0 && (
      (!interrupted && nextState.chatState !== 'idle') ||
      (
        requestedStreamRevision !== undefined &&
        currentStreamRevision !== requestedStreamRevision
      )
    )
    const streamingText = preserveLiveConversation
      ? removePersistedMemberStreamingText(messages, nextState.streamingText)
      : ''
    const mutationEpochChanged = requestedMutationEpoch !== undefined &&
      (nextState.historyMutationEpoch ?? 0) !== requestedMutationEpoch
    const taskFreshnessChanged = existing && Object.values(
      existing.backgroundAgentTasks ?? {},
    ).some((task) => {
        const requestedAt = requestedTaskUpdatedAt?.get(task.taskId) ?? (
          task.toolUseId ? requestedTaskUpdatedAt?.get(task.toolUseId) : undefined
        )
        return requestedAt === undefined || task.updatedAt > requestedAt
      })
    const preferCurrentActivity = Boolean(mutationEpochChanged || taskFreshnessChanged)
    const mergedActivity = activity && preferCurrentActivity
      ? mergeReconstructedRunActivity(
          {
            agentTaskNotifications: existing?.agentTaskNotifications ?? {},
            backgroundAgentTasks: existing?.backgroundAgentTasks ?? {},
          },
          activity,
          { preferCurrent: true },
        )
      : activity
    if (mergedActivity && preferCurrentActivity) {
      const notifications = { ...mergedActivity.agentTaskNotifications }
      for (const [toolUseId, notification] of Object.entries(notifications)) {
        if (existing?.agentTaskNotifications[toolUseId]) continue
        const runningTask = Object.values(mergedActivity.backgroundAgentTasks).find((task) => (
          task.status === 'running' &&
          (task.toolUseId === toolUseId || task.taskId === notification.taskId)
        ))
        const notificationAt = notification.timestamp
          ? Date.parse(notification.timestamp)
          : Number.NaN
        if (
          runningTask &&
          (!Number.isFinite(notificationAt) || notificationAt < runningTask.startedAt)
        ) {
          delete notifications[toolUseId]
        }
      }
      mergedActivity.agentTaskNotifications = notifications
    }
    return {
      sessions: {
        ...state.sessions,
        [sessionId]: {
          ...nextState,
          ...(history ? {
            historyPage: history.page, historyWindowed: Boolean(history.page && !history.page.historyComplete),
            historyPageLoading: false, historyError: null,
          } : {}),
          messages: preserveLiveConversation
            ? mergeDurableMemberTranscriptWithLive(messages, nextState.messages)
            : messages,
          ...(activity ? {
            agentTaskNotifications: mergedActivity!.agentTaskNotifications,
            backgroundAgentTasks: mergedActivity!.backgroundAgentTasks,
          } : {}),
          connectionState: history ? 'connected' : nextState.connectionState,
          chatState: preserveLiveConversation && !isTerminal
            ? nextState.chatState
            : isActive
              ? 'thinking'
              : 'idle',
          ...(preserveLiveConversation && !isTerminal ? { streamingText } : {}),
          ...(!preserveLiveConversation || isTerminal ? {
            agentStreamRevision: preserveLiveConversation ? currentStreamRevision : 0,
            streamingText: '',
            streamingToolInput: '',
            activeToolUseId: null,
            activeToolName: null,
            activeThinkingId: null,
          } : {}),
        },
      },
    }
  })
}

function syncTeamMemberSessions(
  team: TeamDetail,
  snapshot: TeamWorkbenchSnapshot | undefined,
) {
  const sessions = useChatStore.getState().sessions
  for (const member of team.members) {
    const sessionId = memberSessionIdForTeam(team, member)
    const session = sessions[sessionId]
    if (!session) continue
    const openedKey = memberKeyForSession(useTeamStore.getState().memberTeamBySession[sessionId], sessionId)
    if (openedKey && openedKey !== memberIncarnationKey(team, member)) continue
    syncMemberSessionMessages(sessionId, member, snapshot, session.messages)
    if (snapshot?.native?.state === 'stopped' && polledMemberSessionId === sessionId) {
      useTeamStore.getState().stopMemberPolling()
      // The last notification may have arrived during an earlier page read.
      // Drain its tail once, including any split pages, without a new timer.
      const owner = connectionSignal()
      const inFlight = memberRefreshRequests.get(sessionId)?.promise
      void Promise.resolve(inFlight).then(() => {
        if (owner.aborted) return
        const state = useTeamStore.getState()
        if (latestWorkbenchSnapshotForTeam(state.workbenchesBySession, team)?.native?.state === 'stopped') {
          return state.refreshMemberSession(sessionId)
        }
      })
    }
  }
}

function invalidateMemberRequests(ids: Set<string>) {
  for (const sessionId of ids) {
    memberTranscriptCursors.delete(sessionId)
    memberTranscriptEntries.delete(sessionId)
    memberTranscriptNotifications.delete(sessionId)
    memberRefreshRequests.delete(sessionId)
    memberRefreshGenerations.set(
      sessionId,
      (memberRefreshGenerations.get(sessionId) ?? 0) + 1,
    )
    initialMemberSessionLoads.delete(sessionId)
    awaitingMemberReplies.delete(sessionId)
  }
}

function resetWorkbenchReads() {
  teamStoreGeneration += 1
  workbenchRefreshes.clear()
  publishedWorkbenchReads.clear()
  pendingWorkbenchLoads.clear()
  teamLifecycleGenerations.clear()
  teamDiscoveries.clear()
  teamDiscoveryCompletedAt.clear()
  absentWorkbenchCheckedAt.clear()
  deletedTeamNames.clear()
  deletedTeamIncarnations.clear()
  deletedTeamLifecycles.clear()
  clearTeamRetryTimers()
}

subscribeConnection(() => {
  resetWorkbenchReads()
  // An incoming host can reuse the lead, team incarnation and content hash.
  // Keep the last frame readable without merging it into the new timeline.
  useTeamStore.setState(state => {
    if (!Object.keys(state.workbenchesBySession).length) return state
    const workbenchesBySession = { ...state.workbenchesBySession }
    for (const [id, timeline] of Object.entries(workbenchesBySession)) {
      if (!timeline) continue
      const live = (!timeline.source || timeline.source === 'live') && !timeline.snapshots.at(-1)?.deletedAt
      workbenchesBySession[id] = {
        ...timeline, disconnected: true, loading: false,
        error: live ? t('status.disconnected') : timeline.error,
      }
    }
    return { workbenchesBySession }
  })
  // A recovered sidecar can reuse every member id. Its first read must own
  // its cursor and must not spend an echo on an old connection's pending send.
  const ids = new Set([
    ...memberTranscriptEntries.keys(),
    ...memberRefreshRequests.keys(),
    ...initialMemberSessionLoads.keys(),
    ...awaitingMemberReplies.keys(),
  ])
  if (!ids.size) return
  invalidateMemberRequests(ids)
  useChatStore.getState().applyBoundedUpdate(state => {
    const sessions = { ...state.sessions }
    for (const id of ids) {
      const session = sessions[id]
      if (!session) continue
      sessions[id] = {
        ...session,
        messages: session.messages.filter(message => !isPendingMemberMessage(message)),
        chatState: session.chatState === 'thinking' && !session.agentStreamRevision ? 'idle' : session.chatState,
        connectionState: 'disconnected',
        historyPage: undefined,
        historyPageLoading: false,
      }
    }
    return { sessions }
  })
})

function clearMemberSessionState(sessionIds: Iterable<string>): void {
  const ids = new Set(sessionIds)
  if (ids.size === 0) return
  invalidateMemberRequests(ids)
  useChatStore.getState().applyBoundedUpdate((state) => {
    const sessions = { ...state.sessions }
    for (const sessionId of ids) delete sessions[sessionId]
    return { sessions }
  })
  useActivityPanelStore.setState((state) => {
    const selectedSectionBySession = { ...state.selectedSectionBySession }
    const dismissedBackgroundTaskKeysBySession = {
      ...state.dismissedBackgroundTaskKeysBySession,
    }
    for (const sessionId of ids) {
      delete selectedSectionBySession[sessionId]
      delete dismissedBackgroundTaskKeysBySession[sessionId]
    }
    return {
      openSessionId: state.openSessionId && ids.has(state.openSessionId)
        ? null
        : state.openSessionId,
      selectedSectionBySession,
      dismissedBackgroundTaskKeysBySession,
    }
  })
}

export type TeamLifecycleIdentity = {
  incarnationId?: string
  createdAt?: number
}

type WorkbenchTarget = TeamLifecycleIdentity & { teamName: string }

function sessionWorkbenchFrames(
  timeline: TeamWorkbenchSessionTimeline,
  sessionId: string,
  target?: WorkbenchTarget,
  limit?: number,
) {
  const phone = getPhoneWorkspace()
  const frames = limit ? timeline.snapshots.slice(-limit) : timeline.snapshots
  const snapshots = frames.map(snapshot => {
    const team = toTeamDetail(snapshot.team as unknown as Record<string, unknown>)
    if (phone && !team.leadSessionId) team.leadSessionId = sessionId
    if (!team.incarnationId && timeline.incarnationId) team.incarnationId = timeline.incarnationId
    return { ...snapshot, team }
  })
  const latest = snapshots.at(-1)?.team
  if (phone && latest) {
    const run = timeline.incarnationId ?? latest.incarnationId
    if ((timeline.sessionId && timeline.sessionId !== sessionId) ||
        (target && !teamMatchesLifecycle(latest, target.teamName, sessionId, target)) ||
        snapshots.some(({ team }) => team.leadSessionId !== sessionId || team.name !== timeline.teamName ||
          (team.incarnationId && team.incarnationId !== run))) {
      throw new Error(t('agentTeams.read.failed'))
    }
  }
  return snapshots
}

function refreshTeamFromEvent(state: TeamStore, teamName: string, identity?: TeamLifecycleIdentity, leadSessionId?: string) {
  // The session timeline includes the full roster. Only desktop needs the
  // separate named detail read alongside its incremental workbench frame.
  if (getPhoneWorkspace()) {
    void refreshPhoneWorkbench(state, teamName, identity, leadSessionId)
    return
  }
  void state.fetchTeamDetail(teamName, identity)
  void state.fetchWorkbench(teamName, identity)
}

function refreshPhoneWorkbench(state: TeamStore, teamName: string, identity?: TeamLifecycleIdentity, leadSessionId?: string) {
  if (deletedTeamNames.has(teamName) || (identity?.incarnationId && deletedTeamIncarnations.has(identity.incarnationId))) return
  const sessionId = leadSessionId ?? liveWorkbenchSession(state, teamName, identity)
  if (!sessionId) return
  const latest = state.workbenchesBySession[sessionId]?.snapshots.at(-1)
  if (latest && (latest.deletedAt || !teamMatchesLifecycle(latest.team, teamName, sessionId, identity))) return
  const pending = pendingTeamCreation(state, teamName)
  const announced = pending?.leadSessionId === sessionId ? pending.identity : undefined
  if (announced?.incarnationId && identity?.incarnationId && identity.incarnationId !== announced.incarnationId) return
  const name = state.teamNameBySession[sessionId]
  if (name && name !== teamName) return
  return state.fetchTeamForSession(sessionId, {
    force: true,
    target: {
      teamName,
      incarnationId: identity?.incarnationId ?? latest?.team.incarnationId ?? announced?.incarnationId,
      createdAt: identity?.createdAt ?? announced?.createdAt,
    },
  })
}

function retireMemberSessions(state: TeamStore, teams: TeamDetail[]) {
  const ids = new Set(teams.flatMap(team =>
    team.members.map(member => memberSessionIdForTeam(team, member)),
  ))
  for (const [id, owner] of Object.entries(state.memberTeamBySession)) {
    if (owner && teams.some(team => sameWorkbenchRun(owner, team))) ids.add(id)
  }
  if (!ids.size) return {}
  if (polledMemberSessionId && ids.has(polledMemberSessionId)) state.stopMemberPolling()
  clearMemberSessionState(ids)
  for (const id of ids) {
    releaseWorkspaceSession(id)
    useTabStore.getState().closeTab(id)
  }
  function remaining<T>(entries: Record<string, T>) {
    return Object.fromEntries(Object.entries(entries).filter(([id]) => !ids.has(id)))
  }
  return {
    memberTeamBySession: remaining(state.memberTeamBySession),
    memberSnapshotBySession: remaining(state.memberSnapshotBySession),
    memberOwnerAgentIdsBySession: remaining(state.memberOwnerAgentIdsBySession),
    memberTaskAnchorsBySession: remaining(state.memberTaskAnchorsBySession),
  }
}

// Either read endpoint can be the first to learn about a missed recreation.
// Retire the previous run before publishing the new timeline and cursor together.
function prepareWorkbenchRun(state: TeamStore, sessionId: string, team: TeamDetail, order: number) {
  const previous = state.workbenchesBySession[sessionId]?.snapshots.at(-1)
  if (!previous || sameWorkbenchRun(previous.team, team)) return

  if (!previous.deletedAt) {
    clearTeamRetryTimers(previous.team.name)
    const pending = workbenchRefreshes.get(previous.team.name)
    if (!pending || pending.order <= order) advanceTeamLifecycle(previous.team.name)
  }
  teamDiscoveryCompletedAt.delete(sessionId)
  return retireMemberSessions(state, [previous.team])
}

type TeamStore = {
  teams: TeamSummary[]
  activeTeam: TeamDetail | null
  memberColors: Map<string, AgentColor>
  error: string | null
  workbenchesBySession: Record<string, TeamWorkbenchTimeline | undefined>
  workbenchHistoryIndexBySession: Record<string, number | null | undefined>
  teamNameBySession: Record<string, string | undefined>
  activeTeamStartedAtBySession: Record<string, number | undefined>
  memberTeamBySession: Record<string, TeamDetail | undefined>
  memberSnapshotBySession: Record<string, TeamWorkbenchSnapshot | undefined>
  memberOwnerAgentIdsBySession: Record<string, string[] | undefined>
  /** Task boundaries inside each member conversation, keyed by member session. */
  memberTaskAnchorsBySession: Record<string, TeamTaskAnchor[] | undefined>

  fetchTeams: () => Promise<void>
  fetchTeamDetail: (name: string, identity?: TeamLifecycleIdentity) => Promise<void>
  fetchTeamForSession: (sessionId: string, options?: { force?: boolean; explicit?: boolean; target?: WorkbenchTarget }) => Promise<void>
  fetchWorkbench: (teamName: string, identity?: TeamLifecycleIdentity) => Promise<void>
  setWorkbenchHistoryIndex: (sessionId: string, index: number | null) => void
  getTeamByMemberSessionId: (sessionId: string) => TeamDetail | null
  getMemberBySessionId: (sessionId: string) => TeamMember | null
  getMemberWriteAccess: (sessionId: string) => 'current' | 'readonly' | 'changed' | 'unavailable'
  openCurrentMemberExecution: (sessionId: string) => void
  refreshMemberSession: (sessionId: string, olderCursor?: string) => Promise<void>
  loadOlderMemberHistory: (sessionId: string) => Promise<void>
  ensureMemberSession: (sessionId: string) => Promise<void>
  openMemberFromActivity: (
    leadSessionId: string,
    teamName: string,
    memberName: string,
    startedAt: number,
  ) => Promise<boolean>
  openMemberSession: (
    member: TeamMember,
    team?: TeamDetail,
    snapshot?: TeamWorkbenchSnapshot,
  ) => void
  sendMessageToMember: (sessionId: string, content: string) => Promise<void>
  /** Switches a member's model through the team runtime; rejects with the server's error. */
  updateMemberRuntime: (sessionId: string, selection: RuntimeSelection) => Promise<void>
  startMemberPolling: (sessionId: string, force?: boolean) => void
  stopMemberPolling: () => void
  clearTeam: () => void

  // WebSocket handlers
  handleTeamCreated: (
    teamName: string,
    leadSessionId: string,
    identity?: TeamLifecycleIdentity,
  ) => void
  handleTeamUpdate: (
    teamName: string,
    members: TeamMemberStatus[],
    identity?: TeamLifecycleIdentity,
    leadSessionId?: string,
  ) => void
  handleTeamWorkbenchUpdated: (
    teamName: string,
    identity?: TeamLifecycleIdentity,
    leadSessionId?: string,
  ) => void
  handleTeamDeleted: (
    teamName: string,
    leadSessionId?: string,
    identity?: TeamLifecycleIdentity,
  ) => void
}

export const useTeamStore = create<TeamStore>((set, get) => ({
  teams: [],
  activeTeam: null,
  memberColors: new Map(),
  error: null,
  workbenchesBySession: {},
  workbenchHistoryIndexBySession: {},
  teamNameBySession: {},
  activeTeamStartedAtBySession: {},
  memberTeamBySession: {},
  memberSnapshotBySession: {},
  memberOwnerAgentIdsBySession: {},
  memberTaskAnchorsBySession: {},

  fetchTeams: async () => {
    if (getPhoneWorkspace()?.projectRoot) return
    set({ error: null })
    try {
      const { teams } = await teamsApi.list()
      set({ teams })
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) })
    }
  },

  fetchTeamDetail: async (name, identity) => {
    if (getPhoneWorkspace()) return refreshPhoneWorkbench(get(), name, identity)
    if (deletedTeamNames.has(name)) return
    const storeGeneration = teamStoreGeneration
    const lifecycleGeneration = teamLifecycleGenerations.get(name) ?? 0
    const order = ++workbenchReadOrder
    set({ error: null })
    try {
      const raw = await teamsApi.get(name) as Record<string, unknown>
      const detail = toTeamDetail(raw)
      if (
        deletedTeamNames.has(name) ||
        teamIsDeleted(detail) ||
        !matchesTeamRead(detail, name, identity) ||
        (detail.leadSessionId && supersededWorkbenchRead(get(), detail.leadSessionId, detail, order)) ||
        teamStoreGeneration !== storeGeneration ||
        (teamLifecycleGenerations.get(name) ?? 0) !== lifecycleGeneration
      ) return
      set((state) => ({
        activeTeam: detail,
        memberColors: memberColorsForTeam(detail),
        ...(detail.leadSessionId ? {
          ...updateActiveTeamScope(
            state.teamNameBySession,
            state.activeTeamStartedAtBySession,
            detail.leadSessionId,
            detail.name,
            teamTimestamp(detail.createdAt),
          ),
        } : {}),
      }))
      syncTeamMemberSessions(
        detail,
        latestWorkbenchSnapshotForTeam(get().workbenchesBySession, detail),
      )
    } catch (err) {
      const lead = liveWorkbenchSession(get(), name)
      if (
        (lead && (publishedWorkbenchReads.get(lead) ?? 0) > order) ||
        deletedTeamNames.has(name) ||
        teamStoreGeneration !== storeGeneration ||
        (teamLifecycleGenerations.get(name) ?? 0) !== lifecycleGeneration
      ) return
      set({ error: err instanceof Error ? err.message : String(err) })
    }
  },

  fetchTeamForSession: async (sessionId, options) => {
    const target = options?.target
    const owner = getPhoneWorkspace() ? connectionSignal() : undefined
    const absentAt = absentWorkbenchCheckedAt.get(sessionId)
    // Re-entering an ordinary session should not repeat a confirmed missing
    // lookup. Reconnect forces a fresh read; expiry also recovers missed events.
    if (!options?.force && !options?.explicit && absentAt !== undefined && Date.now() - absentAt < ABSENT_WORKBENCH_TTL_MS) return
    absentWorkbenchCheckedAt.delete(sessionId)
    const known = get().workbenchesBySession[sessionId]
    if (known?.snapshots.length && !target) {
      const latest = known.snapshots.at(-1)!
      set((state) => updateActiveTeamScope(
        state.teamNameBySession,
        state.activeTeamStartedAtBySession,
        sessionId,
        latest.deletedAt ? undefined : known.teamName,
        teamTimestamp(latest.team.createdAt),
      ))
      const lastDurableDiscovery = teamDiscoveryCompletedAt.get(sessionId) ?? 0
      if (
        !options?.force && !options?.explicit &&
        !latest.deletedAt &&
        Date.now() - lastDurableDiscovery < TEAM_DISCOVERY_TTL_MS
      ) return
    }

    // Reconnect may discover a new run during a manual retry. Its failure
    // must not consume the retry's result or finish the visible load.
    const order = ++workbenchReadOrder
    const lane = options?.explicit ? 'explicit' : 'background'
    const reads = teamDiscoveries.get(sessionId)
    const pendingRetry = reads?.explicit !== undefined && pendingWorkbenchLoads.get(sessionId) === reads.explicit
    const showRefresh = options?.explicit || (target && !pendingRetry)
    teamDiscoveries.set(sessionId, options?.explicit
      ? { explicit: order }
      : { ...reads, background: order })
    const isCurrent = () => !owner?.aborted && teamDiscoveries.get(sessionId)?.[lane] === order
    let error: string | null = null
    if (showRefresh) {
      pendingWorkbenchLoads.set(sessionId, order)
      set(state => ({
        workbenchesBySession: {
          ...state.workbenchesBySession,
          [sessionId]: {
            teamName: state.teamNameBySession[sessionId] ?? '', snapshots: [],
            ...known, loading: true, error: known?.snapshots.length ? known.error : null,
          },
        },
      }))
    }
    try {
      const timeline = target
        ? await teamsApi.getWorkbenchForSession(sessionId, { teamName: target.teamName, incarnationId: target.incarnationId })
        : await teamsApi.getWorkbenchForSession(sessionId)
      if (!isCurrent()) return
      const snapshots = sessionWorkbenchFrames(timeline, sessionId, target, WORKBENCH_HISTORY_LIMIT)
      const latest = snapshots.at(-1)
      if (!latest) {
        if (known?.snapshots.length) error = known.error ?? 'No team records'
        return
      }
      const detail = latest.team
      const state = get()
      if (detail.leadSessionId && detail.leadSessionId !== sessionId) return
      // An archive can still end at the previous run while the announced team starts up.
      const creation = pendingTeamCreation(state, timeline.teamName)
      if (creation?.leadSessionId === sessionId && (latest.deletedAt || timeline.source !== 'live') &&
          !matchesTeamRead(detail, timeline.teamName, creation.identity)) return
      if (supersededWorkbenchRead(state, sessionId, detail, order)) {
        // Keep the live frames and their newer rosters where the two windows overlap.
        const current = state.workbenchesBySession[sessionId]
        const tail = current?.snapshots.at(-1)
        if (!current || !tail || !sameWorkbenchRun(tail.team, detail)) return
        const live = current.snapshots
        const start = snapshots.findIndex((frame, index) =>
          frame.version === live[0]!.version &&
          snapshots.slice(index).every((item, offset) => item.version === live[offset]?.version),
        )
        if (start <= 0) return
        const merged = [...snapshots.slice(0, start), ...live].slice(-WORKBENCH_HISTORY_LIMIT)
        set(updateTimeline(state, sessionId, { ...current, snapshots: merged }))
        return
      }
      const deletedLifecycle = deletedTeamLifecycles.get(timeline.teamName)
      const discoveredCreatedAt = detail.createdAt
        ? teamTimestamp(detail.createdAt, Number.NaN)
        : Number.NaN
      const isNewIncarnation = Boolean(
        deletedLifecycle && (
          (
            detail.incarnationId &&
            deletedLifecycle.incarnationId &&
            detail.incarnationId !== deletedLifecycle.incarnationId
          ) ||
          (
            detail.leadSessionId &&
            deletedLifecycle.leadSessionId &&
            detail.leadSessionId !== deletedLifecycle.leadSessionId
          ) ||
          (
            Number.isFinite(discoveredCreatedAt) &&
            discoveredCreatedAt > deletedLifecycle.deletedAt
          )
        ),
      )
      if (
        teamIsDeleted(detail) &&
        !latest.deletedAt &&
        !isNewIncarnation
      ) return
      if (isNewIncarnation) {
        deletedTeamNames.delete(timeline.teamName)
        deletedTeamLifecycles.delete(timeline.teamName)
        advanceTeamLifecycle(timeline.teamName)
      }
      const runChange = prepareWorkbenchRun(state, sessionId, detail, order)
      const next = { teamName: timeline.teamName, source: timeline.source, snapshots, loading: false, error: null }
      publishWorkbenchRead(sessionId, order, next)
      set((state) => ({
        ...runChange,
        activeTeam: detail,
        memberColors: memberColorsForTeam(detail),
        ...updateActiveTeamScope(
          state.teamNameBySession,
          state.activeTeamStartedAtBySession,
          sessionId,
          latest.deletedAt ? undefined : timeline.teamName,
          teamTimestamp(detail.createdAt),
        ),
        ...updateTimeline(state, sessionId, next, Boolean(runChange)),
      }))
      syncTeamMemberSessions(detail, latest)
      teamDiscoveryCompletedAt.set(sessionId, Date.now())
    } catch (err) {
      // Only this endpoint's explicit absence is cacheable. Other 404s, server
      // failures and timeouts retain their API diagnostics and remain retryable.
      if (!isCurrent()) return
      const missing = err instanceof ApiError &&
        err.status === 404 &&
        err.body !== null &&
        typeof err.body === 'object' &&
        'error' in err.body && err.body.error === 'NOT_FOUND' &&
        'message' in err.body && err.body.message === `No Agent Teams workbench for session: ${sessionId}`
      if (missing && !target && !get().workbenchesBySession[sessionId]?.snapshots.length) {
        absentWorkbenchCheckedAt.set(sessionId, Date.now())
      } else {
        error = err instanceof Error ? err.message : String(err)
      }
    } finally {
      if (showRefresh) set(state => finishWorkbenchRead(state, sessionId, order, error))
    }
  },

  fetchWorkbench: async (teamName, identity) => {
    if (getPhoneWorkspace()) return refreshPhoneWorkbench(get(), teamName, identity)
    if (deletedTeamNames.has(teamName)) return
    const lifecycleGeneration = teamLifecycleGenerations.get(teamName) ?? 0
    const previous = workbenchRefreshes.get(teamName)
    const order = ++workbenchReadOrder
    const request = { sessionId: liveWorkbenchSession(get(), teamName, identity), order }
    workbenchRefreshes.set(teamName, request)
    const isCurrent = () => workbenchRefreshes.get(teamName) === request &&
      (teamLifecycleGenerations.get(teamName) ?? 0) === lifecycleGeneration
    set(state => {
      const { sessionId } = request
      const next = previous ? finishWorkbenchRead(state, previous.sessionId, previous.order) : state
      if (!sessionId) return next
      const pending = pendingWorkbenchLoads.get(sessionId)
      if (pending !== undefined && pending === teamDiscoveries.get(sessionId)?.explicit) return next
      pendingWorkbenchLoads.set(sessionId, order)
      return {
        workbenchesBySession: {
          ...next.workbenchesBySession,
          [sessionId]: { ...state.workbenchesBySession[sessionId]!, loading: true },
        },
      }
    })

    let error: string | null = null
    try {
      const raw = await teamsApi.getWorkbench(teamName)
      const team = toTeamDetail(raw.team as unknown as Record<string, unknown>)
      if (!isCurrent() || teamIsDeleted(team) || !matchesTeamRead(team, teamName, identity)) return
      const snapshot: TeamWorkbenchSnapshot = { ...raw, team }
      const sessionId = team.leadSessionId
      if (!sessionId || supersededWorkbenchRead(get(), sessionId, team, order)) return
      absentWorkbenchCheckedAt.delete(sessionId)

      const state = get()
      const runChange = prepareWorkbenchRun(state, sessionId, team, order)
      const previous = state.workbenchesBySession[sessionId]
      const next = appendWorkbenchSnapshot(runChange || previous?.disconnected ? undefined : previous, snapshot)
      next.source = 'live'
      publishWorkbenchRead(sessionId, order, next)
      set((state) => ({
        ...runChange,
        activeTeam: team,
        memberColors: memberColorsForTeam(team),
        ...updateActiveTeamScope(
          state.teamNameBySession,
          state.activeTeamStartedAtBySession,
          sessionId,
          snapshot.deletedAt ? undefined : team.name,
          teamTimestamp(team.createdAt),
        ),
        ...updateTimeline(state, sessionId, next, Boolean(runChange)),
      }))
      syncTeamMemberSessions(team, snapshot)
    } catch (err) {
      if (isCurrent()) error = err instanceof Error ? err.message : String(err)
    } finally {
      if (workbenchRefreshes.get(teamName) === request) {
        workbenchRefreshes.delete(teamName)
        set(state => finishWorkbenchRead(state, request.sessionId, order, error))
      }
    }
  },

  setWorkbenchHistoryIndex: (sessionId, index) => set((state) => {
    const timeline = state.workbenchesBySession[sessionId]
    const snapshots = timeline?.snapshots ?? []
    const nextIndex = index === null
      ? null
      : Math.max(0, Math.min(snapshots.length - 1, Math.round(index)))
    return {
      ...(timeline?.historyEvicted ? {
        workbenchesBySession: {
          ...state.workbenchesBySession,
          [sessionId]: { ...timeline, historyEvicted: false },
        },
      } : {}),
      workbenchHistoryIndexBySession: {
        ...state.workbenchHistoryIndexBySession,
        [sessionId]: nextIndex,
      },
    }
  }),

  getTeamByMemberSessionId: (sessionId: string) => teamForMemberSession(get(), sessionId),

  getMemberBySessionId: (sessionId: string) => {
    const team = get().getTeamByMemberSessionId(sessionId)
    if (!team) return null
    return team.members.find((member) => memberSessionIdForTeam(team, member) === sessionId) ?? null
  },

  getMemberWriteAccess: (sessionId) => {
    const state = get()
    const execution = currentMemberExecution(state, sessionId)
    if (!execution) return 'unavailable'
    if (execution.changed) return 'changed'
    return getPhoneWorkspace() || isReadOnlyMemberSession(state, sessionId) ? 'readonly' : 'current'
  },

  openCurrentMemberExecution: (sessionId) => {
    const execution = currentMemberExecution(get(), sessionId)
    if (!execution?.changed) return
    // Keep the tab, its draft and the workbench's replay position.
    set(selectMemberExecution(get(), sessionId, execution.team, execution.snapshot))
    void get().ensureMemberSession(sessionId)
  },

  loadOlderMemberHistory: async sessionId => {
    const before = useChatStore.getState().sessions[sessionId]
    const cursor = before?.historyPage?.nextCursor
    if (!cursor || before.historyPageLoading) return
    const owner = connectionSignal()
    const generation = memberRefreshGenerations.get(sessionId)
    await memberRefreshRequests.get(sessionId)?.promise
    if (owner.aborted || memberRefreshGenerations.get(sessionId) !== generation) return
    const chat = useChatStore.getState()
    const current = chat.sessions[sessionId]
    const member = get().getMemberBySessionId(sessionId)
    if (!current || current.historyPage?.nextCursor !== cursor || current.historyPageLoading || !member ||
        (!member.sessionId && memberExecutionChanged(get(), sessionId))) return
    chat.applyBoundedUpdate(state => ({
      sessions: { ...state.sessions, [sessionId]: { ...current, historyPageLoading: true } },
    }))
    await get().refreshMemberSession(sessionId, cursor)
  },

  refreshMemberSession: (sessionId, olderCursor) => {
    const team = get().getTeamByMemberSessionId(sessionId)
    const member = get().getMemberBySessionId(sessionId)
    if (!team || !member) return Promise.resolve()
    if (!member.sessionId && memberExecutionChanged(get(), sessionId)) return Promise.resolve()

    const storeGeneration = teamStoreGeneration
    // An identified archive can stay open while a different lead reuses the
    // name. Retiring its actual execution already advances memberRefreshGenerations.
    const readGeneration = () => team.incarnationId && team.leadSessionId
      ? 0
      : teamLifecycleGenerations.get(team.name) ?? 0
    const lifecycleGeneration = readGeneration()
    const incarnationKey = memberIncarnationKey(team, member)
    const requestedSession = useChatStore.getState().sessions[sessionId]
    const requestedMutationEpoch = requestedSession?.historyMutationEpoch ?? 0
    const requestedStreamRevision = requestedSession?.agentStreamRevision ?? 0
    const requestedTaskUpdatedAt = new Map<string, number>()
    for (const task of Object.values(requestedSession?.backgroundAgentTasks ?? {})) {
      requestedTaskUpdatedAt.set(task.taskId, task.updatedAt)
      if (task.toolUseId) requestedTaskUpdatedAt.set(task.toolUseId, task.updatedAt)
    }
    const inFlight = memberRefreshRequests.get(sessionId)
    if (
      inFlight?.storeGeneration === storeGeneration &&
      inFlight.lifecycleGeneration === lifecycleGeneration &&
      inFlight.incarnationKey === incarnationKey
    ) {
      return inFlight.promise
    }
    const generation = (memberRefreshGenerations.get(sessionId) ?? 0) + 1
    memberRefreshGenerations.set(sessionId, generation)
    const previousCursor = memberTranscriptCursors.get(sessionId)
    const cursorMatchesMember = previousCursor?.incarnationKey === incarnationKey

    let followTail = false
    const operation = (async () => {
      try {
        const response = await teamsApi.getMemberTranscript(
          team.name,
          member.agentId,
          {
            ...(olderCursor ? { olderCursor } : cursorMatchesMember ? previousCursor.tail : {}),
            ...(member.sessionId ? { memberSessionId: member.sessionId } : {}),
            ...(team.leadSessionId ? { leadSessionId: team.leadSessionId } : {}),
            ...(team.incarnationId ? { incarnationId: team.incarnationId } : {}),
          },
        )
        const currentTeam = get().getTeamByMemberSessionId(sessionId)
        const currentMember = get().getMemberBySessionId(sessionId)
        if (
          memberRefreshGenerations.get(sessionId) !== generation ||
          teamStoreGeneration !== storeGeneration ||
          readGeneration() !== lifecycleGeneration ||
          currentTeam?.name !== team.name ||
          currentMember?.agentId !== member.agentId ||
          memberIncarnationKey(currentTeam, currentMember) !== incarnationKey
        ) return
        // An older sidecar may ignore the execution parameter and serve the live roster.
        if (response.memberSessionId
          ? response.memberSessionId !== member.sessionId
          : memberExecutionChanged(get(), sessionId)) {
          throw new Error('Unconfirmed team member execution')
        }
        const { messages } = response
        const asEntries: MessageEntry[] = messages.map((msg) => ({
          id: msg.id,
          type: msg.type as MessageEntry['type'],
          content: msg.content,
          timestamp: msg.timestamp,
          model: msg.model,
          parentToolUseId: msg.parentToolUseId,
          // Structured tool output drives the richer result renderers; omitting
          // it here flattened every member tool call back to plain text.
          toolUseResult: msg.toolUseResult,
        }))
        const hasIncrementalMetadata = typeof response.signature === 'string' &&
          typeof response.cursor === 'string' &&
          response.afterOrdinal !== undefined
        const existingEntries = memberTranscriptEntries.get(sessionId) ?? []
        const existingNotifications = memberTranscriptNotifications.get(sessionId) ?? []
        const incremental = cursorMatchesMember && !response.reset && hasIncrementalMetadata
        const prepend = Boolean(olderCursor && incremental && response.page)
        const mergedEntries = prepend
          ? mergeTranscriptEntries(asEntries, existingEntries)
          : mergeTranscriptEntries(incremental ? existingEntries : [], asEntries)
        const mergedNotifications = prepend
          ? mergeTranscriptNotifications(response.taskNotifications ?? [], existingNotifications)
          : mergeTranscriptNotifications(incremental ? existingNotifications : [], response.taskNotifications ?? [])
        memberTranscriptEntries.set(sessionId, mergedEntries)
        memberTranscriptNotifications.set(sessionId, mergedNotifications)
        const incomingOwnerAgentIds = response.ownerAgentIds ?? []
        const incomingTaskAnchors = response.taskAnchors ?? []
        set((state) => ({
          memberOwnerAgentIdsBySession: {
            ...state.memberOwnerAgentIdsBySession,
            [sessionId]: response.reset || !cursorMatchesMember
              ? [...new Set(incomingOwnerAgentIds)]
              : [...new Set([
                  ...(state.memberOwnerAgentIdsBySession[sessionId] ?? []),
                  ...incomingOwnerAgentIds,
                ])],
          },
          // Anchors arrive per cursor page, so a delta appends the same way the
          // transcript does and a reset replaces the whole run.
          memberTaskAnchorsBySession: {
            ...state.memberTaskAnchorsBySession,
            [sessionId]: prepend
              ? mergeTaskAnchors(incomingTaskAnchors, state.memberTaskAnchorsBySession[sessionId] ?? [])
              : mergeTaskAnchors(incremental ? state.memberTaskAnchorsBySession[sessionId] ?? [] : [], incomingTaskAnchors),
          },
        }))
        // Mapping the complete durable transcript keeps state that spans entries
        // intact across cursor pages (for example a goal command and its output).
        // Pending local sends are merged back only after that projection.
        const transcriptMessages = mapHistoryMessagesToUiMessages(
          mergedEntries,
          { includeTeammateMessages: true },
        )
        const currentSession = useChatStore.getState().sessions[sessionId]
        const existingMessages = currentSession?.messages ?? []
        const currentMutationEpoch = currentSession?.historyMutationEpoch ?? 0
        const replies = awaitingMemberReplies.get(sessionId)
        const merge = currentMutationEpoch !== requestedMutationEpoch
          ? mergeMemberTranscriptDelta
          : mergeMemberTranscriptMessages
        const mergedMessages = merge(existingMessages, transcriptMessages, replies, prepend)
        const activity = reconstructRunActivityFromTranscript(mergedEntries, mergedNotifications)
        if (hasIncrementalMetadata && !prepend) {
          memberTranscriptCursors.set(sessionId, {
            teamName: team.name,
            incarnationKey,
            incarnationId: teamIdentityKey(team),
            tail: { signature: response.signature!, cursor: response.cursor!, afterOrdinal: response.afterOrdinal! },
          })
        } else if (!hasIncrementalMetadata) {
          memberTranscriptCursors.delete(sessionId)
        }
        // Older pages are anchored to the initial snapshot. The tail follows
        // new complete lines and must never advance the older-page boundary.
        let page = response.page
        const prior = requestedSession?.historyPage
        if (incremental && page && prior) {
          const boundary = prepend ? page : prior
          const omitted = prior.omittedOversizedEntries + page.omittedOversizedEntries
          const truncated = Boolean(page.contentTruncated || prior.contentTruncated)
          page = {
            ...(prepend ? prior : page),
            nextCursor: boundary.nextCursor, hasMore: boundary.hasMore,
            omittedOversizedEntries: omitted, contentTruncated: truncated,
            historyComplete: !boundary.hasMore && !omitted && !truncated && page.tailComplete !== false,
          }
        }
        const snapshot = latestWorkbenchSnapshotForTeam(
          get().workbenchesBySession,
          currentTeam,
        ) ?? get().memberSnapshotBySession[sessionId]
        syncMemberSessionMessages(
          sessionId,
          currentMember,
          snapshot,
          mergedMessages,
          activity,
          requestedMutationEpoch,
          requestedTaskUpdatedAt,
          requestedStreamRevision,
          { page },
        )
        followTail = !olderCursor && page?.tailComplete === false && !!response.cursor && response.cursor !== previousCursor?.tail.cursor
      } catch (error) {
        const currentTeam = get().getTeamByMemberSessionId(sessionId)
        const currentMember = get().getMemberBySessionId(sessionId)
        if (
          memberRefreshGenerations.get(sessionId) !== generation ||
          teamStoreGeneration !== storeGeneration ||
          readGeneration() !== lifecycleGeneration ||
          !currentTeam ||
          !currentMember ||
          memberIncarnationKey(currentTeam, currentMember) !== incarnationKey
        ) return
        const existingMessages = useChatStore.getState().sessions[sessionId]?.messages ?? []
        if (olderCursor) {
          useChatStore.getState().applyBoundedUpdate(state => {
            const current = state.sessions[sessionId]
            if (!current) return {}
            return { sessions: { ...state.sessions, [sessionId]: {
              ...current, historyPageLoading: false,
              historyError: error instanceof Error ? error.message : String(error),
            } } }
          })
          return
        }
        const snapshot = latestWorkbenchSnapshotForTeam(
          get().workbenchesBySession,
          currentTeam,
        ) ?? get().memberSnapshotBySession[sessionId]
        syncMemberSessionMessages(
          sessionId,
          currentMember,
          snapshot,
          existingMessages,
          undefined,
          undefined,
          undefined,
          requestedStreamRevision,
        )
      }
    })()
    const token = {}
    const request: Promise<void> = operation.finally(() => {
      if (memberRefreshRequests.get(sessionId)?.token !== token) return
      memberRefreshRequests.delete(sessionId)
      // A name-only lifecycle change can invalidate a legacy page without
      // closing the tab. Release just this request's cursor for a retry.
      if (olderCursor && useChatStore.getState().sessions[sessionId]?.historyPageLoading) {
        useChatStore.getState().applyBoundedUpdate(state => {
          const current = state.sessions[sessionId]
          if (current?.historyPage?.nextCursor !== olderCursor) return {}
          return { sessions: { ...state.sessions, [sessionId]: { ...current, historyPageLoading: false } } }
        })
      }
    }).then(() => {
      // A stopped member has no next polling tick. Drain complete lines while
      // this tab still owns the same generation and the cursor keeps advancing.
      if (followTail && memberRefreshGenerations.get(sessionId) === generation &&
          teamStoreGeneration === storeGeneration && readGeneration() === lifecycleGeneration) {
        return get().refreshMemberSession(sessionId)
      }
    })
    memberRefreshRequests.set(sessionId, {
      storeGeneration,
      lifecycleGeneration,
      incarnationKey,
      token,
      promise: request,
    })
    return request
  },

  ensureMemberSession: (sessionId) => {
    const existing = initialMemberSessionLoads.get(sessionId)
    if (existing) return existing

    const request = get().refreshMemberSession(sessionId)
    initialMemberSessionLoads.set(sessionId, request)
    void request.finally(() => {
      if (initialMemberSessionLoads.get(sessionId) === request) {
        initialMemberSessionLoads.delete(sessionId)
      }
    })
    return request
  },

  openMemberFromActivity: async (leadSessionId, teamName, memberName, startedAt) => {
    const cached = get().workbenchesBySession[leadSessionId]
    let snapshot = snapshotForTeamActivity(
      cached?.disconnected ? [] : cached?.snapshots ?? [],
      teamName,
      startedAt,
    )
    if (!snapshot) {
      try {
        const owner = connectionSignal()
        const timeline = await teamsApi.getWorkbenchForSession(leadSessionId, {
          teamName,
          at: startedAt,
        })
        if (owner.aborted) return false
        const snapshots = sessionWorkbenchFrames(timeline, leadSessionId, { teamName })
        snapshot = snapshotForTeamActivity(snapshots, teamName, startedAt) ?? snapshots.at(-1)
      } catch {
        return false
      }
    }
    if (!snapshot) return false
    const member = snapshot.team.members.find((candidate) => (
      memberMatchesIdentity(candidate, memberName)
    ))
    if (!member || member.agentId === snapshot.team.leadAgentId) return false
    get().openMemberSession(member, snapshot.team, snapshot)
    return true
  },

  openMemberSession: (member: TeamMember, requestedTeam?: TeamDetail, snapshot?: TeamWorkbenchSnapshot) => {
    const team = snapshot?.team ?? requestedTeam ?? get().activeTeam
    if (!team) return

    if (get().activeTeam?.name !== team.name) {
      set({ activeTeam: team, memberColors: memberColorsForTeam(team) })
    }

    get().stopMemberPolling()

    const incarnationId = teamIdentityKey(team)
    const sessionId = memberSessionId(member.agentId, incarnationId)
    // An activity row can still refer to the previous CLI after a roster refresh.
    const openedTeam = {
      ...team,
      members: team.members.map(candidate => (
        candidate.agentId === member.agentId && candidate.sessionId !== member.sessionId ? member : candidate
      )),
    }
    set(selectMemberExecution(get(), sessionId, openedTeam, snapshot))
    // Start the expensive transcript lookup in the click turn. The member
    // page's mount effect joins this promise, including React StrictMode's
    // second development mount, instead of launching another filesystem scan.
    void get().ensureMemberSession(sessionId)

    const tabStore = useTabStore.getState()
    const activeTab = tabStore.tabs.find((tab) => tab.sessionId === tabStore.activeTabId)
    const openedSessionId = tabStore.openTeamMemberTab(
      team.leadSessionId ?? team.name,
      member.agentId,
      member.name || member.role,
      activeTab?.type === 'team' ? activeTab.sessionId : undefined,
      incarnationId,
    )
    const activityPanel = useActivityPanelStore.getState()
    const relatedSessionIds = new Set([
      team.leadSessionId,
      ...team.members.map((teamMember) => memberSessionIdForTeam(team, teamMember)),
    ].filter((value): value is string => Boolean(value)))
    const openPanelTeam = activityPanel.openSessionId
      ? get().getTeamByMemberSessionId(activityPanel.openSessionId)
      : null
    if (
      activityPanel.openSessionId && (
        relatedSessionIds.has(activityPanel.openSessionId) ||
        openPanelTeam?.name === team.name
      )
    ) {
      activityPanel.open(openedSessionId)
    }
  },

  sendMessageToMember: async (sessionId, content) => {
    const owner = connectionSignal()
    const { team, member, key: incarnationKey } = memberWriteTarget(get(), sessionId)

    const messages = useChatStore.getState().sessions[sessionId]?.messages ?? []
    const optimisticMessage = [...messages].reverse().find((message) => (
      isPendingMemberMessage(message) && message.content === content
    ))
    const awaitingReply: AwaitingMemberReply = {
      optimisticId: optimisticMessage?.id,
      delivery: 'sending',
      content,
      sentAt: optimisticMessage?.timestamp ?? Date.now(),
      baselineMessageKeys: new Set(
        messages
          .filter((message) => message.id !== optimisticMessage?.id)
          .map(memberMessageKey),
      ),
      ...(member.status === 'error' ? { failureAtSend: member.lastError ?? null } : {}),
      waitingForResume: member.activity === 'stopped',
    }
    awaitingMemberReplies.set(sessionId, [
      ...(awaitingMemberReplies.get(sessionId) ?? []),
      awaitingReply,
    ])

    try {
      if (team.incarnationId || member.sessionId) {
        await teamsApi.sendMemberMessage(team.name, member.agentId, content, {
          incarnationId: team.incarnationId, sessionId: member.sessionId,
        })
      } else {
        await teamsApi.sendMemberMessage(team.name, member.agentId, content)
      }
      if (owner.aborted) return
      awaitingReply.delivery = 'accepted'
      // A message is what brings a failed member back, so its conversation
      // keeps following the transcript like any other member's.
      const current = currentMemberExecution(get(), sessionId)
      if (current?.key !== incarnationKey || current.changed) {
        removeAwaitingMemberReply(sessionId, awaitingReply)
        return
      }
      get().startMemberPolling(sessionId, true)
      await get().refreshMemberSession(sessionId)
    } catch (error) {
      if (owner.aborted) throw error
      if (awaitingReply.optimisticId) {
        awaitingReply.delivery = memberDeliveryRefusal(error) ? 'refused' : 'uncertain'
        awaitingReply.baselineMessageKeys.clear()
      } else {
        removeAwaitingMemberReply(sessionId, awaitingReply)
      }
      throw error
    }
  },

  updateMemberRuntime: async (sessionId, selection) => {
    const owner = connectionSignal()
    const { team, member, key } = memberWriteTarget(get(), sessionId)
    const { member: updated } = await teamsApi.updateMemberRuntime(team.name, member.agentId, {
      ...(team.incarnationId ? { incarnationId: team.incarnationId } : {}),
      ...(member.sessionId ? { sessionId: member.sessionId } : {}),
      providerId: selection.providerId,
      modelId: selection.modelId,
      ...(selection.effortLevel ? { effortLevel: selection.effortLevel } : {}),
    })
    if (owner.aborted) return
    const current = currentMemberExecution(get(), sessionId)
    if (current?.key !== key || current.changed) return
    // The picker shows the member's own entry; patch it now rather than leave
    // the old model on screen until the next workbench read lands.
    const providerId = updated?.providerId !== undefined ? updated.providerId : selection.providerId
    const runtime = {
      model: updated?.model ?? selection.modelId,
      providerId,
      providerName: updated?.providerName ?? (providerId === member.providerId ? member.providerName : undefined),
      effortLevel: selection.effortLevel,
    }
    set((state) => ({
      activeTeam: state.activeTeam
        ? withMemberRuntime(state.activeTeam, key, runtime)
        : state.activeTeam,
      memberTeamBySession: Object.fromEntries(
        Object.entries(state.memberTeamBySession).map(([memberSessionId, memberTeam]) => [
          memberSessionId,
          memberTeam ? withMemberRuntime(memberTeam, key, runtime) : memberTeam,
        ]),
      ),
      workbenchesBySession: Object.fromEntries(
        Object.entries(state.workbenchesBySession).map(([leadSessionId, timeline]) => {
          const latest = timeline?.snapshots.at(-1)
          if (!timeline || !latest) return [leadSessionId, timeline]
          const patched = withMemberRuntime(latest.team, key, runtime)
          if (patched === latest.team) return [leadSessionId, timeline]
          return [leadSessionId, {
            ...timeline,
            snapshots: [...timeline.snapshots.slice(0, -1), { ...latest, team: patched }],
          }]
        }),
      ),
    }))
    void get().fetchWorkbench(team.name)
  },

  startMemberPolling: (sessionId, force = false) => {
    // A late delivery can still refresh its own transcript once, but only the
    // visible member may replace the shared timer, even on a forced restart.
    if (!isMemberSessionWatched(sessionId)) return
    const team = get().getTeamByMemberSessionId(sessionId)
    if (!team || teamIsDeleted(team) || memberExecutionChanged(get(), sessionId)) return
    const snapshot = latestWorkbenchSnapshotForTeam(get().workbenchesBySession, team) ??
      get().memberSnapshotBySession[sessionId]
    if (workbenchStopped(snapshot)) return

    if (!force && polledMemberSessionId === sessionId && memberPollTimer) {
      return
    }

    get().stopMemberPolling()
    polledMemberSessionId = sessionId
    memberPollTimer = setInterval(() => {
      // The shared agent run desktop is ephemeral. Stop as soon as navigation
      // returns to the workbench so a hidden member cannot keep polling.
      if (!isMemberSessionWatched(sessionId) || memberExecutionChanged(get(), sessionId)) {
        get().stopMemberPolling()
        return
      }
      void get().refreshMemberSession(sessionId)
    }, MEMBER_POLL_INTERVAL_MS)
  },

  stopMemberPolling: () => {
    if (memberPollTimer) {
      clearInterval(memberPollTimer)
      memberPollTimer = null
    }
    polledMemberSessionId = null
  },

  clearTeam: () => {
    resetWorkbenchReads()
    get().stopMemberPolling()
    clearMemberSessionState(new Set([
      ...Object.keys(get().memberTeamBySession),
      ...memberTranscriptCursors.keys(),
      ...memberTranscriptEntries.keys(),
    ]))
    memberTranscriptCursors.clear()
    memberTranscriptEntries.clear()
    memberTranscriptNotifications.clear()
    memberRefreshGenerations.clear()
    memberRefreshRequests.clear()
    initialMemberSessionLoads.clear()
    awaitingMemberReplies.clear()
    set({
      activeTeam: null,
      memberColors: new Map(),
      workbenchesBySession: {},
      workbenchHistoryIndexBySession: {},
      teamNameBySession: {},
      activeTeamStartedAtBySession: {},
      memberTeamBySession: {},
      memberSnapshotBySession: {},
      memberOwnerAgentIdsBySession: {},
      memberTaskAnchorsBySession: {},
    })
  },

  handleTeamCreated: (teamName, leadSessionId, identity) => {
    const stateBeforeCreate = get()
    const previous = stateBeforeCreate.workbenchesBySession[leadSessionId]?.snapshots.at(-1)
    const keepTimeline = previous && !previous.deletedAt &&
      teamMatchesLifecycle(previous.team, teamName, leadSessionId, identity)
    const previousName = stateBeforeCreate.teamNameBySession[leadSessionId]
    if (previousName && previousName !== teamName) invalidateNamedReads(previousName)
    const obsoleteTeams = [
      stateBeforeCreate.activeTeam,
      ...Object.values(stateBeforeCreate.memberTeamBySession),
      ...Object.values(stateBeforeCreate.workbenchesBySession)
        .map((timeline) => timeline?.snapshots.at(-1)?.team),
    ].filter((team): team is TeamDetail => Boolean(
      team &&
      team.leadSessionId === leadSessionId &&
      (team.name === teamName || team.name === previousName) &&
      !teamMatchesLifecycle(team, teamName, leadSessionId, identity),
    ))
    const memberChange = retireMemberSessions(stateBeforeCreate, obsoleteTeams)
    deletedTeamNames.delete(teamName)
    if (identity?.incarnationId) {
      deletedTeamIncarnations.delete(identity.incarnationId)
    }
    const deletedLifecycle = deletedTeamLifecycles.get(teamName)
    if (
      !deletedLifecycle?.incarnationId ||
      !identity?.incarnationId ||
      deletedLifecycle.incarnationId === identity.incarnationId
    ) {
      deletedTeamLifecycles.delete(teamName)
    }
    invalidateNamedReads(teamName)
    teamDiscoveries.delete(leadSessionId)
    teamDiscoveryCompletedAt.delete(leadSessionId)
    absentWorkbenchCheckedAt.delete(leadSessionId)
    set((s) => ({
      teams: [
        ...s.teams.filter((team) => team.name !== teamName),
        {
          name: teamName,
          memberCount: 0,
          ...(identity?.incarnationId ? { incarnationId: identity.incarnationId } : {}),
          ...(identity?.createdAt !== undefined
            ? { createdAt: String(identity.createdAt) }
            : {}),
        },
      ],
      activeTeam: s.activeTeam && obsoleteTeams.includes(s.activeTeam)
        ? null
        : s.activeTeam,
      ...memberChange,
      workbenchesBySession: keepTimeline ? s.workbenchesBySession : Object.fromEntries(
        Object.entries(s.workbenchesBySession).filter(([id]) => id !== leadSessionId),
      ),
      workbenchHistoryIndexBySession: keepTimeline ? s.workbenchHistoryIndexBySession
        : { ...s.workbenchHistoryIndexBySession, [leadSessionId]: null },
      // This lifecycle event arrives before the first workbench request can
      // complete. Record ownership synchronously so TaskCreate/TaskUpdate
      // messages emitted in that window cannot be projected into the lead's
      // run-local Activity panel.
      teamNameBySession: {
        ...s.teamNameBySession,
        [leadSessionId]: teamName,
      },
      activeTeamStartedAtBySession: {
        ...s.activeTeamStartedAtBySession,
        [leadSessionId]: identity?.createdAt ?? Date.now(),
      },
    }))
    const refresh = () => {
      const current = get().workbenchesBySession[leadSessionId]?.snapshots.at(-1)
      if (current && !teamMatchesLifecycle(current.team, teamName, leadSessionId, identity)) return
      refreshTeamFromEvent(get(), teamName, identity, leadSessionId)
    }
    teamCreations.set(teamName, {
      leadSessionId, identity,
      timers: [1500, 4000, 8000].map(delay => setTimeout(refresh, delay)),
    })
    refresh()
  },

  handleTeamUpdate: (teamName, members, identity, leadSessionId) => {
    if (members.length === 0) return
    if (identity?.incarnationId && deletedTeamIncarnations.has(identity.incarnationId)) return
    const state = get()
    const phone = getPhoneWorkspace()
    const lead = phone ? leadSessionId ?? liveWorkbenchSession(state, teamName, identity) : undefined
    if (phone && !lead) return
    const matches = (team: TeamDetail) => (!lead || team.leadSessionId === lead) &&
      teamMatchesLifecycle(team, teamName, team.leadSessionId, identity)
    const knownTeams = [
      state.activeTeam,
      ...Object.values(state.memberTeamBySession),
      ...Object.values(state.workbenchesBySession)
        .map((timeline) => timeline?.snapshots.at(-1)?.team),
    ].filter((team): team is TeamDetail => Boolean(
      team && matches(team),
    ))
    if (knownTeams.length && knownTeams.every(team => teamIsDeleted(team) ||
        workbenchStopped(latestWorkbenchSnapshotForTeam(state.workbenchesBySession, team)))) return
    if (knownTeams.length === 0) {
      refreshTeamFromEvent(state, teamName, identity, lead)
      return
    }

    const hasUnknownMembers = knownTeams.some((team) => {
      const knownAgentIds = new Set(team.members.map((member) => member.agentId))
      return members.some((member) => !knownAgentIds.has(member.agentId))
    })
    if (hasUnknownMembers) {
      refreshTeamFromEvent(state, teamName, identity, lead)
    }

    set((current) => {
      const activeTeam = current.activeTeam && matches(current.activeTeam)
        ? mergeTeamMemberStatuses(current.activeTeam, members)
        : current.activeTeam
      const memberTeamBySession = Object.fromEntries(
        Object.entries(current.memberTeamBySession).map(([sessionId, memberTeam]) => [
          sessionId,
          memberTeam && !memberExecutionChanged(current, sessionId) && matches(memberTeam)
            ? mergeTeamMemberStatuses(memberTeam, members)
            : memberTeam,
        ]),
      )
      const workbenchesBySession = Object.fromEntries(
        Object.entries(current.workbenchesBySession).map(([sessionId, timeline]) => {
          const latestTeam = timeline?.snapshots.at(-1)?.team
          if (
            !timeline ||
            timeline.snapshots.at(-1)?.deletedAt ||
            !latestTeam ||
            !matches(latestTeam)
          ) {
            return [sessionId, timeline]
          }
          const snapshots = [...timeline.snapshots]
          const latest = snapshots[snapshots.length - 1]!
          snapshots[snapshots.length - 1] = {
            ...latest,
            team: mergeTeamMemberStatuses(latest.team, members),
          }
          return [sessionId, { ...timeline, snapshots }]
        }),
      )
      return {
        activeTeam,
        ...(activeTeam?.name === teamName
          ? { memberColors: memberColorsForTeam(activeTeam) }
          : {}),
        memberTeamBySession,
        workbenchesBySession,
      }
    })

    const updatedTeam = [
      get().activeTeam,
      ...Object.values(get().memberTeamBySession),
    ].find((team): team is TeamDetail => Boolean(
      team && matches(team),
    ))
    if (updatedTeam) {
      syncTeamMemberSessions(
        updatedTeam,
        latestWorkbenchSnapshotForTeam(get().workbenchesBySession, updatedTeam),
      )
    }

    const currentTabId = useTabStore.getState().activeTabId
    const currentMemberTeam = currentTabId
      ? get().getTeamByMemberSessionId(currentTabId)
      : null
    if (
      currentTabId &&
      currentMemberTeam &&
      !memberExecutionChanged(get(), currentTabId) &&
      matches(currentMemberTeam)
    ) {
      void get().refreshMemberSession(currentTabId)
      get().startMemberPolling(currentTabId)
    }
  },

  handleTeamWorkbenchUpdated: (teamName, identity, leadSessionId) => {
    if (getPhoneWorkspace()) {
      void refreshPhoneWorkbench(get(), teamName, identity, leadSessionId)
      return
    }
    const knownTeam = [
      get().activeTeam,
      ...Object.values(get().memberTeamBySession),
      ...Object.values(get().workbenchesBySession)
        .map((timeline) => timeline?.snapshots.at(-1)?.team),
    ].find((team): team is TeamDetail => Boolean(
      team && teamMatchesLifecycle(team, teamName, team.leadSessionId, identity),
    ))
    if (identity?.incarnationId && !knownTeam &&
        pendingTeamCreation(get(), teamName)?.identity?.incarnationId !== identity.incarnationId) return
    if (knownTeam && teamIsDeleted(knownTeam)) return
    refreshTeamFromEvent(get(), teamName, identity)
  },

  handleTeamDeleted: (teamName, leadSessionId, identity) => {
    const deletedAtTimestamp = Date.now()
    const preciseIdentity = Boolean(identity?.incarnationId || identity?.createdAt !== undefined)
    if (identity?.incarnationId) {
      deletedTeamIncarnations.add(identity.incarnationId)
    } else if (!preciseIdentity) {
      deletedTeamNames.add(teamName)
    }
    const currentState = get()
    const knownTeams = [
      currentState.activeTeam,
      ...Object.values(currentState.memberTeamBySession),
      ...Object.values(currentState.workbenchesBySession)
        .map((timeline) => timeline?.snapshots.at(-1)?.team),
    ].filter((team): team is TeamDetail => team?.name === teamName)
    const matchingTeams = knownTeams.filter((team) => (
      teamMatchesLifecycle(team, teamName, leadSessionId, identity)
    ))
    const summaryConflict = currentState.teams.some((team) => (
      team.name === teamName &&
      identity?.incarnationId &&
      team.incarnationId &&
      team.incarnationId !== identity.incarnationId
    ))
    const hasConflictingNewIncarnation = summaryConflict || knownTeams.some((team) => (
      !teamMatchesLifecycle(team, teamName, leadSessionId, identity)
    ))
    const staleAgainstNewIncarnation = preciseIdentity &&
      matchingTeams.length === 0 &&
      hasConflictingNewIncarnation
    if (staleAgainstNewIncarnation) return

    deletedTeamLifecycles.set(teamName, {
      ...(leadSessionId ? { leadSessionId } : {}),
      ...(identity?.incarnationId ? { incarnationId: identity.incarnationId } : {}),
      ...(identity?.createdAt !== undefined ? { createdAt: identity.createdAt } : {}),
      deletedAt: deletedAtTimestamp,
    })
    if (!hasConflictingNewIncarnation) {
      invalidateNamedReads(teamName)
      workbenchRefreshes.delete(teamName)
    }
    if (leadSessionId && !hasConflictingNewIncarnation) {
      teamDiscoveries.delete(leadSessionId)
      teamDiscoveryCompletedAt.delete(leadSessionId)
      absentWorkbenchCheckedAt.delete(leadSessionId)
    }
    const affectedMemberSessionIds = new Set(matchingTeams.flatMap((team) => (
      team.members.map((member) => memberSessionIdForTeam(team, member))
    )))
    if (
      polledMemberSessionId &&
      matchingTeams.includes(get().getTeamByMemberSessionId(polledMemberSessionId)!)
    ) {
      affectedMemberSessionIds.add(polledMemberSessionId)
    }
    if (polledMemberSessionId && affectedMemberSessionIds.has(polledMemberSessionId)) {
      get().stopMemberPolling()
    }
    for (const [sessionId, cursor] of memberTranscriptCursors) {
      if (
        cursor.teamName !== teamName ||
        (
          identity?.incarnationId &&
          cursor.incarnationId !== identity.incarnationId
        )
      ) continue
      affectedMemberSessionIds.add(sessionId)
    }
    clearMemberSessionState(affectedMemberSessionIds)
    set((state) => {
      const deletedAt = new Date(deletedAtTimestamp).toISOString()
      const workbenchesBySession = { ...state.workbenchesBySession }
      const workbenchHistoryIndexBySession = { ...state.workbenchHistoryIndexBySession }
      for (const [sessionId, timeline] of Object.entries(workbenchesBySession)) {
        if (!timeline || timeline.teamName !== teamName) continue
        const latest = timeline.snapshots.at(-1)
        if (
          !latest ||
          latest.deletedAt ||
          !teamMatchesLifecycle(latest.team, teamName, leadSessionId, identity)
        ) continue
        const tombstone: TeamWorkbenchSnapshot = {
          ...latest,
          version: `${latest.version}:deleted`,
          generatedAt: deletedAt,
          deletedAt,
          team: {
            ...latest.team,
            members: latest.team.members.map((member) => ({
              ...member,
              status: 'completed' as const,
              activity: 'exited' as const,
              autoRetry: undefined,
            })),
          },
        }
        const next = appendWorkbenchSnapshot(timeline, tombstone)
        next.source = timeline.source
        workbenchHistoryIndexBySession[sessionId] = alignHistory(timeline, next, workbenchHistoryIndexBySession[sessionId])
        workbenchesBySession[sessionId] = next
      }

      const teamScopeSessionIds = Object.entries(state.teamNameBySession)
        .filter(([sessionId, activeTeamName]) => {
          if (activeTeamName !== teamName) return false
          const scopedTeam = state.workbenchesBySession[sessionId]?.snapshots.at(-1)?.team
          return !scopedTeam || teamMatchesLifecycle(
            scopedTeam,
            teamName,
            leadSessionId,
            identity,
          )
        })
        .map(([sessionId]) => sessionId)
      if (leadSessionId) {
        const leadTeam = state.workbenchesBySession[leadSessionId]?.snapshots.at(-1)?.team
        if (
          !leadTeam ||
          teamMatchesLifecycle(leadTeam, teamName, leadSessionId, identity)
        ) {
          teamScopeSessionIds.push(leadSessionId)
        }
      }
      let teamNameBySession = state.teamNameBySession
      let activeTeamStartedAtBySession = state.activeTeamStartedAtBySession
      for (const sessionId of new Set(teamScopeSessionIds)) {
        const nextScope = updateActiveTeamScope(
          teamNameBySession,
          activeTeamStartedAtBySession,
          sessionId,
        )
        teamNameBySession = nextScope.teamNameBySession
        activeTeamStartedAtBySession = nextScope.activeTeamStartedAtBySession
      }

      return {
        teams: state.teams.filter((team) => {
          if (team.name !== teamName) return true
          if (identity?.incarnationId && team.incarnationId) {
            return team.incarnationId !== identity.incarnationId
          }
          if (identity?.createdAt !== undefined && team.createdAt) {
            return teamTimestamp(team.createdAt, Number.NaN) !== identity.createdAt
          }
          return false
        }),
        activeTeam: state.activeTeam && teamMatchesLifecycle(
          state.activeTeam,
          teamName,
          leadSessionId,
          identity,
        )
          ? {
              ...state.activeTeam,
              members: state.activeTeam.members.map((member) => ({
                ...member,
                status: 'completed' as const,
              })),
            }
          : state.activeTeam,
        memberTeamBySession: Object.fromEntries(
          Object.entries(state.memberTeamBySession).map(([sessionId, memberTeam]) => [
            sessionId,
            memberTeam && teamMatchesLifecycle(
              memberTeam,
              teamName,
              leadSessionId,
              identity,
            )
              ? {
                  ...memberTeam,
                  members: memberTeam.members.map((member) => ({
                    ...member,
                    status: 'completed' as const,
                  })),
                }
              : memberTeam,
          ]),
        ),
        teamNameBySession,
        activeTeamStartedAtBySession,
        workbenchesBySession,
        workbenchHistoryIndexBySession,
      }
    })
    const completedTeam = get().activeTeam
    if (completedTeam?.name === teamName) {
      syncTeamMemberSessions(
        completedTeam,
        latestWorkbenchSnapshotForTeam(get().workbenchesBySession, completedTeam),
      )
    }
  },
}))
