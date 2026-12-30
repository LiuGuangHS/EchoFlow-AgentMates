import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod/v4'
import {
  desktopReleaseReceipt, releaseIdentity as identity, validateDesktopReceipt, validateFrozenRelease,
  verifyDesktopReceiptEvidence,
} from '../desktop/scripts/verify-desktop-upgrade'
import { isAndroidUpdate } from '../mobile/src/core/androidUpdateManifest'
import { PRODUCT_IDENTITY } from '../src/utils/productIdentity.generated'
import { fingerprintInputs, parseDelivery, verifyPreviousRelease } from './mobile-release'
import { sha256File } from './quality-gate/package-smoke/upgrade'

const manifestName = 'mobile-release-android.json'
const mobileName = 'mobile-release-receipt.json'
const jointName = 'joint-release-receipt.json'
const desktopName = 'desktop-release-receipt.json'
const positive = z.number().int().positive()
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const version = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
const artifact = z.strictObject({ id: positive, attempt: positive, digest: z.string().regex(/^sha256:[a-f0-9]{64}$/) })
const legacyPrevious = z.strictObject({
  release_id: positive, tag: z.string().regex(/^v\d+\.\d+\.\d+$/), version,
  versionCode: positive, certificateSha256: sha256, sha256,
})
const pairedPrevious = legacyPrevious.extend({
  asset: z.string(), manifestSha256: sha256,
}).refine(previous => {
  const prefixes = [PRODUCT_IDENTITY.mobileArtifactPrefix, ...PRODUCT_IDENTITY.legacyMobileArtifactPrefixes]
  return prefixes.some(prefix => {
    const start = prefix + '-' + previous.version + '-'
    return previous.asset.startsWith(start) &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.apk$/.test(previous.asset.slice(start.length))
  })
}, 'Invalid previous paired APK name')
const buildEvidence = identity.extend({
  version, fingerprint: sha256, previous: z.union([pairedPrevious, legacyPrevious]),
}).strict()
const mobileReceipt = identity.extend({
  android_artifact: artifact, build: buildEvidence, assets: desktopReleaseReceipt.shape.assets.length(2),
}).strict()
const context = identity.extend({
  artifact, version, fingerprint: sha256, repoUrl: z.string().min(1),
  previous: z.object({ id: positive, tag_name: z.string(), android_manifest_sha256: sha256 }),
})
type Asset = z.infer<typeof desktopReleaseReceipt>['assets'][number]

function sorted(assets: Asset[]) {
  return [...assets].sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
}

function readJson(file: string) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function verifyManifest(manifest: Buffer, build: z.infer<typeof buildEvidence>, repoUrl: string) {
  const delivery = parseDelivery(JSON.parse(manifest.toString('utf8')), repoUrl)
  assert.ok(isAndroidUpdate(delivery, repoUrl), 'Expected a complete Android release manifest')
  assert.equal(delivery.tag, build.tag)
  assert.equal(delivery.commit, build.release_sha)
  assert.equal(delivery.version, build.version)
  assert.equal(delivery.fingerprint, build.fingerprint)
  assert.equal(delivery.asset, PRODUCT_IDENTITY.mobileArtifactPrefix + '-' + build.version + '-' + delivery.buildId + '.apk')
  assert.equal(delivery.certificateSha256, build.previous.certificateSha256)
  assert.ok(Bun.semver.order(delivery.version, build.previous.version) > 0, 'Mobile version must increase')
  assert.ok(delivery.versionCode > build.previous.versionCode, 'APK versionCode must increase')
  assert.notEqual(delivery.sha256, build.previous.sha256)
  const assets = sorted([
    { name: delivery.asset, state: 'uploaded', digest: 'sha256:' + delivery.sha256 },
    { name: manifestName, state: 'uploaded', digest: 'sha256:' + createHash('sha256').update(manifest).digest('hex') },
  ])
  return { delivery, assets }
}

