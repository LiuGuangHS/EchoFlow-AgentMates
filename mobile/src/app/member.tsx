import { useLocalSearchParams } from 'expo-router'
import { phoneId } from '../core/localRuntime'
import { useApp } from '../state/AppContext'
import { PhoneUnavailable } from '../ui/computer/PhoneUnavailable'
import { EmptyState, NavBar, ScreenView } from '../ui/kit'
import { MemberRun } from '../ui/activity/MemberRun'

/** /member?host&id&agent&incarnationId&memberSessionId —— 团队里一个成员的任务和只读执行记录。 */
export default function Member() {
  const { host, id, agent, incarnationId, memberSessionId } = useLocalSearchParams<{
    host?: string; id?: string; agent?: string; incarnationId?: string; memberSessionId?: string
  }>()
  const { registry, phoneInstance, phoneBusy, phoneError } = useApp()
  const hostId = host ?? registry.selectedId ?? ''
  const local = hostId === phoneId
  if (local && (!phoneInstance || phoneBusy || phoneError)) return <PhoneUnavailable title="团队成员" />
  if (!id || !agent)
    return (
      <ScreenView>
        <NavBar title="团队成员" />
        <EmptyState title="找不到这个成员" detail="团队可能已经结束，请回到会话重新打开。" />
      </ScreenView>
    )
  return <MemberRun key={JSON.stringify([hostId, local && phoneInstance, id, agent, incarnationId, memberSessionId])}
    hostId={hostId} sessionId={id} agentId={agent} incarnationId={incarnationId} memberSessionId={memberSessionId} />
}
