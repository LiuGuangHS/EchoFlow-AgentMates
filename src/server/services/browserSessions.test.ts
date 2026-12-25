import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserSessions } from './browserSessions.js'
import { ManagedSettingsService } from './managedSettingsService.js'

const original = process.env.CLAUDE_CONFIG_DIR
const settings = new ManagedSettingsService()
let directory: string
let browsers: BrowserSessions

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'browser-settings-'))
  process.env.CLAUDE_CONFIG_DIR = directory
  browsers = new BrowserSessions(() => {}, {
    builtin: async () => ({
      tabId: 'page', closed: new AbortController().signal, dispose() {},
      async run(action) {
        return { documentId: 1, url: 'https://example.test/', ...(action.action === 'screenshot' && { image: 'YWJj' }) }
      },
    }),
  })
})

afterEach(async () => {
  try { await browsers.close() } finally {
    if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = original
    await rm(directory, { recursive: true, force: true })
  }
})

async function enable() {
  await browsers.configure({ enabled: true, driver: 'builtin', confirmed: true, revision: 0 })
}

test('pins a host product across restarts and revokes the previous turn and device grants on switch', async () => {
  const chrome = { id: 'chrome', executable: join(directory, 'private-chrome') } as const
  const edge = { id: 'edge', executable: join(directory, 'private-edge') } as const
  const installed = [chrome, edge]
  const restart = async () => {
    await browsers.close()
    browsers = new BrowserSessions(() => {}, {}, () => installed)
  }
  await settings.updateSettings(current => ({
    settings: { ...current, browserUse: { driver: 'system', extra: 'keep' } }, result: null,
  }))
  await restart()
  const initial = await browsers.status()
  expect(initial).toMatchObject({ systemBrowser: 'auto', systemBrowsers: ['chrome', 'edge'] })
  expect(JSON.stringify(initial)).not.toContain(directory)
  const enableChrome = { driver: 'system', systemBrowser: 'chrome', enabled: true, confirmed: true, revision: 0 }
  await expect(browsers.configure({ ...enableChrome, systemBrowser: chrome.executable })).rejects.toThrow()
  await expect(browsers.configure({ ...enableChrome, driver: 'builtin' })).rejects.toThrow()
  await browsers.configure(enableChrome)
  const device = new AbortController().signal
  expect(browsers.allowSettings(device, true, 1)).toBe(true)
  const owner = new AbortController().signal
  await browsers.prepareClaude('one', owner, async () => {})
  browsers.submitted('one', owner, 'first')
  browsers.onClaudeInput('one', owner, ['first'])
  const turn = browsers.active('one')!
  const switchToEdge = { ...enableChrome, systemBrowser: 'edge', revision: 1 }
  await expect(browsers.configure({ ...switchToEdge, confirmed: false })).rejects.toMatchObject({ statusCode: 403 })
  await expect(browsers.configure({ enabled: false, revision: 1, systemBrowser: 'edge' }, device, () => true))
    .rejects.toMatchObject({ statusCode: 403 })
  expect(turn.signal.aborted).toBe(false)
  await browsers.configure(switchToEdge)
  expect(turn.signal.aborted).toBe(true)
  expect(browsers.settingsGrant(device)).toBeUndefined()
  expect((await settings.readSettings()).browserUse).toMatchObject({ extra: 'keep', systemBrowser: 'edge' })
  installed.pop()
  browsers.submitted('one', owner, 'second')
  browsers.onClaudeInput('one', owner, ['second'])
  await expect(browsers.active('one')!.execute({ action: 'open', url: 'http://127.0.0.1/' }))
    .rejects.toThrow('Selected browser unavailable')
  await restart()
  expect(await browsers.status()).toMatchObject({ systemBrowser: 'edge', available: { system: false } })
  await expect(browsers.configure({ ...switchToEdge, revision: 2 })).rejects.toThrow('unavailable')
  await browsers.configure({ driver: 'system', enabled: false, revision: 2 })
  expect((await browsers.configure({ ...enableChrome, revision: 3 })).systemBrowser).toBe('chrome')
})

