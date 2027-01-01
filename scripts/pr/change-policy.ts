#!/usr/bin/env bun

import { existsSync, lstatSync, readFileSync, appendFileSync } from 'node:fs'
import { quarantinedPathSet } from '../quality-gate/quarantine'
import { areas as areaRules } from './area-routing.json'
import { TEST_FILE_PATTERN } from './bun-test-filter'
import { contractSuites } from './contract-tests'
import { parseGitPaths } from './changed-files'
import { dependentFilesForChangeSet, normalizeGraphPath } from './module-graph'

export type ChangeArea =
  | 'desktop'
  | 'mobile'
  | 'server'
  | 'adapters'
  | 'docs'
  | 'release'
  | 'cli-core'

export type ChangePolicyResult = {
  files: string[]
  labels: string[]
  areas: ChangeArea[]
  areaLabels: string[]
  blocked: boolean
  blockingReason: string | null
  blockingReasons: string[]
  requiredApprovalLabels: string[]
  cliCoreFiles: string[]
  /** Why CLI core changes were allowed: the override label, or a PR authored by a CODEOWNER. */
  cliCoreOverride: 'label' | 'codeowner-author' | null
  coveragePolicyFiles: string[]
  missingTestSignals: string[]
  checks: {
    desktop: boolean
    mobile: boolean
    server: boolean
    adapters: boolean
    desktopNative: boolean
    providerContract: boolean
    chatContract: boolean
    agentFlow: boolean
    agentE2e: boolean
    harness: boolean
    persistence: boolean
    localIndex: boolean
    policy: boolean
    docs: boolean
    coverage: boolean
  }
}

const ALLOW_CLI_CORE_LABEL = 'allow-cli-core-change'
const ALLOW_MISSING_TESTS_LABEL = 'allow-missing-tests'
const ALLOW_COVERAGE_BASELINE_LABEL = 'allow-coverage-baseline-change'

const areaLabels: Record<ChangeArea, string> = {
  desktop: 'area:desktop',
  mobile: 'area:mobile',
  server: 'area:server',
  adapters: 'area:adapters',
  docs: 'area:docs',
  release: 'area:release',
  'cli-core': 'area:cli-core',
}

const cliCorePrefixes = [
  'bin/',
  'src/entrypoints/',
  'src/screens/',
  'src/components/',
  'src/commands/',
  'src/tools/',
  'src/utils/',
]

// Vitest reads the entitlements from disk. The packager consumes both files too.
const macEntitlements = [
  'desktop/build/entitlements.mac.plist',
  'desktop/build/entitlements.mac.inherit.plist',
]

const desktopNativeExactPaths = new Set([
  ...macEntitlements,
  'bun.lock',
  'package.json',
  // Desktop storage migration transitively imports WhatsApp and its dependencies.
  'adapters/bun.lock',
  'adapters/package.json',
  'desktop/bun.lock',
  'desktop/package.json',
  'desktop/package-lock.json',
  // Electron inherits the renderer's compiler options.
  'desktop/tsconfig.json',
  'desktop/electron/tsconfig.json',
  'desktop/scripts/build-macos-arm64.sh',
  'desktop/scripts/build-windows-x64.ps1',
  'desktop/scripts/build-linux.sh',
])

const desktopWebExactPaths = new Set([
  ...macEntitlements,
  'desktop/index.html',
  'desktop/gallery.html',
  'desktop/bunfig.toml',
  'desktop/eslint.config.js',
  'desktop/bun.lock',
  'desktop/package.json',
  'desktop/package-lock.json',
  'desktop/tsconfig.json',
  'desktop/tsconfig.app.json',
  'desktop/tsconfig.node.json',
  'desktop/vite.config.ts',
  'desktop/vitest.config.ts',
])

// Both builders resolve the installed Baileys WASM from the adapters tree.
const sharedRuntimeInputs = [
  'adapters/package.json',
  'adapters/bun.lock',
  'scripts/quality-gate/compiled-cli-zip.ts',
  'scripts/whatsapp-runtime.ts',
]

// Bun applies these during installation, outside the source import graph.
function isSharedDependencyPatch(file: string) {
  return file.endsWith('.patch') && (file.startsWith('patches/') || file.startsWith('adapters/patches/'))
}

// Bun.build takes the launcher by path. The graph reaches it from source
// changes, but it cannot infer this edge from the build script's arguments.
const mobileLauncher = 'scripts/mobile-runtime.ts'
const mobileSmoke = 'scripts/quality-gate/mock-llm/mobileRuntimeSmoke.ts'
const mobileRuntimeInputs = new Set([
  ...sharedRuntimeInputs,
  'package.json',
  'bun.lock',
  'desktop/sidecars/launcherRouting.ts',
  'mobile/plugins/localRuntimeArtifact.js',
  'mobile/src/core/localRuntime.ts',
  'bunfig.toml',
  'tsconfig.json',
  'stubs/ant-claude-for-chrome-mcp.ts',
  'stubs/color-diff-napi.ts',
  mobileLauncher,
  'scripts/build-mobile-runtime.ts',
  'scripts/quality-gate/mock-llm/mobileRuntime.ts',
  mobileSmoke,
  'scripts/quality-gate/mock-llm/mobileScenario.ts',
])

function isMobileRuntimeInput(file: string) {
  return mobileRuntimeInputs.has(file) || isSharedDependencyPatch(file)
}

const dedicatedLogin = 'desktop/src/components/settings/EchoFlowAPIOfficialLogin'

