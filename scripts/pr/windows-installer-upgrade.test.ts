import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse, stringify } from 'yaml'
import { verifyDesktopUpgrade } from '../../desktop/scripts/verify-desktop-upgrade'
import { DIRECT_GITHUB_RELEASE_FEED_URL } from '../../desktop/electron/services/updateFeed'
import { mergeUpdateMetadataArtifacts } from '../release-update-metadata'
import { upgradePackages } from '../quality-gate/package-smoke/previous'
import { createSandboxedTestEnvironment } from './test-environment'

const version = '1.10.0'
const sha = 'a'.repeat(40)
const prefix = 'EchoFlow-AgentMates-' + version + '-'
const targets = [
  ['windows-x64', 'win-x64.exe', 'latest.yml', 'win-x64.exe'],
  ['windows-arm64', 'win-arm64.exe', 'latest.yml', 'win-arm64.exe'],
  ['macos-x64', 'mac-x64.dmg', 'latest-mac.yml', 'mac-x64.zip'],
  ['macos-arm64', 'mac-arm64.dmg', 'latest-mac.yml', 'mac-arm64.zip'],
  ['linux-x64', 'linux-x86_64.AppImage', 'latest-linux.yml', 'linux-x86_64.AppImage'],
  ['linux-arm64', 'linux-arm64.AppImage', 'latest-linux-arm64.yml', 'linux-arm64.AppImage'],
] as const
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const asset = (name: string, bytes: string | Buffer) => ({ name, state: 'uploaded', digest: 'sha256:' + hash(bytes) })
let bundle: string
let payloads: string
let metadata: string
let evidence: string

beforeEach(() => {
  bundle = mkdtempSync(join(tmpdir(), 'desktop-upgrade-'))
  payloads = join(bundle, 'release-assets')
  metadata = join(bundle, 'update-metadata-standard')
  evidence = join(bundle, 'evidence')
})

afterEach(() => rmSync(bundle, { recursive: true, force: true }))

function receipt() {
  const assets = [payloads, metadata].flatMap(directory =>
    readdirSync(directory).map(name => asset(name, readFileSync(join(directory, name)))))
  writeFileSync(join(bundle, 'desktop-release-receipt.json'), JSON.stringify({
    tag: 'v' + version, release_sha: sha, workflow_sha: 'b'.repeat(40), run_id: 1, run_attempt: 2, release_id: 3,
    assets, metadata: { name: 'EchoFlow AgentMates v' + version, body: 'fixture', prerelease: false },
  }))
}

function inventory(arch: string) {
  const root = 'C:\\fixture'
  const physical = '\\Device\\HarddiskVolume3\\fixture'
  const sid = 'S-1-5-21-100-200-300-1001'
  const identities = [100, 200, 300].map(pid => ({ pid, sid, created: String(pid + 10) }))
  return {
    releaseSha: sha, inspectorPid: 200,
    request: { version: 1, roots: [root], ownedPids: [100], ownerPatterns: ['fixture'] },
    receipt: {
      version: 1, architecture: arch, inspectorPid: 200, currentSid: sid, before: identities, after: identities,
      roots: [{ index: 0, requested: root, before: physical, after: physical, complete: true, error: null }],
      processes: identities.map(identity => {
        const error = identity.pid === 100 ? 'owned' : identity.pid === 200 ? 'inspector' : null
        const section = { complete: !error, error, roots: [] }
        return { ...identity, applicationOwner: false, handles: section, maps: section }
      }),
      owners: [], error: null,
    },
  }
}

