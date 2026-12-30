import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { useTranslation } from '../../../i18n'
import type { TraceBodySnapshot, TraceCallRecord, TraceCallStatus } from '../../../types/trace'
import { formatTraceJson } from '../../../lib/trace/formatters'
import { getCallStatus } from '@/lib/traceViewModel'
import { useTraceCallDetail } from './useTraceCallDetail'
import { parseTraceRequestBody, parseTraceResponseBody } from '../../../lib/trace/requestParse'
import { splitRequestMessages, type LocatedInjection, type SplitRequestMessages } from '../../../lib/trace/semanticTimeline'
import type { NormalizedMessage } from '../../../lib/trace/types'
import { formatBytes } from '../../../lib/formatBytes'
import { TraceCode } from './TraceCode'
import { Badge } from '@/components/ui/Badge'
import { CopyButton } from '@/components/ui/CopyButton'
import { EmptyState } from '@/components/ui/EmptyState'
import { ErrorState } from '@/components/ui/ErrorState'
import { Spinner } from '@/components/ui/Spinner'
import { Section, useContinuousDetail, useDetailInset } from './Section'
import { Button } from '@/components/ui/Button'
import type { ParsedResponse } from '@/lib/trace/requestParse'
import { MessageBlocks, messageBlockText, type BlockMatch } from './MessageBlocks'
import { registerConversationFindController } from '@/components/search/conversationFindBridge'
import {
  collectFindRanges,
  FIND_ACTIVE_HIGHLIGHT,
  FIND_RESULTS_HIGHLIGHT,
  MAX_FIND_MATCHES,
  paintFindHighlights,
} from '@/components/search/findHighlights'

const MESSAGE_FOLD_THRESHOLD = 20
const MESSAGE_HEAD_COUNT = 2
const MESSAGE_TAIL_COUNT = 6

type RequestText =
  | ({ section: 'messages' | 'response'; row: number } & BlockMatch)
  | { section: 'context'; row: number }
  | { section: 'system' }

type RequestMatch =
  | (RequestText & { occurrence: number; occurrences: number })
  | { section: 'page'; occurrence: number }

// Index bodies from the parsed exchange. Opening a folded row must not
// change the count or require mounting the intervening messages.
function requestMatches(
  query: string,
  page: Range[],
  split: SplitRequestMessages,
  response: NormalizedMessage | null,
  system: string | undefined,
) {
  const matches: RequestMatch[] = page.map((_, occurrence) => ({ section: 'page', occurrence }))
  const needle = query.toLowerCase()

  function add(text: string | null | undefined, target: RequestText) {
    if (!text || matches.length >= MAX_FIND_MATCHES) return
    const lower = text.toLowerCase()
    let occurrences = 0
    let offset = lower.indexOf(needle)
    while (offset !== -1 && matches.length + occurrences < MAX_FIND_MATCHES) {
      occurrences += 1
      offset = lower.indexOf(needle, offset + needle.length)
    }
    for (let occurrence = 0; occurrence < occurrences; occurrence++) {
      matches.push({ ...target, occurrence, occurrences })
    }
  }

  function addMessage(message: NormalizedMessage, row: number, section: 'messages' | 'response') {
    for (const [block, content] of message.content.entries()) {
      if (matches.length >= MAX_FIND_MATCHES) break
      add(messageBlockText(content), { section, row, block })
    }
  }

  if (response) addMessage(response, 0, 'response')
  for (const [row, injection] of split.injections.entries()) {
    if (matches.length >= MAX_FIND_MATCHES) break
    add(injection.text, { section: 'context', row })
  }
  for (const [row, message] of split.conversation.entries()) {
    if (matches.length >= MAX_FIND_MATCHES) break
    addMessage(message, row, 'messages')
  }
  add(system, { section: 'system' })
  return matches
}

