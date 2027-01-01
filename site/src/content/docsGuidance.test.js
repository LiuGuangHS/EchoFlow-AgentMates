import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { docPageForRoute } from './docNavigation.js'

// Exercise the production heading renderer without Vite or a browser; sanitization is checked in the browser smoke.
const source = (await readFile(new URL('./docs.js', import.meta.url), 'utf8'))
  .replace('import.meta.env.BASE_URL', "'/'")
  .replace("import { docsContent, docsIndex, imageSizes, navigationGroups } from '../generated/docs-index'", 'const docsContent = {}, docsIndex = [], imageSizes = {}, navigationGroups = []')
  .replace("import DOMPurify from 'dompurify'", 'const DOMPurify = { sanitize: html => html }')
  .replace("'marked'", JSON.stringify(import.meta.resolve('marked')))
  .replace("'react'", JSON.stringify(import.meta.resolve('react')))
  .replace("'react-dom/server'", JSON.stringify(import.meta.resolve('react-dom/server')))
  .replace("'lucide-react'", JSON.stringify(import.meta.resolve('lucide-react')))
const { findDoc, isDocRoute, renderMarkdown, slugifyHeading, toSiteHref } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)

const publishedAnchors = {
  zh: [
    '环境准备', '四层门禁分工', '普通-pr-的影响面检查', '无模型的端到端-agent-门禁',
    'ai-coding-agent-修复循环', '回归测试设计', '覆盖率参考', '维护-agent-指导', '功能质量契约',
    '本机-push-前提醒', 'pr-ci-合并门禁', '门禁红了怎么办', '按改动范围补充测试',
    '真实模型-baseline', '什么时候必须跑-baseline', 'release-门禁', '发版与自动更新',
    '产物命名', '签名-secrets', '发版前检查', '发版步骤', '验证一条真实更新链路',
    'pr-提交流程', '常见问题', '没有-provider-可以跑吗', 'provider-selector-冲突怎么办', '模型-id-里带冒号怎么办',
  ],
  en: [
    'setup', 'gate-tiers', 'path-aware-pr-checks', 'deterministic-agent-gate-no-model-required',
    'ai-coding-agent-fix-loop', 'regression-test-design', 'coverage-references', 'maintaining-agent-instructions',
    'feature-quality-contract', 'local-pre-push-reminder', 'pr-ci-merge-gate', 'when-the-gate-is-red',
    'area-specific-checks', 'live-model-baseline', 'when-to-run-the-baseline', 'release-gate',
    'releases-and-auto-update', 'artifact-names', 'signing-secrets', 'pre-release-checks', 'release-steps',
    'verify-one-real-update-path', 'pr-workflow', 'faq', 'can-i-run-checks-without-a-provider',
    'what-if-provider-selectors-conflict', 'what-if-a-model-id-contains-a-colon',
  ],
}

async function guide(locale, page) {
  const path = locale === 'en' ? `/en/${page}` : `/${page}`
  const sourcePath = `docs${path}.md`
  const markdown = await readFile(new URL(`../../../${sourcePath}`, import.meta.url), 'utf8')
  return renderMarkdown({ locale, sourcePath, path }, markdown.replace(/^---\n[\s\S]*?\n---\n/, '')).html
}

