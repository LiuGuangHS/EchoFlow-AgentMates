import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { ApiError } from '../middleware/errorHandler.js'
import { createTranscriptReadBudget, SessionService } from './sessionService.js'

const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const toolUseId = 'Agent:0'
let directory: string
let transcript: string
let children: string
let service: SessionService
let previous: NodeJS.ProcessEnv

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'session-agent-links-'))
  previous = { ...process.env }
  const environment = createSandboxedTestEnvironment(directory, {
    ECHOFLOW_LOCAL_INDEX: 'off', PATH: process.env.PATH!,
  })
  Object.assign(process.env, environment)
  const project = join(environment.CLAUDE_CONFIG_DIR!, 'projects', 'fixture')
  transcript = join(project, sessionId + '.jsonl')
  children = join(project, sessionId, 'subagents')
  await mkdir(children, { recursive: true })
  service = new SessionService()
})

afterEach(async () => {
  for (const key of Object.keys(process.env)) {
    if (!(key in previous)) delete process.env[key]
  }
  Object.assign(process.env, previous)
  await rm(directory, { recursive: true, force: true })
})

function jsonl(rows: unknown[]) {
  return rows.map(row => JSON.stringify(row)).join('\n') + '\n'
}

function call(uuid: string | undefined, name = 'Agent', id = toolUseId) {
  return {
    type: 'assistant', uuid,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] },
  }
}

function receipt(agentId: string, sourceToolAssistantUUID?: string, content: unknown = 'agentId: ' + agentId) {
  return {
    type: 'user', uuid: 'receipt-' + agentId, sourceToolAssistantUUID,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] },
  }
}

function child(agentId: string, rows: unknown[] = [call('read-' + agentId, 'Read', 'Read:0')]) {
  return writeFile(join(children, 'agent-' + agentId + '.jsonl'), jsonl(rows))
}

function prompt(uuid: string) {
  return { type: 'user', uuid, cwd: directory, message: { role: 'user', content: uuid } }
}

function readBudget(maxSourceBytes: number, maxRetainedBytes = 4096) {
  return createTranscriptReadBudget({
    maxSourceBytes, maxRetainedBytes,
    overBudgetError: new ApiError(413, 'Checkpoint budget exceeded', 'HISTORY_CHECKPOINT_PREVIEW_LIMIT'),
  })
}

test('budgeted history follows early sourced Agent and nested Task receipts without retaining their bodies', async () => {
  const body = 'large tool output'.repeat(4096)
  const root = jsonl([receipt('outer', 'a', body + '\nagentId: outer'), call('a')])
  const nested = receipt('inner', 'b', [
    { type: 'text', text: body },
    { type: 'image', source: { type: 'base64', data: body } },
    { type: 'text', text: 'agentId: inner (resume)' },
  ])
  const branch = [{ ...nested, toolUseResult: { output: body } }, call('b', 'Task')]
  const leaf = [call('read-inner', 'Read', 'Read:0')]
  await writeFile(transcript, root)
  await child('outer', branch)
  await child('inner', leaf)

  const full = await service.getSessionMessagesWithEvidence(sessionId)
  expect(full.transcriptEvidenceComplete).toBe(true)
  expect(full.messages.at(-1)?.id).toBe('read-inner')
  const sourceBytes = Buffer.byteLength(root + jsonl(branch) + jsonl(leaf))
  const budget = readBudget(sourceBytes)
  const limited = await service.getSessionMessagesWithEvidence(sessionId, { omitToolOutputs: budget })
  expect(limited.messages.map(row => row.id)).toEqual(full.messages.map(row => row.id))
  expect(limited.transcriptEvidenceComplete).toBe(true)
  expect(JSON.stringify(limited.messages)).not.toContain('large tool output')
  expect(budget.sourceBytes).toBe(sourceBytes)

  const rootOnly = await service.getSessionMessages(sessionId, {
    includeSubagents: false, omitToolOutputs: readBudget(Buffer.byteLength(root)),
  })
  expect(rootOnly.map(row => row.id)).toEqual(['receipt-outer', 'a'])
  expect(rootOnly[0]?.content).toMatchObject([{ content: '' }])
  for (const limit of [readBudget(sourceBytes - 1), readBudget(sourceBytes, budget.retainedBytes - 1)]) {
    await expect(service.getSessionMessagesWithEvidence(sessionId, { omitToolOutputs: limit }))
      .rejects.toBe(limit.overBudgetError)
  }
})

