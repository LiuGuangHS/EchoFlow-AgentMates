import { AsyncResource } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isValidTeamMemberName, teamPlanRecordSchema, type TeamPlanAction, type TeamPlanIdentity, type TeamPlanMember, type TeamPlanPatch, type TeamPlanRecord, type TeamPlanRequest, type TeamPlanRuntime } from '../../shared/teamPlan.js'
import { assertHeld, lock, replaceLockedFile, withLease } from '../lockfile.js'
import { getTeamsDir } from '../envUtils.js'
import { assertTaskListLifecycleActive, getCanonicalTeamTaskListId, readTaskListLifecycleState, withTaskListLifecycleLock, type TaskListTerminalIdentity } from '../tasks.js'
import { getTeamDir, readTeamFileAsync } from './teamHelpers.js'

export class TeamPlanError extends Error {
  constructor(message: string, public status = 409) { super(message) }
}
const MAX_REQUEST_HISTORY = 64
const planPath = (name: string) => join(getTeamDir(name), 'plan.json')
type TeamPlanMutationRequest = {
  requestId: string
  operation: Exclude<TeamPlanRequest['operation'], 'approve'>
  feedback?: string
  cleanupStage?: TeamPlanRequest['cleanupStage']
}
export type TeamPlanMutationReceipt = { plan: TeamPlanRecord; committed: boolean }
function locked<T>(name: string, run: () => Promise<T>) {
  const listId = getCanonicalTeamTaskListId(name)
  return withTaskListLifecycleLock(listId, async () => {
    await assertTaskListLifecycleActive(listId)
    return run()
  })
}

function teamIncarnation(team: TaskListTerminalIdentity): string {
  return createHash('sha256').update(JSON.stringify([team.teamName, team.leadSessionId ?? '', team.createdAt])).digest('hex')
}

async function incarnation(teamName: string, sessionId: string): Promise<string> {
  const team = await readTeamFileAsync(teamName)
  if (!team || team.leadSessionId !== sessionId) throw new TeamPlanError('Team does not belong to this session', 404)
  return teamIncarnation({ teamName: team.name, leadSessionId: team.leadSessionId, createdAt: team.createdAt })
}

/** Legacy teams without plan.json remain legacy; never infer an approval from config.json. */
export async function readTeamPlan(teamName: string): Promise<TeamPlanRecord | null> {
  let raw: unknown
  try { raw = JSON.parse(await readFile(planPath(teamName), 'utf8')) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const parsed = teamPlanRecordSchema.safeParse(raw)
  if (!parsed.success) throw new TeamPlanError('Unsupported or invalid persisted team plan', 409)
  return parsed.data
}

async function writePlan(plan: TeamPlanRecord, path = planPath(plan.teamName)): Promise<void> {
  // A plan can only belong to an existing team. Never resurrect a deleted directory.
  await replaceLockedFile(path, JSON.stringify(teamPlanRecordSchema.parse(plan), null, 2))
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalize(entry)]))
  }
  return value
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
}

function normalizeRequestId(requestId: string): string {
  const normalized = requestId.trim()
  if (!normalized) throw new TeamPlanError('requestId is required', 400)
  if (normalized.length > 256) throw new TeamPlanError('requestId is too long', 400)
  return normalized
}

function approvalFingerprint(plan: TeamPlanRecord, identity: TeamPlanIdentity): string {
  return fingerprint({
    operation: 'approve',
    planId: identity.planId,
    sessionId: identity.sessionId,
    incarnationId: identity.incarnationId,
    expectedRevision: identity.expectedRevision,
    agentCatalog: plan.agentCatalog,
    leaderRuntime: plan.leaderRuntime,
    members: plan.members,
    tasks: plan.tasks,
  })
}

function actionFingerprint(identity: TeamPlanIdentity, operation: TeamPlanMutationRequest['operation'], feedback?: string): string {
  return fingerprint({
    operation,
    planId: identity.planId,
    sessionId: identity.sessionId,
    incarnationId: identity.incarnationId,
    expectedRevision: identity.expectedRevision,
    feedback,
  })
}

function requestConflict(requestId: string): never {
  throw new TeamPlanError(`requestId ${requestId} conflicts with an earlier request`, 409)
}