for (const locale of ['zh', 'en']) {
  test(`${locale} scheduled timing distinguishes the host clock from saved time zones`, async () => {
    const en = locale === 'en'
    const schedule = await guide(locale, 'desktop/schedule')
    const warning = schedule.match(/<aside class="doc-callout doc-callout--warning">([\s\S]*?)<\/aside>/)?.[1]
    assert.ok(warning, 'show missed-run behavior before the editing steps')
    assert.match(warning, en ? /busy.*catch up once/i : /忙碌.*只补执行一次/)
    assert.match(warning, en ? /legacy cron.*local clock.*skips.*sleeps.*offline/i : /旧 Cron.*本地时间.*休眠.*停止.*跳过/)
    assert.match(warning, en ? /chat busy.*first due time.*one run.*restart/i : /匹配的分钟.*会话正忙.*第一次到期.*合并执行一次.*重启/)
    const text = schedule.replace(/<[^>]+>/g, '')
    assert.match(text, en ? /invalid time zone.*correct/i : /时区无效.*修正/)
    assert.match(text, en ? /older host.*next run/i : /旧主机.*下次执行时间/)
    assert.match(text, en ? /Set time zone.*Review schedule.*one-time.*repeating.*Confirm/i : /指定时区.*核对执行计划.*单次 Cron.*循环.*确认转换/)
  })

  test(`${locale} scheduled manual runs explain one-time consumption and uncertain starts`, async () => {
    const en = locale === 'en'
    const text = (await guide(locale, 'desktop/schedule')).replace(/<[^>]+>/g, '')
    assert.match(text, en ? /Run now.*one-time task.*starts.*will not run.*scheduled time/i : /立即执行.*一次性任务.*启动.*原定时间.*不会再执行/)
    assert.match(text, en ? /busy.*already running.*no new run/i : /会话忙.*任务正在执行.*不会启动/)
    assert.match(text, en ? /disconnect.*logs.*retry/i : /连接中断.*日志.*重试/)
  })

  test(`${locale} daily review uses the weekday editor and the task list to run a trial`, async () => {
    const en = locale === 'en'
    const review = await guide(locale, 'cases/daily-review')
    assert.ok(review.includes(`data-doc-route="${en ? '/en' : ''}/desktop/schedule"`))
    const text = review.replace(/<[^>]+>/g, '')
    assert.match(text, en ? /Frequency.*Weekdays \(Mon–Fri\).*Time zone/ : /频率.*工作日（周一至周五）.*时区/)
    assert.match(text, en ? /task list.*Run now.*confirm.*Logs.*View conversation/i : /任务列表.*立即执行.*确认.*日志.*查看完整对话/)
    assert.match(text, en ? /legacy cron.*local time/i : /旧 Cron.*本地时间/)
  })

  test(`${locale} scheduled notifications identify recipients and delivery limits`, async () => {
    const en = locale === 'en'
    const anchor = en ? 'notification-preferences' : '通知偏好'
    const schedule = await guide(locale, 'desktop/schedule')
    const preferences = schedule.split('<h2 ').find(section => section.startsWith(`id="${anchor}"`))
    assert.ok(preferences, 'missing notification preferences')
    const lists = en ? ['Paired Users', 'Allowed Users'] : ['已配对用户', '允许的用户']
    for (const term of [...lists, 'Telegram', 'Lark', 'open.feishu.cn', 'open.larksuite.com']) {
      assert.ok(preferences.includes(term), `missing notification detail: ${term}`)
    }
    assert.match(preferences, en ? /once per channel/i : /同一渠道.*一次/)
    assert.match(preferences, en ? /unknown.*automatically/i : /未知.*自动重发/)
    const im = await guide(locale, 'im/index')
    assert.ok(im.includes(`data-doc-route="${en ? '/en' : ''}/desktop/schedule#${anchor}"`))
  })

  test(`${locale} IM stop distinguishes sending, acceptance and the end of the turn`, async () => {
    const im = await guide(locale, 'im/index')
    const commands = im.split('<h2 ').find(section => section.includes('<li><code>/stop</code>'))
    assert.ok(commands, 'missing stop command')
    const stop = commands.slice(commands.indexOf('<li><code>/stop</code>'))
    assert.match(stop, locale === 'en' ? /sent.*accepted.*turn ends/is : /已发送.*已接受.*回合结束/s)
    assert.match(stop, locale === 'en' ? /target.*changed.*<code>\/status<\/code>/is : /目标.*变化.*<code>\/status<\/code>/s)
  })

  test(`${locale} remote hosts lead to local deployment and per-device controls`, async () => {
    const route = locale === 'en' ? '/en/desktop/standalone' : '/desktop/standalone'
    assert.ok(docPageForRoute(route)?.[locale], `missing navigation for ${route}`)
    const hosts = await guide(locale, 'desktop/remote-hosts')
    assert.ok(hosts.includes(`data-doc-route="${route}"`), 'link to deployment in the same language')
    assert.ok(hosts.includes('code#state'), 'manual callback format')
    const stopsOthers = locale === 'en' ? /unselected platforms (?:will )?stop/i : /未选平台会停止/
    assert.ok(stopsOthers.test(hosts), 'explain what happens to unselected platforms')
    const standalone = await guide(locale, 'desktop/standalone')
    assert.ok(!standalone.includes(':::steps'), 'the deployment steps must render around shell examples')
    assert.ok(standalone.includes('docker compose exec server sh deploy/standalone/run.sh health'))
    for (const command of ['pair', 'status', 'approve ID', 'grants', 'grant-login ID', 'revoke-login ID',
      'grant-extensions ID', 'revoke-extensions ID', 'grant-im ID', 'revoke-im ID', 'revoke ID', 'rotate ID']) {
      assert.ok(standalone.includes(`<code>${command}</code>`), `missing local command ${command}`)
    }
    assert.ok(standalone.includes('127.0.0.1:17463') && standalone.includes('--im'))
  })

  test(`${locale} standalone source instructions build and check the remote workspace`, async () => {
    const standalone = await guide(locale, 'desktop/standalone')
    const sourceSteps = standalone.split('<h2 ').find(section => section.includes('./bin/agentmates standalone start'))
    assert.ok(sourceSteps, 'missing direct launch from source')
    for (const step of [
      'bun install --frozen-lockfile --ignore-scripts',
      'node ./node_modules/vite/bin/vite.js build',
      'desktop/dist', 'CLAUDE_H5_DIST_DIR',
      'sh deploy/standalone/run.sh health', '/remote', '/assets/',
    ]) {
      assert.ok(sourceSteps.includes(step), `missing source deployment step ${step}`)
    }
  })

  test(`${locale} phone Git help offers logs and a repair note for failed checks`, async () => {
    const mobile = await guide(locale, 'mobile/index')
    const localLimit = locale === 'en' ? /does not support Git, PR, or CI queries/ : /不提供 Git、PR 或 CI 查询/
    assert.match(mobile, localLimit)
    for (const label of ['查看日志', '打开日志', '复制修复说明']) {
      assert.ok(mobile.includes(label), `missing phone action ${label}`)
    }
  })

  test(`${locale} model setup identifies the OpenRouter preset and compaction override`, async () => {
    const models = await guide(locale, 'start/models')
    assert.match(models, /<code>https:\/\/openrouter\.ai\/api<\/code>/, 'OpenRouter preset base URL')
    assert.ok(models.includes('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'), 'threshold precedence')
  })

  test(`${locale} SiHub offers independent Main and Dedicated sign-ins and an optional default`, async () => {
    const en = locale === 'en'
    const account = (await guide(locale, 'start/account')).replace(/<[^>]+>/g, '')
    const models = (await guide(locale, 'start/models')).replace(/<[^>]+>/g, '')
    for (const page of [account, models]) {
      assert.match(page, en ? /EchoFlow SiHub Main.*Sign in for free models/i : /EchoFlow SiHub 主站.*登录并使用福利/)
      assert.match(page, en ? /EchoFlow SiHub Dedicated.*Sign in and start/i : /EchoFlow SiHub 专线.*登录并使用(?!福利)/)
      assert.match(page, en ? /system browser/i : /系统浏览器/)
      assert.match(page, /OAuth.*PKCE/)
      assert.match(page, en ? /free allowance.*stops|stops.*allowance/i : /福利额度.*用完.*停止/)
      assert.match(page, en ? /paid main models.*balance/i : /主站计费模型.*主站余额/)
      assert.match(page, en ? /automatically opens.*draft.*without changing.*default/i : /自动打开.*草稿.*不覆盖.*默认/)
      assert.match(page, en ? /Set as default model for new chats/ : /设为新会话默认模型/)
    }
    assert.match(account, en ? /Adjust.*reasoning effort.*support.*Start chat/is : /调整.*模型支持.*推理强度.*开始会话/s)
    assert.match(account, en ? /More actions.*Switch account.*Sign out/is : /更多操作.*切换账号.*退出登录/s)
    assert.match(account, en ? /messages.*Dedicated account.*quota or balance/i : /发送消息.*专线账号.*额度或余额/)
    assert.match(account, en ? /Disconnect legacy account/ : /断开旧绑定/)
    assert.match(models, en ? /API key.*Custom API/is : /API Key.*自定义模型 API/s)
  })

  test(`${locale} SiHub explains when a key is created and how to manage existing keys`, async () => {
    const en = locale === 'en'
    const account = (await guide(locale, 'start/account')).replace(/<[^>]+>/g, '')
    assert.match(account, en ? /system browser.*desktop-auth/i : /系统浏览器.*desktop-auth/)
    assert.match(account, en ? /Sign in with browser only.*Manual binding.*system access token/is : /仅通过浏览器登录.*手动绑定.*系统访问令牌/s)
    assert.match(account, en ? /Sign in to Main.*embedded/i : /登录主站.*内嵌/)
    assert.match(account, en ? /first time.*existing app key.*before creating.*key/i : /首次使用.*复用.*核对.*创建 API Key/)
    assert.match(account, en ? /signing in.*browsing.*refreshing.*do not create.*key/i : /仅登录.*浏览.*刷新.*不会创建.*Key/)
    assert.match(account, en ? /no expiry.*per-key quota.*model restrictions/i : /长期有效.*无单独额度.*模型限制/)
    assert.match(account, en ? /automatically.*channel key/i : /自动领取.*渠道 Key/)
    assert.match(account, en ? /Link existing API key/i : /绑定已有 API Key/)
    assert.match(account, en ? /Add personal API key/i : /添加个人 API Key/)
    assert.match(account, en ? /model group.*routing priority/i : /模型分组.*路由优先级/)
    assert.match(account, en ? /model mapping.*Test/i : /模型映射.*测试/)
  })

  test(`${locale} SiHub main-site content uses an existing Main key independently of Dedicated OAuth`, async () => {
    const en = locale === 'en'
    const skills = (await guide(locale, 'desktop/skills')).replace(/<[^>]+>/g, '')
    assert.match(skills, en ? /existing Main API key/i : /已有的主站 API Key/)
    assert.match(skills, en ? /SiHub Main.*Advanced settings.*Link existing API key/i : /SiHub 主站.*高级设置.*绑定已有 API Key/)
    assert.match(skills, en ? /browsing.*does not create.*key/i : /浏览.*不会创建.*Key/)
    assert.match(skills, en ? /Dedicated OAuth.*only.*Dedicated/i : /专线 OAuth.*仅.*专线/)
  })

  test(`${locale} SiHub quick starts and paired models point to the right account`, async () => {
    const en = locale === 'en'
    for (const path of ['start/index', 'start/first-session']) {
      const page = await guide(locale, path)
      assert.ok(page.includes('data-doc-route="' + (en ? '/en' : '') + '/start/account"'), path)
      const text = page.replace(/<[^>]+>/g, '')
      assert.match(text, en ? /Sign in for free models.*Main.*Sign in and start.*Dedicated.*draft/i : /主站.*登录并使用福利.*专线.*登录并使用(?!福利).*草稿/)
    }
    const mobile = (await guide(locale, 'mobile/index')).replace(/<[^>]+>/g, '')
    assert.match(mobile, en ? /Main free models.*paid Main models.*Dedicated models/i : /主站福利模型.*主站计费模型.*专线模型/)
    assert.doesNotMatch(mobile, /旧版已保存且仍可用的福利模型|free models saved in earlier versions/i)
  })

  test(`${locale} WeChat help covers media commands, dependencies and delivery recovery`, async () => {
    const wechat = await guide(locale, 'im/wechat')
    const reconnect = locale === 'en' ? 'Reconnect WeChat only' : '仅重连 微信'
    assert.ok(wechat.includes(reconnect), 'show the single-platform action for WeChat')
    for (const term of ['/send ', '/transcode ', '/voice on', '/voice off', '/speak ', '/cancel',
      '/delivery pending', '/delivery mark', 'received', 'missing', '/retry', 'FFmpeg', 'FFprobe', 'eSpeak NG', 'unknown']) {
      assert.ok(wechat.includes(term), `missing WeChat help for ${term}`)
    }
  })

  test(`${locale} phone entry points explain browser access and conditional app availability`, async () => {
    const en = locale === 'en'
    const base = en ? '/en' : ''
    const start = await guide(locale, 'start/index')
    const remote = (await guide(locale, 'desktop/remote')).split('<h2 ')[0]
    assert.ok(start.includes(`data-doc-route="${base}/desktop/remote"`))
    assert.ok(remote.includes('href="https://github.com/LiuGuangHS/EchoFlow-AgentMates/releases"'))
    for (const page of [start, remote]) {
      // Without the generated index the renderer keeps the source's /index suffix.
      assert.ok(['/mobile', '/mobile/index'].some(route => page.includes(`data-doc-route="${base}${route}"`)))
      const text = page.replace(/<[^>]+>/g, '')
      assert.match(text, /Android.*GitHub Releases.*APK/)
      assert.match(text, en ? /TestFlight.*Not open yet.*browser/i : /TestFlight.*待开放.*浏览器/)
    }
  })

  test(`${locale} remote notification guidance separates phone tests from computer delivery`, async () => {
    const en = locale === 'en'
    const remote = await guide(locale, 'desktop/remote')
    const intro = remote.split('<h2 ')[0]
    assert.match(intro, en ? /notification permission.*register/i : /系统通知.*推送登记/)
    assert.match(intro, en ? /if .*Expo.*exp\.host/i : /使用 Expo.*时.*exp\.host/)
    assert.ok(intro.includes('正在值守'))
    const testRow = remote.split('<tr>').find(row => row.includes('测试通知'))
    assert.ok(testRow, 'explain the notification test result')
    assert.match(testRow, en ? /only.*phone.*unverified/i : /只测试手机通知.*未验证电脑推送/)
  })

  test(`${locale} phone guide links the public APK and standalone updates to their own channels`, async () => {
    const html = await guide(locale, 'mobile/index')
    const download = locale === 'en' ? '/en/download' : '/download'
    assert.ok(html.includes(`href="https://agentmates.echoflow.cn${download}?platform=android"`))
    assert.ok(html.includes('href="https://github.com/LiuGuangHS/EchoFlow-AgentMates/actions/workflows/build-mobile-dev.yml?query=is%3Asuccess"'))
    assert.ok(html.includes('检查应用更新'))
    assert.ok(html.includes('获取本机版更新'))
    assert.ok(html.includes('导入文件') && html.includes('导入到这里'))
    const handoff = await guide(locale, 'cases/phone-handoff')
    for (const page of [html, handoff]) {
      const content = page.match(/(?<=>)[^<]+/g).join('')
      assert.ok(content.includes('GitHub Releases') && content.includes('GitHub Actions'))
    }
    const text = html.replace(/<[^>]+>/g, '')
    assert.match(text, locale === 'en' ? /Import a file.*candidate build/ : /导入文件.*候选版/)
    const steps = html.match(/<ol>.*?<\/ol>/gs)?.find(list => list.includes('导入到这里'))
    assert.ok(steps, 'import to an expanded folder')
    for (const label of ['所有文件', '导入文件', '导入到根目录', 'notes (1).txt']) {
      assert.ok(steps.includes(label), `${locale}: ${label}`)
    }
    assert.match(steps, locale === 'en' ? /expanded.*original/is : /展开.*原件/s)
  })

  test(`${locale} public guides identify the app consistently in rendered text`, async () => {
    const prefix = locale === 'en' ? 'en/' : ''
    for (const page of ['cases/phone-handoff', 'desktop/sessions', 'im/index', 'mobile/index', 'start/install']) {
      const sourcePath = `docs/${prefix}${page}.md`
      const markdown = await readFile(new URL(`../../../${sourcePath}`, import.meta.url), 'utf8')
      const doc = { locale, sourcePath, path: `/${prefix}${page.replace(/\/index$/, '')}` }
      const { html } = renderMarkdown(doc, markdown.replace(/^---\n[\s\S]*?\n---\n/, ''))
      const text = html.replace(/<code\b[^>]*>.*?<\/code>|<[^>]+>/gs, '')
      assert.match(text, /EchoFlow AgentMates/, sourcePath)
      assert.doesNotMatch(text.replaceAll('EchoFlow AgentMates', ''), /\b(?:EchoFlow|AgentMates)\b/, sourcePath)
    }
  })

  test(`${locale} consolidated contribution guidance retains published heading anchors and runbook links`, async () => {
    const prefix = locale === 'en' ? 'en/' : ''
    const markdown = await readFile(new URL(`../../../docs/${prefix}internals/contributing.md`, import.meta.url), 'utf8')
    const doc = { locale, sourcePath: `docs/${prefix}internals/contributing.md`, path: `/${prefix}internals/contributing` }
    const { html, tableOfContents } = renderMarkdown(doc, markdown.replace(/^---\n[\s\S]*?\n---\n/, ''))
    const ids = [...html.matchAll(/<h[1-6] id="([^"]+)"/g)].map((match) => match[1])
    for (const anchor of publishedAnchors[locale]) {
      assert.ok(ids.includes(anchor), `missing published anchor #${anchor}`)
    }
    assert.equal(ids.length, new Set(ids).size, 'headings must have unique IDs')
    const diagnosis = locale === 'en' ? 'evidence-and-failure-diagnosis' : '证据与失败诊断'
    assert.ok(tableOfContents.some(({ id }) => id === diagnosis), 'shared evidence diagnosis must be discoverable')
    const runbooks = [
      `../../../docs/${prefix}_internal/release-windows.md`,
      '../../../CONTRIBUTING.md',
      ...(locale === 'zh' ? ['../../../docs/_internal/quality-baseline.md', '../../../.agents/workflows/issue-router.md', '../../../.github/pull_request_template.md'] : []),
    ]
    for (const runbook of runbooks) {
      const body = await readFile(new URL(runbook, import.meta.url), 'utf8')
      for (const [, target, anchor] of body.matchAll(/\]\(([^)]*internals\/contributing\.md)#([^)]*)\)/g)) {
        const targetLocale = target.includes('docs/en/') ? 'en' : target.includes('docs/internals/') ? 'zh' : locale
        if (targetLocale === locale) assert.ok(ids.includes(decodeURIComponent(anchor)), `${runbook}: missing rendered target #${anchor}`)
      }
    }
    assert.doesNotMatch(markdown, /\]\([^)]*_internal/)
  })
}

