import { spawnSync } from 'node:child_process'
import { lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { findAppBuilder, generateBlockmap, readBlockmap, sha512File } from './refresh-windows-update-metadata'

function verifyBlockChecksums(archive: string, entry: ReturnType<typeof readBlockmap>['entry']) {
  const result = spawnSync('python3', ['-I', '-c', `
import base64, hashlib, json, sys
entry = json.load(sys.stdin)
with open(sys.argv[1], 'rb') as archive:
    for size, expected in zip(entry['sizes'], entry['checksums']):
        block = archive.read(size)
        digest = hashlib.blake2b(block, digest_size=18).digest()
        if len(block) != size or base64.b64encode(digest).decode() != expected:
            sys.exit('block checksum mismatch')
    if archive.read(1):
        sys.exit('trailing bytes')
`, archive], { input: JSON.stringify(entry), encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`Invalid ${archive}.blockmap: ${result.error?.message ?? result.stderr.trim()}`)
  }
}

export async function verifyMacosBlockmap(archive: string) {
  const stat = lstatSync(archive)
  const blockmap = archive + '.blockmap'
  const current = readBlockmap(blockmap, 'macOS')
  const { entry } = current
  if (!stat.isFile() || !stat.size || current.version !== '2' || entry.name !== 'file'
    || entry.sizes.reduce((sum, size) => sum + size, 0) !== stat.size) {
    throw new Error(`Invalid macOS blockmap for final archive: ${blockmap}`)
  }

  if (!findAppBuilder() && process.platform !== 'darwin') {
    return verifyBlockChecksums(archive, entry)
  }

  const staging = mkdtempSync(join(tmpdir(), 'macos-blockmap-'))
  try {
    const reference = join(staging, 'reference.blockmap')
    const info = await generateBlockmap(archive, reference)
    if (info.size !== stat.size || info.sha512 !== await sha512File(archive)
      || !isDeepStrictEqual(current, readBlockmap(reference, 'macOS'))) {
      throw new Error(`macOS blockmap does not match final archive: ${blockmap}`)
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