function findRequest(plan: TeamPlanRecord, requestId: string, requestFingerprint: string): TeamPlanRequest | undefined {
  const existing = plan.requestHistory?.find(request => request.requestId === requestId)
  if (!existing) return undefined
  if (existing.fingerprint !== requestFingerprint) requestConflict(requestId)
  return existing
}

export function verifyPendingEndReceipt(plan: TeamPlanRecord, action: TeamPlanAction): void {
  const requestId = normalizeRequestId(action.requestId)
  const receipts = plan.requestHistory?.filter(item => item.requestId === requestId || item.operation === 'end')
  if (!receipts?.length) return
  const receipt = findRequest(plan, requestId, actionFingerprint(action, 'end', action.feedback))
  if (receipts.length !== 1 || receipt?.operation !== 'end' ||
      receipt.revision !== plan.revision || receipt.state !== 'interrupted') requestConflict(requestId)
}

function appendRequest(plan: TeamPlanRecord, request: TeamPlanRequest): TeamPlanRequest[] {
  return [...(plan.requestHistory ?? []).filter(existing => existing.requestId !== request.requestId), request]
    .slice(-MAX_REQUEST_HISTORY)
}

function requestResult(plan: TeamPlanRecord, requestId: string, requestFingerprint: string, operation: TeamPlanRequest['operation'], committedAt: number): TeamPlanRequest {
  return { requestId, fingerprint: requestFingerprint, operation, revision: plan.revision, state: plan.state, committedAt }
}

export function validateTeamPlanGraph(plan: Pick<TeamPlanRecord, 'members' | 'tasks'>, runnable = false): void {
  for (const member of plan.members) {
    if (!isValidTeamMemberName(member.name)) throw new TeamPlanError(`Invalid teammate name: ${member.name}. Use letters, numbers, underscores or hyphens; "team-lead" is reserved.`, 400)
  }
  const memberIds = new Set(plan.members.map(member => member.id))
  const names = new Set(plan.members.map(member => member.name))
  const tasks = new Map(plan.tasks.map(task => [task.id, task]))
  if (memberIds.size !== plan.members.length || names.size !== plan.members.length || tasks.size !== plan.tasks.length) throw new TeamPlanError('Member names and IDs and task IDs must be unique', 400)
  if (runnable && (plan.members.length === 0 || plan.tasks.length === 0)) throw new TeamPlanError('Plan needs members and assigned tasks', 400)
  if (runnable && plan.members.some(member => !plan.tasks.some(task => task.ownerId === member.id))) throw new TeamPlanError('Every member needs an assigned task', 400)
  const visiting = new Set<string>(), visited = new Set<string>()
  const visit = (id: string) => {
    if (visited.has(id)) return
    if (visiting.has(id)) throw new TeamPlanError('Task dependency cycle', 400)
    const task = tasks.get(id)
    if (!task) throw new TeamPlanError(`Unknown dependency: ${id}`, 400)
    if (runnable && !task.ownerId) throw new TeamPlanError('Every task needs an assigned member', 400)
    if (task.ownerId && !memberIds.has(task.ownerId)) throw new TeamPlanError(`Unknown task owner: ${task.ownerId}`, 400)
    visiting.add(id)
    task.dependencies.forEach(visit)
    visiting.delete(id)
    visited.add(id)
  }
  plan.tasks.forEach(task => visit(task.id))
}

export async function ensureTeamDraft(teamName: string, sessionId: string, leaderRuntime: TeamPlanRuntime, initial: TeamPlanPatch & { workDir?: string } = {}): Promise<TeamPlanRecord> {
  return locked(teamName, async () => {
    const incarnationId = await incarnation(teamName, sessionId)
    const existing = await readTeamPlan(teamName)
    if (existing && existing.incarnationId === incarnationId) return existing
    const now = Date.now()
    const plan = teamPlanRecordSchema.parse({ schemaVersion: 1, planId: randomUUID(), sessionId, teamName, incarnationId, revision: 1, state: 'draft', workDir: initial.workDir ?? process.cwd(), leaderRuntime, agentCatalog: initial.agentCatalog, members: initial.members ?? [], tasks: initial.tasks ?? [], createdAt: now, updatedAt: now })
    validateTeamPlanGraph(plan)
    await writePlan(plan)
    return plan
  })
}

