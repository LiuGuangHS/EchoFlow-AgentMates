import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import type { SessionStartOptions } from './conversationService.js'

async function within<T>(pending: Promise<T>, ms = 5_000) {
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(() => deadline.reject(new Error('Timed out waiting for CLI lifecycle event')), ms)
  try {
    return await Promise.race([pending, deadline.promise])
  } finally {
    clearTimeout(timer)
  }
}

// Keep the process, the SDK connection and the final pipe read independent.
function cli() {
  const exit = Promise.withResolvers<number>()
  const eof = Promise.withResolvers<void>()
  const term = Promise.withResolvers<void>()
  const forced = Promise.withResolvers<void>()
  const signals: string[] = []
  return {
    pid: 0, exit, eof, term, forced, signals, exited: exit.promise, stderr: null,
    stdout: new ReadableStream<Uint8Array>({
      async start(controller) {
        await eof.promise
        controller.close()
      },
    }),
    kill(signal = 'default') {
      signals.push(signal)
      if (signal === 'SIGTERM') term.resolve()
      if (signal === 'SIGKILL') forced.resolve()
    },
    finish() {
      exit.resolve(143)
      eof.resolve()
    },
  }
}

const original = { ...process.env }
const children: ReturnType<typeof cli>[] = []
let home: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'cli-rewind-'))
  const env = createSandboxedTestEnvironment(home, {
    CLAUDE_CODE_SIMPLE: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
})

afterEach(async () => {
  try {
    const { conversationService } = await import('./conversationService.js')
    const { diagnosticsService } = await import('./diagnosticsService.js')
    for (const child of children.splice(0)) child.finish()
    await conversationService.stopAllSessionsAndWait(100)
    await diagnosticsService.drainForMigration()
  } finally {
    mock.restore()
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, original)
    await rm(home, { recursive: true, force: true })
  }
})

async function fixture() {
  const { conversationService: service } = await import('./conversationService.js')
  const { sessionService } = await import('./sessionService.js')
  const { handleSessionsApi } = await import('../api/sessions.js')
  const { sessionId, workDir } = await sessionService.createSession(home)
  const { filePath } = (await sessionService.getSessionLaunchInfo(sessionId))!
  const uuid = crypto.randomUUID()
  await appendFile(filePath, JSON.stringify({
    uuid, sessionId, type: 'user', parentUuid: null, cwd: workDir, isSidechain: false,
    timestamp: new Date().toISOString(), message: { role: 'user', content: 'first prompt' },
  }) + '\n')
  const sdk = 'ws://127.0.0.1:1/sdk/' + sessionId + '?token=fixture'
  const spawn = spyOn(Bun, 'spawn').mockImplementation((() => {
    const child = cli()
    children.push(child)
    queueMicrotask(() => service.attachSdkConnection(sessionId, { send: () => 1 }))
    return child
  }) as unknown as typeof Bun.spawn)
  return {
    sessionId, service, sessionService, filePath, spawn,
    async start(options?: SessionStartOptions) {
      await service.startSession(sessionId, workDir, sdk, options)
      return children.at(-1)!
    },
    strict: () => service.stopSessionAndWait(sessionId, 20, { requireExit: true }),
    rewind(signal?: AbortSignal) {
      const url = new URL('http://127.0.0.1/api/sessions/' + sessionId + '/rewind')
      const req = new Request(url, {
        method: 'POST', signal, body: JSON.stringify({ mode: 'conversation', targetUserMessageId: uuid }),
      })
      return handleSessionsApi(req, url, url.pathname.split('/').filter(Boolean))
    },
  }
}

