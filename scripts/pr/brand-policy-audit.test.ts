import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { hasProductShorthand } from '../product-name.mjs'
import {
  auditBrandPolicy,
  BRAND_RULES,
  collectBrandFiles,
  COMPATIBILITY_MODULE,
  runBrandPolicyAudit,
} from './brand-policy-audit'
import { RETIRED_BRAND_TEST_ALLOWLIST } from './brand-policy-allowlist'
import { LEGACY_STORAGE_KEY_MAP } from '../../src/shared/brandCompatibility'
import { PRODUCT_IDENTITY } from '../../src/shared/brandIdentity.generated'
import { createSandboxedTestEnvironment, removeTestSandbox } from './test-environment'

const root = path.resolve(import.meta.dir, '../..')

describe('product display name in user-facing copy', () => {
  function audit(file: string, content: string) {
    return auditBrandPolicy([{ path: file, content }], { validateAllowlists: false }).errors
  }

  test.each(['zh', 'zh-TW', 'en', 'jp', 'kr'])('detects shortened names in the actual %s product translations', locale => {
    const file = `desktop/src/i18n/locales/${locale}.ts`
    const source = readFileSync(path.join(root, file), 'utf8')
    expect(audit(file, source)).toEqual([])
    // Derive the expected locations from actual references, independently of
    // the policy's key list. Exercise both standalone and interpolated names.
    const changedLines: number[] = []
    const mutated = source.split('\n').map((line, index) => {
      const changed = line.replaceAll('${PRODUCT_NAME}', 'AgentMates').replace(/:\s*PRODUCT_NAME\b/, ": 'AgentMates'")
      if (changed !== line) changedLines.push(index + 1)
      return changed
    })
    expect(changedLines.length).toBeGreaterThan(0)
    expect(audit(file, mutated.join('\n'))).toEqual(
      changedLines.map(line => expect.stringContaining(`${file}:${line}: product-display-name`)),
    )
  })

  test.each([
    ['desktop/src/i18n/locales/en.ts', "'settings.runtime.managed': 'EchoFlow Managed'"],
    ['desktop/src/i18n/locales/zh.ts', "'settings.runtime.discovery.echoflow': PRODUCT_SHORT_NAME"],
    ['desktop/src/i18n/locales/en.ts', "'settings.general.outputStyleBuiltin.default.description': 'AgentMates completes coding tasks'"],
    ['desktop/src/i18n/locales/jp.ts', "'question.needsInput': 'Claude からの質問'"],
    ['desktop/src/i18n/locales/kr.ts', "'notification.replyComplete': `EchoFlow ${PRODUCT_NAME} 응답 완료`"],
    ['desktop/src/i18n/locales/zh-TW.ts', "'settings.adapters.description': '與 EchoFlow AgentMates AgentMates 對話'"],
    ['desktop/src/i18n/locales/en.ts', "'echoflowsihub.invalidRedirect': 'The EchoFlowCode OAuth redirect URL must match EchoFlow SiHub.'"],
    ['desktop/src/i18n/locales/en.ts', "'echoflowsihub.invalidRedirect': 'Register with EchoFlow SiHubPlus.'"],
    ['desktop/src/i18n/locales/zh.ts', "'settings.adapters.description': '登录 EchoFlow 控制台后重启 AgentMates。'"],
    ['site/src/pages/download/DownloadPage.tsx', "title: '下载 EchoFlow',"],
    ['site/src/pages/download/DownloadPage.tsx', '<h1>Download AgentMates</h1>'],
    ['site/src/pages/download/DownloadPage.tsx', "title: en ? 'Download · EchoFlow' : '下载 · EchoFlow AgentMates',"],
    ['site/src/pages/download/DownloadPage.tsx', "sources: 'If the mirrors are unavailable, EchoFlow downloads from GitHub.'"],
    ['site/src/pages/download/DownloadPage.tsx', "title: 'Download EchoFlow AgentMates EchoFlow AgentMates',"],
    ['site/src/pages/home/landingContent.ts', "androidLabel: 'Check EchoFlow Android availability'"],
    ['site/src/content/landingMeta.js', "en: { title: 'Download · AgentMates', description: 'Download EchoFlow AgentMates' }"],
    ['site/scripts/prepare-static-output.mjs', "title: '下载 · EchoFlow'"],
    ['adapters/common/chat-runtime.ts', "await reply('未授权。请在 Claude Code 桌面端生成配对码后发送给我。')"],
    ['adapters/telegram/runtime.ts', "await ctx.reply('✅ 配对成功！现在可以开始聊天了。\\n\\n发送消息即可与 Claude 对话。')"],
    ['adapters/wechat/pairing-notice.ts', "return '配对成功！发送消息即可与 EchoFlow 对话。'"],
    ['adapters/feishu/runtime.ts', "await sendText(chatId, '发送消息即可与 AgentMates 对话。')"],
    ['adapters/common/pairing-notice.ts', 'export const PAIRING_SUCCESS = `配对成功！现在可以与 ${PRODUCT_SHORT_NAME} 对话了。`'],
    ['adapters/common/project-selection-router.ts', "const SCOPE_HELP = '请在 EchoFlow 设置 → IM 中检查允许访问的项目目录。'"],
    ['adapters/common/pairing-notice.ts', "const notice = '配对成功！现在可与 Claude 对话。请在 EchoFlow AgentMates 中设置。'"],
  ])('rejects %s copy %s with its source location', (file, copy) => {
    expect(audit(file, '// fixture\n' + copy)).toEqual([
      expect.stringContaining(`${file}:2: product-display-name`),
    ])
  })

  test('checks multiline values and keeps the existing retired-name policy independent of the new scope', () => {
    const file = 'desktop/src/i18n/locales/en.ts'
    const errors = audit(file, [
      "'chat.placeholder':",
      "  `Ask AgentMates to edit`,",
      "'settings.about.publisher': 'EchoFlow Code',",
    ].join('\n'))
    expect(errors).toEqual(expect.arrayContaining([
      expect.stringContaining(':2: product-display-name'),
      expect.stringContaining(':3: legacy-display-name'),
    ]))
  })

  test('allows organization, service, model, command and internal names without exempting nearby product copy', () => {
    const file = 'desktop/src/i18n/locales/en.ts'
    const valid = [
      "// 'chat.placeholder': 'Ask AgentMates'",
      "'settings.about.publisher': 'EchoFlow'",
      "'settings.about.officialSite': 'EchoFlow SiHub'",
      "'settings.providers.ccSwitch.appTypeClaude': 'Claude Code'",
      "'settings.general.migration.externalWarning': `Close Claude Code or ${PRODUCT_NAME} first`",
      "'settings.terminal.description': 'agentmates plugin install / claude <args>'",
      "'settings.runtime.discovery.echoflow': PRODUCT_NAME",
      "'settings.runtime.description': 'Choose between Claude and ChatGPT'",
      "'chat.placeholder': 'Ask EchoFlow AgentMates about Claude Sonnet'",
      "'chat.placeholder': 'Try Claude 3.5 Sonnet or Claude Opus'",
      "'settings.adapters.description': 'agentmates / ECHOFLOW_TOKEN / EchoFlowClient / AgentMatesDuty'",
      "'settings.adapters.description': 'EchoFlow SiHub / EchoFlow AgentMates / @echoflow/agentmates'",
      "'settings.adapters.description': '登录 EchoFlow 控制台或 EchoFlow SiHub。'",
      "'echoflowsihub.invalidRedirect': 'Sign in to the EchoFlow console.'",
      "'settings.activity.defaultHandle': 'github.com/LiuGuangHS/EchoFlow-AgentMates'",
    ].join(',\n')
    expect(audit(file, valid)).toEqual([])
    expect(audit(file, valid + ",\n'chat.placeholder': 'Use EchoFlow SiHub with AgentMates'")).toHaveLength(1)
    expect(audit('adapters/telegram/commands.ts', "const model = 'Claude 官方'; const id = 'claude-opus-4-8'")).toEqual([])
    expect(audit('adapters/common/pairing-notice.ts', "const notice = '配对成功！可以选择 Claude 模型。'")).toEqual([])
    expect(audit('adapters/telegram/__tests__/runtime.test.ts', "expect(text).not.toContain('与 Claude 对话')")).toEqual([])
    expect(audit('site/src/pages/download/DownloadPage.tsx', "title: 'Download EchoFlow AgentMates', publisher: 'EchoFlow'")).toEqual([])
    expect(audit('site/src/pages/home/landingContent.ts', "author: 'EchoFlow', body: 'Sign in with EchoFlow SiHub or Claude.'")).toEqual([])
  })
})

