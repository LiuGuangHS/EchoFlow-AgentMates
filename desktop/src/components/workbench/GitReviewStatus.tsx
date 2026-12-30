import { useEffect, useRef, useState } from 'react'
import { GitBranch, GitPullRequest } from 'lucide-react'
import { subscribeConnection } from '@/api/connectionLifetime'
import { reviewApi, type GitHead, type GitPrStatus } from '@/api/review'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { CopyButton } from '@/components/ui/CopyButton'
import { useTranslation } from '@/i18n'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { useWorkspaceReviewStore } from '@/stores/workspaceReviewStore'

const PR_MESSAGES = {
  none: 'workspace.review.git.noPr',
  different_head: 'workspace.review.git.differentHead',
  unauthenticated: 'workspace.review.git.signIn',
  rate_limited: 'workspace.review.git.rateLimit',
  offline: 'workspace.review.git.offline',
  unavailable: 'workspace.review.git.noCli',
  error: 'workspace.review.git.failed',
} as const

const REVIEW_MESSAGES = {
  approved: 'workspace.review.git.approved',
  changes_requested: 'workspace.review.git.changesRequested',
  pending: 'workspace.review.git.pending',
  draft: 'workspace.review.git.draft',
  merged: 'workspace.review.git.merged',
  closed: 'workspace.review.git.closed',
} as const

const MERGE_MESSAGES = {
  ready: 'workspace.review.git.ready',
  blocked: 'workspace.review.git.blocked',
  conflicts: 'workspace.review.git.conflicts',
  unknown: 'workspace.review.git.unknown',
} as const

const CHECK_MESSAGES = {
  passed: 'workspace.review.git.checkPassed',
  failed: 'workspace.review.git.checkFailed',
  pending: 'workspace.review.git.checkPending',
  skipped: 'workspace.review.git.checkSkipped',
  unknown: 'workspace.review.git.unknown',
} as const

type CheckDetail = { name: string; status: keyof typeof CHECK_MESSAGES; url?: string }

const CHECK_TONES = {
  passed: 'success',
  failed: 'danger',
  pending: 'info',
  skipped: 'neutral',
  unknown: 'neutral',
} as const

function safeLogUrl(value?: string) {
  if (!value) return
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch {
    return
  }
}

function PullRequestStatus({ pr, head, summaryOnly }: { pr: GitPrStatus & { checkDetails?: CheckDetail[] }; head: GitHead; summaryOnly?: boolean }) {
  const t = useTranslation()
  const phone = getPhoneWorkspace()
  if (pr.state !== 'ok') {
    const failed = pr.state !== 'none' && pr.state !== 'different_head'
    return <span role={failed ? 'alert' : 'status'}>{t(PR_MESSAGES[pr.state])}</span>
  }
  const { checks, checkDetails } = pr
  const hasChecks = checks.failed + checks.passed + checks.pending + checks.unknown > 0
  const finished = pr.review === 'merged' || pr.review === 'closed'
  return (
    <>
      <span role="status" className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span>{t('workspace.review.git.pr', { number: pr.number, status: t(REVIEW_MESSAGES[pr.review]) })}</span>
        {!finished && <Badge wrap className="max-w-full" tone={pr.merge === 'ready' ? 'success' : pr.merge === 'unknown' ? 'neutral' : 'warning'}>
          {t(MERGE_MESSAGES[pr.merge])}
        </Badge>}
        <Badge wrap className="max-w-full" tone={checks.failed ? 'danger' : checks.pending ? 'info' : checks.unknown ? 'warning' : checks.passed ? 'success' : 'neutral'}>
          {hasChecks ? t('workspace.review.git.checks', checks) : t(checkDetails?.length ? 'workspace.review.git.checkSkipped' : 'workspace.review.git.noChecks')}
        </Badge>
      </span>
      {!summaryOnly && Array.isArray(checkDetails) && checkDetails.length > 0 && (
        <details className="w-full min-w-0">
          <summary className="cursor-pointer focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-3">
            {t('workspace.review.git.details', { count: checkDetails.length })}
          </summary>
          <ul className="max-h-48 overflow-y-auto divide-y divide-[var(--color-border)]">
            {checkDetails.map((check, index) => {
              const url = safeLogUrl(check.url)
              return (
                <li key={index} className="flex flex-wrap items-center gap-2 py-1">
                  <span className="min-w-0 flex-1 break-all">{check.name}</span>
                  <Badge tone={CHECK_TONES[check.status]}>
                    {t(CHECK_MESSAGES[check.status])}
                  </Badge>
                  {url && <a href={url} target="_blank" rel="noopener noreferrer" title={url}
                    onClick={phone ? event => {
                      event.preventDefault()
                      phone.openExternal(url)
                    } : undefined}
                    className="inline-flex items-center underline focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] [@media(pointer:coarse)]:min-h-11">
                    {t('workspace.review.git.log')}
                  </a>}
                </li>
              )
            })}
          </ul>
          {checks.failed > 0 && !finished && (
            <CopyButton
              className="py-1 underline focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
              label={t('workspace.review.git.copyTask')}
              copiedLabel={t('common.copied')}
              failedLabel={t('common.copyFailed')}
              text={t('workspace.review.git.task', { number: pr.number, sha: head.headSha ?? '' })}
            />
          )}
        </details>
      )}
    </>
  )
}

function sameHead(current: GitHead, expected: GitHead) {
  return current.revision === expected.revision && current.headSha === expected.headSha &&
    current.branch === expected.branch && current.repository === expected.repository
}

type GitResult = Awaited<ReturnType<typeof reviewApi.getGitStatus>>

