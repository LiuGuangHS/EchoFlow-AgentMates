import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse, stringify } from 'yaml'
import {
  desktopReleaseReceipt, freezeUpgradeRelease, selectUpgradePackages, stagingAssets, verifyDesktopReceiptEvidence, verifyDesktopUpgrade,
} from '../../desktop/scripts/verify-desktop-upgrade'
import { DIRECT_GITHUB_RELEASE_FEED_URL } from '../../desktop/electron/services/updateFeed'
import { PRODUCT_IDENTITY } from '../../desktop/src/lib/productIdentity.generated'
import { LEGACY_INTERNAL_DIRNAMES, legacyEnvName } from '../../src/shared/brandCompatibility'
import { mergeUpdateMetadataArtifacts } from '../release-update-metadata'
import { upgradePackages } from '../quality-gate/package-smoke/previous'
import { releaseAssetBytes } from './release-asset-fixture'
import { createSandboxedTestEnvironment } from './test-environment'
import { runWindowsSmokeFixture } from './windows-installer-fixture'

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

function receipt(candidate = version) {
  const assets = [payloads, metadata].flatMap(directory =>
    readdirSync(directory).map(name => asset(name, readFileSync(join(directory, name)))))
  writeFileSync(join(bundle, 'desktop-release-receipt.json'), JSON.stringify({
    tag: 'v' + candidate, release_sha: sha, workflow_sha: 'b'.repeat(40), run_id: 1, run_attempt: 2, release_id: 3,
    assets, metadata: { name: 'EchoFlow AgentMates v' + candidate, body: 'fixture', prerelease: false },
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

function fixture(macos: 'signed' | 'unsigned' = 'signed', previous = '0.7.7', published = false, candidate = version) {
  const prefix = 'EchoFlow-AgentMates-' + candidate + '-'
  const raw = join(bundle, 'raw')
  mkdirSync(raw)
  mkdirSync(payloads)
  for (const suffix of [
    'win-x64.exe', 'win-x64.exe.blockmap', 'win-arm64.exe', 'win-arm64.exe.blockmap',
    'mac-x64.zip', 'mac-x64.zip.blockmap', 'mac-x64.dmg', 'mac-x64.dmg.blockmap',
    'mac-arm64.zip', 'mac-arm64.zip.blockmap', 'mac-arm64.dmg', 'mac-arm64.dmg.blockmap',
    'linux-x86_64.AppImage', 'linux-amd64.deb', 'linux-x86_64.rpm',
    'linux-arm64.AppImage', 'linux-arm64.deb', 'linux-aarch64.rpm',
  ]) {
    writeFileSync(join(payloads, prefix + suffix), releaseAssetBytes(prefix + suffix))
  }
  expect(readdirSync(payloads)).toHaveLength(18)
  const oldAssets: ReturnType<typeof asset>[] = []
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
      const bytes = readFileSync(join(payloads, url))
      const file = { url, size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') }
      writeFileSync(join(raw, channel.slice(0, -4) + '-' + target + '.yml'), stringify({ version: candidate, files: [file] }))
    }
    const snapshot = Object.fromEntries(['settings', 'providers', 'sessions', 'skills', 'agents', 'memory',
      'pets', 'customRoot', 'attachments', 'subagents', 'tasks'].map(key => [key, hash(key)]))
    writeFileSync(join(directory, 'upgrade.json'), JSON.stringify({
      schemaVersion: 1, status: 'passed', target, nativeArch: arch, releaseSha: sha, installerSha256: hash(readFileSync(join(payloads, prefix + installer))),
      previousSha256, previousVersion: previous, freshVersion: candidate, upgradedVersion: candidate,
      relaunchVersion: candidate, interrupted: true, retryVersion: candidate,
      before: snapshot, after: snapshot, relaunched: snapshot, recovered: snapshot,
    }))
    if (target.startsWith('windows')) {
      const passed = { status: 'passed' }
      writeFileSync(join(directory, 'inventory.json'), JSON.stringify(inventory(arch)))
      writeFileSync(join(directory, 'result.json'), '\uFEFF' + JSON.stringify({
        schemaVersion: 1, status: 'passed', coverage: 'unexercised', failure: '', cleanupFailure: '',
        checks: {
          'installer-identity': { ...passed, target, version: candidate, arch, installer: prefix + installer, sha256: hash(prefix + installer).toUpperCase() },
          'packaged-smoke': passed, 'packaged-recovery': passed, 'legacy-profile-refusal': passed,
          'packaged-profile-no-clr': passed, cleanup: passed,
          'previous-version-upgrade': { ...passed, standardUser: true, launches: 2, sentinelSha256: hash('sentinel'),
            sessionReopened: true, contentVerified: true,
            schemaVersion: 1, target, nativeArch: arch, releaseSha: null, previousVersion: previous, previousSha256,
            installerSha256: hash(prefix + installer).toUpperCase(),
            previousReportedVersion: previous === '0.7.7' ? '999.0.0-local' : previous, upgradedVersion: candidate,
            relaunchVersion: candidate, sessionId: crypto.randomUUID(), messageId: crypto.randomUUID(), transcriptSha256: hash('transcript'),
            source: { name: oldName, version: previous, sha256: previousSha256 } },
        },
      }))
    }
  }
  writeFileSync(join(evidence, 'previous.json'), JSON.stringify({
    tag_name: 'v' + previous, draft: false, prerelease: false, assets: oldAssets,
  }))
  mergeUpdateMetadataArtifacts({ metadataDir: raw, outDir: metadata })
  receipt(candidate)
  if (published) {
    for (const [target, , channel, update] of targets) {
      if (macos === 'unsigned' && target.startsWith('macos')) continue
      const path = join(evidence, target, 'upgrade.json')
      const feed = {
        metadataUrl: DIRECT_GITHUB_RELEASE_FEED_URL + channel, metadataSha256: hash(readFileSync(join(metadata, channel))),
        downloadUrl: DIRECT_GITHUB_RELEASE_FEED_URL + prefix + update, downloadedSha256: hash(readFileSync(join(payloads, prefix + update))),
        restartedVersion: candidate,
      }
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), feed }))
    }
  }
  return { bundle, version: candidate, sha, previous, macos, phase: published ? 'published' as const : 'candidate' as const }
}

