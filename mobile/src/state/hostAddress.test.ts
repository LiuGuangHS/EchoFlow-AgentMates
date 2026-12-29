import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { addressNotice, recoverHostAddress } from './hostAddress'
import { HostRepository, type Storage } from './storage'
import { notificationData } from '../core/notifications'
import type { FetchAdapter } from '../core/client'

const host = { id: 'laptop', auth: 'remote' as const, name: 'fixture', url: 'https://old.example.test' }
const now = 1800000000000
const packet = { hostId: host.id, eventType: 'host_address', addressProof: 'A'.repeat(64) }
const signed = { hostId: host.id, url: 'https://new.example.test', issuedAt: now - 100 }
function memory(): Storage {
  const items = new Map<string, string>()
  return {
    getItem: async key => items.get(key) ?? null,
    setItem: async (key, value) => { items.set(key, value) },
    removeItem: async key => { items.delete(key) },
  }
}

test('APNs and Expo address data must carry an opaque proof, never a plain URL', () => {
  expect(addressNotice(notificationData({ identifier: 'one', content: { data: {} },
    trigger: { type: 'push', payload: packet } }))).toEqual({ hostId: host.id, addressProof: packet.addressProof })
  expect(addressNotice({ ...packet, addressProof: signed.url })).toBeUndefined()
  expect(addressNotice({ ...packet, eventType: 'decision' })).toBeUndefined()
})

test('unverified, expired, local, foreign, superseded and cancelled addresses cannot contact a candidate', async () => {
  const repository = new HostRepository(memory(), memory())
  await repository.add(host, 'native_fixture')
  const requests: string[] = []
  const fetch: FetchAdapter = async (url, init) => {
    requests.push(url)
    expect(init.headers.Authorization).toBe('Bearer native_fixture')
    expect(init.headers.Origin).toBe(signed.url)
    expect(init.credentials).toBe('omit')
    expect(init.redirect).toBe('error')
    return { url, ok: true, status: 200, redirected: false, text: async () => '{"authenticated":true}' }
  }
  for (const patch of [{ hostId: 'other' }, { url: 'https://127.0.0.1' }, { url: 'http://other.test' },
    { url: 'https://new.example.test/sessions' }, { issuedAt: now - 310000 }, { issuedAt: now + 31000 }]) {
    await recoverHostAddress(host, packet, repository, fetch, { open: async () => ({ ...signed, ...patch }), now: () => now })
      .catch(() => undefined)
  }
  const valid = { open: async () => signed, now: () => now }
  await recoverHostAddress(host, packet, repository, fetch, { ...valid, signal: AbortSignal.abort() })
  await recoverHostAddress({ ...host, addressUpdatedAt: now }, packet, repository, fetch, valid)
  expect(requests).toEqual([])
  const result = await recoverHostAddress(host, packet, repository, fetch, valid)
  expect(result?.hosts[0]?.url).toBe(signed.url)
  expect(requests).toEqual([signed.url + '/api/public-access/session'])
})

test('only the exact committed address of the current pairing can reconcile duty after restart', async () => {
  const secrets = memory()
  const repository = new HostRepository(memory(), secrets)
  const credential = 'native_fixture'
  await repository.add(host, credential)
  const committed = (await repository.move(host.id, credential, signed))!.hosts[0]!
  const reconciled: string[][] = []
  const requests: string[] = []
  const run = (open: () => Promise<unknown>, signal?: AbortSignal) => recoverHostAddress(committed, packet, repository, async url => {
    requests.push(url)
    throw Error('a committed proof must never start a second probe')
  }, {
    now: () => now + 310_000, open, signal,
    onCommitted: (url, token) => reconciled.push([url, token]),
  })
  await run(async () => ({ ...signed, issuedAt: signed.issuedAt - 1 }))
  await run(async () => ({ ...signed, url: host.url }))
  await run(async () => ({ ...signed, hostId: 'other' }))
  const controller = new AbortController()
  await run(async () => {
    controller.abort()
    return signed
  }, controller.signal)
  await run(async () => {
    await secrets.setItem('agentmates.host.laptop', 'native_replacement')
    return signed
  })
  await secrets.setItem('agentmates.host.laptop', credential)
  expect(reconciled).toEqual([])
  await run(async () => signed)
  expect(reconciled.splice(0)).toEqual([[signed.url, credential]])

  // The UI still has the prior host while a newer move or a re-pair commits.
  await repository.move(host.id, credential, { url: 'https://later.example.test', issuedAt: now })
  await run(async () => signed)
  await run(async () => {
    await repository.remove(host.id)
    await repository.add(host, 'native_replacement')
    return signed
  })
  expect(reconciled).toEqual([])
  expect(requests).toEqual([])
  expect((await repository.load()).hosts).toEqual([host])
})

