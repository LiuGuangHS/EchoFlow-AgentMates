import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, mkdtempSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import WebSocket from 'ws'
import {
  browserUrl, navigationTarget, runBrowserCdp, waitForBrowser, type BrowserDriver, type BrowserPage,
} from './browserPage.js'

export const browserIds = ['chrome', 'edge', 'chromium'] as const
export type SystemBrowserId = typeof browserIds[number]
export type SystemBrowser = { id: SystemBrowserId; executable: string }

function browserCandidates(): SystemBrowser[] {
  if (process.platform === 'darwin') {
    const apps = { chrome: 'Google Chrome', edge: 'Microsoft Edge', chromium: 'Chromium' }
    return browserIds.map(id => ({ id, executable: '/Applications/' + apps[id] + '.app/Contents/MacOS/' + apps[id] }))
  }
  if (process.platform === 'win32') {
    return [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].flatMap((dir): SystemBrowser[] =>
      dir ? [
        { id: 'chrome', executable: join(dir, 'Google/Chrome/Application/chrome.exe') },
        { id: 'edge', executable: join(dir, 'Microsoft/Edge/Application/msedge.exe') },
        { id: 'chromium', executable: join(dir, 'Chromium/Application/chrome.exe') },
      ] : [])
  }
  return [
    { id: 'chrome', executable: '/usr/bin/google-chrome' },
    { id: 'chrome', executable: '/usr/bin/google-chrome-stable' },
    { id: 'chromium', executable: '/usr/bin/chromium' },
    { id: 'chromium', executable: '/usr/bin/chromium-browser' },
    { id: 'edge', executable: '/usr/bin/microsoft-edge' },
    { id: 'chromium', executable: '/snap/bin/chromium' },
    { id: 'edge', executable: '/usr/bin/microsoft-edge-stable' },
  ]
}

export function installedSystemBrowsers(): SystemBrowser[] {
  const available = new Map<SystemBrowserId, SystemBrowser>()
  for (const candidate of browserCandidates()) {
    const { id, executable } = candidate
    if (available.has(id) || !isAbsolute(executable)) continue
    try {
      accessSync(executable, constants.X_OK)
      if (statSync(executable).isFile()) available.set(id, candidate)
    } catch {
      continue
    }
  }
  return [...available.values()]
}

export function findSystemBrowser(): string | undefined {
  return installedSystemBrowsers()[0]?.executable
}

type CdpMessage = {
  id?: number
  method?: string
  sessionId?: string
  error?: unknown
  result?: Record<string, unknown>
  params?: {
    sessionId?: string
    frameId?: string
    frame?: { parentId?: string; id: string; url: string; loaderId: string }
    loaderId?: string
    name?: string
    url?: string
  }
}

/** Chromium's private, null-delimited CDP pipe. No listening debugging port or user profile. */
function browserPipe(child: ChildProcess, profile: string, notify: (event: CdpMessage) => void) {
  const write = child.stdio[3] as Writable
  const read = child.stdio[4] as Readable
  const lifetime = new AbortController()
  const pending = new Map<number, (message: CdpMessage) => void>()
  let sequence = 0
  let buffer = ''
  let killTimer: ReturnType<typeof setTimeout> | undefined
  function shutdown() {
    if (lifetime.signal.aborted) return
    lifetime.abort(new Error('System browser closed'))
    pending.clear()
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      if (write.writable) write.end(JSON.stringify({ id: ++sequence, method: 'Browser.close' }) + '\0')
      killTimer = setTimeout(() => child.kill('SIGKILL'), 1500)
      killTimer.unref?.()
    }
  }
  const onClose = () => {
    shutdown()
    clearTimeout(killTimer)
    read?.removeListener('data', receive)
    void rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {
      console.error('Failed to remove temporary system browser profile')
    })
  }
  function receive(chunk: string) {
    if (lifetime.signal.aborted) return
    buffer += chunk
    if (buffer.length > 8_388_608) return shutdown()
    for (;;) {
      const end = buffer.indexOf('\0')
      if (end < 0) break
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      try {
        const message = JSON.parse(frame) as CdpMessage
        if (message.id !== undefined) pending.get(message.id)?.(message)
        else notify(message)
      } catch {
        shutdown()
        break
      }
    }
  }
  child.once('error', shutdown)
  child.once('close', onClose)
  read?.on('error', shutdown)
  read?.once('end', shutdown)
  write?.on('error', shutdown)
  read?.setEncoding('utf8')
  read?.on('data', receive)
  if (!read || !write) shutdown()

  async function send(method: string, params: Record<string, unknown>, signal: AbortSignal, sessionId?: string) {
    const active = AbortSignal.any([signal, lifetime.signal])
    active.throwIfAborted()
    const id = ++sequence
    const response = new Promise<CdpMessage>(resolve => {
      pending.set(id, resolve)
      write.write(JSON.stringify({ id, method, params, sessionId }) + '\0')
    })
    try {
      const message = await waitForBrowser(response, active)
      if (message.error || !message.result) throw new Error('System browser command failed')
      return message.result
    } finally {
      pending.delete(id)
    }
  }
  function handoff(sessionId: string) {
    if (lifetime.signal.aborted) return
    lifetime.abort(new Error('Browser returned to user'))
    pending.clear()
    buffer = ''
    read.removeListener('data', receive)
    read.resume()
    if (write.writable) write.write(JSON.stringify({ id: ++sequence, method: 'Target.detachFromTarget', params: { sessionId } }) + '\0')
    child.unref()
    if ('unref' in write && typeof write.unref === 'function') write.unref()
    if ('unref' in read && typeof read.unref === 'function') read.unref()
  }
  return { send, shutdown, closed: lifetime.signal, handoff }
}

