import { ScrollView, View, useWindowDimensions } from 'react-native'
import { dayTimeLabel, reviewRangeLabel, reviewResult, type RunSummary } from '../../core/schedulesView'
import { Button, InlineError, Mono, Sheet, type, useColors } from '../kit'
import { Text } from '../Text'

/** 审查记录先展示范围，再由用户打开关联会话。错误与输出分别展示。 */
export function RunResultSheet({ run, onClose, onOpenSession }: {
  run: RunSummary | null
  onClose(): void
  onOpenSession(sessionId: string): void
}) {
  const colors = useColors()
  const { height } = useWindowDimensions()
  const review = run && reviewResult(run)
  const range = reviewRangeLabel(run?.review?.range)
  const sessionId = run?.sessionId
  const output = run?.output && (
    <Mono selectable style={{ ...type.code, color: colors.ink }}>{run.output}</Mono>
  )
  return (
    <Sheet visible={!!run} onClose={onClose} scroll={!!review}>
      {run && (
        <View style={{ gap: 12 }}>
          <View style={{ alignItems: 'center', gap: 2, paddingTop: 6, paddingBottom: 4 }}>
            <Text style={[type.nav, { color: colors.ink }]}>{review?.text ?? '执行结果'}</Text>
            <Text numberOfLines={1} style={{ ...type.caption, color: colors.ink3 }}>
              {[run.taskName, dayTimeLabel(run.startedAt)].filter(Boolean).join(' · ')}
            </Text>
          </View>
          {range ? (
            <Text selectable style={{ ...type.sub, color: colors.ink }}>{range}</Text>
          ) : null}
          {review && sessionId ? (
            <Button title="打开关联会话" variant="secondary" onPress={() => onOpenSession(sessionId)} />
          ) : null}
          <InlineError text={run.error} />
          {review ? (
            output ? <View style={{ padding: 12, borderRadius: 12, backgroundColor: colors.code }}>{output}</View> : null
          ) : output ? (
            <ScrollView
              style={{ maxHeight: height * 0.55, borderRadius: 12, backgroundColor: colors.code }}
              contentContainerStyle={{ padding: 12 }}
            >
              {output}
            </ScrollView>
          ) : !run.error ? (
            <Text style={{ ...type.sub, color: colors.ink3, textAlign: 'center', paddingVertical: 12 }}>
              暂无输出记录。
            </Text>
          ) : null}
        </View>
      )}
    </Sheet>
  )
}
