import { describe, expect, it } from 'vitest'
import { splitReviewHunks } from './reviewHunks'

describe('review hunk extraction', () => {
  it('preserves exact EOL and no-final-newline markers while isolating each hunk', () => {
    const header = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n'
    const first = '@@ -1 +1 @@\n-old\r\n+new\r\n'
    const second = '@@ -10 +10 @@\n-last\n+final\n\\ No newline at end of file\n'
    expect(splitReviewHunks(header + first + second)).toEqual([{ patch: header + first }, { patch: header + second }])
  })
  it.each([
    ['CR', '\r'],
    ['U+2028', '\u2028'],
    ['U+2029', '\u2029'],
  ])('keeps a header inside one line of source after %s', (_name, separator) => {
    const header = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n'
    const first = `@@ -1 +1 @@\n-before\n+例${separator}@@ -40 +41 @@ sample\n`
    const last = '@@ -8,0 +9 @@\n+last\n\\ No newline at end of file'
    expect(splitReviewHunks(header + first + last)).toEqual([{ patch: header + first }, { patch: header + last }])
  })
  it('treats a rename marker after an embedded CR as source content', () => {
    const patch = 'diff --git a/a b/a\n@@ -1 +1 @@\n-old\rrename from b\n+new'
    expect(splitReviewHunks(patch)).toEqual([{ patch }])
  })
  it('leaves rename, mode-only and empty-file changes to whole-file actions', () => {
    expect(splitReviewHunks('diff --git a/a b/b\nrename from a\nrename to b\n@@ -1 +1 @@\n-a\n+b\n')).toEqual([])
    expect(splitReviewHunks('diff --git a/a b/a\nnew file mode 100644\n')).toEqual([])
  })
})
