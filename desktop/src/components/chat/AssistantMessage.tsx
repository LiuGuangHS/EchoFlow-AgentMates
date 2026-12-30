import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { CircleAlert } from 'lucide-react'
import { MarkdownRenderer } from '../markdown/MarkdownRenderer'
import { OpenWithMenu } from '@/components/composite/OpenWithMenu'
import { buildOpenWithMenuItemsForHref } from '../../lib/openWithMenuItems'
import { assistantFileMenu, watchAssistantMenu } from './assistantFileMenu'
import { isPhoneWorkspaceMode } from '@/lib/phoneWorkspace'
import { fileRefFromElement } from '../../lib/markdownAutolink'
import type { OpenWithItem } from '../../lib/openWithItems'
import { MessageActionBar, type MessageBranchAction } from './MessageActionBar'
import { useMessageActionMenu } from './useMessageActionMenu'
import { TurnCompletionStamp } from './TurnCompletionStamp'
import type { TurnCompletion } from '../../lib/turnCompletion'
import { ImageGalleryModal } from './ImageGalleryModal'
import { InlineImageGallery } from './InlineImageGallery'
import { InlineVideoGallery } from './InlineVideoGallery'
import { AssistantOutputTargetCard } from './AssistantOutputTargetCard'
import { openPreviewLink } from '../../lib/openPreviewLink'
import { extractAssistantOutputTargets, type TurnOutputEvidence } from '../../lib/assistantOutputTargets'
import { resolveAssistantFileHref } from '@/lib/assistantFileContext'
import { createAssistantMarkdownImageResolver, localPathFromMarkdownImageUrl } from '../../lib/markdownImages'
import type { MarkdownImageClick } from '../markdown/MarkdownRenderer'
import { getServerBaseUrl } from '../../lib/desktopRuntime'
import { isManagedGeneratedImagePath } from '../../lib/attachmentImages'
import { useWorkspaceContentStore } from '../../stores/workspaceContentStore'
import { useTranslation, type TranslationKey } from '../../i18n'
import { useDiskConfirmedTargets } from '../../hooks/useDiskConfirmedTargets'
import { useTurnWrittenTargets } from '../../hooks/useTurnWrittenTargets'
import { createWorkspaceFileLinkVerifier } from '../../lib/workspaceFileStats'
import type { PreviewLinkTarget } from '@/lib/previewLinkRouter'

type Props = {
  content: string
  apiError?: boolean
  isStreaming?: boolean
  branchAction?: MessageBranchAction
  sessionId?: string
  /** This turn's real changed files (absolute), used to anchor output chips onto
   *  files that were actually written instead of guessing from the prose. */
  turnChangedFiles?: string[]
  /**
   * What the turn's checkpoint says it could have written. Absent while it is
   * still loading, so no card is shown on a guess that the checkpoint then drops.
   */
  turnOutputEvidence?: TurnOutputEvidence
  /** Only one assistant message per turn owns fallback cards for unmentioned changed files. */
  isTurnOutputOwner?: boolean
  /** Set only on the last reply of a finished turn: when it ended and how long it took. */
  turnCompletion?: TurnCompletion
  turnReview?: ReactNode
}

const MAX_CARDS = 3

