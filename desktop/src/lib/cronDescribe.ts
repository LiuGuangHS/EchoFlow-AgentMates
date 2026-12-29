/**
 * Cron expression utilities: human-readable description & validation.
 * Works with standard 5-field cron: minute hour day-of-month month day-of-week
 */

import type { TranslationKey } from '../i18n'
import { parseCronExpression } from '../../../src/shared/cron'
import { parseCron as parseSchedule, type ParsedCron } from '../../../src/shared/taskSchedule'

type TFunc = (key: TranslationKey, params?: Record<string, string | number>) => string

function pad(n: number): string {
  return n.toString().padStart(2, '0')
}

function formatTime(hour: number, minute: number): string {
  return `${pad(hour)}:${pad(minute)}`
}

export function parseCron(cron: string, legacyClock = false): ParsedCron {
  const parsed = parseSchedule(cron)
  if (parsed.frequency !== 'specificDays') return parsed
  // The original host clock only matches Date.getDay() (0 through 6).
  if (legacyClock && parsed.selectedDays.includes(7)) {
    return { ...parsed, frequency: 'customCron', customCron: cron }
  }
  return { ...parsed, selectedDays: [...new Set(parsed.selectedDays.map(day => day % 7))] }
}

export function describeCron(cron: string, t: TFunc, legacyClock = false): string {
  const fields = cron.trim().split(/\s+/)
  if (fields.length !== 5) return t('cron.customSchedule', { cron })

  const min = fields[0]!
  const hour = fields[1]!
  const dom = fields[2]!
  const month = fields[3]!
  const dow = fields[4]!

  // */N * * * * → every N minutes
  if (hour === '*' && dom === '*' && month === '*' && dow === '*') {
    const stepMatch = min.match(/^\*\/(\d+)$/)
    if (stepMatch) {
      const n = parseInt(stepMatch[1]!)
      if (n === 1) return t('cron.everyMinute')
      return t('cron.everyNMinutes', { n })
    }
    if (min === '*') return t('cron.everyMinute')
  }

  // M */N * * * → every N hours (optionally at :M)
  if (/^\d+$/.test(min) && dom === '*' && month === '*' && dow === '*') {
    const hourStep = hour.match(/^\*\/(\d+)$/)
    if (hourStep) {
      const n = parseInt(hourStep[1]!)
      const m = parseInt(min)
      if (m === 0) {
        if (n === 1) return t('cron.everyHour')
        return t('cron.everyNHours', { n })
      }
      return t('cron.everyNHoursAtMinute', { n, m: pad(m) })
    }
  }

  // M H * * <dow> → daily / weekdays / specific days
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === '*' && month === '*') {
    const time = formatTime(parseInt(hour), parseInt(min))

    if (dow === '*') {
      return t('cron.dailyAt', { time })
    }
    if (dow === '1-5') {
      return t('cron.weekdaysAt', { time })
    }
    if (/^[\d,\-]+$/.test(dow)) {
      const parsed = parseCronExpression(cron)
      if (!parsed || (legacyClock && dow.split(/[,-]/).some(day => Number(day) === 7))) {
        return t('cron.customSchedule', { cron })
      }
      const days = parsed.dayOfWeek.map(day => t(`cron.dow.${day}` as TranslationKey)).join(', ')
      return t('cron.specificDaysAt', { days, time })
    }
  }

  // M H D * * → monthly on day D
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && /^\d+$/.test(dom) && month === '*' && dow === '*') {
    const time = formatTime(parseInt(hour), parseInt(min))
    return t('cron.monthlyAt', { day: parseInt(dom), time })
  }

  return t('cron.customSchedule', { cron })
}

export { isValidCron, buildCron } from '../../../src/shared/taskSchedule'
export type { FrequencyKey, ParsedCron } from '../../../src/shared/taskSchedule'
