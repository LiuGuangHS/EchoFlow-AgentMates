import { createHash, createHmac, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  isImPlatform, isImPlatformList, SYNC_BATCH_LIMIT, watchRemoteExpiry,
  type RemoteHostHello, type RemoteLoginProvider, type RemoteSyncEntry,
} from '../../../src/server/services/remoteHostProtocol'
import { MARKET_OWNER_PATTERN, parseSkillId } from '../../../src/server/services/market/types'
import { PRODUCT_NAME } from '../../src/lib/productIdentity.generated'
import {
  canKeepSeparatePairing, readRemotePairLink, validRemoteId, type RemoteConnection, type RemoteError, type RemoteHostRequest,
  type RemoteHostResult, type RemoteImRequest, type RemoteImStatus, type RemoteSyncChoice,
} from '../../src/lib/desktopHost/remoteHosts'
import { RemoteHostProfiles, isNativeToken } from './remoteHostProfiles'
import {
  RemoteHostFault, RemoteSyncNotExecuted, hostRequest, negotiateHost, readLocalSyncCatalog, type HostCredential, type HostFetch,
} from './remoteHostConnection'
import { relayRemoteLogin, type ManualLogin } from './remoteHostLogin'
import { RemoteSkillTransfer } from './remoteSkillTransfer'
import { RemoteMcpTransfer } from './remoteMcpTransfer'
import type { RemoteView } from './remoteWorkspaceView'

type Dependencies = {
  store: () => RemoteHostProfiles
  transport: HostFetch
  local: () => Promise<{ baseUrl: string; token: string }>
  open: (address: string) => Promise<unknown>
  view: (baseUrl: string, token: string, expired: () => void, offline: () => void) => RemoteView
  changed: (connection: RemoteConnection) => void
}

type Pairing = {
  attempt: string
  name: string
  baseUrl: string
  controller: AbortController
  expiresAt: number
  stopExpiry: () => void
  claim?: { id: string; claimSecret: string }
  approved?: HostCredential
  busy: boolean
}
type Login = {
  controller: AbortController
  attempt?: string
  manual?: ManualLogin
  done?: Promise<Partial<RemoteHostResult>>
}
type SyncCandidate = { item: RemoteSyncEntry; key: string }
type Connection = {
  lifetime: AbortController
  credential: HostCredential
  hello: RemoteHostHello
  timer?: ReturnType<typeof setTimeout>
  stopExpiry?: () => void
  view?: RemoteView
  logins: Map<RemoteLoginProvider, Login>
  loginPanel?: number
  im?: AbortController
  sync?: AbortController
  preview?: AbortController
  batch?: { candidate: string; controller: AbortController }
  selection?: Map<string, SyncCandidate>
  skills?: RemoteSkillTransfer
  mcp?: RemoteMcpTransfer
}

function failure(error: unknown): RemoteError {
  return error instanceof RemoteHostFault ? error.code : 'failed'
}

function syncCandidate(connection: Connection, item: RemoteSyncEntry): SyncCandidate {
  const { hostId, deviceId } = connection.hello
  const { baseUrl, token } = connection.credential
  const payload = JSON.stringify([baseUrl, hostId, deviceId, item], (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(field => [field, value[field]]))
  })
  return { item, key: createHmac('sha256', token).update(payload).digest('hex') }
}

const revokedIm = { im: false, imControl: false, imSelection: false, imReconnect: false }

function marketVerification(source: unknown) {
  if (!source || typeof source !== 'object' || !('id' in source) || typeof source.id !== 'string') return
  const owner = source.id.startsWith('clawhub:') && 'owner' in source ? source.owner : undefined
  return {
    action: 'verify', marketId: source.id,
    version: 'version' in source ? source.version : undefined,
    owner: typeof owner === 'string' && MARKET_OWNER_PATTERN.test(owner) ? owner : undefined,
  }
}

function manualInstall(market: NonNullable<ReturnType<typeof marketVerification>>): RemoteSyncChoice['manualInstall'] {
  const identity = parseSkillId(market.marketId)
  if (!identity || typeof market.version !== 'string' || !market.version.trim()) return
  const skill = market.owner ? market.owner + '/' + identity.slug : identity.slug
  return { source: identity.source, skill, version: market.version }
}

function catalogFileDigest(data: unknown) {
  if (!data || typeof data !== 'object' || !('action' in data) || data.action !== 'file') return
  if (!('digest' in data) || typeof data.digest !== 'string' || !/^[a-f0-9]{64}$/.test(data.digest)) {
    throw new RemoteHostFault('failed')
  }
  return data.digest
}

