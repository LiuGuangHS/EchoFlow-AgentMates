import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { getEchoFlowInternalDir } from '../../utils/echoFlowConfigRoot.js'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { getPowerActivitySnapshot } from './powerActivityRuntime.js'
import {
  configureSessionCollaborationHost, getSessionCollaborationService, hasSessionCollaborationPowerActivity,
  readSessionCompletionStates,
} from './sessionCollaborationHost.js'
import { SessionCollaborationService } from './sessionCollaborationService.js'
import { sessionService } from './sessionService.js'

let directory: string
let statePath: string
let previousConfig: string | undefined
let dispose: (() => void) | undefined

function state(revision = 5) {
  return {
    version: 1, revision, stopEpochs: { root: 2 }, extension: 'keep',
    members: {
      root: { sessionId: 'root', rootSessionId: 'root', parentSessionId: null, stopped: true, state: 'stopped' },
      peer: { sessionId: 'peer', rootSessionId: 'root', parentSessionId: 'root', stopped: false, state: 'running' },
    },
    messages: [
      { id: 'in-flight', status: 'accepted', deliveryStarted: true },
      { id: 'unknown', status: 'accepted', deliveryOutcome: 'unknown' },
      { id: 'done', status: 'consumed' },
    ].map(message => ({
      ...message, sourceSessionId: 'root', targetSessionId: 'peer', kind: 'message',
      content: message.id, revision, createdAt: '2026-10-24T00:00:00Z',
    })),
  }
}

const eio = () => Object.assign(new Error('fixture EIO'), { code: 'EIO' })
const read = () => fs.readFile(statePath, 'utf8')
const save = (value: unknown) => fs.writeFile(statePath, JSON.stringify(value))

beforeEach(async () => {
  directory = await fs.mkdtemp(join(tmpdir(), 'collaboration-recovery-'))
  previousConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  statePath = join(getEchoFlowInternalDir(directory), 'session-collaboration', 'state.json')
  await fs.mkdir(dirname(statePath), { recursive: true })
  await save(state())
})

afterEach(async () => {
  await migrationMaintenance.drain()
  dispose?.()
  dispose = undefined
  migrationMaintenance.resetForTests()
  mock.restore()
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  await fs.rm(directory, { recursive: true, force: true })
})

function startHost() {
  dispose = configureSessionCollaborationHost('127.0.0.1', 1234)
}

function createService(start: () => Promise<void>, exists = async () => true) {
  return new SessionCollaborationService({
    statePath,
    sessions: { list: async () => [], read: async () => [], exists, create: async () => ({ sessionId: 'unused' }) },
    runtime: { start, enqueue: start, stop: async () => {} },
  })
}

test('a service retries a failed first read on the same instance without dispatch', async () => {
  const start = mock(async () => {})
  const original = await read()
  const disk = spyOn(fs, 'readFile').mockRejectedValueOnce(eio())
  const service = createService(start)
  await expect(service.status()).rejects.toMatchObject({ code: 'EIO' })
  const [snapshot, completions] = await Promise.all([service.status(), service.listCompletionStates()])
  expect(disk.mock.calls.filter(([path]) => path === statePath)).toHaveLength(2)
  expect(snapshot.revision).toBe(5)
  expect(completions).toContainEqual({ id: 'root', state: 'stopped' })
  expect(await read()).toBe(original)
  expect(start).not.toHaveBeenCalled()
})

test.each(['rename', 'authority check'])('a service retry after failed %s honors newer receipts and Stop', async phase => {
  const start = mock(async () => {})
  const exists = mock(async () => true)
  if (phase === 'authority check') {
    await save({ ...state(), batches: { review: { state: 'review', callerSessionId: 'root', stopEpoch: 2 } } })
    exists.mockRejectedValueOnce(eio())
  } else {
    spyOn(fs, 'rename').mockRejectedValueOnce(eio())
  }
  const service = createService(start, exists)
  await expect(service.recover()).rejects.toMatchObject({ code: 'EIO' })
  const latest = state(7)
  const newer = {
    ...latest,
    messages: latest.messages.map(message => ({
      ...message, status: 'consumed', deliveryStarted: undefined, deliveryOutcome: undefined,
    })),
  }
  newer.members.peer.stopped = true
  newer.members.peer.state = 'stopped'
  await save(newer)
  const before = await read()
  await service.recover()
  expect(await read()).toBe(before)
  expect((await service.status()).revision).toBe(7)
  expect(start).not.toHaveBeenCalled()
})

