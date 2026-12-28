import { ApiError, type ApiClient } from './client'
import { sessionPath } from './operations'
import type { Session } from './types'

const pageSize = 30

export async function listArchivedSessions(client: ApiClient, offset: number, signal: AbortSignal) {
  const page = await client.get<{ sessions: (Session & { archived?: boolean })[]; total: number }>(
    `/api/sessions?archived=true&limit=${pageSize}&offset=${offset}`,
    { signal }
  )
  if (!Array.isArray(page?.sessions) || !Number.isSafeInteger(page.total) || page.total < page.sessions.length)
    throw new Error('归档列表返回的分页无效。')
  // 旧端可能忽略 archived 参数，返回普通会话。只有明确标记的归档才能恢复。
  for (const session of page.sessions) {
    if (session?.archived !== true) throw new Error('当前设备不支持会话归档，请更新后重试。')
    if (typeof session.id !== 'string' || !session.id.trim() ||
        typeof session.title !== 'string' ||
        (session.workDir != null && typeof session.workDir !== 'string') ||
        (session.projectRoot != null && typeof session.projectRoot !== 'string'))
      throw new Error('归档会话信息无效。')
  }
  // 与首页相同，服务端先分页再跳过不可读的记录。
  return { sessions: page.sessions, offset: offset + pageSize, total: page.total }
}

export async function setSessionArchived(client: ApiClient, id: string, archived: boolean, signal: AbortSignal) {
  try {
    const result = await client.request<{ success: boolean; archived: boolean }>(sessionPath(id) + '/archive', {
      method: 'PATCH', body: { archived }, signal,
    })
    if (result?.success !== true || result.archived !== archived)
      throw new Error('未确认会话归档状态，请刷新后核对。')
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.code === 'SESSION_ACTIVE') throw new Error('请等任务结束后再归档这段会话。')
      if ([400, 404, 405].includes(error.status))
        throw new Error('当前设备不支持会话归档，或会话已不存在。')
    }
    throw error
  }
}
