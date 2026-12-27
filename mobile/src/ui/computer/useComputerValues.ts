import { useCallback, useState } from 'react'
import { useFocusEffect } from 'expo-router'
import type { ApiClient } from '../../core/client'
import { runningTaskCount } from '../../core/hostActivity'
import { phoneId } from '../../core/localRuntime'
import type { ScheduledTask } from '../../core/operations'
import type { ProviderList } from '../../core/runtimeCatalog'
import { useHostActivityLoader } from '../activity/useHostActivityLoader'
import { scheduleSummary } from '../home/homeModel'
import { errorText } from '../theme'
import { readAutoQuestion, type AutoQuestion } from '../settings/settingsModel'
import { activitySummary, modelDisplayName } from './computerModel'

export type ComputerKey =
  | 'model'
  | 'effort'
  | 'mode'
  | 'autoQuestion'
  | 'schedules'
  | 'activity'

export type ComputerValues = {
  model?: string
  effort?: string
  mode?: string
  autoQuestion?: AutoQuestion
  schedules?: string
  activity?: string
  errors: Partial<Record<ComputerKey, string>>
}

const empty: ComputerValues = { errors: {} }

export async function currentModelName(client: ApiClient, signal: AbortSignal, timeoutMs = 6000) {
  const options = { signal, timeoutMs }
  if (client.host.id === phoneId) {
    // 尚未配置服务商时，models/current 的兜底模型不能用于本机新任务。
    const { activeId, providers } = await client.get<ProviderList>('/api/providers', options)
    if (!providers.some(provider => provider.id === activeId && provider.hasApiKey)) return '未配置'
  }
  const { model } = await client.get<{ model: { id: string; name?: string } }>('/api/models/current', options)
  return modelDisplayName(model)
}

/**
 * 设备设置概况，每次页面聚焦时重新读取。按设备 id 存放，每项独立读，一项失败不影响其他。
 */
export function useComputerValues(client: ApiClient | null) {
  const loadActivity = useHostActivityLoader()
  const [state, setState] = useState<{ hostId: string; values: ComputerValues } | null>(null)
  const hostId = client?.host.id

  useFocusEffect(
    useCallback(() => {
      if (!client) return
      const controller = new AbortController()
      const signal = controller.signal
      const id = client.host.id
      const merge = (patch: Partial<ComputerValues>, failed?: ComputerKey, message?: string) => {
        if (signal.aborted) return
        setState((current) => {
          const base = current?.hostId === id ? current.values : empty
          const errors = { ...base.errors }
          const keys = Object.keys(patch) as ComputerKey[]
          for (const key of keys) delete errors[key]
          if (failed) errors[failed] = message ?? ''
          return { hostId: id, values: { ...base, ...patch, errors } }
        })
      }
      const read = <T,>(
        key: ComputerKey,
        load: Promise<T>,
        apply: (value: T) => Partial<ComputerValues>
      ) =>
        load
          .then((value) => merge(apply(value)))
          .catch((e) => merge({ [key]: undefined }, key, errorText(e)))

      void read('model', currentModelName(client, signal), (model) => ({ model }))
      void read('effort', client.get<{ level: string }>('/api/effort', { signal }), (value) => ({
        effort: value.level,
      }))
      void read(
        'mode',
        client.get<{ mode: string }>('/api/permissions/mode', { signal }),
        (value) => ({ mode: value.mode })
      )
      void read(
        'autoQuestion',
        client.get<{ autoQuestion?: unknown }>('/api/settings/user', { signal }),
        (value) => ({ autoQuestion: readAutoQuestion(value) })
      )
      if (id !== phoneId) {
        void read(
          'schedules',
          client.get<{ tasks: ScheduledTask[] }>('/api/scheduled-tasks', { signal }),
          (value) => ({ schedules: scheduleSummary(value.tasks ?? [], new Date()) })
        )
      }
      void read(
        'activity',
        loadActivity(client, signal),
        ({ sessions, groups }) => ({
          activity: activitySummary({
            running: runningTaskCount(groups),
            read: groups.length,
            total: sessions.length,
          }) ?? '暂时读不到',
        })
      )
      return () => controller.abort()
    }, [client, loadActivity])
  )

  /** 本页写成功后直接更新本地值，不等下次聚焦重读。 */
  const patch = useCallback(
    (next: Partial<Omit<ComputerValues, 'errors'>>) =>
      setState((current) =>
        current && current.hostId === hostId
          ? { hostId: current.hostId, values: { ...current.values, ...next } }
          : current
      ),
    [hostId]
  )
  return { values: state && state.hostId === hostId ? state.values : empty, patch }
}
