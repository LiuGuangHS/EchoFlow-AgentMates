import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { zipSync } from 'fflate'
import { parse, stringify } from 'yaml'
import { createCuHelperBuildEnv } from '../../desktop/scripts/cu-helper-build-target'
import { codesignTimestampArgument, resolveStableSigningIdentity } from '../../desktop/scripts/sign-identity'
import { freezeUpgradeRelease, verifyDesktopUpgrade } from '../../desktop/scripts/verify-desktop-upgrade'
import { PRODUCT_IDENTITY } from '../../src/utils/productIdentity.generated'
import { LEGACY_INTERNAL_DIRNAMES, legacyEnvName } from '../../src/shared/brandCompatibility'
import { fingerprintInputs } from '../mobile-release'
import { upgradePackages } from '../quality-gate/package-smoke/previous'
import { mergeUpdateMetadataArtifacts } from '../release-update-metadata'
import { createSandboxedTestEnvironment, resolveTestNodeExecutable } from './test-environment'
import { releaseAssetBytes } from './release-asset-fixture'
import { removeWindowsInstallerFixture, runWindowsSmokeFixture } from './windows-installer-fixture'

describe('release desktop workflow', () => {
  function readReleaseWorkflow() {
    return readFileSync('.github/workflows/release-desktop.yml', 'utf8').replaceAll('\r\n', '\n')
  }

  function extractJob(workflow: string, jobName: string) {
    return workflow.match(
      new RegExp(`${jobName}:[\\s\\S]*?(?:\\n {2}[a-zA-Z0-9_-]+:|$)`),
    )?.[0]
  }

  function extractStep(workflow: string, stepName: string) {
    return workflow.match(
      new RegExp(`- name: ${stepName}[\\s\\S]*?(?:\\n\\s{6}- name:|$)`),
    )?.[0]
  }

  const electronBuilderCli = 'node ./node_modules/electron-builder/out/cli/cli.js ${{ matrix.builder_args }} --publish never'

  type MatrixRow = { label: string, builder_args: string, arch: string }
  type ArtifactConfig = { artifactName?: string }

  const RELEASE_CHANNELS: Record<string, string> = {
    'macOS-ARM64': 'latest-mac.yml',
    'macOS-x64': 'latest-mac.yml',
    'Linux-x64': 'latest-linux.yml',
    'Linux-ARM64': 'latest-linux-arm64.yml',
    'Windows-x64': 'latest.yml',
    'Windows-ARM64': 'latest.yml',
  }
  const TARGET_EXTENSIONS: Record<string, string> = { dmg: 'dmg', zip: 'zip', nsis: 'exe', AppImage: 'AppImage', deb: 'deb', rpm: 'rpm' }
  // Config keys electron-builder reads target options from; the mac zip has none.
  const TARGET_CONFIG_KEYS: Record<string, string> = { dmg: 'dmg', nsis: 'nsis', AppImage: 'appImage', deb: 'deb', rpm: 'rpm' }

  function releaseMatrix(): MatrixRow[] {
    return parse(readReleaseWorkflow()).jobs.build.strategy.matrix.include
  }

  // builder-util getArtifactArchName: ${arch} is spelled per Linux package format.
  function artifactArchName(arch: string, ext: string) {
    if (arch === 'x64' && (ext === 'AppImage' || ext === 'rpm')) return 'x86_64'
    if (arch === 'x64' && ext === 'deb') return 'amd64'
    if (arch === 'arm64' && ext === 'rpm') return 'aarch64'
    return arch
  }

  // The file names electron-builder writes for one matrix row: target options
  // win over platform options, and `-c.<key>.artifactName=` overrides from the
  // row's builder_args win over desktop/package.json at the same level.
  function packagedAssetNames(row: MatrixRow, version: string) {
    const build = JSON.parse(readFileSync('desktop/package.json', 'utf8')).build as
      Record<string, ArtifactConfig | undefined> & { artifactName?: string }
    const overrides = new Map(
      [...row.builder_args.matchAll(/'-c\.([A-Za-z]+)\.artifactName=([^']+)'/g)].map(match => [match[1], match[2]]),
    )
    const [, platformKey, targetList] = row.builder_args.match(/--(mac|win|linux) ([A-Za-z ]+?) --/) ?? []
    expect(platformKey, row.label).toBeTruthy()
    const arch = row.builder_args.includes('--arm64') ? 'arm64' : 'x64'
    return targetList.split(' ').map((target) => {
      const ext = TARGET_EXTENSIONS[target]
      const targetKey = TARGET_CONFIG_KEYS[target]
      const pattern = (targetKey ? overrides.get(targetKey) ?? build[targetKey]?.artifactName : undefined)
        ?? overrides.get(platformKey) ?? build[platformKey]?.artifactName ?? build.artifactName
      expect(pattern, `${row.label} ${target}`).toBeTruthy()
      return pattern!.replace(/\$\{(\w+)\}/g, (_, macro: string) => {
        if (macro === 'version') return version
        if (macro === 'ext') return ext
        if (macro === 'os') return platformKey
        if (macro === 'arch') return artifactArchName(arch, ext)
        throw new Error(`Unexpected artifactName macro ${macro}`)
      })
    })
  }

  // electron-updater 6.8.3 out/providers/Provider.js findFile: among files with
  // the extension, prefer one whose name contains process.arch.
  function findUpdateFile(urls: string[], extension: string, processArch: string, not?: string[]) {
    const filtered = urls.filter(url => url.toLowerCase().endsWith(`.${extension.toLowerCase()}`))
    const result = filtered.find(url => url.includes(processArch)) ?? filtered[0]
    if (result) return result
    if (!not) return urls[0]
    return urls.find(url => !not.some(ext => url.toLowerCase().endsWith(`.${ext.toLowerCase()}`)))
  }

  // electron-updater 6.8.3 out/MacUpdater.js doDownloadUpdate: Apple Silicon
  // (including an x64 build under Rosetta) keeps only files named "arm64",
  // Intel drops them, then the zip is chosen.
  function pickMacUpdate(urls: string[], isArm64Mac: boolean, processArch: string) {
    const isArm64 = (url: string) => url.includes('arm64')
    const files = isArm64Mac && urls.some(isArm64)
      ? urls.filter(url => isArm64(url))
      : urls.filter(url => !isArm64(url))
    return findUpdateFile(files, 'zip', processArch, ['pkg', 'dmg'])
  }

  test('release runs never cancel in-progress publication while development builds remain latest-wins', () => {
    const release = parse(readReleaseWorkflow())
    expect(release.concurrency).toEqual({
      group: 'release-desktop-${{ github.ref }}',
      queue: 'max',
      'cancel-in-progress': false,
    })
    expect(release.on.push.tags).toEqual(['v*.*.*'])
    expect(release.on.workflow_call.inputs.official_release.type).toBe('boolean')
    expect(release.on.workflow_dispatch.inputs.draft.default).toBe(true)
    const development = parse(readFileSync('.github/workflows/build-desktop-dev.yml', 'utf8'))
    expect(development.concurrency['cancel-in-progress']).toBe(true)
    expect(development.concurrency.group).toStartWith('build-desktop-dev-')
  })

  test('delivery summary always reports publication, site sync and native pipeline outcomes without claiming delivery', () => {
    const workflow = parse(readFileSync('.github/workflows/release-please.yml', 'utf8'))
    const job = workflow.jobs['delivery-summary']
    expect(job).toBeDefined()
    expect(job.if).toMatch(/^always\(\).*inputs\.staged_artifact_id/)
    expect(job.needs).toEqual(['promote-release', 'site-release-sync', 'release-mobile'])
    expect(job.permissions).toEqual({})
    expect(job.steps).toHaveLength(1)
    const step = job.steps[0]
    expect(step.env).toMatchObject({
      DESKTOP_RESULT: '${{ needs.promote-release.result }}',
      SITE_RESULT: '${{ needs.site-release-sync.result }}',
      MOBILE_RESULT: '${{ needs.release-mobile.result }}',
      MOBILE_ENABLED: '${{ vars.MOBILE_RELEASE_ENABLED }}',
      MOBILE_PLATFORM: "${{ vars.MOBILE_RELEASE_PLATFORM || 'all' }}",
      RECEIPT_ID: '${{ inputs.staged_artifact_id }}',
    })
    expect(step.run).not.toContain('${{')
    const root = mkdtempSync(join(tmpdir(), 'delivery-summary-'))
    try {
      for (const [result, platform, official] of [['skipped', 'all', 'false'], ['failure', 'all', 'true'], ['success', 'android', 'true'], ['cancelled', 'ios', 'true']]) {
        const summary = join(root, 'summary.md')
        writeFileSync(summary, '')
        const run = Bun.spawnSync(['bash', '-euo', 'pipefail', '-c', step.run], {
          env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root, CLAUDE_CONFIG_DIR: root,
            GITHUB_STEP_SUMMARY: summary, DESKTOP_RESULT: result, SITE_RESULT: result,
            MOBILE_RESULT: result, MOBILE_ENABLED: official, MOBILE_PLATFORM: platform, RECEIPT_ID: '456' },
        })
        expect(run.exitCode, run.stderr.toString()).toBe(0)
        const text = readFileSync(summary, 'utf8')
        expect(text).toContain(`| Desktop publication job | ${result}`)
        expect(text).toContain(`| Site release sync | ${result} |`)
        for (const native of ['android', 'ios']) {
          expect(text).toContain(`| ${native} pipeline | ${platform === 'all' || platform === native ? result : 'skipped (not selected)'}`)
        }
        expect(text).toContain(`Mobile enabled: ${official}; requested platforms: ${platform}; requested promotion receipt: 456`)
        expect(text).toContain('Aggregate mobile pipeline result is not proof of APK delivery or TestFlight availability')
        expect(text).toContain('Per-platform results and delivery records must be checked in Release Mobile')
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('site release sync receives the exact promoted release tag', () => {
    const workflow = parse(readFileSync('.github/workflows/release-please.yml', 'utf8'))
    const job = workflow.jobs['site-release-sync']
    expect(job.uses).toBe('./.github/workflows/deploy-docs.yml')
    expect(job.with).toEqual({ release_tag: '${{ needs.promote-release.outputs.release_tag }}' })
  })

  test('release packaging does not run the PR-quality gate', () => {
    const workflow = readReleaseWorkflow()

    // Release uses explicit verification groups feeding release-verify-gate,
    // not a direct `bun run verify`; publication dependencies are tested below.
    expect(workflow).not.toContain('quality-preflight')
    expect(workflow).not.toContain('bun run verify')
    expect(workflow).toContain('name: Build (${{ matrix.label }})')
  })

  test('release guidance distinguishes tag creation from trusted official publication', () => {
    const releaseScript = readFileSync('scripts/release.ts', 'utf8')
    const releaseWorkflow = readReleaseWorkflow()
    const releasePleaseWorkflow = readFileSync('.github/workflows/release-please.yml', 'utf8')
    const guidance = [
      readFileSync('docs/internals/contributing.md', 'utf8'),
      readFileSync('docs/en/internals/contributing.md', 'utf8'),
    ]

    expect(releaseScript).toContain('Tag created locally; this does not publish a release.')
    expect(releaseScript).not.toContain('Push the tag (main itself is not pushed)')
    expect(releasePleaseWorkflow).toContain('uses: ./.github/workflows/release-desktop.yml')
    expect(releasePleaseWorkflow).toContain('official_release: true')
    expect(releaseWorkflow).toContain('inputs.official_release == true')
    expect(guidance[0]).toContain('Release Please')
    expect(guidance[0]).toContain('不会发布正式版本')
    expect(guidance[0]).not.toContain('tag 推送会触发 `Release Desktop`')
    expect(guidance[1]).toContain('Release Please')
    expect(guidance[1]).toContain('does not publish an official release')
    expect(guidance[1]).not.toContain('tag push triggers `Release Desktop`')
  })

  test('version tags have exactly one desktop release publisher', () => {
    const releasePublishers = readdirSync('.github/workflows')
      .filter(fileName => fileName.endsWith('.yml'))
      .filter((fileName) => {
        const workflow = readFileSync(`.github/workflows/${fileName}`, 'utf8')
        return workflow.includes("tags: ['v*.*.*']")
          && (workflow.includes('softprops/action-gh-release@v2') || workflow.includes('https://uploads.github.com/'))
      })

    expect(releasePublishers).toEqual(['release-desktop.yml'])
  })

  test('desktop builds retain installer diagnostics without accepting missing installers', () => {
    for (const workflowPath of [
      '.github/workflows/build-desktop-dev.yml',
      '.github/workflows/release-desktop.yml',
    ]) {
      const workflow = readFileSync(workflowPath, 'utf8')
      const step = extractStep(workflow, 'Upload Windows installer diagnostics')
      expect(step).toContain("if: always() && matrix.smoke_platform == 'windows' && matrix.arch == 'x64'")
      expect(step).toContain('actions/upload-artifact@v6')
      expect(step).toContain('path: desktop/build-artifacts/electron/windows-installer-smoke-x64/')
      expect(step).toContain('retention-days: 14')
    }
    const dev = readFileSync('.github/workflows/build-desktop-dev.yml', 'utf8')
    expect(extractStep(dev, 'Upload artifacts')).toContain('if-no-files-found: error')
  })

  test('desktop build workflows keep Bun compile cache on the runner work drive', () => {
    for (const workflowPath of [
      '.github/workflows/build-desktop-dev.yml',
      '.github/workflows/release-desktop.yml',
    ]) {
      const workflow = readFileSync(workflowPath, 'utf8')
      for (const stepName of ['Build sidecars']) {
        const step = workflow.match(
          new RegExp(`- name: ${stepName}[\\s\\S]*?(?:\\n\\s{6}- name:|\\n\\s*with:|$)`),
        )?.[0]

        expect(step, `${workflowPath} ${stepName}`).toContain(
          'BUN_INSTALL_CACHE_DIR: ${{ runner.temp }}/bun-install-cache',
        )
        expect(step, `${workflowPath} ${stepName}`).toContain(
          'SIDECAR_TARGET_TRIPLE: ${{ matrix.target_triple }}',
        )
      }

      if (workflowPath === '.github/workflows/release-desktop.yml') {
        expect(workflow).toContain('Build signed macOS Electron release artifacts')
        expect(workflow).toContain('Build unsigned Electron release artifacts')
      } else {
        expect(workflow).toContain('Build Electron app')
        expect(workflow).toContain(electronBuilderCli)
      }
      expect(workflow).toContain('smoke_platform')
      expect(workflow).toContain('bun run test:package-smoke --platform ${{ matrix.smoke_platform }} --arch ${{ matrix.arch }} --package-kind release --artifacts-dir desktop/build-artifacts/electron')
      expect(workflow).not.toContain('tauri-apps/tauri-action@v0')
    }
  })

  test('desktop build workflows install the Bun version declared by packageManager', () => {
    for (const workflowPath of [
      '.github/workflows/build-desktop-dev.yml',
      '.github/workflows/release-desktop.yml',
    ]) {
      const workflow = readFileSync(workflowPath, 'utf8')
      const setupBunStepCount = workflow.match(/uses: oven-sh\/setup-bun@v2/g)?.length ?? 0
      const packageVersionCount = workflow.match(/bun-version-file: package\.json/g)?.length ?? 0

      expect(setupBunStepCount, workflowPath).toBeGreaterThan(0)
      expect(packageVersionCount, workflowPath).toBe(setupBunStepCount)
      expect(workflow, workflowPath).not.toContain('bun-version: latest')
    }
  })

  test('Windows x64 builds execute the compiled sidecar before packaging', () => {
    for (const workflowPath of [
      '.github/workflows/build-desktop-dev.yml',
      '.github/workflows/release-desktop.yml',
    ]) {
      const workflow = readFileSync(workflowPath, 'utf8')
      const smokeStep = extractStep(workflow, 'Verify compiled Windows sidecar startup')

      expect(smokeStep, workflowPath).toContain(
        "if: matrix.smoke_platform == 'windows' && matrix.arch == 'x64'",
      )
      expect(smokeStep, workflowPath).toContain('working-directory: desktop')
      expect(smokeStep, workflowPath).toContain("ECHOFLOW_COMPILED_SIDECAR_SMOKE_STARTS: '20'")
      expect(readFileSync('desktop/scripts/build-sidecars.test.ts', 'utf8'))
        .toContain('process.env.ECHOFLOW_COMPILED_SIDECAR_SMOKE_STARTS')
      expect(smokeStep, workflowPath).toContain('bun run test:compiled-sidecar-smoke')
      expect(workflow.indexOf('Build sidecars'), workflowPath).toBeLessThan(
        workflow.indexOf('Verify compiled Windows sidecar startup'),
      )
      expect(workflow.indexOf('Verify compiled Windows sidecar startup'), workflowPath)
        .toBeLessThan(workflow.indexOf('Build renderer and Electron bundles'))
    }
  })

  test.each(['build-desktop-dev', 'release-desktop'])('%s freezes every workspace install while retaining cross-architecture desktop addons', name => {
    const steps = parse(readFileSync(`.github/workflows/${name}.yml`, 'utf8')).jobs.build.steps as Array<{
      run?: string
      'working-directory'?: string
    }>
    const build = steps.findIndex(step => step.run === 'bun run build:sidecars')
    for (const workspace of [undefined, 'desktop', 'adapters', 'mobile']) {
      const install = steps.findIndex(step => step['working-directory'] === workspace && step.run?.startsWith('bun install'))
      expect(install, workspace ?? 'root').toBeGreaterThanOrEqual(0)
      expect(install).toBeLessThan(build)
      expect(steps[install].run).toBe(workspace === 'desktop' ? 'bun install --frozen-lockfile --cpu="*"' : 'bun install --frozen-lockfile')
    }
  })

  test('release publication freezes its root dependencies before using release helpers', () => {
    const steps = parse(readReleaseWorkflow()).jobs['publish-release'].steps as Array<{
      run?: string
      'working-directory'?: string
    }>
    const installs = steps.filter(step => step.run?.startsWith('bun install'))
    expect(installs).toHaveLength(1)
    expect(installs[0]['working-directory']).toBeUndefined()
    expect(installs[0].run).toBe('bun install --frozen-lockfile')
    const helper = steps.findIndex(step => step.run?.includes('bun run scripts/'))
    expect(helper).toBeGreaterThan(steps.indexOf(installs[0]))
  })

  test('recovery pins release tools separately from the candidate build and notes', () => {
    const jobs = parse(readReleaseWorkflow()).jobs
    for (const [job, consumer] of [['release-contract', 'freeze'], ['build', 'previous-installer']] as const) {
      const steps = jobs[job].steps
      const checkout = steps.findIndex((step: { with?: { path?: string } }) => step.with?.path === 'release-tools')
      expect(steps[checkout]).toMatchObject({
        uses: 'actions/checkout@v5', with: { ref: '${{ github.workflow_sha }}', 'persist-credentials': false },
      })
      const install = steps.findIndex((step: { run?: string, 'working-directory'?: string }) =>
        step['working-directory'] === 'release-tools' && step.run === 'bun install --frozen-lockfile')
      expect(install).toBeGreaterThan(checkout)
      expect(install).toBeLessThan(steps.findIndex((step: { id?: string }) => step.id === consumer))
      expect(steps.find((step: { uses?: string }) => step.uses === 'actions/checkout@v5').with.ref)
        .toBe('${{ inputs.release_sha || github.sha }}')
    }
    const steps = jobs['publish-release'].steps
    const checkouts = steps.filter((step: { uses?: string }) => step.uses === 'actions/checkout@v5')
    expect(checkouts[0].with.ref).toBe('${{ github.workflow_sha }}')
    expect(checkouts[0].with.path).toBeUndefined()
    expect(checkouts[1].with).toMatchObject({ path: 'candidate', ref: '${{ inputs.release_sha || github.sha }}' })
    for (const id of ['version', 'release_notes']) {
      expect(steps.find((step: { id?: string }) => step.id === id)['working-directory']).toBe('candidate')
    }
  })

  test('desktop build workflows install the phone app before building the renderer', () => {
    // `bun run build` exports mobile/ into dist/m; without its packages the build fails.
    for (const workflowPath of [
      '.github/workflows/build-desktop-dev.yml',
      '.github/workflows/release-desktop.yml',
    ]) {
      const workflow = readFileSync(workflowPath, 'utf8')
      const installStep = extractStep(workflow, 'Install mobile dependencies')

      expect(installStep, workflowPath).toContain('working-directory: mobile')
      expect(installStep, workflowPath).toContain('bun install --frozen-lockfile')
      expect(workflow.indexOf('Install mobile dependencies'), workflowPath)
        .toBeLessThan(workflow.indexOf('Build renderer and Electron bundles'))
    }
  })

  test('desktop build workflows prepare the pinned ripgrep asset before sidecars', () => {
    for (const workflowPath of [
      '.github/workflows/build-desktop-dev.yml',
      '.github/workflows/release-desktop.yml',
    ]) {
      const workflow = readFileSync(workflowPath, 'utf8')
      const prepareStep = extractStep(workflow, 'Prepare bundled ripgrep')

      expect(prepareStep, workflowPath).toContain(
        'SIDECAR_TARGET_TRIPLE: ${{ matrix.target_triple }}',
      )
      expect(prepareStep, workflowPath).toContain('bun run prepare:ripgrep')
      expect(workflow.indexOf('Prepare bundled ripgrep')).toBeLessThan(
        workflow.indexOf('Build sidecars'),
      )
    }
  })

  test('Linux desktop builds package node-pty compiled for the glibc floor package-smoke enforces', () => {
    for (const workflowPath of [
      '.github/workflows/build-desktop-dev.yml',
      '.github/workflows/release-desktop.yml',
    ]) {
      const workflow = readFileSync(workflowPath, 'utf8')
      const rebuildStep = extractStep(workflow, 'Rebuild node-pty for the Linux glibc floor')

      expect(rebuildStep, workflowPath).toContain("if: matrix.smoke_platform == 'linux'")
      expect(rebuildStep, workflowPath).toContain('working-directory: desktop')
      expect(rebuildStep, workflowPath).toContain('bash ./scripts/rebuild-node-pty-linux.sh')
      expect(workflow.indexOf('Build renderer and Electron bundles'), workflowPath)
        .toBeLessThan(workflow.indexOf('Rebuild node-pty for the Linux glibc floor'))
      expect(workflow.indexOf('Rebuild node-pty for the Linux glibc floor'), workflowPath)
        .toBeLessThan(workflow.indexOf(electronBuilderCli))
      expect(extractStep(workflow, 'Verify packaged app structure'), workflowPath)
        .toContain("${{ matrix.smoke_platform == 'linux' && '--max-linux-glibc 2.28' || '' }}")
    }
  })

  test('macOS previews use native builders and explicitly select unsigned helper and app builds', () => {
    const workflow = readFileSync('.github/workflows/build-desktop-dev.yml', 'utf8')
    const prepare = extractStep(workflow, 'Select unsigned macOS native runtime identities')
    if (prepare === undefined) throw new Error('Missing unsigned macOS native runtime step')
    expect(prepare).toContain("if: matrix.smoke_platform == 'macos'")
    expect(prepare).toContain('ECHOFLOW_SIGN_IDENTITY=-')
    expect(prepare).toContain('ECHOFLOW_MACOS_SIGNING_MODE=unsigned')
    expect(prepare).toContain('CU_HELPER_TIMESTAMP_MODE=none')
    expect(workflow.indexOf(prepare)).toBeLessThan(workflow.indexOf('- name: Build sidecars'))
    expect(extractStep(workflow, 'Build Electron app')).toContain('-c.mac.identity=- -c.mac.notarize=false -c.mac.timestamp=none')
  })

  test('development builds select one target by default and require an explicit all for the full matrix', () => {
    const workflow = parse(readFileSync('.github/workflows/build-desktop-dev.yml', 'utf8'))
    const input = workflow.on.workflow_dispatch.inputs.platforms
    const step = workflow.jobs.prepare.steps.find((step: { id?: string }) => step.id === 'set-matrix')
    expect(input.default).toBe('windows-x64')
    expect(workflow.jobs.prepare['runs-on']).toBe('ubuntu-slim')
    expect(workflow.jobs.prepare.outputs.matrix).toBe('${{ steps.set-matrix.outputs.matrix }}')
    expect(step.shell).toBe('bash')
    expect(step.env.PLATFORM).toBe('${{ inputs.platforms }}')
    expect(workflow.jobs.build.needs).toBe('prepare')
    expect(workflow.jobs.build.strategy.matrix).toBe('${{ fromJson(needs.prepare.outputs.matrix) }}')
    const directory = mkdtempSync(join(tmpdir(), 'desktop-dev-matrix-'))
    const output = join(directory, 'output')
    try {
      const env = createSandboxedTestEnvironment(directory, {
        PATH: [dirname(resolveTestNodeExecutable()), process.env.PATH].join(delimiter),
        GITHUB_OUTPUT: output,
      })
      const select = (platform: string, valid = true) => {
        writeFileSync(output, '')
        const result = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', step.run], {
          cwd: directory,
          env: { ...env, PLATFORM: platform },
        })
        const line = readFileSync(output, 'utf8').trim()
        if (!valid) {
          expect(result.exitCode).not.toBe(0)
          expect(result.stderr.toString()).toContain('Unknown desktop platform')
          expect(line).toBe('')
          return []
        }
        expect(result.exitCode, result.stderr.toString()).toBe(0)
        expect(line).toStartWith('matrix=')
        return JSON.parse(line.slice('matrix='.length)).include as Array<MatrixRow & {
          artifact_name: string, platform: string, smoke_platform: string
        }>
      }
      const targets = Object.keys(RELEASE_CHANNELS).map(label => label.toLowerCase())
      expect([...input.options].sort()).toEqual(['all', ...targets].sort())
      const all = select('all')
      expect(all.map(row => row.artifact_name).sort()).toEqual(targets.sort())
      for (const row of all) {
        expect(row.label.toLowerCase()).toBe(row.artifact_name)
        expect(`${row.smoke_platform}-${row.arch}`).toBe(row.artifact_name)
        expect(select(row.artifact_name)).toEqual([row])
      }
      expect(all.find(row => row.label === 'macOS-x64')?.platform).toMatch(/-intel$/)
      for (const invalid of ['', 'windows', 'all ', 'all\nwindows-x64']) select(invalid, false)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('development desktop artifacts exclude unpacked macOS app bundles and updater-only files', () => {
    const workflow = readFileSync('.github/workflows/build-desktop-dev.yml', 'utf8')
    const collectStep = workflow.match(
      /- name: Collect artifacts[\s\S]*?(?:\n\s{6}- name:|$)/,
    )?.[0]

    expect(collectStep).toContain('*.dmg')
    // The macOS auto-update zip and blockmaps are not collected: unsigned builds
    // ship manual downloads only, so the artifact stays the installer + script.
    expect(collectStep).not.toContain('*.zip')
    expect(collectStep).not.toContain('*.blockmap')
    expect(collectStep).toContain('*.yml')
    expect(collectStep).toContain('install-macos-unsigned.sh')
    expect(collectStep).toContain('[ "${{ matrix.smoke_platform }}" = "macos" ]')
    expect(collectStep).not.toContain('-type d -name "*.app"')
    const upload = parse(workflow).jobs.build.steps.find((step: { name?: string }) => step.name === 'Upload artifacts')
    expect(upload.with).toMatchObject({ 'retention-days': 3, 'compression-level': 0, 'if-no-files-found': 'error' })
  })

  test('desktop package includes Linux deb metadata required by electron-builder', () => {
    const desktopPackage = JSON.parse(readFileSync('desktop/package.json', 'utf8')) as {
      description?: string
      homepage?: string
      author?: {
        name?: string
        email?: string
      }
      build?: {
        linux?: {
          maintainer?: string
        }
      }
    }

    expect(desktopPackage.description).toBeTruthy()
    expect(desktopPackage.homepage).toBe('https://github.com/LiuGuangHS/EchoFlow-AgentMates')
    expect(desktopPackage.author?.name).toBe('LiuGuangHS')
    expect(desktopPackage.author?.email).toBe('zhijun2003@users.noreply.github.com')
    expect(desktopPackage.build?.linux?.maintainer)
      .toBe(`${desktopPackage.author?.name} <${desktopPackage.author?.email}>`)
  })

  test('release workflow requires macOS Gatekeeper launch approval for signed builds', () => {
    const workflow = readReleaseWorkflow()
    const gatekeeperStep = workflow.match(
      /- name: Verify macOS launch policy[\s\S]*?(?:\n\s{6}- name:|$)/,
    )?.[0]
    const notarizationWarningStep = workflow.match(
      /- name: Warn macOS notarization skipped[\s\S]*?(?:\n\s{6}- name:|$)/,
    )?.[0]
    const unsignedWarningStep = workflow.match(
      /- name: Warn unsigned macOS launch policy skipped[\s\S]*?(?:\n\s{6}- name:|$)/,
    )?.[0]

    expect(workflow).toContain('notarize_macos:')
    expect(workflow).toContain("description: 'Notarize macOS artifacts'")
    expect(gatekeeperStep).toContain("if: matrix.smoke_platform == 'macos' && needs.signing-preflight.outputs.macos_signed == 'true' && (inputs.official_release == true || github.event_name != 'workflow_dispatch' || inputs.notarize_macos == true)")
    expect(gatekeeperStep).toContain('bun run test:package-smoke --platform macos --arch ${{ matrix.arch }} --package-kind release --artifacts-dir desktop/build-artifacts/electron --require-macos-gatekeeper')
    expect(notarizationWarningStep).toContain("if: matrix.smoke_platform == 'macos' && needs.signing-preflight.outputs.macos_signed == 'true' && inputs.official_release != true && github.event_name == 'workflow_dispatch' && inputs.notarize_macos == false")
    expect(notarizationWarningStep).toContain('Developer ID signed but not notarized')
    expect(unsignedWarningStep).toContain("if: matrix.smoke_platform == 'macos' && needs.signing-preflight.outputs.macos_signed != 'true'")
    expect(unsignedWarningStep).toContain('Computer Use is unavailable and updates require manual installation')
    expect(unsignedWarningStep).toContain('OS safeguards remain enabled')
    expect(unsignedWarningStep).not.toContain('install-macos-unsigned.sh')
    expect(unsignedWarningStep).not.toContain('xattr')
    expect(workflow.indexOf('Verify macOS launch policy')).toBeLessThan(workflow.indexOf('Upload release artifacts for final publish'))
  })

  test('release workflow signs and notarizes macOS builds only when signing preflight succeeds', () => {
    const workflow = readReleaseWorkflow()
    const importIdentityStep = extractStep(workflow, 'Import macOS signing identity for native runtimes')
    const signedBuildStep = extractStep(workflow, 'Build signed macOS Electron release artifacts')
    const unsignedBuildStep = extractStep(workflow, 'Build unsigned Electron release artifacts')

    expect(workflow).toContain('app_bundle_dir: mac-arm64')
    expect(workflow).toContain('app_bundle_dir: mac')
    expect(signedBuildStep).toContain("if: matrix.smoke_platform == 'macos' && needs.signing-preflight.outputs.macos_signed == 'true'")
    expect(importIdentityStep).toContain('CSC_LINK: ${{ secrets.MACOS_CERTIFICATE }}')
    expect(importIdentityStep).toContain('CSC_KEY_PASSWORD: ${{ secrets.MACOS_CERTIFICATE_PASSWORD }}')
    expect(signedBuildStep).toContain('APPLE_ID: ${{ secrets.APPLE_ID }}')
    expect(signedBuildStep).toContain('APPLE_APP_SPECIFIC_PASSWORD: ${{ secrets.APPLE_APP_SPECIFIC_PASSWORD }}')
    expect(signedBuildStep).toContain('APPLE_TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}')
    expect(signedBuildStep).toContain("MACOS_NOTARIZE: ${{ inputs.official_release == true || github.event_name != 'workflow_dispatch' || inputs.notarize_macos }}")
    expect(signedBuildStep).not.toContain('CSC_IDENTITY_AUTO_DISCOVERY')
    expect(signedBuildStep).toContain('timeout-minutes: 80')
    expect(signedBuildStep).toContain("DEBUG: 'electron-builder,electron-osx-sign,electron-notarize*'")
    expect(signedBuildStep).toContain('macOS signing diagnostics')
    expect(signedBuildStep).toContain('xcrun --find notarytool')
    expect(signedBuildStep).toContain('security find-identity -v -p codesigning')
    expect(signedBuildStep).toContain('macOS notarization requested: ${MACOS_NOTARIZE}')
    expect(signedBuildStep).toContain('builder_args=( ${{ matrix.builder_args }} --publish never -c.mac.notarize=false )')
    expect(signedBuildStep).toContain('max_attempts=1')
    expect(signedBuildStep).toContain('build_timeout_seconds=900')
    expect(signedBuildStep).toContain('-c.mac.notarize=false')
    expect(signedBuildStep).toContain('macOS notarization is disabled for this draft run')
    expect(signedBuildStep).toContain('run_signed_electron_builder')
    expect(signedBuildStep).toContain('run_electron_builder_with_retries')
    expect(signedBuildStep).toContain('notarize_app_bundle')
    expect(signedBuildStep).toContain('xcrun notarytool submit "$notary_zip"')
    expect(signedBuildStep).toContain('--timeout "$notary_timeout"')
    expect(signedBuildStep).toContain('notary_attempts=3')
    expect(signedBuildStep).toContain('xcrun stapler staple "$app_path"')
    expect(signedBuildStep).toContain('xcrun stapler validate "$app_path"')
    expect(signedBuildStep).toContain('spctl -a -vv -t execute "$app_path"')
    const { build } = JSON.parse(readFileSync('desktop/package.json', 'utf8'))
    expect(signedBuildStep).toContain(`app_path="build-artifacts/electron/\${{ matrix.app_bundle_dir }}/${build.productName}.app"`)
    expect(signedBuildStep).toContain('package_args=( ${{ matrix.builder_args }} --prepackaged "$app_path" --publish never -c.mac.notarize=false )')
    expect(signedBuildStep).toContain('find build-artifacts/electron -maxdepth 1 -type f -delete')
    expect(signedBuildStep).toContain('Signed electron-builder timed out')
    expect(signedBuildStep).toContain('pkill -TERM -P "$build_pid"')
    expect(signedBuildStep).toContain('with ${timeout_seconds}s watchdog')
    expect(signedBuildStep).toContain('set +e')
    expect(signedBuildStep).toContain('status=$?')
    expect(signedBuildStep).toContain('if [ "$status" -eq 0 ]; then')
    expect(signedBuildStep).toContain('rm -rf build-artifacts/electron')
    expect(signedBuildStep).toContain('Starting signed electron-builder attempt')
    expect(signedBuildStep).toContain('Finished signed electron-builder attempt')
    expect(signedBuildStep).toContain('retrying after 120 seconds')
    expect(signedBuildStep).toContain('node ./node_modules/electron-builder/out/cli/cli.js "${builder_args[@]}"')

    expect(unsignedBuildStep).toContain("if: matrix.smoke_platform == 'linux' || (matrix.smoke_platform == 'macos' && needs.signing-preflight.outputs.macos_signed != 'true') || (matrix.smoke_platform == 'windows' && needs.signing-preflight.outputs.windows_signed != 'true')")
    expect(unsignedBuildStep).toContain("CSC_IDENTITY_AUTO_DISCOVERY: 'false'")
    for (const envName of [
      'CSC_LINK:',
      'CSC_KEY_PASSWORD:',
      'APPLE_ID:',
      'APPLE_APP_SPECIFIC_PASSWORD:',
      'APPLE_TEAM_ID:',
    ]) {
      expect(unsignedBuildStep).not.toContain(envName)
    }
    expect(unsignedBuildStep).toContain(electronBuilderCli)
    expect(workflow.indexOf('Build signed macOS Electron release artifacts')).toBeLessThan(workflow.indexOf('Verify packaged app structure'))
    expect(workflow.indexOf('Build unsigned Electron release artifacts')).toBeLessThan(workflow.indexOf('Verify packaged app structure'))
  })

  test('macOS packaging reuses the native runtime keychain instead of importing the certificate again', () => {
    const workflow = readReleaseWorkflow()
    const importIdentityStep = extractStep(workflow, 'Import macOS signing identity for native runtimes')
    const signedBuildStep = extractStep(workflow, 'Build signed macOS Electron release artifacts')
    const cleanupStep = extractStep(workflow, 'Remove temporary macOS signing keychain')

    expect(importIdentityStep).toContain('echo "ECHOFLOW_CI_KEYCHAIN=$keychain_path" >> "$GITHUB_ENV"')
    expect(signedBuildStep).toContain('export CSC_KEYCHAIN="${ECHOFLOW_CI_KEYCHAIN:?macOS signing keychain was not prepared}"')
    expect(importIdentityStep).toContain('echo "ECHOFLOW_SIGN_IDENTITY=$identity" >> "$GITHUB_ENV"')
    expect(importIdentityStep).toContain('echo "CSC_NAME=$builder_name" >> "$GITHUB_ENV"')
    expect(importIdentityStep).not.toContain('echo "CSC_NAME=$identity" >> "$GITHUB_ENV"')
    expect(signedBuildStep).not.toContain('CSC_LINK:')
    expect(signedBuildStep).not.toContain('CSC_KEY_PASSWORD:')
    expect(cleanupStep).toContain('security delete-keychain "$ECHOFLOW_CI_KEYCHAIN"')
    expect(workflow.indexOf('Import macOS signing identity for native runtimes')).toBeLessThan(
      workflow.indexOf('Build signed macOS Electron release artifacts'),
    )
    expect(workflow.indexOf('Remove temporary macOS signing keychain')).toBeGreaterThan(
      workflow.indexOf('Verify macOS launch policy'),
    )
  })

  test('macOS signing passes the selected Developer ID to native runtimes and the matching name to builder', () => {
    const step = parse(readReleaseWorkflow()).jobs.build.steps.find(
      (entry: { name: string }) => entry.name === 'Import macOS signing identity for native runtimes',
    )
    expect(step.if).toBe("matrix.smoke_platform == 'macos' && needs.signing-preflight.outputs.macos_signed == 'true'")
    // Exercise only selection and export, with synthetic rows in place of the keychain query.
    const script: string = step.run
    const selection = script.match(/^(identity="\$\([\s\S]*?^\)"\n)([\s\S]*?)(?=^echo "ECHOFLOW_CI_KEYCHAIN=)/m)
    if (!selection) throw new Error('Missing macOS identity selection and export')
    const [, lookup, assignments] = selection
    const query = 'security find-identity -v -p codesigning "$keychain_path"'
    expect(lookup).toContain(query)
    const fixture = lookup.replace(query, 'cat "$ROWS"') + assignments
    expect(fixture).not.toContain('security ')
    const directory = mkdtempSync(join(tmpdir(), 'mac-signing-input-'))
    try {
      const rows = join(directory, 'virtual identities')
      const output = join(directory, 'github-env')
      const env = createSandboxedTestEnvironment(directory, {
        PATH: process.env.PATH ?? '', ROWS: rows, GITHUB_ENV: output,
      })
      function run(names: string[], identity?: string) {
        writeFileSync(rows, names.map((name, i) => `  ${i + 1}) ${String(i + 1).repeat(40)} "${name}"\n`).join(''))
        writeFileSync(output, '')
        const result = Bun.spawnSync(['bash', '-euo', 'pipefail', '-c', identity === undefined ? fixture : assignments], {
          cwd: directory, env: { ...env, identity },
        })
        return { code: result.exitCode, output: readFileSync(output, 'utf8') }
      }

      const first = "O'Brien & Co., Ltd. [R+D] $Labs=1 (TEAM000001)"
      const second = "O'Brien & Co., Ltd. [R+D] $Labs=1 (TEAM000002)"
      const other = ['Apple Development: Fixture (TEAM000001)', 'Developer ID Installer: Fixture (TEAM000001)']
      for (const [name, alternate] of [[first, second], [second, first]]) {
        const full = `Developer ID Application: ${name}`
        const result = run([...other, full, `Developer ID Application: ${alternate}`])
        expect(result).toEqual({ code: 0, output: `ECHOFLOW_SIGN_IDENTITY=${full}\nCSC_NAME=${name}\n` })
        const native = result.output.match(/^ECHOFLOW_SIGN_IDENTITY=(.+)$/m)?.[1]
        const selected = resolveStableSigningIdentity(readFileSync(rows, 'utf8'), native)
        expect(selected).toBe(full)
        expect(codesignTimestampArgument(selected)).toBe('--timestamp')
        const helper = createCuHelperBuildEnv('aarch64-apple-darwin', { ECHOFLOW_SIGN_IDENTITY: native })
        expect(helper.CU_HELPER_IDENTITY).toBe(full)
      }

      // The export alone is idempotent. The keychain lookup still requires a distribution identity.
      const plain = 'Fixture: R&D + $Labs (TEAM000003)'
      expect(run([], plain)).toEqual({ code: 0, output: `ECHOFLOW_SIGN_IDENTITY=${plain}\nCSC_NAME=${plain}\n` })
      expect(run([], '')).toEqual({ code: 1, output: '' })
      for (const invalid of [
        [], other, [plain], ['Developer ID Application:'], ['Developer ID Application:   '],
        ['Developer ID Application:Missing space (TEAM000003)'],
      ]) {
        const result = run(invalid)
        expect(result.code).not.toBe(0)
        expect(result.output).toBe('')
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('release workflow preserves signed macOS requirements and SignPath draft policy', () => {
    const workflow = readReleaseWorkflow()
    const signingJob = workflow.match(
      /signing-preflight:[\s\S]*?(?:\n {2}[a-zA-Z0-9_-]+:|$)/,
    )?.[0]
    const buildJob = extractJob(workflow, 'build')

    expect(signingJob).toContain('Validate release signing and notarization secrets')
    expect(signingJob).toContain('outputs:')
    expect(signingJob).toContain('macos_signed: ${{ steps.validate.outputs.macos_signed }}')
    expect(signingJob).toContain('windows_signed: ${{ steps.validate.outputs.windows_signed }}')
    for (const secret of [
      'MACOS_CERTIFICATE',
      'MACOS_CERTIFICATE_PASSWORD',
      'APPLE_ID',
      'APPLE_APP_SPECIFIC_PASSWORD',
      'APPLE_TEAM_ID',
    ]) {
      expect(signingJob).toContain(secret)
    }
    for (const setting of [
      'SIGNPATH_API_TOKEN',
      'SIGNPATH_ORGANIZATION_ID',
      'SIGNPATH_PROJECT_SLUG',
      'SIGNPATH_TEST_SIGNING_POLICY_SLUG',
      'SIGNPATH_RELEASE_SIGNING_POLICY_SLUG',
      'SIGNPATH_APPLICATION_ARTIFACT_CONFIGURATION_SLUG',
      'SIGNPATH_INSTALLER_ARTIFACT_CONFIGURATION_SLUG',
    ]) {
      expect(signingJob).toContain(setting)
    }
    expect(signingJob).toContain('Missing macOS signing/notarization secrets')
    expect(signingJob).toContain('refusing to downgrade a signed macOS release to unsigned')
    expect(signingJob).toContain("RELEASE_DRAFT: ${{ github.event_name == 'workflow_dispatch' && inputs.draft == true }}")
    expect(signingJob).toContain('macos_signed=false')
    expect(signingJob).toContain('macos_signed=true')
    expect(signingJob).toContain('SignPath configuration missing')
    expect(signingJob).toContain('windows_signed=false')
    expect(signingJob).toContain('windows_signed=true')
    expect(signingJob).toContain('Refusing to publish a non-draft desktop release without SignPath Windows signing.')
    expect(signingJob).toContain("inputs.draft == true && vars.SIGNPATH_TEST_SIGNING_POLICY_SLUG || vars.SIGNPATH_RELEASE_SIGNING_POLICY_SLUG")

    const macRequiredBlock = signingJob?.match(
      /missing=\(\)[\s\S]*?# Windows signing is opt-in/,
    )?.[0]
    expect(macRequiredBlock).not.toContain('if [ "$RELEASE_DRAFT" != "true" ]; then')
    expect(macRequiredBlock).toContain('exit 1')
    expect(signingJob).toContain('if [ "$RELEASE_DRAFT" != "true" ]; then')
    expect(signingJob).toContain('exit 1')
    expect(buildJob).toContain('- signing-preflight')
    expect(workflow.indexOf('signing-preflight:')).toBeLessThan(workflow.indexOf('build:'))
    expect(workflow.indexOf('signing-preflight:')).toBeLessThan(workflow.indexOf('Upload release artifacts for final publish'))
  })

  test('macOS release mode is explicit across reusable, manual and tag entrypoints', () => {
    const workflow = parse(readReleaseWorkflow())
    expect(workflow.on.workflow_call.inputs.macos_signing).toEqual({ required: false, default: 'unsigned', type: 'string' })
    expect(workflow.on.workflow_dispatch.inputs.macos_signing).toMatchObject({ default: 'unsigned', type: 'choice', options: ['unsigned', 'signed'] })
    const preflight = workflow.jobs['signing-preflight'].steps.find((step: { id?: string }) => step.id === 'validate')
    expect(preflight.env.MACOS_SIGNING_MODE).toBe("${{ inputs.macos_signing || vars.MACOS_SIGNING_MODE || 'unsigned' }}")
    const caller = parse(readFileSync('.github/workflows/release-please.yml', 'utf8'))
    expect(caller.jobs['publish-release'].with.macos_signing).toBe("${{ vars.MACOS_SIGNING_MODE || 'unsigned' }}")
    const prepare = extractStep(readReleaseWorkflow(), 'Select unsigned macOS native runtime identities')
    expect(prepare).toContain("needs.signing-preflight.outputs.macos_signed == 'false'")
    for (const assignment of ['ECHOFLOW_SIGN_IDENTITY=-', 'ECHOFLOW_MACOS_SIGNING_MODE=unsigned']) {
      expect(prepare).toContain(assignment)
    }
    expect(readReleaseWorkflow().indexOf('Select unsigned macOS native runtime identities')).toBeLessThan(readReleaseWorkflow().indexOf('- name: Build sidecars'))
    const unsignedBuild = extractStep(readReleaseWorkflow(), 'Build unsigned Electron release artifacts')
    expect(unsignedBuild).toContain('-c.mac.identity=- -c.mac.notarize=false -c.mac.timestamp=none')
  })

  test('unsigned macOS packaging pins ad-hoc options and does not import stale credentials', () => {
    const workflow = parse(readReleaseWorkflow())
    const step = workflow.jobs.build.steps.find((step: { name: string }) => step.name === 'Build unsigned Electron release artifacts')
    const directory = mkdtempSync(join(tmpdir(), 'unsigned-mac-builder-'))
    try {
      for (const platform of ['macos', 'windows', 'linux']) {
        const output = join(directory, platform)
        const run = step.run.replaceAll('${{ matrix.smoke_platform }}', platform).replaceAll('${{ matrix.builder_args }}', '--fixture-target')
        const result = Bun.spawnSync(['bash', '-e', '-c', `node() { printf '%s\\n' "$@" "CSC_NAME=\${CSC_NAME-unset}" "CSC_LINK=\${CSC_LINK-unset}" > "$OUTPUT"; }\n${run}`], {
          cwd: directory,
          env: { PATH: process.env.PATH, HOME: directory, OUTPUT: output, CSC_NAME: 'stale', CSC_LINK: 'stale' },
        })
        expect(result.exitCode).toBe(0)
        const args = readFileSync(output, 'utf8')
        if (platform === 'macos') {
          for (const argument of ['-c.mac.identity=-', '-c.mac.notarize=false', '-c.mac.timestamp=none', 'CSC_NAME=unset', 'CSC_LINK=unset']) {
            expect(args).toContain(argument)
          }
        } else {
          expect(args).not.toContain('-c.mac.')
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('unsigned macOS metadata is kept for smoke but excluded from publication', () => {
    const workflow = parse(readReleaseWorkflow())
    const steps = workflow.jobs['publish-release'].steps
    const exclude = steps.find((step: { name: string }) => step.name === 'Exclude unsigned macOS update metadata')
    expect(exclude).toBeDefined()
    expect(exclude.if).toBe("needs.signing-preflight.outputs.macos_signed == 'false'")
    expect(steps.indexOf(exclude)).toBeLessThan(steps.findIndex((step: { name: string }) => step.name === 'Merge standard update metadata'))
    const validate = steps.find((step: { name: string }) => step.name === 'Validate standard update metadata set')
    expect(validate.env.MACOS_SIGNED).toBe('${{ needs.signing-preflight.outputs.macos_signed }}')
    const directory = mkdtempSync(join(tmpdir(), 'unsigned-mac-metadata-'))
    try {
      const source = join(directory, 'artifacts/update-metadata')
      const output = join(directory, 'artifacts/update-metadata-standard')
      mkdirSync(source, { recursive: true })
      mkdirSync(output, { recursive: true })
      const names = ['latest-mac-macOS-ARM64.yml', 'latest-mac-macOS-x64.yml', 'latest-linux.yml', 'latest-linux-arm64.yml', 'latest.yml']
      for (const name of names) writeFileSync(join(source, name), 'fixture')
      const run = (script: string, signed = 'false') => Bun.spawnSync(['bash', '-e', '-c', script], {
        cwd: directory, env: { PATH: process.env.PATH, HOME: directory, MACOS_SIGNED: signed },
      }).exitCode
      expect(run(exclude.run)).toBe(0)
      expect(readdirSync(source).sort()).toEqual(['latest-linux-arm64.yml', 'latest-linux.yml', 'latest.yml'])
      for (const name of readdirSync(source)) writeFileSync(join(output, name), 'fixture')
      expect(run(validate.run)).toBe(0)
      expect(run(validate.run, 'true')).not.toBe(0)
      writeFileSync(join(output, 'latest-mac.yml'), 'fixture')
      expect(run(validate.run, 'true')).toBe(0)
      expect(run(validate.run)).not.toBe(0)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('Windows signing stays off until the repository variable or a manual run asks for it', async () => {
    const workflow = parse(readReleaseWorkflow())
    expect(workflow.on.workflow_dispatch.inputs.skip_windows_signing).toBeUndefined()
    expect(workflow.on.workflow_dispatch.inputs.windows_signing).toEqual({
      description: 'Windows signing: auto follows the WINDOWS_SIGNING_ENABLED repository variable',
      required: false,
      default: 'auto',
      type: 'choice',
      options: ['auto', 'unsigned', 'signed'],
    })
    const preflight = workflow.jobs['signing-preflight'].steps.find((step: { id?: string }) => step.id === 'validate')
    expect(preflight.env.WINDOWS_SIGNING_ENABLED).toBe("${{ vars.WINDOWS_SIGNING_ENABLED == 'true' }}")
    expect(preflight.env.WINDOWS_SIGNING_MODE).toBe("${{ github.event_name == 'workflow_dispatch' && inputs.windows_signing || 'auto' }}")
    expect(preflight.env.SKIP_WINDOWS_SIGNING).toBeUndefined()

    const directory = mkdtempSync(join(tmpdir(), 'release-signing-preflight-'))
    // Every SignPath setting is present, as in the repository today while approval is pending.
    const configured = Object.fromEntries(Object.keys(preflight.env).map(key => [key, 'test-value']))
    const unsigned = 'macos_signed=true\nwindows_signed=false\n'
    const signed = 'macos_signed=true\nwindows_signed=true\n'
    const cases = [
      { name: 'tag or release with signing off', env: {}, code: 0, outputs: unsigned },
      { name: 'draft with signing off', env: { RELEASE_DRAFT: 'true' }, code: 0, outputs: unsigned },
      { name: 'signing off without SignPath settings', env: { SIGNPATH_API_TOKEN: '' }, code: 0, outputs: unsigned },
      { name: 'manual unsigned run overrides enabled signing', env: { WINDOWS_SIGNING_ENABLED: 'true', WINDOWS_SIGNING_MODE: 'unsigned' }, code: 0, outputs: unsigned },
      { name: 'enabled release signs', env: { WINDOWS_SIGNING_ENABLED: 'true' }, code: 0, outputs: signed },
      { name: 'manual trial draft signs while the variable is off', env: { WINDOWS_SIGNING_MODE: 'signed', RELEASE_DRAFT: 'true' }, code: 0, outputs: signed },
      { name: 'enabled release missing SignPath', env: { WINDOWS_SIGNING_ENABLED: 'true', SIGNPATH_API_TOKEN: '' }, code: 1, outputs: unsigned },
      { name: 'enabled draft missing SignPath', env: { WINDOWS_SIGNING_ENABLED: 'true', RELEASE_DRAFT: 'true', SIGNPATH_API_TOKEN: '' }, code: 0, outputs: unsigned },
      { name: 'manual trial missing SignPath', env: { WINDOWS_SIGNING_MODE: 'signed', RELEASE_DRAFT: 'true', SIGNPATH_API_TOKEN: '' }, code: 1, outputs: 'macos_signed=true\n' },
      { name: 'unknown manual mode', env: { WINDOWS_SIGNING_MODE: 'sometimes' }, code: 1, outputs: 'macos_signed=true\n' },
      { name: 'unsigned Windows still requires signed macOS credentials', env: { CSC_LINK: '' }, code: 1, outputs: 'macos_signed=false\n' },
      ...['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'].map(secret => ({
        name: `signed macOS fails without ${secret}`, env: { [secret]: '' }, code: 1, outputs: 'macos_signed=false\n',
      })),
      { name: 'explicit unsigned macOS needs no Apple credentials', env: { MACOS_SIGNING_MODE: 'unsigned', CSC_LINK: '', CSC_KEY_PASSWORD: '', APPLE_ID: '', APPLE_APP_SPECIFIC_PASSWORD: '', APPLE_TEAM_ID: '' }, code: 0, outputs: 'macos_signed=false\nwindows_signed=false\n' },
      { name: 'unsigned macOS does not skip requested Windows signing', env: { MACOS_SIGNING_MODE: 'unsigned', WINDOWS_SIGNING_MODE: 'signed' }, code: 0, outputs: 'macos_signed=false\nwindows_signed=true\n' },
      { name: 'unsigned macOS does not hide Windows signing failure', env: { MACOS_SIGNING_MODE: 'unsigned', WINDOWS_SIGNING_MODE: 'signed', SIGNPATH_API_TOKEN: '' }, code: 1, outputs: 'macos_signed=false\n' },
      { name: 'unknown macOS mode is rejected', env: { MACOS_SIGNING_MODE: 'sometimes' }, code: 1, outputs: '' },
    ]
    try {
      for (const [index, scenario] of cases.entries()) {
        const output = join(directory, `output-${index}`)
        const logPath = join(directory, `log-${index}`)
        writeFileSync(output, '')
        // Capture inside the shell so Bun's test-output pipes cannot affect echo/printf exit codes.
        const result = Bun.spawn(['bash', '-e', '-c', 'exec > "$PREFLIGHT_LOG" 2>&1\n' + preflight.run], {
          env: {
            ...configured,
            RELEASE_DRAFT: 'false',
            MACOS_SIGNING_MODE: 'signed',
            WINDOWS_SIGNING_ENABLED: 'false',
            WINDOWS_SIGNING_MODE: 'auto',
            ...scenario.env,
            PATH: process.env.PATH,
            HOME: directory,
            GITHUB_OUTPUT: output,
            PREFLIGHT_LOG: logPath,
          },
          stdout: 'ignore',
          stderr: 'ignore',
        })
        const code = await result.exited
        expect(code, `${scenario.name}: ${readFileSync(logPath, 'utf8')}`).toBe(scenario.code)
        expect(readFileSync(output, 'utf8'), scenario.name).toBe(scenario.outputs)
      }
      // Unsigned Windows builds are the expected state, not a problem worth a warning.
      expect(readFileSync(join(directory, 'log-0'), 'utf8')).toContain('::notice::Windows signing is off')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  // electron-builder only writes publisherName into app-update.yml when it can
  // read a signing certificate, and the CI disables certificate discovery.
  // Installed Windows clients therefore accept both signed and unsigned
  // updates. Setting either key would make every client built with it reject
  // the next unsigned update, with no way to recover in place.
  test('Windows updates never require a code signature while unsigned releases are possible', () => {
    const desktopPackage = JSON.parse(readFileSync('desktop/package.json', 'utf8')) as {
      build: { win?: Record<string, unknown>, nsis?: Record<string, unknown>, publish?: Array<Record<string, unknown>> }
    }
    const winConfig = JSON.stringify([desktopPackage.build.win, desktopPackage.build.nsis, desktopPackage.build.publish])
    expect(winConfig).not.toContain('publisherName')
    expect(winConfig).not.toContain('verifyUpdateCodeSignature')
    const workflow = readReleaseWorkflow()
    expect(workflow).not.toContain('publisherName')
    expect(workflow).not.toContain('verifyUpdateCodeSignature')
    for (const stepName of [
      'Build unsigned Electron release artifacts',
      'Build unsigned Windows bootstrap installer for SignPath',
      'Package NSIS installer from signed Windows application',
    ]) {
      expect(extractStep(workflow, stepName), stepName).toContain("CSC_IDENTITY_AUTO_DISCOVERY: 'false'")
    }
  })

  test('release workflow signs project-owned Windows binaries before packaging and repairs updater metadata', () => {
    const workflow = readReleaseWorkflow()
    const applicationConfiguration = readFileSync('.github/signpath/windows-application.xml', 'utf8')
    const installerConfiguration = readFileSync('.github/signpath/windows-installer.xml', 'utf8')
    const applicationBuildStep = extractStep(workflow, 'Build unsigned Windows bootstrap installer for SignPath')
    const verifyUpdaterConfigStep = extractStep(workflow, 'Verify Windows updater config before SignPath')
    const stageApplicationStep = extractStep(workflow, 'Stage project-owned Windows application executables')
    const signApplicationStep = extractStep(workflow, 'Sign Windows application executables with SignPath')
    const restoreApplicationStep = extractStep(workflow, 'Restore and verify signed Windows application executables')
    const packageInstallerStep = extractStep(workflow, 'Package NSIS installer from signed Windows application')
    const signInstallerStep = extractStep(workflow, 'Sign Windows installer with SignPath')
    const restoreInstallerStep = extractStep(workflow, 'Restore and verify signed Windows installer')
    const refreshMetadataStep = extractStep(workflow, 'Refresh signed Windows blockmap and update metadata')

    expect(workflow).toContain('actions: read')
    expect(workflow).toContain('builder_arch_arg: --x64')
    expect(workflow).toContain('builder_arch_arg: --arm64')
    expect(workflow).toContain('unpacked_dir: win-unpacked')
    expect(workflow).toContain('unpacked_dir: win-arm64-unpacked')
    expect(applicationBuildStep).toContain('--win nsis ${{ matrix.builder_arch_arg }}')
    expect(applicationBuildStep).toContain("CSC_IDENTITY_AUTO_DISCOVERY: 'false'")
    expect(verifyUpdaterConfigStep).toContain('${{ matrix.unpacked_dir }}/resources/app-update.yml')
    expect(verifyUpdaterConfigStep).toContain('Test-Path -LiteralPath')
    expect(workflow.indexOf('Build unsigned Windows bootstrap installer for SignPath')).toBeLessThan(
      workflow.indexOf('Verify Windows updater config before SignPath'),
    )
    expect(workflow.indexOf('Verify Windows updater config before SignPath')).toBeLessThan(
      workflow.indexOf('Stage project-owned Windows application executables'),
    )
    const { build } = JSON.parse(readFileSync('desktop/package.json', 'utf8'))
    expect(stageApplicationStep).toContain(`${build.productName}.exe`)
    expect(restoreApplicationStep).toContain(`${build.productName}.exe`)
    expect(stageApplicationStep).toContain('agentmates-sidecar-${{ matrix.target_triple }}.exe')
    expect(stageApplicationStep).toContain('agent-desktop.exe')
    expect(stageApplicationStep).toContain('Copy-Item -LiteralPath $agentDesktopExecutable')
    expect(stageApplicationStep).not.toContain('rg.exe')
    expect(stageApplicationStep).not.toContain('node-pty')
    expect(signApplicationStep).toContain('signpath/github-action-submit-signing-request@v2')
    expect(signApplicationStep).toContain('SIGNPATH_APPLICATION_ARTIFACT_CONFIGURATION_SLUG')
    expect(signApplicationStep).toContain('signing-policy-slug: ${{ env.SIGNPATH_SIGNING_POLICY_SLUG }}')
    expect(signApplicationStep).toContain('github-artifact-id: ${{ steps.upload-unsigned-signpath-application.outputs.artifact-id }}')
    expect(restoreApplicationStep).toContain('Get-AuthenticodeSignature')
    expect(restoreApplicationStep).toContain('REQUIRE_TRUSTED_WINDOWS_SIGNATURE')
    expect(restoreApplicationStep).toContain('Copy-Item -LiteralPath (Join-Path $signedDir "agent-desktop.exe")')
    expect(restoreApplicationStep).toContain('Assert-SignPathSignature $agentDesktopExecutable')
    expect(packageInstallerStep).toContain('--prepackaged "build-artifacts/electron/${{ matrix.unpacked_dir }}"')
    expect(signInstallerStep).toContain('signpath/github-action-submit-signing-request@v2')
    expect(signInstallerStep).toContain('SIGNPATH_INSTALLER_ARTIFACT_CONFIGURATION_SLUG')
    expect(signInstallerStep).toContain('signing-policy-slug: ${{ env.SIGNPATH_SIGNING_POLICY_SLUG }}')
    expect(restoreInstallerStep).toContain('Get-AuthenticodeSignature')
    expect(restoreInstallerStep).toContain('A trusted production signature is required')
    expect(refreshMetadataStep).toContain('scripts/refresh-windows-update-metadata.ts')
    expect(refreshMetadataStep).toContain('desktop/build-artifacts/electron/latest.yml')
    expect(applicationConfiguration).toContain(`<pe-file path="${build.productName}.exe">`)
    expect(applicationConfiguration).toContain('<pe-file path="agentmates-sidecar-*.exe">')
    expect(applicationConfiguration).toContain('<pe-file path="agent-desktop.exe">')
    expect(applicationConfiguration).not.toContain('rg.exe')
    expect(installerConfiguration).toContain('<pe-file path="EchoFlow-AgentMates-*-win-*.exe">')
    const stageInstallerStep = extractStep(workflow, 'Stage unsigned Windows installer')
    for (const row of releaseMatrix().filter(row => row.label.startsWith('Windows-'))) {
      const staged = stageInstallerStep?.match(/\$installerName = "([^"]+)"/)?.[1]
        .replace('${{ steps.version.outputs.value }}', '1.2.3')
        .replace('${{ matrix.arch }}', row.arch)
      expect(staged, row.label).toBe(packagedAssetNames(row, '1.2.3')[0])
    }
    expect(workflow).not.toContain('WINDOWS_CERTIFICATE')
    expect(workflow).not.toContain('WINDOWS_CERTIFICATE_PASSWORD')
    expect(workflow.indexOf('Restore and verify signed Windows application executables')).toBeLessThan(workflow.indexOf('Package NSIS installer from signed Windows application'))
    expect(workflow.indexOf('Restore and verify signed Windows installer')).toBeLessThan(workflow.indexOf('Refresh signed Windows blockmap and update metadata'))
    expect(workflow.indexOf('Refresh signed Windows blockmap and update metadata')).toBeLessThan(workflow.indexOf('Verify Windows installer execution'))
  })

  test('release workflow avoids same-name updater metadata uploads from matrix builds', () => {
    const workflow = readReleaseWorkflow()
    const namespaceStep = workflow.match(
      /- name: Namespace update metadata assets[\s\S]*?(?:\n\s{6}- name:|$)/,
    )?.[0]

    expect(namespaceStep).toContain('for file in latest*.yml')
    expect(namespaceStep).toContain('"${file%.yml}-${{ matrix.label }}.yml"')
    expect(workflow.indexOf('Namespace update metadata assets')).toBeLessThan(workflow.indexOf('Upload release artifacts for final publish'))
  })

  test('release workflow uploads only Actions artifacts from matrix builds', () => {
    const workflow = readReleaseWorkflow()
    const buildJob = extractJob(workflow, 'build')

    expect(buildJob).toContain('Validate matrix release asset set')
    for (const label of ['macOS-ARM64', 'macOS-x64', 'Linux-x64', 'Linux-ARM64', 'Windows-x64', 'Windows-ARM64']) {
      expect(buildJob).toContain(`${label})`)
    }
    expect(buildJob).toContain('target_triple: aarch64-pc-windows-msvc')
    expect(buildJob).toContain('builder_args: --win nsis --arm64')
    expect(buildJob).toContain('builder_args: --linux AppImage deb rpm --x64')
    expect(buildJob).toContain('builder_args: --linux AppImage deb rpm --arm64')
    expect(buildJob).toContain('EchoFlow-AgentMates-${APP_VERSION}-win-arm64.exe')
    expect(buildJob).toContain('Upload release artifacts for final publish')
    // Blockmaps ship with installers so installed clients can use differential updates.
    expect(extractStep(buildJob ?? '', 'Upload release artifacts for final publish')).toContain('desktop/build-artifacts/electron/*.blockmap')
    expect(buildJob).toContain('!desktop/build-artifacts/electron/*.AppImage.blockmap')
    expect(extractStep(buildJob ?? '', 'Upload release artifacts for final publish')).toContain('desktop/build-artifacts/electron/latest*.yml')
    expect(buildJob).toContain('actions/upload-artifact@v6')
    expect(buildJob).toContain('name: desktop-release-artifacts-${{ matrix.label }}')
    expect(buildJob).not.toContain('softprops/action-gh-release@v2')
    expect(buildJob).not.toContain('Load release notes')
  })

  test('no run can overwrite a release that is already published', async () => {
    const workflow = readReleaseWorkflow()
    const signingJob = extractJob(workflow, 'signing-preflight') ?? ''
    const publishJob = extractJob(workflow, 'publish-release') ?? ''
    const preflightGuard = extractStep(signingJob, 'Refuse to overwrite an existing published release')
    const publishGuard = extractStep(publishJob, 'Refuse to overwrite an existing published release')
    const guardRun = 'run: bash scripts/assert-release-unpublished.sh "${{ steps.version.outputs.value }}"'

    expect(workflow).toContain('publish_draft_release:')
    expect(workflow).toContain("description: 'Publish manual draft artifacts to GitHub Releases'")
    const publicationCondition = "inputs.official_release == true || (github.event_name == 'workflow_dispatch' && inputs.draft == true && inputs.publish_draft_release == true)"
    expect(parse(workflow).jobs['publish-release'].if.trim()).toEndWith('&& (' + publicationCondition + ') }}')
    // Before any build: every run permitted to write assets, not raw tag pushes.
    expect(preflightGuard).toContain('if: ' + publicationCondition)
    expect(preflightGuard).toContain(guardRun)
    expect(signingJob).toContain('scripts/assert-release-unpublished.sh\n')
    expect(signingJob.indexOf('Refuse to overwrite an existing published release')).toBeLessThan(
      signingJob.indexOf('Validate release signing and notarization secrets'),
    )
    // Right before uploading: unconditional, in case another ref published meanwhile.
    expect(publishGuard).not.toContain('if:')
    expect(publishGuard).toContain(guardRun)
    expect(publishJob.indexOf('Refuse to overwrite an existing published release')).toBeLessThan(publishJob.indexOf('Upload verified desktop draft'))

    const directory = mkdtempSync(join(tmpdir(), 'release-overwrite-guard-'))
    const fakeBin = join(directory, 'bin')
    mkdirSync(fakeBin)
    writeFileSync(join(fakeBin, 'gh'), [
      '#!/bin/sh',
      'echo "$@" >> "$FAKE_GH_LOG"',
      'case "$FAKE_GH_MODE" in',
      '  published) echo false ;;',
      '  draft) echo true ;;',
      "  missing) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;",
      "  broken) echo 'gh: Server Error (HTTP 500)' >&2; exit 1 ;;",
      'esac',
      '',
    ].join('\n'))
    chmodSync(join(fakeBin, 'gh'), 0o755)
    const cases = [
      { mode: 'published', code: 1 },
      { mode: 'draft', code: 0 },
      { mode: 'missing', code: 0 },
      { mode: 'broken', code: 1 },
    ]
    try {
      for (const scenario of cases) {
        const log = join(directory, `gh-${scenario.mode}.log`)
        const result = Bun.spawnSync(['bash', 'scripts/assert-release-unpublished.sh', '0.7.7'], {
          env: {
            PATH: `${fakeBin}:${process.env.PATH}`,
            HOME: directory,
            GITHUB_REPOSITORY: 'fixture-org/upstream-repo',
            FAKE_GH_MODE: scenario.mode,
            FAKE_GH_LOG: log,
          },
        })
        const output = `${result.stdout.toString()}${result.stderr.toString()}`
        expect(result.exitCode, `${scenario.mode}: ${output}`).toBe(scenario.code)
        expect(readFileSync(log, 'utf8')).toBe("api repos/fixture-org/upstream-repo/releases/tags/v0.7.7 --jq .draft\n")
        if (scenario.mode === 'published') {
          expect(output).toContain('::error::Refusing to overwrite published release v0.7.7')
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  function stagingFixture(directory: string, signed: boolean) {
    const version = '1.2.3'
    const bundle = join(directory, 'artifacts')
    const payloads = join(bundle, 'release-assets')
    const metadata = join(bundle, 'update-metadata-standard')
    const raw = join(bundle, 'update-metadata')
    const evidence = join(bundle, 'evidence')
    for (const dir of [payloads, raw, evidence]) mkdirSync(dir, { recursive: true })
    const previous = {
      id: 41, tag_name: 'v1.2.2', draft: false, prerelease: false, previous_release_sha: '3'.repeat(40),
      candidate_version: version, candidate_sha: '1'.repeat(40), run_id: 123, candidate_draft_id: 42,
      assets: [] as { name: string; state: string; digest: string }[],
    }
    for (const row of releaseMatrix()) {
      const names = packagedAssetNames(row, version)
      const installer = names.find(name => /\.(exe|dmg|AppImage)$/.test(name))!
      const old = installer.replace('1.2.3', '1.2.2')
      const previousSha256 = createHash('sha256').update(old).digest('hex')
      previous.assets.push({ name: old, state: 'uploaded', digest: 'sha256:' + previousSha256 })
      const target = row.label.toLowerCase()
      writeFileSync(join(evidence, 'upgrade-' + target + '.json'), JSON.stringify({
        schemaVersion: 1, status: 'passed', target, nativeArch: row.arch, releaseSha: previous.candidate_sha,
        ...(target.startsWith('windows-') && { source: { name: old, version: '1.2.2', sha256: previousSha256 } }),
        previousReportedVersion: '1.2.2',
        installerSha256: createHash('sha256').update(releaseAssetBytes(installer)).digest('hex'), previousSha256,
        previousVersion: '1.2.2', upgradedVersion: version, relaunchVersion: version, runId: previous.run_id,
        runAttempt: target === 'linux-arm64' ? 2 : 1, sessionId: crypto.randomUUID(), messageId: crypto.randomUUID(),
        sessionReopened: true, contentVerified: true,
      }))
      for (const name of names) {
        writeFileSync(join(payloads, name), releaseAssetBytes(name))
        if (!row.label.startsWith('Linux')) writeFileSync(join(payloads, name + '.blockmap'), releaseAssetBytes(name + '.blockmap'))
      }
      if (!signed && row.label.startsWith('macOS')) continue
      const url = names.find(name => /\.(zip|exe|AppImage)$/.test(name))!
      const bytes = readFileSync(join(payloads, url))
      const file = { url, size: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64') }
      const channel = RELEASE_CHANNELS[row.label].replace('.yml', '-' + row.label + '.yml')
      writeFileSync(join(raw, channel), stringify({ version, files: [file], path: url, sha512: file.sha512 }))
    }
    mergeUpdateMetadataArtifacts({ metadataDir: raw, outDir: metadata })
    const assets = [payloads, metadata].flatMap(dir => readdirSync(dir).sort().map(name => ({
      name, digest: 'sha256:' + createHash('sha256').update(readFileSync(join(dir, name))).digest('hex'), state: 'uploaded',
    })))
    expect(assets).toHaveLength(signed ? 22 : 21)
    mkdirSync(join(directory, 'desktop'))
    symlinkSync(join(process.cwd(), 'desktop/scripts'), join(directory, 'desktop/scripts'), 'junction')
    return { bundle, payloads, metadata, assets, previous, evidence }
  }

  function prepareDesktop(steps: { name: string }[], run: (name: string) => { code: number, stderr: string }) {
    const setup = ['Report release comparison ranges', 'Verify desktop staging inputs']
    const ordered = steps.filter(step => setup.includes(step.name))
    expect(ordered).toHaveLength(2)
    const first = run(ordered[0]!.name)
    return first.code === 0 ? run(ordered[1]!.name) : first
  }

  test('joint preflight requires the originally resolved empty draft ID', () => {
    const jobs = parse(readReleaseWorkflow()).jobs
    const job = jobs['release-contract']
    const step = job.steps.find((item: { id?: string }) => item.id === 'joint')
    const gateRun = jobs['release-verify-gate'].steps.map((item: { run: string }) => item.run).join('\n')
      .replace(/\$\{\{ needs\.[\w-]+\.result \}\}/g, 'success')
    const directory = mkdtempSync(join(tmpdir(), 'joint-preflight-'))
    const sha = 'a'.repeat(40)
    try {
      writeFileSync(join(directory, 'gh'), `#!/bin/sh
        [ "$*" = 'api repos/fixture/release/releases?per_page=100 --paginate --slurp' ] || exit 2
        echo "$PAGES"
      `, { mode: 0o700 })
      const output = join(directory, 'output')
      const draft = { id: 42, tag_name: 'v1.2.3', draft: true, assets: [] }
      const run = (pages: unknown[], script = step.run) => {
        writeFileSync(output, '')
        return Bun.spawnSync(['bash', '-euo', 'pipefail', '-c', script], {
          cwd: directory, env: {
            PATH: directory + delimiter + process.env.PATH, HOME: directory, CLAUDE_CONFIG_DIR: directory,
            GITHUB_OUTPUT: output, GITHUB_SHA: sha, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch',
            GITHUB_REPOSITORY: 'fixture/release', RELEASE_TAG: draft.tag_name, RELEASE_SHA: sha, WORKFLOW_SHA: sha,
            OFFICIAL_RELEASE: 'true', CANDIDATE_DRAFT_ID: '42', PAGES: JSON.stringify(pages),
          },
        })
      }
      expect(run([[], [draft]]).exitCode).toBe(0)
      expect(readFileSync(output, 'utf8')).toBe('release_id=42\n')
      for (const records of [[{ ...draft, id: 43 }], [{ ...draft, assets: [{}] }], [draft, draft], []]) {
        expect(run([records]).exitCode, JSON.stringify(records)).not.toBe(0)
        expect(readFileSync(output, 'utf8')).toBe('')
      }
      expect(step.env.CANDIDATE_DRAFT_ID).toBe('${{ inputs.release_id }}')

      // The originally approved draft can change while the four verification jobs run.
      const changed = {
        replaced: [[{ ...draft, id: 43 }]],
        duplicate: [[draft], [{ ...draft, id: 43 }]],
        filled: [[{ ...draft, assets: [{ state: 'starter' }] }]],
        published: [[{ ...draft, draft: false }]],
        missing: [[]],
      }
      const admitted = Object.entries(changed).filter(([, pages]) => run(pages, gateRun).exitCode === 0)
      expect(admitted.map(([name]) => name)).toEqual([])
      const valid = run([[{ ...draft, tag_name: 'v1.2.2', id: 41 }], [draft]], gateRun)
      expect(valid.exitCode, valid.stderr.toString()).toBe(0)
      expect(readFileSync(output, 'utf8')).toBe('release_id=42\n')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test.each(['unsigned', 'signed', 'tag-apk', 'tag-manifest', 'previous', 'previous-bytes', 'build-evidence', 'patch-apk', 'seal-evidence'])(
    'joint staging verifies the exact producer archive and promotes the same reviewed bytes once: %s', scenario => {
    const directory = mkdtempSync(join(tmpdir(), 'joint-staging-'))
    const writer = parse(readReleaseWorkflow()).jobs['publish-release']
    const caller = parse(readFileSync('.github/workflows/release-please.yml', 'utf8')).jobs
    const promote = caller['promote-release'].steps.find((step: { id?: string }) => step.id === 'promote').run
    const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
    try {
      const signed = scenario === 'signed'
      const { assets, evidence, bundle, previous: desktopPrevious } = stagingFixture(directory, signed)
      const previous = { ...desktopPrevious, android_manifest_sha256: hash('old manifest') }
      symlinkSync(join(process.cwd(), 'scripts'), join(directory, 'scripts'), 'junction')
      const tag = 'v1.2.3'
      const sha = previous.candidate_sha
      const repo = 'fixture/release'
      const buildId = '12345678-1234-1234-1234-123456789abc'
      const version = '0.1.8'
      const mobile = join(directory, 'mobile')
      mkdirSync(mobile)
      writeFileSync(join(directory, 'package.json'), JSON.stringify({ packageManager: 'bun@1.4.3' }))
      writeFileSync(join(mobile, 'app.json'), JSON.stringify({ expo: { version } }))
      writeFileSync(join(mobile, 'package.json'), JSON.stringify({ version }))
      const tree = '100644 blob ' + sha + '\tmobile/app.json'
      const fingerprint = fingerprintInputs(tree + '\0', {
        platform: 'android', projectId: buildId, owner: 'fixture', packageManager: 'bun@1.4.3',
      }, () => '')
      const asset = PRODUCT_IDENTITY.mobileArtifactPrefix + '-' + version + '-' + buildId + '.apk'
      const apk = Buffer.from('PK release candidate')
      const certificateSha256 = hash('certificate')
      const previousApk = { name: PRODUCT_IDENTITY.mobileArtifactPrefix + '-0.1.7-' + buildId + '.apk', digest: 'sha256:' + hash('old'), state: 'uploaded' }
      const previousManifest = { name: 'mobile-release-android.json', digest: 'sha256:' + hash('old manifest'), state: 'uploaded' }
      const latest = { ...previous, assets: [...previous.assets, previousApk, previousManifest] }
      const changedPair = [
        { ...latest, assets: [...previous.assets, previousApk] },
        { ...latest, assets: [...previous.assets, previousApk, { ...previousManifest, digest: 'sha256:' + hash('other') }] },
        { ...latest, assets: [...previous.assets, { ...previousApk, name: previousApk.name.replace('12345678', '87654321') }, previousManifest] },
      ]
      const replaced = { ...latest, assets: latest.assets.map((file, index) => index ? file : { ...file, digest: 'sha256:' + hash('changed') }) }
      const manifest = Buffer.from(JSON.stringify({
        platform: 'android', schemaVersion: 1, destination: 'github-release', deliveredAt: '2026-12-29T10:00:00Z',
        tag, commit: sha, buildId, fingerprint, version, asset, certificateSha256, versionCode: 4,
        packageName: PRODUCT_IDENTITY.mobilePackage, sha256: hash(apk), size: apk.length,
        downloadUrl: 'https://github.com/' + repo + '/releases/download/' + tag + '/' + asset,
      }))
      const android = zipSync({
        [asset]: apk, 'mobile-release-android.json': manifest,
        'android-build.json': Buffer.from(JSON.stringify({
          tag, version, release_sha: sha, workflow_sha: sha, release_id: 42, run_id: 123, run_attempt: 1, fingerprint,
          previous: {
            release_id: 41, tag: previous.tag_name, version: '0.1.7', versionCode: 3, certificateSha256,
            sha256: hash('old'), asset: previousApk.name, manifestSha256: hash('old manifest'),
          },
        })),
      })
      writeFileSync(join(directory, 'android.zip'), android)
      const all = [...assets,
        { name: asset, digest: 'sha256:' + hash(apk), state: 'uploaded' },
        { name: 'mobile-release-android.json', digest: 'sha256:' + hash(manifest), state: 'uploaded' },
      ]
      const release = { id: 42, tag_name: tag, draft: true, prerelease: false, name: PRODUCT_IDENTITY.name + ' ' + tag, body: 'Release notes' }
      const artifact = {
        id: 567, name: 'paired-android-123-1', expired: false, digest: 'sha256:' + hash(android),
        workflow_run: { id: 123, repository_id: 7, head_repository_id: 7, head_sha: sha, head_branch: 'main' },
      }
      const log = join(directory, 'gh.log')
      const output = join(directory, 'output')
      const reports = readdirSync(evidence).sort().map(name => hash(readFileSync(join(evidence, name))) + '  artifacts/evidence/' + name)
      writeFileSync(join(directory, 'desktop-reports.sha256'), reports.join('\n') + '\n')
      writeFileSync(join(directory, 'git'), `#!/bin/bash
case "$*" in
  'rev-parse HEAD') echo "$RELEASE_SHA" ;;
  'ls-tree -r -z HEAD') printf '%s\\0' "$TREE" ;;
  'ls-remote --tags origin refs/tags/v1.2.3 refs/tags/v1.2.3^{}')
    if [[ "$DRIFT" == tag-apk ]]; then printf 'PK changed' > "artifacts/android/$APK"; fi
    if [[ "$DRIFT" == tag-manifest ]]; then echo >> artifacts/android/mobile-release-android.json; fi
    printf '%s\\trefs/tags/v1.2.3\\n' "$RELEASE_SHA" ;;
  *) exit 87 ;;
esac
`, { mode: 0o700 })
      writeFileSync(join(directory, 'gh'), `#!/bin/bash
set -euo pipefail
echo "$*" >> "$LOG"
case "$*" in
  'api repos/fixture/release/actions/artifacts/567') echo "$PRODUCER" ;;
  'api repos/fixture/release/actions/artifacts/567/zip') cat android.zip ;;
  'api repos/fixture/release/actions/artifacts/456') echo "$RECEIPT" ;;
  'api repos/fixture/release/actions/artifacts/456/zip') cat receipt.zip ;;
  'api repos/fixture/release/actions/runs/123') echo "$SOURCE_RUN" ;;
  'api repos/fixture/release/git/ref/tags/v1.2.3') echo "$TAG_REF" ;;
  'api repos/fixture/release/git/ref/tags/v1.2.2') echo "$PREVIOUS_REF" ;;
  'api repos/fixture/release/releases/latest') echo "$LATEST" ;;
  'api repos/fixture/release/releases/42')
    if grep -q 'draft=false' "$LOG"; then echo "$PUBLIC"; else echo "$RELEASE"; fi ;;
  'api repos/fixture/release/releases/42/assets?per_page=100 --paginate --slurp')
    if { [[ "$DRIFT" == after-latest ]] && grep -q '/releases/latest' "$LOG"; } ||
       { [[ "$DRIFT" == after-public ]] && grep -q 'draft=false' "$LOG"; }; then
      jq '.[0][-2].digest = ("sha256:" + ("b"*64))' <<< "$EXISTING"
    elif grep -q 'https://uploads.github.com' "$LOG"; then echo "$UPLOADED"; else echo "$EXISTING"; fi ;;
  'api --method PATCH repos/fixture/release/releases/42 -F draft=false -f make_latest=true') echo "$PUBLIC" ;;
  'api --method PATCH repos/fixture/release/releases/42 '*)
    if [[ "$DRIFT" == patch-apk ]]; then printf 'PK changed' > "artifacts/android/$APK"; fi
    echo "$RELEASE" ;;
  'api --method POST -H Content-Type: application/octet-stream --input '*)
    if [[ "$7" == *.apk ]]; then cat "$7" > observed.apk; fi
    [[ -f "$7" && "$8" == "https://uploads.github.com/repos/fixture/release/releases/42/assets?name=\${7##*/}" ]] ;;
  *) exit 88 ;;
esac
`, { mode: 0o700 })
      const run = (name: string, overrides: NodeJS.ProcessEnv = {}) => {
        for (const file of [log, output]) writeFileSync(file, '')
        const script = name === 'promote' ? promote : name === 'seal' ? 'bun --no-env-file scripts/joint-release.ts --seal artifacts'
          : writer.steps.find((step: { name: string }) => step.name === name).run
        const result = Bun.spawnSync(['bash', '-euo', 'pipefail', '-c', script], {
          cwd: directory, env: {
            PATH: directory + delimiter + process.env.PATH, HOME: directory, CLAUDE_CONFIG_DIR: directory,
            LOG: log, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: output, RUNNER_TEMP: directory,
            GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: '7', GITHUB_SHA: sha, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2',
            RELEASE_ID: '42', RELEASE_SHA: sha, RELEASE_TAG: tag, REQUESTED_TAG: tag, RELEASE_NAME: release.name,
            RELEASE_BODY: release.body, OFFICIAL_RELEASE: 'true', MACOS_SIGNED: String(signed), JOINT_ANDROID: 'true',
            DRIFT: scenario, APK: asset,
            PREVIOUS_REF: JSON.stringify({ object: { type: 'commit', sha: previous.previous_release_sha } }),
            PREVIOUS_RELEASE: JSON.stringify(previous), APP_VERSION: '1.2.3', COVERAGE_BASE_SHA: '4'.repeat(40),
            EXPO_OWNER: 'fixture', EXPO_PROJECT_ID: buildId, ANDROID_ARTIFACT_ID: '567', ANDROID_ATTEMPT: '1',
            ANDROID_DIGEST: hash(android), TREE: tree, PRODUCER: JSON.stringify(artifact), RELEASE: JSON.stringify(release),
            PUBLIC: JSON.stringify({ ...release, draft: false }), EXISTING: '[[]]', UPLOADED: JSON.stringify([all]),
            LATEST: JSON.stringify(latest), STAGED_ARTIFACT_ID: '456', TAG_REF: JSON.stringify({ object: { type: 'commit', sha } }),
            ...overrides,
          },
        })
        return { code: result.exitCode, stderr: result.stderr.toString(), log: readFileSync(log, 'utf8'), output: readFileSync(output, 'utf8') }
      }
      const prepared = prepareDesktop(writer.steps, run)
      expect(prepared.code, prepared.stderr).toBe(0)
      const verify = 'Verify paired Android staging inputs'
      for (const changed of [
        { expired: true }, { digest: 'sha256:' + hash('wrong') }, { name: 'paired-android-123-2' },
        { workflow_run: { ...artifact.workflow_run, id: 124 } }, { workflow_run: { ...artifact.workflow_run, head_sha: '3'.repeat(40) } },
      ]) {
        const rejected = run(verify, { PRODUCER: JSON.stringify({ ...artifact, ...changed }) })
        expect(rejected.code).not.toBe(0)
        expect(rejected.log).not.toContain('/zip')
      }
      const verified = run(verify)
      expect(verified.code, verified.stderr).toBe(0)
      if (scenario === 'seal-evidence') {
        const desktop = {
          tag, release_sha: sha, workflow_sha: sha, release_id: 42, run_id: 123, run_attempt: 2, assets,
          metadata: { name: release.name, body: release.body, prerelease: false },
        }
        const file = join(bundle, 'desktop-release-receipt.json')
        const joint = join(bundle, 'joint-release-receipt.json')
        writeFileSync(file, JSON.stringify(desktop))
        writeFileSync(join(evidence, 'previous.json'), JSON.stringify({ ...desktopPrevious, candidate_draft_id: undefined }))
        const historical = run('seal')
        expect(historical.code).not.toBe(0)
        expect(() => readFileSync(joint)).toThrow()
        const comparison = JSON.parse(readFileSync(join(evidence, 'comparison.json'), 'utf8'))
        writeFileSync(file, JSON.stringify({ ...desktop, schema_version: 1, comparison }))
        const replaced = { ...previous, android_manifest_sha256: hash('replaced manifest') }
        writeFileSync(join(evidence, 'previous.json'), JSON.stringify(replaced))
        expect(run('seal', { PREVIOUS_RELEASE: JSON.stringify(replaced) }).code).not.toBe(0)
        expect(() => readFileSync(joint)).toThrow()
        writeFileSync(join(evidence, 'previous.json'), JSON.stringify(previous))
        rmSync(join(evidence, 'upgrade-windows-x64.json'))
        const incomplete = run('seal')
        expect(incomplete.code).not.toBe(0)
        expect(() => readFileSync(joint)).toThrow()
        return
      }
      const upload = 'Upload verified desktop draft'
      const path = join(bundle, 'android', asset)
      writeFileSync(path, 'PK changed candidate')
      const changed = run(upload, { DRIFT: '' })
      expect(changed.code).not.toBe(0)
      expect(changed.log).not.toContain('--method')
      writeFileSync(path, apk)
      const incomplete = run(upload, { EXISTING: JSON.stringify([assets]), DRIFT: '' })
      expect(incomplete.code).not.toBe(0)
      expect(incomplete.log).not.toContain('--method')
      const movedTag = { PREVIOUS_REF: JSON.stringify({ object: { type: 'commit', sha: '9'.repeat(40) } }) }
      if (scenario === 'unsigned') {
        const blocked = run(upload, movedTag)
        expect(blocked.log.match(/--method (POST|PATCH)/g) ?? []).toHaveLength(0)
        expect(blocked.stderr).toContain('Previous release tag moved')
        expect(blocked.code).not.toBe(0)
        for (const drift of changedPair) {
          const blocked = run(upload, { LATEST: JSON.stringify(drift) })
          expect(blocked.log).not.toContain('--method')
          expect(blocked.code).not.toBe(0)
        }
      }
      if (scenario === 'build-evidence') {
        for (const file of [join(bundle, 'android/android-build.json'), join(bundle, 'mobile-release-receipt.json')]) {
          const data = JSON.parse(readFileSync(file, 'utf8'))
          const build = data.build ?? data
          build.previous.sha256 = hash('other previous')
          writeFileSync(file, JSON.stringify(data))
        }
      }
      const staged = run(upload, {
        ...(scenario === 'previous' && { LATEST: JSON.stringify({ ...latest, id: 40 }) }),
        ...(scenario === 'previous-bytes' && { LATEST: JSON.stringify(replaced) }),
      })
      if (['tag-apk', 'tag-manifest', 'previous', 'previous-bytes', 'build-evidence'].includes(scenario)) {
        expect(staged.log.match(/--method (POST|PATCH)/g) ?? []).toHaveLength(0)
        expect(staged.code).not.toBe(0)
        expect(() => readFileSync(join(bundle, 'joint-release-receipt.json'))).toThrow()
        return
      }
      expect(readFileSync(join(directory, 'observed.apk'))).toEqual(apk)
      expect(staged.code, staged.stderr).toBe(0)
      expect(staged.log.match(/--method POST/g)).toHaveLength(signed ? 24 : 23)
      if (scenario === 'patch-apk') {
        expect(readFileSync(path, 'utf8')).toBe('PK changed')
        return
      }
      const desktop = JSON.parse(readFileSync(join(bundle, 'desktop-release-receipt.json'), 'utf8'))
      expect(desktop.assets).toHaveLength(signed ? 22 : 21)
      expect(desktop.schema_version).toBe(1)
      expect(desktop.comparison).toEqual(JSON.parse(readFileSync(join(evidence, 'comparison.json'), 'utf8')))
      const joint = join(bundle, 'joint-release-receipt.json')
      const first = JSON.parse(readFileSync(joint, 'utf8'))
      expect(first.assets).toHaveLength(signed ? 24 : 23)
      for (const name of ['joint-release-receipt.json', 'desktop-release-receipt.json', 'mobile-release-receipt.json',
        'evidence/mobile-release-android.json', 'android']) {
        rmSync(join(bundle, name), { recursive: true })
      }
      const restored = run(verify, { GITHUB_RUN_ATTEMPT: '3' })
      expect(restored.code, restored.stderr).toBe(0)
      const retry = run(upload, { EXISTING: JSON.stringify([all]), GITHUB_RUN_ATTEMPT: '3' })
      expect(retry.code, retry.stderr).toBe(0)
      expect(retry.log).not.toContain('--method')
      const recovered = JSON.parse(readFileSync(joint, 'utf8'))
      expect(recovered.run_attempt).toBe(3)
      expect(recovered.android_artifact).toEqual({ id: 567, attempt: 1, digest: artifact.digest })
      expect(recovered.assets).toEqual(first.assets)
      const files = [...readdirSync(bundle).filter(name => name.endsWith('-receipt.json')),
        ...readdirSync(evidence).map(name => 'evidence/' + name)]
      const archive = zipSync(Object.fromEntries(files.map(name => [name, readFileSync(join(bundle, name))])))
      writeFileSync(join(directory, 'receipt.zip'), archive)
      const source = {
        id: 123, run_attempt: 3, head_sha: sha, head_branch: 'main', status: 'completed', conclusion: 'success',
        path: '.github/workflows/release-please.yml', event: 'workflow_dispatch', repository: { id: 7 }, head_repository: { id: 7 },
      }
      const approval = {
        EXISTING: JSON.stringify([all]), SOURCE_RUN: JSON.stringify(source), GITHUB_SHA: '5'.repeat(40),
        RECEIPT: JSON.stringify({ ...artifact, id: 456, digest: 'sha256:' + hash(archive), name: 'desktop-release-receipt-3' }),
      }
      const promoted = run('promote', approval)
      expect(promoted.code, promoted.stderr).toBe(0)
      expect(promoted.output).toBe('release_tag=' + tag + '\n')
      expect(promoted.log.match(/--method PATCH/g)).toHaveLength(1)
      const resumed = run('promote', { ...approval, RELEASE: JSON.stringify({ ...release, draft: false }) })
      expect(resumed.code, resumed.stderr).toBe(0)
      expect(resumed.log).not.toContain('--method')
      if (!signed) {
        const blocked = run('promote', { ...approval, ...movedTag })
        expect(blocked.code).not.toBe(0)
        expect(blocked.stderr).toContain('Previous release tag moved')
        expect(blocked.log).not.toContain('--method')
        expect(blocked.output).toBe('')
        const historical = Object.fromEntries(files.map(file => [file, readFileSync(join(bundle, file))]))
        const removeFields = (name: string, fields: string[]) => {
          const record = JSON.parse(historical[name]!.toString())
          const previous = record.android_build?.previous ?? record.build?.previous ?? record
          for (const field of fields) delete previous[field]
          historical[name] = Buffer.from(JSON.stringify(record))
        }
        const replayArchive = (published: boolean) => {
          const bytes = zipSync(historical)
          writeFileSync(join(directory, 'receipt.zip'), bytes)
          return run('promote', {
            ...approval, RELEASE: JSON.stringify({ ...release, draft: !published }),
            RECEIPT: JSON.stringify({ ...JSON.parse(approval.RECEIPT), digest: 'sha256:' + hash(bytes) }),
          })
        }
        for (const file of ['joint-release-receipt.json', 'mobile-release-receipt.json']) {
          removeFields(file, ['asset', 'manifestSha256'])
        }
        const partial = replayArchive(false)
        expect(partial.code).not.toBe(0)
        expect(partial.log).not.toContain('--method')
        removeFields('evidence/previous.json', ['android_manifest_sha256'])
        const prior = replayArchive(false)
        expect(prior.code, prior.stderr).toBe(0)
        expect(prior.log.match(/--method PATCH/g)).toHaveLength(1)
        for (const file of ['desktop-release-receipt.json', 'joint-release-receipt.json', 'evidence/previous.json']) {
          const record = JSON.parse(historical[file]!.toString())
          delete record.schema_version
          delete record.comparison
          delete record.candidate_draft_id
          historical[file] = Buffer.from(JSON.stringify(record))
        }
        const replay = replayArchive(true)
        expect(replay.code, replay.stderr).toBe(0)
        expect(replay.log).not.toContain('--method')
        expect(replay.log).not.toContain('git/ref/tags/v1.2.2')
        expect(replay.output).toBe('release_tag=' + tag + '\n')
        writeFileSync(join(directory, 'receipt.zip'), archive)
      }
      const failures: [scenario: string, rejected: boolean, output: string, patches: number][] = []
      for (const changed of [replaced, { ...latest, assets: previous.assets }]) {
        const rejected = run('promote', { ...approval, LATEST: JSON.stringify(changed) })
        failures.push(['previous assets', rejected.code !== 0, rejected.output, rejected.log.match(/--method PATCH/g)?.length ?? 0])
      }
      for (const drift of ['after-latest', 'after-public']) {
        const blocked = run('promote', { ...approval, DRIFT: drift })
        failures.push([drift, blocked.code !== 0, blocked.output, blocked.log.match(/--method PATCH/g)?.length ?? 0])
      }
      for (const [file, fields] of [
        ['comparison', { coverage_base_sha: '9'.repeat(40) }], ['previous', { candidate_draft_id: 43 }],
      ] as const) {
        const name = 'evidence/' + file + '.json'
        const entries = Object.fromEntries(files.map(file => [file, readFileSync(join(bundle, file))]))
        entries[name] = Buffer.from(JSON.stringify({ ...JSON.parse(entries[name]!.toString()), ...fields }))
        const modified = zipSync(entries)
        writeFileSync(join(directory, 'receipt.zip'), modified)
        const altered = { ...JSON.parse(approval.RECEIPT), digest: 'sha256:' + hash(modified) }
        const blocked = run('promote', { ...approval, RECEIPT: JSON.stringify(altered) })
        failures.push([file, blocked.code !== 0, blocked.output, blocked.log.match(/--method PATCH/g)?.length ?? 0])
      }
      expect(failures).toEqual([
        ['previous assets', true, '', 0], ['previous assets', true, '', 0],
        ['after-latest', true, '', 0], ['after-public', true, '', 1],
        ['comparison', true, '', 0], ['previous', true, '', 0],
      ])
      writeFileSync(join(directory, 'receipt.zip'), archive)
      expect(staged.log).toContain('/artifacts/android/' + asset)
      expect(staged.log).toContain('/artifacts/android/mobile-release-android.json')
      expect(staged.log).not.toContain('--input artifacts/')
      expect(first.comparison).toEqual(JSON.parse(readFileSync(join(evidence, 'comparison.json'), 'utf8')))
      expect(first.comparison).toEqual(desktop.comparison)
      for (const overrides of [
        ...(!signed ? changedPair.map(item => ({ LATEST: JSON.stringify(item) })) : []),
        { JOINT_ANDROID: 'false' }, { EXISTING: JSON.stringify([assets]) }, { EXISTING: JSON.stringify([[...all, all[0]]]) },
        { RELEASE: JSON.stringify({ ...release, body: 'edited' }) }, { LATEST: JSON.stringify({ ...previous, id: 40 }) },
        { SOURCE_RUN: JSON.stringify({ ...source, event: 'push' }) },
      ]) {
        const blocked = run('promote', { ...approval, ...overrides })
        expect(blocked.code, JSON.stringify(overrides)).not.toBe(0)
        expect(blocked.log).not.toContain('--method')
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }, 20000)

  test.skipIf(process.platform !== 'linux')('recovery checks macOS blockmaps without a desktop install', () => {
    const steps = parse(readReleaseWorkflow()).jobs['publish-release'].steps
    const merge = steps.find((step: { name: string }) => step.name === 'Merge standard update metadata')
    const directory = mkdtempSync(join(tmpdir(), 'release-recovery-'))
    try {
      const { payloads } = stagingFixture(directory, false)
      symlinkSync(join(process.cwd(), 'scripts'), join(directory, 'scripts'), 'junction')
      const archive = 'EchoFlow-AgentMates-1.2.3-mac-x64.zip'
      writeFileSync(join(payloads, archive + '.blockmap'), Bun.gzipSync(JSON.stringify({
        version: '2', files: [{ name: 'file', offset: 0, sizes: [releaseAssetBytes(archive).length], checksums: ['stale'] }],
      })))
      const result = Bun.spawnSync(['bash', '-ec', merge.run], {
        cwd: directory, env: { HOME: directory, CLAUDE_CONFIG_DIR: join(directory, 'config'), PATH: process.env.PATH, APP_VERSION: '1.2.3' },
      })
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr.toString()).toContain(archive + '.blockmap: block checksum mismatch')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test.each(['clean', 'duplicate payload', 'duplicate channel', 'duplicate report', 'stale report', 'stale blockmap',
    'stale channel', 'missing binding', 'future attempt'])('matrix collection: %s', scenario => {
    const { build, 'publish-release': { steps } } = parse(readReleaseWorkflow()).jobs
    const collect = steps.find((step: { name: string }) => step.name === 'Collect desktop matrix inputs')
    const handoff = build.steps.find((step: { id?: string }) => step.id === 'handoff')
    const directory = mkdtempSync(join(tmpdir(), 'matrix-'))
    const bundle = join(directory, 'artifacts')
    const bindings: Record<string, string> = {}
    try {
      writeFileSync(join(directory, 'gh'), `#!/bin/bash
[[ "$1" == api && "$2" =~ ^repos/fixture/release/actions/artifacts/([0-9]+)/zip$ ]] || exit 88
cat "$HOME/\${BASH_REMATCH[1]}.zip"
`, { mode: 0o700 })
      for (const [index, row] of releaseMatrix().entries()) {
        const retry = row.label === 'Windows-ARM64'
        const attempt = retry ? 2 : 1
        const channel = RELEASE_CHANNELS[row.label].replace('.yml', '-' + row.label + '.yml')
        const raw: Record<string, Buffer> = { [channel]: Buffer.from(row.label) }
        const report = 'upgrade-' + row.label.toLowerCase() + '.json'
        const source: Record<string, Buffer> = { ...raw, [report]: Buffer.from(JSON.stringify({ runAttempt: attempt })) }
        for (const name of packagedAssetNames(row, '1.2.3')) {
          source[name] = Buffer.from(name)
          if (!row.label.startsWith('Linux')) source[name + '.blockmap'] = Buffer.from(name)
        }
        if (retry) {
          if (scenario === 'missing binding') continue
          if (scenario === 'stale report') source[report] = Buffer.from('{"runAttempt":1}')
          if (scenario === 'duplicate payload') source['EchoFlow-AgentMates-1.2.3-win-x64.exe'] = Buffer.from('other')
          if (scenario === 'duplicate channel') raw['latest-Windows-x64.yml'] = Buffer.from('other')
          if (scenario === 'duplicate report') source['upgrade-windows-x64.json'] = Buffer.from('other')
        }
        const archive = (id: number, files: Record<string, Buffer>) => {
          const bytes = zipSync(files)
          writeFileSync(join(directory, id + '.zip'), bytes)
          return createHash('sha256').update(bytes).digest('hex')
        }
        const id = 100 + index * 2
        const output = join(directory, row.label)
        const bound = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', handoff.run.replace('${{ matrix.label }}', row.label)], {
          cwd: directory, env: {
            PATH: process.env.PATH, HOME: directory, CLAUDE_CONFIG_DIR: join(directory, 'config'), GITHUB_OUTPUT: output,
            GITHUB_RUN_ATTEMPT: retry && scenario === 'future attempt' ? '3' : String(attempt),
            BUNDLE_ID: String(id), BUNDLE_DIGEST: archive(id, source), CHANNEL_ID: String(id + 1), CHANNEL_DIGEST: archive(id + 1, raw),
          },
        })
        expect(bound.exitCode, bound.stderr.toString()).toBe(0)
        expect(build.outputs[row.label]).toBe('${{ steps.handoff.outputs.' + row.label + ' }}')
        Object.assign(bindings, Object.fromEntries([readFileSync(output, 'utf8').trim().split('=')]))
        if (retry && scenario === 'stale blockmap') archive(id, { ...source, 'EchoFlow-AgentMates-1.2.3-win-arm64.exe.blockmap': Buffer.from('old') })
        if (retry && scenario === 'stale channel') archive(id + 1, { [channel]: Buffer.from('old') })
      }
      const result = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', collect.run], {
        cwd: directory, env: {
          PATH: directory + ':' + process.env.PATH, HOME: directory, CLAUDE_CONFIG_DIR: join(directory, 'config'),
          GITHUB_REPOSITORY: 'fixture/release', GITHUB_RUN_ATTEMPT: '2', RUNNER_TEMP: directory, MATRIX_ARTIFACTS: JSON.stringify(bindings),
        },
      })
      if (scenario !== 'clean') {
        expect(result.exitCode).not.toBe(0)
        return
      }
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      expect(collect.env.MATRIX_ARTIFACTS).toBe('${{ toJSON(needs.build.outputs) }}')
      expect(Object.keys(build.outputs).sort()).toEqual(Object.keys(bindings).sort())
      expect(readdirSync(join(bundle, 'release-assets'))).toHaveLength(18)
      expect(readdirSync(join(bundle, 'update-metadata'))).toHaveLength(6)
      expect(readdirSync(join(bundle, 'evidence'))).toHaveLength(6)
      const reports = readFileSync(join(directory, 'desktop-reports.sha256'), 'utf8').trim().split('\n')
      expect(reports).toHaveLength(6)
      for (const name of readdirSync(join(bundle, 'evidence'))) {
        const digest = createHash('sha256').update(readFileSync(join(bundle, 'evidence', name))).digest('hex')
        expect(reports).toContain(digest + '  artifacts/evidence/' + name)
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('staging rejects an extra AppImage blockmap before the first draft write', () => {
    const steps = parse(readReleaseWorkflow()).jobs['publish-release'].steps
    const index = (name: string) => steps.findIndex((step: { name: string }) => step.name === name)
    const directory = mkdtempSync(join(tmpdir(), 'release-extra-'))
    try {
      const { payloads } = stagingFixture(directory, false)
      writeFileSync(join(payloads, 'EchoFlow-AgentMates-1.2.3-linux-arm64.AppImage.blockmap'), 'optional')
      const log = join(directory, 'writes')
      writeFileSync(log, '')
      writeFileSync(join(directory, 'gh'), `#!/bin/bash
if [[ "$*" == *--method* ]]; then echo "$*" >> "$HOME/writes"; fi
if [[ "$*" == *"/assets?"* ]]; then echo '[]'
else echo '{"id":42,"tag_name":"v1.2.3","draft":true,"name":"EchoFlow AgentMates v1.2.3","body":"fixture","prerelease":false}'; fi
`, { mode: 0o700 })
      const commands = [steps[index('Validate complete release asset set')], ...steps.slice(
        index('Validate standard update metadata set'), index('Upload verified desktop draft') + 1)]
      const result = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', commands.map((step: { run: string }) => step.run).join('\n')], {
        cwd: directory, env: {
          PATH: directory + ':' + process.env.PATH, HOME: directory, CLAUDE_CONFIG_DIR: join(directory, 'config'),
          APP_VERSION: '1.2.3', MACOS_SIGNED: 'false', RELEASE_ID: '42', RELEASE_TAG: 'v1.2.3',
          RELEASE_NAME: 'EchoFlow AgentMates v1.2.3', RELEASE_BODY: 'fixture', GITHUB_REPOSITORY: 'fixture/release',
          RUNNER_TEMP: directory, OFFICIAL_RELEASE: 'true',
        },
      })
      const writes = readFileSync(log, 'utf8')
      expect(writes.match(/--method POST/g) ?? []).toHaveLength(0)
      expect(writes).toBe('')
      expect(result.exitCode).not.toBe(0)
      expect(result.stdout.toString() + result.stderr.toString()).toContain('AppImage.blockmap')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  function draftFixture(directory: string, signed: boolean) {
    const steps = parse(readReleaseWorkflow()).jobs['publish-release'].steps
    const script = (name: string) => steps.find((step: { name: string }) => step.name === name).run as string
    symlinkSync(join(process.cwd(), 'scripts'), join(directory, 'scripts'), 'junction')
    const fakeBin = join(directory, 'bin')
    mkdirSync(fakeBin)
    writeFileSync(join(fakeBin, 'git'), `#!/bin/bash
[[ "$*" == 'ls-remote --tags origin refs/tags/v1.2.3 refs/tags/v1.2.3^{}' ]] || exit 88
if { [[ "$DRIFT" == move-before-write && -e "$HOME/tag-checked" ]] ||
     { [[ "$DRIFT" == move-after-patch ]] && grep -q -- '--method PATCH' "$FAKE_GH_LOG"; } ||
     { [[ "$DRIFT" == move-after-upload ]] && grep -q 'https://uploads.github.com' "$FAKE_GH_LOG"; }; }; then
  printf '%040d\trefs/tags/v1.2.3\n' 9
  exit 0
fi
touch "$HOME/tag-checked"
if [[ "$DRIFT" == tag-file ]]; then printf 'replacement' > "$SOURCE_ASSET"; fi
printf '%s' "$FAKE_TAGS"
`, { mode: 0o700 })
    writeFileSync(join(fakeBin, 'gh'), `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
if [[ "$*" == *"--method PATCH"* || "$*" == *"--method POST repos/fixture/release/releases "* ]]; then
  if [[ "$DRIFT" == patch-file ]]; then printf 'replacement' > "$SOURCE_ASSET"; fi
  printf '%s\\n' "$FAKE_STAGED_RELEASE"
elif [[ "$*" == *"--method POST"* ]]; then
  [[ "$*" == *"https://uploads.github.com/repos/fixture/release/releases/42/assets?name="* ]] || exit 88
  if [[ "$*" == *"assets?name=EchoFlow-AgentMates-1.2.3-win-x64.exe" ]]; then
    while [[ "$1" != --input ]]; do shift; done
    cat "$2" > "$HOME/observed"
  fi
  printf '{}'
elif [[ "$*" == 'api repos/fixture/release/releases/41' ]]; then
  if [[ "$DRIFT" == previous-after-upload ]] && grep -q 'https://uploads.github.com' "$FAKE_GH_LOG"; then
    jq '.assets[-1].digest = ("sha256:" + ("b"*64))' <<< "$REMOTE_PREVIOUS"
  else printf '%s' "$REMOTE_PREVIOUS"; fi
elif [[ "$*" == 'api repos/fixture/release/git/ref/tags/v1.2.2' ]]; then
  if [[ "$DRIFT" == previous-tag ]] ||
      { [[ "$DRIFT" == previous-tag-after-upload ]] && grep -q 'https://uploads.github.com' "$FAKE_GH_LOG"; }; then
    jq '.object.sha = ("9"*40)' <<< "$PREVIOUS_REF"
  else printf '%s' "$PREVIOUS_REF"; fi
elif [[ "$*" == *"/releases/$RELEASE_ID/assets?"* ]]; then
  [[ "$*" == *"--paginate --slurp" ]] || exit 88
  if [[ "$DRIFT" == tag-assets && -e "$HOME/tag-checked" ]] ||
      [[ "$DRIFT" == final-assets && -e "$HOME/read-final" ]] ||
      { [[ "$DRIFT" == patch-assets ]] && grep -q -- '--method PATCH' "$FAKE_GH_LOG"; }; then
    printf '[[{"name":"other.exe","state":"uploaded"}]]'
  elif grep -q 'https://uploads.github.com' "$FAKE_GH_LOG"; then printf '%s\\n' "$FAKE_UPLOADED_ASSETS"
  else printf '%s\\n' "$EXISTING_ASSETS"; fi
elif [[ "$*" == *"/releases/$RELEASE_ID" ]]; then
  if [[ -n "\${DRIFT_REPORT:-}" ]] && grep -q 'https://uploads.github.com' "$FAKE_GH_LOG"; then
    printf '\\n' >> "$DRIFT_REPORT"
  fi
  if [[ "$DRIFT" == tag-metadata && -e "$HOME/tag-checked" ]]; then
    jq '.body = "edited"' <<< "$FAKE_RELEASE"
  elif grep -q 'https://uploads.github.com' "$FAKE_GH_LOG"; then
    touch "$HOME/read-final"
    printf '%s\\n' "$FAKE_FINAL_RELEASE"
  elif grep -q -- '--method' "$FAKE_GH_LOG"; then printf '%s\\n' "$FAKE_STAGED_RELEASE"
  else printf '%s\\n' "$FAKE_RELEASE"; fi
elif [[ "$*" == *"/releases?"* ]]; then
  [[ "$FAKE_LOOKUP_FAILURE" != true ]] || exit 17
  if [[ "$*" == *"--slurp"* && "$*" == *"--jq"* ]]; then
    printf '%s\\n' 'the --slurp option is not supported with --jq' >&2
    exit 1
  fi
  if [[ "$DRIFT" == tag-draft && -e "$HOME/tag-checked" ]]; then printf '[[%s]]' "$FAKE_RELEASE"
  else printf '%s\\n' "$FAKE_RELEASE_PAGES"; fi
else
  exit 88
fi
`)
    chmodSync(join(fakeBin, 'gh'), 0o755)
    const release = { id: 42, tag_name: 'v1.2.3', draft: true, target_commitish: '1'.repeat(40) }
    const metadata = { name: 'EchoFlow AgentMates v1.2.3', body: 'Fixture release\n\nSecond paragraph.\n', prerelease: false }
    const log = join(directory, 'gh.log')
    const output = join(directory, 'output')
    const receiptPath = join(directory, 'artifacts/desktop-release-receipt.json')
    const releaseSha = '1'.repeat(40)
    const workflowSha = '2'.repeat(40)
    const { bundle, payloads, assets, previous, evidence } = stagingFixture(directory, signed)
    const source = join(payloads, 'EchoFlow-AgentMates-1.2.3-win-x64.exe')
    const reports = readdirSync(evidence).sort().map(name => {
      const digest = createHash('sha256').update(readFileSync(join(evidence, name))).digest('hex')
      return digest + '  artifacts/evidence/' + name
    })
    writeFileSync(join(directory, 'desktop-reports.sha256'), reports.join('\n') + '\n')
    const run = (name: string, overrides: NodeJS.ProcessEnv = {}) => {
      writeFileSync(log, '')
      writeFileSync(output, '')
      rmSync(receiptPath, { force: true })
      rmSync(join(directory, 'tag-checked'), { force: true })
      rmSync(join(directory, 'read-final'), { force: true })
      const result = Bun.spawnSync(['bash', '-e', '-o', 'pipefail', '-c', script(name)], {
        cwd: directory,
        env: {
          PATH: `${fakeBin}:${process.env.PATH}`,
          HOME: directory,
          CLAUDE_CONFIG_DIR: join(directory, 'config'),
          APP_VERSION: '1.2.3',
          PREVIOUS_RELEASE: JSON.stringify(previous),
          RUNNER_TEMP: directory,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: join(directory, 'summary'),
          COVERAGE_BASE_SHA: '4'.repeat(40),
          GITHUB_REPOSITORY: 'fixture/release',
          RELEASE_ID: '42',
          RELEASE_TAG: 'v1.2.3',
          REQUESTED_TAG: 'v1.2.3',
          FAKE_TAGS: workflowSha + '\trefs/tags/v1.2.3\n' + releaseSha + '\trefs/tags/v1.2.3^{}\n',
          RELEASE_NAME: metadata.name,
          RELEASE_BODY: metadata.body,
          FAKE_STAGED_RELEASE: JSON.stringify({ ...release, ...metadata }),
          FAKE_FINAL_RELEASE: JSON.stringify({ ...release, ...metadata }),
          OFFICIAL_RELEASE: 'true',
          MACOS_SIGNED: String(signed),
          FAKE_RELEASE: JSON.stringify(release),
          FAKE_RELEASE_PAGES: JSON.stringify([[], [release]]),
          FAKE_LOOKUP_FAILURE: 'false',
          RELEASE_SHA: releaseSha, GITHUB_SHA: workflowSha, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2',
          EXISTING_ASSETS: '[[]]',
          FAKE_UPLOADED_ASSETS: JSON.stringify([assets.slice(2), assets.slice(0, 2)]),
          REMOTE_PREVIOUS: JSON.stringify(previous),
          PREVIOUS_REF: JSON.stringify({ object: { type: 'commit', sha: previous.previous_release_sha } }),
          FAKE_GH_LOG: log,
          DRIFT: '', SOURCE_ASSET: source,
          ...overrides,
        },
      })
      return { code: result.exitCode, stderr: result.stderr.toString(), log: readFileSync(log, 'utf8'), output: readFileSync(output, 'utf8') }
    }
    const prepare = () => prepareDesktop(steps, run)
    return { run, prepare, receiptPath, bundle, payloads, assets, previous, evidence, release, metadata, releaseSha, workflowSha, source }
  }

  test.each(['before upload', 'after upload', 'receipt retry'])(
    'desktop staging blocks a replaced previous installer: %s', scenario => {
      const directory = mkdtempSync(join(tmpdir(), 'release-previous-'))
      try {
        const { prepare, run, assets, previous, receiptPath, release, metadata } = draftFixture(directory, false)
        const prepared = prepare()
        expect(prepared.code, prepared.stderr).toBe(0)
        const changed = previous.assets.map((asset, index) => index ? asset : { ...asset, digest: 'sha256:' + 'b'.repeat(64) })
        const result = run('Upload verified desktop draft', {
          ...(scenario === 'after upload'
            ? { DRIFT: 'previous-after-upload' }
            : { REMOTE_PREVIOUS: JSON.stringify({ ...previous, assets: changed }) }),
          ...(scenario === 'receipt retry' && {
            GITHUB_RUN_ATTEMPT: '3', EXISTING_ASSETS: JSON.stringify([assets]),
            FAKE_RELEASE: JSON.stringify({ ...release, ...metadata }),
          }),
        })
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain('Previous asset changed')
        expect(result.log.match(/--method (POST|PATCH)/g) ?? []).toHaveLength(scenario === 'after upload' ? assets.length + 1 : 0)
        expect(() => readFileSync(receiptPath)).toThrow()
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    })

  test('desktop staging checks the previous tag before upload, after upload and on receipt retry', () => {
    const directory = mkdtempSync(join(tmpdir(), 'release-previous-tag-'))
    try {
      const { prepare, run, assets, receiptPath, release, metadata } = draftFixture(directory, false)
      const prepared = prepare()
      expect(prepared.code, prepared.stderr).toBe(0)
      for (const phase of ['before upload', 'after upload', 'receipt retry']) {
        const result = run('Upload verified desktop draft', {
          DRIFT: phase === 'after upload' ? 'previous-tag-after-upload' : 'previous-tag',
          ...(phase === 'receipt retry' && {
            GITHUB_RUN_ATTEMPT: '3', EXISTING_ASSETS: JSON.stringify([assets]),
            FAKE_RELEASE: JSON.stringify({ ...release, ...metadata }),
          }),
        })
        expect(result.log.match(/--method (POST|PATCH)/g) ?? [], phase).toHaveLength(phase === 'after upload' ? assets.length + 1 : 0)
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain('Previous release tag moved')
        expect(() => readFileSync(receiptPath)).toThrow()
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test.each(['move-before-write', 'move-after-patch', 'move-after-upload'])('withholds a draft receipt when the tag moves: %s', scenario => {
    const directory = mkdtempSync(join(tmpdir(), 'release-tag-'))
    try {
      const { prepare, run, assets, receiptPath, release, metadata } = draftFixture(directory, false)
      const prepared = prepare()
      expect(prepared.code, prepared.stderr).toBe(0)
      const upload = 'Upload verified desktop draft'
      const result = run(upload, { DRIFT: scenario })
      expect(result.code).not.toBe(0)
      expect(result.log.match(/--method PATCH/g) ?? []).toHaveLength(scenario === 'move-before-write' ? 0 : 1)
      expect(result.log.match(/--method POST/g) ?? []).toHaveLength(scenario === 'move-after-upload' ? assets.length : 0)
      expect(() => readFileSync(receiptPath)).toThrow()
      if (scenario === 'move-before-write') {
        const complete = { EXISTING_ASSETS: JSON.stringify([assets]), FAKE_RELEASE: JSON.stringify({ ...release, ...metadata }) }
        const changed = run(upload, { ...complete, DRIFT: scenario })
        expect(changed.code).not.toBe(0)
        expect(changed.log).not.toContain('--method')
        expect(() => readFileSync(receiptPath)).toThrow()
        const retry = run(upload, complete)
        expect(retry.code, retry.stderr).toBe(0)
        expect(retry.log).not.toContain('--method')
        expect(JSON.parse(readFileSync(receiptPath, 'utf8')).release_id).toBe(release.id)
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test.each(['tag-file', 'tag-assets', 'tag-metadata', 'tag-draft', 'patch-assets', 'patch-file', 'final-assets', 'manual-target', 'new-id', 'zip', 'dmg', 'exe'])(
    'staging checks the last draft snapshot and uploaded bytes: %s', scenario => {
      const directory = mkdtempSync(join(tmpdir(), 'release-race-'))
      try {
        const { run, prepare, receiptPath, payloads, release, metadata, assets, source } = draftFixture(directory, scenario === 'zip')
        const swappedMap = scenario === 'zip' || scenario === 'dmg' || scenario === 'exe'
        if (swappedMap) {
          const platform = scenario === 'exe' ? 'win' : 'mac'
          const map = 'EchoFlow-AgentMates-1.2.3-' + platform + '-x64.' + scenario + '.blockmap'
          writeFileSync(join(payloads, map), readFileSync(join(payloads, map.replace('x64', 'arm64'))))
        }
        const prepared = prepare()
        if (swappedMap) {
          expect(prepared.code).not.toBe(0)
          expect(prepared.stderr).toContain(scenario + '.blockmap')
          return
        }
        expect(prepared.code, prepared.stderr).toBe(0)
        const original = readFileSync(source)
        const result = run('Upload verified desktop draft', {
          DRIFT: scenario,
          ...(scenario === 'tag-draft' && { OFFICIAL_RELEASE: 'false', RELEASE_ID: '', FAKE_RELEASE_PAGES: '[[]]' }),
          ...(scenario === 'manual-target' && {
            OFFICIAL_RELEASE: 'false', REQUESTED_TAG: '', FAKE_TAGS: '',
            FAKE_RELEASE: JSON.stringify({ ...release, target_commitish: 'main' }),
          }),
          ...(scenario === 'new-id' && {
            RELEASE_ID: '43', GITHUB_RUN_ATTEMPT: '3', EXISTING_ASSETS: JSON.stringify([assets]),
            FAKE_RELEASE: JSON.stringify({ ...release, ...metadata, id: 43 }),
          }),
        })
        const writes = result.log.match(/--method (PATCH|POST)/g) ?? []
        expect(readdirSync(directory).filter(name => name.startsWith('desktop-upload.'))).toEqual([])
        if (scenario === 'patch-file') {
          expect(readFileSync(source, 'utf8')).toBe('replacement')
          expect(readFileSync(join(directory, 'observed'))).toEqual(original)
          expect(result.code, result.stderr).toBe(0)
        } else if (scenario === 'manual-target' || scenario === 'final-assets') {
          expect(writes).toHaveLength(1 + assets.length)
          expect(result.code === 0, result.stderr).toBe(scenario === 'manual-target')
          expect(() => readFileSync(receiptPath)).toThrow()
        } else {
          expect(writes).toEqual(scenario === 'patch-assets' ? ['--method PATCH'] : [])
          expect(result.code).not.toBe(0)
          expect(() => readFileSync(receiptPath)).toThrow()
        }
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    })

  test.each(['missing', 'changed', 'draft', 'downgrade', 'future'])('official smoke binds the staged comparison and draft: %s', async scenario => {
    const directory = mkdtempSync(join(tmpdir(), 'release-comparison-'))
    try {
      const { run, prepare, receiptPath, bundle, evidence, releaseSha } = draftFixture(directory, false)
      const prepared = prepare()
      expect(prepared.code, prepared.stderr).toBe(0)
      const result = run('Upload verified desktop draft')
      expect(result.code, result.stderr).toBe(0)
      const config = { bundle, version: '1.2.3', sha: releaseSha, macos: 'unsigned', phase: 'smoke', previous: '1.2.2' }
      const report = join(evidence, 'comparison.json')
      const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
      if (scenario === 'missing') rmSync(report)
      if (scenario === 'changed') {
        const comparison = JSON.parse(readFileSync(report, 'utf8'))
        writeFileSync(report, JSON.stringify({ ...comparison, coverage_base_sha: '8'.repeat(40) }))
      }
      if (scenario === 'draft') receipt.release_id = 43
      if (scenario === 'downgrade') {
        delete receipt.schema_version
        delete receipt.comparison
      }
      if (scenario === 'future') receipt.schema_version = 999
      writeFileSync(receiptPath, JSON.stringify(receipt))
      await expect(verifyDesktopUpgrade(config)).rejects.toThrow(/comparison|draft|schema_version/)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test.each([false, true])('draft lookup and staging bind the existing release ID to verified remote bytes (signed: %s)', async signed => {
    const directory = mkdtempSync(join(tmpdir(), 'release-identity-'))
    try {
      const { run, receiptPath, bundle, payloads, assets, previous, evidence, release, metadata, releaseSha, workflowSha } =
        draftFixture(directory, signed)
      const lookup = 'Verify existing release record'
      const found = run(lookup)
      expect(found.code, found.stderr).toBe(0)
      expect(found.output).toBe('release_id=42\n')
      expect(found.log).toContain('--paginate --slurp')
      expect(run(lookup, { FAKE_RELEASE_PAGES: '[[]]' }).code).not.toBe(0)
      expect(run(lookup, { FAKE_LOOKUP_FAILURE: 'true' }).code).not.toBe(0)
      const manualMissing = run(lookup, { OFFICIAL_RELEASE: 'false', FAKE_RELEASE_PAGES: '[[]]' })
      expect(manualMissing.code).toBe(0)
      expect(manualMissing.output).toBe('')
      for (const record of [{ ...release, draft: false }, ...[null, 0, -1, 1.5, 'invalid'].map(id => ({ ...release, id }))]) {
        expect(run(lookup, { FAKE_RELEASE_PAGES: JSON.stringify([[record]]) }).code).not.toBe(0)
      }
      expect(run(lookup, { FAKE_RELEASE_PAGES: JSON.stringify([[release], [release]]) }).code).not.toBe(0)

      const verify = 'Verify desktop staging inputs'
      const upload = 'Upload verified desktop draft'
      const reported = run('Report release comparison ranges')
      expect(reported.code, reported.stderr).toBe(0)
      const prepared = run(verify)
      expect(prepared.code, prepared.stderr).toBe(0)
      const comparison = join(evidence, 'comparison.json')
      const ranges = readFileSync(comparison, 'utf8')
      if (signed) {
        for (const report of [comparison, join(evidence, 'previous.json')]) {
          const original = readFileSync(report, 'utf8')
          const changed = run(upload, { DRIFT_REPORT: report })
          expect(changed.log).toContain('assets?name=latest.yml')
          expect(changed.code, report).not.toBe(0)
          expect(() => readFileSync(receiptPath)).toThrow()
          writeFileSync(report, original)
        }
      } else {
        for (const field of ['candidate_sha', 'previous_release_sha', 'coverage_base_sha', 'missing']) {
          if (field === 'missing') rmSync(comparison)
          else writeFileSync(comparison, JSON.stringify({ ...JSON.parse(ranges), [field]: '5'.repeat(40) }))
          const changed = run(upload)
          expect(changed.log, field).not.toContain('--method')
          expect(changed.code, field).not.toBe(0)
          expect(() => readFileSync(receiptPath)).toThrow()
        }
        writeFileSync(comparison, ranges)
        const wrongBase = run(upload, { COVERAGE_BASE_SHA: '6'.repeat(40) })
        expect(wrongBase.log).not.toContain('--method')
        expect(wrongBase.code).not.toBe(0)
      }
      const uploaded = run(upload)
      expect(uploaded.code, uploaded.stderr).toBe(0)
      const stagedReceipt = readFileSync(receiptPath, 'utf8')
      expect(JSON.parse(stagedReceipt)).toEqual({
        schema_version: 1, comparison: JSON.parse(ranges),
        tag: 'v1.2.3', release_sha: releaseSha, workflow_sha: workflowSha,
        run_id: 123, run_attempt: 2, release_id: 42, metadata, assets,
      })
      const config = { bundle, version: '1.2.3', sha: releaseSha, macos: signed ? 'signed' : 'unsigned' }
      await expect(verifyDesktopUpgrade({ ...config, phase: 'artifacts' })).resolves.toMatchObject({ phase: 'artifacts' })
      const smoke = { ...config, phase: 'smoke', previous: '1.2.2' }
      await expect(verifyDesktopUpgrade(smoke)).resolves.toMatchObject({ phase: 'smoke' })
      expect([...uploaded.log.matchAll(/assets\?name=(\S+)/g)].map(match => match[1])).toEqual(assets.map(asset => asset.name))
      for (const fields of [{ name: null }, { body: 'Unexpected body' }, { prerelease: 'false' }, { draft: false }]) {
        const result = run(upload, { FAKE_STAGED_RELEASE: JSON.stringify({ ...release, ...metadata, ...fields }) })
        expect(result.code, JSON.stringify(fields)).not.toBe(0)
        expect(result.log).not.toContain('--method POST')
        expect(() => readFileSync(receiptPath)).toThrow()
      }
      expect(uploaded.log).toContain('-f tag_name=v1.2.3')
      expect(uploaded.log).toContain('-F draft=true')
      expect(uploaded.log).not.toContain('--method DELETE')
      for (const name of ['EchoFlow-AgentMates-1.2.3-win-x64.exe', 'latest-mac.yml', 'mobile.apk']) {
        const rejected = run(upload, { EXISTING_ASSETS: JSON.stringify([[], [{ id: 99, name }]]) })
        expect(rejected.code, name).not.toBe(0)
        expect(rejected.log).not.toContain('--method')
      }
      expect(uploaded.log).toContain('https://uploads.github.com/repos/fixture/release/releases/42/assets?name=EchoFlow-AgentMates-1.2.3-win-x64.exe')
      expect(uploaded.log).toContain('assets?name=latest.yml')
      expect(uploaded.log).toContain('assets?name=EchoFlow-AgentMates-1.2.3-win-x64.exe.blockmap')
      expect(uploaded.log).not.toContain('draft=false')
      expect(uploaded.log.indexOf('--method PATCH')).toBeLessThan(uploaded.log.indexOf('--method POST'))

      const completeDraft = {
        GITHUB_RUN_ATTEMPT: '3',
        EXISTING_ASSETS: JSON.stringify([assets.slice(2), assets.slice(0, 2)]),
        FAKE_RELEASE: JSON.stringify({ ...release, ...metadata }),
      }
      const resumed = run(upload, completeDraft)
      expect(resumed.code, resumed.stderr).toBe(0)
      expect(resumed.log).not.toContain('--method')
      expect(resumed.log.match(/releases\/42\/assets\?/g)).toHaveLength(2)
      expect(JSON.parse(readFileSync(receiptPath, 'utf8'))).toEqual({
        schema_version: 1, comparison: JSON.parse(ranges),
        tag: 'v1.2.3', release_sha: releaseSha, workflow_sha: workflowSha,
        run_id: 123, run_attempt: 3, release_id: 42, metadata, assets,
      })
      for (const mismatch of [
        { OFFICIAL_RELEASE: 'false' },
        { GITHUB_RUN_ATTEMPT: '1' },
        { FAKE_RELEASE: JSON.stringify({ ...release, ...metadata, body: 'edited' }) },
        { EXISTING_ASSETS: JSON.stringify([assets.slice(1)]) },
        { EXISTING_ASSETS: JSON.stringify([[{ ...assets[0], state: 'starter' }, ...assets.slice(1)]]) },
        { EXISTING_ASSETS: JSON.stringify([[{ ...assets[0], digest: 'sha256:' + 'f'.repeat(64) }, ...assets.slice(1)]]) },
        { EXISTING_ASSETS: '[]' },
      ]) {
        const rejected = run(upload, { ...completeDraft, ...mismatch })
        expect(rejected.code).not.toBe(0)
        expect(rejected.log).not.toContain('--method')
        expect(() => readFileSync(receiptPath)).toThrow()
      }

      const target = signed ? 'windows-arm64' : 'linux-x64'
      const missing = join(evidence, 'upgrade-' + target + '.json')
      const originalReport = readFileSync(missing, 'utf8')
      for (const field of signed ? ['source', 'previousReportedVersion'] : ['previousReportedVersion']) {
        writeFileSync(missing, JSON.stringify({ ...JSON.parse(originalReport), [field]: undefined }))
        writeFileSync(receiptPath, stagedReceipt)
        await expect(verifyDesktopUpgrade(smoke)).rejects.toThrow(`${target}: missing ${field}`)
        expect(run(verify).code, field).not.toBe(0)
        const blocked = run(upload)
        expect(blocked.log, field).not.toContain('--method')
        expect(blocked.code).not.toBe(0)
        expect(blocked.stderr).toContain(target)
        expect(blocked.stderr).toContain(field)
        expect(run(verify, { OFFICIAL_RELEASE: 'false' }).code).toBe(0)
      }
      writeFileSync(missing, originalReport)
      if (!signed) {
        const path = join(evidence, 'upgrade-linux-arm64.json')
        const report = JSON.parse(readFileSync(path, 'utf8'))
        for (const [field, value] of Object.entries({
          target: 'macos-x64', releaseSha: workflowSha, nativeArch: 'x64', installerSha256: '1'.repeat(64),
          previousSha256: '2'.repeat(64), previousVersion: '1.2.1', runId: 124, runAttempt: 3,
          previousReportedVersion: '1.2.1',
          upgradedVersion: '1.2.2', relaunchVersion: '1.2.2', sessionReopened: false, contentVerified: false,
        })) {
          writeFileSync(path, JSON.stringify({ ...report, [field]: value }))
          const rejected = run(upload)
          expect(rejected.log, field).not.toContain('--method')
          expect(rejected.code).not.toBe(0)
          expect(rejected.stderr).toContain('linux-arm64')
          expect(rejected.stderr).toContain(field)
        }
        rmSync(path)
        expect(run(upload).log).not.toContain('--method')
        writeFileSync(path, JSON.stringify(report))
        const duplicate = join(evidence, 'upgrade-extra.json')
        writeFileSync(duplicate, JSON.stringify(report))
        expect(run(upload).log).not.toContain('--method')
        rmSync(duplicate)
        expect(run(upload, { PREVIOUS_RELEASE: '' }).log).not.toContain('--method')
        expect(run(upload, { PREVIOUS_RELEASE: JSON.stringify({ ...previous, id: 43 }) }).log).not.toContain('--method')
      }
      const blockmap = join(payloads, 'EchoFlow-AgentMates-1.2.3-mac-arm64.zip.blockmap')
      const original = readFileSync(blockmap)
      for (const name of ['EchoFlow-AgentMates-1.2.2-mac-arm64.zip', 'EchoFlow-AgentMates-1.2.3-win-ia32.exe']) {
        writeFileSync(join(payloads, name), 'stray')
        expect(run(upload).log).not.toContain('--method')
        rmSync(join(payloads, name))
      }
      for (const bytes of ['swapped', '', undefined]) {
        if (bytes === undefined) rmSync(blockmap)
        else writeFileSync(blockmap, bytes)
        const rejected = run(upload)
        expect(rejected.code).not.toBe(0)
        expect(rejected.log).not.toContain('--method')
      }
      writeFileSync(blockmap, original)
      const channel = join(bundle, 'update-metadata-standard/latest.yml')
      writeFileSync(channel, readFileSync(channel, 'utf8').replace('1.2.3', '1.2.2'))
      expect(run(verify).code).not.toBe(0)
      expect(run(upload).log).not.toContain('--method')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }, 20_000)

  test.each([false, true])('desktop staging rejects release and upload drift across retries (signed: %s)', signed => {
    const directory = mkdtempSync(join(tmpdir(), 'release-drift-'))
    try {
      const { run, prepare, receiptPath, assets, evidence, release, metadata, releaseSha, workflowSha } = draftFixture(directory, signed)
      const prepared = prepare()
      expect(prepared.code, prepared.stderr).toBe(0)
      const upload = 'Upload verified desktop draft'
      const retry = join(evidence, 'upgrade-linux-arm64.json')
      const retryBytes = readFileSync(retry, 'utf8')
      expect(JSON.parse(retryBytes).runAttempt).toBe(2)
      if (signed) {
        const changed = run(upload, { DRIFT_REPORT: retry })
        expect(changed.log).toContain('assets?name=latest.yml')
        expect(changed.code).not.toBe(0)
        expect(() => readFileSync(receiptPath)).toThrow()
      } else {
        for (const replacement of [JSON.stringify({ ...JSON.parse(retryBytes), runAttempt: 1 }), retryBytes + '\n']) {
          writeFileSync(retry, replacement)
          const changed = run(upload)
          expect(changed.code).not.toBe(0)
          expect(changed.log).not.toContain('--method')
          expect(() => readFileSync(receiptPath)).toThrow()
        }
      }
      writeFileSync(retry, retryBytes)

      for (const stale of [{ ...release, draft: false }, { ...release, id: 43 }, { ...release, tag_name: 'v9.9.9' }]) {
        const rejected = run(upload, { FAKE_RELEASE: JSON.stringify(stale) })
        expect(rejected.code, JSON.stringify(stale)).not.toBe(0)
        expect(rejected.log).not.toContain('--method')
      }
      for (const changed of [
        assets.slice(0, 2), [...assets, { ...assets[0], name: 'unexpected.exe' }],
        [{ ...assets[0], digest: `sha256:${'f'.repeat(64)}` }, ...assets.slice(1)],
      ]) {
        expect(run(upload, { FAKE_UPLOADED_ASSETS: JSON.stringify([changed]) }).code).not.toBe(0)
        expect(() => readFileSync(receiptPath)).toThrow()
      }
      expect(run(upload, { OFFICIAL_RELEASE: 'false' }).code).toBe(0)
      expect(() => readFileSync(receiptPath)).toThrow()
      const manual = { OFFICIAL_RELEASE: 'false', RELEASE_ID: '', REQUESTED_TAG: '', FAKE_TAGS: '' }
      expect(run(upload, manual).log).not.toContain('--method')
      const created = run(upload, { ...manual, FAKE_RELEASE_PAGES: '[[]]' })
      expect(created.code, created.stderr).toBe(0)
      expect(created.log).toContain('--method POST repos/fixture/release/releases ')
      expect(created.log).not.toContain('--method PATCH')
      expect(() => readFileSync(receiptPath)).toThrow()
      expect(created.log).toContain('-f target_commitish=' + releaseSha)
      const wrongTarget = run(upload, {
        ...manual, FAKE_RELEASE_PAGES: '[[]]', FAKE_STAGED_RELEASE: JSON.stringify({ ...release, ...metadata, target_commitish: 'main' }),
      })
      expect(wrongTarget.log).not.toContain('assets?name=')
      expect(wrongTarget.code).not.toBe(0)
      for (const change of [{ draft: false }, { body: 'Edited during upload' }]) {
        const drift = run(upload, {
          OFFICIAL_RELEASE: String(signed),
          FAKE_FINAL_RELEASE: JSON.stringify({ ...release, ...metadata, ...change }),
        })
        expect(drift.log).toContain('assets?name=latest.yml')
        expect(drift.code, JSON.stringify(change)).not.toBe(0)
        expect(() => readFileSync(receiptPath)).toThrow()
      }
      for (const fields of [{}, { OFFICIAL_RELEASE: 'false', REQUESTED_TAG: '' }]) {
        const moved = run(upload, { ...fields, FAKE_TAGS: workflowSha + '\trefs/tags/v1.2.3\n' })
        expect(moved.code).not.toBe(0)
        expect(moved.log).not.toContain('--method')
      }
      expect(run(upload, { FAKE_TAGS: '' }).log).not.toContain('--method')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }, 20_000)

  test('release workflow publishes all release assets only after all matrix builds pass', () => {
    const workflow = readReleaseWorkflow()
    const publishJob = extractJob(workflow, 'publish-release')

    expect(workflow).toContain('name: desktop-update-metadata-${{ matrix.label }}')
    expect(workflow).toContain('name: desktop-release-artifacts-${{ matrix.label }}')
    expect(publishJob).toContain('needs:')
    expect(publishJob).toContain('- build')
    expect(publishJob).toContain('- release-verify-gate')
    const build = parse(workflow).jobs.build
    const stepById = (id: string) => build.steps.find((step: { id?: string }) => step.id === id)
    expect(stepById('bundle').with.name).toBe('desktop-release-artifacts-${{ matrix.label }}')
    expect(stepById('channels').with.name).toBe('desktop-update-metadata-${{ matrix.label }}')
    expect(stepById('bundle').with['compression-level']).toBe(0)
    expect(stepById('bundle').with['retention-days']).toBe('${{ (inputs.official_release || inputs.publish_draft_release) && 30 || 7 }}')
    expect(stepById('channels').with['retention-days']).toBe(stepById('bundle').with['retention-days'])
    for (const id of ['upload-unsigned-signpath-application', 'upload-unsigned-signpath-installer']) {
      expect(stepById(id).with['retention-days']).toBe(3)
    }
    expect(stepById('upload-unsigned-signpath-installer').with['compression-level']).toBe(0)
    expect(stepById('handoff').env).toEqual({
      BUNDLE_ID: '${{ steps.bundle.outputs.artifact-id }}',
      BUNDLE_DIGEST: '${{ steps.bundle.outputs.artifact-digest }}',
      CHANNEL_ID: '${{ steps.channels.outputs.artifact-id }}',
      CHANNEL_DIGEST: '${{ steps.channels.outputs.artifact-digest }}',
    })
    expect(publishJob).toContain('actions/artifacts/$id/zip')
    expect(publishJob).not.toContain('pattern: desktop-')
    expect(publishJob).toContain('Validate complete release asset set')
    expect(publishJob).toContain('bun run scripts/release-update-metadata.ts --metadata-dir artifacts/update-metadata --out-dir artifacts/update-metadata-standard --assets-dir artifacts/release-assets --version "$APP_VERSION"')
    expect(publishJob).toContain('Validate standard update metadata set')
    const upload = extractStep(publishJob ?? '', 'Upload verified desktop draft')
    expect(upload).toContain('desktop-assets.json')
    expect(upload).toContain('--input "$snapshot/$directory/$asset_name"')
    expect(upload).not.toContain('--input "artifacts/')
    expect(upload).not.toContain('artifacts/release-assets/*')
    expect(upload).not.toContain('artifacts/update-metadata-standard/*')
    expect(publishJob).not.toContain('merge-multiple: true')
    expect(publishJob).not.toContain('--method DELETE')
    expect(publishJob).not.toContain('install-macos-unsigned.sh')
    expect(upload).toContain('-F draft=true')
    expect(publishJob).not.toContain('gh release edit')
    expect(publishJob).toContain('Keep workflow-dispatch release as draft')
    expect(publishJob).toContain("if: github.event_name == 'workflow_dispatch' && inputs.draft == true")
    expect(publishJob).toContain('release remains draft')
    expect(upload).toContain('"$actual" != "$expected"')
    expect(publishJob).toContain('Load release notes')
    expect(workflow.indexOf('publish-release:')).toBeGreaterThan(workflow.indexOf('build:'))
  })

  test('the build matrix and official publication wait for the pre-release quality gate', () => {
    const workflow = readReleaseWorkflow()
    const jobs = (parse(workflow) as {
      jobs: Record<string, {
        needs?: string | string[]
        if?: string
        'runs-on'?: string
        steps?: Array<{ uses?: string, with?: Record<string, unknown>, run?: string, if?: string, 'working-directory'?: string }>
      }>
    }).jobs
    const lanes = ['verify-governance', 'verify-runtime', 'verify-desktop', 'verify-full-quality']
    const packageScripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts as Record<string, string>

    // The root-only policy job cannot exercise the desktop builder.
    const desktopSteps = jobs['verify-desktop'].steps ?? []
    const builderTest = desktopSteps.findIndex(step => step.run?.includes('scripts/refresh-windows-update-metadata.test.ts'))
    const desktopInstall = desktopSteps.findIndex(step =>
      step['working-directory'] === 'desktop' && step.run?.includes('bun install --frozen-lockfile'))
    expect(desktopInstall).toBeGreaterThanOrEqual(0)
    expect(builderTest).toBeGreaterThan(desktopInstall)
    expect(builderTest).toBeLessThan(desktopSteps.findIndex(step => step.run === 'bun run check:desktop'))

    expect(jobs.build.needs).toEqual(['signing-preflight', 'release-contract', 'release-verify-gate'])
    expect(jobs.build.if).toBeUndefined()
    expect(jobs['publish-release'].needs).toEqual(['build', 'release-verify-gate', 'signing-preflight', 'release-contract', 'stage-android'])

    const gate = jobs['release-verify-gate']
    expect(gate, 'release-verify-gate job').toBeDefined()
    expect(gate['runs-on']).toBe('ubuntu-slim')
    expect(gate.needs).toEqual(lanes)
    expect(gate.if).toBe('always()')
    const gateRun = (gate.steps ?? []).filter(step => step.if !== 'success() && inputs.joint_android == true')
      .map(step => step.run ?? '').join('\n')
    for (const lane of lanes) {
      expect(gateRun).toContain(lane + ':${{ needs.' + lane + '.result }}')
    }
    expect(gateRun).toContain('exit 1')

    const verify = (failedLane?: string, result = 'success') => {
      const script = gateRun.replace(/\$\{\{ needs\.([\w-]+)\.result \}\}/g,
        (_, lane) => lane === failedLane ? result : 'success')
      return Bun.spawnSync(['bash', '-e', '-c', script], { env: { PATH: process.env.PATH } })
    }
    expect(verify().exitCode).toBe(0)
    for (const lane of lanes) {
      for (const outcome of ['failure', 'cancelled', 'skipped']) {
        const result = verify(lane, outcome)
        expect(result.exitCode).toBe(1)
        expect(result.stdout.toString()).toContain(`${lane}: ${outcome}`)
      }
    }

    const laneChecks: Record<string, string[]> = {
      'verify-governance': ['check:policy', 'check:upstream-content', 'check:product-identity', 'check:brand-policy'],
      'verify-runtime': ['check:server', 'check:agent-flow', 'check:adapters'],
      'verify-desktop': ['check:desktop', 'check:persistence-upgrade'],
    }
    for (const [lane, expectedChecks] of Object.entries(laneChecks)) {
      const job = jobs[lane]
      expect(job, lane).toBeDefined()
      expect([job.needs].flat()).toEqual(['release-contract', 'signing-preflight'])
      expect(job.if).toBeUndefined()
      const runs = (job.steps ?? []).map((step) => step.run ?? '').join('\n')
      const checks = [...runs.matchAll(/bun run (check:[A-Za-z0-9:_-]+)/g)].map((match) => match[1])
      for (const check of checks) {
        expect(packageScripts[check], lane + ' uses ' + check).toBeDefined()
      }
      for (const expected of expectedChecks) {
        const occurrences = checks.filter(check => check === expected)
        expect(occurrences, `${lane} runs ${expected} once`).toHaveLength(1)
      }
    }
  })

  test('new and existing releases use the same complete product title and packaged version', () => {
    const { name } = JSON.parse(readFileSync('brand/product.json', 'utf8'))
    const title = name + ' v${{ steps.version.outputs.value }}'
    const { steps } = parse(readReleaseWorkflow()).jobs['publish-release']
    const draft = steps.find((step: { env?: { RELEASE_NAME?: string } }) => step.env?.RELEASE_NAME)
    expect(draft.env.RELEASE_NAME).toBe(title)
    expect(draft.run).toContain('-f "name=${RELEASE_NAME}"')
    const create = steps.find((step: { uses?: string }) => step.uses?.startsWith('softprops/action-gh-release@'))
    if (create) {
      expect(create.with.name).toBe(title)
    } else {
      expect(draft.run).toContain('method=POST')
      expect(draft.run).toContain('method=PATCH')
      expect(draft.run).toContain('gh api --method "$method"')
    }
  })

  test('release notes require the exact full product name and packaged version on the first line', () => {
    const { steps } = parse(readReleaseWorkflow()).jobs['release-contract']
    const verify = steps.find((step: { name: string }) => step.name === 'Verify release notes exist')
    const { name, brandName, shortName } = JSON.parse(readFileSync('brand/product.json', 'utf8'))
    const version = '1.2.3'
    const root = mkdtempSync(join(tmpdir(), 'release-note-title-'))
    try {
      mkdirSync(join(root, 'desktop'))
      mkdirSync(join(root, 'release-notes'))
      writeFileSync(join(root, 'desktop/package.json'), JSON.stringify({ version }))
      const check = (title: string) => {
        writeFileSync(join(root, `release-notes/v${version}.md`), `${title}\n\nRelease summary.\n`)
        return Bun.spawnSync(['bash', '-e', '-c', verify.run], {
          cwd: root,
          env: { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: root, TMPDIR: root },
        })
      }
      const expected = `# ${name} v${version}`
      for (const title of [`# ${brandName} v${version}`, `# ${shortName} v${version}`, expected + '0', expected + '-beta', `Wrong title\n${expected}`]) {
        const result = check(title)
        expect(result.exitCode, title).toBe(1)
        expect(result.stdout.toString()).toContain(`::error::Release note title does not match ${name} v${version}`)
      }
      expect(check(expected).exitCode).toBe(0)
      expect(check(expected + '\r').exitCode).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('full quality checks the contracted commit with read-only access and deduplicates the release lanes', () => {
    const { jobs } = parse(readReleaseWorkflow())
    const contract = jobs['release-contract']
    const full = parse(readFileSync('.github/workflows/nightly-quality.yml', 'utf8'))
    expect(contract.outputs.release_sha).toBe('${{ steps.checkout.outputs.commit }}')
    expect(contract.steps.find((step: { id?: string }) => step.id === 'checkout').with.ref).toBe('${{ inputs.release_sha || github.sha }}')
    expect(jobs['verify-full-quality']).toEqual({
      needs: ['release-contract', 'signing-preflight'], permissions: { contents: 'read' },
      uses: './.github/workflows/nightly-quality.yml',
      with: { release_sha: '${{ needs.release-contract.outputs.release_sha }}' },
    })
    expect(full.on.workflow_call.inputs.release_sha).toMatchObject({ type: 'string', required: true })
    expect(full.on.workflow_call.inputs.skip_coverage).toBeUndefined()
    for (const job of Object.values(full.jobs) as Array<{ steps: Array<{ uses?: string, with?: { ref?: string } }> }>) {
      const checkout = job.steps.find(step => step.uses === 'actions/checkout@v5')
      expect(checkout?.with?.ref).toBe('${{ inputs.release_sha || github.sha }}')
    }
    const covered = new Set<string>()
    for (const lane of ['release-contract', 'verify-governance', 'verify-runtime', 'verify-desktop']) {
      for (const step of jobs[lane].steps) if (step.run?.startsWith('bun run check:')) covered.add(step.run)
    }
    // check:policy runs the quarantine command and module graph tests itself.
    const policy = JSON.parse(readFileSync('package.json', 'utf8')).scripts['check:policy']
    expect(policy).toContain('&& bun run check:quarantine')
    expect(policy).toContain('./scripts/pr/module-graph.test.ts ')
    covered.add('bun run check:quarantine')
    covered.add('bun test ./scripts/pr/module-graph.test.ts')
    const manualOnly = Object.values(full.jobs).flatMap(job => (job as { steps: Array<{ if?: string, run?: string }> }).steps)
      .filter(step => step.if?.includes('!inputs.release_sha')).map(step => step.run)
    expect(manualOnly.sort()).toEqual([...covered].sort())
  })

  test('release coverage compares a recovered candidate to the preceding version in its own history', () => {
    const steps = parse(readFileSync('.github/workflows/nightly-quality.yml', 'utf8')).jobs['full-deterministic'].steps
    const resolve = steps.find((step: { id?: string }) => step.id === 'coverage-base')
    const check = steps.find((step: { id?: string }) => step.id === 'coverage')
    expect(check.env.COVERAGE_BASE_REF).toBe('${{ steps.coverage-base.outputs.sha }}')
    expect(check.if).toContain("steps.coverage-base.outcome == 'success'")
    expect(resolve.env.RELEASE_SHA).toBe('${{ inputs.release_sha }}')
    const repo = mkdtempSync(join(tmpdir(), 'release-coverage-'))
    const output = join(repo, 'output')
    const env = { PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd: repo, env })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      return result.stdout.toString().trim()
    }
    const baseFor = (releaseSha: string) => {
      writeFileSync(output, '')
      const result = Bun.spawnSync(['bash', '-eo', 'pipefail', '-c', resolve.run], {
        cwd: repo, env: { ...env, RELEASE_SHA: releaseSha, GITHUB_OUTPUT: output },
      })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      return readFileSync(output, 'utf8').trim()
    }
    try {
      git('init', '-b', 'main')
      git('config', 'user.name', 'Fixture')
      git('config', 'user.email', 'fixture@example.invalid')
      git('commit', '-qm', 'initial', '--allow-empty')
      const first = git('rev-parse', 'HEAD')
      git('commit', '-qm', 'prior release', '--allow-empty')
      const previous = git('rev-parse', 'HEAD')
      expect(baseFor(previous)).toBe(`sha=${first}`)
      git('tag', '-a', 'v1.0.0', '-m', 'previous release')
      git('commit', '-qm', 'feature', '--allow-empty')
      git('commit', '-qm', 'candidate', '--allow-empty')
      const candidate = git('rev-parse', 'HEAD')
      git('tag', 'v1.0.1')
      git('commit', '-qm', 'new release', '--allow-empty')
      git('tag', 'v1.0.2')
      git('update-ref', 'refs/remotes/origin/main', 'HEAD')
      git('checkout', '--detach', candidate)
      expect(baseFor(candidate)).toBe(`sha=${previous}`)
      expect(baseFor('')).toBe('sha=origin/main')

      git('checkout', '--detach', previous)
      git('commit', '-qm', 'published on a side line', '--allow-empty')
      const published = git('rev-parse', 'HEAD')
      git('tag', '-a', 'v1.1.0', '-m', 'official desktop release')
      git('checkout', '--detach', previous)
      git('commit', '-qm', 'first-parent feature', '--allow-empty')
      git('merge', '--no-ff', '-m', 'merge desktop line', published)
      git('commit', '-qm', 'next candidate', '--allow-empty')
      const merged = git('rev-parse', 'HEAD')
      expect(git('rev-parse', 'HEAD^^2')).toBe(git('rev-parse', 'v1.1.0^{commit}'))
      expect(git('rev-list', '--first-parent', merged).split('\n')).not.toContain(published)
      expect(baseFor(merged)).toBe(`sha=${previous}`)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  test('all release verification jobs are bound to the same immutable release SHA', () => {
    const workflow = readReleaseWorkflow()
    const releaseShaRef = 'ref: ${{ inputs.release_sha || github.sha }}'
    for (const jobName of [
      'verify-governance',
      'verify-runtime',
      'verify-desktop',
      'build',
      'publish-release',
    ]) {
      const job = extractJob(workflow, jobName)
      expect(job, jobName).toContain(releaseShaRef)
    }
    const contract = extractJob(workflow, 'release-contract')
    expect(contract).toContain('^{commit}')
    expect(contract).toContain("if: github.event_name != 'workflow_dispatch' || inputs.release_tag != ''")
    expect(contract).toContain('EXPECTED_SHA: ${{ inputs.release_sha || github.sha }}')
  })

  test('only successful official staging uploads a receipt after validating updater metadata', () => {
    const steps = parse(readReleaseWorkflow()).jobs['publish-release'].steps
    const index = (name: string) => steps.findIndex((step: { name: string }) => step.name === name)
    const upload = index('Upload verified desktop draft')
    const receipt = index('Upload official draft checksum receipt')
    const verify = index('Verify desktop staging inputs')
    expect(index('Validate standard update metadata set')).toBeLessThan(verify)
    expect(index('Report release comparison ranges')).toBeLessThan(verify)
    expect(verify).toBeLessThan(upload)
    for (const step of [steps[verify], steps[upload]]) {
      expect(step.env.OFFICIAL_RELEASE).toBe('${{ inputs.official_release }}')
      expect(step.env.RELEASE_ID).toBe('${{ steps.release.outputs.release_id }}')
      expect(step.env.PREVIOUS_RELEASE).toBe('${{ needs.release-contract.outputs.previous }}')
      expect(step.env.COVERAGE_BASE_SHA).toBe('${{ needs.release-verify-gate.outputs.coverage_base_sha }}')
      expect(step.env.RELEASE_SHA).toBe('${{ needs.release-contract.outputs.release_sha }}')
    }
    expect(steps[verify].run).toContain('await stagingAssets("artifacts", process.env)')
    expect(steps[upload].run).toContain('await stagingAssets(process.argv[1], process.env)')
    expect(receipt).toBeGreaterThan(upload)
    expect(steps[receipt]).toMatchObject({
      if: 'inputs.official_release == true',
      uses: 'actions/upload-artifact@v6',
      with: { name: 'desktop-release-receipt-${{ github.run_attempt }}', 'if-no-files-found': 'error', 'retention-days': 30 },
    })
    expect(steps[receipt].with.path.trim().split('\n')).toEqual([
      'artifacts/desktop-release-receipt.json',
      'artifacts/mobile-release-receipt.json',
      'artifacts/joint-release-receipt.json',
      'artifacts/evidence/mobile-release-android.json',
      'artifacts/evidence/previous.json',
      'artifacts/evidence/comparison.json',
      'artifacts/evidence/upgrade-*.json',
    ])
  })

  test('reviewers use the evidence in the linked receipt instead of choosing same-name matrix retries', () => {
    const steps = parse(readReleaseWorkflow()).jobs['publish-release'].steps
    const report = steps.find((step: { name: string }) => step.name === 'Report staged draft for review')
    const directory = mkdtempSync(join(tmpdir(), 'desktop-receipt-summary-'))
    try {
      const summary = join(directory, 'summary.md')
      const env = { PATH: process.env.PATH, HOME: directory, CLAUDE_CONFIG_DIR: join(directory, 'config') }
      const run = Bun.spawnSync(['bash', '-euo', 'pipefail', '-c', report.run], { env: {
        ...env, RECEIPT_ID: '123', RECEIPT_URL: 'https://example.invalid/artifacts/123',
        GITHUB_STEP_SUMMARY: summary, RELEASE_SHA: 'a'.repeat(40), RELEASE_TAG: 'v1.2.3',
      } })
      expect(run.exitCode, run.stderr.toString()).toBe(0)
      const body = readFileSync(summary, 'utf8')
      expect(body).toContain('https://example.invalid/artifacts/123')
      const help = Bun.spawnSync([process.execPath, '--no-env-file', 'desktop/scripts/verify-desktop-upgrade.ts', '--help'], { env })
      expect(help.exitCode, help.stderr.toString()).toBe(0)
      for (const guidance of [body, help.stdout.toString()]) {
        expect(guidance).toContain('evidence/previous.json')
        expect(guidance).toContain('evidence/comparison.json')
        expect(guidance).toContain('evidence/upgrade-')
        expect(guidance).not.toContain('desktop-release-artifacts')
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('release asset names come from the packaging config and match every validated asset list', () => {
    const workflow = readReleaseWorkflow()
    const version = JSON.parse(readFileSync('desktop/package.json', 'utf8')).version as string
    const rows = releaseMatrix()
    const matrixStep = extractStep(workflow, 'Validate matrix release asset set') ?? ''
    const publishStep = extractStep(workflow, 'Validate complete release asset set') ?? ''
    const listed = (block: string | undefined) =>
      [...(block ?? '').matchAll(/"([^"]+)"/g)].map(match => match[1].replace('${APP_VERSION}', version))

    expect(rows.map(row => row.label).sort()).toEqual(Object.keys(RELEASE_CHANNELS).sort())
    const releaseAssets: string[] = []
    for (const row of rows) {
      // Matrix values are pasted into bash/pwsh unquoted, so electron-builder
      // macros must sit inside single quotes or the shell expands them away.
      expect(row.builder_args.replace(/'[^']*'/g, ''), row.label).not.toContain('$')
      const assets = packagedAssetNames(row, version)
      const block = matrixStep.match(new RegExp(`${row.label}\\)\\n\\s+expected=\\(([\\s\\S]*?)\\)`))?.[1]
      const blockmaps = row.label.startsWith('Linux') ? [] : assets.map(asset => `${asset}.blockmap`)
      expect(listed(block).sort(), row.label).toEqual([...assets, ...blockmaps, RELEASE_CHANNELS[row.label]].sort())
      releaseAssets.push(...assets, ...blockmaps)
    }

    expect(releaseAssets.sort()).toEqual([
      `EchoFlow-AgentMates-${version}-linux-arm64.AppImage`,
      `EchoFlow-AgentMates-${version}-linux-arm64.deb`,
      `EchoFlow-AgentMates-${version}-linux-aarch64.rpm`,
      `EchoFlow-AgentMates-${version}-linux-x86_64.AppImage`,
      `EchoFlow-AgentMates-${version}-linux-amd64.deb`,
      `EchoFlow-AgentMates-${version}-linux-x86_64.rpm`,
      `EchoFlow-AgentMates-${version}-win-arm64.exe`,
      `EchoFlow-AgentMates-${version}-win-arm64.exe.blockmap`,
      `EchoFlow-AgentMates-${version}-win-x64.exe`,
      `EchoFlow-AgentMates-${version}-win-x64.exe.blockmap`,
      `EchoFlow-AgentMates-${version}-mac-arm64.dmg`,
      `EchoFlow-AgentMates-${version}-mac-arm64.dmg.blockmap`,
      `EchoFlow-AgentMates-${version}-mac-x64.dmg`,
      `EchoFlow-AgentMates-${version}-mac-x64.dmg.blockmap`,
      `EchoFlow-AgentMates-${version}-mac-arm64.zip`,
      `EchoFlow-AgentMates-${version}-mac-arm64.zip.blockmap`,
      `EchoFlow-AgentMates-${version}-mac-x64.zip`,
      `EchoFlow-AgentMates-${version}-mac-x64.zip.blockmap`,
    ].sort())
    expect(listed(publishStep.match(/expected=\(([\s\S]*?)\)/)?.[1]).sort()).toEqual([...releaseAssets].sort())

    const namespacedMetadata = rows.map(row => RELEASE_CHANNELS[row.label].replace('.yml', `-${row.label}.yml`))
    const flattenedNames = [...releaseAssets, ...namespacedMetadata, ...new Set(Object.values(RELEASE_CHANNELS))]
    expect(new Set(flattenedNames).size).toBe(flattenedNames.length)
  })

  test('renamed release assets still let every installed client pick its own update', () => {
    const version = JSON.parse(readFileSync('desktop/package.json', 'utf8')).version as string
    const inputDir = mkdtempSync(join(tmpdir(), 'release-asset-names-in-'))
    const outputDir = mkdtempSync(join(tmpdir(), 'release-asset-names-out-'))
    const assetsByRow = new Map<string, string[]>()
    try {
      // Each matrix row writes its channel file the way electron-builder does,
      // then the real publish-job merge combines them.
      for (const row of releaseMatrix()) {
        const assets = packagedAssetNames(row, version)
        assetsByRow.set(row.label, assets)
        const files = assets.map(url => ({ url, sha512: `${url}-sha512`, size: 1 }))
        writeFileSync(
          join(inputDir, RELEASE_CHANNELS[row.label].replace('.yml', `-${row.label}.yml`)),
          stringify({ version, files, path: files[0].url, sha512: files[0].sha512, releaseDate: '2026-11-02T00:00:00.000Z' }),
        )
      }
      mergeUpdateMetadataArtifacts({ metadataDir: inputDir, outDir: outputDir })
      const channel = (name: string) =>
        (parse(readFileSync(join(outputDir, name), 'utf8')).files as Array<{ url: string }>).map(file => file.url)
      const rowAsset = (label: string, extension: string) =>
        assetsByRow.get(label)!.find(name => name.endsWith(`.${extension}`))

      const mac = channel('latest-mac.yml')
      expect(pickMacUpdate(mac, true, 'arm64'), 'Apple Silicon').toBe(rowAsset('macOS-ARM64', 'zip'))
      expect(pickMacUpdate(mac, true, 'x64'), 'Intel build under Rosetta').toBe(rowAsset('macOS-ARM64', 'zip'))
      expect(pickMacUpdate(mac, false, 'x64'), 'Intel').toBe(rowAsset('macOS-x64', 'zip'))

      const windows = channel('latest.yml')
      expect(findUpdateFile(windows, 'exe', 'x64'), 'Windows x64').toBe(rowAsset('Windows-x64', 'exe'))
      expect(findUpdateFile(windows, 'exe', 'arm64'), 'Windows ARM64').toBe(rowAsset('Windows-ARM64', 'exe'))

      // Linux clients read latest-linux.yml (x64) or latest-linux-arm64.yml.
      for (const [label, processArch, channelName] of [
        ['Linux-x64', 'x64', 'latest-linux.yml'],
        ['Linux-ARM64', 'arm64', 'latest-linux-arm64.yml'],
      ] as const) {
        const linux = channel(channelName)
        expect(findUpdateFile(linux, 'AppImage', processArch, ['rpm', 'deb', 'pacman']), `${label} AppImage`).toBe(rowAsset(label, 'AppImage'))
        expect(findUpdateFile(linux, 'deb', processArch, ['AppImage', 'rpm', 'pacman']), `${label} deb`).toBe(rowAsset(label, 'deb'))
        expect(findUpdateFile(linux, 'rpm', processArch, ['AppImage', 'deb', 'pacman']), `${label} rpm`).toBe(rowAsset(label, 'rpm'))
      }
    } finally {
      rmSync(inputDir, { recursive: true, force: true })
      rmSync(outputDir, { recursive: true, force: true })
    }
  })

  test('release workflow validates update metadata before publishing', () => {
    const workflow = readReleaseWorkflow()
    const buildJob = extractJob(workflow, 'build')
    const publishJob = extractJob(workflow, 'publish-release')

    for (const metadata of ['latest-mac.yml', 'latest-linux.yml', 'latest-linux-arm64.yml', 'latest.yml']) {
      expect(publishJob).toContain(`artifacts/update-metadata-standard/$file`)
      expect(publishJob).toContain(metadata)
    }
    expect(buildJob).toContain('.blockmap"')
    expect(publishJob).toContain('.blockmap"')
    expect(buildJob).toContain('latest-linux-arm64.yml')
    expect(buildJob).toContain('Missing release assets for %s')
    expect(publishJob).toContain('Missing complete release assets')
    expect(publishJob).toContain('Missing standard update metadata')
  })

  test('Electron Builder publish config does not rely on git remote autodetection', () => {
    const desktopPackage = JSON.parse(readFileSync('desktop/package.json', 'utf8')) as {
      build: {
        publish?: Array<{ provider?: string, owner?: string, repo?: string }>
        mac?: { publish?: unknown }
        win?: { publish?: unknown }
        linux?: { publish?: unknown }
      }
    }

    expect(desktopPackage.build.publish).toEqual([
      {
        provider: 'github',
        owner: 'LiuGuangHS',
        repo: 'EchoFlow-AgentMates',
      },
    ])
    expect(desktopPackage.build.mac?.publish).toBeUndefined()
    expect(desktopPackage.build.win?.publish).toBeUndefined()
    expect(desktopPackage.build.linux?.publish).toBeUndefined()
  })

  test('Electron Builder macOS config keeps the signed auto-update contract', () => {
    const desktopPackage = JSON.parse(readFileSync('desktop/package.json', 'utf8')) as {
      build: {
        mac?: {
          target?: string[]
          hardenedRuntime?: boolean
          notarize?: boolean
          entitlements?: string
          entitlementsInherit?: string
          signIgnore?: string[]
        }
      }
    }

    expect(desktopPackage.build.mac?.target).toEqual(['dmg', 'zip'])
    expect(desktopPackage.build.mac?.hardenedRuntime).toBe(true)
    expect(desktopPackage.build.mac?.notarize).toBe(true)
    expect(desktopPackage.build.mac?.entitlements).toBe('build/entitlements.mac.plist')
    expect(desktopPackage.build.mac?.entitlementsInherit).toBe('build/entitlements.mac.inherit.plist')
    // The Computer Use helper is excluded on purpose. `native/cu-helper/build.sh`
    // already signed it under the stable identity `com.echoflow.agentmates.computer-use`, and
    // macOS ties the user's Accessibility and Screen Recording grants to that
    // signing identity — re-signing it here would rotate the identity and
    // silently drop both permissions on every update.
    //
    // The sidecar is excluded for a different reason — see the dedicated test
    // below, which states the causal chain this literal list cannot express.
    expect(desktopPackage.build.mac?.signIgnore).toEqual([
      '/Contents/Frameworks/.+\\.(?:pak|bin|dat|nib)$',
      '/Contents/Resources/.+\\.(?:asar|pak|bin|dat|icns|png|jpg|jpeg|gif|svg|ttf|woff|woff2)$',
      'agentmates-computer-use\\.app',
      'agentmates-sidecar-[^/]+$',
    ])
  })

  // Regression: this entry was once dropped from signIgnore while the literal
  // assertion above was edited to match, so the suite stayed green and every
  // Computer Use call in the shipped build failed closed with
  // `unauthorized_client` — the settings page just said "checking…" forever.
  //
  // The causal chain: `build-sidecars.ts` signs the sidecar with an explicit
  // `--identifier com.echoflow.agentmates.sidecar`, because
  // `ClientAttestation.swift` compares that identifier EXACTLY when it walks the
  // helper -> sidecar -> desktop process chain. If electron-builder re-signs the
  // sidecar it drops that flag, and codesign falls back to deriving the
  // identifier from the file name (`agentmates-sidecar-aarch64-apple-darwin`), which
  // never matches. So this test asserts the behaviour (real sidecar file names
  // are excluded) rather than the spelling of one array element.
  test('macOS signIgnore keeps electron-builder off the attested sidecar', () => {
    const desktopPackage = JSON.parse(readFileSync('desktop/package.json', 'utf8')) as {
      build: { mac?: { signIgnore?: string[] } }
    }
    const patterns = (desktopPackage.build.mac?.signIgnore ?? []).map(
      p => new RegExp(p),
    )

    // Both architectures ship under these names; ClientAttestation.swift accepts
    // exactly these two, so both must survive electron-builder's signing pass.
    for (const sidecar of [
      '/Contents/Resources/app.asar.unpacked/src-tauri/binaries/agentmates-sidecar-aarch64-apple-darwin',
      '/Contents/Resources/app.asar.unpacked/src-tauri/binaries/agentmates-sidecar-x86_64-apple-darwin',
    ]) {
      expect(
        patterns.some(p => p.test(sidecar)),
        `${sidecar} must be in signIgnore, or electron-builder re-signs it and ` +
          'the attestation chain breaks',
      ).toBe(true)
    }

    // The identifier the exclusion exists to protect. If this constant moves,
    // ClientAttestation.swift's `sidecarIdentifier` has to move with it.
    expect(
      readFileSync('desktop/scripts/sign-identity.ts', 'utf8'),
    ).toContain("SIDECAR_SIGNING_IDENTIFIER = CURRENT_CU_HELPER_IDENTIFIERS.sidecarSigningId")
    expect(
      readFileSync('native/cu-helper/Sources/cu-helper/ClientAttestation.swift', 'utf8'),
    ).toContain('sidecarIdentifier = "com.echoflow.agentmates.sidecar"')
  })

  test('macOS host identifier remains the exact identity accepted by native attestation', () => {
    const { build } = JSON.parse(readFileSync('desktop/package.json', 'utf8'))
    const nativePolicy = readFileSync('native/cu-helper/Sources/cu-helper/ClientAttestation.swift', 'utf8')
    const desktopIdentifier = nativePolicy.match(/desktopIdentifier = "([^"]+)"/)?.[1]
    expect(desktopIdentifier).toBeTruthy()
    expect(build.mac.appId ?? build.appId).toBe(desktopIdentifier)
    // The host bundle id is pinned by the native attestation policy.
    expect(build.appId).toBe('com.echoflow.agentmates.desktop')
  })

  test('Windows NSIS installer lets users choose the install directory', () => {
    const desktopPackage = JSON.parse(readFileSync('desktop/package.json', 'utf8')) as {
      build: {
        nsis?: {
          oneClick?: boolean
          allowToChangeInstallationDirectory?: boolean
        }
      }
    }

    expect(desktopPackage.build.nsis?.oneClick).toBe(false)
    expect(desktopPackage.build.nsis?.allowToChangeInstallationDirectory).toBe(true)
  })

  test('Windows NSIS installer recovers only registered legacy install-directory data', () => {
    const desktopPackage = JSON.parse(readFileSync('desktop/package.json', 'utf8')) as {
      scripts?: Record<string, string>
      build: {
        nsis?: {
          include?: string
        }
      }
    }

    expect(desktopPackage.build.nsis?.include).toBe('build/installer.nsh')
    expect(desktopPackage.scripts?.['test:windows-storage-recovery']).toContain('-SelfTest')

    const installerHook = readFileSync('desktop/build/installer.nsh', 'utf8')
    const recoveryHelper = readFileSync('desktop/build/recover-legacy-install-data.ps1', 'utf8')
    const normalizedRecoveryHelper = recoveryHelper.replace(/\r\n/g, '\n')
    expect(installerHook).toContain('!macro customInit')
    expect(installerHook).toContain('!macro customCheckAppRunning')
    expect(installerHook).toContain('!macro customPageAfterChangeDir')
    expect(installerHook).toContain('UAC_AsUser_Call Function AgentMatesRecoverLegacy')
    expect(installerHook).toContain('${UAC_IsInnerInstance}')
    expect(installerHook).toContain('recover-legacy-install-data.ps1')
    expect(installerHook).toContain('ReadRegStr $4 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation')
    expect(installerHook).toContain('ReadRegStr $5 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation')
    expect(installerHook).toContain('Function AgentMatesUninstallerParent')
    expect(installerHook).toContain('Function AgentMatesFinalInstallDir')
    expect(installerHook).toContain('HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString')
    expect(installerHook).toContain('HKLM "${UNINSTALL_REGISTRY_KEY}" UninstallString')
    expect(installerHook).toContain('UNINSTALL_REGISTRY_KEY_2')
    expect(installerHook).toContain('ReadEnvStr $2 APPDATA')
    expect(installerHook).toContain('ReadEnvStr $3 USERPROFILE')
    expect(installerHook).toContain('ReadEnvStr $6 CLAUDE_CONFIG_DIR')
    expect(installerHook).toContain('ReadEnvStr $7 ECHOFLOW_APP_PORTABLE_DIR')
    expect(installerHook).toContain('No registered installation needs legacy data recovery')
    expect(installerHook).toContain('Var agentMatesPerUserInstallLocation')
    expect(installerHook).toContain('Var agentMatesPerMachineInstallLocation')
    expect(installerHook).toMatch(/!macro AgentMatesRunLegacyRecovery[\s\S]*ReadRegStr \$agentMatesPerUserInstallLocation[\s\S]*\$agentMatesPerUserUninstallString == ""[\s\S]*No registered installation needs legacy data recovery[\s\S]*Call AgentMatesRecoverLegacy/)
    expect(installerHook).toContain('SetErrorLevel 20')
    expect(installerHook).toContain('/SD IDOK')
    expect(installerHook).toContain('Quit')
    expect(recoveryHelper).toContain('function Get-LegacyActiveSource')
    expect(recoveryHelper).toContain('function Get-PotentialInstallDirs')
    expect(recoveryHelper).toContain('param([AllowEmptyString()][string[]]$InstallDirs)')
    expect(recoveryHelper).toContain('function Assert-NoUndiscoveredLegacySources')
    expect(recoveryHelper).toContain('function Assert-NoRunningApplication')
    expect(recoveryHelper).toContain('function Get-TreeManifest')
    expect(recoveryHelper).toContain('function Assert-TreeManifestsEqual')
    expect(installerHook).toContain('File /oname=$PLUGINSDIR\\installer-storage-recovery.exe')
    expect(installerHook).toContain('-RecoveryBridge "$PLUGINSDIR\\installer-storage-recovery.exe"')
    expect(recoveryHelper).toContain('function Invoke-InstallerStorageRecovery')
    expect(recoveryHelper).toContain("$arguments = @('--source', $Source, '--profile', $UserDataDir)")
    expect(recoveryHelper).toContain("$arguments += @('--install-dir', $installDir)")
    expect(recoveryHelper).toContain("$receipt.state -cne 'ready'")
    expect(recoveryHelper).toContain('Shared installer storage root is inside an application install directory')
    expect(recoveryHelper).not.toContain('function Write-AppModeAtomically')
    expect(recoveryHelper).not.toContain('Add-Type')
    expect(recoveryHelper).toContain('function Assert-NoReparsePointInPath')
    expect(recoveryHelper).not.toContain('robocopy.exe')
    expect(recoveryHelper).not.toContain('function Copy-VerifiedTree')
    expect(recoveryHelper).toContain('Multiple distinct legacy data sources')
    expect(recoveryHelper).toContain('Active CLAUDE_CONFIG_DIR is managed outside EchoFlow AgentMates')
    expect(recoveryHelper).toContain('Test-LexicalPathAtOrBelow')
    expect(recoveryHelper).toContain('-SharedInstallDirs @($PerMachineInstallDir)')
    expect(normalizedRecoveryHelper).toContain("function Invoke-LegacyRecovery {\n  param(\n    [Parameter(Mandatory = $true)][AllowEmptyCollection()][AllowEmptyString()][string[]]$InstallDirs")
    expect(recoveryHelper).toContain('$installDirInputs.Count -eq 0')
    expect(recoveryHelper).toContain('$sharedInstallDirInputs.Count -gt 0')
    expect(recoveryHelper).toContain('per-user default-mode reinstall scanned the packaged application tree')
    expect(recoveryHelper).toContain('untrusted-elevated')
    expect(recoveryHelper).toContain('External CLAUDE_CONFIG_DIR is active while install-contained legacy data still exists')
    expect(recoveryHelper).toMatch(/\$source = Get-UnsafeLegacySource[\s\S]*Assert-NoRunningApplication/)
    expect(recoveryHelper).not.toMatch(/InstallerIdentitySafety -eq 'untrusted-elevated' -and\s+@\(Get-ExistingInstallDirs/)
    const recovery = recoveryHelper.slice(recoveryHelper.indexOf('function Invoke-LegacyRecovery {'), recoveryHelper.indexOf('function Assert-SelfTest {'))
    expect(recovery).toMatch(/Assert-MigrationJournalAllowsRecovery[\s\S]*Get-UnsafeLegacySource[\s\S]*Assert-NoUndiscoveredLegacySources[\s\S]*untrusted-elevated[\s\S]*Assert-NoRunningApplication[\s\S]*Invoke-InstallerStorageRecovery[\s\S]*Assert-NoRunningApplication/)
    expect(recovery).not.toMatch(/Copy-Item|Remove-Item|Write-AppModeAtomically/)
    expect(recoveryHelper).toContain("AddSeconds(30)")
    expect(recoveryHelper).toContain('[Console]::Out.WriteLine("Legacy recovery error:')
    expect(recoveryHelper).toContain('reparse point')
    expect(recoveryHelper).toContain('Run-SelfTest')
  })

  test('Linux launchers keep the installed desktop entry and use an AppImage-safe executable', () => {
    const { build, desktopName } = JSON.parse(readFileSync('desktop/package.json', 'utf8'))
    expect(build.linux.executableName).toMatch(/^[a-z0-9][a-z0-9._-]+$/)
    expect(build.linux.syncDesktopName).toBe(true)
    expect(desktopName).toBe('@echoflowagentmates-desktop.desktop')
  })

  test('Linux package managers upgrade the existing package despite the scoped npm name', () => {
    const { build } = JSON.parse(readFileSync('desktop/package.json', 'utf8'))
    const { configDir } = JSON.parse(readFileSync('brand/product.json', 'utf8'))
    for (const target of ['deb', 'rpm']) {
      expect(build[target]?.packageName).toBe(configDir)
      expect(build[target].packageName).toMatch(/^[a-z0-9][a-z0-9+.-]+$/)
    }
  })

  test.skipIf(process.platform !== 'linux').each(['x64', 'arm64'])('Linux %s upgrade verifies DEB and RPM version and architecture', arch => {
    const step = parse(readReleaseWorkflow()).jobs.build.steps.find(
      (step: { name: string }) => step.name === 'Verify installed package identity for Linux upgrades')
    expect(step.env).toMatchObject({ ARCH: '${{ matrix.arch }}', APP_VERSION: '${{ steps.version.outputs.value }}' })
    const dir = mkdtempSync(join(tmpdir(), 'linux packages-'))
    try {
      const cwd = join(dir, step['working-directory'])
      mkdirSync(cwd, { recursive: true })
      symlinkSync(process.cwd(), join(dir, 'release-tools'), 'junction')
      symlinkSync(process.execPath, join(dir, 'bun'))
      writeFileSync(join(cwd, 'fixture.deb'), 'deb')
      writeFileSync(join(cwd, 'fixture.rpm'), 'rpm')
      writeFileSync(join(dir, 'dpkg-deb'), `#!/bin/sh
[ "$1" = -f ] && [ "$2" = ./fixture.deb ] || exit 2
case "$3" in
  Package) echo "$DEB_NAME" ;;
  Version) echo "$DEB_VERSION" ;;
  Architecture) echo "$DEB_ARCH" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
      writeFileSync(join(dir, 'rpm'), `#!/bin/sh
[ "$1" = -qp ] && [ "$2" = --qf ] && [ "$4" = ./fixture.rpm ] || exit 2
case "$3" in
  '%{NAME}') echo "$RPM_NAME" ;;
  '%{VERSION}') echo "$RPM_VERSION" ;;
  '%{ARCH}') echo "$RPM_ARCH" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
      const run = (overrides = {}) => Bun.spawnSync(['/bin/bash', '-ec', step.run], { cwd, env: {
        HOME: dir, CLAUDE_CONFIG_DIR: join(dir, '.claude'), PATH: dir, ARCH: arch, APP_VERSION: '1.10.0',
        DEB_NAME: 'echoflow-code', RPM_NAME: 'echoflow-code', DEB_VERSION: '1.10.0-42', RPM_VERSION: '1.10.0',
        DEB_ARCH: arch === 'x64' ? 'amd64' : 'arm64', RPM_ARCH: arch === 'x64' ? 'x86_64' : 'aarch64', ...overrides,
      } })
      const result = run()
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      expect(run({ DEB_VERSION: '1.10.0' }).exitCode).toBe(0)
      for (const field of ['DEB_NAME', 'RPM_NAME', 'DEB_VERSION', 'RPM_VERSION', 'DEB_ARCH', 'RPM_ARCH']) {
        expect(run({ [field]: 'wrong' }).exitCode).not.toBe(0)
      }
      writeFileSync(join(cwd, 'extra.deb'), 'other')
      expect(run().exitCode).not.toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('joint freeze keeps one previous Android manifest digest alongside the six desktop installers', () => {
    const installers = releaseMatrix().map(row => ({
      name: packagedAssetNames(row, '1.2.2').find(name => /\.(exe|dmg|AppImage)$/.test(name))!,
      state: 'uploaded', digest: 'sha256:' + '8'.repeat(64),
    }))
    const manifest = { name: 'mobile-release-android.json', state: 'uploaded', digest: 'sha256:' + '7'.repeat(64) }
    const freeze = (mobile: typeof manifest[], joint = true) => freezeUpgradeRelease([
      { id: 41, draft: false, prerelease: false, tag_name: 'v1.2.2', assets: [...installers, ...mobile] },
      { id: 42, draft: true, prerelease: false, tag_name: 'v1.2.3', assets: [] },
    ], '1.2.3', '1'.repeat(40), 123, () => '2'.repeat(40), 42, joint)
    expect(freeze([manifest])).toMatchObject({ assets: installers, android_manifest_sha256: '7'.repeat(64) })
    expect(freeze([], false)).not.toHaveProperty('android_manifest_sha256')
    for (const invalid of [[], [manifest, manifest], [{ ...manifest, state: 'starter' }], [{ ...manifest, digest: '' }]]) {
      expect(() => freeze(invalid)).toThrow()
    }
    const steps = parse(readReleaseWorkflow()).jobs['release-contract'].steps
    expect(steps.find((step: { id?: string }) => step.id === 'freeze').env.JOINT_ANDROID).toBe('${{ inputs.joint_android }}')
  })

  test('every release verifies the previous installer on six native targets and keeps the repair handoff', () => {
    const { build, 'release-contract': contract } = parse(readReleaseWorkflow()).jobs
    expect(build.needs).toContain('release-contract')
    const restore = contract.steps.find((step: { name: string }) => step.name === 'Restore frozen upgrade inputs')
    const archive = contract.steps.find((step: { name: string }) => step.name === 'Archive frozen upgrade inputs')
    const freeze = contract.steps.find((step: { id?: string }) => step.id === 'freeze')
    expect(restore.if).toBe("github.run_attempt != '1'")
    expect(archive.if).toBe("github.run_attempt == '1'")
    expect(archive.with.name).toBe('desktop-upgrade-previous-${{ github.run_id }}')
    expect(archive.with['retention-days']).toBe(30)
    expect(restore.with.name).toBe(archive.with.name)
    expect(contract.steps.indexOf(restore)).toBeLessThan(contract.steps.indexOf(freeze))
    expect(contract.steps.indexOf(freeze)).toBeLessThan(contract.steps.indexOf(archive))
    expect(freeze.env.RELEASE_SHA).toBe('${{ steps.checkout.outputs.commit }}')
    expect(freeze.env.OFFICIAL_RELEASE).toBe('${{ inputs.official_release }}')
    expect(freeze.env.CANDIDATE_DRAFT_ID).toBe('${{ inputs.release_id }}')
    expect(contract.outputs.previous).toBe('${{ steps.freeze.outputs.previous }}')
    expect(contract.outputs.previous_release_sha).toBe('${{ steps.freeze.outputs.previous_release_sha }}')
    const steps = build.steps
    const previous = steps.find((step: { id?: string }) => step.id === 'previous-installer')
    expect(previous.if).toBeUndefined()
    expect(previous.name).toBe('Verify original v0.7.7 installer and fingerprint the candidate')
    expect(readFileSync('scripts/release-windows-repair.ts', 'utf8')).toContain(previous.name)
    expect(previous.env.APP_VERSION).toBe('${{ steps.version.outputs.value }}')
    expect(previous.env.ARCH).toBe('${{ matrix.arch }}')
    expect(previous.env.PLATFORM).toBe('${{ matrix.smoke_platform }}')
    expect(previous.env.PREVIOUS_RELEASE).toBe('${{ needs.release-contract.outputs.previous }}')
    expect(previous.env.RELEASE_SHA).toBe('${{ needs.release-contract.outputs.release_sha }}')
    expect(previous.env.GH_TOKEN).toBeUndefined()
    expect(previous.run.trim()).toBe('bun --no-env-file release-tools/scripts/quality-gate/package-smoke/previous.ts "$ARCH" "$APP_VERSION" "$PLATFORM"')
    const windows = steps.find((step: { name?: string }) => step.name === 'Verify Windows installer execution')
    expect(windows.if).toBe("matrix.smoke_platform == 'windows'")
    expect(windows.run).not.toContain('0.8.0')
    expect(windows.run).toContain('Missing verified upgrade inputs')
    expect(windows.run).toContain('-PreviousInstallerSha256')
    expect(windows.run).toContain('-ExpectedInstallerSha256')
    expect(windows.env.RELEASE_SHA).toBe('${{ inputs.release_sha || github.sha }}')
    const unix = steps.find((step: { name?: string }) => step.name === 'Verify native Unix upgrade')
    expect(unix.if).toBe("matrix.smoke_platform != 'windows'")
    expect(unix.env.PREVIOUS_VERSION).toBe('${{ steps.previous-installer.outputs.previous_version }}')
    expect(unix.env.APP_VERSION).toBe('${{ steps.version.outputs.value }}')
    expect(unix.env.RELEASE_SHA).toBe(windows.env.RELEASE_SHA)
    expect(unix.env.UPGRADE_REPORT).toContain('upgrade-${{ matrix.smoke_platform }}-${{ matrix.arch }}.json')
    expect(unix.run).toContain('UPGRADE_REPORT="$work/home/upgrade.json"')
    expect(unix.run).toContain('cat "$work/home/upgrade.json" > "$report"')
    const upload = steps.find((step: { name: string }) => step.name === 'Upload release artifacts for final publish')
    expect(upload.with.path).toContain('desktop/build-artifacts/electron/upgrade-${{ matrix.smoke_platform }}-${{ matrix.arch }}.json')
    expect(extractJob(readReleaseWorkflow(), 'publish-release')).not.toContain('artifacts/release-assets/*.json')
    expect(unix.run.match(/"\$PREVIOUS_VERSION" "\$APP_VERSION"/g)).toHaveLength(2)
    expect(unix.run).toContain('scripts/quality-gate/package-smoke/upgrade.ts')
    expect(unix.run).toContain('xvfb-run')
    expect(unix.run).toContain('sudo -H -u "$account"')
    expect(unix.run).toContain('sudo chgrp "$account" "$work"')
    expect(unix.run).toContain('chmod 0750 "$work"')
    expect(unix.run).toContain('cmp "$PREVIOUS"')
    expect(unix.run).toContain('cmp "$CANDIDATE"')
    expect(unix.run).toContain('sudo userdel "$account"')
    expect(build.strategy.matrix.include.find((row: MatrixRow) => row.label === 'macOS-x64').platform).toMatch(/-intel$/)
  })

  test.skipIf(process.platform !== 'linux')('upgrade step verifies paginated release bytes before exposing either installer', () => {
    const jobs = parse(readReleaseWorkflow()).jobs
    const step = jobs.build.steps.find((step: { id?: string }) => step.id === 'previous-installer')
    const freeze = jobs['release-contract'].steps.find((step: { id?: string }) => step.id === 'freeze')
    const dir = mkdtempSync(join(tmpdir(), 'upgrade inputs-'))
    const output = join(dir, 'outputs')
    const suffix = process.arch === 'x64' ? 'linux-x86_64.AppImage' : 'linux-arm64.AppImage'
    const previous = 'EchoFlow-AgentMates-1.9.0-' + suffix
    const candidate = 'EchoFlow-AgentMates-1.10.0-' + suffix
    const hash = (content: string) => new Bun.CryptoHasher('sha256').update(content).digest('hex')
    const prior = { id: 77, tag_name: 'v1.9.0', draft: false, prerelease: false,
      assets: releaseMatrix().map(row => ({
        name: packagedAssetNames(row, '1.9.0').find(name => /\.(exe|dmg|AppImage)$/.test(name))!,
        state: 'uploaded', digest: 'sha256:' + hash('old'),
      })) }
    try {
      const artifacts = join(dir, 'desktop/build-artifacts/electron')
      mkdirSync(artifacts, { recursive: true })
      symlinkSync(process.cwd(), join(dir, 'release-tools'), 'junction')
      mkdirSync(join(dir, 'scripts/quality-gate/package-smoke'), { recursive: true })
      writeFileSync(join(dir, 'scripts/quality-gate/package-smoke/previous.ts'), `
        import assert from 'node:assert/strict'
        assert.equal(process.arch, process.argv[2], 'Upgrade verification requires a native runner')
        throw Error('Legacy installer lookup does not consume frozen inputs')
      `)
      symlinkSync(process.execPath, join(dir, 'bun'))
      symlinkSync(process.execPath, join(dir, 'node'))
      writeFileSync(join(dir, 'desktop/package.json'), '{"version":"1.10.0"}')
      writeFileSync(join(dir, 'git'), `#!/bin/sh
[ "$*" = "rev-parse --verify refs/tags/v1.9.0^{commit}" ] || exit 2
printf %s "$PEELED"
`, { mode: 0o700 })
      writeFileSync(join(artifacts, candidate), 'new')
      const product = JSON.parse(readFileSync('brand/product.json', 'utf8'))
      writeFileSync(join(dir, 'gh'), `#!/bin/sh
[ "$*" = "api --paginate --slurp repos/${product.repoSlug}/releases?per_page=100" ] || exit 2
printf %s "$PAGES"
`, { mode: 0o700 })
      writeFileSync(join(dir, 'curl'), `#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != --output ]; do shift; done
[ "$#" -eq 3 ] && [ "$3" = "${product.repoUrl}/releases/download/v1.9.0/${previous}" ] || exit 2
printf %s "$BYTES" > "$2"
`, { mode: 0o700 })
      const env = {
        HOME: dir, CLAUDE_CONFIG_DIR: join(dir, '.claude'), PATH: dir, GITHUB_OUTPUT: output,
        GITHUB_ACTIONS: 'true', RUNNER_TEMP: dir, PLATFORM: 'linux', ARCH: process.arch, APP_VERSION: '1.10.0',
        RELEASE_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '12', GITHUB_RUN_ATTEMPT: '1', PEELED: 'b'.repeat(40),
      }
      const resolve = (pages: unknown[], attempt = '1', peeled = env.PEELED, draftId = '') => {
        writeFileSync(output, '')
        return Bun.spawnSync(['/bin/bash', '-eo', 'pipefail', '-c', freeze.run], {
          cwd: dir, env: { ...env, GITHUB_RUN_ATTEMPT: attempt, PEELED: peeled, PAGES: JSON.stringify(pages),
            OFFICIAL_RELEASE: String(!!draftId), CANDIDATE_DRAFT_ID: draftId },
        })
      }
      expect(resolve([[]]).exitCode).not.toBe(0)
      const draft = { ...prior, tag_name: 'v1.10.0', id: 78, draft: true, assets: [] }
      const official = (pages: unknown[], id = '78', attempt = '1') => resolve(pages, attempt, env.PEELED, id)
      for (const matching of [[], [{ ...draft, id: 79 }], [draft, draft], [{ ...draft, draft: false }]]) {
        expect(official([[prior], matching]).exitCode, JSON.stringify(matching)).not.toBe(0)
        expect(readFileSync(output, 'utf8')).toBe('')
      }
      expect(official([[prior], [draft]]).exitCode).toBe(0)
      expect(JSON.parse(readFileSync(join(dir, 'previous.json'), 'utf8')).candidate_draft_id).toBe(78)
      expect(official([], '78', '2').exitCode).toBe(0)
      expect(official([], '79', '2').exitCode).not.toBe(0)
      rmSync(join(dir, 'previous.json'))
      const first = resolve([[{ ...prior, tag_name: 'v1.10.0' }], [prior]])
      expect(first.exitCode, first.stderr.toString()).toBe(0)
      const frozen = JSON.parse(readFileSync(join(dir, 'previous.json'), 'utf8'))
      expect(frozen).toMatchObject({ ...prior, candidate_sha: env.RELEASE_SHA, previous_release_sha: env.PEELED, run_id: 12 })
      const initial = readFileSync(output, 'utf8')
      expect(initial).toContain('previous_release_sha=' + env.PEELED)
      expect(official([], '78', '2').exitCode).not.toBe(0)
      writeFileSync(join(dir, 'gh'), '#!/bin/sh\nexit 2\n')
      expect(resolve([], '2').exitCode).toBe(0)
      expect(readFileSync(output, 'utf8')).toBe(initial)
      expect(resolve([], '2', 'c'.repeat(40)).exitCode).not.toBe(0)
      rmSync(join(dir, 'previous.json'))
      expect(resolve([], '2').exitCode).not.toBe(0)
      const run = (bytes: string, release = frozen, overrides = {}) => {
        writeFileSync(output, '')
        return Bun.spawnSync(['/bin/bash', '-c', step.run], {
          cwd: dir, env: {
            ...env, BYTES: bytes, PREVIOUS_RELEASE: JSON.stringify(release),
            ...overrides,
          },
        })
      }
      const result = run('old')
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      const receipt = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => line.split('=')))
      expect(receipt).toMatchObject({
        previous_version: '1.9.0', previous_sha256: hash('old'), candidate_sha256: hash('new'),
        candidate: join(artifacts, candidate),
      })
      expect(receipt.previous.endsWith('/' + previous)).toBe(true)
      expect(readFileSync(receipt.previous, 'utf8')).toBe('old')
      expect(run('tampered').exitCode).not.toBe(0)
      expect(readFileSync(output, 'utf8')).toBe('')
      expect(readdirSync(dir).filter(name => name.startsWith('upgrade-'))).toHaveLength(1)
      expect(run('old', []).exitCode).not.toBe(0)
      expect(readFileSync(output, 'utf8')).toBe('')
      expect(run('old', frozen, { PLATFORM: 'windows' }).exitCode).not.toBe(0)
      expect(readFileSync(output, 'utf8')).toBe('')
      const empty = { ...frozen, assets: prior.assets.map(asset => ({ ...asset, digest: 'sha256:' + hash('') })) }
      expect(run('', empty).stderr.toString()).toContain('Invalid installer')
      expect(readFileSync(output, 'utf8')).toBe('')
      writeFileSync(join(artifacts, candidate), 'old')
      expect(run('old').exitCode).not.toBe(0)
      expect(readFileSync(output, 'utf8')).toBe('')
      writeFileSync(join(artifacts, 'EchoFlow-AgentMates-0.8.0-' + suffix), 'repair')
      writeFileSync(join(dir, 'gh'), '#!/bin/sh\nexit 2\n')
      writeFileSync(join(dir, 'curl'), `#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != --output ]; do shift; done
[ "$3" = "${product.repoUrl}/releases/download/v0.7.7/EchoFlow-Code-0.7.7-${suffix}" ] || exit 2
printf tampered > "$2"
`)
      const originals = ['linux', 'win32', 'darwin'].flatMap(platform => ['x64', 'arm64'].map(arch => {
        const original = upgradePackages(platform, arch)
        return { name: original.previous, state: 'uploaded', digest: 'sha256:' + original.sha256 }
      }))
      const repair = run('old', { ...frozen, tag_name: 'v0.7.7', candidate_version: '0.8.0', assets: originals }, { APP_VERSION: '0.8.0' })
      expect(repair.exitCode).not.toBe(0)
      expect(repair.stderr.toString()).toContain('Previous installer SHA-256 mismatch')
      expect(readFileSync(output, 'utf8')).toBe('')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform !== 'win32')('Windows v0.7.7 shared profile survives indexed startup and Local relaunch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmates-upgrade-'))
    try {
      const { sanitizePath } = await import('../../src/utils/sessionStoragePortable')
      const { original } = await import('../quality-gate/package-smoke/windowsSplit')
      const projectName = '项目 A+B'
      const projectKey = sanitizePath(join(root, 'home', projectName))
      await runWindowsSmokeFixture(root, [
        'New-UpgradeSession', 'Assert-UpgradeLaunch', 'Invoke-InstalledApplicationSmoke',
        'Assert-UpgradeTranscripts', 'Get-UpgradeSessionEvidence',
      ], String.raw`
$testRoot = $evidenceDir = $PSScriptRoot
$launchNumber = 0
$Arch = 'x64'
$productIdentity = @{ name = 'EchoFlow AgentMates'; configDir = 'echoflow-code' }
$userProfile = $env:USERPROFILE
$profileDir = Join-Path $env:LOCALAPPDATA '${PRODUCT_IDENTITY.storageName}'
$sharedDir = Join-Path $userProfile '.claude'
$project = Join-Path $userProfile '${projectName}'
$projectKey = '${projectKey}'
$local = New-UpgradeSession -Directory $profileDir -Version '0.7.7' -Project $project
$shared = New-UpgradeSession -Directory $sharedDir -Version '0.7.7' -Project $project
$shared['sharedProfileName'] = "Upgrade $($shared.id)"
if ($shared.id -eq $local.id -or $shared.file -cne (Join-Path $sharedDir "projects\$projectKey\$($shared.id).jsonl") -or
    $local.file -cne (Join-Path $profileDir "projects\$projectKey\$($local.id).jsonl")) { throw 'Wrong transcript roots' }
$entries = @{}
foreach ($item in @($shared, $local)) {
  $entry = [IO.File]::ReadAllText($item.file) | ConvertFrom-Json
  if ($entry.cwd -cne $project -or !(Test-Path -LiteralPath $entry.cwd -PathType Container)) { throw 'Wrong project directory' }
  $entries[$entry.sessionId] = @{ type = $entry.type; id = $entry.uuid; content = $entry.message.content }
}
$splitEntry = '${original.trim()}' | ConvertFrom-Json
$split = @{ id = $splitEntry.sessionId; messageId = $null; content = $splitEntry.message.content }
$projectReads = [Collections.Generic.List[string]]::new()
$stats = @{ polls = 0; writes = 0; reads = 0; cleaned = 0; disposed = 0; stopped = 0; groupStops = 0; groupReads = 0 }
$profileData = @{ displayName = '' }
$scenario = 'normal'
$env:${legacyEnvName('LOCAL_INDEX')} = 'off'
function Write-SmokeDiagnostic {}
function Write-InstalledApplicationDiagnostics {}
function Start-Process($FilePath, [switch]$PassThru) {
  if ($env:CLAUDE_CONFIG_DIR -or $env:${legacyEnvName('LOCAL_INDEX')}) { throw 'Inherited storage or index override' }
  $log = if ($PreviousVersion) { $env:${legacyEnvName('ELECTRON_WINDOW_SMOKE_LOG')} } else { $env:ECHOFLOW_ELECTRON_WINDOW_SMOKE_LOG }
  $dir = if ($PreviousVersion) { $sharedDir } else { $profileDir }
  [IO.File]::WriteAllText((Join-Path $dir 'desktop-server-state.json'), '{"lastPort":34567}')
  $window = @{ reason = 'after-final-show'; destroyed = $false; visible = $scenario -ne 'hidden' }
  [IO.File]::WriteAllText($log, ($window | ConvertTo-Json -Compress))
  $app = [pscustomobject]@{ HasExited = $false; ExitCode = 7; Id = 12345 }
  $app | Add-Member ScriptMethod WaitForExit { return $scenario -ne 'timeout' -or $stats.stopped -gt 0 }
  $app | Add-Member ScriptMethod Dispose { $stats.disposed++ }
  return $app
}
function Stop-Process { $stats.stopped++ }
function Get-Item($LiteralPath, $ErrorAction) {
  if ($ExpectedVersion -cne '0.7.7') { throw 'Unexpected legacy index check on upgrade' }
  $db = Join-Path $sharedDir '${LEGACY_INTERNAL_DIRNAMES[0]}\db'
  if ($LiteralPath -eq (Join-Path $db 'index-v1.sqlite')) {
    if ($scenario -eq 'missingPrimary') { return }
  } elseif ($LiteralPath -eq (Join-Path $db 'search-index-v1.sqlite')) {
    # The session is already indexed while the search database is absent, then empty.
    if ($stats.polls -eq 2 -or $scenario -eq 'missingSearch') { return }
    if ($stats.polls -eq 3) { return @{ PSIsContainer = $false; Length = 0 } }
  } else { throw "Unexpected index path $LiteralPath" }
  return @{ PSIsContainer = $false; Length = 4096 }
}
function Invoke-ProcessHelperCleanup($Stage, $Arguments) {
  if ($Arguments -notcontains 'KillForce' -or $Arguments -notcontains $FilePath) { throw 'Wrong cleanup target' }
  $stats.cleaned++
  'cleanup diagnostic'
}
function Invoke-WebRequest([switch]$UseBasicParsing, $Uri, $TimeoutSec) {
  if ($Uri -eq 'http://127.0.0.1:34567/health') { return @{ StatusCode = 200; Content = '{"status":"ok"}' } }
  if ($Uri -eq 'http://127.0.0.1:34567/') { return @{ StatusCode = 200; Content = '<html></html>' } }
  throw "Unexpected request $Uri"
}
function Invoke-RestMethod([switch]$UseBasicParsing, $Uri, $TimeoutSec, $MaximumRedirection, $Method, $Body, $ContentType) {
  if ($MaximumRedirection -ne 0) { throw 'Unexpected redirect policy' }
  $old = $ExpectedVersion -ceq '0.7.7'
  switch ($Uri) {
    "$base/api/status" {
      $version = if ($old -or $scenario -eq 'wrongVersion') { '999.0.0-local' } else { '0.9.1' }
      return @{ status = 'ok'; version = $version }
    }
    "$base/api/status/diagnostics" {
      $dir = if ($old -or $scenario -eq 'wrongRoot') { $sharedDir } else { $profileDir }
      return @{ platform = 'win32'; arch = 'x64'; configDir = $dir }
    }
    "$base/api/sessions" {
      if ($scenario -eq 'splitWrongSession') { return @{ sessions = @(@{ id = $shared.id }) } }
      if ($scenario -like 'split*') { return @{ sessions = @(@{ id = $split.id }) } }
      $stats.polls++
      $count = if ($scenario -eq 'badIndex') { 'pending' } elseif ($stats.polls -eq 1) { 0 } else { 1 }
      $sessions = @(@{ id = $shared.id })
      if (!$old) { $sessions += @{ id = $local.id } }
      return @{ sessions = $sessions; index = @{ indexed = $count } }
    }
    "$base/api/sessions?project=$([Uri]::EscapeDataString($project))" {
      $projectReads.Add($ExpectedVersion)
      $sessions = @(
        foreach ($item in @($shared, $local)) {
          if ($item.id -eq $local.id -and ($old -or $scenario -eq 'missingLocal')) { continue }
          $row = @{ id = $item.id; projectPath = $projectKey; workDir = $project; workDirExists = $true }
          if ($scenario -eq 'wrongProject') { $row.projectPath = 'example' }
          if ($scenario -eq 'wrongCwd') { $row.workDir = $userProfile }
          if ($scenario -eq 'missingDirectory') { $row.workDirExists = $false }
          $row
        }
      )
      return @{ sessions = $sessions }
    }
    "$base/api/sessions/$($split.id)/messages?mode=full" {
      $message = @{ type = 'user'; id = [guid]::NewGuid().ToString(); content = 'offline' }
      if ($scenario -eq 'splitWrongContent') { $message.content = 'different' }
      if ($scenario -eq 'splitBadId') { $message.id = 'bad' }
      return @{ page = @{ historyComplete = $scenario -ne 'splitIncomplete' }; messages = @($message) }
    }
    "$base/api/session-collaboration/$($shared.id)/stop" {
      if (!$old -or $Method -ne 'Post' -or $ContentType -ne 'application/json' -or $Body -ne '{}') {
        throw 'Unexpected group stop request'
      }
      $stats.groupStops++
      if ($scenario -eq 'badStop') { return @{ ok = 'true' } }
      return @{ ok = $true }
    }
    "$base/api/session-collaboration/$($shared.id)/status" {
      if ($Method -and $Method -ne 'Get') { throw 'Unexpected group mutation' }
      $stats.groupReads++
      $member = @{ sessionId = $shared.id; rootSessionId = $shared.id; state = 'stopped'; stopped = $true }
      if ($scenario -eq 'wrongGroup') { $member.sessionId = $local.id }
      if ($scenario -eq 'resumed') { $member.state = 'running'; $member.stopped = $false }
      if ($scenario -eq 'missingStop') { $member.stopped = 'true' }
      return @{ members = @($member); messages = @() }
    }
    "$base/api/desktop-ui/preferences/profile" {
      if ($old) {
        if ($Method -ne 'Put' -or $ContentType -ne 'application/json') { throw 'Invalid profile write' }
        $stats.writes++
        $profileData.displayName = ($Body | ConvertFrom-Json).displayName
        $ok = if ($scenario -eq 'badWrite') { 'true' } else { $true }
        return @{ ok = $ok; preferences = @{ profile = $profileData } }
      }
      if ($Method -and $Method -ne 'Get') { throw 'Upgrade overwrote the preference' }
      $stats.reads++
      if ($scenario -eq 'exit') { $application.HasExited = $true }
      return @{ profile = $profileData }
    }
    default {
      if ($Uri -notmatch '^http://127\.0\.0\.1:34567/api/sessions/([\da-f-]+)/messages\?mode=full$') { throw "Unexpected request $Uri" }
      return @{ page = @{ historyComplete = $true }; messages = @($entries[$Matches[1]]) }
    }
  }
}
function Assert-Rejected([scriptblock]$Probe, $reason) {
  try { & $Probe } catch {
    if ($_.Exception.Message -notlike $reason) { throw }
    return
  }
  throw "Accepted invalid $scenario evidence"
}
$launch = @{ InstallDirectory = $testRoot; IsolatedUserProfile = $userProfile; ConfigDir = $profileDir; TimeoutSeconds = 3 }
$previous = Invoke-InstalledApplicationSmoke @launch -FilePath 'old.exe' -PreviousVersion -ExpectedVersion '0.7.7' -Session $shared
if ($stats.polls -lt 4) { throw "Stopped v0.7.7 before search-index-v1.sqlite was populated (poll $($stats.polls))" }
if ($previous -isnot [string] -or $previous -cne '999.0.0-local' -or $stats.polls -lt 2 -or $stats.writes -ne 1 -or
    $stats.groupStops -ne 1 -or $stats.groupReads -ne 1 -or
    $profileData.displayName -cne $shared.sharedProfileName -or $shared.ContainsKey('relaunchVersion') -or
    $projectReads -notcontains '0.7.7') { throw 'Invalid indexed legacy receipt' }
$start = Invoke-InstalledApplicationSmoke @launch -FilePath 'new.exe' -ExpectedVersion '0.9.1' -Session $shared
if ($projectReads -notcontains '0.9.1') { throw 'Missing startup project lookup' }
$projectReads.Clear()
foreach ($key in @('relaunchVersion', 'sessionReopened', 'contentVerified')) { $shared.Remove($key) }
$again = Invoke-InstalledApplicationSmoke @launch -FilePath 'new.exe' -ExpectedVersion '0.9.1' -Session @($shared, $local)
if ($start -isnot [string] -or $start -cne '0.9.1' -or $again -isnot [string] -or $again -cne $start -or
    $projectReads -notcontains '0.9.1' -or
    $stats.groupStops -ne 1 -or $stats.groupReads -ne 3 -or
    $stats.reads -ne 2 -or $local.relaunchVersion -cne $start -or !$local.sessionReopened -or !$local.contentVerified) {
  throw 'Missing upgraded profile or Local history evidence'
}
$evidence = Get-UpgradeSessionEvidence -LocalSession $local -SharedSession $shared
if ($evidence.sessionId -cne $shared.id -or $evidence.messageId -cne $shared.messageId -or
    $evidence.transcriptSha256 -cne $shared.sha256 -or $evidence.relaunchVersion -cne $again -or
    !$evidence.sessionReopened -or !$evidence.contentVerified) { throw 'Receipt lost the original shared session' }
$localEvidence = Get-UpgradeSessionEvidence -LocalSession $local
if ($localEvidence.sessionId -cne $local.id -or $localEvidence.messageId -cne $local.messageId -or
    $localEvidence.transcriptSha256 -cne $local.sha256) { throw 'Lost the Local-only receipt' }
$original = { Assert-UpgradeLaunch -Port 34567 -ExpectedVersion '0.7.7' -Session $shared -ExpectedConfigDir $sharedDir }
$relaunch = { Assert-UpgradeLaunch -Port 34567 -ExpectedVersion '0.9.1' -Session @($shared, $local) -ExpectedConfigDir $profileDir }
foreach ($scenario in @('wrongProject', 'wrongCwd', 'missingDirectory')) {
  Assert-Rejected $original '*project*'
  Assert-Rejected $relaunch '*project*'
}
$scenario = 'missingLocal'
Assert-Rejected $relaunch '*project*'
$scenario = 'wrongId'
$entries[$shared.id].id = $local.messageId
Assert-Rejected $relaunch '*message identity*'
$entries[$shared.id].id = $shared.messageId
$scenario = 'split'
$splitRead = { Assert-UpgradeLaunch -Port 34567 -ExpectedVersion '0.9.1' -Session $split -ExpectedConfigDir $profileDir }
if ((& $splitRead) -cne '0.9.1') { throw 'Missing split history' }
Assert-Rejected { Assert-UpgradeLaunch -Port 34567 -ExpectedVersion '0.9.1' -Session $split -ExpectedConfigDir $sharedDir } '*config directory*'
$scenario = 'splitWrongSession'
Assert-Rejected $splitRead '*session list*'
foreach ($scenario in @('splitWrongContent', 'splitBadId', 'splitIncomplete')) {
  Assert-Rejected $splitRead '*message identity*'
}
$scenario = 'badIndex'
Assert-Rejected $original '*indexed*'
$scenario = 'missingPrimary'
Assert-Rejected $original '*index-v1.sqlite*'
$scenario = 'missingSearch'
Assert-Rejected $original '*search-index-v1.sqlite*'
$scenario = 'badWrite'
Assert-Rejected $original '*save*preference*'
$scenario = 'badStop'
Assert-Rejected $original '*stop*collaboration*'
foreach ($scenario in @('resumed', 'wrongGroup', 'missingStop')) {
  Assert-Rejected { Assert-UpgradeLaunch -Port 34567 -ExpectedVersion '0.9.1' -Session $shared } '*stopped*collaboration*'
}
$scenario = 'wrongVersion'
Assert-Rejected { Assert-UpgradeLaunch -Port 34567 -ExpectedVersion '0.9.1' -Session $shared } '*installed version*'
$scenario = 'lostProfile'
$profileData.displayName = 'reset'
Assert-Rejected { Assert-UpgradeLaunch -Port 34567 -ExpectedVersion '0.9.1' -Session $shared } '*load*preference*'
$profileData.displayName = $shared.sharedProfileName
$launch.TimeoutSeconds = 1
$candidate = { Invoke-InstalledApplicationSmoke @launch -FilePath 'new.exe' -ExpectedVersion '0.9.1' -Session $shared }
$scenario = 'wrongRoot'
Assert-Rejected $candidate '*config*'
$scenario = 'hidden'
Assert-Rejected $candidate '*window*'
$scenario = 'exit'
Assert-Rejected $candidate '*exited*'
$scenario = 'timeout'
if (@(Assert-Rejected $candidate '*did not exit*').Count -ne 0) { throw 'Emitted a version before cleanup failed' }
if ($stats.cleaned -ne 7 -or $stats.disposed -ne 7 -or $stats.stopped -ne 1 -or $env:${legacyEnvName('LOCAL_INDEX')} -cne 'off' -or
    $env:CLAUDE_CONFIG_DIR -ne $sharedDir) { throw 'Lost process cleanup or environment restoration' }
$imported = Join-Path $profileDir $shared.relativePath
[IO.File]::Copy($shared.file, $imported)
$hashes = @{ $local.file = $local.sha256; $shared.file = $shared.sha256; $imported = $shared.sha256 }
Assert-UpgradeTranscripts -Stage relaunch -Hashes $hashes
foreach ($file in $hashes.Keys) {
  $bytes = [IO.File]::ReadAllBytes($file)
  [IO.File]::WriteAllText($file, 'changed')
  Assert-Rejected { Assert-UpgradeTranscripts -Stage uninstall -Hashes $hashes } '*changed the transcript*'
  [IO.File]::WriteAllBytes($file, $bytes)
}
`)
    } finally {
      removeWindowsInstallerFixture(root)
    }
  }, 50_000)

  test('Windows build and release jobs execute helper and compiled-installer smoke tests', () => {
    const devWorkflow = readFileSync('.github/workflows/build-desktop-dev.yml', 'utf8')
    const releaseWorkflow = readFileSync('.github/workflows/release-desktop.yml', 'utf8')
    const installerSmoke = readFileSync('desktop/scripts/windows-installer-smoke.ps1', 'utf8')

    for (const workflow of [devWorkflow, releaseWorkflow]) {
      expect(workflow).toContain("if: matrix.smoke_platform == 'windows'")
      expect(workflow).toContain('bun run test:windows-storage-recovery')
      expect(workflow).toContain("matrix.arch == 'x64'")
      expect(workflow).toContain('windows-installer-smoke.ps1')
    }

    expect(installerSmoke).toContain('Invoke-CheckedProcess')
    expect(installerSmoke).toContain('Invoke-LegacyRecoveryDiagnostic')
    expect(installerSmoke).toContain('Packaged installer recovery refused at the Windows native inventory gate and preserved the install-contained source')
    expect(installerSmoke).toContain("@('/S', '/currentuser'")
    expect(installerSmoke).toContain("@('--updated', '/S', '/currentuser'")
    expect(installerSmoke).toContain('$process.WaitForExit($TimeoutSeconds * 1000)')
    expect(installerSmoke).not.toContain('-Wait -PassThru')
    expect(installerSmoke).toContain('$Stage starting...')
    expect(installerSmoke).toContain('$Stage completed successfully.')
    expect(installerSmoke).toContain('Fresh install did not create the application executable')
    expect(installerSmoke).toContain('Reinstall removed the application executable')
    expect(installerSmoke).toContain('"中文 安装目录\\$($productIdentity.name)"')
    expect(installerSmoke).toContain('Invoke-InstalledApplicationSmoke')
    expect(installerSmoke).toContain('ECHOFLOW_ELECTRON_WINDOW_SMOKE_LOG')
    expect(installerSmoke).toContain('desktop-server-state.json')
    expect(installerSmoke).toContain('"reason":"after-final-show"')
    expect(installerSmoke).toContain('"http://127.0.0.1:$port/health"')
    expect(installerSmoke).toContain('"http://127.0.0.1:$port/"')
    expect(installerSmoke).toContain('Installed application Unicode-path smoke passed')

    const upgrade = installerSmoke.match(/function Invoke-PreviousVersionUpgrade \{[\s\S]*?^\}/m)?.[0] ?? ''
    expect(upgrade).toContain('$session = New-UpgradeSession -Directory $profileDir -Version $previousVersion')
    expect(upgrade).toContain("New-UpgradeSession -Directory (Join-Path $userProfile '.claude') -Version $previousVersion")
    expect(upgrade).toMatch(/-FilePath \$previousExe .*?-ExpectedVersion \$previousVersion -Session \$sharedSession/)
    expect(upgrade).toMatch(/'startup', 'relaunch'[\s\S]*?\$sharedSession[\s\S]*?\$launch -eq 'relaunch'[\s\S]*?\$session[\s\S]*?-Session \$reopen/)
    expect(upgrade).toContain('Join-Path $profileDir $sharedSession.relativePath')
    expect(upgrade).toContain('Get-UpgradeSessionEvidence -LocalSession $session -SharedSession $sharedSession')
    const split = installerSmoke.match(/function Invoke-SplitProfileSmoke \{[\s\S]*?^\}/m)?.[0] ?? ''
    expect(split).toMatch(/'startup', 'relaunch'[\s\S]*?Invoke-InstalledApplicationSmoke .*?-ConfigDir \$profileDir .*?-Session \$splitSession/)

    const compiledSidecarSmoke = readFileSync(
      'desktop/scripts/build-sidecars.test.ts',
      'utf8',
    )
    expect(compiledSidecarSmoke).toContain("'中文 安装目录'")
    expect(compiledSidecarSmoke).toContain("'中文 用户目录'")
    expect(compiledSidecarSmoke).toContain('copyFile(builtExecutable, executable)')
  })
})
