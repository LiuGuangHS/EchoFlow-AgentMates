import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { buildClaudeCliArgs, resolveClaudeCliLauncher } from '../utils/desktopBundledCli.js'
import { RemoteIO } from './remoteIO.js'
import * as transports from './transports/transportUtils.js'
import { WebSocketTransport } from './transports/WebSocketTransport.js'

const sidecar = join(import.meta.dir, 'libagentmates-sidecar.so')
const sessionId = crypto.randomUUID()
const token = crypto.randomUUID()
const sdk = `ws://127.0.0.1:42315/sdk/${sessionId}?token=${token}`
const fixture = {
  ECHOFLOW_MOBILE_INSTANCE: crypto.randomUUID(),
  ECHOFLOW_LOCAL_ACCESS_TOKEN: 'mobile-process',
  ECHOFLOW_DESKTOP_SERVER_URL: 'http://127.0.0.1:42315',
  ECHOFLOW_SESSION_ID: sessionId,
  ECHOFLOW_SESSION_COLLABORATION_TOKEN: token,
  SERVER_AUTH_REQUIRED: '0',
  CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'ordinary-ingress',
  CLAUDE_CODE_USE_CCR_V2: '0',
  CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2: '0',
  https_proxy: 'http://127.0.0.1:9',
  no_proxy: '127.0.0.1',
}
const original = { ...process.env }
const execPath = process.execPath
const embedded = Bun.embeddedFiles

beforeEach(() => {
  Object.assign(process.env, fixture)
  process.execPath = sidecar
  Object.assign(Bun, { embeddedFiles: [new Blob(['compiled fixture'])] })
})

afterEach(() => {
  process.execPath = execPath
  Object.assign(Bun, { embeddedFiles: embedded })
  for (const key of Object.keys(fixture)) {
    if (original[key] === undefined) delete process.env[key]
    else process.env[key] = original[key]
  }
})

test('only the running compiled mobile sidecar with a valid instance can relaunch itself', () => {
  expect(buildClaudeCliArgs(resolveClaudeCliLauncher()!, ['--print'], '/app')).toEqual([
    sidecar, 'cli', '--app-root', '/app', '--print',
  ])
  process.execPath = sidecar + '.bak'
  expect(resolveClaudeCliLauncher()).toBeNull()
  expect(resolveClaudeCliLauncher({ execPath: sidecar })).toBeNull()
  process.execPath = sidecar
  Object.assign(Bun, { embeddedFiles: [] })
  expect(resolveClaudeCliLauncher()).toBeNull()
  Object.assign(Bun, { embeddedFiles: [new Blob(['fixture'])] })
  process.env.ECHOFLOW_MOBILE_INSTANCE = 'invalid'
  expect(resolveClaudeCliLauncher()).toBeNull()
  delete process.env.ECHOFLOW_MOBILE_INSTANCE
  expect(resolveClaudeCliLauncher()).toBeNull()
})

test('desktop launcher and plain binaries keep their arguments with a mobile environment variable', () => {
  process.execPath = join(import.meta.dir, 'agentmates-sidecar-linux')
  expect(buildClaudeCliArgs(resolveClaudeCliLauncher()!, ['--print'], '/app')).toEqual([
    process.execPath, 'cli', '--app-root', '/app', '--print',
  ])
  expect(buildClaudeCliArgs(resolveClaudeCliLauncher({ cliPath: 'other' })!, ['--print'], '/app'))
    .toEqual(['other', '--print'])
})

test('RemoteIO authenticates the assigned mobile SDK on connect and reconnect only', () => {
  const transport = spyOn(transports, 'getTransportForUrl')
  const connect = spyOn(WebSocketTransport.prototype, 'connect').mockResolvedValue(undefined)
  try {
    for (const mobile of [true, false]) {
      process.execPath = mobile ? sidecar : execPath
      const io = new RemoteIO(sdk)
      try {
        const [, headers, , refresh] = transport.mock.calls.at(-1)!
        const expected = mobile ? 'Bearer mobile-process' : 'Bearer ordinary-ingress'
        expect(headers?.Authorization).toBe(expected)
        expect(refresh?.().Authorization).toBe(expected)
      } finally {
        io.close()
      }
    }
  } finally {
    connect.mockRestore()
    transport.mockRestore()
  }
})

