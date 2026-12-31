import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { parse } from 'yaml'
import { z } from 'zod/v4'
import { verifyMacosBlockmap as verifyBuilderBlockmap } from '../../scripts/macos-blockmap'
import { readBlockmap } from '../../scripts/refresh-windows-update-metadata'
import { upgradePackages } from '../../scripts/quality-gate/package-smoke/previous'
import { isSupportedPrevious } from '../../scripts/quality-gate/package-smoke/upgrade'
import { validateWindowsInventory } from '../../src/server/migrationInventoryWindows'
import { resolveUpdateFeedConfig } from '../electron/services/updateFeed'
import { PRODUCT_IDENTITY, PRODUCT_REPO_URL } from '../src/lib/productIdentity.generated'

const version = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
const sha = z.string().regex(/^[0-9a-f]{40}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/i).toLowerCase()
const positive = z.number().int().positive()
const assets = z.array(z.object({
  name: z.string().min(1), state: z.literal('uploaded'), digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
}))
const previousRelease = z.object({
  tag_name: z.string(), draft: z.literal(false), prerelease: z.literal(false), assets,
})
const frozenRelease = previousRelease.extend({
  id: positive, previous_release_sha: sha, candidate_sha: sha, candidate_version: version, run_id: positive,
  candidate_draft_id: positive.optional(), android_manifest_sha256: digest.optional(),
}).refine(frozen => frozen.candidate_draft_id !== frozen.id,
  { path: ['candidate_draft_id'], message: 'Candidate draft cannot be the previous release' })
const comparison = z.strictObject({
  coverage_base_sha: sha, previous_release_sha: sha, candidate_sha: sha,
})
const options = z.object({
  bundle: z.string().min(1), version, sha, macos: z.enum(['signed', 'unsigned']),
  phase: z.enum(['artifacts', 'windows-inputs', 'smoke', 'candidate', 'published']), previous: version.optional(),
  arch: z.enum(['x64', 'arm64']).optional(),
})
export const releaseIdentity = z.object({
  tag: z.string(), release_sha: sha, workflow_sha: sha, release_id: positive, run_id: positive, run_attempt: positive,
})
// Matrix staging supplies the run before the desktop receipt is issued.
const smokeCandidate = releaseIdentity.partial({ tag: true, workflow_sha: true, release_id: true })
export const desktopReleaseReceipt = releaseIdentity.extend({
  schema_version: z.literal(1).optional(), comparison: comparison.optional(),
  metadata: z.object({ name: z.string(), body: z.string().min(1), prerelease: z.literal(false) }),
  assets,
}).refine(candidate => candidate.schema_version === undefined
  ? candidate.comparison === undefined
  : candidate.comparison?.candidate_sha === candidate.release_sha,
{ path: ['comparison'], message: 'Expected the candidate comparison from the release receipt' })
const metadata = z.object({
  version, path: z.string(), sha512: z.string(),
  files: z.array(z.object({ url: z.string(), sha512: z.string(), size: positive })).nonempty(),
})
const snapshot = z.object({
  settings: digest, providers: digest, sessions: digest, skills: digest, agents: digest, memory: digest,
  pets: digest, customRoot: digest, attachments: digest, subagents: digest, tasks: digest,
}).strict()
const packageEvidence = z.object({
  schemaVersion: z.literal(1), status: z.literal('passed'), target: z.string(), nativeArch: z.string(), releaseSha: sha,
  installerSha256: digest, previousSha256: digest, previousVersion: version,
  upgradedVersion: version, relaunchVersion: version,
})
const reopenedSession = {
  sessionId: z.uuid(), messageId: z.uuid(), sessionReopened: z.literal(true), contentVerified: z.literal(true),
}
const previousSource = z.object({ name: z.string(), version, sha256: digest })
const upgradeSmoke = packageEvidence.extend({
  runId: positive, runAttempt: positive, ...reopenedSession,
  previousReportedVersion: z.string().optional(), source: previousSource.optional(),
})
const evidence = packageEvidence.extend({
  freshVersion: version,
  before: snapshot, after: snapshot, relaunched: snapshot, recovered: snapshot,
  interrupted: z.literal(true), retryVersion: version,
  feed: z.object({
    metadataUrl: z.string(), metadataSha256: digest, downloadUrl: z.string(),
    downloadedSha256: digest, restartedVersion: version,
  }).optional(),
})
const passed = z.object({ status: z.literal('passed') })
const smoke = z.object({
  schemaVersion: z.literal(1), status: z.literal('passed'), failure: z.literal(''), cleanupFailure: z.literal(''),
  checks: z.object({
    'installer-identity': passed.extend({ target: z.string(), version, arch: z.string(), installer: z.string(), sha256: digest }),
    'packaged-smoke': passed, 'packaged-recovery': passed, 'legacy-profile-refusal': passed,
    'packaged-profile-no-clr': passed, cleanup: passed,
    'previous-version-upgrade': packageEvidence.extend({
      releaseSha: sha.nullish(), previousReportedVersion: z.string().optional(),
      launches: z.literal(2), sentinelSha256: digest, standardUser: z.literal(true),
      ...reopenedSession, transcriptSha256: digest,
      source: previousSource,
    }),
  }),
})
const inventory = z.object({
  releaseSha: sha, inspectorPid: positive,
  request: z.object({
    version: z.literal(1), roots: z.array(z.string().min(1).max(32768)).min(1).max(64),
    ownedPids: z.array(positive).nonempty(), ownerPatterns: z.array(z.string()).max(8),
  }),
  receipt: z.object({}).passthrough(),
})

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message)
}

