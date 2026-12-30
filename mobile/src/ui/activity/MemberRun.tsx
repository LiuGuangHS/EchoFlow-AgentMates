import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { FlatList, View } from 'react-native'
import { useFocusEffect, useIsFocused } from 'expo-router'
import { ApiError, type ApiClient } from '../../core/client'
import { phoneId } from '../../core/localRuntime'
import { useConnection } from '../../state/AppContext'
import { memberQuestion, sessionDecisions, watchSessionDecisions } from '../../core/sessionSender'
import { Approval } from '../Approval'
import { validApprovalIdentity } from '../approvalData'
import { teamModel, useAppActive, type TeamRow } from '../../core/sessionActivity'
import type { HistoryEntry } from '../../core/types'
import { useFocusedResource } from '../../core/useFocusedResource'
import { EmptyState, Footnote, Group, InlineError, Loading, NavBar, ScreenView, Spinner, TextButton, useColors } from '../kit'
import { type } from '../palette'
import { Text } from '../Text'
import { Message } from '../Message'
import { ToolImageLoaderContext } from '../chat/toolImageContext'
import { useRunImages } from '../chat/useSessionImages'
import { StepGroup, TurnFold, type StepContext, type StepUi } from '../chat/StepGroup'
import { StatusCaption } from '../chat/StatusCaption'
import { toggleGroupOpen, visibleChatRows, type ChatRow } from '../chat/steps'
import { liveTeam, loadMemberHistory, loadTeam } from './activityData'
import { ReadOnlyBar, TaskPrompt } from './SubagentRun'
import { subagentRunView } from './subagentView'
import { TaskLines, memberTone } from './TeamMembers'
import { teammateLabel } from '../../core/teammateEnvelope'

const REFRESH_MS = 2500

type Loaded = {
  client: ApiClient
  sessionId: string
  agentId: string
  member: TeamRow | null
  incarnationId?: string
  messages: HistoryEntry[]
  ended: boolean
  ambiguous?: boolean
  title?: string
}

const toggle = (set: ReadonlySet<string>, key: string) => {
  const next = new Set(set)
  if (!next.delete(key)) next.add(key)
  return next
}

/**
 * 团队成员全屏页：顶栏是名字 + 状态 + 模型，下面先列它认领的任务，再是和主对话同一种
 * 只读时间线（队长交给它的任务、聚合的工具行、当前一步、回复）。团队在跑时定时刷新。
 */
