#!/usr/bin/env bun

import { resolve } from 'node:path'
import { runContractTests, verifyContractPlan } from './contract-tests'

interface ContractSuite {
  name: string
  cwd: string
  runner: 'bun' | 'vitest'
  files: string[]
}

const root = resolve(import.meta.dir, '../..')
const suites: ContractSuite[] = [
  {
    name: 'desktop and mobile approval handoff contracts',
    cwd: root,
    runner: 'bun',
    files: ['scripts/pr/approval-handoff.test.ts'],
  },
  {
    name: 'server WebSocket handler contracts',
    cwd: root,
    runner: 'bun',
    files: ['src/server/__tests__/websocket-handler.test.ts'],
  },
  {
    name: 'server mock CLI conversation contracts',
    cwd: root,
    runner: 'bun',
    files: ['src/server/__tests__/conversations.test.ts'],
  },
  {
    name: 'desktop transport, store, SiHub login, and first-turn contracts',
    cwd: resolve(root, 'desktop'),
    runner: 'vitest',
    files: [
      'src/api/websocket.test.ts',
      'src/stores/chatStore.test.ts',
      'src/components/settings/EchoFlowAPIOfficialLogin.test.tsx',
      'src/pages/EmptySession.test.tsx',
    ],
  },
]

function formatDuration(startedAt: number): string {
  return `${((performance.now() - startedAt) / 1000).toFixed(1)}s`
}

verifyContractPlan('chat', suites.flatMap(suite => suite.files))
const runStartedAt = performance.now()
const completed: string[] = []

for (const [index, suite] of suites.entries()) {
  const suiteStartedAt = performance.now()
  console.log(`\n[chat-contract] ${index + 1}/${suites.length}: ${suite.name}`)
  console.log(`[chat-contract] cwd: ${suite.cwd}`)
  console.log(`[chat-contract] ${suite.runner}: ${suite.files.join(' ')}`)
  const exitCode = await runContractTests(suite.cwd, suite.files, suite.runner)

  if (exitCode !== 0) {
    console.error(
      `[chat-contract] FAILED: ${suite.name} (exit ${exitCode}, ${formatDuration(suiteStartedAt)})`,
    )
    process.exit(exitCode)
  }

  completed.push(...suite.files)
  console.log(`[chat-contract] PASSED: ${suite.name} (${formatDuration(suiteStartedAt)})`)
}

verifyContractPlan('chat', completed)
console.log(`\n[chat-contract] All chat contract suites passed (${formatDuration(runStartedAt)}).`)
