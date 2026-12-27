import { useLocalSearchParams } from 'expo-router'
import { phoneId } from '../../core/localRuntime'
import { useApp } from '../../state/AppContext'
import { PhoneUnavailable } from '../../ui/computer/PhoneUnavailable'
import { ScheduleDetail } from '../../ui/schedules/ScheduleDetail'

/** /schedule/[id]?host —— 一个定时任务的详情。 */
export default function ScheduleDetailRoute() {
  const { id, host } = useLocalSearchParams<{ id: string; host?: string }>()
  const { registry, phoneInstance, phoneProject, phoneBusy, phoneError } = useApp()
  const hostId = host ?? registry.selectedId ?? ''
  const local = hostId === phoneId
  if (local && (phoneBusy || phoneError || !registry.hosts.some(item => item.id === hostId)))
    return <PhoneUnavailable title="定时任务" />
  return <ScheduleDetail key={`${local ? phoneInstance : hostId}:${id}`} hostId={hostId} id={id} phoneProject={local ? phoneProject : undefined} />
}
