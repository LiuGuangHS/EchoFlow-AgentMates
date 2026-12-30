import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { isReviewBranch, isReviewCommit, type TaskReviewRange, type TaskReviewRun } from '../../shared/taskSchedule.js'
import { isMobileSidecar } from '../../utils/desktopBundledCli.js'
import { ApiError } from '../middleware/errorHandler.js'
import type { CronTask } from './cronService.js'
import type { SessionService } from './sessionService.js'
import { gitPathKey, readWorkspaceGit } from './workspaceGit.js'

const BATCH_SIZE = 100

export function validateScheduledReview(task: Pick<CronTask, 'review' | 'execution'>): void {
  const review = task.review
  if (review == null) return
  if (!task.execution || !isReviewBranch(review.branch) ||
      (review.startAfter !== undefined && !isReviewCommit(review.startAfter))) {
    throw ApiError.badRequest('Git review requires a session, a local branch and an optional full commit SHA')
  }
}

function sameReviewRange(a: CronTask, b: CronTask): boolean {
  return a.review?.branch === b.review?.branch && a.review?.startAfter === b.review?.startAfter
}

export function sameReviewTarget(a: CronTask, b: CronTask): boolean {
  if (!a.review || !b.review) return !a.review && !b.review
  if (!sameReviewRange(a, b)) return false
  if (a.execution?.kind === 'session' || b.execution?.kind === 'session') {
    return a.execution?.kind === 'session' && b.execution?.kind === 'session' &&
      a.execution.targetSessionId === b.execution.targetSessionId
  }
  return a.folderPath === b.folderPath && a.sourceSessionId === b.sourceSessionId
}

type ReviewSessions = Pick<SessionService, 'getSessionWorkDir' | 'getSessionLaunchInfo'>

async function reviewDirectory(task: CronTask, sessions: ReviewSessions) {
  const folder = task.execution?.kind === 'session'
    ? await sessions.getSessionWorkDir(task.execution.targetSessionId)
    : task.folderPath || (task.sourceSessionId && (await sessions.getSessionLaunchInfo(task.sourceSessionId))?.workDir)
  if (!folder || !isAbsolute(folder)) throw new Error('Scheduled review workspace is unavailable')
  return realpath(folder)
}

async function reviewRepository(task: CronTask, sessions: ReviewSessions) {
  const cwd = await reviewDirectory(task, sessions)
  const result = await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const common = result.stdout.replace(/\r?\n$/, '')
  if (result.code || result.truncated || !isAbsolute(common)) throw new Error('Cannot resolve review repository')
  return gitPathKey(await realpath(common))
}

// A cursor follows the local branch across sessions and linked worktrees.
// Only edit-time progress can travel. Dispatch still requires the exact target.
export async function sameReviewScope(current: CronTask, candidate: CronTask): Promise<boolean> {
  if (sameReviewTarget(current, candidate)) return true
  const state = current.reviewState
  if (!sameReviewRange(current, candidate) || state?.pending || state?.blocked ||
      (!state?.cursor && !state?.firstCommit)) return false
  const { sessionService } = await import('./sessionService.js')
  try {
    const [before, after] = await Promise.all([
      reviewRepository(current, sessionService),
      reviewRepository(candidate, sessionService),
    ])
    return before === after
  } catch {
    throw new ApiError(503, 'Cannot verify the scheduled review repositories. Check both workspaces before changing the target.', 'SCHEDULED_TASK_UNAVAILABLE')
  }
}

type ReviewPlan =
  | { outcome: 'running'; range: TaskReviewRange; workDir: string }
  | { outcome: 'skipped'; range: TaskReviewRange }
  | { outcome: 'diverged' | 'failed'; error: string }

async function git(workDir: string, args: string[]) {
  return readWorkspaceGit(workDir, ['--no-replace-objects', ...args])
}

async function resolveCommit(workDir: string, ref: string): Promise<string | undefined> {
  const result = await git(workDir, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}'])
  if (result.code === 1) return
  const sha = result.stdout.trim()
  if (result.code !== 0 || !isReviewCommit(sha)) throw new Error('Cannot resolve the Git commit')
  return sha
}

