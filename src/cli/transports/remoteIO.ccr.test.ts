import '../../../preload.ts'
import axios from 'axios'
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { createV2ReplTransport } from '../../bridge/replBridgeTransport.js'
import * as cleanup from '../../utils/cleanupRegistry.js'
import * as commands from '../../utils/commandLifecycle.js'
import * as shutdown from '../../utils/gracefulShutdown.js'
import * as proxy from '../../utils/proxy.js'
import { isSessionActivityTrackingActive, sendSessionActivitySignal } from '../../utils/sessionActivity.js'
import * as state from '../../utils/sessionState.js'
import * as storage from '../../utils/sessionStorage.js'
import { withTimeout } from '../../utils/sleep.js'
import { RemoteIO } from '../remoteIO.js'

const session = 'https://example.invalid/sessions/original'
const metadata = { model: 'fixture-model', permission_mode: 'default' }
const env = {
  CLAUDE_CODE_USE_CCR_V2: '1',
  CLAUDE_CODE_ENVIRONMENT_KIND: 'bridge',
  CLAUDE_CODE_WORKER_EPOCH: '7',
  CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'fixture',
  CLAUDE_CODE_REMOTE_SEND_KEEPALIVES: '1',
}

function openWorker() {
  const registration = Promise.withResolvers<number>()
  const restore = Promise.withResolvers<number>()
  const stream = Promise.withResolvers<Response>()
  const upload = Promise.withResolvers<void>()
  const requests: string[] = []
  const events: Array<[string, number, string]> = []
  const http = axios.create({
    adapter: async config => {
      const url = config.url!
      requests.push(config.method + ' ' + url)
      let status = 200
      if (url === session + '/worker') {
        status = await (config.method === 'put' ? registration.promise : restore.promise)
      }
      if (config.method === 'post') {
        const body = JSON.parse(config.data)
        for (const event of body.events) events.push([url, body.worker_epoch, event.payload.type])
        if (url.endsWith('/internal-events')) await upload.promise
      }
      const data = { worker: { external_metadata: metadata } }
      return { config, status, data, headers: {}, statusText: '' }
    },
  })
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const cleanups: Array<() => Promise<void>> = []
  const exit = spyOn(shutdown, 'gracefulShutdown').mockResolvedValue(undefined)
  const fetch = spyOn(globalThis, 'fetch').mockReturnValue(stream.promise)
  const writer = spyOn(storage, 'setInternalEventWriter').mockImplementation(() => {})
  const runCleanup = () => Promise.all(cleanups.map(fn => fn()))
  const spies = [
    exit, fetch, writer, spyOn(proxy, 'createAxiosInstance').mockReturnValue(http),
    spyOn(cleanup, 'registerCleanup').mockImplementation(fn => {
      cleanups.push(fn)
      return () => {}
    }),
    spyOn(commands, 'setCommandLifecycleListener').mockImplementation(() => {}),
    spyOn(state, 'setSessionStateChangedListener').mockImplementation(() => {}),
    spyOn(state, 'setSessionMetadataChangedListener').mockImplementation(() => {}),
    spyOn(storage, 'setInternalEventReader').mockImplementation(() => {}),
  ]
  const io = new RemoteIO(session)
  return {
    io, registration, restore, stream, requests, events, exit, fetch, writer, upload, runCleanup,
    async dispose() {
      try {
        await runCleanup()
        upload.resolve()
        registration.resolve(200)
        restore.resolve(200)
        stream.reject(new Error('fixture closed'))
        await io.restoredWorkerState
      } finally {
        for (const spy of spies) spy.mockRestore()
        for (const [key, value] of previous) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    },
  }
}

let worker: ReturnType<typeof openWorker>
beforeEach(() => { worker = openWorker() })
afterEach(async () => { await worker.dispose() })

test.each(['live', 'cleanup'])('turn finalization waits only for live transcript uploads (%s)', async phase => {
  const { io, registration, restore, events, writer, upload, runCleanup } = worker
  registration.resolve(200)
  restore.resolve(200)
  expect(await io.restoredWorkerState).toStrictEqual(metadata)
  await writer.mock.calls[0]![0]('user', { uuid: 'turn' })
  expect(events).toEqual([[session + '/worker/internal-events', 7, 'user']])
  if (phase === 'cleanup') await runCleanup()
  let flushed = false
  const drain = io.flushInternalEvents().then(() => { flushed = true })
  await Bun.sleep(0)
  if (phase === 'live') expect(flushed).toBe(false)
  upload.resolve()
  await withTimeout(drain, 1500, 'flush stuck after the upload settled')
  expect(flushed).toBe(true)
  expect(events).toEqual([[session + '/worker/internal-events', 7, 'user']])
})

test('RemoteIO restores only after both worker requests and releases a registered sender on close', async () => {
  const { io, registration, restore, requests, events, fetch } = worker
  expect(requests.sort()).toEqual(['get ' + session + '/worker', 'put ' + session + '/worker'])
  expect(fetch.mock.calls[0]?.[0]).toBe(session + '/worker/events/stream')
  let restored = false
  void io.restoredWorkerState.then(() => { restored = true })
  registration.resolve(200)
  await Bun.sleep(0)
  expect(restored).toBe(false)
  expect(isSessionActivityTrackingActive()).toBe(true)
  restore.resolve(200)
  expect(await io.restoredWorkerState).toStrictEqual(metadata)
  sendSessionActivitySignal()
  await Bun.sleep(0)
  expect(events).toEqual([[session + '/worker/events', 7, 'keep_alive']])
  io.close()
  io.close()
  sendSessionActivitySignal()
  await Bun.sleep(0)
  expect(events).toEqual([[session + '/worker/events', 7, 'keep_alive']])
  expect(isSessionActivityTrackingActive()).toBe(false)
})

test.each(['local', 'stream'])('RemoteIO drops a late restore on %s close', async kind => {
  const { io, registration, restore, stream, exit } = worker
  registration.resolve(200)
  await Bun.sleep(0)
  expect(isSessionActivityTrackingActive()).toBe(true)
  if (kind === 'local') io.close()
  else stream.resolve(new Response(null, { status: 403 }))
  expect((await io.structuredInput.next()).done).toBe(true)
  restore.resolve(200)
  expect(await io.restoredWorkerState).toBeNull()
  expect(isSessionActivityTrackingActive()).toBe(false)
  expect(exit).not.toHaveBeenCalled()
})

test.each(['live', 'closed'])('RemoteIO reports a registration failure only for a live worker (%s)', async phase => {
  const { io, registration, restore, exit } = worker
  if (phase === 'closed') io.close()
  registration.resolve(500)
  restore.resolve(200)
  expect(await io.restoredWorkerState).toBeNull()
  expect(exit.mock.calls).toEqual(phase === 'live' ? [[1, 'other']] : [])
  expect(isSessionActivityTrackingActive()).toBe(false)
})

test.each(['pending', 'ready'])('retiring a %s RemoteIO cannot steal the replacement bridge heartbeat', async phase => {
  const { io, registration, restore, events, exit } = worker
  restore.resolve(200)
  if (phase === 'ready') registration.resolve(200)
  await Bun.sleep(0)
  expect(isSessionActivityTrackingActive()).toBe(phase === 'ready')
  if (phase === 'pending') io.close()
  const replacement = 'https://example.invalid/sessions/replacement'
  const bridge = await createV2ReplTransport({
    sessionUrl: replacement, sessionId: 'replacement', epoch: 8,
    ingressToken: 'fixture', getAuthToken: () => 'fixture', outboundOnly: true,
  })
  try {
    const ready = Promise.withResolvers<void>()
    bridge.setOnConnect(() => ready.resolve())
    bridge.connect()
    await ready.promise
    if (phase === 'ready') io.close()
    else registration.resolve(200)
    const oldState = await io.restoredWorkerState
    sendSessionActivitySignal()
    await Bun.sleep(0)
    await bridge.flush()
    expect(events).toEqual([[replacement + '/worker/events', 8, 'keep_alive']])
    expect(oldState).toStrictEqual(phase === 'ready' ? metadata : null)
    expect(exit).not.toHaveBeenCalled()
  } finally {
    bridge.close()
  }
  expect(isSessionActivityTrackingActive()).toBe(false)
})
