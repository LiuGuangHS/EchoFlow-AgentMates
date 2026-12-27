import { useCallback, useEffect, useRef } from 'react'
import type { ApiClient } from '../../core/client'
import { loadHostBackgroundTasks } from '../../core/hostActivity'
import { useDashboard } from '../../state/DashboardContext'
import { activeSessions } from './hostSessions'

/** 设置摘要和活动列表共用同一批会话。首页刷新时只更新快照，不重启读取或轮询。 */
export function useHostActivityLoader() {
  const { snapshot, fresh } = useDashboard()
  const current = fresh ? snapshot : null
  const latest = useRef(current)
  useEffect(() => {
    latest.current = current
  }, [current])

  return useCallback(async (client: ApiClient, signal: AbortSignal) => {
    const cached = latest.current
    const sessions = await activeSessions(
      client,
      cached?.hostId === client.host.id ? cached : null,
      signal
    )
    const groups = await loadHostBackgroundTasks(
      client,
      sessions.map((session) => session.id),
      signal
    )
    return { sessions, groups }
  }, [])
}