const providerContractPrefixes = [
  // The desktop browser, HTTPS callback and token broker communicate by URL.
  dedicatedLogin,
  'desktop/electron/services/echoFlowSiHubLogin',
  'scripts/pr/contract-tests.ts',
  'scripts/pr/run-provider-contract-tests.ts',
  'site/cloud-functions/oauth/',
  'site/middleware.js',
  'src/server/__tests__/echoflowsihub-app-oauth',
  'src/server/__tests__/fixtures/echoflowsihub-oauth-app.json',
  'src/server/__tests__/network-settings',
  'src/server/__tests__/provider',
  'src/server/__tests__/providers',
  'src/server/__tests__/proxy-',
  'src/server/api/echoflow.ts',
  'src/server/api/echoflowsihub-app-oauth',
  'src/server/api/providers',
  'src/server/config/provider',
  'src/server/proxy/',
  'src/server/services/conversationService.providerCredentials.test.ts',
  'src/server/services/echoFlowMainFreeService',
  'src/server/services/echoFlowSiHubOAuth',
  'src/server/services/provider',
  'src/server/types/provider',
  'src/services/api/client',
  'src/services/compact/autoCompact',
  'src/services/openaiAuth/',
  'src/utils/model/',
  'src/utils/__tests__/providerManagedEnvCompat',
  'src/utils/managedEnv',
  'src/utils/providerManagedEnvCompat',
  'src/utils/proxy.test',
]

const chatContractPrefixes = [
  dedicatedLogin,
  'scripts/pr/approval-handoff.test.ts',
  'scripts/pr/contract-tests.ts',
  'scripts/pr/run-chat-contract-tests.ts',
  'mobile/src/core/approvalHandoff',
  'mobile/src/core/chatActions',
  'mobile/src/core/sessionTransport',
  'mobile/src/ui/approvalData',
  'src/server/__tests__/conversations',
  'src/server/__tests__/websocket-handler',
  'src/server/ws/',
  'src/server/services/conversationService',
  'desktop/src/api/websocket',
  'desktop/src/components/chat/ChatInput',
  'desktop/src/pages/ActiveSession',
  'desktop/src/pages/EmptySession',
  'desktop/src/stores/chatStore',
  'desktop/src/stores/sessionRuntimeStore',
  'desktop/src/types/chat',
]

/**
 * Paths whose behavior the deterministic agent-flow lane proves end to end:
 * session lifecycle, WebSocket framing, tool permission round-trips, reconnect
 * replay, and the mock runtime that stands in for a provider.
 */
/**
 * Harness of the agent loop lane (scripted mock LLM plus recorded-traffic replay).
 * Product code reaches it through the broader
 * `src/` rule in the selector: that lane runs the real CLI, so any runtime change
 * can break the agent loop it proves.
 */
const agentE2eHarnessPaths = [
  'scripts/quality-gate/mock-llm/',
  'scripts/quality-gate/replay/',
  'scripts/quality-gate/agent-flow/',
  'scripts/quality-gate/sandbox.ts',
  'preload.ts',
  'package.json',
  'bun.lock',
]

const harnessExactPaths = new Set([
  'scripts/harness-audit.js',
  'scripts/harness-audit.test.ts',
  'package.json',
  'bun.lock',
  '.github/workflows/pr-quality.yml',
  '.github/workflows/nightly-quality.yml',
])

// The server starts the worker by path. Its manifests, profile and Cordis
// plugin are loaded at runtime, outside the relative import graph.
const nativeWorkerExactPaths = new Set([
  'harness/src/nativeWorker.js',
  'harness/package.json',
  'harness/package-lock.json',
  'harness/scripts/patch-gaxios.mjs',
  'harness/egress-blocklist.json',
  'harness/profile/native/package.json',
  'harness/profile/native/cordis.patch.yml',
  'harness/bundles/egress-guard/package.json',
  'harness/bundles/egress-guard/cordis.patch.yml',
  'harness/bundles/egress-guard/src/index.js',
])

const agentFlowPrefixes = [
  'src/server/api/sessions',
  'src/server/services/conversationService',
  'src/server/services/sessionService',
  'src/server/ws/',
  'src/server/__tests__/fixtures/mock-sdk-cli',
  'scripts/quality-gate/agent-flow/',
  'desktop/src/api/websocket',
  'desktop/src/api/sessions',
  'desktop/src/stores/chatStore',
  'desktop/src/types/chat',
  // Protocol clients, not import consumers. These talk to POST /api/sessions and
  // /ws/:sessionId over the wire, so no module graph can link them to the server —
  // `adapters/common/ws-bridge.ts` even hand-copies `src/server/ws/events.ts` types.
  // d14154379 shipped 4 test files and still hardcoded permissionMode:'default' in
  // adapters/common/http-client.ts, short-circuiting the server's global fallback
  // until 4626dbef4 restored it a release later.
  'adapters/common/http-client',
  'adapters/common/ws-bridge',
]

