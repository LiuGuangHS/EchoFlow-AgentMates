import { useCallback, useState } from 'react'
import { useFocusEffect } from 'expo-router'
import type { ApiClient } from '../../core/client'
import { currentModelName } from '../computer/useComputerValues'

type Info = { client: ApiClient; model?: string; expiresAt?: number }

/** 聚焦和手动下拉时读取默认模型与公网配对期限，独立于任务列表的定时轮询。 */
export function useHostCardInfo(client: ApiClient | null) {
  const [info, setInfo] = useState<Info | null>(null)
  const [revision, setRevision] = useState(0)
  const [finished, setFinished] = useState(0)
  useFocusEffect(
    useCallback(() => {
      if (!client) return
      const controller = new AbortController()
      const { signal } = controller
      const put = (patch: Partial<Info>) => {
        if (!signal.aborted)
          setInfo((current) => ({
            ...(current?.client === client ? current : {}),
            ...patch,
            client,
          }))
      }
      const modelRequest = currentModelName(client, signal)
        .then((model) => put({ model: model || undefined }))
        .catch(() => put({ model: undefined }))
      const pairingRequest = client.host.auth === 'remote' && client
        .get<{ authenticated?: boolean; expiresAt?: number }>('/api/public-access/session', {
          signal,
          timeoutMs: 6000,
        })
        .then((result) => put({ expiresAt: result.authenticated ? result.expiresAt : undefined }))
        .catch(() => put({ expiresAt: undefined }))
      void Promise.all([modelRequest, pairingRequest]).then(() => {
        if (!signal.aborted) setFinished(revision)
      })
      return () => controller.abort()
    }, [client, revision])
  )
  const current = info?.client === client ? info : null
  return {
    model: current?.model,
    expiresAt: current?.expiresAt,
    refreshing: !!client && revision !== finished,
    refresh: () => setRevision(value => value + 1),
  }
}