async function requireCurrent(teamName: string, identity: TeamPlanIdentity): Promise<TeamPlanRecord> {
  const plan = await readTeamPlan(teamName)
  if (!plan || plan.planId !== identity.planId || plan.sessionId !== identity.sessionId || plan.incarnationId !== identity.incarnationId || await incarnation(teamName, identity.sessionId) !== identity.incarnationId) throw new TeamPlanError('Plan identity changed; refresh before continuing')
  return plan
}

export async function mutateTeamPlanWithReceipt(teamName: string, identity: TeamPlanIdentity, update: (plan: TeamPlanRecord) => Promise<TeamPlanRecord> | TeamPlanRecord, request?: TeamPlanMutationRequest): Promise<TeamPlanMutationReceipt> {
  const listId = getCanonicalTeamTaskListId(teamName)
  return withTaskListLifecycleLock(listId, async () => {
    const plan = await requireCurrent(teamName, identity)
    const normalizedRequest = request ? { ...request, requestId: normalizeRequestId(request.requestId) } : undefined
    const requestFingerprint = normalizedRequest ? actionFingerprint(identity, normalizedRequest.operation, normalizedRequest.feedback) : undefined
    const existing = normalizedRequest && requestFingerprint ? findRequest(plan, normalizedRequest.requestId, requestFingerprint) : undefined
    if (existing?.cleanupStage === 'pending' && request?.cleanupStage) {
      // Physical removal can fail after the terminal DAG was committed.
      // Only the original request may finish that generation's cleanup.
      const lifecycle = await readTaskListLifecycleState(listId)
      if (lifecycle.activeIdentity && teamIncarnation(lifecycle.activeIdentity) !== plan.incarnationId) {
        throw new TeamPlanError('Team cleanup identity changed')
      }
      if (lifecycle.deleted && !lifecycle.terminals.some(receipt =>
        receipt.generation === lifecycle.generation && teamIncarnation(receipt.identity) === plan.incarnationId
      )) throw new TeamPlanError('Team cleanup identity changed')
      return { plan, committed: false }
    }
    await assertTaskListLifecycleActive(listId)
    if (existing) return { plan, committed: false }
    if (plan.revision !== identity.expectedRevision) throw new TeamPlanError('Plan changed; refresh before continuing')
    const next = await update(structuredClone(plan))
    next.revision = plan.revision + 1
    next.updatedAt = Date.now()
    validateTeamPlanGraph(next)
    if (normalizedRequest && requestFingerprint) {
      const receipt = requestResult(next, normalizedRequest.requestId, requestFingerprint, normalizedRequest.operation, next.updatedAt)
      if (normalizedRequest.cleanupStage) receipt.cleanupStage = normalizedRequest.cleanupStage
      next.requestHistory = appendRequest(next, receipt)
    }
    await writePlan(next)
    return { plan: next, committed: true }
  })
}

// Draining workers needs the lifecycle lock itself. Serialize cleanup requests
// separately, outside the team directory that a successful end removes.
export function withTeamPlanCleanupLock<T>(teamName: string, run: () => Promise<T>): Promise<T> {
  return withLease(onCompromised => lock(`${getTeamDir(teamName)}.plan-cleanup`, {
    realpath: false, retries: { retries: 30, minTimeout: 5, maxTimeout: 100 }, onCompromised,
  }), run)
}

export function updateTeamPlanCleanup(plan: TeamPlanRecord, requestId: string, stage: 'pending' | 'done' | 'removed'): Promise<TeamPlanRecord> {
  const listId = getCanonicalTeamTaskListId(plan.teamName)
  return withTaskListLifecycleLock(listId, async () => {
    // Successful removal normally takes plan.json with it. Only finish the
    // response in that case, never recreate the directory or notify a new team.
    const removed = stage === 'removed' && !await readTeamPlan(plan.teamName)
    if (removed && await readTeamFileAsync(plan.teamName)) throw new TeamPlanError('Team changed during cleanup')
    const current = removed ? plan : await requireCurrent(plan.teamName, { ...plan, expectedRevision: plan.revision })
    const receipt = current.requestHistory?.find(item => item.requestId === requestId.trim())
    if (current.revision !== plan.revision) throw new TeamPlanError('Team changed during cleanup')
    if (current.state === 'interrupted' && current.pendingEnd && stage === 'removed') {
      const pending = current.pendingEnd as TeamPlanAction
      if (pending.requestId !== requestId) throw new TeamPlanError('Team changed during cleanup')
      current.state = 'cancelled'
      current.feedback = pending.feedback
      delete current.pendingEnd
    } else {
      if (current.state !== 'cancelled' || receipt?.revision !== plan.revision ||
        receipt.cleanupStage !== (stage === 'pending' ? 'stopping' : 'pending')) {
        throw new TeamPlanError('Team changed during cleanup')
      }
      if (stage === 'pending') receipt.cleanupStage = stage
      else delete receipt.cleanupStage
    }
    if (!removed) {
      await assertTaskListLifecycleActive(listId)
      await writePlan(current)
    }
    return current
  })
}