test.each([true, false])('CLI startup preserves the provider marker only in session metadata (placeholder %s)', async placeholder => {
  const { ProviderService } = await import('./providerService.js')
  const { SessionService } = await import('./sessionService.js')
  const { start, sessionId, service, sessionService, spawn } = await fixture()
  const providerId = 'fixture-account'
  const model = 'account-model'
  const runtimeAccountRevision = 'c'.repeat(64)
  const provider = {
    id: providerId, name: 'Test', presetId: 'custom', apiKey: 'fixture-key', baseUrl: 'http://127.0.0.1:1',
    apiFormat: 'anthropic' as const, runtimeKind: 'anthropic_compatible' as const,
    models: { main: model, opus: model, sonnet: model, haiku: model },
  }
  spyOn(ProviderService.prototype, 'refreshMagpieProvider').mockResolvedValue(undefined)
  spyOn(ProviderService.prototype, 'resolveProcessProvider').mockResolvedValue({ provider, env: {} })
  if (placeholder) {
    await sessionService.clearSessionTranscript(sessionId, home)
    await sessionService.appendSessionMetadata(sessionId, {
      workDir: home, runtimeProviderId: providerId, runtimeModelId: model, runtimePreserveProvider: true, runtimeAccountRevision,
    })
  }
  await start({ providerId, model, ...(!placeholder && { runtimePreserveProvider: true, runtimeAccountRevision }) })
  expect(await new SessionService().getSessionLaunchInfo(sessionId)).toMatchObject({
    runtimeProviderId: providerId, runtimeModelId: model, runtimePreserveProvider: true, runtimeAccountRevision,
  })
  expect(service.getSessionRuntimeSelection(sessionId)).toEqual({ providerId, modelId: model })
  expect(JSON.stringify(spawn.mock.calls)).not.toContain('runtimePreserveProvider')
  expect(JSON.stringify(spawn.mock.calls)).not.toContain(runtimeAccountRevision)
})

test('strict stop waits for all detached writers even after a newer CLI finishes', async () => {
  const { start, strict, service, sessionId } = await fixture()
  const first = await start()
  service.stopSession(sessionId)
  const second = await start()
  service.stopSession(sessionId)
  const current = await start()
  const pending = strict()
  current.finish()
  second.finish()
  const unconfirmed = { name: 'ProcessExitUnconfirmedError', sessionId }
  await expect(pending).rejects.toMatchObject(unconfirmed)
  await service.stopSessionAndWait(crypto.randomUUID(), 20, { requireExit: true })
  first.exit.resolve(143)
  await expect(strict()).rejects.toMatchObject(unconfirmed)
  first.eof.resolve()
  await strict()
  expect(first.signals).toEqual(['default'])
  expect(second.signals).toEqual(['default'])
})

test('the final provider check can refuse a prepared turn before SDK delivery', async () => {
  const { start, service, sessionId } = await fixture()
  const sent: string[] = []
  const attach = service.attachSdkConnection.bind(service)
  spyOn(service, 'attachSdkConnection').mockImplementationOnce(id => attach(id, {
    send(frame) { sent.push(String(frame)); return 1 },
  }))
  await start()
  const beforeSend = mock(async () => false)
  const onCommitted = mock(() => {})
  expect(await service.sendMessage(sessionId, 'blocked', undefined, { beforeSend, onCommitted })).toBe(false)
  expect(beforeSend).toHaveBeenCalledTimes(1)
  expect(onCommitted).not.toHaveBeenCalled()
  expect(sent.some(frame => frame.includes('blocked'))).toBe(false)
})

test('a cancelled waiter cannot release a writer detached by ordinary asynchronous stop', async () => {
  const { start, strict, service, sessionId } = await fixture()
  const child = await start()
  const ordinary = service.stopSessionAndWait(sessionId, 1_000)
  try {
    expect(service.hasSession(sessionId)).toBe(false)
    const controller = new AbortController()
    const options = { requireExit: true, signal: controller.signal }
    const waiting = service.stopSessionAndWait(sessionId, 1_000, options)
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    await expect(strict()).rejects.toMatchObject({ name: 'ProcessExitUnconfirmedError', sessionId })
  } finally {
    child.finish()
    await ordinary
  }
  await strict()
  expect(child.signals).toEqual(['SIGTERM'])
})

test('strict stop cannot confirm an active CLI until its final output drains', async () => {
  const { start, strict, sessionId } = await fixture()
  const child = await start()
  const pending = strict()
  child.exit.resolve(143)
  await expect(pending).rejects.toMatchObject({ name: 'ProcessExitUnconfirmedError', sessionId })
  child.eof.resolve()
  await strict()
})

