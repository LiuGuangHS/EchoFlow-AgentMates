import { useCallback, useMemo, useState } from 'react'
import { AppState } from 'react-native'
import { useFocusEffect } from 'expo-router'
import { useConnection } from '../../state/AppContext'
import { ApiError, connectionFailure, type ApiClient, type ConnectionDiagnostics } from '../../core/client'
import type { Host } from '../../core/types'
import { brandCopy, credentialErrorText } from '../brandCopy'
import { credentialHostCheck, type HostCheck } from './homeModel'

/** 同一设备 ID 换址或更换凭据后，旧连接的在线时间也随之失效。 */
const lastOnline = new WeakMap<ApiClient, number>()
type CheckedHost = HostCheck & { inspect?: (signal: AbortSignal) => Promise<ConnectionDiagnostics> }

/**
 * 每台电脑的连通检查：聚焦时立即检查，之后每 20 秒、回到前台时再查。
 * 公网连接额外读取授权到期时间；在线时读取正在跑和等你的任务数。
 */
export function useHostCheck(host: Host, refresh = 0): CheckedHost {
  const connection = useConnection(host.id)
  const { error, credentialIssue } = connection
  const client = !error && connection.host === host && connection.client?.host.id === host.id &&
    connection.client.host.url === host.url && connection.client.host.auth === host.auth ? connection.client : null
  const owner = useMemo(() => ({ client, refresh }), [client, refresh])
  const [snapshot, setSnapshot] = useState<{ owner: typeof owner; status: HostCheck }>()
  useFocusEffect(
    useCallback(() => {
      const active = owner.client
      if (!active) return
      const controller = new AbortController()
      const setStatus = (status: HostCheck) => setSnapshot({ owner, status })
      let timer: ReturnType<typeof setTimeout>
      let checking = false
      const check = async () => {
        if (checking || controller.signal.aborted) return
        checking = true
        try {
          let expiresAt: number | undefined
          if (active.host.auth === 'remote') {
            const result = await active.get<{
              authenticated: boolean
              expiresAt?: number
            }>('/api/public-access/session', {
              signal: controller.signal,
              timeoutMs: 6000,
            })
            if (typeof result?.authenticated !== 'boolean' ||
                (result.expiresAt !== undefined && !Number.isSafeInteger(result.expiresAt)))
              throw new ApiError('无效的配对回执', 0, 'INVALID_RESPONSE')
            if (!result.authenticated || (result.expiresAt !== undefined && result.expiresAt <= Date.now()))
              throw new ApiError('授权已失效，请重新配对', 401)
            expiresAt = result.expiresAt
          } else if ((await active.verify({ signal: controller.signal, timeoutMs: 6000 }))?.ok !== true) {
            throw new ApiError('无效的连接回执', 0, 'INVALID_RESPONSE')
          }
          if (controller.signal.aborted) return
          const checkedAt = Date.now()
          lastOnline.set(active, checkedAt)
          setStatus({ state: 'online', expiresAt, checkedAt })
          try {
            const live = await active.get<{
              sessions: { activityState: string }[]
            }>('/api/sessions/live-status', {
              signal: controller.signal,
              timeoutMs: 6000,
            })
            if (!controller.signal.aborted)
              setStatus({
                state: 'online',
                expiresAt,
                checkedAt,
                waiting: live.sessions.filter((row) => row.activityState === 'waiting').length,
                running: live.sessions.filter((row) => row.activityState === 'running').length,
              })
          } catch {
            /* Older desktops can still be connected without live activity metadata. */
          }
        } catch (failure) {
          if (!controller.signal.aborted)
            setStatus({
              state:
                failure instanceof ApiError && [401, 403].includes(failure.status)
                  ? 'unauthorized'
                  : 'offline',
              message: brandCopy().diagnostics[connectionFailure(failure)],
              lastOnlineAt: lastOnline.get(active),
            })
        } finally {
          checking = false
          if (!controller.signal.aborted) timer = setTimeout(check, 20000)
        }
      }
      setStatus({ state: 'checking' })
      void check()
      const listener = AppState.addEventListener('change', (state) => {
        if (state === 'active') {
          clearTimeout(timer)
          void check()
        }
      })
      return () => {
        controller.abort()
        clearTimeout(timer)
        listener.remove()
      }
    }, [owner])
  )
  const status = snapshot?.owner === owner ? snapshot.status : undefined
  const expiresAt = status?.expiresAt
  // 诊断复用本行刚核验的凭据和配对期限，轮询更新任务数不重建检查。
  const inspect = useMemo(() => {
    if (!client || host.page || status?.state !== 'online') return
    return (signal: AbortSignal) => client.connectionDiagnostics(signal, undefined, expiresAt)
  }, [client, host.page, status?.state, expiresAt])
  if (error) return credentialHostCheck(credentialErrorText(credentialIssue), credentialIssue)
  return status ? { ...status, inspect } : { state: 'checking' }
}
