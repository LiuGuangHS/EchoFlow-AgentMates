#!/usr/bin/env bun
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { resolveSpecifier } from './pr/module-graph'
import { PRODUCT_IDENTITY } from '../src/utils/productIdentity.generated'
import { isAndroidUpdate, isApkAsset, type ApkMetadata } from '../mobile/src/core/androidUpdateManifest'

export const EAS_CLI_VERSION = '25.3.0'
export type Platform = 'ios' | 'android'
export type Delivery = Partial<ApkMetadata> & {
  schemaVersion: 1
  platform: Platform
  tag: string
  commit: string
  fingerprint: string
  version: string
  buildId: string
  deliveredAt: string
  destination: 'app-store-connect' | 'github-release'
  asset?: string
  sha256?: string
}
type ReleaseAsset = { id: number, name: string, digest?: string | null, state?: string, size?: number }
type Release = { id: number, tag_name: string, draft: boolean, prerelease: boolean, assets: ReleaseAsset[] }
type FrozenAsset = { name: string, state: 'uploaded', digest: string }
type FrozenInstallers = { tag_name: string, previous_release_sha: string, assets: FrozenAsset[] }
type Build = { id: string, status: string, platform: string, gitCommitHash: string, message?: string, appVersion: string, buildProfile: string, distribution: string, isForIosSimulator?: boolean, artifacts?: { buildUrl?: string, applicationArchiveUrl?: string } }
type Submission = { status: string, submittedBuild?: { id: string }, iosConfig?: { ascAppIdentifier: string } }
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const sha = /^[a-f0-9]{40}$/
const digest = /^[a-f0-9]{64}$/
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/

export function parseDelivery(value: unknown, repoUrl: string = PRODUCT_IDENTITY.repoUrl): Delivery {
  const item = value as Delivery
  if (!item || item.schemaVersion !== 1) throw new Error('Unsupported mobile delivery manifest schema; refusing to overwrite it')
  const hasMetadata = ['packageName', 'versionCode', 'certificateSha256', 'size', 'downloadUrl'].some(key => key in item)
  if (!['ios', 'android'].includes(item.platform) || !/^v\d+\.\d+\.\d+$/.test(item.tag)
    || !sha.test(item.commit) || !digest.test(item.fingerprint) || !semver.test(item.version)
    || !/^[a-f0-9-]{36}$/.test(item.buildId) || !Number.isFinite(Date.parse(item.deliveredAt))
    || item.destination !== (item.platform === 'ios' ? 'app-store-connect' : 'github-release')
    || (item.platform === 'android' && (!isApkAsset(item.asset) || !digest.test(item.sha256 ?? '')
      || (hasMetadata && !isAndroidUpdate(item, repoUrl))))) {
    throw new Error('Invalid mobile delivery manifest')
  }
  return item
}