test('strict stop still requires EOF after the runtime exit notification unregisters the CLI', async () => {
  const { start, strict, service, sessionId } = await fixture()
  const child = await start()
  const notified = Promise.withResolvers<void>()
  service.onOutput(sessionId, message => {
    if (message.type === 'result') notified.resolve()
  })
  child.exit.resolve(1)
  await within(notified.promise)
  expect(service.hasSession(sessionId)).toBe(false)
  await expect(strict()).rejects.toMatchObject({ name: 'ProcessExitUnconfirmedError', sessionId })
  child.eof.resolve()
  await strict()
  expect(child.signals).toEqual([])
})

test('aborting a strict stop releases the waiter but still escalates only the original CLI', async () => {
  const { start, service, sessionId } = await fixture()
  const child = await start()
  const controller = new AbortController()
  const options = { requireExit: true, signal: controller.signal }
  const stopping = service.stopSessionAndWait(sessionId, 50, options)
  await within(child.term.promise)
  controller.abort()
  await expect(stopping).rejects.toMatchObject({ name: 'AbortError' })
  service.stopSession(sessionId)
  const replacement = await start()
  await within(child.forced.promise)
  child.finish()
  await expect(service.stopSessionAndWait(sessionId, 20, options)).rejects.toMatchObject({ name: 'AbortError' })
  expect(service.hasSession(sessionId)).toBe(true)
  expect(replacement.signals).toEqual([])
})

test('rewind holds the transcript and prewarm guard through end_session, exit and EOF', async () => {
  const { start, rewind, filePath, sessionId, service } = await fixture()
  const child = await start()
  const before = await readFile(filePath)
  const received = Promise.withResolvers<{ request_id: string; request: unknown }>()
  service.attachSdkConnection(sessionId, { send(line) {
    received.resolve(JSON.parse(line))
    return 1
  } })
  const pending = rewind()
  try {
    const frame = await within(received.promise)
    expect(frame.request).toEqual({ subtype: 'end_session', reason: 'rewind' })
    service.handleSdkPayload(sessionId, JSON.stringify({
      type: 'control_response', response: { request_id: frame.request_id, subtype: 'success' },
    }))
    await Bun.sleep(0)
    expect(child.signals).toEqual([])
    child.exit.resolve(0)
    await expect(start({ prewarm: true })).rejects.toMatchObject({ code: 'CLI_SESSION_CONFLICT' })
    expect(await readFile(filePath)).toEqual(before)
  } finally {
    child.finish()
    await pending
  }
  expect((await pending).status).toBe(200)
  expect(await readFile(filePath, 'utf8')).not.toContain('first prompt')
  expect(child.signals).toEqual([])
})

test('rewind disconnect returns before exit and a retry still waits for the old output', async () => {
  const { start, rewind, strict, filePath, sessionId, service } = await fixture()
  const child = await start()
  // Exercise the signal fallback immediately on a legacy CLI rejection.
  const control = spyOn(service, 'requestControl').mockRejectedValueOnce(new Error('Unsupported end_session'))
  const before = await readFile(filePath)
  const controller = new AbortController()
  const pending = rewind(controller.signal)
  try {
    await within(child.term.promise)
    expect(control).toHaveBeenCalledWith(sessionId, { subtype: 'end_session', reason: 'rewind' }, expect.any(Number))
    controller.abort()
    expect((await within(pending, 1_000)).status).toBe(499)
    expect(await readFile(filePath)).toEqual(before)
    await expect(start({ prewarm: true })).rejects.toMatchObject({ code: 'CLI_SESSION_CONFLICT' })
    service.stopSession(sessionId)
    child.exit.resolve(143)
    await expect(strict()).rejects.toMatchObject({ name: 'ProcessExitUnconfirmedError', sessionId })
    await expect(start({ prewarm: true })).rejects.toMatchObject({ code: 'CLI_SESSION_CONFLICT' })
    expect(children).toHaveLength(1)
    const retry = new AbortController()
    const waiting = rewind(retry.signal)
    expect(await readFile(filePath)).toEqual(before)
    retry.abort()
    expect((await within(waiting, 1_000)).status).toBe(499)
  } finally {
    child.finish()
    await pending
  }
  expect((await rewind()).status).toBe(200)
})