const persistencePrefixes = [
  'src/migrations/',
  'src/shared/brandCompatibility',
  'src/utils/config.ts',
  'src/utils/releaseNotes.ts',
  'src/utils/sessionArchiveData',
  'src/utils/sessionArchiveStore',
  'src/utils/cleanup.ts',
  'src/utils/cleanup.sessionArchive.test.ts',
  'src/utils/settings/settings.ts',
  'src/utils/settings/__tests__/updateSettingsRawFallback.test.ts',
  'src/utils/sessionMessageInbox.',
  'src/utils/__tests__/sessionStorageRetention.test.ts',
  'src/utils/sessionStorage.ts',
  'src/utils/lockfile.',
  'src/utils/managedEnv.',
  'src/utils/managedEnvConstants.ts',
  'src/utils/plugins/pluginInstallationHelpers.',
  'src/utils/plugins/pluginLoader.',
  'src/utils/plugins/pluginStartupCheck.',
  'src/utils/plugins/pluginRegistry.',
  'src/utils/plugins/cacheUtils.',
  'src/utils/plugins/installedPluginsManager.',
  'src/utils/plugins/marketplaceManager.',
  'src/utils/plugins/schemas.',
  'src/utils/jsonRead.ts',
  'src/utils/statsCache',
  'src/utils/swarm/teamPlanStore',
  'src/utils/teammateMailbox',
  'src/utils/echoFlowConfigRoot',
  'src/utils/envUtils',
  'src/utils/env.ts',
  'src/utils/storage',
  'src/utils/managedStoragePath',
  'src/utils/cachePaths',
  'src/services/storageMigration',
  'src/services/storageStartup',
  'src/services/storageAdoption',
  'src/server/serverRuntime',
  'src/server/migrationInventory',
  'scripts/quality-gate/sandbox',
  'src/entrypoints/',
  'src/localRecoveryCli',
  'src/server/index',
  'src/server/migrationRuntimeApi',
  'src/services/api/traceCapture',
  'src/services/connectors/pluginBridge.ts',
  'src/services/connectors/pluginBridge.compatibility.test.ts',
  'src/services/connectors/toolPolicy.',
  'src/services/connectors/businessApi.test.ts',
  'src/services/openaiAuth/storage',
  'src/services/plugins/pluginOperations.',
  'src/server/api/models.ts',
  'src/server/api/sessions.ts',
  'src/server/api/remoteHost.ts',
  'src/server/__tests__/settings.test.ts',
  'src/server/__tests__/provider-runtime-env.test.ts',
  'src/server/__tests__/provider-write-guard.test.ts',
  'src/server/__tests__/remote-host-runtime.test.ts',
  'src/server/__tests__/sessions.test.ts',
  'src/server/services/storageConsumers',
  'src/server/services/cronService.ts',
  'src/server/services/connectorService.',
  'src/server/services/connectorsPersistence',
  'src/server/services/echoflowApiService',
  'src/server/services/managedSettingsService',
  'src/server/services/providerService.ts',
  'src/server/services/providerSettingsCommit.ts',
  'src/server/services/providerRuntimeEnv.ts',
  'src/server/services/recoverableJsonFile.ts',
  'src/server/services/remoteHostSkillSync.',
  'src/server/services/remoteHostSync.ts',
  'src/server/services/sessionRewindService.ts',
  'src/server/services/sessionService.ts',
  'src/server/services/settingsService.ts',
  'src/server/services/scheduledTaskFileLock.',
  'src/server/services/scheduledTaskMigrations',
  'src/server/services/scheduledTaskRuntime.',
  'src/server/services/localIndex/',
  'src/server/services/teamService',
  'src/server/services/teamPlanService.ts',
  'src/server/services/teamPlanRuntime.ts',
  'src/server/services/teamPlanRuntime.supervisor.test.ts',
  'src/server/__tests__/teams',
  'src/server/services/sessionCollaboration',
  'src/server/services/doctorService',
  'src/server/services/diagnosticsService',
  'src/server/services/adapterService',
  'src/server/services/taskService',
  'src/server/services/scheduledTaskReceipts',
  'src/server/services/mobilePush',
  'src/server/services/voice/',
  'src/server/services/haha',
  'src/server/services/echoFlow',
  'src/server/publicAccess',
  'adapters/',
  'bin/',
  'desktop/electron/storageBootstrap',
  'desktop/electron/storageValidation',
  'desktop/electron/services/desktopStorage',
  'desktop/electron/services/legacyStorageMigration',
  'desktop/electron/services/dataMigration',
  'desktop/electron/services/echoFlowDataRoot',
  'desktop/electron/services/migrationCredentials',
  'desktop/electron/services/appMode',
  'desktop/electron/services/idlePowerPersistence',
  'desktop/electron/services/localePreference',
  'desktop/electron/services/nativeAppearance',
  'desktop/electron/services/publicAccess',
  'desktop/electron/services/terminal.ts',
  'desktop/electron/services/windows.ts',
  'desktop/sidecars/installerStorageRecovery',
  'scripts/issue-router/',
  '.agents/workflows/issue-router.md',
  'src/server/services/persistentStorageMigrations',
  'src/server/__tests__/persistence-upgrade',
  'src/server/services/desktopUiPreferencesService',
  'src/server/__tests__/desktop-ui-preferences',
  'mobile/src/state/workspaceStorage.ts',
  'mobile/src/state/nativeTaskDrafts.ts',
  'desktop/src/features/taskInbox/inboxReminders.ts',
  'desktop/src/i18n/locale.ts',
  'desktop/src/lib/appZoom.ts',
  'desktop/src/lib/chatAppearance.ts',
  'desktop/src/lib/desktopRuntime.ts',
  'desktop/src/lib/preventSleepPreference.ts',
  'desktop/src/lib/persistenceMigrations',
  'desktop/src/lib/legacyPreferenceMigration.ts',
  'desktop/src/lib/tabBehavior.ts',
  'desktop/src/lib/workspace/persistence.ts',
  'desktop/src/lib/workspace/persistenceBridge.ts',
  'desktop/src/pages/EmptySession.tsx',
  'desktop/src/stores/openTargetStore.ts',
  'desktop/src/stores/powerSettingsStore.ts',
  'desktop/src/stores/sessionRuntimeStore.ts',
  'desktop/src/stores/settingsStore.ts',
  'desktop/src/stores/tabBehaviorStore.ts',
  'desktop/src/stores/tabStore.ts',
  'desktop/src/stores/uiStore.ts',
  'desktop/src/theme/systemAppearance.ts',
  'scripts/pr/contract-tests.ts',
  'scripts/quality-gate/persistence-upgrade',
]

