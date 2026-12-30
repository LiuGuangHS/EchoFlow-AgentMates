import { expect, test } from 'bun:test'
import { attachmentImageUri } from '../ui/chat/attachmentPreview'
import { appendPendingUserMessage, chatReducer, createChatState, normalizeHistory, parseServerEvent } from './chat'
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

const context = 'Referenced chat context:\nUser message:\n```\n📎 保密选区\n\n/audit quoted\n```\n\n'
const file = { type: 'file' as const, path: '/work/report.md' }
const directory = { type: 'file' as const, path: '/work/old.png', isDirectory: true }
const upload = {
  type: 'image' as const, mimeType: 'image/png',
  path: 'C:\\fixture\\uploads\\session\\00000000-0000-0000-0000-000000000000-chart.png',
}

const agentReplay = {
  type: 'user_message_replay' as const, messageUuid: 'turn', content: '/agent debugger 检查 <src>',
  sessionReferences: references,
  promptCommand: {
    xml: metadata('agent', 'debugger 检查 &lt;src&gt;' + envelope),
    selectedCommand: { kind: 'agent' as const, name: 'debugger', contextLength: context.length },
    commandMaterials: { context, attachments: [directory, upload] },
  },
}

test('a late selected command fills only its identified user row and never confirms a newer identical draft', () => {
  const plain = { ...agentReplay, promptCommand: undefined }
  const first = chatReducer(createChatState('session'), plain)
  const finished = chatReducer(first, { type: 'status', state: 'idle' })
  const pending = appendPendingUserMessage(finished, plain.content, [file], references)
  const enriched = chatReducer(pending, agentReplay)
  expect(enriched.items).toHaveLength(2)
  expect(enriched.items[0]).toMatchObject({
    id: first.items[0].id, sourceMessageId: 'turn', text: plain.content,
    attachments: [{ ...directory, name: 'old.png' }, { ...upload, name: 'chart.png' }],
  })
  expect(enriched.items[0].sessionReferences).toBeUndefined()
  expect(displayedSessionReferences(enriched.items[0])).toEqual(references)
  expect(enriched.items[0].editableText).toBeUndefined()
  expect(JSON.stringify(enriched.items)).not.toContain('保密选区')
  expect(enriched.items[1]).toEqual(pending.items[1])
  expect(enriched.turnActive).toBe(false)
  expect(chatReducer(enriched, plain).items).toEqual(enriched.items)
})

test('repeated selected command acknowledgements retain the local image bytes and identity', () => {
  const image = { type: 'image' as const, name: 'local.png', mimeType: 'image/png', data: 'aGk=' }
  const pending = appendPendingUserMessage(createChatState('session'), agentReplay.content, [image], references)
  const confirmed = chatReducer(pending, agentReplay)
  const repeated = chatReducer(confirmed, agentReplay)
  expect(repeated.items).toHaveLength(1)
  expect(repeated.items[0]).toMatchObject({
    id: pending.items[0].id, delivery: 'confirmed', sourceMessageId: 'turn', attachments: [image],
  })
  expect(repeated.items[0].editableText).toBeUndefined()
  expect(attachmentImageUri(repeated.items[0].attachments![0])).toBe('data:image/png;base64,aGk=')
})

test('an exact selected context confirms the existing draft without rendering the hidden prefix', () => {
  const pending = appendPendingUserMessage(createChatState('session'), context + agentReplay.content, undefined, references)
  const confirmed = chatReducer(pending, agentReplay)
  expect(confirmed.items).toHaveLength(1)
  expect(confirmed.items[0]).toMatchObject({
    id: pending.items[0].id, text: agentReplay.content, delivery: 'confirmed', attachments: [directory, upload],
  })
  expect(confirmed.items[0].editableText).toBeUndefined()
  expect(JSON.stringify(confirmed.items)).not.toContain('保密选区')
})

test('a late receipt protects a material-bearing XML row and cannot overwrite known attachments', () => {
  const { xml, selectedCommand } = agentReplay.promptCommand
  const legacy = createChatState('session', [entry(xml)])
  const enriched = chatReducer(legacy, agentReplay)
  expect(enriched.items).toMatchObject([{ id: 'turn:0', attachments: [directory, upload] }])
  expect(enriched.items[0].editableText).toBeUndefined()
  expect(enriched.turnActive).toBe(false)
  const saved = createChatState('session', [{
    ...entry(xml), selectedCommand, commandMaterials: { context, attachments: [file] },
  }])
  expect(chatReducer(saved, agentReplay).items).toEqual(saved.items)
})

