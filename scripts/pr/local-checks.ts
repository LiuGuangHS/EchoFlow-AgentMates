import { buildChangePlan, type ChangePolicyResult } from './change-policy'
import { changedFilesForLocalPrCheck } from './changed-files'

export async function localChangePlan(explicitFiles: string[], labels: string[] = [], dependencyGraph = true) {
  const files = await changedFilesForLocalPrCheck(explicitFiles)
  const approvals = [...labels, ...(process.env.PR_LABELS?.split(',') ?? [])]
  if (process.env.ALLOW_CLI_CORE_CHANGE === '1') approvals.push('allow-cli-core-change')
  if (process.env.ALLOW_MISSING_TESTS === '1') approvals.push('allow-missing-tests')
  if (process.env.ALLOW_COVERAGE_BASELINE_CHANGE === '1') approvals.push('allow-coverage-baseline-change')
  return buildChangePlan(files, approvals, { dependencyGraph, verifyTestFiles: explicitFiles.length === 0 })
}

export const localChecks = [
  ['policy', 'policy-checks', ['bun', 'run', 'check:policy']],
  ['localIndex', 'local-index-checks', ['bun', 'run', 'check:local-index']],
  ['desktop', 'desktop-checks', ['bun', 'run', 'check:desktop']],
  ['mobile', 'mobile-checks', ['bun', 'run', 'check:mobile']],
  ['server', 'server-checks', ['bun', 'run', 'check:server']],
  ['providerContract', 'provider-contract-checks', ['bun', 'run', 'check:provider-contract']],
  ['chatContract', 'chat-contract-checks', ['bun', 'run', 'check:chat-contract']],
  ['agentFlow', 'agent-flow-checks', ['bun', 'run', 'check:agent-flow']],
  ['agentE2e', 'agent-e2e-checks', ['bun', 'run', 'check:agent-e2e']],
  ['harness', 'harness-checks', ['bun', 'run', '--cwd', 'harness', 'test']],
  ['harness', 'harness-audit', ['bun', 'run', 'audit:harness']],
  ['adapters', 'adapter-checks', ['bun', 'run', 'check:adapters']],
  ['desktopNative', 'native-checks', ['bun', 'run', 'check:native']],
  ['persistence', 'persistence-upgrade', ['bun', 'run', 'check:persistence-upgrade']],
  ['docs', 'docs-checks', ['bun', 'run', 'check:docs']],
  ['coverage', 'coverage', ['bun', 'run', 'check:coverage']],
] as const satisfies ReadonlyArray<readonly [keyof ChangePolicyResult['checks'], string, readonly string[]]>

export function routedCommand(id: typeof localChecks[number][1]) {
  const entry = localChecks.find(([, lane]) => lane === id)
  if (!entry) throw new Error(`Missing local check for ${id}`)
  const command = [...entry[2]]
  return { id, kind: 'command' as const, command, impactRequiredCheck: command.join(' ') }
}

export function localCheckCommands(checks: ChangePolicyResult['checks']): string[][] {
  return localChecks.filter(([check]) => checks[check]).map(([, , command]) => [...command])
}