export const AssistantMessage = memo(function AssistantMessage({
  content,
  apiError = false,
  isStreaming,
  branchAction,
  sessionId,
  turnChangedFiles,
  turnOutputEvidence,
  isTurnOutputOwner = true,
  turnCompletion,
  turnReview,
}: Props) {
  const t = useTranslation()
  const workDir = useWorkspaceContentStore((s) => (sessionId ? s.statusBySession[sessionId]?.workDir : undefined))

  const [openWith, setOpenWith] = useState<{
    items: OpenWithItem[]
    anchor: DOMRect
    link: HTMLAnchorElement
    onClose: () => void
  } | null>(null)
  const cancelMenu = useRef<(() => void) | null>(null)
  useEffect(() => () => cancelMenu.current?.(), [sessionId, workDir, content, isStreaming])

  const [viewer, setViewer] = useState<{ images: Array<{ src: string; name: string; path?: string }>; index: number } | null>(null)

  const handleLinkClick = useCallback(
    (href: PreviewLinkTarget, event: ReactMouseEvent<HTMLDivElement>): boolean => {
      if (!sessionId) return false
      const handled = openPreviewLink(resolveAssistantFileHref(href, content), sessionId)
      if (handled) event.preventDefault()
      return handled
    },
    [content, sessionId],
  )

  // A reference guessed from a code span or prose links only once its file is
  // known to exist, judged as the click would resolve it — so a name quoted from
  // a commit message never looks openable.
  const fileLinkVerifier = useMemo(
    () => isStreaming || !sessionId
      ? undefined
      : createWorkspaceFileLinkVerifier(sessionId, (path) => resolveAssistantFileHref(path, content)),
    [content, isStreaming, sessionId],
  )

  const showTurnCompletion = !isStreaming && Boolean(turnCompletion)
  // On a phone any finished reply can be held for copy and select; branching
  // stays with the reply that closes a turn, as on the desktop bar.
  const actionMenu = useMessageActionMenu({
    copyText: isStreaming ? undefined : turnCompletion?.replyText ?? content,
    branchAction: showTurnCompletion ? branchAction : undefined,
  })
  const fileActions = !!sessionId && !isStreaming && !actionMenu.enabled && !isPhoneWorkspaceMode()

  const handleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) => {
      if (!sessionId) return
      if ('key' in event && event.key !== 'ContextMenu' && event.key !== 'Enter'
        && !(event.shiftKey && event.key === 'F10')) return
      const target = event.target as HTMLElement | null
      const link = target?.closest<HTMLAnchorElement>('a[data-file-path], a[href]')
      if (!link) return
      const restricted = link.hasAttribute('data-file-actions')
      if (restricted && !fileActions) return
      if ('key' in event && !restricted) return
      const href = fileRefFromElement(link) ?? (restricted ? null : link.getAttribute('href'))
      if (!href) return

      event.preventDefault()
      cancelMenu.current?.()
      const owner = watchAssistantMenu(link)
      if (!owner.current()) return owner.cancel()
      cancelMenu.current = owner.cancel
      let phase: 'loading' | 'open' | 'selected' = 'loading'

      // The menu takes focus on mount. Watch only while targets load, including
      // interactions in other messages and keystrokes with no change of focus.
      const request = new window.AbortController()
      owner.signal.addEventListener('abort', () => {
        request.abort()
        cancelMenu.current = null
        if (phase === 'open') setOpenWith(null)
      }, { once: true })
      for (const type of ['pointerdown', 'contextmenu', 'keydown', 'input', 'focusin', 'scroll', 'resize']) {
        window.addEventListener(type, owner.cancel, { capture: true, signal: request.signal })
      }
      window.addEventListener('blur', owner.cancel, { signal: request.signal })

      // OpenWithMenu closes immediately after selection. Keep the panel
      // checks alive until the action finishes its host/file checks.
      const select = (action: () => void | Promise<void>) => async () => {
        if (phase !== 'open' || !owner.current()) return
        phase = 'selected'
        try {
          await action()
        } finally {
          owner.cancel()
        }
      }

      void (async () => {
        try {
          const resolved = resolveAssistantFileHref(href, content)
          const items = restricted && typeof resolved !== 'string'
            ? await assistantFileMenu(resolved.path, { sessionId, workDir, owner, t })
            : await buildOpenWithMenuItemsForHref(resolved, {
                sessionId, workDir,
                t: (key, vars) => t(key as TranslationKey, vars),
              })
          if (!items.length || !owner.current()) return

          phase = 'open'
          setOpenWith({
            items: items.map(item => ({ ...item, onSelect: select(item.onSelect) })),
            anchor: link.getBoundingClientRect(),
            link,
            onClose: () => phase === 'selected' ? setOpenWith(null) : owner.cancel(),
          })
        } finally {
          request.abort()
          if (phase === 'loading') owner.cancel()
        }
      })()
    },
    [content, fileActions, sessionId, t, workDir],
  )

  const extractedTargets = useMemo(
    () =>
      isStreaming || !sessionId
        ? []
        : // Image/video targets render inline (InlineImageGallery/InlineVideoGallery); never also as a card.
          extractAssistantOutputTargets(content, {
            workDir,
            changedFiles: turnChangedFiles,
            includeChangedFileFallback: isTurnOutputOwner,
            // Confirmed against the disk by useDiskConfirmedTargets before showing.
            includeUnconfirmedNames: true,
            // A card says the turn produced the file; until the checkpoint says
            // what could have written one, nothing unproven is.
            outputEvidence: { unlistedWrites: turnOutputEvidence?.unlistedWrites ?? false },
          }).filter(
            (target) => target.kind !== 'image' && target.kind !== 'video',
          ),
    [content, isStreaming, isTurnOutputOwner, sessionId, workDir, turnChangedFiles, turnOutputEvidence?.unlistedWrites],
  )
  // A bare name the text could not bound is settled against the workspace listing,
  // then a file no changed file accounts for must show it was written this turn.
  const settledTargets = useDiskConfirmedTargets(sessionId, extractedTargets)
  const outputTargets = useTurnWrittenTargets(sessionId, settledTargets, turnOutputEvidence?.startedAt)
  const resolveAssistantImageSrc = useMemo(
    () => {
      if (isStreaming || !sessionId) return undefined
      const resolveLocalImage = createAssistantMarkdownImageResolver({
        baseUrl: getServerBaseUrl(),
        sessionId,
        workDir,
      })
      return (src: string) => isManagedGeneratedImagePath(src)
        ? null
        : resolveLocalImage(src)
    },
    [isStreaming, sessionId, workDir],
  )

  // A click on a picture in the prose opens it, and its neighbours in the reply, in
  // the viewer. Use the resolved original URL so the viewer owns authenticated
  // fallback loads independently of a row that virtual scrolling may unmount.
  // File paths still have to pass the local-server URL validation.
  const handleImageClick = useCallback(
    ({ images, index }: MarkdownImageClick) => {
      const baseUrl = getServerBaseUrl()
      setViewer({
        index,
        images: images.map((image) => {
          const src = image.originalSrc ?? image.src
          const path = localPathFromMarkdownImageUrl(src, { baseUrl, workDir }) ?? undefined
          const name = image.alt.trim() || path?.split(/[\\/]/).filter(Boolean).pop() || t('assistantOutputs.kind.image')
          return { src, name, ...(path ? { path } : {}) }
        }),
      })
    },
    [t, workDir],
  )

  if (!content.trim()) return null

  const documentLayout = shouldUseDocumentLayout(content)

  return (
    <div className="flex justify-start">
      <div
        data-message-shell="assistant"
        data-api-error={apiError || undefined}
        data-layout={documentLayout ? 'document' : 'bubble'}
        {...actionMenu.pressProps}
        // Always the full column. A reply that hugs its text turns every short
        // answer into a differently-shaped block, so a scrolled transcript reads
        // as a ragged pile; one width makes the replies a single column the eye
        // can run down. The user bubble stays hugged — that asymmetry is what
        // says which side is speaking, so it does not need width to say it too.
        className={`group flex w-full min-w-0 max-w-full flex-col items-start ${actionMenu.pressClassName}`}
      >
        <div
          onContextMenu={sessionId && !actionMenu.enabled ? handleContextMenu : undefined}
          onKeyDown={fileActions ? handleContextMenu : undefined}
          role={apiError ? 'alert' : undefined}
          className={apiError
            ? 'relative w-full rounded-[var(--radius-lg)] bg-[var(--color-error-container)] py-2.5 pl-10 pr-4 text-[var(--color-on-error-container)] [--color-text-primary:var(--color-on-error-container)]'
            : 'w-full text-[var(--color-text-primary)]'}
        >
          {apiError && <CircleAlert size={18} strokeWidth={1.75} aria-hidden="true" className="absolute left-3 top-[calc(9px+var(--chat-font-size)*0.85)]" />}
          <MarkdownRenderer
            key={`${sessionId ?? ''}|${workDir ?? ''}`}
            className="chat-reading-markdown"
            content={content}
            variant={documentLayout ? 'document' : 'default'}
            streaming={isStreaming}
            onLinkClick={sessionId ? handleLinkClick : undefined}
            fileActions={fileActions}
            resolveImageSrc={resolveAssistantImageSrc}
            resolveAudioSrc={resolveAssistantImageSrc}
            onImageClick={resolveAssistantImageSrc ? handleImageClick : undefined}
            fileLinkVerifier={fileLinkVerifier}
          />
          {!isStreaming && (
            <InlineImageGallery
              text={content}
              sessionId={sessionId}
              workDir={workDir}
              changedFiles={turnChangedFiles}
              suppressManagedGeneratedImages
            />
          )}
          {!isStreaming && (
            <InlineVideoGallery
              text={content}
              sessionId={sessionId}
              workDir={workDir}
              changedFiles={turnChangedFiles}
            />
          )}
          {isStreaming && (
            <span className="ml-0.5 inline-block h-4 w-0.5 animate-shimmer bg-[var(--color-brand)] align-text-bottom" />
          )}
        </div>

        {!isStreaming && sessionId && outputTargets.length > 0 && (
          <div className="mt-1 flex w-full flex-col gap-2">
            {outputTargets.slice(0, MAX_CARDS).map((target) => (
              <AssistantOutputTargetCard key={target.id} target={target} sessionId={sessionId} workDir={workDir} />
            ))}
            {outputTargets.length > MAX_CARDS && (
              <div className="px-1 text-xs text-[var(--color-text-tertiary)]">
                {t('assistantOutputs.moreOutputs', { count: String(outputTargets.length - MAX_CARDS) })}
              </div>
            )}
          </div>
        )}

        {openWith && (
          <OpenWithMenu
            items={openWith.items}
            anchor={openWith.anchor}
            returnFocusEl={openWith.link}
            onClose={openWith.onClose}
          />
        )}

        {viewer && (
          <ImageGalleryModal
            open
            images={viewer.images}
            activeIndex={viewer.index}
            onClose={() => setViewer(null)}
            onSelect={(index) => setViewer((current) => (current ? { ...current, index } : current))}
          />
        )}

        {showTurnCompletion && !apiError && turnReview}

        {/*
          Only the reply that closes a turn gets this footer. A turn emits many
          intermediate replies ("checking the lint spread now") and nobody copies
          or forks from those — yet the bar reserved 36px on each one whether or
          not it was hovered, which on a one-line reply outweighed the text.
          The action buttons and completion metadata share one compact row so a
          finished answer has one visual close instead of two stacked footers.
          Being rare now, it stays visible instead of waiting for a hover.
          Mid-turn text is still copyable by selecting it (SelectableChatMessage).
        */}
        {showTurnCompletion && (
          <MessageActionBar
            copyText={actionMenu.enabled ? undefined : turnCompletion?.replyText ?? content}
            copyLabel={t('chat.copyReply')}
            branchAction={actionMenu.enabled ? undefined : branchAction}
            align="start"
            alwaysVisible
            metadata={<TurnCompletionStamp completion={turnCompletion!} />}
          />
        )}
        {actionMenu.sheet}
      </div>
    </div>
  )
})

function shouldUseDocumentLayout(content: string) {
  const normalized = content.trim()
  if (!normalized) return false

  if (/```/.test(normalized)) return true
  if (/^\s{0,3}(#{1,6}\s|[-*+]\s|\d+\.\s|>\s|\|.+\|)/m.test(normalized)) return true

  const paragraphs = normalized
    .split(/\n\s*\n/)
    .map((chunk) => chunk.trim())
    .filter(Boolean)

  return paragraphs.length >= 2 || normalized.split('\n').filter((line) => line.trim()).length >= 8
}
