import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'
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
    const { clearTraceCaptureStateForTests, drainTraceCaptureForTests } = await import('./traceCaptureService.js')
    for (const child of children.splice(0)) child.finish()
    await conversationService.stopAllSessionsAndWait(100)
    await diagnosticsService.drainForMigration()
    await drainTraceCaptureForTests()
    clearTraceCaptureStateForTests()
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
  const launches: NodeJS.ProcessEnv[] = []
  const spawn = spyOn(Bun, 'spawn').mockImplementation(((_args: string[], { env }: { env: NodeJS.ProcessEnv }) => {
    const child = cli()
    children.push(child)
    launches.push(env)
    queueMicrotask(() => service.attachSdkConnection(env.ECHOFLOW_SESSION_ID!, { send: () => 1 }))
    return child
  }) as unknown as typeof Bun.spawn)
  return {
    sessionId, service, sessionService, filePath, spawn, launches,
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

async function proxyFixture() {
  const { ProviderService } = await import('./providerService.js')
  const providers = new ProviderService()
  const saved = await providers.addProvider({
    presetId: 'opencode-go', name: 'Local proxy', apiFormat: 'openai_chat',
    baseUrl: 'https://fixture.invalid/v1', apiKey: 'test-key',
    models: { main: 'm', haiku: 'm', sonnet: 'm', opus: 'm' },
  })
  const routeFor = (env: NodeJS.ProcessEnv) =>
    providers.getProviderForProxy(new URL(env.ANTHROPIC_BASE_URL!).pathname.split('/').at(-1))
  return { providerId: saved.id, routeFor }
}

async function retryEvidence(service: Awaited<ReturnType<typeof fixture>>['service'], sessionId: string) {
  const { diagnosticsService } = await import('./diagnosticsService.js')
  const { traceCaptureService, drainTraceCaptureForTests } = await import('./traceCaptureService.js')
  const message = { type: 'system', subtype: 'api_retry', attempt: 1, error_message: 'retry-' + sessionId }
  const received = mock(() => {})
  service.onOutput(sessionId, received)
  try {
    service.handleSdkPayload(sessionId, JSON.stringify(message))
    expect(received).toHaveBeenCalledWith(expect.objectContaining(message))
  } finally {
    service.removeOutputCallback(sessionId, received)
  }
  await diagnosticsService.drainForMigration()
  await drainTraceCaptureForTests()
  const trace = await traceCaptureService.getSessionTrace(sessionId)
  const diagnostics = await diagnosticsService.readRecentEvents()
  return {
    trace: trace.events.some(event => event.phase === 'api_retry' && event.message === message.error_message),
    diagnostic: diagnostics.some(event => event.type === 'sdk_api_retry' && event.summary === message.error_message),
  }
}

async function proxyTurn(env: NodeJS.ProcessEnv, cliSessionId: string) {
  const { handleProxyRequest } = await import('../proxy/handler.js')
  const { traceCaptureService, drainTraceCaptureForTests } = await import('./traceCaptureService.js')
  const gateway = crypto.randomUUID()
  const url = new URL(env.ANTHROPIC_BASE_URL + '/v1/messages')
  const request = new Request(url, {
    method: 'POST', headers: { 'x-claude-code-session-id': cliSessionId },
    body: JSON.stringify({
      model: 'gpt-fixture', max_tokens: 100, messages: [{ role: 'user', content: 'probe-question' }],
      metadata: { session_id: gateway, user_id: JSON.stringify({ session_id: gateway }) },
    }),
  })
  const sent: unknown[] = []
  const upstream = spyOn(globalThis, 'fetch').mockImplementation(offlineFetch(async (_input, init) => {
    const body = JSON.parse(String(init?.body))
    sent.push([new Headers(init?.headers).get('x-opencode-session'), body.prompt_cache_key, body.model])
    return Response.json({ id: 'res', status: 'completed', model: body.model,
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'probe-reply' }] }] })
  }))
  try {
    const response = await handleProxyRequest(request, url)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('probe-reply')
    expect(sent).toEqual([[gateway, gateway, 'gpt-fixture']])
    await drainTraceCaptureForTests()
    expect(await traceCaptureService.getSessionTraceFile(gateway)).toBeNull()
    await drainTraceCaptureForTests()
    const file = await traceCaptureService.getSessionTraceFile(cliSessionId)
    if (!file) return null
    const raw = await readFile(file.path, 'utf8')
    return { question: raw.includes('probe-question'), reply: raw.includes('probe-reply') }
  } finally {
    upstream.mockRestore()
  }
}

