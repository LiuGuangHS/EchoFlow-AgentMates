import { create } from 'zustand'
import type { SelectionBatchItem, SelectionPayload } from '../lib/selectionComposer'

export const MAX_PREVIEW_SELECTIONS = 5

export type SelectionDeliveryIssue = 'refused' | 'uncertain'

export type PreviewSelectionDraft = {
  items: SelectionBatchItem[]
  nextNumber: number
  deliveryIssue?: SelectionDeliveryIssue
}

export type SelectionOperation = 'send' | 'undo' | 'clear'

type PreviewSelectionStore = {
  bySession: Record<string, PreviewSelectionDraft>
  pending: Record<string, SelectionOperation>
  add: (sessionId: string, payload: SelectionPayload, issue?: SelectionDeliveryIssue) => SelectionBatchItem | null
  undoLast: (sessionId: string) => SelectionBatchItem | null
  remove: (sessionId: string, items: SelectionBatchItem[]) => void
  clear: (sessionId: string) => SelectionBatchItem[]
}

const emptyDraft = (): PreviewSelectionDraft => ({ items: [], nextNumber: 1 })

export const usePreviewSelectionStore = create<PreviewSelectionStore>((set, get) => ({
  bySession: {},
  pending: {},
  add: (sessionId, payload, issue) => {
    const current = get().bySession[sessionId] ?? emptyDraft()
    if (current.items.length >= MAX_PREVIEW_SELECTIONS) return null

    const item: SelectionBatchItem = {
      id: payload.draftItemId || `selection-${current.nextNumber}`,
      number: current.nextNumber,
      payload: { ...payload, selectionNumber: current.nextNumber },
    }
    set((state) => ({
      bySession: {
        ...state.bySession,
        [sessionId]: {
          items: [...current.items, item],
          nextNumber: current.nextNumber + 1,
          deliveryIssue: issue ?? current.deliveryIssue,
        },
      },
    }))
    return item
  },
  undoLast: (sessionId) => {
    const current = get().bySession[sessionId]
    const item = current?.items.at(-1)
    if (!current || !item) return null
    get().remove(sessionId, [item])
    return item
  },
  remove: (sessionId, removed) => {
    const current = get().bySession[sessionId]
    if (!current) return
    // A replacement page can reuse item IDs. Retire only the original objects.
    const items = current.items.filter(item => !removed.includes(item))
    if (items.length === current.items.length) return
    if (!items.length) {
      get().clear(sessionId)
      return
    }
    // Undo pops the tail. Sending retires the whole attempted prefix, so a
    // later capture must not inherit a failed attempt it was never part of.
    const deliveryIssue = items[0] === current.items[0] ? current.deliveryIssue : undefined
    set(state => ({ bySession: { ...state.bySession, [sessionId]: { ...current, items, deliveryIssue } } }))
  },
  clear: (sessionId) => {
    const current = get().bySession[sessionId]
    if (!current) return []
    const bySession = { ...get().bySession }
    delete bySession[sessionId]
    set({ bySession })
    return current.items
  },
}))
