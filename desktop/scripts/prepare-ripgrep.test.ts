// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import * as sidecarManager from '../electron/services/sidecarManager'
import { resolvePreparationTarget } from './sidecar-target'
import {
  extractArchive,
  getArchiveExtractCommands,
  getBundledRipgrepName,
  getRipgrepAsset,
  getRipgrepDownloadUrl,
  prepareRipgrep,
  RIPGREP_LICENSE_FILES,
  RIPGREP_VERSION,
  stageOfflineRipgrep,
  stageRipgrepLicenses,
} from './prepare-ripgrep'

vi.mock('node:child_process', { spy: true })

const tempDirs: string[] = []

afterEach(async () => {
  vi.mocked(execFileSync).mockReset()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await Promise.all(tempDirs.splice(0).map(dir =>
    rm(dir, { recursive: true, force: true })))
})

const supportedTargets = [
  'aarch64-apple-darwin',
  'x86_64-apple-darwin',
  'aarch64-pc-windows-msvc',
  'x86_64-pc-windows-msvc',
  'aarch64-unknown-linux-gnu',
  'x86_64-unknown-linux-gnu',
]

describe('prepare-ripgrep target mapping', () => {
  test('pins checksummed official assets for every desktop release target', () => {
    for (const target of supportedTargets) {
      const asset = getRipgrepAsset(target)
      expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(asset.archiveName).toContain(`ripgrep-${RIPGREP_VERSION}-`)
      expect(getRipgrepDownloadUrl(target)).toBe(
        `https://github.com/BurntSushi/ripgrep/releases/download/${RIPGREP_VERSION}/${asset.archiveName}`,
      )
    }
  })

  test('uses a static musl archive for the x64 Linux release', () => {
    expect(getRipgrepAsset('x86_64-unknown-linux-gnu').assetTriple).toBe(
      'x86_64-unknown-linux-musl',
    )
  })

  test('stages executables beside the matching sidecar', () => {
    expect(getBundledRipgrepName('aarch64-apple-darwin')).toBe(
      'rg',
    )
    expect(getBundledRipgrepName('x86_64-pc-windows-msvc')).toBe(
      'rg.exe',
    )
  })

  test('rejects unsupported targets', () => {
    expect(() => getRipgrepAsset('armv7-unknown-linux-gnu')).toThrow(
      'Unsupported target triple',
    )
  })

  test('stages the pinned ripgrep license set for offline builds', async () => {
    const fixtureDir = await mkdtemp(path.join(tmpdir(), 'agentmates-ripgrep-licenses-'))
    tempDirs.push(fixtureDir)

    const licensesDir = await stageRipgrepLicenses(fixtureDir)

    for (const fileName of RIPGREP_LICENSE_FILES) {
      expect(await readFile(path.join(licensesDir, fileName), 'utf8')).not.toHaveLength(0)
    }
  })
})

function linuxExecutable(arch: 'x64' | 'arm64') {
  const header = Buffer.alloc(64)
  header.writeUInt32BE(0x7f454c46)
  header[4] = 2
  header[5] = 1
  header.writeUInt16LE(arch === 'arm64' ? 0xb7 : 0x3e, 18)
  return header
}

function nativeExecutable(target: string) {
  const arm = target.startsWith('aarch64-')
  if (target.includes('-linux-')) return linuxExecutable(arm ? 'arm64' : 'x64')
  if (target.endsWith('-darwin')) {
    const header = Buffer.alloc(32)
    header.writeUInt32LE(0xfeedfacf)
    header.writeUInt32LE(arm ? 0x0100000c : 0x01000007, 4)
    header.writeUInt32LE(2, 12)
    return header
  }
  const header = Buffer.alloc(512)
  header.write('MZ')
  header.writeUInt32LE(0x80, 0x3c)
  header.write('PE', 0x80)
  header.writeUInt16LE(arm ? 0xaa64 : 0x8664, 0x80 + 4)
  header.writeUInt16LE(0x20b, 0x80 + 24)
  return header
}

