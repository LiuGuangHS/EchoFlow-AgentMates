import { useState, useEffect, useId, useRef, useMemo, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Folder, MessageSquare, X } from 'lucide-react'
import { useTranslation, type TranslationKey } from '../../i18n'
import { useSessionStore } from '../../stores/sessionStore'
import { useTabStore } from '../../stores/tabStore'
import { currentHistoryLifecycle, useChatStore } from '../../stores/chatStore'
import { useTrajectoryViewStore } from '../../stores/trajectoryViewStore'
import { useUIStore } from '../../stores/uiStore'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { isDesktopRuntime } from '@/lib/desktopRuntime'
import { useMobileShellLayout } from '../mobile/mobileShellLayout'
import type { UIMessage } from '../../types/chat'
import { useSessionRuntimeStore } from '@/stores/sessionRuntimeStore'
import { sessionsApi } from '@/api/sessions'
import { searchApi, type SessionSearchResult, type SessionMatch, type SessionMatchRole } from '../../api/search'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { isTouchH5Document } from '@/lib/touchH5'
import { SearchField } from '@/components/ui/SearchField'
import { LoadingState } from '@/components/ui/LoadingState'
import { Spinner } from '@/components/ui/Spinner'

const DEBOUNCE_MS = 250
const RECENT_LIMIT = 8
const SEARCH_LIMIT = 50
const MATCH_PREVIEW_PER_SESSION = 3
const OPEN_SUMMARY_TIMEOUT_MS = 5_000

type Props = {
  open: boolean
  onClose: () => void
  projects?: { key: string; title: string; workDir?: string }[]
  onProject?: (key: string) => void
}

/** Sessions share one title across their individually selectable excerpts. */
type Row = {
  projectKey?: string
  sessionId: string
  title: string
  projectPath: string
  workDir: string | null
  modifiedAt: string
  matchCount: number
  match?: SessionMatch
  matchIndex?: number
}

// Only an absent UUID warrants fetching older history. A conflicting or
// ambiguous entry is already loaded and should leave the chat at its own position.
function matchingMessageKey(messages: UIMessage[], match: SessionMatch, checkedHead?: UIMessage) {
  const type = match.role === 'user' ? 'user_text' : 'assistant_text'
  const candidates: { id: string; content: string }[] = []
  for (const message of messages) {
    // loadOlderHistory prepends rows, retaining the existing message objects.
    if (message === checkedHead) break
    if (message.type !== 'user_text' && message.type !== 'assistant_text') continue
    if ((message.transcriptMessageId ?? message.id) !== match.messageId) continue
    if (message.type !== type) return null
    candidates.push(message)
  }
  if (!candidates.length) return undefined
  if (candidates.length === 1) return match.messageId
  // A tool call can split one assistant entry into several rendered text blocks.
  // Sending the shared UUID would always select the first one.
  const excerpt = match.snippet.replace(/^…|…$/g, '').replace(/\s+/g, ' ').trim()
  if (!excerpt) return null
  const blocks = candidates.filter(message => message.content.replace(/\s+/g, ' ').includes(excerpt))
  return blocks.length === 1 ? blocks[0]!.id : null
}