export async function buildMobileReceipt(directory: string, input: z.input<typeof context>) {
  const expected = context.parse(input)
  assert.ok(lstatSync(directory).isDirectory())
  const files = readdirSync(directory)
  for (const name of files) {
    const stat = lstatSync(join(directory, name))
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size > 0, 'Expected one regular file per entry')
  }
  const build = buildEvidence.parse(readJson(join(directory, 'android-build.json')))
  // Historical receipts can be reconciled, but staging requires the original pair.
  const previous = pairedPrevious.parse(build.previous)
  assert.equal(previous.manifestSha256, expected.previous.android_manifest_sha256)
  const binding = identity.parse(expected)
  assert.equal(binding.release_sha, binding.workflow_sha)
  assert.ok(expected.artifact.attempt <= binding.run_attempt)
  assert.deepEqual(identity.parse(build), { ...binding, run_attempt: expected.artifact.attempt })
  assert.equal(build.version, expected.version)
  assert.equal(build.fingerprint, expected.fingerprint)
  assert.equal(build.previous.release_id, expected.previous.id)
  assert.equal(build.previous.tag, expected.previous.tag_name)
  const manifest = readFileSync(join(directory, manifestName))
  const { delivery, assets } = verifyManifest(manifest, build, expected.repoUrl)
  assert.deepEqual(files.sort(), [manifestName, 'android-build.json', delivery.asset].sort())
  const apk = join(directory, delivery.asset)
  assert.equal(lstatSync(apk).size, delivery.size)
  assert.equal(await sha256File(apk), delivery.sha256)
  return mobileReceipt.parse({ ...binding, android_artifact: expected.artifact, build, assets })
}

export function jointReceipt(desktop: unknown, mobile: unknown) {
  const release = validateDesktopReceipt(desktop)
  const android = mobileReceipt.parse(mobile)
  assert.deepEqual(identity.parse(release), identity.parse(android))
  assert.equal(release.workflow_sha, release.release_sha)
  assert.ok(android.android_artifact.attempt <= release.run_attempt)
  assert.deepEqual(identity.parse(android.build), {
    ...identity.parse(release), run_attempt: android.android_artifact.attempt,
  })
  const assets = sorted([...release.assets, ...android.assets])
  assert.equal(new Set(assets.map(file => file.name)).size, assets.length)
  return { ...release, android_artifact: android.android_artifact, android_build: android.build, assets }
}

export function verifyJointReceipt(desktop: unknown, mobile: unknown, joint: unknown, manifest: Buffer,
  repoUrl: string = PRODUCT_IDENTITY.repoUrl) {
  const android = mobileReceipt.parse(mobile)
  const { assets } = verifyManifest(manifest, android.build, repoUrl)
  assert.deepEqual(assets, android.assets)
  const expected = jointReceipt(desktop, android)
  assert.deepEqual(joint, expected)
  return expected.assets
}

// A repair can replace public assets without changing the release ID or tag.
function previousAssets(frozen: ReturnType<typeof validateFrozenRelease>, release: unknown) {
  const { assets } = z.object({
    id: z.literal(frozen.id), tag_name: z.literal(frozen.tag_name), draft: z.literal(false), prerelease: z.literal(false),
    assets: z.array(z.object({ name: z.string(), state: z.string(), digest: z.string().nullish() })),
  }).parse(release)
  return assets
}

function verifyPreviousPair(directory: string, latest: unknown) {
  const mobile = mobileReceipt.parse(readJson(join(directory, mobileName)))
  const frozen = validateFrozenRelease(readJson(join(directory, 'evidence/previous.json')),
    mobile.tag.slice(1), mobile.release_sha, mobile.run_id)
  const previous = mobile.build.previous
  assert.equal(previous.release_id, frozen.id)
  assert.equal(previous.tag, frozen.tag_name)
  const assets = previousAssets(frozen, latest)
  if ('manifestSha256' in previous) {
    assert.equal(previous.manifestSha256, frozen.android_manifest_sha256)
    return verifyPreviousRelease(frozen, assets, [
      { name: manifestName, state: 'uploaded', digest: 'sha256:' + previous.manifestSha256 },
      { name: previous.asset, state: 'uploaded', digest: 'sha256:' + previous.sha256 },
    ])
  }
  // Earlier receipts identified the previous APK by version and digest.
  assert.equal(frozen.android_manifest_sha256, undefined)
  const prefixes = [PRODUCT_IDENTITY.mobileArtifactPrefix, ...PRODUCT_IDENTITY.legacyMobileArtifactPrefixes]
  const apks = assets.filter(file => file.state === 'uploaded' && file.digest === 'sha256:' + previous.sha256
    && file.name.endsWith('.apk') && prefixes.some(prefix => file.name.startsWith(prefix + '-' + previous.version + '-')))
  assert.equal(apks.length, 1, 'Previous paired APK changed')
  return verifyPreviousRelease(frozen, assets)
}