test('budgeted history drops large outputs from reused tool IDs and links only the issuing agent', async () => {
  const body = 'large tool output'.repeat(4096)
  const ordinary = receipt('unrelated', 'other', 'agentId: unrelated\n' + body)
  const result = receipt('first', undefined, body + '\nagentId: first')
  const source = jsonl([call('a'), call('other', 'Read'), ordinary, result])
  await writeFile(transcript, source)
  await child('first')
  await child('unrelated')

  const { messages, transcriptEvidenceComplete } = await service.getSessionMessagesWithEvidence(sessionId, {
    omitToolOutputs: readBudget(Buffer.byteLength(source) + 1024),
  })
  expect(messages.filter(row => row.parentToolUseId).map(row => row.id)).toEqual(['read-first'])
  expect(transcriptEvidenceComplete).toBe(true)
  expect(JSON.stringify(messages)).not.toContain('large tool output')
  expect(messages.find(row => row.id === ordinary.uuid)?.content).toMatchObject([{ content: '' }])
})

test('budgeted history cannot use an unsourced or foreign early receipt to prove a later call', async () => {
  const source = jsonl([receipt('unsourced'), receipt('foreign', 'other'), call('a')])
  await writeFile(transcript, source)
  await child('unsourced')
  await child('foreign')

  const { messages, transcriptEvidenceComplete } = await service.getSessionMessagesWithEvidence(sessionId, {
    omitToolOutputs: readBudget(Buffer.byteLength(source)),
  })
  expect(transcriptEvidenceComplete).toBe(false)
  expect(messages.map(row => row.id)).toEqual(['receipt-unsourced', 'receipt-foreign', 'a'])
})

test('merged history keeps both Agent transcripts when same-id calls return in reverse order', async () => {
  const source = jsonl([
    call('a'), call('b'), receipt('second', 'b'), { ...receipt('first', 'a'), parentUuid: 'b' },
  ])
  await writeFile(transcript, source)
  await child('first')
  await child('second')

  const { messages, transcriptEvidenceComplete } = await service.getSessionMessagesWithEvidence(sessionId)
  expect(messages.filter(row => row.parentToolUseId).map(row => row.id).sort()).toEqual(['read-first', 'read-second'])
  for (const [issuer, agent] of [['a', 'first'], ['b', 'second']] as const) {
    const parent = messages.find(row => row.id === 'read-' + agent)!.parentToolUseId
    expect(messages.find(row => row.id === issuer)?.content).toMatchObject([{ id: parent, original_tool_use_id: toolUseId }])
    expect(messages.find(row => row.id === 'receipt-' + agent)?.content).toMatchObject([{ tool_use_id: parent, original_tool_use_id: toolUseId }])
  }
  expect(transcriptEvidenceComplete).toBe(true)
  const root = await service.getSessionMessages(sessionId, { includeSubagents: false })
  expect(root.map(row => row.content)).toEqual([call('a'), call('b'), receipt('second'), receipt('first')].map(row => row.message.content))
  expect(await readFile(transcript, 'utf8')).toBe(source)
})

test('turn checkpoints attribute each legacy Task write to its own prompt even without UUIDs on tool records', async () => {
  const { listSessionTurnCheckpoints } = await import('./sessionRewindService.js')
  const rows: unknown[] = [{ type: 'session-meta', workDir: directory }]
  const paths: string[] = []
  for (const id of ['first', 'second']) {
    rows.push(prompt(id), call(undefined, 'Task'), { ...receipt(id), uuid: undefined })
    const file = join(directory, id + '.txt')
    paths.push(file)
    await writeFile(file, id)
    await child(id, [
      { type: 'assistant', uuid: 'write-' + id, message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'write', name: 'Write', input: { file_path: file, content: id } },
      ] } },
      { type: 'user', uuid: 'written-' + id, message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'write', content: 'Done' },
      ] } },
    ])
  }
  await writeFile(transcript, jsonl(rows))

  const checkpoints = await listSessionTurnCheckpoints(sessionId)
  expect(checkpoints.map(row => row.code.filesChanged)).toEqual(paths.map(file => [file]))
})

test('one unsourced receipt cannot prove the owner or completeness of two concurrent calls', async () => {
  await writeFile(transcript, jsonl([call('a'), call('b'), { ...receipt('unknown'), parentUuid: 'b' }]))
  await child('unknown')

  const { messages, transcriptEvidenceComplete } = await service.getSessionMessagesWithEvidence(sessionId)
  expect(transcriptEvidenceComplete).toBe(false)
  expect(messages.map(row => row.id)).toEqual(['a', 'b', 'receipt-unknown'])
})

