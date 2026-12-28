#!/usr/bin/env bun

import { localChangePlan, localCheckCommands } from './local-checks'

async function run(cmd: string[], options: { optional?: boolean } = {}) {
  console.log(`\n$ ${cmd.join(' ')}`)
  const proc = Bun.spawn(cmd, {
    stdout: 'inherit',
    stderr: 'inherit',
  })
  const code = await proc.exited

  if (code !== 0 && !options.optional) {
    process.exit(code)
  }

  return code
}

const explicit = process.argv.slice(2).filter((arg) => !arg.startsWith('--'))
const { result, dependency } = await localChangePlan(explicit)
if (dependency.degraded) {
  console.warn(`[check:pr] dependency graph unavailable (${dependency.reason}); selecting every surface check.`)
}

console.log('PR local check plan')
console.log(`  Files: ${result.files.length}`)
console.log(`  Areas: ${result.areas.length ? result.areas.join(', ') : 'none'}`)

if (result.blockingReason) {
  console.error('\nBlocked:')
  for (const reason of result.blockingReasons) {
    console.error(`- ${reason}`)
  }
  console.error('Use ALLOW_CLI_CORE_CHANGE=1, ALLOW_MISSING_TESTS=1, or ALLOW_COVERAGE_BASELINE_CHANGE=1 only after maintainer approval.')
  process.exit(1)
}

// Keep the legacy check:pr coverage exclusion; impact still reports that lane.
for (const command of localCheckCommands({ ...result.checks, coverage: false })) {
  await run(command)
}

console.log('\nPR local checks completed.')
