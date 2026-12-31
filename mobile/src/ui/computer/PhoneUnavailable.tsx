import { useApp } from '../../state/AppContext'
import { deviceRecoveryError } from '../brandCopy'
import { Button, EmptyState, Loading, NavBar, ScreenView } from '../kit'

export function PhoneUnavailable({ title }: { title: string }) {
  const { ready, phoneBusy, phoneError, startPhone } = useApp()
  return (
    <ScreenView>
      <NavBar floating title={title} />
      {!ready || phoneBusy ? <Loading /> : (
        <EmptyState
          icon="smartphone"
          title="本机已断开"
          detail={deviceRecoveryError(undefined, phoneError) || (startPhone ? undefined : '请返回工作区重新选择设备。')}
          action={startPhone && <Button title="重新连接本机" onPress={startPhone} />}
        />
      )}
    </ScreenView>
  )
}