/** Read the signed archive, since EAS assigns versionCode remotely at build time. */
export function describeApk(input: {
  summary: string, certificates: string, size: number, version: string, downloadUrl: string,
  previous?: Delivery, carry: boolean,
}): ApkMetadata {
  const [packageName, code, versionName, extra] = input.summary.trim().split(/\s+/)
  if (packageName !== PRODUCT_IDENTITY.mobilePackage || versionName !== input.version || extra !== undefined ||
      !code || !/^[1-9]\d*$/.test(code)) throw new Error('APK package or version does not match the mobile release')
  const versionCode = Number(code)
  if (/CN\s*=\s*Android Debug/i.test(input.certificates)) throw new Error('Refusing to distribute an APK signed with the default debug key')
  const signers = input.certificates.split(/\r?\n/).filter(line => /^Signer #\d+ certificate SHA-256 digest:/i.test(line))
  const certificateSha256 = signers[0]?.match(/^Signer #1 certificate SHA-256 digest:\s*([a-f0-9]{64})\s*$/i)?.[1]?.toLowerCase()
  if (signers.length !== 1 || !certificateSha256) throw new Error('Expected exactly one verified APK signing certificate')
  const previous = input.previous
  if (previous?.versionCode !== undefined) {
    if (previous.certificateSha256 !== certificateSha256) throw new Error('APK signing certificate changed')
    if (input.carry ? versionCode !== previous.versionCode || input.size !== previous.size : versionCode <= previous.versionCode) {
      throw new Error('APK versionCode or size conflicts with the previous delivery')
    }
  }
  return { packageName, versionCode, certificateSha256, size: input.size, downloadUrl: input.downloadUrl }
}

export function isBuildInput(path: string, dependencies: ReadonlySet<string> = new Set()) {
  // `mobile/ios` and `mobile/android` are generated; a local module's native sources are inputs.
  if (/(^|\/)(node_modules|\.expo|dist|artifacts)\//.test(path) || /^mobile\/(ios|android)\//.test(path)) return false
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(path) || /\.(md|mdx)$/.test(path)) return false
  if (path.startsWith('mobile/scripts/') || path.includes('/__tests__/') || path.includes('/__fixtures__/')) return false
  if (/(^|\/)(credentials\.json|google-services\.json|\.env(?:\..*)?)$/.test(path) || /\.(p8|p12|mobileprovision|jks|keystore)$/.test(path)) return false
  return path.startsWith('mobile/') || dependencies.has(path)
    || path === '.github/workflows/release-mobile.yml' || path === '.gitignore' || path === '.easignore'
    || path === 'scripts/pr/module-graph.ts'
    || (path.startsWith('scripts/mobile-release') && !path.endsWith('.test.ts'))
}

/** Git tree entries hash only committed production inputs, never a developer's local credentials. */
export function fingerprintInputs(
  tree: string,
  context: { platform: Platform, projectId: string, owner: string, ascAppId?: string, packageManager: string },
  readSource: (path: string) => string,
) {
  const treeEntries = tree.split('\0').filter(Boolean)
  const entryPath = (entry: string) => entry.slice(entry.indexOf('\t') + 1)
  const files = new Set(treeEntries.map(entryPath))
  const sourceFile = (path: string) => /\.[cm]?[jt]sx?$/.test(path)
  const queue = [...files].filter(path => path.startsWith('mobile/') && isBuildInput(path))
  const dependencies = new Set(queue)
  const parsers = { ts: new Bun.Transpiler({ loader: 'ts' }), tsx: new Bun.Transpiler({ loader: 'tsx' }) }
  for (let index = 0; index < queue.length; index++) {
    const path = queue[index]!
    if (!sourceFile(path)) continue
    const parser = /\.[jt]sx$/.test(path) ? parsers.tsx : parsers.ts
    // Parse syntax without executing app/config code; type-only imports do not affect a binary.
    for (const { path: specifier } of parser.scanImports(readSource(path))) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue
      // Include native/platform alternatives as well as the base module. The shared
      // resolver handles .js -> .ts, directory indexes, JSON and explicit assets.
      const suffix = specifier.match(/\.[cm]?[jt]sx?$/)?.[0] ?? ''
      const stem = suffix ? specifier.slice(0, -suffix.length) : specifier
      const targets = [specifier, `${stem}.${context.platform}${suffix}`, `${stem}.native${suffix}`,
        ...(!suffix ? [`${specifier}/index.${context.platform}`, `${specifier}/index.native`] : [])]
        .map(candidate => resolveSpecifier('/', path, candidate, files))
        .filter((target): target is string => target !== null)
      if (targets.length === 0) throw new Error(`Cannot resolve mobile build dependency: ${path} -> ${specifier}`)
      for (const target of targets) {
        if (dependencies.has(target)) continue
        dependencies.add(target)
        queue.push(target)
      }
    }
  }
  const entries = treeEntries.filter(entry => isBuildInput(entryPath(entry), dependencies)).sort()
  if (!entries.some(entry => entry.endsWith('\tmobile/app.json'))) throw new Error('Mobile app configuration missing from release commit')
  return createHash('sha256').update(JSON.stringify({ entries, ...context, easCli: EAS_CLI_VERSION })).digest('hex')
}

function compareVersions(a: string, b: string) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i]! - right[i]!
  return 0
}

export function planDelivery(input: { platform: Platform, tag: string, commit: string, fingerprint: string, version: string, deliveries: Delivery[] }) {
  if (!semver.test(input.version)) throw new Error('Mobile version must use x.y.z')
  const history = input.deliveries.filter(item => item.platform === input.platform)
  const current = history.find(item => item.tag === input.tag)
  if (current) {
    if (current.commit !== input.commit || current.fingerprint !== input.fingerprint) throw new Error('This release already delivered different mobile inputs; publish a new release')
    return { build: false, reason: 'This platform was already delivered for this release', previous: current }
  }
  const latest = history.sort((a, b) => Date.parse(b.deliveredAt) - Date.parse(a.deliveredAt))[0]
  if (latest && compareVersions(input.version, latest.version) < 0) throw new Error('Refusing to deliver an older mobile version')
  // An unchanged APK is still attached to this release, so the latest release always offers Android.
  if (latest?.fingerprint === input.fingerprint) return { build: false, carry: input.platform === 'android', reason: `Unchanged since ${latest.tag} (mobile ${latest.version})`, previous: latest }
  if (latest && compareVersions(input.version, latest.version) === 0) throw new Error('Mobile inputs changed without a mobile version bump. Update mobile/app.json and mobile/package.json before tagging')
  return { build: true, reason: latest ? 'Mobile production inputs changed' : 'First mobile delivery', previous: latest }
}

type Artifact = Partial<ApkMetadata> & { asset: string, sha256: string }
type DeliveryDetails = { buildId: string } & Partial<Artifact>