function imSnapshot(result: Record<string, unknown>, capabilities: RemoteHostHello['capabilities'], status: boolean): RemoteImStatus {
  const { running, configured, busy } = result
  if (!Array.isArray(running) || !running.every(label => typeof label === 'string' && /^[a-z]{1,20}$/.test(label))) {
    throw new RemoteHostFault('failed')
  }
  if (!capabilities.imControl) return { running }
  if (!result.states || typeof result.states !== 'object' || Array.isArray(result.states)) throw new RemoteHostFault('failed')
  const states: NonNullable<RemoteHostResult['states']> = {}
  for (const [platform, state] of Object.entries(result.states)) {
    if (!isImPlatform(platform) ||
      !(state === 'connecting' || state === 'online' || state === 'offline' || state === 'expired' || state === 'reconnecting')) {
      throw new RemoteHostFault('failed')
    }
    states[platform] = state
  }
  if (capabilities.imReconnect && (!isImPlatformList(running) || running.some(platform => states[platform] !== 'online') ||
      Object.values(states).filter(state => state === 'online').length !== running.length)) throw new RemoteHostFault('failed')
  const snapshot = { running, states, imBusy: busy === true }
  if (status && (capabilities.imSelection || capabilities.imReconnect)) {
    if (!isImPlatformList(configured)) throw new RemoteHostFault('failed')
    return { ...snapshot, configured }
  }
  return snapshot
}

export class RemoteHostManager {
  private profiles?: RemoteHostProfiles
  private generation = 0
  private revision = 0
  private pending?: Pairing
  private connecting?: AbortController
  private current?: Connection
  private error?: RemoteError
  private localRecovery = false

  constructor(private deps: Dependencies) {
    try { this.profiles = deps.store() } catch { this.error = 'storage' }
  }

  get activeId() { return this.profiles?.activeId ?? (this.localRecovery ? 'local' : 'unavailable') }

  status(): RemoteConnection {
    return {
      generation: this.generation, revision: this.revision, activeId: this.activeId, profiles: this.profiles?.list() ?? [],
      hello: this.current?.hello, error: this.error,
      loginPanel: this.current?.loginPanel,
    }
  }

  private notify() {
    this.revision++
    this.deps.changed(this.status())
  }

  private storage<T>(fn: (store: RemoteHostProfiles) => T) {
    try {
      if (!this.profiles) throw new Error()
      return fn(this.profiles)
    } catch { throw new RemoteHostFault('storage') }
  }

  private cancelPair() {
    this.pending?.stopExpiry()
    this.pending?.controller.abort()
    this.pending = undefined
  }

  reset() {
    this.cancelPair()
    this.releaseConnection()
  }

  private releaseConnection() {
    this.generation++
    this.connecting?.abort()
    this.connecting = undefined
    const old = this.current
    this.current = undefined
    if (old) {
      clearTimeout(old.timer)
      old.stopExpiry?.()
      old.lifetime.abort()
      old.view?.close()
      old.selection?.clear()
    }
  }

  private disconnect(connection: Connection, error: RemoteError) {
    if (this.current !== connection) return
    if (!canKeepSeparatePairing(error) || this.pending?.baseUrl === connection.credential.baseUrl) this.cancelPair()
    this.releaseConnection()
    this.error = error
    this.notify()
  }

  private monitor(connection: Connection) {
    connection.stopExpiry?.()
    connection.stopExpiry = watchRemoteExpiry(connection.hello.expiresAt, () => this.disconnect(connection, 'expired'))
    if (connection.hello.expiresAt - Date.now() <= 20_000) return
    connection.timer = setTimeout(async () => {
      if (this.current !== connection) return
      if (connection.hello.expiresAt <= Date.now()) return this.disconnect(connection, 'expired')
      try {
        const hadIm = connection.hello.capabilities.im
        const hello = await negotiateHost(this.deps.transport, connection.credential, connection.lifetime.signal)
        if (this.current !== connection) return
        if (hadIm && !connection.hello.capabilities.im) Object.assign(hello.capabilities, revokedIm)
        if (JSON.stringify(connection.hello) !== JSON.stringify(hello)) {
          const previous = connection.hello.capabilities
          const next = hello.capabilities
          if (!next.login) {
            for (const login of connection.logins.values()) login.controller.abort()
            connection.loginPanel = undefined
          }
          if (!next.im || previous.imSelection !== next.imSelection || previous.imControl !== next.imControl ||
              previous.imReconnect !== next.imReconnect) {
            connection.im?.abort()
            connection.im = undefined
          }
          if (previous.settings !== next.settings || previous.extensions !== next.extensions ||
              previous.mcpAddRollback !== next.mcpAddRollback || previous.skillVersionBinding !== next.skillVersionBinding ||
              connection.hello.version !== hello.version) {
            connection.sync?.abort()
            connection.sync = undefined
            connection.batch = undefined
            connection.preview = undefined
            connection.selection = undefined
            connection.skills = undefined
            connection.mcp = undefined
          }
          connection.hello = hello
          this.notify()
        }
        this.monitor(connection)
      } catch (error) { this.disconnect(connection, failure(error)) }
    }, 20_000)
    connection.timer.unref?.()
  }

