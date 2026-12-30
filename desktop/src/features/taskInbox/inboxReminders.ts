import { z } from 'zod/v4'
import { decisionIdentity, type AttentionDecision } from '../../../../src/shared/sessionAttentionSnapshot'
import { connectionSignal } from '@/api/connectionLifetime'
import { canWriteDesktopPreferences } from '@/lib/legacyPreferenceMigration'

export const REMINDER_STORAGE_KEY = 'agentmates-task-reminders'

const reminderSchema = z.object({
  hostId: z.string().min(1),
  sessionId: z.string().min(1),
  until: z.number().int().positive(),
  signals: z.array(z.string()),
}).passthrough()

const fileSchema = z.object({
  version: z.literal(1),
  reminders: z.array(reminderSchema),
}).passthrough()

export type InboxReminder = z.infer<typeof reminderSchema>
type ReminderFile = z.infer<typeof fileSchema>

export function readReminderFile(): ReminderFile | null {
  try {
    if (!canWriteDesktopPreferences(localStorage)) return null
    const raw = localStorage.getItem(REMINDER_STORAGE_KEY)
    if (raw === null) return { version: 1, reminders: [] }
    const parsed = fileSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/** Read again at mutation time. Late timer callbacks may retire only their own reminder. */
export function changeReminder(
  hostId: string,
  sessionId: string,
  next: Pick<InboxReminder, 'until' | 'signals'> | null,
  expected?: InboxReminder,
): ReminderFile | null {
  const file = readReminderFile()
  if (!file) return null
  const index = file.reminders.findIndex(item => item.hostId === hostId && item.sessionId === sessionId)
  const current = file.reminders[index]
  if (expected && (expected.hostId !== hostId || expected.sessionId !== sessionId ||
      expected.until !== current?.until || JSON.stringify(expected.signals) !== JSON.stringify(current.signals))) {
    return null
  }
  if (next) {
    const parsed = reminderSchema.safeParse({ ...current, hostId, sessionId, until: next.until, signals: next.signals })
    if (!parsed.success) return null
    if (index < 0) file.reminders.push(parsed.data)
    else file.reminders[index] = parsed.data
  } else if (index >= 0) {
    file.reminders.splice(index, 1)
  }
  try {
    localStorage.setItem(REMINDER_STORAGE_KEY, JSON.stringify(file))
    return file
  } catch {
    return null
  }
}

export function isReminderQuiet(reminder: InboxReminder, signals: readonly string[], now: number): boolean {
  return now < reminder.until && signals.every(signal => reminder.signals.includes(signal))
}

// The host id comes from an authenticated snapshot, never from the WebView URL.
const hosts = new WeakMap<AbortSignal, string>()

export function bindInboxHost(owner: AbortSignal, hostId: string | undefined) {
  if (hostId) hosts.set(owner, hostId)
  else hosts.delete(owner)
}

export function quietInboxNotification(sessionId: string, decision?: AttentionDecision): boolean {
  const hostId = hosts.get(connectionSignal())
  if (!hostId) return false
  const reminder = readReminderFile()?.reminders.find(item => item.hostId === hostId && item.sessionId === sessionId)
  return !!reminder && isReminderQuiet(reminder, decision ? [decisionIdentity(decision)] : [], Date.now())
}
