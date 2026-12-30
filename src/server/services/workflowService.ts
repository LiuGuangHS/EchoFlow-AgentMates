/**
 * Dynamic workflow service for the local API.
 *
 * Two things live here: the *definitions* a user can run (bundled, personal,
 * project) and the *runs* the CLI has already executed. Runs are reconstructed
 * from the artifacts the runtime writes under the session directory — the
 * script, the resume journal, and the task output file — so the desktop can
 * show a run's history without the CLI process still being alive. Live
 * progress arrives separately over the WebSocket as `task_progress` events.
 */

import { createHash } from 'crypto'
import { constants as fsConstants, createReadStream } from 'fs'
import { createInterface } from 'node:readline'
import * as fs from 'fs/promises'
import * as path from 'path'
import type { PhoneWorkflowSave } from '../../shared/phoneWorkspace.js'
import { WORKFLOW_TOOL_NAME } from '../../tools/WorkflowTool/constants.js'
import { isMobileSidecar } from '../../utils/desktopBundledCli.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from '../../utils/envUtils.js'
import { getClaudeTempDir } from '../../utils/permissions/filesystem.js'
import { getEnabledSettingSources } from '../../utils/settings/constants.js'
import { getSettingsFilePathForSource, getSettingsForSource } from '../../utils/settings/settings.js'
import {
  canReadWorkflowFile,
  loadWorkflowFromFile,
  loadWorkflows,
  workflowFileVersion,
} from '../../utils/workflows/discovery.js'
import { areWorkflowsEnabled } from '../../utils/workflows/enabled.js'
import { WORKFLOW_MAX_PROGRESS_ROWS } from '../../utils/workflows/constants.js'
import { WorkflowJournalReducer } from '../../utils/workflows/journal.js'
import {
  parseWorkflowScript,
  renameWorkflowScript,
  usesBannedNondeterminism,
} from '../../utils/workflows/meta.js'
import {
  resolveProjectWorkflowsDir,
  saveWorkflowScript,
} from '../../utils/workflows/save.js'
import { compileWorkflowScript } from '../../utils/workflows/compile.js'
import { settleWorkflowProgress } from '../../utils/workflows/types.js'
import type {
  WorkflowAgentEvent,
  WorkflowDefinition,
  WorkflowPhaseMeta,
  WorkflowProgressEvent,
} from '../../utils/workflows/types.js'
import { readWorkflowTranscriptProjection } from './workflowTranscriptProjection.js'
import { canonicalizeExistingFilesystemPath } from './filesystemPathSecurity.js'
import { resolveMobileProject } from './mobileProject.js'
import { sessionService } from './sessionService.js'
import { HISTORY_RECORD_BYTES, streamBoundedHistory, withHistoryReadBudget } from './boundedSessionHistory.js'
import { ApiError } from '../middleware/errorHandler.js'
import { LEGACY_PERSISTED_TAGS } from '../../shared/brandCompatibility.js'
export type WorkflowDefinitionSummary = {
  name: string
  description: string
  whenToUse?: string
  source: WorkflowDefinition['source']
  phases?: WorkflowPhaseMeta[]
  filePath?: string
  /** Present only on the detail endpoint — the list stays small. */
  script?: string
}

export type WorkflowRunSummary = {
  runId: string
  sessionId: string
  workflowName: string
  scriptPath: string
  startedAt: number
  /** Number of agents with a recorded result in the journal. */
  completedAgents: number
  status: ReconstructedWorkflowRunStatus | 'unknown'
}

export type WorkflowRunDetail = WorkflowRunSummary & {
  script: string
  description?: string
  phases?: WorkflowPhaseMeta[]
  agents: Array<{ key: string; agentId: string; result: unknown }>
  progress?: WorkflowProgressEvent[]
  logs?: string[]
  result?: unknown
  error?: string
  totalTokens?: number
  totalToolCalls?: number
}

export type ReconstructedWorkflowRunStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped'

export type ReconstructedWorkflowAgentState =
  | 'start'
  | 'progress'
  | 'done'
  | 'error'

/** A run rebuilt from durable transcripts, sidecars, and its resume journal. */
export type ReconstructedRun = {
  runId: string
  taskId: string
  ownerAgentId?: string
  workflowName: string
  status: ReconstructedWorkflowRunStatus
  startedAt: number
  updatedAt: number
  endedAt?: number
  result?: string
  error?: string
  /** Latest durable task snapshot; authoritative when present. */
  progress?: WorkflowProgressEvent[]
  agents: Array<{
    agentId: string
    label: string
    phaseIndex: number
    phaseTitle?: string
    agentIndex: number
    state: ReconstructedWorkflowAgentState
    error?: string
    skipped?: boolean
  }>
}

export type WorkflowSaveScope = 'user' | 'project'

type SaveDefinitionParams = {
  script: string
  scope: WorkflowSaveScope
  cwd?: string
  name?: string
}

const RUN_SCRIPT_PATTERN = /^(.+)\.(wf_[a-z0-9-]{6,})\.js$/

type PersistedWorkflowLaunch = {
  runId: string
  taskId: string
  toolUseId?: string
  workflowName: string
  ownerAgentId?: string
  timestamp?: string
}

type PersistedWorkflowTerminal = {
  workflowRunId?: string
  taskId: string
  toolUseId?: string
  ownerAgentId?: string
  status: Exclude<ReconstructedWorkflowRunStatus, 'running'>
  summary?: string
  result?: string
  outputFile?: string
  timestamp?: string
}

type PersistedWorkflowLifecycle = {
  launchesByRunId: Map<string, PersistedWorkflowLaunch>
  terminals: PersistedWorkflowTerminal[]
  partialTail?: boolean
}

type SessionDir = { sessionId: string; dir: string }
type MobileWorkflowSession = SessionDir & { filePath: string; cwd: string; lean: boolean }

