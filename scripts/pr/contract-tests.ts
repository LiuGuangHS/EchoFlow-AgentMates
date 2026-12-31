import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { rootBunTestFilter } from './bun-test-filter'
import { createSandboxedTestEnvironment, removeTestSandbox } from './test-environment'

// Bind each required behavior to its file. Passing neighbors cannot replace it.
const providerTests: Record<string, string[]> = {
  'src/server/__tests__/provider-settings-isolation.test.ts': [],
  'src/server/__tests__/provider-presets.test.ts': [],
  'src/server/__tests__/provider-runtime-env.test.ts': [
    ...['PowerShell BOM', 'PowerShell UTF-16LE', 'invalid UTF-8', 'duplicate key']
      .map(encoding => `synchronous provider readers handle ${encoding} consistently`),
    'native model selection only accepts known model slots',
    'native model fingerprints ignore proxy extensions and track effective overrides',
    'clears prior account aliases from managed settings and the next runtime while preserving custom environment',
  ].map(name => 'providerRuntimeEnv > ' + name),
  'src/server/__tests__/provider-write-guard.test.ts': [
    'provider write guard accepts legacy snapshots and distinguishes missing from malformed env',
    'provider write guard preserves a post-startup unknown proxy mode',
    'provider write guard preserves a post-startup string env',
  ],
  'src/server/__tests__/provider-echoflow-browser-auth.test.ts': [
    'browser sign-in recovers an expired desktop session through free model setup',
  ],
  'src/server/services/echoFlowMainFreeService.test.ts': [
    'free setup waits for device approval before creating a missing call token',
    'concurrent free setup shares one creation while keeping separate model choices',
    'free setup never replays an uncertain create and can use a later confirmed token',
    'free setup rejects a retired explicit choice even when another model is still available',
  ].map(name => 'main free-tier service > ' + name),
  'src/server/__tests__/echoflowsihub-app-oauth.test.ts': [
    'the URL opened by Electron satisfies the dedicated app registration before token exchange',
    'keeps pre-channel OAuth sessions usable through refresh until reauthorization',
    'coalesces expired requests and persists rotation before retrying a temporarily unavailable /me',
    'browser callback returns the authorization code to the initiating desktop for one exchange',
    'retries only the catalog after a browser exchange and commits the grant once',
    'cancelling a catalog retry rejects a late success and revokes once',
    'edits only a verified binding, preserves the model on reauthorization and rejects protocol conflicts',
    'the first SiHub turn uses the selected model and cannot replay after an account switch',
    'invalidates revoked grants and changed bindings and never retries a rejected inference',
    'logout cancels the pending browser grant and revokes both distinct refresh tokens',
    'equivalent sync keeps the in-flight response, tool continuation and next turn on the bound process',
    'cancellation during inference keeps the old route retired when the session reopens',
    'a pending SiHub process cannot inherit a replacement grant during startup',
    ...['reauthorize', 'switch', 'logout', 'protocol'].map(action => `${action} retires the previous SiHub route without replay`),
  ].map(name => 'echoflowsihub app OAuth > ' + name),
  'src/server/services/conversationService.providerCredentials.test.ts': [
    'a bound SiHub route checks the current grant and cannot follow a new authorization',
  ],
  'src/server/services/ccSwitchImport.test.ts': [],
  'src/server/services/providerModelCatalog.test.ts': [],
  'src/shared/modelReasoning.test.ts': [],
  'src/shared/modelApiFormats.test.ts': [],
  'src/server/proxy/upstreamHeaders.test.ts': [],
  'src/services/api/client.test.ts': [],
  'src/services/api/providerMedia/deepseek.test.ts': [],
  'src/services/api/providerMedia/fetch.test.ts': [],
  'scripts/quality-gate/mock-llm/providerMediaTransport.test.ts': [],
  'src/services/deepseekAuth/deepseekAuth.test.ts': [],
  'src/server/proxy/handlerProviderMedia.test.ts': [],
  'src/services/api/claudeRequiredThinking.test.ts': [],
  'src/services/compact/autoCompact.test.ts': [],
  'src/services/openaiAuth/client.test.ts': [],
  'src/services/openaiAuth/fetch.test.ts': [],
  'src/services/openaiAuth/models.test.ts': [],
  'src/services/openaiAuth/storage.test.ts': [],
  'src/utils/__tests__/providerManagedEnvCompat.test.ts': [],
  'src/utils/managedEnv.test.ts': ['applySafeConfigEnvironmentVariables', 'applyConfigEnvironmentVariables'].flatMap(apply => [
    `managedEnv > loads a PowerShell managed file and rejects damaged UTF-8 in [Function: ${apply}]`,
    `managedEnv > blocks an uncommitted provider route before applying process settings in [Function: ${apply}]`,
    `managedEnv > settings cannot re-enable interrupted turn recovery in a desktop SDK child in [Function: ${apply}]`,
  ]),
  'src/utils/model/modelContextWindows.test.ts': [],
  'src/server/__tests__/providers.test.ts': [],
  'src/server/services/providerRequestCompatibility.test.ts': [],
  'src/server/proxy/transform/requestCompatibility.test.ts': [],
  'src/server/proxy/handlerRequestCompatibility.test.ts': [],
  'src/server/proxy/protocolTrace.test.ts': [],
  'src/server/proxy/handlerProtocolTrace.test.ts': [],
  'src/server/proxy/streaming/openaiChatStreamToAnthropic.test.ts': [],
  'src/server/proxy/streaming/openaiResponsesContract.test.ts': [],
  'src/server/proxy/transform/openaiChatToAnthropic.test.ts': [],
  'src/services/api/outputBudget.test.ts': [],
  'src/services/api/streamResponseBoundary.test.ts': [],
  'src/utils/sideQuery.test.ts': [],
  'src/query/proxyToolCommit.test.ts': [],
  'src/server/__tests__/proxy-transform.test.ts': [],
  'src/server/__tests__/proxy-streaming.test.ts': [],
  'src/server/__tests__/network-settings.test.ts': [],
  'src/server/__tests__/proxy-network-settings.test.ts': [],
  'src/utils/proxy.test.ts': [],
}