test('a dedicated connection requires fresh local consent, remains ephemeral and cannot replace a live grant', async () => {
  let protocolVersion = '1.2'
  let connections = 0
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request, server) {
      connections++
      if (!server.upgrade(request)) return new Response(null, { status: 400 })
    },
    websocket: {
      message(socket, message) {
        const { id } = JSON.parse(String(message))
        socket.send(JSON.stringify({ id, result: { protocolVersion, product: 'HeadlessChrome/142.0.0.0' } }))
      },
    },
  })
  const endpoint = 'ws://127.0.0.1:' + server.port + '/devtools/browser/' + crypto.randomUUID()
  const connect = { action: 'connect', endpoint, revision: 0, confirmed: true }
  try {
    await expect(browsers.configure({ ...connect, confirmed: false })).rejects.toThrow()
    await expect(browsers.configure({ ...connect, revision: 1 })).rejects.toThrow()
    await expect(browsers.configure(connect, browsers.signal, () => true)).rejects.toThrow()
    expect(connections).toBe(0)
    await expect(browsers.configure(connect)).rejects.toMatchObject({ statusCode: 422 })
    protocolVersion = '1.3'
    const status = await browsers.configure(connect)
    expect(status).toMatchObject({ enabled: true, driver: 'system', external: { state: 'connected' } })
    expect(JSON.stringify(status)).not.toContain(endpoint)
    expect((await settings.readSettings()).browserUse).toBeUndefined()
    expect(browsers.allowSettings(new AbortController().signal, true, 0)).toBe(false)
    await expect(browsers.configure({ action: 'disconnect', connectionId: crypto.randomUUID() })).rejects.toThrow()
    await expect(enable()).rejects.toThrow()
    expect(connections).toBe(2)
    await server.stop(true)
    for (let attempt = 0; attempt < 50 && (await browsers.status()).enabled; attempt++) await Bun.sleep(10)
    expect(await browsers.status()).toMatchObject({ enabled: false, external: { state: 'disconnected' } })
    await enable()
    await expect(browsers.configure({ ...connect, revision: 1 })).rejects.toThrow()
    expect((await browsers.status()).driver).toBe('builtin')
  } finally {
    await server.stop(true)
  }
})

test('joins overlapping mounts for a single process and releases keyframes only for the cleared session', async () => {
  await enable()
  const controller = new AbortController()
  const owner = controller.signal
  const mount = mock(async () => {})
  await Promise.all([browsers.prepareClaude('one', owner, mount), browsers.prepareClaude('one', owner, mount)])
  expect(mount).toHaveBeenCalledTimes(1)
  await expect(browsers.prepareClaude('one', new AbortController().signal, mount)).rejects.toThrow()
  const second = new AbortController().signal
  await browsers.prepareClaude('two', second, mount)
  for (const [id, signal] of [['one', owner], ['two', second]] as const) {
    browsers.submitted(id, signal, 'first')
    expect(browsers.active(id)).toBeUndefined()
    browsers.onClaudeInput(id, signal, ['other'])
    expect(browsers.active(id)).toBeUndefined()
    browsers.onClaudeInput(id, signal, ['first'])
    const turn = browsers.active(id)!
    await turn.execute({ action: 'open', url: 'https://example.test/' })
    await turn.execute({ action: 'screenshot', tabId: 'page' })
    expect(browsers.replay(id, turn.owner.runId, 'page').at(-1)?.image).toBe('YWJj')
  }
  const runId = browsers.active('one')!.owner.runId
  browsers.forget('one')
  expect(browsers.replay('one', runId, 'page')).toEqual([])
  expect(browsers.snapshot('one')).toEqual([])
  expect(browsers.active('one')).toBeUndefined()
  expect(browsers.snapshot('two')).toHaveLength(1)
  controller.abort()
  expect(browsers.active('two')).toBeDefined()
})

test('rolls back registration if consent is revoked during the CLI acknowledgment', async () => {
  await enable()
  const owner = new AbortController().signal
  const mounts: boolean[] = []
  await browsers.prepareClaude('session', owner, async spec => {
    mounts.push(Boolean(spec))
    if (spec) await browsers.configure({ enabled: false, driver: 'builtin', revision: 1 })
  })
  expect(mounts).toEqual([true, false])
  await browsers.configure({ enabled: true, driver: 'builtin', confirmed: true, revision: 2 })
  browsers.submitted('session', owner, 'late')
  browsers.onClaudeInput('session', owner, ['late'])
  expect(browsers.active('session')).toBeUndefined()
})

test('a failed mount releases the bridge and a subsequent attempt opens exactly one new bridge', async () => {
  await enable()
  const owner = new AbortController().signal
  await expect(browsers.prepareClaude('session', owner, async () => { throw new Error('rejected') })).rejects.toThrow('rejected')
  const mount = mock(async () => {})
  await browsers.prepareClaude('session', owner, mount)
  expect(mount).toHaveBeenCalledTimes(1)
})

test('future settings prevent writing and browser control while ordinary input stays available', async () => {
  const future = { schemaVersion: 27, enabled: true, driver: 'builtin', extra: { retain: true } }
  await settings.updateSettings(current => ({ settings: { ...current, browserUse: future }, result: null }))
  await expect(browsers.status()).rejects.toThrow('Unsupported browser settings')
  await expect(enable()).rejects.toThrow('Unsupported browser settings')
  const mount = mock(async () => {})
  await browsers.prepareClaude('session', new AbortController().signal, mount)
  expect(mount).not.toHaveBeenCalled()
  expect((await settings.readSettings()).browserUse).toEqual(future)
})
