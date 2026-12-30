import { describe, expect, it } from 'vitest'
import type { SessionListItem } from '@/types/session'
import type { TeamPlanRecord } from '../../../../src/shared/teamPlan'
import { permissionDecision, teamPlanDecision } from '../../../../src/shared/sessionAttentionSnapshot'
import { groupTaskInbox, needsDecision, taskInboxItem } from './taskInboxModel'

const now = Date.parse('2026-12-20T12:00:00Z')
const session: SessionListItem = {
  id: 's', title: 'One', createdAt: new Date(now).toISOString(), modifiedAt: new Date(now).toISOString(),
  messageCount: 2, projectPath: '/repo', workDir: '/repo', workDirExists: true,
}
const card = { requestId: 'request', requestInstanceId: 'first', toolName: 'Write', input: {} }
const question = { requestId: 'question', requestInstanceId: 'second', toolName: 'AskUserQuestion', input: {} }
const plan = {
  sessionId: 's', state: 'review_pending', planId: 'plan', revision: 3, incarnationId: 'team',
} as TeamPlanRecord
const input = { now, session, running: false, reviewCount: 0 }
const local = { synced: true, permissions: [card, question], waitingTeam: false }
const host = {
  id: 's', activityState: 'waiting' as const, complete: true,
  decisions: [permissionDecision(card), teamPlanDecision(plan)],
}

describe('task inbox', () => {
  it('keeps every actionable card and one plan on a single row, including while the team is working', () => {
    const item = taskInboxItem({ ...input, host, local, plan, running: true, reviewCount: 3 })
    expect(item.decisions.map(d => d.kind)).toEqual(['tool', 'question', 'team_plan'])
    expect(item.signals).toHaveLength(3)
    expect(item.reviewCount).toBe(3)
    expect(groupTaskInbox([item], now)).toEqual([{ id: 'attention', sessions: [session] }])
  })

  it('trusts synchronized card removal but retains independent decisions and newer plan revisions', () => {
    const cleared = { ...local, permissions: [] }
    expect(taskInboxItem({ ...input, host, local: cleared }).decisions).toEqual([teamPlanDecision(plan)])
    const approved = { ...plan, revision: 4, state: 'running' as const }
    expect(taskInboxItem({ ...input, host, local: cleared, plan: approved }).decisions).toEqual([])
    const newTeam = { ...approved, incarnationId: 'other' }
    expect(taskInboxItem({ ...input, host, local: cleared, plan: newTeam }).decisions).toEqual([teamPlanDecision(plan)])
    expect(taskInboxItem({ ...input, host: { ...host, decisions: [], activityState: 'running' }, plan, complete: true }).decisions).toEqual([])
    expect(taskInboxItem({ ...input, plan, complete: true }).decisions).toEqual([])
    expect(taskInboxItem({ ...input, plan }).decisions).toEqual([teamPlanDecision(plan)])
  })

  it('prefers a newer host snapshot over disconnected cards, and never counts an ambiguous source as actionable', () => {
    const newer = permissionDecision({ ...card, requestInstanceId: 'replacement' })
    const disconnected = { ...local, synced: false }
    const item = taskInboxItem({ ...input, host: { ...host, decisions: [newer] }, local: disconnected })
    expect(item.decisions).toEqual([newer])
    expect(needsDecision(taskInboxItem({ ...input, complete: true, local: disconnected }))).toBe(false)
    const collision = taskInboxItem({ ...input, local: { ...local, permissions: [{ ...card, sourceConflict: true }] } })
    expect(collision.decisions).toEqual([])
    expect(collision.uncertain).toBe(true)
    expect(needsDecision(collision)).toBe(true)
    const coarse = taskInboxItem({ ...input, host: { ...host, complete: false, decisions: [] } })
    expect(coarse.uncertain).toBe(true)
    expect(coarse.decisions).toEqual([])
  })

  it('wakes only for expiry, a new instance, a revised plan or a new failure', () => {
    const original = taskInboxItem({ ...input, host })
    const reminder = { hostId: 'a', sessionId: 's', signals: original.signals, until: now + 1000 }
    const deferred = { ...input, reminder }
    expect(taskInboxItem({ ...deferred, host }).reminder).toEqual(reminder)
    expect(taskInboxItem({ ...deferred, host: { ...host, activityState: 'completed', decisions: [] } }).reminder).toEqual(reminder)
    expect(taskInboxItem({ ...deferred, host, now: reminder.until }).reminder).toBeUndefined()
    expect(taskInboxItem({ ...deferred, host, plan: { ...plan, revision: 4 } }).reminder).toBeUndefined()
    expect(taskInboxItem({ ...deferred, host, local: { ...local, permissions: [
      { ...card, requestInstanceId: 'replacement' },
    ] } }).reminder).toBeUndefined()
    expect(taskInboxItem({ ...deferred, host: { ...host, activityState: 'failed', startedAt: 123 } }).reminder).toBeUndefined()
  })

  it('gives every unarchived session a single group with reminders in deadline order', () => {
    const row = (id: string, extra: Partial<Parameters<typeof taskInboxItem>[0]>) =>
      taskInboxItem({ ...input, session: { ...session, id }, ...extra })
    const later = (id: string, time: number) => row(id, {
      reminder: { sessionId: id, hostId: 'host', until: now + time, signals: [] },
    })
    const items = [
      later('last', 2000), row('history', {}),
      row('wait', { local: { ...local, permissions: [], waitingTeam: true } }),
      row('hidden', { session: { ...session, id: 'hidden', archived: true }, local }),
      row('failure', { host: { ...host, decisions: [], activityState: 'failed' } }),
      row('done', { host: { ...host, decisions: [], activityState: 'completed' } }),
      row('review', { reviewCount: 1 }), row('attention', { host }), later('first', 1000),
    ]
    expect(groupTaskInbox(items, now).map(group => [group.id, ...group.sessions.map(item => item.id)])).toEqual([
      ['attention', 'attention'], ['failed', 'failure'], ['review', 'review'], ['running', 'wait'],
      ['completed', 'done'], ['later', 'first', 'last'], ['today', 'history'],
    ])
  })
})