type WorkflowJournalState = {
  results: Map<string, WorkflowRunDetail['agents'][number]>
  agents: Map<string, 'retired' | 'progress' | 'done'>
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Only the incremental reader can attest to a clean prefix. Missing scan
// metadata, malformed complete records and over-budget tails stay strict.
function hasBoundedPartialTail(projection: Record<string, unknown>): boolean {
  const { completeRecords, size, indexedBytes } = projection
  return completeRecords === true &&
    typeof size === 'number' && typeof indexedBytes === 'number' &&
    size > indexedBytes && size - indexedBytes <= HISTORY_RECORD_BYTES
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function parseTimestamp(value: string | undefined): number | undefined {
  if (!value) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function stringifyResult(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (value === undefined) return undefined
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

function normalizePersistedStatus(
  value: unknown,
): PersistedWorkflowTerminal['status'] | undefined {
  if (value === 'completed' || value === 'failed') return value
  if (value === 'killed' || value === 'stopped') return 'stopped'
  return undefined
}

function persistedNotification(entry: Record<string, unknown>) {
  const notification =
    entry.type === 'agentmates-task-notification' ||
    entry.type === LEGACY_PERSISTED_TAGS.taskNotificationEntryPrevious ||
    entry.type === LEGACY_PERSISTED_TAGS.taskNotificationEntry
  return notification && isObjectRecord(entry.taskNotification) ? entry.taskNotification : undefined
}

function workflowLaunchFromValue(
  value: unknown,
  context: { ownerAgentId?: string; timestamp?: string; toolUseId?: string },
  seen = new Set<unknown>(),
): PersistedWorkflowLaunch | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed.startsWith('{')) return null
    try {
      return workflowLaunchFromValue(JSON.parse(trimmed), context, seen)
    } catch {
      return null
    }
  }
  if (!isObjectRecord(value) || seen.has(value)) return null
  seen.add(value)

  const runId = nonEmptyString(value.runId) ?? nonEmptyString(value.workflowRunId)
  const taskId = nonEmptyString(value.taskId) ?? nonEmptyString(value.task_id)
  const taskType = nonEmptyString(value.taskType) ?? nonEmptyString(value.task_type)
  const status = nonEmptyString(value.status)
  if (
    runId && /^wf_[a-z0-9_-]+$/i.test(runId) &&
    taskId &&
    (taskType === 'local_workflow' || status === 'async_launched')
  ) {
    return {
      runId,
      taskId,
      ...(context.toolUseId ? { toolUseId: context.toolUseId } : {}),
      workflowName: nonEmptyString(value.workflowName) ?? 'workflow',
      ...(context.ownerAgentId ? { ownerAgentId: context.ownerAgentId } : {}),
      ...(context.timestamp ? { timestamp: context.timestamp } : {}),
    }
  }

  for (const nested of Object.values(value)) {
    const launch = workflowLaunchFromValue(nested, context, seen)
    if (launch) return launch
  }
  return null
}

function xmlValue(text: string, tag: string): string | undefined {
  const match = text.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'))
  return match?.[1]?.trim() || undefined
}

function decodeXml(value: string | undefined): string | undefined {
  return value
    ?.replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

function stringsInValue(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(stringsInValue)
  if (!isObjectRecord(value)) return []
  return Object.values(value).flatMap(stringsInValue)
}

// These names are consumed by the desktop before a prompt reaches the CLI.
// Saving one would succeed on disk but the advertised `/<name>` entry could
// never invoke the workflow in a new desktop session.
const DESKTOP_RESERVED_WORKFLOW_NAMES = new Set([
  'mcp',
  'skills',
  'save-workflow',
  'help',
  'status',
  'cost',
  'context',
  'config',
  'plugin',
  'plugins',
  'settings',
  'memory',
  'doctor',
  'model',
])

async function workflowEntries(dir: string): Promise<string[]> {
  if (isMobileSidecar() && await canonicalizeExistingFilesystemPath(dir) !== dir) return []
  return fs.readdir(dir).catch(() => [])
}

async function runScriptPath(dir: string, runId: string) {
  const scripts = path.join(dir, 'workflows')
  const matches = (await workflowEntries(scripts)).filter(name => name.endsWith('.' + runId + '.js'))
  return matches.length === 1 ? path.join(scripts, matches[0]!) : null
}

function matchesWorkflowInput(
  input: Record<string, unknown>,
  copy: WorkflowDefinition,
  runId: string,
  rootLaunched: boolean,
): boolean {
  const resume = input.resumeFromRunId !== undefined
  if (resume && (!rootLaunched || input.resumeFromRunId !== runId)) return false
  // Follow WorkflowTool's precedence. Only a verified resume can refer to
  // the session's executed copy by path.
  if (input.scriptPath) return resume && input.scriptPath === copy.filePath
  if (input.name) return typeof input.name === 'string' && input.name.split(':').at(-1) === copy.name
  return input.script === copy.script
}

// History can display legacy XML and orphaned receipts. Saving a command
// requires the root invocation, its matching launch and a completed SDK receipt.
async function verifyRootAttempt(
  session: MobileWorkflowSession,
  launch: PersistedWorkflowLaunch,
  copy: WorkflowDefinition,
  signal: AbortSignal,
) {
  const { runId, taskId, toolUseId, workflowName } = launch
  const transcriptDir = path.join(session.dir, 'subagents', 'workflows', runId)
  const calls = new Map<string, string>()
  let rootLaunched = false
  let matched = false
  let completed = false
  const scan = await withHistoryReadBudget(signal, () => streamBoundedHistory(session.filePath, entry => {
    if (entry.isSidechain || entry.agentId !== undefined || entry.ownerAgentId !== undefined) return
    const receipt = persistedNotification(entry)
    if (
      receipt && entry.isMeta === true && receipt.taskId === taskId &&
      receipt.workflowRunId === runId && receipt.toolUseId === toolUseId &&
      receipt.ownerAgentId === undefined && (entry.sessionId === undefined || entry.sessionId === session.sessionId)
    ) {
      if (receipt.status !== 'completed') throw ApiError.conflict('Workflow did not complete')
      completed = true
      return
    }
    const message = entry.message
    if (entry.sessionId !== session.sessionId || entry.cwd !== session.cwd ||
        !isObjectRecord(message) || !Array.isArray(message.content)) return
    const uuid = nonEmptyString(entry.uuid)
    if (entry.type === 'assistant' && message.role === 'assistant' && uuid) {
      for (const block of message.content) {
        if (block?.type !== 'tool_use' || block.name !== WORKFLOW_TOOL_NAME ||
            !nonEmptyString(block.id) || !isObjectRecord(block.input)) continue
        if (matchesWorkflowInput(block.input, copy, runId, rootLaunched)) calls.set(block.id, uuid)
      }
      return
    }
    const output = entry.toolUseResult
    if (
      entry.type !== 'user' || message.role !== 'user' || !isObjectRecord(output) ||
      output.status !== 'async_launched' || output.taskType !== 'local_workflow' ||
      output.runId !== runId || output.workflowName !== workflowName || !nonEmptyString(output.taskId) ||
      (output.summary !== undefined && output.summary !== copy.description) ||
      output.scriptPath !== copy.filePath || output.transcriptDir !== transcriptDir ||
      output.ownerAgentId !== undefined || !nonEmptyString(entry.sourceToolAssistantUUID)
    ) return
    for (const block of message.content) {
      if (block?.type !== 'tool_result' || block.is_error ||
          calls.get(block.tool_use_id) !== entry.sourceToolAssistantUUID) continue
      calls.delete(block.tool_use_id)
      rootLaunched = true
      matched = output.taskId === taskId && block.tool_use_id === toolUseId
    }
  }, signal), 'metadata')
  if (!matched || !completed || scan.omittedRecords || scan.nextOffset !== scan.scannedBytes) {
    throw ApiError.conflict('Missing or incomplete root workflow evidence')
  }
  return scan.sourceVersion
}

// The sidecar serves multiple projects. Read the selected CLI's settings
// without changing the original cwd or the process-wide settings cache.
async function mobileWorkflowsEnabled(cwd: string): Promise<boolean> {
  if (isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_WORKFLOWS)) return false
  let disabled = false
  let enabled = true
  for (const source of getEnabledSettingSources()) {
    if (source !== 'flagSettings' && source !== 'policySettings') {
      const file = getSettingsFilePathForSource(source, cwd)
      if (!file || !(await fs.lstat(file).catch(() => null))) continue
      if (!(await canReadWorkflowFile(file))) return false
    }
    const settings = getSettingsForSource(source, cwd)
    if (source === 'policySettings' && settings?.disableWorkflows) return false
    disabled = settings?.disableWorkflows ?? disabled
    enabled = settings?.enableWorkflows ?? enabled
  }
  return enabled && !disabled
}

class WorkflowService {
  private configDir(): string {
    return path.resolve(getClaudeConfigHomeDir())
  }

  private projectsDir(): string {
    return path.join(this.configDir(), 'projects')
  }

  private async definitions(cwd?: string): Promise<WorkflowDefinition[]> {
    if (isMobileSidecar()) {
      const project = await resolveMobileProject(cwd || undefined)
      this.assertEnabled(await mobileWorkflowsEnabled(project))
      return loadWorkflows(project)
    }
    this.assertEnabled()
    return loadWorkflows(cwd)
  }

  async listDefinitions(cwd?: string): Promise<WorkflowDefinitionSummary[]> {
    const workflows = await this.definitions(cwd)
    return workflows.map(workflow => ({
      name: workflow.name,
      description: workflow.description,
      whenToUse: workflow.whenToUse,
      source: workflow.source,
      phases: workflow.phases,
      filePath: workflow.filePath,
    }))
  }

  async getDefinition(
    name: string,
    cwd?: string,
  ): Promise<WorkflowDefinitionSummary> {
    const workflows = await this.definitions(cwd)
    const workflow = workflows.find(entry => entry.name === name)
    if (!workflow) throw ApiError.notFound(`Unknown workflow: ${name}`)
    return {
      name: workflow.name,
      description: workflow.description,
      whenToUse: workflow.whenToUse,
      source: workflow.source,
      phases: workflow.phases,
      filePath: workflow.filePath,
      script: workflow.script,
    }
  }

  /**
   * Parse and compile a script without running it.
   *
   * The desktop calls this before sending a run so a malformed script is
   * reported in the editor instead of coming back as a failed turn.
   */
  validate(script: string): {
    ok: boolean
    error?: string
    warnings?: string[]
    name?: string
    description?: string
    phases?: WorkflowPhaseMeta[]
  } {
    this.assertEnabled()
    const parsed = parseWorkflowScript(script)
    if ('error' in parsed) return { ok: false, error: parsed.error }
    const compiled = compileWorkflowScript(parsed.scriptBody)
    if (compiled.ok === false) return { ok: false, error: compiled.error }
    // A script can compile and still be guaranteed to throw on its first
    // Date.now()/Math.random(). Saying so here is the difference between a
    // squiggle in the editor and a failed run.
    const warnings = usesBannedNondeterminism(parsed.scriptBody)
      ? [
          'Date.now(), new Date() and Math.random() throw at run time — they would make a resume replay diverge.',
        ]
      : undefined
    return {
      ok: true,
      ...(warnings ? { warnings } : {}),
      name: parsed.meta.name,
      description: parsed.meta.description,
      phases: parsed.meta.phases,
    }
  }

  /** Save a script with the same path and symlink rules as CLI `/workflows`. */
  async saveDefinition(params: SaveDefinitionParams): Promise<{ name: string; filePath: string }> {
    this.assertEnabled()
    return this.writeDefinition(params)
  }

  async saveMobileRun(
    request: PhoneWorkflowSave,
    listCommands: (cwd: string) => Promise<{ name: string }[]>,
    signal: AbortSignal,
  ): Promise<{ name: string }> {
    signal.throwIfAborted()
    if (!isMobileSidecar()) throw ApiError.notFound('Workflow session unavailable')
    const { sessionId, runId, taskId, name, scope } = request
    const session = await this.mobileSession(sessionId)
    if (!session || session.lean) throw ApiError.notFound('Workflow session unavailable')
    const { cwd, dir, filePath } = session
    const version = await workflowFileVersion(filePath)
    const lifecycle = await this.readSessionWorkflowLifecycle(sessionId, [session], signal)
    const launch = lifecycle.launchesByRunId.get(runId)
    const terminal = resolveWorkflowTerminals(lifecycle).get(runId)
    if (
      !version || !launch?.toolUseId || launch.ownerAgentId || launch.taskId !== taskId ||
      terminal?.status !== 'completed' || terminal.ownerAgentId || terminal.taskId !== taskId
    ) {
      throw ApiError.conflict('Expected a completed root workflow')
    }
    const scriptPath = await runScriptPath(dir, runId)
    const scriptVersion = scriptPath && await workflowFileVersion(scriptPath)
    if (!scriptPath || !scriptVersion) throw ApiError.conflict('Missing or ambiguous workflow script')
    const copy = await loadWorkflowFromFile(scriptPath, 'inline')
    if (
      !copy || copy.name !== launch.workflowName ||
      path.basename(scriptPath) !== copy.name.slice(0, 64) + '.' + runId + '.js' ||
      await verifyRootAttempt(session, launch, copy, signal) !== version
    ) {
      throw ApiError.conflict('Workflow script or session changed')
    }
    const commands = await listCommands(cwd)
    signal.throwIfAborted()
    if (commands.some(command => command.name.toLowerCase() === name.toLowerCase())) {
      throw ApiError.conflict('Command name already exists')
    }
    await this.writeDefinition({ script: copy.script, name, scope, cwd }, async () => {
      const current = await this.mobileSession(sessionId)
      return current?.filePath === filePath && current.cwd === cwd && !current.lean &&
        await runScriptPath(dir, runId) === scriptPath &&
        await workflowFileVersion(scriptPath) === scriptVersion &&
        await workflowFileVersion(filePath) === version && !signal.aborted
    })
    return { name }
  }

  private async writeDefinition(params: SaveDefinitionParams, beforePublish?: () => Promise<boolean>) {
    const invalid = (message: string) => ApiError.badRequest(beforePublish ? 'Invalid workflow definition' : message)
    let script = params.script
    if (params.name !== undefined) {
      if (DESKTOP_RESERVED_WORKFLOW_NAMES.has(params.name.trim().toLowerCase())) {
        throw ApiError.badRequest(
          `Workflow name is reserved by the desktop: ${params.name}`,
        )
      }
      const renamed = renameWorkflowScript(script, params.name)
      if ('error' in renamed) throw invalid(renamed.error)
      script = renamed.script
    }

    const parsed = parseWorkflowScript(script)
    if ('error' in parsed) throw invalid(parsed.error)
    const compiled = compileWorkflowScript(parsed.scriptBody)
    if (compiled.ok === false) throw invalid(compiled.error)

    const saved = await saveWorkflowScript({
      script,
      scope: params.scope,
      cwd: params.cwd,
      beforePublish,
    })
    if ('error' in saved) {
      if (saved.conflict) throw ApiError.conflict(saved.error)
      throw invalid(saved.error)
    }
    return saved
  }

  async deleteDefinition(
    name: string,
    scope: WorkflowSaveScope,
    cwd?: string,
  ): Promise<void> {
    this.assertEnabled()
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
      throw ApiError.badRequest(`Invalid workflow name: ${name}`)
    }
    const dir =
      scope === 'project'
        ? resolveProjectWorkflowsDir(cwd ?? process.cwd())
        : path.join(this.configDir(), 'workflows')
    const filePath = path.join(dir, `${name}.js`)
    await this.assertNotSymlink(filePath)
    try {
      await fs.unlink(filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw ApiError.notFound(`No saved workflow at ${filePath}`)
      }
      throw error
    }
  }

  /**
   * Rebuild a session's workflow runs from what the CLI left on disk.
   *
   * The live progress stream only exists while a run is happening, so
   * reopening a finished session had nothing to show. Each agent's sidecar
   * metadata records the run and phase it belonged to and is written before
   * the agent starts, which makes it the durable record of a run's shape.
   * Runs from before that field existed still list their agents, ungrouped.
   */
  async reconstructSessionRuns(sessionId: string): Promise<ReconstructedRun[]> {
    const runs = await this.reconstructRuns(sessionId)
    for (const run of runs) {
      if (run.agents.length > WORKFLOW_MAX_PROGRESS_ROWS) {
        run.agents = run.agents.slice(-WORKFLOW_MAX_PROGRESS_ROWS)
      }
    }
    return runs
  }

  private async reconstructRuns(sessionId: string): Promise<ReconstructedRun[]> {
    if (!isMobileSidecar()) this.assertEnabled()
    const sessionDirs = await this.findSessionDirs(sessionId)
    const session = sessionDirs[0]
    if (!session) return []
    const [runs, lifecycle] = await Promise.all([
      this.listRunScripts(sessionDirs),
      this.readSessionWorkflowLifecycle(sessionId, sessionDirs),
    ])
    const terminals = resolveWorkflowTerminals(lifecycle)

    const byRunId = new Map<string, ReconstructedRun>()
    for (const run of runs) {
      byRunId.set(run.runId, {
        runId: run.runId,
        taskId: run.runId,
        workflowName: run.workflowName,
        status: 'running',
        startedAt: run.startedAt,
        updatedAt: run.startedAt,
        agents: [],
      })
    }
    for (const launch of lifecycle.launchesByRunId.values()) {
      const script = byRunId.get(launch.runId)
      const startedAt = parseTimestamp(launch.timestamp) ?? script?.startedAt ?? 0
      byRunId.set(launch.runId, {
        runId: launch.runId,
        taskId: launch.taskId,
        ...(launch.ownerAgentId ? { ownerAgentId: launch.ownerAgentId } : {}),
        workflowName: script?.workflowName ?? launch.workflowName,
        status: 'running',
        startedAt,
        updatedAt: startedAt,
        agents: [],
      })
    }
    if (byRunId.size === 0) return []

    // A stale sidecar can be touched after the replacement. Exclude it
    // before it can claim an owner or win a same-index mtime comparison.
    const journalAgents = new Map<string, WorkflowJournalState['agents']>()
    for (const run of [...runs, ...lifecycle.launchesByRunId.values()]) {
      if (journalAgents.has(run.runId)) continue
      journalAgents.set(run.runId, (await this.readJournal(sessionDirs, run)).agents)
    }
    const sidecarModifiedAtByAgent = new Map<string, number>()
    for (const { dir } of sessionDirs) {
      const subagentsDir = path.join(dir, 'subagents')
      await this.collectRunAgents(
        subagentsDir,
        byRunId,
        journalAgents,
        sidecarModifiedAtByAgent,
      )

      // Runs from before agents recorded their phase wrote their sidecars
      // into `subagents/workflows/<runId>/` instead. The directory name is
      // the only provenance they have, so those agents are recovered without
      // grouping rather than being dropped entirely.
      const legacyRoot = path.join(subagentsDir, 'workflows')
      for (const legacyRunId of await workflowEntries(legacyRoot)) {
        if (!byRunId.has(legacyRunId)) continue
        await this.collectRunAgents(
          path.join(legacyRoot, legacyRunId),
          byRunId,
          journalAgents,
          sidecarModifiedAtByAgent,
          legacyRunId,
        )
      }
    }

    // Resume reuses the run id and leaves old sidecars on disk. Once the new
    // attempt writes its first changed index, everything at or after that
    // boundary must come from the new attempt; otherwise an agent deleted from
    // the script survives as a stale tail. Older indices remain the cached
    // prefix and are intentionally retained.
    for (const run of byRunId.values()) {
      const launchedAt = parseTimestamp(
        lifecycle.launchesByRunId.get(run.runId)?.timestamp,
      )
      if (launchedAt === undefined) continue
      const firstCurrentIndex = run.agents.reduce((first, agent) => {
        const modifiedAt = sidecarModifiedAtByAgent.get(
          `${run.runId}:${agent.agentIndex}`,
        )
        return modifiedAt !== undefined && modifiedAt >= launchedAt
          ? Math.min(first, agent.agentIndex)
          : first
      }, Number.POSITIVE_INFINITY)
      if (!Number.isFinite(firstCurrentIndex)) continue
      run.agents = run.agents.filter(agent => {
        if (agent.agentIndex < firstCurrentIndex) return true
        return (
          sidecarModifiedAtByAgent.get(`${run.runId}:${agent.agentIndex}`) ??
          Number.NEGATIVE_INFINITY
        ) >= launchedAt
      })
    }

    for (const run of byRunId.values()) {
      const terminal = terminals.get(run.runId)
      const outcomes = new Map<number, WorkflowAgentEvent>()
      if (terminal && (!run.ownerAgentId || terminal.ownerAgentId === run.ownerAgentId)) {
        run.taskId = terminal.taskId
        if (terminal.ownerAgentId) run.ownerAgentId = terminal.ownerAgentId
        run.status = terminal.status
        const endedAt = parseTimestamp(terminal.timestamp)
        if (endedAt !== undefined) {
          run.updatedAt = endedAt
          run.endedAt = endedAt
        }
        if (terminal.result) run.result = terminal.result
        if (terminal.outputFile) {
          const progress = await this.readTaskOutputProgress(session, run, terminal)
          if (progress.some(row => row.type === 'workflow_agent')) {
            // Only the member's own receipt can override a journal fallback.
            // Settling unfinished rows below records the run outcome instead.
            for (const row of progress) {
              if (row.type !== 'workflow_agent') continue
              if (row.state === 'done' && !row.skipped) outcomes.set(row.index, row)
              if (row.state !== 'error') continue
              // Old snapshots can already contain settleWorkflowProgress's
              // synthetic errors. A bare skip in a completed run is explicit.
              const inferred = row.skipped ? terminal.status === 'stopped' : terminal.status === 'failed'
              if (!inferred || row.error || row.blocked) outcomes.set(row.index, row)
            }
            run.progress = settleWorkflowProgress(progress, terminal.status)
          }
        }
        if (terminal.status === 'failed' || terminal.status === 'stopped') {
          run.error = terminal.summary
        }
      }

      const journal = journalAgents.get(run.runId)!
      for (const agent of run.agents) {
        const outcome = outcomes.get(agent.agentIndex)
        if (outcome?.agentId === agent.agentId) {
          agent.state = outcome.state
          if (outcome.skipped) agent.skipped = true
          if (outcome.error) agent.error = outcome.error
          continue
        }
        const state = journal.get(agent.agentId)
        if (state === 'done') {
          agent.state = 'done'
          continue
        }
        if (run.status === 'running') {
          agent.state = state === 'progress' ? 'progress' : 'start'
          continue
        }
        if (run.status === 'completed') {
          // A caught agent failure or explicit skip can leave `started`
          // without `result` while the workflow itself still completes. The
          // optional task output is the only exact per-agent record; without
          // it, do not fabricate an error that the terminal transition denies.
          agent.state = 'done'
          agent.skipped = true
          continue
        }
        agent.state = 'error'
        if (run.status === 'stopped') agent.skipped = true
      }
      run.agents.sort((a, b) => a.agentIndex - b.agentIndex)
    }
    // A workflow can fail before its first agent is spawned. Its persisted
    // launch and terminal transition are still a real run, not a phantom.
    return [...byRunId.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
  }

  async getAgentRunState(
    sessionId: string,
    agentId: string,
  ): Promise<{
    run: ReconstructedRun
    agent: ReconstructedRun['agents'][number]
  } | null> {
    // Direct transcript lookups can address an agent outside the canvas window.
    const runs = await this.reconstructRuns(sessionId)
    for (const run of runs) {
      const agent = run.agents.find(candidate => candidate.agentId === agentId)
      if (agent) return { run, agent }
    }
    return null
  }

  /**
   * Recover the exact final progress snapshot written by LocalWorkflowTask.
   *
   * Sidecars are the compatibility fallback, but cannot say whether an agent
   * was replayed from the journal. The task notification points at the output
   * JSON that already contains that fact. Only regular task output files for
   * this exact session/task are accepted; transcript paths are user-owned.
   */
  private async readTaskOutputProgress(
    session: SessionDir,
    run: ReconstructedRun,
    notification: PersistedWorkflowTerminal,
  ): Promise<WorkflowProgressEvent[]> {
    if (!notification.outputFile) return []
    const { sessionId } = session
    const root = path.resolve(getClaudeTempDir())
    const candidate = path.resolve(notification.outputFile)
    if (!isExpectedTaskOutputPath(candidate, root, sessionId, notification.taskId)) {
      return []
    }
    const mobile = isMobileSidecar()
    if (mobile) {
      const project = path.basename(path.dirname(session.dir))
      if (candidate !== path.join(root, project, sessionId, 'tasks', notification.taskId + '.output')) return []
    }

    let handle: Awaited<ReturnType<typeof fs.open>> | undefined
    try {
      const realPath = await fs.realpath(candidate)
      if (mobile && realPath !== candidate) return []
      if (!isExpectedTaskOutputPath(realPath, root, sessionId, notification.taskId)) {
        return []
      }
      const stats = await fs.lstat(candidate)
      if (!stats.isFile() || stats.isSymbolicLink()) return []
      handle = await fs.open(
        candidate,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
      )
      const openedStats = await handle.stat()
      if (mobile && openedStats.nlink !== 1) return []
      if (!openedStats.isFile() || openedStats.size > 8 * 1024 * 1024) return []
      const parsed = JSON.parse(await handle.readFile('utf8')) as unknown
      if (!isRecord(parsed) || parsed.workflowRunId !== run.runId) return []
      return sanitizeWorkflowProgress(parsed.workflowProgress, run.agents)
    } catch {
      return []
    } finally {
      await handle?.close().catch(() => {})
    }
  }

  /**
   * Add every workflow agent sidecar in `dir` to the run it belongs to.
   *
   * `fallbackRunId` covers legacy layouts where provenance came from the
   * directory rather than the metadata; those agents land in phase 0 because
   * their phase was never recorded anywhere.
   */
  private async collectRunAgents(
    dir: string,
    byRunId: Map<string, ReconstructedRun>,
    journalAgents: Map<string, WorkflowJournalState['agents']>,
    sidecarModifiedAtByAgent: Map<string, number>,
    fallbackRunId?: string,
  ): Promise<void> {
    let fallbackIndex = 0
    for (const entry of await workflowEntries(dir)) {
      if (!entry.endsWith('.meta.json')) continue
      let meta: {
        agentType?: string
        description?: string
        ownerAgentId?: string
        workflow?: {
          runId: string
          name: string
          phaseIndex: number
          phaseTitle?: string
          agentIndex: number
        }
      }
      let modifiedAt: number
      try {
        const filePath = path.join(dir, entry)
        if (!(await canReadWorkflowFile(filePath))) continue
        const [raw, stats] = await Promise.all([
          fs.readFile(filePath, 'utf8'),
          fs.stat(filePath),
        ])
        meta = JSON.parse(raw)
        modifiedAt = stats.mtimeMs
      } catch {
        continue
      }
      const runId = meta.workflow?.runId ?? fallbackRunId
      if (!runId) continue
      const run = byRunId.get(runId)
      if (!run) continue
      const agentId = entry.replace(/^agent-/, '').replace(/\.meta\.json$/, '')
      if (journalAgents.get(runId)?.get(agentId) === 'retired') continue
      if (meta.ownerAgentId && run.ownerAgentId && run.ownerAgentId !== meta.ownerAgentId) continue
      if (meta.ownerAgentId && !run.ownerAgentId) {
        run.ownerAgentId = meta.ownerAgentId
      }
      if (run.agents.some(agent => agent.agentId === agentId)) continue
      fallbackIndex += 1
      const agentIndex = safeInteger(meta.workflow?.agentIndex) ?? fallbackIndex
      const agent: ReconstructedRun['agents'][number] = {
        agentId,
        label:
          meta.description ??
          `agent ${meta.workflow?.agentIndex ?? fallbackIndex}`,
        phaseIndex: meta.workflow?.phaseIndex ?? 0,
        ...(meta.workflow?.phaseTitle
          ? { phaseTitle: meta.workflow.phaseTitle }
          : {}),
        agentIndex,
        state: 'start',
      }
      if (meta.workflow) {
        const sidecarKey = `${runId}:${agentIndex}`
        const existingIndex = run.agents.findIndex(
          existing => existing.agentIndex === agentIndex,
        )
        if (existingIndex !== -1) {
          const previousModifiedAt =
            sidecarModifiedAtByAgent.get(sidecarKey) ?? Number.NEGATIVE_INFINITY
          if (modifiedAt <= previousModifiedAt) continue
          run.agents[existingIndex] = agent
          sidecarModifiedAtByAgent.set(sidecarKey, modifiedAt)
          continue
        }
        sidecarModifiedAtByAgent.set(sidecarKey, modifiedAt)
      }
      run.agents.push(agent)
    }
  }

  private async listRunScripts(sessionDirs: SessionDir[], signal?: AbortSignal): Promise<WorkflowRunSummary[]> {
    const runs = new Map<string, WorkflowRunSummary>()
    for (const session of sessionDirs) {
      signal?.throwIfAborted()
      const sessionId = session.sessionId
      const dir = path.join(session.dir, 'workflows')
      for (const entry of await workflowEntries(dir)) {
        signal?.throwIfAborted()
        const match = RUN_SCRIPT_PATTERN.exec(entry)
        if (!match) continue
        const [, workflowName, runId] = match
        const scriptPath = path.join(dir, entry)
        let startedAt = 0
        try {
          const stats = await fs.lstat(scriptPath)
          if (!stats.isFile() || (isMobileSidecar() && stats.nlink !== 1)) continue
          startedAt = stats.mtimeMs
        } catch {
          continue
        }
        const key = JSON.stringify([sessionId, runId])
        const previous = runs.get(key)
        if (previous && previous.startedAt >= startedAt) continue
        runs.set(key, {
          runId: runId!,
          sessionId,
          workflowName: workflowName!,
          scriptPath,
          startedAt,
          completedAgents: 0,
          status: 'unknown',
        })
      }
    }

    return [...runs.values()].sort((a, b) => b.startedAt - a.startedAt)
  }

  /** Only read journals for unique scripts inside the requested history window. */
  async listRuns(options?: { sessionId?: string; limit?: number; signal?: AbortSignal }): Promise<WorkflowRunSummary[]> {
    this.assertEnabled()
    const signal = options?.signal
    signal?.throwIfAborted()
    const sessionDirs = await this.findSessionDirs(options?.sessionId, signal)
    const scripts = await this.listRunScripts(sessionDirs, signal)
    const runs = options?.limit ? scripts.slice(0, options.limit) : scripts
    for (const sessionId of new Set(runs.map(run => run.sessionId))) {
      const dirs = sessionDirs.filter(session => session.sessionId === sessionId)
      let terminals: Map<string, PersistedWorkflowTerminal> | undefined
      try {
        terminals = resolveWorkflowTerminals(await this.readSessionWorkflowLifecycle(sessionId, dirs, signal))
      } catch (error) {
        if (!(error instanceof ApiError && error.code === 'WORKFLOW_HISTORY_INCOMPLETE')) throw error
      }
      for (const run of runs.filter(candidate => candidate.sessionId === sessionId)) {
        signal?.throwIfAborted()
        if (terminals) run.status = terminals.get(run.runId)?.status ?? 'running'
        run.completedAgents = (await this.readJournal(dirs, run, false, signal)).results.size
      }
    }
    signal?.throwIfAborted()
    return runs
  }

  async getRun(sessionId: string, runId: string): Promise<WorkflowRunDetail> {
    this.assertEnabled()
    const dirs = await this.findSessionDirs(sessionId)
    const runs = await this.listRunScripts(dirs)
    const summary = runs.find(run => run.runId === runId)
    if (!summary) throw ApiError.notFound(`Unknown workflow run: ${runId}`)

    const script = await fs.readFile(summary.scriptPath, 'utf8')
    const parsed = parseWorkflowScript(script)
    const lifecycle = await this.readSessionWorkflowLifecycle(sessionId, dirs)
    const journal = await this.readJournal(dirs, summary, true)
    const agents = [...journal.results.values()]
    // A pending transcript line can change the run status, but cannot
    // invalidate a result already confirmed by this run's own journal.
    summary.status = lifecycle.partialTail && agents.some(agent => agent.result !== undefined)
      ? 'unknown'
      : resolveWorkflowTerminals(lifecycle).get(runId)?.status ?? 'running'
    summary.completedAgents = agents.length

    return {
      ...summary,
      script,
      description: 'error' in parsed ? undefined : parsed.meta.description,
      phases: 'error' in parsed ? undefined : parsed.meta.phases,
      agents,
    }
  }

  // Follow the same transcript as resume, including legacy sessions that
  // record the working directory on a user message.
  private async mobileSession(sessionId: string): Promise<MobileWorkflowSession | null> {
    const found = await sessionService.findSessionFile(sessionId)
    if (!found || !(await canReadWorkflowFile(found.filePath))) return null
    const info = await sessionService.getSessionLaunchInfo(sessionId)
    if (!info || info.filePath !== found.filePath ||
        !(await sessionService.matchesMobileSessionProject(info, info.workDir))) return null
    this.assertEnabled(await mobileWorkflowsEnabled(info.workDir))
    return {
      sessionId, dir: path.join(path.dirname(info.filePath), sessionId),
      filePath: info.filePath, cwd: info.workDir, lean: info.agentProfile === 'lean',
    }
  }

  /** Session artifact directories, including transcript-only workflow runs. */
  private async findSessionDirs(
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<Array<{ sessionId: string; dir: string }>> {
    if (isMobileSidecar()) {
      const session = sessionId && await this.mobileSession(sessionId)
      return session ? [session] : []
    }
    const projectsDir = this.projectsDir()
    let projects: string[]
    try {
      projects = await fs.readdir(projectsDir)
    } catch {
      return []
    }

    const found = new Map<string, { sessionId: string; dir: string }>()
    for (const project of projects) {
      signal?.throwIfAborted()
      const projectPath = path.join(projectsDir, project)
      let entries: string[]
      try {
        entries = await fs.readdir(projectPath)
      } catch {
        continue
      }

      const candidates = sessionId
        ? entries.some(entry => entry === sessionId || entry === `${sessionId}.jsonl`)
          ? [sessionId]
          : []
        : [...new Set(entries.flatMap((entry) => (
            entry.endsWith('.jsonl') ? [entry.slice(0, -'.jsonl'.length)] : [entry]
          )))]
      for (const candidate of candidates) {
        signal?.throwIfAborted()
        const dir = path.join(projectPath, candidate)
        const transcriptPath = path.join(projectPath, `${candidate}.jsonl`)
        const hasArtifacts = await fs.stat(dir).then(stat => stat.isDirectory()).catch(() => false)
        const hasTranscript = await fs.stat(transcriptPath).then(stat => stat.isFile()).catch(() => false)
        if (!hasArtifacts && !hasTranscript) continue
        found.set(`${project}\0${candidate}`, { sessionId: candidate, dir })
      }
    }
    return [...found.values()]
  }

  private async readSessionWorkflowLifecycle(
    sessionId: string,
    sessionDirs: Array<{ sessionId: string; dir: string }>,
    signal?: AbortSignal,
  ): Promise<PersistedWorkflowLifecycle> {
    const lifecycle: PersistedWorkflowLifecycle = {
      launchesByRunId: new Map(),
      terminals: [],
    }
    const files: Array<{ filePath: string; ownerAgentId?: string; modifiedAt: number }> = []

    for (const session of sessionDirs) {
      const projectDir = path.dirname(session.dir)
      files.push({
        filePath: path.join(projectDir, `${sessionId}.jsonl`),
        modifiedAt: 0,
      })
      const subagentsDir = path.join(session.dir, 'subagents')
      const entries = await workflowEntries(subagentsDir)
      for (const entry of entries.filter(name => /^agent-.+\.jsonl$/.test(name))) {
        signal?.throwIfAborted()
        const filePath = path.join(subagentsDir, entry)
        const modifiedAt = await fs.stat(filePath).then(stat => stat.mtimeMs).catch(() => 0)
        files.push({
          filePath,
          ownerAgentId: entry.replace(/^agent-/, '').replace(/\.jsonl$/, ''),
          modifiedAt,
        })
      }
    }

    const seenPaths = new Set<string>()
    let evidenceBytes = 0
    let evidenceRecords = 0
    for (const file of files.sort((left, right) => left.modifiedAt - right.modifiedAt)) {
      if (seenPaths.has(file.filePath) || !(await canReadWorkflowFile(file.filePath))) continue
      seenPaths.add(file.filePath)
      let projection
      try {
        projection = await readWorkflowTranscriptProjection(file.filePath, signal)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (!projection.complete) {
        if (!hasBoundedPartialTail(projection)) {
          throw new ApiError(503, 'Workflow history exceeds the bounded reconstruction budget', 'WORKFLOW_HISTORY_INCOMPLETE')
        }
        lifecycle.partialTail = true
      }
      for (const entry of projection.messages) {
        evidenceBytes += Buffer.byteLength(JSON.stringify(entry))
        if (++evidenceRecords > 10_000 || evidenceBytes > 3 * 1024 * 1024) {
          throw new ApiError(503, 'Workflow history exceeds the bounded reconstruction budget', 'WORKFLOW_HISTORY_INCOMPLETE')
        }
        this.collectWorkflowLifecycleEntry(entry, file.ownerAgentId, lifecycle)
      }
    }
    return lifecycle
  }

  private collectWorkflowLifecycleEntry(
    entry: Record<string, unknown>,
    transcriptOwnerAgentId: string | undefined,
    lifecycle: PersistedWorkflowLifecycle,
  ): void {
    const timestamp = nonEmptyString(entry.timestamp)
    const message = isObjectRecord(entry.message) ? entry.message : undefined
    const blocks = Array.isArray(message?.content) ? message.content : []
    const results = blocks.filter(block => isObjectRecord(block) && block.type === 'tool_result')
    const context = { ownerAgentId: transcriptOwnerAgentId, timestamp }
    const structured = workflowLaunchFromValue(entry.toolUseResult, {
      ...context,
      toolUseId: results.length === 1 ? nonEmptyString(results[0]?.tool_use_id) : undefined,
    })
    const launches = structured ? [structured] : []
    // A single tool_result echoes the structured launch and can carry stale
    // text. Legacy records and batches still need their individual tool ids.
    if (!structured || results.length > 1) {
      for (const block of results) {
        const launch = workflowLaunchFromValue(block.content, {
          ...context,
          toolUseId: nonEmptyString(block.tool_use_id),
        })
        if (launch) launches.push(launch)
      }
    }
    for (const launch of launches) {
      const existing = lifecycle.launchesByRunId.get(launch.runId)
      const existingAt = parseTimestamp(existing?.timestamp) ?? Number.NEGATIVE_INFINITY
      const launchAt = parseTimestamp(launch.timestamp) ?? Number.NEGATIVE_INFINITY
      if (!existing || launchAt > existingAt ||
          (launchAt === existingAt && launch.ownerAgentId === existing.ownerAgentId &&
            (launch.taskId !== existing.taskId || !existing.toolUseId ||
              (launch.toolUseId && launch.toolUseId !== existing.toolUseId)))) {
        lifecycle.launchesByRunId.set(launch.runId, launch)
      }
    }

    const persisted = persistedNotification(entry)
    if (persisted) {
      const status = normalizePersistedStatus(persisted.status)
      const taskId = nonEmptyString(persisted.taskId)
      if (status && taskId) {
        lifecycle.terminals.push({
          taskId,
          workflowRunId: nonEmptyString(persisted.workflowRunId),
          ...(nonEmptyString(persisted.toolUseId)
            ? { toolUseId: nonEmptyString(persisted.toolUseId) }
            : {}),
          ...(nonEmptyString(persisted.ownerAgentId) ?? transcriptOwnerAgentId
            ? { ownerAgentId: nonEmptyString(persisted.ownerAgentId) ?? transcriptOwnerAgentId }
            : {}),
          status,
          ...(nonEmptyString(persisted.summary) ? { summary: nonEmptyString(persisted.summary) } : {}),
          ...(stringifyResult(persisted.result) ? { result: stringifyResult(persisted.result) } : {}),
          ...(nonEmptyString(persisted.outputFile)
            ? { outputFile: nonEmptyString(persisted.outputFile) }
            : {}),
          ...(nonEmptyString(persisted.timestamp) ?? timestamp
            ? { timestamp: nonEmptyString(persisted.timestamp) ?? timestamp }
            : {}),
        })
      }
    }

    let content = message?.role === 'assistant' ? undefined : message?.content
    if (entry.type === 'queue-operation') content = entry.content
    if (entry.type === 'attachment' && isObjectRecord(entry.attachment) &&
        entry.attachment.type === 'queued_command' && entry.attachment.commandMode !== 'prompt') {
      content = entry.attachment.prompt
    }
    for (const text of stringsInValue(content).flatMap(value =>
      value.match(/<task-notification>[\s\S]*?<\/task-notification>/g) ?? [])) {
      const status = normalizePersistedStatus(xmlValue(text, 'status'))
      const taskId = xmlValue(text, 'task-id')
      if (!status || !taskId) continue
      const ownerAgentId = xmlValue(text, 'owner-agent-id') ?? transcriptOwnerAgentId
      lifecycle.terminals.push({
        taskId,
        workflowRunId: xmlValue(text, 'workflow-run-id'),
        ...(xmlValue(text, 'tool-use-id') ? { toolUseId: xmlValue(text, 'tool-use-id') } : {}),
        ...(ownerAgentId ? { ownerAgentId } : {}),
        status,
        ...(decodeXml(xmlValue(text, 'summary')) ? { summary: decodeXml(xmlValue(text, 'summary')) } : {}),
        ...(decodeXml(xmlValue(text, 'result')) ? { result: decodeXml(xmlValue(text, 'result')) } : {}),
        ...(decodeXml(xmlValue(text, 'output-file'))
          ? { outputFile: decodeXml(xmlValue(text, 'output-file')) }
          : {}),
        ...(timestamp ? { timestamp } : {}),
      })
    }
  }

  private async readJournal(
    sessions: SessionDir[],
    { runId, scriptPath }: { runId: string; scriptPath?: string },
    includeValues = false,
    signal?: AbortSignal,
  ): Promise<WorkflowJournalState> {
    const state: WorkflowJournalState = {
      results: new Map(),
      agents: new Map(),
    }
    // Fold the stream with the execution reader's attempt and suffix rules.
    // Only digests, agent ids and explicitly requested values reach the caller.
    const digestKey = (key: string) => createHash('sha256').update(key).digest('hex')
    // Legacy markers count toward history, but must not consume a pending
    // start or displace a confirmed value for the same attempt.
    const recorded = new WorkflowJournalReducer(digestKey)
    const confirmed = new WorkflowJournalReducer(digestKey)
    // Append order is local to one file. Prefer the selected script's
    // directory and look for a relocated journal only if the file is absent.
    const scriptDir = scriptPath && path.dirname(path.dirname(scriptPath))
    const origin = sessions.find(session => session.dir === scriptDir)
    const candidates = origin && sessions.length > 1
      ? [origin, ...sessions.filter(session => session !== origin)]
      : sessions
    for (const session of candidates) {
      const journalPath = path.join(session.dir, 'subagents', 'workflows', runId, 'journal.jsonl')
      signal?.throwIfAborted()
      if (!(await canReadWorkflowFile(journalPath))) continue
      const stream = createReadStream(journalPath, { encoding: 'utf8', signal })
      const lines = createInterface({ input: stream, crlfDelay: Infinity })
      try {
        for await (const line of lines) {
          signal?.throwIfAborted()
          let entry: unknown
          try {
            entry = JSON.parse(line)
          } catch {
            // A partially written tail does not invalidate earlier transitions.
            continue
          }
          if (!isObjectRecord(entry)) continue
          if (entry.type !== 'started' && entry.type !== 'result') continue
          const agentId = nonEmptyString(entry.agentId)
          if (!agentId) continue
          const { type, key } = entry
          if (key == null) {
            // Early sidecars can have an id-only receipt and no cache key.
            if (state.agents.get(agentId) === 'retired') continue
            if (type === 'result') state.agents.set(agentId, 'done')
            else if (!state.agents.has(agentId)) state.agents.set(agentId, 'progress')
            continue
          }
          if (typeof key !== 'string' || !key.trim()) continue
          state.agents.set(agentId, 'retired')
          if (type === 'started') {
            recorded.add({ type, key, agentId })
            confirmed.add({ type, key, agentId })
          } else {
            recorded.add({ type, key, agentId, result: undefined })
            if (Object.hasOwn(entry, 'result')) {
              confirmed.add({ type, key, agentId, result: includeValues ? entry.result : undefined })
            }
          }
        }
        break
      } catch (error) {
        signal?.throwIfAborted()
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      } finally {
        lines.close()
        stream.destroy()
      }
    }
    signal?.throwIfAborted()
    const { chain, results, started, invalidated } = confirmed.snapshot()
    const legacy = recorded.snapshot()
    for (const [key, ids] of started) {
      if (invalidated?.has(key)) continue
      for (const id of ids) state.agents.set(id, 'progress')
    }
    // Opaque legacy keys have no chain and keep their original display order.
    const ordered = new Set([
      ...(legacy.chain ?? []), ...(chain ?? []), ...legacy.results.keys(), ...results.keys(),
    ])
    for (const digest of ordered) {
      if (invalidated?.has(digest)) continue
      const current = results.get(digest) ?? legacy.results.get(digest)
      if (!current) continue
      state.agents.set(current.agentId, 'done')
      state.results.set(digest, { key: digest.slice(0, 12), ...current })
    }
    return state
  }

  private async assertNotSymlink(filePath: string): Promise<void> {
    try {
      const stats = await fs.lstat(filePath)
      if (stats.isSymbolicLink()) {
        throw ApiError.badRequest(
          `Refusing to write through a symlink: ${filePath}`,
        )
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
  }

  private assertEnabled(enabled = areWorkflowsEnabled()): void {
    if (!enabled) {
      throw new ApiError(
        403,
        'Dynamic workflows are disabled (`disableWorkflows`).',
        'WORKFLOWS_DISABLED',
      )
    }
  }
}

// Match the launch and terminal from the same bounded transcript projection.
// An older attempt may finish after its replacement already started.
function resolveWorkflowTerminals(lifecycle: PersistedWorkflowLifecycle): Map<string, PersistedWorkflowTerminal> {
  if (lifecycle.partialTail) {
    throw new ApiError(503, 'Workflow history has an unfinished record', 'WORKFLOW_HISTORY_INCOMPLETE')
  }
  const byTask = new Map<string, PersistedWorkflowLaunch[]>()
  const taskKey = (item: { taskId: string; ownerAgentId?: string }) =>
    JSON.stringify([item.ownerAgentId ?? null, item.taskId])
  for (const launch of lifecycle.launchesByRunId.values()) {
    const key = taskKey(launch)
    const attempts = byTask.get(key) ?? []
    attempts.push(launch)
    byTask.set(key, attempts)
  }

  const resolved = new Map<string, PersistedWorkflowTerminal>()
  const unlaunched = new Map<string, Set<string>>()
  const ambiguousOwners = new Set<string>()
  const terminals = [...lifecycle.terminals].sort((left, right) =>
    (parseTimestamp(left.timestamp) ?? 0) - (parseTimestamp(right.timestamp) ?? 0))
  for (const terminal of terminals) {
    const key = taskKey(terminal)
    const runId = terminal.workflowRunId
    if (runId && !lifecycle.launchesByRunId.has(runId)) {
      // A compacted transcript can retain the receipt and script but lose
      // the tool result. Pick the newest distinct task, never a late repeat.
      const seen = unlaunched.get(runId) ?? new Set<string>()
      if (seen.has(key)) continue
      if (seen.size && resolved.get(runId)?.ownerAgentId !== terminal.ownerAgentId) {
        ambiguousOwners.add(runId)
      }
      seen.add(key)
      unlaunched.set(runId, seen)
      resolved.set(runId, terminal)
      continue
    }
    const endedAt = parseTimestamp(terminal.timestamp)
    const matches = (byTask.get(key) ?? []).filter(launch => {
      if (runId && launch.runId !== runId) return false
      if (launch.toolUseId && terminal.toolUseId && launch.toolUseId !== terminal.toolUseId) return false
      const startedAt = parseTimestamp(launch.timestamp)
      return startedAt === undefined || endedAt === undefined || endedAt >= startedAt
    })
    if (matches.length > 1) {
      // An unmarked legacy notification needs a unique time window.
      if (endedAt === undefined || matches.some(item => parseTimestamp(item.timestamp) === undefined)) continue
      matches.sort((a, b) => parseTimestamp(b.timestamp)! - parseTimestamp(a.timestamp)!)
      if (parseTimestamp(matches[0]?.timestamp) === parseTimestamp(matches[1]?.timestamp)) continue
    }
    const match = matches[0]
    if (!match) continue
    const previous = resolved.get(match.runId)
    if (!previous) resolved.set(match.runId, terminal)
    else if (previous.status === terminal.status && !previous.outputFile && terminal.outputFile) {
      previous.outputFile = terminal.outputFile
    }
  }
  for (const id of ambiguousOwners) resolved.delete(id)
  return resolved
}

function isExpectedTaskOutputPath(
  candidate: string,
  root: string,
  sessionId: string,
  taskId: string,
): boolean {
  const relative = path.relative(root, candidate)
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return false
  }
  if (path.basename(taskId) !== taskId) return false
  return (
    path.basename(candidate) === `${taskId}.output` &&
    path.basename(path.dirname(candidate)) === 'tasks' &&
    path.basename(path.dirname(path.dirname(candidate))) === sessionId
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function safeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

function sanitizeWorkflowProgress(
  value: unknown,
  agents: ReconstructedRun['agents'],
): WorkflowProgressEvent[] {
  if (!Array.isArray(value)) return []
  const events = new Map<string, WorkflowProgressEvent>()
  const members = new Map(agents.map(agent => [agent.agentIndex, agent.agentId]))

  for (const raw of value) {
    if (!isRecord(raw)) continue
    const index = safeInteger(raw.index)
    if (index === undefined) continue

    if (raw.type === 'workflow_phase' && typeof raw.title === 'string') {
      events.set(`workflow_phase:${index}`, {
        type: 'workflow_phase',
        index,
        title: raw.title,
        ...(raw.kind === 'meta' || raw.kind === 'script' ? { kind: raw.kind } : {}),
      })
      continue
    }

    if (
      raw.type !== 'workflow_agent' ||
      typeof raw.label !== 'string' ||
      (raw.state !== 'start' &&
        raw.state !== 'progress' &&
        raw.state !== 'done' &&
        raw.state !== 'error')
    ) {
      continue
    }
    const key = `workflow_agent:${index}`
    const previous = events.get(key)
    if (previous?.type === 'workflow_agent') {
      // A resumed step can reuse the index. Resolve conflicting identities
      // against this attempt's surviving sidecar before comparing states.
      const member = members.get(index)
      if (member && previous.agentId && raw.agentId && previous.agentId !== raw.agentId) {
        if (raw.agentId !== member) continue
      } else if (previous.state === 'done' || previous.state === 'error' ||
        (previous.state === 'progress' && raw.state === 'start')) continue
    }
    const event: Record<string, unknown> = {
      type: 'workflow_agent',
      index,
      label: raw.label,
      state: raw.state,
    }
    for (const key of AGENT_STRING_FIELDS) {
      if (typeof raw[key] === 'string') event[key] = raw[key]
    }
    for (const key of AGENT_NUMBER_FIELDS) {
      const number = safeInteger(raw[key])
      if (number !== undefined) event[key] = number
    }
    for (const key of AGENT_BOOLEAN_FIELDS) {
      if (typeof raw[key] === 'boolean') event[key] = raw[key]
    }
    if (raw.isolation === 'worktree' || raw.isolation === 'remote') {
      event.isolation = raw.isolation
    }
    events.set(key, event as WorkflowAgentEvent)
  }

  return [...events.values()].slice(-WORKFLOW_MAX_PROGRESS_ROWS)
}

const AGENT_STRING_FIELDS = [
  'phaseTitle',
  'agentType',
  'model',
  'agentId',
  'error',
  'promptPreview',
  'resultPreview',
  'lastToolName',
] as const

const AGENT_NUMBER_FIELDS = [
  'phaseIndex',
  'queuedAt',
  'startedAt',
  'lastProgressAt',
  'durationMs',
  'tokens',
  'toolCalls',
] as const

const AGENT_BOOLEAN_FIELDS = ['cached', 'skipped', 'blocked'] as const

export const workflowService = new WorkflowService()
