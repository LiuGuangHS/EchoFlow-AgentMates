import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { parse } from 'yaml'
import { z } from 'zod/v4'
import { upgradePackages } from '../../scripts/quality-gate/package-smoke/previous'
import { isSupportedPrevious } from '../../scripts/quality-gate/package-smoke/upgrade'
import { validateWindowsInventory } from '../../src/server/migrationInventoryWindows'
import { resolveUpdateFeedConfig } from '../electron/services/updateFeed'
import { PRODUCT_REPO_URL } from '../src/lib/productIdentity.generated'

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
const options = z.object({
  bundle: z.string().min(1), version, sha, macos: z.enum(['signed', 'unsigned']),
  phase: z.enum(['artifacts', 'windows-inputs', 'smoke', 'candidate', 'published']), previous: version.optional(),
  arch: z.enum(['x64', 'arm64']).optional(),
})
const receipt = z.object({
  tag: z.string(), release_sha: sha, workflow_sha: sha, release_id: positive, run_id: positive, run_attempt: positive,
  metadata: z.object({ name: z.string(), body: z.string().min(1), prerelease: z.literal(false) }),
  assets,
})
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
const upgradeSmoke = packageEvidence.extend({ runId: positive, runAttempt: positive, ...reopenedSession })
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
    'previous-version-upgrade': passed.extend({
      launches: z.literal(2), sentinelSha256: digest, standardUser: z.literal(true),
      relaunchVersion: version, ...reopenedSession, transcriptSha256: digest,
      source: z.object({ name: z.string(), version, sha256: digest }),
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

async function verifyDirectory(directory: string, expected: string[], hashes: Map<string, string>) {
  check(lstatSync(directory).isDirectory(), 'Expected a flat asset directory')
  check(isDeepStrictEqual(readdirSync(directory).sort(), [...expected].sort()), 'Unexpected or missing files in ' + directory)
  const verified = new Map<string, { size: number; sha512: string }>()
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
    check(sha256.digest('hex') === hashes.get(name), 'SHA-256 mismatch for ' + name)
    verified.set(name, { size: stat.size, sha512: sha512.digest('base64') })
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

function previousInstallers(release: z.infer<typeof previousRelease>, previous: string, matrix: ReturnType<typeof targets>) {
  check(release.tag_name === 'v' + previous, 'Previous release tag mismatch')
  const older = indexAssets(release.assets)
  const oldPrefix = (previous === '0.7.7' ? 'EchoFlow-Code-' : 'EchoFlow-AgentMates-') + previous + '-'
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
export function selectUpgradePackages(input: unknown, candidate: string, platform: string, arch: string) {
  const row = targets(false).find(row => row.target === platform + '-' + arch)
  check(row, 'Unsupported upgrade platform or architecture')
  const releases = z.array(z.object({
    tag_name: z.string(), draft: z.boolean(), prerelease: z.boolean(), assets: z.unknown(),
  })).parse(input)
  const eligible = releases.filter(release => !release.draft && !release.prerelease &&
    release.tag_name.startsWith('v') && isSupportedPrevious(release.tag_name.slice(1), candidate))
  eligible.sort((a, b) => Bun.semver.order(b.tag_name.slice(1), a.tag_name.slice(1)))
  const selected = eligible[0]
  check(selected, 'Expected a supported previous version older than the candidate')
  check(eligible[1]?.tag_name !== selected.tag_name, 'Duplicate previous desktop release')
  const previousVersion = selected.tag_name.slice(1)
  const { older, oldPrefix } = previousInstallers(previousRelease.parse(selected), previousVersion, [row])
  const previous = oldPrefix + row.installer
  return { previous, previousVersion, sha256: older.get(previous)!, candidate: 'EchoFlow-AgentMates-' + candidate + '-' + row.installer }
}

export async function verifyDesktopUpgrade(input: unknown) {
  const config = options.parse(input)
  const { bundle, version, sha, previous, phase } = config
  check((phase === 'windows-inputs') === !!config.arch, 'Specify --arch only and always for windows-inputs')
  if (phase === 'artifacts') check(!previous, 'Previous version requires upgrade evidence')
  const prefix = 'EchoFlow-AgentMates-' + version + '-'
  const matrix = targets(config.macos === 'signed')
  const files = matrix.flatMap(row => [row.update, ...row.extras]).flatMap(name =>
    /\.(exe|zip|dmg)$/.test(name) ? [prefix + name, prefix + name + '.blockmap'] : [prefix + name])
  const channels = [...new Set(matrix.flatMap(row => row.channel ? [row.channel] : []))]
  const candidate = read(bundle, 'desktop-release-receipt.json', receipt)
  check(candidate.tag === 'v' + version && candidate.release_sha === sha &&
    candidate.metadata.name === 'EchoFlow AgentMates v' + version, 'Candidate release identity mismatch')
  const hashes = indexAssets(candidate.assets)
  check(hashes.size === files.length + channels.length, 'Unexpected release receipt asset count')
  const payloads = await verifyDirectory(join(bundle, 'release-assets'), files, hashes)
  const directory = join(bundle, 'update-metadata-standard')
  await verifyDirectory(directory, channels, hashes)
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
  const original = read(root, 'previous.json', previousRelease)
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
    const record = phase === 'smoke'
      ? read(root, 'upgrade-' + target + '.json', upgradeSmoke)
      : read(folder, 'upgrade.json', evidence)
    check(record.target === target && record.nativeArch === arch && record.releaseSha === sha &&
      record.installerSha256 === hashes.get(prefix + installer) && record.previousVersion === previous &&
      record.previousSha256 === older.get(oldPrefix + installer) && record.previousSha256 !== record.installerSha256,
      'Package identity mismatch for ' + target)
    check(record.upgradedVersion === version && record.relaunchVersion === version,
      'Installed version mismatch for ' + target)
    if ('runId' in record) {
      check(record.runId === candidate.run_id && record.runAttempt <= candidate.run_attempt, 'Upgrade run mismatch for ' + target)
      continue
    }
    check(record.freshVersion === version && record.retryVersion === version, 'Installed version mismatch for ' + target)
    check([record.after, record.relaunched, record.recovered].every(value => isDeepStrictEqual(value, record.before)),
      'Data retention mismatch for ' + target)
    if (target.startsWith('windows-')) {
      const { checks } = read(folder, 'result.json', smoke)
      const identity = checks['installer-identity']
      const { source, relaunchVersion } = checks['previous-version-upgrade']
      check(identity.target === target && identity.arch === arch && identity.version === record.upgradedVersion &&
        relaunchVersion === record.relaunchVersion && identity.installer === prefix + installer && identity.sha256 === record.installerSha256 &&
        source.version === previous && source.name === oldPrefix + installer && source.sha256 === record.previousSha256,
        'Windows installer report mismatch for ' + target)
      const proof = read(folder, 'inventory.json', inventory)
      check(proof.releaseSha === sha, 'Windows inventory release mismatch for ' + target)
      validateWindowsInventory(JSON.stringify(proof.receipt), proof.request, proof.inspectorPid, arch)
    }
    if (phase === 'published' && channel) {
      const feed = record.feed
      const downloadUrls = feeds.downloadFeedUrls.map(url => url + prefix + update)
      downloadUrls.push(PRODUCT_REPO_URL + '/releases/download/v' + version + '/' + prefix + update)
      check(feed && [feeds.metadataUrl, ...feeds.metadataFallbackUrls].some(url => feed.metadataUrl === url + channel) &&
        downloadUrls.includes(feed.downloadUrl) &&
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
        'smoke requires --previous, evidence/previous.json and evidence/upgrade-<target>.json from each desktop-release-artifacts bundle.',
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
