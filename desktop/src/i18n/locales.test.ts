import { describe, expect, it } from 'vitest'
import { translate, type Locale } from './index'
import { en } from './locales/en'
import { jp } from './locales/jp'
import { kr } from './locales/kr'
import { zh } from './locales/zh'
import { zh as zhTW } from './locales/zh-TW'

const LOCALES = { en, jp, kr, zh, 'zh-TW': zhTW }

it.each(Object.keys(LOCALES) as Locale[])('preserves translation parameters in %s', locale => {
  const parameters = (text: string) => [...new Set(text.match(/\{\w+\}/g))].sort().join(' ')
  const mismatches = (Object.keys(en) as (keyof typeof en)[]).filter(key =>
    parameters(LOCALES[locale][key]) !== parameters(en[key]))
  expect(mismatches).toEqual([])
  expect(translate(locale, 'configImport.providers', { count: 0 })).toContain('(0)')
})

it.each(Object.keys(LOCALES) as Locale[])('uses the full product name in session and settings copy in %s', (locale) => {
  expect(LOCALES[locale]['slashCmd.init.description']).not.toMatch(/claude/i)
  for (const key of [
    'settings.runtime.discovery.echoflow',
    'settings.runtime.managed',
    'settings.runtime.claude.title',
    'settings.adapters.description',
    'settings.skills.description',
    'settings.memory.description',
    'settings.computerUse.enableRiskSummary',
    'permission.planPreviewTitle',
    'question.needsInput',
    'mobile.approval.questionTitle',
    'empty.subtitle',
    'empty.heroSubtitle',
    'chat.placeholder',
    'settings.computerUse.description',
    'permMode.autoModeDesc',
    'settings.general.responseLangDescription',
    'settings.general.outputStyleBuiltin.default.description',
    'settings.agents.description',
    'settings.agents.form.modelDefaultDescription',
  ] as const) {
    expect(translate(locale, key), key).toContain('EchoFlow AgentMates')
  }
  const invalidNames = Object.entries(LOCALES[locale]).filter(([, text]) =>
    /EchoFlow AgentMates.*EchoFlow AgentMates|EchoFlow(?! AgentMates| SiHub|-AgentMates)|(?<!EchoFlow[ -])AgentMates/.test(text),
  )
  expect(invalidNames).toEqual([])
})

describe('voice vocabulary product copy', () => {
  it.each(Object.keys(LOCALES) as Locale[])('uses EchoFlow AgentMates examples and interpolates session counts in %s', (locale) => {
    const example = translate(locale, 'voice.settings.vocabulary.bulk.placeholder')
    expect(example.split(' = ')[0]).toBe('EchoFlow AgentMates')
    expect(example).not.toContain('cc-haha')
    const sessions = translate(locale, 'voice.settings.vocabulary.history.sessionsWithHaha', { days: 37, count: 12 })
    expect(sessions).toContain('EchoFlow AgentMates')
    expect(sessions).toContain('37')
    expect(sessions).toContain('12')
    expect(sessions).not.toMatch(/cc-haha|\{days\}|\{count\}/)
  })
})