function read<T>(directory: string, name: string, schema: z.ZodType<T>) {
  const path = join(directory, name)
  const stat = lstatSync(path)
  check(stat.isFile() && stat.size <= 10 * 1024 * 1024, 'Invalid evidence file ' + name)
  const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  const result = schema.safeParse(name.endsWith('.yml') ? parse(text) : JSON.parse(text))
  if (!result.success) throw Error(path + ': invalid ' + result.error.issues[0]!.path.join('.'))
  return result.data
}

function indexAssets(entries: z.infer<typeof assets>) {
  const hashes = new Map(entries.map(item => [item.name, item.digest.slice(7)]))
  check(hashes.size === entries.length, 'Duplicate release receipt asset')
  return hashes
}

async function verifyDirectory(directory: string, expected: string[], hashes?: Map<string, string>) {
  check(lstatSync(directory).isDirectory(), 'Expected a flat asset directory')
  check(isDeepStrictEqual(readdirSync(directory).sort(), [...expected].sort()), 'Unexpected or missing files in ' + directory)
  const verified = new Map<string, { size: number; sha512: string; sha256: string }>()
  for (const name of expected) {
    const file = join(directory, name)
    const stat = lstatSync(file)
    check(stat.isFile() && stat.size > 0, 'Invalid release asset ' + name)
    const sha256 = createHash('sha256')
    const sha512 = createHash('sha512')
    for await (const bytes of createReadStream(file)) {
      sha256.update(bytes)
      sha512.update(bytes)
    }
    const digest = sha256.digest('hex')
    if (hashes) check(digest === hashes.get(name), 'SHA-256 mismatch for ' + name)
    verified.set(name, { size: stat.size, sha512: sha512.digest('base64'), sha256: digest })
  }
  return verified
}

function targets(signed: boolean) {
  return (['x64', 'arm64'] as const).flatMap(arch => {
    const windows = 'win-' + arch + '.exe'
    const mac = 'mac-' + arch
    const linux = 'linux-' + (arch === 'x64' ? 'x86_64' : 'arm64') + '.AppImage'
    return [
      { target: 'windows-' + arch, arch, installer: windows, update: windows, channel: 'latest.yml', extras: [] },
      { target: 'macos-' + arch, arch, installer: mac + '.dmg', update: mac + '.zip', channel: signed ? 'latest-mac.yml' : null, extras: [mac + '.dmg'] },
      { target: 'linux-' + arch, arch, installer: linux, update: linux, channel: arch === 'x64' ? 'latest-linux.yml' : 'latest-linux-arm64.yml',
        extras: arch === 'x64' ? ['linux-amd64.deb', 'linux-x86_64.rpm'] : ['linux-arm64.deb', 'linux-aarch64.rpm'] },
    ]
  })
}

