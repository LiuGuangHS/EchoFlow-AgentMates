import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { PRODUCT_IDENTITY } from '../src/utils/productIdentity.generated'
import { buildMessage, carryForwardApk, deliverBuild, describeApk, EAS_CLI_VERSION, findReusableBuild, fingerprintInputs, isBuildInput, parseDelivery, planDelivery, selectReusableBuild, submissionAlreadyFinished, type Delivery } from './mobile-release'

const commit = 'a'.repeat(40)
const fingerprint = 'b'.repeat(64)
const buildId = '12345678-1234-1234-1234-123456789abc'
const otherBuildId = '11111111-1234-1234-1234-123456789abc'
const delivery: Delivery = { schemaVersion: 1, platform: 'ios', tag: 'v1.2.0', commit, fingerprint, version: '0.1.0', buildId, destination: 'app-store-connect', deliveredAt: '2026-10-25T12:00:00Z' }
const input = { platform: 'ios' as const, tag: 'v1.3.0', commit: 'c'.repeat(40), fingerprint, version: '0.1.0', deliveries: [delivery] }

describe('mobile release planning', () => {
  test('checks the exact tag identity before installing or delivering mobile inputs', () => {
    const workflow = parse(readFileSync('.github/workflows/release-mobile.yml', 'utf8'))
    const steps = workflow.jobs.deliver.steps
    const checkout = steps.findIndex((step: any) => step.uses === 'actions/checkout@v5')
    const bun = steps.findIndex((step: any) => step.uses === 'oven-sh/setup-bun@v2')
    const identity = steps.findIndex((step: any) => step.run === 'bun run check:product-identity')
    const install = steps.findIndex((step: any) => step.name === 'Install mobile dependencies')
    expect(steps[checkout].with.ref).toBe('refs/tags/${{ inputs.release_tag }}')
    expect(identity).toBeGreaterThan(bun)
    expect(identity).toBeLessThan(install)
    expect(steps[identity].if).toBeUndefined()
    expect(steps[identity]['continue-on-error']).toBeUndefined()
  })
  test('desktop-only shared changes skip mobile while transitive runtime dependencies require a release', () => {
    const sources: Record<string, string> = {
      'mobile/src/app/index.tsx': 'export { value } from "../../../src/shared/mobileEntry"',
      'mobile/src/app/index.test.ts': 'import "../../../src/shared/desktopOnly"',
      'src/shared/mobileEntry.ts': 'export { value } from "./nested/value.js"',
      'src/shared/nested/value.ts': 'export const value = 1',
      'src/shared/desktopOnly.ts': 'export const timeout = 5',
    }
    const tree = ['mobile/app.json', ...Object.keys(sources)].map(path => `100644 blob ${commit}\t${path}\0`).join('')
    const context = { platform: 'ios' as const, projectId: buildId, owner: 'test', packageManager: 'bun@1.4.3' }
    const readSource = (path: string) => sources[path]!
    const before = fingerprintInputs(tree, context, readSource)
    const changed = (path: string) => tree.replace(`${commit}\t${path}\0`, `${'d'.repeat(40)}\t${path}\0`)
    const desktopOnly = fingerprintInputs(changed('src/shared/desktopOnly.ts'), context, readSource)
    expect(desktopOnly).toBe(before)
    expect(planDelivery({ ...input, fingerprint: desktopOnly, deliveries: [{ ...delivery, fingerprint: before }] }).build).toBe(false)
    const mobile = fingerprintInputs(changed('src/shared/nested/value.ts'), context, readSource)
    expect(mobile).not.toBe(before)
    expect(() => planDelivery({ ...input, fingerprint: mobile, deliveries: [{ ...delivery, fingerprint: before }] })).toThrow('version bump')
    expect(planDelivery({ ...input, fingerprint: mobile, version: '0.1.1', deliveries: [{ ...delivery, fingerprint: before }] }).build).toBe(true)
  })
  test('shared dependencies include require, dynamic imports, native indexes and assets but ignore type-only imports', () => {
    const sources: Record<string, string> = {
      'mobile/src/entry.ts': 'import type { Settings } from "../../src/shared/types"; export const load = () => import("../../src/shared/feature")',
      'src/shared/feature/index.ts': 'export const value = require("../data.json")',
      'src/shared/feature/index.ios.ts': 'export const value = require("../ios-data.json")',
      'src/shared/feature/index.native.ts': 'export { load } from "../../../mobile/src/entry"',
      'src/shared/data.json': '{}',
      'src/shared/ios-data.json': '{}',
      'src/shared/types.ts': 'export type Settings = string',
    }
    const tree = ['mobile/app.json', ...Object.keys(sources)].map(path => `100644 blob ${commit}\t${path}\0`).join('')
    const context = { platform: 'ios' as const, projectId: buildId, owner: 'test', packageManager: 'bun@1.4.3' }
    const readSource = (path: string) => sources[path]!
    const before = fingerprintInputs(tree, context, readSource)
    for (const path of Object.keys(sources).filter(path => path !== 'src/shared/types.ts')) {
      const changed = tree.replace(`${commit}\t${path}\0`, `${'d'.repeat(40)}\t${path}\0`)
      expect(fingerprintInputs(changed, context, readSource)).not.toBe(before)
    }
    expect(fingerprintInputs(tree.replace(`${commit}\tsrc/shared/types.ts`, `${'d'.repeat(40)}\tsrc/shared/types.ts`), context, readSource)).toBe(before)
    expect(() => fingerprintInputs(tree, context, path => path === 'mobile/src/entry.ts' ? 'import "../../src/shared/missing"' : readSource(path))).toThrow('Cannot resolve mobile build dependency')
  })
  test('desktop-only release skips mobile, using last successful delivery rather than previous desktop tag', () => {
    expect(planDelivery(input)).toMatchObject({ build: false, carry: false, previous: delivery })
  })
  test('an unchanged Android APK is carried to the new release, but never re-attached on a retry of the same tag', () => {
    const apk = { ...delivery, platform: 'android' as const, destination: 'github-release' as const, asset: 'echoflow-code-mobile-0.1.0-test.apk', sha256: fingerprint }
    expect(planDelivery({ ...input, platform: 'android', deliveries: [apk] })).toMatchObject({ build: false, carry: true, previous: apk })
    expect(planDelivery({ ...input, platform: 'android', tag: apk.tag, commit, deliveries: [apk] }).carry).toBeFalsy()
  })
  test('first platform delivery builds, including when the other platform already succeeded', () => {
    expect(planDelivery({ ...input, platform: 'android' })).toMatchObject({ build: true })
    expect(planDelivery({ ...input, deliveries: [] })).toMatchObject({ build: true })
  })
  test('failed release without success manifest does not advance baseline', () => {
    expect(planDelivery({ ...input, tag: 'v1.4.0', fingerprint: 'd'.repeat(64), version: '0.2.0' })).toMatchObject({ build: true, previous: delivery })
  })
  test('retry of successful platform is idempotent and changed delivered tags are rejected', () => {
    expect(planDelivery({ ...input, tag: delivery.tag, commit })).toMatchObject({ build: false })
    expect(() => planDelivery({ ...input, tag: delivery.tag })).toThrow('different mobile inputs')
  })
  test('unchanged marketing version with new inputs and rollback both fail before spending quota', () => {
    expect(() => planDelivery({ ...input, fingerprint: 'd'.repeat(64) })).toThrow('version bump')
    expect(() => planDelivery({ ...input, version: '0.0.9' })).toThrow('older mobile version')
  })
  test('manifest reader accepts current branding and preserves historical APK names without relaxing asset validation', () => {
    const android = { ...delivery, platform: 'android', destination: 'github-release', sha256: fingerprint }
    for (const asset of [`${PRODUCT_IDENTITY.slug}-mobile-0.1.0-test.apk`, 'echoflow-code-mobile-0.1.0-test.apk']) {
      expect(parseDelivery({ ...android, asset }).asset).toBe(asset)
    }
    for (const asset of ['other-mobile-test.apk', `${PRODUCT_IDENTITY.slug}-mobile-../test.apk`, `${PRODUCT_IDENTITY.slug}-mobile-test.aab`, `${PRODUCT_IDENTITY.slug}-mobile-.apk`]) {
      expect(() => parseDelivery({ ...android, asset })).toThrow('Invalid')
    }
  })
  test('new APK uploads use the central public artifact prefix', () => {
    expect(PRODUCT_IDENTITY.mobileArtifactPrefix).toBe(`${PRODUCT_IDENTITY.slug}-mobile`)
    expect(readFileSync('scripts/mobile-release.ts', 'utf8')).toContain('`${PRODUCT_IDENTITY.mobileArtifactPrefix}-${version}-${finished.id}.apk`')
  })
  test('manifest reader rejects unknown schema, malformed records and missing APK integrity metadata', () => {
    expect(parseDelivery(delivery)).toEqual(delivery)
    expect(() => parseDelivery({ ...delivery, schemaVersion: 2 })).toThrow('Unsupported')
    expect(() => parseDelivery({ ...delivery, commit: 'main' })).toThrow('Invalid')
    expect(() => parseDelivery({ ...delivery, platform: 'android', destination: 'github-release' })).toThrow('Invalid')
  })
  test('only complete APK metadata bound to this release can be offered for installation', () => {
    const asset = `${PRODUCT_IDENTITY.mobileArtifactPrefix}-0.1.0-${buildId}.apk`
    const android = {
      ...delivery, platform: 'android', destination: 'github-release', asset, sha256: fingerprint,
      packageName: PRODUCT_IDENTITY.mobilePackage, versionCode: 17, size: 4096,
      certificateSha256: 'c'.repeat(64),
      downloadUrl: `${PRODUCT_IDENTITY.repoUrl}/releases/download/${delivery.tag}/${asset}`,
    } satisfies Delivery
    expect(parseDelivery(android)).toEqual(android)
    for (const change of [
      { packageName: 'com.example.wrong-app' }, { versionCode: 0 }, { versionCode: 1.1 },
      { size: undefined }, { size: -1 }, { certificateSha256: 'unknown' },
      { downloadUrl: android.downloadUrl.replace(delivery.tag, 'v0.0.1') },
      { downloadUrl: android.downloadUrl.replace('github.com', 'other.example') },
      { downloadUrl: android.downloadUrl + '?other=1' },
    ]) expect(() => parseDelivery({ ...android, ...change })).toThrow('Invalid')
  })
  test('fingerprint includes mobile production inputs and build context, excludes desktop, tests and credentials', () => {
    const context = { platform: 'ios' as const, projectId: buildId, owner: 'test', packageManager: 'bun@1.4.3' }
    const base = `100644 blob ${commit}\tmobile/app.json\0`
    const hash = fingerprintInputs(base, context, () => '')
    for (const path of ['desktop/src/App.tsx', 'mobile/src/core/example.test.ts', 'mobile/README.md', 'mobile/scripts/fixture-server.ts', 'mobile/.env', 'mobile/credentials.json', 'mobile/android/build.gradle', 'mobile/ios/Podfile', 'mobile/modules/agentmates-duty/node_modules/x/index.js']) {
      expect(isBuildInput(path)).toBe(false)
      expect(fingerprintInputs(`${base}100644 blob ${commit}\t${path}\0`, context, () => '')).toBe(hash)
    }
    // A local Expo module's own native sources ship in the binary, unlike the generated projects.
    for (const path of ['mobile/src/app/index.tsx', 'mobile/plugins/withPinnedWebSockets.js', 'mobile/bun.lock', 'mobile/eas.json', 'mobile/modules/agentmates-duty/android/src/main/java/app/agentmates/duty/DutyService.kt', 'mobile/modules/agentmates-duty/android/src/main/AndroidManifest.xml']) {
      expect(isBuildInput(path)).toBe(true)
      expect(fingerprintInputs(`${base}100644 blob ${commit}\t${path}\0`, context, () => '')).not.toBe(hash)
    }
    expect(fingerprintInputs(base, { ...context, platform: 'android' }, () => '')).not.toBe(hash)
  })
})

