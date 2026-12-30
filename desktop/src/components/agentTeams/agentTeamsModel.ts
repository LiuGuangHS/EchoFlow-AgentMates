import { AGENT_LIFECYCLE_TYPES } from '../../types/team'
import type {
  TeamMember,
  TeamWorkbenchMessage,
  TeamWorkbenchSnapshot,
  TeamWorkbenchTask,
} from '../../types/team'

export type WorkbenchTaskState = 'blocked' | 'open' | 'running' | 'completed'
/**
 * `ended` is a team that is gone before all of its tasks were completed.
 * `interrupted` comes from the team's plan, not its tasks: its launch was cut
 * off, nothing resumes it, and it waits for the user to end it.
 */
export type WorkbenchPhase = 'forming' | 'running' | 'finishing' | 'completed' | 'ended' | 'interrupted'
export type MemberAvatarKey =
  | 'team-lead'
  | 'server-engineer'
  | 'ui-designer'
  | 'qa-engineer'
  | 'security-reviewer'
  | 'data-analyst'
  | 'release-engineer'
  | 'docs-coordinator'

export type WorkbenchTaskInfo = {
  task: TeamWorkbenchTask
  state: WorkbenchTaskState
  /** Only outstanding prerequisites while blocked, otherwise all surviving links. */
  dependencyIds: string[]
}

export type PositionedWorkbenchTask = WorkbenchTaskInfo & {
  /**
   * How many dependencies deep the task sits, counted along its longest path.
   * This is the number that describes where a task falls in the plan; the task
   * id only records the order the lead happened to write the tasks down. Each
   * depth owns one left-to-right lane regardless of that authored order.
   */
  depth: number
  /** Stable vertical slot inside the dependency lane. */
  row: number
  x: number
  y: number
}

export type WorkbenchLane = {
  depth: number
  x: number
  y: number
  width: number
  height: number
  count: number
}

export type WorkbenchLayout = {
  tasks: PositionedWorkbenchTask[]
  byId: Map<string, PositionedWorkbenchTask>
  lanes: WorkbenchLane[]
  width: number
  height: number
  legendY: number
  columns: number
}

const LANE_WIDTH = 216
const LANE_GAP = 20
const TASK_WIDTH = 200
const TASK_HEIGHT = 92
const HORIZONTAL_PADDING = 32
const LANE_TOP = 410
const TASK_TOP = 442
const ROW_GAP = 14
const LEGEND_GAP = 12
const CANVAS_BOTTOM_PADDING = 46

const TASK_ID_COLLATOR = new Intl.Collator('en', {
  numeric: true,
  sensitivity: 'base',
})

function compareTaskIds(left: string, right: string): number {
  const naturalOrder = TASK_ID_COLLATOR.compare(left, right)
  if (naturalOrder !== 0) return naturalOrder
  return left < right ? -1 : left > right ? 1 : 0
}

const WORKER_AVATARS: Array<{
  key: Exclude<MemberAvatarKey, 'team-lead'>
  matches: RegExp
}> = [
  { key: 'release-engineer', matches: /release|\bbuild\b|package|deploy|\bops\b|\bci\b|ship/ },
  { key: 'security-reviewer', matches: /security|secure|audit|risk|threat|review/ },
  { key: 'qa-engineer', matches: /\bqa\b|test|quality|verify|verification/ },
  { key: 'ui-designer', matches: /\bui\b|\bux\b|frontend|desktop|design|theme|accessib/ },
  { key: 'server-engineer', matches: /server|backend|\bapi\b|runtime|watcher|service|contract/ },
  { key: 'data-analyst', matches: /data|research|analyst|replay|state|investigat|explor/ },
  { key: 'docs-coordinator', matches: /docs?|product|spec|writer|coordinat/ },
]

function stableHash(value: string): number {
  let hash = 0
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0
  }
  return Math.abs(hash)
}

/**
 * Keeps a teammate's visual identity stable across snapshots while still
 * assigning the purpose-built occupational art when its role is known.
 */
export function getMemberAvatarKey(member: TeamMember, isLead = false): MemberAvatarKey {
  if (isLead) return 'team-lead'
  const identity = [member.name, member.role, member.agentId, member.currentTask]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  const matched = WORKER_AVATARS.find(({ matches }) => matches.test(identity))
  if (matched) return matched.key
  return WORKER_AVATARS[stableHash(member.agentId) % WORKER_AVATARS.length]!.key
}

