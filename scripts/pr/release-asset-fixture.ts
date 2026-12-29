import { gzipSync } from 'node:zlib'

// One BLAKE2b-18 block per fixture. Equal sizes force a byte check on architecture swaps.
export const macBlockChecksums: Record<string, string> = {
  'mac-x64.zip': 'AmzGaiiX6Jc9NYHn/zBhI96t',
  'mac-x64.dmg': 'oZNUx48zK5tsMt4hBdVw6VMK',
  'mac-arm64.zip': 'q14l5E7ZmScBiqrOii8F/x8V',
  'mac-arm64.dmg': '5uLcksJQob5Uq2pEuajSr8Qo',
}

export function releaseAssetBytes(name: string) {
  const suffix = name.match(/(mac-(?:x64|arm64)\.(?:zip|dmg))(\.blockmap)?$/)?.[1]
  if (!suffix) return Buffer.from(name)
  const bytes = Buffer.from(suffix.padEnd(13))
  if (!name.endsWith('.blockmap')) return bytes
  return gzipSync(JSON.stringify({
    version: '2', files: [{ name: 'file', offset: 0, sizes: [bytes.length], checksums: [macBlockChecksums[suffix]] }],
  }))
}