test('document headings preserve literal code and comparisons in the table of contents', () => {
  const doc = { locale: 'zh', sourcePath: 'docs/start/index.md', path: '/start' }
  const title = '[**配置**](./models.md) `Map<Key_Value>` & Setup'
  const { html, tableOfContents } = renderMarkdown(doc, `## ${title}\n\n### 1 < count and total > 2`)
  assert.deepEqual(tableOfContents, [
    { depth: 2, id: '配置-mapkeyvalue-setup', text: '配置 Map<Key_Value> & Setup' },
    { depth: 3, id: '1-count-and-total-2', text: '1 < count and total > 2' },
  ])
  assert.equal(slugifyHeading(title), tableOfContents[0].id)
  assert.ok(html.includes('aria-label="配置 Map&lt;Key_Value&gt; &amp; Setup"'))
})

test('published inline-code anchors still reach the same headings as the new table of contents', () => {
  const doc = { locale: 'zh', sourcePath: 'docs/cli/env.md', path: '/cli/env' }
  const { html, tableOfContents } = renderMarkdown(doc, '### `.env` 文件')
  assert.deepEqual(tableOfContents, [{ depth: 3, id: 'env-文件', text: '.env 文件' }])
  assert.ok(html.includes('id="env文件"'))
  assert.ok(html.includes('href="#env-文件"'))
})

