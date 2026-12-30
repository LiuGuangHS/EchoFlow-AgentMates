import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { useTranslation } from '@/i18n'
import { dateTimeInZone, isLegacyOneTimeTask } from '@/lib/scheduledTask'
import type { CronTask, TaskSchedule } from '@/types/task'
import { hostClockNotes, validScheduleInstant, validScheduleTimeZone } from '../../../../src/shared/taskSchedule'

type Props = {
  task: CronTask
  next: TaskSchedule
  touch?: boolean
  onClose: () => void
  onConfirm: () => void
}

export function ScheduleConversion({ task, next, touch, onClose, onConfirm }: Props) {
  const t = useTranslation()
  const current = task.schedule
  const wasOnce = current?.kind === 'once' || task.cronRunsOnce === true || isLegacyOneTimeTask(task)
  const notes = current || typeof task.cron !== 'string' ? [] : hostClockNotes(task.cron, next)
  const title = t('scheduledChat.review')

  function rule(label: string, schedule: TaskSchedule | undefined, once: boolean) {
    const zone = schedule && validScheduleTimeZone(schedule.timeZone) ? schedule.timeZone : undefined
    const zoneLabel = schedule ? zone ?? t('scheduledChat.invalidZone') : t('scheduledChat.deviceTime')
    let value = schedule?.kind === 'cron' ? schedule.expression : task.cron
    let localTime: string | undefined
    if (schedule?.kind === 'once') {
      // The UTC instant distinguishes repeated minutes when clocks turn back.
      if (validScheduleInstant(schedule.runAt)) {
        value = new Date(schedule.runAt).toISOString()
        if (zone) localTime = dateTimeInZone(schedule.runAt, zone).replace('T', ' ')
      } else {
        value = t('scheduledChat.invalidDate')
      }
    } else if (typeof value !== 'string' || !value.trim()) {
      value = t('newTask.invalidCron')
    }
    return (
      <div>
        <dt className="text-[13px] font-medium text-[var(--color-text-secondary)]">{label}</dt>
        <dd className="mt-1 font-medium text-[var(--color-text-primary)]">
          {t(once ? 'scheduledChat.once' : 'scheduledChat.repeating')} · {zoneLabel}
          {localTime && <span className="block tabular-nums">{localTime}</span>}
          <code className="block text-[13px] font-normal text-[var(--color-text-secondary)]">{value}</code>
        </dd>
      </div>
    )
  }

  const body = (
    <div className="text-sm leading-5 [overflow-wrap:anywhere]">
      <dl className="space-y-4">
        {rule(t('scheduledChat.originalRule'), current, wasOnce)}
        {rule(t('scheduledChat.newRule'), next, next.kind === 'once')}
      </dl>
      {notes.length > 0 && (
        <ul className="mt-4 list-disc space-y-1 border-t border-[var(--color-border)] pt-3 pl-4 text-[13px] text-[var(--color-text-secondary)]">
          {notes.map(note => <li key={note}>{t(`scheduledChat.${note}`)}</li>)}
        </ul>
      )}
    </div>
  )

  if (touch) {
    return (
      <MobileBottomSheet
        open
        title={title}
        closeLabel={t('common.close')}
        onClose={onClose}
        contentClassName="overscroll-contain px-4 py-3"
        footer={
          <div className="flex flex-wrap justify-end gap-2 px-4 pt-2 pb-[calc(env(safe-area-inset-bottom,0px)+8px)]">
            <Button variant="secondary" className="min-h-11 min-w-11" onClick={onClose}>{t('common.cancel')}</Button>
            <Button className="min-h-11 min-w-11" onClick={onConfirm}>{t('scheduledChat.confirm')}</Button>
          </div>
        }
      >
        {body}
      </MobileBottomSheet>
    )
  }

  return (
    <ConfirmDialog
      open
      title={title}
      body={body}
      confirmVariant="primary"
      confirmLabel={t('scheduledChat.confirm')}
      cancelLabel={t('common.cancel')}
      onClose={onClose}
      onConfirm={onConfirm}
    />
  )
}
