import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionService } from './sessionService.js'
import { ProviderService } from './providerService.js'
import { readActiveProviderManagedEnv } from './providerRuntimeEnv.js'
import { MODEL_CONTEXT_WINDOW_DEFAULT } from '../../utils/context.js'
import * as modelWindows from '../../utils/model/modelContextWindows.js'
import { nativeHistory } from './nativeDelivery.js'
import { prepareRuntimeBinding } from './sessionExecutionBinding.js'
import { runtimeTurnOutput, RUNTIME_TEXT_CHECKPOINT_CHARS } from './runtimeTurnOutput.js'
import { createRuntimeHost } from '../runtime/controlPlane.js'
import { createFakeMinimalDriver } from '../runtime/__fixtures__/fakeDrivers.js'
import { createEventStamper } from '../runtime/eventStamp.js'
import { NativeHistoryMismatchError, type RuntimeSession } from '../runtime/contract.js'
import { registerSideChat, closeSideChatsForParent } from './sideChatRegistry.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { sanitizePath } from '../../utils/sessionStoragePortable.js'

const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
let directory: string
let service: SessionService
let previousConfig: string | undefined
let previousHome: string | undefined

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'session-runtime-selection-'))
  previousConfig = process.env.CLAUDE_CONFIG_DIR
  previousHome = process.env.HOME
  process.env.CLAUDE_CONFIG_DIR = directory
  process.env.HOME = directory
  resetSettingsCache()
  service = new SessionService()
})

afterEach(async () => {
  closeSideChatsForParent(sessionId)
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  resetSettingsCache()
  await rm(directory, { recursive: true, force: true })
})