test('the Plugins heading avoids the reserved document property in links and navigation', () => {
  const doc = { locale: 'en', sourcePath: 'docs/en/desktop/settings.md', path: '/en/desktop/settings' }
  const { html, tableOfContents } = renderMarkdown(doc, '## Plugins\n\n### Plugins')
  assert.deepEqual(tableOfContents.map(heading => heading.id), ['section-plugins', 'section-plugins-1'])
  assert.equal(slugifyHeading('Plugins'), 'section-plugins')
  assert.ok(html.includes('<h2 id="section-plugins">Plugins'))
  assert.ok(html.includes('href="#section-plugins"'))
})

test('legacy anchors keep duplicate suffixes and yield to a later heading with the same ID', () => {
  const doc = { locale: 'en', sourcePath: 'docs/en/cli/env.md', path: '/en/cli/env' }
  const { html } = renderMarkdown(doc, '### Repository `.env`\n\n### Repository `.env`\n\n### RepositoryEnv')
  assert.ok(html.includes('<h3 id="repositoryenv"><span id="repositoryenv-2"></span>RepositoryEnv'))
  assert.equal(html.match(/id="repositoryenv"/g)?.length, 1)
  assert.ok(html.includes('id="repositoryenv-1"'))
})

test('document directives render shared steps, cards and callouts', () => {
  const doc = { locale: 'zh', sourcePath: 'docs/start/index.md', path: '/start' }
  const { html } = renderMarkdown(doc, [
    ':::steps',
    '1. **安装**',
    '',
    '   下载安装包。',
    '',
    '2. **连接模型**',
    '',
    '   选择一种接入方式。',
    ':::',
    '',
    ':::cards',
    '- **[SiHub](./account.md)**',
    '',
    '  使用已有账号连接模型。',
    ':::',
    '',
    ':::warning',
    '保管好凭据。',
    ':::'
  ].join('\n'))
  assert.match(html, /<div class="doc-steps">\s*<ol>/)
  assert.match(html, /<div class="doc-cards">/)
  assert.match(html, /doc-callout--warning/)
  assert.match(html, /<strong><svg[^>]*aria-hidden="true"[^>]*>.*<\/svg><span>当心<\/span><\/strong>/s)
})

