import { expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as quarantine from '../quality-gate/quarantine'
import { buildChangePlan, evaluateChangePolicy } from './change-policy'
import { parseGitPaths } from './changed-files'
import { contractSuites, runContractTests } from './contract-tests'
import { localCheckCommands } from './local-checks'

// The scope job also runs the base revision of this file against the candidate.
// Assert only the protections that have previously disappeared during integration.
test.each([
  ['desktop/tsconfig.json', { desktop: true, desktopNative: true }],
  ['desktop/package.json', { policy: true, desktop: true, desktopNative: true }],
  ['desktop/scripts/build-sidecars.ts', { policy: true, desktopNative: true }],
  ['package.json', { policy: true, server: true, adapters: true, desktopNative: true }],
  ['bun.lock', { policy: true, server: true, adapters: true, desktopNative: true }],
  ['patches/react-reconciler-types-0.33.1.patch', { policy: true, server: true }],
  ['scripts/pr/type-diagnostics.ts', { policy: true }],
  ['scripts/pr/type-diagnostics.test.ts', { policy: true }],
  ['desktop/sidecars/launcherRouting.ts', { desktopNative: true }],
  ['desktop/sidecars/voiceWorker.test.ts', { desktop: true, desktopNative: true }],
  ['desktop/build/installer.nsh', { persistence: true }],
  ['desktop/scripts/windows-installer-smoke.ps1', { desktopNative: true, policy: true }],
  ['harness/src/nativeWorker.js', { harness: true, server: true, desktopNative: true }],
  ['scripts/mobile-runtime.ts', { mobile: true }],
  ['adapters/bun.lock', { adapters: true, mobile: true, desktopNative: true }],
  ['adapters/package.json', { adapters: true, mobile: true, desktopNative: true }],
  ['scripts/whatsapp-runtime.ts', { adapters: true, mobile: true, desktopNative: true }],
  ['scripts/quality-gate/compiled-cli-zip.ts', { mobile: true, desktopNative: true }],
  ['scripts/quality-gate/mock-llm/providerMediaTransport.test.ts', { providerContract: true }],
  ['scripts/perf/local-index-acceptance.test.ts', { policy: true, localIndex: true }],
  ['src/server/services/localIndex/managedDatabasePath.ts', { policy: true, localIndex: true }],
  ['site/src/lib/androidRelease.js', { docs: true, policy: true }],
  ['deploy/standalone/install.sh', { policy: true }],
  ['desktop/index.html', { desktop: true }],
  ['desktop/src/components/settings/EchoFlowAPIOfficialLogin.tsx', { chatContract: true, providerContract: true }],
  ['desktop/src/components/settings/EchoFlowAPIOfficialLogin.test.tsx', { chatContract: true, providerContract: true }],
  ['desktop/build/entitlements.mac.plist', { desktop: true, desktopNative: true }],
  ['runtime/requirements-win.txt', { server: true }],
  ['.github/signpath/windows-application.xml', { policy: true }],
  ['tests/formatTokens.test.ts', { server: true, coverage: true }],
] as const)('preserves minimum checks for %s', (file, minimum) => {
  expect(evaluateChangePolicy([file]).checks).toMatchObject(minimum)
})

// Imports from the two runners can mask a lost direct route for their shared executor.
const direct = { dependencyGraph: false, verifyTestFiles: true }

test.each([
  [
    'scripts/pr/contract-tests.ts',
    { policy: 'path', providerContract: 'path', chatContract: 'path' },
    ['policy', 'provider-contract', 'chat-contract'],
  ],
  ['scripts/pr/run-provider-contract-tests.ts', { policy: 'path', providerContract: 'path' }, ['policy', 'provider-contract']],
  ['src/server/__tests__/provider-write-guard.test.ts', { providerContract: 'path', persistence: 'path' }, ['provider-contract', 'persistence-upgrade']],
  ['src/utils/managedEnvConstants.ts', { providerContract: 'path', persistence: 'path' }, ['provider-contract', 'persistence-upgrade']],
  ['scripts/pr/run-chat-contract-tests.ts', { policy: 'path', chatContract: 'path' }, ['policy', 'chat-contract']],
  ['mobile/src/core/sessionTransport.test.ts', { mobile: 'path', chatContract: 'path' }, ['mobile', 'chat-contract']],
] as const)('routes %s alone to the required commands', (file, reasons, commands) => {
  const { result, selectedBy } = buildChangePlan([file], [], direct)
  expect(selectedBy).toMatchObject(reasons)
  const argv = localCheckCommands(result.checks)
  for (const name of commands) expect(argv).toContainEqual(['bun', 'run', `check:${name}`])
})

test('a documentation-only change runs just the docs command', () => {
  const { result, selectedBy } = buildChangePlan(['docs/desktop/sessions.md'], [], direct)
  expect(selectedBy).toEqual({ docs: 'path' })
  expect(localCheckCommands(result.checks)).toEqual([['bun', 'run', 'check:docs']])
})

test.each([
  [
    'provider',
    'src/server/__tests__/echoflowsihub-app-oauth.test.ts',
    'echoflowsihub app OAuth > switch retires the previous SiHub route without replay',
  ],
  [
    'chat',
    'scripts/pr/approval-handoff.test.ts',
    'desktop consumes live and cold AskUserQuestion approvals after a phone write (after receipt)',
  ],
] as const)('requires the selected %s contract to pass its named JUnit case in %s', async (lane, file, required) => {
  const { result, selectedBy } = buildChangePlan([file], [], direct)
  expect(selectedBy[`${lane}Contract`]).toBe('path')
  expect(localCheckCommands(result.checks)).toContainEqual(['bun', 'run', `check:${lane}-contract`])
  const names = contractSuites[lane][file]
  expect(names).toContain(required)

  // Exercise the real reporter without installing the product or running its suites.
  const root = mkdtempSync(join(tmpdir(), 'selection-contract-'))
  try {
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `
      import { test } from 'bun:test'
      for (const name of ${JSON.stringify(names)}) {
        test.skipIf(name === ${JSON.stringify(required)})(name, () => {})
      }
    `)
    await expect(runContractTests(root, [file], 'bun')).rejects.toThrow(`${file}: ${required}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('requires a regression from the affected adapter', () => {
  const plan = evaluateChangePolicy(['adapters/telegram/index.ts', 'adapters/wechat/index.test.ts'])
  expect(plan.requiredApprovalLabels).toContain('allow-missing-tests')
})

test('keeps regression suites in the policy command', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
  const command = scripts['check:policy'].split(/\s+/)
  for (const file of [
    './scripts/pr/change-policy.test.ts',
    './scripts/pr/selection-regressions.test.ts',
    './scripts/pr/quality-contract.test.ts',
    './scripts/pr/type-diagnostics.test.ts',
    './scripts/pr/windows-installer-upgrade.test.ts',
    './scripts/standalone-deploy-policy.test.ts',
    './scripts/quality-gate/package-smoke/upgrade.test.ts',
    './scripts/quality-gate/mock-llm/mobileScenario.test.ts',
  ]) {
    expect(command).toContain(file)
  }
})

test('server helpers cannot replace a discovered regression', () => {
  const service = 'src/server/services/sessionService.ts'
  const helper = 'src/server/__tests__/helpers/offlineFetch.ts'
  const regression = 'src/server/services/sessionService.archivePagination.test.ts'
  const approvals = (...files: string[]) =>
    evaluateChangePolicy([service, ...files], [], [], { verifyTestFiles: true }).requiredApprovalLabels
  expect(approvals()).toEqual(['allow-missing-tests'])
  expect(approvals(helper)).toEqual(['allow-missing-tests'])
  expect(approvals(regression)).toEqual([])
})

test('a deleted test still routes its old lane and a cross-area rename also routes the destination', () => {
  const removed = 'src/server/__tests__/provider-retired.test.ts'
  const moved = 'desktop/src/stores/chatStore.test.ts'
  // --no-renames --name-only -z reports both sides, but only the destination can run.
  const files = parseGitPaths(new TextEncoder().encode(`${removed}\0${moved}\0`))
  const deletion = buildChangePlan([removed], [], direct)
  expect(deletion.selectedBy).toMatchObject({ server: 'path', providerContract: 'path' })
  const rename = buildChangePlan(files, [], direct)
  expect(rename.selectedBy).toMatchObject({ server: 'path', providerContract: 'path', desktop: 'path', chatContract: 'path' })
  const destination = buildChangePlan(['desktop/src/stores/chatStore.ts', ...files], [], direct)
  expect(destination.result.requiredApprovalLabels).toEqual([])
  for (const paths of [[removed], files]) {
    const { result } = buildChangePlan(['src/server/services/sessionService.ts', ...paths], [], direct)
    expect(result.requiredApprovalLabels).toEqual(['allow-missing-tests'])
  }
})

test('a quarantined root test still selects its contract but cannot satisfy the runtime regression requirement', () => {
  const regression = 'src/shared/modelReasoning.test.ts'
  const files = ['src/shared/modelReasoning.ts', regression]
  expect(buildChangePlan(files, [], direct).result.requiredApprovalLabels).toEqual([])
  const excluded = spyOn(quarantine, 'quarantinedPathSet').mockReturnValue(new Set([regression]))
  try {
    const { selectedBy } = buildChangePlan([regression], [], direct)
    expect(selectedBy).toMatchObject({ server: 'path', providerContract: 'path' })
    expect(buildChangePlan(files, [], direct).result.requiredApprovalLabels).toEqual(['allow-missing-tests'])
  } finally {
    excluded.mockRestore()
  }
})

const tabStore = 'desktop/src/stores/tabStore.ts'
const tabRegression = 'desktop/src/stores/tabStore.test.ts'

// An importer must not be the only path from a persisted format to its upgrade checks.
test.each([
  'desktop/electron/services/appMode.ts',
  'desktop/electron/services/idlePowerPersistence.ts',
  'desktop/electron/services/localePreference.ts',
  'desktop/electron/services/nativeAppearance.ts',
  'desktop/electron/services/publicAccess.ts',
  'desktop/electron/services/terminal.ts',
  'desktop/electron/services/windows.ts',
  'desktop/src/i18n/locale.ts',
  'desktop/src/lib/appZoom.ts',
  'desktop/src/lib/chatAppearance.ts',
  'desktop/src/lib/desktopRuntime.ts',
  'desktop/src/lib/preventSleepPreference.ts',
  'desktop/src/lib/workspace/persistence.ts',
  'desktop/src/lib/workspace/persistenceBridge.ts',
  'desktop/src/main.tsx',
  'desktop/src/stores/settingsStore.ts',
  'desktop/src/stores/uiStore.ts',
  'desktop/src/theme/systemAppearance.ts',
  'scripts/pr/contract-tests.ts',
  'src/server/api/models.ts',
  'src/server/api/sessions.ts',
  'src/server/api/remoteHost.ts',
  'src/server/services/cronService.ts',
  'src/server/services/providerSettingsCommit.ts',
  'src/server/services/remoteHostSync.ts',
  'src/utils/managedEnv.ts',
  'src/utils/jsonRead.ts',
  'src/utils/settings/settings.ts',
  'src/utils/cleanup.ts',
  'src/server/services/connectorService.ts',
  'src/server/services/providerRuntimeEnv.ts',
  'src/server/services/recoverableJsonFile.ts',
  'src/server/services/settingsService.ts',
  'src/server/services/remoteHostSkillSync.ts',
  'src/utils/sessionMessageInbox.ts',
  'src/utils/lockfile.ts',
  'src/server/services/scheduledTaskFileLock.ts',
  'src/server/services/scheduledTaskRuntime.ts',
  'src/server/services/teamPlanService.ts',
  'src/server/services/teamPlanRuntime.ts',
  'src/server/services/connectorsPersistence.ts',
  'src/server/services/echoflowApiService.ts',
  'src/server/services/managedSettingsService.ts',
  'src/server/services/providerService.ts',
  'src/server/services/scheduledTaskMigrations.ts',
  'src/server/services/sessionService.ts',
  'src/server/services/sessionRewindService.ts',
  'src/services/connectors/pluginBridge.ts',
  'src/services/plugins/pluginOperations.ts',
  'src/utils/plugins/pluginInstallationHelpers.ts',
  'src/utils/plugins/pluginLoader.ts',
  'src/utils/plugins/pluginStartupCheck.ts',
  'src/utils/plugins/cacheUtils.ts',
  'src/utils/plugins/installedPluginsManager.ts',
  'src/utils/plugins/marketplaceManager.ts',
  'src/utils/plugins/pluginRegistry.ts',
  'src/utils/plugins/schemas.ts',
  'src/services/connectors/toolPolicy.ts',
  'src/shared/brandCompatibility.ts',
  'src/utils/sessionArchiveData.ts',
  'src/utils/sessionArchiveStore.ts',
  'src/utils/sessionStorage.ts',
  'src/utils/statsCache.ts',
  'src/utils/swarm/teamPlanStore.ts',
  'src/utils/teammateMailbox.ts',
])('selects persistence directly for %s even without a dependency graph', file => {
  const plan = buildChangePlan([file], [], direct)
  expect(plan.selectedBy.persistence).toBe('path')
  expect(localCheckCommands(plan.result.checks)).toContainEqual(['bun', 'run', 'check:persistence-upgrade'])
})

test.each([
  'desktop/src/features/taskInbox/inboxReminders',
  'mobile/src/state/workspaceStorage',
  'mobile/src/state/nativeTaskDrafts',
])('routes the persistent writer and its regression directly without importers: %s', base => {
  const writer = base + '.ts'
  const regression = base + '.test.ts'
  for (const files of [[writer], [regression], [writer, regression]]) {
    expect(buildChangePlan(files, [], direct).selectedBy.persistence).toBe('path')
  }
})

test('a task inbox stylesheet alone keeps the direct persistence check off', () => {
  expect(buildChangePlan(['desktop/src/features/taskInbox/inboxReminders.css'], [], direct).selectedBy.persistence).toBeUndefined()
})

test.each([
  'desktop/src/lib/workspace/persistence.test.ts',
  'desktop/src/lib/workspace/persistenceBridge.test.ts',
  'src/services/connectors/pluginBridge.compatibility.test.ts',
  'src/services/plugins/pluginOperations.test.ts',
  'src/utils/plugins/pluginInstallationHelpers.test.ts',
  'src/utils/plugins/pluginInstallationHelpers.compatibility.test.ts',
  'src/utils/plugins/installedPluginsManager.test.ts',
  'src/utils/plugins/marketplaceManager.test.ts',
  'src/services/connectors/businessApi.test.ts',
  'src/utils/echoFlowConfigRoot.binding.test.ts',
  'src/server/services/sessionCollaborationService.test.ts',
  'src/utils/managedEnv.test.ts',
  'src/utils/settings/__tests__/updateSettingsRawFallback.test.ts',
  'src/utils/sessionArchiveStore.test.ts',
  'src/utils/cleanup.sessionArchive.test.ts',
  'src/utils/storageMigrationMetadata.test.ts',
  'src/utils/storageRelocations.test.ts',
  'src/services/storageMigration.test.ts',
  'src/utils/lockfile.test.ts',
  'src/utils/sessionMessageInbox.test.ts',
  'src/utils/__tests__/sessionStorageRetention.test.ts',
  'src/services/storageStartup.inProcess.test.ts',
  'src/server/__tests__/settings.test.ts',
  'src/server/__tests__/provider-runtime-env.test.ts',
  'src/server/__tests__/persistence-upgrade.test.ts',
  'src/server/__tests__/sessions.test.ts',
  'src/server/__tests__/remote-host-runtime.test.ts',
  'src/server/services/remoteHostSkillSync.test.ts',
  'src/server/services/connectorService.test.ts',
  'src/server/services/teamPlanRuntime.supervisor.test.ts',
  'src/server/services/scheduledTaskFileLock.test.ts',
  'src/server/services/scheduledTaskRuntime.test.ts',
  'src/server/services/localIndex/database.test.ts',
])('routes a single persistence regression without importers: %s', file => {
  expect(buildChangePlan([file], [], direct).selectedBy.persistence).toBe('path')
})

test.each([
  { files: ['desktop/src/lib/workspace/persistenceBridge.ts', 'desktop/src/lib/workspace/persistenceBridge.test.ts'], reason: 'path' },
  { files: ['desktop/electron/services/idlePowerPersistence.ts', 'desktop/electron/services/idlePowerPersistence.test.ts'], reason: 'path' },
  { files: ['src/server/services/connectorsPersistence.ts', 'src/server/services/connectorsPersistence.test.ts'], reason: 'path' },
  { files: [tabStore], reason: 'path' },
  { files: [tabStore, tabRegression], reason: 'path' },
  { files: [tabStore, tabRegression, 'desktop/src/lib/tabBehavior.ts'], reason: 'path' },
  { files: ['desktop/src/lib/tabBehavior.ts', 'desktop/src/lib/tabBehavior.test.ts'], reason: 'path' },
  { files: ['desktop/src/lib/legacyPreferenceMigration.ts', 'desktop/src/lib/legacyPreferenceMigration.test.ts'], reason: 'path' },
  { files: ['desktop/src/theme/globals.css'], reason: undefined },
])('preserves direct persistence selection for %j', ({ files, reason }) => {
  const plan = buildChangePlan([...files], [], { dependencyGraph: true, verifyTestFiles: true })
  expect(plan.dependency.degraded).toBe(false)
  expect(plan.selectedBy.persistence).toBe(reason)
})