export async function deliverBuild(platform: Platform, build: Build, effects: {
  submit: (id: string) => Promise<void>
  uploadApk: (build: Build) => Promise<Artifact>
  record: (details: DeliveryDetails) => Promise<void>
}) {
  if (build.status !== 'FINISHED' || build.platform.toLowerCase() !== platform) throw new Error('Cannot deliver an unfinished or wrong-platform build')
  if (platform === 'ios') {
    await effects.submit(build.id)
    await effects.record({ buildId: build.id })
  } else {
    const artifact = await effects.uploadApk(build)
    await effects.record({ buildId: build.id, ...artifact })
  }
}

export async function carryForwardApk(previous: Delivery, effects: {
  download: (previous: Delivery) => Promise<{ path: string, sha256: string }>
  upload: (path: string) => Promise<void | ApkMetadata>
  record: (details: { buildId: string } & Artifact) => Promise<void>
}) {
  if (previous.platform !== 'android' || !previous.asset || !previous.sha256) throw new Error('Only a recorded Android APK can be attached to a later release')
  const apk = await effects.download(previous)
  if (apk.sha256 !== previous.sha256) throw new Error('Previously delivered APK no longer matches its recorded checksum')
  const metadata = await effects.upload(apk.path)
  await effects.record({ buildId: previous.buildId, asset: previous.asset, sha256: apk.sha256, ...metadata })
}

export function buildMessage(platform: Platform, fingerprint: string) {
  return `agentmates-release:${platform}:${fingerprint}`
}

function matchesApkBuild(asset: string, version: string, buildId: string) {
  const prefixes = [PRODUCT_IDENTITY.mobileArtifactPrefix, ...PRODUCT_IDENTITY.legacyMobileArtifactPrefixes]
  return typeof buildId === 'string' && uuid.test(buildId) &&
    prefixes.some(prefix => asset === `${prefix}-${version}-${buildId}.apk`)
}

type BuildInput = Pick<Delivery, 'platform' | 'commit' | 'fingerprint' | 'version'> & {
  requireSettled?: boolean
  publishedApk?: string
}

export function selectReusableBuild(builds: Build[], input: BuildInput) {
  const candidates = builds.filter(build => build.platform.toLowerCase() === input.platform && build.gitCommitHash === input.commit
    && build.message === buildMessage(input.platform, input.fingerprint))
  const matching = candidates.filter(build => build.appVersion === input.version
    && build.buildProfile === 'production' && build.distribution === 'STORE' && !build.isForIosSimulator)
  const finished = matching.find(build => build.status === 'FINISHED' &&
    (!input.publishedApk || matchesApkBuild(input.publishedApk, input.version, build.id)))
  if (finished && !input.requireSettled) return finished
  const attempts = input.requireSettled ? candidates : matching
  if (attempts.some(build => !['FINISHED', 'ERRORED', 'CANCELED'].includes(build.status))) {
    if (input.requireSettled) throw new Error('An identical EAS build is still running or has an unknown status. Check the original build before retrying')
    throw new Error('An identical EAS build is still running. Retry after it completes; no duplicate build was started')
  }
  return finished
}

export async function findReusableBuild(
  input: BuildInput,
  readPage: (offset: number, limit: number) => Promise<Build[]>,
) {
  const builds: Build[] = []
  const limit = 50
  for (let offset = 0; ; offset += limit) {
    const page = await readPage(offset, limit)
    if (!Array.isArray(page)) throw new Error('Unexpected EAS build list response')
    builds.push(...page)
    if (page.length < limit) break
  }
  // Inspect the entire history before deciding to spend quota: a successful or
  // running retry may be older than the first page of builds for this commit.
  return selectReusableBuild(builds, input)
}

export function submissionAlreadyFinished(submissions: Submission[], buildId: string, ascAppId: string) {
  const matching = submissions.filter(item => item.submittedBuild?.id === buildId && item.iosConfig?.ascAppIdentifier === ascAppId)
  if (matching.some(item => item.status === 'FINISHED')) return true
  if (matching.some(item => !['ERRORED', 'CANCELED'].includes(item.status))) throw new Error('This iOS build has an active submission; retry after it completes')
  return false
}

function positiveId(name: string) {
  const value = process.env[name] ?? ''
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`Expected a positive ${name}`)
  return Number(value)
}

