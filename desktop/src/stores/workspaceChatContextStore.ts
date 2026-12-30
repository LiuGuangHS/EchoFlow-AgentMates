import { create } from 'zustand'
import { subscribeConnection } from '@/api/connectionLifetime'
import { isDesktopRuntime } from '@/lib/desktopRuntime'
import { workspaceOpen } from '@/lib/workspace/openTarget'
import { reviewSourceKey, type WorkspaceReviewSource } from '@/lib/workspace/types'
import {
  deliveredReviewNote,
  isReviewReference,
  needsReview,
  refreshReviewLocation,
  reviewLocation,
  type ReviewReference,
  type WorkspaceReviewNote,
} from '@/lib/workspace/reviewNote'
import type { WorkspaceReviewEntry } from './workspaceReviewStore'

export type WorkspaceChatReferenceKind = 'file' | 'code-comment' | 'code-selection' | 'chat-selection'

export type WorkspaceChatReference = {
  id: string
  kind: WorkspaceChatReferenceKind
  path: string
  absolutePath?: string
  /** The displayed location has no file binding and belongs only in the prompt. */
  contextOnly?: boolean
  name: string
  isDirectory?: boolean
  lineStart?: number
  lineEnd?: number
  diffSide?: 'old' | 'new'
  hunkId?: string
  source?: WorkspaceReviewSource
  snapshot?: string
  oldPath?: string
  version?: number
  note?: string
  quote?: string
  /** Recovered quotes already contain the exact text from the original turn. */
  preserveWhitespace?: boolean
  sourceRole?: 'user' | 'assistant'
  messageId?: string
}

type WorkspaceChatContextStore = {
  referencesBySession: Record<string, WorkspaceChatReference[] | undefined>
  reviewNotesBySession: Record<string, WorkspaceReviewNote[] | undefined>
  reviewFocus: { sessionId: string; id: string; version: number } | null
  getPendingReviewCount: (sessionId: string) => number
  openPendingReview: (sessionId: string, noteId?: string) => string | null
  moveReferences: (sessionId: string, targetSessionId: string) => void
  submitReferences: (
    sessionId: string,
    submitted: readonly WorkspaceChatReference[],
    receipt: { queueId?: string; deliveryId?: string; unknown?: boolean },
  ) => void
  updateReviewNotes: (sessionId: string, update: (note: WorkspaceReviewNote) => WorkspaceReviewNote | undefined) => void
  confirmReviewDelivery: (
    sessionId: string, deliveryId: string,
    receipt?: { messageUuid: string; startingBatch?: ReadonlySet<string> },
  ) => void
  completeReviewTurn: (sessionId: string) => void
  failReviewTurn: (sessionId: string, unconsumed?: readonly { id: string }[]) => void
  refreshReviewNotes: (sessionId: string, source: WorkspaceReviewSource, entry: WorkspaceReviewEntry) => void
  resolveReviewNote: (sessionId: string, note: WorkspaceReviewNote) => void
  followUpReviewNote: (sessionId: string, note: WorkspaceReviewNote, question: string) => void
  addReference: (
    sessionId: string,
    reference: Omit<WorkspaceChatReference, 'id'> & { id?: string },
  ) => void
  removeReference: (sessionId: string, referenceId: string) => void
  clearReferences: (sessionId: string) => void
  clearSession: (sessionId: string) => void
}

let nextReference = 0

function makeReferenceId(preferred: string | undefined, used: Set<string>) {
  if (preferred && !used.has(preferred)) return preferred
  // HTTP previews may lack randomUUID. IDs only have to be unique within this tray.
  const base = globalThis.crypto?.randomUUID?.() ?? `workspace-reference-${++nextReference}`
  let id: string = base
  for (let suffix = 1; used.has(id); suffix++) id = `${base}-${suffix}`
  return id
}

function getReferenceDedupKey(reference: Omit<WorkspaceChatReference, 'id'>) {
  // Plain files match by path. A restored file can also carry a document annotation.
  return JSON.stringify([
    reference.kind,
    reference.path,
    !!reference.contextOnly,
    reference.oldPath ?? '',
    reference.source ? reviewSourceKey(reference.source) : '',
    reference.snapshot ?? '',
    reference.messageId ?? '',
    reference.sourceRole ?? '',
    reference.lineStart ?? '',
    reference.lineEnd ?? '',
    reference.diffSide ?? '',
    reference.hunkId ?? '',
    reference.note?.trim() ?? '',
    reference.snapshot || reference.preserveWhitespace ? reference.quote : reference.quote?.trim() ?? '',
  ])
}

