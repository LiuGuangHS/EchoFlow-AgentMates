import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { connectTestChrome, createSystemBrowserDriver } from './systemBrowser.js'
import { BrowserUseService } from './browserUseService.js'
import type { BrowserManualInput, BrowserPage } from './browserPage.js'

const owner = { hostId: 'local', sessionId: 's', turnId: 'turn', messageId: 'm', runId: 'run' }

it('accepts only an explicit loopback browser websocket outside protected ports', async () => {
  const path = '/devtools/browser/' + crypto.randomUUID()
  const valid = 'ws://127.0.0.1:9222' + path
  await expect(connectTestChrome(valid, new Set([9222]), AbortSignal.timeout(100))).rejects.toThrow('Invalid test browser endpoint')
  for (const endpoint of [
    'ws://localhost:9222' + path, 'ws://169.254.169.254:9222' + path,
    'ws://10.0.0.1:9222' + path, 'ws://user@127.0.0.1:9222' + path,
    'ws://127.0.0.1:65536' + path, valid + '?redirect=1', valid + '#extra',
    valid.replace('/browser/', '/page/'), 'http://127.0.0.1:9222/json/version',
  ]) {
    await expect(connectTestChrome(endpoint, new Set(), AbortSignal.timeout(100))).rejects.toThrow('Invalid test browser endpoint')
  }
})

it('does not follow a redirect during a dedicated browser handshake', async () => {
  const paths: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      const url = new URL(request.url)
      paths.push(url.pathname)
      return url.pathname === '/other' ? new Response(null, { status: 403 }) : Response.redirect(url.origin + '/other')
    },
  })
  const path = '/devtools/browser/' + crypto.randomUUID()
  try {
    await expect(connectTestChrome('ws://127.0.0.1:' + server.port + path, new Set(), AbortSignal.timeout(1000))).rejects.toThrow()
    expect(paths).toEqual([path])
  } finally {
    await server.stop(true)
  }
})

it('isolates test targets, rejects incompatible versions and releases sockets on crash and disconnect', async () => {
  const commands: string[] = []
  const contexts: string[] = []
  let protocolVersion = '1.2'
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request, server) {
      if (!server.upgrade(request)) return new Response(null, { status: 400 })
    },
    websocket: {
      message(socket, data) {
        const { method, id, params, sessionId } = JSON.parse(String(data))
        commands.push(method)
        let result: object = {}
        if (method === 'Browser.getVersion') result = { protocolVersion, product: 'Chrome/140.0.0.0' }
        if (method === 'Target.createBrowserContext' && params.disposeOnDetach === true) result = { browserContextId: crypto.randomUUID() }
        if (method === 'Target.createTarget') {
          contexts.push(params.browserContextId)
          result = { targetId: 'fixture-' + params.browserContextId }
        }
        if (method === 'Target.attachToTarget' && params.targetId === 'fixture-' + contexts.at(-1)) result = { sessionId: 'owned' }
        if (method === 'Page.navigate') {
          socket.send(JSON.stringify({ method: 'Inspector.targetCrashed', sessionId }))
          return
        }
        socket.send(JSON.stringify({ id, result, sessionId }))
      },
    },
  })
  const endpoint = 'ws://127.0.0.1:' + server.port + '/devtools/browser/' + crypto.randomUUID()
  const signal = AbortSignal.timeout(3000)
  try {
    await expect(connectTestChrome(endpoint, new Set(), signal)).rejects.toThrow('Incompatible')
    protocolVersion = '1.3'
    const connection = await connectTestChrome(endpoint, new Set(), signal)
    const first = await connection.driver(owner, signal, () => {})
    const second = await connection.driver(owner, signal, () => {})
    expect(new Set(contexts).size).toBe(2)
    await expect(first.run({ action: 'navigate', url: 'http://127.0.0.1/' }, signal)).rejects.toThrow()
    expect(first.closed.aborted).toBe(true)
    expect(second.closed.aborted).toBe(false)
    const third = await connection.driver(owner, signal, () => {})
    third.dispose(false)
    expect(third.closed.aborted).toBe(true)
    expect(second.closed.aborted).toBe(false)
    expect(connection.closed.aborted).toBe(false)
    connection.disconnect()
    expect(second.closed.aborted).toBe(true)
    expect(commands).not.toContain('Target.getTargets')
    expect(commands).not.toContain('Browser.close')
  } finally {
    await server.stop(true)
  }
})

