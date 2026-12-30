import { ApiError, type ApiClient } from '../../core/client'
import type { HistoryEntry } from '../../core/types'
// Minimal read-only wire contracts from server/api/{agents,teams}. Keep service
// implementations out of the mobile TypeScript and native module graphs.
export type TaskInfo = {
  id: string
  subject: string
  description: string
  status: 'pending' | 'in_progress' | 'completed'
  activeForm?: string
  owner?: string
  blocks: string[]
  blockedBy: string[]
  taskListId: string
}
export type TeamMember = {
  agentId: string
  sessionId?: string
  cwd?: string
  name: string
  agentType?: string
  model?: string
  status: 'running' | 'idle' | 'completed' | 'failed'
  activity?: 'active' | 'idle' | 'exited' | 'stopped' | 'unknown'
  lastError?: string
  autoRetry?: { attempt: number; max: number; nextAt: number }
}
export type TeamWorkbenchSnapshot = {
  version: string
  generatedAt: string
  deletedAt?: string
  team: {
    name: string
    incarnationId?: string
    leadSessionId?: string
    leadAgentId?: string
    createdAt: number
    members: TeamMember[]
  }
  tasks: TaskInfo[]
  messages: { id: string; from: string; to: string; recipients?: string[]; kind: string; text: string; summary?: string; timestamp: string }[]
}
export type TeamWorkbenchSessionTimeline = {
  sessionId: string
  teamName: string
  incarnationId: string
  source: 'live' | 'archive' | 'transcript'
  snapshots: TeamWorkbenchSnapshot[]
}
export async function loadTaskList(client: ApiClient, sessionId: string, signal: AbortSignal) {
  const response = await client.get<{ tasks: TaskInfo[] }>(`/api/tasks/lists/${encodeURIComponent(sessionId)}`, { signal })
  return response.tasks
}
export async function loadTeam(client: ApiClient, sessionId: string, signal: AbortSignal, incarnationId?: string) {
  try {
    const query = incarnationId ? `?incarnationId=${encodeURIComponent(incarnationId)}` : ''
    const timeline = await client.get<TeamWorkbenchSessionTimeline>(
      `/api/teams/session/${encodeURIComponent(sessionId)}/workbench${query}`, { signal }
    )
    const team = latestTeam(timeline)?.team
    if (!team || timeline.sessionId !== sessionId || timeline.teamName !== team.name ||
        (team.leadSessionId && team.leadSessionId !== sessionId) ||
        (team.incarnationId && team.incarnationId !== timeline.incarnationId) ||
        (incarnationId && timeline.incarnationId !== incarnationId)) return null
    return timeline
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null
    throw error
  }
}
export function latestTeam(timeline: TeamWorkbenchSessionTimeline | null | undefined) {
  return timeline?.snapshots.at(-1) ?? null
}
export function liveTeam(timeline: TeamWorkbenchSessionTimeline | null) {
  const latest = latestTeam(timeline)
  return timeline?.source === 'live' && !latest?.deletedAt ? latest : null
}
export function taskProgress(tasks: TaskInfo[]) {
  return { completed: tasks.filter((task) => task.status === 'completed').length, total: tasks.length }
}
export function taskState(task: TaskInfo, tasks: TaskInfo[]) {
  if (task.status === 'completed') return '已完成'
  if (task.status === 'in_progress') return '进行中'
  return task.blockedBy.some((id) => tasks.some((other) => other.id === id && other.status !== 'completed')) ? '等待依赖' : '待开始'
}
export function memberState(member: TeamMember) {
  if (member.status === 'completed' || member.activity === 'exited') return '已退出'
  if (member.activity === 'active') return '工作中'
  if (member.activity === 'stopped') return '已停止'
  if (member.autoRetry) return '等待重试'
  if (member.status === 'failed') return '遇到错误'
  if (member.activity === 'idle') return '空闲'
  return member.status === 'running' ? '工作中' : '空闲'
}
export function memberTasks(member: TeamMember, tasks: TaskInfo[]) {
  const aliases = [member.agentId, member.name, member.agentId.split('@')[0]]
  return tasks.filter((task) => task.owner && aliases.includes(task.owner))
}
export function teamIdentity(snapshot: TeamWorkbenchSnapshot) {
  return snapshot.team.incarnationId || `${snapshot.team.name}:${snapshot.team.leadSessionId}:${snapshot.team.createdAt}`
}
function currentFrames(timeline: TeamWorkbenchSessionTimeline) {
  const latest = latestTeam(timeline)
  if (!latest) return []
  const identity = teamIdentity(latest)
  return timeline.snapshots.filter(frame => teamIdentity(frame) === identity &&
    frame.team.name === latest.team.name && frame.team.leadSessionId === latest.team.leadSessionId)
}