function fixture(macos: 'signed' | 'unsigned' = 'signed', previous = '0.7.7', published = false) {
  const raw = join(bundle, 'raw')
  mkdirSync(raw)
  mkdirSync(payloads)
  const workflow = parse(readFileSync('.github/workflows/release-desktop.yml', 'utf8'))
  const script: string = workflow.jobs['publish-release'].steps.find(
    (step: { name: string }) => step.name === 'Validate complete release asset set').run
  for (const [, suffix] of script.matchAll(/"EchoFlow-AgentMates-\$\{APP_VERSION\}-([^"]+)"/g)) {
    writeFileSync(join(payloads, prefix + suffix), prefix + suffix)
  }
  expect(readdirSync(payloads)).toHaveLength(18)
  const oldAssets = []
  for (const [target, installer, channel, update] of targets) {
    const directory = join(evidence, target)
    mkdirSync(directory, { recursive: true })
    const arch = target.split('-')[1]!
    const oldName = (previous === '0.7.7' ? 'EchoFlow-Code-' : 'EchoFlow-AgentMates-') + previous + '-' + installer
    const platform = target.startsWith('windows') ? 'win32' : target.startsWith('macos') ? 'darwin' : 'linux'
    const previousSha256 = previous === '0.7.7' ? upgradePackages(platform, arch).sha256 : hash(oldName)
    oldAssets.push({ name: oldName, state: 'uploaded', digest: 'sha256:' + previousSha256 })
    const url = prefix + update
    if (macos === 'signed' || !target.startsWith('macos')) {
      const file = { url, size: url.length, sha512: createHash('sha512').update(url).digest('base64') }
      writeFileSync(join(raw, channel.slice(0, -4) + '-' + target + '.yml'), stringify({ version, files: [file] }))
    }
    const snapshot = Object.fromEntries(['settings', 'providers', 'sessions', 'skills', 'agents', 'memory',
      'pets', 'customRoot', 'attachments', 'subagents', 'tasks'].map(key => [key, hash(key)]))
    writeFileSync(join(directory, 'upgrade.json'), JSON.stringify({
      schemaVersion: 1, status: 'passed', target, nativeArch: arch, releaseSha: sha, installerSha256: hash(prefix + installer),
      previousSha256, previousVersion: previous, freshVersion: version, upgradedVersion: version,
      relaunchVersion: version, interrupted: true, retryVersion: version,
      before: snapshot, after: snapshot, relaunched: snapshot, recovered: snapshot,
    }))
    if (target.startsWith('windows')) {
      const passed = { status: 'passed' }
      writeFileSync(join(directory, 'inventory.json'), JSON.stringify(inventory(arch)))
      writeFileSync(join(directory, 'result.json'), '\uFEFF' + JSON.stringify({
        schemaVersion: 1, status: 'passed', coverage: 'unexercised', failure: '', cleanupFailure: '',
        checks: {
          'installer-identity': { ...passed, arch, installer: prefix + installer, sha256: hash(prefix + installer).toUpperCase() },
          'packaged-smoke': passed, 'packaged-recovery': passed, 'legacy-profile-refusal': passed,
          'packaged-profile-no-clr': passed, cleanup: passed,
          'previous-version-upgrade': { ...passed, standardUser: true, launches: 2, sentinelSha256: hash('sentinel'),
            source: { name: oldName, version: previous, sha256: previousSha256 } },
        },
      }))
    }
  }
  writeFileSync(join(evidence, 'previous.json'), JSON.stringify({
    tag_name: 'v' + previous, draft: false, prerelease: false, assets: oldAssets,
  }))
  mergeUpdateMetadataArtifacts({ metadataDir: raw, outDir: metadata })
  receipt()
  if (published) {
    for (const [target, , channel, update] of targets) {
      if (macos === 'unsigned' && target.startsWith('macos')) continue
      const path = join(evidence, target, 'upgrade.json')
      const feed = {
        metadataUrl: DIRECT_GITHUB_RELEASE_FEED_URL + channel, metadataSha256: hash(readFileSync(join(metadata, channel))),
        downloadUrl: DIRECT_GITHUB_RELEASE_FEED_URL + prefix + update, downloadedSha256: hash(prefix + update),
        restartedVersion: version,
      }
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), feed }))
    }
  }
  return { bundle, version, sha, previous, macos, phase: published ? 'published' as const : 'candidate' as const }
}

