import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import type { UUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSessionId, getSessionProjectDir, switchSession } from '../../bootstrap/state.js'
import { PDF_EXTRACT_SIZE_THRESHOLD } from '../../constants/apiLimits.js'
import * as analytics from '../../services/analytics/index.js'
import { getEmptyToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import { asSessionId } from '../../types/ids.js'
import type { AssistantMessage, UserMessage } from '../../types/message.js'
import { getChangedFiles } from '../../utils/attachments.js'
import { loadMessagesFromJsonlPath } from '../../utils/conversationRecovery.js'
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js'
import { parseJSONL } from '../../utils/json.js'
import {
  createAssistantMessage,
  createCompactBoundaryMessage,
  createUserMessage,
  normalizeMessagesForAPI,
} from '../../utils/messages.js'
import * as pdf from '../../utils/pdf.js'
import { createSessionBranch } from '../../utils/sessionBranching.js'
import {
  adoptResumedSessionFile,
  clearSessionMessagesCache,
  flushSessionStorage,
  getLastSessionLog,
  loadTranscriptFile,
  loadTranscriptFromFile,
  recordTranscript,
  resetProjectForTesting,
} from '../../utils/sessionStorage.js'
import { SKIP_PRECOMPACT_THRESHOLD } from '../../utils/sessionStoragePortable.js'
import { FileWriteTool } from '../FileWriteTool/FileWriteTool.js'
import { FileReadTool } from './FileReadTool.js'
import { getImageCreator } from './imageProcessor.js'
import { asciiPDF } from './fixtures/asciiPDF.js'

const directories: string[] = []
const originalSimple = process.env.CLAUDE_CODE_SIMPLE
const originalCheckpoints = process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
let pageCount: ReturnType<typeof spyOn>

beforeEach(() => {
  process.env.CLAUDE_CODE_SIMPLE = '1'
  process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING = '1'
  // The fixture is a valid one-page PDF. Avoid depending on a system pdfinfo.
  pageCount = spyOn(pdf, 'getPDFPageCount').mockResolvedValue(1)
})

afterEach(async () => {
  pageCount.mockRestore()
  for (const [name, value] of [
    ['CLAUDE_CODE_SIMPLE', originalSimple],
    ['CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING', originalCheckpoints],
  ] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

function context(): ToolUseContext {
  return {
    readFileState: createFileStateCacheWithSizeLimit(100),
    abortController: new AbortController(),
    updateFileHistoryState: () => {},
    getAppState: () => ({ toolPermissionContext: getEmptyToolPermissionContext() }),
  } as unknown as ToolUseContext
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'agentmates-pdf-write-'))
  directories.push(root)
  const filePath = join(root, 'report.pdf')
  const original = asciiPDF('ORIGINAL')
  const replacement = asciiPDF('REPLACEMENT')
  await writeFile(filePath, original)
  return { root, filePath, original, replacement }
}

test('full PDF Read authorizes exact ASCII PDF replacement and keeps later Reads as documents', async () => {
  const { root, filePath, original, replacement } = await fixture()
  const ctx = context()
  const templatePath = join(root, 'template.txt')
  await writeFile(templatePath, replacement)
  const template = await FileReadTool.call({ file_path: templatePath }, ctx)
  expect(template.data.type).toBe('text')
  if (template.data.type !== 'text') throw new Error('Expected text template')
  expect(template.data.file.content).toBe(replacement)
  const input = { file_path: filePath, content: template.data.file.content }
  expect(await FileWriteTool.validateInput(input, ctx)).toMatchObject({ result: false, errorCode: 2 })

  const result = await FileReadTool.call({ file_path: filePath }, ctx)
  expect(result.data.type).toBe('pdf')
  expect(result.newMessages?.[0]?.message.content).toMatchObject([
    { type: 'document', source: { data: Buffer.from(original).toString('base64') } },
  ])
  expect(await FileWriteTool.validateInput(input, ctx)).toEqual({ result: true })

  // A cached PDF read must still send the document, not a text-range dedup stub.
  expect((await FileReadTool.call({ file_path: filePath }, ctx)).data.type).toBe('pdf')
  await FileWriteTool.call(input, ctx, undefined as never, { uuid: 'pdf-write-test' } as never)
  expect(await readFile(filePath)).toEqual(Buffer.from(replacement))
  const afterWrite = await FileReadTool.call({ file_path: filePath }, ctx)
  expect(afterWrite.data.type).toBe('pdf')
  if (afterWrite.data.type === 'pdf') {
    expect(Buffer.from(afterWrite.data.file.base64, 'base64')).toEqual(Buffer.from(replacement))
  }
  expect((await FileReadTool.call({ file_path: filePath }, ctx)).data.type).toBe('pdf')
  expect(await FileWriteTool.validateInput(input, context())).toMatchObject({ result: false, errorCode: 2 })
})

async function appendAfterResume(root: string, sessionId: UUID, expected: UUID[]) {
  const previousSession = getSessionId()
  const previousDir = getSessionProjectDir()
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  const previousPersistence = process.env.TEST_ENABLE_SESSION_PERSISTENCE
  try {
    process.env.CLAUDE_CONFIG_DIR = root
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
    resetProjectForTesting()
    switchSession(asSessionId(sessionId), root)
    const log = await getLastSessionLog(sessionId)
    if (!log) throw new Error('Missing PDF session')
    expect(log.leafUuid).toBe(expected.at(-1))
    expect(log.messages.map(row => row.uuid)).toEqual(expected)
    adoptResumedSessionFile()
    const followUp = createUserMessage({ content: 'Next question' })
    const answer = createAssistantMessage({ content: 'Later answer' })
    await recordTranscript([...log.messages, followUp, answer])
    await flushSessionStorage()
    return { followUp, answer }
  } finally {
    clearSessionMessagesCache()
    resetProjectForTesting()
    switchSession(previousSession, previousDir)
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
    if (previousPersistence === undefined) delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
    else process.env.TEST_ENABLE_SESSION_PERSISTENCE = previousPersistence
  }
}

test.each(['normal', 'compacted', 'large'])('parallel Read keeps the PDF paired through %s JSONL resume, append and historical fork', async kind => {
  const { root, filePath, original } = await fixture()
  const notesPath = join(root, 'notes.txt')
  await writeFile(notesPath, 'notes')
  const ctx = context()
  const [report, notes] = await Promise.all([
    FileReadTool.call({ file_path: filePath }, ctx),
    FileReadTool.call({ file_path: notesPath }, ctx),
  ])
  const document = report.newMessages?.[0]
  if (report.data.type !== 'pdf' || document?.type !== 'user') throw new Error('Missing PDF supplement')
  expect(notes.data.type).toBe('text')
  const prompt = createUserMessage({ content: 'Read both files' })
  const call = (id: string, path: string) => createAssistantMessage({
    content: [{ type: 'tool_use', id, name: FileReadTool.name, input: { file_path: path } }],
  })
  const first = call('report', filePath)
  const second = call('notes', notesPath)
  second.message.id = first.message.id
  const pdfBlock = FileReadTool.mapToolResultToToolResultBlockParam(report.data, 'report')
  const notesBlock = FileReadTool.mapToolResultToToolResultBlockParam(notes.data, 'notes')
  expect([pdfBlock.tool_use_id, notesBlock.tool_use_id]).toEqual(['report', 'notes'])
  const pdfResult = createUserMessage({ content: [pdfBlock], sourceToolAssistantUUID: first.uuid })
  const notesResult = createUserMessage({ content: [notesBlock], sourceToolAssistantUUID: second.uuid })
  const reply = createAssistantMessage({ content: 'Done' })
  const abandoned = createUserMessage({ content: kind === 'large' ? 'x'.repeat(SKIP_PRECOMPACT_THRESHOLD) : 'abandoned' })
  const compacted = kind === 'compacted'
  const boundary = createCompactBoundaryMessage('auto', 180000, notesResult.uuid)
  const summary = createUserMessage({ content: 'Summary', isCompactSummary: true })
  boundary.compactMetadata.preservedSegment = {
    headUuid: first.uuid, tailUuid: notesResult.uuid, anchorUuid: summary.uuid,
  }
  const sessionId = crypto.randomUUID()
  const file = join(root, sessionId + '.jsonl')
  // Each result points to its own call. The document is off the final reply's parent chain.
  const rows = [
    { parentUuid: null, ...prompt },
    { parentUuid: prompt.uuid, ...abandoned },
    { parentUuid: prompt.uuid, ...first },
    { parentUuid: first.uuid, ...second },
    { parentUuid: first.uuid, ...pdfResult },
    { parentUuid: pdfResult.uuid, ...document },
    { parentUuid: pdfResult.uuid, ...createUserMessage({ content: 'other turn' }) },
    { parentUuid: pdfResult.uuid, ...createUserMessage({ content: 'unrelated', isMeta: true }) },
    { parentUuid: pdfResult.uuid, ...document, uuid: crypto.randomUUID(), isSidechain: true },
    { parentUuid: pdfResult.uuid, ...document, uuid: crypto.randomUUID(), sourceToolUseID: 'notes' },
    { parentUuid: second.uuid, ...notesResult },
    ...(compacted ? [{ parentUuid: null, ...boundary }, { parentUuid: boundary.uuid, ...summary }] : []),
    { parentUuid: compacted ? summary.uuid : notesResult.uuid, ...reply, metadata: { isSidechain: true } },
  ]
  const bytes = Buffer.from(rows.map(({ parentUuid, ...row }, index) => JSON.stringify({
    parentUuid, isSidechain: false, sessionId, cwd: root, userType: 'external', version: '1.0.0',
    ...row, timestamp: new Date(1_700_000_000_000 + index).toISOString(),
  })).join('\n') + '\n')
  await writeFile(file, bytes)
  if (kind === 'large') {
    for (const keepAllLeaves of [true, false]) {
      const { messages } = await loadTranscriptFile(file, { keepAllLeaves })
      expect(messages.has(abandoned.uuid)).toBe(keepAllLeaves)
    }
  }

  const expected = [
    ...(compacted ? [boundary.uuid, summary.uuid] : [prompt.uuid]),
    first.uuid, second.uuid, pdfResult.uuid, document.uuid, notesResult.uuid, reply.uuid,
  ]
  async function checkReaders(path: string, id: UUID, later: (UserMessage | AssistantMessage)[] = []) {
    const ids = [...expected, ...later.map(row => row.uuid)]
    const log = await loadTranscriptFromFile(path)
    const resumed = await loadMessagesFromJsonlPath(path)
    expect(log.leafUuid).toBe(ids.at(-1))
    expect(resumed.sessionId).toBe(id)
    for (const messages of [log.messages, resumed.messages]) {
      expect(messages.map(row => row.uuid)).toEqual(ids)
      expect(normalizeMessagesForAPI(messages).map(row => row.message.content)).toEqual([
        compacted ? summary.message.content : prompt.message.content,
        [...first.message.content, ...second.message.content],
        [pdfBlock, notesBlock, { type: 'document', source: {
          type: 'base64', media_type: 'application/pdf', data: Buffer.from(original).toString('base64'),
        } }],
        reply.message.content,
        ...later.map(row => row.message.content),
      ])
    }
  }
  await checkReaders(file, sessionId)
  expect(await readFile(file)).toEqual(bytes)
  const { followUp, answer } = await appendAfterResume(root, sessionId, expected)
  const written = await readFile(file)
  expect(written.subarray(0, bytes.length)).toEqual(bytes)
  const appended = parseJSONL<{ uuid?: string; parentUuid?: string }>(written.subarray(bytes.length))
  expect(appended.filter(row => row.uuid).map(row => [row.uuid, row.parentUuid])).toEqual([
    [followUp.uuid, reply.uuid], [answer.uuid, followUp.uuid],
  ])
  await checkReaders(file, sessionId, [followUp, answer])
  const fork = await createSessionBranch({
    sourceSessionId: sessionId, sourceTranscriptPath: file, sourceWorkDir: root, targetMessageId: reply.uuid,
  })
  expect(fork.serializedMessages.map(row => row.uuid)).toEqual(expected)
  const forkBytes = await readFile(fork.forkPath)
  await checkReaders(fork.forkPath, fork.sessionId)
  expect(await readFile(fork.forkPath)).toEqual(forkBytes)
  expect(await readFile(file)).toEqual(written)
})

test('PDF authorization fits the file-state budget without retaining a binary text snapshot', async () => {
  const { filePath, replacement } = await fixture()
  const ctx = context()
  // Much smaller than the PDF payload: authorization must not be evicted just
  // because a document's base64 expansion exceeds the text-cache budget.
  ctx.readFileState = createFileStateCacheWithSizeLimit(100, 64)
  await FileReadTool.call({ file_path: filePath }, ctx)
  expect(await FileWriteTool.validateInput({ file_path: filePath, content: replacement }, ctx))
    .toEqual({ result: true })
})

test('failed PDF Read never authorizes an existing target', async () => {
  const { filePath, replacement } = await fixture()
  await writeFile(filePath, 'invalid PDF')
  const ctx = context()
  await expect(FileReadTool.call({ file_path: filePath }, ctx)).rejects.toThrow('missing %PDF- header')
  expect(ctx.readFileState.has(filePath)).toBe(false)
  expect(await FileWriteTool.validateInput({ file_path: filePath, content: replacement }, ctx))
    .toMatchObject({ result: false, errorCode: 2 })
  expect(await readFile(filePath, 'utf8')).toBe('invalid PDF')
})

test('an explicit page extraction failure reports the PDF error without authorizing Write', async () => {
  const { filePath, replacement } = await fixture()
  await writeFile(filePath, '')
  const ctx = context()
  await expect(FileReadTool.call({ file_path: filePath, pages: '1' }, ctx))
    .rejects.toThrow(`PDF file is empty: ${filePath}`)
  expect(ctx.readFileState.has(filePath)).toBe(false)
  expect(await FileWriteTool.validateInput({ file_path: filePath, content: replacement }, ctx))
    .toMatchObject({ result: false, errorCode: 2 })
})

test('unavailable automatic extraction still allows the supported full PDF read', async () => {
  const { filePath, replacement } = await fixture()
  const original = asciiPDF('A'.repeat(PDF_EXTRACT_SIZE_THRESHOLD))
  await writeFile(filePath, original)
  using extraction = spyOn(pdf, 'extractPDFPages').mockResolvedValue({
    success: false, error: { reason: 'unavailable', message: 'pdftoppm is not installed' },
  })
  using events = spyOn(analytics, 'logEvent').mockImplementation(() => {})
  const ctx = context()
  const result = await FileReadTool.call({ file_path: filePath }, ctx)
  expect(extraction).toHaveBeenCalledWith(filePath)
  expect(events).toHaveBeenCalledWith('tengu_pdf_page_extraction', {
    success: false, available: false, fileSize: Buffer.byteLength(original),
  })
  if (result.data.type !== 'pdf') throw new Error('Expected a full PDF')
  expect(Buffer.from(result.data.file.base64, 'base64')).toEqual(Buffer.from(original))
  expect(await FileWriteTool.validateInput({ file_path: filePath, content: replacement }, ctx))
    .toEqual({ result: true })
})

test('PDF page extraction neither grants full-file Write access nor dedups against a full Read', async () => {
  const { root, filePath, original, replacement } = await fixture()
  const creator = await getImageCreator()
  const jpeg = await creator({ create: {
    width: 4, height: 3, channels: 3, background: { r: 20, g: 40, b: 60 },
  } }).jpeg().toBuffer()
  await writeFile(join(root, 'page-1.jpg'), jpeg)
  const extraction = spyOn(pdf, 'extractPDFPages').mockResolvedValue({
    success: true,
    data: { type: 'parts', file: { filePath, originalSize: Buffer.byteLength(original), outputDir: root, count: 1 } },
  })
  try {
    const ctx = context()
    const input = { file_path: filePath, content: replacement }
    expect((await FileReadTool.call({ file_path: filePath, pages: '1' }, ctx)).data.type).toBe('parts')
    expect(ctx.readFileState.has(filePath)).toBe(false)
    expect(await FileWriteTool.validateInput(input, ctx)).toMatchObject({ result: false, errorCode: 2 })

    await FileReadTool.call({ file_path: filePath }, ctx)
    expect((await FileReadTool.call({ file_path: filePath, pages: '1' }, ctx)).data.type).toBe('parts')
    expect(extraction).toHaveBeenCalledTimes(2)
    expect(await FileWriteTool.validateInput(input, ctx)).toEqual({ result: true })
  } finally {
    extraction.mockRestore()
  }
})

test('external PDF changes after Read are rejected in validation and immediately before Write', async () => {
  const { filePath, replacement } = await fixture()
  const ctx = context()
  await FileReadTool.call({ file_path: filePath }, ctx)
  const input = { file_path: filePath, content: replacement }
  expect(await FileWriteTool.validateInput(input, ctx)).toEqual({ result: true })

  const changed = asciiPDF('EXTERNAL_CHANGE')
  const later = new Date((await stat(filePath)).mtimeMs + 2000)
  await writeFile(filePath, changed)
  await utimes(filePath, later, later)
  // Text-file change attachments must not refresh PDF authorization behind
  // the model's back when there is no PDF diff to send.
  expect(await getChangedFiles(ctx)).toEqual([])
  expect(await FileWriteTool.validateInput(input, ctx)).toMatchObject({ result: false, errorCode: 3 })
  await expect(FileWriteTool.call(input, ctx, undefined as never, { uuid: 'stale-pdf-write' } as never))
    .rejects.toThrow('unexpectedly modified')
  expect(await readFile(filePath, 'utf8')).toBe(changed)

  await FileReadTool.call({ file_path: filePath }, ctx)
  expect(await FileWriteTool.validateInput(input, ctx)).toEqual({ result: true })
  await FileWriteTool.call(input, ctx, undefined as never, { uuid: 'reread-pdf-write' } as never)
  expect(await readFile(filePath)).toEqual(Buffer.from(replacement))
})

test('a PDF changed during Read is not stamped with the later unread version', async () => {
  const { filePath, replacement } = await fixture()
  const ctx = context()
  const actualRead = pdf.readPDF
  const later = new Date((await stat(filePath)).mtimeMs + 2000)
  const reading = spyOn(pdf, 'readPDF').mockImplementation(async path => {
    const result = await actualRead(path)
    await writeFile(path, asciiPDF('CHANGED_DURING_READ'))
    await utimes(path, later, later)
    return result
  })
  try {
    expect((await FileReadTool.call({ file_path: filePath }, ctx)).data.type).toBe('pdf')
    expect(await FileWriteTool.validateInput({ file_path: filePath, content: replacement }, ctx))
      .toMatchObject({ result: false, errorCode: 3 })
  } finally {
    reading.mockRestore()
  }
})
