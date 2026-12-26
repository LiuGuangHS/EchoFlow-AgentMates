import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { z } from 'zod/v4'
import { ApiError } from '../middleware/errorHandler.js'
import type { McpServerSpec, RuntimeCapabilities, RuntimeSession } from '../runtime/contract.js'
import { isInBundledMode } from '../../utils/bundledMode.js'
import { ManagedSettingsService } from './managedSettingsService.js'
import { createBrowserMcpBridge } from './browserMcpBridge.js'
import { getBuiltinBrowserDriver, isBuiltinBrowserAvailable, notifyBrowserControl } from './browserHostChannel.js'
import { browserIds, connectTestChrome, createSystemBrowserDriver, installedSystemBrowsers } from './systemBrowser.js'
import type { BrowserActivity, BrowserOptions, BrowserStatus, BrowserSummary } from './browserUseService.js'

const selection = z.enum(['auto', ...browserIds])
const preferences = z.object({
  systemBrowser: selection.default('auto'),
  schemaVersion: z.literal(1).optional(),
  enabled: z.boolean().default(false),
  driver: z.enum(['builtin', 'system']).default('builtin'),
  revision: z.number().int().nonnegative().default(0),
}).passthrough()
const update = z.strictObject({
  systemBrowser: selection.optional(),
  enabled: z.boolean(),
  driver: z.enum(['builtin', 'system']),
  revision: z.number().int().nonnegative(),
  confirmed: z.boolean().optional(),
})

type Preferences = z.infer<typeof preferences>
const externalUpdate = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('connect'), endpoint: z.string().max(256), confirmed: z.literal(true), revision: update.shape.revision }),
  z.strictObject({ action: z.literal('disconnect'), connectionId: z.uuid() }),
])
const remoteUpdate = update.pick({ enabled: true, revision: true, confirmed: true })
type External = Awaited<ReturnType<typeof connectTestChrome>> & { id: string; previous: Preferences }
type BrowserBridge = Awaited<ReturnType<typeof createBrowserMcpBridge>>
type BrowserOwner = RuntimeSession | AbortSignal
type Binding = {
  owner: BrowserOwner
  bridge: BrowserBridge
  pending: Set<string>
  detach?: () => void
}

function readPreferences(settings: Record<string, unknown>): Preferences {
  const parsed = preferences.safeParse(settings.browserUse === undefined ? {} : settings.browserUse)
  if (!parsed.success) throw ApiError.conflict('Unsupported browser settings')
  return parsed.data
}

function launcher() {
  const bundled = isInBundledMode() || /^file:\/\/\/(\$bunfs|[a-z]:\/(?:~|%7e)BUN)\//i.test(import.meta.url)
  return {
    command: process.execPath,
    args: bundled ? ['--browser-mcp'] : [
      '--no-env-file', fileURLToPath(new URL('../../tools/WebBrowserTool/browserMcpStdio.ts', import.meta.url)),
    ],
  }
}

/** A single listener owns both the local desktop and its paired viewers. */
export class BrowserSessions {
  private readonly settings = new ManagedSettingsService()
  private readonly bindings = new Map<string, Binding>()
  private readonly mounting = new Map<string, { owner: AbortSignal; ready: Promise<void> }>()
  private readonly ports = new Set<number>()
  private readonly lifetime = new AbortController()
  private readonly history: BrowserActivity[] = []
  private historyBytes = 0
  private config?: Preferences
  private external?: External
  private disconnected = false
  private changing = false
  private grants = new WeakMap<AbortSignal, object>()
  private readonly headless = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY

  constructor(
    private readonly publish: (sessionId: string, activities: BrowserSummary[]) => void,
    private readonly drivers: BrowserOptions['drivers'] = {},
    private readonly discover = installedSystemBrowsers,
  ) {}

  get signal() { return this.lifetime.signal }

  protectPort(port: number) {
    this.ports.add(port)
  }

  private async preferences() {
    if (!this.config) {
      const saved = readPreferences(await this.settings.readSettings())
      this.config ??= saved
    }
    return this.config
  }

  private async grant() {
    // A future or unreadable preference must keep browser access off without
    // preventing a normal chat. The settings endpoint reports the read error.
    const preferences = await this.preferences().catch(() => undefined)
    return preferences?.enabled && !this.signal.aborted ? preferences : undefined
  }

  private selected(id: Preferences['systemBrowser'], installed = this.discover()) {
    return id === 'auto' ? installed[0] : installed.find(browser => browser.id === id)
  }