test('only matching single-command replay metadata can supply attachment labels', () => {
  const { xml, selectedCommand, commandMaterials } = agentReplay.promptCommand
  const receive = (fields: unknown) => chatReducer(createChatState('session'), parseServerEvent(JSON.stringify(fields))!)
  for (const change of [
    { xml: null }, { xml: xml + xml }, { xml: xml.replace('>agent<', '>other<') },
    { xml: xml.replace('检查', '执行') }, { xml: xml.replace('prior', 'other') },
    { selectedCommand: undefined }, { selectedCommand: { kind: 'workflow', name: 'agent', contextLength: context.length } },
    { selectedCommand: { ...selectedCommand, contextLength: [...context].length } },
    { commandMaterials: { ...commandMaterials, instructions: 'hidden' } },
    ...[
      { ...file, data: 'YQ==' }, { ...upload, uri: 'file:///private' }, { ...upload, path: '/work/raw.png' },
      { ...upload, path: '/root/uploads/session/file.txt' }, { ...directory, isDirectory: 1 }, null,
    ].map(invalid => ({ commandMaterials: { context, attachments: [file, invalid] } })),
  ]) {
    const { items } = receive({ ...agentReplay, promptCommand: { ...agentReplay.promptCommand, ...change } })
    expect(items).toHaveLength(1)
    expect(items[0].text).toBe(agentReplay.content)
    expect(items[0].attachments).toBeUndefined()
    expect(items[0].editableText).toBeUndefined()
    expect(JSON.stringify(items)).not.toContain('保密选区')
  }
  for (const fields of [
    { guideId: 'guide' }, { collaboration: { sourceSessionId: 'prior' } }, { scheduledTask: {} },
    { isMeta: true }, { isSidechain: true }, { parentToolUseId: 'parent' }, { origin: { kind: 'channel' } },
  ]) {
    expect(receive({ ...agentReplay, ...fields }).items[0].attachments).toBeUndefined()
    const [saved] = normalizeHistory([{ ...entry(xml), selectedCommand, commandMaterials, ...fields }])
    expect(saved.attachments).toBeUndefined()
    expect(saved.editableText).toBeUndefined()
  }
  const literal = '@"/work/example.png" [Image source: /work/quoted.png]'
  const { items } = receive({
    ...agentReplay, content: '/agent debugger ' + literal,
    promptCommand: { xml: metadata('agent', 'debugger ' + literal + envelope), selectedCommand, commandMaterials: { context } },
  })
  expect(items[0].attachments).toBeUndefined()
  expect(items[0].editableText).toBeUndefined()
  expect(items[0].sessionReferences).toBeUndefined()
  expect(displayedSessionReferences(items[0])).toEqual(references)
})

test.each([
  ['agent', 'debugger', 'debugger 检查 &lt;src&gt;'],
  ['tools:audit', 'tools:audit', '检查 &lt;src&gt;'],
])('/%s restores only the selected XML command and its displayable materials', (name, pick, args) => {
  const xml = ' ' + metadata(name, args + envelope) + '  '
  const selectedCommand: HistoryEntry['selectedCommand'] = {
    kind: name === 'agent' ? 'agent' : 'workflow', name: pick, contextLength: context.length,
  }
  const commandMaterials = {
    context,
    attachments: [
      { ...file, name: '报告.md', mimeType: 'text/markdown', isDirectory: false },
      directory,
      { ...upload, data: 'YQ==', uri: 'file:///private' },
    ],
  }
  const record = { ...entry([textBlock(''), textBlock(xml)]), selectedCommand, commandMaterials }
  const items = normalizeHistory([record, record])
  expect(items).toHaveLength(1)
  const [saved] = items
  expect(saved.text).toBe(`/${name} ${args.replace('&lt;src&gt;', '<src>')}`)
  expect(userMessageDisplay(saved.text).capabilities).toEqual([{ kind: 'command', id: '/' + name, label: '/' + name }])
  expect(saved.attachments).toEqual([
    { ...file, name: '报告.md', mimeType: 'text/markdown' },
    { ...directory, name: 'old.png' },
    { ...upload, name: 'chart.png' },
  ])
  expect(attachmentImageUri(saved.attachments![2])).toBeUndefined()
  expect(saved.editableText).toBeUndefined()
  expect(saved.sessionReferences).toBeUndefined()
  expect(displayedSessionReferences(saved)).toEqual(references)
  expect(JSON.stringify(saved)).not.toContain('保密选区')
  expect(record.content).toEqual([textBlock(''), textBlock(xml)])
  expect(normalizeHistory([{ ...record, commandMaterials: { context } }])[0].editableText).toBeUndefined()
})