function previousPrefix(previous: string) {
  return (previous === '0.7.7' ? 'EchoFlow-Code-' : 'EchoFlow-AgentMates-') + previous + '-'
}

function matchesPreviousVersion(previous: string, reported: string) {
  return reported === previous || (previous === '0.7.7' && reported === '999.0.0-local')
}

function previousInstallers(release: z.infer<typeof previousRelease>, previous: string, matrix: ReturnType<typeof targets>) {
  check(release.tag_name === 'v' + previous, 'Previous release tag mismatch')
  const older = indexAssets(release.assets)
  const oldPrefix = previousPrefix(previous)
  for (const { target, arch, installer } of matrix) {
    if (previous === '0.7.7') {
      const platform = target.startsWith('windows-') ? 'win32' : target.startsWith('macos-') ? 'darwin' : 'linux'
      const original = upgradePackages(platform, arch)
      check(older.get(original.previous) === original.sha256, 'Original installer digest mismatch for ' + target)
    }
    check(older.has(oldPrefix + installer), 'Missing previous installer ' + oldPrefix + installer)
  }
  return { older, oldPrefix }
}

// Select the release before looking at assets. A broken latest receipt must fail the run.
function selectPreviousRelease(input: unknown, candidate: string, draftId?: number) {
  const releases = z.array(z.object({
    id: z.unknown().optional(), tag_name: z.string(), draft: z.boolean(), prerelease: z.boolean(), assets: z.unknown(),
  })).parse(input)
  if (draftId !== undefined) {
    const matches = releases.filter(release => release.tag_name === 'v' + candidate)
    check(matches.length === 1 && matches[0]!.draft && matches[0]!.id === draftId,
      'Expected the original candidate draft when freezing upgrade inputs')
  }
  const eligible = releases.filter(release => !release.draft && !release.prerelease &&
    release.tag_name.startsWith('v') && isSupportedPrevious(release.tag_name.slice(1), candidate))
  eligible.sort((a, b) => Bun.semver.order(b.tag_name.slice(1), a.tag_name.slice(1)))
  const selected = eligible[0]
  check(selected, 'Expected a supported previous version older than the candidate')
  check(eligible[1]?.tag_name !== selected.tag_name, 'Duplicate previous desktop release')
  return selected
}

export function freezeUpgradeRelease(input: unknown, candidate: string, candidateSha: string, runId: number,
  peel: (tag: string) => string, draftId?: number, jointAndroid = false) {
  const selected = selectPreviousRelease(input, candidate, draftId)
  const previous = selected.tag_name.slice(1)
  const matrix = targets(false)
  const names = new Set(matrix.map(row => previousPrefix(previous) + row.installer))
  const available = z.array(z.looseObject({ name: z.string() })).parse(selected.assets)
  const installers = available.filter(file => names.has(file.name))
  // The previous Android manifest binds the exact APK name and digest across attempts.
  const manifest = jointAndroid
    ? assets.length(1).parse(available.filter(file => file.name === 'mobile-release-android.json'))[0]
    : undefined
  const frozen = frozenRelease.parse({
    ...selected, assets: installers, previous_release_sha: peel(selected.tag_name),
    candidate_sha: candidateSha, candidate_version: candidate, run_id: runId,
    ...(draftId !== undefined && { candidate_draft_id: draftId }),
    ...(manifest && { android_manifest_sha256: manifest.digest.slice('sha256:'.length) }),
  })
  previousInstallers(frozen, previous, matrix)
  return frozen
}

// Historical GitHub records can include a release ID, but none of the freeze fields.
function hasFrozenIdentity(original: object) {
  return ['candidate_sha', 'previous_release_sha', 'candidate_version', 'run_id', 'candidate_draft_id', 'android_manifest_sha256']
    .some(field => Object.hasOwn(original, field))
}

