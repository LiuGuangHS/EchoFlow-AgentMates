import { act, render } from '@testing-library/react'
import { useRef } from 'react'
import { expect, it, vi } from 'vitest'
import { getConversationFindController } from '@/components/search/conversationFindBridge'
import { FIND_ACTIVE_HIGHLIGHT } from '@/components/search/findHighlights'
import { useTranscriptFind } from './useTranscriptFind'

function Transcript({ rows }: { rows: string[] }) {
  const anchorRef = useRef<HTMLDivElement>(null)
  useTranscriptFind({ rows, anchorRef, rowKey: row => row, rowText: row => row, revealThrough: () => {} })
  return (
    <div ref={anchorRef} data-agent-teams-workbench="">
      <div data-find-transcript="">
        {rows.map(row => <div key={row} data-find-row={row}>{row}</div>)}
      </div>
    </div>
  )
}

it('repaints a retained transcript hit without moving the reader until explicit navigation', () => {
  const highlights = new Map<string, Set<Range>>()
  vi.stubGlobal('CSS', { highlights })
  vi.stubGlobal('Highlight', Set)
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  const scroll = vi.fn()
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll })
  const view = render(<Transcript rows={['first hit']} />)
  try {
    const controller = getConversationFindController()!
    const session = Symbol()
    const search = () => controller.searchWithPosition!('hit', 0, session)
    act(() => { expect(search()).toEqual({ count: 1, index: 0 }) })
    expect(scroll).toHaveBeenCalledTimes(1)
    view.rerender(<Transcript rows={['new hit', 'first hit']} />)
    act(() => { expect(search()).toEqual({ count: 2, index: 1 }) })
    const activeRow = () => highlights.get(FIND_ACTIVE_HIGHLIGHT)?.values().next().value?.startContainer.parentElement?.textContent
    expect(activeRow()).toBe('first hit')
    expect(scroll).toHaveBeenCalledTimes(1)
    act(() => controller.navigate(0))
    expect(activeRow()).toBe('new hit')
    expect(scroll).toHaveBeenCalledTimes(2)
  } finally {
    view.unmount()
    vi.unstubAllGlobals()
    if (original) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', original)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  }
})