test.skipIf(process.platform !== 'win32')('checks both installer identities and retained profiles in PowerShell without running installers', () => {
  const source = readFileSync('desktop/scripts/windows-installer-smoke.ps1', 'utf8')
  const validate = source.match(/function Resolve-PreviousPackage \{[\s\S]*?^\}/m)?.[0]
  const profile = source.match(/function Assert-PreviousVersionProfile \{[\s\S]*?^\}/m)?.[0]
  if (!validate || !profile) throw Error('Missing upgrade validation functions')
  const { name, storageName, appId } = JSON.parse(readFileSync('brand/product.json', 'utf8'))
  const brand = JSON.stringify({ name, storageName, appId }).replaceAll("'", "''")
  const script = `
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
${validate}
${profile}
function Write-SmokeDiagnostic {}
function Assert-Rejected([scriptblock]$Action, [string]$Reason) {
  try { & $Action } catch {
    if ($_.Exception.Message -notlike $Reason) { throw }
    return
  }
  throw "Expected rejection: $Reason for $Action"
}
$productIdentity = '${brand}' | ConvertFrom-Json
$localAppData = $env:TEMP
$profileDir = Join-Path $localAppData $productIdentity.storageName
New-Item -ItemType Directory -Path $profileDir | Out-Null
$marker = Join-Path $profileDir 'app.json'
$sentinel = Join-Path $profileDir 'previous-version.json'
$browser = Join-Path $env:TEMP 'RoamingFixture'
New-Item -ItemType Directory -Path $browser | Out-Null
$browserFile = Join-Path $browser '000001.log'
$browserMarker = Join-Path $browser 'app.json'
$retained = 'fixture browser state'
[IO.File]::WriteAllText($browserFile, $retained)
$browserHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $browserFile).Hash
$unknownJson = '{"nested":{"retain":true,"values":[0,false,"中文",null]}}'
foreach ($architecture in @('arm64', 'x64')) {
  $other = if ($architecture -eq 'arm64') { 'x64' } else { 'arm64' }
  foreach ($source in @('EchoFlow-Code-0.7.7', 'EchoFlow-AgentMates-1.9.0')) {
    $file = Join-Path $env:TEMP "$source-win-$architecture.exe"
    [IO.File]::WriteAllText($file, 'fixture')
    $digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash
    $candidate = 'a' * 64
    $result = Resolve-PreviousPackage $file $digest $candidate '1.10.0' $architecture
    $legacy = $source -eq 'EchoFlow-Code-0.7.7'
    $previousVersion = if ($legacy) { '0.7.7' } else { '1.9.0' }
    if ($result.legacy -ne $legacy -or $result.version -cne $previousVersion -or
        $result.name -cne [IO.Path]::GetFileName($file) -or $result.sha256 -cne $digest.ToLowerInvariant()) {
      throw 'Wrong product identity, version or digest'
    }
    $wrongBrand = if ($legacy) { 'EchoFlow-AgentMates' } else { 'EchoFlow-Code' }
    $wrongFile = Join-Path $env:TEMP "$wrongBrand-$previousVersion-win-$architecture.exe"
    [IO.File]::WriteAllText($wrongFile, 'fixture')
    Assert-Rejected { Resolve-PreviousPackage $wrongFile $digest $candidate '1.10.0' $architecture } 'Expected an earlier supported*'
    Assert-Rejected { Resolve-PreviousPackage $file $digest $digest '1.10.0' $architecture } 'Direct upgrade requires distinct*'
    Assert-Rejected { Resolve-PreviousPackage $file $digest $candidate '1.10.0' $other } '*architecture mismatch'
    Assert-Rejected { Resolve-PreviousPackage $file $digest $candidate $previousVersion $architecture } 'Expected an earlier supported*'
    Assert-Rejected { Resolve-PreviousPackage $file $digest $candidate '0.1.0' $architecture } 'Expected an earlier supported*'
    Assert-Rejected { Resolve-PreviousPackage $file ('b' * 64) $candidate '1.10.0' $architecture } 'Direct upgrade requires distinct*'
    Assert-Rejected { Resolve-PreviousPackage $file $digest '' '1.10.0' $architecture } 'Direct upgrade requires distinct*'
    $old = @{ name = $productIdentity.storageName; appId = 'com.echoflow.code.desktop' }
    $current = @{ name = 'EchoFlow AgentMates'; appId = 'com.echoflow.agentmates.desktop' }
    $previousIdentity = if ($result.legacy) { $old } else { $productIdentity }
    [IO.File]::WriteAllText($sentinel, $previousVersion)
    $before = (Get-FileHash -Algorithm SHA256 -LiteralPath $sentinel).Hash
    $expected = if ($legacy) { $old } else { $current }
    $saved = @{ owner = $expected.name; appId = $expected.appId; schemaVersion = 1;
      previousVersion = $result.version; unknown = ($unknownJson | ConvertFrom-Json) }
    function Save-Marker {
      [IO.File]::WriteAllText($marker, (ConvertTo-Json -InputObject $saved -Depth 8 -Compress))
    }
    Save-Marker
    Assert-PreviousVersionProfile -Stage conflict -Original
    Assert-PreviousVersionProfile -Stage upgrade -Original
    [IO.File]::WriteAllText($browserFile, 'unexpected change')
    Assert-Rejected { Assert-PreviousVersionProfile -Stage upgrade -Original } '*altered the retained browser profile*'
    [IO.File]::WriteAllText($browserFile, $retained)
    $otherIdentity = if ($legacy) { $current } else { $old }
    $saved.owner = $otherIdentity.name
    $saved.appId = $otherIdentity.appId
    Save-Marker
    Assert-Rejected { Assert-PreviousVersionProfile -Stage upgrade -Original } '*lost or split*'
    $saved.owner = $current.name
    $saved.appId = $current.appId
    Save-Marker
    foreach ($stage in @('startup', 'relaunch', 'uninstall')) {
      Assert-PreviousVersionProfile -Stage $stage
      [IO.File]::WriteAllText($browserMarker, '{}')
      Assert-Rejected { Assert-PreviousVersionProfile -Stage $stage } '*altered the retained browser profile*'
      Remove-Item -LiteralPath $browserMarker
    }
    $invalid = @{
      owner = $old.name; appId = $old.appId; previousVersion = '1.10.0'; schemaVersion = '1'
      unknown = @{ nested = @{ retain = $true; values = @(0, $true, '中文', $null) } }
    }
    foreach ($key in $invalid.Keys) {
      $original = $saved[$key]
      $saved[$key] = $invalid[$key]
      Save-Marker
      Assert-Rejected { Assert-PreviousVersionProfile -Stage $key } '*lost or split*'
      $saved[$key] = $original
    }
    foreach ($key in @('unknown', 'owner', 'appId', 'previousVersion')) {
      $original = $saved[$key]
      $saved[$key] = @($original)
      Save-Marker
      Assert-Rejected { Assert-PreviousVersionProfile -Stage "array-$key" } '*lost or split*'
      $saved[$key] = $original
    }
    Save-Marker
    $split = Join-Path $localAppData $productIdentity.name
    New-Item -ItemType Directory -Path $split | Out-Null
    Assert-Rejected { Assert-PreviousVersionProfile -Stage split } '*lost or split*'
    Remove-Item -LiteralPath $split
    [IO.File]::WriteAllText($sentinel, 'changed')
    Assert-Rejected { Assert-PreviousVersionProfile -Stage sentinel } '*lost or split*'
  }
}
Write-Output 'verified both profiles on x64 and arm64'`
  const result = Bun.spawnSync(['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { env: createSandboxedTestEnvironment(bundle), timeout: 15000 })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(result.stdout.toString()).toContain('verified both profiles on x64 and arm64')
})

test('checks the flat bundle through the offline CLI and rejects modified blockmaps', () => {
  fixture()
  rmSync(evidence, { recursive: true })
  const run = () => Bun.spawnSync([process.execPath, '--no-env-file', resolve('desktop/scripts/verify-desktop-upgrade.ts'),
    '--bundle', bundle, '--version', version, '--sha', sha, '--phase', 'artifacts', '--macos', 'signed'],
  { env: createSandboxedTestEnvironment(join(bundle, 'home')) })
  const result = run()
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  const summary = JSON.parse(result.stdout.toString())
  expect(summary.targets).toHaveLength(6)
  expect(summary.verification).toBe('offline-only')
  expect(summary.windowsMigrationQualification).toBe('blocked')
  writeFileSync(join(payloads, prefix + 'win-arm64.exe.blockmap'), 'modified')
  expect(run().exitCode).toBe(1)
})

test('rejects a forged 0.7.7 receipt even when it matches the fake installer, then rejects the bytes alone', async () => {
  const config = { ...fixture(), phase: 'windows-inputs', arch: 'x64' } as const
  const original = upgradePackages('win32', config.arch)
  const path = join(evidence, 'previous.json')
  const receiptBytes = readFileSync(path)
  const forged = JSON.parse(receiptBytes.toString())
  const fake = 'not the original installer'
  forged.assets.find((entry: { name: string }) => entry.name === original.previous).digest = 'sha256:' + hash(fake)
  const directory = join(bundle, 'windows-x64-inputs')
  const oldDirectory = join(bundle, 'windows-x64-previous')
  mkdirSync(directory)
  mkdirSync(oldDirectory)
  const candidate = prefix + 'win-x64.exe'
  writeFileSync(join(directory, candidate), candidate)
  writeFileSync(join(oldDirectory, original.previous), fake)
  writeFileSync(path, JSON.stringify(forged))
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('Original installer digest mismatch')
  writeFileSync(path, receiptBytes)
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('SHA-256 mismatch for ' + original.previous)
})

for (const arch of ['x64', 'arm64'] as const) {
  test('prepares verified ' + arch + ' Windows smoke inputs without running installers', async () => {
    const previous = '1.9.0'
    const config = { ...fixture('signed', previous), phase: 'windows-inputs', arch }
    const directory = join(bundle, 'windows-' + arch + '-inputs')
    const oldDirectory = join(bundle, 'windows-' + arch + '-previous')
    mkdirSync(directory)
    mkdirSync(oldDirectory)
    const suffix = 'win-' + arch + '.exe'
    const original = 'EchoFlow-AgentMates-' + previous + '-' + suffix
    const oldPath = join(oldDirectory, original)
    const current = join(directory, prefix + suffix)
    writeFileSync(current, prefix + suffix)
    writeFileSync(oldPath, original)
    const result = Bun.spawnSync([process.execPath, '--no-env-file', resolve('desktop/scripts/verify-desktop-upgrade.ts'),
      '--bundle', bundle, '--version', version, '--sha', sha, '--phase', config.phase,
      '--previous', previous, '--arch', arch, '--macos', 'signed'],
    { env: createSandboxedTestEnvironment(join(bundle, 'home')) })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      nativeRuns: 'not-checked',
      parameters: {
        Arch: arch, ArtifactsDir: directory, PreviousInstaller: oldPath, RequireStandardUser: true,
        ExpectedInstallerSha256: hash(prefix + suffix), PreviousInstallerSha256: hash(original),
      },
    })
    await expect(verifyDesktopUpgrade({ ...config, arch: undefined })).rejects.toThrow('arch')
    await expect(verifyDesktopUpgrade({ ...config, phase: 'candidate' })).rejects.toThrow('arch')
    writeFileSync(current, 'wrong candidate')
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('SHA-256')
    writeFileSync(current, prefix + suffix)
    writeFileSync(oldPath, 'wrong source')
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('SHA-256')
    writeFileSync(join(directory, 'extra.exe'), 'other')
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('Unexpected')
  })
}