export async function mutateTeamPlan(teamName: string, identity: TeamPlanIdentity, update: (plan: TeamPlanRecord) => Promise<TeamPlanRecord> | TeamPlanRecord): Promise<TeamPlanRecord> {
  const result = await mutateTeamPlanWithReceipt(teamName, identity, update)
  return result.plan
}

function planIdentity(identity: TeamPlanIdentity): TeamPlanIdentity {
  return {
    planId: identity.planId,
    sessionId: identity.sessionId,
    incarnationId: identity.incarnationId,
    expectedRevision: identity.expectedRevision,
  }
}

function preserveRuntimeExtensions(previous: TeamPlanRuntime | undefined, next: TeamPlanRuntime): TeamPlanRuntime {
  if (!previous) return next
  const { providerId: _provider, modelId: _model, effortLevel: _effort, ...extensions } = previous
  return { ...extensions, ...next }
}
function applyDraftPatch(plan: TeamPlanRecord, patch: TeamPlanPatch, preserveHumanRuntime: boolean): TeamPlanRecord {
  return { ...plan, ...patch,
    ...(patch.members ? { members: patch.members.map(member => {
      const previous = plan.members.find(item => item.id === member.id)
      return { ...previous, ...member, runtime: preserveRuntimeExtensions(previous?.runtime, member.runtime),
        ...(preserveHumanRuntime && previous?.runtimeSource === 'human' ? { runtime: previous.runtime, runtimeSource: 'human', suggestedRuntime: member.suggestedRuntime ?? member.runtime } : {}),
      }
    }) } : {}),
    ...(patch.tasks ? { tasks: patch.tasks.map(task => ({ ...plan.tasks.find(previous => previous.id === task.id), ...task })) } : {}),
  }
}
export function replaceTeamPlan(teamName: string, identity: TeamPlanIdentity, patch: TeamPlanPatch, options: { preserveReview?: boolean } = {}): Promise<TeamPlanRecord> {
  return mutateTeamPlan(teamName, planIdentity(identity), plan => {
    if (plan.state !== 'draft' && plan.state !== 'review_pending') throw new TeamPlanError('Only a draft or pending review can be edited')
    return { ...applyDraftPatch(plan, patch, !options.preserveReview), state: options.preserveReview ? plan.state : 'draft' }
  })
}
/** A complete model proposal becomes reviewable in one revision and one lock transaction. */
export function submitTeamPlan(teamName: string, identity: TeamPlanIdentity, patch?: TeamPlanPatch): Promise<TeamPlanRecord> {
  return mutateTeamPlan(teamName, planIdentity(identity), plan => {
    if (plan.state !== 'draft' && plan.state !== 'review_pending') throw new TeamPlanError('Plan cannot be submitted')
    const next = patch ? applyDraftPatch(plan, patch, true) : plan
    validateTeamPlanGraph(next, true)
    return { ...next, state: 'review_pending' }
  })
}
export async function stageMember(teamName: string, member: TeamPlanMember): Promise<TeamPlanRecord> {
  return locked(teamName, async () => {
    let plan = await readTeamPlan(teamName)
    if (!plan) throw new TeamPlanError('Create the team draft first')
    await requireCurrent(teamName, { ...plan, expectedRevision: plan.revision })
    if (await isTeamExecutionApproved(teamName, member.name)) throw new TeamPlanError(`A running team already has member ${member.name}. Give it more work with SendMessage instead; a stopped member restarts from its saved conversation when messaged.`)
    if (plan.state === 'running') {
      await writePlan(plan, join(getTeamDir(teamName), `plan-${plan.planId}.json`))
      plan = { ...plan, parentPlanId: plan.planId, planId: randomUUID(), revision: 0, state: 'draft', members: [], tasks: [], approvedSnapshot: undefined, launch: undefined, requestHistory: undefined }
    }
    if (plan.state !== 'draft' && plan.state !== 'review_pending') throw new TeamPlanError('Plan is not editable')
    const previous = plan.members.find(item => item.id === member.id || item.name === member.name)
    const value = { ...previous, ...member, runtime: preserveRuntimeExtensions(previous?.runtime, member.runtime), id: previous?.id ?? member.id,
      ...(previous?.runtimeSource === 'human' ? { runtime: previous.runtime, runtimeSource: 'human', suggestedRuntime: member.suggestedRuntime ?? member.runtime } : {}),
    }
    plan.members = [...plan.members.filter(item => item !== previous), value]
    plan.state = 'draft'
    plan.revision++
    plan.updatedAt = Date.now()
    validateTeamPlanGraph(plan)
    await writePlan(plan)
    return plan
  })
}
/**
 * The user changed a running member's model after approval. A restart rebuilds
 * the member from the approved snapshot, so the snapshot and the live record
 * change together; nothing else the user approved does. The member may belong
 * to an earlier plan of the team, archived when members were added later.
 */