/** 工作台快照可能重复包含同一封消息，收件箱清理后仍能从早先的快照读到。 */
export function teamMessages(timeline: TeamWorkbenchSessionTimeline) {
  const messages = new Map<string, TeamWorkbenchSnapshot['messages'][number]>()
  for (const frame of currentFrames(timeline)) {
    for (const message of frame.messages) messages.set(message.id, message)
  }
  return [...messages.values()].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
}

/** Keep departed members inspectable in archived frames without mixing incarnations. */
export function teamMembers(timeline: TeamWorkbenchSessionTimeline) {
  const members = new Map<string, TeamMember>()
  for (const frame of currentFrames(timeline)) {
    for (const member of frame.team.members) members.set(member.agentId, member)
  }
  const current = new Set(liveTeam(timeline)?.team.members.map((member) => member.agentId))
  return [...members.values()].map((member) => current.has(member.agentId) ? member : { ...member, activity: 'exited' as const })
}
const LOCAL_COMMAND = /^\s*(?:<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>[\s\S]*?<\/\1>\s*)+$/

/** 成员启动时 runtime 替它执行的本地命令（/model 及其输出）：不是它做的事，原样显示只是一堆标签。 */
export function isLocalCommandEntry(entry: HistoryEntry) {
  if (entry.type !== 'user') return false
  const text =
    typeof entry.content === 'string'
      ? entry.content
      : Array.isArray(entry.content)
        ? entry.content.map((block: { type?: string; text?: string }) => (block?.type === 'text' ? (block.text ?? '') : '')).join('')
        : ''
  return LOCAL_COMMAND.test(text)
}

/** 一个成员最近的执行记录（原始条目，由页面和主对话走同一套归一化）。 */
export async function loadMemberHistory(
  client: ApiClient,
  team: { name: string; incarnationId?: string; leadSessionId?: string },
  agentId: string,
  signal: AbortSignal,
  memberSessionId?: string,
) {
  const params = new URLSearchParams()
  if (team.leadSessionId) params.set('leadSessionId', team.leadSessionId)
  if (team.incarnationId) params.set('incarnationId', team.incarnationId)
  // Native Swarm resolves its own transcript by agent ID and rejects a CLI session ID.
  const execution = /^native-swarm-[a-f0-9]{64}$/.test(team.name) ? undefined : memberSessionId
  if (execution) params.set('memberSessionId', execution)
  const query = params.toString()
  const response = await client.get<{ messages?: HistoryEntry[]; memberSessionId?: string }>(
    `/api/teams/${encodeURIComponent(team.name)}/members/${encodeURIComponent(agentId)}/transcript${query ? `?${query}` : ''}`,
    { signal },
  )
  if (execution) {
    let confirmed = response.memberSessionId
    // Older hosts may ignore the parameter. Check the roster again before showing their output.
    if (confirmed === undefined && team.leadSessionId && !signal.aborted) {
      const latest = await loadTeam(client, team.leadSessionId, signal, team.incarnationId)
      if (latest?.teamName === team.name) confirmed = teamMembers(latest).find(row => row.agentId === agentId)?.sessionId
    }
    if (confirmed !== execution) throw new ApiError('成员执行记录已失效，请刷新后重试。', 409)
  }
  return (response.messages ?? []).filter((entry) => !isLocalCommandEntry(entry))
}

/** Team protocol envelopes describe status; do not expose their JSON as a message. */
export function teamMessageText(message: TeamWorkbenchSnapshot['messages'][number]) {
  if (message.summary?.trim()) return message.summary
  try {
    const body: unknown = JSON.parse(message.text)
    if (body && typeof body === 'object') {
      const value = body as Record<string, unknown>
      if (typeof value.text === 'string') return value.text
      if (typeof value.message === 'string') return value.message
      const labels: Record<string, string> = {
        idle_notification: '成员当前空闲',
        shutdown_request: '请求成员结束工作',
        shutdown_approved: '成员已结束工作',
        shutdown_rejected: '成员仍需继续工作',
        task_completed: '任务已完成',
      }
      return typeof value.type === 'string' ? (labels[value.type] || '团队状态已更新') : '团队状态已更新'
    }
  } catch { /* Ordinary human-readable communication. */ }
  return message.text
}