test('standalone RemoteIO authenticates only its assigned direct loopback SDK connection', () => {
  process.execPath = execPath
  delete process.env.ECHOFLOW_MOBILE_INSTANCE
  process.env.SERVER_AUTH_REQUIRED = '1'
  process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'standalone-process'
  const transport = spyOn(transports, 'getTransportForUrl')
  const connect = spyOn(WebSocketTransport.prototype, 'connect').mockResolvedValue(undefined)
  function check(target: string, expected: string) {
    const io = new RemoteIO(target)
    try {
      const [, headers, , refresh] = transport.mock.calls.at(-1)!
      expect(headers?.Authorization).toBe(`Bearer ${expected}`)
      process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN = 'refreshed-ingress'
      expect(refresh?.().Authorization).toBe(expected === 'ordinary-ingress'
        ? 'Bearer refreshed-ingress' : 'Bearer standalone-process')
    } finally {
      process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN = fixture.CLAUDE_CODE_SESSION_ACCESS_TOKEN
      io.close()
    }
  }
  try {
    check(sdk, 'standalone-process')
    for (const other of [
      sdk.replace('42315', '42316'), sdk.replace(sessionId, 'other'), sdk.replace(token, 'other'),
      sdk.replace('/sdk/', '/other/../sdk/'), sdk + '&token=duplicate', sdk.replace('ws:', 'wss:'),
      sdk.replace('127.', 'user@127.'), sdk + '#fragment', sdk.split('?')[0]!,
    ]) check(other, 'ordinary-ingress')
    process.env.no_proxy = 'example.invalid'
    check(sdk, 'ordinary-ingress')
    for (const host of ['127.0.1.1', '127.example.invalid', 'other.invalid']) {
      process.env.no_proxy = host
      process.env.ECHOFLOW_DESKTOP_SERVER_URL = `http://${host}:42315`
      check(sdk.replace('127.0.0.1', host), host === '127.0.1.1' ? 'standalone-process' : 'ordinary-ingress')
    }
    Object.assign(process.env, fixture, { SERVER_AUTH_REQUIRED: '1', ECHOFLOW_LOCAL_ACCESS_TOKEN: '' })
    check(sdk, 'ordinary-ingress')
    // A compiled phone without a launch identity cannot act as a standalone CLI.
    process.execPath = sidecar
    process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = fixture.ECHOFLOW_LOCAL_ACCESS_TOKEN
    delete process.env.ECHOFLOW_MOBILE_INSTANCE
    check(sdk, 'ordinary-ingress')
  } finally {
    connect.mockRestore()
    transport.mockRestore()
  }
})

test('a change in proxy settings cannot redirect a reconnect with the process bearer', async () => {
  process.execPath = execPath
  process.env.SERVER_AUTH_REQUIRED = '1'
  process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN = 'standalone-process'
  const originalSocket = globalThis.WebSocket
  const sockets: Socket[] = []
  class Socket extends EventTarget {
    constructor(_url: string, readonly options: { proxy?: string, headers: Record<string, string> }) {
      super()
      sockets.push(this)
    }
    close() {}
  }
  const transport = spyOn(transports, 'getTransportForUrl')
  globalThis.WebSocket = Socket as unknown as typeof WebSocket
  try {
    const io = new RemoteIO(sdk)
    try {
      const assigned = transport.mock.results.at(-1)!.value as WebSocketTransport
      sockets[0]!.dispatchEvent(new Event('open'))
      process.env.no_proxy = 'example.invalid'
      sockets[0]!.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }))
      await assigned.connect()
      expect(sockets).toHaveLength(2)
      expect(sockets[1]?.options.headers.Authorization).toBe('Bearer standalone-process')
      expect(sockets[1]?.options.proxy).toBeUndefined()
    } finally {
      io.close()
    }
  } finally {
    globalThis.WebSocket = originalSocket
    transport.mockRestore()
  }
})

test('mobile RemoteIO rejects foreign and ambiguous SDK targets before connecting', () => {
  const transport = spyOn(transports, 'getTransportForUrl').mockImplementation(() => {
    throw new Error('Unexpected transport')
  })
  try {
    for (const target of [
      sdk.replace('127.0.0.1', 'other.invalid'), sdk.replace('127.0.0.1', 'localhost'),
      sdk.replace('42315', '42316'), sdk.replace('ws:', 'wss:'), sdk.replace('127.', 'user@127.'),
      sdk.replace('/sdk/', '/extra/../sdk/'), sdk.replace(sessionId, 'other'), sdk.replace(token, 'other'),
      sdk + '&token=duplicate', sdk + '#fragment', sdk.split('?')[0]!,
    ]) {
      expect(() => new RemoteIO(target)).toThrow('Invalid mobile SDK connection')
    }
    process.env.ECHOFLOW_DESKTOP_SERVER_URL = 'http://other.invalid:42315'
    expect(() => new RemoteIO(sdk.replace('127.0.0.1', 'other.invalid'))).toThrow('Invalid mobile SDK connection')
    for (const override of [
      { no_proxy: 'example.invalid' }, { CLAUDE_CODE_USE_CCR_V2: '1' },
      { CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2: '1' }, { ECHOFLOW_LOCAL_ACCESS_TOKEN: '' },
    ]) {
      Object.assign(process.env, fixture, override)
      expect(() => new RemoteIO(sdk)).toThrow('Invalid mobile SDK connection')
    }
    expect(transport).not.toHaveBeenCalled()
  } finally {
    transport.mockRestore()
  }
})
