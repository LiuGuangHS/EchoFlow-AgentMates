import { describe, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildChangePlan, evaluateChangePolicy } from './change-policy'
import { contractSuites, runContractTests } from './contract-tests'
import { localCheckCommands } from './local-checks'
import { buildModuleGraph, dependentsOf } from './module-graph'
import { createSandboxedTestEnvironment } from './test-environment'

const oauthFile = 'src/server/__tests__/echoflowsihub-app-oauth.test.ts'
const credentialsFile = 'src/server/services/conversationService.providerCredentials.test.ts'
const approvalFile = 'scripts/pr/approval-handoff.test.ts'
const loginFile = 'src/components/settings/EchoFlowAPIOfficialLogin.test.tsx'

test('the base contract exposes the required behaviors for the next change', () => {
  expect(contractSuites.provider[oauthFile]).toContain(
    'echoflowsihub app OAuth > logout cancels the pending browser grant and revokes both distinct refresh tokens',
  )
  expect(contractSuites.chat[approvalFile]).toContain(
    'desktop consumes live and cold Read approvals after a phone write (after receipt)',
  )
})

test('ExitPlanMode changes select the cross-device approval contract with all three delivery outcomes', () => {
  for (const file of [
    approvalFile, 'mobile/src/ui/approvalData.ts', 'mobile/src/core/sessionTransport.ts',
    'src/server/ws/handler.ts', 'src/server/services/conversationService.ts', 'desktop/src/stores/chatStore.ts',
  ]) {
    const { result, selectedBy } = buildChangePlan([file], [], { dependencyGraph: false })
    expect(selectedBy.chatContract, file).toBe('path')
    expect(localCheckCommands(result.checks), file).toContainEqual(['bun', 'run', 'check:chat-contract'])
  }
  for (const tool of ['Read', 'instance-bound Read', 'AskUserQuestion', 'ExitPlanMode']) {
    for (const outcome of ['dropped', 'before receipt', 'after receipt']) {
      expect(contractSuites.chat[approvalFile]).toContain(
        `desktop consumes live and cold ${tool} approvals after a phone write (${outcome})`,
      )
    }
  }
})

test('the ExitPlanMode approval screens select the handoff through their importers', () => {
  const screens = ['mobile/src/ui/Approval.tsx', 'mobile/src/ui/decision/PlanDecision.tsx']
  const graph = buildModuleGraph(process.cwd(), [approvalFile, ...screens])
  for (const file of screens) {
    const result = evaluateChangePolicy([file], [], dependentsOf([file], graph))
    expect(localCheckCommands(result.checks), file).toContainEqual(['bun', 'run', 'check:chat-contract'])
  }
})