test.each(['immediate', 'strict'])('a stopped startup cannot publish metadata or a started event after SDK attachment (%s)', async stop => {
  const { start, service, sessionId, filePath } = await fixture()
  const before = await readFile(filePath)
  const attach = service.attachSdkConnection.bind(service)
  const started = mock(() => {})
  const remove = service.addTeamRuntimeListener({ sessionStarted: started })
  let stopping: Promise<void> | undefined
  spyOn(service, 'attachSdkConnection').mockImplementationOnce((...args) => {
    const attached = attach(...args)
    if (stop === 'strict') stopping = service.stopSessionAndWait(sessionId, 1000, { requireExit: true })
    else service.stopSession(sessionId)
    return attached
  })
  try {
    const child = await start({ model: 'fixture' })
    if (stopping) {
      child.finish()
      await stopping
    }
    expect(children).toHaveLength(1)
    expect(children[0]!.signals).toEqual([stop === 'strict' ? 'SIGTERM' : 'default'])
    expect(await readFile(filePath)).toEqual(before)
    expect(started).not.toHaveBeenCalled()
    const replacement = await start()
    expect(replacement.signals).toEqual([])
    expect(started).toHaveBeenCalledTimes(1)
  } finally {
    remove()
  }
})

test.each(['initial start', 'stale lock retry'])('rewind refuses an unregistered prewarm during %s', async phase => {
  const { SettingsService } = await import('./settingsService.js')
  const { start, rewind, filePath, sessionId, service, spawn } = await fixture()
  const preparing = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const settings = spyOn(SettingsService.prototype, 'getAgentTeamsEnabled')
  if (phase === 'stale lock retry') {
    const { getEchoFlowConfigDir } = await import('./echoFlowConfigRoot.js')
    const locks = join(getEchoFlowConfigDir(), '.lock')
    await mkdir(locks, { recursive: true })
    await writeFile(join(locks, sessionId), 'stale')
    settings.mockResolvedValueOnce(false)
    spawn.mockImplementationOnce((() => {
      const failed = cli()
      failed.finish()
      return failed
    }) as unknown as typeof Bun.spawn)
  }
  settings.mockImplementationOnce(async () => {
    preparing.resolve()
    await resume.promise
    return false
  })
  const before = await readFile(filePath)
  const startup = start({ prewarm: true })
  try {
    await within(Promise.race([preparing.promise, startup]))
    expect(children).toHaveLength(0)
    expect(service.hasSession(sessionId)).toBe(false)
    expect((await within(rewind())).status).toBe(409)
    expect(await readFile(filePath)).toEqual(before)
  } finally {
    resume.resolve()
    await startup
  }
  expect(children).toHaveLength(1)
  expect(children[0]!.signals).toEqual([])
  expect(spawn).toHaveBeenCalledTimes(phase === 'stale lock retry' ? 2 : 1)
})

test('a prewarm cannot start after strict drain and before rewind publishes the transcript', async () => {
  const { start, rewind, sessionService, filePath } = await fixture()
  const trim = sessionService.trimSessionMessagesFrom.bind(sessionService)
  const staging = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  spyOn(sessionService, 'trimSessionMessagesFrom').mockImplementationOnce(async (...args) => {
    staging.resolve()
    await resume.promise
    return trim(...args)
  })
  const pending = rewind()
  try {
    const early = await within(Promise.race([staging.promise, pending]))
    expect(early).toBeUndefined()
    const admission = start({ prewarm: true }).then(() => 'started', () => 'refused')
    expect(await within(admission)).toBe('refused')
    expect(children).toHaveLength(0)
  } finally {
    resume.resolve()
    await pending
  }
  expect((await pending).status).toBe(200)
  expect(await readFile(filePath, 'utf8')).not.toContain('first prompt')
  await start({ prewarm: true })
  expect(children).toHaveLength(1)
})
