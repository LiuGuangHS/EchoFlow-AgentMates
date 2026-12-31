import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { promises as fs } from 'node:fs'
import * as managedFs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProviderService } from '../../server/services/providerService.js'
import {
  clearTraceCaptureStateForTests,
  createTraceBodySnapshot,
  drainTraceCaptureForTests,
  getTraceStorageDir,
  readTraceCaptureSettings,
  readTraceCaptureSettingsSync,
  setTraceAppendBeforeWriteHookForTests,
  TRACE_CAPTURE_CHAR_LIMIT,
  TRACE_RECORD_BYTES_LIMIT,
  type TraceCallStatus,
  traceCaptureService,
  updateTraceCaptureSettings,
} from './traceCapture.js'
import { deleteEnvWithLegacy, legacyEnvName, readLegacyProductEnv } from '../../shared/brandCompatibility.js'

const envKeys = ['CLAUDE_CONFIG_DIR', legacyEnvName('TRACE_DIR'), legacyEnvName('TRACE_API_CALLS'), legacyEnvName('LOCAL_INDEX')] as const
let savedEnv: Array<string | undefined>
let root: string
let config: string

beforeEach(async () => {
  savedEnv = envKeys.map(key => process.env[key])
  root = await fs.mkdtemp(join(tmpdir(), 'trace-storage-'))
  config = join(root, 'config')
  process.env.CLAUDE_CONFIG_DIR = config
  process.env.ECHOFLOW_LOCAL_INDEX = 'on'
  deleteEnvWithLegacy(process.env, 'TRACE_DIR')
  deleteEnvWithLegacy(process.env, 'TRACE_API_CALLS')
  clearTraceCaptureStateForTests()
})

afterEach(async () => {
  await drainTraceCaptureForTests()
  clearTraceCaptureStateForTests()
  for (const [i, key] of envKeys.entries()) {
    if (savedEnv[i] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[i]
  }
  await fs.rm(root, { recursive: true, force: true })
})

function record(id: string, sessionId = 'shared-session') {
  return traceCaptureService.recordCall({
    id, sessionId, source: 'proxy', model: id,
    startedAt: '2026-07-15T00:00:00.000Z',
    completedAt: '2026-07-15T00:00:00.001Z',
    request: { body: { marker: id } },
    response: { status: 200, body: { ok: true } },
  })
}

test.each(['anthropic', 'proxy'] as const)('retains request evidence after a large screenshot (%s)', async source => {
  const data = 'AQID'.repeat(TRACE_CAPTURE_CHAR_LIMIT / 4 + 1)
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }
  const request = {
    model: 'fixture-model',
    messages: [{ role: 'user', content: [{
      type: 'tool_result', tool_use_id: 'read-1', content: [image, { type: 'text', text: 'Image captured' }],
    }] }],
    system: [{ type: 'text', text: 'Use the recorded tool inventory.' }],
    tools: [{ name: 'Read', description: 'Read a file' }],
    api_key: 'fixture-secret-value',
  }

  const callIdentity = { id: 'image-request', sessionId: 'fixture', source }
  const pending = await traceCaptureService.recordCall({
    ...callIdentity,
    status: 'pending',
    request: { bodySnapshot: createTraceBodySnapshot({ pending: true }) },
  })
  expect(JSON.parse(pending!.request.body.preview)).toEqual({ pending: true })
  await traceCaptureService.recordCall({
    ...callIdentity,
    request: { body: source === 'anthropic' ? JSON.stringify(request) : { anthropic: request } },
    response: { status: 200, body: { ok: true } },
  })
  const call = await traceCaptureService.getSessionTraceCall('fixture', 'image-request')
  const expected = {
    ...request,
    messages: [{ role: 'user', content: [{
      type: 'tool_result', tool_use_id: 'read-1', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', encodedChars: data.length } },
        { type: 'text', text: 'Image captured' },
      ],
    }] }],
    api_key: '[redacted]',
  }
  expect(call?.status).toBe('ok')
  expect(call?.request.body.truncated).toBe(true)
  expect(call?.request.body.captureOmitted).toBeUndefined()
  expect(JSON.parse(call!.request.body.preview)).toEqual(source === 'anthropic' ? expected : { anthropic: expected })
  expect(call?.request.semantic?.request).toEqual(expected)
})

