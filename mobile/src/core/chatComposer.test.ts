import { describe, expect, test } from 'bun:test'
import {
  MESSAGE_LIMIT_BYTES,
  attachmentFromBase64,
  buildComposerMessage,
  draftSkill,
  editAttachment,
  editComposerCommand,
  forkTargetMessageId,
  formatBytes,
  materialsFootnote,
  persistedMessageId,
  restoreFileReferences,
  sameEditMaterials,
  validateMessageSize,
  visibleMessageText,
  withSkill,
} from './chatComposer'
import { createChatState, normalizeHistory } from './chat'
import { ApiClient } from './client'
import { notificationPermissionResponse, runtimeMatches } from './chatActions'
import type { ChatItem } from './types'

describe('native fork targets', () => {
  const [first, second, next, answer] = normalizeHistory([
    { id: 'one', type: 'user', content: ['hello', 'again'], timestamp: '' },
    { id: 'two', type: 'user', content: 'hello', timestamp: '' },
    { id: 'three', type: 'assistant', content: 'answer', timestamp: '' },
  ])

  test('keeps the selected transcript id across text blocks without borrowing a later turn', () => {
    const items = [first, second, next, answer]
    expect(forkTargetMessageId(first, items)).toBeNull()
    expect(forkTargetMessageId(second, items)).toBeNull()
    expect(forkTargetMessageId(next, items)).toBe('two')
    expect(forkTargetMessageId(first, [first, second, answer])).toBe('one')
    expect(forkTargetMessageId(answer, [answer])).toBe('three')
    expect(forkTargetMessageId(answer, [{ ...answer, text: 'replaced' }])).toBeNull()
    expect(forkTargetMessageId(next, [next, { ...answer, text: '', attachments: [{ type: 'image' }] }])).toBe('two')
  })

  test('ignores unfinished, empty, child and non-reply rows and unconfirmed user deliveries', () => {
    const incomplete: ChatItem[] = [
      { ...answer, pending: true }, { ...answer, parentToolUseId: 'nested' },
      { ...answer, awaitingReplay: true }, { ...answer, delivery: 'uncertain' },
      { ...answer, text: '  ' }, { ...answer, sourceMessageId: undefined },
      { ...answer, type: 'tool' }, { ...answer, type: 'thinking' },
      { ...answer, type: 'error' }, { ...answer, type: 'system', text: '已停止' },
    ]
    for (const other of incomplete) {
      expect(forkTargetMessageId(next, [next, other])).toBeNull()
      expect(forkTargetMessageId(other, [other])).toBeNull()
    }
    for (const patch of [{ pending: true }, { awaitingReplay: true }, { parentToolUseId: 'nested' },
      { delivery: 'uncertain' as const }, { sourceMessageId: ' ' }]) {
      const user = { ...next, ...patch }
      expect(forkTargetMessageId(user, [user, answer])).toBeNull()
    }
    expect(forkTargetMessageId(next, [next, ...incomplete, answer])).toBeNull()
  })
})