  private available(id: Preferences['systemBrowser'], installed = this.discover()) {
    return {
      builtin: Boolean(this.drivers.builtin) || isBuiltinBrowserAvailable(),
      system: Boolean(this.external || (id === 'auto' && this.drivers.system) || this.selected(id, installed)),
    }
  }

  async status(): Promise<BrowserStatus> {
    const { driver, revision, enabled, systemBrowser } = await this.preferences()
    const installed = this.discover()
    const status: BrowserStatus = {
      driver, revision, enabled, systemBrowser, systemBrowsers: installed.map(browser => browser.id),
      available: this.available(systemBrowser, installed), headless: this.headless,
    }
    if (this.external) status.external = { state: 'connected', connectionId: this.external.id }
    else if (this.disconnected) status.external = { state: 'disconnected' }
    return status
  }

  allowSettings(device: AbortSignal, enabled: boolean, revision: number) {
    if (!enabled) return this.grants.delete(device)
    if (device.aborted || this.signal.aborted || this.changing || this.external ||
        !this.config?.enabled || this.config.revision !== revision) return false
    this.grants.set(device, {})
    return true
  }

  settingsGrant(device: AbortSignal) {
    return !device.aborted && !this.signal.aborted ? this.grants.get(device) : undefined
  }

  private resetTabs() {
    for (const binding of this.bindings.values()) {
      binding.pending.clear()
      binding.bridge.endTurn()
    }
    const sessions = new Set(this.history.map(entry => entry.sessionId))
    this.history.length = 0
    this.historyBytes = 0
    for (const id of sessions) this.publish(id, [])
  }

  private disconnect(external: External, unexpected: boolean) {
    if (this.external !== external) return
    this.external = undefined
    this.disconnected = unexpected
    this.config = external.previous
    this.resetTabs()
    this.ports.delete(external.port)
    external.disconnect()
  }

  async configure(input: unknown, request = this.signal, authorized?: () => boolean) {
    if (this.changing) throw ApiError.conflict('Browser settings busy')
    this.changing = true
    try {
      const active = AbortSignal.any([request, this.signal])
      const current = await this.preferences()
      active.throwIfAborted()
      if (authorized) {
        const patch = remoteUpdate.safeParse(input)
        if (!authorized() || !patch.success || this.external) throw new ApiError(403, 'Browser settings denied')
        return await this.save({ ...patch.data, driver: current.driver }, active, authorized)
      }
      const command = externalUpdate.safeParse(input)
      if (!command.success) {
        if (this.external) throw ApiError.conflict('Disconnect test browser first')
        return await this.save(input, active)
      }
      if (command.data.action === 'disconnect') {
        if (this.external?.id !== command.data.connectionId) throw ApiError.conflict('Browser connection changed')
        this.disconnect(this.external, false)
      } else {
        if (current.enabled || this.external || current.revision !== command.data.revision) {
          throw ApiError.conflict('Browser settings changed')
        }
        const connection = await connectTestChrome(command.data.endpoint, this.ports, active).catch(error => {
          if (error instanceof Error && error.message === 'Incompatible test browser') {
            throw new ApiError(422, 'Incompatible test browser', 'BROWSER_INCOMPATIBLE')
          }
          throw ApiError.badRequest('Test browser connection failed')
        })
        if (active.aborted || connection.closed.aborted || this.ports.has(connection.port)) {
          connection.disconnect()
          throw ApiError.conflict('Browser connection closed')
        }
        const external = { ...connection, id: randomUUID(), previous: current }
        this.external = external
        this.ports.add(connection.port)
        this.grants = new WeakMap()
        this.config = { ...current, enabled: true, driver: 'system' }
        connection.closed.addEventListener('abort', () => this.disconnect(external, true), { once: true })
      }
      return await this.status()
    } finally {
      this.changing = false
    }
  }