function verifyArchive(directory: string, repoUrl: string, joint: unknown) {
  const evidence = join(directory, 'evidence')
  const desktop = readJson(join(directory, desktopName))
  const mobile = mobileReceipt.parse(readJson(join(directory, mobileName)))
  verifyJointReceipt(desktop, mobile, joint, readFileSync(join(evidence, manifestName)), repoUrl)
  const manifestSha256 = 'manifestSha256' in mobile.build.previous ? mobile.build.previous.manifestSha256 : undefined
  const previous = verifyDesktopReceiptEvidence(evidence, desktop, manifestSha256)
  assert.equal(previous.id, mobile.build.previous.release_id)
  assert.equal(previous.tag_name, mobile.build.previous.tag)
  return previous
}

async function main() {
  const [mode, directory, stagingRunId] = process.argv.slice(2)
  const env = process.env
  assert.ok(directory && env.GITHUB_REPOSITORY)
  const repoUrl = 'https://github.com/' + env.GITHUB_REPOSITORY
  if (mode === '--previous') return verifyPreviousPair(directory, await Bun.stdin.json())
  if (mode === '--previous-desktop') {
    assert.ok(env.RELEASE_TAG && env.RELEASE_SHA)
    const frozen = validateFrozenRelease(readJson(join(directory, 'evidence/previous.json')),
      env.RELEASE_TAG.slice(1), env.RELEASE_SHA, Number(stagingRunId))
    assert.equal(frozen.android_manifest_sha256, undefined)
    return verifyPreviousRelease(frozen, previousAssets(frozen, await Bun.stdin.json()))
  }
  const jointPath = join(directory, jointName)
  if (mode === '--verify') {
    const joint = readJson(jointPath)
    verifyArchive(directory, repoUrl, joint)
    console.log(JSON.stringify(joint))
    return
  }
  assert.ok(mode === '--stage' || mode === '--check' || mode === '--seal')
  assert.ok(env.EXPO_PROJECT_ID && env.EXPO_OWNER && env.RELEASE_SHA && env.PREVIOUS_RELEASE)
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), env.RELEASE_SHA)
  const tree = execFileSync('git', ['ls-tree', '-r', '-z', 'HEAD'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const fingerprint = fingerprintInputs(tree, {
    platform: 'android', projectId: env.EXPO_PROJECT_ID, owner: env.EXPO_OWNER,
    packageManager: readJson('package.json').packageManager,
  }, path => readFileSync(path, 'utf8'))
  const mobileVersion = readJson('mobile/app.json').expo.version
  assert.equal(mobileVersion, readJson('mobile/package.json').version)
  const mobile = await buildMobileReceipt(join(directory, 'android'), {
    tag: env.RELEASE_TAG!, release_sha: env.RELEASE_SHA, workflow_sha: env.GITHUB_SHA!,
    run_id: Number(env.GITHUB_RUN_ID), run_attempt: Number(env.GITHUB_RUN_ATTEMPT),
    release_id: Number(env.RELEASE_ID), version: mobileVersion, fingerprint, repoUrl,
    previous: JSON.parse(env.PREVIOUS_RELEASE),
    artifact: {
      id: Number(env.ANDROID_ARTIFACT_ID), attempt: Number(env.ANDROID_ATTEMPT),
      digest: 'sha256:' + (env.ANDROID_DIGEST ?? '').replace(/^sha256:/, ''),
    },
  })
  const receiptFile = join(directory, mobileName)
  const copy = join(directory, 'evidence', manifestName)
  const manifest = readFileSync(join(directory, 'android', manifestName))
  if (mode === '--stage') {
    writeFileSync(receiptFile, JSON.stringify(mobile) + '\n', { flag: 'wx' })
    writeFileSync(copy, manifest, { flag: 'wx' })
  } else {
    assert.deepEqual(mobile, readJson(receiptFile))
    assert.deepEqual(manifest, readFileSync(copy))
    if (mode === '--seal') {
      const joint = jointReceipt(readJson(join(directory, desktopName)), mobile)
      assert.equal(joint.schema_version, 1, 'Expected a versioned desktop receipt for new staging')
      assert.deepEqual(verifyArchive(directory, repoUrl, joint), JSON.parse(env.PREVIOUS_RELEASE))
      writeFileSync(jointPath, JSON.stringify(joint) + '\n', { flag: 'wx' })
      assert.deepEqual(readJson(jointPath), joint)
    }
  }
  console.log(JSON.stringify(mobile.assets))
}

if (import.meta.main) await main()