/**
 * Short family label for a model id or alias, used by compact UI chips.
 * 'claude-opus-4-8' -> 'opus', 'eu.anthropic.claude-sonnet-5' -> 'sonnet',
 * 'sonnet' -> 'sonnet'. Unrecognized values are returned trimmed and unchanged
 * rather than being forced into a family.
 *
 * A trailing context-window tag (`[1m]`) is a routing detail, not part of the
 * name a reader recognises, so it is dropped before matching.
 */
export function shortModelLabel(model: string): string {
  const untagged = model.trim().replace(/\[[^\]]*\]$/, '').trim()
  // A value that was nothing but a tag keeps its original form rather than
  // collapsing to an empty label.
  const trimmed = untagged || model.trim()
  if (!trimmed) return trimmed
  const lowered = trimmed.toLowerCase()
  if (lowered.includes('opus')) return 'opus'
  if (lowered.includes('sonnet')) return 'sonnet'
  if (lowered.includes('haiku')) return 'haiku'
  if (lowered.includes('fable')) return 'fable'
  return trimmed
}

export type MemberModelDisplay = {
  /** Short chip label, e.g. 'opus'. */
  label: string
  /** Full model id or alias, used for the hover tooltip. */
  full: string
  /** True when the member runs on the lead's model rather than one of its own. */
  inherited: boolean
}

/**
 * Model display for one member. Returns undefined when nothing is known, so
 * callers render no chip instead of an empty or 'undefined' label.
 *
 * `leadModel` is the lead member's model. Callers pass undefined for the lead
 * itself; a lead without an explicit model therefore renders no chip.
 */
export function resolveMemberModel(
  member: TeamMember,
  leadModel?: string,
): MemberModelDisplay | undefined {
  const memberModelRaw = member.model
  const memberModel = typeof memberModelRaw === 'string' ? memberModelRaw.trim() : ''
  if (memberModel && memberModel.toLowerCase() !== 'inherit') {
    return {
      label: shortModelLabel(memberModel),
      full: memberModel,
      inherited: false,
    }
  }
  const resolvedLead = typeof leadModel === 'string' ? leadModel.trim() : ''
  if (resolvedLead) {
    return {
      label: shortModelLabel(resolvedLead),
      full: resolvedLead,
      inherited: true,
    }
  }
  return undefined
}

export function memberName(member: TeamMember): string {
  return member.name || member.role || member.agentId.split('@')[0] || member.agentId
}

function identityAliases(value: string): string[] {
  const normalized = value.trim().toLowerCase()
  const short = normalized.split('@')[0] ?? normalized
  return normalized === short ? [normalized] : [normalized, short]
}

/** Older rosters may identify the lead only by name or formation order. */
export function getWorkbenchRoster(team: TeamWorkbenchSnapshot['team']) {
  const uniqueMembers = Array.from(new Map(team.members.map(member => [member.agentId, member])).values())
  const leadMember = uniqueMembers.find(member => member.agentId === team.leadAgentId)
    ?? uniqueMembers.find(member => member.name && identityAliases(member.name).includes('team-lead'))
    ?? uniqueMembers[0]
  return { uniqueMembers, leadMember, workers: uniqueMembers.filter(member => member !== leadMember) }
}

function sameTeamMember(left: TeamMember, right: TeamMember): boolean {
  const leftAliases = [
    ...identityAliases(left.agentId),
    ...(left.name ? identityAliases(left.name) : []),
  ]
  const rightAliases = [
    ...identityAliases(right.agentId),
    ...(right.name ? identityAliases(right.name) : []),
  ]
  return leftAliases.some(alias => rightAliases.includes(alias))
}

export function sameWorkbenchRun(left: TeamWorkbenchSnapshot['team'], right: TeamWorkbenchSnapshot['team']): boolean {
  return left.name === right.name &&
    left.leadSessionId === right.leadSessionId &&
    left.incarnationId === right.incarnationId &&
    (Boolean(left.incarnationId) || left.createdAt === right.createdAt)
}