// The bootstrap owns the single-writer decision. Its tests import the whole
// renderer, including styles, so these files select on a direct change only.
const workspacePersistenceInputs = new Set([
  'desktop/src/main.tsx',
  'desktop/src/features/taskInbox/inboxReminders.test.ts',
  'desktop/src/lib/workspace/persistence.test.ts',
  'desktop/src/lib/workspace/persistenceBridge.test.ts',
  'mobile/src/state/workspaceStorage.test.ts',
  'mobile/src/state/nativeTaskDrafts.test.ts',
])

const rootTestInputs = new Set(['package.json', 'bun.lock', 'bunfig.toml', 'preload.ts', 'test-preload.ts', 'tsconfig.json'])
const rootSupportPrefixes = ['runtime/', 'tests/', 'stubs/', 'fixtures/', 'patches/']
const windowsInstallerInputs = new Set(['desktop/build/build-scope.cmd', 'desktop/build/installer-scope.cpp'])

const policyPrefixes = [
  ...rootSupportPrefixes,
  '.agents/',
  '.github/signpath/',
  '.github/workflows/',
  'deploy/standalone/',
  // `scripts/pr/dead-imports.ts` owns these three source roots — every root no
  // compiler checks for unreferenced imports. The lane is selected by prefix, and
  // that check reads its files rather than importing them, so the import graph
  // cannot route a diff here on its own. `scripts/` also covers the git hooks, the
  // PR tooling and the quality gate, which selected this lane before.
  'adapters/',
  '.agents/skills/release-announcement/',
  'scripts/',
  'src/',
]

const nativePatchNotes = 'native/agent-desktop/PATCHES.md'

const policyExactPaths = new Set([
  ...rootTestInputs,
  ...macEntitlements,
  ...windowsInstallerInputs,
  'DESIGN.md',
  '.release-please-manifest.json',
  'release-please-config.json',
  nativePatchNotes,
  '.agents/workflows/issue-router.md',
  '.easignore',
  '.github/actionlint.yaml',
  '.github/CODEOWNERS',
  '.github/copilot-instructions.md',
  '.github/pull_request_template.md',
  'AGENTS.md',
  'CONTRIBUTING.md',
  'docs/en/internals/contributing.md',
  'docs/internals/contributing.md',
  'brand/product.json',
  'brand/README.md',
  'scripts/pr/brand-policy-audit.ts',
  'scripts/pr/brand-policy-allowlist.ts',
  'scripts/pr/brand-policy-audit.test.ts',
  'desktop/package.json',
  'desktop/scripts/build-sidecars.ts',
  'desktop/scripts/verify-desktop-upgrade.ts',
  'desktop/scripts/windows-installer-smoke.ps1',
  'site/src/lib/androidRelease.js',
])

const coveragePolicyExactPaths = new Set([
  'scripts/quality-gate/coverage-baseline.json',
  'scripts/quality-gate/coverage-thresholds.json',
])

function startsWithAny(path: string, prefixes: string[]) {
  return prefixes.some((prefix) => path.startsWith(prefix))
}

function isCliCorePath(path: string) {
  return startsWithAny(path, cliCorePrefixes)
}

function isAgentInstructionPath(path: string) {
  return /(^|\/)AGENTS(?:\.override)?\.md$/.test(path)
}

export function isProductGuidancePath(file: string) {
  return file === 'AGENTS.md' ||
    file === 'DESIGN.md' ||
    /^docs\/(?:en\/)?internals\/contributing\.md$/.test(file) ||
    file === '.github/copilot-instructions.md' ||
    file === '.github/pull_request_template.md' ||
    /^\.github\/ISSUE_TEMPLATE\/[^/]+\.md$/.test(file) ||
    file === '.agents/skills/release-announcement/agents/openai.yaml' ||
    file === '.agents/workflows/issue-router.md' ||
    /^\.agents\/skills\/release-announcement\/(?:SKILL|references\/[^/]+)\.md$/.test(file) ||
    (/^docs\/(?:en\/)?_internal\/[^/]+\.md$/.test(file) && file !== 'docs/_internal/workspace-integration.md')
}

function areasForPath(path: string): ChangeArea[] {
  const areas = new Set<ChangeArea>()

  if (isAgentInstructionPath(path)) {
    return []
  }

  // Triage uses broader CLI labels. Approval remains scoped to cliCorePrefixes.
  for (const area of ['desktop', 'mobile', 'server', 'adapters', 'docs', 'release'] as const) {
    const rule = areaRules[area]
    if (startsWithAny(path, rule.prefixes) || ('exact' in rule && rule.exact.includes(path))) {
      areas.add(area)
    }
  }

  if (isCliCorePath(path)) {
    areas.add('cli-core')
  }

  return [...areas]
}

function isExecutableSourcePath(path: string) {
  return /\.[cm]?[jt]sx?$/.test(path)
}

function adapterRoot(file: string) {
  const end = file.indexOf('/', 'adapters/'.length)
  return end === -1 ? 'adapters' : file.slice(0, end)
}

function hasTestName(file: string) {
  if (file.startsWith('desktop/src/')) return /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
  if (file.startsWith('adapters/')) return /[._](?:test|spec)\.(?:[jt]sx?|[cm][jt]s)$/.test(file)
  return TEST_FILE_PATTERN.test(file)
}

