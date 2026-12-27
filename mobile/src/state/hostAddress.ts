import type { FetchAdapter } from '../core/client'
import type { Host } from '../core/types'
import type { HostRepository } from './storage'
import { recoverHostAddress as recover, type AddressNotice, type AddressRecoveryOptions } from './hostAddressRecovery'

export { addressNotice, type AddressNotice, type AddressRecovery } from './hostAddressRecovery'

/** The public gateway already retains SHA-256(native bearer), never the bearer itself. */
export async function openAddressProof(proof: string, credential: string): Promise<unknown> {
  const crypto = await import('expo-crypto')
  const sha256 = (input: string) => crypto.digestStringAsync(crypto.CryptoDigestAlgorithm.SHA256, input)
  const keyHex = await sha256('EchoFlow/mobile/host_address/v1:' + await sha256(credential))
  const key = await crypto.AESEncryptionKey.import(keyHex, 'hex')
  const bytes = await crypto.aesDecryptAsync(crypto.AESSealedData.fromCombined(proof), key)
  return JSON.parse(new TextDecoder().decode(bytes))
}

export function recoverHostAddress(
  host: Host,
  notice: AddressNotice,
  repository: HostRepository,
  fetch: FetchAdapter,
  options: Partial<AddressRecoveryOptions> = {}
) {
  return recover(host, notice, repository, fetch, { ...options, open: options.open ?? openAddressProof })
}