test('startup EIO retries read-only inspection, then normal concurrent access recovers once', async () => {
  const original = await read()
  const recover = spyOn(SessionCollaborationService.prototype, 'recover')
  const log = spyOn(console, 'error').mockImplementation(() => {})
  spyOn(fs, 'readFile').mockRejectedValueOnce(eio())
  startHost()
  const failed = await Promise.allSettled([getSessionCollaborationService(), readSessionCompletionStates()])
  expect(failed.map(item => item.status)).toEqual(['rejected', 'rejected'])
  expect(log).toHaveBeenCalledTimes(1)
  expect(hasSessionCollaborationPowerActivity()).toBe(true)
  expect((await getPowerActivitySnapshot()).busy).toBe(true)
  expect(recover).not.toHaveBeenCalled()
  expect(await readSessionCompletionStates()).toContainEqual({ id: 'peer', state: 'running' })
  expect(await read()).toBe(original)
  expect(recover).not.toHaveBeenCalled()
  const [first, second] = await Promise.all([getSessionCollaborationService(), getSessionCollaborationService()])
  expect(second).toBe(first)
  expect(recover).toHaveBeenCalledTimes(1)
  expect((await first.status(['peer'])).members[0]?.stopped).toBe(true)
  expect((await getPowerActivitySnapshot()).busy).toBe(false)
})

test('a failed review authority check reloads the file and retains genuine pending decisions', async () => {
  const saved = state()
  saved.members.root.stopped = false
  saved.members.root.state = 'completed'
  await save({ ...saved, batches: { review: { state: 'review', callerSessionId: 'root', stopEpoch: 2 } } })
  spyOn(console, 'error').mockImplementation(() => {})
  const exists = spyOn(sessionService, 'hasSessionStrict').mockRejectedValueOnce(eio()).mockResolvedValue(true)
  startHost()
  await expect(getSessionCollaborationService()).rejects.toMatchObject({ code: 'EIO' })
  expect(hasSessionCollaborationPowerActivity()).toBe(true)
  const updated = { ...JSON.parse(await read()), revision: 8, extension: 'newer' }
  await save(updated)
  migrationMaintenance.beginValidation()
  const service = await getSessionCollaborationService()
  expect((await service.status()).revision).toBe(8)
  expect(await read()).toBe(JSON.stringify(updated))
  expect(exists).toHaveBeenCalledTimes(2)
  migrationMaintenance.activateValidation()
  expect(await getSessionCollaborationService()).toBe(service)
  expect(JSON.parse(await read()).extension).toBe('newer')
  expect((await getPowerActivitySnapshot()).busy).toBe(true)
})

test.each(['before', 'after'])('EIO %s recovery rename rechecks durable delivery and Stop without replay', async phase => {
  const handler = await import('../ws/handler.js')
  const { conversationService } = await import('./conversationService.js')
  const submit = spyOn(handler, 'submitSessionTurn').mockRejectedValue(new Error('unexpected launch'))
  const enqueue = spyOn(conversationService, 'requestControl').mockRejectedValue(new Error('unexpected enqueue'))
  const recover = spyOn(SessionCollaborationService.prototype, 'recover')
  startHost()
  await readSessionCompletionStates()
  const rename = fs.rename
  spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
    if (phase === 'after') await rename(from, to)
    throw eio()
  })
  const attempts = await Promise.allSettled([getSessionCollaborationService(), getSessionCollaborationService()])
  expect(attempts.map(item => item.status)).toEqual(['rejected', 'rejected'])
  expect(recover).toHaveBeenCalledTimes(1)
  expect(hasSessionCollaborationPowerActivity()).toBe(true)
  const durable = JSON.parse(await read())
  expect(durable.revision).toBe(phase === 'after' ? 6 : 5)
  expect(await fs.readdir(dirname(statePath))).toEqual(['state.json'])
  // A consumed receipt can be durable even if the previous writer saw EIO.
  durable.revision++
  durable.messages[0].status = 'consumed'
  delete durable.messages[0].deliveryStarted
  delete durable.messages[0].deliveryOutcome
  delete durable.messages[0].error
  delete durable.messages[0].errorCode
  durable.extension = 'newer'
  await save(durable)
  const [service, other] = await Promise.all([getSessionCollaborationService(), getSessionCollaborationService()])
  expect(other).toBe(service)
  expect(await getSessionCollaborationService()).toBe(service)
  expect(recover).toHaveBeenCalledTimes(2)
  const final = JSON.parse(await read())
  expect(final.extension).toBe('newer')
  expect(final.revision).toBe(durable.revision + (phase === 'before' ? 1 : 0))
  expect(final.stopEpochs).toEqual({ root: 2 })
  expect(final.members.root.stopped).toBe(true)
  expect(final.members.peer.stopped).toBe(true)
  expect(final.messages[0].status).toBe('consumed')
  expect(final.messages[1]).toMatchObject({ status: 'accepted', deliveryOutcome: 'unknown' })
  expect(service.canDeliver('unknown')).toBe(false)
  expect((await getPowerActivitySnapshot()).busy).toBe(false)
  await service.resume('peer')
  dispose?.()
  startHost()
  const restarted = await getSessionCollaborationService()
  expect((await restarted.status()).messages[1]).toMatchObject({ status: 'accepted', deliveryOutcome: 'unknown' })
  await restarted.resume('peer')
  expect(submit).not.toHaveBeenCalled()
  expect(enqueue).not.toHaveBeenCalled()
})

