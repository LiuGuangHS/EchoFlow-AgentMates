import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PRODUCT_IDENTITY } from '../../../src/utils/productIdentity.generated'
import { sha256File } from './upgrade'

export { sha256File }

// Pin the original public binaries used for the 0.7.7 → 0.8.0 upgrade.
const digests = new Map([
  ['linux-arm64.AppImage', 'a0110ee586f56b3fcfb24cce7d3a840626d02c91ab772e1d5de2daee5b3a4b51'],
  ['linux-x86_64.AppImage', '75539cbc147e70b72bcfe79f192f1cde746d9813afcd9b64111f98959d848a1b'],
  ['mac-arm64.dmg', '9963f83554f53fa0f7e0122cd01823233156e7629730c35ef9f7bcfacc0a37b1'],
  ['mac-x64.dmg', '6d63c8965982e618ca402e8dad995e16c44330a8f5f308ac8302b7a8aa1bbb0b'],
  ['win-arm64.exe', 'b9d89a225371849651f012df86ce4288f7b66030110c26a103a90bd8e799c485'],
  ['win-x64.exe', '554731ec32a94ebb6220176b328135d15f4b089f70c73336e3e4dab262753634'],
])

export function upgradePackages(platform: string, arch: string) {
  assert.ok(arch === 'x64' || arch === 'arm64', 'Invalid upgrade architecture')
  const suffix = {
    linux: `linux-${arch === 'x64' ? 'x86_64' : arch}.AppImage`,
    darwin: `mac-${arch}.dmg`,
    win32: `win-${arch}.exe`,
  }[platform]
  assert.ok(suffix, 'Unsupported upgrade platform')
  const sha256 = digests.get(suffix)
  assert.ok(sha256, 'Missing original installer digest')
  return {
    previous: `${PRODUCT_IDENTITY.storageName.replaceAll(' ', '-')}-0.7.7-${suffix}`,
    candidate: `${PRODUCT_IDENTITY.name.replaceAll(' ', '-')}-0.8.0-${suffix}`,
    sha256,
  }
}

function installerDigest(file: string) {
  const stat = lstatSync(file)
  assert(stat.isFile() && stat.size > 0, `Invalid installer: ${file}`)
  return sha256File(file)
}

function verifyLinuxPackages(args: string[]) {
  const [arch, version, deb, rpm] = args
  assert(arch === 'x64' || arch === 'arm64', 'Unsupported Linux architecture')
  assert(args.length === 4 && deb.endsWith('.deb') && rpm.endsWith('.rpm'), 'Expected one DEB and one RPM')
  const debField = (field: string) => execFileSync('dpkg-deb', ['-f', deb, field], { encoding: 'utf8' }).trim()
  const rpmField = (field: string) => execFileSync('rpm', ['-qp', '--qf', `%{${field}}`, rpm], { encoding: 'utf8' }).trim()
  assert.equal(debField('Package'), PRODUCT_IDENTITY.configDir, 'Unexpected DEB package')
  assert.equal(rpmField('NAME'), PRODUCT_IDENTITY.configDir, 'Unexpected RPM package')
  assert.equal(debField('Architecture'), arch === 'x64' ? 'amd64' : 'arm64', 'Unexpected DEB architecture')
  assert.equal(rpmField('ARCH'), arch === 'x64' ? 'x86_64' : 'aarch64', 'Unexpected RPM architecture')
  // FPM can append a numeric Debian revision to the application version.
  assert.equal(debField('Version').replace(/-\d+$/, ''), version, 'Unexpected DEB version')
  assert.equal(rpmField('VERSION'), version, 'Unexpected RPM version')
  console.log(`[upgrade] Verified Linux ${arch} v${version} ${PRODUCT_IDENTITY.configDir} DEB and RPM`)
}

