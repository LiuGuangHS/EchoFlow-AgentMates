import { useEffect, useState } from 'react'
import type { ApiClient } from '../../core/client'
import { phoneId } from '../../core/localRuntime'
import type { TeamsSetting } from './runLogic'

/**
 * 当前设备有没有开 Agent 团队。`epoch` 变化时（每次打开运行方式）重新读取；
 * 读到「已关闭」而草稿里还留着团队时，立刻关掉，免得发出去的消息带着不会生效的团队要求。
 */
export function useTeamsSetting(
  client: ApiClient | null,
  epoch: number,
  armed: boolean,
  onDisarm: () => void
): TeamsSetting {
  const [result, setResult] = useState<{ client: ApiClient; epoch: number; setting: TeamsSetting } | null>(null)
  const setting = result?.client === client && result.epoch === epoch ? result.setting : 'unknown'
  useEffect(() => {
    if (!client) return
    const controller = new AbortController()
    client
      .get<{ agentTeamsEnabled?: boolean }>('/api/settings/user', { signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted) return
        // 本机服务会返回解析后的布尔值，旧版电脑可能没有这个字段。
        if (client.host.id === phoneId && typeof value.agentTeamsEnabled !== 'boolean') {
          setResult({ client, epoch, setting: 'error' })
          return
        }
        setResult({ client, epoch, setting: value.agentTeamsEnabled === false ? 'off' : 'on' })
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ client, epoch, setting: 'error' })
      })
    return () => controller.abort()
  }, [client, epoch])
  useEffect(() => {
    if (setting === 'off' && armed) onDisarm()
  }, [setting, armed, onDisarm])
  return setting
}
