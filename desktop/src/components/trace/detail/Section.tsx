import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'

import { Badge } from '@/components/ui/Badge'

// Both request readers scroll as one column. Only the trajectory tab
// already provides padding around the sections.
const DetailLayout = createContext({ continuous: false, inset: true })

export function useContinuousDetail() {
  return useContext(DetailLayout).continuous
}

export function useDetailInset() {
  return useContext(DetailLayout).inset
}

const sectionOpenState = new Map<string, boolean>()
const TraceSectionScopeContext = createContext('default')

export function resetTraceSectionState(): void {
  sectionOpenState.clear()
}

export function TraceSectionStateProvider({
  scopeId,
  continuous = false,
  inset = !continuous,
  children,
}: {
  scopeId: string
  continuous?: boolean
  inset?: boolean
  children: ReactNode
}) {
  const layout = useMemo(() => ({ continuous, inset }), [continuous, inset])
  return (
    <TraceSectionScopeContext.Provider value={scopeId}>
      <DetailLayout.Provider value={layout}>{children}</DetailLayout.Provider>
    </TraceSectionScopeContext.Provider>
  )
}

export function Section({
  scopeId,
  sectionKey,
  title,
  badge,
  actions,
  defaultOpen = false,
  reveal = false,
  children,
}: {
  scopeId?: string
  sectionKey: string
  title: string
  badge?: string | number
  actions?: ReactNode
  defaultOpen?: boolean
  /** The active find result temporarily opens a section without persisting a new choice. */
  reveal?: boolean
  children: ReactNode
}) {
  const inset = useDetailInset()
  const contextScopeId = useContext(TraceSectionScopeContext)
  const resolvedScopeId = scopeId ?? contextScopeId
  const stateKey = useMemo(() => `${resolvedScopeId}:${sectionKey}`, [resolvedScopeId, sectionKey])
  const [open, setOpen] = useState(() => sectionOpenState.get(stateKey) ?? defaultOpen)
  const expanded = open || reveal

  useEffect(() => {
    setOpen(sectionOpenState.get(stateKey) ?? defaultOpen)
  }, [stateKey, defaultOpen])

  const toggle = () => {
    setOpen((previous) => {
      sectionOpenState.set(stateKey, !previous)
      return !previous
    })
  }

  return (
    <section className="border-t border-[var(--color-border)] first:border-t-0">
      <div className={`flex min-h-[40px] items-center gap-2 pb-1 pt-2 ${inset ? 'px-6' : ''}`}>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={expanded}
          className="flex min-h-7 min-w-0 flex-1 items-center gap-2 rounded-[var(--radius-sm)] text-left focus-visible:outline-2 focus-visible:outline-[var(--color-border-focus)]"
        >
          <ChevronRight
            size={14}
            strokeWidth={1.75}
            className={`shrink-0 text-[var(--color-text-tertiary)] transition-transform ${expanded ? 'rotate-90' : ''}`}
          />
          <span className="truncate text-[13px] font-semibold text-[var(--color-text-primary)]">
            {title}
          </span>
          {badge !== undefined ? (
            <Badge tone="neutral" size="xs" pill={false} mono>
              {badge}
            </Badge>
          ) : null}
        </button>
        {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
      </div>
      {expanded ? <div className={inset ? 'px-6 pb-4' : 'pb-4'}>{children}</div> : null}
    </section>
  )
}