describe('mobile delivery outcomes', () => {
  test('new builds advance the archive versionCode with the deployed signing identity, carry keeps it', () => {
    const certificateSha256 = 'd'.repeat(64)
    const previous: Delivery = { ...delivery, platform: 'android', versionCode: 16, certificateSha256, size: 4096 }
    const apk = {
      summary: `${PRODUCT_IDENTITY.mobilePackage} 17 0.1.1`,
      certificates: `Signer #1 certificate SHA-256 digest: ${certificateSha256.toUpperCase()}`,
      downloadUrl: 'https://github.com/fixture/repo/releases/download/v1.1.0/test.apk',
      size: 4096, version: '0.1.1', previous, carry: false,
    }
    expect(describeApk(apk)).toMatchObject({ certificateSha256, versionCode: 17 })
    for (const versionCode of [17, 18]) {
      expect(() => describeApk({ ...apk, previous: { ...previous, versionCode } })).toThrow('versionCode')
    }
    expect(() => describeApk({ ...apk, certificates: apk.certificates.replace('D'.repeat(64), fingerprint) })).toThrow('certificate changed')
    expect(() => describeApk({ ...apk, carry: true })).toThrow('versionCode')
    expect(() => describeApk({ ...apk, carry: true, previous: { ...previous, versionCode: 17, size: 4097 } })).toThrow('size')
  })
  const build = { id: buildId, status: 'FINISHED', platform: 'IOS', gitCommitHash: commit, appVersion: '0.1.0', message: buildMessage('ios', fingerprint), buildProfile: 'production', distribution: 'STORE' }
  test('reuses only exact successful build and refuses duplicates while still running', () => {
    const expected = { ...input, commit }
    expect(selectReusableBuild([build], expected)).toEqual(build)
    expect(selectReusableBuild([{ ...build, gitCommitHash: 'd'.repeat(40) }], expected)).toBeUndefined()
    expect(selectReusableBuild([{ ...build, message: 'manual production build' }], expected)).toBeUndefined()
    expect(selectReusableBuild([{ ...build, isForIosSimulator: true }], expected)).toBeUndefined()
    expect(() => selectReusableBuild([{ ...build, status: 'IN_PROGRESS' }], expected)).toThrow('still running')
    expect(selectReusableBuild([{ ...build, status: 'ERRORED' }], expected)).toBeUndefined()
  })
  test('retry recovers a completed submission only for the exact build and App Store app', () => {
    const uploaded = { status: 'FINISHED', submittedBuild: { id: buildId }, iosConfig: { ascAppIdentifier: '1234' } }
    expect(submissionAlreadyFinished([uploaded], buildId, '1234')).toBe(true)
    expect(submissionAlreadyFinished([uploaded], buildId, '5678')).toBe(false)
    expect(() => submissionAlreadyFinished([{ ...uploaded, status: 'IN_PROGRESS' }], buildId, '1234')).toThrow('active submission')
    expect(submissionAlreadyFinished([{ ...uploaded, status: 'ERRORED' }], buildId, '1234')).toBe(false)
  })
  test('retry reuses a matching finished build hidden by a full page of newer attempts', async () => {
    const pagesRead: number[] = []
    const newerBuilds = Array.from({ length: 50 }, () => ({ ...build, message: buildMessage('ios', 'e'.repeat(64)) }))
    const reusable = await findReusableBuild({ ...input, commit }, async (offset, limit) => {
      expect(limit).toBe(50)
      pagesRead.push(offset)
      return offset === 0 ? newerBuilds : [build]
    })
    expect(pagesRead).toEqual([0, 50])
    expect(reusable).toEqual(build)
  })
  test('a matching running build on a later page still prevents a duplicate build', async () => {
    const pagesRead: number[] = []
    const newerBuilds = Array.from({ length: 50 }, () => ({ ...build, message: 'another release fingerprint' }))
    await expect(findReusableBuild({ ...input, commit }, async offset => {
      pagesRead.push(offset)
      return offset === 0 ? newerBuilds : [{ ...build, status: 'IN_PROGRESS' }]
    })).rejects.toThrow('still running')
    expect(pagesRead).toEqual([0, 50])
  })
  test('successful upload records exact iOS build only after submission finishes', async () => {
    const calls: string[] = []
    await deliverBuild('ios', build, { submit: async id => { calls.push(`submit:${id}`) }, uploadApk: async () => { throw new Error('wrong platform') }, record: async details => { calls.push(`record:${details.buildId}`) } })
    expect(calls).toEqual([`submit:${buildId}`, `record:${buildId}`])
  })
  test('failed submission or APK upload never records success', async () => {
    for (const platform of ['ios', 'android'] as const) {
      let recorded = false
      await expect(deliverBuild(platform, { ...build, platform: platform.toUpperCase() }, {
        submit: async () => { throw new Error('upload failed') },
        uploadApk: async () => { throw new Error('upload failed') },
        record: async () => { recorded = true },
      })).rejects.toThrow('upload failed')
      expect(recorded).toBe(false)
    }
  })
  test('Android attaches APK and checksum without submitting to a store', async () => {
    const calls: string[] = []
    await deliverBuild('android', { ...build, platform: 'ANDROID' }, {
      submit: async () => { throw new Error('must not submit Android') },
      uploadApk: async () => { calls.push('apk'); return { asset: 'echoflow-code-mobile-test.apk', sha256: fingerprint } },
      record: async item => { expect(item.sha256).toBe(fingerprint); calls.push('record') },
    })
    expect(calls).toEqual(['apk', 'record'])
  })
  test('carrying an APK forward re-uses the recorded build and refuses a file that no longer matches its checksum', async () => {
    const apk: Delivery = { ...delivery, platform: 'android', destination: 'github-release', asset: 'echoflow-code-mobile-0.1.0-test.apk', sha256: fingerprint }
    const calls: string[] = []
    const effects = (sha256: string) => ({
      download: async (previous: Delivery) => { calls.push(`download:${previous.tag}`); return { path: '/tmp/apk', sha256 } },
      upload: async (path: string) => { calls.push(`upload:${path}`) },
      record: async (details: { buildId: string, asset: string, sha256: string }) => { calls.push(`record:${details.buildId}:${details.asset}:${details.sha256 === fingerprint}`) },
    })
    await carryForwardApk(apk, effects(fingerprint))
    expect(calls).toEqual(['download:v1.2.0', 'upload:/tmp/apk', `record:${buildId}:${apk.asset}:true`])
    calls.length = 0
    await expect(carryForwardApk(apk, effects('e'.repeat(64)))).rejects.toThrow('checksum')
    expect(calls).toEqual(['download:v1.2.0'])
    await expect(carryForwardApk(delivery, effects(fingerprint))).rejects.toThrow('Android APK')
  })
})