async function privatePipe(options: { executable?: string; headless?: boolean }, notify: (event: CdpMessage) => void) {
  const executable = options.executable ?? findSystemBrowser()
  if (!executable || !isAbsolute(executable) || !existsSync(executable)) throw new Error('System browser unavailable')
  const profile = mkdtempSync(join(tmpdir(), 'echoflow-browser-'))
  let child: ChildProcess
  try {
    child = spawn(executable, [
      '--user-data-dir=' + profile, '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
      '--disable-sync', '--disable-background-networking', '--disable-extensions',
      ...(options.headless ? ['--headless=new'] : []), 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], cwd: profile })
  } catch (error) {
    await rm(profile, { recursive: true, force: true })
    throw error
  }
  return browserPipe(child, profile, notify)
}

type Connection = Pick<ReturnType<typeof browserPipe>, 'send' | 'shutdown' | 'closed'> & {
  handoff?: (sessionId: string) => void
}

async function chromeSocket(endpoint: string, signal: AbortSignal, notify: (event: CdpMessage) => void): Promise<Connection> {
  signal.throwIfAborted()
  const socket = new WebSocket(endpoint, { followRedirects: false, maxPayload: 8_388_608, perMessageDeflate: false })
  const lifetime = new AbortController()
  const pending = new Map<number, (message: CdpMessage) => void>()
  let sequence = 0
  function shutdown() {
    if (lifetime.signal.aborted) return
    lifetime.abort(new Error('Test browser disconnected'))
    pending.clear()
    socket.terminate()
  }
  socket.on('error', shutdown)
  socket.once('close', shutdown)
  socket.on('message', (data: Buffer) => {
    if (lifetime.signal.aborted) return
    try {
      if (data.length > 8_388_608) return shutdown()
      const message = JSON.parse(data.toString()) as CdpMessage
      if (message.id !== undefined) pending.get(message.id)?.(message)
      else notify(message)
    } catch {
      shutdown()
    }
  })
  const send: Connection['send'] = async (method, params, request, sessionId) => {
    const active = AbortSignal.any([request, lifetime.signal])
    active.throwIfAborted()
    const id = ++sequence
    try {
      const response = new Promise<CdpMessage>(resolve => {
        pending.set(id, resolve)
        socket.send(JSON.stringify({ id, method, params, sessionId }))
      })
      const message = await waitForBrowser(response, active)
      if (message.error || !message.result) throw new Error('Test browser command failed')
      return message.result
    } finally {
      pending.delete(id)
    }
  }
  try {
    const opening = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(5000)])
    await waitForBrowser(new Promise<void>(resolve => socket.once('open', () => resolve())), opening)
    const version = await send('Browser.getVersion', {}, opening)
    if (version.protocolVersion !== '1.3' || typeof version.product !== 'string' ||
        !/^(?:Headless)?Chrome\/\d+\.\d+\.\d+\.\d+$/.test(version.product)) {
      throw new Error('Incompatible test browser')
    }
    return { send, shutdown, closed: lifetime.signal }
  } catch (error) {
    shutdown()
    throw error
  }
}

export async function connectTestChrome(endpoint: string, blocked: ReadonlySet<number>, signal: AbortSignal) {
  const match = /^ws:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/devtools\/browser\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.exec(endpoint)
  const port = Number(match?.[1])
  if (!match || port < 1024 || port > 65535 || blocked.has(port)) throw new Error('Invalid test browser endpoint')
  const connection = await chromeSocket(endpoint, signal, () => {})
  const driver = systemDriver(async (request, notify) => {
    const active = AbortSignal.any([request, connection.closed])
    const page = await chromeSocket(endpoint, active, notify)
    if (active.aborted) {
      page.shutdown()
      active.throwIfAborted()
    }
    connection.closed.addEventListener('abort', page.shutdown, { once: true, signal: page.closed })
    return page
  }, true)
  return { port, driver, closed: connection.closed, disconnect: connection.shutdown }
}