function useRequestFind(
  split: SplitRequestMessages | null,
  response: NormalizedMessage | null,
  system: string | undefined,
) {
  const root = useRef<HTMLDivElement>(null)
  const painted = useRef<{ active: Highlight; results: Highlight } | null>(null)
  const [selection, setSelection] = useState<{
    split: SplitRequestMessages
    query: string
    page: Range[]
    match: RequestMatch
  } | null>(null)
  const active = selection?.split === split ? selection : null

  useEffect(() => {
    const node = root.current
    if (!node || !split) return
    let matches: RequestMatch[] = []
    let page: Range[] = []
    let query = ''
    const navigate = (index: number) => {
      const match = matches[index]
      setSelection(match ? { split, query, page, match } : null)
    }
    return registerConversationFindController({
      scope: node,
      restoreHighlights() {
        // A retained chat can clear the document-wide names as its virtual rows change.
        const highlights = globalThis.CSS?.highlights
        if (painted.current && highlights && !highlights.has(FIND_ACTIVE_HIGHLIGHT)) {
          highlights.set(FIND_RESULTS_HIGHLIGHT, painted.current.results)
          highlights.set(FIND_ACTIVE_HIGHLIGHT, painted.current.active)
        }
      },
      search(value, preferred = 0) {
        query = value
        const scope = node.closest(
          '[data-mode="drawer"], [data-testid="trajectory-view"], [data-testid="session-trajectory-panel"], [data-trace-session]',
        ) ?? node
        page = collectFindRanges(query, [scope], '[data-trace-text], [data-trace-summary], [inert]')
        matches = requestMatches(query, page, split, response, system)
        navigate(Math.min(preferred, matches.length - 1))
        return matches.length
      },
      navigate,
      clear() {
        matches = []
        page = []
        setSelection(null)
      },
    })
  }, [split, response, system])

  useLayoutEffect(() => {
    const node = root.current
    if (!node || !active) return
    const { query, page, match } = active
    const bodies = Array.from(node.querySelectorAll<HTMLElement>('[data-trace-text]'))
    const ranges = page.concat(collectFindRanges(query, bodies)).slice(0, MAX_FIND_MATCHES)
    let index = match.occurrence
    if (match.section !== 'page') {
      const body = node.querySelector('[data-trace-text="active"]')
      const visible = ranges.filter(range => body?.contains(range.startContainer))
      // Markdown can hide the first occurrence in a link target or split
      // a literal across nodes. Use source order for the entire block.
      if (visible.length < match.occurrences && 'block' in match && !match.literal) {
        setSelection({ ...active, match: { ...match, literal: true } })
        return
      }
      const selected = visible[match.occurrence]
      index = selected ? ranges.indexOf(selected) : -1
    }
    paintFindHighlights(ranges, index)
    const selected = globalThis.CSS?.highlights?.get(FIND_ACTIVE_HIGHLIGHT)
    const results = globalThis.CSS?.highlights?.get(FIND_RESULTS_HIGHLIGHT)
    if (selected && results) painted.current = { active: selected, results }

    // A tool result may span thousands of lines. Centre the range itself
    // and re-align if restoring a hidden panel changes the column width.
    const scroller = match.section === 'page' ? null : node.closest<HTMLElement>('.overflow-y-auto')
    const alignLine = () => {
      const line = ranges[index]?.getBoundingClientRect?.()
      if (!scroller || !line?.height) return
      const top = scroller.getBoundingClientRect().top
      scroller.scrollTop += line.top - top + (line.height - scroller.clientHeight) / 2
    }
    let frame = 0
    if (scroller) {
      alignLine()
      const width = scroller.clientWidth
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          if (width !== scroller.clientWidth) alignLine()
        })
      })
    }
    return () => {
      cancelAnimationFrame(frame)
      painted.current = null
    }
  }, [active])

  return { root, match: active?.match }
}

/**
 * The captured HTTP exchange for one model call: response, the context the
 * harness assembled, the resent conversation, system prompt, tools, params
 * and raw bodies. `call` is the trimmed overview record; the full record is
 * fetched once the call has finished.
 */