test('fenced code examples keep directive syntax literal while real directives still render', () => {
  const doc = { locale: 'zh', sourcePath: 'docs/start/index.md', path: '/start' }
  for (const [open, close] of [['```md', '```'], ['~~~markdown', '~~~']]) {
    for (const newline of ['\n', '\r\n']) {
      const markdown = [
        open,
        ':::steps',
        '1. 示例步骤',
        ':::',
        ':::cards',
        '- **[示例](./account.md)**',
        ':::',
        close,
        '',
        ':::tip',
        '真实提示。',
        ':::'
      ].join(newline)
      const { html } = renderMarkdown(doc, markdown)
      assert.match(html, /<pre[^>]*><code[^>]*>:::steps/)
      assert.match(html, /:::cards/)
      assert.doesNotMatch(html, /<div class="doc-steps">/)
      assert.doesNotMatch(html, /<div class="doc-cards">/)
      assert.match(html, /doc-callout--tip/)
    }
  }
})

test('an unclosed fence and a literal placeholder token do not leak preprocessing markers', () => {
  const doc = { locale: 'zh', sourcePath: 'docs/start/index.md', path: '/start' }
  const { html } = renderMarkdown(doc, [
    '`__echoflow_fenced_code__0__`',
    '',
    '```md',
    ':::steps',
    '1. 未闭合示例',
  ].join('\n'))
  assert.match(html, /<pre[^>]*><code[^>]*>:::steps/)
  assert.doesNotMatch(html, /<div class="doc-steps">/)
  assert.match(html, /__echoflow_fenced_code__0__/)
  assert.doesNotMatch(html, /__echoflow_fenced_code___/)
})