  private async select(id: string) {
    if (!this.profiles && id === 'local') {
      this.localRecovery = true
    } else {
      this.storage(store => store.select(id))
    }
    this.reset()
    this.error = this.profiles ? undefined : 'storage'
    this.notify()
    if (id === 'local') return
    const controller = new AbortController()
    this.connecting = controller
    try {
      const saved = this.profiles?.get(id)
      if (!saved || (saved.expiresAt && saved.expiresAt <= Date.now())) throw new RemoteHostFault('expired')
      const token = this.storage(store => store.token(id))
      if (!token) throw new RemoteHostFault('expired')
      const auth = { baseUrl: saved.baseUrl, token, hostId: saved.hostId, deviceId: saved.deviceId }
      const hello = await negotiateHost(this.deps.transport, auth, controller.signal)
      if (this.connecting !== controller) return
      const { hostId, deviceId, expiresAt } = hello
      if (!saved.hostId || !saved.deviceId || saved.expiresAt !== expiresAt || saved.token || saved.encryptedToken?.startsWith('v1:b64:')) {
        this.storage(store => store.update(id, { hostId, deviceId, expiresAt }))
      }
      const connection: Connection = { lifetime: controller, credential: { ...auth, hostId, deviceId }, hello, logins: new Map() }
      this.current = connection
      this.monitor(connection)
    } catch (error) {
      if (this.connecting === controller) this.error = failure(error)
    } finally {
      if (this.connecting === controller) {
        this.connecting = undefined
        this.notify()
      }
    }
  }

  private async pair(request: Extract<RemoteHostRequest, { action: 'pair' }>) {
    const link = readRemotePairLink(request.link)
    if (!link) throw new RemoteHostFault('incompatible')
    if (this.pending?.attempt === request.attempt) throw new RemoteHostFault('failed')
    this.cancelPair()
    const expiresAt = Date.now() + 5 * 60_000
    const pending: Pairing = {
      attempt: request.attempt, name: request.name.trim(), baseUrl: link.baseUrl,
      controller: new AbortController(), busy: false,
      expiresAt, stopExpiry: watchRemoteExpiry(expiresAt, () => {
        if (this.pending === pending) this.cancelPair()
      }),
    }
    this.pending = pending
    try {
      const { id, claimSecret } = await hostRequest(this.deps.transport, link.baseUrl, '/api/public-access/pair',
        pending.controller.signal, { name: `${PRODUCT_NAME} · ${pending.name}`, secret: link.secret, clientType: 'native' })
      if (pending !== this.pending || !validRemoteId(id) || !validRemoteId(claimSecret)) throw new RemoteHostFault('failed')
      pending.claim = { id, claimSecret }
    } catch (error) {
      if (this.pending === pending) this.cancelPair()
      throw error
    }
  }