describe('release workflow wiring', () => {
  test('Release Please calls mobile only after promotion, gated by onboarding readiness', () => {
    const workflow = parse(readFileSync('.github/workflows/release-please.yml', 'utf8'))
    expect(workflow.jobs['release-mobile'].needs).toBe('promote-release')
    expect(workflow.jobs['release-mobile'].uses).toBe('./.github/workflows/release-mobile.yml')
    expect(workflow.jobs['release-mobile'].if).toContain("needs.promote-release.result == 'success'")
    expect(workflow.jobs['release-mobile'].if).toContain("vars.MOBILE_RELEASE_ENABLED == 'true'")
    expect(workflow.jobs['publish-release'].with).toMatchObject({ official_release: true, draft: false })
    const desktop = parse(readFileSync('.github/workflows/release-desktop.yml', 'utf8'))
    expect(desktop.on.workflow_call.inputs.official_release.default).toBe(false)
    expect(desktop.on.workflow_dispatch.inputs.official_release).toBeUndefined()
  })
  test('a free-only delivery rejects unverified projects, API errors and billable accounts privately', () => {
    const workflow = parse(readFileSync('.github/workflows/release-mobile.yml', 'utf8'))
    const step = workflow.jobs.deliver.steps.at(-1)
    expect(step.env.FREE_ONLY).toBe('${{ inputs.free_only == true }}')
    expect(step.run).toContain('scripts/mobile-release-free.mjs')
    const check = readFileSync('scripts/mobile-release-free.mjs', 'utf8')
    for (const [plan, errors, owner, expected] of [
      ['price_free', undefined, 'example', 0],
      ['price_paid', undefined, 'example', 1],
      ['price_free', [{ message: 'sensitive' }], 'example', 1],
      ['price_free', undefined, 'other', 1],
      [undefined, undefined, 'example', 1],
    ] as const) {
      const payload = { errors, data: { app: { byId: { ownerAccount: { name: owner, subscription: { planId: plan } } } } } }
      const mock = 'globalThis.fetch = async () => Response.json(' + JSON.stringify(payload) + ')\n'
      const result = Bun.spawnSync(['node', '--input-type=module'], {
        stdin: Buffer.from(mock + check), env: { PATH: process.env.PATH, EXPO_OWNER: 'example', EXPO_PROJECT_ID: buildId, EXPO_TOKEN: 'fixture' },
      })
      expect(result.exitCode).toBe(expected)
      expect(result.stdout.toString() + result.stderr.toString()).not.toMatch(/sensitive|example|fixture|price_/)
    }
  })
  test('manual retry requires a tag, defaults read-only, checks out that tag and preserves platform failure', () => {
    const workflow = parse(readFileSync('.github/workflows/release-mobile.yml', 'utf8'))
    expect(workflow.on.release).toBeUndefined()
    expect(workflow.on.workflow_dispatch.inputs.release_tag.required).toBe(true)
    expect(workflow.on.workflow_dispatch.inputs.dry_run.default).toBe(true)
    expect(workflow.jobs.plan.steps[0].env.PLATFORM).toContain('vars.MOBILE_RELEASE_PLATFORM')
    expect(workflow.jobs.deliver.strategy['fail-fast']).toBe(false)
    expect(workflow.jobs.deliver.steps[0].with.ref).toBe('refs/tags/${{ inputs.release_tag }}')
    expect(workflow.concurrency['cancel-in-progress']).toBe(false)
    expect(EAS_CLI_VERSION).toBe('25.3.0')
  })
})

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function fixtureFiles(tag: string, gh: string) {
  const root = mkdtempSync(join(tmpdir(), 'mobile-release-test-'))
  dirs.push(root)
  for (const dir of ['scripts/pr', 'src/utils', 'mobile/src/config', 'mobile/src/core', 'bin', 'home', 'runner']) mkdirSync(join(root, dir), { recursive: true })
  for (const path of ['mobile/src/config/productIdentity.generated.ts', 'mobile/src/core/androidUpdateManifest.ts']) {
    writeFileSync(join(root, path), readFileSync(path))
  }
  writeFileSync(join(root, 'src/utils/productIdentity.generated.ts'), readFileSync('src/utils/productIdentity.generated.ts'))
  writeFileSync(join(root, 'scripts/pr/module-graph.ts'), readFileSync('scripts/pr/module-graph.ts'))
  writeFileSync(join(root, 'scripts/mobile-release.ts'), readFileSync('scripts/mobile-release.ts'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ packageManager: 'bun@1.4.3' }))
  writeFileSync(join(root, 'mobile/package.json'), JSON.stringify({ version: '0.1.0' }))
  writeFileSync(join(root, 'mobile/app.json'), JSON.stringify({ expo: { version: '0.1.0' } }))
  writeFileSync(join(root, 'mobile/eas.json'), '{}')
  writeFileSync(join(root, 'bin/gh'), gh, { mode: 0o755 })
  writeFileSync(join(root, 'bin/bunx'), '#!/usr/bin/env bun\nthrow new Error("EAS must not run here")\n', { mode: 0o755 })
  const env = { PATH: `${join(root, 'bin')}:${process.env.PATH}`, HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: join(root, 'home/.claude'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', EXPO_PROJECT_ID: buildId, EXPO_OWNER: 'fixture', ASC_APP_ID: '123456789', GITHUB_REPOSITORY: 'fixture/repo', MOBILE_RELEASE_TAG: tag, MOBILE_RELEASE_PLATFORM: 'ios' }
  return { root, env }
}

function fixtureRepo(tag: string, gh: string) {
  const { root, env } = fixtureFiles(tag, gh)
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture'], ['-c', 'tag.gpgsign=false', 'tag', tag]]) {
    const result = Bun.spawnSync(['git', ...args], { cwd: root, env })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
  }
  return { root, env }
}

function fixtureApkTools(root: string) {
  const certificateSha256 = 'd'.repeat(64)
  for (const [name, output] of Object.entries({
    unzip: 'AndroidManifest.xml',
    apkanalyzer: `${PRODUCT_IDENTITY.mobilePackage} 17 0.1.0`,
    apksigner: `Signer #1 certificate SHA-256 digest: ${certificateSha256}`,
  })) {
    writeFileSync(join(root, 'bin', name), `#!/usr/bin/env bun\nconsole.log(process.env.FIXTURE_${name} ?? ${JSON.stringify(output)})\n`, { mode: 0o755 })
  }
  return certificateSha256
}

const apkBytes = 'PK new pairing APK'
const oldApkBytes = 'PK old pairing APK'
const hash = (bytes: string) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
const previousReads = [
  'gh api --paginate --slurp repos/fixture/repo/releases?per_page=100',
  'gh api repos/fixture/repo/git/ref/tags/v0.8.0',
  'gh api -H Accept: application/octet-stream repos/fixture/repo/releases/assets/41',
]