const chatTests: Record<string, string[]> = {
  'scripts/pr/approval-handoff.test.ts': [
    ...['Read', 'instance-bound Read', 'AskUserQuestion', 'ExitPlanMode'].flatMap(tool =>
      ['dropped', 'before receipt', 'after receipt'].map(outcome =>
        `desktop consumes live and cold ${tool} approvals after a phone write (${outcome})`)),
    'desktop consumes live and cold mode-only ExitPlanMode approvals after a phone write (after receipt)',
  ],
  'src/server/__tests__/websocket-handler.test.ts': [],
  'src/server/__tests__/conversations.test.ts': [
    'WebSocket Chat Integration > should wait for a runtime restart queued during first-turn startup before sending that turn',
  ],
  'src/api/websocket.test.ts': [],
  'src/stores/chatStore.test.ts': [],
  'src/components/settings/EchoFlowAPIOfficialLogin.test.tsx': [
    'shows and completes dedicated browser authorization on the local browser host (retry: true)',
    'closes the local SiHub popup and cancels a late start after leaving settings',
    ...['callback failure', 'callback success', 'provider reload'].map(phase =>
      `keeps the new SiHub login when a cancelled attempt finishes during ${phase}`),
  ].map(name => 'EchoFlowAPIOfficialLogin > ' + name),
  'src/pages/EmptySession.test.tsx': [
    'EmptySession > creates a new session with the draft Auto permission mode',
    'EmptySession > checks the credentials of the model chosen in the draft, not the global default',
  ],
}

export const contractSuites = { provider: providerTests, chat: chatTests }

export function verifyContractPlan(lane: keyof typeof contractSuites, files: string[]) {
  const seen = new Set<string>()
  for (const file of files) {
    if (seen.has(file)) throw new Error(`Duplicate ${lane} contract suite: ${file}`)
    seen.add(file)
  }
  for (const file of Object.keys(contractSuites[lane])) {
    if (!seen.has(file)) throw new Error(`Missing required ${lane} contract suite: ${file}`)
  }
}

// Replay the base contract when a change edits the registry and its tests together.
if (import.meta.main) {
  const base: typeof import('./contract-tests') = await import(resolve(process.argv[2]))
  for (const lane of ['provider', 'chat'] as const) {
    const current = contractSuites[lane]
    base.verifyContractPlan(lane, Object.keys(current))
    // The first version of the verifier only exported the file-level check.
    for (const [file, tests] of Object.entries(base.contractSuites?.[lane] ?? {})) {
      for (const test of tests) {
        if (!current[file].includes(test)) throw new Error(`Missing required contract in ${file}: ${test}`)
      }
    }
  }
}

function elements(node: Bun.XML.Node) {
  return node.children.filter((child): child is Bun.XML.Node => typeof child !== 'string' && 'name' in child)
}

type ContractCase = { name: string, skipped: boolean }

