import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RuntimeSession } from '../runtime/contract.js'
import { createEventStamper } from '../runtime/eventStamp.js'
import type { ServerMessage } from '../ws/events.js'
import { readBoundedHistoryPage } from './boundedSessionHistory.js'
import { runtimeTurnOutput } from './runtimeTurnOutput.js'
import { SessionService } from './sessionService.js'
import { projectTrajectoryRows } from './trajectoryProjection.js'
import { legacyEnvName } from '../../shared/brandCompatibility.js'

const sessionId = '90662085-722d-42b3-b9c1-4342ca05ff66'
const environmentKeys = ['CLAUDE_CONFIG_DIR', legacyEnvName('LOCAL_INDEX'), 'HOME', 'USERPROFILE'] as const
let directory: string
let transcript: string
let service: SessionService
let previous: Record<string, string | undefined>

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'session-message-identity-'))
  previous = Object.fromEntries(environmentKeys.map(key => [key, process.env[key]]))
  process.env.CLAUDE_CONFIG_DIR = directory
  process.env.ECHOFLOW_LOCAL_INDEX = 'off'
  process.env.HOME = directory
  process.env.USERPROFILE = directory
  const project = join(directory, 'projects', 'fixture')
  await mkdir(project, { recursive: true })
  transcript = join(project, `${sessionId}.jsonl`)
  service = new SessionService()
})

afterEach(async () => {
  for (const key of environmentKeys) {
    if (previous[key] === undefined) delete process.env[key]
    else process.env[key] = previous[key]
  }
  await rm(directory, { recursive: true, force: true })
})

const entry = (uuid: string | undefined, role: 'user' | 'assistant', content: unknown, parentUuid: string | null = null) => ({
  type: role,
  uuid,
  parentUuid,
  message: { role, content },
  sessionId,
  timestamp: '2026-11-07T00:00:00.000Z',
})

async function seed(entries: unknown[]) {
  await writeFile(transcript, entries.map(value => JSON.stringify(value)).join('\n') + '\n')
}

test('cold history only attributes tool results with an explicit transcript issuer', async () => {
  const result = { type: 'tool_result', tool_use_id: 'Read:0', content: 'read' }
  await seed([
    entry('call', 'assistant', [{ type: 'tool_use', id: 'Read:0', name: 'Read', input: {} }]),
    entry(undefined, 'user', [result], 'call'),
    { ...entry('empty', 'user', [result], 'call'), sourceToolAssistantUUID: '  ' },
    { ...entry('invalid', 'user', [result], 'call'), sourceToolAssistantUUID: 42 },
    { ...entry('prompt', 'user', 'continue'), sourceToolAssistantUUID: 'call' },
    { ...entry('receipt', 'user', [result], 'prompt'), sourceToolAssistantUUID: 'call' },
  ])
  const original = await readFile(transcript, 'utf8')
  const cold = new SessionService()
  for (const messages of [
    await cold.getSessionMessages(sessionId),
    (await cold.getSessionHistory(sessionId)).messages,
    (await cold.getSessionHistoryPage(sessionId, { full: true })).messages,
  ]) {
    expect(messages).toHaveLength(6)
    for (const message of messages.slice(0, -1)) expect(message).not.toHaveProperty('sourceToolAssistantUUID')
    expect(messages.at(-1)).toMatchObject({ id: 'receipt', parentUuid: 'prompt', sourceToolAssistantUUID: 'call' })
  }
  expect(await readFile(transcript, 'utf8')).toBe(original)
})

test('only an intact single human command owns the selected materials in full and paged history', async () => {
  const xml = '<command-message>audit</command-message>\n<command-name>/audit</command-name>'
  const selectedCommand = { kind: 'workflow', name: 'audit' } as const
  const file = { type: 'file', path: 'src/utils', isDirectory: true }
  const commandMaterials = { attachments: [file] }
  const pick = { selectedCommand, commandMaterials }
  const prompt = (id: string, content: unknown = xml) => ({ ...entry(id, 'user', content), ...pick })
  await seed([
    prompt('valid'),
    { ...prompt('keyboard'), origin: { kind: 'human' } },
    entry('legacy', 'user', xml),
    { ...prompt('missing'), selectedCommand: undefined },
    { ...prompt('different'), selectedCommand: { ...selectedCommand, name: 'other' } },
    { ...prompt('conflicting'), selectedCommand: { kind: 'agent', name: 'audit' } },
    { ...prompt('context'), selectedCommand: { ...selectedCommand, contextLength: 9 } },
    { ...prompt('extra'), commandMaterials: { ...commandMaterials, instructions: 'hidden' } },
    { ...prompt('payload'), commandMaterials: { attachments: [{ ...file, data: 'body' }] } },
    { ...prompt('url'), commandMaterials: { attachments: [{ type: 'file', path: 'data:image/png;base64,YQ==' }] } },
    { ...prompt('unstaged'), commandMaterials: { attachments: [{ type: 'image', path: '/repo/image.png' }] } },
    { ...prompt('truncated'), bodyTruncated: true },
    { ...prompt('child'), parent_tool_use_id: 'other' },
    { ...prompt('automation'), origin: { kind: 'channel' } },
    { ...prompt('virtual'), isVirtual: true },
    { ...prompt('synthetic'), isSynthetic: true },
    { ...prompt('output'), toolUseResult: { output: 'other' } },
    { ...entry('assistant', 'assistant', xml), ...pick },
    prompt('typed', '/audit'),
    prompt('twice', xml + '\n' + xml),
    prompt('split', [{ type: 'text', text: xml }, { type: 'text', text: xml }]),
  ])
  const original = await readFile(transcript, 'utf8')
  for (const messages of [
    await service.getSessionMessages(sessionId),
    (await service.getSessionHistoryPage(sessionId)).messages,
  ]) {
    expect(messages.filter(row => row.selectedCommand || row.commandMaterials)).toMatchObject([
      { id: 'valid', content: xml, ...pick }, { id: 'keyboard', content: xml, ...pick },
    ])
    expect(messages.find(row => row.id === 'legacy')?.content).toBe(xml)
  }
  expect(await readFile(transcript, 'utf8')).toBe(original)
})

