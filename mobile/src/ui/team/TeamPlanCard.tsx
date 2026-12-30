import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Alert, View } from 'react-native'
import { useFocusEffect } from 'expo-router'
import { isPhoneWorkspaceRoute, isPhoneWorkspaceSession } from '../../../../src/shared/phoneWorkspace'
import type { ApiClient } from '../../core/client'
import { FocusedRequests } from '../../core/focusedRequests'
import { phoneId } from '../../core/localRuntime'
import { loadTeamPlan, type TeamPlanRecord, type TeamPlanSurface } from '../../core/teamPlan'
import { Button, Callout, InlineError, useColors } from '../kit'
import { canOpenSessionInWorkspace, getWorkspaceBinding, openWorkspaceTarget, watchWorkspaceBinding } from '../navigation'
import { type } from '../palette'
import { Text } from '../Text'
import type { TeamPlanController } from './useTeamPlan'

export type TeamWorkspace = { client: ApiClient; sessionId: string; isCurrent(): boolean }

/**
 * 输入框上方的团队卡片，和桌面端一样不挡输入框和停止键：
 * 等确认 → 打开配置单；启动失败 → 重新审阅或取消；中断后可到同设备工作区恢复或结束团队。
 */
export function TeamPlanCard({
  plan,
  surface,
  team,
  ready,
  workspace,
  hostId = workspace?.client.host.id,
  onOpen,
}: {
  plan: TeamPlanRecord
  surface: TeamPlanSurface
  team: TeamPlanController
  ready: boolean
  workspace?: TeamWorkspace
  hostId?: string
  /** 打开配置单。 */
  onOpen(): void
}) {
  const colors = useColors()
  const locked = !ready || team.pending !== null
  const binding = useSyncExternalStore(watchWorkspaceBinding, () => getWorkspaceBinding(hostId), () => undefined)
  const host = workspace?.client.host
  // Drafts can change in place while the workspace document stays mounted.
  const recovery = !locked && surface === 'interrupted' && plan.state === 'interrupted' && team.plan === plan &&
    plan.pendingEnd === undefined && plan.teamName && plan.planId && plan.incarnationId &&
    Number.isSafeInteger(plan.revision) && plan.revision > 0 && isPhoneWorkspaceSession(plan.sessionId) &&
    binding && host?.auth === 'lan' && !host.page && host.id === hostId && workspace?.sessionId === plan.sessionId &&
    canOpenSessionInWorkspace(host.id, plan.sessionId) &&
    isPhoneWorkspaceRoute('POST', `/api/teams/${encodeURIComponent(plan.teamName)}/plan/recover`, host.id === phoneId)
    ? workspace : undefined
  const { current, owner } = useMemo(() => ({
    owner: new FocusedRequests(),
    current: () => !locked && (!workspace || workspace.isCurrent()) &&
      (binding ? binding() : !getWorkspaceBinding(hostId)) &&
      (!recovery || canOpenSessionInWorkspace(recovery.client.host.id, plan.sessionId)),
  }), [locked, workspace, binding, hostId, recovery, plan])
  const checking = useRef(false)
  const [handoff, setHandoff] = useState<'idle' | 'checking' | 'failed'>('idle')
  useLayoutEffect(() => () => owner.blur(), [owner])
  useFocusEffect(useCallback(() => {
    owner.focus()
    checking.current = false
    setHandoff('idle')
    return () => owner.blur()
  }, [owner]))

  async function openRecovery() {
    if (!recovery || checking.current || !current()) return
    const { client, sessionId } = recovery
    const request = owner.begin()
    if (!request) return
    checking.current = true
    setHandoff('checking')
    // The workspace accepts a session target only. Verify the interrupted run before leaving this card.
    const latest = await loadTeamPlan(client, sessionId, request.signal).catch(() => null)
    if (!request.isCurrent()) return
    const valid = current()
    if (valid && latest?.state === 'interrupted' && latest.pendingEnd === undefined &&
        latest.sessionId === sessionId && latest.teamName === plan.teamName && latest.planId === plan.planId &&
        latest.incarnationId === plan.incarnationId && latest.revision === plan.revision &&
        openWorkspaceTarget(client.host.id, { type: 'session', sessionId })) return
    checking.current = false
    setHandoff(valid ? 'failed' : 'idle')
  }

  if (surface === 'review') {
    const addition = !!plan.parentPlanId
    const names = plan.members.map((member) => member.name).join('、')
    return (
      <Callout icon="users">
        <View style={{ gap: 8 }}>
          <Text style={{ ...type.sub, fontWeight: '600', color: colors.attnInk }}>
            {addition ? '要追加的成员等你确认' : '团队组好了，等你确认'}
          </Text>
          <Text numberOfLines={2} style={{ ...type.meta, color: colors.attnInk }}>
            {plan.members.length} 位成员 · {plan.tasks.length} 项任务{names ? `：${names}` : ''}
          </Text>
          <View style={{ flexDirection: 'row', justifyContent: 'flex-end' }}>
            <Button title="查看并配置" size="sm" pill onPress={onOpen} />
          </View>
        </View>
      </Callout>
    )
  }
  const failed = surface === 'failed'
  const retryEnd = plan.pendingEnd !== undefined
  // 启动失败的原因具体到成员和退出码，要给人看；中断的原因是固定说法，标题已经讲清楚。
  const detail = failed ? plan.launch?.error : undefined
  function end() {
    if (checking.current || !current()) return
    const confirmation = owner.begin()
    if (!confirmation) return
    const finish = (confirmed: boolean) => {
      if (!confirmation.isCurrent()) return
      owner.invalidate()
      if (confirmed && current()) void team.act('end')
    }
    Alert.alert(retryEnd ? '继续结束这个团队？' : '结束这个团队？', '会停掉所有成员并删除团队，成员的对话记录会保留。', [
      { text: '再想想', style: 'cancel', onPress: () => finish(false) },
      { text: '结束团队', style: 'destructive', onPress: () => finish(true) },
    ])
  }
  return (
    <Callout tone={failed ? 'error' : 'info'}>
      <View style={{ gap: 8 }}>
        <Text style={{ ...type.sub, fontWeight: '600', color: failed ? colors.err : colors.ink }}>
          {failed ? `团队「${plan.teamName}」没能启动` : `团队「${plan.teamName}」已中断，已开始的任务不会自动重跑`}
        </Text>
        {detail ? (
          <Text selectable numberOfLines={4} style={{ ...type.meta, color: colors.err }}>
            {detail}
          </Text>
        ) : null}
        <InlineError text={team.error || (handoff === 'failed' ? '无法确认当前团队和工作区，请重新打开会话核对。' : '')} />
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8 }}>
          {failed ? (
            <>
              <Button
                title="取消团队"
                size="sm"
                variant="outline"
                pill
                disabled={locked}
                busy={team.pending === 'cancel'}
                onPress={() => void team.act('cancel')}
              />
              <Button
                title="重新审阅"
                size="sm"
                pill
                disabled={locked}
                busy={team.pending === 'retry'}
                onPress={() => {
                  void team.act('retry').then((done) => {
                    if (done) onOpen()
                  })
                }}
              />
            </>
          ) : (
            <>
              {recovery && (
                <Button title="去工作区恢复团队" size="sm" pill busy={handoff === 'checking'}
                  disabled={handoff === 'checking'} onPress={openRecovery} />
              )}
              <Button
                title={retryEnd ? '重试结束团队' : '结束团队'}
                size="sm"
                variant="danger"
                pill
                disabled={locked || handoff === 'checking'}
                busy={team.pending === 'end'}
                onPress={end}
              />
            </>
          )}
        </View>
      </View>
    </Callout>
  )
}