function validateFrozenIdentity(input: unknown, candidate: string, candidateSha: string, runId: number,
  matrix: ReturnType<typeof targets>) {
  const frozen = frozenRelease.parse(input)
  check(frozen.candidate_sha === candidateSha && frozen.candidate_version === candidate && frozen.run_id === runId,
    'Frozen previous release candidate or run mismatch')
  check(isSupportedPrevious(frozen.tag_name.slice(1), candidate), 'Invalid frozen previous version')
  check(frozen.assets.length === matrix.length, 'Expected six frozen installers')
  return frozen
}

export function validateFrozenRelease(input: unknown, candidate: string, candidateSha: string, runId: number) {
  const matrix = targets(false)
  const frozen = validateFrozenIdentity(input, candidate, candidateSha, runId, matrix)
  previousInstallers(frozen, frozen.tag_name.slice(1), matrix)
  return frozen
}

export function selectUpgradePackages(input: unknown, candidate: string, platform: string, arch: string) {
  const row = targets(false).find(row => row.target === platform + '-' + arch)
  check(row, 'Unsupported upgrade platform or architecture')
  const selected = selectPreviousRelease(input, candidate)
  const previousVersion = selected.tag_name.slice(1)
  const { older, oldPrefix } = previousInstallers(previousRelease.parse(selected), previousVersion, [row])
  const previous = oldPrefix + row.installer
  return { previous, previousVersion, sha256: older.get(previous)!, candidate: 'EchoFlow-AgentMates-' + candidate + '-' + row.installer }
}

export function desktopAssetNames(version: string, signed: boolean) {
  const prefix = 'EchoFlow-AgentMates-' + version + '-'
  const matrix = targets(signed)
  const files = matrix.flatMap(row => [row.update, ...row.extras]).flatMap(name =>
    /\.(exe|zip|dmg)$/.test(name) ? [prefix + name, prefix + name + '.blockmap'] : [prefix + name])
  const channels = [...new Set(matrix.flatMap(row => row.channel ? [row.channel] : []))]
  return { files, channels, matrix, prefix }
}

async function verifyWindowsBlockmap(directory: string, name: string, size: number) {
  const installer = join(directory, name)
  const path = installer + '.blockmap'
  const { version, entry } = readBlockmap(path)
  if (entry.name === 'file') {
    // The builder emits the same v2 chunks for EXE, ZIP and DMG.
    check(version === '2', 'Unexpected Windows blockmap format: ' + path)
    await verifyBuilderBlockmap(installer)
    return
  }
  // Older Windows maps name the EXE and use SHA-256 for each block.
  check(entry.name === name && entry.sizes.reduce((sum, length) => sum + length, 0) === size,
    'Windows blockmap name or size mismatch: ' + path)
  let offset = 0
  for (const [index, length] of entry.sizes.entries()) {
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(installer, { start: offset, end: offset + length - 1 })) hash.update(bytes)
    check(hash.digest('hex') === entry.checksums[index]!.toLowerCase(), 'Windows blockmap checksum mismatch: ' + path)
    offset += length
  }
}

async function verifyReleaseAssets(bundle: string, version: string, signed: boolean, hashes?: Map<string, string>) {
  const { files, channels, matrix, prefix } = desktopAssetNames(version, signed)
  if (hashes) check(hashes.size === files.length + channels.length, 'Unexpected release receipt asset count')
  const releaseDir = join(bundle, 'release-assets')
  const payloads = await verifyDirectory(releaseDir, files, hashes)
  for (const [name, file] of payloads) {
    if (name.endsWith('.exe')) await verifyWindowsBlockmap(releaseDir, name, file.size)
    if (/\.(zip|dmg)$/.test(name)) await verifyBuilderBlockmap(join(releaseDir, name))
  }
  const directory = join(bundle, 'update-metadata-standard')
  const manifests = await verifyDirectory(directory, channels, hashes)
  for (const channel of channels) {
    const data = read(directory, channel, metadata)
    const rows = matrix.filter(row => row.channel === channel)
    const required = rows.map(row => prefix + row.update)
    const allowed = new Set([...required, ...rows.flatMap(row => row.extras.map(name => prefix + name))])
    check(data.version === version && data.path === required[0] && data.files[0]!.url === data.path &&
      data.sha512 === data.files[0]!.sha512, 'Invalid primary update in ' + channel)
    for (const entry of data.files) {
      const file = payloads.get(entry.url)
      check(allowed.delete(entry.url) && file?.size === entry.size && file.sha512 === entry.sha512,
        'Duplicate, foreign or mismatched update in ' + channel)
    }
    check(required.every(name => !allowed.has(name)), 'Missing architecture in ' + channel)
  }

  return { matrix, prefix, channels, payloads, manifests }
}

