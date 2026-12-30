import { DetailToggle } from '@/components/chat/ChatDetailActions'
import { CodeViewer } from './CodeViewer'
import { memo, useMemo } from 'react'
import { CircleAlert, CircleCheck } from 'lucide-react'
import { Badge } from '@/components/ui/Badge'
import { t as translateNow, useTranslation } from '../../i18n'
import { useToolDisclosure } from '@/components/chat/useToolDisclosure'
import { extractToolResultImages, toolResultBlockText } from '../../lib/toolResultContent'
import { InlineImageGallery } from './InlineImageGallery'
import { ToolResultMedia } from './ToolResultImages'

type Props = {
  content: unknown
  isError: boolean
  toolName?: string
  standalone?: boolean
  /** Stable key that survives virtualized row unmount/remount. */
  disclosureKey?: string
}

/**
 * Standalone tool result block — only shown when not already rendered
 * inline within ToolCallBlock (i.e., when the tool_use and tool_result
 * are NOT grouped together by MessageList).
 */
export const ToolResultBlock = memo(function ToolResultBlock({ content, isError, toolName, standalone = true, disclosureKey }: Props) {
  const { expanded, toggleExpanded } = useToolDisclosure(disclosureKey)
  const t = useTranslation()
  const toolImages = useMemo(() => extractToolResultImages(content), [content])

  // Don't render standalone if this result is already rendered inline
  if (!standalone) return null

  const text = extractTextContent(content)
  const preview = text.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')
  const hasMore = text.length > 200
  const hasImages = toolImages.images.length > 0 || toolImages.dropped > 0

  return (
    <div className="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)]">
      {/* Status header */}
      <button
        type="button"
        data-chat-disclosure="true"
        aria-expanded={expanded}
        onClick={toggleExpanded}
        className="flex min-h-9 w-full items-center gap-2 px-3 text-left text-[13px] transition-colors hover:bg-[var(--color-surface-hover)] focus:outline-none focus-visible:shadow-[var(--shadow-focus-ring)]"
      >
        {isError ? (
          <CircleAlert size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-error)]" />
        ) : (
          <CircleCheck size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
        )}
        <span className="min-w-0 flex-1 truncate font-medium text-[var(--color-text-primary)]">
          {toolName ? t('tool.result', { toolName }) : t('tool.resultGeneric')}
        </span>
        <Badge tone={isError ? 'danger' : 'success'}>
          {isError ? t('tool.error') : t('tool.success')}
        </Badge>
      </button>

      <ToolResultMedia key={disclosureKey} content={content} isError={isError} toolName={toolName} className="px-3 py-2" />

      {/* Inline image gallery from detected paths */}
      <InlineImageGallery text={text} />

      {/* Content. A result that is only pictures has no text to preview. */}
      {!text && hasImages ? null : expanded ? (
        isError ? (
          <div className="whitespace-pre-wrap break-words border-t border-[var(--color-border)] bg-[var(--color-error-container)] px-3 py-2.5 font-mono text-xs leading-[1.6] text-[var(--color-on-error-container)]">
            {text}
          </div>
        ) : (
          <CodeViewer
            code={text}
            language="plaintext"
            maxLines={12}
          />
        )
      ) : (
        <div className="border-t border-[var(--color-border)] bg-[var(--color-surface-container)] px-3 py-2 font-mono text-xs leading-[1.6] text-[var(--color-text-tertiary)]">
          {preview}
          {hasMore ? '… (' + t('trace.truncatedShort') + ')' : ''}
        </div>
      )}

      {hasMore && (
        <DetailToggle expanded={expanded} onToggle={toggleExpanded} transcriptDisclosure>
          {expanded ? t('tool.showLess') : t('tool.showMore', { count: text.length - preview.length })}
        </DetailToggle>
      )}
    </div>
  )
})

// Nested tool results can also occur inside business data or error details.
// Remove only the image bytes before serializing, never edit literal strings.
function withoutImageBytes(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || !('type' in value) || value.type !== 'image') return value
  const image: Record<string, unknown> = { ...value }
  if (image.source && typeof image.source === 'object' && 'data' in image.source) {
    image.source = { ...image.source, data: undefined }
  }
  if ('mimeType' in image) delete image.data
  return image
}

export function extractTextContent(content: unknown, jsonIndent = 2): string {
  if (!content || typeof content !== 'object') return String(content ?? '')
  try {
    return toolResultBlockText(content) ?? JSON.stringify(content, withoutImageBytes, jsonIndent) ?? ''
  } catch {
    // Keep a diagnostic even when a malformed result cannot be serialized.
    for (const key of ['error', 'message', 'text']) {
      const diagnostic = Object.getOwnPropertyDescriptor(content, key)?.value
      if (typeof diagnostic === 'string' && diagnostic) return diagnostic
    }
    return translateNow('tool.error')
  }
}
