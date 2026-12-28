import { useCallback, useEffect, useRef, useState } from 'react'
import { getDesktopHost } from './index'
import { canKeepSeparatePairing, type RemoteConnection, type RemoteError, type RemoteHostRequest } from './remoteHosts'

export const remoteErrors = {
  expired: 'remoteHost.expired', offline: 'remoteHost.offline', incompatible: 'remoteHost.incompatible',
  originRejected: 'remoteHost.originRejected',
  storage: 'remoteHost.storage', loginUnknown: 'echoflowApiOfficialLogin.signInUnknown', failed: 'publicAccess.genericError',
} as const

export function useRemoteHosts() {
  const bridge = getDesktopHost().remoteHosts
  const [connection, setConnection] = useState<RemoteConnection>()
  const [error, setError] = useState<RemoteError>()
  const latest = useRef<RemoteConnection | undefined>(undefined)
  const receive = useCallback((next: RemoteConnection) => {
    const previous = latest.current
    if (previous && (previous.generation > next.generation ||
        (previous.generation === next.generation && previous.revision > next.revision))) return false
    if (previous?.generation !== next.generation) setError(undefined)
    latest.current = next
    setConnection(next)
    return true
  }, [])
  useEffect(() => {
    if (!bridge) return
    let active = true
    const changed = (next: RemoteConnection) => { if (active) receive(next) }
    const subscription = bridge.onChange(changed)
    void subscription.then(async () => {
      if (active) changed((await bridge.request({ action: 'status' })).connection)
    }).catch(() => { if (active && !latest.current) setError('storage') })
    return () => {
      active = false
      void subscription.then(unsubscribe => unsubscribe()).catch(() => {})
    }
  }, [bridge, receive])

  const send = useCallback(async (command: RemoteHostRequest) => {
    if (!bridge) return
    const origin = latest.current
    const generation = 'generation' in command ? command.generation : origin?.generation
    const pairing = command.action === 'pair' || command.action === 'claim'
    setError(undefined)
    try {
      const result = await bridge.request(command)
      // IPC returns the latest snapshot even for a rejected command from an older host.
      const accepted = receive(result.connection)
      const current = latest.current
      const independent = pairing && current?.activeId === origin?.activeId &&
        (current?.generation === generation || canKeepSeparatePairing(current?.error))
      if (!independent && (!accepted || generation !== result.connection.generation)) return
      if (result.error) setError(result.error)
      if (!result.error || result.choices || pairing) return result
    } catch { if (latest.current?.generation === generation) setError('failed') }
  }, [bridge, receive])
  return { bridge, connection, send, error: error ?? connection?.error }
}