/** Find the last occupant of this roster slot, including a different execution. */
export function lastMemberRosterIndex(
  snapshots: readonly TeamWorkbenchSnapshot[],
  fromIndex: number,
  member: TeamMember,
): number {
  const selected = snapshots[fromIndex]
  if (!selected) return -1
  for (let index = fromIndex; index >= 0; index--) {
    const { team } = snapshots[index]!
    if (!sameWorkbenchRun(team, selected.team)) break
    if (team.members.some(candidate => sameTeamMember(candidate, member))) return index
  }
  return -1
}

/**
 * Team config is a mutable live roster, while the workbench is a run history.
 * Rebuild the roster by replaying snapshots so a teammate removed during
 * shutdown still owns its completed task and can reopen its transcript.
 */
export function snapshotWithHistoricalMembers(
  snapshots: TeamWorkbenchSnapshot[],
  selectedIndex: number,
): TeamWorkbenchSnapshot | undefined {
  const selected = snapshots[selectedIndex]
  if (!selected) return undefined

  let first = selectedIndex
  while (first > 0 && sameWorkbenchRun(snapshots[first - 1]!.team, selected.team)) first -= 1
  let members: TeamMember[] = []
  for (const snapshot of snapshots.slice(first, selectedIndex + 1)) {
    const remaining = [...snapshot.team.members]
    members = members.map((historicalMember) => {
      const currentIndex = remaining.findIndex(member => sameTeamMember(historicalMember, member))
      if (currentIndex < 0) {
        return {
          ...historicalMember,
          status: historicalMember.status === 'error' ? 'error' : 'completed',
          // Keep the failure for replay, but a removed member is no longer restarting.
          activity: historicalMember.activity === 'restarting' ? 'exited' : historicalMember.activity,
        }
      }
      const currentMember = remaining.splice(currentIndex, 1)[0]!
      // Name aliases locate a roster slot, but a replacement execution has
      // its own model, provider and effort, even when some are still unknown.
      if (currentMember.agentId !== historicalMember.agentId ||
          currentMember.sessionId !== historicalMember.sessionId) return currentMember
      const hasModel = typeof currentMember.model === 'string' && currentMember.model.trim() !== ''
      const providerChanged = currentMember.providerId !== undefined &&
        currentMember.providerId !== historicalMember.providerId
      return {
        ...historicalMember,
        ...currentMember,
        // A frame without a turn marker falls back to its own roster status.
        activity: currentMember.activity,
        // A frame records its failure state by omission once it clears, so an
        // earlier frame's failure must not outlive the recovery.
        lastError: currentMember.lastError,
        autoRetry: currentMember.autoRetry,
        model: hasModel ? currentMember.model : historicalMember.model,
        providerId: currentMember.providerId === undefined ? historicalMember.providerId : currentMember.providerId,
        providerName: currentMember.providerName ?? (providerChanged ? undefined : historicalMember.providerName),
        // A full model/provider selection omits effort when reset to automatic.
        effortLevel: providerChanged || (hasModel && currentMember.providerId !== undefined)
          ? currentMember.effortLevel
          : currentMember.effortLevel ?? historicalMember.effortLevel,
      }
    })
    members.push(...remaining)
  }

  return {
    ...selected,
    team: {
      ...selected.team,
      members,
    },
  }
}

/**
 * Resolves the same persisted teammate identity for the DAG, communication
 * feed, and member transcript. A sender can be serialized as either its bare
 * name or full `name@team` id, but it must keep one visual character.
 */
export function resolveTeamMemberIdentity(
  team: TeamWorkbenchSnapshot['team'],
  value: string,
): { member: TeamMember; isLead: boolean } {
  const aliases = identityAliases(value)
  const member = team.members.find((candidate) => {
    const candidateAliases = [
      ...identityAliases(candidate.agentId),
      ...(candidate.name ? identityAliases(candidate.name) : []),
    ]
    return aliases.some((alias) => candidateAliases.includes(alias))
  }) ?? {
    agentId: value,
    name: value,
    role: value,
    status: 'idle' as const,
  }
  const leadAliases = team.leadAgentId ? identityAliases(team.leadAgentId) : []
  const memberAliases = [
    ...identityAliases(member.agentId),
    ...(member.name ? identityAliases(member.name) : []),
  ]
  const isLead = aliases.includes('team-lead')
    || leadAliases.some((alias) => aliases.includes(alias) || memberAliases.includes(alias))

  return { member, isLead }
}