test('requires ordinary-user Windows upgrade evidence tied to the original installer', async () => {
  const config = fixture()
  const path = join(evidence, 'windows-x64', 'result.json')
  const report = JSON.parse(readFileSync(path, 'utf8').trim())
  const upgrade = report.checks['previous-version-upgrade']
  for (const change of [{ standardUser: false }, { launches: 1 }, { sentinelSha256: undefined }]) {
    report.checks['previous-version-upgrade'] = { ...upgrade, ...change }
    writeFileSync(path, JSON.stringify(report))
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('previous-version-upgrade')
  }
  report.checks['previous-version-upgrade'] = { ...upgrade, source: { ...upgrade.source, sha256: hash('wrong') } }
  writeFileSync(path, JSON.stringify(report))
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('Windows installer report mismatch')
})

test('checks both Windows smoke receipts and rejects non-native and incomplete inventory', async () => {
  const config = fixture()
  expect((await verifyDesktopUpgrade(config)).targets).toHaveLength(6)
  const path = join(evidence, 'windows-arm64', 'inventory.json')
  writeFileSync(path, JSON.stringify(inventory('x64')))
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('per-PID')
  const partial = structuredClone(inventory('arm64'))
  partial.receipt.processes[2]!.maps.complete = false
  writeFileSync(path, JSON.stringify(partial))
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('per-PID')
})

