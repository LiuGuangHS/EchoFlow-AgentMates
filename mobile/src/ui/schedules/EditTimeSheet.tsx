import { useLayoutEffect, useRef, useState } from 'react'
import { ScrollView, View, type ScrollViewInstance } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { ScheduledTask } from '../../core/operations'
import { scheduleDraftForTask, scheduleUpdate, type ScheduleDraft } from '../../core/scheduleDraft'
import { legacyConversionSummary, legacyTaskMode } from '../../core/schedulesView'
import type { TaskSchedule } from '../../../../src/shared/taskSchedule'
import { Button, Callout, InlineError, PageSheet, TextButton } from '../kit'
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
  const zonedOnce = original.schedule?.kind === 'cron' && original.cronRunsOnce === true
  const [draft, setDraft] = useState(() => scheduleDraftForTask(task))
  const [conversion, setConversion] = useState<ScheduleDraft | null>(null)
  const [pending, setPending] = useState<{ task: ScheduledTask; schedule: TaskSchedule } | null>(null)
  const activeReview = useRef<TaskSchedule | null>(null)
  const scroll = useRef<ScrollViewInstance>(null)
  const [invalid, setInvalid] = useState('')
  const changed = task.id !== original.id || task.createdAt !== original.createdAt ||
    (task.cronRunsOnce === true) !== (original.cronRunsOnce === true) ||
    (!original.schedule && original.revision === undefined &&
      (task.cron !== original.cron || task.recurring !== original.recurring || !!task.schedule))
  const submitError = changed ? '任务已变化，请重新打开。' : invalid || error
  const editable = visible && !busy && !changed
  // 只撤销旧快照的确认，保留打开时的版本、原稿和转换稿。
  const review = editable && pending &&
    pending.task.revision === task.revision && pending.task.cron === task.cron &&
    pending.task.recurring === task.recurring && pending.task.schedule?.kind === task.schedule?.kind
    ? pending.schedule : null
  if (pending && !review) setPending(null)
  const canSave = useRef(editable)
  // The projection can arrive at the same revision, invalidating even a pending first tap.
  useLayoutEffect(() => {
    canSave.current = editable
    activeReview.current = review
    return () => {
      canSave.current = false
      activeReview.current = null
    }
  }, [editable, review])
  const cancelReview = () => {
    activeReview.current = null
    setPending(null)
  }
  const close = () => {
    if (busy) return
    cancelReview()
    onClose()
  }
  const change = (value: ScheduleDraft) => {
    cancelReview()
    setInvalid('')
    if (!original.schedule && (!value.legacy || value.frequency === 'once')) {
      setConversion(value)
    } else {
      setConversion(null)
      setDraft(value)
    }
  }
  const save = (confirmed: TaskSchedule | null = null) => {
    if (!canSave.current || activeReview.current !== confirmed) return
    cancelReview()
    try {
      const update = scheduleUpdate(conversion ?? draft, original)
      const schedule = update && 'schedule' in update ? update.schedule : undefined
      if (schedule?.kind === 'once' && [original, task].some(item =>
        item.scheduleState === 'completed' && item.schedule?.kind === 'once' &&
        Date.parse(item.schedule.runAt) === Date.parse(schedule.runAt)
      )) {
        setInvalid('这次计划已完成，请选择其他未来时间。')
        return
      }
      setInvalid('')
      if (schedule && !confirmed && (!original.schedule || (zonedOnce && schedule.kind === 'cron'))) {
        setPending({ task, schedule })
        scroll.current?.scrollTo({ y: 0, animated: false })
        return
      }
      if (update) onSave(update)
      else onClose()
    } catch (e) { setInvalid((e as Error).message) }
  }
  return <PageSheet
    visible={visible}
    onClose={close}
    title="改执行时间"
    dismissable={!busy}
  >
    <KeyboardViewport style={{ flex: 1 }}>
      <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, gap: 12 }}>
        {review && <>
          <Callout>{legacyConversionSummary(original, review)}</Callout>
          <Button title="确认转换" busy={busy} onPress={() => save(review)} />
          <Button title="继续编辑" variant="outline" onPress={cancelReview} />
        </>}
        {!review && conversion && <Callout>保存前请核对新计划的时区和执行次数。确认转换后生效。</Callout>}
        {!review && zonedOnce && draft.frequency !== 'once' && <Callout>原计划只运行一次。修改 Cron 规则或时区会改为循环。若仍只运行一次，请选「仅一次」并指定日期。</Callout>}
        {!conversion && legacy && <Callout>{`旧计划沿用电脑本地时区，${legacy === 'once' ? '只运行一次' : '按原规则重复'}。选择快捷计划、仅一次或指定时区后，可预览转换。`}</Callout>}
        {conversion ? <TextButton title="恢复电脑本地时间" disabled={busy} onPress={() => change(draft)} /> : null}
        <ScheduleFields
          value={conversion ?? draft}
          originalSchedule={original.schedule}
          disabled={!editable}
          cronRunsOnce={zonedOnce}
          submitError={submitError}
          legacyMode={legacy}
          hostDraft={conversion ? draft : undefined}
          onChange={change}
        />
        <InlineError text={submitError} />
      </ScrollView>
      {!review && <View style={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: Math.max(insets.bottom, 16) }}>
        <Button title="保存" size="lg" disabled={changed} busy={busy} onPress={() => save()} />
      </View>}
    </KeyboardViewport>
  </PageSheet>
}
