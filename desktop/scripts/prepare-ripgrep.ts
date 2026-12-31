import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveHostTriple } from '../electron/services/sidecarManager'
import { matchesLinuxExecutable, matchesMacExecutable, windowsPeHeader } from './native-architecture'
import { resolvePreparationTarget } from './sidecar-target'

export const RIPGREP_VERSION = '15.1.0'
export const RIPGREP_LICENSE_FILES = ['COPYING', 'LICENSE-MIT', 'UNLICENSE'] as const
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url))
const ripgrepLicenseSourceDirectory = path.join(scriptDirectory, 'ripgrep-licenses')

type RipgrepAsset = {
  assetTriple: string
  archiveName: string
  sha256: string
  executableName: 'rg' | 'rg.exe'
}

const RIPGREP_ASSETS: Record<string, RipgrepAsset> = {
  'aarch64-apple-darwin': {
    assetTriple: 'aarch64-apple-darwin',
    archiveName: `ripgrep-${RIPGREP_VERSION}-aarch64-apple-darwin.tar.gz`,
    sha256: '378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715',
    executableName: 'rg',
  },
  'x86_64-apple-darwin': {
    assetTriple: 'x86_64-apple-darwin',
    archiveName: `ripgrep-${RIPGREP_VERSION}-x86_64-apple-darwin.tar.gz`,
    sha256: '64811cb24e77cac3057d6c40b63ac9becf9082eedd54ca411b475b755d334882',
    executableName: 'rg',
  },
  'aarch64-pc-windows-msvc': {
    assetTriple: 'aarch64-pc-windows-msvc',
    archiveName: `ripgrep-${RIPGREP_VERSION}-aarch64-pc-windows-msvc.zip`,
    sha256: '00d931fb5237c9696ca49308818edb76d8eb6fc132761cb2a1bd616b2df02f8e',
    executableName: 'rg.exe',
  },
  'x86_64-pc-windows-msvc': {
    assetTriple: 'x86_64-pc-windows-msvc',
    archiveName: `ripgrep-${RIPGREP_VERSION}-x86_64-pc-windows-msvc.zip`,
    sha256: '124510b94b6baa3380d051fdf4650eaa80a302c876d611e9dba0b2e18d87493a',
    executableName: 'rg.exe',
  },
  'aarch64-unknown-linux-gnu': {
    assetTriple: 'aarch64-unknown-linux-gnu',
    archiveName: `ripgrep-${RIPGREP_VERSION}-aarch64-unknown-linux-gnu.tar.gz`,
    sha256: '2b661c6ef508e902f388e9098d9c4c5aca72c87b55922d94abdba830b4dc885e',
    executableName: 'rg',
  },
  // The official musl build is static PIE and is the most portable x64 Linux asset.
  'x86_64-unknown-linux-gnu': {
    assetTriple: 'x86_64-unknown-linux-musl',
    archiveName: `ripgrep-${RIPGREP_VERSION}-x86_64-unknown-linux-musl.tar.gz`,
    sha256: '1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599',
    executableName: 'rg',
  },
}

export function getRipgrepAsset(targetTriple: string): RipgrepAsset {
  const asset = RIPGREP_ASSETS[targetTriple]
  if (!asset) {
    throw new Error(`[prepare-ripgrep] Unsupported target triple: ${targetTriple}`)
  }
  return asset
}

export function getBundledRipgrepName(targetTriple: string): string {
  return targetTriple.includes('windows') ? 'rg.exe' : 'rg'
}

export function getRipgrepDownloadUrl(targetTriple: string): string {
  const asset = getRipgrepAsset(targetTriple)
  return `https://github.com/BurntSushi/ripgrep/releases/download/${RIPGREP_VERSION}/${asset.archiveName}`
}

export async function stageRipgrepLicenses(binariesDir: string): Promise<string> {
  const licensesDir = path.join(binariesDir, 'ripgrep-licenses')
  await mkdir(licensesDir, { recursive: true })
  await Promise.all(RIPGREP_LICENSE_FILES.map(fileName =>
    copyFile(
      path.join(ripgrepLicenseSourceDirectory, fileName),
      path.join(licensesDir, fileName),
    )))
  return licensesDir
}

function quotePowerShellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

/**
 * Extraction commands in the order they should be tried. A bare `tar` is GNU
 * tar under Git Bash and cannot read zip archives, so Windows zips go to the
 * system bsdtar by absolute path first, then Expand-Archive. Elsewhere zips try
 * unzip before tar (bsdtar on macOS reads zip as well).
 */