test('preserves legacy settings fields at canonical JSONL and SQLite locations', async () => {
  const settingsFile = join(config, 'echoflow-code', 'settings.json')
  await fs.mkdir(join(config, 'echoflow-code'), { recursive: true })
  const legacy = { futureField: 'keep', traceCapture: { enabled: false, unknownField: 7 } }
  await fs.writeFile(settingsFile, JSON.stringify(legacy))
  const storageDir = join(config, 'echoflow-code', 'traces')
  expect(getTraceStorageDir()).toBe(storageDir)
  expect(await readTraceCaptureSettings()).toEqual({ enabled: false, storageDir })
  expect(await record('disabled')).toBeNull()
  await updateTraceCaptureSettings({ enabled: true })
  expect(JSON.parse(await fs.readFile(settingsFile, 'utf8'))).toEqual({
    ...legacy, traceCapture: { ...legacy.traceCapture, enabled: true },
  })
  await record('default')
  expect(await fs.readFile(join(storageDir, 'shared-session.jsonl'), 'utf8')).toContain('default')
  expect((await fs.stat(join(config, 'echoflow-code', 'db', 'trace-index-v1.sqlite'))).isFile()).toBe(true)
})

test.each(['utf8', 'utf16le'] as const)('honors disabled capture in legacy settings fields with a %s BOM', async encoding => {
  const dir = join(config, 'echoflow-code')
  const file = join(dir, 'settings.json')
  const bytes = Buffer.from('\uFEFF{"future":"保留","traceCapture":{"enabled":false,"extra":7}}', encoding)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(file, bytes)

  const disabled = { enabled: false, storageDir: join(dir, 'traces') }
  expect([readTraceCaptureSettingsSync(), await readTraceCaptureSettings()]).toEqual([disabled, disabled])
  expect(await record('disabled')).toBeNull()
  expect(await fs.readdir(dir)).toEqual(['settings.json'])
  expect(await fs.readFile(file)).toEqual(bytes)
})

test.each([
  ['invalid UTF-8', Buffer.from('{"future":"\xff","traceCapture":{"enabled":false}}', 'latin1')],
  ['invalid UTF-16LE', Buffer.from('\uFEFF{"future":"\uD800","traceCapture":{"enabled":false}}', 'utf16le')],
  ['duplicate key', Buffer.from('{"traceCapture":{"enabled":true,"\\u0065nabled":false}}')],
] as const)('uses trace defaults without rewriting invalid legacy settings fields (%s)', async (_reason, bytes) => {
  const dir = join(config, 'echoflow-code')
  const file = join(dir, 'settings.json')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(file, bytes)

  const defaults = { enabled: true, storageDir: join(dir, 'traces') }
  expect([readTraceCaptureSettingsSync(), await readTraceCaptureSettings()]).toEqual([defaults, defaults])
  expect(await fs.readFile(file)).toEqual(bytes)
})

test('legacy trace completion agrees across the overview, near window and cached index', async () => {
  const sessionId = 'legacy-status'
  const startedAt = '2026-07-15T00:00:00.000Z'
  const completedAt = '2026-07-15T00:00:01.000Z'
  const body = createTraceBodySnapshot(null)
  const response = { status: 200, headers: {}, body }
  const error = { name: 'Error', message: 'fixture' }
  const records = [
    { id: 'incomplete' },
    { id: 'invalid', completedAt: 'not-a-date' },
    { id: 'reversed', completedAt: '2026-07-14T23:59:59Z' },
    { id: 'legacy', completedAt },
    { id: 'legacy-error', error },
    { id: 'http', response: { ...response, status: 502 } },
    { id: 'empty', response },
    { id: 'explicit', status: 'ok' },
    { id: 'pending', status: 'pending', completedAt, response, error },
  ]
  const expected: TraceCallStatus[] = ['pending', 'pending', 'pending', 'ok', 'error', 'error', 'ok', 'ok', 'pending']
  const dir = getTraceStorageDir()
  await fs.mkdir(dir, { recursive: true })
  const file = join(dir, sessionId + '.jsonl')
  const text = records.map((item, index) => {
    const record = { ...item, sessionId, startedAt, source: 'proxy', request: { method: 'POST', url: '', headers: {}, body } }
    return JSON.stringify(index % 2 ? { type: 'call', record } : record) + '\n'
  }).join('')
  await fs.writeFile(file, text)
  for (const mode of ['on', 'on', 'off']) {
    process.env.ECHOFLOW_LOCAL_INDEX = mode
    clearTraceCaptureStateForTests()
    const overview = await traceCaptureService.getSessionTraceOverview(sessionId)
    const near = await traceCaptureService.getSessionTraceCallsNear(sessionId, { from: startedAt, to: completedAt })
    expect(overview.calls.map(call => call.status)).toEqual(expected)
    expect(near.calls.map(call => call.status)).toEqual(expected)
    expect(near.revisionToken?.startsWith('file:')).toBe(mode === 'off')
    expect(overview.summary.failedCalls).toBe(2)
    expect((await traceCaptureService.getSessionTrace(sessionId)).summary.failedCalls).toBe(2)
    expect((await traceCaptureService.getSessionTraceCall(sessionId, 'legacy-error'))?.error).toEqual(error)
    expect((await traceCaptureService.listSessionTraceFiles()).files.map(file => file.sessionId)).toEqual([sessionId])
    expect((await traceCaptureService.listSessionTraces()).traces.map(trace => trace.sessionId)).toEqual([sessionId])
  }
  expect(await fs.readFile(file, 'utf8')).toBe(text)
})

