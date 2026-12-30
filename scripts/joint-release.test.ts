import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { parse } from 'yaml'
import { PRODUCT_IDENTITY } from '../src/utils/productIdentity.generated'
import { buildMobileReceipt, jointReceipt, verifyJointReceipt } from './joint-release'

const roots: string[] = []
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const sha = '1'.repeat(40)
const version = '0.1.8'
const tag = 'v0.8.1'
const fingerprint = digest('mobile tree')
const buildId = '12345678-1234-1234-1234-123456789abc'
const asset = `${PRODUCT_IDENTITY.mobileArtifactPrefix}-${version}-${buildId}.apk`
const identity = { tag, release_sha: sha, workflow_sha: sha, release_id: 42, run_id: 123, run_attempt: 2 }
const legacyPrevious = {
  release_id: 41, tag: 'v0.8.0', version: '0.1.7', versionCode: 3,
  certificateSha256: digest('production'), sha256: digest('old'),
}
const previous = {
  ...legacyPrevious,
  asset: PRODUCT_IDENTITY.legacyMobileArtifactPrefixes[0] + '-0.1.7-' + buildId + '.apk',
  manifestSha256: digest('old manifest'),
}
const context = {
  ...identity, version, fingerprint, repoUrl: PRODUCT_IDENTITY.repoUrl,
  artifact: { id: 567, digest: 'sha256:' + digest('archive'), attempt: 1 },
  previous: { id: previous.release_id, tag_name: previous.tag, android_manifest_sha256: previous.manifestSha256 },
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'stage-android-'))
  roots.push(directory)
  const content = 'PK testing'
  const delivery = {
    schemaVersion: 1, platform: 'android', tag, commit: sha, fingerprint, version, buildId,
    deliveredAt: '2026-12-29T12:00:00Z', destination: 'github-release', asset,
    size: Buffer.byteLength(content), sha256: digest(content), packageName: PRODUCT_IDENTITY.mobilePackage,
    certificateSha256: previous.certificateSha256, versionCode: 4,
    downloadUrl: `${PRODUCT_IDENTITY.repoUrl}/releases/download/${tag}/${asset}`,
  }
  const build = { ...identity, run_attempt: 1, version, fingerprint, previous }
  writeFileSync(join(directory, asset), content)
  writeFileSync(join(directory, 'android-build.json'), JSON.stringify(build))
  writeFileSync(join(directory, 'mobile-release-android.json'), JSON.stringify(delivery) + '\n')
  return { directory, delivery, build }
}

function desktop(signed: boolean) {
  const prefix = 'EchoFlow-AgentMates-0.8.1-'
  const names = ['latest.yml', 'latest-linux.yml', 'latest-linux-arm64.yml']
  if (signed) names.push('latest-mac.yml')
  for (const arch of ['x64', 'arm64']) {
    const machine = arch === 'x64' ? 'x86_64' : 'arm64'
    for (const base of [`win-${arch}.exe`, `mac-${arch}.dmg`, `mac-${arch}.zip`]) {
      names.push(prefix + base, prefix + base + '.blockmap')
    }
    names.push(prefix + 'linux-' + machine + '.AppImage',
      prefix + 'linux-' + (arch === 'x64' ? 'amd64' : 'arm64') + '.deb',
      prefix + 'linux-' + (arch === 'x64' ? 'x86_64' : 'aarch64') + '.rpm')
  }
  return {
    ...identity, metadata: { name: PRODUCT_IDENTITY.name + ' ' + tag, body: 'release notes', prerelease: false },
    assets: names.sort().map(name => ({ name, state: 'uploaded', digest: 'sha256:' + digest(name) })),
  }
}

