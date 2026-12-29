import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { PUBLIC_ACCESS_CONSENT_VERSION, type DesktopPublicAccessConfiguration, type DesktopPublicAccessStatus } from '../../src/lib/desktopHost/types'
import { DEFAULT_PUBLIC_ACCESS_PORT, isPublicAccessConfiguration, normalizePublicAccessOrigin, readCloudflareTunnelToken } from '../../src/lib/desktopHost/publicAccessConfiguration'
import { CloudflareTunnelError, publishedGatewayOrigin, startCloudflareTunnel, type CloudflareTunnel } from './cloudflareTunnel'
export { PUBLIC_ACCESS_CONSENT_VERSION } from '../../src/lib/desktopHost/types'

export type PublicAccessStatus = DesktopPublicAccessStatus
type Settings = Record<string, unknown> & Omit<DesktopPublicAccessConfiguration, 'tunnelToken'> & {
  version: number
  tunnelToken: string
  autoStart: boolean
  consentVersion: number
  migrationRequired: boolean
  /** Phones may upgrade to a direct (P2P) path; on unless the user turned it off. */
  p2pEnabled: boolean
}
type Backend = { request<T>(route: string, method: string, body?: unknown): Promise<T> }
type Options = {
  powerMonitor?: Pick<import('node:events').EventEmitter, 'on' | 'off'>
  directory: string
  backend: Backend
  desktopRoot?: string
  startTunnel?: typeof startCloudflareTunnel
  /** Called whenever the connection state or the P2P preference changes. */
  onState?: (status: PublicAccessStatus) => void
}
/** Settings files at this version or newer carry `p2pEnabled`. */
const SETTINGS_VERSION = 6
const CONTROLLED_ERRORS = ['runtime', 'network', 'configuration', 'proxy', 'token', 'route'] as const
type ControlledError = typeof CONTROLLED_ERRORS[number]
// Cloudflare normally pushes a dashboard tunnel's routes right after registration.
const ROUTE_WAIT_MS = 5_000
const GATEWAY_CHECK_INTERVAL_MS = 30_000

/** Retired private-network consent never silently becomes permission to publish a public tunnel. */
export function migratePublicAccessSettings(raw: unknown): Settings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid public access configuration')
  const value = raw as Record<string, unknown>
  if (value.mode === 'quick' || value.mode === 'named') {
    const config = { mode: value.mode, customUrl: value.customUrl, localPort: value.localPort, tunnelToken: value.tunnelToken,
      ...(value.requireCustomUrl !== undefined ? { requireCustomUrl: value.requireCustomUrl } : {}) }
    if (!isPublicAccessConfiguration(config)) throw new Error('Invalid public access configuration')
    return {
      ...value, ...config, customUrl: config.customUrl ? normalizePublicAccessOrigin(config.customUrl)! : '',
      tunnelToken: config.tunnelToken ?? '', version: Math.max(SETTINGS_VERSION, typeof value.version === 'number' ? value.version : 0),
      autoStart: value.autoStart === true, consentVersion: typeof value.consentVersion === 'number' ? value.consentVersion : 0,
      migrationRequired: value.migrationRequired === true,
      p2pEnabled: value.p2pEnabled !== false,
    }
  }
  if (value.mode !== undefined && !['tailscale', 'ngrok', 'custom'].includes(String(value.mode))) throw new Error('Invalid legacy public access configuration')
  const localPort = value.localPort === undefined ? DEFAULT_PUBLIC_ACCESS_PORT : value.localPort
  if (!Number.isInteger(localPort) || (localPort as number) < 1024 || (localPort as number) > 65535) throw new Error('Invalid saved listener port')
  if ((value.mode === 'custom' || value.mode === 'tailscale') && value.customUrl !== '' && !normalizePublicAccessOrigin(value.customUrl)) throw new Error('Invalid legacy public access configuration')
  const legacy = Object.keys(value).length > 0
  return {
    ...value,
    ...(legacy ? { legacyRemoteConfiguration: value.legacyRemoteConfiguration ?? { ...value } } : {}),
    version: Math.max(SETTINGS_VERSION, typeof value.version === 'number' ? value.version : 0),
    mode: 'quick', customUrl: '', localPort: localPort as number, tunnelToken: '',
    autoStart: false, consentVersion: 0, migrationRequired: legacy,
    p2pEnabled: value.p2pEnabled !== false,
  }
}

