import { describe, expect, test } from 'bun:test'
import { LEGACY_MOBILE_STORAGE_KEYS } from '../../../src/shared/brandCompatibility'
import { buildSocketOptions } from '../core/connection'
import type { Host } from '../core/types'
import {
  HostRepository,
  migrateRegistry,
  type Registry,
  type Storage,
} from './storage'

const registryKey = 'agentmates.hosts'
const credentialKey = (id: string) => `agentmates.host.${id}`
const hostA: Host = {
  id: 'host-a',
  name: '电脑 A',
  url: 'http://192.168.1.10:3456',
  auth: 'lan',
}
const hostB: Host = {
  id: 'host-b',
  name: '电脑 B',
  url: 'https://b.fixture.invalid',
  auth: 'remote',
}
const tokenA = 'fake-token-a'
const tokenB = 'fake-token-b'

type Operation = 'getItem' | 'setItem' | 'removeItem'
type Call = { operation: Operation; key: string; value?: string }

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** Every test gets isolated in-memory stores. No platform storage modules are imported. */
class MemoryStorage implements Storage {
  readonly values = new Map<string, string>()
  readonly calls: Call[] = []
  private failures: Partial<Record<Operation, Error>> = {}
  private pauses: Partial<
    Record<Operation, { entered: () => void; released: Promise<void> }>
  > = {}

  constructor(initial: Record<string, string> = {}) {
    for (const [key, value] of Object.entries(initial))
      this.values.set(key, value)
  }

  failNext(operation: Operation, message: string) {
    this.failures[operation] = new Error(message)
  }

  /** Suspend after the underlying data changed, before its asynchronous call resolves. */
  pauseAfterNext(operation: Operation) {
    const entered = deferred()
    const released = deferred()
    this.pauses[operation] = {
      entered: entered.resolve,
      released: released.promise,
    }
    return { reached: entered.promise, release: released.resolve }
  }

  private async checkpoint(operation: Operation) {
    const pause = this.pauses[operation]
    if (!pause) return
    delete this.pauses[operation]
    pause.entered()
    await pause.released
  }

  private record(call: Call) {
    this.calls.push(call)
    const failure = this.failures[call.operation]
    delete this.failures[call.operation]
    if (failure) throw failure
  }

  async getItem(key: string) {
    this.record({ operation: 'getItem', key })
    await this.checkpoint('getItem')
    return this.values.get(key) ?? null
  }

  async setItem(key: string, value: string) {
    this.record({ operation: 'setItem', key, value })
    this.values.set(key, value)
    await this.checkpoint('setItem')
  }

  async removeItem(key: string) {
    this.record({ operation: 'removeItem', key })
    this.values.delete(key)
    await this.checkpoint('removeItem')
  }
}

function setup(raw?: string) {
  const metadata = new MemoryStorage(
    raw === undefined ? {} : { [registryKey]: raw }
  )
  const secrets = new MemoryStorage()
  return {
    metadata,
    secrets,
    repository: new HostRepository(metadata, secrets),
  }
}

const persisted = (metadata: MemoryStorage): Registry =>
  JSON.parse(metadata.values.get(registryKey)!)