test('an access overlapping recovery failure cannot use the previous successful read', async () => {
  const pending = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const recover = spyOn(SessionCollaborationService.prototype, 'recover').mockImplementationOnce(() => {
    started.resolve()
    return pending.promise
  })
  startHost()
  const first = getSessionCollaborationService()
  await started.promise
  await fs.writeFile(statePath, '{broken')
  pending.reject(eio())
  const results = await Promise.allSettled([first, getSessionCollaborationService(), readSessionCompletionStates()])
  expect(results.map(item => item.status)).toEqual(['rejected', 'rejected', 'rejected'])
  expect(await read()).toBe('{broken')
  expect(recover).toHaveBeenCalledTimes(1)
  expect(hasSessionCollaborationPowerActivity()).toBe(true)
  await save(state())
  await getSessionCollaborationService()
  expect((await getPowerActivitySnapshot()).busy).toBe(false)
})

test.each(['load', 'write'])('a disposed host delayed during %s cannot overwrite its replacement’s receipt', async phase => {
  const release = Promise.withResolvers<void>()
  const loaded = Promise.withResolvers<void>()
  if (phase === 'load') {
    const load = SessionCollaborationService.prototype.loadForPowerActivity
    spyOn(SessionCollaborationService.prototype, 'loadForPowerActivity')
      .mockImplementationOnce(async function (this: SessionCollaborationService, ...args) {
        await load.apply(this, args)
        loaded.resolve()
        await release.promise
      })
  } else {
    const write = fs.writeFile
    spyOn(fs, 'writeFile').mockImplementationOnce(async (path, data, options) => {
      await write(path, data, options)
      loaded.resolve()
      await release.promise
    })
  }
  startHost()
  const stale = getSessionCollaborationService()
  try {
    await loaded.promise
    dispose?.()
    startHost()
    const active = await getSessionCollaborationService()
    await active.onMessageConsumed('in-flight', 'peer')
    const before = await read()
    release.resolve()
    await expect(stale).rejects.toThrow()
    expect(await read()).toBe(before)
    expect(await fs.readdir(dirname(statePath))).toEqual(['state.json'])
    expect((await getPowerActivitySnapshot()).busy).toBe(false)
  } finally {
    release.resolve()
    await Promise.allSettled([stale])
  }
})

test('recovery failure cannot authorize a missing, corrupt, future or older replacement', async () => {
  const recover = spyOn(SessionCollaborationService.prototype, 'recover').mockRejectedValueOnce(eio())
  startHost()
  await expect(getSessionCollaborationService()).rejects.toMatchObject({ code: 'EIO' })
  await fs.rm(statePath)
  await expect(getSessionCollaborationService()).rejects.toMatchObject({ code: 'ENOENT' })
  for (const invalid of ['{broken', JSON.stringify({ ...state(), version: 2 }), JSON.stringify(state(4))]) {
    await fs.writeFile(statePath, invalid)
    await expect(getSessionCollaborationService()).rejects.toThrow()
    expect(await read()).toBe(invalid)
    expect(hasSessionCollaborationPowerActivity()).toBe(true)
  }
  expect(recover).toHaveBeenCalledTimes(1)
  await save(state())
  const service = await getSessionCollaborationService()
  expect(recover).toHaveBeenCalledTimes(2)
  expect((await service.status()).messages[0]).toMatchObject({ status: 'accepted', deliveryOutcome: 'unknown' })
  expect((await getPowerActivitySnapshot()).busy).toBe(false)
})