test.each(['official', 'proxy'])('a temporary side chat disables local recording independently of its parent (%s)', async route => {
  const { registerSideChat, closeSideChat } = await import('./sideChatRegistry.js')
  const { start, service, sessionService, sessionId, filePath, launches } = await fixture()
  const proxy = route === 'proxy' ? await proxyFixture() : null
  const providerId = proxy?.providerId ?? null
  process.env.ECHOFLOW_PROMPT_SNAPSHOT = '1'
  await start({ providerId })
  const cliSessionId = crypto.randomUUID()
  const side = {
    sessionId: 'side-' + cliSessionId, parentSessionId: sessionId, cliSessionId,
    resumePath: filePath, resumeAt: crypto.randomUUID(),
    launchInfo: {
      ...(await sessionService.getSessionLaunchInfo(sessionId))!,
      filePath: '', transcriptMessageCount: 0, customTitle: 'Side chat',
    },
    createdAt: new Date().toISOString(), started: false, closed: false,
  }
  registerSideChat(side)
  try {
    await service.startSession(side.sessionId, side.launchInfo.workDir,
      'ws://127.0.0.1:1/sdk/' + side.sessionId + '?token=fixture', { providerId })
    const [parent, child] = launches
    expect(child!.ECHOFLOW_SESSION_ID).toBe(side.sessionId)
    expect(parent!.ECHOFLOW_TRACE_API_CALLS).toBe('1')
    expect(parent!.ECHOFLOW_PROMPT_SNAPSHOT).toBe('1')
    if (proxy) {
      const temporary = await proxy.routeFor(child!)
      expect(temporary?.id).toBe(proxy.providerId)
      expect(temporary?.allowLocalRecording).toBe(false)
      const ordinary = await proxy.routeFor(parent!)
      expect(ordinary?.id).toBe(proxy.providerId)
      expect(ordinary?.allowLocalRecording).not.toBe(false)
      expect(await proxyTurn(child!, cliSessionId)).toBeNull()
      expect(await proxyTurn(parent!, sessionId)).toEqual({ question: true, reply: true })
    } else {
      expect(child!.CLAUDE_CODE_ENTRYPOINT).toBe('claude-desktop')
    }
    expect([child!.ECHOFLOW_TRACE_API_CALLS, child!.ECHOFLOW_PROMPT_SNAPSHOT]).toEqual(['0', '0'])
    expect(await retryEvidence(service, sessionId)).toEqual({ trace: true, diagnostic: true })
    expect(await retryEvidence(service, side.sessionId)).toEqual({ trace: false, diagnostic: false })
    const { traceCaptureService } = await import('./traceCaptureService.js')
    expect(await traceCaptureService.getSessionTraceFile(side.sessionId)).toBeNull()
  } finally {
    await closeSideChat(side)
  }
})