export type MemberWorkState = 'working' | 'idle' | 'retrying' | 'restarting' | 'stopped' | 'exited' | 'error'

/**
 * What the member itself is doing, which is never what its tasks say. A task
 * stays `in_progress` from the moment a teammate claims it until the teammate
 * remembers to close it -- across turn boundaries, and for umbrella tasks
 * across the whole run -- so reading activity off the task list reported every
 * member as permanently working.
 *
 * The lead has no runner writing turn markers for it, so its caller supplies
 * whether its session is streaming.
 *
 * Only `exited` is final. A stopped, retrying or failed member is still on the
 * team, and a message is what brings it back.
 */
export function getMemberWorkState(
  member: TeamMember,
  options: { isLead?: boolean; leadIsStreaming?: boolean } = {},
): MemberWorkState {
  if (member.status === 'completed' || member.activity === 'exited') return 'exited'
  if (options.isLead) {
    if (member.status === 'error') return 'error'
    return options.leadIsStreaming ? 'working' : 'idle'
  }
  // A live turn outranks the failure record: the runtime keeps the reason the
  // previous turn failed until the turn a message started succeeds.
  if (member.activity === 'active') return 'working'
  // The runtime is bringing the process back; it is not working yet and needs
  // nothing from the user, so it is neither stalled nor shown as working.
  if (member.activity === 'restarting') return 'restarting'
  // With its process gone, a scheduled retry will never fire and the failure
  // only explains why it stopped; a message is what restarts it.
  if (member.activity === 'stopped') return 'stopped'
  if (member.autoRetry) return 'retrying'
  if (member.status === 'error') return 'error'
  if (member.activity === 'idle') return 'idle'
  // `unknown` means the backend records no turn markers and left no transcript
  // to date, so fall back to the coarser roster status.
  return member.status === 'running' ? 'working' : 'idle'
}

/**
 * Whether the member's last turn failed because its conversation outgrew the
 * model's context. A message alone resends the same oversized prompt; `/compact`
 * in its own conversation is what lets it continue.
 */
export function memberHitContextLimit(member: Pick<TeamMember, 'lastError'>): boolean {
  return /prompt is too long/i.test(member.lastError ?? '')
}

export type StalledTaskOwnerState = Extract<MemberWorkState, 'stopped' | 'error' | 'retrying'>

export function isStalledState(state: MemberWorkState | undefined): state is StalledTaskOwnerState {
  return state === 'stopped' || state === 'error' || state === 'retrying'
}

/**
 * A task stays in progress while its owner recovers. Show the pause from the
 * selected frame without changing task counts or dependency state.
 */
export function taskOwnerDisplayState(
  task: TeamWorkbenchTask,
  snapshot: TeamWorkbenchSnapshot,
): StalledTaskOwnerState | 'restarting' | undefined {
  if (task.status !== 'in_progress' || snapshot.deletedAt) return undefined
  const owner = inferTaskOwner(task, snapshot)
  if (!owner) return undefined
  const { member, isLead } = resolveTeamMemberIdentity(snapshot.team, owner.identity)
  if (isLead || !snapshot.team.members.includes(member)) return undefined
  const state = getMemberWorkState(member)
  return state === 'restarting' || isStalledState(state) ? state : undefined
}

/** The runtime is already bringing a restarting owner back. */
export function stalledTaskOwnerState(
  task: TeamWorkbenchTask,
  snapshot: TeamWorkbenchSnapshot,
): StalledTaskOwnerState | undefined {
  const state = taskOwnerDisplayState(task, snapshot)
  return isStalledState(state) ? state : undefined
}

export type TaskOwnerAttribution = {
  identity: string
  /** True when the name was recovered from the mailbox rather than recorded. */
  inferred: boolean
}

/**
 * Who did a task. `task.owner` is authoritative, but runs archived before
 * batch-closed tasks recorded an owner left some finished work attributed to
 * nobody. The assignment envelope that reached a teammate's inbox names the
 * same person, so it recovers the answer for that history. The result is marked
 * inferred so the UI can present it as a reconstruction rather than as fact.
 */