  private async claim(attempt: string) {
    const pending = this.pending
    if (!pending?.claim || pending.attempt !== attempt || pending.busy) throw new RemoteHostFault('failed')
    pending.busy = true
    const { controller, baseUrl, name } = pending
    try {
      if (pending.expiresAt <= Date.now()) throw new RemoteHostFault('expired')
      if (!pending.approved) {
        const response = await hostRequest(this.deps.transport, baseUrl, '/api/public-access/claim', controller.signal, pending.claim)
        if (pending.expiresAt <= Date.now()) throw new RemoteHostFault('expired')
        if (response.status === 'pending') return 'pending'
        if (response.status !== 'approved' || !isNativeToken(response.token) || response.tokenType !== 'Bearer' ||
            response.deviceId !== pending.claim.id || typeof response.expiresAt !== 'number' ||
            !Number.isSafeInteger(response.expiresAt) || response.expiresAt <= Date.now()) throw new RemoteHostFault('expired')
        pending.expiresAt = Math.min(pending.expiresAt, response.expiresAt)
        pending.approved = { baseUrl, token: response.token, deviceId: pending.claim.id }
      }
      const { hostId, deviceId, expiresAt } = await negotiateHost(this.deps.transport, pending.approved, controller.signal)
      if (this.pending !== pending) throw new RemoteHostFault('failed')
      if (pending.expiresAt <= Date.now()) throw new RemoteHostFault('expired')
      const id = this.storage(store => store.pair({ hostId, name, deviceId, expiresAt, baseUrl }, pending.approved!.token))
      pending.stopExpiry()
      this.pending = undefined
      if (id === this.activeId) await this.select(id)
      else this.notify()
      return 'approved'
    } catch (error) {
      if (this.pending === pending && (failure(error) === 'expired' || failure(error) === 'incompatible')) this.cancelPair()
      throw error
    } finally {
      pending.busy = false
    }
  }

  private async operation(connection: Connection, path: string, input?: unknown, signal = connection.lifetime.signal) {
    const { credential } = connection
    try {
      if (connection.hello.expiresAt <= Date.now()) throw new RemoteHostFault('expired')
      return await hostRequest(this.deps.transport, credential.baseUrl, '/api/remote-host' + path, signal, input, credential)
    } catch (error) {
      const code = failure(error)
      if (code === 'expired' || code === 'incompatible') this.disconnect(connection, code)
      throw error
    }
  }

  private syncResult({ key }: SyncCandidate) {
    return this.profiles?.get(this.activeId)?.syncResults?.[key]
  }

  private catalogCandidate(connection: Connection, item: RemoteSyncEntry): SyncCandidate {
    if (item.kind !== 'skill' || typeof item.data !== 'string') return syncCandidate(connection, item)
    // The one-shot sidecar supplies the document, so both receipt formats are known.
    const digest = createHash('sha256').update(item.data).digest('hex')
    const compact = syncCandidate(connection, { kind: 'skill', name: item.name, data: { action: 'file', digest } })
    const legacy = syncCandidate(connection, item)
    const previous = this.syncResult(legacy)
    if (previous === 'unknown' || (previous && !this.syncResult(compact))) return legacy
    return { item, key: compact.key }
  }

  private async checkSkillResult(connection: Connection, item: RemoteSyncEntry, choice: RemoteSyncChoice, signal: AbortSignal) {
    const saved = choice.status
    choice.status = 'unknown'
    if (signal.aborted) return
    const source = item.data
    const digest = typeof source === 'string' ? createHash('sha256').update(source).digest('hex') : catalogFileDigest(source)
    const data = digest ? { action: 'verify', digest } : marketVerification(source)
    if (!data) return
    const result = await this.operation(connection, '/sync/preview', { kind: 'skill', name: item.name, data }, signal)
      .catch(() => undefined)
    if (signal.aborted || !result) return
    if (saved === 'unknown') {
      if (result.status === 'conflict') choice.sameName = true
      return
    }
    if (result.status === 'matched') choice.status = 'added'
    if (result.status === 'conflict') choice.status = 'conflict'
    if (result.status === 'missing') choice.status = 'ready'
  }

  private async checkSyncResults(connection: Connection, prior: Map<RemoteSyncChoice, SyncCandidate>, signal: AbortSignal) {
    const catalogs = new Map<string, Record<string, unknown> | null>()
    const checking = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
    for (const [choice, { item }] of prior) {
      if (item.kind === 'skill') {
        await this.checkSkillResult(connection, item, choice, checking)
        signal.throwIfAborted()
        continue
      }
      const path = item.kind === 'settings' ? '/api/settings/user' : '/api/providers'
      let catalog = catalogs.get(path)
      if (catalog === undefined) {
        try {
          catalog = await hostRequest(this.deps.transport, connection.credential.baseUrl, path, signal, undefined, connection.credential)
        } catch (error) {
          signal.throwIfAborted()
          if (failure(error) === 'expired') {
            this.disconnect(connection, 'expired')
            throw error
          }
          catalog = null
        }
        catalogs.set(path, catalog)
      }
      if (!catalog) continue
      if (item.kind === 'settings') {
        const fields = Object.entries(item.data as Record<string, unknown>)
        const matches = fields.length && fields.every(([key, value]) => isDeepStrictEqual(catalog[key], value))
        if (choice.status === 'unknown' && matches) choice.status = 'matched'
        if (choice.status === 'added' && !matches) choice.status = 'ready'
      } else {
        const list = catalog.providers
        if (!Array.isArray(list)) continue
        const name = item.name.trim()
        const exists = list.some(entry => typeof entry?.name === 'string' && entry.name.trim() === name)
        if (choice.status === 'unknown' && exists) choice.sameName = true
        if (choice.status === 'added' && !exists) choice.status = 'ready'
      }
    }
  }