export function RawRequestDetail({
  sessionId,
  call,
  revisionKey,
  at,
  validateDetail,
  approximate,
  summary: Summary,
}: {
  sessionId: string
  call: TraceCallRecord | null
  revisionKey?: string
  /** Record locator for calls outside the capture's indexed window. */
  at?: string
  /** Trajectory rows must verify the complete exchange before showing its body. */
  validateDetail?: (full: TraceCallRecord) => boolean
  approximate?: boolean
  summary?: ComponentType<{ call: TraceCallRecord; response: ParsedResponse | null }>
}) {
  const t = useTranslation()
  const continuous = useContinuousDetail()
  const inset = useDetailInset()
  const { detail, loading: loadingDetail, failed: fetchFailed, retry } = useTraceCallDetail(sessionId, call, revisionKey, at)
  const mismatch = detail && (detail.id !== call?.id || detail.sessionId !== sessionId || (validateDetail && !validateDetail(detail)))
  const effectiveCall = mismatch ? null : detail ?? call
  const parsed = useMemo(() => {
    if (!effectiveCall) return { request: null, response: null }
    const semantic = effectiveCall.request.semantic
    const requestBody = semantic
      ? JSON.stringify(semantic.request)
      : effectiveCall.request.body.preview
    return {
      request: requestBody
        ? parseTraceRequestBody(requestBody, semantic ? 'anthropic' : effectiveCall.source)
        : null,
      response: effectiveCall.response?.body.preview
        ? parseTraceResponseBody(effectiveCall.response.body.preview, effectiveCall.source)
        : null,
    }
  }, [effectiveCall])

  // The harness sends its assembled context as user-role text. Reading it
  // beside the real exchange is what makes a request legible, so the two are
  // split apart rather than rendered as one message list.
  const split = useMemo(
    () => splitRequestMessages(parsed.request?.messages ?? []),
    [parsed.request],
  )
  const status = effectiveCall && getCallStatus(effectiveCall)
  const response = status === 'pending' || (status === 'error' && effectiveCall?.error)
    ? null : parsed.response?.message ?? null
  const hasPreview = Boolean(call?.request.body.preview || call?.request.semantic || call?.response?.body.preview || call?.error)
  const waiting = loadingDetail && !detail && (Boolean(validateDetail) || !hasPreview)
  const { root, match } = useRequestFind(waiting || !effectiveCall ? null : split, response, parsed.request?.system)

  if (mismatch) {
    return <EmptyState description={t('trajectory.request.unmatched')} variant="dashed" size="sm" />
  }
  if (!call || !effectiveCall || !status) return null

  if (waiting) {
    return <div className="flex justify-center py-8" data-testid="trace-detail-loading"><Spinner size={16} /></div>
  }
  const failure = fetchFailed && (
    <ErrorState
      className={inset ? 'mx-6 mt-4' : 'mb-3'}
      size="sm"
      title={t(hasPreview ? 'trace.detail.fetchFailed' : 'trace.loadFailed')}
      onRetry={retry}
      retryLabel={t('common.retry')}
    />
  )
  if (failure && !hasPreview) return <div data-testid="trace-llm-detail">{failure}</div>

  const requestParseFailed = Boolean(effectiveCall.request.body.preview) && parsed.request === null
  const responseParseFailed = Boolean(effectiveCall.response?.body.preview) &&
    (parsed.response === null || parsed.response.message === null)
  const legacyFallback = Boolean(detail) && status !== 'pending' && (requestParseFailed || (!effectiveCall.error && responseParseFailed))
  const params = parsed.request?.params ?? {}
  const paramEntries = Object.entries(params)

  return (
    <div ref={root} data-testid="trace-llm-detail">
      {approximate && <p className="mb-3 text-[12px] text-[var(--color-text-tertiary)]">{t('trajectory.request.closest')}</p>}
      {loadingDetail ? (
        <div className="progress-indeterminate-track h-0.5 bg-[var(--color-surface-container)]" data-testid="trace-detail-loading" />
      ) : null}
      {failure}
      {legacyFallback ? (
        <NoticeBar text={t('trace.detail.legacyTruncated')} />
      ) : null}

      {Summary && <Summary call={effectiveCall} response={parsed.response} />}

      {(status === 'pending' || detail || effectiveCall.error || parsed.response?.message) && (
        <Section sectionKey="llm.response" title={t('trace.section.response')} defaultOpen reveal={match?.section === 'response'}>
          <ResponseContent
            call={effectiveCall}
            status={status}
            parsedMessage={response}
            findBlock={match?.section === 'response' ? match : undefined}
            stopReason={parsed.response?.stopReason}
          />
        </Section>
      )}

      {split.injections.length > 0 ? (
        <Section
          sectionKey="llm.context"
          title={t('trace.section.context')}
          badge={split.injections.length}
          reveal={match?.section === 'context'}
          defaultOpen
        >
          <ContextInjectionList injections={split.injections} findRow={match?.section === 'context' ? match.row : undefined} />
        </Section>
      ) : null}

      {split.conversation.length > 0 ? (
        <Section
          sectionKey="llm.messages"
          title={t('trace.section.messages')}
          badge={split.conversation.length}
          reveal={match?.section === 'messages'}
          defaultOpen
        >
          <MessageList key={effectiveCall.id} messages={split.conversation} match={match} />
        </Section>
      ) : null}

      {parsed.request?.system ? (
        <Section
          sectionKey="llm.systemPrompt"
          reveal={match?.section === 'system'}
          title={t('trace.section.systemPrompt')}
          badge={t('trace.detail.chars', { count: parsed.request.system.length })}
          actions={
            <CopyButton
              text={parsed.request.system}
              label={t('common.copy')}
              copiedLabel={t('common.copied')}
              failedLabel={t('common.copyFailed')}
              className="inline-flex h-[22px] items-center gap-1 rounded-[var(--radius-xs)] px-1.5 text-[11px] text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)]"
            />
          }
        >
          <pre data-trace-text={match?.section === 'system' ? 'active' : ''} className={`whitespace-pre-wrap break-words text-[13px] leading-[1.7] text-[var(--color-text-secondary)] ${continuous ? '' : 'max-h-[400px] overflow-y-auto'}`}>
            {parsed.request.system}
          </pre>
        </Section>
      ) : null}

      {parsed.request && parsed.request.tools.length > 0 ? (
        <Section sectionKey="llm.tools" title={t('trace.section.tools')} badge={parsed.request.tools.length}>
          <ToolDefinitions tools={parsed.request.tools} />
        </Section>
      ) : null}

      {paramEntries.length > 0 ? (
        <Section sectionKey="llm.parameters" title={t('trace.section.parameters')} badge={paramEntries.length}>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[12px]">
            {paramEntries.map(([key, value]) => (
              <ParamRow key={key} name={key} value={value} />
            ))}
          </dl>
        </Section>
      ) : null}

      <Section sectionKey="llm.raw" title={t('trace.section.raw')} defaultOpen={legacyFallback}>
        <RawBodies call={effectiveCall} />
      </Section>
    </div>
  )
}