async function main() {
  if (process.argv[2] === '--linux-packages') return verifyLinuxPackages(process.argv.slice(3))
  const { RUNNER_TEMP, GITHUB_OUTPUT, RELEASE_SHA, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, PREVIOUS_RELEASE } = process.env
  assert.ok(RUNNER_TEMP && GITHUB_OUTPUT && process.env.GITHUB_ACTIONS === 'true')
  const [arch, version, platform] = process.argv.slice(2)
  assert.ok(RELEASE_SHA && GITHUB_RUN_ID && GITHUB_RUN_ATTEMPT)
  const runId = Number(GITHUB_RUN_ID)
  const { freezeUpgradeRelease, validateFrozenRelease, selectUpgradePackages } = await import('../../../desktop/scripts/verify-desktop-upgrade')
  if (arch === '--freeze') {
    const path = join(RUNNER_TEMP, 'previous.json')
    const draftId = process.env.OFFICIAL_RELEASE === 'true' ? Number(process.env.CANDIDATE_DRAFT_ID) : undefined
    const jointAndroid = process.env.JOINT_ANDROID === 'true'
    if (draftId !== undefined) assert(Number.isSafeInteger(draftId) && draftId > 0, 'Missing official candidate draft ID')
    const peel = (tag: string) => execFileSync('git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], { encoding: 'utf8' }).trim()
    if (GITHUB_RUN_ATTEMPT === '1') {
      const pages = execFileSync('gh', [
        'api', '--paginate', '--slurp', `repos/${PRODUCT_IDENTITY.repoSlug}/releases?per_page=100`,
      ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      const selected = freezeUpgradeRelease(JSON.parse(pages).flat(), version, RELEASE_SHA, runId, peel, draftId, jointAndroid)
      writeFileSync(path, JSON.stringify(selected), { flag: 'wx' })
    }
    const frozen = validateFrozenRelease(JSON.parse(readFileSync(path, 'utf8')), version, RELEASE_SHA, runId)
    assert.equal(frozen.candidate_draft_id, draftId, 'Frozen candidate draft ID changed')
    assert.equal(frozen.android_manifest_sha256 !== undefined, jointAndroid, 'Frozen Android pairing changed')
    assert.equal(peel(frozen.tag_name), frozen.previous_release_sha, 'Previous release tag moved')
    appendFileSync(GITHUB_OUTPUT, `previous=${JSON.stringify(frozen)}\nprevious_release_sha=${frozen.previous_release_sha}\n`)
    return
  }
  assert.equal(process.arch, arch, 'Upgrade verification requires a native runner')
  const nativePlatform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform
  assert.equal(nativePlatform, platform, 'Upgrade platform mismatch')
  assert.ok(PREVIOUS_RELEASE, 'Missing frozen previous release')
  const frozen = validateFrozenRelease(JSON.parse(PREVIOUS_RELEASE), version, RELEASE_SHA, runId)
  const pkg = selectUpgradePackages([frozen], version, platform, arch)
  const candidate = resolve('desktop/build-artifacts/electron', pkg.candidate)
  const candidateHash = await installerDigest(candidate)
  assert.notEqual(candidateHash, pkg.sha256, 'Expected distinct installer digests')
  const directory = mkdtempSync(join(RUNNER_TEMP, 'upgrade-'))
  const previous = join(directory, pkg.previous)
  try {
    execFileSync('curl', [
      '--fail', '--location', '--proto', '=https', '--retry', '3', '--max-time', '300',
      '--silent', '--show-error', '--output', previous,
      `${PRODUCT_IDENTITY.repoUrl}/releases/download/v${pkg.previousVersion}/${pkg.previous}`,
    ], { stdio: 'inherit' })
    assert.equal(await installerDigest(previous), pkg.sha256, 'Previous installer SHA-256 mismatch')
    console.log(pkg.previous, pkg.sha256, pkg.candidate, candidateHash)
    appendFileSync(GITHUB_OUTPUT, [
      `previous=${previous}`, `previous_version=${pkg.previousVersion}`, `previous_sha256=${pkg.sha256}`,
      `candidate=${candidate}`, `candidate_sha256=${candidateHash}`, '',
    ].join('\n'))
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

if (import.meta.main) main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