async function seedRuntime() {
  const owner = { nativeSessionId: 'external', accountFingerprint: 'a'.repeat(64) }
  await seed([{
    type: 'session-meta', workDir: directory,
    executionBinding: {
      schemaVersion: 1, engineId: 'antigravity', driverId: 'antigravity-acp',
      installationId: 'fixture', cwd: directory, ...owner,
    },
  }])
  return owner
}

test('a single runtime batch keeps reversed receipts linked across a history page cut', async () => {
  const owner = await seedRuntime()
  const call = { type: 'tool_use', id: 'Read:0', name: 'Read', parentToolUseId: 'parent' } as const
  const result = { type: 'tool_result', tool_use_id: 'Read:0', parentToolUseId: 'parent' } as const
  await service.appendRuntimeMessage(sessionId, owner, { blocks: [
    { ...call, uuid: 'a', input: { file_path: 'a.txt' } },
    { ...call, uuid: 'b', input: { file_path: 'b.txt' } },
    { ...result, uuid: 'rb', sourceToolAssistantUUID: 'b', content: 'B done', is_error: false },
    { ...result, uuid: 'ra', sourceToolAssistantUUID: 'a', content: 'Tool outcome unknown.', is_error: true },
  ] })

  const cold = new SessionService()
  const page = await cold.getSessionHistoryPage(sessionId, { limit: 2, mediaRefs: true })
  expect(page.messages).toMatchObject([
    { id: 'rb', parentUuid: 'b', parentToolUseId: 'parent', sourceToolAssistantUUID: 'b' },
    { id: 'ra', parentUuid: 'rb', parentToolUseId: 'parent', sourceToolAssistantUUID: 'a' },
  ])
  expect(page.messages[1]!.content).toEqual([
    { type: 'tool_result', tool_use_id: 'Read:0', content: 'Tool outcome unknown.', is_error: true },
  ])
  const older = await cold.getSessionHistoryPage(sessionId, { cursor: page.page.nextCursor!, limit: 2 })
  expect(older.messages.map(message => message.id)).toEqual(['a', 'b'])

  const { entries } = await readBoundedHistoryPage(transcript)
  const rows = projectTrajectoryRows(entries, { turnBase: 0, skipSidechain: true })
  expect(rows.filter(row => row.kind === 'tool').map(row => [row.parentId, row.inputSummary, row.resultPreview, row.isError])).toEqual([
    ['a:a', 'a.txt', 'Tool outcome unknown.', true],
    ['a:b', 'b.txt', 'B done', undefined],
  ])

  await service.appendRuntimeMessage(sessionId, owner, { blocks: [
    { ...call, uuid: 'manual', input: {} },
    { ...result, uuid: 'unattributed', content: 'manual result', is_error: false },
  ] })
  const last = (await cold.getSessionHistoryPage(sessionId, { limit: 1 })).messages[0]
  expect(last).toMatchObject({ id: 'unattributed', parentUuid: 'manual' })
  expect(last).not.toHaveProperty('sourceToolAssistantUUID')
})