  private async save(input: unknown, signal: AbortSignal, authorized?: () => boolean) {
    const parsed = update.safeParse(input)
    if (!parsed.success) throw ApiError.badRequest('Invalid browser settings')
    const { enabled, driver, revision, confirmed } = parsed.data
    if (driver !== 'system' && parsed.data.systemBrowser !== undefined) throw ApiError.badRequest('Invalid browser target')
    await this.settings.updateSettings(current => {
      signal.throwIfAborted()
      if (authorized && !authorized()) throw new ApiError(403, 'Browser settings denied')
      const saved = readPreferences(current)
      if (authorized && (saved.driver !== driver || saved.systemBrowser !== this.config?.systemBrowser)) {
        throw new ApiError(403, 'Browser target changed')
      }
      if (saved.revision !== revision || revision === Number.MAX_SAFE_INTEGER) {
        throw ApiError.conflict('Browser settings changed')
      }
      const systemBrowser = parsed.data.systemBrowser ?? saved.systemBrowser
      const changed = systemBrowser !== saved.systemBrowser
      if (enabled && (!saved.enabled || saved.driver !== driver || changed) && confirmed !== true) {
        throw new ApiError(403, 'Confirm browser control before enabling', 'BROWSER_CONSENT_REQUIRED')
      }
      if ((enabled || changed) && !this.available(systemBrowser)[driver]) throw ApiError.conflict('Selected browser unavailable')
      const browserUse = { ...saved, schemaVersion: 1, enabled, driver, systemBrowser, revision: revision + 1 }
      return { settings: { ...current, browserUse }, result: undefined }
    }, (_, next) => {
      const changed = readPreferences(next)
      const reset = !changed.enabled || this.config?.driver !== changed.driver ||
        this.config.systemBrowser !== changed.systemBrowser
      this.config = changed
      if (!authorized) this.grants = new WeakMap()
      this.disconnected = false
      if (reset) this.resetTabs()
    })
    return this.status()
  }

  private record(event: BrowserActivity) {
    notifyBrowserControl(event)
    this.history.push(event)
    this.historyBytes += event.image?.length ?? 0
    // Bound memory across all sessions. Replays are never written to the transcript.
    while (this.history.length > 1024 || this.historyBytes > 24 * 1024 * 1024) {
      const expired = this.history.shift()!
      this.historyBytes -= expired.image?.length ?? 0
    }
    if (event.action !== 'frame') this.publish(event.sessionId, this.snapshot(event.sessionId))
  }

  snapshot(sessionId: string): BrowserSummary[] {
    const latest = new Map<string, BrowserSummary>()
    for (const event of this.history) {
      if (event.sessionId !== sessionId) continue
      const key = event.runId + ':' + event.tabId
      const { image: _image, ...metadata } = event
      const previous = latest.get(key)
      latest.delete(key)
      latest.set(key, { ...metadata, origin: metadata.origin ?? previous?.origin })
    }
    return [...latest.values()].slice(-16)
  }

  replay(sessionId: string, runId: string, tabId: string) {
    if (!this.config?.enabled || this.signal.aborted) return []
    const events: BrowserActivity[] = []
    let bytes = 0
    for (let i = this.history.length - 1; i >= 0 && events.length < 256; i--) {
      const event = this.history[i]!
      if (event.sessionId !== sessionId || event.runId !== runId || event.tabId !== tabId) continue
      bytes += event.image?.length ?? 0
      if (bytes > 8_388_608) break
      events.push(event)
    }
    return events.reverse()
  }

  active(sessionId: string) {
    return this.bindings.get(sessionId)?.bridge.active
  }

  forget(sessionId: string) {
    this.end(sessionId, undefined, true)
    for (let i = this.history.length - 1; i >= 0; i--) {
      const event = this.history[i]!
      if (event.sessionId === sessionId) {
        this.historyBytes -= event.image?.length ?? 0
        this.history.splice(i, 1)
      }
    }
    this.publish(sessionId, [])
  }

  private async create(sessionId: string) {
    this.signal.throwIfAborted()
    const bridge = await createBrowserMcpBridge({
      hostId: 'local', sessionId, captureKeyframes: true, blockedPorts: this.ports,
      drivers: {
        builtin: this.drivers.builtin ?? getBuiltinBrowserDriver(),
        system: async (...args) => {
          if (this.external) return this.external.driver(...args)
          const id = this.config?.systemBrowser
          if (id === 'auto' && this.drivers.system) return this.drivers.system(...args)
          const browser = id && this.selected(id)
          if (!browser) throw new Error('Selected browser unavailable')
          return createSystemBrowserDriver({ executable: browser.executable, headless: this.headless })(...args)
        },
      },
      onActivity: event => {
        if (!this.signal.aborted && this.config?.enabled) this.record(event)
      },
    })
    const port = Number(new URL(bridge.spec.url).port)
    this.ports.add(port)
    return {
      ...bridge,
      get active() { return bridge.active },
      dispose: async () => {
        try { await bridge.dispose() } finally { this.ports.delete(port) }
      },
    }
  }