test('requires the pinned release SHA, an older source and a complete Windows upgrade', async () => {
  const config = fixture('signed', '1.9.0')
  await expect(verifyDesktopUpgrade(config)).resolves.toMatchObject({ previous: '1.9.0' })
  await expect(verifyDesktopUpgrade({ ...config, sha: 'c'.repeat(40) })).rejects.toThrow('release identity')
  await expect(verifyDesktopUpgrade({ ...config, previous: version })).rejects.toThrow('older')
  const path = join(evidence, 'windows-arm64', 'result.json')
  const report = JSON.parse(readFileSync(path, 'utf8').trim())
  report.checks['previous-version-upgrade'].status = 'unexercised'
  writeFileSync(path, JSON.stringify(report))
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('previous-version-upgrade')
})

test('rejects wrong architecture or version even with a matching staging receipt', async () => {
  const config = fixture()
  const path = join(metadata, 'latest.yml')
  const data = parse(readFileSync(path, 'utf8'))
  for (const url of [prefix + 'win-x64.exe', 'EchoFlow-AgentMates-1.9.0-win-arm64.exe', '../win-arm64.exe']) {
    data.files[1].url = url
    writeFileSync(path, stringify(data))
    receipt()
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('latest.yml')
  }
})

test.each(['signed', 'unsigned'] as const)('checks published feed origins, hashes and restart for %s macOS', async macos => {
  const config = fixture(macos, '1.9.0', true)
  const summary = await verifyDesktopUpgrade(config)
  expect(summary.channels.includes('latest-mac.yml')).toBe(macos === 'signed')
  expect(summary.targets.find(row => row.target === 'macos-arm64')?.update)
    .toBe(macos === 'signed' ? prefix + 'mac-arm64.zip' : 'manual')
  const path = join(evidence, 'linux-arm64', 'upgrade.json')
  const record = JSON.parse(readFileSync(path, 'utf8'))
  for (const change of [{ metadataUrl: 'https://fixture.invalid/latest-linux-arm64.yml' },
    { downloadedSha256: hash('wrong') }, { restartedVersion: '1.9.0' }]) {
    writeFileSync(path, JSON.stringify({ ...record, feed: { ...record.feed, ...change } }))
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('linux-arm64')
  }
})

test('rejects duplicate release entries, a nested asset and an unexpected unsigned macOS channel', async () => {
  const config = fixture()
  const path = join(bundle, 'desktop-release-receipt.json')
  const original = JSON.parse(readFileSync(path, 'utf8'))
  original.assets.push(original.assets[0])
  writeFileSync(path, JSON.stringify(original))
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('Duplicate')
  receipt()
  await expect(verifyDesktopUpgrade({ ...config, macos: 'unsigned' })).rejects.toThrow('asset count')
  mkdirSync(join(payloads, 'unexpected'))
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('Unexpected or missing')
})

test('requires six complete runs with preserved data through retry and relaunch', async () => {
  const config = fixture('unsigned')
  await expect(verifyDesktopUpgrade({ ...config, phase: 'published' })).rejects.toThrow('Official update')
  const path = join(evidence, 'macos-x64', 'upgrade.json')
  const record = JSON.parse(readFileSync(path, 'utf8'))
  record.recovered.attachments = hash('lost')
  writeFileSync(path, JSON.stringify(record))
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('retention mismatch for macos-x64')
  rmSync(path)
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('upgrade.json')
})