function androidStageFixture() {
  const tag = 'v0.8.1'
  const { root, env } = fixtureFiles(tag, String.raw`#!/usr/bin/env bun
    import { appendFileSync, writeSync } from 'node:fs'
    const args = process.argv.slice(2)
    appendFileSync('calls', 'gh ' + args.join(' ') + '\n')
    if (args.join(' ') === 'api --paginate --slurp repos/fixture/repo/releases?per_page=100') console.log(process.env.HISTORY)
    else if (args.join(' ') === 'api repos/fixture/repo/git/ref/tags/v0.8.0') console.log(process.env.PREVIOUS_REF)
    else if (args.join(' ') === 'api -H Accept: application/octet-stream repos/fixture/repo/releases/assets/41') writeSync(1, process.env.MANIFEST)
    else if (args.join(' ') === 'api repos/fixture/repo/releases/tags/' + process.env.MOBILE_RELEASE_TAG && process.env.TARGET) console.log(process.env.TARGET)
    else if (process.env.TARGET && args.join(' ') === 'release upload v0.8.1 ' + process.env.RUNNER_TEMP + '/mobile-release-android/mobile-release-android.json --repo fixture/repo') process.exit(0)
    else throw new Error('Unexpected GitHub operation')
  `)
  const certificateSha256 = fixtureApkTools(root)
  const version = '0.1.8'
  const head = 'c'.repeat(40)
  const tree = `100644 blob ${head}\tmobile/app.json\0`
  const releaseFingerprint = fingerprintInputs(tree, { platform: 'android', projectId: buildId, owner: 'fixture', packageManager: 'bun@1.4.3' }, () => '')
  const previousId = '98765432-1234-1234-1234-123456789abc'
  const previousAsset = `${PRODUCT_IDENTITY.mobileArtifactPrefix}-0.1.7-${previousId}.apk`
  const previous = {
    ...delivery, tag: 'v0.8.0', version: '0.1.7', buildId: previousId, platform: 'android', destination: 'github-release',
    asset: previousAsset, packageName: PRODUCT_IDENTITY.mobilePackage, versionCode: 3, certificateSha256,
    size: Buffer.byteLength(oldApkBytes), sha256: hash(oldApkBytes),
    downloadUrl: `https://github.com/fixture/repo/releases/download/v0.8.0/${previousAsset}`,
  } satisfies Delivery
  const manifest = JSON.stringify(previous) + '\n'
  const installers = ['win-x64.exe', 'win-arm64.exe', 'mac-x64.dmg', 'mac-arm64.dmg', 'linux-x86_64.AppImage', 'linux-arm64.AppImage']
    .map(name => ({ name: 'EchoFlow-AgentMates-0.8.0-' + name, state: 'uploaded', digest: 'sha256:' + hash(name) }))
  const release = {
    id: 31, tag_name: previous.tag, draft: false, prerelease: false,
    assets: [
      { id: 41, name: 'mobile-release-android.json', state: 'uploaded', size: Buffer.byteLength(manifest), digest: 'sha256:' + hash(manifest) },
      { id: 42, name: previousAsset, state: 'uploaded', size: previous.size, digest: 'sha256:' + previous.sha256 },
      ...installers.map((asset, index) => ({ ...asset, id: 50 + index, size: 100 })),
      ...['.original', '.before-workspace'].map((suffix, index) => ({
        id: 60 + index, name: installers[0]!.name + suffix, state: 'uploaded', size: 90, digest: 'sha256:' + hash(suffix),
      })),
    ],
  }
  const frozen = {
    ...release, previous_release_sha: commit, candidate_sha: head, candidate_version: '0.8.1', candidate_draft_id: 32, run_id: 73,
    android_manifest_sha256: hash(manifest),
    assets: installers,
  }
  const runner = join(root, 'runner')
  const output = join(runner, 'mobile-release-android')
  const easPath = join(root, 'mobile/eas.json')
  const easConfig = JSON.stringify({ cli: { appVersionSource: 'remote' }, build: { production: {
    distribution: 'store', autoIncrement: true, android: { buildType: 'apk' },
  } } })
  writeFileSync(easPath, easConfig)
  writeFileSync(join(root, 'mobile/app.json'), JSON.stringify({ expo: { version, android: { package: PRODUCT_IDENTITY.mobilePackage } } }))
  writeFileSync(join(root, 'mobile/package.json'), JSON.stringify({ version }))
  writeFileSync(join(root, 'bin/git'), `#!/usr/bin/env bun
    import { writeSync } from 'node:fs'
    const args = process.argv.slice(2).join(' ')
    if (args === 'rev-parse HEAD') console.log(process.env.FIXTURE_HEAD ?? '${head}')
    else if (args === 'rev-parse refs/tags/${tag}^{commit}') console.log('${head}')
    else if (args === 'ls-tree -r -z ${head}') writeSync(1, ${JSON.stringify(tree)})
    else throw new Error('Unexpected git operation')
  `, { mode: 0o755 })
  const finished = {
    id: buildId, status: 'FINISHED', platform: 'ANDROID', gitCommitHash: head, appVersion: version,
    message: buildMessage('android', releaseFingerprint), buildProfile: 'production', distribution: 'STORE',
    artifacts: { buildUrl: 'https://fixture.invalid/release.apk' },
  }
  writeFileSync(join(root, 'bin/bunx'), String.raw`#!/usr/bin/env bun
    import { appendFileSync, readFileSync } from 'node:fs'
    const [cli, action, ...args] = process.argv.slice(2)
    const started = readFileSync('../calls', 'utf8').includes('eas build\n')
    appendFileSync('../calls', 'eas ' + action + '\n')
    const value = name => args[args.indexOf(name) + 1]
    if (cli !== 'eas-cli@${EAS_CLI_VERSION}' || value('--platform') !== 'android') throw new Error('Wrong CLI or platform')
    if (action === 'build:list' && value('--git-commit-hash') === '${head}' && value('--build-profile') === 'production') {
      const response = started ? process.env.AFTER_LIST : process.env.BEFORE_LIST
      console.log(response ?? '[]')
    }
    else if (action === 'build' && value('--profile') === 'production' && value('--message') === '${finished.message}' && args.includes('--freeze-credentials')) {
      if (process.env.BUILD_RESULT === 'lost') process.exit(1)
      console.log(process.env.BUILD_RESULT ?? JSON.stringify([${JSON.stringify(finished)}]))
    } else throw new Error('Unexpected EAS operation')
  `, { mode: 0o755 })
  writeFileSync(join(root, 'mock-fetch.ts'), `globalThis.fetch = async url => {
    if (url !== '${finished.artifacts.buildUrl}') throw new Error('Unexpected URL')
    return new Response(process.env.APK_BYTES)
  }`)
  const run = (overrides: NodeJS.ProcessEnv = {}, args = ['--stage-android']) => {
    writeFileSync(join(root, 'calls'), '')
    const result = Bun.spawnSync([process.execPath, '--no-env-file', 'run', '--no-install', '--preload', './mock-fetch.ts', 'scripts/mobile-release.ts', ...args], {
      cwd: root, env: {
        ...env, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
        GITHUB_WORKFLOW_REF: 'fixture/repo/.github/workflows/release-please.yml@refs/heads/main',
        MOBILE_RELEASE_PLATFORM: 'android', RELEASE_ID: '32', GITHUB_SHA: head, RELEASE_SHA: head,
        GITHUB_RUN_ID: '73', GITHUB_RUN_ATTEMPT: '1', FREE_ONLY: 'true', PREVIOUS_RELEASE: JSON.stringify(frozen),
        RUNNER_TEMP: runner, GITHUB_STEP_SUMMARY: join(runner, 'summary'), EXPO_TOKEN: 'fixture-only',
        FIXTURE_apkanalyzer: `${PRODUCT_IDENTITY.mobilePackage} 4 ${version}`,
        PREVIOUS_REF: JSON.stringify({ object: { type: 'commit', sha: commit } }),
        HISTORY: JSON.stringify([[release]]), MANIFEST: manifest, APK_BYTES: apkBytes, ...overrides,
      },
    })
    return {
      code: result.exitCode, stdout: result.stdout.toString(), error: result.stderr.toString(),
      calls: readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').filter(Boolean),
    }
  }
  return { root, env, run, runner, output, tag, version, head, releaseFingerprint, previous, frozen, release, finished, easConfig, easPath }
}

test('stage-android prepares exactly the paired APK, delivery and run receipt from public history', () => {
  const { run, runner, output, tag, version, head, releaseFingerprint, previous, release, easPath, easConfig } = androidStageFixture()
  const older = { ...release, id: 30, tag_name: 'v0.7.9', assets: [{ id: 40, name: 'mobile-release-android.json' }] }
  const preview = { ...release, id: 33, tag_name: 'v0.8.2', prerelease: true }
  const result = run({ HISTORY: JSON.stringify([[preview, older], [release]]) })
  expect(result.code, result.error).toBe(0)
  expect(result.calls).toEqual([...previousReads, 'eas build:list', 'eas build'])
  const asset = `${PRODUCT_IDENTITY.mobileArtifactPrefix}-${version}-${buildId}.apk`
  expect(readdirSync(runner)).toEqual(['mobile-release-android'])
  expect(readdirSync(output).sort()).toEqual([asset, 'mobile-release-android.json', 'android-build.json'].sort())
  expect(readFileSync(join(output, asset), 'utf8')).toBe(apkBytes)
  const manifest = parseDelivery(JSON.parse(readFileSync(join(output, 'mobile-release-android.json'), 'utf8')), 'https://github.com/fixture/repo')
  expect(manifest).toEqual({
    schemaVersion: 1, platform: 'android', destination: 'github-release', tag, commit: head, fingerprint: releaseFingerprint,
    version, buildId, asset, deliveredAt: expect.any(String), packageName: PRODUCT_IDENTITY.mobilePackage, versionCode: 4,
    certificateSha256: previous.certificateSha256, size: Buffer.byteLength(apkBytes), sha256: hash(apkBytes),
    downloadUrl: `https://github.com/fixture/repo/releases/download/${tag}/${asset}`,
  })
  expect(JSON.parse(readFileSync(join(output, 'android-build.json'), 'utf8'))).toEqual({
    tag, release_sha: head, workflow_sha: head, release_id: 32, run_id: 73, run_attempt: 1, fingerprint: releaseFingerprint, version,
    previous: {
      release_id: 31, tag: previous.tag, version: previous.version, versionCode: 3,
      certificateSha256: previous.certificateSha256, sha256: previous.sha256,
      asset: previous.asset, manifestSha256: hash(JSON.stringify(previous) + '\n'),
    },
  })
  expect(readFileSync(easPath, 'utf8')).toBe(easConfig)
})

test('stage-android rejects a replaced frozen draft before consulting EAS', () => {
  const { run } = androidStageFixture()
  const result = run({ RELEASE_ID: '33' })
  expect(result.calls).toEqual([])
  expect(result.code).toBe(1)
})

test('stage-android requires an exclusive flag and trusted dispatch with matching commits, IDs and frozen run', () => {
  const { run, runner, frozen, easPath, easConfig } = androidStageFixture()
  const invalid: Record<string, string>[] = [
    { GITHUB_ACTIONS: 'false' }, { GITHUB_EVENT_NAME: 'push' }, { GITHUB_REF: 'refs/tags/v0.8.1' },
    { GITHUB_WORKFLOW_REF: 'fixture/repo/.github/workflows/release-mobile.yml@refs/heads/main' },
    { GITHUB_WORKFLOW_REF: 'other/repo/.github/workflows/release-please.yml@refs/heads/main' },
    { MOBILE_RELEASE_PLATFORM: 'ios' }, { FREE_ONLY: 'false' }, { FREE_ONLY: '' }, { RUNNER_TEMP: '' },
    { GITHUB_SHA: commit }, { RELEASE_SHA: commit }, { FIXTURE_HEAD: commit },
    { RELEASE_ID: '0' }, { RELEASE_ID: '1e3' }, { RELEASE_ID: '31' }, { RELEASE_ID: '9007199254740992' },
    { GITHUB_RUN_ATTEMPT: '2.1' }, { GITHUB_RUN_ID: '-1' }, { PREVIOUS_RELEASE: '' },
    ...[{ candidate_sha: commit }, { run_id: 72 }, { candidate_version: '0.8.0' }, { id: '31' }]
      .map(change => ({ PREVIOUS_RELEASE: JSON.stringify({ ...frozen, ...change }) })),
  ]
  for (const change of invalid) {
    const result = run(change)
    expect(result.code, JSON.stringify(change)).toBe(1)
    expect(result.calls).toEqual([])
  }
  for (const args of [['--dry-run', '--stage-android'], ['--stage-android', '--stage-android'], ['--stage-android=true']]) {
    const result = run({}, args)
    expect(result.code).toBe(1)
    expect(result.calls).toEqual([])
  }
  expect(readFileSync(easPath, 'utf8')).toBe(easConfig)
  expect(readdirSync(runner)).toEqual([])
})