test.each([
  ...['dropped', 'before receipt', 'after receipt'].map(outcome => ['ExitPlanMode', outcome]),
  ['mode-only ExitPlanMode', 'after receipt'],
  ['instance-bound Read', 'after receipt'],
])(
  'passing neighbors cannot cover an unexecuted %s handoff (%s)', async (tool, outcome) => {
    const root = mkdtempSync(join(tmpdir(), 'plan-handoff-'))
    try {
      const path = join(root, approvalFile)
      mkdirSync(dirname(path), { recursive: true })
      const required = `desktop consumes live and cold ${tool} approvals after a phone write (${outcome})`
      const neighbors = contractSuites.chat[approvalFile].filter(name => name !== required)
      for (const missing of ['', `test.skip(${JSON.stringify(required)}, () => {})`]) {
        writeFileSync(path, `
          import { test } from 'bun:test'
          for (const name of ${JSON.stringify(neighbors)}) test(name, () => {})
          ${missing}
        `)
        await expect(runContractTests(root, [approvalFile], 'bun')).rejects.toThrow(`${approvalFile}: ${required}`)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

function runContractScript(root: string, lane: 'provider' | 'chat') {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', `scripts/pr/run-${lane}-contract-tests.ts`], {
    cwd: root,
    env: createSandboxedTestEnvironment(join(root, 'home')),
  })
  return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() }
}

test('specialist contracts reject missing or duplicate suites before running neighbors', () => {
  const root = mkdtempSync(join(tmpdir(), 'contract-plan-'))
  try {
    cpSync('scripts/pr', join(root, 'scripts/pr'), { recursive: true })
    for (const [lane, file] of [
      ['provider', 'src/utils/proxy.test.ts'],
      ['provider', oauthFile],
      ['provider', credentialsFile],
      ['chat', 'src/stores/chatStore.test.ts'],
      ['chat', approvalFile],
      ['chat', loginFile],
      ['chat', 'src/pages/EmptySession.test.tsx'],
    ] as const) {
      const script = `scripts/pr/run-${lane}-contract-tests.ts`
      const source = readFileSync(script, 'utf8')
      const files = lane === 'provider' ? 'testFiles' : `suites.find(s => s.files.includes('${file}')).files`
      for (const [error, edit] of [
        ['Missing required', `plan.splice(plan.indexOf('${file}'), 1)`],
        ['Duplicate', `plan.push('${file}')`],
      ]) {
        const changed = source.replace('verifyContractPlan(', `{ const plan = ${files}\n${edit} }\nverifyContractPlan(`)
        expect(changed).not.toBe(source)
        writeFileSync(join(root, script), changed)
        const result = runContractScript(root, lane)
        expect(result.code).toBe(1)
        expect(result.output).toContain(`${error} ${lane} contract suite: ${file}`)
        expect(result.output).not.toContain(`[${lane}-contract]`)
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test.each([
  ['src/server/__tests__/provider-write-guard.test.ts', 'provider write guard preserves a post-startup string env'],
  ['src/server/__tests__/provider-runtime-env.test.ts', 'providerRuntimeEnv > clears prior account aliases from managed settings and the next runtime while preserving custom environment'],
])('provider settings require the named write protection in %s', async (file, required) => {
  const root = mkdtempSync(join(tmpdir(), 'provider-write-contract-'))
  try {
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    const neighbors = (contractSuites.provider[file] ?? []).filter(name => name !== required)
    writeFileSync(path, `
      import { test } from 'bun:test'
      test('ordinary', () => {})
      for (const name of ${JSON.stringify(neighbors)}) test(name, () => {})
      test.skip(${JSON.stringify(required)}, () => {})
    `)
    await expect(runContractTests(root, [file], 'bun')).rejects.toThrow(`${file}: ${required}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a passing neighbor cannot cover missing or skipped SiHub behaviors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'provider-contract-'))
  try {
    for (const [file, required] of [
      [oauthFile, 'dedicated app registration'],
      [credentialsFile, 'a bound SiHub route'],
      ['src/server/__tests__/provider-echoflow-browser-auth.test.ts', 'browser sign-in recovers an expired desktop session'],
      ['src/server/services/echoFlowMainFreeService.test.ts', 'free setup waits for device approval'],
    ]) {
      const path = join(root, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, "import { test } from 'bun:test'\ntest('ordinary', () => {})")
      await expect(runContractTests(root, [file], 'bun')).rejects.toThrow(required)
    }
    writeFileSync(join(root, oauthFile), `
      import { describe, test } from 'bun:test'
      describe('echoflowsihub app OAuth', () => {
        test('the URL opened by Electron satisfies the dedicated app registration before token exchange', () => {})
        test('keeps pre-channel OAuth sessions usable through refresh until reauthorization', () => {})
      })
    `)
    await expect(runContractTests(root, [oauthFile], 'bun')).rejects.toThrow('coalesces expired requests')
    writeFileSync(join(root, credentialsFile), `
      import { test } from 'bun:test'
      test('ordinary', () => {})
      test.skip('a bound SiHub route checks the current grant and cannot follow a new authorization', () => {})
    `)
    await expect(runContractTests(root, [credentialsFile], 'bun')).rejects.toThrow('a bound SiHub route')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('chat contracts require fresh results for every file and the first turn', () => {
  const root = mkdtempSync(join(tmpdir(), 'contract-runner-'))
  const server = join(root, 'src/server/__tests__')
  const desktop = join(root, 'desktop')
  const run = () => runContractScript(root, 'chat')
  try {
    cpSync('scripts/pr', join(root, 'scripts/pr'), { recursive: true })
    mkdirSync(server, { recursive: true })
    mkdirSync(desktop)
    const passing = "import { test } from 'bun:test'\ntest('ordinary', () => {})"
    writeFileSync(join(server, 'websocket-handler.test.ts'), passing)
    const approval = join(root, approvalFile)
    expect(existsSync(approval)).toBe(true)
    const handoff = `
      import { expect, test } from 'bun:test'
      import { resolve } from 'node:path'
      for (const tool of ['Read', 'instance-bound Read', 'AskUserQuestion', 'ExitPlanMode']) {
        test.each(['dropped', 'before receipt', 'after receipt'])(
          'desktop consumes live and cold ' + tool + ' approvals after a phone write (%s)',
          () => expect(import.meta.path).toBe(resolve('${approvalFile}')),
        )
      }
      test('desktop consumes live and cold mode-only ExitPlanMode approvals after a phone write (after receipt)',
        () => expect(import.meta.path).toBe(resolve('${approvalFile}')))
    `
    writeFileSync(approval, handoff)
    const conversation = `
      import { describe, test } from 'bun:test'
      describe('WebSocket Chat Integration', () => {
        test('should wait for a runtime restart queued during first-turn startup before sending that turn', () => {})
      })
    `
    writeFileSync(join(server, 'conversations.test.ts'), conversation)

    // Policy jobs install root dependencies only. Supply the desktop reporter's
    // output while exercising the real runner and the isolated Bun processes.
    writeFileSync(join(desktop, 'package.json'), JSON.stringify({ scripts: { test: 'bun report.ts' } }))
    const reporter = join(desktop, 'report.ts')
    const firstTurn = 'EmptySession &gt; creates a new session with the draft Auto permission mode'
    const report = ({ status = '', callback = 'callback success', storeFile = 'src/stores/chatStore.test.ts', storeAttributes = '', backdate = false } = {}) => {
      const xml = `<testsuites tests="9" failures="0">
        <testsuite name="src/api/websocket.test.ts" tests="1"><testcase name="socket"/></testsuite>
        <testsuite name="${storeFile}" tests="1" ${storeAttributes}><testcase name="store"/></testsuite>
        <testsuite name="${loginFile}" tests="5">
          <testcase name="EchoFlowAPIOfficialLogin &gt; shows and completes dedicated browser authorization on the local browser host (retry: true)"/>
          <testcase name="EchoFlowAPIOfficialLogin &gt; closes the local SiHub popup and cancels a late start after leaving settings"/>
          <testcase name="EchoFlowAPIOfficialLogin &gt; keeps the new SiHub login when a cancelled attempt finishes during callback failure"/>
          <testcase name="EchoFlowAPIOfficialLogin &gt; keeps the new SiHub login when a cancelled attempt finishes during ${callback}"/>
          <testcase name="EchoFlowAPIOfficialLogin &gt; keeps the new SiHub login when a cancelled attempt finishes during provider reload"/>
        </testsuite>
        <testsuite name="src/pages/EmptySession.test.tsx" tests="2">
          <testcase name="EmptySession &gt; checks the credentials of the model chosen in the draft, not the global default"/>
          <testcase name="${firstTurn}">${status}</testcase>
        </testsuite></testsuites>`
      writeFileSync(reporter, `import { utimesSync } from 'node:fs'
        const flag = '--outputFile.junit='
        const path = process.argv.find(a => a.startsWith(flag))?.slice(flag.length)
        if (path) await Bun.write(path, ${JSON.stringify(xml)})
        if (${backdate}) utimesSync(path, 1, 1)`)
    }
    report()
    expect(run().code).toBe(0)
    const script = join(root, 'scripts/pr/run-chat-contract-tests.ts')
    const source = readFileSync(script, 'utf8')
    for (const file of ['src/server/__tests__/websocket-handler.test.ts', approvalFile]) {
      writeFileSync(script, source.replace('suites.entries()', `suites.filter(s => !s.files.includes('${file}')).entries()`))
      expect(run()).toMatchObject({ code: 1, output: expect.stringContaining(`Missing required chat contract suite: ${file}`) })
    }
    writeFileSync(script, source)
    writeFileSync(approval, 'process.exit(0)')
    expect(run()).toMatchObject({ code: 1, output: expect.stringContaining(`Missing contract report for ${approvalFile}`) })
    writeFileSync(approval, passing.replace('test(', 'test.skip('))
    expect(run()).toMatchObject({ code: 1, output: expect.stringContaining(`No passing tests for ${approvalFile}`) })
    writeFileSync(approval, handoff.replace("'after receipt'", "'unrelated'"))
    expect(run()).toMatchObject({ code: 1, output: expect.stringContaining('approvals after a phone write (after receipt)') })
    writeFileSync(approval, handoff)
    report({ callback: 'unrelated' })
    expect(run()).toMatchObject({ code: 1, output: expect.stringContaining('cancelled attempt finishes during callback success') })
    report({ status: '<skipped/>' })
    expect(run()).toMatchObject({ code: 1, output: expect.stringContaining('draft Auto permission mode') })
    report({ storeFile: 'src/stores/unrelated.test.ts' })
    expect(run()).toMatchObject({ code: 1, output: expect.stringContaining('Missing contract results for src/stores/chatStore.test.ts') })
    report({ storeAttributes: 'skipped="1"' })
    expect(run()).toMatchObject({ code: 1, output: expect.stringContaining('Incomplete contract results') })
    report({ storeAttributes: 'failures="1"' })
    expect(run()).toMatchObject({ code: 1, output: expect.stringContaining('Invalid or failed contract') })
    report({ storeAttributes: 'timestamp="2001-01-01T00:00:00Z"' })
    expect(run()).toMatchObject({ code: 1, output: expect.stringContaining('Stale contract') })
    report({ backdate: true })
    expect(run()).toMatchObject({ code: 1, output: expect.stringContaining('Stale contract') })
    writeFileSync(reporter, 'process.exit(0)')
    expect(run()).toMatchObject({ code: 1, output: expect.stringContaining('Missing contract report') })
    writeFileSync(join(server, 'conversations.test.ts'), passing)
    expect(run()).toMatchObject({ code: 1, output: expect.stringContaining('first-turn startup') })
    writeFileSync(join(server, 'conversations.test.ts'), conversation.replace('test(', 'test.skip('))
    expect(run()).toMatchObject({ code: 1, output: expect.stringContaining('No passing tests for src/server/__tests__/conversations.test.ts') })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('feature quality contract', () => {
  test('keeps root agent guidance small, high-signal, and layered', () => {
    const agents = readFileSync('AGENTS.md', 'utf8')

    // Codex has a 32 KiB default budget for the complete instruction chain.
    // Keep the root well below that limit so nested guidance has room to load.
    expect(Buffer.byteLength(agents)).toBeLessThan(16 * 1024)
    expect(agents).toContain('`bun run check:impact`')
    expect(agents).toContain('`bun run verify`')
    expect(agents).toContain('`bun run check:persistence-upgrade`')
  })

  test('keeps area contracts in one first-party rule file without losing validation entrypoints', () => {
    const agents = readFileSync('AGENTS.md', 'utf8')
    for (const section of ['CLI 与 IM', '桌面', '移动端', '文档与站点', 'CI 与仓库策略']) {
      expect(agents).toContain(`### ${section}`)
    }
    expect(agents).toContain('`scripts/pr/change-policy.ts` 是路径到检查路由的唯一事实来源')
    expect(agents).toContain('`pull_request_target`')
    expect(agents).toContain('`pr-quality-gate`')
    expect(agents).toContain('临时 `HOME`/`CLAUDE_CONFIG_DIR`')
    expect(agents).toContain('`ChatPort`')
    expect(agents).toContain('所有发布产物必须排除')
    for (const directory of ['.github', 'src', 'desktop', 'desktop/src/components', 'adapters', 'docs', 'mobile', 'site']) {
      expect(existsSync(`${directory}/AGENTS.md`)).toBe(false)
    }
    expect(existsSync('native/agent-desktop/AGENTS.md')).toBe(true)
    const design = readFileSync('DESIGN.md', 'utf8')
    expect(design).toContain('useDismissable')
    expect(design).toContain('aria-describedby')
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
    for (const lane of ['server', 'provider-contract', 'desktop', 'chat-contract', 'adapters', 'docs']) {
      expect(typeof scripts[`check:${lane}`]).toBe('string')
    }
  })

  test('keeps mobile contracts and its existing check entrypoint', () => {
    const agents = readFileSync('AGENTS.md', 'utf8')
    expect(agents).toContain('(mobile/RELEASING.md)')
    expect(agents).toContain('`bunx expo install`')
    expect(agents).toContain('development build')
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
    expect(scripts['check:mobile']).toMatch(/^bun(?: --no-env-file)? run scripts\/pr\/run-mobile-checks\.ts$/)
  })

  test('links the PR template to the contribution guide', () => {
    const template = readFileSync('.github/pull_request_template.md', 'utf8')
    expect(template).toContain('(https://github.com/LiuGuangHS/EchoFlow-AgentMates/blob/main/docs/internals/contributing.md#pr-提交流程)')
  })

  test('keeps quality policy and cross-process boundaries maintainer-owned', () => {
    const codeowners = readFileSync('.github/CODEOWNERS', 'utf8')

    expect(codeowners).toContain('/.github/workflows/ @LiuGuangHS')
    expect(codeowners).toContain('/AGENTS.md @LiuGuangHS')
    expect(codeowners).toContain('**/AGENTS.md @LiuGuangHS')
    expect(codeowners).toContain('/CONTRIBUTING.md @LiuGuangHS')
    expect(codeowners).toContain('/scripts/pr/ @LiuGuangHS')
    expect(codeowners).toContain('/scripts/quality-gate/ @LiuGuangHS')
    expect(codeowners).toContain('/desktop/src/api/websocket* @LiuGuangHS')
    expect(codeowners).toContain('/desktop/src/lib/persistenceMigrations* @LiuGuangHS')
    expect(codeowners).toContain('/src/server/services/conversationService* @LiuGuangHS')
    expect(codeowners).toContain('/src/server/proxy/ @LiuGuangHS')
    expect(codeowners).toContain('/src/server/ws/ @LiuGuangHS')
    expect(codeowners).toContain('/src/services/openaiAuth/ @LiuGuangHS')
    expect(codeowners).toContain('/src/utils/model/ @LiuGuangHS')
  })

  test('keeps the one-command verification entrypoint documented', () => {
    const packageJson = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts?: Record<string, string>
    }
    const prePushHook = readFileSync('scripts/git-hooks/pre-push', 'utf8')
    const contributing = readFileSync('docs/internals/contributing.md', 'utf8')
    const englishContributing = readFileSync('docs/en/internals/contributing.md', 'utf8')
    const rootContributing = readFileSync('CONTRIBUTING.md', 'utf8')

    expect(packageJson.scripts?.verify).toBe('bun run quality:pr')
    expect(packageJson.scripts?.['quality:verify']).toBe('bun run quality:pr')
    expect(packageJson.scripts?.['quality:push']).toBe('bun run quality:gate --mode pr --skip coverage')
    expect(packageJson.scripts?.['check:persistence-upgrade']).toBe('bun run scripts/quality-gate/persistence-upgrade.ts')
    expect(packageJson.scripts?.['check:provider-contract']).toBe('bun run scripts/pr/run-provider-contract-tests.ts')
    expect(packageJson.scripts?.['check:chat-contract']).toBe('bun run scripts/pr/run-chat-contract-tests.ts')
    expect(packageJson.scripts?.['check:policy']).toContain('bun test ./scripts/')
    expect(packageJson.scripts?.['check:native']).toContain('electron:package:dir')
    expect(packageJson.scripts?.['check:native']).toContain('test:package-smoke:current')
    expect(packageJson.scripts?.['test:package-smoke:current']).toBe('bun run scripts/quality-gate/package-smoke/current.ts')
    expect(prePushHook).toContain('non-blocking')
    expect(prePushHook).not.toContain('\nbun run quality:push\n')
    expect(prePushHook).not.toContain('quality:gate')
    expect(prePushHook).not.toContain('quality:smoke')
    expect(contributing).toContain('bun run verify')
    expect(contributing).toContain('bun run quality:push')
    expect(englishContributing).toContain('bun run verify')
    expect(englishContributing).toContain('bun run quality:push')
    expect(rootContributing).toContain('docs/internals/contributing.md#ai-coding-agent-修复循环')
    expect(rootContributing).toContain('docs/en/internals/contributing.md#ai-coding-agent-fix-loop')
    expect(packageJson.scripts?.['quality:pr']).toBe('bun run quality:gate --mode pr')
    expect(packageJson.scripts?.['check:policy']).toContain('./scripts/pr/ci-preparation.test.ts')
  })

  test('keeps bilingual release guidance aligned with the actual publication gate', () => {
    for (const path of ['docs/internals/contributing.md', 'docs/en/internals/contributing.md']) {
      const guidance = readFileSync(path, 'utf8')
      for (const job of ['verify-governance', 'verify-runtime', 'verify-desktop', 'release-verify-gate', 'publish-release']) {
        expect(guidance, path).toContain(`\`${job}\``)
      }
      expect(guidance, path).toContain('check:product-identity')
      expect(guidance, path).toContain('check:upstream-content')
      expect(guidance, path).not.toMatch(/不跑任何质量门禁|runs no quality gate/)
    }
  })

  test('keeps bilingual verification evidence limits explicit', () => {
    for (const path of ['docs/internals/contributing.md', 'docs/en/internals/contributing.md']) {
      const guidance = readFileSync(path, 'utf8')
      for (const field of ['candidate.before', 'candidate.after', 'candidate.failures', 'changedLines.scope', 'signalCode', '${logPath}.process.json']) {
        expect(guidance, path).toContain(`\`${field}\``)
      }
    }
  })

  test('keeps specialist runbooks scoped and linked to the shared policy', () => {
    const baseline = readFileSync('docs/_internal/quality-baseline.md', 'utf8')
    expect(baseline).toContain('bun run verify')
    expect(baseline).toContain('不是普通 PR')
    expect(baseline).toContain('../internals/contributing.md#')
    expect(baseline).not.toContain('| Lane 全绿但总体失败 |')
    for (const path of ['docs/_internal/release-windows.md', 'docs/en/_internal/release-windows.md']) {
      const release = readFileSync(path, 'utf8')
      expect(release, path).toContain('../internals/contributing.md#')
      expect(release, path).toContain('`macos_signing`')
      expect(release, path).toContain('`windows_signing`')
      expect(release, path).not.toContain('skip_windows_signing')
      expect(release, path).not.toContain('缺少 macOS 签名/公证配置时 preflight 直接失败')
      expect(release, path).not.toContain('When macOS configuration is missing, the workflow marks artifacts unsigned')
    }
    const router = readFileSync('.agents/workflows/issue-router.md', 'utf8')
    expect(router).not.toContain('声称 PR-ready 前运行 verify')
    expect(router).not.toContain('必须列出 check:impact 选中检查和 verify 的实际结果')
    expect(router).toContain('../../docs/internals/contributing.md#')
    expect(router).toContain('所有 selected 包括 advisory 必须 completed/success')
  })

  test('keeps desktop native CI aligned with Electron packaging', () => {
    const packageJson = JSON.parse(readFileSync('package.json', 'utf8'))
    const prQuality = readFileSync('.github/workflows/pr-quality.yml', 'utf8')
    const buildSidecars = readFileSync('desktop/scripts/build-sidecars.ts', 'utf8')

    expect(prQuality).toContain('run: bun run check:native')
    expect(prQuality).toContain('cargo +stable fetch --locked --manifest-path native/agent-desktop/Cargo.toml')
    expect(packageJson.scripts?.['check:native']).toContain('check:agent-desktop')
    expect(prQuality).not.toContain('cargo tauri')
    expect(prQuality).not.toContain('swatinem/rust-cache')
    expect(prQuality).not.toContain('libwebkit2gtk')
    expect(prQuality).not.toContain('libayatana-appindicator')
    expect(buildSidecars).not.toContain("Bun.spawn(['rustc'")
    expect(buildSidecars).toContain("process.platform")
    expect(buildSidecars).toContain("process.arch")
    expect(buildSidecars).toMatch(/'scripts\/scan-missing-imports\.ts'\),\s*'--check'/)
  })

  test('uses one native packaging producer before all artifact and Electron host checks', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
    const { scripts: desktop } = JSON.parse(readFileSync('desktop/package.json', 'utf8'))
    const electronChecks = desktop['check:electron'].split(' && ')

    // Packaging already builds Electron; retain every other standalone host check.
    expect(electronChecks.at(-1)).toBe('bun run build:electron')
    expect(desktop['typecheck:electron']).toBe('node ../node_modules/typescript/bin/tsc -p electron/tsconfig.json')
    expect(desktop['test:compiled-sidecar-smoke'].split(' ')).toContain('scripts/scan-missing-imports.test.ts')
    expect(electronChecks.slice(0, -1)).toEqual([
      'bun run test:package:dir',
      'bun run typecheck:electron',
      'bun test ./electron',
    ])
    expect(desktop['electron:build'].split(' && ')).toEqual([
      'bun run build:sidecars', 'bun run build', 'bun run build:electron',
    ])
    expect(scripts['check:electron']).toBe('cd desktop && bun run check:electron')
    expect(scripts['check:native'].split(' && ')).toEqual([
      'bun run check:agent-desktop',
      'bun run check:swift',
      'cd desktop',
      'CSC_IDENTITY_AUTO_DISCOVERY=false bun run electron:package:dir',
      'bun run test:compiled-sidecar-smoke',
      ...electronChecks.slice(0, -1),
      'cd ..',
      'bun run test:package-smoke:current',
    ])
  })

  test('keeps stateful server tests deterministic', () => {
    const serverRunner = readFileSync('scripts/pr/run-server-tests.ts', 'utf8')
    const providerRunner = readFileSync('scripts/pr/run-provider-contract-tests.ts', 'utf8')
    const chatRunner = readFileSync('scripts/pr/run-chat-contract-tests.ts', 'utf8')
    const testEnvironment = readFileSync('scripts/pr/test-environment.ts', 'utf8')
    const coverageRunner = readFileSync('scripts/quality-gate/coverage.ts', 'utf8')

    expect(serverRunner).toContain("'--max-concurrency=1'")
    expect(serverRunner).toContain("'--timeout=20000'")
    expect(serverRunner).toContain('TEST_PROCESS_CONCURRENCY = 4')
    expect(serverRunner).toContain('TEST_FILE_PATTERN')
    expect(serverRunner).toContain("'--no-env-file'")
    expect(serverRunner).toContain('createSandboxedTestEnvironment')
    expect(serverRunner).toContain('rootBunTestFilter(file)')
    expect(serverRunner).toContain('evidenceComplete')
    expect(serverRunner).toContain('reportedFiles === 1')
    expect(serverRunner).toContain('passedTests + failedTests > 0')
    expect(testEnvironment).toContain('CLAUDE_CONFIG_DIR:')
    expect(testEnvironment).toContain("BUN_OPTIONS: '--no-env-file'")
    expect(coverageRunner).toContain('TEST_FILE_PATTERN')
    expect(coverageRunner).toContain("'--no-env-file'")
    expect(coverageRunner).toContain('createSandboxedTestEnvironment')
    expect(coverageRunner).toContain('serverFiles.map(rootBunTestFilter)')
    expect(coverageRunner).toContain("correctness is enforced by check:server's per-file sandboxed test processes")
    expect(coverageRunner).toContain('rootCoverageAvailable')
    expect(coverageRunner).toContain('evaluateRootCoverage(')
    expect(coverageRunner).toContain('parseBunStartedTestFileCount')
    expect(coverageRunner).toContain("id: 'root-runtime'")
    const contractRunner = readFileSync('scripts/pr/contract-tests.ts', 'utf8')
    expect(providerRunner).toContain('await runContractTests(')
    expect(chatRunner).toContain('await runContractTests(')
    expect(contractRunner).toContain("'--no-env-file'")
    expect(contractRunner).toContain('createSandboxedTestEnvironment')
    expect(contractRunner).toContain('rootBunTestFilter')
  })

  test('keeps quality gate lanes that boot the real server out of the developer config', () => {
    // Baseline, desktop smoke, and provider smoke all spawn src/server/index.ts.
    // That server resolves transcripts, session index, diagnostics, and settings
    // from CLAUDE_CONFIG_DIR, so inheriting the parent environment makes a QA run
    // read and write the developer's real ~/.claude. Desktop smoke additionally
    // switched the global permission mode to bypassPermissions.
    const laneSources = {
      'scripts/quality-gate/baseline/execute.ts': readFileSync('scripts/quality-gate/baseline/execute.ts', 'utf8'),
      'scripts/quality-gate/desktop-smoke/execute.ts': readFileSync('scripts/quality-gate/desktop-smoke/execute.ts', 'utf8'),
      'scripts/quality-gate/provider-smoke/execute.ts': readFileSync('scripts/quality-gate/provider-smoke/execute.ts', 'utf8'),
    }

    for (const [path, source] of Object.entries(laneSources)) {
      const serverSpawns = source.split('\n').filter((line) => line.includes("'src/server/index.ts'"))
      expect(serverSpawns.length, `${path} should still spawn the real server`).toBeGreaterThan(0)
      expect(source, `${path} must sandbox the server it spawns`).toContain('createQualityGateSandbox')
      expect(source, `${path} must pass the sandbox environment to the server`).toContain('...sandbox.env')
      expect(source, `${path} must not inherit the developer environment`).not.toContain('...process.env,\n      SERVER_PORT')
      expect(source, `${path} must release the sandbox`).toContain('sandbox.cleanup()')
      expect(
        source.includes('applyUserStateGuard') || source.includes('detectUserStateMutations'),
        `${path} must fail the lane when user state was written`,
      ).toBe(true)
    }

    const sandbox = readFileSync('scripts/quality-gate/sandbox.ts', 'utf8')
    expect(sandbox).toContain('createSandboxedTestEnvironment')
    expect(sandbox).toContain('GUARDED_USER_STATE_PATHS')
    expect(sandbox).toContain("'settings.json'")
    expect(sandbox).toContain('LEGACY_INTERNAL_DIRNAMES')
  })

  test('keeps general AI coding tools pointed at the same quality bar', () => {
    const instructions = readFileSync('.github/copilot-instructions.md', 'utf8')

    expect(instructions).toContain('[AGENTS.md](../AGENTS.md)')
    expect(instructions).toContain('[DESIGN.md](../DESIGN.md)')
    expect(instructions).toContain('不复制授权、实现或验证规则')
    expect(Buffer.byteLength(instructions)).toBeLessThan(1024)
  })
})
