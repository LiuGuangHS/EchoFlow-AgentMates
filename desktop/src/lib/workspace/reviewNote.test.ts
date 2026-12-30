import { describe, expect, it } from 'vitest'
import { parseWorkspaceDiff } from '@/components/workspace/workspaceDiffModel'
import { relocateReviewNote, type ReviewReference } from './reviewNote'

const comment: ReviewReference = {
  kind: 'code-comment', id: 'note', version: 1, source: { kind: 'unstaged' },
  path: 'a.ts', name: 'a.ts', snapshot: 'v1', hunkId: 'unstaged:file-0-hunk-0',
  lineStart: 1, lineEnd: 2, diffSide: 'new', quote: '  let x\n  return x', note: 'Check scope',
}

function locate(diff: string, override?: Partial<ReviewReference>) {
  const rows = parseWorkspaceDiff(diff).flatMap(file => file.rows)
  return relocateReviewNote({ ...comment, ...override }, rows, 'v2')
}

describe('review comment relocation', () => {
  it('requires a unique exact range in one hunk, retaining the submitted coordinates', () => {
    const diff = '@@ -1 +2 @@\n-first\n+changed\n@@ -5 +11,2 @@\n+  let x\n-unused\n+  return x'
    expect(locate(diff)).toEqual({
      snapshot: 'v2', hunkId: 'unstaged:file-0-hunk-1', lineStart: 11, lineEnd: 12,
    })
    expect(comment.lineStart).toBe(1)
  })

  it('uses old coordinates on context lines selected in split mode', () => {
    const diff = '@@ -9,2 +14,2 @@\n   let x\n-  return x\n+  return y'
    expect(locate(diff, { diffSide: 'old' })).toMatchObject({ lineStart: 9, lineEnd: 10 })
    expect(locate(diff)).toBeNull()
  })

  it.each([
    ['duplicate', '@@ -1 +1,4 @@\n+  let x\n+  return x\n+  let x\n+  return x'],
    ['different indentation', '@@ -1 +1,2 @@\n+let x\n+  return x'],
    ['different side', '@@ -1,2 +1 @@\n-  let x\n-  return x'],
    ['across hunks', '@@ -1 +1 @@\n+  let x\n@@ -2 +2 @@\n+  return x'],
  ])('does not guess a location for %s', (_, diff) => {
    expect(locate(diff)).toBeNull()
  })

  it('does not re-anchor blank lines or a truncated quote', () => {
    const diff = '@@ -1 +1 @@\n+   '
    expect(locate(diff, { quote: '   ', lineEnd: 1 })).toBeNull()
    expect(locate('@@ -1 +1 @@\n+  let x', { quote: '  let x' })).toBeNull()
  })
})