function revealSearchMatch(sessionId: string, match: SessionMatch, owner: AbortSignal) {
  // JSONL line numbers do not survive projection into the chat timeline.
  if (typeof match.messageId !== 'string' || !match.messageId.trim()) return
  if (owner.aborted || useTabStore.getState().activeTabId !== sessionId) return

  const cursors = new Set<string>()
  let lifecycle: number | undefined
  let checkedHead: UIMessage | undefined
  let stopped = false
  let paging = false
  let target: { uuids: string[] } | undefined
  owner.addEventListener('abort', stop)
  const unsubscribe = [
    useTabStore.subscribe(state => {
      if (state.activeTabId !== sessionId) stop()
    }),
    useSessionStore.subscribe((state, previous) => {
      if (state.sessions !== previous.sessions && state.sessions.some(item => item.id === sessionId && item.archived)) stop()
    }),
    useChatStore.subscribe((state, previous) => {
      const chat = state.sessions[sessionId]
      const before = previous.sessions[sessionId]
      if (chat === before) return
      if (!chat) return stop()
      if (lifecycle !== undefined && (
        chat.connectionState === 'disconnected' || currentHistoryLifecycle(sessionId) !== lifecycle
      )) return stop()
      // Live edits can change the already scanned part of the conversation.
      if (chat.messages !== before?.messages && chat.historyPage === before?.historyPage) checkedHead = undefined
      advance()
    }),
    useTrajectoryViewStore.subscribe((state, previous) => {
      if (state.nav !== previous.nav && !(state.nav?.to === 'chat' && state.nav.target === target)) stop()
    }),
  ]

  function stop() {
    if (stopped) return
    stopped = true
    owner.removeEventListener('abort', stop)
    for (const release of unsubscribe) release()
    const { nav, consumeNav } = useTrajectoryViewStore.getState()
    if (nav?.to === 'chat' && nav.target === target) consumeNav(nav.nonce)
  }

  // ActiveSession owns connection and initial hydration. MessageList consumes
  // revealInChat once, so wait for the requested row before publishing it.
  function advance() {
    if (stopped || paging || target) return
    const chat = useChatStore.getState().sessions[sessionId]
    // A reactivated tab can briefly expose its previous connection's cache.
    if (!chat || chat.connectionState === 'disconnected' || chat.awaitingReconnectSync) return
    lifecycle ??= currentHistoryLifecycle(sessionId)
    if (chat.historyStatus === 'loading' || chat.historyPageLoading) return
    if (chat.historyStatus === 'error') return stop()
    if (chat.historyStatus === 'idle' && !chat.historyHydrated) return
    const key = matchingMessageKey(chat.messages, match, checkedHead)
    if (key === null) return stop()
    if (key) {
      target = { uuids: [key] }
      useTrajectoryViewStore.getState().revealInChat(sessionId, target)
      return
    }
    const cursor = chat.historyPage?.nextCursor
    if (!chat.historyWindowed || !cursor || chat.historyError || cursors.has(cursor)) return stop()
    cursors.add(cursor)
    checkedHead = chat.messages[0]
    paging = true
    void useChatStore.getState().loadOlderHistory(sessionId).then(() => {
      paging = false
      advance()
    }, stop)
  }

  advance()
  return stop
}