function verifyDraftIdentity(candidate: z.infer<typeof smokeCandidate>, frozen: z.infer<typeof frozenRelease>) {
  if (candidate.release_id !== undefined) {
    check(candidate.release_id !== frozen.id, 'Candidate cannot be the previous release')
    check(frozen.candidate_draft_id === undefined || frozen.candidate_draft_id === candidate.release_id,
      'Release receipt does not match the frozen candidate draft')
  }
  if (frozen.android_manifest_sha256 !== undefined && candidate.workflow_sha !== undefined) {
    check(candidate.workflow_sha === candidate.release_sha, 'Joint release workflow SHA mismatch')
  }
}

export function verifySmokeReports(root: string, input: z.infer<typeof smokeCandidate>,
  appVersion: string, hashes: Map<string, string>, previous: string, original: z.infer<typeof previousRelease>, requireProvenance = false) {
  const candidate = smokeCandidate.parse(input)
  check(candidate.tag === undefined || candidate.tag === 'v' + appVersion, 'Candidate release tag mismatch')
  const matrix = targets(false)
  if (hasFrozenIdentity(original)) {
    const frozen = validateFrozenIdentity(original, appVersion, candidate.release_sha, candidate.run_id, matrix)
    verifyDraftIdentity(candidate, frozen)
  }
  const { older, oldPrefix } = previousInstallers(original, previous, matrix)
  const prefix = 'EchoFlow-AgentMates-' + appVersion + '-'
  const reports = readdirSync(root).filter(name => name.startsWith('upgrade-') && name.endsWith('.json'))
  for (const { target, arch, installer } of matrix) {
    const record = read(root, 'upgrade-' + target + '.json', upgradeSmoke)
    const expected = {
      target, nativeArch: arch, releaseSha: candidate.release_sha, runId: candidate.run_id,
      installerSha256: hashes.get(prefix + installer), previousSha256: older.get(oldPrefix + installer),
      previousVersion: previous, upgradedVersion: appVersion, relaunchVersion: appVersion,
    }
    for (const [field, value] of Object.entries(expected)) {
      const source = field.startsWith('previous') ? 'previous.json' : 'candidate release'
      check(record[field as keyof typeof expected] === value, `${target}: ${field} mismatch with ${source}`)
    }
    if (requireProvenance) {
      const windows = target.startsWith('windows-')
      if (windows) check(record.source !== undefined, target + ': missing source')
      if (!windows || previous !== '0.7.7') {
        check(record.previousReportedVersion !== undefined, target + ': missing previousReportedVersion')
      }
    }
    if (record.source) {
      check(record.source.name === oldPrefix + installer && record.source.version === previous &&
        record.source.sha256 === record.previousSha256, target + ': source mismatch with previous.json')
    }
    if (record.previousReportedVersion !== undefined) {
      check(matchesPreviousVersion(previous, record.previousReportedVersion),
        target + ': previousReportedVersion mismatch with previous.json')
    }
    check(record.installerSha256 !== record.previousSha256, target + ': installerSha256 matches previous.json')
    check(record.runAttempt <= candidate.run_attempt, target + ': runAttempt exceeds candidate run_attempt')
  }
  check(reports.length === matrix.length, 'Unexpected upgrade reports in ' + root)
}

function verifyComparison(root: string, candidateSha: string, previousSha: string, coverageBase?: string) {
  const ranges = read(root, 'comparison.json', comparison)
  check(ranges.candidate_sha === candidateSha && ranges.previous_release_sha === previousSha,
    'comparison.json does not match the candidate and previous.json')
  if (coverageBase !== undefined) {
    check(ranges.coverage_base_sha === coverageBase, 'comparison.json does not match the coverage base')
  }
}