  private async previewSync(connection: Connection) {
    if (connection.skills?.busy) throw new RemoteHostFault('failed')
    connection.preview?.abort()
    connection.selection = undefined
    const preview = new AbortController()
    connection.preview = preview
    const choices: RemoteSyncChoice[] = []
    connection.sync ??= new AbortController()
    const signal = AbortSignal.any([connection.lifetime.signal, connection.sync.signal])
    const reading = AbortSignal.any([signal, preview.signal])
    try {
      const items = await readLocalSyncCatalog(this.deps.transport, await this.deps.local(), reading)
      reading.throwIfAborted()
      const entries = new Map<string, SyncCandidate>()
      const prior = new Map<RemoteSyncChoice, SyncCandidate>()
      const saved = this.profiles?.get(this.activeId)?.syncResults
      const current = new Set<string>()
      let unlinkedFiles = false
      const names: string[] = []
      const servers: RemoteSyncEntry[] = []
      const { extensions, skillVersionBinding } = connection.hello.capabilities
      for (const item of items) {
        const id = randomUUID()
        const market = item.kind === 'skill' ? marketVerification(item.data) : undefined
        const blocked = !item.data || (market?.marketId.startsWith('clawhub:') && !market.owner) ||
          ((item.kind === 'mcp' || item.kind === 'skill') && !extensions)
        if (!blocked && item.kind === 'mcp') {
          servers.push(item)
          continue
        }
        if (!blocked && item.kind === 'skill' && typeof item.data === 'object' && item.data &&
            'action' in item.data && item.data.action === 'select') {
          names.push(item.name)
          continue
        }
        const choice: RemoteSyncChoice = { id, kind: item.kind, name: item.name, status: 'unsupported' }
        choices.push(choice)
        if (blocked && !(saved && item.kind === 'skill' && item.data)) continue
        const candidate = this.catalogCandidate(connection, item)
        const receipt = saved?.[candidate.key]
        if (item.kind === 'skill' && catalogFileDigest(item.data) && !receipt) unlinkedFiles = true
        if (blocked || (market?.version !== undefined && !skillVersionBinding)) {
          if (receipt) current.add(candidate.key)
          if (!blocked && market) {
            if (receipt === 'unknown') choice.status = 'unknown'
            else choice.manualInstall = manualInstall(market)
          }
          continue
        }
        choice.status = receipt ?? 'ready'
        if (receipt) prior.set(choice, candidate)
        else entries.set(id, candidate)
      }
      if (prior.size) await this.checkSyncResults(connection, prior, reading)
      reading.throwIfAborted()
      // A v1 HMAC cannot be attributed to a compact file until the user selects
      // it. Keep opaque successes across restarts, except confirmed deletions.
      if (unlinkedFiles && saved) {
        for (const key of Object.keys(saved)) current.add(key)
      }
      for (const [choice, candidate] of prior) {
        if (choice.status === 'ready') {
          current.delete(candidate.key)
          entries.set(choice.id, candidate)
        } else current.add(candidate.key)
      }
      if (!connection.batch && saved && saved === this.profiles?.get(this.activeId)?.syncResults) {
        this.storage(store => store.retainSyncResults(current))
      }
      connection.skills ??= new RemoteSkillTransfer(async (name, lifetime) => {
        const local = await this.deps.local()
        if (!local.token) throw new RemoteHostFault('failed')
        return hostRequest(this.deps.transport, local.baseUrl, '/api/remote-host/sync/skill-export',
          lifetime, { name, confirmed: true }, undefined, local.token)
      }, (path, input, lifetime) => this.operation(connection, path, input, lifetime), signal)
      const skills = connection.skills.list(names)
      connection.mcp ??= new RemoteMcpTransfer(
        (path, item) => this.operation(connection, path, item, signal),
        connection.hello.capabilities.mcpAddRollback,
      )
      const mcpChoices = connection.mcp.list(servers)
      connection.selection = entries
      return { choices, skills, mcpChoices }
    } finally {
      if (connection.preview === preview) connection.preview = undefined
    }
  }

