import type { MobileActivity } from './dashboard'
import type { ScheduledRunNotice } from '../../../src/shared/taskSchedule'
import type { Preferences } from '../state/preferences'
import { isQuietTime } from '../state/preferences'
import { CURRENT_PUSH_CATEGORIES, LEGACY_PUSH_CATEGORY_ALIASES } from '../../../src/shared/brandCompatibility'

const SIMPLE_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode', 'ComputerUse'])
const FILE_EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'NotebookEdit'])
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead'])

/** 待决定事项的短标题（锁屏、灵动岛、通知共用一套口吻）。 */
export function decisionLabel(toolName?: string) {
  if (!toolName) return '需要你决定'
  if (toolName === 'Bash' || toolName === 'PowerShell') return '想运行命令'
  if (toolName === 'AskUserQuestion') return '在问你'
  if (toolName === 'ExitPlanMode') return '计划等你确认'
  if (toolName === 'ComputerUse') return '想操作电脑'
  if (FILE_EDIT_TOOLS.has(toolName)) return '想修改文件'
  if (toolName === 'Write') return '想写入文件'
  if (toolName === 'WebFetch' || toolName === 'WebSearch') return '想联网'
  if (READ_TOOLS.has(toolName)) return '想读取文件'
  return `想使用 ${toolName}`
}

/**
 * 通知正文：“想运行 {命令}”“在问你：{问题}”“计划写好了，等你确认”。
 * 服务端只为 Bash 投影命令、为提问投影题目，其他工具的 preview 是通用占位，不拼进正文。
 */
export function decisionText(toolName?: string, preview?: string) {
  const text = preview?.trim()
  if (toolName === 'Bash') return text ? `想运行 ${text}` : '想运行命令'
  if (toolName === 'AskUserQuestion')
    return text ? `在问你：${text}` : '在问你一个问题'
  if (toolName === 'ExitPlanMode') return '计划写好了，等你确认'
  if (toolName === 'ComputerUse') return '想操作电脑，等你允许'
  if (!toolName) return text || '需要你做决定'
  return `${decisionLabel(toolName)}，等你确认`
}

export const NOTIFICATION_COPY = {
  stalled: '超过 5 分钟没有进展，打开看看',
  failed: '出错停下了，打开查看原因',
  timeout: '运行超时，打开查看详情',
  completed: '完成了，打开查看结果',
} as const

export type NotificationEvent = {
  sessionId: string
  runId?: string
  requestId?: string
  requestInstanceId?: string
  kind: 'decision' | 'completed' | 'error'
  toolName?: string
  preview: string
  category: 'agentmatesTool' | 'agentmatesDecision' | 'agentmatesResult'
  key: string
}
export function normalizeNotificationCategory(category: string): NotificationEvent['category'] {
  return (LEGACY_PUSH_CATEGORY_ALIASES[category] ?? category) as NotificationEvent['category']
}

function validTime(value?: number): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0
}

function enteredFailure(before: MobileActivity | undefined, item: MobileActivity) {
  if (!before) return false
  // An entire turn can fit between two polls. Progress updates alone are not a new turn.
  if (validTime(before.startedAt) && validTime(item.startedAt) && before.startedAt !== item.startedAt)
    return item.startedAt > before.startedAt
  return before.activityState !== 'failed'
}

/** Only a stable identity can authorize another attempt after a refusal. */
export function notificationIdentity(item: MobileActivity): string | undefined {
  if (item.activityState === 'waiting' && typeof item.requestId === 'string' && item.requestId.trim()) {
    // One worker request can span several turns of its parent.
    if (item.requestInstanceId) return `${item.id}:decision-instance:${item.requestInstanceId}`
    const turn = validTime(item.startedAt) ? `:turn:${item.startedAt}` : ''
    return `${item.id}${turn}:decision:${item.requestId}`
  }
  if (item.activityState === 'running' && item.stalled && validTime(item.lastProgressAt))
    return `${item.id}:stalled:${item.lastProgressAt}`
  if (item.activityState === 'failed' && validTime(item.startedAt))
    return `${item.id}:error:${item.startedAt}`
  if (
    ['idle', 'review'].includes(item.activityState) &&
    item.terminalOutcome === 'completed' &&
    validTime(item.completedAt)
  )
    return `${item.id}:completed:${item.completedAt}`
}

function validRunId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value)
}

// The fallback scopes its history to one host. A run can share its session and
// completion timestamp with other runs, and with an unrelated foreground turn.
export function scheduledRunKey(sessionId: string, runId: string) {
  return JSON.stringify(['scheduled', sessionId, runId])
}

