import { Image as ImageIcon, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { connectionSignal } from '@/api/connectionLifetime'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ErrorState } from '@/components/ui/ErrorState'
import { IconButton } from '@/components/ui/IconButton'
import { Modal } from '@/components/ui/Modal'
import { ZoomableImage } from '@/components/ui/ZoomableImage'
import { useTranslation } from '@/i18n'
import { extractMcpImages, fetchMcpImage } from '@/lib/mcpImages'
import { isPhoneWorkspaceMode } from '@/lib/phoneWorkspace'
import { isPublicAccessRuntime } from '@/lib/publicAccessRuntime'
import { extractToolResultImages } from '@/lib/toolResultContent'

export function McpImageLinks({ content, className = '' }: { content: unknown; className?: string }) {
  const t = useTranslation()
  const { urls, maxBytes } = useMemo(
    () => extractMcpImages(content, extractToolResultImages(content).images),
    [content],
  )
  const [selected, setSelected] = useState<URL | null>(null)
  if (!urls.length) return null
  if (isPhoneWorkspaceMode() || isPublicAccessRuntime()) {
    return <p className={`text-xs text-[var(--color-text-secondary)] ${className}`}>{t('chat.externalImage.remote')}</p>
  }

  return (
    <div className={`flex flex-wrap gap-2 ${className}`}>
      {urls.map((url, index) => (
        <Button
          key={url.href}
          variant="secondary"
          size="base"
          className="max-w-full"
          icon={<ImageIcon size={15} strokeWidth={1.75} aria-hidden="true" />}
          onClick={() => setSelected(url)}
        >
          <span className="truncate">
            {t('chat.externalImage.view', { index: index + 1, count: urls.length, host: url.host })}
          </span>
        </Button>
      ))}
      {/* A new result has its own URL objects, even if it repeats an earlier link. */}
      {selected && urls.includes(selected) && (
        <Preview key={selected.href} url={selected} maxBytes={maxBytes} onClose={() => setSelected(null)} />
      )}
    </div>
  )
}

function Preview({ url, maxBytes, onClose }: { url: URL; maxBytes: number; onClose: () => void }) {
  const t = useTranslation()
  const [attempt, setAttempt] = useState(0)
  const [source, setSource] = useState<string | null>(null)
  const load = () => {
    setSource(null)
    setAttempt(previous => previous + 1)
  }
  useLayoutEffect(() => {
    const owner = connectionSignal()
    owner.addEventListener('abort', onClose, { once: true })
    return () => owner.removeEventListener('abort', onClose)
  }, [onClose])
  useEffect(() => {
    if (!attempt) return
    const request = new AbortController()
    let objectUrl: string | undefined
    const timer = window.setTimeout(() => {
      request.abort()
      setSource('')
    }, 15_000)
    void fetchMcpImage(url, maxBytes, request.signal).then(blob => {
      if (request.signal.aborted) return
      objectUrl = URL.createObjectURL(blob)
      setSource(objectUrl)
    }).catch(() => {
      if (!request.signal.aborted) setSource('')
    }).finally(() => window.clearTimeout(timer))
    return () => {
      window.clearTimeout(timer)
      request.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [attempt, url, maxBytes])

  if (!attempt) {
    return (
      <ConfirmDialog
        open
        title={t('chat.externalImage.title')}
        body={<span className="break-all">{t('chat.externalImage.confirm', { host: url.host })}</span>}
        confirmLabel={t('chat.externalImage.load')}
        cancelLabel={t('common.cancel')}
        confirmVariant="primary"
        onConfirm={load}
        onClose={onClose}
      />
    )
  }

  return (
    <Modal open title={url.host} variant="lightbox" onClose={onClose}>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex shrink-0 items-center justify-between gap-4 p-4">
          <span className="truncate text-sm">{url.host}</span>
          <IconButton
            icon={<X size={22} strokeWidth={1.75} aria-hidden="true" />}
            label={t('common.close')}
            size="2xl"
            shape="circle"
            surface="lightbox"
            onClick={onClose}
          />
        </div>
        {source ? (
          <ZoomableImage
            src={source}
            alt={url.host}
            surface="lightbox"
            onError={() => setSource('')}
            labels={{
              group: t('workspace.zoom.group'),
              zoomIn: t('workspace.zoom.in'),
              zoomOut: t('workspace.zoom.out'),
              fit: t('workspace.zoom.fitWindow'),
            }}
          />
        ) : source === null ? (
          <div className="m-auto" role="status">{t('common.loading')}</div>
        ) : (
          <ErrorState
            className="m-auto max-w-md"
            title={t('chat.imageLoadFailed')}
            detail={t('chat.externalImage.failed')}
            retryLabel={t('common.retry')}
            onRetry={load}
          />
        )}
      </div>
    </Modal>
  )
}