describe('ripgrep preparation and offline staging', () => {
  const host = sidecarManager.resolveHostTriple()
  const foreign = host === supportedTargets[0] ? supportedTargets[1]! : supportedTargets[0]!

  async function cached(targetTriple: string, contents = nativeExecutable(targetTriple)) {
    vi.stubEnv('ECHOFLOW_RIPGREP_ARCHIVE', undefined)
    const download = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    const desktopRoot = await mkdtemp(path.join(tmpdir(), 'agentmates-offline-rg-'))
    tempDirs.push(desktopRoot)
    const dir = path.join(desktopRoot, 'resources', 'binaries')
    await mkdir(dir, { recursive: true })
    const asset = getRipgrepAsset(targetTriple)
    const binary = path.join(dir, getBundledRipgrepName(targetTriple))
    const manifest = path.join(dir, 'ripgrep-manifest.json')
    await writeFile(binary, contents)
    await chmod(binary, 0o755)
    const record = {
      targetTriple, archiveName: asset.archiveName, version: RIPGREP_VERSION,
      sha256: asset.sha256, binarySha256: createHash('sha256').update(contents).digest('hex'),
    }
    await writeFile(manifest, JSON.stringify(record))
    return { dir, binary, manifest, contents, record, download, options: { targetTriple, desktopRoot } }
  }

  test.each(supportedTargets)('reuses a pinned %s binary offline and repairs its licenses', async target => {
    const { dir, options, binary, download } = await cached(target)
    const licenses = path.join(dir, 'ripgrep-licenses')
    await mkdir(licenses)
    await writeFile(path.join(licenses, 'COPYING'), 'incomplete')
    await expect(prepareRipgrep(options)).resolves.toBe(binary)
    expect(download).not.toHaveBeenCalled()
    for (const name of RIPGREP_LICENSE_FILES) {
      const original = await readFile(path.join(import.meta.dirname, 'ripgrep-licenses', name))
      expect(await readFile(path.join(licenses, name))).toEqual(original)
    }
  })

  test('checks an explicit archive even with a valid cache and keeps the cache on failure', async () => {
    const { dir, options, binary, contents, download } = await cached(host)
    const archivePath = path.join(dir, 'ripgrep.tar.gz')
    await writeFile(archivePath, 'not an official ripgrep archive')
    await expect(prepareRipgrep({ ...options, archivePath })).rejects.toThrow('SHA256 mismatch')
    expect(await readFile(binary)).toEqual(contents)
    expect(download).not.toHaveBeenCalled()
  })

  test.each(['targetTriple', 'version', 'archiveName', 'sha256', 'binarySha256', 'source'])(
    'requires fresh release input when the cached %s is invalid', async field => {
      const { manifest, options, record, download } = await cached(host)
      const value = field === 'source' ? 'system-dev-fallback' : 'stale'
      await writeFile(manifest, JSON.stringify({ ...record, [field]: value }))
      await expect(prepareRipgrep(options)).rejects.toThrow('offline')
      expect(download).toHaveBeenCalledOnce()
    },
  )

  test('detects corruption beyond the header and preserves the cache if downloading fails', async () => {
    const { binary, contents, options, manifest, record } = await cached('x86_64-unknown-linux-gnu')
    const corrupt = Buffer.concat([contents, Buffer.from('corruption')])
    await writeFile(binary, corrupt)
    await expect(prepareRipgrep(options)).rejects.toThrow('offline')
    expect(await readFile(binary)).toEqual(corrupt)
    expect(JSON.parse(await readFile(manifest, 'utf8'))).toEqual(record)
  })

  test.each(['x64', 'arm64'] as const)('rejects a mismatched %s Linux ELF even with a matching digest', async arch => {
    const target = sidecarManager.resolveHostTriple('linux', arch)
    const { dir, options } = await cached(target, linuxExecutable(arch === 'x64' ? 'arm64' : 'x64'))
    await expect(stageOfflineRipgrep(dir, target, null)).rejects.toThrow('prepare:ripgrep')
    await expect(prepareRipgrep(options)).rejects.toThrow('offline')
  })

  const foreignCpus = [
    ['aarch64-apple-darwin', 'x86_64-apple-darwin'],
    ['x86_64-apple-darwin', 'aarch64-apple-darwin'],
    ['aarch64-pc-windows-msvc', 'x86_64-pc-windows-msvc'],
    ['x86_64-pc-windows-msvc', 'aarch64-pc-windows-msvc'],
  ] as const

  test.each(foreignCpus)('rejects a foreign CPU in the %s cache despite a matching digest', async (target, wrong) => {
    const { dir, options } = await cached(target, nativeExecutable(wrong))
    await expect(stageOfflineRipgrep(dir, target, null)).rejects.toThrow('prepare:ripgrep')
    await expect(prepareRipgrep(options)).rejects.toThrow('offline')
  })

  test.each(foreignCpus)('checks a %s PATH tool before invoking it or replacing a stale cache', async (target, wrong) => {
    vi.spyOn(sidecarManager, 'resolveHostTriple').mockReturnValue(target)
    const { dir, binary, manifest, contents } = await cached(wrong)
    const previous = await readFile(manifest)
    const system = path.join(dir, 'system-' + getBundledRipgrepName(target))
    await writeFile(system, contents, { mode: 0o755 })
    vi.mocked(execFileSync).mockReturnValue('ripgrep 15.0.0\n')
    await expect(stageOfflineRipgrep(dir, target, system)).rejects.toThrow('Failed to validate system ripgrep')
    expect(execFileSync).not.toHaveBeenCalled()
    expect(await readFile(binary)).toEqual(contents)
    expect(await readFile(manifest)).toEqual(previous)
    await writeFile(system, nativeExecutable(target))
    await stageOfflineRipgrep(dir, target, system)
    expect(execFileSync).toHaveBeenCalledOnce()
    expect(await readFile(binary)).toEqual(nativeExecutable(target))
    await stageOfflineRipgrep(dir, target, null)
  })

  test.each(['aarch64-pc-windows-msvc', 'aarch64-apple-darwin'])(
    'rejects a truncated executable and an incompatible format for %s', async target => {
      for (const bytes of [nativeExecutable(target).subarray(0, 7), linuxExecutable('arm64')]) {
        const { dir } = await cached(target, bytes)
        await expect(stageOfflineRipgrep(dir, target, null)).rejects.toThrow('prepare:ripgrep')
      }
    },
  )

  test('requires PE32+ even with a matching Windows machine type', async () => {
    const target = 'x86_64-pc-windows-msvc'
    const pe = nativeExecutable(target)
    pe.writeUInt16LE(0x10b, 0x80 + 24)
    const { dir } = await cached(target, pe)
    await expect(stageOfflineRipgrep(dir, target, null)).rejects.toThrow('prepare:ripgrep')
  })

  test.each([false, true])('accepts universal Mach-O only with the requested slice (fat64: %s)', async fat64 => {
    const target = 'aarch64-apple-darwin'
    const stride = fat64 ? 32 : 20
    const header = Buffer.alloc(8 + 2 * stride)
    header.writeUInt32BE(fat64 ? 0xcafebabf : 0xcafebabe)
    header.writeUInt32BE(2, 4)
    header.writeUInt32BE(0x01000007, 8)
    header.writeUInt32BE(0x0100000c, 8 + stride)
    const valid = await cached(target, header)
    await stageOfflineRipgrep(valid.dir, target, null)
    header.writeUInt32BE(1, 4)
    const foreignOnly = await cached(target, header)
    await expect(stageOfflineRipgrep(foreignOnly.dir, target, null)).rejects.toThrow('prepare:ripgrep')
    header.writeUInt32BE(3, 4)
    const truncated = await cached(target, header)
    await expect(stageOfflineRipgrep(truncated.dir, target, null)).rejects.toThrow('prepare:ripgrep')
  })

  test('reuses a complete pinned cross-target cache and refuses mismatched bytes', async () => {
    const { dir, binary } = await cached(foreign)
    await stageOfflineRipgrep(dir, foreign, null)
    await writeFile(binary, 'interrupted replacement')
    await expect(stageOfflineRipgrep(dir, foreign, process.execPath)).rejects.toThrow('prepare:ripgrep')
  })

  test('rejects a stale target when the system tool is absent or unusable', async () => {
    const { dir, binary, manifest, contents } = await cached(host)
    const stale = JSON.stringify({ targetTriple: foreign })
    await writeFile(manifest, stale)
    for (const systemRipgrep of [null, process.execPath, binary]) {
      await expect(stageOfflineRipgrep(dir, host, systemRipgrep)).rejects.toThrow('prepare:ripgrep')
    }
    expect(await readFile(binary)).toEqual(contents)
    expect(await readFile(manifest, 'utf8')).toBe(stale)
  })

  test.skipIf(process.platform !== 'linux')('refuses script shims in the offline cache and on PATH', async () => {
    const shim = Buffer.from('#!/bin/sh\necho "ripgrep 15.0.0"\n')
    const { dir, binary, manifest, record } = await cached(host, shim)
    await writeFile(manifest, JSON.stringify({ ...record, source: 'system-dev-fallback' }))
    await expect(stageOfflineRipgrep(dir, host, null)).rejects.toThrow('prepare:ripgrep')
    const system = path.join(dir, 'system-rg')
    await writeFile(system, shim, { mode: 0o755 })
    await rm(binary)
    await expect(stageOfflineRipgrep(dir, host, system)).rejects.toThrow('prepare:ripgrep')
    expect(await readdir(dir)).not.toContain('rg')
  })

  test.skipIf(process.platform === 'win32')('can stage and reuse a host-only offline tool', async () => {
    const { dir, binary, manifest, contents, options } = await cached(host)
    const system = path.join(dir, 'system-rg')
    await writeFile(system, contents, { mode: 0o755 })
    vi.mocked(execFileSync).mockReturnValueOnce('ripgrep 15.0.0\n')
    await rm(binary)
    await stageOfflineRipgrep(dir, host, system)
    expect(await readFile(binary)).toEqual(await readFile(system))
    expect((await readdir(dir)).sort()).toEqual(['rg', 'ripgrep-manifest.json', 'system-rg'])
    expect(JSON.parse(await readFile(manifest, 'utf8'))).toMatchObject({
      targetTriple: host, version: '15.0.0', source: 'system-dev-fallback',
    })
    await stageOfflineRipgrep(dir, host, null)
    await expect(prepareRipgrep(options)).rejects.toThrow('offline')
    await chmod(binary, 0o644)
    await expect(stageOfflineRipgrep(dir, host, null)).rejects.toThrow('prepare:ripgrep')
  })

  test('resolves both dependency preparation commands like the build and rejects missing flags', () => {
    vi.stubEnv('SIDECAR_TARGET_TRIPLE', '   ')
    vi.stubEnv('CARGO_BUILD_TARGET', ' ' + foreign + ' ')
    expect(resolvePreparationTarget([])).toBe(foreign)
    vi.stubEnv('SIDECAR_TARGET_TRIPLE', host)
    expect(resolvePreparationTarget([])).toBe(host)
    expect(resolvePreparationTarget(['--target-triple', ' ' + foreign + ' '])).toBe(foreign)
    expect(() => resolvePreparationTarget(['--target-triple'])).toThrow('--target-triple')
    expect(() => resolvePreparationTarget(['--target-triple', '  '])).toThrow('--target-triple')
  })
})

