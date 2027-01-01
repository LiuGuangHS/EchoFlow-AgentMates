import { appendFileSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ImpactPlan } from '../pr/impact-report'
import { localCheckCommands, localChecks } from '../pr/local-checks'
import { baselineCases } from './baseline/cases'
import { lanesForMode } from './modes'
import { reportFiles, writeReport } from './reporter'
import type {
  CandidateFingerprint,
  CoverageSuiteSummary,
  ImpactSummary,
  LaneCategory,
  LaneDefinition,
  LaneResult,
  LaneSelection,
  QualityGateOptions,
  QualityGateReport,
  ReportArtifact,
} from './types'

type RunOptions = QualityGateOptions & {
  runOutputDir: string
  impactPlanPath: string
}
type LaneExecutor = (lane: LaneDefinition, options: RunOptions) => Promise<LaneResult>

function nowId() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

async function gitOutput(args: string[], cwd: string) {
  const proc = Bun.spawn(['git', '-c', 'core.fsmonitor=false', '-c', 'core.filemode=true', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, , code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).arrayBuffer(),
    proc.exited,
  ])
  if (code !== 0 || proc.signalCode) {
    throw new Error(`git ${args[0]} failed (exit ${code}, signal ${proc.signalCode ?? 'none'})`)
  }
  return Buffer.from(stdout)
}

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

async function fingerprint(rootDir: string): Promise<CandidateFingerprint> {
  let stage = 'HEAD'
  try {
    const head = (await gitOutput(['rev-parse', '--verify', 'HEAD'], rootDir)).toString().trim()
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new Error('invalid full HEAD')
    const diffArgs = ['--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames']
    stage = 'index diff'
    const indexDiffSha256 = sha256(await gitOutput(['diff', '--cached', ...diffArgs, 'HEAD', '--'], rootDir))
    stage = 'worktree diff'
    const worktreeDiffSha256 = sha256(await gitOutput(['diff', ...diffArgs, '--'], rootDir))
    stage = 'untracked files'
    const listed = await gitOutput(['ls-files', '--others', '--exclude-standard', '-z'], rootDir)
    const paths: Buffer[] = []
    let start = 0
    for (let i = 0; i < listed.length; i += 1) {
      if (listed[i] === 0) {
        paths.push(listed.subarray(start, i))
        start = i + 1
      }
    }
    if (start !== listed.length) throw new Error('unterminated Git path list')
    const hash = createHash('sha256')
    const frame = (value: Buffer | string) => {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value)
      hash.update(`${bytes.length}\0`).update(bytes)
    }
    const root = Buffer.from(resolve(rootDir) + sep)
    for (const path of paths.sort(Buffer.compare)) {
      // Keep raw filename bytes; reject symlink ancestors instead of reading through them.
      for (let i = 0; i < path.length; i += 1) {
        if (path[i] === 47 && !lstatSync(Buffer.concat([root, path.subarray(0, i)])).isDirectory()) {
          throw new Error('untracked path has a non-directory ancestor')
        }
      }
      const absolute = Buffer.concat([root, path])
      const stat = lstatSync(absolute)
      frame(path)
      frame(String(stat.mode & 0o777))
      if (stat.isSymbolicLink()) {
        frame('symlink')
        frame(readlinkSync(absolute, { encoding: 'buffer' }))
      } else if (stat.isFile()) {
        frame('file')
        const fd = openSync(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try {
          frame(sha256(readFileSync(fd)))
        } finally {
          closeSync(fd)
        }
      } else {
        throw new Error('unsupported untracked file type')
      }
    }
    return { status: 'valid', head, indexDiffSha256, worktreeDiffSha256, untrackedSha256: hash.digest('hex') }
  } catch (error) {
    return { status: 'unknown', error: `${stage}: ${error instanceof Error ? error.message : String(error)}` }
  }
}

