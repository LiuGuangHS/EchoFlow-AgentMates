import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import {
  extractDingTalkAttachments,
  extractDingTalkText,
  getDingTalkChatId,
  getDingTalkSenderId,
  isDingTalkDirectMessage,
  parseDingTalkPayload,
} from '../helpers.js'

describe('DingTalk helpers', () => {
  it('parses robot payload JSON safely', () => {
    expect(parseDingTalkPayload('{"msgtype":"text"}')?.msgtype).toBe('text')
    expect(parseDingTalkPayload('not-json')).toBeNull()
  })

  it('extracts sender and chat ids for direct messages', () => {
    const data = {
      conversationType: '1',
      senderStaffId: 'staff-1',
      conversationId: 'cid-1',
    }

    expect(isDingTalkDirectMessage(data)).toBe(true)
    expect(getDingTalkSenderId(data)).toBe('staff-1')
    expect(getDingTalkChatId(data)).toBe('dingtalk:dm:staff-1')
  })

  it('isolates the same DingTalk staff ID across client IDs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dingtalk-session-'))
    const env = createSandboxedTestEnvironment(root, {
      DINGTALK_CLIENT_ID: 'first', DINGTALK_CLIENT_SECRET: 'fixture', ADAPTER_SERVER_URL: 'ws://127.0.0.1:1',
    })
    const original = new Map(Object.keys(env).map(key => [key, process.env[key]]))
    const chat = getDingTalkChatId({ conversationType: '1', senderStaffId: 'staff-1' })!
    const adapters: Array<typeof import('../runtime.js')> = []
    try {
      Object.assign(process.env, env)
      for (const account of ['first', 'second']) {
        process.env.DINGTALK_CLIENT_ID = account
        const runtime = await import(`../runtime.ts?fixture=${encodeURIComponent(root)}-${account}`)
        adapters.push(runtime)
        expect(runtime.sessionStore.get(chat)).toBeNull()
        runtime.sessionStore.set(chat, account, root)
      }
      expect(adapters[0]!.sessionStore.get(chat)?.sessionId).toBe('first')
    } finally {
      for (const runtime of adapters) {
        runtime.bridge.destroy()
        runtime.dedup.destroy()
      }
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  it('extracts text from common DingTalk content shapes', () => {
    expect(extractDingTalkText({ text: { content: ' hello ' } })).toBe('hello')
    expect(extractDingTalkText({ content: '{"text":"from content"}' })).toBe('from content')
    expect(extractDingTalkText({
      content: {
        richText: [
          { text: 'hello' },
          { text: ' world' },
        ],
      },
    })).toBe('hello world')
  })

  it('extracts image and file attachment candidates', () => {
    expect(extractDingTalkAttachments({
      msgtype: 'picture',
      content: { pictureUrl: 'https://example.com/a.jpg', downloadCode: 'pic-code' },
    })).toEqual([{ kind: 'image', url: 'https://example.com/a.jpg', downloadCode: 'pic-code' }])

    expect(extractDingTalkAttachments({
      msgtype: 'file',
      content: '{"fileName":"report.pdf","downloadCode":"file-code"}',
    })).toEqual([{ kind: 'file', downloadCode: 'file-code', fileName: 'report.pdf' }])

    expect(extractDingTalkAttachments({
      msgtype: 'richText',
      content: { richText: [{ text: 'hi' }, { type: 'picture', downloadCode: 'rich-pic' }] },
    })).toEqual([{ kind: 'image', url: undefined, downloadCode: 'rich-pic' }])
  })
})