export function verifyReceiptComparison(root: string, candidate: z.infer<typeof desktopReleaseReceipt>,
  frozen: z.infer<typeof frozenRelease>) {
  verifyDraftIdentity(candidate, frozen)
  if (candidate.comparison || frozen.candidate_draft_id !== undefined || frozen.android_manifest_sha256 !== undefined) {
    check(candidate.comparison && frozen.candidate_draft_id === candidate.release_id,
      'Release receipt does not match the frozen candidate draft')
    check(candidate.comparison.previous_release_sha === frozen.previous_release_sha,
      'Release receipt comparison does not match previous.json')
  }
  verifyComparison(root, candidate.release_sha, frozen.previous_release_sha, candidate.comparison?.coverage_base_sha)
}

export function validateDesktopReceipt(input: unknown) {
  const receipt = desktopReleaseReceipt.strict().parse(input)
  const appVersion = version.parse(receipt.tag.slice(1))
  check(receipt.tag === 'v' + appVersion && receipt.metadata.name === PRODUCT_IDENTITY.name + ' ' + receipt.tag,
    'Candidate release identity mismatch')
  const signed = receipt.assets.some(file => file.name === 'latest-mac.yml')
  const { files, channels } = desktopAssetNames(appVersion, signed)
  check(isDeepStrictEqual(receipt.assets.map(file => file.name), [...files, ...channels].sort()),
    'Unexpected desktop receipt assets')
  return receipt
}

// Promotion has the original reports and digests, without the installer payloads.
export function verifyDesktopReceiptEvidence(root: string, input: unknown, androidManifestSha256?: string) {
  const receipt = validateDesktopReceipt(input)
  const appVersion = receipt.tag.slice(1)
  const previous = validateFrozenRelease(read(root, 'previous.json', frozenRelease), appVersion, receipt.release_sha, receipt.run_id)
  check(previous.android_manifest_sha256 === androidManifestSha256, 'Frozen Android manifest mismatch')
  verifyReceiptComparison(root, receipt, previous)
  verifySmokeReports(root, receipt, appVersion, indexAssets(receipt.assets), previous.tag_name.slice(1), previous, true)
  return previous
}

export async function stagingAssets(bundle: string, env: NodeJS.ProcessEnv) {
  const signed = z.enum(['true', 'false']).parse(env.MACOS_SIGNED) === 'true'
  const appVersion = version.parse(env.APP_VERSION)
  const candidate = {
    release_sha: sha.parse(env.RELEASE_SHA), run_id: positive.parse(Number(env.GITHUB_RUN_ID)),
    run_attempt: positive.parse(Number(env.GITHUB_RUN_ATTEMPT)),
  }
  const root = join(bundle, 'evidence')
  const frozen = validateFrozenRelease(read(root, 'previous.json', frozenRelease), appVersion, candidate.release_sha, candidate.run_id)
  check(env.PREVIOUS_RELEASE && isDeepStrictEqual(frozen, JSON.parse(env.PREVIOUS_RELEASE)), 'Frozen previous.json changed')
  if (env.OFFICIAL_RELEASE === 'true') {
    check(frozen.candidate_draft_id && String(frozen.candidate_draft_id) === env.RELEASE_ID,
      'Release ID does not match the frozen candidate draft')
  }
  verifyComparison(root, candidate.release_sha, frozen.previous_release_sha, sha.parse(env.COVERAGE_BASE_SHA))
  const { payloads, manifests } = await verifyReleaseAssets(bundle, appVersion, signed)
  const verified = new Map([...payloads, ...manifests])
  const entries = [...verified.keys()].sort().map(name => ({
    name, digest: 'sha256:' + verified.get(name)!.sha256, state: 'uploaded' as const,
  }))
  verifySmokeReports(root, candidate, appVersion, indexAssets(entries), frozen.tag_name.slice(1), frozen, env.OFFICIAL_RELEASE === 'true')
  return entries
}

