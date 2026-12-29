import '../../preload.ts'
import axios from 'axios'
import { feature } from 'bun:bundle'
import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import type { StdoutMessage } from '../entrypoints/sdk/controlTypes.js'
import { withTimeout } from '../utils/sleep.js'
import * as pointer from './bridgePointer.js'
import { initBridgeCore } from './replBridge.js'
import * as device from './trustedDevice.js'
import type { WorkResponse } from './types.js'

test('remote control preflight, session lifetime and worker label use the verified app state', () => {
  // The two feature flags are folded at load time. Only this offline fixture
  // needs those branches, including when the assistant entitlement is denied.
  const sandbox = mkdtempSync(join(tmpdir(), 'bridge-mode-'))
  try {
    const child = Bun.spawnSync([
      process.execPath, '--no-env-file', '--no-install', '--preload', './preload.ts',
      '--feature=BRIDGE_MODE', '--feature=KAIROS', './tests/fixtures/replBridge.tsx',
    ], {
      cwd: join(import.meta.dir, '../..'),
      env: createSandboxedTestEnvironment(sandbox),
      timeout: 12_000,
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
  } finally {
    removeTestSandbox(sandbox, 'bridge-mode')
  }
}, 15_000)

test('initBridgeCore answers hook initialization and session policy denials on the dispatched session', async () => {
  const baseUrl = 'https://bridge.invalid'
  const sessionId = 'session_fixture'
  const work: WorkResponse = {
    id: 'job', type: 'work', environment_id: 'env', state: 'assigned',
    created_at: '2026-01-01T00:00:00Z',
    // Work can carry the infrastructure tag while replies belong to the client session.
    data: { type: 'session', id: 'cse_fixture' },
    secret: Buffer.from(JSON.stringify({
      version: 1, api_base_url: baseUrl, session_ingress_token: 'fixture',
    })).toString('base64url'),
  }
  const lifecycle: string[] = []
  const modes: string[] = []
  const events: StdoutMessage[] = []
  const planReply = Promise.withResolvers<void>()
  const result = Promise.withResolvers<void>()
  const socket = Promise.withResolvers<EventTarget>()
  class Ingress extends EventTarget {
    constructor() {
      super()
      socket.resolve(this)
    }
    close() {
      lifecycle.push('close')
    }
  }

  const originalSocket = globalThis.WebSocket
  const originalAdapter = axios.defaults.adapter
  const env = {
    CLAUDE_BRIDGE_USE_CCR_V2: process.env.CLAUDE_BRIDGE_USE_CCR_V2,
    CLAUDE_CODE_SESSION_ACCESS_TOKEN: process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN,
  }
  const write = spyOn(pointer, 'writeBridgePointer').mockResolvedValue(undefined)
  const clear = spyOn(pointer, 'clearBridgePointer').mockResolvedValue(undefined)
  const trusted = spyOn(device, 'getTrustedDeviceToken').mockReturnValue(undefined)
  try {
    process.env.CLAUDE_BRIDGE_USE_CCR_V2 = '0'
    globalThis.WebSocket = Ingress as unknown as typeof WebSocket
    let dispatched = false
    axios.defaults.adapter = async config => {
      const route = config.method + ' ' + new URL(config.url!).pathname
      let data: unknown = {}
      if (route === 'post /v1/environments/bridge') {
        data = { environment_id: 'env', environment_secret: 'local' }
      } else if (route === 'get /v1/environments/env/work/poll') {
        data = dispatched ? null : work
        dispatched = true
      } else if (route === 'post /v1/session_ingress/session/cse_fixture/events') {
        const batch: StdoutMessage[] = JSON.parse(config.data).events
        for (const event of batch) {
          events.push(event)
          if (event.type === 'result') result.resolve()
          if (event.type === 'control_response' && event.response.request_id === 'plan-id') {
            planReply.resolve()
          }
        }
      } else {
        lifecycle.push(route)
      }
      return { config, status: 200, headers: {}, data, statusText: 'OK' }
    }

    const bridge = await initBridgeCore({
      dir: '/fixture', machineName: 'fixture', branch: 'main', gitRepoUrl: null,
      title: 'REPL', baseUrl, sessionIngressUrl: baseUrl, workerType: 'claude_code',
      getAccessToken: () => 'local',
      createSession: async () => sessionId,
      archiveSession: async id => { lifecycle.push('archive ' + id) },
      onStateChange: state => lifecycle.push(state),
      onSetPermissionMode(mode) {
        modes.push(mode)
        return { ok: false, error: 'Session forbids ' + mode }
      },
    })
    if (!bridge) throw new Error('Bridge registration failed')
    try {
      const ingress = await withTimeout(socket.promise, 2000, 'Work was not dispatched')
      ingress.dispatchEvent(new Event('open'))
      const send = (frame: object) => ingress.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ type: 'control_request', ...frame }),
      }))
      send({
        requestId: 'init-legacy',
        request: {
          subtype: 'initialize',
          hooks: { PreToolUse: [{ matcher: 'Read', hookCallbackIds: ['review'] }] },
        },
      })
      send({ requestId: 'auto-id', request: { subtype: 'set_permission_mode', mode: 'auto' } })
      send({ request_id: 'plan-id', request: { subtype: 'set_permission_mode', mode: 'plan' } })
      await withTimeout(planReply.promise, 2000, 'No policy reply on the live session')
    } finally {
      await bridge.teardown()
    }

    await withTimeout(result.promise, 2000, 'Missing final session result')
    expect(clear.mock.calls).toEqual([['/fixture']])
    expect(lifecycle).toEqual([
      'ready', 'post /v1/environments/env/work/job/ack', 'connected',
      'post /v1/environments/env/work/job/stop', 'archive session_fixture', 'close',
      'delete /v1/environments/bridge/env',
    ])
    const denial = (request_id: string, error: string) => ({
      type: 'control_response', session_id: sessionId,
      response: { subtype: 'error', request_id, error },
    })
    expect(events).toEqual([
      {
        type: 'control_response', session_id: sessionId,
        response: {
          subtype: 'success', request_id: 'init-legacy',
          response: {
            commands: [], agents: [], output_style: 'normal', available_output_styles: ['normal'],
            models: [], account: {}, pid: process.pid,
          },
        },
      },
      ...(feature('TRANSCRIPT_CLASSIFIER') ? [denial('auto-id', 'Session forbids auto')] : []),
      denial('plan-id', 'Session forbids plan'),
      expect.objectContaining({ type: 'result', session_id: sessionId, subtype: 'success', is_error: false }),
    ])
    expect(modes).toEqual(feature('TRANSCRIPT_CLASSIFIER') ? ['auto', 'plan'] : ['plan'])
  } finally {
    axios.defaults.adapter = originalAdapter
    globalThis.WebSocket = originalSocket
    trusted.mockRestore()
    clear.mockRestore()
    write.mockRestore()
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