function candidateProvenance(before: CandidateFingerprint, after: CandidateFingerprint): NonNullable<QualityGateReport['candidate']> {
  const failures: string[] = []
  if (before.status === 'unknown') failures.push(`Before fingerprint unknown: ${before.error}`)
  if (after.status === 'unknown') failures.push(`After fingerprint unknown: ${after.error}`)
  const invalid = failures.length > 0
  if (before.status === 'valid' && after.status === 'valid') {
    for (const key of ['head', 'indexDiffSha256', 'worktreeDiffSha256', 'untrackedSha256'] as const) {
      if (before[key] !== after[key]) failures.push(`Candidate changed: ${key}`)
    }
  }
  return {
    before, after,
    status: invalid ? 'invalid' : failures.length ? 'changed' : 'stable',
    failures,
    limitation: 'Endpoint equality only; cannot detect intermediate change-and-restore. Collection is not an atomic filesystem snapshot.',
  }
}

function sanitizeId(value: string) {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-')
}

function matchesLaneSelector(id: string, selector: string) {
  const normalized = selector.trim()
  if (!normalized) return false
  if (normalized.endsWith('*')) {
    return id.startsWith(normalized.slice(0, -1))
  }
  return id === normalized
}

function selectLanes(lanes: LaneDefinition[], options: QualityGateOptions) {
  const only = options.onlyLaneSelectors?.filter(Boolean) ?? []
  const skip = options.skipLaneSelectors?.filter(Boolean) ?? []
  const select = (id: string): LaneSelection => {
    const check = options.mode === 'pr' ? localChecks.find(([, laneId]) => id === laneId)?.[0] : undefined
    const selection: LaneSelection = check ? { id, check, required: null } : { id, required: true }
    if (only.length && !only.some(selector => matchesLaneSelector(id, selector))) selection.filteredBy = 'only'
    else if (skip.some(selector => matchesLaneSelector(id, selector))) selection.filteredBy = 'skip'
    return selection
  }
  const selections = lanes.map(lane => select(lane.id))
  const selected = lanes.filter((_, index) => !selections[index].filteredBy)
  if (selected.length === 0) {
    throw new Error(`No quality gate lanes matched selectors. only=${only.join(',') || 'none'} skip=${skip.join(',') || 'none'}`)
  }
  function applyPlan(plan: ImpactPlan) {
    if (options.mode !== 'pr') return
    const missing: string[] = []
    for (const [check, id] of localChecks) {
      const entry = selections.find(lane => lane.id === id)
      if (entry) {
        entry.required = plan.checks[check]
      } else if (plan.checks[check]) {
        const absent = select(id)
        selections.push({ ...absent, required: true })
        if (!absent.filteredBy) missing.push(id)
      }
    }
    if (missing.length && !plan.blocked) throw new Error(`Missing required PR lanes: ${missing.join(', ')}`)
  }
  return { only, skip, selections, selected, applyPlan }
}

async function pipeToLog(
  stream: ReadableStream<Uint8Array> | null,
  logPath: string,
  write: (chunk: Buffer) => void,
) {
  if (!stream) return
  const reader = stream.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    const chunk = Buffer.from(value)
    appendFileSync(logPath, chunk)
    write(chunk)
  }
}

function skippedLane(lane: LaneDefinition, options: RunOptions, skipReason: string): LaneResult {
  const result: LaneResult = { id: lane.id, title: lane.title, status: 'skipped', durationMs: 0, skipReason }
  if (lane.kind !== 'command') return result

  const logPath = join(options.runOutputDir, 'logs', `${sanitizeId(lane.id)}.log`)
  const command = lane.command ?? []
  mkdirSync(dirname(logPath), { recursive: true })
  writeFileSync(logPath, `$ ${command.join(' ')}\n[quality-gate] skipped: ${skipReason}\n`)
  return { ...result, command, logPath }
}

