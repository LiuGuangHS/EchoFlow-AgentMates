import { ApiClient, ApiError, type FetchAdapter } from '../core/client'
import { isLocalHostname, normalizeHostUrl } from '../core/connection'
import type { Host } from '../core/types'
import type { HostRepository, Registry } from './storage'

export type AddressNotice = { hostId: string; addressProof: string }
export type AddressRecovery = 'checking' | 'failed' | 'expired' | 'repair'

export function addressNotice(data: Record<string, unknown> | null): AddressNotice | undefined {
  if (data?.eventType !== 'host_address' || typeof data.hostId !== 'string' ||
      !/^[\w-]{1,100}$/.test(data.hostId) || typeof data.addressProof !== 'string' ||
      !/^[A-Za-z0-9+/]{40,4096}={0,2}$/.test(data.addressProof)) return
  return { hostId: data.hostId, addressProof: data.addressProof }
}

/** The public gateway already retains SHA-256(native bearer), never the bearer itself. */
export async function openAddressProof(proof: string, credential: string): Promise<unknown> {
  const crypto = await import('expo-crypto')
  const sha256 = (input: string) => crypto.digestStringAsync(crypto.CryptoDigestAlgorithm.SHA256, input)
  const keyHex = await sha256('EchoFlow/mobile/host_address/v1:' + await sha256(credential))
  const key = await crypto.AESEncryptionKey.import(keyHex, 'hex')
  const bytes = await crypto.aesDecryptAsync(crypto.AESSealedData.fromCombined(proof), key)
  return JSON.parse(new TextDecoder().decode(bytes))
}

const fresh = (issuedAt: number, now: number) => Number.isSafeInteger(issuedAt) &&
  issuedAt <= now + 30_000 && issuedAt > now - 300_000

type Probe = { issuedAt: number; done: Promise<Registry | undefined>; checking: boolean }
const probes = new WeakMap<AbortSignal, Probe>()

/** Verify locally before constructing a client. Never use a push URL or route the probe through the old tunnel. */
export async function recoverHostAddress(
  host: Host,
  notice: AddressNotice,
  repository: HostRepository,
  fetch: FetchAdapter,
  options: {
    open?: typeof openAddressProof
    now?: () => number
    signal?: AbortSignal
    onStatus?: (status: AddressRecovery | undefined, issuedAt: number) => void
  } = {}
): Promise<Registry | undefined> {
  if (host.id !== notice.hostId || host.auth !== 'remote' || host.page || options.signal?.aborted) return
  const pairing = repository.pairingSignal(host.id)
  const credential = await repository.credential(host.id)
  if (!credential?.startsWith('native_')) return
  const now = options.now ?? Date.now
  const raw = await (options.open ?? openAddressProof)(notice.addressProof, credential)
  if (pairing.aborted || options.signal?.aborted || !raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const { hostId, url, issuedAt } = raw as Record<string, unknown>
  if (hostId !== host.id || typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt) || issuedAt > now() + 30_000 ||
      issuedAt <= (host.addressUpdatedAt ?? 0) || typeof url !== 'string' || url.length > 1024 ||
      normalizeHostUrl(url, 'remote') !== url || isLocalHostname(new URL(url).hostname)) return
  // Serialize authenticated candidates per pairing, without holding the storage lock across I/O.
  const previous = probes.get(pairing)
  if (previous && previous.issuedAt >= issuedAt) return
  const current = () => probes.get(pairing) === probe && !pairing.aborted && !options.signal?.aborted
  let status: AddressRecovery | undefined
  const done = Promise.resolve(previous?.done).catch(() => undefined).then(async () => {
    if (!current()) return
    const saved = (await repository.load()).hosts.find(item => item.id === host.id)
    if (saved?.auth !== 'remote' || issuedAt <= (saved.addressUpdatedAt ?? 0) ||
        await repository.credential(host.id) !== credential || !current()) return
    if (!fresh(issuedAt, now())) {
      status = 'expired'
      return
    }
    probe.checking = true
    options.onStatus?.('checking', issuedAt)
    try {
      const client = new ApiClient({ ...saved, url }, credential, { fetch, timeoutMs: 8000, bodyTimeoutMs: 8000 })
      await client.verify({ signal: options.signal })
      if (!current()) return
      if (!fresh(issuedAt, now())) {
        status = 'expired'
        return
      }
      return await repository.move(host.id, credential, { url, issuedAt })
    } catch (error) {
      status = error instanceof ApiError && error.status === 401 ? 'repair' : 'failed'
      throw error
    }
  })
  const probe: Probe = { issuedAt, done, checking: previous?.checking ?? false }
  probes.set(pairing, probe)
  try {
    return await done
  } finally {
    if (probes.get(pairing) === probe) {
      probes.delete(pairing)
      if (!pairing.aborted && (probe.checking || status)) {
        options.onStatus?.(options.signal?.aborted ? undefined : status, issuedAt)
      }
    }
  }
}