test.each([true, false])('a legacy HTTP response without a body snapshot remains readable (request body: %s)', async hasRequestBody => {
  const sessionId = 'legacy-no-body'
  const dir = getTraceStorageDir()
  await fs.mkdir(dir, { recursive: true })
  const entry = {
    sessionId, id: 'call', source: 'proxy', startedAt: '2026-07-15T00:00:00.000Z',
    request: { method: 'POST', url: '', headers: {}, body: hasRequestBody ? createTraceBodySnapshot(null) : undefined },
    response: { status: 204, headers: {} },
  }
  const file = join(dir, sessionId + '.jsonl')
  const text = JSON.stringify(entry) + '\n'
  await fs.writeFile(file, text)
  const overview = await traceCaptureService.getSessionTraceOverview(sessionId)
  expect(overview.calls[0]).toMatchObject({ status: 'ok', response: { status: 204 } })
  const detail = await traceCaptureService.getSessionTraceCall(sessionId, 'call')
  expect(detail?.request.body).toMatchObject({ bytes: 0, preview: '', truncated: false })
  expect(detail?.response?.body).toMatchObject({ bytes: 0, preview: '', truncated: false })
  expect(await fs.readFile(file, 'utf8')).toBe(text)
})

test('a bounded near lookup uses only safe identity fields, including on a warm index', async () => {
  const from = '2026-07-15T00:00:00.000Z'
  const window = { from, to: '2026-07-15T00:01:00.000Z' }
  const sessionId = 'near-scope'
  const base = { sessionId, source: 'proxy' as const, startedAt: from, request: { body: 'private-body' } }
  await traceCaptureService.recordCall({ ...base, id: 'proxy', metadata: { requestId: 'req-metadata', extra: 'private-value' } })
  await traceCaptureService.recordCall({
    ...base, id: 'gateway', response: { status: 200, headers: { 'X-Request-ID': 'req-gateway' } },
  })
  await traceCaptureService.recordCall({
    ...base, id: 'untrusted', querySource: 'agent:custom:private-label',
    metadata: { requestId: '[redacted]', agentId: 'private-owner'.repeat(100) },
    response: { status: 200, headers: { 'request-id': 'Bearer private-header' } },
  })
  await traceCaptureService.recordCall({
    ...base, id: 'conflict', metadata: { requestId: 'req-one' },
    response: { status: 200, headers: { 'request-id': 'req-other' } },
  })
  await drainTraceCaptureForTests()
  for (const mode of ['on', 'off']) {
    process.env.ECHOFLOW_LOCAL_INDEX = mode
    clearTraceCaptureStateForTests()
    const near = await traceCaptureService.getSessionTraceCallsNear(sessionId, window)
    expect(near.calls.find(call => call.id === 'proxy')?.metadata).toEqual({ requestId: 'req-metadata' })
    expect(near.calls.find(call => call.id === 'gateway')?.metadata).toEqual({ requestId: 'req-gateway' })
    expect(JSON.stringify(near)).not.toContain('private-')
    expect(JSON.stringify(near)).not.toContain('redacted')
    expect(near.calls.some(call => call.id === 'conflict')).toBe(false)
    expect(near.limited).toBe(true)
    const controller = new AbortController()
    controller.abort()
    await expect(traceCaptureService.getSessionTraceCallsNear(sessionId, { ...window, signal: controller.signal }))
      .rejects.toHaveProperty('name', 'AbortError')
  }
})