function isDiscoveredTest(file: string, quarantined: ReadonlySet<string>) {
  if (!hasTestName(file)) return false
  if (file.startsWith('src/')) return !quarantined.has(file)
  if (file.startsWith('adapters/')) {
    const ignoredDirectory = /\/(?:node_modules|\.[^/]+)\//
    return !ignoredDirectory.test(file)
  }
  return file.startsWith('desktop/src/') &&
    !/\/(?:node_modules|dist|cypress|\.(?:idea|git|cache|output|temp)|build-artifacts|artifacts)\//.test(file) &&
    !/\/(?:karma|rollup|webpack|vite|vitest|jest|ava|babel|nyc|cypress|tsup|build|eslint|prettier)\.config\.[^/]*$/.test(file)
}

function changedProductionFiles(files: string[], predicate: (file: string) => boolean) {
  return files.filter((file) => (
    predicate(file) &&
    isExecutableSourcePath(file) &&
    !hasTestName(file) &&
    !file.includes('/__tests__/') &&
    !file.includes('/fixtures/')
  ))
}

function missingTestSignals(files: string[], verifyTestFiles: boolean) {
  const signals: string[] = []
  const quarantined = quarantinedPathSet()
  // Git reports deletions and the old side of renames for routing. Neither
  // supplies an executable regression in the candidate checkout.
  const tests = files.filter(file =>
    isDiscoveredTest(file, quarantined) &&
    (!verifyTestFiles || lstatSync(file, { throwIfNoEntry: false })?.isFile()),
  )
  const desktopProd = changedProductionFiles(files, (file) => file.startsWith('desktop/src/'))
  const serverProd = changedProductionFiles(files, (file) => file.startsWith('src/server/'))
  const adapterProd = changedProductionFiles(files, (file) => file.startsWith('adapters/'))
  const rootRuntimeProd = changedProductionFiles(files, (file) => (
    file.startsWith('src/') &&
    !file.startsWith('src/server/')
  ))

  if (desktopProd.length > 0 && !tests.some(file => file.startsWith('desktop/src/'))) {
    signals.push('Desktop product files changed without a desktop test file in the PR.')
  }
  const siHubSources = serverProd.filter(file =>
    file === 'src/server/services/echoFlowSiHubOAuthService.ts' ||
    file === 'src/server/services/echoFlowSiHubOAuthConfig.ts' ||
    file === 'src/server/api/echoflowsihub-app-oauth.ts'
  )
  const hasSiHubTests = siHubSources.every(source => {
    if (tests.includes('src/server/__tests__/echoflowsihub-app-oauth.test.ts')) return true
    if (tests.includes(source.replace(/\.ts$/, '.test.ts'))) return true
    return source.endsWith('/echoFlowSiHubOAuthService.ts') &&
      tests.includes('src/server/services/conversationService.providerCredentials.test.ts')
  })
  if (!hasSiHubTests) {
    signals.push('SiHub OAuth changes need a related regression, e.g. src/server/__tests__/echoflowsihub-app-oauth.test.ts.')
  } else if (serverProd.length > 0 && !tests.some(file => file.startsWith('src/server/'))) {
    signals.push('Server product files changed without a server test file in the PR.')
  }
  const packages = new Set(adapterProd.map(adapterRoot))
  for (const root of [...packages].sort()) {
    if (!tests.some(file => file.startsWith('adapters/') && adapterRoot(file) === root)) {
      signals.push(`Adapter product files changed without a matching adapter test file in the PR: ${root}`)
    }
  }
  if (rootRuntimeProd.length > 0 && !tests.some((file) => (
    file.startsWith('src/') &&
    !file.startsWith('src/server/')
  ))) {
    signals.push('Root runtime product files changed without a matching root runtime test file in the PR.')
  }

  return signals
}

/**
 * @param inputDependentFiles Files that transitively import a changed file, from
 *   `scripts/pr/module-graph.ts`. They widen *check selection* only. Areas, labels,
 *   and every blocking rule stay scoped to what the author actually changed, so a
 *   hub edit never demands tests for files the PR did not touch.
 */
