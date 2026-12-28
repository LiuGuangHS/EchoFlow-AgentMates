#!/usr/bin/env bun

import { writeFileSync } from 'node:fs'
import { evaluateChangePolicy, type ChangePolicyResult } from './change-policy'
import { changedFilesForLocalPrCheck } from './changed-files'
import { localCheckCommands } from './local-checks'
import { dependentFilesForChangeSet } from './module-graph'

export type ImpactPlan = Pick<ChangePolicyResult, 'areas' | 'labels' | 'blocked' | 'blockingReasons' | 'checks'> & {
  schemaVersion: 1
  changedFiles: number
  testCoverageSignals: string[]
  riskNotes: string[]
}

function parseListArg(name: string) {
  const index = process.argv.indexOf(name)
  if (index === -1) {
    return []
  }

  const value = process.argv[index + 1]
  if (!value || value.startsWith('--')) {
    return []
  }

  return value.split(',').map((item) => item.trim()).filter(Boolean)
}

async function changedFiles() {
  const files = parseListArg('--files')
  return changedFilesForLocalPrCheck(files)
}

function changedProductionFiles(files: string[], predicate: (file: string) => boolean) {
  return files.filter((file) => (
    predicate(file) &&
    /\.[cm]?[jt]sx?$/.test(file) &&
    !/\.test\.[cm]?[jt]sx?$/.test(file) &&
    !file.includes('/__tests__/') &&
    !file.includes('/fixtures/')
  ))
}

function coverageWarnings(files: string[]) {
  const warnings: string[] = []
  const agentRuntimeProd = changedProductionFiles(files, (file) => (
    file.startsWith('src/server/ws/') ||
    file.startsWith('src/server/services/conversation') ||
    file.startsWith('src/tools/') ||
    file.startsWith('src/utils/')
  ))

  if (agentRuntimeProd.length > 0) {
    warnings.push('Agent/model runtime path changed: prefer request-shape/mock tests in PR and maintainer live-model smoke before release.')
  }

  return warnings
}

function riskNotes(files: string[]) {
  const notes: string[] = []

  if (files.some((file) => file.startsWith('desktop/src-tauri/') || file.startsWith('desktop/electron/'))) {
    notes.push('Desktop native host code changed: check sidecar build, Electron IPC, packaging config, and runtime smoke output closely.')
  }
  if (files.some((file) => file.startsWith('desktop/src/stores/') || file.startsWith('desktop/src/api/'))) {
    notes.push('Desktop state/API layer changed: verify store persistence, WebSocket behavior, and startup errors.')
  }
  if (files.some((file) => file.startsWith('src/server/ws/') || file.startsWith('src/server/services/conversation'))) {
    notes.push('Session runtime changed: review reconnect, startup diagnostics, provider selection, and thinking settings.')
  }
  if (files.some((file) => file.includes('provider') || file.includes('WebSearchTool'))) {
    notes.push('Provider/search behavior changed: PR gate uses mock tests; live-provider tests should stay maintainer-only.')
  }
  if (files.some((file) => file.startsWith('.github/workflows/') || file.startsWith('scripts/pr/'))) {
    notes.push('CI/policy changed: inspect the PR workflow behavior itself, not just application tests.')
  }

  return notes
}

const labels = [
  ...parseListArg('--labels'),
  ...(process.env.PR_LABELS?.split(',').map((label) => label.trim()).filter(Boolean) ?? []),
]

if (process.env.ALLOW_CLI_CORE_CHANGE === '1') {
  labels.push('allow-cli-core-change')
}
if (process.env.ALLOW_MISSING_TESTS === '1') {
  labels.push('allow-missing-tests')
}
if (process.env.ALLOW_COVERAGE_BASELINE_CHANGE === '1') {
  labels.push('allow-coverage-baseline-change')
}