async function runCommandLane(lane: LaneDefinition, options: RunOptions): Promise<LaneResult> {
  const started = Date.now()
  const command = lane.command ?? []
  const logPath = join(options.runOutputDir, 'logs', `${sanitizeId(lane.id)}.log`)
  mkdirSync(dirname(logPath), { recursive: true })
  writeFileSync(logPath, `$ ${command.join(' ')}\n`)

  const streamLogs = process.env.QUALITY_GATE_STREAM_LOGS === '1'
  const writeStdout = streamLogs ? (chunk: Buffer) => process.stdout.write(chunk) : () => {}
  const writeStderr = streamLogs ? (chunk: Buffer) => process.stderr.write(chunk) : () => {}
  const proc = Bun.spawn(command, {
    cwd: options.rootDir,
    env: lane.id === 'impact-report' ? { ...process.env, QUALITY_GATE_IMPACT_PLAN_PATH: options.impactPlanPath } : process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode] = await Promise.all([
    proc.exited,
    pipeToLog(proc.stdout, logPath, writeStdout),
    pipeToLog(proc.stderr, logPath, writeStderr),
  ])

  const signalCode = proc.signalCode ? String(proc.signalCode) : null
  if (signalCode) appendFileSync(logPath, `[quality-gate] terminated by signal: ${signalCode}\n`)
  return {
    id: lane.id,
    title: lane.title,
    status: exitCode === 0 && !signalCode ? 'passed' : 'failed',
    command,
    durationMs: Date.now() - started,
    exitCode,
    signalCode,
    ...(signalCode ? { error: `Command terminated by signal: ${signalCode}` } : {}),
    logPath,
  }
}

async function runBaselineCaseLane(lane: LaneDefinition, options: QualityGateOptions): Promise<LaneResult> {
  const started = Date.now()

  if (!options.allowLive) {
    return {
      id: lane.id,
      title: lane.title,
      status: 'skipped',
      durationMs: Date.now() - started,
      skipReason: 'live baseline cases require --allow-live',
    }
  }

  const caseId = lane.baselineCaseId ?? lane.id.replace(/^baseline:/, '').split(':')[0]
  const testCase = baselineCases.find((candidate) => candidate.id === caseId)
  if (!testCase) {
    return {
      id: lane.id,
      title: lane.title,
      status: 'failed',
      durationMs: Date.now() - started,
      error: `Unknown baseline case: ${caseId}`,
    }
  }

  const artifactRoot = options.runOutputDir ?? join(options.rootDir, 'artifacts', 'quality-runs', options.runId ?? 'current')
  const { executeBaselineCase } = await import('./baseline/execute')
  return executeBaselineCase(
    testCase,
    options.rootDir,
    join(artifactRoot, 'cases', lane.id.replace(/[^a-zA-Z0-9._-]+/g, '-')),
    lane.baselineTarget,
  )
}

async function runLane(lane: LaneDefinition, options: RunOptions): Promise<LaneResult> {
  if (lane.kind === 'baseline-case') {
    return runBaselineCaseLane(lane, options)
  }
  if (lane.kind === 'desktop-smoke') {
    const started = Date.now()

    if (!options.allowLive) {
      return {
        id: lane.id,
        title: lane.title,
        status: 'skipped',
        durationMs: Date.now() - started,
        skipReason: 'desktop agent-browser smoke requires --allow-live',
      }
    }

    const artifactRoot = options.runOutputDir ?? join(options.rootDir, 'artifacts', 'quality-runs', options.runId ?? 'current')
    const { executeDesktopSmoke } = await import('./desktop-smoke/execute')
    return executeDesktopSmoke(
      options.rootDir,
      join(artifactRoot, 'cases', lane.id.replace(/[^a-zA-Z0-9._-]+/g, '-')),
      lane.id,
      lane.title,
      lane.baselineTarget,
    )
  }

  if (lane.kind === 'provider-smoke') {
    const started = Date.now()

    if (!options.allowLive) {
      return {
        id: lane.id,
        title: lane.title,
        status: 'skipped',
        durationMs: Date.now() - started,
        skipReason: 'provider smoke requires --allow-live',
      }
    }

    const artifactRoot = options.runOutputDir ?? join(options.rootDir, 'artifacts', 'quality-runs', options.runId ?? 'current')
    const { executeProviderSmoke } = await import('./provider-smoke/execute')
    return executeProviderSmoke(
      options.rootDir,
      join(artifactRoot, 'cases', lane.id.replace(/[^a-zA-Z0-9._-]+/g, '-')),
      lane.id,
      lane.title,
      lane.baselineTarget,
    )
  }

  return runCommandLane(lane, options)
}

function summarize(results: LaneResult[]) {
  return {
    passed: results.filter((result) => result.status === 'passed').length,
    failed: results.filter((result) => result.status === 'failed').length,
    skipped: results.filter((result) => result.status === 'skipped').length,
  }
}

function defaultCategoryForLane(lane: LaneDefinition): LaneCategory {
  if (lane.category) return lane.category
  if (lane.id === 'impact-report') return 'scope'
  if (lane.id === 'coverage') return 'coverage'
  if (lane.id === 'native-checks') return 'native'
  if (lane.kind === 'baseline-case') return 'integration'
  if (lane.kind === 'provider-smoke' || lane.kind === 'desktop-smoke') return 'smoke'
  if (lane.id.includes('test') || lane.id.includes('checks')) return 'unit'
  return 'governance'
}

function withLaneMetadata(lane: LaneDefinition, result: LaneResult): LaneResult {
  return {
    ...result,
    description: lane.description,
    category: defaultCategoryForLane(lane),
    live: Boolean(lane.live),
  }
}

function readText(path: string | undefined) {
  if (!path || !existsSync(path)) return null
  return readFileSync(path, 'utf8')
}

function readImpactPlan(path: string): ImpactPlan & ImpactSummary {
  let plan: ImpactPlan
  try {
    plan = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`Cannot read impact plan ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }

  const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string')
  const keys = new Set(localChecks.map(([key]) => key))
  if (
    plan?.schemaVersion !== 1 ||
    !Number.isSafeInteger(plan.changedFiles) || plan.changedFiles < 0 ||
    !strings(plan.areas) || !strings(plan.labels) ||
    !strings(plan.testCoverageSignals) || !strings(plan.riskNotes) ||
    !strings(plan.blockingReasons) || plan.blocked !== (plan.blockingReasons.length > 0) ||
    !plan.checks || Object.keys(plan.checks).length !== keys.size ||
    [...keys].some(key => typeof plan.checks[key] !== 'boolean')
  ) {
    throw new Error(`Invalid impact plan: ${path}`)
  }

  return {
    ...plan,
    requiredChecks: localCheckCommands(plan.checks).map(argv => `\`${argv.join(' ')}\``),
  }
}