// Migration can project fields from newer releases. Only supported versions
// may be written or supply consent for a connection. A malformed older file
// can still be replaced by an explicit configure of that same file.
function parseSavedSettings(contents: string) {
  let value: unknown
  try { value = JSON.parse(contents) } catch { value = null }
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const version = record.version
  if ('schemaVersion' in record || (version !== undefined &&
    (typeof version !== 'number' || !Number.isInteger(version) || version < 0 || version > SETTINGS_VERSION))) {
    throw new Error('Unsupported public access configuration version')
  }
  try {
    return { settings: migratePublicAccessSettings(value), invalid: false }
  } catch {
    // Explicit repair starts without a tunnel or consent. Keep extensions
    // and respect any opt-out from direct connections.
    const settings = { ...record, ...migratePublicAccessSettings({}), p2pEnabled: record.p2pEnabled !== false }
    delete settings.requireCustomUrl
    return { settings, invalid: true }
  }
}

function sameConfiguration(saved: Settings, next: DesktopPublicAccessConfiguration) {
  return saved.mode === next.mode && saved.customUrl === next.customUrl &&
    !!saved.requireCustomUrl === !!next.requireCustomUrl &&
    saved.localPort === next.localPort && saved.tunnelToken === next.tunnelToken
}

export function classifyPublicAccessError(error: unknown): NonNullable<PublicAccessStatus['error']> {
  if (error && typeof error === 'object' && 'code' in error && (CONTROLLED_ERRORS as readonly string[]).includes(String(error.code))) {
    return error.code as ControlledError
  }
  return /configuration|invalid|consent|eaddrinuse|address already in use/i.test(String(error instanceof Error ? error.message : error)) ? 'configuration' : 'network'
}

/** Only controlled categories cross IPC; proxy credentials and upstream messages stay private. */
export async function readPublicAccessControlResponse<T>(response: Response): Promise<T> {
  if (response.ok) return await response.json() as T
  const value = await response.json().catch(() => ({})) as Record<string, unknown>
  const code = ['network', 'configuration', 'runtime', 'proxy'].includes(String(value.code))
    ? value.code as 'network' | 'configuration' | 'runtime' | 'proxy'
    : 'configuration'
  throw new CloudflareTunnelError(code, 'Remote connection request failed')
}

export class PublicAccessManager {
  private settings = migratePublicAccessSettings({})
  private previous?: string
  private invalid = false
  private readonly file: string
  private status: Pick<PublicAccessStatus, 'state' | 'publicUrl' | 'error' | 'phase' | 'diagnostic'>
  private generation = 0
  private wanted = false
  private disposed = false
  private pending: Promise<PublicAccessStatus> | null = null
  /** What `start` callers await: the attempt's outcome, or its first wait for a Cloudflare route. */
  private pendingResult: Promise<PublicAccessStatus> | null = null
  private pendingGeneration = 0
  private controller: AbortController | null = null
  private tunnel: CloudflareTunnel | null = null
  private readonly stoppingTunnels = new Set<CloudflareTunnel>()
  private readonly pendingStops = new Set<() => Promise<void>>()
  private unsubscribe: (() => void) | null = null
  private stopGatewayChecks?: () => void
  private retry: ReturnType<typeof setTimeout> | null = null
  private retryCount = 0
  private stopping = 0
  private stopUnconfirmed = false

  constructor(private options: Options) {
    this.file = path.join(options.directory, 'public-access-private.json')
    try {
      const contents = this.read()
      if (contents !== undefined) {
        const { settings, invalid } = parseSavedSettings(contents)
        this.previous = invalid ? contents : this.write(settings, contents)
        this.settings = settings
        this.invalid = invalid
      }
    } catch {
      this.invalid = true
    }
    this.status = { state: this.invalid || !this.isConfigured() ? 'unconfigured' : 'disabled', publicUrl: null,
      error: this.invalid ? 'configuration' : null, phase: null }
  }