function androidStage(repo: string, platform: Platform, tag: string, commit: string) {
  const { GITHUB_SHA, GITHUB_WORKFLOW_REF, GITHUB_REF, GITHUB_EVENT_NAME, RELEASE_SHA, FREE_ONLY, RUNNER_TEMP } = process.env
  if (platform !== 'android' || GITHUB_EVENT_NAME !== 'workflow_dispatch' || GITHUB_REF !== 'refs/heads/main'
    || GITHUB_WORKFLOW_REF !== `${repo}/.github/workflows/release-please.yml@refs/heads/main`
    || !sha.test(commit) || GITHUB_SHA !== commit || RELEASE_SHA !== commit || FREE_ONLY !== 'true'
    || !RUNNER_TEMP || !isAbsolute(RUNNER_TEMP) || !semver.test(tag.slice(1))) {
    throw new Error('Android staging requires the free-only Release Please dispatch on main at the exact release commit')
  }
  const candidate = {
    tag, release_sha: commit, workflow_sha: GITHUB_SHA, release_id: positiveId('RELEASE_ID'),
    run_id: positiveId('GITHUB_RUN_ID'), run_attempt: positiveId('GITHUB_RUN_ATTEMPT'),
  }
  const frozen: FrozenInstallers & Pick<Release, 'id' | 'draft' | 'prerelease'> & {
    candidate_sha: string, candidate_version: string, candidate_draft_id: number,
    android_manifest_sha256: string, run_id: number,
  } = JSON.parse(process.env.PREVIOUS_RELEASE ?? 'null')
  if (!frozen || !Number.isSafeInteger(frozen.id) || frozen.id <= 0 || frozen.id === candidate.release_id
    || frozen.candidate_draft_id !== candidate.release_id
    || typeof frozen.android_manifest_sha256 !== 'string' || !digest.test(frozen.android_manifest_sha256)
    || frozen.candidate_sha !== commit || frozen.candidate_version !== tag.slice(1) || frozen.run_id !== candidate.run_id
    || frozen.draft !== false || frozen.prerelease !== false || typeof frozen.previous_release_sha !== 'string' || !sha.test(frozen.previous_release_sha)
    || !Array.isArray(frozen.assets) || frozen.assets.length !== 6 || new Set(frozen.assets.map(file => file.name)).size !== 6) {
    throw new Error('Frozen previous release does not match this candidate and run')
  }
  return { candidate, frozen, outputDir: resolve(RUNNER_TEMP, 'mobile-release-android') }
}

// Same-tag repairs can come from a later commit. Check the live bytes and the
// peeled tag independently, without treating the tag as the installer build SHA.
export async function verifyPreviousRelease(frozen: FrozenInstallers,
  assets: Pick<ReleaseAsset, 'name' | 'state' | 'digest'>[], paired: FrozenAsset[] = []) {
  for (const expected of [...frozen.assets, ...paired]) {
    const matches = assets.filter(file => file.name === expected.name)
    if (!expected.name || expected.state !== 'uploaded' || !/^sha256:[0-9a-f]{64}$/.test(expected.digest)
      || matches.length !== 1 || matches[0]!.state !== 'uploaded' || matches[0]!.digest !== expected.digest) {
      throw new Error('Previous asset changed: ' + expected.name)
    }
  }
  const readTarget = async (path: string) => {
    const output = await command(['gh', 'api', `repos/${process.env.GITHUB_REPOSITORY}/git/${path}`], process.cwd())
    const target = JSON.parse(output)?.object
    if (typeof target?.sha !== 'string' || !sha.test(target.sha)) throw new Error('Invalid previous release tag target')
    return target
  }
  let target = await readTarget('ref/tags/' + frozen.tag_name)
  for (let depth = 0; target.type === 'tag' && depth < 10; depth++) {
    target = await readTarget('tags/' + target.sha)
  }
  if (target.type !== 'commit' || target.sha !== frozen.previous_release_sha) {
    throw new Error('Previous release tag moved: ' + frozen.tag_name)
  }
}

function uploadedAsset(release: Release, name: string) {
  const matches = release.assets.filter(asset => asset.name === name)
  const asset = matches[0]
  if (matches.length !== 1 || !asset || asset.state !== 'uploaded' || !Number.isSafeInteger(asset.id) || asset.id <= 0) {
    throw new Error(`Expected one uploaded ${name} on ${release.tag_name}`)
  }
  return asset
}

function verifyExistingApk(release: Release, expected: Pick<Delivery, 'asset' | 'sha256' | 'size'>, manifestId?: number) {
  if (!expected.asset || !expected.sha256 || !digest.test(expected.sha256)) throw new Error('Missing Android APK identity')
  const apk = uploadedAsset(release, expected.asset)
  // Older schema 1 records only carry the APK name and SHA-256.
  if (apk.id === manifestId || apk.digest !== 'sha256:' + expected.sha256 ||
    !Number.isSafeInteger(apk.size) || (apk.size ?? 0) <= 0 ||
    (expected.size !== undefined && apk.size !== expected.size)) {
    throw new Error(`The existing APK on ${release.tag_name} does not match the expected digest or size`)
  }
  return apk
}