test('stage-android environment alone still requires a public stable target for normal delivery and dry-run', () => {
  const { run, runner, tag } = androidStageFixture()
  for (const args of [[], ['--dry-run']]) {
    for (const draft of [true, false]) {
      const result = run({ TARGET: JSON.stringify({ tag_name: tag, draft, prerelease: !draft, assets: [] }) }, args)
      expect(result.code).toBe(1)
      expect(result.error).toContain('published stable')
      expect(result.calls).toEqual(['gh api repos/fixture/repo/releases/tags/v0.8.1'])
    }
  }
  expect(readdirSync(runner)).toEqual([])
})

test('stage-android stops before EAS when the previous tag moves with identical release assets', () => {
  const { run, runner } = androidStageFixture()
  const result = run({ PREVIOUS_REF: JSON.stringify({ object: { type: 'commit', sha: 'f'.repeat(40) } }) })
  expect(result.calls.filter(call => call.startsWith('eas '))).toEqual([])
  expect(result.code).toBe(1)
  expect(result.error).toContain('Previous release tag moved')
  expect(readdirSync(runner)).toEqual([])
})

test('stage-android checks all frozen desktop installers before EAS build or reuse', () => {
  const { run, runner, release, frozen, finished } = androidStageFixture()
  const current = release.assets.find(asset => asset.name === frozen.assets[0]!.name)!
  const others = release.assets.filter(asset => asset !== current)
  const replaced = { ...current, digest: 'sha256:' + hash('same-tag rebuild') }
  for (const assets of [
    [...others, replaced], others, [...others, current, current], [...others, { ...current, state: 'starter' }],
    release.assets.map(asset => asset.name === frozen.assets[5]!.name ? { ...asset, digest: replaced.digest } : asset),
  ]) {
    const result = run({
      HISTORY: JSON.stringify([[{ ...release, assets }]]),
      ...(assets === others && { GITHUB_RUN_ATTEMPT: '2', BEFORE_LIST: JSON.stringify([finished]) }),
    })
    expect(result.calls.filter(call => call.startsWith('eas '))).toEqual([])
    expect(result.code).toBe(1)
    expect(result.error).toContain('Previous asset changed')
    expect(readdirSync(runner)).toEqual([])
  }
})

test('stage-android rejects a changed previous manifest on a retry before reusing an existing build', () => {
  const { run, previous, release, finished, runner } = androidStageFixture()
  const changed = JSON.stringify(previous) + '\n\n'
  const assets = release.assets.map(asset => asset.id === 41
    ? { ...asset, digest: 'sha256:' + hash(changed), size: Buffer.byteLength(changed) } : asset)
  const result = run({
    GITHUB_RUN_ATTEMPT: '2', BEFORE_LIST: JSON.stringify([finished]),
    HISTORY: JSON.stringify([[{ ...release, assets }]]), MANIFEST: changed,
  })
  expect(result.code).not.toBe(0)
  expect(result.calls.some(call => call.startsWith('eas '))).toBe(false)
  expect(readdirSync(runner)).toEqual([])
})

test('stage-android uses only the frozen latest stable release and both uploaded asset digests', () => {
  const { run, tag, release, frozen, previous, runner } = androidStageFixture()
  const manifest = release.assets[0]!
  const apk = release.assets[1]!
  const desktop = release.assets.slice(2)
  const older = { ...release, id: 30, tag_name: 'v0.7.9' }
  const history = (...releases: typeof release[]) => ({ HISTORY: JSON.stringify([[older], releases]) })
  const changeManifest = (change: Record<string, unknown>) => {
    const body = JSON.stringify({ ...previous, ...change }) + '\n'
    const descriptor = { ...manifest, size: Buffer.byteLength(body), digest: 'sha256:' + hash(body) }
    return { ...history({ ...release, assets: [descriptor, apk, ...desktop] }), MANIFEST: body,
      PREVIOUS_RELEASE: JSON.stringify({ ...frozen, android_manifest_sha256: hash(body) }) }
  }
  const wrongDigest = 'sha256:' + 'e'.repeat(64)
  for (const overrides of [
    history(release, { ...release, tag_name: tag, id: 32 }), history(release, { ...release, tag_name: 'v0.8.2', id: 33 }),
    history(release, { ...release, id: 33 }), history({ ...release, id: 33 }), history({ ...release, tag_name: 'v0.7.8' }),
    { ...history(release), PREVIOUS_RELEASE: JSON.stringify({ ...frozen, id: older.id, tag_name: older.tag_name }) },
    ...[[apk], [manifest], [manifest, manifest, apk], [manifest, apk, apk],
      [{ ...manifest, digest: wrongDigest }, apk], [{ ...manifest, size: manifest.size + 1 }, apk],
      [manifest, { ...apk, digest: wrongDigest }], [manifest, { ...apk, state: 'new' }], [manifest, { ...apk, size: apk.size + 1 }],
    ].map(assets => history({ ...release, assets: [...assets, ...desktop] })),
    changeManifest({ commit: 'f'.repeat(40) }), changeManifest({ tag: older.tag_name }),
    changeManifest({ packageName: PRODUCT_IDENTITY.mobilePackage + '.standalone' }),
    changeManifest({ versionCode: undefined, size: undefined, certificateSha256: undefined, packageName: undefined, downloadUrl: undefined }),
    changeManifest({ buildId: '-'.repeat(36) }), changeManifest({ buildId }), changeManifest({ deliveredAt: 1 }),
    changeManifest({ fingerprint: 'invalid' }),
  ]) {
    const result = run(overrides)
    expect(result.code, JSON.stringify(overrides)).toBe(1)
    expect(result.calls.every(call => call.startsWith('gh api '))).toBe(true)
    expect(readdirSync(runner)).toEqual([])
  }
})

test('stage-android rejects unchanged inputs, version rollback and non-pairing profiles before starting EAS', () => {
  const { root, run, release, previous, frozen, releaseFingerprint, version, runner, easPath, easConfig } = androidStageFixture()
  const unchanged = JSON.stringify({ ...previous, fingerprint: releaseFingerprint })
  const assets = release.assets.map(asset => asset.id === 41 ? { ...asset, size: Buffer.byteLength(unchanged), digest: 'sha256:' + hash(unchanged) } : asset)
  const carried = run({ MANIFEST: unchanged, HISTORY: JSON.stringify([[{ ...release, assets }]]),
    PREVIOUS_RELEASE: JSON.stringify({ ...frozen, android_manifest_sha256: hash(unchanged) }) })
  expect(carried.code).toBe(1)
  expect(carried.calls.some(call => call.startsWith('eas '))).toBe(false)
  const config = JSON.parse(easConfig)
  const profileWith = (overrides: Record<string, unknown>) => JSON.stringify({
    ...config, build: { production: { ...config.build.production, ...overrides } },
  })
  for (const [appVersion, packageName, profile, runtime] of [
    ['0.1.7', PRODUCT_IDENTITY.mobilePackage, easConfig, ''],
    ['0.1.6', PRODUCT_IDENTITY.mobilePackage, easConfig, ''],
    [version, PRODUCT_IDENTITY.mobilePackage + '.standalone', easConfig, ''],
    [version, PRODUCT_IDENTITY.mobilePackage, easConfig, '/tmp/standalone'],
    [version, PRODUCT_IDENTITY.mobilePackage, JSON.stringify({ ...config, cli: { appVersionSource: 'local' } }), ''],
    [version, PRODUCT_IDENTITY.mobilePackage, profileWith({ autoIncrement: false }), ''],
    [version, PRODUCT_IDENTITY.mobilePackage, profileWith({ android: { buildType: 'app-bundle' } }), ''],
    [version, PRODUCT_IDENTITY.mobilePackage, profileWith({ android: { buildType: 'apk', autoIncrement: false } }), ''],
  ] as const) {
    writeFileSync(join(root, 'mobile/app.json'), JSON.stringify({ expo: { version: appVersion, android: { package: packageName } } }))
    writeFileSync(join(root, 'mobile/package.json'), JSON.stringify({ version: appVersion }))
    writeFileSync(easPath, profile)
    const result = run({ ECHOFLOW_MOBILE_RUNTIME_DIR: runtime })
    expect(result.code, profile).toBe(1)
    expect(result.calls.some(call => call.startsWith('eas '))).toBe(false)
    expect(readFileSync(easPath, 'utf8')).toBe(profile)
    expect(readdirSync(runner)).toEqual([])
  }
})

test('stage-android discards failed APKs and restores the production config on every exit', () => {
  const { run, finished, previous, runner, easConfig, easPath } = androidStageFixture()
  for (const change of [
    { APK_BYTES: oldApkBytes }, { APK_BYTES: 'invalid archive' },
    { FIXTURE_apkanalyzer: `${PRODUCT_IDENTITY.mobilePackage} 3 0.1.8` },
    { FIXTURE_apkanalyzer: `${PRODUCT_IDENTITY.mobilePackage} 4 0.1.7` },
    { FIXTURE_apkanalyzer: `${PRODUCT_IDENTITY.mobilePackage}.standalone 4 0.1.8` },
    { FIXTURE_apksigner: 'Signer #1 certificate SHA-256 digest: ' + 'e'.repeat(64) },
    { BUILD_RESULT: JSON.stringify([{ ...finished, id: previous.buildId }]) },
  ]) {
    const result = run(change)
    expect(result.code, JSON.stringify(change)).toBe(1)
    expect(result.calls).toEqual([...previousReads, 'eas build:list', 'eas build'])
    expect(readFileSync(easPath, 'utf8')).toBe(easConfig)
    expect(readdirSync(runner)).toEqual([])
  }
})