export function formatWorkspaceReferenceLocation(reference: WorkspaceChatReference) {
  if (reference.kind === 'chat-selection') {
    return reference.sourceRole === 'assistant' ? 'Assistant message' : 'User message'
  }
  if (!reference.lineStart) return reference.path
  const lineEnd = reference.lineEnd && reference.lineEnd !== reference.lineStart
    ? `-L${reference.lineEnd}`
    : ''
  const side = reference.diffSide ? `:${reference.diffSide}` : ''
  return `${reference.path}${side}:L${reference.lineStart}${lineEnd}`
}

function getFenceForQuote(quote: string) {
  const runs: string[] = quote.match(/`+/g) ?? []
  const longestRun = runs.reduce((max, run) => Math.max(max, run.length), 0)
  return '`'.repeat(Math.max(3, longestRun + 1))
}

function getLanguageHint(reference: WorkspaceChatReference) {
  if (reference.kind === 'chat-selection') return ''
  const extension = reference.name.split('.').pop()?.toLowerCase()
  if (!extension || extension === reference.name.toLowerCase()) return ''
  const aliases: Record<string, string> = {
    js: 'javascript',
    jsx: 'jsx',
    ts: 'typescript',
    tsx: 'tsx',
    md: 'markdown',
    py: 'python',
    rb: 'ruby',
    rs: 'rust',
    sh: 'bash',
    yml: 'yaml',
  }
  return aliases[extension] ?? extension
}

export function formatWorkspaceReferencePrompt(references: WorkspaceChatReference[]) {
  const workspaceReferencesWithContext = references.filter((reference) =>
    reference.kind === 'code-comment' ||
    reference.kind === 'code-selection' ||
    !!reference.lineStart ||
    !!reference.note?.trim() ||
    !!reference.quote?.trim(),
  ).filter((reference) => reference.kind !== 'chat-selection')
  const chatReferencesWithContext = references.filter((reference) =>
    reference.kind === 'chat-selection' && !!reference.quote?.trim(),
  )
  if (workspaceReferencesWithContext.length === 0 && chatReferencesWithContext.length === 0) return ''

  const workspaceLines = workspaceReferencesWithContext.length > 0
    ? [
        'Referenced workspace context:',
        ...workspaceReferencesWithContext.map((reference) => {
          const location = formatWorkspaceReferenceLocation(reference)
          const parts = [`@"${location}":`]
          if (reference.note?.trim()) parts.push(`Comment: ${reference.note.trim()}`)
          if (reference.quote?.trim()) {
            const fence = getFenceForQuote(reference.quote)
            const languageHint = getLanguageHint(reference)
            parts.push(`${fence}${languageHint}`)
            parts.push(reference.preserveWhitespace || isReviewReference(reference) ? reference.quote : reference.quote.trim())
            parts.push(fence)
          }
          return parts.join('\n')
        }),
      ]
    : []
  const chatLines = chatReferencesWithContext.length > 0
    ? [
        'Referenced chat context:',
        ...chatReferencesWithContext.map((reference) => {
          const location = formatWorkspaceReferenceLocation(reference)
          const fence = getFenceForQuote(reference.quote ?? '')
          return [
            `${location}:`,
            fence,
            reference.preserveWhitespace ? reference.quote : reference.quote?.trim() ?? '',
            fence,
          ].join('\n')
        }),
      ]
    : []

  return [...workspaceLines, ...chatLines].join('\n')
}

function withoutDrafts(notes: WorkspaceReviewNote[], id?: string) {
  return notes.flatMap(note => {
    if (note.status !== 'draft' || (id && note.id !== id)) return [note]
    return note.previous ? [note.previous] : []
  })
}

export const useWorkspaceChatContextStore = create<WorkspaceChatContextStore>((set, get) => ({
  referencesBySession: {},
  reviewNotesBySession: {},
  reviewFocus: null,

  getPendingReviewCount: sessionId => get().reviewNotesBySession[sessionId]?.filter(needsReview).length ?? 0,

  openPendingReview: (sessionId, noteId) => {
    const target = get().reviewNotesBySession[sessionId]?.find(note => needsReview(note) && (!noteId || note.id === noteId))
    if (!target) return null
    const tab = workspaceOpen.review(sessionId, { source: target.source, path: target.path })
    if (tab) set({ reviewFocus: { sessionId, id: target.id, version: target.version } })
    return tab
  },

  moveReferences: (sessionId, targetSessionId) => set(state => {
    const refs = state.referencesBySession[sessionId]
    const notes = state.reviewNotesBySession[sessionId]
    if (sessionId === targetSessionId || (!refs?.length && !notes?.length)) return state
    // A launch replacement owns the same immutable cards. Keeping the objects
    // also distinguishes a reattached card from the version being submitted.
    const { [sessionId]: _oldRefs, ...referencesBySession } = state.referencesBySession
    const { [sessionId]: _oldNotes, ...reviewNotesBySession } = state.reviewNotesBySession
    referencesBySession[targetSessionId] = [...(refs ?? []), ...(referencesBySession[targetSessionId] ?? [])]
    reviewNotesBySession[targetSessionId] = [...(notes ?? []), ...(reviewNotesBySession[targetSessionId] ?? [])]
    return { referencesBySession, reviewNotesBySession }
  }),

  submitReferences: (sessionId, submitted, receipt) => set(state => {
    if (!submitted.length) return state
    const existing = state.referencesBySession[sessionId]
    if (!existing) return state
    const captured = new Set(submitted)
    const notes = [...(state.reviewNotesBySession[sessionId] ?? [])]
    for (const ref of submitted) {
      if (!isReviewReference(ref)) continue
      const index = notes.findIndex(note => note.id === ref.id && note.version === ref.version)
      const current = notes[index]
      if (current && current.status !== 'draft') continue
      const sent: WorkspaceReviewNote = {
        ...(current ?? ref),
        updatedAt: Date.now(),
        queueId: receipt.queueId,
        deliveryId: receipt.deliveryId,
        status: receipt.queueId ? 'queued' : receipt.unknown || !receipt.deliveryId ? 'unknown' : 'sending',
      }
      if (index === -1) notes.push(sent)
      else notes[index] = sent
    }
    return {
      referencesBySession: { ...state.referencesBySession, [sessionId]: existing.filter(ref => !captured.has(ref)) },
      reviewNotesBySession: notes.length ? { ...state.reviewNotesBySession, [sessionId]: notes } : state.reviewNotesBySession,
    }
  }),

  updateReviewNotes: (sessionId, update) => set(state => {
    const notes = state.reviewNotesBySession[sessionId]
    if (!notes?.length) return state
    const next = notes.flatMap<WorkspaceReviewNote>(note => {
      const updated = update(note)
      // Cancelling a draft or a queued follow-up restores the previous note.
      // Both versions lose their location when their frozen turn is rewound.
      if (updated?.previous?.status === 'pending' && updated.source.kind === 'turn' && updated.location === null) {
        return { ...updated, previous: { ...updated.previous, status: 'stale', location: null } }
      }
      return updated ?? []
    })
    if (next.length === notes.length && next.every((note, index) => note === notes[index])) return state
    return { reviewNotesBySession: { ...state.reviewNotesBySession, [sessionId]: next } }
  }),

  confirmReviewDelivery: (sessionId, deliveryId, receipt) => get().updateReviewNotes(sessionId, note =>
    note.deliveryId === deliveryId && (note.status === 'sending' || note.status === 'unknown')
      ? deliveredReviewNote({ ...note, ...receipt })
      : note),

  completeReviewTurn: sessionId => get().updateReviewNotes(sessionId, note =>
    note.status === 'delivered' && !note.turnOutcome
      ? { ...note, status: note.location === null ? 'stale' : 'pending', updatedAt: Date.now(), previous: undefined }
      : note),

  failReviewTurn: (sessionId, unconsumed) => get().updateReviewNotes(sessionId, note => {
    if (note.turnOutcome || !['delivered', 'sending', 'unknown'].includes(note.status)) return note
    if (unconsumed?.some(input => input.id === note.deliveryId)) return note
    return {
      ...note, status: note.status === 'delivered' ? 'failed' : 'unknown',
      startingBatch: undefined, turnOutcome: 'failed', updatedAt: Date.now(),
    }
  }),

  refreshReviewNotes: (sessionId, source, entry) => get().updateReviewNotes(sessionId, note =>
    reviewSourceKey(note.source) === reviewSourceKey(source) ? refreshReviewLocation(note, entry) : note),

  resolveReviewNote: (sessionId, target) => get().updateReviewNotes(sessionId, note =>
    note === target && needsReview(note) ? { ...note, status: 'resolved', updatedAt: Date.now() } : note),

  followUpReviewNote: (sessionId, target, question) => set(state => {
    const notes = state.reviewNotesBySession[sessionId]
    if (!question.trim() || !notes?.includes(target) || !needsReview(target)) return state
    const { snapshot, hunkId, lineStart, lineEnd } = reviewLocation(target) ?? target
    const existing = state.referencesBySession[sessionId] ?? []
    const reserved = new Set(notes.filter(note => note !== target).map(note => note.id))
    for (const ref of existing) reserved.add(ref.id)
    const ref: ReviewReference = {
      kind: 'code-comment', id: makeReferenceId(target.id, reserved), version: target.version + 1,
      source: target.source, path: target.path, name: target.name, oldPath: target.oldPath,
      snapshot, hunkId, lineStart, lineEnd, diffSide: target.diffSide,
      messageId: target.messageId, quote: target.quote, note: question.trim(),
    }
    const draft: WorkspaceReviewNote = {
      ...ref, status: 'draft', previous: target, updatedAt: Date.now(),
      ...(target.location === null && { location: null }),
    }
    return {
      referencesBySession: { ...state.referencesBySession, [sessionId]: [...existing, ref] },
      reviewNotesBySession: { ...state.reviewNotesBySession, [sessionId]: notes.map(note => note === target ? draft : note) },
    }
  }),

  addReference: (sessionId, input) =>
    set((state) => {
      const existing = state.referencesBySession[sessionId] ?? []
      const notes = state.reviewNotesBySession[sessionId] ?? []
      const nextKey = getReferenceDedupKey(input)
      const next: WorkspaceChatReference[] = []
      const used = new Set(notes.filter(note => note.status !== 'draft').map(note => note.id))
      let preferredId = input.id
      let previous: WorkspaceChatReference | undefined
      for (const item of existing) {
        if (getReferenceDedupKey(item) === nextKey) {
          // Reattaching moves the same card to the end of the tray.
          preferredId = item.id
          previous = item
          continue
        }
        next.push(item)
        used.add(item.id)
      }
      const ref = { ...input, id: makeReferenceId(preferredId, used) }
      if (input.kind === 'code-comment' && input.source && input.snapshot) {
        ref.version = previous?.version ? previous.version + 1 : input.version ?? 1
      }
      next.push(ref)
      const draft = notes.find(note => note.id === previous?.id && note.status === 'draft')
      const updated: WorkspaceReviewNote | null = isReviewReference(ref)
        ? { ...ref, status: 'draft', updatedAt: Date.now(), previous: draft?.previous }
        : null

      return {
        ...(updated && { reviewNotesBySession: {
          ...state.reviewNotesBySession,
          [sessionId]: [...notes.filter(note => note !== draft), updated],
        } }),
        referencesBySession: {
          ...state.referencesBySession,
          [sessionId]: next,
        },
      }
    }),

  removeReference: (sessionId, referenceId) =>
    set((state) => {
      const existing = state.referencesBySession[sessionId] ?? []
      // An older in-memory draft may already contain repeated IDs.
      const index = existing.findIndex((reference) => reference.id === referenceId)
      if (index === -1) return state
      return {
        ...(isReviewReference(existing[index]!) && { reviewNotesBySession: {
          ...state.reviewNotesBySession,
          [sessionId]: withoutDrafts(state.reviewNotesBySession[sessionId] ?? [], referenceId),
        } }),
        referencesBySession: {
          ...state.referencesBySession,
          [sessionId]: existing.filter((_, position) => position !== index),
        },
      }
    }),

  clearReferences: (sessionId) =>
    set((state) => ({
      reviewNotesBySession: {
        ...state.reviewNotesBySession,
        [sessionId]: withoutDrafts(state.reviewNotesBySession[sessionId] ?? []),
      },
      referencesBySession: {
        ...state.referencesBySession,
        [sessionId]: [],
      },
    })),

  clearSession: (sessionId) =>
    set((state) => {
      if (!(sessionId in state.referencesBySession) && !(sessionId in state.reviewNotesBySession)) return state
      const { [sessionId]: _removed, ...rest } = state.referencesBySession
      const { [sessionId]: _notes, ...reviewNotesBySession } = state.reviewNotesBySession
      return { referencesBySession: rest, reviewNotesBySession, reviewFocus: state.reviewFocus?.sessionId === sessionId ? null : state.reviewFocus }
    }),
}))

subscribeConnection(() => {
  if (isDesktopRuntime()) return
  useWorkspaceChatContextStore.setState(state => {
    const referencesBySession = { ...state.referencesBySession }
    for (const id of Object.keys(state.reviewNotesBySession)) {
      const other = referencesBySession[id]?.filter(ref => !isReviewReference(ref))
      if (other?.length) referencesBySession[id] = other
      else delete referencesBySession[id]
    }
    return { referencesBySession, reviewNotesBySession: {}, reviewFocus: null }
  })
})