describe('host registry migration', () => {
  test('missing metadata produces an empty version 1 registry', async () => {
    expect(migrateRegistry(null)).toEqual({
      version: 1,
      hosts: [],
      selectedId: null,
    })
    const { repository, metadata, secrets } = setup()
    expect(await repository.load()).toEqual({
      version: 1,
      hosts: [],
      selectedId: null,
    })
    expect(metadata.values.size).toBe(0)
    expect(secrets.calls).toEqual([])
  })

  for (const version of [undefined, 0]) {
    test(`migrates ${version === undefined ? 'unversioned' : 'version 0'} metadata without changing host identity`, async () => {
      const raw = JSON.stringify({
        ...(version === undefined ? {} : { version }),
        hosts: [{ ...hostA, url: `${hostA.url}/` }, hostB],
        selectedId: hostB.id,
      })
      const { repository, metadata, secrets } = setup(raw)
      const expected: Registry = {
        version: 1,
        hosts: [hostA, hostB],
        selectedId: hostB.id,
      }

      expect(migrateRegistry(raw)).toEqual(expected)
      expect(await repository.load()).toEqual(expected)
      expect(persisted(metadata)).toEqual(expected)
      expect(secrets.calls).toEqual([])

      metadata.calls.length = 0
      expect(await repository.load()).toEqual(expected)
      expect(
        metadata.calls.filter((call) => call.operation !== 'getItem')
      ).toEqual([])
    })
  }

  test('strips unknown metadata fields and never rewrites legacy credentials into JSON', async () => {
    const raw = JSON.stringify({
      version: 0,
      hosts: [
        {
          ...hostA,
          token: 'legacy-host-token',
          credential: 'legacy-credential',
          extra: { apiKey: 'legacy-api-key' },
        },
      ],
      selectedId: hostA.id,
      token: 'legacy-root-token',
      futureField: true,
    })
    const { repository, metadata, secrets } = setup(raw)
    expect(await repository.load()).toEqual({
      version: 1,
      hosts: [hostA],
      selectedId: hostA.id,
    })
    const writes = metadata.calls.filter((call) => call.operation === 'setItem')
    expect(writes).toHaveLength(1)
    expect(writes[0].value).toBe(
      JSON.stringify({ version: 1, hosts: [hostA], selectedId: hostA.id })
    )
    expect(writes[0].value).not.toContain('legacy-')
    expect(secrets.calls).toEqual([])
    expect(await repository.credential(hostA.id)).toBeNull()
  })

  test('legacy host migration keeps private fields out of public metadata across edits and restart', async () => {
    for (const source of [registryKey, LEGACY_MOBILE_STORAGE_KEYS.hosts]) {
      const { repository, metadata, secrets } = setup()
      const raw = JSON.stringify({
        version: source === registryKey ? 0 : undefined,
        hosts: [{ ...hostA, extra: { apiKey: 'private-fixture' }, page: true }, hostB],
        selectedId: hostA.id, private: { token: 'private-fixture' },
      })
      metadata.values.set(source, raw)
      await repository.load()
      await repository.select(hostB.id)
      const expected: Registry = { version: 1, hosts: [hostA, hostB], selectedId: hostB.id }
      expect(await new HostRepository(metadata, secrets).load()).toEqual(expected)
      expect(persisted(metadata)).toEqual(expected)
      expect(metadata.calls.filter(call => call.operation === 'setItem').every(call =>
        call.key === registryKey && !call.value!.includes('private-fixture'))).toBe(true)
      if (source !== registryKey) expect(metadata.values.get(source)).toBe(raw)
      expect(secrets.calls).toEqual([])
    }
  })

  test('v1 extensions stay in storage when migrating an old key and returning public hosts', async () => {
    const { repository, metadata, secrets } = setup()
    const host = { ...hostB, addressUpdatedAt: 100 }
    const raw = JSON.stringify({
      version: 1, selectedId: hostB.id, extension: { id: 'large-id' }, claimSecret: 'private-fixture',
      hosts: [{ ...host, future: { enabled: true }, page: true, pairSecret: 'private-fixture' }],
    }).replace('"large-id"', '9007199254740993')
    metadata.values.set(LEGACY_MOBILE_STORAGE_KEYS.hosts, raw)
    const expected: Registry = { version: 1, selectedId: hostB.id, hosts: [host] }
    expect(await repository.load()).toEqual(expected)
    expect(await repository.select(hostB.id)).toEqual(expected)
    expect(await new HostRepository(metadata, secrets).load()).toEqual(expected)
    expect(metadata.values.get(LEGACY_MOBILE_STORAGE_KEYS.hosts)).toBe(raw)
    const saved = metadata.values.get(registryKey)!
    expect(saved).toContain('"extension":{"id":9007199254740993}')
    expect(saved).toContain('"future":{"enabled":true}')
    expect(saved).not.toContain('private-fixture')
    expect(saved).not.toContain('"page"')
  })

  test('an invalid selected ID falls back to the first retained host or null', () => {
    expect(
      migrateRegistry(
        JSON.stringify({ hosts: [hostA, hostB], selectedId: 'missing' })
      ).selectedId
    ).toBe(hostA.id)
    expect(
      migrateRegistry(JSON.stringify({ hosts: [], selectedId: hostA.id }))
        .selectedId
    ).toBeNull()
  })

  test('rounding cannot turn an unknown version into a v0 or v1 host migration', async () => {
    for (const version of ['1.0000000000000001', '1e-400']) {
      const raw = '{"version":' + version + ',"hosts":[],"extra":9007199254740993}'
      const { repository, metadata } = setup(raw)
      await expect(repository.load()).rejects.toThrow('版本')
      expect(metadata.values.get(registryKey)).toBe(raw)
      expect(metadata.calls.filter(call => call.operation !== 'getItem')).toEqual([])
    }
    for (const version of ['-0', '1.0', '10e-1'])
      expect(migrateRegistry('{"version":' + version + ',"hosts":[]}').version).toBe(1)
  })

  test('rejects future versions and preserves the complete original data', async () => {
    const raw = JSON.stringify({
      version: 2,
      hosts: [hostA],
      selectedId: hostA.id,
      future: { encrypted: 'fake-opaque-value' },
    })
    const { repository, metadata, secrets } = setup(raw)
    secrets.values.set(credentialKey(hostA.id), tokenA)
    expect(() => migrateRegistry(raw)).toThrow('更新的 App 版本')
    await expect(repository.load()).rejects.toThrow('更新的 App 版本')
    await expect(repository.add(hostB, tokenB)).rejects.toThrow(
      '更新的 App 版本'
    )
    await expect(repository.select(hostA.id)).rejects.toThrow('更新的 App 版本')
    await expect(repository.remove(hostA.id)).rejects.toThrow('更新的 App 版本')
    expect(metadata.values.get(registryKey)).toBe(raw)
    expect(
      metadata.calls.filter((call) => call.operation !== 'getItem')
    ).toEqual([])
    expect(secrets.calls).toEqual([])
    expect(secrets.values.get(credentialKey(hostA.id))).toBe(tokenA)
  })

  test('validates legacy metadata before writing the current key and retries a failed migration', async () => {
    const { repository, metadata, secrets } = setup()
    const legacyKey = LEGACY_MOBILE_STORAGE_KEYS.hosts
    const future = JSON.stringify({ version: 2, hosts: [hostA], selectedId: hostA.id, future: true })
    metadata.values.set(legacyKey, future)
    await expect(repository.load()).rejects.toThrow('更新的 App 版本')
    expect(metadata.values.get(legacyKey)).toBe(future)
    expect(metadata.values.has(registryKey)).toBe(false)
    expect(metadata.calls.filter(call => call.operation !== 'getItem')).toEqual([])

    const legacy = JSON.stringify({ version: 0, hosts: [hostA], selectedId: hostA.id, token: 'fake-legacy' })
    metadata.values.set(legacyKey, legacy)
    metadata.failNext('setItem', 'unavailable')
    await expect(repository.load()).rejects.toThrow('unavailable')
    expect(metadata.values.has(registryKey)).toBe(false)
    const migrated: Registry = { version: 1, hosts: [hostA], selectedId: hostA.id }
    expect(await repository.load()).toEqual(migrated)
    expect(persisted(metadata)).toEqual(migrated)
    expect(metadata.values.get(legacyKey)).toBe(legacy)
    const writes = metadata.calls.filter(call => call.operation === 'setItem')
    expect(writes.map(call => call.value)).toEqual([JSON.stringify(migrated), JSON.stringify(migrated)])
    expect(secrets.calls).toEqual([])
  })

  test('rejects duplicate or malformed hosts without overwriting their source', async () => {
    for (const hosts of [
      [hostA, hostA],
      [{ ...hostA, id: '../invalid' }],
      [{ ...hostB, url: 'http://public.fixture.invalid' }],
    ]) {
      const raw = JSON.stringify({ version: 0, hosts, selectedId: hostA.id })
      const { repository, metadata, secrets } = setup(raw)
      await expect(repository.load()).rejects.toThrow()
      expect(metadata.values.get(registryKey)).toBe(raw)
      expect(
        metadata.calls.filter((call) => call.operation !== 'getItem')
      ).toEqual([])
      expect(secrets.calls).toEqual([])
    }
  })

  test('a failed migration write leaves legacy bytes intact and can be retried', async () => {
    const raw = JSON.stringify({ hosts: [hostA], selectedId: hostA.id })
    const { repository, metadata, secrets } = setup(raw)
    metadata.failNext('setItem', 'metadata unavailable')
    await expect(repository.load()).rejects.toThrow('metadata unavailable')
    expect(metadata.values.get(registryKey)).toBe(raw)
    expect(secrets.calls).toEqual([])
    expect(await repository.load()).toEqual({
      version: 1,
      hosts: [hostA],
      selectedId: hostA.id,
    })
    expect(persisted(metadata).version).toBe(1)
  })
})