// An ordinary merge-base/ancestor check also accepts a merged side branch.
// Count only first parents, then prove the exact ancestor before taking a batch.
async function firstParentDistance(workDir: string, base: string, head: string): Promise<number | undefined> {
  if (base === head) return 0
  if (base.length !== head.length || await resolveCommit(workDir, base) !== base) return
  const count = await git(workDir, ['rev-list', '--first-parent', '--count', base + '..' + head, '--'])
  const distance = Number(count.stdout.trim())
  if (count.code !== 0 || !Number.isSafeInteger(distance) || distance < 0) {
    throw new Error('Cannot read the first-parent history')
  }
  if (distance && await resolveCommit(workDir, head + '~' + distance) === base) return distance
}

async function firstParent(workDir: string, head: string): Promise<string | undefined> {
  const result = await git(workDir, ['rev-list', '--parents', '-1', head, '--'])
  const [commit, parent] = result.stdout.trim().split(' ')
  if (result.code !== 0 || commit !== head || (parent && !isReviewCommit(parent))) {
    throw new Error('Cannot read the first parent of the Git commit')
  }
  if (!parent) {
    const shallow = await git(workDir, ['rev-parse', '--is-shallow-repository'])
    if (shallow.code !== 0 || shallow.stdout.trim() !== 'false') {
      throw new Error('The first parent is unavailable in this shallow repository')
    }
  }
  return parent
}

export async function prepareScheduledReview(
  task: CronTask,
  sessions: ReviewSessions,
): Promise<ReviewPlan> {
  validateScheduledReview(task)
  if (!task.review || isMobileSidecar()) throw new Error('Git review requires a desktop session')
  const { branch, startAfter } = task.review
  const workDir = await reviewDirectory(task, sessions)
  // show-ref --verify uses exactly this local ref. A tag, a remote or a ref
  // named like a revision must never silently stand in for a missing branch.
  const ref = await git(workDir, ['show-ref', '--verify', '--hash', 'refs/heads/' + branch])
  const tip = ref.stdout.trim()
  if (ref.code !== 0 || !isReviewCommit(tip)) throw new Error('Cannot read the local Git branch: ' + branch)
  const diverged = { outcome: 'diverged', error: 'Review baseline is outside the first-parent history. Check the branch and starting commit.' } as const
  const base = task.reviewState?.cursor ?? startAfter
  if (!base) {
    // A failed first review must not move the starting point when new commits arrive.
    const head = task.reviewState?.firstCommit ?? tip
    if (await firstParentDistance(workDir, head, tip) === undefined) return diverged
    const parent = await firstParent(workDir, head)
    return { outcome: 'running', workDir, range: { branch, ...(parent && { base: parent }), head, count: 1 } }
  }
  const distance = await firstParentDistance(workDir, base, tip)
  if (distance === undefined) return diverged
  if (!distance) return { outcome: 'skipped', range: { branch, base, head: tip, count: 0 } }
  const count = Math.min(distance, BATCH_SIZE)
  const head = distance === count ? tip : await resolveCommit(workDir, tip + '~' + (distance - count))
  if (!head) throw new Error('Cannot resolve the end of the Git review batch')
  return { outcome: 'running', workDir, range: { branch, base, head, count } }
}

export function reviewConfirmation(head: string): string {
  return 'REVIEWED ' + head
}

export function scheduledReviewPrompt(prompt: string, range: TaskReviewRange): string {
  const { base, head, count } = range
  return [
    prompt,
    '',
    'Perform a read-only Git code review of this fixed batch of ' + count + ' first-parent commit(s).',
    base
      ? 'Review ' + base + '..' + head + ' (exclusive base, inclusive end). Compare each commit to its first parent, including merges.'
      : 'Review the initial commit ' + head + ' against an empty tree.',
    'Use only the exact commit IDs above, regardless of the checked-out branch, later commits or uncommitted edits. Do not modify the workspace.',
    'Report findings or explicitly state that no issues were found. Only after reviewing the entire batch, end your response with this exact line:',
    reviewConfirmation(head),
  ].join('\n')
}

export function reviewRun(plan: ReviewPlan): TaskReviewRun {
  return 'range' in plan ? { outcome: plan.outcome, range: plan.range } : { outcome: plan.outcome }
}