test('interrupted runtime turns preserve live tool issuers across separate transcript flushes', async () => {
  const owner = await seedRuntime() as RuntimeSession
  const frames: ServerMessage[] = []
  const stamp = createEventStamper({ sessionId, runId: 'run' })
  const output = runtimeTurnOutput(service, sessionId, owner, frame => frames.push(frame), () => true)
  for (const toolCallId of ['a', 'b']) {
    output.consume(stamp({
      kind: 'tool.started', toolCallId, toolUseId: 'Read:0', name: 'Read', input: null, native: null,
      preview: { name: 'Read', input: { file_path: toolCallId } },
    }))
  }
  output.consume(stamp({ kind: 'tool.completed', toolCallId: 'b', resultSummary: 'B done', isError: false, output: null, native: null }))
  output.guide('guide', 'stop after B')
  await output.drain()
  output.consume(stamp({ kind: 'turn.completed', reason: 'cancelled', native: null }))
  expect(await output.finish(true)).toMatchObject({ saved: true, completed: false })

  const [a, b] = frames.filter(frame => frame.type === 'tool_use_complete').map(frame => frame.messageUuid)
  expect(a).toBeString()
  expect(b).toBeString()
  expect(a).not.toBe(b)
  expect(frames.filter(frame => frame.type === 'tool_result').map(frame => frame.sourceToolAssistantUUID)).toEqual([b, a])
  const cold = new SessionService()
  const { messages } = await cold.getSessionHistory(sessionId)
  expect(messages.filter(row => row.type === 'tool_result')).toMatchObject([
    { sourceToolAssistantUUID: b, parentUuid: b },
    { sourceToolAssistantUUID: a, parentUuid: 'guide' },
  ])
  const tail = await cold.getSessionHistoryPage(sessionId, { limit: 1 })
  expect(tail.messages).toMatchObject([{ type: 'tool_result', sourceToolAssistantUUID: a }])
  const { entries } = await readBoundedHistoryPage(transcript)
  const rows = projectTrajectoryRows(entries, { turnBase: 0, skipSidechain: true })
  expect(rows.filter(row => row.kind === 'tool').map(row => [row.parentId, row.inputSummary, row.resultPreview])).toEqual([
    [`a:${a}`, 'a', 'Tool outcome unknown.'],
    [`a:${b}`, 'b', 'B done'],
  ])
})

test('history projects repeated transcript UUIDs once before they become duplicate desktop row keys', async () => {
  const entries: unknown[] = [entry('prompt', 'user', 'Read the files one by one')]
  const expectedIds = ['prompt']
  for (let index = 1; index <= 4; index++) {
    const body = entry(`body-${index}`, 'assistant', [{ type: 'text', text: `Read page ${index}; continue with the next page` }])
    entries.push(
      body,
      body,
      entry(`call-${index}`, 'assistant', [{ type: 'tool_use', id: `bash-${index}`, name: 'Bash', input: { command: `sleep 10 && cat page-${index}.txt` } }]),
      entry(`result-${index}`, 'user', [{ type: 'tool_result', tool_use_id: `bash-${index}`, content: `Page ${index}` }]),
    )
    expectedIds.push(`body-${index}`, `call-${index}`, `result-${index}`)
  }
  await seed(entries)
  const original = await readFile(transcript, 'utf8')

  const messages = await service.getSessionMessages(sessionId, { includeSubagents: false })
  expect(messages.map(message => message.id)).toEqual(expectedIds)
  expect((await service.getSessionHistory(sessionId)).messages.map(message => message.id)).toEqual(expectedIds)
  expect((await service.getSessionHistoryPage(sessionId, { full: true })).messages.map(message => message.id)).toEqual(expectedIds)
  expect(await readFile(transcript, 'utf8')).toBe(original)
})

test('duplicate identity uses the latest record for both its message and sidechain ownership', async () => {
  await seed([
    entry('owner', 'assistant', [{ type: 'tool_use', id: 'old-agent-tool', name: 'Agent', input: {} }]),
    entry('child', 'assistant', [{ type: 'text', text: 'Child answer' }], 'owner'),
    entry('reply', 'assistant', [{ type: 'text', text: 'Partial answer' }]),
    entry('owner', 'assistant', [{ type: 'tool_use', id: 'new-agent-tool', name: 'Agent', input: {} }]),
    { ...entry('child', 'assistant', [{ type: 'text', text: 'Child answer' }], 'owner'), isSidechain: true },
    entry('reply', 'assistant', [{ type: 'text', text: 'Completed answer' }]),
  ])

  const messages = await service.getSessionMessages(sessionId, { includeSubagents: false })
  expect(messages.map(message => message.id)).toEqual(['owner', 'child', 'reply'])
  expect(messages[0]?.content).toEqual([{ type: 'tool_use', id: 'new-agent-tool', name: 'Agent', input: {} }])
  expect(messages[1]?.parentToolUseId).toBe('new-agent-tool')
  expect(messages[2]?.content).toEqual([{ type: 'text', text: 'Completed answer' }])
})

test('equal text with distinct or missing transcript UUIDs remains separate conversation messages', async () => {
  await seed([
    entry('first', 'assistant', 'Read the next page'),
    entry('second', 'assistant', 'Read the next page'),
    entry(undefined, 'assistant', 'Read the next page'),
    entry(undefined, 'assistant', 'Read the next page'),
  ])

  const messages = await service.getSessionMessages(sessionId, { includeSubagents: false })
  expect(messages).toHaveLength(4)
  expect(new Set(messages.map(message => message.id)).size).toBe(4)
  expect(messages.map(message => message.content)).toEqual(Array(4).fill('Read the next page'))
})