export function inferTaskOwner(
  task: TeamWorkbenchTask,
  snapshot: TeamWorkbenchSnapshot,
): TaskOwnerAttribution | undefined {
  const owner = task.owner?.trim()
  if (owner) return { identity: owner, inferred: false }
  // TaskUpdate persists an explicit empty owner when an assignment is cleared.
  // Old mailbox envelopes must not undo that decision; only a missing field
  // permits reconstructing ownership from legacy task records.
  if (task.owner !== undefined) return undefined

  // Messages are stored in send order. A task can be reassigned before it is
  // completed, so the last matching envelope is the only one that describes
  // its final owner in this frame.
  for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
    const assignment = snapshot.messages[index]!
    if (
      assignment.protocolType !== 'task_assignment' ||
      assignment.taskId !== task.id
    ) continue
    const recipient = assignment.recipients[0]?.trim()
    if (recipient) return { identity: recipient, inferred: true }
  }
  return undefined
}

export function getWorkbenchTaskInfo(
  task: TeamWorkbenchTask,
  tasksById: Map<string, TeamWorkbenchTask>,
): WorkbenchTaskInfo {
  // Deleted dependencies no longer prevent the runtime from claiming a task.
  const dependencyIds = task.blockedBy.filter(id => tasksById.has(id))
  if (task.status === 'completed') return { task, state: 'completed', dependencyIds }
  if (task.status === 'in_progress') return { task, state: 'running', dependencyIds }
  const blockers = dependencyIds.filter(id => tasksById.get(id)!.status !== 'completed')
  return blockers.length > 0
    ? { task, state: 'blocked', dependencyIds: blockers }
    : { task, state: 'open', dependencyIds }
}

export function getWorkbenchTaskState(
  task: TeamWorkbenchTask,
  tasksById: Map<string, TeamWorkbenchTask>,
): WorkbenchTaskState {
  return getWorkbenchTaskInfo(task, tasksById).state
}

export function memberWaitingDependency(entries: WorkbenchTaskInfo[]): string | undefined {
  // Match the numeric order of the member's upcoming tasks, even in unsorted frames.
  const first = entries
    .filter(entry => entry.state === 'blocked')
    .sort((left, right) => compareTaskIds(left.task.id, right.task.id))[0]
  return first?.dependencyIds[0]
}

/** Longest dependency path with deterministic fallbacks for missing nodes/cycles. */
function taskDepths(tasks: TeamWorkbenchTask[]): Map<string, number> {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const depths = new Map<string, number>()
  const visiting = new Set<string>()

  const depthOf = (taskId: string): number => {
    const cached = depths.get(taskId)
    if (cached !== undefined) return cached
    if (visiting.has(taskId)) return 0
    const task = byId.get(taskId)
    if (!task) return 0

    visiting.add(taskId)
    const dependencies = task.blockedBy
      .filter((dependencyId) => byId.has(dependencyId))
      .sort(compareTaskIds)
    const depth = dependencies.length === 0
      ? 0
      : 1 + Math.max(...dependencies.map(depthOf))
    visiting.delete(taskId)
    depths.set(taskId, depth)
    return depth
  }

  for (const task of tasks) depthOf(task.id)
  return depths
}