  getStatus(): PublicAccessStatus {
    const { mode, customUrl, requireCustomUrl, localPort, migrationRequired, p2pEnabled, autoStart, consentVersion } = this.settings
    return { ...this.status, mode, customUrl, localPort, migrationRequired, p2pEnabled, autoStart, consentVersion, tokenSet: !!this.settings.tunnelToken,
      ...(requireCustomUrl ? { requireCustomUrl } : {}),
      tunnelId: readCloudflareTunnelToken(this.settings.tunnelToken)?.tunnelId ?? null }
  }

  private isConfigured() { return this.settings.mode === 'quick' || !!this.settings.tunnelToken }
  /** Every status change goes through here so the P2P endpoint follows the connection. */
  private update(patch: Partial<typeof this.status>) {
    const before = this.status.state
    Object.assign(this.status, patch)
    if (this.status.state !== before) this.options.onState?.(this.getStatus())
  }

  private read() {
    const stats = fs.lstatSync(this.file, { throwIfNoEntry: false })
    if (!stats) return undefined
    if (!stats.isFile() || stats.nlink !== 1) throw new Error('Invalid public access configuration file')
    return fs.readFileSync(this.file, 'utf8')
  }

  private currentSettings(repair = false) {
    if (this.invalid && (!repair || this.previous === undefined)) throw new Error('Invalid public access configuration')
    const contents = this.read()
    if (contents === this.previous) return { contents, settings: this.settings }
    // Merge independent edits, but never carry credentials or consent across
    // a deleted file, changed tunnel or a different repair target.
    if (this.invalid || contents === undefined) throw new Error('Public access configuration changed')
    const { settings, invalid } = parseSavedSettings(contents)
    if (invalid || !sameConfiguration(this.settings, settings) ||
      settings.consentVersion !== this.settings.consentVersion || settings.migrationRequired !== this.settings.migrationRequired) {
      throw new Error('Public access configuration changed')
    }
    return { contents, settings }
  }

  setP2PEnabled(enabled: boolean) {
    const { contents, settings } = this.currentSettings()
    if (settings.p2pEnabled === enabled) this.applySettings(settings, contents)
    else this.persist({ ...settings, p2pEnabled: enabled }, contents)
    return this.getStatus()
  }
  private current(generation: number) { return generation === this.generation && !this.disposed }

  async configure(configuration: DesktopPublicAccessConfiguration) {
    if (!isPublicAccessConfiguration(configuration)) throw new Error('Invalid public access configuration')
    const current = this.currentSettings(true)
    const next = {
      ...configuration, customUrl: configuration.customUrl ? normalizePublicAccessOrigin(configuration.customUrl)! : '',
      tunnelToken: configuration.tunnelToken || current.settings.tunnelToken,
    }
    if (!this.invalid && sameConfiguration(current.settings, next) && this.status.error !== 'configuration') {
      this.applySettings(current.settings, current.contents)
      return this.getStatus()
    }
    const stopped = this.stop()
    const generation = this.generation
    await stopped
    if (!this.current(generation)) throw new Error('Public access configuration interrupted')
    if (this.stopUnconfirmed) throw new Error('Remote gateway stop was not confirmed')
    const { contents, settings } = this.currentSettings(true)
    const updated = { ...settings, ...next, consentVersion: 0, migrationRequired: false }
    if (!next.requireCustomUrl) delete updated.requireCustomUrl
    this.persist(updated, contents)
    this.update({ error: null, state: this.isConfigured() ? 'disabled' : 'unconfigured' })
    return this.getStatus()
  }