describe('real mobile composition', () => {
  test('a material correction keeps the selected bytes and slot identity without granting path access', () => {
    const first = { type: 'file' as const, path: '/uploads/a/same.txt', name: 'same.txt' }
    const second = { ...first, path: '/uploads/b/same.txt' }
    const picked = { ...second, uri: 'file:///private', data: 'YQ==', bytes: 1, id: 'picked', mimeType: 'text/plain' }
    const attachment = editAttachment(picked)
    expect(attachment).toEqual({ id: 'picked', name: 'same.txt', type: 'file', data: 'YQ==', bytes: 1, mimeType: 'text/plain' })
    const materials = [{ source: first }, { source: second, attachment }]
    expect(sameEditMaterials(materials, [first, second])).toBe(true)
    expect(sameEditMaterials(materials, [second, first])).toBe(false)
    expect(sameEditMaterials(materials, [first])).toBe(false)
    expect(sameEditMaterials(materials, [first, picked])).toBe(false)
    for (const file of [first, { ...picked, isDirectory: true }, { ...picked, bytes: 2 },
      { ...picked, data: 'YQ=' }, { ...picked, data: 'A' }, { ...picked, data: 'xx?=' },
      { ...picked, type: 'image' as const, mimeType: 'image/svg+xml' }]) {
      expect(editAttachment(file)).toBeUndefined()
    }
  })

  test('a picked command follows equivalent project paths on the same binding only', () => {
    const host = { id: 'h', name: 'fixture', auth: 'lan' as const, url: 'http://127.0.0.1:3456' }
    const original = new ApiClient(host, 'fixture')
    const reopened = new ApiClient(host, 'fixture')
    const command = { kind: 'workflow' as const, name: 'audit' }
    const draft = '/audit 检查代码'
    const picked = editComposerCommand({}, draft, command, original, 'C:\\project')
    const edited = editComposerCommand(picked, draft + ' 与文档', undefined, reopened, 'c:/PROJECT/')
    expect(edited.selectedCommand).toEqual(command)
    expect(editComposerCommand(edited, draft, undefined, reopened, 'C:/other').selectedCommand).toBeUndefined()
    const rotated = new ApiClient(host, 'rotated')
    const stale = editComposerCommand(edited, draft, undefined, rotated, 'C:/project')
    expect(stale.selectedCommand).toBeUndefined()
    expect(editComposerCommand(stale, draft, undefined, original, 'C:/project').selectedCommand).toBeUndefined()
    expect(editComposerCommand(stale, draft, command, rotated, 'C:/project').selectedCommand).toEqual(command)
  })

  test('reloads desktop upload references as materials without exposing transport paths or offering lossy edits', () => {
    const path = '/tmp/profile/.claude/uploads/session/56e5975d-c6d6-4ab2-a6f2-2ac971e98908-native-output.txt'
    const prompt = `@"${path}" Read the attached file.`
    const [item] = normalizeHistory([{ id: 'persisted-file', type: 'user', content: [{ type: 'text', text: prompt }], timestamp: '2026-10-24T00:00:00Z' }])
    expect(item.text).toBe('Read the attached file.')
    expect(item.attachments).toEqual([{ type: 'file', name: 'native-output.txt', path }])
    expect(item.editableText).toBeUndefined()
    expect(persistedMessageId(item)).toBe('persisted-file')
    expect(restoreFileReferences('Compare @"src/app.ts" inline.')).toEqual({ text: 'Compare @"src/app.ts" inline.', attachments: [] })
    expect(restoreFileReferences('@"unclosed')).toEqual({ text: '@"unclosed', attachments: [] })
    expect(restoreFileReferences('@"C:\\repo\\photo.png" @"notes.txt" Compare').attachments).toEqual([
      { type: 'image', name: 'photo.png', path: 'C:\\repo\\photo.png' },
      { type: 'file', name: 'notes.txt', path: 'notes.txt' },
    ])
  })
  test('sends file bytes, never a phone local path, and permits material-only input', () => {
    const file = attachmentFromBase64({
      name: 'notes.txt',
      base64: 'data:text/plain;base64,aGk=',
      mimeType: 'text/plain',
      uri: 'file:///phone/private/notes.txt',
    })
    expect(file.bytes).toBe(2)
    expect(buildComposerMessage('', [file], false)).toEqual({
      type: 'user_message',
      content: '',
      attachments: [
        {
          type: 'file',
          name: 'notes.txt',
          data: 'aGk=',
          mimeType: 'text/plain',
        },
      ],
    })
    expect(() =>
      attachmentFromBase64({
        name: 'bad',
        base64: 'not valid bytes',
        mimeType: 'text/plain',
      })
    ).toThrow()
    expect(() => buildComposerMessage('', [], false)).toThrow()
  })
  test('uses the same one-message team request as desktop and quotes only real skill names', () => {
    const message = buildComposerMessage('Investigate', [], true)
    expect(message.content).toContain('<agent-team-request>')
    expect(visibleMessageText(message.content)).toBe('Investigate')
    expect(buildComposerMessage('Next', [], false).content).toBe('Next')
    expect(
      withSkill('review this', {
        name: 'review',
        kind: 'skill',
        description: '',
      })
    ).toBe('/review review this')
    expect(() =>
      withSkill('', { name: 'bad\nname', kind: 'skill', description: '' })
    ).toThrow()
  })
  test('enforces the real remote frame limit using UTF-8 bytes before a socket send', () => {
    const message = buildComposerMessage('中'.repeat(360_000), [], false)
    expect(() => validateMessageSize(message, 'remote')).toThrow('1 MB')
    expect(() => validateMessageSize(message, 'lan')).not.toThrow()
  })
  test('checks the selected command against the final frame and counts its bytes in the remote budget', () => {
    const selection = { kind: 'workflow', name: 'audit' } as const
    const prompt = '/audit 检查代码'
    for (const text of ['/audit-more 检查代码', 'Use a skill\n\n' + prompt, '/agent audit 检查代码']) {
      expect(buildComposerMessage(text, [], false, [], selection)).not.toHaveProperty('selectedCommand')
    }
    expect(buildComposerMessage(prompt, [], true, [], selection)).not.toHaveProperty('selectedCommand')
    const base = buildComposerMessage('/audit x', [], false)
    const remaining = MESSAGE_LIMIT_BYTES.remote - JSON.stringify({ cseq: Number.MAX_SAFE_INTEGER, ...base }).length
    const text = base.content + 'x'.repeat(remaining - 1)
    expect(() => validateMessageSize(buildComposerMessage(text, [], false), 'remote')).not.toThrow()
    expect(() => validateMessageSize(buildComposerMessage(text, [], false, [], selection), 'remote')).toThrow('1 MB')
  })
  test('retains durable ids and complete editable text, but rejects mixed-material edits and live forks', () => {
    const history = normalizeHistory([
      {
        id: 'durable',
        type: 'user',
        content: [
          { type: 'text', text: 'First' },
          { type: 'text', text: 'Second' },
        ],
        timestamp: '',
      },
    ])
    expect(persistedMessageId(history[0])).toBe('durable')
    expect(history[1].editableText).toBe('First\nSecond')
    const image = normalizeHistory([
      {
        id: 'photo',
        type: 'user',
        content: [
          { type: 'text', text: 'Look' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/jpeg', data: 'aGk=' },
          },
        ],
        timestamp: '',
      },
    ])
    expect(image).toHaveLength(1)
    expect(image[0].editableText).toBeUndefined()
    expect(image[0].text).toBe('Look')
    expect(image[0].attachments?.[0].data).toBe('aGk=')
    expect(
      persistedMessageId({ id: 'live:x:1', type: 'assistant', text: 'stream' })
    ).toBeNull()
    expect(persistedMessageId({ ...history[0], pending: true })).toBeNull()
  })
  test('notification action can only respond to the exact outstanding ordinary tool request', () => {
    const state = createChatState('session')
    state.permissions = [
      {
        type: 'permission_request',
        requestId: 'read',
        toolName: 'Read',
        input: {},
      },
      {
        type: 'permission_request',
        requestId: 'ask',
        toolName: 'AskUserQuestion',
        input: {},
      },
      {
        type: 'permission_request',
        requestId: 'plan',
        toolName: 'ExitPlanMode',
        input: {},
      },
    ]
    expect(notificationPermissionResponse(state, 'allow', 'read')).toEqual({
      type: 'permission_response',
      requestId: 'read',
      allowed: true,
    })
    expect(notificationPermissionResponse(state, 'deny', 'read')?.allowed).toBe(
      false
    )
    for (const id of ['ask', 'plan', 'stale'])
      expect(notificationPermissionResponse(state, 'allow', id)).toBeNull()
    expect(notificationPermissionResponse(state, 'other', 'read')).toBeNull()
  })
  test('handoff waits for provider/model/effort and fast-mode acknowledgement', () => {
    const desired = {
      providerId: null,
      modelId: 'test',
      effortLevel: 'high',
      openAIFastMode: false,
    }
    expect(runtimeMatches(undefined, desired)).toBe(false)
    expect(runtimeMatches({ ...desired, effortLevel: 'low' }, desired)).toBe(
      false
    )
    expect(
      runtimeMatches({ ...desired, providerId: 'different' }, desired)
    ).toBe(false)
    expect(runtimeMatches({ ...desired, openAIFastMode: true }, desired)).toBe(
      false
    )
    expect(runtimeMatches({ ...desired }, desired)).toBe(true)
  })
})

