import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rootBunTestFilter } from './bun-test-filter'
import { createSandboxedTestEnvironment, removeTestSandbox } from './test-environment'

// Bind each required behavior to its file. Passing neighbors cannot replace it.
const requiredTests: Record<string, string[]> = {
  'src/server/__tests__/echoflowsihub-app-oauth.test.ts': [
    'echoflowsihub app OAuth > the URL opened by Electron satisfies the dedicated app registration before token exchange',
    'echoflowsihub app OAuth > keeps pre-channel OAuth sessions usable through refresh until reauthorization',
  ],
  'src/server/services/conversationService.providerCredentials.test.ts': [
    'a bound SiHub route checks the current grant and cannot follow a new authorization',
  ],
  'src/pages/EmptySession.test.tsx': [
    'EmptySession > creates a new session with the draft Auto permission mode',
  ],
}

function elements(node: Bun.XML.Node) {
  return node.children.filter((child): child is Bun.XML.Node => typeof child !== 'string' && 'name' in child)
}

// Bun nests describe blocks, Vitest puts the full name on each JUnit testcase.
function testCases(suite: Bun.XML.Node, prefix = ''): { name: string, skipped: boolean }[] {
  return elements(suite).flatMap(child => {
    const name = prefix + child.attributes.name
    if (child.name === 'testsuite') return testCases(child, name + ' > ')
    if (child.name !== 'testcase') return []
    const result = elements(child)
    if (!child.attributes.name || result.some(item => item.name === 'failure' || item.name === 'error')) {
      throw new Error(`Invalid or failed contract test: ${name}`)
    }
    return [{ name, skipped: result.some(item => item.name === 'skipped') }]
  })
}

function verifyReport(path: string, files: string[]) {
  if (!existsSync(path)) throw new Error(`Missing contract report for ${files.join(', ')}`)
  const report = Bun.XML.parse(readFileSync(path), { compact: false })
  const suites = elements(report).filter(node => node.name === 'testsuite')
  if (report.name !== 'testsuites' || suites.length !== files.length || !files.length) {
    throw new Error(`Expected a contract report for exactly ${files.join(', ')}`)
  }
  for (const file of files) {
    const suite = suites.find(node => node.attributes.name?.replaceAll('\\', '/') === file)
    if (!suite) throw new Error(`Missing contract results for ${file}`)
    const cases = testCases(suite)
    if (cases.length !== Number(suite.attributes.tests)) throw new Error(`Incomplete contract results for ${file}`)
    if (!cases.some(test => !test.skipped)) throw new Error(`No passing tests for ${file}`)
    for (const name of requiredTests[file] ?? []) {
      const matches = cases.filter(test => test.name === name)
      if (matches.length !== 1 || matches[0].skipped) {
        throw new Error(`Expected one passing contract test in ${file}: ${name}`)
      }
    }
  }
}

export async function runContractTests(cwd: string, files: string[], runner: 'bun' | 'vitest') {
  const home = mkdtempSync(join(tmpdir(), 'agentmates-contract-'))
  try {
    const report = join(home, 'results.xml')
    const args = runner === 'bun'
      ? ['test', ...files.map(rootBunTestFilter), '--reporter=junit', `--reporter-outfile=${report}`]
      : ['run', 'test', '--', '--run', ...files, '--reporter=default', '--reporter=junit', `--outputFile.junit=${report}`]
    const proc = Bun.spawn(['bun', '--no-env-file', ...args], {
      cwd,
      env: createSandboxedTestEnvironment(home),
      stdout: 'inherit',
      stderr: 'inherit',
    })
    const exitCode = await proc.exited
    if (exitCode !== 0) return exitCode
    verifyReport(report, files)
    return 0
  } finally {
    removeTestSandbox(home, 'contract tests')
  }
}
