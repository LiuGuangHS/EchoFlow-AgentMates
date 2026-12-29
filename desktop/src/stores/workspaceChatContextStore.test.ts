import { beforeEach, describe, expect, it, vi } from 'vitest'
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
