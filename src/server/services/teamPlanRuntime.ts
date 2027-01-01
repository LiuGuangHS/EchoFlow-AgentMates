import { createHash, randomUUID } from 'node:crypto'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { readFileSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod/v4'
import { isValidTeamMemberName, teamPlanRecordSchema, type TeamPlanAction, type TeamPlanRecord, type TeamPlanMember, type TeamPlanTask } from '../../shared/teamPlan.js'
import { conversationService, ProcessExitUnconfirmedError, type TeamInterrupt } from './conversationService.js'
import type { TeamPlanLeaderNotice, TeamRuntimeAction } from './teamPlanService.js'
import { heldState, memberControl, receiptKey, runtimeControl, type MemberEntry, type RuntimeControl } from './teamRuntimeControl.js'
import { teamLaunchFailedNotice, teamLaunchedNotice, teamPlanNotice, teamStoppedNotice } from '../../utils/swarm/teamLeadNotice.js'
import { ProviderService } from './providerService.js'
import { CLAUDE_OFFICIAL_PROVIDER_ID } from '../types/provider.js'
import { normalizeExplicitClaudeOfficialModelId } from './claudeOfficialRuntime.js'
import { getModelReasoningCapabilityOverride, isModelReasoningEffort, normalizeModelReasoningEffort } from '../../shared/modelReasoning.js'
import { getPresetDefaultEnv, getPresetReasoningProviderKind } from './providerRuntimeEnv.js'
import { validateTeamPlanPresetSource } from '../../utils/swarm/teamPlanPresetSource.js'
import { readTeamPlan, findTeamPlanForSession, mutateTeamPlan, setRunningMemberRuntime, TeamPlanError } from '../../utils/swarm/teamPlanStore.js'
import { cleanupTeamDirectories, getTeamDir, mutateTeamFileAsync, readTeamFile, writeTeamFileAsync, type TeamFile } from '../../utils/swarm/teamHelpers.js'
import { getTeamsDir as getTeamsDirectory } from '../../utils/envUtils.js'
import { isENOENT } from '../../utils/errors.js'
import { TEAM_LEAD_NAME } from '../../utils/swarm/constants.js'
import { createTask, deleteTask, listTasks, readTaskDependencySnapshot, updateTask, withTaskListLifecycleLock, getCanonicalTeamTaskListId, type Task, type TaskDependencySnapshot } from '../../utils/tasks.js'
import { parseMemberCommand } from '../../utils/swarm/memberCommand.js'
import { getInboxPath, readUnreadMessages, readMailboxHistory, markMessagesAsReadByPredicate, writeToMailbox, createIdleNotification, formatTeammateMessages, isShutdownRequest, type TeammateMessage } from '../../utils/teammateMailbox.js'
import { formatTeammateAutoContinuePrompt, isTransientTurnFailure, summarizeTurnFailure, TEAMMATE_AUTO_CONTINUE_DELAYS_MS } from '../../utils/swarm/turnFailure.js'
import { getClaudeAgentModelFamily } from '../../utils/model/agentModelRouting.js'
import { getCanonicalName } from '../../utils/model/model.js'
import { powerActivityClock } from './powerActivityClock.js'
import { teamService } from './teamService.js'

const providerService = new ProviderService()
const essentialTools = ['SendMessage', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate']

const SUPERVISOR_INTERVAL_MS = 250
const WORKER_AUTO_CONTINUE_DELAYS_MS = TEAMMATE_AUTO_CONTINUE_DELAYS_MS
const WORKER_RESTART_WINDOW_MS = 10 * 60_000
const WORKER_MAX_RESTARTS_IN_WINDOW = 3
/** Let a member finish its own bookkeeping before a newly ready task wakes it. */
const UNBLOCKED_TASK_WAKE_DELAY_MS = 3_000
const timing = {
  autoContinueDelaysMs: WORKER_AUTO_CONTINUE_DELAYS_MS,
  unblockedTaskWakeDelayMs: UNBLOCKED_TASK_WAKE_DELAY_MS,
}

/** Tests shorten the supervisor's real-time backoffs; `null` restores them. */
export function setTeamRuntimeTimingForTests(overrides: Partial<typeof timing> | null): void {
  timing.autoContinueDelaysMs = overrides?.autoContinueDelaysMs ?? WORKER_AUTO_CONTINUE_DELAYS_MS
  timing.unblockedTaskWakeDelayMs = overrides?.unblockedTaskWakeDelayMs ?? UNBLOCKED_TASK_WAKE_DELAY_MS
}
const RESULT_TEXT_LIMIT = 4_000
const FAILURE_REASON_LIMIT = 200

const userStopSchema = z.object({
  version: z.literal(1),
  incarnationId: z.string(),
  planId: z.string(),
  sessionId: z.string(),
  at: z.number().int(),
  // A missing snapshot requires explicit recovery, even if the clock moved.
  keys: z.array(z.string().regex(/^[a-f0-9]{64}$/)).nullable(),
}).passthrough()
type UserStop = z.infer<typeof userStopSchema>
type MailBoundary = Pick<UserStop, 'at' | 'keys'>

type WorkerRuntime = {
  member: TeamPlanMember
  sessionId: string
  released: boolean
  starting?: Promise<boolean>
  autoContinueAttempts: number
  autoContinueTimer?: ReturnType<typeof setTimeout>
  powerOperations?: number
  powerTurnPending?: boolean
  unstartedMail?: Set<string>
  restartHistory: number[]
  /** Automatic restarts stopped after a crash loop; only an explicit message retries. */
  restartsExhausted: boolean
  /** A fresh instruction releases only the member it addresses. */
  userStop?: UserStop
  /** Only lead mail sent after the user speaks to the lead again can resume work. */
  leadAfter?: MailBoundary
  /** The app or its server restarted while the member was still at work, ending its process. */
  stoppedByRestart?: boolean
  /** A lost retry timer must not turn queued handoffs into another attempt. */
  retryInterrupted?: boolean
  /** Why the member's last turn ended in a failure nothing retries any more. */
  failure?: string
  /** A symbol reserves this notice for one lead message until the SDK accepts or refuses it. */
  wakeNotice?: 'pending' | symbol
  wokenForTaskIds: Set<string>
  lastResultAt?: number
  /**
   * Approved instructions held back because every task the member owns waits
   * on unfinished work. They go out when one of its tasks becomes ready, or
   * when the user writes to the member, whichever comes first. A restored
   * member uses null until the supervisor can rebuild the task id mapping.
   */
  brief?: string | null
  /** When a shutdown request last reached the member; an approval after it makes its exit an ordinary one. */
  shutdownRequestedAt?: number
  /** The turn in flight answers a shutdown request. */
  shutdownTurnPending?: boolean
  /** The turn in flight is a slash command the user ran in this member's conversation. */
  commandTurnPending?: boolean
  /** Accepted by this member's SDK, awaiting the locked mailbox update. */
  pendingAcknowledgement?: { deliveryId?: string; keys: Set<string> }
  /** Only this process knows which unknown hold came solely from an exit timeout. */
  pendingPauseExit?: boolean
  frozen?: boolean
  changePending?: boolean
  uncertainDelivery?: boolean
  approvalWrite?: Promise<void>
}

type TeamLaunch = {
  parentId: string
  plan: TeamPlanRecord
  createdAt: number
  released: boolean
  /** True once every member has been released and the supervisor owns the team. */
  running: boolean
  children: string[]
  workers: Map<string, WorkerRuntime>
  timer?: ReturnType<typeof setInterval>
  supervising: boolean
  stopped: boolean
  stopping?: Promise<void>
  permissionMode: string
  /** Tasks this launch created. A launch that released no member takes them back. */
  createdTaskIds: string[]
}

const launches = new Map<string, TeamLaunch>()
// The first user input can arrive while the lead's startup hook is rebuilding its roster.
const leadRecoveries = new Map<string, Promise<boolean>>()
// Only covers the wait for the preceding stop and the durable approval read.
const admitting = new Map<string, { plan: TeamPlanRecord; cancelled: boolean }>()
const stoppingOperations = new Set<Promise<void>>()

/** Keep async handoffs owned after a retry timer fires and before a roster write. */
function trackWorkerPowerOperation<T>(worker: WorkerRuntime, operation: () => Promise<T>): Promise<T> {
  worker.powerOperations = (worker.powerOperations ?? 0) + 1
  powerActivityClock.changed()
  return operation().finally(() => {
    worker.powerOperations = (worker.powerOperations ?? 1) - 1
    powerActivityClock.changed()
  })
}
/**
 * How much of a failed launch's error the lead is told. The error can carry a
 * crashed process's output; the team card shows all of it.
 */
const LAUNCH_ERROR_NOTICE_CHARS = 1_500
/** Failed launches (plan id and revision) whose lead has been told. */
const failedLaunchesNoticed = new Set<string>()

function incarnationOf(team: Pick<TeamFile, 'name' | 'leadSessionId' | 'createdAt'>): string {
  return createHash('sha256').update(JSON.stringify([team.name, team.leadSessionId || '', team.createdAt])).digest('hex')
}

/** The concrete provider and model a member runs on, from what was chosen for it. */
async function resolveMemberRuntime(member: TeamPlanMember): Promise<{ runtime: TeamPlanMember['runtime']; providerName: string }> {
  const provider = member.runtime.providerId === CLAUDE_OFFICIAL_PROVIDER_ID ? null : await providerService.getProvider(member.runtime.providerId)
  const requestedModel = member.runtime.modelId.trim()
  const aliases = provider?.models as Record<string, string> | undefined
  if (provider && ['default', 'main', 'fable', 'sonnet', 'opus', 'haiku'].includes(requestedModel) && !aliases?.[requestedModel === 'default' ? 'main' : requestedModel]) throw new Error(`Provider has no mapping for ${requestedModel}`)
  const family = getClaudeAgentModelFamily(requestedModel)
  const mappedFamilyModel = family ? aliases?.[family] || (family === 'fable' ? aliases?.opus : undefined) : undefined
  // Legacy Agent pins follow this member's explicit non-Claude mapping.
  // Claude providers keep the exact version the user selected.
  const presetModel = mappedFamilyModel && !getCanonicalName(mappedFamilyModel).startsWith('claude-')
    ? mappedFamilyModel : requestedModel
  const modelId = provider
    ? (aliases?.[requestedModel === 'default' ? 'main' : requestedModel] || presetModel)
    : normalizeExplicitClaudeOfficialModelId(requestedModel)
  if (!modelId || !/^[^\s\x00-\x1f]+$/.test(modelId) || modelId === 'inherit') throw new Error(`Choose a concrete model for ${member.name}`)
  const requestedEffort = member.runtime.effortLevel
  if (requestedEffort !== undefined && (!isModelReasoningEffort(requestedEffort) || !normalizeModelReasoningEffort(modelId, requestedEffort, provider?.apiFormat ?? 'anthropic', provider ? getModelReasoningCapabilityOverride(modelId, provider.models, getPresetDefaultEnv(provider.presetId)) : undefined, provider ? getPresetReasoningProviderKind(provider.presetId) : undefined))) throw new Error(`Unsupported reasoning effort for ${member.name}`)
  return { runtime: { ...member.runtime, modelId }, providerName: provider?.name ?? 'Claude' }
}

/** Validation is local: checking a proposal never invokes a model or discovers credentials. */
export async function validateTeamPlanRuntime(plan: TeamPlanRecord): Promise<TeamPlanRecord> {
  if (!(await stat(plan.workDir)).isDirectory()) throw new Error('Team working directory is unavailable')
  const team = plan.teamName ? readTeamFile(plan.teamName) : null
  if (plan.teamName && (!team || team.leadSessionId !== plan.sessionId || incarnationOf(team) !== plan.incarnationId)) throw new Error('Team generation no longer exists')
  const members: TeamPlanMember[] = []
  for (const member of plan.members) {
    if (!isValidTeamMemberName(member.name)) throw new Error(`Invalid teammate name: ${member.name}`)
    if (team?.members.some(existing => existing.name === member.name)) throw new Error(`Member already exists: ${member.name}. Message the existing member to give it more work; a stopped member restarts from its saved conversation.`)
    const snapshot = plan.agentCatalog?.[member.agentType]
    if (!snapshot || !snapshot.systemPrompt.trim()) throw new Error(`Agent preset is unavailable: ${member.agentType}`)
    validateTeamPlanPresetSource(snapshot)
    if (snapshot.configurationError) throw new Error(`Agent preset ${member.agentType}: ${snapshot.configurationError}`)
    if (snapshot.permissionMode && snapshot.permissionMode !== 'default' && snapshot.permissionMode !== conversationService.getSessionPermissionMode(plan.sessionId)) throw new Error(`Agent preset ${member.agentType} requires permission mode ${snapshot.permissionMode}; adjust the preset or leader permission mode and submit a new plan`)
    const unsupported = [
      ...(snapshot.isolation ? ['isolation'] : []),
    ]
    if (unsupported.length) throw new Error(`Agent preset ${member.agentType} uses unsupported team worker settings: ${unsupported.join(', ')}`)
    if (snapshot.maxTurns !== undefined && (!Number.isInteger(snapshot.maxTurns) || snapshot.maxTurns < 1)) throw new Error(`Agent preset ${member.agentType} has invalid maxTurns`)
    const { runtime, providerName } = await resolveMemberRuntime(member)

    // These restrictions would break the team's mailbox protocol even if the
    // preset were allowed to execute its task successfully.
    if (snapshot.disallowedTools?.some(tool => essentialTools.includes(tool.split('(')[0]!))) throw new Error(`Agent preset ${member.agentType} disables team communication tools`)
    members.push({ ...member, providerName, runtime, agentSnapshot: structuredClone(snapshot) })
  }
  if (new Set(members.map(member => member.name)).size !== members.length) throw new Error('Teammate names must be unique')
  return { ...plan, members }
}

/** All children must acknowledge the model control before any task is released. */
export async function startTeamWorkersBarrier<T>(
  members: readonly T[],
  prepare: (member: T) => Promise<string>,
  release: (member: T, id: string) => Promise<void>,
  stop: (id: string) => Promise<void>,
): Promise<string[]> {
  const ids: string[] = []
  try {
    for (const member of members) ids.push(await prepare(member))
  } catch (error) {
    await Promise.allSettled(ids.map(stop))
    throw error
  }
  // A release failure is not retried: another worker may already have acted.
  try {
    for (let i = 0; i < members.length; i++) await release(members[i]!, ids[i]!)
  } catch (error) {
    await Promise.allSettled(ids.map(stop))
    throw error
  }
  return ids
}

async function materializeTasks(plan: TeamPlanRecord, created: string[]): Promise<Record<string, string>> {
  const { tasks: existing, complete } = await readTaskDependencySnapshot(getCanonicalTeamTaskListId(plan.teamName))
  if (!complete && plan.approvedSnapshot!.tasks.length) throw new TeamPlanError('Cannot read all existing tasks before team launch')
  const mapping: Record<string, string> = {}
  for (const task of plan.approvedSnapshot!.tasks) {
    const old = existing.find(entry => entry.metadata?.teamPlanId === plan.planId && entry.metadata?.teamPlanTaskId === task.id)
      ?? existing.find(entry => entry.id === task.id && entry.subject === task.subject && !entry.metadata?.teamPlanId)
    if (old) {
      mapping[task.id] = old.id
      continue
    }
    requireTeamOwner(plan)
    mapping[task.id] = await createTask(getCanonicalTeamTaskListId(plan.teamName), {
      subject: task.subject, description: task.description ?? '', status: 'pending', blocks: [], blockedBy: [],
      metadata: { teamPlanId: plan.planId, teamPlanTaskId: task.id },
    })
    created.push(mapping[task.id]!)
  }
  for (const task of plan.approvedSnapshot!.tasks) {
    const owner = plan.approvedSnapshot!.members.find(member => member.id === task.ownerId)
    requireTeamOwner(plan)
    const updated = await updateTask(getCanonicalTeamTaskListId(plan.teamName), mapping[task.id]!, {
      subject: task.subject, description: task.description ?? '',
      owner: owner?.name,
      blockedBy: task.dependencies.map(id => mapping[id]!),
      blocks: plan.approvedSnapshot!.tasks.filter(other => other.dependencies.includes(task.id)).map(other => mapping[other.id]!),
      metadata: { ...existing.find(entry => entry.id === mapping[task.id])?.metadata, teamPlanId: plan.planId, teamPlanTaskId: task.id },
    })
    if (!updated) throw new TeamPlanError(`Cannot record dependencies for task ${task.id}`)
  }
  return mapping
}

/**
 * What an approved member is told to do: its preset's opening, its prompt and
 * its shared tasks. Each task names who waits on it (`handOffTo`): a member
 * cannot see that from its own tasks, and without it a result only ever went
 * to the lead, reaching the member that needed it late or not at all.
 */
function memberBrief(member: TeamPlanMember, members: TeamPlanMember[], tasks: TeamPlanTask[], taskMapping: Record<string, string>, restoredTasks?: Task[]): string {
  const ownerName = (task: TeamPlanTask) => members.find(candidate => candidate.id === task.ownerId)?.name ?? TEAM_LEAD_NAME
  const assigned = tasks.filter(task => task.ownerId === member.id).map(task => {
    const handOffTo = [...new Set(tasks.filter(other => other.dependencies.includes(task.id)).map(ownerName))].filter(name => name !== member.name)
    const id = taskMapping[task.id]
    const dependencies = task.dependencies.map(dep => taskMapping[dep])
    // A user can wake a restored member before the upstream file is readable.
    // Its own task still records the blocker ids, without implying completion.
    const current = dependencies.every(Boolean) ? undefined : restoredTasks?.find(entry => entry.id === id)
    return { ...task, id, dependencies: current?.blockedBy ?? dependencies, ...(handOffTo.length > 0 ? { handOffTo } : {}) }
  })
  const handOff = assigned.some(task => 'handOffTo' in task)
    ? '\n\nWhen you finish a task that has handOffTo: first SendMessage its result to each member listed there, then mark it completed. Their work starts from your message the moment you complete the task.'
    : ''
  return `${member.agentSnapshot?.initialPrompt ? member.agentSnapshot.initialPrompt + "\n" : ""}${member.prompt}\n\nApproved shared tasks (use TaskGet/TaskUpdate; start a task only once all of its dependencies are completed):\n${JSON.stringify(assigned)}${handOff}`
}

function restoredTaskMapping(planId: string, tasks: Task[]): Record<string, string> {
  return Object.fromEntries(tasks
    .filter(task => task.metadata?.teamPlanId === planId && typeof task.metadata?.teamPlanTaskId === 'string')
    .map(task => [task.metadata!.teamPlanTaskId as string, task.id]))
}

/** Unfinished tasks the member owns whose dependencies are all complete. */
function readyTasksOf(memberName: string, snapshot: TaskDependencySnapshot): Task[] {
  if (!snapshot.complete) return []
  const { tasks, completedIds } = snapshot
  return tasks.filter(task => task.owner === memberName && task.status !== 'completed' && task.blockedBy.every(id => completedIds.has(id)))
}

/** A missing assignment cannot establish that the member has no work to wait for. */
function waitsForDependencies(memberName: string, snapshot: TaskDependencySnapshot, assignedIds: string[]): boolean {
  const owned = snapshot.tasks.filter(task => task.owner === memberName)
  if (assignedIds.some(id => !owned.some(task => task.id === id))) return true
  return owned.some(task => task.status !== 'completed') && readyTasksOf(memberName, snapshot).length === 0
}

function finishedAllTasks(name: string, tasks: Task[]) {
  const owned = tasks.filter(task => task.owner === name)
  return owned.length > 0 && owned.every(task => task.status === 'completed')
}

// ── Worker failure classification ───────────────────────────────────────────

/** A worker's CLI `result` text after a failed turn (see utils/swarm/turnFailure). */
export const isTransientWorkerFailure = isTransientTurnFailure

function capText(text: string, limit: number): string {
  const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim()
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean
}

function firstLine(text: string): string {
  return summarizeTurnFailure(text, FAILURE_REASON_LIMIT)
}

// ── Team file updates ───────────────────────────────────────────────────────

function ownsTeam(launch: TeamLaunch, team: TeamFile | null): team is TeamFile {
  return !launch.stopped && launches.get(launch.plan.planId) === launch &&
    !!team && incarnationOf(team) === launch.plan.incarnationId
}

function ownsWorker(launch: TeamLaunch, worker: WorkerRuntime): boolean {
  const team = readTeamFile(launch.plan.teamName)
  return ownsTeam(launch, team) && team.members.some(entry => matchesWorker(worker, entry))
}

function matchesWorker(worker: WorkerRuntime, entry: TeamFile['members'][number]) {
  return entry.sessionId === worker.sessionId && entry.name === worker.member.name &&
    (!entry.planMemberId || entry.planMemberId === worker.member.id)
}

function savedUserStop(plan: TeamPlanRecord, entry: MemberEntry): UserStop | undefined {
  if (entry.userStop === undefined) return
  const stop = userStopSchema.safeParse(entry.userStop)
  if (!stop.success || stop.data.incarnationId !== plan.incarnationId || stop.data.planId !== plan.planId ||
      stop.data.sessionId !== entry.sessionId) throw new TeamPlanError('Unsupported or mismatched member stop')
  return stop.data
}

// An exit result can win the roster lock before the Stop callback does.
function memberForUpdate(plan: TeamPlanRecord, raw: TeamFile['members'][number], stop?: UserStop): MemberEntry {
  const entry = memberControl(raw)
  savedUserStop(plan, entry)
  if (stop) {
    entry.userStop = stop
    if (stop.keys === null) entry.hold ??= 'paused'
  }
  return entry
}

async function updateWorkerEntry(launch: TeamLaunch, worker: WorkerRuntime, update: (entry: MemberEntry) => MemberEntry): Promise<boolean> {
  const userStop = worker.userStop
  let updated = false
  try {
    await mutateTeamFileAsync(launch.plan.teamName, team => {
      if (!ownsTeam(launch, team) || worker.userStop !== userStop) return
      const index = team.members.findIndex(entry => matchesWorker(worker, entry))
      if (index === -1) return
      const members = [...team.members]
      members[index] = update(memberForUpdate(launch.plan, members[index]!, userStop))
      updated = true
      return { ...team, members }
    })
    return updated && !launch.stopped && worker.userStop === userStop
  } catch (error) {
    // A failed roster write cannot admit work. Leave any instruction in the inbox.
    console.warn(`[TeamPlanRuntime] cannot update member ${worker.member.name}:`, error instanceof Error ? error.message : error)
    return false
  }
}

function withoutFailure(entry: MemberEntry): MemberEntry {
  const { lastError: _lastError, autoRetry: _autoRetry, retryInterrupted: _interrupted, ...rest } = entry
  return rest
}

// Starting the process or running a slash command does not accept a retry.
function preserveInterruptedRetry(entry: MemberEntry): MemberEntry {
  return entry.retryInterrupted === true ? entry : withoutFailure(entry)
}

async function notifyLead(launch: TeamLaunch, worker: WorkerRuntime, options: { idleReason: 'available' | 'failed'; result?: string; failureReason?: string }): Promise<void> {
  const notification = createIdleNotification(worker.member.name, {
    idleReason: options.idleReason,
    ...(options.result ? { result: capText(options.result, RESULT_TEXT_LIMIT) } : {}),
    ...(options.failureReason ? { failureReason: options.failureReason } : {}),
  })
  await writeLeadMessage(launch, worker, JSON.stringify(notification))
}

async function writeLeadMessage(launch: TeamLaunch, worker: WorkerRuntime, text: string): Promise<void> {
  const write = () => {
    if (worker.userStop || worker.frozen || !ownsWorker(launch, worker)) return
    return writeToMailbox(TEAM_LEAD_NAME, { from: worker.member.name, timestamp: new Date().toISOString(), text }, launch.plan.teamName)
  }
  // A lost failure notice is exactly how a member silently drops out of a long
  // run, so a contended mailbox gets one more attempt.
  if ((await write()) === false) {
    await new Promise(resolve => setTimeout(resolve, 1_000))
    if ((await write()) === false) console.error(`[TeamPlanRuntime] could not notify the lead about ${worker.member.name}`)
  }
}

// ── Worker processes ────────────────────────────────────────────────────────

function workerSdkUrl(sessionId: string): string {
  const url = new URL(`ws://127.0.0.1:${ProviderService.getServerPort()}/sdk/${sessionId}`)
  url.searchParams.set('token', randomUUID())
  return url.toString()
}

async function startWorkerProcess(launch: TeamLaunch, worker: WorkerRuntime, resume: boolean, member = worker.member): Promise<void> {
  const snapshot = member.agentSnapshot
  if (!snapshot) throw new Error(`Missing approved preset for ${member.name}`)
  const tools = snapshot.tools ? [...new Set([...snapshot.tools, ...essentialTools])] : undefined
  // A restarted member follows the lead's current permission mode, like a
  // freshly approved one would.
  if (resume && conversationService.hasSession(launch.parentId)) {
    launch.permissionMode = conversationService.getSessionPermissionMode(launch.parentId)
  }
  try {
    await conversationService.startSession(worker.sessionId, launch.plan.workDir, workerSdkUrl(worker.sessionId), {
      providerId: member.runtime.providerId === CLAUDE_OFFICIAL_PROVIDER_ID ? null : member.runtime.providerId,
      model: member.runtime.modelId,
      effort: member.runtime.effortLevel,
      permissionMode: launch.permissionMode,
      teamWorker: {
        planId: launch.plan.planId,
        canSpawn: () => !launch.stopped && launches.get(launch.plan.planId) === launch,
        parentSessionId: launch.parentId, teamName: launch.plan.teamName, memberId: member.id, name: member.name,
        systemPrompt: snapshot.systemPrompt, tools,
        agentDefinition: { ...snapshot, initialPrompt: undefined, effort: member.runtime.effortLevel },
        ...(resume ? { resume: true } : {}),
      },
    })
    await conversationService.requestControl(worker.sessionId, { subtype: 'set_model', model: member.runtime.modelId }, 30_000)
  } catch (error) {
    if (resume) await stopRestartingWorker(launch, worker)
    else await stopWorkerProcess(launch, worker)
    throw error
  }
  worker.unstartedMail = undefined
  conversationService.onOutput(worker.sessionId, message => {
    if (message?.type === 'system' && message.subtype === 'input_turn_start' && !message.parent_tool_use_id &&
        Array.isArray(message.message_uuids) && message.message_uuids.every((id: unknown) => typeof id === 'string')) {
      worker.unstartedMail ??= new Set()
      for (const id of message.message_uuids) worker.unstartedMail.delete(id)
    } else if (message?.type === 'user' && message.isReplay === true && !message.parent_tool_use_id) {
      worker.unstartedMail?.delete(message.uuid)
    }
    if ((message?.type === 'control_request' && message.request?.subtype === 'can_use_tool') ||
        message?.type === 'control_cancel_request' || message?.type === 'control_response' || message?.type === 'result') {
      rememberApprovals(launch, worker)
    }
    if (message?.type !== 'result' || message.parent_tool_use_id) return
    if (worker.unstartedMail?.size && conversationService.hasSession(worker.sessionId) &&
        !launch.stopped && !worker.userStop && !worker.frozen) {
      const summary = typeof message.result === 'string' ? capText(message.result, RESULT_TEXT_LIMIT) : ''
      const status = message.is_error ? 'Previous turn failed' : 'Previous turn completed'
      void migrationMaintenance.track(trackWorkerPowerOperation(worker, () =>
        writeLeadMessage(launch, worker, `${status}; more instructions are queued.\n${summary}`)
      )).catch(error => console.error(`[TeamPlanRuntime] cannot report ${member.name}'s progress`, error))
      return
    }
    const completed = worker.powerTurnPending && message.is_error === false && (!message.subtype || message.subtype === 'success')
    worker.powerTurnPending = false
    void migrationMaintenance.track(trackWorkerPowerOperation(worker, async () => {
      await handleWorkerResult(launch, worker, message)
      if (completed && !launch.stopped && !worker.userStop && !worker.frozen) powerActivityClock.completed()
    })).catch(error => console.error(`[TeamPlanRuntime] cannot record ${member.name}'s turn`, error))
  })
}

class RestartExitUnconfirmed extends Error {}

async function stopRestartingWorker(launch: TeamLaunch, worker: WorkerRuntime): Promise<void> {
  try {
    await stopWorkerProcess(launch, worker)
  } catch (error) {
    throw new RestartExitUnconfirmed(error instanceof Error ? error.message : String(error), { cause: error })
  }
}

/**
 * Restart a member whose process is gone by resuming its own transcript, so a
 * crash, a lead restart or the user's Stop never costs the member its work.
 */
async function restartWorker(launch: TeamLaunch, worker: WorkerRuntime, reason: 'message' | 'user' | 'resume' | 'change', candidate = worker.member): Promise<boolean> {
  if (worker.starting) return worker.starting
  if (worker.uncertainDelivery || (worker.changePending && reason !== 'change') || (worker.frozen && reason !== 'resume')) return false
  const now = Date.now()
  worker.restartHistory = worker.restartHistory.filter(at => now - at < WORKER_RESTART_WINDOW_MS)
  // Stopping the team is the user's choice, not a crash: however often the
  // user stops and resumes, bringing a member back never trips the guard.
  const userStop = worker.userStop
  if (reason === 'message' && !userStop && (worker.restartsExhausted || worker.restartHistory.length >= WORKER_MAX_RESTARTS_IN_WINDOW)) {
    if (!worker.restartsExhausted) {
      worker.restartsExhausted = true
      await updateWorkerEntry(launch, worker, entry => ({ ...entry, isActive: false, terminated: true, lastError: 'Stopped restarting after repeated exits. A message from the user restarts it.' }))
      await notifyFailure(launch, worker, `${worker.member.name} exited ${worker.restartHistory.length} times in ${WORKER_RESTART_WINDOW_MS / 60_000} minutes; automatic restarts are paused`)
    }
    return false
  }
  const start = (async () => {
    try {
      // The member is on its way back to work. Until its process is up, a
      // roster that still called it stopped would let the lead end the team
      // (TeamDelete only waits for running members) under the restart.
      const admitted = await updateWorkerEntry(launch, worker, entry => {
        if (entry.mailDelivery || entry.approvalIds?.length || (reason === 'resume' ? entry.hold !== 'resuming' : entry.hold)) {
          throw new TeamPlanError('Member state changed before startup')
        }
        // `restarting` keeps the roster from calling the member working while
        // its process is still coming up.
        return { ...entry, isActive: true, terminated: false, restarting: true }
      })
      if (!admitted || !ownsWorker(launch, worker) || (worker.frozen && reason !== 'resume')) {
        if (admitted) await updateWorkerEntry(launch, worker, entry => ({ ...entry, restarting: false }))
        return false
      }
      if (!userStop) worker.restartHistory.push(now)
      if (reason === 'user') worker.restartsExhausted = false
      await startWorkerProcess(launch, worker, true, candidate)
      // The team was ended, or the user pressed Stop while this process was
      // starting and Stop's kill pass could not see it yet.
      if (!ownsWorker(launch, worker) || worker.userStop !== userStop || (worker.frozen && reason !== 'resume')) {
        await stopRestartingWorker(launch, worker)
        if (!launch.stopped) await updateWorkerEntry(launch, worker, entry => ({ ...entry, isActive: false, terminated: true, restarting: false }))
        return false
      }
      // Busy again once the next pass hands it what it was restarted for.
      await updateWorkerEntry(launch, worker, entry => ({
        ...(reason === 'message' || reason === 'user' ? entry : preserveInterruptedRetry(entry)),
        isActive: false, terminated: false, restarting: false,
      }))
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[TeamPlanRuntime] cannot restart ${worker.member.name}:`, message)
      // An unconfirmed stop still owns a process. TeamDelete relies on terminated,
      // and start_failed would authorize a fresh start once the session disappears.
      const unconfirmed = error instanceof RestartExitUnconfirmed
      worker.frozen = true
      await updateWorkerEntry(launch, worker, entry => ({
        ...entry, isActive: unconfirmed, terminated: !unconfirmed, restarting: false,
        hold: unconfirmed ? 'unknown' : 'start_failed',
        lastError: firstLine(`Restart failed: ${message}`),
      }))
      return false
    } finally {
      worker.starting = undefined
      powerActivityClock.changed()
    }
  })()
  worker.starting = start
  powerActivityClock.changed()
  return start
}

function cancelAutoContinue(worker: WorkerRuntime): void {
  if (worker.autoContinueTimer) clearTimeout(worker.autoContinueTimer)
  worker.autoContinueTimer = undefined
}

function interruptRetry(worker: WorkerRuntime, reason: string): void {
  worker.retryInterrupted = true
  worker.failure = reason
  worker.wakeNotice = 'pending'
}

function autoContinuePrompt(reason: string, attempt: number): string {
  return formatTeammateAutoContinuePrompt(reason, attempt, timing.autoContinueDelaysMs.length)
}

async function autoContinueWorker(launch: TeamLaunch, worker: WorkerRuntime, reason: string, attempt: number): Promise<void> {
  if (migrationMaintenance.isActive) return
  worker.autoContinueTimer = undefined
  if (launch.stopped || worker.userStop || worker.frozen || worker.changePending || !conversationService.hasSession(worker.sessionId)) return
  // Queued mail resumes the member anyway, with the newer context.
  if ((await readUnreadMessages(worker.member.name, launch.plan.teamName)).length > 0) return
  const entry = readTeamFile(launch.plan.teamName)?.members.find(member => member.sessionId === worker.sessionId)
  if (!entry || entry.isActive || heldState(memberControl(entry)) || approvalIds(worker.sessionId).length) return
  const admitted = await updateWorkerEntry(launch, worker, current => ({ ...current, isActive: true }))
  if (launch.stopped || worker.userStop || worker.autoContinueAttempts !== attempt) return
  if (!admitted) {
    interruptRetry(worker, reason)
    return
  }
  worker.powerTurnPending = true
  const sent = await conversationService.sendMessage(worker.sessionId, autoContinuePrompt(reason, attempt), undefined, {
    requireConnected: true,
    canSend: () => !worker.userStop && !worker.frozen && !worker.changePending && !approvalIds(worker.sessionId).length && ownsWorker(launch, worker),
  })
  if (sent) return
  worker.powerTurnPending = false
  // No retry is scheduled any more: report the failure instead of leaving a
  // stale countdown that also keeps a /goal lead waiting on this member.
  await updateWorkerEntry(launch, worker, current => {
    const { autoRetry: _autoRetry, ...rest } = current as MemberEntry & { autoRetry?: unknown }
    return { ...rest, isActive: false, lastError: reason }
  })
  await notifyFailure(launch, worker, `${reason} (could not continue automatically; message ${worker.member.name} to retry)`)
}

async function handleWorkerResult(launch: TeamLaunch, worker: WorkerRuntime, message: { is_error?: boolean; result?: unknown }): Promise<void> {
  if (launch.stopped) return
  worker.lastResultAt = Date.now()
  const alive = conversationService.hasSession(worker.sessionId)
  const text = typeof message.result === 'string' ? message.result : ''
  const failed = !alive || message.is_error === true
  const answeredShutdown = worker.shutdownTurnPending === true
  worker.shutdownTurnPending = false
  if (worker.commandTurnPending && alive) {
    // A command the user ran here (/compact, a skill) is not work the lead
    // waits on, so the lead is not told. A command that worked resolves the
    // failure it was run for; the member then waits for its next message.
    worker.commandTurnPending = false
    if (failed) {
      await updateWorkerEntry(launch, worker, entry => ({ ...entry, isActive: false, lastError: firstLine(text || 'The command failed') }))
      return
    }
    worker.autoContinueAttempts = 0
    cancelAutoContinue(worker)
    // The command made room or ran a skill; it did not resume the member's
    // work. Whatever stopped it (an error, the user's Stop, a restart) stays
    // on record, so the lead still hears with the user's next message that
    // this member waits to be woken.
    await updateWorkerEntry(launch, worker, entry => preserveInterruptedRetry({ ...entry, isActive: false }))
    return
  }
  worker.commandTurnPending = false
  if (worker.userStop || worker.frozen) {
    // The user's Stop already accounted for this turn; a burst of failure
    // notices would only make the lead restart members the user just halted.
    await updateWorkerEntry(launch, worker, entry => ({ ...entry, isActive: false, ...(alive ? {} : { terminated: true }) }))
    return
  }
  if (!failed) {
    worker.autoContinueAttempts = 0
    clearFailure(worker)
    cancelAutoContinue(worker)
    await updateWorkerEntry(launch, worker, entry => withoutFailure({ ...entry, isActive: false }))
    await notifyLead(launch, worker, { idleReason: 'available', ...(text ? { result: text } : {}) })
    return
  }
  if (!alive && await approvedShutdown(launch, worker)) {
    // It left because the lead asked it to and it agreed. Every process exit
    // arrives here as an error result; recording this one as a failure showed
    // a finished team as broken and told the lead its members had crashed.
    worker.autoContinueAttempts = 0
    clearFailure(worker)
    cancelAutoContinue(worker)
    await updateWorkerEntry(launch, worker, entry => withoutFailure({ ...entry, isActive: false, terminated: true }))
    return
  }
  const reason = firstLine(text || 'The member process exited')
  // A fast failure can reach the roster before its delivery receipt. Keep the
  // interrupted retry only if the SDK never accepted a new instruction.
  const failedEntry = (entry: MemberEntry): MemberEntry => ({
    ...withoutFailure(entry),
    ...(worker.retryInterrupted ? { retryInterrupted: true } : {}),
    isActive: false, lastError: reason,
  })
  if (alive && answeredShutdown && !isTransientWorkerFailure(text)) {
    // Asked to shut down, it could not even take the turn to answer (its
    // context or its account no longer allows one), and a retry would fail
    // the same way. Do what its approval would have done, so the lead can end
    // the team instead of waiting on a member that can never reply.
    worker.shutdownRequestedAt = undefined
    cancelAutoContinue(worker)
    await stopWorkerProcess(launch, worker)
    await updateWorkerEntry(launch, worker, entry => ({ ...failedEntry(entry), terminated: true }))
    await notifyFailure(launch, worker, `${worker.member.name} could not answer the shutdown request (${reason}), so the team runtime stopped it. Its conversation is kept.`)
    return
  }
  if (alive && isTransientWorkerFailure(text) && worker.autoContinueAttempts < timing.autoContinueDelaysMs.length) {
    const attempt = ++worker.autoContinueAttempts
    const delay = timing.autoContinueDelaysMs[attempt - 1]!
    cancelAutoContinue(worker)
    // Arm the timer only after the roster lock was released successfully.
    const recorded = await updateWorkerEntry(launch, worker, entry => ({
      ...failedEntry(entry), autoRetry: { attempt, max: timing.autoContinueDelaysMs.length, nextAt: Date.now() + delay },
    }))
    if (launch.stopped || worker.userStop || worker.autoContinueAttempts !== attempt) return
    if (!recorded) {
      interruptRetry(worker, reason)
      return
    }
    worker.autoContinueTimer = setTimeout(() => {
      void migrationMaintenance.track(trackWorkerPowerOperation(worker, () => autoContinueWorker(launch, worker, reason, attempt))).catch(error => console.error(`[TeamPlanRuntime] cannot continue ${worker.member.name}`, error))
    }, delay)
    worker.autoContinueTimer.unref?.()
    return
  }
  const exhausted = alive && isTransientWorkerFailure(text)
  await updateWorkerEntry(launch, worker, entry => ({ ...failedEntry(entry), ...(alive ? {} : { terminated: true }) }))
  await notifyFailure(launch, worker, alive
    ? exhausted ? `${reason} (automatic retries exhausted; message ${worker.member.name} to continue)` : reason
    : `${worker.member.name}'s process exited (${reason}). Messaging it restarts it from its saved conversation.`)
}

/**
 * The approval a member writes to the lead before it exits. The mailbox's own
 * isShutdownApproved does not recognise a desktop member's approval, on
 * purpose (see ShutdownApprovedMessageSchema), so the type is read here.
 */
function isShutdownApproval(text: string): boolean {
  try {
    return (JSON.parse(text) as { type?: unknown } | null)?.type === 'shutdown_approved'
  } catch {
    return false
  }
}

/** Whether the member approved the shutdown request it was last given; asked once per request. */
async function approvedShutdown(launch: TeamLaunch, worker: WorkerRuntime): Promise<boolean> {
  const since = worker.shutdownRequestedAt
  if (since === undefined) return false
  // A later exit without a new request is a crash again.
  worker.shutdownRequestedAt = undefined
  const approved = async () => (await readMailboxHistory(TEAM_LEAD_NAME, launch.plan.teamName).catch((): TeammateMessage[] => []))
    .some(message => message.from === worker.member.name && Date.parse(message.timestamp) >= since && isShutdownApproval(message.text))
  if (await approved()) return true
  // The lead may be archiving its inbox at this very moment.
  await new Promise(resolve => setTimeout(resolve, 300))
  return approved()
}

/**
 * A failure nothing retries any more: the lead hears it now through its
 * mailbox, and again with the user's next message, which is when the cause
 * (a usage limit, billing, the network) has usually been dealt with.
 */
async function notifyFailure(launch: TeamLaunch, worker: WorkerRuntime, failureReason: string): Promise<void> {
  worker.failure = failureReason
  worker.wakeNotice = 'pending'
  await notifyLead(launch, worker, { idleReason: 'failed', failureReason })
}

function clearFailure(worker: WorkerRuntime): void {
  worker.failure = undefined
  worker.retryInterrupted = false
  worker.wakeNotice = undefined
  worker.stoppedByRestart = false
}

// ── Supervisor ──────────────────────────────────────────────────────────────

function approvalIds(sessionId: string): string[] {
  return conversationService.getPendingPermissionRequests(sessionId).map(request => request.requestId)
}

function rememberApprovals(launch: TeamLaunch, worker: WorkerRuntime): void {
  if (worker.frozen || !conversationService.hasSession(worker.sessionId)) return
  const ids = approvalIds(worker.sessionId)
  const current = readTeamFile(launch.plan.teamName)?.members.find(member => member.sessionId === worker.sessionId)
  if (!current || (!worker.approvalWrite && !ids.length && !memberControl(current).approvalIds?.length)) return
  // Store only identity. An orphaned permission request has no callable responder.
  const operation = (worker.approvalWrite ?? Promise.resolve()).then(async () => {
    if (worker.frozen) return
    await updateWorkerEntry(launch, worker, entry => worker.frozen ? entry : { ...entry, approvalIds: ids.length ? ids : undefined })
  }).finally(() => {
    if (worker.approvalWrite === operation) worker.approvalWrite = undefined
  })
  worker.approvalWrite = operation
  void migrationMaintenance.track(operation)
}

// Apply acceptance at the first successful roster write, including receipt repair.
// A fast result or a newer Stop already owns the member's state by then.
function acceptedMailEntry(worker: WorkerRuntime, entry: MemberEntry): MemberEntry {
  if (entry.mailDelivery?.state !== 'sending' || entry.terminated || worker.frozen) return entry
  if (worker.commandTurnPending) return { ...entry, isActive: true }
  if (worker.userStop) return entry
  if (worker.powerTurnPending) return { ...withoutFailure(entry), isActive: true }
  // The result arrived but its roster write may still be queued. Retire the
  // old error with its marker, without reactivating an already finished turn.
  return entry.retryInterrupted && !worker.retryInterrupted ? withoutFailure(entry) : entry
}

/** The admission marker survives a crash between writing to the SDK and recording its reply. */
async function sendWorkerMail(launch: TeamLaunch, worker: WorkerRuntime, messages: TeammateMessage[], text: string, brief: boolean, command = false) {
  if (worker.frozen || worker.changePending || worker.uncertainDelivery || worker.pendingAcknowledgement) return false
  const userStop = worker.userStop
  const id = randomUUID()
  const keys = messages.map(receiptKey)
  let reserved = false
  const admitted = await updateWorkerEntry(launch, worker, entry => {
    if (entry.mailDelivery || entry.hold || worker.frozen || worker.changePending || entry.approvalIds?.length) return entry
    reserved = true
    return { ...entry, mailDelivery: { id, keys, state: 'sending', brief } }
  })
  if (!reserved) return false
  if (!admitted) {
    // Stop or a lost lease can invalidate admission after the reservation was
    // published. Only this caller knows it has not yet invoked the SDK.
    await updateWorkerEntry(launch, worker, entry =>
      entry.mailDelivery?.id === id && entry.mailDelivery.state === 'sending'
        ? { ...entry, mailDelivery: undefined }
        : entry)
    return false
  }
  let accepted: boolean
  try {
    accepted = await conversationService.sendMessage(worker.sessionId, text, undefined, {
      messageUuid: id,
      requireConnected: true,
      onCommitted: () => {
        cancelAutoContinue(worker)
        worker.commandTurnPending = command
        worker.powerTurnPending = !command
        worker.unstartedMail?.add(id)
        // A result can beat the roster receipt. Only this write retires the
        // previous failure, before the new turn can report another one.
        if (!command) clearFailure(worker)
      },
      canSend: () => {
        const team = readTeamFile(launch.plan.teamName)
        const member = team?.members.find(candidate => candidate.sessionId === worker.sessionId)
        return worker.userStop === userStop && !worker.frozen && !worker.changePending && ownsTeam(launch, team) && !!member &&
          memberControl(member).mailDelivery?.id === id && !approvalIds(worker.sessionId).length
      },
    })
  } catch (error) {
    worker.uncertainDelivery = true
    worker.frozen = true
    throw error
  }
  if (accepted) {
    worker.pendingAcknowledgement = { deliveryId: id, keys: new Set(keys) }
    // Restarting a process is not delivery. Retire the boundary with the
    // accepted batch, never for a command or a newer Stop.
    if (!command && userStop && worker.userStop === userStop) {
      worker.userStop = undefined
      worker.leadAfter = undefined
      powerActivityClock.changed()
    }
  }
  await updateWorkerEntry(launch, worker, entry => {
    if (entry.mailDelivery?.id !== id) return entry
    if (!accepted) return { ...entry, mailDelivery: undefined }
    return {
      ...acceptedMailEntry(worker, entry), userStop: worker.userStop,
      mailDelivery: { ...entry.mailDelivery, state: 'accepted' },
      ...(brief ? { awaitingDependencies: undefined } : {}),
    }
  })
  return accepted
}

async function acknowledgeWorkerMail(launch: TeamLaunch, worker: WorkerRuntime): Promise<boolean> {
  const pending = worker.pendingAcknowledgement
  if (!pending) return true
  const { teamName } = launch.plan
  const recorded = await withTaskListLifecycleLock(getCanonicalTeamTaskListId(teamName), async () => {
    if (!ownsWorker(launch, worker)) return false
    return markMessagesAsReadByPredicate(worker.member.name, message => pending.keys.has(receiptKey(message)), teamName)
  }).catch(error => {
    console.warn(`[TeamPlanRuntime] cannot acknowledge mail for ${worker.member.name}:`, error)
    return false
  })
  if (!recorded) return false
  if (!await updateWorkerEntry(launch, worker, entry => {
    if (!entry.mailDelivery || entry.mailDelivery.id !== pending.deliveryId ||
        !entry.mailDelivery.keys.every(key => pending.keys.has(key))) return entry
    return {
      ...acceptedMailEntry(worker, entry), userStop: worker.userStop, mailDelivery: undefined,
      ...(entry.mailDelivery.brief ? { awaitingDependencies: undefined } : {}),
    }
  })) return false
  worker.pendingAcknowledgement = undefined
  return true
}

async function deliverToWorker(launch: TeamLaunch, worker: WorkerRuntime, messages: TeammateMessage[], tasks?: Task[]): Promise<boolean> {
  // A refused write leaves the brief pending. Rebuild it from the next read
  // instead of retaining a partial mapping from a restart or a user wake.
  let brief = worker.brief
  if (brief === null && tasks) {
    const approved = launch.plan.approvedSnapshot!
    const mapping = restoredTaskMapping(launch.plan.planId, tasks)
    brief = memberBrief(worker.member, approved.members, approved.tasks, mapping, tasks)
  }
  return trackWorkerPowerOperation(worker, () => deliverToWorkerOnce(launch, worker, messages, brief ?? undefined))
}

async function deliverToWorkerOnce(launch: TeamLaunch, worker: WorkerRuntime, messages: TeammateMessage[], brief?: string): Promise<boolean> {
  if (launch.stopped || worker.frozen || (worker.userStop && !hasResumeMessage(worker, messages))) return false
  // A new instruction starts a fresh retry budget: the lead or the user has
  // looked at the failure and decided the member should go on.
  worker.autoContinueAttempts = 0
  // The message replaces any scheduled retry and answers the last failure;
  // the turn it starts records its own outcome.
  // A member that has not started yet gets its approved instructions with the
  // first thing it is told, unless that is only to shut down.
  const starts = brief !== undefined && !messages.every(message => isShutdownRequest(message.text))
  if (messages.some(message => isShutdownRequest(message.text))) {
    worker.shutdownRequestedAt = Date.now()
    worker.shutdownTurnPending = true
  }
  const text = formatTeammateMessages(messages)
  if (!await sendWorkerMail(launch, worker, messages, starts ? `${brief}\n\n${text}` : text, starts)) return false
  if (starts) worker.brief = undefined
  await acknowledgeWorkerMail(launch, worker)
  return true
}

/**
 * Wake an idle member when a task it owns becomes ready (its dependencies just
 * completed). Process members have no poll loop of their own, so without this
 * a dependency chain stalls until the lead happens to notice.
 */
async function wakeForReadyTask(launch: TeamLaunch, worker: WorkerRuntime, entry: MemberEntry | undefined, snapshot: TaskDependencySnapshot): Promise<void> {
  if (!entry || entry.isActive || worker.autoContinueTimer || !conversationService.hasSession(worker.sessionId)) return
  if (worker.lastResultAt === undefined || Date.now() - worker.lastResultAt < timing.unblockedTaskWakeDelayMs) return
  const ready = readyTasksOf(worker.member.name, snapshot).find(task =>
    task.status === 'pending' && task.blockedBy.length > 0 && !worker.wokenForTaskIds.has(task.id))
  if (!ready) return
  const accepted = await deliverToWorker(launch, worker, [{
    from: 'task-list',
    text: `Task #${ready.id} assigned to you is now ready because its dependencies are complete: ${ready.subject}\nStart it now with TaskUpdate (status in_progress), and mark it completed when done.`,
    timestamp: new Date().toISOString(),
    read: false,
  }])
  if (accepted) worker.wokenForTaskIds.add(ready.id)
}

/** The user's slash command, sent as typed so the member's own CLI runs it. */
async function deliverCommandToWorker(launch: TeamLaunch, worker: WorkerRuntime, command: TeammateMessage, entry: MemberEntry | undefined): Promise<void> {
  return trackWorkerPowerOperation(worker, async () => {
    if (worker.autoContinueTimer) {
      // A retry was pending; the command takes that turn instead. Like any
      // stopped member it then waits to be woken, and the lead is told so.
      const lastError = (entry as { lastError?: unknown } | undefined)?.lastError
      worker.failure ??= typeof lastError === 'string' ? lastError : 'its automatic retry gave way to a command'
      worker.wakeNotice = 'pending'
    }
    if (!await sendWorkerMail(launch, worker, [command], command.text.trim(), false, true)) return
    await acknowledgeWorkerMail(launch, worker)
  })
}

function isUserCommand(message: TeammateMessage): boolean {
  return message.from === 'user' && parseMemberCommand(message.text) !== null
}

function awaitingExplicitRetry(worker: WorkerRuntime, messages: TeammateMessage[]): boolean {
  // Explicit instructions can already be in the mailbox when the server restarts.
  return worker.retryInterrupted === true && !messages.some(message => message.from === 'user' || message.from === TEAM_LEAD_NAME)
}

/** Whether this supervisor pass leaves these messages in the inbox (the rules in superviseLaunch). */
function isHeldThisPass(worker: WorkerRuntime, messages: TeammateMessage[], leadAlive: boolean): boolean {
  if (awaitingExplicitRetry(worker, messages)) return true
  if (worker.userStop && !hasResumeMessage(worker, messages)) return true
  if (worker.brief !== undefined && !messages.some(message => message.from === 'user' || isShutdownRequest(message.text))) return true
  return !conversationService.hasSession(worker.sessionId) && !leadAlive && !messages.some(message => message.from === 'user')
}

/**
 * Give a member that has not started yet its approved instructions once one
 * of its tasks is ready, so it never works ahead of the dependencies the user
 * approved. A Stop or a server restart may have ended its idle process; it
 * starts again for this, as it would for a message.
 */
async function startWhenReady(launch: TeamLaunch, worker: WorkerRuntime, snapshot: TaskDependencySnapshot, held: TeammateMessage[]): Promise<void> {
  const ready = readyTasksOf(worker.member.name, snapshot)
  if (ready.length === 0) return
  if (!conversationService.hasSession(worker.sessionId)) {
    void migrationMaintenance.track(restartWorker(launch, worker, 'message'))
    return
  }
  // The members it depends on were told to send their results before
  // completing. When one did not, say so now rather than let this member find
  // out halfway through that it is working without its input.
  const { tasks } = snapshot
  const teammates = new Set([...launch.workers.values()].map(other => other.member.name))
  const upstream = new Set(ready.flatMap(task => task.blockedBy).map(id => tasks.find(task => task.id === id)?.owner)
    .filter((owner): owner is string => !!owner && owner !== worker.member.name && teammates.has(owner)))
  const silent = [...upstream].filter(owner => !held.some(message => message.from === owner))
  const missing = silent.length > 0
    ? `\nNothing has reached you from ${silent.join(', ')} yet. If you need ${silent.length === 1 ? 'its' : 'their'} result, ask with SendMessage before you rely on it.`
    : ''
  // What the lead and teammates wrote while it waited (the results it depends
  // on) arrives with its instructions.
  const accepted = await deliverToWorker(launch, worker, [...held, {
    from: 'task-list',
    text: `Ready now (dependencies complete): ${ready.map(task => `#${task.id} ${task.subject}`).join('; ')}${missing}`,
    timestamp: new Date().toISOString(),
    read: false,
  }], tasks)
  // Only a delivered brief replaces the separate task wake.
  if (accepted) {
    for (const task of ready) worker.wokenForTaskIds.add(task.id)
  }
}

const stopInboxSchema = z.array(z.object({
  id: z.string().optional(), from: z.string(), text: z.string(), timestamp: z.string(), read: z.boolean().default(false),
}))

// Stop is synchronous. Snapshot the atomically published inbox before signalling
// processes. Only envelopes tied with the clock or ahead of it need a digest.
function mailBoundary(teamName: string, worker: WorkerRuntime, at: number, pending: string[] = []): MailBoundary {
  try {
    const content = readFileSync(getInboxPath(worker.member.name, teamName), 'utf8')
    const mail = content.trim() ? stopInboxSchema.parse(JSON.parse(content)) : []
    const keys = new Set(pending)
    for (const message of mail) {
      if (!message.read && Date.parse(message.timestamp) >= at) keys.add(receiptKey(message))
    }
    return { at, keys: [...keys] }
  } catch (error) {
    return { at, keys: isENOENT(error) ? pending : null }
  }
}

function afterBoundary(boundary: MailBoundary, message: TeammateMessage) {
  return boundary.keys !== null && Date.parse(message.timestamp) >= boundary.at && !boundary.keys.includes(receiptKey(message))
}

function hasResumeMessage(worker: WorkerRuntime, messages: TeammateMessage[]): boolean {
  const { userStop, leadAfter } = worker
  if (!userStop) return false
  return messages.some(message => {
    if (!afterBoundary(userStop, message)) return false
    if (message.from === 'user') return !isUserCommand(message)
    return message.from === TEAM_LEAD_NAME && leadAfter && afterBoundary(leadAfter, message)
  })
}

async function reconcilePauseExit(launch: TeamLaunch, worker: WorkerRuntime): Promise<void> {
  if (controlOperations.has(launch.plan.incarnationId) || conversationService.hasSession(worker.sessionId)) return
  // No live process to signal. The strict worker check also covers a detached
  // provider process whose output and exit may still be draining.
  try {
    await stopWorkerProcess(launch, worker, 0)
  } catch {
    return
  }
  const updated = await updateWorkerEntry(launch, worker, entry => {
    if (!worker.pendingPauseExit || !worker.frozen || controlOperations.has(launch.plan.incarnationId) ||
        conversationService.hasSession(worker.sessionId)) throw new TeamPlanError('Pause changed during exit confirmation')
    if (entry.hold !== 'unknown' || entry.mailDelivery || entry.approvalIds?.length || worker.uncertainDelivery) return entry
    return { ...entry, hold: 'paused', isActive: false, terminated: true }
  })
  if (updated) worker.pendingPauseExit = false
}

async function superviseLaunch(launch: TeamLaunch): Promise<void> {
  if (migrationMaintenance.isActive) return
  const team = readTeamFile(launch.plan.teamName)
  if (!ownsTeam(launch, team)) {
    await stopTeamPlanRuntime(launch.plan.planId)
    return
  }
  const leadAlive = conversationService.hasSession(launch.parentId)
  let snapshot: TaskDependencySnapshot | undefined
  for (const worker of launch.workers.values()) {
    // A restart in flight delivers on a later pass, once its process is ready;
    // it never holds up the rest of the team.
    if (!worker.released || launch.stopped || worker.starting) continue
    // The SDK already accepted this batch. Recover its receipt before looking for more work.
    if (worker.pendingAcknowledgement && !await trackWorkerPowerOperation(worker, () => acknowledgeWorkerMail(launch, worker))) continue
    if (worker.pendingPauseExit) await reconcilePauseExit(launch, worker)
    if (worker.frozen || worker.changePending || worker.uncertainDelivery) continue
    // A worker can be stopped without a result (its lead's session was closed
    // or reaped); keep the roster honest so the UI shows it as stopped.
    const entry = team.members.find(member => member.sessionId === worker.sessionId)
    if (!entry) continue
    const control = memberControl(entry)
    if (control.hold || control.mailDelivery) continue
    if (conversationService.hasSession(worker.sessionId)) {
      const pending = approvalIds(worker.sessionId)
      if (pending.length || control.approvalIds?.length) {
        if (!worker.approvalWrite && JSON.stringify(pending) !== JSON.stringify(control.approvalIds)) rememberApprovals(launch, worker)
        continue
      }
    } else if (control.approvalIds?.length) continue
    if (worker.retryInterrupted && !entry?.retryInterrupted) {
      const recorded = await updateWorkerEntry(launch, worker, ({ autoRetry: _retry, ...current }) => ({
        ...current, isActive: false, retryInterrupted: true, lastError: worker.failure,
      }))
      if (!recorded) continue
    }
    if (entry && entry.terminated !== true && !conversationService.hasSession(worker.sessionId)) {
      await updateWorkerEntry(launch, worker, current => ({ ...current, isActive: false, terminated: true }))
    }
    // A command the user typed in this member's conversation has the member
    // to itself: nothing else reaches it until the command's turn ends, or the
    // CLI would fold that message into the command's turn and its outcome
    // would never reach the lead.
    if (worker.commandTurnPending) continue
    const stop = worker.userStop
    const unread = await readUnreadMessages(worker.member.name, launch.plan.teamName)
    if (worker.userStop !== stop) continue
    // The command runs on the member's next idle turn, after what is ahead of
    // it in the inbox unless this pass holds that back anyway (a stopped team,
    // a member waiting on its dependencies, a stopped member without a lead).
    // It acts on this member's context and resumes nothing; what follows it
    // waits its turn.
    const commandAt = unread.findIndex(message => isUserCommand(message) && (!stop || afterBoundary(stop, message)))
    if (commandAt !== -1 && (commandAt === 0 || isHeldThisPass(worker, unread.slice(0, commandAt), leadAlive))) {
      if (!conversationService.hasSession(worker.sessionId)) {
        void migrationMaintenance.track(restartWorker(launch, worker, 'user'))
        continue
      }
      if (entry?.isActive) continue
      await deliverCommandToWorker(launch, worker, unread[commandAt]!, entry)
      continue
    }
    const messages = commandAt === -1 ? unread : unread.slice(0, commandAt)
    if (awaitingExplicitRetry(worker, messages)) continue
    if (stop && !hasResumeMessage(worker, messages)) continue
    // A member that waits on dependencies is started by its tasks, or by the
    // user writing to it. What the lead or a teammate sends it meanwhile (a
    // forwarded result, a broadcast) waits in its inbox and arrives with its
    // instructions; starting on such a message would undo the approved order.
    const held = worker.brief !== undefined && !messages.some(message => message.from === 'user' || isShutdownRequest(message.text))
    if (messages.length === 0 || held) {
      if (!leadAlive) continue
      snapshot ??= await readTaskDependencySnapshot(getCanonicalTeamTaskListId(launch.plan.teamName))
      if (worker.brief !== undefined) await startWhenReady(launch, worker, snapshot, messages)
      else await wakeForReadyTask(launch, worker, entry, snapshot)
      continue
    }
    if (!conversationService.hasSession(worker.sessionId)) {
      const fromUser = messages.some(message => message.from === 'user')
      // Without a lead nobody coordinates the restarted member; a direct user
      // message is the exception.
      if (!leadAlive && !fromUser) continue
      void migrationMaintenance.track(restartWorker(launch, worker, fromUser ? 'user' : 'message'))
      continue
    }
    if (entry.isActive && !worker.unstartedMail && !messages.some(message => isShutdownRequest(message.text))) continue
    if (worker.brief === null && !messages.every(message => isShutdownRequest(message.text))) {
      snapshot ??= await readTaskDependencySnapshot(getCanonicalTeamTaskListId(launch.plan.teamName))
    }
    await deliverToWorker(launch, worker, messages, snapshot?.tasks)
  }
}

function startSupervisor(launch: TeamLaunch): void {
  if (launch.timer || migrationMaintenance.isActive) return
  launch.timer = setInterval(() => {
    if (launch.supervising || launch.stopped || migrationMaintenance.isActive) return
    launch.supervising = true
    void migrationMaintenance.track(superviseLaunch(launch))
      .catch(error => { console.error('[TeamPlanRuntime] team supervision failed', error) })
      .finally(() => { launch.supervising = false })
  }, SUPERVISOR_INTERVAL_MS)
  launch.timer.unref?.()
}

// ── Lifecycle hooks ─────────────────────────────────────────────────────────

async function sendTeamSnapshot(parentId: string, teamName: string, createdAt: number): Promise<void> {
  await conversationService.requestControl(parentId, { subtype: 'team_runtime_snapshot', team_name: teamName, created_at: createdAt })
}

function sameApproval(plan: TeamPlanRecord, target: TeamPlanRecord): boolean {
  return plan.sessionId === target.sessionId && plan.teamName === target.teamName &&
    plan.incarnationId === target.incarnationId && plan.planId === target.planId &&
    plan.parentPlanId === target.parentPlanId &&
    plan.approvedSnapshot?.requestId === target.approvedSnapshot?.requestId &&
    plan.approvedSnapshot?.revision === target.approvedSnapshot?.revision
}

/** The user's Stop: every member stops now, nothing is lost, the next instruction resumes. */
function pauseLaunchesForLead(parentSessionId: string, interrupt?: TeamInterrupt): boolean {
  let paused = false
  const target = interrupt?.plan
  for (const admission of admitting.values()) {
    const { plan } = admission
    if (plan.sessionId !== parentSessionId || (target && !sameApproval(plan, target))) continue
    admission.cancelled = true
    interrupt?.cancelStartup(plan)
  }
  // An incremental plan also owns its already running ancestors, never a later addition.
  const ancestors = new Set<string>()
  let parent = target?.parentPlanId
  while (parent && !ancestors.has(parent)) {
    ancestors.add(parent)
    parent = launches.get(parent)?.plan.parentPlanId
  }
  for (const launch of launches.values()) {
    if (launch.parentId !== parentSessionId || launch.stopped) continue
    if (!launch.running) {
      if (!target || sameApproval(launch.plan, target)) {
        launch.stopped = true
        interrupt?.cancelStartup(launch.plan)
      }
      continue
    }
    if (target && !sameApproval(launch.plan, target) &&
        !(launch.plan.incarnationId === target.incarnationId && launch.plan.teamName === target.teamName &&
          ancestors.has(launch.plan.planId))) continue
    paused = true
    const at = Date.now()
    powerActivityClock.changed()
    const { incarnationId, planId, teamName } = launch.plan
    // A user instruction can already be admitted while its inbox write waits for a lock.
    const pending = interrupt ? teamService.pendingMemberMessageKeys(teamName) : []
    for (const worker of launch.workers.values()) {
      cancelAutoContinue(worker)
      worker.leadAfter = undefined
      if (interrupt) {
        worker.userStop = { version: 1, incarnationId, planId, sessionId: worker.sessionId, ...mailBoundary(teamName, worker, at, pending) }
        if (worker.userStop.keys === null) worker.frozen = true
      } else worker.frozen = true
      worker.wakeNotice = 'pending'
    }
    // No notice goes to the lead's mailbox: delivering it would start a lead
    // turn right after the user stopped everything. The user's next message
    // carries it instead (noteLeadUserMessage).
    const workers = [...launch.workers.values()].map(worker => ({ worker, stop: worker.userStop }))
    const record = async (exits?: PromiseSettledResult<void>[]) => {
      await mutateTeamFileAsync(teamName, team => {
        if (!ownsTeam(launch, team)) return
        for (const [index, { worker, stop }] of workers.entries()) {
          if (worker.userStop !== stop) continue
          const slot = team.members.findIndex(item => matchesWorker(worker, item))
          if (slot < 0) continue
          const entry = memberForUpdate(launch.plan, team.members[slot]!, stop)
          if (exits?.[index]?.status === 'fulfilled' && (!interrupt || !conversationService.hasSession(worker.sessionId))) {
            entry.isActive = false
            entry.terminated = true
          }
          team.members[slot] = entry
        }
      })
    }
    // Queue the boundary before signalling any process. The exit write also
    // retries a failed first write without claiming unconfirmed exits.
    const boundary = interrupt ? record().catch(error => console.warn('[TeamPlanRuntime] cannot record Stop before exit', error)) : undefined
    const exits = workers.map(({ worker }) => interrupt?.stopWorker(worker.sessionId, worker.member.id, planId))
    const operation = Promise.all([boundary, Promise.allSettled(exits)]).then(([, results]) => record(results))
    stoppingOperations.add(operation)
    const recorded = migrationMaintenance.track(operation).catch(error => console.error('[TeamPlanRuntime] cannot record the paused team', error))
      .finally(() => {
        stoppingOperations.delete(operation)
        powerActivityClock.changed()
      })
    interrupt?.trackPause(recorded)
  }
  return paused
}

/**
 * The user just sent the lead a message. After a Stop this is what allows the
 * lead to resume the team. And whether the team was stopped, members ran into
 * errors (a usage limit, billing, the network, a crash) or an app restart ended
 * them, the lead is told once which members are not running: they keep their
 * saved conversations and do nothing until messaged, so a lead told to
 * "continue" would otherwise wait for them, or redo their work. The lead decides from the user's words whether
 * they go on; nothing is said at the Stop or failure itself, which would start
 * a lead turn the user did not ask for. A launch that failed is reported the
 * same way, once per failure: the lead is not told when it happens and would
 * otherwise take the team it proposed for one that is running.
 */
export async function noteLeadUserMessage(parentSessionId: string, canContinue: () => boolean = () => true): Promise<void> {
  if (!canContinue()) return
  // Only join the startup hook. Looking up and rehydrating a running plan here
  // could bring back a team whose supervisor was deliberately retired.
  const recovery = leadRecoveries.get(parentSessionId)
  if (recovery) {
    await recovery
    if (!canContinue()) return
  }
  // Capture the user's turn before the first lookup can yield to a newer Stop.
  const teams = [...launches.values()].filter(launch => launch.parentId === parentSessionId && !launch.stopped)
  const stops = new Map<WorkerRuntime, UserStop | undefined>()
  const at = Date.now()
  for (const launch of teams) {
    for (const worker of launch.workers.values()) {
      stops.set(worker, worker.userStop)
      if (worker.userStop && !worker.leadAfter?.keys) worker.leadAfter = mailBoundary(launch.plan.teamName, worker, at)
    }
  }
  const canSend = () => canContinue() && teams.every(launch => !launch.stopped && launches.get(launch.plan.planId) === launch &&
    [...launch.workers.values()].every(worker => worker.userStop === stops.get(worker)))
  const plan = await findTeamPlanForSession(parentSessionId).catch(() => null)
  if (!canSend()) return
  if (plan?.state === 'launch_failed' && !failedLaunchesNoticed.has(`${plan.planId}:${plan.revision}`)) {
    const notice = `${plan.planId}:${plan.revision}`
    failedLaunchesNoticed.add(notice)
    const error = plan.launch?.error?.trim()
    const failure = error && error.length > LAUNCH_ERROR_NOTICE_CHARS ? `${error.slice(0, LAUNCH_ERROR_NOTICE_CHARS)}…` : error
    const sent = await conversationService.sendMessage(
      parentSessionId, teamLaunchFailedNotice(plan.teamName, !!plan.parentPlanId, failure), undefined,
      { synthetic: true, requireConnected: true, canSend },
    )
    if (!sent) failedLaunchesNoticed.delete(notice)
  }
  for (const launch of teams) {
    if (!canSend()) return
    const pending = (worker: WorkerRuntime) => worker.released && !worker.frozen && worker.wakeNotice === 'pending'
    if (![...launch.workers.values()].some(pending)) continue
    const snapshot = await readTaskDependencySnapshot(getCanonicalTeamTaskListId(launch.plan.teamName))
    if (!canSend()) return
    const waiting = [...launch.workers.values()].filter(pending)
    if (waiting.length === 0) continue
    const notice = Symbol('worker wake notice')
    for (const worker of waiting) worker.wakeNotice = notice
    const stoppedByUser = waiting.some(worker => worker.userStop)
    const stoppedByRestart = !stoppedByUser && waiting.every(worker => worker.stoppedByRestart && !worker.failure)
    const { tasks, completedIds } = snapshot
    const lines = waiting.map(worker => {
      const open = tasks.filter(task => task.owner === worker.member.name && task.status !== 'completed')
      const label = worker.failure ? `${worker.member.name} (stopped on an error: ${worker.failure})`
        : worker.stoppedByRestart && !stoppedByRestart ? `${worker.member.name} (stopped when the app restarted)` : worker.member.name
      // A member whose start failed is reported like any other failure.
      if (worker.brief !== undefined && !worker.failure) {
        if (!snapshot.complete) return `- ${label}: not started yet; task dependencies could not be verified`
        const ready = readyTasksOf(worker.member.name, snapshot)
        const blockers = [...new Set(open.flatMap(task => task.blockedBy.filter(id => !completedIds.has(id))))]
        if (ready.length > 0) return `- ${label}: not started yet; ${ready.map(task => `#${task.id} ${task.subject}`).join('; ')} is ready for it, so message it to start`
        if (blockers.length > 0) return `- ${label}: not started yet; it starts by itself once ${blockers.map(id => `#${id}`).join(', ')} ${blockers.length === 1 ? 'is' : 'are'} completed, and messages to it wait until then`
        return `- ${label}: not started yet; no unfinished task`
      }
      return open.length > 0
        ? `- ${label}: ${open.map(task => `#${task.id} ${task.subject} (${task.status})`).join('; ')}`
        : `- ${label}: no unfinished task`
    })
    const sent = await conversationService.sendMessage(
      parentSessionId,
      teamStoppedNotice(launch.plan.teamName, stoppedByUser ? 'user' : stoppedByRestart ? 'restart' : 'error', lines),
      undefined,
      {
        synthetic: true,
        requireConnected: true,
        canSend: () => canSend() && waiting.every(worker => !worker.frozen && worker.wakeNotice === notice),
      },
    )
    // A throw can follow an accepted write. Only an explicit refusal allows
    // another attempt, and a newer Stop or a resumed worker owns its own state.
    for (const worker of waiting) {
      if (worker.wakeNotice !== notice) continue
      worker.wakeNotice = sent ? undefined : 'pending'
      if (sent) worker.stoppedByRestart = false
    }
  }
}

let hooksInstalled = false
function ensureRuntimeHooks(): void {
  if (hooksInstalled) return
  hooksInstalled = true
  conversationService.addTeamRuntimeListener({
    leadInterrupted: pauseLaunchesForLead,
    sessionStarted: (sessionId, { isTeamWorker }) => {
      // A lead that restarted (provider/permission change, crash, reopen, app
      // restart) lost its in-memory roster; give it back so it can keep
      // coordinating, re-owning the team first if the server restarted.
      const ownedLaunch = () => [...launches.values()].find(item => item.parentId === sessionId && item.running && !item.stopped)
      // Workers never lead a team; skip the disk scan a re-own needs.
      if (!ownedLaunch() && isTeamWorker) return
      if (leadRecoveries.has(sessionId)) return
      void migrationMaintenance.track((async () => {
        if (!ownedLaunch()) {
          const recovery = rehydrateTeamPlanRuntimesForSession(sessionId)
          leadRecoveries.set(sessionId, recovery)
          try {
            await recovery
          } finally {
            leadRecoveries.delete(sessionId)
          }
        }
        const launch = ownedLaunch()
        if (launch) await sendTeamSnapshot(sessionId, launch.plan.teamName, launch.createdAt)
      })()).catch(error => console.error('[TeamPlanRuntime] cannot restore the team after a lead start', error))
    },
  })
}

// ── Public lifecycle ────────────────────────────────────────────────────────

const controlOperations = new Map<string, Promise<unknown>>()

function controlledWorkers(plan: TeamPlanRecord) {
  return [...launches.values()]
    .filter(launch => launch.running && !launch.stopped && launch.plan.incarnationId === plan.incarnationId)
    .flatMap(launch => [...launch.workers.values()].map(worker => ({ launch, worker })))
}

export function teamRuntimeView(plan: TeamPlanRecord) {
  const team = readTeamFile(plan.teamName)
  if (!team || incarnationOf(team) !== plan.incarnationId) return undefined
  const current = runtimeControl(team)
  const workers = controlledWorkers(plan)
  if (!workers.length) return undefined
  // A failed start can reach disk before applyTeamControl can accept another action.
  const restarting = workers.some(({ worker }) => worker.starting)
  const active = restarting || controlOperations.has(plan.incarnationId)
  const members = workers.flatMap(({ worker }) => {
    const raw = team.members.find(item => matchesWorker(worker, item))
    if (!raw) return []
    const entry = memberControl(raw)
    const live = conversationService.hasSession(worker.sessionId)
    const requestIds = live ? approvalIds(worker.sessionId) : entry.approvalIds ?? []
    const state = requestIds.length ? 'waiting_approval' : heldState(entry) ??
      (worker.starting ? 'resuming' : !live ? 'stopped' : entry.isActive ? 'running' : 'idle')
    return [{
      id: worker.member.id, sessionId: worker.sessionId, name: worker.member.name,
      runtime: worker.member.runtime, state, requestIds,
      selectable: !restarting && !live && !entry.mailDelivery && (state === 'start_failed' || state === 'paused'),
      startedAt: entry.startedAt, finishedAt: entry.finishedAt,
    }]
  })
  const state = restarting ? 'resuming' : current?.state ?? 'running'
  const needsReview = state === 'running' && members.some(member => member.selectable || member.state === 'unknown')
  const interrupted = !active && (state === 'pausing' || state === 'resuming')
  return {
    revision: current?.revision ?? 0,
    state: interrupted || needsReview ? 'partial' : state,
    members,
  }
}

function requireTeamOwner(plan: TeamPlanRecord) {
  const team = readTeamFile(plan.teamName)
  if (!team || incarnationOf(team) !== plan.incarnationId || team.leadSessionId !== plan.sessionId) {
    throw new TeamPlanError('Team identity changed during control')
  }
  return team
}

type ControlledWorker = ReturnType<typeof controlledWorkers>[number]
type SelectedWorker = ControlledWorker & {
  previousHold: 'paused' | 'start_failed'
  change?: Awaited<ReturnType<typeof resolveMemberRuntime>>
}

async function resumeSelectedWorker({ launch, worker, previousHold, change }: SelectedWorker) {
  const previous = worker.member
  const needsStart = previousHold === 'start_failed'
  const userStop = worker.userStop
  let started = false
  try {
    if (needsStart) {
      started = await restartWorker(launch, worker, 'resume', { ...previous, ...change })
      if (!started) {
        await updateWorkerEntry(launch, worker, entry => ({
          ...entry, hold: entry.hold === 'start_failed' ? 'start_failed' : 'unknown', finishedAt: Date.now(),
        }))
        return
      }
    }
    await withTaskListLifecycleLock(getCanonicalTeamTaskListId(launch.plan.teamName), async () => {
      if (!ownsWorker(launch, worker) || worker.userStop !== userStop || (started && !conversationService.hasSession(worker.sessionId))) {
        throw new TeamPlanError('Member identity changed during recovery')
      }
      if (change) {
        launch.plan = await setRunningMemberRuntime(launch.plan.teamName, launch.plan.planId, previous.id, change.runtime, change.providerName)
      }
      const recorded = await updateWorkerEntry(launch, worker, entry => ({
        ...entry, hold: undefined, userStop: undefined, finishedAt: Date.now(),
        ...(change ? {
          model: change.runtime.modelId, providerId: change.runtime.providerId,
          effortLevel: change.runtime.effortLevel, providerName: change.providerName,
        } : {}),
      }))
      if (!recorded) throw new TeamPlanError('Could not confirm the member recovery')
    })
    if (worker.userStop !== userStop || !ownsWorker(launch, worker)) throw new TeamPlanError('Member was stopped during recovery')
    if (change) worker.member = { ...previous, ...change }
    worker.frozen = false
    worker.wakeNotice = undefined
    worker.restartsExhausted = false
    worker.userStop = undefined
    worker.leadAfter = undefined
  } catch (error) {
    if (started) await stopWorkerProcess(launch, worker)
    await updateWorkerEntry(launch, worker, entry => ({
      ...entry, hold: 'unknown', isActive: false, terminated: true,
      lastError: firstLine(String(error)), finishedAt: Date.now(),
    }))
    throw error
  }
}

async function applyTeamControl(plan: TeamPlanRecord, kind: 'pause' | 'resume', action: TeamRuntimeAction, fingerprint: string) {
  const workers = controlledWorkers(plan)
  const selected = new Map<string, SelectedWorker>()
  const team = requireTeamOwner(plan)
  if (!workers.length || workers.some(({ worker }) => worker.changePending || worker.starting)) {
    throw new TeamPlanError('Team members are changing, refresh before continuing')
  }
  for (const choice of action.members ?? []) {
    const target = workers.find(({ worker }) => worker.sessionId === choice.sessionId && worker.member.id === choice.id)
    const raw = team.members.find(entry => entry.sessionId === choice.sessionId)
    if (!target || !raw || selected.has(choice.sessionId)) throw new TeamPlanError('Invalid team member selection')
    const entry = memberControl(raw)
    const hold = heldState(entry)
    if (!target.worker.frozen || entry.mailDelivery || conversationService.hasSession(choice.sessionId) ||
        (hold !== 'paused' && hold !== 'start_failed')) throw new TeamPlanError('Member cannot safely continue')
    let change: SelectedWorker['change']
    if (choice.runtime) {
      try { change = await resolveMemberRuntime({ ...target.worker.member, runtime: choice.runtime }) }
      catch (error) { throw new TeamPlanError(error instanceof Error ? error.message : String(error), 400) }
    }
    selected.set(choice.sessionId, { ...target, previousHold: hold, change })
  }
  const listId = getCanonicalTeamTaskListId(plan.teamName)
  const revision = action.controlRevision + 1
  const state = kind === 'pause' ? 'pausing' : 'resuming'
  const control: RuntimeControl = { ...runtimeControl(team), version: 1, state, revision, requestId: action.requestId, fingerprint }
  const targets = kind === 'pause' ? workers : [...selected.values()]
  const sessions = new Set(targets.map(({ worker }) => worker.sessionId))
  await withTaskListLifecycleLock(listId, async () => {
    const latest = await readTeamPlan(plan.teamName)
    if (latest?.state !== 'running' || latest.planId !== plan.planId || latest.revision !== action.expectedRevision) {
      throw new TeamPlanError('Plan changed, refresh before continuing')
    }
    const tasks = await listTasks(listId)
    await mutateTeamFileAsync(plan.teamName, current => {
      if (incarnationOf(current) !== plan.incarnationId || (runtimeControl(current)?.revision ?? 0) !== action.controlRevision ||
          targets.some(({ launch, worker }) => !ownsTeam(launch, current) || worker.starting || worker.changePending ||
            !current.members.some(entry => matchesWorker(worker, entry)))) {
        throw new TeamPlanError('Team changed, refresh before continuing')
      }
      const members = current.members.map(raw => {
        if (!raw.sessionId || !sessions.has(raw.sessionId)) return raw
        const entry = memberControl(raw)
        const ids = conversationService.hasSession(raw.sessionId) ? approvalIds(raw.sessionId) : entry.approvalIds ?? []
        const completed = finishedAllTasks(entry.name, tasks)
        const prior = heldState(entry)
        if (kind === 'resume') {
          if (conversationService.hasSession(raw.sessionId) || completed || ids.length || entry.mailDelivery || selected.get(raw.sessionId)?.previousHold !== prior) {
            throw new TeamPlanError('Member work or approval status changed')
          }
          return { ...entry, hold: 'resuming', startedAt: Date.now(), finishedAt: undefined }
        }
        const hold = ids.length ? 'waiting_approval' : completed ? 'completed' :
          prior === 'unknown' || prior === 'resuming' ? 'unknown' : prior === 'start_failed' ? 'start_failed' : 'paused'
        return { ...entry, hold, approvalIds: ids.length ? ids : undefined, autoRetry: undefined }
      })
      for (const { worker } of targets) {
        worker.frozen = true
        cancelAutoContinue(worker)
      }
      return { ...current, runtimeControl: control, members }
    })
  })
  // Do not hold the lifecycle lock while waiting for another process.
  const operations: Promise<unknown>[] = []
  const failedStops = new Map<string, unknown>()
  if (kind === 'pause') {
    if (conversationService.hasSession(plan.sessionId)) {
      operations.push(conversationService.requestControl(plan.sessionId, { subtype: 'team_plan_pause' }, 10_000,
        undefined, () => workers.every(({ launch, worker }) => ownsWorker(launch, worker))))
    }
    for (const { launch, worker } of targets) {
      operations.push(stopWorkerProcess(launch, worker).catch(error => {
        failedStops.set(worker.sessionId, error)
        throw error
      }))
    }
  } else {
    for (const target of selected.values()) operations.push(resumeSelectedWorker(target))
  }
  const results = await Promise.allSettled(operations)
  const failed = results.some(result => result.status === 'rejected')
  await withTaskListLifecycleLock(listId, async () => {
    await mutateTeamFileAsync(plan.teamName, current => {
      if (incarnationOf(current) !== plan.incarnationId || runtimeControl(current)?.fingerprint !== fingerprint) {
        throw new TeamPlanError('Team changed while applying control')
      }
      const members = current.members.map(raw => {
        if (kind !== 'pause' || !raw.sessionId || !sessions.has(raw.sessionId)) return raw
        if (failedStops.has(raw.sessionId) || conversationService.hasSession(raw.sessionId)) {
          const error = failedStops.get(raw.sessionId)
          const entry = memberControl(raw)
          const target = targets.find(({ worker }) => matchesWorker(worker, entry))
          if (target && entry.hold === 'paused' && !entry.mailDelivery && !entry.approvalIds?.length &&
              error instanceof ProcessExitUnconfirmedError && error.sessionId === raw.sessionId) {
            target.worker.pendingPauseExit = true
          }
          return { ...raw, hold: 'unknown' }
        }
        return { ...raw, isActive: false, terminated: true }
      })
      const held = members.some(member => {
        const hold = memberControl(member).hold
        return hold && hold !== 'completed'
      })
      const stillRunning = kind === 'pause' && targets.some(({ worker }) => conversationService.hasSession(worker.sessionId))
      control.state = failed || stillRunning ? 'partial' : kind === 'pause' ? 'paused' : held ? 'partial' : 'running'
      return { ...current, members, runtimeControl: control }
    })
  })
  powerActivityClock.changed()
}

async function interruptedMembers(plan: TeamPlanRecord, team: TeamFile) {
  if (controlledWorkers(plan).length) throw new TeamPlanError('Team members are still active')
  const plans = [plan, ...await archivedRunningPlans(plan)]
  if (plan.parentPlanId && !plans.some(item => item.planId === plan.parentPlanId)) {
    throw new TeamPlanError('Parent team plan is missing')
  }
  const sessions = new Set<string>()
  const members = team.members.filter(entry => entry.agentId !== team.leadAgentId)
  const byName = new Map(members.map(entry => [entry.name, entry]))
  if (byName.size !== members.length) throw new TeamPlanError('Team roster changed')
  for (const entry of members) {
    if (!isValidTeamMemberName(entry.name) || !entry.sessionId || entry.sessionId === plan.sessionId || sessions.has(entry.sessionId) ||
        conversationService.hasSession(entry.sessionId)) throw new TeamPlanError('Team member session is ambiguous or active')
    sessions.add(entry.sessionId)
    memberControl(entry)
  }
  const memberIds = new Map<string, string>()
  for (const item of plans) {
    const approved = item.approvedSnapshot?.members
    if (!approved?.length) throw new TeamPlanError('Missing approved team plan')
    for (const member of approved) {
      const expected = item.launch?.memberIds?.[member.id]
      const entry = byName.get(member.name)
      if (!entry?.sessionId || entry.backendType !== 'process' ||
          (expected !== undefined && entry.sessionId !== expected) ||
          (entry.planMemberId !== member.id && (entry.planMemberId !== undefined || !expected))) {
        throw new TeamPlanError('Approved member is missing or changed')
      }
      byName.delete(member.name)
      if (item === plan) memberIds.set(member.id, entry.sessionId)
    }
  }
  if (byName.size) throw new TeamPlanError('Unexpected team member')
  return Object.fromEntries(memberIds)
}

async function recoverPausedPlan(teamName: string, action: TeamPlanAction) {
  const original = await readTeamPlan(teamName)
  if (!original || original.teamName !== teamName || original.planId !== action.planId ||
      original.sessionId !== action.sessionId || original.incarnationId !== action.incarnationId ||
      original.pendingEnd !== undefined) throw new TeamPlanError('Team identity changed or cleanup is pending')
  const fingerprint = createHash('sha256').update(JSON.stringify(['recover', action])).digest('hex')
  const prior = runtimeControl(requireTeamOwner(original))
  const replay = prior?.requestId === action.requestId && prior.fingerprint === fingerprint
  if (prior?.requestId === action.requestId && !replay) throw new TeamPlanError('Team control request changed')
  let plan = original
  if (original.state === 'interrupted') {
    plan = await mutateTeamPlan(teamName, action, async current => {
      const team = requireTeamOwner(current)
      const memberIds = await interruptedMembers(current, team)
      const previous = runtimeControl(team)
      const tasks = await listTasks(getCanonicalTeamTaskListId(teamName))
      const repaired = new Set<string>()
      for (const entry of team.members) {
        if (entry.agentId === team.leadAgentId) continue
        const delivery = memberControl(entry).mailDelivery
        const receipt = await reconcileMailbox(teamName, entry.name, delivery)
        if (receipt.uncertain || !receipt.keys.size) continue
        if (!await markMessagesAsReadByPredicate(entry.name, message => receipt.keys.has(receiptKey(message)), teamName)) {
          throw new TeamPlanError('Could not confirm member mail receipts')
        }
        repaired.add(entry.name)
      }
      await mutateTeamFileAsync(teamName, latest => {
        if (incarnationOf(latest) !== current.incarnationId || latest.leadAgentId !== team.leadAgentId ||
            !isDeepStrictEqual(latest.members, team.members) || !isDeepStrictEqual(runtimeControl(latest), previous)) {
          throw new TeamPlanError('Team changed during recovery')
        }
        const members = latest.members.map(raw => {
          if (raw.agentId === latest.leadAgentId) return raw
          const entry = memberControl(raw)
          if (repaired.has(entry.name)) {
            if (entry.mailDelivery?.brief) delete entry.awaitingDependencies
            delete entry.mailDelivery
          }
          const state = heldState(entry)
          const hold = state === 'resuming' ? 'unknown' : state ?? (finishedAllTasks(entry.name, tasks) ? 'completed' : 'paused')
          return { ...entry, hold, isActive: false, terminated: true }
        })
        const control: RuntimeControl = {
          ...previous, version: 1, revision: replay && previous ? previous.revision : (previous?.revision ?? 0) + 1,
          state: 'paused', requestId: action.requestId, fingerprint,
        }
        return { ...latest, members, runtimeControl: control }
      })
      return { ...current, state: 'running', launch: { ...current.launch, status: 'running', error: undefined, memberIds } }
    })
  } else if (!replay || original.state !== 'running' || original.revision !== action.expectedRevision + 1) {
    throw new TeamPlanError('Only an interrupted team can be recovered')
  }
  if (!await rehydrateTeamPlanRuntimesForSession(plan.sessionId, plan.planId) || !isTeamPlanRuntimeActive(plan.planId)) {
    throw new TeamPlanError('Team supervisor could not be restored')
  }
  return { plan, control: teamRuntimeView(plan) }
}

async function withTeamControl<Result>(incarnationId: string, apply: () => Promise<Result>) {
  if (controlOperations.has(incarnationId)) throw new TeamPlanError('Team control is already in progress')
  const operation = apply()
  controlOperations.set(incarnationId, operation)
  powerActivityClock.changed()
  try { return await migrationMaintenance.track(operation) }
  finally {
    controlOperations.delete(incarnationId)
    powerActivityClock.changed()
  }
}

export async function recoverInterruptedTeam(teamName: string, action: TeamPlanAction) {
  migrationMaintenance.assertAvailable()
  return withTeamControl(action.incarnationId, () => recoverPausedPlan(teamName, action))
}

export async function controlTeamRuntime(teamName: string, kind: 'pause' | 'resume', action: TeamRuntimeAction) {
  migrationMaintenance.assertAvailable()
  const plan = await readTeamPlan(teamName)
  if (!plan || plan.state !== 'running' || plan.teamName !== teamName || plan.sessionId !== action.sessionId ||
      plan.planId !== action.planId || plan.incarnationId !== action.incarnationId) throw new TeamPlanError('Team identity changed')
  const current = runtimeControl(requireTeamOwner(plan))
  const fingerprint = createHash('sha256').update(JSON.stringify([kind, action])).digest('hex')
  const replay = current?.requestId === action.requestId
  if (replay ? current.fingerprint !== fingerprint :
    plan.revision !== action.expectedRevision || (current?.revision ?? 0) !== action.controlRevision) {
    throw new TeamPlanError('Team control changed, refresh before continuing')
  }
  await withTeamControl(plan.incarnationId, async () => {
    await rehydrateTeamPlanRuntimesForSession(plan.sessionId)
    if (!replay) await applyTeamControl(plan, kind, action, fingerprint)
  })
  const latest = await readTeamPlan(teamName)
  if (!latest || latest.incarnationId !== plan.incarnationId || latest.planId !== plan.planId) throw new TeamPlanError('Team identity changed')
  return { plan: latest, control: teamRuntimeView(latest) }
}

export type TeamMemberRuntimeChange = {
  providerId: string | null
  modelId: string
  effortLevel?: string
  incarnationId?: string
  sessionId?: string
}

/**
 * The user switched a running member to another model from its conversation.
 * The change is recorded where a restart rebuilds the member from, and applied
 * to the live process: a model on the same provider switches in place (the
 * same control a start sends); another provider or effort needs the process
 * environment rebuilt, so an idle member restarts from its own transcript and
 * a busy one is refused rather than cut off mid-turn.
 */
export async function changeTeamMemberRuntime(teamName: string, agentId: string, change: TeamMemberRuntimeChange): Promise<{ agentId: string; name: string; model: string; providerId: string | null; providerName: string }> {
  migrationMaintenance.assertAvailable()
  const name = agentId.includes('@') ? agentId.slice(0, agentId.lastIndexOf('@')) : agentId
  if (agentId !== name && agentId !== `${name}@${teamName}`) throw new TeamPlanError('Member belongs to another team')
  let launch: TeamLaunch | undefined
  let worker: WorkerRuntime | undefined
  for (const candidate of launches.values()) {
    if (candidate.stopped || !candidate.running || candidate.plan.teamName !== teamName) continue
    const match = [...candidate.workers.values()].find(item => item.member.name === name)
    if (match) { launch = candidate; worker = match }
  }
  if (!launch || !worker) throw new TeamPlanError(`${name} is not a member of a running team`, 404)
  if ((change.incarnationId !== undefined && change.incarnationId !== launch.plan.incarnationId) ||
      (change.sessionId !== undefined && change.sessionId !== worker.sessionId)) throw new TeamPlanError('Member identity changed')
  if (worker.changePending || controlOperations.has(launch.plan.incarnationId)) throw new TeamPlanError('Member control is already in progress')
  worker.changePending = true
  try {
    return await migrationMaintenance.track(trackWorkerPowerOperation(worker, () => applyMemberChange(launch, worker, agentId, change)))
  } finally {
    worker.changePending = false
  }
}

async function applyMemberChange(launch: TeamLaunch, worker: WorkerRuntime, agentId: string, change: TeamMemberRuntimeChange) {
  const { teamName } = launch.plan
  const { name } = worker.member
  const userStop = worker.userStop
  const editable = () => {
    const team = readTeamFile(teamName)
    if (!ownsTeam(launch, team) || worker.userStop !== userStop || worker.starting || worker.frozen || worker.uncertainDelivery ||
        worker.pendingAcknowledgement || worker.autoContinueTimer || approvalIds(worker.sessionId).length) return
    const entry = team.members.find(item => item.sessionId === worker.sessionId && item.name === name)
    if (!entry) return
    const saved = memberControl(entry)
    if (!heldState(saved) && !saved.mailDelivery && !saved.autoRetry) return saved
  }
  if (!editable()) throw new TeamPlanError('Member cannot change models in the current state')
  const previous = worker.member.runtime
  const requested = { ...previous, providerId: change.providerId ?? CLAUDE_OFFICIAL_PROVIDER_ID, modelId: change.modelId.trim() }
  if (change.effortLevel === undefined) delete requested.effortLevel
  else requested.effortLevel = change.effortLevel
  let resolved: Awaited<ReturnType<typeof resolveMemberRuntime>>
  try {
    resolved = await resolveMemberRuntime({ ...worker.member, runtime: requested })
  } catch (error) {
    throw new TeamPlanError(error instanceof Error ? error.message : String(error), 400)
  }
  const providerChanged = resolved.runtime.providerId !== previous.providerId
  const inPlace = !providerChanged && resolved.runtime.effortLevel === previous.effortLevel
  const running = conversationService.hasSession(worker.sessionId)
  const entry = editable()
  if (!entry) throw new TeamPlanError('Member changed while validating the model')
  if (running && !inPlace && entry.isActive) throw new TeamPlanError(`${name} is working; change its ${providerChanged ? 'provider' : 'reasoning effort'} once it is idle`)
  // The live process switches first, so a switch it refuses changes nothing.
  if (running && inPlace) {
    try {
      await conversationService.requestControl(worker.sessionId, { subtype: 'set_model', model: resolved.runtime.modelId }, 30_000, undefined, () => !!editable())
    } catch (error) {
      throw new TeamPlanError(`Could not switch ${name} to ${resolved.runtime.modelId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (running && !inPlace) {
    await stopWorkerProcess(launch, worker)
    if (!editable() || !await restartWorker(launch, worker, 'change', { ...worker.member, ...resolved })) {
      const failure = readTeamFile(teamName)?.members.find(item => item.sessionId === worker.sessionId)?.lastError
      throw new TeamPlanError(`${name} could not start on ${resolved.providerName}${typeof failure === 'string' ? ` (${failure})` : ''}; it keeps its previous model`)
    }
  }
  try {
    const { runtime, providerName } = resolved
    await withTaskListLifecycleLock(getCanonicalTeamTaskListId(teamName), async () => {
      if (!editable()) throw new TeamPlanError('Member changed while applying the model')
      launch.plan = await setRunningMemberRuntime(teamName, launch.plan.planId, worker.member.id, runtime, providerName)
      const recorded = await updateWorkerEntry(launch, worker, current => ({
        ...current, model: runtime.modelId, providerId: runtime.providerId, providerName, effortLevel: runtime.effortLevel,
      }))
      if (!recorded) throw new TeamPlanError('Member model could not be confirmed')
    })
    worker.member = { ...worker.member, ...resolved }
  } catch (error) {
    worker.frozen = true
    await updateWorkerEntry(launch, worker, current => ({ ...current, hold: 'unknown', lastError: firstLine(String(error)) }))
    throw error
  }
  const providerId = resolved.runtime.providerId === CLAUDE_OFFICIAL_PROVIDER_ID ? null : resolved.runtime.providerId
  return { agentId, name, model: resolved.runtime.modelId, providerId, providerName: resolved.providerName }
}

function stopWorkerProcess(launch: TeamLaunch, worker: WorkerRuntime, timeoutMs?: number): Promise<void> {
  return conversationService.stopSessionAndWait(worker.sessionId, timeoutMs, {
    requireExit: true, keepTeamWorkers: true,
    worker: { parentSessionId: launch.parentId, planId: launch.plan.planId, memberId: worker.member.id },
  })
}

export function stopTeamPlanRuntime(planId: string, expected?: TeamPlanRecord): Promise<void> {
  const launch = launches.get(planId)
  if (!launch) return Promise.resolve()
  if (expected && !sameApproval(launch.plan, expected)) {
    return Promise.reject(new TeamPlanError('Team launch changed during shutdown'))
  }
  if (launch.stopping) return launch.stopping
  const operation = stopTeamPlanRuntimeOnce(launch)
  launch.stopping = operation
  stoppingOperations.add(operation)
  void operation.finally(() => {
    launch.stopping = undefined
    stoppingOperations.delete(operation)
    powerActivityClock.changed()
  }).catch(() => {})
  return operation
}

async function stopTeamPlanRuntimeOnce(launch: TeamLaunch): Promise<void> {
  launch.stopped = true
  powerActivityClock.changed()
  if (launch.timer) clearInterval(launch.timer)
  for (const worker of launch.workers.values()) cancelAutoContinue(worker)
  // Keep ownership on failure so a repeated end must check the same processes.
  const exits = await Promise.allSettled([...launch.workers.values()].map(worker => stopWorkerProcess(launch, worker)))
  const failed = exits.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
  const plan = launch.plan
  if (launches.get(plan.planId) !== launch) throw new TeamPlanError('Team launch changed during shutdown')
  launches.delete(plan.planId)
  const listId = getCanonicalTeamTaskListId(plan.teamName)
  await withTaskListLifecycleLock(listId, async () => {
    const team = readTeamFile(plan.teamName)
    if (!team || incarnationOf(team) !== plan.incarnationId) return
    await mutateTeamFileAsync(plan.teamName, current => {
      if (incarnationOf(current) !== plan.incarnationId) return
      current.members = current.members.flatMap(member => {
        if (!member.sessionId || !launch.children.includes(member.sessionId)) return [member]
        return launch.released ? [{ ...member, isActive: false, terminated: true }] : []
      })
    })
    if (launch.released) {
      for (const task of await listTasks(listId)) {
        if (task.metadata?.teamPlanId === plan.planId && task.status === 'in_progress') {
          requireTeamOwner(plan)
          await updateTask(listId, task.id, { metadata: { ...task.metadata, teamRuntimeInterrupted: true } })
        }
      }
      return
    }
    // Nothing started, so the team goes back to how it was before approval.
    // Tasks left behind read as work in progress, and a plan revised before it
    // is approved again would leave them unfinished for good.
    for (const id of launch.createdTaskIds) {
      requireTeamOwner(plan)
      await deleteTask(listId, id)
        .catch(error => console.error(`[TeamPlanRuntime] cannot take back task #${id} of a launch that did not start`, error))
    }
  })
}

export async function launchTeamPlanRuntime(plan: TeamPlanRecord): Promise<{ memberIds: Record<string, string> }> {
  migrationMaintenance.assertAvailable()
  const approved = plan.approvedSnapshot
  if (!approved || approved.revision !== plan.revision - 1 || plan.state !== 'launching') throw new Error('Team plan is not approved for launch')
  ensureRuntimeHooks()
  if (admitting.has(plan.planId)) throw new Error('Team plan already has a launch in progress')
  const admission = { plan, cancelled: false }
  admitting.set(plan.planId, admission)
  try {
    await conversationService.waitForTeamWorkersStopped(plan.sessionId)
    const durable = await readTeamPlan(plan.teamName)
    if (admission.cancelled || !durable || !sameApproval(durable, plan) ||
        durable.state !== 'launching' || durable.revision !== plan.revision) {
      throw new Error('Team launch authorization has been revoked')
    }
  } finally {
    admitting.delete(plan.planId)
  }
  if (launches.has(plan.planId)) throw new Error('Team plan already has a launch in progress')
  if (!conversationService.hasSession(plan.sessionId)) throw new Error('Team leader must be connected before launching')
  const members = approved.members
  const launch: TeamLaunch = {
    parentId: plan.sessionId, plan, createdAt: 0, released: false, running: false, children: [], workers: new Map(),
    supervising: false, stopped: false, permissionMode: conversationService.getSessionPermissionMode(plan.sessionId), createdTaskIds: [],
  }
  launches.set(plan.planId, launch)
  powerActivityClock.changed()
  const memberIds: Record<string, string> = {}
  let taskMapping: Record<string, string> = {}
  let executionStarted = false
  try {
    await withTaskListLifecycleLock(getCanonicalTeamTaskListId(plan.teamName), async () => {
      const team = readTeamFile(plan.teamName)
      if (!team || team.leadSessionId !== plan.sessionId || incarnationOf(team) !== plan.incarnationId) throw new Error('Team generation no longer exists')
      team.reviewRequired = true
      launch.createdAt = team.createdAt
      await writeTeamFileAsync(plan.teamName, team)
    })
    taskMapping = await withTaskListLifecycleLock(getCanonicalTeamTaskListId(plan.teamName), () =>
      materializeTasks(plan, launch.createdTaskIds))
    // Every member's process starts now, but one whose tasks all wait on other
    // tasks gets its instructions only once one of them is ready. Handing them
    // out at once let members start before the work they depend on existed.
    const startingTasks = await readTaskDependencySnapshot(getCanonicalTeamTaskListId(plan.teamName))
    const waiting = new Set(members.filter(member => {
      const assigned = approved.tasks.filter(task => task.ownerId === member.id).map(task => taskMapping[task.id]!)
      return waitsForDependencies(member.name, startingTasks, assigned)
    }).map(member => member.id))
    await startTeamWorkersBarrier(members, async member => {
      if (launch.stopped || !conversationService.hasSession(plan.sessionId)) throw new Error('Team launch cancelled')
      const id = randomUUID()
      launch.children.push(id)
      memberIds[member.id] = id
      const worker: WorkerRuntime = { member, sessionId: id, released: false, autoContinueAttempts: 0, restartHistory: [], restartsExhausted: false, wokenForTaskIds: new Set() }
      launch.workers.set(member.id, worker)
      // Which of possibly many members failed is what the user needs first.
      await startWorkerProcess(launch, worker, false).catch(error => {
        throw new Error(`${member.name} did not start: ${error instanceof Error ? error.message : String(error)}`)
      })
      return id
    }, async (member, id) => {
      if (launch.stopped || !conversationService.hasSession(plan.sessionId)) throw new Error('Team launch cancelled')
      // All processes are ready by the time the first release is reached.
      if (member === members[0]) {
        await withTaskListLifecycleLock(getCanonicalTeamTaskListId(plan.teamName), async () => {
          const team = readTeamFile(plan.teamName)
          if (!ownsTeam(launch, team)) throw new Error('Team generation changed during launch')
          for (const entry of members) {
            if (team.members.some(old => old.name === entry.name)) throw new Error(`Member already exists: ${entry.name}`)
            team.members.push({ agentId: `${entry.name}@${plan.teamName}`, name: entry.name, agentType: entry.agentType,
              model: entry.runtime.modelId, providerId: entry.runtime.providerId, providerName: typeof entry.providerName === 'string' ? entry.providerName : undefined, effortLevel: entry.runtime.effortLevel,
              planMemberId: entry.id, joinedAt: Date.now(), tmuxPaneId: '', cwd: plan.workDir, subscriptions: [],
              sessionId: memberIds[entry.id], backendType: 'process',
              ...(waiting.has(entry.id) ? { isActive: false, awaitingDependencies: true } : { isActive: true }) })
          }
          await writeTeamFileAsync(plan.teamName, team)
        })
        await sendTeamSnapshot(plan.sessionId, plan.teamName, launch.createdAt).catch(error => {
          throw new Error(`The team lead did not take over the team: ${error instanceof Error ? error.message : String(error)}`)
        })
      }
      const brief = memberBrief(member, members, approved.tasks, taskMapping)
      await withTaskListLifecycleLock(getCanonicalTeamTaskListId(plan.teamName), async lease => {
        const latest = await readTeamPlan(plan.teamName)
        lease.assertHeld()
        if (launch.stopped || !latest || latest.planId !== plan.planId || latest.incarnationId !== plan.incarnationId || latest.state !== 'launching' || latest.revision !== plan.revision || latest.approvedSnapshot?.requestId !== approved.requestId) throw new Error('Team launch authorization has been revoked')
        executionStarted = true
        launch.released = true
        const worker = launch.workers.get(member.id)
        if (waiting.has(member.id)) {
          // The supervisor delivers it when a task is ready (startWhenReady).
          if (worker) {
            worker.brief = brief
            worker.released = true
          }
          return
        }
        if (worker) worker.powerTurnPending = true
        const sent = await conversationService.sendMessage(id, brief, undefined, { canSend: () => {
          lease.assertHeld()
          return !!worker && ownsWorker(launch, worker)
        } })
        if (!sent) throw new Error(`Failed to release ${member.name}`)
        if (worker) worker.released = true
      })
    }, async id => {
      const worker = [...launch.workers.values()].find(item => item.sessionId === id)
      if (worker) await stopWorkerProcess(launch, worker)
    })

    if (launch.stopped) throw new Error('Team launch cancelled')
    // One supervisor owns each worker inbox. SDK serializes user turns; a worker
    // remains connected while idle and wakes when another teammate writes.
    launch.running = true
    powerActivityClock.changed()
    startSupervisor(launch)
    const waitingNames = members.filter(member => waiting.has(member.id)).map(member => member.name)
    await conversationService.sendMessage(plan.sessionId, teamLaunchedNotice(plan.teamName, waitingNames), undefined, { synthetic: true })
    return { memberIds }
  } catch (error) {
    try {
      await stopTeamPlanRuntime(plan.planId, plan)
    } catch (stopError) {
      throw new TeamPlanExecutionInterruptedError(stopError instanceof Error ? stopError.message : String(stopError))
    }
    if (executionStarted) throw new TeamPlanExecutionInterruptedError(error instanceof Error ? error.message : String(error))
    throw error
  }
}

/**
 * A launch whose owner was lost: the app or its server stopped mid-launch.
 * Members join the roster just before the first of them is instructed, so with
 * none of them there and none of its tasks touched, nothing started. Its tasks
 * are taken back, as a failed launch's are, and it can be approved again.
 * Returns whether it had not started.
 */
export async function reclaimUnstartedLaunch(plan: TeamPlanRecord): Promise<boolean> {
  const listId = getCanonicalTeamTaskListId(plan.teamName)
  return withTaskListLifecycleLock(listId, async () => {
    const team = readTeamFile(plan.teamName)
    if (!team || incarnationOf(team) !== plan.incarnationId) return false
    const names = new Set((plan.approvedSnapshot?.members ?? plan.members).map(member => member.name))
    if (team.members.some(member => names.has(member.name))) return false
    const tasks = (await listTasks(listId)).filter(task => task.metadata?.teamPlanId === plan.planId)
    if (tasks.some(task => task.status !== 'pending')) return false
    for (const task of tasks) {
      requireTeamOwner(plan)
      await deleteTask(listId, task.id)
    }
    return true
  })
}

/** Keep released teams resumable while preventing every supervisor wake. */
export async function quiesceTeamPlanRuntimesForMigration(): Promise<void> {
  const parents = new Set([...launches.values()].map(launch => launch.parentId))
  for (const { plan } of admitting.values()) parents.add(plan.sessionId)
  for (const parent of parents) pauseLaunchesForLead(parent)
  for (const launch of launches.values()) {
    if (launch.timer) clearInterval(launch.timer)
    launch.timer = undefined
    for (const worker of launch.workers.values()) cancelAutoContinue(worker)
    if (launch.running) continue
    launch.stopped = true
    const current = await readTeamPlan(launch.plan.teamName)
    if (current?.planId === launch.plan.planId && current.state === 'launching') {
      await mutateTeamPlan(current.teamName, { ...current, expectedRevision: current.revision }, plan => ({
        ...plan, state: launch.released ? 'interrupted' : 'cancelled',
        launch: { ...plan.launch, status: 'failed', executionStarted: launch.released, error: 'Team startup stopped for data migration.' },
      }))
    }
  }
}

async function reconcileMailbox(teamName: string, name: string, delivery: MemberEntry['mailDelivery']) {
  const unread = await readUnreadMessages(name, teamName)
  const keys = new Set<string>()
  if (!unread.length && !delivery) return { keys, uncertain: false, pending: [] }
  const history = await readMailboxHistory(name, teamName)
  const archived = new Set(history.filter(message => message.read).map(receiptKey))
  const unreadKeys = unread.map(receiptKey)
  for (const key of unreadKeys) if (archived.has(key)) keys.add(key)
  if (delivery) {
    if (delivery.state !== 'accepted' && !delivery.keys.every(key => archived.has(key))) return { keys, uncertain: true, pending: [] }
    for (const key of delivery.keys) keys.add(key)
  }
  return { keys, uncertain: false, pending: unread.filter((_, index) => !keys.has(unreadKeys[index]!)) }
}

/**
 * Rebuild the supervisor for an approved team whose server-side owner was lost
 * (server or app restart). Members start dormant and restart from their own
 * transcripts as soon as the lead or the user messages them.
 */
export async function rehydrateTeamPlanRuntime(plan: TeamPlanRecord, currentPlan = plan): Promise<boolean> {
  migrationMaintenance.assertAvailable()
  if (plan.state !== 'running' || !plan.approvedSnapshot || launches.has(plan.planId)) return launches.has(plan.planId)
  const team = readTeamFile(plan.teamName)
  if (!team || team.leadSessionId !== plan.sessionId || incarnationOf(team) !== plan.incarnationId) return false
  const control = runtimeControl(team)
  const { tasks, complete } = await readTaskDependencySnapshot(getCanonicalTeamTaskListId(plan.teamName))
  const memberIds = plan.launch?.memberIds ?? {}
  const workers = new Map<string, WorkerRuntime>()
  const needsReview = new Set<string>()
  const taskMapping = restoredTaskMapping(plan.planId, tasks)
  for (const member of plan.approvedSnapshot.members) {
    const sessionId = memberIds[member.id] ?? team.members.find(entry => entry.planMemberId === member.id && entry.backendType === 'process')?.sessionId
    if (!sessionId) continue
    const entry = team.members.find(candidate => candidate.sessionId === sessionId)
    if (!entry || entry.name !== member.name || (entry.planMemberId && entry.planMemberId !== member.id)) continue
    const saved = memberControl(entry)
    const worker: WorkerRuntime = { member, sessionId, released: true, autoContinueAttempts: 0, restartHistory: [], restartsExhausted: false, wokenForTaskIds: new Set() }
    worker.frozen = !!saved.hold || !!saved.approvalIds?.length || control?.state === 'pausing'
    worker.userStop = savedUserStop(plan, saved)
    if (worker.userStop) {
      worker.wakeNotice = 'pending'
    } else if (entry.terminated !== true && !conversationService.hasSession(sessionId)) {
      // The next user message tells the lead which turns the restart interrupted.
      worker.wakeNotice = 'pending'
      worker.stoppedByRestart = true
    }
    if (entry.awaitingDependencies === true) {
      const approved = plan.approvedSnapshot
      const missing = approved.tasks.some(task => task.ownerId === member.id && !taskMapping[task.id])
      worker.brief = complete && !missing ? memberBrief(member, approved.members, approved.tasks, taskMapping, tasks) : null
    }
    // The mailbox archives acknowledgements before replacing the live inbox.
    // After a crash, only the overlapping identities need receipt repair.
    const delivery = saved.mailDelivery
    const receipt = await reconcileMailbox(plan.teamName, member.name, delivery)
    // A failed Stop can leave an idle roster and a queued user instruction.
    // Keep ordinary handoffs, explicit retries and receipt repair on their existing paths.
    // An accepted delivery proves only its own keys. With no delivery marker,
    // a stale live copy of archived mail follows the legacy inbox repair path.
    const repairingArchive = !delivery && receipt.keys.size > 0
    const pendingInstruction = receipt.pending.some(message => message.from === 'user')
    // A direct user instruction can start a waiting member before its dependencies are ready.
    const reviewMail = entry.awaitingDependencies
      ? pendingInstruction
      : entry.isActive !== false || (!entry.lastError && (entry.terminated || (!repairingArchive && pendingInstruction)))
    if (receipt.pending.length && !worker.userStop && reviewMail) {
      needsReview.add(sessionId)
    }
    if (receipt.uncertain) {
      worker.uncertainDelivery = true
      worker.frozen = true
    } else if (receipt.keys.size) {
      if (delivery?.brief) worker.brief = undefined
      worker.pendingAcknowledgement = { deliveryId: delivery?.id, keys: receipt.keys }
    }
    workers.set(member.id, worker)
  }
  if (workers.size === 0) return false
  // Another reader may have recovered and ended the team during mailbox I/O.
  // Archived parents share the current plan's authority to restore the roster.
  const latest = await readTeamPlan(plan.teamName)
  if (!latest || latest.pendingEnd !== undefined || latest.state !== currentPlan.state ||
      latest.revision !== currentPlan.revision || !sameApproval(latest, currentPlan)) return false
  if (launches.has(plan.planId)) return isTeamPlanRuntimeActive(plan.planId)
  ensureRuntimeHooks()
  const launch: TeamLaunch = {
    parentId: plan.sessionId, plan, createdAt: team.createdAt, released: true, running: true,
    children: [...workers.values()].map(worker => worker.sessionId), workers, supervising: false, stopped: false,
    permissionMode: conversationService.getSessionPermissionMode(plan.sessionId), createdTaskIds: [],
  }
  launches.set(plan.planId, launch)
  const bySession = new Map([...workers.values()].map(worker => [worker.sessionId, worker]))
  try {
    await mutateTeamFileAsync(plan.teamName, current => {
      if (!ownsTeam(launch, current)) throw new TeamPlanError('Team generation changed during recovery')
      const members = current.members.map(entry => {
        const worker = entry.sessionId && bySession.get(entry.sessionId)
        if (!worker || conversationService.hasSession(worker.sessionId)) return entry
        const { autoRetry, ...rest } = memberControl(entry)
        if (!matchesWorker(worker, entry) || !isDeepStrictEqual(rest.userStop, worker.userStop)) {
          throw new TeamPlanError('Member changed during recovery')
        }
        if (rest.hold === 'resuming') rest.hold = 'unknown'
        if (rest.approvalIds?.length) rest.hold = 'waiting_approval'
        else if (complete && finishedAllTasks(entry.name, tasks) && !rest.mailDelivery && rest.hold !== 'unknown') rest.hold = 'completed'
        else if (!rest.hold && (control?.state === 'pausing' || worker.userStop?.keys === null || needsReview.has(worker.sessionId))) rest.hold = 'paused'
        if (rest.hold) worker.frozen = true
        if (autoRetry || entry.retryInterrupted === true) {
          interruptRetry(worker, entry.lastError || 'Automatic retry interrupted by restart')
          return { ...rest, retryInterrupted: true, isActive: false, terminated: true }
        }
        return { ...rest, isActive: false, terminated: true }
      })
      return { ...current, members }
    })
  } catch (error) {
    if (launches.get(plan.planId) === launch) launches.delete(plan.planId)
    throw error
  }
  if (launch.stopped || launches.get(plan.planId) !== launch) return false
  startSupervisor(launch)
  return true
}

async function archivedRunningPlans(current: TeamPlanRecord) {
  const plans: TeamPlanRecord[] = []
  try {
    for (const file of await readdir(getTeamDir(current.teamName))) {
      if (!/^plan-[a-f0-9-]{36}\.json$/i.test(file)) continue
      try {
        const archived = teamPlanRecordSchema.parse(JSON.parse(await readFile(join(getTeamDir(current.teamName), file), 'utf8')))
        if (archived.state === 'running' && archived.incarnationId === current.incarnationId &&
            archived.teamName === current.teamName && archived.sessionId === current.sessionId) plans.push(archived)
      } catch {
        // An unreadable archive cannot be restored; the live plan still can.
      }
    }
  } catch {
    // No team directory: nothing to restore.
  }
  return plans
}

/** Restore every approved launch (current and archived parent plans) of a lead's team. */
export async function rehydrateTeamPlanRuntimesForSession(sessionId: string, expectedPlanId?: string): Promise<boolean> {
  const current = await findTeamPlanForSession(sessionId)
  if (!current || current.state === 'interrupted' || current.pendingEnd !== undefined ||
      (expectedPlanId && current.planId !== expectedPlanId)) return false
  const plans = [current, ...await archivedRunningPlans(current)]
  let restored = false
  for (const plan of plans) {
    if (plan.state === 'running' && await rehydrateTeamPlanRuntime(plan, current)) restored = true
  }
  return restored
}

export async function notifyTeamPlanLeader(plan: TeamPlanRecord, kind: TeamPlanLeaderNotice): Promise<void> {
  // Approval wakes the leader only after launch's readiness barrier and snapshot.
  if (kind === 'approved' || !conversationService.hasSession(plan.sessionId)) return
  await conversationService.sendMessage(plan.sessionId, teamPlanNotice(kind, plan.teamName, plan.feedback), undefined, { synthetic: true })
}

export class TeamPlanExecutionInterruptedError extends Error {
  readonly executionStarted = true
}

/** Tests simulate a server restart: owners vanish, processes and files stay. */
export function forgetTeamPlanRuntimesForTests(): void {
  for (const launch of launches.values()) {
    if (launch.timer) clearInterval(launch.timer)
    for (const worker of launch.workers.values()) cancelAutoContinue(worker)
  }
  launches.clear()
}

export function isTeamPlanRuntimeActive(planId: string): boolean {
  const launch = launches.get(planId)
  // A paused or lead-less team is still owned here: its members restart on
  // demand. Only an explicit stop or a deleted team ends ownership.
  return !!launch && !launch.stopped
}

/** Runtime ownership outlives a lead CLI; callers still check whether its team has work. */
export function listTeamPlanRuntimeParentIds(): string[] {
  return [...new Set([...launches.values()].map(launch => launch.parentId))]
}

/** A targetless interrupt would cancel these additions even while they wait for admission. */
export function hasApprovedTeamAddition(parentSessionId: string): boolean {
  return [...admitting.values(), ...launches.values()].some(({ plan }) =>
    plan.sessionId === parentSessionId && !!plan.parentPlanId)
}

/** Whether a lead's approved team has a member mid-turn (keeps an unattended lead alive). */
export function hasActiveTeamWorkForParent(parentSessionId: string): boolean {
  for (const launch of launches.values()) {
    if (launch.parentId !== parentSessionId || launch.stopped) continue
    if (!launch.running) return true
    const team = readTeamFile(launch.plan.teamName)
    for (const worker of launch.workers.values()) {
      if (worker.userStop) continue
      if (worker.autoContinueTimer || worker.starting || worker.powerOperations) return true
      if (!conversationService.hasSession(worker.sessionId)) continue
      if (team?.members.find(entry => entry.sessionId === worker.sessionId)?.isActive) return true
    }
  }
  return false
}

/** Include queued mail and dependency-ready work before the supervisor admits it. */
export async function hasPendingTeamPowerWork(): Promise<boolean> {
  if (admitting.size || controlOperations.size || stoppingOperations.size || teamService.hasPendingMemberMessages()) return true
  for (const launch of launches.values()) {
    // Stopping can still be draining worker I/O; do not call that completed.
    if ([...launch.workers.values()].some(worker => worker.starting || worker.powerOperations)) return true
    if (launch.stopped) continue
    if (hasActiveTeamWorkForParent(launch.parentId)) return true
    let snapshot: TaskDependencySnapshot | undefined
    const leadAlive = conversationService.hasSession(launch.parentId)
    for (const worker of launch.workers.values()) {
      if (!worker.released || worker.frozen || worker.uncertainDelivery) continue
      const mail = await readUnreadMessages(worker.member.name, launch.plan.teamName)
      if (worker.userStop) {
        // The same queued instruction that resumes the supervisor must block
        // power actions before that supervisor's next timer tick.
        if (hasResumeMessage(worker, mail)) return true
        continue
      }
      if (mail.length > 0 && (leadAlive || mail.some(message => message.from === 'user'))) return true
      if (leadAlive) {
        snapshot ??= await readTaskDependencySnapshot(getCanonicalTeamTaskListId(launch.plan.teamName))
        if (readyTasksOf(worker.member.name, snapshot).some(task =>
          worker.brief !== undefined || (task.blockedBy.length > 0 && !worker.wokenForTaskIds.has(task.id)))) return true
      }
    }
  }
  return false
}

/**
 * Stop the teams a lead owns. With `pauseReleased`, a team that is already
 * running is paused (the user's Stop) rather than ended; a launch that has not
 * finished starting is still revoked.
 */
export async function stopTeamPlanRuntimesForParent(parentSessionId: string, options: { pauseReleased?: boolean; incarnations?: ReadonlySet<string>; plan?: TeamPlanRecord } = {}): Promise<void> {
  const target = options.plan
  const targeted = (plan: TeamPlanRecord) => {
    if (options.incarnations && !options.incarnations.has(plan.incarnationId)) return false
    if (!target) return true
    return target.state === 'launching' && target.sessionId === parentSessionId &&
      plan.revision === target.revision && sameApproval(plan, target)
  }
  const owned = () => [...launches.entries()].filter(([, launch]) =>
    launch.parentId === parentSessionId && targeted(launch.plan) && !(options.pauseReleased && launch.running))
  const stopOwned = () => Promise.all(owned().map(([planId]) => stopTeamPlanRuntime(planId)))
  const hadReleasedWork = owned().some(([, launch]) => launch.released)
  const endedRunning = owned().filter(([, launch]) => launch.running).map(([, launch]) => launch.plan)
  await stopOwned()
  const plan = target ?? await findTeamPlanForSession(parentSessionId)
  // A fully released launch may still be awaiting its running-state commit.
  const paused = plan && options.pauseReleased && launches.get(plan.planId)?.running
  if (!paused && plan?.state === 'launching' && targeted(plan)) {
    await mutateTeamPlan(plan.teamName, { ...plan, expectedRevision: plan.revision }, current => {
      if (current.state !== 'launching' || !targeted(current)) throw new TeamPlanError('Team launch changed')
      return {
        ...current, state: hadReleasedWork ? 'interrupted' : 'cancelled',
        launch: { ...current.launch, status: 'failed', executionStarted: hadReleasedWork, error: 'The user stopped team startup.' },
      }
    }).catch(error => {
      // A concurrent approval/cancellation changes the revision; the second
      // ownership pass still revokes any process launch admitted in that window.
      console.error('[TeamPlanRuntime] stopped plan changed concurrently', error)
    })
  }
  // An ended (not paused) running team must not be rehydrated later.
  for (const ended of endedRunning) {
    const latest = await readTeamPlan(ended.teamName).catch(() => null)
    if (latest?.planId !== ended.planId || latest.incarnationId !== ended.incarnationId || latest.state !== 'running') continue
    await mutateTeamPlan(latest.teamName, { ...latest, expectedRevision: latest.revision }, current => ({
      ...current, state: 'interrupted', launch: { ...current.launch, status: 'failed', error: 'The team was stopped.' },
    })).catch(error => console.error('[TeamPlanRuntime] cannot record the stopped team', error))
  }
  await stopOwned()
}

/**
 * End a lead's reviewed teams for good (/clear or deleting the session): stop
 * every launch and remove the team and task directories. The lead's CLI no
 * longer deletes them on exit because a desktop lead process restarts often.
 */
export async function endTeamsForParent(parentSessionId: string): Promise<void> {
  // Capture ownership before draining workers. A new team can reuse both the name and lead.
  const ending = new Map<string, string>()
  for (const launch of launches.values()) {
    if (launch.parentId === parentSessionId) ending.set(getCanonicalTeamTaskListId(launch.plan.teamName), launch.plan.incarnationId)
  }
  for (const name of await readdir(getTeamsDirectory()).catch(() => [])) {
    if (ending.has(name)) continue
    const team = readTeamFile(name)
    if (team?.leadSessionId === parentSessionId) ending.set(name, incarnationOf(team))
  }
  await stopTeamPlanRuntimesForParent(parentSessionId, { incarnations: new Set(ending.values()) })
  for (const [name, incarnation] of ending) {
    await withTaskListLifecycleLock(name, async () => {
      const team = readTeamFile(name)
      if (!team?.reviewRequired || incarnationOf(team) !== incarnation) return
      await cleanupTeamDirectories(name)
    }).catch(error => console.error(`[TeamPlanRuntime] cannot remove ended team ${name}`, error))
  }
}

/**
 * End one team at the user's request (cancelling a launch that never started,
 * or ending an interrupted team), as /clear does for every team of a lead but
 * keeping the conversation: its members stop, its directories go, and a lead
 * still running drops the team so it can form another. With `unlessStarted`,
 * a team that any member already joined (one a follow-up plan was adding to)
 * is left as it is.
 */
export async function endTeamOfPlan(plan: TeamPlanRecord, options: { unlessStarted?: boolean } = {}): Promise<boolean> {
  const canEnd = async () => {
    // A replacement can have the same name, lead and creation millisecond.
    const current = await readTeamPlan(plan.teamName)
    if (!current || current.revision !== plan.revision || !sameApproval(current, plan)) return false
    const team = readTeamFile(plan.teamName)
    return team?.leadSessionId === plan.sessionId && incarnationOf(team) === plan.incarnationId &&
      !(options.unlessStarted && team.members.some(member => member.agentId !== team.leadAgentId))
  }
  if (!await canEnd()) return false
  for (const [planId, launch] of [...launches]) {
    if (launch.plan.incarnationId !== plan.incarnationId || launch.parentId !== plan.sessionId) continue
    if (launches.get(planId) !== launch) return false
    await stopTeamPlanRuntime(planId, launch.plan)
  }
  const ended = await withTaskListLifecycleLock(getCanonicalTeamTaskListId(plan.teamName), async () => {
    if (!await canEnd()) return false
    await cleanupTeamDirectories(plan.teamName)
    return true
  })
  if (!ended) return false
  if (conversationService.hasSession(plan.sessionId)) {
    await conversationService.requestControl(plan.sessionId, { subtype: 'team_runtime_ended', team_name: plan.teamName },
      undefined, undefined, () => !readTeamFile(plan.teamName))
      .catch(error => console.error(`[TeamPlanRuntime] the lead could not drop ended team ${plan.teamName}`, error))
  }
  return true
}

// Restarts of a lead (and of the server itself) must find the hooks in place
// before any launch happens in this process.
ensureRuntimeHooks()