export function MemberRun({ hostId, sessionId, agentId, incarnationId, memberSessionId }: {
  hostId: string
  sessionId: string
  agentId: string
  incarnationId?: string
  memberSessionId?: string
}) {
  const colors = useColors()
  const { client, error: connectionError } = useConnection(hostId)
  const appActive = useAppActive()
  const pinned = useRef({ incarnationId, memberSessionId })
  const decisions = useSyncExternalStore(
    useCallback(listener => watchSessionDecisions(hostId, sessionId, listener), [hostId, sessionId]),
    () => sessionDecisions(hostId, sessionId),
    () => undefined
  )
  const resource = useFocusedResource<Loaded | null>(
    useCallback(
      async (signal: AbortSignal) => {
        if (!client || !appActive) return null
        const timeline = await loadTeam(client, sessionId, signal, pinned.current.incarnationId)
        if (signal.aborted) return null
        const team = teamModel(timeline, [], { ended: true })
        const member = team?.members.find((row) => row.id === agentId) ?? null
        const source = { client, sessionId, agentId }
        if (!team || !member || (pinned.current.memberSessionId && pinned.current.memberSessionId !== member.sessionId))
          return { ...source, member: null, messages: [], ended: true }
        // 同一次建队也可能重新启动同名成员。详情页只跟随首次选中的执行。
        pinned.current = { incarnationId: team.incarnationId, memberSessionId: member.sessionId }
        try {
          const messages = await loadMemberHistory(client, team, agentId, signal, member.sessionId)
          const live = liveTeam(timeline)
          const ambiguous = live?.team.members.filter(row =>
            row.agentId === agentId || row.sessionId === member.sessionId).length !== 1
          const sameName = team.members.some(row => row.id !== agentId && row.name === member.name)
          return { ...source, member, incarnationId: team.incarnationId, messages, ended: !live, ambiguous,
            title: sameName ? member.id : member.name }
        } catch (error) {
          if (error instanceof ApiError && (error.status === 404 || error.status === 409))
            throw new Error('成员执行记录已失效，请刷新后重试。')
          throw error
        }
      },
      [client, sessionId, agentId, appActive]
    )
  )
  const loaded = appActive && !resource.error && resource.value?.client === client && resource.value.sessionId === sessionId &&
    resource.value.agentId === agentId ? resource.value : null
  const member = loaded?.member ?? null
  const images = useRunImages(member ? client : null, sessionId, member)
  const isFocused = useIsFocused()
  const eligible = !loaded?.ended && !loaded?.ambiguous && member?.id === agentId &&
    member.state !== '已退出' ? member.sessionId : undefined
  const question = useMemo(() => {
    if (!client || !eligible || !decisions?.owns(client)) return
    // A source on the wire must agree with the live member. Legacy frames still need
    // the unique session, incarnation and request match checked by memberQuestion.
    const requests = decisions.requests.filter(request => validApprovalIdentity(request) &&
      (request.agentId === undefined || request.agentId === agentId))
    const current = memberQuestion({ ...decisions, requests }, loaded?.incarnationId, eligible)
    // 失焦时保留答题草稿，回来后只接受当前页面的回调。
    return current && { ...current, ready: isFocused && current.ready }
  }, [client, decisions, loaded?.incarnationId, eligible, agentId, isFocused])
  const focused = useRef<typeof question>(undefined)
  useFocusEffect(useCallback(() => {
    focused.current = question
    return () => { focused.current = undefined }
  }, [question]))
  // 等两次读取都完成后再计时，避免较慢的记录被下一次轮询反复取消。
  const { refresh } = resource
  useFocusEffect(useCallback(() => {
    if (!appActive || !loaded || loaded.ended || !member || member.state === '已退出') return
    const timer = setTimeout(() => void refresh(), REFRESH_MS)
    return () => clearTimeout(timer)
  }, [appActive, loaded, member, refresh]))
  const retry = client ? <TextButton title="刷新" onPress={() => void refresh()} /> : undefined
  const error = connectionError && hostId === phoneId ? '本机连接已失效，请重新连接本机。' : connectionError || resource.error
  const working = member?.tone === 'run'
  const view = subagentRunView(loaded ? { messages: loaded.messages } : null, working, { teammates: 'show' })
  const [ui, setUi] = useState<StepUi>({ expanded: new Set(), open: new Set(), closed: new Set(), revealed: new Set() })
  const context: StepContext = { workDir: member?.cwd, waiting: new Set(), background: new Set(), turnActive: working }
  const rows = visibleChatRows(view.rows, ui.open)
  const list = useRef<FlatList<ChatRow>>(null)
  const stick = useRef(true)
  if (loaded && !member)
    return (
      <ScreenView>
        <NavBar title="团队成员" right={retry} />
        <EmptyState title="找不到这个成员" detail="这次运行的成员记录已失效，请回到会话重新打开。" />
      </ScreenView>
    )
  return (
    <ToolImageLoaderContext.Provider value={images}>
    <ScreenView>
      <NavBar
        title={loaded?.title ?? member?.name ?? '团队成员'}
        right={retry}
        subtitle={
          member ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
              {working ? <Spinner size={11} thickness={2.6} /> : null}
              <Text style={{ ...type.caption, fontWeight: '500', color: memberTone(member, colors) }}>{member.state}</Text>
              {member.model ? (
                <Text numberOfLines={1} style={{ flexShrink: 1, ...type.caption, color: colors.ink3 }}>{`· ${member.model}`}</Text>
              ) : null}
            </View>
          ) : undefined
        }
      />
      <View style={{ paddingHorizontal: 16 }}>
        <InlineError text={error} />
      </View>
      {!loaded ? (
        error ? null : <Loading />
      ) : (
        <FlatList
          ref={list}
          data={rows}
          keyExtractor={(row) => row.key}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 24, gap: 14 }}
          onScroll={({ nativeEvent }) => {
            const { contentOffset, contentSize, layoutMeasurement } = nativeEvent
            stick.current = contentSize.height - (contentOffset.y + layoutMeasurement.height) < 80
          }}
          scrollEventThrottle={64}
          onContentSizeChange={() => {
            if (working && stick.current) list.current?.scrollToEnd({ animated: false })
          }}
          ListHeaderComponent={
            member?.tasks.length ? (
              <Group style={{ boxShadow: `0 0 0 1px ${colors.hair}`, marginBottom: 2 }}>
                <View style={{ marginTop: -1 }}>
                  <TaskLines tasks={member.tasks} />
                </View>
              </Group>
            ) : undefined
          }
          ListEmptyComponent={
            <Footnote>{working ? '它还没有留下可看的内容，稍等一下。' : '没有可以显示的执行记录。'}</Footnote>
          }
          ListFooterComponent={working && view.current ? <StatusCaption step={view.current} /> : undefined}
          renderItem={({ item: row }) =>
            row.kind === 'turn' ? (
              <TurnFold
                images={row.images}
                label={row.label}
                open={ui.open.has(row.key)}
                onToggle={() => setUi((value) => ({ ...value, open: toggle(value.open, row.key) }))}
              />
            ) : row.kind === 'message' && (row.item.id === view.prompt?.id || row.item.teammateFrom) ? (
              <View style={{ alignItems: 'flex-end', gap: 5 }}>
                <Text style={{ fontSize: 12, color: colors.ink3, paddingRight: 4 }}>
                  {row.item.teammateFrom ? `${teammateLabel(row.item.teammateFrom)} 发来` : '队长交给它的任务'}
                </Text>
                <TaskPrompt text={row.item.text ?? ''} />
              </View>
            ) : row.kind === 'message' ? (
              <Message item={row.item} />
            ) : (
              <StepGroup
                row={row}
                context={context}
                ui={ui}
                onToggleStep={(key) => setUi((value) => ({ ...value, expanded: toggle(value.expanded, key) }))}
                onToggleOpen={(key, open) => setUi((value) => toggleGroupOpen(value, key, open))}
                onReveal={(key) => setUi((value) => ({ ...value, revealed: toggle(value.revealed, key) }))}
              />
            )
          }
        />
      )}
      {question ? (
        <Approval key={question.request.requestId} {...question} client={client} ownerKey={eligible}
          send={message => focused.current === question && question.send(message)} />
      ) : <ReadOnlyBar />}
    </ScreenView>
    </ToolImageLoaderContext.Provider>
  )
}