  private async confirmSkillFile(
    connection: Connection, candidate: SyncCandidate, digest: string, choice: RemoteSyncChoice, signal: AbortSignal,
  ): Promise<RemoteSyncEntry | undefined> {
    const local = await this.deps.local()
    if (!local.token) throw new RemoteHostFault('failed')
    const { name } = candidate.item
    const { item, changed } = await hostRequest(this.deps.transport, local.baseUrl, '/api/remote-host/sync/skill-export',
      signal, { name, confirmed: true, digest }, undefined, local.token)
    signal.throwIfAborted()
    if (changed || !item || typeof item !== 'object' || !('kind' in item) || item.kind !== 'skill' ||
        !('name' in item) || item.name !== name || !('data' in item) || typeof item.data !== 'string' ||
        createHash('sha256').update(item.data).digest('hex') !== digest) {
      choice.status = 'changed'
      return
    }
    const file: RemoteSyncEntry = { kind: 'skill', name, data: item.data }
    const legacy = syncCandidate(connection, file)
    const previous = this.syncResult(legacy)
    if (!previous) return file

    // Only a confirmed absence permits this selection to proceed to a write.
    this.storage(store => store.recordSync(candidate.key, previous, legacy.key))
    const checked: RemoteSyncChoice = { ...choice, status: previous }
    await this.checkSkillResult(connection, candidate.item, checked, signal)
    signal.throwIfAborted()
    if (checked.status === 'ready') return file
    Object.assign(choice, checked)
  }

  private async applySync(connection: Connection, selection: string[]): Promise<Partial<RemoteHostResult>> {
    const entries = connection.selection
    if (!entries || !connection.sync || connection.batch || !selection.length ||
        selection.length > SYNC_BATCH_LIMIT || selection.some(id => !entries.has(id))) {
      throw new RemoteHostFault('failed')
    }
    const candidates = selection.map(id => entries.get(id)!)
    if (candidates.some(candidate => this.syncResult(candidate)) || new Set(candidates.map(candidate => candidate.key)).size !== selection.length) {
      throw new RemoteHostFault('failed')
    }
    connection.selection = undefined
    const batch = { candidate: selection[0]!, controller: new AbortController() }
    connection.batch = batch
    const lifetime = AbortSignal.any([connection.lifetime.signal, connection.sync.signal])
    const signal = AbortSignal.any([lifetime, batch.controller.signal])
    const choices: RemoteSyncChoice[] = candidates.map(({ item }, index) => ({
      id: selection[index]!, kind: item.kind, name: item.name, status: 'skipped',
    }))
    let processing: RemoteSyncChoice | undefined
    try {
      for (const [index, candidate] of candidates.entries()) {
        signal.throwIfAborted()
        const { key } = candidate
        const choice = choices[index]!
        processing = choice
        const digest = candidate.item.kind === 'skill' && catalogFileDigest(candidate.item.data)
        const item = digest ? await this.confirmSkillFile(connection, candidate, digest, choice, signal) : candidate.item
        signal.throwIfAborted()
        if (!item) continue
        // Older hosts silently drop the publisher during apply. Their strict verify command rejects owner.
        const check = item.kind === 'skill' && marketVerification(item.data)
        if (check && check.marketId.startsWith('clawhub:')) {
          const result = typeof check.owner === 'string' && check.owner
            ? await this.operation(connection, '/sync/preview', { ...item, data: check }, signal)
            : undefined
          signal.throwIfAborted()
          if (result?.status !== 'missing') {
            choice.status = result?.status === 'matched' || result?.status === 'conflict' ? 'conflict' : 'unsupported'
            continue
          }
        }
        const preview = await this.operation(connection, '/sync/preview', item, signal)
        signal.throwIfAborted()
        if (preview.status !== 'ready') {
          choice.status = preview.status === 'conflict' || preview.status === 'unsupported' ? preview.status : 'failed'
          continue
        }
        if (connection.hello.expiresAt <= Date.now()) throw new RemoteHostFault('expired')
        this.storage(store => store.recordSync(key, 'unknown'))
        choice.status = 'unknown'
        const { status } = await this.operation(connection, '/sync/apply', item, signal).catch(error => {
          if (error instanceof RemoteSyncNotExecuted && !signal.aborted) {
            this.storage(store => store.recordSync(key, undefined))
            choice.status = 'failed'
          }
          throw error
        })
        signal.throwIfAborted()
        if (status !== 'added' && status !== 'conflict' && status !== 'unsupported' && status !== 'failed') break
        choice.status = status
        this.storage(store => store.recordSync(key, status === 'added' ? 'added' : undefined))
      }
      return { choices }
    } catch (error) {
      lifetime.throwIfAborted()
      if (batch.controller.signal.aborted) return { choices, cancelled: true }
      if (processing?.status === 'skipped') processing.status = 'failed'
      return { choices, error: failure(error) }
    } finally {
      if (connection.batch === batch) connection.batch = undefined
    }
  }