export async function setRunningMemberRuntime(teamName: string, planId: string, memberId: string, runtime: TeamPlanRuntime, providerName: string): Promise<TeamPlanRecord> {
  return locked(teamName, async () => {
    const current = await readTeamPlan(teamName)
    let plan = current?.planId === planId ? current : null
    let path = planPath(teamName)
    if (!plan) {
      // Archive identities are generated UUIDs; never turn input into a path.
      if (!/^[a-f0-9-]{36}$/i.test(planId)) throw new TeamPlanError('Team plan not found', 404)
      path = join(getTeamDir(teamName), `plan-${planId}.json`)
      try { plan = teamPlanRecordSchema.parse(JSON.parse(await readFile(path, 'utf8'))) } catch { throw new TeamPlanError('Team plan not found', 404) }
    }
    if (plan.state !== 'running' || !plan.approvedSnapshot) throw new TeamPlanError('Only a member of a running team can change its model')
    if (!plan.approvedSnapshot.members.some(member => member.id === memberId)) throw new TeamPlanError('Member not found in this team', 404)
    const apply = (member: TeamPlanMember): TeamPlanMember => member.id === memberId
      ? { ...member, runtime: preserveRuntimeExtensions(member.runtime, runtime), providerName }
      : member
    const next: TeamPlanRecord = {
      ...plan,
      members: plan.members.map(apply),
      approvedSnapshot: { ...plan.approvedSnapshot, members: plan.approvedSnapshot.members.map(apply) },
      revision: plan.revision + 1,
      updatedAt: Date.now(),
    }
    await writePlan(next, path)
    return next
  })
}

