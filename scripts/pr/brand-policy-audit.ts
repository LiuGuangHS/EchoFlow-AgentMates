#!/usr/bin/env bun

/**
 * Unified brand regression gate for EchoFlow AgentMates.
 *
 * Source of truth: brand/product.json.
 * Legacy literals live in src/shared/brandCompatibility.ts; outside that module,
 * retired brand strings only exist in explicit, reasoned compatibility/test
 * inventories below. Any new literal or stale exemption fails CI.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PRODUCT_IDENTITY as product } from '../../src/shared/brandIdentity.generated'
import {
  LEGACY_ANDROID_DUTY,
  LEGACY_PERSISTED_TAGS,
} from '../../src/shared/brandCompatibility'
import { hasProductShorthand } from '../product-name.mjs'
import {
  LEGACY_DESKTOP_PACKAGE_TEST_ALLOWLIST,
  LEGACY_DISPLAY_NAME_TEST_ALLOWLIST,
  RETIRED_BRAND_TEST_ALLOWLIST,
} from './brand-policy-allowlist'
import { isProductGuidancePath } from './change-policy'

export type BrandRuleId = 'retired-cc-haha' | 'legacy-desktop-package' | 'legacy-display-name'

export type BrandRule = {
  id: BrandRuleId
  pattern: RegExp
}

export const BRAND_RULES: BrandRule[] = [
  {
    id: 'retired-cc-haha',
    pattern: /cc[-_]haha|cchaha|claude(?:[ -]code)?[ -]haha|claude-sidecar/i,
  },
  {
    id: 'legacy-desktop-package',
    pattern: /claude-code-desktop|claude-code-local/i,
  },
  {
    id: 'legacy-display-name',
    pattern: /EchoFlow Code|EchoFlow-ClaudeCode/,
  },
]

/** The single TypeScript module that owns runtime legacy literals. */
export const COMPATIBILITY_MODULE = 'src/shared/brandCompatibility.ts'

export type PathAllowance = { path: string; reason: string }
export type SnippetAllowance = { path: string; rule: BrandRuleId; match: string; reason: string; wholeLine?: boolean }

/** Generated from brand/product.json; only carry fields present in that source. */
const GENERATED_IDENTITY_PATHS = [
  'src/utils/productIdentity.generated.ts',
  'desktop/src/lib/productIdentity.generated.ts',
  'mobile/src/config/productIdentity.generated.ts',
  'src/shared/brandIdentity.generated.ts',
] as const

const GENERATED_SNIPPET_ALLOWLIST: SnippetAllowance[] = [
  { path: 'brand/product.json', rule: 'legacy-desktop-package', match: 'claude-code-desktop', reason: 'legacyDesktopPackageNames source field.' },
  { path: 'brand/product.json', rule: 'legacy-display-name', match: 'EchoFlow Code', reason: 'Frozen storageName / legacyDesktopNames source field.' },
  { path: 'brand/product.json', rule: 'legacy-display-name', match: 'EchoFlow-ClaudeCode', reason: 'legacyRepoUrls source field.' },
  { path: 'desktop/build/product-identity.generated.nsh', rule: 'retired-cc-haha', match: 'CC_HAHA_', reason: 'Generated from LEGACY_ENV_NAMES.' },
  { path: 'desktop/build/product-identity.generated.nsh', rule: 'retired-cc-haha', match: 'claude-sidecar', reason: 'Generated from LEGACY_SIDECAR_PREFIX.' },
  { path: 'desktop/build/product-identity.generated.nsh', rule: 'legacy-desktop-package', match: 'claude-code-desktop', reason: 'Generated from legacyDesktopPackageNames.' },
  { path: 'desktop/build/product-identity.generated.nsh', rule: 'legacy-display-name', match: 'EchoFlow Code', reason: 'Generated from storageName / legacyDesktopNames.' },
  ...GENERATED_IDENTITY_PATHS.filter(file => file.endsWith('productIdentity.generated.ts') || file.endsWith('brandIdentity.generated.ts')).flatMap(file => [
    { path: file, rule: 'legacy-desktop-package' as const, match: 'claude-code-desktop', reason: 'Generated from legacyDesktopPackageNames.' },
    { path: file, rule: 'legacy-display-name' as const, match: 'EchoFlow Code', reason: 'Generated from storageName / legacyDesktopNames.' },
    { path: file, rule: 'legacy-display-name' as const, match: 'EchoFlow-ClaudeCode', reason: 'Generated from legacyRepoUrls.' },
  ]),
]