  private async manageIm(request: RemoteImRequest, connection: Connection): Promise<Partial<RemoteHostResult>> {
    const capabilities = connection.hello.capabilities
    if (!capabilities.im || connection.im) throw new RemoteHostFault('failed')
    if (request.action === 'selectIm' && (!capabilities.imSelection || !isImPlatformList(request.platforms) || !request.platforms.length)) {
      throw new RemoteHostFault('failed')
    }
    if (request.action === 'reconnectIm' && (!capabilities.imReconnect || !isImPlatform(request.platform))) {
      throw new RemoteHostFault('failed')
    }
    if ((request.action === 'startIm' || request.action === 'stopIm') && !capabilities.imControl) throw new RemoteHostFault('failed')

    const controller = new AbortController()
    connection.im = controller
    const signal = AbortSignal.any([connection.lifetime.signal, controller.signal])
    const execute = async (path: string, input?: unknown) => {
      const result = await this.operation(connection, path, input, signal)
      signal.throwIfAborted()
      return imSnapshot(result, capabilities, path === '/im')
    }
    try {
      if (request.action === 'reconnectIm') {
        try {
          const result = await execute('/im/reconnect', { platform: request.platform })
          if (!result.states?.[request.platform]) throw new RemoteHostFault('failed')
          return result
        } catch (error) {
          if (signal.aborted || (error instanceof RemoteHostFault && error.status === 403)) throw error
          return { ...await execute('/im'), imUnconfirmed: request.platform }
        }
      }
      if (request.action === 'im') return await execute('/im')
      if (request.action === 'selectIm') return await execute('/im/select', { platforms: request.platforms })
      const path = { startIm: '/im/start', stopIm: '/im/stop', restartIm: '/im/restart' }[request.action]
      return await execute(path, {})
    } catch (error) {
      if (!signal.aborted && error instanceof RemoteHostFault && error.status === 403) {
        connection.hello = { ...connection.hello, capabilities: { ...connection.hello.capabilities, ...revokedIm } }
        this.notify()
      }
      throw error
    } finally {
      if (connection.im === controller) connection.im = undefined
    }
  }

