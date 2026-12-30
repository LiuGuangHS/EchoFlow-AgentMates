import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import { Highlight, type RenderProps, type Token } from 'prism-react-renderer'
import { MessageSquare } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { useTranslation } from '@/i18n'
import { clearWindowSelection, useSelectionPopoverDismiss } from '@/hooks/useSelectionPopoverDismiss'
import type { WorkspaceReveal } from '@/lib/workspace/types'
import {
  normalizePrismLanguage,
  WORKSPACE_PREVIEW_LINE_LIMIT,
  workspacePrismTheme,
} from '../WorkspaceCodeSurface'
import { WorkspaceCommentInput } from '../WorkspaceDiffSurface'
import type { WorkspaceDiffHighlightToken } from '../workspaceDiffHighlighter'
import { FloatingSelectionMenu } from './FloatingSelectionMenu'
import {
  getTextSelectionFromContainer,
  type FloatingSelectionMenuState,
  type WorkspaceTextSelection,
} from './textSelection'

// Match CodeViewer's highlighting budget without truncating the workspace text.
const MAX_HIGHLIGHT_LINE_LENGTH = 8_192
const MAX_HIGHLIGHT_CHARS = 30_000

/**
 * Shiki's font-style bitmask, minus italics: comments are frequently CJK, which
 * has no italic face. Bold maps to 500, the heaviest weight the monospace face
 * is paired with.
 */
export function workspaceCodeTokenStyle(token: WorkspaceDiffHighlightToken): CSSProperties {
  const fontStyle = token.fontStyle ?? 0
  return {
    color: token.color,
    fontWeight: fontStyle & 2 ? 500 : undefined,
  }
}

function renderLineTokens(line: Token[], getTokenProps: RenderProps['getTokenProps'], shikiLine?: WorkspaceDiffHighlightToken[]) {
  if (shikiLine) {
    if (shikiLine.length === 0) return ' '
    return shikiLine.map((token, index) => (
      <span key={index} data-workspace-token="" style={workspaceCodeTokenStyle(token)}>
        {token.content}
      </span>
    ))
  }
  if (line.length === 1 && line[0]?.empty) return ' '
  return line.map((token, index) => <span key={index} {...getTokenProps({ token })} />)
}