/**
 * Non-test files that cannot import the TypeScript compatibility module
 * (native Swift/Rust/Kotlin/PS1, pre-bundle inline HTML) or policy definitions.
 * Reason is specific; native mirror values are cross-checked below.
 */
export const NON_TEST_COMPAT_ALLOWLIST: Readonly<Record<string, string>> = {
  'desktop/index.html':
    'Pre-bundle inline startup script cannot import TS ESM; legacy localStorage fallbacks are cross-checked against brandCompatibility.',
  'desktop/build/recover-legacy-install-data.ps1':
    'PowerShell recovery helper checks legacy profile directories, staging prefixes and CC_HAHA_APP_PORTABLE_DIR.',
  'desktop/scripts/windows-installer-smoke.ps1':
    'Installer smoke isolates legacy CC_HAHA_APP_PORTABLE_DIR so legacy state does not leak into fixtures.',
  'mobile/modules/agentmates-duty/android/src/main/java/app/agentmates/duty/DutyStore.kt':
    'Android Keystore EncryptedSharedPreferences names cannot change without losing saved host credentials.',
  'mobile/modules/agentmates-duty/android/src/main/java/app/agentmates/duty/DutyService.kt':
    'Foreground service accepts notification categories emitted by pre-AgentMates desktop builds.',
  'runtime/win_helper.py': 'Windows helper accepts legacy CC_HAHA_COMPUTER_USE_INPUT_TAG from older desktop hosts.',
  'runtime/win_cursor_badge.py': 'Windows cursor overlay accepts legacy CC_HAHA_COMPUTER_USE_INPUT_TAG from older desktop hosts.',
  'runtime/test_helpers.py': 'Python contract tests assert both current and legacy input-tag env names.',
  'scripts/harness-audit.js': 'Policy script defines the retired-brand residue regexes themselves.',
  'scripts/pr/release-surface-audit.ts': 'Release surface audit defines forbidden legacy release asset tokens.',
  'scripts/pr/upstream-content-audit.ts': 'Upstream content audit defines forbidden legacy identity regexes and URLs.',
}

const EXACT_SNIPPET_ALLOWLIST: SnippetAllowance[] = [
  ...GENERATED_SNIPPET_ALLOWLIST,
  ...['prepare', 'restore', 'remove'].map(action => ({
    path: `desktop/build/${action}-legacy-launcher.sh`,
    rule: 'legacy-display-name' as const,
    match: `dir='/opt/${product.storageName}'`,
    wholeLine: true,
    reason: 'Linux package scripts use the exact v0.7.7 installation directory to preserve and remove its launcher.',
  })),
  {
    path: 'scripts/generate-brand-assets.ts',
    rule: 'legacy-display-name',
    match: 'EchoFlow Code',
    reason: 'Regex matches and replaces legacy wordmark text in the source SVG.',
  },
  {
    path: 'src/services/connectors/fixtures/releasedConnector.ts',
    rule: 'legacy-display-name',
    match: "name: 'EchoFlow Code'",
    reason: 'Frozen pre-rename connector fixture verifies unknown/legacy fields survive round-trip.',
  },
]

const TEST_ALLOWLISTS: Record<BrandRuleId, Readonly<Record<string, string>>> = {
  'retired-cc-haha': RETIRED_BRAND_TEST_ALLOWLIST,
  'legacy-desktop-package': LEGACY_DESKTOP_PACKAGE_TEST_ALLOWLIST,
  'legacy-display-name': LEGACY_DISPLAY_NAME_TEST_ALLOWLIST,
}

const EXCLUDED_DIRS = new Set([
  '.git',
  '.claude',
  '.edgeone',
  '.expo',
  'node_modules',
  'artifacts',
  'build-artifacts',
  'coverage',
  'dist',
  'target',
  'release-notes',
  '.agents',
  '.worktrees',
])

const EXCLUDED_PREFIXES = [
  'native/agent-desktop/',
  'desktop/resources/binaries/',
  'desktop/src-tauri/binaries/', // Ignored build output from an earlier checkout.
  'site/src/generated/',
  'docs/_internal/',
  'docs/en/_internal/',
]