export function layoutWorkbenchTasks(
  tasks: TeamWorkbenchTask[],
  requestedWidth: number,
): WorkbenchLayout {
  const sortedTasks = tasks
    .map((task, index) => ({ task, index }))
    .sort((left, right) => (
      compareTaskIds(left.task.id, right.task.id) || left.index - right.index
    ))
    .map(({ task }) => task)
  const depths = taskDepths(sortedTasks)
  const byLayer = new Map<number, TeamWorkbenchTask[]>()

  for (const task of sortedTasks) {
    const depth = depths.get(task.id) ?? 0
    const layer = byLayer.get(depth)
    if (layer) layer.push(task)
    else byLayer.set(depth, [task])
  }

  const columns = sortedTasks.length === 0
    ? 0
    : Math.max(...Array.from(depths.values())) + 1
  const naturalWidth = HORIZONTAL_PADDING * 2
    + columns * LANE_WIDTH
    + Math.max(0, columns - 1) * LANE_GAP
  const minimumWidth = Number.isFinite(requestedWidth)
    ? Math.max(0, Math.round(requestedWidth))
    : 0
  const width = Math.max(naturalWidth, minimumWidth)
  const startX = (width - naturalWidth) / 2 + HORIZONTAL_PADDING
  const maxRows = Math.max(0, ...Array.from(byLayer.values(), layer => layer.length))
  const taskStackHeight = maxRows === 0
    ? 0
    : maxRows * TASK_HEIGHT + (maxRows - 1) * ROW_GAP
  const laneHeight = (TASK_TOP - LANE_TOP) * 2 + taskStackHeight
  const lanes: WorkbenchLane[] = Array.from({ length: columns }, (_, depth) => ({
    depth,
    x: startX + depth * (LANE_WIDTH + LANE_GAP),
    y: LANE_TOP,
    width: LANE_WIDTH,
    height: laneHeight,
    count: byLayer.get(depth)?.length ?? 0,
  }))

  const tasksById = new Map(sortedTasks.map((task) => [task.id, task]))
  const positioned: PositionedWorkbenchTask[] = []
  for (const lane of lanes) {
    const layer = byLayer.get(lane.depth) ?? []
    layer.forEach((task, row) => {
      positioned.push({
        ...getWorkbenchTaskInfo(task, tasksById),
        depth: lane.depth,
        row,
        x: lane.x + (LANE_WIDTH - TASK_WIDTH) / 2,
        y: TASK_TOP + row * (TASK_HEIGHT + ROW_GAP),
      })
    })
  }

  return {
    tasks: positioned,
    byId: new Map(positioned.map((task) => [task.task.id, task])),
    lanes,
    width,
    height: LANE_TOP + laneHeight + CANVAS_BOTTOM_PADDING,
    legendY: LANE_TOP + laneHeight + LEGEND_GAP,
    columns,
  }
}

export function taskOwnedByMember(
  task: TeamWorkbenchTask,
  member: TeamMember,
  snapshot?: TeamWorkbenchSnapshot,
): boolean {
  const owner = snapshot ? inferTaskOwner(task, snapshot)?.identity : task.owner
  if (!owner?.trim()) return false
  const memberAliases = [
    ...identityAliases(member.agentId),
    ...(member.name ? identityAliases(member.name) : []),
  ]
  return identityAliases(owner).some(alias => memberAliases.includes(alias))
}

export function runningTaskForMember(
  tasks: TeamWorkbenchTask[],
  member: TeamMember,
): TeamWorkbenchTask | undefined {
  return tasks.find((task) => task.status === 'in_progress' && taskOwnedByMember(task, member))
}

/**
 * The one task a member is on right now, which is what decides where its
 * character stands on the map.
 *
 * A member routinely owns several open tasks at once: the umbrella task its
 * lead assigned stays `in_progress` for the whole run while the member works
 * through the smaller tasks it created underneath. Picking the first owned task
 * therefore parked every member on its umbrella, because the task list is
 * ordered by id and the umbrella was created first. Reading the snapshot
 * history instead follows the most recent task to enter `in_progress` under
 * this member, including transfers and reopened tasks.
 */
export function currentTaskForMember(
  snapshots: TeamWorkbenchSnapshot[],
  selectedIndex: number,
  member: TeamMember,
): TeamWorkbenchTask | undefined {
  const selected = snapshots[selectedIndex]
  if (!selected) return undefined
  let running = selected.tasks.filter((task) => (
    task.status === 'in_progress' && taskOwnedByMember(task, member, selected)
  ))
  if (running.length <= 1) return running[0]

  // Walk back only while every candidate was continuously running for this
  // member. The first gap identifies the latest start, even for a reused id.
  const { team } = selected
  for (let index = selectedIndex - 1; index >= 0; index -= 1) {
    const previous = snapshots[index]!
    if (!sameWorkbenchRun(previous.team, team)) break

    const previousById = new Map(previous.tasks.map(task => [task.id, task]))
    const started = running.filter(task => {
      const before = previousById.get(task.id)
      return before?.status !== 'in_progress' ||
        before.taskListId !== task.taskListId ||
        !taskOwnedByMember(before, member, previous)
    })
    if (started.length === 0) continue
    if (started.length === 1) return started[0]
    running = started
    break
  }

  // A cold start or simultaneous starts have no finer time ordering. Prefer
  // leaves, including in older lists that only recorded reverse edges.
  const blockers = new Set(selected.tasks.flatMap(task => task.blockedBy))
  running.sort((left, right) => compareTaskIds(left.id, right.id))
  return running.find(task => task.blocks.length === 0 && !blockers.has(task.id)) ??
    running[running.length - 1]
}

