import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildChangePlan, canFocusSkillTests, codeOwnerLogins, evaluateChangePolicy, isProductGuidancePath, requiresSwift } from './change-policy'
import { dependentFilesForChangeSet, WIDE_NET_FALLBACK_FILES } from './module-graph'
import { createSandboxedTestEnvironment } from './test-environment'
import { contractSuites } from './contract-tests'
import { AGENT_DESKTOP_LICENSE_FILES, AGENT_DESKTOP_UPSTREAM_COMMIT, stageNativeAgentDesktopLicenses } from '../../desktop/scripts/native-agent-desktop'

test('native patch notes select attribution validation and preserve packaging for mixed changes', async () => {
  const source = 'native/agent-desktop'
  const notes = source + '/PATCHES.md'
  expect(evaluateChangePolicy([notes]).checks).toMatchObject({ policy: true, desktopNative: false })
  expect(evaluateChangePolicy([notes, source + '/Cargo.toml']).checks.desktopNative).toBe(true)
  const upstream = JSON.parse(readFileSync(join(source, 'UPSTREAM.json'), 'utf8'))
  expect(upstream.commit).toBe(AGENT_DESKTOP_UPSTREAM_COMMIT)
  const stage = mkdtempSync(join(tmpdir(), 'agent-desktop-notices-'))
  try {
    await stageNativeAgentDesktopLicenses(source, stage)
    const licenses = join(stage, 'agent-desktop-licenses')
    const stagedNotes = readFileSync(join(licenses, 'PATCHES.md'), 'utf8')
    expect(stagedNotes).toContain(upstream.repository + '/tree/' + upstream.commit)
    expect(stagedNotes).toContain(upstream.license)
    for (const file of AGENT_DESKTOP_LICENSE_FILES) {
      expect(readFileSync(join(licenses, file))).toEqual(readFileSync(join(source, file)))
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
})

test('only a single existing skill test without import consumers qualifies for module checks', () => {
  const file = 'src/skills/bundled/triggerScope.test.ts'
  expect(canFocusSkillTests([file], [])).toBe(true)
  expect(canFocusSkillTests([file], ['src/commands/skills.ts'])).toBe(false)
  expect(canFocusSkillTests([file], WIDE_NET_FALLBACK_FILES)).toBe(false)
  expect(canFocusSkillTests([file, 'src/skills/bundled/loop.ts'], [])).toBe(false)
  expect(canFocusSkillTests(['src/skills/bundled/deleted.test.ts'], [])).toBe(false)
  expect(canFocusSkillTests(['src/skills/fixtures/shared.test.ts'], [])).toBe(false)
  expect(canFocusSkillTests(['src/skills/bundled/loop.ts'], [])).toBe(false)
})

test.each([
  'desktop/src-tauri/Cargo.toml',
  'desktop/src-tauri/icons/icon.ico',
  'desktop/resources/icons/icon.ico',
  'desktop/resources/app-icon.svg',
  'desktop/src/preview-agent/index.ts',
])('routes desktop package input %s to native checks', file => {
  expect(evaluateChangePolicy([file]).checks.desktopNative).toBe(true)
})

test('platform-specific builds retain native packaging while shared changes also require Swift', () => {
  const windows = 'native/agent-desktop/crates/windows/src/lib.rs'
  const swift = 'native/cu-helper/Package.swift'
  for (const file of [windows, 'desktop/scripts/build-linux.sh']) {
    const plan = evaluateChangePolicy([file])
    expect(plan.checks.desktopNative).toBe(true)
    expect(requiresSwift(plan, [])).toBe(false)
    expect(requiresSwift(plan, [swift])).toBe(true)
  }
  for (const file of [swift, 'native/agent-desktop/crates/core/src/lib.rs', 'desktop/electron/main.ts', 'scripts/pr/run-swift-checks.ts']) {
    expect(requiresSwift(evaluateChangePolicy([file]), [])).toBe(true)
  }
  expect(requiresSwift(evaluateChangePolicy([windows, swift]), [])).toBe(true)
})

describe('evaluateChangePolicy', () => {
  test.each([
    'scripts/pr/approval-handoff.test.ts',
    'mobile/src/core/approvalHandoff.ts',
    'mobile/src/core/chatActions.ts',
    'mobile/src/core/sessionTransport.ts',
    'mobile/src/ui/approvalData.ts',
  ])('checks both clients against the server when approval handling changes in %s', file => {
    expect(evaluateChangePolicy([file]).checks.chatContract).toBe(true)
  })

  test('routes each Windows upgrade helper to its offline regressions and native packaging', () => {
    for (const file of [
      'desktop/scripts/windows-installer-smoke.ps1',
      'desktop/scripts/verify-desktop-upgrade.ts',
    ]) {
      expect(evaluateChangePolicy([file]).checks, file).toMatchObject({ policy: true, desktopNative: true })
    }
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
    expect(scripts['check:policy'].split(/\s+/)).toContain('./scripts/pr/windows-installer-upgrade.test.ts')
  })

  test('routes standalone templates to offline checks without running the service suite', () => {
    for (const file of [
      'deploy/standalone/Dockerfile',
      'deploy/standalone/Dockerfile.dockerignore',
      'deploy/standalone/install.sh',
      'deploy/standalone/run.sh',
      'deploy/standalone/systemd/echoflow-server.service',
      'deploy/standalone/docker-compose.yml',
      'deploy/standalone/nginx/echoflow.conf.example',
      'deploy/standalone/caddy/Caddyfile.example',
    ]) {
      expect(evaluateChangePolicy([file]).checks.policy, file).toBe(true)
    }
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
    const tests = scripts['check:policy'].split(/\s+/)
    expect(tests).toContain('./scripts/standalone-deploy-policy.test.ts')
    expect(tests).not.toContain('./scripts/standalone-deploy.test.ts')
  })

  test('Windows setup changes select the storage bridge and split-profile regressions', () => {
    for (const file of [
      'desktop/build/installer.nsh',
      'desktop/build/check-install-processes.nsh',
      'desktop/build/check-install-processes.ps1',
      'desktop/build/recover-legacy-install-data.ps1',
      'desktop/build/windows-installer-binary.ps1',
      'desktop/build/build-scope.cmd',
      'desktop/build/installer-scope.cpp',
    ]) {
      const plan = evaluateChangePolicy([file])
      expect(plan.checks.persistence, file).toBe(true)
      expect(requiresSwift(plan, []), file).toBe(false)
    }
    const mixed = evaluateChangePolicy(['desktop/build/installer.nsh', 'native/cu-helper/Package.swift'])
    expect(mixed.checks.persistence).toBe(true)
    expect(requiresSwift(mixed, [])).toBe(true)
    expect(evaluateChangePolicy(['desktop/build/installerHeader.bmp']).checks.persistence).toBe(false)
    const persistence = readFileSync('scripts/quality-gate/persistence-upgrade.ts', 'utf8')
    expect(persistence).toContain('./scripts/pr/windows-installer-recovery.test.ts')
    expect(persistence).toContain('./src/services/storageMigration.windowsSplit.test.ts')
  })

  test.each([
    'src/migrations/runMigrations.ts',
    'src/migrations/migrateEnableAllProjectMcpServersToSettings.ts',
    'src/migrations/settingsStartup.test.ts',
    'src/utils/config.ts',
    'src/utils/releaseNotes.ts',
    'src/utils/echoFlowConfigRoot.ts',
    'src/utils/envUtils.ts',
    'src/utils/managedStoragePath.test.ts',
    'src/services/storageMigration.ts',
    'src/services/storageStartup.ts',
    'src/services/storageStartup.test.ts',
    'src/services/storageAdoption.ts',
    'src/server/migrationInventoryWindows.ts',
    'src/server/serverRuntime.ts',
    'scripts/quality-gate/sandbox.ts',
    'src/entrypoints/cli.tsx',
    'src/localRecoveryCli.ts',
    'src/server/index.ts',
    'src/services/api/traceCapture.ts',
    'src/server/services/localIndex/managedDatabasePath.ts',
    'src/server/services/teamService.ts',
    'src/server/services/hahaOAuthService.ts',
    'src/server/services/echoFlowOAuthService.ts',
    'src/server/services/doctorService.ts',
    'adapters/common/config.ts',
    'adapters/telegram/index.ts',
    'bin/echoflow-code',
    'desktop/electron/storageBootstrap.ts',
    'desktop/electron/storageValidation.ts',
    'desktop/electron/services/desktopStorageValidation.ts',
    'desktop/electron/services/desktopStorageAdoption.ts',
    'desktop/electron/services/desktopStorageMove.ts',
    'desktop/electron/services/desktopStorageProvenance.ts',
    'desktop/electron/services/desktopStorageStartup.ts',
    'desktop/electron/services/dataMigrationLegacyRecovery.test.ts',
    'desktop/sidecars/installerStorageRecovery.ts',
    'desktop/sidecars/installerStorageRecoveryMain.ts',
    'desktop/sidecars/installerStorageRecovery.test.ts',
  ])('routes single-root startup and persistent consumers to persistence checks: %s', file => {
    expect(evaluateChangePolicy([file]).checks.persistence).toBe(true)
  })

  test('routes the product identity manifest to policy checks', () => {
    expect(evaluateChangePolicy(['brand/product.json']).checks.policy).toBe(true)
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
    expect(scripts['check:policy'].split(/\s+/)).toContain('./scripts/generate-product-identity.test.ts')
  })

  test('checks current product guidance without treating archived plans as active instructions', () => {
    for (const file of ['DESIGN.md', 'docs/internals/contributing.md', 'docs/en/internals/contributing.md']) {
      expect(isProductGuidancePath(file), file).toBe(true)
      expect(evaluateChangePolicy([file]).checks, file).toMatchObject({ policy: true, docs: file.startsWith('docs/') })
    }
    for (const file of [
      '.agents/skills/release-announcement/references/poster-spec.md',
      '.agents/skills/release-announcement/scripts/release_poster.py',
      'docs/_internal/unimplemented-features-backlog.md',
      'docs/_internal/new-plan.md',
      'docs/en/_internal/release-windows.md',
    ]) {
      expect(evaluateChangePolicy([file]).checks.policy, file).toBe(true)
    }
    expect(evaluateChangePolicy(['docs/_internal/archive/plan.md']).checks).toMatchObject({ docs: true, policy: false })
  })

  test.each([
    'scripts/issue-router/cli.ts',
    'scripts/issue-router/store.ts',
    'scripts/issue-router/git.ts',
    'scripts/issue-router/persistence.test.ts',
    'scripts/issue-router/fixtures/v1.sql',
    '.agents/workflows/issue-router.md',
  ])('keeps issue router behavior and its operating contract on policy and persistence checks: %s', (file) => {
    const result = evaluateChangePolicy([file])
    expect(result.checks.policy).toBe(true)
    expect(result.checks.persistence).toBe(true)
    expect(result.checks.desktop).toBe(false)
    expect(result.checks.desktopNative).toBe(false)
    expect(result.checks.server).toBe(false)
    expect(result.checks.mobile).toBe(false)
    expect(result.blocked).toBe(false)
  })

  test('runs issue router regressions in policy and migration tests in persistence checks', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
    expect(scripts['issue-router']).toBe('bun --no-env-file run scripts/issue-router/cli.ts')
    expect(scripts['check:issue-router']).toBe('bun --no-env-file test ./scripts/issue-router/')
    for (const testFile of readdirSync('scripts/issue-router').filter((file) => file.endsWith('.test.ts'))) {
      expect(scripts['check:policy'].split(/\s+/)).toContain(`./scripts/issue-router/${testFile}`)
    }
    const persistence = readFileSync('scripts/quality-gate/persistence-upgrade.ts', 'utf8')
    expect(persistence).toContain("['bun', '--no-env-file', 'test', './scripts/issue-router/persistence.test.ts']")
  })

  test('runs local runtime module tests alongside mobile app and plugin tests', () => {
    const { scripts } = JSON.parse(readFileSync('mobile/package.json', 'utf8'))
    expect(evaluateChangePolicy(['mobile/modules/echoflow-local-runtime/index.ts']).checks.mobile).toBe(true)
    expect(scripts.test.split(/\s+/)).toEqual(expect.arrayContaining(['src', 'plugins', 'modules']))
  })

  test('runs the offline mobile scenario regression in policy checks', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
    const { checks } = evaluateChangePolicy(['scripts/quality-gate/mock-llm/mobileScenario.ts'])
    expect(checks).toMatchObject({ policy: true, agentE2e: true })
    expect(scripts['check:policy'].split(/\s+/)).toContain('./scripts/quality-gate/mock-llm/mobileScenario.test.ts')
  })

  test.each(['scripts/release-highlights.mjs', 'scripts/product-name.mjs'])('checks %s with both the site and release tooling', file => {
    const result = evaluateChangePolicy([file])
    expect(result.areas).toEqual(['docs', 'release'])
    expect(result.checks.docs).toBe(true)
    expect(result.checks.policy).toBe(true)
  })

  test('validates mobile archive selection changes without desktop packaging', () => {
    const result = evaluateChangePolicy(['.easignore'])
    expect(result.areas).toEqual(['release'])
    expect(result.checks.mobile).toBe(true)
    expect(result.checks.policy).toBe(true)
    expect(result.checks.desktop).toBe(false)
    expect(result.checks.desktopNative).toBe(false)
    expect(result.blocked).toBe(false)
  })

  test.each(['scripts/mobile-release.ts', 'scripts/mobile-release.test.ts', '.github/workflows/release-mobile.yml'])('routes mobile publishing changes through release policy: %s', file => {
    const result = evaluateChangePolicy([file])
    expect(result.areas).toContain('release')
    expect(result.checks.policy).toBe(true)
  })

  test.each(['mobile/src/app/index.tsx', 'mobile/app.json', 'mobile/bun.lock', 'mobile/plugins/withPinnedWebSockets.js'])('selects mobile checks for %s without desktop packaging', (file) => {
    const result = evaluateChangePolicy([file])
    expect(result.areas).toEqual(['mobile'])
    expect(result.checks.mobile).toBe(true)
    expect(result.checks.desktop).toBe(false)
    expect(result.checks.desktopNative).toBe(false)
  })

  test('selects mobile consumers of shared code without adding unrelated areas', () => {
    const files = ['src/shared/modelReasoning.ts', 'src/shared/modelReasoning.test.ts']
    expect(evaluateChangePolicy(files).checks.mobile).toBe(false)
    const result = evaluateChangePolicy(files, [], ['mobile/src/core/runtimeCatalog.ts'])
    expect(result.checks.mobile).toBe(true)
    expect(result.areas).toEqual([])
    expect(result.blocked).toBe(false)
    expect(evaluateChangePolicy(['desktop/src/pages/Settings.tsx']).checks.mobile).toBe(false)
  })

  test('blocks CLI core changes without an override label', () => {
    const result = evaluateChangePolicy([
      'src/commands/help.ts',
      'desktop/src/pages/Settings.tsx',
    ])

    expect(result.blocked).toBe(true)
    expect(result.areas).toContain('cli-core')
    expect(result.areas).toContain('desktop')
    expect(result.areaLabels).toContain('area:cli-core')
    expect(result.areaLabels).toContain('area:desktop')
    expect(result.cliCoreFiles).toEqual(['src/commands/help.ts'])
  })

  test('allows CLI core changes with a maintainer override label', () => {
    const result = evaluateChangePolicy(
      ['src/tools/WebSearchTool/backend.ts'],
      ['allow-cli-core-change', 'allow-missing-tests'],
    )

    expect(result.blocked).toBe(false)
    expect(result.areas).toEqual(['cli-core'])
    expect(result.checks.server).toBe(true)
  })

  test('lets a CODEOWNER change CLI core without the override label', () => {
    const owners = codeOwnerLogins('# maintainers\n/src/utils/ @NanmiCoder\n/docs/ @org/docs-team\n')
    const result = evaluateChangePolicy(
      ['src/utils/context.ts', 'src/utils/__tests__/context.test.ts'],
      [],
      [],
      { author: 'nanmicoder', codeOwners: owners },
    )

    expect(result.blocked).toBe(false)
    expect(result.cliCoreOverride).toBe('codeowner-author')
    expect(result.cliCoreFiles).toEqual(['src/utils/context.ts', 'src/utils/__tests__/context.test.ts'].sort())
  })

  test('still requires the label from an author who is not a CODEOWNER', () => {
    const result = evaluateChangePolicy(
      ['src/utils/context.ts', 'src/utils/__tests__/context.test.ts'],
      [],
      [],
      { author: 'drive-by-contributor', codeOwners: ['nanmicoder'] },
    )

    expect(result.blocked).toBe(true)
    expect(result.cliCoreOverride).toBeNull()
    expect(result.blockingReasons[0]).toContain('allow-cli-core-change')
  })

  test('never treats a team handle as an individual CODEOWNER', () => {
    expect(codeOwnerLogins('* @NanmiCoder @org/maintainers user@example.com\n# @commented')).toEqual(['nanmicoder'])
    const result = evaluateChangePolicy(['src/utils/context.ts'], [], [], {
      author: 'org/maintainers',
      codeOwners: codeOwnerLogins('* @org/maintainers'),
    })
    expect(result.cliCoreOverride).toBeNull()
  })

  test('requires the label when the PR author is unknown', () => {
    const result = evaluateChangePolicy(['src/utils/context.ts'], ['allow-missing-tests'], [], { codeOwners: ['nanmicoder'] })

    expect(result.blocked).toBe(true)
    expect(result.cliCoreOverride).toBeNull()
    const labelled = evaluateChangePolicy(['src/utils/context.ts'], ['allow-cli-core-change', 'allow-missing-tests'])
    expect(labelled.cliCoreOverride).toBe('label')
    expect(labelled.requiredApprovalLabels).toEqual(['allow-cli-core-change', 'allow-missing-tests'])
  })

  test('checks both release manifests and the site for shared Android asset changes', () => {
    const { checks } = evaluateChangePolicy(['site/src/lib/androidRelease.js'])
    expect(checks.policy).toBe(true)
    expect(checks.docs).toBe(true)
  })

  test('keeps docs-only changes on the docs lane', () => {
    const result = evaluateChangePolicy([
      'docs/index.md',
      'site/src/App.tsx',
      'README.md',
      'README.en.md',
    ])

    expect(result.blocked).toBe(false)
    expect(result.areas).toEqual(['docs'])
    expect(result.checks.docs).toBe(true)
    expect(result.checks.coverage).toBe(false)
    expect(result.checks.desktop).toBe(false)
    expect(result.checks.desktopNative).toBe(false)
  })

  test.each(['README.md', 'README.zh-CN.md', 'README.en.md'])('keeps advisory README classification aligned with policy: %s', (file) => {
    const routing = JSON.parse(readFileSync('scripts/pr/area-routing.json', 'utf8'))
    expect(routing.areas.docs.exact).toContain(file)
    expect(evaluateChangePolicy([file]).areas).toContain('docs')
  })

  test.each(['README.md', 'README.zh-CN.md', 'README.en.md'])('routes a single README change to docs: %s', (file) => {
    const result = evaluateChangePolicy([file])

    expect(result.areas).toEqual(['docs'])
    expect(result.checks.docs).toBe(true)
    expect(result.checks.coverage).toBe(false)
    expect(result.blocked).toBe(false)
  })

  test('routes desktop and server changes without escalating renderer code to native packaging', () => {
    const result = evaluateChangePolicy([
      'desktop/src/pages/Settings.tsx',
      'src/server/ws/handler.ts',
    ])

    expect(result.areas).toEqual(['desktop', 'server'])
    expect(result.checks.desktop).toBe(true)
    expect(result.checks.server).toBe(true)
    expect(result.checks.desktopNative).toBe(false)
    expect(result.checks.chatContract).toBe(true)
    expect(result.checks.coverage).toBe(true)
    expect(result.missingTestSignals).toContain('Desktop product files changed without a desktop test file in the PR.')
    expect(result.missingTestSignals).toContain('Server product files changed without a server test file in the PR.')
  })

  test('keeps adapter changes off the desktop native packaging lane', () => {
    const result = evaluateChangePolicy(['adapters/telegram/index.ts'])

    expect(result.areas).toEqual(['adapters'])
    expect(result.checks.adapters).toBe(true)
    expect(result.checks.desktopNative).toBe(false)
    expect(result.checks.coverage).toBe(true)
    expect(result.blocked).toBe(true)
    expect(result.missingTestSignals).toEqual(['Adapter product files changed without a matching adapter test file in the PR: adapters/telegram'])
  })

  test.each(['adapters/package.json', 'adapters/bun.lock'])(
    'checks the desktop storage migration dependency when %s changes', file => {
      expect(evaluateChangePolicy([file]).checks).toMatchObject({
        adapters: true, desktopNative: true, desktop: false, persistence: true,
      })
    },
  )

  test.each([
    { file: 'patches/react-reconciler-types-0.33.1.patch', server: true, persistence: false },
    { file: 'adapters/patches/baileys-types-7.3.1.patch', server: false, persistence: true },
    { file: 'adapters/patches/baileys-core-types-0.6.1.patch', server: false, persistence: true },
  ])('routes a single dependency patch to both runtime builds: %j', ({ file, server, persistence }) => {
    const plan = buildChangePlan([file], [], { dependencyGraph: false })
    expect(plan.result.checks).toMatchObject({
      policy: true, adapters: true, desktopNative: true, desktop: false, mobile: true, server, persistence,
    })
    expect(plan.mobileRuntimeSmoke).toBe(true)
  })

  test.each([
    { file: 'patches/README.md', adapters: false, mobile: false },
    { file: 'adapters/patches/README.md', adapters: true, mobile: false },
    { file: 'mobile/patches/expo-router@58.0.25.patch', adapters: false, mobile: true },
  ])('keeps unrelated patch inputs out of shared runtime builds: %j', ({ file, adapters, mobile }) => {
    const plan = buildChangePlan([file], [], { dependencyGraph: false })
    expect(plan.result.checks).toMatchObject({ adapters, mobile, desktopNative: false })
    expect(plan.mobileRuntimeSmoke).toBe(false)
  })

  test('requires a regression for every changed adapter, including common', () => {
    const files = [
      'adapters/common/chat-runtime.ts',
      'adapters/telegram/index.ts',
      'adapters/telegram/formatting.ts',
      'adapters/telegram-bot/index.test.ts',
      'adapters/wechat/index.ts',
      'adapters/wechat/__tests__/runtime.test.ts',
    ]
    const missing = evaluateChangePolicy(files)
    expect(missing.missingTestSignals.map(signal => signal.split(': ').at(-1))).toEqual([
      'adapters/common', 'adapters/telegram',
    ])
    expect(missing.blocked).toBe(true)
    expect(evaluateChangePolicy(files, ['allow-missing-tests']).blocked).toBe(false)
    expect(evaluateChangePolicy([...files, 'adapters/common/chat-runtime.test.ts', 'adapters/telegram/__tests__/commands.test.ts']).blocked).toBe(false)
  })

  test.each([
    'desktop/index-html.test.ts', 'desktop/icon-assets.test.ts', 'desktop/vite-config.test.ts',
    'desktop/gallery.html', 'desktop/bunfig.toml', 'desktop/eslint.config.js', 'desktop/public/site.webmanifest',
  ])('selects the renderer suite for %s', file => {
    expect(evaluateChangePolicy([file]).checks).toMatchObject({ desktop: true, desktopNative: false })
  })

  test.each(['desktop/build/entitlements.mac.plist', 'desktop/build/entitlements.mac.inherit.plist'])(
    'runs the microphone, packaging and release checks for %s', file => {
      expect(evaluateChangePolicy([file]).checks).toMatchObject({ desktop: true, desktopNative: true, policy: true })
    },
  )

  test.each([
    'bunfig.toml', 'preload.ts', 'test-preload.ts', 'tsconfig.json', 'fixtures/e8c7b0.json',
    'stubs/color-diff-napi.ts', 'runtime/win_helper.py', 'runtime/win_cursor_badge.py',
  ])('executes the affected root checks for %s', file => {
    expect(evaluateChangePolicy([file]).checks).toMatchObject({ server: true, policy: true })
  })

  test.each([
    '.github/signpath/windows-installer.xml', 'release-please-config.json', '.release-please-manifest.json',
    'DESIGN.md', '.agents/skills/release-announcement/SKILL.md',
  ])('routes governance and packaging inputs through the policy suite: %s', file => {
    expect(evaluateChangePolicy([file]).checks.policy).toBe(true)
  })

  test('routes every root test to the server and coverage runners', () => {
    for (const file of readdirSync('tests').filter(name => name.endsWith('.test.ts'))) {
      const plan = evaluateChangePolicy([`tests/${file}`])
      expect(plan.areas).toContain('server')
      expect(plan.checks).toMatchObject({ server: true, coverage: true })
    }
  })

  test('allows production changes when matching tests are included', () => {
    const result = evaluateChangePolicy([
      'desktop/src/pages/Settings.tsx',
      'desktop/src/pages/Settings.test.tsx',
    ])

    expect(result.blocked).toBe(false)
    expect(result.missingTestSignals).toEqual([])
  })

  test('routes Electron and packaging changes to the native lane', () => {
    const result = evaluateChangePolicy([
      'desktop/electron/main.ts',
      'desktop/electron/main.test.ts',
    ])

    expect(result.checks.desktop).toBe(false)
    expect(result.checks.desktopNative).toBe(true)
  })

  test.each([
    'native/cu-helper/Sources/cu-helper/VirtualCursor.swift',
    'native/cu-helper/Tests/CuHelperTests/VirtualCursorResourceTests.swift',
    'native/cu-helper/Sources/cu-helper/Resources/LensSequence/frame_000.png',
    'native/cu-helper/Package.swift',
    'native/cu-helper/build.sh',
  ])('requires the native and macOS Swift jobs for a standalone change to %s', file => {
    const result = evaluateChangePolicy([file])
    expect(result.areas).toEqual(['desktop'])
    expect(result.checks.desktopNative).toBe(true)
    expect(result.checks.desktop).toBe(false)
    expect(result.blocked).toBe(false)
  })

  test('routes provider runtime changes to the offline provider contract', () => {
    const result = evaluateChangePolicy([
      'src/server/services/providerRuntimeEnv.ts',
      'src/server/__tests__/provider-runtime-env.test.ts',
    ])

    expect(result.checks.server).toBe(true)
    expect(result.checks.providerContract).toBe(true)
    expect(result.checks.chatContract).toBe(false)
  })

  test.each([
    'src/server/services/echoFlowSiHubOAuthConfig.ts',
    'src/server/services/echoFlowSiHubOAuthService.ts',
    'src/server/services/conversationService.providerCredentials.test.ts',
    'scripts/pr/run-provider-contract-tests.ts',
    'src/server/api/echoflowsihub-app-oauth.ts',
    'src/server/__tests__/echoflowsihub-app-oauth.test.ts',
    'src/server/__tests__/fixtures/echoflowsihub-oauth-app.json',
    'desktop/electron/services/echoFlowSiHubLogin.ts',
    'site/cloud-functions/oauth/[action].js',
    'site/middleware.js',
  ])('runs the dedicated OAuth contract for %s even without a dependency graph', file => {
    expect(evaluateChangePolicy([file]).checks.providerContract).toBe(true)
  })

  test.each(Object.keys(contractSuites.provider))('routes registered provider suite %s without the import graph', file => {
    expect(evaluateChangePolicy([file]).checks.providerContract).toBe(true)
  })

  test.each([
    'src/server/api/echoflow.ts',
    'src/server/services/echoFlowMainFreeService.ts',
  ])('routes main station setup in %s to the provider contract without an import graph', file => {
    expect(evaluateChangePolicy([file]).checks.providerContract).toBe(true)
  })

  test('routes changes to the contract runners even without an import graph', () => {
    expect(evaluateChangePolicy(['scripts/pr/run-chat-contract-tests.ts']).checks.chatContract).toBe(true)
    const shared = evaluateChangePolicy(['scripts/pr/contract-tests.ts'])
    expect(shared.checks).toMatchObject({ providerContract: true, chatContract: true, policy: true })
  })

  test.each([
    'src/server/services/echoFlowSiHubOAuthService.ts',
    'src/server/services/echoFlowSiHubOAuthConfig.ts',
    'src/server/api/echoflowsihub-app-oauth.ts',
  ])('requires a relevant regression for %s', source => {
    for (const extra of ['src/server/__tests__/teams.test.ts', 'src/server/__tests__/fixtures/echoflowsihub-oauth-app.json']) {
      const result = evaluateChangePolicy([source, extra])
      expect(result.blocked).toBe(true)
      expect(result.requiredApprovalLabels).toContain('allow-missing-tests')
      expect(result.missingTestSignals.join(' ')).toContain('echoflowsihub-app-oauth.test.ts')
      expect(result.checks.providerContract).toBe(true)
    }
    const regression = 'src/server/__tests__/echoflowsihub-app-oauth.test.ts'
    expect(evaluateChangePolicy([source, regression]).blocked).toBe(false)
    expect(evaluateChangePolicy([source, source.replace(/\.ts$/, '.test.ts')]).blocked).toBe(false)
    expect(evaluateChangePolicy([source], ['allow-missing-tests']).blocked).toBe(false)
    expect(evaluateChangePolicy(['src/server/__tests__/teams.test.ts'], [], [source]).missingTestSignals).toEqual([])
  })

  test('a bound conversation regression can cover grant handling but not registration changes', () => {
    const testFile = 'src/server/services/conversationService.providerCredentials.test.ts'
    expect(evaluateChangePolicy(['src/server/services/echoFlowSiHubOAuthService.ts', testFile]).blocked).toBe(false)
    expect(evaluateChangePolicy(['src/server/services/echoFlowSiHubOAuthConfig.ts', testFile]).blocked).toBe(true)
  })

  test('routes persistence and policy changes to their dedicated checks', () => {
    const result = evaluateChangePolicy([
      'desktop/src/lib/persistenceMigrations.ts',
      'desktop/src/lib/persistenceMigrations.test.ts',
      '.github/workflows/pr-quality.yml',
    ])

    expect(result.checks.desktop).toBe(true)
    expect(result.checks.persistence).toBe(true)
    expect(result.checks.policy).toBe(true)
  })

  test.each([
    '.github/workflows/pr-quality.yml',
    'package.json',
    'bun.lock',
  ])('selects adapter checks for their shared inputs in %s', file => {
    expect(evaluateChangePolicy([file]).checks.adapters).toBe(true)
  })

  test('routes desktop UI preference schema changes to the persistence check', () => {
    const result = evaluateChangePolicy([
      'src/server/services/desktopUiPreferencesService.ts',
      'src/server/__tests__/desktop-ui-preferences.test.ts',
    ])

    expect(result.checks.server).toBe(true)
    expect(result.checks.persistence).toBe(true)
  })

  test('routes every source root the dead-import check owns to the policy lane', () => {
    // scripts/pr/dead-imports.test.ts reads these roots rather than importing them,
    // so the import graph cannot pull the policy lane in. Without the prefixes the
    // check exists and never runs on the diffs it was written for.
    expect(evaluateChangePolicy(['src/server/ws/handler.ts']).checks.policy).toBe(true)
    expect(evaluateChangePolicy(['src/utils/attachments.ts']).checks.policy).toBe(true)
    expect(evaluateChangePolicy(['adapters/feishu/index.ts']).checks.policy).toBe(true)
    expect(evaluateChangePolicy(['scripts/perf/local-index-benchmark.ts']).checks.policy).toBe(true)
    // Surfaces still route to their own lanes; policy is additive, not a takeover.
    expect(evaluateChangePolicy(['src/server/ws/handler.ts']).checks.server).toBe(true)
    expect(evaluateChangePolicy(['adapters/feishu/index.ts']).checks.adapters).toBe(true)
    // desktop/ is checked by its own tsconfig, so it must not select this lane.
    expect(evaluateChangePolicy(['desktop/src/pages/Settings.tsx']).checks.policy).toBe(false)
  })

  test('checks workflow lint configuration in the policy lane alone', () => {
    const { checks } = evaluateChangePolicy(['.github/actionlint.yaml'])
    expect(Object.entries(checks).filter(([, enabled]) => enabled)).toEqual([['policy', true]])
  })

  test('keeps quality ownership and contributor contracts on the policy lane', () => {
    const result = evaluateChangePolicy([
      '.github/CODEOWNERS',
      '.github/copilot-instructions.md',
      'docs/internals/contributing.md',
    ])

    expect(result.checks.policy).toBe(true)
    expect(result.checks.docs).toBe(true)
  })

  test('routes root and nested agent guidance only to the policy lane', () => {
    const result = evaluateChangePolicy([
      'AGENTS.md',
      '.github/AGENTS.md',
      'src/AGENTS.md',
      'desktop/AGENTS.md',
      'adapters/AGENTS.md',
      'docs/AGENTS.md',
    ])

    expect(result.areas).toEqual([])
    expect(result.checks.policy).toBe(true)
    expect(result.checks.desktop).toBe(false)
    expect(result.checks.server).toBe(false)
    expect(result.checks.adapters).toBe(false)
    expect(result.checks.docs).toBe(false)
    expect(result.checks.coverage).toBe(false)
  })

  test('does not require a test file for non-executable desktop assets', () => {
    const result = evaluateChangePolicy([
      'desktop/src/styles/chat.css',
      'desktop/src/assets/logo.svg',
    ])

    expect(result.blocked).toBe(false)
    expect(result.missingTestSignals).toEqual([])
    expect(result.checks.desktop).toBe(true)
    expect(result.checks.coverage).toBe(false)
  })

  test('covers root runtime code outside src/server with tests and coverage', () => {
    const missing = evaluateChangePolicy(['src/services/api/client.ts'])
    expect(missing.checks.server).toBe(true)
    expect(missing.checks.providerContract).toBe(true)
    expect(missing.checks.coverage).toBe(true)
    expect(missing.missingTestSignals).toContain('Root runtime product files changed without a matching root runtime test file in the PR.')

    const covered = evaluateChangePolicy([
      'src/services/api/client.ts',
      'src/services/api/client.test.ts',
    ])
    expect(covered.blocked).toBe(false)
    expect(covered.missingTestSignals).toEqual([])
  })

  test('accepts root runtime regression tests across service and utility seams', () => {
    const result = evaluateChangePolicy(
      [
        'src/utils/messages.ts',
        'src/services/api/streamRetry.test.ts',
      ],
      ['allow-cli-core-change'],
    )

    expect(result.missingTestSignals).toEqual([])
    expect(result.blocked).toBe(false)
  })

  test('blocks coverage baseline and threshold changes without maintainer override', () => {
    const result = evaluateChangePolicy([
      'scripts/quality-gate/coverage-baseline.json',
      'scripts/quality-gate/coverage-thresholds.json',
    ])

    expect(result.blocked).toBe(true)
    expect(result.coveragePolicyFiles).toEqual([
      'scripts/quality-gate/coverage-baseline.json',
      'scripts/quality-gate/coverage-thresholds.json',
    ])
    expect(result.blockingReasons).toContain('Coverage baseline or threshold changes require the allow-coverage-baseline-change label and maintainer approval.')
  })

  test('allows coverage baseline changes with maintainer override', () => {
    const result = evaluateChangePolicy(
      ['scripts/quality-gate/coverage-baseline.json'],
      ['allow-coverage-baseline-change'],
    )

    expect(result.blocked).toBe(false)
  })

  test('normalizes relative and windows-style paths before classification', () => {
    const result = evaluateChangePolicy([
      './desktop\\src\\pages\\Settings.tsx',
      './desktop\\src\\pages\\Settings.test.tsx',
      './scripts\\quality-gate\\coverage.ts',
    ])

    expect(result.files).toContain('desktop/src/pages/Settings.tsx')
    expect(result.files).toContain('scripts/quality-gate/coverage.ts')
    expect(result.areas).toContain('desktop')
    expect(result.checks.coverage).toBe(true)
    expect(result.blocked).toBe(false)
  })

  test.each([
    { event: 'pull_request', labels: '', warn: true },
    { event: 'pull_request', labels: 'allow-missing-tests', warn: false },
    { event: 'push', labels: '', warn: false },
  ])('plan-only flags missing approval early without preventing product jobs: %j', async ({ event, labels, warn }) => {
    const dir = mkdtempSync(join(tmpdir(), 'change-policy-plan-'))
    try {
      const filesPath = join(dir, 'files.txt')
      const labelsPath = join(dir, 'labels.txt')
      const outputPath = join(dir, 'github-output.txt')
      mkdirSync(join(dir, 'desktop/src/pages'), { recursive: true })
      writeFileSync(join(dir, 'desktop/src/pages/Settings.tsx'), 'export const Settings = () => null')
      writeFileSync(filesPath, 'desktop/src/pages/Settings.tsx\n')
      writeFileSync(labelsPath, labels)

      const proc = Bun.spawn([
        'bun',
        'run',
        join(import.meta.dir, 'change-policy.ts'),
        '--files',
        filesPath,
        '--labels-file',
        labelsPath,
        '--plan-only',
      ], {
        cwd: dir,
        env: createSandboxedTestEnvironment(join(dir, 'home'), {
          GITHUB_OUTPUT: outputPath, GITHUB_EVENT_NAME: event, GITHUB_ACTIONS: 'true',
        }),
        stdout: 'pipe',
        stderr: 'pipe',
      })

      const stdout = await new Response(proc.stdout).text()
      expect(await proc.exited).toBe(0)
      const annotations = stdout.split('\n').filter(line => line.startsWith('::warning'))
      expect(annotations).toHaveLength(warn ? 1 : 0)
      if (warn) expect(annotations[0]).toContain('allow-missing-tests')
      const outputs = readFileSync(outputPath, 'utf8')
      expect(outputs).toContain(`blocked=${!labels}`)
      expect(outputs).toContain('required_approval_labels=["allow-missing-tests"]')
      expect(outputs).toContain('desktop_checks=true')
      expect(outputs).toContain('desktop_native_checks=false')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('agent guidance check selection', () => {
  test.each([
    'desktop/src/components/chat/ChatInput',
    'desktop/electron/services',
    'desktop/scripts',
    'desktop/src-tauri/resources',
    'desktop/resources',
    'native/agent-desktop/src',
    'src/server/ws',
    'src/server/config/provider',
    'src/server/services/localIndex',
    'adapters/common',
    'harness/src',
    'scripts/quality-gate/mock-llm',
    'scripts/quality-gate/coverage',
  ].flatMap(directory => ['AGENTS.md', 'AGENTS.override.md'].map(name => `${directory}/${name}`)))(
    'keeps instruction-only changes on the policy lane: %s', file => {
      const result = evaluateChangePolicy([file])
      expect(Object.keys(result.checks).filter(check => result.checks[check as keyof typeof result.checks])).toEqual(['policy'])
      expect(result.areas).toEqual([])
      expect(result.blocked).toBe(false)
      expect(result.missingTestSignals).toEqual([])
    },
  )

  test.each([
    { sources: ['desktop/src/pages/Settings.tsx', 'desktop/src/pages/Settings.test.tsx'] },
    { sources: ['desktop/electron/main.ts', 'desktop/electron/main.test.ts'] },
    { sources: ['native/cu-helper/Sources/cu-helper/VirtualCursor.swift'] },
    { sources: ['site/cloud-functions/oauth/[action].js'] },
  ])('preserves real source checks beside guidance: %j', ({ sources }) => {
    for (const name of ['AGENTS.md', 'AGENTS.override.md']) {
      const instructions = [
        `desktop/src/components/chat/ChatInput/${name}`,
        `desktop/electron/services/${name}`,
        `native/agent-desktop/src/${name}`,
      ]
      const baseline = evaluateChangePolicy([...sources])
      const result = evaluateChangePolicy([...sources, ...instructions])
      expect(result.checks).toEqual({ ...baseline.checks, policy: true })
      expect(result.areas).toEqual(baseline.areas)
      expect(result.missingTestSignals).toEqual(baseline.missingTestSignals)
      expect(result.blocked).toBe(baseline.blocked)
    }
  })

  test('preserves importer widening beside guidance', () => {
    const result = evaluateChangePolicy(
      ['src/shared/modelReasoning.ts', 'src/shared/modelReasoning.test.ts', 'desktop/electron/AGENTS.override.md'],
      [],
      ['desktop/src/lib/runtimeSelection.ts', 'desktop/electron/services/sidecarManager.ts'],
    )
    expect(result.checks).toMatchObject({ desktop: true, desktopNative: true, policy: true })
    expect(result.areas).toEqual([])
    expect(result.blocked).toBe(false)
  })

  test('preserves graph failure fallback for instruction-only changes', () => {
    const result = evaluateChangePolicy(['desktop/src/AGENTS.md'], [], WIDE_NET_FALLBACK_FILES)
    expect(result.checks).toMatchObject({
      desktop: true, mobile: true, server: true, adapters: true, desktopNative: true,
      providerContract: true, chatContract: true, agentFlow: true, agentE2e: true,
      persistence: true, policy: true, docs: false, coverage: false,
    })
    expect(result.areas).toEqual([])
    expect(result.blocked).toBe(false)
  })
})

describe('independent harness check selection', () => {
  test('selects server checks for the native worker and its dependencies', () => {
    const worker = 'harness/src/nativeWorker.js'
    const direct = evaluateChangePolicy([worker])
    expect(direct.checks).toMatchObject({ harness: true, server: true })
    expect(direct.requiredApprovalLabels).toEqual([])

    const files = ['harness/src/boot.js']
    const { dependents } = dependentFilesForChangeSet(process.cwd(), files, { roots: ['harness/src'] })
    expect(dependents).toContain(worker)
    expect(evaluateChangePolicy(files, [], dependents).checks).toMatchObject({ harness: true, server: true, desktopNative: true })
    expect(evaluateChangePolicy(['harness/src/acpClient.js']).checks).toMatchObject({ harness: true, server: false })
  })

  test.each([
    'harness/package.json',
    'harness/package-lock.json',
    'harness/scripts/patch-gaxios.mjs',
    'harness/egress-blocklist.json',
    'harness/profile/native/package.json',
    'harness/profile/native/cordis.patch.yml',
    'harness/bundles/egress-guard/package.json',
    'harness/bundles/egress-guard/cordis.patch.yml',
    'harness/bundles/egress-guard/src/index.js',
  ])('selects server and harness checks for native worker runtime input %s', file => {
    const result = evaluateChangePolicy([file])
    expect(result.checks).toMatchObject({ harness: true, server: true, desktopNative: true })
    expect(result.requiredApprovalLabels).toEqual([])
  })

  test.each([
    'harness/profile/package.json',
    'harness/profile/cordis.patch.yml',
    'harness/bundles/egress-guard/README.md',
  ])('keeps %s outside the native worker server checks', file => {
    expect(evaluateChangePolicy([file]).checks).toMatchObject({ harness: true, server: false })
  })

  test.each([
    'harness/src/boot.js',
    'harness/test/boot.test.ts',
    'harness/profile/package.json',
    'harness/bundles/egress-guard/src/index.js',
    'harness/package.json',
    'harness/package-lock.json',
    'scripts/harness-audit.js',
    'scripts/harness-audit.test.ts',
    'package.json',
    'bun.lock',
    '.github/workflows/pr-quality.yml',
    '.github/workflows/nightly-quality.yml',
  ])('selects the harness suite and required audit for %s', file => {
    expect(evaluateChangePolicy([file]).checks).toMatchObject({ harness: true })
  })

  test.each([
    { files: [] },
    { files: ['docs/guide/install.md'] },
    { files: ['desktop/src/pages/Settings.test.tsx'] },
  ])('does not select the harness for unrelated changes %j', ({ files }) => {
    expect(evaluateChangePolicy([...files]).checks).toMatchObject({ harness: false })
  })

  test('selects harness importers of shared code without widening areas or blocking rules', () => {
    const root = mkdtempSync(join(tmpdir(), 'harness-impact-'))
    try {
      mkdirSync(join(root, 'src'))
      mkdirSync(join(root, 'harness/src'), { recursive: true })
      writeFileSync(join(root, 'src/shared.ts'), 'export const value = 1\n')
      writeFileSync(join(root, 'harness/src/host.js'), "import { value } from '../../src/shared.js'\n")
      const files = ['src/shared.ts', 'src/shared.test.ts']
      const resolution = dependentFilesForChangeSet(root, files)
      expect(resolution.degraded).toBe(false)
      expect(resolution.dependents).toContain('harness/src/host.js')
      const result = evaluateChangePolicy(files, [], resolution.dependents)
      expect(result.checks).toMatchObject({ harness: true })
      expect(result.areas).toEqual([])
      expect(result.blocked).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('includes the harness in the module graph failure wide net', () => {
    expect(evaluateChangePolicy(['docs/guide/install.md'], [], WIDE_NET_FALLBACK_FILES).checks)
      .toMatchObject({ harness: true })
  })

  test.each([
    { file: 'harness/package-lock.json', selected: 'true', mobileSmoke: false },
    { file: 'docs/guide/install.md', selected: 'false', mobileSmoke: false },
    { file: 'scripts/build-mobile-runtime.ts', selected: 'false', mobileSmoke: true },
    { file: 'patches/gaxios-types-7.1.4.patch', selected: 'false', mobileSmoke: true },
    { file: 'adapters/patches/baileys-core-types-0.6.1.patch', selected: 'false', mobileSmoke: true },
  ])('publishes the explicit harness selection to workflow outputs and the mobile runtime step: %j', scenario => {
    const root = mkdtempSync(join(tmpdir(), 'harness-policy-output-'))
    try {
      const output = join(root, 'outputs.txt')
      const files = join(root, 'files.nul')
      writeFileSync(files, `${scenario.file}\0`)
      const proc = Bun.spawnSync([
        process.execPath, '--no-env-file', 'run', 'scripts/pr/change-policy.ts',
        '--files0', files, '--no-dependency-graph', '--plan-only',
      ], {
        cwd: process.cwd(), env: createSandboxedTestEnvironment(join(root, 'home'), { GITHUB_OUTPUT: output }),
        stdout: 'pipe', stderr: 'pipe',
      })
      expect(proc.exitCode, new TextDecoder().decode(proc.stderr)).toBe(0)
      const outputs = readFileSync(output, 'utf8').split('\n')
      expect(outputs).toContain(`harness_checks=${scenario.selected}`)
      expect(outputs).toContain(`mobile_runtime_smoke=${scenario.mobileSmoke}`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('change-policy NUL-delimited Git paths', () => {
  test.each(['src/utils/quote"scope.ts', 'src/utils/tab\tscope.ts', 'src/utils/line\nscope.ts'])(
    'keeps %j intact and enforces its selected checks', async file => {
      const dir = mkdtempSync(join(tmpdir(), 'change-policy-nul-'))
      try {
        const filesPath = join(dir, 'files.nul')
        const outputPath = join(dir, 'github-output.txt')
        writeFileSync(filesPath, `${file}\0`)
        const proc = Bun.spawn([
          process.execPath, '--no-env-file', 'run', 'scripts/pr/change-policy.ts',
          '--files0', filesPath, '--no-dependency-graph',
        ], {
          cwd: process.cwd(), env: createSandboxedTestEnvironment(join(dir, 'home'), { GITHUB_OUTPUT: outputPath }),
          stdout: 'pipe', stderr: 'pipe',
        })
        const stdout = await new Response(proc.stdout).text()
        const stderr = await new Response(proc.stderr).text()
        expect(await proc.exited, stderr).toBe(1)
        expect(stdout).toContain(file)
        const outputs = readFileSync(outputPath, 'utf8')
        for (const check of ['server', 'agent_e2e', 'coverage']) {
          expect(outputs).toContain(`${check}_checks=true`)
        }
        expect(outputs).toContain('blocked=true')
        expect(outputs).toContain('CLI core changes require')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  test.each(['src/utils/truncated.ts', 'src/utils/trailing.ts \0', 'src/utils/literal\\name.ts\0', '\0'])(
    'fails closed for malformed or lossy Git path input %j', async input => {
      const dir = mkdtempSync(join(tmpdir(), 'change-policy-invalid-nul-'))
      try {
        const filesPath = join(dir, 'files.nul')
        const outputPath = join(dir, 'github-output.txt')
        writeFileSync(filesPath, input)
        const proc = Bun.spawn([
          process.execPath, '--no-env-file', 'run', 'scripts/pr/change-policy.ts',
          '--files0', filesPath, '--no-dependency-graph', '--plan-only',
        ], {
          cwd: process.cwd(), env: createSandboxedTestEnvironment(join(dir, 'home'), { GITHUB_OUTPUT: outputPath }),
          stdout: 'pipe', stderr: 'pipe',
        })
        const stderr = await new Response(proc.stderr).text()
        expect(await proc.exited, stderr).not.toBe(0)
        expect(stderr).toContain('Invalid NUL-delimited Git paths')
        expect(() => readFileSync(outputPath)).toThrow()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})

describe('change-policy CLI owner exemption', () => {
  test('publishes the CODEOWNER exemption from the author and base CODEOWNERS files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'change-policy-owner-'))
    try {
      // Exercise the real dependency walk for both authors on the same small project.
      mkdirSync(join(dir, 'src/utils/__tests__'), { recursive: true })
      mkdirSync(join(dir, 'desktop/src'), { recursive: true })
      writeFileSync(join(dir, 'src/utils/context.ts'), 'export const context = {}')
      writeFileSync(join(dir, 'src/utils/__tests__/context.test.ts'), "import '../context'")
      writeFileSync(join(dir, 'desktop/src/client.ts'), "import '../../src/utils/context'")
      writeFileSync(join(dir, 'files.txt'), 'src/utils/context.ts\nsrc/utils/__tests__/context.test.ts\n')
      writeFileSync(join(dir, 'labels.txt'), '')
      writeFileSync(join(dir, 'CODEOWNERS'), '/src/utils/ @NanmiCoder\n')
      const run = async (author: string) => {
        const outputPath = join(dir, `github-output-${author}.txt`)
        writeFileSync(join(dir, 'author.txt'), `${author}\n`)
        const proc = Bun.spawn([
          process.execPath, '--no-env-file', 'run', join(import.meta.dir, 'change-policy.ts'),
          '--files', join(dir, 'files.txt'),
          '--labels-file', join(dir, 'labels.txt'),
          '--author-file', join(dir, 'author.txt'),
          '--codeowners-file', join(dir, 'CODEOWNERS'),
          '--plan-only',
        ], {
          cwd: dir, env: createSandboxedTestEnvironment(join(dir, 'home'), { GITHUB_OUTPUT: outputPath }),
          stdout: 'ignore', stderr: 'pipe',
        })
        const stderr = await new Response(proc.stderr).text()
        expect(await proc.exited, stderr).toBe(0)
        const output = readFileSync(outputPath, 'utf8')
        expect(output).toContain('"desktop":"importer"')
        return output
      }

      const owner = await run('NanmiCoder')
      expect(owner).toContain('blocked=false')
      expect(owner).toContain('required_approval_labels=[]')
      expect(owner).toContain('cli_core_override=codeowner-author')
      const outsider = await run('someone-else')
      expect(outsider).toContain('blocked=true')
      expect(outsider).toContain('cli_core_override=\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('evaluateChangePolicy dependent-file widening', () => {
  // The first full graph reads every source file, including on a cold filesystem.
  test('follows the shared Node version check into both bundled server launchers', () => {
    const files = ['harness/src/nodeFloor.js']
    const { dependents, degraded } = dependentFilesForChangeSet(process.cwd(), files)
    expect(degraded).toBe(false)
    expect(dependents).toContain('desktop/sidecars/agentmates-sidecar.ts')
    expect(dependents).toContain('scripts/mobile-runtime.ts')

    const result = evaluateChangePolicy(files, [], dependents)
    expect(result.checks).toMatchObject({ harness: true, server: true, desktopNative: true, mobile: true })
    expect(result.areas).toEqual([])
    expect(result.requiredApprovalLabels).toEqual([])
  }, 20_000)

  test('routes sidecar Vitest files and the launcher to desktop checks while recovery stays on Bun', () => {
    const files = ['desktop/sidecars/launcherRouting.ts']
    const { dependents, degraded } = dependentFilesForChangeSet(process.cwd(), files, { roots: ['desktop/sidecars'] })
    expect(degraded).toBe(false)
    expect(dependents).toContain('desktop/sidecars/launcherRouting.test.ts')
    expect(evaluateChangePolicy(files, [], dependents).checks).toMatchObject({ desktop: true, desktopNative: true })
    expect(evaluateChangePolicy(['desktop/sidecars/agentmates-sidecar.ts']).checks)
      .toMatchObject({ desktop: true, desktopNative: true })
    expect(evaluateChangePolicy(['desktop/sidecars/installerStorageRecovery.test.ts']).checks)
      .toMatchObject({ desktop: false, desktopNative: true, persistence: true })
  })

  test('keeps desktop sidecars and mobile runtime scripts independently selectable', () => {
    expect(evaluateChangePolicy(['desktop/sidecars/installerStorageRecoveryMain.ts']).checks)
      .toMatchObject({ desktopNative: true, persistence: true, mobile: false })
    for (const file of [
      'scripts/mobile-runtime.ts',
      'scripts/build-mobile-runtime.ts',
    ]) {
      expect(evaluateChangePolicy([file]).checks, file).toMatchObject({ mobile: true, policy: true, desktopNative: false })
    }
    expect(evaluateChangePolicy(['harness/src/acpClient.js']).checks)
      .toMatchObject({ harness: true, desktopNative: false, mobile: false })
  })

  test.each([
    'scripts/mobile-runtime.ts',
    'scripts/build-mobile-runtime.ts',
    'scripts/whatsapp-runtime.ts',
    'scripts/quality-gate/compiled-cli-zip.ts',
    'scripts/whatsapp-runtime.ts',
    'scripts/quality-gate/mock-llm/mobileRuntimeSmoke.ts',
    'scripts/quality-gate/mock-llm/mobileRuntime.ts',
    'scripts/quality-gate/mock-llm/mobileScenario.ts',
    'mobile/plugins/localRuntimeArtifact.js',
    'desktop/sidecars/launcherRouting.ts',
    'adapters/package.json',
    'adapters/bun.lock',
    'package.json',
    'bun.lock',
  ])('exercises the compiled mobile runtime for %s', file => {
    const plan = buildChangePlan([file], [], { dependencyGraph: false })
    expect(plan.result.checks.mobile).toBe(true)
    expect(plan.mobileRuntimeSmoke).toBe(true)
  })

  test.each([
    'src/cli/remoteIO.ts',
    'src/utils/desktopBundledCli.ts',
    'mobile/src/core/localRuntime.ts',
  ])('runs the compiled mobile runtime for production imports of %s', file => {
    const plan = buildChangePlan([file], [])
    expect(plan.dependency.degraded).toBe(false)
    expect(plan.result.checks.mobile).toBe(true)
    expect(plan.mobileRuntimeSmoke).toBe(true)
  })

  test('keeps ordinary UI changes and unrelated smoke dependencies off the compiled runtime step', () => {
    for (const file of ['mobile/src/app/index.tsx', 'scripts/quality-gate/mock-llm/server.ts', 'scripts/pr/dead-imports.ts']) {
      const plan = buildChangePlan([file], [], { dependencyGraph: false })
      expect(plan.mobileRuntimeSmoke, file).toBe(false)
      expect(plan.result.checks.desktopNative, file).toBe(false)
    }
  })

  test.each([
    'scripts/quality-gate/compiled-cli-zip.ts',
    'scripts/whatsapp-runtime.ts',
  ])('checks both compiled CLIs when shared packaging changes: %s', file => {
    const result = evaluateChangePolicy([file])
    expect(result.checks).toMatchObject({ desktopNative: true, mobile: true, policy: true })
    if (file === 'scripts/whatsapp-runtime.ts') expect(result.checks.adapters).toBe(true)
  })

  test('keeps shared mock infrastructure outside the mobile smoke script selection', () => {
    const smoke = 'scripts/quality-gate/mock-llm/mobileRuntimeSmoke.ts'
    expect(evaluateChangePolicy([smoke]).checks).toMatchObject({ mobile: true, policy: true, agentE2e: true })
    const shared = evaluateChangePolicy(['scripts/quality-gate/mock-llm/server.ts'], [], [smoke])
    expect(shared.checks).toMatchObject({ mobile: false, policy: true, agentE2e: true })
  })

  test('selects the desktop lane when a root change is imported by desktop code', () => {
    const pathOnly = evaluateChangePolicy(['src/shared/modelReasoning.ts'])
    const withDependents = evaluateChangePolicy(
      ['src/shared/modelReasoning.ts'],
      [],
      ['desktop/src/lib/runtimeSelection.ts'],
    )

    expect(pathOnly.checks.desktop).toBe(false)
    expect(withDependents.checks.desktop).toBe(true)
  })

  test('selects the native lane when a desktop change is imported by the Electron host', () => {
    const pathOnly = evaluateChangePolicy(['desktop/src/lib/browserSafePort.ts'])
    const withDependents = evaluateChangePolicy(
      ['desktop/src/lib/browserSafePort.ts'],
      [],
      ['desktop/electron/services/sidecarManager.ts'],
    )

    expect(pathOnly.checks.desktopNative).toBe(false)
    expect(withDependents.checks.desktopNative).toBe(true)
  })

  test('selects the adapter lane when a root change is imported by an adapter', () => {
    const withDependents = evaluateChangePolicy(
      ['src/utils/shared.ts'],
      [],
      ['adapters/telegram/bot.ts'],
    )

    expect(evaluateChangePolicy(['src/utils/shared.ts']).checks.adapters).toBe(false)
    expect(withDependents.checks.adapters).toBe(true)
  })

  test('keeps areas, labels, and the missing-test block scoped to the actual diff', () => {
    const result = evaluateChangePolicy(
      ['src/shared/modelReasoning.ts', 'src/shared/modelReasoning.test.ts'],
      [],
      ['desktop/src/lib/runtimeSelection.ts', 'desktop/src/stores/chatStore.ts'],
    )

    // A hub edit must not demand desktop tests for files the author never touched.
    expect(result.areas).toEqual([])
    expect(result.missingTestSignals).toEqual([])
    expect(result.blocked).toBe(false)
    expect(result.files).toEqual(['src/shared/modelReasoning.test.ts', 'src/shared/modelReasoning.ts'])
    expect(result.checks.desktop).toBe(true)
  })

  test('does not let a dependent file trigger the CLI core block', () => {
    const result = evaluateChangePolicy(
      ['src/server/services/providerService.ts', 'src/server/__tests__/provider.test.ts'],
      [],
      ['src/commands/help.ts', 'src/tools/BashTool/index.ts'],
    )

    expect(result.cliCoreFiles).toEqual([])
    expect(result.blocked).toBe(false)
  })

  test('does not widen docs or coverage lanes', () => {
    const result = evaluateChangePolicy(
      ['src/server/services/providerService.ts', 'src/server/__tests__/provider.test.ts'],
      [],
      ['docs/internals/contributing.md', 'scripts/pr/check-pr.ts', 'desktop/src/pages/Settings.tsx'],
    )

    expect(result.checks.docs).toBe(false)
    // Coverage still reflects the diff, which already contains executable sources.
    expect(result.checks.coverage).toBe(true)
  })

  test('does not widen the policy lane', () => {
    // Split out of the case above once `src/` became a policy prefix: that fixture
    // selects the lane through its own changed files now, so it can no longer show
    // what this asserts — a dependent the import graph added must never select it.
    const result = evaluateChangePolicy(
      ['desktop/src/pages/Settings.tsx'],
      [],
      ['scripts/pr/check-pr.ts', 'src/utils/attachments.ts', 'adapters/feishu/index.ts'],
    )

    expect(result.checks.policy).toBe(false)
  })

  test('selects the agent flow for protocol clients the import graph cannot reach', () => {
    // Regression for d14154379 -> 4626dbef4: adapters/common/http-client.ts hardcoded
    // permissionMode:'default' on POST /api/sessions, short-circuiting the server's
    // global fallback for every IM-created session. Adapters reach the server over
    // the wire, so no dependency graph links them; the coupling has to be declared.
    const adapterHttp = evaluateChangePolicy([
      'adapters/common/http-client.ts',
      'adapters/common/__tests__/http-client.test.ts',
    ])
    expect(adapterHttp.checks.agentFlow).toBe(true)

    const adapterWs = evaluateChangePolicy([
      'adapters/common/ws-bridge.ts',
      'adapters/common/__tests__/ws-bridge.test.ts',
    ])
    expect(adapterWs.checks.agentFlow).toBe(true)

    // An unrelated adapter still stays out of the agent flow lane.
    expect(evaluateChangePolicy([
      'adapters/telegram/formatting.ts',
      'adapters/telegram/__tests__/formatting.test.ts',
    ]).checks.agentFlow).toBe(false)
  })

  test('selects the mock-LLM agent lane for any runtime source change', () => {
    // The lane runs the real CLI agent loop, so a change anywhere in the runtime can
    // break it — not only the server/WebSocket paths the mock-CLI lane watches.
    const toolChange = evaluateChangePolicy(['src/tools/BashTool/BashTool.tsx', 'src/tools/BashTool/BashTool.test.ts'])
    expect(toolChange.checks.agentE2e).toBe(true)
    expect(toolChange.checks.agentFlow).toBe(false)

    for (const harness of [
      'scripts/quality-gate/mock-llm/scriptedModel.ts',
      'scripts/quality-gate/replay/replayServer.ts',
      'scripts/quality-gate/replay/cassettes/replay-multi-tool.json',
      'scripts/quality-gate/agent-flow/live.ts',
      'scripts/quality-gate/sandbox.ts',
      'bun.lock',
    ]) {
      expect(evaluateChangePolicy([harness]).checks.agentE2e, harness).toBe(true)
    }

    // Desktop-only, docs-only, and agent instruction edits stay out of it.
    expect(evaluateChangePolicy(['desktop/src/pages/Settings.tsx', 'desktop/src/pages/Settings.test.tsx']).checks.agentE2e).toBe(false)
    expect(evaluateChangePolicy(['docs/guide/install.md']).checks.agentE2e).toBe(false)
    expect(evaluateChangePolicy(['src/AGENTS.md']).checks.agentE2e).toBe(false)
  })

  test('ignores dependents that are already part of the diff', () => {
    const result = evaluateChangePolicy(
      ['desktop/src/lib/a.ts', 'desktop/src/lib/a.test.ts'],
      [],
      ['desktop/src/lib/a.ts', './desktop/src/lib/a.ts', ''],
    )

    expect(result.checks.desktop).toBe(true)
    expect(result.checks.desktopNative).toBe(false)
  })
})

describe('candidate regression discovery', () => {
  const service = 'src/server/services/sessionService.ts'
  const regression = 'src/server/services/sessionService.archivePagination.test.ts'
  const candidate = { verifyTestFiles: true }

  test.each([
    { extra: [] },
    { extra: ['src/server/__tests__/helpers/offlineFetch.ts'] },
    { extra: ['src/server/__tests__/fixtures/mock-sdk-cli.ts'] },
    { extra: ['src/server/services/deleted.test.ts'] },
    { extra: ['src/server/services/old.test.ts', 'src/server/__tests__/helpers/offlineFetch.ts'] },
    { extra: ['src/services/storageMigration.test.ts'] },
  ])('keeps the server requirement for non-runnable or unrelated paths %j', ({ extra }) => {
    const files = [service, ...extra]
    const missing = evaluateChangePolicy(files, [], [], candidate)
    expect(missing.requiredApprovalLabels).toEqual(['allow-missing-tests'])
    expect(missing.missingTestSignals).toEqual(['Server product files changed without a server test file in the PR.'])
    const override = evaluateChangePolicy(files, ['allow-missing-tests'], [], candidate)
    expect(override.blocked).toBe(false)
    expect(override.requiredApprovalLabels).toEqual(missing.requiredApprovalLabels)
    expect(override.missingTestSignals).toEqual(missing.missingTestSignals)
    expect(evaluateChangePolicy([...files, regression], [], [], candidate).blocked).toBe(false)
  })

  test('does not credit quarantined server tests', async () => {
    const { spyOn } = await import('bun:test')
    const quarantine = await import('../quality-gate/quarantine')
    const excluded = spyOn(quarantine, 'quarantinedPathSet').mockReturnValue(new Set([regression]))
    try {
      expect(evaluateChangePolicy([service, regression], [], [], candidate).requiredApprovalLabels).toEqual(['allow-missing-tests'])
    } finally {
      excluded.mockRestore()
    }
  })

  test.each([
    [service, 'src/server/__tests__/session.spec.ts'],
    ['src/services/storageMigration.ts', 'src/services/__tests__/helper.ts'],
    ['desktop/src/stores/tabStore.ts', 'desktop/src/__tests__/helper.ts'],
    ['desktop/src/stores/tabStore.ts', 'desktop/src/artifacts/example.test.tsx'],
    ['desktop/src/stores/tabStore.ts', 'desktop/src/dist/example.test.tsx'],
    ['desktop/src/stores/tabStore.ts', 'desktop/src/build-artifacts/example.test.ts'],
    ['adapters/index.ts', 'adapters/wechat/message.test.ts'],
    ['adapters/feishu/index.ts', 'adapters/feishu/__tests__/fixtures/node-http-client.ts'],
    ['adapters/telegram/index.ts', 'adapters/telegram/__tests__/helper.ts'],
    ['adapters/telegram/index.ts', 'adapters/telegram/node_modules/example.test.ts'],
    ['adapters/telegram/index.ts', 'adapters/wechat/message.spec.ts'],
  ])('does not count %s with an ineligible %s', (source, extra) => {
    expect(evaluateChangePolicy([source, extra]).requiredApprovalLabels).toContain('allow-missing-tests')
  })

  test.each([
    ['desktop/src/stores/tabStore.ts', 'desktop/src/stores/tabStore.spec.tsx'],
    ['adapters/telegram/index.ts', 'adapters/telegram/commands.spec.ts'],
    ['adapters/telegram/index.ts', 'adapters/telegram/commands_test.ts'],
  ])('accepts %s with a runner-specific test %s', (source, regressionFile) => {
    expect(evaluateChangePolicy([source, regressionFile]).blocked).toBe(false)
    expect(evaluateChangePolicy([regressionFile]).blocked).toBe(false)
  })
})

describe('desktop persistence writer selection', () => {
  const store = 'desktop/src/stores/tabStore.ts'
  const regression = 'desktop/src/stores/tabStore.test.ts'

  test.each([
    { files: [store], persistence: true, missing: true },
    { files: [store, regression], persistence: true, missing: false },
    { files: [store, regression, 'desktop/src/lib/tabBehavior.ts'], persistence: true, missing: false },
    { files: ['desktop/src/theme/globals.css'], persistence: false, missing: false },
  ])('reports direct selection and independent regression requirements for %j', async ({ files, persistence, missing }) => {
    const plan = buildChangePlan([...files], [], { dependencyGraph: true, verifyTestFiles: true })
    expect(plan.dependency.degraded).toBe(false)
    expect(plan.result.checks).toMatchObject({ desktop: true, persistence })
    expect(plan.selectedBy.desktop).toBe('path')
    expect(plan.selectedBy.persistence).toBe(persistence ? 'path' : undefined)
    expect(plan.result.requiredApprovalLabels).toEqual(missing ? ['allow-missing-tests'] : [])
    expect(plan.result.missingTestSignals).toHaveLength(missing ? 1 : 0)
  })

  test.each([
    'desktop/src/lib/tabBehavior.ts',
    'desktop/src/lib/legacyPreferenceMigration.ts',
    'desktop/src/lib/workspace/persistence.ts',
    'desktop/src/pages/EmptySession.tsx',
    'desktop/src/stores/openTargetStore.ts',
    'desktop/src/stores/sessionRuntimeStore.ts',
    'desktop/src/stores/tabBehaviorStore.ts',
    'desktop/src/stores/powerSettingsStore.ts',
  ])('selects the upgrade check for the isolated writer %s', file => {
    expect(evaluateChangePolicy([file]).checks.persistence).toBe(true)
  })
})
