import { describe, expect, test } from 'bun:test'
import { classifyFailedFiles, formatFlakeReport } from './server-test-flakes'

describe('server test flake labelling', () => {
  test('labels files without ever turning a failed run green', async () => {
    const reruns: string[] = []
    const report = await classifyFailedFiles(['src/a.test.ts', 'src/b.test.ts'], async (file) => {
      reruns.push(file)
      return file === 'src/a.test.ts'
    })

    expect(reruns).toEqual(['src/a.test.ts', 'src/b.test.ts'])
    expect(report.verdicts).toEqual([
      { file: 'src/a.test.ts', verdict: 'flaky' },
      { file: 'src/b.test.ts', verdict: 'failed' },
    ])
    // A file that passed on its re-run still fails the gate.
    expect(report.exitCode).toBe(1)
    expect(formatFlakeReport(report)[0]).toContain('FLAKY src/a.test.ts')
    expect(formatFlakeReport(report)[1]).toContain('FAILED src/b.test.ts')
  })

  test('a diagnostic error preserves the failed file and the remaining reruns', async () => {
    const files = ['src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts']
    const reruns: string[] = []
    const report = await classifyFailedFiles(files, async file => {
      reruns.push(file)
      if (file === files[1]) throw new Error('fixture: node unavailable')
      return file === files[2]
    })

    expect(reruns).toEqual(files)
    expect(report.exitCode).toBe(1)
    expect(report.verdicts).toEqual([
      { file: files[0], verdict: 'failed' },
      { file: files[1], verdict: 'failed', rerunError: true },
      { file: files[2], verdict: 'flaky' },
    ])
    const lines = formatFlakeReport(report)
    expect(lines[1]).toContain('FAILED src/b.test.ts')
    expect(lines[1]).toContain('diagnostic re-run')
    expect(lines[2]).toContain('FLAKY src/c.test.ts')
  })

  test('a passing retry alone does not establish the cause of missing first-run evidence', async () => {
    const report = await classifyFailedFiles(['src/a.test.ts'], async () => true)
    const [line] = formatFlakeReport(report)
    expect(line).toContain('passed when re-run alone')
    expect(line).toContain('incomplete')
    expect(line).not.toContain('race')
  })

  test('only a run without failures exits 0', async () => {
    const onlyFlaky = await classifyFailedFiles(['src/a.test.ts'], async () => true)
    expect(onlyFlaky.exitCode).toBe(1)
    const clean = await classifyFailedFiles([], async () => { throw new Error('nothing to re-run') })
    expect(clean).toEqual({ schemaVersion: 1, verdicts: [], exitCode: 0 })
  })
})
