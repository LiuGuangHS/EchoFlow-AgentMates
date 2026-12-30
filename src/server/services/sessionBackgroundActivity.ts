import { activeAgentTasks, activeNonAgentTasks } from '../ws/agentTaskState.js'
import type { MessageEntry, SessionTaskNotification } from './sessionService.js'
import * as fs from 'node:fs/promises'
import { constants } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import * as path from 'node:path'
import { getClaudeTempDir } from '../../utils/permissions/filesystem.js'
import { sanitizePath } from '../../utils/sessionStoragePortable.js'
import { ApiError } from '../middleware/errorHandler.js'
import { HISTORY_SEMANTIC_RECORD_BYTES, streamBoundedHistory, withHistoryReadBudget } from './boundedSessionHistory.js'

export type SessionBackgroundTask = {
  taskId: string
  toolUseId?: string
  taskType?: string
  description?: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  stopping?: boolean
  summary?: string
  result?: string
  outputFile?: string
  startedAt?: string
}

/** Runtime ownership decides what is running; history only supplies its display metadata. */
export function projectSessionBackgroundActivity(sessionId: string, messages: MessageEntry[], notifications: SessionTaskNotification[]) {
  const tasks = new Map<string, SessionBackgroundTask>()
  for (const notice of notifications) {
    if (notice.ownerAgentId) continue
    tasks.set(notice.taskId, { taskId: notice.taskId, toolUseId: notice.toolUseId, status: notice.status, summary: notice.summary, result: notice.result, outputFile: notice.outputFile })
  }
  for (const task of [...(activeAgentTasks.get(sessionId)?.values() ?? []), ...(activeNonAgentTasks.get(sessionId)?.values() ?? [])]) {
    if (task.ownerAgentId || task.taskType === 'in_process_teammate') continue
    tasks.set(task.taskId, { ...tasks.get(task.taskId), taskId: task.taskId, toolUseId: task.toolUseId, taskType: task.taskType, description: task.description, status: task.localStopConfirmed ? 'stopped' : 'running', stopping: task.stopRequested })
  }
  const tools = indexBackgroundTools(messages)
  return [...tasks.values()].map(task => {
    const history = task.toolUseId ? tools.get(task.toolUseId) : undefined
    const launch = history?.launches.get(task.taskId)
    // Runtime tasks can predate the receipt. Only an unambiguous call can
    // supply display metadata without a matching launch.
    const tool = launch?.tool ?? (history?.calls.size === 1 && !history.launches.size && !history.unmatched
      ? history.calls.values().next().value : undefined)
    const description = tool?.input.description ?? tool?.input.command
    return { ...task, taskType: task.taskType ?? (tool?.name === 'Agent' || tool?.name === 'Task' ? 'local_agent' : tool?.name === 'Bash' || tool?.name === 'PowerShell' ? 'local_bash' : undefined), description: task.description ?? (typeof description === 'string' ? description : undefined), startedAt: tool?.message.timestamp }
  })
}

export const MAX_BACKGROUND_OUTPUT_BYTES = 64 * 1024
export type SessionBackgroundOutput = {
  taskId: string
  state: 'available' | 'empty' | 'missing'
  text: string
  totalBytes: number
  truncated: boolean
  /** Exclusive byte boundary for the next older page. */
  startOffset?: number
}

function validateBefore(before?: number) {
  if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) {
    throw ApiError.badRequest('Invalid task output offset')
  }
}

const safeId = /^[A-Za-z0-9_-]{1,128}$/
const legacyBackgroundResult = /^Command (?:running in background|was manually backgrounded by user|exceeded[^\n]*?\band was moved to the background) with ID:\s*([A-Za-z0-9_-]+)(?:\.|$)/m
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const rootMessage = (message: MessageEntry) => !message.parentToolUseId && !message.isSidechain
const resultText = (content: unknown): string => typeof content === 'string' ? content : Array.isArray(content)
  ? content.filter((item: unknown) => record(item) && item.type === 'text' && typeof item.text === 'string').map((item: { text: string }) => item.text).join('\n') : ''
function resultLaunch(content: unknown, expectedId?: string) {
  for (const line of resultText(content).split(/\r?\n/)) {
    const taskId = legacyBackgroundResult.exec(line)?.[1]
    if (taskId && (expectedId === undefined || taskId === expectedId)) return { taskId, line }
  }
}

type ActivityTool = { message: MessageEntry; name: unknown; input: Record<string, unknown> }
type ToolHistory = {
  calls: Map<string, ActivityTool>
  pending: Set<string>
  unmatched: boolean
  launches: Map<string, { tool: ActivityTool; receipt: MessageEntry; content: unknown }>
}

/** Recovery and the visible page can both contain the same call. A tool id
 * alone only identifies a legacy receipt when exactly one call is pending. */
