import { useState } from 'react'
import { ScrollView, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { ScheduledTask } from '../../core/operations'
import { scheduleDraftForTask, scheduleUpdate } from '../../core/scheduleDraft'
import { legacyTaskMode } from '../../core/schedulesView'
import { Button, Callout, InlineError, PageSheet } from '../kit'
import { KeyboardViewport } from '../KeyboardViewport'
import { ScheduleFields } from './ScheduleFields'

export function EditTimeSheet({ visible, task, busy, error, onSave, onClose }: {
  visible: boolean
  task: ScheduledTask
  busy: boolean
  error: string
  onSave(update: NonNullable<ReturnType<typeof scheduleUpdate>>): void
  onClose(): void
}) {
  const insets = useSafeAreaInsets()
  // Keep the revision the user opened; background refresh must not authorize overwriting a newer plan.
  const [original] = useState(task)
  const legacy = legacyTaskMode(original)
  const [draft, setDraft] = useState(() => scheduleDraftForTask(task))
  const [invalid, setInvalid] = useState('')
  const save = () => {
    if (busy) return
    try {
      const update = scheduleUpdate(draft, original)
      const schedule = update && 'schedule' in update ? update.schedule : undefined
      if (schedule?.kind === 'once' && [original, task].some(item =>
        item.scheduleState === 'completed' && item.schedule?.kind === 'once' &&
        Date.parse(item.schedule.runAt) === Date.parse(schedule.runAt)
      )) {
        setInvalid('这次计划已完成，请选择其他未来时间。')
        return
      }
      setInvalid('')
      if (update) onSave(update)
      else onClose()
    } catch (e) { setInvalid((e as Error).message) }
  }
  return <PageSheet visible={visible} onClose={() => { if (!busy) onClose() }} title="改执行时间">
    <KeyboardViewport style={{ flex: 1 }}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, gap: 12 }}>
        {legacy && draft.legacy && draft.frequency !== 'once' ? <Callout>旧计划沿用电脑本地时区，{legacy === 'once' ? '只运行一次' : '按原规则重复'}。选择快捷计划、仅一次或指定时区后，将使用新的执行计划。</Callout> : null}
        <ScheduleFields value={draft} originalSchedule={original.schedule} disabled={busy} onChange={value => { setDraft(value); setInvalid('') }} />
        <InlineError text={invalid || error} />
      </ScrollView>
      <View style={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: Math.max(insets.bottom, 16) }}><Button title="保存" size="lg" busy={busy} onPress={save} /></View>
    </KeyboardViewport>
  </PageSheet>
}
