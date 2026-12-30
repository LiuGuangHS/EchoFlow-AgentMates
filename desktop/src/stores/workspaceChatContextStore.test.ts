import { beforeEach, describe, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import { reviewLocation } from '@/lib/workspace/reviewNote'
import { useWorkspaceReviewStore } from './workspaceReviewStore'
import { useWorkspaceStore } from './workspaceStore'
import {
  formatWorkspaceReferenceLocation,
  formatWorkspaceReferencePrompt,
  useWorkspaceChatContextStore,
} from './workspaceChatContextStore'

const initialState = useWorkspaceChatContextStore.getInitialState()

describe('workspaceChatContextStore', () => {
  beforeEach(() => {
    useWorkspaceChatContextStore.setState(initialState, true)
  })

  it('deduplicates file references per session', () => {
    const store = useWorkspaceChatContextStore.getState()

    store.addReference('session-1', {
      kind: 'file',
      path: 'src/App.tsx',
      absolutePath: '/repo/src/App.tsx',
      name: 'App.tsx',
    })
    store.addReference('session-1', {
      kind: 'file',
      path: 'src/App.tsx',
      absolutePath: '/repo/src/App.tsx',
      name: 'App.tsx',
    })

    expect(useWorkspaceChatContextStore.getState().referencesBySession['session-1']).toHaveLength(1)
  })

  describe('independent composer cards', () => {
    const comment = {
      kind: 'code-comment' as const,
      path: 'src/a.ts',
      name: 'a.ts',
      lineStart: 11,
      lineEnd: 11,
      diffSide: 'new' as const,
      hunkId: 'commit:abc:hunk-0',
      note: 'Review',
      quote: 'return result',
    }
    const references = (session = 'main') =>
      useWorkspaceChatContextStore.getState().referencesBySession[session] ?? []
    const prefix = 'x'.repeat(48)
    const review = { ...comment, source: { kind: 'commit', commit: 'abc' } as const, snapshot: 's1' }
    const notes = (session = 'main') => useWorkspaceChatContextStore.getState().reviewNotesBySession[session] ?? []

    it('keeps identical review comments on different displayed snapshots', () => {
      const store = useWorkspaceChatContextStore.getState()
      const anchor = { ...comment, source: { kind: 'commit', commit: 'abc' } as const }
      store.addReference('main', { ...anchor, snapshot: 'a' })
      store.addReference('main', { ...anchor, snapshot: 'b' })
      expect(references().map(card => card.snapshot)).toEqual(['a', 'b'])
    })

    it('retires review state on browser host changes without consuming ordinary references', () => {
      const store = useWorkspaceChatContextStore.getState()
      store.addReference('main', review)
      store.addReference('main', { kind: 'file', name: 'doc', path: 'doc' })
      store.addReference('side', { kind: 'chat-selection', name: 'text', quote: 'text', path: '' })
      endConnection()
      expect(notes()).toHaveLength(0)
      expect(references()).toMatchObject([{ kind: 'file', path: 'doc' }])
      expect(references('side')).toMatchObject([{ kind: 'chat-selection', quote: 'text' }])
    })

    it('consumes only submitted versions, including when a card is reattached with its old ID', () => {
      const store = useWorkspaceChatContextStore.getState()
      const file = { kind: 'file' as const, path: 'doc', name: 'doc' }
      store.addReference('main', review)
      store.addReference('main', file)
      const submitted = references()
      store.addReference('main', review)
      store.addReference('main', file)
      store.addReference('main', { ...review, snapshot: 's2' })
      const newer = references()
      store.submitReferences('main', submitted, { deliveryId: 'msg1' })
      expect(references()).toEqual(newer)
      expect(newer[0]).toMatchObject({ id: submitted[0]!.id, version: 2 })
      expect(notes()).toEqual(expect.arrayContaining([
        expect.objectContaining({ snapshot: 's1', version: 1, status: 'sending' }),
        expect.objectContaining({ snapshot: 's1', version: 2, status: 'draft' }),
        expect.objectContaining({ snapshot: 's2', version: 1, status: 'draft' }),
      ]))
      store.confirmReviewDelivery('main', 'msg1')
      store.completeReviewTurn('main')
      expect(notes().filter(note => note.status === 'draft')).toHaveLength(2)
      expect(store.getPendingReviewCount('main')).toBe(1)
    })

    it('isolates receipts and opens the exact review, with cancellable follow-ups and explicit acceptance', () => {
      const store = useWorkspaceChatContextStore.getState()
      store.addReference('main', review)
      store.addReference('side', review)
      store.submitReferences('main', references(), { deliveryId: 'msg1' })
      store.confirmReviewDelivery('main', 'another')
      store.confirmReviewDelivery('side', 'msg1')
      store.completeReviewTurn('main')
      expect(store.openPendingReview('main')).toBeNull()
      expect(notes('side')[0]?.status).toBe('draft')
      store.confirmReviewDelivery('main', 'msg1')
      expect(notes()[0]?.status).toBe('delivered')
      store.completeReviewTurn('main')
      store.completeReviewTurn('main')
      const pending = notes()[0]!
      const tabId = store.openPendingReview('main', pending.id)
      expect(useWorkspaceStore.getState().getTab('main', tabId!)).toMatchObject({
        kind: 'review', source: review.source, selectedPath: review.path,
      })
      expect(store.getPendingReviewCount('main')).toBe(1)
      store.followUpReviewNote('main', pending, '   ')
      expect(references()).toHaveLength(0)
      store.followUpReviewNote('main', pending, 'What changed?')
      store.resolveReviewNote('main', pending)
      expect(references()).toMatchObject([{ note: 'What changed?', id: pending.id, version: 2 }])
      expect(notes()[0]?.status).toBe('draft')
      store.removeReference('main', pending.id)
      expect(notes()).toEqual([pending])
      store.resolveReviewNote('main', pending)
      store.confirmReviewDelivery('main', 'msg1')
      store.completeReviewTurn('main')
      expect(notes()[0]?.status).toBe('resolved')
      expect(store.getPendingReviewCount('main')).toBe(0)
      store.clearSession('main')
      expect(notes()).toEqual([])
      expect(notes('side')).toHaveLength(1)
    })

    it.each(['remove', 'clear'])('keeps a rewound turn unlocatable after cancelling a follow-up via %s', cancel => {
      const store = useWorkspaceChatContextStore.getState()
      for (const userMessageIndex of [0, 1]) {
        store.addReference('main', {
          ...comment, source: { kind: 'turn', turnKey: 'turn', userMessageIndex },
          snapshot: `turn:turn:${userMessageIndex}`, hunkId: `turn:turn:${userMessageIndex}:file-0-hunk-0`,
        })
      }
      store.submitReferences('main', references(), { deliveryId: 'msg1' })
      store.confirmReviewDelivery('main', 'msg1')
      store.completeReviewTurn('main')
      const earlier = notes()[0]!
      const original = notes()[1]!
      expect(original.status).toBe('pending')
      store.followUpReviewNote('main', original, 'What changed?')
      useWorkspaceReviewStore.getState().clearTurnReviews('main', 1)
      expect(notes()[1]).toMatchObject({
        status: 'draft', location: null, version: 2,
        previous: { status: 'stale', location: null, version: 1 },
      })
      if (cancel === 'remove') store.removeReference('main', original.id)
      else store.clearReferences('main')

      expect(notes()[0]).toBe(earlier)
      expect(notes()[1]).toMatchObject({
        id: original.id, version: 1, status: 'stale', quote: 'return result', note: 'Review', lineStart: 11,
      })
      expect(reviewLocation(notes()[1]!)).toBeNull()
      expect(store.getPendingReviewCount('main')).toBe(2)
    })

    it.each(['removed', 'deleted', 'moved'])('rechecks a cancelled follow-up when the original line was %s', change => {
      const store = useWorkspaceChatContextStore.getState()
      store.addReference('main', review)
      store.submitReferences('main', references(), { deliveryId: 'msg1' })
      store.confirmReviewDelivery('main', 'msg1')
      store.completeReviewTurn('main')
      const original = notes()[0]!
      store.followUpReviewNote('main', original, 'What changed?')
      const { path, source } = review
      const moved = change === 'moved'
      const files = change === 'removed' ? [] : [{
        path, status: moved ? 'modified' as const : 'deleted' as const,
        additions: moved ? 1 : 0, deletions: moved ? 0 : 1,
        binary: false, staged: false, unstaged: true, conflicted: false,
      }]
      store.refreshReviewNotes('main', source, {
        ...useWorkspaceReviewStore.getState().getEntry('main', source),
        status: {
          state: 'ok', snapshot: 's2', source, files, untracked: [],
          totals: { files: files.length, additions: moved ? 1 : 0, deletions: change === 'deleted' ? 1 : 0 },
        },
        diffsByPath: moved ? {
          [path]: { state: 'ok', snapshot: 's2', source, path, diff: '@@ -16,0 +17 @@\n+return result' },
        } : {},
      })
      if (change === 'removed') store.removeReference('main', original.id)
      else store.clearReferences('main')
      expect(notes()).toMatchObject([{
        id: original.id, version: 1, note: 'Review', snapshot: 's1', lineStart: 11, checkedSnapshot: 's2',
        status: moved ? 'pending' : 'stale',
        location: moved ? { snapshot: 's2', lineStart: 17, lineEnd: 17 } : null,
      }])
      expect(store.getPendingReviewCount('main')).toBe(1)
    })

    it('does not repopulate a deleted session on late delivery or transfer another chat’s references', () => {
      const store = useWorkspaceChatContextStore.getState()
      store.addReference('old', review)
      const submitted = references('old')
      store.addReference('other', { kind: 'chat-selection', name: 'quote', quote: 'keep', path: '' })
      store.moveReferences('old', 'new')
      store.submitReferences('new', submitted, { unknown: true })
      store.completeReviewTurn('new')
      expect(notes('new')[0]?.status).toBe('unknown')
      expect(notes('old')).toHaveLength(0)
      store.clearSession('new')
      store.submitReferences('new', submitted, { deliveryId: 'late' })
      expect(notes('new')).toEqual([])
      expect(references('other')).toHaveLength(1)
    })

    it.each([
      ['notes with the same prefix', { note: prefix + 'A' }, { note: prefix + 'B' }],
      ['different quotes under the same note', { quote: 'first' }, { quote: 'second' }],
      ['colons at different field boundaries', { note: 'a:b', quote: 'c' }, { note: 'a', quote: 'b:c' }],
      ['different source messages', { messageId: 'turn:1' }, { messageId: 'turn:2' }],
      ['repeated incoming IDs', { id: 'old:id', quote: 'first' }, { id: 'old:id', quote: 'second' }],
    ] as const)('removes only the selected comment for %s', (_, first, second) => {
      const store = useWorkspaceChatContextStore.getState()
      store.addReference('main', { ...comment, ...first })
      store.addReference('main', { ...comment, ...second })

      const cards = references()
      expect(cards).toHaveLength(2)
      expect(cards[0]).toMatchObject(first)
      store.removeReference('main', cards[0]!.id)
      expect(references()).toEqual([cards[1]])
      expect(cards[1]!.id).not.toBe(cards[0]!.id)
      expect(formatWorkspaceReferencePrompt(references())).toContain(cards[1]!.quote)
    })

    it('keeps the existing card ID when the same content moves to the end', () => {
      const store = useWorkspaceChatContextStore.getState()
      store.addReference('main', { ...comment, id: 'legacy' })
      store.addReference('main', { ...comment, id: 'other', quote: 'another' })
      store.addReference('main', { ...comment, note: ' Review ', quote: 'return result\n' })

      expect(references().map((card) => card.id)).toEqual(['other', 'legacy'])
      expect(references()[1]!.quote).toBe('return result\n')
    })

    it('accepts an old ID in each session and keeps it attached to the original when it collides', () => {
      const store = useWorkspaceChatContextStore.getState()
      const old = { ...comment, id: 'code-comment:src/a.ts:new:11-11:Review' }
      store.addReference('main', old)
      store.addReference('side', old)
      store.addReference('main', { ...old, diffSide: 'old' })
      const second = references()[1]!
      expect(second.id).toBeTruthy()
      store.removeReference('main', second.id)
      expect(references()).toEqual([old])
      store.clearReferences('main')
      expect(references('side')).toEqual([old])
      store.removeReference('side', old.id)
      expect(references('side')).toEqual([])
    })

    it('removes one card from an already loaded snapshot with duplicate IDs', () => {
      const first = { ...comment, id: 'old' }
      const second = { ...first, quote: 'remaining' }
      useWorkspaceChatContextStore.setState({ referencesBySession: { main: [first, second] } })
      useWorkspaceChatContextStore.getState().removeReference('main', 'old')
      expect(references()).toEqual([second])
    })

    it('keeps cards removable even when randomUUID is unavailable', () => {
      vi.stubGlobal('crypto', {})
      try {
        const store = useWorkspaceChatContextStore.getState()
        store.addReference('main', comment)
        store.addReference('main', { ...comment, quote: 'second' })
        const cards = references()
        expect(cards[1]!.id).toBeTruthy()
        store.removeReference('main', cards[1]!.id)
        expect(references()).toEqual([cards[0]])
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('keeps distinct quotes on files restored from the composer and deduplicates plain paths', () => {
      const store = useWorkspaceChatContextStore.getState()
      const file = { kind: 'file' as const, path: 'a.pdf', name: 'a.pdf' }
      store.addReference('main', file)
      store.addReference('main', { ...file, absolutePath: '/repo/a.pdf' })
      store.addReference('main', { ...file, note: 'Page 1', quote: 'one' })
      store.addReference('main', { ...file, note: 'Page 1', quote: 'two' })
      expect(references().map((card) => card.quote)).toEqual([undefined, 'one', 'two'])
      expect(references()[0]!.absolutePath).toBe('/repo/a.pdf')
    })

    it('distinguishes restored indentation without changing how ordinary quotes deduplicate', () => {
      const store = useWorkspaceChatContextStore.getState()
      for (const quote of ['return result', '  return result  ']) {
        store.addReference('main', { ...comment, quote, preserveWhitespace: true })
        store.addReference('ordinary', { ...comment, quote })
      }
      expect(references().map(ref => ref.quote)).toEqual(['return result', '  return result  '])
      expect(references('ordinary')).toHaveLength(1)
      expect(notes()).toEqual([])
    })

    it('keeps a context-only selection separate from an identically located file upload', () => {
      const store = useWorkspaceChatContextStore.getState()
      const selection = { kind: 'code-selection' as const, name: 'a.ts', path: 'src/a.ts', lineStart: 3, quote: 'run()' }
      store.addReference('main', { ...selection, absolutePath: '/repo/src/a.ts' })
      store.addReference('main', { ...selection, contextOnly: true })
      expect(references()).toMatchObject([{ absolutePath: '/repo/src/a.ts' }, { contextOnly: true }])
    })

    it('keeps long code and chat selections independently removable across sources', () => {
      const store = useWorkspaceChatContextStore.getState()
      const selection = { kind: 'chat-selection' as const, name: 'Selection', path: '', messageId: 'm:1' }
      store.addReference('main', { ...selection, sourceRole: 'assistant', quote: prefix + 'A' })
      store.addReference('main', { ...selection, sourceRole: 'assistant', quote: prefix + 'B' })
      store.addReference('main', { ...selection, sourceRole: 'user', quote: prefix + 'B' })
      store.addReference('main', { ...selection, kind: 'code-selection', quote: prefix + 'B' })
      const cards = references()
      expect(cards).toHaveLength(4)
      expect(new Set(cards.map((card) => card.id)).size).toBe(4)
      store.removeReference('main', cards[1]!.id)
      expect(references()).toEqual([cards[0], cards[2], cards[3]])
    })
  })

  it('formats line comments into the request prompt', () => {
    const prompt = formatWorkspaceReferencePrompt([
      {
        id: 'ref-1',
        kind: 'code-comment',
        path: 'src/App.tsx',
        absolutePath: '/repo/src/App.tsx',
        name: 'App.tsx',
        lineStart: 12,
        lineEnd: 12,
        note: 'Use a clearer name',
        quote: 'const value = 1',
      },
    ])

    expect(prompt).toContain('Referenced workspace context:')
    expect(prompt).toContain('@"src/App.tsx:L12":')
    expect(prompt).toContain('Comment: Use a clearer name')
    expect(prompt).toContain('```tsx\nconst value = 1\n```')
    expect(prompt).not.toContain('Use the Read tool')
    expect(prompt).not.toContain('Path: /repo/src/App.tsx')
  })

  it('formats diff comments with their source side while preserving ordinary locations', () => {
    const diffReference = {
      id: 'diff-ref-1',
      kind: 'code-comment' as const,
      path: 'src/a.ts',
      name: 'a.ts',
      lineStart: 11,
      lineEnd: 12,
      diffSide: 'new' as const,
      hunkId: 'hunk-1',
      note: 'Use a shared helper',
      quote: 'const result = buildResult()\nreturn result',
    }
    const ordinaryReference = {
      ...diffReference,
      id: 'ordinary-ref-1',
      diffSide: undefined,
      hunkId: undefined,
    }

    expect(formatWorkspaceReferenceLocation(diffReference)).toBe('src/a.ts:new:L11-L12')
    expect(formatWorkspaceReferencePrompt([diffReference])).toContain('src/a.ts:new:L11-L12')
    expect(formatWorkspaceReferencePrompt([diffReference])).toContain('Comment: Use a shared helper')
    expect(formatWorkspaceReferenceLocation(ordinaryReference)).toBe('src/a.ts:L11-L12')
  })

  it('deduplicates diff comments only when side and hunk also match', () => {
    const store = useWorkspaceChatContextStore.getState()
    const baseReference = {
      kind: 'code-comment' as const,
      path: 'src/a.ts',
      name: 'a.ts',
      lineStart: 11,
      lineEnd: 12,
      note: 'Use a shared helper',
      quote: 'return result',
    }

    store.addReference('session-diff', { ...baseReference, diffSide: 'new', hunkId: 'hunk-1' })
    store.addReference('session-diff', { ...baseReference, diffSide: 'new', hunkId: 'hunk-1' })
    store.addReference('session-diff', { ...baseReference, diffSide: 'old', hunkId: 'hunk-1' })
    store.addReference('session-diff', { ...baseReference, diffSide: 'new', hunkId: 'hunk-2' })

    const references = useWorkspaceChatContextStore.getState().referencesBySession['session-diff'] ?? []
    expect(references).toHaveLength(3)
    expect(new Set(references.map((reference) => reference.id))).toHaveLength(3)
  })

  it('formats selected code without requiring a comment', () => {
    const prompt = formatWorkspaceReferencePrompt([
      {
        id: 'ref-1',
        kind: 'code-selection',
        path: 'src/App.tsx',
        absolutePath: '/repo/src/App.tsx',
        name: 'App.tsx',
        lineStart: 10,
        lineEnd: 12,
        quote: 'const value = 1\nreturn value',
      },
    ])

    expect(prompt).toContain('Referenced workspace context:')
    expect(prompt).toContain('@"src/App.tsx:L10-L12":')
    expect(prompt).toContain('```tsx\nconst value = 1\nreturn value\n```')
    expect(prompt).not.toContain('Comment:')
  })

  it.each(['code-comment', 'code-selection', 'chat-selection'] as const)(
    'preserves both edges of a restored %s quote and trims an ordinary one', kind => {
      const quote = '  let x = 1\n    next()  '
      const reference = {
        id: 'original', kind, name: 'app.ts', path: 'src/app.ts', lineStart: 2, lineEnd: 3, quote,
        sourceRole: 'assistant' as const,
      }
      const opening = kind === 'chat-selection' ? '```' : '```typescript'
      expect(formatWorkspaceReferencePrompt([reference])).toContain(opening + '\n' + quote.trim() + '\n```')
      expect(formatWorkspaceReferencePrompt([{ ...reference, preserveWhitespace: true }]))
        .toContain(opening + '\n' + quote + '\n```')
    },
  )

  it('keeps an embedded code fence inside a selected chat message', () => {
    const quote = 'Compare `a` with\n```ts\nconst b = 2\n```'
    const prompt = formatWorkspaceReferencePrompt([{
      id: 'chat-code',
      kind: 'chat-selection',
      path: 'chat://assistant/assistant-1',
      name: 'Assistant message',
      messageId: 'assistant-1',
      sourceRole: 'assistant',
      quote,
    }])
    expect(prompt).toContain('````\n' + quote + '\n````')
  })

  it('formats selected chat messages as chat context instead of file context', () => {
    const prompt = formatWorkspaceReferencePrompt([
      {
        id: 'chat-ref-1',
        kind: 'chat-selection',
        path: 'chat://assistant/assistant-1',
        name: 'Assistant message',
        messageId: 'assistant-1',
        sourceRole: 'assistant',
        quote: 'Use the workspace panel selection menu.',
      },
    ])

    expect(prompt).toContain('Referenced chat context:')
    expect(prompt).toContain('Assistant message:')
    expect(prompt).toContain('```\nUse the workspace panel selection menu.\n```')
    expect(prompt).not.toContain('@"chat://assistant/assistant-1"')
    expect(prompt).not.toContain('Referenced workspace context:')
  })

  it('does not add prompt text for plain file attachments', () => {
    const prompt = formatWorkspaceReferencePrompt([
      {
        id: 'ref-1',
        kind: 'file',
        path: 'src/App.tsx',
        absolutePath: '/repo/src/App.tsx',
        name: 'App.tsx',
      },
    ])

    expect(prompt).toBe('')
  })
})