test('only verified notices report progress, distinguishing network failure, denied pairing and recovery', async () => {
  const repository = new HostRepository(memory(), memory())
  await repository.add(host, 'native_fixture')
  const states: unknown[] = []
  const options = {
    now: () => now, open: async () => signed,
    onStatus: (status: unknown) => states.push(status),
  }
  const offline: FetchAdapter = async () => { throw new Error('offline') }
  await recoverHostAddress(host, packet, repository, offline, {
    ...options, open: async () => ({ ...signed, hostId: 'other' }),
  })
  expect(states).toEqual([])
  await recoverHostAddress(host, packet, repository, offline, {
    ...options, open: async () => ({ ...signed, issuedAt: now - 310000 }),
  })
  expect(states.splice(0)).toEqual(['expired'])
  await expect(recoverHostAddress(host, packet, repository, offline, options)).rejects.toThrow()
  expect(states.splice(0)).toEqual(['checking', 'failed'])
  const verify = (authenticated: boolean): FetchAdapter => async url => ({
    url, ok: true, status: 200, redirected: false, text: async () => JSON.stringify({ authenticated }),
  })
  await expect(recoverHostAddress(host, packet, repository, verify(false), options)).rejects.toThrow()
  expect(states.splice(0)).toEqual(['checking', 'repair'])
  expect((await repository.load()).hosts).toEqual([host])
  const controller = new AbortController()
  await expect(recoverHostAddress(host, packet, repository, async () => {
    controller.abort()
    throw new Error('cancelled')
  }, { ...options, signal: controller.signal })).rejects.toThrow()
  expect(states.splice(0)).toStrictEqual(['checking', undefined])
  await recoverHostAddress(host, packet, repository, verify(true), options)
  expect(states.splice(0)).toStrictEqual(['checking', undefined])
  await recoverHostAddress(host, packet, repository, offline, options)
  expect(states).toEqual([])
})

for (const exit of ['cancel', 'load error'] as const) {
  test(`a queued replacement clears inherited progress on ${exit} before its own probe`, async () => {
    const repository = new HostRepository(memory(), memory())
    await repository.add(host, 'native_fixture')
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const states: unknown[] = []
    const options = { now: () => now, onStatus: (status: unknown) => states.push(status) }
    const first = recoverHostAddress(host, packet, repository, async url => {
      started.resolve()
      await gate.promise
      return { url, ok: true, status: 200, redirected: false, text: async () => '{"authenticated":true}' }
    }, { ...options, open: async () => signed })
    await started.promise
    const controller = new AbortController()
    const next = recoverHostAddress(host, packet, repository, async () => {
      throw new Error('unexpected probe')
    }, { ...options, open: async () => ({ ...signed, issuedAt: now }), signal: controller.signal })
    await Bun.sleep(0)
    if (exit === 'cancel') controller.abort()
    else repository.load = async () => { throw new Error('read failed') }
    gate.resolve()
    expect(await first).toBeUndefined()
    if (exit === 'cancel') expect(await next).toBeUndefined()
    else await expect(next).rejects.toThrow('read failed')
    expect(states).toStrictEqual(['checking', undefined])
  })
}

for (const authenticated of [true, false]) {
  test(`a removed pairing cannot update a reused ID after late verification: ${authenticated}`, async () => {
    const repository = new HostRepository(memory(), memory())
    await repository.add(host, 'native_fixture')
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const states: unknown[] = []
    const options = { now: () => now, onStatus: (status: unknown) => states.push(status) }
    const first = recoverHostAddress(host, packet, repository, async url => {
      started.resolve()
      await gate.promise
      return { url, ok: true, status: 200, redirected: false, text: async () => JSON.stringify({ authenticated }) }
    }, { ...options, open: async () => signed })
    await started.promise
    await repository.remove(host.id)
    await repository.add(host, 'native_fixture')
    states.length = 0
    const next = recoverHostAddress(host, packet, repository, async url => ({
      url, ok: true, status: 200, redirected: false, text: async () => '{"authenticated":true}',
    }), { ...options, open: async () => ({ ...signed, url: 'https://replacement.test', issuedAt: now - 200 }) })
    await Bun.sleep(0)
    gate.resolve()
    await first.catch(() => undefined)
    await next
    expect((await repository.load()).hosts[0]?.url).toBe('https://replacement.test')
    expect(states).toStrictEqual(['checking', undefined])
  })
}

test('a foreground retry of the same proof survives a cancelled probe still settling', async () => {
  const repository = new HostRepository(memory(), memory())
  await repository.add(host, 'native_fixture')
  const started = Promise.withResolvers<void>()
  const late = Promise.withResolvers<void>()
  const controller = new AbortController()
  const options = { now: () => now, open: async () => signed }
  const first = recoverHostAddress(host, packet, repository, async url => {
    started.resolve()
    await late.promise
    return { url, ok: true, status: 200, redirected: false, text: async () => '{"authenticated":true}' }
  }, { ...options, signal: controller.signal })
  await started.promise
  controller.abort()
  const retry = recoverHostAddress(host, packet, repository, async url => ({
    url, ok: true, status: 200, redirected: false, text: async () => '{"authenticated":true}',
  }), options)
  await Bun.sleep(0)
  late.resolve()
  expect(await first).toBeUndefined()
  expect((await retry)?.hosts[0]?.url).toBe(signed.url)
  expect((await repository.load()).hosts[0]?.url).toBe(signed.url)
})