// A local child speaking the actual NUL-delimited Chromium pipe protocol.
const fixture = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const send = data => fs.writeSync(4, JSON.stringify(data) + '\\0')
const profile = process.argv.find(arg => arg.startsWith('--user-data-dir=')).split('=')[1]
fs.writeFileSync(path.join(__dirname, 'profile'), profile)
const input = require('node:net').Socket({ fd: 3, readable: true, writable: false })
let buffer = '', page = 0
input.setEncoding('utf8')
input.on('data', chunk => {
  buffer += chunk
  while (buffer.includes('\\0')) {
    const end = buffer.indexOf('\\0')
    const { method, id, params, sessionId } = JSON.parse(buffer.slice(0, end))
    buffer = buffer.slice(end + 1)
    if (method === 'Browser.close') {
      fs.appendFileSync(path.join(__dirname, 'closed'), profile + '\\n')
      process.exit(0)
    }
    if (method === 'Target.detachFromTarget') {
      fs.writeFileSync(path.join(__dirname, 'detached'), JSON.stringify({ profile, sessionId: params.sessionId }))
      setInterval(() => {
        if (fs.existsSync(path.join(__dirname, 'user-close'))) process.exit(0)
      }, 10)
      setTimeout(() => process.exit(1), 3000)
    }
    let result = {}
    if (method === 'Target.getTargets') result = { targetInfos: process.argv.includes('--headless=new')
      ? [] : [{ type: 'page', url: 'about:blank', targetId: 'tab' }] }
    if (method === 'Target.createTarget' && params.url === 'about:blank') result = { targetId: 'tab' }
    if (method === 'Target.attachToTarget') result = { sessionId: 'own' }
    if (method === 'Page.navigate') {
      const loaderId = 'load-' + ++page
      if (params.url.endsWith('/crash')) {
        send({ method: 'Inspector.targetCrashed', sessionId })
        continue
      }
      if (params.url.endsWith('/hang')) continue
      send({ method: 'Page.frameNavigated', params: { frame: { id: 'main', url: params.url, loaderId } }, sessionId })
      send({ method: 'Page.lifecycleEvent', params: { frameId: 'main', name: 'load', loaderId }, sessionId })
      if (page === 2) send({ method: 'Page.lifecycleEvent', params: { frameId: 'main', name: 'load', loaderId: 'load-1' }, sessionId })
      result = { loaderId }
    }
    if (method === 'Page.getLayoutMetrics') result = { cssVisualViewport: { clientWidth: 640, clientHeight: 480 } }
    if (method === 'Page.captureScreenshot') result = { data: 'YWJj' }
    if (method === 'Runtime.evaluate') result = { result: { value: 'fixture text' } }
    if (method.startsWith('Input.')) fs.appendFileSync(path.join(__dirname, 'actions'), JSON.stringify(params) + '\\n')
    send({ id, result, sessionId })
  }
})
`

it.skipIf(process.platform === 'win32')('hands off a paused window and closes only the automated sibling on turn end', async () => {
  const root = mkdtempSync(join(tmpdir(), 'browser-handoff-'))
  const executable = join(root, 'test-browser')
  const grant = new AbortController()
  const service = new BrowserUseService(owner, { signal: grant.signal, allowed: () => true }, {
    drivers: { system: createSystemBrowserDriver({ executable }) }, defaultDriver: 'system',
  })
  const open = async () => {
    const { tabId } = await service.execute({ action: 'open', url: 'http://127.0.0.1/' })
    return { tabId, profile: readFileSync(join(root, 'profile'), 'utf8') }
  }
  try {
    writeFileSync(executable, fixture, { mode: 0o700 })
    const manual = await open()
    const automated = await open()
    const control = { runId: service.owner.runId, tabId: manual.tabId, revision: service.replay(manual.tabId).at(-1)!.revision }
    await service.control({ ...control, action: 'takeover' })
    await expect(service.execute({ action: 'observe', tabId: manual.tabId })).rejects.toThrow('manual')
    await service.execute({ action: 'observe', tabId: automated.tabId })
    grant.abort()
    for (let attempt = 0; attempt < 100; attempt++) {
      if (!existsSync(automated.profile) && existsSync(join(root, 'detached'))) break
      await Bun.sleep(10)
    }
    expect(existsSync(automated.profile)).toBe(false)
    expect(readFileSync(join(root, 'closed'), 'utf8').trim()).toBe(automated.profile)
    expect(JSON.parse(readFileSync(join(root, 'detached'), 'utf8'))).toEqual({ profile: manual.profile, sessionId: 'own' })
    expect(existsSync(manual.profile)).toBe(true)
    writeFileSync(join(root, 'user-close'), '')
    for (let attempt = 0; attempt < 100 && existsSync(manual.profile); attempt++) await Bun.sleep(10)
    expect(existsSync(manual.profile)).toBe(false)
  } finally {
    service.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32')('drives only its private page and drops the pipe and profile on crash', async () => {
  const root = mkdtempSync(join(tmpdir(), 'browser-fixture-'))
  const executable = join(root, 'test-browser')
  let page: BrowserPage | undefined
  const signal = AbortSignal.timeout(3500)
  try {
    writeFileSync(executable, fixture, { mode: 0o700 })
    let changes = 0
    page = await createSystemBrowserDriver({ executable })(owner, signal, () => { changes++ })
    const profile = readFileSync(join(root, 'profile'), 'utf8')
    expect(existsSync(profile)).toBe(true)
    expect(profile.startsWith(join(tmpdir(), 'echoflow-browser-'))).toBe(true)
    const url = 'http://127.0.0.1/'
    await expect(page.run({ action: 'navigate', url: 'file:///tmp' }, signal)).rejects.toThrow()
    const { documentId } = await page.run({ action: 'navigate', url }, signal)
    expect(changes).toBe(1)
    expect((await page.run({ action: 'observe' }, signal)).text).toEqual('fixture text')
    await page.run({ action: 'click', x: 2, y: 7, documentId }, signal)
    await page.run({ action: 'type', text: 'hello', documentId }, signal)
    expect((await page.run({ action: 'screenshot' }, signal)).image).toBe('YWJj')
    await expect(page.run({ action: 'click', x: 640, y: 0, documentId }, signal)).rejects.toThrow('outside')
    await page.run({ action: 'navigate', url: url + 'next' }, signal)
    expect((await page.run({ action: 'observe' }, signal)).documentId).toBeGreaterThan(documentId)
    await expect(page.run({ action: 'type', text: 'late', documentId }, signal)).rejects.toThrow('changed')
    expect(readFileSync(join(root, 'actions'), 'utf8').trim().split('\n').map(line => JSON.parse(line))).toEqual([
      { x: 2, y: 7, button: 'left', clickCount: 1, type: 'mousePressed' },
      { x: 2, y: 7, button: 'left', clickCount: 1, type: 'mouseReleased' },
      { text: 'hello' },
    ])
    const cancel = new AbortController()
    const hung = page.run({ action: 'navigate', url: url + 'hang' }, cancel.signal)
    cancel.abort()
    await expect(hung).rejects.toThrow()
    await expect(page.run({ action: 'navigate', url: url + 'crash' }, signal)).rejects.toThrow()
    expect(page.closed.aborted).toBe(true)
    for (let i = 0; i < 100 && existsSync(profile); i++) await Bun.sleep(20)
    expect(existsSync(profile)).toBe(false)
  } finally {
    page?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32')('dispatches manual mouse, wheel, text and key events only to the observed document and viewport', async () => {
  const root = mkdtempSync(join(tmpdir(), 'browser-input-'))
  const executable = join(root, 'test-browser')
  let page: BrowserPage | undefined
  const signal = AbortSignal.timeout(3500)
  try {
    writeFileSync(executable, fixture, { mode: 0o700 })
    page = await createSystemBrowserDriver({ executable })(owner, signal, () => {})
    const url = 'http://127.0.0.1/'
    const { documentId } = await page.run({ action: 'navigate', url }, signal)
    const input = (input: BrowserManualInput, width = 640) => page!.run({
      action: 'manual', documentId, width, height: 480, input,
    }, signal)
    await expect(input({ kind: 'click', x: 0, y: 0 }, 320)).rejects.toThrow('viewport')
    await input({ kind: 'click', x: 0.25, y: 0.75 })
    await input({ kind: 'scroll', x: 0.75, y: 0.25, deltaX: 0, deltaY: 100 })
    await input({ kind: 'text', text: '测试' })
    await input({ kind: 'key', key: 'Enter' })
    await input({ kind: 'key', key: 'Tab', shift: true })
    await input({ kind: 'navigate', url: url + 'next' })
    await expect(input({ kind: 'key', key: 'Delete' })).rejects.toThrow('changed')
    await expect(input({ kind: 'navigate', url })).rejects.toThrow('changed')
    expect(readFileSync(join(root, 'actions'), 'utf8').trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
      { x: 160, y: 360, type: 'mousePressed' }, { x: 160, y: 360, type: 'mouseReleased' },
      { x: 480, y: 120, type: 'mouseWheel', deltaY: 100 }, { text: '测试' },
      { key: 'Enter', type: 'keyDown', text: '\r' }, { key: 'Enter', type: 'keyUp' },
      { key: 'Tab', type: 'rawKeyDown', modifiers: 8 }, { key: 'Tab', type: 'keyUp' },
    ])
  } finally {
    page?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32')('creates its own target when a fresh system profile has no startup page', async () => {
  const root = mkdtempSync(join(tmpdir(), 'browser-fixture-'))
  const executable = join(root, 'test-browser')
  let page: BrowserPage | undefined
  try {
    writeFileSync(executable, fixture, { mode: 0o700 })
    const signal = AbortSignal.timeout(1500)
    page = await createSystemBrowserDriver({ executable, headless: true })(owner, signal, () => {})
    const { url } = await page.run({ action: 'navigate', url: 'http://127.0.0.1/' }, signal)
    expect(url).toBe('http://127.0.0.1/')
    const profile = readFileSync(join(root, 'profile'), 'utf8')
    page.dispose(false)
    for (let attempt = 0; attempt < 100 && existsSync(profile); attempt++) await Bun.sleep(10)
    expect(existsSync(profile)).toBe(false)
    expect(readFileSync(join(root, 'closed'), 'utf8').trim()).toBe(profile)
  } finally {
    page?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

it('reports a missing system browser without falling back to a different driver', async () => {
  await expect(createSystemBrowserDriver({ executable: 'missing' })(owner, new AbortController().signal, () => {}))
    .rejects.toThrow('unavailable')
})
