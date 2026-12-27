import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Both repairs are pinned to the same public identity and distinct, reviewed inventories.
const repo = 'LiuGuangHS/EchoFlow-AgentMates'
const tag = 'v0.8.0'
const tagSha = 'ccbbca5c80c8bcc4c62426b262c62fc94d96ec8a'
const releaseId = 498136560
const env = process.env
const desktop = env.DESKTOP_REPAIR === 'true'
const repairSha = desktop ? 'f54addb51d21490c6b628beb12f67709e6b2c7d5' : '81e34b849023da581af450206ed9383c5eca6fc8'
const buildRun = desktop ? 52078815767 : 52006655895
// 28 assets after receipt 17962525998 (including Android), or 21 before the Windows repair.
const inventoryHash = desktop
  ? 'bf8f3b0abf406ce32ead7a16a354f947d9eff8594aeb26cb1584f53a7ecb1beb'
  : 'ac06fe3f9e43fab24ca00953f788fc8d4a09cdba4494f113470ee620e483afeb'
const installers = ['x64', 'arm64'].map(arch => `EchoFlow-AgentMates-0.8.0-win-${arch}.exe`)
const windows = [...installers.map(name => name + '.blockmap'), ...installers]
const unix = [
  { label: 'Linux-x64', metadata: 'latest-linux-Linux-x64.yml', files: ['linux-x86_64.AppImage', 'linux-amd64.deb', 'linux-x86_64.rpm'] },
  { label: 'Linux-ARM64', metadata: 'latest-linux-arm64-Linux-ARM64.yml', files: ['linux-arm64.AppImage', 'linux-arm64.deb', 'linux-aarch64.rpm'] },
  ...['x64', 'ARM64'].map(arch => ({
    label: 'macOS-' + arch,
    metadata: undefined, // Unsigned macOS has no public updater channel.
    files: ['dmg', 'zip'].flatMap(ext => {
      const base = `mac-${arch.toLowerCase()}.${ext}`
      return [base + '.blockmap', base]
    }),
  })),
]
export const desktopNames = [
  ...windows,
  ...unix.flatMap(target => target.files.map(file => 'EchoFlow-AgentMates-0.8.0-' + file)),
  'latest-linux.yml', 'latest-linux-arm64.yml', 'latest.yml',
]
const names = desktop ? desktopNames : [...windows, 'latest.yml']
const temp = env.RUNNER_TEMP ?? ''
const stage = join(temp, 'repair')

type FileInfo = { name: string, size: number, digest: string }
type Asset = FileInfo & { id: number, state: string }
type Artifact = { id: number, name: string, digest: string, expired: boolean, created_at: string }
type Job = { name: string, conclusion: string, started_at: string, completed_at: string, steps: { name: string, conclusion: string }[] }

function api(path: string, ...args: string[]) {
  return JSON.parse(execFileSync('gh', ['api', `repos/${repo}/${path}`, ...args], { encoding: 'utf8' }))
}

function toFile(command: string, args: string[], path: string) {
  const fd = openSync(path, 'wx')
  try {
    execFileSync(command, args, { stdio: ['ignore', fd, 'inherit'] })
  } finally {
    closeSync(fd)
  }
}

function sha256(path: string) {
  return 'sha256:' + execFileSync('sha256sum', [path], { encoding: 'utf8' }).split(' ')[0]
}

function download(artifact: Artifact) {
  assert.equal(artifact.expired, false)
  const zip = join(temp, artifact.id + '.zip')
  toFile('gh', ['api', `repos/${repo}/actions/artifacts/${artifact.id}/zip`], zip)
  assert.equal(sha256(zip), artifact.digest)
  return zip
}

function successfulRun(id: number, workflow: string, sha: string) {
  const run = api('actions/runs/' + id)
  assert.equal(run.repository.full_name, repo)
  assert.equal(run.head_repository.full_name, repo)
  assert.equal(run.head_sha, sha)
  assert.equal(run.path, '.github/workflows/' + workflow + '.yml')
  assert.equal(run.event, 'workflow_dispatch')
  assert.equal(run.conclusion, 'success')
  return run
}

function releaseAssets(): Asset[] {
  const target = api('git/ref/tags/' + tag).object
  assert.equal(target.type, 'commit')
  assert.equal(target.sha, tagSha)
  const release = api('releases/tags/' + tag)
  assert.equal(release.id, releaseId)
  assert.equal(release.tag_name, tag)
  assert.equal(release.draft, false)
  assert.equal(release.prerelease, false)
  const assets: Asset[] = release.assets
  return desktop ? assets : assets.filter(asset => !asset.name.endsWith('.apk') && asset.name !== 'mobile-release-android.json')
}

function inventory(assets: Asset[]) {
  return [...assets].sort((a, b) => a.id - b.id).map(({ id, name, size, digest, state }) => {
    assert.equal(state, 'uploaded')
    return { id, name, size, digest }
  })
}

function files() {
  return names.map(name => {
    const path = join(stage, name)
    return { name, size: statSync(path).size, digest: sha256(path) }
  })
}

