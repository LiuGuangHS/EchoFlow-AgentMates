import { useLocalSearchParams } from 'expo-router'
import { phoneId } from '../core/localRuntime'
import { useApp, useConnection } from '../state/AppContext'
import { credentialErrorText } from '../ui/brandCopy'
import { DeviceSettings, PairedComputer } from '../ui/computer/DeviceSettings'
import { PhoneUnavailable } from '../ui/computer/PhoneUnavailable'
import { EmptyState, NavBar, ScreenView } from '../ui/kit'

/** /computer?host —— 此手机和已配对电脑共用的设备设置。 */
export default function Computer() {
  const { host: id } = useLocalSearchParams<{ host?: string }>()
  const { registry, phoneInstance, phoneBusy, phoneError } = useApp()
  const { host, client, error: connectionError, credentialIssue } = useConnection(id)
  const error = connectionError ? credentialErrorText(credentialIssue) : ''
  if ((id ?? registry.selectedId) === phoneId && (!host || phoneBusy || phoneError))
    return <PhoneUnavailable title="本机设置" />
  if (!host)
    return (
      <ScreenView>
        <NavBar floating title="电脑设置" />
        <EmptyState icon="laptop" title="还没有连接电脑" detail="先连接一台电脑，再回到这里。" />
      </ScreenView>
    )
  return host.id === phoneId ? (
    <DeviceSettings key={phoneInstance} host={host} client={client} error={error} />
  ) : (
    <PairedComputer key={host.id} host={host} client={client} error={error} />
  )
}
