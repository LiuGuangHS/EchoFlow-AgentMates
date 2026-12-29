import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Group, Panel, Separator, usePanelRef } from 'react-resizable-panels'

import { useTranslation } from '@/i18n'

const STORAGE_KEY = 'trace.treeWidth'
const DEFAULT_WIDTH = 400
const MIN_WIDTH = 280
const MAX_WIDTH = 560

function clampWidth(width: number): number {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width)))
}

function readStoredWidth(): number {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY)
    const parsed = stored === null ? Number.NaN : Number.parseInt(stored, 10)
    return Number.isFinite(parsed) ? clampWidth(parsed) : DEFAULT_WIDTH
  } catch {
    return DEFAULT_WIDTH
  }
}

function persistWidth(width: number) {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(width))
  } catch {
    // localStorage unavailable (private mode); keep the in-memory width.
  }
}

type Props = {
  tree: ReactNode
  detail: ReactNode
  loading?: boolean
}

export function TraceSplitLayout({ tree, detail, loading = false }: Props) {
  const t = useTranslation()
  const treeId = useId()
  const panel = usePanelRef()
  const divider = useRef<HTMLDivElement>(null)
  const [initialWidth] = useState(readStoredWidth)
  const [width, setWidth] = useState(initialWidth)
  const savedWidth = useRef(initialWidth)
  const [desktop] = useState(() => window.matchMedia?.('(min-width: 64rem)'))
  const [wide, setWide] = useState(desktop?.matches ?? true)
  const disabled = loading || !wide

  useLayoutEffect(() => {
    if (!desktop) return
    const update = () => setWide(desktop.matches)
    desktop.addEventListener('change', update)
    return () => desktop.removeEventListener('change', update)
  }, [desktop])

  useLayoutEffect(() => {
    // Crossing the breakpoint can interrupt a drag before it commits.
    if (wide) panel.current?.resize(savedWidth.current)
  }, [wide, panel])

  function saveWidth(pixels: number) {
    savedWidth.current = clampWidth(pixels)
    persistWidth(savedWidth.current)
  }

  return (
    <Group
      orientation={wide ? 'horizontal' : 'vertical'}
      disabled={disabled}
      resizeTargetMinimumSize={{ fine: 12, coarse: 32 }}
      data-testid={loading ? 'trace-skeleton' : 'trace-split-layout'}
      aria-hidden={loading || undefined}
      {...(loading ? { inert: '' } : {})}
      className="min-h-0 flex-1"
      onLayoutChanged={(layout, { isUserInteraction }) => {
        const separator = divider.current
        const percentage = layout[treeId]
        if (disabled || !isUserInteraction || !separator?.parentElement || percentage === undefined) return

        // Keyboard changes arrive before the panel DOM reflects the new width.
        const available = separator.parentElement.clientWidth - separator.offsetWidth
        if (available > 0) saveWidth(available * percentage / 100)
      }}
    >
      <Panel
        id={treeId}
        panelRef={panel}
        defaultSize={wide ? initialWidth : '40vh'}
        minSize={wide ? MIN_WIDTH : '40vh'}
        maxSize={wide ? MAX_WIDTH : '40vh'}
        groupResizeBehavior="preserve-pixel-size"
        onResize={({ inPixels }) => {
          if (wide) setWidth(clampWidth(inPixels))
        }}
        className="flex min-h-0 min-w-0 flex-col"
        style={{ overflow: 'hidden' }}
      >
        {tree}
      </Panel>
      <Separator
        elementRef={divider}
        disabled={disabled}
        disableDoubleClick
        data-testid="trace-split-divider"
        aria-label={t('trace.tree.aria')}
        aria-valuetext={width + ' px'}
        onDoubleClick={() => {
          if (disabled) return
          panel.current?.resize(DEFAULT_WIDTH)
          saveWidth(DEFAULT_WIDTH)
        }}
        className="group relative z-20 hidden w-px bg-[var(--color-border)] lg:block"
      >
        <div className="absolute inset-y-0 -left-px w-[3px] motion-safe:transition-colors group-data-[separator=hover]:bg-[var(--color-primary-fixed-dim)] group-data-[separator=active]:bg-[var(--color-border-focus)] group-focus-visible:bg-[var(--color-border-focus)] forced-colors:group-focus-visible:outline forced-colors:group-focus-visible:outline-[Highlight]" />
      </Separator>
      <Panel
        className="flex min-h-0 min-w-0 flex-col border-t border-[var(--color-border)] lg:border-t-0"
        style={{ overflow: 'hidden' }}
      >
        {detail}
      </Panel>
    </Group>
  )
}
