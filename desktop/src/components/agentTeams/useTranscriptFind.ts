import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { useProgressiveReveal } from './useProgressiveReveal'
import {
  notifyConversationFindContentChanged,
  registerConversationFindController,
  type ConversationFindController,
} from '@/components/search/conversationFindBridge'
import {
  clearFindHighlights,
  collectFindRanges,
  FIND_ACTIVE_HIGHLIGHT,
  MAX_FIND_MATCHES,
  paintFindHighlights,
} from '@/components/search/findHighlights'

// Markup contract with the lists that use this hook:
/** Marks the list whose rows are searched from data instead of from the DOM. */
const FIND_TRANSCRIPT_ATTRIBUTE = 'data-find-transcript'
/** Carries a row's key inside that list. */
const FIND_ROW_ATTRIBUTE = 'data-find-row'
/** The page around the list, whose other text (canvas, headers) stays searchable too. */
const FIND_SCOPE_ATTRIBUTE = 'data-agent-teams-workbench'

const TRANSCRIPT_SELECTOR = `[${FIND_TRANSCRIPT_ATTRIBUTE}]`

type TranscriptFindMatch =
  | { kind: 'page'; index: number }
  | { kind: 'row'; rowIndex: number; rowKey: string; occurrence: number }

export type TranscriptFindPosition = { session: symbol; match: TranscriptFindMatch }

export type TranscriptPosition = {
  limit: number
  scrollTop: number
  anchor?: { id: string; offset: number }
  find: TranscriptFindPosition | null
}

/** Newest-first inserts can push the first visible message onto the next page. */
export function useTranscriptScroll(
  rows: ReadonlyArray<{ message: { id: string } }>,
  { limit, revealThrough, scrollRootRef }: ReturnType<typeof useProgressiveReveal>,
  initial?: TranscriptPosition | null,
  active = true,
) {
  const anchor = useRef(initial?.anchor)
  const restoreTop = useRef(initial?.scrollTop)
  useLayoutEffect(() => {
    const list = scrollRootRef.current
    if (!active || !list) return
    const saved = anchor.current
    if (saved) {
      const index = rows.findIndex(row => row.message.id === saved.id)
      if (index >= limit) {
        revealThrough(index)
        return
      }
      const row = index >= 0 ? list.querySelector(TRANSCRIPT_SELECTOR)?.children[index] : null
      if (row) {
        list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - saved.offset
        restoreTop.current = undefined
        return
      }
      anchor.current = undefined
      restoreTop.current = undefined
      list.scrollTop = 0
    }
    if (restoreTop.current !== undefined) {
      list.scrollTop = restoreTop.current
      restoreTop.current = undefined
    }
  }, [active, limit, revealThrough, rows, scrollRootRef])

  function rememberScroll(list: HTMLElement) {
    if (!active) return
    anchor.current = undefined
    if (list.scrollTop <= 0) return
    const { left, top, width } = list.getBoundingClientRect()
    // The inspector has an 8px gap between rows. Probe past it as well.
    for (const inset of [1, 10]) {
      const row = document.elementFromPoint?.(left + width / 2, top + inset)
        ?.closest<HTMLElement>(`[${FIND_ROW_ATTRIBUTE}]`)
      if (row?.dataset.findRow && list.contains(row)) {
        anchor.current = { id: row.dataset.findRow, offset: row.getBoundingClientRect().top - top }
        return
      }
    }
  }
  return { anchor, rememberScroll }
}

function findSurfaces(anchor: HTMLElement | null) {
  return {
    scope: anchor?.closest<HTMLElement>(`[${FIND_SCOPE_ATTRIBUTE}]`) ?? document.body,
    list: anchor?.querySelector<HTMLElement>(TRANSCRIPT_SELECTOR) ?? null,
  }
}

/**
 * Find-in-page for a progressively mounted message list.
 *
 * The find bar walks the DOM, so rows that have not been mounted yet were
 * invisible to it. While the list is on screen it registers a find controller
 * (the bridge the virtualized chat transcript uses): the rest of the page is
 * still searched as text, the list itself from its data, and moving to a match
 * mounts the pages up to that row before highlighting inside it.
 */