function verifySummary(suite: Bun.XML.Node, cases: ContractCase[], startedAt: number) {
  const { name, timestamp, failures, errors, tests, skipped } = suite.attributes
  if (timestamp !== undefined && !(Date.parse(timestamp) >= startedAt)) throw new Error(`Stale contract results for ${name}`)
  if (Number(failures ?? 0) !== 0 || Number(errors ?? 0) !== 0) throw new Error(`Invalid or failed contract suite: ${name}`)
  if (Number(tests) !== cases.length || (skipped !== undefined && Number(skipped) !== cases.filter(test => test.skipped).length)) {
    throw new Error(`Incomplete contract results for ${name}`)
  }
}

// Bun nests describe blocks, Vitest puts the full name on each JUnit testcase.
function testCases(suite: Bun.XML.Node, startedAt: number, prefix = ''): ContractCase[] {
  const cases = elements(suite).flatMap(child => {
    const name = prefix + child.attributes.name
    if (child.name === 'testsuite') return testCases(child, startedAt, name + ' > ')
    if (child.name !== 'testcase') return []
    const result = elements(child)
    if (!child.attributes.name || result.some(item => item.name === 'failure' || item.name === 'error')) {
      throw new Error(`Invalid or failed contract test: ${name}`)
    }
    return [{ name, skipped: result.some(item => item.name === 'skipped') }]
  })
  verifySummary(suite, cases, startedAt)
  return cases
}

export type RequiredTests = Record<string, (string | { name: string; count: number })[]>

function verifyReport(path: string, files: string[], startedAt: number, required: RequiredTests) {
  if (!existsSync(path)) throw new Error(`Missing contract report for ${files.join(', ')}`)
  if (statSync(path).mtimeMs < startedAt) throw new Error(`Stale contract report for ${files.join(', ')}`)
  const report = Bun.XML.parse(readFileSync(path), { compact: false })
  const suites = elements(report).filter(node => node.name === 'testsuite')
  if (report.name !== 'testsuites' || suites.length !== files.length || !files.length || new Set(files).size !== files.length) {
    throw new Error(`Expected a contract report for exactly ${files.join(', ')}`)
  }
  const allCases = files.flatMap(file => {
    const suite = suites.find(node => node.attributes.name?.replaceAll('\\', '/') === file)
    if (!suite) throw new Error(`Missing contract results for ${file}`)
    const cases = testCases(suite, startedAt)
    if (!cases.some(test => !test.skipped)) throw new Error(`No passing tests for ${file}`)
    for (const entry of required[file] ?? []) {
      const { name, count } = typeof entry === 'string' ? { name: entry, count: 1 } : entry
      const matches = cases.filter(test => test.name === name)
      if (count < 1 || matches.length !== count || matches.some(test => test.skipped)) {
        throw new Error(`Expected ${count} passing result(s) in ${file}: ${name}`)
      }
    }
    return cases
  })
  verifySummary(report, allCases, startedAt)
  return { passed: allCases.filter(test => !test.skipped).length, total: allCases.length }
}

export async function runContractTests(cwd: string, files: string[], runner: 'bun' | 'vitest') {
  const args = runner === 'bun'
    ? ['test', ...files.map(rootBunTestFilter)]
    : ['run', 'test', '--', '--run', ...files]
  const required = Object.fromEntries(files.map(file => [file, providerTests[file] ?? chatTests[file] ?? []]))
  return runReportedTests(cwd, ['bun', '--no-env-file', ...args], files, runner, required)
}

export async function runReportedTests(
  cwd: string,
  command: string[],
  files: string[],
  runner: 'bun' | 'vitest',
  required: RequiredTests = {},
  environment: Record<string, string> = {},
) {
  for (const file of Object.keys(required)) {
    if (!files.includes(file)) throw new Error(`Missing required contract suite: ${file}`)
  }
  const home = mkdtempSync(join(tmpdir(), 'agentmates-contract-'))
  try {
    const report = join(home, 'results.xml')
    // Compare file times on the same filesystem, including coarse timestamp resolutions.
    const startedAt = statSync(home).mtimeMs
    const reporter = runner === 'bun'
      ? ['--reporter=junit', `--reporter-outfile=${report}`]
      : ['--reporter=default', '--reporter=junit', `--outputFile.junit=${report}`]
    const proc = Bun.spawn([...command, ...reporter], {
      cwd,
      env: createSandboxedTestEnvironment(home, environment),
      stdout: 'inherit',
      stderr: 'inherit',
    })
    const exitCode = await proc.exited
    if (exitCode !== 0) return exitCode
    const { passed, total } = verifyReport(report, files, startedAt, required)
    console.log(`[contract] ${files.length} files, ${passed} passed, ${total - passed} skipped`)
    return 0
  } finally {
    removeTestSandbox(home, 'contract tests')
  }
}