test.each([false, true])('joint receipt retains a strict desktop child and binds the APK pair (signed: %s)', async signed => {
  const { directory } = fixture()
  const mobile = await buildMobileReceipt(directory, context)
  const original = desktop(signed)
  const combined = jointReceipt(original, mobile)
  const manifest = readFileSync(join(directory, 'mobile-release-android.json'))
  expect(verifyJointReceipt(original, mobile, combined, manifest)).toEqual(combined.assets)
  expect(original.assets).toHaveLength(signed ? 22 : 21)
  expect(combined.assets).toHaveLength(signed ? 24 : 23)
  expect(combined.assets.map(item => item.name)).toEqual(
    [...original.assets.map(item => item.name), 'mobile-release-android.json', asset].sort(),
  )
  expect(combined.android_artifact).toEqual(context.artifact)
  expect(combined.android_build).toEqual(mobile.build)
  const edited = { ...mobile, build: { ...mobile.build, previous: { ...mobile.build.previous, versionCode: 2 } } }
  expect(() => verifyJointReceipt(original, edited, combined, manifest)).toThrow()
  expect(() => verifyJointReceipt(original, mobile, combined, Buffer.concat([manifest, Buffer.from(' ')]))).toThrow()
  for (const changed of [
    { ...original, metadata: { ...original.metadata, body: 'edited' } },
    { ...original, assets: original.assets.slice(1) },
    { ...original, assets: [...original.assets, mobile.assets[0]!] },
    { ...original, assets: original.assets.map((item, index) => index ? item : { ...item, name: 'other.exe' }) },
    { ...original, release_id: 43 }, { ...original, workflow_sha: 'b'.repeat(40) },
    { ...original, run_id: 124 }, { ...original, run_attempt: 3 },
  ]) expect(() => verifyJointReceipt(changed, mobile, combined, manifest)).toThrow()
  for (const changed of [
    { ...combined, assets: combined.assets.slice(0, -1) },
    { ...combined, assets: [...combined.assets, original.assets[0]!] },
    { ...combined, android_artifact: { ...context.artifact, id: 568 } },
  ]) expect(() => verifyJointReceipt(original, mobile, changed, manifest)).toThrow()
})

test('joint receipts preserve desktop comparison evidence without adding it to Android identity', async () => {
  const { directory } = fixture()
  const mobile = await buildMobileReceipt(directory, context)
  const original = desktop(false)
  const comparison = { coverage_base_sha: '2'.repeat(40), previous_release_sha: '3'.repeat(40), candidate_sha: sha }
  const bound = { ...original, schema_version: 1, comparison }
  const combined = jointReceipt(bound, mobile)
  const manifest = readFileSync(join(directory, 'mobile-release-android.json'))
  expect(combined).toMatchObject({ schema_version: 1, comparison })
  expect(mobile).not.toHaveProperty('comparison')
  expect(combined.assets).toHaveLength(23)
  expect(() => jointReceipt({ ...bound, schema_version: 2 }, mobile)).toThrow()
  expect(verifyJointReceipt(bound, mobile, combined, manifest)).toEqual(combined.assets)
  expect(() => jointReceipt({ ...original, comparison }, mobile)).toThrow()
  expect(() => jointReceipt({ ...original, schema_version: 1 }, mobile)).toThrow()
  expect(() => jointReceipt({ ...bound, comparison: { ...comparison, candidate_sha: '4'.repeat(40) } }, mobile)).toThrow()
  expect(() => verifyJointReceipt(bound, mobile, { ...combined, comparison: undefined }, manifest)).toThrow()
})

test('new staging cannot mint a receipt from a legacy or partially bound Android build', async () => {
  const { directory, build } = fixture()
  for (const source of [legacyPrevious, { ...legacyPrevious, asset: previous.asset },
    { ...legacyPrevious, manifestSha256: previous.manifestSha256 }, { ...previous, asset },
    { ...previous, manifestSha256: digest('replaced manifest') }]) {
    writeFileSync(join(directory, 'android-build.json'), JSON.stringify({ ...build, previous: source }))
    await expect(buildMobileReceipt(directory, context)).rejects.toThrow()
  }
})

test('mobile input must be a complete, same-run, same-certificate version increment', async () => {
  const { directory, delivery, build } = fixture()
  for (const change of [
    { versionCode: 3 }, { sha256: digest('other') }, { size: 12 }, { tag: 'v0.8.0' },
    { certificateSha256: digest('new') }, { commit: 'a'.repeat(40) }, { fingerprint: digest('wrong') },
    { packageName: PRODUCT_IDENTITY.mobilePackage + '.standalone' }, { version: '0.1.7' },
  ]) {
    writeFileSync(join(directory, 'mobile-release-android.json'), JSON.stringify({ ...delivery, ...change }))
    await expect(buildMobileReceipt(directory, context)).rejects.toThrow()
  }
  writeFileSync(join(directory, 'mobile-release-android.json'), JSON.stringify(delivery))
  for (const change of [
    { release_id: 43 }, { run_id: 124 }, { run_attempt: 3 }, { workflow_sha: '2'.repeat(40) },
    { previous: { ...previous, release_id: 22 } }, { previous: { ...previous, tag: 'v0.7.9' } },
    { previous: { ...previous, version: '0.1.8' } },
  ]) {
    writeFileSync(join(directory, 'android-build.json'), JSON.stringify({ ...build, ...change }))
    await expect(buildMobileReceipt(directory, context)).rejects.toThrow()
  }
  writeFileSync(join(directory, 'android-build.json'), JSON.stringify(build))
  writeFileSync(join(directory, asset), 'PK changed')
  await expect(buildMobileReceipt(directory, context)).rejects.toThrow()
  writeFileSync(join(directory, asset), 'PK testing')
  mkdirSync(join(directory, 'extra'))
  await expect(buildMobileReceipt(directory, context)).rejects.toThrow()
  rmSync(join(directory, 'extra'), { recursive: true })
  rmSync(join(directory, asset))
  await expect(buildMobileReceipt(directory, context)).rejects.toThrow()
  writeFileSync(join(directory, asset), 'PK testing')
  rmSync(join(directory, 'mobile-release-android.json'))
  await expect(buildMobileReceipt(directory, context)).rejects.toThrow()
})

