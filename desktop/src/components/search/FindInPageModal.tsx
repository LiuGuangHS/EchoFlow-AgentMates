import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import {
  getConversationFindController,
  getConversationFindRevision,
  isFindScopeVisible,
  subscribeConversationFindController,
  type ConversationFindController,
} from './conversationFindBridge'
import {
  clearFindHighlights,
  collectFindRanges,
  FIND_ACTIVE_HIGHLIGHT,
  FIND_RESULTS_HIGHLIGHT,
  paintFindHighlights,
} from './findHighlights'
import { SearchField } from '@/components/ui/SearchField'
import { IconButton } from '@/components/ui/IconButton'
import { isTouchH5Document } from '@/lib/touchH5'
import { useTranslation } from '../../i18n'
import { useTabStore } from '../../stores/tabStore'

// JS-based scoped find-in-page. We walk text nodes in the document body EXCLUDING the
// sidebar (.sidebar-panel) and this find bar ([data-find-bar]), then highlight matches
// with the CSS Custom Highlight API (Range-based, no DOM mutation → React-safe).
// Why not native webContents.findInPage: it scans the whole document incl. the <input>
// value, so the search box matches itself and steals focus/caret. Scoping sidesteps that.

const FIND_DEBOUNCE_MS = 250
const CONVERSATION_AUXILIARY_CANDIDATES = [
  '[data-testid="workbench-panel"]',
  '[data-testid="session-activity-panel"]',
  '[data-testid="session-terminal-panel"]',
].join(', ')
const CONVERSATION_AUXILIARY_SURFACES = `${CONVERSATION_AUXILIARY_CANDIDATES}:not(.hidden)`

// ActiveSession keeps chat mounted behind the trajectory. A pending lookup may
// leave the visible panel without a controller, but its hidden chat is still there.
function visibleController() {
  const controller = getConversationFindController()
  if (!controller || controller.scope) return controller
  const panel = document.querySelector<HTMLElement>('[data-testid="session-trajectory-panel"]')
  return panel && isFindScopeVisible(panel) ? null : controller
}

function traceSelection() {
  const source = getConversationFindController()?.scope ?? document.activeElement
  const view = source?.closest('[data-trace-session], [data-testid="trajectory-view"]')
  // A narrow drawer covers the ledger. Return to its selected tab instead
  // of giving keyboard focus to an option underneath it.
  return view?.querySelector<HTMLElement>('[data-mode="drawer"] [role="tab"][aria-selected="true"]')
    ?? view?.querySelector<HTMLElement>('[role="treeitem"][aria-selected="true"], [data-testid="trajectory-table"] [role="option"][aria-selected="true"]')
}

type Props = {
  open: boolean
  onClose: () => void
}