function verifyAndroidPair(releases: Release[], manifestId: number, body: string, delivery: Delivery) {
  const manifestSha256 = createHash('sha256').update(body).digest('hex')
  let original: ReleaseAsset | undefined
  for (const release of releases) {
    const manifest = uploadedAsset(release, 'mobile-release-android.json')
    if (manifest.id !== manifestId || manifest.digest !== 'sha256:' + manifestSha256 || manifest.size !== Buffer.byteLength(body)) {
      throw new Error(`Android manifest on ${release.tag_name} does not match its GitHub ID, digest or size`)
    }
    const apk = verifyExistingApk(release, delivery, manifest.id)
    if (original && (apk.id !== original.id || apk.size !== original.size)) throw new Error('Published Android APK changed during retry')
    original = apk
  }
  return manifestSha256
}

async function previousAndroidDelivery(releases: Release[], stage: ReturnType<typeof androidStage>,
  repoUrl: string, readManifest: (id: number) => Promise<string>) {
  const { candidate, frozen } = stage
  if (releases.some(release => !release.draft && (release.tag_name === candidate.tag || release.id === candidate.release_id))) {
    throw new Error('Android staging refuses an already published release')
  }
  const stable = releases.filter(release => release.draft === false && release.prerelease === false
    && release.tag_name.startsWith('v') && semver.test(release.tag_name.slice(1)))
    .sort((left, right) => compareVersions(right.tag_name.slice(1), left.tag_name.slice(1)))
  const previous = stable[0]
  if (!previous || previous.tag_name !== frozen.tag_name || previous.id !== frozen.id
    || stable[1]?.tag_name === previous.tag_name || compareVersions(candidate.tag.slice(1), previous.tag_name.slice(1)) <= 0) {
    throw new Error('Frozen release must be the latest public stable release before the candidate')
  }
  await verifyPreviousRelease(frozen, previous.assets)
  const manifest = uploadedAsset(previous, 'mobile-release-android.json')
  if (manifest.digest !== 'sha256:' + frozen.android_manifest_sha256) {
    throw new Error('Previous Android manifest changed after the release was frozen')
  }
  const body = await readManifest(manifest.id)
  const delivery = parseDelivery(JSON.parse(body), repoUrl)
  if (!isAndroidUpdate(delivery, repoUrl) || delivery.tag !== previous.tag_name || delivery.commit !== frozen.previous_release_sha
    || typeof delivery.fingerprint !== 'string' || typeof delivery.deliveredAt !== 'string'
    || !matchesApkBuild(delivery.asset, delivery.version, delivery.buildId)) {
    throw new Error('Expected a complete paired Android delivery for the frozen previous release')
  }
  const manifestSha256 = verifyAndroidPair([previous], manifest.id, body, delivery)
  return { ...delivery, manifestSha256 }
}

async function command(args: string[], cwd: string, stream = false) {
  const child = Bun.spawn(args, {
    cwd,
    stdout: stream ? 'inherit' : 'pipe',
    stderr: stream ? 'inherit' : 'pipe',
    env: { ...process.env, CI: '1', EXPO_NO_DOTENV: '1' },
  })
  const [output, errorOutput] = stream ? ['', ''] as const : await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  if (await child.exited !== 0) {
    const details = [output, errorOutput].map(value => value.trim()).filter(Boolean).join('\n')
    throw new Error(`${args[0]} ${args[1]} failed${details ? `: ${details}` : ''}`)
  }
  return output
}

// A tag lookup and a paginated history can straddle an edit or a replacement.
// A partial upload has no manifest yet. Both views must still describe the
// same uploaded bytes before the planner can try to complete that delivery.
function verifyPartialAndroidUpload(target: Release, listed: Release) {
  const names = new Set([...target.assets, ...listed.assets].map(asset => asset.name).filter(isApkAsset))
  if (names.size > 1) throw new Error('Multiple published APKs without an Android manifest. Check the original upload')
  const [asset] = names
  if (!asset) return
  const apk = uploadedAsset(target, asset)
  const expected = { asset, sha256: apk.digest?.slice('sha256:'.length), size: apk.size }
  verifyExistingApk(target, expected)
  const copy = verifyExistingApk(listed, expected)
  if (copy.id !== apk.id) throw new Error('Published Android APK changed during retry')
  return asset
}