test('joint input archives reject unexpected, duplicate or linked entries before extracting anything', () => {
  const root = mkdtempSync(join(tmpdir(), 'joint-archive-'))
  roots.push(root)
  const archive = join(root, 'input.zip')
  const output = join(root, 'output')
  const manifest = 'mobile-release-android.json'
  const data = Buffer.from('{}')
  const files = { 'android-build.json': data, [manifest]: data, [asset]: data }
  const duplicate = Buffer.from(zipSync({ ...files, 'android-build.aaaa': data }))
  const old = Buffer.from('android-build.aaaa')
  for (const offset of [duplicate.indexOf(old), duplicate.lastIndexOf(old)]) {
    expect(offset).toBeGreaterThanOrEqual(0)
    duplicate.set(Buffer.from('android-build.json'), offset)
  }
  for (const bytes of [
    zipSync({ ...files, 'extra.json': data }), zipSync({ ...files, [manifest]: new Uint8Array() }),
    zipSync({ ...files, [asset]: [data, { os: 3, attrs: 0o120777 << 16 }] }),
    zipSync({ ...files, ['nested/' + asset]: data }), duplicate,
  ]) {
    writeFileSync(archive, bytes)
    const child = Bun.spawnSync(['python3', '-I', 'scripts/joint-release-archive.py', 'android', archive, output])
    expect(child.exitCode).not.toBe(0)
    expect(child.stderr.toString()).toContain('ValueError')
    expect(() => mkdirSync(output)).not.toThrow()
    rmSync(output, { recursive: true })
  }
})

test('only trusted opt-in staging enables the read-only Android producer and the joint writer', () => {
  const workflow = (name: string) => parse(readFileSync('.github/workflows/' + name + '.yml', 'utf8'))
  const caller = workflow('release-please')
  const release = workflow('release-desktop')
  expect(caller.on.workflow_dispatch.inputs.joint_android).toMatchObject({ type: 'boolean', default: false })
  expect(release.on.workflow_dispatch.inputs.joint_android).toBeUndefined()
  expect(release.on.workflow_call.inputs.joint_android.default).toBe(false)
  expect(caller.jobs['publish-release'].with.joint_android).toBe('${{ inputs.joint_android }}')
  expect(caller.jobs['release-mobile'].if).toContain('!inputs.joint_android')
  const gate = release.jobs['release-verify-gate']
  expect(caller.jobs['publish-release'].permissions.contents).toBe('write')
  expect((gate.permissions ?? release.permissions).contents).toBe('write')
  expect(gate.steps[0].name).toBe('Require all verification to pass')
  expect(gate.steps[1]).toMatchObject({
    if: 'success() && inputs.joint_android == true',
    env: {
      GH_TOKEN: '${{ github.token }}', RELEASE_TAG: '${{ inputs.release_tag }}',
      CANDIDATE_DRAFT_ID: '${{ inputs.release_id }}',
    },
  })
  expect(gate.steps[1]['continue-on-error']).toBeUndefined()
  const producer = release.jobs['stage-android']
  expect(producer.if).toContain('inputs.official_release == true && inputs.joint_android == true')
  expect(producer.permissions).toEqual({ contents: 'read' })
  expect(producer.needs).toEqual(['signing-preflight', 'release-contract', 'release-verify-gate'])
  expect(producer.concurrency.group).toBe(workflow('release-mobile').concurrency.group)
  const commands = producer.steps.map((step: { run?: string }) => step.run ?? '').join('\n')
  expect(commands).not.toMatch(/gh release|--method (POST|PATCH)|uploads\.github/)
  expect(commands).toContain('scripts/mobile-release-free.mjs')
  expect(commands.indexOf('scripts/mobile-release-free.mjs')).toBeLessThan(commands.indexOf('--stage-android'))
  const writer = release.jobs['publish-release']
  expect(writer.needs).toContain('stage-android')
  for (const gate of ['build', 'release-verify-gate', 'signing-preflight', 'release-contract', 'stage-android']) {
    expect(writer.if).toContain(`needs.${gate}.result == 'success'`)
  }
  expect(writer.if).toContain("needs.stage-android.result == 'skipped'")
  expect(writer.concurrency).toEqual(caller.jobs['promote-release'].concurrency)
})