describe('host repository isolation and transactions', () => {
  test('v1 numeric extensions follow the surviving host through migration, edits and restart', async () => {
    const raw = JSON.stringify({
      version: 1, futureId: 'root', hosts: [
        { ...hostA, futureId: 'first' },
        { ...hostB, url: hostB.url + '/', futureId: 'second', extra: { ratio: 'precise' }, token: 'private-fixture' },
      ], selectedId: hostA.id,
    }).replace('"root"', '9007199254740995').replace('"first"', '9007199254740992')
      .replace('"second"', '9007199254740993').replace('"precise"', '0.1234567890123456789')
    const { repository, metadata, secrets } = setup(raw)
    secrets.values.set(credentialKey(hostB.id), tokenB)
    const loaded = await repository.load()
    expect(loaded.hosts[1].url).toBe(hostB.url)
    expect(JSON.stringify(loaded)).not.toContain('private-fixture')
    expect(metadata.values.get(registryKey)).toContain('"futureId":9007199254740993')
    await repository.select(hostB.id)
    await repository.remove(hostA.id)
    const before = metadata.values.get(registryKey)
    const pause = metadata.pauseAfterNext('setItem')
    const controller = new AbortController()
    const cancelled = repository.add(hostA, tokenA, controller.signal)
    await pause.reached
    controller.abort()
    pause.release()
    await expect(cancelled).rejects.toThrow('连接已取消')
    expect(metadata.values.get(registryKey)).toBe(before)
    await repository.add(hostA, tokenA)
    await repository.move(hostB.id, tokenB, { url: 'https://new.fixture.invalid', issuedAt: 200 })
    const restarted = new HostRepository(metadata, secrets)
    expect((await restarted.load()).hosts.map(host => host.id)).toEqual([hostB.id, hostA.id])
    const saved = metadata.values.get(registryKey)!
    expect(saved).toContain('"futureId":9007199254740995')
    expect(saved).toContain('"futureId":9007199254740993')
    expect(saved).toContain('"ratio":0.1234567890123456789')
    expect(saved).not.toContain('9007199254740992')
    expect(saved).not.toContain('private-fixture')
    expect(persisted(metadata).hosts[0].addressUpdatedAt).toBe(200)
    expect(persisted(metadata).hosts[1]).toEqual(hostA)
  })

  test('current host metadata and other fields survive select/add/remove without accepting page auth', async () => {
    const previous: Host = { ...hostB, future: { hint: 1 }, page: true, token: 'do-not-copy', addressUpdatedAt: 200 } as Host
    const { repository, metadata } = setup(JSON.stringify({ version: 1, hosts: [previous], selectedId: hostB.id, extra: 42 }))
    await repository.select(hostB.id)
    await repository.add(hostA, tokenA)
    await repository.remove(hostA.id)
    expect(persisted(metadata)).toEqual({
      version: 1, hosts: [{ ...hostB, future: { hint: 1 }, addressUpdatedAt: 200 }], selectedId: hostB.id, extra: 42,
    } as unknown as Registry)
  })

  test('out-of-order verified addresses, deletion, credential rotation and write failure are reconciled under the host lock', async () => {
    const { repository, metadata } = setup()
    await repository.add(hostB, tokenB)
    await repository.add(hostA, tokenA)
    const moved = { url: 'https://new.example.test', issuedAt: 200 }
    metadata.failNext('setItem', 'cannot write')
    await expect(repository.move(hostB.id, tokenB, moved)).rejects.toThrow('cannot write')
    expect(persisted(metadata).hosts[0]).toEqual(hostB)
    const [latest, stale] = await Promise.all([
      repository.move(hostB.id, tokenB, moved),
      repository.move(hostB.id, tokenB, { url: hostB.url, issuedAt: 100 }),
    ])
    expect(latest?.selectedId).toBe(hostA.id)
    expect(stale).toBeUndefined()
    expect(await repository.move(hostA.id, tokenA, moved)).toBeUndefined()
    expect((await repository.load()).hosts[0]).toEqual({ ...hostB, url: moved.url, addressUpdatedAt: 200 })
    await repository.remove(hostB.id)
    expect(await repository.move(hostB.id, tokenB, moved)).toBeUndefined()
    await repository.add(hostB, 'replacement')
    expect(await repository.move(hostB.id, tokenB, moved)).toBeUndefined()
    expect(persisted(metadata).hosts[1]).toEqual(hostB)
  })
  test('A and B credentials stay separate and are absent from every metadata write', async () => {
    const { repository, metadata, secrets } = setup()
    const taintedHost = {
      ...hostA,
      credential: 'injected-secret',
      token: 'injected-token',
    }
    await repository.add(taintedHost, tokenA)
    await repository.add(hostB, tokenB)
    await repository.select(hostA.id)

    expect(await repository.credential(hostA.id)).toBe(tokenA)
    expect(await repository.credential(hostB.id)).toBe(tokenB)
    expect(await repository.credential('unknown')).toBeNull()
    expect(await repository.load()).toEqual({
      version: 1,
      hosts: [hostA, hostB],
      selectedId: hostA.id,
    })
    expect([...secrets.values.keys()].sort()).toEqual([
      credentialKey(hostA.id),
      credentialKey(hostB.id),
    ])
    for (const call of metadata.calls.filter(
      (item) => item.operation === 'setItem'
    )) {
      expect(call.value).not.toContain('fake-token-')
      expect(call.value).not.toContain('injected-')
      expect(
        JSON.parse(call.value!).hosts.every(
          (host: Record<string, unknown>) =>
            Object.keys(host).sort().join(',') === 'auth,id,name,url'
        )
      ).toBe(true)
    }
  })

  test('concurrent adds and selection do not lose a host or select before its addition', async () => {
    const { repository, metadata } = setup()
    const [first, second, selected] = await Promise.all([
      repository.add(hostA, tokenA),
      repository.add(hostB, tokenB),
      repository.select(hostA.id),
    ])
    expect(first.hosts).toEqual([hostA])
    expect(second.hosts).toEqual([hostA, hostB])
    expect(selected).toEqual({
      version: 1,
      hosts: [hostA, hostB],
      selectedId: hostA.id,
    })
    expect(persisted(metadata)).toEqual(selected)
    expect(await repository.credential(hostA.id)).toBe(tokenA)
    expect(await repository.credential(hostB.id)).toBe(tokenB)
  })

  test('rejects a duplicate host without replacing its original credential', async () => {
    const { repository, metadata, secrets } = setup()
    await repository.add(hostA, tokenA)
    const before = metadata.values.get(registryKey)
    secrets.calls.length = 0
    await expect(
      repository.add({ ...hostA, name: '重复主机' }, 'replacement-token')
    ).rejects.toThrow('主机标识已存在')
    expect(metadata.values.get(registryKey)).toBe(before)
    expect(secrets.calls).toEqual([])
    expect(await repository.credential(hostA.id)).toBe(tokenA)
  })

  test('a failed credential write does not add metadata and the queue remains usable', async () => {
    const { repository, metadata, secrets } = setup()
    secrets.failNext('setItem', 'secret storage unavailable')
    await expect(repository.add(hostA, tokenA)).rejects.toThrow(
      'secret storage unavailable'
    )
    expect(metadata.values.size).toBe(0)
    expect(secrets.values.size).toBe(0)
    expect((await repository.add(hostB, tokenB)).hosts).toEqual([hostB])
  })

  test('a failed metadata add rolls back only the new credential and permits retry', async () => {
    const { repository, metadata, secrets } = setup()
    await repository.add(hostA, tokenA)
    const before = metadata.values.get(registryKey)
    metadata.failNext('setItem', 'metadata write failed')
    await expect(repository.add(hostB, tokenB)).rejects.toThrow(
      'metadata write failed'
    )
    expect(metadata.values.get(registryKey)).toBe(before)
    expect(secrets.values.get(credentialKey(hostA.id))).toBe(tokenA)
    expect(secrets.values.has(credentialKey(hostB.id))).toBe(false)
    expect((await repository.add(hostB, tokenB)).hosts).toEqual([hostA, hostB])
  })

  test('a failed selection leaves the selected host and both credentials intact', async () => {
    const { repository, metadata, secrets } = setup()
    await repository.add(hostA, tokenA)
    await repository.add(hostB, tokenB)
    metadata.failNext('setItem', 'selection write failed')
    await expect(repository.select(hostA.id)).rejects.toThrow(
      'selection write failed'
    )
    expect(persisted(metadata).selectedId).toBe(hostB.id)
    expect(secrets.values.get(credentialKey(hostA.id))).toBe(tokenA)
    expect(secrets.values.get(credentialKey(hostB.id))).toBe(tokenB)
    expect((await repository.select(hostA.id)).selectedId).toBe(hostA.id)
  })

  test('a failed legacy credential lookup can recover after unlock without rewriting either key', async () => {
    const { repository, secrets } = setup()
    secrets.values.set(LEGACY_MOBILE_STORAGE_KEYS.hostCredential(hostA.id), tokenA)
    const pause = secrets.pauseAfterNext('getItem')
    const first = repository.credential(hostA.id)
    await pause.reached
    secrets.failNext('getItem', 'locked')
    pause.release()
    await expect(first).rejects.toThrow('locked')
    expect(await repository.credential(hostA.id)).toBe(tokenA)
    expect(secrets.values.has(credentialKey(hostA.id))).toBe(false)
  })

  test('removal deletes only its target and preserves the other selected host', async () => {
    const { repository, metadata, secrets } = setup()
    await repository.add(hostA, tokenA)
    await repository.add(hostB, tokenB)
    secrets.values.set('unrelated-secret', 'unrelated-value')
    expect(await repository.remove(hostA.id)).toEqual({
      version: 1,
      hosts: [hostB],
      selectedId: hostB.id,
    })
    expect(persisted(metadata)).toEqual({
      version: 1,
      hosts: [hostB],
      selectedId: hostB.id,
    })
    expect(await repository.credential(hostA.id)).toBeNull()
    expect(await repository.credential(hostB.id)).toBe(tokenB)
    expect(secrets.values.get('unrelated-secret')).toBe('unrelated-value')
  })

  test('removing the selected host chooses the remaining host, then clears the last selection', async () => {
    const { repository, secrets } = setup()
    await repository.add(hostA, tokenA)
    await repository.add(hostB, tokenB)
    expect(await repository.remove(hostB.id)).toEqual({
      version: 1,
      hosts: [hostA],
      selectedId: hostA.id,
    })
    expect(await repository.credential(hostA.id)).toBe(tokenA)
    expect(await repository.remove(hostA.id)).toEqual({
      version: 1,
      hosts: [],
      selectedId: null,
    })
    expect(secrets.values.size).toBe(0)
  })

  test('failed credential removal preserves metadata and permits retry', async () => {
    const { repository, metadata, secrets } = setup()
    await repository.add(hostA, tokenA)
    const before = metadata.values.get(registryKey)
    secrets.failNext('removeItem', 'secret delete failed')
    await expect(repository.remove(hostA.id)).rejects.toThrow(
      'secret delete failed'
    )
    expect(metadata.values.get(registryKey)).toBe(before)
    expect(await repository.credential(hostA.id)).toBe(tokenA)
    expect((await repository.remove(hostA.id)).hosts).toEqual([])
  })

  test('failed metadata removal restores the target credential and preserves other hosts', async () => {
    const { repository, metadata } = setup()
    await repository.add(hostA, tokenA)
    await repository.add(hostB, tokenB)
    const before = metadata.values.get(registryKey)
    metadata.failNext('setItem', 'metadata delete failed')
    await expect(repository.remove(hostB.id)).rejects.toThrow(
      'metadata delete failed'
    )
    expect(metadata.values.get(registryKey)).toBe(before)
    expect(await repository.credential(hostB.id)).toBe(tokenB)
    expect(await repository.credential(hostA.id)).toBe(tokenA)
    expect((await repository.remove(hostB.id)).hosts).toEqual([hostA])
  })

  test('reading during removal never falls back to a superseded credential', async () => {
    const { repository, secrets } = setup()
    await repository.add(hostB, tokenB)
    secrets.values.set(LEGACY_MOBILE_STORAGE_KEYS.hostCredential(hostB.id), 'stale-token')
    const pause = secrets.pauseAfterNext('removeItem')
    const removal = repository.remove(hostB.id)
    await pause.reached
    const during = await repository.credential(hostB.id)
    pause.release()
    await removal
    expect(during).toBe(tokenB)
    expect(await repository.credential(hostB.id)).toBeNull()
  })

  test('a cached legacy credential stays retired while the registry write is pending', async () => {
    const { repository, secrets, metadata } = setup(
      JSON.stringify({ version: 1, hosts: [hostB], selectedId: hostB.id })
    )
    secrets.values.set(LEGACY_MOBILE_STORAGE_KEYS.hostCredential(hostB.id), 'stale-token')
    expect(await repository.credential(hostB.id)).toBe('stale-token')
    secrets.values.set(credentialKey(hostB.id), tokenB)
    expect(await repository.credential(hostB.id)).toBe(tokenB)

    const pause = metadata.pauseAfterNext('setItem')
    const removal = repository.remove(hostB.id)
    await pause.reached
    const during = await repository.credential(hostB.id)
    pause.release()
    await removal
    expect(during).toBeNull()
    expect(await repository.credential(hostB.id)).toBeNull()
  })

  for (const source of ['current', 'legacy', 'current with stale legacy']) {
    for (const failure of ['first delete', 'second delete', 'registry write']) {
      test(`${source} pairing survives restart after failed ${failure} and can be removed on retry`, async () => {
        const legacy = source === 'legacy'
        const first = { ...hostB, id: hostA.id, url: 'https://desk.fixture.invalid:8443' }
        const second = { ...hostB, url: 'https://desk.fixture.invalid:8444' }
        const registry: Registry = { version: 1, hosts: [first, second], selectedId: second.id }
        const metadata = new MemoryStorage({
          [legacy ? LEGACY_MOBILE_STORAGE_KEYS.hosts : registryKey]: JSON.stringify({
            ...registry, version: legacy ? 0 : 1,
          }),
        })
        const secretKey = legacy ? LEGACY_MOBILE_STORAGE_KEYS.hostCredential : credentialKey
        const secrets = new MemoryStorage({
          [secretKey(hostA.id)]: tokenA,
          [secretKey(hostB.id)]: tokenB,
        })
        if (source === 'current with stale legacy')
          secrets.values.set(LEGACY_MOBILE_STORAGE_KEYS.hostCredential(hostB.id), 'stale-token')
        const repository = new HostRepository(metadata, secrets)
        expect(await repository.load()).toEqual(registry)
        const pairing = repository.pairingSignal(hostB.id)
        const pause = failure === 'second delete' ? secrets.pauseAfterNext('removeItem') : null
        if (failure === 'first delete') secrets.failNext('removeItem', failure)
        if (failure === 'registry write') metadata.failNext('setItem', failure)
        const removal = repository.remove(hostB.id)
        if (pause) {
          await pause.reached
          secrets.failNext('removeItem', failure)
          pause.release()
        }
        await expect(removal).rejects.toThrow(failure)
        expect(pairing.aborted).toBe(false)

        const restarted = new HostRepository(metadata, secrets)
        const restored = await restarted.load()
        expect(restored).toEqual(registry)
        for (const host of restored.hosts) {
          const credential = await restarted.credential(host.id)
          const expected = host.id === first.id ? tokenA : tokenB
          expect(credential).toBe(expected)
          const socket = buildSocketOptions(host, credential!, 'session', 'native')
          expect(new URL(socket.url).host).toBe(new URL(host.url).host)
          expect(socket.headers?.Authorization).toBe(`Bearer ${expected}`)
        }
        expect(await repository.credential(hostB.id)).toBe(tokenB)
        const target = restarted.pairingSignal(hostB.id)
        const other = restarted.pairingSignal(hostA.id)
        await restarted.remove(hostB.id)
        expect(target.aborted).toBe(true)
        expect(other.aborted).toBe(false)
        expect(await restarted.credential(hostB.id)).toBeNull()
        const reloaded = new HostRepository(metadata, secrets)
        expect(await reloaded.load()).toEqual({ version: 1, hosts: [first], selectedId: first.id })
        expect(await reloaded.credential(hostA.id)).toBe(tokenA)
        expect(await reloaded.credential(hostB.id)).toBeNull()
      })
    }
  }

  test('cancelling an add while queued never writes that host or its credential', async () => {
    const { repository, metadata, secrets } = setup()
    const pause = secrets.pauseAfterNext('setItem')
    const first = repository.add(hostA, tokenA)
    await pause.reached
    const controller = new AbortController()
    const cancelled = repository.add(hostB, tokenB, controller.signal).then(
      () => null,
      (error: unknown) => error
    )
    controller.abort()
    pause.release()
    await first
    expect(await cancelled).toBeInstanceOf(Error)

    expect(persisted(metadata)).toEqual({
      version: 1,
      hosts: [hostA],
      selectedId: hostA.id,
    })
    expect(await repository.credential(hostA.id)).toBe(tokenA)
    expect(await repository.credential(hostB.id)).toBeNull()
    expect(
      secrets.calls.filter(
        (call) =>
          call.operation === 'setItem' && call.key === credentialKey(hostB.id)
      )
    ).toEqual([])
    expect(
      metadata.calls
        .filter((call) => call.operation === 'setItem')
        .every((call) => !call.value!.includes(hostB.id))
    ).toBe(true)
    expect((await repository.add(hostB, tokenB)).hosts).toEqual([hostA, hostB])
  })

  test('cancelling during a credential write rolls it back without altering existing metadata', async () => {
    const { repository, metadata, secrets } = setup()
    await repository.add(hostA, tokenA)
    const before = metadata.values.get(registryKey)
    const pause = secrets.pauseAfterNext('setItem')
    const controller = new AbortController()
    const cancelled = repository.add(hostB, tokenB, controller.signal).then(
      () => null,
      (error: unknown) => error
    )
    await pause.reached
    const credentialWasWritten = secrets.values.get(credentialKey(hostB.id))
    controller.abort()
    pause.release()
    expect(await cancelled).toBeInstanceOf(Error)

    expect(credentialWasWritten).toBe(tokenB)
    expect(metadata.values.get(registryKey)).toBe(before)
    expect(await repository.credential(hostB.id)).toBeNull()
    expect(await repository.credential(hostA.id)).toBe(tokenA)
    expect((await repository.load()).hosts).toEqual([hostA])
    expect((await repository.add(hostB, tokenB)).hosts).toEqual([hostA, hostB])
  })

  test('cancelling during a metadata write restores both stores to their previous state', async () => {
    const { repository, metadata, secrets } = setup()
    await repository.add(hostA, tokenA)
    const before = metadata.values.get(registryKey)
    const pause = metadata.pauseAfterNext('setItem')
    const controller = new AbortController()
    const cancelled = repository.add(hostB, tokenB, controller.signal).then(
      () => null,
      (error: unknown) => error
    )
    await pause.reached
    const inFlight = persisted(metadata)
    const credentialWasWritten = secrets.values.get(credentialKey(hostB.id))
    controller.abort()
    pause.release()
    expect(await cancelled).toBeInstanceOf(Error)

    expect(inFlight).toEqual({
      version: 1,
      hosts: [hostA, hostB],
      selectedId: hostB.id,
    })
    expect(credentialWasWritten).toBe(tokenB)
    expect(metadata.values.get(registryKey)).toBe(before)
    expect(await repository.credential(hostB.id)).toBeNull()
    expect(await repository.credential(hostA.id)).toBe(tokenA)
    expect((await repository.load()).selectedId).toBe(hostA.id)
    expect((await repository.add(hostB, tokenB)).hosts).toEqual([hostA, hostB])
  })
})