describe.each(Object.keys(LOCALES) as Locale[])('EchoFlow SiHub copy in %s', locale => {
  const copy = LOCALES[locale]

  it('offers system browser authorization without official or region-specific claims', () => {
    expect(copy['echoflowsihub.sihubName']).toBe('EchoFlow SiHub')
    expect(copy['echoflowsihub.hint']).toMatch(/system browser|系统浏览器|系統瀏覽器|既定のブラウザ|기본 브라우저/i)
    expect(copy['echoflowsihub.waiting']).toMatch(/browser|浏览器|瀏覽器|ブラウザ|브라우저/i)
    const entry = [copy['echoflowsihub.sihubName'], copy['echoflowsihub.hint'], copy['echoflowsihub.signIn']]
    expect(entry.join(' ')).not.toMatch(/官方|official|공식|公式|清雲|청운|国内|中国|china/i)
    for (const action of ['echoflowsihub.signIn', 'echoflowsihub.logout', 'echoflowsihub.switchAccount'] as const) {
      expect(copy[action].trim()).not.toBe('')
      expect(copy[action]).not.toMatch(/echoflow|sihub/i)
    }
  })

  it('presents the API business as recommended access, never as official or region-locked', () => {
    const name = copy['settings.providers.echoflowAPIOfficialName']
    const description = copy['settings.providers.echoflowAPIOfficialDesc']
    expect(name).toContain('EchoFlow SiHub')
    expect([name, description].join(' ')).not.toMatch(/官方|official|공식|公式|清雲|청운|国内|中国|china/i)
    expect(copy['echoflowsihub.selfTokenDefaultName']).toBe('EchoFlow AgentMates')
  })

  it('discloses sponsorship, long-lived API access, message charges and regional limits', () => {
    expect(copy['settings.providers.sponsoredBadge']).toMatch(/^(Sponsored|赞助|贊助|スポンサー|후원)$/)
    expect(copy['echoflowsihub.permissions']).toMatch(/(long-lived|长期|長期|장기) API (key|密钥|金鑰|キー|키)/i)
    expect(copy['echoflowsihub.permissions']).toMatch(/charges|费用|費用|料金|요금/i)
    expect(copy['echoflowsihub.billing']).toContain('SiHub')
    expect(copy['settings.providers.echoflowAPIOfficialDisclaimer']).toMatch(/法律|law|법률|法令/)
  })

  it('distinguishes OAuth, free models and both legacy sources, even for the same username', () => {
    const main = copy['echoflowsihub.main']
    const dedicated = copy['echoflowApiOfficialLogin.endpointDedicated']
    const free = copy['settings.echoflowAPIOfficialLogin.freeTier']
    const oauth = copy['echoflowsihub.authGroup']
    expect(oauth).toBe('OAuth')
    expect(free).toMatch(/free|福利|無料|무료/i)
    expect(copy['echoflowApiOfficialLogin.endpointMain']).toBe(main)
    expect(copy['echoflowsihub.expressName']).toBe(dedicated)
    expect(new Set([main, dedicated, free, oauth]).size).toBe(4)
    for (const site of [main, dedicated]) {
      expect(site).toMatch(/^EchoFlow SiHub .+/)
      const action = translate(locale, 'echoflowsihub.disconnectAccount', { site, name: 'Ada' })
      expect(action).toContain(site)
      expect(action).toContain('Ada')
    }
  })

  it('guides recovery after a blocked popup, account change or model selection problem', () => {
    expect(copy['echoflowsihub.popupBlocked']).toMatch(/pop-ups|弹出窗口|彈出式視窗|ポップアップ|팝업/i)
    expect(copy['echoflowsihub.accountChanged']).toMatch(/account|账号|帳號|アカウント|계정/i)
    expect(copy['echoflowsihub.accountChanged']).toMatch(/model|模型|モデル|모델/i)
    expect(copy['echoflowsihub.replacementModel']).toMatch(/model|模型|モデル|모델/i)
    expect(copy['echoflowsihub.replacementModel']).not.toBe(copy['echoflowsihub.sessionModel'])
    expect(copy['echoflowsihub.defaultUnconfirmed']).toMatch(/default model|默认模型|預設模型|既定のモデル|기본 모델/i)
    expect(copy['echoflowsihub.defaultUnconfirmed']).toMatch(/settings|设置|設定|설정/i)
    expect(copy['echoflowsihub.defaultUnconfirmed']).not.toBe(copy['echoflowsihub.defaultSaved'])
  })

  it('keeps shared model labels and named sidebar actions available', () => {
    expect(copy['echoflowsihub.model'].trim()).not.toBe('')
    expect(copy['echoflowsihub.unavailable'].trim()).not.toBe('')
    expect(translate(locale, 'echoflowsihub.more', { name: 'Draft A' })).toContain('Draft A')
  })

  it('distinguishes site, account access, personal keys and model groups', () => {
    const keys = ['echoflowsihub.main', 'echoflowsihub.expressName', 'echoflowsihub.group',
      'echoflowsihub.routingPriority', 'echoflowsihub.personal', 'echoflowApiOfficialLogin.managementToken',
      'echoflowsihub.freeSetupFailed', 'settings.echoflowAPIOfficialLogin.freeStatusFailed'] as const
    expect(keys.every(key => copy[key]?.trim())).toBe(true)
    expect(new Set(keys.map(key => copy[key])).size).toBe(keys.length)
    expect(keys.map(key => copy[key]).join(' ')).not.toMatch(/echoflow-code|软件令牌|軟體權杖/i)
  })
})

describe('trace product copy', () => {
  it.each(Object.keys(LOCALES) as Locale[])('names EchoFlow AgentMates in %s', (locale) => {
    expect(translate(locale, 'settings.general.traceHintOn')).toContain('EchoFlow AgentMates')
    expect(translate(locale, 'settings.general.traceHintOn')).not.toContain('cc-haha')
  })
})


describe('data directory descriptions', () => {
  it.each(Object.keys(LOCALES) as Locale[])('avoids hardcoded legacy locations in %s', (locale) => {
    for (const key of ['settings.providers.settingsJsonDesc', 'settings.pets.folderDescription'] as const) {
      expect(translate(locale, key)).not.toMatch(/cc-haha|~\/\.claude|CLAUDE_CONFIG_DIR/)
    }
    expect(translate(locale, 'settings.diagnostics.doctorSafeKeys', { keys: 'agentmates-open-tabs' })).toContain('agentmates-open-tabs')
  })
})
