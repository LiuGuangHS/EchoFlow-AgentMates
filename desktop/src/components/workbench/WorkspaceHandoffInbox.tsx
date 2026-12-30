import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Smartphone, X } from 'lucide-react'
import { api, ApiError, getAuthToken } from '@/api/client'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { useTranslation } from '@/i18n'
import { openHandoff } from '@/lib/workspace/openHandoff'
import { useSessionStore } from '@/stores/sessionStore'
import { useUIStore } from '@/stores/uiStore'
import { handoffRoute, isWorkspaceHandoff, type WorkspaceHandoff } from '../../../../src/shared/workspaceHandoff'

export function WorkspaceHandoffInbox() {
  const t = useTranslation()
  const owner = useSyncExternalStore(subscribeConnection, connectionSignal)
  const [received, setReceived] = useState<{ owner: AbortSignal; item: WorkspaceHandoff } | null>(null)
  const item = received?.owner === owner ? received.item : null
  const [busy, setBusy] = useState(false)
  const action = useRef<AbortController | null>(null)
  const revision = useRef(0)
  const title = useSessionStore(state => item && state.sessions.find(session => session.id === item.sessionId)?.title)

  useEffect(() => {
    setReceived(null)
    setBusy(false)
    if (!getAuthToken()) return
    const controller = new AbortController()
    let loading = false
    let unsupported = false
    const read = async () => {
      if (loading || unsupported || document.hidden || action.current || owner.aborted) return
      const current = revision.current
      loading = true
      try {
        const { pending } = await api.get<{ pending?: unknown }>(handoffRoute + '/inbox', {
          signal: controller.signal, timeout: 5000,
        })
        if (!controller.signal.aborted && !owner.aborted && revision.current === current) {
          setReceived(isWorkspaceHandoff(pending) && pending.expiresAt > Date.now() ? { owner, item: pending } : null)
        }
      } catch (error) {
        if (error instanceof ApiError && [403, 404, 405].includes(error.status)) unsupported = true
        if (!controller.signal.aborted && revision.current === current) setReceived(null)
      } finally {
        loading = false
      }
    }
    void read()
    const timer = setInterval(read, 5000)
    document.addEventListener('visibilitychange', read)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', read)
      controller.abort()
      action.current?.abort()
      action.current = null
    }
  }, [owner])

  async function respond(open: boolean) {
    if (!item || action.current || owner.aborted) return
    revision.current++
    const controller = new AbortController()
    action.current = controller
    setBusy(true)
    try {
      const { id, hostId } = item
      if (open) {
        if (!await openHandoff(item, controller.signal)) throw new Error()
      } else {
        await api.post(handoffRoute + '/dismiss', { id, hostId }, { signal: controller.signal })
      }
    } catch {
      if (!controller.signal.aborted && !owner.aborted) {
        useUIStore.getState().addToast({ type: 'error', message: t('workspace.handoff.stale') })
      }
    } finally {
      if (action.current === controller) {
        action.current = null
        setBusy(false)
        setReceived(null)
      }
    }
  }

  if (!item || owner.aborted) return null
  const { target } = item
  const session = title?.trim() || item.sessionId.slice(0, 8)
  const label = target.kind === 'file' ? session
    : target.kind === 'review' ? t('workspace.handoff.review')
    : target.kind === 'message' ? t('workspace.handoff.message')
    : t('workspace.handoff.session')
  const source = t('workspace.handoff.from', { target: label })
  const line = target.kind === 'file' ? t('workspace.commentLineTarget', { line: target.line }) : ''
  const description = target.kind === 'file' ? [source, target.path, line].join(' · ') : source + ' · ' + session
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1 text-[13px] text-[var(--color-text-primary)]">
      <Smartphone size={16} strokeWidth={1.75} aria-hidden="true" />
      <div className="min-w-0 flex-1" role="status" title={description}>
        <div className="truncate">{target.kind === 'file' ? source : description}</div>
        {target.kind === 'file' && (
          <div className="flex min-w-0 items-center gap-2 text-[12px] text-[var(--color-text-secondary)]">
            <span dir="rtl" className="min-w-0 truncate text-left">
              <span dir="ltr">{target.path}</span>
            </span>
            <span className="shrink-0 tabular-nums">{line}</span>
          </div>
        )}
      </div>
      <Button variant="secondary" size="sm" disabled={busy} onClick={() => void respond(true)}>
        {t('workspace.handoff.open')}
      </Button>
      <IconButton label={t('common.dismissNotification')} size="sm" disabled={busy}
        icon={<X size={16} strokeWidth={1.75} />} onClick={() => void respond(false)} />
    </div>
  )
}