function stageBuild() {
  successfulRun(buildRun, 'release-desktop', repairSha)
  const jobs: Job[] = api(`actions/runs/${buildRun}/jobs?filter=all&per_page=100`).jobs
  function passed(name: string) {
    const job = jobs.find(job => job.name === name && job.conclusion === 'success')
    assert(job, name)
    return job
  }
  passed('release-verify-gate')
  passed('verify-full-quality / full-deterministic')
  const originals = inventory(releaseAssets())
  assert.equal(createHash('sha256').update(JSON.stringify(originals)).digest('hex'), inventoryHash)
  const artifacts: Artifact[] = api(`actions/runs/${buildRun}/artifacts?per_page=100`).artifacts
  function archive(name: string, job: Job) {
    // Failed attempts upload diagnostics with the same name as the successful retry.
    const candidates = artifacts.filter(item => item.name === name &&
      item.created_at >= job.started_at && item.created_at <= job.completed_at)
    assert.equal(candidates.length, 1, name)
    return download(candidates[0]!)
  }
  const metadata = join(temp, 'matrix')
  mkdirSync(metadata)
  function build(label: string, upgradeStep: string) {
    const job = passed(`Build (${label})`)
    for (const name of ['Verify original v0.7.7 installer and fingerprint the candidate', upgradeStep, 'Verify packaged app structure']) {
      assert(job.steps.some(step => step.name === name && step.conclusion === 'success'), label + ': ' + name)
    }
    return { job, zip: archive('desktop-release-artifacts-' + label, job) }
  }
  for (const [index, label] of ['x64', 'ARM64'].entries()) {
    const arch = label.toLowerCase()
    const name = installers[index]!
    const { job, zip } = build('Windows-' + label, 'Verify Windows installer execution')
    const yml = `latest-Windows-${label}.yml`
    toFile('unzip', ['-p', zip, yml], join(metadata, yml))
    for (const file of [name, name + '.blockmap']) toFile('unzip', ['-p', zip, file], join(stage, file))
    const diagnostics = archive('windows-installer-diagnostics-' + arch, job)
    const result = JSON.parse(execFileSync('unzip', ['-p', diagnostics, '*/result.json'], { encoding: 'utf8' }).trim())
    assert.equal(result.status, 'passed')
    for (const check of ['installer-identity', 'packaged-smoke', 'packaged-recovery', 'previous-version-upgrade', 'cleanup']) {
      assert.equal(result.checks[check].status, 'passed', check)
    }
    const identity = result.checks['installer-identity']
    assert.equal(identity.arch, arch)
    assert.equal(identity.installer, name)
    assert.equal('sha256:' + identity.sha256.toLowerCase(), sha256(join(stage, name)))
  }
  if (desktop) {
    for (const target of unix) {
      const { zip } = build(target.label, 'Verify native Unix upgrade')
      if (target.metadata) toFile('unzip', ['-p', zip, target.metadata], join(metadata, target.metadata))
      for (const suffix of target.files) {
        const name = 'EchoFlow-AgentMates-0.8.0-' + suffix
        toFile('unzip', ['-p', zip, name], join(stage, name))
      }
    }
  }
  execFileSync(process.execPath, ['--no-env-file', 'scripts/release-update-metadata.ts', '--metadata-dir', metadata,
    '--out-dir', stage, '--assets-dir', stage, '--version', '0.8.0'], { stdio: 'inherit' })

  const receipt = { tag, tagSha, releaseId, repairSha, buildRun, workflowSha: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID,
    originals, files: files() }
  assert.equal(originals.filter(asset => names.includes(asset.name)).length, names.length)
  writeFileSync(join(stage, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n')
  appendFileSync(env.GITHUB_STEP_SUMMARY!, '~~~json\n' + JSON.stringify(receipt, null, 2) + '\n~~~\n')
}

function approvedBatch(id: string) {
  assert(/^[1-9]\d*$/.test(id))
  const artifact = api('actions/artifacts/' + id)
  const source = artifact.workflow_run
  assert.equal(String(artifact.id), id)
  assert.equal(String(source.repository_id), env.GITHUB_REPOSITORY_ID)
  assert.equal(source.head_repository_id, source.repository_id)
  assert.equal(source.head_branch, 'main')
  const run = successfulRun(source.id, 'release-please', env.GITHUB_SHA!)
  assert.equal(run.head_branch, 'main')
  assert.equal(artifact.name, (desktop ? 'desktop-repair-' : 'windows-repair-') + run.run_attempt)
  const zip = download(artifact)
  for (const name of [...names, 'receipt.json']) toFile('unzip', ['-p', zip, name], join(stage, name))
  const receipt = JSON.parse(readFileSync(join(stage, 'receipt.json'), 'utf8'))
  const originals: Pair['original'][] = receipt.originals
  assert.equal(createHash('sha256').update(JSON.stringify(originals)).digest('hex'), inventoryHash)
  assert.deepEqual(receipt, { tag, tagSha, releaseId, repairSha, buildRun, workflowSha: env.GITHUB_SHA,
    runId: String(source.id), originals, files: files() })
  const pairs = names.map((name, i) => {
    const original = originals.find(file => file.name === name)
    assert(original)
    return { original, replacement: receipt.files[i] as FileInfo }
  })
  return { originals, pairs }
}

type Pair = { original: FileInfo & { id: number }, replacement: FileInfo }

// A lost PATCH response or a stopped runner may leave either name on either ID.
export function inspectPair({ original, replacement }: Pair, assets: Asset[], suffix = '.original') {
  const name = original.name
  const archiveName = name + suffix
  const previous = assets.find(file => file.id === original.id)
  assert(previous && (previous.name === name || previous.name === archiveName), name)
  const current = assets.find(file => file.id !== original.id && (file.name === name || file.name === name + '.pending'))
  assert.equal(assets.filter(file => [name, archiveName, name + '.pending'].includes(file.name)).length, current ? 2 : 1)
  function verify(actual: Asset, expected: FileInfo) {
    assert.equal(actual.state, 'uploaded')
    assert.equal(actual.size, expected.size)
    assert.equal(actual.digest, expected.digest)
  }
  verify(previous, original)
  if (current) verify(current, replacement)
  return { name, archiveName, previous, current }
}

// Reconstruct the pre-repair inventory by ID even during a partially completed switch.
export function verifyInventory(originals: Pair['original'][], assets: Asset[], view: ReturnType<typeof inspectPair>[]) {
  const priorNames = new Map(view.map(pair => [pair.previous.id, pair.name]))
  const replacements = new Set(view.map(pair => pair.current?.id))
  const restored = assets.filter(asset => !replacements.has(asset.id))
    .map(asset => ({ ...asset, name: priorNames.get(asset.id) ?? asset.name }))
  assert.deepEqual(inventory(restored), originals)
}

function renameAsset(asset: Asset, name: string) {
  const renamed = api('releases/assets/' + asset.id, '--method', 'PATCH', '-f', 'name=' + name)
  assert.equal(renamed.id, asset.id)
  assert.equal(renamed.digest, asset.digest)
  assert.equal(renamed.name, name)
}

function promote(id: string) {
  const { originals, pairs } = approvedBatch(id)
  const snapshot = () => {
    const assets = releaseAssets()
    const view = pairs.map(pair => inspectPair(pair, assets, desktop ? '.before-workspace' : '.original'))
    verifyInventory(originals, assets, view)
    return view
  }
  const missing = snapshot().filter(pair => !pair.current)
  if (missing.length) {
    const paths = missing.map(({ name }) => {
      const path = join(stage, name)
      renameSync(path, path + '.pending')
      return path + '.pending'
    })
    execFileSync('gh', ['release', 'upload', tag, '--repo', repo, ...paths], { stdio: 'inherit' })
  }
  switchRepairAssets(snapshot, renameAsset)
}

export function switchRepairAssets(snapshot: () => ReturnType<typeof inspectPair>[], update: typeof renameAsset) {
  function rename(asset: Asset, name: string) {
    if (asset.name !== name) update(asset, name)
  }
  const ready = snapshot()
  assert(ready.every(pair => pair.current))
  try {
    // All channels come after the installers and blockmaps in the approved batch.
    for (const { name, archiveName, previous, current } of ready) {
      rename(previous, archiveName)
      rename(current!, name)
    }
    for (const { name, previous, current } of snapshot()) {
      assert.equal(current?.name, name)
      console.log(name, current!.id, current!.digest, 'original', previous.id, previous.digest)
    }
  } catch (error) {
    const failures: unknown[] = []
    for (const { name, previous, current } of snapshot().reverse()) {
      try {
        if (current) rename(current, name + '.pending')
        rename(previous, name)
      } catch (restoreError) {
        failures.push(restoreError)
      }
    }
    if (failures.length && snapshot().some(pair => pair.previous.name !== pair.name)) {
      throw new AggregateError([error, ...failures], 'Incomplete rollback. Resume with the approved receipt.')
    }
    throw error
  }
}

if (import.meta.main) {
  assert.notEqual(desktop, env.WINDOWS_REPAIR === 'true', 'Choose exactly one v0.8.0 repair')
  assert.equal(env.GITHUB_REPOSITORY, repo)
  assert.equal(env.GITHUB_REF, 'refs/heads/main')
  assert.equal(env.GITHUB_WORKFLOW_REF, repo + '/.github/workflows/release-please.yml@refs/heads/main')
  assert.equal(env.RELEASE_TAG, tag)
  assert.equal(env.RELEASE_SHA, tagSha)
  assert.equal(env.PREPARE_DRAFT, 'false')
  assert(temp && env.GITHUB_SHA)
  execFileSync('git', ['merge-base', '--is-ancestor', repairSha, env.GITHUB_SHA])
  mkdirSync(stage)
  if (env.STAGED_ARTIFACT_ID) promote(env.STAGED_ARTIFACT_ID)
  else stageBuild()
}
