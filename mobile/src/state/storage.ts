import type { Host, Storage } from '../core/types'
import { normalizeHostUrl } from '../core/connection'
import { phoneId } from '../core/localRuntime'
import { LEGACY_MOBILE_STORAGE_KEYS } from '../../../src/shared/brandCompatibility'
import {
  parseStoredJson, stringifyStoredJson, updateStoredRecord, WorkspaceStorage, type WorkspaceStorageIssue,
} from './workspaceStorage'
import { NativeTaskDrafts } from './nativeTaskDrafts'

export type { Storage } from '../core/types'
export type Registry = { version: 1; hosts: Host[]; selectedId: string | null }
const key = 'agentmates.hosts'
const legacyKey = LEGACY_MOBILE_STORAGE_KEYS.hosts
const empty = (): Registry => ({ version: 1, hosts: [], selectedId: null })
const credentialKey = (id: string) => `agentmates.host.${id}`
const legacyCredentialKey = LEGACY_MOBILE_STORAGE_KEYS.hostCredential

// Unversioned and v0 metadata can contain private fields at any depth. Only v1 retains extensions.
function safeMetadata<T extends object>(stored: Record<string, unknown> | undefined, known: T) {
  const fields = updateStoredRecord(stored ?? {}, known)
  for (const field of ['token', 'credential', 'pairSecret', 'claimSecret', 'h5Token', 'page'])
    Reflect.deleteProperty(fields, field)
  return fields
}

function publicRegistry(registry: Registry): Registry {
  const hosts = registry.hosts.map(({ id, name, url, auth, addressUpdatedAt }) => ({
    id, name, url, auth, ...(addressUpdatedAt !== undefined && { addressUpdatedAt }),
  }))
  return { version: 1, hosts, selectedId: registry.selectedId }
}

export class Drafts {
  private values = new Map<string, string>()
  private tasks = new Map<string, NativeTaskDrafts>()
  readonly workspace: WorkspaceStorage
  constructor(private storage?: Storage, reportError?: (reason: WorkspaceStorageIssue) => void) {
    this.workspace = new WorkspaceStorage(storage, reportError)
  }
  native(id: string) {
    if (!this.storage || (id !== phoneId && !/^[a-zA-Z0-9_-]{1,100}$/.test(id))) return
    let tasks = this.tasks.get(id)
    if (!tasks) {
      tasks = new NativeTaskDrafts(id, this)
      this.tasks.set(id, tasks)
    }
    return tasks
  }
  get(key: string) {
    return this.values.get(key)
  }
  set(key: string, value: string) {
    this.values.set(key, value)
  }
  delete(key: string) {
    this.values.delete(key)
  }
  removeHost(id: string) {
    this.tasks.get(id)?.retire()
    this.tasks.delete(id)
    for (const key of this.values.keys())
      if (key.startsWith(`${id}:`)) this.values.delete(key)
    return this.workspace.removeHost(id)
  }
}

/** Version 0 is the initial, unversioned metadata shape. Credentials never migrate into JSON. */
export function migrateRegistry(raw: string | null): Registry {
  if (!raw) return empty()
  const value = parseStoredJson(raw)
  if (value.version !== undefined && value.version !== 0 && value.version !== 1)
    throw new Error('主机列表来自更新的 App 版本，请先升级')
  if (!Array.isArray(value.hosts))
    throw new Error('主机列表无法读取，原始数据已保留')
  const ids = new Set<string>()
  const hosts: Host[] = value.hosts.map((item: Record<string, unknown>) => {
    if (
      !item ||
      typeof item.id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(item.id) ||
      ids.has(item.id) ||
      typeof item.name !== 'string' ||
      typeof item.url !== 'string' ||
      !['lan', 'remote'].includes(String(item.auth))
    )
      throw new Error('主机列表格式无效，原始数据已保留')
    ids.add(item.id)
    const auth = item.auth as Host['auth']
    if (value.version === 1 && item.addressUpdatedAt !== undefined &&
        (!Number.isSafeInteger(item.addressUpdatedAt) || Number(item.addressUpdatedAt) <= 0))
      throw new Error('电脑地址更新时间无效，原始数据已保留')
    return safeMetadata(value.version === 1 ? item : undefined, {
      id: item.id,
      name: item.name,
      url: normalizeHostUrl(item.url, auth),
      auth,
    })
  })
  return safeMetadata(value.version === 1 ? value : undefined, {
    version: 1 as const,
    hosts,
    selectedId: ids.has(value.selectedId)
      ? value.selectedId
      : (hosts[0]?.id ?? null),
  })
}