/**
 * A team removed before any member joined it (the user cancelled a plan under
 * review or a launch that failed) never ran, so it has no run to report.
 */
export function endedBeforeAnyMemberJoined(snapshot: TeamWorkbenchSnapshot): boolean {
  return Boolean(snapshot.deletedAt) &&
    snapshot.team.members.every((member) => member.agentId === snapshot.team.leadAgentId)
}

/** How a team that is gone ended: with its work done, or before that. */
export function endedPhase(snapshot: TeamWorkbenchSnapshot): WorkbenchPhase {
  return snapshot.tasks.every((task) => task.status === 'completed') ? 'completed' : 'ended'
}

export function getWorkbenchPhase(snapshot: TeamWorkbenchSnapshot): WorkbenchPhase {
  if (snapshot.deletedAt) return endedPhase(snapshot)
  if (snapshot.tasks.length === 0) return 'forming'
  if (snapshot.tasks.every((task) => task.status === 'completed')) return 'finishing'
  return 'running'
}

export function getWorkbenchProgress(snapshot: TeamWorkbenchSnapshot) {
  const total = snapshot.tasks.length
  const completed = snapshot.tasks.filter((task) => task.status === 'completed').length
  return {
    completed,
    total,
    percent: total === 0 ? 0 : Math.round((completed / total) * 100),
  }
}

/**
 * A workbench message is either something a teammate wrote or a protocol
 * signal the runtime emitted. The feed used to print the latter as raw JSON
 * (`{"type":"idle_notification",...}`), which is both unreadable and the
 * opposite of what the transcript does — `extractVisibleTeammateMessageContents`
 * has always dropped these payloads from chat. Classifying here lets the feed
 * render a sentence and de-emphasise it instead.
 */
export type WorkbenchMessageBody =
  | { kind: 'text'; text: string }
  | { kind: 'assignment'; taskId?: string; subject?: string; selfClaim: boolean }
  | { kind: 'lifecycle'; type: string; detail?: string }

/**
 * Protocol payloads the feed states in words rather than dumping verbatim.
 *
 * `task_assignment` is deliberately absent: it records a task being picked up,
 * which is the first half of everything a team does. Filing it with shutdown
 * and idle chatter hid it behind a collapsed toggle and left the feed reporting
 * "0 messages" for a team that had just handed out all of its work.
 */
const NARRATED_PROTOCOL_TYPES = new Set([
  ...AGENT_LIFECYCLE_TYPES,
  'shutdown_response',
])

const LIFECYCLE_DETAIL_FIELDS = ['reason', 'detail', 'message'] as const
const READABLE_BODY_FIELDS = ['message', 'content', 'text', 'summary', 'reason'] as const

