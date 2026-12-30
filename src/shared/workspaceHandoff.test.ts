import { expect, test } from 'bun:test'
import { isPhoneWorkspaceRoute } from './phoneWorkspace'
import {
  handoffRoute, isHandoffKey, isHandoffSubmission, isHandoffTicket, isPhoneHandoffRoute,
  isPrepareHandoff, isWorkspaceHandoff, matchesTicket,
} from './workspaceHandoff'

const sessionId = crypto.randomUUID()
const key = { id: crypto.randomUUID(), hostId: crypto.randomUUID() }
const ticket = { ...key, sessionId, expiresAt: 12345 }
const file = { kind: 'file', path: 'src/文件 #1.ts', line: 12 } as const
const submission = { ...key, sessionId, target: file }

test('only exact paired navigation requests cross the bridge, never a local phone or desktop action', () => {
  expect(isHandoffKey(key)).toBe(true)
  expect(isPrepareHandoff({ sessionId, review: false })).toBe(true)
  expect(isHandoffTicket(ticket)).toBe(true)
  expect(isHandoffSubmission(submission)).toBe(true)
  expect(isWorkspaceHandoff({ ...ticket, target: file })).toBe(true)
  expect(matchesTicket(ticket, submission)).toBe(true)
  expect(matchesTicket(ticket, { ...submission, hostId: crypto.randomUUID() })).toBe(false)
  expect(isHandoffTicket({ ...ticket, token: 'secret' })).toBe(false)
  expect(isPrepareHandoff({ sessionId, review: false, device: 'spoof' })).toBe(false)
  expect(isHandoffKey({ ...key, action: 'send' })).toBe(false)
  expect(isHandoffSubmission({ ...submission, deviceId: 'spoof' })).toBe(false)
  expect(isHandoffSubmission({ ...submission, sessionId: 'not-a-session' })).toBe(false)
  for (const path of [handoffRoute, handoffRoute + '/prepare']) {
    expect(isPhoneHandoffRoute('POST', path)).toBe(true)
    expect(isPhoneHandoffRoute('GET', path)).toBe(false)
    expect(isPhoneWorkspaceRoute('POST', path)).toBe(false)
  }
  for (const suffix of ['/inbox', '/dismiss', '/open', '/prepare/', '?hostId=other']) {
    expect(isPhoneHandoffRoute('POST', handoffRoute + suffix)).toBe(false)
  }
})

test('accepts only a complete file digest alongside a legacy file location', () => {
  const version = 'f'.repeat(64)
  const target = { ...file, version }
  expect(isHandoffSubmission({ ...submission, target })).toBe(true)
  expect(isWorkspaceHandoff({ ...ticket, target })).toBe(true)
  for (const value of ['', undefined, null, 3, 'A'.repeat(64), 'a'.repeat(63), 'x'.repeat(64)]) {
    expect(isHandoffSubmission({ ...submission, target: { ...file, version: value } })).toBe(false)
  }
  expect(isHandoffSubmission({ ...submission, target: { ...target, content: 'raw' } })).toBe(false)
})

test('rejects payloads with commands, raw content, invalid file coordinates or arbitrary review sources', () => {
  const snapshot = 'a'.repeat(32) + ':' + 'b'.repeat(64)
  for (const target of [
    { kind: 'session' }, { kind: 'message', messageId: crypto.randomUUID() }, { kind: 'review', snapshot },
  ]) expect(isHandoffSubmission({ ...submission, target })).toBe(true)
  for (const target of [
    null, [], { kind: 'terminal', command: 'run' }, { kind: 'session', text: 'draft' },
    { kind: 'message', messageId: 'fake' }, { kind: 'review', snapshot: 'HEAD' },
    { kind: 'review', snapshot, command: 'stage' }, { ...file, contents: 'code' },
    ...['', '../outside', '/tmp/a', 'C:/source', 'file://x', 'a//b', 'a\\b', '~/x', 'a\u202eb', 'xx\0a', 'a'.repeat(1025)]
      .map(path => ({ ...file, path })),
    ...[0, -1, 1.2, '1', 1_000_001].map(line => ({ ...file, line })),
  ]) expect(isHandoffSubmission({ ...submission, target })).toBe(false)
})
