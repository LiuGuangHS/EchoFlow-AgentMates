import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { getEchoFlowInternalDir } from '../../../src/utils/echoFlowConfigRoot.js'
import { WechatInbox } from '../inbox.js'

let root: string
let saved: string | undefined
const binding = () => 'session-a'
const message = {
  from_user_id: 'chat-a', message_id: 123, context_token: 'private-context',
  item_list: [{ type: 1, text_item: { text: 'private-text' } }],
}

beforeEach(() => {
  saved = process.env.CLAUDE_CONFIG_DIR
  root = mkdtempSync(join(tmpdir(), 'wechat-inbox-'))
  process.env.CLAUDE_CONFIG_DIR = root
})

afterEach(() => {
  if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = saved
  rmSync(root, { recursive: true, force: true })
})

function file() {
  const dir = join(getEchoFlowInternalDir(), 'wechat-inbox')
  return join(dir, readdirSync(dir)[0]!)
}

test('persists only identities and resumes queued messages with the same binding', () => {
  const inbox = new WechatInbox('account')
  inbox.advance('first')
  const other = { ...message, from_user_id: 'chat-b' }
  const rows = inbox.prepare([message, message, other], binding)
  expect(rows).toHaveLength(2)
  expect(() => inbox.advance('second')).toThrow()
  expect(readFileSync(file(), 'utf8')).not.toMatch(/private-context|private-text|session-a/)
  inbox.begin(rows[0]!.key, binding())
  const restarted = new WechatInbox('account')
  expect(restarted.cursor).toBe('first')
  const pending = restarted.prepare([message, other], binding)
  expect(pending[0]?.started).toBe(true)
  expect(pending[0]?.message).toBeUndefined()
  expect(pending[1]?.message).toEqual(other)
  for (const row of pending) restarted.finish(row.key)
  const beforeAdvance = new WechatInbox('account')
  expect(beforeAdvance.prepare([message, other], binding)).toEqual([])
  beforeAdvance.advance('second')
  expect(new WechatInbox('account').cursor).toBe('second')
  expect(new WechatInbox('other-account').prepare([message], binding)[0]?.message).toEqual(message)
})

test('does not replay into a changed session or silently forget a missing update', () => {
  new WechatInbox('account').prepare([message], binding)
  expect(new WechatInbox('account').prepare([message], () => 'session-b')[0]?.message).toBeUndefined()
  expect(new WechatInbox('account').prepare([], binding)[0]).toMatchObject({ chat: 'chat-a', started: false })
})

test('keeps active media receipts across polls and reports interruptions without replay', () => {
  const inbox = new WechatInbox('account')
  const row = inbox.prepare([message], binding)[0]!
  const media = new Set([row.key])
  expect(() => inbox.advance('next', media)).toThrow()
  inbox.begin(row.key, binding())
  inbox.advance('next', media)
  const restarted = new WechatInbox('account')
  expect(restarted.cursor).toBe('next')
  expect(restarted.prepare([], binding)[0]).toMatchObject({ started: true, message: undefined })
  inbox.finish(row.key)
  expect(new WechatInbox('account').prepare([message], binding)).toEqual([])
})

test('preserves unknown fields and refuses malformed or newer checkpoints', () => {
  new WechatInbox('account').advance('start')
  const path = file()
  const data = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...data, extra: true }))
  new WechatInbox('account').advance('next')
  expect(JSON.parse(readFileSync(path, 'utf8')).extra).toBe(true)
  for (const invalid of ['{', JSON.stringify({ ...data, version: 2 })]) {
    writeFileSync(path, invalid)
    expect(() => new WechatInbox('account')).toThrow()
    expect(readFileSync(path, 'utf8')).toBe(invalid)
  }
})
