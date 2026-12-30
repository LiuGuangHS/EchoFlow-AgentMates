import { useEffect, useRef } from 'react'
import { ApiError } from '@/api/client'
import { reviewApi } from '@/api/review'
import { useWorkspaceReviewStore } from '@/stores/workspaceReviewStore'
import { reviewSourceKey, type WorkspaceReviewSource } from './types'

/** Revalidate only the visible live comparison; stable revisions preserve cached diffs and scroll. */
export function useWorkspaceReviewRefresh(
  sessionId: string,
  source: WorkspaceReviewSource,
  active: boolean,
  isCurrent?: () => boolean,
) {
  const revision = useWorkspaceReviewStore(state => state.revisionBySession[sessionId] ?? 0)
  const trigger = useRef<() => void>(() => {})
  const sourceKey = reviewSourceKey(source)
  useEffect(() => {
    if (!active || source.kind === 'turn' || source.kind === 'commit') return
    const abort = new AbortController()
    let running = false
    const retired = () => abort.signal.aborted || (isCurrent && !isCurrent())
    const check = async () => {
      const store = useWorkspaceReviewStore.getState()
      if (retired() || running || document.visibilityState === 'hidden' || store.isWriting(sessionId) || store.getEntry(sessionId, source).loading) return
      const previous = store.getEntry(sessionId, source).status
      running = true
      try {
        const next = await reviewApi.getRevision(sessionId, source, { signal: abort.signal })
        if (retired() || store.isWriting(sessionId)) return
        const current = store.getEntry(sessionId, source)
        if (current.loading || (isCurrent && current.status !== previous)) return
        if (next.snapshot !== current.status?.snapshot || next.state !== current.status?.state || next.error !== current.status?.error) {
          await store.load(sessionId, source, { force: true, signal: abort.signal })
        }
      } catch (error) {
        // A paired host can withdraw access while a patch is on screen.
        // A transient failure still leaves the last readable payload intact.
        const current = store.getEntry(sessionId, source)
        if (isCurrent && !retired() && !current.loading && current.status === previous &&
          error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          store.clearGitReview(sessionId, source)
        }
      } finally {
        running = false
      }
    }
    trigger.current = () => { void check() }
    trigger.current()
    const timer = setInterval(trigger.current, 5_000)
    window.addEventListener('focus', trigger.current)
    document.addEventListener('visibilitychange', trigger.current)
    return () => {
      abort.abort()
      clearInterval(timer)
      window.removeEventListener('focus', trigger.current)
      document.removeEventListener('visibilitychange', trigger.current)
      trigger.current = () => {}
    }
    // sourceKey is the canonical identity; UI reconstruction of the same source must not restart probes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, sourceKey, active, isCurrent])
  useEffect(() => { trigger.current() }, [revision])
}