export function useTranscriptFind<Row>({
  enabled = true,
  initialPosition,
  rows,
  rowKey,
  rowText,
  revealThrough,
  anchorRef,
}: {
  enabled?: boolean
  initialPosition?: TranscriptFindPosition | null
  rows: Row[]
  rowKey: (row: Row) => string
  /** What the row shows, in on-screen order, so occurrence N is the Nth one painted. */
  rowText: (row: Row) => string
  revealThrough: (index: number) => void
  /** Any element inside the list's scroller; the list and page are found from it. */
  anchorRef: RefObject<HTMLElement | null>
}) {
  const latestRef = useRef({ rows, rowKey, rowText, revealThrough })
  latestRef.current = { rows, rowKey, rowText, revealThrough }
  const matchesRef = useRef<TranscriptFindMatch[]>([])
  const positionRef = useRef<TranscriptFindPosition | null>(initialPosition ?? null)
  const controllerRef = useRef<ConversationFindController | null>(null)
  const [active, setActive] = useState<{
    match: TranscriptFindMatch
    query: string
    refresh: boolean
  } | null>(null)

  useEffect(() => {
    if (!enabled) return
    const show = (match: TranscriptFindMatch | undefined, query: string, session: symbol, refresh = false) => {
      positionRef.current = match ? { session, match } : null
      if (!match) {
        setActive(null)
        clearFindHighlights()
        return
      }
      if (match.kind === 'row') latestRef.current.revealThrough(match.rowIndex)
      setActive({ match, query, refresh })
    }
    let lastQuery = ''
    function searchWithPosition(query: string, preferredIndex: number, session: symbol) {
      const refreshing = lastQuery === query && matchesRef.current.length > 0
      lastQuery = query
      const { rows: currentRows, rowKey: keyOf, rowText: textOf } = latestRef.current
      const { scope } = findSurfaces(anchorRef.current)
      const pageCount = collectFindRanges(query, [scope], TRANSCRIPT_SELECTOR).length
      const matches: TranscriptFindMatch[] = Array.from(
        { length: pageCount },
        (_, index) => ({ kind: 'page', index }),
      )
      const needle = query.toLowerCase()
      for (let rowIndex = 0; rowIndex < currentRows.length && matches.length < MAX_FIND_MATCHES; rowIndex++) {
        const row = currentRows[rowIndex]!
        const text = textOf(row).toLowerCase()
        let occurrence = 0
        let offset = text.indexOf(needle)
        while (offset !== -1 && matches.length < MAX_FIND_MATCHES) {
          matches.push({ kind: 'row', rowIndex, rowKey: keyOf(row), occurrence })
          occurrence += 1
          offset = text.indexOf(needle, offset + needle.length)
        }
      }
      matchesRef.current = matches
      // New messages can move the selected occurrence to another page.
      const previous = positionRef.current?.session === session ? positionRef.current.match : null
      const restored = previous?.kind === 'row'
        ? matches.findIndex(match => (
          match.kind === 'row' && match.rowKey === previous.rowKey && match.occurrence === previous.occurrence
        ))
        : -1
      const index = restored >= 0 ? restored : Math.min(preferredIndex, Math.max(0, matches.length - 1))
      show(matches[index], query, session, refreshing && restored >= 0)
      return { count: matches.length, index }
    }
    const controller: ConversationFindController = {
      searchWithPosition,
      search(query, preferredIndex = 0) {
        return searchWithPosition(query, preferredIndex, Symbol()).count
      },
      navigate(index) {
        const match = matchesRef.current[index]
        if (match && positionRef.current) show(match, lastQuery, positionRef.current.session)
      },
      clear() {
        matchesRef.current = []
        setActive(null)
        clearFindHighlights()
      },
    }
    controllerRef.current = controller
    const unregister = registerConversationFindController(controller)
    return () => {
      controllerRef.current = null
      if (matchesRef.current.length) controller.clear()
      unregister()
    }
  }, [anchorRef, enabled])

  // A changed list re-runs an open search, the way the chat transcript does.
  const notifiedRowsRef = useRef(rows)
  useEffect(() => {
    if (notifiedRowsRef.current === rows) return
    notifiedRowsRef.current = rows
    const controller = controllerRef.current
    if (controller) notifyConversationFindContentChanged(controller)
  }, [rows])

  // Paint after the commit that mounted the target row.
  useLayoutEffect(() => {
    if (!active) return
    const { scope, list } = findSurfaces(anchorRef.current)
    const pageRanges = collectFindRanges(active.query, [scope], TRANSCRIPT_SELECTOR)
    const rowRanges = list ? collectFindRanges(active.query, [list]) : []
    const { match } = active
    let activeIndex = -1
    if (match.kind === 'page') {
      activeIndex = match.index < pageRanges.length ? match.index : -1
    } else {
      const rowElement = list
        ? Array.from(list.querySelectorAll<HTMLElement>(`[${FIND_ROW_ATTRIBUTE}]`))
          .find((element) => element.getAttribute(FIND_ROW_ATTRIBUTE) === match.rowKey)
        : undefined
      const inRow = rowElement
        ? rowRanges.filter((range) => rowElement.contains(range.startContainer))
        : []
      const target = inRow[Math.min(match.occurrence, inRow.length - 1)]
      if (target) activeIndex = pageRanges.length + rowRanges.indexOf(target)
      // Markdown can render the matched source differently; still bring the row up.
      else if (!active.refresh) rowElement?.scrollIntoView?.({ block: 'center' })
    }
    const ranges = [...pageRanges, ...rowRanges]
    // A live refresh repaints the same hit without replaying the find bar's smooth scroll.
    paintFindHighlights(ranges, active.refresh ? -1 : activeIndex)
    const selected = ranges[activeIndex]
    if (active.refresh && selected && CSS.highlights && typeof Highlight !== 'undefined') {
      const highlight = new Highlight()
      highlight.add(selected)
      highlight.priority = 1
      CSS.highlights.set(FIND_ACTIVE_HIGHLIGHT, highlight)
    }
  }, [active, anchorRef])

  return positionRef
}