export function evaluateChangePolicy(
  inputFiles: string[],
  inputLabels: string[] = [],
  inputDependentFiles: string[] = [],
  options: { author?: string; codeOwners?: string[]; verifyTestFiles?: boolean } = {},
): ChangePolicyResult {
  const files = [...new Set(inputFiles.map(normalizeGraphPath).filter(Boolean))].sort()
  const labels = [...new Set(inputLabels.map((label) => label.trim()).filter(Boolean))].sort()
  const changedSet = new Set(files)
  const dependentFiles = [...new Set(
    inputDependentFiles.map(normalizeGraphPath).filter((file) => file && !changedSet.has(file)),
  )].sort()
  // Guidance selects policy, not product checks, even under a product prefix.
  const selectionFiles = [...files, ...dependentFiles].filter(file => !isAgentInstructionPath(file))
  const areas = new Set<ChangeArea>()

  for (const file of files) {
    for (const area of areasForPath(file)) {
      areas.add(area)
    }
  }

  const cliCoreFiles = files.filter(isCliCorePath)
  const hasCliCoreChange = cliCoreFiles.length > 0
  // The label asks a maintainer to approve a CLI core change. A CODEOWNER (read
  // from the base branch, never from the PR) is that maintainer already.
  const author = options.author?.trim().toLowerCase()
  const ownerAuthor = author && options.codeOwners?.includes(author)
  const cliCoreOverride = labels.includes(ALLOW_CLI_CORE_LABEL)
    ? 'label'
    : ownerAuthor
      ? 'codeowner-author'
      : null
  const coveragePolicyFiles = files.filter((file) => coveragePolicyExactPaths.has(file))
  const missingTests = missingTestSignals(files, options.verifyTestFiles ?? false)
  const approvals = new Map<string, string>()
  if (hasCliCoreChange && !ownerAuthor) {
    approvals.set(ALLOW_CLI_CORE_LABEL, `CLI core changes require the ${ALLOW_CLI_CORE_LABEL} label and maintainer approval.`)
  }
  if (missingTests.length > 0) {
    approvals.set(ALLOW_MISSING_TESTS_LABEL, `Production code changes require matching tests or the ${ALLOW_MISSING_TESTS_LABEL} maintainer override.`)
  }
  if (coveragePolicyFiles.length > 0) {
    approvals.set(ALLOW_COVERAGE_BASELINE_LABEL, `Coverage baseline or threshold changes require the ${ALLOW_COVERAGE_BASELINE_LABEL} label and maintainer approval.`)
  }
  const requiredApprovalLabels = [...approvals.keys()]
  const blockingReasons = Array.from(approvals).filter(([label]) => !labels.includes(label)).map(([, reason]) => reason)
  const blocked = blockingReasons.length > 0

  // Surface checks run when the diff touches a surface *or* when a changed file is
  // imported by it. Prefix-only routing let cross-package edits ship green:
  // desktop/src/config/providerPresets.ts bundles src/server/config/providerPresets.json,
  // desktop/src/lib/runtimeSelection.ts imports src/shared/modelReasoning, and
  // desktop/electron/** compiles against desktop/src/** outside desktop/tsconfig.json.
  // Desktop Vitest runs the sidecar suites and launches the entry point by path.
  // Installer recovery runs under Bun in the persistence check.
  const touchesDesktopWeb = changedSet.has('desktop/sidecars/agentmates-sidecar.ts') || selectionFiles.some((file) => (
    file.startsWith('desktop/src/') || file.startsWith('desktop/public/') ||
    (file.startsWith('desktop/sidecars/') && file.endsWith('.test.ts') &&
      file !== 'desktop/sidecars/installerStorageRecovery.test.ts') ||
    /^desktop\/[^/]+\.test\.[cm]?[jt]sx?$/.test(file) || desktopWebExactPaths.has(file)
  ))
  const touchesDependencyPatch = files.some(isSharedDependencyPatch)
  const touchesSharedRuntime = touchesDependencyPatch || sharedRuntimeInputs.some(file => changedSet.has(file))
  const touchesDesktopNative = touchesSharedRuntime || selectionFiles.some((file) => (
    // The directory package reads the worker and its lockfile by path in directory-harness.mjs.
    nativeWorkerExactPaths.has(file) ||
    (file.startsWith('desktop/build/') && file.endsWith('.bmp')) ||
    (file.startsWith('native/') && file !== nativePatchNotes) ||
    file.startsWith('desktop/electron/') ||
    file.startsWith('desktop/scripts/') ||
    file.startsWith('desktop/sidecars/') ||
    file.startsWith('desktop/src-tauri/') || // Include standalone deletions and rollbacks.
    file.startsWith('desktop/resources/') ||
    file.startsWith('desktop/src/preview-agent/') ||
    desktopNativeExactPaths.has(file)
  ))
  const touchesProviderContract = selectionFiles.some(file =>
    Object.hasOwn(contractSuites.provider, file) || startsWithAny(file, providerContractPrefixes))
  const touchesChatContract = selectionFiles.some((file) => startsWithAny(file, chatContractPrefixes))
  const touchesAgentFlow = selectionFiles.some((file) => startsWithAny(file, agentFlowPrefixes))
  const touchesAgentE2e = selectionFiles.some((file) => (
    (file.startsWith('src/') && isExecutableSourcePath(file) && !isAgentInstructionPath(file)) ||
    startsWithAny(file, agentE2eHarnessPaths)
  ))
  // Installer hooks run before the app can open a legacy profile. The TS graph
  // cannot follow NSIS includes or PowerShell invocations.
  const touchesPersistence = files.some(file => workspacePersistenceInputs.has(file)) || selectionFiles.some((file) => (
    startsWithAny(file, persistencePrefixes) ||
    windowsInstallerInputs.has(file) ||
    (file.startsWith('desktop/build/') && /\.(?:nsh|nsi|ps1)$/i.test(file))
  ))
  const touchesLocalIndex = selectionFiles.some(file =>
    file.startsWith('src/server/services/localIndex/') || file.startsWith('scripts/perf/local-index-'))
  const touchesPolicy = files.some((file) => (
    startsWithAny(file, policyPrefixes) ||
    policyExactPaths.has(file) ||
    isProductGuidancePath(file) ||
    isAgentInstructionPath(file)
  ))

  const touchesCoverage = files.some((file) => (
    (isExecutableSourcePath(file) && (
      file.startsWith('desktop/src/') ||
      file.startsWith('tests/') ||
      file.startsWith('src/') ||
      file.startsWith('adapters/')
    )) ||
    (file.startsWith('scripts/quality-gate/coverage') && !isAgentInstructionPath(file)) ||
    file === 'package.json' ||
    file === 'desktop/package.json' ||
    file === 'desktop/bun.lock'
  ))

  const orderedAreas = [...areas].sort()

  return {
    files,
    labels,
    areas: orderedAreas,
    areaLabels: orderedAreas.map((area) => areaLabels[area]),
    blocked,
    blockingReason: blockingReasons[0] ?? null,
    blockingReasons,
    requiredApprovalLabels,
    cliCoreFiles,
    cliCoreOverride: hasCliCoreChange ? cliCoreOverride : null,
    coveragePolicyFiles,
    missingTestSignals: missingTests,
    checks: {
      desktop: touchesDesktopWeb,
      // The smoke shares its mock server and sandbox with unrelated suites.
      mobile: files.some(isMobileRuntimeInput) || selectionFiles.some((file) => (
        (file.startsWith('mobile/') && !isAgentInstructionPath(file)) ||
        file === '.easignore' ||
        file === mobileLauncher ||
        file === 'scripts/build-mobile-runtime.ts' ||
        file === 'scripts/pr/run-mobile-checks.ts' ||
        file === '.github/workflows/pr-quality.yml' ||
        file === '.github/workflows/nightly-quality.yml'
      )),
      server: selectionFiles.some((file) => (
        file.startsWith('src/') || rootTestInputs.has(file) || startsWithAny(file, rootSupportPrefixes) ||
        nativeWorkerExactPaths.has(file)
      )),
      adapters: touchesDependencyPatch || selectionFiles.some((file) => (
        (file.startsWith('adapters/') && !isAgentInstructionPath(file)) ||
        file === 'scripts/whatsapp-runtime.ts' ||
        file === 'package.json' || file === 'bun.lock' ||
        file === '.github/workflows/pr-quality.yml'
      )),
      desktopNative: touchesDesktopNative,
      providerContract: touchesProviderContract,
      chatContract: touchesChatContract,
      agentFlow: touchesAgentFlow,
      agentE2e: touchesAgentE2e,
      harness: selectionFiles.some((file) => file.startsWith('harness/') || harnessExactPaths.has(file)),
      persistence: touchesPersistence,
      localIndex: touchesLocalIndex,
      policy: touchesPolicy,
      docs: areas.has('docs'),
      coverage: touchesCoverage,
    },
  }
}