test('stage-android preserves existing output before spending build quota', () => {
  const { run, output, easPath, easConfig } = androidStageFixture()
  mkdirSync(output)
  const prior = join(output, 'android-build.json')
  writeFileSync(prior, 'existing receipt')
  const result = run()
  expect(result.code).toBe(1)
  expect(result.calls.some(call => call.startsWith('eas '))).toBe(false)
  expect(readFileSync(prior, 'utf8')).toBe('existing receipt')
  expect(readFileSync(easPath, 'utf8')).toBe(easConfig)
})

test.each(['lost', '[{}]'])('stage-android recovers a lost or incomplete build reply (%s) by looking up the exact input once', response => {
  const { run, finished, output, easPath, easConfig } = androidStageFixture()
  const unrelated = { ...finished, message: 'another fingerprint', id: '11111111-1234-1234-1234-123456789abc' }
  const result = run({ BUILD_RESULT: response, AFTER_LIST: JSON.stringify([unrelated, finished]) })
  expect(result.code, result.error).toBe(0)
  expect(result.calls).toEqual([...previousReads, 'eas build:list', 'eas build', 'eas build:list'])
  expect(JSON.parse(readFileSync(join(output, 'mobile-release-android.json'), 'utf8')).buildId).toBe(finished.id)
  expect(readFileSync(easPath, 'utf8')).toBe(easConfig)
})

test('stage-android stops on uncertain or mismatched recovery without starting a second build', () => {
  const { run, finished, runner, easPath, easConfig } = androidStageFixture()
  const active = { ...finished, status: 'IN_PROGRESS' }
  for (const after of [
    'invalid JSON', '[]', JSON.stringify([active]), JSON.stringify([{ ...finished, status: 'UNKNOWN' }]),
    JSON.stringify([active, finished]),
    JSON.stringify([{ ...finished, gitCommitHash: commit }, { ...finished, appVersion: '0.1.7' },
      { ...finished, buildProfile: 'preview' }, { ...finished, distribution: 'INTERNAL' },
      { ...finished, message: 'another fingerprint' }, { ...finished, platform: 'IOS' }]),
  ]) {
    const result = run({ BUILD_RESULT: 'truncated JSON', AFTER_LIST: after })
    expect(result.code, after).toBe(1)
    expect(result.calls).toEqual([...previousReads, 'eas build:list', 'eas build', 'eas build:list'])
    expect(readFileSync(easPath, 'utf8')).toBe(easConfig)
    expect(readdirSync(runner)).toEqual([])
  }
  for (const pending of [active, { ...active, appVersion: undefined }, { ...active, status: 'UNKNOWN' }]) {
    const waiting = run({ BEFORE_LIST: JSON.stringify([pending]) })
    expect(waiting.code).toBe(1)
    expect(waiting.calls).toEqual([...previousReads, 'eas build:list'])
    expect(readFileSync(easPath, 'utf8')).toBe(easConfig)
    expect(readdirSync(runner)).toEqual([])
  }
})

test('stage-android later attempts only reuse an exact finished build and bind the new receipt to this attempt', () => {
  const { run, finished, runner, output, easPath, easConfig } = androidStageFixture()
  for (const builds of [[], [{ ...finished, status: 'ERRORED' }], [{ ...finished, message: 'other fingerprint' }]]) {
    const result = run({ GITHUB_RUN_ATTEMPT: '2', BEFORE_LIST: JSON.stringify(builds) })
    expect(result.code).toBe(1)
    expect(result.error).toContain('Check the original build')
    expect(result.calls).toEqual([...previousReads, 'eas build:list'])
    expect(readFileSync(easPath, 'utf8')).toBe(easConfig)
    expect(readdirSync(runner)).toEqual([])
  }
  const retry = run({ GITHUB_RUN_ATTEMPT: '3', BEFORE_LIST: JSON.stringify([finished]) })
  expect(retry.code, retry.error).toBe(0)
  expect(retry.calls).toEqual([...previousReads, 'eas build:list'])
  expect(JSON.parse(readFileSync(join(output, 'android-build.json'), 'utf8'))).toMatchObject({ run_id: 73, run_attempt: 3 })
  expect(JSON.parse(readFileSync(join(output, 'mobile-release-android.json'), 'utf8')).buildId).toBe(finished.id)
  expect(readFileSync(easPath, 'utf8')).toBe(easConfig)
})

function oldTagWorkflowFixture() {
  const { root, env, runner, release, previous } = androidStageFixture()
  const workflow = parse(readFileSync('.github/workflows/release-mobile.yml', 'utf8'))
  const step = workflow.jobs.deliver.steps.at(-1)
  expect(step.env.POLICY_SHA).toBe('${{ github.workflow_sha }}')
  // The tag checkout and the workflow revision deliberately have different planners.
  writeFileSync(join(root, 'bin/git'), `#!/usr/bin/env bash
    set -euo pipefail
    if [[ "$1" == diff && "$2" == --quiet && "$3" == "$POLICY_SHA" && "$4" == HEAD ]]; then exit 1; fi
    [[ "$1" == archive && "$2" == "$POLICY_SHA" && "$3" == -- ]]
    shift 3
    exec tar -C "$POLICY_ROOT" -cf - -- "$@"
  `, { mode: 0o755 })
  // v0.8.0 checks the recorded inputs and APK name, but not the APK digest.
  writeFileSync(join(root, 'scripts/mobile-release.ts'), `
    const [release] = JSON.parse(process.env.HISTORY).flat()
    if (release.assets.some(asset => asset.name === 'mobile-release-android.json')) {
      const record = JSON.parse(process.env.MANIFEST)
      if (record.commit !== '${previous.commit}' || record.fingerprint !== '${previous.fingerprint}' ||
        !release.assets.some(asset => asset.name === record.asset)) throw new Error('Unexpected tag inputs')
    }
    console.log('tag planner', JSON.stringify(process.argv.slice(2)))
  `)
  const run = (assets: object[], listed = assets, overrides: Record<string, string> = {}) => {
    const result = Bun.spawnSync(['bash', '-euo', 'pipefail', '-c', step.run], {
      cwd: root, env: {
        ...env, RUNNER_TEMP: runner, POLICY_ROOT: process.cwd(), POLICY_SHA: 'e'.repeat(40),
        MOBILE_RELEASE_TAG: release.tag_name, MOBILE_RELEASE_PLATFORM: 'android', FREE_ONLY: 'false', DRY_RUN: 'false',
        TARGET: JSON.stringify({ ...release, assets }), HISTORY: JSON.stringify([[{ ...release, assets: listed }]]),
        MANIFEST: JSON.stringify(previous) + '\n', ...overrides,
      },
    })
    expect(readdirSync(runner)).toEqual([])
    return { code: result.exitCode, output: result.stdout.toString().trim(), error: result.stderr.toString() }
  }
  return { run, assets: release.assets }
}

test('old tag workflow blocks a same-name replacement before the Android tag planner', () => {
  const { run, assets } = oldTagWorkflowFixture()
  const replaced = assets.map(asset => asset.id === 42 ? { ...asset, digest: 'sha256:' + hash('replacement') } : asset)
  for (const result of [run(replaced), run(assets, replaced, { DRY_RUN: 'true' })]) {
    expect(result.code, result.output).toBe(1)
    expect(result.error).toContain('does not match the expected digest or size')
    expect(result.output).not.toContain('tag planner')
  }
})

test('old tag workflow keeps the original planner for verified Android, first delivery and iOS', () => {
  const { run, assets } = oldTagWorkflowFixture()
  const verified = run(assets, assets, { DRY_RUN: 'true' })
  expect(verified.code, verified.error).toBe(0)
  expect(verified.output).toBe('tag planner ["--dry-run"]')
  for (const result of [run([]), run([], [], { MOBILE_RELEASE_PLATFORM: 'ios', POLICY_SHA: '' })]) {
    expect(result.code, result.error).toBe(0)
    expect(result.output).toBe('tag planner []')
  }
})

test('old tag workflow cannot start the tag planner with an incomplete or conflicting APK upload', () => {
  const { run, assets } = oldTagWorkflowFixture()
  const apk = assets.find(item => item.id === 42)!
  const partial = run([apk])
  expect(partial.code, partial.error).toBe(0)
  expect(partial.output).toBe('tag planner []')
  for (const listed of [[], [{ ...apk, id: 99 }], [{ ...apk, state: 'starter' }], [apk, apk]]) {
    const result = run([apk], listed)
    expect(result.code, result.output).toBe(1)
    expect(result.output).not.toContain('tag planner')
  }
})

function androidRetryFixture(legacy = false) {
  const { run, tag, version, head, releaseFingerprint, finished, previous, release, output } = androidStageFixture()
  const asset = legacy ? `echoflow-code-mobile-${version}-${buildId}.apk` : `${PRODUCT_IDENTITY.mobileArtifactPrefix}-${version}-${buildId}.apk`
  const record = {
    ...delivery, tag, version, commit: head, fingerprint: releaseFingerprint, platform: 'android', destination: 'github-release',
    asset, sha256: hash(apkBytes),
    ...(!legacy && {
      packageName: PRODUCT_IDENTITY.mobilePackage, versionCode: 4, certificateSha256: previous.certificateSha256,
      size: Buffer.byteLength(apkBytes), downloadUrl: `https://github.com/fixture/repo/releases/download/${tag}/${asset}`,
    }),
  }
  const body = JSON.stringify(record) + '\n'
  const manifest = { id: 41, name: 'mobile-release-android.json', state: 'uploaded', size: Buffer.byteLength(body), digest: 'sha256:' + hash(body) }
  const apk = { id: 42, name: asset, state: 'uploaded', size: Buffer.byteLength(apkBytes), digest: 'sha256:' + record.sha256 }
  const retry = (assets: object[], { listed = assets, change = {}, builds = [finished], dryRun = false }: {
    listed?: object[]
    change?: { id?: number, tag_name?: string, draft?: boolean, prerelease?: boolean } | null
    builds?: (typeof finished)[]
    dryRun?: boolean
  } = {}) => {
    const target = { id: 32, tag_name: tag, draft: false, prerelease: false, assets }
    return run({
      TARGET: JSON.stringify(target), HISTORY: JSON.stringify([change ? [{ ...target, assets: listed, ...change }] : []]),
      MANIFEST: body, BEFORE_LIST: JSON.stringify(builds),
    }, dryRun ? ['--dry-run'] : [])
  }
  return { retry, manifest, apk, backups: release.assets.slice(2), finished, output }
}