export async function verifyDesktopUpgrade(input: unknown) {
  const config = options.parse(input)
  const { bundle, version, sha, previous, phase } = config
  check((phase === 'windows-inputs') === !!config.arch, 'Specify --arch only and always for windows-inputs')
  if (phase === 'artifacts') check(!previous, 'Previous version requires upgrade evidence')
  const candidate = read(bundle, 'desktop-release-receipt.json', desktopReleaseReceipt)
  check(candidate.tag === 'v' + version && candidate.release_sha === sha &&
    candidate.metadata.name === 'EchoFlow AgentMates v' + version, 'Candidate release identity mismatch')
  const hashes = indexAssets(candidate.assets)
  const { matrix, prefix, channels } = await verifyReleaseAssets(bundle, version, config.macos === 'signed', hashes)
  const summary = {
    phase, version, sha, channels, verification: 'offline-only', windowsMigrationQualification: 'blocked',
    nativeRuns: phase === 'artifacts' || phase === 'windows-inputs' ? 'not-checked' : 'reports-only',
    officialFeeds: phase === 'published' ? 'reports-only' : 'not-checked',
    targets: matrix.map(row => ({ target: row.target, installer: prefix + row.installer,
      update: row.channel ? prefix + row.update : 'manual', channel: row.channel })),
  }
  if (phase === 'artifacts') return summary
  check(previous && isSupportedPrevious(previous, version),
    'Expected a supported previous version older than the candidate')
  const root = join(bundle, 'evidence')
  const original = read(root, 'previous.json', previousRelease.passthrough())
  const frozen = hasFrozenIdentity(original)
  const validated = frozen ? validateFrozenRelease(original, version, sha, candidate.run_id) : undefined
  if (validated || candidate.comparison || lstatSync(join(root, 'comparison.json'), { throwIfNoEntry: false })) {
    check(validated, 'comparison.json requires a frozen previous.json')
    verifyReceiptComparison(root, candidate, validated)
  }
  if (phase === 'smoke') {
    verifySmokeReports(root, candidate, version, hashes, previous, original, frozen)
    return { ...summary, previous }
  }
  const { older, oldPrefix } = previousInstallers(original, previous,
    matrix.filter(row => !config.arch || row.target === 'windows-' + config.arch))
  if (phase === 'windows-inputs' && config.arch) {
    const target = 'windows-' + config.arch
    const installer = 'win-' + config.arch + '.exe'
    const current = prefix + installer
    const source = oldPrefix + installer
    const directory = resolve(bundle, target + '-inputs')
    const oldDirectory = resolve(bundle, target + '-previous')
    const candidateDigest = hashes.get(current)
    const originalDigest = older.get(source)
    check(candidateDigest && originalDigest && candidateDigest !== originalDigest, 'Expected two distinct installer digests')
    await verifyDirectory(directory, [current], hashes)
    await verifyDirectory(oldDirectory, [source], older)
    return { ...summary, previous, parameters: {
      Arch: config.arch, ArtifactsDir: directory, PreviousInstaller: join(oldDirectory, source),
      ExpectedInstallerSha256: candidateDigest, PreviousInstallerSha256: originalDigest, RequireStandardUser: true,
    } }
  }
  const feeds = resolveUpdateFeedConfig({})
  for (const { target, arch, installer, channel, update } of matrix) {
    const folder = join(root, target)
    const record = read(folder, 'upgrade.json', evidence)
    check(record.target === target && record.nativeArch === arch && record.releaseSha === sha &&
      record.installerSha256 === hashes.get(prefix + installer) && record.previousVersion === previous &&
      record.previousSha256 === older.get(oldPrefix + installer) && record.previousSha256 !== record.installerSha256,
      'Package identity mismatch for ' + target)
    check(record.upgradedVersion === version && record.relaunchVersion === version,
      'Installed version mismatch for ' + target)
    check(record.freshVersion === version && record.retryVersion === version, 'Installed version mismatch for ' + target)
    check([record.after, record.relaunched, record.recovered].every(value => isDeepStrictEqual(value, record.before)),
      'Data retention mismatch for ' + target)
    if (target.startsWith('windows-')) {
      const { checks } = read(folder, 'result.json', smoke)
      const identity = checks['installer-identity']
      const upgrade = checks['previous-version-upgrade']
      const { source, previousReportedVersion } = upgrade
      check(identity.target === target && identity.arch === arch && identity.version === record.upgradedVersion &&
        identity.installer === prefix + installer && identity.sha256 === record.installerSha256 &&
        upgrade.target === target && upgrade.nativeArch === arch && (upgrade.releaseSha == null || upgrade.releaseSha === sha) &&
        upgrade.previousSha256 === record.previousSha256 && upgrade.installerSha256 === record.installerSha256 &&
        upgrade.previousVersion === previous && upgrade.upgradedVersion === version && upgrade.relaunchVersion === version &&
        (previousReportedVersion === undefined ? previous === '0.7.7' : matchesPreviousVersion(previous, previousReportedVersion)) &&
        source.version === previous && source.name === oldPrefix + installer && source.sha256 === record.previousSha256,
        'Windows installer report mismatch for ' + target)
      const proof = read(folder, 'inventory.json', inventory)
      check(proof.releaseSha === sha, 'Windows inventory release mismatch for ' + target)
      validateWindowsInventory(JSON.stringify(proof.receipt), proof.request, proof.inspectorPid, arch)
    }
    if (phase === 'published' && channel) {
      const feed = record.feed
      const metadataBases = [feeds.metadataUrl, ...feeds.metadataFallbackUrls]
      const downloadBases = [...feeds.downloadFeedUrls, PRODUCT_REPO_URL + '/releases/download/v' + version + '/']
      // The pinned 0.7.7 Windows and AppImage clients request these URLs before redirects.
      if (previous === '0.7.7' && !target.startsWith('macos-')) {
        const legacy = PRODUCT_IDENTITY.legacyRepoUrls[0] + '/releases/latest/download/'
        metadataBases.push(PRODUCT_IDENTITY.legacyDocsUrls[0] + '/update/', legacy)
        downloadBases.push(legacy, 'https://gh-proxy.org/' + legacy)
      }
      check(feed && metadataBases.some(url => feed.metadataUrl === url + channel) &&
        downloadBases.some(url => feed.downloadUrl === url + prefix + update) &&
        feed.metadataSha256 === hashes.get(channel) && feed.downloadedSha256 === hashes.get(prefix + update) &&
        feed.restartedVersion === version, 'Official update evidence mismatch for ' + target)
    } else check(!record.feed, 'Unexpected automatic update evidence for ' + target)
  }
  return { ...summary, previous }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      help: { type: 'boolean', short: 'h' },
      bundle: { type: 'string' }, version: { type: 'string' }, sha: { type: 'string' },
      macos: { type: 'string' }, phase: { type: 'string' }, previous: { type: 'string' }, arch: { type: 'string' },
    } })
    if (values.help) {
      console.log([
        'bun --no-env-file desktop/scripts/verify-desktop-upgrade.ts --bundle DIR --version X.Y.Z --sha COMMIT --macos signed|unsigned --phase artifacts|windows-inputs|smoke|candidate|published [--previous X.Y.Z] [--arch x64|arm64]',
        'DIR contains desktop-release-receipt.json, release-assets/ and update-metadata-standard/.',
        'windows-inputs requires --arch, --previous, evidence/previous.json, windows-<arch>-inputs/ (candidate EXE) and windows-<arch>-previous/ (old EXE).',
        'Use parameters only on an ephemeral native Windows runner after independently confirming both release receipts.',
        'smoke requires --previous, evidence/previous.json and six evidence/upgrade-<target>.json reports. Frozen releases also require evidence/comparison.json from the same receipt archive.',
        'The checksum receipt identifies the candidate bytes. The six smoke reports attest to the upgrade, relaunch and history read for those bytes.',
        'candidate and published require --previous and evidence/{previous.json,<target>/upgrade.json}.',
        'Windows also needs result.json and inventory.json per architecture. published checks recorded update feeds.',
        'Read-only offline checks. Does not run installers, qualify Windows migration or contact release services.',
      ].join('\n'))
    } else {
      console.log(JSON.stringify(await verifyDesktopUpgrade(values), null, 2))
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Desktop upgrade verification failed')
    process.exitCode = 1
  }
}