/** Individual `@login` owners in a CODEOWNERS file, lowercased. Team handles and emails never match an author. */
export function codeOwnerLogins(codeowners: string) {
  const logins = new Set<string>()
  for (const line of codeowners.split(/\r?\n/)) {
    const content = line.replace(/#.*$/, '').trim()
    if (!content) continue
    for (const token of content.split(/\s+/).slice(1)) {
      if (/^@[A-Za-z0-9-]+$/.test(token)) logins.add(token.slice(1).toLowerCase())
    }
  }
  return [...logins].sort()
}

function parseArgs(argv: string[]) {
  const args = new Map<string, string>()

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) {
      continue
    }

    const next = argv[index + 1]
    if (next && !next.startsWith('--')) {
      args.set(arg, next)
      index += 1
    } else {
      args.set(arg, 'true')
    }
  }

  return args
}

function readListFile(path: string) {
  if (!existsSync(path)) {
    throw new Error(`Missing file: ${path}`)
  }

  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function formatSummary(result: ChangePolicyResult) {
  const lines = [
    'PR change policy',
    `  Areas: ${result.areas.length ? result.areas.join(', ') : 'none'}`,
    `  Labels: ${result.labels.length ? result.labels.join(', ') : 'none'}`,
    `  Checks: desktop=${result.checks.desktop}, mobile=${result.checks.mobile}, server=${result.checks.server}, adapters=${result.checks.adapters}, desktopNative=${result.checks.desktopNative}, providerContract=${result.checks.providerContract}, chatContract=${result.checks.chatContract}, agentFlow=${result.checks.agentFlow}, agentE2e=${result.checks.agentE2e}, harness=${result.checks.harness}, persistence=${result.checks.persistence}, localIndex=${result.checks.localIndex}, policy=${result.checks.policy}, docs=${result.checks.docs}, coverage=${result.checks.coverage}`,
  ]

  if (result.cliCoreOverride) {
    lines.push(`  CLI core override: ${result.cliCoreOverride}`)
  }

  if (result.cliCoreFiles.length > 0) {
    lines.push('  CLI core files:')
    for (const file of result.cliCoreFiles) {
      lines.push(`    - ${file}`)
    }
  }

  if (result.coveragePolicyFiles.length > 0) {
    lines.push('  Coverage policy files:')
    for (const file of result.coveragePolicyFiles) {
      lines.push(`    - ${file}`)
    }
  }

  if (result.missingTestSignals.length > 0) {
    lines.push('  Missing test signals:')
    for (const signal of result.missingTestSignals) {
      lines.push(`    - ${signal}`)
    }
  }

  if (result.blockingReasons.length > 0) {
    lines.push('  Blocked:')
    for (const reason of result.blockingReasons) {
      lines.push(`    - ${reason}`)
    }
  }

  return lines.join('\n')
}

// The CI diff includes both sides of renames. Keep the full plan for a missing
// file, an excluded test, a shared import, or any uncertainty about the graph.
export function canFocusSkillTests(files: string[], dependents: string[]) {
  if (files.length !== 1 || dependents.length > 0) return false
  const file = files[0]!
  return /^src\/skills\/(?:bundled\/|__tests__\/)?[\w.-]+\.test\.ts$/.test(file) &&
    lstatSync(file, { throwIfNoEntry: false })?.isFile() === true &&
    !quarantinedPathSet().has(file)
}

export function requiresSwift(result: ChangePolicyResult, dependents: string[]) {
  const paths = [...result.files, ...dependents]
  if (paths.some(file => file.startsWith('scripts/pr/run-swift-checks'))) return true
  // Shared protocol, build configuration and unknown native inputs stay broad.
  return result.checks.desktopNative && paths.some(file => (
    !file.startsWith('native/agent-desktop/crates/windows/') &&
    !file.startsWith('native/agent-desktop/crates/linux/') &&
    file !== 'desktop/scripts/build-windows-x64.ps1' &&
    file !== 'desktop/scripts/build-linux.sh'
  ))
}

type Check = keyof ChangePolicyResult['checks']

export function buildChangePlan(files: string[], labels: string[], options: {
  author?: string
  codeOwners?: string[]
  verifyTestFiles?: boolean
  dependencyGraph?: boolean
  focusSkillTests?: boolean
} = {}) {
  const dependency = dependentFilesForChangeSet(process.cwd(), files, { enabled: options.dependencyGraph })
  const result = evaluateChangePolicy(files, labels, dependency.dependents, options)
  const skillTests = !!options.focusSkillTests && options.dependencyGraph !== false &&
    !dependency.degraded && canFocusSkillTests(files, dependency.dependents)
  if (skillTests) {
    result.checks.server = false
    result.checks.agentE2e = false
  }
  const direct = dependency.dependents.length ? evaluateChangePolicy(files).checks : result.checks
  const selectedBy: Partial<Record<Check, 'path' | 'importer' | 'fallback'>> = {}
  for (const key of Object.keys(result.checks) as Check[]) {
    if (result.checks[key]) selectedBy[key] = direct[key] ? 'path' : dependency.degraded ? 'fallback' : 'importer'
  }
  // Follow production code to either side of the phone connection. Shared
  // mock fixtures imported by unrelated tests do not select a mobile build.
  const mobileRuntimeSmoke = dependency.degraded ||
    result.files.some(isMobileRuntimeInput) ||
    dependency.dependents.includes(mobileLauncher) ||
    (result.files.some(file => file.startsWith('mobile/')) && dependency.dependents.includes(mobileSmoke))
  return { result, dependency, selectedBy, skillTests, mobileRuntimeSmoke, swift: requiresSwift(result, dependency.dependents) }
}

function writeGithubOutputs({ result, skillTests, mobileRuntimeSmoke, swift, selectedBy }: ReturnType<typeof buildChangePlan>) {
  const outputPath = process.env.GITHUB_OUTPUT
  if (!outputPath) {
    return
  }

  const outputs = {
    areas: result.areas.join(','),
    area_labels: result.areaLabels.join(','),
    blocked: String(result.blocked),
    required_approval_labels: JSON.stringify(result.requiredApprovalLabels),
    selected_by: JSON.stringify(selectedBy),
    blocking_reasons: result.blockingReasons.join(' | '),
    cli_core_override: result.cliCoreOverride ?? '',
    desktop_checks: String(result.checks.desktop),
    mobile_checks: String(result.checks.mobile),
    mobile_runtime_smoke: String(mobileRuntimeSmoke),
    server_checks: String(result.checks.server),
    skill_tests: String(skillTests),
    swift_checks: String(swift),
    adapter_checks: String(result.checks.adapters),
    desktop_native_checks: String(result.checks.desktopNative),
    provider_contract_checks: String(result.checks.providerContract),
    chat_contract_checks: String(result.checks.chatContract),
    agent_flow_checks: String(result.checks.agentFlow),
    agent_e2e_checks: String(result.checks.agentE2e),
    harness_checks: String(result.checks.harness),
    persistence_checks: String(result.checks.persistence),
    local_index_checks: String(result.checks.localIndex),
    policy_checks: String(result.checks.policy),
    docs_checks: String(result.checks.docs),
    coverage_checks: String(result.checks.coverage),
  }

  appendFileSync(
    outputPath,
    Object.entries(outputs)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n') + '\n',
  )
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2))
  const filesPath = args.get('--files')
  const files0Path = args.get('--files0')
  const labelsPath = args.get('--labels-file')
  const labelsArg = args.get('--labels')
  const authorPath = args.get('--author-file')
  const codeOwnersPath = args.get('--codeowners-file')

  if ((!filesPath && !files0Path) || (filesPath && files0Path)) {
    console.error('Usage: bun run scripts/pr/change-policy.ts (--files <changed-files.txt> | --files0 <changed-files.nul>) [--labels-file <labels.txt>] [--author-file <author.txt> --codeowners-file <base CODEOWNERS>]')
    process.exit(2)
  }

  const files = files0Path ? parseGitPaths(readFileSync(files0Path)) : readListFile(filesPath!)
  const labels = labelsPath
    ? readListFile(labelsPath)
    : labelsArg?.split(',').map((label) => label.trim()).filter(Boolean) ?? []

  // Both files are optional: a push, or a local run, has no PR author.
  const author = authorPath && existsSync(authorPath) ? readFileSync(authorPath, 'utf8').trim() : undefined
  const codeOwners = codeOwnersPath && existsSync(codeOwnersPath) ? codeOwnerLogins(readFileSync(codeOwnersPath, 'utf8')) : []
  const plan = buildChangePlan(files, labels, {
    author, codeOwners, verifyTestFiles: !!files0Path,
    dependencyGraph: !args.has('--no-dependency-graph'),
    focusSkillTests: args.has('--focus-skill-tests') && !!files0Path,
  })
  const { result, dependency, skillTests, swift } = plan
  if (dependency.degraded) {
    console.warn(`[change-policy] dependency graph unavailable (${dependency.reason}); selecting every surface check.`)
  }
  if (skillTests) {
    console.log('  Independent skill test: running the complete skills module in place of server shards and agent E2E.')
  }
  console.log(formatSummary(result))
  console.log('  Workflow checks: skill-tests=' + skillTests + ', swift=' + swift + ', mobile-runtime-smoke=' + plan.mobileRuntimeSmoke)
  console.log(`  Dependent files: ${dependency.dependents.length}${dependency.degraded ? ' (degraded fallback)' : ''}`)
  console.log('  Selection reasons:', JSON.stringify(plan.selectedBy))
  writeGithubOutputs(plan)

  if (args.has('--plan-only') && process.env.GITHUB_EVENT_NAME === 'pull_request') {
    for (const reason of result.blockingReasons) {
      console.log(`::warning title=PR approval pending::${reason}`)
    }
  }

  if (result.blocked && !args.has('--plan-only')) {
    process.exit(1)
  }
}