test('selects the highest earlier stable desktop receipt for each native installer and pins the original release', () => {
  const release = (value: string) => ({
    tag_name: 'v' + value, draft: false, prerelease: false,
    assets: targets.map(([target, installer]) => asset('EchoFlow-AgentMates-' + value + '-' + installer, target)),
  })
  const prior = release('1.9.0')
  const releases = [release('1.10.0'), release('1.8.9'), { ...release('1.9.9'), draft: true },
    { ...release('1.9.8'), prerelease: true }, prior, release('1.11.0'), release('1.9.7-rc.1'),
    { ...release('1.9.6'), tag_name: 'mobile-v1.9.6' }]
  for (const [target, installer] of targets) {
    const [platform, arch] = target.split('-')
    const selected = selectUpgradePackages(releases, version, platform, arch)
    expect(selected).toMatchObject({
      previousVersion: '1.9.0', previous: 'EchoFlow-AgentMates-1.9.0-' + installer,
      candidate: prefix + installer, sha256: hash(target),
    })
    const original = upgradePackages(platform === 'windows' ? 'win32' : platform === 'macos' ? 'darwin' : 'linux', arch)
    const pinned = { ...release('0.7.7'), assets: [{ ...asset(original.previous, ''), digest: 'sha256:' + original.sha256 }] }
    expect(selectUpgradePackages([pinned, release('0.7.8'), release('0.8.0')], '0.8.0', platform, arch)).toMatchObject(original)
    pinned.assets[0].digest = 'sha256:' + hash('other')
    expect(() => selectUpgradePackages([pinned], '0.8.0', platform, arch)).toThrow('Original installer digest')
  }
  const select = (entries: unknown[]) => selectUpgradePackages(entries, version, 'windows', 'x64')
  expect(() => select([prior, prior])).toThrow('Duplicate')
  expect(() => select([release('0.7.6'), release(version)])).toThrow('older')
  expect(() => select([release('1.8.9'), { ...prior, assets: prior.assets.slice(1) }])).toThrow('win-x64.exe')
  expect(() => select([{ ...prior, assets: [...prior.assets, prior.assets[0]] }])).toThrow('Duplicate')
  expect(() => select([{ ...prior, assets: [{ ...prior.assets[0], digest: null }] }])).toThrow()
  expect(() => selectUpgradePackages([prior], version, 'linux', 'ia32')).toThrow()
})

test('Windows upgrade smoke binds both generations, preserves the limited legacy retry and reopens history before cleanup', () => {
  const smoke = readFileSync('desktop/scripts/windows-installer-smoke.ps1', 'utf8')
  expect(smoke).toContain('$previousPackage = Resolve-PreviousPackage')
  expect(smoke).toContain('./scripts/pr/windows-installer-upgrade.test.ts')
  expect(smoke).toContain("-ne -1073741819")
  expect(smoke).toMatch(/\$previousPackage\.legacy[\s\S]*?ProcessId[\s\S]*?Test-Path -LiteralPath \$previousInstallDir[\s\S]*?retry/i)
  expect(smoke).toMatch(/'startup', 'relaunch'[\s\S]*?-Session[\s\S]*?Assert-PreviousVersionProfile -Stage \$launch/)
  expect(smoke).toContain('/api/status/diagnostics')
  expect(smoke).toContain('/api/sessions/')
  expect(smoke).toContain('/messages?mode=full')
  expect(smoke).toContain('source = $previousPackage')
  expect(smoke).toContain('standardUser = -not (Test-IsProcessElevated)')
  expect(smoke).toContain('launches = 2')
  expect(smoke).toContain('sentinelSha256 = $profiles[0].sentinelHash')
  expect(smoke).toContain('windowsSplit.ts')
  const split = smoke.slice(smoke.indexOf('function Invoke-SplitProfileSmoke'), smoke.indexOf('function Invoke-PreviousVersionUpgrade'))
  expect(split).toMatch(/New-Item -ItemType Directory -Path \(Join-Path \$userProfile 'AppData\\Roaming'\) -Force[\s\S]+?Invoke-InstalledApplicationSmoke/)
  expect(split).toContain("Join-Path $sharedHome 'appearance-state.json'")
  expect(split).toContain('Get-FileHash -LiteralPath $savedAppearance -Algorithm SHA256).Hash -ne $appearanceHash')
  expect(split).toContain('Get-FileHash -LiteralPath $localAppearance -Algorithm SHA256).Hash -eq $appearanceHash')
  expect(split).toMatch(/WriteAllText\(\$appearance, '\{'\)[\s\S]+?\$appearanceHash = [^\n]*Get-FileHash/)
  expect(split).toMatch(/foreach \(\$launch in @\('startup', 'relaunch', 'retired-provider'\)\)[\s\S]+?Get-FileHash -LiteralPath \$appearance -Algorithm SHA256\)\.Hash -ne \$appearanceHash/)
  expect(split).toMatch(/if \(\$launch -eq 'retired-provider'\)[\s\S]+?Move-Item -LiteralPath \$old[\s\S]+?Invoke-InstalledApplicationSmoke[\s\S]+?Assert-UpgradeTranscripts/)
  expect(split).toContain('Get-FileHash -LiteralPath $accepted -Algorithm SHA256).Hash -ne $receiptHash')
  expect(smoke).toMatch(/if \(-not \$PreviousInstaller\) \{\s+\$activeCheck = 'accepted-split-restart'\s+Invoke-SplitProfileSmoke/)
  expect(smoke).toMatch(/^    Invoke-SplitProfileSmoke\s*$/m)
  expect(smoke).toContain('previousReportedVersion = $previousReportedVersion')
  expect(smoke).toContain('upgradedVersion = $upgradedVersion')
  expect(smoke).toContain('Conflicting Windows application profiles')
  expect(smoke).toContain('retained WAL SHA-256')
  expect(smoke).toContain('Join-Path $testRoot "旧\\$($productIdentity.name)"')
  expect(smoke).toContain('Assert-InstallerRegistration -PreviousVersion -SameProduct:(-not $previousPackage.legacy)')
  expect(smoke).toContain('-PreviousVersion:($previousPackage.legacy) -ExpectedVersion $previousVersion')
  expect(smoke).toContain('relaunchVersion = $session.relaunchVersion')
  expect(smoke).toContain('sessionReopened = $session.sessionReopened')
  expect(smoke).toContain('contentVerified = $session.contentVerified')
  expect(smoke).toContain('upgrade-windows-$Arch.json')
})

