import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AppState } from 'react-native'
import { useFocusEffect } from 'expo-router'
import { ApiError, type ApiClient, type RemoteHostStatus } from '../../core/client'
import { FocusedRequests } from '../../core/focusedRequests'
import type { HostCheck } from '../home/homeModel'

type Snapshot = {
  owner: FocusedRequests
  status?: RemoteHostStatus
  error?: string
  expired?: boolean
}

function statusError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 403) return '这台电脑当前不允许查看授权状态。'
    if (error.status === 409) return '电脑或配对设备已变更，请重新连接。'
    if (error.status === 404 || error.status === 426) return '当前电脑版本不支持查看授权状态。'
    if (error.code === 'TIMEOUT') return '读取授权状态超时，请重试。'
    if (error.code === 'NETWORK_ERROR' || error.status >= 500) return '无法连接电脑，请检查电脑和网络。'
    if (error.code === 'INVALID_RESPONSE') return '电脑返回的授权状态无效，请重试。'
  }
  return '无法核验授权状态，请重试。'
}

/** 点击后只在本页、同一连接内重验。普通连通检查的轮询不触发握手。 */
export function useRemoteHostStatus(client: ApiClient | null, check: HostCheck, now: number) {
  const source = useMemo(() => ({ client, owner: new FocusedRequests() }), [client])
  const opened = useRef<FocusedRequests | null>(null)
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const { owner } = source
  const current = snapshot?.owner === owner ? snapshot : undefined
  const deadline = check.expiresAt
  const online = check.state === 'online'

  const refresh = useCallback(async () => {
    if (!source.client) return
    const request = owner.begin()
    if (!request) return
    opened.current = owner
    setSnapshot({ owner })
    let timer: ReturnType<typeof setTimeout> | undefined
    const watch = (expiresAt: number) => {
      if (!request.isCurrent()) return
      clearTimeout(timer)
      const delay = expiresAt - Date.now()
      if (delay > 0) {
        // A 30-day pairing outlives a signed 32-bit timer.
        timer = setTimeout(() => watch(expiresAt), Math.min(delay, 2_147_483_647))
      } else {
        owner.invalidate()
        opened.current = null
        setSnapshot({ owner, expired: true })
      }
    }
    request.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
    if (deadline !== undefined) watch(deadline)
    if (!request.isCurrent()) return
    try {
      const status = await source.client.remoteHostStatus(request.signal)
      if (!request.isCurrent()) return
      setSnapshot({ owner, status })
      watch(Math.min(status.expiresAt, deadline ?? Infinity))
    } catch (error) {
      if (!request.isCurrent()) return
      clearTimeout(timer)
      opened.current = null
      setSnapshot({ owner, expired: error instanceof ApiError && error.status === 401, error: statusError(error) })
    }
  }, [source, owner, deadline])

  const cancel = useCallback(() => {
    owner.blur()
    setSnapshot(value => value?.owner === owner ? undefined : value)
  }, [owner])
  useLayoutEffect(() => () => owner.blur(), [owner, online])
  useFocusEffect(useCallback(() => {
    if (!client || !online) return
    let active = false
    function visibility(state: string | null | undefined) {
      if (state === 'inactive' || active === (state === 'active')) return
      active = state === 'active'
      if (!active) return cancel()
      owner.focus()
      if (opened.current === owner) void refresh()
    }
    visibility(AppState.currentState)
    const subscription = AppState.addEventListener('change', visibility)
    return () => {
      subscription.remove()
      cancel()
    }
  }, [client, online, owner, refresh, cancel]))

  const expiresAt = Math.min(deadline ?? Infinity, current?.status?.expiresAt ?? Infinity)
  const expired = current?.expired || expiresAt <= Math.max(now, check.checkedAt ?? 0)
  return {
    status: online && !expired ? current?.status : undefined,
    error: expired ? '公网授权已失效，请重新配对。' : current?.error,
    loading: !!current && !current.status && !current.error && !expired,
    expired,
    refresh,
    cancel,
  }
}