function indexBackgroundTools(messages: MessageEntry[], requestedTaskId?: string) {
  const tools = new Map<string, ToolHistory>()
  const seenResults = new Set<string>()
  function historyFor(id: string) {
    let history = tools.get(id)
    if (!history) {
      history = { calls: new Map(), pending: new Set(), unmatched: false, launches: new Map() }
      tools.set(id, history)
    }
    return history
  }

  for (const message of messages) {
    if (!rootMessage(message) || !Array.isArray(message.content)) continue
    if (message.type === 'assistant' || message.type === 'tool_use') {
      for (const block of message.content) {
        if (!record(block) || block.type !== 'tool_use' || typeof block.id !== 'string') continue
        const history = historyFor(block.id)
        const suffix = `:background:${block.id}`
        const issuer = message.id.endsWith(suffix) ? message.id.slice(0, -suffix.length) : message.id
        const tool = { message, name: block.name, input: record(block.input) ? block.input : {} }
        const previous = history.calls.get(issuer)
        if (previous) {
          // Prefer the full page input without reopening a settled call.
          if (message.id === issuer && previous.name === tool.name) previous.input = tool.input
        } else {
          history.calls.set(issuer, tool)
          history.pending.add(issuer)
        }
      }
      continue
    }
    if (message.type !== 'user' && message.type !== 'tool_result') continue
    if (seenResults.has(message.id)) continue
    seenResults.add(message.id)
    const results = message.content.filter((block: unknown) => record(block) && block.type === 'tool_result') as Record<string, unknown>[]
    const structured = record(message.toolUseResult) ? message.toolUseResult : undefined
    for (const block of results) {
      if (typeof block.tool_use_id !== 'string') continue
      const history = historyFor(block.tool_use_id)
      const issuer = message.sourceToolAssistantUUID ??
        (history.pending.size === 1 ? history.pending.values().next().value : undefined)
      if (!issuer || !history.pending.delete(issuer)) {
        // A missing issuer can be an off-page sibling of the only visible call.
        history.unmatched = true
        continue
      }
      const tool = history.calls.get(issuer)!
      if (block.is_error || (tool.name !== 'Bash' && tool.name !== 'PowerShell')) continue
      // Structured output belongs to the whole envelope, never one of several results.
      if (structured && results.length !== 1) continue
      const taskId = structured
        ? structured.backgroundTaskId ?? structured.background_task_id
        : tool.input.run_in_background === true ? resultLaunch(block.content, requestedTaskId)?.taskId : undefined
      if (typeof taskId === 'string' && taskId && !history.launches.has(taskId)) {
        history.launches.set(taskId, { tool, receipt: message, content: block.content })
      }
    }
  }
  return tools
}

/** A shell task must be evidenced by its own root tool_use/result pair, not a client path or a task notification. */
function shellTaskLocation(messages: MessageEntry[], taskId: string) {
  for (const [toolUseId, history] of indexBackgroundTools(messages, taskId)) {
    const launch = history.launches.get(taskId)
    if (!launch || typeof launch.tool.input.command !== 'string') continue
    const command = launch.tool.message
    const cwd = command.cwd
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) continue
    const launchLine = resultLaunch(launch.content, taskId)?.line
    const outputFile = launchLine?.split('Output is being written to: ')[1]?.replace(/\. In assistant mode,.*$/, '')
    return { cwd, toolUseId, command, receipt: launch.receipt, outputFile }
  }
}

/** Recovery intentionally removes tool-result bodies. Hydrate only the addressed
 * root result's launch metadata, bounded per record, without widening HTTP history. */
export async function readSessionBackgroundTaskOutputFromTranscript(
  sessionId: string,
  taskId: string,
  recovery: MessageEntry[],
  transcriptPath: string,
  signal?: AbortSignal,
  before?: number,
): Promise<SessionBackgroundOutput> {
  signal?.throwIfAborted()
  validateBefore(before)
  if (!safeId.test(sessionId) || !safeId.test(taskId)) throw ApiError.badRequest('Invalid session or task ID')
  const location = shellTaskLocation(recovery, taskId)
  if (!location) throw ApiError.notFound('Background shell task not found in this session')
  let selected: MessageEntry | undefined
  await withHistoryReadBudget(signal, async () => {
    await streamBoundedHistory(transcriptPath, raw => {
      if (raw.sessionId !== undefined && raw.sessionId !== sessionId) return
      if (typeof raw.uuid !== 'string' || raw.uuid !== location.receipt.id || raw.isSidechain || raw.parent_tool_use_id) return
      if ((raw.sourceToolAssistantUUID ?? undefined) !== location.receipt.sourceToolAssistantUUID) return
      const message = record(raw.message) ? raw.message : undefined
      if (message?.role !== 'user' || !Array.isArray(message.content)) return
      const results = message.content.filter(block => record(block) && block.type === 'tool_result') as Record<string, unknown>[]
      if (results.length !== 1 || results[0]?.tool_use_id !== location.toolUseId) return
      const result = results[0]!
      const line = resultLaunch(result.content, taskId)?.line
      if (line && line.length > 8192) return
      const structured = record(raw.toolUseResult) ? raw.toolUseResult : undefined
      selected = {
        id: raw.uuid, type: 'tool_result', timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : '',
        sourceToolAssistantUUID: location.receipt.sourceToolAssistantUUID,
        content: [{ type: 'tool_result', tool_use_id: location.toolUseId, is_error: result.is_error, content: line ?? '' }],
        ...(structured ? { toolUseResult: { backgroundTaskId: structured.backgroundTaskId ?? structured.background_task_id } } : {}),
      }
    }, signal, { maxRecordBytes: HISTORY_SEMANTIC_RECORD_BYTES })
  }, 'metadata')
  if (!selected) throw ApiError.notFound('Original background shell result is unavailable')
  return readSessionBackgroundTaskOutput(sessionId, taskId, [location.command, selected], signal, getClaudeTempDir(), before)
}