test('a compact side query does not make an otherwise complete legacy window look truncated', async () => {
  const from = '2026-07-15T00:00:00.000Z'
  const sessionId = 'near-compact'
  const base = { sessionId, source: 'anthropic' as const, startedAt: from, request: { body: 'fixture' } }
  await traceCaptureService.recordCall({ ...base, id: 'summary', querySource: 'compact' })
  await traceCaptureService.recordCall({ ...base, id: 'legacy' })
  await drainTraceCaptureForTests()
  for (const mode of ['on', 'off']) {
    process.env.ECHOFLOW_LOCAL_INDEX = mode
    clearTraceCaptureStateForTests()
    const near = await traceCaptureService.getSessionTraceCallsNear(sessionId, { from, to: from })
    expect(near.limited).toBeFalsy()
    expect(near.calls).toMatchObject([{ id: 'summary', querySource: 'compact' }, { id: 'legacy' }])
  }
})

test.each([2, '1', -1, null])('trace updates refuse a managed schema replaced after startup (%j)', async schemaVersion => {
  const service = new ProviderService()
  await service.updateManagedSettings({ schemaVersion: 1 })
  const file = join(config, 'echoflow-code', 'settings.json')
  const original = JSON.stringify({ schemaVersion, extra: true, traceCapture: { enabled: true } })
  await fs.writeFile(file, original)
  await expect(updateTraceCaptureSettings({ enabled: false })).rejects.toThrow(/unsupported/i)
  expect(await fs.readFile(file, 'utf8')).toBe(original)
})

test('trace updates preserve the original on a managed settings read failure', async () => {
  const service = new ProviderService()
  await service.updateManagedSettings({ future: true, traceCapture: { enabled: true, extra: 7 } })
  const file = join(config, 'echoflow-code', 'settings.json')
  const original = await fs.readFile(file, 'utf8')
  const failure = Object.assign(new Error('fixture read failure'), { code: 'EIO' })
  const reads = [fs, managedFs].map(io => spyOn(io, 'readFile').mockRejectedValueOnce(failure))
  try {
    await expect(updateTraceCaptureSettings({ enabled: false })).rejects.toThrow(/read/i)
  } finally {
    for (const read of reads) read.mockRestore()
  }
  expect(await fs.readFile(file, 'utf8')).toBe(original)
})

test('trace updates detect a replacement after staging and discard their temporary file', async () => {
  const service = new ProviderService()
  await service.updateManagedSettings({ traceCapture: { enabled: true } })
  const dir = join(config, 'echoflow-code')
  const file = join(dir, 'settings.json')
  const replacement = JSON.stringify({ schemaVersion: 2, future: 'preserved' })
  const write = fs.writeFile
  const writes = [fs, managedFs].map(io => spyOn(io, 'writeFile').mockImplementation(async (...args) => {
    await write(...args)
    if (String(args[0]).startsWith(file + '.tmp.')) await write(file, replacement)
  }))
  try {
    await expect(updateTraceCaptureSettings({ enabled: false })).rejects.toThrow(/changed/i)
  } finally {
    for (const spy of writes) spy.mockRestore()
  }
  expect(await fs.readFile(file, 'utf8')).toBe(replacement)
  expect((await fs.readdir(dir)).filter(name => name.startsWith('settings.json'))).toEqual(['settings.json'])
})

test('trace updates share the managed settings lease during official activation', async () => {
  const service = new ProviderService()
  const { id } = await service.addProvider({
    presetId: 'custom', name: 'Route', apiKey: 'fixture', baseUrl: 'https://fixture.invalid',
    models: { main: 'before', haiku: '', sonnet: '', opus: '' },
  })
  await service.activateProvider(id)
  await service.updateManagedSettings({ traceCapture: { enabled: true, extra: 7 }, future: true }, { OTHER: 'kept' })
  const file = join(config, 'echoflow-code', 'settings.json')
  const staged = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const rename = managedFs.rename
  const intercept = spyOn(managedFs, 'rename').mockImplementation(async (from, to) => {
    if (to === file) {
      staged.resolve()
      await release.promise
    }
    return rename(from, to)
  })
  const activation = service.activateOfficial()
  let trace: ReturnType<typeof updateTraceCaptureSettings> | undefined
  try {
    expect(await Promise.race([staged.promise.then(() => 'staged'), activation])).toBe('staged')
    trace = updateTraceCaptureSettings({ enabled: false })
    // Let an independent writer finish while the provider still owns the lease.
    await Promise.race([trace, Bun.sleep(75)])
  } finally {
    release.resolve()
    await Promise.allSettled([activation, trace])
    intercept.mockRestore()
  }
  await activation
  expect((await trace)?.enabled).toBe(false)
  expect((await service.listProviders()).activeId).toBeNull()
  const settings = await service.getManagedSettings()
  expect(settings.env).toEqual({ OTHER: 'kept' })
  expect(settings.traceCapture).toEqual({ enabled: false, extra: 7 })
  expect(settings.future).toBe(true)
  expect(await record('disabled')).toBeNull()
})

