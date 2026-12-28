#!/usr/bin/env bun

import { join } from 'node:path'
import { contractSuites, runContractTests, verifyContractPlan } from './contract-tests'

const root = join(import.meta.dir, '..', '..')
// Keep this lane deterministic. Real credentials and third-party connectivity
// belong to the trusted provider-smoke lanes, never to external PR checks.
const testFiles = Object.keys(contractSuites.provider)
const completed: string[] = []
verifyContractPlan('provider', testFiles)
for (const testFile of testFiles) {
  console.log(`\n[provider-contract] ${testFile}`)
  const exitCode = await runContractTests(root, [testFile], 'bun')
  if (exitCode !== 0) {
    process.exit(exitCode)
  }
  completed.push(testFile)
}

verifyContractPlan('provider', completed)
console.log(`\n[provider-contract] ${testFiles.length} deterministic suites passed`)
