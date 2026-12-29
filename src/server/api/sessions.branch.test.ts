import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'

const originalEnvironment = { ...process.env }
let sandbox: string
let project: string
let handleSessionsApi: typeof import('./sessions.js').handleSessionsApi
let loadTranscriptFromFile: typeof import('../../utils/sessionStorage.js').loadTranscriptFromFile

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'session-branch-api-'))
  const environment = createSandboxedTestEnvironment(sandbox, {
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, environment)
  project = join(environment.CLAUDE_CONFIG_DIR!, 'projects', 'fixture')
  await mkdir(project, { recursive: true })
  handleSessionsApi = (await import('./sessions.js')).handleSessionsApi
  loadTranscriptFromFile = (await import('../../utils/sessionStorage.js')).loadTranscriptFromFile
})

afterAll(async () => {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnvironment)
  await rm(sandbox, { recursive: true, force: true })
})

function turn(type: 'user' | 'assistant', text: string, parentUuid?: string | null) {
  return { type, uuid: crypto.randomUUID(), parentUuid, message: { role: type, content: text } }
}

function transcript(id: string) {
  return join(project, id + '.jsonl')
}

async function seed(rows: object[]) {
  const id = crypto.randomUUID()
  const content = rows.map((row, index) => JSON.stringify({
    sessionId: id, cwd: sandbox, isSidechain: false,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    ...row,
  }) + '\n').join('')
  await writeFile(transcript(id), content)
  return { id, content }
}

function request(id: string, targetMessageId?: string, options: {
  signal?: AbortSignal
  deviceSignal?: AbortSignal
  isDeviceCurrent?: () => boolean
} = {}) {
  const url = new URL('http://localhost/api/sessions/' + id + (targetMessageId ? '/branch' : '/messages?mode=full'))
  const req = new Request(url, targetMessageId ? {
    method: 'POST',
    signal: options.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetMessageId }),
  } : undefined)
  return handleSessionsApi(req, url, url.pathname.split('/').filter(Boolean), {
    deviceSignal: options.deviceSignal, isDeviceCurrent: options.isDeviceCurrent,
  })
}

for (const reason of ['cancel', 'revoke', 'expire'] as const) {
  test('branch stops before publishing on ' + reason + ' while writing', async () => {
    const target = turn('user', 'keep the original', null)
    const source = await seed([target])
    const before = await readdir(project)
    const controller = new AbortController()
    let authorized = true
    const file = await open(transcript(source.id), 'r')
    const prototype: FileHandle = Object.getPrototypeOf(file)
    const original = prototype.writeFile
    await file.close()
    const write = spyOn(prototype, 'writeFile').mockImplementationOnce(async function (this: FileHandle, data, options) {
      await original.call(this, data, options)
      if (reason === 'expire') authorized = false
      else controller.abort()
    })
    try {
      const result = await request(source.id, target.uuid, {
        signal: reason === 'cancel' ? controller.signal : undefined,
        deviceSignal: reason === 'revoke' ? controller.signal : undefined,
        isDeviceCurrent: () => authorized,
      })
      expect(write).toHaveBeenCalledTimes(1)
      expect(result.status).toBe(reason === 'cancel' ? 499 : 401)
      expect(await readdir(project)).toEqual(before)
      expect(await readFile(transcript(source.id), 'utf8')).toBe(source.content)
    } finally {
      write.mockRestore()
    }
    expect((await request(source.id, target.uuid)).status).toBe(201)
  })
}

test('a cancelled or invalid branch request leaves no new sessions', async () => {
  const target = turn('user', 'target', null)
  const source = await seed([target])
  const before = await readdir(project)
  expect((await request(source.id, target.uuid, { signal: AbortSignal.abort() })).status).toBe(499)
  expect((await request(source.id, target.uuid, { deviceSignal: AbortSignal.abort() })).status).toBe(401)
  for (const extra of ['', '/extra']) {
    const url = new URL('http://localhost/api/sessions/' + source.id + '/branch' + extra)
    const req = new Request(url, { method: 'POST', body: extra ? JSON.stringify({ targetMessageId: target.uuid }) : 'null' })
    const response = await handleSessionsApi(req, url, url.pathname.split('/').filter(Boolean))
    expect(response.status).toBe(extra ? 404 : 400)
  }
  expect(await readdir(project)).toEqual(before)
})