test('stale picks, malformed prefixes and old XML do not bind paths to a command', () => {
  const xml = metadata('audit', '@"/work/literal" 示例')
  const selection = { kind: 'workflow' as const, name: 'audit', contextLength: context.length }
  const materials = { context, attachments: [file] }
  const malformed = 'Referenced workspace context:\nprivate\n\n'
  for (const fields of [
    {},
    { selectedCommand: selection },
    { commandMaterials: materials },
    { commandMaterials: materials, selectedCommand: { ...selection, name: 'different' } },
    { commandMaterials: materials, selectedCommand: { ...selection, contextLength: [...context].length } },
    { commandMaterials: materials, selectedCommand: { ...selection, contextLength: context.indexOf('/audit') } },
    { commandMaterials: { ...materials, context: malformed }, selectedCommand: { ...selection, contextLength: malformed.length } },
  ]) {
    const [saved] = normalizeHistory([{ ...entry(xml), ...fields }])
    expect(saved.text).toBe('/audit @"/work/literal" 示例')
    expect(saved.attachments).toBeUndefined()
    expect(saved.editableText).toBe(xml)
  }
  const selectedCommand = { kind: 'workflow' as const, name: 'audit' }
  const commandMaterials = { attachments: [file] }
  for (const content of ['普通正文', [textBlock(xml), textBlock(metadata('other', '第二项'))]]) {
    const [saved] = normalizeHistory([{ ...entry(content), selectedCommand, commandMaterials }])
    expect(saved.attachments).toBeUndefined()
  }
})

test('only staged image references are displayed and a legacy inline image keeps its bytes exactly once', () => {
  const xml = metadata('audit', '查看图片')
  const selectedCommand = { kind: 'workflow' as const, name: 'audit' }
  const commandMaterials = { attachments: [file, upload] }
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } }
  const [saved] = normalizeHistory([{ ...entry([image, textBlock(xml)]), selectedCommand, commandMaterials }])
  expect(saved.attachments).toEqual([{ ...file, name: 'report.md' }, { ...upload, name: 'chart.png', data: 'aGk=' }])
  expect(attachmentImageUri(saved.attachments![1])).toBe('data:image/png;base64,aGk=')
  expect(saved.editableText).toBeUndefined()
  const attachments = [
    null, { ...file, path: '' }, { ...file, path: 2 }, { ...file, path: 'data:text/plain;base64,YQ==' },
    { ...upload, path: '/work/source.png' }, { ...upload, path: 'https://remote/uploads/session/chart.png' },
    { ...upload, path: '/uploads/../chart.png' }, { ...upload, isDirectory: true },
    { type: 'tool', path: '/work/private' }, directory,
  ]
  const [filtered] = normalizeHistory([{ ...entry(xml), selectedCommand, commandMaterials: { attachments } } as HistoryEntry])
  expect(filtered.attachments).toEqual([{ ...directory, name: 'old.png' }])
})

test('a persisted replay cannot claim an identical pending draft or match different directory material', () => {
  const prompt = '/audit 检查'
  const selectedCommand = { kind: 'workflow' as const, name: 'audit' }
  const commandMaterials = { attachments: [directory] }
  const state = createChatState('session', [{ ...entry(metadata('audit', '检查')), selectedCommand, commandMaterials }])
  const [saved] = state.items
  const pending = appendPendingUserMessage(state, prompt, [file])
  const replay = { type: 'user_message_replay' as const, content: prompt, messageUuid: 'turn' }
  expect(chatReducer(pending, replay).items).toEqual(pending.items)
  expect(chatReducer(state, { ...replay, messageUuid: undefined }).items).toHaveLength(2)
  expect(chatReducer(state, { ...replay, sessionReferences: references }).items).toHaveLength(2)
  const live = chatReducer(createChatState('session'), replay).items[0]
  expect(equivalentChatItem(saved, live)).toBe(true)
  expect(equivalentChatItem(saved, { ...live, attachments: [{ ...directory, isDirectory: false }] })).toBe(false)
  expect(equivalentChatItem(saved, { ...live, sourceMessageId: undefined })).toBe(false)
})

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