async function readReleaseHistory(repo: string, platform: Platform, tag?: string) {
  const gh = (...args: string[]) => command(['gh', 'api', ...args], process.cwd())
  const readManifest = (id: number) => gh('-H', 'Accept: application/octet-stream', `repos/${repo}/releases/assets/${id}`)
  let target: Release | undefined
  if (tag) {
    const published: Release = JSON.parse(await gh(`repos/${repo}/releases/tags/${tag}`))
    if (published.draft !== false || published.prerelease !== false || published.tag_name !== tag) {
      throw new Error('Mobile delivery requires an existing published stable GitHub Release')
    }
    target = published
  }
  const releases: Release[] = JSON.parse(await gh('--paginate', '--slurp', `repos/${repo}/releases?per_page=100`)).flat()
  const androidTargets: Release[] = []
  let current: Delivery | undefined
  let publishedApk: string | undefined
  if (target && platform === 'android') {
    const matches = releases.filter(item => item.tag_name === tag || item.id === target.id)
    const listed = matches[0]
    if (!Number.isSafeInteger(target.id) || target.id <= 0 || matches.length !== 1 ||
      !listed || listed.id !== target.id || listed.tag_name !== tag ||
      listed.draft !== false || listed.prerelease !== false) {
      throw new Error('Published Android release changed during retry')
    }
    androidTargets.push(target, listed)
    const manifestName = 'mobile-release-android.json'
    if (androidTargets.some(item => item.assets.some(asset => asset.name === manifestName))) {
      const manifest = uploadedAsset(target, manifestName)
      const body = await readManifest(manifest.id)
      current = parseDelivery(JSON.parse(body), `https://github.com/${repo}`)
      if (current.tag !== tag || current.platform !== platform) throw new Error('Mobile delivery manifest does not match its release')
      verifyAndroidPair(androidTargets, manifest.id, body, current)
    } else {
      publishedApk = verifyPartialAndroidUpload(target, listed)
    }
  }
  return { target, releases, readManifest, androidTargets, current, publishedApk }
}

// The workflow may be newer than the published tag. Only verify its assets
// here. The original planner owns the tag's fingerprint, build and delivery.
export async function verifyPublishedAndroid() {
  const tag = process.env.MOBILE_RELEASE_TAG ?? ''
  const repo = process.env.GITHUB_REPOSITORY ?? ''
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Invalid Android release target')
  await readReleaseHistory(repo, 'android', tag)
}

