import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { lockDirectoryGuard, lockSync } from '../../utils/lockfile.js'
import { decodeJsonText, parseStoredJson, stringifyJsonUpdate } from '../../utils/jsonRead.js'
import type { ConnectorDto, ConnectorInstallation } from '../../services/connectors/types.js'

export type ConnectorRecord = Partial<ConnectorDto> & { installation?: ConnectorInstallation, sharedCredentialsAcknowledged?: boolean }
export type ConnectorLease = {
  operationId: string
  assertHeld(): void
  isCurrent(): boolean
  release(): void
}
type Store = { schemaVersion: number, connectors: Record<string, ConnectorRecord>, [key: string]: unknown }

// A paused owner can resume before its renewal timer detects stale recovery.
// Fence both the timer and release against the original lock directory.
function lockOperation(root: string, id: string, operationId: string, onCompromised: () => void) {
  const key = createHash('sha256').update(id).digest('hex')
  const lockfilePath = join(root, `operation-${key}.lock`)
  const guard = lockDirectoryGuard(lockfilePath)
  // proper-lockfile indexes local timers by file, independently of lockfilePath.
  const release = lockSync(join(root, operationId), {
    realpath: false, lockfilePath, onCompromised, fs: guard.fs,
  })
  try { guard.claim() } catch (error) {
    release()
    throw error
  }
  return { inspect: guard.inspect, release }
}

export class ConnectorsPersistence {
  private readonly records: Store['connectors'] = {}
  private readonly saved = new Map<string, string>()
  readonly path: string

  constructor(private root: string) {
    this.path = join(root, 'state.json')
    for (const [id, record] of Object.entries(this.parseStore(this.readContents()).connectors)) this.restore(id, record)
  }

  private restore(id: string, record: ConnectorRecord) {
    this.saved.set(id, JSON.stringify(record))
    this.records[id] = { ...record, operation: undefined, verification: undefined, runtime: 'missing', connection: record.installed ? 'needs-auth' : 'disconnected',
      status: record.installed ? (record.enabled ? 'needs-auth' : 'disabled') : 'not-installed',
      ...(record.operation ? { error: 'Previous operation was interrupted. Check the connection again.' } : {}) }
  }

  // Refresh just this connector after admission. Another operation in this
  // process may still own live tools and progress on a different connector.
  refresh(id: string): boolean {
    const record = this.parseStore(this.readContents()).connectors[id]
    if (JSON.stringify(record) === this.saved.get(id)) return false
    if (record) this.restore(id, record)
    else {
      this.saved.delete(id)
      delete this.records[id]
    }
    return true
  }

  // action() returns synchronously. Hold a renewable per-connector lease from
  // admission through compensation, separately from the short state file lock.
  acquireOperation(id: string, onLost: () => void): ConnectorLease | undefined {
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    const operationId = randomUUID()
    let held = true
    let current = true
    let lock: ReturnType<typeof lockOperation>
    try {
      lock = lockOperation(this.root, id, operationId, () => { held = false; onLost() })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ELOCKED') return undefined
      throw error
    }
    return {
      operationId,
      assertHeld() {
        if (!current || !held) throw new Error('Connector operation lost')
        try { lock.inspect() } catch (error) {
          current = false
          onLost()
          throw error
        }
      },
      isCurrent: () => {
        if (!held || !current || this.get(id).operation?.id !== operationId) return false
        // A failed ownership check ends this attempt, even if a subsequent
        // read would succeed. Only a new admission can resume work.
        try {
          lock.inspect()
          const record = this.parseStore(this.readContents()).connectors[id]
          current = JSON.stringify(record) === this.saved.get(id)
        } catch { current = false }
        if (!current) onLost()
        return current
      },
      release() {
        if (!held) return
        held = false
        lock.release()
      },
    }
  }

  private readContents(): Buffer | undefined {
    try { return readFileSync(this.path) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Cannot read connector state; existing state was preserved')
    }
  }

  private parseStore(contents: Buffer | undefined): Store {
    let raw: unknown
    try { raw = contents === undefined ? { schemaVersion: 1, connectors: {} } : parseStoredJson(decodeJsonText(contents)) }
    catch { throw new Error('Cannot read connector state; existing state was preserved') }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid connector state')
    const value = raw as Store
    if (value.schemaVersion !== undefined && value.schemaVersion !== 0 && value.schemaVersion !== 1) {
      throw new Error('Unsupported connector state version; update the app before modifying connectors')
    }
    if (!value.connectors || typeof value.connectors !== 'object' || Array.isArray(value.connectors)) throw new Error('Invalid connector records')
    for (const record of Object.values(value.connectors)) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('Invalid connector record')
    }
    // v0 used the same record collection without an explicit schema marker.
    return { ...value, schemaVersion: 1 }
  }

  get(id: string): ConnectorRecord { return this.records[id] ?? {} }

  customIds(): string[] {
    return Object.keys(this.records).filter(id => /^custom-[a-f0-9]{24}$/.test(id) && this.get(id).custom)
  }

  set(id: string, record: ConnectorRecord, lease?: ConnectorLease): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    const release = lockSync(this.path, { realpath: false })
    try {
      const contents = this.readContents()
      const current = this.parseStore(contents)
      // Another process may own a newer installation or an in-flight operation.
      // Only merge disjoint changes; never restore a stale authorization.
      if (JSON.stringify(current.connectors[id]) !== this.saved.get(id)) {
        throw new Error('Connector state changed. Reload before retrying.')
      }
      const next = { ...this.get(id), ...record }
      current.connectors[id] = next
      for (const [key, entry] of Object.entries(current.connectors)) {
        if (entry.operation?.authUrl) {
          current.connectors[key] = { ...entry, operation: { ...entry.operation, authUrl: undefined } }
        }
      }
      const temporary = `${this.path}.${randomUUID()}.tmp`
      try {
        writeFileSync(temporary, stringifyJsonUpdate(current, contents), { mode: 0o600, flag: 'wx' })
        const latest = this.readContents()
        if (contents === undefined ? latest !== undefined : !latest?.equals(contents)) {
          throw new Error('Connector state changed. Reload before retrying.')
        }
        lease?.assertHeld()
        renameSync(temporary, this.path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          try { unlinkSync(temporary) } catch { /* no staged file */ }
        }
        throw error
      }
      this.saved.set(id, JSON.stringify(current.connectors[id]))
      this.records[id] = next
    } finally {
      release()
    }
  }
}
