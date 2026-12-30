import { mock, spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { writeSync } from 'node:fs'
import * as preconnect from '../../../utils/apiPreconnect.js'
import * as keychain from '../../../utils/secureStorage/keychainPrefetch.js'
import * as mdm from '../../../utils/settings/mdm/rawRead.js'
import type { DirectConnectConfig } from '../../directConnectManager.js'
import type { ServerConfig } from '../../types.js'

const scenario = process.env.DIRECT_CONNECT_FIXTURE
assert.ok(scenario)
const record = (step: string) => writeSync(2, step + '\n')
spyOn(preconnect, 'preconnectAnthropicApi').mockImplementation(() => {})
spyOn(keychain, 'startKeychainPrefetch').mockImplementation(() => {})
spyOn(mdm, 'startMdmRawRead').mockImplementation(() => {})
const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network disabled'))
const connects = ['print', 'print-empty', 'interactive'].includes(scenario)
process.on('exit', () => {
  if (network.mock.calls.length !== (connects ? 1 : 0)) record('unexpected fetch count ' + network.mock.calls.length)
})
process.prependListener('unhandledRejection', error => {
  record('unhandled ' + String(error))
  process.exit(1)
})

if (scenario === 'tty' || scenario === 'interactive') {
  Object.defineProperty(process.stdout, 'isTTY', { value: true })
}
if (scenario === 'tty' || scenario === 'non-tty') {
  spyOn(keychain, 'ensureKeychainPrefetchCompleted').mockImplementation(() => {
    throw new Error('Unexpected ordinary CLI startup')
  })
}

const serverUrl = 'https://direct-connect.invalid'
if (scenario.startsWith('server-')) {
  installServer(scenario.slice('server-'.length))
} else if (scenario === 'sdk') {
  mock.module('../../../cli/print.js', () => ({
    async runHeadless(...args: Parameters<typeof import('../../../cli/print.js').runHeadless>) {
      assert.equal(args[7].sdkUrl, 'ws://sdk.invalid')
      assert.equal(args[7].outputFormat, 'stream-json')
      record('sdk')
      process.exit(0)
    },
  }))
} else if (scenario !== 'missing') {
  let parsed = false
  mock.module('../../parseConnectUrl.js', () => scenario === 'incomplete-parser' ? {} : {
    ...(scenario === 'marked-parser' && { __stubMissing: true }),
    parseConnectUrl(url: string) {
      assert.equal(parsed, false, 'URL parsed twice')
      parsed = true
      if (scenario === 'invalid') throw new Error('Invalid URL ' + url)
      if (scenario === 'invalid-result') return { serverUrl: '', authToken: 123 }
      return { serverUrl, authToken: 'fixture-token' }
    },
  })
  if (scenario === 'incomplete-runner' || scenario === 'marked-runner') {
    mock.module('../../connectHeadless.js', () => scenario === 'incomplete-runner' ? {} : {
      __stubMissing: true, runConnectHeadless() { throw new Error('Unexpected runner') },
    })
  }
}

if (connects) {
  network.mockResolvedValueOnce(Response.json({
    session_id: 'remote-session', ws_url: 'wss://direct-connect.invalid/session', work_dir: '/remote/work',
  }))
  const state = await import('../../../bootstrap/state.js')
  function connected(config: DirectConnectConfig) {
    assert.ok(!process.argv.some(arg => arg.includes('fixture-secret')), 'URL leaked into argv')
    assert.deepEqual(config, {
      serverUrl, authToken: 'fixture-token', sessionId: 'remote-session', wsUrl: 'wss://direct-connect.invalid/session',
    })
    assert.equal(state.getDirectConnectServerUrl(), serverUrl)
    assert.equal(state.getOriginalCwd(), '/remote/work')
    assert.equal(state.getCwdState(), '/remote/work')
    assert.equal(state.getSessionBypassPermissionsMode(), false)
    assert.equal(network.mock.calls.length, 1)
    const [url, init] = network.mock.calls[0]!
    assert.equal(url, serverUrl + '/sessions')
    assert.equal(init?.method, 'POST')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-token')
    const body = JSON.parse(String(init?.body))
    const bypass = body.dangerously_skip_permissions === true
    assert.deepEqual(body, { cwd: process.cwd(), ...(bypass && { dangerously_skip_permissions: true }) })
    record('connected ' + scenario + (bypass ? ' with remote bypass' : ''))
    process.exit(0)
  }
  if (scenario === 'interactive') {
    state.setSessionTrustAccepted(true)
    const { saveGlobalConfig } = await import('../../../utils/config.js')
    saveGlobalConfig(config => ({ ...config, hasCompletedOnboarding: true }))
    const launcher = await import('../../../replLauncher.js')
    spyOn(launcher, 'launchRepl').mockImplementation(async (root, _, props) => {
      root.unmount()
      assert.deepEqual(props.initialTools, [])
      assert.deepEqual(props.mcpClients, [])
      assert.ok(props.directConnectConfig)
      connected(props.directConnectConfig)
    })
  } else {
    mock.module('../../connectHeadless.js', () => ({
      async runConnectHeadless(config: DirectConnectConfig, prompt: string, format: string, interactive: boolean) {
        const expected = scenario === 'print-empty' ? ['', 'text', true] : ['hello', 'json', false]
        assert.deepEqual([prompt, format, interactive], expected)
        connected(config)
      },
    }))
  }
}

function installServer(mode: string) {
  if (mode === 'missing') return
  const unix = mode === 'unix' || mode === 'unix-no-port'
  const destroyed = Promise.withResolvers<void>()
  const interrupt = () => {
    const signal = unix ? 'SIGTERM' : 'SIGINT'
    if (process.platform === 'win32') process.emit(signal, signal)
    else process.kill(process.pid, signal)
  }
  mock.module('../../lockfile.js', () => ({
    async probeRunningServer() {
      record('probe')
      if (mode === 'interrupted-probe') process.emit('SIGINT', 'SIGINT')
      return mode === 'occupied' ? { pid: 27, httpUrl: 'http://127.0.0.1:8080' } : null
    },
    async writeServerLock(lock: { pid: number, port: number, httpUrl: string }) {
      record('lock ' + lock.httpUrl)
      assert.equal(lock.pid, process.pid)
      assert.equal(lock.port, mode === 'unix-no-port' ? 0 : 8080)
      if (mode === 'lock-error') throw new Error('lock failed')
      if (mode === 'publishing') {
        interrupt()
        await destroyed.promise
        record('published')
      } else {
        setImmediate(interrupt)
      }
    },
    async removeServerLock() { record('unlock') },
  }))
  mock.module('../../backends/dangerousBackend.js', () => ({
    DangerousBackend: class { constructor() { record('backend') } },
  }))
  mock.module('../../sessionManager.js', () => ({
    SessionManager: class {
      constructor(_backend: unknown, limits: object) {
        assert.deepEqual(limits, unix
          ? { idleTimeoutMs: 0, maxSessions: 4 }
          : { idleTimeoutMs: 600000, maxSessions: 32 })
      }
      async destroyAll() {
        record('destroy')
        destroyed.resolve()
      }
    },
  }))
  mock.module('../../serverLog.js', () => ({ createServerLogger: () => ({}) }))
  mock.module('../../serverBanner.js', () => ({
    printBanner(config: ServerConfig, token: string, port: number) {
      assert.equal(token, config.authToken)
      record('banner ' + port)
    },
  }))
  mock.module('../../server.js', () => mode === 'incomplete' ? {} : {
    ...(mode === 'marked' && { __stubMissing: true }),
    startServer(config: ServerConfig) {
      record('listen ' + config.host)
      if (mode === 'listen-error') throw new Error('listen failed')
      if (unix) {
        assert.equal(config.authToken, 'fixture-secret')
        assert.equal(config.workspace, '/fixture/work')
      } else {
        assert.match(config.authToken, /^sk-ant-cc-[\w-]{22}$/)
      }
      let port: number | undefined = 8080
      if (mode === 'missing-port' || mode === 'unix-no-port') port = undefined
      if (mode === 'zero-port') port = 0
      return { port, stop(force: boolean) { record('stop ' + force) } }
    },
  })
}
