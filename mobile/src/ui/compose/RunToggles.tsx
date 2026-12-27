import { useCallback, useEffect, useRef, useState } from 'react'
import { View } from 'react-native'
import { Text } from '../Text'
import { Button, Sheet, Switch, useColors } from '../kit'
import type { ApiClient } from '../../core/client'
import { phoneId } from '../../core/localRuntime'
import type { ComputerUse } from '../../core/useComputerUse'
import { ComputerUseConsent, ComputerUseRow } from '../ComputerUseControl'
import { runSheetReasons, teamNote } from './runLogic'
import { useTeamsSetting } from './useTeamsSetting'

/**
 * 「＋」里「运行方式」那一组：Agent 团队和操作电脑都选择进下一条消息。
 * 操作电脑的全局授权只在首次启用时确认，与本条选择独立。
 * 和桌面端一致，这两个开关属于「这次带什么」，不放在模型和权限的底单里。
 * `visible` 为真时重新读取团队设置，连接电脑时还要核对电脑授权状态。
 */
export function RunToggles({
  visible,
  client,
  team,
  onTeam,
  lean,
  computer,
  computerSelected,
  onComputerSelected,
  accepted,
  onAccept,
}: {
  visible: boolean
  client: ApiClient | null
  team: boolean
  onTeam(value: boolean): void
  lean: boolean
  computer: ComputerUse
  computerSelected: boolean
  onComputerSelected(value: boolean): void
  /** 费用确认已经点过「使用团队」。状态在「＋」底单这一层，进二级页、搜索再返回不会重置。 */
  accepted: boolean
  onAccept(): void
}) {
  const colors = useColors()
  const local = client?.host?.id === phoneId
  const [teamConsent, setTeamConsent] = useState<{ client: ApiClient } | null>(null)
  // 每次打开都重读当前设备的设置，在渲染期间调整，避免 effect 里再 setState。
  const [shown, setShown] = useState(visible)
  const [epoch, setEpoch] = useState(0)
  if (shown !== visible) {
    setShown(visible)
    setTeamConsent(null)
    if (visible) setEpoch(epoch + 1)
  }
  const { refresh } = computer
  useEffect(() => {
    if (visible && !local) refresh()
  }, [visible, local, refresh])
  const disarm = useCallback(() => onTeam(false), [onTeam])
  const teams = useTeamsSetting(client, epoch, team, disarm)
  const reasons = runSheetReasons({ lean, teams, local })
  const confirming = visible && !!teamConsent && teamConsent.client === client && !reasons.team
  if (teamConsent && !confirming) setTeamConsent(null)
  const pending = useRef<typeof teamConsent>(null)
  useEffect(() => {
    pending.current = teamConsent
    return () => { pending.current = null }
  }, [teamConsent])

  function toggleTeam(value: boolean) {
    if (!visible || !client || reasons.team) return
    if (!value) onTeam(false)
    else if (accepted) onTeam(true)
    else if (client) setTeamConsent({ client })
  }

  return (
    <>
      <View style={{ backgroundColor: colors.card, borderRadius: 16, overflow: 'hidden' }}>
        <View style={{ minHeight: 60, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14 }}>
          <View style={{ flex: 1, gap: 2, paddingVertical: 8 }}>
            <Text style={{ fontSize: 16, color: colors.ink }}>Agent 团队</Text>
            <Text style={{ fontSize: 13, lineHeight: 18, color: colors.ink3 }}>{teamNote(reasons.team)}</Text>
          </View>
          <Switch label="Agent 团队" value={team} disabled={!client || !!reasons.team} onValueChange={toggleTeam} />
        </View>
        {!local && (
          <>
            <View style={{ height: 1, backgroundColor: colors.hair, marginLeft: 14 }} />
            <ComputerUseRow computer={computer} selected={computerSelected} onSelected={onComputerSelected} />
          </>
        )}
      </View>
      <Sheet visible={confirming} onClose={() => setTeamConsent(null)} title="使用 Agent 团队">
        <Text style={{ fontSize: 15, lineHeight: 23, color: colors.ink }}>
          {local ? '下一条消息会请求组建团队。成员启动后会独立调用模型，可能增加用量和费用。'
            : '队长会拆分任务并协调多个成员。每个成员会独立调用模型，可能增加用量和费用。'}
        </Text>
        <Button
          title="使用团队"
          onPress={() => {
            if (!confirming || pending.current !== teamConsent) return
            pending.current = null
            onAccept()
            setTeamConsent(null)
            onTeam(true)
          }}
        />
        <Button title="取消" variant="secondary" onPress={() => setTeamConsent(null)} />
      </Sheet>
      {!local && <ComputerUseConsent computer={computer} />}
    </>
  )
}
