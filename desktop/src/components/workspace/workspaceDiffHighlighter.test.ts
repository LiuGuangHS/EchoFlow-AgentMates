import { describe, expect, it, vi } from 'vitest'
import { createHighlighterCore } from 'shiki/core'
import { layoutWorkspaceDiff } from './workspaceDiffLayout'
import { parseWorkspaceDiff } from './workspaceDiffModel'
import {
  buildWorkspaceDiffWordRanges,
  highlightWorkspaceCode,
  highlightWorkspaceDiff,
} from './workspaceDiffHighlighter'

function findRowId(diff: string, text: string) {
  const files = parseWorkspaceDiff(diff)
  const row = files.flatMap((file) => file.rows).find((candidate) => candidate.text === text)
  expect(row).toBeDefined()
  return { files, rowId: row!.id }
}

describe('workspaceDiffHighlighter', () => {
  // Run before the first successful load. Oniguruma keeps the WASM promise
  // for this test file's lifetime, even across vi.resetModules().
  it('recovers a failed WASM instantiation once for concurrent code and diff previews', async () => {
    const instantiate = vi.spyOn(WebAssembly, 'instantiate').mockRejectedValueOnce(new Error('transient startup failure'))
    try {
      const value = 'const count = 42'
      const files = parseWorkspaceDiff([
        '--- a/count.ts', '+++ b/count.ts', '@@ -1 +1 @@', '-const count = 41', '+' + value,
      ].join('\n'))
      const [code, diff] = await Promise.all([
        highlightWorkspaceCode({ value, language: 'ts' }),
        highlightWorkspaceDiff({ files, path: 'count.ts' }),
      ])
      expect(instantiate).toHaveBeenCalledTimes(2)
      expect(code.engine).toBe('shiki')
      expect(code.tokensByLine.flat().map(token => token.content).join('')).toBe(value)
      expect(diff.engine).toBe('shiki')
      expect(Object.keys(diff.wordRangesByRowId)).toHaveLength(2)
      const next = await highlightWorkspaceCode({ value: 'let ready = true', language: 'js' })
      expect(next.engine).toBe('shiki')
      expect(instantiate).toHaveBeenCalledTimes(2)
    } finally {
      instantiate.mockRestore()
    }
  })

  it.each(['engine', 'language'])('recovers from a shared %s failure on the next preview', async (failure) => {
    vi.resetModules()
    let core: Awaited<ReturnType<typeof createHighlighterCore>> | undefined
    const create = vi.fn<typeof createHighlighterCore>(async (options) => {
      core = await createHighlighterCore(options)
      if (failure === 'language') vi.spyOn(core, 'loadLanguage').mockRejectedValueOnce(new Error('grammar unavailable'))
      return core
    })
    if (failure === 'engine') create.mockRejectedValueOnce(new Error('engine unavailable'))
    vi.doMock('shiki/core', () => ({ createHighlighterCore: create }))
    try {
      const highlighter = await import('./workspaceDiffHighlighter')
      const value = 'const next = true'
      const files = parseWorkspaceDiff([
        'diff --git a/a.ts b/a.ts',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -1 +1 @@',
        '-const prev = true',
        `+${value}`,
      ].join('\n'))
      const preview = () => Promise.all([
        highlighter.highlightWorkspaceCode({ value, language: 'ts' }),
        highlighter.highlightWorkspaceDiff({ files, path: 'a.ts' }),
      ])

      const [code, diff] = await preview()
      expect(code.engine).toBe('plain')
      expect(diff.engine).toBe('plain')
      expect(Object.keys(diff.wordRangesByRowId)).toHaveLength(2)
      expect(create).toHaveBeenCalledOnce()

      const [nextCode, nextDiff] = await preview()
      expect(nextCode.engine).toBe('shiki')
      expect(nextCode.tokensByLine.flat().map(token => token.content).join('')).toBe(value)
      expect(nextDiff.engine).toBe('shiki')
      expect(Object.keys(nextDiff.tokensByRowId)).toHaveLength(2)
      expect(create).toHaveBeenCalledTimes(failure === 'engine' ? 2 : 1)
    } finally {
      vi.restoreAllMocks()
      core?.dispose()
      vi.doUnmock('shiki/core')
      vi.resetModules()
    }
  })

  it('loads the Java grammar for regular workspace file previews', async () => {
    const result = await highlightWorkspaceCode({
      language: 'java',
      value: [
        'package com.example.campus;',
        'public final class MentalHealthTrendController {',
        '  private String campusId;',
        '  public int countVisibleOrganizations() { return 1; }',
        '}',
      ].join('\n'),
    })
    const tokens = result.tokensByLine.flat()

    expect(result.engine).toBe('shiki')
    expect(tokens.some((token) => token.content === 'package' && token.color === 'var(--color-code-keyword)')).toBe(true)
    expect(tokens.some((token) => token.content === 'MentalHealthTrendController' && token.color === 'var(--color-code-type)')).toBe(true)
    expect(tokens.some((token) => token.content === 'countVisibleOrganizations' && token.color === 'var(--color-code-function)')).toBe(true)
  })

  it.each([999, 1_000, 1_001])('respects diff comment boundaries at %i characters on both sides', async (length) => {
    const open = 'const a = 1;'.padEnd(length - 2) + '/*'
    const close = 'x'.repeat(length - 2) + '*/'
    const files = parseWorkspaceDiff([
      '--- a/sample.ts',
      '+++ b/sample.ts',
      '@@ -1,4 +1,4 @@',
      '-const head = 0',
      `-${open}`,
      '-const next = 41',
      '-*/',
      '+/*',
      `+${close}`,
      '+const next = 42',
      '+const end = 3',
      '@@ -10 +10 @@',
      ' const safe = 4',
    ].join('\n'))
    const result = await highlightWorkspaceDiff({ files, path: 'sample.ts' })
    const rows = files[0]!.rows.filter(row => row.selectable)
    const tokens = (line: string) => result.tokensByRowId[rows.find(row => row.text === line)!.id]!

    for (const row of rows) {
      expect(result.tokensByRowId[row.id]?.map(token => token.content).join('')).toBe(row.text)
      if (row.text.startsWith('const next')) {
        const words = result.wordRangesByRowId[row.id]?.map(range => row.text.slice(range.start, range.end))
        expect(words).toEqual([row.kind === 'deletion' ? '41' : '42'])
      }
    }
    // A skipped delimiter makes the remaining grammar state unreliable. A neutral
    // fallback is safe there, but the next hunk must start with a fresh grammar.
    const neutral = length >= 1_000 ? [''] : []
    expect.soft([...neutral, 'var(--color-diff-syntax-comment)']).toContain(tokens('const next = 41')[0]?.color ?? '')
    expect.soft([...neutral, 'var(--color-diff-syntax-keyword)']).toContain(tokens('const next = 42')[0]?.color ?? '')
    expect(tokens('const safe = 4')[0]?.color).toBe('var(--color-diff-syntax-keyword)')
  })

  it.each([999, 1_000, 1_001])('keeps the word matching budget at %i characters', (length) => {
    const oldLine = 'const value = 41 // '.padEnd(length, 'x')
    const newLine = 'const value = 42 // '.padEnd(length, 'x')
    const { files, rowId } = findRowId([
      '--- a/sample.ts', '+++ b/sample.ts', '@@ -1 +1 @@', `-${oldLine}`, `+${newLine}`,
    ].join('\n'), newLine)

    const ranges = buildWorkspaceDiffWordRanges(files)
    const words = ranges[rowId]?.map(range => newLine.slice(range.start, range.end)) ?? []
    expect(words).toEqual(length === 1_001 ? [] : ['42'])
  })

  it.each(['unified', 'split'] as const)('isolates %s context after a skipped new-side delimiter', async (mode) => {
    const files = layoutWorkspaceDiff(parseWorkspaceDiff([
      '--- a/sample.ts', '+++ b/sample.ts', '@@ -1,3 +1,4 @@',
      ' const head = 1',
      '-const old = 2',
      '+' + '/*'.padEnd(1_000, 'x'),
      ' const shared = 3',
      '+*/',
    ].join('\n')), mode)
    const result = await highlightWorkspaceDiff({ files, path: 'sample.ts' })
    const colors = (text: string) => files[0]!.rows.filter(row => row.text === text)
      .map(row => result.tokensByRowId[row.id]![0]?.color ?? '')
    const keyword = 'var(--color-diff-syntax-keyword)'
    expect(colors('const head = 1')).toEqual(mode === 'split' ? [keyword, keyword] : [keyword])
    expect(colors('const old = 2')).toEqual([keyword])
    expect(colors('const shared = 3')).toEqual(mode === 'split' ? [keyword, ''] : [''])
  })

  it('keeps TextMate grammar state across the rows in one diff hunk', async () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -0,0 +1,5 @@',
      '+const before = 1',
      '+/* start comment',
      '+continued comment',
      '+end comment */',
      '+const after = 2',
    ].join('\n')
    const { files, rowId } = findRowId(diff, 'continued comment')

    const result = await highlightWorkspaceDiff({ files, path: 'src/a.ts' })

    expect(result.engine).toBe('shiki')
    expect(result.tokensByRowId[rowId]).toEqual([
      expect.objectContaining({
        content: 'continued comment',
        color: 'var(--color-diff-syntax-comment)',
      }),
    ])
  })

  it('uses Codex-style TextMate scopes for TypeScript symbols', async () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -0,0 +1,2 @@',
      '+type ReviewState = { ready: boolean }',
      '+const reviewState: ReviewState = { ready: true }',
    ].join('\n')
    const { files, rowId } = findRowId(diff, 'type ReviewState = { ready: boolean }')

    const result = await highlightWorkspaceDiff({ files, path: 'src/a.ts' })
    const tokens = result.tokensByRowId[rowId] ?? []

    expect(tokens.some((token) => token.content.includes('type') && token.color === 'var(--color-diff-syntax-keyword)')).toBe(true)
    expect(tokens.some((token) => token.content.includes('ReviewState') && token.color === 'var(--color-diff-syntax-type)')).toBe(true)
  })

  it('marks only the changed words in paired deletion and addition lines', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-const label = formatUser(oldName)',
      '+const label = formatUser(newName)',
    ].join('\n')
    const files = parseWorkspaceDiff(diff)
    const rows = files[0]!.rows
    const oldRow = rows.find((row) => row.text.includes('oldName'))!
    const newRow = rows.find((row) => row.text.includes('newName'))!

    const ranges = buildWorkspaceDiffWordRanges(files)

    expect(ranges[oldRow.id]).toEqual([{ start: 25, end: 32 }])
    expect(ranges[newRow.id]).toEqual([{ start: 25, end: 32 }])
  })

  it('skips expensive word matching for very long lines', () => {
    const oldLine = `const value = '${'a'.repeat(1_001)}'`
    const newLine = `const value = '${'b'.repeat(1_001)}'`
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      `-${oldLine}`,
      `+${newLine}`,
    ].join('\n')

    expect(buildWorkspaceDiffWordRanges(parseWorkspaceDiff(diff))).toEqual({})
  })

  it('does not guess word pairs inside unequal replacement blocks', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1 @@',
      '-const before = firstValue',
      '-const target = oldName',
      '+const target = newName',
    ].join('\n')

    expect(buildWorkspaceDiffWordRanges(parseWorkspaceDiff(diff))).toEqual({})
  })

  it('skips word ranges when equal-sized replacement lines are not similar', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      '-const first = one',
      '-const second = two',
      '+const second = two',
      '+const first = one',
    ].join('\n')

    expect(buildWorkspaceDiffWordRanges(parseWorkspaceDiff(diff))).toEqual({})
  })
})