// Allow the fixture's 30s PowerShell deadline to fire before Bun tears it down.
test.skipIf(process.platform !== 'win32')('Windows upgrade retries reads without replaying legacy writes or misrouting projects', async () => {
  await runWindowsSmokeFixture(bundle, ['New-UpgradeSession', 'Assert-UpgradeLaunch', 'Invoke-InstalledApplicationSmoke'], String.raw`
$testRoot = $evidenceDir = $PSScriptRoot
$launchNumber = 0
$Arch = 'x64'
$productIdentity = @{ configDir = 'echoflow-code' }
$config = Join-Path $env:USERPROFILE '.claude'
$project = Join-Path $env:TEMP 'A+B'
$session = New-UpgradeSession -Directory $config -Version '0.7.7' -Project $project
$session['sharedProfileName'] = 'Legacy'
$row = [pscustomobject]@{ id = $session.id; workDir = $project; projectPath = $session.projectPath; workDirExists = $true; projectRoot = $env:TEMP }
$message = @{ id = $session.messageId; type = 'user'; content = $session.content }
$db = Join-Path $config '${LEGACY_INTERNAL_DIRNAMES[0]}\db'
New-Item -ItemType Directory -Path $db -Force | Out-Null
foreach ($name in @('index-v1.sqlite', 'search-index-v1.sqlite')) { [IO.File]::WriteAllText((Join-Path $db $name), 'fixture') }
function Write-SmokeDiagnostic {}
function Write-InstalledApplicationDiagnostics {}
function Invoke-ProcessHelperCleanup {}
function Start-Process {
  [IO.File]::WriteAllText((Join-Path $config 'desktop-server-state.json'), '{"lastPort":34567}')
  $snapshot = if ($failure -eq 'bootstrap') { '{"reason":"storage-bootstrap: missing profile","missingWindow":true}' }
    else { '{"reason":"after-final-show","visible":true,"destroyed":false}' }
  [IO.File]::WriteAllText($env:${legacyEnvName('ELECTRON_WINDOW_SMOKE_LOG')}, $snapshot)
  $app = [pscustomobject]@{ HasExited = $false }
  $app | Add-Member ScriptMethod WaitForExit { return $true }
  $app | Add-Member ScriptMethod Dispose {}
  return $app
}
function Invoke-WebRequest($Uri) {
  if ($Uri -like '*/health') { return @{ StatusCode = 200; Content = '{"status":"ok"}' } }
  return @{ StatusCode = 200; Content = '<html>' }
}
function Invoke-RestMethod($Uri) {
  switch ($Uri) {
    "$base/api/status" { return @{ status = 'ok'; version = '999.0.0-local' } }
    "$base/api/status/diagnostics" { return @{ platform = 'win32'; arch = $Arch; configDir = $config } }
    "$base/api/sessions" { return @{ sessions = $listed; index = @{ indexed = 1 } } }
    "$base/api/sessions?project=$([Uri]::EscapeDataString($project))" { return @{ sessions = $scopedRows } }
    "$base/api/sessions/$($row.id)/messages?mode=full" { return @{ page = @{ historyComplete = $true }; messages = @($message) } }
    "$base/api/desktop-ui/preferences/profile" {
      $calls.put++
      if ($failure -eq 'put') { throw 'lost put response' }
      return @{ ok = $true; preferences = @{ profile = @{ displayName = 'Legacy' } } }
    }
    "$base/api/session-collaboration/$($row.id)/stop" {
      $calls.stop++
      if ($failure -eq 'stop') { throw 'lost stop response' }
      return @{ ok = $true }
    }
    "$base/api/session-collaboration/$($row.id)/status" {
      $calls.read++
      if ($failure -eq 'read' -and $calls.read -eq 1) { throw 'transient read failure' }
      return @{ members = @(@{ sessionId = $row.id; rootSessionId = $row.id; state = 'stopped'; stopped = $true }); messages = @() }
    }
    default { throw "Unexpected request $Uri" }
  }
}
$listed = $scopedRows = @($row)
foreach ($failure in @('read', 'put', 'stop', 'bootstrap')) {
  $calls = @{ put = 0; stop = 0; read = 0 }
  try {
    $version = Invoke-InstalledApplicationSmoke -FilePath old.exe -InstallDirectory $testRoot -IsolatedUserProfile $env:USERPROFILE -ConfigDir $config -PreviousVersion -ExpectedVersion '0.7.7' -Session $session -TimeoutSeconds 3
    if ($failure -ne 'read' -or $version -cne '999.0.0-local' -or $calls.read -ne 2) { throw 'Missing readback' }
  } catch {
    if ($failure -eq 'bootstrap' -and $_.Exception.Message -ceq 'storage-bootstrap: missing profile') {
      if ($calls.put -or $calls.stop -or $calls.read) { throw 'Accessed session after storage failure' }
      continue
    }
    if ($failure -eq 'read' -or $_.Exception.Message -cne "lost $failure response") { throw }
  }
  $expectedStops = if ($failure -eq 'put') { 0 } else { 1 }
  if ($calls.put -ne 1 -or $calls.stop -ne $expectedStops) { throw "Replayed legacy write after $failure failure" }
}
$other = @{ id = [guid]::NewGuid().ToString(); workDir = $env:TEMP; projectPath = 'other'; workDirExists = $true }
foreach ($failure in @('session list', 'project')) {
  if ($failure -eq 'session list') { $listed = @($row, $other) }
  else { $listed = @($row); $scopedRows = @($row, $other) }
  try {
    Assert-UpgradeLaunch -Port 34567 -ExpectedVersion '0.7.7' -Session $session -ExpectedConfigDir $config -ReadinessOnly
    throw 'Accepted unrelated session'
  } catch {
    if ($_.Exception.Message -notlike "*$failure*") { throw }
  }
}
`)
}, 35_000)

