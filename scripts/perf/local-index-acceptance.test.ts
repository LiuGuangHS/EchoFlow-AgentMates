import { expect, it, mock } from 'bun:test'

it('proves the deterministic 10k Slice 1 acceptance invariants', async () => {
  const originalIndex = process.env.ECHOFLOW_LOCAL_INDEX
  const actualFs = await import('node:fs')
  const actualFsPromises = await import('node:fs/promises')
  const originalCreateReadStream = actualFs.createReadStream
  const originalReadFile = actualFsPromises.readFile
  const originalOpen = actualFsPromises.open
  let transcriptBodyOpenCount = 0
  const isTranscriptBody = (path: unknown): boolean => {
    const normalized = String(path).replaceAll('\\', '/')
    return normalized.includes('/projects/') && normalized.endsWith('.jsonl')
  }
  mock.module('node:fs', () => ({
    ...actualFs,
    createReadStream(
      ...args: Parameters<typeof originalCreateReadStream>
    ): ReturnType<typeof originalCreateReadStream> {
      const path = String(args[0])
      if (isTranscriptBody(path)) transcriptBodyOpenCount += 1
      return originalCreateReadStream(...args)
    },
  }))
  mock.module('node:fs/promises', () => ({
    ...actualFsPromises,
    open(...args: Parameters<typeof originalOpen>) {
      if (isTranscriptBody(args[0])) transcriptBodyOpenCount += 1
      return originalOpen(...args)
    },
    readFile: ((...args: Parameters<typeof originalReadFile>) => {
      if (isTranscriptBody(args[0])) transcriptBodyOpenCount += 1
      return originalReadFile(...args)
    }) as typeof originalReadFile,
  }))

  try {
    const { runDeterministicAcceptance } = await import('./local-index-benchmark.js')
    expect(typeof runDeterministicAcceptance).toBe('function')
    const report = await runDeterministicAcceptance({
      sessions: 10_000,
      entriesPerSession: 8,
      seed: 20260714,
      readTranscriptBodyOpenCount: () => transcriptBodyOpenCount,
    })

    expect(process.env.ECHOFLOW_LOCAL_INDEX).toBe(originalIndex)
    expect(report).toMatchObject({
      schemaVersion: 1,
      fixture: {
        sessions: 10_000,
        pageSize: 100,
      },
      sourceIntegrity: {
        unchangedAfterBackfill: true,
        changedSourceCountAfterAppend: 1,
        unrelatedSourcesUnchangedAfterAppend: true,
      },
      scheduling: {
        maxBatchSize: 25,
        sessionYieldCount: 400,
        // Activity backfill also visits 1,250 subagents and yields between batches.
        yieldCount: 400 + Math.ceil((10_000 + 1_250) / 25) - 1,
      },
      queries: {
        page1: { offset: 0, rowCount: 100, statementCount: 2 },
        page100: { offset: 9_900, rowCount: 100, statementCount: 2 },
      },
      indexedSessionList: {
        total: 10_000,
        rowCount: 400,
        transcriptBodyOpens: 0,
      },
      componentAppend: {
        action: 'append',
        messageCountDelta: 1,
      },
      shadow: {
        comparisonCount: 1,
        mismatchCount: 0,
        differenceCount: 0,
      },
      productAppend: {
        measured: false,
        reason: 'LOCAL_INDEX_RECONCILIATION_NOT_ACCEPTED',
      },
    })
    expect(report.fixture.corpusFingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(report.queries.globalPlan).toEqual(expect.arrayContaining([
      expect.stringContaining('sessions_modified_idx'),
    ]))
    expect(report.queries.projectPlan).toEqual(expect.arrayContaining([
      expect.stringContaining('sessions_project_modified_idx'),
    ]))
    expect(report.queries.globalPlan).not.toContain('SCAN sessions')
    expect(report.queries.projectPlan).not.toContain('SCAN sessions')
    expect(report.componentAppend.changedSourceRows).toHaveLength(1)
    expect(report.componentAppend.changedSessionRows).toHaveLength(1)
    expect(typeof report.shadow.transcriptBodyOpens).toBe('number')
    expect(report.shadow.transcriptBodyOpens).toBeGreaterThan(0)
  } finally {
    mock.restore()
  }
}, 120_000)