  private write(next: Settings, expected: string | undefined) {
    const contents = JSON.stringify(next)
    fs.mkdirSync(this.options.directory, { recursive: true, mode: 0o700 })
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      fs.writeFileSync(temporary, contents, { mode: 0o600, flag: 'wx' })
      fs.chmodSync(temporary, 0o600)
      if (this.read() !== expected) throw new Error('Public access configuration changed')
      fs.renameSync(temporary, this.file)
    } catch (error) {
      fs.rmSync(temporary, { force: true })
      throw error
    }
    return contents
  }

  private persist(next: Settings, expected: string | undefined) {
    this.applySettings(next, this.write(next, expected))
  }

  private applySettings(next: Settings, contents: string | undefined) {
    const notify = this.settings.p2pEnabled !== next.p2pEnabled
    this.settings = next
    this.previous = contents
    this.invalid = false
    if (notify) this.options.onState?.(this.getStatus())
  }

  setAutoStart(enabled: boolean) {
    const { contents, settings } = this.currentSettings()
    this.persist({ ...settings, autoStart: enabled }, contents)
    return this.getStatus()
  }

  async restore() {
    if (this.settings.autoStart && this.settings.consentVersion === PUBLIC_ACCESS_CONSENT_VERSION && this.isConfigured()) {
      return this.startGateway(PUBLIC_ACCESS_CONSENT_VERSION, 'restore')
    }
    return this.getStatus()
  }

  start(consentVersion: number): Promise<PublicAccessStatus> {
    return this.startGateway(consentVersion, 'manual')
  }

  private startGateway(consentVersion: number, reason: 'manual' | 'restore' | 'restart'): Promise<PublicAccessStatus> {
    if (this.disposed) return Promise.resolve(this.getStatus())
    if (this.stopping || this.stopUnconfirmed) return Promise.reject(new Error('Remote gateway stop must be confirmed before enabling access'))
    if (consentVersion !== PUBLIC_ACCESS_CONSENT_VERSION || !this.isConfigured() || this.invalid) return Promise.reject(new Error('Configuration and current consent required'))
    if (this.pending) {
      if (this.pendingGeneration === this.generation) return this.pendingResult!
      const generation = this.generation
      return this.pending.then(() => this.current(generation) ? this.startGateway(consentVersion, reason) : this.getStatus())
    }
    if (this.status.state === 'online') return Promise.resolve(this.getStatus())
    if (this.retry) clearTimeout(this.retry)
    this.retry = null
    try {
      const { contents, settings } = this.currentSettings()
      if (reason === 'restore' && !settings.autoStart) {
        this.applySettings(settings, contents)
        return Promise.resolve(this.getStatus())
      }
      this.persist({ ...settings, consentVersion, migrationRequired: false }, contents)
    } catch {
      this.wanted = false
      this.update({ state: 'failed', error: 'configuration', phase: null })
      if (reason === 'manual') return Promise.reject(new Error('Invalid public access configuration'))
      return Promise.resolve(this.getStatus())
    }
    this.wanted = true
    let routeWaitStarted!: () => void
    const routeWait = new Promise<void>(resolve => { routeWaitStarted = resolve })
    const operation = this.connect(++this.generation, routeWaitStarted)
    const result = Promise.race([operation, routeWait.then(() => this.getStatus())])
    this.pending = operation
    this.pendingResult = result
    this.pendingGeneration = this.generation
    const clear = () => { if (this.pending === operation) { this.pending = null; this.pendingResult = null } }
    void operation.then(clear, clear)
    return result
  }

  /**
   * A dashboard tunnel's setup wizard offers its route step only after it sees this connector,
   * so the connector stays registered until a pushed route sends a hostname to the gateway.
   */
  private async waitForRoute(tunnel: CloudflareTunnel, port: number, generation: number, signal: AbortSignal, onWait: () => void) {
    let routes = await tunnel.publishedRoutes(null, { timeoutMs: ROUTE_WAIT_MS, signal })
    while (this.current(generation)) {
      const origin = routes && publishedGatewayOrigin(routes, port, this.settings.customUrl || undefined, this.settings.requireCustomUrl)
      if (origin) { this.update({ error: null }); return origin }
      this.update({ phase: 'routing', error: routes && (this.settings.requireCustomUrl || routes.some(route => route.hostname)) ? 'route' : null })
      onWait()
      const next = await tunnel.publishedRoutes(routes, { signal })
      if (next === routes && this.current(generation)) throw new CloudflareTunnelError('network', 'Cloudflare disconnected while waiting for a route')
      routes = next
    }
    return null
  }

  private async connect(generation: number, onRouteWait: () => void) {
    const controller = new AbortController()
    this.controller = controller
    this.update({ state: this.retryCount ? 'reconnecting' : 'connecting', error: null, phase: 'preparing', publicUrl: null, diagnostic: undefined })
    try {
      const { port } = await this.options.backend.request<{ port: number }>('/enable', 'POST', { port: this.settings.localPort })
      if (!this.current(generation)) return this.getStatus()
      if (port !== this.settings.localPort) throw new CloudflareTunnelError('configuration', 'Invalid fixed listener port configuration')
      const { proxyUrl } = await this.options.backend.request<{ proxyUrl: string | null }>('/network', 'GET')
      if (!this.current(generation)) return this.getStatus()
      const tunnel = await (this.options.startTunnel ?? startCloudflareTunnel)({
        mode: this.settings.mode, localPort: port,
        token: this.settings.mode === 'named' ? this.settings.tunnelToken : undefined,
        proxyUrl: proxyUrl || undefined, signal: controller.signal,
        onPhase: () => { if (this.current(generation)) this.update({ phase: 'connecting' }) },
        onDiagnostic: diagnostic => { if (this.current(generation)) this.update({ diagnostic }) },
      }, { desktopRoot: this.options.desktopRoot })
      if (!this.current(generation)) {
        this.stoppingTunnels.add(tunnel)
        try { await tunnel.stop(); this.stoppingTunnels.delete(tunnel) }
        catch { this.stopUnconfirmed = true; this.update({ state: 'failed', error: 'stop', publicUrl: null, phase: null }) }
        return this.getStatus()
      }
      this.tunnel = tunnel
      this.unsubscribe = tunnel.onExit(() => { if (this.current(generation) && this.wanted) void this.recoverAfterExit() })
      const publicUrl = this.settings.mode === 'named'
        ? await this.waitForRoute(tunnel, port, generation, controller.signal, onRouteWait)
        : tunnel.url
      if (!publicUrl || !this.current(generation)) return this.getStatus()
      await this.options.backend.request('/origin', 'PUT', { publicUrl })
      if (!this.current(generation)) return this.getStatus()
      this.update({ phase: 'checking' })
      let verified = false
      for (let attempt = 0; attempt < 3 && this.current(generation); attempt++) {
        verified = await this.verifyGateway()
        if (!this.current(generation)) return this.getStatus()
        if (verified) break
      }
      if (!verified) throw new CloudflareTunnelError(proxyUrl ? 'proxy' : 'network', 'The public hostname does not reach this remote gateway')
      const monitor = this.options.powerMonitor ?? (process.versions.electron ? (await import('electron')).powerMonitor : undefined)
      if (!this.current(generation)) return this.getStatus()
      this.update({ publicUrl, state: 'online', phase: null })
      this.retryCount = 0
      this.watchGateway(generation, monitor)
    } catch (error) {
      if (error instanceof CloudflareTunnelError && error.retryStop) {
        this.pendingStops.add(error.retryStop)
        this.stopUnconfirmed = true
        this.update({ state: 'failed', error: 'stop', phase: null, publicUrl: null })
      }
      if (!this.current(generation)) return this.getStatus()
      this.unsubscribe?.()
      this.unsubscribe = null
      const tunnel = this.tunnel
      this.tunnel = null
      controller.abort()
      let closed = !this.pendingStops.size
      if (tunnel) this.stoppingTunnels.add(tunnel)
      for (const closing of this.stoppingTunnels) {
        try { await closing.stop(); this.stoppingTunnels.delete(closing) } catch { closed = false }
      }
      const category = classifyPublicAccessError(error)
      // A network or proxy failure is retried with the same gateway, so phones
      // keep their resumable streams; anything final ends them.
      const retrying = closed && (category === 'network' || category === 'proxy') && this.canRetry()
      try {
        if (retrying) await this.options.backend.request('/disable', 'POST', { reason: 'restart' })
        else await this.options.backend.request('/disable', 'POST')
      } catch { closed = false }
      if (!this.current(generation)) return this.getStatus()
      if (!closed) {
        this.stopUnconfirmed = true
        this.update({ state: 'failed', error: 'stop', phase: null, publicUrl: null })
      } else {
        this.update({ state: retrying ? 'reconnecting' : 'failed', error: category, phase: null, publicUrl: null })
        if (retrying) this.scheduleRetry()
      }
    }
    return this.getStatus()
  }

  private async verifyGateway() {
    const result = await this.options.backend.request<{ ok: boolean }>('/verify', 'POST')
    return result.ok === true
  }

  private watchGateway(generation: number, monitor: Options['powerMonitor']) {
    if (!this.current(generation) || !this.tunnel || this.status.state !== 'online') return
    let timer: ReturnType<typeof setTimeout>
    let previousFailed = false
    let checking = false
    let resumed = false
    const schedule = () => {
      timer = setTimeout(check, GATEWAY_CHECK_INTERVAL_MS)
      timer.unref?.()
    }
    const check = async () => {
      if (!this.current(generation)) return
      if (checking) {
        resumed = true
        return
      }
      clearTimeout(timer)
      checking = true
      const reachable = await this.verifyGateway().catch(() => false)
      checking = false
      if (!this.current(generation)) return
      if (!reachable && previousFailed) return this.recoverAfterExit()
      previousFailed = !reachable
      if (resumed) {
        resumed = false
        void check()
      } else schedule()
    }
    schedule()
    monitor?.on('resume', check)
    this.stopGatewayChecks = () => {
      clearTimeout(timer)
      monitor?.off('resume', check)
    }
  }

  private canRetry() { return this.wanted && !this.disposed && !this.stopUnconfirmed }

  private scheduleRetry() {
    if (!this.canRetry()) return
    this.update({ state: 'reconnecting' })
    this.retry = setTimeout(() => {
      this.retry = null
      void this.startGateway(PUBLIC_ACCESS_CONSENT_VERSION, 'restart')
    }, Math.min(30_000, 1000 * 2 ** this.retryCount++))
    this.retry.unref?.()
  }

  private async recoverAfterExit() {
    const resume = this.wanted
    const stopped = this.stop({ restart: resume })
    const generation = this.generation
    this.wanted = resume
    await stopped
    if (this.current(generation) && resume && !this.stopUnconfirmed) this.scheduleRetry()
  }

  /**
   * `restart`: the gateway comes back right after (tunnel or sidecar recovery),
   * so phones keep their resumable session streams instead of starting over.
   */
  async stop(options: { restart?: boolean } = {}) {
    this.wanted = false
    const generation = ++this.generation
    this.stopGatewayChecks?.()
    this.stopGatewayChecks = undefined
    this.controller?.abort()
    this.controller = null
    this.unsubscribe?.()
    this.unsubscribe = null
    const tunnel = this.tunnel
    this.tunnel = null
    if (tunnel) this.stoppingTunnels.add(tunnel)
    if (this.retry) clearTimeout(this.retry)
    this.retry = null
    this.retryCount = 0
    // Keep an aborted startup single-flight until it settles. A late shutdown
    // failure must be observed before another connector may be launched.
    this.stopping++
    let closed = true
    try {
      for (const closing of this.stoppingTunnels) {
        try { await closing.stop(); this.stoppingTunnels.delete(closing) } catch { closed = false }
      }
      for (const retryStop of this.pendingStops) {
        try { await retryStop(); this.pendingStops.delete(retryStop) } catch { closed = false }
      }
      try {
        if (options.restart) await this.options.backend.request('/disable', 'POST', { reason: 'restart' })
        else await this.options.backend.request('/disable', 'POST')
      } catch { closed = false }
      if (generation === this.generation) {
        this.stopUnconfirmed = !closed
        // A restart resumes right after, so it never reads (or acts) as switched off.
        this.update({ publicUrl: null, phase: null, error: !closed ? 'stop' : this.invalid ? 'configuration' : null,
          state: !closed ? 'failed' : this.invalid ? 'unconfigured' : options.restart ? 'reconnecting' : this.isConfigured() ? 'disabled' : 'unconfigured' })
      }
    } finally { this.stopping-- }
    return this.getStatus()
  }

  async serverUnavailable() {
    const resume = this.wanted
    const stopped = this.stop({ restart: resume })
    const generation = this.generation
    this.wanted = resume
    await stopped
    if (generation === this.generation && resume && !this.stopUnconfirmed) this.update({ state: 'reconnecting' })
  }

  async serverChanged() {
    const resume = this.wanted
    const stopped = this.stop({ restart: resume })
    const generation = this.generation
    this.wanted = resume
    await stopped
    await this.pending?.catch(() => {})
    if (resume && this.current(generation) && !this.stopUnconfirmed) await this.startGateway(PUBLIC_ACCESS_CONSENT_VERSION, 'restart')
  }

  async dispose() {
    this.disposed = true
    const pending = this.pending
    await this.stop()
    // Startup owns connector cleanup until it returns a handle. Keep the host
    // alive until cancellation has finished its bounded shutdown and cleanup.
    await pending?.catch(() => {})
  }
}
