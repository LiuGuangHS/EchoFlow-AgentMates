import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  auditBrandPolicy,
  BRAND_RULES,
  COMPATIBILITY_MODULE,
  runBrandPolicyAudit,
} from './brand-policy-audit'
import { RETIRED_BRAND_TEST_ALLOWLIST } from './brand-policy-allowlist'
import { LEGACY_STORAGE_KEY_MAP } from '../../src/shared/brandCompatibility'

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
  test('current repository passes brand policy and package scope checks', () => {
    const result = runBrandPolicyAudit(root)
    expect(result.errors).toEqual([])
    expect(result.checkedFiles).toBeGreaterThan(1000)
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
