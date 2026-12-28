import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { evaluateChangePolicy } from './change-policy'

// The scope job also runs the base revision of this file against the candidate.
// Assert only the protections that have previously disappeared during integration.
test.each([
  ['desktop/sidecars/launcherRouting.ts', { desktopNative: true }],
  ['desktop/sidecars/voiceWorker.test.ts', { desktop: true, desktopNative: true }],
  ['desktop/build/installer.nsh', { persistence: true }],
  ['desktop/scripts/windows-installer-smoke.ps1', { desktopNative: true, policy: true }],
  ['harness/src/nativeWorker.js', { harness: true, server: true, desktopNative: true }],
  ['scripts/mobile-runtime.ts', { mobile: true }],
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

const tabStore = 'desktop/src/stores/tabStore.ts'
const tabRegression = 'desktop/src/stores/tabStore.test.ts'

test.each([
  { files: [tabStore], reason: 'path' },
  { files: [tabStore, tabRegression], reason: 'path' },
  { files: [tabStore, tabRegression, 'desktop/src/lib/tabBehavior.ts'], reason: 'path' },
  { files: ['desktop/src/lib/tabBehavior.ts', 'desktop/src/lib/tabBehavior.test.ts'], reason: 'path' },
  { files: ['desktop/src/lib/legacyPreferenceMigration.ts', 'desktop/src/lib/legacyPreferenceMigration.test.ts'], reason: 'path' },
  { files: ['desktop/src/theme/globals.css'], reason: undefined },
])('preserves direct persistence selection for %j', async ({ files, reason }) => {
  const { buildChangePlan } = await import('./change-policy')
  const plan = buildChangePlan([...files], [], { dependencyGraph: true, verifyTestFiles: true })
  expect(plan.dependency.degraded).toBe(false)
  expect(plan.selectedBy.persistence).toBe(reason)
})