describe('composer materials copy', () => {
  test('sizes read like the design and never show zero for a real file', () => {
    expect(formatBytes(1)).toBe('1 KB')
    expect(formatBytes(320 * 1024)).toBe('320 KB')
    expect(formatBytes(1.4 * 1024 * 1024)).toBe('1.4 MB')
    expect(formatBytes(8 * 1024 * 1024)).toBe('8 MB')
    expect(formatBytes(0)).toBe('0 KB')
  })
  test('the footnote states the same limits the validator enforces', () => {
    expect(materialsFootnote()).toBe(
      '图片会压缩到长边 1280，单个文件不超过 6 MB。这条消息在局域网下最多 8 MB，公网 1 MB。'
    )
    const big = { type: 'user_message' as const, content: 'x'.repeat(MESSAGE_LIMIT_BYTES.remote) }
    expect(() => validateMessageSize(big, 'remote')).toThrow('1 MB')
    expect(() => validateMessageSize(big, 'lan')).not.toThrow()
  })
  test('detects the skill a draft starts with, matching withSkill output', () => {
    const skill = { name: 'review', description: '', kind: 'skill' as const }
    expect(draftSkill(withSkill('改完看一遍', skill))).toBe('review')
    expect(draftSkill(withSkill('', skill))).toBe('review')
    expect(draftSkill('先 /review 一下')).toBeNull()
    expect(draftSkill('/')).toBeNull()
  })
})