function laneSkipReason(lane: LaneDefinition, selection: LaneSelection, options: QualityGateOptions) {
  if (options.dryRun) return 'dry run'
  if (options.mode !== 'pr') return
  if (!selection.check && lane.impactRequiredCheck !== undefined) throw new Error(`No impact plan mapping for ${lane.id}`)
  if (selection.required === null) throw new Error(`Required impact plan unavailable before ${lane.id}`)
  if (!selection.required) return `${lane.id} not required by impact report`
}

function hasLog(path: string | undefined) {
  if (!path) return false
  try {
    const stat = lstatSync(path)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

function validatePrResult(lane: LaneDefinition, result: LaneResult, selection: LaneSelection) {
  if (result.id !== lane.id) throw new Error(`Expected result for ${lane.id}, received ${result.id}`)
  if (!Number.isFinite(result.durationMs) || result.durationMs < 0) throw new Error(`Invalid duration for ${lane.id}`)
  if (result.status === 'failed') return result
  if (
    result.status !== 'passed' || result.signalCode || result.error || result.skipReason ||
    (result.command && !isDeepStrictEqual(result.command, lane.command)) ||
    (selection.check && (!result.command?.length || !hasLog(result.logPath))) ||
    (lane.kind === 'command' && result.exitCode !== 0)
  ) {
    return {
      ...result,
      status: 'failed' as const,
      error: result.error ?? result.skipReason ?? `Missing or inconsistent completion evidence for ${lane.id}`,
    }
  }
  return result
}

function hasPassingCoverage(coverage: QualityGateReport['coverage']) {
  return coverage && coverage.suites.length > 0 && coverage.failures.length === 0 &&
    coverage.suites.every(suite => suite.id && suite.status === 'passed' && Number.isFinite(suite.lines?.pct))
}

function parseCoverageSummary(logPath: string | undefined, requireEvidence: boolean) {
  const log = readText(logPath)
  const reportPath = log?.match(/^Coverage report:\s*(.+coverage-report\.md)/m)?.[1]?.trim()
  if (!reportPath) return undefined

  const jsonPath = reportPath.replace(/coverage-report\.md$/, 'coverage-report.json')
  if (!existsSync(jsonPath)) return undefined

  const parsed = JSON.parse(readFileSync(jsonPath, 'utf8')) as {
    suites: Array<CoverageSuiteSummary & {
      summary?: Pick<CoverageSuiteSummary, 'lines' | 'functions' | 'branches' | 'statements'>
    }>
    failures: string[]
  }

  if (requireEvidence && (!Array.isArray(parsed.suites) || !Array.isArray(parsed.failures) ||
    !parsed.failures.every(reason => typeof reason === 'string'))) {
    throw new Error('Invalid coverage report')
  }
  return {
    reportPath,
    suites: (parsed.suites ?? []).map((suite) => ({
      id: suite.id,
      title: suite.title,
      status: suite.status,
      lines: suite.lines ?? suite.summary?.lines,
      functions: suite.functions ?? suite.summary?.functions,
      branches: suite.branches ?? suite.summary?.branches,
      statements: suite.statements ?? suite.summary?.statements,
    })),
    failures: parsed.failures ?? [],
  }
}

function collectReportArtifacts(outputDir: string, coveragePath?: string): ReportArtifact[] {
  const artifacts: ReportArtifact[] = reportFiles.map(({ title, name }) => ({ title, path: join(outputDir, name) }))

  if (coveragePath) {
    artifacts.push({ title: 'Coverage report markdown', path: coveragePath })
    artifacts.push({ title: 'Coverage report JSON', path: coveragePath.replace(/coverage-report\.md$/, 'coverage-report.json') })
  }

  return artifacts
}

function enforceReleaseLiveLanes(
  options: QualityGateOptions,
  lanes: LaneDefinition[],
  results: LaneResult[],
) {
  if (options.mode !== 'release' || options.dryRun) {
    return results
  }

  return results.map((result, index) => {
    if (result.status !== 'skipped' || !lanes[index]?.live) {
      return result
    }

    return {
      ...result,
      status: 'failed' as const,
      error: result.skipReason ?? 'release live lane was skipped',
      skipReason: undefined,
    }
  })
}

function currentRuntime(): NonNullable<QualityGateReport['runtime']> {
  return {
    name: process.versions.bun ? 'bun' : 'node',
    version: process.versions.bun ?? process.versions.node,
    executable: process.execPath,
    argv: [...process.argv],
    platform: process.platform,
    arch: process.arch,
  }
}

function localReuse(
  report: QualityGateReport,
  options: QualityGateOptions,
  lanes: LaneDefinition[],
  current: CandidateFingerprint,
  plan?: ImpactPlan & ImpactSummary,
): NonNullable<QualityGateReport['reuse']> {
  if (report.schemaVersion !== 1 || report.status !== 'passed' || report.mode !== 'pr' || options.mode !== 'pr' ||
    report.dryRun !== false || report.allowLive !== false || options.dryRun !== false || options.allowLive !== false ||
    !plan || plan.blocked || !report.execution || !isDeepStrictEqual(report.impact, plan)) {
    return { key: null, reason: 'Requires a passed offline PR run with a matching impact plan' }
  }
  const { environmentSha256, inputsSha256 } = options.reuseEvidence ?? {}
  const digest = /^[a-f0-9]{64}$/
  if (!digest.test(environmentSha256 ?? '') || !digest.test(inputsSha256 ?? '')) {
    return { key: null, reason: 'Environment or external input fingerprint unavailable' }
  }
  const candidate = report.candidate
  if (current.status !== 'valid' || candidate?.status !== 'stable' || candidate.failures.length ||
    report.git.sha !== current.head || !isDeepStrictEqual(candidate.before, current) || !isDeepStrictEqual(candidate.after, current) ||
    report.rootDir !== options.rootDir || !isDeepStrictEqual(report.runtime, currentRuntime())) {
    return { key: null, reason: 'Candidate or runtime mismatch' }
  }
  const { only, skip, selections, selected, applyPlan } = selectLanes(lanes, options)
  applyPlan(plan)
  const elapsedMs = Date.parse(report.finishedAt) - Date.parse(report.startedAt)
  if (elapsedMs < 0 || elapsedMs !== report.execution.elapsedMs ||
    report.execution.laneDurationMs !== report.results.reduce((sum, result) => sum + result.durationMs, 0) ||
    !isDeepStrictEqual(report.execution.lanes, selections) || !isDeepStrictEqual(report.execution.only, only) ||
    !isDeepStrictEqual(report.execution.skip, skip) || selections.some(lane => lane.required && lane.filteredBy) ||
    report.results.length !== selected.length || !isDeepStrictEqual(report.summary, summarize(report.results))) {
    return { key: null, reason: 'Incomplete or different check selection' }
  }
  const included = selections.filter(entry => !entry.filteredBy)
  for (const [index, lane] of selected.entries()) {
    const result = report.results[index]
    const selection = included[index]
    if (lane.kind !== 'command' || lane.live || !lane.command?.length || result.id !== lane.id ||
      !isDeepStrictEqual(result.command, lane.command) || !hasLog(result.logPath) ||
      (selection.required && lane.id === 'coverage' && !hasPassingCoverage(report.coverage)) ||
      (selection.required ? validatePrResult(lane, result, selection).status !== 'passed' : result.status !== 'skipped')) {
      return { key: null, reason: `Incomplete execution evidence for ${lane.id}` }
    }
  }
  // The generated reports contain this key. Check their rendering separately
  // and bind the raw logs, impact plan and coverage files to the saved run.
  const evidence = [
    ...report.results.map(result => result.logPath),
    ...report.artifacts.slice(reportFiles.length).map(artifact => artifact.path),
  ]
  try {
    const hashes = evidence.map(path => {
      if (!path || !hasLog(path)) throw new Error('Missing evidence')
      return sha256(readFileSync(path))
    })
    return { key: sha256(JSON.stringify({
      report: { ...report, reuse: undefined }, hashes, targets: options.baselineTargets,
      commands: lanes.map(lane => [lane.id, lane.command]), environmentSha256, inputsSha256,
    })) }
  } catch {
    return { key: null, reason: 'Cannot fingerprint execution evidence' }
  }
}

/** Read-only comparison with a fresh impact plan. */
export async function canReuseLocalReport(
  report: QualityGateReport,
  options: QualityGateOptions,
  currentPlanPath: string,
  lanes = lanesForMode(options.mode, options.baselineTargets),
) {
  if (!report?.reuse?.key) return false
  try {
    const outputDir = join(options.artifactsDir ?? join(options.rootDir, 'artifacts', 'quality-runs'), report.runId)
    const source = options.reuseEvidence?.reportPath
    if (source && resolve(source) !== resolve(outputDir, 'report.json')) return false
    for (const file of reportFiles) {
      const path = join(outputDir, file.name)
      if (!hasLog(path) || readFileSync(path, 'utf8') !== file.render(report)) return false
    }
    const plan = readImpactPlan(currentPlanPath)
    const current = await fingerprint(options.rootDir)
    return localReuse(report, options, lanes, current, plan).key === report.reuse.key
  } catch {
    return false
  }
}

async function previousLocalPass(path: string, options: QualityGateOptions, lanes: LaneDefinition[]) {
  const impact = lanes[0]
  if (impact?.id !== 'impact-report' || !hasLog(path)) return
  const scratch = mkdtempSync(join(tmpdir(), 'quality-reuse-'))
  try {
    const report: QualityGateReport = JSON.parse(readFileSync(path, 'utf8'))
    if (!report.reuse?.key || !isDeepStrictEqual(report.candidate?.before, await fingerprint(options.rootDir))) return
    const impactPlanPath = join(scratch, 'impact.json')
    const result = await runCommandLane(impact, { ...options, runOutputDir: scratch, impactPlanPath })
    if (result.status === 'passed' && await canReuseLocalReport(report, options, impactPlanPath, lanes)) {
      return { report, outputDir: dirname(resolve(path)), reused: true }
    }
  } catch {
    // A missing or unreadable prior run must never prevent fresh verification.
    return
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export async function runQualityGate(options: QualityGateOptions) {
  const lanes = lanesForMode(options.mode, options.baselineTargets)
  const path = options.reuseEvidence?.reportPath
  if (path && options.mode === 'pr' && !options.dryRun && !options.allowLive && !process.env.CI && !process.env.GITHUB_ACTIONS) {
    const previous = await previousLocalPass(path, options, lanes)
    if (previous) return previous
  }
  return { ...await runQualityGateLanes(options, lanes), reused: false }
}

export async function runQualityGateLanes(
  options: QualityGateOptions,
  lanes: LaneDefinition[],
  executeLane: LaneExecutor = runLane,
) {
  const runId = options.runId ?? nowId()
  const startedAt = new Date().toISOString()
  const artifactsRoot = options.artifactsDir ?? join(options.rootDir, 'artifacts', 'quality-runs')
  const outputDir = join(artifactsRoot, runId)
  mkdirSync(outputDir, { recursive: true })
  const { only, skip, selections, selected, applyPlan } = selectLanes(lanes, options)

  // A reused run ID must never authorize checks using an earlier invocation's plan.
  const impactPlanPath = resolve(outputDir, `impact-plan-${randomUUID()}.json`)
  const runOptions = { ...options, runId, runOutputDir: outputDir, impactPlanPath }
  let impact: (ImpactPlan & ImpactSummary) | undefined
  let coverage: QualityGateReport['coverage']
  const before = await fingerprint(options.rootDir)
  const rawResults: LaneResult[] = []
  const isPr = options.mode === 'pr' && !options.dryRun
  for (const [index, lane] of lanes.entries()) {
    const selection = selections[index]
    if (selection.filteredBy) continue
    const started = Date.now()
    let result: LaneResult
    try {
      const skipReason = laneSkipReason(lane, selection, options)
      result = skipReason ? skippedLane(lane, runOptions, skipReason) : await executeLane(lane, runOptions)
      if (isPr && !skipReason) result = validatePrResult(lane, result, selection)
      if (lane.id === 'coverage' && result.status !== 'skipped') {
        try {
          coverage = parseCoverageSummary(result.logPath, isPr)
          if (isPr && result.status === 'passed' && !hasPassingCoverage(coverage)) {
            result = { ...result, status: 'failed', error: 'Missing or unsuccessful coverage evidence' }
          }
        } catch {
          result = { ...result, status: 'failed', error: result.error ?? 'Cannot read coverage report' }
        }
      }
      if (lane.id === 'impact-report' && !options.dryRun && result.status !== 'failed') {
        if (result.status !== 'passed') throw new Error('Missing impact plan: impact-report was skipped')
        impact = readImpactPlan(impactPlanPath)
        applyPlan(impact)
        if (impact.blocked && (options.mode === 'pr' || options.mode === 'release')) {
          result = {
            ...result,
            status: 'failed',
            exitCode: result.exitCode === 0 ? 1 : result.exitCode,
            error: 'Local change policy blocked this diff; inspect the impact report and use maintainer overrides only when explicitly approved.',
          }
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const logPath = join(outputDir, 'logs', `${sanitizeId(lane.id)}.log`)
      mkdirSync(dirname(logPath), { recursive: true })
      appendFileSync(logPath, `[quality-gate] executor failed: ${message}\n`)
      result = {
        id: lane.id, title: lane.title, command: lane.command, status: 'failed',
        durationMs: Date.now() - started, error: message, logPath,
      }
    }
    rawResults.push(withLaneMetadata(lane, result))
  }
  const after = await fingerprint(options.rootDir)
  const candidate = candidateProvenance(before, after)
  const results = enforceReleaseLiveLanes(options, selected, rawResults)
  const artifacts = collectReportArtifacts(outputDir, coverage?.reportPath)
  if (impact) artifacts.push({ title: 'Impact plan JSON', path: impactPlanPath })

  const finishedAt = new Date().toISOString()
  const data = {
    schemaVersion: 1,
    runId,
    mode: options.mode,
    dryRun: options.dryRun,
    allowLive: options.allowLive,
    startedAt,
    finishedAt,
    execution: {
      only, skip, lanes: selections,
      elapsedMs: Date.parse(finishedAt) - Date.parse(startedAt),
      laneDurationMs: results.reduce((total, result) => total + result.durationMs, 0),
    },
    rootDir: options.rootDir,
    git: {
      sha: after.status === 'valid' ? after.head : null,
      dirty: after.status === 'valid'
        ? [after.indexDiffSha256, after.worktreeDiffSha256, after.untrackedSha256].some(value => value !== sha256(''))
        : null,
    },
    status: candidate.failures.length || results.some(result => result.status === 'failed') ? 'failed' : 'passed',
    candidate,
    runtime: currentRuntime(),
    results,
    impact,
    coverage,
    artifacts,
    summary: summarize(results),
  } satisfies QualityGateReport

  const report = { ...data, reuse: localReuse(data, options, lanes, after, impact) }
  writeReport(report, outputDir)
  return { report, outputDir }
}
