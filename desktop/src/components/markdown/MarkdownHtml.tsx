import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { HTMLAttributes, ImgHTMLAttributes, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { MediaPlayer } from '@/components/media/MediaPlayer'
import { AuthedImage } from '@/components/chat/AuthedImage'
import { Button } from '@/components/ui/Button'
import { ErrorState } from '@/components/ui/ErrorState'
import { useTranslation } from '@/i18n'

type ImageProps = Pick<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'alt' | 'title' | 'width' | 'height' | 'className'>
type Props = HTMLAttributes<HTMLDivElement> & { html: string; codeBlocks?: ReactNode[] }
type Mount = { element: HTMLElement; codeIndex: number } | { element: HTMLElement; media: ReactNode }

// Only the mounts created below can carry source identity. Raw HTML attributes
// cannot impersonate the URL that passed the caller's image resolver.
const originalImageSources = new WeakMap<HTMLElement, string>()

export function originalMarkdownImageSource(image: HTMLImageElement): string | undefined {
  return image.parentElement ? originalImageSources.get(image.parentElement) : undefined
}

function imageName(src: string, fallback: string): string {
  if (/^(blob:|data:)/i.test(src)) return fallback
  try {
    const url = new URL(src, 'http://markdown.invalid')
    const path = url.searchParams.get('path') ?? decodeURIComponent(url.pathname)
    return path.split(/[\\/]/).filter(Boolean).pop() || fallback
  } catch {
    return fallback
  }
}

function MarkdownImage(props: ImageProps) {
  const t = useTranslation()
  const errorId = useId()
  const [status, setStatus] = useState<'initial' | 'unavailable' | 'failed' | 'retrying'>('initial')
  const [attempt, setAttempt] = useState(0)
  const name = imageName(props.src ?? '', props.alt || t('assistantOutputs.kind.image'))
  const hidden = status !== 'initial'
  const showError = status === 'failed' || status === 'retrying'

  return (
    <>
      <AuthedImage
        {...props}
        key={attempt}
        retryWithCredential={attempt > 0}
        hidden={hidden}
        style={{ display: hidden ? 'none' : undefined }}
        onLoad={() => setStatus('initial')}
        onFailure={setStatus}
      />
      {/* A picture the server will not serve (missing, outside the readable roots)
          is not a fault to retry. Like any image that cannot be shown, it falls
          back to its text alternative. */}
      {status === 'unavailable' && props.alt && (
        <span className="text-[var(--color-text-tertiary)]">{props.alt}</span>
      )}
      {showError && (
        <span className="not-prose my-2 flex max-w-full flex-col gap-2">
          <span id={errorId}>
            <ErrorState
              as="span"
              size="sm"
              title={t('chat.imageLoadFailed')}
              detail={<><span className="block break-all">{name}</span>{t('chat.imageLoadFailedHint')}</>}
            />
          </span>
          <Button
            variant="secondary"
            size="lg"
            className="min-h-11 self-start"
            aria-label={t('chat.retryImage', { name })}
            aria-describedby={errorId}
            loading={status === 'retrying'}
            onClick={(event) => {
              // Images can sit inside links. Retrying belongs to the image only.
              event.preventDefault()
              event.stopPropagation()
              setStatus('retrying')
              setAttempt((previous) => previous + 1)
            }}
          >
            {t(status === 'retrying' ? 'chat.imageRetrying' : 'common.retry')}
          </Button>
        </span>
      )}
    </>
  )
}

/** Keep marked's sanitized structure intact while React owns the interactive children. */
function MarkdownHtmlContent({ html, codeBlocks, ...props }: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  const codeHosts = useRef(new Map<number, HTMLElement>())
  const [mounts, setMounts] = useState<Mount[]>([])

  useLayoutEffect(() => {
    const container = containerRef.current!
    const template = document.createElement('template')
    template.innerHTML = html
    const next: Mount[] = []

    // Only media surviving the resolver get a portal. New HTML discards any
    // previous media instances, including pending retries and their blob URLs.
    template.content.querySelectorAll('[data-md-image]').forEach((node) => node.removeAttribute('data-md-image'))
    template.content.querySelectorAll('img, audio').forEach((image) => {
      const item = {
        src: image.getAttribute('src') ?? undefined,
        alt: image.getAttribute('alt') ?? image.getAttribute('aria-label') ?? '',
        title: image.getAttribute('title') ?? undefined,
        width: image.getAttribute('width') ?? undefined,
        height: image.getAttribute('height') ?? undefined,
        className: image.getAttribute('class') ?? undefined,
      }
      const element = document.createElement('span')
      element.setAttribute('data-md-image', '')
      if (item.src) originalImageSources.set(element, item.src)
      image.replaceWith(element)
      next.push({
        element,
        media: image.localName === 'audio'
          ? <MediaPlayer inline kind="audio" src={item.src!} label={item.alt} />
          : <MarkdownImage {...item} />,
      })
    })

    // Appending prose changes the template even when the viewer is unchanged.
    // Reuse its portal target to keep expansion and keyboard focus.
    const focused = document.activeElement
    const hosts = new Map<number, HTMLElement>()
    template.content.querySelectorAll<HTMLElement>('[data-codeblock-id]').forEach((slot) => {
      const codeIndex = Number(slot.dataset.codeblockId)
      const element = codeHosts.current.get(codeIndex) ?? slot
      if (element !== slot) slot.replaceWith(element)
      hosts.set(codeIndex, element)
      next.push({ element, codeIndex })
    })
    codeHosts.current = hosts
    container.replaceChildren(template.content)
    if (focused instanceof HTMLElement && container.contains(focused)) focused.focus({ preventScroll: true })
    setMounts(next)
  }, [html])

  return (
    <div {...props}>
      <div ref={containerRef} />
      {mounts.map((mount, index) => 'codeIndex' in mount
        ? createPortal(codeBlocks?.[mount.codeIndex], mount.element, `code-${mount.codeIndex}`)
        : createPortal(mount.media, mount.element, `media-${index}`))}
    </div>
  )
}

export function MarkdownHtml({ html, codeBlocks, ...props }: Props) {
  if (!codeBlocks?.length && !/<(?:img|audio)\b/i.test(html)) {
    return <div {...props} dangerouslySetInnerHTML={{ __html: html }} />
  }
  return <MarkdownHtmlContent {...props} html={html} codeBlocks={codeBlocks} />
}
