import { expect, test } from 'bun:test'
import { buildComposerMessage } from './chatComposer'
import { ApiClient } from './client'
import {
  clearPendingTask,
  matchesPendingTarget,
  peekPendingTask,
  pendingTaskDraft,
  putPendingTask,
  takePendingTask,
} from './pendingTask'

test('only the creating connection and unchanged empty session may claim automatic delivery', () => {
  const host = { id: 'h', name: 'fixture', auth: 'lan' as const, url: 'http://127.0.0.1:3456' }
  const client = new ApiClient(host, 'fixture')
  const target = {
    client, workDir: '/checkout', permissionMode: 'default' as const, agentProfile: 'standard' as const,
  }
  const task = { content: 'first', attachments: [], target }
  const session = { messageCount: 0, workDir: '/checkout' }
  const reopened = new ApiClient(host, 'fixture')
  expect(matchesPendingTarget(task, reopened, session)).toBe(true)
  expect(matchesPendingTarget(task, new ApiClient(host, 'rotated'), session)).toBe(false)
  expect(matchesPendingTarget(task, reopened, session, 'plan')).toBe(false)
  for (const change of [{ workDir: '/other' }, { archived: true }, { messageCount: 1 }, { agentProfile: 'lean' }] as const) {
    expect(matchesPendingTarget(task, reopened, { ...session, ...change })).toBe(false)
  }
  host.url = 'http://127.0.0.1:3457'
  expect(matchesPendingTarget(task, new ApiClient(host, 'fixture'), session)).toBe(false)
})

test('new-task handoff stays isolated by host and session', () => {
  putPendingTask('a', 'same', {
    content: 'A',
    attachments: [],
    runtime: { providerId: 'p', modelId: 'm' },
  })
  putPendingTask('b', 'same', { content: 'B', attachments: [] })
  expect(peekPendingTask('a', 'same')?.content).toBe('A')
  expect(peekPendingTask('a', 'other')).toBeUndefined()
  expect(peekPendingTask('a', 'same')?.runtime?.modelId).toBe('m')
  clearPendingTask('a', 'same')
  expect(peekPendingTask('a', 'same')).toBeUndefined()
  expect(peekPendingTask('b', 'same')?.content).toBe('B')
  clearPendingTask('b', 'same')
})

test('a mounted chat can claim its handoff once and cannot consume a newer task', () => {
  putPendingTask('host', 'session', { content: 'original', attachments: [] })
  const original = peekPendingTask('host', 'session')!
  expect(peekPendingTask('host', 'session')).toBe(original)
  putPendingTask('host', 'session', { content: 'replacement', attachments: [] })
  expect(takePendingTask('host', 'session', original)).toBe(false)
  const replacement = peekPendingTask('host', 'session')!
  expect(replacement.content).toBe('replacement')
  expect(takePendingTask('host', 'session', replacement)).toBe(true)
  expect(takePendingTask('host', 'session', replacement)).toBe(false)
  expect(peekPendingTask('host', 'session')).toBeUndefined()
})

test('handoff snapshots the submitted draft instead of following later form edits', () => {
  const task = {
    content: 'first',
    runtime: { providerId: 'p', modelId: 'one' },
    attachments: [
      {
        id: '1',
        type: 'file' as const,
        name: 'note.txt',
        data: 'YQ==',
        bytes: 1,
      },
    ],
  }
  putPendingTask('host', 'session', task)
  task.runtime.modelId = 'two'
  task.attachments[0].name = 'changed.txt'
  expect(peekPendingTask('host', 'session')?.runtime?.modelId).toBe('one')
  expect(peekPendingTask('host', 'session')?.attachments[0].name).toBe(
    'note.txt'
  )
  clearPendingTask('host', 'session')
})

test('a provider revision belongs only to the in-memory target of that first task', () => {
  const target = {
    client: new ApiClient({ id: 'h', name: 'fixture', auth: 'lan', url: 'http://127.0.0.1:3456' }, 'fixture'),
    permissionMode: 'default' as const, agentProfile: 'standard' as const,
    ordinaryProvider: false, editRevision: ' opaque:v1 ',
  }
  const runtime = { providerId: 'saved', modelId: 'model' }
  const first = putPendingTask('h', 'one', { target, runtime, content: 'first', attachments: [] })
  target.editRevision = 'replacement'
  target.ordinaryProvider = true
  expect(first.target?.editRevision).toBe(' opaque:v1 ')
  expect(first.target?.ordinaryProvider).toBe(false)
  expect(first.runtime).toEqual({ providerId: 'saved', modelId: 'model' })
  expect(pendingTaskDraft(first)).toEqual({ text: 'first', team: false })
  const replacement = putPendingTask('h', 'one', { content: 'other', runtime, attachments: [] })
  expect(replacement.target).toBeUndefined()
  expect(takePendingTask('h', 'one', first)).toBe(false)
  expect(takePendingTask('h', 'one', replacement)).toBe(true)
})

test('the first message snapshots its explicit command without inferring a choice from text', () => {
  const content = '/agent reviewer 检查代码'
  const selectedCommand = { kind: 'agent' as const, name: 'reviewer' }
  const task = putPendingTask('host', 'picked', { content, attachments: [], selectedCommand })
  selectedCommand.name = 'other'
  expect(task.selectedCommand).toEqual({ kind: 'agent', name: 'reviewer' })
  expect(takePendingTask('host', 'picked', task)).toBe(true)
  expect(putPendingTask('host', 'picked', { content, attachments: [], selectedCommand })).not.toHaveProperty('selectedCommand')
  expect(putPendingTask('host', 'picked', { content, attachments: [] })).not.toHaveProperty('selectedCommand')
  clearPendingTask('host', 'picked')
})

test('a team task keeps its marker for sending but drafts only the user text', () => {
  const team = buildComposerMessage('拆成三个人做', [], true).content
  putPendingTask('host', 'team', { content: team, attachments: [] })
  const task = peekPendingTask('host', 'team')!
  expect(task.content).toBe(team)
  expect(buildComposerMessage(task.content, [], false).content).toBe(team)
  expect(pendingTaskDraft(task)).toEqual({ text: '拆成三个人做', team: true })
  expect(pendingTaskDraft({ content: '普通任务', attachments: [] })).toEqual({
    text: '普通任务',
    team: false,
  })
  clearPendingTask('host', 'team')
})