export function CodeSurface({
  value,
  language,
  reveal,
  revealScroll = true,
  onAddLineComment,
  onAddSelection,
  renderPhoneSelection,
}: {
  value: string
  language: string
  reveal?: WorkspaceReveal
  revealScroll?: boolean
  onAddLineComment?: (lineStart: number, lineEnd: number, note: string, quote: string) => void
  onAddSelection?: (selection: WorkspaceTextSelection) => void
  renderPhoneSelection?: (onComment?: (lineStart: number, lineEnd: number) => void) => ReactNode
}) {
  const t = useTranslation()
  const surfaceRef = useRef<HTMLDivElement>(null)
  const commentAnchorRef = useRef<HTMLButtonElement>(null)
  const selectionMenuRef = useRef<HTMLButtonElement>(null)
  const [commentRange, setCommentRange] = useState<{ anchorLine: number; focusLine: number } | null>(null)
  const [commentDraft, setCommentDraft] = useState('')
  const [showAllLines, setShowAllLines] = useState(false)
  const [selectionMenu, setSelectionMenu] = useState<FloatingSelectionMenuState | null>(null)
  const [shikiTokensByLine, setShikiTokensByLine] = useState<WorkspaceDiffHighlightToken[][] | null>(null)
  const canComment = !!onAddLineComment
  const inlineComments = canComment && !renderPhoneSelection
  const lines = value.split('\n')
  const visibleLines = showAllLines ? lines : lines.slice(0, WORKSPACE_PREVIEW_LINE_LIMIT)
  const commentLineStart = commentRange ? Math.min(commentRange.anchorLine, commentRange.focusLine) : null
  const commentLineEnd = commentRange ? Math.max(commentRange.anchorLine, commentRange.focusLine) : null
  const activeQuote = commentLineStart && commentLineEnd
    ? visibleLines.slice(commentLineStart - 1, commentLineEnd).join('\n')
    : ''
  const visibleCode = visibleLines.length === lines.length ? value : visibleLines.join('\n')
  const usePlainLargePreview = visibleLines.length > WORKSPACE_PREVIEW_LINE_LIMIT
    || visibleCode.length > MAX_HIGHLIGHT_CHARS
    || visibleLines.some(line => line.length > MAX_HIGHLIGHT_LINE_LENGTH)

  useEffect(() => {
    setShowAllLines(false)
    setSelectionMenu(null)
  }, [language, value])

  useEffect(() => {
    setCommentRange(null)
    setCommentDraft('')
  }, [canComment, language, value])

  const revealLine = reveal?.line
  const revealNonce = reveal?.nonce

  // A reference past the fold (`foo.ts:900`) is unreachable while the preview is
  // truncated, so expand first. Declared AFTER the reset effect above on purpose:
  // effects run in declaration order, so when a reload changes `value` the reset
  // collapses and this re-expands, rather than the other way round.
  useEffect(() => {
    if (revealLine && revealLine > WORKSPACE_PREVIEW_LINE_LIMIT) setShowAllLines(true)
  }, [revealLine, revealNonce, value])

  // Expanding can mount the target. Late syntax colours only update the text
  // spans and must leave a reader who has since scrolled alone.
  useEffect(() => {
    if (!revealLine || !revealScroll) return
    const surface = surfaceRef.current
    const row = surface?.querySelector<HTMLElement>(`[data-workspace-line-number="${revealLine}"]`)
    if (!surface || !row) return

    // Deliberately not scrollIntoView: that also scrolls every ancestor, which
    // drags the whole chat column when the workbench is a side panel.
    const rowRect = row.getBoundingClientRect()
    const surfaceRect = surface.getBoundingClientRect()
    const delta = rowRect.top - surfaceRect.top - surface.clientHeight / 2 + rowRect.height / 2
    surface.scrollTop = Math.max(0, surface.scrollTop + delta)
  }, [revealLine, revealNonce, revealScroll, value, showAllLines])

  useEffect(() => {
    if (usePlainLargePreview) {
      setShikiTokensByLine(null)
      return
    }

    let cancelled = false
    setShikiTokensByLine(null)
    void import('../workspaceDiffHighlighter')
      .then(({ highlightWorkspaceCode }) => highlightWorkspaceCode({ value: visibleCode, language }))
      .then((result) => {
        if (!cancelled && result.engine === 'shiki') setShikiTokensByLine(result.tokensByLine)
      })
      .catch(() => {
        if (!cancelled) setShikiTokensByLine(null)
      })
    return () => {
      cancelled = true
    }
  }, [language, usePlainLargePreview, visibleCode])

  const dismissSelectionMenu = useCallback(() => {
    setSelectionMenu(null)
  }, [])

  useSelectionPopoverDismiss({
    active: Boolean(selectionMenu),
    popoverRef: selectionMenuRef,
    onDismiss: dismissSelectionMenu,
  })

  const closeLineComment = () => {
    commentAnchorRef.current?.focus()
    setCommentRange(null)
    setCommentDraft('')
  }

  const submitLineComment = () => {
    if (!onAddLineComment || !commentLineStart || !commentLineEnd || !commentDraft.trim()) return
    onAddLineComment(commentLineStart, commentLineEnd, commentDraft.trim(), activeQuote)
    closeLineComment()
  }

  const handleSelectionMouseUp = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.ctrlKey) {
      setSelectionMenu(null)
      return
    }
    const selection = getTextSelectionFromContainer(surfaceRef.current, undefined, event)
    if (!selection?.startLine || !selection.endLine || selection.startLine === selection.endLine) {
      setSelectionMenu(selection)
      return
    }

    setSelectionMenu({
      ...selection,
      text: visibleLines.slice(selection.startLine - 1, selection.endLine).join('\n').trim(),
    })
  }

  const addCurrentSelectionToChat = () => {
    if (!selectionMenu || !onAddSelection) return
    onAddSelection({
      text: selectionMenu.text,
      startLine: selectionMenu.startLine,
      endLine: selectionMenu.endLine,
    })
    setSelectionMenu(null)
    clearWindowSelection()
  }

  const startPhoneComment = (anchorLine: number, focusLine: number) => {
    if (anchorLine < 1 || focusLine < anchorLine || focusLine > visibleLines.length) return
    setCommentRange({ anchorLine, focusLine })
    setCommentDraft('')
  }

  const renderLineCommentEditor = () => {
    if (!canComment || !commentLineStart || !commentLineEnd) return null

    return (
      <div className={inlineComments
        ? 'sticky left-0 grid max-w-[100cqi] grid-cols-[32px_minmax(0,720px)] gap-4 whitespace-normal bg-[var(--color-info-container)] px-3 py-2 font-body'
        : 'max-h-[60%] shrink-0 overflow-y-auto bg-[var(--color-info-container)] px-2 py-1 font-body'}>
        {inlineComments && <span aria-hidden="true" />}
        <div className="min-w-0 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] shadow-[var(--shadow-card)]">
          <div className="flex min-h-10 flex-wrap items-center gap-2 border-b border-[var(--color-border)] px-3">
            <MessageSquare size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
            <span className="text-[13px] font-medium text-[var(--color-text-primary)]">{t('workspace.localComment')}</span>
            <span className="ml-auto text-[12px] text-[var(--color-text-tertiary)]">
              {commentLineStart === commentLineEnd
                ? t('workspace.commentLineTarget', { line: commentLineStart })
                : t('workspace.commentLineRangeTarget', { start: commentLineStart, end: commentLineEnd })}
            </span>
          </div>
          <WorkspaceCommentInput
            value={commentDraft}
            onChange={setCommentDraft}
            onCancel={closeLineComment}
            onSubmit={submitLineComment}
            autoFocus
            rows={inlineComments ? 3 : 2}
          />
          <div className="flex flex-wrap justify-end gap-2 px-3 pb-3">
            <Button
              variant="ghost"
              size="sm"
              className={inlineComments ? undefined : 'min-h-11 min-w-11'}
              onClick={closeLineComment}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              className={inlineComments ? undefined : 'min-h-11 min-w-11'}
              onClick={submitLineComment}
              disabled={!commentDraft.trim()}
            >
              {t('workspace.addCommentToChat')}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const renderInlineComment = (lineNumber: number) =>
    inlineComments && commentLineEnd === lineNumber && renderLineCommentEditor()

  // Keep the touch editor outside wide rows and mounted across highlight changes.
  const phoneEditor = renderPhoneSelection && renderLineCommentEditor()

  const isCommentLineSelected = (lineNumber: number) => (
    commentLineStart !== null
    && commentLineEnd !== null
    && lineNumber >= commentLineStart
    && lineNumber <= commentLineEnd
  )

  const lineRowClassName = (lineNumber: number) => {
    // A comment selection is something the user just did by hand, so it outranks
    // the reveal mark left over from the reference they clicked to get here.
    if (isCommentLineSelected(lineNumber)) {
      return 'group grid grid-cols-[32px_minmax(0,1fr)] gap-4 px-3 bg-[var(--color-info-container)]'
    }
    if (revealLine === lineNumber) {
      return 'group grid grid-cols-[32px_minmax(0,1fr)] gap-4 px-3 bg-[var(--color-brand-soft)] shadow-[inset_2px_0_0_var(--color-brand)]'
    }
    return 'group grid grid-cols-[32px_minmax(0,1fr)] gap-4 px-3 hover:bg-[var(--color-surface-hover)]'
  }

  const renderLineNumberButton = (lineNumber: number) => {
    if (!inlineComments) {
      return <span className="select-none text-right tabular-nums text-[var(--color-text-tertiary)]">{lineNumber}</span>
    }
    const selected = isCommentLineSelected(lineNumber)
    return (
      <button
        ref={commentRange?.anchorLine === lineNumber ? commentAnchorRef : undefined}
        type="button"
        aria-label={t('workspace.commentLine', { line: lineNumber })}
        aria-pressed={selected}
        onClick={(event) => {
          const extendRange = event.shiftKey && commentRange !== null
          setCommentRange(extendRange
            ? { ...commentRange, focusLine: lineNumber }
            : { anchorLine: lineNumber, focusLine: lineNumber })
          if (!extendRange) setCommentDraft('')
        }}
        className={`-mx-1 select-none rounded-[var(--radius-sm)] px-1 text-right text-[13px] tabular-nums transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--color-border-focus)] ${
          selected
            ? 'font-medium text-[var(--color-info)]'
            : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] focus-visible:text-[var(--color-text-primary)]'
        }`}
      >
        {lineNumber}
      </button>
    )
  }

  const scroller = (
    <div
      ref={surfaceRef}
      data-workspace-scroll-surface=""
      style={{ containerType: 'inline-size' }}
      className="min-h-0 flex-1 overflow-auto bg-[var(--color-surface)]"
      onMouseUp={onAddSelection ? handleSelectionMouseUp : undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape') setSelectionMenu(null)
      }}
    >
      <div className="relative min-w-max py-2">
        {usePlainLargePreview ? (
          <pre
            data-workspace-code=""
            data-testid="workspace-code"
            data-highlight-engine="plain"
            className="m-0 font-mono text-[13px] leading-[22px]"
            style={{ color: 'var(--color-code-fg)', background: 'transparent' }}
          >
            {visibleLines.map((line, index) => {
              const lineNumber = index + 1
              return (
                <div key={lineNumber}>
                  <div
                    className={lineRowClassName(lineNumber)}
                    data-workspace-line-number={lineNumber}
                  >
                    {renderLineNumberButton(lineNumber)}
                    <span data-workspace-code-text="" className="select-text whitespace-pre pr-6">{line || ' '}</span>
                  </div>
                  {renderInlineComment(lineNumber)}
                </div>
              )
            })}
          </pre>
        ) : (
          // Keep the gutter and editor mounted when the async highlighter
          // finishes so that autoFocus cannot steal focus from the reader.
          <Highlight
            theme={workspacePrismTheme}
            code={visibleCode}
            language={normalizePrismLanguage(language)}
          >
            {({ tokens, getLineProps, getTokenProps }) => (
              <pre
                data-workspace-code=""
                data-testid="workspace-code"
                data-highlight-engine={shikiTokensByLine ? 'shiki' : 'prism'}
                className="m-0 font-mono text-[13px] leading-[22px]"
                style={{ color: 'var(--color-code-fg)', background: 'transparent' }}
              >
                {tokens.map((line, index) => {
                  const { key: lineKey, ...lineProps } = getLineProps({ line, key: index })
                  const shikiLine = shikiTokensByLine?.[index]
                  const lineNumber = index + 1
                  return (
                    <div key={String(lineKey)}>
                      <div
                        {...lineProps}
                        data-workspace-line-number={lineNumber}
                        className={lineRowClassName(lineNumber)}
                      >
                        {renderLineNumberButton(lineNumber)}
                        <span data-workspace-code-text="" className="select-text whitespace-pre pr-6">
                          {renderLineTokens(line, getTokenProps, shikiLine)}
                        </span>
                      </div>
                      {renderInlineComment(lineNumber)}
                    </div>
                  )
                })}
              </pre>
            )}
          </Highlight>
        )}
      </div>
      <FloatingSelectionMenu selection={selectionMenu} onAdd={addCurrentSelectionToChat} popoverRef={selectionMenuRef} />
    </div>
  )

  return (
    <>
      {scroller}
      {lines.length > WORKSPACE_PREVIEW_LINE_LIMIT && !phoneEditor && (
        <div className="flex shrink-0 flex-wrap items-center gap-3 border-t border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-xs text-[var(--color-text-tertiary)]">
          <span>
            {showAllLines
              ? t('workspace.previewAllLines', { total: lines.length })
              : t('workspace.previewLineLimit', { count: visibleLines.length, total: lines.length })}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setShowAllLines((current) => !current)}
            className={inlineComments ? 'ml-auto shrink-0' : 'ml-auto shrink-0 min-h-11'}
          >
            {showAllLines ? t('workspace.collapsePreview') : t('workspace.showAllLoadedLines')}
          </Button>
        </div>
      )}
      {phoneEditor ?? renderPhoneSelection?.(canComment ? startPhoneComment : undefined)}
    </>
  )
}