test('a resumed transcript shared by two same-id launches cannot prove either turn’s file changes', async () => {
  const first = receipt('shared', 'a')
  const resumed = { ...receipt('shared', 'b'), uuid: 'receipt-resumed' }
  await writeFile(transcript, jsonl([prompt('first'), call('a'), first, prompt('second'), call('b'), resumed]))
  await child('shared')

  const { messages, transcriptEvidenceComplete } = await service.getSessionMessagesWithEvidence(sessionId)
  expect(messages.map(row => row.id)).toEqual(['first', 'a', first.uuid, 'second', 'b', resumed.uuid])
  expect(transcriptEvidenceComplete).toBe(false)
  expect((await service.getSubagentTranscriptMessages(sessionId, 'shared')).map(row => row.id)).toEqual(['read-shared'])
})

test('a sourced receipt proves only its own nested call and cannot cover an unresolved sibling', async () => {
  await writeFile(transcript, jsonl([call('parent'), receipt('outer')]))
  await child('outer', [call('a'), call('b'), receipt('first', 'a'), receipt('unrelated', 'other')])
  await child('first')
  await child('unrelated')

  const { messages, transcriptEvidenceComplete } = await service.getSessionMessagesWithEvidence(sessionId)
  expect(messages.filter(row => row.id.startsWith('read-')).map(row => row.id)).toEqual(['read-first'])
  expect(transcriptEvidenceComplete).toBe(false)
})

test('early sourced results close their slots and legacy results respect competing tools and parents', async () => {
  await writeFile(transcript, jsonl([
    receipt('first', 'a'), call('a'), call('b'), call('other', 'Read'),
    receipt('ambiguous'), receipt('other-tool', 'other'),
    { ...receipt('other-parent'), parent_tool_use_id: 'foreign' },
    { ...receipt('side'), isSidechain: true },
    receipt('second'),
  ]))
  await child('first')
  await child('second')

  const { messages, transcriptEvidenceComplete } = await service.getSessionMessagesWithEvidence(sessionId)
  expect(messages.filter(row => row.id.startsWith('read-')).map(row => row.id)).toEqual(['read-first', 'read-second'])
  expect(transcriptEvidenceComplete).toBe(true)
})

function notice(taskId?: string, ownerAgentId?: string) {
  return {
    type: 'agentmates-task-notification',
    taskNotification: { toolUseId, taskId, ownerAgentId, status: 'completed' },
  }
}

test('trimming a later turn preserves a nested notice for every retained Agent with the same tool id', async () => {
  const retained = [call('a'), receipt('first', 'a'), call('b'), receipt('second', 'b')]
  const nested = notice('child', 'first')
  const resumed = { ...receipt('first', 'c'), uuid: 'receipt-resumed' }
  await writeFile(transcript, jsonl([...retained, prompt('cut'), call('c'), resumed, nested]))

  await service.trimSessionMessagesFrom(sessionId, 'cut')
  expect(await readFile(transcript, 'utf8')).toBe(jsonl([...retained, nested]))
})

test('late receipts across a cut preserve earlier owners and remove only proven discarded tasks', async () => {
  const retained = [call('a'), notice('first')]
  const late = [notice('nested', 'first'), notice(), notice('unrelated')]
  await writeFile(transcript, jsonl([
    ...retained, prompt('cut'), call('b'), receipt('second', 'b'), receipt('first', 'a'),
    notice('second'), notice('nested', 'second'), ...late,
  ]))

  await service.trimSessionMessagesFrom(sessionId, 'cut')
  expect(await readFile(transcript, 'utf8')).toBe(jsonl([...retained, ...late]))
})

test('trim protects shared notices when the earlier launch has no receipt or resumes the same agent', async () => {
  const retained = [call('a'), receipt('shared', 'a'), call('pending')]
  const late = [notice('shared'), notice('second')]
  await writeFile(transcript, jsonl([
    ...retained, prompt('cut'), call('b'), receipt('second', 'b'),
    call('c'), { ...receipt('shared', 'c'), uuid: 'resumed' }, ...late,
  ]))

  await service.trimSessionMessagesFrom(sessionId, 'cut')
  expect(await readFile(transcript, 'utf8')).toBe(jsonl([...retained, ...late]))
})