export async function findTeamPlanForSession(sessionId: string): Promise<TeamPlanRecord | null> {
  let names: string[]
  try { names = await readdir(getTeamsDir()) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const plans = await Promise.all(names.map(async name => {
    let plan: TeamPlanRecord | null
    try { plan = await readTeamPlan(name) } catch { return null }
    if (!plan || plan.sessionId !== sessionId) return null
    try { return await incarnation(name, sessionId) === plan.incarnationId ? plan : null } catch { return null }
  }))
  return plans.filter((plan): plan is TeamPlanRecord => plan !== null).sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null
}
/** Every current plan whose lead is paused until a person approves it (one per session). */
export async function listTeamPlansAwaitingReview(onIncomplete?: () => void): Promise<TeamPlanRecord[]> {
  let names: string[]
  try { names = await readdir(getTeamsDir()) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const plans = await Promise.all(names.map(async name => {
    let plan: TeamPlanRecord | null
    try {
      plan = await readTeamPlan(name)
      if (!plan || plan.state !== 'review_pending') return null
      return await incarnation(name, plan.sessionId) === plan.incarnationId ? plan : null
    } catch {
      onIncomplete?.()
      return null
    }
  }))
  const latest = new Map<string, TeamPlanRecord>()
  for (const plan of plans) {
    if (!plan) continue
    const known = latest.get(plan.sessionId)
    if (!known || plan.updatedAt > known.updatedAt) latest.set(plan.sessionId, plan)
  }
  return [...latest.values()]
}
export async function isTeamExecutionApproved(teamName: string, memberName?: string): Promise<boolean> {
  const plan = await readTeamPlan(teamName)
  if (!plan) return false
  if (await incarnation(teamName, plan.sessionId) !== plan.incarnationId) return false
  if ((plan.state === 'launching' || plan.state === 'running') && plan.approvedSnapshot && (!memberName || plan.approvedSnapshot.members.some(member => member.name === memberName || member.id === memberName))) return true
  let parentPlanId = memberName ? plan.parentPlanId : undefined
  const visited = new Set<string>()
  while (parentPlanId && !visited.has(parentPlanId)) {
    visited.add(parentPlanId)
    // Archive identities are generated UUIDs; never turn persisted input into a path.
    if (!/^[a-f0-9-]{36}$/i.test(parentPlanId)) return false
    let archived: TeamPlanRecord
    try { archived = teamPlanRecordSchema.parse(JSON.parse(await readFile(join(getTeamDir(teamName), `plan-${parentPlanId}.json`), 'utf8'))) } catch { return false }
    if (archived.incarnationId !== plan.incarnationId) return false
    if (archived.state === 'running' && archived.approvedSnapshot?.members.some(member => member.name === memberName || member.id === memberName)) return true
    parentPlanId = archived.parentPlanId
  }
  return false
}

// Preparation, the actual lead start and the final commit must all make the
// same decision about the current review, including replay of legacy approvals.
function withPendingApproval(
  teamName: string,
  identity: TeamPlanIdentity,
  requestId: string,
  validated: TeamPlanRecord,
  run: (plan: TeamPlanRecord, requestId: string, requestFingerprint: string) => TeamPlanMutationReceipt | Promise<TeamPlanMutationReceipt>,
): Promise<TeamPlanMutationReceipt> {
  const normalizedRequestId = normalizeRequestId(requestId)
  return locked(teamName, async () => {
    const plan = await requireCurrent(teamName, identity)
    const requestFingerprint = approvalFingerprint(validated, identity)
    if (findRequest(plan, normalizedRequestId, requestFingerprint)) return { plan, committed: false }
    if (plan.approvedSnapshot?.requestId === normalizedRequestId) {
      const legacyFingerprint = approvalFingerprint({
        ...plan,
        members: plan.approvedSnapshot.members,
        tasks: plan.approvedSnapshot.tasks,
        leaderRuntime: plan.approvedSnapshot.leaderRuntime,
      }, identity)
      if (legacyFingerprint !== requestFingerprint) requestConflict(normalizedRequestId)
      return { plan, committed: false }
    }
    if (plan.revision !== identity.expectedRevision || validated.revision !== plan.revision) throw new TeamPlanError('Plan changed; review it again')
    if (plan.state !== 'review_pending') throw new TeamPlanError('Plan is not awaiting review')
    validateTeamPlanGraph(validated, true)
    assertHeld()
    return run(plan, normalizedRequestId, requestFingerprint)
  })
}

export async function startIfTeamPlanPending(teamName: string, action: TeamPlanAction, validated: TeamPlanRecord, start: () => Promise<void>): Promise<void> {
  // Invoke under the lock, but keep the async startup outside its reentrant
  // lease. Returning or replacing the review must remain possible throughout.
  const invoke = AsyncResource.bind(start)
  let startup: Promise<void> | undefined
  try {
    await withPendingApproval(teamName, action, action.requestId, validated, plan => {
      startup = Promise.resolve(invoke())
      // The promise can reject before the lock has finished releasing.
      void startup.catch(() => {})
      return { plan, committed: false }
    })
  } finally {
    await startup
  }
}

export async function approveTeamPlan(teamName: string, identity: TeamPlanIdentity, requestId: string, validated: TeamPlanRecord): Promise<TeamPlanMutationReceipt> {
  return withPendingApproval(teamName, identity, requestId, validated, async (plan, normalizedRequestId, requestFingerprint) => {
    const now = Date.now()
    const next: TeamPlanRecord = { ...plan, members: validated.members, state: 'launching', revision: plan.revision + 1, updatedAt: now, approvedSnapshot: { revision: plan.revision, members: structuredClone(validated.members), tasks: structuredClone(plan.tasks), leaderRuntime: structuredClone(plan.leaderRuntime), approvedAt: now, requestId: normalizedRequestId }, launch: { ...plan.launch, status: 'pending' } }
    next.requestHistory = appendRequest(next, requestResult(next, normalizedRequestId, requestFingerprint, 'approve', now))
    await writePlan(next)
    return { plan: next, committed: true }
  })
}