  async openRuntime(
    sessionId: string,
    capabilities: RuntimeCapabilities,
    open: (servers?: McpServerSpec[]) => Promise<RuntimeSession>,
    isCurrent: (owner: RuntimeSession) => boolean = () => true,
  ) {
    if (!(await this.grant()) ||
        (capabilities.extensions.mcpHttp.state !== 'native' && capabilities.extensions.mcpStdio.state !== 'native')) {
      return open()
    }
    if (this.bindings.has(sessionId)) throw ApiError.conflict('Browser session already open')
    const bridge = await this.create(sessionId)
    try {
      this.signal.throwIfAborted()
      const owner = await open([bridge.specFor(capabilities, launcher())])
      if (this.signal.aborted || this.bindings.has(sessionId) || !isCurrent(owner)) await bridge.dispose()
      else this.bindings.set(sessionId, { owner, bridge, pending: new Set() })
      return owner
    } catch (error) {
      await bridge.dispose()
      throw error
    }
  }

  async prepareClaude(
    sessionId: string, owner: AbortSignal,
    mount: (spec: BrowserBridge['spec'] | undefined) => Promise<void>,
  ) {
    const pending = this.mounting.get(sessionId)
    if (pending) {
      if (pending.owner !== owner) throw ApiError.conflict('Browser owner changed')
      return pending.ready
    }
    const ready = this.mountClaude(sessionId, owner, mount)
    this.mounting.set(sessionId, { owner, ready })
    try {
      await ready
    } finally {
      this.mounting.delete(sessionId)
    }
  }

  private async mountClaude(
    sessionId: string, owner: AbortSignal,
    mount: (spec: BrowserBridge['spec'] | undefined) => Promise<void>,
  ) {
    const grant = await this.grant()
    owner.throwIfAborted()
    this.signal.throwIfAborted()
    const current = this.bindings.get(sessionId)
    if (current && current.owner !== owner) throw ApiError.conflict('Browser owner changed')
    if (!grant) {
      if (current) {
        try { await mount(undefined) } finally { await this.release(sessionId, owner) }
      }
      return
    }
    if (current) return
    const bridge = await this.create(sessionId)
    try {
      owner.throwIfAborted()
      this.signal.throwIfAborted()
      if (grant !== this.config) return await bridge.dispose()
      await mount(bridge.spec)
      owner.throwIfAborted()
      this.signal.throwIfAborted()
      if (grant !== this.config || this.bindings.has(sessionId)) {
        await mount(undefined)
        return await bridge.dispose()
      }
      const dispose = () => { void this.release(sessionId, owner) }
      owner.addEventListener('abort', dispose, { once: true })
      this.bindings.set(sessionId, {
        owner, bridge, pending: new Set(), detach: () => owner.removeEventListener('abort', dispose),
      })
    } catch (error) {
      await bridge.dispose()
      throw error
    }
  }

  submitted(sessionId: string, owner: AbortSignal, messageId: string) {
    const binding = this.bindings.get(sessionId)
    if (!this.config?.enabled || binding?.owner !== owner) return
    if (binding.pending.size >= 64) binding.pending.delete(binding.pending.values().next().value!)
    binding.pending.add(messageId)
  }

  /** Wait for CLI consumption. A queued input must never take ownership of the previous turn. */
  onClaudeInput(sessionId: string, owner: AbortSignal, ids: unknown[]) {
    const binding = this.bindings.get(sessionId)
    if (binding?.owner !== owner) return
    binding.bridge.endTurn()
    let current: string | undefined
    for (const id of ids) {
      if (typeof id === 'string' && binding.pending.delete(id)) current = id
    }
    if (current) this.begin(sessionId, owner, current)
  }

  begin(sessionId: string, owner: BrowserOwner, messageId: string) {
    const binding = this.bindings.get(sessionId)
    const config = this.config
    if (!config?.enabled || binding?.owner !== owner || this.signal.aborted) return
    return binding.bridge.beginTurn({
      turnId: randomUUID(), messageId, signal: this.signal, defaultDriver: config.driver,
      allowed: driver => this.bindings.get(sessionId) === binding &&
        this.config?.enabled === true && this.config.driver === driver,
    })
  }

  end(sessionId: string, owner?: BrowserOwner, cancelPending = false) {
    const binding = this.bindings.get(sessionId)
    if (!binding || (owner && binding.owner !== owner)) return
    if (cancelPending) binding.pending.clear()
    binding.bridge.endTurn()
  }

  async release(sessionId: string, owner: BrowserOwner) {
    const binding = this.bindings.get(sessionId)
    if (binding?.owner !== owner) return
    this.bindings.delete(sessionId)
    binding.detach?.()
    await binding.bridge.dispose()
  }

  async close() {
    if (this.external) this.disconnect(this.external, false)
    this.lifetime.abort()
    await Promise.allSettled([...this.mounting.values()].map(item => item.ready))
    await Promise.all([...this.bindings].map(([id, entry]) => this.release(id, entry.owner)))
    this.history.length = 0
    this.historyBytes = 0
  }
}