/** Executable selection belongs to the trusted host. It is never part of the MCP input. */
export function createSystemBrowserDriver(options: { executable?: string; headless?: boolean } = {}): BrowserDriver {
  return systemDriver(async (_signal, notify) => {
    const pipe = await privatePipe(options, notify)
    return options.headless ? { ...pipe, handoff: undefined } : pipe
  }, false)
}

function systemDriver(connect: (signal: AbortSignal, notify: (event: CdpMessage) => void) => Promise<Connection>, external: boolean): BrowserDriver {
  return async (_owner, signal, onDocumentChange): Promise<BrowserPage> => {
    signal.throwIfAborted()
    let sessionId: string | undefined
    let frameId: string | undefined
    let loaderId: string | undefined
    let loaded: string | undefined
    let url = 'about:blank'
    let documentId = 0
    let document = new AbortController()
    let onLoad: (() => void) | undefined
    const change = (next: string) => {
      document.abort(new Error('Browser page changed'))
      document = new AbortController()
      url = next
      documentId++
      onDocumentChange()
      onLoad?.()
    }
    const pipe = await connect(signal, event => {
      const params = event.params
      if (!sessionId) return
      if (event.method === 'Target.detachedFromTarget' && params?.sessionId === sessionId) return pipe.shutdown()
      if (event.sessionId !== sessionId) return
      if (event.method === 'Inspector.detached' || event.method === 'Inspector.targetCrashed') return pipe.shutdown()
      if (event.method === 'Page.frameNavigated' && params?.frame && !params.frame.parentId) {
        frameId = params.frame.id
        loaderId = params.frame.loaderId
        change(params.frame.url)
      } else if (event.method === 'Page.navigatedWithinDocument' && params?.frameId === frameId && params?.url) {
        change(params.url)
      } else if (event.method === 'Page.lifecycleEvent' && params?.name === 'load' &&
                 params.frameId === frameId && params.loaderId === loaderId) {
        loaded = params.loaderId
        onLoad?.()
      }
    })

    try {
      let targetId: unknown
      if (external) {
        const { browserContextId } = await pipe.send('Target.createBrowserContext', { disposeOnDetach: true }, signal)
        if (typeof browserContextId !== 'string' || !browserContextId) throw new Error('Missing isolated context')
        targetId = (await pipe.send('Target.createTarget', { url: 'about:blank', browserContextId }, signal)).targetId
      } else {
        const { targetInfos } = await pipe.send('Target.getTargets', {}, signal)
        const blank = Array.isArray(targetInfos) ? targetInfos.find(target => target.type === 'page' && target.url === 'about:blank') : undefined
        targetId = blank?.targetId ?? (await pipe.send('Target.createTarget', { url: 'about:blank' }, signal)).targetId
      }
      if (typeof targetId !== 'string' || !targetId) throw new Error('System browser page unavailable')
      const attached = await pipe.send('Target.attachToTarget', { targetId, flatten: true }, signal)
      if (typeof attached.sessionId !== 'string' || !attached.sessionId) throw new Error('Missing system browser session')
      sessionId = attached.sessionId
      await pipe.send('Page.enable', {}, signal, sessionId)
      await pipe.send('Page.setLifecycleEventsEnabled', { enabled: true }, signal, sessionId)
    } catch (error) {
      pipe.shutdown()
      throw error
    }

    return {
      tabId: crypto.randomUUID(),
      closed: pipe.closed,
      dispose(closeTab = true) {
        if (!closeTab && pipe.handoff && sessionId) pipe.handoff(sessionId)
        else pipe.shutdown()
      },
      async run(action, request) {
        const active = AbortSignal.any([request, pipe.closed])
        const target = navigationTarget(action, documentId)
        if (!target) {
          if (loaderId !== loaded) throw new Error('Browser document unavailable')
          const bound = AbortSignal.any([active, document.signal])
          return runBrowserCdp((method, params) => pipe.send(method, params ?? {}, bound, sessionId),
            action, { url, documentId }, bound)
        }
        const before = documentId
        const stop = () => {
          if (documentId <= before + 1) {
            void pipe.send('Page.stopLoading', {}, pipe.closed, sessionId).catch(() => {})
          }
        }
        active.addEventListener('abort', stop)
        try {
          const response = await pipe.send('Page.navigate', { url: target }, active, sessionId)
          if (response.errorText || response.isDownload) throw new Error('Browser navigation failed')
          const expected = response.loaderId
          await waitForBrowser(new Promise<void>((resolve, reject) => {
            onLoad = () => {
              if (documentId <= before) return
              if (documentId > before + 1 || (expected && loaderId !== expected)) {
                reject(new Error('Browser navigation superseded'))
              } else if (!expected || loaded === expected) resolve()
            }
            onLoad()
          }), active)
          return { url: browserUrl(url), documentId }
        } finally {
          onLoad = undefined
          active.removeEventListener('abort', stop)
        }
      },
    }
  }
}