/** Read only this session's proven shell output. Never use diskOutput's process-global CLI session directory in the multi-session server. */
export async function readSessionBackgroundTaskOutput(
  sessionId: string,
  taskId: string,
  messages: MessageEntry[],
  signal?: AbortSignal,
  outputRoot = getClaudeTempDir(),
  before?: number,
): Promise<SessionBackgroundOutput> {
  signal?.throwIfAborted()
  validateBefore(before)
  if (!safeId.test(sessionId) || !safeId.test(taskId)) throw ApiError.badRequest('Invalid session or task ID')
  const location = shellTaskLocation(messages, taskId)
  if (!location) throw ApiError.notFound('Background shell task not found in this session')
  const empty = (state: 'missing' | 'empty'): SessionBackgroundOutput => ({ taskId, state, text: '', totalBytes: 0, truncated: false })
  const forbidden = () => new ApiError(403, 'Background task output is not a regular session-owned file', 'FORBIDDEN')
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined
  try {
    const root = await fs.realpath(outputRoot)
    // CLI task directories survive cwd changes. Prefer its own result's location,
    // but accept only the fixed task-file shape beneath the trusted temporary root.
    const candidate = location.outputFile ?? path.join(root, sanitizePath(location.cwd), sessionId, 'tasks', `${taskId}.output`)
    const relative = path.relative(root, candidate)
    const parts = relative.split(path.sep)
    if (!path.isAbsolute(candidate) || candidate.includes('\0') || path.isAbsolute(relative) || parts.length !== 4 || !parts[0] || parts[0] === '..' || parts[1] !== sessionId || parts[2] !== 'tasks' || parts[3] !== `${taskId}.output`) throw forbidden()
    // A symlink at any level below the trusted task root must not redirect this read.
    if (await fs.realpath(candidate) !== candidate) throw forbidden()
    const original = await fs.lstat(candidate)
    if (!original.isFile() || original.nlink !== 1) throw forbidden()
    signal?.throwIfAborted()
    handle = await fs.open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const opened = await handle.stat()
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== original.dev || opened.ino !== original.ino) throw forbidden()
    if (await fs.realpath(candidate) !== candidate) throw forbidden()
    const after = await fs.lstat(candidate)
    if (!after.isFile() || after.dev !== opened.dev || after.ino !== opened.ino) throw forbidden()
    signal?.throwIfAborted()
    const end = before ?? opened.size
    if (end > opened.size) throw ApiError.conflict('Task output changed')
    if (!end) return empty('empty')
    const offset = Math.max(0, end - MAX_BACKGROUND_OUTPUT_BYTES)
    const length = end - offset
    // Look one byte beyond a supplied cursor to reject an end inside a character.
    const buffer = Buffer.alloc(length + (end < opened.size ? 1 : 0))
    let read = 0
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, offset + read)
      signal?.throwIfAborted()
      if (!bytesRead) throw ApiError.conflict('Task output changed')
      read += bytesRead
    }
    if (end < opened.size && (buffer[length]! & 0xc0) === 0x80) {
      throw ApiError.badRequest('Offset splits a UTF-8 character')
    }
    // The older page owns the entire split code point. Never advance past the
    // page on malformed output, or a caller could loop on the same offset.
    let start = 0
    if (offset) while (start < 3 && (buffer[start]! & 0xc0) === 0x80) start++
    const startOffset = offset + start
    const page = buffer.subarray(start, length)
    const text = end === opened.size ? new StringDecoder('utf8').write(page) : page.toString('utf8')
    return {
      taskId, state: 'available', text, totalBytes: opened.size, truncated: startOffset > 0,
      ...(startOffset || before !== undefined ? { startOffset } : {}),
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (record(error) && error.code === 'ENOENT') return empty('missing')
    if (record(error) && ['ELOOP', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String(error.code))) throw forbidden()
    throw error
  } finally {
    await handle?.close()
  }
}