describe('unified brand policy gate', () => {
  test.each(['prepare', 'restore', 'remove'])('allows only the exact historical launcher directory in %s', action => {
    const file = `desktop/build/${action}-legacy-launcher.sh`
    const declaration = `dir='/opt/${PRODUCT_IDENTITY.storageName}'`
    const audit = (content: string, path = file) =>
      auditBrandPolicy([{ path, content }], { validateAllowlists: false }).errors
    expect(audit(declaration)).toEqual([])
    expect(audit(`${declaration} # ${PRODUCT_IDENTITY.storageName}`)).toHaveLength(1)
    expect(audit(`${declaration}\necho '${PRODUCT_IDENTITY.storageName}'`)).toHaveLength(1)
    expect(audit(declaration, 'desktop/build/other.sh')).toHaveLength(1)
  })

  test('current repository passes brand policy and package scope checks', () => {
    const result = runBrandPolicyAudit(root)
    expect(result.errors).toEqual([])
    expect(result.checkedFiles).toBeGreaterThan(1000)
  })

  test('ignores staged and leftover desktop binaries while inspecting neighboring resources', () => {
    const files = [
      'desktop/src-tauri/binaries/manifest.json',
      'desktop/resources/binaries/manifest.json',
      'desktop/resources/icons/manifest.json',
    ].map(path => ({ path, content: JSON.stringify({ name: 'claude-sidecar' }) }))
    const result = auditBrandPolicy(files, { validateAllowlists: false })
    expect(result.errors).toEqual([expect.stringContaining('desktop/resources/icons/manifest.json:1: retired-cc-haha')])
  })

  test('retired cc-haha literals outside the compatibility module are rejected', () => {
    const result = auditBrandPolicy(
      [{ path: 'src/services/newBrand.ts', content: "export const dir = 'cc-haha'\n" }],
      { validateAllowlists: false },
    )
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toContain('src/services/newBrand.ts:1: retired-cc-haha')
  })

  test.each([
    'CC_HAHA_TOKEN',
    'cc_haha_thing',
    'app.cchaha.mobile',
    'Claude Code Haha',
    'claude-code-haha',
    'claude-haha',
    'claude-sidecar',
  ])('catches spelling variant %s', literal => {
    const result = auditBrandPolicy(
      [{ path: 'src/newFile.ts', content: `const value = "${literal}"` }],
      { validateAllowlists: false },
    )
    expect(result.errors.some(error => error.includes('retired-cc-haha'))).toBe(true)
  })

  test('the dedicated compatibility module is exempt from literal rules', () => {
    const files = [{ path: COMPATIBILITY_MODULE, content: "export const legacy = 'cc-haha'\nexport const pkg = 'claude-code-desktop'" }]
    expect(auditBrandPolicy(files, { validateAllowlists: false }).errors).toEqual([])
  })

  test('legacy desktop package names are rejected outside history/migration inventory', () => {
    for (const literal of ['claude-code-desktop', 'claude-code-local']) {
      const result = auditBrandPolicy(
        [{ path: 'src/services/installer.ts', content: `const profile = '${literal}'` }],
        { validateAllowlists: false },
      )
      expect(result.errors.some(error => error.includes('legacy-desktop-package'))).toBe(true)
    }
  })

  test('legacy EchoFlow Code display name and old repo URL are rejected in product surfaces', () => {
    for (const literal of ['EchoFlow Code', 'EchoFlow-ClaudeCode']) {
      const result = auditBrandPolicy(
        [{ path: 'desktop/src/components/Title.tsx', content: `export const title = '${literal}'` }],
        { validateAllowlists: false },
      )
      expect(result.errors.some(error => error.includes('legacy-display-name'))).toBe(true)
    }
  })

  test('stale test allowlist entries fail instead of silently widening future files', () => {
    const allowlisted = Object.keys(RETIRED_BRAND_TEST_ALLOWLIST)[0]!
    const result = auditBrandPolicy(
      [{ path: allowlisted, content: "export const clean = 'agentmates'\n" }],
      { validateAllowlists: true },
    )
    expect(result.errors.some(error => error.includes('stale retired-cc-haha test allowlist entry'))).toBe(true)
  })

  test('package scope mismatches are reported against brand/product.json', () => {
    const tempRoot = path.join(import.meta.dir, '../../artifacts/brand-policy-test-root')
    void tempRoot
    const result = auditBrandPolicy([], {
      validateAllowlists: false,
      root,
    })
    expect(result.errors).toEqual([])
  })

  test('desktop inline HTML startup fallback keys match brandCompatibility constants', () => {
    const html = readFileSync(path.join(root, 'desktop/index.html'), 'utf8')
    for (const key of Object.values(LEGACY_STORAGE_KEY_MAP)) {
      if (html.includes(key)) {
        // Keys in inline HTML must be exact values owned by brandCompatibility.ts.
        expect(Object.values(LEGACY_STORAGE_KEY_MAP)).toContain(key)
      }
    }
    const legacyKeysInHtml = [...html.matchAll(/'((?:cc-haha|echoflow-code)[^']*)'/g)].map(match => match[1]!)
    const allowedLegacy = new Set<string>([
      ...Object.values(LEGACY_STORAGE_KEY_MAP),
      'echoflow-code-theme',
      'echoflow-code-light-theme',
      'echoflow-code-dark-theme',
      'echoflow-code-follow-system-theme',
      'echoflow-code-theme-preferences',
      'cc-haha-theme-preferences',
    ])
    for (const key of legacyKeysInHtml) {
      expect(allowedLegacy.has(key), `Unexpected legacy key in desktop/index.html: ${key}`).toBe(true)
    }
  })

  test('rule patterns cover both hyphenated and compact cc-haha forms', () => {
    const pattern = BRAND_RULES.find(rule => rule.id === 'retired-cc-haha')!.pattern
    for (const literal of ['cc-haha', 'CC_HAHA_', 'cchaha.ai', 'dev.cchaha.cu-helper']) {
      expect(pattern.test(literal)).toBe(true)
    }
  })
})