  private async connected(request: RemoteHostRequest, connection: Connection): Promise<Partial<RemoteHostResult>> {
    switch (request.action) {
      case 'bounds': {
        if (!connection.view && request.bounds) {
          const { baseUrl, token } = connection.credential
          connection.view = this.deps.view(baseUrl, token, () => this.disconnect(connection, 'expired'),
            () => this.disconnect(connection, 'offline'))
          connection.view.setLoginHandler?.(() => {
            if (this.current !== connection) return
            connection.loginPanel = this.revision + 1
            this.notify()
          })
        }
        connection.view?.resize(request.bounds)
        return {}
      }
      case 'preview':
      case 'apply':
        if (!connection.hello.capabilities.settings) throw new RemoteHostFault('failed')
        return request.action === 'apply' ? this.applySync(connection, request.selection) : this.previewSync(connection)
      case 'cancelSync':
        if (connection.batch?.candidate !== request.candidate) throw new RemoteHostFault('failed')
        connection.batch.controller.abort()
        return {}
      case 'syncMcp':
        if (!connection.hello.capabilities.settings || !connection.hello.capabilities.extensions || !connection.mcp) {
          throw new RemoteHostFault('failed')
        }
        return { mcpChoice: await connection.mcp.run(request.candidate, request.operation) }
      case 'syncSkill':
        if (!connection.hello.capabilities.settings || !connection.hello.capabilities.extensions || !connection.skills) {
          throw new RemoteHostFault('failed')
        }
        return { skill: await connection.skills.run(request.candidate, request.operation) }
      case 'workspace': {
        if (!connection.hello.capabilities.projects) throw new RemoteHostFault('failed')
        const { items } = await this.operation(connection, '/workspace')
        if (!Array.isArray(items) || items.length > 12) throw new RemoteHostFault('incompatible')
        const workspace = items.map(item => {
          const { sessionId, title, directory, engine, model, branch, headSha, changedFiles } = item
          if (!validRemoteId(sessionId) || typeof title !== 'string' || typeof directory !== 'string' ||
              ![engine, model, branch, headSha].every(value => value === null || typeof value === 'string') ||
              !(changedFiles === null || Number.isSafeInteger(changedFiles) && changedFiles >= 0)) throw new RemoteHostFault('incompatible')
          return { sessionId, title, directory, engine, model, branch, headSha, changedFiles }
        })
        return { workspace }
      }
      case 'cancelLogin':
        for (const [provider, login] of connection.logins) {
          if (!request.provider || provider === request.provider) login.controller.abort()
        }
        return {}
      case 'waitLogin':
      case 'submitLogin': {
        const login = connection.logins.get(request.provider)
        if (!connection.hello.capabilities.login || login?.attempt !== request.attempt || !login.done) throw new RemoteHostFault('failed')
        if (request.action === 'waitLogin') return login.done
        if (!login.manual?.submit(request.callback)) throw new RemoteHostFault('failed')
        return {}
      }
      case 'manualLogin':
      case 'login': {
        const { provider } = request
        if (!connection.hello.capabilities.login || connection.logins.has(provider)) throw new RemoteHostFault('failed')
        const controller = new AbortController()
        const login: Login = { controller, attempt: request.action === 'manualLogin' ? request.attempt : undefined }
        connection.logins.set(provider, login)
        let ready!: (result: Partial<RemoteHostResult>) => void
        const link = new Promise<Partial<RemoteHostResult>>(resolve => { ready = resolve })
        login.done = relayRemoteLogin(provider, AbortSignal.any([controller.signal, connection.lifetime.signal]),
          (path, input, signal) => this.operation(connection, path, input, signal), this.deps.open,
          login.attempt ? manual => {
            login.manual = manual
            ready({ loginLink: { authorizeUrl: manual.authorizeUrl, port: manual.port } })
          } : undefined,
        ).then(() => ({}), error => {
          if (controller.signal.aborted && failure(error) !== 'loginUnknown') return { cancelled: true }
          return { error: failure(error) }
        }).finally(() => connection.logins.delete(provider))
        return login.attempt ? Promise.race([link, login.done]) : login.done
      }
      case 'im':
      case 'reconnectIm':
      case 'selectIm':
      case 'startIm':
      case 'stopIm':
      case 'restartIm': return this.manageIm(request, connection)
      default: throw new RemoteHostFault('failed')
    }
  }

  async request(request: RemoteHostRequest): Promise<RemoteHostResult> {
    let extra: Partial<RemoteHostResult> = {}
    try {
      if ('generation' in request && request.generation !== this.generation) throw new RemoteHostFault('failed')
      switch (request.action) {
        case 'status':
          if (this.activeId !== 'local' && !this.current && !this.connecting && !this.error) await this.select(this.activeId)
          break
        case 'pair':
          await this.pair(request)
          extra.pairing = 'pending'
          break
        case 'cancelPair':
          if (this.pending?.attempt === request.attempt) this.cancelPair()
          break
        case 'claim':
          extra.pairing = await this.claim(request.attempt)
          break
        case 'rename':
          this.storage(store => store.update(request.id, { name: request.name }))
          this.notify()
          break
        case 'forget':
          this.storage(store => store.forget(request.id))
          this.notify()
          break
        case 'switch':
          await this.select(request.id)
          break
        case 'reconnect':
          if (request.id !== this.activeId) throw new RemoteHostFault('failed')
          await this.select(request.id)
          break
        default: {
          const target = this.current
          if (!target || request.id !== this.activeId) throw new RemoteHostFault('expired')
          if (target.hello.expiresAt <= Date.now()) {
            this.disconnect(target, 'expired')
            throw new RemoteHostFault('expired')
          }
          extra = await this.connected(request, target)
          if (target !== this.current) throw new RemoteHostFault('failed')
        }
      }
    } catch (error) {
      extra = error instanceof DOMException && error.name === 'AbortError'
        ? { cancelled: true }
        : { error: failure(error) }
    }
    return { connection: this.status(), ...extra }
  }
}
