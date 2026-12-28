import { useCallback, useRef, useState } from 'react'
import { ScrollView, View } from 'react-native'
import { useFocusEffect } from 'expo-router'
import type { ApiClient } from '../../core/client'
import { relativeLabel } from '../../core/dashboard'
import { listArchivedSessions, setSessionArchived } from '../../core/sessionArchive'
import type { Session } from '../../core/types'
import { useConnection } from '../../state/AppContext'
import { useDashboard } from '../../state/DashboardContext'
import { Button, EmptyState, Icon, InlineError, Loading, NavBar } from '../kit'
import { errorText } from '../theme'
import { projectOf } from './homeModel'
import { RowGroup, TaskRow } from './parts'

type Page = {
  client: ApiClient
  signal: AbortSignal
  sessions: Session[]
  offset: number
  total: number
}

export function ArchivedSessions({ onBack, phoneProject }: { onBack(): void; phoneProject?: string }) {
  const connection = useConnection()
  const { refresh, failure, error } = useDashboard()
  const disconnected = failure === 'offline' || failure === 'unauthorized'
  const problem = connection.error || (disconnected || !connection.host ? error || '设备已断开，请重新连接。' : '')
  const client = problem ? null : connection.client
  const [state, setState] = useState<{ page: Page; loading?: boolean; restoring?: string; error?: string }>()
  // 操作只属于生成按钮的那一页。立即取走，防止同帧双击、翻页和恢复交错。
  const ready = useRef<Page | undefined>(undefined)
  const load = useCallback(async (source: Page, restoreId?: string) => {
    if (ready.current !== source) return
    ready.current = undefined
    const { client, signal } = source
    // 恢复会使后面的记录前移。重试也从第一页核对，不重发写请求。
    let page = restoreId ? { ...source, offset: 0 } : source
    let message = ''
    try {
      if (restoreId) {
        setState({ page, restoring: restoreId })
        await setSessionArchived(client, restoreId, false, signal)
        if (signal.aborted) return
        refresh()
        page = { ...page, sessions: page.sessions.filter(item => item.id !== restoreId) }
      }
      setState({ page, loading: true })
      const next = await listArchivedSessions(client, page.offset, signal)
      const sessions = new Map((page.offset ? page.sessions : []).map(item => [item.id, item]))
      for (const item of next.sessions) sessions.set(item.id, item)
      page = { ...page, ...next, sessions: [...sessions.values()] }
    } catch (e) {
      message = errorText(e)
    }
    if (signal.aborted) return
    ready.current = page
    setState({ page, error: message })
  }, [refresh])

  useFocusEffect(useCallback(() => {
    if (!client) return
    const controller = new AbortController()
    const first = { client, signal: controller.signal, sessions: [], offset: 0, total: 0 }
    ready.current = first
    void load(first)
    return () => {
      ready.current = undefined
      controller.abort()
    }
  }, [client, load]))

  const current = state && state.page.client === client && !state.page.signal.aborted ? state : undefined
  const page = current?.page
  const busy = Boolean(current?.loading || current?.restoring)
  const failureText = problem || current?.error
  return (
    <View style={{ flex: 1 }}>
      <NavBar title="已归档会话" onBack={onBack} />
      {failureText ? (
        <View style={{ paddingHorizontal: 16, gap: 8 }}>
          <InlineError text={failureText} />
          {page || disconnected ? (
            <Button title="重试" variant="outline" onPress={page ? () => void load(page) : refresh} />
          ) : null}
        </View>
      ) : null}
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 32, gap: 12 }}>
        {page?.sessions.length ? (
          <RowGroup>
            {page.sessions.map(session => {
              const title = session.title || '未命名会话'
              const project = projectOf(session, phoneProject)?.name
              const time = session.modifiedAt && relativeLabel(session.modifiedAt)
              return (
                <TaskRow
                  key={session.id}
                  glyph={<Icon name="folder" size={16} />}
                  title={title}
                  subtitle={[project, time].filter(Boolean).join(' · ')}
                  trailing={
                    <Button
                      title="恢复"
                      accessibilityLabel={`恢复会话 ${title}`}
                      variant="outline"
                      busy={current?.restoring === session.id}
                      disabled={busy}
                      onPress={() => void load(page, session.id)}
                    />
                  }
                />
              )
            })}
          </RowGroup>
        ) : null}
        {!problem && (!current || current.loading) ? <Loading /> : null}
        {page && !busy && !failureText && page.offset < page.total ? (
          <Button title="加载更多" variant="outline" onPress={() => void load(page)} />
        ) : null}
        {page && !busy && !failureText && !page.sessions.length && page.offset >= page.total ? (
          <EmptyState title="暂无已归档会话" icon="folder" />
        ) : null}
      </ScrollView>
    </View>
  )
}