const files = await changedFiles()
const dependency = dependentFilesForChangeSet(process.cwd(), files, {
  enabled: !process.argv.includes('--no-dependency-graph'),
})
const result = evaluateChangePolicy(files, labels, dependency.dependents)
const testSignalStatus = result.labels.includes('allow-missing-tests') ? 'OVERRIDDEN' : 'BLOCKING'
const signals = [
  ...result.missingTestSignals.map(signal => `${testSignalStatus}: ${signal}`),
  ...coverageWarnings(result.files),
]
const notes = riskNotes(result.files)
const plan: ImpactPlan = {
  schemaVersion: 1,
  changedFiles: result.files.length,
  areas: result.areas,
  labels: result.labels,
  blocked: result.blocked,
  blockingReasons: result.blockingReasons,
  checks: result.checks,
  testCoverageSignals: signals.length ? signals : ['No obvious missing-test signal from changed paths.'],
  riskNotes: notes.length ? notes : ['No special risk notes from changed paths.'],
}

const planPath = process.env.QUALITY_GATE_IMPACT_PLAN_PATH
if (planPath) writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n', { flag: 'wx' })
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(plan, null, 2))
} else {
  printMarkdown()
}

function printMarkdown() {
  console.log('# PR impact report')
  console.log('')
  console.log(`Changed files: ${plan.changedFiles}`)
  console.log(`Areas: ${plan.areas.length ? plan.areas.join(', ') : 'none'}`)
  console.log(`Labels: ${plan.labels.length ? plan.labels.join(', ') : 'none'}`)
  console.log(`Blocked: ${plan.blocked ? 'yes' : 'no'}`)

  if (plan.blocked) {
    console.log('Blocking reasons:')
    for (const reason of plan.blockingReasons) {
      console.log(`- ${reason}`)
    }
  }

  console.log('')
  console.log('## Required local checks')
  for (const command of localCheckCommands(plan.checks)) {
    console.log(`- \`${command.join(' ')}\``)
  }

  console.log('')
  console.log('## Cross-surface impact')
  if (dependency.degraded) {
    console.log(`- Dependency graph unavailable (${dependency.reason}); every surface check was selected as a safe fallback.`)
  } else if (dependency.dependents.length === 0) {
    console.log('- No file outside the diff imports a changed file.')
  } else {
    const pathOnly = evaluateChangePolicy(files, labels)
    const widened = (Object.keys(result.checks) as Array<keyof typeof result.checks>)
      .filter((check) => result.checks[check] && !pathOnly.checks[check])
    console.log(`- ${dependency.dependents.length} file(s) outside the diff import a changed file.`)
    if (widened.length === 0) {
      console.log('- Path-based routing already covered every importing surface.')
    } else {
      for (const check of widened) {
        const example = dependency.dependents.find((file) => (
          check === 'desktop' ? file.startsWith('desktop/src/')
            : check === 'desktopNative' ? file.startsWith('desktop/electron/') || file.startsWith('desktop/scripts/')
              : check === 'mobile' ? file.startsWith('mobile/')
                : check === 'adapters' ? file.startsWith('adapters/')
                  : check === 'server' ? file.startsWith('src/')
                    : check === 'harness' ? file.startsWith('harness/')
                      : true
        ))
        console.log(`- Selected \`${check}\` because a changed file is imported by \`${example ?? dependency.dependents[0]}\`.`)
      }
    }
  }

  console.log('')
  console.log('## Test coverage signals')
  for (const signal of plan.testCoverageSignals) {
    console.log(`- ${signal}`)
  }

  console.log('')
  console.log('## Risk notes')
  for (const note of plan.riskNotes) {
    console.log(`- ${note}`)
  }

  console.log('')
  console.log('## Agent/model testing policy')
  console.log('- Default PR gate should not call real models or live providers.')
  console.log('- Cover agent behavior with mock CLI, request-shape assertions, transcript fixtures, and provider capability tests.')
  console.log('- Run live-model smoke tests only in maintainer-controlled workflows with secrets, rate limits, and explicit labels.')
}