export function FindInPageModal({ open, onClose }: Props) {
  const t = useTranslation()
  const [query, setQuery] = useState('')
  const [composition, setComposition] = useState<string | null>(null)
  const composing = composition !== null
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [count, setCount] = useState(0)
  const [activeIndex, setActiveIndex] = useState(0)
  const [auxiliaryRevision, setAuxiliaryRevision] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const rangesRef = useRef<Range[]>([])
  const conversationControllerRef = useRef<ConversationFindController | null>(null)
  const lastSearchQueryRef = useRef('')
  const searchSessionRef = useRef(Symbol())
  const activeIndexRef = useRef(0)
  activeIndexRef.current = activeIndex
  const conversationRevision = useSyncExternalStore(
    subscribeConversationFindController,
    getConversationFindRevision,
    getConversationFindRevision,
  )
  const conversationController = open ? visibleController() : null

  // Focus + reset whenever the bar opens; clear highlights when it closes.
  useEffect(() => {
    if (!open) {
      conversationControllerRef.current?.clear()
      conversationControllerRef.current = null
      clearFindHighlights()
      rangesRef.current = []
      lastSearchQueryRef.current = ''
      setComposition(null)
      setQuery('')
      setDebouncedQuery('')
      setCount(0)
      setActiveIndex(0)
      return
    }
    setQuery('')
    setDebouncedQuery('')
    setCount(0)
    setActiveIndex(0)
    rangesRef.current = []
    const focused = document.activeElement
    const selection = traceSelection()
    const origin = selection ?? (focused instanceof HTMLElement ? focused : null)
    const bar = inputRef.current?.closest('[data-find-bar]')
    // The shell keeps this bar mounted across tabs, even on a batched switch back.
    let sameTab = true
    const unsubscribe = useTabStore.subscribe((state, previous) => {
      if (state.activeTabId === previous.activeTabId) return
      sameTab = false
      setComposition(null)
    })
    const id = requestAnimationFrame(() => {
      if (sameTab && document.activeElement === focused) inputRef.current?.focus()
    })
    return () => {
      unsubscribe()
      cancelAnimationFrame(id)
      if (!sameTab || !origin || origin === document.body || !isFindScopeVisible(origin)) return
      if (selection && selection.getAttribute('aria-selected') !== 'true') return
      if (document.activeElement !== document.body && !bar?.contains(document.activeElement)) return
      const target = selection?.closest<HTMLElement>('[role="listbox"]') ?? origin
      target.focus({ preventScroll: true })
    }
  }, [open])

  // Starting a candidate also cancels a pending lookup for the previous text.
  useEffect(() => {
    if (!open || composing) return
    const id = setTimeout(() => setDebouncedQuery(query), FIND_DEBOUNCE_MS)
    return () => clearTimeout(id)
  }, [open, composing, query])

  // Clear highlights on unmount.
  useEffect(() => () => {
    conversationControllerRef.current?.clear()
    clearFindHighlights()
  }, [])

  useEffect(() => {
    if (!open || !debouncedQuery.trim() || typeof MutationObserver === 'undefined') return
    let refreshTimer: number | null = null
    const scope = conversationController?.scope ?? document.querySelector('[data-testid="session-trajectory-panel"]')
    const observer = new MutationObserver((mutations) => {
      // A panel can stay mounted across tabs. Ignore class churn inside
      // message rows and resolve the visible controller once per batch.
      const modeChanged = mutations.some(record => record.attributeName === 'data-mode' && scope && record.target.contains(scope))
      const ownerChanged = scope && !scope.isConnected || mutations.some(record =>
        record.type === 'attributes' && (!scope || record.target.contains(scope)),
      )
      if (modeChanged || (ownerChanged && visibleController() !== conversationController)) {
        setAuxiliaryRevision((current) => current + 1)
        return
      }
      if (conversationController && refreshTimer === null && mutationsTouchConversationAuxiliarySurface(mutations)) {
        refreshTimer = window.setTimeout(() => {
          refreshTimer = null
          setAuxiliaryRevision((current) => current + 1)
        }, 80)
      }
    })
    observer.observe(document.body, {
      subtree: true,
      childList: Boolean(conversationController || scope),
      characterData: Boolean(conversationController),
      attributes: true,
      attributeFilter: ['class', 'hidden', 'aria-hidden', 'inert', 'data-mode'],
    })
    return () => {
      observer.disconnect()
      if (refreshTimer !== null) window.clearTimeout(refreshTimer)
    }
  }, [conversationController, debouncedQuery, open])

  // Run (or clear) the search once the query settles.
  useEffect(() => {
    if (!open) return
    const q = debouncedQuery.trim()
    if (conversationControllerRef.current && conversationControllerRef.current !== conversationController) {
      conversationControllerRef.current.clear()
      conversationControllerRef.current = null
    }
    if (!q) {
      conversationControllerRef.current?.clear()
      conversationControllerRef.current = null
      clearFindHighlights()
      rangesRef.current = []
      setCount(0)
      setActiveIndex(0)
      lastSearchQueryRef.current = ''
      return
    }
    // The same query can outlive a controller while its panel is hidden.
    if (lastSearchQueryRef.current !== q) searchSessionRef.current = Symbol()
    // A visible workspace/activity/settings surface takes precedence over the
    // chat behind it. When no non-chat content matches, use the conversation
    // index so virtualized messages remain searchable.
    const searchRoots = conversationController
      ? Array.from(document.querySelectorAll<HTMLElement>(CONVERSATION_AUXILIARY_SURFACES))
      : [document.body]
    const ranges = collectFindRanges(q, searchRoots, '[inert]')
    if (ranges.length > 0) {
      const nextActiveIndex = lastSearchQueryRef.current === q && rangesRef.current.length > 0
        ? Math.min(activeIndexRef.current, ranges.length - 1)
        : 0
      conversationControllerRef.current?.clear()
      conversationControllerRef.current = null
      rangesRef.current = ranges
      setCount(ranges.length)
      setActiveIndex(nextActiveIndex)
      lastSearchQueryRef.current = q
      paintFindHighlights(ranges, nextActiveIndex)
      return
    }
    if (conversationController) {
      const preferredIndex = conversationControllerRef.current === conversationController &&
          lastSearchQueryRef.current === q && rangesRef.current.length === 0
        ? activeIndexRef.current
        : 0
      clearFindHighlights()
      rangesRef.current = []
      conversationControllerRef.current = conversationController
      const result = conversationController.searchWithPosition?.(q, preferredIndex, searchSessionRef.current)
      const matchCount = result?.count ?? conversationController.search(q, preferredIndex)
      const nextActiveIndex = result?.index ?? (matchCount > 0 ? Math.min(preferredIndex, matchCount - 1) : 0)
      setCount(matchCount)
      setActiveIndex(nextActiveIndex)
      lastSearchQueryRef.current = q
      return
    }
    conversationControllerRef.current = null
    rangesRef.current = ranges
    setCount(ranges.length)
    setActiveIndex(0)
    lastSearchQueryRef.current = q
    paintFindHighlights(ranges, 0)
  }, [auxiliaryRevision, conversationController, conversationRevision, debouncedQuery, open])

  // Next/previous — immediate, uses live state.
  function step(forward: boolean) {
    const activeConversationController = conversationControllerRef.current
    if (conversationController !== visibleController()) return
    if (activeConversationController && count > 0 && rangesRef.current.length === 0) {
      const nextConversationIndex = forward
        ? (activeIndex + 1) % count
        : (activeIndex - 1 + count) % count
      setActiveIndex(nextConversationIndex)
      activeConversationController.navigate(nextConversationIndex)
      return
    }
    const ranges = rangesRef.current
    if (ranges.length === 0) return
    const next = forward ? (activeIndex + 1) % ranges.length : (activeIndex - 1 + ranges.length) % ranges.length
    setActiveIndex(next)
    paintFindHighlights(ranges, next)
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault()
      step(!e.shiftKey) // Enter = next, Shift+Enter = previous
    }
  }

  if (!open) return null
  const touch = isTouchH5Document()
  const actionSize = touch ? '2xl' : 'xs'

  return createPortal(
    <div className="fixed right-3 top-3 z-[var(--z-dialog)] max-w-[calc(100vw-1.5rem)]" data-find-bar>
      {/* Highlight colors have to be real CSS declarations (the Custom Highlight
          API takes no class). They use the dedicated search-highlight pair —
          these wash over arbitrary page content, not a brand-soft panel, so
          borrowing the brand chip tokens reads wrong on tinted surfaces. */}
      <style>{`
        ::highlight(${FIND_RESULTS_HIGHLIGHT}) { background-color: var(--color-search-highlight); color: var(--color-on-search-highlight); }
        ::highlight(${FIND_ACTIVE_HIGHLIGHT}) { background-color: var(--color-search-highlight-active); color: var(--color-on-search-highlight-active); }
      `}</style>
      <div
        className="animate-overlay-in-top flex min-h-10 items-center gap-1 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] pl-2.5 pr-1.5 shadow-[var(--shadow-dropdown)] [[data-touch-h5]_&]:p-1"
        role="dialog"
        aria-label={t('search.findInPage.title')}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }}
      >
        <SearchField
          ref={inputRef}
          size={touch ? 'xl' : 'sm'}
          containerClassName="w-56 min-w-0"
          value={composition ?? query}
          onChange={value => {
            // SearchField updates this flag synchronously, before React can
            // render the end of composition and the final input may arrive.
            if (inputRef.current?.dataset.imeComposing) {
              setComposition(current => current === null ? null : value)
            } else {
              setQuery(value)
            }
          }}
          onCompositionStart={event => setComposition(event.currentTarget.value)}
          onCompositionEnd={event => {
            if (!composing) return
            setQuery(event.currentTarget.value)
            setComposition(null)
          }}
          onBlur={() => {
            if (composing) setComposition(null)
          }}
          clearable={false}
          clearLabel={t('common.clearSearch')}
          placeholder={t('search.findInPage.placeholder')}
          label={t('search.findInPage.placeholder')}
          onKeyDown={onKeyDown}
        />
        <span role="status" className="min-w-[48px] shrink-0 px-1 text-center font-mono text-[11px] tabular-nums text-[var(--color-text-secondary)]">
          {count > 0 ? `${activeIndex + 1} / ${count}` : (debouncedQuery.trim() ? '0' : '')}
        </span>
        <IconButton
          icon={<ChevronUp size={14} strokeWidth={1.75} aria-hidden="true" />}
          label={t('search.findInPage.previousMatch')}
          size={actionSize}
          tone="secondary"
          disabled={count === 0}
          onClick={() => step(false)}
        />
        <IconButton
          icon={<ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />}
          label={t('search.findInPage.nextMatch')}
          size={actionSize}
          tone="secondary"
          disabled={count === 0}
          onClick={() => step(true)}
        />
        <IconButton
          icon={<X size={14} strokeWidth={1.75} aria-hidden="true" />}
          label={t('search.findInPage.close')}
          size={actionSize}
          tone="secondary"
          onClick={onClose}
        />
      </div>
    </div>,
    document.body,
  )
}

function elementTouchesConversationAuxiliarySurface(element: Element) {
  return element.matches(CONVERSATION_AUXILIARY_CANDIDATES) ||
    Boolean(element.closest(CONVERSATION_AUXILIARY_CANDIDATES)) ||
    Boolean(element.querySelector(CONVERSATION_AUXILIARY_CANDIDATES))
}

/**
 * Each element is checked once per batch. Mounting N rows into one list yields
 * N records sharing that list as target, and its subtree query made the batch
 * quadratic: a 1,500-row mount spent 1.5s here.
 */
function mutationsTouchConversationAuxiliarySurface(mutations: MutationRecord[]) {
  const checked = new Set<Element>()
  const touches = (element: Element | null) => {
    if (!element || checked.has(element)) return false
    checked.add(element)
    return elementTouchesConversationAuxiliarySurface(element)
  }
  return mutations.some((mutation) => {
    const targetElement = mutation.target instanceof Element
      ? mutation.target
      : mutation.target.parentElement
    if (touches(targetElement)) return true
    return [...mutation.addedNodes, ...mutation.removedNodes].some((node) => (
      touches(node instanceof Element ? node : node.parentElement)
    ))
  })
}