const EXCLUDED_FILES = new Set([
  'LICENSE',
  'THIRD_PARTY_LICENSES.md',
  'bun.lock',
  'package-lock.json',
  'site/package-lock.json',
  COMPATIBILITY_MODULE,
  'scripts/pr/brand-policy-audit.ts',
  'scripts/pr/brand-policy-allowlist.ts',
  'scripts/pr/brand-policy-audit.test.ts',
])

const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.jsonc', '.md', '.mdx',
  '.yml', '.yaml', '.html', '.css', '.nsh', '.ps1', '.psm1', '.rs', '.toml', '.sh',
  '.bash', '.py', '.swift', '.kt', '.kts', '.java', '.xml', '.plist', '.conf', '.txt',
  '.svg', '.entitlements', '.cfg', '.ini', '.m', '.mm', '.h',
])

export type BrandInputFile = { path: string; content: string }
export type BrandAuditResult = { errors: string[]; checkedFiles: number }

const historicalTitle = new RegExp(`# ${RegExp.escape(product.storageName)} v\\d+\\.\\d+\\.\\d+\\b`, 'g')

function checkGuidanceNames(file: BrandInputFile): string[] {
  const errors: string[] = []
  const checkLegacyNames = isScannablePath(file.path)
  const lines = file.content.split(/\r?\n/)
  for (const [index, line] of lines.entries()) {
    if (file.path === 'docs/_internal/agent-desktop-development.zh.md' && line === '以下为完整中文指导。') break
    const text = checkLegacyNames
      ? line.replaceAll(product.storageName, '\0')
      : line.replace(historicalTitle, '\0').replaceAll(`「${product.storageName} 移动端主题提案」`, '\0')
    if (!hasProductShorthand(text)) continue
    errors.push(`${file.path}:${index + 1}: product-display-name: use "${product.name}"`)
  }
  return errors
}

export function isTestPath(relativePath: string): boolean {
  return /(\.test\.[cm]?[jt]sx?$|\.spec\.[cm]?[jt]sx?$|\/__tests__\/|\/Tests\/)/.test(relativePath)
}

// These labels describe the app or the assistant speaking to the user. Other
// locale entries also name publishers, login services, external tools and models.
const ASSISTANT_LOCALE_KEYS = new Set([
  'app.name', 'app.title', 'product.name', 'empty.subtitle', 'empty.heroSubtitle',
  'chat.placeholder', 'chat.placeholderQuestionPending', 'chat.capabilities.computerUseDescription',
  'permission.planPreviewTitle', 'permission.planFeedbackPlaceholder', 'question.needsInput',
  'question.chatAboutThisHint', 'question.chatRequested', 'question.expiredNotice', 'mobile.approval.questionTitle',
  'notification.replyComplete', 'notification.approvalRequired', 'settings.general.notificationsTestTitle',
  'settings.adapters.description', 'settings.skills.description', 'settings.memory.description',
  'settings.mcp.description', 'settings.mcp.form.createHint',
])

const PRODUCT_LOCALE_KEYS = new Set([
  ...ASSISTANT_LOCALE_KEYS,
  'settings.runtime.description', 'settings.runtime.discovery.echoflow', 'settings.runtime.discovery.sourceBundled',
  'settings.runtime.discovery.notExecution', 'settings.runtime.managed', 'settings.runtime.nodeManaged',
  'settings.runtime.native.name',
  'settings.runtime.claude.title', 'settings.runtime.claude.description', 'settings.runtime.deepseek.isolated',
  'echoflowsihub.handoffNotConfigured', 'echoflowsihub.invalidRedirect', 'echoflowsihub.notConfigured',
  'settings.providers.ccSwitch.unavailableSchema', 'settings.providers.magpie.unknownContextNote',
  'settings.agents.description', 'settings.agents.emptyHint', 'settings.agents.form.modelDefaultDescription',
  'settings.agents.overrideHint', 'settings.help.autoDream.when', 'publicAccess.namedStepCreate',
  'settings.computerUse.description', 'settings.computerUse.enableRiskSummary', 'settings.computerUse.appsDescription',
  'settings.computerUse.controlSubtitle', 'settings.computerUse.anyAppDesc', 'settings.computerUse.osPermHint',
  'settings.computerUse.allowedAppsDesc', 'settings.general.migration.externalWarning',
  'settings.general.migration.retainedSharedImDownloads',
  'settings.general.h5AccessMobileDownloadDescription', 'settings.general.launchAtLogin',
  'settings.general.responseLangDescription', 'settings.general.outputStyleDescription',
  'settings.general.outputStyleBuiltin.default.description', 'settings.general.outputStyleBuiltin.explanatory.description',
  'settings.general.outputStyleBuiltin.learning.description', 'settings.general.idlePowerScopeDescription',
  'settings.general.preventSleepDescription', 'settings.general.traceHintOn',
  'settings.about.community', 'settings.about.communityQrAlt',
  'permMode.autoAcceptDesc', 'permMode.autoModeDesc', 'permMode.enableBypassBody', 'permMode.enableAutoDetail',
  'voice.settings.enable.description', 'voice.settings.capture.unsupported', 'voice.settings.shortcut.description',
  'voice.settings.shortcut.reason.app', 'voice.settings.shortcut.reason.inputMethod',
  'voice.settings.vocabulary.bulk.placeholder', 'voice.settings.vocabulary.emptyDescription',
  'voice.settings.vocabulary.history.sessionsWithHaha', 'expertMarket.subtitle', 'mainStationExt.connectorsSubtitle',
])