async function main() {
  const root = resolve(import.meta.dir, '..')
  const mobile = resolve(root, 'mobile')
  const tag = process.env.MOBILE_RELEASE_TAG ?? ''
  const platform = process.env.MOBILE_RELEASE_PLATFORM as Platform
  const repo = process.env.GITHUB_REPOSITORY ?? ''
  const repoUrl = `https://github.com/${repo}`
  const [option, ...extra] = process.argv.slice(2)
  if (extra.length || (option !== undefined && option !== '--dry-run' && option !== '--stage-android')) {
    throw new Error('Expected either --dry-run or --stage-android as a standalone option')
  }
  const dryRun = option === '--dry-run'
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || !['ios', 'android'].includes(platform) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Expected explicit release tag, platform and GITHUB_REPOSITORY')
  if (!dryRun && process.env.GITHUB_ACTIONS !== 'true') throw new Error('Delivery runs only in GitHub Actions; use --dry-run for read-only planning')
  const gh = (...args: string[]) => command(['gh', ...args], root)
  const eas = (...args: string[]) => command(['bunx', `eas-cli@${EAS_CLI_VERSION}`, ...args], mobile)
  const revision = async (ref: string) => (await command(['git', 'rev-parse', ref], root)).trim()
  const commit = await revision(`refs/tags/${tag}^{commit}`)
  if (commit !== await revision('HEAD')) throw new Error('Checkout must match the exact release tag commit')
  const request = option === '--stage-android' ? androidStage(repo, platform, tag, commit) : undefined
  const { target, releases, readManifest, androidTargets, current, publishedApk } = await readReleaseHistory(repo, platform, request ? undefined : tag)
  const projectId = process.env.EXPO_PROJECT_ID ?? ''
  const owner = process.env.EXPO_OWNER ?? ''
  const ascAppId = platform === 'ios' ? process.env.ASC_APP_ID : undefined
  if (!/^[a-f0-9-]{36}$/.test(projectId) || !/^[\w-]+$/.test(owner)) throw new Error('Configure EXPO_PROJECT_ID and EXPO_OWNER repository variables')
  if (platform === 'ios' && !/^\d+$/.test(ascAppId ?? '')) throw new Error('Configure ASC_APP_ID repository variable for iOS')
  const config = JSON.parse(readFileSync(resolve(mobile, 'app.json'), 'utf8'))
  const pkg = JSON.parse(readFileSync(resolve(mobile, 'package.json'), 'utf8'))
  const version = config.expo.version
  if (pkg.version !== version) throw new Error('mobile/package.json and mobile/app.json versions differ')
  const tree = (await command(['git', 'ls-tree', '-r', '-z', commit], root)).trim()
  const fingerprint = fingerprintInputs(tree, { platform, projectId, owner, ascAppId, packageManager: JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).packageManager }, path => readFileSync(resolve(root, path), 'utf8'))
  const manifestName = `mobile-release-${platform}.json`
  const stage = request && { ...request, previous: await previousAndroidDelivery(releases, request, repoUrl, readManifest) }
  const deliveries: Delivery[] = stage ? [stage.previous] : []
  if (current) deliveries.push(current)
  if (target) {
    const published = releases.filter(item => !item.draft && !item.prerelease)
    for (const release of published) {
      if (platform === 'android' && release.tag_name === tag) continue
      const asset = release.assets.find(item => item.name === manifestName)
      if (!asset) continue
      const delivery = parseDelivery(JSON.parse(await readManifest(asset.id)), repoUrl)
      if (delivery.platform !== platform || delivery.tag !== release.tag_name) throw new Error('Mobile delivery manifest does not match its release')
      if (platform === 'android' && !release.assets.some(item => item.name === delivery.asset)) throw new Error('Previously delivered APK is missing; restore it before releasing')
      deliveries.push(delivery)
    }
  }
  const plan = planDelivery({ platform, tag, commit, fingerprint, version, deliveries })
  if (stage && !plan.build) throw new Error('Android staging requires a new mobile version and build inputs')
  if (publishedApk && plan.carry && publishedApk !== plan.previous?.asset) {
    throw new Error('The published APK does not match the previous delivery. Check the original upload')
  }
  const reason = publishedApk ? 'Verify the published APK and upload only the missing Android manifest' : plan.reason
  console.log(`${platform}: ${reason}`)
  if (!stage && process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Mobile ${platform}\n\n${reason}. Mobile version: ${version}.\n`)
  if (dryRun || (!plan.build && !plan.carry)) return
  const outputDir = stage?.outputDir ?? resolve(process.env.RUNNER_TEMP ?? root, `mobile-release-${platform}`)
  if (!stage) mkdirSync(outputDir, { recursive: true })
  const record = async (details: DeliveryDetails) => {
    const delivery: Delivery = { schemaVersion: 1, platform, tag, commit, fingerprint, version, ...details, deliveredAt: new Date().toISOString(), destination: platform === 'ios' ? 'app-store-connect' : 'github-release' }
    parseDelivery(delivery, repoUrl)
    if (platform === 'android' && !isAndroidUpdate(delivery, repoUrl)) throw new Error('Missing Android update metadata')
    const path = resolve(outputDir, manifestName)
    writeFileSync(path, JSON.stringify(delivery, null, 2) + '\n')
    if (stage) {
      const { tag, version: previousVersion, versionCode, certificateSha256, sha256, asset, manifestSha256 } = stage.previous
      const receipt = {
        ...stage.candidate, fingerprint, version,
        previous: { release_id: stage.frozen.id, tag, version: previousVersion, versionCode, certificateSha256, sha256, asset, manifestSha256 },
      }
      writeFileSync(resolve(outputDir, 'android-build.json'), JSON.stringify(receipt, null, 2) + '\n')
      return
    }
    await gh('release', 'upload', tag, path, ...(platform === 'ios' ? ['--clobber'] : []), '--repo', repo)
    console.log(`${platform}: delivered mobile ${version}, EAS build ${details.buildId}`)
  }
  const uploadVerifiedApk = async (path: string, asset: string, sha256: string) => {
    const entries = (await command(['unzip', '-Z1', path], root)).split('\n')
    if (!entries.includes('AndroidManifest.xml')) throw new Error('Expected an installable APK, not an Android App Bundle')
    const certificates = await command(['apksigner', 'verify', '--print-certs', path], root)
    const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
    const analyzer = Bun.which('apkanalyzer') ?? (sdk && resolve(sdk, 'cmdline-tools/latest/bin/apkanalyzer'))
    if (!analyzer) throw new Error('Android SDK command-line tools (apkanalyzer) required for APK metadata')
    const summary = await command([analyzer, 'apk', 'summary', path], root)
    const metadata = describeApk({
      summary, certificates, size: statSync(path).size, version,
      downloadUrl: `${repoUrl}/releases/download/${tag}/${asset}`,
      previous: plan.previous, carry: !plan.build,
    })
    const candidate = { schemaVersion: 1, platform, destination: 'github-release', tag, version, asset, sha256, ...metadata }
    if (!isAndroidUpdate(candidate, repoUrl)) throw new Error('Invalid Android update metadata')
    if (!target) return metadata
    // Once the APK is public, only the missing manifest may be uploaded.
    if (publishedApk) {
      for (const release of androidTargets) verifyExistingApk(release, { asset, sha256, size: metadata.size })
    } else {
      await gh('release', 'upload', tag, path, '--repo', repo)
    }
    return metadata
  }
  if (!plan.build) {
    await carryForwardApk(plan.previous!, {
      download: async previous => {
        await gh('release', 'download', previous.tag, '--pattern', previous.asset!, '--dir', outputDir, '--clobber', '--repo', repo)
        const path = resolve(outputDir, previous.asset!)
        return { path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }
      },
      upload: path => uploadVerifiedApk(path, plan.previous!.asset!, plan.previous!.sha256!),
      record,
    })
    return
  }
  if (!process.env.EXPO_TOKEN) throw new Error('Configure EXPO_TOKEN before building')
  const easPath = resolve(mobile, 'eas.json')
  const originalEas = readFileSync(easPath, 'utf8')
  const easConfig = JSON.parse(originalEas)
  if (easConfig.cli?.appVersionSource !== 'remote' || !easConfig.build?.production?.autoIncrement) throw new Error('Production builds must use remote auto-incrementing build versions')
  const production = easConfig.build.production
  if (stage && (config.expo.android?.package !== PRODUCT_IDENTITY.mobilePackage || process.env.ECHOFLOW_MOBILE_RUNTIME_DIR
    || production.env?.ECHOFLOW_MOBILE_RUNTIME_DIR || production.android?.env?.ECHOFLOW_MOBILE_RUNTIME_DIR
    || production.android?.buildType !== 'apk' || (production.android.autoIncrement ?? production.autoIncrement) !== true
    || (production.android.distribution ?? production.distribution ?? 'store') !== 'store')) {
    throw new Error('Android staging requires the paired app and production APK profile with remote auto-increment')
  }
  production.env = { ...production.env, EXPO_PROJECT_ID: projectId, EXPO_OWNER: owner }
  if (platform === 'ios') {
    easConfig.submit ??= {}
    easConfig.submit.production ??= {}
    easConfig.submit.production.ios = { ...easConfig.submit.production.ios, ascAppId }
  }
  if (stage) mkdirSync(outputDir)
  try {
    writeFileSync(easPath, JSON.stringify(easConfig, null, 2) + '\n')
    const input = { platform, commit, fingerprint, version, requireSettled: Boolean(stage), publishedApk }
    const lookup = () => findReusableBuild(input, async (offset, limit) => JSON.parse(await eas(
      'build:list', '--platform', platform, '--build-profile', 'production', '--git-commit-hash', commit,
      '--offset', String(offset), '--limit', String(limit), '--json', '--non-interactive',
    )))
    let build = await lookup()
    if (!build) {
      if (publishedApk) throw new Error('No matching finished EAS build for the published APK. Check the original build before retrying')
      if (stage && stage.candidate.run_attempt > 1) {
        throw new Error('No matching finished EAS build on this retry. Check the original build before retrying')
      }
      let result: Build[] | undefined
      try {
        const reply = JSON.parse(await eas('build', '--platform', platform, '--profile', 'production',
          '--message', buildMessage(platform, fingerprint), '--freeze-credentials', '--wait', '--json', '--non-interactive'))
        if (stage && (!Array.isArray(reply) || !reply.length
          || reply.some(item => typeof item?.platform !== 'string' || !item.gitCommitHash || !item.message))) {
          throw new Error('Unexpected EAS build response')
        }
        result = reply
      } catch (error) {
        if (!stage) throw error
        build = await lookup()
        if (!build) throw new Error('Unconfirmed EAS build result. Check the original build before retrying')
      }
      if (result) build = selectReusableBuild(result, input)
      if (!build) throw new Error('EAS did not return a successful build for the release inputs')
    }
    await deliverBuild(platform, build, {
      submit: async id => {
        // Recover an upload that succeeded before the GitHub manifest could be saved.
        const submissions: Submission[] = []
        for (let offset = 0; ; offset += 50) {
          const page: Submission[] = JSON.parse(await eas('submit:list', '--platform', 'ios', '--offset', String(offset), '--limit', '50', '--json', '--non-interactive'))
          submissions.push(...page)
          if (page.length < 50) break
        }
        if (submissionAlreadyFinished(submissions, id, ascAppId!)) return
        await command(['bunx', `eas-cli@${EAS_CLI_VERSION}`, 'submit', '--platform', 'ios', '--profile', 'production', '--id', id, '--wait', '--non-interactive'], mobile, true)
      },
      uploadApk: async finished => {
        if (stage && (typeof finished.id !== 'string' || !uuid.test(finished.id) || finished.id === stage.previous.buildId)) {
          throw new Error('Expected a new Android build ID')
        }
        const url = finished.artifacts?.applicationArchiveUrl ?? finished.artifacts?.buildUrl
        if (!url || new URL(url).protocol !== 'https:') throw new Error('Missing secure EAS artifact URL')
        const response = await fetch(url)
        if (!response.ok) throw new Error(`APK download failed: ${response.status}`)
        const bytes = new Uint8Array(await response.arrayBuffer())
        if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error('EAS artifact is not an APK archive')
        const asset = publishedApk ?? `${PRODUCT_IDENTITY.mobileArtifactPrefix}-${version}-${finished.id}.apk`
        const path = resolve(outputDir, asset)
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        if (stage?.previous.sha256 === sha256) throw new Error('Refusing to stage the previous APK as a new build')
        writeFileSync(path, bytes)
        return { asset, sha256, ...await uploadVerifiedApk(path, asset, sha256) }
      },
      record,
    })
  } catch (error) {
    if (stage) rmSync(outputDir, { recursive: true, force: true })
    throw error
  } finally {
    writeFileSync(easPath, originalEas)
  }
}

if (import.meta.main) main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1 })