async function seedLegacySelection() {
  const projectDir = sanitizePath(directory)
  const filePath = join(directory, 'projects', projectDir, `${sessionId}.jsonl`)
  await mkdir(join(directory, 'projects', projectDir), { recursive: true })
  await writeFile(filePath, [
    { type: 'session-meta', workDir: directory, runtimeProviderId: 'old-provider', runtimeModelId: 'old-model', effortLevel: 'high' },
    { type: 'user', uuid: 'old-message', message: { role: 'user', content: 'Existing conversation' } },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n')
  return filePath
}

async function expectSelection(reader: SessionService, provider: string | null, model: string, effort: string | undefined) {
  const launchInfo = await reader.getSessionLaunchInfo(sessionId)
  const summary = await reader.getSessionSummary(sessionId)
  const listed = (await reader.listSessions()).sessions.find(session => session.id === sessionId)
  const inspection = await reader.getInspectionTranscriptSnapshot(sessionId)
  for (const result of [launchInfo, summary, listed, inspection?.launchInfo]) {
    expect(result).toMatchObject({ runtimeProviderId: provider, runtimeModelId: model })
    expect(result?.effortLevel).toBe(effort)
  }
}

function externalBinding(cwd: string) {
  return {
    schemaVersion: 1, engineId: 'antigravity', driverId: 'antigravity-acp',
    installationId: 'system-agy', cwd, nativeSessionId: 'external-session',
  } as const
}

const account = 'a'.repeat(64)
const model = { provider: 'fixture-provider', model: 'fixture-model' }

async function nativeFixture(workspace = directory) {
  const { sessionId: id, workDir: cwd } = await service.createSession(workspace)
  const installation = {
    engineId: 'echoflow-agent', driverId: 'dsh-native', installationId: `native:${id}`,
    executablePath: Bun.which('node')!, location: { kind: 'local' }, distribution: 'system', version: null,
  } as const
  const input = { sessionId: id, cwd, model }
  const owner = {
    nativeSessionId: 'native-thread', accountFingerprint: account, modelId: model.model,
    snapshot: { runId: 'run', seq: 1, sessionUsage: { inputTokens: 9, outputTokens: 7 } },
  } as RuntimeSession
  const file = (await service.getSessionLaunchInfo(id))!.filePath
  return { id, cwd, file, installation, input, owner }
}

test.each(['dsh-acp', 'dsh-host'] as const)('cold readers keep the independent %s binding distinct from the built-in agent', async driverId => {
  const file = await seedLegacySelection()
  const executionBinding = {
    schemaVersion: 1, engineId: 'dsh', driverId, installationId: 'independent',
    cwd: directory, nativeSessionId: 'external-session', extension: { keep: true },
  } as const
  const original = await readFile(file, 'utf8') +
    JSON.stringify({ type: 'session-meta', workDir: directory, executionBinding }) + '\n'
  await writeFile(file, original)
  const info = await new SessionService().getSessionLaunchInfo(sessionId)
  expect(info?.executionBinding).toEqual(executionBinding)
  expect(info?.cliRuntimeId).toBeUndefined()
  expect(await readFile(file, 'utf8')).toBe(original)
})

test('native text turns share a single parent chain and retain the verified route and usage across a cold resume', async () => {
  const { id, file, installation, input, owner } = await nativeFixture()
  const commit = await prepareRuntimeBinding(service, installation, input, account)
  await commit!(owner)
  const first = (await service.getSessionLaunchInfo(id))!
  expect(first.executionBinding).toMatchObject({
    driverId: 'dsh-native', engineId: 'echoflow-agent', installationId: installation.installationId,
    providerId: model.provider, modelId: model.model, nativeSessionId: owner.nativeSessionId,
    accountFingerprint: account, installationFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  expect(first).toMatchObject({ runtimeProviderId: model.provider, runtimeModelId: model.model })
  const answer = 'a'.repeat(RUNTIME_TEXT_CHECKPOINT_CHARS)
  const stamp = createEventStamper({ sessionId: id, runId: 'run' })
  await service.appendRuntimeMessage(id, owner, { text: 'same question', uuid: 'first' })
  const output = runtimeTurnOutput(service, id, owner, () => {}, () => true, 'first')
  output.consume(stamp({ kind: 'assistant.delta', text: answer }))
  output.consume(stamp({ kind: 'assistant.delta', text: ' tail' }))
  output.consume(stamp({ kind: 'turn.completed', reason: 'end_turn', sessionUsage: owner.snapshot!.sessionUsage, native: null }))
  expect((await output.finish(false)).saved).toBe(true)

  const cold = new SessionService()
  const before = await readFile(file, 'utf8')
  const resume = await prepareRuntimeBinding(cold, installation, { ...input, nativeSessionId: owner.nativeSessionId }, account)
  const resumed = { ...owner }
  await resume!(resumed)
  expect(await readFile(file, 'utf8')).toBe(before)
  expect((await cold.getInspectionTranscriptSnapshot(id))?.runtimeUsage?.sessionUsage).toEqual(owner.snapshot!.sessionUsage)
  await expect(cold.appendRuntimeMessage(id, resumed, { text: 'same question', uuid: 'first' })).rejects.toThrow()
  await cold.appendRuntimeMessage(id, resumed, { text: 'same question', uuid: 'second' })
  await expect(cold.appendRuntimeMessage(id, resumed, {
    blocks: [{ type: 'text', text: 'old response', uuid: 'late' }], parentUuid: 'first',
  })).rejects.toThrow()
  await cold.appendRuntimeMessage(id, resumed, { blocks: [{ type: 'text', text: 'done', uuid: 'final' }] })
  const rows = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(row => row.message)
  expect(rows.map(row => row.type)).toEqual(['user', 'assistant', 'assistant', 'user', 'assistant'])
  expect(rows.map(row => row.parentUuid)).toEqual([null, ...rows.slice(0, -1).map(row => row.uuid)])
  expect(rows.slice(1, 3).map(row => row.message.content[0].text).join('')).toBe(answer + ' tail')
  const restart = new SessionService()
  expect((await restart.getSessionMessages(id)).map(row => row.id)).toEqual(rows.map(row => row.uuid))
  expect((await restart.getSessionLaunchInfo(id))?.runtimeTail).toEqual({ uuid: 'final', inherited: false })
})

test('only a stopped, reserved input can be excluded from cold recovery, without changing the message chain', async () => {
  const { id, file, installation, input, owner } = await nativeFixture()
  const commit = await prepareRuntimeBinding(service, installation, input, account)
  await commit!(owner)
  const empty = (await service.getSessionLaunchInfo(id))![nativeHistory]!.checkpoint
  const messageUuid = crypto.randomUUID()
  const stopped = { delivery: { messageUuid, state: 'not_sent' as const } }
  await service.appendRuntimeMessage(id, owner, { delivery: { messageUuid, state: 'prepared' } })
  let phase: 'writing' | 'stopped' | undefined = 'writing'
  const stop = await service.appendNativeInput(id, owner, { text: 'stopped', uuid: messageUuid }, () => phase)
  const before = await readFile(file, 'utf8')
  const cold = new SessionService()
  expect(await cold.getNativeDelivery(id, messageUuid)).toEqual({ messageUuid, state: 'unknown' })
  expect((await cold.getSessionLaunchInfo(id))![nativeHistory]!.checkpoint.last?.messageUuid).toBe(messageUuid)
  await expect(service.appendRuntimeMessage(id, owner, stopped, () => false)).rejects.toThrow()
  await expect(service.appendRuntimeMessage(id, owner, stopped)).rejects.toThrow()
  await expect(cold.appendRuntimeMessage(id, owner, stopped, () => true)).rejects.toThrow()
  await expect(cold.appendNativeInput(id, owner, { text: 'stopped', uuid: messageUuid }, () => 'writing')).rejects.toThrow()
  await expect(service.appendRuntimeMessage(id, owner, stopped, () => true)).rejects.toThrow()
  await expect(stop()).rejects.toThrow()
  expect(await readFile(file, 'utf8')).toBe(before)
  phase = 'stopped'
  await stop()
  const restart = new SessionService()
  expect((await restart.getSessionLaunchInfo(id))![nativeHistory]!.checkpoint).toEqual(empty)
  expect(await restart.getNativeDelivery(id, messageUuid)).toEqual({ messageUuid, state: 'not_sent' })
  expect((await restart.getSessionMessages(id)).map(row => row.id)).toEqual([messageUuid])
  await expect(stop()).rejects.toThrow()
  await service.appendRuntimeMessage(id, owner, { delivery: { messageUuid: 'next', state: 'prepared' } })
  phase = 'writing'
  const stopNext = await service.appendNativeInput(id, owner, { text: 'next', uuid: 'next' }, () => phase)
  phase = undefined // host.send started, even if the first acknowledgement was lost
  await expect(stopNext()).rejects.toThrow()
  expect((await restart.getNativeDelivery(id, 'next'))?.state).toBe('unknown')
  await service.appendRuntimeMessage(id, owner, { delivery: { messageUuid: 'next', state: 'accepted' } })
  phase = 'stopped'
  await expect(stop()).rejects.toThrow()
  await expect(stopNext()).rejects.toThrow()
  await expect(service.appendRuntimeMessage(id, owner, {
    delivery: { messageUuid: 'next', state: 'not_sent' },
  }, () => true)).rejects.toThrow()
})

test('cold recovery excludes only a guarded input before its dispatch and verifies the preceding worker turn', async () => {
  const { id, file, installation, input, owner } = await nativeFixture()
  const commit = await prepareRuntimeBinding(service, installation, input, account)
  await commit!(owner)
  const previous = crypto.randomUUID()
  await service.appendRuntimeMessage(id, owner, { delivery: { messageUuid: previous, state: 'prepared' } })
  await service.appendRuntimeMessage(id, owner, { text: 'first', uuid: previous })
  for (const state of ['accepted', 'consumed', 'completed'] as const) {
    await service.appendRuntimeMessage(id, owner, { delivery: { messageUuid: previous, state } })
  }
  const checkpoint = (await service.getSessionLaunchInfo(id))![nativeHistory]!.checkpoint
  const messageUuid = crypto.randomUUID()
  await service.appendRuntimeMessage(id, owner, { delivery: { messageUuid, state: 'prepared', requiresDispatch: true } })
  await service.appendNativeInput(id, owner, { text: 'second', uuid: messageUuid }, () => 'writing')
  const original = await readFile(file, 'utf8')
  const cold = new SessionService()
  const resume = { ...input, nativeSessionId: owner.nativeSessionId }
  expect((await cold.getSessionLaunchInfo(id))![nativeHistory]!.checkpoint).toEqual(checkpoint)
  expect((await cold.getNativeDelivery(id, messageUuid))?.state).toBe('unknown')
  await expect(prepareRuntimeBinding(cold, installation, resume, account)).rejects.toThrow()
  const request = { ...resume, nativeCheckpoint: checkpoint }
  await expect(prepareRuntimeBinding(cold, installation, request, 'b'.repeat(64))).rejects.toThrow()
  const recover = await prepareRuntimeBinding(cold, installation, request, account)
  const nativeRecovery = { messageUuid: previous, outcome: 'completed' as const, missingText: '' }
  await expect(recover!({ ...owner, nativeRecovery: { ...nativeRecovery, messageUuid } })).rejects.toThrow()
  await expect(service.appendRuntimeMessage(id, owner, { dispatch: previous }, () => true)).rejects.toThrow()
  await expect(service.appendRuntimeMessage(id, owner, { delivery: { messageUuid, state: 'accepted' } })).rejects.toThrow()
  expect(await readFile(file, 'utf8')).toBe(original)
  await recover!({ ...owner, nativeRecovery })
  const restart = new SessionService()
  expect((await restart.getNativeDelivery(id, messageUuid))?.state).toBe('not_sent')
  expect((await restart.getNativeDelivery(id, previous))?.state).toBe('completed')
  expect((await restart.getSessionLaunchInfo(id))![nativeHistory]!.checkpoint).toEqual(checkpoint)
  expect((await readFile(file, 'utf8')).startsWith(original)).toBe(true)
})

test('dispatch during recovery or an unreadable dispatch marker cannot certify a non-write', async () => {
  const { id, file, installation, input, owner } = await nativeFixture()
  const commit = await prepareRuntimeBinding(service, installation, input, account)
  await commit!(owner)
  const messageUuid = crypto.randomUUID()
  await service.appendRuntimeMessage(id, owner, { delivery: { messageUuid, state: 'prepared', requiresDispatch: true } })
  await service.appendNativeInput(id, owner, { text: 'ambiguous', uuid: messageUuid }, () => 'writing')
  const staged = await readFile(file, 'utf8')
  const nativeCheckpoint = (await service.getSessionLaunchInfo(id))![nativeHistory]!.checkpoint
  const resume = { ...input, nativeSessionId: owner.nativeSessionId, nativeCheckpoint }
  const stale = await prepareRuntimeBinding(service, installation, resume, account)
  await service.appendRuntimeMessage(id, owner, { dispatch: messageUuid }, () => true)
  const dispatched = await readFile(file, 'utf8')
  await expect(stale!({ ...owner })).rejects.toThrow()
  expect((await service.getNativeDelivery(id, messageUuid))?.state).toBe('unknown')
  expect(await readFile(file, 'utf8')).toBe(dispatched)
  const marker = JSON.parse(dispatched.slice(staged.length))
  for (const suffix of ['{"type":', ...[{ schemaVersion: 2 }, { nativeSessionId: 'other' }, { messageUuid: 'other' }]
    .map(patch => JSON.stringify({ ...marker, ...patch }) + '\n')]) {
    await writeFile(file, staged + suffix)
    const cold = new SessionService()
    await expect(cold.getNativeDelivery(id, messageUuid)).rejects.toThrow()
    await expect(prepareRuntimeBinding(cold, installation, resume, account)).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe(staged + suffix)
  }
})

test('cold recovery settles a lost native acknowledgement once and rejects conflicting replies', async () => {
  const { id, file, installation, input, owner } = await nativeFixture()
  const commit = await prepareRuntimeBinding(service, installation, input, account)
  await commit!(owner)
  const messageUuid = crypto.randomUUID()
  await service.appendRuntimeMessage(id, owner, { delivery: { messageUuid, state: 'prepared', requiresDispatch: true } })
  await service.appendNativeInput(id, owner, { text: 'question', uuid: messageUuid }, () => 'writing')
  await service.appendRuntimeMessage(id, owner, { dispatch: messageUuid }, () => true)

  async function recover(nativeRecovery: NonNullable<RuntimeSession['nativeRecovery']>) {
    const cold = new SessionService()
    const nativeCheckpoint = (await cold.getSessionLaunchInfo(id))![nativeHistory]!.checkpoint
    const resume = await prepareRuntimeBinding(cold, installation, {
      ...input, nativeSessionId: owner.nativeSessionId, nativeCheckpoint,
    }, account)
    await resume!({ ...owner, nativeRecovery })
  }

  const dispatched = await readFile(file, 'utf8')
  expect(await new SessionService().getNativeDelivery(id, messageUuid)).toEqual({ messageUuid, state: 'unknown' })
  const completed = { messageUuid, outcome: 'completed' as const, missingText: 'answer' }
  await expect(recover({ ...completed, outcome: 'cancelled' })).rejects.toThrow(NativeHistoryMismatchError)
  expect(await readFile(file, 'utf8')).toBe(dispatched)

  await recover(completed)
  const settled = await readFile(file, 'utf8')
  expect(settled.startsWith(dispatched)).toBe(true)
  const appended = settled.slice(dispatched.length).trim().split('\n').map(line => JSON.parse(line))
  expect(appended).toHaveLength(2)
  expect(appended[0]).toMatchObject({ type: 'assistant', parentUuid: messageUuid })
  expect(appended[0].message.content).toEqual([{ type: 'text', text: 'answer' }])
  expect(appended[1]).toMatchObject({ type: 'native-delivery', messageUuid, state: 'completed', recovered: true })
  await recover({ ...completed, missingText: '' })
  await expect(recover(completed)).rejects.toThrow(NativeHistoryMismatchError)
  await expect(recover({ messageUuid, outcome: 'error', missingText: '' })).rejects.toThrow(NativeHistoryMismatchError)
  expect(await readFile(file, 'utf8')).toBe(settled)
})

test.each([
  ['accepted', 'cancelled'],
  ['consumed', 'error'],
] as const)('cold %s delivery blocks a new turn until the worker confirms %s for the original ID', async (state, outcome) => {
  const { id, file, installation, input, owner } = await nativeFixture()
  const commit = await prepareRuntimeBinding(service, installation, input, account)
  await commit!(owner)
  const first = crypto.randomUUID()
  const next = crypto.randomUUID()
  async function submit(writer: SessionService, runtime: RuntimeSession, messageUuid: string) {
    await writer.appendRuntimeMessage(id, runtime, { delivery: { messageUuid, state: 'prepared', requiresDispatch: true } })
    await writer.appendNativeInput(id, runtime, { text: 'same question', uuid: messageUuid }, () => 'writing')
    await writer.appendRuntimeMessage(id, runtime, { dispatch: messageUuid }, () => true)
    await writer.appendRuntimeMessage(id, runtime, { delivery: { messageUuid, state: 'accepted' } })
    if (state === 'consumed') await writer.appendRuntimeMessage(id, runtime, { delivery: { messageUuid, state } })
  }
  await submit(service, owner, first)
  const before = await readFile(file)
  const cold = new SessionService()
  const info = (await cold.getSessionLaunchInfo(id))!
  expect(await cold.getNativeDelivery(id, first)).toEqual({ messageUuid: first, state })
  await expect(submit(cold, owner, next)).rejects.toThrow(NativeHistoryMismatchError)
  const resume = await prepareRuntimeBinding(cold, installation, {
    ...input, nativeSessionId: owner.nativeSessionId, nativeCheckpoint: info[nativeHistory]!.checkpoint,
  }, account)
  const nativeRecovery = { messageUuid: first, outcome, missingText: '' }
  await expect(resume!({ ...owner, nativeRecovery: { ...nativeRecovery, messageUuid: next } }))
    .rejects.toThrow(NativeHistoryMismatchError)
  expect(await readFile(file)).toEqual(before)

  const resumed = { ...owner, nativeRecovery }
  await resume!(resumed)
  const settled = await readFile(file)
  expect(settled.subarray(0, before.length)).toEqual(before)
  expect(JSON.parse(settled.subarray(before.length).toString())).toMatchObject({
    type: 'native-delivery', nativeSessionId: owner.nativeSessionId, messageUuid: first, state: outcome, recovered: true,
  })
  await expect(submit(cold, resumed, first)).rejects.toThrow(NativeHistoryMismatchError)
  expect(await readFile(file)).toEqual(settled)
  await submit(cold, resumed, next)
  const pending = await readFile(file)
  await expect(cold.appendRuntimeMessage(id, resumed, { delivery: { messageUuid: first, state: 'completed' } }))
    .rejects.toThrow(NativeHistoryMismatchError)
  const restart = new SessionService()
  expect(await restart.getNativeDelivery(id, first)).toEqual({ messageUuid: first, state: outcome, recovered: true })
  expect(await restart.getNativeDelivery(id, next)).toEqual({ messageUuid: next, state })
  expect((await restart.getSessionMessages(id)).map(row => [row.id, row.content])).toEqual([
    [first, 'same question'], [next, 'same question'],
  ])
  expect((await restart.getSessionLaunchInfo(id))?.executionBinding).toEqual(info.executionBinding)
  expect(await readFile(file)).toEqual(pending)
})

test('a delayed pre-send Stop cannot write across clear and rebind even with the same UUID', async () => {
  const { id, cwd, file, installation, input, owner } = await nativeFixture()
  const commit = await prepareRuntimeBinding(service, installation, input, account)
  await commit!(owner)
  const uuid = crypto.randomUUID()
  const reserve = { delivery: { messageUuid: uuid, state: 'prepared' as const } }
  await service.appendRuntimeMessage(id, owner, reserve)
  let stopped = false
  const lateStop = await service.appendNativeInput(id, owner, { text: 'before', uuid }, () => stopped ? 'stopped' : 'writing')
  stopped = true
  await service.clearSessionTranscript(id, cwd)
  const reopen = await prepareRuntimeBinding(service, installation, input, account)
  const replacement = { ...owner, nativeSessionId: 'new-thread' }
  await reopen!(replacement)
  await service.appendRuntimeMessage(id, replacement, reserve)
  await service.appendRuntimeMessage(id, replacement, { text: 'after', uuid })
  const before = await readFile(file, 'utf8')
  await expect(lateStop()).rejects.toThrow()
  expect(await readFile(file, 'utf8')).toBe(before)
  expect((await service.getNativeDelivery(id, uuid))?.state).toBe('unknown')
})

test('native receipts reject out-of-order writes and preserve unreadable or future history', async () => {
  const { id, file, installation, input, owner } = await nativeFixture()
  const commit = await prepareRuntimeBinding(service, installation, input, account)
  await commit!(owner)
  const messageUuid = crypto.randomUUID()
  const reserve = { messageUuid, state: 'prepared' as const }
  await service.appendRuntimeMessage(id, owner, { delivery: reserve })
  await expect(service.appendRuntimeMessage(id, owner, { text: 'wrong', uuid: 'other' })).rejects.toThrow()
  await service.appendRuntimeMessage(id, owner, { text: 'question', uuid: messageUuid })
  const before = await readFile(file, 'utf8')
  for (const delivery of [reserve, { messageUuid, state: 'consumed' as const },
    { messageUuid: 'other', state: 'accepted' as const }]) {
    await expect(service.appendRuntimeMessage(id, owner, { delivery })).rejects.toThrow()
  }
  expect(await readFile(file, 'utf8')).toBe(before)
  const record = { type: 'native-delivery', nativeSessionId: owner.nativeSessionId, messageUuid, schemaVersion: 1, state: 'accepted' }
  for (const suffix of ['{"type":', ...[{ schemaVersion: 2 }, { state: 'consumed' }, { state: 'future' },
    { nativeSessionId: 'other' }].map(patch => JSON.stringify({ ...record, ...patch }) + '\n')]) {
    await writeFile(file, before + suffix)
    const cold = new SessionService()
    await expect(cold.getNativeDelivery(id, messageUuid)).rejects.toThrow()
    await expect(cold.appendRuntimeMessage(id, owner, { delivery: { messageUuid, state: 'accepted' } })).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe(before + suffix)
  }
  const extended = before + JSON.stringify({ ...record, extension: 'keep' }) + '\n'
  await writeFile(file, extended)
  const cold = new SessionService()
  await cold.appendRuntimeMessage(id, owner, { delivery: { messageUuid, state: 'consumed' } })
  expect((await readFile(file, 'utf8')).startsWith(extended)).toBe(true)
  expect(await cold.getNativeDelivery(id, messageUuid)).toEqual({ messageUuid, state: 'consumed' })
})

test('native startup rejects missing or mismatched installation, provider, account and actual model before binding', async () => {
  const { id, file, installation, input, owner } = await nativeFixture()
  const before = await readFile(file, 'utf8')
  for (const expected of [undefined, '', 'A'.repeat(64), 'bad']) {
    await expect(prepareRuntimeBinding(service, installation, input, expected)).rejects.toThrow()
  }
  for (const invalid of [undefined, { ...model, provider: '' }, { ...model, model: ' ' }]) {
    await expect(prepareRuntimeBinding(service, installation, { ...input, model: invalid }, account)).rejects.toThrow()
  }
  await expect(prepareRuntimeBinding(service, { ...installation, engineId: 'dsh' }, input, account)).rejects.toThrow()
  await expect(prepareRuntimeBinding(service, { ...installation, executablePath: 'node' }, input, account)).rejects.toThrow()
  await expect(prepareRuntimeBinding(service, {
    ...installation, location: { kind: 'wsl', distro: 'fixture' },
  }, input, account)).rejects.toThrow()
  const commit = await prepareRuntimeBinding(service, installation, input, account)
  expect(commit).toBeFunction()
  for (const patch of [{ nativeSessionId: '' }, { modelId: undefined }, { modelId: 'different' },
    { accountFingerprint: undefined }, { accountFingerprint: 'b'.repeat(64) }]) {
    await expect(commit!({ ...owner, ...patch })).rejects.toThrow()
  }
  await expect(commit!(owner, () => false)).rejects.toThrow()
  expect((await service.getSessionLaunchInfo(id))?.executionBinding).toBeUndefined()
  expect(await readFile(file, 'utf8')).toBe(before)
})

test('native recovery fences route drift, changed installation, stale writers and late CLI metadata', async () => {
  const { id, cwd, file, installation, input, owner } = await nativeFixture()
  const commit = await prepareRuntimeBinding(service, installation, input, account)
  await commit!(owner)
  const before = await readFile(file, 'utf8')
  const cold = new SessionService()
  const request = { ...input, nativeSessionId: owner.nativeSessionId }
  const binding = (await cold.getSessionLaunchInfo(id))!.executionBinding!
  await expect(cold.appendRuntimeMessage(id, { ...owner }, { text: 'unverified', uuid: 'copied' })).rejects.toThrow()
  for (const other of [{ ...model, provider: 'other' }, { ...model, model: 'other' }]) {
    await expect(prepareRuntimeBinding(cold, installation, { ...request, model: other }, account)).rejects.toThrow()
  }
  for (const patch of [{ installationId: 'other' }, { executablePath: process.execPath }]) {
    await expect(prepareRuntimeBinding(cold, { ...installation, ...patch }, request, account)).rejects.toThrow()
  }
  await expect(prepareRuntimeBinding(cold, installation, request, 'b'.repeat(64))).rejects.toThrow()
  await expect(prepareRuntimeBinding(cold, installation, input, account)).rejects.toThrow()
  const resume = await prepareRuntimeBinding(cold, installation, request, account)
  await expect(resume!({ ...owner, nativeSessionId: 'other' })).rejects.toThrow()
  for (const patch of [{ nativeSessionId: 'other' }, { accountFingerprint: 'b'.repeat(64) }, { modelId: 'other' }]) {
    await expect(cold.appendRuntimeMessage(id, { ...owner, ...patch }, { text: 'wrong', uuid: 'wrong' })).rejects.toThrow()
  }
  await expect(cold.appendRuntimeMessage(id, owner, { text: 'late', uuid: 'late' }, () => false)).rejects.toThrow()
  for (const patch of [{ cliRuntimeId: 'installed' as const }, { runtimeProviderId: 'other' }, { runtimeModelId: 'other' },
    { executionBinding: { ...binding, providerId: 'other' } }, { executionBinding: { ...binding, modelId: 'other' } }]) {
    await expect(cold.appendSessionMetadata(id, { workDir: cwd, ...patch })).rejects.toThrow()
  }
  expect(await cold.deletePlaceholderSessionFiles(id, join(cwd, 'worktree'))).toBe(0)
  expect(await readFile(file, 'utf8')).toBe(before)
})

test('native binding cannot claim old history, CLI pins or damaged records, or bypass verification with a metadata patch', async () => {
  const { file, installation, input, owner } = await nativeFixture()
  const { sessionId: id, cwd } = input
  const executionBinding = {
    schemaVersion: 1, driverId: 'dsh-native', engineId: 'echoflow-agent', installationId: installation.installationId,
    cwd, providerId: model.provider, modelId: model.model, nativeSessionId: owner.nativeSessionId,
    accountFingerprint: account, installationFingerprint: 'c'.repeat(64),
  } as const
  await expect(service.appendSessionMetadata(id, { workDir: cwd, executionBinding })).rejects.toThrow()
  const launch = (await service.getSessionLaunchInfo(id))!
  await expect(service.appendSessionMetadata(id, { workDir: cwd, executionBinding }, launch)).rejects.toThrow()
  const original = await readFile(file, 'utf8')
  for (const suffix of [
    '{"type":"user","message":{"role":"user","content":"legacy"}}\n',
    '{"type":"user","isMeta":true,"message":{"role":"user","content":"system input"}}\n',
    '{"type":"session-meta","cliRuntimeId":"installed"}\n', '{"type":"session-meta","cliRuntimeId":"bundled"}\n',
    '{"type":"user","message":',
  ]) {
    await writeFile(file, original + suffix)
    await expect(prepareRuntimeBinding(new SessionService(), installation, input, account)).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe(original + suffix)
  }
  for (const patch of [{ schemaVersion: 2 }, { engineId: 'dsh' }, { modelId: undefined }, { providerId: undefined },
    { accountFingerprint: undefined }, { installationFingerprint: undefined }]) {
    const raw = original + JSON.stringify({ type: 'session-meta', executionBinding: { ...executionBinding, ...patch } }) + '\n'
    await writeFile(file, raw)
    const cold = new SessionService()
    await expect(cold.getSessionLaunchInfo(id)).rejects.toThrow(/binding/i)
    await expect(cold.clearSessionTranscript(id)).rejects.toThrow(/binding/i)
    expect(await readFile(file, 'utf8')).toBe(raw)
  }
})

test('native startup requires persistent product history and never materializes a private session', async () => {
  await writeFile(join(directory, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 0 }))
  resetSettingsCache()
  const { installation, input, file } = await nativeFixture()
  await expect(prepareRuntimeBinding(service, installation, input, account)).rejects.toThrow()
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('native startup detects directory replacement during open and before the next input', async () => {
  const workspace = join(directory, 'workspace')
  const moved = join(directory, 'moved')
  await mkdir(workspace)
  const { id, file, installation, input, owner } = await nativeFixture(workspace)
  const pending = await prepareRuntimeBinding(service, installation, input, account)
  await rename(workspace, moved)
  await symlink(moved, workspace, 'junction')
  await expect(pending!(owner)).rejects.toThrow()
  await rm(workspace)
  await rename(moved, workspace)
  const commit = await prepareRuntimeBinding(service, installation, input, account)
  await commit!(owner)
  const before = await readFile(file, 'utf8')
  await rename(workspace, moved)
  await symlink(moved, workspace, 'junction')
  await expect(service.appendRuntimeMessage(id, owner, { text: 'replaced', uuid: 'late' })).rejects.toThrow()
  await expect(prepareRuntimeBinding(service, installation, {
    ...input, nativeSessionId: owner.nativeSessionId,
  }, account)).rejects.toThrow()
  expect(await readFile(file, 'utf8')).toBe(before)
})

test.each(['race', 'delete', 'write failure', 'replacement'] as const)('the host closes a losing native handle before dispatch on %s', async scenario => {
  const { id, cwd, file, installation, input, owner } = await nativeFixture()
  const driver = createFakeMinimalDriver()
  const closed: string[] = []
  const sent: string[] = []
  const opened = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  function window(sessions: SessionService, name: string) {
    const host = createRuntimeHost({
      prepareSession: (install, request) => prepareRuntimeBinding(sessions, install, request, account),
    })
    host.registerDriver({
      ...driver, engineId: installation.engineId, driverId: installation.driverId,
      async start(context) {
        const connection = await driver.start(context)
        return {
          ...connection,
          async openSession(request) {
            const session = await connection.openSession(request)
            if (name === 'late') {
              opened.resolve()
              await release.promise
            }
            return {
              ...session, ...owner, nativeSessionId: name,
              send(turn) { sent.push(name); return session.send(turn) },
              async close() { closed.push(name); await session.close() },
            }
          },
        }
      },
    })
    async function send() {
      await host.connect({ installation, cwd })
      const runtime = await host.openSession({ ...input, installationId: installation.installationId })
      await sessions.appendRuntimeMessage(id, runtime, { text: 'hello', uuid: name })
      for await (const _event of host.send(id, { text: 'hello', messageUuid: name })) { /* drain */ }
    }
    return { host, send }
  }
  const late = window(service, 'late')
  const other = new SessionService()
  const winner = window(other, 'winner')
  const append = spyOn(service as any, 'appendJsonlEntry')
  try {
    const pending = late.send()
    await Promise.race([opened.promise, pending])
    if (scenario === 'race') {
      await winner.send()
    } else if (scenario === 'delete') {
      await other.deleteSession(id)
    } else if (scenario === 'replacement') {
      const original = await readFile(file)
      await rename(file, file + '.original')
      await writeFile(file, original)
    } else {
      append.mockRejectedValueOnce(new Error('fixture disk failure'))
    }
    release.resolve()
    await expect(pending).rejects.toThrow()
    expect(late.host.hasSession(id)).toBe(false)
    expect(closed).toEqual(['late'])
    expect(sent).toEqual(scenario === 'race' ? ['winner'] : [])
    if (scenario === 'delete') await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    else {
      const saved = (await other.getSessionLaunchInfo(id))!
      expect(saved.executionBinding?.nativeSessionId).toBe(scenario === 'race' ? 'winner' : undefined)
      expect(saved.transcriptMessageCount).toBe(scenario === 'race' ? 1 : 0)
    }
  } finally {
    release.resolve()
    append.mockRestore()
    await Promise.all([late.host.close(), winner.host.close()])
  }
})

test('clearing drops only the native conversation and invalidates both pending opens and late output', async () => {
  const { id, cwd, file, installation, input, owner } = await nativeFixture()
  const stale = await prepareRuntimeBinding(service, installation, input, account)
  await new SessionService().clearSessionTranscript(id, cwd)
  await expect(stale!(owner)).rejects.toThrow()
  const commit = await prepareRuntimeBinding(service, installation, input, account)
  await commit!(owner)
  const binding = (await service.getSessionLaunchInfo(id))!.executionBinding!
  const { nativeSessionId, ...remaining } = binding
  const extension = { keep: 42 }
  await writeFile(file, await readFile(file, 'utf8') + JSON.stringify({
    type: 'session-meta', executionBinding: { ...binding, extension }, extra: extension,
  }) + '\n')
  await service.appendRuntimeMessage(id, owner, { text: 'first', uuid: 'before-clear' })
  const resume = await prepareRuntimeBinding(service, installation, { ...input, nativeSessionId: nativeSessionId! }, account)
  await service.clearSessionTranscript(id, cwd)
  await expect(resume!(owner)).rejects.toThrow()
  await expect(service.appendRuntimeMessage(id, owner, { blocks: [{ type: 'text', text: 'late', uuid: 'late' }] })).rejects.toThrow()
  const cold = new SessionService()
  const cleared = (await cold.getSessionLaunchInfo(id))!
  expect(cleared.executionBinding).toEqual({ ...remaining, extension })
  expect(cleared.runtimeTail).toBeUndefined()
  expect(JSON.parse((await readFile(file, 'utf8')).trim().split('\n').at(-1)!).extra).toEqual(extension)
  const reopen = await prepareRuntimeBinding(cold, installation, input, account)
  const next = { ...owner, nativeSessionId: 'new-thread' }
  await reopen!(next)
  await cold.appendRuntimeMessage(id, next, { text: 'new', uuid: 'new' })
  expect((await cold.getSessionMessages(id)).map(row => row.id)).toEqual(['new'])
})

test('a bound session retains its engine across restart and drops the native conversation on clear', async () => {
  const created = await service.createSession(directory)
  const { sessionId: id, workDir } = created
  const executionBinding = externalBinding(workDir)
  await service.appendSessionMetadata(id, { workDir, executionBinding })
  const cold = new SessionService()
  expect((await cold.getSessionLaunchInfo(id))?.executionBinding).toEqual(executionBinding)
  expect((await cold.getSessionStatusMetadata(id))?.launchInfo.executionBinding).toEqual(executionBinding)
  expect((await cold.getInspectionTranscriptSnapshot(id))?.launchInfo.executionBinding).toEqual(executionBinding)
  expect(await cold.getSessionSummary(id)).not.toHaveProperty('executionBinding')
  await expect(cold.appendSessionMetadata(id, { workDir, cliRuntimeId: 'installed' })).rejects.toThrow(/binding/i)
  await cold.clearSessionTranscript(id, workDir)
  const cleared = (await new SessionService().getSessionLaunchInfo(id))?.executionBinding
  expect(cleared).toMatchObject({ engineId: 'antigravity', installationId: 'system-agy', cwd: workDir })
  expect(cleared).not.toHaveProperty('nativeSessionId')
})

test('external bindings reject workspace changes on both metadata updates and cold reads', async () => {
  const { sessionId: id, workDir } = await service.createSession(directory)
  const executionBinding = externalBinding(workDir)
  await service.appendSessionMetadata(id, { workDir, executionBinding })
  const file = (await service.getSessionLaunchInfo(id))!.filePath
  const before = await readFile(file, 'utf8')
  const other = join(workDir, 'other')
  await expect(service.appendSessionMetadata(id, { workDir: other, permissionMode: 'plan' })).rejects.toThrow(/binding/i)
  await expect(service.appendSessionMetadata(id, {
    workDir: other, executionBinding: { ...executionBinding, cwd: other },
  })).rejects.toThrow(/binding/i)
  expect(await readFile(file, 'utf8')).toBe(before)
  await writeFile(file, before + JSON.stringify({ type: 'session-meta', workDir: other }) + '\n')
  await expect(new SessionService().getSessionLaunchInfo(id)).rejects.toThrow(/binding/i)
})

test('a caller cannot change an in-memory binding by editing its launch snapshot', async () => {
  await writeFile(join(directory, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 0 }))
  resetSettingsCache()
  const { sessionId: id, workDir } = await service.createSession(directory)
  const executionBinding = externalBinding(workDir)
  await service.appendSessionMetadata(id, { workDir, executionBinding })
  const info = await service.getSessionLaunchInfo(id)
  info!.executionBinding!.installationId = 'changed'
  expect((await service.getSessionLaunchInfo(id))?.executionBinding).toEqual(executionBinding)
})

test('concurrent writers cannot replace the installation or the native conversation', async () => {
  const { sessionId: id, workDir } = await service.createSession(directory)
  const executionBinding = externalBinding(workDir)
  const results = await Promise.allSettled([
    service.appendSessionMetadata(id, { workDir, executionBinding }),
    new SessionService().appendSessionMetadata(id, { workDir, executionBinding: { ...executionBinding, installationId: 'different' } }),
  ])
  expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected'])
  await expect(service.appendSessionMetadata(id, { workDir, executionBinding: { ...executionBinding, nativeSessionId: 'other' } })).rejects.toThrow(/binding/i)
  expect((await new SessionService().getSessionLaunchInfo(id))?.executionBinding).toEqual(executionBinding)
})

test('clearing a session during ACP resume invalidates the pending registration', async () => {
  const { sessionId: id } = await service.createSession(directory)
  const installation = {
    installationId: 'local', engineId: 'antigravity', driverId: 'antigravity-acp',
    executablePath: process.execPath, location: { kind: 'local' }, distribution: 'custom', version: null,
  } as const
  const input = { sessionId: id, cwd: directory }
  const session = { nativeSessionId: 'native', accountFingerprint: 'a'.repeat(64) } as RuntimeSession
  const create = await prepareRuntimeBinding(service, installation, input)
  await create!(session)
  const resume = await prepareRuntimeBinding(service, installation, { ...input, nativeSessionId: 'native' })
  await service.clearSessionTranscript(id, directory)
  await expect(resume!(session)).rejects.toThrow(/binding/i)
  expect((await service.getSessionLaunchInfo(id))?.executionBinding?.nativeSessionId).toBeUndefined()
})

test('a future binding prevents rewriting the transcript while its summary stays accessible', async () => {
  const file = await seedLegacySelection()
  const entry = { type: 'session-meta', workDir: directory, executionBinding: { ...externalBinding(directory), schemaVersion: 2 } }
  const before = await readFile(file, 'utf8') + JSON.stringify(entry) + '\n'
  await writeFile(file, before)
  expect((await service.getSessionSummary(sessionId))?.messageCount).toBe(1)
  await expect(service.getSessionLaunchInfo(sessionId)).rejects.toThrow(/binding/i)
  await expect(service.appendSessionMetadata(sessionId, { workDir: directory, permissionMode: 'plan' })).rejects.toThrow(/binding/i)
  await expect(service.clearSessionTranscript(sessionId)).rejects.toThrow(/binding/i)
  expect(await readFile(file, 'utf8')).toBe(before)
})

test('missing provider windows use the default until a saved model matches', async () => {
  const providers = new ProviderService()
  const provider = await providers.addProvider({
    presetId: 'custom', name: 'Fixture', apiKey: 'fixture-key', apiFormat: 'anthropic',
    baseUrl: 'http://127.0.0.1:1',
    models: { main: 'configured', haiku: 'configured', sonnet: 'configured', opus: 'configured' },
  })
  const lookup = spyOn(modelWindows, 'getModelContextWindowFromEnvValue')
  try {
    const window = await service.getSessionModelContextWindow(sessionId, 'unlisted', { runtimeProviderId: provider.id })
    expect(window).toBe(MODEL_CONTEXT_WINDOW_DEFAULT)
    expect(lookup.mock.calls.map(([, raw]) => raw)).toEqual([undefined, undefined])
  } finally {
    lookup.mockRestore()
  }
  await providers.updateProvider(provider.id, { modelContextWindows: { configured: 128_000 } })
  const cold = new SessionService()
  expect(readActiveProviderManagedEnv(directory)).toBeNull()
  expect(await cold.getSessionModelContextWindow(sessionId, 'unlisted', {})).toBe(MODEL_CONTEXT_WINDOW_DEFAULT)
  expect(await cold.getSessionModelContextWindow(sessionId, 'configured', {})).toBe(128_000)
  expect(await cold.getSessionModelContextWindow(sessionId, 'configured', { runtimeProviderId: 'deleted' })).toBe(128_000)
})

async function expectProviderMarker(reader: SessionService, expected: boolean | undefined) {
  const launch = await reader.getSessionLaunchInfo(sessionId)
  const summary = await reader.getSessionSummary(sessionId)
  const listed = (await reader.listSessions()).sessions.find(item => item.id === sessionId)
  const inspection = await reader.getInspectionTranscriptSnapshot(sessionId)
  const status = await reader.getSessionStatusMetadata(sessionId)
  for (const result of [launch, summary, listed, inspection?.launchInfo, status?.launchInfo]) {
    expect(result).toBeDefined()
    expect(result?.runtimePreserveProvider).toBe(expected)
  }
}

test('a protected account revision is local to launch records and follows the same source only', async () => {
  const file = await seedLegacySelection()
  const first = 'a'.repeat(64)
  const second = 'b'.repeat(64)
  const selection = { workDir: directory, runtimeProviderId: 'old-provider', runtimePreserveProvider: true }
  const cold = () => new SessionService().getSessionLaunchInfo(sessionId)
  await service.appendSessionMetadata(sessionId, { ...selection, runtimeAccountRevision: first })
  await service.appendSessionMetadata(sessionId, { workDir: directory, permissionMode: 'plan' })
  await service.appendSessionMetadata(sessionId, { ...selection, runtimeModelId: 'selected' })
  expect((await cold())?.runtimeAccountRevision).toBe(first)
  await service.appendSessionMetadata(sessionId, { ...selection, runtimeAccountRevision: second })
  const once = await readFile(file, 'utf8')
  expect((await cold())?.runtimeAccountRevision).toBe(second)
  await service.appendSessionMetadata(sessionId, { ...selection, runtimeAccountRevision: second })
  expect(await readFile(file, 'utf8')).toBe(once)
  expect(await service.getSessionSummary(sessionId)).not.toHaveProperty('runtimeAccountRevision')
  expect((await service.listSessions()).sessions.find(row => row.id === sessionId)).not.toHaveProperty('runtimeAccountRevision')
  await service.clearSessionTranscript(sessionId, directory)
  expect((await cold())?.runtimeAccountRevision).toBe(second)
  await service.appendSessionMetadata(sessionId, { ...selection, runtimePreserveProvider: false })
  expect((await cold())?.runtimeAccountRevision).toBeUndefined()
  await service.appendSessionMetadata(sessionId, { ...selection, runtimeAccountRevision: first })
  await service.appendSessionMetadata(sessionId, { ...selection, runtimeProviderId: 'new-provider' })
  expect((await cold())?.runtimeAccountRevision).toBeUndefined()
})

test('provider provenance survives v0.7.7 metadata patches, restart and clear independently of disabled modes', async () => {
  const file = await seedLegacySelection()
  const modes = { openAIFastMode: false, claudeFastMode: false, ultracode: false }
  const extension = { keep: ['future', 42] }
  const original = await readFile(file, 'utf8') + JSON.stringify({ type: 'session-meta', ...modes, extension }) + '\n'
  await writeFile(file, original)
  await expectProviderMarker(service, undefined)
  expect(await readFile(file, 'utf8')).toBe(original)

  const mark = { workDir: directory, runtimePreserveProvider: true }
  await service.appendSessionMetadata(sessionId, mark)
  const once = await readFile(file, 'utf8')
  expect(once.startsWith(original)).toBe(true)
  expect(JSON.parse(once.slice(original.length))).toMatchObject({ runtimePreserveProvider: true })
  await service.appendSessionMetadata(sessionId, mark)
  expect(await readFile(file, 'utf8')).toBe(once)
  await service.appendSessionMetadata(sessionId, { workDir: directory, permissionMode: 'plan' })
  await service.appendSessionMetadata(sessionId, { workDir: directory, runtimeModelId: 'updated' })
  await service.appendSessionMetadata(sessionId, {
    workDir: directory, runtimeProviderId: 'old-provider', runtimeModelId: 'updated', effortLevel: 'medium', ...modes,
  })
  await expectProviderMarker(service, true)
  await expectProviderMarker(new SessionService(), true)
  await service.clearSessionTranscript(sessionId, directory)
  await expectProviderMarker(new SessionService(), true)
  const cleared = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  expect(cleared.find(row => row.type === 'session-meta')).toMatchObject({
    ...modes, extension, runtimePreserveProvider: true, runtimeProviderId: 'old-provider',
    runtimeModelId: 'updated', effortLevel: 'medium', permissionMode: 'plan',
  })

  await service.appendSessionMetadata(sessionId, {
    workDir: directory, runtimeProviderId: 'ordinary', runtimeModelId: 'other', runtimePreserveProvider: false,
  })
  await service.appendSessionMetadata(sessionId, { workDir: directory, cliRuntimeId: 'bundled' })
  await expectProviderMarker(new SessionService(), false)
  await service.appendSessionMetadata(sessionId, mark)
  await expectProviderMarker(new SessionService(), true)
  await service.appendSessionMetadata(sessionId, { workDir: directory, runtimePreserveProvider: false })
  await expectProviderMarker(new SessionService(), false)
})

test.each([true, false])('a fresh session retains its protected route until the provider changes (persist %s)', async persist => {
  const policy = spyOn(service, 'shouldPersistSession').mockReturnValue(persist)
  try {
    const { sessionId: id, workDir } = await service.createSession(directory)
    const provider = { runtimeProviderId: 'fixture', runtimePreserveProvider: true, runtimeAccountRevision: 'a'.repeat(64) }
    await service.appendSessionMetadata(id, { workDir, ...provider })
    await service.appendSessionMetadata(id, { workDir, permissionMode: 'plan' })
    const first = await service.getSessionLaunchInfo(id)
    expect(first).toMatchObject({ ...provider, permissionMode: 'plan', transcriptMessageCount: 0 })
    if (persist) expect(await new SessionService().getSessionLaunchInfo(id)).toMatchObject(provider)
    else await expect(readFile(first!.filePath)).rejects.toThrow()
    await service.appendSessionMetadata(id, { workDir, runtimeProviderId: 'fixture', runtimeModelId: 'first' })
    expect((await service.getSessionLaunchInfo(id))?.runtimePreserveProvider).toBe(true)
    await service.appendSessionMetadata(id, { workDir, runtimeProviderId: 'new', runtimeModelId: 'second' })
    expect((await service.getSessionLaunchInfo(id))?.runtimePreserveProvider).toBeUndefined()
    expect((await service.getSessionLaunchInfo(id))?.runtimeAccountRevision).toBeUndefined()
    if (persist) expect((await new SessionService().getSessionLaunchInfo(id))?.runtimePreserveProvider).toBeUndefined()
    else await expect(readFile(first!.filePath)).rejects.toThrow()
  } finally {
    policy.mockRestore()
  }
})

test('old transcripts default Fast off and explicit false replaces true in every metadata reader', async () => {
  const filePath = await seedLegacySelection()
  expect((await service.getSessionLaunchInfo(sessionId))?.openAIFastMode).toBeUndefined()
  await service.appendSessionMetadata(sessionId, {
    workDir: directory, runtimeProviderId: 'openai-official', runtimeModelId: 'future-model', openAIFastMode: true,
  })
  for (const reader of [service, new SessionService()]) {
    expect((await reader.getSessionLaunchInfo(sessionId))?.openAIFastMode).toBe(true)
    expect((await reader.getSessionSummary(sessionId))?.openAIFastMode).toBe(true)
    expect((await reader.listSessions()).sessions.find(item => item.id === sessionId)?.openAIFastMode).toBe(true)
  }
  await service.appendSessionMetadata(sessionId, { workDir: directory, openAIFastMode: false })
  for (const reader of [service, new SessionService()]) {
    expect((await reader.getSessionLaunchInfo(sessionId))?.openAIFastMode).toBe(false)
    expect((await reader.getSessionSummary(sessionId))?.openAIFastMode).toBe(false)
    expect((await reader.listSessions()).sessions.find(item => item.id === sessionId)?.openAIFastMode).toBe(false)
  }
  expect(JSON.parse((await readFile(filePath, 'utf8')).trim().split('\n').at(-1)!).openAIFastMode).toBe(false)
})

test('a complete runtime replacement clears old effort from warm readers and after restart', async () => {
  const filePath = await seedLegacySelection()
  await expectSelection(service, 'old-provider', 'old-model', 'high')
  await service.appendSessionMetadata(sessionId, {
    workDir: directory, runtimeProviderId: 'replacement-provider', runtimeModelId: 'replacement-model',
  })
  await expectSelection(service, 'replacement-provider', 'replacement-model', undefined)
  await expectSelection(new SessionService(), 'replacement-provider', 'replacement-model', undefined)
  const latest = JSON.parse((await readFile(filePath, 'utf8')).trim().split('\n').at(-1)!)
  expect(latest).not.toHaveProperty('effortLevel')
})

test('resetting effort on an unchanged provider and model is persisted exactly once', async () => {
  const filePath = await seedLegacySelection()
  const before = await readFile(filePath, 'utf8')
  const metadata = { workDir: directory, runtimeProviderId: 'old-provider', runtimeModelId: 'old-model' }
  await service.appendSessionMetadata(sessionId, metadata)
  const reset = await readFile(filePath, 'utf8')
  expect(reset).not.toBe(before)
  await expectSelection(new SessionService(), 'old-provider', 'old-model', undefined)
  await service.appendSessionMetadata(sessionId, metadata)
  expect(await readFile(filePath, 'utf8')).toBe(reset)
})

test('ordinary metadata and historical partial runtime updates preserve effort', async () => {
  await seedLegacySelection()
  await service.appendSessionMetadata(sessionId, { workDir: directory, permissionMode: 'plan' })
  await service.appendSessionMetadata(sessionId, { workDir: directory, runtimeModelId: 'legacy-model' })
  await expectSelection(new SessionService(), 'old-provider', 'legacy-model', 'high')
})

test('a complete built-in runtime selection also clears old effort', async () => {
  await seedLegacySelection()
  await service.appendSessionMetadata(sessionId, { workDir: directory, runtimeProviderId: null, runtimeModelId: 'default-model' })
  await expectSelection(new SessionService(), null, 'default-model', undefined)
})

test('memory-only runtime changes clear inherited effort without writing a transcript', async () => {
  await writeFile(join(directory, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 0 }))
  resetSettingsCache()
  const created = await service.createSession(directory)
  await service.appendSessionMetadata(created.sessionId, {
    workDir: directory, runtimeProviderId: 'old-provider', runtimeModelId: 'old-model', effortLevel: 'high',
  })
  await service.appendSessionMetadata(created.sessionId, {
    workDir: directory, runtimeProviderId: 'replacement-provider', runtimeModelId: 'replacement-model',
  })
  const launchInfo = await service.getSessionLaunchInfo(created.sessionId)
  expect(launchInfo?.runtimeModelId).toBe('replacement-model')
  expect(launchInfo?.effortLevel).toBeUndefined()
  await expect(readFile(launchInfo!.filePath)).rejects.toThrow()
})

test('a memory-only runtime replacement overrides old persisted effort without changing history', async () => {
  const filePath = await seedLegacySelection()
  const original = await readFile(filePath, 'utf8')
  await writeFile(join(directory, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 0 }))
  resetSettingsCache()
  await service.appendSessionMetadata(sessionId, {
    workDir: directory, runtimeProviderId: 'replacement-provider', runtimeModelId: 'replacement-model',
  })
  const launchInfo = await service.getSessionLaunchInfo(sessionId)
  expect(launchInfo).toMatchObject({ runtimeProviderId: 'replacement-provider', runtimeModelId: 'replacement-model' })
  expect(launchInfo?.effortLevel).toBeUndefined()
  expect(await readFile(filePath, 'utf8')).toBe(original)
})

test('v0.7.4 CLI runtime pins survive cold readers and transcript clearing without leaking into session lists', async () => {
  const filePath = await seedLegacySelection()
  const records = (await readFile(filePath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  records[0].cliRuntimeId = 'installed'
  records[0].unknownRuntimeField = { keep: true }
  await writeFile(filePath, records.map(record => JSON.stringify(record)).join('\n') + '\n')

  for (const reader of [service, new SessionService()]) {
    expect(await reader.getSessionLaunchInfo(sessionId)).toMatchObject({ cliRuntimeId: 'installed' })
    const listed = (await reader.listSessions()).sessions.find(session => session.id === sessionId)
    expect(listed).toBeDefined()
    expect(Object.hasOwn(listed!, 'cliRuntimeId')).toBe(false)
  }
  // The metadata writer must not append a duplicate just to acknowledge a recovered choice.
  const before = await readFile(filePath, 'utf8')
  const metadata = { workDir: directory, cliRuntimeId: 'installed' as const }
  await service.appendSessionMetadata(sessionId, metadata)
  expect(await readFile(filePath, 'utf8')).toBe(before)
  await service.appendSessionMetadata(sessionId, { workDir: directory, permissionMode: 'plan' })
  expect(await new SessionService().getSessionLaunchInfo(sessionId)).toMatchObject({ cliRuntimeId: 'installed' })
  const migrated = JSON.parse((await readFile(filePath, 'utf8')).trim().split('\n').at(-1)!)
  expect(migrated.executionBinding).toMatchObject({
    schemaVersion: 1, engineId: 'echoflow-agent', driverId: 'legacy-echoflow-runtime',
    installationId: 'installed', cwd: directory, nativeSessionId: sessionId,
  })
  expect(await readFile(filePath, 'utf8')).toContain('unknownRuntimeField')

  await service.clearSessionTranscript(sessionId, directory)
  expect(await new SessionService().getSessionLaunchInfo(sessionId)).toMatchObject({ cliRuntimeId: 'installed' })
})

test('a later legacy CLI selection updates the migrated binding without discarding its extensions', async () => {
  const file = await seedLegacySelection()
  const executionBinding = {
    schemaVersion: 1, driverId: 'legacy-echoflow-runtime', engineId: 'echoflow-agent',
    nativeSessionId: sessionId, installationId: 'bundled', cwd: directory, extension: { keep: true },
  }
  const before = await readFile(file, 'utf8') + [
    { type: 'session-meta', workDir: directory, cliRuntimeId: 'bundled', executionBinding },
    { type: 'session-meta', workDir: directory, cliRuntimeId: 'installed' },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n'
  await writeFile(file, before)
  const expected = { ...executionBinding, installationId: 'installed' }
  const cold = new SessionService()
  for (const info of [await cold.getSessionLaunchInfo(sessionId), (await cold.getSessionStatusMetadata(sessionId))?.launchInfo,
    (await cold.getInspectionTranscriptSnapshot(sessionId))?.launchInfo]) {
    expect(info).toMatchObject({ cliRuntimeId: 'installed', executionBinding: expected })
  }
  expect(await readFile(file, 'utf8')).toBe(before)
  await cold.appendSessionMetadata(sessionId, { workDir: directory, permissionMode: 'plan' })
  expect(JSON.parse((await readFile(file, 'utf8')).trim().split('\n').at(-1)!).executionBinding).toEqual(expected)
})

test('a legacy CLI patch cannot claim an external session or override a future binding', async () => {
  const file = await seedLegacySelection()
  for (const executionBinding of [externalBinding(directory), {
    schemaVersion: 2, driverId: 'legacy-echoflow-runtime', engineId: 'echoflow-agent',
    nativeSessionId: sessionId, installationId: 'bundled', cwd: directory,
  }]) {
    const before = [
      { type: 'session-meta', workDir: directory, executionBinding },
      { type: 'session-meta', workDir: directory, cliRuntimeId: 'installed' },
    ].map(entry => JSON.stringify(entry)).join('\n') + '\n'
    await writeFile(file, before)
    await expect(new SessionService().getSessionLaunchInfo(sessionId)).rejects.toThrow(/binding/i)
    expect(await readFile(file, 'utf8')).toBe(before)
  }
})

test('legacy relative work directories keep the CLI selection until an absolute workspace is known', async () => {
  const file = await seedLegacySelection()
  const before = JSON.stringify({ type: 'session-meta', workDir: '.', cliRuntimeId: 'installed' }) + '\n'
  await writeFile(file, before)
  expect(await service.getSessionLaunchInfo(sessionId)).toMatchObject({ cliRuntimeId: 'installed', workDir: '.' })
  expect(await readFile(file, 'utf8')).toBe(before)
  await service.appendSessionMetadata(sessionId, { workDir: directory, permissionMode: 'plan' })
  expect((await new SessionService().getSessionLaunchInfo(sessionId))?.executionBinding).toMatchObject({
    installationId: 'installed', cwd: directory,
  })
})

test('invalid historical CLI runtime metadata is ignored and the latest valid pin is preserved on restart', async () => {
  const filePath = await seedLegacySelection()
  const entries = ['invalid', 'installed', 'invalid', 'bundled', null].map(cliRuntimeId => ({
    type: 'session-meta', workDir: directory, cliRuntimeId,
  }))
  // Prefixes establish that invalid metadata is never promoted to an executable choice.
  const original = await readFile(filePath, 'utf8')
  for (const [index, expected] of [undefined, 'installed', 'installed', 'bundled', 'bundled'].entries()) {
    await writeFile(filePath, original + entries.slice(0, index + 1).map(entry => JSON.stringify(entry)).join('\n') + '\n')
    const launchInfo = await new SessionService().getSessionLaunchInfo(sessionId)
    if (expected) expect(launchInfo).toMatchObject({ cliRuntimeId: expected })
    else expect(launchInfo).not.toHaveProperty('cliRuntimeId')
  }
})

test.each([
  ['unpinned', undefined, 'installed'],
  ['pinned', 'bundled', 'bundled'],
] as const)('cold launch preserves CLI runtime precedence for a %s worktree conversation before metadata transfer', async (_label, conversationRuntimeId, expectedRuntimeId) => {
  const workDir = join(directory, '.claude', 'worktrees', 'fixture')
  const projectDir = sanitizePath(workDir)
  const transcriptDir = join(directory, 'projects', projectDir)
  const placeholderDir = join(directory, 'projects', sanitizePath(directory))
  await mkdir(transcriptDir, { recursive: true })
  await mkdir(placeholderDir, { recursive: true })
  const filePath = join(transcriptDir, `${sessionId}.jsonl`)
  const placeholderPath = join(placeholderDir, `${sessionId}.jsonl`)
  const conversation = [
    { type: 'session-meta', workDir, ...(conversationRuntimeId ? { cliRuntimeId: conversationRuntimeId } : {}) },
    { type: 'user', uuid: 'worktree-message', cwd: workDir, message: { role: 'user', content: 'Keep this conversation' } },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n'
  const placeholder = JSON.stringify({ type: 'session-meta', workDir: directory, cliRuntimeId: 'installed' }) + '\n'
  await writeFile(filePath, conversation)
  await writeFile(placeholderPath, placeholder)

  const launchInfo = await new SessionService().getSessionLaunchInfo(sessionId)
  expect(launchInfo).toMatchObject({ filePath, projectDir, workDir, transcriptMessageCount: 1 })
  expect(await readFile(filePath, 'utf8')).toBe(conversation)
  expect(await readFile(placeholderPath, 'utf8')).toBe(placeholder)
  expect(launchInfo?.cliRuntimeId).toBe(expectedRuntimeId)
  for (const info of [launchInfo, (await service.getSessionStatusMetadata(sessionId))?.launchInfo,
    (await service.getInspectionTranscriptSnapshot(sessionId))?.launchInfo]) {
    expect(info?.executionBinding).toMatchObject({ installationId: expectedRuntimeId, cwd: workDir, nativeSessionId: sessionId })
  }
})

test('a side conversation clears inherited effort when its runtime selection changes', async () => {
  await seedLegacySelection()
  await service.appendSessionMetadata(sessionId, { workDir: directory, runtimePreserveProvider: true })
  const launchInfo = (await service.getSessionLaunchInfo(sessionId))!
  const sideId = `side-${sessionId}`
  registerSideChat({
    sessionId: sideId, parentSessionId: sessionId, cliSessionId: sessionId,
    resumePath: launchInfo.filePath, resumeAt: 'old-message', launchInfo,
    createdAt: new Date().toISOString(), started: false, closed: false,
  })
  expect((await service.getSessionSummary(sideId))?.runtimePreserveProvider).toBe(true)
  await service.appendSessionMetadata(sideId, {
    workDir: directory, runtimeProviderId: 'replacement-provider', runtimeModelId: 'replacement-model',
  })
  expect((await service.getSessionLaunchInfo(sideId))?.effortLevel).toBeUndefined()
  expect((await service.getSessionLaunchInfo(sideId))?.runtimePreserveProvider).toBeUndefined()
  expect((await service.getSessionLaunchInfo(sessionId))?.runtimePreserveProvider).toBe(true)
})

test.each([false, true])('placeholder cleanup preserves the protected route unless the conversation replaced it (%s)', async replaced => {
  const { sessionId: id } = await service.createSession(directory)
  const protectedRoute = {
    runtimeProviderId: 'account', runtimeModelId: 'selected', runtimePreserveProvider: true, runtimeAccountRevision: 'b'.repeat(64),
  }
  const ordinary = { runtimeProviderId: 'standard', runtimeModelId: 'new', runtimePreserveProvider: false }
  await service.appendSessionMetadata(id, { workDir: directory, ...protectedRoute })
  const workDir = join(directory, 'worktree')
  const target = join(directory, 'projects', sanitizePath(workDir))
  await mkdir(target, { recursive: true })
  const file = join(target, `${id}.jsonl`)
  const original = [
    { type: 'session-meta', workDir, ...(replaced && ordinary), extension: { keep: true } },
    { type: 'user', uuid: 'worktree-message', cwd: workDir, message: { role: 'user', content: 'First turn' } },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n'
  await writeFile(file, original)
  const expected = replaced ? ordinary : protectedRoute
  expect(await new SessionService().getSessionLaunchInfo(id)).toMatchObject(expected)
  await service.appendSessionMetadata(id, { workDir })
  expect(await service.deletePlaceholderSessionFiles(id, workDir)).toBe(1)
  expect((await readFile(file, 'utf8')).startsWith(original)).toBe(true)
  expect(await new SessionService().getSessionLaunchInfo(id)).toMatchObject(expected)
})