function parseJsonObject(raw: string): Record<string, unknown> | null {
  if (!raw.startsWith('{') || !raw.endsWith('}')) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function firstNonEmptyString(
  record: Record<string, unknown>,
  fields: readonly string[],
): string | undefined {
  for (const field of fields) {
    const value = record[field]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

type WorkbenchMessageInput = Pick<TeamWorkbenchMessage, 'text' | 'protocolType'> &
  Partial<Pick<TeamWorkbenchMessage, 'from' | 'recipients'>>

function decodeWorkbenchMessage(message: WorkbenchMessageInput):
  | Exclude<WorkbenchMessageBody, { kind: 'lifecycle' }>
  | { kind: 'lifecycle'; type: string; payload: Record<string, unknown> | null; raw: string } {
  const raw = message.text?.trim() ?? ''
  const senderAliases = identityAliases(message.from ?? '')
  const selfClaim = Boolean(message.recipients?.some((recipient) => (
    identityAliases(recipient).some((alias) => senderAliases.includes(alias))
  )))
  const payload = parseJsonObject(raw)
  const payloadType = typeof payload?.type === 'string' ? payload.type : undefined
  const type = message.protocolType ?? payloadType

  if (type === 'task_assignment') {
    // A teammate that claims its own next task addresses the envelope to
    // itself, which is what separates picking work up from being handed it.
    // The server projects a structured assignment to `text = subject` while
    // retaining `protocolType`; archives can still contain the original JSON.
    const structuredSubject = payloadType === 'task_assignment' && typeof payload?.subject === 'string'
      ? payload.subject.trim()
      : ''
    const subject = structuredSubject || (
      message.protocolType === 'task_assignment' && payloadType !== 'task_assignment'
        ? raw
        : ''
    )
    return {
      kind: 'assignment',
      selfClaim,
      ...(typeof payload?.taskId === 'string' ? { taskId: payload.taskId } : {}),
      ...(subject ? { subject } : {}),
    }
  }

  if (type && NARRATED_PROTOCOL_TYPES.has(type)) {
    return { kind: 'lifecycle', type, payload, raw }
  }

  // An unrecognised JSON payload still beats raw braces: surface whichever
  // field actually carries prose, and only fall back to the literal text when
  // nothing readable is in there.
  if (payload) {
    return { kind: 'text', text: firstNonEmptyString(payload, READABLE_BODY_FIELDS) ?? raw }
  }
  return { kind: 'text', text: raw }
}

/** The inspector and canvas only need the original short protocol description. */
export function parseWorkbenchMessageBody(message: WorkbenchMessageInput): WorkbenchMessageBody {
  const body = decodeWorkbenchMessage(message)
  if (body.kind !== 'lifecycle') return body
  const { type, payload } = body
  return {
    kind: 'lifecycle',
    type,
    ...(payload ? { detail: firstNonEmptyString(payload, ['idleReason', ...LIFECYCLE_DETAIL_FIELDS]) } : {}),
  }
}

export function parseCommunicationMessage(message: TeamWorkbenchMessage) {
  const body = decodeWorkbenchMessage(message)
  if (body.kind !== 'lifecycle') return { message, body }

  // TeamService projects a shutdown reason to plain text. Archives can still
  // contain the envelope, including several independent details in one turn.
  const { type, payload, raw } = body
  const fields = payload ?? { reason: message.bodyTruncated && raw.startsWith('{') ? undefined : raw }
  const idleReason = firstNonEmptyString(fields, ['idleReason'])
  const completedTaskId = firstNonEmptyString(fields, ['completedTaskId'])
  const payloadTaskId = firstNonEmptyString(fields, ['taskId'])
  const taskId = message.taskId ?? payloadTaskId ?? completedTaskId
  const summaries = [message.summary?.trim(), firstNonEmptyString(fields, ['summary'])]
  const details = LIFECYCLE_DETAIL_FIELDS.map(field => firstNonEmptyString(fields, [field]))
  if (completedTaskId && completedTaskId !== taskId) details.push(`#${completedTaskId}`)

  // Compare the whole signal, including request IDs and future protocol fields.
  // Delivery timestamps change on each heartbeat. A clipped preview cannot
  // establish that the missing portions were identical.
  const repeatKey = message.bodyTruncated ? undefined : JSON.stringify([
    type, message.kind, message.from, message.to, [...new Set(message.recipients)].sort(),
    message.taskId, message.summary,
    Object.keys(fields).filter(key => key !== 'timestamp').sort().map(key => [key, fields[key]]),
  ])

  return {
    message: taskId === message.taskId ? message : { ...message, taskId },
    repeatKey,
    body: {
      kind: body.kind,
      type,
      conflictingTaskId: [completedTaskId, payloadTaskId].some(id => id && id !== taskId),
      idleReason,
      completedStatus: firstNonEmptyString(fields, ['completedStatus']),
      detail: [...new Set(details.filter(Boolean))].join(' · '),
      summary: [...new Set(summaries.filter(Boolean))].join('\n'),
      failureReason: firstNonEmptyString(fields, ['failureReason']),
      result: firstNonEmptyString(fields, ['result']),
    },
  }
}

/**
 * Wall-clock time the message was sent. The feed previously stamped every row
 * with `T+{snapshotIndex}`, which is identical for every message in a snapshot
 * and therefore carries no information at all.
 */
export function formatWorkbenchMessageTime(timestamp: string): string {
  const time = new Date(timestamp)
  return Number.isNaN(time.getTime())
    ? ''
    : time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

export function memberInitials(member: TeamMember): string {
  const source = member.name || member.role || member.agentId.split('@')[0] || 'AG'
  const words = source.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  return (words.length > 1
    ? words.slice(0, 2).map((word) => word[0]).join('')
    : source.slice(0, 2)
  ).toUpperCase()
}

export const WORKBENCH_TASK_WIDTH = TASK_WIDTH
export const WORKBENCH_TASK_HEIGHT = TASK_HEIGHT