test('malformed percent escapes fall back to the normal missing-route path', () => {
  for (const route of ['/start/%', '/start/%E0%A4%A', '/en/start/%']) {
    assert.equal(findDoc(route), null)
    assert.equal(isDocRoute(route), false)
    assert.equal(typeof toSiteHref(route), 'string')
  }
  assert.equal(typeof toSiteHref('/diagram/%.html'), 'string')
})

test('only internal document routes receive SPA navigation metadata', () => {
  const doc = { locale: 'zh', sourcePath: 'docs/start/index.md', path: '/start' }
  const { html } = renderMarkdown(doc, [
    '[内部](./account.md)',
    '[静态](./diagram.html)',
    '[锚点](#section)',
    '[外部](https://example.test)',
  ].join('\n\n'))
  assert.match(html, /href="\/start\/account" data-doc-link data-doc-route="\/start\/account"/)
  assert.match(html, /href="\/start\/diagram\.html"/)
  assert.doesNotMatch(html, /href="\/start\/diagram\.html"[^>]*data-doc-link/)
  assert.match(html, /href="#section"/)
  assert.doesNotMatch(html, /href="#section"[^>]*data-doc-link/)
  assert.match(html, /href="https:\/\/example\.test" target="_blank"/)
  assert.doesNotMatch(html, /href="https:\/\/example\.test"[^>]*data-doc-link/)
})