test.skipIf(process.platform !== 'win32')('checks both installer identities and retained profiles in PowerShell without running installers', () => {
  const source = readFileSync('desktop/scripts/windows-installer-smoke.ps1', 'utf8')
  const validate = source.match(/function Resolve-PreviousPackage \{[\s\S]*?^\}/m)?.[0]
  const seed = source.match(/function New-PreviousVersionProfile \{[\s\S]*?^\}/m)?.[0]
  const profile = source.match(/function Assert-PreviousVersionProfile \{[\s\S]*?^\}/m)?.[0]
  const launch = source.match(/function Assert-UpgradeLaunch \{[\s\S]*?^\}/m)?.[0]
  const session = source.match(/function New-UpgradeSession \{[\s\S]*?^\}/m)?.[0]
  const registration = source.match(/function Assert-InstallerRegistration \{[\s\S]*?^\}/m)?.[0]
  if (!validate || !seed || !profile || !launch || !session || !registration) throw Error('Missing upgrade validation functions')
  const brand = readFileSync('brand/product.json', 'utf8').replaceAll("'", "''")
  const script = `
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
${validate}
${seed}
${profile}
${session}
${launch}
${registration}
function Write-SmokeDiagnostic {}
function Assert-Rejected([scriptblock]$Action, [string]$Reason) {
  try { & $Action } catch {
    if ($_.Exception.Message -notlike $Reason) { throw }
    return
  }
  throw "Expected rejection: $Reason for $Action"
}
$productIdentity = '${brand}' | ConvertFrom-Json
$longProject = (Join-Path $env:TEMP 'p').PadRight(201, 'x')
Assert-Rejected { New-UpgradeSession -Directory $env:TEMP -Version '0.7.7' -Project $longProject } '*project*200*'
if (Test-Path -LiteralPath $longProject) { throw 'Created an unsupported project' }
function Invoke-RestMethod {
  param($Uri, [switch]$UseBasicParsing, $TimeoutSec, $MaximumRedirection)
  if ($MaximumRedirection -ne 0) { throw 'Unexpected redirect policy' }
  switch ($Uri) {
    'http://127.0.0.1:34567/api/status' { return $fixtureStatus }
    'http://127.0.0.1:34567/api/status/diagnostics' { return $fixtureRuntime }
    'http://127.0.0.1:34567/api/sessions' { return $fixtureList }
    "http://127.0.0.1:34567/api/sessions/$($entry.sessionId)/messages?mode=full" { return $fixtureHistory }
    default { throw "Unexpected request: $Uri" }
  }
}
foreach ($architecture in @('arm64', 'x64')) {
  $other = if ($architecture -eq 'arm64') { 'x64' } else { 'arm64' }
  foreach ($source in @('EchoFlow-Code-0.7.7', 'EchoFlow-AgentMates-0.8.0', 'EchoFlow-AgentMates-1.9.0')) {
    $file = Join-Path $env:TEMP "$source-win-$architecture.exe"
    [IO.File]::WriteAllText($file, 'fixture')
    $digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash
    $candidate = 'a' * 64
    $result = Resolve-PreviousPackage $file $digest $candidate '1.10.0' $architecture
    $legacy = $source -eq 'EchoFlow-Code-0.7.7'
    $previousVersion = $source.Split('-')[-1]
    if ($previousVersion -ceq '0.8.0') {
      $result = Resolve-PreviousPackage $file $digest $candidate '0.8.1' $architecture
    }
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
    & {
      $previousUninstaller = Join-Path $env:TEMP "Uninstall $($previousIdentity.name).exe"
      $expectedKey = if ($legacy) { '07d0e591-9bc6-566f-a3d9-c3e3d8d98e53' } else { '1be20602-0afb-5672-9589-caf881ba884d' }
      function Test-Path($LiteralPath) { return $false }
      function Get-ItemProperty($LiteralPath) {
        if (-not $LiteralPath.StartsWith($expectedHive) -or -not $LiteralPath.EndsWith($expectedKey)) { throw 'Wrong registry key' }
        return @{ UninstallString = ('"{0}" {1}' -f $previousUninstaller, $installScope); InstallLocation = $env:TEMP }
      }
      foreach ($AllUsers in @($false, $true)) {
        $installScope = if ($AllUsers) { '/allusers' } else { '/currentuser' }
        $expectedHive = if ($AllUsers) { 'HKLM:' } else { 'HKCU:' }
        Assert-InstallerRegistration -PreviousVersion -SameProduct:(-not $result.legacy)
      }
    }
    $userProfile = Join-Path $env:TEMP "$previousVersion-$architecture"
    $localAppData = Join-Path $userProfile 'Local'
    $appData = $env:APPDATA = Join-Path $userProfile 'Roaming'
    $profileDir = Join-Path $localAppData $previousIdentity.name
    $browser = Join-Path $appData $productIdentity.legacyDesktopPackageNames[0]
    $profiles = @(
      New-PreviousVersionProfile -Kind Local -Directory $profileDir -Version $previousVersion
      if ($legacy) { New-PreviousVersionProfile -Kind Roaming -Directory $browser -Version $previousVersion }
    )
    $marker = $profiles[0].marker
    $sentinel = $profiles[0].sentinel
    $initialMarker = [IO.File]::ReadAllBytes($marker)
    $saved = Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json
    $session = New-UpgradeSession -Directory $profileDir -Version $previousVersion -Project (Join-Path $userProfile 'p')
    $entry = Get-Content -LiteralPath $session.file -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($entry.version -cne $previousVersion) { throw 'Wrong transcript version' }
    $Arch = $architecture
    $fixtureStatus = @{ status = 'ok'; version = $previousVersion }
    $fixtureRuntime = @{ platform = 'win32'; arch = $architecture }
    $reported = Assert-UpgradeLaunch -Port 34567 -ExpectedVersion $previousVersion
    if ($reported -cne $previousVersion) { throw 'Missing original sidecar version' }
    if ($previousVersion -ceq '0.8.0') {
      $fixtureStatus.version = '999.0.0-local'
      Assert-Rejected { Assert-UpgradeLaunch -Port 34567 -ExpectedVersion $previousVersion } '*installed version*'
      $fixtureStatus.version = '0.8.1'
      if ((Assert-UpgradeLaunch -Port 34567 -ExpectedVersion '0.8.1') -cne '0.8.1') { throw 'Missing upgraded sidecar version' }
    }
    $fixtureStatus.version = '1.10.0'
    $fixtureList = @{ sessions = @(@{ id = $entry.sessionId }) }
    $message = @{ id = $entry.uuid; type = 'user'; content = $entry.message.content }
    $fixtureHistory = @{ messages = @($message); page = @{ historyComplete = $true } }
    $probe = { Assert-UpgradeLaunch -Port 34567 -ExpectedVersion '1.10.0' -Session $session }
    & $probe
    if ($session.relaunchVersion -cne '1.10.0' -or !$session.sessionReopened -or !$session.contentVerified) { throw 'Missing relaunch evidence' }
    $fixtureHistory.page.historyComplete = $false
    Assert-Rejected $probe '*message identity or content*'
    $fixtureHistory.page.historyComplete = $true
    $message.id = @($entry.uuid)
    Assert-Rejected $probe '*message identity or content*'
    $message.id = $entry.uuid
    $message.content = 'wrong'
    Assert-Rejected $probe '*message identity or content*'
    $message.content = $entry.message.content
    $split = @{ id = $entry.sessionId; messageId = $null; content = $message.content }
    foreach ($messageId in @([guid]::Empty.ToString(), " $($entry.uuid) ")) {
      $message.id = $messageId
      Assert-Rejected { Assert-UpgradeLaunch -Port 34567 -ExpectedVersion '1.10.0' -Session $split } '*message identity*'
    }
    $message.id = $entry.uuid
    $fixtureList.sessions = @()
    Assert-Rejected $probe '*session list*'
    $fixtureRuntime.platform = 'linux'
    Assert-Rejected $probe '*platform*'
    $fixtureRuntime.platform = 'win32'
    $fixtureRuntime.arch = $other
    Assert-Rejected $probe '*architecture*'
    $fixtureRuntime.arch = $architecture
    $fixtureStatus.version = '999.0.0-local'
    Assert-Rejected $probe '*installed version*'
    if ((Assert-UpgradeLaunch -Port 34567 -ExpectedVersion '0.7.7') -cne '999.0.0-local') { throw 'Lost legacy sidecar version' }
    function Save-Marker {
      [IO.File]::WriteAllText($marker, (ConvertTo-Json -InputObject $saved -Depth 8 -Compress))
    }
    Assert-PreviousVersionProfile -Stage conflict -Original
    Assert-PreviousVersionProfile -Stage upgrade -Original
    if ($legacy) {
      $browserFile = $profiles[1].sentinel
      $retained = [IO.File]::ReadAllBytes($browserFile)
      [IO.File]::WriteAllText($browserFile, 'unexpected change')
      Assert-Rejected { Assert-PreviousVersionProfile -Stage upgrade -Original } '*changed Roaming profile*'
      [IO.File]::WriteAllBytes($browserFile, $retained)
    }
    $otherIdentity = if ($legacy) { $current } else { $old }
    $saved.owner = $otherIdentity.name
    $saved.appId = $otherIdentity.appId
    Save-Marker
    Assert-Rejected { Assert-PreviousVersionProfile -Stage upgrade -Original } '*changed Local profile*'
    $saved.owner = $current.name
    $saved.appId = $current.appId
    if ($legacy) { Save-Marker } else { [IO.File]::WriteAllBytes($marker, $initialMarker) }
    foreach ($stage in @('startup', 'relaunch', 'uninstall')) {
      Assert-PreviousVersionProfile -Stage $stage
      if ($legacy) {
        $browserMarker = $profiles[1].marker
        $originalMarker = [IO.File]::ReadAllBytes($browserMarker)
        [IO.File]::WriteAllText($browserMarker, '{"owner":"other"}')
        Assert-Rejected { Assert-PreviousVersionProfile -Stage $stage } '*changed Roaming profile*'
        [IO.File]::WriteAllBytes($browserMarker, $originalMarker)
      } else {
        New-Item -ItemType Directory -Path $browser -Force | Out-Null
        Assert-Rejected { Assert-PreviousVersionProfile -Stage $stage } '*unexpected legacy profile*'
        Remove-Item -LiteralPath $browser
      }
    }
    if ($legacy -or $previousVersion -ceq '0.8.0') {
      & {
        $profiles = @($profiles[0])
        $appData = $env:APPDATA = Join-Path $userProfile 'Chromium'
        $browser = Join-Path $appData $productIdentity.legacyDesktopPackageNames[0]
        $levelDb = Join-Path $browser 'Local Storage\\leveldb'
        New-Item -ItemType Directory -Path $levelDb -Force | Out-Null
        $browserFile = Join-Path $levelDb '000001.log'
        [IO.File]::WriteAllText($browserFile, 'retained')
        $browserHash = (Get-FileHash -LiteralPath $browserFile -Algorithm SHA256).Hash
        $checkBrowser = { Assert-PreviousVersionProfile -Stage relaunch -RetainedBrowserHash $browserHash }
        if (!$legacy) {
          Assert-Rejected $checkBrowser '*retained browser profile*'
          $localAppData = Join-Path $userProfile 'Adopted'
          $profileDir = Join-Path $localAppData $productIdentity.storageName
          $profiles = @(New-PreviousVersionProfile -Kind Local -Directory $profileDir -Version $previousVersion)
          Assert-PreviousVersionProfile -Stage startup -RetainedBrowserHash $browserHash
        }
        & $checkBrowser
        [IO.File]::WriteAllText($browserFile, 'changed')
        Assert-Rejected $checkBrowser '*retained browser profile*'
        [IO.File]::WriteAllText($browserFile, 'retained')
        [IO.File]::WriteAllText((Join-Path $browser 'app.json'), '{}')
        Assert-Rejected $checkBrowser '*retained browser profile*'
      }
      $env:APPDATA = $appData
    }
    $invalid = @{
      owner = $old.name; appId = $old.appId; previousVersion = '1.10.0'; schemaVersion = '1'
      unknown = @{ nested = @{ retain = $true; values = @(0, $true, '中文', $null) } }
    }
    foreach ($key in $invalid.Keys) {
      $original = $saved.$key
      $saved.$key = $invalid[$key]
      Save-Marker
      Assert-Rejected { Assert-PreviousVersionProfile -Stage $key } '*changed Local profile*'
      $saved.$key = $original
    }
    foreach ($key in @('unknown', 'owner', 'appId', 'previousVersion')) {
      $original = $saved.$key
      $saved.$key = @($original)
      Save-Marker
      Assert-Rejected { Assert-PreviousVersionProfile -Stage "array-$key" } '*changed Local profile*'
      $saved.$key = $original
    }
    if ($legacy) { Save-Marker } else { [IO.File]::WriteAllBytes($marker, $initialMarker) }
    $split = Join-Path $localAppData $otherIdentity.name
    New-Item -ItemType Directory -Path $split | Out-Null
    Assert-Rejected { Assert-PreviousVersionProfile -Stage split } '*split the original profile*'
    Remove-Item -LiteralPath $split
    [IO.File]::WriteAllText($sentinel, 'changed')
    Assert-Rejected { Assert-PreviousVersionProfile -Stage sentinel } '*changed Local profile*'
  }
}
Write-Output 'verified both profiles on x64 and arm64'`
  const probe = join(bundle, 'upgrade-probe.ps1')
  writeFileSync(probe, '\uFEFF' + script)
  const result = Bun.spawnSync(['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    probe], { env: createSandboxedTestEnvironment(bundle), timeout: 30000 })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(result.stdout.toString()).toContain('verified both profiles on x64 and arm64')
}, 35_000)

test.each(['signed', 'unsigned'] as const)('artifacts require the exact %s payload and channel names', async macos => {
  fixture(macos)
  const config = { bundle, version, sha, macos, phase: 'artifacts' }
  const channels = ['latest.yml', 'latest-linux.yml', 'latest-linux-arm64.yml']
  if (macos === 'signed') channels.push('latest-mac.yml')
  expect(readdirSync(metadata).sort()).toEqual(channels.sort())
  await expect(verifyDesktopUpgrade(config)).resolves.toMatchObject({ phase: 'artifacts' })
  writeFileSync(join(payloads, prefix + 'linux-arm64.AppImage.blockmap'), 'optional')
  receipt()
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('Unexpected release receipt asset count')
  rmSync(join(payloads, prefix + 'mac-arm64.zip.blockmap'))
  receipt()
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('Unexpected or missing')
})

test.each(['zip', 'dmg'])('rejects a cross-architecture macOS %s map even with its own matching receipt', async extension => {
  const macos = extension === 'zip' ? 'signed' : 'unsigned'
  fixture(macos)
  const config = { bundle, version, sha, phase: 'artifacts', macos }
  await expect(verifyDesktopUpgrade(config)).resolves.toMatchObject({ phase: 'artifacts' })
  const path = join(payloads, prefix + 'mac-x64.' + extension + '.blockmap')
  const other = readFileSync(join(payloads, prefix + 'mac-arm64.' + extension + '.blockmap'))
  writeFileSync(path, other)
  receipt()
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow(extension + '.blockmap')
  expect(readFileSync(path)).toEqual(other)
})

test.each(['1', '2'])('checks every named Windows blockmap v%s block even with a matching receipt', async mapVersion => {
  fixture()
  const config = { bundle, version, sha, phase: 'artifacts', macos: 'signed' }
  const name = prefix + 'win-x64.exe'
  const path = join(payloads, name + '.blockmap')
  const bytes = readFileSync(join(payloads, name))
  const blocks = [bytes.subarray(0, 5), bytes.subarray(5)]
  const entry = { name, offset: 0, sizes: blocks.map(block => block.length), checksums: blocks.map(hash) }
  const setMap = (map: typeof entry) => {
    writeFileSync(path, Bun.gzipSync(JSON.stringify({ version: mapVersion, files: [map] })))
    receipt()
  }
  setMap(entry)
  await expect(verifyDesktopUpgrade(config)).resolves.toMatchObject({ phase: 'artifacts' })
  setMap({ ...entry, checksums: [entry.checksums[0]!, hash('wrong')] })
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('blockmap')
  setMap({ ...entry, name: name.replace('x64', 'arm64') })
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('blockmap')
  setMap({ ...entry, sizes: [5], checksums: [entry.checksums[0]!] })
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('blockmap')
})

test('checks Windows builder v2 maps against the installer despite a matching receipt', async () => {
  fixture()
  const config = { bundle, version, sha, phase: 'artifacts', macos: 'signed' }
  const path = join(payloads, prefix + 'win-x64.exe.blockmap')
  const bytes = readFileSync(join(payloads, prefix + 'win-x64.exe'))
  // BLAKE2b-18 of the literal fixture name EchoFlow-AgentMates-1.10.0-win-x64.exe.
  const checksum = 'IwuiqlOnu1LNseb3Jah7BS2v'
  for (const expected of [checksum, 'AwuiqlOnu1LNseb3Jah7BS2v']) {
    const map = Buffer.from(Bun.gzipSync(JSON.stringify({
      version: '2', files: [{ name: 'file', offset: 0, sizes: [bytes.length], checksums: [expected] }],
    })))
    writeFileSync(path, map)
    receipt()
    if (expected === checksum) await expect(verifyDesktopUpgrade(config)).resolves.toMatchObject({ phase: 'artifacts' })
    else await expect(verifyDesktopUpgrade(config)).rejects.toThrow('blockmap')
    expect(readFileSync(path)).toEqual(map)
  }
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
  test.each([['0.8.0', '0.8.1'], ['1.9.0', version]])('prepares verified ' + arch + ' Windows inputs from %s to %s without running installers', async (previous, candidate) => {
    const config = { ...fixture('signed', previous, false, candidate), phase: 'windows-inputs', arch }
    const prefix = 'EchoFlow-AgentMates-' + candidate + '-'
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
      '--bundle', bundle, '--version', candidate, '--sha', sha, '--phase', config.phase,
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
  for (const change of [{ standardUser: false }, { launches: 1 }, { sentinelSha256: undefined },
    { sessionId: undefined }, { messageId: 'wrong' }, { transcriptSha256: undefined }, { sessionReopened: false }, { contentVerified: false }]) {
    report.checks['previous-version-upgrade'] = { ...upgrade, ...change }
    writeFileSync(path, JSON.stringify(report))
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('previous-version-upgrade')
  }
  report.checks['previous-version-upgrade'] = { ...upgrade, source: { ...upgrade.source, sha256: hash('wrong') } }
  writeFileSync(path, JSON.stringify(report))
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('Windows installer report mismatch')
})

test.each(['candidate_version', 'run_id'])('does not downgrade a partial frozen receipt with %s to legacy evidence', async field => {
  const config = fixture('unsigned', '0.8.0', false, '0.8.1')
  const path = join(evidence, 'previous.json')
  const original = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...original, id: 42, [field]: field === 'run_id' ? 1 : config.version }))
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('previous_release_sha')
})

test('cross-checks the comparison report with the frozen release and keeps the coverage base independent', async () => {
  const config = fixture('signed', '0.8.0', false, '0.8.1')
  const path = join(evidence, 'previous.json')
  const legacy = JSON.parse(readFileSync(path, 'utf8'))
  const frozen = { ...legacy, id: 42, previous_release_sha: 'c'.repeat(40), candidate_sha: sha, candidate_version: config.version, run_id: 1 }
  const comparison = { coverage_base_sha: 'd'.repeat(40), previous_release_sha: frozen.previous_release_sha, candidate_sha: sha }
  const report = join(evidence, 'comparison.json')
  writeFileSync(path, JSON.stringify(frozen))
  writeFileSync(report, JSON.stringify(comparison))
  await expect(verifyDesktopUpgrade(config)).resolves.toMatchObject({ previous: '0.8.0' })
  writeFileSync(path, JSON.stringify({ ...frozen, id: 3 }))
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('Candidate cannot be the previous release')
  writeFileSync(path, JSON.stringify(frozen))
  rmSync(report)
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('comparison.json')
  for (const change of [{ candidate_sha: 'e'.repeat(40) }, { previous_release_sha: 'e'.repeat(40) }, { coverage_base_sha: null }]) {
    writeFileSync(report, JSON.stringify({ ...comparison, ...change }))
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('comparison.json')
  }
  writeFileSync(report, JSON.stringify(comparison))
  writeFileSync(path, JSON.stringify(legacy))
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('previous.json')
})

test('binds the frozen draft and six upgrade reports to the staged desktop receipt after a single retry', async () => {
  const config = { ...fixture('unsigned', '1.9.0'), phase: 'smoke' }
  const path = join(evidence, 'previous.json')
  const prior = { ...JSON.parse(readFileSync(path, 'utf8')), id: 41 }
  const draft = { id: 42, tag_name: 'v' + version, draft: true, prerelease: false, assets: [] }
  const previous = freezeUpgradeRelease([prior, draft], version, sha, 123, () => 'c'.repeat(40), draft.id)
  const comparison = { previous_release_sha: 'c'.repeat(40), coverage_base_sha: 'd'.repeat(40), candidate_sha: sha }
  writeFileSync(path, JSON.stringify(previous))
  writeFileSync(join(evidence, 'comparison.json'), JSON.stringify(comparison))
  for (const [target, installer] of targets) {
    const name = 'EchoFlow-AgentMates-1.9.0-' + installer
    const source = { name, version: '1.9.0', sha256: hash(name) }
    const windows = target.startsWith('windows-')
    const report = {
      schemaVersion: 1, status: 'passed', target, nativeArch: target.split('-')[1], releaseSha: sha,
      runId: 123, runAttempt: target === 'linux-arm64' ? 2 : 1, previousVersion: '1.9.0', previousReportedVersion: '1.9.0',
      previousSha256: source.sha256, installerSha256: hash(readFileSync(join(payloads, prefix + installer))),
      upgradedVersion: version, relaunchVersion: version, ...(windows && { source }),
      sessionId: crypto.randomUUID(), messageId: crypto.randomUUID(), sessionReopened: true, contentVerified: true,
    }
    writeFileSync(join(evidence, 'upgrade-' + target + '.json'), (windows ? '\uFEFF' : '') + JSON.stringify(report))
  }
  const env = {
    MACOS_SIGNED: 'false', APP_VERSION: version, RELEASE_SHA: sha, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2',
    OFFICIAL_RELEASE: 'true', RELEASE_ID: '42', PREVIOUS_RELEASE: JSON.stringify(previous), COVERAGE_BASE_SHA: comparison.coverage_base_sha,
  }
  const assets = await stagingAssets(bundle, env)
  const receiptPath = join(bundle, 'desktop-release-receipt.json')
  const original = desktopReleaseReceipt.parse(JSON.parse(readFileSync(receiptPath, 'utf8')))
  expect(assets).toEqual(original.assets.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  const candidate = {
    ...original, assets, schema_version: 1, comparison, release_id: 42, run_id: 123, run_attempt: 2, workflow_sha: 'b'.repeat(40),
  }
  expect(verifyDesktopReceiptEvidence(evidence, candidate)).toEqual(previous)
  writeFileSync(receiptPath, JSON.stringify(candidate))
  await expect(verifyDesktopUpgrade(config)).resolves.toMatchObject({ nativeRuns: 'reports-only', previous: '1.9.0' })
  await expect(stagingAssets(bundle, { ...env, RELEASE_ID: '43' })).rejects.toThrow('candidate draft')
  const replaced = assets.map(file => file.name === prefix + 'win-x64.exe' ? asset(file.name, 'replacement') : file)
  for (const [change, reason] of [
    [{ release_id: 43 }, 'candidate draft'], [{ run_id: 124 }, 'run mismatch'], [{ run_attempt: 1 }, 'linux-arm64'],
    [{ workflow_sha: 'invalid' }, 'workflow_sha'], [{ release_sha: candidate.workflow_sha }, 'comparison'],
    [{ assets: replaced }, 'windows-x64: installerSha256'], [{ assets: [...assets, assets[0]] }, 'desktop receipt assets'],
    [{ comparison: { ...comparison, coverage_base_sha: sha } }, 'coverage base'],
  ] as const) {
    expect(() => verifyDesktopReceiptEvidence(evidence, { ...candidate, ...change })).toThrow(reason)
  }
  const swapped = previous.assets.map(file => file.name.endsWith('-mac-arm64.dmg') ? asset(file.name, 'replacement') : file)
  writeFileSync(path, JSON.stringify({ ...previous, assets: swapped }))
  expect(() => verifyDesktopReceiptEvidence(evidence, candidate)).toThrow('macos-arm64: previousSha256')
  await expect(stagingAssets(bundle, env)).rejects.toThrow('Frozen previous.json changed')

  const manifest = hash('paired manifest')
  writeFileSync(path, JSON.stringify({ ...previous, android_manifest_sha256: manifest }))
  expect(() => verifyDesktopReceiptEvidence(evidence, candidate, manifest)).toThrow('workflow SHA')
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('workflow SHA')
  expect(verifyDesktopReceiptEvidence(evidence, { ...candidate, workflow_sha: sha }, manifest)).toMatchObject(previous)
})

test('binds the Windows target, installed version and reopened session to the candidate receipt', async () => {
  const config = fixture('signed', '0.8.0', false, '0.8.1')
  const path = join(evidence, 'windows-arm64', 'result.json')
  const report = JSON.parse(readFileSync(path, 'utf8').trim())
  await expect(verifyDesktopUpgrade(config)).resolves.toMatchObject({ previous: '0.8.0' })
  for (const [check, change] of [
    ['installer-identity', { target: 'windows-x64' }], ['installer-identity', { version: '0.8.0' }],
    ['previous-version-upgrade', { relaunchVersion: '0.8.0' }],
    ['previous-version-upgrade', { upgradedVersion: '0.8.0' }],
    ['previous-version-upgrade', { previousVersion: '0.7.7' }],
    ['previous-version-upgrade', { previousReportedVersion: '999.0.0-local' }],
    ['previous-version-upgrade', { previousReportedVersion: undefined }],
    ['previous-version-upgrade', { releaseSha: 'b'.repeat(40) }],
    ['previous-version-upgrade', { target: 'windows-x64' }],
    ['previous-version-upgrade', { nativeArch: 'x64' }],
    ['previous-version-upgrade', { previousSha256: hash('EchoFlow-AgentMates-0.8.0-win-x64.exe') }],
    ['previous-version-upgrade', { installerSha256: hash('EchoFlow-AgentMates-0.8.1-win-x64.exe') }],
  ] as const) {
    const changed = structuredClone(report)
    Object.assign(changed.checks[check], change)
    writeFileSync(path, JSON.stringify(changed))
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('Windows installer report mismatch')
  }
})

test('requires ordinary-user and interruption recovery evidence for the repaired 0.8.0 to 0.8.1 upgrade', async () => {
  const config = fixture('unsigned', '0.8.0', false, '0.8.1')
  for (const target of ['windows-arm64', 'windows-x64']) {
    const result = join(evidence, target, 'result.json')
    const original = readFileSync(result, 'utf8')
    const report = JSON.parse(original.trim())
    report.checks['previous-version-upgrade'].standardUser = false
    writeFileSync(result, JSON.stringify(report))
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('standardUser')
    writeFileSync(result, original)
    const path = join(evidence, target, 'upgrade.json')
    const upgrade = JSON.parse(readFileSync(path, 'utf8'))
    for (const change of [{ releaseSha: 'b'.repeat(40) }, { interrupted: false }, { retryVersion: '0.8.0' }, { recovered: undefined },
      { recovered: { ...upgrade.before, subagents: hash('lost') } }]) {
      writeFileSync(path, JSON.stringify({ ...upgrade, ...change }))
      await expect(verifyDesktopUpgrade(config)).rejects.toThrow(target)
    }
    writeFileSync(path, JSON.stringify(upgrade))
    const inventoryPath = join(evidence, target, 'inventory.json')
    const proof = readFileSync(inventoryPath, 'utf8')
    writeFileSync(inventoryPath, JSON.stringify({ ...JSON.parse(proof), releaseSha: 'b'.repeat(40) }))
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('Windows inventory release mismatch for ' + target)
    writeFileSync(inventoryPath, proof)
  }
  await expect(verifyDesktopUpgrade(config)).resolves.toMatchObject({ previous: '0.8.0', version: '0.8.1', nativeRuns: 'reports-only' })
})

test.each(['0.7.7', '0.8.0'])('checks six real smoke reports from %s against both receipts without claiming full qualification', async previous => {
  const config = { ...fixture('signed', previous, false, '0.8.1'), phase: 'smoke' }
  for (const [target] of targets) {
    const dir = join(evidence, target)
    const { previousVersion, previousSha256, installerSha256, nativeArch } = JSON.parse(readFileSync(join(dir, 'upgrade.json'), 'utf8'))
    rmSync(dir, { recursive: true })
    writeFileSync(join(evidence, 'upgrade-' + target + '.json'), JSON.stringify({
      schemaVersion: 1, status: 'passed', target, nativeArch, releaseSha: sha, runId: 1, runAttempt: 2,
      previousVersion, previousSha256, installerSha256, upgradedVersion: config.version, relaunchVersion: config.version,
      ...(!target.startsWith('windows-') && { previousReportedVersion: previous === '0.7.7' ? '999.0.0-local' : previous }),
      sessionId: crypto.randomUUID(), messageId: crypto.randomUUID(), sessionReopened: true, contentVerified: true,
    }))
  }
  const verified = Bun.spawnSync([process.execPath, '--no-env-file', resolve('desktop/scripts/verify-desktop-upgrade.ts'),
    '--bundle', bundle, '--version', config.version, '--sha', sha, '--phase', 'smoke', '--previous', config.previous, '--macos', config.macos],
  { env: createSandboxedTestEnvironment(join(bundle, 'home')) })
  expect(verified.exitCode, verified.stderr.toString()).toBe(0)
  expect(JSON.parse(verified.stdout.toString())).toMatchObject({ phase: 'smoke', nativeRuns: 'reports-only',
    windowsMigrationQualification: 'blocked', officialFeeds: 'not-checked' })
  const windows = join(evidence, 'upgrade-windows-x64.json')
  const report = JSON.parse(readFileSync(windows, 'utf8'))
  const name = previous === '0.7.7' ? 'EchoFlow-Code-0.7.7-win-x64.exe' : 'EchoFlow-AgentMates-0.8.0-win-x64.exe'
  const source = { name, version: previous, sha256: report.previousSha256 }
  for (const change of [{ name: name.replace('x64', 'arm64') }, { version: '0.7.6' }, { sha256: hash('other') }]) {
    writeFileSync(windows, JSON.stringify({ ...report, source: { ...source, ...change } }))
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('windows-x64')
  }
  for (const change of [{ previousReportedVersion: previous === '0.7.7' ? '0.8.0' : '999.0.0-local' }, { releaseSha: null }]) {
    writeFileSync(windows, JSON.stringify({ ...report, source, ...change }))
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('windows-x64')
  }
  const previousReportedVersion = previous === '0.7.7' ? '999.0.0-local' : previous
  writeFileSync(windows, JSON.stringify({ ...report, source, previousReportedVersion }))
  await expect(verifyDesktopUpgrade(config)).resolves.toMatchObject({ previous, version: '0.8.1' })
  const file = join(evidence, 'upgrade-linux-x64.json')
  const valid = JSON.parse(readFileSync(file, 'utf8'))
  for (const change of [{ nativeArch: 'arm64' }, { target: 'macos-x64' }, { releaseSha: 'c'.repeat(40) },
    { previousVersion: previous === '0.7.7' ? '0.8.0' : '0.7.7' }, { previousSha256: hash('other') }, { installerSha256: hash('other') },
    { previousReportedVersion: previous === '0.7.7' ? '0.8.0' : '999.0.0-local' },
    { runId: 2 }, { runAttempt: 3 }, { relaunchVersion: '0.8.0' }, { sessionReopened: false }, { contentVerified: undefined }]) {
    writeFileSync(file, JSON.stringify({ ...valid, ...change }))
    await expect(verifyDesktopUpgrade(config)).rejects.toThrow('linux-x64')
  }
  rmSync(file)
  await expect(verifyDesktopUpgrade(config)).rejects.toThrow('upgrade-linux-x64.json')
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

test.each(['0.7.7', '0.8.0'])('accepts the original update request URLs only from the pinned legacy client (previous %s)', async previous => {
  const config = fixture('unsigned', previous, true, '0.8.1')
  const path = join(evidence, 'windows-x64', 'upgrade.json')
  const record = JSON.parse(readFileSync(path, 'utf8'))
  const originalRepo = PRODUCT_IDENTITY.legacyRepoUrls[0] + '/releases/latest/download/'
  const metadataUrl = PRODUCT_IDENTITY.legacyDocsUrls[0] + '/update/latest.yml'
  const downloadUrl = originalRepo + 'EchoFlow-AgentMates-0.8.1-win-x64.exe'
  const checkFeed = (change: Partial<Record<'metadataUrl' | 'downloadUrl' | 'downloadedSha256' | 'restartedVersion', string>>) => {
    writeFileSync(path, JSON.stringify({ ...record, feed: { ...record.feed, ...change } }))
    return verifyDesktopUpgrade(config)
  }
  for (const request of [
    { metadataUrl }, { downloadUrl },
    { metadataUrl: originalRepo + 'latest.yml', downloadUrl: 'https://gh-proxy.org/' + downloadUrl },
  ]) {
    if (previous === '0.7.7') await expect(checkFeed(request)).resolves.toMatchObject({ officialFeeds: 'reports-only' })
    else await expect(checkFeed(request)).rejects.toThrow('Official update evidence mismatch for windows-x64')
  }
  for (const request of [
    { metadataUrl: metadataUrl + '?other' }, { downloadUrl: downloadUrl.replace('win-x64', 'win-arm64') },
    { metadataUrl, downloadUrl, downloadedSha256: hash('wrong') }, { metadataUrl, downloadUrl, restartedVersion: previous },
  ]) {
    await expect(checkFeed(request)).rejects.toThrow('Official update evidence mismatch for windows-x64')
  }
})

test('limits old domain evidence to the correct AppImage channel and excludes signed macOS', async () => {
  const config = fixture('signed', '0.7.7', true, '0.8.1')
  const original = PRODUCT_IDENTITY.legacyDocsUrls[0] + '/update/'
  const checkChannel = (target: string, channel: string) => {
    const path = join(evidence, target, 'upgrade.json')
    const record = JSON.parse(readFileSync(path, 'utf8'))
    record.feed.metadataUrl = original + channel
    writeFileSync(path, JSON.stringify(record))
    return verifyDesktopUpgrade(config)
  }
  await expect(checkChannel('linux-arm64', 'latest-linux.yml')).rejects.toThrow('Official update evidence mismatch for linux-arm64')
  await expect(checkChannel('linux-arm64', 'latest-linux-arm64.yml')).resolves.toMatchObject({ officialFeeds: 'reports-only' })
  await expect(checkChannel('macos-arm64', 'latest-mac.yml')).rejects.toThrow('Official update evidence mismatch for macos-arm64')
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
