import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { parse } from 'yaml'
import { desktopNames, inspectPair, switchRepairAssets, verifyInventory } from '../release-windows-repair'

const workflow = () => parse(readFileSync('.github/workflows/release-please.yml', 'utf8'))
const desktop = () => parse(readFileSync('.github/workflows/release-desktop.yml', 'utf8'))

test('the staged release reports the actual coverage base independently of the frozen upgrade source', () => {
  const quality = parse(readFileSync('.github/workflows/nightly-quality.yml', 'utf8'))
  const full = quality.jobs['full-deterministic']
  const coverage = full.steps.find((step: { id?: string }) => step.id === 'coverage')
  expect(full.outputs?.coverage_base_sha).toBe(coverage.env.COVERAGE_BASE_REF)
  expect(quality.on.workflow_call.outputs.coverage_base_sha.value).toBe('${{ jobs.full-deterministic.outputs.coverage_base_sha }}')
  const { jobs } = desktop()
  expect(jobs['release-verify-gate'].outputs.coverage_base_sha).toBe('${{ needs.verify-full-quality.outputs.coverage_base_sha }}')
  const report = jobs['publish-release'].steps.find((step: { name?: string }) => step.name === 'Report release comparison ranges')
  expect(report.env.COVERAGE_BASE_SHA).toBe('${{ needs.release-verify-gate.outputs.coverage_base_sha }}')
  expect(report.env.PREVIOUS_RELEASE).toBe('${{ needs.release-contract.outputs.previous }}')
  const root = mkdtempSync(join(tmpdir(), 'release-comparison-'))
  const summary = join(root, 'summary')
  const coverageBase = 'a'.repeat(40)
  const previous = 'b'.repeat(40)
  const candidate = 'c'.repeat(40)
  try {
    mkdirSync(join(root, 'artifacts/evidence'), { recursive: true })
    const run = (sha: string) => {
      return Bun.spawnSync(['bash', '-euo', 'pipefail', '-c', report.run], {
        cwd: root, env: {
          PATH: process.env.PATH, HOME: root, COVERAGE_BASE_SHA: coverageBase, RELEASE_SHA: candidate,
          RUNNER_TEMP: root, PREVIOUS_RELEASE: JSON.stringify({ previous_release_sha: previous, candidate_sha: sha }),
          GITHUB_REPOSITORY: 'fixture/repo', GITHUB_STEP_SUMMARY: summary,
        },
      })
    }
    expect(run(previous).exitCode).not.toBe(0)
    const result = run(candidate)
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    const text = readFileSync(summary, 'utf8')
    expect(text).toContain(coverageBase + '...' + candidate)
    expect(text).toContain(previous + '...' + candidate)
    expect(text).toContain('first-parent')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('official staging stops at a draft until a main dispatch approves its receipt', () => {
  const staging = desktop().jobs['publish-release']
  const publicMutations = staging.steps.filter((step: { run?: string, with?: { draft?: boolean } }) =>
    step.with?.draft === false || step.run?.includes('draft=false'))
  expect(publicMutations.map((step: { name: string }) => step.name)).toEqual([])

  const { on, jobs } = workflow()
  expect(on.workflow_dispatch.inputs.staged_artifact_id).toMatchObject({ type: 'string', required: false })
  expect(jobs['publish-release'].if).toContain('!inputs.staged_artifact_id')
  expect(jobs['promote-release'].if).toContain("github.event_name == 'workflow_dispatch'")
  expect(jobs['promote-release'].if).toContain("github.ref == 'refs/heads/main'")
  expect(jobs['promote-release'].if).toContain('inputs.staged_artifact_id')
  expect(jobs['promote-release'].needs).toBe('resolve-release')
  expect(staging.concurrency).toMatchObject({ group: 'desktop-release-mutation', queue: 'max', 'cancel-in-progress': false })
  expect(jobs['resolve-release'].concurrency).toEqual(staging.concurrency)
  expect(jobs['promote-release'].concurrency).toEqual(staging.concurrency)
  for (const followup of ['site-release-sync', 'release-mobile']) {
    expect(desktop().jobs[followup]).toBeUndefined()
    expect(jobs[followup].needs).toBe('promote-release')
    expect(jobs[followup].if).toContain("needs.promote-release.result == 'success'")
  }
  expect(jobs['site-release-sync'].with?.release_tag).toBe('${{ needs.promote-release.outputs.release_tag }}')
  expect(jobs['release-mobile'].with.release_tag).toBe('${{ needs.promote-release.outputs.release_tag }}')
})

function promotionFixture(directory: string) {
  const script = workflow().jobs['promote-release']?.steps.find((step: { id?: string }) => step.id === 'promote')?.run
  expect(typeof script).toBe('string')
  mkdirSync(join(directory, 'desktop'))
  symlinkSync(join(process.cwd(), 'desktop/scripts'), join(directory, 'desktop/scripts'), 'junction')
  symlinkSync(join(process.cwd(), 'scripts'), join(directory, 'scripts'), 'junction')
  const output = join(directory, 'output')
  const log = join(directory, 'gh.log')
  const sha = '1'.repeat(40)
  const head = '2'.repeat(40)
  const digest = `sha256:${'a'.repeat(64)}`
  const tag = 'v1.2.3'
  const metadata = { name: 'EchoFlow AgentMates v1.2.3', body: 'First line.\n\nSecond line.\n', prerelease: false }
  const release = { id: 42, tag_name: tag, draft: true, ...metadata }
  const assets = desktopNames.map(name => name.replace('0.8.0', '1.2.3')).sort()
    .map(name => ({ name, digest, state: 'uploaded' }))
  const sourceRun = { id: 123, run_attempt: 2, head_sha: head, head_branch: 'main', status: 'completed', conclusion: 'success', event: 'push', path: '.github/workflows/release-please.yml', repository: { id: 7 }, head_repository: { id: 7 } }
  const legacy = { run_id: 123, run_attempt: 2, workflow_sha: head, release_id: 42, tag, release_sha: sha, metadata, assets }
  const comparison = { candidate_sha: sha, previous_release_sha: '6'.repeat(40), coverage_base_sha: '7'.repeat(40) }
  const receipt = { ...legacy, schema_version: 1, comparison }
  type ReceiptInput = Omit<typeof legacy, 'metadata'> & { metadata: typeof metadata | undefined } & (
    | { schema_version?: never, comparison?: never }
    | Pick<typeof receipt, 'schema_version' | 'comparison'>
  )
  const previous = {
    id: 41, tag_name: 'v1.2.2', draft: false, prerelease: false, run_id: 123, candidate_version: '1.2.3',
    candidate_sha: sha, previous_release_sha: comparison.previous_release_sha, candidate_draft_id: 42,
    assets: [] as { name: string, state: string, digest: string }[],
  }
  const reports: Record<string, unknown> = { previous, comparison }
  for (const arch of ['x64', 'arm64']) {
    for (const [platform, suffix] of [
      ['windows', 'win-' + arch + '.exe'], ['macos', 'mac-' + arch + '.dmg'],
      ['linux', 'linux-' + (arch === 'x64' ? 'x86_64' : arch) + '.AppImage'],
    ] as const) {
      const target = platform + '-' + arch
      const name = 'EchoFlow-AgentMates-1.2.2-' + suffix
      const previousSha256 = new Bun.CryptoHasher('sha256').update(name).digest('hex')
      previous.assets.push({ name, state: 'uploaded', digest: 'sha256:' + previousSha256 })
      reports['upgrade-' + target] = {
        schemaVersion: 1, status: 'passed', target, nativeArch: arch, releaseSha: sha, runId: 123,
        runAttempt: target === 'linux-arm64' ? 2 : 1, previousVersion: '1.2.2', previousReportedVersion: '1.2.2',
        previousSha256, installerSha256: digest.slice(7), upgradedVersion: '1.2.3', relaunchVersion: '1.2.3',
        sessionId: crypto.randomUUID(), messageId: crypto.randomUUID(), sessionReopened: true, contentVerified: true,
        ...(platform === 'windows' && { source: { name, version: '1.2.2', sha256: previousSha256 } }),
      }
    }
  }
  writeFileSync(join(directory, 'gh'), `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> "$GH_LOG"
case "$*" in
  'api repos/fixture/release/actions/artifacts/456') printf '%s' "$ARTIFACT" ;;
  'api repos/fixture/release/actions/runs/123') printf '%s' "$SOURCE_RUN" ;;
  'api repos/fixture/release/actions/artifacts/456/zip') base64 --decode <<< "$ARCHIVE" ;;
  'api repos/fixture/release/releases/41') printf '%s' "$REMOTE_PREVIOUS" ;;
  'api repos/fixture/release/releases/42')
    if grep -q -- '--method PATCH' "$GH_LOG"; then
      if [[ "$DRIFT" == patch-metadata ]]; then jq '.name = "edited"' <<< "$PUBLISHED_RELEASE"
      else printf '%s' "$PUBLISHED_RELEASE"; fi
    elif [[ "$DRIFT" == latest-metadata ]] && grep -q '/releases/latest' "$GH_LOG"; then
      jq '.body = "edited"' <<< "$RELEASE"
    else printf '%s' "$RELEASE"; fi ;;
  'api repos/fixture/release/releases/latest')
    if [[ "$LATEST_STATUS" != 200 ]]; then
      printf 'gh: fixture failure (HTTP %s)\\n' "$LATEST_STATUS" >&2
      exit 1
    fi
    printf '%s' "$LATEST_RELEASE" ;;
  'api repos/fixture/release/releases/42/assets?per_page=100 --paginate --slurp')
    if { [[ "$DRIFT" == latest-assets ]] && grep -q '/releases/latest' "$GH_LOG"; } ||
        { [[ "$DRIFT" == patch-assets ]] && grep -q -- '--method PATCH' "$GH_LOG"; } ||
        { [[ "$DRIFT" == public-assets ]] && grep -q '/releases/42$' "$GH_LOG"; }; then
      jq '.[0][0].digest = ("sha256:" + ("b"*64))' <<< "$ASSETS"
    else printf '%s' "$ASSETS"; fi ;;
  'api repos/fixture/release/git/ref/tags/v1.2.3') printf '%s' "$TAG_REF" ;;
  "api repos/fixture/release/git/tags/$TAG_OBJECT_SHA") printf '%s' "$TAG_OBJECT" ;;
  'api repos/fixture/release/git/ref/tags/v1.2.2') printf '%s' "$PREVIOUS_REF" ;;
  "api repos/fixture/release/git/tags/$PREVIOUS_OBJECT_SHA") printf '%s' "$PREVIOUS_TARGET" ;;
  'api --method PATCH repos/fixture/release/releases/42 -F draft=false'*)
    [[ "$PATCH_RESPONSE_LOST" != true ]] || exit 17
    printf '%s' "$PUBLISHED_RELEASE" ;;
  *) exit 88 ;;
esac
`)
  chmodSync(join(directory, 'gh'), 0o755)
  const run = (overrides: NodeJS.ProcessEnv = {}, contents: ReceiptInput = receipt, evidence: Record<string, unknown> = reports) => {
    for (const file of [output, log]) writeFileSync(file, '')
    // The GitHub Actions digest covers the ZIP bytes, not the JSON member.
    const bytes = Buffer.from(zipSync({
      'desktop-release-receipt.json': Buffer.from(JSON.stringify(contents)),
      ...Object.fromEntries(Object.entries(evidence).map(([name, data]) => ['evidence/' + name + '.json', Buffer.from(JSON.stringify(data))])),
    }))
    const metadata = { id: 456, name: 'desktop-release-receipt-2', expired: false,
      digest: `sha256:${new Bun.CryptoHasher('sha256').update(bytes).digest('hex')}`,
      workflow_run: { id: 123, repository_id: 7, head_repository_id: 7, head_sha: head, head_branch: 'main' } }
    const result = Bun.spawnSync(['bash', '-e', '-o', 'pipefail', '-c', script], {
      cwd: directory, env: {
        PATH: `${directory}:${process.env.PATH}`, HOME: directory, CLAUDE_CONFIG_DIR: directory,
        RUNNER_TEMP: directory, GITHUB_REPOSITORY: 'fixture/release', GITHUB_REPOSITORY_ID: '7', GITHUB_OUTPUT: output,
        RELEASE_TAG: tag, RELEASE_SHA: sha, STAGED_ARTIFACT_ID: '456', GH_LOG: log,
        ARTIFACT: JSON.stringify(metadata), SOURCE_RUN: JSON.stringify(sourceRun), ARCHIVE: bytes.toString('base64'),
        RELEASE: JSON.stringify(release), ASSETS: JSON.stringify([assets.slice(1), [assets[0]]]), DRIFT: '',
        TAG_REF: JSON.stringify({ object: { type: 'tag', sha: '3'.repeat(40) } }), TAG_OBJECT_SHA: '3'.repeat(40),
        TAG_OBJECT: JSON.stringify({ object: { type: 'commit', sha } }),
        PREVIOUS_REF: JSON.stringify({ object: { type: 'tag', sha: '8'.repeat(40) } }), PREVIOUS_OBJECT_SHA: '8'.repeat(40),
        PREVIOUS_TARGET: JSON.stringify({ object: { type: 'commit', sha: previous.previous_release_sha } }),
        LATEST_STATUS: '200', LATEST_RELEASE: JSON.stringify({ id: 41, tag_name: 'v1.2.2', draft: false, prerelease: false }),
        REMOTE_PREVIOUS: JSON.stringify(previous),
        PATCH_RESPONSE_LOST: 'false', PUBLISHED_RELEASE: JSON.stringify({ ...release, draft: false }), ...overrides,
      },
    })
    return { code: result.exitCode, stderr: result.stderr.toString(), log: readFileSync(log, 'utf8'), output: readFileSync(output, 'utf8') }
  }
  return { run, release, receipt, legacy, previous, reports, tag, assets, sourceRun, metadata, sha, head }
}

test.each(['latest-assets', 'latest-metadata', 'patch-assets', 'patch-metadata', 'public-assets'])(
  'promotion withholds delivery on remote drift: %s', scenario => {
    const directory = mkdtempSync(join(tmpdir(), 'release-promotion-'))
    try {
      const { run, release, assets } = promotionFixture(directory)
      expect(assets).toHaveLength(21)
      const result = run({
        DRIFT: scenario, RELEASE: JSON.stringify({ ...release, draft: scenario !== 'public-assets' }),
      })
      expect(result.log.match(/--method PATCH/g) ?? []).toHaveLength(scenario.startsWith('patch-') ? 1 : 0)
      expect(result.output).toBe('')
      expect(result.code).not.toBe(0)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

test('desktop promotion peels the previous tag and stops before publishing on drift', () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-previous-tag-'))
  try {
    const { run, previous } = promotionFixture(directory)
    for (const object of [
      { type: 'commit', sha: '9'.repeat(40) },
      { type: 'tree', sha: previous.previous_release_sha },
      { type: 'tag', sha: '8'.repeat(40) },
    ]) {
      const result = run({ PREVIOUS_TARGET: JSON.stringify({ object }) })
      expect(result.log).not.toContain('--method')
      expect(result.output).toBe('')
      expect(result.code).not.toBe(0)
    }
    const valid = run()
    expect(valid.code, valid.stderr).toBe(0)
    expect(valid.log).toContain('/git/tags/' + '8'.repeat(40))
    expect(valid.log.match(/--method PATCH/g)).toHaveLength(1)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('desktop promotion checks the frozen previous installers even for a historical backfill', () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-backfill-'))
  try {
    const { run, previous, release, tag } = promotionFixture(directory)
    const [installer, ...others] = previous.assets
    const backups = ['.original', '.before-workspace'].map(suffix => ({
      ...installer, name: installer!.name + suffix, digest: 'sha256:' + 'c'.repeat(64),
    }))
    const backfill = { LATEST_RELEASE: JSON.stringify({ id: 55, tag_name: 'v1.2.10', draft: false, prerelease: false }) }
    const valid = run({ ...backfill, REMOTE_PREVIOUS: JSON.stringify({ ...previous, assets: [...backups, ...others, installer] }) })
    expect(valid.code, valid.stderr).toBe(0)
    expect(valid.log).toContain('make_latest=false')
    const replacement = { ...installer, digest: 'sha256:' + 'b'.repeat(64) }
    for (const change of [
      { assets: [...others, replacement, { ...installer, name: installer!.name + '.before-workspace' }] },
      { assets: [...others, ...backups] }, { assets: [...previous.assets, installer] },
      { assets: [...others, { ...installer, state: 'starter' }] },
      { id: 40 }, { tag_name: 'v1.2.1' }, { draft: true }, { prerelease: true },
    ]) {
      const result = run({ ...backfill, REMOTE_PREVIOUS: JSON.stringify({ ...previous, ...change }) })
      expect(result.code, JSON.stringify(change)).toBeGreaterThan(0)
      expect(result.log).not.toContain('--method')
      expect(result.output).toBe('')
    }
    const resumed = run({ RELEASE: JSON.stringify({ ...release, draft: false }), REMOTE_PREVIOUS: 'null' })
    expect(resumed.code, resumed.stderr).toBe(0)
    expect(resumed.log).not.toMatch(/--method|releases\/41/)
    expect(resumed.output).toBe('release_tag=' + tag + '\n')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 20_000)

test('desktop promotion requires six matching reports and the complete frozen installer set', () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-promotion-'))
  try {
    const { run, receipt, previous, reports } = promotionFixture(directory)
    const valid = run()
    expect(valid.code, valid.stderr).toBe(0)
    expect(valid.log.match(/--method PATCH/g)).toHaveLength(1)
    const windows = reports['upgrade-windows-x64'] as Record<string, unknown>
    const missing = { ...reports }
    delete missing['upgrade-macos-arm64']
    for (const changed of [
      { previous, comparison: receipt.comparison }, missing,
      { ...reports, previous: { ...previous, assets: previous.assets.slice(1) } },
      { ...reports, 'upgrade-windows-x64': { ...windows, contentVerified: false } },
      { ...reports, 'upgrade-windows-x64': { ...windows, previousSha256: '8'.repeat(64) } },
      { ...reports, 'upgrade-windows-x64': { ...windows, runAttempt: 3 } },
      { ...reports, 'upgrade-extra': windows },
    ]) {
      const rejected = run({}, receipt, changed)
      expect(rejected.log).not.toContain('--method')
      expect(rejected.output).toBe('')
      expect(rejected.code).not.toBe(0)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('receipts predating draft binding retain their original promotion and recovery behavior', () => {
  const directory = mkdtempSync(join(tmpdir(), 'legacy-release-'))
  try {
    const { run, release, legacy, reports, previous, tag } = promotionFixture(directory)
    const historical = { ...reports, previous: { ...previous, candidate_draft_id: undefined } }
    for (const evidence of [{}, historical]) {
      const draft = run({}, legacy, evidence)
      expect(draft.code, draft.stderr).toBe(0)
      expect(draft.log.match(/--method PATCH/g)).toHaveLength(1)
      expect(draft.output).toBe('release_tag=' + tag + '\n')
      const read = run({ RELEASE: JSON.stringify({ ...release, draft: false }) }, legacy, evidence)
      expect(read.code, read.stderr).toBe(0)
      expect(read.log).not.toContain('--method')
      expect(read.output).toBe('release_tag=' + tag + '\n')
      const missingMetadata = run({}, { ...legacy, metadata: undefined }, evidence)
      expect(missingMetadata.code).not.toBe(0)
      expect(missingMetadata.log).not.toContain('--method')
      expect(missingMetadata.output).toBe('')
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test.each(['missing', 'coverage', 'previous', 'draft', 'downgrade', 'future'])('promotion binds archived comparison evidence: %s', scenario => {
  const directory = mkdtempSync(join(tmpdir(), 'release-promotion-'))
  try {
    const { run, receipt: bound, previous, reports, legacy } = promotionFixture(directory)
    const comparison = bound.comparison
    const valid = run()
    expect(valid.code, valid.stderr).toBe(0)
    expect(valid.output).toBe('release_tag=v1.2.3\n')
    const evidence = { ...reports }
    if (scenario === 'missing') delete evidence.comparison
    if (scenario === 'coverage') evidence.comparison = { ...comparison, coverage_base_sha: '9'.repeat(40) }
    if (scenario === 'previous') evidence.previous = { ...previous, previous_release_sha: '8'.repeat(40) }
    if (scenario === 'draft') evidence.previous = { ...previous, candidate_draft_id: 43 }
    if (scenario === 'future') bound.schema_version = 2
    const invalid = run({}, scenario === 'downgrade' ? legacy : bound, evidence)
    expect(invalid.log).not.toContain('--method')
    expect(invalid.output).toBe('')
    expect(invalid.code).not.toBe(0)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('promotion verifies receipt provenance and all remote bytes before changing the draft', () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-promotion-'))
  try {
    const { run, release, receipt, legacy, tag, assets, sourceRun, metadata, head } = promotionFixture(directory)
    const valid = run()
    expect(valid.code, valid.stderr).toBe(0)
    expect(valid.output).toBe(`release_tag=${tag}\n`)
    const patch = 'api --method PATCH repos/fixture/release/releases/42 -F draft=false'
    const mutations = (log: string) => log.split('\n').filter(line => line.includes('--method'))
    expect(mutations(valid.log)).toEqual([`${patch} -f make_latest=true`])
    const previous = { candidate_sha: receipt.release_sha, previous_release_sha: '6'.repeat(40), candidate_version: '1.2.3', run_id: 123 }
    const comparison = { candidate_sha: previous.candidate_sha, previous_release_sha: previous.previous_release_sha, coverage_base_sha: '7'.repeat(40) }
    const historical = run({}, legacy, { previous, comparison })
    expect(historical.code, historical.stderr).toBe(0)
    const partial = run({}, legacy, { previous })
    expect(partial.log).not.toContain('--method')
    expect(partial.code).not.toBe(0)
    const backfill = run({ LATEST_RELEASE: JSON.stringify({ id: 55, tag_name: 'v1.2.10', draft: false, prerelease: false }) })
    expect(backfill.code, backfill.stderr).toBe(0)
    expect(mutations(backfill.log)).toEqual([`${patch} -f make_latest=false`])
    const first = run({ LATEST_STATUS: '404' })
    expect(first.code, first.stderr).toBe(0)
    expect(mutations(first.log)).toEqual([`${patch} -f make_latest=true`])
    for (const overrides of [{ LATEST_STATUS: '500' }, { LATEST_RELEASE: '{"tag_name":"v1.2.10"}' }]) {
      const uncertain = run(overrides)
      expect(uncertain.code).not.toBe(0)
      expect(uncertain.log).not.toContain('--method PATCH')
    }
    for (const badRun of [
      { ...sourceRun, head_branch: 'feature' }, { ...sourceRun, path: '.github/workflows/release-desktop.yml' },
      { ...sourceRun, conclusion: 'failure' }, { ...sourceRun, status: 'in_progress' },
      { ...sourceRun, run_attempt: 3 }, { ...sourceRun, head_repository: { id: 8 } },
    ]) {
      const result = run({ SOURCE_RUN: JSON.stringify(badRun) })
      expect(result.code, JSON.stringify(badRun)).not.toBe(0)
      expect(result.log).not.toMatch(/\/zip|--method PATCH/)
    }
    for (const changed of [
      [], [assets[0]], [...assets, { ...assets[0], name: 'extra.exe' }],
      [...assets.slice(0, -1), { ...assets.at(-1), digest: `sha256:${'b'.repeat(64)}` }],
      [...assets.slice(0, -1), { ...assets.at(-1), digest: null }], [...assets.slice(0, -1), { ...assets.at(-1), state: 'starter' }],
    ]) {
      const result = run({ ASSETS: JSON.stringify([changed]) })
      expect(result.code, JSON.stringify(changed)).not.toBe(0)
      expect(result.log).not.toContain('--method PATCH')
    }
    const invalidReleaseFields = [
      { id: 43 }, { id: '42' }, { tag_name: 'v2.0.0' }, { draft: 'true' }, { draft: null },
      { name: 'Edited' }, { name: null }, { body: metadata.body.trimEnd() }, { body: null },
      { prerelease: true }, { prerelease: 'false' }, { prerelease: undefined },
    ]
    for (const draft of [true, false]) {
      const current = { RELEASE: JSON.stringify({ ...release, draft }) }
      for (const changed of [
        ...invalidReleaseFields.map(fields => ({ RELEASE: JSON.stringify({ ...release, draft, ...fields }) })),
        { ARCHIVE: 'AAAA' }, { TAG_REF: JSON.stringify({ object: { type: 'commit', sha: head } }) },
        { ASSETS: JSON.stringify([[...assets, { ...assets[0], name: 'extra.apk' }]]) },
      ]) {
        const result = run({ ...current, ...changed })
        expect(result.code, JSON.stringify(changed)).not.toBe(0)
        expect(result.log).not.toContain('--method PATCH')
        expect(result.output).toBe('')
      }
      for (const changed of [{ release_sha: head }, { metadata: undefined }, { metadata: { ...metadata, prerelease: true } }]) {
        const result = run(current, { ...receipt, ...changed })
        expect(result.code).not.toBe(0)
        expect(result.log).not.toContain('--method PATCH')
        expect(result.output).toBe('')
      }
    }
    for (const fields of [{ id: 43 }, { draft: 'false' }, { body: 'Edited' }, { prerelease: true }]) {
      const invalidPatch = run({ PUBLISHED_RELEASE: JSON.stringify({ ...release, draft: false, ...fields }) })
      expect(invalidPatch.code).not.toBe(0)
      expect(invalidPatch.output).toBe('')
    }
    const lostResponse = run({ PATCH_RESPONSE_LOST: 'true' })
    expect(lostResponse.code).not.toBe(0)
    expect(lostResponse.output).toBe('')
    expect(mutations(lostResponse.log)).toEqual([`${patch} -f make_latest=true`])
    const reconciled = run({ RELEASE: JSON.stringify({ ...release, draft: false }) })
    expect(reconciled.code, reconciled.stderr).toBe(0)
    expect(reconciled.output).toBe(`release_tag=${tag}\n`)
    expect(reconciled.log).not.toContain('--method PATCH')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 20_000)

test('release recovery uses the main trusted publisher without creating a new version', () => {
  const { on, jobs } = workflow()
  expect(on.workflow_dispatch.inputs.release_tag).toMatchObject({ required: true, type: 'string' })
  expect(on.workflow_dispatch.inputs.release_sha).toMatchObject({ required: true, type: 'string' })
  expect(on.workflow_dispatch.inputs.prepare_draft).toMatchObject({ type: 'boolean', default: false })
  expect(Object.keys(on)).toEqual(['workflow_dispatch'])
  expect(jobs['release-please']).toBeUndefined()
  expect(jobs['resolve-release'].if).toBe("github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && !inputs.windows_repair && !inputs.desktop_repair")
  expect(jobs['publish-release'].if).toBe("always() && needs.resolve-release.result == 'success' && !inputs.staged_artifact_id")
  expect(jobs['publish-release'].uses).toBe('./.github/workflows/release-desktop.yml')
  expect(jobs['resolve-release'].outputs.release_id).toBe('${{ steps.resolve.outputs.release_id }}')
  expect(jobs['publish-release'].with).toMatchObject({
    official_release: true, draft: false, release_id: '${{ needs.resolve-release.outputs.release_id }}',
  })
  const resolver = jobs['resolve-release'].steps.find((step: { id?: string }) => step.id === 'resolve')
  expect(resolver.env.PREPARE_DRAFT).toBe('${{ inputs.prepare_draft }}')
  expect(resolver.env.EXPECTED_SHA).toBe('${{ inputs.release_sha }}')
  expect(resolver.env.RELEASE_TAG).toBe('${{ inputs.release_tag }}')
  expect(resolver.env.EVENT_NAME).toBe('${{ github.event_name }}')
  expect(resolver.env.WORKFLOW_REF).toBe('${{ github.ref }}')
  expect(resolver.env.STAGED_ARTIFACT_ID).toBe('${{ inputs.staged_artifact_id }}')
})

test('the v0.8.0 repair handoffs are mutually exclusive with draft publication and share its lock', () => {
  const { on, jobs } = workflow()
  expect(on.workflow_dispatch.inputs.windows_repair).toMatchObject({ type: 'boolean', default: false })
  expect(on.workflow_dispatch.inputs.desktop_repair).toMatchObject({ type: 'boolean', default: false })
  const job = jobs['desktop-repair']
  expect(job.steps[0]).toMatchObject({ if: 'inputs.joint_android == true', run: 'exit 1' })
  expect(job.if).toBe("github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && (inputs.windows_repair || inputs.desktop_repair)")
  expect(job.concurrency).toEqual(jobs['promote-release'].concurrency)
  expect(job.steps.find((step: any) => step.id === 'handoff').env).toMatchObject({
    DESKTOP_REPAIR: '${{ inputs.desktop_repair }}',
    WINDOWS_REPAIR: '${{ inputs.windows_repair }}',
    STAGED_ARTIFACT_ID: '${{ inputs.staged_artifact_id }}',
    RELEASE_SHA: '${{ inputs.release_sha }}',
    RELEASE_TAG: '${{ inputs.release_tag }}',
    PREPARE_DRAFT: '${{ inputs.prepare_draft }}',
  })
  expect(job.steps.find((step: any) => step.uses?.startsWith('actions/upload-artifact@')).if).toBe('!inputs.staged_artifact_id')
  expect(jobs['delivery-summary'].if).toContain('!inputs.windows_repair && !inputs.desktop_repair')
})

test('the workspace repair preserves earlier Windows originals and switches all feeds last', () => {
  expect(new Set(desktopNames).size).toBe(21)
  expect(desktopNames.slice(-3)).toEqual(['latest-linux.yml', 'latest-linux-arm64.yml', 'latest.yml'])
  expect(desktopNames).not.toContain('latest-mac.yml')
  const originals = desktopNames.map((name, id) => ({ name, id, size: 1, digest: 'old-' + id }))
  const retained = ['latest.yml.original', 'mobile-release-android.json', 'mobile.apk'].map((name, i) =>
    ({ name, id: i + 100, size: 1, digest: 'retained-' + i, state: 'uploaded' }))
  const pairs = originals.map(original => ({
    original, replacement: { name: original.name, digest: 'new-' + original.id, size: 2 },
  }))
  const old = [...originals.map(item => ({ ...item, state: 'uploaded' })), ...retained]
  const inventory = old.map(({ id, name, size, digest }) => ({ id, name, size, digest }))
  const assets = [...structuredClone(old), ...pairs.map(({ original, replacement }) => ({
    ...replacement, id: original.id + 200, name: original.name + '.pending', state: 'uploaded',
  }))]
  const snapshot = () => {
    const view = pairs.map(pair => inspectPair(pair, assets, '.before-workspace'))
    verifyInventory(inventory, assets, view)
    return view
  }
  const rename = (asset: { name: string }, name: string) => { asset.name = name }
  expect(() => switchRepairAssets(snapshot, (asset, name) => {
    rename(asset, name)
    if (name === 'latest-linux-arm64.yml' && asset.id >= 200) throw new Error('feed interrupted')
  })).toThrow('feed interrupted')
  expect(assets.slice(0, old.length)).toEqual(old)
  switchRepairAssets(snapshot, rename)
  expect(assets.slice(originals.length, old.length)).toEqual(retained)
  expect(snapshot().every(item => item.previous.name === item.name + '.before-workspace')).toBe(true)
  switchRepairAssets(snapshot, () => { throw new Error('unexpected write') })
  assets[originals.length + 1]!.digest = 'changed'
  expect(snapshot).toThrow()
})

test('Windows handoff preserves both IDs, recovers lost responses and switches the channel last', () => {
  const pairs = ['x64.exe', 'arm64.exe', 'latest.yml'].map((name, id) => ({
    original: { name, id, digest: 'old-' + id, size: 1 },
    replacement: { name, digest: 'new-' + id, size: 2 },
  }))
  const assets = pairs.flatMap(({ original, replacement }) => [
    { ...original, state: 'uploaded' },
    { ...replacement, id: original.id + 10, name: replacement.name + '.pending', state: 'uploaded' },
  ])
  const snapshot = () => pairs.map(pair => inspectPair(pair, assets))
  const before = structuredClone(assets)
  const calls: string[] = []
  function rename(asset: { id: number, name: string }, name: string) {
    if (asset.name === name) return
    expect(assets.some(item => item.name === name)).toBe(false)
    asset.name = name
    calls.push(name)
  }
  expect(() => switchRepairAssets(snapshot, (asset, name) => {
    rename(asset, name)
    if (name === 'arm64.exe') throw new Error('lost response')
  })).toThrow('lost response')
  expect(assets).toEqual(before)
  assets[0]!.name += '.original'
  switchRepairAssets(snapshot, rename)
  expect(calls.at(-1)).toBe('latest.yml')
  for (const { previous, current, name } of snapshot()) {
    expect(previous.name).toBe(name + '.original')
    expect(current?.name).toBe(name)
  }
  switchRepairAssets(snapshot, () => { throw new Error('unexpected write') })
  for (const change of [{ digest: 'changed' }, { size: 0 }, { state: 'starter' }]) {
    expect(() => inspectPair(pairs[0]!, [assets[0]!, { ...assets[1]!, ...change }])).toThrow()
  }
  expect(() => inspectPair(pairs[0]!, [{ ...assets[0]!, id: 123 }, assets[1]!])).toThrow()
})

test('official recovery preserves signed macOS notarization and Gatekeeper checks', () => {
  const steps = parse(readFileSync('.github/workflows/release-desktop.yml', 'utf8')).jobs.build.steps
  const step = (name: string) => steps.find((item: { name: string }) => item.name === name)
  expect(step('Build signed macOS Electron release artifacts').env.MACOS_NOTARIZE).toBe("${{ inputs.official_release == true || github.event_name != 'workflow_dispatch' || inputs.notarize_macos }}")
  expect(step('Verify macOS launch policy').if).toBe("matrix.smoke_platform == 'macos' && needs.signing-preflight.outputs.macos_signed == 'true' && (inputs.official_release == true || github.event_name != 'workflow_dispatch' || inputs.notarize_macos == true)")
  expect(step('Warn macOS notarization skipped').if).toContain('inputs.official_release != true')
})

test('release preparation pins a unique draft ID and never recreates a missing draft on retry', () => {
  const script = workflow().jobs['resolve-release'].steps.find((step: { id?: string }) => step.id === 'resolve').run
  const root = mkdtempSync(join(tmpdir(), 'release-prepare-'))
  const output = join(root, 'output')
  const writes = join(root, 'writes')
  const delays = join(root, 'delays')
  try {
    writeFileSync(join(root, 'git'), `#!/bin/bash
case "$*" in
  'merge-base '*) exit 0 ;;
  'show-ref '*) [[ "$TAG_EXISTS" == true ]] ;;
  'show '*:desktop/package.json) echo '{"version":"1.2.3"}' ;;
  'show '*:.release-please-manifest.json) echo "$MANIFEST" ;;
  'show '*:release-notes/v1.2.3.md) printf '%s\\n' "$NOTES" ;;
  'rev-parse '*) echo "$EXPECTED_SHA" ;;
  *) exit 88 ;;
esac
`, { mode: 0o700 })
    writeFileSync(join(root, 'sleep'), `#!/bin/bash
echo "$1" >> "$HOME/delays"
`, { mode: 0o700 })
    writeFileSync(join(root, 'gh'), `#!/bin/bash
case "$1 $2" in
  'api --method') echo tag >> "$HOME/writes"; echo "$EXPECTED_SHA" ;;
  'release create') echo draft >> "$HOME/writes" ;;
  'api repos/fixture/release/releases?per_page=100')
    if ! grep -qx draft "$HOME/writes"; then echo "$DRAFTS"
    elif [[ "$DELAY_INDEX" == true && ! -s "$HOME/delays" ]]; then echo '[[]]'
    else echo "$CREATED"; fi ;;
  *) exit 88 ;;
esac
`, { mode: 0o700 })
    const draft = { tag_name: 'v1.2.3', id: 42, draft: true }
    const pages = JSON.stringify([[draft]])
    const run = (
      attempt: string,
      initial: string,
      created = pages,
      tagExists = true,
      overrides: { MANIFEST?: string; NOTES?: string; DELAY_INDEX?: string } = {},
    ) => {
      writeFileSync(writes, '')
      writeFileSync(output, '')
      writeFileSync(delays, '')
      return Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', script], {
        cwd: root, env: {
          HOME: root, RUNNER_TEMP: root, CLAUDE_CONFIG_DIR: root, PATH: root + ':' + process.env.PATH, GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: 'fixture/release', GITHUB_RUN_ATTEMPT: attempt, PREPARE_DRAFT: 'true', RELEASE_TAG: 'v1.2.3',
          EXPECTED_SHA: '1'.repeat(40), EVENT_NAME: 'workflow_dispatch', WORKFLOW_REF: 'refs/heads/main', STAGED_ARTIFACT_ID: '',
          DRAFTS: initial, CREATED: created, TAG_EXISTS: String(tagExists),
          MANIFEST: '{"desktop":"1.2.3"}', NOTES: '# EchoFlow AgentMates v1.2.3\r\n\r\nFixture notes', ...overrides,
        },
      })
    }
    for (const files of [
      { MANIFEST: '{"desktop":"1.2.2"}' },
      { MANIFEST: '{}' },
      { NOTES: '# EchoFlow AgentMates v1.2.30\n\nFixture notes' },
      { NOTES: 'Wrong title\n# EchoFlow AgentMates v1.2.3\nFixture notes' },
      { NOTES: '# EchoFlow AgentMates v1.2.3\n\n  ' },
    ]) {
      const result = run('1', '[[]]', pages, false, files)
      expect(result.exitCode, JSON.stringify(files)).not.toBe(0)
      expect(readFileSync(writes, 'utf8')).toBe('')
      expect(readFileSync(output, 'utf8')).toBe('')
    }
    const retry = run('2', '[[]]')
    expect(readFileSync(writes, 'utf8')).toBe('')
    expect(retry.exitCode).not.toBe(0)
    expect(run('2', pages, pages, false).exitCode).not.toBe(0)
    expect(readFileSync(writes, 'utf8')).toBe('')
    for (const initial of ['[[]]', pages]) {
      const result = run('1', initial)
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      expect(readFileSync(writes, 'utf8')).toBe(initial === pages ? '' : 'draft\n')
      expect(readFileSync(output, 'utf8')).toContain('release_id=42\n')
      expect(readFileSync(delays, 'utf8')).toBe('')
    }
    const lagged = run('1', '[[]]', pages, false, { DELAY_INDEX: 'true' })
    expect(lagged.exitCode, lagged.stderr.toString()).toBe(0)
    expect(readFileSync(writes, 'utf8')).toBe('tag\ndraft\n')
    expect(readFileSync(delays, 'utf8')).toBe('1\n')
    expect(readFileSync(output, 'utf8')).toContain('release_id=42\n')
    for (const invalid of ['invalid json', JSON.stringify([[{ ...draft, draft: false }]]), JSON.stringify([[draft], [draft]])]) {
      expect(run('1', '[[]]', invalid).exitCode).not.toBe(0)
      expect(readFileSync(delays, 'utf8')).toBe('')
      expect(readFileSync(output, 'utf8')).toBe('')
    }
    expect(run('1', '[[]]', '[[]]').exitCode).not.toBe(0)
    expect(readFileSync(delays, 'utf8')).toBe('1\n2\n4\n8\n')
    expect(readFileSync(writes, 'utf8')).toBe('draft\n')
    expect(readFileSync(output, 'utf8')).toBe('')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('release recovery rejects wrong refs, tag identity, off-main commits and invalid drafts', () => {
  const script = workflow().jobs['resolve-release'].steps.find((step: { id?: string }) => step.id === 'resolve').run
  const directory = mkdtempSync(join(tmpdir(), 'release-recovery-'))
  const output = join(directory, 'output')
  const env = { PATH: `${directory}:${process.env.PATH}`, HOME: directory, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: directory, env })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return result.stdout.toString().trim()
  }
  try {
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Release fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    mkdirSync(join(directory, 'desktop'))
    mkdirSync(join(directory, 'release-notes'))
    writeFileSync(join(directory, 'desktop/package.json'), JSON.stringify({ version: '1.2.3' }))
    writeFileSync(join(directory, '.release-please-manifest.json'), JSON.stringify({ desktop: '1.2.3' }))
    writeFileSync(join(directory, 'release-notes/v1.2.3.md'), '# EchoFlow AgentMates v1.2.3\n\nFixture notes')
    git('add', 'desktop', 'release-notes', '.release-please-manifest.json')
    git('commit', '-qm', 'release')
    const sha = git('rev-parse', 'HEAD')
    git('tag', '-a', 'v1.2.3', '-m', 'release')
    git('update-ref', 'refs/remotes/origin/main', sha)
    git('switch', '-qc', 'unmerged')
    git('commit', '-qm', 'not on main', '--allow-empty')
    const unmerged = git('rev-parse', 'HEAD')
    git('tag', 'v1.2.4')
    const mutations = join(directory, 'mutations')
    writeFileSync(join(directory, 'gh'), `#!/usr/bin/env bash
set -eu
[[ "$FAKE_API_FAILURE" != true ]] || exit 17
case "$1 $2" in
  "api --method")
    [[ "$3" == POST && "$4" == repos/fixture/release/git/refs && "$6" == "ref=refs/tags/$RELEASE_TAG" && "$8" == "sha=$EXPECTED_SHA" ]]
    echo tag >> "$MUTATIONS"
    echo "$EXPECTED_SHA" ;;
  "release create")
    [[ "$3" == "$RELEASE_TAG" && "$4" == --verify-tag && "$5" == --draft && "$8" == --notes-file ]]
    grep -qx 'Fixture notes' "$9"
    echo draft >> "$MUTATIONS" ;;
  "api repos/fixture/release/releases?per_page=100")
    if grep -qx draft "$MUTATIONS"; then echo '[[{"tag_name":"v1.2.3","id":42,"draft":true}]]'
    else echo "$FAKE_RELEASE_PAGES"; fi ;;
  *) exit 2 ;;
esac
`)
    chmodSync(join(directory, 'gh'), 0o755)
    const release = { id: 42, tag_name: 'v1.2.3', draft: true }
    const run = (overrides: NodeJS.ProcessEnv = {}) => {
      writeFileSync(mutations, '')
      writeFileSync(output, '')
      const result = Bun.spawnSync(['bash', '-e', '-o', 'pipefail', '-c', script], {
        cwd: directory,
        env: {
          ...env, RUNNER_TEMP: directory, MUTATIONS: mutations, PREPARE_DRAFT: 'false', EXPECTED_SHA: sha, RELEASE_TAG: 'v1.2.3', EVENT_NAME: 'workflow_dispatch',
          WORKFLOW_REF: 'refs/heads/main', GITHUB_OUTPUT: output, GITHUB_REPOSITORY: 'fixture/release',
          CLAUDE_CONFIG_DIR: directory, STAGED_ARTIFACT_ID: '', GITHUB_RUN_ATTEMPT: '1',
          FAKE_RELEASE_PAGES: JSON.stringify([[], [release]]), FAKE_API_FAILURE: 'false', ...overrides,
        },
      })
      return { code: result.exitCode, stderr: result.stderr.toString(), output: readFileSync(output, 'utf8') }
    }
    const valid = run()
    expect(valid.code, valid.stderr).toBe(0)
    const identity = `release_tag=v1.2.3\nrelease_sha=${sha}\n`
    expect(valid.output).toBe(identity + 'release_id=42\n')
    const invalidInputs: Record<string, string>[] = [
      { EVENT_NAME: 'push' },
      { WORKFLOW_REF: 'refs/heads/feature' },
      { RELEASE_TAG: 'main' },
      { EXPECTED_SHA: 'invalid' },
      { EXPECTED_SHA: unmerged },
      { RELEASE_TAG: 'v1.2.4', EXPECTED_SHA: unmerged },
      { FAKE_API_FAILURE: 'true' },
      { FAKE_RELEASE_PAGES: '[[]]' },
      { FAKE_RELEASE_PAGES: JSON.stringify([[{ ...release, draft: false }]]) },
      { FAKE_RELEASE_PAGES: JSON.stringify([[release], [release]]) },
      { FAKE_RELEASE_PAGES: JSON.stringify([[{ ...release, id: 0 }]]) },
      { FAKE_RELEASE_PAGES: 'invalid json' },
    ]
    for (const overrides of invalidInputs) {
      const result = run(overrides)
      expect(result.code, JSON.stringify(overrides)).not.toBe(0)
      expect(result.output).toBe('')
    }
    // Promotion checks the receipt's exact release ID instead of the staging-only draft lookup.
    const promotion = run({ STAGED_ARTIFACT_ID: '456', FAKE_RELEASE_PAGES: JSON.stringify([[{ ...release, draft: false }]]) })
    expect(promotion.code, promotion.stderr).toBe(0)
    expect(promotion.output).toBe(identity)
    expect(run({ STAGED_ARTIFACT_ID: '456', EXPECTED_SHA: unmerged }).code).not.toBe(0)

    const prepare = { PREPARE_DRAFT: 'true', FAKE_RELEASE_PAGES: '[[]]' }
    const joint = { JOINT_ANDROID: 'true', WORKFLOW_SHA: sha, GITHUB_SHA: sha }
    const jointDraft = run({ ...joint, FAKE_RELEASE_PAGES: JSON.stringify([[{ ...release, assets: [] }]]) })
    expect(jointDraft.code, jointDraft.stderr).toBe(0)
    expect(jointDraft.output).toBe(valid.output)
    expect(run({ ...joint, STAGED_ARTIFACT_ID: '456', GITHUB_SHA: unmerged, WORKFLOW_SHA: unmerged }).code).toBe(0)
    expect(run(prepare).code).toBe(0)
    expect(readFileSync(mutations, 'utf8').trim()).toBe('draft')
    expect(run({ PREPARE_DRAFT: 'true' }).code).toBe(0)
    expect(readFileSync(mutations, 'utf8')).toBe('')
    git('tag', '-d', 'v1.2.3')
    for (const invalid of [
      { ...joint, WORKFLOW_SHA: unmerged }, { ...joint, GITHUB_SHA: unmerged },
      { ...joint, FAKE_RELEASE_PAGES: JSON.stringify([[{ ...release, assets: [{ name: 'partial' }] }]]) },
      { STAGED_ARTIFACT_ID: '456' }, { RELEASE_TAG: 'v1.2.5' }, { EXPECTED_SHA: unmerged },
      { FAKE_API_FAILURE: 'true' }, { FAKE_RELEASE_PAGES: JSON.stringify([[{ ...release, draft: false }]]) },
    ]) {
      expect(run({ ...prepare, ...invalid }).code).not.toBe(0)
      expect(readFileSync(mutations, 'utf8')).toBe('')
    }
    const first = run(prepare)
    expect(first.code, first.stderr).toBe(0)
    expect(first.output).toBe(valid.output)
    expect(readFileSync(mutations, 'utf8').trim().split('\n')).toEqual(['tag', 'draft'])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
