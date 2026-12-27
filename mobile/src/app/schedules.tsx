import { useLocalSearchParams } from 'expo-router'
import { phoneId } from '../core/localRuntime'
import { useApp } from '../state/AppContext'
import { PhoneUnavailable } from '../ui/computer/PhoneUnavailable'
import { ScheduleList } from '../ui/schedules/ScheduleList'

/** /schedules?host —— 当前设备的定时任务。 */
export default function Schedules() {
  const { host } = useLocalSearchParams<{ host?: string }>()
  const { registry, phoneInstance, phoneProject, phoneBusy, phoneError } = useApp()
  const hostId = host ?? registry.selectedId ?? ''
  const local = hostId === phoneId
  if (local && (phoneBusy || phoneError || !registry.hosts.some(item => item.id === hostId)))
    return <PhoneUnavailable title="定时任务" />
  return <ScheduleList key={local ? phoneInstance : hostId} hostId={hostId} phoneProject={local ? phoneProject : undefined} />
}