test('a newer signed address supersedes an outstanding probe and an old notification cannot probe again', async () => {
  const repository = new HostRepository(memory(), memory())
  await repository.add(host, 'native_fixture')
  const requests: string[] = []
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const fetch: FetchAdapter = async url => {
    requests.push(url)
    started.resolve()
    if (requests.length === 1) await gate.promise
    return { url, ok: true, redirected: false, status: 200, text: async () => '{"authenticated":true}' }
  }
  const states: unknown[] = []
  const run = (url: string, issuedAt: number) => recoverHostAddress(host, packet, repository, fetch, {
    onStatus: status => states.push(status),
    open: async () => ({ ...signed, url, issuedAt }), now: () => now,
  })
  const first = run('https://first.test', now - 30)
  await started.promise
  expect(states).toEqual(['checking'])
  const last = run('https://latest.test', now)
  const stale = run('https://older.test', now - 20)
  await Bun.sleep(0)
  const during = [...requests]
  gate.resolve()
  const results = await Promise.all([first, last, stale])
  expect(during).toHaveLength(1)
  expect(results[0]).toBeUndefined()
  expect(results[1]?.hosts[0]?.url).toBe('https://latest.test')
  expect(results[2]).toBeUndefined()
  await run('https://old.test', now - 10)
  expect(states).toStrictEqual(['checking', 'checking', undefined])
  expect(requests.map(value => new URL(value).hostname)).toEqual(['first.test', 'latest.test'])
})

test('a revoked, malformed or redirected session never changes the saved computer', async () => {
  const repository = new HostRepository(memory(), memory())
  await repository.add(host, 'native_fixture')
  for (const [redirected, authenticated] of [[false, false], [false, 'false'], [true, true]] as const) {
    await expect(recoverHostAddress(host, packet, repository, async url => ({
      url, redirected, status: 200, ok: true, text: async () => JSON.stringify({ authenticated }),
    }), { open: async () => signed, now: () => now })).rejects.toThrow()
    expect((await repository.load()).hosts).toEqual([host])
  }
})

test('the Expo AES adapter authenticates a Node-produced device envelope and rejects modified bytes or another credential', () => {
  execFileSync(process.execPath, ['--no-env-file', '-e', `
    import { mock } from 'bun:test'
    import assert from 'node:assert/strict'
    import { createHash, createCipheriv, randomBytes } from 'node:crypto'
    const sha = value => createHash('sha256').update(value).digest('hex')
    const credential = 'native_fixture'
    const key = Buffer.from(sha('EchoFlow/mobile/host_address/v1:' + sha(credential)), 'hex')
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const address = ${JSON.stringify(signed)}
    const bytes = Buffer.concat([iv, cipher.update(JSON.stringify(address)), cipher.final(), cipher.getAuthTag()])
    mock.module('expo-crypto', () => ({
      CryptoDigestAlgorithm: { SHA256: 'sha256' },
      digestStringAsync: async (_, input) => sha(input),
      AESEncryptionKey: { import: (value, encoding) => crypto.subtle.importKey('raw', Buffer.from(value, encoding), 'AES-GCM', false, ['decrypt']) },
      AESSealedData: { fromCombined: input => Buffer.from(input, 'base64') },
      aesDecryptAsync: async (packet, deviceKey) => new Uint8Array(await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: packet.subarray(0, 12),
      }, deviceKey, packet.subarray(12))),
    }))
    const { openAddressProof, recoverHostAddress } = await import(${JSON.stringify(import.meta.resolve('./hostAddress'))})
    const proof = bytes.toString('base64')
    assert.deepEqual(await openAddressProof(proof, credential), address)
    const saved = ${JSON.stringify(host)}
    const pairing = new AbortController()
    const repository = {
      pairingSignal: () => pairing.signal,
      credential: async () => credential,
      load: async () => ({ hosts: [saved] }),
      move: async (id, token, next) => {
        assert.equal(id, saved.id)
        assert.equal(token, credential)
        return { hosts: [{ ...saved, url: next.url, addressUpdatedAt: next.issuedAt }] }
      },
    }
    const moved = await recoverHostAddress(saved, { hostId: saved.id, addressProof: proof }, repository, async url => {
      assert.equal(url, address.url + '/api/public-access/session')
      return { url, ok: true, status: 200, redirected: false, text: async () => '{"authenticated":true}' }
    }, { now: () => address.issuedAt })
    assert.equal(moved.hosts[0].url, address.url)
    await assert.rejects(openAddressProof(proof, 'native_other'))
    bytes[12] ^= 1
    await assert.rejects(openAddressProof(bytes.toString('base64'), credential))
  `], { stdio: ['ignore', 'pipe', 'inherit'] })
})
