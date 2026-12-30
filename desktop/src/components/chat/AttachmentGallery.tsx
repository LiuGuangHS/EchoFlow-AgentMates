import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, RefObject } from 'react'
import { ChevronDown, Folder, MessageSquare, MousePointerClick, X } from 'lucide-react'
import { useTranslation, type TranslationKey } from '../../i18n'
import { attachmentImageSource } from '../../lib/attachmentImages'
import { getDesktopHost } from '../../lib/desktopHost'
import { isAbsoluteLocalPath } from '../../lib/handlePreviewLink'
import { isTouchH5Document } from '../../lib/touchH5'
import { buildOpenWithItems, describeFileType, type OpenWithItem } from '../../lib/openWithItems'
import { useOpenTargetStore } from '../../stores/openTargetStore'
import { useUIStore } from '../../stores/uiStore'
import { useDismissable } from '@/hooks/useDismissable'
import { OpenWithMenu } from '@/components/composite/OpenWithMenu'
import { Badge } from '@/components/ui/Badge'
import { FileTypeIcon } from '@/components/ui/FileTypeIcon'
import { IconButton } from '@/components/ui/IconButton'
import { Tooltip } from '@/components/ui/Tooltip'
import { ImageGalleryModal } from './ImageGalleryModal'
import { ConversationImageGalleryContext, sameGalleryImage, type GalleryImage } from './conversationImageGallery'

export type AttachmentPreview = {
  id?: string
  type: 'image' | 'file'
  name: string
  path?: string
  data?: string
  mimeType?: string
  previewUrl?: string
  isDirectory?: boolean
  lineStart?: number
  lineEnd?: number
  diffSide?: 'old' | 'new'
  hunkId?: string
  review?: { snapshot: string; version: number }
  note?: string
  referenceKind?: 'chat-selection'
  quote?: string
  selectionNumber?: number
}

const FILE_ICON_ACCENTS: Record<string, string> = {
  picture_as_pdf: '#d14343',
  docs: '#3f6ecf',
  markdown: '#4d6b8a',
  text_snippet: '#667085',
  table_chart: '#24845b',
  slideshow: '#c85b2b',
  folder_zip: '#a46a17',
  code: '#7656b5',
  audio_file: '#ad477c',
  video_file: '#6655b8',
  html: '#c05d2c',
  image: '#24899a',
  folder: '#a46a17',
  insert_drive_file: '#667085',
}

function fileIconAccent(icon: string): string {
  return FILE_ICON_ACCENTS[icon] ?? FILE_ICON_ACCENTS.insert_drive_file!
}

type Props = {
  attachments: AttachmentPreview[]
  variant?: 'composer' | 'message'
  onRemove?: (id: string) => void
  onFocusEditor?: () => void
}

type AttachmentImage = GalleryImage & { key: string }

type OpenWithRequest = {
  attachment: AttachmentPreview
  index: number
  path: string
  triggerEl: HTMLButtonElement
}

