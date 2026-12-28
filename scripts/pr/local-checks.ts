import type { ChangePolicyResult } from './change-policy'

export const localChecks: Array<[check: keyof ChangePolicyResult['checks'], laneId: string, argv: string[]]> = [
  ['policy', 'policy-checks', ['bun', 'run', 'check:policy']],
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
]

export function localCheckCommands(checks: ChangePolicyResult['checks']): string[][] {
  return localChecks.filter(([check]) => checks[check]).map(([, , command]) => command)
}