export function isAbortedTraceCall(call: TraceCallRecord): boolean {
  if (call.metadata?.aborted === true) return true
  const name = call.error?.name
  return name === 'AbortError' || name === 'TimeoutError'
}

function ResponseContent({
  call,
  status,
  parsedMessage,
  findBlock,
  stopReason,
}: {
  call: TraceCallRecord
  status: TraceCallStatus
  parsedMessage: NormalizedMessage | null
  findBlock?: BlockMatch
  stopReason?: string
}) {
  const t = useTranslation()
  if (status === 'error' && call.error) {
    const aborted = isAbortedTraceCall(call)
    return (
      <div
        className="rounded-[var(--radius-md)] bg-[var(--color-error-container)] px-4 py-3"
        data-testid="trace-call-error"
      >
        <div className="flex min-w-0 items-center gap-2">
          <div className="text-[13px] font-semibold text-[var(--color-on-error-container)]">{call.error.name}</div>
          {aborted ? (
            <Badge tone="danger" size="xs" pill={false} bordered data-testid="trace-call-aborted-badge">
              {t('trace.status.aborted')}
            </Badge>
          ) : null}
        </div>
        <div className="mt-1.5 text-[13px] leading-[1.6] text-[var(--color-on-error-container)]">{call.error.message}</div>
        {aborted ? (
          <div className="mt-1.5 text-[12px] leading-[1.6] text-[var(--color-on-error-container)]">
            {t('trace.detail.aborted')}
          </div>
        ) : null}
        {call.error.stack ? (
          <details className="mt-2">
            <summary className="cursor-pointer font-mono text-[11px] text-[var(--color-on-error-container)]">
              {t('trace.detail.stack')}
            </summary>
            <pre className="mt-1.5 max-h-[240px] overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.6] text-[var(--color-on-error-container)]">
              {call.error.stack}
            </pre>
          </details>
        ) : null}
      </div>
    )
  }
  if (status === 'pending') {
    return (
      <div className="flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--color-surface-container)] px-4 py-3 text-[13px] text-[var(--color-text-tertiary)]">
        <Spinner size={14} />
        {t('trace.detail.streaming')}
      </div>
    )
  }
  if (!parsedMessage) {
    return (
      <EmptyState
        title={status === 'error' ? t('trace.diagnosis.modelError') : undefined}
        description={call.response?.body.preview || call.response?.body.truncated ? t('trace.detail.legacyTruncated') : t('trace.noResponse')}
        variant="dashed"
        size="sm"
      />
    )
  }
  return (
    <div className="flex flex-col gap-3">
      <MessageBlocks message={parsedMessage} findBlock={findBlock} />
      {stopReason ? (
        <div className="flex items-center gap-2 text-[13px] text-[var(--color-text-secondary)]">
          <span>{t('trace.detail.stopReason')}</span>
          <Badge tone="neutral" size="sm" pill={false} mono>{stopReason}</Badge>
        </div>
      ) : null}
    </div>
  )
}