function canUseTrigger(trigger: HTMLElement) {
  if (document.hidden || !trigger.isConnected) return false
  if (trigger.matches(':disabled, [aria-disabled="true"], [contenteditable="false"]')) return false
  if (trigger.closest('[hidden], [inert], [aria-hidden="true"]')) return false
  if (trigger.checkVisibility) return trigger.checkVisibility({ visibilityProperty: true })
  for (let node: HTMLElement | null = trigger; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  return true
}

// The tray can unmount during removal. Only its original, still available
// editor may reclaim focus after that commit.
export function useAttachmentEditorFocus(
  editor: RefObject<{ focus(): void }>,
  container: RefObject<HTMLElement>,
  enabled: boolean,
  owner?: string | number | null,
) {
  const scope = useMemo(() => ({ owner, enabled }), [owner, enabled])
  const current = useRef(scope)
  useLayoutEffect(() => { current.current = scope }, [scope])

  return useCallback(() => {
    if (!scope.enabled || current.current !== scope) return
    if (container.current && canUseTrigger(container.current)) editor.current?.focus()
  }, [scope, container, editor])
}

function removalFocusTarget(tray: HTMLElement, index: number) {
  // Prefer the next preview, then work backwards. A read-only file can
  // have no focusable control at all.
  const cards = Array.from(tray.children)
  const neighbors = [...cards.slice(index + 1), ...cards.slice(0, index).reverse()]
  for (const card of neighbors) {
    const action = card.querySelector('button')
    if (action && canUseTrigger(action)) return action
  }
}

export function AttachmentGallery({ attachments, variant = 'message', onRemove, onFocusEditor }: Props) {
  const t = useTranslation()
  const conversationImages = useContext(ConversationImageGalleryContext)
  const [selection, setSelection] = useState<{ image: AttachmentImage; snapshot?: AttachmentImage[] } | null>(null)
  const [openWith, setOpenWith] = useState<{
    request: OpenWithRequest
    menu?: { items: OpenWithItem[]; anchor: DOMRect }
  } | null>(null)
  const messageTrayRef = useRef<HTMLDivElement>(null)
  // A path-backed preview can fail (file moved, or outside the paths the local
  // server is allowed to serve); those attachments fall back to the file card.
  const [unloadableImages, setUnloadableImages] = useState<ReadonlyMap<string, string>>(() => new Map())
  const desktopHost = getDesktopHost()

  const { thumbnails, images, previewableImageCount } = useMemo(() => {
    const images: AttachmentImage[] = []
    const occurrences = new Map<string, number>()
    let previewableImageCount = 0
    const thumbnails = attachments.map((attachment) => {
      if (attachment.type !== 'image') return
      const src = attachmentImageSource(attachment)
      if (!src) return
      // Load failures must not change the authored layout or renumber duplicate files.
      previewableImageCount++
      const identity = JSON.stringify([attachment.id, attachment.path, attachment.id ? null : attachment.name])
      const occurrence = occurrences.get(identity) ?? 0
      occurrences.set(identity, occurrence + 1)
      const key = `${identity}:${occurrence}`
      if (unloadableImages.get(key) === src) return
      const image = { key, src, name: attachment.name, path: attachment.path }
      images.push(image)
      return image
    })
    return { thumbnails, images, previewableImageCount }
  }, [attachments, unloadableImages])

  const markImageUnloadable = (image: AttachmentImage) => {
    setUnloadableImages((previous) => new Map(previous).set(image.key, image.src))
  }

  const selectImage = (image: AttachmentImage) => {
    // History merges equal pixels. Keep the clicked original as their representative
    // and leave subsequent cross-message navigation to the modal's opening snapshot.
    const snapshot = conversationImages
      ? images.filter((candidate) => candidate === image || !sameGalleryImage(candidate, image))
      : undefined
    setSelection({ image, snapshot })
  }

  const gallery = selection?.snapshot ?? images
  const activeImageIndex = selection
    ? gallery.findIndex((image) => image.key === selection.image.key && image.src === selection.image.src)
    : -1
  const imageOpen = activeImageIndex >= 0
  if (selection && !imageOpen) setSelection(null)

  // Past its height cap the composer tray scrolls, so a card added out of view
  // would look as if the add did nothing. Scroll just far enough to show the
  // newest one. Not always the last card: uploads are listed ahead of
  // references. Every composer attachment carries an id.
  const composerTrayRef = useRef<HTMLDivElement>(null)
  const shownAttachmentIdsRef = useRef<ReadonlyArray<string | undefined> | null>(null)
  useLayoutEffect(() => {
    const ids = attachments.map((attachment) => attachment.id)
    const shown = shownAttachmentIdsRef.current
    shownAttachmentIdsRef.current = ids
    const tray = composerTrayRef.current
    if (!tray || !shown) return
    let addedIndex = -1
    for (let index = ids.length - 1; index >= 0 && addedIndex < 0; index -= 1) {
      if (ids[index] && !shown.includes(ids[index])) addedIndex = index
    }
    // Adding a reference that is already attached moves its card to the end.
    if (addedIndex < 0 && ids.length === shown.length && ids[ids.length - 1] !== shown[shown.length - 1]) {
      addedIndex = ids.length - 1
    }
    const card = tray.children[addedIndex]
    if (!card) return
    const trayBox = tray.getBoundingClientRect()
    const cardBox = card.getBoundingClientRect()
    if (cardBox.bottom > trayBox.bottom) tray.scrollTop += cardBox.bottom - trayBox.bottom
    else if (cardBox.top < trayBox.top) tray.scrollTop -= trayBox.top - cardBox.top
  }, [attachments])

  useEffect(() => {
    if (!imageOpen) return
    return () => {
      // Modal restores the opener unless its thumbnail disappeared.
      if (document.activeElement !== document.body) return
      const tray = composerTrayRef.current ?? messageTrayRef.current
      const next = tray?.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')
      if (next && canUseTrigger(next)) next.focus()
    }
  }, [imageOpen])

  const showOpenFailure = useCallback((name: string) => {
    useUIStore.getState().addToast({
      type: 'error',
      message: t('attachments.openFailed', { name }),
    })
  }, [t])

  const request = openWith?.request
  const closeOpenWith = useCallback(() => setOpenWith(null), [])
  // Once mounted, OpenWithMenu owns dismissal and keyboard focus.
  useDismissable({
    open: !!request && !openWith?.menu,
    refs: [],
    triggerRef: { current: request?.triggerEl ?? null },
    onDismiss: closeOpenWith,
    event: 'mousedown',
    stopEscapePropagation: true,
    closeOnViewportChange: true,
  })

  useLayoutEffect(() => {
    if (!request) return
    const { attachment, path, triggerEl } = request
    // The same DOM button can be reused for a different file with the same name.
    if (variant === 'message' && attachments[request.index] === attachment && attachment.path === path && triggerEl.isConnected) return
    closeOpenWith()
    if (document.activeElement === document.body || document.activeElement?.getAttribute('role') === 'menuitem') {
      const next = messageTrayRef.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
      if (next && canUseTrigger(next)) next.focus()
    }
  }, [request, attachments, variant, closeOpenWith])

  useLayoutEffect(() => {
    if (!request) return
    const { attachment, path, triggerEl } = request
    let current = true
    const isCurrent = () => current && attachment.path === path && canUseTrigger(triggerEl)
    // A retained transcript can disappear while the menu portal stays on body.
    const dismissIfHidden = () => {
      if (!isCurrent()) closeOpenWith()
    }
    const observer = new MutationObserver(dismissIfHidden)
    for (let node: HTMLElement | null = triggerEl; node; node = node.parentElement) {
      observer.observe(node, { attributeFilter: ['hidden', 'inert', 'aria-hidden', 'class', 'style', 'disabled'] })
    }
    document.addEventListener('visibilitychange', dismissIfHidden)

    void useOpenTargetStore.getState().getTargetsForPath(path).then((targets) => {
      if (!isCurrent()) return
      const items = buildOpenWithItems(
        { kind: 'file', absolutePath: path },
        targets,
        {
          openInAppBrowser: () => {},
          openSystem: (file) => {
            if (!isCurrent()) return
            void desktopHost.shell.openPath(file).catch(() => showOpenFailure(attachment.name))
          },
          openWorkspacePreview: () => {},
          openTarget: (targetId, file) => {
            if (!isCurrent()) return
            void useOpenTargetStore.getState().openTarget(targetId, file)
              .catch(() => showOpenFailure(attachment.name))
          },
          t: (key, vars) => t(key as TranslationKey, vars),
        },
      )
      const menu = { items, anchor: triggerEl.getBoundingClientRect() }
      setOpenWith((previous) => previous?.request === request ? { request, menu } : previous)
    }).catch(() => {
      if (!isCurrent()) return
      closeOpenWith()
      showOpenFailure(attachment.name)
    })
    return () => {
      current = false
      observer.disconnect()
      document.removeEventListener('visibilitychange', dismissIfHidden)
    }
  }, [request, desktopHost, closeOpenWith, showOpenFailure, t])

  if (attachments.length === 0) return null

  const isComposer = variant === 'composer'
  const touch = isComposer && isTouchH5Document()
  const isSelectionBatch = !isComposer && attachments.length > 1 && attachments.every((attachment) =>
    attachment.type === 'image' && typeof attachment.selectionNumber === 'number')

  function removeAttachment(event: ReactMouseEvent<HTMLButtonElement>, id: string, index: number) {
    const trigger = event.currentTarget
    const tray = composerTrayRef.current
    // Only a keyboard activation should bring up an editor on a phone.
    const restoreFocus = tray && document.activeElement === trigger && canUseTrigger(trigger)
    const target = restoreFocus ? removalFocusTarget(tray, index) : null
    const focusEditor = !touch || event.detail === 0 ? onFocusEditor : undefined
    onRemove?.(id)
    if (!restoreFocus || (!target && !focusEditor)) return
    // Removing the last item unmounts the entire tray. Respect any focus
    // chosen by the parent while committing the update.
    queueMicrotask(() => {
      if (trigger.isConnected || document.activeElement !== document.body || document.hidden) return
      if (!target) focusEditor?.()
      else if (canUseTrigger(target)) target.focus()
    })
  }

  const openLocalAttachment = (attachment: AttachmentPreview) => {
    if (!attachment.path) return
    void desktopHost.shell.openPath(attachment.path).catch(() => showOpenFailure(attachment.name))
  }

  const openAttachmentWith = (
    event: ReactMouseEvent<HTMLButtonElement>,
    attachment: AttachmentPreview,
    index: number,
  ) => {
    event.stopPropagation()
    const triggerEl = event.currentTarget
    if (request?.triggerEl === triggerEl) {
      closeOpenWith()
      return
    }
    if (!attachment.path || !canUseTrigger(triggerEl)) return
    setOpenWith({ request: { attachment, index, path: attachment.path, triggerEl } })
  }

  return (
    <>
      {isSelectionBatch ? (
        <div
          ref={messageTrayRef}
          data-testid="preview-selection-batch"
          aria-label={t('attachments.selectionBatch', { count: attachments.length })}
          className="grid w-full max-w-[520px] grid-cols-2 gap-px overflow-hidden rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-border)]"
        >
          {attachments.map((attachment, index) => {
            const image = thumbnails[index]
            if (!image) return null
            const isLastOddItem = attachments.length % 2 === 1 && index === attachments.length - 1
            const note = attachment.note?.trim()
            return (
              <button
                key={image.key}
                type="button"
                data-selection-number={attachment.selectionNumber}
                aria-haspopup="dialog"
                aria-label={t('attachments.selectionItem', {
                  number: attachment.selectionNumber!,
                  name: attachment.name,
                })}
                title={note || attachment.name}
                onClick={() => selectImage(image)}
                className={[
                  'group/selection min-w-0 bg-[var(--color-surface-container-low)] text-left',
                  'focus-visible:relative focus-visible:z-[1] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)]',
                  isLastOddItem ? 'col-span-2' : '',
                ].join(' ')}
              >
                <span className="relative block h-28 overflow-hidden bg-[var(--color-surface)]">
                  <img
                    src={image.src}
                    alt=""
                    onError={() => markImageUnloadable(image)}
                    className="h-full w-full object-cover transition-transform duration-150 group-hover/selection:scale-[1.015] motion-reduce:transition-none"
                  />
                  <Badge
                    tone="brand"
                    size="sm"
                    pill={false}
                    mono
                    bordered
                    className="absolute left-2 top-2 shadow-[var(--shadow-card)]"
                  >
                    {attachment.selectionNumber}
                  </Badge>
                </span>
                <span className="flex min-h-11 min-w-0 items-center gap-2 border-t border-[var(--color-border)] px-2.5 py-1.5">
                  <span className="shrink-0 font-mono text-[11px] font-medium text-[var(--color-text-secondary)]">
                    {attachment.name}
                  </span>
                  {note && (
                    <span className="min-w-0 truncate text-[11px] text-[var(--color-text-tertiary)]">
                      {note}
                    </span>
                  )}
                </span>
              </button>
            )
          })}
        </div>
      ) : (
      // The composer's cards wrap, so without a cap every few references add a
      // row and the composer grows until the transcript above it is gone
      // (#1838). Two rows and part of a third stay in view; the rest scroll.
      // Leave room for focus rings inside the scroll box.
      <div
        ref={isComposer ? composerTrayRef : messageTrayRef}
        data-testid={isComposer ? 'composer-attachment-tray' : undefined}
        className={isComposer
          ? '-m-1 flex max-h-[min(188px,24dvh)] flex-wrap items-center gap-2 overflow-y-auto overscroll-contain p-1'
          : 'flex max-w-full flex-wrap justify-end gap-2'}
      >
        {attachments.map((attachment, index) => {
          const image = thumbnails[index]
          const imageId = isComposer && attachment.type === 'image' && onRemove && attachment.id
          const remove = imageId ? (
            <IconButton
              icon={<X size={touch ? 18 : 14} strokeWidth={1.75} aria-hidden="true" />}
              label={t('attachments.remove', { name: attachment.name })}
              size={touch ? '2xl' : 'xs'}
              tone="secondary"
              hoverTone="danger"
              shape="circle"
              onClick={event => removeAttachment(event, imageId, index)}
            />
          ) : null
          if (image) {
            const selectionNote = attachment.note?.trim()
            const hasSelectionNote = !isComposer && !!selectionNote
            return (
              <div
                key={image.key}
                className={remove
                  ? 'flex max-w-full flex-wrap items-center gap-1 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-1'
                  : 'relative flex max-w-full flex-col items-end gap-1.5'}
              >
                <button
                  type="button"
                  aria-label={t('attachments.open', { name: attachment.name })}
                  aria-haspopup="dialog"
                  onClick={() => selectImage(image)}
                  className={
                    isComposer
                      ? 'overflow-hidden rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-low)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]'
                      : 'overflow-hidden rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-low)] text-left transition-[border-color] hover:border-[var(--color-outline)] motion-reduce:transition-none'
                  }
                >
                  <img
                    src={image.src}
                    alt={attachment.name}
                    onError={() => markImageUnloadable(image)}
                    className={
                      isComposer
                        ? 'h-16 w-16 object-cover'
                        : previewableImageCount === 1
                          ? 'max-h-[340px] w-full max-w-[360px] object-cover'
                          : 'h-28 w-28 object-cover'
                    }
                  />
                </button>
                {hasSelectionNote && (
                  // `delay={0}` reproduces the CSS-transition tooltip this
                  // replaced, which appeared the moment the pointer landed.
                  <Tooltip
                    placement="top-end"
                    delay={0}
                    className="max-w-[min(340px,calc(100vw-3rem))] text-[13px]"
                    content={
                      <>
                        <span className="block text-[11px] font-medium opacity-70">
                          {t('attachments.selectionNoteTitle')}
                        </span>
                        <span className="mt-1 block whitespace-pre-wrap break-words">
                          {selectionNote}
                        </span>
                      </>
                    }
                  >
                    <span
                      aria-label={t('attachments.selectionNote', { note: selectionNote })}
                      title={selectionNote}
                      tabIndex={0}
                      className={[
                        'inline-flex h-7 max-w-[260px] items-center gap-1.5 rounded-full border',
                        'border-[var(--color-border)] bg-[var(--color-surface-container-low)] px-2.5',
                        'text-[12px] font-medium leading-none text-[var(--color-text-primary)]',
                        'transition-colors hover:border-[var(--color-primary-fixed-dim)] hover:bg-[var(--color-surface-container)]',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] focus-visible:ring-offset-2',
                      ].join(' ')}
                    >
                      <MousePointerClick size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
                      <span className="min-w-0 truncate">{attachment.name}</span>
                    </span>
                  </Tooltip>
                )}
                {remove}
              </div>
            )
          }

          if (attachment.diffSide) {
            const lineRange = attachment.lineStart
              ? `L${attachment.lineStart}${attachment.lineEnd && attachment.lineEnd !== attachment.lineStart ? `-L${attachment.lineEnd}` : ''}`
              : ''
            const location = [
              attachment.path || attachment.name,
              '·',
              t(`workspace.diffReview.side.${attachment.diffSide}`),
              lineRange,
            ]
              .filter(Boolean)
              .join(' ')
            const note = attachment.note?.trim()
            const quotePreview = attachment.quote?.trim().replace(/\s+/g, ' ')
            const review = attachment.review
            const prefix = review?.snapshot.slice(0, 12)
            const version = review && prefix && t('workspace.review.note.version', {
              version: review.version,
              snapshot: attachments.some(other => other.review?.snapshot.startsWith(prefix) && other.review.snapshot !== review.snapshot)
                ? review.snapshot : prefix,
            })

            return (
              <div
                key={attachment.id || `${attachment.name}-${index}`}
                data-testid="diff-comment-card"
                className="group/diff-comment flex max-w-[min(420px,100%)] min-w-[min(240px,100%)] items-start gap-2 rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] px-2.5 py-2 text-left"
              >
                <MessageSquare aria-hidden="true" size={15} className="mt-0.5 shrink-0 text-[var(--color-text-tertiary)]" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[11px] font-medium text-[var(--color-text-tertiary)]">
                    {location}
                  </span>
                  {review && version && (
                    <span className="block text-[11px] text-[var(--color-text-secondary)] [overflow-wrap:anywhere]" title={review.snapshot}>
                      {version}
                    </span>
                  )}
                  {note && (
                    <span className="mt-0.5 block text-[13px] font-medium leading-5 text-[var(--color-text-primary)] [overflow-wrap:anywhere]">
                      {note}
                    </span>
                  )}
                  {quotePreview && (
                    <span className="mt-0.5 block truncate font-mono text-[11px] leading-4 text-[var(--color-text-tertiary)]">
                      {quotePreview}
                    </span>
                  )}
                </span>
                {onRemove && attachment.id && (
                  <IconButton
                    icon={<X aria-hidden="true" size={14} />}
                    label={t('attachments.remove', { name: version ? `${location} · ${version}` : attachment.name })}
                    size="2xs"
                    tone="muted"
                    onClick={event => removeAttachment(event, attachment.id!, index)}
                  />
                )}
              </div>
            )
          }

          const lineLabel = attachment.lineStart
            ? `:L${attachment.lineStart}${attachment.lineEnd && attachment.lineEnd !== attachment.lineStart ? `-L${attachment.lineEnd}` : ''}`
            : ''
          const quotePreview = attachment.quote?.trim().replace(/\s+/g, ' ')
          const hasQuotePreview = !!quotePreview
          const note = attachment.note?.trim()
          const typeInfo = describeFileType(attachment.path || attachment.name)
          const fileIcon = attachment.isDirectory ? 'folder' : typeInfo.icon
          const typeLabel = attachment.referenceKind === 'chat-selection' ? t('chat.selectedText') : attachment.isDirectory
            ? t('openWith.fileType.file')
            : typeInfo.ext || t(typeInfo.categoryKey as TranslationKey)
          const canOpenLocally =
            !isComposer &&
            !!attachment.path &&
            isAbsoluteLocalPath(attachment.path) &&
            desktopHost.isDesktop &&
            desktopHost.capabilities.shell

          const fileVisual = (
            <>
              <span
                aria-hidden="true"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--color-surface)] shadow-[inset_0_0_0_1px_var(--color-border)]"
                style={{ color: fileIconAccent(fileIcon) }}
              >
                {attachment.isDirectory
                  ? <Folder size={18} strokeWidth={1.75} aria-hidden="true" />
                  : <FileTypeIcon path={attachment.path || attachment.name} size={20} />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block min-w-0 max-w-[260px] truncate text-[13px] font-medium leading-5 text-[var(--color-text-primary)]">
                  {attachment.name}{lineLabel}
                </span>
                <span className="block truncate text-[11px] leading-4 text-[var(--color-text-tertiary)]">
                  {typeLabel}
                </span>
                {note && (
                  <span className="mt-0.5 block max-w-[320px] whitespace-pre-wrap break-words text-[13px] leading-5 text-[var(--color-text-primary)]">
                    {note}
                  </span>
                )}
                {hasQuotePreview && (
                  <span className="mt-0.5 block max-w-[320px] truncate font-mono text-[11px] leading-4 text-[var(--color-text-tertiary)]">
                    {quotePreview}
                  </span>
                )}
              </span>
            </>
          )

          if (canOpenLocally) return (
            <div
              key={attachment.id || `${attachment.name}-${index}`}
              data-file-extension={typeInfo.ext || undefined}
              className={[
                'group/file inline-flex max-w-full min-w-[220px] items-stretch overflow-hidden rounded-[var(--radius-lg)] border border-[var(--color-border)]',
                'bg-[var(--color-surface-container-lowest)] text-[var(--color-text-secondary)]',
                'transition-colors hover:border-[var(--color-outline)] hover:bg-[var(--color-surface-container)]',
              ].join(' ')}
            >
              <button
                type="button"
                onClick={() => openLocalAttachment(attachment)}
                aria-label={t('attachments.open', { name: attachment.name })}
                title={attachment.path}
                className="flex min-h-12 min-w-0 flex-1 items-center gap-2.5 px-2.5 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)]"
              >
                {fileVisual}
              </button>
              <button
                type="button"
                onClick={(event) => openAttachmentWith(event, attachment, index)}
                onBlur={(event) => {
                  if (request?.triggerEl === event.currentTarget && !openWith?.menu) closeOpenWith()
                }}
                aria-haspopup="menu"
                aria-expanded={request?.index === index && !!openWith?.menu}
                aria-label={t('openWith.title')}
                title={t('openWith.title')}
                className="flex w-9 shrink-0 items-center justify-center border-l border-[var(--color-border)] text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)]"
              >
                <ChevronDown size={14} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
          )

          return (
            <div
              key={attachment.id || `${attachment.name}-${index}`}
              data-file-extension={typeInfo.ext || undefined}
              className={[
                'group/file inline-flex max-w-full min-w-0 items-center gap-2.5 border border-[var(--color-border)]',
                'rounded-[var(--radius-lg)] bg-[var(--color-surface-container-lowest)] px-2.5 py-1.5 text-[var(--color-text-secondary)]',
              ].join(' ')}
            >
              {fileVisual}
              {attachment.type === 'image' ? remove : onRemove && attachment.id && (
                <IconButton
                  icon={<X size={14} strokeWidth={1.75} aria-hidden="true" />}
                  label={t('attachments.remove', { name: attachment.name })}
                  size="2xs"
                  tone="muted"
                  shape="circle"
                  className={hasQuotePreview ? 'mt-0.5' : 'ml-0.5'}
                  onClick={() => onRemove(attachment.id!)}
                />
              )}
            </div>
          )
        })}
      </div>
      )}

      {imageOpen && (
        <ImageGalleryModal
          open
          images={gallery}
          activeIndex={activeImageIndex}
          onClose={() => setSelection(null)}
          onSelect={(index) => selectImage(gallery[index]!)}
        />
      )}
      {openWith?.menu && (
        <OpenWithMenu
          items={openWith.menu.items}
          anchor={openWith.menu.anchor}
          triggerEl={openWith.request.triggerEl}
          onClose={closeOpenWith}
        />
      )}
    </>
  )
}