async function visibleIds(id: string) {
  const response = await request(id)
  expect(response.status).toBe(200)
  const { messages } = await response.json() as { messages: { id: string }[] }
  return messages.map(message => message.id)
}

async function fork(rows: object[], targetMessageId: string) {
  const source = await seed(rows)
  expect(await visibleIds(source.id)).toContain(targetMessageId)
  const response = await request(source.id, targetMessageId)
  expect(response.status).toBe(201)
  const body = await response.json() as { sessionId: string }
  expect(body).toMatchObject({ sourceSessionId: source.id, targetMessageId })
  expect(body.sessionId).not.toBe(source.id)
  expect(await readFile(transcript(source.id), 'utf8')).toBe(source.content)
  return body.sessionId
}

for (const tail of ['another branch', 'a hidden root']) {
  test('branch reopens the selected history even after ' + tail, async () => {
    const root = turn('user', 'first', null)
    const hidden = { ...turn('user', 'skill context', root.uuid), isMeta: true }
    const target = turn('assistant', 'selected', hidden.uuid)
    const later = tail === 'another branch'
      ? turn('assistant', 'different answer', root.uuid)
      : { ...turn('user', 'internal', null), isMeta: true }
    const id = await fork([root, hidden, target, later], target.uuid)
    expect(await visibleIds(id)).toEqual([root.uuid, target.uuid])
    const reopened = await loadTranscriptFromFile(transcript(id))
    expect(reopened.messages.map(message => message.uuid)).toEqual([root.uuid, hidden.uuid, target.uuid])
  })
}

test('branch before a later preserved segment reopens without its future summary', async () => {
  const root = turn('user', 'first', null)
  const target = turn('assistant', 'selected', root.uuid)
  const later = turn('user', 'future request', target.uuid)
  const boundaryId = crypto.randomUUID()
  const summary = { ...turn('user', 'future summary', boundaryId), isCompactSummary: true }
  const boundary = {
    type: 'system', subtype: 'compact_boundary', uuid: boundaryId,
    parentUuid: null, logicalParentUuid: later.uuid,
    compactMetadata: { preservedSegment: { headUuid: target.uuid, tailUuid: later.uuid, anchorUuid: summary.uuid } },
  }
  const id = await fork([root, target, later, boundary, summary], target.uuid)
  const reopened = await loadTranscriptFromFile(transcript(id))
  expect(reopened.messages.map(message => message.uuid)).toEqual([root.uuid, target.uuid])
  expect(await visibleIds(id)).toEqual([root.uuid, target.uuid])
})

test('branch links legacy rows with missing parent fields and respects an explicit new root', async () => {
  const prior = turn('user', 'unrelated', null)
  const first = turn('user', 'first question', null)
  const answer = turn('assistant', 'first answer')
  const target = turn('user', 'second question')
  const id = await fork([prior, first, answer, target], target.uuid)
  expect(await visibleIds(id)).toEqual([first.uuid, answer.uuid, target.uuid])
})

for (const corruption of ['missing parent', 'cycle', 'sidechain parent', 'foreign parent'] as const) {
  test('branch rejects a ' + corruption + ' without leaving a child file', async () => {
    const ancestor = turn('user', 'parent', null)
    const target = turn('assistant', 'selected', ancestor.uuid)
    const invalid = {
      'missing parent': { ...ancestor, parentUuid: crypto.randomUUID() },
      cycle: { ...ancestor, parentUuid: target.uuid },
      'sidechain parent': { ...ancestor, isSidechain: true },
      'foreign parent': { ...ancestor, sessionId: crypto.randomUUID() },
    }[corruption]
    const source = await seed([invalid, target])
    const before = await readdir(project)
    const response = await request(source.id, target.uuid)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'BAD_REQUEST' })
    expect(await readdir(project)).toEqual(before)
    expect(await readFile(transcript(source.id), 'utf8')).toBe(source.content)
  })
}