test('stores and reads custom traces and their index without moving managed settings', async () => {
  const storageDir = join(config, 'custom traces')
  process.env.ECHOFLOW_TRACE_DIR = storageDir
  expect(getTraceStorageDir()).toBe(storageDir)
  expect(readTraceCaptureSettingsSync()).toEqual({ enabled: true, storageDir })
  expect(await readTraceCaptureSettings()).toEqual({ enabled: true, storageDir })
  await record('custom')
  const file = join(storageDir, 'shared-session.jsonl')
  expect(await traceCaptureService.getSessionTraceFile('shared-session')).toEqual({ path: file })
  expect((await traceCaptureService.getSessionTraceOverview('shared-session')).calls.map(call => call.id)).toEqual(['custom'])
  expect((await traceCaptureService.getSessionTraceCall('shared-session', 'custom'))?.model).toBe('custom')
  expect((await fs.stat(join(storageDir, 'echoflow-code', 'db', 'trace-storage-index-v1.sqlite'))).isFile()).toBe(true)
  await expect(fs.stat(join(config, 'echoflow-code', 'traces'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(fs.stat(join(config, 'echoflow-code', 'db'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await updateTraceCaptureSettings({ enabled: false })).toEqual({ enabled: false, storageDir })
  expect(await record('disabled')).toBeNull()
  expect(JSON.parse(await fs.readFile(join(config, 'echoflow-code', 'settings.json'), 'utf8'))).toEqual({ traceCapture: { enabled: false } })
  await expect(fs.stat(join(storageDir, 'echoflow-code', 'settings.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('isolates indexes, reads, lists and deletion across storage roots with the same session id', async () => {
  await record('default')
  const defaultFile = join(getTraceStorageDir(), 'shared-session.jsonl')
  const defaultBytes = await fs.readFile(defaultFile, 'utf8')
  const first = join(config, 'first')
  const second = join(config, 'second')
  for (const storageDir of [first, second]) {
    process.env.ECHOFLOW_TRACE_DIR = storageDir
    await record(storageDir === first ? 'first' : 'second')
  }
  for (const storageDir of [first, second, first]) {
    process.env.ECHOFLOW_TRACE_DIR = storageDir
    const id = storageDir === first ? 'first' : 'second'
    expect((await traceCaptureService.getSessionTraceOverview('shared-session')).calls.map(call => call.id)).toEqual([id])
    const list = await traceCaptureService.listSessionTraces()
    expect(list.storageDir).toBe(storageDir)
    expect(list.settings.storageDir).toBe(storageDir)
    expect(list.traces[0]?.summary.models).toEqual([{ model: id, calls: 1 }])
    expect((await traceCaptureService.listSessionTraceFiles()).storageDir).toBe(storageDir)
    // Exercise the canonical cache as well as the SQLite read path.
    process.env.ECHOFLOW_LOCAL_INDEX = 'off'
    expect((await traceCaptureService.getSessionTrace('shared-session')).calls.map(call => call.id)).toEqual([id])
    process.env.ECHOFLOW_LOCAL_INDEX = 'on'
  }
  expect(await traceCaptureService.deleteSessionTrace('shared-session')).toEqual({ sessionId: 'shared-session', deleted: true })
  expect((await traceCaptureService.getSessionTraceOverview('shared-session')).calls).toEqual([])
  process.env.ECHOFLOW_TRACE_DIR = second
  expect((await traceCaptureService.getSessionTraceOverview('shared-session')).calls[0]?.id).toBe('second')
  deleteEnvWithLegacy(process.env, 'TRACE_DIR')
  expect(await fs.readFile(defaultFile, 'utf8')).toBe(defaultBytes)
  expect((await traceCaptureService.getSessionTraceOverview('shared-session')).calls[0]?.id).toBe('default')
})

test('keeps an in-flight append and index projection in the captured custom directory', async () => {
  const first = join(config, 'first')
  const second = join(config, 'second')
  process.env.ECHOFLOW_TRACE_DIR = first
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  let signalStarted!: () => void
  const started = new Promise<void>(resolve => { signalStarted = resolve })
  setTraceAppendBeforeWriteHookForTests(async () => {
    setTraceAppendBeforeWriteHookForTests(null)
    signalStarted()
    await blocked
  })
  const pending = record('first')
  try {
    await started
    process.env.ECHOFLOW_TRACE_DIR = second
  } finally {
    release()
    await pending
  }
  await expect(fs.stat(second)).rejects.toMatchObject({ code: 'ENOENT' })
  process.env.ECHOFLOW_TRACE_DIR = first
  expect((await traceCaptureService.listSessionTraces()).traces[0]?.summary.models).toEqual([{ model: 'first', calls: 1 }])
})

test('keeps the default index isolated when the custom trace directory is the config directory', async () => {
  await record('default')
  const defaultFile = join(getTraceStorageDir(), 'shared-session.jsonl')
  const defaultBytes = await fs.readFile(defaultFile, 'utf8')
  process.env.ECHOFLOW_TRACE_DIR = config
  await record('custom')
  await drainTraceCaptureForTests()
  clearTraceCaptureStateForTests()
  deleteEnvWithLegacy(process.env, 'TRACE_DIR')
  expect((await traceCaptureService.listSessionTraces()).traces[0]?.summary.models).toEqual([{ model: 'default', calls: 1 }])
  expect(await fs.readFile(defaultFile, 'utf8')).toBe(defaultBytes)
  process.env.ECHOFLOW_TRACE_DIR = config
  expect((await traceCaptureService.listSessionTraces()).traces[0]?.summary.models).toEqual([{ model: 'custom', calls: 1 }])
  expect((await traceCaptureService.getSessionTrace('shared-session')).calls.map(call => call.id)).toEqual(['custom'])
})

test('keeps list results and settings on the captured root across an asynchronous environment switch', async () => {
  const first = join(config, 'first')
  const second = join(config, 'second')
  process.env.ECHOFLOW_TRACE_DIR = first
  await record('first')
  const readFile = new Proxy(fs.readFile, {
    async apply(target, receiver: unknown, args: unknown[]) {
      const result = await Reflect.apply(target, receiver, args)
      if (args[0] === join(config, 'echoflow-code', 'settings.json')) process.env.ECHOFLOW_TRACE_DIR = second
      return result
    },
  })
  const spy = spyOn(fs, 'readFile').mockImplementation(readFile)
  try {
    await updateTraceCaptureSettings({ enabled: true })
    process.env.ECHOFLOW_TRACE_DIR = first
    const list = await traceCaptureService.listSessionTraces()
    expect(readLegacyProductEnv('TRACE_DIR')).toBe(second)
    expect(list.storageDir).toBe(first)
    expect(list.settings.storageDir).toBe(first)
    expect(list.traces[0]?.summary.models).toEqual([{ model: 'first', calls: 1 }])
  } finally {
    spy.mockRestore()
  }
})

test('deletion waits for an in-flight append and stays on its captured custom root', async () => {
  const first = join(config, 'first')
  const second = join(config, 'second')
  process.env.ECHOFLOW_TRACE_DIR = second
  await record('second')
  process.env.ECHOFLOW_TRACE_DIR = first
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  let signalStarted!: () => void
  const started = new Promise<void>(resolve => { signalStarted = resolve })
  setTraceAppendBeforeWriteHookForTests(async () => {
    setTraceAppendBeforeWriteHookForTests(null)
    signalStarted()
    await blocked
  })
  const pending = record('first')
  await started
  let deleted = false
  const deleting = traceCaptureService.deleteSessionTrace('shared-session').then(result => {
    deleted = true
    return result
  })
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(deleted).toBe(false)
    process.env.ECHOFLOW_TRACE_DIR = second
  } finally {
    release()
    await pending
  }
  expect(await deleting).toEqual({ sessionId: 'shared-session', deleted: true })
  await expect(fs.stat(join(first, 'shared-session.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await traceCaptureService.getSessionTraceOverview('shared-session')).calls.map(call => call.id)).toEqual(['second'])
  process.env.ECHOFLOW_TRACE_DIR = first
  expect((await traceCaptureService.getSessionTraceOverview('shared-session')).calls).toEqual([])
})

test('a directory shared with other JSONL files neither lists nor deletes them as traces', async () => {
  const shared = join(config, 'shared')
  process.env.ECHOFLOW_TRACE_DIR = shared
  await record('mine')
  const history = join(shared, 'history.jsonl')
  await fs.writeFile(history, '{"display":"a user prompt"}\n')

  const listed = (await traceCaptureService.listSessionTraces({ all: true })).traces.map(trace => trace.sessionId)
  expect(listed).toEqual(['shared-session'])
  expect(await traceCaptureService.deleteSessionTrace('history')).toMatchObject({ deleted: false })
  expect(await fs.readFile(history, 'utf8')).toContain('a user prompt')
  expect(await traceCaptureService.deleteSessionTrace('shared-session')).toMatchObject({ deleted: true })
})

test('shared trace storage preserves empty, anonymous and mismatched files on list, append and delete', async () => {
  const shared = join(config, 'shared')
  process.env.ECHOFLOW_TRACE_DIR = shared
  await fs.mkdir(shared, { recursive: true })
  const sources = {
    empty: '',
    history: '{"display":"another application"}\n',
    call: '{"type":"call","action":"keep"}\n',
    event: '{"type":"event","application":"other"}\n',
    partial: '{"type":"call","record":',
    mismatched: JSON.stringify({
      type: 'event',
      event: { id: 'e', sessionId: 'other', timestamp: '2026-07-15T00:00:00Z', phase: 'started', severity: 'info' },
    }) + '\n',
  }
  for (const [id, bytes] of Object.entries(sources)) {
    await fs.writeFile(join(shared, id + '.jsonl'), bytes)
  }
  const files = await traceCaptureService.listSessionTraceFiles()
  const traces = await traceCaptureService.listSessionTraces({ all: true })
  const appended: string[] = []
  const deleted: string[] = []
  for (const id of Object.keys(sources)) {
    if (await record('new-call', id)) appended.push(id)
    if (await traceCaptureService.recordEvent({ sessionId: id, phase: 'started' })) appended.push(id)
    if ((await traceCaptureService.deleteSessionTrace(id)).deleted) deleted.push(id)
  }
  expect({ files: files.files.map(file => file.sessionId), traces: traces.traces.map(trace => trace.sessionId), appended, deleted })
    .toEqual({ files: [], traces: [], appended: [], deleted: [] })
  for (const [id, bytes] of Object.entries(sources)) {
    expect(await fs.readFile(join(shared, id + '.jsonl'), 'utf8')).toBe(bytes)
  }
})

test('a failed shared trace probe cannot authorize writes or deletion and a later retry works', async () => {
  process.env.ECHOFLOW_TRACE_DIR = join(config, 'shared')
  const id = 'event-first'
  await traceCaptureService.recordEvent({ id: 'start', sessionId: id, phase: 'started' })
  const file = join(getTraceStorageDir(), id + '.jsonl')
  const bytes = await fs.readFile(file)
  const open = fs.open.bind(fs)
  const probe = spyOn(fs, 'open').mockImplementation(async (...args) => {
    if (args[0] === file) throw Object.assign(new Error('read failed'), { code: 'EIO' })
    return open(...args)
  })
  try {
    const listed = (await traceCaptureService.listSessionTraceFiles()).total
    const appended = await record('blocked', id)
    const { deleted } = await traceCaptureService.deleteSessionTrace(id)
    expect({ listed, appended, deleted }).toEqual({ listed: 0, appended: null, deleted: false })
  } finally {
    probe.mockRestore()
  }
  expect(await fs.readFile(file)).toEqual(bytes)
  expect((await record('retry', id))?.id).toBe('retry')
  expect((await traceCaptureService.getSessionTrace(id)).calls.map(call => call.id)).toEqual(['retry'])
  expect((await traceCaptureService.deleteSessionTrace(id)).deleted).toBe(true)
})

test('shared trace evidence accepts a long legacy first record and stops at the record budget', async () => {
  const shared = join(config, 'shared')
  process.env.ECHOFLOW_TRACE_DIR = shared
  await fs.mkdir(shared, { recursive: true })
  const legacy = (sessionId: string, length: number) => JSON.stringify({
    id: 'previous', source: 'proxy', startedAt: '2026-07-14T23:59:59.000Z',
    request: { method: 'POST', url: '', headers: {} }, metadata: { extra: '中'.repeat(length) }, sessionId,
  }) + '\n'
  const file = join(shared, 'legacy.jsonl')
  const original = legacy('legacy', 100_000)
  const oversized = join(shared, 'oversized.jsonl')
  const overBudget = legacy('oversized', Math.ceil(TRACE_RECORD_BYTES_LIMIT / 3))
  await fs.writeFile(file, original)
  await fs.writeFile(oversized, overBudget)
  expect((await traceCaptureService.listSessionTraceFiles()).files.map(file => file.sessionId)).toEqual(['legacy'])
  expect(await record('blocked', 'oversized')).toBeNull()
  expect((await traceCaptureService.deleteSessionTrace('oversized')).deleted).toBe(false)
  expect(await fs.readFile(oversized, 'utf8')).toBe(overBudget)
  expect((await record('current', 'legacy'))?.id).toBe('current')
  expect((await fs.readFile(file, 'utf8')).startsWith(original)).toBe(true)
  expect((await traceCaptureService.getSessionTraceOverview('legacy')).calls.map(call => call.id)).toEqual(['previous', 'current'])
  expect((await traceCaptureService.deleteSessionTrace('legacy')).deleted).toBe(true)
})

test('shared trace appends keep a final legacy record without a newline intact', async () => {
  process.env.ECHOFLOW_TRACE_DIR = join(config, 'shared')
  await fs.mkdir(getTraceStorageDir(), { recursive: true })
  const file = join(getTraceStorageDir(), 'one_two.jsonl')
  const original = JSON.stringify({
    id: 'first', sessionId: 'one:two', source: 'proxy', startedAt: '2026-07-14T00:00:00.000Z', request: {},
  })
  await fs.writeFile(file, original)
  expect(await record('collision', 'one/two')).toBeNull()
  expect((await traceCaptureService.deleteSessionTrace('one/two')).deleted).toBe(false)
  expect((await record('next', 'one:two'))?.id).toBe('next')
  expect((await fs.readFile(file, 'utf8')).startsWith(original + '\n')).toBe(true)
  expect((await traceCaptureService.getSessionTrace('one:two')).calls.map(call => call.id)).toEqual(['first', 'next'])
  expect((await traceCaptureService.deleteSessionTrace('one_two')).deleted).toBe(true)
})

test('rejects relative paths without writing to the default directory', async () => {
  process.env.ECHOFLOW_TRACE_DIR = 'relative-traces'
  expect(() => getTraceStorageDir()).toThrow('ECHOFLOW_TRACE_DIR must be an absolute directory path')
  await expect(record('invalid')).rejects.toMatchObject({ code: 'TRACE_INVALID_STORAGE_DIR' })
  await expect(fs.stat(config)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('leaves an occupied path and old trace data untouched after a failed write and rollback', async () => {
  await record('default')
  const file = join(config, 'occupied')
  await fs.writeFile(file, 'do not overwrite')
  process.env.ECHOFLOW_TRACE_DIR = file
  await expect(record('failed')).rejects.toThrow()
  expect(await fs.readFile(file, 'utf8')).toBe('do not overwrite')
  deleteEnvWithLegacy(process.env, 'TRACE_DIR')
  expect((await traceCaptureService.getSessionTraceOverview('shared-session')).calls.map(call => call.id)).toEqual(['default'])
})

test('rejects root-external storage without changing the external evidence', async () => {
  const outside = join(root, 'external')
  await fs.mkdir(outside)
  await fs.writeFile(join(outside, 'history.jsonl'), 'fixture-evidence')
  process.env.ECHOFLOW_TRACE_DIR = outside
  expect(() => getTraceStorageDir()).toThrow('outside the selected storage root')
  await expect(record('external')).rejects.toThrow('outside the selected storage root')
  expect(await fs.readFile(join(outside, 'history.jsonl'), 'utf8')).toBe('fixture-evidence')
  expect(await fs.readdir(outside)).toEqual(['history.jsonl'])
  await expect(fs.stat(config)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('treats an empty directory override as unset', () => {
  process.env.ECHOFLOW_TRACE_DIR = '  '
  expect(getTraceStorageDir()).toBe(join(config, 'echoflow-code', 'traces'))
})
