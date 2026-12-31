import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AppState, Platform } from 'react-native'
import { useFocusEffect } from 'expo-router'
import { connectionFailure, type ConnectionDiagnostics as Diagnostics } from '../../core/client'
import { FocusedRequests } from '../../core/focusedRequests'
import { phoneId } from '../../core/localRuntime'
import { useApp, useConnection } from '../../state/AppContext'
import { isH5 } from '../../state/h5'
import { brandCopy } from '../brandCopy'
import { Group, ListRow, Separator, Sheet } from '../kit'

type Snapshot = {
  owner: FocusedRequests
  result?: Diagnostics
  failure?: ReturnType<typeof connectionFailure>
}

export function PhoneConnectionDiagnostics() {
  const { registry, phoneInstance, phoneBusy, phoneError } = useApp()
  const { host, client, error } = useConnection(phoneId)
  const inspect = useMemo(() => {
    if (!client || !phoneInstance) return
    return (signal: AbortSignal) => client.connectionDiagnostics(signal, phoneInstance)
  }, [client, phoneInstance])
  if (Platform.OS !== 'android' || phoneBusy || phoneError || error || !inspect ||
      host?.id !== phoneId || !registry.hosts.includes(host) || client?.host.id !== phoneId ||
      client.host.url !== host.url || client.host.auth !== 'lan' || client.host.page) return null
  return <ConnectionDiagnostics hostId={phoneId} inspect={inspect} />
}

type Props = {
  hostId: string
  inspect?: (signal: AbortSignal) => Promise<Diagnostics>
  expiresAt?: number
}

/** The device picker owns the recovery action. Never send a handshake on focus or on a poll. */
export function ConnectionDiagnostics({ hostId, inspect, expiresAt }: Props) {
  const { registry, addressRecovery } = useApp()
  const host = registry.hosts.find(item => item.id === hostId)
  const local = hostId === phoneId
  const recovery = host?.auth === 'remote' ? addressRecovery?.get(hostId)?.status : undefined
  const enabled = !isH5 && Platform.OS !== 'web' && !!host && !host.page && !!inspect &&
    host.id === registry.selectedId && (!local || Platform.OS === 'android') &&
    recovery !== 'checking' && recovery !== 'repair'
  // A new connection can reuse the same host ID.
  const { owner, check } = useMemo(() => ({
    owner: new FocusedRequests(),
    check: enabled ? { host, inspect, expiresAt } : undefined,
  }), [host, inspect, enabled, expiresAt])
  const opened = useRef<FocusedRequests | null>(null)
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const current = snapshot?.owner === owner ? snapshot : undefined
  const close = useCallback(() => {
    owner.invalidate()
    if (opened.current === owner) opened.current = null
    setSnapshot(old => old?.owner === owner ? undefined : old)
  }, [owner])

  useLayoutEffect(() => () => owner.blur(), [owner])
  useFocusEffect(useCallback(() => {
    if (!enabled) return
    const blur = () => {
      owner.blur()
      close()
    }
    let active = AppState.currentState === 'active'
    if (active) owner.focus()
    const subscription = AppState.addEventListener('change', state => {
      const next = state === 'active'
      if (next === active) return
      active = next
      if (active) owner.focus()
      else blur()
    })
    return () => {
      subscription.remove()
      blur()
    }
  }, [enabled, owner, close]))

  if (!check) return null
  const copy = brandCopy().diagnostics
  const kind = local ? copy.phone : copy[check.host.auth]
  const remote = check.host.auth === 'remote'

  async function open() {
    if (!check || opened.current === owner) return
    const request = owner.begin()
    if (!request) return
    opened.current = owner
    setSnapshot({ owner })
    let timer: ReturnType<typeof setTimeout> | undefined
    const expireAt = (deadline: number) => {
      if (!request.isCurrent()) return
      clearTimeout(timer)
      const remaining = deadline - Date.now()
      if (remaining > 0) {
        timer = setTimeout(() => expireAt(deadline), Math.min(remaining, 2_147_483_647))
      } else {
        owner.invalidate()
        setSnapshot({ owner, failure: 'unauthorized' })
      }
    }
    request.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    if (check.expiresAt !== undefined) expireAt(check.expiresAt)
    if (!request.isCurrent()) return
    try {
      const result = await check.inspect(request.signal)
      if (!request.isCurrent()) return
      setSnapshot({ owner, result })
      if (result.expiresAt !== undefined) expireAt(result.expiresAt)
    } catch (failure) {
      clearTimeout(timer)
      if (request.isCurrent()) setSnapshot({ owner, failure: connectionFailure(failure) })
    }
  }

  const data = current?.result
  return (
    <>
      <Separator />
      <ListRow
        title={copy.check}
        subtitle={remote ? copy.register : kind}
        accessibilityLabel={[copy.check, remote ? copy.register : kind].join(' · ')}
        onPress={open}
      />
      {current && (
        <Sheet visible title={copy.title + ' · ' + kind} onClose={close}>
          <Group>
            {current.failure ? (
              <ListRow title={copy.reason} subtitle={copy[current.failure]} />
            ) : (
              <ListRow title={copy.status} value={data ? copy.online : copy.checking} />
            )}
            {data && (
              <>
                <Separator />
                <ListRow title={copy.version} value={data.version ?? copy.unknown} />
                {remote && (
                  <>
                    <Separator />
                    <ListRow title={copy.headless} value={data.headless === undefined ? copy.unknown : data.headless ? copy.yes : copy.no} />
                    <Separator />
                    <ListRow title={copy.browser} value={data.systemBrowser === undefined ? copy.unknown : data.systemBrowser ? copy.available : copy.missing} />
                    <Separator />
                    <ListRow title={copy.fonts} value={copy[data.chineseFonts ?? 'unknown']} />
                  </>
                )}
              </>
            )}
          </Group>
        </Sheet>
      )}
    </>
  )
}