function MessageList({ messages, match }: { messages: NormalizedMessage[]; match?: RequestMatch }) {
  const t = useTranslation()
  const [showAll, setShowAll] = useState(false)
  const found = match?.section === 'messages' ? match : undefined
  const renderRow = (message: NormalizedMessage, index: number) => (
    <MessageBlocks key={index} message={message} findBlock={found?.row === index ? found : undefined} />
  )
  if (showAll || messages.length <= MESSAGE_FOLD_THRESHOLD) {
    return <div className="flex flex-col gap-2.5">{messages.map(renderRow)}</div>
  }
  const tailStart = messages.length - MESSAGE_TAIL_COUNT
  const revealed = found && found.row >= MESSAGE_HEAD_COUNT && found.row < tailStart ? found.row : null
  const hiddenCount = tailStart - MESSAGE_HEAD_COUNT - (revealed === null ? 0 : 1)
  // Keep one keyed list so expanding the fold preserves the active DOM range.
  const rows = messages.slice(0, MESSAGE_HEAD_COUNT).map(renderRow)
  rows.push(
    <Button key="earlier" variant="secondary" block onClick={() => setShowAll(true)}>
      {t('trace.detail.earlierMessages', { count: hiddenCount })}
    </Button>,
  )
  if (revealed !== null) rows.push(renderRow(messages[revealed]!, revealed))
  for (let index = tailStart; index < messages.length; index++) {
    rows.push(renderRow(messages[index]!, index))
  }
  return <div className="flex flex-col gap-2.5">{rows}</div>
}

const CONTEXT_KIND_LABEL = {
  'system-reminder': 'trace.context.systemReminder',
  'deferred-tools': 'trace.context.deferredTools',
  other: 'trace.context.other',
} as const satisfies Record<LocatedInjection['kind'], string>

/**
 * The context the harness assembled for this request, one row per injection.
 * Collapsed rows carry the kind and size so a scan shows what was added
 * without opening anything.
 */
