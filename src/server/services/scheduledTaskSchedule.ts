import { scheduleFormatter, validScheduleInstant, type TaskSchedule } from '../../shared/taskSchedule.js'
import { parseCronExpression } from '../../utils/cron.js'
import { ApiError } from '../middleware/errorHandler.js'

export type { TaskSchedule } from '../../shared/taskSchedule.js'

// The host compares Date fields directly. Sunday is 0 and */n starts at
// zero even for months and days, unlike the zoned calendar below.
const hostRanges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]] as const

export function sameHostCron(saved: string, submitted: string): boolean {
  if (typeof saved !== 'string' || typeof submitted !== 'string') return false
  if (saved === submitted) return true
  if (!parseCronExpression(saved) || !parseCronExpression(submitted)) return false
  const original = saved.trim().split(/\s+/)
  const edited = submitted.trim().split(/\s+/)
  return hostRanges.every(([min, max], index) => {
    if (original[index] === edited[index]) return true
    for (let value = min; value <= max; value++) {
      if (fieldMatches(original[index]!, value) !== fieldMatches(edited[index]!, value)) return false
    }
    return true
  })
}

/** Keep host-local matching and its equivalence check on the same clock. */
export function fieldMatches(field: string, value: number): boolean {
  if (field === '*') return true
  return field.split(',').some(part => singleFieldMatches(part.trim(), value))
}

function singleFieldMatches(part: string, value: number): boolean {
  const [range = '', stepText] = part.split('/')
  const [startText, endText] = range.split('-')
  const start = parseInt(startText!, 10)
  if (stepText === undefined) {
    if (endText === undefined) return value === start
    return value >= start && value <= parseInt(endText, 10)
  }
  const step = parseInt(stepText, 10)
  if (isNaN(step) || step <= 0) return false
  if (range === '*') return value % step === 0
  // A legacy N/S field uses N as its starting value and has no upper bound.
  if (endText !== undefined && value > parseInt(endText, 10)) return false
  return value >= start && (value - start) % step === 0
}

export function validateTaskSchedule(schedule: TaskSchedule): void {
  if (!schedule || !['once', 'cron'].includes(schedule.kind) || typeof schedule.timeZone !== 'string') throw ApiError.badRequest('Invalid schedule')
  if (!scheduleFormatter(schedule.timeZone)) throw ApiError.badRequest('Invalid schedule timeZone')
  if (schedule.kind === 'once') {
    if (!validScheduleInstant(schedule.runAt)) {
      throw ApiError.badRequest('runAt must be an ISO timestamp with an explicit offset')
    }
  } else if (typeof schedule.expression !== 'string' || !parseCronExpression(schedule.expression)) {
    throw ApiError.badRequest('Invalid 5-field cron expression')
  }
}

const nextCache = new Map<string, number | null>()
const DAY_MS = 86_400_000

/**
 * Jump between matching calendar dates over a complete Gregorian cycle. Only
 * candidate dates need timezone conversion; scanning their bounded UTC windows
 * preserves DST gaps, overlaps and non-hour offsets without guessing an offset.
 */
export function nextScheduledTime(schedule: TaskSchedule, afterMs: number): number | null {
  // Leave damaged records visible for repair while scheduling valid neighbors.
  const fmt = scheduleFormatter(schedule?.timeZone)
  if (!fmt) return null
  if (schedule.kind === 'once') return validScheduleInstant(schedule.runAt) ? Date.parse(schedule.runAt) : null
  if (schedule.kind !== 'cron' || typeof schedule.expression !== 'string' || !Number.isFinite(afterMs)) return null
  const fields = parseCronExpression(schedule.expression)
  if (!fields) return null
  const start = Math.floor(afterMs / 60_000) * 60_000 + 60_000
  const key = `${schedule.expression}|${schedule.timeZone}|${start}`
  if (nextCache.has(key)) return nextCache.get(key)!
  let found: number | null = null
  // IANA offsets are less than one day. Include the preceding nominal date so
  // schedules west of UTC and UTC-crossing local dates are both considered.
  const firstDate = new Date(Math.floor(start / DAY_MS) * DAY_MS - DAY_MS)
  const lastDate = new Date(firstDate)
  lastDate.setUTCFullYear(firstDate.getUTCFullYear() + 400)
  const hours = new Set(fields.hour)
  const minutes = new Set(fields.minute)
  dates: for (let year = firstDate.getUTCFullYear(); year <= lastDate.getUTCFullYear(); year++) {
    for (const month of fields.month) {
      for (const day of fields.dayOfMonth) {
        const date = new Date(0)
        date.setUTCFullYear(year, month - 1, day)
        const wallDate = date.getTime()
        if (date.getUTCMonth() !== month - 1 || wallDate < firstDate.getTime()) continue
        if (wallDate > lastDate.getTime() || (found !== null && wallDate - DAY_MS >= found)) break dates
        if (!fields.dayOfWeek.includes(date.getUTCDay())) continue
        for (let time = Math.max(start, wallDate - DAY_MS); time < wallDate + 2 * DAY_MS && (found === null || time < found); time += 60_000) {
          const parts = Object.fromEntries(fmt.formatToParts(time).map(part => [part.type, Number(part.value)]))
          if (parts.year === year && parts.month === month && parts.day === day && hours.has(parts.hour!) && minutes.has(parts.minute!)) {
            found = time
            break
          }
        }
      }
    }
  }
  if (nextCache.size >= 128) nextCache.clear()
  nextCache.set(key, found)
  return found
}
