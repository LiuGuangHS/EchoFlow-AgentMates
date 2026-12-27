import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { deriveReviewState, type PrReviewState } from '../../utils/ghPrStatus.js'
import { readWorkspaceGitHead, type WorkspaceGitHead, type WorkspaceGitIdentity } from './workspaceGit.js'

const execFile = promisify(execFileCallback)

type Checks = { passed: number; failed: number; pending: number; unknown: number }
type CheckDetail = { name: string; status: keyof Checks | 'skipped'; url?: string }
type PendingQuery = { controller: AbortController; viewers: number; result: Promise<GitPrStatus> }
type GitPrStatus =
  | { state: 'none' | 'different_head' | 'unauthenticated' | 'rate_limited' | 'offline' | 'unavailable' | 'error' }
  | {
      state: 'ok'
      number: number
      review: PrReviewState
      merge: 'ready' | 'conflicts' | 'blocked' | 'unknown'
      checks: Checks
      checkDetails: CheckDetail[]
    }

export type WorkspaceGitStatus = WorkspaceGitIdentity & { pr?: GitPrStatus }

function classifyFailure(error: unknown): GitPrStatus {
  const { code, stderr, killed } = error as { code?: string | number; stderr?: string; killed?: boolean }
  if (code === 'ENOENT') return { state: 'unavailable' }
  const message = stderr ?? ''
  if (/rate limit|HTTP 429|too many requests/i.test(message)) return { state: 'rate_limited' }
  if (code === 4 || /gh auth login|not logged in|authentication required|bad credentials|HTTP 401/i.test(message)) {
    return { state: 'unauthenticated' }
  }
  if (killed || /connect|timed? ?out|network|no such host|dial tcp|unreachable/i.test(message)) {
    return { state: 'offline' }
  }
  return { state: 'error' }
}

function logUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return
  const url = new URL(value)
  if (url.protocol === 'https:' && !url.username && !url.password) return url.href
}

function summarizeChecks(checks: unknown[]) {
  const counts = { passed: 0, failed: 0, pending: 0, unknown: 0 }
  const checkDetails: CheckDetail[] = []
  for (const check of checks) {
    const item = check as Record<string, unknown> | null
    let status: CheckDetail['status']
    switch (item?.conclusion || item?.state || item?.status) {
      case 'SUCCESS':
        status = 'passed'
        break
      case 'NEUTRAL':
      case 'SKIPPED':
        status = 'skipped'
        break
      case 'FAILURE':
      case 'CANCELLED':
      case 'TIMED_OUT':
      case 'ERROR':
      case 'ACTION_REQUIRED':
      case 'STARTUP_FAILURE':
      case 'STALE':
        status = 'failed'
        break
      case 'PENDING':
      case 'EXPECTED':
      case 'IN_PROGRESS':
      case 'WAITING':
      case 'QUEUED':
      case 'REQUESTED':
        status = 'pending'
        break
      default:
        status = 'unknown'
    }
    if (status !== 'skipped') counts[status]++
    const label = [item?.name, item?.context].find(value => typeof value === 'string' && value.trim())
    const name = typeof label === 'string' ? label.trim() : `#${checkDetails.length + 1}`
    const url = logUrl(item?.detailsUrl) ?? logUrl(item?.targetUrl)
    checkDetails.push({ name, status, url })
  }
  return { checks: counts, checkDetails }
}

function parsePullRequests(stdout: string, head: WorkspaceGitHead): GitPrStatus {
  const rows: unknown = JSON.parse(stdout)
  if (!Array.isArray(rows)) return { state: 'error' }
  const candidates = rows.filter(row => row?.headRefName === head.branch && row.isCrossRepository === false)
  if (!candidates.length) return { state: 'none' }
  const pr = candidates.find(row => row.state === 'OPEN') ?? candidates[0]
  if (pr.headRefOid !== head.headSha) return { state: 'different_head' }
  if (!Number.isSafeInteger(pr.number) || pr.number < 1 || !['OPEN', 'CLOSED', 'MERGED'].includes(pr.state) ||
      !Array.isArray(pr.statusCheckRollup)) return { state: 'error' }
  const review = pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed'
    : deriveReviewState(pr.isDraft === true, pr.reviewDecision)
  let merge: 'ready' | 'blocked' | 'conflicts' | 'unknown' = 'unknown'
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') merge = 'conflicts'
  else if (pr.isDraft || ['BEHIND', 'BLOCKED', 'DRAFT', 'UNSTABLE'].includes(pr.mergeStateStatus)) merge = 'blocked'
  else if (pr.mergeStateStatus === 'CLEAN' && pr.mergeable === 'MERGEABLE') merge = 'ready'
  return { state: 'ok', number: pr.number, review, merge, ...summarizeChecks(pr.statusCheckRollup) }
}

/** Only the current local checkout can select the repository and branch passed to gh. */
export class GitPrStatusService {
  private readonly pending = new Map<string, PendingQuery>()

  constructor(private readonly gh: readonly [string, ...string[]] = ['gh']) {}

  async getStatus(workDir: string, expectedRevision?: string, signal?: AbortSignal): Promise<WorkspaceGitStatus> {
    const head = await readWorkspaceGitHead(workDir)
    if (head.state !== 'ok' || !head.repository || !head.branch || !head.headSha ||
        head.revision !== expectedRevision || signal?.aborted) return head

    let request = this.pending.get(head.revision)
    if (!request) {
      const controller = new AbortController()
      const result = this.query(workDir, head, head.repository, head.branch, controller.signal)
        .finally(() => {
          if (this.pending.get(head.revision) === request) this.pending.delete(head.revision)
        })
      request = { controller, result, viewers: 0 }
      this.pending.set(head.revision, request)
    }
    const pr = await this.watch(head.revision, request, signal)
    if (!pr || signal?.aborted) return head
    // gh can take several seconds. A checkout, new commit or changed origin
    // during that time supersedes both the PR and its check rollup.
    const current = await readWorkspaceGitHead(workDir)
    return current.state === 'ok' && current.revision === head.revision ? { ...current, pr } : current
  }

  private async watch(revision: string, request: PendingQuery, signal?: AbortSignal) {
    request.viewers++
    let cancel!: () => void
    const cancelled = new Promise<undefined>(resolve => { cancel = () => resolve(undefined) })
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      return await Promise.race([request.result, cancelled])
    } finally {
      signal?.removeEventListener('abort', cancel)
      request.viewers--
      if (!request.viewers && this.pending.get(revision) === request) {
        this.pending.delete(revision)
        request.controller.abort()
      }
    }
  }

  private async query(workDir: string, head: WorkspaceGitHead, repository: string, branch: string, signal: AbortSignal): Promise<GitPrStatus> {
    try {
      const [command, ...args] = this.gh
      const { stdout } = await execFile(command, [
        ...args,
        'pr', 'list', '--repo', `github.com/${repository}`, '--head', branch, '--state', 'all', '--limit', '10',
        '--json', 'number,state,isDraft,headRefName,headRefOid,isCrossRepository,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup',
      ], {
        cwd: workDir, signal, timeout: 8_000, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8',
        env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1' },
      })
      return parsePullRequests(stdout, head)
    } catch (error) {
      return classifyFailure(error)
    }
  }
}