export function GlobalSearchModal({ open, onClose, projects, onProject }: Props) {
  const t = useTranslation()
  const touch = isTouchH5Document()
  const workspace = getPhoneWorkspace()
  const layout = useMobileShellLayout(isDesktopRuntime())
  const owner = connectionSignal()
  const sessions = useSessionStore((s) => s.sessions)

  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SessionSearchResult[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [truncated, setTruncated] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)

  const inputRef = useRef<HTMLInputElement>(null)
  const listId = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const requestRef = useRef<{ controller: AbortController; row?: Row } | null>(null)
  const stopNavigation = useRef<(() => void) | undefined>(undefined)
  const [isComposing, setIsComposing] = useState(false)

  // A selected hit outlives the search dialog while ActiveSession loads its chat.
  useEffect(() => () => stopNavigation.current?.(), [])

  useEffect(() => {
    if (!open) return
    stopNavigation.current?.()
    const reset = () => {
      requestRef.current?.controller.abort()
      setQuery('')
      setIsComposing(false)
    }
    reset()
    const unsubscribe = subscribeConnection(reset)
    const id = requestAnimationFrame(() => inputRef.current?.focus())
    return () => {
      cancelAnimationFrame(id)
      unsubscribe()
    }
  }, [open])

  // Each visible query owns its debounce, search and any pending summary.
  useEffect(() => {
    const q = open ? query.trim() : ''
    setResults([])
    setError(false)
    setTruncated(false)
    setActiveIndex(0)
    setLoading(Boolean(q))
    if (!open) return

    const controller = new AbortController()
    requestRef.current = { controller }
    const { signal } = controller
    async function search() {
      if (signal.aborted) return
      try {
        const resp = await searchApi.searchSessions(
          q,
          { limit: SEARCH_LIMIT, matchesPerSession: MATCH_PREVIEW_PER_SESSION },
          { signal },
        )
        if (signal.aborted) return
        setResults(resp.results.filter(hit => !('archived' in hit && hit.archived === true)))
        setTruncated(resp.truncated)
      } catch (error) {
        if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) return
        setError(true)
      } finally {
        if (!signal.aborted) {
          requestRef.current = null
          setLoading(false)
        }
      }
    }
    const id = q && !isComposing ? window.setTimeout(search, DEBOUNCE_MS) : undefined
    return () => {
      window.clearTimeout(id)
      requestRef.current?.controller.abort()
      requestRef.current = null
    }
  }, [isComposing, open, query])

  const isSearching = query.trim().length > 0

  const rows: Row[] = useMemo(() => {
    if (!open) return []
    if (!isSearching) {
      const recentSessions = sessions.filter(session => !session.archived)
        .sort((a, b) => (a.modifiedAt < b.modifiedAt ? 1 : a.modifiedAt > b.modifiedAt ? -1 : 0))
        .slice(0, RECENT_LIMIT)
      return recentSessions.map((s) => ({
        sessionId: s.id,
        title: s.title,
        projectPath: s.projectPath,
        workDir: s.workDir,
        modifiedAt: s.modifiedAt,
        matchCount: 0,
      }))
    }
    const terms = query.trim().toLocaleLowerCase().split(/\s+/)
    const matches = (projects ?? []).filter(project => {
      const text = [project.title, project.key, project.workDir].join(' ').toLocaleLowerCase().replaceAll('\\', '/')
      return terms.every(term => text.includes(term.replaceAll('\\', '/')))
    }).map(project => ({
      projectKey: project.key, sessionId: 'project:' + project.key, title: project.title,
      projectPath: project.key, workDir: project.workDir ?? null, modifiedAt: '', matchCount: 0,
    }))
    const archived = new Set(sessions.filter(session => session.archived).map(session => session.id))
    const hits = results.flatMap(({ matches, ...row }): Row[] => {
      if (archived.has(row.sessionId)) return []
      if (!matches.length) return [row]
      return matches.slice(0, MATCH_PREVIEW_PER_SESSION).map((match, matchIndex) => ({ ...row, match, matchIndex }))
    })
    return [...matches, ...hits]
  }, [open, isSearching, sessions, results, projects, query])

  // Keep the active row in view.
  useEffect(() => {
    setActiveIndex((index) => rows.length === 0 ? 0 : Math.min(index, rows.length - 1))
  }, [rows.length])

  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-index="${activeIndex}"]`)
      ?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex])

  async function openRow(row: Row) {
    if (owner.aborted) return
    const pending = requestRef.current
    if (pending?.row && !row.projectKey && pending.row.sessionId === row.sessionId && !pending.controller.signal.aborted) {
      pending.row = row
      return
    }
    stopNavigation.current?.()
    pending?.controller.abort()
    requestRef.current = null
    setLoading(false)
    if (row.projectKey) {
      onProject?.(row.projectKey)
      onClose()
      return
    }

    const currentSession = () => useSessionStore.getState().sessions.find(item => item.id === row.sessionId)
    let session = currentSession()
    let match = row.match
    if (session?.archived) return
    const runtimeSelections = useSessionRuntimeStore.getState().selections
    if (!session) {
      // Resolve hits outside the sidebar list before activating their tab.
      const controller = new AbortController()
      const opening = { controller, row }
      requestRef.current = opening
      const unsubscribe = useTabStore.subscribe((state, previous) => {
        if (state.activeTabId !== previous.activeTabId) controller.abort()
      })
      setLoading(true)
      try {
        session = await sessionsApi.getSummary(row.sessionId, { signal: controller.signal, timeout: OPEN_SUMMARY_TIMEOUT_MS })
      } catch {
        // Older hosts may only provide a title in the search result.
        session = currentSession()
      } finally {
        unsubscribe()
      }
      if (requestRef.current !== opening) return
      requestRef.current = null
      setLoading(false)
      if (controller.signal.aborted || owner.aborted || currentSession()?.archived) return
      if (session && (session.id !== row.sessionId || session.archived)) {
        setResults(hits => hits.filter(hit => hit.sessionId !== row.sessionId))
        return
      }
      match = opening.row.match
    }

    if (session) useSessionStore.getState().openHistoricalSession(session, runtimeSelections)
    else useTabStore.getState().openTab(row.sessionId, row.title)
    if (owner.aborted) return
    if (workspace && layout === 'phone') useUIStore.getState().setSidebarOpen(false)
    if (match) stopNavigation.current = revealSearchMatch(row.sessionId, match, owner)
    onClose()
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (isComposing || e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (rows.length === 0) return
      setActiveIndex((i) => Math.min(i + 1, rows.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (rows.length === 0) return
      setActiveIndex((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const row = rows[activeIndex]
      if (row) openRow(row)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    }
  }

  if (!open) return null

  return createPortal(
    <div className="fixed inset-0 z-[var(--z-dialog)] flex items-start justify-center pt-[12vh]">
      <div
        className="absolute inset-0 bg-[var(--color-modal-scrim)] transition-opacity duration-200"
        onClick={onClose}
      />

      {/* The command palette (「素」): a paper sheet with a 52px query row,
          sectioned 36px rows, and the key legend as its footer. */}
      <div
        className="animate-overlay-in relative z-10 flex max-h-[70vh] w-[620px] max-w-[calc(100vw-48px)] flex-col overflow-hidden rounded-[var(--radius-xl)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] shadow-[var(--shadow-dropdown)]"
        role="dialog"
        aria-modal="true"
        aria-label={t('search.global.placeholder')}
      >
        {/* Search input */}
        <div className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-[var(--color-border)] px-3.5">
          <SearchField
            ref={inputRef}
            aria-controls={listId}
            activeDescendantId={rows[activeIndex] ? `${listId}-${activeIndex}` : undefined}
            size={touch ? 'xl' : 'lg'}
            containerClassName="min-w-0 flex-1"
            value={query}
            onChange={setQuery}
            clearable={false}
            clearLabel={t('common.clearSearch')}
            placeholder={t('search.global.placeholder')}
            label={t('search.global.placeholder')}
            onCompositionStart={() => setIsComposing(true)}
            onCompositionEnd={() => setIsComposing(false)}
            onKeyDown={handleKeyDown}
          />
          {loading && rows.length > 0 && (
            <Spinner size={14} label={t('search.global.loading')} className="text-[var(--color-text-tertiary)]" />
          )}
          {touch ? (
            <IconButton
              icon={<X size={18} aria-hidden="true" />}
              label={t('search.global.close')}
              size="2xl"
              onClick={onClose}
            />
          ) : (
            <Button
              variant="ghost"
              size="xs"
              onClick={onClose}
              aria-label={t('search.global.close')}
              title={t('search.global.close')}
              className="shrink-0"
            >
              <Keycap>esc</Keycap>
            </Button>
          )}
        </div>

        {/* Results */}
        <div id={listId} ref={listRef} className="min-h-0 flex-1 overflow-y-auto pb-1.5" role="listbox">
          {!isSearching ? (
            <>
              {rows.length > 0 && <SectionTitle>{t('search.global.recentTitle')}</SectionTitle>}
              {rows.map((row, i) => (
                <ResultRow
                  key={row.sessionId}
                  listId={listId}
                  row={row}
                  touch={touch}
                  index={i}
                  active={i === activeIndex}
                  onActivate={setActiveIndex}
                  onOpen={openRow}
                  t={t}
                />
              ))}
            </>
          ) : loading && rows.length === 0 ? (
            <LoadingState size="sm" variant="inline" className="w-full justify-center px-4 py-8" label={t('search.global.loading')} />
          ) : error && !rows.length ? (
            <div role="alert" className="px-4 py-8 text-center text-[13px] text-[var(--color-error)]">
              {t('search.global.error')}
            </div>
          ) : rows.length === 0 ? (
            <div className="px-4 py-8 text-center text-[13px] text-[var(--color-text-tertiary)]">
              {t('search.global.noResults')}
            </div>
          ) : (
            <>
              <div className="h-1.5" aria-hidden="true" />
              {rows.map((row, i) => (
                <ResultRow
                  key={`${row.sessionId}:${row.matchIndex ?? 0}`}
                  listId={listId}
                  row={row}
                  touch={touch}
                  index={i}
                  active={i === activeIndex}
                  onActivate={setActiveIndex}
                  onOpen={openRow}
                  t={t}
                />
              ))}
              {error && <div role="alert" className="p-3 text-sm text-[var(--color-error)]">{t('search.global.error')}</div>}
              {truncated && (
                <div className="px-4 py-2 text-center text-[12px] text-[var(--color-text-tertiary)]">
                  {t('search.global.truncated', { count: SEARCH_LIMIT })}
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer hints */}
        <div className="flex shrink-0 items-center gap-1 border-t border-[var(--color-border)] px-3.5 py-2.5 text-[11px] text-[var(--color-text-tertiary)]">
          <Keycap>↑</Keycap>
          <Keycap>↓</Keycap>
          <span className="ml-0.5 mr-2.5">{t('fileSearch.navigate')}</span>
          <Keycap>↵</Keycap>
          <span className="ml-0.5 mr-2.5">{t('fileSearch.select')}</span>
          <Keycap>esc</Keycap>
          <span className="ml-0.5">{t('fileSearch.close')}</span>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/** 「素」 kbd: mono 11, 18px tall, `--radius-xs`, hairline, paper fill, tertiary ink. */
const KEYCAP_CLASS = 'inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-[var(--radius-xs)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] px-1 font-mono text-[11px] leading-none text-[var(--color-text-tertiary)]'

function Keycap({ children }: { children: ReactNode }) {
  return <kbd className={KEYCAP_CLASS}>{children}</kbd>
}

function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <div className="px-4 pb-1 pt-2.5 text-[11px] font-semibold text-[var(--color-text-tertiary)]">
      {children}
    </div>
  )
}

type RowProps = {
  row: Row
  listId: string
  touch: boolean
  index: number
  active: boolean
  onActivate: (index: number) => void
  onOpen: (row: Row) => void
  t: (key: TranslationKey, params?: Record<string, string | number>) => string
}

function ResultRow({ row, listId, touch, index, active, onActivate, onOpen, t }: RowProps) {
  const id = `${listId}-${index}`
  const titleId = `${listId}-${index - (row.matchIndex ?? 0)}-title`
  const project = projectLabel(row)
  const time = formatRelativeTime(row.modifiedAt, t)
  const meta = row.projectKey ? row.workDir || row.projectKey : [project, time].filter(Boolean).join(' · ')
  const RowIcon = row.projectKey ? Folder : MessageSquare
  return (
    <div
      id={id}
      data-index={index}
      role="option"
      tabIndex={0}
      aria-selected={active}
      aria-labelledby={row.match ? `${titleId} ${id}-snippet` : undefined}
      title={row.projectKey ? meta : row.title}
      onFocus={() => onActivate(index)}
      onMouseEnter={() => onActivate(index)}
      onClick={() => onOpen(row)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onOpen(row)
      }}
      className={`mx-1.5 flex w-[calc(100%-12px)] cursor-pointer flex-col rounded-[var(--radius-md)] px-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] ${
        touch ? 'min-h-11 justify-center' : ''
      } ${
        active ? 'bg-[var(--color-surface-selected)]' : 'hover:bg-[var(--color-surface-hover)]'
      }`}
    >
      {!row.matchIndex && <div className="flex h-9 w-full min-w-0 items-center gap-2.5">
        <RowIcon size={14} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" aria-hidden="true" />
        <span id={titleId} className="min-w-0 flex-1 truncate text-[13px] text-[var(--color-text-primary)]">
          {row.title}
        </span>
        {row.matchCount > 0 && (
          <span className="shrink-0 text-[12px] tabular-nums text-[var(--color-text-tertiary)]">
            {t('search.global.matchCount', { count: row.matchCount })}
          </span>
        )}
        <span className="max-w-[45%] shrink-0 truncate text-[12px] tabular-nums text-[var(--color-text-tertiary)]">
          {meta}
        </span>
        {active && !touch && <Keycap>↵</Keycap>}
      </div>}
      {row.match && (
        <div id={`${id}-snippet`} className="flex min-h-7 w-full min-w-0 items-center gap-2 py-1 pl-6">
          <RoleBadge role={row.match.role} t={t} />
          <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--color-text-secondary)]">
            {renderHighlighted(row.match.snippet, row.match.highlights)}
          </span>
          {active && !!row.matchIndex && !touch && <Keycap>↵</Keycap>}
        </div>
      )}
    </div>
  )
}

function RoleBadge({
  role,
  t,
}: {
  role: SessionMatchRole
  t: (key: TranslationKey, params?: Record<string, string | number>) => string
}) {
  const isUser = role === 'user'
  // A speaker label, not a state: neutral either way, the words tell them apart.
  return (
    <Badge tone="neutral" size="xs" pill={false} className="shrink-0 leading-none">
      {isUser ? t('search.global.roleUser') : t('search.global.roleAssistant')}
    </Badge>
  )
}

/** Wrap matched ranges of `snippet` in <mark> for highlighting. */
function renderHighlighted(
  snippet: string,
  highlights: Array<{ start: number; end: number }>,
): ReactNode {
  if (!highlights.length) return snippet
  const parts: ReactNode[] = []
  let cursor = 0
  for (const h of highlights) {
    const start = Math.max(0, Math.min(h.start, snippet.length))
    const end = Math.max(start, Math.min(h.end, snippet.length))
    if (start > cursor) parts.push(snippet.slice(cursor, start))
    parts.push(
      <mark
        key={`${start}-${end}`}
        className="rounded-[var(--radius-xs)] bg-[var(--color-search-highlight)] px-px text-[var(--color-on-search-highlight)]"
      >
        {snippet.slice(start, end)}
      </mark>,
    )
    cursor = end
  }
  if (cursor < snippet.length) parts.push(snippet.slice(cursor))
  return parts
}

function projectLabel(row: Row): string {
  const candidate = row.workDir || row.projectPath
  if (!candidate) return ''
  const segments = candidate.split('/').filter(Boolean)
  return segments[segments.length - 1] ?? candidate
}

function formatRelativeTime(
  dateStr: string,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string,
): string {
  const date = new Date(dateStr)
  const timestamp = date.getTime()
  if (!Number.isFinite(timestamp)) return ''

  const diff = Date.now() - timestamp
  const min = Math.floor(diff / 60000)
  if (min < 1) return t('session.timeJustNow')
  if (min < 60) return t('session.timeMinutes', { n: min })
  const hr = Math.floor(min / 60)
  if (hr < 24) return t('session.timeHours', { n: hr })
  const day = Math.floor(hr / 24)
  if (day < 30) return t('session.timeDays', { n: day })
  return new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric' }).format(date)
}