export function SidebarGitStatus({ sessionId }: { sessionId: string }) {
  const t = useTranslation()
  const phone = getPhoneWorkspace()
  const [result, setResult] = useState<GitResult | null>(null)
  const [loading, setLoading] = useState(false)
  const snapshot = useRef<{ controller: AbortController; head?: GitHead } | null>(null)

  function clear() {
    snapshot.current?.controller.abort()
    snapshot.current = null
    setLoading(false)
    setResult(null)
  }

  useEffect(() => {
    const disconnect = subscribeConnection(clear)
    const hide = () => { if (document.visibilityState === 'hidden') clear() }
    document.addEventListener('visibilitychange', hide)
    const unsubscribe = useWorkspaceReviewStore.subscribe((next, previous) => {
      if (!snapshot.current) return
      if (next.revisionBySession[sessionId] !== previous.revisionBySession[sessionId]) {
        clear()
      } else if (next.byKey !== previous.byKey) {
        for (const [key, entry] of Object.entries(next.byKey)) {
          if (!key.startsWith(`${sessionId}::`) || !entry?.status || entry.status === previous.byKey[key]?.status) continue
          if (entry.status.source.kind === 'turn') continue
          const head = entry.status.git
          if (!head || !snapshot.current.head || !sameHead(head, snapshot.current.head)) return clear()
        }
      }
    })
    return () => {
      disconnect()
      document.removeEventListener('visibilitychange', hide)
      unsubscribe()
      snapshot.current?.controller.abort()
    }
  }, [sessionId])

  async function query() {
    clear()
    const controller = new AbortController()
    snapshot.current = { controller }
    const { signal } = controller
    setLoading(true)
    try {
      const head = await reviewApi.getGitStatus(sessionId, undefined, { signal })
      if (signal.aborted) return
      if (head.state === 'ok') snapshot.current.head = head
      if (head.state !== 'ok' || !head.repository || !head.branch || !head.headSha) {
        setResult(head)
        return
      }
      const status = await reviewApi.getGitStatus(sessionId, head.revision, { signal })
      if (signal.aborted) return
      setResult(status.state === 'ok' && !sameHead(status, head) ? { state: 'error' } : status)
    } catch {
      if (!signal.aborted) setResult({ state: 'error' })
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }

  return (
    <div className="min-w-0 px-2 py-1 text-xs text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">
      <Button size="sm" variant="ghost" onClick={loading ? clear : query}
        className={phone ? 'min-h-11 max-w-full whitespace-normal' : undefined}
        icon={<GitPullRequest size={14} strokeWidth={1.75} aria-hidden="true" />}>
        {t(loading ? 'common.cancel' : 'workspace.review.git.query')}
      </Button>
      {result?.state === 'ok' ? (
        <div className="flex min-w-0 flex-col gap-1 px-2 py-1">
          <span className="font-mono">{result.branch ?? t('workspace.review.git.detached')} {result.headSha?.slice(0, 10)}</span>
          {!result.headSha && <span>{t('workspace.review.noHead')}</span>}
          {result.pr && <PullRequestStatus pr={result.pr} head={result} summaryOnly={!phone} />}
        </div>
      ) : result && (
        <div role="status">{t(result.state === 'not_git_repo' ? 'workspace.review.notGitRepo'
          : result.state === 'missing_workdir' ? 'workspace.review.missingWorkdir' : 'workspace.review.git.failed')}</div>
      )}
    </div>
  )
}

/** Local Git metadata is available offline. Only an explicit PR request invokes gh. */
export function GitReviewStatus({ sessionId, head, active }: { sessionId: string; head: GitHead; active: boolean }) {
  const t = useTranslation()
  const [request, setRequest] = useState(0)
  const [result, setResult] = useState<{ scope: string; pr: GitPrStatus } | null>(null)
  const [loading, setLoading] = useState(false)
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden')
  const canQuery = Boolean(head.repository && head.headSha && head.branch)
  const scope = JSON.stringify([sessionId, head.revision])

  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  useEffect(() => {
    if (!request || !active || !visible || !canQuery) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    let running = false
    const refresh = async () => {
      if (running || document.visibilityState === 'hidden') return
      running = true
      setLoading(true)
      try {
        const status = await reviewApi.getGitStatus(sessionId, head.revision, { signal })
        if (signal.aborted) return
        if (status.state !== 'ok' || !sameHead(status, head)) {
          setResult(null)
          useWorkspaceReviewStore.getState().invalidateSession(sessionId)
          return
        }
        setResult({ scope, pr: status.pr ?? { state: 'error' } })
      } catch {
        if (!signal.aborted) setResult({ scope, pr: { state: 'error' } })
      } finally {
        running = false
        if (!signal.aborted) setLoading(false)
      }
    }
    void refresh()
    const timer = setInterval(refresh, 60_000)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [active, visible, canQuery, sessionId, scope, head.revision, head.headSha, head.branch, head.repository, request])

  return (
    <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--color-border)] px-3 py-1 text-[12px] text-[var(--color-text-secondary)]">
      <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
        <GitBranch size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
        <span className="truncate" title={head.branch ?? undefined}>{head.branch ?? t('workspace.review.git.detached')}</span>
        {head.headSha ? <span className="font-mono" title={head.headSha}>{head.headSha.slice(0, 10)}</span> : t('workspace.review.noHead')}
      </span>
      {canQuery && <Button size="sm" variant="ghost" loading={loading}
        icon={<GitPullRequest size={14} strokeWidth={1.75} aria-hidden="true" />}
        onClick={() => setRequest(value => value + 1)}>
        {t('workspace.review.git.query')}
      </Button>}
      {loading && <Button size="sm" variant="ghost" onClick={() => setRequest(0)}>
        {t('common.cancel')}
      </Button>}
      {canQuery && result?.scope === scope && <PullRequestStatus pr={result.pr} head={head} />}
    </div>
  )
}