describe('prepare-ripgrep archive extraction', () => {
  test('keeps tar for tarballs on every platform', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      expect(getArchiveExtractCommands('/t/rg.tar.gz', '/t/out', platform)).toEqual([
        ['tar', '-xf', '/t/rg.tar.gz', '-C', '/t/out'],
      ])
    }
  })

  test('never hands a Windows zip to a PATH-resolved tar', () => {
    const commands = getArchiveExtractCommands(
      "C:\\Users\\O'Brien\\rg.zip",
      'C:\\Temp\\out',
      'win32',
      { SystemRoot: 'D:\\Windows' },
    )
    expect(commands.map(command => command[0])).toEqual([
      'D:\\Windows\\System32\\tar.exe',
      'powershell',
    ])
    expect(commands[1]?.at(-1)).toBe(
      "Expand-Archive -LiteralPath 'C:\\Users\\O''Brien\\rg.zip' -DestinationPath 'C:\\Temp\\out' -Force",
    )
  })

  test('tries unzip and then tar for zips off Windows', () => {
    expect(getArchiveExtractCommands('/t/rg.zip', '/t/out', 'darwin')).toEqual([
      ['unzip', '-q', '-o', '/t/rg.zip', '-d', '/t/out'],
      ['tar', '-xf', '/t/rg.zip', '-C', '/t/out'],
    ])
  })

  test('falls through when an extractor is missing or fails', async () => {
    const attempted: string[] = []
    await extractArchive([['missing'], ['broken'], ['works']], 'rg.zip', async ([command]) => {
      attempted.push(command!)
      if (command === 'missing') throw new Error('Executable not found in $PATH')
      return command === 'broken' ? 1 : 0
    })
    expect(attempted).toEqual(['missing', 'broken', 'works'])
  })

  test('reports every attempt when no extractor succeeds', async () => {
    await expect(extractArchive([['missing'], ['broken']], 'rg.zip', async ([command]) => {
      if (command === 'missing') throw new Error('Executable not found in $PATH')
      return 2
    })).rejects.toThrow(
      'Failed to extract rg.zip (missing: Executable not found in $PATH; broken exited 2)',
    )
  })
})
