import { Pressable, View } from 'react-native'
import { latestRunLine, type RunSummary, type ScheduledTask } from '../../core/schedulesView'
import { Switch, useColors } from '../kit'
import { type } from '../palette'
import { Text } from '../Text'
import { DotLine, ScheduleLine, scheduleTarget } from './parts'

/** 定时任务列表一行：名称 · 计划与项目 · 最近运行；右侧开关。点行进入详情。 */
export function ScheduleRow({
  task,
  phoneProject,
  run,
  enabled,
  now,
  disabled,
  onOpen,
  onToggle,
}: {
  task: ScheduledTask
  phoneProject?: string
  run?: RunSummary
  enabled: boolean
  now: Date
  disabled?: boolean
  onOpen(): void
  onToggle(value: boolean): void
}) {
  const colors = useColors()
  const name = task.name || '未命名任务'
  const completed = task.scheduleState === 'completed'
  const line = latestRunLine(run, task, now)
  const blocked = task.reviewState?.blocked
  const review = !!(blocked || task.reviewState?.pending || run?.review)
  const attention = (enabled || review) && line.tone === 'attn'
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={attention || review ? `打开 ${name}，${line.text}` : `打开 ${name}`}
        onPress={onOpen}
        style={({ pressed }) => ({ flex: 1, minWidth: 0, gap: 3, opacity: pressed ? 0.6 : 1 })}
      >
        <Text
          numberOfLines={1}
          style={{ ...type.headline, fontWeight: '500', color: enabled ? colors.ink : colors.ink2 }}
        >
          {name}
        </Text>
        <ScheduleLine
          task={task}
          extras={[scheduleTarget(task, phoneProject), completed ? (review ? '计划已结束' : '已完成') : enabled || blocked ? '' : '已暂停']}
          color={enabled ? colors.ink2 : colors.ink3}
        />
        {attention ? (
          <Text style={{ ...type.meta, color: colors.ink2 }}>{line.text}</Text>
        ) : (enabled || review) && <DotLine tone={line.tone} text={line.text} />}
      </Pressable>
      {!completed && !blocked && (
        <Switch
          label={`启用${name}`}
          value={enabled}
          disabled={disabled}
          onValueChange={onToggle}
        />
      )}
    </View>
  )
}
