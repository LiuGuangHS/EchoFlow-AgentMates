import { useCallback } from 'react'
import { Pressable, ScrollView, View } from 'react-native'
import { router } from 'expo-router'
import type { ApiClient } from '../../core/client'
import { phoneId } from '../../core/localRuntime'
import { useFocusedResource } from '../../core/useFocusedResource'
import {
  Chevron,
  EmptyState,
  Footnote,
  Group,
  InlineError,
  Loading,
  NavBar,
  ScreenView,
  Separator,
  type,
  useColors,
} from '../kit'
import { Text } from '../Text'
import { useHostActivityLoader } from './useHostActivityLoader'
import { TaskRow } from './TaskRow'
import { useNow } from './useNow'

/** 整台设备的后台活动：按会话分组、只读，点会话进入它的后台活动再停止。 */
export function HostActivity({ client }: { client: ApiClient }) {
  const colors = useColors()
  const { host } = client
  const local = host.id === phoneId
  const loadActivity = useHostActivityLoader()
  const resource = useFocusedResource(
    useCallback(
      async (signal: AbortSignal) => {
        const { sessions, groups } = await loadActivity(client, signal)
        // 一个会话都没读到时不能说“没有后台活动”，按读取失败处理；部分没读到要说明。
        if (sessions.length && !groups.length)
          throw new Error(local ? '读不到本机的后台活动，请稍后重试。' : '读不到后台活动，确认电脑连接正常后再试。')
        const titles = new Map(sessions.map((session) => [session.id, session.title]))
        return {
          missing: sessions.length - groups.length,
          groups: groups
            .filter((group) => group.tasks.length > 0)
            .map((group) => ({ ...group, title: titles.get(group.sessionId) ?? '未命名会话' })),
        }
      },
      [client, loadActivity, local]
    ),
    3000
  )
  const groups = resource.value?.groups ?? []
  const missing = resource.value?.missing ?? 0
  const now = useNow(groups.some((group) => group.tasks.some((task) => task.status === 'running')))
  const open = (sessionId: string) =>
    router.push({ pathname: '/chat/[id]', params: { id: sessionId, host: host.id } })
  return (
    <ScreenView>
      <NavBar title="后台活动" subtitle={host.name} />
      <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 32 }}>
        <InlineError text={resource.error} style={{ marginBottom: 8 }} />
        {missing > 0 ? (
          <Footnote style={{ paddingTop: 0, paddingBottom: 8 }}>
            有 {missing} 个会话的后台活动这次没读到，稍后会自动重试。
          </Footnote>
        ) : null}
        {resource.loading && <Loading />}
        {!resource.loading && !resource.error && !missing && !groups.length && (
          <EmptyState
            title="没有后台活动"
            detail="子 Agent 和后台命令开始后会显示在这里。"
          />
        )}
        {groups.length > 0 && (
          <>
            {groups.map((group, groupIndex) => (
              <View key={group.sessionId}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`进入 ${group.title} 的后台活动`}
                  onPress={() => open(group.sessionId)}
                  style={({ pressed }) => ({
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 8,
                    minHeight: 30,
                    paddingTop: groupIndex === 0 ? 4 : 22,
                    paddingBottom: 8,
                    paddingHorizontal: 4,
                    opacity: pressed ? 0.6 : 1,
                  })}
                >
                  <Text numberOfLines={1} style={[type.section, { flex: 1, color: colors.ink2 }]}>
                    {group.title}
                  </Text>
                  <Chevron />
                </Pressable>
                <Group>
                  {group.tasks.map((task, index) => (
                    <Pressable
                      key={task.taskId}
                      accessibilityRole="button"
                      onPress={() => open(group.sessionId)}
                      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
                    >
                      {index > 0 && <Separator inset={40} />}
                      <TaskRow task={task} now={now} />
                    </Pressable>
                  ))}
                </Group>
              </View>
            ))}
            <Footnote style={{ paddingTop: 10 }}>进入会话后可以停止</Footnote>
          </>
        )}
      </ScrollView>
    </ScreenView>
  )
}