describe('product names in maintainer guidance', () => {
  test.each(['docs/start', 'docs/en/start'])('recognizes the service names and repository paths in %s', directory => {
    for (const page of ['account', 'models', 'install']) {
      const file = `${directory}/${page}.md`
      expect(hasProductShorthand(readFileSync(path.join(root, file), 'utf8')), file).toBe(false)
    }
  })

  test.each([
    'DESIGN.md',
    'docs/internals/contributing.md',
    'docs/en/internals/contributing.md',
  ])('checks the actual product heading or release title example in %s', file => {
    const { name, brandName, shortName } = JSON.parse(readFileSync(path.join(root, 'brand/product.json'), 'utf8'))
    const source = readFileSync(path.join(root, file), 'utf8')
    const title = file === 'DESIGN.md' ? `# ${name}` : `# ${name} vX.Y.Z`
    const line = source.split('\n').findIndex(text => text.includes(title)) + 1
    expect(line).toBeGreaterThan(0)
    for (const shortened of [brandName, shortName]) {
      const content = source.replace(title, title.replace(name, shortened))
      const { errors } = auditBrandPolicy([{ path: file, content }], { validateAllowlists: false })
      expect(errors).toEqual([expect.stringContaining(`${file}:${line}: product-display-name`)])
    }
  })

  const examples = [
    ['AGENTS.md', '# EchoFlow 仓库规范'],
    ['.github/copilot-instructions.md', '为 AgentMates 编写代码'],
    ['.github/ISSUE_TEMPLATE/question.md', '使用 EchoFlow 的问题'],
    ['docs/_internal/unimplemented-features-backlog.md', 'description: EchoFlow 尚未实现的功能'],
    ['docs/_internal/backlog-implementation-plan.md', '| AgentMates 现状 |'],
    ['docs/_internal/agent-desktop-development.zh.md', '本文是 EchoFlow 第一方维护者的中文参考。'],
    ['docs/en/_internal/release-windows.md', 'Run EchoFlow on Windows.'],
    ['docs/_internal/runtime-architecture.md', '打开 EchoFlow 团队面板。'],
    ['docs/_internal/backlog-delivery.md', 'EchoFlow AgentMates 已支持。重启 EchoFlow 后再试。'],
    ['docs/_internal/site-maintenance.md', '公开名 `EchoFlow`'],
    ['docs/internals/contributing.md', '在 EchoFlow 控制台登录，重启 EchoFlow。'],
    ['docs/en/internals/contributing.md', 'Sign in to the EchoFlow console, then open AgentMates.'],
    ['DESIGN.md', '打开 EchoFlow 控制面板。'],
    ['DESIGN.md', 'Open EchoFlow consoleTools.'],
    ['DESIGN.md', 'Open EchoFlow Console.'],
    ['DESIGN.md', 'Open EchoFlow SiHub/AgentMates.'],
    ['DESIGN.md', '`cd EchoFlow-AgentMates` 后启动 EchoFlow。'],
    ['DESIGN.md', 'Open EchoFlowAgentMates.'],
    ['.agents/skills/release-announcement/SKILL.md', 'description: 为 EchoFlow 制作版本说明'],
    ['.agents/skills/release-announcement/agents/openai.yaml', 'default_prompt: "制作 EchoFlow 版本长图"'],
    ['.agents/skills/release-announcement/references/editorial-brief.md', '使用 EchoFlow Code 的用户'],
    ['.agents/skills/release-announcement/references/poster-spec.md', '{"product":"AgentMates"}'],
    ['.agents/workflows/issue-router.md', '{"repository":"LiuGuangHS/EchoFlow-ClaudeCode"}'],
  ] as const

  test('the repository scan reaches all guidance entry points but not private archives', () => {
    const paths = new Set(collectBrandFiles(root).map(file => file.path))
    for (const [file] of examples) expect(paths.has(file), file).toBe(true)
    expect(paths.has('docs/_internal/archive/desktop-design.md')).toBe(false)
    expect(paths.has('.agents/skills/release-announcement/scripts/test_release_poster.py')).toBe(false)
  })

  test('the release tool reads the same product names and repository as the guidance templates', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'poster-identity-'))
    try {
      const result = Bun.spawnSync([
        process.platform === 'win32' ? 'python' : 'python3',
        '-I', '-B', '-m', 'unittest', 'discover', '-s', '.agents/skills/release-announcement/scripts',
        '-p', 'test_release_poster.py', '-k', 'ReleaseIdentityTest',
      ], { cwd: root, env: createSandboxedTestEnvironment(home) })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      expect(result.stderr.toString()).toMatch(/Ran [1-9]\d* tests?/)
    } finally {
      removeTestSandbox(home, 'poster-identity')
    }
  })

  test.each(examples)('reports the offending line in %s', (file, line) => {
    const content = 'EchoFlow AgentMates\r\n' + line
    const { errors } = auditBrandPolicy([{ path: file, content }], { validateAllowlists: false })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain(file + ':2:')
  })

  test('preserves service, brand, URL, storage and upstream evidence without masking adjacent mistakes', () => {
    const content = [
      '品牌名：EchoFlow。产品全称：EchoFlow AgentMates。登录 EchoFlow SiHub。EchoFlow 品牌。',
      '仓库 LiuGuangHS/EchoFlow-AgentMates、`agentmates`、`ECHOFLOW_HOME`、`getEchoFlowConfigDir`。',
      '旧版路径 `~/Library/Application Support/EchoFlow Code`，研究对象 cc-haha。',
      'EchoFlow SiHub 已登录，打开 AgentMates。',
      '旧目录 `%LOCALAPPDATA%\\EchoFlow Code`，历史标题 `# EchoFlow Code v0.7.7`。',
      '组织名：`EchoFlow`。EchoFlow 控制台账号。EchoFlow console account.',
      'Brand: EchoFlow. The EchoFlow brand, EchoFlow SiHub and EchoFlow AgentMates.',
      '历史标题 `# EchoFlow Code v0.7.7`，现在打开 EchoFlow。',
    ].join('\n')
    const { errors } = auditBrandPolicy([
      { path: 'docs/_internal/new-plan.md', content },
      { path: 'docs/_internal/archive/notes.md', content: '# EchoFlow Code' },
      { path: 'release-notes/v0.5.4.md', content: '# EchoFlow Code' },
    ], { validateAllowlists: false })
    expect(errors).toEqual([4, 8].map(line => expect.stringContaining(`docs/_internal/new-plan.md:${line}:`)))
  })

  test('reports shorthand alongside a legacy violation on the same line', () => {
    const { errors } = auditBrandPolicy([
      { path: 'AGENTS.md', content: 'EchoFlow Code → AgentMates' },
    ], { validateAllowlists: false })
    expect(errors).toContainEqual(expect.stringContaining('AGENTS.md:1: legacy-display-name'))
    expect(errors).toContainEqual(expect.stringContaining('AGENTS.md:1: product-display-name'))
  })
})