export class HostRepository {
  private queue: Promise<unknown> = Promise.resolve()
  private pairings = new Map<string, AbortController>()
  constructor(
    private metadata: Storage,
    private secrets: Storage
  ) {}
  pairingSignal(id: string) {
    let pairing = this.pairings.get(id)
    if (!pairing) {
      pairing = new AbortController()
      this.pairings.set(id, pairing)
    }
    return pairing.signal
  }
  private transaction<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task)
    this.queue = result.catch(() => {})
    return result
  }
  private async readRegistry(persistMigration = false) {
    const current = await this.metadata.getItem(key)
    const raw = current ?? await this.metadata.getItem(legacyKey)
    const registry = migrateRegistry(raw)
    if (persistMigration && raw) {
      const migrated = stringifyStoredJson(registry)
      if (current !== migrated) await this.metadata.setItem(key, migrated)
    }
    return registry
  }
  load() {
    return this.transaction(async () => publicRegistry(await this.readRegistry(true)))
  }
  private legacySecretReads = new Map<string, Promise<string | null>>()
  async credential(id: string) {
    const current = await this.secrets.getItem(credentialKey(id))
    if (current !== null) return current
    let pending = this.legacySecretReads.get(id)
    if (!pending) {
      pending = this.secrets.getItem(legacyCredentialKey(id)).catch(error => {
        if (this.legacySecretReads.get(id) === pending) this.legacySecretReads.delete(id)
        throw error
      })
      this.legacySecretReads.set(id, pending)
    }
    return pending
  }
  add(host: Host, credential: string, signal?: AbortSignal) {
    return this.transaction(async () => {
      const checkCancelled = () => {
        if (signal?.aborted) throw new Error('连接已取消')
      }
      checkCancelled()
      const registry = await this.readRegistry()
      if (registry.hosts.some((item) => item.id === host.id))
        throw new Error('主机标识已存在')
      const candidate = updateStoredRecord(registry, {
        hosts: [...registry.hosts, { id: host.id, name: host.name, url: host.url, auth: host.auth }],
        selectedId: host.id,
      })
      const next = migrateRegistry(stringifyStoredJson(candidate))
      checkCancelled()
      await this.secrets.setItem(credentialKey(host.id), credential)
      try {
        checkCancelled()
        await this.metadata.setItem(key, stringifyStoredJson(next))
        if (signal?.aborted) {
          await this.metadata.setItem(key, stringifyStoredJson(registry))
          checkCancelled()
        }
      } catch (error) {
        await this.secrets.removeItem(credentialKey(host.id)).catch(() => {})
        throw error
      }
      return publicRegistry(next)
    })
  }
  /** Only called after the device-bound notice and the new session have both been verified. */
  move(id: string, credential: string, address: { url: string; issuedAt: number }) {
    const pairing = this.pairingSignal(id)
    return this.transaction(async () => {
      if (pairing.aborted) return
      const next = await this.readRegistry()
      const index = next.hosts.findIndex(host => host.id === id)
      const host = next.hosts[index]
      if (host?.auth !== 'remote' || !Number.isSafeInteger(address.issuedAt) ||
          address.issuedAt <= (host.addressUpdatedAt ?? 0) || !credential ||
          await this.credential(id) !== credential) return
      next.hosts[index] = updateStoredRecord(host, {
        url: normalizeHostUrl(address.url, 'remote'), addressUpdatedAt: address.issuedAt,
      })
      await this.metadata.setItem(key, stringifyStoredJson(next))
      return publicRegistry(next)
    })
  }
  select(id: string) {
    return this.transaction(async () => {
      const next = await this.readRegistry()
      if (!next.hosts.some((host) => host.id === id))
        throw new Error('主机不存在')
      next.selectedId = id
      await this.metadata.setItem(key, stringifyStoredJson(next))
      return publicRegistry(next)
    })
  }
  remove(id: string) {
    return this.transaction(async () => {
      const current = await this.readRegistry()
      const hosts = current.hosts.filter((host) => host.id !== id)
      const next: Registry = updateStoredRecord(current, {
        hosts,
        selectedId:
          current.selectedId === id
            ? (hosts[0]?.id ?? null)
            : current.selectedId,
      })
      const credential = await this.credential(id)
      try {
        // credential() reads outside the registry queue. Retire both legacy
        // fallbacks before a reader can observe the current key as missing.
        await this.secrets.removeItem(legacyCredentialKey(id))
        this.legacySecretReads.delete(id)
        await this.secrets.removeItem(credentialKey(id))
        await this.metadata.setItem(key, stringifyStoredJson(next))
      } catch (error) {
        if (credential !== null)
          await this.secrets.setItem(credentialKey(id), credential)
        throw error
      } finally {
        this.legacySecretReads.delete(id)
      }
      this.pairings.get(id)?.abort()
      this.pairings.delete(id)
      return publicRegistry(next)
    })
  }
}