function inconsistentProductName(copy: string, checkAssistantName: boolean): boolean {
  if (hasProductShorthand(copy)) return true
  const text = copy
    .replace(/\$\{\s*(?:ECHOFLOW_)?PRODUCT_NAME\s*\}/g, '\0')
    .replaceAll(product.name, '\0')
  if (/\0\s*\0|\bPRODUCT_(?:SHORT|BRAND)_NAME\b/.test(text)) return true
  if (/与\s*Claude(?: Code)?\s*对话|Claude(?: Code)?\s*桌面端/.test(text)) return true
  if (!checkAssistantName || text.includes('\0')) return false
  const withoutModels = text.replace(/Claude\s+(?:[\d.]+\s+)?(?:Opus|Sonnet|Haiku|官方|公式|Official|모델|模型|モデル|models?)/gi, '')
  return /(?<![\w@./-])Claude(?![\w/-]|\.ai)/.test(withoutModels)
}

function checkProductCopy(file: BrandInputFile): string[] {
  const locale = /^desktop\/src\/i18n\/locales\/(?:zh|zh-TW|en|jp|kr)\.ts$/.test(file.path)
  const download = file.path === 'site/src/pages/download/DownloadPage.tsx'
  const metadata = file.path === 'site/src/content/landingMeta.js' || file.path === 'site/scripts/prepare-static-output.mjs'
  const landing = file.path === 'site/src/pages/home/landingContent.ts'
  const im = /^adapters\/[^/]+\/(?:pairing-notice|chat-runtime|runtime|commands|project-selection-router)\.ts$/.test(file.path)
  if (!locale && !download && !metadata && !landing && !im) return []

  // PR policy runs before dependency installation. Read literals without
  // executing repository code, including escaped quotes and multiline templates.
  const tokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"|`(?:\\[\s\S]|[^`\\])*`|\bPRODUCT_(?:SHORT|BRAND)_NAME\b|<h1\b[^>]*>[^<{]*<\/h1>/g
  const errors: string[] = []
  for (const { 0: copy, index } of file.content.matchAll(tokens)) {
    if (copy.startsWith('/') || !/EchoFlow|AgentMates|Claude|PRODUCT_/.test(copy)) continue
    const before = file.content.slice(0, index)
    const prefix = before.trimEnd()
    const key = /['"]?([\w.]+)['"]?\s*:$/.exec(prefix.slice(prefix.lastIndexOf('\n') + 1))?.[1] ?? ''
    if (locale && !PRODUCT_LOCALE_KEYS.has(key)) continue
    // The page previously used separate conditional expressions for each language.
    const downloadTitle = (download || metadata) && /^(?:['"`]|<h1\b[^>]*>)\s*(?:下载|Download\b)/i.test(copy)
    if (metadata && !downloadTitle) continue
    if (download && !downloadTitle && key !== 'title' && key !== 'sources') continue
    if (landing && !/\b(?:EchoFlow|AgentMates) (?:Android|iPhone)\b/.test(copy)) continue
    if (im && !/配对成功|配对码|未授权|与\s*(?:Claude Code|\S+)\s*对话|设置\s*→\s*IM|已就绪/.test(copy)) continue
    if (!inconsistentProductName(copy, downloadTitle || ASSISTANT_LOCALE_KEYS.has(key))) continue

    const line = before.split('\n').length
    errors.push(`${file.path}:${line}: product-display-name: use "${product.name}" in ${copy.slice(0, 160)}`)
  }
  return errors
}

function isScannablePath(relativePath: string): boolean {
  if (relativePath.startsWith('.agents/')) return isProductGuidancePath(relativePath)
  if (EXCLUDED_FILES.has(relativePath)) return false
  if (EXCLUDED_PREFIXES.some(prefix => relativePath.startsWith(prefix))) return false
  if (relativePath.split('/').some(segment => EXCLUDED_DIRS.has(segment))) return false
  if (relativePath.endsWith('.lock') || relativePath.endsWith('.lockb')) return false
  const ext = path.posix.extname(relativePath).toLowerCase()
  return TEXT_EXTENSIONS.has(ext) || !ext
}

export function collectBrandFiles(root: string): BrandInputFile[] {
  const files: BrandInputFile[] = []
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      const relative = path.relative(root, full).split(path.sep).join('/')
      if (entry.isDirectory()) {
        if (relative === '.agents' || !EXCLUDED_DIRS.has(entry.name)) stack.push(full)
        continue
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue
      if (!isScannablePath(relative) && !isProductGuidancePath(relative)) continue
      try {
        const stat = statSync(full)
        if (stat.size > 2 * 1024 * 1024) continue
        const content = readFileSync(full, 'utf8')
        if (content.includes('\u0000')) continue
        files.push({ path: relative, content })
      } catch {
        // Unreadable non-source artefacts (e.g. broken symlinks) are skipped.
      }
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

function checkPackageScopes(root: string): string[] {
  const errors: string[] = []
  let identity: { npmScope: string; packages: Record<string, string> }
  try {
    identity = JSON.parse(readFileSync(path.join(root, 'brand/product.json'), 'utf8'))
  } catch (error) {
    return [`brand/product.json: unable to read brand identity (${error instanceof Error ? error.message : String(error)})`]
  }
  const mapping: Array<[string, string]> = [
    ['package.json', 'root'],
    ['desktop/package.json', 'desktop'],
    ['mobile/package.json', 'mobile'],
    ['adapters/package.json', 'adapters'],
    ['site/package.json', 'site'],
  ]
  for (const [file, key] of mapping) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(root, file), 'utf8'))
      const expected = identity.packages[key]
      if (typeof pkg.name !== 'string' || !pkg.name.startsWith(`${identity.npmScope}/`)) {
        errors.push(`${file}: package name "${pkg.name}" must use scope ${identity.npmScope}`)
      } else if (pkg.name !== expected) {
        errors.push(`${file}: package name "${pkg.name}" does not match brand/product.json (${expected})`)
      }
    } catch (error) {
      errors.push(`${file}: unable to read package.json (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  return errors
}

/**
 * Verify native files that cannot import brandCompatibility.ts stay byte-for-byte
 * aligned with the legacy constants they mirror.
 */
export function checkNativeCompatibilityMirrors(root: string): string[] {
  const errors: string[] = []
  const expectations: Array<{ file: string; tokens: string[] }> = [
    {
      file: 'mobile/modules/agentmates-duty/android/src/main/java/app/agentmates/duty/DutyStore.kt',
      tokens: [
        `"${LEGACY_ANDROID_DUTY.prefsName}"`,
        `"${LEGACY_ANDROID_DUTY.keyAlias}"`,
      ],
    },
    {
      file: 'mobile/modules/agentmates-duty/android/src/main/java/app/agentmates/duty/DutyService.kt',
      tokens: [
        `"${LEGACY_PERSISTED_TAGS.pushCategoryTool}"`,
        `"${LEGACY_PERSISTED_TAGS.pushCategoryResult}"`,
      ],
    },
  ]
  for (const { file, tokens } of expectations) {
    const full = path.join(root, file)
    if (!existsSync(full)) {
      errors.push(`${file}: expected native compatibility mirror is missing`)
      continue
    }
    const content = readFileSync(full, 'utf8')
    for (const token of tokens) {
      if (!content.includes(token)) {
        errors.push(`${file}: native compatibility constant missing ${token} (must match src/shared/brandCompatibility.ts)`)
      }
    }
  }
  return errors
}

export function auditBrandPolicy(
  files: BrandInputFile[],
  options: { root?: string; validateAllowlists?: boolean } = {},
): BrandAuditResult {
  const errors: string[] = []
  const snippetHits = new Set<number>()
  const testHits: Record<BrandRuleId, Set<string>> = {
    'retired-cc-haha': new Set(),
    'legacy-desktop-package': new Set(),
    'legacy-display-name': new Set(),
  }

  const fileMap = new Map(files.map(file => [file.path, file]))

  for (const file of files) {
    if (isProductGuidancePath(file.path)) errors.push(...checkGuidanceNames(file))
    if (!isScannablePath(file.path) || file.path === COMPATIBILITY_MODULE) continue
    const lines = file.content.split(/\r?\n/)
    const testPath = isTestPath(file.path)
    const nonTestAllowedReason = NON_TEST_COMPAT_ALLOWLIST[file.path]
    if (!testPath) errors.push(...checkProductCopy(file))

    for (const rule of BRAND_RULES) {
      if (testPath && TEST_ALLOWLISTS[rule.id][file.path]) continue

      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]!
        rule.pattern.lastIndex = 0
        if (!rule.pattern.test(line)) continue

        if (!testPath && nonTestAllowedReason) break

        const snippets = EXACT_SNIPPET_ALLOWLIST.filter(
          entry => entry.path === file.path && entry.rule === rule.id &&
            (entry.wholeLine ? line === entry.match : line.includes(entry.match)),
        )
        if (snippets.length > 0) {
          for (const snippet of snippets) {
            snippetHits.add(EXACT_SNIPPET_ALLOWLIST.indexOf(snippet))
          }
          continue
        }
        errors.push(`${file.path}:${index + 1}: ${rule.id}: ${line.trim().slice(0, 200)}`)
      }

      if (!testPath && nonTestAllowedReason) {
        // File-level native/installer exemption must still correspond to a real hit for at least one rule.
      }
    }
  }

  for (const file of files) {
    if (!isScannablePath(file.path) || file.path === COMPATIBILITY_MODULE) continue
    for (const rule of BRAND_RULES) {
      if (TEST_ALLOWLISTS[rule.id][file.path]) {
        rule.pattern.lastIndex = 0
        if (rule.pattern.test(file.content)) testHits[rule.id].add(file.path)
      }
    }
  }

  if (options.validateAllowlists !== false) {
    for (const rule of BRAND_RULES) {
      for (const allowedPath of Object.keys(TEST_ALLOWLISTS[rule.id])) {
        if (!fileMap.has(allowedPath)) {
          errors.push(`${allowedPath}: stale ${rule.id} test allowlist entry (file not scanned)`)
        } else if (!testHits[rule.id].has(allowedPath)) {
          errors.push(`${allowedPath}: stale ${rule.id} test allowlist entry (no matching literal remains; remove the entry)`)
        }
      }
    }
    for (const [allowedPath] of Object.entries(NON_TEST_COMPAT_ALLOWLIST)) {
      const file = fileMap.get(allowedPath)
      const hasAnyHit = file && BRAND_RULES.some(rule => rule.pattern.test(file.content))
      if (!hasAnyHit) {
        errors.push(`${allowedPath}: stale non-test brand compatibility allowlist entry`)
      }
    }
    EXACT_SNIPPET_ALLOWLIST.forEach((snippet, index) => {
      if (!snippetHits.has(index)) {
        errors.push(`${snippet.path}: stale ${snippet.rule} snippet exemption (${snippet.match})`)
      }
    })
  }

  if (options.root) {
    errors.push(...checkPackageScopes(options.root))
    errors.push(...checkNativeCompatibilityMirrors(options.root))
  }

  return { errors, checkedFiles: files.length }
}

export function runBrandPolicyAudit(root: string): BrandAuditResult {
  const files = collectBrandFiles(root)
  return auditBrandPolicy(files, { root })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const result = runBrandPolicyAudit(root)
  if (result.errors.length > 0) {
    console.error(`[brand-policy] ${result.errors.length} violation(s):`)
    for (const error of result.errors) console.error(`  ${error}`)
    process.exit(1)
  }
  console.log(`[brand-policy] OK — ${result.checkedFiles} files checked; retired brand literals confined to ${COMPATIBILITY_MODULE} and listed compatibility/test inventories.`)
}