export function scheduledRunNotices(activity: MobileActivity[]) {
  const notices = new Map<string, { sessionId: string; run: ScheduledRunNotice }>()
  for (const { id, scheduledRuns } of activity) {
    if (!Array.isArray(scheduledRuns) || typeof id !== 'string' || !id || id.length > 200) continue
    for (const run of scheduledRuns) {
      if (!validRunId(run?.runId) || typeof run.notify !== 'boolean' ||
          !Number.isSafeInteger(run.completedAt) || run.completedAt <= 0 ||
          !['completed', 'failed', 'timeout'].includes(run.status)) continue
      const key = scheduledRunKey(id, run.runId)
      if (!notices.has(key) || !run.notify) notices.set(key, { sessionId: id, run })
    }
  }
  return notices
}

export function notificationEvents(
  previous: MobileActivity[] | null,
  current: MobileActivity[],
  preferences: Preferences,
  now: Date,
  pending?: ReadonlyMap<string, { startedAt?: number }>,
  scheduled?: { runs: ReturnType<typeof scheduledRunNotices>; seen: ReadonlySet<string> }
): NotificationEvent[] {
  if (isQuietTime(preferences, now)) return []
  const prior = new Map((previous ?? []).map((item) => [item.id, item]))
  const events = current.flatMap<NotificationEvent>((item) => {
    const before = prior.get(item.id)
    const identity = notificationIdentity(item)
    const attempt = identity ? pending?.get(identity) : undefined
    const continuing = attempt && (item.startedAt === attempt.startedAt ||
      (item.activityState === 'waiting' && !!item.requestInstanceId))
    if (
      item.activityState === 'waiting' &&
      preferences.notifications.decisions &&
      (continuing || before?.activityState !== 'waiting' ||
        before.requestId !== item.requestId ||
        (item.requestInstanceId && before.requestInstanceId !== item.requestInstanceId))
    ) {
      return [
        {
          sessionId: item.id,
          requestId: item.requestId,
          ...(item.requestInstanceId && { requestInstanceId: item.requestInstanceId }),
          kind: 'decision',
          toolName: item.toolName,
          // 「锁屏上显示命令」关掉后，本机兜底通知也不露出 Bash 命令原文。
          preview: decisionText(
            item.toolName,
            item.toolName === 'Bash' && !preferences.liveActivityShowCommand
              ? undefined
              : item.preview
          ),
          category:
            item.toolName && !SIMPLE_TOOLS.has(item.toolName)
              ? 'agentmatesTool'
              : 'agentmatesDecision',
          key: identity ?? `${item.id}:decision:${item.requestId ?? ''}`,
        } satisfies NotificationEvent,
      ]
    }
    if (
      item.activityState === 'running' &&
      item.stalled &&
      (continuing || !before?.stalled) &&
      preferences.notifications.errors
    )
      return [
        {
          sessionId: item.id,
          kind: 'error',
          preview: NOTIFICATION_COPY.stalled,
          category: 'agentmatesResult',
          key: identity ?? `${item.id}:stalled:${item.lastProgressAt ?? ''}`,
        } satisfies NotificationEvent,
      ]
    if (item.scheduledResult === true) return []
    if (
      item.activityState === 'failed' &&
      (continuing || enteredFailure(before, item)) &&
      preferences.notifications.errors
    )
      return [
        {
          sessionId: item.id,
          kind: 'error',
          preview: NOTIFICATION_COPY.failed,
          category: 'agentmatesResult',
          key: identity ?? `${item.id}:error`,
        } satisfies NotificationEvent,
      ]
    if (
      ['idle', 'review'].includes(item.activityState) &&
      identity &&
      before &&
      (continuing || before.completedAt !== item.completedAt) &&
      preferences.notifications.completed
    )
      return [
        {
          sessionId: item.id,
          kind: 'completed',
          preview: NOTIFICATION_COPY.completed,
          category: 'agentmatesResult',
          key: identity,
        } satisfies NotificationEvent,
      ]
    return []
  })
  if (previous === null) return events
  const known = scheduled?.seen ?? scheduledRunNotices(previous)
  for (const [key, { sessionId, run }] of scheduled?.runs ?? scheduledRunNotices(current)) {
    if (!run.notify || (known.has(key) && !pending?.has(key))) continue
    if (isQuietTime(preferences, new Date(run.completedAt))) continue
    const success = run.status === 'completed'
    if (!(success ? preferences.notifications.completed : preferences.notifications.errors)) continue
    events.push({
      sessionId,
      runId: run.runId,
      kind: success ? 'completed' : 'error',
      category: CURRENT_PUSH_CATEGORIES.result,
      preview: NOTIFICATION_COPY[run.status],
      key,
    })
  }
  return events
}
export type NotificationTarget = {
  hostId: string
  sessionId: string
  requestId?: string
  requestInstanceId?: string
  action?: 'allow' | 'deny'
}
export type NotificationRequestData = {
  identifier: string
  content: { data?: unknown; categoryIdentifier?: string | null }
  trigger?: unknown
}

function notificationRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function notificationData(request: NotificationRequestData) {
  let data = request.content.data
  // Expo 58 iOS exposes direct APNs custom fields in trigger.payload; content.data
  // only contains userInfo.body. Local/Expo/FCM data remains authoritative when set.
  if (data == null || (notificationRecord(data) && !Object.keys(data).length)) {
    const trigger = request.trigger
    if (!notificationRecord(trigger) || trigger.type !== 'push') return null
    data = trigger.payload
  }
  if (!notificationRecord(data)) return null
  if ('runId' in data && !isResultNotification(data, request.content.categoryIdentifier ?? null)) return null
  return data
}

/** Local results use an empty request ID. Decisions can omit it, and must still open natively. */
export function isResultNotification(data: Record<string, unknown> | null, category: string | null) {
  if (data?.eventType !== 'completed' && data?.eventType !== 'error') return false
  if (data.requestId !== undefined && data.requestId !== '') return false
  if ('runId' in data && (!validRunId(data.runId) || data.requestInstanceId !== undefined)) return false
  const identifier = category || (notificationRecord(data.aps) ? data.aps.category : undefined)
  return !identifier || (typeof identifier === 'string' && normalizeNotificationCategory(identifier) === CURRENT_PUSH_CATEGORIES.result)
}

export function notificationRequestTarget(
  request: NotificationRequestData,
  action: string,
  hostIds: Set<string>
): NotificationTarget | null {
  const data = notificationData(request)
  return data ? notificationTarget(data, action, hostIds) : null
}

type NotificationResponse = {
  notification: { request: NotificationRequestData }
  actionIdentifier: string
}

export function scheduledResponseKey(hostId: string, sessionId: string, runId: string) {
  return JSON.stringify(['scheduled', hostId, sessionId, runId])
}

// Android may deliver the launch URL before the bridge mounts. Keep its identity
// available for a later Expo response even when the two delivery IDs differ.
const dutyLinks = new Set<string>()

export function hasDutyTap(protocol: string, key: string) {
  return dutyLinks.has(protocol + key)
}

export function rememberDutyTap(protocol: string, key: string) {
  dutyLinks.add(protocol + key)
  if (dutyLinks.size > 256) dutyLinks.delete(dutyLinks.values().next().value!)
}

export function notificationResponseKey(response: NotificationResponse) {
  const { request } = response.notification
  const data = notificationData(request)
  if (typeof data?.runId === 'string' && typeof data.hostId === 'string' && typeof data.sessionId === 'string') {
    return scheduledResponseKey(data.hostId, data.sessionId, data.runId)
  }
  return JSON.stringify([request.identifier, response.actionIdentifier, data?.hostId, data?.sessionId, data?.requestId, data?.requestInstanceId])
}

/** Returns whether chat opened. The handled set also records discarded decisions. */
export function routeNotificationResponse(
  response: NotificationResponse,
  options: {
    ready: boolean
    hostIds: Set<string>
    handled: Set<string>
    open: (target: NotificationTarget) => boolean | void
    keepLocation?: (target: Omit<NotificationTarget, 'action'>) => void
  }
): boolean {
  if (!options.ready) return false
  const key = notificationResponseKey(response)
  if (options.handled.has(key)) return false
  const data = notificationData(response.notification.request)
  const target = data && parseNotificationTarget(data, response.actionIdentifier)
  if (!target) return false
  const available = options.hostIds.has(target.hostId)
  if (available) {
    if (options.open(target) === false) return false
  } else {
    // A ready registry can invalidate a decision even while the navigator is mounting.
    if (!target.action) return false
    const { hostId, sessionId, requestId } = target
    options.keepLocation?.({ hostId, sessionId, requestId })
  }
  options.handled.add(key)
  if (options.handled.size > 256) options.handled.delete(options.handled.values().next().value!)
  return available
}

export function notificationTarget(
  data: Record<string, unknown>,
  action: string,
  hostIds: Set<string>
): NotificationTarget | null {
  const target = parseNotificationTarget(data, action)
  return target && hostIds.has(target.hostId) ? target : null
}

function parseNotificationTarget(data: Record<string, unknown>, action: string): NotificationTarget | null {
  if (
    data.eventType === 'host_address' ||
    typeof data.hostId !== 'string' ||
    typeof data.sessionId !== 'string' ||
    !data.sessionId ||
    data.sessionId.length > 200
  )
    return null
  if ('runId' in data) {
    if (!isResultNotification(data, null)) return null
    return { hostId: data.hostId, sessionId: data.sessionId }
  }
  const requestId =
    typeof data.requestId === 'string' && data.requestId.length <= 200
      ? data.requestId
      : undefined
  const instance = data.requestInstanceId
  const validInstance = typeof instance === 'string' && instance.length <= 200 && !!instance.trim()
  const decision = (action === 'allow' || action === 'deny') && requestId &&
    (instance === undefined || validInstance) ? action : undefined
  return {
    hostId: data.hostId,
    sessionId: data.sessionId,
    requestId,
    ...(decision && validInstance && { requestInstanceId: instance }),
    action: decision,
  }
}
