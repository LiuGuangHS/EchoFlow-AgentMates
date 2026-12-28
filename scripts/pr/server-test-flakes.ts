/**
 * A failed server test file is re-run once, alone, only to label it. A file that
 * passes the second time is FLAKY, and that is still a failure: the gate never
 * turns a red run green. The runner also reports incomplete test evidence as
 * failure, so the retry outcome alone cannot identify the cause.
 */
export type FlakeVerdict = {
  file: string
  verdict: 'flaky' | 'failed'
  /** The diagnostic run threw before returning a verdict. */
  rerunError?: true
}

export type FlakeReport = {
  schemaVersion: 1
  verdicts: FlakeVerdict[]
  /** Always 1 when any file failed the first run. */
  exitCode: 0 | 1
}

export async function classifyFailedFiles(
  failedFiles: string[],
  rerunAlone: (file: string) => Promise<boolean>,
): Promise<FlakeReport> {
  const verdicts: FlakeVerdict[] = []
  for (const file of failedFiles) {
    try {
      const passed = await rerunAlone(file)
      verdicts.push({ file, verdict: passed ? 'flaky' : 'failed' })
    } catch {
      verdicts.push({ file, verdict: 'failed', rerunError: true })
    }
  }
  return { schemaVersion: 1, verdicts, exitCode: failedFiles.length === 0 ? 0 : 1 }
}

export function formatFlakeReport(report: FlakeReport) {
  return report.verdicts.map(({ file, verdict, rerunError }) => {
    if (rerunError) return `[server-tests] FAILED ${file}: diagnostic re-run could not complete.`
    return verdict === 'flaky'
      ? `[server-tests] FLAKY ${file}: failed or incomplete, then passed when re-run alone. The gate still fails.`
      : `[server-tests] FAILED ${file}: failed or incomplete again when re-run alone.`
  })
}