test.each(['apk', 'manifest'])('ordinary Android retry rejects an invalid published %s before reporting success', kind => {
  const { retry, manifest, apk } = androidRetryFixture()
  const [checked, other] = kind === 'apk' ? [apk, manifest] : [manifest, apk]
  const unexpected: string[] = []
  for (const [scenario, assets] of Object.entries({
    replaced: [{ ...checked, digest: 'sha256:' + hash('other bytes') }],
    unfinished: [{ ...checked, state: 'starter' }],
    duplicate: [checked, { ...checked, id: 43 }],
    size: [{ ...checked, size: checked.size + 1 }],
    missingDigest: [{ ...checked, digest: null }],
    emptyDigest: [{ ...checked, digest: '' }],
  })) {
    const result = retry([other, ...assets])
    expect(result.calls.every(call => call.startsWith('gh api '))).toBe(true)
    if (result.code !== 1) unexpected.push(scenario)
  }
  expect(unexpected).toEqual([])
})

test('ordinary Android retry fails closed when the tag and history disagree about the APK', () => {
  const { retry, manifest, apk } = androidRetryFixture()
  const changed = { ...apk, digest: 'sha256:' + hash('replaced') }
  for (const [target, listed] of [[apk, changed], [changed, apk], [apk, { ...apk, id: 57 }]] as const) {
    const result = retry([manifest, target], { listed: [manifest, listed] })
    expect(result.calls.every(call => call.startsWith('gh api '))).toBe(true)
    expect(result.code).toBe(1)
  }
})

test.each([
  ['became a draft', { draft: true }],
  ['became a prerelease', { prerelease: true }],
  ['moved to another tag', { tag_name: 'v0.7.9' }],
  ['changed release ID', { id: 33 }],
  ['disappeared', null],
] as const)('ordinary Android retry rejects a release that %s between reads', (_, change) => {
  const { retry, manifest, apk } = androidRetryFixture()
  for (const assets of [[manifest, apk], [apk], []]) {
    const result = retry(assets, { change })
    expect(result.code).toBe(1)
    expect(result.error).toContain('Published Android release changed')
    expect(result.calls.every(call => call.startsWith('gh api '))).toBe(true)
  }
})

test('ordinary Android retry accepts verified current and legacy deliveries alongside unrelated backups', () => {
  for (const legacy of [false, true]) {
    const { retry, manifest, apk, backups } = androidRetryFixture(legacy)
    const result = retry([manifest, ...backups, apk])
    expect(result.code, result.error).toBe(0)
    expect(result.calls.every(call => call.startsWith('gh api '))).toBe(true)
  }
})

test('ordinary Android retry refuses to complete a missing manifest when the listed APK has changed', () => {
  const { retry, apk } = androidRetryFixture()
  const result = retry([apk], { listed: [{ ...apk, digest: 'sha256:' + hash('replacement') }] })
  expect(result.calls.filter(call => call.startsWith('gh release') || call === 'eas build')).toEqual([])
  expect(result.code).toBe(1)
})

test('ordinary Android retry only completes a missing manifest for one verified existing APK', () => {
  const { retry, apk } = androidRetryFixture()
  for (const assets of [
    [{ ...apk, state: 'starter' }], [apk, { ...apk, id: 43 }], [{ ...apk, size: apk.size + 1 }],
    [{ ...apk, digest: null }], [{ ...apk, digest: '' }], [{ ...apk, digest: 'sha256:' + hash('replacement') }],
  ]) {
    const result = retry(assets)
    expect(result.calls.filter(call => call.startsWith('gh release') || call === 'eas build')).toEqual([])
    expect(result.code).toBe(1)
  }
  const recovered = retry([apk])
  expect(recovered.code, recovered.error).toBe(0)
  expect(recovered.calls.filter(call => call.startsWith('gh release') || call === 'eas build')).toEqual([
    expect.stringContaining('/mobile-release-android.json --repo fixture/repo'),
  ])
})

test('ordinary Android dry-run identifies a manifest-only retry before contacting EAS', () => {
  const { retry, apk } = androidRetryFixture()
  const result = retry([apk], { dryRun: true })
  expect(result.code, result.error).toBe(0)
  expect(result.stdout).toContain('only the missing Android manifest')
  expect(result.calls.every(call => call.startsWith('gh api '))).toBe(true)
})

test('ordinary Android retry selects the published build ahead of another finished build and uploads only its manifest', () => {
  for (const legacy of [false, true]) {
    const { retry, apk, backups, finished, output } = androidRetryFixture(legacy)
    const newer = { ...finished, id: otherBuildId, artifacts: { buildUrl: 'https://fixture.invalid/other.apk' } }
    const backup = { ...apk, id: 71, name: apk.name + '.original' }
    const result = retry([...backups, backup, apk], { builds: [newer, finished] })
    expect(result.code, result.error).toBe(0)
    expect(result.calls.filter(call => !call.startsWith('gh api '))).toEqual([
      'eas build:list', 'gh release upload v0.8.1 ' + join(output, 'mobile-release-android.json') + ' --repo fixture/repo',
    ])
    const manifest = JSON.parse(readFileSync(join(output, 'mobile-release-android.json'), 'utf8'))
    expect(parseDelivery(manifest, 'https://github.com/fixture/repo')).toMatchObject({
      buildId: finished.id, asset: apk.name, sha256: hash(apkBytes), size: apk.size,
      downloadUrl: 'https://github.com/fixture/repo/releases/download/v0.8.1/' + apk.name,
    })
  }
})

test.each([
  ['missing', null],
  ['different', { id: otherBuildId }],
  ['failed', { status: 'ERRORED' }],
  ['for another fingerprint', { message: 'other fingerprint' }],
] as const)('ordinary Android retry stops without building or uploading when the original build is %s', (_, change) => {
  const { retry, apk, finished } = androidRetryFixture()
  const result = retry([apk], { builds: change ? [{ ...finished, ...change }] : [] })
  expect(result.calls.filter(call => !call.startsWith('gh api '))).toEqual(['eas build:list'])
  expect(result.code).toBe(1)
  expect(result.error).toContain('published APK')
})

test('ordinary Android retry refuses two different published builds without a manifest', () => {
  const { retry, apk } = androidRetryFixture()
  const other = { ...apk, id: 43, name: apk.name.replace(buildId, otherBuildId) }
  const result = retry([apk, other])
  expect(result.code).toBe(1)
  expect(result.calls.every(call => call.startsWith('gh api '))).toBe(true)
})

test.each(['empty release', 'backups only'])('the production Android runner publishes the verified build descriptor last and restores EAS config (%s)', scenario => {
  const asset = `${PRODUCT_IDENTITY.mobileArtifactPrefix}-0.1.0-${buildId}.apk`
  const existing = scenario === 'backups only' ? ['.original', '.before-workspace'].map((suffix, index) => ({
    id: 70 + index, name: asset + suffix, state: 'uploaded', size: 90, digest: 'sha256:' + hash(suffix),
  })) : []
  const { root, env } = fixtureRepo('v1.1.0', `#!/usr/bin/env bun
    import { appendFileSync, copyFileSync } from 'node:fs'
    import { basename, join } from 'node:path'
    const args = process.argv.slice(2)
    const target = { id: 32, tag_name: 'v1.1.0', draft: false, prerelease: false, assets: ${JSON.stringify(existing)} }
    if (args.includes('--paginate')) console.log(JSON.stringify([[target]]))
    else if (args[0] === 'api') console.log(JSON.stringify(target))
    else if (args[1] === 'upload' && !args.includes('--clobber')) {
      appendFileSync(join(process.env.RUNNER_TEMP, 'uploads'), basename(args[3]) + '\\n')
      copyFileSync(args[3], join(process.env.RUNNER_TEMP, basename(args[3])))
    } else throw new Error('unexpected gh call')
  `)
  const certificateSha256 = fixtureApkTools(root)
  const runner = join(root, 'runner')
  const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: root, env }).stdout.toString().trim()
  const easConfig = JSON.stringify({ cli: { appVersionSource: 'remote' }, build: { production: { autoIncrement: true } } })
  writeFileSync(join(root, 'mobile/eas.json'), easConfig)
  writeFileSync(join(root, 'bin/bunx'), `#!/usr/bin/env bun
    const args = process.argv.slice(2)
    if (args[1] === 'build:list') console.log('[]')
    else if (args[1] === 'build') console.log(JSON.stringify([{
      id: '${buildId}', status: 'FINISHED', platform: 'ANDROID', gitCommitHash: '${head}',
      appVersion: '0.1.0', message: args[args.indexOf('--message') + 1],
      buildProfile: 'production', distribution: 'STORE', artifacts: { buildUrl: 'https://fixture.invalid/release.apk' },
    }]))
    else throw new Error('unexpected EAS call')
  `, { mode: 0o755 })
  writeFileSync(join(root, 'mock-fetch.ts'), `globalThis.fetch = async url => {
    if (url !== 'https://fixture.invalid/release.apk') throw new Error('unexpected URL')
    return new Response('PK fixture build')
  }`)
  const result = Bun.spawnSync([process.execPath, '--no-env-file', '--preload', './mock-fetch.ts', 'scripts/mobile-release.ts'], {
    cwd: root,
    env: { ...env, MOBILE_RELEASE_PLATFORM: 'android', GITHUB_ACTIONS: 'true', RUNNER_TEMP: runner, EXPO_TOKEN: 'fixture-only' },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(readFileSync(join(runner, 'uploads'), 'utf8')).toBe(`${asset}\nmobile-release-android.json\n`)
  const manifest = JSON.parse(readFileSync(join(runner, 'mobile-release-android.json'), 'utf8'))
  expect(parseDelivery(manifest, 'https://github.com/fixture/repo')).toMatchObject({
    asset, versionCode: 17, packageName: PRODUCT_IDENTITY.mobilePackage, certificateSha256,
    size: Buffer.byteLength('PK fixture build'),
    sha256: new Bun.CryptoHasher('sha256').update('PK fixture build').digest('hex'),
    downloadUrl: `https://github.com/fixture/repo/releases/download/v1.1.0/${asset}`,
  })
  expect(readFileSync(join(root, 'mobile/eas.json'), 'utf8')).toBe(easConfig)
})

