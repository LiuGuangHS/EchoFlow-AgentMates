import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { getEchoFlowConfigDir } from '../../utils/echoFlowConfigRoot.js'
import { createHash } from 'node:crypto'
import { z } from 'zod/v4'
import { isDeepStrictEqual } from 'node:util'
import type { TaskRun } from './cronScheduler.js'
import { isReviewBranch, isReviewCommit } from '../../shared/taskSchedule.js'
import { assertHeld, replaceLockedFile } from '../../utils/lockfile.js'

const reminderSchema = z.looseObject({
  channel: z.enum(['telegram', 'feishu']),
  recipient: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.enum(['pending', 'unknown', 'accepted', 'rejected', 'cancelled']),
})
export type ScheduledReminder = z.infer<typeof reminderSchema>

export type ScheduledTaskReceipt = {
  version: 1
  occurrenceId: string
  taskId: string
  taskRevision: number
  runId: string
  scheduledFor: string
  claimedAt: string
  ownerPid: number
  state: 'claimed' | 'finished'
  // Manual claims start unadmitted. Unmarked v1 receipts retain conservative recovery.
  admitted?: boolean
  review?: TaskRun['review']
  snapshot?: Pick<TaskRun, 'taskName' | 'prompt' | 'sessionId' | 'notificationPolicy'> & { createdAt: number }
  // Only explicit pending recipients prove that no submission has been attempted.
  reminders?: ScheduledReminder[]
  run?: TaskRun
  historyWritten?: boolean
}
export function scheduledTaskReceiptsDir(): string {
  return path.join(getEchoFlowConfigDir(), 'scheduled_task_receipts')
}
function receiptPath(directory: string, occurrenceId: string): string {
  return path.join(directory, `${createHash('sha256').update(occurrenceId).digest('hex')}.json`)
}
export function scheduledTaskRunId(occurrenceId: string): string {
  return createHash('sha256').update(occurrenceId).digest('hex').slice(0, 24)
}
/** The canonical receipt is exclusive-created BEFORE sending. Never rebuild it from the disposable index. */
export async function claimScheduledTaskReceipt(receipt: ScheduledTaskReceipt, directory = scheduledTaskReceiptsDir()): Promise<boolean> {
  await fs.mkdir(directory, { recursive: true })
  try {
    assertHeld()
    await fs.writeFile(receiptPath(directory, receipt.occurrenceId), JSON.stringify(receipt), { flag: 'wx', mode: 0o600 })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
}
export async function finishScheduledTaskReceipt(receipt: ScheduledTaskReceipt, run: TaskRun, directory = scheduledTaskReceiptsDir(), historyWritten = false): Promise<void> {
  const target = receiptPath(directory, receipt.occurrenceId)
  await replaceLockedFile(target, JSON.stringify({ ...receipt, state: 'finished', run, historyWritten }))
}
// Review progress trusts the original range, never a newly planned branch tip.
function validReviewReceipt(receipt: ScheduledTaskReceipt): boolean {
  const { review, occurrenceId, taskId, taskRevision, runId, scheduledFor, run } = receipt
  if (review === undefined) return true
  if (!review || runId !== scheduledTaskRunId(occurrenceId) ||
      (occurrenceId !== `${taskId}:${taskRevision}:${scheduledFor}` && !occurrenceId.startsWith(`manual:${taskId}:`))) return false
  const { range, outcome } = review
  if (outcome === 'running' || outcome === 'skipped') {
    if (!range || !isReviewBranch(range.branch) || !isReviewCommit(range.head) ||
        (range.base !== undefined && !isReviewCommit(range.base)) || !Number.isSafeInteger(range.count)) return false
    if (outcome === 'skipped' ? range.count !== 0 || range.base !== range.head : range.count < 1 || range.head === range.base) return false
  } else if ((outcome !== 'failed' && outcome !== 'diverged') || range !== undefined) return false
  if (receipt.state === 'claimed') return run === undefined && !receipt.historyWritten
  return !!run && run.id === runId && run.taskId === taskId && run.occurrenceId === occurrenceId &&
    run.startedAt === receipt.claimedAt && run.scheduledFor === scheduledFor &&
    isDeepStrictEqual(run.review?.range, range) && (run.status === 'completed'
      ? run.review?.outcome === (outcome === 'skipped' ? 'skipped' : 'reviewed')
      : (run.status === 'failed' || run.status === 'timeout') && ['failed', 'diverged', 'uncertain'].includes(run.review?.outcome ?? ''))
}

const identifier = z.string().min(1)
const instant = z.string().refine(value => Number.isFinite(Date.parse(value)))
const runIdentity = {
  taskName: z.string(),
  prompt: z.string(),
  sessionId: identifier.optional(),
  notificationPolicy: z.enum(['none', 'all', 'important', 'failed']).optional(),
}
const receiptSchema = z.looseObject({
  version: z.literal(1),
  taskId: identifier,
  taskRevision: z.int().positive(),
  runId: identifier,
  occurrenceId: identifier,
  claimedAt: instant,
  scheduledFor: instant,
  ownerPid: z.int().positive(),
  state: z.enum(['claimed', 'finished']),
  admitted: z.boolean().optional(),
  historyWritten: z.boolean().optional(),
  snapshot: z.looseObject({ ...runIdentity, createdAt: z.number() }).optional(),
  reminders: z.array(reminderSchema).optional(),
  run: z.looseObject({
    ...runIdentity,
    id: identifier,
    taskId: identifier,
    occurrenceId: identifier.optional(),
    scheduledFor: instant.optional(),
    startedAt: instant,
    completedAt: instant.optional(),
    status: z.enum(['completed', 'failed', 'timeout']),
    notificationDecision: z.enum(['notify', 'silent']).optional(),
    output: z.string().optional(),
    error: z.string().optional(),
    durationMs: z.number().optional(),
    exitCode: z.number().optional(),
  }).optional(),
})

function parseReceipt(content: string): ScheduledTaskReceipt | undefined {
  try {
    const parsed = receiptSchema.safeParse(JSON.parse(content))
    if (!parsed.success) return
    const receipt: ScheduledTaskReceipt = parsed.data
    if (!validReviewReceipt(receipt)) return
    const { snapshot, run, reminders } = receipt
    if (receipt.state === 'claimed') {
      if (!run && !reminders && !receipt.historyWritten) return receipt
      return
    }
    if (!run || run.id !== receipt.runId || run.taskId !== receipt.taskId ||
        (run.occurrenceId !== undefined && run.occurrenceId !== receipt.occurrenceId)) return
    // Legacy v1 results can repair history without granting permission to send.
    if (!reminders) return receipt
    if (receipt.occurrenceId !== `${receipt.taskId}:${receipt.taskRevision}:${receipt.scheduledFor}` &&
        !receipt.occurrenceId.startsWith(`manual:${receipt.taskId}:`)) return
    if (!snapshot || !run.completedAt || receipt.admitted !== true || receipt.historyWritten === undefined ||
        (receipt.historyWritten && reminders.some(item => item.state === 'pending')) ||
        run.occurrenceId !== receipt.occurrenceId ||
        run.scheduledFor !== receipt.scheduledFor || run.startedAt !== receipt.claimedAt ||
        run.taskName !== snapshot.taskName || run.prompt !== snapshot.prompt ||
        run.notificationPolicy !== snapshot.notificationPolicy ||
        (snapshot.sessionId !== undefined && snapshot.sessionId !== run.sessionId) ||
        scheduledTaskRunId(receipt.occurrenceId) !== run.id ||
        new Set(reminders.map(item => item.recipient)).size !== reminders.length) return
    return receipt
  } catch {
    // A damaged exclusive claim must never be removed and retried automatically.
  }
}

// Missing and damaged claims require different decisions before a manual launch.
export async function readScheduledTaskReceipt(occurrenceId: string, directory: string): Promise<ScheduledTaskReceipt | null | undefined> {
  let content: string
  try {
    content = await fs.readFile(receiptPath(directory, occurrenceId), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const receipt = parseReceipt(content)
  return receipt?.occurrenceId === occurrenceId ? receipt : null
}
export async function readScheduledTaskReceipts(directory = scheduledTaskReceiptsDir()): Promise<ScheduledTaskReceipt[]> {
  const entries = await fs.readdir(directory).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  })
  const receipts: ScheduledTaskReceipt[] = []
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue
    const content = await fs.readFile(path.join(directory, entry), 'utf8').catch(() => undefined)
    if (!content) continue
    const receipt = parseReceipt(content)
    if (receipt && receiptPath(directory, receipt.occurrenceId) === path.join(directory, entry)) receipts.push(receipt)
  }
  return receipts
}
export function isReceiptOwnerAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

/** Match the bounded run history; retain all uncertain claims for conservative recovery. */
export async function pruneScheduledTaskReceipts(taskId: string, directory = scheduledTaskReceiptsDir()): Promise<void> {
  const finished = (await readScheduledTaskReceipts(directory))
    .filter(receipt => receipt.taskId === taskId && receipt.state === 'finished' && receipt.historyWritten)
    .sort((a, b) => Date.parse(b.claimedAt) - Date.parse(a.claimedAt))
  for (const receipt of finished.slice(100)) await fs.unlink(receiptPath(directory, receipt.occurrenceId)).catch(() => {})
}