export function getArchiveExtractCommands(
  archive: string,
  destination: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[][] {
  const tar = ['tar', '-xf', archive, '-C', destination]
  if (!archive.toLowerCase().endsWith('.zip')) return [tar]
  if (platform === 'win32') {
    const systemTar = path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    return [
      [systemTar, '-xf', archive, '-C', destination],
      [
        'powershell',
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath ${quotePowerShellLiteral(archive)} -DestinationPath ${quotePowerShellLiteral(destination)} -Force`,
      ],
    ]
  }
  return [['unzip', '-q', '-o', archive, '-d', destination], tar]
}

async function runInheritedCommand(command: string[]): Promise<number> {
  return await Bun.spawn(command, { stdout: 'inherit', stderr: 'inherit' }).exited
}

/**
 * Runs each candidate until one exits 0. A missing executable makes the spawn
 * throw instead of returning a non-zero exit, so that also falls through.
 */
export async function extractArchive(
  commands: string[][],
  archiveName: string,
  runCommand: (command: string[]) => Promise<number> = runInheritedCommand,
): Promise<void> {
  const failures: string[] = []
  for (const command of commands) {
    try {
      const exitCode = await runCommand(command)
      if (exitCode === 0) return
      failures.push(`${command[0]} exited ${exitCode}`)
    } catch (error) {
      failures.push(`${command[0]}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`[prepare-ripgrep] Failed to extract ${archiveName} (${failures.join('; ')})`)
}

export async function prepareRipgrep({
  targetTriple,
  desktopRoot = path.resolve(scriptDirectory, '..'),
  archivePath = process.env.ECHOFLOW_RIPGREP_ARCHIVE,
}: {
  targetTriple: string
  desktopRoot?: string
  archivePath?: string
}): Promise<string> {
  const asset = getRipgrepAsset(targetTriple)
  const binariesDir = path.join(desktopRoot, 'resources', 'binaries')
  const binary = path.join(binariesDir, asset.executableName)
  if (!archivePath && await hasPreparedRipgrep(binary, targetTriple, 'release')) {
    await stageRipgrepLicenses(binariesDir)
    console.log(`[prepare-ripgrep] Reusing verified ripgrep ${RIPGREP_VERSION} for ${targetTriple}`)
    return binary
  }

  const temporaryDir = await mkdtemp(path.join(tmpdir(), 'agentmates-ripgrep-'))

  try {
    const downloadedArchive = path.join(temporaryDir, asset.archiveName)
    if (archivePath) {
      await copyFile(path.resolve(archivePath), downloadedArchive)
    } else {
      const response = await fetch(getRipgrepDownloadUrl(targetTriple), {
        redirect: 'follow',
      })
      if (!response.ok) {
        throw new Error(
          `[prepare-ripgrep] Download failed (${response.status} ${response.statusText})`,
        )
      }
      await writeFile(downloadedArchive, Buffer.from(await response.arrayBuffer()))
    }

    const archiveHash = await fileDigest(downloadedArchive)
    if (archiveHash !== asset.sha256) {
      throw new Error(
        `[prepare-ripgrep] SHA256 mismatch for ${asset.archiveName}: expected ${asset.sha256}, got ${archiveHash}`,
      )
    }

    const extractDir = path.join(temporaryDir, 'extracted')
    await mkdir(extractDir, { recursive: true })
    await extractArchive(getArchiveExtractCommands(downloadedArchive, extractDir), asset.archiveName)

    const archiveRoot = path.join(
      extractDir,
      `ripgrep-${RIPGREP_VERSION}-${asset.assetTriple}`,
    )
    const extractedExecutable = path.join(archiveRoot, asset.executableName)
    await stageRipgrepLicenses(binariesDir)
    const destination = await stageRipgrepBinary(binariesDir, extractedExecutable, targetTriple, {
      version: RIPGREP_VERSION, archiveName: asset.archiveName, sha256: asset.sha256,
    })
    console.log(`[prepare-ripgrep] ${destination}`)
    return destination
  } finally {
    await rm(temporaryDir, { recursive: true, force: true })
  }
}

async function fileDigest(file: string): Promise<string> {
  return createHash('sha256').update(await readFile(file)).digest('hex')
}

async function assertRipgrepArchitecture(file: string, targetTriple: string) {
  const arch = targetTriple.startsWith('aarch64-') ? 'arm64' : 'x64'
  const handle = await open(file, 'r')
  try {
    // Match the package inspector's header window, including the PE offset and fat Mach-O table.
    const buffer = Buffer.alloc(4096)
    const { bytesRead } = await handle.read(buffer)
    const header = buffer.subarray(0, bytesRead)
    if (targetTriple.endsWith('-windows-msvc')) {
      const pe = windowsPeHeader(header)
      if (pe.getUint16(24, true) !== 0x20b || pe.getUint16(4, true) !== (arch === 'arm64' ? 0xaa64 : 0x8664)) {
        throw new Error(`Expected a PE32+ ${arch} ripgrep executable: ${file}`)
      }
    } else if (targetTriple.endsWith('-apple-darwin')) {
      if (!matchesMacExecutable(header, arch)) {
        throw new Error(`Expected a Mach-O ${arch} ripgrep executable: ${file}`)
      }
    } else if (!matchesLinuxExecutable(header, arch)) {
      throw new Error(`Expected an ELF64 ${arch} ripgrep executable: ${file}`)
    }
  } finally {
    await handle.close()
  }
}

async function stageRipgrepBinary(
  binariesDir: string,
  source: string,
  targetTriple: string,
  metadata: { version: string, archiveName: string, sha256: string } | { version: string, source: 'system-dev-fallback' },
) {
  // Replace complete files. A retry detects interruptions between renames by digest.
  const staging = await mkdtemp(path.join(binariesDir, '.ripgrep-'))
  try {
    const name = getBundledRipgrepName(targetTriple)
    const binary = path.join(staging, name)
    const manifest = path.join(staging, 'ripgrep-manifest.json')
    await copyFile(source, binary)
    await assertRipgrepArchitecture(binary, targetTriple)
    await chmod(binary, 0o755)
    const record = { ...metadata, targetTriple, binarySha256: await fileDigest(binary) }
    await writeFile(manifest, `${JSON.stringify(record, null, 2)}\n`)
    const destination = path.join(binariesDir, name)
    await rename(binary, destination)
    await rename(manifest, path.join(binariesDir, 'ripgrep-manifest.json'))
    return destination
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function hasPreparedRipgrep(binary: string, target: string, mode: 'release' | 'offline') {
  try {
    const manifestPath = path.join(path.dirname(binary), 'ripgrep-manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    if (manifest.targetTriple !== target) return false
    if (manifest.source === 'system-dev-fallback') {
      if (mode !== 'offline' || target !== resolveHostTriple() ||
        typeof manifest.version !== 'string' || !manifest.version.trim()) return false
    } else {
      const asset = getRipgrepAsset(target)
      if (manifest.source !== undefined || manifest.version !== RIPGREP_VERSION ||
        manifest.archiveName !== asset.archiveName || manifest.sha256 !== asset.sha256) return false
    }
    const info = await lstat(binary)
    if (!info.isFile() || !info.size) return false
    await access(binary, constants.X_OK)
    await assertRipgrepArchitecture(binary, target)
    return manifest.binarySha256 === await fileDigest(binary)
  } catch {
    return false
  }
}

/** Offline native checks can reuse a system tool only for their own host. */
export async function stageOfflineRipgrep(
  binariesDir: string,
  targetTriple: string,
  systemRipgrep: string | null = Bun.which('rg'),
) {
  const binary = path.join(binariesDir, getBundledRipgrepName(targetTriple))
  if (await hasPreparedRipgrep(binary, targetTriple, 'offline')) return

  const instruction = `Run bun run prepare:ripgrep --target-triple ${targetTriple} before the offline build.`
  if (!systemRipgrep || path.resolve(systemRipgrep) === path.resolve(binary) || targetTriple !== resolveHostTriple()) {
    throw new Error(`[build-sidecars] Missing or stale ripgrep for ${targetTriple}. ${instruction}`)
  }
  let version: string | undefined
  try {
    await assertRipgrepArchitecture(systemRipgrep, targetTriple)
    const output = execFileSync(systemRipgrep, ['--version'], {
      encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'],
    })
    version = /^ripgrep ([^\r\n]+)/.exec(output)?.[1]
  } catch (cause) {
    throw new Error(`[build-sidecars] Failed to validate system ripgrep for ${targetTriple}. ${instruction}`, { cause })
  }
  if (!version) throw new Error(`[build-sidecars] Invalid system ripgrep. ${instruction}`)

  await stageRipgrepBinary(binariesDir, systemRipgrep, targetTriple, { version, source: 'system-dev-fallback' })
  console.log(`[build-sidecars] staged host ripgrep for offline build: ${binary}`)
}

if (import.meta.main) {
  await prepareRipgrep({ targetTriple: resolvePreparationTarget(process.argv.slice(2)) })
}