test('real runner dry-run never builds or mutates EAS config; draft releases fail closed', async () => {
  const { root, env } = fixtureRepo('v1.0.0', `#!/usr/bin/env bun\nconst args=process.argv.slice(2);\nif(args.some(a=>a.includes('/releases/tags/'))) console.log(JSON.stringify({id:1,tag_name:'v1.0.0',draft:process.env.FIXTURE_DRAFT==='true',prerelease:false,assets:[]}));\nelse if(args.includes('--paginate')) console.log('[[]]');\nelse throw new Error('unexpected mutation');\n`)
  const success = Bun.spawnSync([process.execPath, '--no-env-file', 'scripts/mobile-release.ts', '--dry-run'], { cwd: root, env })
  expect(success.exitCode, success.stderr.toString()).toBe(0)
  expect(success.stdout.toString()).toContain('First mobile delivery')
  expect(readFileSync(join(root, 'mobile/eas.json'), 'utf8')).toBe('{}')
  const draft = Bun.spawnSync([process.execPath, '--no-env-file', 'scripts/mobile-release.ts', '--dry-run'], { cwd: root, env: { ...env, FIXTURE_DRAFT: 'true' } })
  expect(draft.exitCode).toBe(1)
  expect(draft.stderr.toString()).toContain('published stable')
  const unsafe = Bun.spawnSync([process.execPath, '--no-env-file', 'scripts/mobile-release.ts'], { cwd: root, env })
  expect(unsafe.exitCode).toBe(1)
  expect(unsafe.stderr.toString()).toContain('only in GitHub Actions')
})

test('a desktop release without mobile changes re-attaches the verified APK and its manifest without touching EAS', () => {
  const apkName = `echoflow-code-mobile-0.1.0-${buildId}.apk`
  const gh = String.raw`#!/usr/bin/env bun
import { appendFileSync, copyFileSync, readFileSync, writeSync } from 'node:fs'
import { basename, join } from 'node:path'
const dir = process.env.FIXTURE_DIR
const args = process.argv.slice(2)
const release = (id, tag, assets) => ({ id, tag_name: tag, draft: false, prerelease: false, assets })
const assets = process.env.FIXTURE_DIGEST ? [{
  id: 21, name: process.env.FIXTURE_ASSET ?? '${apkName}', state: 'uploaded', size: readFileSync(join(dir, 'previous.apk')).length, digest: process.env.FIXTURE_DIGEST,
}] : []
if (args[0] === 'api' && args.at(-1).endsWith('/releases/tags/v1.1.0')) {
  writeSync(1, JSON.stringify(release(2, 'v1.1.0', assets)) + '\n')
}
else if (args[0] === 'api' && args.includes('--paginate')) writeSync(1, JSON.stringify([[release(1, 'v1.0.0', [{ id: 11, name: 'mobile-release-android.json' }, { id: 12, name: '${apkName}' }]), release(2, 'v1.1.0', assets)]]) + '\n')
else if (args[0] === 'api' && args.at(-1).endsWith('/releases/assets/11')) writeSync(1, readFileSync(join(dir, 'previous.json')))
else if (args[0] === 'release' && args[1] === 'download' && args[2] === 'v1.0.0') copyFileSync(join(dir, 'previous.apk'), join(args[args.indexOf('--dir') + 1], args[args.indexOf('--pattern') + 1]))
else if (args[0] === 'release' && args[1] === 'upload') { appendFileSync(join(dir, 'uploads.log'), args[2] + ' ' + basename(args[3]) + '\n'); copyFileSync(args[3], join(dir, 'uploaded-' + basename(args[3]))) }
else throw new Error('unexpected gh ' + args.join(' '))
`
  const { root, env } = fixtureRepo('v1.1.0', gh)
  const certificateSha256 = fixtureApkTools(root)
  const fixtureDir = join(root, 'home')
  const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: root, env }).stdout.toString().trim()
  const tree = Bun.spawnSync(['git', 'ls-tree', '-r', '-z', head], { cwd: root, env }).stdout.toString().trim()
  const releaseFingerprint = fingerprintInputs(tree, { platform: 'android', projectId: buildId, owner: 'fixture', ascAppId: undefined, packageManager: 'bun@1.4.3' }, path => readFileSync(join(root, path), 'utf8'))
  const apk = Buffer.from('PK fixture apk bytes')
  const sha256 = new Bun.CryptoHasher('sha256').update(apk).digest('hex')
  const previous: Delivery = { schemaVersion: 1, platform: 'android', tag: 'v1.0.0', commit, fingerprint: releaseFingerprint, version: '0.1.0', buildId, deliveredAt: '2026-10-25T12:00:00Z', destination: 'github-release', asset: apkName, sha256 }
  writeFileSync(join(fixtureDir, 'previous.json'), JSON.stringify(previous))
  const run = (overrides: Record<string, string> = {}) => Bun.spawnSync([process.execPath, '--no-env-file', 'scripts/mobile-release.ts'], {
    cwd: root,
    env: { ...env, MOBILE_RELEASE_PLATFORM: 'android', GITHUB_ACTIONS: 'true', RUNNER_TEMP: join(root, 'runner'), FIXTURE_DIR: fixtureDir, ...overrides },
  })

  writeFileSync(join(fixtureDir, 'previous.apk'), Buffer.from('PK tampered apk bytes'))
  const tampered = run()
  expect(tampered.exitCode).toBe(1)
  expect(tampered.stderr.toString()).toContain('checksum')
  expect(() => readFileSync(join(fixtureDir, 'uploads.log'))).toThrow()

  writeFileSync(join(fixtureDir, 'previous.apk'), apk)
  const conflict = run({ FIXTURE_DIGEST: 'sha256:' + 'f'.repeat(64) })
  expect(conflict.exitCode).toBe(1)
  expect(conflict.stderr.toString()).toContain('existing APK')
  expect(() => readFileSync(join(fixtureDir, 'uploads.log'))).toThrow()
  const different = run({ FIXTURE_DIGEST: 'sha256:' + sha256, FIXTURE_ASSET: apkName.replace(buildId, otherBuildId) })
  expect(different.exitCode).toBe(1)
  expect(() => readFileSync(join(fixtureDir, 'uploads.log'))).toThrow()
  for (const [key, value] of [
    ['apkanalyzer', 'com.example.wrong-app 17 0.1.0'],
    ['apkanalyzer', `${PRODUCT_IDENTITY.mobilePackage} 17 0.1.1`],
    ['apksigner', 'Signer #1 certificate DN: CN=Android Debug'],
    ['apksigner', 'Signer #1 certificate SHA-256 digest: bad'],
    ['apksigner', [1, 2].map(i => `Signer #${i} certificate SHA-256 digest: ${certificateSha256}`).join('\n')],
  ] as const) {
    const rejected = run({ [`FIXTURE_${key}`]: value })
    expect(rejected.exitCode, value).toBe(1)
    expect(() => readFileSync(join(fixtureDir, 'uploads.log'))).toThrow()
  }
  const carried = run()
  expect(carried.exitCode, carried.stderr.toString()).toBe(0)
  expect(carried.stdout.toString()).toContain('Unchanged since v1.0.0')
  expect(readFileSync(join(fixtureDir, 'uploads.log'), 'utf8')).toBe(`v1.1.0 ${apkName}\nv1.1.0 mobile-release-android.json\n`)
  expect(readFileSync(join(fixtureDir, `uploaded-${apkName}`))).toEqual(apk)
  const manifest = parseDelivery(JSON.parse(readFileSync(join(fixtureDir, 'uploaded-mobile-release-android.json'), 'utf8')), 'https://github.com/fixture/repo')
  expect(manifest).toMatchObject({ tag: 'v1.1.0', commit: head, fingerprint: releaseFingerprint, version: '0.1.0', buildId, asset: apkName, sha256 })
  expect(manifest).toMatchObject({
    packageName: PRODUCT_IDENTITY.mobilePackage, versionCode: 17, size: apk.byteLength,
    certificateSha256, downloadUrl: `https://github.com/fixture/repo/releases/download/v1.1.0/${apkName}`,
  })
  writeFileSync(join(fixtureDir, 'uploads.log'), '')
  const recovered = run({ FIXTURE_DIGEST: 'sha256:' + sha256 })
  expect(recovered.exitCode, recovered.stderr.toString()).toBe(0)
  expect(readFileSync(join(fixtureDir, 'uploads.log'), 'utf8')).toBe('v1.1.0 mobile-release-android.json\n')
})