function ContextInjectionList({ injections, findRow }: { injections: LocatedInjection[]; findRow?: number }) {
  const continuous = useContinuousDetail()
  const t = useTranslation()
  // Keyed by content, not position: a live session re-renders on every poll and
  // an index would then point at whichever injection landed in that slot.
  const [expanded, setExpanded] = useState<string | null>(null)
  return (
    <div className="flex flex-col gap-1.5">
      {injections.map((injection, index) => {
        const key = `${injection.messageIndex}:${injection.kind}:${injection.label}`
        const open = expanded === key || findRow === index
        return (
          <div key={key} className="rounded-[var(--radius-md)] border border-[var(--color-border)]">
            <button
              type="button"
              onClick={() => setExpanded((current) => (current === key ? null : key))}
              aria-expanded={open}
              className="flex min-h-[30px] w-full min-w-0 items-center gap-2 rounded-[var(--radius-md)] px-2.5 py-1 text-left transition-colors hover:bg-[var(--color-surface-hover)]"
            >
              <span className="shrink-0 rounded-[var(--radius-xs)] bg-[var(--color-surface-container)] px-1.5 py-0.5 text-[11px] text-[var(--color-text-tertiary)]">
                {t(CONTEXT_KIND_LABEL[injection.kind])}
              </span>
              <span data-trace-summary="" className="min-w-0 flex-1 truncate text-[13px] text-[var(--color-text-primary)]">
                {injection.label}
              </span>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]">
                {t('trace.detail.chars', { count: injection.text.length })}
              </span>
            </button>
            {open ? (
              <pre data-trace-text={findRow === index ? 'active' : ''} className={`whitespace-pre-wrap break-words border-t border-[var(--color-border)] px-2.5 py-2 text-[13px] leading-[1.7] text-[var(--color-text-secondary)] ${continuous ? '' : 'max-h-[320px] overflow-y-auto'}`}>
                {injection.text}
              </pre>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

function ToolDefinitions({ tools }: { tools: Array<{ name: string; description?: string; schema?: unknown }> }) {
  const [expanded, setExpanded] = useState<string | null>(null)
  const active = tools.find((tool) => tool.name === expanded)
  return (
    <div>
      <div className="flex flex-wrap gap-1">
        {tools.map((tool) => (
          <button
            key={tool.name}
            type="button"
            onClick={() => setExpanded((current) => current === tool.name ? null : tool.name)}
            aria-pressed={expanded === tool.name}
            {...(tool.description ? { title: tool.description } : {})}
            className={`rounded-[var(--radius-xs)] border px-2 py-0.5 font-mono text-[12px] transition-colors ${
              expanded === tool.name
                ? 'border-[var(--color-outline)] bg-[var(--color-surface-selected)] text-[var(--color-text-primary)]'
                : 'border-[var(--color-border)] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)]'
            }`}
          >
            {tool.name}
          </button>
        ))}
      </div>
      {active ? (
        <div className="mt-2.5">
          {active.description ? (
            <p className="mb-2 text-[13px] leading-[1.6] text-[var(--color-text-secondary)]">{active.description}</p>
          ) : null}
          <TraceCode code={formatTraceJson(active.schema ?? null)} language="json" maxLines={24} showLineNumbers />
        </div>
      ) : null}
    </div>
  )
}

function ParamRow({ name, value }: { name: string; value: unknown }) {
  return (
    <>
      <dt className="font-mono text-[var(--color-text-tertiary)]">{name}</dt>
      <dd className="min-w-0 truncate font-mono text-[var(--color-text-secondary)]" title={stringifyParam(value)}>
        {stringifyParam(value)}
      </dd>
    </>
  )
}

function stringifyParam(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return String(value)
  }
}

function RawBodies({ call }: { call: TraceCallRecord }) {
  const t = useTranslation()
  return (
    <div className="flex flex-col gap-3">
      <RawBody title={t('trace.requestBody')} body={call.request.body} maxLines={80} />
      <RawHeaders title={t('trace.requestHeaders')} headers={call.request.headers} />
      {call.response ? (
        <>
          <RawBody title={t('trace.responseBody')} body={call.response.body} maxLines={80} />
          <RawHeaders title={t('trace.responseHeaders')} headers={call.response.headers} />
        </>
      ) : null}
    </div>
  )
}

function RawBody({ title, body, maxLines }: { title: string; body: TraceBodySnapshot; maxLines: number }) {
  const t = useTranslation()
  const code = body.contentType === 'json' ? formatTraceJson(body.preview) : body.preview
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[12px] font-semibold text-[var(--color-text-tertiary)]">{title}</span>
        <span className="font-mono text-[11px] tabular-nums text-[var(--color-text-tertiary)]">
          {formatBytes(body.bytes)}{body.truncated ? ` · ${t('trace.truncatedShort')}` : ''}
        </span>
      </div>
      {code ? (
        <TraceCode code={code} language={body.contentType === 'json' ? 'json' : 'text'} maxLines={maxLines} showLineNumbers={body.contentType === 'json'} />
      ) : (
        <EmptyState description={t('trace.noData')} variant="dashed" size="sm" />
      )}
    </div>
  )
}

function RawHeaders({ title, headers }: { title: string; headers: Record<string, string> }) {
  return (
    <div>
      <div className="mb-1.5 text-[12px] font-semibold text-[var(--color-text-tertiary)]">{title}</div>
      <TraceCode code={formatTraceJson(headers)} language="json" maxLines={20} showLineNumbers />
    </div>
  )
}

function NoticeBar({ text }: { text: string }) {
  const inset = useDetailInset()
  return (
    <div className={`rounded-[var(--radius-md)] bg-[var(--color-warning-container)] px-3.5 py-2 text-[12px] text-[var(--color-on-warning-container)] ${inset ? 'mx-6 mt-4' : 'mb-3'}`}>
      {text}
    </div>
  )
}
