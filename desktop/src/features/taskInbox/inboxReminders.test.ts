import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectionSignal, endConnection } from '@/api/connectionLifetime'
import { DESKTOP_PERSISTENCE_VERSION_KEY } from '@/lib/legacyPreferenceMigration'
import { decisionIdentity, permissionDecision } from '../../../../src/shared/sessionAttentionSnapshot'
import {
  bindInboxHost, changeReminder, isReminderQuiet, quietInboxNotification, readReminderFile, REMINDER_STORAGE_KEY,
} from './inboxReminders'

const permission = permissionDecision({ requestId: 'r', toolName: 'Write', requestInstanceId: 'a' })
const signals = [decisionIdentity(permission)]
const draft = () => ({ until: Date.now() + 60_000, signals })

afterEach(() => {
  vi.restoreAllMocks()
  bindInboxHost(connectionSignal(), undefined)
  localStorage.removeItem(REMINDER_STORAGE_KEY)
  localStorage.removeItem(DESKTOP_PERSISTENCE_VERSION_KEY)
})

describe('inbox reminder storage', () => {
  it('starts empty on an old installation and scopes reminders to the current connection and host', () => {
    expect(readReminderFile()).toEqual({ version: 1, reminders: [] })
    const stored = changeReminder('a', 'chat', draft())!.reminders[0]!
    expect(quietInboxNotification('chat')).toBe(false)
    bindInboxHost(connectionSignal(), 'a')
    expect(quietInboxNotification('chat')).toBe(true)
    expect(quietInboxNotification('other')).toBe(false)
    expect(quietInboxNotification('chat', permission)).toBe(true)
    expect(quietInboxNotification('chat', { ...permission, requestInstanceId: 'b' })).toBe(false)
    expect(isReminderQuiet(stored, [], stored.until)).toBe(false)
    endConnection()
    expect(quietInboxNotification('chat')).toBe(false)
    bindInboxHost(connectionSignal(), 'b')
    expect(quietInboxNotification('chat', permission)).toBe(false)
    changeReminder('b', 'chat', draft())
    expect(changeReminder('a', 'chat', null, stored)?.reminders).toMatchObject([{ hostId: 'b' }])
  })

  it('retains extensions and refuses to clear another window’s later reminder', () => {
    const first = { ...draft(), hostId: 'host', sessionId: 's', futureOption: { category: 1 } }
    const raw = { version: 1, reminders: [first], extension: [2, 3] }
    localStorage.setItem(REMINDER_STORAGE_KEY, JSON.stringify(raw))
    const later = { until: first.until + 800, signals }
    expect(changeReminder('host', 's', later, first)).toEqual({ ...raw, reminders: [{ ...first, ...later }] })
    expect(changeReminder('host', 's', null, first)).toBeNull()
    expect(readReminderFile()).toEqual({ ...raw, reminders: [{ ...first, ...later }] })
  })

  it.each(['bad json', '{"version":2,"reminders":[]}', '{"version":1,"reminders":[{"x":"?"}]}'])(
    'protects unsupported data %s', value => {
      localStorage.setItem(REMINDER_STORAGE_KEY, value)
      expect(readReminderFile()).toBeNull()
      expect(changeReminder('host', 's', draft())).toBeNull()
      expect(localStorage.getItem(REMINDER_STORAGE_KEY)).toBe(value)
    },
  )

  it('rechecks the desktop schema and storage availability before every write', () => {
    changeReminder('host', 's', draft())
    const raw = localStorage.getItem(REMINDER_STORAGE_KEY)
    localStorage.setItem(DESKTOP_PERSISTENCE_VERSION_KEY, '500')
    expect(changeReminder('host', 's', null)).toBeNull()
    localStorage.removeItem(DESKTOP_PERSISTENCE_VERSION_KEY)
    expect(changeReminder('host', 's', { signals, until: NaN })).toBeNull()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    expect(changeReminder('host', 's', null)).toBeNull()
    expect(localStorage.getItem(REMINDER_STORAGE_KEY)).toBe(raw)
  })
})