test.each(['proxy request', 'queued input'])('zero retention opts out new CLIs and existing bindings at %s', async boundary => {
  const { SettingsService } = await import('./settingsService.js')
  const settings = new SettingsService()
  const { start, service, sessionService, sessionId, launches } = await fixture()
  const { providerId, routeFor } = await proxyFixture()
  await start({ providerId })
  const first = launches[0]!
  expect((await routeFor(first))?.id).toBe(providerId)
  expect((await routeFor(first))?.allowLocalRecording).not.toBe(false)
  await settings.updateUserSettings({ cleanupPeriodDays: 0 })
  try {
    expect(sessionService.shouldPersistSession()).toBe(false)
    const other = await sessionService.createSession(home)
    await service.startSession(other.sessionId, other.workDir,
      'ws://127.0.0.1:1/sdk/' + other.sessionId + '?token=fixture', { providerId })
    const child = launches[1]!
    expect([child.ECHOFLOW_TRACE_API_CALLS, child.ECHOFLOW_PROMPT_SNAPSHOT]).toEqual(['0', '0'])
    expect((await routeFor(child))?.allowLocalRecording).toBe(false)
    if (boundary === 'proxy request') {
      expect((await routeFor(first))?.allowLocalRecording).toBe(false)
    } else {
      expect(await service.sendMessage(sessionId, 'private input')).toBe(true)
    }
    expect(service.hasSession(sessionId)).toBe(true)
    await settings.updateUserSettings({ cleanupPeriodDays: 365 })
    expect((await routeFor(first))?.allowLocalRecording).toBe(false)
    expect((await routeFor(child))?.allowLocalRecording).toBe(false)
    expect(await proxyTurn(first, sessionId)).toBeNull()
    expect(await proxyTurn(child, other.sessionId)).toBeNull()
    expect(await retryEvidence(service, sessionId)).toEqual({ trace: false, diagnostic: false })
    expect(await retryEvidence(service, other.sessionId)).toEqual({ trace: false, diagnostic: false })
  } finally {
    const { resetSettingsCache } = await import('../../utils/settings/settingsCache.js')
    resetSettingsCache()
  }
})

test('a direct CLI excludes retries for a turn admitted at zero even after retention is restored', async () => {
  const { SettingsService } = await import('./settingsService.js')
  const settings = new SettingsService()
  const { service, sessionId, start } = await fixture()
  await start({ providerId: null })
  try {
    await settings.updateUserSettings({ cleanupPeriodDays: 0 })
    expect(await service.sendMessage(sessionId, 'private input')).toBe(true)
    await settings.updateUserSettings({ cleanupPeriodDays: 365 })
    expect(await retryEvidence(service, sessionId)).toEqual({ trace: false, diagnostic: false })
  } finally {
    const { resetSettingsCache } = await import('../../utils/settings/settingsCache.js')
    resetSettingsCache()
  }
})

test('pending and completed proxy writes and SDK retries pass a live guard to each queue', async () => {
  const { SettingsService } = await import('./settingsService.js')
  const { traceCaptureService } = await import('./traceCaptureService.js')
  const { diagnosticsService } = await import('./diagnosticsService.js')
  const settings = new SettingsService()
  const { start, service, sessionId, launches } = await fixture()
  const { providerId } = await proxyFixture()
  await start({ providerId })
  const calls = spyOn(traceCaptureService, 'recordCall')
  const events = spyOn(traceCaptureService, 'recordEvent')
  const diagnostics = spyOn(diagnosticsService, 'recordEvent')
  try {
    expect(await proxyTurn(launches[0]!, sessionId)).toEqual({ question: true, reply: true })
    expect(await retryEvidence(service, sessionId)).toEqual({ trace: true, diagnostic: true })
    const retries = diagnostics.mock.calls.filter(([event]) => event.type === 'sdk_api_retry')
    expect(retries).toHaveLength(1)
    const writes = [...calls.mock.calls, ...events.mock.calls, ...retries].map(([input]) => input)
    expect(writes).toHaveLength(6)
    const guards = writes.map(input => {
      if (!('canWrite' in input) || typeof input.canWrite !== 'function') throw new Error('Missing write guard')
      return input.canWrite
    })
    expect(guards.every(guard => guard() === true)).toBe(true)
    await settings.updateUserSettings({ cleanupPeriodDays: 0 })
    expect(guards.every(guard => guard() === false)).toBe(true)
    await settings.updateUserSettings({ cleanupPeriodDays: 365 })
    expect(guards.every(guard => guard() === false)).toBe(true)
  } finally {
    const { resetSettingsCache } = await import('../../utils/settings/settingsCache.js')
    resetSettingsCache()
  }
})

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
