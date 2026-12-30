import { expect, test } from 'bun:test'
import { appendPendingUserMessage, chatReducer, createChatState, normalizeHistory } from './chat'
import { displayedSessionReferences } from './commandHistory'
import { equivalentChatItem } from './sessionTransport'
import type { ChatItem, HistoryEntry } from './types'
import { userMessageDisplay } from './userMessageDisplay'

// Exercise the host's WS projection without adding the server to the native build.
const { extractReplayUserText } = await import(
  new URL('../../../src/server/ws/cliMessageParsing.ts', import.meta.url).href
) as { extractReplayUserText(message: unknown): string | null }
const { splitSessionReferenceContext } = await import(
  new URL('../../../src/server/services/sessionReferenceContext.ts', import.meta.url).href
) as { splitSessionReferenceContext(text: string): { content: string, sessionReferences?: ChatItem['sessionReferences'] } }

const references = [{ sessionId: 'prior' }]
const envelope = '\n\n<session_references>\nRead the referenced history.\n[{"sessionId":"prior"}]\n</session_references>'
const metadata = (name: string, args: string) =>
  `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`
const textBlock = (text: string) => ({ type: 'text', text })
const entry = (content: unknown): HistoryEntry => ({ id: 'turn', type: 'user', content, timestamp: '' })

test.each([
  ['agent', 'debugger 检查代码 @prior'],
  ['audit', '检查代码 @prior'],
])('/%s converges from a single confirmed image replay to cold command history', (name, args) => {
  const prompt = `/${name} ${args}`
  const image = { type: 'image' as const, name: 'trace.png', data: 'aGk=', mimeType: 'image/png' }
  const content = [
    { type: 'image', name: image.name, source: { type: 'base64', media_type: image.mimeType, data: image.data } },
    textBlock(metadata(name, args + envelope)),
  ]
  const text = extractReplayUserText({ type: 'user', isReplay: true, message: { content } })!
  const replay = splitSessionReferenceContext(text)
  expect(replay).toEqual({ content: prompt, sessionReferences: references })
  const pending = appendPendingUserMessage(createChatState('fixture'), prompt, [image], references)
  const live = chatReducer(pending, { type: 'user_message_replay', messageUuid: 'turn', ...replay })
  expect(live.items).toHaveLength(1)
  expect(live.items[0]).toMatchObject({ text: prompt, attachments: [image], delivery: 'confirmed' })
  const saved = normalizeHistory([entry(content)])
  expect(saved).toHaveLength(1)
  expect(saved[0]).toMatchObject({ sourceMessageId: 'turn', text: prompt, attachments: [image] })
  expect(saved[0].editableText).toBeUndefined()
  expect(saved[0].sessionReferences).toBeUndefined()
  expect(displayedSessionReferences(saved[0])).toEqual(references)
  expect(userMessageDisplay(saved[0].text)).toEqual({
    text: args, capabilities: [{ kind: 'command', id: `/${name}`, label: `/${name}` }],
  })
  expect(equivalentChatItem(saved[0], live.items[0])).toBe(true)
  expect(equivalentChatItem(saved[0], { ...live.items[0], sessionReferences: [{ sessionId: 'other' }] })).toBe(false)
  expect(equivalentChatItem(saved[0], { ...live.items[0], sourceMessageId: 'other' })).toBe(false)
  const remote = { ...live.items[0], attachments: undefined }
  expect(equivalentChatItem(saved[0], remote)).toBe(true)
  expect(equivalentChatItem(saved[0], { ...remote, sourceMessageId: undefined })).toBe(false)
  expect(equivalentChatItem(saved[0], { ...remote, delivery: 'uncertain' })).toBe(false)
  expect(equivalentChatItem(saved[0], { ...remote, attachments: [{ ...image, data: 'YWJj' }] })).toBe(false)
})

test('command history retains exact rewind text and only structured session selections for edits', () => {
  const xml = '  ' + metadata('agent', 'debugger 检查 &lt;src&gt; @prior' + envelope) + '  '
  const serverSelection = [{ sessionId: 'selected' }]
  for (const content of [xml, [textBlock(''), textBlock(xml), textBlock('')]]) {
    const saved = normalizeHistory([{ ...entry(content), sessionReferences: serverSelection }])
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({
      text: '/agent debugger 检查 <src> @prior',
      editableText: typeof content === 'string' ? xml : '\n' + xml + '\n',
      sessionReferences: serverSelection,
    })
    expect(displayedSessionReferences(saved[0])).toEqual(serverSelection)
  }
})

test('quoted XML, file arguments and inline command examples stay literal', () => {
  const escaped = envelope.replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const xml = metadata('audit', '@"/tmp/example.png" 示例' + escaped)
  const [saved] = normalizeHistory([entry(xml)])
  expect(saved.text).toBe('/audit @"/tmp/example.png" 示例' + envelope)
  expect(saved.sessionReferences).toBeUndefined()
  expect(displayedSessionReferences(saved)).toEqual([])
  expect(saved.attachments).toBeUndefined()
  const example = '解释这段代码 ' + xml
  expect(normalizeHistory([entry(example)])[0].text).toBe(example)
  expect(normalizeHistory([{ ...entry(xml), type: 'assistant' }])[0].text).toBe(xml)
})

test('command arguments mentioning team protocol stay inside the same user message', () => {
  const body = '解释 <agent-team-request>示例</agent-team-request> 和 <teammate-message teammate_id="example">正文</teammate-message>'
  const prompt = '/audit ' + body
  const live = chatReducer(createChatState('fixture'), { type: 'user_message_replay', content: prompt })
  const saved = normalizeHistory([entry(metadata('audit', body))])
  for (const items of [live.items, saved]) {
    expect(items).toHaveLength(1)
    expect(userMessageDisplay(items[0].text)).toEqual({
      text: body, capabilities: [{ kind: 'command', id: '/audit', label: '/audit' }],
    })
  }
})
