import { useLocalSearchParams } from 'expo-router'
import { phoneId } from '../core/localRuntime'
import { useApp, useConnection } from '../state/AppContext'
import { HostActivity } from '../ui/activity/HostActivity'
import { PhoneUnavailable } from '../ui/computer/PhoneUnavailable'
import { InlineError, Loading, NavBar, ScreenView } from '../ui/kit'

/** /activity?host —— 当前设备的后台活动，按会话分组、只读。 */
export default function Activity() {
  const { host: id } = useLocalSearchParams<{ host?: string }>()
  const { registry, phoneInstance, phoneBusy, phoneError, ready } = useApp()
  const { host, client, error } = useConnection(id)
  const local = (id ?? registry.selectedId) === phoneId
  if (local && (!host || phoneBusy || phoneError))
    return <PhoneUnavailable title="后台活动" />
  if (!client)
    return (
      <ScreenView>
        <NavBar title="后台活动" subtitle={host?.name} />
        {error || (ready && !host)
          ? <InlineError text={error || '设备已断开，请重新选择。'} />
          : <Loading />}
      </ScreenView>
    )
  return <HostActivity key={local ? phoneInstance : client.host.id} client={client} />
}
