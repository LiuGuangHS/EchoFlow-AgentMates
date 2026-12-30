import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { lanesForMode } from '../quality-gate/modes'
import { evaluateChangePolicy } from './change-policy'
import { localChangePlan, localCheckCommands } from './local-checks'

test('explicit local paths route a deleted test without accepting it as a regression', async () => {
  const service = 'src/server/services/sessionService.ts'
  const deleted = 'src/server/__tests__/provider-retired.test.ts'
  const actual = 'src/server/services/sessionService.archivePagination.test.ts'
  const missing = await localChangePlan([service, deleted], [], false)
  expect(missing.selectedBy.providerContract).toBe('path')
  expect(missing.result.requiredApprovalLabels).toContain('allow-missing-tests')
  const present = await localChangePlan([service, deleted, actual], [], false)
  expect(present.result.requiredApprovalLabels).not.toContain('allow-missing-tests')
})

test('local argv mapping covers every impact-required PR command, without unconditional governance lanes', () => {
  const { checks } = evaluateChangePolicy([
    'package.json', 'desktop/src/view.test.tsx', 'src/server/ws/events.test.ts',
    'src/server/services/providerService.test.ts', 'adapters/fixture.test.ts',
    'src/server/__tests__/persistence-upgrade.test.ts',
    'src/server/services/localIndex/managedDatabasePath.ts',
  ])
  expect(Object.values(checks).every(Boolean)).toBe(true)
  const commands = localCheckCommands(checks).map(command => command.join(' '))
  const required = lanesForMode('pr')
    .filter(lane => lane.impactRequiredCheck && lane.requiredForModes.includes('pr'))
    .map(lane => lane.impactRequiredCheck!)
  expect([...commands].sort()).toEqual(required.sort())
  expect(commands[0]).toBe('bun run check:policy')
  expect(commands.at(-1)).toBe('bun run check:coverage')
  expect(localCheckCommands(evaluateChangePolicy([]).checks)).toEqual([])
})

test('runs the lightweight index corpus in policy and isolates the 10k filesystem mocks', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
  const policy = scripts['check:policy'].split(/\s+/)
  expect(policy).toContain('./scripts/perf/local-index-corpus.test.ts')
  expect(policy).not.toContain('./scripts/perf/local-index-acceptance.test.ts')
  expect(scripts['check:local-index']).toBe('bun test ./scripts/perf/local-index-acceptance.test.ts')
})

test.each([
  'src/server/services/localIndex/managedDatabasePath.ts',
  'scripts/perf/local-index-acceptance.test.ts',
  'scripts/perf/local-index-benchmark.ts',
  'scripts/perf/local-index-corpus.ts',
  'scripts/perf/local-index-corpus.test.ts',
])('selects exactly one independent index acceptance process for %s', file => {
  const commands = localCheckCommands(evaluateChangePolicy([file]).checks)
  expect(commands.filter(argv => argv.includes('check:local-index'))).toEqual([['bun', 'run', 'check:local-index']])
})

test('skips the index acceptance process on documentation-only changes', () => {
  const { checks } = evaluateChangePolicy(['docs/desktop/sessions.md'])
  expect(localCheckCommands(checks).flat()).not.toContain('check:local-index')
})

test('coverage remains separately selectable so check:pr can explicitly exclude it', () => {
  const checks = { ...evaluateChangePolicy([]).checks, coverage: true }
  expect(localCheckCommands(checks)).toEqual([['bun', 'run', 'check:coverage']])
  expect(localCheckCommands({ ...checks, coverage: false })).toEqual([])
})
